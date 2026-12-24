// ============================================================
// app.js — Todo List
//
// Views:
//   homepage     → list of lists, each showing 2 nearest tasks
//   list-view    → tasks inside one list
//   timeline-view → ALL tasks across ALL lists, sorted by period
//
// New Firestore fields on tasks:
//   deadline          : string|null   "YYYY-MM-DD"
//   plannedPeriod     : string|null   one of PERIODS keys
//   plannedPeriodUntil: number|null   ms timestamp when period expires
//   overdue           : boolean       auto-advanced past its period
// ============================================================

import {
  STUDY_UNITS, isStudyList, isMaterial, paceOnOf, phasesOf, todayKey, computePlan, poolStatus,
  withProgress, isStudyFinished, buildStudyCard, studySummary, renderStudyDetail, shortDate, todayGoal, buildStudyRow,
} from './study.js';
import { isTracker, buildTracker, trackerSummary, openTrackerItem, fillLevelFields, readLevelFields } from './tracker.js';

const db = firebase.firestore();

db.enablePersistence({ synchronizeTabs: true })
  .catch(err => {
    if (err.code === 'failed-precondition') console.warn('Persistenza non attiva: più tab aperte');
    if (err.code === 'unimplemented') console.warn('Browser non supportato');
  });
// ============================================================
// PERIODS
// ============================================================

// Read a CSS variable from :root, fall back to a provided value
function cssVar(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name);
    return (v || '').trim() || fallback;
  } catch (e) {
    return fallback;
  }
}
const PERIODS = [
  { key: 'oggi',               label: 'Oggi',               color: cssVar('--c15', '#CE2D4F'), getEnd: () => endOfDay(new Date()),                                         getStart: () => startOfDayMs(new Date()) },
  { key: 'domani',             label: 'Domani',             color: cssVar('--c12', '#F36B7E'), getEnd: () => endOfDay(addDays(new Date(), 1)),                             getStart: () => startOfDayMs(addDays(new Date(), 1)) },
  { key: 'questa_settimana',   label: 'Questa settimana',   color: cssVar('--c11', '#FF98A9'), getEnd: () => endOfWeek(new Date()),                                        getStart: () => startOfWeekMs(new Date()) },
  { key: 'prossima_settimana', label: 'Prossima settimana', color: cssVar('--c9',  '#DB5ABA'), getEnd: () => endOfWeek(addDays(endOfWeekDate(new Date()), 1)),             getStart: () => startOfWeekMs(addDays(endOfWeekDate(new Date()), 1)) },
  { key: 'questo_mese',        label: 'Questo mese',        color: cssVar('--c6',  '#B285EC'), getEnd: () => endOfMonth(new Date()),                                       getStart: () => startOfMonthMs(new Date()) },
  { key: 'prossimo_mese',      label: 'Prossimo mese',      color: cssVar('--c5',  '#3548C0'), getEnd: () => endOfMonth(addMonths(new Date(), 1)),                         getStart: () => startOfMonthMs(addMonths(new Date(), 1)) },
  { key: 'prossimi_5_anni',    label: 'Prossimi 5 anni',    color: cssVar('--c2',  '#5C946E'), getEnd: () => endOfDay(addYears(new Date(), 5)),                            getStart: () => startOfDayMs(new Date()) },
  { key: 'prossima_vita',      label: 'Prossima vita',      color: cssVar('--c1',  '#FFF088'), getEnd: () => null,                                                         getStart: () => null },
];

// ─── DAILY RECURRING PERIOD ───────────────────────────────────
// Kept outside the PERIODS array so it never participates in
// the auto-advance chain (getEnd → null means plannedPeriodUntil
// stays null and the advance guard short-circuits).
const DAILY_PERIOD = {
  key:      'ogni_giorno',
  label:    'Ogni giorno',
  color:    '#FF0022',          // used as gradient fallback in JS; actual display via CSS class
  getEnd:   () => null,
  getStart: () => startOfDayMs(new Date()),
};

// ─── CUSTOM (USER-DEFINED) PERIODS ────────────────────────────
// Populated at runtime from Firestore (user document → customPeriods[]).
// Each entry mirrors the PERIODS structure but has isCustom: true.
let customPeriods = [];           // array of period objects (with getEnd/getStart)
let unsubscribeCustomPeriods = null;
let frequentTasks = [];           // [{key, name}] — task salvati per riuso rapido, non ricorrenze fisse

// ─── HABIT TRACKER PANEL — stato del mini-calendario nella scheda task ──
let habitPanelState = { taskId: null, listId: null, entries: [], year: 0, month: 0, mode: 'done' };

/**
 * Convert a raw Firestore custom-period record into a live period object
 * compatible with the rest of the PERIODS API.
 *   type 'weekly'                → finestra settimanale (es. "Weekend")
 *   type 'once'                  → date fisse (es. "Viaggio a Roma")
 *   type 'once' + repeatYearly   → stesse date ogni anno (es. "Estate prossima")
 */
function buildCustomPeriodObj(p) {
  if (p.type === 'weekly') {
    const startDow = p.startDow != null ? p.startDow : 6; // default Sab
    const endDow   = p.endDow   != null ? p.endDow   : 0; // default Dom
    return {
      key:      p.key,
      label:    p.name,
      color:    p.color || '#6F8FE3',
      isCustom: true,
      type:     'weekly',
      startDow,
      endDow,
      getEnd:   () => weeklyWindowEndMs(startDow, endDow),
      getStart: () => weeklyWindowStartMs(startDow, endDow),
    };
  }
  const obj = {
    key:          p.key,
    label:        p.name,
    color:        p.color || '#6F8FE3',
    isCustom:     true,
    type:         'once',
    repeatYearly: !!p.repeatYearly,
    endDate:      p.endDate   || null,
    startDate:    p.startDate || null,
  };
  if (p.repeatYearly && p.endDate) {
    // Periodo annuale: ogni volta si usa l'occorrenza "valida" (vedi yearlyOccurrence)
    obj.getEnd   = () => { const o = yearlyOccurrence(p.startDate, p.endDate); return o ? o.end   : null; };
    obj.getStart = () => { const o = yearlyOccurrence(p.startDate, p.endDate); return o ? o.start : null; };
    return obj;
  }
  obj.getEnd = () => {
    if (!p.endDate) return null;
    const [y, m, d] = p.endDate.split('-').map(Number);
    return endOfDay(new Date(y, m - 1, d));
  };
  obj.getStart = () => {
    if (!p.startDate) return null;
    const [y, m, d] = p.startDate.split('-').map(Number);
    return startOfDayMs(new Date(y, m - 1, d));
  };
  return obj;
}

// ─── LOGICA COMUNE DEI PERIODI (ordinamento + scalata) ────────
// Periodi standard verso cui un task può "scalare" quando la sua fine si avvicina.
// "Prossimo mese" è escluso di proposito: un periodo personalizzato come
// "Estate prossima" (1 lug–31 ago) resta tale anche il 1 luglio, e passa a
// "Questo mese" solo quando finisce entro il mese corrente.
const CASCADE_KEYS = ['oggi', 'domani', 'questa_settimana', 'prossima_settimana', 'questo_mese'];
const PINNED_KEYS  = ['oggi', 'domani'];                      // sempre in cima
const TAIL_KEYS    = ['prossimi_5_anni', 'prossima_vita'];    // sempre in fondo

/**
 * Chiave del periodo standard più breve che contiene `endMs`
 * (quello che finisce per primo, ma non prima di endMs).
 * Una fine già passata o di oggi → 'oggi'. Null se nessun periodo ammesso la contiene.
 */
function standardKeyForEnd(endMs, allowedKeys) {
  if (endMs == null) return null;
  if (endMs <= endOfDay(new Date())) return 'oggi';
  let best = null, bestEnd = Infinity;
  PERIODS.forEach(p => {
    if (allowedKeys && !allowedKeys.includes(p.key)) return;
    const e = p.getEnd();
    if (e === null || e < endMs) return;
    if (e < bestEnd) { best = p.key; bestEnd = e; } // a parità vince l'indice più basso
  });
  return best;
}

/** Periodo standard in cui un periodo personalizzato che finisce a endMs deve già scalare (o null). */
function cascadeTargetForEnd(endMs) {
  return standardKeyForEnd(endMs, CASCADE_KEYS);
}

/**
 * Occorrenza "valida" di un periodo annuale: la prima (quest'anno o i successivi)
 * che non è ancora finita e che non è già "scalata" in un periodo standard breve.
 * Es. "Estate" 1 lug–31 ago:
 *   13 mag / 1 lug → quest'anno   ·   2 ago / 30 ago → l'anno prossimo
 */
function yearlyOccurrence(startIso, endIso) {
  const [, sm, sd] = (startIso || endIso).split('-').map(Number);
  const [, em, ed] = endIso.split('-').map(Number);
  const wraps = (em * 100 + ed) < (sm * 100 + sd); // es. 20 dic → 6 gen
  const ref = new Date();
  const now = ref.getTime();
  for (let y = ref.getFullYear() - 1; y <= ref.getFullYear() + 2; y++) {
    const start = startOfDayMs(new Date(y, sm - 1, sd));
    const end   = endOfDay(new Date(wraps ? y + 1 : y, em - 1, ed));
    if (end < now) continue;
    if (cascadeTargetForEnd(end) !== null) continue;
    return { start, end };
  }
  return null;
}

/**
 * Posizione di ogni periodo, dal più vicino al più lontano:
 *  • Oggi e Domani sempre per primi; Prossimi 5 anni e Prossima vita sempre per ultimi.
 *  • Gli altri standard in ordine di fine (es. a fine mese "Questo mese" precede "Prossima settimana").
 *  • Personalizzati non ancora iniziati → prima del primo periodo standard che inizia
 *    insieme o dopo di loro (il 30 giu "Estate" 1 lug–31 ago viene prima di "Prossimo mese").
 *  • Personalizzati già in corso → in base alla fine.
 *  • Settimanali (es. weekend) → subito dopo "Questa settimana".
 */
let _periodRankCache = { stamp: null, src: null, map: null };

function computePeriodRanks() {
  const stamp = new Date().toDateString();
  if (_periodRankCache.map && _periodRankCache.stamp === stamp && _periodRankCache.src === customPeriods) {
    return _periodRankCache.map;
  }
  const byKey  = k => PERIODS.find(p => p.key === k);
  const middle = PERIODS
    .filter(p => !PINNED_KEYS.includes(p.key) && !TAIL_KEYS.includes(p.key))
    .map((p, i) => ({ p, i, end: p.getEnd() }))
    .sort((a, b) => (a.end - b.end) || (a.i - b.i))
    .map(x => x.p);
  const ordered = [...PINNED_KEYS.map(byKey), ...middle, ...TAIL_KEYS.map(byKey)].filter(Boolean);

  const map = new Map();
  ordered.forEach((p, i) => map.set(p.key, i * 10));
  const tailRank = map.has(TAIL_KEYS[0]) ? map.get(TAIL_KEYS[0]) : ordered.length * 10;
  const now = Date.now();

  const placed = customPeriods.map(cp => {
    let base, anchor;
    if (cp.type === 'weekly') {
      base   = (map.get('questa_settimana') ?? tailRank) + 6; // subito dopo "Questa settimana"
      anchor = cp.getEnd() || 0;
    } else {
      const start = cp.getStart ? cp.getStart() : null;
      const end   = cp.getEnd   ? cp.getEnd()   : null;
      let target;
      if (start !== null && start > now) {
        target = middle.find(p => { const s = p.getStart(); return s !== null && s >= start; });
        anchor = start;
      } else {
        target = end !== null ? middle.find(p => p.getEnd() > end) : null;
        anchor = end !== null ? end : Infinity;
      }
      base = target ? map.get(target.key) : tailRank;
    }
    return { cp, base, anchor };
  }).sort((a, b) => (a.base - b.base) || (a.anchor - b.anchor));

  let lastBase = null, n = 0;
  placed.forEach(({ cp, base }) => {
    n = base === lastBase ? n + 1 : 0;
    lastBase = base;
    map.set(cp.key, base - 5 + n * 0.01);
  });

  _periodRankCache = { stamp, src: customPeriods, map };
  return map;
}

function periodRank(key) {
  if (key === 'ogni_giorno') key = 'oggi';
  const r = computePeriodRanks().get(key);
  return r === undefined ? 99990 : r;
}

/** Tutti i periodi (standard + personalizzati) nell'ordine corretto. */
function orderedPeriods() {
  return [...PERIODS, ...customPeriods].sort((a, b) => periodRank(a.key) - periodRank(b.key));
}

// ─── RECURRING TASK HELPERS ───────────────────────────────────

const DAY_NAMES_SHORT  = ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'];
const MONTHS_IT_SHORT  = ['gen','feb','mar','apr','mag','giu','lug','ago','set','ott','nov','dic'];
const MONTHS_IT_FULL   = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno',
                           'Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'];

/**
 * Fixed badge color per recurrence type — never changes regardless of period slot.
 * weekly  → c11 (rosa chiaro)
 * monthly → c6  (indaco)
 * yearly  → c3  (azzurro)
 * daily / custom → c15 (rosso)
 */
function getRecurrenceColor(type) {
  switch (type) {
    case 'weekly':  return cssVar('--c11', '#FF98A9');
    case 'monthly': return cssVar('--c6',  '#7C6ED8');
    case 'yearly':  return cssVar('--c3',  '#A1BEF8');
    default:        return cssVar('--c15', '#FF0022'); // daily / custom
  }
}

function isRecurringTask(task) {
  return !!(task.recurrence && task.recurrence.type);
}

/**
 * For "weekly" type, rec.days = INCLUDED weekdays (0=Sun…6=Sat).
 * Empty array means ALL 7 days.
 * Returns true if `dayOfWeek` is a scheduled day.
 */
function isScheduledWeeklyDay(rec, dayOfWeek) {
  if (!rec.days || rec.days.length === 0) return true; // all days
  return rec.days.includes(dayOfWeek);
}

/**
 * For "weekly" recurrence: the period slot depends on what day TODAY is.
 *  - Sunday (0)  → 'oggi'
 *  - Saturday (6) → 'domani'
 *  - Mon–Fri     → 'questa_settimana'
 * If today is NOT a scheduled day, look ahead to the next scheduled day
 * and return the appropriate slot for that day.
 */
function getWeeklyPeriodKey(rec) {
  const today = new Date(); today.setHours(0,0,0,0);
  // Find next scheduled day (starting today)
  for (let i = 0; i < 7; i++) {
    const d = new Date(today); d.setDate(today.getDate() + i);
    const dow = d.getDay();
    if (isScheduledWeeklyDay(rec, dow)) {
      if (i === 0) {
        // Today is scheduled: slot depends on day of week
        if (dow === 0) return 'oggi';         // Sunday
        if (dow === 6) return 'domani';       // Saturday
        return 'questa_settimana';            // Mon–Fri
      }
      // Next occurrence is i days ahead
      if (i === 1) return 'domani';
      if (i <= 7)  return 'questa_settimana';
      return 'prossima_settimana';
    }
  }
  return 'questa_settimana';
}

/** Find the N-th occurrence of `weekday` (0=Sun) in `year`/`month` (0-indexed), on or after `onOrAfter` date. */
function findNthWeekdayInMonth(year, month, weekday, nth, onOrAfter) {
  let count = 0;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const d = new Date(year, month, day);
    if (d.getDay() === weekday) {
      count++;
      if (count === nth) {
        if (!onOrAfter || d >= onOrAfter) return d;
        return null; // Exists but is before onOrAfter
      }
    }
  }
  return null;
}

/** Find the N-th occurrence of `weekday` in `year`, on or after `onOrAfter`. */
function findNthWeekdayOfYear(year, weekday, nth, onOrAfter) {
  let count = 0;
  const d = new Date(year, 0, 1);
  while (d.getFullYear() === year) {
    if (d.getDay() === weekday) {
      count++;
      if (count === nth) {
        if (!onOrAfter || d >= onOrAfter) return new Date(d);
        return null;
      }
    }
    d.setDate(d.getDate() + 1);
  }
  return null;
}

/**
 * Date of the NEXT occurrence of this recurrence, on or after `fromDate` (midnight local).
 */
function getNextOccurrenceDate(rec, fromDate) {
  if (!rec || !rec.type) return null;
  const d = new Date(fromDate); d.setHours(0, 0, 0, 0);

  switch (rec.type) {
    case 'daily': {
      // With optional day restriction (like old custom but stored as daily)
      if (rec.days && rec.days.length > 0) {
        for (let i = 0; i < 7; i++) {
          const c = new Date(d); c.setDate(d.getDate() + i);
          if (rec.days.includes(c.getDay())) return c;
        }
        return null;
      }
      return new Date(d); // Every day
    }

    case 'weekly': {
      for (let i = 0; i < 7; i++) {
        const c = new Date(d); c.setDate(d.getDate() + i);
        if (isScheduledWeeklyDay(rec, c.getDay())) return c;
      }
      return null;
    }

    case 'custom': {
      if (!rec.subType) {
        // Backward compat: old custom = weekday picker
        const days = rec.days && rec.days.length > 0 ? rec.days : [0,1,2,3,4,5,6];
        for (let i = 0; i < 7; i++) {
          const c = new Date(d); c.setDate(d.getDate() + i);
          if (days.includes(c.getDay())) return c;
        }
        return null;
      }

      if (rec.subType === 'monthDay') {
        const dom = rec.monthDay || d.getDate();
        let c = new Date(d.getFullYear(), d.getMonth(), dom);
        if (c.getMonth() !== d.getMonth()) c = new Date(d.getFullYear(), d.getMonth() + 1, 0);
        if (c >= d) return c;
        let nm = d.getMonth() + 1, ny = d.getFullYear();
        if (nm > 11) { nm = 0; ny++; }
        c = new Date(ny, nm, dom);
        if (c.getMonth() !== nm) c = new Date(ny, nm + 1, 0);
        return c;
      }

      if (rec.subType === 'nthWeekOfMonth') {
        const nthWeek = rec.nthWeek || 1;
        const startDay = (nthWeek - 1) * 7 + 1;
        // Try current month
        let c = new Date(d.getFullYear(), d.getMonth(), startDay);
        if (c.getMonth() === d.getMonth() && c >= d) return c;
        // Try next month
        const nm = d.getMonth() + 1 > 11 ? 0 : d.getMonth() + 1;
        const ny = d.getMonth() + 1 > 11 ? d.getFullYear() + 1 : d.getFullYear();
        c = new Date(ny, nm, startDay);
        return c.getMonth() === nm ? c : null;
      }

      if (rec.subType === 'nthWeekday') {
        const nthN    = rec.nthN  || 1;
        const nthDay  = rec.nthDay  !== undefined ? rec.nthDay  : 0;
        const scope   = rec.nthScope || 'month';
        if (scope === 'month') {
          return findNthWeekdayInMonth(d.getFullYear(), d.getMonth(), nthDay, nthN, d)
            || findNthWeekdayInMonth(
                d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear(),
                d.getMonth() === 11 ? 0 : d.getMonth() + 1,
                nthDay, nthN, null);
        }
        if (scope === 'year') {
          if (rec.nthMonth !== undefined) {
            return findNthWeekdayInMonth(d.getFullYear(), rec.nthMonth, nthDay, nthN, d)
              || findNthWeekdayInMonth(d.getFullYear() + 1, rec.nthMonth, nthDay, nthN, null);
          }
          return findNthWeekdayOfYear(d.getFullYear(), nthDay, nthN, d)
            || findNthWeekdayOfYear(d.getFullYear() + 1, nthDay, nthN, null);
        }
      }
      return null;
    }

    case 'monthly': {
      const dom = rec.monthDay || d.getDate();
      let c = new Date(d.getFullYear(), d.getMonth(), dom);
      if (c.getMonth() !== d.getMonth()) c = new Date(d.getFullYear(), d.getMonth() + 1, 0);
      if (c >= d) return c;
      let nm = d.getMonth() + 1, ny = d.getFullYear();
      if (nm > 11) { nm = 0; ny++; }
      c = new Date(ny, nm, dom);
      if (c.getMonth() !== nm) c = new Date(ny, nm + 1, 0);
      return c;
    }

    case 'yearly': {
      const month = rec.yearMonth !== undefined ? rec.yearMonth : d.getMonth();
      const day   = rec.yearDay   !== undefined ? rec.yearDay   : d.getDate();
      let c = new Date(d.getFullYear(), month, day);
      if (c.getDate() !== day) c = new Date(d.getFullYear(), month + 1, 0);
      if (c >= d) return c;
      c = new Date(d.getFullYear() + 1, month, day);
      if (c.getDate() !== day) c = new Date(d.getFullYear() + 1, month + 1, 0);
      return c;
    }
  }
  return null;
}

/**
 * Map "N days until next occurrence" to the matching PERIODS key.
 * Basato sul calendario (non sul numero di giorni): una data di martedì prossimo
 * è "Prossima settimana" anche se mancano solo 5 giorni.
 */
function periodKeyForDaysAhead(diffDays) {
  if (diffDays <= 0) return 'oggi';
  const target = endOfDay(addDays(new Date(), diffDays));
  return standardKeyForEnd(target, [...CASCADE_KEYS, 'prossimo_mese']) || 'prossimi_5_anni';
}

/**
 * Dynamically compute the PERIODS key for a recurring task based on today.
 * Weekly has special day-of-week slot logic.
 */
function getRecurrencePeriodKey(rec) {
  if (!rec || !rec.type) return null;
  // Weekly: fixed slot logic (Sun→oggi, Sat→domani, Mon-Fri→questa_settimana)
  if (rec.type === 'weekly') return getWeeklyPeriodKey(rec);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const next  = getNextOccurrenceDate(rec, today);
  if (!next) return null;
  const diffDays = Math.round((next.getTime() - today.getTime()) / 86400000);
  return periodKeyForDaysAhead(diffDays);
}

/**
 * ISO date of the START of the current recurrence "window".
 * Accepts either a rec object or a legacy type string.
 */
function getRecurrencePeriodStart(rec) {
  const now  = new Date();
  const type = (rec && typeof rec === 'object') ? rec.type : rec;
  const todayIso = toIso(now.getFullYear(), now.getMonth() + 1, now.getDate());

  if (type === 'daily') return todayIso;

  if (type === 'weekly') {
    // Start of current ISO week (Monday)
    const d = new Date(now);
    const day = d.getDay();
    const daysToMon = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + daysToMon);
    return toIso(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  if (type === 'monthly') return toIso(now.getFullYear(), now.getMonth() + 1, 1);

  if (type === 'yearly') return toIso(now.getFullYear(), 1, 1);

  if (type === 'custom') {
    if (!rec || typeof rec === 'string' || !rec.subType) return todayIso; // old custom or fallback
    if (rec.subType === 'monthDay') return toIso(now.getFullYear(), now.getMonth() + 1, 1);
    if (rec.subType === 'nthWeekOfMonth') {
      const nthWeek  = rec.nthWeek || 1;
      const startDay = Math.min((nthWeek - 1) * 7 + 1,
        new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate());
      return toIso(now.getFullYear(), now.getMonth() + 1, startDay);
    }
    if (rec.subType === 'nthWeekday') {
      if (rec.nthScope === 'year') return toIso(now.getFullYear(), 1, 1);
      return toIso(now.getFullYear(), now.getMonth() + 1, 1);
    }
    return todayIso;
  }
  return null;
}

/**
 * Whether the recurring task has already been completed during its current period.
 */
function isRecurringCompletedForPeriod(task) {
  if (isSkippedNow(task)) return true; // saltato: non è da fare (ma non è "fatto", vedi isSkippedOnly)
  if (!task.completed || !task.lastCompletedDate) return false;
  const rec = task.recurrence;
  const today = new Date();
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());

  // Weekly: per-week — completato in qualsiasi giorno della settimana corrente conta
  if (rec.type === 'weekly') {
    const weekStart = getRecurrencePeriodStart(rec); // lunedì di questa settimana
    return !!(task.lastCompletedDate && task.lastCompletedDate >= weekStart);
  }

  // Daily (new: optional day restriction): per-day
  if (rec.type === 'daily') {
    if (rec.days && rec.days.length > 0 && !rec.days.includes(today.getDay())) return true; // not scheduled
    return task.lastCompletedDate === todayIso;
  }

  // Old custom (backward compat — weekday picker): per-day
  if (rec.type === 'custom' && !rec.subType) {
    const days = rec.days && rec.days.length > 0 ? rec.days : [0,1,2,3,4,5,6];
    if (!days.includes(today.getDay())) return true;
    return task.lastCompletedDate === todayIso;
  }

  // All other types (monthly, yearly, custom with subType): per-period
  const periodStart = getRecurrencePeriodStart(rec);
  if (!periodStart) return task.completed;
  return task.lastCompletedDate >= periodStart;
}

/**
 * Human-readable label for a recurrence config.
 */
function getRecurrenceLabel(rec) {
  if (!rec || !rec.type) return '';

  if (rec.type === 'daily') {
    const days = (rec.days && rec.days.length > 0) ? [...rec.days].sort((a,b)=>a-b) : [];
    if (days.length === 0 || days.length === 7) return 'Ogni giorno';
    if (days.length === 5 && !days.includes(0) && !days.includes(6)) return 'Giorni feriali';
    if (days.length === 2 && days.includes(0) && days.includes(6)) return 'Fine settimana';
    return days.map(d => DAY_NAMES_SHORT[d]).join(', ');
  }

  if (rec.type === 'weekly') return 'Ogni settimana';

  if (rec.type === 'monthly') {
    return rec.monthDay ? `Il ${rec.monthDay} di ogni mese` : 'Ogni mese';
  }

  if (rec.type === 'yearly') {
    if (rec.yearMonth !== undefined && rec.yearDay) {
      return `Ogni ${rec.yearDay} ${MONTHS_IT_SHORT[rec.yearMonth]}`;
    }
    return 'Ogni anno';
  }

  if (rec.type === 'custom') {
    if (!rec.subType) {
      // Backward compat: old custom with weekday picker
      const days = (rec.days && rec.days.length > 0) ? [...rec.days].sort((a,b)=>a-b) : [];
      if (days.length === 0 || days.length === 7) return 'Ogni giorno';
      if (days.length === 5 && !days.includes(0) && !days.includes(6)) return 'Giorni feriali';
      if (days.length === 2 && days.includes(0) && days.includes(6)) return 'Fine settimana';
      return days.map(d => DAY_NAMES_SHORT[d]).join(', ');
    }
    if (rec.subType === 'monthDay') {
      return rec.monthDay ? `Il ${rec.monthDay} di ogni mese` : 'Personalizza';
    }
    if (rec.subType === 'nthWeekOfMonth') {
      const ordinals = ['','1ª','2ª','3ª','4ª','5ª'];
      return `${ordinals[rec.nthWeek] || 'N-esima'} settimana del mese`;
    }
    if (rec.subType === 'nthWeekday') {
      const ordinals = ['','1°','2°','3°','4°'];
      const dayNames = ['Dom','Lun','Mar','Mer','Gio','Ven','Sab'];
      const nStr  = ordinals[rec.nthN || 1] || `${rec.nthN}°`;
      const dayStr = dayNames[rec.nthDay !== undefined ? rec.nthDay : 0];
      const scope  = rec.nthScope || 'month';
      if (scope === 'month') return `${nStr} ${dayStr} del mese`;
      if (scope === 'year') {
        if (rec.nthMonth !== undefined) return `${nStr} ${dayStr} di ${MONTHS_IT_SHORT[rec.nthMonth]}`;
        return `${nStr} ${dayStr} dell'anno`;
      }
    }
    return 'Personalizza';
  }

  return '';
}

// ─── SALTA (task ricorrenti) ──────────────────────────────────
// "Salta" = per quel giorno il task non è da fare, ma non è nemmeno "fatto":
// non conta nelle statistiche, non rompe lo streak, non si perde la storia.
// Le date saltate stanno nel campo task.skippedDates (['YYYY-MM-DD', …]).

function canSkipTask(task) {
  return isRecurringTask(task) || task.plannedPeriod === 'ogni_giorno';
}

function isPerDayRecurrence(rec) {
  return !rec || rec.type === 'daily' || (rec.type === 'custom' && !rec.subType);
}

function todayIsoNow() {
  const t = new Date();
  return toIso(t.getFullYear(), t.getMonth() + 1, t.getDate());
}

/** "oggi" per le ricorrenze giornaliere, "questa volta" per settimanali/mensili/annuali */
function skipWord(task) {
  return isPerDayRecurrence(task.recurrence) ? 'oggi' : 'questa volta';
}

/** Il task è saltato adesso? (giornaliero: oggi; altri tipi: nel periodo corrente) */
function isSkippedNow(task) {
  const sk = task.skippedDates;
  if (!sk || sk.length === 0 || !canSkipTask(task)) return false;
  const todayIso = todayIsoNow();
  if (!isRecurringTask(task) || isPerDayRecurrence(task.recurrence)) return sk.includes(todayIso);
  const ps = getRecurrencePeriodStart(task.recurrence);
  return sk.some(d => d <= todayIso && (!ps || d >= ps));
}

/** Saltato e non fatto: è il caso da mostrare come "saltato" */
function isSkippedOnly(task) {
  return isSkippedNow(task) && !isCompletedToday(task);
}

/** Aggiunge/toglie un giorno saltato (iso) a un task. Aggiorna anche l'oggetto locale. */
async function setTaskSkipped(listId, task, iso, skipped) {
  const FV = firebase.firestore.FieldValue;
  await tasksRef(listId).doc(task.id).update({
    skippedDates: skipped ? FV.arrayUnion(iso) : FV.arrayRemove(iso),
  });
  const set = new Set(task.skippedDates || []);
  if (skipped) set.add(iso); else set.delete(iso);
  task.skippedDates = [...set].sort();
}

// ─── NON FATTO / SCADUTO ──────────────────────────────────────
// Per i task non ricorrenti: "non ho fatto in tempo". Il task esce dalle cose da
// fare ma resta nell'archivio dei "scaduti" (Agenda, lista, calendario nel giorno
// in cui l'ho segnato) finché non lo elimino. Non conta come fatto.
// Campi: task.missed (bool), task.missedDate ('YYYY-MM-DD'), task.missedAt.

function canMissTask(task) { return !canSkipTask(task) && !task.completed && !task.missed; }

async function setTaskMissed(listId, task, missed) {
  const FV = firebase.firestore.FieldValue;
  const data = missed
    ? { missed: true, missedDate: todayIsoNow(), missedAt: FV.serverTimestamp(), overdue: false }
    : { missed: false, missedDate: null, missedAt: null };
  await tasksRef(listId).doc(task.id).update(data);
  task.missed = !!missed;
  task.missedDate = missed ? data.missedDate : null;
}

function missButtonHtml(cls) {
  const t = 'Non fatto in tempo: lo sposto tra gli scaduti (resta in archivio)';
  return `<button type="button" class="skip-btn miss-btn ${cls}" title="${t}" aria-label="${t}">⌛</button>`;
}

/** Elimina definitivamente un task di una lista qualsiasi (usato dall'archivio scaduti) */
async function deleteTaskFromList(listId, task) {
  await tasksRef(listId).doc(task.id).delete();
  rememberRemovedAgendaTask(listId, task);
  deleteCompletionLogForTask(task.id);
}

let missedArchiveOpen = false;

/** Archivio "⌛ Scaduti" in fondo all'Agenda (tutte le liste) */
function appendMissedArchive(allTasks) {
  const missed = allTasks.filter(t => t.missed)
    .sort((a, b) => (b.missedDate || '').localeCompare(a.missedDate || '') || (a.name || '').localeCompare(b.name || ''));
  if (missed.length === 0) return;
  const listNames = {};
  state.lists.forEach(l => { listNames[l.id] = listPath(l); });

  const box = document.createElement('details');
  box.className = 'missed-archive';
  box.open = missedArchiveOpen;
  box.addEventListener('toggle', () => { missedArchiveOpen = box.open; });
  box.innerHTML = `<summary><span>⌛ Scaduti — non fatti</span><span class="timeline-section-count">${missed.length}</span></summary>`;

  missed.forEach(task => {
    const row = document.createElement('div');
    row.className = 'missed-row';
    row.innerHTML = `
      <div class="tl-body">
        <span class="tl-name">${escapeHtml(task.name)}</span>
        <div class="tl-meta">
          <span class="tl-list-tag">${escapeHtml(listNames[task.listId] || '–')}</span>
          ${task.missedDate ? `<span class="skipped-badge">scaduto il ${formatDeadline(task.missedDate)}</span>` : ''}
        </div>
      </div>
      <button type="button" class="skip-btn missed-restore" title="Ripristina tra le cose da fare" aria-label="Ripristina">↩</button>
      <button type="button" class="skip-btn missed-delete" title="Elimina definitivamente" aria-label="Elimina definitivamente">🗑</button>`;
    row.querySelector('.missed-restore').addEventListener('click', async e => {
      e.stopPropagation();
      await setTaskMissed(task.listId, task, false);
      renderTimeline();
    });
    row.querySelector('.missed-delete').addEventListener('click', async e => {
      e.stopPropagation();
      if (!confirm('Eliminare definitivamente questo task?')) return;
      await deleteTaskFromList(task.listId, task);
      renderTimeline();
    });
    row.addEventListener('click', () => {
      state.detailReturnView = 'timeline';
      state.timelineSavedTop = getTimelineScroll();
      openList(task.listId, task.id);
    });
    box.appendChild(row);
  });
  el.timelineContent.appendChild(box);
}

