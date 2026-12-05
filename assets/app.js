/* =====================================================================
   TORNEO DI TENNIS - logica condivisa (singolo, numero di giocatori variabile)
   - index.html  (window.APP_MODE = 'public') : sola lettura
   - admin.html  (window.APP_MODE = 'admin')  : modifica + salvataggio su GitHub
   I dati sono in data/torneo.json (database JSON nel repository).
   Regole:
   - Gironi all'italiana da 3-4 giocatori (5 solo se i giocatori sono 5), set al meglio dei 4 game
   - Tutti i giocatori entrano nel tabellone a eliminazione diretta (bye alle prime teste di serie)
   - Tabellone: set al meglio dei 6 game, tie break sul 6 pari
   ===================================================================== */

const CONFIG = {
  owner: 'Ortigia',
  repo: 'torneo-tennis',
  branch: 'main',
  dataPath: 'data/torneo.json',
  logPath: 'data/log.json',
  refreshMs: 60000
};

const IS_ADMIN = window.APP_MODE === 'admin';
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 104;

const ROUND_NAMES = {
  2: 'Finale', 4: 'Semifinali', 8: 'Quarti di finale', 16: 'Ottavi di finale',
  32: 'Sedicesimi di finale', 64: 'Trentaduesimi di finale', 128: 'Sessantaquattresimi di finale'
};
const ROUND_SHORT = {
  2: 'Finale', 4: 'Semifinale', 8: 'Quarto', 16: 'Ottavo',
  32: 'Sedicesimo', 64: 'Trentaduesimo', 128: 'Sessantaquattresimo'
};

const DEFAULT_CONFIG = { campi: 3, slotMin: 25, start: '09:00', giorni: 1 };

const DEFAULT_NAMES = Array.from({ length: 16 }, (_, i) => 'Giocatore ' + (i + 1));

/* ---------------------------------------------------------------------
   Utilità
   --------------------------------------------------------------------- */
const clone = o => JSON.parse(JSON.stringify(o));

