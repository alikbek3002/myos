'use strict';
// MyOS — левая панель в терминале (внутри tmux).
// Держит список проектов и сессий Claude Code, принимает статусы из хуков,
// переключает сессию в правой панели, сохраняет всё в ~/.myos/state.json.

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');

const PORT = Number(process.env.MYOS_PORT || 7717);
const SOCK = process.env.MYOS_SOCKET || 'myos';
const HOME = os.homedir();
const DATA = process.env.MYOS_DATA || path.join(HOME, '.myos'); // MYOS_DATA — для тестовой копии
const STATE_FILE = path.join(DATA, 'state.json');
const TOKEN_FILE = path.join(DATA, 'token');
const HOOKS_FILE = path.join(DATA, 'hooks.json');
const APP = __dirname;
const WRAP = path.join(APP, 'bin', 'myos-claude');
const HOME_PANE_CMD = path.join(APP, 'bin', 'myos-home');
const CLAUDE_PROJECTS = path.join(HOME, '.claude', 'projects');
const PROJECT_ROOTS = [path.join(HOME, 'Developer'), path.join(HOME, 'Desktop')];
const SIDE_W = 36; // ширина панели по умолчанию; своя — в state.settings.sideW
const SELF = process.env.TMUX_PANE;
const clampW = (n) => Math.max(24, Math.min(100, n | 0));

const logFile = path.join(DATA, 'sidebar.log');
const log = (...a) => { try { fs.appendFileSync(logFile, new Date().toISOString() + ' ' + a.join(' ') + '\n'); } catch {} };

// ---------- tmux ----------
// TMUX = «сокет,pid сервера,…» — сервер, внутри которого живёт эта панель
const [SOCK_PATH, SERVER_PID] = (() => { const [f, pid] = (process.env.TMUX || '').split(','); return [f || '', Number(pid) || 0]; })();
// macOS раз в сутки чистит /tmp и может удалить сокет: сервер жив, но невидим, и «myos» запускает второй.
// Панель старого сервера тогда должна уступить: не держать порт хуков, не писать state.json, не командовать чужим tmux.
let retired = false;
function tmux(...args) {
  if (retired) return null;
  try {
    return execFileSync('tmux', ['-L', SOCK, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '');
  } catch (e) {
    log('tmux fail', args.join(' '), String(e.stderr || e.message).trim());
    return null;
  }
}

// ---------- токен и хуки ----------
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
let TOKEN = '';
try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
if (!TOKEN) { TOKEN = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 }); }

const HOOK_CMD = 'curl -s -o /dev/null -m 2 -X POST -H "Content-Type: application/json" --data-binary @- ' +
  '"http://127.0.0.1:${MYOS_PORT}/hook?sid=${MYOS_SID}&token=${MYOS_TOKEN}" >/dev/null 2>&1 || true';
const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure'];
const WITH_MATCHER = new Set(['PreToolUse', 'PostToolUse', 'PermissionRequest']);
const hooks = {};
for (const e of HOOK_EVENTS) hooks[e] = [{ ...(WITH_MATCHER.has(e) ? { matcher: '*' } : {}), hooks: [{ type: 'command', command: HOOK_CMD, timeout: 5 }] }];
fs.writeFileSync(HOOKS_FILE, JSON.stringify({ hooks }, null, 2));

// ---------- состояние ----------
// status: off | idle | working | waiting (жёлтый) | done (зелёный, не прочитано) | error (красный)
let state = { projects: [], sessions: [], settings: { notify: true } };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
state.settings = { notify: true, days: 4, sideW: 36, ...(state.settings || {}) };
state.folders = state.folders || [];
for (const s of state.sessions) if (!s.status) s.status = 'off';

let saveTimer = null;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 300); };
function saveNow() {
  clearTimeout(saveTimer);
  if (retired) return;
  const tmp = `${STATE_FILE}.${process.pid}.tmp`; // свой у каждого процесса — иначе две панели мешают друг другу
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { log('save', e.message); }
}

const uid = () => crypto.randomUUID();
const act = (s) => s.lastActive || s.updatedAt || s.createdAt || 0;
const findS = (id) => state.sessions.find((s) => s.id === id);
const findP = (id) => state.projects.find((p) => p.id === id);
const encodeCwd = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');

// ---------- то, что сейчас в tmux ----------
let panes = new Map();  // sid -> { pane, dead, activity, title }
let shownSid = null;    // чья сессия в правой панели
let shownCode = null;   // id проекта, чей код открыт справа от Claude
let attached = false;
const rt = new Map();   // sid -> { startedAt, usedResume, killing, inputSince }

function scanTmux() {
  const out = tmux('list-panes', '-a', '-F', '#{pane_id}\t#{@myos_sid}\t#{pane_dead}\t#{window_activity}\t#{pane_title}\t#{session_name}\t#{window_name}');
  const next = new Map();
  if (out) for (const line of out.split('\n')) {
    const [pane, sid, dead, act, title, sess, win] = line.split('\t');
    if (!sid) continue;
    next.set(sid, { pane, dead: dead === '1', activity: Number(act) * 1000, title, inMain: sess === 'myos' && win === 'main' });
  }
  panes = next;
  shownSid = null; shownCode = null;
  for (const [sid, p] of panes) {
    if (!p.inMain || sid === 'sidebar') continue;
    if (sid.startsWith('code:')) shownCode = sid.slice(5); else shownSid = sid;
  }
  attached = (tmux('display-message', '-p', '-t', 'myos', '#{session_attached}') || '0') !== '0';
}

function mainPanes() {
  const out = tmux('list-panes', '-t', 'myos:main', '-F', '#{pane_id}\t#{@myos_sid}');
  return out ? out.split('\n').filter(Boolean).map((l) => { const [id, sid] = l.split('\t'); return { id, sid: sid || '' }; }) : [];
}
// «слот» — место Claude справа от панели (панель кода в слот не считается)
function slotPane() {
  const x = mainPanes().find((q) => q.id !== SELF && !q.sid.startsWith('code:'));
  return x ? x.id : null;
}

function ensureSlot() {
  if (slotPane()) return;
  const code = mainPanes().find((q) => q.sid.startsWith('code:'));
  const W = Number(tmux('display-message', '-p', '-t', 'myos:main', '#{window_width}')) || 160;
  const pane = code
    ? tmux('split-window', '-d', '-h', '-b', '-t', code.id, '-l', '50%', '-P', '-F', '#{pane_id}', HOME_PANE_CMD)
    : tmux('split-window', '-d', '-h', '-t', SELF, '-l', String(Math.max(20, W - sideW() - 1)), '-P', '-F', '#{pane_id}', HOME_PANE_CMD);
  if (pane) tmux('set-option', '-p', '-t', pane, '@myos_sid', 'home');
  applyWidth();
}

function homePane() {
  const p = panes.get('home');
  if (p && !p.dead) return p.pane;
  const pane = tmux('new-window', '-d', '-t', 'myos-bg:', '-P', '-F', '#{pane_id}', HOME_PANE_CMD);
  if (pane) tmux('set-option', '-p', '-t', pane, '@myos_sid', 'home');
  return pane;
}

// ширину панели можно тянуть мышкой за границу — запоминаем; [ и ] — уже/шире
const sideW = () => clampW(state.settings.sideW || SIDE_W);
let ignoreResizeUntil = 0, lastWinW = 0;
function applyWidth(w) { ignoreResizeUntil = Date.now() + 500; tmux('resize-pane', '-t', SELF, '-x', String(w || sideW())); }
function setWidth(w) { state.settings.sideW = clampW(w); save(); applyWidth(); }
const winWidth = () => Number(tmux('display-message', '-p', '-t', 'myos:main', '#{window_width}')) || 0;

const isLive = (s) => { const p = panes.get(s.id); return !!(p && !p.dead); };
const isViewed = (s) => attached && shownSid === s.id;

// ---------- уведомления macOS ----------
const lastNotify = new Map();
function notify(s, st) {
  if (!state.settings.notify) return;
  const now = Date.now();
  if (now - (lastNotify.get(s.id) || 0) < 4000) return;
  lastNotify.set(s.id, now);
  const p = findP(s.projectId);
  const text = { waiting: 'Ждёт твоего ответа', done: 'Готово', error: 'Ошибка' }[st];
  const sound = { waiting: 'Glass', done: 'Hero', error: 'Basso' }[st];
  execFile('osascript', ['-e', 'on run argv', '-e',
    'display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv) sound name (item 4 of argv)',
    '-e', 'end run', 'MyOS · ' + (p ? p.name : ''), text, s.name, sound], () => {});
}

function setStatus(s, st, extra) {
  if (extra) Object.assign(s, extra);
  if (s.status === st) { if (extra) { save(); render(); } return; }
  s.status = st;
  s.updatedAt = Date.now();
  if (st !== 'waiting') { const r = rt.get(s.id); if (r) r.inputSince = 0; }
  if (['waiting', 'done', 'error'].includes(st) && !isViewed(s)) notify(s, st);
  save();
  render();
}

function setAutoName(s, name, source) {
  if (s.named || !name) return;
  if (source === 'prompt' && s.nameSource === 'title') return;
  name = name.replace(/\s+/g, ' ').trim();
  if (name.length > 48) name = name.slice(0, 46) + '…';
  if (!name || s.name === name) return;
  s.name = name; s.nameSource = source;
  save(); render();
}

const WAIT_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
function onHook(sid, b) {
  const s = findS(sid);
  if (!s) return;
  if (b.session_id && b.session_id !== s.claudeId) { s.claudeId = b.session_id; save(); }
  if (b.transcript_path) s.transcript = b.transcript_path;
  switch (b.hook_event_name) {
    case 'SessionStart': if (s.status === 'off') setStatus(s, 'idle'); break;
    case 'UserPromptSubmit':
      s.started = true;
      s.lastActive = Date.now();
      if (typeof b.prompt === 'string' && !b.prompt.trim().startsWith('/')) setAutoName(s, b.prompt.split('\n')[0], 'prompt');
      setStatus(s, 'working', { error: null });
      break;
    case 'PreToolUse':
      if (WAIT_TOOLS.has(b.tool_name)) setStatus(s, 'waiting');
      else if (s.status !== 'waiting') setStatus(s, 'working');
      break;
    case 'PostToolUse': setStatus(s, 'working'); break;
    case 'PermissionRequest': setStatus(s, 'waiting'); break;
    case 'Notification': {
      const type = b.notification_type || '';
      if (type === 'permission_prompt' || type === 'elicitation_dialog' || (!type && /permission|разрешени/i.test(String(b.message || '')))) setStatus(s, 'waiting');
      break;
    }
    case 'Stop': if (s.status !== 'error') setStatus(s, isViewed(s) ? 'idle' : 'done'); break;
    case 'StopFailure': setStatus(s, 'error', { error: String(b.error || b.error_message || b.message || 'Ошибка API') }); break;
  }
}

