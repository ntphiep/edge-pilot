// Native messaging host of the edge-pilot bridge extension. The browser starts it when the extension loads and
// keeps it running while the extension is connected. It serves Chrome DevTools Protocol endpoints on 127.0.0.1:
// - a control endpoint (recorded in ~/.edge-pilot/bridges/<profileId>.json) where edgectl opens and closes scopes;
// - one CDP endpoint per scope, which looks like a browser's DevTools port to edgectl, agent-browser or Playwright.
// A scope is either one browser window that belongs to an edgectl session, or every tab of the profile.
// Commands are executed by the extension through chrome.debugger; several clients can share a tab.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { acceptUpgrade, localRequestAllowed } from './wsserver.mjs';
import { pilotHome } from './platform.mjs';

const HOST_VERSION = '0.6.0';
const MAX_TO_EXT = 1024 * 1024 - 1024; // Chromium limit for one message from the host is 1 MB
const BRIDGES = path.join(pilotHome(), 'bridges');
const PAGE = '\u0000page'; // session key of a page-level WebSocket client (messages without sessionId)
// Every endpoint requires a secret: the control token is in the bridge record (mode 600), a scope token is part of
// the CDP URL edgectl stores in its session record. Other local programs cannot reach the profile without them.
const TOKEN = crypto.randomBytes(24).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let info = null; // hello from the extension
let recordFile = null;
let logFile = path.join(BRIDGES, `host-${process.pid}.log`);
const log = (...a) => { try { fs.mkdirSync(BRIDGES, { recursive: true }); fs.appendFileSync(logFile, `${new Date().toISOString()} ${a.join(' ')}\n`); } catch { /* ignore */ } };
process.on('uncaughtException', (e) => log('uncaught', e.stack || e));
process.on('unhandledRejection', (e) => log('unhandled', e?.stack || e));

// ---- native messaging: 32-bit little-endian length + UTF-8 JSON on stdin/stdout ----
let inBuf = Buffer.alloc(0);
const pending = new Map(); let nextId = 1;
process.stdin.on('data', (d) => {
  inBuf = Buffer.concat([inBuf, d]);
  while (inBuf.length >= 4) {
    const n = inBuf.readUInt32LE(0);
    if (inBuf.length < 4 + n) break;
    const text = inBuf.subarray(4, 4 + n).toString('utf8');
    inBuf = inBuf.subarray(4 + n);
    let msg; try { msg = JSON.parse(text); } catch { continue; }
    onExtension(msg);
  }
});
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);

function toExt(obj) {
  const b = Buffer.from(JSON.stringify(obj), 'utf8');
  if (b.length > MAX_TO_EXT) throw new Error(`message of ${b.length} bytes exceeds the 1 MB native messaging limit`);
  const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0);
  process.stdout.write(Buffer.concat([h, b]));
}

function ext(op, args = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try { toExt({ id, op, ...args }); } catch (e) { pending.delete(id); reject(e); }
  });
}

// ---- state ----
let targets = new Map(); // targetId -> { targetId, tabId, windowId, title, url }
const attached = new Set(); // targets the extension's debugger is attached to
const childSessions = new Map(); // CDP session of a worker or iframe -> targetId of its tab
const domainUse = new Map(); // targetId -> Map(domain key -> Set(client))
const autoAttachUse = new Map(); // targetId -> Map(client -> waitForDebuggerOnStart) for Target.setAutoAttach on a tab
const detachTimers = new Map();
const scopes = new Map(); // name -> scope
const downloads = new Map(); // scope name + download guid -> { url, name, scope }
let profileDir = null; // the browser profile folder, told by edgectl once it has matched this bridge

