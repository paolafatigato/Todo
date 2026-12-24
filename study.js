// ============================================================
// study.js — Liste di studio
//
// Lista:  study: { enabled, startDate, examDate, weekdays:[0-6],
//                  phases:['read',…], paceOn, link, notes }
// Task:   study: { unit, total, done:{ fase: n }, log:{ 'YYYY-MM-DD': { fase: n } } }
//
// Il ritmo del giorno = (quello che mancava a inizio giornata) ÷ (giorni di
// studio da oggi, o dalla data di inizio, fino al giorno prima dell'esame).
// Materiali con la stessa unità si sommano in un unico obiettivo.
// ============================================================

export const STUDY_UNITS = {
  pp:    { label: 'Pagine',   one: 'pagina',   many: 'pagine',   short: 'pp' },
  slide: { label: 'Slide',    one: 'slide',    many: 'slide',    short: 'slide' },
  min:   { label: 'Video (minuti)', one: 'minuto', many: 'minuti', short: 'min' },
  cap:   { label: 'Capitoli', one: 'capitolo', many: 'capitoli', short: 'cap' },
};

export const STUDY_PHASES = { read: 'Lette / viste', underlined: 'Sottolineate', studied: 'Studiate' };

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const MONTHS = ['gen','feb','mar','apr','mag','giu','lug','ago','set','ott','nov','dic'];

// ─── LOGICA (nessun accesso al DOM: si può provare da sola) ────

export const isStudyList = list => !!list?.study?.enabled;
export const isMaterial  = task => (task?.study?.total || 0) > 0;

export function phasesOf(cfg) {
  const picked = Object.keys(STUDY_PHASES).filter(p => cfg?.phases?.includes(p));
  return picked.length ? picked : ['read'];
}

export function paceOnOf(cfg) {
  const phases = phasesOf(cfg);
  return phases.includes(cfg?.paceOn) ? cfg.paceOn : phases[0];
}

export function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function shortDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const year = y !== new Date().getFullYear() ? ` ${y}` : '';
  return `${d} ${MONTHS[m - 1]}${year}`;
}

// Mezzogiorno: il cambio dell'ora non può far slittare il giorno
const dateAtNoon = iso => new Date(`${iso}T12:00:00`);
const weekdaysOf = cfg => (cfg?.weekdays?.length ? cfg.weekdays : ALL_DAYS);

/** Giorni di studio da `fromIso` (compreso) al giorno dell'esame (escluso). */
export function countStudyDays(cfg, fromIso) {
  if (!cfg?.examDate || !fromIso) return 0;
  const days = weekdaysOf(cfg);
  const cur = dateAtNoon(fromIso);
  const end = dateAtNoon(cfg.examDate);
  let n = 0;
  for (let i = 0; cur < end && i < 3700; i++) {
    if (days.includes(cur.getDay())) n++;
    cur.setDate(cur.getDate() + 1);
  }
  return n;
}

/**
 * status: 'noDate' | 'waiting' | 'active' | 'examDay' | 'past'
 * pools:  un elemento per unità di misura, con quanto manca, l'obiettivo
 *         giornaliero (perDay) e quanto è stato segnato oggi (done).
 */
