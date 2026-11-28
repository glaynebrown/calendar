/* Date helpers (local-time, no UTC shifting) */
function pad2(n) { return String(n).padStart(2, '0'); }
function formatISO(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function parseISO(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function addToDate(date, freq, interval) {
  const d = new Date(date);
  if (freq === 'daily') d.setDate(d.getDate() + interval);
  else if (freq === 'weekly') d.setDate(d.getDate() + 7 * interval);
  else if (freq === 'monthly') d.setMonth(d.getMonth() + interval);
  else if (freq === 'yearly') d.setFullYear(d.getFullYear() + interval);
  return d;
}
function getGridDates(year, month) {
  const first = new Date(year, month, 1);
  const startOffset = first.getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;
  const dates = [];
  for (let i = 0; i < totalCells; i++) {
    dates.push(new Date(year, month, 1 - startOffset + i));
  }
  return dates;
}
// Sunday-through-Saturday week containing the given date.
function getWeekDates(date) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay());
  const dates = [];
  for (let i = 0; i < 7; i++) dates.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  return dates;
}

function expandOccurrences(event, rangeStartStr, rangeEndStr) {
  const rangeStart = parseISO(rangeStartStr);
  const rangeEnd = parseISO(rangeEndStr);
  const exceptions = event.exceptions || [];
  const results = [];

  if (event.type === 'custom') {
    (event.dates || []).forEach(ds => {
      const d = parseISO(ds);
      if (d >= rangeStart && d <= rangeEnd && !exceptions.includes(ds)) results.push(ds);
    });
    return results;
  }

  if (!event.recurrence) {
    const d = parseISO(event.date);
    if (d >= rangeStart && d <= rangeEnd && !exceptions.includes(event.date)) results.push(event.date);
    return results;
  }

  const rule = event.recurrence;
  const until = rule.until ? parseISO(rule.until) : null;
  const maxCount = rule.count || Infinity;
  let cur = parseISO(event.date);
  let n = 0;
  let iterations = 0;
  while (n < maxCount && iterations < 3000) {
    if (until && cur > until) break;
    if (cur > rangeEnd) break;
    if (cur >= rangeStart) {
      const ds = formatISO(cur);
      if (!exceptions.includes(ds)) results.push(ds);
    }
    n++;
    iterations++;
    cur = addToDate(cur, rule.freq, rule.interval || 1);
  }
  return results;
}

// A manual drag-reorder (see openDayView's makeSortable) always wins outright,
// even when it puts a later-timed event above an earlier one -- that's the
// whole point of dragging it. Order is compared first, time only breaks a
// tie. For an event that's never been manually reordered, defaultEventOrder
// below gives it a rank derived from its own time, so the *default* display
// (before anyone drags anything) still comes out chronological -- ties
// there (same time, or several untimed events) still fall through to the
// time comparison, same as always.
//
// dateStr, when passed, is which OCCURRENCE this comparison is for -- a
// recurring/custom event can show up on many different days, and dragging
// it into place on one of those days shouldn't drag its position along on
// every other day too. Store.setEventOrderForDate saves those drags into
// orderByDate (keyed by occurrence date) rather than the flat `order`
// field, so a per-date entry there -- when one exists -- always wins over
// the flat field, which now only ever supplies the single-occurrence
// default rank a never-reordered event gets from defaultEventOrder.
function eventOrderForDate(ev, dateStr) {
  const perDate = dateStr && ev.orderByDate && ev.orderByDate[dateStr];
  return perDate != null ? perDate : (ev.order || 0);
}
function compareEventOrder(dateStr) {
  return (a, b) => eventOrderForDate(a, dateStr) - eventOrderForDate(b, dateStr) || (a.time || '').localeCompare(b.time || '');
}

