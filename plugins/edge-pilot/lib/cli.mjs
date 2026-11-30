// edgectl: drive Microsoft Edge (or Chrome) through CDP with the user's real logins.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CDP, Page, sleep, withTimeout } from './cdp.mjs';
import { browserInfo, browserVersion, listProfiles, pilotHome, slug, IS_WIN, loadAliases, aliasesFile } from './platform.mjs';
import {
  start, stop, gc, pickSession, listSessions, alive, writeSession, readSession, tokensFile, guardLog,
  importProfile, listPersistent, linkPersistent, writeAtomic, PilotError, linuxSessionBus, touch, stopIdle,
} from './session.mjs';
import { resolveProfile } from './platform.mjs';
import { runGuard } from './guard.mjs';
import { installBridge, uninstallBridge, listBridges, reloadBridges, extensionDir, EXTENSION_ID } from './bridge.mjs';

const VERSION = '0.7.0';
const SELF = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'edgectl');
const BOOL = new Set(['all-tabs', 'full', 'headed', 'new', 'print', 'json', 'raw', 'readonly', 'reuse', 'headers', 'all', 'help', 'bodies-all', 'keep', 'kept', 'open', 'root']);
const MULTI = new Set(['H', 'header', 'allow', 'include', 'arg', 'url-filter', 'keep-header']);
const SHORT = { s: 'session', X: 'method', H: 'H', d: 'data', o: 'out', h: 'help' };

function parse(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opt._rest = argv.slice(i + 1); break; }
    let key = null;
    if (a.startsWith('--')) key = a.slice(2);
    else if (/^-[A-Za-z]$/.test(a)) key = SHORT[a[1]] || a[1];
    if (!key) { pos.push(a); continue; }
    let val;
    if (key.includes('=')) [key, val] = [key.slice(0, key.indexOf('=')), key.slice(key.indexOf('=') + 1)];
    else if (BOOL.has(key)) val = true;
    else val = argv[++i];
    if (MULTI.has(key)) (opt[key] ||= []).push(val); else opt[key] = val;
  }
  return { pos, opt };
}

const out = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o, null, 2)) + '\n');
const info = (s) => process.stderr.write(s + '\n');

function mask(v) {
  if (!v) return v;
  return v.length <= 16 ? '***' : `${v.slice(0, 10)}...${v.slice(-4)} (${v.length} chars)`;
}

function jwtInfo(v) {
  const m = /([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]*)/.exec(v || '');
  if (!m) return null;
  try {
    const p = JSON.parse(Buffer.from(m[2], 'base64url').toString());
    const scp = p.scp && p.scp.length > 120 ? `${p.scp.slice(0, 120)}... (${p.scp.split(' ').length} scopes)` : p.scp;
    return { aud: p.aud, scp, exp: p.exp ? new Date(p.exp * 1000).toISOString() : undefined, upn: p.upn || p.unique_name || p.email };
  } catch { return null; }
}

async function withSession(opt, fn) {
  const s = await pickSession(opt.session);
  touch(s);
  const c = await CDP.connect(s.cdp);
  try { return await fn(s, c); } finally { c.close(); }
}

// Tabs in a stable order (first seen first): CDP returns targets in a changing order, so indexes from
// `edgectl tabs` stay valid across commands.
async function orderedPages(c, s) {
  const pages = await c.pages();
  const ids = new Set(pages.map((p) => p.targetId));
  const order = (s.tabOrder || []).filter((id) => ids.has(id));
  for (const p of pages) if (!order.includes(p.targetId)) order.push(p.targetId);
  if (JSON.stringify(order) !== JSON.stringify(s.tabOrder)) { s.tabOrder = order; writeSession(s); }
  return order.map((id) => pages.find((p) => p.targetId === id));
}

// The tab a command acts on: --tab (index, id prefix or URL substring), --new, the session's last tab, or the first tab.
async function getPage(c, s, opt) {
  const pages = await orderedPages(c, s);
  let t = null;
  if (opt.new) {
    const p = await c.newPage();
    s.tab = p.targetId; writeSession(s);
    return p;
  }
  if (opt.tab !== undefined) {
    const k = String(opt.tab);
    t = (/^\d{1,3}$/.test(k) ? pages[Number(k)] : null) || pages.find((p) => p.targetId.startsWith(k.toUpperCase())) || pages.find((p) => p.url.includes(k));
    if (!t) throw new PilotError('NO_TAB', `no tab matches "${k}"; run: edgectl tabs`);
  }
  // Without a remembered tab, skip browser pages such as edge://sync-confirmation-dialog/ that headless Edge can open.
  t ||= pages.find((p) => p.targetId === s.tab) || pages.find((p) => !/^(edge|chrome):/.test(p.url)) || pages[0];
  if (!t) return getPage(c, s, { new: true });
  if (s.tab !== t.targetId) { s.tab = t.targetId; writeSession(s); }
  return c.attach(t.targetId);
}

function readArg(v) {
  if (typeof v !== 'string') return v;
  if (v.startsWith('@')) return fs.readFileSync(v.slice(1), 'utf8');
  if (v === '-') return fs.readFileSync(0, 'utf8');
  return v;
}

function loadTokens(name) {
  try { return JSON.parse(fs.readFileSync(tokensFile(name), 'utf8')); } catch { return {}; }
}

function saveTokens(name, key, value) {
  const t = loadTokens(name); // reload: another edgectl may have saved a token meanwhile
  t[key] = value;
  writeAtomic(tokensFile(name), JSON.stringify(t, null, 2));
}

// Tokens kept after `stop` (token --keep): ~/.edge-pilot/tokens.json, mode 600, used until 2 minutes before expiry.
const KEPT = () => path.join(pilotHome(), 'tokens.json');
const DEFAULT_LIFE_MS = 50 * 60 * 1000; // a header whose expiry cannot be read (not a JWT)
function loadKept() {
  try { return JSON.parse(fs.readFileSync(KEPT(), 'utf8')); } catch { return {}; }
}
function tokenValid(t) {
  const exp = Date.parse(t?.exp || '');
  return !!t && (!exp || exp > Date.now() + 120000);
}
function keepToken(key, value) {
  const all = loadKept();
  for (const [k, v] of Object.entries(all)) if (!tokenValid(v)) delete all[k]; // drop expired ones on every write
  all[key] = { ...value, exp: value.exp || new Date(Date.now() + DEFAULT_LIFE_MS).toISOString() };
  writeAtomic(KEPT(), JSON.stringify(all, null, 2));
}

function headerList(list = []) {
  const h = {};
  for (const line of list) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return h;
}

// Hide values of password, secret and token fields in form or JSON request bodies printed by `net`.
const SECRET_KEY = '(?:pass(?:word|wd)?|secret|token|client_secret|refresh_token|access_token|otp|code_verifier)';
function redact(body) {
  if (!body) return body;
  return body
    .replace(new RegExp(`("${SECRET_KEY}"\\s*:\\s*)"[^"]*"`, 'gi'), '$1"***"')
    .replace(new RegExp(`((?:^|&)${SECRET_KEY}=)[^&]*`, 'gi'), '$1***');
}

// Pages web apps redirect to when the login of the profile expired.
const LOGIN_RE = /login\.microsoftonline|login\.live|login\.windows\.net|accounts\.google|facebook\.com\/login|\/login|signin|sso/i;

