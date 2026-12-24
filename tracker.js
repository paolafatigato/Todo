// ============================================================
// tracker.js — Liste "Tracker"
//
// Lista:  kind: 'tracker'
// Voce:   tracker: { mode: 'check' | 'scale',
//                    labels: [da 2 a 5 nomi] (solo 'scale': quanti sono i livelli),
//                    marks: { 'YYYY-MM-DD': 1…5 } }   ('check' usa solo 1)
//
// Niente scadenze né ritardi: si segna quando una cosa è stata fatta.
// ============================================================

import { todayKey } from './study.js';

// Una tavolozza per ogni numero di livelli, così restano ben distinguibili
const SCALE_COLORS = {
  2: ['#A1BEF8', '#3548C0'],
  3: ['#FF98A9', '#FFF088', '#5C946E'],
  4: ['#F36B7E', '#FFF088', '#A1BEF8', '#5C946E'],
  5: ['#F36B7E', '#FF98A9', '#FFF088', '#A1BEF8', '#5C946E'],
};
const MOOD_LABELS = ['Pessimo', 'Male', 'Così così', 'Bene', 'Benissimo'];
const defaultLabel = (i, n) => n === 5 ? MOOD_LABELS[i] : `Livello ${i + 1}`;

export const isTracker = list => list?.kind === 'tracker';

const MONTHS = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno','Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'];
const WEEKDAYS = ['D','L','M','M','G','V','S'];
const WEEK_BELOW = 700; // sotto questa larghezza: 7 giorni invece del mese

// ─── LOGICA ────────────────────────────────────────────────────

const atNoon = iso => new Date(`${iso}T12:00:00`);
const marksOf = item => item.tracker?.marks || {};
const modeOf  = item => item.tracker?.mode === 'scale' ? 'scale' : 'check';
const levelsOf = item => Math.min(5, Math.max(2, item.tracker?.labels?.length || 5));
const colorsOf = item => SCALE_COLORS[levelsOf(item)];
const labelsOf = item => Array.from({ length: levelsOf(item) },
  (_, i) => item.tracker?.labels?.[i] || defaultLabel(i, levelsOf(item)));
// Se i livelli sono diminuiti, i segni più alti valgono come l'ultimo rimasto
const valueOf = (item, iso) => {
  const v = marksOf(item)[iso] || 0;
  return modeOf(item) === 'scale' ? Math.min(v, levelsOf(item)) : v;
};

/** "oggi", "ieri", "5 giorni fa", "mai" (con `level`: solo quel livello) */
export function lastTime(item, today = todayKey(), level = null) {
  const last = Object.keys(marksOf(item))
    .filter(d => d <= today && (!level || valueOf(item, d) === level)).sort().pop();
  if (!last) return 'mai';
  const days = Math.round((atNoon(today) - atNoon(last)) / 86400000);
  return days === 0 ? 'oggi' : days === 1 ? 'ieri' : `${days} giorni fa`;
}

export function countInMonth(item, year, month) {
  const prefix = `${year}-${String(month + 1).padStart(2, '0')}-`;
  return Object.keys(marksOf(item)).filter(d => d.startsWith(prefix)).length;
}

export function trackerSummary(items, today = todayKey()) {
  if (!items.length) return 'Nessuna voce';
  const done = items.filter(i => marksOf(i)[today]).length;
  return `${items.length} ${items.length === 1 ? 'voce' : 'voci'} · ${done} segnat${done === 1 ? 'a' : 'e'} oggi`;
}

// ─── INTERFACCIA ──────────────────────────────────────────────

const esc = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Cosa si sta guardando (resta tra un aggiornamento e l'altro)
const view = { listId: null, offset: 0, open: new Set(), year: new Date().getFullYear() };

export function openTrackerItem(id) { view.open.add(id); }

/** I giorni mostrati: un mese intero, oppure 7 giorni sugli schermi stretti. */
function period(narrow) {
  const now = atNoon(todayKey());
  if (narrow) {
    const end = new Date(now); end.setDate(end.getDate() + view.offset * 7);
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(end); d.setDate(d.getDate() - 6 + i); return d; });
    const [a, b] = [days[0], days[6]];
    const label = a.getMonth() === b.getMonth()
      ? `${a.getDate()}–${b.getDate()} ${MONTHS[b.getMonth()].toLowerCase()}`
      : `${a.getDate()} ${MONTHS[a.getMonth()].slice(0, 3).toLowerCase()} – ${b.getDate()} ${MONTHS[b.getMonth()].slice(0, 3).toLowerCase()}`;
    return { days, label, year: b.getFullYear(), month: b.getMonth() };
  }
  const first = new Date(now.getFullYear(), now.getMonth() + view.offset, 1, 12);
  const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return {
    days: Array.from({ length: count }, (_, i) => new Date(first.getFullYear(), first.getMonth(), i + 1, 12)),
    label: `${MONTHS[first.getMonth()]} ${first.getFullYear()}`,
    year: first.getFullYear(), month: first.getMonth(),
  };
}

