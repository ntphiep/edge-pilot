// Named browser sessions: launch a CDP-enabled browser on a clone of a real profile, on a persistent
// automation profile, or on a fresh profile, or open a window of the user's running browser through the
// edge-pilot bridge extension (real mode); record it under ~/.edge-pilot/sessions; stop and clean up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { browserInfo, browserVersion, resolveProfile, pilotHome, slug, IS_WIN, IS_MAC } from './platform.mjs';
import { CDP, httpJson, sleep } from './cdp.mjs';
import { findBridge, openScope, closeScope, readonlyScope, listBridges, matchBridge, bridgeSetupHelp } from './bridge.mjs';

const SESS_DIR = () => path.join(pilotHome(), 'sessions');
const PROFILES_DIR = () => path.join(pilotHome(), 'profiles');
const CLONE_PREFIX = 'edge-pilot-clone-';

// Profile entries copied in clone mode. Enough for cookie and token based logins of most web apps.
export const CLONE_BASE = ['Cookies', 'Cookies-journal', 'Network', 'Preferences', 'Secure Preferences', 'Local Storage', 'Session Storage'];
// Entries skipped by --full (caches and large derived data).
const FULL_SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache',
  'ShaderCache', 'optimization_guide_hint_cache_store', 'optimization_guide_model_store', 'blob_storage', 'Extensions',
  'Download Service', 'BrowsingTopicsSiteData', 'History', 'History-journal', 'Visited Links', 'Top Sites', 'Favicons']);
const SKIP_NAMES = new Set(['LOCK', 'lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort']);

export class PilotError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); return d; }
function sessFile(name) { return path.join(SESS_DIR(), `${slug(name)}.json`); }
export function tokensFile(name) { return path.join(SESS_DIR(), `${slug(name)}.tokens.json`); }
export function guardLog(name) { return path.join(SESS_DIR(), `${slug(name)}.guard.log`); }
export function persistDir(name) { return path.join(PROFILES_DIR(), slug(name)); }

export function readSession(name) {
  try { return JSON.parse(fs.readFileSync(sessFile(name), 'utf8')); } catch { return null; }
}

// Write via a temp file and rename, so a parallel reader never sees half a file.
export function writeAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function writeSession(s) {
  writeAtomic(sessFile(s.name), JSON.stringify(s, null, 2));
}

export function listSessions() {
  if (!fs.existsSync(SESS_DIR())) return [];
  return fs.readdirSync(SESS_DIR()).filter((f) => f.endsWith('.json') && !f.endsWith('.tokens.json'))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(SESS_DIR(), f), 'utf8')); } catch { return null; } })
    .filter(Boolean);
}

export async function alive(s) {
  if (!s?.cdp) return false;
  try { await httpJson(`${s.cdp}/json/version`, 1500); return true; } catch { return false; }
}

// Session to act on: the named one, else the only live one.
export async function pickSession(name) {
  if (name) {
    const s = readSession(name);
    if (!s) throw new PilotError('NO_SESSION', `no session "${name}"; start one with: edgectl start ${name} --profile <profile>`);
    if (!(await alive(s))) throw new PilotError('DEAD_SESSION', `session "${name}" is not running; run: edgectl gc && edgectl start ${name} ...`);
    return s;
  }
  const live = [];
  for (const s of listSessions()) if (await alive(s)) live.push(s);
  if (live.length === 1) return live[0];
  if (!live.length) throw new PilotError('NO_SESSION', 'no running session; start one with: edgectl start <name> --profile <profile>');
  throw new PilotError('AMBIGUOUS', `several sessions running (${live.map((s) => s.name).join(', ')}); pass -s <name>`);
}

function copyEntry(src, dst, problems) {
  const st = fs.statSync(src, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory()) {
    ensureDir(dst);
    for (const e of fs.readdirSync(src)) {
      if (SKIP_NAMES.has(e)) continue;
      copyEntry(path.join(src, e), path.join(dst, e), problems);
    }
    return;
  }
  try {
    fs.copyFileSync(src, dst);
  } catch (e) {
    if (e.code === 'ENOENT') return; // removed by the running browser during the copy (leveldb compaction)
    problems.push({ file: src, code: e.code, message: e.message });
  }
}