function skipButtonHtml(cls, task, skipped) {
  const title = skipped ? 'Annulla il salto' : `Salta ${skipWord(task)} (non conta come fatto)`;
  return `<button type="button" class="skip-btn ${cls}" title="${title}" aria-label="${title}">${skipped ? '↩' : '⏭'}</button>`;
}

// ─── HABIT TRACKER — statistiche (giorni, streak, % successo) ─
// Usa il log storico dei completamenti (completions), indipendente
// dallo stato "live" del task, così funziona anche nel passato.

/** Chiave del "periodo" (settimana/mese/anno) a cui appartiene una data, per tipo di ricorrenza */
function habitPeriodKeyForDate(rec, d) {
  if (rec.type === 'weekly') {
    const day = d.getDay();
    const daysToMon = day === 0 ? -6 : 1 - day;
    const monday = new Date(d); monday.setDate(d.getDate() + daysToMon);
    return toIso(monday.getFullYear(), monday.getMonth() + 1, monday.getDate());
  }
  if (rec.type === 'yearly' || (rec.type === 'custom' && rec.subType === 'nthWeekday' && rec.nthScope === 'year')) {
    return String(d.getFullYear());
  }
  if (rec.type === 'daily' || (rec.type === 'custom' && !rec.subType)) {
    return toIso(d.getFullYear(), d.getMonth() + 1, d.getDate()); // un giorno = un periodo
  }
  return `${d.getFullYear()}-${d.getMonth() + 1}`; // monthly / custom mensile
}

/** Un passo indietro di un "periodo" (giorno/settimana/mese/anno) a seconda del tipo */
function habitStepBackPeriod(rec, d) {
  const c = new Date(d);
  if (rec.type === 'daily' || (rec.type === 'custom' && !rec.subType)) { c.setDate(c.getDate() - 1); return c; }
  if (rec.type === 'weekly') { c.setDate(c.getDate() - 7); return c; }
  if (rec.type === 'yearly' || (rec.type === 'custom' && rec.subType === 'nthWeekday' && rec.nthScope === 'year')) {
    c.setFullYear(c.getFullYear() - 1); return c;
  }
  c.setMonth(c.getMonth() - 1); return c;
}

/** Quanti "periodi" previsti dalla ricorrenza cadono tra fromDate e toDate (incluse) */
function countScheduledOccurrences(rec, fromDate, toDate) {
  if (!rec || !rec.type || fromDate > toDate) return 0;

  if (rec.type === 'daily' || (rec.type === 'custom' && !rec.subType)) {
    const days = (rec.days && rec.days.length > 0) ? rec.days : [0,1,2,3,4,5,6];
    let count = 0;
    const d = new Date(fromDate);
    while (d <= toDate) {
      if (days.includes(d.getDay())) count++;
      d.setDate(d.getDate() + 1);
    }
    return count;
  }

  // Per gli altri tipi, contiamo semplicemente quanti "periodi" distinti
  // (settimane/mesi/anni) sono coperti dall'intervallo.
  const seen = new Set();
  const d = new Date(fromDate);
  let guard = 0;
  while (d <= toDate && guard < 20000) {
    seen.add(habitPeriodKeyForDate(rec, d));
    d.setDate(d.getDate() + 1);
    guard++;
  }
  return seen.size;
}

/** Quanti "periodi" distinti risultano completati, dato il log delle entries del task */
function countCompletedPeriods(rec, entries) {
  if (!rec || !rec.type) return entries.length;
  if (rec.type === 'daily' || (rec.type === 'custom' && !rec.subType)) return entries.length; // un'entry = un giorno
  const buckets = new Set();
  entries.forEach(e => {
    const [y, m, d] = e.date.split('-').map(Number);
    buckets.add(habitPeriodKeyForDate(rec, new Date(y, m - 1, d)));
  });
  return buckets.size;
}

/**
 * Streak corrente (numero di periodi consecutivi completati, terminando
 * a oggi). Se il periodo corrente non è ancora stato completato, si
 * parte a contare dal periodo precedente (non rompe lo streak finché
 * il periodo è ancora "aperto").
 */
function computeHabitStreak(task, entries) {
  const rec = task.recurrence;
  if (!rec || !rec.type) return 0;
  const today = new Date(); today.setHours(0, 0, 0, 0);

  const doneKeys = new Set();
  entries.forEach(e => {
    const [y, m, d] = e.date.split('-').map(Number);
    doneKeys.add(habitPeriodKeyForDate(rec, new Date(y, m - 1, d)));
  });
  // I giorni saltati sono neutri: non allungano lo streak, ma nemmeno lo spezzano
  const skipKeys = new Set();
  (task.skippedDates || []).forEach(iso => {
    const [y, m, d] = iso.split('-').map(Number);
    skipKeys.add(habitPeriodKeyForDate(rec, new Date(y, m - 1, d)));
  });

  let cursor = new Date(today);
  if (!doneKeys.has(habitPeriodKeyForDate(rec, cursor))) {
    cursor = habitStepBackPeriod(rec, cursor);
  }

  let streak = 0;
  let guard = 0;
  while (guard < 5000) {
    const k = habitPeriodKeyForDate(rec, cursor);
    if (doneKeys.has(k)) streak++;
    else if (!skipKeys.has(k)) break;
    cursor = habitStepBackPeriod(rec, cursor);
    guard++;
  }
  return streak;
}

/**
 * Attiva/disattiva il completamento di un task ricorrente per un giorno
 * specifico (oggi o nel passato — mai nel futuro). Scrive sempre nel log
 * storico (completions), e se il giorno toccato rientra nel periodo
 * attivo corrente del task sincronizza anche lo stato "live"
 * (completed/lastCompletedDate), così la spunta nella lista resta
 * coerente. Ritorna il nuovo stato (true/false) oppure null se il giorno
 * è nel futuro (operazione ignorata).
 */
async function toggleHabitDay(task, iso, listId) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
  if (iso > todayIso) return null;

  let wasDone = false;
  try {
    const doc = await completionsRef().doc(`${task.id}_${iso}`).get();
    wasDone = doc.exists;
  } catch (e) { wasDone = false; }
  const newDone = !wasDone;

  await logTaskCompletion(listId, task, newDone, iso);

  if (newDone && (task.skippedDates || []).includes(iso)) {
    try { await setTaskSkipped(listId, task, iso, false); } catch (e) { console.warn('rimozione salto fallita', e); }
  }

  if (isRecurringTask(task)) {
    const periodStart = getRecurrencePeriodStart(task.recurrence);
    if (periodStart && iso >= periodStart) {
      try {
        await tasksRef(listId).doc(task.id).update({
          completed:        newDone,
          lastCompletedDate: newDone ? iso : null,
          completedAt:       newDone ? firebase.firestore.FieldValue.serverTimestamp() : null,
        });
      } catch (e) { console.warn('toggleHabitDay: sync stato live fallito', e); }
    }
  }
  return newDone;
}

// ─── LIST COLOR PALETTE ────────────────────────────────────────
const LIST_COLORS = [
  { key: 'c1',  hex: '#FFF088', label: 'Giallo' },
  { key: 'c2',  hex: '#5C946E', label: 'Verde' },
  { key: 'c3',  hex: '#A1BEF8', label: 'Azzurro' },
  { key: 'c4',  hex: '#6F8FE3', label: 'Blu chiaro' },
  { key: 'c5',  hex: '#3548C0', label: 'Blu' },
  { key: 'c6',  hex: '#7C6ED8', label: 'Indaco' },
  { key: 'c7',  hex: '#B285EC', label: 'Lilla' },
  { key: 'c8',  hex: '#C873D4', label: 'Orchidea' },
  { key: 'c9',  hex: '#DB5ABA', label: 'Rosa scuro' },
  { key: 'c10', hex: '#E96FAF', label: 'Rosa' },
  { key: 'c11', hex: '#FF98A9', label: 'Rosa chiaro' },
  { key: 'c12', hex: '#F36B7E', label: 'Salmone' },
  { key: 'c15', hex: '#FF0022', label: 'Rosso' },
];

function getListColorHex(list) {
  if (!list || !list.color) return null;
  const found = LIST_COLORS.find(c => c.key === list.color);
  return found ? found.hex : null;
}

const getPeriod = key => {
  if (key === 'ogni_giorno') return DAILY_PERIOD;
  const standard = PERIODS.find(p => p.key === key);
  if (standard) return standard;
  return customPeriods.find(p => p.key === key) || null;
};

const nextPeriodKey = key => {
  // "Rimanda" (»): il periodo standard successivo nell'ordine attuale che finisce DOPO quello corrente.
  const cur = PERIODS.find(p => p.key === key);
  if (!cur) return null;
  const curEnd = cur.getEnd();
  if (curEnd === null) return null;
  const ordered = PERIODS.slice().sort((a, b) => periodRank(a.key) - periodRank(b.key));
  const idx = ordered.findIndex(p => p.key === key);
  for (let i = idx + 1; i < ordered.length; i++) {
    const e = ordered[i].getEnd();
    if (e === null || e > curEnd) return ordered[i].key;
  }
  return null;
};

/**
 * Effective period key for display/sorting: takes the MORE URGENT
 * of the declared plannedPeriod and the period implied by the task's deadline.
 * This ensures a task with deadline "19 marzo" shows up in "questa settimana"
 * even if its plannedPeriod is "prossimo mese" or blank.
 */
function effectivePeriodKey(task) {
  const declared = task.plannedPeriod && task.plannedPeriod !== 'ogni_giorno'
    ? task.plannedPeriod : null;

  let deadlineKey = null;
  if (task.deadline && !task.completed) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const [dy, dm, dd] = task.deadline.split('-').map(Number);
    const diffDays = Math.round((new Date(dy, dm - 1, dd) - today) / 86400000);
    deadlineKey = periodKeyForDaysAhead(diffDays);
  }

  if (!declared && !deadlineKey) return task.plannedPeriod || null;
  if (!declared) return deadlineKey;
  if (!deadlineKey) return declared;

  const dp = getPeriod(declared);
  // Periodo personalizzato: lo rispettiamo sempre (il badge della scadenza mostra l'urgenza).
  if (!dp || dp.isCustom) return declared;
  const declaredEnd = dp.getEnd();
  const deadlineEnd = getPeriod(deadlineKey)?.getEnd() ?? null;
  if (deadlineEnd === null) return declared;
  return (declaredEnd === null || deadlineEnd < declaredEnd) ? deadlineKey : declared;
}

/**
 * Numeric sort key for a task's planned period (dal più vicino al più lontano,
 * vedi computePeriodRanks). No period → sorted to the very end.
 */
function periodSortKey(task) {
  if (task.plannedPeriod === 'ogni_giorno') return periodRank('oggi'); // appears with 'oggi'
  const key = effectivePeriodKey(task);
  if (!key) return 99999;
  return periodRank(key);
}

/**
 * Numeric sort key for a task's deadline.
 * No deadline → sorted to end (far future).
 */
function deadlineSortKey(task) {
  if (!task.deadline) return 99999999999999;
  const [y, m, d] = task.deadline.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/**
 * Sort an array of tasks by: period index → overdue status → deadline → name.
 * At the same period, tasks with overdue: true come before others.
 * Returns a NEW sorted array (does not mutate).
 */
function sortTasksBySchedule(tasks) {
  return [...tasks].sort((a, b) => {
    const pa = periodSortKey(a), pb = periodSortKey(b);
    if (pa !== pb) return pa - pb;
    // At same period, overdue tasks come first
    const oa = a.overdue ? 0 : 1, ob = b.overdue ? 0 : 1;
    if (oa !== ob) return oa - ob;
    const da = deadlineSortKey(a), db2 = deadlineSortKey(b);
    if (da !== db2) return da - db2;
    return (a.name || '').localeCompare(b.name || '');
  });
}

// ─── DAILY TASK HELPERS ───────────────────────────────────────

/**
 * A daily task is "completed for today" only when its
 * lastCompletedDate matches today's ISO string.
 * Regular tasks just use the boolean field as-is.
 */
function isDailyTaskEffectivelyCompleted(task) {
  if (task.missed) return true; // scaduto: fuori dalle cose da fare (vedi archivio scaduti)
  // New recurrence system
  if (isRecurringTask(task)) return isRecurringCompletedForPeriod(task);
  // Legacy ogni_giorno
  if (task.plannedPeriod !== 'ogni_giorno') return task.completed;
  if (isSkippedNow(task)) return true;
  const today = new Date();
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
  return !!task.completed && task.lastCompletedDate === todayIso;
}

/**
 * Build the Firestore update object for toggling a task's completion.
 * For daily tasks, also stamps / clears lastCompletedDate.
 */
function buildCompleteUpdate(task, newCompleted) {
  const data = { completed: newCompleted };
  if (newCompleted && isSkippedNow(task)) {
    data.skippedDates = firebase.firestore.FieldValue.arrayRemove(todayIsoNow());
  }
  if (newCompleted) {
    data.completedAt = firebase.firestore.FieldValue.serverTimestamp();
  } else {
    data.completedAt = null;
  }
  // All recurring tasks (new system) stamp lastCompletedDate
  if (isRecurringTask(task)) {
    if (newCompleted) {
      const today = new Date();
      data.lastCompletedDate = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
    } else {
      data.lastCompletedDate = null;
    }
    return data;
  }
  // Legacy ogni_giorno
  if (task.plannedPeriod === 'ogni_giorno') {
    if (newCompleted) {
      const today = new Date();
      data.lastCompletedDate = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
    } else {
      data.lastCompletedDate = null;
    }
  }
  return data;
}

/**
 * Return true if the task was completed today.
 * - daily tasks: use `lastCompletedDate` (effective completion for today)
 * - others: use `completedAt` timestamp (serverTimestamp)
 */
function isCompletedToday(task) {
  const today = new Date();
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());

  if (task.plannedPeriod === 'ogni_giorno') return isDailyTaskEffectivelyCompleted(task) && !!task.completed;
  if (!task.completed) return false;
  if (!task.completedAt) return false;

  let d;
  if (typeof task.completedAt.toDate === 'function') d = task.completedAt.toDate();
  else d = new Date(task.completedAt);

  const iso = toIso(d.getFullYear(), d.getMonth() + 1, d.getDate());
  return iso === todayIso;
}


// ============================================================
// DATE HELPERS
// ============================================================

function endOfDay(date)  { const d = new Date(date); d.setHours(23,59,59,999); return d.getTime(); }
function addDays(date,n) { const d = new Date(date); d.setDate(d.getDate()+n); return d; }
function addMonths(date,n){ const d = new Date(date); d.setMonth(d.getMonth()+n); return d; }
function addYears(date,n) { const d = new Date(date); d.setFullYear(d.getFullYear()+n); return d; }

function endOfWeekDate(date) {
  const d = new Date(date);
  const day = d.getDay();
  d.setDate(d.getDate() + (day === 0 ? 0 : 7 - day));
  return d;
}
function endOfWeek(date)  { return endOfDay(endOfWeekDate(date)); }
function endOfMonth(date) { return endOfDay(new Date(date.getFullYear(), date.getMonth()+1, 0)); }

function endOfNextSeason(date) {
  const m = date.getMonth();
  let cur = m <= 1 || m === 11 ? 0 : m <= 4 ? 1 : m <= 7 ? 2 : 3;
  const next = (cur + 1) % 4;
  const lastMonths = [1, 4, 7, 10];
  const endMonth = lastMonths[next];
  let endYear = date.getFullYear();
  if (endMonth < m) endYear++;
  return endOfDay(new Date(endYear, endMonth + 1, 0));
}

function endOfSchoolYear(date) {
  const y = date.getFullYear(), m = date.getMonth();
  let endYear = m >= 8 ? y + 1 : m <= 5 ? y : y + 1;
  return endOfDay(new Date(endYear, 5, 30));
}

function formatDeadline(isoStr) {
  if (!isoStr) return '';
  const [y, m, d] = isoStr.split('-').map(Number);
  const months = ['gen','feb','mar','apr','mag','giu','lug','ago','set','ott','nov','dic'];
  const nowYear = new Date().getFullYear();
  return `${d} ${months[m-1]}${y !== nowYear ? ' '+y : ''}`;
}

function isDeadlinePast(isoStr) {
  if (!isoStr) return false;
  const [y,m,d] = isoStr.split('-').map(Number);
  return Date.now() > new Date(y,m-1,d,23,59,59,999).getTime();
}

/**
 * Get the override color for an overdue task based on how many days past deadline.
 * Returns a CSS variable like '--c1', '--c11', '--c12', '--c15' or null if not overdue.
 * - 0-1 days: --c1 (yellow)
 * - 1-2 days: --c11 (pink)
 * - 2-3 days: --c12 (darker pink)
 * - 3+ days: --c15 (red)
 */
function getOverdueColor(task) {
  if (!task.overdue || !task.plannedPeriodUntil) return null;
  
  const now = Date.now();
  const daysOverdue = (now - task.plannedPeriodUntil) / 86400000; // Convert ms to days
  
  if (daysOverdue < 1) return cssVar('--c1', '#FFF088');      // 0-1 days: yellow
  if (daysOverdue < 2) return cssVar('--c11', '#FF98A9');     // 1-2 days: light pink
  if (daysOverdue < 3) return cssVar('--c12', '#F36B7E');     // 2-3 days: darker pink
  return cssVar('--c15', '#FF0022');                          // 3+ days: red
}

// --- Start-of-period helpers (used by calendar) ---

function startOfDayMs(date) {
  const d = new Date(date);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 1, 0, 0).getTime();
}

/** Monday of the week containing `date`, 00:01 */
function startOfWeekMs(date) {
  const d = new Date(date);
  const day = d.getDay(); // 0=Sun
  const daysToMon = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + daysToMon);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 1, 0, 0).getTime();
}

/** First day of the month of `date`, 00:01 */
function startOfMonthMs(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1, 0, 1, 0, 0).getTime();
}

// ─── WEEKLY WINDOW HELPERS (for recurring custom periods) ─────────────────
// Used by buildCustomPeriodObj when type === 'weekly'.
// startDow / endDow: 0=Dom 1=Lun 2=Mar 3=Mer 4=Gio 5=Ven 6=Sab

/** True if today's day-of-week is inside the [startDow, endDow] window. */
function isInWeeklyWindow(startDow, endDow) {
  const dow = new Date().getDay();
  if (startDow <= endDow) return dow >= startDow && dow <= endDow;
  return dow >= startDow || dow <= endDow; // window wraps around week boundary
}

/** Start-of-day ms for the current (if in window) or next occurrence of startDow. */
function weeklyWindowStartMs(startDow, endDow) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const dow = today.getDay();
  if (isInWeeklyWindow(startDow, endDow)) {
    let daysBack = startDow <= endDow
      ? dow - startDow
      : (dow >= startDow ? dow - startDow : dow + (7 - startDow));
    const d = new Date(today);
    d.setDate(today.getDate() - daysBack);
    return d.getTime() + 60000; // 00:01
  }
  const diff = ((startDow - dow + 7) % 7) || 7;
  const d = new Date(today);
  d.setDate(today.getDate() + diff);
  return d.getTime() + 60000;
}

/** End-of-day ms for the endDow of the current/next weekly window. */
function weeklyWindowEndMs(startDow, endDow) {
  const startMs = weeklyWindowStartMs(startDow, endDow);
  const start = new Date(startMs); start.setHours(0, 0, 0, 0);
  const daysDiff = (endDow - start.getDay() + 7) % 7;
  const end = new Date(start);
  end.setDate(start.getDate() + daysDiff);
  return endOfDay(end);
}

/** First day of the NEXT meteorological season, 00:01 */
function startOfNextSeasonMs(date) {
  const m = date.getMonth();
  let cur = m <= 1 || m === 11 ? 0 : m <= 4 ? 1 : m <= 7 ? 2 : 3;
  const next = (cur + 1) % 4;
  const firstMonths = [2, 5, 8, 11]; // Mar, Jun, Sep, Dec (0-indexed)
  const startMonth = firstMonths[next];
  let startYear = date.getFullYear();
  if (startMonth <= m) startYear++;
  return new Date(startYear, startMonth, 1, 0, 1, 0, 0).getTime();
}

/** September 1 of the current or next Italian school year, 00:01 */
function startOfSchoolYearMs(date) {
  const y = date.getFullYear(), m = date.getMonth();
  const startYear = m >= 8 ? y : y - 1; // Sep=8
  return new Date(startYear, 8, 1, 0, 1, 0, 0).getTime(); // Sep 1
}

/**
 * Given a task with a plannedPeriod, return [startMs, endMs] of that period
 * computed relative to TODAY. Returns null if no period or prossima_vita.
 */
function getTaskPeriodRange(task) {
  if (!task.plannedPeriod) return null;
  const p = getPeriod(task.plannedPeriod);
  if (!p) return null;
  const start = p.getStart();
  const end   = p.getEnd();
  if (start === null || end === null) return null;
  return [start, end];
}

/**
 * ISO date string "YYYY-MM-DD" for a given year/month/day (1-based month).
 */