// '' when a TLS handshake with host:443 completes from this machine, else why not. A page load that failed on a
// reachable host is worth one retry; on an unreachable one it is not.
function reachable(host, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host, port: 443, servername: host, timeout: timeoutMs }, () => { sock.end(); resolve(''); });
    sock.on('timeout', () => { sock.destroy(); resolve(`no answer within ${timeoutMs / 1000} s`); });
    sock.on('error', (e) => resolve(e.code || e.message));
  });
}

// Where to evaluate: the page, or its frame whose URL matches frameRe. A cross-origin iframe is a target of its own,
// reached by auto-attaching to the page's children (headless and real mode alike); a same-origin frame is reached
// through its default execution context.
async function evalTarget(c, p, frameRe) {
  if (!frameRe) return { page: p };
  const re = new RegExp(frameRe);
  const children = [];
  const offAttach = c.on((m, e, sid) => { if (m === 'Target.attachedToTarget' && sid === p.sessionId) children.push(e); });
  // Chromium sends attachedToTarget for existing children before it answers setAutoAttach.
  await p.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  offAttach();
  const oopif = children.find((e) => e.targetInfo.type === 'iframe' && re.test(e.targetInfo.url));
  if (oopif) {
    await c.send('Runtime.runIfWaitingForDebugger', {}, oopif.sessionId).catch(() => {});
    return { page: new Page(c, oopif.targetInfo.targetId, oopif.sessionId) };
  }
  const targetInfos = children.map((e) => e.targetInfo);
  const { frameTree } = await p.send('Page.getFrameTree');
  const frames = [];
  (function walk(n) { frames.push(n.frame); (n.childFrames || []).forEach(walk); })(frameTree);
  const f = frames.find((x) => re.test(x.url));
  if (!f) {
    const all = [...frames.map((x) => x.url), ...targetInfos.filter((t) => t.type === 'iframe').map((t) => t.url)];
    throw new PilotError('NO_FRAME', `no frame matches /${frameRe}/; frames: ${all.join(' | ')}`);
  }
  const ctxs = [];
  const off = p.on((m, e) => { if (m === 'Runtime.executionContextCreated') ctxs.push(e.context); });
  await p.send('Runtime.enable'); off(); // existing contexts are reported before the reply
  const ctx = ctxs.find((x) => x.auxData?.frameId === f.id && x.auxData?.isDefault);
  if (!ctx) throw new PilotError('NO_FRAME', `frame ${f.url} has no script context yet; retry once it has loaded`);
  return { page: p, contextId: ctx.id };
}

const cmds = {};

cmds.help = () => out(`edgectl ${VERSION}: drive Edge/Chrome over CDP with your real logins.

Sessions
  doctor                              browser, profiles, sessions, agent-browser
  profiles                            real profiles with their signed-in account
  alias [NAME PROFILE] [--remove NAME] short name for a profile, usable in every --profile / --for
  start [name] [--profile P] [--mode auto|clone|persist|fresh|real] [--persist NAME]
        [--headed] [--readonly [--allow RE]...] [--url U] [--include ENTRY]... [--full]
        [--browser edge|chrome] [--port N] [--arg FLAG]... [--ua STRING|keep]
        --mode real: a window of your running browser with its logins (bridge extension);
        add --all-tabs to reach every tab of that profile instead of one window
  ls | stop [name|--all] | gc | cdp [-s name]
  login NAME [--for PROFILE] [--url U]  headed persistent profile, log in once (MFA etc.);
                                      --for links it to a real profile (needed on Windows)
  import NAME --profile P [--full]    seed a persistent profile from a real one (browser closed)
  persist                             list persistent profiles
  bridge install [--browser edge|chrome] [--open] | bridge status | bridge reload | bridge uninstall
                                      bridge extension for --mode real (load it once per profile)

Page work (-s NAME picks the session; default: the only running one)
  tabs | open URL [--new] [--wait load|domcontentloaded|none|MS] | close-tab [--tab T]
  eval JS|@file.js [--tab T] [--frame URL_RE] [--dialog accept|dismiss]
                                      run JS in the page (or one of its iframes), print the JSON value
  dialog accept|dismiss [--text T]    answer the alert/confirm/prompt that blocks the tab
  wait JS|@file.js [--stable N] [--every MS] [--timeout S]
                                      poll until JS is truthy N times in a row, across navigations
  send METHOD [JSON|@file] [--root]   raw DevTools command on the tab (--root: on the browser)
  fetch URL [-X M] [-H 'K: V']... [-d DATA|@file] [--token KEY] [--from PAGE_URL] [-o FILE] [--headers] [--timeout S]
                                      HTTP from inside the page: cookies, CORS and captured tokens;
                                      with --token KEY and no session running: from Node with the kept token
  token [--url PAGE] --match RE [--header authorization]... [--save KEY] [--reuse] [--keep] [--timeout S] [--print]
                                      capture auth headers the web app sends; --keep also stores them in
                                      ~/.edge-pilot/tokens.json (mode 600) for use after stop, until 2 min before expiry
  tokens [--print] [--kept] [--forget KEY]
                                      saved tokens of the session, or the kept ones; --forget deletes a kept token
  net [--url U] [--match RE] [--seconds N] [--bodies DIR] [--all-tabs]
                                      record requests (tab + its workers) to discover APIs;
                                      with --bodies also the full request bodies (NNN-*.request.txt)
  shot FILE [--url U] [--full] [--selector CSS] [--width W --height H] | pdf FILE [--url U]
                                      --selector waits until the element stops moving, retakes if it moved
  cookies [--domain D] [--format json|netscape|header --url U]
  download --url U | --click CSS [--dir D] [--timeout S]
  ab [agent-browser args]             agent-browser (snapshot, click @e3, fill...) on this session
`);

