/* Tableau de bord — plugin Obsidian maison (Theo + Hermes)
 * - Bloc ```emploi-du-temps : calendrier hebdo natif depuis les JSON ADE (sync cron)
 * - Bloc ```dashboard + vue sidebar : calendrier, liens notes, liens web
 * - Lanceur rapide : fuzzy search liens web + notes (commande, raccourci configurable)
 * Aucune couleur codée en dur : tout via variables CSS d'Obsidian (assortit Primary/clair/sombre).
 */
const { Plugin, ItemView, PluginSettingTab, Setting, SuggestModal, Notice, setIcon, Modal, Platform } = require('obsidian');

const VIEW_TYPE_DASH = 'theo-dashboard-view';
const FR_DAYS = ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'];
const FR_MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

/* ---------------- helpers purs (testables) ---------------- */

function pad2(n) { return String(n).padStart(2, '0'); }

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7; // lun=1 .. dim=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum); // jeudi de la semaine ISO
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return { year: d.getUTCFullYear(), week: weekNo };
}

function weekFileName(year, week) { return `${year}-W${pad2(week)}.json`; }

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseISODate(s) { // "2026-12-14" -> Date locale (pas de décalage UTC)
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function fmtDayShort(d) { return `${FR_DAYS[d.getDay()]} ${d.getDate()}`; }

function fmtRangeLabel(dates) { // dates: [Date x7] -> "14 – 20 déc. 2026"
  const a = dates[0], b = dates[6];
  if (a.getMonth() === b.getMonth()) return `${a.getDate()} – ${b.getDate()} ${FR_MONTHS[a.getMonth()]} ${a.getFullYear()}`;
  return `${a.getDate()} ${FR_MONTHS[a.getMonth()]} – ${b.getDate()} ${FR_MONTHS[b.getMonth()]} ${b.getFullYear()}`;
}

function parseDetail(detail) {
  if (!detail) return { salle: '', prof: '' };
  const parts = String(detail).split('|').map(s => s.trim()).filter(Boolean);
  const isProf = p => /^[A-ZÉÈÊÀÂÇ'.-]+(?: [A-ZÉÈÊÀÂÇ'.-]+)+$/.test(p) && !/\bGRP\b/i.test(p) && !/^\d/.test(p);
  const isSalle = p => /(bât|gymnase|salle|amphi|univers|studio|terrain|extérieur|m0\d|amphi)/i.test(p);
  const prof = parts.find(isProf) || '';
  const salle = parts.find(isSalle) || '';
  return { salle, prof };
}

function eventKind(titre) {
  const m = String(titre).match(/^\s*(CM|TD|Acc\.?\s*TD)/i);
  if (m) return m[1].toUpperCase().replace(/\s+/g, ' ').replace('ACC. TD', 'TD');
  return 'autre';
}

function isCoursCMTD(titre) { return /^(CM|TD|Acc\.?\s*TD)\b/i.test(String(titre)); }

function filterEvents(events, onlyCMTD) {
  return onlyCMTD ? events.filter(e => isCoursCMTD(e.titre)) : events.slice();
}

function groupByDate(events) {
  const map = new Map();
  for (const e of events) {
    if (!map.has(e.date)) map.set(e.date, []);
    map.get(e.date).push(e);
  }
  for (const list of map.values()) list.sort((a, b) => String(a.debut).localeCompare(String(b.debut)));
  return map;
}

function weekDatesFromMonday(du) {
  const start = parseISODate(du);
  const out = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    out.push(d);
  }
  return out;
}