function esc(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let state = null;
let shellReady = false;
const pendingActions = []; // azioni speciali (rimescola, reset, ...) da scrivere nello storico

function logAction(text) { pendingActions.push(text); }

// Notifica la pagina admin che lo stato è cambiato (la pagina pubblica non la definisce)
function touch() {
  if (typeof onStateChanged === 'function') onStateChanged();
}

function groupKeys() { return Object.keys(state.groups); }
function groupLetter(i) { return String.fromCharCode(65 + i); }
function totalPlayers() { return groupKeys().reduce((n, k) => n + state.groups[k].players.length, 0); }

/* ---------------------------------------------------------------------
   Generazione torneo: gironi e tabellone per N giocatori
   --------------------------------------------------------------------- */
// Gironi da 3-4 giocatori, il minor numero di gironi possibile
function groupSizes(N) {
  let G = Math.ceil(N / 4);
  while (G > 1 && Math.floor(N / G) < 3) G--;
  const base = Math.floor(N / G), rem = N % G;
  return Array.from({ length: G }, (_, i) => (i < rem ? base + 1 : base));
}

// Distribuzione nei gironi: sorteggio casuale oppure "a serpentina" seguendo l'ordine dell'elenco (ranking)
function distribute(names, sizes, seeded) {
  const G = sizes.length;
  const groups = sizes.map(() => []);
  if (!seeded) {
    const list = shuffle(names);
    let p = 0;
    sizes.forEach((s, i) => { groups[i] = list.slice(p, p + s); p += s; });
    return groups;
  }
  let i = 0, dir = 1;
  const step = () => {
    i += dir;
    if (i >= G) { dir = -1; i = G - 1; }
    else if (i < 0) { dir = 1; i = 0; }
  };
  names.forEach(n => {
    let guard = 0;
    while (groups[i].length >= sizes[i] && guard++ < G * 2) step();
    groups[i].push(n);
    step();
  });
  return groups;
}

// Girone all'italiana (metodo del cerchio)
function roundRobin(n, prefix) {
  const ids = [...Array(n).keys()];
  if (n % 2) ids.push(null);
  const m = ids.length;
  const out = [];
  let arr = ids.slice();
  let c = 0;
  for (let r = 0; r < m - 1; r++) {
    for (let i = 0; i < m / 2; i++) {
      const a = arr[i], b = arr[m - 1 - i];
      if (a !== null && b !== null) {
        c++;
        out.push({ id: prefix + c, turn: 'T' + (r + 1), p1: Math.min(a, b), p2: Math.max(a, b), s1: '', s2: '' });
      }
    }
    arr = [arr[0], arr[m - 1], ...arr.slice(1, m - 1)];
  }
  return out;
}

// Ordine standard delle teste di serie in un tabellone da B posti (1 e 2 si incontrano solo in finale)
function seedOrder(B) {
  let o = [1];
  while (o.length < B) {
    const n = o.length * 2;
    o = o.flatMap(s => [s, n + 1 - s]);
  }
  return o;
}

// Tabellone a eliminazione per N giocatori (segnaposto "Seed #k" finché non si genera dai gironi)
function buildKO(N) {
  let B = 2;
  while (B < N) B *= 2;
  const byes = B - N;
  const order = seedOrder(B);
  const rounds = [];
  let size = B, r = 0;
  while (size >= 2) {
    const count = size / 2;
    const first = r === 0;
    const preliminary = first && byes > 0;
    const title = preliminary ? 'Turno preliminare' : ROUND_NAMES[size];
    const shortName = preliminary ? 'Prelim.' : ROUND_SHORT[size];
    const matches = [];
    for (let i = 0; i < count; i++) {
      const m = {
        id: 'r' + (r + 1) + '-' + (i + 1),
        short: count === 1 ? shortName : shortName + ' ' + (i + 1),
        label: '', t1: '', t2: '', s1: '', s2: ''
      };
      if (first) {
        const a = order[2 * i], b = order[2 * i + 1];
        m.seeds = [a, b];
        if (b > N) { m.bye = true; m.t1 = 'Seed #' + a; m.t2 = 'BYE'; }
        else { m.t1 = 'Seed #' + a; m.t2 = 'Seed #' + b; }
      }
      matches.push(m);
    }
    rounds.push({ key: 'r' + (r + 1), title, matches });
    size /= 2;
    r++;
  }
  const ko = { size: B, byes, rounds };
  if (rounds.length >= 2) {
    const sf = rounds[rounds.length - 2].matches;
    ko.third = {
      id: 'third', short: 'Finale 3°/4°', label: '🥉 Finale 3°/4° posto',
      t1: 'Perd. ' + sf[0].short, t2: 'Perd. ' + sf[1].short, s1: '', s2: ''
    };
  }
  rounds[rounds.length - 1].matches[0].label = '🏆 Finale 1°/2° posto';
  applyKOLabels(ko);
  return ko;
}

function applyKOLabels(ko) {
  ko.rounds.forEach((r, ri) => {
    r.matches.forEach(m => {
      if (ri === ko.rounds.length - 1) return; // la finale ha già il suo titolo
      m.label = m.short + (m.seeds ? ' (#' + m.seeds[0] + ' vs #' + m.seeds[1] + ')' : '');
    });
  });
}

function makeTournament(names, cfg, seeded) {
  const sizes = groupSizes(names.length);
  const parts = distribute(names, sizes, seeded);
  const groups = {};
  parts.forEach((pl, i) => {
    const k = groupLetter(i);
    groups[k] = { name: 'Girone ' + k, players: pl, matches: roundRobin(pl.length, k) };
  });
  return {
    meta: { revision: 0, updatedAt: null, updatedBy: null },
    config: Object.assign({}, DEFAULT_CONFIG, cfg || {}),
    groups,
    ko: buildKO(names.length)
  };
}

const defaultState = makeTournament(DEFAULT_NAMES, DEFAULT_CONFIG, false);

function isCurrentFormat(s) {
  return !!(s && s.config && s.groups && s.ko && Array.isArray(s.ko.rounds));
}

function describeStructure(N) {
  const sizes = groupSizes(N);
  const count = {};
  sizes.forEach(s => { count[s] = (count[s] || 0) + 1; });
  const parts = Object.keys(count).sort((a, b) => b - a).map(s => count[s] + ' da ' + s);
  let B = 2;
  while (B < N) B *= 2;
  const byes = B - N;
  const groupMatches = sizes.reduce((n, s) => n + s * (s - 1) / 2, 0);
  return { sizes, text: parts.join(', '), G: sizes.length, B, byes, played: B / 2 - byes, groupMatches };
}

function cfgText(cfg) {
  return cfg.campi + (cfg.campi === 1 ? ' campo' : ' campi') + " · slot " + cfg.slotMin + "' · inizio " + cfg.start +
    ' · ' + cfg.giorni + (cfg.giorni === 1 ? ' giorno' : ' giorni');
}

/* ---------------------------------------------------------------------
   Struttura pagina (generata via JS, uguale per pubblico e admin)
   --------------------------------------------------------------------- */
function renderShell() {
  const actions = IS_ADMIN
    ? `<button class="btn-ball" id="btnSave" onclick="adminSave()" disabled>💾 Salva</button>
       <button class="btn-light" onclick="adminReload()">↩️ Annulla modifiche</button>
       <button class="btn-light" onclick="reshufflePlayers()">🔀 Rimescola</button>
       <button class="btn-light" onclick="document.getElementById('importFile').click()">📂 Importa</button>
       <input type="file" id="importFile" accept=".json" style="display:none" onchange="importJSON(event)">
       <button class="btn-light" onclick="exportJSON()">⬇️ Esporta</button>
       <button class="btn-danger" onclick="resetResults()">🧽 Azzera risultati</button>
       <button class="btn-light" onclick="adminLogout()">🚪 Esci</button>`
    : `<button class="btn-light" onclick="exportJSON()">💾 Esporta JSON</button>
       <button class="btn-light" onclick="window.print()">🖨️ Stampa</button>`;

  const tabs = [
    ['groups', '🎾 1. Gironi & Classifiche'],
    ['schedule', '📅 2. Orari & Campi'],
    ['bracket', '🏆 3. Tabellone a eliminazione']
  ];
  if (IS_ADMIN) { tabs.push(['log', '🧾 4. Storico modifiche']); tabs.push(['setup', '🆕 5. Nuovo torneo']); }

  const tabsHtml = tabs.map(([k, label], i) =>
    `<div class="tab${i === 0 ? ' active' : ''}" data-tab="${k}" onclick="switchTab('${k}', this)"><span>${label}</span></div>`
  ).join('');

  const configControl = IS_ADMIN
    ? `<div class="filters cfg-row">
         <label>Campi <input type="number" id="cfgCampi" min="1" max="12" onchange="changeConfig()"></label>
         <label>Slot (min) <input type="number" id="cfgSlot" min="5" max="180" onchange="changeConfig()"></label>
         <label>Inizio <input type="time" id="cfgStart" onchange="changeConfig()"></label>
         <label>Giorni
           <select id="cfgGiorni" onchange="changeConfig()">
             <option value="1">1</option><option value="2">2</option><option value="3">3</option>
           </select>
         </label>
       </div>`
    : `<div class="filters"><span class="rule-pill" id="formatLabel"></span></div>`;

  const statusBar = IS_ADMIN
    ? `<div class="admin-bar" id="adminBar"></div>`
    : `<div class="readonly-bar">👁️ Tabellone in sola lettura · <span id="lastUpdate"></span></div>`;

  const logSection = IS_ADMIN
    ? `<div id="sec-log" class="section">
         <div class="filters">
           <input type="text" id="logFilter" placeholder="Filtra (giocatore, girone, utente…)" oninput="drawLog()" style="max-width:320px">
           <select id="logTipo" onchange="drawLog()">
             <option value="ALL">Tutti i tipi</option>
             <option value="risultato">Risultati</option>
             <option value="nome">Nomi giocatori</option>
             <option value="formato">Calendario</option>
             <option value="azione">Azioni (nuovo torneo, rimescola…)</option>
           </select>
           <button class="btn-clay" onclick="renderLog()">🔄 Ricarica storico</button>
         </div>
         <div id="logContainer"></div>
       </div>
       <div id="sec-setup" class="section">
         <div class="card setup-card">
           <h2><span class="card-title-left"><span>🆕 Nuovo torneo</span></span></h2>
           <p class="hint">Sostituisce gironi, risultati e tabellone attuali. Le modifiche diventano pubbliche solo dopo aver premuto <strong>Salva</strong>.</p>
           <label class="lbl" for="setupNames">Elenco giocatori (uno per riga)</label>
           <textarea id="setupNames" rows="12" placeholder="ROSSI M.&#10;BIANCHI L.&#10;…" oninput="updateSetupPreview()"></textarea>
           <div class="setup-row">
             <button class="btn-clay" onclick="document.getElementById('setupExcel').click()">📊 Carica da Excel / CSV</button>
             <input type="file" id="setupExcel" accept=".xlsx,.xls,.csv" style="display:none" onchange="loadExcelNames(event)">
           </div>
           <label class="setup-chk"><input type="checkbox" id="setupSeeded" onchange="updateSetupPreview()">
             <span>Usa l'ordine dell'elenco come ranking iniziale: i giocatori sono distribuiti nei gironi dalle teste di serie in giù. Se non selezionato, sorteggio casuale.</span></label>
           <label class="lbl">Calendario partite dei gironi</label>
           <div class="setup-grid cfg-row">
             <label>Campi <input type="number" id="setupCampi" min="1" max="12" value="3" oninput="updateSetupPreview()"></label>
             <label>Slot (min) <input type="number" id="setupSlot" min="5" max="180" value="25" oninput="updateSetupPreview()"></label>
             <label>Inizio <input type="time" id="setupStart" value="09:00" oninput="updateSetupPreview()"></label>
             <label>Giorni <select id="setupGiorni" onchange="updateSetupPreview()"><option value="1">1</option><option value="2">2</option><option value="3">3</option></select></label>
           </div>
           <div id="setupPreview" class="setup-preview"></div>
           <div class="setup-row" style="margin-top:14px">
             <button class="btn-clay" onclick="createTournament()">✅ Crea torneo</button>
           </div>
         </div>
       </div>`
    : '';

  const generateBtn = IS_ADMIN
    ? `<button class="btn-clay" onclick="generateBracketFromGroups()">⚡ Genera / Aggiorna Tabellone dai Gironi</button>`
    : '';

  document.getElementById('app').innerHTML = `
<header>
  <svg class="court-lines-bg" viewBox="0 0 1200 180" preserveAspectRatio="none">
    <rect x="40" y="15" width="1120" height="150" fill="none" stroke="#ffffff" stroke-width="4"/>
    <line x1="40" y1="38" x2="1160" y2="38" stroke="#ffffff" stroke-width="2.5"/>
    <line x1="40" y1="142" x2="1160" y2="142" stroke="#ffffff" stroke-width="2.5"/>
    <line x1="600" y1="10" x2="600" y2="170" stroke="#ffffff" stroke-width="4" stroke-dasharray="8 6"/>
    <line x1="320" y1="38" x2="320" y2="142" stroke="#ffffff" stroke-width="2.5"/>
    <line x1="880" y1="38" x2="880" y2="142" stroke="#ffffff" stroke-width="2.5"/>
    <line x1="320" y1="90" x2="880" y2="90" stroke="#ffffff" stroke-width="2.5"/>
  </svg>
  <div class="header-inner">
    <div class="brand-box">
      <div class="brand-emblem" aria-hidden="true">
        <svg width="36" height="36" viewBox="0 0 64 64" fill="none">
          <g transform="rotate(-38 32 32)">
            <ellipse cx="32" cy="20" rx="11" ry="15" stroke="#ffffff" stroke-width="3.2" fill="rgba(255,255,255,0.1)"/>
            <line x1="26" y1="10" x2="26" y2="30" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="32" y1="6" x2="32" y2="34" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="38" y1="10" x2="38" y2="30" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="22" y1="16" x2="42" y2="16" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="22" y1="24" x2="42" y2="24" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <path d="M27 34 L32 42 L37 34" stroke="#ffffff" stroke-width="2.5" fill="none"/>
            <rect x="30" y="42" width="4" height="16" rx="2" fill="#ffffff"/>
          </g>
          <g transform="rotate(38 32 32)">
            <ellipse cx="32" cy="20" rx="11" ry="15" stroke="#ffffff" stroke-width="3.2" fill="rgba(255,255,255,0.1)"/>
            <line x1="26" y1="10" x2="26" y2="30" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="32" y1="6" x2="32" y2="34" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="38" y1="10" x2="38" y2="30" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="22" y1="16" x2="42" y2="16" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <line x1="22" y1="24" x2="42" y2="24" stroke="#ffffff" stroke-width="1.2" opacity="0.7"/>
            <path d="M27 34 L32 42 L37 34" stroke="#ffffff" stroke-width="2.5" fill="none"/>
            <rect x="30" y="42" width="4" height="16" rx="2" fill="#ffffff"/>
          </g>
          <circle cx="32" cy="49" r="7.5" fill="#bef264" stroke="#365314" stroke-width="1.5"/>
          <path d="M26.5 44.5 C30 47.5, 30 50.5, 26.5 53.5" stroke="#ffffff" stroke-width="1.4" fill="none"/>
          <path d="M37.5 44.5 C34 47.5, 34 50.5, 37.5 53.5" stroke="#ffffff" stroke-width="1.4" fill="none"/>
        </svg>
      </div>
      <div>
        <h1 id="headerTitle">TORNEO DI TENNIS</h1>
        <div class="header-subtitle" id="headerSubtitle"></div>
      </div>
    </div>
    <div class="header-actions">${actions}</div>
  </div>
</header>

${statusBar}

<div class="rules-bar">
  <div class="rules-inner" id="rulesInner"></div>
</div>

<div class="tabs">${tabsHtml}</div>

<div class="container">
  <div id="sec-groups" class="section active">
    <div class="hero-strip">
      <svg width="110" height="66" viewBox="0 0 110 66" fill="none" style="flex-shrink:0;">
        <rect x="4" y="4" width="102" height="58" rx="6" fill="#7c3aed" stroke="#5b21b6" stroke-width="2"/>
        <rect x="14" y="10" width="82" height="46" fill="none" stroke="#ffffff" stroke-width="1.6"/>
        <line x1="14" y1="16" x2="96" y2="16" stroke="#ffffff" stroke-width="1.1"/>
        <line x1="14" y1="50" x2="96" y2="50" stroke="#ffffff" stroke-width="1.1"/>
        <line x1="55" y1="8" x2="55" y2="58" stroke="#ffffff" stroke-width="2" stroke-dasharray="3 2"/>
        <line x1="33" y1="16" x2="33" y2="50" stroke="#ffffff" stroke-width="1.1"/>
        <line x1="77" y1="16" x2="77" y2="50" stroke="#ffffff" stroke-width="1.1"/>
        <line x1="33" y1="33" x2="77" y2="33" stroke="#ffffff" stroke-width="1.1"/>
        <circle cx="72" cy="24" r="4" fill="#bef264" stroke="#365314" stroke-width="1"/>
      </svg>
      <div class="hero-strip-text" id="groupsHeroText"></div>
    </div>
    <div class="grid-2" id="groupsContainer"></div>
  </div>

  <div id="sec-schedule" class="section">
    ${configControl}
    <div class="filters">
      <select id="groupFilter" onchange="renderSchedule()"></select>
      <select id="courtFilter" onchange="renderSchedule()"></select>
      <select id="statusFilter" onchange="renderSchedule()"></select>
    </div>
    <div id="scheduleContainer"></div>
  </div>

  <div id="sec-bracket" class="section">
    <div class="hero-strip">
      <svg width="64" height="64" viewBox="0 0 64 64" fill="none" style="flex-shrink:0;">
        <path d="M20 12 H44 V24 C44 32 38 38 32 38 C26 38 20 32 20 24 Z" fill="#f59e0b" stroke="#b45309" stroke-width="2"/>
        <path d="M20 16 H13 C11 16 10 18 10 20 C10 25 14 28 20 28" stroke="#b45309" stroke-width="2.5" fill="none"/>
        <path d="M44 16 H51 C53 16 54 18 54 20 C54 25 50 28 44 28" stroke="#b45309" stroke-width="2.5" fill="none"/>
        <rect x="29" y="38" width="6" height="10" fill="#d97706"/>
        <rect x="21" y="48" width="22" height="6" rx="2" fill="#78350f"/>
        <circle cx="50" cy="48" r="6.5" fill="#bef264" stroke="#3f6212" stroke-width="1.5"/>
        <path d="M45.5 44.5 C48.5 47, 48.5 49, 45.5 51.5" stroke="#ffffff" stroke-width="1.3" fill="none"/>
      </svg>
      <div class="hero-strip-text" id="bracketHeroText"></div>
      ${generateBtn}
    </div>
    <div id="championBanner" class="champion-banner">
      <h2><span>🏆 Campione del Torneo: <span id="championName"></span> 🏆</span></h2>
    </div>
    <div class="bracket-scroll"><div class="bracket-grid" id="bracketContainer"></div></div>
  </div>

  ${logSection}
</div>
<div id="toast" class="toast" hidden></div>`;
}

function switchTab(tabName, el) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  el.classList.add('active');
  document.getElementById('sec-' + tabName).classList.add('active');
  if (tabName === 'schedule') renderSchedule();
  if (tabName === 'bracket') renderBracket();
  if (tabName === 'log' && typeof renderLog === 'function') renderLog();
  if (tabName === 'setup' && typeof updateSetupPreview === 'function') updateSetupPreview();
}