// Copy the login state of one real profile into a new user data dir.
export function cloneProfile({ sourceData, profileDir, targetData, include = [], full = false, targetProfileDir = profileDir, skip = [] }) {
  const problems = [];
  ensureDir(path.join(targetData, targetProfileDir));
  copyEntry(path.join(sourceData, 'Local State'), path.join(targetData, 'Local State'), problems);
  const src = path.join(sourceData, profileDir);
  const entries = (full
    ? fs.readdirSync(src).filter((e) => !FULL_SKIP.has(e) && !SKIP_NAMES.has(e))
    : [...CLONE_BASE, ...include]).filter((e) => !skip.includes(e));
  for (const e of entries) copyEntry(path.join(src, e), path.join(targetData, targetProfileDir, e), problems);
  resetZoom(path.join(targetData, targetProfileDir, 'Preferences'));
  const cookieLocked = problems.filter((p) => /[\\/]Cookies(-journal)?$/.test(p.file));
  return { problems, cookieLocked: cookieLocked.length > 0 };
}

// Zoom levels the user set per site (or as default) would scale screenshots and layout measurements of the clone.
export function resetZoom(prefsFile) {
  try {
    const prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
    if (!prefs.partition) return;
    delete prefs.partition.per_host_zoom_levels;
    delete prefs.partition.default_zoom_level;
    fs.writeFileSync(prefsFile, JSON.stringify(prefs));
  } catch { /* no Preferences copied */ }
}

// Windows Chromium 127+ keeps an app-bound key in Local State; cookies under it only open in the original user data dir.
export function appBoundEncryption(dataDir) {
  if (!IS_WIN) return false;
  try { return !!JSON.parse(fs.readFileSync(path.join(dataDir, 'Local State'), 'utf8')).os_crypt?.app_bound_encrypted_key; } catch { return false; }
}

// The persistent profile created with "edgectl login NAME --for <profile>" for this real profile.
export function persistentFor(browser, profile) {
  return listPersistent().find((p) => p.for && (p.for.browser || 'edge') === browser
    && (p.for.account ? p.for.account === profile.account : p.for.dir === profile.dir));
}

export function linkPersistent(name, browser, profile) {
  const dir = ensureDir(persistDir(name));
  const metaFile = path.join(dir, 'edge-pilot.json');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { /* new */ }
  meta.for = { browser, dir: profile.dir, name: profile.name, account: profile.account };
  meta.linkedAt = new Date().toISOString();
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
}

function readPort(userDataDir) {
  try {
    const line = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0];
    return Number(line) || null;
  } catch { return null; }
}