cmds.doctor = async () => {
  const res = { edgectl: VERSION, node: process.version, platform: process.platform, home: pilotHome(), browsers: {} };
  for (const n of ['edge', 'chrome']) {
    const b = browserInfo(n);
    res.browsers[n] = { exe: b.exe, version: b.exe ? browserVersion(b.exe) : null, userData: b.data, profiles: b.exe ? listProfiles(b.data) : [] };
  }
  const ab = agentBrowser(['--version'], process.env, false);
  res.agentBrowser = ab.status === 0 ? ab.stdout.trim() : 'not installed (npm i -g agent-browser)';
  res.sessions = [];
  for (const s of listSessions()) res.sessions.push({ name: s.name, mode: s.mode, profile: s.profile, cdp: s.cdp, alive: await alive(s) });
  res.persistent = listPersistent().map((p) => p.name);
  res.bridges = (await listBridges()).map((b) => ({ browser: b.browser, account: b.email, product: b.product, ext: b.extVersion, host: b.hostVersion }));
  res.aliases = loadAliases();
  if (process.platform === 'linux') {
    const bus = linuxSessionBus();
    let userns = null;
    try { userns = fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'; } catch { /* no AppArmor */ }
    res.linux = {
      sessionBus: bus && !bus.found ? `missing: ${bus.path} (cloned cookies stay encrypted without the desktop keyring; log in to the desktop once)` : process.env.DBUS_SESSION_BUS_ADDRESS || null,
      desktop: bus?.desktop || null,
      apparmorRestrictsUserns: userns,
      ...(userns ? { note: 'a Chromium without its own AppArmor profile (agent-browser or Playwright downloads) cannot start its sandbox here: run agent-browser with --args "--no-sandbox"; edgectl ab is not affected, it drives the edgectl browser' } : {}),
    };
  }
  out(res);
};

// Short names for profiles: edgectl alias work "Profile 2", then --profile work. Keeps emails out of commands.
cmds.alias = async (pos, opt) => {
  const all = loadAliases();
  if (opt.remove) {
    const k = String(opt.remove).toLowerCase(); const had = k in all;
    delete all[k]; writeAtomic(aliasesFile(), JSON.stringify(all, null, 2));
    return out({ removed: k, existed: had });
  }
  if (!pos[0]) return out(all);
  if (!pos[1]) throw new PilotError('USAGE', 'usage: edgectl alias [NAME PROFILE] [--remove NAME] [--browser edge|chrome]');
  const b = browserInfo(opt.browser || 'edge');
  const p = resolveProfile(b.data, pos[1]);
  if (!p) throw new PilotError('NO_PROFILE', `no profile in ${b.data}`);
  all[pos[0].toLowerCase()] = p.dir;
  writeAtomic(aliasesFile(), JSON.stringify(all, null, 2));
  out({ alias: pos[0].toLowerCase(), profile: p.dir, file: aliasesFile() });
};

cmds.profiles = async (pos, opt) => {
  const b = browserInfo(opt.browser || 'edge');
  out({ browser: b.name, userData: b.data, profiles: listProfiles(b.data), persistent: listPersistent() });
};

cmds.start = async (pos, opt) => {
  for (const a of opt.allow || []) {
    try { new RegExp(a); } catch (e) { throw new PilotError('USAGE', `--allow ${a}: ${e.message}`); }
  }
  const s = await start(pos[0] || opt.session || 'default', {
    profile: opt.profile, mode: opt.mode, persist: opt.persist, headed: opt.headed, url: opt.url,
    include: (opt.include || []).flatMap((x) => x.split(',')), full: opt.full, browser: opt.browser,
    port: opt.port, args: opt.arg, readonly: opt.readonly, windowSize: opt['window-size'], ua: opt.ua,
    allTabs: opt['all-tabs'], allow: opt.allow,
  });
  // Real mode: the browser enforces read-only itself (extension rules), no guard process needed.
  if (opt.readonly && !s.reused && s.mode !== 'real') {
    fs.rmSync(guardLog(s.name), { force: true });
    const g = spawn(process.execPath, [SELF, '_guard', s.name, ...(opt.allow || []).flatMap((a) => ['--allow', a])],
      { detached: true, stdio: 'ignore', windowsHide: true });
    g.unref();
    s.guardPid = g.pid;
    let armed = false;
    for (let i = 0; i < 60 && !armed; i++) {
      await sleep(250);
      armed = fs.existsSync(guardLog(s.name)) && fs.readFileSync(guardLog(s.name), 'utf8').includes('"armed"');
    }
    if (!armed) {
      await stop(s);
      throw new PilotError('GUARD_FAILED', `the read-only guard did not start within 15 s; session ${s.name} was stopped`);
    }
    writeSession(s);
  }
  out(s);
};

cmds._guard = async (pos, opt) => {
  const s = readSession(pos[0]);
  await runGuard({ cdpUrl: s.cdp, allow: opt.allow || [], logFile: guardLog(s.name) });
  await new Promise(() => {}); // stay attached until the browser closes
};

cmds.login = async (pos, opt) => {
  const name = pos[0];
  if (!name) throw new PilotError('USAGE', 'usage: edgectl login NAME [--for PROFILE] [--url URL]');
  const browser = opt.browser || 'edge';
  if (opt.for) linkPersistent(name, browser, resolveProfile(browserInfo(browser).data, opt.for));
  const s = await start(name, { persist: name, headed: true, url: opt.url, browser });
  const later = opt.for ? `edgectl start <session> --profile "${opt.for}"` : `edgectl start <session> --persist ${slug(name)}`;
  out({ ...s, next: `log in inside the window (tick "stay signed in"), then run: edgectl stop ${s.name}. Later: ${later}` });
};

cmds.import = async (pos, opt) => {
  if (!pos[0] || !opt.profile) throw new PilotError('USAGE', 'usage: edgectl import NAME --profile <dir|email|name> [--full]');
  out(importProfile(pos[0], { profile: opt.profile, full: opt.full, browser: opt.browser, include: opt.include }));
};

cmds.persist = async () => out(listPersistent());

cmds.bridge = async (pos, opt) => {
  const sub = pos[0] || 'status';
  const browsers = opt.browser ? [opt.browser] : ['edge', 'chrome'];
  if (sub === 'install') {
    const r = installBridge({ browsers });
    const b = browserInfo(opt.browser || 'edge');
    const page = b.name === 'chrome' ? 'chrome://extensions' : 'edge://extensions';
    if (opt.open && b.exe) {
      const child = spawn(b.exe, [page], { detached: true, stdio: 'ignore' }); child.on('error', () => {}); child.unref();
    }
    out({ ...r, next: [
      `in each ${b.name} profile to drive: open ${page}, turn on Developer mode, click "Load unpacked", pick ${r.extensionDir}`,
      'the extension then connects whenever that profile is open: edgectl bridge status',
      'use it with: edgectl start <name> --mode real [--profile <account>]',
    ] });
  } else if (sub === 'status') {
    const connected = (await listBridges()).map(({ token, ...b }) => b); // the control token stays in ~/.edge-pilot/bridges
    const stale = connected.filter((b) => b.extVersion !== VERSION || b.hostVersion !== VERSION);
    out({ extensionDir: extensionDir(), extensionId: EXTENSION_ID, connected,
      ...(stale.length ? { next: `extension or host older than edgectl ${VERSION}: edgectl bridge install, then edgectl bridge reload` } : {}) });
  } else if (sub === 'reload') {
    out(await reloadBridges());
  } else if (sub === 'uninstall') {
    out(uninstallBridge({ browsers }));
  } else throw new PilotError('USAGE', 'usage: edgectl bridge install|status|reload|uninstall [--browser edge|chrome]');
};

cmds.ls = async () => {
  const res = [];
  for (const s of listSessions()) {
    res.push({ name: s.name, alive: await alive(s), mode: s.mode, profile: s.profile?.account || s.profile?.dir, cdp: s.cdp, headed: s.headed, readonly: s.readonly, ...(s.scope ? { scope: s.scope } : {}) });
  }
  out(res);
};

cmds.stop = async (pos, opt) => {
  const targets = opt.all ? listSessions() : [await pickSession(pos[0] || opt.session).catch(() => readSession(pos[0] || opt.session))];
  const res = [];
  for (const s of targets.filter(Boolean)) {
    abClose(abSession(s));
    res.push(await stop(s));
  }
  if (!res.length) throw new PilotError('NO_SESSION', 'nothing to stop');
  out(res);
};

cmds.gc = async () => {
  const r = await gc();
  r.agentBrowserFiles = abSweep();
  out(r);
};

cmds.cdp = async (pos, opt) => {
  const s = await pickSession(pos[0] || opt.session);
  const c = await CDP.connect(s.cdp); const ws = c.version.webSocketDebuggerUrl; c.close();
  out({ name: s.name, cdp: s.cdp, port: s.port, ws, playwright: `chromium.connect_over_cdp("${s.mode === 'real' ? ws : s.cdp}")`, agentBrowser: `agent-browser --cdp ${s.mode === 'real' ? ws : s.port} ...` });
};

cmds.tabs = (pos, opt) => withSession(opt, async (s, c) => {
  const pages = await orderedPages(c, s);
  out(pages.map((p, i) => ({ i, id: p.targetId.slice(0, 8), current: p.targetId === s.tab, title: p.title, url: p.url })));
});

cmds.open = (pos, opt) => withSession(opt, async (s, c) => {
  if (!pos[0]) throw new PilotError('USAGE', 'usage: edgectl open URL [--new] [--wait load|domcontentloaded|none|MS]');
  const p = await getPage(c, s, opt);
  try {
    await p.goto(pos[0], { wait: opt.wait || 'load' });
  } catch (e) {
    const host = URL.canParse(pos[0]) ? new URL(pos[0]).hostname : '';
    if (!host || !/net::ERR_|timeout/i.test(e.message)) throw e; // data:, about: and file: pages have no host to probe
    const why = await reachable(host);
    if (why) throw new PilotError('NETWORK', `${e.message}; ${host} is not reachable from this machine either (${why}): check the network, VPN or proxy`);
    await p.goto(pos[0], { wait: opt.wait || 'load' }); // the host answers: one more try of the page load
  }
  out({ tab: p.targetId.slice(0, 8), url: await p.url(), title: await p.evaluate('document.title') });
});

// Poll a JS expression until it is truthy (--stable N times in a row), across navigations and sign-in redirects.
cmds.wait = (pos, opt) => withSession(opt, async (s, c) => {
  if (!pos[0]) throw new PilotError('USAGE', 'usage: edgectl wait JS|@file.js [--stable N] [--every MS] [--timeout S] [--tab T]');
  const expr = readArg(pos[0]);
  const stable = Number(opt.stable) || 1; const every = Number(opt.every) || 500;
  const t0 = Date.now(); const end = t0 + (Number(opt.timeout) || 60) * 1000;
  const p = await getPage(c, s, opt);
  let calm = 0; let last; let lastErr = null;
  while (Date.now() < end) {
    try { last = await p.evaluate(expr, { timeoutMs: 15000 }); lastErr = null; calm = last ? calm + 1 : 0; }
    catch (e) { if (e.code === 'DIALOG') throw e; lastErr = e.message; calm = 0; } // the document is being replaced, or the element is not there yet
    if (calm >= stable) { out({ ready: true, value: last, url: await p.url().catch(() => null), ms: Date.now() - t0 }); return; }
    await sleep(every);
  }
  const url = await p.url().catch(() => null);
  if (url && LOGIN_RE.test(url)) throw new PilotError('LOGIN_NEEDED', `the page is on a sign-in page (${url}); the profile has to log in again`);
  throw new PilotError('WAIT_TIMEOUT', `not ready after ${opt.timeout || 60} s; last value ${JSON.stringify(last)}${lastErr ? `, last error ${lastErr}` : ''}; page ${url}`);
});

// Answer the alert, confirm, prompt or beforeunload dialog that blocks the tab. DevTools can only answer a dialog
// that opened while a client had the Page domain enabled; one that opened between edgectl commands blocks the tab
// for good, so dismiss then replaces the tab with a new one on the same URL.
cmds.dialog = (pos, opt) => withSession(opt, async (s, c) => {
  if (!['accept', 'dismiss'].includes(pos[0])) throw new PilotError('USAGE', 'usage: edgectl dialog accept|dismiss [--text T] [--tab T]');
  const p = await getPage(c, s, opt);
  const params = { accept: pos[0] === 'accept', ...(opt.text !== undefined ? { promptText: String(opt.text) } : {}) };
  if (await p.send('Page.handleJavaScriptDialog', params).then(() => true, () => false)) return out({ dialog: pos[0] });
  const blocked = await withTimeout(p.send('Runtime.evaluate', { expression: '1' }), 1500, 'probe').then(() => false, () => true);
  if (!blocked) throw new PilotError('NO_DIALOG', 'no dialog is open on this tab');
  if (pos[0] === 'accept') throw new PilotError('DIALOG', 'this dialog opened between edgectl commands, so DevTools cannot answer it; edgectl dialog dismiss replaces the tab');
  const url = (await c.pages()).find((x) => x.targetId === p.targetId)?.url || 'about:blank';
  await c.send('Target.closeTarget', { targetId: p.targetId });
  const { targetId } = await c.send('Target.createTarget', { url });
  s.tab = targetId; writeSession(s);
  out({ dialog: 'dismiss', replacedTab: true, tab: targetId.slice(0, 8), url });
});

// A raw DevTools command on the tab, or on the browser with --root. Overrides tied to the DevTools session
// (Emulation.*, Network.emulateNetworkConditions) end when this command exits; use a script on `edgectl cdp` for those.
cmds.send = (pos, opt) => withSession(opt, async (s, c) => {
  if (!pos[0]) throw new PilotError('USAGE', 'usage: edgectl send METHOD [JSON|@file.json] [--root] [--tab T]');
  const params = pos[1] ? JSON.parse(readArg(pos[1])) : {};
  out((opt.root ? await c.send(pos[0], params) : await (await getPage(c, s, opt)).send(pos[0], params)) ?? {});
});

cmds['close-tab'] = (pos, opt) => withSession(opt, async (s, c) => {
  const p = await getPage(c, s, opt);
  await c.send('Target.closeTarget', { targetId: p.targetId });
  out({ closed: p.targetId.slice(0, 8) });
});

cmds.eval = (pos, opt) => withSession(opt, async (s, c) => {
  const p = await getPage(c, s, opt);
  if (opt.url) await p.goto(opt.url, { wait: opt.wait || 'load' });
  const t = await evalTarget(c, p, opt.frame);
  const v = await t.page.evaluate(readArg(pos[0]), { timeoutMs: (Number(opt.timeout) || 120) * 1000, contextId: t.contextId, dialog: opt.dialog });
  out(v === undefined ? 'undefined' : v);
});

const FETCH_JS = `async (url, init, binary, timeoutMs) => {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const headers = {}; r.headers.forEach((v, k) => { headers[k] = v; });
    if (!binary) return { status: r.status, headers, body: await r.text() };
    const b = new Uint8Array(await r.arrayBuffer()); let s = '';
    for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768));
    return { status: r.status, headers, b64: btoa(s) };
  } catch (e) { return { status: 0, error: String(e) }; }
}`;

async function pageForOrigin(c, s, opt, url) {
  if (opt.tab !== undefined) return getPage(c, s, opt);
  const want = new URL(opt.from || url).origin;
  const alias = (s.originAlias ||= {})[want]; // where a redirect took us last time (outlook.office.com -> outlook.cloud.microsoft)
  const pages = await c.pages();
  const hit = pages.find((p) => p.url.startsWith(`${want}/`)) || (alias && pages.find((p) => p.url.startsWith(`${alias}/`)));
  if (hit) return c.attach(hit.targetId);
  const p = await c.newPage();
  await p.goto(opt.from || `${want}/`, { wait: 'domcontentloaded' });
  const landed = new URL(await p.url()).origin;
  if (landed !== want) { s.originAlias[want] = landed; writeSession(s); }
  return p;
}

async function fetchInSession(pos, opt, s, c) {
  const url = pos[0];
  if (!url) throw new PilotError('USAGE', 'usage: edgectl fetch URL [-X METHOD] [-H "K: V"] [-d DATA] [--token KEY] [-o FILE]');
  const headers = { ...headerList(opt.H) };
  let t = null;
  if (opt.token) {
    const kept = loadKept()[opt.token];
    t = loadTokens(s.name)[opt.token] || (kept && tokenValid(kept) ? kept : null);
    if (!t) throw new PilotError('NO_TOKEN', `no token "${opt.token}" in session ${s.name}; capture it with: edgectl token --match ... --save ${opt.token}`);
    Object.assign(headers, t.headers);
  }
  const init = { method: opt.method || (opt.data ? 'POST' : 'GET'), headers, credentials: 'include' };
  const fetchMs = (Number(opt.timeout) || 60) * 1000;
  if (opt.data !== undefined) init.body = readArg(opt.data);
  const p = await pageForOrigin(c, s, opt, url);
  const at = await p.url().catch(() => '');
  if (LOGIN_RE.test(at)) throw new PilotError('LOGIN_NEEDED', `the tab for ${new URL(url).origin} is on a sign-in page (${at}); the profile has to log in again`);
  let r = opt.via === 'node' ? { status: 0, error: 'skipped' } : await p.call(FETCH_JS, url, init, !!opt.out, fetchMs);
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(init.method.toUpperCase());
  if (r.status === 0 && s.readonly && unsafe) throw new PilotError('READONLY', `${init.method} ${url} failed inside a read-only session (the guard blocks it; add --allow at start to permit)`);
  if (r.status === 0 && unsafe && opt.via !== 'node') {
    // never resend a request that may have reached the server
    throw new PilotError('FETCH_FAILED', `${init.method} ${url} failed in the page (${r.error}); not retried because it is not idempotent. Use --via node to send it from Node instead`);
  }
  if (r.status === 0 && opt.via !== 'page') {
    // Blocked by CORS or the network inside the page: first try the origin the app redirected to,
    // then send the request from Node with the session cookies and headers (no CORS outside a page).
    const pageOrigin = new URL(await p.url()).origin;
    const u = new URL(url);
    if (opt.via !== 'node' && pageOrigin !== u.origin && /^https?:/.test(pageOrigin)) {
      const alt = pageOrigin + u.pathname + u.search;
      const r2 = await p.call(FETCH_JS, alt, init, !!opt.out, fetchMs);
      if (r2.status !== 0) { info(`note: sent to ${pageOrigin} (the page's origin) instead of ${u.origin}`); r = r2; }
    }
    if (r.status === 0) {
      const { cookies } = await p.send('Network.getCookies', { urls: [url] });
      const h = { ...init.headers };
      if (cookies.length && !Object.keys(h).some((k) => k.toLowerCase() === 'cookie')) h.cookie = cookies.map((k) => `${k.name}=${k.value}`).join('; ');
      h['user-agent'] ||= (await p.evaluate('navigator.userAgent'));
      try {
        const resp = await fetch(url, { method: init.method, headers: h, body: init.body, redirect: 'follow', signal: AbortSignal.timeout(fetchMs) });
        const headers = Object.fromEntries(resp.headers.entries());
        r = opt.out ? { status: resp.status, headers, b64: Buffer.from(await resp.arrayBuffer()).toString('base64') }
          : { status: resp.status, headers, body: await resp.text() };
        if (opt.via !== 'node') info('note: page fetch failed (CORS or network); sent from Node with the session cookies');
      } catch (e) {
        throw new PilotError('FETCH_FAILED', `fetch ${url}: in page and from Node both failed: ${e.message}`);
      }
    }
  }
  if (r.status === 0) throw new PilotError('FETCH_FAILED', `fetch ${url}: ${r.error}`);
  // An expired token: the server refused it without acting, so capture it again the way it was captured and resend once.
  if (r.status === 401 && t?.recipe?.url && !opt.retried) {
    info(`note: HTTP 401 with token "${opt.token}": capturing it again from ${t.recipe.url}`);
    const { jwt, ...entry } = await captureToken(c, s, {}, { ...t.recipe, timeout: 45 });
    saveTokens(s.name, opt.token, entry);
    if (loadKept()[opt.token]) keepToken(opt.token, entry);
    return fetchInSession(pos, { ...opt, retried: true }, s, c);
  }
  emitResponse(r, opt);
}

// A kept token, sent from Node without any browser: for detectors and loops that must not start Edge.
async function fetchKept(pos, opt) {
  const url = pos[0];
  if (!url) throw new PilotError('USAGE', 'usage: edgectl fetch URL --token KEY [-X METHOD] [-H "K: V"] [-d DATA] [-o FILE]');
  const t = loadKept()[opt.token];
  if (!t) throw new PilotError('NO_TOKEN', `no running session and no kept token "${opt.token}"; capture one with: edgectl token --match ... --save ${opt.token} --keep`);
  if (!tokenValid(t)) throw new PilotError('TOKEN_EXPIRED', `kept token "${opt.token}" expired at ${t.exp}; start a session and capture it again`);
  const method = opt.method || (opt.data !== undefined ? 'POST' : 'GET');
  try {
    const resp = await fetch(url, { method, headers: { ...t.headers, ...headerList(opt.H) }, body: opt.data !== undefined ? readArg(opt.data) : undefined,
      redirect: 'follow', signal: AbortSignal.timeout((Number(opt.timeout) || 60) * 1000) });
    const headers = Object.fromEntries(resp.headers.entries());
    const r = opt.out ? { status: resp.status, headers, b64: Buffer.from(await resp.arrayBuffer()).toString('base64') }
      : { status: resp.status, headers, body: await resp.text() };
    info(`note: sent from Node with kept token "${opt.token}" (no browser session)`);
    emitResponse(r, opt);
  } catch (e) {
    throw new PilotError('FETCH_FAILED', `fetch ${url}: ${e.message}`);
  }
}

cmds.fetch = async (pos, opt) => {
  if (opt.token && !opt.session) {
    const live = await pickSession().catch((e) => { if (e.code === 'NO_SESSION') return null; throw e; });
    if (!live) return fetchKept(pos, opt);
  }
  return withSession(opt, (s, c) => fetchInSession(pos, opt, s, c));
};

function emitResponse(r, opt) {
  if (r.status === 401 || r.status === 403) {
    info(`note: HTTP ${r.status}: ${opt.token ? `token "${opt.token}"` : 'the login'} expired or lacks access; capture the token again (edgectl token ... --save KEY) or start a new session`);
  }
  if (opt.out) {
    const buf = Buffer.from(r.b64, 'base64');
    fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
    fs.writeFileSync(opt.out, buf);
    out({ status: r.status, contentType: r.headers['content-type'], bytes: buf.length, out: path.resolve(opt.out), ...(opt.headers ? { headers: r.headers } : {}) });
  } else {
    if (opt.headers) info(JSON.stringify({ status: r.status, headers: r.headers }));
    else info(`HTTP ${r.status}`);
    process.stdout.write(r.body + (r.body.endsWith('\n') ? '' : '\n'));
  }
  if (r.status >= 400) process.exitCode = 1;
}

// Network events of a tab and of every worker and iframe it starts; with allTabs, of every target of the browser
// (service and shared workers included). Web apps like Teams call their APIs from workers, not from the page.
async function watchNetwork(c, page, { allTabs = false, enableParams = {} } = {}) {
  const sessions = new Set([page.sessionId]);
  const enable = (sid) => c.send('Network.enable', enableParams, sid).catch(() => {});
  // New workers wait until Network is on in them, so their first requests are seen too.
  const autoAttach = (sid) => c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid).catch(() => {});
  const resume = (sid) => c.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
  const offAttach = c.on((m, e, sid) => {
    if (m === 'Target.attachedToTarget' && (sessions.has(sid) || (allTabs && !sid)) && !sessions.has(e.sessionId)) {
      sessions.add(e.sessionId);
      Promise.all([enable(e.sessionId), autoAttach(e.sessionId)]).then(() => resume(e.sessionId));
    } else if (m === 'Target.attachedToTarget' && e.waitingForDebugger && !sessions.has(e.sessionId)) {
      resume(e.sessionId); // a target this watcher does not follow must not stay paused
    }
  });
  await enable(page.sessionId); await autoAttach(page.sessionId);
  if (allTabs) await autoAttach(undefined);
  return { on: (fn) => { const off = c.on((m, e, sid) => { if (sessions.has(sid)) fn(m, e, sid); }); return () => { off(); offAttach(); }; } };
}