function norm(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/* ---------------- plugin ---------------- */

const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
function isoStr(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function isWeekend(d) { return d.getDay() === 0 || d.getDay() === 6; }
function parseHM(s) { const m = /^(\d{1,2})\s*[h:]\s*(\d{2})/.exec(String(s || '').trim()); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function hmToLabel(min) { return `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`; }
function fmtHM(min) { // même convention que le plugin pomodoro (« 45 min », « 1 h 05 »)
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${pad2(min % 60)}`;
}
// placement des événements qui se chevauchent : colonnes côte à côte
function layoutDay(evs) {
  const sorted = [...evs].sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  // On découpe la journée en groupes d'indépendance : un groupe = événements qui se
  // chevauchent (par chaîne). Seul un groupe divise la largeur ; un événement seul garde 100 %.
  const placed = [];
  let cluster = [];        // événements du groupe courant
  let cols = [];           // heure de fin par colonne, dans le groupe courant
  let clusterEnd = -Infinity;
  const flush = () => {
    const total = Math.max(1, cols.length);
    for (const p of cluster) placed.push({ ...p, total });
    cluster = []; cols = []; clusterEnd = -Infinity;
  };
  for (const e of sorted) {
    if (cluster.length && e.start >= clusterEnd) flush();   // ne chevauche plus le groupe -> nouveau groupe
    let c = 0;
    while (c < cols.length && cols[c] > e.start) c++;
    cols[c] = e.end;
    cluster.push({ ...e, col: c });
    clusterEnd = Math.max(clusterEnd, e.end);
  }
  flush();
  return placed;
}
function renderWeekGrid(wrap, gridEvents, shownDates, opts) {
  const { mode, today, fromHour = 7, toHour = 22, hourPx = 44, colorMode = 'source', onCycleState, onOpenEvent } = opts;
  const bodyH = (toHour - fromHour) * hourPx;
  const grid = wrap.createDiv('tbd-timegrid mode-' + colorMode + (mode === 'day' ? ' tbd-timegrid-day' : ''));
  grid.style.setProperty('--tg-hourpx', hourPx + 'px');

  const header = grid.createDiv('tbd-tg-header');
  header.createDiv('tbd-tg-gutter');
  for (const d of shownDates) {
    const ds = isoStr(d);
    const hc = header.createDiv('tbd-tg-dayhead' + (ds === today ? ' tbd-tg-today' : '') + (isWeekend(d) ? ' tbd-tg-weekend' : ''));
    hc.createSpan({ text: FR_DAYS[d.getDay()], cls: 'tbd-tg-dayname' });
    hc.createSpan({ text: String(d.getDate()), cls: 'tbd-tg-daydate' });
  }

  const body = grid.createDiv('tbd-tg-body');
  const gutter = body.createDiv('tbd-tg-gutter');
  for (let h = fromHour; h < toHour; h++) {
    const lab = gutter.createDiv('tbd-tg-hour');
    lab.setText(`${pad2(h)}:00`);
    lab.style.height = hourPx + 'px';
  }

  const cols = body.createDiv('tbd-tg-cols');
  for (const d of shownDates) {
    const ds = isoStr(d);
    const col = cols.createDiv('tbd-tg-col' + (ds === today ? ' tbd-tg-today' : ''));
    col.style.height = bodyH + 'px';
    for (const e of layoutDay(gridEvents.filter(ev => ev.dateStr === ds))) {
      const el = col.createDiv('tbd-ev tbd-ev-' + e.color + (e.stateClass ? ' tbd-etat-' + e.stateClass : ''));
      el.style.top = ((e.start - fromHour * 60) / 60 * hourPx) + 'px';
      el.style.height = Math.max(16, (e.end - e.start) / 60 * hourPx - 3) + 'px';
      el.style.left = `calc(${(e.col / e.total) * 100}% + 1px)`;
      el.style.width = `calc(${(1 / e.total) * 100}% - 3px)`;
      if (e.state) {
        const head = el.createDiv('tbd-ev-head');
        head.createDiv('tbd-ev-head-sp');
        const pill = head.createSpan({ text: STATE_SYMBOL[e.state] || e.state, cls: 'tbd-ev-state tbd-etat-' + e.stateClass });
        pill.setAttribute('title', e.state + ' — cliquer pour changer');
        pill.addEventListener('click', (evt) => { if (evt && evt.stopPropagation) evt.stopPropagation(); if (onCycleState) onCycleState(e, el); });
      }
      const ti = el.createDiv('tbd-ev-title');
      ti.setText(e.title);
      ti.setAttribute('title', e.title);
      el.setAttribute('aria-label', `${e.title}, ${hmToLabel(e.start)} à ${hmToLabel(e.end)}`);
      if (onOpenEvent) { el.setAttribute('role', 'button'); el.addEventListener('click', () => onOpenEvent(e)); }
    }
    if (ds === today) {
      const now = new Date();
      const nowMin = now.getHours() * 60 + now.getMinutes();
      if (nowMin >= fromHour * 60 && nowMin <= toHour * 60) {
        const nl = col.createDiv('tbd-tg-now');
        nl.style.top = ((nowMin - fromHour * 60) / 60 * hourPx) + 'px';
      }
    }
  }
}

const DEFAULT_SETTINGS = {
  planningDir: '/home/Theo/Universite/unr-staps/planning',
  listNote: 'Sync/Centre.md',
  onlyCMTD: true,
  notionToken: '',            // vide = clé résolue depuis ~/.hermes/.env
  coursesDbId: '26ea8466-dcef-803b-96ce-ca20de698c27',
  sportDbId: '250a8466-dcef-809a-9259-da4881d678f5',
  blockColorMode: 'source',   // 'source' | 'etat'
  courseDuration: 120,        // minutes si la date Notion n'a pas de fin
  googleIcalUrl: '',          // adresse secrète iCal du calendrier Google (lecture seule)
  webLinks: [
    { name: 'Notion', url: 'https://app.notion.com/p/Universit-424a8466dcef80f1a93add135ea3708c' },
    { name: 'Google Tasks', url: 'https://tasks.google.com/tasks/' },
    { name: 'Site Université', url: 'https://www.univ-rouen.fr/' },
    { name: 'Enki', url: 'https://ankiweb.net/decks' },
    { name: 'Deezer', url: 'https://www.deezer.com/fr/library/playlists' },
  ],
};

// --- Notion : états + parsing ---
const NOTION_STATES = ['À rattraper', 'IDK', 'A jour'];
const NOTION_STATE_CLASS = { 'À rattraper': 'rattraper', 'IDK': 'idk', 'A jour': 'ajour' };
const STATE_SYMBOL = { 'À rattraper': '✗', 'IDK': '?', 'A jour': '✓' };
function richText(arr) {
  // Accepte à la fois un tableau nu et un objet de propriété Notion ({title:[…]} / {rich_text:[…]}).
  if (arr && !Array.isArray(arr)) arr = arr.title || arr.rich_text || [];
  return (arr || []).map(x => (x && x.plain_text) || '').join('');
}
// Texte d'un bloc Notion (paragraph, heading_1, bulleted_list_item, todo, …) -> chaîne
function blockTextOf(b) {
  if (!b || !b.type) return '';
  const o = b[b.type];
  const rt = o && o.rich_text;
  if (Array.isArray(rt)) return rt.map(x => (x && x.plain_text) || '').join('');
  return '';
}
// "2026-12-18T10:00:00.000+01:00" -> { date:'2026-12-18', start:600 } (heure locale telle quelle)
function notionDateParts(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(s || ''));
  if (!m) return null;
  return { date: `${m[1]}-${m[2]}-${m[3]}`, start: m[4] != null ? (+m[4]) * 60 + (+m[5]) : null };
}
// Fin d'un événement Notion -> minutes ; évite une durée figée quand Notion fournit une fin
function notionEndMin(dateObj) {
  const m = dateObj && dateObj.end && /T(\d{2}):(\d{2})/.exec(String(dateObj.end));
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}
function notionTokenFromEnv() {
  if (Platform.isMobile) return ''; // pas de ~/.hermes/.env sur mobile
  try {
    const fs = require('fs');
    const line = fs.readFileSync('/home/Theo/.hermes/.env', 'utf8').split('\n').find(l => l.startsWith('NOTION_API_KEY='));
    return line ? line.slice('NOTION_API_KEY='.length).trim().replace(/^["']|["']$/g, '') : '';
  } catch (e) { return ''; }
}
// --- Google Agenda : parsing iCal ---
// "20250828T113000Z" -> {date (locale), start (min locales)} ; "20270228" -> {date, start:null} (journée entière)
function icsDateToMin(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/.exec(String(s || ''));
  if (!m) return null;
  if (m[4] == null) return { date: `${m[1]}-${m[2]}-${m[3]}`, start: null };
  if (m[7] === 'Z') {
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
    return { date: isoStr(d), start: d.getHours() * 60 + d.getMinutes() };
  }
  return { date: `${m[1]}-${m[2]}-${m[3]}`, start: (+m[4]) * 60 + (+m[5]) };
}
function parseICS(text, dates) {
  const min = isoStr(dates[0]), max = isoStr(dates[dates.length - 1]);
  const set = new Set(dates.map(isoStr));
  const evs = [];
  for (const b of String(text).split(/BEGIN:VEVENT/i).slice(1)) {
    const body = b.split(/END:VEVENT/i)[0];
    let summary = '', start = null, end = null;
    for (const l of body.split(/\r?\n/)) {
      const i = l.indexOf(':');
      if (i < 0) continue;
      const key = l.slice(0, i).split(';')[0].toUpperCase();
      const val = l.slice(i + 1).trim();
      if (key === 'SUMMARY') summary = val;
      else if (key === 'DTSTART') start = icsDateToMin(val);
      else if (key === 'DTEND') end = icsDateToMin(val);
    }
    if (!start || !start.date || start.date < min || start.date > max || !set.has(start.date)) continue;
    const st = start.start != null ? start.start : 7 * 60;
    const en = (end && end.start != null) ? end.start : st + 60;
    evs.push({ dateStr: start.date, title: summary || '(sans titre)', start: st, end: Math.max(en, st + 15), color: 'perso', kind: '', state: null, stateClass: '' });
  }
  return evs.filter(e => e.end > e.start);
}

class TableauDashboard extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.webLinks = this.settings.webLinks || DEFAULT_SETTINGS.webLinks;

    this.registerMarkdownCodeBlockProcessor('emploi-du-temps', (source, el) => {
      // Mobile : pas de Node (Notion/ADE) — le calendrier reste sur PC (Theo 27/12)
      if (Platform.isMobile) { el.empty(); el.createDiv('tbd-muted').setText('Calendrier : disponible sur PC.'); return; }
      el._tbdOffset = el._tbdOffset || 0;
      this.renderCalendar(el, el._tbdOffset).catch(e => { el.empty(); el.createDiv('tbd-empty').setText('Erreur calendrier : ' + e.message); });
    });
    this.registerMarkdownCodeBlockProcessor('dashboard', (source, el) => {
      el._tbdOffset = el._tbdOffset || 0;
      this.renderDashboard(el, el._tbdOffset);
    });

    this.registerView(VIEW_TYPE_DASH, leaf => new DashboardView(leaf, this));

    this.addRibbonIcon('layout-dashboard', 'Tableau de bord', () => this.activateView());

    this.addCommand({
      id: 'open-sidebar',
      name: 'Tableau de bord : ouvrir le panneau',
      callback: () => this.activateView(),
    });
    this.addCommand({
      id: 'open-tab',
      name: 'Tableau de bord : ouvrir dans un onglet',
      callback: () => this.openInTab(),
    });
    this.addCommand({
      id: 'quick-open',
      name: 'Tableau de bord : lanceur rapide (lien ou note)',
      callback: () => new QuickOpenModal(this.app, this).open(),
    });

    this.addSettingTab(new DashSettingTab(this.app, this));
  }

  async saveSettings() { await this.saveData(this.settings); }

  /* --- données --- */
  readPlanning(year, week) {
    if (Platform.isMobile) return null; // pas de Node sur mobile
    try {
      const fs = require('fs');
      const path = require('path');
      const p = path.join(this.settings.planningDir, weekFileName(year, week));
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      return null;
    }
  }

  weekData(offset) {
    const ref = new Date();
    ref.setDate(ref.getDate() + offset * 7);
    const { year, week } = isoWeek(ref);
    const data = this.readPlanning(year, week);
    return { year, week, data, offset };
  }

  dayData(offsetDays) {
    const ref = new Date();
    ref.setDate(ref.getDate() + offsetDays);
    const { year, week } = isoWeek(ref);
    const data = this.readPlanning(year, week);
    return { ref, year, week, data };
  }

  /* --- Notion : accès API --- */
  getToken() { return (this.settings.notionToken || '').trim() || notionTokenFromEnv(); }

  async notionRequest(path, { method = 'GET', body } = {}) {
    if (Platform.isMobile) throw new Error('Notion : indisponible sur mobile');
    // Notion/Cloudflare refuse le client HTTP d'Obsidian (requestUrl -> 401) alors que
    // curl passe : on délègue donc l'appel à curl (plugin desktop = accès Node complet).
    // Le jeton transite par stdin (config curl « -K - »), jamais en ligne de commande.
    const { spawn } = require('child_process');
    const { writeFileSync, unlinkSync, readFileSync } = require('fs');
    const { tmpdir } = require('os');
    const { join } = require('path');
    const q = (s) => JSON.stringify(s);
    const token = (this.getToken() || '').trim();
    const rnd = Date.now() + '-' + Math.random().toString(36).slice(2);
    const bodyFile = join(tmpdir(), 'notion-body-' + rnd + '.bin');
    const dataFile = body !== undefined ? join(tmpdir(), 'notion-data-' + rnd + '.json') : null;
    const cfg = [
      'url = ' + q('https://api.notion.com/v1' + path),
      'request = ' + q(method),
      'header = ' + q('Authorization: Bearer ' + token),
      'header = ' + q('Notion-Version: 2022-06-28'),
      'header = ' + q('Content-Type: application/json'),
      'output = ' + q(bodyFile),
      'write-out = ' + q('%{http_code}'),
      'silent', 'show-error', 'max-time = 20',
    ];
    if (dataFile) {
      writeFileSync(dataFile, JSON.stringify(body), { mode: 0o600 });
      cfg.push('data-binary = ' + q('@' + dataFile));
    }
    const cleanup = () => {
      try { if (dataFile) unlinkSync(dataFile); } catch (e) {}
      try { unlinkSync(bodyFile); } catch (e) {}
    };
    return new Promise((resolve, reject) => {
      const p = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', ['-K', '-']);
      let out = '', err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { cleanup(); reject(e); });
      p.on('close', () => {
        const status = Number((out || '').trim());
        let json = {};
        try { json = JSON.parse(readFileSync(bodyFile, 'utf8') || '{}'); } catch (e) {}
        cleanup();
        if (!status) return reject(new Error(err || 'curl: pas de réponse'));
        if (status < 200 || status >= 300) {
          const e = new Error((json && json.message) || ('Notion ' + status + ' ' + path));
          e.status = status; e.json = json;
          return reject(e);
        }
        resolve(json);
      });
      p.stdin.end(cfg.join('\n'));
    });
  }

  async notionQueryAll(dbId) {
    const out = [];
    let cursor;
    do {
      const body = { page_size: 100 };
      if (cursor) body.start_cursor = cursor;
      const res = await this.notionRequest('/databases/' + dbId + '/query', { method: 'POST', body });
      out.push(...(res.results || []));
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor);
    return out;
  }

  // Contenu de la page Notion (blocs de premier niveau) -> [{type, text}]
  async notionBlocks(pageId) {
    const out = [];
    let cursor;
    do {
      const path = '/blocks/' + pageId + '/children?page_size=100' + (cursor ? '&start_cursor=' + encodeURIComponent(cursor) : '');
      const res = await this.notionRequest(path);
      for (const b of (res.results || [])) {
        const t = blockTextOf(b);
        if (t) out.push({ type: b.type || 'block', text: t });
      }
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor);
    return out;
  }

  // événements Notion (cours + sport) pour les jours affichés ; cache 60 s
  async loadNotionRange(dates) {
    if (!this.getToken()) throw new Error('pas de jeton Notion');
    const key = isoStr(dates[0]) + '..' + isoStr(dates[dates.length - 1]);
    if (this._notionCache && this._notionCache.key === key && Date.now() - this._notionCache.ts < 300000) {
      return this._notionCache.evs;
    }
    const min = key.split('..')[0], max = key.split('..')[1];
    const [cours, sport] = await Promise.all([
      this.notionQueryAll(this.settings.coursesDbId),
      this.notionQueryAll(this.settings.sportDbId),
    ]);
    const evs = [];
    for (const row of cours) {
      const p = row.properties || {};
      const dateObj = (p['Date'] && p['Date'].date) || null;
      const dp = notionDateParts(dateObj && dateObj.start);
      if (!dp || dp.start == null || dp.date < min || dp.date > max) continue;
      const title = richText(p['Nom']);
      const state = p['État '] && p['État '].status && p['État '].status.name;
      const endMin = notionEndMin(dateObj);
      const end = endMin != null && endMin > dp.start ? endMin : dp.start + this.settings.courseDuration;
      evs.push({ pageId: row.id, src: 'cours', dateStr: dp.date, title, start: dp.start, end, color: 'cours', kind: eventKind(title), state: state || null, stateClass: NOTION_STATE_CLASS[state] || '' });
    }
    for (const row of sport) {
      const p = row.properties || {};
      const dateObj = (p['Date'] && p['Date'].date) || null;
      const dp = notionDateParts(dateObj && dateObj.start);
      if (!dp || dp.date < min || dp.date > max) continue;
      const et = ((p['Étiquettes'] || {}).multi_select || []).map(o => o.name);
      const st = dp.start != null ? dp.start : 7 * 60; // sport sans heure -> en tête de colonne
      const endMin = notionEndMin(dateObj);
      const end = dp.start != null && endMin != null && endMin > st ? endMin : st + (dp.start != null ? 90 : 30);
      evs.push({ pageId: row.id, src: 'sport', dateStr: dp.date, title: richText(p['Nom']), start: st, end, color: 'sport', kind: et[0] || '', state: null, stateClass: '' });
    }
    const filtered = evs.filter(e => e.start != null && e.end > e.start);
    this._notionCache = { key, evs: filtered, ts: Date.now() };
    return filtered;
  }

  // secours hors-ligne : planning ADE local
  adeGridEvents(dates) {
    const { year, week } = isoWeek(dates[0]);
    const data = this.readPlanning(year, week);
    if (!data) return [];
    const set = new Set(dates.map(isoStr));
    return filterEvents(data.evenements || [], this.settings.onlyCMTD).map(e => {
      const start = parseHM(e.debut), end = parseHM(e.fin);
      const kind = eventKind(e.titre);
      return { dateStr: e.date, title: e.titre, start, end, kind, color: kind ? 'cours' : 'sport', state: null, stateClass: '' };
    }).filter(e => set.has(e.dateStr) && e.start != null && e.end != null && e.end > e.start);
  }

  // Google Agenda (lecture seule) via flux iCal secret ; cache 5 min
  async loadGoogleEvents(dates) {
    const url = (this.settings.googleIcalUrl || '').trim();
    if (!url) return [];
    const key = isoStr(dates[0]) + '..' + isoStr(dates[dates.length - 1]);
    if (this._googleCache && this._googleCache.key === key && Date.now() - this._googleCache.ts < 300000) return this._googleCache.evs;
    const { requestUrl } = require('obsidian');
    const res = await requestUrl({ url, method: 'GET' });
    if (res.status < 200 || res.status >= 300) throw new Error('Google iCal ' + res.status);
    const evs = parseICS(res.text, dates);
    this._googleCache = { key, evs, ts: Date.now() };
    return evs;
  }

  // clic sur la pastille d'état : cycle + écriture Notion (optimiste, retour arrière si échec)
  async cycleState(ev, el) {
    const idx = NOTION_STATES.indexOf(ev.state);
    const next = NOTION_STATES[(idx + 1) % NOTION_STATES.length];
    const prevState = ev.state, prevClass = ev.stateClass;
    ev.state = next; ev.stateClass = NOTION_STATE_CLASS[next];
    const pill = el && el.querySelector('.tbd-ev-state');
    if (pill) { pill.setText(STATE_SYMBOL[next] || next); pill.className = 'tbd-ev-state tbd-etat-' + ev.stateClass; }
    if (el) { el.classList.remove('tbd-etat-' + prevClass); el.classList.add('tbd-etat-' + ev.stateClass); }
    try {
      await this.notionRequest('/pages/' + ev.pageId, { method: 'PATCH', body: { properties: { 'État ': { status: { name: next } } } } });
    } catch (e) {
      ev.state = prevState; ev.stateClass = prevClass;
      if (pill) { pill.setText(STATE_SYMBOL[prevState] || prevState); pill.className = 'tbd-ev-state tbd-etat-' + prevClass; }
      if (el) { el.classList.remove('tbd-etat-' + ev.stateClass); el.classList.add('tbd-etat-' + prevClass); }
    }
  }

  // clic sur un événement -> fiche détail (+ édition état/note si page Notion)
  openEventModal(ev) {
    const modal = new Modal(this.app);
    modal.titleEl.setText(ev.title || 'Événement');
    const c = modal.contentEl;
    const srcLabel = ev.src === 'cours' ? 'Cours · Notion' : ev.src === 'sport' ? 'Sport · Notion' : ev.color === 'perso' ? 'Google Agenda' : 'ADE';
    c.createDiv('tbd-modal-meta').setText(`${srcLabel} · ${ev.dateStr} · ${hmToLabel(ev.start)} – ${hmToLabel(ev.end)}`);
    if (ev.state) {
      const row = c.createDiv('tbd-modal-state');
      row.createSpan({ text: 'État : ', cls: 'tbd-modal-label' });
      const sym = row.createSpan({ text: `${STATE_SYMBOL[ev.state] || ev.state} ${ev.state}`, cls: 'tbd-ev-state tbd-etat-' + ev.stateClass });
      if (ev.pageId) {
        const btn = row.createEl('button', { text: 'Changer', cls: 'tbd-modal-btn' });
        btn.addEventListener('click', async () => {
          const next = NOTION_STATES[(NOTION_STATES.indexOf(ev.state) + 1) % NOTION_STATES.length];
          try {
            await this.notionRequest('/pages/' + ev.pageId, { method: 'PATCH', body: { properties: { 'État ': { status: { name: next } } } } });
            ev.state = next; ev.stateClass = NOTION_STATE_CLASS[next];
            sym.setText(`${STATE_SYMBOL[next] || next} ${next}`); sym.className = 'tbd-ev-state tbd-etat-' + ev.stateClass;
            new Notice('État → ' + next);
          } catch (e) { new Notice('Notion indisponible : ' + e.message); }
        });
      }
    }
    if (ev.pageId) {
      // Contenu de la page Notion (blocs) — lecture seule
      c.createEl('h4', { text: 'Contenu de la page Notion' });
      const bodyEl = c.createDiv('tbd-modal-body');
      const renderBlocks = (blocks) => {
        bodyEl.empty();
        if (!blocks.length) { bodyEl.createDiv('tbd-modal-ro').setText('(page vide)'); return; }
        for (const bl of blocks) bodyEl.createDiv('tbd-modal-block tbd-modal-block-' + bl.type).setText(bl.text);
      };
      bodyEl.setText('Chargement…');
      this.notionBlocks(ev.pageId).then(renderBlocks).catch(e => { bodyEl.empty(); bodyEl.createDiv('tbd-modal-ro').setText('Contenu indisponible : ' + e.message); });
      // Ajouter un commentaire : on ACCLANTE un paragraphe à la suite — la page existante n'est pas écrasée
      c.createEl('h4', { text: 'Ajouter un commentaire' });
      const ta = c.createEl('textarea', { cls: 'tbd-modal-note' });
      ta.setAttribute('rows', '3');
      ta.setAttribute('placeholder', 'Ton commentaire → ajouté à la suite de la page (rien ne sera écrasé)');
      const add = c.createEl('button', { text: 'Ajouter à Notion', cls: 'tbd-modal-btn' });
      add.addEventListener('click', async () => {
        const v = ta.value.trim();
        if (!v) { new Notice('Commentaire vide'); return; }
        try {
          await this.notionRequest('/blocks/' + ev.pageId + '/children', { method: 'PATCH', body: { children: [{ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: v } }] } }] } });
          new Notice('Commentaire ajouté ✓'); ta.value = '';
          this.notionBlocks(ev.pageId).then(renderBlocks).catch(() => {});
        } catch (e) { new Notice('Échec : ' + e.message); }
      });
    } else {
      c.createDiv('tbd-modal-ro').setText('Événement ADE/Google — lecture seule (pas de page Notion à modifier).');
    }
    modal.open();
  }

  /* --- rendu calendrier (grille horaire, vue semaine/jour) --- */
  async renderCalendar(container, offset) {
    const mode = container._tbdMode || 'week';
    container.empty();
    const wrap = container.createDiv('tbd-cal');

    const nav = wrap.createDiv('tbd-cal-nav');
    const prev = nav.createEl('button', { text: '‹', cls: 'tbd-nav-btn' });
    const label = nav.createDiv('tbd-cal-label');
    const next = nav.createEl('button', { text: '›', cls: 'tbd-nav-btn' });
    const modeBtn = nav.createEl('button', { text: mode === 'week' ? 'Jour' : 'Semaine', cls: 'tbd-nav-btn tbd-mode-btn', attr: { title: 'Basculer vue semaine / jour' } });
    const refreshBtn = nav.createEl('button', { text: '↻', cls: 'tbd-nav-btn', attr: { title: 'Recharger depuis Notion' } });

    const rerender = (o, m) => { container._tbdOffset = o; if (m) container._tbdMode = m; this.renderCalendar(container, o); };
    prev.addEventListener('click', () => rerender(offset - 1));
    next.addEventListener('click', () => rerender(offset + 1));
    modeBtn.addEventListener('click', () => rerender(offset, mode === 'week' ? 'day' : 'week'));
    refreshBtn.addEventListener('click', () => { this._notionCache = null; this._googleCache = null; this.renderCalendar(container, offset); });

    let dates;
    if (mode === 'day') {
      const ref = new Date(); ref.setDate(ref.getDate() + offset);
      dates = [ref];
      label.empty();
      const strong = label.createEl('span', { cls: 'tbd-cal-title' });
      strong.setText(offset === 0 ? 'Aujourd’hui' : fmtDayShort(ref));
      label.createSpan({ text: ` · ${ref.getDate()} ${MONTHS[ref.getMonth()]} ${ref.getFullYear()}`, cls: 'tbd-cal-range' });
    } else {
      const wd = this.weekData(offset);
      const monday = (wd.data && wd.data.du) ? wd.data.du : isoMondayFallback(wd.year, wd.week);
      dates = weekDatesFromMonday(monday);
      label.empty();
      const strong = label.createEl('span', { cls: 'tbd-cal-title' });
      strong.setText(offset === 0 ? 'Semaine en cours' : `Semaine ${wd.week}`);
      label.createSpan({ text: ` · ${fmtRangeLabel(dates)}`, cls: 'tbd-cal-range' });
    }

    const loading = wrap.createDiv('tbd-empty');
    loading.setText('Chargement…');
    let gridEvents, srcNote;
    try {
      gridEvents = await this.loadNotionRange(dates);
      srcNote = 'Notion';
    } catch (e) {
      gridEvents = this.adeGridEvents(dates);
      srcNote = 'ADE (secours — Notion : ' + (e && e.message ? e.message : e) + ')';
    }
    try {
      const g = await this.loadGoogleEvents(dates);
      if (g.length) { gridEvents = gridEvents.concat(g); srcNote += ' + Google'; }
    } catch (e) { /* Google indisponible : on ignore */ }
    loading.remove();
    label.createSpan({ text: ` · ${srcNote}`, cls: 'tbd-cal-src' });
    renderWeekGrid(wrap, gridEvents, dates, {
      mode, today: todayStr(), colorMode: this.settings.blockColorMode,
      onCycleState: (ev, el) => this.cycleState(ev, el),
      onOpenEvent: (ev) => this.openEventModal(ev),
    });
    if (!gridEvents.length) wrap.createDiv('tbd-empty').setText('Aucun événement cette semaine (Notion et ADE vides).');
  }

  /* --- rendu dashboard complet (bloc + sidebar) --- */
  async renderDashboard(container, offset) {
    container.empty();
    const root = container.createDiv('tbd-dash');

    // Notes principales (1re ligne de titre de la note des listes : « ## [[Note A]] / [[Note B]] … »)
    const noteNames = await this.mainNoteLinks();
    if (noteNames.length) {
      const notesSec = root.createDiv('tbd-sec');
      notesSec.createDiv('tbd-sec-head').setText('📌 Mes notes');
      const noteRow = notesSec.createDiv('tbd-links');
      for (const name of noteNames) {
        const chip = noteRow.createEl('button', { cls: 'tbd-chip', text: name });
        chip.addEventListener('click', () => this.openNoteByName(name));
      }
    }

    // Liens web — PC uniquement : sur mobile Theo a les applis natives (27/12)
    if (!Platform.isMobile) {
      const linksSec = root.createDiv('tbd-sec');
      linksSec.createDiv('tbd-sec-head').setText('🔗 Liens');
      const row = linksSec.createDiv('tbd-links');
      for (const l of (this.settings.webLinks || [])) {
        const chip = row.createEl('button', { cls: 'tbd-chip', text: l.name });
        chip.addEventListener('click', () => window.open(l.url, '_blank'));
      }
    }

    // Pomodoro — graphe hebdomadaire (records du plugin pomodoro-custom, lecture seule)
    const pomoSec = root.createDiv('tbd-sec');
    await this.renderPomoSection(pomoSec);

    // Calendrier de la semaine — PC uniquement (Notion/ADE exigent Node).
    // Sur mobile le dashboard reste « Mes notes + Liens + Pomodoro » (Theo 27/12).
    if (!Platform.isMobile) {
      const calSec = root.createDiv('tbd-sec');
      const calHost = calSec.createDiv('tbd-cal-host');
      calHost._tbdOffset = offset || 0;
      this.renderCalendar(calHost, calHost._tbdOffset).catch(() => {});
    }
  }

  // Noms des liens wiki de la 1re ligne de titre d'une note (ceux affichés en « Mes notes »)
  async mainNoteLinks() {
    try {
      const file = this.app.vault.getAbstractFileByPath(this.settings.listNote);
      if (!file) return [];
      const text = await this.app.vault.read(file);
      // La ligne source peut être encadrée de %%…%% (invisible en lecture) : on les retire avant de chercher
      const line = text.split('\n').map(l => l.replace(/%%/g, '')).find(l => /^\s*#{1,6}\s/.test(l)) || '';
      const out = [];
      const re = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
      let m;
      while ((m = re.exec(line))) out.push(m[1].trim());
      // Aucune ligne-titre dans la note (bloc %% retiré) : on retombe sur la liste par défaut
      if (!out.length) return ['Cours L1', 'Divertissement', 'Projets et objectifs', 'Notes journalières', 'Questions diverses.base'];
      return out;
    } catch (e) { return []; }
  }

  // Graphe hebdomadaire du plugin pomodoro-custom — même convention « Révision » unifiée
  // (records en racine du vault : count par jour + entrées chrono-*). Lecture seule, jamais d'écriture.
  async renderPomoSection(host) {
    host.empty();
    host.createDiv('tbd-sec-head').setText('🍅 Pomodoro');
    let days = null;
    try {
      const raw = await this.app.vault.adapter.read('pomodoro-records.json');
      const data = JSON.parse(raw);
      const pp = this.app.plugins && this.app.plugins.plugins ? this.app.plugins.plugins['pomodoro-custom'] : null;
      const pomoMin = (pp && pp.settings && pp.settings.pomodoroMinutes) || 25;
      const off = this._pomoWeekOffset || 0;
      const monday = new Date(); monday.setHours(0, 0, 0, 0);
      monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7) + off * 7);
      days = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(monday); d.setDate(d.getDate() + i);
        const key = isoStr(d);
        const rec = data[key];
        const count = rec && rec.count ? rec.count : 0;
        let chronoMin = 0;
        for (const k of Object.keys(data)) {
          const c = data[k];
          if (k.startsWith('chrono-') && c && c.day === key) chronoMin += c.min || 0;
        }
        days.push({ date: d, count, totalMin: count * pomoMin + chronoMin });
      }
    } catch (e) { days = null; }
    if (!days) { host.createDiv('tbd-muted').setText('Suivi pomodoro indisponible'); return; }

    // Navigateur de semaine (même interaction que le plugin pomodoro)
    const nav = host.createDiv('tbd-cal-nav');
    const prev = nav.createEl('button', { text: '‹', cls: 'tbd-nav-btn' });
    const label = nav.createDiv('tbd-cal-label');
    label.setText(fmtRangeLabel(days.map(d => d.date)));
    const next = nav.createEl('button', { text: '›', cls: 'tbd-nav-btn' });
    const todayBtn = nav.createEl('button', { text: 'Aujourd\u2019hui', cls: 'tbd-mini-btn' });
    const go = (o) => { this._pomoWeekOffset = o; this.renderPomoSection(host); };
    prev.addEventListener('click', () => go((this._pomoWeekOffset || 0) - 1));
    next.addEventListener('click', () => { if ((this._pomoWeekOffset || 0) < 0) go((this._pomoWeekOffset || 0) + 1); });
    todayBtn.addEventListener('click', () => go(0));
    // Rafraîchissement discret du suivi : relit pomodoro-records.json et redessine la section,
    // sans avoir à rouvrir la note (le bloc ```dashboard ne se redessine qu'à l'ouverture).
    const refreshBtn = nav.createEl('button', { text: '↻', cls: 'tbd-nav-btn', attr: { title: 'Rafraîchir le suivi de révision' } });
    refreshBtn.addEventListener('click', () => { this.renderPomoSection(host); new Notice('Suivi de révision actualisé'); });

    // Graphique : barres à l'échelle du temps de révision total de la semaine
    const maxMin = Math.max(1, ...days.map(x => x.totalMin));
    const todayKey = isoStr(new Date());
    const grid = host.createDiv('tbd-pomo-grid');
    days.forEach((day) => {
      const col = grid.createDiv('tbd-pomo-col');
      if (day.totalMin === 0) col.addClass('tbd-pomo-col-empty');
      if (isoStr(day.date) === todayKey) col.addClass('tbd-pomo-col-today');
      const barWrap = col.createDiv('tbd-pomo-bar-wrap');
      const bar = barWrap.createDiv('tbd-pomo-bar');
      const pct = Math.round((day.totalMin / maxMin) * 100);
      bar.style.height = (day.totalMin > 0 ? Math.max(8, pct) : 0) + '%';
      bar.setAttribute('aria-label', day.totalMin > 0
        ? `${fmtHM(day.totalMin)} de révision · ${day.count} pomodoro${day.count > 1 ? 's' : ''}`
        : 'Aucune révision');
      // Le chiffre sous la barre reste le nombre de pomodoros
      col.createDiv({ cls: 'tbd-pomo-count', text: String(day.count) });
      col.createDiv({ cls: 'tbd-pomo-label', text: FR_DAYS[day.date.getDay()] });
    });

    const totalPomo = days.reduce((a, d) => a + d.count, 0);
    const totalMin = days.reduce((a, d) => a + d.totalMin, 0);
    const parts = [];
    if (totalPomo > 0) parts.push(`${totalPomo} pomodoro${totalPomo > 1 ? 's' : ''}`);
    if (totalMin > 0) parts.push(`Révision : ${fmtHM(totalMin)}`);
    host.createDiv('tbd-pomo-legend').setText(parts.length ? `Semaine · ${parts.join(' · ')}` : 'Semaine · aucune révision');
  }

  // Ouvre une note par son nom de lien wiki ([[Cours L1]], [[Questions diverses.base]]…)
  // → toujours dans un nouvel onglet du premier plan ; le dashboard reste où il est.
  openNoteByName(name) {
    const noExt = name.replace(/\.(md|base|canvas)$/i, '');
    let f = this.app.vault.getAbstractFileByPath(noExt + '.md');
    if (!f) {
      f = this.app.vault.getFiles().find(x => {
        const p = x.path.replace(/\.[^.]+$/, '');
        return x.basename === noExt || p === noExt || x.path === name;
      });
    }
    if (!f) { new Notice('Note introuvable : ' + name); return; }
    const existing = this.app.workspace.getLeavesOfType('file')
      .find(l => l.view && l.view.file && l.view.file.path === f.path);
    if (existing) { this.app.workspace.revealLeaf(existing); return; }
    const leaf = this.app.workspace.getLeaf('tab');
    leaf.openFile(f);
  }

  async activateView() {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_DASH);
    if (existing.length) {
      this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    this.app.workspace.getRightLeaf(false).setViewState({ type: VIEW_TYPE_DASH, active: true });
    this.app.workspace.revealLeaf(this.app.workspace.getLeavesOfType(VIEW_TYPE_DASH)[0]);
  }

  async openInTab() {
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE_DASH, active: true });
    this.app.workspace.revealLeaf(leaf);
  }
}

