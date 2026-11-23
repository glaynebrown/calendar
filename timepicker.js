const TP_ROW_HEIGHT = 44;
const TP_VISIBLE_ROWS = 5;
const TP_PAD = (TP_ROW_HEIGHT * TP_VISIBLE_ROWS - TP_ROW_HEIGHT) / 2;

// Settings -> Calendar -> "Military time" (each person's own choice,
// saved on their account so reminder notifications follow it too).
function useMilitaryTime() {
  const me = typeof Store !== 'undefined' && Store.getAccount ? Store.getAccount(Store.getCurrentUserId()) : null;
  return !!(me && me.militaryTime);
}

// Shows a 'HH:MM' time the way this person likes it: "3:00 PM", or "15:00"
// with Military time on. (Kept its old name -- it's used everywhere.)
function formatTime12(hhmm) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  if (useMilitaryTime()) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

// Same, for a moment in time (e.g. when someone tapped Got it).
function formatClock(ms) {
  const d = new Date(ms);
  return formatTime12(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
}

function to24Hour(h12, minute, ampm) {
  let h = h12 % 12;
  if (ampm === 'PM') h += 12;
  return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// Repeating the value list several times (for loop columns) gives room to
// scroll several screens in either direction before ever visibly reaching
// an edge; tpSetupColumn re-centers back into the middle copy, but only
// once scrolling fully settles (see the scroll listener below) -- several
// fast flicks in a row, spun without ever pausing long enough to settle,
// drain that buffer without it ever getting replenished. 5 copies (2 spare
// on each side of the middle) ran out after roughly two full spins in one
// direction; a much larger number makes that practically unreachable for
// any real flicking session while costing nothing at runtime (setup-time
// DOM creation only -- the fade-repaint work per scroll tick is already
// bounded to a small window regardless of how many copies exist).
const TP_LOOP_COPIES = 41;

function tpBuildColumn(id, items, loop) {
  const rendered = loop ? Array(TP_LOOP_COPIES).fill(items).flat() : items;
  return `<div class="tp-col" id="${id}">${rendered.map(v => `<div class="tp-item">${v}</div>`).join('')}</div>`;
}

// loop: wraps the column so scrolling past either end continues around
// (12 -> 1, 59 -> 00) instead of stopping dead. Implemented by rendering
// the value list repeated (see tpBuildColumn) and, once scrolling settles,
// silently jumping back to the equivalent row in the middle copy -- an
// un-animated scrollTop assignment, invisible since every copy renders the
// same values at the same relative position, so nothing visibly moves.
function tpSetupColumn(col, realCount, initialIndex, onSettle, loop) {
  const totalCount = loop ? realCount * TP_LOOP_COPIES : realCount;
  const middleOffset = loop ? realCount * Math.floor(TP_LOOP_COPIES / 2) : 0;
  let current = middleOffset + initialIndex;
  col.scrollTop = current * TP_ROW_HEIGHT;

  // Only the handful of items within 2 rows of the old and new center ever
  // have a distinct opacity/weight (anything farther is uniformly at the
  // faintest step) -- rewriting every child's style on every scroll tick
  // was the actual cause of the choppy scroll, especially on the 300-item
  // (60 minutes x 5 looped copies) minutes column. Only touch that bounded
  // window instead.
  function refreshFade(prevCurrent) {
    const lo = Math.max(0, Math.min(current, prevCurrent) - 2);
    const hi = Math.min(col.children.length - 1, Math.max(current, prevCurrent) + 2);
    for (let i = lo; i <= hi; i++) {
      const item = col.children[i];
      const dist = Math.abs(i - current);
      item.style.opacity = dist === 0 ? '1' : dist === 1 ? '0.55' : dist === 2 ? '0.3' : '0.15';
      item.style.fontWeight = dist === 0 ? '500' : '400';
    }
  }
  refreshFade(current);

  // Click any visible value to jump straight to it, instead of only scrolling.
  Array.from(col.children).forEach((item, i) => {
    item.addEventListener('click', () => {
      col.scrollTo({ top: i * TP_ROW_HEIGHT, behavior: 'smooth' });
    });
  });

  let settleTimer = null;
  let recenterTimer = null;
  col.addEventListener('scroll', () => {
    const idx = Math.max(0, Math.min(totalCount - 1, Math.round(col.scrollTop / TP_ROW_HEIGHT)));
    if (idx !== current) { const prev = current; current = idx; refreshFade(prev); }
    clearTimeout(settleTimer);
    // A pending recenter is a plain, un-animated scrollTop jump (see below)
    // timed for well after the *previous* settle -- if a new scroll (a
    // second flick right after the first) starts before that timer fires,
    // it's now aimed at a position that's stale relative to whatever the
    // user is actively doing, and firing anyway yanks the column mid-
    // gesture. Cancel it here, same as settleTimer, so only a genuinely
    // idle column ever gets silently recentered.
    clearTimeout(recenterTimer);
    settleTimer = setTimeout(() => {
      const settledIdx = Math.max(0, Math.min(totalCount - 1, Math.round(col.scrollTop / TP_ROW_HEIGHT)));
      // Instant, not smooth -- current/refreshFade/onSettle below all treat
      // settledIdx as already-arrived-at truth the moment this line runs.
      // A smooth scrollTo here used to make that a lie for the length of
      // its animation: if a new touch interrupted it mid-flight (exactly
      // what a quick swipe away from the column does), the real scroll
      // position froze partway there while the bold/highlighted item had
      // already jumped to the finish line, leaving the highlight visibly
      // one row off from where the column actually sat until some later
      // scroll event happened to correct it.
      col.scrollTop = settledIdx * TP_ROW_HEIGHT;
      const prevSettle = current;
      current = settledIdx;
      refreshFade(prevSettle);
      const realIdx = settledIdx % realCount;
      onSettle(realIdx);

      if (loop) {
        recenterTimer = setTimeout(() => {
          const recentered = middleOffset + realIdx;
          if (recentered !== current) {
            col.scrollTop = recentered * TP_ROW_HEIGHT;
            const prevRecenter = current;
            current = recentered;
            refreshFade(prevRecenter);
          }
        }, 350);
      }
    }, 120);
  }, { passive: true });

  return { getIndex: () => (loop ? current % realCount : current) };
}

// currentValue: 'HH:MM' 24h string or null. onConfirm(value) called with 'HH:MM' or null (cleared).
function openTimePicker(currentValue, dateLabel, onConfirm) {
  const now = new Date();
  const military = useMilitaryTime();
  let h24 = currentValue ? parseInt(currentValue.split(':')[0], 10) : now.getHours();
  let min = currentValue ? parseInt(currentValue.split(':')[1], 10) : Math.round(now.getMinutes() / 5) * 5 % 60;
  let ampmVal = h24 >= 12 ? 'PM' : 'AM';
  let h12Val = h24 % 12 === 0 ? 12 : h24 % 12;

  // Military time: one 00-23 hour wheel and no AM/PM wheel.
  const hours = military
    ? Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
    : Array.from({ length: 12 }, (_, i) => i + 1);
  const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));
  const ampms = ['AM', 'PM'];
  const value = () => (military
    ? `${String(h24).padStart(2, '0')}:${String(min).padStart(2, '0')}`
    : to24Hour(h12Val, min, ampmVal));

  const overlay = document.createElement('div');
  overlay.className = 'time-picker-overlay';
  overlay.innerHTML = `
    <div class="time-picker-sheet">
      <div class="time-picker-handle"></div>
      <div class="time-picker-title" id="tp-title">${dateLabel ? dateLabel + ' – ' : ''}${formatTime12(value())}</div>
      <div class="time-picker-columns">
        <div class="tp-highlight-band"></div>
        ${tpBuildColumn('tp-hour', hours, true)}
        ${tpBuildColumn('tp-min', minutes, true)}
        ${military ? '' : tpBuildColumn('tp-ampm', ampms)}
      </div>
      <div class="btn-row" style="padding:0 16px;">
        <button type="button" class="btn" id="tp-clear">Clear</button>
        <button type="button" class="btn btn-primary" id="tp-confirm">Confirm</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const title = overlay.querySelector('#tp-title');
  function refreshTitle() {
    title.textContent = `${dateLabel ? dateLabel + ' – ' : ''}${formatTime12(value())}`;
  }

  const hourCol = overlay.querySelector('#tp-hour');
  const minCol = overlay.querySelector('#tp-min');

  if (military) {
    tpSetupColumn(hourCol, hours.length, h24, idx => { h24 = idx; refreshTitle(); }, true);
  } else {
    tpSetupColumn(hourCol, hours.length, h12Val - 1, idx => { h12Val = hours[idx]; refreshTitle(); }, true);
    const ampmCol = overlay.querySelector('#tp-ampm');
    tpSetupColumn(ampmCol, ampms.length, ampmVal === 'AM' ? 0 : 1, idx => { ampmVal = ampms[idx]; refreshTitle(); });
  }
  tpSetupColumn(minCol, minutes.length, min, idx => { min = idx; refreshTitle(); }, true);

  function close() {
    overlay.remove();
  }
  overlay.addEventListener('click', e => {
    if (e.target === overlay) close();
  });
  overlay.querySelector('#tp-confirm').addEventListener('click', () => {
    onConfirm(value());
    close();
  });
  overlay.querySelector('#tp-clear').addEventListener('click', () => {
    onConfirm(null);
    close();
  });
}
