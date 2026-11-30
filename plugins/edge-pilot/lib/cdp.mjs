// Minimal Chrome DevTools Protocol client on the WebSocket built into Node 22+. No dependencies.

export async function httpJson(url, timeoutMs = 2000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`${url} returned ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}${msg.error.data ? ' ' + msg.error.data : ''}`));
        else p.resolve(msg.result);
      } else {
        for (const fn of this.listeners) fn(msg.method, msg.params || {}, msg.sessionId);
      }
    });
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('CDP connection closed'));
      this.pending.clear();
    });
  }

  static async connect(httpBase) {
    const v = await httpJson(`${httpBase}/json/version`);
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error(`cannot open ${v.webSocketDebuggerUrl}`)), { once: true });
    });
    const c = new CDP(ws);
    c.version = v;
    return c;
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(msg));
    });
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // Resolve with the params of the first event `method` (optionally on sessionId) that satisfies pred.
  // The promise has cancel(): stop waiting without settling (its timer no longer keeps the process alive).
  waitFor(method, { sessionId, pred = () => true, timeoutMs = 30000 } = {}) {
    let cancel;
    const promise = new Promise((resolve, reject) => {
      const t = setTimeout(() => { off(); reject(new Error(`timeout waiting for ${method}`)); }, timeoutMs);
      const onClose = () => { clearTimeout(t); off(); reject(new Error(`CDP connection closed while waiting for ${method}`)); };
      this.ws.addEventListener('close', onClose, { once: true });
      const off0 = this.on((m, p, s) => {
        if (m === method && (!sessionId || s === sessionId) && pred(p)) {
          clearTimeout(t); off(); resolve(p);
        }
      });
      const off = () => { off0(); this.ws.removeEventListener('close', onClose); };
      cancel = () => { clearTimeout(t); off(); };
    });
    promise.cancel = cancel;
    return promise;
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }

  async pages() {
    const { targetInfos } = await this.send('Target.getTargets');
    return targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  }

  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    // Background tabs get frozen (Chromium tab freezing, Edge sleeping tabs): timers and fetch promises never
    // settle there. Marking the page active again makes evaluate and fetch work in any tab.
    await this.send('Page.setWebLifecycleState', { state: 'active' }, sessionId).catch(() => {});
    return new Page(this, targetId, sessionId);
  }

  async newPage(url = 'about:blank') {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const page = await this.attach(targetId);
    if (url !== 'about:blank') await page.goto(url);
    return page;
  }
}

export class Page {
  constructor(cdp, targetId, sessionId) {
    this.cdp = cdp;
    this.targetId = targetId;
    this.sessionId = sessionId;
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  on(fn) {
    return this.cdp.on((m, p, s) => { if (s === this.sessionId) fn(m, p); });
  }

  // wait: 'load' | 'domcontentloaded' | 'none' | <milliseconds>
  // Page.enable does not answer while a dialog that opened before this connection is open (measured), and DevTools
  // cannot answer such a dialog either: only `edgectl dialog dismiss`, which reopens the tab, clears it.
  async enablePage() {
    try { await withTimeout(this.send('Page.enable'), 3000, 'Page.enable'); } catch (e) {
      if (!/^timeout/.test(e.message)) throw e;
      const err = new Error('the page does not respond; an alert, confirm, prompt or beforeunload dialog is probably open: clear it with: edgectl dialog dismiss');
      err.code = 'DIALOG'; throw err;
    }
  }

  async goto(url, { wait = 'load', timeoutMs = 45000 } = {}) {
    await this.enablePage();
    const ev = wait === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired';
    const waiter = (wait === 'none' || /^\d+$/.test(String(wait)))
      ? null
      : this.cdp.waitFor(ev, { sessionId: this.sessionId, timeoutMs });
    let r;
    try { r = await this.send('Page.navigate', { url }); } catch (e) { waiter?.cancel(); throw e; }
    if (r.errorText) { waiter?.cancel(); throw new Error(`navigate ${url}: ${r.errorText}`); }
    // No loaderId means a same-document navigation (a #hash or history change): no load event follows.
    if (waiter && !r.loaderId) waiter.cancel();
    else if (waiter) await waiter.catch(() => {}); // SPAs that never fire load still continue
    if (/^\d+$/.test(String(wait))) await sleep(Number(wait));
  }

  // dialog: 'dismiss' (default) or 'accept' answers an alert, confirm, prompt or beforeunload dialog that the code
  // opens, so the page never stays blocked; the call then fails with code DIALOG and the dialog's text.
  async evaluate(expression, { timeoutMs = 120000, contextId, dialog: answer = 'dismiss' } = {}) {
    const dialog = this.cdp.waitFor('Page.javascriptDialogOpening', { sessionId: this.sessionId, timeoutMs: timeoutMs + 1000 });
    dialog.catch(() => {});
    try { await this.enablePage(); } catch (e) { dialog.cancel(); throw e; }
    const run = this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true, ...(contextId ? { contextId } : {}),
    });
    let opened = null;
    const dismissed = (d) => Object.assign(new Error(`the code opened a ${d.type} dialog ${JSON.stringify(d.message)}; it was dismissed (pass --dialog accept to accept it)`), { code: 'DIALOG' });
    const r = await withTimeout(Promise.race([
      run,
      dialog.then(async (d) => {
        opened = d;
        await this.send('Page.handleJavaScriptDialog', { accept: answer === 'accept' }).catch(() => {});
        if (answer === 'accept') return run; // accepting was asked for: the code goes on and its value counts
        throw dismissed(d);
      }),
    ]), timeoutMs, 'Runtime.evaluate').finally(() => dialog.cancel());
    // Through the bridge on Linux the evaluate result can arrive before the dialog answer is confirmed.
    if (opened && answer !== 'accept') throw dismissed(opened);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`page error: ${d.exception?.description || d.text}`);
    }
    return r.result.value;
  }

  // Call fn (a function source string) with JSON-serialisable args inside the page.
  call(fnSource, ...args) {
    return this.evaluate(`(${fnSource})(...${JSON.stringify(args)})`);
  }

  url() {
    return this.evaluate('location.href');
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms} ms: ${what}`)), ms); }),
  ]).finally(() => clearTimeout(t));
}