export function computePlan(cfg, tasks, today = todayKey()) {
  const phase = paceOnOf(cfg);
  const exam  = cfg?.examDate || null;
  const start = cfg?.startDate || null;

  let status = 'active';
  if (!exam) status = 'noDate';
  else if (exam < today) status = 'past';
  else if (exam === today) status = 'examDay';
  else if (start && start > today) status = 'waiting';

  const from       = status === 'waiting' ? start : today;
  const daysLeft   = status === 'active' || status === 'waiting' ? countStudyDays(cfg, from) : 0;
  const isStudyDay = status === 'active' && weekdaysOf(cfg).includes(dateAtNoon(today).getDay());

  const pools = new Map();
  (tasks || []).filter(t => isMaterial(t) && !t.missed).forEach(task => {
    const s         = task.study;
    const done      = s.done?.[phase] || 0;
    const remaining = task.completed ? 0 : Math.max(0, s.total - done);
    const logged    = s.log?.[today]?.[phase] || 0;
    const unit      = STUDY_UNITS[s.unit] ? s.unit : 'pp';
    const pool = pools.get(unit) || { unit, total: 0, remaining: 0, startRemaining: 0, done: 0 };
    pool.total          += s.total;
    pool.remaining      += remaining;
    pool.startRemaining += Math.max(0, remaining + logged);
    pool.done           += logged;
    pools.set(unit, pool);
  });

  pools.forEach(pool => {
    pool.done = Math.max(0, pool.done);
    // Nei giorni di studio l'obiettivo resta fermo mentre segni le pagine
    const base = isStudyDay ? pool.startRemaining : pool.remaining;
    pool.perDay = daysLeft > 0 ? Math.ceil(base / daysLeft) : 0;
  });

  return { status, phase, daysLeft, isStudyDay, startDate: start, examDate: exam, pools: [...pools.values()] };
}

const amount = (n, unit) => `${n} ${n === 1 ? STUDY_UNITS[unit].one : STUDY_UNITS[unit].many}`;

/** { cls: 'met' | 'close' | 'todo' | 'idle', text } per un gruppo di materiali */
export function poolStatus(plan, pool) {
  if (!pool.remaining && !pool.done) return { cls: 'met', text: 'Tutto finito' };
  switch (plan.status) {
    case 'noDate':  return { cls: 'idle', text: `Mancano ${amount(pool.remaining, pool.unit)}` };
    case 'past':    return { cls: 'idle', text: `Data passata · mancavano ${amount(pool.remaining, pool.unit)}` };
    case 'examDay': return { cls: 'close', text: 'È il giorno dell’esame' };
    case 'waiting': return { cls: 'idle', text: plan.daysLeft
      ? `Si parte il ${shortDate(plan.startDate)}: ${amount(pool.perDay, pool.unit)} al giorno`
      : 'Nessun giorno di studio prima dell’esame' };
  }
  if (!plan.daysLeft) return { cls: 'todo', text: `Nessun altro giorno di studio · mancano ${amount(pool.remaining, pool.unit)}` };
  if (!plan.isStudyDay) return { cls: 'idle', text: `Oggi riposo · poi ${amount(pool.perDay, pool.unit)} al giorno` };
  const left = pool.perDay - pool.done;
  if (left <= 0) return { cls: 'met', text: left < 0 ? `Obiettivo di oggi raggiunto (+${-left})` : 'Obiettivo di oggi raggiunto' };
  if (left <= Math.ceil(pool.perDay / 4)) return { cls: 'close', text: `Quasi: ${left === 1 ? 'manca' : 'mancano'} ${amount(left, pool.unit)}` };
  return { cls: 'todo', text: `Oggi ${left === 1 ? 'manca' : 'mancano'} ${amount(left, pool.unit)}` };
}

/**
 * Nuovo oggetto `study` con la fase portata a `value` (limitata a 0…totale).
 * Con `logDate` la differenza conta come studio di quel giorno; senza, è
 * una correzione e non tocca l'obiettivo di oggi.
 */
export function withProgress(study, phase, value, logDate = null) {
  const before = study.done?.[phase] || 0;
  const after  = Math.min(study.total || 0, Math.max(0, Math.round(value) || 0));
  const next = { ...study, done: { ...study.done, [phase]: after }, log: { ...study.log } };
  if (logDate && after !== before) {
    const day = { ...next.log[logDate] };
    day[phase] = (day[phase] || 0) + after - before;
    next.log[logDate] = day;
  }
  return next;
}

export const isStudyFinished = (cfg, study) =>
  study.total > 0 && phasesOf(cfg).every(p => (study.done?.[p] || 0) >= study.total);