function gotoTab(name) {
  const el = document.querySelector('.tab[data-tab="' + name + '"]');
  if (el) switchTab(name, el);
}

function showToast(msg, isError) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  t.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { t.hidden = true; }, isError ? 8000 : 3500);
}

/* ---------------------------------------------------------------------
   Avvio / caricamento dati
   --------------------------------------------------------------------- */
function startApp(s) {
  if (!isCurrentFormat(s)) throw new Error('Formato dati non valido');
  if (!s.meta) s.meta = { revision: 0, updatedAt: null, updatedBy: null };
  s.config = Object.assign({}, DEFAULT_CONFIG, s.config);
  state = s;
  if (!shellReady) { renderShell(); shellReady = true; }
  renderAll();
}

function renderAll() {
  renderGroups();
  renderSchedule();
  renderBracket();
  updateMeta();
}

function renderTexts() {
  const N = totalPlayers();
  const d = describeStructure(N);
  const ko = state.ko;
  const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };

  set('headerTitle', 'TORNEO DI TENNIS');
  set('headerSubtitle', N + ' giocatori · ' + groupKeys().length + ' gironi (set al meglio dei 4 game) → tabellone a eliminazione diretta da ' +
    ko.size + ' (set al meglio dei 6 game, tie break sul 6 pari)');

  set('rulesInner', `
    <div class="rule-pill"><span><strong>Gironi:</strong> set al meglio dei 4 game (4-0, 4-1, 4-2, 4-3 con TB sul 3-3, 5-3, 5-4 con TB sul 4-4)</span></div>
    <div class="rule-pill"><span><strong>Tabellone:</strong> set al meglio dei 6 game con tie break sul 6 pari (6-0 … 6-4, 7-5, 7-6)</span></div>
    <div class="rule-pill"><span><strong>${N} giocatori:</strong> ${groupKeys().length} gironi · tabellone da ${ko.size}${ko.byes ? ' con ' + ko.byes + ' bye' : ''}</span></div>`);

  const chips = ko.byes > 0
    ? `<span class="chip-direct">Teste di serie #1–#${ko.byes}: bye, entrano al secondo turno</span>
       <span class="chip-playin">Seed #${ko.byes + 1}–#${N}: turno preliminare (${d.played} partite)</span>`
    : `<span class="chip-direct">Tabellone completo: nessun bye</span>`;
  set('groupsHeroText', `<strong>Tutti i ${N} giocatori accedono al tabellone finale!</strong> Dopo i gironi, la classifica generale (media punti per partita e differenza game) assegna le teste di serie.
    <div class="legend-chips">${chips}</div>`);

  set('bracketHeroText', `<strong>Tabellone a eliminazione diretta (${N} giocatori, da ${ko.size}):</strong><br>` +
    (ko.byes > 0
      ? `• <strong>Turno preliminare (${d.played} partite):</strong> i giocatori dal seed #${ko.byes + 1} al #${N} si sfidano.<br>• Le <strong>prime ${ko.byes} teste di serie</strong> hanno il bye e aspettano i vincitori.`
      : `• Tutti i ${N} giocatori partono dal primo turno, senza bye.`) +
    `<br>• Set al meglio dei 6 game, tie break sul 6 pari.`);
}

