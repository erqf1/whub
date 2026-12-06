'use strict';

// W Hub - Hauptprozess: Fenster, Einstellungen, Katalog-Stand (GitHub + installierte Programme),
// Warteschlange für Installationen und Updates, Selbst-Update, Hintergrundbetrieb mit Symbol im Infobereich.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, Notification, Tray, nativeImage, session } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const gh = require('./github');
const inst = require('./installed');
const setup = require('./installer');
const { APPS, byId, pickAsset, newer } = require('./shared/catalog');
const { t: tr } = require('./shared/i18n');
const webprograms = require('./webprograms');

const APP_ID = 'win.mert.WHub';
const REPO = 'erqf1/whub';
// --selftest <ordner>: Selbsttest; --siteshots <ordner>: Bilder für die Website (beides unsichtbar);
// --selftest-bg <ordner>: Selbsttest des Hintergrundbetriebs (Start mit dem System, ohne Fenster)
// --selftest-web <ordner>: Selbsttest der Web-Programme (Laden mit Cookie, offline ausliefern, Updates)
const testArg = ['--selftest-bg', '--selftest-web', '--selftest', '--siteshots'].find((a) => process.argv.includes(a));
const selfTest = testArg ? process.argv[process.argv.indexOf(testArg) + 1] : null;
// Mit dem System gestartet: kein Fenster, nur das Symbol im Infobereich (macOS meldet das selbst)
let background = process.argv.includes('--autostart') || testArg === '--selftest-bg';
// Web-Programme still abgleichen: immer, im Selbsttest nur auf Wunsch (der Test ruft den Abgleich selbst auf)
const webAutoSync = !selfTest || process.env.WHUB_WEB_SYNC === '1';
const HOUR = 60 * 60 * 1000;
const CHECK_EVERY = 6 * HOUR;
const RETRY_RUNNING = 30 * 60 * 1000; // laufende Programme: in 30 Minuten noch einmal versuchen
const RETRY_OFFLINE = 10 * 60 * 1000; // beim Systemstart oft noch kein Netz
// Ohne Fenster braucht es keine Grafikkarte: spart im Infobereich rund 80 MB (GPU-Prozess).
// Wird das Fenster geöffnet, startet W Hub dafür einmal neu (siehe openWindow).
const gpuOff = background;
if (gpuOff) app.disableHardwareAcceleration();

if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
webprograms.registerScheme();
if (selfTest) {
  app.setPath('userData', path.join(selfTest, 'userdata'));
  // Selbsttest läuft unsichtbar: Fehler nur ausgeben, nie als Fehlerfenster zeigen
  process.on('uncaughtException', (e) => {
    console.log('Fehler im Selbsttest:', e && e.stack ? e.stack : e);
    app.exit(1);
  });
}

let win = null;
let tray = null;
let web = null; // Web-Programme (src/webprograms.js)
let settings = {};
const userFile = (name) => path.join(app.getPath('userData'), name);
const t = (key, vars) => tr(settings.language || 'en', key, vars);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
  fs.renameSync(`${file}.tmp`, file);
}

// ---------------------------------------------------------------- System
function linuxFlavor() {
  const has = (cmd) => {
    try {
      execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  if (has('dpkg')) return 'deb';
  if (has('pacman')) return 'pacman';
  return 'tar';
}
const SYS = { platform: process.platform, arch: process.arch, flavor: process.platform === 'linux' ? linuxFlavor() : process.arch };
const appsDir = () => (selfTest ? path.join(selfTest, 'apps') : path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'W Hub', 'Apps'));
const downloadDir = () => (selfTest ? path.join(selfTest, 'downloads') : path.join(app.getPath('temp'), 'W Hub'));

// ---------------------------------------------------------------- Stand: Releases + installierte Programme
const state = { releases: {}, installed: {}, checked: 0, error: null, jobs: {}, web: null };

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function snapshot() {
  return { releases: state.releases, installed: state.installed, checked: state.checked, error: state.error, jobs: state.jobs, sys: SYS, web: web ? web.status() : null };
}

let refreshing = null;
let firstCheck = true;
/** Releases und installierte Programme neu lesen. auto = Prüfung beim Start oder im Hintergrund:
 *  dann werden Updates (falls eingestellt) gleich still eingereiht. */
async function refresh(force = false, auto = false) {
  if (refreshing) return refreshing;
  // Web-Programme still im Hintergrund abgleichen (offline läuft die gespeicherte Version)
  if (web && webAutoSync) web.sync().catch(() => {});
  refreshing = (async () => {
    const withRepo = APPS.filter((a) => a.repo);
    const [installed, results] = await Promise.all([
      inst.scan(),
      Promise.all(withRepo.map((a) => gh.releases(a.repo, { force }).then((r) => [a.id, r]))),
    ]);
    state.installed = installed;
    const errors = new Set();
    for (const [id, r] of results) {
      state.releases[id] = r.list;
      if (r.error) errors.add(r.error);
    }
    state.error = errors.has('limit') ? 'limit' : errors.size ? 'offline' : null;
    state.checked = Date.now();
    send('hub:state', snapshot());
    const first = firstCheck;
    firstCheck = false;
    const queued = auto || first ? await autoUpdate() : new Set();
    notifyUpdates(queued);
    return snapshot();
  })();
  try {
    return await refreshing;
  } finally {
    refreshing = null;
  }
}
async function rescan() {
  state.installed = await inst.scan();
  send('hub:state', snapshot());
}

function updatesAvailable() {
  const out = [];
  for (const appDef of APPS) {
    const have = state.installed[appDef.id];
    const rel = (state.releases[appDef.id] || []).find((r) => !r.prerelease);
    if (have && rel && newer(rel.tag, have.version) && pickAsset(appDef, rel.assets, SYS)) out.push({ id: appDef.id, name: appDef.name, version: rel.tag.replace(/^v/, '') });
  }
  return out;
}

/** Systemmeldung; im Selbsttest nur mitschreiben. Klick öffnet W Hub (bei view auf dieser Seite). */
const notes = [];
function notify(title, body, view, always = false) {
  if (settings.notify === false && !always) return;
  if (selfTest) {
    notes.push({ title, body, view });
    return;
  }
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: path.join(__dirname, '..', 'assets', 'icon.png') });
  n.on('click', () => openWindow(view));
  n.show();
}