// ─── INTERFACCIA ──────────────────────────────────────────────

const esc = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const safeUrl = url => /^https?:\/\//i.test(url || '') ? url : '';

const openLogs = new Set(); // liste con il riquadro "Segna" aperto

function examLabel(plan) {
  if (!plan.examDate) return 'Senza data';
  const days = Math.round((dateAtNoon(plan.examDate) - dateAtNoon(todayKey())) / 86400000);
  const when = days < 0 ? '' : days === 0 ? ' · oggi' : days === 1 ? ' · domani' : ` · tra ${days} giorni`;
  return `Esame ${shortDate(plan.examDate)}${when}`;
}

function poolHtml(plan, pool) {
  const st = poolStatus(plan, pool);
  const today = plan.isStudyDay && plan.daysLeft > 0;
  const short = STUDY_UNITS[pool.unit].short;
  // Nei giorni di studio la barra è quella di oggi, altrimenti dell'esame intero
  const pct = today
    ? (pool.perDay ? Math.min(100, Math.round(pool.done / pool.perDay * 100)) : 100)
    : Math.round((pool.total - pool.remaining) / pool.total * 100);
  return `<div class="sc-pool ${st.cls}">
    <div class="sc-pool-head">
      <span class="sc-pool-name">${STUDY_UNITS[pool.unit].label}</span>
      <span class="sc-count">${today
        ? `<strong>${pool.done}</strong> / ${pool.perDay} ${short} oggi`
        : `<strong>${pool.total - pool.remaining}</strong> / ${pool.total} ${short}`}</span>
    </div>
    <div class="sc-bar"><span style="width:${pct}%"></span></div>
    <div class="sc-pool-foot">
      <span class="sc-status ${st.cls}">${st.text}</span>
      ${today ? `<span class="sc-left">${pool.remaining} ${short} da qui all’esame</span>` : ''}
    </div>
  </div>`;
}

const openMaterials = (plan, tasks) => tasks.filter(t => isMaterial(t) && !t.missed && !t.completed
  && (t.study.done?.[plan.phase] || 0) < t.study.total);

function logFormsHtml(plan, open) {
  return open.map(t => {
    const s = t.study;
    const unit = STUDY_UNITS[s.unit] || STUDY_UNITS.pp;
    return `<form class="sc-log-row" data-id="${esc(t.id)}">
      <span class="sc-log-name">${esc(t.name)}<small>${s.done?.[plan.phase] || 0} / ${s.total} ${unit.short}</small></span>
      <input type="number" class="sc-log-input" step="1" inputmode="numeric" placeholder="+ ${unit.short}" aria-label="${unit.label} fatte oggi per ${esc(t.name)}">
      <button type="submit" class="sc-log-ok" aria-label="Segna">✓</button>
    </form>`;
  }).join('') + '<p class="sc-hint">Scrivi quante ne hai fatte adesso (con il meno davanti per correggere).</p>';
}

/** Apre/chiude il riquadro "Segna" di `root` e invia quanto scritto. */
function wireLog(root, list, tasks, toggle, onLog) {
  const box = root.querySelector('.sc-log');
  toggle?.addEventListener('click', e => {
    e.stopPropagation();
    box.classList.toggle('hidden');
    if (box.classList.contains('hidden')) openLogs.delete(list.id);
    else { openLogs.add(list.id); box.querySelector('input')?.focus(); }
  });
  box.addEventListener('click', e => e.stopPropagation());
  root.querySelectorAll('.sc-log-row').forEach(row => row.addEventListener('submit', e => {
    e.preventDefault();
    const added = Math.round(+row.querySelector('input').value);
    const task = tasks.find(t => t.id === row.dataset.id);
    if (task && added) onLog?.(task, added);
  }));
}

