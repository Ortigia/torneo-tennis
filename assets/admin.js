/* =====================================================================
   Area admin
   - Login con token GitHub (fine-grained, solo repo Ortigia/index, Contents: write)
   - Le modifiche restano in locale finché non si preme "Salva"
   - "Salva" fa UN commit atomico con data/torneo.json + data/log.json
   - Controllo di conflitto tramite meta.revision e expectedHeadOid
   ===================================================================== */

const TOKEN_KEY = 'ortigia_tennis_admin_token';
const API = 'https://api.github.com';

let token = null;
let adminUser = null;
let baseSnapshot = '';
let baseRevision = 0;
let cachedLog = [];
let busy = false;

/* ---------------------------------------------------------------------
   GitHub API
   --------------------------------------------------------------------- */
function authHeaders(extra) {
  return Object.assign({
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  }, extra || {});
}

async function ghJson(path) {
  const r = await fetch(API + path, { headers: authHeaders(), cache: 'no-store' });
  if (r.status === 401) throw new Error('Token non valido o scaduto.');
  if (!r.ok) throw new Error('GitHub ' + r.status + ' su ' + path);
  return r.json();
}

// Legge un file del repository (testo). Restituisce null se non esiste.
async function readFile(path, ref) {
  const url = `${API}/repos/${CONFIG.owner}/${CONFIG.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`;
  const r = await fetch(url, {
    headers: authHeaders({ Accept: 'application/vnd.github.raw+json' }),
    cache: 'no-store'
  });
  if (r.status === 404) return null;
  if (r.status === 401) throw new Error('Token non valido o scaduto.');
  if (!r.ok) throw new Error('Lettura ' + path + ' fallita (HTTP ' + r.status + ').');
  return r.text();
}

async function getHeadOid() {
  const j = await ghJson(`/repos/${CONFIG.owner}/${CONFIG.repo}/git/ref/heads/${CONFIG.branch}`);
  return j.object.sha;
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Un solo commit atomico con più file (GraphQL createCommitOnBranch)
async function createCommit(headOid, files, headline) {
  const query = 'mutation($input: CreateCommitOnBranchInput!){ createCommitOnBranch(input:$input){ commit{ oid } } }';
  const variables = {
    input: {
      branch: { repositoryNameWithOwner: `${CONFIG.owner}/${CONFIG.repo}`, branchName: CONFIG.branch },
      message: { headline },
      expectedHeadOid: headOid,
      fileChanges: { additions: files.map(f => ({ path: f.path, contents: toBase64(f.text) })) }
    }
  };
  const r = await fetch(API + '/graphql', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ query, variables })
  });
  if (r.status === 401) throw new Error('Token non valido o scaduto.');
  const j = await r.json();
  if (j.errors && j.errors.length) throw new Error(j.errors[0].message);
  if (!r.ok) throw new Error('Commit fallito (HTTP ' + r.status + ').');
  return j.data.createCommitOnBranch.commit.oid;
}

/* ---------------------------------------------------------------------
   Accesso: password admin che sblocca il token GitHub
   - Il token GitHub è cifrato con la password (AES-GCM + PBKDF2) e salvato in data/admin.json
   - Prima configurazione: serve il token GitHub una sola volta, poi basta la password
   - La scrittura sul repository resta comunque autorizzata da GitHub tramite il token
   --------------------------------------------------------------------- */
const ACCESS_PATH = 'data/admin.json';
const PBKDF2_ITER = 300000;
let accessBlob = null;

function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function b64ToBytes(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveKey(password, salt, iter) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encryptToken(tok, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITER);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(tok)));
  return { v: 1, iter: PBKDF2_ITER, salt: bytesToB64(salt), iv: bytesToB64(iv), ct: bytesToB64(ct) };
}

async function decryptToken(blob, password) {
  const key = await deriveKey(password, b64ToBytes(blob.salt), blob.iter);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(blob.iv) }, key, b64ToBytes(blob.ct));
  return new TextDecoder().decode(pt);
}