// ---------- запуск сессий ----------
function transcriptExists(s, cwd) {
  if (!s.claudeId) return false;
  const c = [s.transcript, path.join(CLAUDE_PROJECTS, encodeCwd(cwd), s.claudeId + '.jsonl')].filter(Boolean);
  return c.some((f) => { try { return fs.statSync(f).size > 0; } catch { return false; } });
}

function claudeCmd(s) {
  const p = findP(s.projectId);
  let cwd = p && p.path;
  if (!cwd || !fs.existsSync(cwd)) cwd = HOME;
  if (s.resumeFailed) { s.claudeId = uid(); s.started = false; s.transcript = null; s.resumeFailed = false; }
  if (!s.claudeId) s.claudeId = uid();
  const resume = transcriptExists(s, cwd);
  const args = [WRAP, s.id, '--settings', HOOKS_FILE, resume ? '--resume' : '--session-id', s.claudeId];
  rt.set(s.id, { startedAt: Date.now(), usedResume: resume, killing: false, inputSince: 0 });
  save();
  return { cwd, args };
}

function startPane(s) {
  const { cwd, args } = claudeCmd(s);
  const cur = panes.get(s.id);
  let pane;
  if (cur) {
    tmux('respawn-pane', '-k', '-t', cur.pane, '-c', cwd, ...args);
    pane = cur.pane;
  } else {
    pane = tmux('new-window', '-d', '-t', 'myos-bg:', '-c', cwd, '-P', '-F', '#{pane_id}', ...args);
    if (pane) tmux('set-option', '-p', '-t', pane, '@myos_sid', s.id);
  }
  if (pane) panes.set(s.id, { pane, dead: false, activity: Date.now(), title: '', inMain: cur ? cur.inMain : false });
  return pane;
}

function show(s, focus) {
  ensureSlot();
  let target = panes.get(s.id);
  if (!target || target.dead) { startPane(s); target = panes.get(s.id); }
  if (!target) { toast('Не удалось запустить claude'); return; }
  const slot = slotPane();
  if (slot && slot !== target.pane) tmux('swap-pane', '-d', '-s', target.pane, '-t', slot);
  if (focus) tmux('select-pane', '-t', target.pane);
  const proj = findP(s.projectId);
  if (proj && proj.lastSid !== s.id) { proj.lastSid = s.id; save(); }
  if (s.status === 'done') setStatus(s, 'idle');
  scanTmux();
  if (shownCode && proj && shownCode !== proj.id) openCode(proj, false);
  render();
}

// ---------- код проекта: справа от Claude проводник (yazi) + редактор (micro) ----------
const CODE_CMD = path.join(APP, 'bin', 'myos-code');
function codePane(p) {
  const c = panes.get('code:' + p.id);
  if (c && !c.dead) return c.pane;
  const pane = tmux('new-window', '-d', '-t', 'myos-bg:', '-c', p.path, '-P', '-F', '#{pane_id}', CODE_CMD, p.path);
  if (pane) { tmux('set-option', '-p', '-t', pane, '@myos_sid', 'code:' + p.id); panes.set('code:' + p.id, { pane, dead: false, inMain: false }); }
  return pane;
}
function openCode(p, focus) {
  if (!p || !fs.existsSync(p.path)) return toast('Папки проекта нет');
  ensureSlot();
  const pane = codePane(p);
  if (!pane) return toast('Не удалось открыть код');
  const cur = shownCode && panes.get('code:' + shownCode);
  if (cur && cur.pane !== pane) tmux('swap-pane', '-d', '-s', pane, '-t', cur.pane);
  else if (!cur) { const slot = slotPane(); if (slot) tmux('join-pane', '-d', '-h', '-s', pane, '-t', slot, '-l', '50%'); }
  if (focus) tmux('select-pane', '-t', pane);
  scanTmux(); render();
}
function closeCode() {
  const cur = shownCode && panes.get('code:' + shownCode);
  if (cur) {
    const win = tmux('break-pane', '-d', '-s', cur.pane, '-P', '-F', '#{window_id}');
    if (win) tmux('move-window', '-d', '-s', win, '-t', 'myos-bg:');
  }
  scanTmux(); focusClaude(); render();
}
function toggleCode(p) {
  scanTmux();
  if (shownCode && (!p || p.id === shownCode)) return closeCode();
  if (!p) { const s = findS(shownSid) || selected().s; p = (s && findP(s.projectId)) || currentProject(); }
  if (!p) return toast('Сначала открой сессию');
  openCode(p, true);
}

function showHome() {
  const slot = slotPane();
  const home = homePane();
  if (slot && home && slot !== home) tmux('swap-pane', '-d', '-s', home, '-t', slot);
  scanTmux();
}

function killSessionPane(s) {
  const p = panes.get(s.id);
  if (!p) return;
  if (shownSid === s.id) showHome();
  const r = rt.get(s.id); if (r) r.killing = true;
  tmux('kill-pane', '-t', p.pane);
  panes.delete(s.id);
}

function onExit(sid, code) {
  const s = findS(sid);
  if (!s) return;
  const r = rt.get(sid) || {};
  if (r.killing) return setStatus(s, 'off');
  if (code !== 0) {
    if (r.usedResume && Date.now() - (r.startedAt || 0) < 5000) s.resumeFailed = true;
    setStatus(s, 'error', { error: `claude завершился с кодом ${code}` });
  } else setStatus(s, 'off');
}

// ---------- периодическая сверка с tmux ----------
const isForeign = () => { const pid = Number(tmux('display-message', '-p', '#{pid}')); return !!(SERVER_PID && pid && pid !== SERVER_PID); };
function retire() {
  if (retired) return;
  retired = true;
  clearTimeout(saveTimer);
  log(`retired: сокет занял другой сервер MyOS (мой pid ${SERVER_PID})`);
  clearTimeout(listenTimer);
  server.close();
  server.closeAllConnections();
}
// сокет пропал — просим свой сервер создать его заново (SIGUSR1 — штатная возможность tmux)
function reviveSocket() {
  if (!SOCK_PATH || !SERVER_PID || fs.existsSync(SOCK_PATH)) return false;
  log('socket lost, reviving');
  try { fs.mkdirSync(path.dirname(SOCK_PATH), { recursive: true, mode: 0o700 }); process.kill(SERVER_PID, 'SIGUSR1'); } catch (e) { log('revive', e.message); }
  return true;
}
// свежая дата — чистильщик /tmp не трогает файл
const touchSocket = () => { if (retired || !SOCK_PATH) return; const now = new Date(); try { fs.utimesSync(SOCK_PATH, now, now); } catch {} };

function tick() {
  if (retired || reviveSocket()) return;
  if (isForeign()) return retire();
  scanTmux();
  ensureSlot();
  const now = Date.now();
  for (const s of state.sessions) {
    const p = panes.get(s.id);
    const live = p && !p.dead;
    if (!live && ['idle', 'working', 'waiting'].includes(s.status)) setStatus(s, 'off');
    if (live && s.status === 'off') setStatus(s, 'idle');
    if (live && p.title) {
      const clean = p.title.replace(/^[^\p{L}\p{N}]+/u, '').trim();
      if (clean && !/^claude( code)?$/i.test(clean) && clean !== os.hostname() && !clean.includes('.local')) setAutoName(s, clean, 'title');
    }
    // ход прервали (Esc) — хук Stop не придёт; терминал молчит → считаем, что ждёт задачу
    if (live && s.status === 'working' && now - p.activity > 20000) setStatus(s, 'idle');
    if (s.status === 'done' && isViewed(s)) setStatus(s, 'idle');
  }
  render();
}

// ---------- история и папки ----------
async function listDirs() {
  const have = new Set(state.projects.map((p) => p.path));
  const out = [];
  for (const root of PROJECT_ROOTS) {
    let ents = [];
    try { ents = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(root, e.name);
      out.push({ label: e.name, sub: root === PROJECT_ROOTS[0] ? 'Developer' : 'Рабочий стол', path: full, disabled: have.has(full) });
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label, 'ru'));
}

async function readHead(file, bytes) {
  const fh = await fsp.open(file, 'r');
  try { const buf = Buffer.alloc(bytes); const { bytesRead } = await fh.read(buf, 0, bytes, 0); return buf.subarray(0, bytesRead).toString('utf8'); }
  finally { await fh.close(); }
}
const textOf = (c) => typeof c === 'string' ? c : Array.isArray(c) ? ((c.find((x) => x && x.type === 'text') || {}).text || '') : '';

async function listHistory(p) {
  const dir = path.join(CLAUDE_PROJECTS, encodeCwd(p.path));
  let files = [];
  try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  const known = new Set(state.sessions.map((s) => s.claudeId));
  const stats = (await Promise.all(files.map(async (f) => {
    try { const st = await fsp.stat(path.join(dir, f)); return { f, mtime: st.mtimeMs, size: st.size }; } catch { return null; }
  }))).filter((x) => x && x.size > 0 && !known.has(x.f.slice(0, -6))).sort((a, b) => b.mtime - a.mtime).slice(0, 40);
  const items = [];
  for (const x of stats) {
    let title = '', first = '';
    try {
      for (const line of (await readHead(path.join(dir, x.f), 384 * 1024)).split('\n')) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (['summary', 'custom-title', 'ai-title'].includes(j.type)) title = j.customTitle || j.aiTitle || j.summary || title;
        if (j.type === 'user' && !j.isMeta && j.message && !first) {
          const t = textOf(j.message.content).trim();
          if (t && !t.startsWith('<') && !t.startsWith('Caveat:')) first = t;
        }
      }
    } catch {}
    if (!title && !first) continue;
    const d = new Date(x.mtime);
    items.push({ claudeId: x.f.slice(0, -6), label: (title || first).split('\n')[0], sub: d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) });
  }
  return items;
}