function updateMeta() {
  renderTexts();
  const el = document.getElementById('lastUpdate');
  if (el) {
    el.textContent = state.meta && state.meta.updatedAt
      ? 'Ultimo aggiornamento: ' + new Date(state.meta.updatedAt).toLocaleString('it-IT')
      : 'Dati iniziali (nessun risultato ancora pubblicato)';
  }
  const fl = document.getElementById('formatLabel');
  if (fl) fl.textContent = 'Calendario: ' + cfgText(state.config);
}

// Pagina pubblica: legge data/torneo.json e si aggiorna da sola
let lastRaw = null;
async function loadPublic() {
  try {
    const r = await fetch(CONFIG.dataPath + '?t=' + Date.now(), { cache: 'no-store' });
    let data;
    if (r.status === 404) data = clone(defaultState);
    else if (!r.ok) throw new Error('HTTP ' + r.status);
    else data = await r.json();
    if (!isCurrentFormat(data)) data = clone(defaultState);
    const raw = JSON.stringify(data);
    if (raw === lastRaw) return;
    lastRaw = raw;
    startApp(data);
  } catch (e) {
    console.error(e);
    if (!state) {
      const local = location.protocol === 'file:';
      document.getElementById('app').innerHTML =
        '<p class="loading">⚠️ Impossibile caricare i dati del torneo.<br>' +
        '<small>Dettaglio: ' + esc(e && e.message ? e.message : e) + '</small>' +
        (local ? '<br><small>La pagina è aperta da file locale: usa l\'indirizzo GitHub Pages del sito.</small>' : '') +
        '</p>';
    }
  }
}