function toIso(year, month, day) {
  return `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
}

/**
 * True if the day represented by `isoStr` falls within [startMs, endMs].
 */
function dayInRange(isoStr, startMs, endMs) {
  const [y,m,d] = isoStr.split('-').map(Number);
  const dayStart = new Date(y, m-1, d).getTime();
  const dayEnd   = new Date(y, m-1, d, 23, 59, 59, 999).getTime();
  return dayStart <= endMs && dayEnd >= startMs;
}


// ============================================================
// AUTO-ADVANCE OVERDUE TASKS
// ============================================================

async function autoAdvanceOverdueTasks(listId, tasksArray, skipRender = false) {
  const now = Date.now();
  const today = new Date();
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
  const batch = db.batch();
  let hasChanges = false;

  // Allow callers (e.g. timeline) to pass an explicit tasks array instead of state.tasks
  const tasks = tasksArray !== undefined ? tasksArray : state.tasks;

  tasks.forEach(task => {
    // ── New recurrence system: reset when the period rolls over ───
    if (isRecurringTask(task)) {
      const rec = task.recurrence;
      if (task.completed) {
        const periodStart = getRecurrencePeriodStart(rec);
        const shouldReset = !task.lastCompletedDate || task.lastCompletedDate < periodStart;
        // Per-day types (daily with/without days, old custom): also reset on new scheduled day
        const isPerDay = rec.type === 'daily' || (rec.type === 'custom' && !rec.subType);
        const customShouldReset = isPerDay && !isRecurringCompletedForPeriod(task);
        if (shouldReset || customShouldReset) {
          const correctPeriodKey = getRecurrencePeriodKey(rec);
          const correctPeriod = correctPeriodKey ? getPeriod(correctPeriodKey) : null;
          const reset = {
            completed: false, lastCompletedDate: null, overdue: false,
            plannedPeriod: correctPeriodKey || task.plannedPeriod,
            plannedPeriodUntil: correctPeriod ? correctPeriod.getEnd() : task.plannedPeriodUntil,
            milestones: task.milestones ? task.milestones.map(m => ({ ...m, done: false })) : null,
          };
          batch.update(tasksRef(listId).doc(task.id), reset);
          Object.assign(task, reset);
          hasChanges = true;
        }
      } else {
        // Not completed — dynamically update plannedPeriod based on next occurrence
        const correctPeriodKey = getRecurrencePeriodKey(rec);
        const correctPeriod = correctPeriodKey ? getPeriod(correctPeriodKey) : null;
        if (correctPeriodKey && task.plannedPeriod !== correctPeriodKey) {
          const update = {
            plannedPeriod: correctPeriodKey,
            plannedPeriodUntil: correctPeriod ? correctPeriod.getEnd() : null,
            overdue: false,
          };
          batch.update(tasksRef(listId).doc(task.id), update);
          Object.assign(task, update);
          hasChanges = true;
        }
      }
      return; // skip regular auto-advance logic for recurring tasks
    }

    // ── Daily recurring: reset if completed on a previous day ──────
    if (task.plannedPeriod === 'ogni_giorno' && task.completed) {
      if (task.lastCompletedDate !== todayIso) {
        const reset = {
          completed: false,
          lastCompletedDate: null,
          milestones: task.milestones ? task.milestones.map(m => ({ ...m, done: false })) : null,
        };
        batch.update(tasksRef(listId).doc(task.id), reset);
        Object.assign(task, reset);
        hasChanges = true;
      }
      return;
    }

    // ── Auto-advance toward present (never forward) ─────────────────
    // Skip completed tasks and daily legacy tasks.
    if (!task.plannedPeriod || task.plannedPeriod === 'ogni_giorno' || task.completed || task.missed) return;

    const current = getPeriod(task.plannedPeriod);
    if (!current) return; // periodo eliminato o sconosciuto

    // Weekly custom periods (e.g. "questo weekend") NEVER cascade to standard
    // periods — they recur every week. Only update plannedPeriodUntil to keep it
    // rolling (the window shifts each week).
    if (current.isCustom && current.type === 'weekly') {
      const correctEnd = current.getEnd ? current.getEnd() : null;
      if (correctEnd !== null && task.plannedPeriodUntil !== correctEnd) {
        const update = { plannedPeriodUntil: correctEnd, overdue: false };
        batch.update(tasksRef(listId).doc(task.id), update);
        Object.assign(task, update);
        hasChanges = true;
      }
      return;
    }

    // "Fine reale" del task = entro quando va fatto. Resta FISSA anche quando il
    // task scala verso periodi più brevi (prima veniva sostituita dalla fine del
    // nuovo periodo: un task di "questo mese" passato a "questa settimana"
    // finiva per scadere la domenica prima della fine del mese).
    let realEnd = task.plannedPeriodUntil || null;
    if (task.deadline) {
      const [dy, dm, dd] = task.deadline.split('-').map(Number);
      const dlEnd = endOfDay(new Date(dy, dm - 1, dd));
      if (realEnd === null || dlEnd < realEnd) realEnd = dlEnd;
    }
    if (realEnd === null) return; // es. "Prossima vita" senza scadenza

    const isLate = realEnd < now;

    // Periodo standard più breve che contiene la fine reale.
    // I periodi personalizzati scalano al massimo fino a "questo mese".
    const targetKey = standardKeyForEnd(realEnd, current.isCustom ? CASCADE_KEYS : null);

    const moves = targetKey && targetKey !== task.plannedPeriod &&
      (current.isCustom || periodRank(targetKey) < periodRank(task.plannedPeriod)); // mai all'indietro

    if (!moves) {
      // Già nel periodo giusto: segnala solo se è in ritardo
      if (isLate && !task.overdue) {
        const update = { overdue: true, overdueFrom: task.plannedPeriod };
        batch.update(tasksRef(listId).doc(task.id), update);
        Object.assign(task, update);
        hasChanges = true;
      }
      return;
    }

    const update = {
      plannedPeriod:      targetKey,
      plannedPeriodUntil: realEnd,
      // "overdue" = davvero in ritardo, non semplicemente "scalato" a un periodo più vicino
      overdue:            isLate || !!task.overdue,
      overdueFrom:        (isLate || task.overdue) ? (task.overdueFrom || task.plannedPeriod) : null,
    };
    batch.update(tasksRef(listId).doc(task.id), update);
    Object.assign(task, update);
    hasChanges = true;
  });

  if (hasChanges) { await batch.commit(); if (!skipRender) renderTaskList(); }
}


// ============================================================
// STATE
// ============================================================
const state = {
  lists: [],
  activeListId: null,
  tasks: [],
  activeTaskId: null,
  unsubscribeTasks: null,
  pendingTaskId: null,       // task to open after a list finishes loading
  detailReturnView: null,    // 'timeline' | null — where to go when closing the panel
};

let currentUserUid      = null;
let unsubscribeLists    = null;
let quickRecurrence     = null; // recurrence set via the quick-add popover

// Calendar state — persists across month navigation
const calState = {
  year: new Date().getFullYear(),
  month: new Date().getMonth(), // 0-indexed
  selectedIso: null,            // "YYYY-MM-DD"
  allTasks: [],                 // flat cache of tasks with .listId
  completions: [],              // completion-log entries for the displayed month (habit tracker)
};


// ============================================================
// DOM REFERENCES
// ============================================================
const el = {
    sidebar:              document.getElementById('sidebar'),
  btnMobileMenu:        document.getElementById('btn-mobile-menu'),
  listsNav:             document.getElementById('lists-nav'),
  listsNav:             document.getElementById('lists-nav'),
  btnSidebarNewTask:    document.getElementById('btn-sidebar-new-task'),
  btnHome:              document.getElementById('btn-home'),
  btnTimeline:          document.getElementById('btn-timeline'),
  btnCalendar:          document.getElementById('btn-calendar'),
  loading:              document.getElementById('loading'),
  homepage:             document.getElementById('homepage'),
  listView:             document.getElementById('list-view'),
  timelineView:         document.getElementById('timeline-view'),
  calendarView:         document.getElementById('calendar-view'),
  calendarGrid:         document.getElementById('calendar-grid'),
  calMonthLabel:        document.getElementById('cal-month-label'),
  calBtnPrev:           document.getElementById('cal-btn-prev'),
  calBtnNext:           document.getElementById('cal-btn-next'),
  calBtnToday:          document.getElementById('cal-btn-today'),
  calDayPanel:          document.getElementById('cal-day-panel'),
  calDayPanelTitle:     document.getElementById('cal-day-panel-title'),
  calDayPanelContent:   document.getElementById('cal-day-panel-content'),
  timelineContent:      document.getElementById('timeline-content'),
  toggleShowCompleted:  document.getElementById('toggle-show-completed'),
  homeCards:            document.getElementById('home-cards'),
  btnNewListHome:       document.getElementById('btn-new-list-home'),
  listTitleInput:       document.getElementById('list-title-input'),
  listSortSelect:       document.getElementById('list-sort-select'),
  btnStar:              document.getElementById('btn-star'),
  btnDeleteList:        document.getElementById('btn-delete-list'),
  taskInput:            document.getElementById('task-input'),
  btnAddTask:           document.getElementById('btn-add-task'),
  taskPeriodQuick:      document.getElementById('task-period-quick'),
  taskDeadlineQuick:    document.getElementById('task-deadline-quick'),
  btnClearDeadlineQuick:document.getElementById('btn-clear-deadline-quick'),
  taskList:             document.getElementById('task-list'),
  detailPanel:          document.getElementById('detail-panel'),
  detailTitle:          document.getElementById('detail-task-title'),
  detailList:           document.getElementById('detail-list'),
  detailNotes:          document.getElementById('detail-notes'),
  btnCloseDetail:       document.getElementById('btn-close-detail'),
  btnSaveDetail:        document.getElementById('btn-save-detail'),
  btnComplete:          document.getElementById('btn-complete-task'),
  btnSkip:              document.getElementById('btn-skip-task'),
  btnMiss:              document.getElementById('btn-miss-task'),
  btnDeleteTask:        document.getElementById('btn-delete-task'),
  overlay:              document.getElementById('overlay'),
  modalBackdrop:        document.getElementById('modal-backdrop'),
  modalListName:        document.getElementById('modal-list-name'),
  btnModalCancel:       document.getElementById('btn-modal-cancel'),
  btnModalCreate:       document.getElementById('btn-modal-create'),
  btnLogin:             document.getElementById('btn-login'),
  btnLogout:            document.getElementById('btn-logout'),
  btnOverlayLogin:      document.getElementById('overlay-login'),
  account:              document.getElementById('account'),
  btnAccount:           document.getElementById('btn-account'),
  accountMenu:          document.getElementById('account-menu'),
  accountAvatar:        document.getElementById('account-avatar'),
  accountName:          document.getElementById('account-name'),
  accountEmail:         document.getElementById('account-email'),
  authOverlay:          document.getElementById('auth-overlay'),
  detailDeadline:       document.getElementById('detail-deadline'),
  detailPeriod:         document.getElementById('detail-period'),
  detailDeadlineStatus: document.getElementById('detail-deadline-status'),
  detailOverdueBar:     document.getElementById('detail-overdue-bar'),
  btnClearDeadline:     document.getElementById('btn-clear-deadline'),
  // Progress / milestones
  detailProgressFill:   document.getElementById('detail-progress-fill'),
  detailProgressPct:    document.getElementById('detail-progress-pct'),
  detailMilestones:     document.getElementById('detail-milestones'),
  addMilestoneInput:    document.getElementById('add-milestone-input'),
  btnAddMilestone:      document.getElementById('btn-add-milestone'),
  btnApplyDefaultMs:    document.getElementById('btn-apply-default-ms'),
  // Habit tracker (dentro la scheda task, solo per ricorrenti)
  detailHabitSection:   document.getElementById('detail-habit-section'),
  habitStatDays:        document.getElementById('habit-stat-days'),
  habitStatStreak:      document.getElementById('habit-stat-streak'),
  habitStatPct:         document.getElementById('habit-stat-pct'),
  habitCalPrev:         document.getElementById('habit-cal-prev'),
  habitCalNext:         document.getElementById('habit-cal-next'),
  habitCalMonthLabel:   document.getElementById('habit-cal-month-label'),
  habitCalGrid:         document.getElementById('habit-cal-grid'),
  // Timeline quick-add
  btnTimelineQuickAdd:  document.getElementById('btn-timeline-quick-add'),
  btnTimelineNewTask:   document.getElementById('btn-timeline-new-task'),
  btnTimelineFrequent:  document.getElementById('btn-timeline-frequent'),
  tlFrequentPopover:    document.getElementById('timeline-frequent-popover'),
  tlFrequentList:       document.getElementById('tl-frequent-list'),
  tlFrequentInput:      document.getElementById('tl-frequent-input'),
  btnTlFrequentAdd:     document.getElementById('btn-tl-frequent-add'),
  tlQuickAddBar:        document.getElementById('timeline-quick-add-bar'),
  tlTaskInput:          document.getElementById('tl-task-input'),
  tlTaskListSel:        document.getElementById('tl-task-list-sel'),
  tlTaskPeriodSel:      document.getElementById('tl-task-period-sel'),
  btnTlAdd:             document.getElementById('btn-tl-add'),
  btnTlCancel:          document.getElementById('btn-tl-cancel'),
  // Sidebar search
  sidebarSearch:        document.getElementById('sidebar-search'),
  homeSearch:           document.getElementById('home-search'),
  homeSearchWrap:       document.getElementById('home-search-wrap'),
  // Task search (modal — searches tasks + completion history)
  sidebarTaskSearch:    document.getElementById('sidebar-task-search'),
  searchBackdrop:       document.getElementById('search-backdrop'),
  searchInput:          document.getElementById('search-input'),
  searchResults:        document.getElementById('search-results'),
  btnSearchClose:       document.getElementById('btn-search-close'),
  // List settings button
  btnListSettings:      document.getElementById('btn-list-settings'),
  // List settings modal
  listSettingsBackdrop: document.getElementById('list-settings-backdrop'),
  lsmName:              document.getElementById('lsm-name'),
  lsmColorSwatches:     document.getElementById('lsm-color-swatches'),
  lsmMilestonesList:    document.getElementById('lsm-milestones-list'),
  lsmMsInput:           document.getElementById('lsm-ms-input'),
  btnLsmAddMs:          document.getElementById('btn-lsm-add-ms'),
  btnLsmClose:          document.getElementById('btn-lsm-close'),
  btnLsmCancel:         document.getElementById('btn-lsm-cancel'),
  btnLsmSave:           document.getElementById('btn-lsm-save'),
  // Liste di studio
  lsmStudyEnabled:      document.getElementById('lsm-study-enabled'),
  lsmStudyFields:       document.getElementById('lsm-study-fields'),
  lsmStudyStart:        document.getElementById('lsm-study-start'),
  lsmStudyExam:         document.getElementById('lsm-study-exam'),
  lsmStudyPaceOn:       document.getElementById('lsm-study-paceon'),
  lsmStudyLink:         document.getElementById('lsm-study-link'),
  lsmStudyNotes:        document.getElementById('lsm-study-notes'),
  lsmStudyPreview:      document.getElementById('lsm-study-preview'),
  studyQuick:           document.getElementById('study-quick'),
  studyQuickTotal:      document.getElementById('study-quick-total'),
  studyQuickUnit:       document.getElementById('study-quick-unit'),
  detailStudy:          document.getElementById('detail-study'),
  // Sottoliste
  btnAddSublist:        document.getElementById('btn-add-sublist'),
  listBreadcrumb:       document.getElementById('list-breadcrumb'),
  lsmParent:            document.getElementById('lsm-parent'),
  lsmParentHint:        document.getElementById('lsm-parent-hint'),
  modalTitle:           document.getElementById('modal-title'),
  modalTypePlain:       document.getElementById('modal-type-plain'),
  modalTypeExams:       document.getElementById('modal-type-exams'),
  examQuickStart:       document.getElementById('exam-quick-start'),
  examQuickDate:        document.getElementById('exam-quick-date'),
  lsmKind:              document.getElementById('lsm-kind'),
  lsmKindBox:           document.getElementById('lsm-kind-box'),
  lsmKindHint:          document.getElementById('lsm-kind-hint'),
  lsmMsBox:             document.getElementById('lsm-ms-box'),
  modalTypeTracker:     document.getElementById('modal-type-tracker'),
  trackerQuickMode:     document.getElementById('tracker-quick-mode'),
  trackerLevels:        document.getElementById('tracker-levels'),
  lsmStudyBox:          document.getElementById('lsm-study-box'),
};


// ============================================================
// FIREBASE HELPERS
// ============================================================

const listsRef = () => {
  if (!currentUserUid) throw new Error('No authenticated user');
  return db.collection('users').doc(currentUserUid).collection('lists');
};

const tasksRef = listId => {
  if (!currentUserUid) throw new Error('No authenticated user');
  return db.collection('users').doc(currentUserUid)
    .collection('lists').doc(listId).collection('tasks');
};

/**
 * Per-user log of completion EVENTS — one doc per (task, day) it was
 * completed. Independent of the task's own `completed` field, which
 * gets reset on recurring tasks when the day rolls over. This is what
 * powers the calendar's habit-tracker view and the "past" side of search.
 * Doc id "<taskId>_<YYYY-MM-DD>" keeps it idempotent per day.
 */
const completionsRef = () => {
  if (!currentUserUid) throw new Error('No authenticated user');
  return db.collection('users').doc(currentUserUid).collection('completions');
};

/**
 * One-time fetch of all tasks for a given list.
 * Returns array of { id, ...data }.
 */
async function fetchTasksForList(listId) {
  const snap = await tasksRef(listId).get();
  return snap.docs.map(d => ({ id: d.id, listId, ...d.data() }));
}

/**
 * Fetch tasks for ALL lists in parallel.
 * Returns a flat array of tasks, each with a .listId property.
 */
async function fetchAllTasks() {
  if (!state.lists.length) return [];
  const arrays = await Promise.all(state.lists.map(l => fetchTasksForList(l.id)));
  return arrays.flat();
}


// ============================================================
// AUTH
// ============================================================

async function loginWithGoogle() {
  try {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    await firebase.auth().signInWithPopup(provider);
  } catch (err) { alert(err.message || 'Login failed'); }
}

async function logoutUser() {
  closeAccountMenu();
  document.body.classList.remove('mobile-menu-open');
  try { await firebase.auth().signOut(); }
  catch (err) { console.error(err); }
}


// ============================================================
// LISTS — CRUD
// ============================================================

async function updateList(listId, data) { await listsRef().doc(listId).update(data); }

async function deleteList(listId) {
  const snapshot = await tasksRef(listId).get();
  const batch = db.batch();
  snapshot.forEach(d => batch.delete(d.ref));
  batch.delete(listsRef().doc(listId));
  await batch.commit();
  deleteCompletionLogForList(listId);
}

/** Remove all completion-log entries tied to a deleted list, so its tasks
 *  stop showing up as "done" in the calendar/search history. Best-effort. */
async function deleteCompletionLogForList(listId) {
  try {
    const snap = await completionsRef().where('listId', '==', listId).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
  } catch (e) {
    console.warn('deleteCompletionLogForList failed', e);
  }
}


// ============================================================
// CUSTOM PERIODS — CRUD & REALTIME LISTENER
// ============================================================

function listenCustomPeriods() {
  if (unsubscribeCustomPeriods) { unsubscribeCustomPeriods(); unsubscribeCustomPeriods = null; }
  if (!currentUserUid) return;
  unsubscribeCustomPeriods = userDocRef().onSnapshot(snap => {
    const data = snap.data() || {};
    customPeriods = (data.customPeriods || []).map(buildCustomPeriodObj);
    frequentTasks = data.frequentTasks || [];
    populatePeriodSelect();
    // If the custom-periods modal is currently open, refresh its list
    const backdrop = document.getElementById('custom-periods-backdrop');
    if (backdrop && !backdrop.classList.contains('hidden')) renderCpmList();
    renderFrequentList();
  });
}

async function addFrequentTask(name) {
  const trimmed = (name || '').trim();
  if (!trimmed) return;
  const key = 'freq_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const snap = await userDocRef().get();
  const existing = (snap.exists ? snap.data().frequentTasks : null) || [];
  await userDocRef().set(
    { frequentTasks: [...existing, { key, name: trimmed }] },
    { merge: true }
  );
}

async function deleteFrequentTask(key) {
  const snap = await userDocRef().get();
  const existing = (snap.exists ? snap.data().frequentTasks : null) || [];
  await userDocRef().set(
    { frequentTasks: existing.filter(t => t.key !== key) },
    { merge: true }
  );
}

function renderFrequentList() {
  const listEl = document.getElementById('tl-frequent-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!frequentTasks.length) {
    listEl.innerHTML = '<li class="tl-frequent-empty">Nessun task salvato</li>';
    return;
  }
  frequentTasks.forEach(t => {
    const li = document.createElement('li');
    li.className = 'tl-frequent-item';
    li.innerHTML = `
      <span class="tl-frequent-item-name">${escapeHtml(t.name)}</span>
      <span class="tl-frequent-item-del" title="Rimuovi dai frequenti">✕</span>
    `;
    li.querySelector('.tl-frequent-item-name').addEventListener('click', () => addFrequentTaskAsTask(t.name));
    li.querySelector('.tl-frequent-item-del').addEventListener('click', e => {
      e.stopPropagation();
      deleteFrequentTask(t.key);
    });
    listEl.appendChild(li);
  });
}

/** Sceglie la lista di destinazione per "+" e "task frequenti":
 *  quella selezionata nella barra rapida se aperta, altrimenti la lista
 *  preferita (⭐), altrimenti la prima disponibile. */
/** Crea un task vuoto per "oggi" nella lista indicata e apre subito la scheda completa. */
async function createTaskWithFullSheet(listId) {
  if (!listId) { showToast('Crea prima una lista'); return; }
  const p = getPeriod('oggi');
  const snap = await tasksRef(listId).get();
  const docRef = await tasksRef(listId).add({
    name: '', completed: false, notes: '', order: snap.size,
    deadline: null,
    plannedPeriod: 'oggi',
    plannedPeriodUntil: p ? p.getEnd() : null,
    overdue: false,
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    milestones: [],
  });
  openList(listId, docRef.id);
}

/** "+" della sidebar = sempre "nuovo task".
 *  Dentro una lista porta al campo di inserimento rapido;
 *  altrove apre la scheda completa nella lista preferita (o la prima). */
function handleSidebarNewTask() {
  const inList = el.listView && !el.listView.classList.contains('hidden') && state.activeListId;
  // In una raccolta "+" porta al campo "nuovo esame": è lo stesso campo
  if (inList && el.taskInput) {
    el.taskInput.scrollIntoView({ block: 'nearest' });
    el.taskInput.focus();
    return;
  }
  createTaskWithFullSheet(pickTimelineTargetList());
}

function closeAccountMenu() {
  if (!el.accountMenu) return;
  el.accountMenu.classList.add('hidden');
  if (el.btnAccount) el.btnAccount.setAttribute('aria-expanded', 'false');
}

/** Mostra il chip account (avatar + nome) al posto del vecchio tasto Logout. */
function renderAccount(user) {
  if (!el.account) return;
  closeAccountMenu();
  if (!user) { el.account.classList.add('hidden'); return; }
  const name = user.displayName || (user.email ? user.email.split('@')[0] : 'Account');
  el.accountName.textContent = name;
  el.accountEmail.textContent = user.email || '';
  el.accountAvatar.innerHTML = '';
  if (user.photoURL) {
    const img = document.createElement('img');
    img.src = user.photoURL; img.alt = ''; img.referrerPolicy = 'no-referrer';
    img.onerror = () => { el.accountAvatar.textContent = name.charAt(0).toUpperCase(); };
    el.accountAvatar.appendChild(img);
  } else {
    el.accountAvatar.textContent = name.charAt(0).toUpperCase();
  }
  el.account.classList.remove('hidden');
}

function pickTimelineTargetList() {
  if (el.tlTaskListSel && el.tlTaskListSel.value && el.tlQuickAddBar && !el.tlQuickAddBar.classList.contains('hidden')) {
    return el.tlTaskListSel.value;
  }
  const lists = taskLists();
  const starred = lists.find(l => l.starred);
  return (starred || lists[0])?.id || null;
}

/** Crea subito un task con questo nome (usato dal dropdown "task frequenti"
 *  e dall'opzione "Frequente" nella scheda dettaglio). */
async function addFrequentTaskAsTask(name) {
  const listId = pickTimelineTargetList();
  if (!listId) { showToast('Crea prima una lista'); return; }
  const p = getPeriod('oggi');
  const snap = await tasksRef(listId).get();
  await tasksRef(listId).add({
    name, completed: false, notes: '', order: snap.size,
    deadline: null,
    plannedPeriod: 'oggi',
    plannedPeriodUntil: p ? p.getEnd() : null,
    overdue: false,
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    milestones: [],
  });
  if (el.tlFrequentPopover) el.tlFrequentPopover.classList.add('hidden');
  renderTimeline();
}

async function addCustomPeriod(data) {
  if (!data.name.trim()) return;
  if (data.type !== 'weekly' && !data.endDate) return;
  const key = 'cperiod_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const snap = await userDocRef().get();
  const existing = (snap.exists ? snap.data().customPeriods : null) || [];
  const record = data.type === 'weekly'
    ? { key, name: data.name.trim(), type: 'weekly', startDow: data.startDow, endDow: data.endDow, color: data.color }
    : { key, name: data.name.trim(), type: 'once', startDate: data.startDate || null, endDate: data.endDate, repeatYearly: !!data.repeatYearly, color: data.color };
  await userDocRef().set(
    { customPeriods: [...existing, record] },
    { merge: true }
  );
}

async function deleteCustomPeriod(key) {
  const snap = await userDocRef().get();
  const existing = (snap.exists ? snap.data().customPeriods : null) || [];
  await userDocRef().set(
    { customPeriods: existing.filter(p => p.key !== key) },
    { merge: true }
  );
}


// ============================================================
// CUSTOM PERIODS MODAL
// ============================================================

let cpmSelectedColor = '#6F8FE3';
let cpmEditingKey = null;

function openCustomPeriodsModal() {
  cpmEditingKey = null;
  setCpmFormMode(false);
  renderCpmList();
  renderCpmColorSwatches();
  const nameEl  = document.getElementById('cpm-name');
  const startEl = document.getElementById('cpm-start');
  const endEl   = document.getElementById('cpm-end');
  if (nameEl)  nameEl.value  = '';
  if (startEl) startEl.value = '';
  if (endEl)   endEl.value   = '';
  const yearlyEl = document.getElementById('cpm-yearly');
  if (yearlyEl) yearlyEl.checked = false;
  // Reset to 'once' type
  const onceRadio = document.querySelector('input[name="cpm-type"][value="once"]');
  if (onceRadio) { onceRadio.checked = true; toggleCpmTypeSection('once'); }
  cpmSelectedColor = '#6F8FE3';
  document.getElementById('custom-periods-backdrop').classList.remove('hidden');
  setTimeout(() => nameEl && nameEl.focus(), 50);
}

function closeCustomPeriodsModal() {
  document.getElementById('custom-periods-backdrop').classList.add('hidden');
}

function toggleCpmTypeSection(type) {
  const onceSection   = document.getElementById('cpm-once-section');
  const weeklySection = document.getElementById('cpm-weekly-section');
  if (onceSection)   onceSection.classList.toggle('hidden', type !== 'once');
  if (weeklySection) weeklySection.classList.toggle('hidden', type !== 'weekly');
}

function renderCpmList() {
  const container = document.getElementById('cpm-list');
  if (!container) return;
  container.innerHTML = '';

  // ── Standard (built-in) periods — read-only ──────────────────
  const stdTitle = document.createElement('div');
  stdTitle.className = 'cpm-section-title';
  stdTitle.textContent = 'Periodi standard';
  container.appendChild(stdTitle);

  PERIODS.forEach(p => {
    const row = document.createElement('div');
    row.className = 'cpm-period-row cpm-period-row--standard';
    row.innerHTML = `
      <span class="cpm-period-dot" style="background:${p.color}"></span>
      <div class="cpm-period-info">
        <span class="cpm-period-name">${escapeHtml(p.label)}</span>
      </div>
      <span class="cpm-standard-badge">automatico</span>
    `;
    container.appendChild(row);
  });

  // ── Custom (user-defined) periods ────────────────────────────
  const custTitle = document.createElement('div');
  custTitle.className = 'cpm-section-title cpm-section-title--custom';
  custTitle.textContent = 'I miei periodi';
  container.appendChild(custTitle);

  if (customPeriods.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'cpm-empty';
    empty.textContent = 'Nessun periodo personalizzato ancora.';
    container.appendChild(empty);
    return;
  }

  customPeriods.forEach(p => {
    const row = document.createElement('div');
    row.className = 'cpm-period-row';
    const DOW_NAMES_IT = ['Dom','Lun','Mar','Mer','Gio','Ven','Sab'];
    let periodInfo;
    if (p.type === 'weekly') {
      periodInfo = `ogni settimana: ${DOW_NAMES_IT[p.startDow]} → ${DOW_NAMES_IT[p.endDow]}`;
    } else if (p.repeatYearly) {
      const dm = iso => { const [, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS_IT_SHORT[m - 1]}`; };
      periodInfo = `ogni anno: ${p.startDate ? dm(p.startDate) : '—'} → ${dm(p.endDate)}`;
    } else {
      const startFmt = p.startDate ? formatDeadline(p.startDate) : '—';
      const endFmt   = p.endDate   ? formatDeadline(p.endDate)   : '—';
      periodInfo = `${startFmt} → ${endFmt}`;
    }
    row.innerHTML = `
      <span class="cpm-period-dot" style="background:${p.color}"></span>
      <div class="cpm-period-info">
        <span class="cpm-period-name">${escapeHtml(p.label)}</span>
        <span class="cpm-period-dates">${periodInfo}</span>
      </div>
      <button class="cpm-period-edit"   data-key="${escapeHtml(p.key)}" title="Modifica periodo">✎</button>
      <button class="cpm-period-delete" data-key="${escapeHtml(p.key)}" title="Elimina periodo">🗑</button>
    `;
    row.querySelector('.cpm-period-edit').addEventListener('click', () => {
      startEditCustomPeriod(p);
    });
    row.querySelector('.cpm-period-delete').addEventListener('click', async () => {
      if (!confirm(`Eliminare il periodo "${p.label}"?\nI task assegnati a questo periodo resteranno visibili senza periodo.`)) return;
      await deleteCustomPeriod(p.key);
    });
    container.appendChild(row);
  });
}

function renderCpmColorSwatches() {
  const container = document.getElementById('cpm-color-swatches');
  if (!container) return;
  container.innerHTML = '';
  LIST_COLORS.forEach(c => {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'lsm-swatch' + (c.hex === cpmSelectedColor ? ' selected' : '');
    sw.style.background = c.hex;
    sw.dataset.hex = c.hex;
    sw.title = c.label;
    if (c.key === 'c1') sw.style.border = '2px solid #ccc'; // yellow needs contrast
    sw.addEventListener('click', () => {
      container.querySelectorAll('.lsm-swatch').forEach(s => s.classList.remove('selected'));
      sw.classList.add('selected');
      cpmSelectedColor = c.hex;
    });
    container.appendChild(sw);
  });
}

// Toggle form title + button label between "Nuovo periodo" and "Modifica periodo"
function setCpmFormMode(editing) {
  const titleEl  = document.querySelector('.cpm-form-title');
  const addBtn   = document.getElementById('btn-cpm-add');
  const cancelBtn= document.getElementById('btn-cpm-cancel-edit');
  if (titleEl)   titleEl.textContent = editing ? 'Modifica periodo' : 'Nuovo periodo';
  if (addBtn)    addBtn.textContent  = editing ? '✓ Salva modifiche' : '+ Aggiungi periodo';
  if (cancelBtn) cancelBtn.classList.toggle('hidden', !editing);
}

// Populate the form with an existing period's data and enter edit mode
function startEditCustomPeriod(p) {
  cpmEditingKey    = p.key;
  cpmSelectedColor = p.color || '#6F8FE3';

  const nameEl  = document.getElementById('cpm-name');
  const startEl = document.getElementById('cpm-start');
  const endEl   = document.getElementById('cpm-end');
  if (nameEl) nameEl.value = p.label;

  if (p.type === 'weekly') {
    const radio = document.querySelector('input[name="cpm-type"][value="weekly"]');
    if (radio) { radio.checked = true; toggleCpmTypeSection('weekly'); }
    const sdow = document.getElementById('cpm-start-dow');
    const edow = document.getElementById('cpm-end-dow');
    if (sdow) sdow.value = p.startDow ?? 5;
    if (edow) edow.value = p.endDow   ?? 0;
  } else {
    const radio = document.querySelector('input[name="cpm-type"][value="once"]');
    if (radio) { radio.checked = true; toggleCpmTypeSection('once'); }
    if (startEl) startEl.value = p.startDate || '';
    if (endEl)   endEl.value   = p.endDate   || '';
    const yearlyEl = document.getElementById('cpm-yearly');
    if (yearlyEl) yearlyEl.checked = !!p.repeatYearly;
  }

  renderCpmColorSwatches();
  setCpmFormMode(true);
  document.querySelector('.cpm-add-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  if (nameEl) nameEl.focus();
}

// Update an existing custom period in Firestore
async function updateCustomPeriod(key, data) {
  const snap     = await userDocRef().get();
  const existing = (snap.exists ? snap.data().customPeriods : null) || [];
  const idx      = existing.findIndex(p => p.key === key);
  if (idx < 0) return;
  const old     = existing[idx];
  const updated = data.type === 'weekly'
    ? { ...old, name: data.name, type: 'weekly', startDow: data.startDow, endDow: data.endDow, color: data.color }
    : { ...old, name: data.name, type: 'once', startDate: data.startDate || null, endDate: data.endDate, repeatYearly: !!data.repeatYearly, color: data.color };
  existing[idx] = updated;
  await userDocRef().set({ customPeriods: existing }, { merge: true });
}


// ============================================================
// TASKS — CRUD
// ============================================================

async function addTask(name, periodKey, deadline, recurrence) {
  if (!state.activeListId || !name.trim()) return;
  // If a recurrence is set, compute the period dynamically
  let finalPeriodKey = periodKey;
  if (recurrence && recurrence.type) {
    finalPeriodKey = getRecurrencePeriodKey(recurrence) || periodKey;
  }
  const p     = finalPeriodKey ? getPeriod(finalPeriodKey) : null;
  const until = p ? p.getEnd() : null;
  const list  = state.lists.find(l => l.id === state.activeListId);
  const defaultMs = (list && list.defaultMilestones)
    ? list.defaultMilestones.map(name => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2), name, done: false }))
    : [];
  // Lista di studio: con una quantità il task diventa un materiale
  const qty = isStudyList(list) ? Math.round(+el.studyQuickTotal.value) : 0;
  const study = qty > 0 ? { unit: el.studyQuickUnit.value, total: qty, done: {}, log: {} } : null;
  if (study) el.studyQuickTotal.value = '';
  await tasksRef(state.activeListId).add({
    ...(study ? { study } : {}),
    name: name.trim(), completed: false, notes: '', order: state.tasks.length,
    deadline: deadline || null,
    plannedPeriod: finalPeriodKey || null,
    plannedPeriodUntil: until,
    overdue: false,
    recurrence: recurrence || null,
    milestones: defaultMs,
    createdAt: firebase.firestore.FieldValue.serverTimestamp()
  });
}

/**
 * Record (or remove) a completion-log entry when `data` contains a
 * `completed` flag. Defaults to today; pass `explicitDateIso` to log
 * a different day (used by the backfill below to recover real history
 * from a one-off task's own `completedAt` timestamp).
 * Best-effort: never blocks or fails the actual task update.
 */
async function logTaskCompletion(listId, task, newCompleted, explicitDateIso) {
  if (!currentUserUid || !task) return;
  let dateIso = explicitDateIso;
  if (!dateIso) {
    const today = new Date();
    dateIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
  }
  const docId = `${task.id}_${dateIso}`;
  try {
    if (newCompleted) {
      const list = state.lists.find(l => l.id === listId);
      await completionsRef().doc(docId).set({
        taskId:       task.id,
        taskName:     task.name || '',
        listId:       listId,
        listName:     list ? list.name : '',
        date:         dateIso,
        completedAt:  firebase.firestore.FieldValue.serverTimestamp(),
      });
    } else {
      await completionsRef().doc(docId).delete();
    }
  } catch (e) {
    console.warn('logTaskCompletion failed', e);
  }
}

/**
 * Migrazione una tantum (best-effort, sicura da rieseguire): converte i
 * vecchi task con plannedPeriod "ogni_giorno" — impostati in passato da
 * "Quando voglio farlo" — al nuovo sistema di ricorrenza ("Si ripete →
 * Ogni giorno"), che ora è l'UNICO punto da cui si può impostare una
 * ricorrenza. Lo stato di completamento (completed / lastCompletedDate)
 * non viene toccato: la logica di "fatto oggi" è identica nei due
 * sistemi, quindi lo storico e lo stato attuale restano invariati —
 * cambia solo dove il task "vive" nel modello dati.
 */
async function migrateLegacyDailyTasks() {
  try {
    const allTasks = await fetchAllTasks();
    const targets = allTasks.filter(t => t.plannedPeriod === 'ogni_giorno' && !isRecurringTask(t));
    if (targets.length === 0) return;

    const rec = { type: 'daily', days: [] };
    const periodKey = getRecurrencePeriodKey(rec) || 'oggi';
    const period = getPeriod(periodKey);
    const until = period ? period.getEnd() : null;

    const batch = db.batch();
    targets.forEach(t => {
      batch.update(tasksRef(t.listId).doc(t.id), {
        recurrence: rec,
        plannedPeriod: periodKey,
        plannedPeriodUntil: until,
      });
    });
    await batch.commit();
  } catch (e) {
    console.warn('migrateLegacyDailyTasks failed', e);
  }
}

/**
 * One-time-per-open recovery pass: the completion log only exists going
 * forward from when this feature shipped, so anything completed earlier
 * has no entry yet. This recovers what it can — a one-off task's own
 * `completedAt` timestamp still holds its TRUE completion date, so those
 * get logged on that real historical day. Recurring/daily tasks reset
 * every day, so only today's occurrence (if currently completed) is
 * recoverable — earlier days of a habit are genuinely gone.
 *
 * Never guesses: a one-off task with no resolvable `completedAt` is left
 * OUT of the log entirely rather than being stamped as "done today". It
 * also cleans up any stray "today" entry an earlier version of this
 * function may have wrongly created for such a task. Safe to re-run:
 * doc ids are deterministic per (task, day).
 */
async function backfillCompletionLog(preloadedTasks) {
  try {
    const today = new Date();
    const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
    const allTasks = (preloadedTasks && preloadedTasks.length) ? preloadedTasks : await fetchAllTasks();
    const jobs = [];

    allTasks.forEach(t => {
      if (isRecurringTask(t) || t.plannedPeriod === 'ogni_giorno') {
        if (isDailyTaskEffectivelyCompleted(t)) jobs.push(logTaskCompletion(t.listId, t, true));
        return;
      }
      if (!t.completed) return;

      if (t.completedAt && typeof t.completedAt.toDate === 'function') {
        const d = t.completedAt.toDate();
        const realIso = toIso(d.getFullYear(), d.getMonth() + 1, d.getDate());
        jobs.push(logTaskCompletion(t.listId, t, true, realIso));
        // Clean up a stray "today" entry from an earlier, buggier backfill
        // if the task's real completion day is actually a different day.
        if (realIso !== todayIso) {
          jobs.push(completionsRef().doc(`${t.id}_${todayIso}`).delete().catch(() => {}));
        }
      } else {
        // No resolvable completedAt: don't guess the day — just make sure
        // no incorrect "today" entry lingers from before this fix.
        jobs.push(completionsRef().doc(`${t.id}_${todayIso}`).delete().catch(() => {}));
      }
    });

    await Promise.all(jobs);
  } catch (e) {
    console.warn('backfillCompletionLog failed', e);
  }
}

async function updateTask(taskId, data) {
  await tasksRef(state.activeListId).doc(taskId).update(data);
  if (Object.prototype.hasOwnProperty.call(data, 'completed')) {
    const task = state.tasks.find(t => t.id === taskId);
    if (task) logTaskCompletion(state.activeListId, task, data.completed);
  }
}

async function updateTaskInList(listId, taskId, data, taskObj) {
  await tasksRef(listId).doc(taskId).update(data);
  if (Object.prototype.hasOwnProperty.call(data, 'completed')) {
    const task = taskObj || state.tasks.find(t => t.id === taskId);
    if (task) logTaskCompletion(listId, task, data.completed);
  }
}

async function deleteTask(taskId) {
  const task = state.tasks.find(t => t.id === taskId);
  await tasksRef(state.activeListId).doc(taskId).delete();
  rememberRemovedAgendaTask(state.activeListId, task);
  deleteCompletionLogForTask(taskId);
}

/** I task creati da AgendaProf (campo agendaLinkId) vengono ricreati da
 *  AgendaProf se non li trova più nella sua lista: segna sulla lista l'id del
 *  materiale così AgendaProf sa che è stato eliminato apposta. Best-effort. */
function rememberRemovedAgendaTask(listId, task) {
  if (!task || !task.agendaLinkId) return;
  listsRef().doc(listId).update({
    deletedAgendaLinks: firebase.firestore.FieldValue.arrayUnion(task.agendaLinkId),
  }).catch(e => console.warn('rememberRemovedAgendaTask failed', e));
}

/** Sposta un task in un'altra lista: lo ricrea con lo stesso id nella lista
 *  di destinazione (così il log dei completamenti resta valido) e lo elimina
 *  da quella attuale, in un'unica scrittura atomica. */
async function moveTaskToList(taskId, newListId) {
  const oldListId = state.activeListId;
  if (!newListId || newListId === oldListId) return;
  const task = state.tasks.find(t => t.id === taskId);
  if (!task) return;

  // Usa i valori correnti della scheda: titolo/note potrebbero non essere ancora salvati
  clearTimeout(notesTimer);
  const { id, ...data } = task;
  const name = el.detailTitle.value.trim();
  if (name) data.name = name;
  data.notes = el.detailNotes.value;
  if (!data.createdAt) data.createdAt = firebase.firestore.FieldValue.serverTimestamp();

  const snap = await tasksRef(newListId).get();
  data.order = snap.size;

  const batch = db.batch();
  batch.set(tasksRef(newListId).doc(taskId), data);
  batch.delete(tasksRef(oldListId).doc(taskId));
  await batch.commit();

  rememberRemovedAgendaTask(oldListId, task);
  updateCompletionLogList(taskId, newListId);
  const newList = state.lists.find(l => l.id === newListId);
  showToast(`Spostato in "${newList ? newList.name : 'lista'}"`);
  openList(newListId, taskId);
}