// ---------- все переписки Claude Code → панель ----------
// Читаем ~/.claude/projects/*/*.jsonl: папку (cwd), название (своё /rename или то, что придумал Claude),
// первое сообщение. Файл перечитываем, только если он изменился.
const tcache = new Map(); // file -> { mtime, info }
const SKIP_CWD = /^\/(private\/)?(tmp|var\/folders)\//;
const cleanTitle = (t) => String(t || '').split('\n')[0].replace(/\s+/g, ' ').trim();

async function readTail(file, size, bytes) {
  const fh = await fsp.open(file, 'r');
  try {
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const txt = buf.subarray(0, bytesRead).toString('utf8');
    return start ? txt.slice(txt.indexOf('\n') + 1) : txt;
  } finally { await fh.close(); }
}

function scanLines(txt, info) {
  for (const line of txt.split('\n')) {
    if (line.charCodeAt(0) !== 123) continue; // '{'
    const isTitle = line.includes('"type":"ai-title"') || line.includes('"type":"custom-title"');
    const needCwd = !info.cwd && line.includes('"cwd":"');
    const needFirst = !info.first && line.includes('"type":"user"');
    if (!isTitle && !needCwd && !needFirst) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (needCwd && j.cwd) info.cwd = j.cwd;
    if (j.type === 'ai-title' && j.aiTitle) info.ai = cleanTitle(j.aiTitle);
    if (j.type === 'custom-title' && j.customTitle) info.custom = cleanTitle(j.customTitle);
    if (needFirst && j.type === 'user' && !j.isMeta && j.message) {
      const t = textOf(j.message.content).trim();
      if (t && !t.startsWith('<') && !t.startsWith('Caveat:')) info.first = cleanTitle(t);
    }
  }
}

async function scanTranscripts() {
  let dirs = [];
  try { dirs = await fsp.readdir(CLAUDE_PROJECTS); } catch { return []; }
  const out = [];
  for (const d of dirs) {
    const dir = path.join(CLAUDE_PROJECTS, d);
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(dir, f);
      let st; try { st = await fsp.stat(file); } catch { continue; }
      if (!st.size) continue;
      let c = tcache.get(file);
      if (!c || c.mtime !== st.mtimeMs) {
        const info = c ? { ...c.info } : { claudeId: f.slice(0, -6), file, born: st.birthtimeMs || st.mtimeMs };
        try {
          // первый раз — файл целиком; потом — только хвост (новые заголовки дописываются в конец)
          scanLines(c ? await readTail(file, st.size, 1 << 20) : await fsp.readFile(file, 'utf8'), info);
        } catch (e) { log('scan', file, e.message); }
        info.mtime = st.mtimeMs;
        c = { mtime: st.mtimeMs, info };
        tcache.set(file, c);
      }
      out.push(c.info);
    }
  }
  return out;
}

const titleOf = (i) => i.custom || i.ai || i.first || '';
const projectName = (cwd) => cwd === HOME ? '~ домашняя папка' : path.basename(cwd);

let syncing = false;
async function syncAll(manual) {
  if (syncing) return;
  syncing = true;
  try {
    const infos = await scanTranscripts();
    // переписку удалили (или Claude сам почистил старую) — убираем и из панели
    const before = state.sessions.length;
    state.sessions = state.sessions.filter((s) => !(s.started && s.transcript && !isLive(s) && s.id !== shownSid && !fs.existsSync(s.transcript)));
    const removed = before - state.sessions.length;
    const firstImport = !state.imported;
    const byClaude = new Map(state.sessions.map((s) => [s.claudeId, s]));
    let added = 0, changed = false;
    for (const i of infos) {
      if (!i.cwd || SKIP_CWD.test(i.cwd) || !i.first) continue; // пустые и служебные пропускаем
      if ((state.deleted || []).includes(i.claudeId)) continue; // удалена в MyOS
      const title = titleOf(i);
      const s = byClaude.get(i.claudeId);
      if (s) {
        if (!s.transcript) { s.transcript = i.file; changed = true; }
        if (i.mtime > (s.lastActive || 0) + 5000) { s.lastActive = i.mtime; changed = true; }
        if (!s.named && title && s.name !== title && !isLive(s)) { s.name = title.slice(0, 60); s.nameSource = 'history'; changed = true; }
        continue;
      }
      let p = state.projects.find((x) => x.path === i.cwd);
      if (!p) {
        if (!fs.existsSync(i.cwd)) continue;
        p = { id: uid(), name: projectName(i.cwd), path: i.cwd, collapsed: false, createdAt: Date.now() };
        state.projects.push(p);
      }
      const ns = { id: uid(), projectId: p.id, claudeId: i.claudeId, transcript: i.file, name: title.slice(0, 60) || 'Без названия',
        named: false, nameSource: 'history', status: 'off', started: true, createdAt: i.born, updatedAt: i.mtime, lastActive: i.mtime };
      state.sessions.push(ns);
      byClaude.set(i.claudeId, ns);
      added++;
    }
    if (firstImport) {
      // первый раз: свежие проекты наверх, давно не тронутые — свернуть
      const last = (p) => Math.max(0, ...state.sessions.filter((s) => s.projectId === p.id).map((s) => s.updatedAt || 0));
      state.projects.sort((a, b) => last(b) - last(a));
      for (const p of state.projects) p.collapsed = Date.now() - last(p) > 3 * 86400e3;
      state.imported = true;
    }
    if (added || changed || removed || firstImport) { save(); render(); }
    if (manual || firstImport) toast(added ? `Добавлено сессий: ${added}` : 'Новых сессий нет');
  } finally { syncing = false; }
}

// ---------- действия ----------
function newSession(p, fromHistory) {
  if (fromHistory) return createSession(p, { claudeId: fromHistory.claudeId, started: true, name: fromHistory.label.slice(0, 60), nameSource: 'history' });
  focusPanel();
  askInput(`Название сессии (${p.name.slice(0, 16)})`, '', (v) => createSession(p, v ? { name: v.slice(0, 60), named: true } : {}), '⏎ пусто — назовёт Claude');
}

function createSession(p, extra) {
  const n = state.sessions.filter((x) => x.projectId === p.id).length + 1;
  const s = { id: uid(), projectId: p.id, claudeId: uid(), name: 'Новая сессия ' + n, named: false, status: 'off', createdAt: Date.now(), updatedAt: Date.now(), lastActive: Date.now(), started: false, ...extra };
  p.collapsed = false;
  state.sessions.push(s);
  save();
  ui.selKey = 's:' + s.id;
  show(s, true);
}

const projLabel = (p) => !p ? '?' : p.path === HOME ? '~' : p.name;

function ensureProject(raw) {
  const full = path.resolve(String(raw).replace(/^~(?=$|\/)/, HOME));
  let ok = false; try { ok = fs.statSync(full).isDirectory(); } catch {}
  if (!ok) { toast('Нет такой папки: ' + raw); return null; }
  let p = state.projects.find((x) => x.path === full);
  if (!p) { p = { id: uid(), name: projectName(full), path: full, createdAt: Date.now() }; state.projects.push(p); save(); }
  return p;
}

async function folderChoices() {
  const cur = currentProject();
  const known = state.projects.map((p) => {
    const ss = state.sessions.filter((s) => s.projectId === p.id);
    return { p, n: ss.length, last: Math.max(0, ...ss.map(act)) };
  }).sort((a, b) => (b.p === cur) - (a.p === cur) || b.last - a.last);
  const items = known.map(({ p, n }) => ({ label: p.path === HOME ? '~ домашняя папка' : p.name, sub: n ? `${n} сесс.` : '', path: p.path }));
  for (const d of await listDirs()) if (!state.projects.some((p) => p.path === d.path)) items.push({ label: d.label, sub: d.sub, path: d.path });
  return items;
}

function startNewSession() {
  const fid = (selected().folder || {}).id || null;
  focusPanel();
  openPick({ title: 'Новая сессия — в какой папке?', allowPath: true, load: folderChoices, done: (it) => {
    const p = ensureProject(it.path);
    if (!p) return;
    askInput(`Название (${projLabel(p).slice(0, 18)})`, '', (v) => createSession(p, { folderId: fid, ...(v ? { name: v.slice(0, 60), named: true } : {}) }), '⏎ пусто — назовёт Claude');
  } });
}

// поиск по сессиям: фильтрует список прямо во время набора
function startSearch() {
  focusPanel();
  askInput('Поиск: проект или название', ui.filter || '', (v) => { ui.filter = v; ui.scroll = 0; render(); },
    '⏎ готово · Esc сбросить', (v) => { ui.filter = v; ui.scroll = 0; ui.selKey = null; });
}

// сессия могла остаться открытой в обычном окне Терминала — не открываем её второй раз молча
function openedElsewhere(s) {
  if (isLive(s) || !s.transcript) return false;
  try { return Date.now() - fs.statSync(s.transcript).mtimeMs < 90 * 1000; } catch { return false; }
}
function openSafe(s, focus) {
  if (!openedElsewhere(s)) return show(s, focus);
  focusPanel();
  askConfirm('Открыта в другом окне. Открыть?', () => show(s, focus));
}

function addProjects(paths) {
  for (const raw of paths) {
    const full = path.resolve(String(raw).replace(/^~(?=$|\/)/, HOME));
    let ok = false; try { ok = fs.statSync(full).isDirectory(); } catch {}
    if (!ok) { toast('Нет такой папки: ' + raw); continue; }
    if (state.projects.some((p) => p.path === full)) continue;
    const p = { id: uid(), name: path.basename(full), path: full, collapsed: false, createdAt: Date.now() };
    state.projects.push(p);
    ui.selKey = 'p:' + p.id;
  }
  save(); render();
}

function deleteSession(s) {
  killSessionPane(s);
  state.sessions = state.sessions.filter((x) => x.id !== s.id);
  save(); render();
}

function removeProject(p) {
  for (const s of state.sessions.filter((x) => x.projectId === p.id)) killSessionPane(s);
  state.sessions = state.sessions.filter((x) => x.projectId !== p.id);
  state.projects = state.projects.filter((x) => x.id !== p.id);
  save(); render();
}

function nextAttention(dir = 1) {
  const list = state.sessions;
  if (!list.length) return;
  const i = list.findIndex((s) => s.id === shownSid);
  for (let k = 1; k <= list.length; k++) {
    const s = list[(i + dir * k + list.length * 2) % list.length];
    if (['waiting', 'error', 'done'].includes(s.status) && s.id !== shownSid) { ui.selKey = 's:' + s.id; return show(s, true); }
  }
  toast('Никто не ждёт внимания');
}