function winQuote(a) {
  return /[\s"]/.test(a) ? `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : a;
}

function launch(exe, args, { headed } = {}) {
  if (IS_WIN && !headed) {
    // Created through WMI so the browser leaves the job object of the caller (OpenSSH, a terminal or an agent
    // runner kill their job on exit); it lives until "edgectl stop".
    const cmdLine = [exe, ...args].map(winQuote).join(' ').replace(/'/g, "''");
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine}' }; "$($r.ReturnValue) $($r.ProcessId)"`],
    { encoding: 'utf8', windowsHide: true }).trim().split(/\s+/);
    if (out[0] !== '0') throw new PilotError('LAUNCH_FAILED', `Win32_Process.Create returned ${out[0]}`);
    return Number(out[1]);
  }
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

export async function start(name, o = {}) {
  name = slug(name || 'default');
  const existing = readSession(name);
  if (existing && (await alive(existing))) return { ...existing, reused: true };
  if (existing) { // a dead record: remove what it left behind
    killTree(existing.pid, existing.userDataDir);
    if (existing.ephemeral) await rmRetry(existing.userDataDir);
    cleanupRecord(existing);
  }

  const b = browserInfo(o.browser || 'edge');
  if (!b.exe) throw new PilotError('NO_BROWSER', `${b.name} not found; set EDGE_PILOT_BROWSER_EXE to its executable`);

  let mode = o.mode || 'auto';
  let userDataDir; let profileDir = 'Default'; let profile = null; let cookieSource = null; const warnings = [];

  if (o.persist) mode = 'persist';
  if (mode === 'real') return startReal(name, b, o, warnings);
  if (mode === 'auto' || mode === 'clone') {
    profile = resolveProfile(b.data, o.profile);
    if (!profile) throw new PilotError('NO_PROFILE', `no profile in ${b.data}; use --mode fresh or --persist <name>`);
    profileDir = profile.dir;
    const linked = persistentFor(b.name, profile);
    const abe = appBoundEncryption(b.data);
    const bridged = mode === 'auto' && abe ? await bridgeFor(b.name, profile) : null;
    if (bridged) {
      // Headless clone of the profile; its cookies (unreadable in a copy on Windows) come from the running
      // browser through the bridge, read with chrome.cookies: no window, no tab, nothing on the user's screen.
      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${CLONE_PREFIX}${name}-`));
      let r;
      try { r = cloneProfile({ sourceData: b.data, profileDir, targetData: userDataDir, include: o.include || [], full: o.full, skip: ['Cookies', 'Cookies-journal'] }); }
      catch (e) { fs.rmSync(userDataDir, { recursive: true, force: true }); throw e; }
      mode = 'clone'; cookieSource = bridged;
      warnings.push(`headless clone of "${profile.dir}" with the cookies of the running ${b.name}, copied through the edge-pilot bridge`);
      for (const p of r.problems) warnings.push(`not copied: ${p.file} (${p.code})`);
    } else if (mode === 'auto' && linked && abe) {
      mode = 'persist'; o.persist = linked.name;
      warnings.push(`using persistent profile "${linked.name}" linked to "${profile.dir}" (Windows app-bound cookies cannot be cloned)`);
    } else if (mode === 'auto' && abe) {
      throw new PilotError('APP_BOUND', [
        `${b.name} on Windows encrypts cookies with app-bound encryption, so a copied profile starts logged out. Either:`,
        `  a) drive the real ${b.name} window with its logins (no login needed): install the bridge once,`,
        '     edgectl bridge install, load the extension in that profile, then: edgectl start ' + name + ` --mode real --profile "${profile.dir}"`,
        '  b) a headless persistent profile linked to this one (log in once, MFA included):',
        `     edgectl login ${slug(profile.name || profile.dir)} --for "${profile.dir}" --url <site to log in to>`,
        `     then edgectl stop ${slug(profile.name || profile.dir)}; later "edgectl start ${name} --profile \"${profile.dir}\"" uses it.`,
        'Use --mode clone to copy anyway (local storage only), or --mode fresh for an empty profile.',
      ].join('\n'));
    } else {
      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${CLONE_PREFIX}${name}-`));
      let r;
      try { r = cloneProfile({ sourceData: b.data, profileDir, targetData: userDataDir, include: o.include || [], full: o.full }); }
      catch (e) { fs.rmSync(userDataDir, { recursive: true, force: true }); throw e; }
      if (r.cookieLocked) {
        fs.rmSync(userDataDir, { recursive: true, force: true }); userDataDir = null;
        const viaBridge = mode === 'auto' && !linked ? await bridgeFor(b.name, profile) : null;
        if (mode === 'auto' && linked) {
          mode = 'persist'; o.persist = linked.name;
          warnings.push(`cookies of "${profile.dir}" are locked by the running ${b.name}; using linked persistent profile "${linked.name}"`);
        } else if (viaBridge) {
          // same as the Windows path: a headless clone whose cookies come through the bridge, no window opened
          userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${CLONE_PREFIX}${name}-`));
          const r2 = cloneProfile({ sourceData: b.data, profileDir, targetData: userDataDir, include: o.include || [], full: o.full, skip: ['Cookies', 'Cookies-journal'] });
          mode = 'clone'; cookieSource = viaBridge;
          warnings.push(`cookies of "${profile.dir}" are locked by the running ${b.name}; copied them through the edge-pilot bridge`);
          for (const p of r2.problems) warnings.push(`not copied: ${p.file} (${p.code})`);
        } else {
          throw new PilotError('SOURCE_LOCKED', [
            `the running ${b.name} locks the cookie database of profile "${profile.dir}".`,
            `Close every ${b.name} window and retry, or set up a persistent profile once:`,
            `  edgectl login ${slug(profile.name || profile.dir)} --for "${profile.dir}" --url <site>`,
            `or drive the running ${b.name} itself: edgectl start ${name} --mode real (needs the bridge, see: edgectl bridge install)`,
          ].join('\n'));
        }
      } else {
        mode = 'clone';
        if (abe) warnings.push('app-bound encryption: cloned cookies are unreadable on Windows; only local storage carries over');
        for (const p of r.problems) warnings.push(`not copied: ${p.file} (${p.code})`);
      }
    }
  }
  if (mode === 'persist') {
    userDataDir = ensureDir(persistDir(o.persist || o.profile || name));
    profileDir = 'Default';
    const user = listSessions().find((s) => s.userDataDir === userDataDir && s.name !== name);
    if (user && (await alive(user))) {
      throw new PilotError('PROFILE_BUSY', `persistent profile ${userDataDir} is already open in session "${user.name}"; reuse it with -s ${user.name}`);
    }
  }
  if (mode === 'fresh') {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `${CLONE_PREFIX}${name}-`));
  }
  if (!userDataDir) throw new PilotError('BAD_MODE', `unknown mode "${mode}" (auto, clone, persist, fresh, real)`);
  const bus = linuxSessionBus();
  if (bus && mode === 'clone' && !cookieSource && (!bus.found || !bus.desktop)) {
    warnings.push(`${bus.found ? 'no desktop session variables (XDG_CURRENT_DESKTOP)' : `no session D-Bus at ${bus.path}`}: the browser cannot pick the keyring, so the cloned cookies may stay unreadable; log in to the desktop once, pass --arg --password-store=kwallet5 (KDE) or gnome-libsecret (GNOME), or use a persistent profile (edgectl login)`);
  }

  fs.rmSync(path.join(userDataDir, 'DevToolsActivePort'), { force: true });
  const args = [
    `--user-data-dir=${userDataDir}`, `--profile-directory=${profileDir}`,
    `--remote-debugging-port=${o.port || 0}`, '--remote-allow-origins=*',
    '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
    // keep tabs that are not in front running at full speed
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ];
  if (!o.headed) args.push('--headless=new');
  const ua = o.ua === 'keep' ? null : (o.ua || (!o.headed && desktopUA(b)));
  if (ua) args.push(`--user-agent=${ua}`); // headless announces "HeadlessChrome", which some sites refuse
  if (o.windowSize) args.push(`--window-size=${o.windowSize}`);
  for (const a of o.args || []) args.push(a);
  args.push((!cookieSource && o.url) || 'about:blank'); // with copied cookies, the first page opens once they are set
  const pid = launch(b.exe, args, { headed: o.headed });

  let port = null;
  for (let i = 0; i < 300 && !port; i++) { await sleep(100); port = readPort(userDataDir); }
  if (!port) {
    killTree(pid, userDataDir);
    if (mode !== 'persist') await rmRetry(userDataDir);
    const hint = !IS_WIN && !IS_MAC && !(o.args || []).includes('--no-sandbox') ? '; if the kernel restricts user namespaces (edgectl doctor shows apparmorRestrictsUserns), retry with --arg --no-sandbox' : '';
    throw new PilotError('LAUNCH_FAILED', `${b.name} did not open a DevTools port within 30 s (user data dir ${userDataDir})${hint}`);
  }
  const s = {
    name, browser: b.name, mode, headed: !!o.headed, readonly: !!o.readonly,
    profile: profile ? { dir: profile.dir, name: profile.name, account: profile.account } : { dir: profileDir, persist: mode === 'persist' ? userDataDir : undefined },
    userDataDir, ephemeral: mode === 'clone' || mode === 'fresh', pid, port,
    cdp: `http://127.0.0.1:${port}`, startedAt: new Date().toISOString(), warnings,
  };
  for (let i = 0; i < 100 && !(await alive(s)); i++) await sleep(100);
  if (cookieSource) {
    try { s.cookiesCopied = await copyCookies(cookieSource, name, s.cdp); }
    catch (e) { await stop(s); throw new PilotError('COOKIE_SYNC_FAILED', `copying cookies through the edge-pilot bridge failed: ${e.message}`); }
    if (o.url) {
      const c = await CDP.connect(s.cdp);
      try {
        const blank = (await c.pages()).find((p) => p.url === 'about:blank');
        const p = blank ? await c.attach(blank.targetId) : await c.newPage();
        await p.goto(o.url, { wait: 'none' });
        s.tab = p.targetId;
      } finally { c.close(); }
    }
  }
  writeSession(s);
  return s;
}

// Read every cookie of a real profile through its bridge (an all-tabs scope opens no window and attaches to no tab)
// and set them in the session browser. Host-only cookies are set by URL so they stay host-only.
export async function copyCookies(bridge, name, cdpUrl) {
  const key = `${name}-cookies`;
  const sc = await openScope(bridge, { name: key, allTabs: true });
  let cookies;
  try {
    const src = await CDP.connect(`http://127.0.0.1:${sc.port}/${sc.token}`);
    try { ({ cookies } = await src.send('Storage.getCookies')); } finally { src.close(); }
  } finally { await closeScope(bridge, key).catch(() => {}); }
  const params = cookies.map((k) => {
    const c = { name: k.name, value: k.value, path: k.path, secure: k.secure, httpOnly: k.httpOnly };
    if (k.domain.startsWith('.')) c.domain = k.domain;
    else c.url = `${k.secure ? 'https' : 'http'}://${k.domain}${k.path || '/'}`;
    if (k.sameSite) c.sameSite = k.sameSite;
    if (!k.session && k.expires > 0) c.expires = k.expires;
    return c;
  });
  const dst = await CDP.connect(cdpUrl);
  try { await dst.send('Storage.setCookies', { cookies: params }); } finally { dst.close(); }
  return params.length;
}

// A connected bridge for this real profile, if any (never launches the browser).
async function bridgeFor(browser, profile) {
  const hit = matchBridge(await listBridges(), browser, profile.dir, profile);
  return hit === 'ambiguous' ? null : hit;
}

// Real mode: a window of the user's running browser (or all its tabs with allTabs), driven through the bridge
// extension. Nothing is launched or copied; stop closes the window.
async function startReal(name, b, o, warnings) {
  let found;
  try { found = await findBridge({ browser: b.name, profile: o.profile, launch: o.launch !== false }); }
  catch (e) { throw new PilotError(e.code || 'NO_BRIDGE', e.message || bridgeSetupHelp(b.name)); }
  const { bridge, profile, marker } = found;
  // The session window opens minimized, so it does not cover the user's work; --headed shows it.
  const sc = await openScope(bridge, { name, allTabs: !!o.allTabs, url: o.url, adoptUrl: marker, state: o.headed ? undefined : 'minimized' });
  if (o.readonly) {
    try { await readonlyScope(bridge, name, o.allow || []); }
    catch (e) { await closeScope(bridge, name).catch(() => {}); throw new PilotError('GUARD_FAILED', e.message); }
    if (sc.all) warnings.push('read-only mode covers every tab of the profile, your own browsing included');
  }
  const s = {
    name, browser: b.name, mode: 'real', headed: true, readonly: !!o.readonly,
    profile: { dir: profile?.dir, name: profile?.name, account: bridge.email || profile?.account },
    scope: sc.all ? 'all-tabs' : 'window', windowId: sc.windowId,
    bridge: { pid: bridge.pid, port: bridge.port, profileId: bridge.profileId },
    userDataDir: null, ephemeral: false, pid: null, port: sc.port,
    cdp: `http://127.0.0.1:${sc.port}/${sc.token}`, startedAt: new Date().toISOString(), warnings,
  };
  writeSession(s);
  return s;
}

// Linux: Edge and Chrome read the cookie key from the desktop keyring (KWallet, GNOME keyring) over the session D-Bus,
// and pick the keyring by the desktop variables (XDG_CURRENT_DESKTOP, KDE_SESSION_VERSION). A shell from ssh or cron
// has neither, so the browser falls back to its built-in key and the real cookies do not decrypt (tested on KDE:
// 0 cookies without the variables, 1435 with them). Takes the bus socket and the desktop variables of the user's
// graphical session (systemd user manager) for every variable that is unset. null off Linux.
const DESKTOP_VARS = ['XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP', 'DESKTOP_SESSION', 'KDE_FULL_SESSION', 'KDE_SESSION_VERSION'];
export function linuxSessionBus() {
  if (IS_WIN || IS_MAC) return null;
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
  const bus = path.join(dir, 'bus');
  const found = !!process.env.DBUS_SESSION_BUS_ADDRESS || fs.existsSync(bus);
  if (!found) return { path: bus, found };
  process.env.XDG_RUNTIME_DIR ||= dir;
  process.env.DBUS_SESSION_BUS_ADDRESS ||= `unix:path=${bus}`;
  if (!process.env.XDG_CURRENT_DESKTOP) {
    try {
      const env = execFileSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of env.split('\n')) {
        const i = line.indexOf('='); const k = line.slice(0, i);
        if (DESKTOP_VARS.includes(k) && !process.env[k]) process.env[k] = line.slice(i + 1);
      }
    } catch { /* no systemd user manager */ }
  }
  return { path: bus, found, desktop: process.env.XDG_CURRENT_DESKTOP || null };
}