/* ---------------------------------------------------------------------
   Regole punteggio
   --------------------------------------------------------------------- */
// Gironi: set al meglio dei 4 game
function isValidFourGameSet(s1, s2) {
  if (isNaN(s1) || isNaN(s2)) return false;
  if (s1 < 0 || s2 < 0 || s1 > 5 || s2 > 5) return false;
  if (s1 === s2) return false;
  const hi = Math.max(s1, s2), lo = Math.min(s1, s2);
  if (hi === 4 && lo <= 3) return true;
  if (hi === 5 && (lo === 3 || lo === 4)) return true;
  return false;
}

// Tabellone: set al meglio dei 6 game, tie break sul 6 pari
function isValidSixGameSet(s1, s2) {
  if (isNaN(s1) || isNaN(s2)) return false;
  if (s1 < 0 || s2 < 0 || s1 > 7 || s2 > 7) return false;
  if (s1 === s2) return false;
  const hi = Math.max(s1, s2), lo = Math.min(s1, s2);
  if (hi === 6 && lo <= 4) return true;
  if (hi === 7 && (lo === 5 || lo === 6)) return true;
  return false;
}

function computeStandings(groupKey) {
  const g = state.groups[groupKey];
  const stats = g.players.map((name, idx) => ({
    idx, groupKey, name, played: 0, won: 0, pts: 0, gf: 0, ga: 0, diff: 0
  }));

  g.matches.forEach(m => {
    if (m.s1 !== '' && m.s2 !== '' && !isNaN(m.s1) && !isNaN(m.s2)) {
      const s1 = parseInt(m.s1, 10);
      const s2 = parseInt(m.s2, 10);
      if (s1 === s2) return;
      stats[m.p1].played++;
      stats[m.p2].played++;
      stats[m.p1].gf += s1; stats[m.p1].ga += s2;
      stats[m.p2].gf += s2; stats[m.p2].ga += s1;
      if (s1 > s2) { stats[m.p1].won++; stats[m.p1].pts += 2; }
      else { stats[m.p2].won++; stats[m.p2].pts += 2; }
    }
  });

  stats.forEach(s => s.diff = s.gf - s.ga);

  stats.sort((a, b) => {
    if (b.pts !== a.pts) return b.pts - a.pts;
    const tied = stats.filter(x => x.pts === a.pts);
    if (tied.length === 2) {
      const h2h = g.matches.find(m =>
        (m.p1 === a.idx && m.p2 === b.idx) || (m.p1 === b.idx && m.p2 === a.idx)
      );
      if (h2h && h2h.s1 !== '' && h2h.s2 !== '') {
        const s1 = parseInt(h2h.s1, 10), s2 = parseInt(h2h.s2, 10);
        if (s1 !== s2) {
          const winnerIdx = s1 > s2 ? h2h.p1 : h2h.p2;
          return winnerIdx === a.idx ? -1 : 1;
        }
      }
    }
    if (b.diff !== a.diff) return b.diff - a.diff;
    return b.gf - a.gf;
  });

  return stats;
}

// Classifica generale di tutti i giocatori: prima i 1° di girone, poi i 2°, i 3°, ...
// normalizzando per partite giocate (gironi da 3 e da 4 a confronto)
function getOverallRankedPlayers() {
  const keys = groupKeys();
  const maxSize = Math.max.apply(null, keys.map(k => state.groups[k].players.length));
  const buckets = Array.from({ length: maxSize }, () => []);
  keys.forEach(k => {
    computeStandings(k).forEach((player, pos) => {
      const denom = player.played > 0 ? player.played : 1;
      buckets[pos].push({
        ...player,
        pos: pos + 1,
        ppg: player.pts / denom,
        dpg: player.diff / denom,
        gfpg: player.gf / denom
      });
    });
  });

  buckets.forEach(bucket => {
    bucket.sort((a, b) => {
      if (Math.abs(b.ppg - a.ppg) > 1e-6) return b.ppg - a.ppg;
      if (Math.abs(b.dpg - a.dpg) > 1e-6) return b.dpg - a.dpg;
      if (Math.abs(b.gfpg - a.gfpg) > 1e-6) return b.gfpg - a.gfpg;
      return a.groupKey.localeCompare(b.groupKey);
    });
  });

  return buckets.reduce((all, b) => all.concat(b), []);
}

/* ---------------------------------------------------------------------
   Componenti di input: modificabili (admin) o solo testo (pubblico)
   --------------------------------------------------------------------- */
function scoreBox(call, val, invalid, max) {
  if (IS_ADMIN) {
    return `<input type="number" min="0" max="${max || 5}" class="${invalid ? 'invalid-score' : ''}" value="${esc(val)}" placeholder="-" onchange="${call}">`;
  }
  return `<span class="score-ro${invalid ? ' invalid' : ''}">${val === '' ? '–' : esc(val)}</span>`;
}

