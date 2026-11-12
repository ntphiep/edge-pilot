// Read-only guard: a background process attached to every page, worker and iframe of a session that
// fails each request whose method is not GET, HEAD or OPTIONS, unless its URL matches an --allow regex.
// It covers requests made by any client of the browser (edgectl, agent-browser, Playwright, the page itself).
import fs from 'node:fs';
import { CDP } from './cdp.mjs';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export async function runGuard({ cdpUrl, allow = [], logFile }) {
  const allowRe = allow.map((a) => new RegExp(a));
  const log = (o) => fs.appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');
  const c = await CDP.connect(cdpUrl);
  const armed = new Set(); // targetIds

  async function arm(sessionId, type, targetId) {
    if (armed.has(targetId)) return;
    armed.add(targetId);
    try {
      await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
      if (['page', 'iframe', 'worker', 'shared_worker', 'service_worker'].includes(type)) {
        await c.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
      }
    } catch (e) {
      log({ event: 'arm_failed', type, error: e.message });
    }
    await c.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
  }

  c.on((method, p, sessionId) => {
    if (method === 'Target.attachedToTarget') {
      arm(p.sessionId, p.targetInfo.type, p.targetInfo.targetId);
    } else if (method === 'Target.detachedFromTarget') {
      if (p.targetId) armed.delete(p.targetId);
    } else if (method === 'Fetch.requestPaused') {
      const { requestId, request } = p;
      const ok = SAFE.has(request.method) || allowRe.some((r) => r.test(request.url));
      if (ok) {
        c.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
      } else {
        log({ event: 'blocked', method: request.method, url: request.url });
        c.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {});
      }
    }
  });
  c.ws.addEventListener('close', () => process.exit(0));

  // Browser-level auto-attach reaches every existing and future top-level target.
  await c.send('Target.setDiscoverTargets', { discover: true });
  await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { targetInfos } = await c.send('Target.getTargets');
  for (const t of targetInfos) {
    if (armed.has(t.targetId) || !['page', 'service_worker', 'shared_worker'].includes(t.type)) continue;
    const { sessionId } = await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch(() => ({}));
    if (sessionId) arm(sessionId, t.type, t.targetId);
  }
  log({ event: 'armed', allow });
}