function cellHtml(item, iso, today, extra = '') {
  const value = valueOf(item, iso);
  const scale = modeOf(item) === 'scale';
  const state = !value ? 'non segnato' : scale ? labelsOf(item)[value - 1] : 'fatto';
  const [, m, d] = iso.split('-').map(Number);
  const name = `${item.name}, ${d} ${MONTHS[m - 1].toLowerCase()}: ${state}`;
  return `<button type="button" class="tr-cell${value ? ' on' : ''}${iso === today ? ' today' : ''}${extra}"
    data-iso="${iso}"${value && scale ? ` style="--mark:${colorsOf(item)[value - 1]}"` : ''}
    ${iso > today ? 'disabled' : ''} title="${esc(name)}" aria-label="${esc(name)}" aria-pressed="${!!value}"></button>`;
}

function yearHtml(item, today) {
  let rows = '';
  for (let m = 0; m < 12; m++) {
    const length = new Date(view.year, m + 1, 0).getDate();
    let cells = '';
    for (let d = 1; d <= 31; d++) {
      cells += d <= length
        ? cellHtml(item, todayKey(new Date(view.year, m, d, 12)), today)
        : '<span></span>';
    }
    rows += `<span class="tr-month">${MONTHS[m].slice(0, 3)}</span>${cells}`;
  }
  const total = Object.keys(marksOf(item)).filter(d => d.startsWith(`${view.year}-`)).length;
  const legend = modeOf(item) === 'scale'
    ? `<div class="tr-labels">${labelsOf(item).map((label, i) => `<label style="--mark:${colorsOf(item)[i]}">
        <span></span><input class="tr-label" data-i="${i}" value="${esc(label)}" aria-label="Nome del livello ${i + 1}"></label>`).join('')}</div>`
    : '';
  return `<div class="tr-detail">
    <div class="tr-detail-head">
      <button type="button" class="tr-nav" data-year="-1" aria-label="Anno precedente">‹</button>
      <strong>${view.year}</strong>
      <button type="button" class="tr-nav" data-year="1" aria-label="Anno successivo">›</button>
      <span class="tr-total">${total} ${total === 1 ? 'giorno segnato' : 'giorni segnati'}</span>
    </div>
    <div class="tr-year-scroll"><div class="tr-year">${rows}</div></div>
    ${legend}
    <div class="tr-actions">
      <label>Nome <input class="tr-rename" value="${esc(item.name)}"></label>
      <label>Livelli <select class="tr-levels">${[1, 2, 3, 4, 5].map(n =>
        `<option value="${n}"${n === (modeOf(item) === 'scale' ? levelsOf(item) : 1) ? ' selected' : ''}>${n === 1 ? 'Fatto / non fatto' : `${n} livelli`}</option>`).join('')}</select></label>
      <button type="button" class="tr-delete">Elimina voce</button>
    </div>
  </div>`;
}

/** I campi per nominare i livelli mentre si crea una voce (n < 2: nessuno). */
export function fillLevelFields(box, n) {
  const old = [...box.querySelectorAll('input')].map(i => i.value);
  box.innerHTML = n < 2 ? '' : Array.from({ length: n }, (_, i) => `<label style="--mark:${SCALE_COLORS[n][i]}">
    <span></span><input value="${esc(old[i] || '')}" placeholder="${defaultLabel(i, n)}" aria-label="Nome del livello ${i + 1}" autocomplete="off"></label>`).join('');
}

export function readLevelFields(box) {
  const inputs = [...box.querySelectorAll('input')];
  return inputs.map((input, i) => input.value.trim() || defaultLabel(i, inputs.length));
}