/** L'obiettivo di oggi di un esame: null se oggi non c'è niente da studiare. */
export function todayGoal(cfg, tasks) {
  const plan = computePlan(cfg, tasks);
  const pools = plan.isStudyDay ? plan.pools.filter(p => p.perDay > 0) : [];
  if (plan.status !== 'examDay' && !pools.length) return null;
  return { plan, pools, met: pools.length > 0 && pools.every(p => p.done >= p.perDay) };
}

/**
 * La riga di un esame nell'Agenda, alta quanto un task.
 * opts: { color, tag, onOpen(), onLog(task, added) }
 */
export function buildStudyRow(list, tasks, goal, opts = {}) {
  const { plan, pools, met } = goal;
  const open = openMaterials(plan, tasks);
  const target = pools.reduce((n, p) => n + p.perDay, 0);
  const pct = target ? Math.round(pools.reduce((n, p) => n + Math.min(p.done, p.perDay), 0) / target * 100) : 0;
  const counts = pools.map(p => `${p.done}/${p.perDay} ${STUDY_UNITS[p.unit].short}`).join(' · ');

  const row = document.createElement('div');
  row.className = 'timeline-task-row study-row' + (met ? ' completed' : '');
  if (opts.color) row.style.setProperty('--study-color', opts.color);
  row.innerHTML = `
    <span class="tl-check${met ? ' checked' : ''}"></span>
    <div class="tl-body">
      <span class="tl-name">${esc(list.name)}</span>
      <div class="tl-meta">
        ${opts.tag ? `<span class="tl-list-tag">${esc(opts.tag)}</span>` : ''}
        ${pools.length
          ? `<span class="study-row-count">${counts} oggi</span><span class="study-row-bar"><span style="width:${pct}%"></span></span>`
          : '<span class="study-row-count">Oggi c’è l’esame</span>'}
      </div>
    </div>
    ${open.length ? '<button type="button" class="study-row-add" title="Segna lo studio di oggi" aria-label="Segna lo studio di oggi">+</button>' : ''}
    <div class="sc-log${openLogs.has(list.id) ? '' : ' hidden'}">${logFormsHtml(plan, open)}</div>`;

  // Nell'Agenda il riquadro si richiude dopo aver segnato: la riga torna piccola
  wireLog(row, list, tasks, row.querySelector('.study-row-add'),
    (task, added) => { openLogs.delete(list.id); opts.onLog?.(task, added); });
  row.querySelector('.tl-check').addEventListener('click', e => {
    e.stopPropagation();
    row.querySelector('.study-row-add')?.click();
  });
  row.addEventListener('click', () => opts.onOpen?.());
  return row;
}

/**
 * Scheda di una lista di studio (dentro Esami e in cima all'esame).
 * opts: { color, showName, openLabel, onOpen(), onEdit(), onLog(task, added) }
 */
export function buildStudyCard(list, tasks, opts = {}) {
  const cfg  = list.study;
  const plan = computePlan(cfg, tasks);
  const open = openMaterials(plan, tasks);
  const link = safeUrl(cfg.link);

  const card = document.createElement('div');
  card.className = 'study-card';
  if (opts.color) card.style.setProperty('--study-color', opts.color);

  const pools = plan.pools.length
    ? plan.pools.map(p => poolHtml(plan, p)).join('')
    : '<p class="sc-empty">Aggiungi un materiale con il numero di pagine, slide o minuti.</p>';

  card.innerHTML = `
    <div class="sc-head">
      ${opts.showName ? `<button type="button" class="sc-name">${esc(list.name)}</button>` : ''}
      <span class="sc-exam">${examLabel(plan)}${opts.onEdit ? ' <button type="button" class="sc-edit">✎ Modifica</button>' : ''}</span>
    </div>
    ${pools}
    ${open.length || link || opts.openLabel ? `<div class="sc-actions">
      ${open.length ? '<button type="button" class="sc-log-btn">+ Segna studio di oggi</button>' : ''}
      ${opts.openLabel ? `<button type="button" class="sc-open">${esc(opts.openLabel)}</button>` : ''}
      ${link ? `<a class="sc-link" href="${esc(link)}" target="_blank" rel="noopener">Pagina del corso ↗</a>` : ''}
    </div>` : ''}
    <div class="sc-log${openLogs.has(list.id) ? '' : ' hidden'}">
      ${logFormsHtml(plan, open)}
    </div>
    ${cfg.notes && !opts.showName ? `<details class="sc-notes"><summary>Note e modalità d’esame</summary><p>${esc(cfg.notes)}</p></details>` : ''}
  `;

  card.querySelectorAll('.sc-name, .sc-open').forEach(b => b.addEventListener('click', () => opts.onOpen?.()));
  card.querySelector('.sc-edit')?.addEventListener('click', () => opts.onEdit());
  wireLog(card, list, tasks, card.querySelector('.sc-log-btn'), opts.onLog);
  return card;
}