/** Einmal je neuer Version eine Systemmeldung. skip = gerade still eingereihte Updates (die melden sich selbst).
 *  again = auch schon gemeldete Versionen nennen (Prüfen über das Symbol im Infobereich). */
function notifyUpdates(skip = new Set(), again = false) {
  const list = updatesAvailable().filter((u) => !skip.has(u.id));
  const seen = readJson(userFile('notified.json'), {});
  const fresh = again ? list : list.filter((u) => seen[u.id] !== u.version);
  if (!fresh.length) return false;
  for (const u of fresh) seen[u.id] = u.version;
  writeJson(userFile('notified.json'), seen);
  notify(t('notifyTitle'), fresh.length === 1 ? t('notifyOne', { app: fresh[0].name, version: fresh[0].version }) : t('notifyMany', { n: fresh.length, list: fresh.map((u) => u.name).join(', ') }), 'updates', again);
  return true;
}

// ---------------------------------------------------------------- Alles automatisch aktualisieren
/** Kann W Hub dieses Update ohne Rückfrage einspielen? (stiller Installer oder einzelne Datei) */
function silentUpdate(id) {
  const appDef = byId[id];
  const rel = (state.releases[id] || []).find((r) => !r.prerelease);
  const asset = rel && pickAsset(appDef, rel.assets, SYS);
  if (!asset) return false;
  const kind = appDef.win && appDef.win.kind;
  if (SYS.platform === 'win32' && (kind === 'inno' || kind === 'nsis')) return true;
  return (kind === 'portable' && SYS.platform === 'win32') || /\.html$/i.test(asset.name);
}

let autoRetry = null;
const autoDone = [];
/** Alle Updates still einreihen. Laufende Programme werden nicht geschlossen, sondern später noch einmal versucht.
 *  Liefert die eingereihten Programme. */
async function autoUpdate() {
  const queued = new Set();
  if (!settings.autoUpdate) return queued;
  clearTimeout(autoRetry);
  autoRetry = null;
  let skipped = 0;
  for (const u of updatesAvailable()) {
    if (!silentUpdate(u.id)) continue;
    const job = state.jobs[u.id];
    if (job && !['done', 'error', 'canceled'].includes(job.phase)) {
      queued.add(u.id);
      continue;
    }
    if (await inst.running(state.installed[u.id].exe)) {
      skipped++;
      continue;
    }
    if (enqueue(u.id, 'update', true)) queued.add(u.id);
  }
  if (skipped) autoRetry = setTimeout(() => refresh(false, true), Number(process.env.WHUB_RETRY_MS) || RETRY_RUNNING);
  return queued;
}
/** Nach dem letzten still eingespielten Update einmal Bescheid geben */
function autoFinished() {
  if (busy || queue.length || !autoDone.length) return;
  const list = autoDone.splice(0);
  notify(t('autoUpdatedTitle'), list.length === 1 ? t('autoUpdatedOne', { app: list[0].name, version: list[0].version }) : t('autoUpdatedMany', { n: list.length, list: list.map((u) => u.name).join(', ') }), 'home');
}

// ---------------------------------------------------------------- Warteschlange
const queue = [];
let busy = false;
const controllers = {};

const stats = { jobMsgs: 0 };
function setJob(id, patch) {
  state.jobs[id] = patch ? { ...(state.jobs[id] || {}), ...patch } : undefined;
  if (!patch) delete state.jobs[id];
  stats.jobMsgs++;
  send('hub:job', { id, job: state.jobs[id] || null });
}

function enqueue(id, action, auto = false) {
  if (state.jobs[id] && !['done', 'error', 'canceled'].includes(state.jobs[id].phase)) return false;
  queue.push({ id, action, auto });
  setJob(id, { phase: 'queued', action, auto, got: 0, total: 0, error: null });
  pump();
  return true;
}

async function pump() {
  if (busy) return;
  const next = queue.shift();
  if (!next) return;
  busy = true;
  try {
    if (next.action === 'uninstall') await doUninstall(next.id);
    else if (next.action === 'move') await doMove(next.id);
    else await doInstall(next.id, next.auto);
  } catch (e) {
    if (state.jobs[next.id] && state.jobs[next.id].phase !== 'canceled') setJob(next.id, { phase: 'error', error: e.code || 'failed', detail: String(e.message || e).slice(0, 200) });
  } finally {
    delete controllers[next.id];
    busy = false;
    const job = state.jobs[next.id];
    if (next.auto && job && job.phase === 'done') autoDone.push({ id: next.id, name: byId[next.id].name, version: job.version });
    // im Hintergrund sieht niemand den Job: fertige und abgebrochene gleich wegräumen
    if (next.auto && !win && job && job.phase !== 'error') setJob(next.id, null);
    pump();
    autoFinished();
  }
}

class HubError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.code = code;
  }
}

