function openModal(bodyHTML, wireFn) {
  const root = document.getElementById('modal-root');
  root.innerHTML = `<div class="modal-backdrop" id="modal-backdrop"><div class="modal-sheet">${bodyHTML}</div></div>`;
  applyIcons(root);
  root.querySelector('#modal-backdrop').addEventListener('click', e => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });
  if (wireFn) wireFn(root);
}

// Tap handler for the top-bar buttons. iPhone Safari sometimes turns a
// tap into just a "hover" (button highlights, nothing opens, second tap
// works) -- it does that whenever anything on the page changes at the
// moment of the tap, e.g. a live data sync re-drawing the calendar. Acting
// on the finger lifting (and cancelling Safari's own delayed click) avoids
// that entirely; mouse and keyboard still go through the normal click.
function onTap(el, fn) {
  let start = null;
  el.addEventListener('touchstart', e => {
    const t = e.touches[0];
    start = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (!start) return;
    const t = e.changedTouches[0];
    const moved = Math.abs(t.clientX - start.x) > 10 || Math.abs(t.clientY - start.y) > 10;
    start = null;
    if (moved) return;
    e.preventDefault(); // no follow-up click, so it can't fire twice
    fn(e);
  }, { passive: false });
  el.addEventListener('touchcancel', () => { start = null; });
  el.addEventListener('click', fn);
}

function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
}