function isoMondayFallback(year, week) {
  // lundi de la semaine ISO : 4 janvier est toujours dans la semaine 1
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const dayNum = jan4.getUTCDay() || 7;
  const mondayW1 = new Date(jan4);
  mondayW1.setUTCDate(jan4.getUTCDate() - (dayNum - 1));
  const monday = new Date(mondayW1);
  monday.setUTCDate(mondayW1.getUTCDate() + (week - 1) * 7);
  return `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
}

/* ---------------- vue sidebar ---------------- */

class DashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }
  getViewType() { return VIEW_TYPE_DASH; }
  getDisplayText() { return 'Tableau de bord'; }
  getIcon() { return 'layout-dashboard'; }
  async onOpen() {
    this._offset = 0;
    await this.rerender();
  }
  async rerender() {
    const c = this.containerEl.children[1];
    c.empty();
    const head = c.createDiv('tbd-view-head');
    head.createSpan({ text: 'Tableau de bord', cls: 'tbd-view-title' });
    const btn = head.createEl('button', { cls: 'tbd-mini-btn', text: '↻' });
    btn.addEventListener('click', () => this.rerender());
    const body = c.createDiv('tbd-view-body');
    await this.plugin.renderDashboard(body, this._offset);
    body.addEventListener('tbd-nav', (e) => { this._offset = e.detail; this.rerender(); });
  }
  async onClose() { /* nothing */ }
}

/* ---------------- lanceur rapide ---------------- */

class QuickOpenModal extends SuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.setPlaceholder('Tape un lien (Notion, Tasks…) ou le nom d\'une note…');
  }
  getItems(query) {
    const q = norm(query.trim());
    // Mobile : pas de liens web (applis natives de Theo) — notes uniquement
    const web = Platform.isMobile ? [] : (this.plugin.settings.webLinks || []).map(l => ({ kind: 'web', label: l.name, url: l.url }));
    const notes = this.app.vault.getFiles()
      .filter(f => !f.path.startsWith('.') && f.extension === 'md')
      .map(f => ({ kind: 'note', label: f.basename, file: f }));
    const all = [...web, ...notes];
    if (!q) return all.slice(0, 30);
    const starts = [], contains = [];
    for (const it of all) {
      const n = norm(it.label);
      if (n.startsWith(q)) starts.push(it);
      else if (n.includes(q)) contains.push(it);
    }
    return [...starts, ...contains].slice(0, 30);
  }
  renderItem(item, el) {
    el.createSpan({ text: item.kind === 'web' ? '🔗 ' : '📄 ', cls: 'tbd-qo-icon' });
    el.createSpan({ text: item.label });
    if (item.kind === 'web') el.createSpan({ text: '  lien web', cls: 'tbd-qo-hint' });
  }
  onChooseItem(item) {
    if (item.kind === 'web') window.open(item.url, '_blank');
    else this.app.workspace.getLeaf(false).openFile(item.file);
  }
}

/* ---------------- réglages ---------------- */

class DashSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Tableau de bord' });

    new Setting(containerEl)
      .setName('Dossier des plannings ADE')
      .setDesc('Chemin absolu vers les JSON hebdomadaires (2026-W51.json…).')
      .addText(t => t.setValue(this.plugin.settings.planningDir)
        .onChange(async v => { this.plugin.settings.planningDir = v.trim(); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Note source (Mes notes)')
      .setDesc('Chemin (relatif au vault) de la note dont la 1re ligne de titre donne les liens « Mes notes » du tableau de bord.')
      .addText(t => t.setValue(this.settings.listNote)
        .onChange(async v => { this.settings.listNote = v.trim(); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Cours CM/TD uniquement')
      .setDesc('Masquer musculation libre, entraînements et autres créneaux dans le calendrier.')
      .addToggle(t => t.setValue(this.plugin.settings.onlyCMTD)
        .onChange(async v => { this.plugin.settings.onlyCMTD = v; await this.plugin.saveSettings(); }));

    containerEl.createEl('h3', { text: 'Notion (cours + sport)' });
    new Setting(containerEl)
      .setName('Jeton API')
      .setDesc('Laisser vide pour réutiliser la clé Hermes (~/.hermes/.env).')
      .addText(t => t.setPlaceholder('(défaut : clé Hermes)').setValue(this.plugin.settings.notionToken)
        .onChange(async v => { this.plugin.settings.notionToken = v.trim(); await this.plugin.saveSettings(); }));
    new Setting(containerEl)
      .setName('Couleur des blocs')
      .setDesc('Source : bleu/vert/rouge + pastille d’état. État : la case prend la couleur de son état.')
      .addDropdown(d => d.addOption('source', 'Par source (défaut)').addOption('etat', 'Par état')
        .setValue(this.plugin.settings.blockColorMode)
        .onChange(async v => { this.plugin.settings.blockColorMode = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl)
      .setName('Durée des cours (minutes)')
      .setDesc('Utilisée quand la date Notion n’a pas d’heure de fin.')
      .addText(t => t.setValue(String(this.plugin.settings.courseDuration))
        .onChange(async v => { this.plugin.settings.courseDuration = parseInt(v, 10) || 120; await this.plugin.saveSettings(); }));
    new Setting(containerEl)
      .setName('Identifiants des bases Notion')
      .setDesc('Emploi du temps Scolaire + SPORT (IDs par défaut pré-remplis).')
      .addText(t => t.setPlaceholder('Base cours').setValue(this.plugin.settings.coursesDbId)
        .onChange(async v => { this.plugin.settings.coursesDbId = v.trim(); await this.plugin.saveSettings(); }))
      .addText(t => t.setPlaceholder('Base sport').setValue(this.plugin.settings.sportDbId)
        .onChange(async v => { this.plugin.settings.sportDbId = v.trim(); await this.plugin.saveSettings(); }));

    containerEl.createEl('h3', { text: 'Google Agenda' });
    new Setting(containerEl)
      .setName('Adresse secrète iCal')
      .setDesc('Flux iCal (lecture seule) de ton calendrier Google. Vide = désactivé.')
      .addText(t => t.setPlaceholder('https://calendar.google.com/calendar/ical/…/basic.ics').setValue(this.plugin.settings.googleIcalUrl)
        .onChange(async v => { this.plugin.settings.googleIcalUrl = v.trim(); this.plugin._googleCache = null; await this.plugin.saveSettings(); }));

    containerEl.createEl('h3', { text: 'Liens web' });
    const renderLinks = () => {
      linkHolder.empty();
      this.plugin.settings.webLinks.forEach((l, i) => {
        new Setting(linkHolder)
          .addText(t => t.setPlaceholder('Nom').setValue(l.name)
            .onChange(async v => { l.name = v; await this.plugin.saveSettings(); renderLabels(); }))
          .addText(t => t.setPlaceholder('URL').setValue(l.url)
            .onChange(async v => { l.url = v; await this.plugin.saveSettings(); }))
          .addExtraButton(b => b.setIcon('trash').setTooltip('Supprimer')
            .onClick(async () => { this.plugin.settings.webLinks.splice(i, 1); await this.plugin.saveSettings(); renderLinks(); }));
      });
    };
    const linkHolder = containerEl.createDiv();
    renderLinks();
    new Setting(containerEl)
      .addButton(b => b.setButtonText('Ajouter un lien').onClick(async () => {
        this.plugin.settings.webLinks.push({ name: 'Nouveau', url: 'https://' });
        await this.plugin.saveSettings();
        renderLinks();
      }));
    const renderLabels = () => { /* les champs texte portent déjà les valeurs */ };
  }
}

module.exports = TableauDashboard;
module.exports.default = TableauDashboard;
module.exports.__test = { DashboardView, QuickOpenModal, DashSettingTab };
module.exports.__helpers = { pad2, isoWeek, weekFileName, parseDetail, eventKind, isCoursCMTD, filterEvents, groupByDate, weekDatesFromMonday, norm, fmtRangeLabel, isoMondayFallback, DEFAULT_SETTINGS, parseHM, hmToLabel, layoutDay, isoStr, isWeekend, renderWeekGrid, notionDateParts, notionEndMin, richText, NOTION_STATES, NOTION_STATE_CLASS, STATE_SYMBOL, notionTokenFromEnv, icsDateToMin, parseICS };