async function askClose(appDef, existing) {
  if (!existing || !(await inst.running(existing.exe))) return true;
  if (selfTest) return true;
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [t('continue'), t('cancel')],
    defaultId: 0,
    cancelId: 1,
    title: appDef.name,
    message: t('closeRunningTitle', { app: appDef.name }),
    detail: t('closeRunningMsg', { app: appDef.name }),
  });
  return response === 0;
}

/** Beginnt die Datei wie ein Windows-Programm (MZ)? Vor dem Deinstallieren beim Verschieben geprüft. */
function isWindowsProgram(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(2);
    fs.readSync(fd, b, 0, 2, 0);
    fs.closeSync(fd);
    return b.toString('latin1') === 'MZ';
  } catch {
    return false;
  }
}

/** Gemeinsamer Installationsordner (nur Windows): <ordner>\<Programmname>, sonst null */
function targetDir(appDef) {
  return SYS.platform === 'win32' && settings.installDir ? path.join(settings.installDir, appDef.name) : null;
}

/** Neuestes Paket laden und prüfen. Liefert { file, asset, version } oder null (abgebrochen). */
async function fetchPackage(id) {
  const appDef = byId[id];
  const list = state.releases[id] || [];
  const rel = list.find((r) => !r.prerelease) || list[0];
  if (!rel) throw new HubError('norelease');
  const asset = pickAsset(appDef, rel.assets, SYS);
  if (!asset) throw new HubError('noasset');
  const ctrl = new AbortController();
  controllers[id] = ctrl;
  const file = path.join(downloadDir(), asset.name);
  let digest;
  try {
    digest = await setup.download(asset.url, file, asset.size, (p) => setJob(id, p), ctrl.signal);
  } catch (e) {
    if (ctrl.signal.aborted) {
      setJob(id, { phase: 'canceled' });
      return null;
    }
    throw new HubError('download', e.message);
  }
  if (asset.digest && asset.digest.toLowerCase() !== digest) {
    fs.rmSync(file, { force: true });
    throw new HubError('digest');
  }
  return { file, asset, version: rel.tag.replace(/^v/, '') };
}

async function doInstall(id, auto = false) {
  const appDef = byId[id];
  const list = state.releases[id] || [];
  const rel = list.find((r) => !r.prerelease) || list[0];
  if (!rel) throw new HubError('norelease');
  if (!pickAsset(appDef, rel.assets, SYS)) throw new HubError('noasset');
  const existing = state.installed[id];
  // still: ein inzwischen gestartetes Programm nicht schließen, sondern später noch einmal versuchen
  if (auto && existing && (await inst.running(existing.exe))) {
    setJob(id, null);
    clearTimeout(autoRetry);
    autoRetry = setTimeout(() => refresh(false, true), Number(process.env.WHUB_RETRY_MS) || RETRY_RUNNING);
    return;
  }
  if (!auto && !(await askClose(appDef, existing))) {
    setJob(id, { phase: 'canceled' });
    return;
  }
  const pkg = await fetchPackage(id);
  if (!pkg) return;
  const { file, asset, version } = pkg;
  setJob(id, { phase: 'install' });
  const kind = appDef.win && appDef.win.kind;
  if (SYS.platform === 'win32' && (kind === 'inno' || kind === 'nsis')) {
    // Updates bleiben, wo sie sind; neue Installationen kommen in den gemeinsamen Ordner (falls gewählt)
    const code = await setup.runInstaller(file, setup.installArgs(kind, existing, settings.allUsers, existing ? null : targetDir(appDef)));
    if (!settings.keepInstallers) fs.rmSync(file, { force: true });
    if (code !== 0) throw new HubError('installer', String(code));
    setJob(id, { phase: 'done', result: existing ? 'updated' : 'installed', version });
  } else if (kind === 'portable' || /\.html$/i.test(asset.name)) {
    // ein einzelnes Programm (oder die Offline-Datei): selbst ablegen und merken
    const dir = existing && existing.managed ? path.dirname(existing.exe) : targetDir(appDef) || path.join(appsDir(), id);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, /\.html$/i.test(asset.name) ? 'GambelStrike2.html' : appDef.win.exe);
    fs.copyFileSync(file, dest);
    fs.rmSync(file, { force: true });
    const shortcut = /\.exe$/i.test(dest) ? setup.startMenuShortcut(app.getPath('appData'), appDef.name, dest) : '';
    inst.setManaged(id, { version, path: dest, shortcut });
    setJob(id, { phase: 'done', result: existing ? 'updated' : 'installed', version });
  } else {
    // Linux und macOS: das Paket öffnet die Paketverwaltung bzw. der Finder
    const target = path.join(app.getPath('downloads'), asset.name);
    fs.copyFileSync(file, target);
    fs.rmSync(file, { force: true });
    if (!selfTest) {
      const err = await shell.openPath(target);
      if (err) shell.showItemInFolder(target);
    }
    setJob(id, { phase: 'done', result: 'opened', version, file: target });
  }
  await rescan();
}

async function doUninstall(id) {
  const appDef = byId[id];
  const have = state.installed[id];
  if (!have) {
    setJob(id, null);
    return;
  }
  if (!(await askClose(appDef, have))) {
    setJob(id, { phase: 'canceled' });
    return;
  }
  setJob(id, { phase: 'uninstall' });
  if (have.managed) {
    fs.rmSync(have.exe, { force: true });
    if (have.shortcut) fs.rmSync(have.shortcut, { force: true });
    inst.setManaged(id, null);
  } else {
    const code = await setup.uninstall(appDef.win && appDef.win.kind, have.uninstall);
    if (code !== 0) throw new HubError('uninstall', String(code));
  }
  setJob(id, { phase: 'done', result: 'removed' });
  await rescan();
}

