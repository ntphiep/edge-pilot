// edge-pilot bridge: relays Chrome DevTools Protocol traffic between edgectl and this browser profile.
// The native messaging host (lib/bridge-host.mjs) runs a local CDP endpoint; this worker executes what it asks
// through chrome.debugger, chrome.tabs, chrome.windows, chrome.cookies and chrome.downloads.
const HOST = 'com.edge_pilot.bridge';
let port = null;

function post(msg) {
  try { port?.postMessage(msg); } catch { /* host gone; reconnect will follow */ }
}

async function profileInfo() {
  let { profileId } = await chrome.storage.local.get('profileId');
  if (!profileId) { profileId = crypto.randomUUID(); await chrome.storage.local.set({ profileId }); }
  let email = '';
  try { email = (await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' })).email || ''; } catch { /* not signed in */ }
  return { profileId, email, ua: navigator.userAgent, extVersion: CODE_VERSION, extId: chrome.runtime.id };
}

// Page targets with the window each tab lives in.
async function targets() {
  const [list, tabs] = await Promise.all([chrome.debugger.getTargets(), chrome.tabs.query({})]);
  const byTab = new Map(tabs.map((t) => [t.id, t]));
  return list.filter((t) => t.type === 'page' && byTab.has(t.tabId)).map((t) => {
    const tab = byTab.get(t.tabId);
    return { targetId: t.id, tabId: t.tabId, windowId: tab.windowId, title: tab.title || t.title, url: tab.url || t.url, attached: t.attached, active: tab.active };
  });
}

async function tabIdOf(targetId) {
  const t = (await chrome.debugger.getTargets()).find((x) => x.id === targetId);
  if (!t || t.tabId === undefined) throw new Error(`no tab for target ${targetId}`);
  return t.tabId;
}

async function targetOfTab(tabId) {
  for (let i = 0; i < 50; i++) {
    const t = (await chrome.debugger.getTargets()).find((x) => x.tabId === tabId && x.type === 'page');
    if (t) return t.id;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`tab ${tabId} has no debug target`);
}

const SAMESITE = { no_restriction: 'None', lax: 'Lax', strict: 'Strict' };
function cdpCookie(c) {
  const o = {
    name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expirationDate ?? -1,
    size: c.name.length + c.value.length, httpOnly: c.httpOnly, secure: c.secure, session: c.session,
  };
  if (SAMESITE[c.sameSite]) o.sameSite = SAMESITE[c.sameSite];
  return o;
}

// Version of this script. The manifest version alone can mislead: after an update Edge may keep running the old
// service worker script while getManifest() already reports the new version.
const CODE_VERSION = '0.7.0';

const ops = {
  hello: () => profileInfo(),
  targets: () => targets(),
  async attach({ targetId }) {
    try { await chrome.debugger.attach({ targetId }, '1.3'); }
    catch (e) { if (!/already attached/i.test(e.message)) throw e; }
    return {};
  },
  async detach({ targetId }) {
    try { await chrome.debugger.detach({ targetId }); } catch { /* not attached */ }
    return {};
  },
  send({ targetId, sessionId, method, params }) {
    const target = sessionId ? { targetId, sessionId } : { targetId };
    return chrome.debugger.sendCommand(target, method, params || {});
  },
  async newWindow({ url, focused, state }) {
    // An unfocused window without a size can open a few pixels high on Windows; pages then never lay out.
    const w = await chrome.windows.create({ url: url || 'about:blank', focused: !!focused, ...(state ? { state } : { width: 1280, height: 900 }) });
    const tab = w.tabs?.[0] || (await chrome.tabs.query({ windowId: w.id }))[0];
    return { windowId: w.id, targetId: await targetOfTab(tab.id) };
  },
  async closeWindow({ windowId }) {
    try { await chrome.windows.remove(windowId); } catch { /* already closed */ }
    return {};
  },
  async newTab({ url, windowId, active }) {
    let wid = windowId;
    if (wid !== undefined && wid !== null) {
      try { await chrome.windows.get(wid); } catch { wid = undefined; }
    }
    if (wid === undefined || wid === null) {
      if (windowId !== undefined && windowId !== null) { // the session window was closed: open a new one
        const w = await ops.newWindow({ url });
        return { ...w, recreated: true };
      }
      const last = await chrome.windows.getLastFocused().catch(() => null);
      wid = last?.id;
    }
    const tab = await chrome.tabs.create({ url: url || 'about:blank', active: !!active, ...(wid !== undefined ? { windowId: wid } : {}) });
    return { windowId: tab.windowId, targetId: await targetOfTab(tab.id) };
  },
  async navigate({ targetId, url }) {
    await chrome.tabs.update(await tabIdOf(targetId), { url });
    return {};
  },
  async closeTab({ targetId }) {
    await chrome.tabs.remove(await tabIdOf(targetId));
    return {};
  },
  // focus: also bring the window to the front; only --headed sessions ask for that.
  async activate({ targetId, focus = true }) {
    const tab = await chrome.tabs.update(await tabIdOf(targetId), { active: true });
    if (focus) await chrome.windows.update(tab.windowId, { focused: true });
    return {};
  },
  async cookies({ domain, url }) {
    const q = {};
    if (domain) q.domain = domain;
    if (url) q.url = url;
    return (await chrome.cookies.getAll(q)).map(cdpCookie);
  },
  async setCookies({ cookies }) {
    for (const c of cookies || []) {
      const host = (c.domain || '').replace(/^\./, '');
      const url = c.url || `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`;
      const d = { url, name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly };
      if (c.domain && c.domain.startsWith('.')) d.domain = c.domain;
      if (c.expires && c.expires > 0) d.expirationDate = c.expires;
      const ss = { None: 'no_restriction', Lax: 'lax', Strict: 'strict' }[c.sameSite];
      if (ss) d.sameSite = ss;
      await chrome.cookies.set(d);
    }
    return {};
  },
  // The file a finished download was saved to, found by its URL (the newest match).
  async findDownload({ url }) {
    const list = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 20 });
    const d = list.find((x) => x.url === url || x.finalUrl === url);
    return d ? { filename: d.filename, state: d.state, bytes: d.bytesReceived } : { filename: null };
  },
  // Load the extension files again from disk (after a plugin update); the host restarts with it.
  reload() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return {};
  },
  async readonly({ key, windowId, allow }) {
    for (const re of allow || []) {
      const r = await chrome.declarativeNetRequest.isRegexSupported({ regex: re });
      if (!r.isSupported) throw new Error(`--allow ${re}: not usable as a browser request filter (${r.reason})`);
    }
    readonlyScopes.set(key, { windowId: windowId ?? null, allow: allow || [] });
    await syncRules();
    return {};
  },
  async readonlyOff({ key }) {
    readonlyScopes.delete(key);
    await syncRules();
    return {};
  },
};