const newSid = () => crypto.randomBytes(16).toString('hex').toUpperCase();
const product = () => { const m = / (Edg|Chrome)\/([\d.]+)/.exec(info?.ua || ''); return m ? `${m[1]}/${m[2]}` : 'Chrome'; };
const browserName = () => (/ Edg\//.test(info?.ua || '') ? 'edge' : 'chrome');

function inScope(scope, t) { return !!t && (scope.all || t.windowId === scope.windowId); }
function scopeTargets(scope) { return [...targets.values()].filter((t) => inScope(scope, t)); }
function targetInfo(t) {
  return { targetId: t.targetId, type: 'page', title: t.title || '', url: t.url || '', attached: attached.has(t.targetId), canAccessOpener: false, browserContextId: 'default' };
}
function allClients() { const out = []; for (const s of scopes.values()) out.push(...s.clients); return out; }

function send(client, msg) { if (!client.ws.closed) client.ws.send(JSON.stringify(msg)); }
function event(client, method, params, sid) {
  const m = { method, params };
  if (sid && sid !== PAGE) m.sessionId = sid;
  send(client, m);
}

// ---- debugger attachment shared by all clients ----
async function ensureAttached(targetId) {
  clearTimeout(detachTimers.get(targetId)); detachTimers.delete(targetId);
  if (attached.has(targetId)) return;
  await ext('attach', { targetId });
  attached.add(targetId);
}

function sessionsOn(targetId) {
  let n = 0;
  for (const c of allClients()) for (const t of c.sessions.values()) if (t === targetId) n++;
  return n;
}

// Detach once nobody uses the tab for a while: the browser drops the debugging bar and the next client starts clean.
function maybeDetach(targetId) {
  if (sessionsOn(targetId) || detachTimers.has(targetId)) return;
  detachTimers.set(targetId, setTimeout(() => {
    detachTimers.delete(targetId);
    if (sessionsOn(targetId) || !attached.has(targetId)) return;
    attached.delete(targetId); domainUse.delete(targetId); autoAttachUse.delete(targetId);
    for (const [cs, t] of childSessions) if (t === targetId) childSessions.delete(cs);
    ext('detach', { targetId }).catch(() => {});
  }, 3000));
}

function attachFor(client, t) {
  const sid = newSid();
  client.sessions.set(sid, t.targetId);
  event(client, 'Target.attachedToTarget', { sessionId: sid, targetInfo: { ...targetInfo(t), attached: true }, waitingForDebugger: false });
  return sid;
}

function release(client, sid) {
  const targetId = client.sessions.get(sid);
  if (!targetId) return;
  client.sessions.delete(sid);
  const aa = autoAttachUse.get(targetId);
  if (aa?.delete(client) && attached.has(targetId)) {
    applyAutoAttach(targetId).catch(() => {});
    // workers this client asked to pause would otherwise wait forever
    for (const [cs, t] of childSessions) if (t === targetId) ext('send', { targetId, sessionId: cs, method: 'Runtime.runIfWaitingForDebugger', params: {} }).catch(() => {});
  }
  const use = domainUse.get(targetId);
  if (use) {
    for (const [key, set] of use) {
      if (!set.delete(client) || set.size) continue;
      use.delete(key);
      if (attached.has(targetId)) {
        const [child, domain] = key.includes('|') ? key.split('|') : [undefined, key];
        ext('send', { targetId, sessionId: child, method: `${domain}.disable`, params: {} }).catch(() => {});
      }
    }
  }
  maybeDetach(targetId);
}

// ---- target list and discovery events ----
let refreshing = Promise.resolve();
function refreshTargets() {
  refreshing = refreshing.then(async () => {
    const list = await ext('targets');
    targets = new Map(list.map((t) => [t.targetId, t]));
    for (const scope of scopes.values()) {
      const now = new Map(scopeTargets(scope).map((t) => [t.targetId, t]));
      for (const [id, t] of now) {
        const before = scope.known.get(id);
        for (const c of scope.clients) {
          if (!before && c.discover) event(c, 'Target.targetCreated', { targetInfo: targetInfo(t) });
          else if (before && c.discover && (before.url !== t.url || before.title !== t.title)) event(c, 'Target.targetInfoChanged', { targetInfo: targetInfo(t) });
          if (!before && c.autoAttach) { await ensureAttached(id).catch((e) => log('attach', e.message)); attachFor(c, t); }
        }
        if (!before && scope.downloadWatch && attached.has(id)) hostPage(scope, id, true);
      }
      for (const id of scope.known.keys()) {
        if (now.has(id)) continue;
        for (const c of scope.clients) {
          for (const [sid, t] of [...c.sessions]) {
            if (t !== id) continue;
            release(c, sid); // a tab dragged out of the window, or closed
            if (sid === PAGE) c.ws.close();
            else event(c, 'Target.detachedFromTarget', { sessionId: sid, targetId: id });
          }
          if (c.discover) event(c, 'Target.targetDestroyed', { targetId: id });
        }
      }
      scope.known = now;
    }
  }).catch((e) => log('refresh', e.message));
  return refreshing;
}

// ---- extension messages ----
function onExtension(msg) {
  if (msg.id !== undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error !== undefined) p.reject(new Error(msg.error)); else p.resolve(msg.result);
    return;
  }
  switch (msg.ev) {
    case 'hello': onHello(msg); break;
    case 'tabs': refreshTargets(); break;
    case 'cdp': onCdpEvent(msg); break;
    case 'detach': onDetach(msg); break;
    case 'log': log('extension:', msg.m); break;
    default: break;
  }
}