function nameCell(gKey, s) {
  if (IS_ADMIN) {
    return `<input type="text" value="${esc(s.name)}" onchange="updatePlayerName('${gKey}', ${s.idx}, this.value)">`;
  }
  return `<span class="pname">${esc(s.name)}</span>`;
}

function clampScore(val, max) {
  if (val === '') return '';
  let num = parseInt(val, 10);
  if (isNaN(num) || num < 0) num = 0;
  if (num > max) num = max;
  return String(num);
}

/* ---------------------------------------------------------------------
   Gironi
   --------------------------------------------------------------------- */
function renderGroups() {
  const container = document.getElementById('groupsContainer');
  container.innerHTML = '';

  const ranked = getOverallRankedPlayers();
  const seedOf = {};
  ranked.forEach((p, i) => { seedOf[p.groupKey + '-' + p.idx] = i + 1; });
  const byes = state.ko.byes;

  groupKeys().forEach(gKey => {
    const g = state.groups[gKey];
    const standings = computeStandings(gKey);
    const card = document.createElement('div');
    card.className = 'card';

    const standingsRows = standings.map((s, pos) => {
      const seed = seedOf[gKey + '-' + s.idx];
      const hasBye = byes > 0 && seed <= byes;
      const rowCls = hasBye ? 'row-direct' : (byes > 0 ? 'row-playin' : '');
      const tag = '#' + seed + (byes > 0 ? (hasBye ? ' Bye' : ' Prel.') : '');
      return `
      <tr class="${rowCls}">
        <td class="num"><span class="badge-pos pos-${Math.min(pos + 1, 4)}">${pos + 1}</span></td>
        <td>${nameCell(gKey, s)}</td>
        <td class="num"><strong>${s.pts}</strong></td>
        <td class="num">${s.played}</td>
        <td class="num">${s.gf}-${s.ga}</td>
        <td class="num">${s.diff >= 0 ? '+' + s.diff : s.diff}</td>
        <td><span class="status-tag ${hasBye ? 'st-direct' : 'st-playin'}">${tag}</span></td>
      </tr>`;
    }).join('');

    const matchesHtml = g.matches.map((m, mIdx) => {
      const hasBoth = m.s1 !== '' && m.s2 !== '';
      const s1 = parseInt(m.s1, 10), s2 = parseInt(m.s2, 10);
      const valid = !hasBoth || isValidFourGameSet(s1, s2);
      const w1 = hasBoth && s1 > s2 ? 'winner-name' : '';
      const w2 = hasBoth && s2 > s1 ? 'winner-name' : '';
      return `
      <div class="match-row">
        <span class="match-tag">${esc(m.turn)}</span>
        <div class="match-players">
          <div class="${w1}">${esc(g.players[m.p1])}</div>
          <div class="${w2}">${esc(g.players[m.p2])}</div>
        </div>
        <div class="match-scores" title="Set ai 4 game (es. 4-2, 4-3, 5-3, 5-4)">
          ${scoreBox(`updateGroupScore('${gKey}', ${mIdx}, 1, this.value)`, m.s1, !valid, 5)}
          <span>-</span>
          ${scoreBox(`updateGroupScore('${gKey}', ${mIdx}, 2, this.value)`, m.s2, !valid, 5)}
        </div>
      </div>`;
    }).join('');

    card.innerHTML = `
      <h2>
        <span class="card-title-left"><span>🎾 ${esc(g.name)}</span></span>
        <span class="card-sub">${g.players.length} giocatori · Set ai 4 game</span>
      </h2>
      <table>
        <thead>
          <tr><th class="num">#</th><th>Giocatore</th><th class="num">Pt</th><th class="num">G</th><th class="num">Game</th><th class="num">Diff</th><th>Seed</th></tr>
        </thead>
        <tbody>${standingsRows}</tbody>
      </table>
      <div style="font-size:0.78rem; font-weight:800; color:var(--muted); margin: 10px 0 4px;">INCONTRI GIRONE (SET AI 4 GAME)</div>
      ${matchesHtml}
    `;
    container.appendChild(card);
  });
}

function updatePlayerName(gKey, idx, val) {
  if (!IS_ADMIN) return;
  state.groups[gKey].players[idx] = val.trim() || 'Giocatore ' + gKey + (idx + 1);
  touch();
  renderGroups();
  renderSchedule();
}

function updateGroupScore(gKey, mIdx, side, val) {
  if (!IS_ADMIN) return;
  const m = state.groups[gKey].matches[mIdx];
  val = clampScore(val, 5);
  if (side === 1) m.s1 = val; else m.s2 = val;
  touch();
  renderGroups();
  if (document.getElementById('sec-schedule').classList.contains('active')) renderSchedule();
}

/* ---------------------------------------------------------------------
   Orari e campi (calcolati da config + gironi)
   --------------------------------------------------------------------- */
function timeStr(start, addMin) {
  const [h, m] = String(start).split(':').map(x => parseInt(x, 10));
  const tot = (isNaN(h) ? 9 : h) * 60 + (isNaN(m) ? 0 : m) + addMin;
  const hh = Math.floor(tot / 60) % 24, mm = tot % 60;
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}

function buildSchedule() {
  const cfg = state.config;
  const keys = groupKeys();
  const list = [];
  keys.forEach((k, gi) => {
    state.groups[k].matches.forEach((m, mi) => {
      list.push({ k, mi, gi, turn: parseInt(String(m.turn).slice(1), 10) || 1 });
    });
  });
  list.sort((a, b) => a.turn - b.turn || a.gi - b.gi || a.mi - b.mi);
  const days = Math.max(1, parseInt(cfg.giorni, 10) || 1);
  const campi = Math.max(1, parseInt(cfg.campi, 10) || 1);
  const perDay = Math.ceil(list.length / days);
  return list.map((it, i) => {
    const day = Math.floor(i / perDay);
    const j = i - day * perDay;
    const slot = Math.floor(j / campi);
    return {
      time: (days > 1 ? 'Giorno ' + (day + 1) + ' · ' : '') + timeStr(cfg.start, slot * cfg.slotMin),
      court: 'Campo ' + ((j % campi) + 1),
      gKey: it.k,
      mIdx: it.mi
    };
  });
}