// Waits for a request matching `match` that carries the wanted headers, optionally after opening `url`.
// The entry keeps how it was captured, so `fetch --token` can capture it again after an HTTP 401.
async function captureToken(c, s, opt, { url, match, header, keepHeader = [], timeout }) {
  const want = (header ? [].concat(header) : ['authorization']).map((h) => h.toLowerCase());
  const keepExtra = keepHeader.map((h) => h.toLowerCase());
  const re = new RegExp(match);
  const p = await getPage(c, s, opt);
  const net = await watchNetwork(c, p, { allTabs: true });
  const found = await new Promise((resolve) => {
    const timer = setTimeout(() => { off(); resolve(null); }, (Number(timeout) || 90) * 1000);
    const off = net.on((m, e) => {
      if (m !== 'Network.requestWillBeSent' && m !== 'Network.requestWillBeSentExtraInfo') return;
      const reqUrl = e.request?.url || e.headers?.[':path'] || '';
      const hdrs = e.request?.headers || e.headers || {};
      const lower = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
      if (m === 'Network.requestWillBeSent' && !re.test(reqUrl)) return;
      if (m === 'Network.requestWillBeSentExtraInfo' && !(lower[':path'] && re.test(lower[':authority'] + lower[':path'])) && !re.test(reqUrl)) return;
      if (!want.every((h) => lower[h])) return;
      const picked = {};
      for (const h of [...want, ...keepExtra]) if (lower[h]) picked[h] = lower[h];
      clearTimeout(timer); off();
      resolve({ url: reqUrl || `https://${lower[':authority']}${lower[':path']}`, headers: picked });
    });
    if (url) p.goto(url, { wait: 'none' }).catch(() => {});
  });
  const where = await p.url().catch(() => '?');
  if (!found) {
    const login = LOGIN_RE.test(where);
    throw new PilotError(login ? 'LOGIN_NEEDED' : 'TOKEN_NOT_FOUND',
      login ? `the page is on a login screen (${where}); refresh the login: edgectl login <persistent-name> --url ${url || where}, or log in with the real browser and start a new clone`
        : `no request matching /${match}/ with header(s) ${want.join(', ')} within the timeout; last page ${where}. Try: edgectl net --url ${url || where} --seconds 20`);
  }
  const auth = found.headers.authorization || Object.values(found.headers)[0];
  const jwt = jwtInfo(auth);
  return { url: found.url, headers: found.headers, capturedAt: new Date().toISOString(), exp: jwt?.exp, jwt,
    recipe: { url: url || (/^https?:/.test(where) ? where : null), match, header: want, keepHeader: keepExtra } };
}