async function fetchAccessBlob() {
  try {
    const r = await fetch(ACCESS_PATH + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.ct && j.salt && j.iv ? j : null;
  } catch (e) {
    return null;
  }
}

function showLoginError(msg) {
  const el = document.getElementById('loginError');
  el.textContent = msg;
  el.hidden = !msg;
}

function showPanel(which) {
  document.getElementById('loginLoading').hidden = true;
  document.getElementById('panelPassword').hidden = which !== 'password';
  document.getElementById('panelSetup').hidden = which !== 'setup';
  document.getElementById('backLink').hidden = !accessBlob;
  showLoginError('');
  const f = document.getElementById(which === 'password' ? 'pwdInput' : 'tokenInput');
  if (f) f.focus();
}

async function initLogin() {
  accessBlob = await fetchAccessBlob();
  showPanel(accessBlob ? 'password' : 'setup');
}

// Verifica il token su GitHub e apre l'area admin
async function enterWithToken(tok) {
  token = tok;
  try {
    const user = await ghJson('/user');
    const repo = await ghJson(`/repos/${CONFIG.owner}/${CONFIG.repo}`);
    if (repo.permissions && repo.permissions.push === false) {
      throw new Error('Il token non ha permesso di scrittura su ' + CONFIG.owner + '/' + CONFIG.repo + '.');
    }
    adminUser = user.login;
    try { sessionStorage.setItem(TOKEN_KEY, tok); } catch (e) { /* ignora */ }
    await adminLoad();
    document.getElementById('login').hidden = true;
    document.getElementById('app').hidden = false;
  } catch (e) {
    token = null;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e2) { /* ignora */ }
    throw e;
  }
}

async function adminLogin() {
  const pwd = document.getElementById('pwdInput').value;
  const btn = document.getElementById('loginBtn');
  if (!pwd) { showLoginError('Inserisci la password.'); return; }
  showLoginError('');
  btn.disabled = true;
  btn.textContent = 'Verifica in corso…';
  try {
    if (!accessBlob) accessBlob = await fetchAccessBlob();
    if (!accessBlob) throw new Error('Accesso non ancora configurato: usa "Aggiorna token o cambia password".');
    let tok;
    try { tok = await decryptToken(accessBlob, pwd); } catch (e) { throw new Error('Password errata.'); }
    try {
      await enterWithToken(tok);
      document.getElementById('pwdInput').value = '';
    } catch (e) {
      if (/scaduto|non valido/i.test(e.message)) {
        throw new Error('Il token GitHub salvato è scaduto o non valido. Usa "Aggiorna token o cambia password" per inserirne uno nuovo.');
      }
      throw e;
    }
  } catch (e) {
    showLoginError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Accedi';
  }
}

// Prima configurazione / cambio password / nuovo token
async function adminSetup() {
  const tok = document.getElementById('tokenInput').value.trim();
  const p1 = document.getElementById('newPwd').value;
  const p2 = document.getElementById('newPwd2').value;
  const btn = document.getElementById('setupBtn');
  if (!tok) { showLoginError('Inserisci il token GitHub.'); return; }
  if (p1.length < 6) { showLoginError('La password deve avere almeno 6 caratteri.'); return; }
  if (p1 !== p2) { showLoginError('Le due password non coincidono.'); return; }
  showLoginError('');
  btn.disabled = true;
  btn.textContent = 'Configurazione in corso…';
  try {
    if (!window.crypto || !crypto.subtle) throw new Error('Il browser non supporta la cifratura: apri la pagina da https.');
    token = tok;
    const user = await ghJson('/user');
    const blob = await encryptToken(tok, p1);
    const head = await getHeadOid();
    await createCommit(head, [{ path: ACCESS_PATH, text: JSON.stringify(blob, null, 2) + '\n' }],
      'Configurazione accesso admin - ' + user.login);
    accessBlob = blob;
    await enterWithToken(tok);
    ['tokenInput', 'newPwd', 'newPwd2'].forEach(id => { document.getElementById(id).value = ''; });
  } catch (e) {
    token = null;
    showLoginError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Salva e accedi';
  }
}