/** La finestrella per scegliere il livello del giorno. */
function openPicker(anchor, item, iso, onMark) {
  document.querySelector('.tr-picker')?.remove();
  const current = valueOf(item, iso);
  const picker = document.createElement('div');
  picker.className = 'tr-picker';
  picker.setAttribute('role', 'menu');
  picker.innerHTML = labelsOf(item).map((label, i) => `<button type="button" role="menuitem" data-v="${i + 1}"
      class="${current === i + 1 ? 'selected' : ''}" style="--mark:${colorsOf(item)[i]}"><span></span>${esc(label)}</button>`).join('')
    + (current ? '<button type="button" role="menuitem" data-v="0"><span></span>Svuota</button>' : '');
  document.body.appendChild(picker);

  const at = anchor.getBoundingClientRect();
  const box = picker.getBoundingClientRect();
  picker.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - box.width - 8))}px`;
  picker.style.top = `${at.bottom + box.height + 8 > window.innerHeight ? Math.max(8, at.top - box.height - 4) : at.bottom + 4}px`;

  const close = () => {
    picker.remove();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
  };
  const outside = e => { if (!picker.contains(e.target)) close(); };
  const escape  = e => { if (e.key === 'Escape') { close(); anchor.focus(); } };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  picker.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    close();
    onMark(item, iso, +b.dataset.v || null);
  }));
  (picker.querySelector('.selected') || picker.querySelector('button')).focus();
}

/**
 * opts: { listId, color, width,
 *         onMark(item, iso, value|null), onRename(item, name),
 *         onConfig(item, mode, labels), onDelete(item) }
 */
export function buildTracker(items, opts) {
  if (view.listId !== opts.listId) {
    Object.assign(view, { listId: opts.listId, offset: 0, year: new Date().getFullYear() });
  }
  const root = document.createElement('div');
  root.className = 'tracker';
  if (opts.color) root.style.setProperty('--mark', opts.color);

  const draw = () => {
    document.querySelector('.tr-picker')?.remove();
    const narrow = opts.width < WEEK_BELOW;
    const { days, label, year, month } = period(narrow);
    const today = todayKey();

    if (!items.length) {
      root.innerHTML = '<p class="tr-empty">Nessuna voce. Scrivi qui sopra cosa vuoi tracciare: doccia, capelli, umore…</p>';
      return;
    }

    root.style.setProperty('--days', days.length);
    root.classList.toggle('week', narrow);
    root.innerHTML = `
      <div class="tr-bar">
        <button type="button" class="tr-nav" data-move="-1" aria-label="Periodo precedente">‹</button>
        <strong>${label}</strong>
        <button type="button" class="tr-nav" data-move="1" aria-label="Periodo successivo"${view.offset >= 0 ? ' disabled' : ''}>›</button>
      </div>
      <div class="tr-row tr-days" aria-hidden="true">
        <span></span>
        ${days.map(d => `<span class="${todayKey(d) === today ? 'today' : ''}"><small>${WEEKDAYS[d.getDay()]}</small>${d.getDate()}</span>`).join('')}
      </div>
      ${items.map(item => {
        const open = view.open.has(item.id);
        const count = countInMonth(item, year, month);
        return `<div class="tr-item" data-id="${esc(item.id)}">
          <div class="tr-row">
            <button type="button" class="tr-name" aria-expanded="${open}">
              <span>${esc(item.name)} <i aria-hidden="true">${open ? '▾' : '▸'}</i></span>
              <small>${modeOf(item) === 'scale' ? '' : `${lastTime(item)} · `}${count} nel mese</small>
            </button>
            ${days.map(d => cellHtml(item, todayKey(d), today)).join('')}
          </div>
          ${modeOf(item) === 'scale' ? `<div class="tr-legend">${labelsOf(item).map((label, i) =>
            `<span style="--mark:${colorsOf(item)[i]}"><i></i>${esc(label)} <small>${lastTime(item, today, i + 1)}</small></span>`).join('')}</div>` : ''}
          ${open ? yearHtml(item, today) : ''}
        </div>`;
      }).join('')}`;

    root.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', () => { view.offset += +b.dataset.move; draw(); }));
    root.querySelectorAll('[data-year]').forEach(b => b.addEventListener('click', () => { view.year += +b.dataset.year; draw(); }));

    root.querySelectorAll('.tr-item').forEach(el => {
      const item = items.find(i => i.id === el.dataset.id);
      el.querySelector('.tr-name').addEventListener('click', () => {
        if (!view.open.delete(item.id)) view.open.add(item.id);
        draw();
      });
      el.querySelectorAll('.tr-cell').forEach(cell => cell.addEventListener('click', () => {
        const iso = cell.dataset.iso;
        if (modeOf(item) === 'scale') openPicker(cell, item, iso, opts.onMark);
        else opts.onMark(item, iso, marksOf(item)[iso] ? null : 1);
      }));
      el.querySelector('.tr-rename')?.addEventListener('change', e => {
        const name = e.target.value.trim();
        if (name) opts.onRename(item, name); else e.target.value = item.name;
      });
      el.querySelector('.tr-delete')?.addEventListener('click', () => opts.onDelete(item));
      const inputs = [...el.querySelectorAll('.tr-label')];
      inputs.forEach(input => input.addEventListener('change', () => opts.onConfig(item, 'scale', inputs.map(i => i.value.trim()))));
      el.querySelector('.tr-levels')?.addEventListener('change', e => {
        const n = +e.target.value;
        if (n === 1) return opts.onConfig(item, 'check', item.tracker?.labels || []);
        const kept = modeOf(item) === 'scale' ? labelsOf(item) : item.tracker?.labels || [];
        opts.onConfig(item, 'scale', Array.from({ length: n }, (_, i) => kept[i] || defaultLabel(i, n)));
      });
    });
  };

  draw();
  return root;
}