/** Aggiorna listId/listName nelle entry del log di un task spostato. Best-effort. */
async function updateCompletionLogList(taskId, listId) {
  try {
    const snap = await completionsRef().where('taskId', '==', taskId).get();
    if (snap.empty) return;
    const list = state.lists.find(l => l.id === listId);
    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, { listId, listName: list ? list.name : '' }));
    await batch.commit();
  } catch (e) {
    console.warn('updateCompletionLogList failed', e);
  }
}

/** Remove all completion-log entries for a deleted task, so it stops
 *  showing up as "done" in the calendar/search history. Best-effort. */
async function deleteCompletionLogForTask(taskId) {
  try {
    const snap = await completionsRef().where('taskId', '==', taskId).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
  } catch (e) {
    console.warn('deleteCompletionLogForTask failed', e);
  }
}

let notesTimer;
function saveNotesDebounced(taskId, notes) {
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => updateTask(taskId, { notes }), 600);
}

// ============================================================
// MILESTONES / PROGRESS
// ============================================================

function computeProgress(milestones) {
  if (!milestones || milestones.length === 0) return null;
  return Math.round(milestones.filter(m => m.done).length / milestones.length * 100);
}

function renderMilestones(task, listColorHex) {
  if (!el.detailMilestones || !el.detailProgressFill) return;
  const milestones = task.milestones || [];
  const pct = computeProgress(milestones);

  // Update progress bar fill with list color gradient
  const fill = pct !== null ? pct : 0;
  el.detailProgressFill.style.width = fill + '%';
  el.detailProgressPct.textContent = pct !== null ? pct + '%' : '';
  if (listColorHex) {
    el.detailProgressFill.style.background = `linear-gradient(90deg, ${listColorHex} 0%, #FF98A9 100%)`;
  } else {
    el.detailProgressFill.style.background = '';
  }

  // Render milestone rows
  el.detailMilestones.innerHTML = '';
  milestones.forEach((m, idx) => {
    const row = document.createElement('div');
    row.className = 'milestone-row' + (m.done ? ' done' : '');
    row.innerHTML = `
      <span class="milestone-check ${m.done ? 'checked' : ''}" data-idx="${idx}"></span>
      <input type="text" class="milestone-name" value="${escapeHtml(m.name)}" aria-label="Nome della tappa" autocomplete="off">
      <button class="milestone-delete" data-idx="${idx}" title="Rimuovi">✕</button>
    `;
    row.querySelector('.milestone-check').addEventListener('click', e => {
      e.stopPropagation();
      toggleMilestone(task, idx);
    });
    const nameInput = row.querySelector('.milestone-name');
    nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') nameInput.blur(); });
    nameInput.addEventListener('change', () => renameMilestone(task, idx, nameInput));
    row.querySelector('.milestone-delete').addEventListener('click', e => {
      e.stopPropagation();
      deleteMilestone(task, idx);
    });
    el.detailMilestones.appendChild(row);
  });
}

async function addMilestone(task, name) {
  if (!name.trim()) return;
  const milestones = [...(task.milestones || []), {
    id: Date.now().toString(36), name: name.trim(), done: false
  }];
  await updateTask(task.id, { milestones });
  task.milestones = milestones;
  const list = state.lists.find(l => l.id === state.activeListId);
  renderMilestones(task, getListColorHex(list));
}

async function toggleMilestone(task, idx) {
  const milestones = (task.milestones || []).map((m, i) =>
    i === idx ? { ...m, done: !m.done } : m
  );
  await updateTask(task.id, { milestones });
  task.milestones = milestones;
  const list = state.lists.find(l => l.id === state.activeListId);
  renderMilestones(task, getListColorHex(list));
}

async function renameMilestone(task, idx, input) {
  const name = input.value.trim();
  if (!name) { input.value = task.milestones[idx].name; return; }
  const milestones = task.milestones.map((m, i) => i === idx ? { ...m, name } : m);
  task.milestones = milestones; // subito: un secondo cambio non deve ripartire dai nomi vecchi
  await updateTask(task.id, { milestones });
}

async function deleteMilestone(task, idx) {
  const milestones = (task.milestones || []).filter((_, i) => i !== idx);
  await updateTask(task.id, { milestones });
  task.milestones = milestones;
  const list = state.lists.find(l => l.id === state.activeListId);
  renderMilestones(task, getListColorHex(list));
}


// ============================================================
// DEFAULT LISTS — created once for brand-new users
// ============================================================

/** Returns the top-level user document reference. */
const userDocRef = () => db.collection('users').doc(currentUserUid);

/**
 * Crea le liste iniziali (tutorial compreso) SOLO al primo accesso di un
 * utente nuovo. Il flag sta su Firestore (users/<uid>.defaultListsSeeded),
 * quindi vale su tutti i dispositivi: se l'utente elimina le liste, non
 * ricompaiono più (anche svuotando la cache o cambiando telefono).
 */
async function seedDefaultListsIfNeeded(user) {
  const userRef = userDocRef();
  const ref     = listsRef();

  // Dal server (non dalla cache): offline fallisce e si riprova al prossimo avvio
  const userSnap = await userRef.get({ source: 'server' });
  if (userSnap.exists && userSnap.data().defaultListsSeeded) return;

  // "Utente nuovo" = account creato da meno di un giorno e senza nessuna lista.
  // Chi usava già l'app riceve solo il flag.
  const listsSnap = await ref.limit(1).get({ source: 'server' });
  const createdAt = Date.parse(user.metadata.creationTime);
  const isNewUser = listsSnap.empty && Date.now() - createdAt < 86400000;

  // Transazione: due schede/dispositivi aperti insieme non creano doppioni
  await db.runTransaction(async tx => {
    const fresh = await tx.get(userRef);
    if (fresh.exists && fresh.data().defaultListsSeeded) return;
    if (isNewUser) createDefaultLists(tx, ref);
    tx.set(userRef, { defaultListsSeeded: true }, { merge: true });
  });
}

/** Aggiunge le liste iniziali a `writer` (transazione o batch). */
function createDefaultLists(writer, ref) {
  const now = firebase.firestore.FieldValue.serverTimestamp();

  const bookMilestones = () => [
    { id: 'm1', name: 'Comprare', done: false },
    { id: 'm2', name: 'Iniziare', done: false },
    { id: 'm3', name: 'Finire',   done: false },
  ];

  const defaults = [
    {
      name: '🪄 Come usare Todo', starred: true, order: 0,
      tasks: [
        {
          name: '6. 🗑 Elimina questa lista quando hai finito — tieni premuto il nome nella barra laterale oppure vai nelle impostazioni ⚙',
          milestones: [],
          plannedPeriod: 'prossimo_mese',
        },
        {
          name: '5. 🗓 Usa l\'Agenda — trovi tutte le attività di ogni lista ordinate per periodo in un\'unica vista',
          milestones: [],
          plannedPeriod: 'prossimo_mese',
        },
        {
          name: '4. 🎨 Personalizza — dalle impostazioni della lista (icona ⚙) puoi cambiare il colore della lista e impostare sotto-attività predefinite per i nuovi task',
          milestones: [],
          plannedPeriod: 'prossimi_5_anni',
        },
        {
          name: '3. 💡 Cliccaci sopra — si apre il pannello dettagli dove puoi aggiungere note, sotto-attività, una scadenza precisa e molto altro',
          milestones: [
            { id: 'm1', name: 'Aggiungi una nota', done: false },
            { id: 'm2', name: 'Imposta una scadenza', done: false },
            { id: 'm3', name: 'Scegli il colore', done: false },
            { id: 'm4', name: 'Aggiungi una sotto-attività', done: false },
          ],
          plannedPeriod: 'questa_settimana',
        },
        {
          name: '2. 📅 Scegli quando vuoi farlo — accanto al campo di testo puoi assegnare un periodo (oggi, questa settimana, questo mese…)',
          milestones: [],
          plannedPeriod: 'domani',
        },
        {
          name: '1. ✏️ Aggiungi un task — scrivi qualcosa nel campo in alto (es. "Stendere i panni", "Studiare pagina 121") e premi Invio',
          milestones: [],
          plannedPeriod: 'oggi',
        },
      ],
    },
    {
      name: '🏠 Cose di casa', starred: false, order: 1,
      tasks: [
        { name: 'Fare la spesa', milestones: [] },
        { name: 'Pulire il bagno', milestones: [] },
        { name: 'Cambiare le lenzuola', milestones: [] },
        { name: 'Pagare le bollette', milestones: [] },
        { name: 'Annaffiare le piante', milestones: [] },
      ],
    },
    {
      name: '💼 Lavoro', starred: false, order: 2,
      tasks: [
        { name: 'Dimettersi ed andare ad essere poveri vicino ad un oceano', milestones: [] },
        { name: 'Preparare la presentazione', milestones: [] },
        { name: 'Rispondere alle email', milestones: [] },
      ],
    },
    {
      name: '📖 Libri da leggere', starred: false, order: 3,
      tasks: [
        { name: 'Il nome della rosa — Umberto Eco', milestones: bookMilestones() },
        { name: '1984 — George Orwell', milestones: bookMilestones() },
        { name: 'Circe — Madeline Miller', milestones: bookMilestones() },
        { name: 'Biologia del bene e del male — Robert Sapolsky', milestones: bookMilestones() },
        { name: 'Sapiens — Yuval Noah Harari', milestones: bookMilestones() },
      ],
    },
  ];

  for (const list of defaults) {
    const listRef = ref.doc();
    writer.set(listRef, {
      name: list.name, starred: list.starred, order: list.order,
      createdAt: now,
    });
    list.tasks.forEach((task, i) => {
      const taskRef = listRef.collection('tasks').doc();
      writer.set(taskRef, {
        name: task.name, completed: false, notes: '', order: i,
        deadline: null,
        plannedPeriod: task.plannedPeriod || null,
        plannedPeriodUntil: null,
        overdue: false, recurrence: null, milestones: task.milestones,
        createdAt: now,
      });
    });
  }
}

// ============================================================
// REALTIME LISTENERS
// ============================================================

function listenLists() {
  if (!currentUserUid) return;
  if (unsubscribeLists) { unsubscribeLists(); unsubscribeLists = null; }
  unsubscribeLists = listsRef().orderBy('order').onSnapshot(snap => {
    state.lists = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderSidebar();

    // Also refresh whichever view is currently active
    const openedList = state.lists.find(l => l.id === state.activeListId);
    if (openedList) renderListHeader(openedList);
    if (openedList && isExamBox(openedList) && !el.listView.classList.contains('hidden')) renderTaskList();
    if (!el.homepage.classList.contains('hidden'))      renderHomepage();
    if (!el.timelineView.classList.contains('hidden'))  renderTimeline();
    if (!el.calendarView.classList.contains('hidden'))  { refreshCalendarAll().then(renderCalendar); }

    if (!el.loading.classList.contains('hidden')) {
      el.loading.classList.add('hidden');
      migrateLegacyDailyTasks().catch(err => console.warn('migrazione ogni_giorno fallita', err));
      showTimeline(); // l'Agenda è la vista di partenza
    }
  });
}

function listenTasks(listId) {
  if (state.unsubscribeTasks) state.unsubscribeTasks();
  state.unsubscribeTasks = tasksRef(listId).orderBy('order').onSnapshot(async snap => {
    state.tasks = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    await autoAdvanceOverdueTasks(listId);
    renderTaskList();

    // If a task was pending (navigated from timeline/homepage), open its panel
    if (state.pendingTaskId) {
      const t = state.tasks.find(t => t.id === state.pendingTaskId);
      if (t) openDetailPanel(t.id);
      state.pendingTaskId = null;
    }
    if (state.pendingSettings) {
      state.pendingSettings = false;
      openListSettings();
    }
  });
}


// ============================================================
// VIEW MANAGEMENT — helpers to show/hide the three main views
// ============================================================

/** Hide all main view sections */
function hideAllViews() {
  el.homepage.classList.add('hidden');
  el.listView.classList.add('hidden');
  el.timelineView.classList.add('hidden');
  el.calendarView.classList.add('hidden');
}

async function showCalendar() {
  hideAllViews();
  el.calendarView.classList.remove('hidden');
  state.activeListId = null;
  if (state.unsubscribeTasks) { state.unsubscribeTasks(); state.unsubscribeTasks = null; }
  closeDetailPanel();
  renderSidebar();
  // Disegna subito la griglia (con i dati già in memoria) e aggiorna in background:
  // prima si aspettavano backfill + due download completi prima di mostrare qualcosa.
  renderCalendar();
  el.calendarView.classList.add('is-loading');
  try {
    await refreshCalendarAll();
    renderCalendar();
  } finally {
    el.calendarView.classList.remove('is-loading');
  }
  scheduleCompletionBackfill();
}

/** Il recupero dello storico è una manutenzione: una volta per sessione, in background */
let completionBackfillDone = false;
function scheduleCompletionBackfill() {
  if (completionBackfillDone) return;
  completionBackfillDone = true;
  const run = async () => {
    await backfillCompletionLog(calState.allTasks);
    if (!el.calendarView.classList.contains('hidden')) {
      await refreshCalendarCompletions();
      renderCalendar();
    }
  };
  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 1500);
}

function showHomepage() {
  hideAllViews();
  el.homepage.classList.remove('hidden');
  state.activeListId = null;
  if (state.unsubscribeTasks) { state.unsubscribeTasks(); state.unsubscribeTasks = null; }
  closeDetailPanel();
  renderSidebar();
  renderHomepage();
}

/** `scrollPos` valorizzato = si torna all'Agenda nel punto in cui la si era lasciata */
function showTimeline(scrollPos = null) {
  hideAllViews();
  el.timelineView.classList.remove('hidden');
  state.timelineRestoreTop = scrollPos;
  if (scrollPos === null) el.timelineContent.innerHTML = ''; // apertura dal menu: si parte dall'alto
  state.activeListId = null;
  if (state.unsubscribeTasks) { state.unsubscribeTasks(); state.unsubscribeTasks = null; }
  closeDetailPanel();
  renderSidebar();
  renderTimeline();
}

function openList(listId, pendingTaskId) {
  if (state.activeListId !== listId) state.tasks = [];
  state.activeListId = listId;
  state.pendingTaskId = pendingTaskId || null;
  const list = state.lists.find(l => l.id === listId);
  if (!list) return showHomepage();

  hideAllViews();
  el.listView.classList.remove('hidden');
  el.listTitleInput.value = list.name;
  updateStarButton(list.starred);
  renderListHeader(list);

  // Apply list accent color to the header border
  const colorHex = getListColorHex(list);
  const listHeader = document.getElementById('list-header');
  if (listHeader) {
    listHeader.style.borderBottomColor = colorHex || '';
    listHeader.style.setProperty('--list-accent', colorHex || 'var(--blue)');
  }
  el.listTitleInput.style.color = colorHex || '';

  updateStudyQuickAdd(list);
  // Le voci di un tracker non hanno la scheda task: si apre il loro anno
  if (isTracker(list) && pendingTaskId) {
    openTrackerItem(pendingTaskId);
    state.pendingTaskId = pendingTaskId = null;
  }
  if (!pendingTaskId) closeDetailPanel();
  listenTasks(listId);
  renderSidebar();
}

function updateStarButton(isStarred) {
  el.btnStar.textContent = isStarred ? '★' : '☆';
  el.btnStar.classList.toggle('starred', isStarred);
}


// ============================================================
// RENDER — SIDEBAR
// ============================================================

function renderSidebar() {
  // Evidenzia la voce di navigazione della vista corrente
  [[el.btnHome, el.homepage], [el.btnTimeline, el.timelineView], [el.btnCalendar, el.calendarView]]
    .forEach(([btn, view]) => btn && view && btn.classList.toggle('active', !view.classList.contains('hidden')));
  // On mobile the search is in homepage; on desktop it's in the sidebar
  const query = (el.sidebarSearch?.value || el.homeSearch?.value || '').trim().toLowerCase();
  el.listsNav.innerHTML = '';
  // Con una ricerca: elenco piatto. Altrimenti le sottoliste stanno sotto la loro lista.
  const collapsed = collapsedLists();
  const filtered = query
    ? treeLists().filter(l => (l.name || '').toLowerCase().includes(query))
    : topLists().flatMap(l => {
        const subs = sublistsOf(l);
        const open = !collapsed.has(l.id) || subs.some(s => s.id === activeNavId());
        return open ? [l, ...subs] : [l];
      });

  filtered.forEach(list => {
    const parent = parentOf(list);
    const subs = sublistsOf(list);
    const open = subs.length && filtered.includes(subs[0]);
    const li = document.createElement('li');
    li.className = 'nav-item' + (list.id === (query ? state.activeListId : activeNavId()) ? ' active' : '')
      + (parent && !query ? ' nav-item-child' : '');
    li.dataset.id = list.id;
    li.dataset.parent = parent ? parent.id : '';
    li.draggable = !query;
    li.innerHTML = `
      ${!query ? '<span class="nav-drag-handle">⠿</span>' : ''}
      <span class="nav-item-name">${escapeHtml(query ? listPath(list) : list.name)}</span>
      <span class="nav-item-star ${list.starred ? 'starred' : ''}">${list.starred ? '★' : ''}</span>
      ${subs.length && !query ? `<button type="button" class="nav-item-toggle" aria-expanded="${!!open}" aria-label="Mostra o nascondi le sottoliste" title="${subs.length} sottoliste">${open ? '▾' : '▸'}</button>` : ''}
    `;
    li.addEventListener('click', () => openList(list.id));
    li.querySelector('.nav-item-toggle')?.addEventListener('click', e => {
      e.stopPropagation();
      toggleCollapsed(list.id);
      renderSidebar();
    });
    el.listsNav.appendChild(li);
  });

  if (filtered.length === 0 && query) {
    const empty = document.createElement('li');
    empty.className = 'nav-item-empty';
    empty.textContent = 'Nessuna lista trovata';
    el.listsNav.appendChild(empty);
  }

  if (!query) bindSidebarDragDrop();
}


// ============================================================
// RENDER — HOMEPAGE (with task previews)
// ============================================================

/**
 * Renders the homepage list cards.
 * Each card asynchronously fetches its tasks and shows
 * the 2 with the nearest planned period.
 */
function renderHomepage() {
  if (el.homepage.classList.contains('hidden')) return;
  el.homeCards.innerHTML = '';

  const query = (el.homeSearch?.value || el.sidebarSearch?.value || '').trim().toLowerCase();
  const visibleLists = query
    ? treeLists().filter(l => (l.name || '').toLowerCase().includes(query))
    : topLists();

  if (visibleLists.length === 0 && state.lists.length === 0) {
    el.homeCards.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📋</div>
        <div class="empty-state-text">Nessuna lista.<br>Creane una per iniziare!</div>
      </div>`;
    el.homeCards.appendChild(buildNewListTile());
    return;
  }

  if (visibleLists.length === 0) {
    el.homeCards.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🔍</div>
        <div class="empty-state-text">Nessuna lista trovata.</div>
      </div>`;
    return;
  }

  visibleLists.forEach(list => {
    const colorHex = getListColorHex(list);
    const card = document.createElement('div');
    card.className = 'home-card';
    card.dataset.listId = list.id;
    if (colorHex) card.style.borderLeftColor = colorHex;
    card.innerHTML = `
      <div class="home-card-top">
        <div class="home-card-info">
          <div class="home-card-name">${escapeHtml(query ? listPath(list) : list.name)}</div>
        </div>
        ${list.starred ? '<div class="home-card-star">★</div>' : ''}
      </div>
      <div class="home-card-tasks" id="hct-${list.id}">
        <span class="home-card-loading">…</span>
      </div>
    `;
    // Clicking the top part opens the list
    card.querySelector('.home-card-top').addEventListener('click', () => openList(list.id));
    const subs = query ? [] : childrenOf(list.id);
    if (subs.length) card.querySelector('.home-card-top').after(buildSublistRows(subs));
    el.homeCards.appendChild(card);

    // Async: fetch tasks and render the 2 nearest
    fetchTasksForList(list.id).then(tasks => {
      renderHomeCardTasks(list.id, tasks);
    }).catch(() => {
      const container = document.getElementById(`hct-${list.id}`);
      if (container) container.innerHTML = '';
    });
  });

  if (!query) el.homeCards.appendChild(buildNewListTile());
}

/** Scheda tratteggiata in fondo a "Tutte le liste" per creare una nuova lista. */
function buildNewListTile() {
  const tile = document.createElement('button');
  tile.type = 'button';
  tile.className = 'home-new-list-tile';
  tile.innerHTML = `
    <span class="home-new-list-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="15" y2="18"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/></svg>
    </span>
    <span class="home-new-list-text">
      <span class="home-new-list-title">Crea una nuova lista</span>
      <span class="home-new-list-sub">Lavoro, casa, spesa, progetti…</span>
    </span>`;
  tile.addEventListener('click', showModal);
  return tile;
}

/**
 * Render up to 2 nearest-period tasks inside a home card.
 * "Nearest" = lowest PERIODS index among incomplete tasks with a period set.
 * Falls back to the 2 most recently added tasks if none have periods.
 */
function renderHomeCardTasks(listId, tasks) {
  const container = document.getElementById(`hct-${listId}`);
  if (!container) return;
  container.innerHTML = '';

  // Filter to incomplete tasks only
  const incomplete = tasks.filter(t => !t.completed && !t.missed);

  // Tasks with a planned period, sorted by period then deadline
  const withPeriod = sortTasksBySchedule(incomplete.filter(t => t.plannedPeriod));

  // Choose which ones to preview
  let preview = withPeriod.slice(0, 2);

  // If fewer than 2, pad with tasks that have no period (sorted by order)
  if (preview.length < 2) {
    const noPeriod = incomplete.filter(t => !t.plannedPeriod)
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    preview = [...preview, ...noPeriod].slice(0, 2);
  }

  const studyList = state.lists.find(l => l.id === listId);
  if (isTracker(studyList)) {
    const line = document.createElement('div');
    line.className = 'home-card-study';
    line.textContent = trackerSummary(tasks);
    container.appendChild(line);
    return;
  }
  if (isStudyList(studyList)) {
    const line = document.createElement('div');
    line.className = 'home-card-study';
    line.textContent = studySummary(studyList, tasks);
    container.appendChild(line);
  }

  if (preview.length === 0) {
    if (childrenOf(listId).length) return; // le sottoliste sono già lì sopra
    container.insertAdjacentHTML('beforeend', '<span class="home-card-empty">Nessun task</span>');
    return;
  }

  preview.forEach(task => {
    const period = task.plannedPeriod ? getPeriod(task.plannedPeriod) : null;
    const row = document.createElement('div');
    row.className = 'home-card-task-row' + (task.overdue ? ' overdue' : '');
    row.innerHTML = `
      <span class="home-card-task-dot ${task.completed ? 'done' : ''}"></span>
      <span class="home-card-task-name">${escapeHtml(task.name)}</span>
      ${period
        ? (period.key === 'ogni_giorno'
            ? `<span class="home-card-task-pill home-card-task-pill--daily">${period.label} ↻</span>`
            : `<span class="home-card-task-pill"
                style="color:${period.color};border-color:${period.color}50;background:${period.color}12"
              >${period.label}</span>`)
        : ''}
    `;
    // Clicking a task row: open its list and then open the detail panel
    row.addEventListener('click', e => {
      e.stopPropagation();
      openList(listId, task.id);
    });
    container.appendChild(row);
  });

  // Show count of remaining incomplete tasks
  const remaining = incomplete.length - preview.length;
  if (remaining > 0) {
    const more = document.createElement('div');
    more.className = 'home-card-more';
    more.textContent = `+ altri ${remaining}`;
    more.addEventListener('click', e => { e.stopPropagation(); openList(listId); });
    container.appendChild(more);
  }
}


// ============================================================
// RENDER — TIMELINE VIEW
// ============================================================

/**
 * Render the timeline: fetch ALL tasks across ALL lists,
 * sort them by period → deadline → name,
 * group them by period (or "Senza periodo" at the end),
 * and render period-header sections.
 */
let timelineRenderSeq = 0;

// A seconda dello schermo scorre il riquadro dell'Agenda, l'area principale o la pagina
const timelineScrollers = () =>
  [el.timelineContent, document.getElementById('main'), document.scrollingElement];
const getTimelineScroll = () => timelineScrollers().map(s => s.scrollTop);
const setTimelineScroll = tops => timelineScrollers().forEach((s, i) => { s.scrollTop = tops[i]; });

/**
 * Fascia "Oggi" in cima all'Agenda: data, avanzamento della giornata e
 * striscia dei 7 giorni della settimana (con quanti task hanno inizio ogni giorno).
 * Un tocco su un giorno apre il Calendario su quella data.
 */
function renderTodayStrip(allTasks) {
  const box = document.getElementById('timeline-today');
  if (!box) return;
  const now = new Date();
  const todayIso = toIso(now.getFullYear(), now.getMonth() + 1, now.getDate());

  // Avanzamento di oggi: task pianificati per oggi / ogni giorno
  const todays = allTasks.filter(t => {
    const k = effectivePeriodKey(t);
    return k === 'oggi' || k === 'ogni_giorno';
  });
  const goals = state.lists.filter(isStudyList)
    .map(l => todayGoal(l.study, allTasks.filter(t => t.listId === l.id)))
    .filter(g => g && g.pools.length);
  const done  = todays.filter(t => isCompletedToday(t)).length + goals.filter(g => g.met).length;
  const total = todays.filter(t => !isDailyTaskEffectivelyCompleted(t) || isCompletedToday(t)).length + goals.length;
  const pct   = total ? Math.round(done / total * 100) : 0;
  const late  = allTasks.filter(t => t.overdue && !isDailyTaskEffectivelyCompleted(t)).length;
  const skippedCount = allTasks.filter(t => isSkippedOnly(t)).length;

  const dayNames = ['domenica','lunedì','martedì','mercoledì','giovedì','venerdì','sabato'];
  const monday = addDays(now, -((now.getDay() + 6) % 7));
  const cells = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(monday, i);
    const iso = toIso(d.getFullYear(), d.getMonth() + 1, d.getDate());
    const n = allTasks.filter(t => t.deadline === iso && !isDailyTaskEffectivelyCompleted(t)).length;
    cells.push(`<button type="button" class="tt-day${iso === todayIso ? ' today' : ''}${iso < todayIso ? ' past' : ''}" data-iso="${iso}" title="${n} task con inizio il ${d.getDate()}/${d.getMonth() + 1} · apri nel calendario">
      <span class="tt-day-name">${IT_DAYS_SHORT[i]}</span>
      <span class="tt-day-num">${d.getDate()}</span>
      <span class="tt-day-count">${n ? n : ''}</span>
    </button>`);
  }

  box.innerHTML = `
    <div class="tt-main">
      <div class="tt-date">
        <span class="tt-weekday">${dayNames[now.getDay()]}</span>
        <span class="tt-fulldate">${now.getDate()} ${IT_MONTHS[now.getMonth()].toLowerCase()} ${now.getFullYear()}</span>
      </div>
      <div class="tt-progress">
        <div class="tt-progress-text">
          ${total ? `<strong>${done}</strong> di <strong>${total}</strong> fatti oggi` : 'Nessun task per oggi'}
          ${late ? `<span class="tt-late">· ${late} in ritardo</span>` : ''}
          ${skippedCount ? `<span class="tt-skipped">· ${skippedCount} saltat${skippedCount === 1 ? 'o' : 'i'}</span>` : ''}
        </div>
        <div class="tt-progress-track"><div class="tt-progress-fill" style="width:${pct}%"></div></div>
      </div>
    </div>
    <div class="tt-week">${cells.join('')}</div>`;
  box.classList.remove('hidden');
  box.querySelectorAll('.tt-day').forEach(b =>
    b.addEventListener('click', () => jumpToCalendarDay(b.dataset.iso)));
}