// The user agent the same browser sends with a window, built from the installed version.
function desktopUA(b) {
  const major = /(\d+)\.\d+\.\d+/.exec(browserVersion(b.exe) || '')?.[1];
  if (!major) return null;
  const osPart = IS_WIN ? 'Windows NT 10.0; Win64; x64' : IS_MAC ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  const base = `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  return b.name === 'edge' ? `${base} Edg/${major}.0.0.0` : base;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Pids whose command line contains needle as a whole argument (followed by a space, a quote or the end).
function pidsByArg(needle) {
  try {
    let rows;
    if (IS_WIN) {
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 });
      rows = out.split(/\r?\n/).map((l) => [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)]);
    } else {
      const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 });
      rows = out.split('\n').map((l) => { const t = l.trim(); const i = t.indexOf(' '); return [t.slice(0, i), t.slice(i + 1)]; });
    }
    return rows.filter(([, cmd]) => {
      const i = (cmd || '').indexOf(needle);
      return i >= 0 && /^($|[\s"])/.test(cmd.slice(i + needle.length));
    }).map(([pid]) => Number(pid)).filter((pid) => pid && pid !== process.pid);
  } catch { return []; }
}

const pidsByUserDataDir = (dir) => pidsByArg(`--user-data-dir=${dir}`);
export const guardPids = (name) => pidsByArg(`_guard ${name}`);

// Kill the browser of a user data dir. The recorded pid is only trusted when its command line still names that
// dir, so a pid reused by another program after a reboot is never touched.
export function killTree(pid, userDataDir) {
  const pids = new Set(userDataDir ? pidsByUserDataDir(userDataDir) : []);
  for (const p of pids) {
    try {
      if (IS_WIN) execFileSync('taskkill', ['/PID', String(p), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else if (p === pid) { try { process.kill(-p, 'SIGKILL'); } catch { process.kill(p, 'SIGKILL'); } }
      else process.kill(p, 'SIGKILL');
    } catch { /* already gone */ }
  }
}

// Remove a folder; on Windows exiting browser processes can still hold or even recreate files for a moment,
// so retry until it stays gone.
async function rmRetry(dir) {
  for (let i = 0; i < 30; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* busy, retry */ }
    if (!fs.existsSync(dir)) {
      await sleep(150); // an exiting process can recreate a file right after the delete
      if (!fs.existsSync(dir)) return true;
    }
    await sleep(i < 8 ? 100 : 400);
  }
  return false;
}

function cleanupRecord(s) {
  for (const f of [sessFile(s.name), tokensFile(s.name), guardLog(s.name), usedFile(s.name)]) fs.rmSync(f, { force: true });
}

// Last use of a session: the mtime of an empty marker file, touched by every command on it.
const usedFile = (name) => path.join(SESS_DIR(), `${slug(name)}.used`);
export function touch(s) { try { fs.writeFileSync(usedFile(s.name), ''); } catch { /* no sessions folder */ } }

// Stop headless clone and fresh sessions unused for `minutes`: their folder holds a copy of the profile's cookies.
// Persistent, real-mode and headed sessions are left alone, and so is the session the current command names.
export async function stopIdle(minutes, keep) {
  const stopped = [];
  for (const s of listSessions()) {
    if (!s.ephemeral || s.headed || s.mode === 'real' || s.name === keep) continue;
    const used = fs.statSync(usedFile(s.name), { throwIfNoEntry: false })?.mtimeMs || 0;
    if (Date.now() - Math.max(used, Date.parse(s.startedAt) || 0) < minutes * 60_000) continue;
    await stop(s);
    stopped.push(s);
  }
  return stopped;
}

export async function stop(s) {
  // Listing processes costs about 0.7 s on Windows, so it only runs when there is something to find: a guard
  // (read-only sessions), a browser that did not exit after Browser.close, or a profile that is not a clone.
  if (s.readonly) for (const g of guardPids(s.name)) { try { process.kill(g); } catch { /* gone */ } }
  const live = await alive(s);
  if (live && s.ephemeral && pidAlive(s.pid)) {
    // A clone is deleted anyway, so nothing needs flushing; Edge takes about 6.5 s to exit after Browser.close.
    // The live CDP endpoint on the recorded port shows the recorded pid is still this browser.
    try {
      if (IS_WIN) execFileSync('taskkill', ['/PID', String(s.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else { try { process.kill(-s.pid, 'SIGKILL'); } catch { process.kill(s.pid, 'SIGKILL'); } }
    } catch { /* already gone */ }
  } else if (live) {
    try { // graceful close flushes cookies of persistent profiles to disk
      const c = await CDP.connect(s.cdp);
      await c.send('Browser.close').catch(() => {});
      c.close();
    } catch { /* fall through to kill */ }
  }
  for (let i = 0; i < 50 && (pidAlive(s.pid) || (!s.pid && (await alive(s)))); i++) await sleep(100);
  // A clone folder that deletes cleanly proves no process still uses it; other profiles are always checked.
  if (!s.ephemeral || pidAlive(s.pid)) killTree(s.pid, s.userDataDir);
  let removed = null;
  if (s.ephemeral && path.basename(s.userDataDir).startsWith(CLONE_PREFIX)) {
    removed = await rmRetry(s.userDataDir);
    if (!removed) { killTree(s.pid, s.userDataDir); removed = await rmRetry(s.userDataDir); }
  }
  cleanupRecord(s);
  return { name: s.name, stopped: true, removedClone: removed };
}

// Remove records of dead sessions and clone folders that no live session owns.
export async function gc({ maxAgeMs = 3600_000 } = {}) {
  const out = { records: [], clones: [] };
  const owned = new Set();
  for (const s of listSessions()) {
    let live = false;
    for (let i = 0; i < 3 && !live; i++) { live = await alive(s); if (!live) await sleep(1000); }
    if (live) { owned.add(s.userDataDir); continue; }
    for (const g of guardPids(s.name)) { try { process.kill(g); } catch { /* gone */ } }
    killTree(s.pid, s.userDataDir);
    if (s.ephemeral) await rmRetry(s.userDataDir);
    cleanupRecord(s);
    out.records.push(s.name);
  }
  for (const d of fs.readdirSync(os.tmpdir())) {
    if (!d.startsWith(CLONE_PREFIX)) continue;
    const p = path.join(os.tmpdir(), d);
    if (owned.has(p)) continue;
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (!st || Date.now() - st.mtimeMs < maxAgeMs || pidsByUserDataDir(p).length) continue;
    if (await rmRetry(p)) out.clones.push(p);
  }
  return out;
}

export function listPersistent() {
  if (!fs.existsSync(PROFILES_DIR())) return [];
  return fs.readdirSync(PROFILES_DIR()).map((d) => {
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(PROFILES_DIR(), d, 'edge-pilot.json'), 'utf8')); } catch { /* none */ }
    return { name: d, dir: path.join(PROFILES_DIR(), d), ...meta };
  });
}

// Seed a persistent profile from a real profile (the browser must not lock the cookie file).
export function importProfile(name, { browser = 'edge', profile, full = false, include = [] } = {}) {
  const b = browserInfo(browser);
  const p = resolveProfile(b.data, profile);
  const target = persistDir(name);
  const r = cloneProfile({ sourceData: b.data, profileDir: p.dir, targetData: target, targetProfileDir: 'Default', include, full });
  if (r.cookieLocked) {
    throw new PilotError('SOURCE_LOCKED', `the running ${b.name} locks the cookies of "${p.dir}"; close every ${b.name} window and retry, or use: edgectl login ${name}`);
  }
  fs.writeFileSync(path.join(target, 'edge-pilot.json'), JSON.stringify({ importedFrom: p, importedAt: new Date().toISOString() }, null, 2));
  return { name, dir: target, from: p, problems: r.problems };
}