function adminLogout() {
  if (state && collectChanges().length && !confirm('Ci sono modifiche non salvate. Uscire comunque?')) return;
  try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignora */ }
  token = null;
  location.reload();
}

/* ---------------------------------------------------------------------
   Caricamento dati
   --------------------------------------------------------------------- */
function snapshot() {
  propagateKO();
  const copy = clone(state);
  delete copy.meta;
  return JSON.stringify(copy);
}

async function adminLoad() {
  const txt = await readFile(CONFIG.dataPath, CONFIG.branch);
  let data = null, note = '';
  if (txt) {
    try { data = JSON.parse(txt); } catch (e) { data = null; }
    if (data && !isCurrentFormat(data)) { note = 'Aggiornamento database al nuovo formato (numero giocatori variabile)'; }
  } else {
    note = 'Inizializzazione database (data/torneo.json)';
  }
  const prevMeta = data && data.meta ? data.meta : null;
  if (!data || !isCurrentFormat(data)) {
    data = clone(defaultState);
    if (prevMeta) data.meta = prevMeta;
    if (!note) note = 'Ripristino database (file non valido)';
  }
  pendingActions.length = 0;
  startApp(data);
  baseRevision = (state.meta && state.meta.revision) || 0;
  baseSnapshot = snapshot();
  if (note) logAction(note);
  updateDirty();
}

async function adminReload() {
  if (collectChanges().length && !confirm('Annullare tutte le modifiche non salvate e ricaricare i dati?')) return;
  try {
    await adminLoad();
    showToast('Dati ricaricati dal repository.');
  } catch (e) {
    showToast(e.message, true);
  }
}

/* ---------------------------------------------------------------------
   Rilevamento modifiche (diff tra ultimo salvataggio e stato attuale)
   --------------------------------------------------------------------- */
function scoreText(m) {
  if (!m) return '—';
  if (m.s1 === '' && m.s2 === '') return '—';
  return (m.s1 === '' ? '–' : m.s1) + '-' + (m.s2 === '' ? '–' : m.s2);
}

// Dopo "Nuovo torneo" / "Importa": le modifiche successive si confrontano con la nuova struttura
function rebaseSnapshot() {
  baseSnapshot = snapshot();
}

function collectChanges() {
  if (!state || !baseSnapshot) return [];
  const out = [];
  const before = JSON.parse(baseSnapshot);
  const after = JSON.parse(snapshot());

  pendingActions.forEach(a => out.push({ tipo: 'azione', rif: a, prima: '', dopo: '' }));

  if (JSON.stringify(before.config) !== JSON.stringify(after.config)) {
    out.push({
      tipo: 'formato', rif: 'Calendario partite',
      prima: before.config ? cfgText(before.config) : '', dopo: cfgText(after.config)
    });
  }

  Object.keys(after.groups).forEach(k => {
    const a = after.groups[k], b = before.groups[k];
    if (!b) return;
    a.players.forEach((name, i) => {
      if (b.players[i] !== name) {
        out.push({ tipo: 'nome', rif: 'Girone ' + k + ' · posizione ' + (i + 1), prima: b.players[i] || '', dopo: name });
      }
    });
    a.matches.forEach((m, i) => {
      const bm = b.matches[i];
      if (scoreText(bm) !== scoreText(m)) {
        out.push({
          tipo: 'risultato',
          rif: 'Girone ' + k + ' · ' + m.turn + ' · ' + a.players[m.p1] + ' vs ' + a.players[m.p2],
          prima: scoreText(bm),
          dopo: scoreText(m)
        });
      }
    });
  });

  const koMatches = ko => {
    const list = [];
    ko.rounds.forEach(r => r.matches.forEach(m => { if (!m.bye) list.push(m); }));
    if (ko.third) list.push(ko.third);
    return list;
  };
  const bMap = {};
  if (before.ko && before.ko.rounds) koMatches(before.ko).forEach(m => { bMap[m.id] = m; });
  koMatches(after.ko).forEach(m => {
    const bm = bMap[m.id];
    if (bm && scoreText(bm) !== scoreText(m)) {
      out.push({ tipo: 'risultato', rif: (m.label || m.short) + ': ' + m.t1 + ' vs ' + m.t2, prima: scoreText(bm), dopo: scoreText(m) });
    }
  });

  return out;
}