async function renderTimeline() {
  if (el.timelineView.classList.contains('hidden')) return;
  const seq = ++timelineRenderSeq;

  // "Caricamento…" solo se non c'è ancora nulla: sostituire la lista mentre si
  // aggiorna riporterebbe lo scorrimento all'inizio
  if (!el.timelineContent.querySelector('.timeline-section')) {
    el.timelineContent.innerHTML =
      '<div class="timeline-loading">Caricamento…</div>';
  }

  let allTasks;
  try {
    allTasks = await fetchAllTasks();
  } catch (err) {
    el.timelineContent.innerHTML =
      '<div class="empty-state"><div class="empty-state-icon">⚠</div>' +
      '<div class="empty-state-text">Errore nel caricamento.</div></div>';
    return;
  }

  // Run auto-advance for every list so that e.g. 'questa_settimana' tasks
  // are promoted to 'oggi' on Sunday even when no individual list is open.
  // skipRender=true avoids triggering the list-view re-render; the mutation
  // is applied in-place to the fetched task objects and persisted to Firestore.
  const tlListIds = [...new Set(allTasks.map(t => t.listId))];
  await Promise.all(tlListIds.map(lid =>
    autoAdvanceOverdueTasks(lid, allTasks.filter(t => t.listId === lid), true)
  ));

  if (seq !== timelineRenderSeq) return; // nel frattempo è partito un aggiornamento più recente

  renderTodayStrip(allTasks);

  const showCompleted = el.toggleShowCompleted.checked;
  // If "show completed" is enabled: include all still-uncompleted tasks
  // plus those that were completed today. Otherwise show only unfinished tasks.
  // I materiali di studio stanno già nella scheda "Studio": non ripeterli sotto
  const studyIds = new Set(state.lists.filter(isStudyList).map(l => l.id));
  const filtered = (showCompleted
    ? allTasks.filter(t => !isDailyTaskEffectivelyCompleted(t) || isCompletedToday(t) || isSkippedOnly(t))
    : allTasks.filter(t => !isDailyTaskEffectivelyCompleted(t))
  ).filter(t => !(studyIds.has(t.listId) && isMaterial(t)));
  const trackerIds = new Set(state.lists.filter(isTracker).map(l => l.id));
  const sorted   = sortTasksBySchedule(filtered.filter(t => !trackerIds.has(t.listId)));

  if (sorted.length === 0) {
    el.timelineContent.innerHTML =
      '<div class="empty-state"><div class="empty-state-icon">✓</div>' +
      '<div class="empty-state-text">Nessun task da mostrare.</div></div>';
    addAgendaStudy(allTasks);
    appendMissedArchive(allTasks);
    return;
  }

  // Build a lookup: listId → list name
  const listNames = {};
  state.lists.forEach(l => { listNames[l.id] = listPath(l); });

  // Group tasks by plannedPeriod key.
  // 'ogni_giorno' tasks are folded into the 'oggi' bucket so they
  // appear under the "Oggi" section header in the agenda.
  const groups = new Map(); // groupKey → { period, tasks[] }

  sorted.forEach(task => {
    const rawKey  = effectivePeriodKey(task) || '__none__';
    const groupKey = rawKey === 'ogni_giorno' ? 'oggi' : rawKey;
    const groupPeriod = groupKey !== '__none__' ? getPeriod(groupKey) : null;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, { period: groupPeriod, tasks: [] });
    }
    groups.get(groupKey).tasks.push(task);
  });

  const scrollPos = state.timelineRestoreTop ?? getTimelineScroll();
  state.timelineRestoreTop = null;
  el.timelineContent.innerHTML = '';

  groups.forEach(({ period, tasks }) => {
    // Period section header
    const section = document.createElement('div');
    section.className = 'timeline-section';
    section.dataset.period = period ? period.key : '';

    const headerColor = period ? period.color : '#aaaaaa';
    section.innerHTML = `
      <div class="timeline-section-header" style="--period-color:${headerColor}">
        <span class="timeline-section-dot"></span>
        <span class="timeline-section-label">${period ? period.label : 'Senza periodo'}</span>
        <span class="timeline-section-count">${tasks.length}</span>
      </div>
    `;

    const list = document.createElement('div');
    list.className = 'timeline-task-list';

    tasks.forEach(task => {
      const listName  = listNames[task.listId] || '–';
      const deadlinePast = isDeadlinePast(task.deadline);

      const isEffectivelyDone = isCompletedToday(task);
      const isSkipped = !isEffectivelyDone && isSkippedOnly(task);
      const overdueColor = task.overdue ? getOverdueColor(task) : null;
      const row = document.createElement('div');
      row.className = [
        'timeline-task-row',
        isEffectivelyDone ? 'completed' : '',
        isSkipped         ? 'skipped'   : '',
        task.overdue      ? 'overdue'   : '',
      ].filter(Boolean).join(' ');
      if (overdueColor) {
        row.style.borderLeftColor = overdueColor;
        row.style.background = `linear-gradient(90deg, ${overdueColor}18 0%, var(--surface) 50px)`;
      }

      const tlNextKey = (!isEffectivelyDone) ? nextPeriodKey(task.plannedPeriod) : null;
      const tlNextPeriod = tlNextKey ? getPeriod(tlNextKey) : null;

      row.innerHTML = `
        <span class="tl-check ${isEffectivelyDone ? 'checked' : ''}"></span>
        <div class="tl-body">
          <span class="tl-name">${escapeHtml(task.name)}</span>
          <div class="tl-meta">
            <span class="tl-list-tag">${escapeHtml(listName)}</span>
            ${task.deadline ? `<span class="tl-deadline ${deadlinePast ? 'past' : ''}">⏰ ${formatDeadline(task.deadline)}</span>` : ''}
            ${task.overdue  ? `<span class="tl-overdue-badge" ${overdueColor ? `style="color:${overdueColor};border-color:${overdueColor};background:${overdueColor}18"` : ''}>!</span>` : ''}
            ${task.plannedPeriod === 'ogni_giorno' ? '<span class="tl-daily-badge">↻</span>' : ''}
            ${(() => { if (!isRecurringTask(task) || isCompletedToday(task)) return ''; const bc = getRecurrenceColor(task.recurrence.type); const lb = getRecurrenceLabel(task.recurrence); return `<span class="task-recurrence-badge" style="color:${bc};border-color:${bc}50;background:${bc}18" title="${lb}">↻ ${lb}</span>`; })()}
          </div>
        </div>
        ${canSkipTask(task) && !isEffectivelyDone ? skipButtonHtml('tl-skip-btn', task, isSkipped) : ''}
        ${canMissTask(task) ? missButtonHtml('tl-miss-btn') : ''}
        ${tlNextKey && !isSkipped ? `<button class="tl-postpone-btn" title="${postponeTitle(tlNextPeriod)}">»</button>` : ''}
      `;
      if (isSkipped) row.querySelector('.tl-name')?.insertAdjacentHTML('afterend', '<span class="skipped-badge">⏭ saltato</span>');

      // ── Milestone inline row: barra + chip, sotto il nome ────
      if (!isEffectivelyDone) {
        const ms = task.milestones;
        if (ms && ms.length > 0) {
          const doneCnt = ms.filter(m => m.done).length;
          const pct     = Math.round(doneCnt / ms.length * 100);
          const tlList  = state.lists.find(l => l.id === task.listId);
          const lc      = getListColorHex(tlList);
          const grad    = lc
            ? `linear-gradient(90deg, ${lc} 0%, #FF98A9 100%)`
            : 'linear-gradient(90deg, var(--blue) 0%, var(--pink) 100%)';

          // Single flex row: [bar] [chip] [chip] …
          const msRow = document.createElement('div');
          msRow.className = 'tl-ms-row';

          // Mini progress bar (fixed width, left-anchored)
          const barEl = document.createElement('div');
          barEl.className = 'tl-ms-bar';
          barEl.title     = `${doneCnt}/${ms.length}`;
          barEl.innerHTML = `
            <span class="tl-ms-bar-fill" style="width:${pct}%;background:${grad}"></span>
            <span class="tl-ms-bar-label">${doneCnt}/${ms.length}</span>`;
          msRow.appendChild(barEl);

          // One chip per milestone
          ms.forEach((m, idx) => {
            const chip = document.createElement('span');
            chip.className = 'tl-ms-chip' + (m.done ? ' done' : '');
            chip.textContent = m.name;
            chip.title = m.done ? 'Riaprire' : 'Completare';
            chip.addEventListener('click', async e => {
              e.stopPropagation();
              const freshTask = state.tasks.find(t => t.id === task.id) || task;
              const freshMs   = (freshTask.milestones || []).map((fm, fi) =>
                fi === idx ? { ...fm, done: !fm.done } : fm
              );
              const allDone = freshMs.every(fm => fm.done);
              const updates = { milestones: freshMs };
              if (allDone) Object.assign(updates, buildCompleteUpdate(freshTask, true));
              else if (freshTask.completed) Object.assign(updates, buildCompleteUpdate(freshTask, false));
              await updateTaskInList(task.listId, task.id, updates, freshTask);
              renderTimeline();
            });
            msRow.appendChild(chip);
          });

          // Insert BEFORE .tl-meta
          const metaEl = row.querySelector('.tl-meta');
          row.querySelector('.tl-body').insertBefore(msRow, metaEl);
        }
      }

      const tlMissBtn = row.querySelector('.tl-miss-btn');
      if (tlMissBtn) tlMissBtn.addEventListener('click', async e => {
        e.stopPropagation();
        await setTaskMissed(task.listId, task, true);
        renderTimeline();
      });
      const tlSkipBtn = row.querySelector('.tl-skip-btn');
      if (tlSkipBtn) tlSkipBtn.addEventListener('click', async e => {
        e.stopPropagation();
        await setTaskSkipped(task.listId, task, todayIsoNow(), !isSkipped);
        renderTimeline();
      });

      row.querySelector('.tl-check').addEventListener('click', async e => {
        e.stopPropagation();
        const nowDone = !isCompletedToday(task);
        const updates = buildCompleteUpdate(task, nowDone);
        await updateTaskInList(task.listId, task.id, updates, task);
        renderTimeline();
      });

      if (tlNextKey) {
        bindPostponeButton(row.querySelector('.tl-postpone-btn'), task, tlNextKey, async data => {
          await updateTaskInList(task.listId, task.id, data);
          renderTimeline();
        });
      }

      // Row click: navigate to the list and open the detail panel (returning to timeline on close)
      row.addEventListener('click', () => {
        state.detailReturnView = 'timeline';
        state.timelineSavedTop = getTimelineScroll();
        openList(task.listId, task.id);
      });

      list.appendChild(row);
    });

    section.appendChild(list);
    el.timelineContent.appendChild(section);
  });

  addAgendaStudy(allTasks);
  appendMissedArchive(allTasks);
  setTimelineScroll(scrollPos);
}


/**
 * Sort an array of tasks alphabetically by name.
 * Returns a NEW sorted array (does not mutate).
 */
function sortTasksByName(tasks) {
  return [...tasks].sort((a, b) => {
    return (a.name || '').localeCompare(b.name || '', 'it', { numeric: true, sensitivity: 'base' });
  });
}

/**
 * Get the current sort mode from the select element.
 * Returns: 'inserimento', 'urgenza', or 'nome'.
 */
function getCurrentSortMode() {
  return el.listSortSelect?.value || 'inserimento';
}



// ============================================================
// RIMANDA (»)
// Un clic: periodo successivo. Doppio clic, pressione lunga o
// tasto destro: finestrella per scegliere il periodo.
// ============================================================

const LONG_PRESS_MS   = 500;
const DOUBLE_CLICK_MS = 300;

function postponeTitle(nextPeriod) {
  return escapeHtml(`Rimanda: ${nextPeriod ? nextPeriod.label : ''} (doppio clic o tieni premuto per scegliere)`);
}

/** `apply(data)` salva sul task i campi del nuovo periodo */
function bindPostponeButton(btn, task, nextKey, apply) {
  let pressTimer = null;
  let clickTimer = null;
  let longPressed = false;

  const moveTo = key => {
    const p = getPeriod(key);
    return apply({
      plannedPeriod:      key,
      plannedPeriodUntil: p ? p.getEnd() : null,
      overdue:            false,
    });
  };
  const openPicker = () => {
    clearTimeout(pressTimer);
    clearTimeout(clickTimer);
    clickTimer = null;
    openPostponePicker(btn, task.plannedPeriod, moveTo);
  };
  const cancelPress = () => clearTimeout(pressTimer);

  btn.addEventListener('pointerdown', e => {
    longPressed = false;
    if (e.button !== 0) return;
    pressTimer = setTimeout(() => { longPressed = true; openPicker(); }, LONG_PRESS_MS);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => btn.addEventListener(ev, cancelPress));

  // Tasto destro su desktop; su Android è anche l'effetto della pressione lunga
  btn.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    longPressed = true;
    openPicker();
  });

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (longPressed) { longPressed = false; return; }
    if (clickTimer) { openPicker(); return; } // secondo clic
    // Si aspetta un attimo per capire se arriva un secondo clic
    clickTimer = setTimeout(() => { clickTimer = null; moveTo(nextKey); }, DOUBLE_CLICK_MS);
  });
}

function closePostponePicker() {
  document.getElementById('postpone-backdrop')?.remove();
}

function openPostponePicker(anchor, currentKey, onPick) {
  closePostponePicker();
  const rect = anchor.getBoundingClientRect();

  const backdrop = document.createElement('div');
  backdrop.id = 'postpone-backdrop';
  const menu = document.createElement('div');
  menu.id = 'postpone-picker';
  menu.innerHTML = '<div class="postpone-picker-title">Rimanda a…</div>';

  const now = Date.now();
  orderedPeriods().forEach(p => {
    // Periodi personalizzati a date fisse già finiti: nascosti
    if (p.isCustom && p.type === 'once' && !p.repeatYearly && p.getEnd() !== null && p.getEnd() < now) return;
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = 'postpone-option' + (p.key === currentKey ? ' current' : '');
    opt.disabled = p.key === currentKey;
    opt.style.setProperty('--period-color', p.color);
    opt.textContent = p.label;
    opt.addEventListener('click', () => { closePostponePicker(); onPick(p.key); });
    menu.appendChild(opt);
  });

  // Si chiude toccando fuori. Il controllo su pointerdown evita che il rilascio
  // della pressione lunga richiuda subito la finestrella.
  let downOutside = false;
  backdrop.addEventListener('pointerdown', e => { downOutside = e.target === backdrop; });
  backdrop.addEventListener('click', e => {
    e.stopPropagation();
    if (downOutside && e.target === backdrop) closePostponePicker();
  });
  backdrop.addEventListener('contextmenu', e => e.preventDefault());

  backdrop.appendChild(menu);
  document.body.appendChild(backdrop);

  // Accanto al tasto, sempre dentro lo schermo
  const margin = 8;
  const w = menu.offsetWidth, h = menu.offsetHeight;
  const left = Math.max(margin, Math.min(rect.right - w, window.innerWidth - w - margin));
  let top = rect.bottom + 6;
  if (top + h > window.innerHeight - margin) top = Math.max(margin, rect.top - h - 6);
  menu.style.left = `${left}px`;
  menu.style.top  = `${top}px`;
}


// ============================================================
// RENDER — TASK LIST (inside a single list view)
// ============================================================

function renderTaskList() {
  const width = el.taskList.clientWidth; // prima di svuotare, per non perdere lo scorrimento
  el.taskList.innerHTML = '';

  const activeList = state.lists.find(l => l.id === state.activeListId);
  if (isTracker(activeList)) {
    renderTrackerList(activeList, width);
    return;
  }
  if (isStudyList(activeList)) {
    const listId = activeList.id;
    const item = document.createElement('li');
    item.className = 'study-item';
    item.appendChild(buildStudyCard(activeList, state.tasks, {
      color: getListColorHex(activeList),
      onEdit: openListSettings,
      onLog: (task, added) => logStudy(listId, task, added),
    }));
    el.taskList.appendChild(item);
  }

  if (isExamBox(activeList)) {
    renderExamBox(activeList);
    if (!state.tasks.length) return;
  }

  const subs = activeList ? sublistsOf(activeList) : [];
  if (subs.length) {
    const block = document.createElement('li');
    block.className = 'sublists';
    block.innerHTML = `
      <div class="sublists-head">
        <span>Sottoliste</span>
        <button type="button" class="sublists-add">+ Aggiungi</button>
      </div>`;
    block.querySelector('.sublists-add').addEventListener('click', () => showModal(activeList.id));
    block.appendChild(buildSublistRows(subs));
    el.taskList.appendChild(block);
    el.taskList.insertAdjacentHTML('beforeend', '<li class="sublists-head"><span>Cose sfuse</span></li>');
  }

  if (state.tasks.length === 0) {
    el.taskList.insertAdjacentHTML('beforeend', subs.length
      ? '<li class="sublists-empty">Niente di sfuso. Scrivi qui sopra cose come “pagare la rata”.</li>'
      : `
      <div class="empty-state">
        <div class="empty-state-icon">✓</div>
        <div class="empty-state-text">Tutto a posto! Aggiungi il primo task.</div>
      </div>`);
    return;
  }

  // Split: incomplete first (manual order), done at the bottom.
  // For daily tasks "done" means completed today.
  let incomplete = state.tasks.filter(t => !isDailyTaskEffectivelyCompleted(t));
  const skippedTasks = state.tasks.filter(t => !t.missed && isDailyTaskEffectivelyCompleted(t) && isSkippedOnly(t));
  const missedTasks = state.tasks.filter(t => t.missed);
  const completed  = state.tasks.filter(t =>  isDailyTaskEffectivelyCompleted(t) && !isSkippedOnly(t) && !t.missed);

  // Apply sorting based on current sort mode
  const sortMode = getCurrentSortMode();
  if (sortMode === 'urgenza') {
    incomplete = sortTasksBySchedule(incomplete);
  } else if (sortMode === 'nome') {
    incomplete = sortTasksByName(incomplete);
  } else {
    // 'inserimento' (default): most recently added first
    incomplete = [...incomplete].sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
  }

  function appendTaskRow(task, isDone, isSkipped = false, isMissed = false) {
    const period       = (!isDone && task.plannedPeriod) ? getPeriod(task.plannedPeriod) : null;
    const deadlinePast = isDeadlinePast(task.deadline);

    const li = document.createElement('li');
    li.className = [
      'task-item',
      isDone       ? 'completed' : '',
      isSkipped || isMissed ? 'skipped' : '',
      task.overdue ? 'overdue'   : '',
    ].filter(Boolean).join(' ');
    li.dataset.id = task.id;
    li.draggable  = !isDone && sortMode === 'inserimento'; // only draggable in 'inserimento' mode

    const nextKey = !isDone ? nextPeriodKey(task.plannedPeriod) : null;

    li.innerHTML = `
      ${isDone || sortMode !== 'inserimento' ? '' : '<span class="task-drag-handle">⠿</span>'}
      <span class="task-check ${isDone && !isSkipped && !isMissed ? 'checked' : ''}" data-action="check"></span>
      <div class="task-body">
        <span class="task-name">${escapeHtml(task.name)}</span>${isSkipped ? '<span class="skipped-badge">⏭ saltato</span>' : ''}${isMissed ? `<span class="skipped-badge">⌛ scaduto${task.missedDate ? ' il ' + formatDeadline(task.missedDate) : ''}</span>` : ''}
        ${buildTaskMetaHtml(task, period, deadlinePast, isDone)}
        ${!isDone && task.milestones && task.milestones.length > 0 ? buildTaskMilestonesHtml(task) : ''}
      </div>
      ${task.notes && !isDone ? '<span class="task-has-notes" title="Ha note"></span>' : ''}
      ${canSkipTask(task) && (!isDone || isSkipped) ? skipButtonHtml('task-skip-btn', task, isSkipped) : ''}
      ${canMissTask(task) ? missButtonHtml('task-miss-btn') : ''}
      ${isMissed ? '<button type="button" class="skip-btn task-miss-restore" title="Ripristina tra le cose da fare" aria-label="Ripristina">↩</button>' : ''}
      ${nextKey ? `<button class="task-postpone-btn" title="${postponeTitle(getPeriod(nextKey))}">»</button>` : ''}
    `;

    const missBtn = li.querySelector('.task-miss-btn');
    if (missBtn) missBtn.addEventListener('click', e => {
      e.stopPropagation();
      setTaskMissed(state.activeListId, task, true).then(renderTaskList);
    });
    const missRestore = li.querySelector('.task-miss-restore');
    if (missRestore) missRestore.addEventListener('click', e => {
      e.stopPropagation();
      setTaskMissed(state.activeListId, task, false).then(renderTaskList);
    });
    const skipBtn = li.querySelector('.task-skip-btn');
    if (skipBtn) skipBtn.addEventListener('click', e => {
      e.stopPropagation();
      setTaskSkipped(state.activeListId, task, todayIsoNow(), !isSkipped);
    });

    li.querySelector('[data-action="check"]').addEventListener('click', e => {
      e.stopPropagation();
      if (isSkipped) { setTaskSkipped(state.activeListId, task, todayIsoNow(), false); return; }
      if (isMissed) { setTaskMissed(state.activeListId, task, false).then(renderTaskList); return; }
      updateTask(task.id, buildCompleteUpdate(task, !isDailyTaskEffectivelyCompleted(task)));
    });
    if (nextKey) {
      const listId = state.activeListId;
      bindPostponeButton(li.querySelector('.task-postpone-btn'), task, nextKey,
        data => updateTaskInList(listId, task.id, data));
    }
    li.addEventListener('click', () => openDetailPanel(task.id));
    
    // Add event listeners to milestone chips
    if (!isDone && task.milestones && task.milestones.length > 0) {
      li.querySelectorAll('[data-ms-idx]').forEach(chip => {
        chip.addEventListener('click', async e => {
          e.stopPropagation();
          const idx = parseInt(chip.dataset.msIdx);
          const freshTask = state.tasks.find(t => t.id === task.id) || task;
          const freshMs   = (freshTask.milestones || []).map((fm, fi) =>
            fi === idx ? { ...fm, done: !fm.done } : fm
          );
          const allDone = freshMs.every(fm => fm.done);
          const updates = { milestones: freshMs };
          if (allDone) Object.assign(updates, buildCompleteUpdate(freshTask, true));
          else if (freshTask.completed) Object.assign(updates, buildCompleteUpdate(freshTask, false));
          await updateTaskInList(state.activeListId, task.id, updates, freshTask);
          renderTaskList();
        });
      });
    }
    
    el.taskList.appendChild(li);
  }

  incomplete.forEach(task => appendTaskRow(task, false));

  if (skippedTasks.length > 0) {
    const divider = document.createElement('li');
    divider.className = 'task-completed-divider';
    divider.innerHTML = `<span class="task-completed-divider-label">Saltati (${skippedTasks.length})</span>`;
    el.taskList.appendChild(divider);
    skippedTasks.forEach(task => appendTaskRow(task, true, true));
  }

  if (missedTasks.length > 0) {
    const divider = document.createElement('li');
    divider.className = 'task-completed-divider';
    divider.innerHTML = `<span class="task-completed-divider-label">⌛ Scaduti (${missedTasks.length})</span>`;
    el.taskList.appendChild(divider);
    missedTasks.forEach(task => appendTaskRow(task, true, false, true));
  }

  if (completed.length > 0) {
    const divider = document.createElement('li');
    divider.className = 'task-completed-divider';
    divider.innerHTML = `<span class="task-completed-divider-label">Completati (${completed.length})</span>`;
    el.taskList.appendChild(divider);
    completed.forEach(task => appendTaskRow(task, true));
  }

  bindTaskDragDrop();
}

// isDone=true → hide period / deadline chips (task already done)
function buildTaskMetaHtml(task, period, deadlinePast, isDone = false) {
  const parts = [];
  const studyList = state.lists.find(l => l.id === state.activeListId);
  if (!isDone && isStudyList(studyList) && isMaterial(task)) {
    const unit = (STUDY_UNITS[task.study.unit] || STUDY_UNITS.pp).short;
    parts.push(`<span class="task-study-chip">${Math.min(task.study.total, task.study.done?.[paceOnOf(studyList.study)] || 0)} / ${task.study.total} ${unit}</span>`);
  }
  if (period && !isDone) {
    const bang = task.overdue ? '<span class="period-bang">!</span>' : '';
    if (period.key === 'ogni_giorno') {
      parts.push(`<span class="task-period-pill task-period-pill--daily">${bang}${period.label} ↻</span>`);
    } else {
      // Use overdue color if task is overdue, otherwise use period color
      const displayColor = getOverdueColor(task) || period.color;
      parts.push(`<span class="task-period-pill"
        style="background:${displayColor}18;color:${displayColor};border-color:${displayColor}50"
      >${bang}${period.label}</span>`);
    }
  }
  // Recurrence badge — fixed color per type, never inherits period color
  if (isRecurringTask(task) && !isDone) {
    const badgeColor = getRecurrenceColor(task.recurrence.type);
    const label      = getRecurrenceLabel(task.recurrence);
    parts.push(`<span class="task-recurrence-badge" style="color:${badgeColor};border-color:${badgeColor}50;background:${badgeColor}18" title="${label}">↻ ${label}</span>`);
  }
  if (task.deadline && !isDone) {
    parts.push(`<span class="task-deadline-chip ${deadlinePast ? 'past' : ''}">⏰ ${formatDeadline(task.deadline)}</span>`);
  }
  // Mini progress bar if milestones exist
  const ms = task.milestones;
  if (ms && ms.length > 0 && !isDone) {
    const doneCnt = ms.filter(m => m.done).length;
    const pct = Math.round(doneCnt / ms.length * 100);
    const list = state.lists.find(l => l.id === state.activeListId);
    const lc = getListColorHex(list);
    const grad = lc
      ? `linear-gradient(90deg, ${lc} 0%, #FF98A9 100%)`
      : 'linear-gradient(90deg, var(--blue) 0%, var(--pink) 100%)';
    parts.push(`<span class="task-mini-progress" title="${pct}% completato">
      <span class="task-mini-progress-fill" style="width:${pct}%;background:${grad}"></span>
      <span class="task-mini-progress-label">${doneCnt}/${ms.length}</span>
    </span>`);
  }
  return parts.length > 0 ? `<div class="task-meta">${parts.join('')}</div>` : '';
}

// Build milestone chips for task-view
function buildTaskMilestonesHtml(task) {
  const ms = task.milestones;
  if (!ms || ms.length === 0) return '';
  
  const chipsHtml = ms.map((m, idx) => {
    const doneClass = m.done ? ' done' : '';
    return `<span class="task-ms-chip${doneClass}" data-ms-idx="${idx}" title="${m.done ? 'Completato - Clicca per riaprire' : 'Non completato - Clicca per completare'}">${escapeHtml(m.name)}</span>`;
  }).join('');
  
  return `<div class="task-ms-row">${chipsHtml}</div>`;
}


// ============================================================
// RECURRENCE UI
// ============================================================

function _showDetailRecurrenceSub(type) {
  const daysWrap    = document.getElementById('detail-recurrence-days-wrap');
  const yearlyWrap  = document.getElementById('detail-recurrence-yearly-wrap');
  const customWrap  = document.getElementById('detail-recurrence-custom-wrap');
  if (daysWrap)   daysWrap.classList.toggle('hidden',   type !== 'daily');
  if (yearlyWrap) yearlyWrap.classList.toggle('hidden',  type !== 'yearly');
  if (customWrap) customWrap.classList.toggle('hidden',  type !== 'custom');
  // Hide all custom sub-inputs, then show the correct one
  ['detail-custom-monthday-wrap','detail-custom-nthweek-wrap','detail-custom-nthweekday-wrap']
    .forEach(id => { const el = document.getElementById(id); if (el) el.classList.add('hidden'); });
  if (type === 'custom') {
    const subTypeEl = document.getElementById('detail-custom-subtype');
    if (subTypeEl) _showDetailCustomSub(subTypeEl.value);
  }
}

function _showDetailCustomSub(subType) {
  const map = { monthDay: 'detail-custom-monthday-wrap', nthWeekOfMonth: 'detail-custom-nthweek-wrap', nthWeekday: 'detail-custom-nthweekday-wrap' };
  Object.values(map).forEach(id => { const el = document.getElementById(id); if (el) el.classList.add('hidden'); });
  const target = map[subType];
  if (target) { const el = document.getElementById(target); if (el) el.classList.remove('hidden'); }
}

function renderRecurrenceUI(task) {
  const typeEl = document.getElementById('detail-recurrence-type');
  if (!typeEl) return;

  const rec = task.recurrence || null;
  typeEl.value = rec ? rec.type : '';

  _showDetailRecurrenceSub(rec ? rec.type : '');

  // Day buttons — shown only for 'daily'; all active by default
  if (rec && rec.type === 'daily') {
    const included = (rec.days && rec.days.length > 0) ? rec.days : [0,1,2,3,4,5,6];
    document.querySelectorAll('#detail-recurrence-days .recurrence-day-btn').forEach(btn => {
      btn.classList.toggle('active', included.includes(parseInt(btn.dataset.day, 10)));
    });
  } else {
    document.querySelectorAll('#detail-recurrence-days .recurrence-day-btn').forEach(btn => btn.classList.remove('active'));
  }

  // Yearly inputs
  const yearlyDay   = document.getElementById('detail-recurrence-yearly-day');
  const yearlyMonth = document.getElementById('detail-recurrence-yearly-month');
  if (yearlyDay)   yearlyDay.value   = (rec && rec.yearDay   !== undefined) ? rec.yearDay   : '';
  if (yearlyMonth) yearlyMonth.value = (rec && rec.yearMonth !== undefined) ? rec.yearMonth : '0';

  // Custom sub-type
  if (rec && rec.type === 'custom') {
    const subTypeEl = document.getElementById('detail-custom-subtype');
    if (subTypeEl) subTypeEl.value = rec.subType || 'monthDay';
    _showDetailCustomSub(rec.subType || 'monthDay');

    if (rec.subType === 'monthDay') {
      const inp = document.getElementById('detail-custom-monthday');
      if (inp) inp.value = rec.monthDay || '';
    }
    if (rec.subType === 'nthWeekOfMonth') {
      const sel = document.getElementById('detail-custom-nthweek-n');
      if (sel) sel.value = rec.nthWeek || 1;
    }
    if (rec.subType === 'nthWeekday') {
      const nEl     = document.getElementById('detail-custom-nthweekday-n');
      const dayEl   = document.getElementById('detail-custom-nthweekday-day');
      const scopeEl = document.getElementById('detail-custom-nthweekday-scope');
      const monthEl = document.getElementById('detail-custom-nthweekday-month');
      const monthWrap = document.getElementById('detail-custom-nthweekday-month-wrap');
      if (nEl)     nEl.value     = rec.nthN  || 1;
      if (dayEl)   dayEl.value   = rec.nthDay  !== undefined ? rec.nthDay  : 1;
      if (scopeEl) scopeEl.value = rec.nthScope || 'month';
      if (monthWrap) monthWrap.classList.toggle('hidden', rec.nthScope !== 'year');
      if (monthEl && rec.nthMonth !== undefined) monthEl.value = rec.nthMonth;
    }
  }

  const hintEl = document.getElementById('detail-recurrence-hint');
  if (hintEl) hintEl.textContent = rec ? getRecurrenceLabel(rec) : '';
}

function _readDetailRecurrence() {
  const typeEl = document.getElementById('detail-recurrence-type');
  const type   = typeEl ? typeEl.value : '';
  if (!type) return null;

  const rec = { type };

  if (type === 'daily') {
    const active = [...document.querySelectorAll('#detail-recurrence-days .recurrence-day-btn.active')]
      .map(b => parseInt(b.dataset.day, 10));
    rec.days = active.length === 7 ? [] : active; // empty = all days
  }

  if (type === 'yearly') {
    const d = parseInt(document.getElementById('detail-recurrence-yearly-day')?.value, 10);
    const m = parseInt(document.getElementById('detail-recurrence-yearly-month')?.value, 10);
    rec.yearDay   = (!isNaN(d) && d >= 1 && d <= 31) ? d : null;
    rec.yearMonth = !isNaN(m) ? m : null;
  }

  if (type === 'custom') {
    const subType = document.getElementById('detail-custom-subtype')?.value || 'monthDay';
    rec.subType = subType;
    if (subType === 'monthDay') {
      const v = parseInt(document.getElementById('detail-custom-monthday')?.value, 10);
      rec.monthDay = (!isNaN(v) && v >= 1 && v <= 31) ? v : null;
    }
    if (subType === 'nthWeekOfMonth') {
      const v = parseInt(document.getElementById('detail-custom-nthweek-n')?.value, 10);
      rec.nthWeek = !isNaN(v) ? v : 1;
    }
    if (subType === 'nthWeekday') {
      const n    = parseInt(document.getElementById('detail-custom-nthweekday-n')?.value, 10);
      const day  = parseInt(document.getElementById('detail-custom-nthweekday-day')?.value, 10);
      const scope = document.getElementById('detail-custom-nthweekday-scope')?.value || 'month';
      rec.nthN     = !isNaN(n)   ? n   : 1;
      rec.nthDay   = !isNaN(day) ? day : 0;
      rec.nthScope = scope;
      if (scope === 'year') {
        const m = parseInt(document.getElementById('detail-custom-nthweekday-month')?.value, 10);
        if (!isNaN(m)) rec.nthMonth = m;
      }
    }
  }

  return rec;
}

function saveRecurrence() {
  if (!state.activeTaskId) return;
  const task = state.tasks.find(t => t.id === state.activeTaskId);
  if (!task) return;

  const rec = _readDetailRecurrence();

  if (!rec) {
    updateTask(state.activeTaskId, { recurrence: null });
    const hintEl = document.getElementById('detail-recurrence-hint');
    if (hintEl) hintEl.textContent = '';
    return;
  }

  const periodKey = getRecurrencePeriodKey(rec);
  const period    = periodKey ? getPeriod(periodKey) : null;
  const until     = period ? period.getEnd() : null;

  updateTask(state.activeTaskId, {
    recurrence:         rec,
    plannedPeriod:      periodKey || task.plannedPeriod,
    plannedPeriodUntil: until !== undefined ? until : task.plannedPeriodUntil,
    completed:          false,
    lastCompletedDate:  null,
    overdue:            false,
  });

  const hintEl = document.getElementById('detail-recurrence-hint');
  if (hintEl) hintEl.textContent = getRecurrenceLabel(rec);
}


// ============================================================
// DETAIL PANEL
// ============================================================

/** Pulsante "Salta oggi" della scheda task: solo per task ricorrenti non ancora fatti */
function updateMissButton(task) {
  if (!el.btnMiss) return;
  const show = task.missed || canMissTask(task);
  el.btnMiss.classList.toggle('hidden', !show);
  if (show) el.btnMiss.textContent = task.missed ? '↩ Ripristina (non più scaduto)' : '⌛ Non fatto in tempo';
}

function updateSkipButton(task) {
  updateMissButton(task);
  if (!el.btnSkip) return;
  const show = canSkipTask(task) && !isCompletedToday(task);
  el.btnSkip.classList.toggle('hidden', !show);
  if (!show) return;
  el.btnSkip.textContent = isSkippedNow(task) ? '↩ Annulla salto' : `⏭ Salta ${skipWord(task)}`;
}

function openDetailPanel(taskId) {
  const task = state.tasks.find(t => t.id === taskId);
  if (!task) return;

  state.activeTaskId = taskId;
  el.detailTitle.value = task.name;
  el.detailNotes.value = task.notes || '';
  el.btnComplete.textContent = task.completed ? 'Segna incompleto' : 'Segna completo';
  updateSkipButton(task);
  el.detailDeadline.value = task.deadline || '';
  updateDeadlineStatus(task.deadline);
  populatePeriodSelect(task.plannedPeriod); // ordine sempre aggiornato alla data di oggi
  el.detailPeriod.value = task.plannedPeriod || '';
  populateDetailListSelect(state.activeListId);

  if (task.overdue && !task.completed) {
    el.detailOverdueBar.classList.remove('hidden');
    const fromPeriod = task.overdueFrom && task.overdueFrom !== task.plannedPeriod ? getPeriod(task.overdueFrom) : null;
    el.detailOverdueBar.textContent = fromPeriod
      ? `⚠ Non completato in tempo! Era in "${fromPeriod.label}". Modifica il periodo per azzerare l'avviso.`
      : `⚠ Non completato in tempo! Modifica il periodo per azzerare l'avviso.`;
  } else {
    el.detailOverdueBar.classList.add('hidden');
  }

  // Show/hide "apply list defaults" button
  const list = state.lists.find(l => l.id === state.activeListId);
  const listColorHex = getListColorHex(list);
  const hasDefaults = list && list.defaultMilestones && list.defaultMilestones.length > 0;
  if (el.btnApplyDefaultMs) {
    el.btnApplyDefaultMs.classList.toggle('hidden', !hasDefaults);
    if (hasDefaults) {
      el.btnApplyDefaultMs.textContent = `⊕ Tappe lista (${list.defaultMilestones.length})`;
    }
  }

  el.detailPanel.classList.remove('hidden');
  el.detailPanel.classList.add('open');
  el.overlay.classList.remove('hidden');
  renderMilestones(task, listColorHex);
  renderRecurrenceUI(task);
  openHabitSection(task);
  renderDetailStudy(task);
}