cmds.token = (pos, opt) => withSession(opt, async (s, c) => {
  if (!opt.match) throw new PilotError('USAGE', 'usage: edgectl token [--url PAGE] --match URL_REGEX [--header authorization]... [--save KEY]');
  new RegExp(opt.match); // a bad pattern fails before the page opens
  const store = loadTokens(s.name);
  const key = opt.save || null;
  const kept = key ? loadKept()[key] : null;
  const prior = opt.reuse && key ? [store[key], kept].find((t) => t && tokenValid(t)) : null;
  if (prior) {
    if (!store[key]) saveTokens(s.name, key, prior);
    out({ key, reused: true, url: prior.url, exp: prior.exp, headers: Object.fromEntries(Object.entries(prior.headers).map(([k, v]) => [k, opt.print ? v : mask(v)])) });
    return;
  }
  const { jwt, ...entry } = await captureToken(c, s, opt, { url: opt.url, match: opt.match, header: opt.header, keepHeader: opt['keep-header'], timeout: opt.timeout });
  const k = key || new URL(entry.url).host;
  saveTokens(s.name, k, entry);
  if (opt.keep) keepToken(k, entry);
  out({ key: k, url: entry.url, jwt, headers: Object.fromEntries(Object.entries(entry.headers).map(([h, v]) => [h, opt.print ? v : mask(v)])), file: tokensFile(s.name), ...(opt.keep ? { kept: KEPT() } : {}) });
});