/** Installiertes Programm in den gemeinsamen Installationsordner bringen.
 *  Installer-Programme: neuestes Paket laden, still deinstallieren, still in den neuen Ordner installieren
 *  (Benutzerdaten liegen in AppData und bleiben; Daten neben der EXE - win.dataDir - werden mitkopiert).
 *  Einzelne EXE: einfach verschieben. */
async function doMove(id) {
  const appDef = byId[id];
  const have = state.installed[id];
  const dest = targetDir(appDef);
  if (!have || !dest) {
    setJob(id, null);
    return;
  }
  if (setup.isInside(have.location, settings.installDir)) {
    setJob(id, { phase: 'done', result: 'moved' });
    return;
  }
  if (!(await askClose(appDef, have))) {
    setJob(id, { phase: 'canceled' });
    return;
  }
  if (have.managed) {
    setJob(id, { phase: 'move' });
    fs.mkdirSync(dest, { recursive: true });
    const exe = path.join(dest, path.basename(have.exe));
    fs.copyFileSync(have.exe, exe);
    fs.rmSync(have.exe, { force: true });
    try {
      fs.rmdirSync(path.dirname(have.exe));
    } catch {
      // Ordner nicht leer: dann bleibt er
    }
    if (have.shortcut) fs.rmSync(have.shortcut, { force: true });
    const shortcut = /\.exe$/i.test(exe) ? setup.startMenuShortcut(app.getPath('appData'), appDef.name, exe) : '';
    inst.setManaged(id, { version: have.version, path: exe, shortcut });
  } else {
    const kind = appDef.win && appDef.win.kind;
    if (kind !== 'inno' && kind !== 'nsis') {
      setJob(id, null);
      return;
    }
    // zuerst laden und prüfen: schlägt das fehl, ist noch nichts deinstalliert
    const pkg = await fetchPackage(id);
    if (!pkg) return;
    if (!isWindowsProgram(pkg.file)) {
      fs.rmSync(pkg.file, { force: true });
      throw new HubError('installer', 'no exe');
    }
    setJob(id, { phase: 'move' });
    const oldLoc = have.location;
    let code = await setup.uninstall(kind, have.uninstall);
    if (code !== 0) throw new HubError('uninstall', String(code));
    code = await setup.runInstaller(pkg.file, setup.installArgs(kind, have, settings.allUsers, dest));
    if (!settings.keepInstallers) fs.rmSync(pkg.file, { force: true });
    if (code !== 0) throw new HubError('installer', String(code));
    const dataDir = appDef.win && appDef.win.dataDir;
    if (dataDir && oldLoc) {
      const from = path.join(oldLoc, dataDir);
      const to = path.join(dest, dataDir);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.cpSync(from, to, { recursive: true });
    }
  }
  await rescan();
  const now = state.installed[id];
  if (!now || !setup.isInside(now.location, settings.installDir)) throw new HubError('move');
  setJob(id, { phase: 'done', result: 'moved', version: now.version });
}

// ---------------------------------------------------------------- Web-Apps im eigenen Fenster (wie mit Webline geöffnet)
const webWins = new Map();
/** Selbsttest: Seiten vom Testserver statt von mert.win */
const siteUrl = (u) => (process.env.WHUB_SITE ? String(u).replace('https://mert.win', process.env.WHUB_SITE) : u);