/**
 * Mostra/nasconde e popola la sezione "Abitudine" della scheda task
 * (statistiche + mini calendario), visibile solo per task ricorrenti.
 * Al primo apertura di un dato task, riparte sempre dal mese corrente.
 */
async function openHabitSection(task) {
  if (!el.detailHabitSection) return;
  if (!isRecurringTask(task)) {
    el.detailHabitSection.classList.add('hidden');
    return;
  }
  el.detailHabitSection.classList.remove('hidden');
  const today = new Date();
  habitPanelState.taskId = task.id;
  habitPanelState.listId = state.activeListId;
  habitPanelState.year   = today.getFullYear();
  habitPanelState.month  = today.getMonth();
  habitPanelState.mode   = 'done';
  syncHabitModeButtons();
  await refreshHabitEntries(task.id);
  renderHabitStats(task);
  renderHabitCalGrid();
}

/** Ricarica dal log storico tutte le entry di completamento per un task */
async function refreshHabitEntries(taskId) {
  try {
    const snap = await completionsRef().where('taskId', '==', taskId).get();
    habitPanelState.entries = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (e) {
    habitPanelState.entries = [];
  }
}

/** Aggiorna i 3 contatori: giorni totali, streak corrente, % di successo */
function renderHabitStats(task) {
  if (!el.habitStatDays) return;
  const entries = habitPanelState.entries;
  const rec = task.recurrence;

  el.habitStatDays.textContent   = entries.length;
  el.habitStatStreak.textContent = computeHabitStreak(task, entries);

  let pctText = '—';
  const createdDate = (task.createdAt && typeof task.createdAt.toDate === 'function')
    ? task.createdAt.toDate() : null;
  if (createdDate) {
    const from = new Date(createdDate); from.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    let expected = countScheduledOccurrences(rec, from, today);
    const done     = countCompletedPeriods(rec, entries);
    // i giorni saltati non si contano tra quelli "previsti"
    const doneKeys = new Set(entries.map(e => { const [y, m, d] = e.date.split('-').map(Number); return habitPeriodKeyForDate(rec, new Date(y, m - 1, d)); }));
    const fromIso = toIso(from.getFullYear(), from.getMonth() + 1, from.getDate());
    const toIsoStr = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
    const skipKeys = new Set();
    (task.skippedDates || []).forEach(iso => {
      if (iso < fromIso || iso > toIsoStr) return;
      const [y, m, d] = iso.split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      if (isPerDayRecurrence(rec) && rec.days && rec.days.length > 0 && !rec.days.includes(dt.getDay())) return;
      const k = habitPeriodKeyForDate(rec, dt);
      if (!doneKeys.has(k)) skipKeys.add(k);
    });
    expected = Math.max(0, expected - skipKeys.size);
    if (expected > 0) pctText = `${Math.round(Math.min(done / expected, 1) * 100)}%`;
  }
  el.habitStatPct.textContent = pctText;
}

function syncHabitModeButtons() {
  document.querySelectorAll('.habit-mode-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.mode === habitPanelState.mode));
  const hint = document.querySelector('.habit-cal-hint');
  if (hint) hint.textContent = habitPanelState.mode === 'skip'
    ? 'Tocca un giorno per saltarlo (anche nel futuro, es. vacanze): non conta come fatto né come mancato'
    : 'Tocca un giorno per segnarlo fatto/non fatto';
}

/** Disegna la griglia del mini-calendario per habitPanelState.year/month */
function renderHabitCalGrid() {
  if (!el.habitCalGrid) return;
  const { year, month, entries } = habitPanelState;
  const doneDates = new Set(entries.map(e => e.date));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());

  el.habitCalMonthLabel.textContent = `${IT_MONTHS[month]} ${year}`;

  const firstDay = new Date(year, month, 1);
  const firstDow = firstDay.getDay();
  const offset   = firstDow === 0 ? 6 : firstDow - 1;
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  el.habitCalGrid.innerHTML = '';
  IT_DAYS_SHORT.forEach(d => {
    const h = document.createElement('div');
    h.className = 'habit-cal-dow';
    h.textContent = d[0];
    el.habitCalGrid.appendChild(h);
  });
  for (let i = 0; i < offset; i++) {
    const blank = document.createElement('div');
    blank.className = 'habit-cal-cell habit-cal-cell--blank';
    el.habitCalGrid.appendChild(blank);
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const iso = toIso(year, month + 1, day);
    const isFuture = iso > todayIso;
    const isDone   = doneDates.has(iso);
    const skipTask = state.tasks.find(t => t.id === habitPanelState.taskId);
    const isSkippedDay = !isDone && !!skipTask && (skipTask.skippedDates || []).includes(iso);
    const skipMode = habitPanelState.mode === 'skip';
    const cell = document.createElement('div');
    cell.className = [
      'habit-cal-cell',
      isDone   ? 'habit-cal-cell--done'   : '',
      isSkippedDay ? 'habit-cal-cell--skipped' : '',
      isFuture ? 'habit-cal-cell--future' : '',
      iso === todayIso ? 'habit-cal-cell--today' : '',
    ].filter(Boolean).join(' ');
    cell.textContent = day;
    if (skipMode) {
      cell.title = isSkippedDay ? 'Saltato — tocca per annullare' : (isDone ? 'Già fatto' : 'Tocca per saltare questo giorno');
      if (!isDone) cell.addEventListener('click', async () => {
        const task = state.tasks.find(t => t.id === habitPanelState.taskId);
        if (!task) return;
        await setTaskSkipped(habitPanelState.listId, task, iso, !isSkippedDay);
        renderHabitStats(task);
        renderHabitCalGrid();
        updateSkipButton(task);
      });
    } else if (!isFuture) {
      cell.title = isDone ? 'Fatto — tocca per togliere la spunta' : 'Tocca per segnare fatto';
      cell.addEventListener('click', async () => {
        const task = state.tasks.find(t => t.id === habitPanelState.taskId);
        if (!task) return;
        const newDone = await toggleHabitDay(task, iso, habitPanelState.listId);
        if (newDone === null) return;
        await refreshHabitEntries(task.id);
        renderHabitStats(task);
        renderHabitCalGrid();
        if (iso === todayIso) {
          el.btnComplete.textContent = newDone ? 'Segna incompleto' : 'Segna completo';
        }
      });
    }
    el.habitCalGrid.appendChild(cell);
  }
}

function updateDeadlineStatus(isoStr) {
  if (!el.detailDeadlineStatus) return;
  if (!isoStr) { el.detailDeadlineStatus.textContent = ''; el.detailDeadlineStatus.className = 'deadline-status'; return; }
  if (isDeadlinePast(isoStr)) {
    el.detailDeadlineStatus.textContent = '⚠ Scaduta!';
    el.detailDeadlineStatus.className = 'deadline-status past';
  } else {
    const [y,m,d] = isoStr.split('-').map(Number);
    const diff = Math.ceil((new Date(y,m-1,d) - new Date()) / 86400000);
    el.detailDeadlineStatus.textContent = diff===0 ? 'Scade oggi' : diff===1 ? 'Scade domani' : `Scade tra ${diff} giorni`;
    el.detailDeadlineStatus.className = 'deadline-status ok';
  }
}

function closeDetailPanel() {
  const returnView = state.detailReturnView;
  state.activeTaskId = null;
  state.detailReturnView = null;
  el.detailPanel.classList.remove('open');
  el.overlay.classList.add('hidden');
  setTimeout(() => {
    el.detailPanel.classList.add('hidden');
    if (returnView === 'timeline') showTimeline(state.timelineSavedTop);
  }, 310);
}


// ============================================================
// MODAL
// ============================================================

let modalParentId = null; // valorizzato = si sta creando una sottolista

function showModal(parentId) {
  // Collegata anche direttamente ai click: in quel caso arriva l'evento, non un id
  modalParentId = typeof parentId === 'string' ? parentId : null;
  const parent = state.lists.find(l => l.id === modalParentId);
  el.modalTitle.textContent = parent ? `Nuova sottolista di ${parent.name}` : 'Nuova lista';
  el.modalListName.value = '';
  el.modalTypePlain.checked = true;
  el.modalBackdrop.classList.remove('hidden');
  setTimeout(() => el.modalListName.focus(), 50);
}
function hideModal() { el.modalBackdrop.classList.add('hidden'); }

async function handleCreateList() {
  const name = el.modalListName.value.trim();
  if (!name) return;
  const parent = state.lists.find(l => l.id === modalParentId);
  hideModal();
  const docRef = await listsRef().add({
    ...(parent ? { parentId: parent.id, color: parent.color || null } : {}),
    ...(el.modalTypeExams.checked ? { kind: 'exams' } : {}),
    ...(el.modalTypeTracker.checked ? { kind: 'tracker' } : {}),
    name, starred: false, order: state.lists.length,
    createdAt: firebase.firestore.FieldValue.serverTimestamp()
  });
  openList(docRef.id);
}


// ============================================================
// LIST SETTINGS MODAL
// ============================================================

let lsmTempMilestones = []; // working copy while modal is open

function openListSettings() {
  const list = state.lists.find(l => l.id === state.activeListId);
  if (!list) return;

  el.lsmName.value = list.name || '';
  lsmTempMilestones = [...(list.defaultMilestones || [])];

  // Build color swatches
  el.lsmColorSwatches.innerHTML = '';
  LIST_COLORS.forEach(c => {
    const sw = document.createElement('button');
    sw.className = 'lsm-swatch' + (list.color === c.key ? ' selected' : '');
    sw.style.background = c.hex;
    sw.dataset.colorKey = c.key;
    sw.title = c.label;
    if (c.key === 'c1') sw.style.border = '2px solid #ccc'; // yellow needs contrast
    sw.addEventListener('click', () => {
      el.lsmColorSwatches.querySelectorAll('.lsm-swatch').forEach(s => s.classList.remove('selected'));
      sw.classList.add('selected');
    });
    el.lsmColorSwatches.appendChild(sw);
  });
  // Add "no color" option
  const noColor = document.createElement('button');
  noColor.className = 'lsm-swatch lsm-swatch--none' + (!list.color ? ' selected' : '');
  noColor.dataset.colorKey = '';
  noColor.title = 'Nessun colore';
  noColor.innerHTML = '✕';
  noColor.addEventListener('click', () => {
    el.lsmColorSwatches.querySelectorAll('.lsm-swatch').forEach(s => s.classList.remove('selected'));
    noColor.classList.add('selected');
  });
  el.lsmColorSwatches.insertBefore(noColor, el.lsmColorSwatches.firstChild);

  renderLsmMilestones();
  fillStudySettings(list);
  fillParentSelect(list);
  el.listSettingsBackdrop.classList.remove('hidden');
  setTimeout(() => el.lsmName.focus(), 50);
}

function closeListSettings() {
  el.listSettingsBackdrop.classList.add('hidden');
}

function renderLsmMilestones() {
  el.lsmMilestonesList.innerHTML = '';
  lsmTempMilestones.forEach((name, idx) => {
    const row = document.createElement('div');
    row.className = 'lsm-ms-row';
    row.innerHTML = `
      <span class="lsm-ms-dot"></span>
      <input type="text" class="lsm-ms-name" value="${escapeHtml(name)}" aria-label="Nome della tappa" autocomplete="off">
      <button class="lsm-ms-delete" data-idx="${idx}" title="Rimuovi">✕</button>
    `;
    row.querySelector('.lsm-ms-name').addEventListener('change', e => {
      const value = e.target.value.trim();
      if (value) lsmTempMilestones[idx] = value; else e.target.value = lsmTempMilestones[idx];
    });
    row.querySelector('.lsm-ms-delete').addEventListener('click', () => {
      lsmTempMilestones.splice(idx, 1);
      renderLsmMilestones();
    });
    el.lsmMilestonesList.appendChild(row);
  });
}

async function saveListSettings() {
  const name = el.lsmName.value.trim();
  if (!name) return;
  const selectedSwatch = el.lsmColorSwatches.querySelector('.lsm-swatch.selected');
  const colorKey = selectedSwatch ? selectedSwatch.dataset.colorKey : '';
  const updates = {
    name,
    color: colorKey || null,
    defaultMilestones: [...lsmTempMilestones],
  };
  const list = state.lists.find(l => l.id === state.activeListId);
  const study = readStudySettings();
  const kind = el.lsmKind.value;
  if (!el.lsmKind.disabled) updates.kind = kind || null;
  if (study.enabled && !kind) {
    const error = !study.weekdays.length ? 'Scegli almeno un giorno di studio.'
      : study.startDate && study.examDate && study.startDate >= study.examDate ? 'La data di inizio deve venire prima dell’esame.'
      : '';
    if (error) { alert(error); return; }
    updates.study = study;
  } else if (list?.study) {
    updates.study = { ...list.study, enabled: false }; // i dati restano, se la riaccendi
  }
  if (!el.lsmParent.disabled) updates.parentId = el.lsmParent.value || null;
  const resync = updates.study?.enabled && list?.study ? state.tasks.filter(t => isMaterial(t)
    && isStudyFinished(list.study, t.study) !== isStudyFinished(updates.study, t.study)) : [];
  await updateList(state.activeListId, updates);
  for (const t of resync) await updateTask(t.id, buildCompleteUpdate(t, isStudyFinished(updates.study, t.study)));
  renderSidebar();
  renderListHeader(state.lists.find(l => l.id === state.activeListId));
  updateStudyQuickAdd(state.lists.find(l => l.id === state.activeListId));
  renderTaskList();
  // Also update the title input live
  el.listTitleInput.value = name;
  closeListSettings();
}


// ============================================================
// TRACKER (griglie e logica in tracker.js)
// ============================================================

function addTrackerItem(name) {
  const scale = +el.trackerQuickMode.value > 1;
  const tracker = { mode: scale ? 'scale' : 'check', marks: {} };
  if (scale) Object.assign(tracker, readLevelFields(el.trackerLevels));
  tasksRef(state.activeListId).add({
    name, completed: false, notes: '', order: state.tasks.length,
    deadline: null, plannedPeriod: null, plannedPeriodUntil: null, overdue: false,
    recurrence: null, milestones: [],
    tracker,
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  }).catch(e => { console.warn('addTrackerItem failed', e); showToast('Impossibile aggiungere la voce'); });
  // I nomi dei livelli si svuotano, il numero resta per la voce successiva
  el.trackerLevels.querySelectorAll('input').forEach(i => { i.value = i.type === 'color' ? i.defaultValue : ''; });
}

function renderTrackerList(list, width) {
  const listId = list.id;
  const save = (item, data) => tasksRef(listId).doc(item.id).update(data)
    .catch(e => { console.warn('tracker save failed', e); showToast('Impossibile salvare'); });
  const item = document.createElement('li');
  item.className = 'study-item';
  item.appendChild(buildTracker([...state.tasks].sort((a, b) => (a.order || 0) - (b.order || 0)), {
    listId,
    color: getListColorHex(list) || 'var(--blue)',
    width,
    // Si scrive solo il giorno toccato: due dispositivi non si sovrascrivono
    onMark: (task, iso, value) => save(task, { [`tracker.marks.${iso}`]: value ?? firebase.firestore.FieldValue.delete() }),
    onRename: (task, name) => save(task, { name }),
    onConfig: (task, mode, labels, colors) => save(task, { 'tracker.mode': mode, 'tracker.labels': labels, 'tracker.colors': colors }),
    onLevels: (task, tracker) => save(task, {
      'tracker.mode': tracker.mode, 'tracker.labels': tracker.labels,
      'tracker.colors': tracker.colors, 'tracker.marks': tracker.marks,
    }),
    onDelete: task => {
      if (confirm(`Eliminare “${task.name}” e tutto il suo storico?`)) deleteTask(task.id);
    },
  }));
  el.taskList.appendChild(item);
}


// ============================================================
// SOTTOLISTE
// Una sottolista è una lista normale con `parentId`: task, studio,
// Agenda e Calendario funzionano come per le altre. Un solo livello.
// ============================================================

// Una raccolta di esami (kind 'exams') contiene esami: ognuno è una lista con
// le sue date, e dentro i suoi materiali. È l'unico caso con un livello in più.
const isExamBox = list => list?.kind === 'exams';

/** La lista madre, o null. Se la madre non esiste più la lista torna principale. */
function parentOf(list) {
  const parent = list?.parentId && state.lists.find(l => l.id === list.parentId);
  if (!parent || parent.id === list.id) return null;
  if (!parent.parentId) return parent;
  const top = state.lists.find(l => l.id === parent.parentId);
  return isExamBox(parent) && !isExamBox(list) && top && !top.parentId ? parent : null;
}
const isExam     = list => isExamBox(parentOf(list));
const childrenOf = id => state.lists.filter(l => parentOf(l)?.id === id);
const topLists   = () => state.lists.filter(l => !parentOf(l));
const branch     = list => [list, ...childrenOf(list.id).flatMap(branch)];
const treeLists  = () => topLists().flatMap(branch);
/** Le liste in cui si possono mettere task (raccolte e tracker hanno altro). */
const taskLists  = () => treeLists().filter(l => !isExamBox(l) && !isTracker(l));
/** Le sottoliste che si vedono in barra laterale: gli esami stanno nella raccolta. */
const sublistsOf = list => isExamBox(list) ? [] : childrenOf(list.id);

function listPath(list) {
  const parent = parentOf(list);
  return parent ? `${listPath(parent)} › ${list.name}` : (list?.name || '');
}

/** Liste chiuse nella barra laterale: preferenza di questo dispositivo. */
function collapsedLists() {
  try { return new Set(JSON.parse(localStorage.getItem('todo-collapsed-lists')) || []); }
  catch { return new Set(); }
}
function toggleCollapsed(id) {
  const set = collapsedLists();
  if (!set.delete(id)) set.add(id);
  try { localStorage.setItem('todo-collapsed-lists', JSON.stringify([...set])); } catch {}
}

function renderListHeader(list) {
  if (!list) return;
  const parent = parentOf(list);
  el.listBreadcrumb.classList.toggle('hidden', !parent);
  el.listBreadcrumb.textContent = parent ? `‹ ${parent.name}` : '';
  const box = isExamBox(list);
  el.btnAddSublist.classList.toggle('hidden', !!parent || box);
  // In una raccolta il campo in alto aggiunge un esame, non un task
  const tracker = isTracker(list);
  el.listView.classList.toggle('is-exam-box', box);
  el.listView.classList.toggle('is-tracker', tracker);
  if (tracker) el.btnAddSublist.classList.add('hidden');
  el.taskInput.placeholder = box ? 'Nuovo esame e Invio…'
    : tracker ? 'Cosa vuoi tracciare? (es. Doccia)'
    : 'Aggiungi un task e premi Invio…';
  if (box && !el.examQuickStart.value) el.examQuickStart.value = todayKey();
}

const sublistMeta = new Map(); // id → ultimo riepilogo, per non lampeggiare a ogni aggiornamento

function describeSublist(list, tasks) {
  if (isTracker(list)) return { text: trackerSummary(tasks), pct: null };
  if (isExamBox(list)) {
    const exams = childrenOf(list.id);
    if (!exams.length) return { text: 'Nessun esame', pct: null };
    const next = sortExams(exams).find(e => e.study?.examDate >= todayKey());
    return { text: `${exams.length} ${exams.length === 1 ? 'esame' : 'esami'}`
      + (next ? ` · prossimo: ${next.name}, ${shortDate(next.study.examDate)}` : ''), pct: null };
  }
  if (isStudyList(list)) {
    const plan = computePlan(list.study, tasks);
    const goal = plan.isStudyDay ? plan.pools.reduce((s, p) => s + p.perDay, 0) : 0;
    const done = plan.pools.reduce((s, p) => s + Math.min(p.done, p.perDay), 0);
    return { text: studySummary(list, tasks), pct: goal ? Math.round(done / goal * 100) : null };
  }
  const open = tasks.filter(t => !isDailyTaskEffectivelyCompleted(t)).length;
  return { text: open ? `${open} da fare` : tasks.length ? 'Tutto fatto' : 'Vuota', pct: null };
}

/** Righe delle sottoliste: nome, a che punto è, barra di oggi per gli esami. */
function buildSublistRows(subs) {
  const box = document.createElement('div');
  box.className = 'sublist-rows';
  subs.forEach(sub => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'sublist-row';
    row.style.setProperty('--sub-color', getListColorHex(sub) || 'var(--blue)');
    row.innerHTML = `
      <span class="sublist-dot"></span>
      <span class="sublist-body">
        <span class="sublist-name">${escapeHtml(sub.name)}</span>
        <span class="sublist-meta"></span>
        <span class="sublist-bar hidden"><span></span></span>
      </span>
      <span class="sublist-go" aria-hidden="true">›</span>`;
    row.addEventListener('click', e => { e.stopPropagation(); openList(sub.id); });

    const paint = ({ text, pct }) => {
      row.querySelector('.sublist-meta').textContent = text;
      const bar = row.querySelector('.sublist-bar');
      bar.classList.toggle('hidden', pct === null);
      bar.classList.toggle('met', pct >= 100);
      bar.firstElementChild.style.width = `${Math.min(100, pct || 0)}%`;
    };
    if (sublistMeta.has(sub.id)) paint(sublistMeta.get(sub.id));
    fetchTasksForList(sub.id).then(tasks => {
      const meta = describeSublist(sub, tasks);
      sublistMeta.set(sub.id, meta);
      paint(meta);
    }).catch(e => console.warn('sottolista non caricata', e));
    box.appendChild(row);
  });
  return box;
}

/** Nelle impostazioni: dentro quale lista sta questa. */
function fillParentSelect(list) {
  const box = isExamBox(list);
  const exam = isExam(list);
  const hasSubs = !box && childrenOf(list.id).length > 0;
  el.lsmParent.innerHTML = '<option value="">Nessuna: è una lista principale</option>';
  // Si entra in una lista principale; una lista di studio anche in una raccolta di esami
  treeLists().filter(l => l.id !== list.id && (!parentOf(l) || (isExamBox(l) && !box && isStudyList(list))))
    .forEach(l => {
      const opt = document.createElement('option');
      opt.value = l.id;
      opt.textContent = listPath(l);
      el.lsmParent.appendChild(opt);
    });
  el.lsmParent.value = parentOf(list)?.id || '';
  el.lsmParent.disabled = hasSubs;
  el.lsmParentHint.classList.toggle('hidden', !hasSubs);

  // Un esame resta un esame; una raccolta con esami dentro resta una raccolta
  const hasExams = box && childrenOf(list.id).length > 0;
  const special = box || isTracker(list);
  el.lsmKind.value = list.kind || '';
  el.lsmKind.disabled = hasExams || hasSubs || exam;
  el.lsmKindBox.classList.toggle('hidden', exam || hasSubs);
  el.lsmKindHint.classList.toggle('hidden', !hasExams);
  el.lsmStudyBox.classList.toggle('hidden', special || exam);
  el.lsmMsBox.classList.toggle('hidden', special);
  if (special) el.lsmStudyFields.classList.add('hidden');
}

// ── Raccolta di esami ─────────────────────────────────────────

const activeNavId = () => {
  const list = state.lists.find(l => l.id === state.activeListId);
  return isExam(list) ? parentOf(list).id : state.activeListId;
};

/** Prima gli esami in arrivo (per data), poi quelli senza data, in fondo i passati. */
function sortExams(exams) {
  const rank = e => !e.study?.examDate ? 1 : e.study.examDate < todayKey() ? 2 : 0;
  return [...exams].sort((a, b) => rank(a) - rank(b)
    || (a.study?.examDate || '').localeCompare(b.study?.examDate || '')
    || (a.order || 0) - (b.order || 0));
}

const EXAM_COLORS = ['c5', 'c9', 'c2', 'c7', 'c11', 'c4', 'c8', 'c12'];

/** Aggiunge un esame alla raccolta aperta. false = date da correggere. */
function addExam(name) {
  const startDate = el.examQuickStart.value || todayKey();
  const examDate = el.examQuickDate.value || null;
  if (examDate && startDate >= examDate) {
    alert('La data di inizio deve venire prima dell’esame.');
    return false;
  }
  listsRef().add({
    name,
    parentId: state.activeListId,
    color: EXAM_COLORS[childrenOf(state.activeListId).length % EXAM_COLORS.length],
    starred: false,
    order: state.lists.length,
    study: {
      enabled: true, startDate, examDate,
      weekdays: [0, 1, 2, 3, 4, 5, 6], phases: ['read'], paceOn: 'read', link: '', notes: '',
    },
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  }).catch(e => { console.warn('addExam failed', e); showToast('Impossibile aggiungere l’esame'); });
  el.examQuickDate.value = '';
  el.examQuickStart.value = todayKey();
  return true;
}

const examTasks = new Map(); // id esame → ultimi task letti, per non lampeggiare

/** Una scheda per esame: ritmo di oggi, "Segna", e l'ingresso ai materiali. */
function renderExamBox(box) {
  const holder = document.createElement('li');
  holder.className = 'study-item exam-cards';
  el.taskList.appendChild(holder);

  const exams = sortExams(childrenOf(box.id));
  if (!exams.length) {
    holder.innerHTML = '<p class="sublists-empty">Nessun esame. Scrivi il nome qui sopra, scegli le date e premi Invio.</p>';
    return;
  }

  exams.forEach(exam => {
    const slot = document.createElement('div');
    holder.appendChild(slot);
    const paint = tasks => slot.replaceChildren(buildStudyCard(exam, tasks, {
      color: getListColorHex(exam),
      showName: true,
      openLabel: tasks.some(isMaterial) ? 'Materiali ›' : '+ Aggiungi libri, slide, video ›',
      onOpen: () => openList(exam.id),
      // le impostazioni si aprono appena i materiali sono caricati
      onEdit: () => { state.pendingSettings = true; openList(exam.id); },
      onLog: async (task, added) => { await logStudy(exam.id, task, added); load(); },
    }));
    const load = () => fetchTasksForList(exam.id).then(tasks => {
      examTasks.set(exam.id, tasks);
      paint(tasks);
    }).catch(e => console.warn('esame non caricato', e));
    if (examTasks.has(exam.id)) paint(examTasks.get(exam.id));
    load();
  });
}


// ============================================================
// LISTE DI STUDIO (calcoli e schede in study.js)
// ============================================================

function updateStudyQuickAdd(list) {
  el.studyQuick.classList.toggle('hidden', !isStudyList(list));
  el.studyQuickTotal.value = '';
}

/** Segna `added` pagine/slide/minuti fatti oggi sulla fase che conta per il ritmo. */
async function logStudy(listId, task, added) {
  const list = state.lists.find(l => l.id === listId);
  if (!list) return;
  const phase = paceOnOf(list.study);
  const study = withProgress(task.study, phase, (task.study.done?.[phase] || 0) + added, todayKey());
  const updates = { study };
  // Completo quando tutte le fasi arrivano al totale; una correzione lo riapre
  const finished = isStudyFinished(list.study, study);
  if (finished !== !!task.completed) Object.assign(updates, buildCompleteUpdate(task, finished));
  await updateTaskInList(listId, task.id, updates, task);
}

/** Gli esami da studiare oggi: una riga ciascuno, dentro la sezione "Oggi". */
function addAgendaStudy(allTasks) {
  const rows = [];
  state.lists.filter(isStudyList).forEach(list => {
    const tasks = allTasks.filter(t => t.listId === list.id);
    const goal = todayGoal(list.study, tasks);
    // Obiettivo raggiunto = fatto: si rivede con "Completati e saltati", come i task
    if (!goal || (goal.met && !el.toggleShowCompleted.checked)) return;
    rows.push(buildStudyRow(list, tasks, goal, {
      color: getListColorHex(list),
      tag: parentOf(list)?.name,
      onOpen: () => {
        state.detailReturnView = null;
        openList(list.id);
      },
      onLog: async (task, added) => { await logStudy(list.id, task, added); renderTimeline(); },
    }));
  });
  if (!rows.length) return;

  const today = getPeriod('oggi');
  let section = el.timelineContent.querySelector('.timeline-section[data-period="oggi"]');
  if (!section) {
    el.timelineContent.querySelector(':scope > .empty-state')?.remove();
    section = document.createElement('div');
    section.className = 'timeline-section';
    section.dataset.period = 'oggi';
    section.innerHTML = `
      <div class="timeline-section-header" style="--period-color:${today.color}">
        <span class="timeline-section-dot"></span>
        <span class="timeline-section-label">${today.label}</span>
        <span class="timeline-section-count">0</span>
      </div>
      <div class="timeline-task-list"></div>`;
    el.timelineContent.prepend(section);
  }
  section.querySelector('.timeline-task-list').prepend(...rows);
  const count = section.querySelector('.timeline-section-count');
  count.textContent = +count.textContent + rows.length;
}

function renderDetailStudy(task) {
  const listId = state.activeListId;
  const list = state.lists.find(l => l.id === listId);
  const getTask = () => state.tasks.find(t => t.id === task.id);
  renderStudyDetail(el.detailStudy, list, task, {
    getTask,
    onSave: study => {
      const current = getTask() || task;
      const updates = { study };
      const finished = isStudyFinished(list.study, study);
      const wasFinished = !!current.study && isStudyFinished(list.study, current.study);
      if (finished !== wasFinished) Object.assign(updates, buildCompleteUpdate(current, finished));
      updateTaskInList(listId, task.id, updates, current);
    },
  });
}

function fillStudySettings(list) {
  const s = list.study || {};
  const phases = phasesOf(s);
  el.lsmStudyEnabled.checked = !!s.enabled;
  el.lsmStudyFields.classList.toggle('hidden', !s.enabled);
  el.lsmStudyStart.value = s.startDate || '';
  el.lsmStudyExam.value = s.examDate || '';
  el.lsmStudyLink.value = s.link || '';
  el.lsmStudyNotes.value = s.notes || '';
  el.lsmStudyFields.querySelectorAll('.lsm-day').forEach(b =>
    b.classList.toggle('active', !s.weekdays?.length || s.weekdays.includes(+b.dataset.dow)));
  el.lsmStudyFields.querySelectorAll('.lsm-phase').forEach(c => { c.checked = phases.includes(c.value); });
  el.lsmStudyPaceOn.value = paceOnOf(s);
  updateStudyPreview();
}

function readStudySettings() {
  const fields = el.lsmStudyFields;
  return {
    enabled:   el.lsmStudyEnabled.checked,
    startDate: el.lsmStudyStart.value || null,
    examDate:  el.lsmStudyExam.value || null,
    weekdays:  [...fields.querySelectorAll('.lsm-day.active')].map(b => +b.dataset.dow),
    phases:    [...fields.querySelectorAll('.lsm-phase:checked')].map(c => c.value),
    paceOn:    el.lsmStudyPaceOn.value,
    link:      el.lsmStudyLink.value.trim(),
    notes:     el.lsmStudyNotes.value.trim(),
  };
}

/** Anteprima nelle impostazioni: con queste date, quanto viene al giorno. */
function updateStudyPreview() {
  const study = readStudySettings();
  const phases = phasesOf(study);
  [...el.lsmStudyPaceOn.options].forEach(o => { o.hidden = o.disabled = !phases.includes(o.value); });
  if (!phases.includes(el.lsmStudyPaceOn.value)) el.lsmStudyPaceOn.value = phases[0];
  study.paceOn = el.lsmStudyPaceOn.value;

  let text = '';
  if (study.examDate) {
    const plan = computePlan(study, state.tasks);
    if (plan.status === 'past' || plan.status === 'examDay') text = 'La data d’esame è già arrivata.';
    else {
      const perDay = plan.pools.filter(p => p.remaining)
        .map(p => `${p.perDay} ${STUDY_UNITS[p.unit].short} al giorno`).join(' · ');
      text = `${plan.daysLeft} giorni di studio` + (perDay ? ` → ${perDay}` : '');
    }
  }
  el.lsmStudyPreview.textContent = text;
}


// ============================================================
// DRAG AND DROP — TASKS
// ============================================================
let dragSrcTask = null;