cmds.tokens = async (pos, opt) => {
  if (opt.forget) {
    const all = loadKept(); const had = opt.forget in all;
    delete all[opt.forget]; writeAtomic(KEPT(), JSON.stringify(all, null, 2));
    return out({ forgot: opt.forget, existed: had });
  }
  const show = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, { ...v, valid: tokenValid(v), headers: Object.fromEntries(Object.entries(v.headers).map(([h, x]) => [h, opt.print ? x : mask(x)])) }]));
  if (opt.kept) return out(show(loadKept()));
  const s = await pickSession(opt.session);
  out(show(loadTokens(s.name)));
};

cmds.net = (pos, opt) => withSession(opt, async (s, c) => {
  const p = await getPage(c, s, opt);
  const re = opt.match ? new RegExp(opt.match) : null;
  const reqs = new Map(); let n = 0;
  if (opt.bodies) fs.mkdirSync(opt.bodies, { recursive: true });
  const net = await watchNetwork(c, p, { allTabs: !!opt['all-tabs'], enableParams: { maxPostDataSize: 65536 } });
  const pendingBodies = [];
  net.on((m, e, sid) => {
    if (m === 'Network.requestWillBeSent') {
      if (re && !re.test(e.request.url)) return;
      const r = { n: ++n, method: e.request.method, url: e.request.url, type: e.type, postData: redact(e.request.postData?.slice(0, 2000)) };
      reqs.set(e.requestId, r);
      if (opt.bodies && e.request.hasPostData) { // the whole request body, to replay a request (secrets included: mode 600)
        r.postFile = path.join(opt.bodies, `${String(r.n).padStart(3, '0')}-${slug(new URL(r.url).host + new URL(r.url).pathname).slice(0, 80)}.request.txt`);
        pendingBodies.push((e.request.postData !== undefined ? Promise.resolve(e.request) : c.send('Network.getRequestPostData', { requestId: e.requestId }, sid))
          .then((d) => fs.writeFileSync(r.postFile, d.postData, { mode: 0o600 })).catch(() => { delete r.postFile; }));
      }
    } else if (m === 'Network.responseReceived') {
      const r = reqs.get(e.requestId); if (!r) return;
      Object.assign(r, { status: e.response.status, mime: e.response.mimeType });
    } else if (m === 'Network.loadingFinished') {
      const r = reqs.get(e.requestId); if (!r) return;
      reqs.delete(e.requestId);
      if (opt.bodies && /json|text|xml|javascript/.test(r.mime || '') && (opt['bodies-all'] || ['XHR', 'Fetch'].includes(r.type))) {
        const file = path.join(opt.bodies, `${String(r.n).padStart(3, '0')}-${slug(new URL(r.url).host + new URL(r.url).pathname).slice(0, 80)}.txt`);
        pendingBodies.push(c.send('Network.getResponseBody', { requestId: e.requestId }, sid)
          .then((b) => { fs.writeFileSync(file, b.base64Encoded ? Buffer.from(b.body, 'base64') : b.body, { mode: 0o600 }); r.body = file; })
          .catch(() => {}).then(() => out(JSON.stringify(r))));
      } else out(JSON.stringify(r));
    } else if (m === 'Network.loadingFailed') {
      const r = reqs.get(e.requestId); if (!r) return;
      reqs.delete(e.requestId); out(JSON.stringify({ ...r, failed: e.errorText }));
    }
  });
  if (opt.url) p.goto(opt.url, { wait: 'none' }).catch(() => {});
  await sleep((Number(opt.seconds) || 15) * 1000);
  await Promise.all(pendingBodies);
  for (const r of reqs.values()) out(JSON.stringify({ ...r, pending: true }));
});