// Minutes-since-midnight, so events naturally rank in time order until
// someone drags one -- untimed events get -1, sorting before any real time
// (matching localeCompare's old '' < '00:00' behavior).
function defaultEventOrder(time) {
  if (!time) return -1;
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

function formatEventTimeRange(ev) {
  if (!ev.time) return '';
  return ev.endTime ? `${formatTime12(ev.time)} – ${formatTime12(ev.endTime)}` : formatTime12(ev.time);
}

// Turns a synthesized birthday/holiday occurrence into a pre-filled but
// not-yet-saved event, for the first time it's tapped. Its id is the same
// deterministic id getBirthdayOccurrences/getHolidayOccurrences already use
// for that occurrence (e.g. "bday-<id>-2026") -- saving this creates a real
// event under that same id, and that's also how the synthetic marker knows
// to stop generating itself for this occurrence once a real one exists (see
// the "already linked" filter in both of those functions). Because it's a
// single, non-recurring event tied to one specific date, editing or
// deleting it only ever affects this one occurrence -- the underlying
// recurring birthday/holiday definition is never touched.
function birthdayHolidayStub(ev, dateStr) {
  const userId = Store.getCurrentUserId();
  return {
    id: ev.id,
    title: ev.title,
    date: dateStr,
    endDate: null,
    time: null,
    endTime: null,
    type: 'single',
    recurrence: null,
    exceptions: [],
    ownerId: userId,
    participantIds: [userId],
    category: null,
    color: ev.color || null,
    // 'private' (visibleTo = exactly participantIds, no auto-expansion),
    // not 'shared' -- 'shared' visibility also auto-adds every one of the
    // acting user's own CONNECTIONS regardless of the participants list,
    // which defeats the entire point of excluding someone here (e.g. the
    // birthday person themselves, for a surprise): they're connected to
    // you by definition (that's how they can see this birthday at all),
    // so 'shared' would silently re-include them anyway. The Private
    // checkbox in the editor reflects this correctly (checked by default
    // for a birthday), and can still be unchecked if broader visibility
    // is actually wanted.
    visibility: 'private',
    customPeople: [],
    notes: null,
    location: null,
    attachment: null,
    reminders: {},
    order: defaultEventOrder(null),
    // Traces this event back to the birthday it came from, so the editor
    // and details view can find and show YOUR OWN private gift-ideas note
    // for it (see Store.getMyGiftIdeas/setMyGiftIdeas -- one per viewer,
    // never a field on this shared event) even after this occurrence is
    // shared with other participants. Holidays don't get one; birthdays only.
    birthdayId: ev.isBirthday ? ev.birthdayId : null,
  };
}

function isEventVisible(event, currentUserId, viewPeopleIds) {
  const participantIds = event.participantIds || [event.ownerId];
  if (!participantIds.some(id => viewPeopleIds.includes(id))) return false;
  if (participantIds.includes(currentUserId)) return true;
  if (event.visibility === 'shared') return true;
  if (event.visibility === 'custom') return (event.customPeople || []).includes(currentUserId);
  return false;
}

const PLANNER_WIDGET_LABELS = {
  events: "Today's Events", todo: 'To-Do List', notes: 'Notes', priorities: 'Priorities',
  mood: 'Mood Tracker', habits: 'Habit Tracker', memories: 'Memories', photos: 'Photo Board',
  gratitude: 'Gratitude', goals: 'Goals', moodboard: 'Mood Board', drawing: 'Drawing/iPad',
};
const PLANNER_TEXT_TYPES = ['notes', 'memories', 'gratitude'];
const PLANNER_TEXT_PLACEHOLDERS = {
  notes: 'Write something...', memories: 'What made today memorable?', gratitude: 'What are you grateful for today?',
};
const PLANNER_MOOD_OPTIONS = ['mood-very-happy', 'mood-happy', 'mood-neutral', 'mood-sad', 'mood-very-sad', 'mood-angry'];

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_OPTIONS = MONTH_NAMES.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
const DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');

const HOLIDAY_COLOR = '#B8895F';
// Fixed dates repeat every year on the same month/day. nth-weekday and
// last-weekday cover the floating US holidays (weekday: 0=Sun..6=Sat).
const HOLIDAY_DEFS = [
  { id: 'new-years-day', name: "New Year's Day", emoji: '🎉', rule: { type: 'fixed', month: 1, day: 1 } },
  { id: 'mlk-day', name: 'Martin Luther King Jr. Day', emoji: '✊', rule: { type: 'nth-weekday', month: 1, weekday: 1, n: 3 } },
  { id: 'valentines-day', name: "Valentine's Day", emoji: '💘', rule: { type: 'fixed', month: 2, day: 14 } },
  { id: 'presidents-day', name: "Presidents' Day", emoji: '🇺🇸', rule: { type: 'nth-weekday', month: 2, weekday: 1, n: 3 } },
  { id: 'st-patricks-day', name: "St. Patrick's Day", emoji: '☘️', rule: { type: 'fixed', month: 3, day: 17 } },
  { id: 'easter', name: 'Easter', emoji: '🐰', rule: { type: 'easter' } },
  { id: 'memorial-day', name: 'Memorial Day', emoji: '🇺🇸', rule: { type: 'last-weekday', month: 5, weekday: 1 } },
  { id: 'juneteenth', name: 'Juneteenth', emoji: '✊', rule: { type: 'fixed', month: 6, day: 19 } },
  { id: 'independence-day', name: 'Independence Day', emoji: '🎆', rule: { type: 'fixed', month: 7, day: 4 } },
  { id: 'labor-day', name: 'Labor Day', emoji: '🛠️', rule: { type: 'nth-weekday', month: 9, weekday: 1, n: 1 } },
  { id: 'halloween', name: 'Halloween', emoji: '🎃', rule: { type: 'fixed', month: 10, day: 31 } },
  { id: 'veterans-day', name: 'Veterans Day', emoji: '🎖️', rule: { type: 'fixed', month: 11, day: 11 } },
  { id: 'thanksgiving', name: 'Thanksgiving', emoji: '🦃', rule: { type: 'nth-weekday', month: 11, weekday: 4, n: 4 } },
  { id: 'christmas-eve', name: 'Christmas Eve', emoji: '🎄', rule: { type: 'fixed', month: 12, day: 24 } },
  { id: 'christmas', name: 'Christmas', emoji: '🎄', rule: { type: 'fixed', month: 12, day: 25 } },
  { id: 'new-years-eve', name: "New Year's Eve", emoji: '🥂', rule: { type: 'fixed', month: 12, day: 31 } },
];

function ordinal(n) {
  const j = n % 10, k = n % 100;
  if (j === 1 && k !== 11) return `${n}st`;
  if (j === 2 && k !== 12) return `${n}nd`;
  if (j === 3 && k !== 13) return `${n}rd`;
  return `${n}th`;
}

function computeHolidayDate(rule, year) {
  if (rule.type === 'fixed') return new Date(year, rule.month - 1, rule.day);
  if (rule.type === 'nth-weekday') {
    const firstWeekday = new Date(year, rule.month - 1, 1).getDay();
    const dayOffset = (rule.weekday - firstWeekday + 7) % 7;
    return new Date(year, rule.month - 1, 1 + dayOffset + (rule.n - 1) * 7);
  }
  if (rule.type === 'last-weekday') {
    const lastDate = new Date(year, rule.month, 0).getDate();
    const lastWeekday = new Date(year, rule.month - 1, lastDate).getDay();
    const diff = (lastWeekday - rule.weekday + 7) % 7;
    return new Date(year, rule.month - 1, lastDate - diff);
  }
  if (rule.type === 'easter') {
    // Meeus/Jones/Butcher algorithm for the Gregorian Easter date.
    const a = year % 19, b = Math.floor(year / 100), c = year % 100;
    const d = Math.floor(b / 4), e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(year, month - 1, day);
  }
  return null;
}

const Calendar = {
  currentMonth: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
  currentDate: new Date(),
  viewMode: 'month', // 'month' | 'week' | 'day-everyone' | 'planner'
  plannerFlipDelta: null, // set by shiftPeriod right before a planner render, so it knows which way to flip

  // Pure date math, no Store/auth dependency -- paints the current month's
  // grid (dates + today highlight, no events) the instant the page loads,
  // before Firebase Auth has resolved whether anyone's signed in. Nothing
  // here binds listeners or touches Store, so it's safe to call before
  // init() and harmless to have its output fully overwritten by the real
  // render() the moment sign-in resolves a few hundred ms later.
  renderSkeleton() {
    const now = new Date();
    document.getElementById('month-label').textContent =
      now.toLocaleString('default', { month: 'long', year: 'numeric' });
    const gridDates = getGridDates(now.getFullYear(), now.getMonth());
    const todayStr = formatISO(now);
    const gridEl = document.getElementById('calendar-grid');
    gridEl.className = 'calendar-grid';
    gridEl.innerHTML = '';
    gridDates.forEach(d => {
      const cell = document.createElement('div');
      cell.className = 'day-cell' + (d.getMonth() !== now.getMonth() ? ' outside' : '') + (formatISO(d) === todayStr ? ' today' : '');
      const num = document.createElement('div');
      num.className = 'day-num';
      num.textContent = d.getDate();
      cell.appendChild(num);
      gridEl.appendChild(cell);
    });
  },

  init() {
    this.viewMode = Store.getDefaultCalendarView(Store.getCurrentUserId());
    onTap(document.getElementById('prev-month'), () => this.shiftPeriod(-1));
    onTap(document.getElementById('next-month'), () => this.shiftPeriod(1));
    onTap(document.getElementById('hamburger-btn'), () => this.toggleViewMenu());
    onTap(document.getElementById('viewmode-btn'), () => this.toggleViewModeMenu());
    onTap(document.getElementById('search-btn'), () => this.toggleSearchPanel());
    onTap(document.getElementById('month-label'), () => this.openMonthThemeModal());

    document.addEventListener('click', e => {
      const menu = document.getElementById('view-menu');
      const hamburgerBtn = document.getElementById('hamburger-btn');
      if (!menu.classList.contains('hidden') && !menu.contains(e.target) && !hamburgerBtn.contains(e.target)) {
        menu.classList.add('hidden');
      }
      const viewModeMenu = document.getElementById('viewmode-menu');
      const viewModeBtn = document.getElementById('viewmode-btn');
      if (!viewModeMenu.classList.contains('hidden') && !viewModeMenu.contains(e.target) && !viewModeBtn.contains(e.target)) {
        viewModeMenu.classList.add('hidden');
      }
      const panel = document.getElementById('search-panel');
      const searchBtn = document.getElementById('search-btn');
      if (!panel.classList.contains('hidden') && !panel.contains(e.target) && !searchBtn.contains(e.target)) {
        panel.classList.add('hidden');
      }
    });

    const grid = document.getElementById('calendar-grid');
    let touchStartX = null;
    grid.addEventListener('touchstart', e => { touchStartX = e.touches[0].clientX; }, { passive: true });
    grid.addEventListener('touchend', e => {
      if (touchStartX === null) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      if (Math.abs(dx) > 50) this.shiftPeriod(dx < 0 ? 1 : -1);
      touchStartX = null;
    }, { passive: true });

    this.render();
  },

  getRelevantMonthIndex() {
    return this.viewMode === 'month' ? this.currentMonth.getMonth() : this.currentDate.getMonth();
  },

  toggleViewModeMenu() {
    document.getElementById('view-menu').classList.add('hidden');
    document.getElementById('search-panel').classList.add('hidden');
    const menu = document.getElementById('viewmode-menu');
    const willShow = menu.classList.contains('hidden');
    menu.classList.toggle('hidden');
    if (willShow) this.renderViewModeMenu();
  },

  renderViewModeMenu() {
    const menu = document.getElementById('viewmode-menu');
    menu.innerHTML = '';
    const options = [
      { id: 'month', label: 'Month' },
      { id: 'week', label: 'Week' },
      { id: 'day-everyone', label: 'Day (everyone)' },
      { id: 'planner', label: 'Planner' },
    ];
    options.forEach(opt => {
      const btn = document.createElement('button');
      btn.className = 'menu-item' + (this.viewMode === opt.id ? ' selected' : '');
      btn.textContent = opt.label;
      btn.addEventListener('click', () => {
        menu.classList.add('hidden');
        this.setViewMode(opt.id);
      });
      menu.appendChild(btn);
    });
    const divider = document.createElement('div');
    divider.className = 'menu-divider';
    menu.appendChild(divider);
    const userId = Store.getCurrentUserId();
    const toggle = document.createElement('label');
    toggle.className = 'menu-item checklist-item';
    toggle.innerHTML = `<input type="checkbox" ${Store.getShowDateNotes(userId) ? 'checked' : ''}><span>Show date notes</span>`;
    toggle.querySelector('input').addEventListener('change', e => {
      Store.setShowDateNotes(userId, e.target.checked);
      menu.classList.add('hidden');
      this.render();
    });
    menu.appendChild(toggle);
  },

  // Date notes visible on this date, or none at all when switched off in
  // the view menu -- every view goes through this so the switch is total.
  dateNotesForDate(dateStr) {
    const userId = Store.getCurrentUserId();
    return Store.getShowDateNotes(userId) ? Store.getDateNotesForDate(dateStr) : [];
  },

  // List-style row (week, day, planner, day popup) -- same shape as an
  // event row, but italic with no color so it never reads as an event.
  makeDateNoteRow(note, dateStr, extraClass) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'week-event-row date-note-row' + (extraClass ? ' ' + extraClass : '');
    const span = note.endDate && note.endDate !== note.date ? formatDateRangeShort(note.date, note.endDate) : '';
    row.innerHTML = `
      <div class="week-event-main">
        <span class="week-event-title">${escapeHTML(note.text)}</span>
        ${span ? `<span class="week-event-time">${escapeHTML(span)}</span>` : ''}
      </div>
    `;
    row.addEventListener('click', e => {
      e.stopPropagation();
      closeModal();
      this.openDateNoteModal(note, dateStr);
    });
    return row;
  },

  setViewMode(mode) {
    // Always jumps back to today rather than carrying over wherever you'd
    // navigated to -- switching views is a fresh look at "now," not a
    // continuation of whatever month/week you'd paged to before switching.
    const today = new Date();
    this.currentDate = today;
    this.currentMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    this.viewMode = mode;
    this.render();
  },

  updateHeaderLabel() {
    const label = document.getElementById('month-label');
    if (this.viewMode === 'month') {
      label.textContent = this.currentMonth.toLocaleString('default', { month: 'long', year: 'numeric' });
    } else if (this.viewMode === 'week') {
      const weekDates = getWeekDates(this.currentDate);
      const start = weekDates[0], end = weekDates[6];
      const startStr = start.toLocaleDateString('default', { month: 'short', day: 'numeric' });
      const endStr = end.toLocaleDateString('default', { month: 'short', day: 'numeric', year: 'numeric' });
      label.textContent = `${startStr} – ${endStr}`;
    } else {
      label.textContent = this.currentDate.toLocaleDateString('default', { weekday: 'long', month: 'long', day: 'numeric' });
    }
  },

  getEventsForDate(dateStr, peopleIds, categories, categoryFilter) {
    const userId = Store.getCurrentUserId();
    const events = Store.getEvents().filter(event => {
      if (!isEventVisible(event, userId, peopleIds)) return false;
      if (categories && categories.length && !categories.includes(event.category)) return false;
      if (categoryFilter && event.category !== categoryFilter) return false;
      if (event.type === 'single' && event.endDate && event.endDate > event.date) {
        return event.date <= dateStr && event.endDate >= dateStr;
      }
      return expandOccurrences(event, dateStr, dateStr).length > 0;
    }).sort(compareEventOrder(dateStr));
    return [
      ...this.getHolidayOccurrences(dateStr, userId),
      ...this.getBirthdayOccurrences(dateStr, peopleIds),
      ...events,
    ];
  },

  // Birthdays aren't real events (no time/category/repeat rules) -- they're
  // synthesized on the fly from each visible person's birthday list and
  // merged in wherever getEventsForDate is used, so every view picks them up
  // for free. Not affected by category filters, since they aren't categorized.
  // Whose birthdays to show: the view's people, PLUS anyone who's shared
  // birthdays with you -- shared birthdays show in every view (even "Just
  // me"); hide individual ones via Settings -> Birthdays -> Shared with you.
  birthdayOwnerIds(peopleIds) {
    const ids = new Set(peopleIds);
    Store.getSharedBirthdays(Store.getCurrentUserId()).forEach(b => ids.add(b.ownerId));
    return Array.from(ids);
  },

  getBirthdayOccurrences(dateStr, peopleIds) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const eventIds = new Set(Store.getEvents().map(e => e.id));
    const userId = Store.getCurrentUserId();
    // A birthday left at "no color chosen" tracks this live -- if you
    // change your default birthday color later, every birthday that was
    // never individually customized picks up the new default automatically.
    const defaultColor = Store.getDefaultBirthdayColor(userId) || HOLIDAY_COLOR;
    const bdIcon = Store.getBirthdayIcon(userId);
    const iconPrefix = bdIcon ? `${bdIcon} ` : '';
    const hiddenBirthdays = Store.getHiddenBirthdays(userId);
    return this.birthdayOwnerIds(peopleIds)
      .flatMap(ownerId => Store.getBirthdays(ownerId).map(b => ({ ...b, ownerId })))
      .filter(b => b.month === m && b.day === d)
      .filter(b => !hiddenBirthdays.includes(b.id))
      // Once this occurrence has been tapped and enriched, a real event
      // with this exact id exists -- that event represents it from now on
      // (with real notes/location/participants/etc.), so stop generating
      // the plain synthetic marker alongside it.
      .filter(b => !eventIds.has(`bday-${b.id}-${y}`))
      .map(b => ({
        id: `bday-${b.id}-${y}`,
        birthdayId: b.id,
        ownerId: b.ownerId,
        isBirthday: true,
        // Layering (highest wins): a color YOU picked for this birthday
        // (Store.birthdayColorFor, set from the Birthdays manager -- your
        // own preference regardless of who owns the birthday or what they
        // chose) -> the owner's own chosen color -> your general default.
        // colorForEvent (calendar render time) still checks a YEAR-specific
        // eventColorFor override above all of this, for whichever
        // occurrences you've individually enriched into a real event.
        color: Store.birthdayColorFor(userId, b.id) || b.color || defaultColor,
        category: null,
        time: null,
        date: dateStr,
        title: b.year ? `${iconPrefix}${b.name}'s ${ordinal(y - b.year)} Birthday` : `${iconPrefix}${b.name}'s Birthday`,
      }));
  },

  // Holidays are a personal display preference, not owned data -- just which
  // built-in defs this user has checked on. Each floating holiday's actual
  // date is computed for dateStr's year and compared directly.
  getHolidayOccurrences(dateStr, userId) {
    const enabled = Store.getEnabledHolidays(userId);
    if (!enabled.length) return [];
    const year = parseInt(dateStr.split('-')[0], 10);
    const color = Store.getHolidayColor(userId) || HOLIDAY_COLOR;
    const eventIds = new Set(Store.getEvents().map(e => e.id));
    return HOLIDAY_DEFS
      .filter(h => enabled.includes(h.id))
      .filter(h => formatISO(computeHolidayDate(h.rule, year)) === dateStr)
      // See the matching filter in getBirthdayOccurrences -- once enriched,
      // the real linked event takes over representing this occurrence.
      .filter(h => !eventIds.has(`holiday-${h.id}-${year}`))
      .map(h => ({
        id: `holiday-${h.id}-${year}`,
        holidayId: h.id,
        isHoliday: true,
        color,
        category: null,
        time: null,
        date: dateStr,
        title: `${h.emoji} ${h.name}`,
      }));
  },

  // Real events are colored by category (yours) or by person; birthdays and
  // holidays can carry their own fixed color that overrides both. Returns
  // null when the user has turned off event coloring in Settings, so every
  // render site falls back to plain, uncolored text.
  colorForEvent(ev, userId) {
    if (!Store.getShowEventColors(userId)) return null;
    const override = Store.eventColorFor(userId, ev.id);
    if (override) return override;
    // Birthdays/holidays carry their own resolved color already (see
    // getBirthdayOccurrences/getHolidayOccurrences) -- real events never
    // have this field at all, so this is a no-op for them.
    if (ev.color) return ev.color;
    // A category only overrides the owner's own color if the CURRENT
    // VIEWER has actually set one -- categories never auto-assign a color
    // just by existing (see Store.categoryColorFor), so this is fully
    // opt-in per person, regardless of who owns the event. Someone who
    // never bothers with it (e.g. a connection who doesn't care about your
    // categories) always just sees the owner's own color, unaffected --
    // but anyone who DOES pick a color for a shared category (e.g. "Kids")
    // gets every event tagged with it grouped into that one color on
    // their own calendar, no matter who added each one.
    if (ev.category) {
      const catColor = Store.categoryColorFor(userId, ev.category);
      if (catColor) return catColor;
    }
    return Store.colorFor(userId, ev.ownerId);
  },

  // A category dot: the category's own color if it has one, or a neutral
  // outlined placeholder (same "nothing chosen" look used for custom event
  // colors elsewhere) if it doesn't -- an invalid `background:null` would
  // otherwise just render as an invisible dot.
  catDotStyle(color) {
    return color ? `background:${color};` : 'background:transparent; border:1.5px solid var(--border-strong);';
  },

  // Month view only (day chips + multi-day bars): applies `color` as either
  // a light tint with colored text (the default, "colored" mode -- same
  // hex at low alpha behind, full-strength in front), or a solid fill with
  // fixed white/black text if the viewer's chosen one of those instead via
  // Store.getEventTextMode. Centralized here since both render sites need
  // the exact same three-way branch.
  applyMonthColorStyle(el, color, userId) {
    if (!color) return;
    const mode = Store.getEventTextMode(userId);
    if (mode === 'white' || mode === 'black') {
      el.style.background = color;
      el.style.color = mode === 'white' ? '#ffffff' : '#000000';
    } else {
      el.style.background = color + '22';
      el.style.color = color;
    }
  },

  shiftPeriod(delta) {
    if (this.viewMode === 'month') {
      this.currentMonth = new Date(this.currentMonth.getFullYear(), this.currentMonth.getMonth() + delta, 1);
    } else if (this.viewMode === 'week') {
      this.currentDate = new Date(this.currentDate.getFullYear(), this.currentDate.getMonth(), this.currentDate.getDate() + delta * 7);
    } else {
      this.currentDate = new Date(this.currentDate.getFullYear(), this.currentDate.getMonth(), this.currentDate.getDate() + delta);
    }
    if (this.viewMode === 'planner') this.plannerFlipDelta = delta;
    this.render();
  },

  toggleViewMenu() {
    document.getElementById('search-panel').classList.add('hidden');
    document.getElementById('viewmode-menu').classList.add('hidden');
    const menu = document.getElementById('view-menu');
    const willShow = menu.classList.contains('hidden');
    menu.classList.toggle('hidden');
    if (willShow) this.renderViewMenu();
  },

  renderViewMenu() {
    const userId = Store.getCurrentUserId();
    const menu = document.getElementById('view-menu');
    menu.innerHTML = '';
    if (Store.getViewMode(userId) === 'checklist') this.renderChecklistPicker(menu, userId);
    else this.renderNamedViewPicker(menu, userId);
  },

  // Shared "Category" section header: label + add-category button/inline form, used by both picker modes.
  renderCategoryHeader(menu) {
    const label2 = document.createElement('div');
    label2.className = 'menu-section-label';
    label2.style.cssText = 'display:flex; align-items:center; justify-content:space-between; padding-right:6px;';
    label2.innerHTML = `<span>Category</span>`;
    const addCatBtn = document.createElement('button');
    addCatBtn.type = 'button';
    addCatBtn.className = 'icon-btn';
    addCatBtn.setAttribute('aria-label', 'Add category');
    addCatBtn.style.padding = '2px';
    addCatBtn.innerHTML = icon('plus');
    addCatBtn.querySelector('svg').style.cssText = 'width:14px;height:14px;';
    label2.appendChild(addCatBtn);
    menu.appendChild(label2);

    const addRow = document.createElement('div');
    addRow.className = 'hidden';
    addRow.style.cssText = 'display:flex; gap:6px; padding:4px 10px 8px;';
    addRow.innerHTML = `
      <input type="text" id="vm-new-category" placeholder="Category name" style="flex:1; padding:6px 8px; border-radius:8px; border:0.5px solid var(--border-strong); background:var(--surface-2); color:var(--text); font-size:16px;">
      <button type="button" class="btn" style="padding:4px 10px;" id="vm-new-category-add">Add</button>
    `;
    menu.appendChild(addRow);
    addCatBtn.addEventListener('click', () => {
      addRow.classList.toggle('hidden');
      if (!addRow.classList.contains('hidden')) addRow.querySelector('#vm-new-category').focus();
    });
    function commitNewCategory() {
      const input = addRow.querySelector('#vm-new-category');
      const name = input.value.trim();
      if (!name) return;
      // Private to whoever adds it (sharedWith defaults to none) -- shared
      // with specific people from Manage Categories afterward, same as a
      // new note starts unshared until you explicitly pick who sees it.
      Store.addCategory(Store.getCurrentUserId(), name);
      input.value = '';
      addRow.classList.add('hidden');
      Calendar.renderViewMenu();
    }
    addRow.querySelector('#vm-new-category-add').addEventListener('click', commitNewCategory);
    addRow.querySelector('#vm-new-category').addEventListener('keydown', e => {
      if (e.key === 'Enter') commitNewCategory();
    });
  },

  renderManageCategoriesLink(menu) {
    if (!Store.getCategories().length) return;
    const manageCatBtn = document.createElement('button');
    manageCatBtn.className = 'menu-item';
    manageCatBtn.style.color = 'var(--accent)';
    manageCatBtn.textContent = 'Manage categories';
    manageCatBtn.addEventListener('click', () => { menu.classList.add('hidden'); this.openManageCategoriesModal(); });
    menu.appendChild(manageCatBtn);
  },

  renderNamedViewPicker(menu, userId) {
    const views = Store.getViews(userId);
    const activeViewId = Store.getActiveViewId(userId);
    const activeCategory = Store.getCategoryFilter(userId);
    const categories = Store.getCategories();

    const label1 = document.createElement('div');
    label1.className = 'menu-section-label';
    label1.textContent = 'View';
    menu.appendChild(label1);

    views.forEach(v => {
      const btn = document.createElement('button');
      btn.className = 'menu-item' + (v.id === activeViewId ? ' selected' : '');
      btn.textContent = v.name;
      btn.addEventListener('click', () => {
        Store.setActiveViewId(userId, v.id);
        menu.classList.add('hidden');
        this.render();
      });
      menu.appendChild(btn);
    });

    const manageBtn = document.createElement('button');
    manageBtn.className = 'menu-item';
    manageBtn.style.color = 'var(--accent)';
    manageBtn.textContent = 'Manage views';
    manageBtn.addEventListener('click', () => { menu.classList.add('hidden'); this.openManageViewsModal(); });
    menu.appendChild(manageBtn);

    const div = document.createElement('div');
    div.className = 'menu-divider';
    menu.appendChild(div);

    this.renderCategoryHeader(menu);

    const allBtn = document.createElement('button');
    allBtn.className = 'menu-item' + (activeCategory === '' ? ' selected' : '');
    allBtn.textContent = 'All';
    allBtn.addEventListener('click', () => { Store.setCategoryFilter(userId, ''); menu.classList.add('hidden'); this.render(); });
    menu.appendChild(allBtn);

    categories.forEach(cat => {
      const row = document.createElement('div');
      row.className = 'menu-item-row';

      const btn = document.createElement('button');
      btn.className = 'menu-item' + (activeCategory === cat.id ? ' selected' : '');
      const dotColor = Store.categoryColorFor(userId, cat.id);
      btn.innerHTML = `<span class="menu-item-inner"><span class="cat-dot" style="${this.catDotStyle(dotColor)}"></span>${escapeAttr(cat.name)}</span>`;
      btn.addEventListener('click', () => { Store.setCategoryFilter(userId, cat.id); menu.classList.add('hidden'); this.render(); });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'icon-btn';
      editBtn.setAttribute('aria-label', `Edit ${cat.name}`);
      editBtn.innerHTML = icon('pencil');
      editBtn.querySelector('svg').style.cssText = 'width:14px;height:14px;';
      editBtn.addEventListener('click', e => {
        e.stopPropagation();
        menu.classList.add('hidden');
        this.openEditCategoryModal(cat.id);
      });

      row.appendChild(btn);
      row.appendChild(editBtn);
      menu.appendChild(row);
    });

    this.renderManageCategoriesLink(menu);
  },

  renderChecklistPicker(menu, userId) {
    const people = Store.getKnownPeople(userId);
    const categories = Store.getCategories();
    const filter = Store.getChecklistFilter(userId);

    const label1 = document.createElement('div');
    label1.className = 'menu-section-label';
    label1.textContent = 'People';
    menu.appendChild(label1);

    people.forEach(p => {
      const row = document.createElement('label');
      row.className = 'menu-item checklist-item';
      const checked = filter.peopleIds.includes(p.id);
      row.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''}><span>${escapeAttr(p.name)}</span>`;
      row.querySelector('input').addEventListener('change', e => {
        const current = Store.getChecklistFilter(userId);
        const peopleIds = e.target.checked
          ? [...current.peopleIds, p.id]
          : current.peopleIds.filter(id => id !== p.id);
        Store.setChecklistFilter(userId, { ...current, peopleIds });
        Calendar.render();
      });
      menu.appendChild(row);
    });

    const div = document.createElement('div');
    div.className = 'menu-divider';
    menu.appendChild(div);

    this.renderCategoryHeader(menu);

    categories.forEach(cat => {
      const row = document.createElement('div');
      row.className = 'menu-item-row';

      const label = document.createElement('label');
      label.className = 'menu-item checklist-item';
      const checked = filter.categories.length === 0 || filter.categories.includes(cat.id);
      const dotColor = Store.categoryColorFor(userId, cat.id);
      label.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''}><span class="menu-item-inner"><span class="cat-dot" style="${this.catDotStyle(dotColor)}"></span>${escapeAttr(cat.name)}</span>`;
      label.querySelector('input').addEventListener('change', e => {
        const current = Store.getChecklistFilter(userId);
        const allCatIds = Store.getCategories().map(c => c.id);
        const base = current.categories.length === 0 ? allCatIds : current.categories;
        // categories:[] means "all" app-wide, so the last checked box can't be unchecked
        // (that would collapse to [] and flip the meaning back to "all" instead of "none").
        if (!e.target.checked && base.length === 1) { e.target.checked = true; return; }
        let next = e.target.checked ? Array.from(new Set([...base, cat.id])) : base.filter(id => id !== cat.id);
        if (next.length === allCatIds.length) next = [];
        Store.setChecklistFilter(userId, { ...current, categories: next });
        Calendar.render();
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'icon-btn';
      editBtn.setAttribute('aria-label', `Edit ${cat.name}`);
      editBtn.innerHTML = icon('pencil');
      editBtn.querySelector('svg').style.cssText = 'width:14px;height:14px;';
      editBtn.addEventListener('click', e => {
        e.stopPropagation();
        menu.classList.add('hidden');
        this.openEditCategoryModal(cat.id);
      });

      row.appendChild(label);
      row.appendChild(editBtn);
      menu.appendChild(row);
    });

    this.renderManageCategoriesLink(menu);
  },

  openManageCategoriesModal() {
    const userId = Store.getCurrentUserId();

    const body = `
      <div class="modal-header"><h2>Manage categories</h2><button class="modal-close" id="mc-close">${icon('x')}</button></div>
      <div id="mc-list"></div>
      <div class="field-row" style="margin-top:10px;">
        <input type="text" id="mc-new-name" placeholder="New category name">
        <button class="btn" id="mc-add" style="flex:0 0 auto;">Add</button>
      </div>
    `;
    openModal(body, root => {
      root.querySelector('#mc-close').addEventListener('click', closeModal);
      const listEl = root.querySelector('#mc-list');

      // One combined, reorderable list -- owned categories AND ones shared
      // with you sit in the same order together (same shape as the People
      // order list), but only owned rows get a delete button; tapping any
      // row opens the full editor (name/color/sharing for yours, just
      // color for someone else's), rather than renaming inline here.
      function renderList() {
        const cats = Store.getCategories();
        listEl.innerHTML = cats.length ? '' : '<p class="muted">No categories yet.</p>';
        cats.forEach(cat => {
          const isOwner = cat.ownerId === userId;
          const row = document.createElement('div');
          row.className = 'color-swatch-row sortable-item';
          row.dataset.id = cat.id;
          const dotColor = Store.categoryColorFor(userId, cat.id);
          row.innerHTML = `
            <button type="button" class="drag-handle" aria-label="Reorder ${escapeAttr(cat.name)}">${icon('grip')}</button>
            <button type="button" class="menu-item" style="flex:1;">
              <span class="menu-item-inner">
                <span class="cat-dot" style="${Calendar.catDotStyle(dotColor)}"></span>
                <span>${escapeHTML(cat.name)}</span>
              </span>
              ${isOwner ? '' : '<span class="muted">(shared with you)</span>'}
            </button>
            ${isOwner ? `<button type="button" class="btn btn-danger" style="padding:4px 10px;">Delete</button>` : ''}
          `;
          row.querySelector('.menu-item').addEventListener('click', () => {
            closeModal();
            Calendar.openEditCategoryModal(cat.id);
          });
          const deleteBtn = row.querySelector('.btn-danger');
          if (deleteBtn) deleteBtn.addEventListener('click', () => {
            Store.deleteCategory(userId, cat.id);
            renderList();
            Calendar.render();
          });
          listEl.appendChild(row);
        });
      }
      renderList();
      makeSortable(listEl, orderedIds => {
        Store.setCategoryOrder(userId, orderedIds);
        renderList();
        Calendar.render();
      });

      root.querySelector('#mc-add').addEventListener('click', () => {
        const nameInput = root.querySelector('#mc-new-name');
        const name = nameInput.value.trim();
        if (!name) return;
        // Private by default (no one shared yet) -- share it with specific
        // people from its own edit screen afterward.
        Store.addCategory(userId, name);
        nameInput.value = '';
        renderList();
      });
    });
  },

  // catId: a category's real id (see store.js's category-ownership
  // comment for why it's an id now, not the name itself). Name/sharing/
  // delete are owner-only -- your own color is always yours to set
  // regardless of who owns it, same principle as a shared birthday.
  openEditCategoryModal(catId) {
    const userId = Store.getCurrentUserId();
    const category = Store.getCategoryById(catId);
    if (!category) return;
    const isOwner = category.ownerId === userId;
    const initialColor = Store.categoryColorFor(userId, catId);
    const otherPeople = Store.getKnownPeople(userId).filter(p => p.id !== userId);

    const body = `
      <div class="modal-header"><h2>Edit category</h2><button class="modal-close" id="ec-close">${icon('x')}</button></div>
      <div class="field">
        <label>Name</label>
        ${isOwner
          ? `<input type="text" id="ec-name" value="${escapeAttr(category.name)}">`
          : `<p style="margin:0;">${escapeHTML(category.name)} <span class="muted">(shared with you${(() => { const o = Store.getAccount(category.ownerId); return o ? ' by ' + escapeHTML(o.name) : ''; })()})</span></p>`}
      </div>
      <div class="field">
        <label>Color</label>
        <p class="muted" style="margin-top:-2px;">Optional -- leave unset and events in this category keep showing in each person's own color instead, so you can still filter by category without losing track of whose is whose. This is always just your own -- it doesn't change what anyone else sees.</p>
        <div style="display:flex; gap:6px;">
          <span class="color-field-wrap">
            <button type="button" class="time-field-btn${initialColor ? '' : ' placeholder'}" id="ec-color-btn" style="width:100%;">
              <span class="tf-text">${initialColor ? 'Change color' : 'No color (use person color)'}</span>
              <span class="cat-dot" id="ec-color-dot" style="margin-left:auto; ${this.catDotStyle(initialColor)}"></span>
            </button>
            <input type="color" id="ec-color-swatch" class="color-input-overlay" aria-label="Change category color" value="${initialColor || '#71816C'}">
          </span>
          <button type="button" class="icon-btn${initialColor ? '' : ' hidden'}" id="ec-color-clear" aria-label="Remove category color">${icon('x')}</button>
        </div>
      </div>
      ${isOwner ? `
      <div class="field">
        <button type="button" class="link-btn" id="ec-share-toggle">Share with specific people</button>
        <div id="ec-people-picker" class="people-picker${(category.sharedWith || []).length ? '' : ' hidden'}">
          ${otherPeople.map(p => `<label><input type="checkbox" value="${p.id}" ${(category.sharedWith || []).includes(p.id) ? 'checked' : ''}> ${escapeHTML(p.name)}</label>`).join('')}
        </div>
      </div>
      ` : ''}
      <div class="btn-row">
        ${isOwner ? `<button class="btn btn-danger" id="ec-delete">Delete category</button>` : ''}
        <button class="btn btn-primary" id="ec-save">Save</button>
      </div>
    `;

    openModal(body, root => {
      root.querySelector('#ec-close').addEventListener('click', closeModal);

      let colorVal = initialColor;
      const colorBtn = root.querySelector('#ec-color-btn');
      const colorDot = root.querySelector('#ec-color-dot');
      const colorSwatch = root.querySelector('#ec-color-swatch');
      const colorClearBtn = root.querySelector('#ec-color-clear');
      function refreshColorBtn() {
        colorDot.setAttribute('style', `margin-left:auto; ${Calendar.catDotStyle(colorVal)}`);
        colorBtn.querySelector('.tf-text').textContent = colorVal ? 'Change color' : 'No color (use person color)';
        colorBtn.classList.toggle('placeholder', !colorVal);
        colorClearBtn.classList.toggle('hidden', !colorVal);
      }
      colorSwatch.addEventListener('input', () => {
        colorVal = colorSwatch.value;
        refreshColorBtn();
      });
      colorClearBtn.addEventListener('click', e => {
        e.stopPropagation();
        colorVal = null;
        refreshColorBtn();
      });

      const shareToggle = root.querySelector('#ec-share-toggle');
      const peoplePicker = root.querySelector('#ec-people-picker');
      if (shareToggle) shareToggle.addEventListener('click', () => peoplePicker.classList.toggle('hidden'));

      root.querySelector('#ec-save').addEventListener('click', () => {
        if (isOwner) {
          const newName = root.querySelector('#ec-name').value.trim();
          if (newName && newName !== category.name) Store.renameCategory(userId, catId, newName);
          const sharedWith = Array.from(peoplePicker.querySelectorAll('input:checked')).map(i => i.value);
          Store.setCategorySharing(userId, catId, sharedWith);
        }
        if (colorVal) Store.setCategoryColor(userId, catId, colorVal);
        else Store.clearCategoryColor(userId, catId);
        closeModal();
        Calendar.render();
      });

      const deleteBtn = root.querySelector('#ec-delete');
      if (deleteBtn) deleteBtn.addEventListener('click', () => {
        Store.deleteCategory(userId, catId);
        closeModal();
        Calendar.render();
      });
    });
  },

  openManageViewsModal() {
    const userId = Store.getCurrentUserId();
    const people = Store.getKnownPeople(userId);
    const categories = Store.getCategories();
    const customViews = Store.getViews(userId).filter(v => !v.builtIn);
    const defaultViewId = Store.getDefaultViewId(userId);
    const allViews = Store.getViews(userId);

    const body = `
      <div class="modal-header"><h2>Manage views</h2><button class="modal-close" id="mv-close">${icon('x')}</button></div>
      <div class="field">
        <label>Default view</label>
        <select id="mv-default">
          ${allViews.map(v => `<option value="${v.id}" ${v.id === defaultViewId ? 'selected' : ''}>${v.name}</option>`).join('')}
        </select>
      </div>
      <div class="settings-section">
        <h3>Your custom views</h3>
        <div id="mv-list"></div>
      </div>
      <div class="settings-section">
        <h3>Add a custom view</h3>
        <div class="field"><input type="text" id="mv-name" placeholder="Title of View"></div>
        <label class="muted" style="display:block;margin-bottom:4px;">People</label>
        <div class="people-picker" id="mv-people">
          ${people.map(p => `<label><input type="checkbox" value="${p.id}"> ${p.name}</label>`).join('')}
        </div>
        <label class="muted" style="display:block;margin:10px 0 4px;">Categories (leave all unchecked for every category)</label>
        <div class="people-picker" id="mv-categories">
          ${categories.map(c => `<label><input type="checkbox" value="${c.id}"> ${escapeHTML(c.name)}</label>`).join('')}
        </div>
        <button class="btn" id="mv-add" style="margin-top:10px;">Add view</button>
      </div>
    `;
    openModal(body, root => {
      root.querySelector('#mv-close').addEventListener('click', closeModal);
      root.querySelector('#mv-default').addEventListener('change', e => Store.setDefaultViewId(userId, e.target.value));

      const listEl = root.querySelector('#mv-list');
      function renderList() {
        const views = Store.getViews(userId).filter(v => !v.builtIn);
        listEl.innerHTML = views.length ? '' : '<p class="muted">No custom views yet.</p>';
        views.forEach(v => {
          const row = document.createElement('div');
          row.className = 'color-swatch-row sortable-item';
          row.dataset.id = v.id;
          row.innerHTML = `
            <button type="button" class="drag-handle" aria-label="Reorder ${escapeAttr(v.name)}">${icon('grip')}</button>
            <span style="flex:1;">${escapeHTML(v.name)}</span>
          `;
          const del = document.createElement('button');
          del.className = 'btn btn-danger';
          del.style.padding = '4px 10px';
          del.textContent = 'Delete';
          del.addEventListener('click', () => {
            Store.deleteCustomView(userId, v.id);
            renderList();
            Calendar.render();
          });
          row.appendChild(del);
          listEl.appendChild(row);
        });
      }
      renderList();
      makeSortable(listEl, orderedIds => {
        Store.setViewOrder(userId, orderedIds);
        Calendar.render();
      });

      root.querySelector('#mv-add').addEventListener('click', () => {
        const name = root.querySelector('#mv-name').value.trim();
        const peopleIds = Array.from(root.querySelectorAll('#mv-people input:checked')).map(i => i.value);
        const viewCategories = Array.from(root.querySelectorAll('#mv-categories input:checked')).map(i => i.value);
        if (!name || peopleIds.length === 0) return;
        Store.addCustomView(userId, { name, peopleIds, categories: viewCategories });
        root.querySelector('#mv-name').value = '';
        root.querySelectorAll('#mv-people input, #mv-categories input').forEach(i => i.checked = false);
        renderList();
      });
    });
  },

  toggleSearchPanel() {
    document.getElementById('view-menu').classList.add('hidden');
    document.getElementById('viewmode-menu').classList.add('hidden');
    const panel = document.getElementById('search-panel');
    const willShow = panel.classList.contains('hidden');
    panel.classList.toggle('hidden');
    if (willShow) this.renderSearchPanel();
  },

  renderSearchPanel() {
    const panel = document.getElementById('search-panel');
    panel.innerHTML = `
      <div class="field" style="margin-bottom:8px;"><input type="text" id="search-input" placeholder="Search events"></div>
      <div id="search-results"></div>
    `;
    const input = panel.querySelector('#search-input');
    input.focus();
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      const resultsEl = panel.querySelector('#search-results');
      resultsEl.innerHTML = '';
      if (!q) return;
      const userId = Store.getCurrentUserId();
      const { peopleIds } = Store.getActiveFilter(userId);
      const todayStr = formatISO(new Date());

      // Store.getEvents() already holds every real event regardless of date
      // (the Firestore query has no date filter), so plain events already
      // match across past/present/future. Birthdays and holidays don't --
      // they're synthesized per-day on the fly and were never searched at
      // all, so "Mom" never found Mom's birthday. Fold them in here too,
      // each resolved to its nearest occurrence (this year if it hasn't
      // passed yet, else next) via the exact same functions the calendar
      // grid itself uses, so enrichment/suppression/coloring stay consistent.
      function nearestAnnualDate(month, day) {
        let year = new Date().getFullYear();
        let ds = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (ds < todayStr) { year += 1; ds = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; }
        return ds;
      }
      function nearestHolidayDate(h) {
        let year = new Date().getFullYear();
        let ds = formatISO(computeHolidayDate(h.rule, year));
        if (ds < todayStr) { year += 1; ds = formatISO(computeHolidayDate(h.rule, year)); }
        return ds;
      }
      // A custom/recurring event is one Firestore document representing many
      // occurrences -- show every one of them (past, present, and future),
      // not just a single collapsed row, since a series like a run of
      // review sessions is exactly what someone's searching for the full
      // list of. Custom dates are already an explicit finite list. A
      // bounded recurring rule (until/count) is expanded in full; a
      // never-ending one is capped to a generous 2-year-out window plus a
      // hard row cap, so an infinite daily reminder can't flood the list.
      function occurrenceDatesFor(event) {
        if (event.type === 'custom') {
          const exceptions = event.exceptions || [];
          return (event.dates || []).filter(ds => !exceptions.includes(ds)).sort();
        }
        if (!event.recurrence) return [event.date];
        const rule = event.recurrence;
        const rangeEnd = rule.until || (rule.count ? '9999-12-31' : formatISO(new Date(new Date().getFullYear() + 2, 11, 31)));
        return expandOccurrences(event, event.date, rangeEnd).sort().slice(0, 60);
      }

      const eventResults = Store.getEvents()
        .filter(e => e.title.toLowerCase().includes(q) && isEventVisible(e, userId, peopleIds))
        .flatMap(e => occurrenceDatesFor(e).map(date => ({ ev: e, date, isStub: false })));

      // Already-enriched occurrences are skipped here on purpose -- the real
      // linked event already represents them and is picked up by
      // eventResults above (same title, so it still matches).
      const birthdayResults = Calendar.birthdayOwnerIds(peopleIds)
        .flatMap(ownerId => Store.getBirthdays(ownerId).map(b => ({ ...b, ownerId })))
        .filter(b => b.name.toLowerCase().includes(q))
        .map(b => {
          const ds = nearestAnnualDate(b.month, b.day);
          const occ = Calendar.getBirthdayOccurrences(ds, [b.ownerId]).find(o => o.birthdayId === b.id);
          return occ ? { ev: occ, date: ds, isStub: true } : null;
        })
        .filter(Boolean);

      const holidayResults = HOLIDAY_DEFS
        .filter(h => Store.getEnabledHolidays(userId).includes(h.id) && h.name.toLowerCase().includes(q))
        .map(h => {
          const ds = nearestHolidayDate(h);
          const occ = Calendar.getHolidayOccurrences(ds, userId).find(o => o.holidayId === h.id);
          return occ ? { ev: occ, date: ds, isStub: true } : null;
        })
        .filter(Boolean);

      // The panel itself (.dropdown-menu) already scrolls (max-height +
      // overflow-y:auto), so a long series like a run of review sessions is
      // meant to be scrolled through, not truncated -- this cap is just a
      // safety net against a pathological number of rows, not a practical
      // limit for normal use.
      const matches = [...eventResults, ...birthdayResults, ...holidayResults]
        .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
        .slice(0, 300);
      if (!matches.length) {
        resultsEl.innerHTML = '<p class="muted">No matches.</p>';
        return;
      }
      matches.forEach(({ ev, date, isStub }) => {
        const item = document.createElement('button');
        item.className = 'menu-item';
        const dateLabel = parseISO(date).toLocaleDateString('default', { month: 'short', day: 'numeric', year: 'numeric' });
        item.innerHTML = `<span>${escapeHTML(ev.title)}</span><span class="muted">${dateLabel}</span>`;
        item.addEventListener('click', () => {
          const d = parseISO(date);
          Calendar.currentMonth = new Date(d.getFullYear(), d.getMonth(), 1);
          panel.classList.add('hidden');
          Calendar.render();
          // Un-enriched birthday/holiday markers open straight into the
          // editor on tap, same as tapping them on the calendar grid itself.
          if (isStub) Calendar.openEventModal(birthdayHolidayStub(ev, date), date);
          else Calendar.openEventDetailModal(ev, date);
        });
        resultsEl.appendChild(item);
      });
    });
  },

  openMonthThemeModal() {
    const monthIndex = this.getRelevantMonthIndex();
    const monthName = (this.viewMode === 'month' ? this.currentMonth : this.currentDate).toLocaleString('default', { month: 'long' });
    const existing = Store.getMonthTheme(String(monthIndex));
    const isPlanner = this.viewMode === 'planner';
    const plannerExisting = isPlanner ? Store.getPlannerMonthTheme(String(monthIndex)) : null;

    const body = `
      <div class="modal-header"><h2>${monthName} background</h2><button class="modal-close" id="mt-close">${icon('x')}</button></div>
      <p class="muted">This replaces your default appearance every ${monthName}, on this device.</p>
      ${themeEditorHTML('mt', existing, Store.getTheme(), 'Show background behind the calendar too')}
      ${isPlanner ? `
        <div class="menu-divider" style="margin:16px 0;"></div>
        <label class="switch-row" id="pt-customize-row">
          <span>Customize planner background</span>
          <span class="switch">
            <input type="checkbox" id="pt-customize-toggle" ${plannerExisting ? 'checked' : ''}>
            <span class="switch-track"></span>
          </span>
        </label>
        <p class="muted" style="margin-top:-4px;">Off: the planner matches ${monthName}'s calendar look above.</p>
        <div id="pt-editor-wrap" class="${plannerExisting ? '' : 'hidden'}">
          ${themeEditorHTML('pt', plannerExisting, existing || Store.getTheme(), 'Show background behind the widgets too')}
        </div>
      ` : ''}
      <div class="btn-row">
        <button class="btn" id="mt-use-default">Use default appearance</button>
        <button class="btn btn-primary" id="mt-save">Save</button>
      </div>
    `;

    openModal(body, root => {
      root.querySelector('#mt-close').addEventListener('click', closeModal);
      const monthEditor = wireThemeEditor(root, 'mt', existing);
      let plannerEditor = null;

      if (isPlanner) {
        plannerEditor = wireThemeEditor(root, 'pt', plannerExisting);
        const toggle = root.querySelector('#pt-customize-toggle');
        const wrap = root.querySelector('#pt-editor-wrap');
        toggle.addEventListener('change', e => wrap.classList.toggle('hidden', !e.target.checked));
      }

      root.querySelector('#mt-use-default').addEventListener('click', () => {
        Store.setMonthTheme(String(monthIndex), null);
        if (isPlanner) Store.setPlannerMonthTheme(String(monthIndex), null);
        if (isPlanner) applyBackgroundForPlanner(Calendar.getRelevantMonthIndex());
        else applyBackgroundForMonth(Calendar.getRelevantMonthIndex());
        closeModal();
      });

      root.querySelector('#mt-save').addEventListener('click', () => {
        Store.setMonthTheme(String(monthIndex), monthEditor.getTheme());
        if (isPlanner) {
          const customize = root.querySelector('#pt-customize-toggle').checked;
          Store.setPlannerMonthTheme(String(monthIndex), customize ? plannerEditor.getTheme() : null);
          applyBackgroundForPlanner(Calendar.getRelevantMonthIndex());
        } else {
          applyBackgroundForMonth(Calendar.getRelevantMonthIndex());
        }
        closeModal();
      });
    });
  },

  render() {
    const userId = Store.getCurrentUserId();
    if (!userId) return;
    document.querySelector('.weekday-row').classList.toggle('hidden', this.viewMode !== 'month');
    if (this.viewMode === 'month') this.renderMonthView();
    else if (this.viewMode === 'week') this.renderWeekView();
    else if (this.viewMode === 'planner') this.renderPlannerView();
    else this.renderDayView(this.viewMode === 'day-everyone');
  },

  renderWeekView() {
    const userId = Store.getCurrentUserId();
    const { peopleIds, categories, categoryFilter } = Store.getActiveFilter(userId);
    this.updateHeaderLabel();
    applyBackgroundForMonth(this.getRelevantMonthIndex());

    const gridEl = document.getElementById('calendar-grid');
    gridEl.className = 'week-view';
    gridEl.innerHTML = '';

    let stickerHeaderEl = null;
    const weekDates = getWeekDates(this.currentDate);
    const todayStr = formatISO(new Date());
    weekDates.forEach((d, i) => {
      const ds = formatISO(d);
      const section = document.createElement('div');
      section.className = 'week-day-section' + (ds === todayStr ? ' today' : '');

      const header = document.createElement('div');
      const dateLabel = d.toLocaleDateString('default', { weekday: 'short', month: 'short', day: 'numeric' });
      if (i === 0) {
        // Sunday stays the first row -- the sticker button just rides along
        // on the same line, right-aligned, instead of adding a row above it.
        header.className = 'week-day-header week-day-header-sticker';
        header.innerHTML = `<span>${dateLabel}</span><button type="button" class="icon-btn" id="week-sticker-btn" aria-label="Sticker book">${icon('image')}</button>`;
        stickerHeaderEl = header;
      } else {
        header.className = 'week-day-header';
        header.textContent = dateLabel;
      }
      section.appendChild(header);

      const list = document.createElement('div');
      list.className = 'week-day-events';
      const dayEvents = this.getEventsForDate(ds, peopleIds, categories, categoryFilter);
      const dayNotes = this.dateNotesForDate(ds);
      if (!dayEvents.length && !dayNotes.length) {
        const empty = document.createElement('p');
        empty.className = 'muted week-day-empty';
        empty.textContent = 'No events';
        list.appendChild(empty);
      }
      dayEvents.forEach(ev => {
        const color = this.colorForEvent(ev, userId);
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'week-event-row';
        row.style.borderLeftColor = color || '';
        const participantNames = (ev.participantIds || [ev.ownerId]).map(id => (Store.getPerson(id) || {}).name).filter(Boolean).join(', ');
        row.innerHTML = `
          <div class="week-event-main">
            <span class="week-event-title"${color ? ` style="color:${color};"` : ''}>${escapeHTML(ev.title)}</span>
            ${ev.time ? `<span class="week-event-time">${formatEventTimeRange(ev)}</span>` : ''}
          </div>
          ${participantNames ? `<span class="week-event-participants">${escapeHTML(participantNames)}</span>` : ''}
        `;
        row.addEventListener('click', e => {
          e.stopPropagation();
          if (ev.isBirthday || ev.isHoliday) this.openEventModal(birthdayHolidayStub(ev, ds), ds);
          else this.openEventDetailModal(ev, ds);
        });
        list.appendChild(row);
      });
      dayNotes.forEach(note => list.appendChild(this.makeDateNoteRow(note, ds)));
      list.addEventListener('click', () => this.openEventModal(null, ds));
      section.appendChild(list);
      gridEl.appendChild(section);
    });

    // Same sticker book/library as the planner view -- just backed by this
    // week's own storage bucket instead of a single day's.
    const weekStart = formatISO(weekDates[0]);
    const weekStickersLayer = document.createElement('div');
    weekStickersLayer.className = 'planner-stickers-layer';
    gridEl.appendChild(weekStickersLayer);
    const getWeekStickers = () => Store.getWeekStickers(userId, weekStart);
    const saveWeekStickers = list => Store.saveWeekStickers(userId, weekStart, list);
    this.renderPlacedStickers(weekStickersLayer, getWeekStickers, saveWeekStickers);

    gridEl.addEventListener('pointerdown', e => {
      if (e.target.closest('.planner-sticker')) return;
      weekStickersLayer.querySelectorAll('.planner-sticker.selected').forEach(s => {
        s.classList.remove('selected');
        s.querySelectorAll('.planner-sticker-handle').forEach(h => h.classList.add('hidden'));
      });
    });

    stickerHeaderEl.querySelector('#week-sticker-btn').addEventListener('click', () =>
      this.toggleStickerBook(stickerHeaderEl, userId, weekStickersLayer, getWeekStickers, saveWeekStickers));
  },

  renderDayView(everyone) {
    const userId = Store.getCurrentUserId();
    let peopleIds, categories, categoryFilter;
    if (everyone) {
      peopleIds = Store.getKnownPeople(userId).map(p => p.id);
      categories = [];
      categoryFilter = null;
    } else {
      const f = Store.getActiveFilter(userId);
      peopleIds = f.peopleIds;
      categories = f.categories;
      categoryFilter = f.categoryFilter;
    }
    this.updateHeaderLabel();
    applyBackgroundForMonth(this.getRelevantMonthIndex());

    const gridEl = document.getElementById('calendar-grid');
    gridEl.className = 'day-view';
    gridEl.innerHTML = '';

    const ds = formatISO(this.currentDate);
    const dayEvents = this.getEventsForDate(ds, peopleIds, categories, categoryFilter);
    const list = document.createElement('div');
    list.className = 'week-day-events day-view-events';
    const dayNotes = this.dateNotesForDate(ds);
    if (!dayEvents.length && !dayNotes.length) {
      const empty = document.createElement('p');
      empty.className = 'muted week-day-empty';
      empty.textContent = 'No events';
      list.appendChild(empty);
    }
    dayEvents.forEach(ev => {
      const color = this.colorForEvent(ev, userId);
      const participantNames = everyone
        ? (ev.participantIds || [ev.ownerId]).map(id => (Store.getPerson(id) || {}).name).filter(Boolean).join(', ')
        : null;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'week-event-row day-event-row';
      row.style.borderLeftColor = color || '';
      row.innerHTML = `
        <div class="week-event-main">
          <span class="week-event-title"${color ? ` style="color:${color};"` : ''}>${escapeHTML(ev.title)}</span>
          ${ev.time ? `<span class="week-event-time">${formatEventTimeRange(ev)}</span>` : ''}
        </div>
        ${participantNames ? `<span class="week-event-participants">${escapeHTML(participantNames)}</span>` : ''}
      `;
      row.addEventListener('click', e => {
        e.stopPropagation();
        if (ev.isBirthday || ev.isHoliday) this.openEventModal(birthdayHolidayStub(ev, ds), ds);
        else this.openEventDetailModal(ev, ds);
      });
      list.appendChild(row);
    });
    dayNotes.forEach(note => list.appendChild(this.makeDateNoteRow(note, ds, 'day-event-row')));
    list.addEventListener('click', () => this.openEventModal(null, ds));
    gridEl.appendChild(list);
  },

  renderPlannerView() {
    const userId = Store.getCurrentUserId();
    this.updateHeaderLabel();
    applyBackgroundForPlanner(this.getRelevantMonthIndex());

    const gridEl = document.getElementById('calendar-grid');
    gridEl.className = 'planner-view';
    gridEl.innerHTML = '';

    const dateStr = formatISO(this.currentDate);
    const layout = Store.getPlannerLayout(userId, dateStr);

    const headerRow = document.createElement('div');
    headerRow.className = 'planner-header-row';
    headerRow.innerHTML = `
      <button type="button" class="planner-header" id="planner-header-btn" aria-label="Jump to date">${this.currentDate.toLocaleDateString('default', { weekday: 'long', month: 'long', day: 'numeric' })}</button>
      <div class="planner-header-actions">
        <button type="button" class="icon-btn" id="planner-add-widget-btn" aria-label="Add widget">${icon('plus')}</button>
        <button type="button" class="icon-btn" id="planner-sticker-btn" aria-label="Sticker book">${icon('image')}</button>
      </div>
    `;
    gridEl.appendChild(headerRow);

    const widgetsEl = document.createElement('div');
    widgetsEl.className = 'planner-widgets';
    gridEl.appendChild(widgetsEl);

    // Two half-width widgets sharing a pairId render together in one row;
    // everything else gets its own row, same as before. An orphaned pairId
    // (partner deleted) just falls back to rendering solo.
    const renderedIds = new Set();
    layout.forEach(w => {
      if (renderedIds.has(w.id)) return;
      if (w.pairId) {
        const partner = layout.find(o => o.id !== w.id && o.pairId === w.pairId);
        if (partner) {
          const rowEl = document.createElement('div');
          rowEl.className = 'planner-widget-pair';
          rowEl.appendChild(this.renderPlannerWidget(w, dateStr, userId));
          rowEl.appendChild(this.renderPlannerWidget(partner, dateStr, userId));
          widgetsEl.appendChild(rowEl);
          renderedIds.add(w.id);
          renderedIds.add(partner.id);
          return;
        }
      }
      widgetsEl.appendChild(this.renderPlannerWidget(w, dateStr, userId));
      renderedIds.add(w.id);
    });

    if (layout.length > 1) {
      this.wirePlannerWidgetsDrag(widgetsEl, dateStr, userId);
    }

    const stickersLayer = document.createElement('div');
    stickersLayer.className = 'planner-stickers-layer';
    gridEl.appendChild(stickersLayer);
    const getStickers = () => Store.getPlannerDay(userId, dateStr).stickers;
    const saveStickers = list => {
      const d = Store.getPlannerDay(userId, dateStr);
      d.stickers = list;
      Store.savePlannerDay(userId, dateStr, d);
    };
    this.renderPlacedStickers(stickersLayer, getStickers, saveStickers);

    // Clicking anywhere that isn't a sticker deselects whichever one is selected
    // (its resize/rotate/delete handles are only shown while selected).
    gridEl.addEventListener('pointerdown', e => {
      if (e.target.closest('.planner-sticker')) return;
      stickersLayer.querySelectorAll('.planner-sticker.selected').forEach(s => {
        s.classList.remove('selected');
        s.querySelectorAll('.planner-sticker-handle').forEach(h => h.classList.add('hidden'));
      });
    });

    const headerActions = headerRow.querySelector('.planner-header-actions');
    headerRow.querySelector('#planner-header-btn').addEventListener('click', () => {
      const beforeStr = formatISO(this.currentDate);
      openDatePicker(beforeStr, null, picked => {
        this.plannerFlipDelta = picked >= beforeStr ? 1 : -1;
        this.currentDate = parseISO(picked);
        this.render();
      }, { single: true });
    });
    headerRow.querySelector('#planner-add-widget-btn').addEventListener('click', () => this.togglePlannerAddMenu(headerActions, dateStr, userId));
    headerRow.querySelector('#planner-sticker-btn').addEventListener('click', () => this.toggleStickerBook(headerActions, userId, stickersLayer, getStickers, saveStickers));

    if (this.plannerFlipDelta) {
      const flipClass = this.plannerFlipDelta > 0 ? 'flip-next' : 'flip-prev';
      this.plannerFlipDelta = null;
      void gridEl.offsetWidth; // force reflow so the animation reliably restarts
      gridEl.classList.add(flipClass);
      gridEl.addEventListener('animationend', () => gridEl.classList.remove(flipClass), { once: true });
    }
  },

  // Dedicated drag for planner widgets (replaces the generic makeSortable
  // there): dragging a widget's grip over the blank half beside another lone
  // half-width widget offers to pair them into one row; dropping anywhere
  // else just reorders, same as before. A widget dragged out of a pair
  // becomes solo again -- pairing only ever happens by explicit drop.
  wirePlannerWidgetsDrag(widgetsEl, dateStr, userId) {
    widgetsEl.addEventListener('pointerdown', e => {
      const handle = e.target.closest('.drag-handle');
      if (!handle || !widgetsEl.contains(handle)) return;
      const dragEl = handle.closest('.planner-widget');
      if (!dragEl || dragEl.parentElement.closest('.planner-widgets') !== widgetsEl) return;
      const dragId = dragEl.dataset.id;

      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);

      const rect = dragEl.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;

      const ghost = dragEl.cloneNode(true);
      ghost.classList.add('planner-widget-drag-ghost');
      ghost.style.width = `${rect.width}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      document.body.appendChild(ghost);
      dragEl.classList.add('dragging-source');

      let pairTargetEl = null;
      let reorderTarget = null; // { row, before }

      function clearHighlights() {
        widgetsEl.querySelectorAll('.pair-drop-target, .reorder-drop-before, .reorder-drop-after').forEach(el =>
          el.classList.remove('pair-drop-target', 'reorder-drop-before', 'reorder-drop-after'));
      }

      function move(ev) {
        ghost.style.left = `${ev.clientX - offsetX}px`;
        ghost.style.top = `${ev.clientY - offsetY}px`;

        clearHighlights();
        pairTargetEl = null;
        reorderTarget = null;

        const draggedIsHalf = dragEl.classList.contains('planner-width-half');
        const containerRect = widgetsEl.getBoundingClientRect();
        const rows = Array.from(widgetsEl.children);

        for (const row of rows) {
          if (row === dragEl) continue;
          const rrect = row.getBoundingClientRect();
          if (ev.clientY < rrect.top || ev.clientY > rrect.bottom) continue;

          const isSoloHalf = row.classList.contains('planner-widget') && row.classList.contains('planner-width-half');
          if (draggedIsHalf && isSoloHalf && ev.clientX > rrect.right && ev.clientX <= containerRect.right) {
            pairTargetEl = row;
            row.classList.add('pair-drop-target');
          } else {
            reorderTarget = { row, before: ev.clientY < rrect.top + rrect.height / 2 };
            row.classList.add(reorderTarget.before ? 'reorder-drop-before' : 'reorder-drop-after');
          }
          break;
        }
      }

      function up() {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        ghost.remove();
        dragEl.classList.remove('dragging-source');
        clearHighlights();

        const layout = Store.getPlannerLayout(userId, dateStr);
        const dragged = layout.find(w => w.id === dragId);
        if (!dragged) return;

        // Picking a widget up always releases it from whatever pair it was
        // in -- if it's dropped straight back into a pairing zone it'll get
        // a fresh pairId below, but the old partner becomes solo either way.
        if (dragged.pairId) {
          const oldPartner = layout.find(w => w.id !== dragged.id && w.pairId === dragged.pairId);
          if (oldPartner) oldPartner.pairId = null;
          dragged.pairId = null;
        }

        const originalIndex = layout.findIndex(w => w.id === dragged.id);
        const withoutDragged = layout.filter(w => w.id !== dragged.id);

        if (pairTargetEl) {
          const targetId = pairTargetEl.dataset.id;
          const targetIdx = withoutDragged.findIndex(w => w.id === targetId);
          if (targetIdx === -1) { withoutDragged.splice(originalIndex, 0, dragged); }
          else {
            const newPairId = uid();
            withoutDragged[targetIdx].pairId = newPairId;
            dragged.pairId = newPairId;
            withoutDragged.splice(targetIdx + 1, 0, dragged);
          }
        } else if (reorderTarget) {
          const row = reorderTarget.row;
          const targetIds = row.classList.contains('planner-widget-pair')
            ? Array.from(row.querySelectorAll('.planner-widget')).map(el => el.dataset.id)
            : [row.dataset.id];
          const anchorId = reorderTarget.before ? targetIds[0] : targetIds[targetIds.length - 1];
          const anchorIdx = withoutDragged.findIndex(w => w.id === anchorId);
          const insertAt = anchorIdx === -1 ? withoutDragged.length : (reorderTarget.before ? anchorIdx : anchorIdx + 1);
          withoutDragged.splice(insertAt, 0, dragged);
        } else {
          withoutDragged.splice(Math.min(originalIndex, withoutDragged.length), 0, dragged);
        }

        Store.savePlannerLayout(userId, dateStr, withoutDragged);
        Calendar.render();
      }

      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
  },

  // getStickers/saveStickers let planner (per-day) and week view (per-week)
  // share this exact placement/drag/resize/rotate logic against their own storage.
  renderPlacedStickers(layer, getStickers, saveStickers) {
    layer.innerHTML = '';
    const stickers = getStickers() || [];

    function deselectAll() {
      layer.querySelectorAll('.planner-sticker.selected').forEach(s => {
        s.classList.remove('selected');
        s.querySelectorAll('.planner-sticker-handle').forEach(h => h.classList.add('hidden'));
      });
    }

    stickers.forEach(st => {
      const el = document.createElement('div');
      el.className = 'planner-sticker' + (st.type === 'image' ? ' planner-sticker-image' : '');
      el.dataset.id = st.id;
      el.style.left = `${st.x}%`;
      el.style.top = `${st.y}%`;
      el.style.transform = `translate(-50%, -50%) rotate(${st.rotation || 0}deg)`;
      if (st.type === 'image') {
        const img = document.createElement('img');
        img.src = st.value;
        img.alt = '';
        img.draggable = false;
        img.style.width = `${st.size || 70}px`;
        el.appendChild(img);
      } else {
        el.style.fontSize = `${st.size || 40}px`;
        el.textContent = st.value;
      }

      const resizeHandle = document.createElement('div');
      resizeHandle.className = 'planner-sticker-handle planner-sticker-resize hidden';
      resizeHandle.innerHTML = icon('resize-corner');
      el.appendChild(resizeHandle);

      const rotateHandle = document.createElement('div');
      rotateHandle.className = 'planner-sticker-handle planner-sticker-rotate hidden';
      rotateHandle.textContent = '↻';
      el.appendChild(rotateHandle);

      const deleteHandle = document.createElement('button');
      deleteHandle.type = 'button';
      deleteHandle.className = 'planner-sticker-handle planner-sticker-delete hidden';
      deleteHandle.innerHTML = icon('x');
      el.appendChild(deleteHandle);

      el.addEventListener('pointerdown', e => {
        if (e.target.closest('.planner-sticker-handle')) return;
        e.stopPropagation();
        deselectAll();
        el.classList.add('selected');
        el.querySelectorAll('.planner-sticker-handle').forEach(h => h.classList.remove('hidden'));

        const layerRect = layer.getBoundingClientRect();
        const move = ev => {
          const xPct = Math.max(0, Math.min(100, ((ev.clientX - layerRect.left) / layerRect.width) * 100));
          const yPct = Math.max(0, Math.min(100, ((ev.clientY - layerRect.top) / layerRect.height) * 100));
          el.style.left = `${xPct}%`;
          el.style.top = `${yPct}%`;
        };
        const up = () => {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          saveStickers((getStickers() || []).map(s => s.id === st.id
            ? { ...s, x: parseFloat(el.style.left), y: parseFloat(el.style.top) } : s));
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });

      const img = el.querySelector('img');
      resizeHandle.addEventListener('pointerdown', e => {
        e.stopPropagation();
        e.preventDefault();
        const move = ev => {
          const rect = el.getBoundingClientRect();
          const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
          const dist = Math.hypot(ev.clientX - cx, ev.clientY - cy);
          const newSize = Math.max(16, Math.min(220, dist * 1.1));
          if (img) img.style.width = `${newSize}px`;
          else el.style.fontSize = `${newSize}px`;
        };
        const up = () => {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          const finalSize = img ? parseFloat(img.style.width) : parseFloat(el.style.fontSize);
          saveStickers((getStickers() || []).map(s => s.id === st.id ? { ...s, size: finalSize } : s));
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });

      rotateHandle.addEventListener('pointerdown', e => {
        e.stopPropagation();
        e.preventDefault();
        const move = ev => {
          const rect = el.getBoundingClientRect();
          const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
          const angle = Math.atan2(ev.clientY - cy, ev.clientX - cx) * 180 / Math.PI + 90;
          el.style.transform = `translate(-50%, -50%) rotate(${angle}deg)`;
        };
        const up = () => {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          const match = /rotate\(([-\d.]+)deg\)/.exec(el.style.transform);
          const angle = match ? parseFloat(match[1]) : 0;
          saveStickers((getStickers() || []).map(s => s.id === st.id ? { ...s, rotation: angle } : s));
        };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
      });

      deleteHandle.addEventListener('pointerdown', e => e.stopPropagation());
      deleteHandle.addEventListener('click', e => {
        e.stopPropagation();
        saveStickers((getStickers() || []).filter(s => s.id !== st.id));
        el.remove();
      });

      layer.appendChild(el);
    });
  },

  toggleStickerBook(anchorEl, userId, layer, getStickers, saveStickers) {
    const existing = document.getElementById('sticker-book-panel');
    if (existing) { existing.remove(); return; }
    const otherMenu = document.getElementById('planner-add-menu');
    if (otherMenu) otherMenu.remove();

    const panel = document.createElement('div');
    panel.id = 'sticker-book-panel';
    panel.className = 'sticker-book-panel';

    const grid = document.createElement('div');
    grid.className = 'sticker-book-grid';
    panel.appendChild(grid);

    function renderGrid() {
      grid.innerHTML = '';
      Store.getStickerLibrary(userId).forEach(item => {
        const wrap = document.createElement('div');
        wrap.className = 'sticker-chip-wrap';

        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'sticker-chip';
        if (item.type === 'image') chip.innerHTML = `<img src="${item.value}" alt="">`;
        else chip.textContent = item.value;
        chip.addEventListener('click', () => {
          if (chip.dataset.justDragged === '1') { chip.dataset.justDragged = ''; return; }
          saveStickers([...(getStickers() || []), {
            id: uid(), type: item.type, value: item.value,
            x: 40 + Math.random() * 20, y: 40 + Math.random() * 20, size: item.type === 'image' ? 70 : 40, rotation: 0,
          }]);
          Calendar.renderPlacedStickers(layer, getStickers, saveStickers);
        });

        // Drag straight off the book and drop it wherever you want it to
        // land on the page, instead of always landing near the middle.
        // A tap that never moves still falls through to the click handler above.
        chip.addEventListener('pointerdown', e => {
          const startX = e.clientX, startY = e.clientY;
          let dragging = false;
          let ghost = null;

          function onMove(ev) {
            if (!dragging) {
              if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return;
              dragging = true;
              chip.dataset.justDragged = '1';
              ghost = document.createElement('div');
              ghost.className = 'sticker-drag-ghost';
              if (item.type === 'image') ghost.innerHTML = `<img src="${item.value}" alt="">`;
              else ghost.textContent = item.value;
              document.body.appendChild(ghost);
            }
            ev.preventDefault();
            ghost.style.left = `${ev.clientX}px`;
            ghost.style.top = `${ev.clientY}px`;
          }
          function onUp(ev) {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onUp);
            if (!dragging) return;
            ghost.remove();
            const layerRect = layer.getBoundingClientRect();
            const inLayer = ev.clientX >= layerRect.left && ev.clientX <= layerRect.right
              && ev.clientY >= layerRect.top && ev.clientY <= layerRect.bottom;
            if (!inLayer) return;
            saveStickers([...(getStickers() || []), {
              id: uid(), type: item.type, value: item.value,
              x: ((ev.clientX - layerRect.left) / layerRect.width) * 100,
              y: ((ev.clientY - layerRect.top) / layerRect.height) * 100,
              size: item.type === 'image' ? 70 : 40, rotation: 0,
            }]);
            Calendar.renderPlacedStickers(layer, getStickers, saveStickers);
          }
          document.addEventListener('pointermove', onMove);
          document.addEventListener('pointerup', onUp);
        });
        wrap.appendChild(chip);

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'sticker-chip-remove';
        removeBtn.setAttribute('aria-label', 'Remove from sticker book');
        removeBtn.innerHTML = icon('x');
        removeBtn.addEventListener('click', e => {
          e.stopPropagation();
          Store.removeFromStickerLibrary(userId, item.id);
          renderGrid();
        });
        wrap.appendChild(removeBtn);

        grid.appendChild(wrap);
      });
    }
    renderGrid();

    const addRow = document.createElement('div');
    addRow.className = 'sticker-add-row';
    addRow.innerHTML = `<input type="text" id="sticker-custom-input" maxlength="4" placeholder="Add your own emoji"><button type="button" class="btn" id="sticker-custom-add">Add</button>`;
    panel.appendChild(addRow);
    addRow.querySelector('#sticker-custom-add').addEventListener('click', () => {
      const input = addRow.querySelector('#sticker-custom-input');
      const val = input.value.trim();
      if (!val) return;
      Store.addToStickerLibrary(userId, { type: 'emoji', value: val });
      input.value = '';
      renderGrid();
    });
    addRow.querySelector('#sticker-custom-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') addRow.querySelector('#sticker-custom-add').click();
    });

    const uploadRow = document.createElement('div');
    uploadRow.className = 'sticker-upload-row';
    uploadRow.innerHTML = `
      <button type="button" class="attachment-box" id="sticker-upload-btn">${icon('image')}<span class="attachment-box-label placeholder">Upload a sticker photo</span></button>
      <input type="file" id="sticker-upload-input" accept="image/*" capture="environment" class="hidden">
    `;
    panel.appendChild(uploadRow);
    const uploadInput = uploadRow.querySelector('#sticker-upload-input');
    uploadRow.querySelector('#sticker-upload-btn').addEventListener('click', () => uploadInput.click());
    uploadInput.addEventListener('change', e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        Store.addToStickerLibrary(userId, { type: 'image', value: reader.result });
        uploadInput.value = '';
        renderGrid();
      };
      reader.readAsDataURL(file);
    });

    anchorEl.appendChild(panel);

    function closeOnOutsideClick(e) {
      if (anchorEl.contains(e.target)) return;
      panel.remove();
      document.removeEventListener('pointerdown', closeOnOutsideClick);
    }
    document.addEventListener('pointerdown', closeOnOutsideClick);
  },

  // Content adapters let mood/habits/photos/drawing's rendering be shared
  // between Planner (content lives on that specific day, keyed by widget id)
  // and Notes (content lives directly on that note's own document) -- each
  // side just hands the render function a {get, set} pair over its own
  // storage, so the actual widget UI/interaction code never needs to know
  // which one it's talking to.
  plannerContentApi(userId, dateStr, widgetId) {
    return {
      get: () => {
        const d = Store.getPlannerDay(userId, dateStr);
        return d.content ? d.content[widgetId] : undefined;
      },
      set: value => {
        const d = Store.getPlannerDay(userId, dateStr);
        d.content = d.content || {};
        d.content[widgetId] = value;
        Store.savePlannerDay(userId, dateStr, d);
      },
    };
  },
  plannerHabitDefsApi(userId, widgetId) {
    return {
      get: () => Store.getHabitDefs(userId, widgetId),
      set: defs => Store.saveHabitDefs(userId, widgetId, defs),
    };
  },

  renderPlannerWidget(w, dateStr, userId) {
    // Custom widgets can be a named drawing surface too -- they stay just as
    // blank as the built-in one (no title, chrome hidden until tapped), since
    // the whole point of "blank" is that it reads as bare paper either way.
    const isDrawing = w.type === 'drawing' || (w.type === 'custom' && w.kind === 'drawing');
    const isBlank = isDrawing;
    const wrap = document.createElement('div');
    wrap.className = `planner-widget sortable-item planner-width-${w.width || 'full'}${isBlank ? ' planner-widget-blank' : ''}`;
    wrap.dataset.id = w.id;

    const header = document.createElement('div');
    header.className = 'planner-widget-header';
    header.innerHTML = `
      <button type="button" class="drag-handle" aria-label="Reorder">${icon('grip')}</button>
      <span class="planner-widget-title">${isBlank ? '' : escapeHTML(w.type === 'custom' ? w.name : PLANNER_WIDGET_LABELS[w.type])}</span>
      ${w.type === 'habits' ? `<button type="button" class="icon-btn planner-habit-save-btn" title="Save as your default habit list" aria-label="Save as your default habit list">${icon('save')}</button>` : ''}
      ${isDrawing ? `<button type="button" class="icon-btn planner-save-template-btn" title="Save as reusable template" aria-label="Save as reusable template">${icon('save')}</button>` : ''}
      ${isDrawing ? `<button type="button" class="icon-btn planner-eraser-btn" title="Eraser" aria-label="Toggle eraser">${icon('eraser')}</button>` : ''}
      <button type="button" class="icon-btn planner-delete-btn" aria-label="Remove widget">${icon('x')}</button>
    `;
    wrap.appendChild(header);

    if (w.type === 'habits') {
      const habitSaveBtn = header.querySelector('.planner-habit-save-btn');
      habitSaveBtn.addEventListener('click', () => {
        Store.saveHabitTemplate(userId, Store.getHabitDefs(userId, w.id));
        habitSaveBtn.innerHTML = icon('check');
        setTimeout(() => { habitSaveBtn.innerHTML = icon('save'); }, 1200);
      });
    }

    const body = document.createElement('div');
    body.className = 'planner-widget-body' + (w.type === 'moodboard' ? ' planner-moodboard-body' : '');
    if (w.height) { body.style.height = `${w.height}px`; body.style.overflowY = 'auto'; }
    wrap.appendChild(body);

    if (w.type === 'events') this.renderPlannerEventsWidget(body, dateStr, userId);
    else if (w.type === 'mood') this.renderMoodWidget(body, this.plannerContentApi(userId, dateStr, w.id));
    else if (w.type === 'habits') this.renderHabitsWidget(body, this.plannerHabitDefsApi(userId, w.id), this.plannerContentApi(userId, dateStr, w.id));
    else if (w.type === 'photos') this.renderPhotosWidget(body, this.plannerContentApi(userId, dateStr, w.id));
    else if (w.type === 'moodboard') { /* intentionally blank canvas */ }
    else if (isDrawing) this.renderDrawingWidget(body, this.plannerContentApi(userId, dateStr, w.id), userId, header.querySelector('.planner-eraser-btn'), header.querySelector('.planner-save-template-btn'));
    else if (PLANNER_TEXT_TYPES.includes(w.type) || (w.type === 'custom' && w.kind === 'notes')) {
      this.renderPlannerNotesWidget(body, dateStr, userId, w.id, PLANNER_TEXT_PLACEHOLDERS[w.type] || 'Write something...');
    } else this.renderPlannerChecklistWidget(body, dateStr, userId, w.id);

    header.querySelector('.planner-delete-btn').addEventListener('click', () => {
      // If this widget was paired, its partner goes back to being solo instead
      // of being left pointing at a pairId nobody else has.
      const layout = Store.getPlannerLayout(userId, dateStr)
        .filter(x => x.id !== w.id)
        .map(x => (w.pairId && x.pairId === w.pairId) ? { ...x, pairId: null } : x);
      Store.savePlannerLayout(userId, dateStr, layout);
      Calendar.render();
    });

    // Blank (drawing) widgets keep their header invisible until tapped, so the
    // canvas reads as a bare page. A tap anywhere outside the handle/delete
    // button toggles it back off (hover reveals it for free on desktop).
    if (isBlank) {
      wrap.addEventListener('click', e => {
        if (e.target.closest('.drag-handle') || e.target.closest('.planner-delete-btn')) return;
        const canvasEl = e.target.closest('.planner-drawing-canvas');
        if (canvasEl && canvasEl.dataset.drew === '1') { canvasEl.dataset.drew = ''; return; }
        wrap.classList.toggle('controls-visible');
      });
    }

    // Bottom-right drag handle: vertical drag resizes height live, horizontal
    // drag flips half/full width (decided once, on release, since width only
    // has two valid states in this flex-wrap layout).
    const resizeHandle = document.createElement('button');
    resizeHandle.type = 'button';
    resizeHandle.className = 'planner-widget-resize-handle';
    resizeHandle.setAttribute('aria-label', 'Resize widget');
    resizeHandle.innerHTML = icon('resize-grip');
    wrap.appendChild(resizeHandle);

    resizeHandle.addEventListener('pointerdown', e => {
      e.stopPropagation();
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY;
      const startHeight = body.getBoundingClientRect().height;
      let previewWidth = w.width || 'full';

      const move = ev => {
        const dy = ev.clientY - startY;
        const dx = ev.clientX - startX;
        const newHeight = Math.max(60, startHeight + dy);
        body.style.height = `${newHeight}px`;
        body.style.overflowY = 'auto';

        // Live preview: whichever side of the threshold the drag currently
        // sits on wins, regardless of which width it started at — so you can
        // feel it snap both wider and narrower without needing a specific
        // starting state.
        let next = previewWidth;
        if (dx > 24) next = 'full';
        else if (dx < -24) next = 'half';
        if (next !== previewWidth) {
          previewWidth = next;
          wrap.className = `planner-widget sortable-item planner-width-${previewWidth}${isBlank ? ' planner-widget-blank' : ''}`;
        }
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        const finalHeight = parseFloat(body.style.height);
        // A full-width widget can't share a row, so flipping to full releases
        // its old partner back to solo too -- that changes a sibling's DOM,
        // which needs a real re-render rather than just this widget's class swap.
        const unpairing = !!w.pairId && previewWidth === 'full';
        let layout = Store.getPlannerLayout(userId, dateStr).map(x => x.id === w.id
          ? { ...x, width: previewWidth, height: finalHeight, pairId: unpairing ? null : x.pairId } : x);
        if (unpairing) layout = layout.map(x => x.pairId === w.pairId ? { ...x, pairId: null } : x);
        Store.savePlannerLayout(userId, dateStr, layout);
        w.width = previewWidth;
        w.height = finalHeight;
        if (unpairing) Calendar.render();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });

    return wrap;
  },

  renderPlannerEventsWidget(body, dateStr, userId) {
    const { peopleIds, categories, categoryFilter } = Store.getActiveFilter(userId);
    const events = this.getEventsForDate(dateStr, peopleIds, categories, categoryFilter);
    const notes = this.dateNotesForDate(dateStr);
    if (!events.length && !notes.length) {
      body.innerHTML = '<p class="muted planner-empty">No events today.</p>';
      return;
    }
    events.forEach(ev => {
      const color = this.colorForEvent(ev, userId);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'week-event-row';
      row.style.borderLeftColor = color || '';
      row.innerHTML = `
        <div class="week-event-main">
          <span class="week-event-title"${color ? ` style="color:${color};"` : ''}>${escapeHTML(ev.title)}</span>
          ${ev.time ? `<span class="week-event-time">${formatEventTimeRange(ev)}</span>` : ''}
        </div>
      `;
      row.addEventListener('click', () => {
        if (ev.isBirthday || ev.isHoliday) this.openEventModal(birthdayHolidayStub(ev, dateStr), dateStr);
        else this.openEventDetailModal(ev, dateStr);
      });
      body.appendChild(row);
    });
    notes.forEach(note => body.appendChild(this.makeDateNoteRow(note, dateStr)));
  },

  renderPlannerNotesWidget(body, dateStr, userId, widgetId, placeholder) {
    const dayData = Store.getPlannerDay(userId, dateStr);
    const textarea = document.createElement('textarea');
    textarea.className = 'planner-notes-textarea';
    textarea.placeholder = placeholder || 'Write something...';
    textarea.value = (dayData.content && dayData.content[widgetId]) || '';
    textarea.addEventListener('change', () => {
      const d = Store.getPlannerDay(userId, dateStr);
      d.content = d.content || {};
      d.content[widgetId] = textarea.value;
      Store.savePlannerDay(userId, dateStr, d);
    });
    body.appendChild(textarea);
  },

  renderPlannerChecklistWidget(body, dateStr, userId, widgetId) {
    const list = document.createElement('div');
    list.className = 'planner-checklist';
    body.appendChild(list);

    function refresh() {
      const dayData = Store.getPlannerDay(userId, dateStr);
      const items = (dayData.content && dayData.content[widgetId]) || [];
      list.innerHTML = '';
      items.forEach(item => {
        const row = document.createElement('div');
        row.className = 'planner-checklist-row';
        row.innerHTML = `
          <input type="checkbox" ${item.checked ? 'checked' : ''}>
          <input type="text" class="planner-checklist-text-input${item.checked ? ' checked' : ''}" value="${escapeAttr(item.text)}">
        `;
        row.querySelector('input[type="checkbox"]').addEventListener('change', e => {
          const d = Store.getPlannerDay(userId, dateStr);
          d.content = d.content || {};
          d.content[widgetId] = (d.content[widgetId] || []).map(it => it.id === item.id ? { ...it, checked: e.target.checked } : it);
          Store.savePlannerDay(userId, dateStr, d);
          refresh();
        });
        const textInput = row.querySelector('.planner-checklist-text-input');
        function commitEdit() {
          const text = textInput.value.trim();
          const d = Store.getPlannerDay(userId, dateStr);
          d.content = d.content || {};
          d.content[widgetId] = text
            ? (d.content[widgetId] || []).map(it => it.id === item.id ? { ...it, text } : it)
            : (d.content[widgetId] || []).filter(it => it.id !== item.id);
          Store.savePlannerDay(userId, dateStr, d);
          refresh();
        }
        textInput.addEventListener('blur', commitEdit);
        textInput.addEventListener('keydown', e => { if (e.key === 'Enter') textInput.blur(); });
        list.appendChild(row);
      });
    }
    refresh();

    const addRow = document.createElement('div');
    addRow.className = 'planner-checklist-row planner-add-item-row';
    addRow.innerHTML = `
      <input type="checkbox" disabled>
      <input type="text" class="planner-add-item-input" placeholder="Add item">
    `;
    body.appendChild(addRow);
    const input = addRow.querySelector('.planner-add-item-input');
    function commit() {
      const text = input.value.trim();
      if (!text) return;
      const d = Store.getPlannerDay(userId, dateStr);
      d.content = d.content || {};
      d.content[widgetId] = [...(d.content[widgetId] || []), { id: uid(), text, checked: false }];
      Store.savePlannerDay(userId, dateStr, d);
      input.value = '';
      refresh();
      input.focus();
    }
    input.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); });
  },

  renderMoodWidget(body, contentApi) {
    const row = document.createElement('div');
    row.className = 'planner-mood-row';
    body.appendChild(row);

    function refresh() {
      const current = contentApi.get();
      row.innerHTML = '';
      PLANNER_MOOD_OPTIONS.forEach(moodKey => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'planner-mood-btn' + (current === moodKey ? ' selected' : '');
        btn.setAttribute('aria-label', moodKey.replace('mood-', '').replace('-', ' '));
        btn.innerHTML = icon(moodKey);
        btn.addEventListener('click', () => {
          contentApi.set(contentApi.get() === moodKey ? null : moodKey);
          refresh();
        });
        row.appendChild(btn);
      });
    }
    refresh();
  },

  renderHabitsWidget(body, defsApi, checksApi) {
    const list = document.createElement('div');
    list.className = 'planner-checklist';
    body.appendChild(list);

    function refresh() {
      const habits = defsApi.get();
      const checked = checksApi.get() || {};
      list.innerHTML = '';
      habits.forEach(habit => {
        const row = document.createElement('div');
        row.className = 'planner-checklist-row';
        row.innerHTML = `
          <input type="checkbox" ${checked[habit.id] ? 'checked' : ''}>
          <input type="text" class="planner-checklist-text-input${checked[habit.id] ? ' checked' : ''}" value="${escapeAttr(habit.text)}">
        `;
        row.querySelector('input[type="checkbox"]').addEventListener('change', e => {
          checksApi.set({ ...(checksApi.get() || {}), [habit.id]: e.target.checked });
          refresh();
        });
        const textInput = row.querySelector('.planner-checklist-text-input');
        function commitEdit() {
          const text = textInput.value.trim();
          if (text) defsApi.set(defsApi.get().map(h => h.id === habit.id ? { ...h, text } : h));
          else defsApi.set(defsApi.get().filter(h => h.id !== habit.id));
          refresh();
        }
        textInput.addEventListener('blur', commitEdit);
        textInput.addEventListener('keydown', e => { if (e.key === 'Enter') textInput.blur(); });
        list.appendChild(row);
      });
    }
    refresh();

    const addRow = document.createElement('div');
    addRow.className = 'planner-checklist-row planner-add-item-row';
    addRow.innerHTML = `
      <input type="checkbox" disabled>
      <input type="text" class="planner-add-item-input" placeholder="Add habit">
    `;
    body.appendChild(addRow);
    const input = addRow.querySelector('.planner-add-item-input');
    function commit() {
      const text = input.value.trim();
      if (!text) return;
      defsApi.set([...defsApi.get(), { id: uid(), text }]);
      input.value = '';
      refresh();
      input.focus();
    }
    input.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); });
  },

  renderPhotosWidget(body, contentApi) {
    const grid = document.createElement('div');
    grid.className = 'planner-photo-grid';
    body.appendChild(grid);

    function refresh() {
      const photos = contentApi.get() || [];
      grid.innerHTML = '';
      photos.forEach(photo => {
        const cell = document.createElement('div');
        cell.className = 'planner-photo-cell';
        cell.innerHTML = `
          <img src="${photo.dataUrl}" alt="">
          <button type="button" class="icon-btn planner-photo-remove" aria-label="Remove photo">${icon('x')}</button>
        `;
        cell.querySelector('.planner-photo-remove').addEventListener('click', () => {
          contentApi.set((contentApi.get() || []).filter(p => p.id !== photo.id));
          refresh();
        });
        grid.appendChild(cell);
      });

      const uploadCell = document.createElement('button');
      uploadCell.type = 'button';
      uploadCell.className = 'planner-photo-upload';
      uploadCell.setAttribute('aria-label', 'Add photo');
      uploadCell.innerHTML = icon('plus');
      uploadCell.addEventListener('click', () => fileInput.click());
      grid.appendChild(uploadCell);
    }

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.className = 'hidden';
    fileInput.addEventListener('change', e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        // Same 1MiB-per-document concern as everywhere else photos get
        // stored (see settings.js's compressImageDataUrl comment) -- matters
        // here even for Planner's own local-only storage now that this same
        // function also backs Notes' Firestore-synced Photo Board widget.
        compressImageDataUrl(reader.result, 1600, 0.75).then(dataUrl => {
          contentApi.set([...(contentApi.get() || []), { id: uid(), dataUrl }]);
          fileInput.value = '';
          refresh();
        }).catch(() => {
          alert("Couldn't process that image -- try a different one.");
        });
      };
      reader.readAsDataURL(file);
    });
    body.appendChild(fileInput);

    refresh();
  },

  // A bare drawing surface, sized for Apple Pencil. Strokes are stored as
  // normalized (0-1) point lists so they replay correctly at any widget size,
  // and only pen/mouse pointers draw — touch is left alone so a finger still
  // scrolls the page (and a finger tap toggles the widget's hidden controls).
  renderDrawingWidget(body, contentApi, userId, eraserBtn, saveTemplateBtn) {
    body.classList.add('planner-drawing-body');
    const canvas = document.createElement('canvas');
    canvas.className = 'planner-drawing-canvas';
    body.appendChild(canvas);
    const ctx = canvas.getContext('2d');

    // Each stroke is {tool: 'pen'|'eraser', points: [{x,y,p}, ...]}. Plain
    // arrays can't carry an extra .tool property through JSON.stringify, so
    // strokes are wrapped in an object instead -- otherwise the eraser tag
    // would silently vanish the moment it's saved and reloaded.
    let strokes = (contentApi.get() || []).map(s =>
      Array.isArray(s) ? { tool: 'pen', points: s } : s);
    let currentStroke = null;
    let lastPoint = null;
    let tool = 'pen'; // 'pen' | 'eraser'

    function inkColor() { return getComputedStyle(canvas).color; }

    // Eraser strokes are replayed with destination-out so they cut through
    // everything drawn before them, in the original chronological order --
    // real pixel erasing, not just deleting whole strokes you brush past.
    function withTool(strokeTool, fn) {
      if (strokeTool === 'eraser') {
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        fn();
        ctx.restore();
      } else {
        fn();
      }
    }

    function redraw() {
      const rect = body.getBoundingClientRect();
      ctx.clearRect(0, 0, rect.width, rect.height);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const color = inkColor();
      strokes.forEach(stroke => drawStroke(stroke, rect, color));
    }

    function drawStroke(stroke, rect, color) {
      const strokeTool = stroke.tool || 'pen';
      const points = stroke.points;
      withTool(strokeTool, () => {
        if (points.length === 1) {
          const p = points[0];
          const radius = strokeTool === 'eraser' ? 14 : Math.max(1, p.p * 2);
          ctx.beginPath();
          ctx.fillStyle = strokeTool === 'eraser' ? '#000' : color;
          ctx.arc(p.x * rect.width, p.y * rect.height, radius, 0, Math.PI * 2);
          ctx.fill();
          return;
        }
        for (let i = 1; i < points.length; i++) {
          drawSegment(points[i - 1], points[i], rect, color, strokeTool);
        }
      });
    }

    function drawSegment(a, b, rect, color, strokeTool) {
      ctx.beginPath();
      ctx.strokeStyle = strokeTool === 'eraser' ? '#000' : color;
      ctx.lineWidth = strokeTool === 'eraser' ? 28 : Math.max(1, ((a.p + b.p) / 2) * 4);
      ctx.moveTo(a.x * rect.width, a.y * rect.height);
      ctx.lineTo(b.x * rect.width, b.y * rect.height);
      ctx.stroke();
    }

    function resizeCanvas() {
      const rect = body.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      redraw();
    }

    new ResizeObserver(resizeCanvas).observe(body);

    function pointFromEvent(e) {
      const rect = body.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / rect.width,
        y: (e.clientY - rect.top) / rect.height,
        p: e.pressure > 0 ? e.pressure : 0.5,
      };
    }

    function persist() {
      contentApi.set(strokes);
    }

    if (eraserBtn) {
      eraserBtn.addEventListener('click', () => {
        tool = tool === 'pen' ? 'eraser' : 'pen';
        eraserBtn.classList.toggle('active', tool === 'eraser');
        canvas.style.cursor = tool === 'eraser' ? 'cell' : 'crosshair';
      });
    }

    if (saveTemplateBtn) {
      saveTemplateBtn.addEventListener('click', () => {
        Calendar.openSaveDrawingTemplateModal(userId, name => {
          const templates = Store.getDrawingTemplates(userId);
          templates.push({ id: uid(), name, strokes: JSON.parse(JSON.stringify(strokes)) });
          Store.saveDrawingTemplates(userId, templates);
          saveTemplateBtn.innerHTML = icon('check');
          setTimeout(() => { saveTemplateBtn.innerHTML = icon('save'); }, 1200);
        });
      });
    }

    canvas.addEventListener('pointerdown', e => {
      if (e.pointerType === 'touch') return; // fingers scroll / reveal controls; pen (or mouse) draws
      e.preventDefault();
      canvas.dataset.drew = '1'; // suppresses the tap-to-reveal click that follows a draw
      canvas.setPointerCapture(e.pointerId);
      const p = pointFromEvent(e);
      currentStroke = { tool, points: [p] };
      lastPoint = p;
    });
    canvas.addEventListener('pointermove', e => {
      if (!currentStroke) return;
      e.preventDefault();
      const rect = body.getBoundingClientRect();
      const p = pointFromEvent(e);
      withTool(currentStroke.tool, () => drawSegment(lastPoint, p, rect, inkColor(), currentStroke.tool));
      currentStroke.points.push(p);
      lastPoint = p;
    });
    function endStroke() {
      if (!currentStroke) return;
      if (currentStroke.points.length === 1) drawStroke(currentStroke, body.getBoundingClientRect(), inkColor());
      strokes = [...strokes, currentStroke];
      currentStroke = null;
      lastPoint = null;
      persist();
    }
    canvas.addEventListener('pointerup', endStroke);
    canvas.addEventListener('pointercancel', endStroke);
  },

  openSaveDrawingTemplateModal(userId, onSave) {
    openModal(`
      <div class="modal-header"><h2>Save as template</h2><button class="modal-close" id="sdt-close">${icon('x')}</button></div>
      <div class="field"><input type="text" id="sdt-name" placeholder="Template name"></div>
      <div class="btn-row"><button class="btn btn-primary" id="sdt-save">Save</button></div>
    `, root => {
      root.querySelector('#sdt-close').addEventListener('click', closeModal);
      const nameInput = root.querySelector('#sdt-name');
      function commit() {
        const name = nameInput.value.trim();
        if (!name) { nameInput.focus(); return; }
        onSave(name);
        closeModal();
      }
      root.querySelector('#sdt-save').addEventListener('click', commit);
      nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') commit(); });
      nameInput.focus();
    });
  },

  togglePlannerAddMenu(anchorEl, dateStr, userId) {
    const existing = document.getElementById('planner-add-menu');
    if (existing) { existing.remove(); return; }
    const otherPanel = document.getElementById('sticker-book-panel');
    if (otherPanel) otherPanel.remove();
    const otherPresets = document.getElementById('planner-presets-panel');
    if (otherPresets) otherPresets.remove();

    const menu = document.createElement('div');
    menu.id = 'planner-add-menu';
    menu.className = 'planner-add-menu';

    const presetsRow = document.createElement('div');
    presetsRow.className = 'menu-item-row';
    const presetsBtn = document.createElement('button');
    presetsBtn.type = 'button';
    presetsBtn.className = 'menu-item';
    presetsBtn.textContent = 'Presets';
    presetsBtn.addEventListener('click', () => {
      menu.remove();
      this.togglePlannerPresetsPanel(anchorEl, dateStr, userId);
    });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'icon-btn';
    saveBtn.title = 'Save current layout as a preset';
    saveBtn.setAttribute('aria-label', 'Save current layout as a preset');
    saveBtn.innerHTML = icon('save');
    saveBtn.querySelector('svg').style.cssText = 'width:14px;height:14px;';
    presetsRow.appendChild(presetsBtn);
    presetsRow.appendChild(saveBtn);
    menu.appendChild(presetsRow);

    const saveRow = document.createElement('div');
    saveRow.className = 'hidden planner-preset-save-row';
    saveRow.innerHTML = `
      <input type="text" placeholder="Preset name" class="planner-preset-name-input">
      <button type="button" class="btn">Save</button>
    `;
    menu.appendChild(saveRow);
    saveBtn.addEventListener('click', () => {
      saveRow.classList.toggle('hidden');
      if (!saveRow.classList.contains('hidden')) saveRow.querySelector('input').focus();
    });
    function commitSavePreset() {
      const nameInput = saveRow.querySelector('input');
      const name = nameInput.value.trim();
      if (!name) return;
      Store.addPlannerPreset(userId, name, Store.getPlannerLayout(userId, dateStr));
      nameInput.value = '';
      saveRow.classList.add('hidden');
    }
    saveRow.querySelector('.btn').addEventListener('click', commitSavePreset);
    saveRow.querySelector('input').addEventListener('keydown', e => { if (e.key === 'Enter') commitSavePreset(); });

    const div = document.createElement('div');
    div.className = 'menu-divider';
    menu.appendChild(div);

    const catalogList = document.createElement('div');
    catalogList.className = 'planner-catalog-list';
    menu.appendChild(catalogList);

    function renderCatalogList() {
      catalogList.innerHTML = '';
      Store.getPlannerWidgetCatalog(userId).forEach(type => {
        if (!PLANNER_WIDGET_LABELS[type]) return;
        const row = document.createElement('div');
        row.className = 'menu-item-row planner-catalog-row sortable-item';
        row.dataset.id = type;
        row.innerHTML = `
          <button type="button" class="drag-handle" aria-label="Reorder">${icon('grip')}</button>
          <button type="button" class="menu-item">${PLANNER_WIDGET_LABELS[type]}</button>
          <button type="button" class="icon-btn" aria-label="Remove ${PLANNER_WIDGET_LABELS[type]} from menu">${icon('x')}</button>
        `;
        row.querySelector('.menu-item').addEventListener('click', () => {
          const newId = uid();
          const layout = Store.getPlannerLayout(userId, dateStr);
          layout.push({ id: newId, type, width: 'full' });
          Store.savePlannerLayout(userId, dateStr, layout);
          if (type === 'habits') {
            const template = Store.getHabitTemplate(userId).map(h => ({ id: uid(), text: h.text }));
            Store.saveHabitDefs(userId, newId, template);
          }
          Calendar.render();
        });
        row.querySelector('.icon-btn').addEventListener('click', e => {
          e.stopPropagation();
          Store.savePlannerWidgetCatalog(userId, Store.getPlannerWidgetCatalog(userId).filter(t => t !== type));
          renderCatalogList();
        });
        catalogList.appendChild(row);
      });
    }
    renderCatalogList();

    makeSortable(catalogList, orderedKeys => {
      Store.savePlannerWidgetCatalog(userId, orderedKeys);
    });

    // Drawing templates you've saved from a drawing widget's "save as
    // template" button -- pick one here to start a new drawing widget
    // pre-seeded with those same strokes instead of a blank canvas.
    const drawingTemplates = Store.getDrawingTemplates(userId);
    if (drawingTemplates.length) {
      const divT = document.createElement('div');
      divT.className = 'menu-divider';
      menu.appendChild(divT);

      const templatesLabel = document.createElement('div');
      templatesLabel.className = 'menu-section-label';
      templatesLabel.textContent = 'Drawing templates';
      menu.appendChild(templatesLabel);

      drawingTemplates.forEach(tpl => {
        const row = document.createElement('div');
        row.className = 'menu-item-row';
        row.innerHTML = `
          <button type="button" class="menu-item">${escapeHTML(tpl.name)}</button>
          <button type="button" class="icon-btn" aria-label="Delete ${escapeHTML(tpl.name)} template">${icon('x')}</button>
        `;
        row.querySelector('.menu-item').addEventListener('click', () => {
          const layout = Store.getPlannerLayout(userId, dateStr);
          const newId = uid();
          layout.push({ id: newId, type: 'drawing', width: 'full' });
          Store.savePlannerLayout(userId, dateStr, layout);
          const d = Store.getPlannerDay(userId, dateStr);
          d.content = d.content || {};
          d.content[newId] = JSON.parse(JSON.stringify(tpl.strokes));
          Store.savePlannerDay(userId, dateStr, d);
          Calendar.render();
        });
        row.querySelector('.icon-btn').addEventListener('click', e => {
          e.stopPropagation();
          Store.saveDrawingTemplates(userId, Store.getDrawingTemplates(userId).filter(t => t.id !== tpl.id));
          row.remove();
        });
        menu.appendChild(row);
      });
    }

    const div2 = document.createElement('div');
    div2.className = 'menu-divider';
    menu.appendChild(div2);

    const customBtn = document.createElement('button');
    customBtn.type = 'button';
    customBtn.className = 'menu-item';
    customBtn.textContent = '+ Custom Widget...';
    menu.appendChild(customBtn);

    const customForm = document.createElement('div');
    customForm.className = 'hidden planner-custom-widget-form';
    customForm.innerHTML = `
      <input type="text" placeholder="Widget name" class="planner-preset-name-input">
      <div class="planner-custom-kind-row">
        <button type="button" class="btn" data-kind="checklist">Checklist</button>
        <button type="button" class="btn" data-kind="notes">Notes</button>
        <button type="button" class="btn" data-kind="drawing">Drawing</button>
      </div>
    `;
    menu.appendChild(customForm);
    customBtn.addEventListener('click', () => {
      customForm.classList.toggle('hidden');
      if (!customForm.classList.contains('hidden')) customForm.querySelector('input').focus();
    });
    customForm.querySelectorAll('[data-kind]').forEach(kindBtn => {
      kindBtn.addEventListener('click', () => {
        const nameInput = customForm.querySelector('input');
        const name = nameInput.value.trim();
        if (!name) { nameInput.focus(); return; }
        const layout = Store.getPlannerLayout(userId, dateStr);
        layout.push({ id: uid(), type: 'custom', name, kind: kindBtn.dataset.kind, width: 'full' });
        Store.savePlannerLayout(userId, dateStr, layout);
        Calendar.render();
      });
    });

    anchorEl.appendChild(menu);

    function closeOnOutsideClick(e) {
      if (anchorEl.contains(e.target)) return;
      menu.remove();
      document.removeEventListener('pointerdown', closeOnOutsideClick);
    }
    document.addEventListener('pointerdown', closeOnOutsideClick);
  },

  togglePlannerPresetsPanel(anchorEl, dateStr, userId) {
    const existing = document.getElementById('planner-presets-panel');
    if (existing) { existing.remove(); return; }
    const otherMenu = document.getElementById('planner-add-menu');
    if (otherMenu) otherMenu.remove();
    const otherSticker = document.getElementById('sticker-book-panel');
    if (otherSticker) otherSticker.remove();

    const panel = document.createElement('div');
    panel.id = 'planner-presets-panel';
    panel.className = 'planner-add-menu';

    function renderList() {
      panel.innerHTML = '';
      const presets = Store.getPlannerPresets(userId);
      if (!presets.length) {
        panel.innerHTML = '<p class="muted" style="padding:6px 10px;">No saved presets yet.</p>';
        return;
      }
      presets.forEach(preset => {
        const row = document.createElement('div');
        row.className = 'menu-item-row';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'menu-item';
        btn.textContent = preset.name;
        btn.addEventListener('click', () => {
          const newLayout = preset.layout.map(w => ({ ...w, id: uid() }));
          Store.savePlannerLayout(userId, dateStr, newLayout);
          const template = Store.getHabitTemplate(userId);
          newLayout.filter(w => w.type === 'habits').forEach(w => {
            Store.saveHabitDefs(userId, w.id, template.map(h => ({ id: uid(), text: h.text })));
          });
          panel.remove();
          Calendar.render();
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'icon-btn';
        delBtn.setAttribute('aria-label', `Delete preset ${preset.name}`);
        delBtn.innerHTML = icon('x');
        delBtn.querySelector('svg').style.cssText = 'width:14px;height:14px;';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          Store.deletePlannerPreset(userId, preset.id);
          renderList();
        });

        row.appendChild(btn);
        row.appendChild(delBtn);
        panel.appendChild(row);
      });
    }
    renderList();

    anchorEl.appendChild(panel);

    function closeOnOutsideClick(e) {
      if (anchorEl.contains(e.target)) return;
      panel.remove();
      document.removeEventListener('pointerdown', closeOnOutsideClick);
    }
    document.addEventListener('pointerdown', closeOnOutsideClick);
  },

  renderMonthView() {
    const userId = Store.getCurrentUserId();
    const { peopleIds, categories, categoryFilter } = Store.getActiveFilter(userId);

    const year = this.currentMonth.getFullYear();
    const month = this.currentMonth.getMonth();
    document.getElementById('month-label').textContent =
      this.currentMonth.toLocaleString('default', { month: 'long', year: 'numeric' });
    applyBackgroundForMonth(month);

    const gridDates = getGridDates(year, month);
    const gridStart = formatISO(gridDates[0]);
    const gridEnd = formatISO(gridDates[gridDates.length - 1]);

    const dateMap = {};
    const multiDayEvents = [];
    Store.getEvents().forEach(event => {
      if (!isEventVisible(event, userId, peopleIds)) return;
      if (categories && categories.length && !categories.includes(event.category)) return;
      if (categoryFilter && event.category !== categoryFilter) return;
      if (event.type === 'single' && event.endDate && event.endDate > event.date) {
        multiDayEvents.push(event);
        return;
      }
      expandOccurrences(event, gridStart, gridEnd).forEach(ds => {
        (dateMap[ds] = dateMap[ds] || []).push(event);
      });
    });
    // Multi-day date notes run across their days as one line, like
    // multi-day events, but sit UNDER each week's events rather than on top
    // (see the note-bar pass at the end). Single-day notes are plain chips.
    const multiDayNotes = !Store.getShowDateNotes(userId) ? [] : Store.getDateNotes()
      .filter(n => n.endDate && n.endDate > n.date && n.date <= gridEnd && n.endDate >= gridStart)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    gridDates.forEach(d => {
      const ds = formatISO(d);
      this.getBirthdayOccurrences(ds, peopleIds).forEach(b => {
        (dateMap[ds] = dateMap[ds] || []).push(b);
      });
      this.getHolidayOccurrences(ds, userId).forEach(h => {
        (dateMap[ds] = dateMap[ds] || []).push(h);
      });
    });

    const todayStr = formatISO(new Date());
    const gridEl = document.getElementById('calendar-grid');
    gridEl.className = 'calendar-grid';
    gridEl.innerHTML = '';
    // Locks this element to whatever height it naturally gets from the rest
    // of the page's layout (topbar, weekday row, bottom tabs) -- must
    // happen now, while genuinely empty, since a flex item's own height
    // isn't actually capped by flex:1 once its content needs more room
    // (see the min-height:0 comment on .calendar-grid in styles.css).
    gridEl.style.height = '';
    const lockedGridHeight = gridEl.getBoundingClientRect().height;
    gridEl.style.height = lockedGridHeight + 'px';
    // Locking the grid's own height isn't enough by itself -- a CSS grid
    // row still grows to fit its tallest cell's content even under
    // grid-auto-rows:minmax(0,1fr) and overflow:hidden (confirmed the hard
    // way: a single busy day pulled its *entire week's row* taller,
    // pushing the whole grid past its locked height rather than clipping).
    // Giving every cell its OWN explicit height directly -- rather than
    // leaving row sizing to the grid's fr-distribution -- is what actually
    // prevents that, and is also what makes cell.clientHeight in the
    // fitting pass below trustworthy: without this, that read would
    // reflect a row that already inflated to fit the very overflow it's
    // trying to detect.
    const numRows = gridDates.length / 7;
    const rowHeight = lockedGridHeight / numRows;

    const BAR_SLOT = 16;
    // Multi-day bars, packed into rows per week: a bar takes the first row
    // that's free on every day it crosses, so bars that don't overlap
    // (e.g. Mon-Thu and Fri-Sat) share a row. Each day then reserves room
    // for the rows its own bars actually reach -- reserving by count but
    // placing by list position is what used to drop a bar onto that day's
    // events.
    const barLanesByWeek = [];
    const barCoverageByDate = {};
    for (let w = 0; w < gridDates.length; w += 7) {
      const weekStart = formatISO(gridDates[w]);
      const weekEnd = formatISO(gridDates[w + 6]);
      const weekDs = gridDates.slice(w, w + 7).map(formatISO);
      const used = weekDs.map(() => []);
      const placed = multiDayEvents
        .filter(ev => ev.date <= weekEnd && ev.endDate >= weekStart)
        .map(ev => {
          const segStart = ev.date > weekStart ? ev.date : weekStart;
          const segEnd = ev.endDate < weekEnd ? ev.endDate : weekEnd;
          return { ev, segStart, segEnd, colStart: weekDs.indexOf(segStart), colEnd: weekDs.indexOf(segEnd) };
        })
        .filter(p => p.colStart !== -1 && p.colEnd !== -1)
        .sort((a, b) => a.colStart - b.colStart || (b.colEnd - b.colStart) - (a.colEnd - a.colStart));
      placed.forEach(p => {
        let lane = 0;
        while (used.slice(p.colStart, p.colEnd + 1).some(lanes => lanes.includes(lane))) lane++;
        p.lane = lane;
        for (let c = p.colStart; c <= p.colEnd; c++) used[c].push(lane);
      });
      barLanesByWeek[w / 7] = placed;
      weekDs.forEach((ds, c) => { barCoverageByDate[ds] = used[c].length ? Math.max(...used[c]) + 1 : 0; });
    }
    // Room reserved at the bottom of each cell a multi-day note crosses --
    // one slot per note touching that week, so every note in the week can
    // share one baseline without running off the bottom of the row.
    const noteReserveByDate = {};
    for (let w = 0; w < gridDates.length; w += 7) {
      const weekStart = formatISO(gridDates[w]);
      const weekEnd = formatISO(gridDates[w + 6]);
      const weekNotes = multiDayNotes.filter(n => n.date <= weekEnd && n.endDate >= weekStart);
      gridDates.slice(w, w + 7).forEach(d => {
        const ds = formatISO(d);
        noteReserveByDate[ds] = weekNotes.some(n => n.date <= ds && n.endDate >= ds) ? weekNotes.length : 0;
      });
    }

    const dayCellEls = [];
    gridDates.forEach(d => {
      const ds = formatISO(d);
      const cell = document.createElement('div');
      cell.className = 'day-cell' + (d.getMonth() !== month ? ' outside' : '') + (ds === todayStr ? ' today' : '');
      cell.style.height = rowHeight + 'px';

      const num = document.createElement('div');
      num.className = 'day-num';
      num.textContent = d.getDate();
      cell.appendChild(num);

      if (barCoverageByDate[ds] > 0) {
        const spacer = document.createElement('div');
        spacer.className = 'day-cell-barspacer';
        spacer.style.height = (barCoverageByDate[ds] * BAR_SLOT) + 'px';
        cell.appendChild(spacer);
      }

      // Every chip is added here, unsliced -- how many actually FIT depends
      // on this cell's real rendered height, which isn't known until the
      // whole grid has been laid out (a 5-week vs 6-week month, or a
      // different screen size, gives every cell a different share of the
      // available space; see grid-auto-rows:1fr in styles.css). The
      // fitDayCellChips pass below trims each cell down to what its own
      // geometry actually allows, once that's measurable.
      const dayEvents = (dateMap[ds] || []).slice().sort(compareEventOrder(ds));
      dayEvents.forEach(ev => {
        const chip = document.createElement('div');
        chip.className = 'event-chip';
        chip.textContent = ev.title;
        this.applyMonthColorStyle(chip, this.colorForEvent(ev, userId), userId);
        chip.addEventListener('click', e => {
          e.stopPropagation();
          if (ev.isBirthday || ev.isHoliday) this.openEventModal(birthdayHolidayStub(ev, ds), ds);
          else this.openEventDetailModal(ev, ds);
        });
        cell.appendChild(chip);
      });
      const dayNotes = this.dateNotesForDate(ds).filter(n => !n.endDate || n.endDate === n.date);
      dayNotes.forEach(note => {
        const chip = document.createElement('div');
        chip.className = 'event-chip date-note-chip';
        chip.textContent = note.text;
        chip.addEventListener('click', e => {
          e.stopPropagation();
          this.openDateNoteModal(note, ds);
        });
        cell.appendChild(chip);
      });
      if (noteReserveByDate[ds] > 0) {
        const noteSpacer = document.createElement('div');
        noteSpacer.className = 'day-cell-notespacer';
        noteSpacer.style.height = (noteReserveByDate[ds] * BAR_SLOT) + 'px';
        noteSpacer.style.flexShrink = '0';
        cell.appendChild(noteSpacer);
      }

      const hasAnyEvents = dayEvents.length > 0 || dayNotes.length > 0
        || multiDayEvents.some(ev => ev.date <= ds && ev.endDate >= ds)
        || multiDayNotes.some(n => n.date <= ds && n.endDate >= ds);
      cell.addEventListener('click', () => {
        if (hasAnyEvents) this.openDayView(ds);
        else this.openEventModal(null, ds);
      });
      gridEl.appendChild(cell);
      dayCellEls.push(cell);
    });

    // Now that every cell has its real, laid-out height (see the comment
    // above where chips are added), trim each one's chip list down to
    // whatever actually fits, replacing the rest with a "+N more" label --
    // rather than a fixed guess at how many chips a cell can hold.
    dayCellEls.forEach(cell => {
      const chips = Array.from(cell.querySelectorAll('.event-chip'));
      if (!chips.length) return;
      const noteSpacer = cell.querySelector('.day-cell-notespacer');
      const limit = cell.clientHeight - (noteSpacer ? noteSpacer.offsetHeight : 0);
      let hiddenCount = 0;
      while (hiddenCount < chips.length) {
        const lastVisible = chips[chips.length - 1 - hiddenCount];
        if (lastVisible.offsetTop + lastVisible.offsetHeight <= limit) break;
        hiddenCount++;
      }
      if (hiddenCount === 0) return;
      for (let i = 0; i < hiddenCount; i++) cell.removeChild(chips[chips.length - 1 - i]);
      const more = document.createElement('div');
      more.className = 'event-more';
      more.textContent = `+${hiddenCount} more`;
      cell.insertBefore(more, noteSpacer);
      // The label itself takes up a slot too -- if making room for it just
      // pushed IT past the bottom edge, drop one more chip and grow the count.
      while (more.offsetTop + more.offsetHeight > limit) {
        const remainingChips = cell.querySelectorAll('.event-chip');
        if (!remainingChips.length) break;
        cell.removeChild(remainingChips[remainingChips.length - 1]);
        hiddenCount++;
        more.textContent = `+${hiddenCount} more`;
      }
    });

    // Render multi-day events as bars spanning their day columns, one week-row at a time.
    const gridRect = gridEl.getBoundingClientRect();
    for (let w = 0; w < gridDates.length; w += 7) {
      const weekDates = gridDates.slice(w, w + 7);
      const weekStart = formatISO(weekDates[0]);
      const weekEnd = formatISO(weekDates[6]);
      barLanesByWeek[w / 7].forEach(({ ev, segStart, segEnd, colStart, colEnd, lane: stackIdx }) => {
        const rectStart = dayCellEls[w + colStart].getBoundingClientRect();
        const rectEnd = dayCellEls[w + colEnd].getBoundingClientRect();
        // Measured from the actual day-number's rendered bottom edge (not a
        // fixed guess) so this lines up correctly whether or not that cell
        // is "today" -- the accent-colored today pill has the same box
        // height as a plain day number, but a fixed offset here previously
        // didn't account for the cell's own top padding, so bars always sat
        // a few px too high, just imperceptibly so against a plain number.
        // +2 mirrors the day-cell's own flex gap (1px above and below the
        // bar-reserving spacer), so the last stacked bar and the first real
        // event chip end up the same 1px apart as everything else in the cell.
        const dayNumBottom = dayCellEls[w + colStart].querySelector('.day-num').getBoundingClientRect().bottom;

        const bar = document.createElement('div');
        bar.className = 'multiday-bar';
        bar.textContent = ev.title;
        this.applyMonthColorStyle(bar, this.colorForEvent(ev, userId), userId);
        // Inset by the day-cell's own horizontal padding (2px each side) --
        // otherwise the bar sits flush with the cell's outer edge while
        // everything else in it (day number, chips) is inset by that
        // padding, so the bar visibly pokes out past them on both ends.
        const H_PAD = 2;
        bar.style.left = (rectStart.left - gridRect.left + H_PAD) + 'px';
        bar.style.width = (rectEnd.right - rectStart.left - H_PAD * 2) + 'px';
        bar.style.top = (dayNumBottom - gridRect.top + 2 + stackIdx * BAR_SLOT) + 'px';
        bar.style.borderTopLeftRadius = segStart === ev.date ? '4px' : '0';
        bar.style.borderBottomLeftRadius = segStart === ev.date ? '4px' : '0';
        bar.style.borderTopRightRadius = segEnd === ev.endDate ? '4px' : '0';
        bar.style.borderBottomRightRadius = segEnd === ev.endDate ? '4px' : '0';
        bar.addEventListener('click', e => {
          e.stopPropagation();
          this.openEventDetailModal(ev, ev.date);
        });
        gridEl.appendChild(bar);
      });

      // Multi-day notes for this week: one shared baseline just below the
      // tallest stack of events in any day they cross (the top of that
      // cell's reserved note space), then stacked downward from there.
      const weekNotes = multiDayNotes.filter(n => n.date <= weekEnd && n.endDate >= weekStart);
      if (!weekNotes.length) continue;
      let baseline = 0;
      weekDates.forEach((d, col) => {
        const spacer = dayCellEls[w + col].querySelector('.day-cell-notespacer');
        if (spacer) baseline = Math.max(baseline, spacer.getBoundingClientRect().top);
      });
      weekNotes.forEach((note, stackIdx) => {
        const segStart = note.date > weekStart ? note.date : weekStart;
        const segEnd = note.endDate < weekEnd ? note.endDate : weekEnd;
        const colStart = weekDates.findIndex(d => formatISO(d) === segStart);
        const colEnd = weekDates.findIndex(d => formatISO(d) === segEnd);
        if (colStart === -1 || colEnd === -1) return;
        const rectStart = dayCellEls[w + colStart].getBoundingClientRect();
        const rectEnd = dayCellEls[w + colEnd].getBoundingClientRect();
        const bar = document.createElement('div');
        bar.className = 'multiday-bar date-note-bar';
        // Text, then a thin midline arrow through the rest of the span. The
        // arrowhead only shows on the note's last day -- a segment that
        // continues into next week just runs its line to the edge.
        bar.innerHTML = `<span class="date-note-text">${escapeHTML(note.text)}</span><span class="date-note-arrow${segEnd === note.endDate ? '' : ' continues'}"></span>`;
        const H_PAD = 2;
        bar.style.left = (rectStart.left - gridRect.left + H_PAD) + 'px';
        bar.style.width = (rectEnd.right - rectStart.left - H_PAD * 2) + 'px';
        bar.style.top = (baseline - gridRect.top + stackIdx * BAR_SLOT) + 'px';
        bar.addEventListener('click', e => {
          e.stopPropagation();
          this.openDateNoteModal(note, note.date);
        });
        gridEl.appendChild(bar);
      });
    }
  },

  openDayView(dateStr) {
    const userId = Store.getCurrentUserId();
    const { peopleIds, categories, categoryFilter } = Store.getActiveFilter(userId);

    const dayEvents = this.getEventsForDate(dateStr, peopleIds, categories, categoryFilter);
    const dayNotes = this.dateNotesForDate(dateStr);

    const dateLabel = parseISO(dateStr).toLocaleDateString('default', { weekday: 'long', month: 'long', day: 'numeric' });

    const body = `
      <div class="modal-header"><h2>${dateLabel}</h2><button class="modal-close" id="dv-close">${icon('x')}</button></div>
      <div id="dv-list"></div>
      <div id="dv-notes"></div>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button type="button" class="btn btn-primary" id="dv-add" style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;">${icon('plus')}<span>Add event</span></button>
        <button type="button" class="btn" id="dv-add-note" style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;">${icon('plus')}<span>Add note</span></button>
      </div>
    `;

    openModal(body, root => {
      root.querySelector('#dv-close').addEventListener('click', closeModal);
      const notesEl = root.querySelector('#dv-notes');
      dayNotes.forEach(note => notesEl.appendChild(this.makeDateNoteRow(note, dateStr, 'day-view-note')));
      const listEl = root.querySelector('#dv-list');
      if (!dayEvents.length && !dayNotes.length) {
        listEl.innerHTML = '<p class="muted">No events yet.</p>';
      }
      dayEvents.forEach(ev => {
        const color = this.colorForEvent(ev, userId);
        const row = document.createElement('div');
        row.className = 'day-view-row sortable-item';
        row.dataset.id = ev.id;
        row.style.borderLeftColor = color || '';
        const timeLabel = formatEventTimeRange(ev);
        // Same order as the fields appear in the event editor: location,
        // attachment, notes.
        const badges = [
          ev.location ? icon('pin') : '',
          ev.attachment ? icon('paperclip') : '',
          ev.notes ? icon('notes') : '',
        ].filter(Boolean).join('');
        const participantNames = (ev.participantIds || [ev.ownerId]).map(id => (Store.getPerson(id) || {}).name).filter(Boolean).join(', ');
        row.innerHTML = `
          ${(ev.isBirthday || ev.isHoliday || !Store.canEditEvent(ev)) ? '' : `<button type="button" class="drag-handle" aria-label="Reorder event">${icon('grip')}</button>`}
          <button type="button" class="day-view-row-open">
            <div class="day-view-row-main">
              <span${color ? ` style="color:${color};"` : ''}>${escapeHTML(ev.title)}</span>${badges ? `<span class="day-view-row-badges">${badges}</span>` : ''}${timeLabel ? `<span class="muted" style="margin-left:auto;">${timeLabel}</span>` : ''}
            </div>
            ${participantNames ? `<span class="week-event-participants">${escapeHTML(participantNames)}</span>` : ''}
          </button>
        `;
        row.querySelector('.day-view-row-open').addEventListener('click', () => {
          closeModal();
          if (ev.isBirthday || ev.isHoliday) this.openEventModal(birthdayHolidayStub(ev, dateStr), dateStr);
          else this.openEventDetailModal(ev, dateStr);
        });
        listEl.appendChild(row);
      });
      if (dayEvents.length > 1) {
        // Saved per-occurrence (see Store.setEventOrderForDate) so
        // reordering a recurring/custom event here only ever affects this
        // one day -- its position on every other day it occurs is
        // untouched. Harmlessly no-ops for birthday/holiday rows mixed
        // into this list (they have no real event doc to save an order
        // onto), same as it always has.
        makeSortable(listEl, orderedIds => {
          orderedIds.forEach((id, i) => Store.setEventOrderForDate(id, dateStr, i));
          Calendar.render();
        });
      }
      root.querySelector('#dv-add').addEventListener('click', () => {
        closeModal();
        this.openEventModal(null, dateStr);
      });
      root.querySelector('#dv-add-note').addEventListener('click', () => {
        closeModal();
        this.openDateNoteModal(null, dateStr);
      });
    });
  },

  // Settings entry point: list your own birthdays, with inline add/edit
  // (mirroring openManageCategoriesModal's list+inline-edit pattern) and delete.
  openBirthdaysManager() {
    const userId = Store.getCurrentUserId();
    // Layering (highest wins), same as getBirthdayOccurrences: your own
    // per-birthday color pick, then whatever the owner chose, then your
    // general default -- always resolvable regardless of who owns b.
    const resolvedColor = b => Store.birthdayColorFor(userId, b.id) || b.color || Store.getDefaultBirthdayColor(userId) || HOLIDAY_COLOR;

    const body = `
      <div class="modal-header st-page-header"><button type="button" class="st-back" id="bd-close-back" aria-label="Back">${icon('chevron-left')}<span>Settings</span></button><h2>Birthdays</h2><button class="modal-close" id="bd-close" aria-label="Close">${icon('x')}</button></div>
      <p class="muted">Private to you unless you turn "Shared" on -- that opens it up to everyone across all of your households. The color swatch on every row is always just your own, regardless of who added the birthday.</p>
      <div class="field-row" style="align-items:center; margin-bottom:14px;">
        <input type="color" id="bd-default-color" class="color-box" value="${Store.getDefaultBirthdayColor(userId) || HOLIDAY_COLOR}">
        <span class="muted">Default birthday color</span>
        <button type="button" class="btn" id="bd-icon-btn" style="margin-left:auto; flex:0 0 auto; padding:4px 12px; font-size:20px; line-height:1.2;" aria-label="Choose birthday icon"></button>
      </div>
      <div id="bd-icon-panel" class="hidden" style="margin:-4px 0 14px;">
        <div class="sticker-book-grid" id="bd-icon-grid"></div>
        <div class="sticker-add-row">
          <input type="text" id="bd-icon-custom" maxlength="8" placeholder="Or type any emoji">
          <button type="button" class="btn" id="bd-icon-custom-add">Set</button>
        </div>
      </div>
      <div id="bd-list"></div>
      <div id="bd-form-wrap"></div>
      <button type="button" class="btn" id="bd-add-btn" style="width:100%;margin-top:8px;">+ Add birthday</button>
      <div id="bd-shared-section"></div>
    `;
    openModal(body, root => {
      root.querySelector('#bd-close').addEventListener('click', closeModal);
      root.querySelector('#bd-close-back').addEventListener('click', () => { closeModal(); Settings.openModal(); });
      const listEl = root.querySelector('#bd-list');
      const sharedSectionEl = root.querySelector('#bd-shared-section');
      const formWrap = root.querySelector('#bd-form-wrap');
      const addBtn = root.querySelector('#bd-add-btn');

      root.querySelector('#bd-default-color').addEventListener('input', e => {
        Store.saveDefaultBirthdayColor(userId, e.target.value);
        renderList();
        renderSharedList();
        Calendar.render();
      });

      // Icon picker: a personal emoji shown in front of every birthday on
      // your calendar. '' (the "None" chip) means no icon at all.
      const BIRTHDAY_ICON_PRESETS = ['🎂', '🎈', '⭐', '🎉', '🎁', '🥳', '🎊', '🍰', '🧁', '🎀', '💖', '🌟', '🌸', '👑', '🍾', ''];
      const iconBtn = root.querySelector('#bd-icon-btn');
      const iconPanel = root.querySelector('#bd-icon-panel');
      const iconGrid = root.querySelector('#bd-icon-grid');
      const iconCustom = root.querySelector('#bd-icon-custom');
      function refreshIconBtn() {
        const cur = Store.getBirthdayIcon(userId);
        iconBtn.textContent = cur || '∅';
      }
      function setIcon(val) {
        Store.saveBirthdayIcon(userId, val);
        refreshIconBtn();
        renderIconGrid();
        Calendar.render();
      }
      function renderIconGrid() {
        const cur = Store.getBirthdayIcon(userId);
        iconGrid.innerHTML = '';
        BIRTHDAY_ICON_PRESETS.forEach(em => {
          const wrap = document.createElement('div');
          wrap.className = 'sticker-chip-wrap';
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'sticker-chip';
          chip.textContent = em || 'None';
          if (!em) chip.style.fontSize = '12px';
          if (em === cur) chip.style.borderColor = 'var(--accent)';
          chip.addEventListener('click', () => setIcon(em));
          wrap.appendChild(chip);
          iconGrid.appendChild(wrap);
        });
      }
      refreshIconBtn();
      iconBtn.addEventListener('click', () => {
        iconPanel.classList.toggle('hidden');
        if (!iconPanel.classList.contains('hidden')) renderIconGrid();
      });
      function commitCustomIcon() {
        const val = iconCustom.value.trim();
        if (!val) return;
        iconCustom.value = '';
        setIcon(val);
      }
      root.querySelector('#bd-icon-custom-add').addEventListener('click', commitCustomIcon);
      iconCustom.addEventListener('keydown', e => { if (e.key === 'Enter') commitCustomIcon(); });

      function closeForm() {
        formWrap.innerHTML = '';
        addBtn.classList.remove('hidden');
      }

      function renderForm(existing) {
        addBtn.classList.add('hidden');
        formWrap.innerHTML = `
          <div class="field-row" style="align-items:center; margin-bottom:14px;">
            <input type="color" id="bd-color" value="${(existing && existing.color) || Store.getDefaultBirthdayColor(userId) || HOLIDAY_COLOR}">
            <div class="field" style="margin-bottom:0;"><input type="text" id="bd-name" placeholder="Name" value="${existing ? escapeAttr(existing.name) : ''}"></div>
          </div>
          <div class="field-row">
            <div class="field"><select id="bd-month">${MONTH_OPTIONS}</select></div>
            <div class="field"><select id="bd-day">${DAY_OPTIONS}</select></div>
            <div class="field"><input type="number" id="bd-year" class="bd-year-input" placeholder="Year (optional)"></div>
          </div>
          <div class="btn-row">
            ${existing ? `<button class="btn btn-danger" id="bd-delete">Delete</button>` : ''}
            <button class="btn" id="bd-cancel">Cancel</button>
            <button class="btn btn-primary" id="bd-save">Save</button>
          </div>
        `;
        formWrap.querySelector('#bd-month').value = existing ? existing.month : new Date().getMonth() + 1;
        formWrap.querySelector('#bd-day').value = existing ? existing.day : new Date().getDate();
        if (existing && existing.year) formWrap.querySelector('#bd-year').value = existing.year;
        // Starts null (tracking the live default birthday color) unless
        // this birthday already has its own explicit color, or the picker
        // is actually touched below -- the swatch still shows the current
        // default as a starting preview, but that's cosmetic until changed.
        let chosenColor = existing ? existing.color || null : null;
        const colorInput = formWrap.querySelector('#bd-color');
        colorInput.addEventListener('input', e => { chosenColor = e.target.value; });

        formWrap.querySelector('#bd-cancel').addEventListener('click', closeForm);
        if (existing) {
          formWrap.querySelector('#bd-delete').addEventListener('click', () => {
            Store.deleteBirthday(userId, existing.id);
            closeForm();
            renderList();
            Calendar.render();
          });
        }
        formWrap.querySelector('#bd-save').addEventListener('click', () => {
          const name = formWrap.querySelector('#bd-name').value.trim();
          if (!name) return;
          const month = parseInt(formWrap.querySelector('#bd-month').value, 10);
          const day = parseInt(formWrap.querySelector('#bd-day').value, 10);
          const yearRaw = formWrap.querySelector('#bd-year').value.trim();
          const year = yearRaw ? parseInt(yearRaw, 10) : null;
          if (existing) Store.updateBirthday(userId, existing.id, { name, month, day, year, color: chosenColor });
          else Store.addBirthday(userId, { name, month, day, year, color: chosenColor });
          closeForm();
          renderList();
          Calendar.render();
        });
      }

      // Only the owner's own list gets the tap-to-edit button and the
      // Shared toggle -- the personal color swatch is the one control every
      // row gets regardless of ownership (see renderSharedList below).
      function renderList() {
        const list = Store.getBirthdays(userId).slice().sort((a, b) => a.month - b.month || a.day - b.day);
        listEl.innerHTML = list.length ? '' : '<p class="muted">No birthdays added yet.</p>';
        list.forEach(b => {
          const row = document.createElement('div');
          row.className = 'menu-item-row birthday-row';
          row.innerHTML = `
            <input type="color" class="bd-personal-color" value="${resolvedColor(b)}" aria-label="Your color for ${escapeAttr(b.name)}'s birthday">
            <button type="button" class="menu-item">${escapeHTML(b.name)} - ${MONTH_NAMES[b.month - 1]} ${b.day}${b.year ? ', ' + b.year : ''}</button>
            ${(Store.getHouseholdsFor(userId).length || Store.viewedBy(userId).length) ? `<label class="birthday-row-shared-label"><input type="checkbox" ${b.shared ? 'checked' : ''}>Shared</label>` : ''}
          `;
          row.querySelector('.bd-personal-color').addEventListener('input', e => {
            Store.setBirthdayColor(userId, b.id, e.target.value);
            Calendar.render();
          });
          row.querySelector('.menu-item').addEventListener('click', () => renderForm(b));
          const sharedCb = row.querySelector('.birthday-row-shared-label input');
          if (sharedCb) sharedCb.addEventListener('change', e => {
            Store.setBirthdayShared(userId, b.id, e.target.checked);
          });
          listEl.appendChild(row);
        });
      }

      // Birthdays other household members have shared with you -- visible
      // and colorable (your own preference, never theirs), but not editable
      // or deletable here: only whoever added a birthday can change its
      // name/date or unshare it.
      function renderSharedList() {
        const shared = Store.getSharedBirthdays(userId).slice().sort((a, b) => a.month - b.month || a.day - b.day);
        if (!shared.length) { sharedSectionEl.innerHTML = ''; return; }
        sharedSectionEl.innerHTML = `
          <div class="settings-section" style="margin-top:18px;">
            <h3>Shared with you</h3>
            <div id="bd-shared-list"></div>
          </div>
        `;
        const sharedListEl = sharedSectionEl.querySelector('#bd-shared-list');
        shared.forEach(b => {
          const owner = Store.getPerson(b.ownerId);
          const row = document.createElement('div');
          row.className = 'menu-item-row birthday-row';
          const isHidden = Store.getHiddenBirthdays(userId).includes(b.id);
          row.innerHTML = `
            <input type="color" class="bd-personal-color" value="${resolvedColor(b)}" aria-label="Your color for ${escapeAttr(b.name)}'s birthday">
            <span class="menu-item" style="cursor:default;${isHidden ? 'opacity:0.45;' : ''}">${escapeHTML(b.name)} - ${MONTH_NAMES[b.month - 1]} ${b.day}${b.year ? ', ' + b.year : ''}${owner ? ` <span class="muted">(${escapeHTML(owner.name)})</span>` : ''}</span>
            ${isHidden
              ? `<button type="button" class="link-btn bd-hide-toggle" style="flex-shrink:0;">Show</button>`
              : `<button type="button" class="icon-btn bd-hide-toggle" aria-label="Hide ${escapeAttr(b.name)}'s birthday from my calendar">${icon('x')}</button>`}
          `;
          // Hides it from YOUR calendar only -- the birthday stays for
          // everyone else, and "Show" brings it back.
          row.querySelector('.bd-hide-toggle').addEventListener('click', () => {
            Store.setBirthdayHidden(userId, b.id, !isHidden);
            renderSharedList();
            Calendar.render();
          });
          row.querySelector('.bd-personal-color').addEventListener('input', e => {
            Store.setBirthdayColor(userId, b.id, e.target.value);
            Calendar.render();
          });
          sharedListEl.appendChild(row);
        });
      }

      renderList();
      renderSharedList();

      addBtn.addEventListener('click', () => renderForm(null));
    });
  },

  // Settings entry point: just a checklist of the built-in holiday defs --
  // a personal display preference, not owned/shared data like birthdays are.
  openHolidaysManager() {
    const userId = Store.getCurrentUserId();
    const body = `
      <div class="modal-header st-page-header"><button type="button" class="st-back" id="hol-close-back" aria-label="Back">${icon('chevron-left')}<span>Settings</span></button><h2>Holidays</h2><button class="modal-close" id="hol-close" aria-label="Close">${icon('x')}</button></div>
      <p class="muted">Choose which holidays show up on your calendar -- private to you, unless you tap one and add participants.</p>
      <div class="field-row" style="align-items:center; margin-bottom:14px;">
        <input type="color" id="hol-color" class="color-box" value="${Store.getHolidayColor(userId) || HOLIDAY_COLOR}">
        <span class="muted">Color for holidays on your calendar</span>
      </div>
      <div id="hol-list"></div>
    `;
    openModal(body, root => {
      root.querySelector('#hol-close').addEventListener('click', closeModal);
      root.querySelector('#hol-close-back').addEventListener('click', () => { closeModal(); Settings.openModal(); });
      root.querySelector('#hol-color').addEventListener('input', e => {
        Store.saveHolidayColor(userId, e.target.value);
        Calendar.render();
      });
      const listEl = root.querySelector('#hol-list');
      const enabled = new Set(Store.getEnabledHolidays(userId));
      HOLIDAY_DEFS.forEach(h => {
        const row = document.createElement('label');
        row.className = 'checkbox-row';
        row.innerHTML = `<span>${h.emoji} ${escapeHTML(h.name)}</span><input type="checkbox" ${enabled.has(h.id) ? 'checked' : ''}>`;
        row.querySelector('input').addEventListener('change', e => {
          if (e.target.checked) enabled.add(h.id);
          else enabled.delete(h.id);
          Store.saveEnabledHolidays(userId, Array.from(enabled));
          Calendar.render();
        });
        listEl.appendChild(row);
      });
    });
  },

  // Read-only summary shown when an event is tapped -- editing now happens
  // one step later, via the pencil button here, instead of jumping straight
  // into the edit form. dateStr is the specific occurrence tapped (matters
  // for recurring/custom events), forwarded to openEventModal unchanged so
  // editing lands on the same occurrence-aware behavior as before this view
  // existed.
  // Add/edit a date note. Deliberately much smaller than the event form:
  // just the text, a date or span, and who can see it. Anyone it's shared
  // with can change any of that or delete it (see Store.updateDateNote).
  openDateNoteModal(note, dateStr) {
    const userId = Store.getCurrentUserId();
    const isEdit = !!(note && Store.getDateNotes().some(n => n.id === note.id));
    // Everyone you can see, plus anyone already on this note even if
    // they're not one of YOUR connections (e.g. someone the note's author
    // shared it with) -- so re-saving never silently drops them.
    const people = Store.getKnownPeople(userId).filter(p => p.id !== userId);
    if (note) (note.visibleTo || []).forEach(id => {
      if (id !== userId && !people.some(p => p.id === id)) {
        const person = Store.getAccount(id);
        if (person) people.push(person);
      }
    });
    // New notes default to your household(s); change it per note.
    const householdIds = new Set();
    Store.getHouseholdsFor(userId).forEach(h => h.memberIds.forEach(id => householdIds.add(id)));
    // ...plus anyone set up as a viewer of you (e.g. a parent), ticked by default too.
    Store.viewersOf(userId).forEach(id => householdIds.add(id));
    const initialShared = note ? (note.visibleTo || []) : [...householdIds];
    let dateVal = note ? note.date : dateStr;
    let throughVal = note && note.endDate && note.endDate !== note.date ? note.endDate : null;

    const body = `
      <div class="modal-header"><h2>${isEdit ? 'Edit date note' : 'Add date note'}</h2><button class="modal-close" id="dn-close">${icon('x')}</button></div>
      <div class="field">
        <input type="text" id="dn-text" placeholder="e.g. Mom flies home" autocomplete="off" maxlength="80" value="${note ? escapeAttr(note.text) : ''}">
      </div>
      <div class="field">
        <button type="button" class="time-field-btn" id="dn-date-btn">${icon('calendar')}<span class="tf-text"></span></button>
      </div>
      <div class="field" id="dn-share-field">
        <label>Who can see this</label>
        <button type="button" class="time-field-btn" id="dn-share-btn">${icon('users')}<span class="tf-text"></span></button>
        <div id="dn-share-menu" class="repeat-menu hidden">
          ${people.length
            ? people.map(p => `<label class="menu-item checklist-item"><input type="checkbox" value="${p.id}" ${initialShared.includes(p.id) ? 'checked' : ''}><span>${escapeHTML(p.name)}</span></label>`).join('')
            : '<p class="muted" style="padding:6px 10px;">No one to share with yet.</p>'}
        </div>
      </div>
      <div class="btn-row">
        ${isEdit ? `<button class="btn btn-danger" id="dn-delete">Delete</button>` : ''}
        <button class="btn btn-primary" id="dn-save">Save</button>
      </div>
    `;

    openModal(body, root => {
      root.querySelector('#dn-close').addEventListener('click', closeModal);
      const textInput = root.querySelector('#dn-text');

      const dateBtn = root.querySelector('#dn-date-btn');
      const refreshDateBtn = () => {
        dateBtn.querySelector('.tf-text').textContent = throughVal ? formatDateRangeShort(dateVal, throughVal) : formatDateShort(dateVal);
      };
      refreshDateBtn();
      dateBtn.addEventListener('click', () => {
        openDatePicker(dateVal, throughVal, (start, end) => {
          dateVal = start;
          throughVal = end && end > start ? end : null;
          refreshDateBtn();
        });
      });

      const shareBtn = root.querySelector('#dn-share-btn');
      const shareMenu = root.querySelector('#dn-share-menu');
      const checkedIds = () => Array.from(shareMenu.querySelectorAll('input:checked')).map(cb => cb.value);
      const refreshShareBtn = () => {
        const names = people.filter(p => checkedIds().includes(p.id)).map(p => p.name);
        shareBtn.querySelector('.tf-text').textContent = names.length ? `You, ${names.join(', ')}` : 'Just you';
      };
      refreshShareBtn();
      shareBtn.addEventListener('click', () => shareMenu.classList.toggle('hidden'));
      shareMenu.querySelectorAll('input').forEach(cb => cb.addEventListener('change', refreshShareBtn));

      root.querySelector('#dn-save').addEventListener('click', () => {
        const text = textInput.value.trim();
        if (!text) { textInput.focus(); return; }
        const fields = { text, date: dateVal, endDate: throughVal, visibleTo: [userId, ...checkedIds()] };
        if (isEdit) Store.updateDateNote(note.id, fields);
        else Store.addDateNote(fields);
        // Adding one while notes are switched off would look like it
        // vanished -- turn them back on so you can see what you just added.
        if (!Store.getShowDateNotes(userId)) Store.setShowDateNotes(userId, true);
        closeModal();
        this.render();
      });

      const deleteBtn = root.querySelector('#dn-delete');
      if (deleteBtn) deleteBtn.addEventListener('click', () => {
        if (!confirm('Delete this date note for everyone it\'s shared with?')) return;
        Store.deleteDateNote(note.id);
        closeModal();
        this.render();
      });
    });
  },

  openEventDetailModal(event, dateStr) {
    const userId = Store.getCurrentUserId();
    const color = this.colorForEvent(event, userId);
    const isMultiDay = event.type === 'single' && event.endDate && event.endDate !== event.date;
    const dateLabel = isMultiDay ? formatDateRangeShort(event.date, event.endDate) : formatDateShort(dateStr || event.date);
    const timeLabel = formatEventTimeRange(event);
    const participantNames = (event.participantIds || [event.ownerId]).map(id => (Store.getPerson(id) || {}).name).filter(Boolean).join(', ');

    const rows = [];
    rows.push(`
      <div class="detail-row">
        <span class="detail-row-icon">${icon('clock')}</span>
        <div class="detail-row-content">
          <div>${escapeHTML(dateLabel)}</div>
          ${timeLabel ? `<div class="muted">${escapeHTML(timeLabel)}</div>` : ''}
        </div>
      </div>
    `);
    if (participantNames) rows.push(`
      <div class="detail-row">
        <span class="detail-row-icon">${icon('users')}</span>
        <div class="detail-row-content">${escapeHTML(participantNames)}</div>
      </div>
    `);
    // Store.getCategoryById returns null if this viewer has no access to
    // the category (not the owner, not shared with them) -- the row just
    // doesn't render at all in that case, same as if there were no
    // category, rather than leaking the raw name (see the design
    // discussion on categories moving to per-owner sharing).
    const eventCategory = event.category ? Store.getCategoryById(event.category) : null;
    if (eventCategory) rows.push(`
      <div class="detail-row">
        <span class="cat-dot" style="${this.catDotStyle(Store.categoryColorFor(userId, event.category))} margin-top:5px;"></span>
        <div class="detail-row-content">${escapeHTML(eventCategory.name)}</div>
      </div>
    `);
    if (event.location) rows.push(`
      <div class="detail-row">
        <span class="detail-row-icon">${icon('pin')}</span>
        <div class="detail-row-content">${escapeHTML(event.location)}</div>
      </div>
    `);
    if (event.notes) rows.push(`
      <div class="detail-row">
        <span class="detail-row-icon">${icon('notes')}</span>
        <div class="detail-row-content">${escapeHTML(event.notes).replace(/\n/g, '<br>')}</div>
      </div>
    `);
    // Wishlist button: opens this person's list from Wishwell (a separate app)
    // in a panel right here -- see openWishlist at the bottom of this file.
    if (event.birthdayId && Store.getShowWishlists(userId)) {
      const bd = Store.getBirthdays(userId).concat(Store.getSharedBirthdays(userId)).find(b => b.id === event.birthdayId);
      if (bd && bd.name) rows.push(`
        <div class="detail-row">
          <span class="detail-row-icon">${icon('gift')}</span>
          <div class="detail-row-content">
            <button type="button" class="wishlist-link" data-wishlist="${escapeAttr(bd.name)}">${escapeHTML(bd.name)}'s wishlist</button>
          </div>
        </div>
      `);
    }
    // Your own private gift-ideas note for this birthday (Store.getMyGiftIdeas)
    // -- independent of who owns the birthday or the event, and invisible to
    // anyone else, including them.
    if (event.birthdayId) {
      const myGiftIdeas = Store.getMyGiftIdeas(userId, event.birthdayId);
      if (myGiftIdeas) rows.push(`
        <div class="detail-row">
          <span class="detail-row-icon">${icon('gift')}</span>
          <div class="detail-row-content">
            <div class="muted" style="margin-bottom:2px;">Gift ideas</div>
            <div>${escapeHTML(myGiftIdeas).replace(/\n/g, '<br>')}</div>
          </div>
        </div>
      `);
    }
    if (event.attachment) {
      const isImage = event.attachment.type && event.attachment.type.startsWith('image/');
      rows.push(`
        <div class="detail-row">
          <span class="detail-row-icon">${icon('paperclip')}</span>
          <div class="detail-row-content">
            ${isImage ? `<img src="${event.attachment.dataUrl}" style="max-width:100%;border-radius:8px;display:block;margin-bottom:6px;">` : ''}
            <div>${escapeHTML(event.attachment.name)}</div>
          </div>
        </div>
      `);
    }

    const body = `
      <div class="modal-header">
        <h2>Event details</h2>
        <div style="display:flex; gap:4px;">
          ${Store.canEditEvent(event) ? `<button type="button" class="icon-btn" id="edv-edit" aria-label="Edit event">${icon('pencil')}</button>` : ''}
          <button type="button" class="modal-close" id="edv-close">${icon('x')}</button>
        </div>
      </div>
      <h3 class="event-detail-title"${color ? ` style="color:${color};"` : ''}>${escapeHTML(event.title)}</h3>
      <div class="event-detail-rows">${rows.join('')}</div>
    `;

    openModal(body, root => {
      root.querySelector('#edv-close').addEventListener('click', closeModal);
      const editBtn = root.querySelector('#edv-edit');
      if (editBtn) editBtn.addEventListener('click', () => {
        closeModal();
        this.openEventModal(event, dateStr);
      });
    });
  },

  openEventModal(event, dateStr) {
    const userId = Store.getCurrentUserId();
    const people = Store.getKnownPeople(userId);
    // Participants (event ownership/authorship) is narrower than "everyone
    // I can see" -- only household co-members (mutual edit-trust) can be
    // picked, since a plain connection is visibility-only. Always includes
    // the event's current owner even if edit-trust was since revoked, so
    // editing an existing event never silently misrepresents who it's set to.
    const editablePeople = people.filter(p => Store.canEditCalendarOf(p.id));
    if (event && !editablePeople.some(p => p.id === event.ownerId)) {
      const currentOwner = Store.getAccount(event.ownerId);
      if (currentOwner) editablePeople.push(currentOwner);
    }
    const initialParticipantIds = event ? (event.participantIds || [event.ownerId]) : [userId];
    const initialColorVal = event ? (Store.eventColorFor(userId, event.id) || event.color || null) : null;
    const categories = Store.getCategories();
    // Resolves to null (shown as "no category") if this viewer doesn't
    // have access to whatever category the event is actually tagged with
    // -- see the detail view's identical comment.
    const initialCategory = event && event.category ? Store.getCategoryById(event.category) : null;
    // Distinct from "event is truthy" -- a birthday/holiday stub carries a
    // pre-filled event object for its first tap, but nothing's actually
    // been saved under its id yet, so this still needs to go through
    // addEvent (not updateEvent, which would silently no-op against an id
    // that doesn't exist in the store yet).
    const isEdit = !!(event && Store.getEvents().some(e => e.id === event.id));
    // Your own private gift-ideas note for this birthday (Store.getMyGiftIdeas)
    // -- never written to the event, and never visible to anyone else viewing it.
    const myGiftIdeas = event && event.birthdayId ? Store.getMyGiftIdeas(userId, event.birthdayId) : null;
    // Same "<name>'s wishlist" button as the details view (see openWishlist).
    const wishBd = event && event.birthdayId && Store.getShowWishlists(userId)
      ? Store.getBirthdays(userId).concat(Store.getSharedBirthdays(userId)).find(b => b.id === event.birthdayId) : null;

    const type = event ? event.type : 'single';
    const baseDate = event ? (event.type === 'custom' ? (event.dates || [dateStr])[0] : event.date) : dateStr;

    const body = `
      <div class="modal-header"><h2>${isEdit ? 'Edit event' : 'Add event'}</h2><button class="modal-close" id="ev-close">${icon('x')}</button></div>
      <div class="field" style="position:relative;">
        <input type="text" id="ev-title" placeholder="Title" autocomplete="off" value="${event ? escapeAttr(event.title) : ''}">
        <div id="ev-title-suggestions" class="title-suggestions hidden"></div>
      </div>
      <div class="checkbox-row"><button type="button" class="link-btn" id="ev-save-preset">Save as preset</button>${isEdit || event ? '' : `<button type="button" class="link-btn" id="ev-as-note" style="margin-left:auto;">Add a date note instead</button>`}</div>
      <div class="field-row">
        <div class="field"><button type="button" class="time-field-btn" id="ev-date-btn">${icon('calendar')}<span class="tf-text">${event && event.endDate && event.endDate !== baseDate ? formatDateRangeShort(baseDate, event.endDate) : formatDateShort(baseDate)}</span></button></div>
        <div class="field" id="ev-repeat-field">
          <div class="repeat-field-row">
            <button type="button" class="time-field-btn" id="ev-repeat-btn" aria-label="Repeat">${icon('repeat')}<span class="tf-text">Repeat</span></button>
            <select id="ev-ends-type" class="hidden">
              <option value="never">Never ends</option>
              <option value="on">Ends on date</option>
              <option value="after"># of occurrences</option>
            </select>
            <button type="button" class="time-field-btn custom-dates-btn hidden placeholder" id="ev-custom-dates-btn"><span class="tf-text">No dates yet</span></button>
          </div>
          <div id="ev-ends-extra" class="hidden" style="margin-top:8px;">
            <button type="button" class="time-field-btn placeholder hidden" id="ev-ends-date-btn">${icon('calendar')}<span class="tf-text">Pick end date</span></button>
            <input type="number" id="ev-ends-count" class="hidden" min="1" placeholder="Occurrences">
          </div>
          <div id="ev-interval-extra" class="hidden" style="margin-top:8px; display:flex; gap:6px; align-items:center;">
            <span class="muted" style="font-size:13px;">Every</span>
            <input type="number" id="ev-interval-n" min="1" placeholder="#" style="width:60px;">
            <select id="ev-interval-unit">
              <option value="daily">days</option>
              <option value="weekly">weeks</option>
              <option value="monthly">months</option>
              <option value="yearly">years</option>
            </select>
          </div>
          <div id="ev-repeat-menu" class="repeat-menu hidden">
            <button type="button" class="menu-item" data-val="single">None</button>
            <button type="button" class="menu-item" data-val="daily">Daily</button>
            <button type="button" class="menu-item" data-val="weekly">Weekly</button>
            <button type="button" class="menu-item" data-val="monthly">Monthly</button>
            <button type="button" class="menu-item" data-val="yearly">Yearly</button>
            <button type="button" class="menu-item" data-val="custom-interval">Custom interval</button>
            <button type="button" class="menu-item" data-val="custom">Custom dates</button>
          </div>
        </div>
      </div>
      <div class="field-row">
        <div class="field" id="ev-time-field"><button type="button" class="time-field-btn${event && event.time ? '' : ' placeholder'}" id="ev-time-btn">${icon('clock')}<span class="tf-text">${event && event.time ? formatTime12(event.time) : 'Add start time'}</span></button></div>
        <div class="field" id="ev-time-end-field"><button type="button" class="time-field-btn${event && event.endTime ? '' : ' placeholder'}" id="ev-time-end-btn">${icon('clock')}<span class="tf-text">${event && event.endTime ? formatTime12(event.endTime) : 'Add end time'}</span></button></div>
      </div>
      <div class="field" id="ev-reminder-field">
        <div id="ev-reminder-slots"></div>
        <div class="reminder-slot"><button type="button" class="link-btn hidden" id="ev-reminder-add">+ Add another reminder</button></div>
        <div id="ev-reminder-menu" class="repeat-menu hidden">
          <button type="button" class="menu-item" data-val="none">None</button>
          <button type="button" class="menu-item" data-val="15">15 minutes before</button>
          <button type="button" class="menu-item" data-val="30">30 minutes before</button>
          <button type="button" class="menu-item" data-val="60">1 hour before</button>
          <button type="button" class="menu-item" data-val="1440">1 day before</button>
          <button type="button" class="menu-item" data-val="2880">2 days before</button>
          <button type="button" class="menu-item" data-val="10080">1 week before</button>
          <button type="button" class="menu-item" data-val="custom">Custom</button>
          <div id="ev-reminder-custom-row" class="hidden" style="display:flex; gap:6px; padding:6px 10px 4px;">
            <select id="ev-reminder-custom-amount" aria-label="How many" style="width:64px; padding:6px 8px; border-radius:8px; border:0.5px solid var(--border-strong); background:var(--surface-2); color:var(--text); font-size:16px;">
              ${Array.from({ length: 60 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('')}
            </select>
            <select id="ev-reminder-custom-unit" aria-label="Minutes, hours or days" style="flex:1; min-width:0; padding:6px 8px; border-radius:8px; border:0.5px solid var(--border-strong); background:var(--surface-2); color:var(--text); font-size:16px;">
              <option value="minutes">minutes before</option>
              <option value="hours">hours before</option>
              <option value="days">days before</option>
            </select>
            <button type="button" class="btn" style="padding:4px 10px;" id="ev-reminder-custom-set">Set</button>
          </div>
        </div>
      </div>
      <div class="field" id="ev-owner-field">
        <label>Participants</label>
        <button type="button" class="time-field-btn" id="ev-owner-btn">${icon('users')}<span class="tf-text">${editablePeople.filter(p => initialParticipantIds.includes(p.id)).map(p => p.name).join(', ')}</span></button>
        <div id="ev-owner-menu" class="repeat-menu hidden">
          ${editablePeople.map(p => `<label class="menu-item checklist-item"><input type="checkbox" value="${p.id}" ${initialParticipantIds.includes(p.id) ? 'checked' : ''}><span>${p.name}</span></label>`).join('')}
        </div>
      </div>
      <div class="field-row">
        <div class="field" id="ev-category-field">
          <label>Category</label>
          <button type="button" class="time-field-btn${initialCategory ? '' : ' placeholder'}" id="ev-category-btn">
            ${initialCategory ? `<span class="cat-dot" style="${this.catDotStyle(Store.categoryColorFor(userId, initialCategory.id))}"></span>` : ''}
            <span class="tf-text">${initialCategory ? escapeHTML(initialCategory.name) : 'No category'}</span>
          </button>
          <div id="ev-category-menu" class="repeat-menu hidden">
            ${categories.map(c => `<button type="button" class="menu-item" data-val="${c.id}"><span class="menu-item-inner"><span class="cat-dot" style="${this.catDotStyle(Store.categoryColorFor(userId, c.id))}"></span>${escapeHTML(c.name)}</span></button>`).join('')}
            ${categories.length ? '<div class="menu-divider"></div>' : ''}
            <button type="button" class="menu-item" id="ev-category-clear">No category</button>
            <div style="display:flex; gap:6px; padding:6px 10px 4px;">
              <input type="text" id="ev-category-new" placeholder="New category" style="flex:1; padding:6px 8px; border-radius:8px; border:0.5px solid var(--border-strong); background:var(--surface-2); color:var(--text); font-size:16px;">
              <button type="button" class="btn" style="padding:4px 10px;" id="ev-category-new-add">Add</button>
            </div>
          </div>
        </div>
        <div class="field" id="ev-color-field">
          <label>Custom Color</label>
          <div style="display:flex; gap:6px;">
            <span class="color-field-wrap">
              <button type="button" class="time-field-btn${initialColorVal ? '' : ' placeholder'}" id="ev-color-btn" style="width:100%;">
                <span class="tf-text">Change color</span>
                <span class="cat-dot" id="ev-color-dot" style="margin-left:auto; ${initialColorVal ? `background:${initialColorVal};` : 'background:transparent; border:1.5px solid var(--border-strong);'}"></span>
              </button>
              <input type="color" id="ev-color-swatch" class="color-input-overlay" aria-label="Change custom color" value="${initialColorVal || '#71816C'}">
            </span>
            <button type="button" class="icon-btn${initialColorVal ? '' : ' hidden'}" id="ev-color-clear" aria-label="Remove custom color">${icon('x')}</button>
          </div>
        </div>
      </div>
      <div class="field">
        <div class="textarea-with-icon">
          ${icon('pin')}
          <input type="text" id="ev-location" placeholder="Add location" value="${event && event.location ? escapeAttr(event.location) : ''}">
        </div>
      </div>
      <div class="field">
        <div class="attachment-box" id="ev-attachment-box">
          ${icon('paperclip')}
          <span class="attachment-box-label placeholder" id="ev-attachment-label">Add attachment (photo or file)</span>
          <button type="button" class="icon-btn hidden" id="ev-attachment-clear" aria-label="Remove attachment">${icon('x')}</button>
        </div>
        <input type="file" id="ev-attachment" accept="image/*,.pdf,.doc,.docx,.txt" class="hidden">
      </div>
      <div class="field">
        <div class="textarea-with-icon">
          ${icon('notes')}
          <textarea id="ev-notes" rows="1" placeholder="Add a note">${event && event.notes ? escapeAttr(event.notes) : ''}</textarea>
        </div>
      </div>
      ${event && event.birthdayId ? `
      <div class="field">
        <div class="textarea-with-icon">
          ${icon('gift')}
          <textarea id="ev-gift-ideas" rows="1" placeholder="Gift ideas (private to you)">${myGiftIdeas ? escapeAttr(myGiftIdeas) : ''}</textarea>
          ${wishBd && wishBd.name ? `<button type="button" class="wishlist-chip" data-wishlist="${escapeAttr(wishBd.name)}" aria-label="${escapeAttr(wishBd.name)}'s wishlist">Wishlist ›</button>` : ''}
        </div>
      </div>
      ` : ''}
      <div class="checkbox-row">
        <label for="ev-private">
          <input type="checkbox" id="ev-private" ${event && event.visibility === 'private' ? 'checked' : ''}>
          Private (only visible to participants)
        </label>
      </div>
      <div class="btn-row">
        ${isEdit ? `<button class="btn btn-danger" id="ev-delete">Delete</button>` : ''}
        ${isEdit ? `<button class="btn" id="ev-copy">Copy</button>` : ''}
        <button class="btn btn-primary" id="ev-save">Save</button>
      </div>
    `;

    openModal(body, root => {
      root.querySelector('#ev-close').addEventListener('click', closeModal);
      const asNoteBtn = root.querySelector('#ev-as-note');
      if (asNoteBtn) asNoteBtn.addEventListener('click', () => {
        closeModal();
        this.openDateNoteModal(null, dateStr);
      });

      let dateVal = baseDate;
      // For a repeating event this field shows the SERIES' start date, not
      // the occurrence you tapped -- so "just this one"/"this and future"
      // saves need to know whether it was actually changed (see the save
      // handler), or they'd wrongly drag the edited occurrence back to the
      // series' first date.
      let dateTouched = false;
      let throughVal = event && event.endDate && event.endDate !== baseDate ? event.endDate : null;
      const dateBtn = root.querySelector('#ev-date-btn');
      const timeField = root.querySelector('#ev-time-field');
      const timeEndField = root.querySelector('#ev-time-end-field');
      function refreshTimeFieldsVisibility() {
        const isSpan = !!(throughVal && throughVal > dateVal);
        timeField.classList.toggle('hidden', isSpan);
        timeEndField.classList.toggle('hidden', isSpan);
      }
      function updateDateBtnLabel() {
        dateBtn.querySelector('.tf-text').textContent = throughVal ? formatDateRangeShort(dateVal, throughVal) : formatDateShort(dateVal);
      }
      updateDateBtnLabel();
      refreshTimeFieldsVisibility();
      dateBtn.addEventListener('click', () => {
        openDatePicker(dateVal, throughVal, (start, end) => {
          dateVal = start;
          throughVal = end;
          dateTouched = true;
          updateDateBtnLabel();
          refreshTimeFieldsVisibility();
        });
      });

      let startTimeVal = event && event.time ? event.time : null;
      let endTimeVal = event && event.endTime ? event.endTime : null;
      const timeBtn = root.querySelector('#ev-time-btn');
      const timeEndBtn = root.querySelector('#ev-time-end-btn');
      // End time rules (agreed): picking a start with no end fills the end
      // 1 hour later. That automatic end follows the start when the start
      // moves (same length). Once you pick the end yourself it's yours --
      // changing the start leaves it alone, unless that would put it before
      // the start; then it resets to 1 hour after the start and is automatic
      // again. Changing the end NEVER changes the start. Same-day only
      // (an event through another day is left alone); capped at 11:59 PM.
      let endAuto = !endTimeVal;
      const toMins = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
      const fromMins = m => { const c = Math.max(0, Math.min(m, 23 * 60 + 59)); return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`; };
      const sameDay = () => !(throughVal && throughVal > dateVal);
      function showStart() {
        timeBtn.querySelector('.tf-text').textContent = startTimeVal ? formatTime12(startTimeVal) : 'Add start time';
        timeBtn.classList.toggle('placeholder', !startTimeVal);
      }
      function showEnd() {
        timeEndBtn.querySelector('.tf-text').textContent = endTimeVal ? formatTime12(endTimeVal) : 'Add end time';
        timeEndBtn.classList.toggle('placeholder', !endTimeVal);
      }
      function setStart(val) {
        startTimeVal = val;
        if (!val) {
          endTimeVal = null;
          endAuto = true;
        } else if (!endTimeVal) {
          endTimeVal = fromMins(toMins(val) + 60);
          endAuto = true;
        } else if (sameDay()) {
          // An automatic end is always 1 hour after the start.
          if (endAuto) endTimeVal = fromMins(toMins(val) + 60);
          if (toMins(endTimeVal) < toMins(val)) {
            endTimeVal = fromMins(toMins(val) + 60);
            endAuto = true;
          }
        }
        showStart();
        showEnd();
      }
      timeBtn.addEventListener('click', () => {
        openTimePicker(startTimeVal, null, val => setStart(val));
      });
      timeEndBtn.addEventListener('click', () => {
        openTimePicker(endTimeVal, null, val => {
          endTimeVal = val;
          endAuto = !val;
          if (val && startTimeVal && sameDay() && toMins(val) < toMins(startTimeVal)) {
            endTimeVal = fromMins(toMins(startTimeVal) + 60);
            endAuto = true;
          }
          showEnd();
        });
      });

      // Presets: typing a title that matches a saved preset (new events only,
      // so editing an existing event's title never silently overwrites its
      // real time/category) fills in the rest for you. This used to be a
      // native <input list> + <datalist>, but iOS Safari surfaces datalist
      // options in the QuickType bar above the keyboard -- crowding out (or
      // replacing) autocorrect while typing any title, preset or not. This
      // hand-built dropdown gives the same "suggestions while typing"
      // experience without touching the browser's native autofill at all.
      const titleInput = root.querySelector('#ev-title');
      const titleSuggestions = root.querySelector('#ev-title-suggestions');
      function applyPresetFields(match) {
        if (match.endTime) {
          endTimeVal = match.endTime;
          endAuto = false;
          showEnd();
        }
        if (match.time) setStart(match.time);
        if (match.category) { categoryVal = match.category; refreshCategoryBtn(); }
        if (match.color) { colorVal = match.color; refreshColorBtn(); }
        if (match.notes) root.querySelector('#ev-notes').value = match.notes;
        if (match.location) root.querySelector('#ev-location').value = match.location;
        // Only touches the checkboxes if the preset actually recorded
        // someone -- an empty/missing list here just means an older preset
        // saved before this existed, not "clear everyone off the event".
        if (match.participantIds && match.participantIds.length) {
          ownerMenu.querySelectorAll('input').forEach(cb => {
            cb.checked = match.participantIds.includes(cb.value);
          });
          if (!ownerMenu.querySelectorAll('input:checked').length) ownerMenu.querySelector('input').checked = true;
          refreshOwnerBtn();
        }
        if (match.visibility) privateCb.checked = match.visibility === 'private';
        if (match.reminder != null) { reminderVals = toReminderList(match.reminder); refreshReminderUI(); }
      }
      function hideTitleSuggestions() {
        titleSuggestions.classList.add('hidden');
        titleSuggestions.innerHTML = '';
      }
      if (!isEdit) {
        let allPresets = Store.getEventPresets(userId);
        // A tap inside the suggestion list would otherwise blur the title
        // input first, closing the list before its click handler ever runs.
        titleSuggestions.addEventListener('mousedown', e => e.preventDefault());
        function renderTitleSuggestions() {
          const q = titleInput.value.trim().toLowerCase();
          if (!q) { hideTitleSuggestions(); return; }
          const matches = allPresets.filter(p => p.title.toLowerCase().includes(q)).slice(0, 8);
          if (!matches.length) { hideTitleSuggestions(); return; }
          titleSuggestions.innerHTML = matches.map(p => `
            <div class="menu-item-row">
              <button type="button" class="menu-item" data-id="${p.id}">${escapeHTML(p.title)}</button>
              <button type="button" class="icon-btn" data-delete-id="${p.id}" aria-label="Delete preset ${escapeAttr(p.title)}">${icon('x')}</button>
            </div>
          `).join('');
          titleSuggestions.classList.remove('hidden');
          titleSuggestions.querySelectorAll('.menu-item').forEach(btn => {
            btn.addEventListener('click', () => {
              const preset = allPresets.find(p => p.id === btn.dataset.id);
              titleInput.value = preset.title;
              applyPresetFields(preset);
              hideTitleSuggestions();
            });
          });
          titleSuggestions.querySelectorAll('[data-delete-id]').forEach(delBtn => {
            delBtn.addEventListener('click', e => {
              e.stopPropagation();
              Store.deleteEventPreset(userId, delBtn.dataset.deleteId);
              allPresets = Store.getEventPresets(userId);
              renderTitleSuggestions();
            });
          });
        }
        titleInput.addEventListener('input', () => {
          const q = titleInput.value.trim().toLowerCase();
          const exact = allPresets.find(p => p.title.toLowerCase() === q);
          if (exact) applyPresetFields(exact);
          renderTitleSuggestions();
        });
        titleInput.addEventListener('blur', hideTitleSuggestions);
      }

      const savePresetBtn = root.querySelector('#ev-save-preset');
      savePresetBtn.addEventListener('click', () => {
        const title = titleInput.value.trim();
        if (!title) { titleInput.focus(); return; }
        const category = categoryVal;
        const presets = Store.getEventPresets(userId);
        const idx = presets.findIndex(p => p.title.toLowerCase() === title.toLowerCase());
        // Deliberately leaves out attachment, the multi-day span, and
        // repeat/reminder-series specifics -- those are tied to one
        // particular occurrence (a specific photo, a specific trip's
        // dates), not something every future event with this title should
        // inherit. Everything else that's a genuine "this is what a
        // <title> event always looks like" trait is captured.
        const preset = {
          id: idx >= 0 ? presets[idx].id : uid(),
          title, time: startTimeVal, endTime: endTimeVal, category, color: colorVal,
          notes: root.querySelector('#ev-notes').value.trim() || null,
          location: root.querySelector('#ev-location').value.trim() || null,
          participantIds: Array.from(ownerMenu.querySelectorAll('input:checked')).map(i => i.value),
          visibility: privateCb.checked ? 'private' : 'shared',
          reminder: toStoredReminders(reminderVals),
        };
        if (idx >= 0) presets[idx] = preset; else presets.push(preset);
        Store.saveEventPresets(userId, presets);
        savePresetBtn.textContent = 'Saved!';
        setTimeout(() => { savePresetBtn.textContent = 'Save as preset'; }, 1200);
      });

      const REMINDER_LABELS = { 15: '15 minutes before', 30: '30 minutes before', 60: '1 hour before', 1440: '1 day before', 2880: '2 days before', 10080: '1 week before' };
      function formatReminderLabel(minutes) {
        if (minutes == null) return 'Reminder';
        if (REMINDER_LABELS[minutes]) return REMINDER_LABELS[minutes];
        if (minutes % 10080 === 0) return `${minutes / 10080} week${minutes / 10080 === 1 ? '' : 's'} before`;
        if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes / 1440 === 1 ? '' : 's'} before`;
        if (minutes % 60 === 0) return `${minutes / 60} hour${minutes / 60 === 1 ? '' : 's'} before`;
        return `${minutes} minute${minutes === 1 ? '' : 's'} before`;
      }
      // Reminders are per-viewer -- these are *my* reminders for this event
      // (up to 3, e.g. 1 day before AND 1 hour before), independent of
      // anyone else who can also see it. Stored as a number for one, an
      // array for more. Changes save immediately via Store.setMyReminder
      // rather than waiting for the main Save button, so they can never be
      // clobbered by (or clobber) someone else's concurrent edit.
      const MAX_REMINDERS = 3;
      const toReminderList = v => (Array.isArray(v) ? v.slice() : v == null ? [] : [v]);
      const toStoredReminders = list => (list.length === 0 ? null : list.length === 1 ? list[0] : list);
      let reminderVals = toReminderList(event && event.reminders ? event.reminders[userId] : null);
      const reminderSlots = root.querySelector('#ev-reminder-slots');
      const reminderAddBtn = root.querySelector('#ev-reminder-add');
      const reminderMenu = root.querySelector('#ev-reminder-menu');
      const reminderCustomRow = root.querySelector('#ev-reminder-custom-row');
      const reminderCustomAmount = root.querySelector('#ev-reminder-custom-amount');
      const reminderCustomUnit = root.querySelector('#ev-reminder-custom-unit');
      // Which reminder the open menu changes: an index, or 'new' to add one.
      let reminderMenuSlot = 0;
      function refreshReminderUI() {
        const shown = reminderVals.length ? reminderVals : [null];
        reminderSlots.innerHTML = shown.map((v, i) => `
          <div class="reminder-slot"><button type="button" class="time-field-btn${v == null ? ' placeholder' : ''}" data-slot="${i}">${icon('bell')}<span class="tf-text">${formatReminderLabel(v)}</span></button></div>`).join('');
        reminderSlots.querySelectorAll('[data-slot]').forEach(btn => {
          btn.addEventListener('click', () => openReminderMenu(Number(btn.dataset.slot), btn.parentElement));
        });
        reminderAddBtn.classList.toggle('hidden', !reminderVals.length || reminderVals.length >= MAX_REMINDERS);
        reminderMenu.classList.add('hidden');
      }
      function openReminderMenu(slot, holder) {
        if (!reminderMenu.classList.contains('hidden') && reminderMenuSlot === slot) {
          reminderMenu.classList.add('hidden');
          return;
        }
        reminderMenuSlot = slot;
        holder.appendChild(reminderMenu);
        const cur = slot === 'new' ? undefined : reminderVals[slot];
        const key = cur == null ? (slot === 'new' ? '' : 'none') : (REMINDER_LABELS[cur] !== undefined ? String(cur) : 'custom');
        reminderMenu.querySelectorAll('.menu-item').forEach(mi => mi.classList.toggle('selected', mi.dataset.val === key));
        reminderCustomRow.classList.add('hidden');
        reminderMenu.classList.remove('hidden');
      }
      function setReminder(val) {
        if (reminderMenuSlot === 'new') {
          if (val != null) reminderVals.push(val);
        } else if (val == null) {
          reminderVals.splice(reminderMenuSlot, 1);
        } else {
          reminderVals[reminderMenuSlot] = val;
        }
        // Earliest first (1 day before, then 1 hour before), no duplicates.
        reminderVals = Array.from(new Set(reminderVals)).sort((a, b) => b - a).slice(0, MAX_REMINDERS);
        refreshReminderUI();
        if (isEdit) Store.setMyReminder(event.id, userId, toStoredReminders(reminderVals));
      }
      refreshReminderUI();
      reminderAddBtn.addEventListener('click', () => openReminderMenu('new', reminderAddBtn.parentElement));
      reminderMenu.querySelectorAll('.menu-item').forEach(mi => {
        mi.addEventListener('click', () => {
          if (mi.dataset.val === 'custom') {
            reminderCustomRow.classList.toggle('hidden');
            return;
          }
          reminderCustomRow.classList.add('hidden');
          setReminder(mi.dataset.val === 'none' ? null : parseInt(mi.dataset.val, 10));
        });
      });
      function commitCustomReminder() {
        const amount = parseInt(reminderCustomAmount.value, 10);
        if (!amount || amount < 1) return;
        const mult = { days: 1440, hours: 60 }[reminderCustomUnit.value] || 1;
        reminderCustomRow.classList.add('hidden');
        reminderCustomAmount.value = '1';
        setReminder(amount * mult);
      }
      reminderCustomRow.querySelector('#ev-reminder-custom-set').addEventListener('click', commitCustomReminder);

      // Gift ideas save straight to your own private note on blur, independent
      // of the main Save button -- same "commit immediately" pattern as
      // reminders above, and never bundled into newEvent below since this
      // text must never reach the shared Firestore event document.
      const giftIdeasInput = root.querySelector('#ev-gift-ideas');
      if (giftIdeasInput) {
        giftIdeasInput.addEventListener('blur', () => {
          Store.setMyGiftIdeas(userId, event.birthdayId, giftIdeasInput.value.trim());
        });
      }

      let attachmentVal = event && event.attachment ? event.attachment : null;
      const attachmentInput = root.querySelector('#ev-attachment');
      const attachmentBox = root.querySelector('#ev-attachment-box');
      const attachmentLabel = root.querySelector('#ev-attachment-label');
      const attachmentClear = root.querySelector('#ev-attachment-clear');
      function refreshAttachmentPreview() {
        attachmentLabel.textContent = attachmentVal ? attachmentVal.name : 'Add attachment (photo or file)';
        attachmentLabel.classList.toggle('placeholder', !attachmentVal);
        attachmentClear.classList.toggle('hidden', !attachmentVal);
      }
      refreshAttachmentPreview();
      attachmentBox.addEventListener('click', e => {
        if (attachmentClear.contains(e.target)) return;
        attachmentInput.click();
      });
      attachmentInput.addEventListener('change', e => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          // Only images can be downscaled this way -- a PDF/doc attachment
          // passes through unchanged (see compressImageDataUrl's own
          // comment in settings.js for why this matters at all: an
          // uncompressed photo can easily blow past this event's own
          // 1MiB Firestore document limit on its own).
          const finish = dataUrl => {
            attachmentVal = { name: file.name, type: file.type, dataUrl };
            refreshAttachmentPreview();
          };
          if (file.type.startsWith('image/')) {
            compressImageDataUrl(reader.result, 1600, 0.75).then(finish).catch(() => {
              alert("Couldn't process that image -- try a different one.");
            });
          } else {
            finish(reader.result);
          }
        };
        reader.readAsDataURL(file);
      });
      attachmentClear.addEventListener('click', e => {
        e.stopPropagation();
        attachmentVal = null;
        attachmentInput.value = '';
        refreshAttachmentPreview();
      });

      let repeatVal = type === 'custom' ? 'custom'
        : (type === 'recurring' && event ? (event.recurrence.interval > 1 ? 'custom-interval' : event.recurrence.freq) : 'single');
      const repeatBtn = root.querySelector('#ev-repeat-btn');
      const repeatMenu = root.querySelector('#ev-repeat-menu');
      const REPEAT_LABELS = { single: 'None', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly', custom: 'Custom dates' };
      const endsType = root.querySelector('#ev-ends-type');
      const endsExtra = root.querySelector('#ev-ends-extra');
      const endsDateBtn = root.querySelector('#ev-ends-date-btn');
      const endsCount = root.querySelector('#ev-ends-count');
      const customDatesBtn = root.querySelector('#ev-custom-dates-btn');
      const intervalExtra = root.querySelector('#ev-interval-extra');
      const intervalN = root.querySelector('#ev-interval-n');
      const intervalUnit = root.querySelector('#ev-interval-unit');
      if (repeatVal === 'custom-interval') {
        intervalN.value = event.recurrence.interval;
        intervalUnit.value = event.recurrence.freq;
      }
      const privateCb = root.querySelector('#ev-private');

      const ownerBtn = root.querySelector('#ev-owner-btn');
      const ownerMenu = root.querySelector('#ev-owner-menu');
      function refreshOwnerBtn() {
        const names = editablePeople
          .filter(p => ownerMenu.querySelector(`input[value="${p.id}"]`).checked)
          .map(p => p.name);
        ownerBtn.querySelector('.tf-text').textContent = names.join(', ');
      }
      ownerBtn.addEventListener('click', () => ownerMenu.classList.toggle('hidden'));
      ownerMenu.querySelectorAll('input').forEach(cb => cb.addEventListener('change', () => {
        // At least one participant must stay checked -- an event with nobody
        // on it doesn't make sense, and the save handler needs at least one
        // id to fall back to as the owner.
        if (!ownerMenu.querySelectorAll('input:checked').length) cb.checked = true;
        refreshOwnerBtn();
      }));

      // categoryVal holds a category ID, never a name (see store.js's
      // ownership comment) -- refreshCategoryBtn resolves it back to a
      // name/color via Store.getCategoryById, which also naturally
      // handles "picked something I can no longer resolve" the same way
      // the detail view does (falls back to "No category" instead of
      // showing a raw id or throwing).
      let categoryVal = event && event.category ? event.category : null;
      const categoryBtn = root.querySelector('#ev-category-btn');
      const categoryMenu = root.querySelector('#ev-category-menu');
      function refreshCategoryBtn() {
        const cat = categoryVal ? Store.getCategoryById(categoryVal) : null;
        const dot = cat ? `<span class="cat-dot" style="${Calendar.catDotStyle(Store.categoryColorFor(userId, cat.id))}"></span>` : '';
        categoryBtn.innerHTML = `${dot}<span class="tf-text">${cat ? escapeHTML(cat.name) : 'No category'}</span>`;
        categoryBtn.classList.toggle('placeholder', !cat);
      }
      // Category (an organizational tag, used for filtering) and custom
      // color (a personal display preference) are independent -- picking
      // one no longer clears the other. colorForEvent() still prefers a
      // custom color over the category's color when both are set, so
      // e.g. a "work" event can be tagged for filtering and still show in
      // whatever color you personally picked for it.
      function selectCategory(id) {
        categoryVal = id;
        categoryMenu.classList.add('hidden');
        refreshCategoryBtn();
      }
      categoryBtn.addEventListener('click', () => categoryMenu.classList.toggle('hidden'));
      categoryMenu.querySelectorAll('.menu-item[data-val]').forEach(mi => {
        mi.addEventListener('click', () => selectCategory(mi.dataset.val));
      });
      categoryMenu.querySelector('#ev-category-clear').addEventListener('click', () => selectCategory(null));
      function commitNewCategory() {
        const input = categoryMenu.querySelector('#ev-category-new');
        const name = input.value.trim();
        if (!name) return;
        // Private to whoever adds it, same as the quick-add in the
        // hamburger menu -- share it from Manage Categories afterward.
        const id = Store.addCategory(userId, name);
        input.value = '';
        selectCategory(id);
      }
      categoryMenu.querySelector('#ev-category-new-add').addEventListener('click', commitNewCategory);
      categoryMenu.querySelector('#ev-category-new').addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); commitNewCategory(); }
      });

      // Clicking anywhere else in the modal closes whichever of these
      // dropdowns is open -- their own toggle buttons are excluded so a
      // click that opens one doesn't immediately close it again.
      root.addEventListener('click', e => {
        [[ownerMenu, ownerBtn], [categoryMenu, categoryBtn], [reminderMenu, root.querySelector('#ev-reminder-field')], [repeatMenu, repeatBtn]].forEach(([menu, btn]) => {
          if (!menu.classList.contains('hidden') && !menu.contains(e.target) && !btn.contains(e.target)) {
            menu.classList.add('hidden');
          }
        });
      });

      // Local to this viewer, not a field on the event itself -- see
      // Store.eventColorFor. Falls back to a birthday/holiday stub's own
      // color (see birthdayHolidayStub) so first-time enrichment still
      // starts pre-filled with that birthday/holiday's usual color.
      let colorVal = initialColorVal;
      const colorBtn = root.querySelector('#ev-color-btn');
      const colorDot = root.querySelector('#ev-color-dot');
      const colorClearBtn = root.querySelector('#ev-color-clear');
      const colorSwatch = root.querySelector('#ev-color-swatch');
      function refreshColorBtn() {
        colorDot.style.background = colorVal || 'transparent';
        colorDot.style.border = colorVal ? 'none' : '1.5px solid var(--border-strong)';
        colorBtn.classList.toggle('placeholder', !colorVal);
        colorClearBtn.classList.toggle('hidden', !colorVal);
      }
      // The real <input type="color"> sits invisibly on top of the button
      // itself (.color-field-wrap/.color-input-overlay, same pattern as the
      // avatar color pickers in settings.js) so the tap lands on the native
      // control directly -- iOS Safari doesn't reliably honor a synthetic
      // click() forwarded from a separate button. The separate small "x"
      // clears it back to automatic (category/owner) coloring, since
      // there's no other way to un-set a color once picked now that it's
      // independent of category.
      colorSwatch.addEventListener('input', () => {
        colorVal = colorSwatch.value;
        refreshColorBtn();
      });
      colorClearBtn.addEventListener('click', e => {
        e.stopPropagation();
        colorVal = null;
        refreshColorBtn();
      });

      let endsDateVal = type === 'recurring' && event && event.recurrence.until ? event.recurrence.until : null;
      function refreshEndsDateBtn() {
        endsDateBtn.querySelector('.tf-text').textContent = endsDateVal ? formatDateShort(endsDateVal) : 'Pick end date';
        endsDateBtn.classList.toggle('placeholder', !endsDateVal);
      }
      refreshEndsDateBtn();
      endsDateBtn.addEventListener('click', () => {
        openDatePicker(endsDateVal || dateVal, null, picked => {
          endsDateVal = picked;
          refreshEndsDateBtn();
        }, { single: true });
      });

      if (type === 'recurring' && event) {
        if (event.recurrence.until) { endsType.value = 'on'; }
        else if (event.recurrence.count) { endsType.value = 'after'; endsCount.value = event.recurrence.count; }
      }

      let customDatesVal = type === 'custom' && event ? (event.dates || []).slice() : [];
      function refreshCustomDatesBtn() {
        const text = customDatesBtn.querySelector('.tf-text');
        text.textContent = customDatesVal.length ? customDatesVal.slice().sort().map(formatDateNumeric).join(', ') : 'No dates yet';
        customDatesBtn.classList.toggle('placeholder', !customDatesVal.length);
      }
      refreshCustomDatesBtn();
      customDatesBtn.addEventListener('click', () => {
        // Anchors to the event's own currently-set date (not today) so the
        // picker opens already showing that month -- matches Copy's picker
        // below. Without this it always opened on the real-world current
        // month regardless of which month the event itself is in, forcing
        // a manual scroll every time they didn't happen to match.
        openMultiDatePicker(customDatesVal, picked => {
          customDatesVal = picked;
          refreshCustomDatesBtn();
        }, dateVal);
      });

      function refreshRepeatUI() {
        const showEnds = repeatVal !== 'single' && repeatVal !== 'custom';
        const isRepeating = repeatVal !== 'single';
        repeatBtn.classList.toggle('icon-only', isRepeating);
        repeatBtn.querySelector('.tf-text').classList.toggle('hidden', isRepeating);
        repeatBtn.classList.toggle('placeholder', !isRepeating);
        repeatBtn.classList.toggle('active', isRepeating);
        repeatBtn.title = repeatVal === 'custom-interval'
          ? `Repeat: Every ${intervalN.value || '?'} ${intervalUnit.options[intervalUnit.selectedIndex].text}`
          : `Repeat: ${REPEAT_LABELS[repeatVal]}`;
        endsType.classList.toggle('hidden', !showEnds);
        customDatesBtn.classList.toggle('hidden', repeatVal !== 'custom');
        intervalExtra.classList.toggle('hidden', repeatVal !== 'custom-interval');
        repeatMenu.querySelectorAll('.menu-item').forEach(mi => mi.classList.toggle('selected', mi.dataset.val === repeatVal));
        refreshEndsUI();
      }
      repeatBtn.addEventListener('click', () => repeatMenu.classList.toggle('hidden'));
      repeatMenu.querySelectorAll('.menu-item').forEach(mi => {
        mi.addEventListener('click', () => {
          repeatVal = mi.dataset.val;
          repeatMenu.classList.add('hidden');
          refreshRepeatUI();
        });
      });
      intervalN.addEventListener('input', refreshRepeatUI);
      intervalUnit.addEventListener('change', refreshRepeatUI);

      function refreshEndsUI() {
        const showEnds = repeatVal !== 'single' && repeatVal !== 'custom';
        endsExtra.classList.toggle('hidden', !showEnds || endsType.value === 'never');
        endsDateBtn.classList.toggle('hidden', endsType.value !== 'on');
        endsCount.classList.toggle('hidden', endsType.value !== 'after');
      }
      endsType.addEventListener('change', refreshEndsUI);
      refreshRepeatUI();

      if (isEdit) {
        root.querySelector('#ev-delete').addEventListener('click', () => {
          if (type === 'recurring' || type === 'custom') {
            Calendar.openDeleteChoiceModal(event, dateStr);
          } else {
            Store.deleteEvent(event.id);
            closeModal();
            Calendar.render();
          }
        });
        root.querySelector('#ev-copy').addEventListener('click', () => {
          openMultiDatePicker([], picked => {
            // Carries over your own custom color (if you'd set one) to each
            // copy -- it's a per-viewer preference, not a field on the
            // original event, so it has to be copied explicitly like this
            // rather than just spreading the original event's fields.
            const myColor = Store.eventColorFor(userId, event.id);
            picked.forEach(d => {
              const newId = uid();
              if (myColor) Store.setEventColor(userId, newId, myColor);
              Store.addEvent({
                id: newId,
                title: event.title, date: d, endDate: null,
                time: event.time, endTime: event.endTime,
                ownerId: event.ownerId, participantIds: event.participantIds || [event.ownerId], category: event.category,
                visibility: event.visibility, customPeople: event.customPeople || [],
                notes: event.notes, location: event.location, attachment: event.attachment, reminders: { ...event.reminders },
                order: defaultEventOrder(event.time),
                exceptions: [], type: 'single', recurrence: null,
              });
            });
            closeModal();
            Calendar.render();
          }, event.date);
        });
      }

      root.querySelector('#ev-save').addEventListener('click', () => {
        const title = root.querySelector('#ev-title').value.trim();
        if (!title) return;
        const date = dateVal;
        const time = startTimeVal;
        const endTime = endTimeVal;
        const participantIds = Array.from(ownerMenu.querySelectorAll('input:checked')).map(i => i.value);
        if (!participantIds.length) participantIds.push(userId);
        // Editing an existing event must never reassign who owns it -- the
        // participants checklist always lists the CURRENT viewer first (see
        // Store.getKnownPeople), so deriving ownerId from "whoever's first
        // in the picker" silently handed ownership to whoever last saved
        // the event, regardless of who actually created it. That's wrong
        // both for who a shared event displays as (ownerId drives which
        // person-color it falls back to for everyone) and for edit
        // permissions going forward. Only a brand-new event still picks its
        // owner from the participant selection -- there's no prior owner to
        // preserve yet.
        const ownerId = isEdit ? event.ownerId : participantIds[0];
        // categoryVal is already a real category id, created (if new) back
        // when it was picked in the menu above -- no need to re-create/
        // ensure it exists here the way the old name-keyed system did.
        const category = categoryVal;

        const visibility = privateCb.checked ? 'private' : 'shared';
        const customPeople = [];

        const notes = root.querySelector('#ev-notes').value.trim() || null;
        const location = root.querySelector('#ev-location').value.trim() || null;
        const endDate = (throughVal && throughVal > date) ? throughVal : null;
        // The repeat settings as currently set in the editor, anchored to
        // `anchor` (the event's start date). minDate, when given, drops any
        // custom dates before it -- used when only the "future" half of a
        // series is being split off into its own event.
        const repeatFields = (anchor, minDate) => {
          if (repeatVal === 'single') return { type: 'single', recurrence: null };
          if (repeatVal === 'custom') {
            const dates = Array.from(new Set([anchor, ...customDatesVal.filter(d => !minDate || d >= minDate)])).sort();
            return { type: 'custom', dates, recurrence: null };
          }
          const freq = repeatVal === 'custom-interval' ? intervalUnit.value : repeatVal;
          const interval = repeatVal === 'custom-interval' ? Math.max(1, parseInt(intervalN.value, 10) || 1) : 1;
          const rule = { freq, interval, until: null, count: null };
          if (endsType.value === 'on' && endsDateVal) rule.until = endsDateVal;
          if (endsType.value === 'after' && endsCount.value) rule.count = parseInt(endsCount.value, 10);
          return { type: 'recurring', recurrence: rule };
        };

        // Whole event (or a brand-new one) -- the original behavior.
        const saveAll = () => {
          const eventId = event ? event.id : uid();
          // Custom color is local to this viewer (see Store.eventColorFor),
          // not a field on the shared event document.
          Store.setEventColor(userId, eventId, colorVal);
          let newEvent = {
            id: eventId,
            title, date, endDate, time, endTime, ownerId, participantIds, category, visibility, customPeople,
            notes, location, attachment: attachmentVal,
            order: event ? event.order : defaultEventOrder(time),
            exceptions: event ? (event.exceptions || []) : [],
            // Pointer back to the originating birthday record (see
            // birthdayHolidayStub) so the gift-ideas note -- which lives only in
            // that local birthday record, never here -- can still be found on
            // later edits. addEvent overwrites the whole document, so this must
            // be carried forward explicitly or it's silently dropped on first save.
            birthdayId: event ? (event.birthdayId || null) : null,
          };
          // Reminders already saved live via setMyReminder as they're changed
          // (see above) -- only set the initial map here for a brand-new event,
          // where there's no risk yet of clobbering anyone else's setting.
          if (!isEdit) newEvent.reminders = reminderVals.length ? { [userId]: toStoredReminders(reminderVals) } : {};

          Object.assign(newEvent, repeatFields(date));

          if (isEdit) Store.updateEvent(event.id, newEvent);
          else Store.addEvent(newEvent);

          closeModal();
          Calendar.render();
        };

        // Editing ONE occurrence of a repeating event: 'one' pulls just that
        // occurrence out of the series into its own standalone event, and
        // 'future' ends the series just before it and starts a new one from
        // it. Either way the original series keeps everything before (and,
        // for 'one', after) untouched.
        const saveScoped = scope => {
          const fresh = Store.getEvents().find(e => e.id === event.id) || event;
          const newId = uid();
          // Where the split-off event lands: the occurrence you tapped, unless
          // you deliberately picked a different date in the editor (its date
          // field shows the series' START date, so an untouched one must NOT
          // be used here). A multi-day event keeps its original length.
          const spanDays = fresh.endDate ? Math.round((parseISO(fresh.endDate) - parseISO(fresh.date)) / 86400000) : 0;
          const newDate = dateTouched ? date : dateStr;
          const newEnd = dateTouched ? endDate : (spanDays > 0 ? formatISO(addToDate(parseISO(dateStr), 'daily', spanDays)) : null);
          Store.setEventColor(userId, newId, colorVal);
          const newEvent = {
            id: newId,
            title, date: newDate, endDate: newEnd, time, endTime, ownerId, participantIds, category, visibility, customPeople,
            notes, location, attachment: attachmentVal,
            order: eventOrderForDate(fresh, dateStr),
            exceptions: [],
            // Copied from the live event (setMyReminder writes straight to it
            // as reminders are picked) so everyone's existing reminders carry
            // over to the split-off event too.
            reminders: { ...(fresh.reminders || {}) },
            birthdayId: null,
          };

          if (scope === 'one') {
            newEvent.type = 'single';
            newEvent.recurrence = null;
            if (fresh.type === 'custom') {
              const remaining = (fresh.dates || []).filter(d => d !== dateStr);
              if (remaining.length) Store.updateEvent(fresh.id, { dates: remaining });
              else Store.deleteEvent(fresh.id);
            } else {
              Store.updateEvent(fresh.id, { exceptions: [...(fresh.exceptions || []), dateStr] });
            }
          } else {
            Object.assign(newEvent, repeatFields(newDate, fresh.type === 'custom' ? dateStr : null));
            if (fresh.type === 'custom') {
              const past = (fresh.dates || []).filter(d => d < dateStr);
              if (past.length) Store.updateEvent(fresh.id, { dates: past });
              else Store.deleteEvent(fresh.id);
            } else {
              const orig = fresh.recurrence;
              // A count ("ends after N") is a total for the whole series, so
              // the new half only gets whatever's left after the occurrences
              // already used up before the split -- unless you changed it here.
              const rule = newEvent.recurrence;
              if (newEvent.type === 'recurring' && rule.count && orig.count === rule.count
                  && (orig.freq === rule.freq) && ((orig.interval || 1) === (rule.interval || 1))) {
                let before = 0;
                let cur = parseISO(fresh.date);
                const stop = parseISO(dateStr);
                while (cur < stop && before < 3000) {
                  before++;
                  cur = addToDate(cur, orig.freq, orig.interval || 1);
                }
                rule.count = Math.max(1, rule.count - before);
              }
              if (!dateTouched) newEvent.exceptions = (fresh.exceptions || []).filter(d => d > dateStr);
              // The day before the tapped occurrence is always past the last
              // earlier one, no matter how the series steps (weekly, monthly...).
              const dayBefore = formatISO(addToDate(parseISO(dateStr), 'daily', -1));
              Store.updateEvent(fresh.id, { recurrence: { ...orig, until: dayBefore, count: null } });
            }
          }
          Store.addEvent(newEvent);

          closeModal();
          Calendar.render();
        };

        const canScope = isEdit && (event.type === 'recurring' || event.type === 'custom') && dateStr
          && expandOccurrences(event, dateStr, dateStr).includes(dateStr);
        if (!canScope) { saveAll(); return; }
        const firstOccurrence = event.type === 'custom'
          ? [...(event.dates || [])].sort()[0] === dateStr
          : dateStr <= event.date;
        Calendar.openEditScopeModal(!firstOccurrence, scope => (scope === 'all' ? saveAll() : saveScoped(scope)));
      });
    });
  },

  // Layered ON TOP of the open editor (appended to #modal-root, not swapped
  // in via openModal) so backing out leaves the editor and everything typed
  // into it exactly as it was.
  openEditScopeModal(showFuture, onChoose) {
    const root = document.getElementById('modal-root');
    const overlay = document.createElement('div');
    overlay.className = 'modal-backdrop';
    overlay.id = 'scope-backdrop';
    overlay.style.zIndex = '70';
    overlay.innerHTML = `
      <div class="modal-sheet">
        <div class="modal-header"><h2>Edit repeating event</h2><button class="modal-close" id="sc-close">${icon('x')}</button></div>
        <p class="muted">This event repeats. Apply your changes to:</p>
        <div class="btn-row" style="flex-direction:column;">
          <button class="btn" id="sc-one">Just this one</button>
          ${showFuture ? '<button class="btn" id="sc-future">This and future</button>' : ''}
          <button class="btn btn-primary" id="sc-all">All events</button>
        </div>
      </div>
    `;
    root.appendChild(overlay);
    applyIcons(overlay);
    const dismiss = () => overlay.remove();
    overlay.addEventListener('click', e => { if (e.target === overlay) dismiss(); });
    overlay.querySelector('#sc-close').addEventListener('click', dismiss);
    const choose = scope => { dismiss(); onChoose(scope); };
    overlay.querySelector('#sc-one').addEventListener('click', () => choose('one'));
    const futureBtn = overlay.querySelector('#sc-future');
    if (futureBtn) futureBtn.addEventListener('click', () => choose('future'));
    overlay.querySelector('#sc-all').addEventListener('click', () => choose('all'));
  },

  openDeleteChoiceModal(event, occurrenceDate) {
    const body = `
      <div class="modal-header"><h2>Delete event</h2><button class="modal-close" id="dc-close">${icon('x')}</button></div>
      <p class="muted">This event repeats. What do you want to delete?</p>
      <div class="btn-row" style="flex-direction:column;">
        <button class="btn" id="dc-one">Just this one</button>
        <button class="btn" id="dc-future">This and future</button>
        <button class="btn btn-danger" id="dc-all">Entire series</button>
      </div>
    `;
    openModal(body, root => {
      root.querySelector('#dc-close').addEventListener('click', closeModal);
      root.querySelector('#dc-one').addEventListener('click', () => {
        if (event.type === 'custom') {
          Store.updateEvent(event.id, { dates: (event.dates || []).filter(d => d !== occurrenceDate) });
        } else {
          Store.updateEvent(event.id, { exceptions: [...(event.exceptions || []), occurrenceDate] });
        }
        closeModal();
        Calendar.render();
      });
      root.querySelector('#dc-future').addEventListener('click', () => {
        if (event.type === 'custom') {
          Store.updateEvent(event.id, { dates: (event.dates || []).filter(d => d < occurrenceDate) });
        } else {
          const untilDate = addToDate(parseISO(occurrenceDate), event.recurrence.freq, -(event.recurrence.interval || 1));
          Store.updateEvent(event.id, { recurrence: { ...event.recurrence, until: formatISO(untilDate), count: null } });
        }
        closeModal();
        Calendar.render();
      });
      root.querySelector('#dc-all').addEventListener('click', () => {
        Store.deleteEvent(event.id);
        closeModal();
        Calendar.render();
      });
    });
  },
};

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// ---- Wishwell panel ----
// The "<name>'s wishlist" button on a birthday opens Wishwell (a separate app on
// the same site) inside a tall panel, straight to that person's list. iPhone
// can't jump from one Home Screen app to another, so this keeps you here.
// Sign in to Wishwell once inside the panel; it remembers you after that.
const WISHWELL_URL = 'https://glaynebrown.github.io/wishwell/';
function openWishlist(name) {
  const url = WISHWELL_URL + '?embed=1#/find/' + encodeURIComponent(name);
  openModal(`
    <div class="wishlist-head">
      <h2>${escapeHTML(name)}'s wishlist</h2>
      <button class="modal-close" id="wl-close" aria-label="Close">${icon('x')}</button>
    </div>
    <iframe class="wishlist-frame" src="${url}" title="${escapeAttr(name)}'s wishlist"></iframe>
  `, root => {
    root.querySelector('.modal-sheet').classList.add('wishlist-sheet');
    root.querySelector('#wl-close').addEventListener('click', closeModal);
  });
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-wishlist]');
  if (b) { e.preventDefault(); openWishlist(b.dataset.wishlist); }
});