// Chiamata da app.js ad ogni modifica dello stato
function onStateChanged() {
  updateDirty();
}

function updateDirty() {
  if (!state) return;
  const n = collectChanges().length;
  const b = document.getElementById('btnSave');
  if (b) {
    b.disabled = n === 0 || busy;
    b.textContent = n ? '💾 Salva (' + n + ')' : '💾 Salva';
  }
  const bar = document.getElementById('adminBar');
  if (bar) {
    bar.innerHTML = '🔐 Admin: <strong>' + esc(adminUser) + '</strong> · ' +
      esc(CONFIG.owner) + '/' + esc(CONFIG.repo) + ' (' + esc(CONFIG.branch) + ') · ' +
      (n ? '<strong>' + n + ' modifiche non salvate</strong>' : 'nessuna modifica in sospeso');
  }
}

window.addEventListener('beforeunload', e => {
  if (state && collectChanges().length) {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ---------------------------------------------------------------------
   Salvataggio
   --------------------------------------------------------------------- */
async function adminSave() {
  if (busy) return;
  const changes = collectChanges();
  if (!changes.length) { showToast('Nessuna modifica da salvare.'); return; }
  if (!confirm('Salvare ' + changes.length + ' modifiche e pubblicarle?')) return;

  busy = true;
  updateDirty();
  showToast('Salvataggio in corso…');
  try {
    const head = await getHeadOid();
    const [dataTxt, logTxt] = await Promise.all([
      readFile(CONFIG.dataPath, head),
      readFile(CONFIG.logPath, head)
    ]);

    const remote = dataTxt ? JSON.parse(dataTxt) : null;
    const remoteRev = (remote && remote.meta && remote.meta.revision) || 0;
    if (remoteRev !== baseRevision) {
      throw new Error('Conflitto: i dati sono stati modificati da un altro admin. Premi "Annulla modifiche" per ricaricare e riapplica le tue.');
    }

    const log = logTxt ? JSON.parse(logTxt) : [];
    const now = new Date().toISOString();
    const entries = changes.map(c => Object.assign({ ts: now, utente: adminUser }, c));

    const next = clone(state);
    next.meta = { revision: baseRevision + 1, updatedAt: now, updatedBy: adminUser };
    const newLog = log.concat(entries);

    await createCommit(head, [
      { path: CONFIG.dataPath, text: JSON.stringify(next, null, 2) + '\n' },
      { path: CONFIG.logPath, text: JSON.stringify(newLog, null, 2) + '\n' }
    ], 'Aggiornamento torneo (' + changes.length + ' modifiche) - ' + adminUser);

    state.meta = next.meta;
    baseRevision = next.meta.revision;
    baseSnapshot = snapshot();
    pendingActions.length = 0;
    cachedLog = newLog;
    updateMeta();
    showToast('Salvato. Il sito pubblico si aggiorna entro 1-2 minuti.');
  } catch (e) {
    showToast(e.message, true);
  } finally {
    busy = false;
    updateDirty();
  }
}

/* ---------------------------------------------------------------------
   Storico modifiche
   --------------------------------------------------------------------- */
async function renderLog() {
  const box = document.getElementById('logContainer');
  box.innerHTML = '<p class="loading">Caricamento storico…</p>';
  try {
    const txt = await readFile(CONFIG.logPath, CONFIG.branch);
    cachedLog = txt ? JSON.parse(txt) : [];
  } catch (e) {
    box.innerHTML = '<p class="loading">⚠️ ' + esc(e.message) + '</p>';
    return;
  }
  drawLog();
}

function drawLog() {
  const box = document.getElementById('logContainer');
  if (!box) return;
  const q = (document.getElementById('logFilter').value || '').toLowerCase().trim();
  const tipo = document.getElementById('logTipo').value;

  const rows = cachedLog.slice().reverse().filter(e => {
    if (tipo !== 'ALL' && e.tipo !== tipo) return false;
    if (!q) return true;
    return [e.utente, e.tipo, e.rif, e.prima, e.dopo].join(' ').toLowerCase().includes(q);
  });

  if (!rows.length) {
    box.innerHTML = '<p class="loading">Nessuna modifica registrata.</p>';
    return;
  }

  const shown = rows.slice(0, 300);
  box.innerHTML = '<div class="log-wrap"><table class="log-table"><thead><tr>' +
    '<th>Data</th><th>Utente</th><th>Tipo</th><th>Riferimento</th><th>Prima</th><th>Dopo</th>' +
    '</tr></thead><tbody>' +
    shown.map(e =>
      '<tr><td>' + esc(new Date(e.ts).toLocaleString('it-IT')) + '</td>' +
      '<td>' + esc(e.utente) + '</td>' +
      '<td><span class="tipo-tag tipo-' + esc(e.tipo) + '">' + esc(e.tipo) + '</span></td>' +
      '<td>' + esc(e.rif) + '</td>' +
      '<td>' + esc(e.prima) + '</td>' +
      '<td><strong>' + esc(e.dopo) + '</strong></td></tr>'
    ).join('') +
    '</tbody></table></div>' +
    (rows.length > shown.length
      ? '<p class="loading">Mostrate le ultime ' + shown.length + ' di ' + rows.length + ' voci. Usa il filtro per restringere.</p>'
      : '');
}

/* ---------------------------------------------------------------------
   Nuovo torneo: elenco giocatori (testo o Excel) + calendario
   --------------------------------------------------------------------- */
function parseNames() {
  const raw = document.getElementById('setupNames').value.split(/\r?\n/);
  return raw.map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function validateNames(names) {
  if (names.length < MIN_PLAYERS) return 'Servono almeno ' + MIN_PLAYERS + ' giocatori (inseriti: ' + names.length + ').';
  if (names.length > MAX_PLAYERS) return 'Massimo ' + MAX_PLAYERS + ' giocatori (inseriti: ' + names.length + ').';
  const seen = {};
  const dup = [];
  names.forEach(n => {
    const key = n.toLowerCase();
    if (seen[key] && dup.indexOf(n) < 0) dup.push(n);
    seen[key] = true;
  });
  if (dup.length) return 'Nomi duplicati: ' + dup.join(', ') + '. Rendi ogni nome unico (per esempio aggiungendo l\'iniziale).';
  return '';
}

function readSetupConfig() {
  const campi = parseInt(document.getElementById('setupCampi').value, 10);
  const slotMin = parseInt(document.getElementById('setupSlot').value, 10);
  const start = document.getElementById('setupStart').value;
  const giorni = parseInt(document.getElementById('setupGiorni').value, 10);
  if (!(campi >= 1 && campi <= 12)) return null;
  if (!(slotMin >= 5 && slotMin <= 180)) return null;
  if (!/^\d{2}:\d{2}$/.test(start)) return null;
  if (!(giorni >= 1 && giorni <= 3)) return null;
  return { campi, slotMin, start, giorni };
}

function updateSetupPreview() {
  const box = document.getElementById('setupPreview');
  if (!box) return;
  const names = parseNames();
  const err = names.length ? validateNames(names) : 'Inserisci l\'elenco dei giocatori o carica un file Excel.';
  if (err) { box.className = 'setup-preview err'; box.textContent = err; return; }
  if (!readSetupConfig()) { box.className = 'setup-preview err'; box.textContent = 'Controlla i valori del calendario (campi 1-12, slot 5-180 min, orario di inizio).'; return; }
  const d = describeStructure(names.length);
  const slots = Math.ceil(d.groupMatches / Math.max(1, parseInt(document.getElementById('setupCampi').value, 10)));
  box.className = 'setup-preview';
  box.innerHTML = '<strong>' + names.length + ' giocatori</strong> → ' + d.G + ' gironi (' + esc(d.text) + '), ' + d.groupMatches + ' partite di girone (circa ' + slots + ' slot).<br>' +
    'Tabellone a eliminazione da ' + d.B + (d.byes ? ' con ' + d.byes + ' bye: ' + d.played + ' partite nel turno preliminare.' : ', senza bye.') +
    '<br>' + (document.getElementById('setupSeeded').checked ? 'Distribuzione nei gironi secondo l\'ordine dell\'elenco (teste di serie).' : 'Distribuzione nei gironi per sorteggio casuale.');
}

function loadExcelNames(event) {
  const file = event.target.files[0];
  if (!file) return;
  if (typeof XLSX === 'undefined') {
    showToast('Libreria Excel non disponibile (serve connessione internet). Incolla i nomi nella casella.', true);
    event.target.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const wb = XLSX.read(e.target.result, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      const names = extractNames(rows);
      if (!names.length) throw new Error('Nessun nome trovato nel file.');
      document.getElementById('setupNames').value = names.join('\n');
      updateSetupPreview();
      showToast('Caricati ' + names.length + ' nomi dal file.');
    } catch (err) {
      showToast('Lettura del file non riuscita: ' + err.message, true);
    }
    event.target.value = '';
  };
  reader.readAsArrayBuffer(file);
}

// Individua i nomi: colonne "Cognome" + "Nome" oppure la colonna con più testo
function extractNames(rows) {
  const cell = v => String(v === null || v === undefined ? '' : v).trim();
  const head = (rows[0] || []).map(cell);
  const hc = head.findIndex(h => /^cognome$/i.test(h));
  const hn = head.findIndex(h => /^nome$/i.test(h));
  if (hc >= 0 && hn >= 0 && hc !== hn) {
    return rows.slice(1).map(r => (cell(r[hc]) + ' ' + cell(r[hn])).trim()).filter(Boolean);
  }
  const width = Math.max.apply(null, rows.map(r => r.length).concat([1]));
  let best = 0, bestCount = -1;
  for (let c = 0; c < width; c++) {
    const count = rows.filter(r => { const v = cell(r[c]); return v && isNaN(Number(v)); }).length;
    if (count > bestCount) { best = c; bestCount = count; }
  }
  let names = rows.map(r => cell(r[best])).filter(Boolean);
  if (names.length && /^(nome|nomi|giocatore|giocatori|cognome e nome|cognome nome|nominativo|nominativi|partecipanti?|name|names|players?)$/i.test(names[0])) names = names.slice(1);
  return names;
}

function createTournament() {
  const names = parseNames();
  const err = validateNames(names);
  if (err) { alert(err); return; }
  const cfg = readSetupConfig();
  if (!cfg) { alert('Controlla i valori del calendario.'); return; }
  const d = describeStructure(names.length);
  if (!confirm('Creare un nuovo torneo con ' + names.length + ' giocatori (' + d.G + ' gironi, tabellone da ' + d.B + ')?\nGironi, risultati e tabellone attuali verranno sostituiti (dopo il Salva).')) return;
  const meta = state.meta;
  state = makeTournament(names, cfg, document.getElementById('setupSeeded').checked);
  state.meta = meta;
  logAction('Nuovo torneo: ' + names.length + ' giocatori, ' + d.G + ' gironi, tabellone da ' + d.B + (d.byes ? ' (' + d.byes + ' bye)' : ''));
  rebaseSnapshot();
  renderAll();
  touch();
  gotoTab('groups');
  showToast('Nuovo torneo creato. Premi Salva per pubblicarlo.');
}

/* ---------------------------------------------------------------------
   Avvio: riutilizza la sessione, altrimenti mostra il login
   --------------------------------------------------------------------- */
(function initAdmin() {
  let t = null;
  try { t = sessionStorage.getItem(TOKEN_KEY); } catch (e) { /* ignora */ }
  const onEnter = (id, fn) => document.getElementById(id).addEventListener('keydown', e => { if (e.key === 'Enter') fn(); });
  onEnter('pwdInput', adminLogin);
  onEnter('newPwd2', adminSetup);
  if (t) {
    enterWithToken(t).catch(() => initLogin());
  } else {
    initLogin();
  }
})();