function targetIdOf(msg) {
  if (msg.targetId) return msg.targetId;
  for (const t of targets.values()) if (t.tabId === msg.tabId) return t.targetId;
  return null;
}

function onCdpEvent(msg) {
  const targetId = targetIdOf(msg);
  if (!targetId) return;
  const { method, params, sessionId: child } = msg;
  if (method === 'Target.attachedToTarget' && params?.sessionId) childSessions.set(params.sessionId, targetId);
  if (!child && (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress')) onPageDownload(targetId, method, params);
  for (const c of allClients()) {
    if (child) {
      if ([...c.sessions.values()].includes(targetId)) event(c, method, params, child);
    } else {
      for (const [sid, t] of c.sessions) if (t === targetId) event(c, method, params, sid);
    }
  }
  if (method === 'Target.detachedFromTarget' && params?.sessionId) childSessions.delete(params.sessionId);
  if (method === 'Target.attachedToTarget' && params?.waitingForDebugger && !someoneWaits(targetId)) {
    ext('send', { targetId, sessionId: params.sessionId, method: 'Runtime.runIfWaitingForDebugger', params: {} }).catch(() => {});
  }
}

function onDetach(msg) {
  const targetId = targetIdOf(msg);
  if (!targetId) return;
  attached.delete(targetId); domainUse.delete(targetId); autoAttachUse.delete(targetId);
  for (const [cs, t] of childSessions) if (t === targetId) childSessions.delete(cs);
  for (const c of allClients()) {
    for (const [sid, t] of [...c.sessions]) {
      if (t !== targetId) continue;
      c.sessions.delete(sid);
      if (sid === PAGE) c.ws.close();
      else event(c, 'Target.detachedFromTarget', { sessionId: sid, targetId });
    }
  }
  if (msg.reason === 'canceled_by_user') log('debugging canceled by the user for', targetId);
}

// Downloads started by a tab of a scope (Page.downloadWillBegin) are reported to the scope's clients as
// Browser.downloadWillBegin / downloadProgress, and the finished file is moved to the folder a client set with
// Browser.setDownloadBehavior. Downloads of the user's other tabs are never touched.
function onPageDownload(targetId, method, params) {
  for (const scope of scopes.values()) {
    if (!inScope(scope, targets.get(targetId))) continue;
    const watchers = [...scope.clients].filter((c) => c.download);
    const key = `${scope.name}|${params.guid}`;
    if (method === 'Page.downloadWillBegin') {
      if (!watchers.length) continue;
      downloads.set(key, { url: params.url, name: params.suggestedFilename, scope });
      for (const c of watchers) if (c.download.events) event(c, 'Browser.downloadWillBegin', { frameId: params.frameId, guid: params.guid, url: params.url, suggestedFilename: params.suggestedFilename });
    } else if (params.state !== 'inProgress' && downloads.has(key)) {
      const d = downloads.get(key); downloads.delete(key);
      finishDownload(d, params, watchers).catch((e) => log('download', e.message));
    }
  }
}

async function finishDownload(d, params, watchers) {
  let state = params.state;
  const mover = watchers.filter((c) => c.download.path && c.download.behavior !== 'deny').at(-1);
  if (state === 'completed' && mover) {
    try {
      let file = null;
      for (let i = 0; i < 40 && !file; i++) {
        const r = await ext('findDownload', { url: d.url });
        if (r.filename && r.state === 'complete') file = r.filename; else await sleep(250);
      }
      if (!file) throw new Error(`finished download of ${d.url} not found in the browser's list`);
      await fsp.mkdir(mover.download.path, { recursive: true });
      const dest = path.join(mover.download.path, d.name || path.basename(file));
      if (path.resolve(dest) !== path.resolve(file)) { await fsp.copyFile(file, dest); await fsp.rm(file, { force: true }); }
    } catch (e) { log('move download', e.message); state = 'canceled'; }
  }
  for (const c of watchers) if (c.download.events) event(c, 'Browser.downloadProgress', { guid: params.guid, totalBytes: params.totalBytes, receivedBytes: params.receivedBytes, state });
}

// Page events (downloads) need the Page domain on; the scope holds it for as long as a client watches downloads.
function hostPage(scope, targetId, on) {
  if (!domainUse.has(targetId)) domainUse.set(targetId, new Map());
  const use = domainUse.get(targetId); const set = use.get('Page') || new Set(); use.set('Page', set);
  if (on) {
    if (set.has(scope.hostClient)) return;
    set.add(scope.hostClient);
    ext('send', { targetId, method: 'Page.enable', params: {} }).catch(() => {});
  } else if (set.delete(scope.hostClient) && !set.size) {
    use.delete('Page');
    if (attached.has(targetId)) ext('send', { targetId, method: 'Page.disable', params: {} }).catch(() => {});
  }
}

function updateDownloadWatch(scope) {
  const want = [...scope.clients].some((c) => c.download);
  if (want === !!scope.downloadWatch) return;
  scope.downloadWatch = want;
  for (const t of scopeTargets(scope)) if (attached.has(t.targetId) || !want) hostPage(scope, t.targetId, want);
}

// ---- CDP clients ----
function clientError(message, code = -32000) { const e = new Error(message); e.cdpCode = code; return e; }

function domainKey(child, method) {
  const domain = method.slice(0, method.indexOf('.'));
  return child ? `${child}|${domain}` : domain;
}

// Auto-attach to workers and iframes of a tab is one setting shared by all clients: on while any client wants it,
// pausing new workers so that a client can enable domains before they run. The host resumes them itself when no
// client asked for the pause.
function applyAutoAttach(targetId) {
  const on = (autoAttachUse.get(targetId)?.size || 0) > 0;
  return ext('send', { targetId, method: 'Target.setAutoAttach', params: { autoAttach: on, waitForDebuggerOnStart: on, flatten: true } });
}

function someoneWaits(targetId) {
  for (const w of (autoAttachUse.get(targetId) || new Map()).values()) if (w) return true;
  return false;
}

async function sessionCommand(client, targetId, child, method, params) {
  if (method === 'Target.setAutoAttach' && !child) {
    if (!autoAttachUse.has(targetId)) autoAttachUse.set(targetId, new Map());
    const use = autoAttachUse.get(targetId);
    if (params.autoAttach) use.set(client, !!params.waitForDebuggerOnStart); else use.delete(client);
    return applyAutoAttach(targetId);
  }
  const enable = method.endsWith('.enable'); const disable = method.endsWith('.disable');
  if (enable || disable) {
    if (!domainUse.has(targetId)) domainUse.set(targetId, new Map());
    const use = domainUse.get(targetId); const key = domainKey(child, method);
    const set = use.get(key) || new Set(); use.set(key, set);
    if (disable) {
      set.delete(client);
      if (set.size) return {}; // another client still needs this domain
    } else {
      const others = [...set].some((c) => c !== client);
      set.add(client);
      // A second Runtime.enable on a shared session reports no existing contexts; re-enable so this client gets them.
      if (others && key === 'Runtime') await ext('send', { targetId, method: 'Runtime.disable', params: {} }).catch(() => {});
    }
  }
  return ext('send', { targetId, sessionId: child, method, params });
}

async function browserCommand(client, method, params) {
  const scope = client.scope;
  const find = (id) => { const t = targets.get(id); if (!inScope(scope, t)) throw clientError(`No target with given id found`); return t; };
  switch (method) {
    case 'Browser.getVersion':
      return { protocolVersion: '1.3', product: product(), revision: '', userAgent: info?.ua || '', jsVersion: '' };
    case 'Browser.setDownloadBehavior':
      client.download = params.behavior === 'default' ? null : { behavior: params.behavior, path: params.downloadPath, events: !!params.eventsEnabled };
      updateDownloadWatch(scope);
      return {};
    case 'Browser.close':
      setTimeout(() => closeScope(scope, { closeWindow: !scope.all }), 50);
      return {};
    case 'Browser.getWindowForTarget':
      return { windowId: scope.windowId ?? 0, bounds: { windowState: 'normal' } };
    case 'Target.setDiscoverTargets':
      client.discover = !!params.discover;
      if (client.discover) for (const t of scopeTargets(scope)) event(client, 'Target.targetCreated', { targetInfo: targetInfo(t) });
      return {};
    case 'Target.getTargets':
      return { targetInfos: scopeTargets(scope).map(targetInfo) };
    case 'Target.getTargetInfo':
      if (params.targetId) return { targetInfo: targetInfo(find(params.targetId)) };
      return { targetInfo: { targetId: scope.browserId, type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
    case 'Target.attachToTarget': {
      const t = find(params.targetId);
      await ensureAttached(t.targetId);
      if (scope.downloadWatch) hostPage(scope, t.targetId, true);
      return { sessionId: attachFor(client, t) };
    }
    case 'Target.detachFromTarget': {
      const sid = params.sessionId;
      const targetId = client.sessions.get(sid);
      if (!targetId) throw clientError('No session with given id');
      release(client, sid);
      event(client, 'Target.detachedFromTarget', { sessionId: sid, targetId });
      return {};
    }
    case 'Target.setAutoAttach':
      client.autoAttach = !!params.autoAttach;
      if (client.autoAttach) {
        const have = new Set(client.sessions.values());
        for (const t of scopeTargets(scope)) {
          if (have.has(t.targetId)) continue;
          await ensureAttached(t.targetId).catch((e) => log('attach', e.message));
          if (scope.downloadWatch) hostPage(scope, t.targetId, true);
          attachFor(client, t);
        }
      }
      return {};
    case 'Target.createTarget': {
      const r = await ext('newTab', { url: params.url || 'about:blank', windowId: scope.all ? undefined : scope.windowId, active: !!params.foreground });
      await windowChanged(scope, r.windowId);
      await refreshTargets();
      return { targetId: r.targetId };
    }
    case 'Target.closeTarget':
      find(params.targetId);
      await ext('closeTab', { targetId: params.targetId });
      return { success: true };
    case 'Target.activateTarget':
      find(params.targetId);
      await activate(scope, params.targetId);
      return {};
    case 'Target.getBrowserContexts':
      return { browserContextIds: [] };
    case 'Storage.getCookies':
      return { cookies: await ext('cookies', {}) };
    case 'Storage.setCookies':
      await ext('setCookies', { cookies: params.cookies });
      return {};
    default:
      throw clientError(`'${method}' is not available on the edge-pilot bridge (real browser profile)`, -32601);
  }
}

async function onClientMessage(client, text) {
  let msg; try { msg = JSON.parse(text); } catch { return; }
  const { id, method, params = {}, sessionId } = msg;
  const tail = sessionId ? { sessionId } : {};
  try {
    let result;
    const sid = sessionId || (client.page ? PAGE : null);
    if (sid) {
      let targetId = client.sessions.get(sid); let child;
      if (!targetId && sessionId && childSessions.has(sessionId) && [...client.sessions.values()].includes(childSessions.get(sessionId))) {
        targetId = childSessions.get(sessionId); child = sessionId;
      }
      if (!targetId) throw clientError(`Session with given id not found.`);
      result = await sessionCommand(client, targetId, child, method, params);
    } else {
      result = await browserCommand(client, method, params);
    }
    send(client, { id, result: result ?? {}, ...tail });
  } catch (e) {
    let message = e.message; let code = e.cdpCode || -32000;
    try { const j = JSON.parse(message); if (j.message) { message = j.message; code = j.code || code; } } catch { /* plain text */ }
    send(client, { id, error: { code, message }, ...tail });
  }
}

// The session window was closed and a new one opened: the read-only rules follow it.
async function windowChanged(scope, windowId) {
  if (scope.all || scope.windowId === windowId) return;
  scope.windowId = windowId;
  if (scope.readonly) await ext('readonly', { key: scope.name, windowId, allow: scope.readonly.allow });
}

function addClient(scope, ws, pageTarget) {
  const client = { scope, ws, sessions: new Map(), discover: false, autoAttach: false, download: null, page: !!pageTarget };
  if (pageTarget) client.sessions.set(PAGE, pageTarget);
  scope.clients.add(client);
  ws.onmessage = (text) => { onClientMessage(client, text); };
  ws.onclose = () => {
    for (const sid of [...client.sessions.keys()]) release(client, sid);
    scope.clients.delete(client);
    updateDownloadWatch(scope);
  };
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
}

function pageEntry(scope, t) {
  return { description: '', devtoolsFrontendUrl: '', id: t.targetId, title: t.title, type: 'page', url: t.url,
    webSocketDebuggerUrl: `ws://127.0.0.1:${scope.port}/${scope.token}/devtools/page/${t.targetId}` };
}

// The path below the scope token, or null when the token is missing or wrong.
function scopePath(scope, req) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const prefix = `/${scope.token}`;
  if (u.pathname !== prefix && !u.pathname.startsWith(`${prefix}/`)) return null;
  return { pathname: u.pathname.slice(prefix.length) || '/', search: u.search };
}

// ---- scope servers ----
function scopeServer(scope) {
  const server = http.createServer(async (req, res) => {
    if (!localRequestAllowed(req)) return json(res, 403, 'local clients only');
    const u = scopePath(scope, req);
    if (!u) return json(res, 404, 'not found');
    try {
      if (u.pathname === '/json/version' || u.pathname === '/json/version/') {
        return json(res, 200, { Browser: product(), 'Protocol-Version': '1.3', 'User-Agent': info?.ua || '', 'V8-Version': '', 'WebKit-Version': '',
          webSocketDebuggerUrl: `ws://127.0.0.1:${scope.port}/${scope.token}/devtools/browser/${scope.browserId}` });
      }
      if (u.pathname === '/json' || u.pathname === '/json/' || u.pathname === '/json/list' || u.pathname === '/json/list/') {
        await refreshTargets();
        return json(res, 200, scopeTargets(scope).map((t) => pageEntry(scope, t)));
      }
      if (u.pathname === '/json/new') {
        const url = decodeURIComponent(u.search.slice(1)) || 'about:blank';
        const r = await ext('newTab', { url, windowId: scope.all ? undefined : scope.windowId });
        await windowChanged(scope, r.windowId);
        await refreshTargets();
        return json(res, 200, pageEntry(scope, targets.get(r.targetId) || { targetId: r.targetId, title: '', url }));
      }
      const m = /^\/json\/(close|activate)\/(.+)$/.exec(u.pathname);
      if (m) {
        const t = targets.get(m[2]);
        if (!inScope(scope, t)) return json(res, 404, `No such target id: ${m[2]}`);
        if (m[1] === 'close') await ext('closeTab', { targetId: t.targetId }); else await activate(scope, t.targetId);
        return json(res, 200, m[1] === 'close' ? 'Target is closing' : 'Target activated');
      }
      json(res, 404, 'not found');
    } catch (e) { json(res, 500, { error: e.message }); }
  });
  server.on('upgrade', async (req, socket, head) => {
    if (!localRequestAllowed(req)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const u = scopePath(scope, req);
    if (!u) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    if (u.pathname === `/devtools/browser/${scope.browserId}`) {
      const ws = acceptUpgrade(req, socket, head);
      if (ws) addClient(scope, ws, null);
      return;
    }
    const m = /^\/devtools\/page\/(.+)$/.exec(u.pathname);
    const t = m && targets.get(m[1]);
    if (!inScope(scope, t)) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    try { await ensureAttached(t.targetId); } catch (e) { socket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n'); return; }
    const ws = acceptUpgrade(req, socket, head);
    if (ws) addClient(scope, ws, t.targetId);
  });
  return server;
}

// adoptUrl: the tab edgectl opened when it had to start the profile; its window becomes the session window when
// it holds nothing else, otherwise the tab is closed and a new window is used.
// Activating a tab must not disturb the user unless the session is --headed: a quiet session window (minimized)
// switches its own tab without focusing, and in an all-tabs scope the user's visible tab is left alone.
async function activate(scope, targetId) {
  if (!scope.quiet) return ext('activate', { targetId });
  if (!scope.all) return ext('activate', { targetId, focus: false });
  return {};
}

async function openScope({ name, all = false, url, focused = false, adoptUrl, state }) {
  const old = scopes.get(name);
  if (old) return describe(old, true);
  const scope = { name, all: !!all, windowId: null, clients: new Set(), known: new Map(), browserId: crypto.randomUUID(), port: 0, server: null,
    token: crypto.randomBytes(24).toString('hex'), hostClient: { host: true }, downloadWatch: false, readonly: null,
    quiet: state === 'minimized' };
  let adopted = null;
  if (adoptUrl) {
    await refreshTargets();
    const t = [...targets.values()].find((x) => x.url === adoptUrl);
    if (t && !scope.all && [...targets.values()].filter((x) => x.windowId === t.windowId).length === 1) adopted = t;
    else if (t) await ext('closeTab', { targetId: t.targetId }).catch(() => {});
  }
  if (adopted) {
    scope.windowId = adopted.windowId;
    if (url) await ext('navigate', { targetId: adopted.targetId, url }).catch(() => {});
  } else if (!scope.all) scope.windowId = (await ext('newWindow', { url: url || 'about:blank', focused, state })).windowId;
  scope.server = scopeServer(scope);
  await new Promise((r) => scope.server.listen(0, '127.0.0.1', r));
  scope.port = scope.server.address().port;
  scopes.set(name, scope);
  await refreshTargets();
  if (scope.all && url) await ext('newTab', { url });
  return describe(scope, true);
}

async function closeScope(scope, { closeWindow = true } = {}) {
  if (scopes.get(scope.name) !== scope) return;
  scopes.delete(scope.name);
  if (scope.readonly) await ext('readonlyOff', { key: scope.name }).catch(() => {});
  for (const c of [...scope.clients]) c.ws.close();
  scope.server.close();
  scope.server.closeAllConnections?.();
  if (closeWindow && scope.windowId !== null) await ext('closeWindow', { windowId: scope.windowId }).catch(() => {});
}

function describe(scope, withToken = false) {
  return { name: scope.name, port: scope.port, windowId: scope.windowId, all: scope.all, readonly: !!scope.readonly, clients: scope.clients.size,
    tabs: scopeTargets(scope).length, ...(withToken ? { token: scope.token } : {}) };
}

// ---- control server ----
function readBody(req) {
  return new Promise((resolve) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); });
}

const control = http.createServer(async (req, res) => {
  if (!localRequestAllowed(req)) return json(res, 403, 'local clients only');
  if (req.headers['x-edge-pilot-token'] !== TOKEN) return json(res, 401, { error: 'token required' });
  const u = new URL(req.url, 'http://127.0.0.1');
  try {
    if (u.pathname === '/edge-pilot/info') return json(res, 200, record());
    if (u.pathname === '/edge-pilot/has') {
      await refreshTargets();
      const want = u.searchParams.get('url');
      return json(res, 200, { found: [...targets.values()].some((t) => t.url === want) });
    }
    if (req.method === 'POST' && u.pathname === '/edge-pilot/reload') {
      await ext('reload', {});
      return json(res, 200, { reloading: true });
    }
    if (req.method === 'POST' && u.pathname === '/edge-pilot/label') {
      const b = await readBody(req);
      profileDir = b.profileDir || null;
      writeRecord();
      return json(res, 200, record());
    }
    if (req.method === 'POST' && u.pathname === '/edge-pilot/readonly') {
      const b = await readBody(req);
      const scope = scopes.get(b.name);
      if (!scope) return json(res, 404, { error: `no scope ${b.name}` });
      await ext('readonly', { key: scope.name, windowId: scope.all ? null : scope.windowId, allow: b.allow || [] });
      scope.readonly = { allow: b.allow || [] };
      return json(res, 200, describe(scope));
    }
    if (req.method === 'POST' && u.pathname === '/edge-pilot/scope') {
      const b = await readBody(req);
      if (!b.name) return json(res, 400, { error: 'name required' });
      return json(res, 200, await openScope(b));
    }
    if (req.method === 'POST' && u.pathname === '/edge-pilot/scope/close') {
      const b = await readBody(req);
      const scope = scopes.get(b.name);
      if (scope) await closeScope(scope, { closeWindow: !b.keepWindow });
      return json(res, 200, { closed: !!scope });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { json(res, 500, { error: e.message }); }
});

function record() {
  return {
    pid: process.pid, port: control.address()?.port, token: TOKEN, browser: browserName(), product: product(), email: info?.email || '', profileDir,
    profileId: info?.profileId, extVersion: info?.extVersion, extId: info?.extId, hostVersion: HOST_VERSION,
    startedAt: startedAt, scopes: [...scopes.values()].map(describe),
  };
}
const startedAt = new Date().toISOString();

async function onHello(msg) {
  info = msg;
  if (!control.listening) await new Promise((r) => control.listen(0, '127.0.0.1', r));
  fs.mkdirSync(BRIDGES, { recursive: true });
  const id = (info.profileId || String(process.pid)).replace(/[^A-Za-z0-9-]/g, '');
  const newLog = path.join(BRIDGES, `${id}.log`);
  try { if (fs.existsSync(logFile) && logFile !== newLog) fs.rmSync(logFile, { force: true }); } catch { /* ignore */ }
  logFile = newLog;
  try { if (fs.statSync(logFile).size > 1 << 20) fs.rmSync(logFile); } catch { /* none yet */ }
  recordFile = path.join(BRIDGES, `${id}.json`);
  writeRecord();
  log('connected', info.email || '(no account)', product(), `control port ${control.address().port}`);
  refreshTargets();
  // edgectl removes records of hosts that look dead; put ours back if that happened by mistake
  setInterval(() => { if (recordFile && !fs.existsSync(recordFile)) writeRecord(); }, 15000).unref();
}

function writeRecord() {
  if (!recordFile) return;
  const tmp = `${recordFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record(), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, recordFile);
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (recordFile) {
      const cur = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
      if (cur.pid === process.pid) fs.rmSync(recordFile, { force: true });
    }
  } catch { /* already gone */ }
  log('disconnected');
  process.exit(0);
}