function changeConfig() {
  if (!IS_ADMIN) return;
  const campi = parseInt(document.getElementById('cfgCampi').value, 10);
  const slotMin = parseInt(document.getElementById('cfgSlot').value, 10);
  const start = document.getElementById('cfgStart').value;
  const giorni = parseInt(document.getElementById('cfgGiorni').value, 10);
  if (!(campi >= 1 && campi <= 12) || !(slotMin >= 5 && slotMin <= 180) || !/^\d{2}:\d{2}$/.test(start) || !(giorni >= 1 && giorni <= 3)) {
    showToast('Valori del calendario non validi.', true);
    renderSchedule();
    return;
  }
  state.config = { campi, slotMin, start, giorni };
  touch();
  renderSchedule();
}

function fillSelect(id, opts) {
  const s = document.getElementById(id);
  if (!s) return;
  const cur = s.value;
  s.innerHTML = opts.map(o => '<option value="' + esc(o[0]) + '">' + esc(o[1]) + '</option>').join('');
  s.value = opts.some(o => o[0] === cur) ? cur : opts[0][0];
}

function renderSchedule() {
  const cfg = state.config;
  const sched = buildSchedule();

  fillSelect('groupFilter', [['ALL', 'Tutti i gironi']].concat(
    groupKeys().map(k => [k, 'Girone ' + k + ' (' + state.groups[k].players.length + ' gioc.)'])));
  fillSelect('courtFilter', [['ALL', 'Tutti i campi']].concat(
    Array.from({ length: cfg.campi }, (_, i) => ['Campo ' + (i + 1), 'Campo ' + (i + 1)])));
  fillSelect('statusFilter', [['ALL', 'Tutte le partite (' + sched.length + ')'], ['TODO', 'Da giocare'], ['DONE', 'Completate']]);

  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('cfgCampi', cfg.campi); set('cfgSlot', cfg.slotMin); set('cfgStart', cfg.start); set('cfgGiorni', cfg.giorni);
  const fl = document.getElementById('formatLabel');
  if (fl) fl.textContent = 'Calendario: ' + cfgText(cfg);

  const groupF = document.getElementById('groupFilter').value;
  const courtF = document.getElementById('courtFilter').value;
  const statusF = document.getElementById('statusFilter').value;
  const container = document.getElementById('scheduleContainer');
  container.innerHTML = '';

  sched.forEach(it => {
    if (groupF !== 'ALL' && it.gKey !== groupF) return;
    if (courtF !== 'ALL' && it.court !== courtF) return;
    const g = state.groups[it.gKey];
    const m = g.matches[it.mIdx];
    const isDone = m.s1 !== '' && m.s2 !== '';
    if (statusF === 'TODO' && isDone) return;
    if (statusF === 'DONE' && !isDone) return;

    const div = document.createElement('div');
    div.className = 'sched-card' + (isDone ? ' done' : '');
    div.innerHTML = `
      <div>
        <div class="sched-meta">🕒 ${esc(it.time)} · 🏟️ ${esc(it.court)} · Girone ${esc(it.gKey)} (${esc(m.turn)})</div>
        <div style="font-weight:700; margin-top:4px;">${esc(g.players[m.p1])} <span style="color:var(--muted)">vs</span> ${esc(g.players[m.p2])}</div>
      </div>
      <div class="match-scores">
        ${scoreBox(`updateGroupScore('${it.gKey}', ${it.mIdx}, 1, this.value)`, m.s1, false, 5)}
        <span>-</span>
        ${scoreBox(`updateGroupScore('${it.gKey}', ${it.mIdx}, 2, this.value)`, m.s2, false, 5)}
      </div>
    `;
    container.appendChild(div);
  });
}

/* ---------------------------------------------------------------------
   Tabellone a eliminazione diretta
   --------------------------------------------------------------------- */
function seedLabel(p, rankNum) {
  return '#' + rankNum + ' ' + p.name + ' (' + p.pos + '°' + p.groupKey + ')';
}

function koHasScores() {
  const ko = state.ko;
  const all = [];
  ko.rounds.forEach(r => r.matches.forEach(m => { if (!m.bye) all.push(m); }));
  if (ko.third) all.push(ko.third);
  return all.some(m => m.s1 !== '' || m.s2 !== '');
}

function generateBracketFromGroups() {
  if (!IS_ADMIN) return;
  if (koHasScores() && !confirm('Rigenerando il tabellone i risultati già inseriti nel tabellone verranno azzeriti. Continuare?')) return;

  const ranked = getOverallRankedPlayers(); // seed #1 ... #N
  const N = ranked.length;
  const ko = state.ko;
  const r1 = ko.rounds[0].matches;

  // reset di tutti i risultati del tabellone
  ko.rounds.forEach(r => r.matches.forEach(m => { m.s1 = ''; m.s2 = ''; }));
  if (ko.third) { ko.third.s1 = ''; ko.third.s2 = ''; }

  // posizioni standard, poi si evitano (se possibile) rivincite dello stesso girone al primo turno
  const order = seedOrder(ko.size);
  r1.forEach((m, i) => { m.seeds = [order[2 * i], order[2 * i + 1]]; });
  const same = (a, b) => ranked[a - 1].groupKey === ranked[b - 1].groupKey;
  for (let pass = 0; pass < 3; pass++) {
    r1.forEach((m, i) => {
      if (m.bye || !same(m.seeds[0], m.seeds[1])) return;
      for (let d = 1; d < r1.length; d++) {
        for (const j of [i + d, i - d]) {
          const o = r1[j];
          if (!o || o.bye) continue;
          if (!same(m.seeds[0], o.seeds[1]) && !same(o.seeds[0], m.seeds[1])) {
            const tmp = m.seeds[1]; m.seeds[1] = o.seeds[1]; o.seeds[1] = tmp;
            return;
          }
        }
      }
    });
  }

  r1.forEach(m => {
    const a = m.seeds[0], b = m.seeds[1];
    m.t1 = seedLabel(ranked[a - 1], a);
    m.t2 = b > N ? 'BYE' : seedLabel(ranked[b - 1], b);
  });
  applyKOLabels(ko);

  logAction('Tabellone rigenerato dai gironi');
  propagateKO();
  touch();
  renderBracket();
}