function bindTaskDragDrop() {
  const items = el.taskList.querySelectorAll('.task-item');
  items.forEach(item => {
    item.addEventListener('dragstart', e => { dragSrcTask = item; item.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
    item.addEventListener('dragend', () => { item.classList.remove('dragging'); items.forEach(i => i.classList.remove('drag-over')); dragSrcTask = null; });
    item.addEventListener('dragover', e => { e.preventDefault(); items.forEach(i => i.classList.remove('drag-over')); if (dragSrcTask && dragSrcTask !== item) item.classList.add('drag-over'); });
    item.addEventListener('drop', e => {
      e.preventDefault();
      if (!dragSrcTask || dragSrcTask === item) return;
      item.classList.remove('drag-over');
      const all = [...el.taskList.querySelectorAll('.task-item')];
      if (all.indexOf(dragSrcTask) < all.indexOf(item)) item.after(dragSrcTask);
      else item.before(dragSrcTask);
      persistTaskOrder();
    });
  });
}

async function persistTaskOrder() {
  const items = [...el.taskList.querySelectorAll('.task-item')];
  const batch = db.batch();
  items.forEach((item, idx) => { batch.update(tasksRef(state.activeListId).doc(item.dataset.id), { order: idx }); });
  await batch.commit();
}


// ============================================================
// DRAG AND DROP — SIDEBAR
// ============================================================
let dragSrcList = null;

function bindSidebarDragDrop() {
  const items = el.listsNav.querySelectorAll('.nav-item');
  items.forEach(item => {
    item.addEventListener('dragstart', e => { dragSrcList = item; e.dataTransfer.effectAllowed = 'move'; setTimeout(() => item.style.opacity = '0.5', 0); });
    item.addEventListener('dragend', () => { item.style.opacity = ''; items.forEach(i => i.style.borderTop = ''); dragSrcList = null; });
    item.addEventListener('dragover', e => { e.preventDefault(); items.forEach(i => i.style.borderTop = ''); if (dragSrcList && dragSrcList !== item && dragSrcList.dataset.parent === item.dataset.parent) item.style.borderTop = '2px solid var(--yellow)'; });
    item.addEventListener('drop', e => {
      e.preventDefault();
      items.forEach(i => i.style.borderTop = '');
      if (!dragSrcList || dragSrcList === item || dragSrcList.dataset.parent !== item.dataset.parent) return;
      const all = [...el.listsNav.querySelectorAll('.nav-item')];
      if (all.indexOf(dragSrcList) < all.indexOf(item)) item.after(dragSrcList);
      else item.before(dragSrcList);
      persistListOrder();
    });
  });
}

async function persistListOrder() {
  const items = [...el.listsNav.querySelectorAll('.nav-item')];
  const batch = db.batch();
  items.forEach((item, idx) => { batch.update(listsRef().doc(item.dataset.id), { order: idx }); });
  await batch.commit();
}


// ============================================================
// BIND GLOBAL EVENTS
// ============================================================

function bindEvents() {

  if (el.btnSidebarNewTask) el.btnSidebarNewTask.addEventListener('click', handleSidebarNewTask);
  el.btnNewListHome.addEventListener('click', showModal);
  el.btnHome.addEventListener('click', showHomepage);
  el.btnTimeline.addEventListener('click', () => showTimeline());
  if (el.btnCalendar) el.btnCalendar.addEventListener('click', showCalendar);
    // ── Cerchio giallo mobile: apre/chiude l'indice come dropdown ──
  if (el.btnMobileMenu) {
    el.btnMobileMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      document.body.classList.toggle('mobile-menu-open');
    });
  }
  // Chiude il dropdown quando si sceglie una voce di navigazione
  if (el.btnSidebarNewTask) {
    el.btnSidebarNewTask.addEventListener('click', () => document.body.classList.remove('mobile-menu-open'));
  }
  const sidebarFooterEl = document.getElementById('sidebar-footer');
  if (sidebarFooterEl) {
    sidebarFooterEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (btn && btn.id !== 'btn-account') {
        document.body.classList.remove('mobile-menu-open');
      }
    });
  }
  // Chiude il dropdown cliccando fuori dalla sidebar
  document.addEventListener('click', (e) => {
    if (document.body.classList.contains('mobile-menu-open') &&
        el.sidebar && !el.sidebar.contains(e.target) &&
        el.btnMobileMenu && !el.btnMobileMenu.contains(e.target)) {
      document.body.classList.remove('mobile-menu-open');
    }
  });

  // Calendar navigation
  if (el.calBtnPrev) el.calBtnPrev.addEventListener('click', () => {
    calState.month--; if (calState.month < 0) { calState.month = 11; calState.year--; }
    calState.selectedIso = null;
    calState.completions = [];
    renderCalendar();
    refreshCalendarCompletions().then(renderCalendar);
  });
  if (el.calBtnNext) el.calBtnNext.addEventListener('click', () => {
    calState.month++; if (calState.month > 11) { calState.month = 0; calState.year++; }
    calState.selectedIso = null;
    calState.completions = [];
    renderCalendar();
    refreshCalendarCompletions().then(renderCalendar);
  });
  if (el.calBtnToday) el.calBtnToday.addEventListener('click', () => {
    const now = new Date();
    calState.year = now.getFullYear(); calState.month = now.getMonth();
    calState.selectedIso = toIso(now.getFullYear(), now.getMonth() + 1, now.getDate()); // "Oggi" seleziona anche il giorno
    calState.completions = [];
    renderCalendar();
    refreshCalendarCompletions().then(renderCalendar);
  });

  // Task search bar (sidebar) — apre la modale di ricerca completa al focus
  if (el.sidebarTaskSearch) {
    initQuickSearch();
  }
  if (el.btnSearchClose) el.btnSearchClose.addEventListener('click', closeSearch);
  if (el.searchBackdrop) el.searchBackdrop.addEventListener('click', e => {
    if (e.target === el.searchBackdrop) closeSearch();
  });
  if (el.searchInput) el.searchInput.addEventListener('input', () => renderSearchResults(el.searchInput.value));

  el.btnModalCancel.addEventListener('click', hideModal);
  el.btnModalCreate.addEventListener('click', handleCreateList);
  el.modalListName.addEventListener('keydown', e => { if (e.key === 'Enter') handleCreateList(); });
  el.modalBackdrop.addEventListener('click', e => { if (e.target === el.modalBackdrop) hideModal(); });

  if (el.detailTitle) {
    el.detailTitle.addEventListener('blur', () => {
      if (!state.activeTaskId) return;
      const name = el.detailTitle.value.trim();
      if (!name) return;
      updateTask(state.activeTaskId, { name });
    });
    el.detailTitle.addEventListener('keydown', e => { if (e.key === 'Enter') el.detailTitle.blur(); });
  }

  el.listTitleInput.addEventListener('blur', () => {
    const name = el.listTitleInput.value.trim();
    if (name && state.activeListId) updateList(state.activeListId, { name });
  });
  el.listTitleInput.addEventListener('keydown', e => { if (e.key === 'Enter') el.listTitleInput.blur(); });

  el.listSortSelect.addEventListener('change', () => {
    renderTaskList();
  });

  el.btnStar.addEventListener('click', async () => {
    if (!state.activeListId) return;
    const list = state.lists.find(l => l.id === state.activeListId);
    const newStarred = !list.starred;
    const batch = db.batch();
    if (newStarred) state.lists.forEach(l => { if (l.starred) batch.update(listsRef().doc(l.id), { starred: false }); });
    batch.update(listsRef().doc(state.activeListId), { starred: newStarred });
    await batch.commit();
    updateStarButton(newStarred);
  });

  el.btnDeleteList.addEventListener('click', async () => {
    if (!state.activeListId) return;
    const listId = state.activeListId;
    const parent = parentOf(state.lists.find(l => l.id === listId));
    const subs = branch(state.lists.find(l => l.id === listId)).slice(1);
    const question = subs.length
      ? `Eliminare questa lista con tutto quello che contiene (${subs.map(s => s.name).join(', ')})?`
      : 'Eliminare questa lista e tutti i suoi task?';
    if (!confirm(question)) return;
    if (parent) openList(parent.id); else showHomepage();
    for (const sub of subs) await deleteList(sub.id);
    await deleteList(listId);
  });

  function doAddTask() {
    const name     = el.taskInput.value.trim();
    const period   = el.taskPeriodQuick?.value  || null;
    const deadline = el.taskDeadlineQuick?.value || null;
    if (!name) return;
    if (isExamBox(state.lists.find(l => l.id === state.activeListId))) {
      if (!addExam(name)) return;
      el.taskInput.value = '';
      el.taskInput.focus();
      return;
    }
    if (isTracker(state.lists.find(l => l.id === state.activeListId))) {
      addTrackerItem(name);
      el.taskInput.value = '';
      el.taskInput.focus();
      return;
    }
    addTask(name, period, deadline, quickRecurrence);
    el.taskInput.value = '';
    if (el.taskDeadlineQuick) el.taskDeadlineQuick.value = '';
    if (el.taskPeriodQuick)   el.taskPeriodQuick.value   = '';
    // Reset recurrence after add
    quickRecurrence = null;
    updateQuickRecurrenceBtn();
    el.taskInput.focus();
  }

  el.btnAddTask.addEventListener('click', doAddTask);
  el.taskInput.addEventListener('keydown', e => { if (e.key === 'Enter') doAddTask(); });

  // ── Quick-recurrence popover ─────────────────────────────────
  const qrpEl      = document.getElementById('quick-recurrence-popover');
  const btnQrp     = document.getElementById('btn-quick-recurrence');
  const qrpSummary = document.getElementById('qrp-summary');

  // Build day-picker buttons for daily inside the quick-add popover
  const qrpDailyWrap = document.getElementById('qrp-days-daily');
  if (qrpDailyWrap) {
    [[1,'Lun'],[2,'Mar'],[3,'Mer'],[4,'Gio'],[5,'Ven'],[6,'Sab'],[0,'Dom']].forEach(([day, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'recurrence-day-btn active'; // start all active
      btn.dataset.day = day; btn.textContent = label;
      btn.addEventListener('click', e => {
        e.stopPropagation();
        btn.classList.toggle('active');
        buildQuickRecurrence();
      });
      qrpDailyWrap.appendChild(btn);
    });
  }

  function buildQuickRecurrence() {
    const activeBtn = qrpEl.querySelector('.qrp-type-btn.active');
    const type = activeBtn ? activeBtn.dataset.type : '';
    if (!type) { quickRecurrence = null; }
    else {
      const rec = { type };
      if (type === 'daily') {
        const active = [...document.querySelectorAll('#qrp-days-daily .recurrence-day-btn.active')]
          .map(b => parseInt(b.dataset.day, 10));
        rec.days = active.length === 7 ? [] : active; // empty = all days
      }
      if (type === 'yearly') {
        const d = parseInt(document.getElementById('qrp-yearly-day')?.value, 10);
        const m = parseInt(document.getElementById('qrp-yearly-month')?.value, 10);
        rec.yearDay   = (!isNaN(d) && d >= 1 && d <= 31) ? d : null;
        rec.yearMonth = (!isNaN(m)) ? m : null;
      }
      if (type === 'custom') {
        const subType = document.getElementById('qrp-custom-subtype')?.value || 'monthDay';
        rec.subType = subType;
        if (subType === 'monthDay') {
          const v = parseInt(document.getElementById('qrp-custom-monthday-n')?.value, 10);
          rec.monthDay = (!isNaN(v) && v >= 1 && v <= 31) ? v : null;
        }
        if (subType === 'nthWeekOfMonth') {
          const v = parseInt(document.getElementById('qrp-custom-nthweek-n')?.value, 10);
          rec.nthWeek = !isNaN(v) ? v : 1;
        }
        if (subType === 'nthWeekday') {
          const n   = parseInt(document.getElementById('qrp-custom-nthweekday-n')?.value, 10);
          const day = parseInt(document.getElementById('qrp-custom-nthweekday-day')?.value, 10);
          const scope = document.getElementById('qrp-custom-nthweekday-scope')?.value || 'month';
          rec.nthN     = !isNaN(n)   ? n   : 1;
          rec.nthDay   = !isNaN(day) ? day : 0;
          rec.nthScope = scope;
        }
      }
      quickRecurrence = rec;
    }
    updateQuickRecurrenceBtn();
    if (qrpSummary) qrpSummary.textContent = quickRecurrence ? getRecurrenceLabel(quickRecurrence) : '';
  }

  function updateQuickRecurrenceBtn() {
    if (!btnQrp) return;
    const isSet = !!(quickRecurrence && quickRecurrence.type);
    btnQrp.classList.toggle('active', isSet);
    btnQrp.title = isSet ? ('Ricorrenza: ' + getRecurrenceLabel(quickRecurrence)) : 'Imposta ricorrenza';
  }

  function showQrpSub(type) {
    ['daily', 'yearly', 'custom'].forEach(t => {
      const el = document.getElementById('qrp-sub-' + t);
      if (el) el.classList.toggle('hidden', t !== type);
    });
  }

  function showQrpCustomSub(subType) {
    const map = { monthDay: 'qrp-custom-monthday', nthWeekOfMonth: 'qrp-custom-nthweek', nthWeekday: 'qrp-custom-nthweekday' };
    Object.values(map).forEach(id => { const el = document.getElementById(id); if (el) el.classList.add('hidden'); });
    const target = map[subType];
    if (target) { const el = document.getElementById(target); if (el) el.classList.remove('hidden'); }
  }

  if (btnQrp && qrpEl) {
    btnQrp.addEventListener('click', e => {
      e.stopPropagation();
      qrpEl.classList.toggle('hidden');
    });
    // Type buttons
    qrpEl.querySelectorAll('.qrp-type-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        qrpEl.querySelectorAll('.qrp-type-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        showQrpSub(btn.dataset.type);
        if (btn.dataset.type === 'custom') {
          const subTypeEl = document.getElementById('qrp-custom-subtype');
          showQrpCustomSub(subTypeEl ? subTypeEl.value : 'monthDay');
        }
        buildQuickRecurrence();
      });
    });
    // Custom sub-type select
    const qrpCustomSubtype = document.getElementById('qrp-custom-subtype');
    if (qrpCustomSubtype) {
      qrpCustomSubtype.addEventListener('change', e => {
        e.stopPropagation();
        showQrpCustomSub(qrpCustomSubtype.value);
        buildQuickRecurrence();
      });
    }
    // Yearly inputs
    ['qrp-yearly-day','qrp-yearly-month'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) inp.addEventListener('change', e => { e.stopPropagation(); buildQuickRecurrence(); });
    });
    // Custom inputs
    ['qrp-custom-monthday-n','qrp-custom-nthweek-n','qrp-custom-nthweekday-n',
     'qrp-custom-nthweekday-day','qrp-custom-nthweekday-scope'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) inp.addEventListener('change', e => { e.stopPropagation(); buildQuickRecurrence(); });
    });
    const qrpMonthlyN = document.getElementById('qrp-custom-monthday-n');
    if (qrpMonthlyN) qrpMonthlyN.addEventListener('input', e => { e.stopPropagation(); buildQuickRecurrence(); });
    // Close on outside click
    document.addEventListener('click', e => {
      if (!qrpEl.classList.contains('hidden') && !qrpEl.contains(e.target) && e.target !== btnQrp) {
        qrpEl.classList.add('hidden');
      }
    });
  }

  if (el.btnClearDeadlineQuick) {
    el.btnClearDeadlineQuick.addEventListener('click', () => {
      if (el.taskDeadlineQuick) el.taskDeadlineQuick.value = '';
      el.taskInput.focus();
    });
  }

  el.btnCloseDetail.addEventListener('click', closeDetailPanel);
  el.overlay.addEventListener('click', closeDetailPanel);
  if (el.btnSaveDetail) el.btnSaveDetail.addEventListener('click', closeDetailPanel);

  el.detailNotes.addEventListener('input', () => { if (state.activeTaskId) saveNotesDebounced(state.activeTaskId, el.detailNotes.value); });

  el.btnComplete.addEventListener('click', () => {
    if (!state.activeTaskId) return;
    const task = state.tasks.find(t => t.id === state.activeTaskId);
    if (!task) return;
    const newCompleted = !isDailyTaskEffectivelyCompleted(task);
    updateTask(state.activeTaskId, buildCompleteUpdate(task, newCompleted));
    el.btnComplete.textContent = newCompleted ? 'Segna incompleto' : 'Segna completo';
    setTimeout(() => updateSkipButton(state.tasks.find(t => t.id === state.activeTaskId) || task), 300);
  });

  if (el.btnMiss) el.btnMiss.addEventListener('click', async () => {
    if (!state.activeTaskId) return;
    const task = state.tasks.find(t => t.id === state.activeTaskId);
    if (!task) return;
    await setTaskMissed(state.activeListId, task, !task.missed);
    updateSkipButton(task);
    if (task.missed) closeDetailPanel();
  });

  if (el.btnSkip) el.btnSkip.addEventListener('click', async () => {
    if (!state.activeTaskId) return;
    const task = state.tasks.find(t => t.id === state.activeTaskId);
    if (!task) return;
    await setTaskSkipped(state.activeListId, task, todayIsoNow(), !isSkippedNow(task));
    updateSkipButton(task);
    if (!el.detailHabitSection.classList.contains('hidden')) {
      await refreshHabitEntries(task.id); renderHabitStats(task); renderHabitCalGrid();
    }
  });

  el.btnDeleteTask.addEventListener('click', async () => {
    if (!state.activeTaskId) return;
    if (!confirm('Eliminare questo task?')) return;
    const taskId = state.activeTaskId;
    closeDetailPanel();
    await deleteTask(taskId);
  });

  el.detailDeadline.addEventListener('change', () => {
    if (!state.activeTaskId) return;
    const val = el.detailDeadline.value;
    updateDeadlineStatus(val);
    updateTask(state.activeTaskId, { deadline: val || null, overdue: false });
  });

  el.btnClearDeadline.addEventListener('click', () => {
    if (!state.activeTaskId) return;
    el.detailDeadline.value = '';
    updateDeadlineStatus('');
    updateTask(state.activeTaskId, { deadline: null, overdue: false });
  });

  if (el.detailList) {
    el.detailList.addEventListener('change', async () => {
      if (!state.activeTaskId) return;
      try {
        await moveTaskToList(state.activeTaskId, el.detailList.value);
      } catch (e) {
        console.warn('moveTaskToList failed', e);
        showToast('Impossibile spostare il task');
        el.detailList.value = state.activeListId;
      }
    });
  }

  el.detailPeriod.addEventListener('change', () => {
    if (!state.activeTaskId) return;
    const key   = el.detailPeriod.value || null;
    const p     = key ? getPeriod(key) : null;
    const until = p ? p.getEnd() : null;
    el.detailOverdueBar.classList.add('hidden');
    updateTask(state.activeTaskId, { plannedPeriod: key, plannedPeriodUntil: until, overdue: false });
  });

  // ── Detail panel: recurrence type select ────────────────────
  const recTypeEl = document.getElementById('detail-recurrence-type');
  if (recTypeEl) {
    recTypeEl.addEventListener('change', () => {
      const type = recTypeEl.value;

      // "Frequente" non è una vera ricorrenza: salva solo il nome del task
      // tra i task frequenti (richiamabili da 🔁 nell'Agenda) e riporta il
      // select allo stato reale della ricorrenza del task.
      if (type === 'frequent') {
        const task = state.tasks.find(t => t.id === state.activeTaskId);
        if (task && task.name && task.name.trim()) {
          addFrequentTask(task.name);
          showToast('Aggiunto ai task frequenti 🔁');
        } else {
          showToast('Dai un nome al task prima di salvarlo tra i frequenti');
        }
        if (task) renderRecurrenceUI(task);
        return;
      }

      _showDetailRecurrenceSub(type);
      if (type === 'daily') {
        // Default: all days selected = every day
        document.querySelectorAll('#detail-recurrence-days .recurrence-day-btn').forEach(b => b.classList.add('active'));
      } else {
        document.querySelectorAll('#detail-recurrence-days .recurrence-day-btn').forEach(b => b.classList.remove('active'));
      }
      saveRecurrence();

      // Mostra/nasconde subito la sezione Abitudine, senza aspettare la
      // riapertura della scheda (copia locale della ricorrenza appena letta).
      const task = state.tasks.find(t => t.id === state.activeTaskId);
      if (task) {
        task.recurrence = type ? _readDetailRecurrence() : null;
        openHabitSection(task);
      }
    });
  }

  // Habit tracker — navigazione mese nel mini-calendario della scheda task
  document.querySelectorAll('.habit-mode-btn').forEach(b => b.addEventListener('click', () => {
    habitPanelState.mode = b.dataset.mode;
    syncHabitModeButtons();
    renderHabitCalGrid();
  }));
  if (el.habitCalPrev) {
    el.habitCalPrev.addEventListener('click', () => {
      habitPanelState.month--;
      if (habitPanelState.month < 0) { habitPanelState.month = 11; habitPanelState.year--; }
      renderHabitCalGrid();
    });
  }
  if (el.habitCalNext) {
    el.habitCalNext.addEventListener('click', () => {
      habitPanelState.month++;
      if (habitPanelState.month > 11) { habitPanelState.month = 0; habitPanelState.year++; }
      renderHabitCalGrid();
    });
  }

  // Day buttons in detail panel — only used for 'daily'; toggle individual days
  document.querySelectorAll('#detail-recurrence-days .recurrence-day-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      btn.classList.toggle('active');
      saveRecurrence();
    });
  });

  // Custom sub-type select in detail panel
  const detailCustomSubtype = document.getElementById('detail-custom-subtype');
  if (detailCustomSubtype) {
    detailCustomSubtype.addEventListener('change', () => {
      _showDetailCustomSub(detailCustomSubtype.value);
      saveRecurrence();
    });
  }

  // Custom sub-inputs in detail panel
  ['detail-custom-monthday','detail-custom-nthweek-n',
   'detail-custom-nthweekday-n','detail-custom-nthweekday-day',
   'detail-custom-nthweekday-scope'].forEach(id => {
    const inp = document.getElementById(id);
    if (inp) inp.addEventListener('change', saveRecurrence);
  });
  const detailMonthDayInp = document.getElementById('detail-custom-monthday');
  if (detailMonthDayInp) detailMonthDayInp.addEventListener('input', saveRecurrence);

  // Scope change: show/hide the month picker for nthWeekday
  const detailNthScope = document.getElementById('detail-custom-nthweekday-scope');
  if (detailNthScope) {
    detailNthScope.addEventListener('change', () => {
      const monthWrap = document.getElementById('detail-custom-nthweekday-month-wrap');
      if (monthWrap) monthWrap.classList.toggle('hidden', detailNthScope.value !== 'year');
      saveRecurrence();
    });
  }
  const detailNthMonth = document.getElementById('detail-custom-nthweekday-month');
  if (detailNthMonth) detailNthMonth.addEventListener('change', saveRecurrence);

  // Yearly inputs in detail panel
  ['detail-recurrence-yearly-day', 'detail-recurrence-yearly-month'].forEach(id => {
    const inp = document.getElementById(id);
    if (inp) inp.addEventListener('change', saveRecurrence);
  });

  // Timeline: re-render when "show completed" toggle changes
  el.toggleShowCompleted.addEventListener('change', () => renderTimeline());

  // ── Timeline quick-add (urgent task) ────────────────────────
  if (el.btnTimelineQuickAdd) {
    el.btnTimelineQuickAdd.addEventListener('click', () => {
      // Populate list select with current lists
      el.tlTaskListSel.innerHTML = '';
      taskLists().forEach(l => {
        const opt = document.createElement('option');
        opt.value = l.id;
        opt.textContent = listPath(l);
        el.tlTaskListSel.appendChild(opt);
      });
      // Populate period select, default to 'oggi'
      populatePeriodSelect();
      el.tlTaskPeriodSel.value = 'oggi';
      el.tlQuickAddBar.classList.remove('hidden');
      el.btnTimelineQuickAdd.classList.add('active');
      setTimeout(() => el.tlTaskInput.focus(), 50);
    });
  }

  function hideTlQuickAdd() {
    el.tlQuickAddBar.classList.add('hidden');
    el.btnTimelineQuickAdd.classList.remove('active');
    el.tlTaskInput.value = '';
  }

  if (el.btnTlCancel) el.btnTlCancel.addEventListener('click', hideTlQuickAdd);

  async function doTlAdd() {
    const name = el.tlTaskInput.value.trim();
    const listId = el.tlTaskListSel.value;
    const periodKey = el.tlTaskPeriodSel.value || 'oggi';
    if (!name || !listId) return;
    const p = getPeriod(periodKey);
    const until = p ? p.getEnd() : null;
    // Fetch current task count for order
    const snap = await tasksRef(listId).get();
    await tasksRef(listId).add({
      name, completed: false, notes: '', order: snap.size,
      deadline: null,
      plannedPeriod: periodKey,
      plannedPeriodUntil: until,
      overdue: false,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      milestones: [],
    });
    hideTlQuickAdd();
    renderTimeline();
  }

  if (el.btnTlAdd) el.btnTlAdd.addEventListener('click', doTlAdd);
  if (el.tlTaskInput) el.tlTaskInput.addEventListener('keydown', e => { if (e.key === 'Enter') doTlAdd(); if (e.key === 'Escape') hideTlQuickAdd(); });

  // ── Timeline "+" — nuovo task, apre subito la scheda completa ──
  if (el.btnTimelineNewTask) {
    el.btnTimelineNewTask.addEventListener('click', () => createTaskWithFullSheet(pickTimelineTargetList()));
  }

  // ── Timeline "🔁" — task frequenti (dropdown) ──────────────────
  if (el.btnTimelineFrequent && el.tlFrequentPopover) {
    el.btnTimelineFrequent.addEventListener('click', e => {
      e.stopPropagation();
      el.tlFrequentPopover.classList.toggle('hidden');
      if (!el.tlFrequentPopover.classList.contains('hidden')) renderFrequentList();
    });
    document.addEventListener('click', e => {
      if (!el.tlFrequentPopover.classList.contains('hidden')
          && !el.tlFrequentPopover.contains(e.target)
          && e.target !== el.btnTimelineFrequent) {
        el.tlFrequentPopover.classList.add('hidden');
      }
    });
  }

  if (el.btnTlFrequentAdd) {
    el.btnTlFrequentAdd.addEventListener('click', () => {
      addFrequentTask(el.tlFrequentInput.value);
      el.tlFrequentInput.value = '';
    });
  }
  if (el.tlFrequentInput) {
    el.tlFrequentInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { addFrequentTask(el.tlFrequentInput.value); el.tlFrequentInput.value = ''; }
    });
  }

  // ── Milestones ───────────────────────────────────────────────
  if (el.btnAddMilestone) {
    el.btnAddMilestone.addEventListener('click', () => {
      if (!state.activeTaskId) return;
      const task = state.tasks.find(t => t.id === state.activeTaskId);
      if (!task) return;
      const name = el.addMilestoneInput.value.trim();
      if (!name) return;
      addMilestone(task, name);
      el.addMilestoneInput.value = '';
    });
  }
  if (el.addMilestoneInput) {
    el.addMilestoneInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') el.btnAddMilestone.click();
    });
  }

  // Apply list default milestones to current task
  if (el.btnApplyDefaultMs) {
    el.btnApplyDefaultMs.addEventListener('click', async () => {
      if (!state.activeTaskId) return;
      const task = state.tasks.find(t => t.id === state.activeTaskId);
      const list = state.lists.find(l => l.id === state.activeListId);
      if (!task || !list || !list.defaultMilestones || !list.defaultMilestones.length) return;
      // Merge: add defaults that don't already exist (by name)
      const existing = new Set((task.milestones || []).map(m => m.name.toLowerCase()));
      const toAdd = list.defaultMilestones
        .filter(name => !existing.has(name.toLowerCase()))
        .map(name => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2), name, done: false }));
      const milestones = [...(task.milestones || []), ...toAdd];
      await updateTask(task.id, { milestones });
      task.milestones = milestones;
      renderMilestones(task, getListColorHex(list));
    });
  }

  document.addEventListener('keydown', e => {
    // Ctrl/Cmd+K — open task search from anywhere
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      focusQuickSearch();
      return;
    }
    if (e.key === 'Escape') {
      if (document.getElementById('postpone-backdrop')) closePostponePicker();
      else if (el.searchBackdrop && !el.searchBackdrop.classList.contains('hidden')) closeSearch();
      else if (!el.modalBackdrop.classList.contains('hidden')) hideModal();
      else if (!(document.getElementById('custom-periods-backdrop')?.classList.contains('hidden'))) closeCustomPeriodsModal();
      else if (!el.detailPanel.classList.contains('hidden')) closeDetailPanel();
    }
  });

  if (el.btnLogin)        el.btnLogin.addEventListener('click', loginWithGoogle);
  if (el.btnLogout)       el.btnLogout.addEventListener('click', logoutUser);
  if (el.btnOverlayLogin) el.btnOverlayLogin.addEventListener('click', loginWithGoogle);

  // ── Account chip: il logout vive in un piccolo menu, non sempre in vista ──
  if (el.btnAccount && el.accountMenu) {
    el.btnAccount.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.accountMenu.classList.contains('hidden');
      el.accountMenu.classList.toggle('hidden', !willOpen);
      el.btnAccount.setAttribute('aria-expanded', String(willOpen));
    });
    document.addEventListener('click', (e) => {
      if (!el.accountMenu.classList.contains('hidden') &&
          !el.account.contains(e.target)) closeAccountMenu();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAccountMenu(); });
  }

  // ── Custom periods modal ─────────────────────────────────────
  const btnManagePeriods = document.getElementById('btn-manage-periods');
  if (btnManagePeriods) btnManagePeriods.addEventListener('click', openCustomPeriodsModal);
  const btnPeriodsHome = document.getElementById('btn-periods-home');
  if (btnPeriodsHome) btnPeriodsHome.addEventListener('click', openCustomPeriodsModal);

  const btnCpmClose = document.getElementById('btn-cpm-close');
  if (btnCpmClose) btnCpmClose.addEventListener('click', closeCustomPeriodsModal);

  const cpmBackdrop = document.getElementById('custom-periods-backdrop');
  if (cpmBackdrop) {
    cpmBackdrop.addEventListener('click', e => {
      if (e.target === cpmBackdrop) closeCustomPeriodsModal();
    });
  }

  const btnCpmAdd = document.getElementById('btn-cpm-add');
  if (btnCpmAdd) {
    btnCpmAdd.addEventListener('click', async () => {
      const name = (document.getElementById('cpm-name')?.value || '').trim();
      if (!name) { alert('Inserisci un nome per il periodo.'); return; }

      const typeEl = document.querySelector('input[name="cpm-type"]:checked');
      const type   = typeEl ? typeEl.value : 'once';
      const data   = { name, color: cpmSelectedColor, type };

      if (type === 'weekly') {
        data.startDow = parseInt(document.getElementById('cpm-start-dow')?.value ?? '5', 10);
        data.endDow   = parseInt(document.getElementById('cpm-end-dow')?.value   ?? '0', 10);
      } else {
        const startDate = document.getElementById('cpm-start')?.value || '';
        const endDate   = document.getElementById('cpm-end')?.value   || '';
        if (!endDate) { alert('La data di fine è obbligatoria.'); return; }
        if (startDate && endDate && startDate > endDate) {
          alert('La data di inizio deve essere precedente alla data di fine.');
          return;
        }
        const repeatYearly = !!document.getElementById('cpm-yearly')?.checked;
        if (repeatYearly && !startDate) {
          alert('Per un periodo che si ripete ogni anno servono sia la data di inizio sia quella di fine.');
          return;
        }
        data.startDate    = startDate || null;
        data.endDate      = endDate;
        data.repeatYearly = repeatYearly;
      }

      btnCpmAdd.disabled = true;
      if (cpmEditingKey) {
        await updateCustomPeriod(cpmEditingKey, data);
        cpmEditingKey = null;
      } else {
        await addCustomPeriod(data);
      }
      btnCpmAdd.disabled = false;

      // Reset form
      document.getElementById('cpm-name').value = '';
      if (document.getElementById('cpm-start')) document.getElementById('cpm-start').value = '';
      if (document.getElementById('cpm-end'))   document.getElementById('cpm-end').value   = '';
      if (document.getElementById('cpm-yearly')) document.getElementById('cpm-yearly').checked = false;
      const onceRadio = document.querySelector('input[name="cpm-type"][value="once"]');
      if (onceRadio) { onceRadio.checked = true; toggleCpmTypeSection('once'); }
      cpmSelectedColor = '#6F8FE3';
      renderCpmColorSwatches();
      setCpmFormMode(false);
    });
  }

  // Toggle once/weekly form sections on radio change
  document.querySelectorAll('input[name="cpm-type"]').forEach(radio => {
    radio.addEventListener('change', () => toggleCpmTypeSection(radio.value));
  });

  const btnCpmCancelEdit = document.getElementById('btn-cpm-cancel-edit');
  if (btnCpmCancelEdit) {
    btnCpmCancelEdit.addEventListener('click', () => {
      cpmEditingKey = null;
      document.getElementById('cpm-name').value = '';
      if (document.getElementById('cpm-start')) document.getElementById('cpm-start').value = '';
      if (document.getElementById('cpm-end'))   document.getElementById('cpm-end').value   = '';
      if (document.getElementById('cpm-yearly')) document.getElementById('cpm-yearly').checked = false;
      const onceRadio = document.querySelector('input[name="cpm-type"][value="once"]');
      if (onceRadio) { onceRadio.checked = true; toggleCpmTypeSection('once'); }
      cpmSelectedColor = '#6F8FE3';
      renderCpmColorSwatches();
      setCpmFormMode(false);
    });
  }

  const cpmNameInput = document.getElementById('cpm-name');
  if (cpmNameInput) {
    cpmNameInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') document.getElementById('btn-cpm-add')?.click();
    });
  }

  // ── Sidebar search ───────────────────────────────────────────
  if (el.sidebarSearch) {
    el.sidebarSearch.addEventListener('input', () => { renderSidebar(); renderHomepage(); });
    el.sidebarSearch.addEventListener('keydown', e => {
      if (e.key === 'Escape') { el.sidebarSearch.value = ''; renderSidebar(); renderHomepage(); }
    });
  }
  if (el.homeSearch) {
    el.homeSearch.addEventListener('input', () => { renderSidebar(); renderHomepage(); });
    el.homeSearch.addEventListener('keydown', e => {
      if (e.key === 'Escape') { el.homeSearch.value = ''; renderSidebar(); renderHomepage(); }
    });
  }

  // ── Sottoliste ───────────────────────────────────────────────
  el.btnAddSublist.addEventListener('click', () => showModal(state.activeListId));
  el.listBreadcrumb.addEventListener('click', () => {
    const parent = parentOf(state.lists.find(l => l.id === state.activeListId));
    if (parent) openList(parent.id);
  });
  el.lsmKind.addEventListener('change', () => {
    const special = !!el.lsmKind.value;
    el.lsmStudyBox.classList.toggle('hidden', special);
    el.lsmStudyFields.classList.toggle('hidden', special || !el.lsmStudyEnabled.checked);
    el.lsmMsBox.classList.toggle('hidden', special);
  });

  // ── Tracker ──────────────────────────────────────────────────
  el.trackerQuickMode.addEventListener('change', () => {
    fillLevelFields(el.trackerLevels, +el.trackerQuickMode.value);
    el.trackerLevels.querySelector('input')?.focus();
  });
  el.trackerLevels.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.type !== 'color') el.btnAddTask.click(); });

  // ── Studio ───────────────────────────────────────────────────
  el.lsmStudyEnabled.addEventListener('change', () => {
    el.lsmStudyFields.classList.toggle('hidden', !el.lsmStudyEnabled.checked);
    // Di solito si comincia oggi: la data si può spostare più in là
    if (el.lsmStudyEnabled.checked && !el.lsmStudyStart.value) el.lsmStudyStart.value = todayKey();
    updateStudyPreview();
  });
  el.lsmStudyFields.addEventListener('change', updateStudyPreview);
  el.lsmStudyFields.querySelectorAll('.lsm-day').forEach(b => b.addEventListener('click', () => {
    b.classList.toggle('active');
    updateStudyPreview();
  }));

  // ── List settings ────────────────────────────────────────────
  if (el.btnListSettings) {
    el.btnListSettings.addEventListener('click', openListSettings);
  }
  if (el.btnLsmClose)  el.btnLsmClose.addEventListener('click', closeListSettings);
  if (el.btnLsmCancel) el.btnLsmCancel.addEventListener('click', closeListSettings);
  if (el.btnLsmSave)   el.btnLsmSave.addEventListener('click', saveListSettings);
  if (el.listSettingsBackdrop) {
    el.listSettingsBackdrop.addEventListener('click', e => {
      if (e.target === el.listSettingsBackdrop) closeListSettings();
    });
  }
  if (el.btnLsmAddMs) {
    el.btnLsmAddMs.addEventListener('click', () => {
      const v = el.lsmMsInput.value.trim();
      if (!v) return;
      lsmTempMilestones.push(v);
      renderLsmMilestones();
      el.lsmMsInput.value = '';
      el.lsmMsInput.focus();
    });
  }
  if (el.lsmMsInput) {
    el.lsmMsInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') el.btnLsmAddMs.click();
    });
  }
}


