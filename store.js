/* Data layer. Shared calendar data (accounts, connections, households,
   invites, events, categories, views) lives in Firestore and syncs across
   devices via Firebase Auth -- see firebase-config.js and firestore.rules.
   Appearance preferences (colors, category order, theme, fonts,
   backgrounds -- see the `preferences` collection below) also sync via
   Firestore, per-account rather than per-device, but each getter keeps a
   localStorage fallback for resilience (see the `_pref`/`preferences` note
   near onDataChange). Birthdays also sync via Firestore (see `birthdays`/
   `birthdayNotes` below) -- private by default, visible to others only once
   explicitly shared. Everything else (todos, planner content, stickers,
   habits, event presets, holidays-followed) stays in localStorage only:
   these are intentionally local/session state, not shared calendar content
   or appearance. */

// Auto-assigned colors (new accounts, new categories) before anyone picks
// their own -- kept soft/muted to match the app's palette, not saturated or
// bright, since these are what people see before they've customized anything.
const DEFAULT_COLORS = ['#7C93A8', '#8A9A6B', '#B08F5A', '#A67B87', '#7E8CA3', '#9C8AA5', '#71816C', '#8C6A56'];

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeJSON(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

// ---- Safe list saving (shared lists). A list change is saved as just the
// change -- "add milk", "tick Vanicream", "delete", "reorder" -- applied on
// top of the LATEST list on the server inside a transaction, never as this
// phone's whole copy (which may be out of date and used to wipe out other
// people's changes). Changes made with no signal wait on this phone and
// go up the same way once it's back online. ----
// What changed between two versions of a list's items (each item has an id).
function diffNoteItems(base, next) {
  base = base || []; next = next || [];
  const baseById = new Map(base.map(i => [i.id, i]));
  const nextIds = new Set(next.map(i => i.id));
  const removed = base.filter(i => !nextIds.has(i.id)).map(i => i.id);
  const added = [];
  const changed = {};
  next.forEach((it, idx) => {
    const was = baseById.get(it.id);
    if (!was) { added.push({ item: it, after: idx > 0 ? next[idx - 1].id : null }); return; }
    const fields = {};
    new Set([...Object.keys(was), ...Object.keys(it)]).forEach(k => {
      if (k === 'id') return;
      if (JSON.stringify(was[k]) !== JSON.stringify(it[k])) fields[k] = it[k] === undefined ? null : it[k];
    });
    if (Object.keys(fields).length) changed[it.id] = fields;
  });
  const baseOrder = base.filter(i => nextIds.has(i.id)).map(i => i.id);
  const nextOrder = next.filter(i => baseById.has(i.id)).map(i => i.id);
  const order = baseOrder.join('|') === nextOrder.join('|') ? null : nextOrder;
  if (!removed.length && !added.length && !Object.keys(changed).length && !order) return null;
  return { removed, added, changed, order };
}
// Applies those changes to (possibly newer) items. Safe to apply twice.
function applyNoteItemOps(items, ops) {
  if (!ops) return items || [];
  const removed = new Set(ops.removed || []);
  let out = (items || []).filter(i => !removed.has(i.id)).map(i => {
    const f = (ops.changed || {})[i.id];
    if (!f) return i;
    const merged = { ...i };
    Object.entries(f).forEach(([k, v]) => { if (v === null) delete merged[k]; else merged[k] = v; });
    return merged;
  });
  if (ops.order) {
    const inOrder = new Set(ops.order);
    const slots = [];
    out.forEach((i, idx) => { if (inOrder.has(i.id)) slots.push(idx); });
    const byId = new Map(out.map(i => [i.id, i]));
    const ordered = ops.order.filter(id => byId.has(id)).map(id => byId.get(id));
    slots.forEach((slot, k) => { if (ordered[k]) out[slot] = ordered[k]; });
  }
  (ops.added || []).forEach(({ item, after }) => {
    if (out.some(i => i.id === item.id)) return;
    const at = after == null ? 0 : out.findIndex(i => i.id === after) + 1;
    if (after != null && at === 0) out.push(item);
    else out.splice(at, 0, item);
  });
  return out;
}

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

// ---- Firestore-backed cache --------------------------------------------
// The rest of the app (calendar.js, todo.js, settings.js) calls Store's
// getters synchronously, inline while building render HTML -- that never
// changed, and rewriting every call site to be async was out of scope. So
// instead, Store.startSync() below opens live onSnapshot listeners that keep
// this in-memory cache current, and every getter just reads the cache. Writes
// update the cache immediately (so the very next render sees them, matching
// the old localStorage UX) and fire the real Firestore write in the
// background, unawaited by the caller.
const _cache = {
  accounts: [],
  connections: [],
  households: [],
  events: [],
  categories: [],
  views: [],       // the CURRENT signed-in user's own custom views only (private)
  editTrust: [],   // uids the CURRENT signed-in user has mutual edit-trust with (private)
  notes: [],       // own notes plus any shared with the current user (see the `visibleTo` note below)
  preferences: {}, // the CURRENT signed-in user's own synced appearance settings (private)
  birthdays: [],      // own birthdays plus any shared with the current user (see the `visibleTo` note below)
  birthdayNotes: [],  // the CURRENT signed-in user's own private gift-idea notes only (private)
  noteLooks: {},      // the CURRENT user's own look (colors/photo) for shared lists, keyed by note id (private)
  viewerGrants: [],   // connection ties: { viewerId, ofUid, createdBy, twoWay? } -- see viewersOf/canEditEvent
  connectIndex: null, // the CURRENT user's own connectIndex doc { ids, legacyEditors } (private) -- see syncConnectIndex
  reminders: [],      // standalone reminders ("Blood pressure pill, every day at 8") -- ones I made or I'm reminded by
  dateNotes: [],      // short calendar labels ("Mom flies home") -- own plus any shared with the current user
  monthThemes: {}, monthThemesReady: false,               // own per-month background overrides, one Firestore doc each (private)
  plannerMonthThemes: {}, plannerMonthThemesReady: false,  // same, for the planner's own override tier (private)
};
let _unsubscribers = [];
let _changeListeners = [];

// Deterministic connection doc id -- this (not a random id) is what lets
// Firestore security rules do an O(1) exists() check for "is A connected to
// B" instead of an unindexable query.
function connectionDocId(a, b) {
  return a < b ? `${a}_${b}` : `${b}_${a}`;
}

// hasReminders is a denormalized flag so the reminders cron
// (scripts/send-reminders.js) can query just the events it cares about --
// Firestore has no "this map is non-empty" query, and reading every event
// every run blew through the free plan's 50K reads/day. Clients only ever
// need to get "true" right: a stale true is harmless (the cron clears it),
// a stale false would silently drop reminders.
function hasAnyReminders(reminders) {
  return !!reminders && Object.keys(reminders).length > 0;
}

// visibleTo is a denormalized array of every uid allowed to read an event --
// Firestore security rules can only validate a *live* collection query (as
// opposed to a single-doc get) against conditions the query itself proves,
// so an array-contains field is the standard way to make "which events can I
// see" both a valid live query and a valid rule (see firestore.rules).
function computeVisibleTo(ownerId, participantIds, visibility, customPeople) {
  // Whoever is actually authoring/saving this always stays able to see it,
  // regardless of visibility mode or whether they included themselves as a
  // participant -- e.g. "an appointment for Nick," entered by Bella with
  // only Nick checked as the participant. Without this, that write still
  // succeeds (Firestore rules only care about edit-trust, not visibleTo
  // membership) but the author's OWN device -- which only ever fetches
  // events where visibleTo contains their own uid -- silently loses the
  // event the moment it re-syncs from real data (e.g. on next app launch),
  // even though it's sitting right there on the server the whole time.
  const currentUserId = Store.getCurrentUserId();
  if (visibility === 'private') return Array.from(new Set([...participantIds, currentUserId]));
  if (visibility === 'custom') return Array.from(new Set([...participantIds, ...(customPeople || []), currentUserId]));
  // 'shared' -- every participant, the author, every household co-member of
  // the event's OWNER, and (for whichever participant is the current user)
  // their own plain connections too. The household expansion is what makes
  // "shared" actually mean "my household can see it" rather than "only
  // whoever I explicitly tagged" -- mirroring how household edit-trust
  // already lets any co-member edit ANY of your events without being
  // tagged on them (see addEditTrust/reconcileHouseholdTies); being unable
  // to even SEE an event without being individually tagged was backwards
  // relative to that. 'private' remains the one deliberate opt-out (e.g.
  // excluding the birthday person from their own surprise).
  const ids = new Set([...participantIds, currentUserId]);
  Store.getHouseholdsFor(ownerId).forEach(h => h.memberIds.forEach(id => ids.add(id)));
  participantIds.forEach(pid => {
    if (pid === currentUserId) Store.getConnectedIds(pid).forEach(id => ids.add(id));
    // Viewers (see Store.viewersOf): anyone set up to view a participant
    // sees it, and an event FOR a viewer reaches the people who look after
    // their calendar -- so "Bella adds Mom's appointment" shows for Nick too.
    Store.viewersOf(pid).forEach(id => ids.add(id));
    Store.viewedBy(pid).forEach(id => ids.add(id));
  });
  return Array.from(ids);
}

// Whether an event has any occurrence today or later -- used only by
// reconcileHouseholdTies's visibility backfill below, to decide whether a
// newly-joined household member should be added to an OLD event's
// visibility at all. Deliberately excludes anything entirely in the past,
// even if it's otherwise missing a current household member, so a new
// member's calendar doesn't get flooded with old one-off history -- an
// ongoing or still-recurring series still counts, even if it originally
// started before they joined (see the design discussion this came from).
// expandOccurrences/formatISO are calendar.js's pure date-math helpers --
// safe to call from here since this only ever runs from main.js's
// onSignedIn, well after every script has loaded.
function eventHasUpcomingRelevance(event, todayStr) {
  if (event.type === 'single' && event.endDate && event.endDate > event.date) {
    return event.endDate >= todayStr;
  }
  const farFutureStr = formatISO(new Date(new Date().getFullYear() + 2, 11, 31));
  return expandOccurrences(event, todayStr, farFutureStr).length > 0;
}

// Same denormalized-visibleTo reasoning as computeVisibleTo above, but for
// a birthday: unshared, only its owner can see it; shared, it opens up to
// every co-member across ALL of the owner's households at once (option 1
// from the design discussion -- one flat toggle, not per-household). A
// Set is what makes sharing safe even when the owner and another person
// are in more than one household together -- that person's uid only ever
// lands in here once, so they never end up seeing (or getting synced) a
// duplicate.
function computeBirthdayVisibleTo(ownerId, shared) {
  if (!shared) return [ownerId];
  const ids = new Set([ownerId]);
  Store.getHouseholdsFor(ownerId).forEach(h => h.memberIds.forEach(id => ids.add(id)));
  Store.viewersOf(ownerId).forEach(id => ids.add(id));
  // A viewer's shared birthdays go to the people they view (e.g. Mom's
  // side of the family -> Bella and Nick), never wider.
  Store.viewedBy(ownerId).forEach(id => ids.add(id));
  return Array.from(ids);
}

// Same denormalized-visibleTo shape again, but for a category: deliberately
// NOT household-wide like birthdays -- see the design discussion. Everyone
// currently shares one household, but each person's categories should only
// reach the specific people they pick (you share with Nick, Jo shares with
// Jason, your sister shares with no one), so this is just the owner plus an
// explicit list, same pattern as a note's sharedWith.
// ---- standalone reminders: when they happen. Same logic is copied in
// scripts/send-reminders.js (keep in sync). repeat = { type: 'once' |
// 'daily' | 'weekly' | 'monthly', date: 'YYYY-MM-DD' (the date, or the
// start date), days: [0-6] for weekly (0 = Sunday) }. Monthly uses the
// start date's day of the month (the last day in shorter months). ----
function reminderOccursOn(r, dateStr) {
  const rep = r.repeat || {};
  if (!rep.date || dateStr < rep.date) return false;
  if (rep.type === 'daily') return true;
  if (rep.type === 'weekly') return (rep.days || []).includes(parseISO(dateStr).getDay());
  if (rep.type === 'monthly') {
    const d = parseISO(dateStr);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return d.getDate() === Math.min(parseISO(rep.date).getDate(), lastDay);
  }
  return dateStr === rep.date;
}
// First date strictly after `afterStr` it happens on, or null (a one-time
// reminder that's passed).
function reminderNextDate(r, afterStr) {
  const d = parseISO(afterStr);
  for (let i = 0; i < 400; i++) {
    d.setDate(d.getDate() + 1);
    const str = formatISO(d);
    if (reminderOccursOn(r, str)) return str;
  }
  return null;
}
// When it next goes off from now, on this device's clock (the reminder's
// timeZone is this device's, set when it's saved): { nextOccDate, nextDueAt }.
function reminderNextDue(r) {
  const today = formatISO(new Date());
  const at = dateStr => new Date(`${dateStr}T${r.time || '09:00'}:00`).getTime();
  let d = reminderOccursOn(r, today) && at(today) > Date.now() ? today : reminderNextDate(r, today);
  return d ? { nextOccDate: d, nextDueAt: at(d) } : { nextOccDate: null, nextDueAt: null };
}

function computeCategoryVisibleTo(ownerId, sharedWith) {
  return Array.from(new Set([ownerId, ...(sharedWith || [])]));
}

const Store = {
  // ---- sync lifecycle: call startSync(uid) after Firebase Auth signs
  // someone in, before rendering the app. Returns a promise that resolves
  // once every collection has delivered its first snapshot. ----
  startSync(userId) {
    this.stopSync();
    const db = firebase.firestore();
    const pending = new Set(['accounts', 'connections-a', 'connections-b', 'households', 'events', 'categories', 'views', 'editTrust', 'notes', 'preferences', 'birthdays', 'birthdayNotes', 'dateNotes', 'reminders', 'viewers', 'connectIndex', 'noteLooks', 'monthThemes', 'plannerMonthThemes']);
    // Just what the calendar needs to draw itself correctly (people, events,
    // filters, colors/theme). main.js shows the calendar as soon as these
    // are in; the rest (notes, birthdays, date notes, backgrounds) fill in
    // live a moment later instead of holding up the whole first screen.
    const essential = new Set(['accounts', 'connections-a', 'connections-b', 'households', 'events', 'categories', 'views', 'editTrust', 'preferences', 'viewers']);
    let resolveReady, resolveEssentials;
    const ready = new Promise(res => { resolveReady = res; });
    this.essentialsReady = new Promise(res => { resolveEssentials = res; });
    const settle = key => {
      pending.delete(key);
      essential.delete(key);
      if (essential.size === 0) resolveEssentials();
      if (pending.size === 0) resolveReady();
    };
    const notify = () => this._changeListeners.forEach(fn => fn());

    _unsubscribers.push(db.collection('accounts').onSnapshot(snap => {
      _cache.accounts = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      settle('accounts'); notify();
    }));

    let connA = {}, connB = {};
    const mergeConnections = () => {
      _cache.connections = Object.values({ ...connA, ...connB });
      notify();
    };
    _unsubscribers.push(db.collection('connections').where('a', '==', userId).onSnapshot(snap => {
      connA = {}; snap.forEach(d => { connA[d.id] = d.data(); });
      settle('connections-a'); mergeConnections();
    }));
    _unsubscribers.push(db.collection('connections').where('b', '==', userId).onSnapshot(snap => {
      connB = {}; snap.forEach(d => { connB[d.id] = d.data(); });
      settle('connections-b'); mergeConnections();
    }));

    _unsubscribers.push(db.collection('households').onSnapshot(snap => {
      _cache.households = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      settle('households'); notify();
    }));

    _unsubscribers.push(db.collection('events').where('visibleTo', 'array-contains', userId).onSnapshot(snap => {
      _cache.events = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      settle('events'); notify();
    }));

    // categoryDefs, not the old plain `categories` collection -- see
    // claimLegacyCategoriesIfNeeded and firestore.rules for why the old
    // flat list is a fully separate collection now rather than just an
    // unowned shape within this one.
    _unsubscribers.push(db.collection('categoryDefs').where('visibleTo', 'array-contains', userId).onSnapshot(
      snap => {
        _cache.categories = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        settle('categories'); notify();
      },
      err => {
        console.warn('Categories sync failed:', err.code);
        settle('categories'); notify();
      }
    ));

    _unsubscribers.push(db.collection('views').doc(userId).collection('customViews').onSnapshot(snap => {
      _cache.views = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      settle('views'); notify();
    }));

    // Private per-person index of who I have mutual edit-trust with (i.e.
    // who can add/edit events on my behalf, and vice versa) -- granted only
    // by sharing a household, never by a plain 1:1 connection. See
    // addEditTrust/removeEditTrust and the household join/leave/remove flows.
    _unsubscribers.push(db.collection('editIndex').doc(userId).onSnapshot(snap => {
      _cache.editTrust = (snap.data() && snap.data().ids) || [];
      settle('editTrust'); notify();
    }));

    // Private per-person list of connections who may ADD events to my
    // calendar (and change only the ones they added) -- what the security
    // rules check for connections. Kept up to date by syncConnectIndex.
    _unsubscribers.push(db.collection('connectIndex').doc(userId).onSnapshot(
      snap => {
        _cache.connectIndex = snap.exists ? snap.data() : { ids: [], missing: true };
        settle('connectIndex');
      },
      err => {
        console.warn('Connect index sync failed:', err.code);
        settle('connectIndex');
      }
    ));

    // Same visibleTo pattern as events (see computeVisibleTo/addEvent) but
    // simpler -- a note's visibleTo is just [ownerId, ...sharedWith], no
    // household/connections expansion, since "share with specific people"
    // is meant to be an explicit, one-off list rather than inheriting
    // whoever the owner happens to be connected to.
    _unsubscribers.push(db.collection('notes').where('visibleTo', 'array-contains', userId).onSnapshot(
      snap => {
        // Show the server's lists plus any of this phone's list changes
        // still on their way up (see Store.flushNoteOps).
        _cache.notes = snap.docs.map(d => {
          const note = { id: d.id, ...d.data() };
          const pending = this._noteOps().filter(o => o.noteId === note.id);
          if (pending.length && Array.isArray(note.items)) {
            note.items = pending.reduce((items, o) => applyNoteItemOps(items, o.ops), note.items);
          }
          return note;
        });
        this._noteShown = {};
        _cache.notes.forEach(n => { this._noteShown[n.id] = JSON.parse(JSON.stringify(n.items || [])); });
        settle('notes'); notify();
      },
      // Without an error handler here, a failed query (e.g. the Firestore
      // rules for this collection not deployed yet) leaves 'notes' stuck in
      // `pending` forever, which means startSync()'s returned promise never
      // resolves -- silently hanging the ENTIRE app on the pre-sync skeleton
      // (no events, nothing) for every user, not just breaking notes. Treat
      // a failed notes query as "no notes yet" instead of a fatal condition.
      err => {
        console.warn('Notes sync failed:', err.code);
        settle('notes'); notify();
      }
    ));

    // Per-account APPEARANCE preferences (colors, category order, theme,
    // fonts, backgrounds) -- see getTheme/getColorMap/etc below. Same
    // fully-private, owner-only doc shape as editIndex/views. Every getter
    // below also falls back to this exact device's own localStorage copy
    // (kept in sync by every setter below regardless of whether this write
    // succeeds), so a rules-deploy gap or an offline device never regresses
    // to blank defaults -- same defensive settle-on-error as notes above.
    _unsubscribers.push(db.collection('preferences').doc(userId).onSnapshot(
      snap => {
        _cache.preferences = snap.data() || {};
        settle('preferences'); notify();
      },
      err => {
        console.warn('Preferences sync failed:', err.code);
        settle('preferences'); notify();
      }
    ));

    // Same visibleTo pattern as events/notes above -- a birthday's
    // visibleTo is just its owner alone, or the owner plus every
    // co-member across all their households once shared (see
    // computeBirthdayVisibleTo/addBirthday/updateBirthday).
    _unsubscribers.push(db.collection('birthdays').where('visibleTo', 'array-contains', userId).onSnapshot(
      snap => {
        _cache.birthdays = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        settle('birthdays'); notify();
      },
      err => {
        console.warn('Birthdays sync failed:', err.code);
        settle('birthdays'); notify();
      }
    ));

    // Private gift-idea notes this user has personally written -- one per
    // (birthday, author) pair, deliberately scoped to authorUid == me so
    // this can never accidentally pull in anyone else's notes about a
    // birthday, even ones they wrote about the SAME birthday (see
    // getMyGiftIdeas/setMyGiftIdeas and the birthdayNotes rule).
    _unsubscribers.push(db.collection('birthdayNotes').where('authorUid', '==', userId).onSnapshot(
      snap => {
        _cache.birthdayNotes = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        settle('birthdayNotes'); notify();
      },
      err => {
        console.warn('Birthday notes sync failed:', err.code);
        settle('birthdayNotes'); notify();
      }
    ));

    // Your own look for shared lists (see getNoteLook) -- private, one doc
    // per (you, list), so a background photo only you picked never touches
    // the shared list or anyone else's view of it.
    _unsubscribers.push(db.collection('noteLooks').where('uid', '==', userId).onSnapshot(
      snap => {
        _cache.noteLooks = {};
        snap.docs.forEach(d => { const data = d.data(); _cache.noteLooks[data.noteId] = data; });
        settle('noteLooks'); notify();
      },
      err => {
        console.warn('Note looks sync failed:', err.code);
        settle('noteLooks'); notify();
      }
    ));

    // Viewer grants (one doc per viewer+person they view). Readable by every
    // signed-in user, like households -- saving an event needs to know the
    // viewers of EVERY participant, not just your own.
    _unsubscribers.push(db.collection('viewers').onSnapshot(
      snap => {
        _cache.viewerGrants = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        settle('viewers'); notify();
        // Someone just connected to (or was removed from) me while I'm in
        // the app -- let them add events here right away, not next launch.
        if (_cache.connectIndex) this.syncConnectIndex();
      },
      err => {
        console.warn('Viewers sync failed:', err.code);
        settle('viewers'); notify();
      }
    ));

    // Standalone reminders (To-do tab) -- same visibleTo pattern: the
    // person who made it plus everyone it reminds.
    _unsubscribers.push(db.collection('reminders').where('visibleTo', 'array-contains', userId).onSnapshot(
      snap => {
        _cache.reminders = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        settle('reminders'); notify();
      },
      err => {
        console.warn('Reminders sync failed:', err.code);
        settle('reminders'); notify();
      }
    ));

    // Date notes -- short labels on the calendar that aren't events (see
    // getDateNotesForDate). Same visibleTo pattern and same settle-on-error
    // as notes above, so a rules-deploy gap can't hang the app.
    _unsubscribers.push(db.collection('dateNotes').where('visibleTo', 'array-contains', userId).onSnapshot(
      snap => {
        _cache.dateNotes = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        settle('dateNotes'); notify();
      },
      err => {
        console.warn('Date notes sync failed:', err.code);
        settle('dateNotes'); notify();
      }
    ));

    // Each month's background lives in its OWN document (see the comment
    // on getMonthThemes/setMonthTheme for why) -- this listens to the
    // whole subcollection at once and rebuilds the keyed-by-month-index
    // object every getter already expects. monthThemesReady only flips
    // true on a SUCCESSFUL snapshot, deliberately unlike notes'/birthdays'
    // own error handlers above -- those have nothing worth falling back to
    // on failure, but this does (this device's local mirror of
    // already-saved photos), and a rules-deploy gap must never make an
    // already-saved photo look like it vanished just because the read
    // failed. Leaving it false on error means getMonthThemes() keeps
    // trusting the local fallback until a real snapshot actually arrives.
    _unsubscribers.push(db.collection('preferences').doc(userId).collection('monthThemes').onSnapshot(
      snap => {
        _cache.monthThemes = {};
        snap.docs.forEach(d => { _cache.monthThemes[d.id] = d.data(); });
        _cache.monthThemesReady = true;
        settle('monthThemes'); notify();
      },
      err => {
        console.warn('Month themes sync failed:', err.code);
        settle('monthThemes'); notify();
      }
    ));
    _unsubscribers.push(db.collection('preferences').doc(userId).collection('plannerMonthThemes').onSnapshot(
      snap => {
        _cache.plannerMonthThemes = {};
        snap.docs.forEach(d => { _cache.plannerMonthThemes[d.id] = d.data(); });
        _cache.plannerMonthThemesReady = true;
        settle('plannerMonthThemes'); notify();
      },
      err => {
        console.warn('Planner month themes sync failed:', err.code);
        settle('plannerMonthThemes'); notify();
      }
    ));

    return ready;
  },
  stopSync() {
    _unsubscribers.forEach(fn => fn());
    _unsubscribers = [];
    _cache.accounts = []; _cache.connections = []; _cache.households = [];
    _cache.events = []; _cache.categories = []; _cache.views = []; _cache.editTrust = [];
    _cache.notes = []; _cache.preferences = {};
    _cache.birthdays = []; _cache.birthdayNotes = []; _cache.dateNotes = []; _cache.reminders = []; _cache.viewerGrants = []; _cache.connectIndex = null; _cache.noteLooks = {};
    this._connectIndexReady = false;
    _cache.monthThemes = {}; _cache.monthThemesReady = false;
    _cache.plannerMonthThemes = {}; _cache.plannerMonthThemesReady = false;
  },
  // Registers a callback fired after every live cache update (i.e. a change
  // made by someone else, or on another device, arrived). main.js uses this
  // to re-render the active tab so remote changes show up without a reload.
  onDataChange(fn) {
    this._changeListeners.push(fn);
  },
  _changeListeners,

  // ---- per-account appearance preferences (colors, order, theme, fonts,
  // backgrounds) -- see startSync's `preferences` listener above. Every
  // setting below reads the synced value if present, else falls back to
  // this exact device's own localStorage copy (which every setter keeps
  // updated regardless of whether the Firestore write succeeds), so a
  // rules-deploy gap or an offline device never regresses to blank
  // defaults -- it just keeps behaving like it always did before this
  // existed. ----
  _pref(key) {
    return (_cache.preferences && Object.prototype.hasOwnProperty.call(_cache.preferences, key)) ? _cache.preferences[key] : undefined;
  },
  _syncPref(userId, key, value) {
    _cache.preferences = { ..._cache.preferences, [key]: value };
    firebase.firestore().collection('preferences').doc(userId).set({ [key]: value }, { merge: true }).catch(err => {
      console.warn('Preference sync failed for', key, err.code);
    });
  },

  // ---- accounts ----
  getAccounts() {
    return _cache.accounts;
  },
  getAccount(id) {
    return _cache.accounts.find(a => a.id === id);
  },
  // Called once, right after Firebase Auth creates a new user -- picks a
  // color round-robin like before, via a one-time count read (not the live
  // cache, which may not be populated yet this early in signup).
  async createAccountDoc(userId, name, email) {
    const db = firebase.firestore();
    const countSnap = await db.collection('accounts').get();
    const defaultColor = DEFAULT_COLORS[countSnap.size % DEFAULT_COLORS.length];
    // timezone anchors "3pm" on this person's events to an actual instant,
    // for the reminders scheduler (which runs outside any browser and has
    // no "local time" of its own) -- not user-facing, just captured once.
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const account = { name, email: email.trim().toLowerCase(), defaultColor, timezone, deviceTokens: [] };
    await db.collection('accounts').doc(userId).set(account);
    // Private per-person index of who has mutual edit-trust with them (see
    // the _cache.editTrust comment in startSync above), used only by
    // Firestore security rules to check "can the requester edit this
    // event's owner's events" -- kept separate from the public `accounts`
    // doc for privacy, and keyed directly by uid (not a composite key)
    // because rules can only reliably get() a path built from a single
    // direct value, not a concatenated one.
    await db.collection('editIndex').doc(userId).set({ ids: [] });
    return { id: userId, ...account };
  },
  updateAccount(id, patch) {
    const idx = _cache.accounts.findIndex(a => a.id === id);
    if (idx >= 0) _cache.accounts[idx] = { ..._cache.accounts[idx], ...patch };
    firebase.firestore().collection('accounts').doc(id).update(patch);
  },
  // Registers this browser/device for push notifications -- arrayUnion so
  // signing in on a second device adds a token instead of replacing the first.
  addDeviceToken(userId, token) {
    const idx = _cache.accounts.findIndex(a => a.id === userId);
    if (idx >= 0) {
      const tokens = _cache.accounts[idx].deviceTokens || [];
      if (!tokens.includes(token)) _cache.accounts[idx] = { ..._cache.accounts[idx], deviceTokens: [...tokens, token] };
    }
    firebase.firestore().collection('accounts').doc(userId)
      .update({ deviceTokens: firebase.firestore.FieldValue.arrayUnion(token) });
  },
  // Stops reminders being sent to this specific device without touching the
  // browser's own notification permission (which JS can never revoke).
  removeDeviceToken(userId, token) {
    const idx = _cache.accounts.findIndex(a => a.id === userId);
    if (idx >= 0) {
      const tokens = (_cache.accounts[idx].deviceTokens || []).filter(t => t !== token);
      _cache.accounts[idx] = { ..._cache.accounts[idx], deviceTokens: tokens };
    }
    firebase.firestore().collection('accounts').doc(userId)
      .update({ deviceTokens: firebase.firestore.FieldValue.arrayRemove(token) });
  },
  // Back-compat alias used throughout the UI: a generic "look up this id" helper.
  getPerson(id) {
    return this.getAccount(id);
  },
  updatePerson(id, patch) {
    this.updateAccount(id, patch);
  },

  // ---- connections (mutual, pairwise; only accepted connections are stored).
  // Note: the live cache only ever contains connections involving the
  // *current* signed-in user (that's what the security rules allow), which
  // matches every real call site below -- isConnected/addConnection/etc are
  // never called for a pair that doesn't include the current user. ----
  isConnected(a, b) {
    return _cache.connections.some(c => (c.a === a && c.b === b) || (c.a === b && c.b === a));
  },
  // Visibility only -- does NOT grant edit access (see addEditTrust, which
  // only households grant).
  addConnection(a, b, extra) {
    if (a === b || this.isConnected(a, b)) return;
    const conn = { a, b, createdAt: Date.now(), ...(extra || {}) };
    _cache.connections.push(conn);
    firebase.firestore().collection('connections').doc(connectionDocId(a, b)).set(conn);
  },
  // Unilateral + silent: either side can remove without the other's approval,
  // and it also prunes the removed person out of the remover's saved views.
  // Never touches edit-trust -- that's household-managed (see
  // removeHouseholdMember), independent of this.
  removeConnection(userId, otherId) {
    _cache.connections = _cache.connections.filter(c =>
      !((c.a === userId && c.b === otherId) || (c.a === otherId && c.b === userId))
    );
    // Swallowed catch: removeHouseholdMember also calls this for pairs that
    // may not include the current signed-in user, which the connections
    // delete rule (must be one of the two parties) correctly rejects.
    firebase.firestore().collection('connections').doc(connectionDocId(userId, otherId)).delete().catch(() => {});
    if (userId === this.getCurrentUserId()) {
      _cache.views.filter(v => (v.peopleIds || []).includes(otherId)).forEach(v => {
        const peopleIds = v.peopleIds.filter(id => id !== otherId);
        this._updateOwnView(userId, v.id, { peopleIds });
      });
    }
  },
  // ---- edit-trust (mutual; granted only by sharing a household -- see
  // acceptInvite's household branch and removeHouseholdMember. A plain 1:1
  // connection above never touches this.) ----
  isEditTrusted(otherId) {
    return _cache.editTrust.includes(otherId);
  },
  getEditTrustedIds() {
    return _cache.editTrust;
  },

  // ---- connections (shown as "Connections" in Settings; stored as
  // `viewers` grants for history): someone like a parent, tied to chosen
  // household members. Both sides see each other's shared events and can
  // ADD events to each other's calendars, but each person can only change
  // or delete the events they added themselves (events record `createdBy`).
  // Granted only by accepting a 'viewer' invite link. Grants made before
  // this was two-way have no `twoWay` flag: back then only the household
  // side could add, so their old events stay editable by them (see
  // isLegacyHelper). ----
  viewersOf(uid) {
    return _cache.viewerGrants.filter(g => g.ofUid === uid).map(g => g.viewerId);
  },
  viewedBy(viewerId) {
    return _cache.viewerGrants.filter(g => g.viewerId === viewerId).map(g => g.ofUid);
  },
  getViewerGrants() {
    return _cache.viewerGrants;
  },
  sharesHousehold(a, b) {
    return _cache.households.some(h => h.memberIds.includes(a) && h.memberIds.includes(b));
  },
  // a and b are tied by a connection grant (either direction) and aren't
  // also in a household together (household rights win if they are).
  isConnectionPair(a, b) {
    if (!a || !b || a === b || this.sharesHousehold(a, b)) return false;
    return _cache.viewerGrants.some(g => (g.viewerId === a && g.ofUid === b) || (g.viewerId === b && g.ofUid === a));
  },
  // Everyone tied to `uid` as a connection.
  connectionsOf(uid) {
    const ids = new Set([...this.viewersOf(uid), ...this.viewedBy(uid)]);
    return [...ids].filter(id => this.isConnectionPair(uid, id));
  },
  // Old one-way grant: `helperId` used to have full edit rights on
  // `ownerId`'s calendar, so events from back then (no createdBy) stay theirs.
  isLegacyHelper(helperId, ownerId) {
    return _cache.viewerGrants.some(g => g.viewerId === ownerId && g.ofUid === helperId && !g.twoWay);
  },
  // Whose calendar the current user may ADD events to: their own, a
  // household member's, or a connection's.
  canEditCalendarOf(otherId) {
    const me = this.getCurrentUserId();
    if (!otherId || otherId === me) return true;
    if (this.isConnectionPair(me, otherId)) return true;
    return this.isEditTrusted(otherId);
  },
  // Whether the current user may change/delete this event. Mirrors the
  // events rule in firestore.rules: an event a connection added is theirs
  // alone; a connection can only change what they added; otherwise the
  // owner and their household can.
  canEditEvent(ev) {
    const me = this.getCurrentUserId();
    const owner = ev.ownerId;
    const by = ev.createdBy;
    if (by && by !== me && this.isConnectionPair(by, owner)) return false;
    if (!owner || owner === me) return true;
    if (this.isConnectionPair(me, owner)) return by === me || (!by && this.isLegacyHelper(me, owner));
    return this.isEditTrusted(owner);
  },
  async createViewerInvite(ownerId, viewOf) {
    const code = uid();
    await firebase.firestore().collection('invites').doc(code)
      .set({ type: 'viewer', ownerId, viewOf, householdId: null, revoked: false, createdAt: Date.now() });
    return code;
  },
  // Keeps my private connectIndex (who may add events to my calendar) in
  // step with my connection grants. Only I can write my own, so every
  // device fixes its own -- right after accepting an invite, at sign-in,
  // and whenever grants change while the app is open. The first time it
  // runs it also records which old one-way helpers keep their pre-existing
  // events (legacyEditors) and drops them from my editIndex, so they stop
  // having full household-style rights over my calendar.
  syncConnectIndex() {
    const me = this.getCurrentUserId();
    if (!me || !this._connectIndexReady || !_cache.connectIndex) return;
    const want = this.connectionsOf(me).sort();
    const cur = _cache.connectIndex;
    const have = (cur.ids || []).slice().sort();
    const db = firebase.firestore();
    const legacy = _cache.viewerGrants.filter(g => g.viewerId === me && !g.twoWay).map(g => g.ofUid);
    const needsLegacy = !('legacyEditors' in cur);
    // Old one-way helpers lose full household-style rights over my
    // calendar -- only once the new index is saved, so they never lose
    // access to their old events in between.
    const dropOldEditRights = () => {
      const drop = want.filter(id => _cache.editTrust.includes(id));
      if (!drop.length) return;
      _cache.editTrust = _cache.editTrust.filter(id => !drop.includes(id));
      return db.collection('editIndex').doc(me).update({ ids: firebase.firestore.FieldValue.arrayRemove(...drop) });
    };
    if (needsLegacy || want.join() !== have.join()) {
      const doc = { ids: want, legacyEditors: needsLegacy ? legacy : (cur.legacyEditors || []) };
      _cache.connectIndex = doc;
      db.collection('connectIndex').doc(me).set(doc).then(dropOldEditRights)
        .catch(err => console.warn('Connect index update failed:', err.code));
    } else {
      Promise.resolve(dropOldEditRights()).catch(() => {});
    }
  },
  // Removes the connection between the current user and `otherId`: if they
  // connected to my household, their ties to every household person I can
  // act for go too; if I'm the one who connected, just my own ties. Strips
  // them from those people's events (they stay on events they're actually
  // ON). Other people's leftovers are cleaned up by their own device next
  // time it opens (see reconcileViewerAccess/syncConnectIndex).
  removeViewer(otherId) {
    const me = this.getCurrentUserId();
    const db = firebase.firestore();
    const grants = _cache.viewerGrants.filter(g =>
      (g.viewerId === otherId && (g.ofUid === me || this.isEditTrusted(g.ofUid)))
      || (g.viewerId === me && g.ofUid === otherId));
    const ofIds = new Set(grants.map(g => (g.viewerId === otherId ? g.ofUid : me)));
    _cache.viewerGrants = _cache.viewerGrants.filter(g => !grants.includes(g));
    grants.forEach(g => db.collection('viewers').doc(g.id).delete().catch(err => console.warn('Remove connection failed', err.code)));
    _cache.events.forEach(e => {
      if (!(e.visibleTo || []).includes(otherId) || e.ownerId === otherId) return;
      const pids = e.participantIds || [e.ownerId];
      if (pids.includes(otherId) || !pids.some(pid => ofIds.has(pid)) || !this.canEditEvent(e)) return;
      this.updateEvent(e.id, { visibleTo: e.visibleTo.filter(id => id !== otherId) });
    });
    const conn = _cache.connections.find(c => (c.a === me && c.b === otherId) || (c.a === otherId && c.b === me));
    if (conn && conn.viaViewer && !this.isConnectionPair(me, otherId)) this.removeConnection(me, otherId);
    if (!this.isConnectionPair(me, otherId)) {
      // Take myself off their list of who can add to their calendar (and
      // any old full-edit grant from before connections were two-way).
      db.collection('connectIndex').doc(otherId).update({ ids: firebase.firestore.FieldValue.arrayRemove(me) }).catch(() => {});
      db.collection('editIndex').doc(otherId).update({ ids: firebase.firestore.FieldValue.arrayRemove(me) }).catch(() => {});
    }
    this.syncConnectIndex();
    _cache.birthdays.filter(b => b.ownerId === me && b.shared).forEach(b => this.updateBirthday(me, b.id, { shared: true }));
  },
  // Every sign-in, quietly brings connection access up to date:
  //  - adds connections to upcoming shared events/birthdays they should see
  //    (covers events from before they joined)
  //  - syncs who may add to my calendar (syncConnectIndex)
  //  - drops leftover ties once a connection has been removed (connections
  //    created by the invite link, and old one-way edit grants).
  reconcileViewerAccess(userId) {
    this._connectIndexReady = true;
    this.syncConnectIndex();
    const todayStr = formatISO(new Date());
    _cache.events.forEach(e => {
      if (e.visibility !== 'shared' || !this.canEditEvent(e)) return;
      const want = new Set();
      (e.participantIds || [e.ownerId]).forEach(pid => {
        this.viewersOf(pid).forEach(id => want.add(id));
        this.viewedBy(pid).forEach(id => want.add(id));
      });
      const missing = [...want].filter(id => !(e.visibleTo || []).includes(id));
      if (!missing.length || !eventHasUpcomingRelevance(e, todayStr)) return;
      this.updateEvent(e.id, { visibleTo: Array.from(new Set([...(e.visibleTo || []), ...missing])) });
    });
    _cache.birthdays.filter(b => b.ownerId === userId && b.shared).forEach(b => {
      const want = computeBirthdayVisibleTo(userId, true);
      const have = b.visibleTo || [];
      if (want.length !== have.length || want.some(id => !have.includes(id))) this.updateBirthday(userId, b.id, { shared: true });
    });
    _cache.connections.filter(c => c.viaViewer && (c.a === userId || c.b === userId)).forEach(c => {
      const other = c.a === userId ? c.b : c.a;
      const stillTied = _cache.viewerGrants.some(g => (g.viewerId === other && g.ofUid === userId) || (g.viewerId === userId && g.ofUid === other));
      if (!stillTied) this.removeConnection(userId, other);
    });
    const helpers = this._pref('viewerHelpers') || [];
    const stale = helpers.filter(id => !_cache.viewerGrants.some(g => g.viewerId === userId && g.ofUid === id));
    if (stale.length) {
      const coMembers = new Set(this.getHouseholdsFor(userId).flatMap(h => h.memberIds));
      const toDrop = stale.filter(id => !coMembers.has(id));
      if (toDrop.length) {
        firebase.firestore().collection('editIndex').doc(userId)
          .update({ ids: firebase.firestore.FieldValue.arrayRemove(...toDrop) }).catch(() => {});
        _cache.editTrust = _cache.editTrust.filter(id => !toDrop.includes(id));
      }
      this._syncPref(userId, 'viewerHelpers', helpers.filter(id => !stale.includes(id)));
    }
  },
  addEditTrust(a, b) {
    if (a === b) return;
    const db = firebase.firestore();
    if (a === this.getCurrentUserId() && !_cache.editTrust.includes(b)) _cache.editTrust.push(b);
    if (b === this.getCurrentUserId() && !_cache.editTrust.includes(a)) _cache.editTrust.push(a);
    // .set(..., {merge:true}) instead of .update() -- accounts created
    // before editIndex existed never got their doc from createAccountDoc's
    // one-time init, so .update() permanently fails with "No document to
    // update" for them on every single sign-in (reconcileHouseholdTies
    // retries this every time, since the missing doc means the local
    // isEditTrusted() check can never see it as already done). A merge-set
    // creates the doc on first write instead of requiring it to pre-exist,
    // which self-heals this permanently after just one successful call.
    db.collection('editIndex').doc(a).set({ ids: firebase.firestore.FieldValue.arrayUnion(b) }, { merge: true }).catch(err => {
      console.warn('addEditTrust failed for', a, err.code);
    });
    db.collection('editIndex').doc(b).set({ ids: firebase.firestore.FieldValue.arrayUnion(a) }, { merge: true }).catch(err => {
      console.warn('addEditTrust failed for', b, err.code);
    });
  },
  removeEditTrust(a, b) {
    const db = firebase.firestore();
    if (a === this.getCurrentUserId()) _cache.editTrust = _cache.editTrust.filter(id => id !== b);
    if (b === this.getCurrentUserId()) _cache.editTrust = _cache.editTrust.filter(id => id !== a);
    // Fire-and-forget with a swallowed catch: whichever side isn't the
    // current signed-in user will be rejected by the editIndex security
    // rule (you can only touch your own index, or append/remove exactly
    // your own uid elsewhere) when a third household member removes two
    // *other* people from a shared household -- that pair's tie is left
    // for one of them to clean up next time their own client is active.
    db.collection('editIndex').doc(a).update({ ids: firebase.firestore.FieldValue.arrayRemove(b) }).catch(() => {});
    db.collection('editIndex').doc(b).update({ ids: firebase.firestore.FieldValue.arrayRemove(a) }).catch(() => {});
  },
  getConnectedIds(userId) {
    return _cache.connections
      .filter(c => c.a === userId || c.b === userId)
      .map(c => (c.a === userId ? c.b : c.a));
  },
  // ---- per-account custom order for known people (participant pickers,
  // views' default peopleIds, etc.) -- same reasoning as category order:
  // purely a personal display preference, so Jo can put herself first and
  // you can keep yourself and Nick first, independent of each other. New
  // connections nobody's placed yet just land at the end until dragged. ----
  getPersonOrder(userId) {
    const synced = this._pref('personOrder');
    if (synced !== undefined) return synced;
    return readJSON(`fc_personOrder_${userId}`, []);
  },
  setPersonOrder(userId, orderedIds) {
    writeJSON(`fc_personOrder_${userId}`, orderedIds);
    this._syncPref(userId, 'personOrder', orderedIds);
  },
  // "Known people" = the accounts a given user is allowed to see/act on:
  // themselves (always first) + accepted connections, in this user's own
  // custom order (see getPersonOrder/setPersonOrder above).
  getKnownPeople(userId) {
    const me = this.getAccount(userId);
    const connectedAccounts = this.getConnectedIds(userId).map(id => this.getAccount(id)).filter(Boolean);
    const order = this.getPersonOrder(userId);
    const byId = new Map(connectedAccounts.map(p => [p.id, p]));
    const placed = order.map(id => byId.get(id)).filter(Boolean);
    const placedSet = new Set(placed.map(p => p.id));
    const rest = connectedAccounts.filter(p => !placedSet.has(p.id));
    const connected = [...placed, ...rest];
    return me ? [me, ...connected] : connected;
  },

  // ---- households (named group of accounts; bulk-invite convenience only, not a shared login) ----
  getHouseholds() {
    return _cache.households;
  },
  // Self-heal: makes sure the signed-in user has a connection + edit-trust
  // with every co-member of every household they're in. Covers people whose
  // roster entry predates a fix to the join flow (or any write that only
  // partially landed) -- addConnection/addEditTrust are both no-ops if the
  // tie already exists, so running this on every sign-in is cheap and safe.
  reconcileHouseholdTies(userId) {
    const households = this.getHouseholdsFor(userId);
    households.forEach(h => {
      h.memberIds.filter(id => id !== userId).forEach(otherId => {
        if (!this.isConnected(userId, otherId)) this.addConnection(userId, otherId);
        if (!this.isEditTrusted(otherId)) this.addEditTrust(userId, otherId);
      });
    });
    // Backfills visibility on this user's own SHARED events for anyone
    // newly in their household who isn't in visibleTo yet -- visibleTo is
    // only ever computed once, at write time (see computeVisibleTo), so
    // someone who joins a household later never automatically becomes
    // able to see events created before they joined without this running.
    // Cheap to run every sign-in: it only reads the already-synced local
    // cache (no extra Firestore reads), and only ever WRITES for events
    // that are both missing someone AND still relevant today or later
    // (see eventHasUpcomingRelevance) -- once caught up, this is a no-op
    // until the next new member joins. Private events are never touched:
    // computeVisibleTo doesn't expand those by household membership at
    // all, so there's nothing here to fix for them.
    const currentMemberIds = new Set();
    households.forEach(h => h.memberIds.forEach(id => { if (id !== userId) currentMemberIds.add(id); }));
    if (!currentMemberIds.size) return;
    const todayStr = formatISO(new Date());
    _cache.events
      .filter(e => e.ownerId === userId && e.visibility === 'shared')
      .forEach(e => {
        const missing = Array.from(currentMemberIds).filter(id => !e.visibleTo.includes(id));
        if (!missing.length) return;
        if (!eventHasUpcomingRelevance(e, todayStr)) return;
        this.updateEvent(e.id, { visibleTo: Array.from(new Set([...e.visibleTo, ...missing])) });
      });
  },
  getHouseholdsFor(userId) {
    return _cache.households.filter(h => h.memberIds.includes(userId));
  },
  createHousehold(name, founderId) {
    const id = uid();
    const household = { id, name, memberIds: [founderId] };
    _cache.households.push(household);
    firebase.firestore().collection('households').doc(id).set({ name, memberIds: [founderId] });
    return household;
  },
  addHouseholdMember(householdId, userId) {
    const h = _cache.households.find(h => h.id === householdId);
    if (h && !h.memberIds.includes(userId)) h.memberIds = [...h.memberIds, userId];
    firebase.firestore().collection('households').doc(householdId)
      .update({ memberIds: firebase.firestore.FieldValue.arrayUnion(userId) });
  },
  // Any current member can remove any member, including themselves ("leave").
  // Severs the visibility + edit-trust that membership granted with every
  // other remaining member. Note: this can only fully sever ties the acting
  // user is themselves party to (security rules require you to be one of
  // the two people in a connection/edit-trust pair to touch it) -- for a
  // pair of two *other* remaining members, removeEditTrust's write is
  // rejected and silently skipped; the next time either of them has the app
  // open, their own client's household-membership check would need to
  // reconcile it (not yet built -- a known gap for 3+ person households).
  removeHouseholdMember(householdId, memberId) {
    const h = _cache.households.find(hh => hh.id === householdId);
    if (!h) return;
    const newMemberIds = h.memberIds.filter(id => id !== memberId);
    h.memberIds = newMemberIds;
    firebase.firestore().collection('households').doc(householdId).update({ memberIds: newMemberIds });
    newMemberIds.forEach(otherId => {
      this.removeConnection(memberId, otherId);
      this.removeEditTrust(memberId, otherId);
    });
  },

  // ---- invites (shareable links/codes; reusable until revoked). Not
  // live-cached -- looked up on demand (accept-invite flow, or opening the
  // Settings invite-link UI), so these are the only Store methods in this
  // section that return promises instead of reading synchronously. ----
  // type: 'individual_connect' | 'household_member' | 'household_connect'
  async getOrCreateInvite(type, ownerId, householdId = null) {
    const db = firebase.firestore();
    const snap = await db.collection('invites')
      .where('ownerId', '==', ownerId).where('type', '==', type).where('householdId', '==', householdId).get();
    const existing = snap.docs.find(d => !d.data().revoked);
    if (existing) return existing.id;
    const code = uid();
    await db.collection('invites').doc(code).set({ type, ownerId, householdId, revoked: false });
    return code;
  },
  async revokeInvite(code) {
    await firebase.firestore().collection('invites').doc(code).update({ revoked: true });
  },
  async resolveInvite(code) {
    const doc = await firebase.firestore().collection('invites').doc(code).get();
    if (!doc.exists) return null;
    const invite = { code, ...doc.data() };
    return invite.revoked ? null : invite;
  },
  // Returns { ok: true } or { ok: false, reason } — never partially applies.
  async acceptInvite(code, acceptingUserId) {
    const invite = await this.resolveInvite(code);
    if (!invite) return { ok: false, reason: 'This invite link is no longer valid.' };
    if (invite.type === 'individual_connect') {
      if (invite.ownerId === acceptingUserId) return { ok: false, reason: "That's your own invite link." };
      this.addConnection(invite.ownerId, acceptingUserId);
      return { ok: true, connectedTo: [invite.ownerId] };
    }
    // Both invite types land here and behave identically: joining a
    // household always means full mutual visibility *and* mutual edit-trust
    // with everyone currently in it (via real pairwise connections/edit
    // grants, reusing the same mechanisms a direct connection would use)
    // *and* joining the roster, so the next person who joins connects to
    // you too. A household is just a standing group -- there's no "member
    // but can't see or touch anything" state. (Two type strings still
    // recognized so an already-shared old invite link keeps working.)
    if (invite.type === 'household_member' || invite.type === 'household_connect') {
      const household = this.getHouseholds().find(h => h.id === invite.householdId);
      if (!household) return { ok: false, reason: 'This household no longer exists.' };
      const others = household.memberIds.filter(id => id !== acceptingUserId);
      others.forEach(id => {
        this.addConnection(id, acceptingUserId);
        this.addEditTrust(id, acceptingUserId);
      });
      this.addHouseholdMember(invite.householdId, acceptingUserId);
      return { ok: true, connectedTo: others, joinedHousehold: invite.householdId };
    }
    // Connection (type 'viewer' for history): ties the accepter to the
    // chosen people -- both sides see each other's shared events and can
    // add events to each other's calendars, changing only what they added.
    // Grants are written first -- the security rules check them against
    // this invite -- then the visibility ties and my connectIndex.
    if (invite.type === 'viewer') {
      const ofIds = (invite.viewOf || []).filter(id => id !== acceptingUserId);
      if (!ofIds.length) return { ok: false, reason: 'This invite link is no longer valid.' };
      const db = firebase.firestore();
      try {
        await Promise.all(ofIds.map(ofUid => {
          const grant = { viewerId: acceptingUserId, ofUid, createdBy: invite.ownerId, inviteCode: code, createdAt: Date.now(), twoWay: true };
          const id = `${acceptingUserId}_${ofUid}`;
          if (!_cache.viewerGrants.some(g => g.id === id)) _cache.viewerGrants.push({ id, ...grant });
          return db.collection('viewers').doc(id).set(grant);
        }));
      } catch (err) {
        console.warn('Viewer accept failed:', err.code);
        return { ok: false, reason: "Couldn't accept this invite -- check your connection and try again." };
      }
      ofIds.forEach(ofUid => this.addConnection(ofUid, acceptingUserId, { viaViewer: true }));
      this.syncConnectIndex();
      return { ok: true, connectedTo: ofIds, viewer: true };
    }
    return { ok: false, reason: 'Unknown invite type.' };
  },

  // ---- current user (device identity) -- now just a thin read of Firebase
  // Auth's own persisted session instead of a manual localStorage flag. ----
  getCurrentUserId() {
    const user = firebase.auth().currentUser;
    return user ? user.uid : null;
  },

  // ---- events ----
  getEvents() {
    return _cache.events;
  },
  addEvent(event) {
    const id = event.id || uid();
    // Who added it -- a connection can only change events they added
    // themselves (see canEditEvent and the events rule).
    event = { ...event, createdBy: this.getCurrentUserId() };
    const participantIds = event.participantIds || [event.ownerId];
    const visibleTo = computeVisibleTo(event.ownerId, participantIds, event.visibility, event.customPeople);
    const full = { ...event, id, participantIds, visibleTo, hasReminders: hasAnyReminders(event.reminders) };
    _cache.events.push(full);
    firebase.firestore().collection('events').doc(id).set(full);
  },
  updateEvent(id, patch) {
    const idx = _cache.events.findIndex(e => e.id === id);
    if (idx < 0) return;
    const merged = { ..._cache.events[idx], ...patch };
    if ('visibility' in patch || 'customPeople' in patch || 'ownerId' in patch || 'participantIds' in patch) {
      const participantIds = merged.participantIds || [merged.ownerId];
      merged.visibleTo = computeVisibleTo(merged.ownerId, participantIds, merged.visibility, merged.customPeople);
    }
    merged.hasReminders = hasAnyReminders(merged.reminders);
    _cache.events[idx] = merged;
    firebase.firestore().collection('events').doc(id).set(merged);
  },
  deleteEvent(id) {
    _cache.events = _cache.events.filter(e => e.id !== id);
    firebase.firestore().collection('events').doc(id).delete();
  },
  // Reminders are per-viewer (two people who can both see an event may want
  // different reminder times, or none). This uses a targeted dot-notation
  // update instead of updateEvent's full-document merge-then-set, so setting
  // your own reminder can never clobber someone else's concurrent edit to
  // the same event (title, another person's reminder, etc).
  // minutes: a number (one reminder), an array (up to 3), or null (none).
  setMyReminder(eventId, userId, minutes) {
    if (Array.isArray(minutes) && !minutes.length) minutes = null;
    const idx = _cache.events.findIndex(e => e.id === eventId);
    if (idx >= 0) {
      const reminders = { ..._cache.events[idx].reminders };
      if (minutes == null) delete reminders[userId];
      else reminders[userId] = minutes;
      _cache.events[idx] = { ..._cache.events[idx], reminders, ...(minutes == null ? {} : { hasReminders: true }) };
    }
    const field = `reminders.${userId}`;
    // Removing never clears hasReminders here -- this device can't know
    // whether someone else just added theirs. The cron clears stale flags.
    const update = minutes == null
      ? { [field]: firebase.firestore.FieldValue.delete() }
      : { [field]: minutes, hasReminders: true };
    firebase.firestore().collection('events').doc(eventId).update(update);
  },
  // ---- standalone reminders (To-do tab). Sent by scripts/send-reminders.js,
  // which only reads ones whose nextDueAt has come (so lots of reminders
  // never add up to lots of reads). state = this occurrence's progress:
  // { occDate, n, first, last, alerted, doneBy, doneAt } -- one "Got it"
  // from anyone it reminds counts for everyone. ----
  getReminders() {
    return _cache.reminders;
  },
  addReminder(r) {
    const me = this.getCurrentUserId();
    const id = uid();
    const full = {
      ...r, id, createdBy: me, createdAt: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      visibleTo: Array.from(new Set([me, ...(r.remindIds || [])])),
      ...reminderNextDue(r),
    };
    _cache.reminders.push(full);
    firebase.firestore().collection('reminders').doc(id).set(full)
      .catch(err => console.warn('Add reminder failed:', err.code));
  },
  updateReminder(id, patch) {
    const idx = _cache.reminders.findIndex(r => r.id === id);
    if (idx < 0) return;
    const merged = { ..._cache.reminders[idx], ...patch, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    merged.visibleTo = Array.from(new Set([merged.createdBy, ...(merged.remindIds || [])]));
    Object.assign(merged, reminderNextDue(merged));
    _cache.reminders[idx] = merged;
    firebase.firestore().collection('reminders').doc(id).set(merged)
      .catch(err => console.warn('Update reminder failed:', err.code));
  },
  deleteReminder(id) {
    _cache.reminders = _cache.reminders.filter(r => r.id !== id);
    firebase.firestore().collection('reminders').doc(id).delete()
      .catch(err => console.warn('Delete reminder failed:', err.code));
  },
  // Same rights as events: whoever made it, or their household. A
  // connection's reminders are theirs alone.
  canEditReminder(r) {
    const me = this.getCurrentUserId();
    return r.createdBy === me || (this.isEditTrusted(r.createdBy) && !this.isConnectionPair(me, r.createdBy));
  },
  // "Got it" for one day's reminder -- also works before it has gone off
  // (e.g. trash already out), which stops it sending at all that day.
  // "Later": remind just me again in `minutes` (scripts/send-reminders.js
  // sends it, and pauses my repeats until then).
  snoozeReminder(id, occDate, minutes) {
    const me = this.getCurrentUserId();
    const idx = _cache.reminders.findIndex(r => r.id === id);
    if (idx < 0) return;
    const r = _cache.reminders[idx];
    if (!r.state || r.state.occDate !== occDate) return;
    const until = Date.now() + minutes * 60 * 1000;
    const snoozeAt = Math.min(r.snoozeAt || Infinity, until);
    _cache.reminders[idx] = { ...r, snoozeAt, state: { ...r.state, snoozes: { ...(r.state.snoozes || {}), [me]: until } } };
    firebase.firestore().collection('reminders').doc(id)
      .update({ [`state.snoozes.${me}`]: until, snoozeAt })
      .catch(err => console.warn('Later failed:', err.code));
  },
  // Same "Later" for an event's reminder (the Got it pop-up).
  snoozeEventReminder(eventId, key, minutes) {
    const me = this.getCurrentUserId();
    const idx = _cache.events.findIndex(e => e.id === eventId);
    if (idx < 0) return;
    const until = Date.now() + minutes * 60 * 1000;
    const e = _cache.events[idx];
    const snoozes = { ...(e.reminderSnoozes || {}) };
    snoozes[key] = { ...(snoozes[key] || {}), [me]: until };
    _cache.events[idx] = { ...e, reminderSnoozes: snoozes };
    firebase.firestore().collection('events').doc(eventId)
      .update({ [`reminderSnoozes.${key}.${me}`]: until })
      .catch(err => console.warn('Later failed:', err.code));
  },
  gotItReminder(id, occDate) {
    const me = this.getCurrentUserId();
    const idx = _cache.reminders.findIndex(r => r.id === id);
    if (idx < 0) return;
    const r = _cache.reminders[idx];
    const db = firebase.firestore().collection('reminders').doc(id);
    const now = Date.now();
    if (r.state && r.state.occDate === occDate) {
      _cache.reminders[idx] = { ...r, state: { ...r.state, doneBy: me, doneAt: now } };
      db.update({ 'state.doneBy': me, 'state.doneAt': now }).catch(err => console.warn('Got it failed:', err.code));
    } else {
      _cache.reminders[idx] = { ...r, state: { occDate, doneBy: me, doneAt: now } };
      db.update({ state: { occDate, doneBy: me, doneAt: now } }).catch(err => console.warn('Got it failed:', err.code));
    }
  },
  // "Got it" on a repeat reminder (see scripts/send-reminders.js) -- stops
  // the repeats for that one reminder. Targeted update like setMyReminder,
  // so anyone who can see the event can mark their OWN reminder as seen.
  ackReminder(eventId, key) {
    const idx = _cache.events.findIndex(e => e.id === eventId);
    if (idx >= 0) {
      _cache.events[idx] = { ..._cache.events[idx], ackReminders: { ...(_cache.events[idx].ackReminders || {}), [key]: true } };
    }
    firebase.firestore().collection('events').doc(eventId)
      .update({ [`ackReminders.${key}`]: true })
      .catch(err => console.warn('Got it failed for', eventId, err.code));
  },
  // Repeat reminders of mine still waiting on "Got it": sent within the
  // last 2 hours, not yet seen. [{ event, occDate, key }]
  getPendingReminderAcks(userId) {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    const out = [];
    _cache.events.forEach(e => {
      Object.entries(e.sentReminders || {}).forEach(([key, v]) => {
        // key = "<date>_<uid>" (one reminder) or "<date>_<uid>_<minutes>" (several)
        const [occDate, uid] = key.split('_');
        if (uid !== userId || !v || typeof v !== 'object') return;
        if ((e.ackReminders || {})[key] || !(v.first > cutoff)) return;
        if ((((e.reminderSnoozes || {})[key]) || {})[userId] > Date.now()) return;
        if (out.some(p => p.event.id === e.id && p.occDate === occDate)) { out.push({ event: e, occDate, key, dup: true }); return; }
        out.push({ event: e, occDate, key });
      });
    });
    // Standalone reminders that have gone off for me and nobody's tapped
    // Got it on yet.
    _cache.reminders.forEach(r => {
      const st = r.state;
      if (!st || st.doneBy || !(st.first > cutoff) || !(r.remindIds || []).includes(userId)) return;
      if (((st.snoozes || {})[userId] || 0) > Date.now()) return;
      out.push({ reminder: r, event: { id: r.id, title: r.title, time: r.time }, occDate: st.occDate, key: 'reminder' });
    });
    return out;
  },
  // Per-occurrence display order within one specific day, independent of
  // every other day this event might occur on -- a recurring event's
  // Monday position shouldn't drag its Tuesday position along with it (see
  // openDayView's makeSortable and calendar.js's eventOrderForDate). Same
  // targeted dot-notation reasoning as setMyReminder above, but WITH a
  // real existence guard (unlike setMyReminder) -- day-view rows also
  // include synthesized birthday/holiday entries with no real event
  // document yet, and update() against a missing doc throws, so those
  // must be skipped rather than attempted.
  setEventOrderForDate(eventId, dateStr, order) {
    const idx = _cache.events.findIndex(e => e.id === eventId);
    if (idx < 0) return;
    const orderByDate = { ..._cache.events[idx].orderByDate, [dateStr]: order };
    _cache.events[idx] = { ..._cache.events[idx], orderByDate };
    firebase.firestore().collection('events').doc(eventId)
      .update({ [`orderByDate.${dateStr}`]: order }).catch(err => {
        console.warn('setEventOrderForDate failed for', eventId, err.code);
      });
  },

  // ---- categories -- owned by whoever creates them, visible only to the
  // owner plus whoever they've explicitly shared it with (see
  // computeCategoryVisibleTo), same denormalized-visibleTo shape as
  // events/notes/birthdays. This replaced a single flat list every signed-in
  // user could see and tag events with, which stopped making sense once
  // multiple unrelated people (not just one household's worth) were on the
  // same app -- your "Kids"/"Work" categories aren't useful clutter in Jo's
  // picker, and she may not want you seeing hers either. Identified by a
  // real id, not by name, specifically so two different people can each
  // have their own category that happens to be named the same thing
  // without colliding into a single shared record (a real risk once
  // ownership is per-person -- name was fine as an id only when there was
  // exactly one shared list). See claimLegacyCategoriesIfNeeded for how
  // the old flat list became owned records.
  getCategories() {
    const userId = this.getCurrentUserId();
    const order = this.getCategoryOrder(userId);
    const known = _cache.categories;
    const byId = new Map(known.map(c => [c.id, c]));
    const placed = order.map(id => byId.get(id)).filter(Boolean);
    const placedSet = new Set(placed.map(c => c.id));
    const rest = known.filter(c => !placedSet.has(c.id));
    return [...placed, ...rest];
  },
  getCategoryById(id) {
    return _cache.categories.find(c => c.id === id) || null;
  },
  // Categories you own vs. ones only shared with you can't be told apart
  // just from getCategories() -- the Manage Categories screen needs the
  // split (yours: rename/delete/re-share; shared-with-you: read-only name,
  // but still your own color, same as a shared birthday).
  getOwnedCategories(userId) {
    return this.getCategories().filter(c => c.ownerId === userId);
  },
  getSharedCategories(userId) {
    return this.getCategories().filter(c => c.ownerId !== userId);
  },
  addCategory(userId, name, sharedWith = []) {
    const id = uid();
    const full = { id, name, ownerId: userId, sharedWith, visibleTo: computeCategoryVisibleTo(userId, sharedWith) };
    _cache.categories.push(full);
    firebase.firestore().collection('categoryDefs').doc(id).set(full);
    return id;
  },
  renameCategory(userId, id, newName) {
    newName = newName.trim();
    const idx = _cache.categories.findIndex(c => c.id === id);
    if (!newName || idx < 0) return;
    _cache.categories[idx] = { ..._cache.categories[idx], name: newName };
    firebase.firestore().collection('categoryDefs').doc(id).update({ name: newName });
  },
  // Who a category is shared with is the one thing that can change after
  // creation besides its name/color -- kept as its own method (rather than
  // folded into a generic update) so the visibleTo recompute always
  // happens alongside it; forgetting that would leave someone able to
  // still query for events tagged with a category their access to was
  // just revoked, or unable to see one they were just granted.
  setCategorySharing(userId, id, sharedWith) {
    const idx = _cache.categories.findIndex(c => c.id === id);
    if (idx < 0) return;
    const visibleTo = computeCategoryVisibleTo(userId, sharedWith);
    _cache.categories[idx] = { ..._cache.categories[idx], sharedWith, visibleTo };
    firebase.firestore().collection('categoryDefs').doc(id).update({ sharedWith, visibleTo });
  },
  // Un-tags any events using this category (doesn't delete the events).
  // Only ever reaches the events THIS user can see -- an event tagged with
  // this category by someone it was never shared with (impossible under
  // the new model, but could still exist from before this shipped) is out
  // of reach here the same way it's out of reach for everything else.
  deleteCategory(userId, id) {
    const db = firebase.firestore();
    _cache.categories = _cache.categories.filter(c => c.id !== id);
    db.collection('categoryDefs').doc(id).delete();
    _cache.events.forEach(e => {
      if (e.category === id) {
        e.category = null;
        db.collection('events').doc(e.id).update({ category: null });
      }
    });
    this.clearCategoryColor(userId, id);
  },

  // ---- per-account order/color for categories, keyed by category id (not
  // name, for the same collision reason categories themselves moved to
  // ids) -- purely a personal display preference, same as person order. ----
  getCategoryOrder(userId) {
    const synced = this._pref('categoryOrder');
    if (synced !== undefined) return synced;
    return readJSON(`fc_catOrder_${userId}`, []);
  },
  setCategoryOrder(userId, orderedIds) {
    writeJSON(`fc_catOrder_${userId}`, orderedIds);
    this._syncPref(userId, 'categoryOrder', orderedIds);
  },
  getCategoryColorMap(userId) {
    const synced = this._pref('categoryColors');
    if (synced !== undefined) return synced;
    return readJSON(`fc_catcolors_${userId}`, {});
  },
  setCategoryColor(userId, categoryId, color) {
    const next = { ...this.getCategoryColorMap(userId), [categoryId]: color };
    writeJSON(`fc_catcolors_${userId}`, next);
    this._syncPref(userId, 'categoryColors', next);
  },
  // Explicitly un-sets a category's color, back to "no color of its own" --
  // distinct from setCategoryColor(..., null), which would still work the
  // same way, but this reads clearer at call sites that mean "clear it".
  clearCategoryColor(userId, categoryId) {
    const next = { ...this.getCategoryColorMap(userId) };
    delete next[categoryId];
    writeJSON(`fc_catcolors_${userId}`, next);
    this._syncPref(userId, 'categoryColors', next);
  },
  // A category has a color ONLY if you explicitly picked one -- no more
  // auto-assigning from DEFAULT_COLORS just because it exists. That auto-
  // assignment used to mean a category's color always beat the event
  // owner's own color (see colorForEvent), so "Appointments" for you and
  // "Appointments" for Nick always looked identical regardless of who it
  // belonged to -- there was no way to group by category while still
  // telling whose is whose at a glance. Returning null here for an
  // unset category lets colorForEvent fall back to the owner's own color
  // instead, while the category itself still works fine as a filter.
  categoryColorFor(userId, categoryId) {
    return this.getCategoryColorMap(userId)[categoryId] || null;
  },

  // ---- per-user views (private -- only ever read/written for the current
  // signed-in user, matching the security rules) ----
  getViews(userId) {
    const builtIn = [
      { id: '__everyone', name: 'Everyone', peopleIds: this.getKnownPeople(userId).map(p => p.id), categories: [], builtIn: true },
      { id: '__justme', name: 'Just me', peopleIds: [userId], categories: [], builtIn: true },
    ];
    return builtIn.concat(this.getOrderedCustomViews(userId));
  },
  // ---- per-account custom order for your own custom views (built-in
  // "Everyone"/"Just me" always stay first, same as before) -- purely a
  // personal display preference, same reasoning as person/category order. ----
  getViewOrder(userId) {
    const synced = this._pref('viewOrder');
    if (synced !== undefined) return synced;
    return readJSON(`fc_viewOrder_${userId}`, []);
  },
  setViewOrder(userId, orderedIds) {
    writeJSON(`fc_viewOrder_${userId}`, orderedIds);
    this._syncPref(userId, 'viewOrder', orderedIds);
  },
  getOrderedCustomViews(userId) {
    const order = this.getViewOrder(userId);
    const byId = new Map(_cache.views.map(v => [v.id, v]));
    const placed = order.map(id => byId.get(id)).filter(Boolean);
    const placedSet = new Set(placed.map(v => v.id));
    const rest = _cache.views.filter(v => !placedSet.has(v.id));
    return [...placed, ...rest];
  },
  addCustomView(userId, view) {
    const id = uid();
    const full = { id, ...view };
    _cache.views.push(full);
    firebase.firestore().collection('views').doc(userId).collection('customViews').doc(id).set(view);
  },
  deleteCustomView(userId, viewId) {
    _cache.views = _cache.views.filter(v => v.id !== viewId);
    firebase.firestore().collection('views').doc(userId).collection('customViews').doc(viewId).delete();
  },
  _updateOwnView(userId, viewId, patch) {
    const idx = _cache.views.findIndex(v => v.id === viewId);
    if (idx >= 0) _cache.views[idx] = { ..._cache.views[idx], ...patch };
    firebase.firestore().collection('views').doc(userId).collection('customViews').doc(viewId).update(patch);
  },
  getDefaultViewId(userId) {
    return localStorage.getItem(`fc_defaultView_${userId}`) || '__everyone';
  },
  setDefaultViewId(userId, viewId) {
    localStorage.setItem(`fc_defaultView_${userId}`, viewId);
  },
  getActiveViewId(userId) {
    return localStorage.getItem(`fc_activeView_${userId}`) || this.getDefaultViewId(userId);
  },
  setActiveViewId(userId, viewId) {
    localStorage.setItem(`fc_activeView_${userId}`, viewId);
  },

  // ---- default calendar view mode: which of Month/Week/Day/Planner etc. opens on load ----
  getDefaultCalendarView(userId) {
    return localStorage.getItem(`fc_defaultCalendarView_${userId}`) || 'month';
  },
  setDefaultCalendarView(userId, mode) {
    localStorage.setItem(`fc_defaultCalendarView_${userId}`, mode);
  },
  getCategoryFilter(userId) {
    return localStorage.getItem(`fc_categoryFilter_${userId}`) || '';
  },
  setCategoryFilter(userId, category) {
    localStorage.setItem(`fc_categoryFilter_${userId}`, category || '');
  },

  // ---- view picker mode: 'named' (saved/custom views) or 'checklist' (live multi-select) ----
  // Synced like the other preferences, so it's the same on every device
  // (this device's old local choice is the fallback until it's set once).
  getViewMode(userId) {
    const synced = this._pref('viewMode');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_viewMode_${userId}`) || 'named';
  },
  setViewMode(userId, mode) {
    localStorage.setItem(`fc_viewMode_${userId}`, mode);
    this._syncPref(userId, 'viewMode', mode);
  },

  // ---- whether events show their person/category color as a background
  // chip / left border, or just plain title text with no color coding ----
  getShowEventColors(userId) {
    const synced = this._pref('showEventColors');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_showEventColors_${userId}`) !== '0';
  },
  setShowEventColors(userId, val) {
    localStorage.setItem(`fc_showEventColors_${userId}`, val ? '1' : '0');
    this._syncPref(userId, 'showEventColors', !!val);
  },
  // Whether birthdays show the "<name>'s wishlist" button (opens Wishwell).
  // Per-person, on by default -- anyone who doesn't use Wishwell turns it off.
  getShowWishlists(userId) {
    const synced = this._pref('showWishlists');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_showWishlists_${userId}`) !== '0';
  },
  setShowWishlists(userId, val) {
    localStorage.setItem(`fc_showWishlists_${userId}`, val ? '1' : '0');
    this._syncPref(userId, 'showWishlists', !!val);
  },
  // Birthdays someone else shared that you've hidden from your own
  // calendar (the × in Settings -> Birthdays -> Shared with you). Only
  // affects you; the birthday itself is untouched.
  getHiddenBirthdays(userId) {
    const synced = this._pref('hiddenBirthdays');
    if (synced !== undefined) return synced || [];
    return readJSON(`fc_hiddenBirthdays_${userId}`, []);
  },
  setBirthdayHidden(userId, birthdayId, hidden) {
    const cur = new Set(this.getHiddenBirthdays(userId));
    if (hidden) cur.add(birthdayId); else cur.delete(birthdayId);
    const list = Array.from(cur);
    writeJSON(`fc_hiddenBirthdays_${userId}`, list);
    this._syncPref(userId, 'hiddenBirthdays', list);
  },
  // Whether date notes show on the calendar at all -- the on/off switch in
  // the Month/Week/Day view menu. Per-viewer, on by default.
  getShowDateNotes(userId) {
    const synced = this._pref('showDateNotes');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_showDateNotes_${userId}`) !== '0';
  },
  setShowDateNotes(userId, val) {
    localStorage.setItem(`fc_showDateNotes_${userId}`, val ? '1' : '0');
    this._syncPref(userId, 'showDateNotes', !!val);
  },
  // Month view only (day chips + multi-day bars): whether the event's own
  // color tints both box and text ('colored', the default), or the box
  // goes solid with fixed white/black text instead. Per-viewer like every
  // other color preference -- your choice here doesn't affect what anyone
  // else on the household sees.
  getEventTextMode(userId) {
    const synced = this._pref('eventTextMode');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_eventTextMode_${userId}`) || 'colored';
  },
  setEventTextMode(userId, mode) {
    localStorage.setItem(`fc_eventTextMode_${userId}`, mode);
    this._syncPref(userId, 'eventTextMode', mode);
  },
  // categories: [] means "all categories, including uncategorized" (same convention as views).
  getChecklistFilter(userId) {
    return readJSON(`fc_checklist_${userId}`, { peopleIds: this.getKnownPeople(userId).map(p => p.id), categories: [] });
  },
  setChecklistFilter(userId, filter) {
    writeJSON(`fc_checklist_${userId}`, filter);
  },
  // Resolves whichever picker mode is active into one {peopleIds, categories, categoryFilter} shape.
  getActiveFilter(userId) {
    if (this.getViewMode(userId) === 'checklist') {
      const f = this.getChecklistFilter(userId);
      return { peopleIds: f.peopleIds, categories: f.categories, categoryFilter: null };
    }
    const activeViewId = this.getActiveViewId(userId);
    const view = this.getViews(userId).find(v => v.id === activeViewId) || this.getViews(userId)[0];
    return { peopleIds: view.peopleIds, categories: view.categories, categoryFilter: this.getCategoryFilter(userId) };
  },

  // ---- planner view: each day has its own widget layout + content, so a
  // preset applies to whichever day you're on, not to every day at once.
  // Default widget ids are fixed strings (not uid()) so an uncustomized day
  // returns the *same* ids on every read -- otherwise two back-to-back reads
  // of a never-saved day would hand out different ids and things like a
  // delete button would silently no-op (filtering by an id from the first
  // read against a freshly-regenerated second read that doesn't have it).
  defaultPlannerDay() {
    return {
      layout: [
        { id: 'default-events', type: 'events', width: 'full' },
        { id: 'default-priorities', type: 'priorities', width: 'full' },
        { id: 'default-notes', type: 'notes', width: 'full' },
      ],
      stickers: [],
      content: {},
    };
  },
  // content is keyed by widget id (not type), so multiple widgets of the
  // same type -- or custom ones -- never collide.
  getPlannerDay(userId, dateStr) {
    const all = readJSON(`fc_plannerDays_${userId}`, {});
    return all[dateStr] || this.defaultPlannerDay();
  },
  savePlannerDay(userId, dateStr, data) {
    const all = readJSON(`fc_plannerDays_${userId}`, {});
    all[dateStr] = data;
    writeJSON(`fc_plannerDays_${userId}`, all);
  },
  getPlannerLayout(userId, dateStr) {
    return this.getPlannerDay(userId, dateStr).layout;
  },
  savePlannerLayout(userId, dateStr, layout) {
    const d = this.getPlannerDay(userId, dateStr);
    d.layout = layout;
    this.savePlannerDay(userId, dateStr, d);
  },

  // ---- week view stickers (keyed by that week's start date -- a separate
  // bucket from planner's per-day stickers, so the two never collide) ----
  getWeekStickers(userId, weekStart) {
    const all = readJSON(`fc_weekStickers_${userId}`, {});
    return all[weekStart] || [];
  },
  saveWeekStickers(userId, weekStart, stickers) {
    const all = readJSON(`fc_weekStickers_${userId}`, {});
    all[weekStart] = stickers;
    writeJSON(`fc_weekStickers_${userId}`, all);
  },

  // Habit names persist across days (per habit-tracker widget instance);
  // only which ones are checked is per-day, stored in that day's content.
  getHabitDefs(userId, widgetId) {
    const all = readJSON(`fc_habitDefs_${userId}`, {});
    return all[widgetId] || [];
  },
  saveHabitDefs(userId, widgetId, defs) {
    const all = readJSON(`fc_habitDefs_${userId}`, {});
    all[widgetId] = defs;
    writeJSON(`fc_habitDefs_${userId}`, all);
  },
  // A single, user-wide "default" habit list. Saving from any habit tracker
  // overwrites it; new habit trackers (added fresh, or via a preset) start
  // seeded from whatever this currently holds.
  getHabitTemplate(userId) {
    return readJSON(`fc_habitTemplate_${userId}`, []);
  },
  saveHabitTemplate(userId, habits) {
    writeJSON(`fc_habitTemplate_${userId}`, habits);
  },

  // ---- named, reusable drawing templates -- save a drawing widget's current
  // strokes under a name, then pick that name from the Add Widget menu later
  // to start a fresh drawing widget pre-seeded with those same strokes ----
  getDrawingTemplates(userId) {
    return readJSON(`fc_drawingTemplates_${userId}`, []);
  },
  saveDrawingTemplates(userId, list) {
    writeJSON(`fc_drawingTemplates_${userId}`, list);
  },

  // ---- sticker book: a starter set plus whatever the user adds (emoji or an uploaded image) ----
  getStickerLibrary(userId) {
    return readJSON(`fc_stickerLibrary_${userId}`, [
      { id: 'star', type: 'emoji', value: '⭐' },
      { id: 'blossom', type: 'emoji', value: '🌸' },
      { id: 'sun', type: 'emoji', value: '☀️' },
      { id: 'moon', type: 'emoji', value: '🌙' },
      { id: 'sparkles', type: 'emoji', value: '✨' },
      { id: 'check', type: 'emoji', value: '✔️' },
      { id: 'pin', type: 'emoji', value: '📌' },
      { id: 'heart', type: 'emoji', value: '💛' },
    ]);
  },
  // item: { type: 'emoji'|'image', value }. Emoji dedupe against existing entries; every image upload is its own entry.
  addToStickerLibrary(userId, item) {
    const lib = this.getStickerLibrary(userId);
    if (item.type === 'emoji' && lib.some(l => l.type === 'emoji' && l.value === item.value)) return;
    lib.push({ id: uid(), ...item });
    writeJSON(`fc_stickerLibrary_${userId}`, lib);
  },
  removeFromStickerLibrary(userId, itemId) {
    writeJSON(`fc_stickerLibrary_${userId}`, this.getStickerLibrary(userId).filter(item => item.id !== itemId));
  },

  // ---- which widget types show in the "+" Add Widget menu, and in what order ----
  getPlannerWidgetCatalog(userId) {
    return readJSON(`fc_plannerCatalog_${userId}`, [
      'events', 'todo', 'notes', 'priorities', 'mood', 'habits',
      'memories', 'photos', 'gratitude', 'goals', 'moodboard', 'drawing',
    ]);
  },
  savePlannerWidgetCatalog(userId, keys) {
    writeJSON(`fc_plannerCatalog_${userId}`, keys);
  },

  // ---- planner layout presets: named, reusable widget arrangements ----
  getPlannerPresets(userId) {
    return readJSON(`fc_plannerPresets_${userId}`, []);
  },
  savePlannerPresets(userId, presets) {
    writeJSON(`fc_plannerPresets_${userId}`, presets);
  },
  addPlannerPreset(userId, name, layout) {
    const presets = this.getPlannerPresets(userId);
    presets.push({ id: uid(), name, layout });
    this.savePlannerPresets(userId, presets);
  },
  deletePlannerPreset(userId, presetId) {
    this.savePlannerPresets(userId, this.getPlannerPresets(userId).filter(p => p.id !== presetId));
  },

  // ---- per-account color map (which color I see each person as) ----
  getColorMap(userId) {
    const synced = this._pref('personColors');
    if (synced !== undefined) return synced;
    return readJSON(`fc_colors_${userId}`, {});
  },
  setColorForPerson(userId, personId, color) {
    const next = { ...this.getColorMap(userId), [personId]: color };
    writeJSON(`fc_colors_${userId}`, next);
    this._syncPref(userId, 'personColors', next);
  },
  colorFor(userId, personId) {
    const map = this.getColorMap(userId);
    if (map[personId]) return map[personId];
    const person = this.getPerson(personId);
    return person ? person.defaultColor : '#888787';
  },

  // ---- per-account, per-event custom color (like the person color map
  // above, but for a specific event) -- deliberately synced to your account
  // rather than a field on the event doc itself, so setting a custom color
  // on a shared event only changes how it looks on your own calendar (on
  // every device). Anyone else who can edit the event is free to pick their
  // own color for it too, without overwriting or being overwritten by
  // yours. ----
  getEventColorMap(userId) {
    const synced = this._pref('eventColors');
    if (synced !== undefined) return synced;
    return readJSON(`fc_eventcolors_${userId}`, {});
  },
  setEventColor(userId, eventId, color) {
    const map = { ...this.getEventColorMap(userId) };
    if (color) map[eventId] = color; else delete map[eventId];
    writeJSON(`fc_eventcolors_${userId}`, map);
    this._syncPref(userId, 'eventColors', map);
  },
  eventColorFor(userId, eventId) {
    return this.getEventColorMap(userId)[eventId] || null;
  },
  // One-time-ish cleanup: events saved before custom colors became
  // per-person still carry a `color` on the shared event itself, which
  // everyone sees and nobody but the editors can change (it even beats a
  // viewer's own category color). Anyone who can edit such an event keeps
  // it as their OWN color (so nothing changes on their phone), and the
  // owner's device then clears it off the event for everyone else.
  migrateLegacyEventColors(userId) {
    const legacy = _cache.events.filter(e => e.color && this.canEditEvent(e));
    if (!legacy.length) return;
    const map = { ...this.getEventColorMap(userId) };
    let changed = false;
    legacy.forEach(e => { if (!map[e.id]) { map[e.id] = e.color; changed = true; } });
    if (changed) {
      writeJSON(`fc_eventcolors_${userId}`, map);
      this._syncPref(userId, 'eventColors', map);
    }
    legacy.filter(e => e.ownerId === userId).forEach(e => this.updateEvent(e.id, { color: null }));
  },

  // ---- per-account theme -- zero-arg by design (always the current
  // signed-in user's own), same as getCurrentUserId(). Falls back to this
  // device's own last-saved copy (written by every saveTheme call below,
  // synced or not) whenever the real synced value isn't available yet --
  // this is what avoids a flash to hardcoded defaults on cold app load,
  // since applyTheme(Store.getTheme()) in main.js's App.init() runs before
  // Firestore sync even starts. ----
  getTheme() {
    const synced = this._pref('theme');
    if (synced !== undefined) return synced;
    return readJSON('fc_theme', { font: 'Inter', bgColor: null, bgPhoto: null, bgFit: 'fit', bgAutoColor: null, bgBorderColor: null, bgThroughGrid: false, textColor: null, accent: '#71816C', colorMode: 'light' });
  },
  saveTheme(theme) {
    writeJSON('fc_theme', theme);
    const userId = this.getCurrentUserId();
    this._syncPref(userId, 'theme', theme);
  },

  // ---- per-account month background overrides (keyed by month index 0-11,
  // repeats yearly) -- each month is its OWN Firestore document
  // (preferences/{uid}/monthThemes/{monthIndex}), not a field bundled into
  // the shared preferences doc. That used to be exactly where a photo
  // lived, and Firestore hard-caps every document at 1MiB -- two
  // uncompressed month photos alone filled 880KB of that shared doc,
  // silently failing (and reverting a moment later) the instant a third
  // was added, and crowding out theme/colors/etc. too. Splitting each
  // month into its own document means one month's photo can never crowd
  // out another's, or anything else. _cache.monthThemesReady distinguishes
  // "genuinely no overrides" from "hasn't synced yet" -- unlike the other
  // _pref-backed settings, an empty {} here is a legitimate synced state,
  // not just the pre-sync default, so falling back to the local mirror has
  // to stop the instant the real (possibly also empty) data arrives. ----
  getMonthThemes() {
    if (_cache.monthThemesReady) return _cache.monthThemes;
    return readJSON('fc_monthThemes', {});
  },
  getMonthTheme(monthIndex) {
    return this.getMonthThemes()[monthIndex] || null;
  },
  setMonthTheme(monthIndex, theme) {
    const themes = { ...this.getMonthThemes() };
    if (theme) themes[monthIndex] = theme;
    else delete themes[monthIndex];
    writeJSON('fc_monthThemes', themes);
    _cache.monthThemes = themes;
    const ref = firebase.firestore().collection('preferences').doc(this.getCurrentUserId()).collection('monthThemes').doc(String(monthIndex));
    const write = theme ? ref.set(theme) : ref.delete();
    write.catch(err => console.warn('Month theme save failed:', err.code));
  },

  // ---- per-account planner background overrides (keyed by month index
  // 0-11, same as month themes -- planner falls back to the month theme,
  // then the global default, whenever no planner-specific override is
  // saved). Same own-document-per-month reasoning as monthThemes above. ----
  getPlannerMonthThemes() {
    if (_cache.plannerMonthThemesReady) return _cache.plannerMonthThemes;
    return readJSON('fc_plannerMonthThemes', {});
  },
  getPlannerMonthTheme(monthIndex) {
    return this.getPlannerMonthThemes()[monthIndex] || null;
  },
  setPlannerMonthTheme(monthIndex, theme) {
    const themes = { ...this.getPlannerMonthThemes() };
    if (theme) themes[monthIndex] = theme;
    else delete themes[monthIndex];
    writeJSON('fc_plannerMonthThemes', themes);
    _cache.plannerMonthThemes = themes;
    const ref = firebase.firestore().collection('preferences').doc(this.getCurrentUserId()).collection('plannerMonthThemes').doc(String(monthIndex));
    const write = theme ? ref.set(theme) : ref.delete();
    write.catch(err => console.warn('Planner month theme save failed:', err.code));
  },

  // ---- date notes: short labels on one date or a span of dates ("Grandma
  // visiting"), deliberately NOT events -- no time, color, category or
  // reminders, and completely separate from the Notes tab's lists.
  // visibleTo is just the explicit list of people it's shared with (always
  // including whoever saves it); anyone on that list can edit, re-share or
  // delete it, same as events. ----
  getDateNotes() {
    return _cache.dateNotes;
  },
  getDateNotesForDate(dateStr) {
    return _cache.dateNotes
      .filter(n => n.date <= dateStr && (n.endDate || n.date) >= dateStr)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.text || '').localeCompare(b.text || '')));
  },
  addDateNote(note) {
    const id = note.id || uid();
    const me = this.getCurrentUserId();
    const visibleTo = Array.from(new Set([me, ...(note.visibleTo || [])]));
    const full = { text: note.text, date: note.date, endDate: note.endDate || null, ownerId: me, visibleTo, id };
    _cache.dateNotes.push(full);
    firebase.firestore().collection('dateNotes').doc(id).set(full);
  },
  updateDateNote(id, patch) {
    const idx = _cache.dateNotes.findIndex(n => n.id === id);
    if (idx < 0) return;
    const merged = { ..._cache.dateNotes[idx], ...patch };
    merged.visibleTo = Array.from(new Set([this.getCurrentUserId(), ...(merged.visibleTo || [])]));
    _cache.dateNotes[idx] = merged;
    firebase.firestore().collection('dateNotes').doc(id).set(merged);
  },
  deleteDateNote(id) {
    _cache.dateNotes = _cache.dateNotes.filter(n => n.id !== id);
    firebase.firestore().collection('dateNotes').doc(id).delete();
  },

  // ---- todos/notes: synced via Firestore (like events), not localStorage,
  // specifically so "Share with specific people" can actually reach another
  // person's device -- the old per-device version could only ever "share"
  // within the same browser. getNotes() already returns exactly what's
  // visible to the signed-in user (own + shared-with-me), same shape as
  // getEvents(). ----
  getNotes() {
    return _cache.notes;
  },
  // ---- per-person look for shared lists: once a list is shared, any
  // change to its background color/photo or text color is saved just for
  // whoever made it (creator included) -- the list itself keeps the look
  // it had when it was first shared, which is what everyone else sees
  // until they pick their own. ----
  getNoteLook(noteId) {
    return _cache.noteLooks[noteId] || null;
  },
  effectiveNoteLook(note) {
    const mine = this.getNoteLook(note.id);
    const src = mine || note;
    return { bgColor: src.bgColor || null, textColor: src.textColor || null, textColorManual: !!src.textColorManual, bgPhoto: src.bgPhoto || null };
  },
  setMyNoteLook(noteId, look) {
    const me = this.getCurrentUserId();
    const doc = { uid: me, noteId, bgColor: look.bgColor || null, textColor: look.textColor || null, textColorManual: !!look.textColorManual, bgPhoto: look.bgPhoto || null };
    _cache.noteLooks[noteId] = doc;
    firebase.firestore().collection('noteLooks').doc(`${me}_${noteId}`).set(doc)
      .catch(err => console.warn('Saving your list look failed:', err.code));
  },
  clearMyNoteLook(noteId) {
    const me = this.getCurrentUserId();
    delete _cache.noteLooks[noteId];
    firebase.firestore().collection('noteLooks').doc(`${me}_${noteId}`).delete().catch(() => {});
  },
  addNote(note) {
    const id = note.id || uid();
    const visibleTo = Array.from(new Set([note.ownerId, ...(note.sharedWith || [])]));
    const full = { ...note, id, visibleTo };
    _cache.notes.push(full);
    firebase.firestore().collection('notes').doc(id).set(full);
  },
  // Saves only what changed: list items as add/tick/delete/reorder changes
  // on top of the latest list (see diffNoteItems), everything else as just
  // those fields -- so one phone's out-of-date copy can never overwrite
  // someone else's changes.
  updateNote(id, patch) {
    const idx = _cache.notes.findIndex(n => n.id === id);
    if (idx < 0) return;
    const merged = { ..._cache.notes[idx], ...patch };
    const fields = { ...patch };
    if ('sharedWith' in patch || 'ownerId' in patch) {
      merged.visibleTo = Array.from(new Set([merged.ownerId, ...(merged.sharedWith || [])]));
      fields.visibleTo = merged.visibleTo;
    }
    _cache.notes[idx] = merged;
    if ('items' in fields) {
      const shown = (this._noteShown || {})[id];
      const ops = diffNoteItems(shown || [], patch.items || []);
      this._noteShown = this._noteShown || {};
      this._noteShown[id] = JSON.parse(JSON.stringify(patch.items || []));
      delete fields.items;
      if (ops) this._queueNoteOps(id, ops);
    }
    Object.keys(fields).forEach(k => { if (fields[k] === undefined) delete fields[k]; });
    if (Object.keys(fields).length) {
      firebase.firestore().collection('notes').doc(id).update(fields)
        .catch(err => console.warn('Note update failed:', err.code));
    }
  },
  _noteOpsKey() {
    return `fc_noteOps_${this.getCurrentUserId()}`;
  },
  _noteOps() {
    return readJSON(this._noteOpsKey(), []);
  },
  _queueNoteOps(noteId, ops) {
    const queue = this._noteOps();
    queue.push({ qid: uid(), noteId, ops, tries: 0 });
    writeJSON(this._noteOpsKey(), queue);
    this.flushNoteOps();
  },
  // Sends this phone's waiting list changes, oldest first, each applied to
  // the server's latest list in a transaction. No signal: they wait here
  // (and keep showing) until the next try -- coming back online, reopening
  // the app, or the next change.
  flushNoteOps() {
    if (this._flushing) { this._flushAgain = true; return this._flushing; }
    this._flushing = (async () => {
      const db = firebase.firestore();
      while (true) {
        const queue = this._noteOps();
        if (!queue.length || (typeof navigator !== 'undefined' && navigator.onLine === false)) break;
        const entry = queue[0];
        const ref = db.collection('notes').doc(entry.noteId);
        let drop = false;
        try {
          await db.runTransaction(async tx => {
            const doc = await tx.get(ref);
            if (!doc.exists) { drop = true; return; }
            tx.update(ref, { items: applyNoteItemOps(doc.data().items || [], entry.ops) });
          });
          drop = true;
        } catch (err) {
          const offline = ['unavailable', 'deadline-exceeded', 'failed-precondition'].includes(err.code) || navigator.onLine === false;
          if (!offline) {
            entry.tries = (entry.tries || 0) + 1;
            if (err.code === 'permission-denied' || err.code === 'not-found' || entry.tries >= 5) drop = true;
            else writeJSON(this._noteOpsKey(), queue);
          }
          console.warn('List change not saved yet:', err.code);
          if (!drop) break;
        }
        if (drop) writeJSON(this._noteOpsKey(), this._noteOps().filter(o => o.qid !== entry.qid));
      }
    })().finally(() => {
      this._flushing = null;
      if (this._flushAgain) { this._flushAgain = false; this.flushNoteOps(); }
    });
    return this._flushing;
  },
  deleteNote(id) {
    if (_cache.noteLooks[id]) this.clearMyNoteLook(id);
    _cache.notes = _cache.notes.filter(n => n.id !== id);
    firebase.firestore().collection('notes').doc(id).delete();
  },
  // One-time: carries over whatever was in this device's old local-only
  // todos storage (from before notes synced via Firestore) into the real
  // collection, so shipping this change doesn't wipe out lists/notes people
  // already had. The migrated flag is only set once the writes actually
  // succeed -- addNote's Firestore write is fire-and-forget, so this awaits
  // them directly rather than trusting the optimistic local cache push. If
  // it fails (e.g. the Firestore rules for the new `notes` collection
  // haven't been deployed yet), the flag stays unset and it safely retries
  // next load instead of silently orphaning those notes forever. addNote's
  // .set() (not .add()) also makes a retry harmless either way -- same ids
  // just get overwritten with the same data, never duplicated.
  async migrateLocalNotesIfNeeded(userId) {
    if (localStorage.getItem(`fc_notesMigrated_${userId}`) === '1') return;
    const local = readJSON(`fc_todos_${userId}`, []);
    if (!local.length) { localStorage.setItem(`fc_notesMigrated_${userId}`, '1'); return; }
    try {
      await Promise.all(local.map(n => {
        const note = { ...n, ownerId: n.ownerId || userId };
        const id = note.id || uid();
        const visibleTo = Array.from(new Set([note.ownerId, ...(note.sharedWith || [])]));
        const full = { ...note, id, visibleTo };
        if (!_cache.notes.some(existing => existing.id === id)) _cache.notes.push(full);
        return firebase.firestore().collection('notes').doc(id).set(full);
      }));
      localStorage.setItem(`fc_notesMigrated_${userId}`, '1');
    } catch (err) {
      console.warn('Note migration failed, will retry next load:', err.code);
    }
  },
  // Checked-off to-do items delete themselves 3 days after being checked
  // (all lists are grocery-style -- nothing is reused). Items checked before
  // checkedAt existed get stamped "now" the first time this runs, so they
  // get the same 3-day grace instead of vanishing on the spot. Runs on app
  // open and whenever the app comes back to the foreground; whichever
  // household device runs it first does the cleanup for everyone.
  // Drops to-do items checked off over 3 days ago. Decided on the server's
  // own latest list inside a transaction (this phone's copy only picks
  // which lists to look at), so it can never put back or remove anything
  // based on an old copy -- e.g. right after reopening the app.
  cleanupCheckedItems() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const now = Date.now();
    const MAX_AGE = 3 * 24 * 60 * 60 * 1000;
    const needsTidy = items => items.some(it => it && it.checked && (!it.checkedAt || now - it.checkedAt > MAX_AGE));
    const db = firebase.firestore();
    _cache.notes.forEach(note => {
      if (!Array.isArray(note.items) || note.type === 'bullets' || note.type === 'numbered') return;
      if (!needsTidy(note.items)) return;
      const ref = db.collection('notes').doc(note.id);
      db.runTransaction(async tx => {
        const doc = await tx.get(ref);
        if (!doc.exists) return;
        const items = doc.data().items || [];
        if (!needsTidy(items)) return;
        const kept = [];
        items.forEach(it => {
          if (!it || !it.checked) { kept.push(it); return; }
          if (!it.checkedAt) { kept.push({ ...it, checkedAt: now }); return; }
          if (now - it.checkedAt <= MAX_AGE) kept.push(it);
        });
        tx.update(ref, { items: kept });
      }).catch(err => console.warn('List tidy-up skipped:', err.code));
    });
  },
  getShowChecked(userId) {
    return localStorage.getItem(`fc_showchecked_${userId}`) === '1';
  },
  setShowChecked(userId, val) {
    localStorage.setItem(`fc_showchecked_${userId}`, val ? '1' : '0');
  },

  // ---- birthdays (synced to your account -- private by default, visible
  // only to you, unless you flip a birthday's `shared` flag on in the
  // Birthdays manager, which opens it up to everyone across all of your
  // households; see computeBirthdayVisibleTo. _cache.birthdays holds every
  // birthday visible to the CURRENT signed-in user -- both their own and
  // whatever others have shared with them -- so getBirthdays(ownerId)
  // below just filters that down to one owner's, matching how
  // getBirthdayOccurrences already iterates per visible person. See
  // calendar.js's birthdayHolidayStub for how tapping one on the calendar
  // can still turn a single year's occurrence into a real, separately
  // visible event. ----
  getBirthdays(ownerId) {
    return _cache.birthdays.filter(b => b.ownerId === ownerId);
  },
  // Birthdays OTHERS have shared with you -- the Birthdays manager's
  // second, read-only-except-for-your-own-color section (see
  // openBirthdaysManager). Never includes your own.
  getSharedBirthdays(userId) {
    return _cache.birthdays.filter(b => b.ownerId !== userId);
  },
  addBirthday(userId, birthday) {
    const id = birthday.id || uid();
    const shared = !!birthday.shared;
    const full = { ...birthday, id, ownerId: userId, shared, visibleTo: computeBirthdayVisibleTo(userId, shared) };
    _cache.birthdays.push(full);
    firebase.firestore().collection('birthdays').doc(id).set(full);
  },
  updateBirthday(userId, id, patch) {
    const idx = _cache.birthdays.findIndex(b => b.id === id);
    if (idx < 0) return;
    const merged = { ..._cache.birthdays[idx], ...patch };
    if ('shared' in patch) merged.visibleTo = computeBirthdayVisibleTo(userId, merged.shared);
    _cache.birthdays[idx] = merged;
    firebase.firestore().collection('birthdays').doc(id).set(merged);
  },
  deleteBirthday(userId, id) {
    _cache.birthdays = _cache.birthdays.filter(b => b.id !== id);
    firebase.firestore().collection('birthdays').doc(id).delete();
  },
  setBirthdayShared(userId, id, shared) {
    this.updateBirthday(userId, id, { shared: !!shared });
  },
  // Gift ideas/wish list notes are private per (birthday, author) pair --
  // never on the birthday record itself, so a shared birthday never leaks
  // anyone's notes to anyone else, including the birthday's own owner or
  // the person it belongs to. Whoever can see a birthday at all (owner or
  // shared-with) can keep their own independent note -- getMyGiftIdeas
  // only ever needs to search _cache.birthdayNotes, which the sync
  // listener already scopes to notes the CURRENT user themselves authored
  // (see startSync's `where('authorUid','==',userId)`), so there's nothing
  // to additionally filter by author here.
  getMyGiftIdeas(userId, birthdayId) {
    const note = _cache.birthdayNotes.find(n => n.birthdayId === birthdayId);
    return note ? note.giftIdeas : null;
  },
  setMyGiftIdeas(userId, birthdayId, text) {
    const id = `${birthdayId}_${userId}`;
    const full = { id, birthdayId, authorUid: userId, giftIdeas: text || null };
    const idx = _cache.birthdayNotes.findIndex(n => n.id === id);
    if (idx >= 0) _cache.birthdayNotes[idx] = full; else _cache.birthdayNotes.push(full);
    firebase.firestore().collection('birthdayNotes').doc(id).set(full);
  },
  // Per-viewer birthday color, independent of the owner's own choice --
  // same "your own display preference always wins" principle as
  // getEventColorMap above, but keyed by the birthday itself (not one
  // year's occurrence id) so it's set once in the Birthdays manager and
  // applies every year, rather than needing to be re-picked annually.
  // colorForEvent still checks the year-specific eventColorFor override
  // FIRST (e.g. from actually editing one year's enriched event) -- this
  // is only the fallback layer below that, baked into the `color` field
  // getBirthdayOccurrences hands back for whichever years aren't
  // individually enriched.
  getBirthdayColorMap(userId) {
    const synced = this._pref('birthdayColors');
    return synced !== undefined ? synced : {};
  },
  setBirthdayColor(userId, birthdayId, color) {
    const map = { ...this.getBirthdayColorMap(userId) };
    if (color) map[birthdayId] = color; else delete map[birthdayId];
    this._syncPref(userId, 'birthdayColors', map);
  },
  birthdayColorFor(userId, birthdayId) {
    return this.getBirthdayColorMap(userId)[birthdayId] || null;
  },
  // One-time: carries over whatever was in this device's old local-only
  // birthdays storage (from before this synced via Firestore). Checks
  // real cache state (already populated by the time this runs, since
  // it's called after startSync resolves) rather than a local flag --
  // a flag can drift out of sync with reality (see migrateLocalNotesIfNeeded's
  // own history) -- so a second device signing in later never re-migrates
  // and clobbers birthdays a first device already synced and edited since.
  // Migrated birthdays keep whatever local data they had (always private
  // before this existed), so `shared` starts false either way.
  async migrateLocalBirthdaysIfNeeded(userId) {
    if (_cache.birthdays.some(b => b.ownerId === userId)) return;
    const local = readJSON(`fc_birthdays_${userId}`, []);
    if (!local.length) return;
    try {
      await Promise.all(local.map(b => {
        const id = b.id || uid();
        const full = { ...b, id, ownerId: userId, shared: false, visibleTo: computeBirthdayVisibleTo(userId, false) };
        if (!_cache.birthdays.some(existing => existing.id === id)) _cache.birthdays.push(full);
        return firebase.firestore().collection('birthdays').doc(id).set(full);
      }));
    } catch (err) {
      console.warn('Birthday migration failed, will retry next sign-in:', err.code);
    }
  },

  // One-time, and deliberately specific to this one account (hardcoded
  // uid, not a generic per-user migration like the others above) -- the old
  // flat category list had no concept of an owner at all, so there's no
  // data-driven way to decide "whose category was this" the way the other
  // migrations infer things from each device's own local storage. Per the
  // design discussion, every pre-existing category becomes owned by this
  // account specifically, shared by default with the other account this
  // household was built around (Nick) so nothing already in use visibly
  // breaks for him -- anyone else who wants a pre-existing category shared
  // with them needs it added explicitly from here on. Safe to call from
  // any account: it only ever does something when signed in as the one
  // hardcoded uid, and only once (checks the real legacy docs, not a flag).
  async claimLegacyCategoriesIfNeeded(userId) {
    const LEGACY_OWNER = 'sXb8kYl2M4Z3Iw0MEOckwFgGFO63';
    const DEFAULT_SHARE_WITH = ['I8BGj9OcgbYH92Fs7O8ecAYP3jR2'];
    if (userId !== LEGACY_OWNER) return;
    const db = firebase.firestore();
    try {
      const snap = await db.collection('categories').get();
      const legacy = snap.docs.filter(d => !('ownerId' in d.data()));
      if (!legacy.length) return;
      const nameToId = {};
      await Promise.all(legacy.map(d => {
        const id = uid();
        nameToId[d.id] = id;
        const full = { id, name: d.id, ownerId: userId, sharedWith: DEFAULT_SHARE_WITH, visibleTo: computeCategoryVisibleTo(userId, DEFAULT_SHARE_WITH) };
        _cache.categories.push(full);
        return db.collection('categoryDefs').doc(id).set(full);
      }));
      const eventsToRemap = _cache.events.filter(e => e.ownerId === userId && nameToId[e.category]);
      await Promise.all(eventsToRemap.map(e => {
        const newId = nameToId[e.category];
        e.category = newId;
        return db.collection('events').doc(e.id).update({ category: newId });
      }));
      await Promise.all(legacy.map(d => db.collection('categories').doc(d.id).delete()));
    } catch (err) {
      console.warn('Legacy category migration failed, will retry next sign-in:', err.code);
    }
  },

  // ---- event presets (title -> {time, endTime, category}, saved right from
  // the event modal; typing a matching title on a new event auto-fills the rest) ----
  getEventPresets(userId) {
    return readJSON(`fc_eventPresets_${userId}`, []);
  },
  saveEventPresets(userId, list) {
    writeJSON(`fc_eventPresets_${userId}`, list);
  },
  deleteEventPreset(userId, presetId) {
    this.saveEventPresets(userId, this.getEventPresets(userId).filter(p => p.id !== presetId));
  },

  // ---- holidays (a personal display preference, not shared data -- just
  // which of the built-in holiday defs this user wants shown on their own calendar) ----
  getEnabledHolidays(userId) {
    return readJSON(`fc_holidays_${userId}`, []);
  },
  saveEnabledHolidays(userId, ids) {
    writeJSON(`fc_holidays_${userId}`, ids);
  },
  getHolidayColor(userId) {
    const synced = this._pref('holidayColor');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_holidayColor_${userId}`) || null;
  },
  saveHolidayColor(userId, color) {
    localStorage.setItem(`fc_holidayColor_${userId}`, color);
    this._syncPref(userId, 'holidayColor', color);
  },
  getDefaultBirthdayColor(userId) {
    const synced = this._pref('defaultBirthdayColor');
    if (synced !== undefined) return synced;
    return localStorage.getItem(`fc_defaultBirthdayColor_${userId}`) || null;
  },
  saveDefaultBirthdayColor(userId, color) {
    localStorage.setItem(`fc_defaultBirthdayColor_${userId}`, color);
    this._syncPref(userId, 'defaultBirthdayColor', color);
  },
  // The emoji shown in front of every birthday's title on YOUR calendar --
  // a personal display preference like the default color, never affecting
  // what anyone else sees. '' means "no icon at all" (distinct from unset,
  // which falls back to the cake).
  getBirthdayIcon(userId) {
    const synced = this._pref('birthdayIcon');
    if (synced !== undefined) return synced;
    const local = localStorage.getItem(`fc_birthdayIcon_${userId}`);
    return local === null ? '🎂' : local;
  },
  saveBirthdayIcon(userId, iconEmoji) {
    localStorage.setItem(`fc_birthdayIcon_${userId}`, iconEmoji);
    this._syncPref(userId, 'birthdayIcon', iconEmoji);
  },

  // One-time: seeds this ACCOUNT's Firestore-synced appearance preferences
  // from whatever this device already has saved locally, the first time any
  // device signs into this account after this feature shipped. Checks the
  // real doc's existence on the server (not a local "migrated" flag) -- a
  // flag can drift out of sync with reality (see migrateLocalNotesIfNeeded's
  // own history) -- and this must run at most once per ACCOUNT, not once per
  // device, so a second device signing in later never re-seeds and clobbers
  // values a first device already synced and changed since.
  async migrateLocalPreferencesIfNeeded(userId) {
    const ref = firebase.firestore().collection('preferences').doc(userId);
    try {
      const doc = await ref.get();
      if (doc.exists) return;
      const seed = {
        categoryOrder: readJSON(`fc_catOrder_${userId}`, []),
        categoryColors: readJSON(`fc_catcolors_${userId}`, {}),
        showEventColors: localStorage.getItem(`fc_showEventColors_${userId}`) !== '0',
        eventTextMode: localStorage.getItem(`fc_eventTextMode_${userId}`) || 'colored',
        personColors: readJSON(`fc_colors_${userId}`, {}),
        eventColors: readJSON(`fc_eventcolors_${userId}`, {}),
        theme: readJSON('fc_theme', this.getTheme()),
        // monthThemes/plannerMonthThemes are NOT seeded here -- they get
        // their own documents now (see migrateMonthThemesIfNeeded), not a
        // field on this shared doc, specifically so a background photo can
        // never crowd out theme/colors/etc. or another month's photo.
        holidayColor: localStorage.getItem(`fc_holidayColor_${userId}`) || null,
        defaultBirthdayColor: localStorage.getItem(`fc_defaultBirthdayColor_${userId}`) || null,
      };
      await ref.set(seed);
      _cache.preferences = { ..._cache.preferences, ...seed };
    } catch (err) {
      console.warn('Preferences migration failed, will retry next sign-in:', err.code);
    }
  },
  // One-time: moves month/planner background overrides into their own
  // per-month documents (see getMonthThemes' own comment for why they no
  // longer live as a field on the shared preferences doc). Two possible
  // sources, checked in order: the OLD embedded fields on the preferences
  // doc (if migrateLocalPreferencesIfNeeded already ran and put them
  // there, back when it still did), or this device's raw local copy (if
  // NEITHER migration has ever run yet). Must run after
  // migrateLocalPreferencesIfNeeded, not before -- it relies on the
  // preferences doc already existing to delete the old fields from it.
  // Checks the real subcollection for existing docs (not a flag) before
  // doing anything, so a second device signing in later never re-seeds and
  // clobbers month themes a first device already synced and changed since.
  async migrateMonthThemesIfNeeded(userId) {
    const db = firebase.firestore();
    const prefsRef = db.collection('preferences').doc(userId);
    const monthRef = prefsRef.collection('monthThemes');
    const plannerRef = prefsRef.collection('plannerMonthThemes');
    try {
      const already = await monthRef.limit(1).get();
      if (!already.empty) return;
      const prefsDoc = await prefsRef.get();
      const prefsData = prefsDoc.data() || {};
      const monthThemes = prefsData.monthThemes || readJSON('fc_monthThemes', {});
      const plannerMonthThemes = prefsData.plannerMonthThemes || readJSON('fc_plannerMonthThemes', {});
      if (!Object.keys(monthThemes).length && !Object.keys(plannerMonthThemes).length) return;
      const batch = db.batch();
      Object.entries(monthThemes).forEach(([idx, theme]) => batch.set(monthRef.doc(idx), theme));
      Object.entries(plannerMonthThemes).forEach(([idx, theme]) => batch.set(plannerRef.doc(idx), theme));
      if (prefsData.monthThemes || prefsData.plannerMonthThemes) {
        batch.update(prefsRef, {
          monthThemes: firebase.firestore.FieldValue.delete(),
          plannerMonthThemes: firebase.firestore.FieldValue.delete(),
        });
      }
      await batch.commit();
      _cache.monthThemes = monthThemes;
      _cache.plannerMonthThemes = plannerMonthThemes;
    } catch (err) {
      console.warn('Month theme migration failed, will retry next sign-in:', err.code);
    }
  },
};