const App = {
  activeTab: 'calendar-tab',

  init() {
    applyIcons(document);
    applyTheme(Store.getTheme());

    // Painted immediately (not waiting on anything async) so the calendar
    // itself is what's on screen from the first frame -- firebase.auth()'s
    // onAuthStateChanged below always fires asynchronously, even with an
    // already-cached session, so without this there'd be a gap (a loading
    // screen, or worse, a blank grid) before real data shows up. This is
    // pure date math with no Store/auth dependency, so it can run before
    // sign-in resolves; onSignedIn's real render silently overwrites it.
    Calendar.renderSkeleton();

    this.pendingInviteCode = new URLSearchParams(location.search).get('invite') || null;

    // Registered unconditionally (not gated on notifications actually being
    // enabled) -- the service worker only does anything once a push arrives,
    // and it needs to be registered before Settings' "Enable notifications"
    // toggle can request a token for it.
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('firebase-messaging-sw.js').catch(err => {
        console.warn('Service worker registration failed:', err);
      });
    }

    // firebase-messaging-sw.js's onBackgroundMessage only fires while the app
    // is closed or backgrounded -- a push arriving while it's open in the
    // foreground goes nowhere unless something's listening for it here too.
    // Guarded top to bottom: this must never be able to throw and take the
    // rest of init() down with it (a real bug once did exactly that). Note:
    // firebase.messaging.isSupported() in the *compat* SDK (what this whole
    // project uses) returns a plain boolean, not a Promise -- that's a real
    // difference from the newer modular SDK's isSupported(), and calling
    // .then() on it is exactly what broke this the first time.
    try {
      if ('Notification' in window && typeof firebase !== 'undefined'
        && typeof firebase.messaging === 'function' && typeof firebase.messaging.isSupported === 'function'
        && firebase.messaging.isSupported()) {
        firebase.messaging().onMessage(payload => {
          const { title, body } = (payload && payload.notification) || {};
          navigator.serviceWorker.ready.then(reg => {
            reg.showNotification(title || 'Family Calendar', { body: body || '', icon: 'icon-192.png' });
          });
        });
      }
    } catch (err) {
      console.warn('Foreground notification setup failed:', err);
    }

    document.querySelectorAll('.bottom-tab').forEach(btn => {
      onTap(btn, () => this.switchTab(btn.dataset.tab));
    });

    onTap(document.getElementById('fab'), () => {
      if (this.activeTab === 'calendar-tab') {
        Calendar.openEventModal(null, formatISO(new Date()));
      } else {
        Todo.openCreateChoiceModal();
      }
    });

    Settings.init();

    // Resets back to the chosen default the moment the app is backgrounded,
    // not when it's reopened -- resetting on reopen (e.g. in onSignedIn,
    // tied to onAuthStateChanged firing fresh) only works for a genuine full
    // page reload. On iOS in particular, "closing" and reopening the app
    // very often just suspends and resumes the same page instance instead
    // of actually reloading it, so that callback never fires again and
    // nothing ever resets. Resetting on the way OUT instead means it
    // doesn't matter which of those two actually happens next -- everything
    // is already back to default either way by the time anyone looks at it
    // again. Three separate pieces of state all feed into "what's currently
    // showing" (see getActiveFilter), and all three have to reset together
    // or a leftover category filter / checklist selection would silently
    // override the default view being restored:
    //  - activeViewId: which named view (Everyone, Just Me, a custom one).
    //  - viewMode: 'named' (use activeViewId) vs 'checklist' (use its own
    //    live people/category selection instead, ignoring activeViewId
    //    entirely) -- has to go back to 'named' or the default view
    //    wouldn't even be consulted.
    //  - categoryFilter: an independent "just show this one category"
    //    dropdown layered on top of the named view -- picking one here
    //    doesn't touch activeViewId at all, so it used to survive this
    //    reset and keep filtering the default view down after reopening.
    // Coming back to the app (it can sit open in the background for days):
    // drop any to-do items that have now been checked for over 3 days.
    // (cleanupCheckedItems itself waits until the lists are fresh from the
    // server.) Also sends any list changes made while there was no signal.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !Store.getCurrentUserId()) return;
      Store.flushNoteOps();
      Store.cleanupCheckedItems();
    });
    window.addEventListener('online', () => { if (Store.getCurrentUserId()) Store.flushNoteOps(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return;
      const userId = Store.getCurrentUserId();
      if (!userId) return;
      Store.setActiveViewId(userId, Store.getDefaultViewId(userId));
      Store.setViewMode(userId, 'named');
      Store.setCategoryFilter(userId, '');
    });

    // Firebase persists the session itself -- this fires once immediately
    // with whatever's already signed in (or null), then again on every
    // future sign-in/sign-out, so it's the single source of truth for
    // whether to show the sign-in screen or the app.
    firebase.auth().onAuthStateChanged(user => {
      if (user) this.onSignedIn(user);
      else this.renderSignIn();
    });
  },

  async onSignedIn(user) {
    // The loading screen is only shown here if we're coming from an actual
    // sign-in action (whoami-screen was visible -- someone just typed
    // credentials and hit Continue). On a normal cold boot with an
    // already-cached session, whoami-screen was never shown -- the calendar
    // skeleton from init() is already on screen, so popping up "Loading
    // your calendar..." here would just reintroduce the flash this is meant
    // to avoid. Store's live sync silently repaints the skeleton with real
    // data once startSync resolves either way.
    const whoamiScreen = document.getElementById('whoami-screen');
    const cameFromSignIn = !whoamiScreen.classList.contains('hidden');
    whoamiScreen.classList.add('hidden');
    if (cameFromSignIn) document.getElementById('loading-screen').classList.remove('hidden');
    // Draw as soon as the essentials are in (see Store.startSync); the
    // one-time migrations/repairs below still wait for EVERYTHING, since
    // some of them check collections that load in the second wave.
    const fullySynced = Store.startSync(user.uid);
    await Store.essentialsReady;
    document.getElementById('loading-screen').classList.add('hidden');
    fullySynced.then(() => {
      Store.migrateLocalNotesIfNeeded(user.uid);
      // Chained, not fired in parallel -- migrateMonthThemesIfNeeded deletes
      // fields off the preferences doc that migrateLocalPreferencesIfNeeded
      // is responsible for creating, so it has to run strictly after.
      Store.migrateLocalPreferencesIfNeeded(user.uid).then(() => Store.migrateMonthThemesIfNeeded(user.uid));
      Store.migrateLocalBirthdaysIfNeeded(user.uid);
      Store.claimLegacyCategoriesIfNeeded(user.uid);
      Store.reconcileHouseholdTies(user.uid);
      Store.reconcileViewerAccess(user.uid);
      Store.migrateLegacyEventColors(user.uid);
      Store.flushNoteOps();
      Store.cleanupCheckedItems();
      this.checkReminderAcks();
    });
    // Coming back to the app (e.g. from tapping a repeat reminder) asks
    // again for anything not marked "Got it" yet, even if it was closed.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      this.skippedAcks.clear();
      this.checkReminderAcks();
    });
    Store.onDataChange(() => {
      // Re-applies the theme on every cache update, not just ones that
      // actually touched it -- cheap (just sets a few CSS vars/classes) and
      // it's what corrects the brief cold-load fallback (see getTheme's own
      // comment) to the real synced value the moment it arrives, and what
      // makes a theme change on another device show up live here too.
      // applyTheme's background call only knows the plain global theme, not
      // any month-specific override -- Calendar.render() immediately
      // corrects that for its own tab (every one of its render paths
      // re-applies the right month's background right after), which is why
      // this was invisible there, but Todo.render() has no background logic
      // of its own, so a month override (e.g. a custom September photo)
      // would otherwise get silently wiped the moment any data changed
      // while sitting on the Notes tab, with nothing to put it back.
      applyTheme(Store.getTheme());
      this.checkReminderAcks();
      if (this.activeTab === 'calendar-tab') Calendar.render();
      else {
        applyBackgroundForMonth(Calendar.getRelevantMonthIndex());
        Todo.render();
      }
    });
    // Accounts created before the reminders feature existed don't have a
    // timezone field yet (it's only set at signup) -- self-heals here so
    // reminder scheduling works for them without a manual data fix.
    const me = Store.getAccount(user.uid);
    if (me && !me.timezone) {
      Store.updateAccount(user.uid, { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    }
    // A fresh app load (this whole function only runs once per real
    // sign-in/cold-boot, not on routine in-app navigation -- see
    // onAuthStateChanged's own comment) always starts on the chosen
    // default view, regardless of whatever view was left active last time
    // the app was open. Switching views still sticks for the rest of
    // *this* session same as before -- only the next fresh open resets it.
    Store.setActiveViewId(user.uid, Store.getDefaultViewId(user.uid));
    this.startApp();
    this.maybeHandleInvite();
  },

  renderSignIn() {
    Store.stopSync();
    document.getElementById('loading-screen').classList.add('hidden');
    const screen = document.getElementById('whoami-screen');
    screen.classList.remove('hidden');
    const nameInput = document.getElementById('signin-name');
    const emailInput = document.getElementById('signin-email');
    const passwordInput = document.getElementById('signin-password');
    const errorEl = document.getElementById('signin-error');
    const continueBtn = document.getElementById('signin-continue');
    // Every time this screen is (re-)shown, make sure it's actually usable --
    // the button is left disabled after a successful sign-in (the screen is
    // expected to get hidden right after), which would otherwise stick if
    // onAuthStateChanged ever bounces back to null and re-shows this same
    // screen (e.g. the account got deleted, or a session became invalid).
    errorEl.textContent = '';
    continueBtn.disabled = false;
    // onAuthStateChanged can in principle fire with a null user more than
    // once in the same page load (e.g. sign-out without a reload in between),
    // and this re-queries the same static form elements each time rather
    // than recreating them -- so guard against attaching a second listener,
    // which would otherwise double-fire the whole sign-in flow on click.
    const forgotBtn = document.getElementById('signin-forgot-password');
    const forgotStatus = document.getElementById('signin-forgot-status');
    if (continueBtn.dataset.wired) return;
    continueBtn.dataset.wired = '1';

    const AUTH_ERROR_MESSAGES = {
      'auth/weak-password': 'Password must be at least 6 characters.',
      'auth/invalid-email': 'Enter a valid email.',
      'auth/wrong-password': 'Incorrect password for that email.',
      'auth/invalid-credential': 'Incorrect password for that email.',
      'auth/too-many-requests': 'Too many attempts -- wait a bit and try again.',
      'auth/user-not-found': 'No account found with that email.',
    };

    // Uses whatever's currently typed in the email field -- someone landing
    // here after "Incorrect password" already has it filled in, so this
    // doesn't need its own separate email prompt.
    forgotBtn.addEventListener('click', async () => {
      const email = emailInput.value.trim();
      errorEl.textContent = '';
      forgotStatus.textContent = '';
      if (!email || !email.includes('@')) {
        errorEl.textContent = 'Enter your email above first, then tap "Forgot password?"';
        return;
      }
      forgotBtn.disabled = true;
      try {
        await firebase.auth().sendPasswordResetEmail(email);
        forgotStatus.textContent = `Password reset email sent to ${email} -- check your inbox.`;
      } catch (err) {
        errorEl.textContent = AUTH_ERROR_MESSAGES[err.code] || err.message;
      }
      forgotBtn.disabled = false;
    });

    continueBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim();
      const email = emailInput.value.trim();
      const password = passwordInput.value;
      errorEl.textContent = '';
      if (!email || !email.includes('@')) {
        errorEl.textContent = 'Enter a valid email.';
        return;
      }
      if (!password || password.length < 6) {
        errorEl.textContent = 'Password must be at least 6 characters.';
        return;
      }
      continueBtn.disabled = true;
      try {
        let cred;
        try {
          cred = await firebase.auth().createUserWithEmailAndPassword(email, password);
          if (!name) {
            errorEl.textContent = 'Enter your name to create an account.';
            await cred.user.delete();
            continueBtn.disabled = false;
            return;
          }
          await Store.createAccountDoc(cred.user.uid, name, email);
        } catch (err) {
          if (err.code !== 'auth/email-already-in-use') throw err;
          cred = await firebase.auth().signInWithEmailAndPassword(email, password);
          const accountDoc = await firebase.firestore().collection('accounts').doc(cred.user.uid).get();
          const existingName = accountDoc.exists ? accountDoc.data().name : null;
          if (name && existingName && name !== existingName) Store.updateAccount(cred.user.uid, { name });
        }
        // onAuthStateChanged picks up from here.
      } catch (err) {
        errorEl.textContent = AUTH_ERROR_MESSAGES[err.code] || err.message;
        continueBtn.disabled = false;
      }
    });
  },

  async maybeHandleInvite() {
    if (!this.pendingInviteCode) return;
    const code = this.pendingInviteCode;
    this.pendingInviteCode = null;
    const url = new URL(location.href);
    url.searchParams.delete('invite');
    history.replaceState({}, '', url);

    const invite = await Store.resolveInvite(code);
    const userId = Store.getCurrentUserId();
    if (!invite) {
      openModal(`
        <div class="modal-header"><h2>Invite link expired</h2><button class="modal-close" id="inv-close">${icon('x')}</button></div>
        <p class="muted">This invite link is no longer valid. Ask for a new one.</p>
      `, root => root.querySelector('#inv-close').addEventListener('click', closeModal));
      return;
    }
    if (invite.ownerId === userId) return;

    let description = '';
    if (invite.type === 'individual_connect') {
      description = `${(Store.getAccount(invite.ownerId) || {}).name || 'Someone'} invited you to be viewers of each other's calendars. You'll each see the events the other shares, but neither of you can add or change anything.`;
    } else if (invite.type === 'household_member' || invite.type === 'household_connect') {
      const h = Store.getHouseholds().find(h => h.id === invite.householdId);
      description = `Join the household "${h ? h.name : ''}"? Everyone in it can see, add, edit, and delete each other's events.`;
    } else if (invite.type === 'viewer') {
      const names = (invite.viewOf || []).map(id => (Store.getAccount(id) || {}).name).filter(Boolean);
      const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] || 'them');
      description = `${(Store.getAccount(invite.ownerId) || {}).name || 'Someone'} invited you to connect with ${list}. You'll see each other's shared events and can add events to each other's calendars. Each person can only change or delete the events they added.`;
    }

    openModal(`
      <div class="modal-header"><h2>Invite</h2><button class="modal-close" id="inv-close">${icon('x')}</button></div>
      <p>${description}</p>
      <div class="btn-row">
        <button class="btn" id="inv-decline">Decline</button>
        <button class="btn btn-primary" id="inv-accept">Accept</button>
      </div>
    `, root => {
      root.querySelector('#inv-close').addEventListener('click', closeModal);
      root.querySelector('#inv-decline').addEventListener('click', closeModal);
      root.querySelector('#inv-accept').addEventListener('click', async () => {
        const result = await Store.acceptInvite(code, userId);
        closeModal();
        Calendar.render();
        if (result && !result.ok) {
          openModal(`
            <div class="modal-header"><h2>Invite</h2><button class="modal-close" id="inv-close">${icon('x')}</button></div>
            <p class="muted">${escapeHTML(result.reason)}</p>
          `, r => r.querySelector('#inv-close').addEventListener('click', closeModal));
        }
      });
    });
  },

  // Repeat reminders (Settings -> "Keep reminding me until I tap Got it")
  // keep coming until they're marked seen here. Shown whenever the app has
  // nothing else open; closing it without "Got it" only hides it until the
  // app is next opened.
  skippedAcks: new Set(),
  checkReminderAcks() {
    const userId = Store.getCurrentUserId();
    if (!userId || document.getElementById('modal-root').innerHTML) return;
    const pending = Store.getPendingReminderAcks(userId).filter(p => !this.skippedAcks.has(p.key + p.event.id));
    if (!pending.length) return;
    const when = p => {
      const d = parseISO(p.occDate);
      const day = formatISO(new Date()) === p.occDate ? 'Today'
        : formatISO(addToDate(new Date(), 'daily', 1)) === p.occDate ? 'Tomorrow'
        : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      if (!p.event.time) return day;
      const [hh, mm] = p.event.time.split(':').map(Number);
      return `${day} at ${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh >= 12 ? 'PM' : 'AM'}`;
    };
    openModal(`
      <div class="modal-header"><h2>Reminder</h2><button class="modal-close" id="ack-close" aria-label="Close">${icon('x')}</button></div>
      ${pending.filter(p => !p.dup).map(p => `
        <div class="reminder-ack-item">
          <div class="reminder-ack-title">${escapeHTML(p.event.title || 'Reminder')}</div>
          <div class="muted">${escapeHTML(when(p))}</div>
        </div>`).join('')}
      <button class="btn btn-primary" id="ack-got-it" style="width:100%;margin-top:14px;font-size:17px;padding:14px;">Got it</button>
      <button class="btn" id="ack-later" style="width:100%;margin-top:8px;">Later</button>
    `, root => {
      const skip = () => { pending.forEach(p => this.skippedAcks.add(p.key + p.event.id)); closeModal(); };
      root.querySelector('#ack-close').addEventListener('click', skip);
      root.querySelector('#modal-backdrop').addEventListener('click', e => { if (e.target.id === 'modal-backdrop') pending.forEach(p => this.skippedAcks.add(p.key + p.event.id)); });
      root.querySelector('#ack-later').addEventListener('click', () => {
        openLaterPicker(pending.length === 1 ? pending[0].event.title : '', mins => {
          pending.forEach(p => (p.reminder ? Store.snoozeReminder(p.reminder.id, p.occDate, mins) : Store.snoozeEventReminder(p.event.id, p.key, mins)));
          Calendar.render();
        }, () => this.checkReminderAcks());
      });
      root.querySelector('#ack-got-it').addEventListener('click', () => {
        pending.forEach(p => (p.reminder ? Store.gotItReminder(p.reminder.id, p.occDate) : Store.ackReminder(p.event.id, p.key)));
        closeModal();
        Calendar.render();
      });
    });
  },

  startApp() {
    Calendar.init();
    Todo.init();
  },

  switchTab(tabId) {
    this.activeTab = tabId;
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.id !== tabId));
    document.querySelectorAll('.bottom-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
  },
};

document.addEventListener('DOMContentLoaded', () => App.init());