/** Seite, wenn ein Link ins Leere geht (nicht offline gespeichert und kein Internet) */
function offlinePage() {
  const dark = settings.mode === 'dark' || (settings.mode !== 'light' && nativeTheme.shouldUseDarkColors);
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!doctype html><html lang="${esc(settings.language || 'en')}"><meta charset="utf-8"><title>${esc(t('webOfflineTitle'))}</title>
<style>html{color-scheme:${dark ? 'dark' : 'light'}}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:${dark ? '#14161b' : '#f3f4f7'};color:${dark ? '#e8eaf0' : '#1b1d23'}}
main{max-width:420px;padding:24px;text-align:center}h1{font-size:19px;margin:0 0 8px}p{margin:0 0 16px;opacity:.75}button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #8886;background:transparent;color:inherit;cursor:pointer}</style>
<main><h1>${esc(t('webOfflineTitle'))}</h1><p>${esc(t('webOfflineText'))}</p><button onclick="history.length>1?history.back():location.reload()">${esc(t('back'))}</button></main></html>`;
}

const opening = new Set();
async function openWebApp(id, url) {
  const appDef = byId[id];
  const program = appDef && appDef.category === 'webapps';
  if (program && (!web || !web.available(id))) return false;
  const target = program ? url || web.url(id) : appDef && siteUrl(url || appDef.web);
  if (!target) return false;
  const key = `${id}|${target}`;
  const open = webWins.get(key);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.show();
    open.focus();
    return true;
  }
  const saved = (settings.webWindows || {})[id] || {};
  const dark = settings.mode === 'dark' || (settings.mode !== 'light' && nativeTheme.shouldUseDarkColors);
  const bundled = path.join(__dirname, '..', 'assets', 'icons', `${id}.png`);
  const icon = fs.existsSync(bundled) ? bundled : (program && web.iconFile(id)) || bundled;
  const partition = `persist:web-${id}`;
  if (program) {
    if (opening.has(id)) return true;
    opening.add(id);
    // eigener Speicherbereich je Programm; whub-web dort ausliefern, alten Speicher (bis 1.2) einmal übernehmen
    web.prepare(session.fromPartition(partition));
    await web.migrate(id, app.getPath('userData')).finally(() => opening.delete(id));
    const again = webWins.get(`${id}|${target}`);
    if (again && !again.isDestroyed()) {
      again.show();
      again.focus();
      return true;
    }
  }
  const w = new BrowserWindow({
    width: saved.width || 1200,
    height: saved.height || 800,
    x: saved.x,
    y: saved.y,
    minWidth: 360,
    minHeight: 300,
    show: false,
    title: appDef.name,
    icon: fs.existsSync(icon) ? icon : undefined,
    backgroundColor: program ? '#07080c' : dark ? '#14161b' : '#ffffff',
    autoHideMenuBar: true,
    webPreferences: { partition, contextIsolation: true, sandbox: true, spellcheck: true, backgroundThrottling: !selfTest },
  });
  w.setMenuBarVisibility(false);
  if (saved.maximized) w.maximize();
  // eigenes Symbol in der Taskleiste statt unter W Hub gruppiert
  if (process.platform === 'win32') w.setAppDetails({ appId: `${APP_ID}.${id}`, relaunchDisplayName: appDef.name });
  const origin = new URL(target).origin;
  const inside = (u) => {
    try {
      const x = new URL(u);
      return x.origin === origin || x.protocol === `${webprograms.SCHEME}:` || (x.protocol === 'https:' && /(^|\.)mert\.win$/i.test(x.hostname));
    } catch {
      return false;
    }
  };
  const external = (u) => {
    if (/^https?:\/\//i.test(u) && !selfTest) shell.openExternal(u);
  };
  w.webContents.setWindowOpenHandler(({ url: u }) => {
    if (inside(u)) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: fs.existsSync(icon) ? icon : undefined, webPreferences: { partition } } };
    external(u);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, u) => {
    // Link direkt auf https://mert.win/…: offline gespeicherte Seiten lieber aus dem Speicher
    const local = program && web.localFor(u);
    if (local) {
      e.preventDefault();
      w.loadURL(local);
      return;
    }
    if (!inside(u)) {
      e.preventDefault();
      external(u);
    }
  });
  // Titel: Name der App, Seitentitel dahinter (wie Webline)
  w.on('page-title-updated', (e, title) => {
    e.preventDefault();
    w.setTitle(title && title !== appDef.name ? `${appDef.name} – ${title}` : appDef.name);
  });
  const remember = () => {
    if (w.isDestroyed() || w.isMinimized()) return;
    const maximized = w.isMaximized();
    const b = maximized ? saved : w.getBounds();
    settings.webWindows = { ...(settings.webWindows || {}), [id]: { x: b.x, y: b.y, width: b.width, height: b.height, maximized } };
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) w.on(ev, remember);
  w.once('ready-to-show', () => {
    if (!selfTest) w.show();
  });
  w.on('closed', () => webWins.delete(key));
  webWins.set(key, w);
  w.loadURL(target);
  return true;
}

// ---------------------------------------------------------------- Fenster
// ---------------------------------------------------------------- Aussehen wie das System
// Automatisch: Windows 11 (Fluent) unter Windows, GNOME (libadwaita) unter Linux, sonst das alte Aussehen ("standard")
function skinOf(look) {
  if (look === 'fluent' || look === 'adwaita' || look === 'standard' || look === 'acryl') return look;
  return process.platform === 'win32' ? 'fluent' : process.platform === 'linux' ? 'adwaita' : 'standard';
}
// Mica (Hintergrund aus dem Desktop) gibt es ab Windows 11 22H2
const isWin11 = process.platform === 'win32' && Number((os.release().split('.')[2]) || 0) >= 22621;
let chrome = { overlay: false, mica: false };
function themeDark() {
  return settings.mode === 'dark' || (settings.mode !== 'light' && nativeTheme.shouldUseDarkColors);
}
/** Farben der Fensterknöpfe in der eigenen Titelleiste (Window Controls Overlay) */
function overlayColors(dark) {
  if (skinOf(settings.look) === 'adwaita') return { color: dark ? '#2e2e32' : '#ffffff', symbolColor: dark ? '#ffffff' : '#2e3436', height: 47 };
  // unter Windows durchsichtig (Mica bzw. die Leiste scheint durch), sonst in der Fensterfarbe
  const color = process.platform === 'win32' ? '#00000000' : dark ? '#202020' : '#f3f3f3';
  return { color, symbolColor: dark ? '#ffffff' : '#1b1b1b', height: 48 };
}
function refreshChrome() {
  // Mica folgt hell/dunkel von Electron: nur dann die App-Einstellung erzwingen (sonst bleibt alles wie bisher)
  if (chrome.mica) nativeTheme.themeSource = settings.mode === 'light' || settings.mode === 'dark' ? settings.mode : 'system';
  if (!win || win.isDestroyed() || !chrome.overlay) return;
  try {
    win.setTitleBarOverlay(overlayColors(themeDark()));
  } catch {
    // ältere Systeme
  }
}

function createWindow() {
  const s = settings.window || {};
  const skin = skinOf(settings.look);
  // Eigene Titelleiste mit den Fensterknöpfen des Systems für Windows 11 und GNOME (nicht unter macOS)
  const overlay = (skin === 'fluent' || skin === 'adwaita') && process.platform !== 'darwin';
  // Tests/Bilder: ohne Mica (ein unsichtbares Fenster sieht den Desktop nicht)
  const mica = overlay && skin === 'fluent' && isWin11 && !selfTest;
  chrome = { overlay, mica };
  refreshChrome();
  win = new BrowserWindow({
    ...(overlay ? { titleBarStyle: 'hidden', titleBarOverlay: overlayColors(themeDark()) } : {}),
    ...(mica ? { backgroundMaterial: 'mica' } : {}),
    width: s.width || 1180,
    height: s.height || 760,
    x: s.x,
    y: s.y,
    minWidth: 820,
    minHeight: 520,
    show: false,
    title: 'W Hub',
    backgroundColor: mica ? '#00000000' : settings.mode === 'light' || (settings.mode !== 'dark' && !nativeTheme.shouldUseDarkColors) ? '#f3f4f7' : '#14161b',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: !selfTest,
    },
  });
  if (s.maximized) win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (!selfTest) win.show();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });
  const remember = () => {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const maximized = win.isMaximized();
    const b = maximized ? settings.window || {} : win.getBounds();
    settings.window = { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, remember);
  win.on('closed', () => {
    win = null;
    // nur noch im Infobereich: Dock-Symbol weg, erledigte Jobs braucht keiner mehr
    if (tray && process.platform === 'darwin' && app.dock) app.dock.hide();
    for (const [id, job] of Object.entries(state.jobs)) if (['done', 'canceled'].includes(job.phase)) delete state.jobs[id];
  });
}

/** Fenster zeigen (im Hintergrundbetrieb erst jetzt anlegen), view = Seite, die aufgehen soll */
let pendingView = (process.argv.find((a) => a.startsWith('--view=')) || '').slice(7) || null;
function openWindow(view) {
  // ohne Grafikkarte gestartet: für das Fenster sauber neu starten, außer es läuft gerade eine Installation
  if (!win && gpuOff && !selfTest && !busy && !queue.length) {
    app.relaunch({ args: [...process.argv.slice(1).filter((a) => a !== '--autostart' && !a.startsWith('--view=')), ...(view ? [`--view=${view}`] : [])] });
    app.exit(0);
    return null;
  }
  background = false;
  if (process.platform === 'darwin' && app.dock) app.dock.show();
  if (!win) {
    pendingView = view || null;
    createWindow();
    return win;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (view) send('hub:show', view);
  return win;
}

// ---------------------------------------------------------------- Mit dem System starten
/** Zeile für Exec= in einer .desktop-Datei (Freedesktop: Argumente mit Leerzeichen in "", \ " ` $ maskiert) */
function desktopExec(args) {
  return args.map((a) => (/[\s"`$\\]/.test(a) ? `"${a.replace(/(["`$\\])/g, '\\$1')}"` : a)).join(' ');
}
const autostartFile = () => path.join(process.env.WHUB_AUTOSTART_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(app.getPath('home'), '.config'), 'autostart'), `${APP_ID}.desktop`);
let loginItem = null; // Selbsttest: was eingetragen worden wäre
function applyAutostart(on) {
  try {
    if (process.platform === 'linux') {
      if (selfTest && !process.env.WHUB_AUTOSTART_DIR) return void (loginItem = { openAtLogin: on, args: ['--autostart'] });
      const file = autostartFile();
      if (!on) {
        loginItem = { openAtLogin: false, file };
        return fs.rmSync(file, { force: true });
      }
      // .deb/.pacman: /opt/W Hub/whub, .tar.gz: wo es eben liegt; in der Entwicklung electron + Projektordner
      const exe = process.env.APPIMAGE || process.execPath;
      const args = [exe, ...(app.isPackaged ? [] : [app.getAppPath()]), '--autostart'];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, ['[Desktop Entry]', 'Type=Application', 'Name=W Hub', `Comment=${t('trayTip')}`, `Exec=${desktopExec(args)}`, 'Icon=whub', 'Terminal=false', 'NoDisplay=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n'));
      loginItem = { openAtLogin: on, args: args.slice(1), file };
      return;
    }
    const opts = { openAtLogin: on, args: ['--autostart'] };
    // portable EXE: nicht die entpackte Kopie im Temp-Ordner eintragen
    if (process.env.PORTABLE_EXECUTABLE_FILE) opts.path = process.env.PORTABLE_EXECUTABLE_FILE;
    loginItem = opts;
    if (selfTest || !app.isPackaged) return;
    app.setLoginItemSettings(opts);
  } catch (e) {
    console.error('Autostart:', e.message);
  }
}

// ---------------------------------------------------------------- Symbol im Infobereich
function trayIcon() {
  const px = process.platform === 'darwin' ? 18 : process.platform === 'win32' ? 16 : 24;
  const src = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
  const img = nativeImage.createEmpty();
  for (const scale of [1, 2]) img.addRepresentation({ scaleFactor: scale, width: px * scale, height: px * scale, buffer: src.resize({ width: px * scale, height: px * scale, quality: 'best' }).toPNG() });
  return img;
}
let trayChecking = false;
async function trayCheck() {
  if (trayChecking) return;
  trayChecking = true;
  updateTray();
  try {
    await refresh(true, true);
    // von Hand geprüft: Ergebnis immer melden, auch wenn schon bekannt
    const queued = new Set(Object.keys(state.jobs).filter((id) => state.jobs[id].auto));
    if (!notifyUpdates(queued, true) && !queued.size) notify('W Hub', state.error ? t(state.error === 'limit' ? 'errLimit' : 'errOffline') : t('allUpToDate'), null, true);
  } finally {
    trayChecking = false;
    updateTray();
  }
}
function updateTray() {
  if (!tray) return;
  const n = updatesAvailable().length;
  tray.setToolTip(n ? `W Hub – ${t('notifyTitle')} (${n})` : 'W Hub');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: t('trayOpen'), click: () => openWindow() },
    { label: trayChecking ? t('trayChecking') : t('checkNow'), enabled: !trayChecking, click: trayCheck },
    { type: 'separator' },
    { label: t('trayQuit'), click: () => app.quit() },
  ]));
}
/** Symbol gibt es, solange "Mit dem System starten" an ist (oder W Hub so gestartet wurde) */
function ensureTray() {
  const want = !!settings.startWithSystem || (background && !win);
  if (want && !tray) {
    tray = new Tray(trayIcon());
    if (process.platform !== 'darwin') tray.on('click', () => openWindow());
    updateTray();
  } else if (!want && tray) {
    tray.destroy();
    tray = null;
  }
}

function buildMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
}

// ---------------------------------------------------------------- IPC
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', (_e, next) => {
  const prev = settings;
  settings = { ...next, window: settings.window, lookSystem: settings.lookSystem, webWindows: settings.webWindows };
  writeJson(userFile('settings.json'), settings);
  if (!!prev.startWithSystem !== !!settings.startWithSystem) applyAutostart(!!settings.startWithSystem);
  ensureTray();
  if (prev.language !== settings.language) updateTray();
  refreshChrome();
  return true;
});
ipcMain.handle('hub:take-view', () => {
  const v = pendingView;
  pendingView = null;
  return v;
});
// Neustart, damit ein anderer Stil (mit/ohne eigene Titelleiste) ganz gilt; im Test nie
ipcMain.handle('app:relaunch', () => {
  if (selfTest || !win) return false;
  // nicht versteckt im Infobereich neu starten, sondern mit Fenster
  app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--autostart' && !a.startsWith('--view=')) });
  app.quit();
  return true;
});

ipcMain.handle('app:info', () => ({
  chrome,
  version: app.getVersion(),
  platform: process.platform,
  dark: nativeTheme.shouldUseDarkColors,
  selfTest: !!selfTest,
  // Hintergrundbetrieb mit Symbol im Infobereich: Windows, macOS und Linux
  startWithSystem: true,
  sys: SYS,
}));
nativeTheme.on('updated', () => send('app:system-theme', nativeTheme.shouldUseDarkColors));

ipcMain.handle('hub:state', () => snapshot());
ipcMain.handle('hub:refresh', (_e, force) => refresh(!!force));
ipcMain.handle('hub:install', (_e, id) => (byId[id] ? enqueue(id, state.installed[id] ? 'update' : 'install') : false));
ipcMain.handle('hub:uninstall', (_e, id) => (byId[id] ? enqueue(id, 'uninstall') : false));
ipcMain.handle('hub:cancel', (_e, id) => {
  const i = queue.findIndex((q) => q.id === id);
  if (i >= 0) {
    queue.splice(i, 1);
    setJob(id, null);
    return true;
  }
  if (controllers[id] && state.jobs[id] && state.jobs[id].phase === 'download') {
    controllers[id].abort();
    return true;
  }
  return false;
});
ipcMain.handle('hub:dismiss', (_e, id) => {
  if (state.jobs[id] && ['done', 'error', 'canceled'].includes(state.jobs[id].phase)) setJob(id, null);
});
ipcMain.handle('hub:open', (_e, id) => {
  const have = state.installed[id];
  if (!have) return false;
  if (/\.html?$/i.test(have.exe)) return shell.openPath(have.exe).then((err) => !err);
  if (selfTest) return fs.existsSync(have.exe);
  return setup.launch(have.exe);
});
ipcMain.handle('hub:move', (_e, ids) => (Array.isArray(ids) ? ids.filter((id) => byId[id] && state.installed[id]).map((id) => enqueue(id, 'move')) : []));
ipcMain.handle('hub:pick-dir', async (_e, current) => {
  if (selfTest) return process.env.WHUB_PICK_DIR || null;
  const r = await dialog.showOpenDialog(win, { title: t('installDir'), defaultPath: current || process.env.LOCALAPPDATA || app.getPath('home'), properties: ['openDirectory', 'createDirectory', 'promptToCreate'] });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});
ipcMain.handle('hub:web', (_e, id, url) => openWebApp(id, url));
ipcMain.handle('hub:web-sync', () => (web ? web.sync().then(() => web.status()) : null));
ipcMain.handle('hub:reveal', (_e, id) => {
  const have = state.installed[id];
  if (have && have.exe && fs.existsSync(have.exe)) shell.showItemInFolder(have.exe);
});
ipcMain.handle('shell:open-external', (_e, url) => {
  if (/^https:\/\//i.test(url)) shell.openExternal(url);
});

// ---------------------------------------------------------------- Selbst-Update (wie bei den anderen Programmen)
function isTarGz() {
  if (process.platform !== 'linux') return false;
  const exe = app.getPath('exe');
  return !exe.startsWith('/usr/') && !exe.startsWith('/opt/');
}
function setupAutoUpdate() {
  if (!app.isPackaged || selfTest) return;
  if (process.env.PORTABLE_EXECUTABLE_DIR || process.platform === 'darwin' || isTarGz()) return setupUpdateNotice();
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  let retry = null;
  autoUpdater.on('error', () => {
    clearTimeout(retry);
    retry = setTimeout(check, 10 * 60 * 1000);
  });
  const laterFile = userFile('update.json');
  let asking = false;
  autoUpdater.on('update-downloaded', async (info) => {
    const later = readJson(laterFile, {});
    // ohne Fenster nicht stören: das Update kommt beim Beenden ohnehin dazu
    if (!win || asking || busy || (later.version === info.version && Date.now() < later.until)) return;
    asking = true;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      buttons: [t('restartNow'), t('later')],
      defaultId: 0,
      cancelId: 1,
      title: t('updateTitle'),
      message: t('updateReady', { version: info.version }),
      detail: t('updateDetail'),
    });
    asking = false;
    if (response === 0) autoUpdater.quitAndInstall(true, true);  // still installieren (kein Installationsfenster), danach wieder starten
    else writeJson(laterFile, { version: info.version, until: Date.now() + 14 * 24 * 3600 * 1000 });
  });
  setTimeout(check, 5000);
  setInterval(check, HOUR);
}
function setupUpdateNotice() {
  const laterFile = userFile('update.json');
  let asked = false;
  const check = async () => {
    if (asked || !win) return;
    const { list } = await gh.releases(REPO);
    const rel = gh.latest(list);
    const version = rel ? rel.tag.replace(/^v/, '') : '';
    if (!version || !newer(version, app.getVersion())) return;
    const later = readJson(laterFile, {});
    if (later.version === version && Date.now() < later.until) return;
    asked = true;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      buttons: [t('openDownloadPage'), t('later')],
      defaultId: 0,
      cancelId: 1,
      title: t('updateTitle'),
      message: t('updateAvailable', { version }),
      detail: t('updateManualDetail'),
    });
    if (response === 0) shell.openExternal(rel.url || `https://github.com/${REPO}/releases/latest`);
    else writeJson(laterFile, { version, until: Date.now() + 14 * 24 * 3600 * 1000 });
  };
  setTimeout(check, 8000);
  setInterval(check, CHECK_EVERY);
}

// ---------------------------------------------------------------- Start
if (!selfTest && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // noch einmal gestartet (Startmenü, Verknüpfung): Fenster zeigen, auch aus dem Infobereich heraus
  app.on('second-instance', (_e, argv) => {
    if (!argv.includes('--autostart')) openWindow();
  });
  app.whenReady().then(() => {
    settings = readJson(userFile('settings.json'), {});
  // 1.4: wer das alte Standard-Aussehen hatte, bekommt einmalig das zum System passende
  if (!settings.lookSystem) {
    if (!settings.look || settings.look === 'standard') settings.look = 'auto';
    settings.lookSystem = true;
  }
  // Tests/Bilder: Aussehen und hell/dunkel vorgeben
  if (selfTest && process.env.WHUB_LOOK) settings.look = process.env.WHUB_LOOK;
  if (selfTest && process.env.WHUB_MODE) settings.mode = process.env.WHUB_MODE;
    gh.init(path.join(app.getPath('userData'), 'cache'));
    inst.init(app.getPath('userData'));
    web = webprograms.create({
      builtinDir: process.env.WHUB_WEB_BUILTIN || (app.isPackaged ? path.join(process.resourcesPath, 'webapps') : path.join(__dirname, '..', 'webapps-snapshot')),
      userDir: userFile('webapps'),
      origin: process.env.WHUB_WEB_ORIGIN || undefined,
      cdnOrigin: process.env.WHUB_WEB_CDN || undefined,
      offlinePage,
      onChange: () => send('hub:state', snapshot()),
    });
    // Symbole der Web-Programme auch in der Oberfläche von W Hub
    web.prepare(session.defaultSession);
    if (process.platform === 'darwin' && !selfTest) {
      try {
        if (app.getLoginItemSettings().wasOpenedAtLogin) background = true;
      } catch {
        // ältere macOS-Versionen
      }
    }
    // ohne die Option ist ein Hintergrundstart ein Überbleibsel: normal öffnen
    if (background && !settings.startWithSystem && !selfTest) background = false;
    buildMenu();
    if (background) {
      // nur der Hauptprozess: kein Fenster, keine Oberfläche, bis jemand auf "Öffnen" klickt
      if (process.platform === 'darwin' && app.dock) app.dock.hide();
      ensureTray();
      const first = async () => {
        await refresh(false, true);
        updateTray();
        if (state.error === 'offline') setTimeout(first, Number(process.env.WHUB_RETRY_MS) || RETRY_OFFLINE);
      };
      setTimeout(first, selfTest ? 200 : 15000);
    } else {
      createWindow();
      ensureTray();
    }
    // Pfad im Autostart aktuell halten (z. B. nach einem Update an anderer Stelle)
    if (settings.startWithSystem) applyAutostart(true);
    setupAutoUpdate();
    // regelmäßig nachsehen, solange W Hub läuft (auch nur im Infobereich)
    if (!selfTest) setInterval(() => refresh(false, true).then(updateTray, () => {}), CHECK_EVERY);
    const hubApi = { web: () => web, openWebApp, state, queue, webWins, stats, notes, refresh, autoUpdate, openWindow, trayCheck, tray: () => tray, win: () => win, loginItem: () => loginItem, autostartFile, setup };
    if (selfTest) require(path.join(__dirname, '..', 'tools', { '--siteshots': 'siteshots.js', '--selftest-bg': 'selftest-bg.js', '--selftest-web': 'selftest-web.js' }[testArg] || 'selftest.js'))(win, selfTest, hubApi);
  });
}

app.on('before-quit', () => {
  for (const c of Object.values(controllers)) c.abort();
  try {
    writeJson(userFile('settings.json'), settings);
  } catch {
    // egal
  }
});
// mit Symbol im Infobereich schließt das X nur das Fenster, W Hub läuft weiter
app.on('window-all-closed', () => {
  if (!tray) app.quit();
});
app.on('activate', () => {
  if (!win) openWindow();
});

nativeTheme.on('updated', refreshChrome);