function getMatchWinnerLoser(m) {
  if (m.bye) return { winner: m.t1, loser: m.t2 };
  if (m.s1 === '' || m.s2 === '' || isNaN(m.s1) || isNaN(m.s2)) return { winner: null, loser: null };
  const s1 = parseInt(m.s1, 10), s2 = parseInt(m.s2, 10);
  if (s1 === s2) return { winner: null, loser: null };
  return s1 > s2 ? { winner: m.t1, loser: m.t2 } : { winner: m.t2, loser: m.t1 };
}

function propagateKO() {
  const rounds = state.ko.rounds;
  for (let r = 1; r < rounds.length; r++) {
    const prev = rounds[r - 1].matches;
    rounds[r].matches.forEach((m, i) => {
      const a = prev[2 * i], b = prev[2 * i + 1];
      m.t1 = getMatchWinnerLoser(a).winner || 'Vinc. ' + a.short;
      m.t2 = getMatchWinnerLoser(b).winner || 'Vinc. ' + b.short;
    });
  }
  if (state.ko.third) {
    const sf = rounds[rounds.length - 2].matches;
    state.ko.third.t1 = getMatchWinnerLoser(sf[0]).loser || 'Perd. ' + sf[0].short;
    state.ko.third.t2 = getMatchWinnerLoser(sf[1]).loser || 'Perd. ' + sf[1].short;
  }

  const final = rounds[rounds.length - 1].matches[0];
  const finalRes = getMatchWinnerLoser(final);
  const banner = document.getElementById('championBanner');
  const nameEl = document.getElementById('championName');
  if (banner && nameEl) {
    if (finalRes.winner) {
      nameEl.textContent = finalRes.winner;
      banner.style.display = 'block';
    } else {
      banner.style.display = 'none';
    }
  }
}

function updateKOScore(ri, idx, side, val) {
  if (!IS_ADMIN) return;
  const m = ri === 'third' ? state.ko.third : state.ko.rounds[ri].matches[idx];
  val = clampScore(val, 7);
  if (side === 1) m.s1 = val; else m.s2 = val;
  propagateKO();
  touch();
  renderBracket();
}

function koCardHtml(m, ri, idx) {
  const res = getMatchWinnerLoser(m);
  const hasBoth = m.s1 !== '' && m.s2 !== '';
  const valid = !hasBoth || isValidSixGameSet(parseInt(m.s1, 10), parseInt(m.s2, 10));
  const ref = ri === 'third' ? "'third'" : ri;
  return `
    <div class="ko-match">
      <div class="ko-header"><span>${esc(m.label || m.short)}</span><span>6 game · TB 6-6</span></div>
      <div class="ko-team ${res.winner && res.winner === m.t1 ? 'winner' : ''}">
        <span>${esc(m.t1)}</span>
        ${scoreBox(`updateKOScore(${ref}, ${idx}, 1, this.value)`, m.s1, !valid, 7)}
      </div>
      <div class="ko-team ${res.winner && res.winner === m.t2 ? 'winner' : ''}">
        <span>${esc(m.t2)}</span>
        ${scoreBox(`updateKOScore(${ref}, ${idx}, 2, this.value)`, m.s2, !valid, 7)}
      </div>
    </div>`;
}

function renderBracket() {
  propagateKO();
  const ko = state.ko;
  const container = document.getElementById('bracketContainer');
  const n = ko.rounds.length;
  container.style.minWidth = (n * 275) + 'px';
  container.style.gridTemplateColumns = 'repeat(' + n + ', minmax(255px, 1fr))';
  container.innerHTML = '';

  ko.rounds.forEach((r, ri) => {
    const isPrelim = ri === 0 && ko.byes > 0;
    const col = document.createElement('div');
    col.className = 'round-col' + (isPrelim ? ' prelim-col' : '');
    const visible = r.matches.filter(m => !m.bye).length;
    let html = `<h3 class="round-title"><span>${ri + 1}. ${esc(r.title)} (${visible})</span><span>🎾</span></h3>`;
    r.matches.forEach((m, idx) => {
      if (m.bye) return;
      html += koCardHtml(m, ri, idx);
    });
    if (ri === n - 1 && ko.third) html += koCardHtml(ko.third, 'third', 0);
    col.innerHTML = html;
    container.appendChild(col);
  });
}

/* ---------------------------------------------------------------------
   Azioni globali
   --------------------------------------------------------------------- */
function exportJSON() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'torneo-tennis.json';
  a.click();
}

function importJSON(event) {
  if (!IS_ADMIN) return;
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const data = JSON.parse(e.target.result);
      if (!isCurrentFormat(data)) throw new Error('struttura non valida');
      data.meta = state.meta;
      data.config = Object.assign({}, DEFAULT_CONFIG, data.config);
      state = data;
      logAction('Importazione da file JSON');
      if (typeof rebaseSnapshot === 'function') rebaseSnapshot();
      touch();
      renderAll();
      showToast('Dati importati. Premi Salva per pubblicarli.');
    } catch (err) {
      alert('File JSON non valido o in un formato non compatibile.');
    }
    event.target.value = '';
  };
  reader.readAsText(file);
}

function clearAllResults() {
  groupKeys().forEach(k => state.groups[k].matches.forEach(m => { m.s1 = ''; m.s2 = ''; }));
  state.ko = buildKO(totalPlayers());
}

function reshufflePlayers() {
  if (!IS_ADMIN) return;
  if (!confirm('Vuoi rimescolare casualmente tutti i giocatori nei gironi? Risultati dei gironi e del tabellone verranno azzerati.')) return;
  const keys = groupKeys();
  const sizes = keys.map(k => state.groups[k].players.length);
  const pool = shuffle(keys.reduce((all, k) => all.concat(state.groups[k].players), []));
  let p = 0;
  keys.forEach((k, i) => { state.groups[k].players = pool.slice(p, p + sizes[i]); p += sizes[i]; });
  clearAllResults();
  logAction('Giocatori rimescolati nei gironi (risultati azzerati)');
  touch();
  renderAll();
}

function resetResults() {
  if (!IS_ADMIN) return;
  if (!confirm('Vuoi azzerare tutti i risultati (gironi e tabellone) mantenendo giocatori e gironi?')) return;
  clearAllResults();
  logAction('Risultati azzerati (gironi e tabellone)');
  touch();
  renderAll();
}