// Read-only scopes: the browser itself blocks every request whose method is not GET, HEAD or OPTIONS in the tabs of
// the scope window (or in the whole profile), except URLs matching an allow regex. Rules are rebuilt on tab events.
const readonlyScopes = new Map();
const UNSAFE = ['post', 'put', 'patch', 'delete', 'connect', 'other'];
let rulesQueue = Promise.resolve();
function syncRules() {
  rulesQueue = rulesQueue.then(async () => {
    const tabs = readonlyScopes.size ? await chrome.tabs.query({}) : [];
    const rules = []; let id = 1;
    for (const sc of readonlyScopes.values()) {
      const cond = { requestMethods: UNSAFE };
      if (sc.windowId !== null) {
        const ids = tabs.filter((t) => t.windowId === sc.windowId).map((t) => t.id);
        if (!ids.length) continue;
        cond.tabIds = ids;
      }
      rules.push({ id: id++, priority: 1, action: { type: 'block' }, condition: cond });
      for (const re of sc.allow) rules.push({ id: id++, priority: 2, action: { type: 'allow' }, condition: { ...cond, regexFilter: re } });
    }
    const old = await chrome.declarativeNetRequest.getSessionRules();
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id), addRules: rules });
  }).catch((e) => post({ ev: 'log', m: `read-only rules: ${e.message}` }));
  return rulesQueue;
}

function connect() {
  if (port) return;
  try { port = chrome.runtime.connectNative(HOST); } catch (e) { port = null; return; }
  port.onMessage.addListener(async (msg) => {
    if (msg.id === undefined) return;
    try {
      const fn = ops[msg.op];
      if (!fn) throw new Error(`unknown op ${msg.op}`);
      post({ id: msg.id, result: (await fn(msg)) ?? {} });
    } catch (e) {
      post({ id: msg.id, error: String(e?.message || e) });
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    void chrome.runtime.lastError; // host missing or exited; the alarm retries
  });
  profileInfo().then((info) => post({ ev: 'hello', ...info }));
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  post({ ev: 'cdp', targetId: source.targetId, tabId: source.tabId, sessionId: source.sessionId, method, params });
});
chrome.debugger.onDetach.addListener((source, reason) => post({ ev: 'detach', targetId: source.targetId, tabId: source.tabId, reason }));

let tabsTimer = null;
function tabsChanged() { // coalesce bursts of tab events
  clearTimeout(tabsTimer);
  tabsTimer = setTimeout(() => post({ ev: 'tabs' }), 50);
}
const tabMoved = () => { tabsChanged(); if (readonlyScopes.size) syncRules(); };
chrome.tabs.onCreated.addListener(tabMoved);
chrome.tabs.onRemoved.addListener(tabMoved);
chrome.tabs.onUpdated.addListener((id, change) => { if (change.url || change.title || change.status) tabsChanged(); });
chrome.tabs.onAttached.addListener(tabMoved);
chrome.tabs.onDetached.addListener(tabMoved);
// Rules of a previous worker instance belong to scopes that no longer exist.
chrome.declarativeNetRequest.getSessionRules().then((r) => r.length && chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: r.map((x) => x.id) }));

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create('edge-pilot-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'edge-pilot-reconnect') connect(); });
connect();