function navSession(dir) {
  const order = numbered();
  if (!order.length) return;
  let i = order.findIndex((s) => s.id === shownSid);
  i = i < 0 ? 0 : (i + dir + order.length) % order.length;
  ui.selKey = 's:' + order[i].id;
  openSafe(order[i], true);
}

// ---------- отрисовка ----------
const E = '\x1b[';
const c256 = (n) => `${E}38;5;${n}m`;
const bg256 = (n) => `${E}48;5;${n}m`;
const RESET = `${E}0m`, BOLD = `${E}1m`, DIM = c256(242);
const COL = { off: 240, idle: 250, working: 75, waiting: 221, done: 78, error: 203, accent: 173, muted: 246, sel: 237 };
// Клодик — пиксельный человечек из заставки Claude Code. В строке — его голова «▛█▜» (вырезы = глаза).
// Цвет — по статусу; пока Claude работает — Клодик оглядывается по сторонам.
const ICON_COL = { off: 130, idle: 173, working: 208, waiting: 221, done: 78, error: 203 };
const ICON_W = 3;
const STATUS_TEXT = { off: 'не запущена', idle: 'свободна', working: 'работает', waiting: 'ждёт ответа', done: 'готово', error: 'ошибка' };
const STATUS_TAG = { working: 'работает', waiting: 'ждёт', done: 'готово', error: 'ошибка' };
const LOOK = ['▛█▜', '▛█▛', '▛█▜', '▜█▜']; // прямо → вправо → прямо → влево
let spinFrame = 0;
const clawdFace = (st) => (st === 'working' ? LOOK[spinFrame % LOOK.length] : '▛█▜');
const claudeIcon = (st) => `${c256(ICON_COL[st] || 173)}${clawdFace(st)}${RESET}`;
// самый важный статус в группе — для одного значка у папки
const topStatus = (sts) => ['waiting', 'error', 'done', 'working'].find((st) => sts.includes(st)) || null;
// большой Клодик для шапки; пока кто-то работает — шагает
const CLAWD = [' ▐▛███▜▌ ', '▝▜█████▛▘', '  ▘▘ ▝▝  '];
const CLAWD_WALK = '  ▝▝ ▘▘  ';

const ui = { selKey: null, scroll: 0, mode: 'list', input: null, confirm: null, pick: null, help: false, toast: '', toastUntil: 0, rowMap: [] };

const W = () => process.stdout.columns || SIDE_W;
const H = () => process.stdout.rows || 30;
const width = (str) => [...str].length;
function fit(str, n) {
  const a = [...str];
  if (a.length <= n) return str + ' '.repeat(n - a.length);
  return a.slice(0, Math.max(0, n - 1)).join('') + '…';
}
function ago(ts) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'сейчас';
  if (s < 3600) return Math.floor(s / 60) + 'м';
  if (s < 86400) return Math.floor(s / 3600) + 'ч';
  return Math.floor(s / 86400) + 'д';
}