/** Riga riassuntiva per la scheda della lista nella pagina "Liste". */
export function studySummary(list, tasks) {
  const plan = computePlan(list.study, tasks);
  if (!plan.pools.length) return examLabel(plan);
  const counts = plan.pools.map(p => plan.isStudyDay && plan.daysLeft
    ? `${p.done}/${p.perDay} ${STUDY_UNITS[p.unit].short} oggi`
    : `${p.total - p.remaining}/${p.total} ${STUDY_UNITS[p.unit].short}`);
  return `${examLabel(plan)} · ${counts.join(' · ')}`;
}

/**
 * Sezione "Studio" della scheda task: qui si imposta il materiale e si
 * corregge quanto è già fatto (non conta per l'obiettivo di oggi).
 * opts: { getTask(), onSave(study) }
 */
export function renderStudyDetail(box, list, task, opts) {
  box.classList.toggle('hidden', !isStudyList(list) || !task);
  if (!isStudyList(list) || !task) return;
  const phases = phasesOf(list.study);
  const s = task.study || { unit: 'pp', total: 0, done: {}, log: {} };

  box.innerHTML = `
    <div class="detail-section-title">Studio</div>
    <div class="planning-field">
      <label for="detail-study-total">Da fare in tutto</label>
      <div class="study-qty-row">
        <input id="detail-study-total" type="number" min="0" step="1" value="${s.total || ''}" placeholder="es. 320">
        <select id="detail-study-unit" aria-label="Unità di misura">
          ${Object.entries(STUDY_UNITS).map(([k, u]) => `<option value="${k}"${k === s.unit ? ' selected' : ''}>${u.label}</option>`).join('')}
        </select>
      </div>
    </div>
    ${phases.map(p => `<div class="planning-field">
      <label for="detail-study-${p}">Già fatte · ${STUDY_PHASES[p]}</label>
      <input id="detail-study-${p}" class="study-done-input" data-phase="${p}" type="number" min="0" step="1" value="${s.done?.[p] || ''}" placeholder="0">
    </div>`).join('')}
    <p class="study-detail-hint">Qui imposti il punto di partenza o correggi. Lo studio di oggi si segna dalla scheda in cima alla lista.</p>
  `;

  const current = () => opts.getTask()?.study || s;
  const total = box.querySelector('#detail-study-total');
  total.addEventListener('change', () => {
    const value = Math.max(0, Math.round(+total.value) || 0);
    opts.onSave({ ...current(), total: value });
  });
  box.querySelector('#detail-study-unit').addEventListener('change', e => {
    opts.onSave({ ...current(), unit: e.target.value });
  });
  box.querySelectorAll('.study-done-input').forEach(input => input.addEventListener('change', () => {
    const now = current();
    if (!now.total) { input.value = ''; total.focus(); return; } // prima il totale
    const next = withProgress(now, input.dataset.phase, +input.value);
    input.value = next.done[input.dataset.phase] || '';
    opts.onSave(next);
  }));
}