// ============================================================
// CALENDAR ENGINE
// ============================================================

const IT_MONTHS = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno',
                   'Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'];
const IT_DAYS_SHORT = ['Lun','Mar','Mer','Gio','Ven','Sab','Dom'];

/** Fetch all tasks from all lists and cache in calState.allTasks */
async function refreshCalendarTasks() {
  try {
    calState.allTasks = await fetchAllTasks();
  } catch (e) {
    calState.allTasks = [];
  }
}

/** Fetch completion-log entries for the currently displayed month (habit tracker) */
async function refreshCalendarCompletions() {
  try {
    const { year, month } = calState;
    const start   = toIso(year, month + 1, 1);
    const lastDay = new Date(year, month + 1, 0).getDate();
    const end     = toIso(year, month + 1, lastDay);
    const snap = await completionsRef()
      .where('date', '>=', start)
      .where('date', '<=', end)
      .get();
    calState.completions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (e) {
    calState.completions = [];
  }
}

/** Both fetches in parallel — the pair used everywhere the calendar refreshes */
async function refreshCalendarAll() {
  await Promise.all([refreshCalendarTasks(), refreshCalendarCompletions()]);
}

/** Completion-log entries for a given ISO day, from the cached month */
function completionsForIso(iso) {
  return calState.completions.filter(c => c.date === iso);
}

/**
 * Main calendar renderer.
 * Builds the month grid, marks deadline dots and period-coverage bands.
 */
function renderCalendar() {
  if (el.calendarView.classList.contains('hidden')) return;

  const { year, month } = calState;
  const today = new Date();
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());

  // Update header label
  el.calMonthLabel.textContent = `${IT_MONTHS[month]} ${year}`;

  // Compute period ranges for all tasks once (relative to today)
  const taskRanges = calState.allTasks
    .filter(t => !t.completed && !t.missed && t.plannedPeriod)
    .map(t => {
      const range = getTaskPeriodRange(t);
      return range ? { task: t, start: range[0], end: range[1] } : null;
    })
    .filter(Boolean);

  // Deadline tasks: map iso date → tasks[]
  const deadlineMap = {};
  calState.allTasks.filter(t => !t.completed && !t.missed && t.deadline).forEach(t => {
    if (!deadlineMap[t.deadline]) deadlineMap[t.deadline] = [];
    deadlineMap[t.deadline].push(t);
  });

  // Build day cells
  // Day 1 of this month lands on which ISO day-of-week? (Mon=0 … Sun=6)
  const firstDay = new Date(year, month, 1);
  const firstDow = firstDay.getDay(); // 0=Sun
  const offset   = firstDow === 0 ? 6 : firstDow - 1; // cells to skip before day 1
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  el.calendarGrid.innerHTML = '';

  // Day-of-week headers
  IT_DAYS_SHORT.forEach((d, i) => {
    const h = document.createElement('div');
    h.className = 'cal-dow-header' + (i >= 5 ? ' weekend' : '');
    h.textContent = d;
    el.calendarGrid.appendChild(h);
  });

  // Blank cells before the 1st
  for (let i = 0; i < offset; i++) {
    const blank = document.createElement('div');
    blank.className = 'cal-day cal-day--blank';
    el.calendarGrid.appendChild(blank);
  }

  // Day cells
  for (let day = 1; day <= daysInMonth; day++) {
    const iso  = toIso(year, month + 1, day);
    const dow  = (offset + day - 1) % 7; // 0=Mon … 6=Sun
    const isToday    = iso === todayIso;
    const isSelected = iso === calState.selectedIso;
    const isPast     = iso < todayIso;
    const isWeekend  = dow >= 5;

    // Collect period tasks covering this day
    const periodTasks = taskRanges.filter(r => dayInRange(iso, r.start, r.end)).map(r => r.task);
    // Collect deadline tasks
    const dlTasks = deadlineMap[iso] || [];

    const cell = document.createElement('div');
    cell.className = [
      'cal-day',
      isToday    ? 'cal-day--today'    : '',
      isSelected ? 'cal-day--selected' : '',
      isPast     ? 'cal-day--past'     : '',
      isWeekend  ? 'cal-day--weekend'  : '',
    ].filter(Boolean).join(' ');
    cell.dataset.iso = iso;

    // Period color bands (top strip) — show up to 4 distinct period colors
    const seenPeriods = new Set();
    const bands = periodTasks
      .filter(t => { if (seenPeriods.has(t.plannedPeriod)) return false; seenPeriods.add(t.plannedPeriod); return true; })
      .slice(0, 4);

    const bandsHtml = bands.length > 0
      ? `<div class="cal-day-bands">${bands.map(t => {
          const p = getPeriod(t.plannedPeriod);
          return `<span class="cal-day-band" style="background:${p.color}"></span>`;
        }).join('')}</div>`
      : '';

    // Dot indicators
    const allDots = [
      ...dlTasks.map(t => ({ color: getPeriod(t.plannedPeriod)?.color || '#C03D55', type: 'deadline', title: t.name })),
      ...periodTasks.slice(0, 3).map(t => ({ color: getPeriod(t.plannedPeriod)?.color || '#3548C0', type: 'period', title: t.name })),
    ];
    const MAX_DOTS = 5;
    const shown    = allDots.slice(0, MAX_DOTS);
    const overflow = allDots.length - shown.length;

    const dotsHtml = shown.length > 0
      ? `<div class="cal-day-dots">
          ${shown.map(d =>
            `<span class="cal-dot cal-dot--${d.type}" style="background:${d.color}" title="${escapeHtml(d.title)}"></span>`
          ).join('')}
          ${overflow > 0 ? `<span class="cal-dot-overflow">+${overflow}</span>` : ''}
        </div>`
      : '';

    // ── Habit tracker: how many activities were completed this day ──
    const habitCount = completionsForIso(iso).length;
    const habitHtml = habitCount > 0
      ? `<span class="cal-habit-badge" title="${habitCount} attività completat${habitCount === 1 ? 'a' : 'e'}">✓${habitCount > 1 ? ` ${habitCount}` : ''}</span>`
      : '';

    cell.innerHTML = `
      ${bandsHtml}
      <span class="cal-day-num">${day}</span>
      ${dotsHtml}
      ${habitHtml}
    `;

    // Soft green wash scaling with how many things got done — skipped on
    // today/selected so it never fights their own background treatment.
    if (habitCount > 0 && !isToday && !isSelected) {
      const alpha = Math.min(0.08 + habitCount * 0.09, 0.42);
      cell.style.background = `linear-gradient(160deg, rgba(92,148,110,${alpha}) 0%, rgba(92,148,110,${(alpha * 0.35).toFixed(2)}) 100%)`;
    }

    cell.addEventListener('click', () => selectCalendarDay(iso, periodTasks, dlTasks));
    el.calendarGrid.appendChild(cell);
  }

  // Update day panel if a day is selected
  if (calState.selectedIso) {
    const selPeriod = taskRanges.filter(r => dayInRange(calState.selectedIso, r.start, r.end)).map(r => r.task);
    const selDeadline = deadlineMap[calState.selectedIso] || [];
    renderCalDayPanel(calState.selectedIso, selPeriod, selDeadline);
  } else {
    el.calDayPanel.classList.add('cal-day-panel--empty');
    el.calDayPanelTitle.textContent = 'Seleziona un giorno';
    el.calDayPanelContent.innerHTML =
      '<p class="cal-panel-hint">Clicca su un giorno per vedere i task programmati.</p>';
  }
}

/** Handle a day cell click: highlight and show its tasks */
function selectCalendarDay(iso, periodTasks, dlTasks) {
  calState.selectedIso = iso;
  // Re-highlight selected in the grid
  el.calendarGrid.querySelectorAll('.cal-day').forEach(c => {
    c.classList.toggle('cal-day--selected', c.dataset.iso === iso);
  });
  renderCalDayPanel(iso, periodTasks, dlTasks);
}

/** Render the right-hand day detail panel */
function renderCalDayPanel(iso, periodTasks, dlTasks) {
  el.calDayPanel.classList.remove('cal-day-panel--empty');

  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const dayNames = ['Domenica','Lunedì','Martedì','Mercoledì','Giovedì','Venerdì','Sabato'];
  const today = new Date(); today.setHours(0,0,0,0);
  const todayIso = toIso(today.getFullYear(), today.getMonth() + 1, today.getDate());
  const isPast = iso < todayIso;
  const diff = Math.round((date - today) / 86400000);
  const sub = diff === 0 ? 'Oggi' : diff === 1 ? 'Domani' : diff === -1 ? 'Ieri' : diff < 0 ? `${-diff} giorni fa` : `Fra ${diff} giorni`;

  el.calDayPanelTitle.innerHTML =
    `<span class="cal-panel-dow">${dayNames[date.getDay()]}</span>
     <span class="cal-panel-date">${d} ${IT_MONTHS[m-1]}</span>
     <span class="cal-panel-rel">${sub}</span>`;

  el.calDayPanelContent.innerHTML = '';
  const listNames = {};
  state.lists.forEach(l => { listNames[l.id] = listPath(l); });

  // Habit-tracker section — what got completed this day (works for past days too,
  // since it reads from the permanent completion log rather than live task state).
  // I task ricorrenti non compaiono qui: hanno la loro sezione modificabile sotto.
  const allHabitEntries = completionsForIso(iso);
  const recurringTaskIds = new Set(calState.allTasks.filter(isRecurringTask).map(t => t.id));
  const habitEntries = allHabitEntries.filter(e => !recurringTaskIds.has(e.taskId));
  if (habitEntries.length > 0) {
    const sec = buildHabitPanelSection(habitEntries, listNames);
    el.calDayPanelContent.appendChild(sec);
  }

  // Sezione "Abitudini" — spunta modificabile per i task ricorrenti, per
  // oggi o per un qualsiasi giorno passato (mai per il futuro).
  let hasHabitToggle = false;
  {
    const sec = buildHabitToggleSection(iso, listNames);
    if (sec) { el.calDayPanelContent.appendChild(sec); hasHabitToggle = true; }
  }

  // Task segnati "non fatti / scaduti" in questo giorno (restano finché non vengono eliminati)
  const missedHere = calState.allTasks.filter(t => t.missed && t.missedDate === iso);
  if (missedHere.length > 0) {
    el.calDayPanelContent.appendChild(buildCalPanelSection('⌛ Non fatti (scaduti)', missedHere, listNames, false));
  }

  // Scheduling info ("Scadenze" / "In programma") only makes sense for
  // today and the future — a past day is done, so just show what happened.
  let periodOnly = [];
  if (!isPast) {
    if (dlTasks.length > 0) {
      const sec = buildCalPanelSection('⏰ Scadenze', sortTasksBySchedule(dlTasks), listNames, true);
      el.calDayPanelContent.appendChild(sec);
    }
    // Stesso ordine di priorità dell'Agenda: periodo più vicino per primo, poi in ritardo, scadenza, nome
    periodOnly = sortTasksBySchedule(periodTasks.filter(t => !dlTasks.find(d => d.id === t.id)));
    if (periodOnly.length > 0) {
      const sec = buildCalPanelSection('📅 In programma', periodOnly, listNames, false);
      el.calDayPanelContent.appendChild(sec);
    }
  }

  const nothingToShow = habitEntries.length === 0 && !hasHabitToggle && missedHere.length === 0
    && (isPast || (dlTasks.length === 0 && periodOnly.length === 0));
  if (nothingToShow) {
    el.calDayPanelContent.innerHTML = isPast
      ? '<p class="cal-panel-hint">Nessuna attività completata questo giorno.</p>'
      : '<p class="cal-panel-hint">Nessuna attività per questo giorno.</p>';
  }
}

/** Build the "🔁 Abitudini" section — spunta modificabile per i task
 *  ricorrenti in questo giorno (oggi o passato). Toccando una riga si
 *  aggiunge/rimuove il completamento per quel giorno specifico. */
function buildHabitToggleSection(iso, listNames) {
  const recurringTasks = calState.allTasks.filter(isRecurringTask);
  if (recurringTasks.length === 0) return null;

  const wrap = document.createElement('div');
  wrap.className = 'cal-panel-section';
  wrap.innerHTML = `<div class="cal-panel-section-title">🔁 Abitudini</div>`;

  const doneIds = new Set(completionsForIso(iso).map(e => e.taskId));
  const isFutureDay = iso > todayIsoNow();

  recurringTasks
    .slice()
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
    .forEach(task => {
      const done = doneIds.has(task.id);
      const skipped = !done && (task.skippedDates || []).includes(iso);
      const row = document.createElement('div');
      row.className = 'cal-panel-row cal-habit-toggle-row' + (done ? ' completed' : '') + (skipped ? ' skipped' : '');
      row.innerHTML = `
        ${isFutureDay ? '<span class="cal-habit-future-dot"></span>' : `<span class="task-check ${done ? 'checked' : ''}"></span>`}
        <div class="cal-panel-row-body">
          <span class="cal-panel-row-name">${escapeHtml(task.name || '—')}${skipped ? '<span class="skipped-badge">⏭ saltato</span>' : ''}</span>
          <div class="cal-panel-row-meta">
            <span class="tl-list-tag">${escapeHtml(listNames[task.listId] || '–')}</span>
          </div>
        </div>
        ${done ? '' : skipButtonHtml('cal-skip-btn', Object.assign({}, task, { recurrence: task.recurrence }), skipped)}
      `;
      const refresh = async () => { await refreshCalendarAll(); renderCalendar(); };
      row.querySelector('.cal-skip-btn')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        await setTaskSkipped(task.listId, task, iso, !skipped);
        await refresh();
      });
      row.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (isFutureDay) { await setTaskSkipped(task.listId, task, iso, !skipped); await refresh(); return; }
        await toggleHabitDay(task, iso, task.listId);
        await refresh();
      });
      wrap.appendChild(row);
    });

  return wrap;
}

/** Build the "✅ Completati" section — reads from the completion log, not live task state */
function buildHabitPanelSection(entries, listNames) {
  const wrap = document.createElement('div');
  wrap.className = 'cal-panel-section';
  wrap.innerHTML = `<div class="cal-panel-section-title">✅ Completati</div>`;

  const sorted = [...entries].sort((a, b) => {
    const ta = a.completedAt && typeof a.completedAt.toMillis === 'function' ? a.completedAt.toMillis() : 0;
    const tb = b.completedAt && typeof b.completedAt.toMillis === 'function' ? b.completedAt.toMillis() : 0;
    return tb - ta;
  });

  sorted.forEach(entry => {
    const row = document.createElement('div');
    row.className = 'cal-panel-row cal-panel-row--habit';
    row.innerHTML = `
      <span class="cal-panel-dot cal-panel-dot--habit"></span>
      <div class="cal-panel-row-body">
        <span class="cal-panel-row-name">${escapeHtml(entry.taskName || '—')}</span>
        <div class="cal-panel-row-meta">
          <span class="tl-list-tag">${escapeHtml(entry.listName || listNames[entry.listId] || '–')}</span>
        </div>
      </div>
    `;
    row.addEventListener('click', () => openList(entry.listId, entry.taskId));
    wrap.appendChild(row);
  });

  return wrap;
}

/** Build a titled section of task rows for the calendar day panel */
function buildCalPanelSection(title, tasks, listNames, isDeadline) {
  const wrap = document.createElement('div');
  wrap.className = 'cal-panel-section';
  wrap.innerHTML = `<div class="cal-panel-section-title">${title}</div>`;

  tasks.forEach(task => {
    const period = task.plannedPeriod ? getPeriod(task.plannedPeriod) : null;
    const row = document.createElement('div');
    row.className = 'cal-panel-row' + (task.overdue ? ' overdue' : '') + (task.completed ? ' completed' : '');
    row.innerHTML = `
      <span class="cal-panel-dot" style="background:${period ? period.color : '#C03D55'}"></span>
      <div class="cal-panel-row-body">
        <span class="cal-panel-row-name">${escapeHtml(task.name)}</span>
        <div class="cal-panel-row-meta">
          <span class="tl-list-tag">${escapeHtml(listNames[task.listId] || '–')}</span>
          ${period ? `<span class="cal-panel-period-pill" style="color:${period.color};border-color:${period.color}50;background:${period.color}12">${period.label}</span>` : ''}
        </div>
      </div>
    `;
    row.addEventListener('click', () => openList(task.listId, task.id));
    wrap.appendChild(row);
  });

  return wrap;
}


// ============================================================
// TASK SEARCH — modal that searches both live tasks and the
// completion-log history ("cerca task del passato o correnti")
// ============================================================

// Cache filled fresh every time the modal opens
let searchCache = null;

async function openSearch() {
  if (!el.searchBackdrop) return;
  el.searchBackdrop.classList.remove('hidden');
  el.searchInput.value = '';
  el.searchResults.innerHTML =
    '<p class="search-hint">Digita per cercare tra i tuoi task, passati e presenti.</p>';
  requestAnimationFrame(() => el.searchInput.focus());

  const [tasks, completions] = await Promise.all([fetchAllTasks(), fetchAllCompletions()]);
  searchCache = { tasks, completions };
}

function closeSearch() {
  closeQuickSearch(true);
  if (!el.searchBackdrop) return;
  el.searchBackdrop.classList.add('hidden');
}

// ── Ricerca rapida inline (barra della sidebar → pannello accanto, senza modale) ──
function quickSearchPanel() { return document.getElementById('sidebar-search-results'); }

function closeQuickSearch(clear) {
  const p = quickSearchPanel();
  if (p) p.classList.add('hidden');
  if (clear && el.sidebarTaskSearch) el.sidebarTaskSearch.value = '';
}

function positionQuickSearch() {
  const p = quickSearchPanel(), inp = el.sidebarTaskSearch;
  if (!p || !inp) return;
  const r = inp.getBoundingClientRect();
  const sb = document.getElementById('sidebar').getBoundingClientRect();
  if (window.innerWidth <= 700) {
    p.style.left = '12px'; p.style.right = '12px'; p.style.width = 'auto';
  } else {
    p.style.left = (sb.right + 12) + 'px'; p.style.right = 'auto';
    p.style.width = Math.min(480, window.innerWidth - sb.right - 24) + 'px';
  }
  p.style.top = (r.bottom + 8) + 'px';
}

async function updateQuickSearch() {
  const p = quickSearchPanel();
  const val = el.sidebarTaskSearch.value;
  if (!p) return;
  if (!val.trim()) { p.classList.add('hidden'); return; }
  positionQuickSearch();
  p.classList.remove('hidden');
  if (!searchCache || Date.now() - (searchCache.at || 0) > 30000) {
    p.innerHTML = '<p class="search-hint">Cerco…</p>';
    try {
      const [tasks, completions] = await Promise.all([fetchAllTasks(), fetchAllCompletions()]);
      searchCache = { tasks, completions, at: Date.now() };
    } catch (e) { p.innerHTML = '<p class="search-hint">Errore nella ricerca.</p>'; return; }
  }
  if (el.sidebarTaskSearch.value === val) renderSearchResults(val, p);
}

function initQuickSearch() {
  const inp = el.sidebarTaskSearch;
  inp.addEventListener('input', updateQuickSearch);
  inp.addEventListener('focus', () => { if (inp.value.trim()) updateQuickSearch(); });
  inp.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeQuickSearch(true); inp.blur(); }
    if (e.key === 'Enter') {
      const first = quickSearchPanel()?.querySelector('.search-row');
      if (first) first.click();
    }
  });
  document.addEventListener('click', e => {
    const p = quickSearchPanel();
    if (!p || p.classList.contains('hidden')) return;
    if (!p.contains(e.target) && e.target !== inp) closeQuickSearch(false);
  });
  window.addEventListener('resize', () => { if (!quickSearchPanel().classList.contains('hidden')) positionQuickSearch(); });
}

/** Ctrl+K: se la barra è visibile ci si scrive subito, altrimenti si usa la modale */
function focusQuickSearch() {
  const inp = el.sidebarTaskSearch;
  const r = inp && inp.getBoundingClientRect();
  if (inp && r.width > 0 && r.right > 0 && r.left < window.innerWidth) { inp.focus(); inp.select(); }
  else openSearch();
}

/** Fetch completion-log entries across all time (capped, most recent first) */
async function fetchAllCompletions() {
  try {
    const snap = await completionsRef().orderBy('date', 'desc').limit(500).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (e) {
    return [];
  }
}

/** Lowercase + accent-insensitive, for forgiving search matching */
function normalizeSearch(str) {
  return (str || '').toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function searchRelevance(name, q) {
  const n = normalizeSearch(name);
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  return 2;
}

function formatFriendlyDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${IT_MONTHS[m - 1]} ${y}`;
}

/** Open the calendar on the month/day of a past completion */
async function jumpToCalendarDay(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  calState.year = y;
  calState.month = m - 1;
  calState.selectedIso = iso;
  await showCalendar();
}

function renderSearchResults(rawQuery, target = el.searchResults) {
  if (!searchCache || !target) return;
  const q = normalizeSearch(rawQuery);
  target.innerHTML = '';

  if (!q) {
    target.innerHTML =
      '<p class="search-hint">Digita per cercare tra i tuoi task, passati e presenti.</p>';
    return;
  }

  const listNames = {};
  state.lists.forEach(l => { listNames[l.id] = listPath(l); });

  const matchedTasks = searchCache.tasks
    .filter(t => normalizeSearch(t.name).includes(q))
    .sort((a, b) => searchRelevance(a.name, q) - searchRelevance(b.name, q) || (a.name || '').localeCompare(b.name || ''))
    .slice(0, 30);

  const matchedCompletions = searchCache.completions
    .filter(c => normalizeSearch(c.taskName).includes(q))
    .slice(0, 30);

  if (matchedTasks.length === 0 && matchedCompletions.length === 0) {
    target.innerHTML =
      `<p class="search-hint">Nessun risultato per «${escapeHtml(rawQuery.trim())}».</p>`;
    return;
  }

  if (matchedTasks.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'search-section';
    sec.innerHTML = `<div class="search-section-title">📋 Task</div>`;
    matchedTasks.forEach(task => {
      const isDone = !!task.completed;
      const row = document.createElement('div');
      row.className = 'search-row';
      row.innerHTML = `
        <span class="search-row-status ${isDone ? 'done' : ''}"></span>
        <div class="search-row-body">
          <span class="search-row-name">${escapeHtml(task.name)}</span>
          <div class="search-row-meta">
            <span class="tl-list-tag">${escapeHtml(listNames[task.listId] || '–')}</span>
            <span class="search-row-pill ${isDone ? 'pill-done' : 'pill-active'}">${isDone ? 'Completato' : task.missed ? 'Scaduto' : 'In corso'}</span>
          </div>
        </div>
      `;
      row.addEventListener('click', () => { closeSearch(); openList(task.listId, task.id); });
      sec.appendChild(row);
    });
    target.appendChild(sec);
  }

  if (matchedCompletions.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'search-section';
    sec.innerHTML = `<div class="search-section-title">🌱 Cronologia completamenti</div>`;
    matchedCompletions.forEach(entry => {
      const row = document.createElement('div');
      row.className = 'search-row';
      row.innerHTML = `
        <span class="search-row-status done"></span>
        <div class="search-row-body">
          <span class="search-row-name">${escapeHtml(entry.taskName || '—')}</span>
          <div class="search-row-meta">
            <span class="tl-list-tag">${escapeHtml(entry.listName || listNames[entry.listId] || '–')}</span>
            <span class="search-row-date">${formatFriendlyDate(entry.date)}</span>
          </div>
        </div>
      `;
      row.addEventListener('click', () => { closeSearch(); jumpToCalendarDay(entry.date); });
      sec.appendChild(row);
    });
    target.appendChild(sec);
  }
}


// ============================================================
// UTILS
// ============================================================

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}


// ============================================================
// INIT
// ============================================================

/** Riempie la tendina "Lista" della scheda task e seleziona la lista indicata */
function populateDetailListSelect(selectedListId) {
  if (!el.detailList) return;
  el.detailList.innerHTML = '';
  taskLists().forEach(l => {
    const opt = document.createElement('option');
    opt.value = l.id;
    opt.textContent = (l.starred ? '★ ' : '') + listPath(l);
    el.detailList.appendChild(opt);
  });
  el.detailList.value = selectedListId || '';
}

function populatePeriodSelect(keepKey) {
  const selects = [el.detailPeriod, el.taskPeriodQuick, el.tlTaskPeriodSel].filter(Boolean);
  const now = Date.now();
  // Ordine unico per tutta l'app: dal più vicino al più lontano (vedi computePeriodRanks).
  // NOTA: "Ogni giorno" NON è selezionabile da qui — la ricorrenza si imposta dalla
  // sezione "Ricorrenza → Si ripete" della scheda task.
  const all = orderedPeriods();
  selects.forEach(sel => {
    const prevValue = sel.value; // preserve selection across refresh
    sel.innerHTML = '<option value="">— Periodo —</option>';
    all.forEach(p => {
      // Periodi personalizzati a date fisse già finiti: nascosti, a meno che siano in uso
      const expired = p.isCustom && p.type === 'once' && !p.repeatYearly &&
                      p.getEnd() !== null && p.getEnd() < now;
      if (expired && p.key !== prevValue && p.key !== keepKey) return;
      const opt = document.createElement('option');
      opt.value = p.key;
      opt.textContent = p.isCustom ? '◈ ' + p.label : p.label;
      sel.appendChild(opt);
    });
    if (prevValue) sel.value = prevValue;
  });
}

// Se l'app resta aperta (PWA) a cavallo della mezzanotte, riordina le tendine al rientro
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') populatePeriodSelect();
});

// ============================================================
// FEEDBACK ERRORI DI SALVATAGGIO
// ============================================================
function showToast(msg) {
  let t = document.getElementById('app-toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'app-toast';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._hideTimer);
  t._hideTimer = setTimeout(() => t.classList.remove('show'), 3500);
}

function withErrorFeedback(fn, label) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      console.error(`[${label}]`, err);
      showToast('⚠️ Salvataggio non riuscito. Controlla la connessione e riprova.');
      throw err;
    }
  };
}

updateList        = withErrorFeedback(updateList, 'updateList');
deleteList        = withErrorFeedback(deleteList, 'deleteList');
addCustomPeriod   = withErrorFeedback(addCustomPeriod, 'addCustomPeriod');
deleteCustomPeriod= withErrorFeedback(deleteCustomPeriod, 'deleteCustomPeriod');
updateCustomPeriod= withErrorFeedback(updateCustomPeriod, 'updateCustomPeriod');
addTask           = withErrorFeedback(addTask, 'addTask');
updateTask        = withErrorFeedback(updateTask, 'updateTask');
updateTaskInList  = withErrorFeedback(updateTaskInList, 'updateTaskInList');
deleteTask        = withErrorFeedback(deleteTask, 'deleteTask');
addMilestone      = withErrorFeedback(addMilestone, 'addMilestone');
toggleMilestone   = withErrorFeedback(toggleMilestone, 'toggleMilestone');
deleteMilestone   = withErrorFeedback(deleteMilestone, 'deleteMilestone');

function init() {
  populatePeriodSelect();
  bindEvents();

  if (firebase && firebase.auth) {
    firebase.auth().onAuthStateChanged(user => {
      if (user) {
        currentUserUid = user.uid;
        if (el.btnLogin)    el.btnLogin.classList.add('hidden');
        renderAccount(user);
        if (el.authOverlay) el.authOverlay.classList.add('hidden');
        try {
          listenLists();
          listenCustomPeriods();
          seedDefaultListsIfNeeded(user).catch(err => console.warn('seed failed', err));
        } catch (err) { console.error('listenLists failed', err); }
      } else {
        currentUserUid = null;
        if (unsubscribeLists) { unsubscribeLists(); unsubscribeLists = null; }
        if (unsubscribeCustomPeriods) { unsubscribeCustomPeriods(); unsubscribeCustomPeriods = null; }
        if (state.unsubscribeTasks) { state.unsubscribeTasks(); state.unsubscribeTasks = null; }
        customPeriods = [];
        frequentTasks = [];
        state.lists = []; state.tasks = [];
        renderSidebar(); showHomepage();
        if (el.btnLogin)    el.btnLogin.classList.remove('hidden');
        renderAccount(null);
        if (el.authOverlay) el.authOverlay.classList.remove('hidden');
      }
    });
  }
}

init();