cmds.shot = (pos, opt) => withSession(opt, async (s, c) => {
  const file = pos[0] || 'shot.png';
  const p = await getPage(c, s, opt);
  if (opt.width) await p.send('Emulation.setDeviceMetricsOverride', { width: Number(opt.width), height: Number(opt.height) || 900, deviceScaleFactor: 1, mobile: false });
  if (opt.url) await p.goto(opt.url, { wait: opt.wait || 'load' });
  const params = { format: file.endsWith('.jpg') || file.endsWith('.jpeg') ? 'jpeg' : 'png' };
  let data; let moved = 0;
  if (opt.selector) {
    // The element is measured until two readings agree (late images and fonts shift it), captured, and measured
    // again; when it moved during the capture the shot is retaken (3 tries). The page scroll is restored afterwards.
    const MEASURE = `(sel, scroll) => { const e = document.querySelector(sel); if (!e) return null;
      if (scroll) { window.__epScroll ??= [scrollX, scrollY]; e.scrollIntoView({ block: 'center' }); }
      const r = e.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; }`;
    const same = (a, b) => a && b && ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) < 1);
    let box = await p.call(MEASURE, opt.selector, true);
    if (!box) throw new PilotError('NO_ELEMENT', `no element matches ${opt.selector}`);
    for (let i = 0; i < 10; i++) { await sleep(150); const b = await p.call(MEASURE, opt.selector, false); if (same(box, b)) break; box = b; }
    for (let i = 0; i < 3; i++) {
      if (!box?.width || !box?.height) throw new PilotError('NO_ELEMENT', `${opt.selector} has no visible size`);
      ({ data } = await p.send('Page.captureScreenshot', { ...params, clip: { ...box, scale: 1 }, captureBeyondViewport: true }));
      const after = await p.call(MEASURE, opt.selector, false);
      if (same(box, after)) break;
      moved++; box = after;
    }
    await p.evaluate('if (window.__epScroll) { scrollTo(...window.__epScroll); delete window.__epScroll; }').catch(() => {});
  } else {
    if (opt.full) {
      const m = await p.send('Page.getLayoutMetrics');
      const sz = m.cssContentSize || m.contentSize;
      Object.assign(params, { clip: { x: 0, y: 0, width: sz.width, height: sz.height, scale: 1 }, captureBeyondViewport: true });
    }
    ({ data } = await p.send('Page.captureScreenshot', params));
  }
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  out({ out: path.resolve(file), url: await p.url(), ...(moved ? { retakes: moved } : {}) });
});

cmds.pdf = (pos, opt) => withSession(opt, async (s, c) => {
  const file = pos[0] || 'page.pdf';
  const p = await getPage(c, s, opt);
  if (opt.url) await p.goto(opt.url, { wait: opt.wait || 'load' });
  const { data } = await p.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  out({ out: path.resolve(file), url: await p.url() });
});

cmds.cookies = (pos, opt) => withSession(opt, async (s, c) => {
  let cookies;
  if (opt.url) {
    const p = await getPage(c, s, opt);
    cookies = (await p.send('Network.getCookies', { urls: [opt.url] })).cookies;
  } else {
    cookies = (await c.send('Storage.getCookies')).cookies;
  }
  if (opt.domain) {
    const d = opt.domain.replace(/^\./, '');
    cookies = cookies.filter((k) => { const cd = k.domain.replace(/^\./, ''); return cd === d || cd.endsWith(`.${d}`); });
  }
  const fmt = opt.format || 'json';
  if (fmt === 'header') out(cookies.map((k) => `${k.name}=${k.value}`).join('; '));
  else if (fmt === 'netscape') {
    out(['# Netscape HTTP Cookie File', ...cookies.map((k) => [k.domain, k.domain.startsWith('.') ? 'TRUE' : 'FALSE', k.path,
      k.secure ? 'TRUE' : 'FALSE', Math.max(0, Math.round(k.expires || 0)), k.name, k.value].join('\t'))].join('\n'));
  } else out(cookies);
});

cmds.download = (pos, opt) => withSession(opt, async (s, c) => {
  const dir = path.resolve(opt.dir || '.');
  fs.mkdirSync(dir, { recursive: true });
  await c.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true });
  const begin = c.waitFor('Browser.downloadWillBegin', { timeoutMs: (Number(opt.timeout) || 120) * 1000 });
  const p = await getPage(c, s, opt);
  if (opt.url) p.goto(opt.url, { wait: 'none' }).catch(() => {});
  else if (opt.click) await p.call('(sel) => { const e = document.querySelector(sel); if (!e) throw new Error("no element " + sel); e.click(); }', opt.click);
  else throw new PilotError('USAGE', 'usage: edgectl download --url URL | --click CSS [--dir DIR]');
  const b = await begin;
  const done = await c.waitFor('Browser.downloadProgress', { pred: (e) => e.guid === b.guid && e.state !== 'inProgress', timeoutMs: (Number(opt.timeout) || 120) * 1000 });
  if (done.state !== 'completed') throw new PilotError('DOWNLOAD_FAILED', `download ${b.suggestedFilename} ${done.state}`);
  out({ out: path.join(dir, b.suggestedFilename), bytes: done.receivedBytes, url: b.url });
});