// новые сессии сверху
const sessionsOf = (p) => state.sessions.filter((s) => s.projectId === p.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
const DAY = 86400e3;
const folderOf = (s) => (s && s.folderId && state.folders.find((f) => f.id === s.folderId)) || null;
// свежая = за последние N дней, или сейчас запущена / горит статусом / открыта справа
const isRecent = (s) => Date.now() - act(s) < (state.settings.days || 4) * DAY || isLive(s) || s.id === shownSid ||
  ['waiting', 'done', 'error', 'working'].includes(s.status);
const byAct = (a, b) => act(b.s) - act(a.s);

// сверху мои папки (в них — всё, что я туда положил), ниже «Без папки» — только свежие
function rows() {
  const every = state.sessions.map((s) => ({ key: 's:' + s.id, s, p: findP(s.projectId) })).filter((r) => r.p);
  const all = every.filter((r) => !r.s.hidden);
  const hid = every.filter((r) => r.s.hidden).sort(byAct);
  const hiddenRows = () => [
    { key: 'h:', hiddenFolder: true, count: hid.length, sts: hid.map((r) => r.s.status) },
    ...(state.settings.hiddenOpen ? hid.map((r) => ({ ...r, inFolder: true })) : []),
  ];
  const q = (ui.filter || '').toLowerCase();
  if (q) return every.filter((r) => (projLabel(r.p) + ' ' + r.s.name + ' ' + ((folderOf(r.s) || {}).name || '')).toLowerCase().includes(q)).sort(byAct);
  const out = [];
  for (const f of state.folders) {
    const inF = all.filter((r) => r.s.folderId === f.id).sort(byAct);
    out.push({ key: 'f:' + f.id, folder: f, count: inF.length, sts: inF.map((r) => r.s.status) });
    if (!f.collapsed) for (const r of inF) out.push({ ...r, inFolder: true });
  }
  const loose = all.filter((r) => !folderOf(r.s));
  const fresh = loose.filter((r) => isRecent(r.s));
  const old = loose.length - fresh.length;
  const list = state.settings.showAll ? loose : fresh;
  const hasF = state.folders.length > 0;
  if (hasF) out.push({ key: 'u:', unfiled: true, count: list.length });
  if (!(hasF && state.settings.unfiledCollapsed)) {
    out.push(...list.sort(byAct));
    if (old) out.push({ key: 'old:', old: true, count: old, showingAll: !!state.settings.showAll });
  }
  out.push(...hiddenRows());
  return out;
}

// куда упадёт перетаскиваемая сессия (по строке под курсором)
function dropTarget(y) {
  const hit = ui.rowMap[y - 1];
  if (!hit || !hit.key) return null;
  const k = hit.key;
  if (k.startsWith('f:') || k === 'u:' || k === 'h:') return k;
  if (k === 'old:') return 'u:';
  if (k.startsWith('s:')) { const s = findS(k.slice(2)); if (s && s.hidden) return 'h:'; const f = folderOf(s); return f ? 'f:' + f.id : 'u:'; }
  return null;
}

function toast(t) { ui.toast = t; ui.toastUntil = Date.now() + 3500; render(); setTimeout(render, 3600); }

// ---------- кнопки ----------
const BTN = { normal: [252, 238], primary: [16, 173], warn: [16, 221], danger: [203, 238] };
// ряд кнопок: строка + области для клика (x — 1-based колонки)
function buttonRow(items, startCol = 2) {
  let str = '', x = startCol;
  const regions = [];
  for (const b of items) {
    const label = ` ${b.label} `;
    const [fg, bg] = BTN[b.style || 'normal'];
    str += `${c256(fg)}${bg256(bg)}${label}${RESET} `;
    regions.push({ x1: x, x2: x + width(label) - 1, act: b.act });
    x += width(label) + 1;
  }
  return { str, regions };
}

// обрезка по видимой ширине (escape-коды цвета не считаются)
function clip(str, n) {
  let out = '', vis = 0;
  for (let i = 0; i < str.length;) {
    if (str[i] === '\x1b') { const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(str.slice(i)); if (m) { out += m[0]; i += m[0].length; continue; } }
    const ch = String.fromCodePoint(str.codePointAt(i));
    if (vis >= n) break;
    out += ch; vis++; i += ch.length;
  }
  return out;
}

let lastFrame = '';
function render() {
  if (!process.stdout.isTTY) return;
  const w = W(), h = H();
  const L = [];
  const line = (s = '') => L.push(s);
  ui.buttons = [];
  const place = (row, y) => { for (const r of row.regions) ui.buttons.push({ y, ...r }); };
  // кнопка под мышкой — светлее (перекрашиваем её фон в готовой строке)
  const hoverize = (row, y) => {
    if (!ui.hoverBtn) return row.str;
    const r = row.regions.find((q) => `${y}:${q.x1}` === ui.hoverBtn);
    if (!r) return row.str;
    let i = 0, out = '';
    for (const seg of row.str.split(RESET)) {
      out += (i === row.regions.indexOf(r) ? seg.replace(/\x1b\[48;5;\d+m/, bg256(244)) : seg) + RESET;
      i++;
    }
    return out.slice(0, -RESET.length);
  };

  // шапка + кнопки
  const bell = state.settings.notify ? '' : `${DIM}без звука${RESET}`;
  const anyWorking = state.sessions.some((s) => s.status === 'working');
  const liveN = state.sessions.filter((s) => isLive(s)).length;
  const legs = anyWorking && spinFrame % 2 ? CLAWD_WALK : CLAWD[2];
  const C = c256(173);
  // справа от Клодика: сводка, открытая сейчас сессия и её статус
  const cur = findS(shownSid);
  const curW = Math.max(4, w - 13);
  line(` ${C}${CLAWD[0]}${RESET}  ${BOLD}MyOS${RESET} ${DIM}${liveN ? `запущено: ${liveN}` : 'всё спит'}${RESET} ${bell}`);
  line(` ${C}${CLAWD[1]}${RESET}  ${cur ? `${c256(255)}${BOLD}${fit(cur.name, curW)}${RESET}` : `${DIM}сессия не открыта${RESET}`}`);
  line(` ${C}${legs}${RESET}  ${retired ? `${c256(COL.error)}MyOS открыта в другом окне${RESET}` : portBusy ? `${c256(COL.error)}порт ${PORT} занят — нет статусов${RESET}` : cur ? `${c256(ICON_COL[cur.status] || 173)}● ${STATUS_TEXT[cur.status] || ''}${RESET}` : ''}`);
  const attn = state.sessions.filter((s) => ['waiting', 'done', 'error'].includes(s.status)).length;
  const top = buttonRow([
    { label: '+ Сессия', act: 'new', style: 'primary' },
    { label: shownCode ? '✕ Код' : '</> Код', act: 'code', style: shownCode ? 'warn' : 'normal' },
    { label: '/', act: 'search' },
    ...(attn ? [{ label: `▛█▜ ${attn}`, act: 'attn', style: 'warn' }] : []),
    { label: '⋯', act: 'menu' },
  ]);
  place(top, L.length); line(' ' + hoverize(top, L.length));
  line(` ${c256(ICON_COL.working)}▛█▜${DIM} работает ${claudeIcon('waiting')}${DIM} ждёт ${claudeIcon('done')}${DIM} готово ${claudeIcon('error')}${DIM} ошибка${RESET}`);

  let footer;
  let footBtn = null;
  if (ui.mode === 'input') footer = [`${c256(COL.accent)}${ui.input.label}${RESET}`, `› ${ui.input.value}`, `${DIM}${ui.input.hint || '⏎ готово · Esc отмена'}${RESET}`];
  else if (ui.mode === 'confirm') {
    footBtn = buttonRow([{ label: 'Да', act: 'yes', style: 'danger' }, { label: 'Нет', act: 'no' }]);
    footer = [`${c256(COL.error)}${ui.confirm.text}${RESET}`, footBtn.str];
  } else if (ui.mode === 'pick') footer = [ui.pick.multi ? `${DIM}пробел/клик отметить · ⏎ добавить${RESET}` : `${DIM}⏎ или клик — выбрать${RESET}`, `${DIM}Esc отмена · печатай для поиска${RESET}`];
  else if (ui.mode === 'ctx') footer = [`${DIM}⏎ или клик — выбрать${RESET}`, `${DIM}Esc или клик мимо — закрыть${RESET}`];
  else if (ui.drag && ui.drag.moved) footer = [`${c256(COL.waiting)}Отпусти над папкой${RESET}`, `${DIM}или над «Без папки»${RESET}`];
  else {
    const { s, folder, isFolderRow } = selected();
    if (s) footBtn = buttonRow([
      isLive(s) ? { label: '■ Стоп', act: 'stop' } : { label: '▶ Открыть', act: 'open', style: 'primary' },
      { label: '✎ Имя', act: 'rename' }, { label: '⋯ Ещё', act: 'more' }, { label: '✕', act: 'delete', style: 'danger' },
    ]);
    else if (isFolderRow && folder) footBtn = buttonRow([{ label: '+ Сессия сюда', act: 'new', style: 'primary' }, { label: '✎ Имя', act: 'rename' }, { label: '✕', act: 'delete', style: 'danger' }]);
    footer = [...(footBtn ? [footBtn.str] : []), `${DIM}два пальца — меню · ? клавиши${RESET}`];
  }
  if (ui.toast && Date.now() < ui.toastUntil) footer.unshift(`${c256(COL.waiting)}${ui.toast}${RESET}`);
  if (footBtn) {
    const idx = footer.indexOf(footBtn.str);
    place(footBtn, h - footer.length + idx);
  }

  const bodyH = Math.max(3, h - L.length - footer.length - 1);
  ui.rowMap = [];

  if (ui.help) {
    const help = [
      `${BOLD}Везде (и внутри Claude)${RESET}`,
      '⌃\\      панель ⇄ Claude', '⌥↑ ⌥↓    пред./след. сессия',
      '⌥1…⌥9   сессия по номеру', '⌥N      новая сессия', '⌥G      кто ждёт внимания',
      '⌥E      код проекта (файлы)', '⌥R      переименовать', '⌥H      скрыть / вернуть', '⌥W      остановить сессию', '⌥S      перейти в панель',
      '⌥Q      свернуть MyOS', '⌥/      эта справка', '',
      `${BOLD}В панели${RESET}`,
      '↑↓ jk   выбор', '⏎ клик  открыть', 'пробел  показать, не уходя', '/       поиск (по всем, и старым)',
      'Esc     сбросить поиск / в Claude', 'n       новая сессия', 'f       новая папка',
      'c       код проекта', 'два пальца  меню сессии', 'e       то же меню с клавиатуры',
      'm       сессию в папку', 'зажать+тянуть  в папку мышкой', 'h       скрыть / вернуть',
      'r d     имя / удалить',
      'Tab     свернуть папку', 'J K     папку ниже/выше', '[ ]     панель уже/шире',
      's R     стоп / перезапуск', 'g b q   внимание/звук/скрыть', '',
      `${DIM}⌥ работает, если в Терминале${RESET}`, `${DIM}включено «Option как Meta»${RESET}`,
    ];
    for (const hl of help.slice(0, bodyH)) line(' ' + hl);
  } else if (ui.mode === 'pick') {
    const pk = ui.pick;
    line(` ${BOLD}${fit(pk.title, w - 2)}${RESET}`);
    line(` ${c256(COL.accent)}/${RESET} ${pk.filter}${DIM}${pk.filter ? '' : (pk.multi || pk.allowPath ? 'поиск или путь ~/…' : 'поиск')}${RESET}`);
    const items = pickItems();
    if (pk.loading) line(`${DIM} загружаю…${RESET}`);
    else if (!items.length) line(`${DIM} ничего не нашлось${RESET}`);
    const listH = bodyH - 2;
    pk.sel = Math.min(pk.sel, Math.max(0, items.length - 1));
    if (pk.sel < pk.scroll) pk.scroll = pk.sel;
    if (pk.sel >= pk.scroll + listH) pk.scroll = pk.sel - listH + 1;
    items.slice(pk.scroll, pk.scroll + listH).forEach((it, k) => {
      const i = pk.scroll + k;
      const mark = pk.multi ? (it.disabled ? `${DIM}✓${RESET} ` : pk.checked.has(it.path) ? `${c256(COL.done)}◉${RESET} ` : `${DIM}○${RESET} `) : '';
      const subW = width(it.sub) + 1;
      const nameW = w - 3 - (pk.multi ? 2 : 0) - subW;
      const txt = `${mark}${it.disabled ? DIM : ''}${fit(it.label, nameW)}${RESET} ${DIM}${it.sub}${RESET}`;
      ui.rowMap[L.length] = { pick: i };
      line(i === pk.sel ? `${bg256(COL.sel)} ${txt}${bg256(COL.sel)}${E}K${RESET}` : ` ${txt}`);
    });
  } else {
    if (ui.filter && ui.mode !== 'input') {
      line(` ${c256(COL.accent)}/${RESET} ${ui.filter}  ${DIM}Esc сбросить${RESET}`);
    }
    const R = rows();
    if (!R.length) line(ui.filter ? `${DIM} Ничего не нашлось${RESET}` : `${DIM} Сессий пока нет — нажми + Сессия${RESET}`);
    let si = R.findIndex((r) => r.key === ui.selKey);
    if (si < 0 && R.length) { si = 0; ui.selKey = R[0].key; }
    if (si < ui.scroll) ui.scroll = si;
    if (si >= ui.scroll + bodyH) ui.scroll = si - bodyH + 1;
    ui.scroll = Math.max(0, Math.min(ui.scroll, Math.max(0, R.length - bodyH)));
    const nums = new Map(numbered().slice(0, 9).map((s, i) => [s.id, i + 1]));
    const drop = ui.drag && ui.drag.moved ? dropTarget(ui.drag.overY) : null;
    const days = state.settings.days || 4;
    const wrapBg = (txt, bg) => `${bg256(bg)}${txt.split(RESET).join(RESET + bg256(bg))}${E}K${RESET}`;
    R.slice(ui.scroll, ui.scroll + bodyH).forEach((r) => {
      const sel = r.key === ui.selKey;
      let txt;
      if (r.s) {
        const s = r.s;
        const tag = STATUS_TAG[s.status];
        const t = tag || ago(act(s));
        const shown = s.id === shownSid;
        const dragging = ui.drag && ui.drag.moved && ui.drag.sid === s.id;
        const bar = dragging ? `${c256(COL.waiting)}⇅${RESET}` : shown ? `${c256(COL.accent)}▌${RESET}` : ' ';
        const hot = ['waiting', 'done', 'error'].includes(s.status);
        const nameCol = hot ? c256(COL[s.status]) + BOLD : s.status === 'off' || s.hidden ? c256(COL.off) : c256(shown ? 255 : 250);
        // проект первым: «aalam · Видео-презентация»; горящий статус красит всю строку
        const projCol = hot ? c256(COL[s.status]) + BOLD : s.hidden ? c256(241) : s.status === 'off' ? c256(137) : c256(COL.accent) + BOLD;
        let proj = projLabel(r.p);
        if (width(proj) > 14) proj = [...proj].slice(0, 13).join('') + '…';
        const num = nums.get(s.id);
        const ind = r.inFolder ? ' ' : '';
        const nameW = w - 8 - (ICON_W - 1) - width(t) - 1 - ind.length;
        const restW = Math.max(4, nameW - width(proj) - 3);
        txt = `${bar}${DIM}${num || ' '}${RESET}${ind} ${claudeIcon(s.status)} ${projCol}${proj}${RESET}${DIM} · ${RESET}${nameCol}${fit(s.name, restW)}${RESET}${sel ? bg256(COL.sel) : ''} ${tag ? c256(ICON_COL[s.status]) : DIM}${t}${RESET}`;
      } else if (r.folder) {
        const f = r.folder;
        const st = topStatus(r.sts);
        const icons = st ? claudeIcon(st) : '';
        const cnt = String(r.count);
        txt = `${DIM}${f.collapsed ? '▸' : '▾'}${RESET} ${c256(223)}${BOLD}${fit(f.name, Math.max(4, w - 5 - (st ? ICON_W : 0) - cnt.length))}${RESET}${sel ? bg256(COL.sel) : ''}${icons} ${DIM}${cnt}${RESET}`;
      } else if (r.hiddenFolder) {
        const st = topStatus(r.sts);
        const icons = st ? claudeIcon(st) : '';
        const cnt = String(r.count);
        txt = `${DIM}${state.settings.hiddenOpen ? '▾' : '▸'}${RESET} ${c256(245)}${fit('Скрытые', Math.max(4, w - 5 - (st ? ICON_W : 0) - cnt.length))}${RESET}${sel ? bg256(COL.sel) : ''}${icons} ${DIM}${cnt}${RESET}`;
      } else if (r.unfiled) {
        const label = state.settings.showAll ? 'Без папки · все' : `Без папки · ${days} дн.`;
        const cnt = String(r.count);
        txt = `${DIM}${state.settings.unfiledCollapsed ? '▸' : '▾'} ${fit(label, Math.max(4, w - 4 - cnt.length))} ${cnt}${RESET}`;
      } else if (r.old) {
        txt = r.showingAll ? `${DIM}   − скрыть старше ${days} дн.${RESET}` : `${DIM}   + ещё ${r.count} старше ${days} дн.${RESET}`;
      }
      ui.rowMap[L.length] = { key: r.key };
      const hov = ui.hoverY === L.length && !sel;
      line(drop && r.key === drop ? wrapBg(txt, 24) : r.s && r.s.id === shownSid ? wrapBg(txt, 238) : sel ? wrapBg(txt, 236) : hov ? wrapBg(txt, 235) : txt);
    });
  }

  while (L.length < h - footer.length) line('');
  for (const f of footer) line(' ' + f);
  if (ui.mode === 'ctx' && ui.ctx) {
    const c = ui.ctx;
    const bw = Math.max(16, w - 1);
    const boxH = c.items.length + 2;
    let top = Math.min(c.y, h - boxH);         // строка под кликом (0-based)
    top = Math.max(0, top);
    const B = c256(244), inner = bw - 2;
    const tt = [...` ${c.title} `];
    const title = tt.length > inner - 2 ? tt.slice(0, Math.max(1, inner - 4)).join('') + '… ' : tt.join('');
    L[top] = `${B}╭─${RESET}${BOLD}${title}${RESET}${B}${'─'.repeat(Math.max(0, inner - 1 - width(title)))}╮${RESET}`;
    c.items.forEach((it, i) => {
      const y = top + 1 + i;
      if (it === '-') { L[y] = `${B}├${'─'.repeat(inner)}┤${RESET}`; return; }
      const col = it.danger ? c256(COL.error) : c256(252);
      const body = ` ${fit(it.label, inner - 1)}`;
      L[y] = i === c.sel ? `${B}│${RESET}${bg256(COL.accent)}${c256(16)}${body}${RESET}${B}│${RESET}` : `${B}│${RESET}${col}${body}${RESET}${B}│${RESET}`;
      ui.rowMap[y] = { ctx: i };
    });
    L[top + boxH - 1] = `${B}╰${'─'.repeat(inner)}╯${RESET}`;
    for (let y = top; y < top + boxH; y++) if (!ui.rowMap[y] || ui.rowMap[y].ctx === undefined) ui.rowMap[y] = { ctxFrame: true };
  }
  const frame = L.slice(0, h).map((l, i) => `${E}${i + 1};1H${clip(l, w)}${RESET}${E}K`).join('');
  const cursor = ui.mode === 'input' ? `${E}${h - footer.length + (ui.toast && Date.now() < ui.toastUntil ? 2 : 1) + 1};${3 + width(ui.input.value) + 1}H${E}?25h` : `${E}?25l`;
  const out = frame + cursor;
  if (out === lastFrame) return;
  lastFrame = out;
  process.stdout.write(`${E}?2026h` + out + `${E}?2026l`);
}

function pickItems() {
  const pk = ui.pick;
  const q = pk.filter.toLowerCase();
  if ((pk.multi || pk.allowPath) && /^[~/]/.test(pk.filter)) return [{ label: pk.filter, sub: 'путь', path: pk.filter, manual: true }];
  return pk.items.filter((it) => !q || it.label.toLowerCase().includes(q));
}

// ---------- ввод ----------
function selected() {
  const k = ui.selKey || '';
  if (k.startsWith('s:')) { const s = findS(k.slice(2)); return { s, p: s && findP(s.projectId), folder: folderOf(s) }; }
  if (k.startsWith('f:')) return { folder: state.folders.find((f) => f.id === k.slice(2)) || null, isFolderRow: true };
  return {};
}

function moveSel(d) {
  const R = rows();
  if (!R.length) return;
  let i = R.findIndex((r) => r.key === ui.selKey);
  i = Math.max(0, Math.min(R.length - 1, (i < 0 ? 0 : i) + d));
  ui.selKey = R[i].key;
  render();
}

function activate(focus) {
  const k = ui.selKey || '';
  const { s, folder } = selected();
  if (s) return openSafe(s, focus);
  if (folder) { folder.collapsed = !folder.collapsed; save(); return render(); }
  if (k === 'u:') { state.settings.unfiledCollapsed = !state.settings.unfiledCollapsed; save(); return render(); }
  if (k === 'old:') { state.settings.showAll = !state.settings.showAll; save(); return render(); }
  if (k === 'h:') { state.settings.hiddenOpen = !state.settings.hiddenOpen; save(); return render(); }
}

// ---------- скрыть / удалить ----------
function hideSession(s, v) {
  if (!s || !!s.hidden === v) return;
  s.hidden = v;
  ui.selKey = 's:' + s.id;
  save(); toast(v ? 'Скрыто — лежит в «Скрытых»' : 'Возвращено из «Скрытых»');
}

// удалить по-настоящему: переписку Claude — в ~/.myos/trash (её можно вернуть руками), из панели — насовсем
function trashSession(s) {
  if (!s) return;
  killSessionPane(s);
  try {
    if (s.transcript && fs.existsSync(s.transcript)) {
      const dir = path.join(DATA, 'trash');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const p = findP(s.projectId);
      fs.writeFileSync(path.join(dir, `${stamp}_${s.claudeId}.info.json`), JSON.stringify({ name: s.name, cwd: p && p.path, claudeId: s.claudeId, from: s.transcript }, null, 2));
      for (const f of [s.transcript, s.transcript.replace(/\.jsonl$/, '')]) {
        if (fs.existsSync(f)) fs.renameSync(f, path.join(dir, `${stamp}_${path.basename(f)}`));
      }
    }
  } catch (e) { log('trash', e.message); return toast('Не удалось удалить: ' + e.message); }
  state.deleted = [...(state.deleted || []), s.claudeId].slice(-5000);
  state.sessions = state.sessions.filter((x) => x.id !== s.id);
  if (ui.selKey === 's:' + s.id) ui.selKey = null;
  save(); toast('Удалено · копия в ~/.myos/trash');
}
function askDelete(s) {
  focusPanel();
  const warn = openedElsewhere(s) ? ' Открыта в другом окне!' : '';
  askConfirm(`Удалить «${s.name.slice(0, 14)}» навсегда?${warn}`, () => trashSession(s));
}

// ---------- контекстное меню (правый клик / два пальца) ----------
function sessionMenuItems(s) {
  return [
    { label: '▶ Открыть', run: () => { ui.selKey = 's:' + s.id; openSafe(s, true); } },
    { label: '</> Код проекта', run: () => { const p = findP(s.projectId); if (shownSid !== s.id) show(s, false); toggleCode(p); } },
    { label: '✎ Переименовать', run: () => { ui.selKey = 's:' + s.id; onKey('r'); } },
    { label: '⇢ В папку…', run: () => pickFolder(s) },
    s.hidden ? { label: '↩ Вернуть из скрытых', run: () => hideSession(s, false) } : { label: '◌ Скрыть', run: () => hideSession(s, true) },
    '-',
    ...(isLive(s) ? [{ label: '■ Остановить', run: () => { killSessionPane(s); setStatus(s, 'off'); } }] : []),
    { label: '↻ Перезапустить', run: () => { s.error = null; startPane(s); show(s, true); } },
    '-',
    { label: '✕ Удалить', danger: true, run: () => askDelete(s) },
  ];
}
function openCtx(key, y) {
  let items = null, title = '';
  if (key.startsWith('s:')) { const s = findS(key.slice(2)); if (!s) return; items = sessionMenuItems(s); title = s.name; }
  else if (key.startsWith('f:')) {
    const f = state.folders.find((x) => x.id === key.slice(2)); if (!f) return;
    title = f.name;
    items = [
      { label: '+ Новая сессия сюда', run: () => { ui.selKey = key; startNewSession(); } },
      { label: '✎ Переименовать папку', run: () => { ui.selKey = key; onKey('r'); } },
      '-',
      { label: '✕ Удалить папку', danger: true, run: () => askConfirm(`Удалить папку «${f.name.slice(0, 16)}»? Сессии останутся`, () => deleteFolder(f)) },
    ];
  } else if (key === 'h:') {
    title = 'Скрытые';
    items = [
      { label: state.settings.hiddenOpen ? '▸ Свернуть' : '▾ Развернуть', run: () => activate(false) },
      { label: '↩ Вернуть все', run: () => { for (const s of state.sessions) s.hidden = false; save(); toast('Все скрытые возвращены'); } },
    ];
  }
  if (!items) return;
  ui.selKey = key;
  ui.mode = 'ctx';
  ui.ctx = { items, title, y, sel: 0 };
  render();
}
function ctxRun(i) {
  const it = ui.ctx && ui.ctx.items[i];
  if (!it || it === '-') return;
  ui.mode = 'list'; ui.ctx = null;
  render();
  it.run();
}

// ---------- папки ----------
function newFolder(moveSid) {
  focusPanel();
  askInput('Название папки', '', (v) => {
    if (!v) return;
    const f = { id: uid(), name: v.slice(0, 40), collapsed: false, createdAt: Date.now() };
    state.folders.push(f);
    const s = moveSid && findS(moveSid);
    if (s) s.folderId = f.id;
    ui.selKey = s ? 's:' + s.id : 'f:' + f.id;
    save(); render();
  }, '⏎ создать · Esc отмена');
}
function moveToFolder(s, fid) {
  if (!s) return;
  const f = fid ? state.folders.find((x) => x.id === fid) : null;
  const wasHidden = !!s.hidden;
  s.hidden = false; // из «Скрытых» в папку — значит, вернуть
  if (!wasHidden && (s.folderId || null) === (f ? f.id : null)) return;
  s.folderId = f ? f.id : null;
  if (f) f.collapsed = false;
  ui.selKey = 's:' + s.id;
  save(); toast(f ? `Перенесено в «${f.name.slice(0, 18)}»` : 'Убрано из папки');
}
function pickFolder(s) {
  const items = [
    ...state.folders.map((f) => ({ label: f.name, sub: f.id === s.folderId ? 'сейчас тут' : '', fid: f.id })),
    ...(s.folderId ? [{ label: '— без папки', sub: '', fid: null }] : []),
    { label: '+ Новая папка…', sub: '', create: true },
  ];
  openPick({ title: `«${s.name.slice(0, 16)}» → в папку`, items, done: (it) => (it.create ? newFolder(s.id) : moveToFolder(s, it.fid)) });
}
function deleteFolder(f) {
  for (const s of state.sessions) if (s.folderId === f.id) s.folderId = null;
  state.folders = state.folders.filter((x) => x.id !== f.id);
  save(); render();
}

function askInput(label, value, done, hint, change) { ui.mode = 'input'; ui.input = { label, value, done, hint, change }; render(); }
function askConfirm(text, done) { ui.mode = 'confirm'; ui.confirm = { text, done }; render(); }

function openMenu() {
  const { p } = selected();
  const items = [
    { label: '+ Новая папка', sub: '', run: () => newFolder() },
    { label: state.settings.showAll ? 'Без папки: только за 4 дня' : 'Без папки: показать все', sub: '', run: () => { state.settings.showAll = !state.settings.showAll; save(); render(); } },
    { label: 'Панель шире  ( ] )', sub: '', run: () => setWidth(sideW() + 6) },
    { label: 'Панель уже  ( [ )', sub: '', run: () => setWidth(sideW() - 6) },
    { label: '↻ Обновить список сессий', sub: '', run: () => syncAll(true) },
    { label: state.settings.notify ? 'Выключить уведомления' : 'Включить уведомления', sub: '', run: () => onKey('b') },
    { label: 'Все клавиши', sub: '', run: () => { ui.help = true; render(); } },
    { label: 'Свернуть (сессии работают)', sub: '', run: () => onKey('q') },
    { label: 'Закрыть MyOS совсем', sub: '', run: () => askConfirm('Остановить все сессии и закрыть?', () => { saveNow(); tmux('kill-server'); }) },
  ];
  openPick({ title: 'Меню', items, wide: false, done: (it) => it.run() });
}

function runAction(act, arg) {
  const { s, p } = selected();
  switch (act) {
    case 'new': return startNewSession();
    case 'search': return startSearch();
    case 'folder': return newFolder();
    case 'code': return toggleCode();
    case 'move': { const { s } = selected(); if (s) pickFolder(s); return; }
    case 'add': return onKey('a');
    case 'attn': return nextAttention(1);
    case 'menu': return openMenu();
    case 'open': return activate(true);
    case 'stop': return onKey('s');
    case 'rename': return onKey('r');
    case 'restart': return onKey('R');
    case 'delete': return onKey('d');
    case 'more': return ui.selKey && openCtx(ui.selKey, Math.max(3, H() - 14));
    case 'yes': return onKey('y');
    case 'no': return onKey('esc');
  }
}

async function openPick(opts) {
  ui.mode = 'pick';
  ui.pick = { title: opts.title, multi: !!opts.multi, filter: '', items: opts.items || [], sel: 0, scroll: 0, checked: new Set(), loading: !opts.items, done: opts.done, allowPath: !!opts.allowPath };
  if (opts.items) return render();
  applyWidth(Math.max(sideW(), 62));
  render();
  ui.pick.items = await opts.load();
  ui.pick.loading = false;
  render();
}
function closePick() {
  ui.mode = 'list'; ui.pick = null;
  applyWidth();
  render();
}

// русская раскладка: те же физические клавиши
const RU = { 'с': 'c', 'у': 'e', '.': '/', 'х': '[', 'ъ': ']', 'а': 'f', 'ь': 'm', 'т': 'n', 'к': 'r', 'в': 'd', 'ф': 'a', 'р': 'h', 'ы': 's', 'К': 'R', 'о': 'j', 'л': 'k', 'О': 'J', 'Л': 'K', 'й': 'q', 'п': 'g', 'и': 'b', ',': '?' };

function onKey(k) {
  if (k === 'key:focusout') return onHover(-1, -1);
  if (k === 'key:focusin') return;
  if (ui.help) { ui.help = false; return render(); }

  if (ui.mode === 'input') {
    const inp = ui.input;
    if (k === 'enter') { ui.mode = 'list'; ui.input = null; inp.done(inp.value.trim()); return render(); }
    if (k === 'esc') { ui.mode = 'list'; ui.input = null; if (inp.change) ui.filter = ''; return render(); }
    if (k === 'backspace') inp.value = [...inp.value].slice(0, -1).join('');
    else if (k === 'up' || k === 'down') { ui.mode = 'list'; ui.input = null; return onKey(k); }
    else if (k.length && !k.startsWith('key:')) inp.value += k;
    if (inp.change) inp.change(inp.value);
    return render();
  }
  if (ui.mode === 'confirm') {
    const c = ui.confirm;
    ui.mode = 'list'; ui.confirm = null;
    render();
    if (k === 'y' || k === 'н' || k === 'enter') c.done();
    return;
  }
  if (ui.mode === 'ctx') {
    const c = ui.ctx;
    const step = (d) => { let i = c.sel; do { i = (i + d + c.items.length) % c.items.length; } while (c.items[i] === '-'); c.sel = i; };
    if (k === 'esc') { ui.mode = 'list'; ui.ctx = null; return render(); }
    if (k === 'up' || k === 'k') step(-1);
    else if (k === 'down' || k === 'j') step(1);
    else if (k === 'enter' || k === ' ') return ctxRun(c.sel);
    return render();
  }
  if (ui.mode === 'pick') {
    const pk = ui.pick;
    const items = pickItems();
    if (k === 'esc') return closePick();
    if (k === 'up') pk.sel = Math.max(0, pk.sel - 1);
    else if (k === 'down') pk.sel = Math.min(items.length - 1, pk.sel + 1);
    else if (k === ' ' && pk.multi) { const it = items[pk.sel]; if (it && !it.disabled && !it.manual) pk.checked.has(it.path) ? pk.checked.delete(it.path) : pk.checked.add(it.path); }
    else if (k === 'enter') {
      const it = items[pk.sel];
      const done = pk.done;
      let result;
      if (pk.multi) { result = [...pk.checked]; if (!result.length && it && !it.disabled) result = [it.path]; }
      else result = it;
      closePick();
      if (result && (!Array.isArray(result) || result.length)) done(result);
      return;
    } else if (k === 'backspace') { pk.filter = [...pk.filter].slice(0, -1).join(''); pk.sel = 0; pk.scroll = 0; }
    else if (k.length && !k.startsWith('key:') && k !== ' ') { pk.filter += k; pk.sel = 0; pk.scroll = 0; }
    return render();
  }

  const key = RU[k] || k;
  const { s, p, folder, isFolderRow } = selected();
  switch (key) {
    case 'up': case 'k': return moveSel(-1);
    case 'down': case 'j': return moveSel(1);
    case 'enter': return activate(true);
    case ' ': return activate(false);
    case 'esc': if (ui.filter) { ui.filter = ''; return render(); } return focusClaude();
    case '/': return startSearch();
    case 'tab': if (folder) { folder.collapsed = !folder.collapsed; if (folder.collapsed) ui.selKey = 'f:' + folder.id; save(); render(); } return;
    case 'f': return newFolder();
    case 'c': return toggleCode();
    case 'm': if (s) return pickFolder(s); return;
    case '[': return setWidth(sideW() - 4);
    case ']': return setWidth(sideW() + 4);
    case 'n': case 'a': return startNewSession();
    case 'r':
      if (s) return askInput('Имя сессии:', s.name, (v) => { if (v) { s.name = v.slice(0, 60); s.named = true; save(); } });
      if (isFolderRow && folder) return askInput('Имя папки:', folder.name, (v) => { if (v) { folder.name = v.slice(0, 40); save(); } });
      return;
    case 'd':
      if (s) return askDelete(s);
      if (isFolderRow && folder) return askConfirm(`Удалить папку «${folder.name.slice(0, 16)}»? Сессии останутся`, () => deleteFolder(folder));
      return;
    case 's': if (s && isLive(s)) { killSessionPane(s); setStatus(s, 'off'); toast('Остановлено, история сохранена'); } return;
    case 'R': if (s) { s.error = null; startPane(s); show(s, true); } return;
    case 'h': if (s) return hideSession(s, !s.hidden); return;
    case 'e': if (ui.selKey) return openCtx(ui.selKey, Math.max(3, H() - 14)); return;
    case 'J': case 'K': { // двигать папку выше/ниже
      if (!isFolderRow || !folder) return;
      const i = state.folders.indexOf(folder), j = i + (key === 'J' ? 1 : -1);
      if (j < 0 || j >= state.folders.length) return;
      [state.folders[i], state.folders[j]] = [state.folders[j], state.folders[i]];
      save(); return render();
    }
    case 'g': return nextAttention(1);
    case 'b': state.settings.notify = !state.settings.notify; save(); return toast(state.settings.notify ? 'Уведомления включены' : 'Уведомления выключены');
    case 'q': tmux('detach-client', '-s', 'myos'); return;
    case '?': ui.help = true; return render();
  }
}

// ---------- наведение мышью ----------
let pointerShape = '';
function setPointer(shape) {
  if (shape === pointerShape) return;
  pointerShape = shape;
  // ESC внутри passthrough tmux удваивается
  process.stdout.write(`\x1bPtmux;\x1b\x1b]22;${shape}\x07\x1b\\`);
}
function onHover(x, y) {
  const w = W();
  const inside = x >= 1 && x < w - 1; // у правого края считаем, что мышь ушла в Claude
  const b = inside && (ui.buttons || []).find((r) => r.y === y - 1 && x >= r.x1 && x <= r.x2);
  const hit = inside ? ui.rowMap[y - 1] : null;
  const clickable = !!(b || (hit && (hit.key || hit.ctx !== undefined || hit.pick !== undefined)));
  setPointer(clickable ? 'pointer' : 'default');
  const hy = clickable ? y - 1 : -1;
  const hb = b ? `${b.y}:${b.x1}` : '';
  if (ui.mode === 'ctx' && hit && hit.ctx !== undefined && ui.ctx.sel !== hit.ctx) { ui.ctx.sel = hit.ctx; return render(); }
  if (ui.mode === 'pick' && hit && hit.pick !== undefined && ui.pick.sel !== hit.pick) { ui.pick.sel = hit.pick; return render(); }
  if (ui.hoverY !== hy || ui.hoverBtn !== hb) { ui.hoverY = hy; ui.hoverBtn = hb; render(); }
}

// мышь: клик — на отпускании; зажал сессию и повёл — перетаскивание в папку
function onMouse(btn, x, y, release) {
  if (btn === 64 || btn === 65) {
    if (release) return;
    if (ui.mode === 'pick') return onKey(btn === 64 ? 'up' : 'down');
    return moveSel(btn === 64 ? -1 : 1);
  }
  if ((btn & 32) && (btn & 3) === 3) return onHover(x, y); // движение без нажатых кнопок
  if (btn & 32) { // движение с зажатой кнопкой
    if (ui.drag) { if (y !== ui.drag.y0) ui.drag.moved = true; ui.drag.overY = y; render(); }
    return;
  }
  if ((btn & 3) === 2) { // правая кнопка / два пальца — контекстное меню
    if (release) return;
    ui.drag = null; ui.press = null;
    if (ui.mode === 'ctx') { ui.mode = 'list'; ui.ctx = null; }
    if (ui.mode !== 'list') return;
    const hit = ui.rowMap[y - 1];
    if (hit && hit.key && /^(s:|f:|h:)/.test(hit.key)) openCtx(hit.key, y);
    return;
  }
  if ((btn & 3) !== 0) return; // средняя кнопка — ничего
  if (ui.mode === 'ctx') {
    if (release) return;
    const hit = ui.rowMap[y - 1];
    if (hit && hit.ctx !== undefined) return ctxRun(hit.ctx);
    if (hit && hit.ctxFrame) return;
    ui.mode = 'list'; ui.ctx = null; return render();
  }
  if (!release) {
    ui.drag = null; ui.press = null;
    if (ui.help) { ui.help = false; return render(); }
    const b = (ui.buttons || []).find((r) => r.y === y - 1 && x >= r.x1 && x <= r.x2);
    if (b) return runAction(b.act, b.arg);
    const hit = ui.rowMap[y - 1];
    if (!hit) return;
    if (hit.pick !== undefined && ui.pick) {
      ui.pick.sel = hit.pick;
      if (ui.pick.multi) return onKey(' ');
      return onKey('enter');
    }
    if (hit.key && ui.mode === 'list') {
      ui.selKey = hit.key;
      ui.press = { key: hit.key };
      if (hit.key.startsWith('s:')) ui.drag = { sid: hit.key.slice(2), y0: y, overY: y, moved: false };
      render();
    }
    return;
  }
  const d = ui.drag, pr = ui.press;
  ui.drag = null; ui.press = null;
  if (d && d.moved) {
    const t = dropTarget(y);
    if (t === 'h:') hideSession(findS(d.sid), true);
    else if (t) moveToFolder(findS(d.sid), t.startsWith('f:') ? t.slice(2) : null);
    return render();
  }
  if (pr) { const hit = ui.rowMap[y - 1]; if (hit && hit.key === pr.key) activate(true); else render(); }
}

function parseInput(str) {
  let i = 0;
  while (i < str.length) {
    const rest = str.slice(i);
    let m;
    if ((m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest))) { onMouse(+m[1], +m[2], +m[3], m[4] === 'm'); i += m[0].length; continue; }
    const seqs = [['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'key:right'], ['\x1b[D', 'key:left'], ['\x1bOA', 'up'], ['\x1bOB', 'down'], ['\x1b[Z', 'key:btab'], ['\x1b[I', 'key:focusin'], ['\x1b[O', 'key:focusout']];
    const hit = seqs.find(([s]) => rest.startsWith(s));
    if (hit) { onKey(hit[1]); i += hit[0].length; continue; }
    if ((m = /^\x1b\[[0-9;]*[~A-Za-z]/.exec(rest))) { i += m[0].length; continue; }
    const ch = String.fromCodePoint(rest.codePointAt(0));
    i += ch.length;
    if (ch === '\r' || ch === '\n') onKey('enter');
    else if (ch === '\x1b') onKey('esc');
    else if (ch === '\x7f' || ch === '\b') onKey('backspace');
    else if (ch === '\t') onKey('tab');
    else if (ch === '\x03') onKey('esc');
    else if (ch >= ' ') onKey(ch);
  }
}

// ---------- HTTP: хуки и команды tmux ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/health') { res.writeHead(200); return res.end('myos ok'); }
  if (url.searchParams.get('token') !== TOKEN) { res.writeHead(403); return res.end(); }
  const sid = url.searchParams.get('sid');
  if (url.pathname === '/hook' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => { res.writeHead(204); res.end(); try { onHook(sid, JSON.parse(body)); } catch (e) { log('hook', e.message); } });
    return;
  }
  res.writeHead(204); res.end();
  if (url.pathname === '/exit') onExit(sid, Number(url.searchParams.get('code')));
  else if (url.pathname === '/respawn') { const s = findS(sid); if (s) { startPane(s); if (shownSid === s.id) tmux('select-pane', '-t', panes.get(s.id).pane); scanTmux(); render(); } }
  else if (url.pathname === '/key') onGlobalKey(String(url.searchParams.get('k') || ''));
});
// порт занят — статусы не придут: показываем это в шапке и пробуем снова, пока не освободится
let portBusy = false, listenTimer = null;
const listen = () => { if (!retired) server.listen(PORT, '127.0.0.1'); };
server.on('error', (e) => {
  if (!portBusy) { log('http', e.message); portBusy = true; render(); }
  clearTimeout(listenTimer); listenTimer = setTimeout(listen, 2000);
});
server.on('listening', () => { if (portBusy) { log('http порт освободился'); portBusy = false; render(); } });
if (isForeign()) retire(); else listen();

// ---------- запуск ----------
// Глобальные клавиши: работают и в панели, и внутри Claude.
// ⌥ = Option (в Терминале должно быть включено «Option как Meta»), ⌃ = Control.
// Буквы привязаны и в английской, и в русской раскладке.
const GLOBAL_KEYS = [
  ['M-Up', 'prev'], ['M-Down', 'next'],
  ['C-M-Up', 'pprev'], ['C-M-Down', 'pnext'],
  ['M-n', 'new', 'M-т'], ['M-g', 'attn', 'M-п'], ['M-r', 'rename', 'M-к'],
  ['M-a', 'add', 'M-ф'], ['M-h', 'hide', 'M-р'], ['M-e', 'code', 'M-у'], ['M-w', 'stop', 'M-ц'],
  ['M-s', 'panel', 'M-ы'], ['M-q', 'quit', 'M-й'], ['M-/', 'help', 'M-.'],
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`M-${n}`, `num${n}`]),
];
function setupTmuxKeys() {
  const call = (k) => `curl -s -m 1 "http://127.0.0.1:${PORT}/key?k=${k}&token=${TOKEN}" >/dev/null 2>&1`;
  for (const [key, action, ru] of GLOBAL_KEYS) {
    tmux('bind-key', '-n', key, 'run-shell', '-b', call(action));
    if (ru) tmux('bind-key', '-n', ru, 'run-shell', '-b', call(action));
  }
  tmux('set-option', '-p', '-t', SELF, '@myos_sid', 'sidebar');
}

const focusPanel = () => tmux('select-pane', '-t', SELF);
function focusClaude() { const slot = slotPane(); if (slot) tmux('select-pane', '-t', slot); }
const current = () => findS(shownSid) || selected().s;
const currentProject = () => { const s = current(); return (s && findP(s.projectId)) || selected().p || state.projects[0]; };
const numbered = () => rows().filter((r) => r.s && !r.s.hidden).map((r) => r.s);

function onGlobalKey(k) {
  if (ui.help && k !== 'help') ui.help = false;
  if (k.startsWith('num')) {
    const s = numbered()[Number(k.slice(3)) - 1];
    if (!s) return toast('Нет сессии №' + k.slice(3));
    ui.selKey = 's:' + s.id;
    return openSafe(s, true);
  }
  switch (k) {
    case 'prev': return navSession(-1);
    case 'next': return navSession(1);
    case 'pprev': case 'pnext': {
      if (!state.projects.length) return;
      const cp = currentProject();
      let i = state.projects.indexOf(cp);
      i = (i + (k === 'pnext' ? 1 : -1) + state.projects.length) % state.projects.length;
      const p = state.projects[i];
      const ss = state.sessions.filter((s) => s.projectId === p.id);
      const s = findS(p.lastSid) || ss[ss.length - 1];
      if (s) { ui.selKey = 's:' + s.id; return show(s, true); }
      ui.selKey = 'p:' + p.id; focusPanel(); return render();
    }
    case 'new': return startNewSession();
    case 'attn': return nextAttention(1);
    case 'rename': { const s = current(); if (!s) return; ui.selKey = 's:' + s.id; focusPanel(); return onKey('r'); }
    case 'add': return startNewSession();
    case 'code': return toggleCode();
    case 'hide': { const s = current(); if (s) hideSession(s, !s.hidden); return; }
    case 'stop': {
      const s = current(); if (!s || !isLive(s)) return toast('Нечего останавливать');
      ui.selKey = 's:' + s.id; focusPanel();
      return askConfirm(`Остановить «${s.name.slice(0, 18)}»?`, () => { killSessionPane(s); setStatus(s, 'off'); });
    }
    case 'panel': focusPanel(); return render();
    case 'quit': tmux('detach-client', '-s', 'myos'); return;
    case 'help': focusPanel(); ui.help = !ui.help; return render();
  }
}

function shutdown() {
  // статусы не сбрасываем: если tmux жив (перезапуск панели) — жёлтые/зелёные метки сохранятся;
  // если нет (перезагрузка) — tick() при старте сам переведёт незапущенные в «off»
  try { saveNow(); } catch {}
  setPointer('default');
  process.stdout.write(`${E}?1004l${E}?1003l${E}?1002l${E}?1000l${E}?1006l${E}?25h`);
  process.exit(0);
}
process.on('SIGHUP', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (e) => { log('crash', e.stack || e); try { saveNow(); } catch {} process.exit(1); });

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', parseInput);
  process.stdout.write(`${E}?1049h${E}?1000h${E}?1002h${E}?1003h${E}?1004h${E}?1006h${E}?25l${E}2J`);
  process.stdout.on('resize', () => {
    lastFrame = '';
    const winW = winWidth();
    if (ui.mode !== 'pick' && Date.now() > ignoreResizeUntil) {
      // окно то же, а панель изменилась — значит, границу потянули мышкой: запоминаем
      if (winW && winW === lastWinW) { if (W() !== sideW()) { state.settings.sideW = clampW(W()); save(); } }
      else if (W() !== sideW()) applyWidth();
    }
    if (winW) lastWinW = winW;
    render();
  });
}

if (SELF && !retired) { touchSocket(); setInterval(touchSocket, 3600e3); setupTmuxKeys(); scanTmux(); ensureSlot(); lastWinW = winWidth(); applyWidth(); }
tick();
setInterval(tick, 1500);
// анимация Клодика: 2 кадра в секунду — глазу хватает, а Терминал и WindowServer не грузятся
setInterval(() => { if (state.sessions.some((s) => s.status === 'working')) { spinFrame++; render(); } }, 500);
setTimeout(() => syncAll(false), 300);
setInterval(() => syncAll(false), 60000);
setInterval(() => { lastFrame = ''; render(); }, 60000);