// On Windows npm installs agent-browser as a .cmd shim; run its JS entry with node instead (no shell, no quoting issues).
function agentBrowserCmd() {
  if (!IS_WIN) return ['agent-browser', []];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const js = path.join(dir, 'node_modules', 'agent-browser', 'bin', 'agent-browser.js');
    if (fs.existsSync(js)) return [process.execPath, [js]];
  }
  const js = path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser.js');
  return fs.existsSync(js) ? [process.execPath, [js]] : ['agent-browser.exe', []];
}

// agent-browser starts a background daemon on first use. The daemon inherits the handles of the call that started it,
// so output goes through temp files: a pipe (ours or the caller's) would then stay open and hang the caller.
function agentBrowser(args, env, print) {
  const [cmd, pre] = agentBrowserCmd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-pilot-ab-'));
  const o = fs.openSync(path.join(tmp, 'out'), 'w'); const e = fs.openSync(path.join(tmp, 'err'), 'w');
  const r = spawnSync(cmd, [...pre, ...args], { stdio: ['ignore', o, e], env, windowsHide: true });
  fs.closeSync(o); fs.closeSync(e);
  r.stdout = fs.readFileSync(path.join(tmp, 'out'), 'utf8'); r.stderr = fs.readFileSync(path.join(tmp, 'err'), 'utf8');
  fs.rmSync(tmp, { recursive: true, force: true });
  if (print) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); }
  return r;
}

// One agent-browser daemon per browser launch, so a restarted session never reuses a daemon bound to an old port.
export function abSession(s) { return `ep-${s.name}-${s.port}`; }

// agent-browser keeps <session>.pid/.port/.config/... in ~/.agent-browser on Windows. Starting it only to close a
// daemon that never ran costs about 0.5 s and leaves a .config file behind, so close only a daemon with a pid file.
// Elsewhere the daemon files may live in another folder, so the close always runs there.
const AB_DIR = path.join(os.homedir(), '.agent-browser');
function abFiles(prefix) {
  try { return fs.readdirSync(AB_DIR).filter((f) => f.startsWith(prefix)); } catch { return []; }
}
function abClose(name) {
  const files = abFiles(`${name}.`);
  if (!IS_WIN || files.includes(`${name}.pid`)) agentBrowser(['--session', name, 'close'], process.env, false);
  for (const f of abFiles(`${name}.`)) fs.rmSync(path.join(AB_DIR, f), { force: true });
}
// Files of edgectl's agent-browser sessions (ep-*) whose daemon is gone.
function abSweep() {
  const files = abFiles('ep-');
  const live = new Set(files.filter((f) => f.endsWith('.pid')).map((f) => f.slice(0, -4))
    .filter((n) => { try { process.kill(Number(fs.readFileSync(path.join(AB_DIR, `${n}.pid`), 'utf8')), 0); return true; } catch { return false; } }));
  const gone = files.filter((f) => !live.has(f.slice(0, f.lastIndexOf('.'))));
  for (const f of gone) fs.rmSync(path.join(AB_DIR, f), { force: true });
  return gone.length;
}

function abTabs(port, env) {
  const r = agentBrowser(['--cdp', String(port), '--json', 'tab', 'list'], env, false);
  try { return JSON.parse(r.stdout).data.tabs; } catch { return null; }
}

// Run agent-browser on the session. Before the command, agent-browser is switched to edgectl's current tab;
// after it, edgectl's current tab follows the tab agent-browser left active. Both lists share the CDP target order.
cmds.ab = async (pos, opt, raw) => {
  const s = await pickSession(opt.session);
  touch(s);
  const rest = raw.filter((a, i) => !(a === '-s' || a === '--session' || raw[i - 1] === '-s' || raw[i - 1] === '--session'));
  const env = { ...process.env, AGENT_BROWSER_SESSION: process.env.AGENT_BROWSER_SESSION || abSession(s) };
  const c = await CDP.connect(s.cdp);
  // real mode endpoints need their token, which only the WebSocket URL carries
  const cdpArg = s.mode === 'real' ? c.version.webSocketDebuggerUrl : String(s.port);
  try {
    let pages = await c.pages();
    const cur = pages.find((p) => p.targetId === s.tab);
    const tabs = cur ? abTabs(cdpArg, env) : null;
    if (tabs) {
      // CDP target order is not stable and agent-browser titles can lag, so tabs are matched by URL;
      // several tabs on the same URL are matched by rank.
      const same = (t, p) => t.url === p.url;
      const dupPages = pages.filter((p) => same(cur, p));
      const dupTabs = tabs.filter((t) => same(t, cur));
      const want = dupTabs[dupPages.findIndex((p) => p.targetId === cur.targetId)] || dupTabs[0];
      if (want && !want.active && !(dupTabs.length > 1 && dupTabs.some((t) => t.active))) {
        agentBrowser(['--cdp', cdpArg, 'tab', want.tabId], env, false);
      }
    }
    const r = agentBrowser(['--cdp', cdpArg, ...rest], env, true);
    if (r.error) throw new PilotError('NO_AGENT_BROWSER', 'agent-browser not found; install it with: npm i -g agent-browser');
    process.exitCode = r.status ?? 1;
    pages = await c.pages();
    const active = (abTabs(cdpArg, env) || []).find((t) => t.active);
    if (active) {
      const curNow = pages.find((p) => p.targetId === s.tab);
      const match = pages.filter((p) => p.url === active.url);
      if (!(curNow && curNow.url === active.url) && match.length >= 1) { s.tab = match[0].targetId; writeSession(s); }
    }
  } finally { c.close(); }
};

export async function main(argv) {
  // "-s NAME" may also come before the command: edgectl -s work fetch ...
  const lead = [];
  while ((argv[0] === '-s' || argv[0] === '--session') && argv.length > 1) { lead.push(argv[0], argv[1]); argv = argv.slice(2); }
  const [cmd = 'help', ...rest0] = argv;
  const rest = [...rest0, ...lead];
  // agent-browser flags are passed through untouched; only -s/--session is read here.
  const si = rest.findIndex((a) => a === '-s' || a === '--session');
  const { pos, opt } = cmd === 'ab' ? { pos: [], opt: { session: si >= 0 ? rest[si + 1] : undefined } } : parse(rest);
  const fn = cmds[cmd];
  if (!fn || opt.help) return cmds.help();
  try {
    // Idle clones are stopped by the next edgectl call (EDGE_PILOT_IDLE_MINUTES, default 60, 0 turns it off).
    const idle = Number(process.env.EDGE_PILOT_IDLE_MINUTES ?? 60);
    if (idle > 0 && !cmd.startsWith('_')) {
      for (const s of await stopIdle(idle, opt.session || (['stop', 'start'].includes(cmd) ? pos[0] : undefined))) {
        abClose(abSession(s));
        info(`stopped session "${s.name}": unused for ${idle} minutes`);
      }
    }
    await fn(pos, opt, rest);
  } catch (e) {
    process.stderr.write(JSON.stringify({ error: e.message, code: e.code || 'ERROR' }, null, 2) + '\n');
    process.exitCode = 1;
  }
  // Normally the process ends by itself here. A page listener still pending must not keep it alive:
  // the unref'd timer fires only if something else holds the event loop.
  if (cmd !== '_guard') setTimeout(() => process.exit(process.exitCode || 0), 1500).unref();
}
