// End-to-end smoke test of edgectl against a local test site. Needs Edge (or EDGE_PILOT_BROWSER_EXE) and Node 22+.
// Runs every check on a fresh headless session, then again in real mode through the bridge extension, loaded into
// a throwaway headless browser profile (skipped with --no-real or when the browser refuses --load-extension).
// Usage: node tests/smoke.mjs [--browser chrome] [--no-real]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EDGECTL = path.join(ROOT, 'plugins', 'edge-pilot', 'bin', 'edgectl');
const browser = process.argv.includes('--browser') ? process.argv[process.argv.indexOf('--browser') + 1] : 'edge';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-pilot-smoke-'));
const noReal = process.argv.includes('--no-real');
// On Windows `bridge install` registers the native messaging host under HKCU, which the user's own browsers share.
// Keep what was there and put it back, or the user's bridge points at the deleted test folder after this run.
const HOST_KEYS = process.platform === 'win32' ? ['Microsoft\\Edge', 'Google\\Chrome'].map((b) => `HKCU\\Software\\${b}\\NativeMessagingHosts\\com.edge_pilot.bridge`) : [];
const readHost = (k) => /REG_SZ\s+(.+)/.exec(spawnSync('reg', ['query', k, '/ve'], { encoding: 'utf8' }).stdout || '')?.[1].trim() || null;
const savedHosts = HOST_KEYS.map((k) => [k, readHost(k)]);

const PAGE = `<!doctype html><title>Smoke</title><h1 id="h">hello</h1>
<a id="dl" href="/file.txt" download>download</a>
<script>fetch('/api/data', { headers: { Authorization: 'Bearer test-token-1234567890' } });
new Worker('/worker.js');
fetch('/api/echo', { method: 'POST', body: 'request-body-42' }).catch(() => {});
fetch('/api/gen').then((r) => r.text()).then((g) => fetch('/api/rot', { headers: { Authorization: 'Bearer rot-token-' + g } }));
setTimeout(() => { document.body.dataset.ready = '1'; }, 1500);</script>
<iframe src="/inner"></iframe>`;
// Web apps such as Teams call their APIs from workers; token capture must see those requests too.
const WORKER = `fetch('/api/worker', { headers: { Authorization: 'Bearer worker-token-0987654321' } });`;

let gen = 1;
const server = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.setHeader('set-cookie', 'sid=abc; Path=/'); return res.end(PAGE); }
  if (req.url === '/api/data') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, auth: req.headers.authorization || null, method: req.method })); }
  if (req.url === '/worker.js') { res.setHeader('content-type', 'text/javascript'); return res.end(WORKER); }
  if (req.url === '/api/worker') { res.setHeader('content-type', 'application/json'); return res.end('{"worker":true}'); }
  if (req.url === '/inner') { res.setHeader('content-type', 'text/html'); return res.end('<p id="in">inner</p>'); }
  if (req.url === '/x') { res.setHeader('content-type', 'text/html'); return res.end(`<title>X</title><iframe src="http://localhost:${server.address().port}/inner"></iframe>`); }
  if (req.url === '/api/echo') { res.setHeader('content-type', 'application/json'); return res.end('{"echo":true}'); }
  // a token that the test rotates: the old one gets 401, the page fetches with the current one
  if (req.url === '/api/gen') return res.end(String(gen));
  if (req.url === '/api/rot') { const ok = req.headers.authorization === `Bearer rot-token-${gen}`; res.statusCode = ok ? 200 : 401; return res.end(JSON.stringify({ gen: ok ? gen : null })); }
  if (req.url === '/api/denied') { res.statusCode = 401; return res.end('{}'); }
  if (req.url === '/file.txt') { res.setHeader('content-disposition', 'attachment; filename="file.txt"'); return res.end('file body'); }
  res.statusCode = 404; res.end('no');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let ENV = process.env;
function run(args, { allowFail = false } = {}) {
  // async server in this process: run edgectl in a child and wait without blocking the event loop
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile(process.execPath, [EDGECTL, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, env: ENV }, (err, stdout, stderr) => {
        if (err && !allowFail) { console.error(`FAIL edgectl ${args.join(' ')}\n${stderr}`); }
        resolve({ ok: !err, stdout, stderr });
      });
    });
  });
}
const json = (r) => JSON.parse(r.stdout);
let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ' ' + detail}`);
  if (!cond) failures++;
}

async function suite(mode) {
  const S = `smoke${mode}${process.pid}`;
  const RO = `smokero${mode}${process.pid}`;
  const ck = (name, cond, detail) => check(`[${mode}] ${name}`, cond, detail);
  try {
    const st = json(await run(['start', S, '--mode', mode, '--browser', browser]));
    ck('start session', st.port > 0, JSON.stringify(st));
    const op = json(await run(['open', `${BASE}/`, '-s', S]));
    ck('open page', op.title === 'Smoke', JSON.stringify(op));
    ck('eval', (await run(['eval', 'document.getElementById("h").textContent', '-s', S])).stdout.trim() === 'hello');
    const tk = json(await run(['token', '--url', `${BASE}/`, '--match', '/api/data', '--save', 'api', '-s', S, '--timeout', '20']));
    ck('token capture', tk.key === 'api' && tk.headers.authorization.startsWith('Bearer tes'), JSON.stringify(tk));
    const wk = json(await run(['token', '--url', `${BASE}/`, '--match', '/api/worker', '--save', 'wk', '-s', S, '--timeout', '20']));
    ck('token capture from a web worker', wk.key === 'wk' && wk.headers.authorization.startsWith('Bearer wor'), JSON.stringify(wk));
    if (mode === 'fresh') {
      const kp = json(await run(['token', '--url', `${BASE}/`, '--match', '/api/data', '--save', 'keptapi', '--keep', '-s', S, '--timeout', '20']));
      ck('token --keep stores the token', !!kp.kept && fs.statSync(kp.kept).isFile(), JSON.stringify(kp));
    }
    const f = await run(['fetch', `${BASE}/api/data`, '--token', 'api', '-s', S]);
    ck('fetch with token', JSON.parse(f.stdout).auth === 'Bearer test-token-1234567890', f.stdout);
    const fp = await run(['fetch', `${BASE}/api/data`, '-d', 'x', '-s', S]);
    ck('fetch POST', JSON.parse(fp.stdout).method === 'POST', fp.stdout);
    const cookies = json(await run(['cookies', '-s', S]));
    ck('cookies', cookies.some((c) => c.name === 'sid'), JSON.stringify(cookies));
    const nt = await run(['net', '--url', `${BASE}/`, '--seconds', '3', '--match', 'api/data', '-s', S]);
    ck('net records API call', nt.stdout.includes('/api/data'), nt.stdout);
    const bodies = path.join(TMP, `net-${mode}`);
    const nb = await run(['net', '--url', `${BASE}/`, '--seconds', '3', '--match', 'api/echo', '--bodies', bodies, '-s', S]);
    const nbf = nb.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.postFile);
    ck('net saves the full request body', nbf && fs.readFileSync(nbf.postFile, 'utf8') === 'request-body-42', nb.stdout);
    await run(['open', `${BASE}/`, '-s', S]);
    const wt = json(await run(['wait', 'document.body.dataset.ready === "1"', '--timeout', '15', '-s', S]));
    ck('wait for a condition', wt.ready === true, JSON.stringify(wt));
    const fr0 = await run(['eval', 'document.getElementById("in").textContent', '--frame', '/inner', '-s', S]);
    ck('eval in an iframe', fr0.stdout.trim() === 'inner', fr0.stdout + fr0.stderr);
    await run(['open', `${BASE}/x`, '-s', S]);
    await run(['wait', 'document.querySelector("iframe") && true', '--timeout', '10', '-s', S]);
    await new Promise((r) => setTimeout(r, 1000));
    const fr1 = await run(['eval', 'document.getElementById("in").textContent', '--frame', '^http://localhost', '-s', S]);
    ck('eval in a cross-origin iframe', fr1.stdout.trim() === 'inner', fr1.stdout + fr1.stderr);
    if (mode === 'real') {
      const vh = Number((await run(['eval', 'innerHeight', '-s', S])).stdout.trim());
      // a headless test browser clamps windows to its 800x600 screen; a desktop window without a size could open 7 px high
      ck('real-mode window has a usable size', vh >= 400, String(vh));
    }
    await run(['open', `${BASE}/`, '-s', S]);
    // an element that grows while it is measured: the shot waits until it stops moving
    await run(['eval', `(() => { const d = document.createElement('div'); d.id = 'grow'; d.style.cssText = 'width:120px;height:40px;background:#c00';
      document.body.prepend(d); let n = 0; const t = setInterval(() => { d.style.height = (40 + 20 * ++n) + 'px'; if (n === 5) clearInterval(t); }, 100); return 1; })()`, '-s', S]);
    const el = json(await run(['shot', path.join(TMP, `${mode}-el.png`), '--selector', '#grow', '-s', S]));
    const png = fs.readFileSync(el.out);
    ck('element shot waits for the final size', png.readUInt32BE(20) === 140, `height ${png.readUInt32BE(20)}`);
    if (mode === 'real') {
      const { listBridges } = await import('../plugins/edge-pilot/lib/bridge.mjs');
      const { copyCookies } = await import('../plugins/edge-pilot/lib/session.mjs');
      process.env.EDGE_PILOT_HOME = ENV.EDGE_PILOT_HOME; // the bridge registry of the test browser
      const F = `smokecopy${process.pid}`;
      const fs2 = json(await run(['start', F, '--mode', 'fresh', '--browser', browser]));
      const n = await copyCookies((await listBridges())[0], F, fs2.cdp);
      const got = json(await run(['cookies', '--url', `${BASE}/`, '-s', F]));
      ck('cookies of the running profile copy into a headless session', n > 0 && got.some((k) => k.name === 'sid' && k.value === 'abc' && k.domain === '127.0.0.1'), JSON.stringify(got));
      await run(['stop', F], { allowFail: true });
    }
    const sd = json(await run(['send', 'Runtime.evaluate', '{"expression":"1+2","returnByValue":true}', '-s', S]));
    ck('send a raw DevTools command', sd.result?.value === 3, JSON.stringify(sd));
    const dg = await run(['eval', 'confirm("sure?")', '-s', S], { allowFail: true });
    const after = (await run(['eval', '1+1', '-s', S])).stdout.trim();
    ck('a dialog opened by eval is dismissed and reported', /"DIALOG"/.test(dg.stderr) && /sure\?/.test(dg.stderr) && after === '2', `out=${dg.stdout.trim()} err=${dg.stderr.trim()} after=${after}`);
    ck('eval --dialog accept returns the value', (await run(['eval', 'confirm("ok?")', '--dialog', 'accept', '-s', S])).stdout.trim() === 'true');
    const t0 = Date.now(); const hn = json(await run(['open', `${BASE}/#part`, '-s', S]));
    ck('same-document navigation returns at once', hn.url.endsWith('#part') && Date.now() - t0 < 10000, `${Date.now() - t0} ms`);
    if (mode === 'fresh') { // DevTools cannot answer a dialog that opened between commands: dismiss replaces the tab
      await run(['eval', 'setTimeout(() => alert("later"), 50); 1', '-s', S]);
      await new Promise((r) => setTimeout(r, 500));
      const bl = await run(['eval', '1', '-s', S], { allowFail: true });
      const dd = json(await run(['dialog', 'dismiss', '-s', S]));
      ck('a dialog left open is detected and its tab replaced', /"DIALOG"/.test(bl.stderr) && dd.replacedTab && (await run(['eval', '1+1', '-s', S])).stdout.trim() === '2', bl.stderr + JSON.stringify(dd));
    }
    const nt0 = json(await run(['open', `${BASE}/inner`, '--new', '-s', S]));
    const tl = json(await run(['tabs', '-s', S]));
    ck('tabs lists the new tab as current', tl.some((t) => t.current && t.id === nt0.tab && t.url.endsWith('/inner')), JSON.stringify(tl));
    await run(['close-tab', '-s', S]);
    const tl2 = json(await run(['tabs', '-s', S]));
    ck('close-tab closes it', !tl2.some((t) => t.id === nt0.tab), JSON.stringify(tl2));
    const du = await run(['open', 'data:text/html,<p>x</p>', '-s', S], { allowFail: true });
    ck('open of a data: URL never blames the network', !/NETWORK/.test(du.stderr), du.stderr);
    await run(['open', `${BASE}/`, '-s', S]);
    const cd = json(await run(['cdp', '-s', S]));
    ck('cdp gives a DevTools WebSocket address', /^wss?:\/\//.test(cd.ws) && cd.playwright.includes('connect_over_cdp'), JSON.stringify(cd));
    const dn = await run(['fetch', `${BASE}/api/denied`, '-s', S], { allowFail: true });
    ck('fetch 401 explains the expired login', /note: HTTP 401/.test(dn.stderr), dn.stderr);
    json(await run(['token', '--url', `${BASE}/`, '--match', '/api/rot', '--save', 'rot', '-s', S, '--timeout', '20']));
    gen++; // the server now refuses the captured token
    const rf = await run(['fetch', `${BASE}/api/rot`, '--token', 'rot', '-s', S], { allowFail: true });
    ck('fetch --token captures an expired token again and resends', rf.ok && JSON.parse(rf.stdout).gen === gen && /capturing it again/.test(rf.stderr), rf.stdout + rf.stderr);
    if (mode === 'fresh') {
      const ne = await run(['open', 'https://edge-pilot-smoke.invalid/', '-s', S], { allowFail: true });
      ck('open on an unreachable host reports the network', /NETWORK/.test(ne.stderr), ne.stderr);
      await run(['open', `${BASE}/`, '-s', S]);
    }
    const shot = json(await run(['shot', path.join(TMP, `${mode}.png`), '--full', '-s', S]));
    ck('screenshot', fs.statSync(shot.out).size > 1000);
    const pdf = json(await run(['pdf', path.join(TMP, `${mode}.pdf`), '-s', S]));
    ck('pdf', fs.readFileSync(pdf.out).subarray(0, 4).toString() === '%PDF');
    const dlDir = path.join(TMP, `dl-${mode}`);
    const dl = json(await run(['download', '--click', '#dl', '--dir', dlDir, '-s', S, '--timeout', '30']));
    ck('download by click', fs.readFileSync(dl.out, 'utf8') === 'file body', JSON.stringify(dl));
    const ab = spawnSync(process.execPath, [EDGECTL, 'doctor'], { encoding: 'utf8', env: ENV });
    if (/agent-browser \d/.test(ab.stdout)) {
      const snap = await run(['ab', '-s', S, 'snapshot', '-i']);
      ck('agent-browser snapshot on session', snap.stdout.includes('download'), snap.stdout + snap.stderr);
    } else console.log('skip agent-browser (not installed)');

    json(await run(['start', RO, '--mode', mode, '--readonly', '--browser', browser]));
    await run(['open', `${BASE}/`, '-s', RO]);
    const post = await run(['eval', 'fetch("/api/data",{method:"POST"}).then(r=>"passed").catch(()=>"blocked")', '-s', RO]);
    ck('read-only guard blocks POST', post.stdout.trim() === 'blocked', post.stdout);
    const get = await run(['eval', 'fetch("/api/data").then(r=>r.status)', '-s', RO]);
    ck('read-only guard lets GET through', get.stdout.trim() === '200', get.stdout);
    const fr = await run(['fetch', `${BASE}/api/data`, '-d', 'x', '-s', RO], { allowFail: true });
    ck('read-only fetch POST refused', /READONLY/.test(fr.stderr), fr.stderr);
    if (mode === 'real') {
      json(await run(['open', `${BASE}/`, '--new', '-s', RO]));
      const nt = await run(['eval', 'fetch("/api/data",{method:"POST"}).then(r=>"passed").catch(()=>"blocked")', '-s', RO]);
      ck('read-only covers a new tab of the window', nt.stdout.trim() === 'blocked', nt.stdout);
      const ro = json(await run(['ls'])).find((x) => x.name === RO);
      const port = new URL(ro.cdp).port;
      const bare = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.status);
      ck('endpoint refuses requests without the token', bare === 404, String(bare));
      const web = await fetch(`${ro.cdp}/json/version`, { headers: { origin: 'https://example.com' } }).then((r) => r.status);
      ck('endpoint refuses web origins', web === 403, String(web));
      const other = (await run(['eval', 'fetch("/api/data",{method:"POST"}).then(r=>"passed").catch(()=>"blocked")', '-s', S])).stdout.trim();
      ck('guard of one window leaves the other window alone', other === 'passed', other);
    }
  } catch (e) {
    ck('suite ran to the end', false, e.message);
  } finally {
    for (const n of [S, RO]) await run(['stop', n], { allowFail: true });
    const left = (await run(['ls'])).stdout;
    ck('sessions stopped', !left.includes(S) && !left.includes(RO), left);
  }
  if (mode === 'fresh') { // no session runs now: the kept token is sent from Node
    const kf = await run(['fetch', `${BASE}/api/data`, '--token', 'keptapi'], { allowFail: true });
    ck('fetch with a kept token after stop', kf.ok && JSON.parse(kf.stdout).auth === 'Bearer test-token-1234567890' && /kept token/.test(kf.stderr), kf.stdout + kf.stderr);
    const kl = json(await run(['tokens', '--kept']));
    ck('tokens --kept lists it masked', kl.keptapi?.valid === true && !JSON.stringify(kl).includes('test-token-1234567890'), JSON.stringify(kl));
    const fg = json(await run(['tokens', '--forget', 'keptapi']));
    const gone = await run(['fetch', `${BASE}/api/data`, '--token', 'keptapi'], { allowFail: true });
    ck('tokens --forget removes it', fg.existed === true && /NO_TOKEN/.test(gone.stderr), gone.stderr);
  }
}

// Profile aliases and clone hygiene, on a made-up user data dir: no running browser needed for the alias part.
async function profileChecks() {
  const udd = path.join(TMP, 'fake-udd');
  fs.mkdirSync(path.join(udd, 'Profile 7'), { recursive: true });
  fs.writeFileSync(path.join(udd, 'Local State'), JSON.stringify({ profile: { info_cache: { 'Profile 7': { name: 'Seven', user_name: 'seven@example.com' } } } }));
  // a 144 % zoom the user set for the test site; a clone must not inherit it (it would scale shots and measurements)
  fs.writeFileSync(path.join(udd, 'Profile 7', 'Preferences'), JSON.stringify({ partition: { per_host_zoom_levels: { x: { '127.0.0.1': { zoom_level: 2.0, last_modified: '13370000000000000' } } } } }));
  ENV = { ...process.env, EDGE_PILOT_HOME: path.join(TMP, 'home-profiles'), EDGE_PILOT_USER_DATA: udd };
  const a = json(await run(['alias', 'seven', 'seven@example.com']));
  ck0('alias resolves an account to its profile folder', a.profile === 'Profile 7', JSON.stringify(a));
  const Z = `smokezoom${process.pid}`;
  try {
    const st = json(await run(['start', Z, '--mode', 'clone', '--profile', 'seven', '--browser', browser]));
    ck0('start --profile takes an alias', st.profile?.dir === 'Profile 7', JSON.stringify(st));
    await run(['open', `${BASE}/`, '-s', Z]);
    const dpr = (await run(['eval', 'devicePixelRatio', '-s', Z])).stdout.trim();
    ck0('clone drops the per-site zoom of the real profile', dpr === '1', dpr);
  } finally { await run(['stop', Z], { allowFail: true }); }
  const pr = json(await run(['profiles', '--browser', browser]));
  ck0('profiles lists the account of each profile', pr.profiles.some((p) => p.dir === 'Profile 7' && /seven@example\.com/.test(JSON.stringify(p))), JSON.stringify(pr.profiles));
  const im = await run(['import', 'imp', '--profile', 'seven', '--browser', browser], { allowFail: true });
  ck0('import seeds a persistent profile that persist lists', im.ok && JSON.stringify(json(await run(['persist']))).includes('imp'), im.stdout + im.stderr);
  const rm = json(await run(['alias', '--remove', 'seven']));
  ck0('alias --remove', rm.existed === true && !('seven' in json(await run(['alias']))), JSON.stringify(rm));
}
const ck0 = (name, cond, detail) => check(`[profiles] ${name}`, cond, detail);

// A throwaway headless browser with the bridge extension loaded, and an EDGE_PILOT_HOME of its own.
async function realBrowser() {
  const home = path.join(TMP, 'home'); const udd = path.join(TMP, 'udd');
  fs.mkdirSync(udd, { recursive: true });
  ENV = { ...process.env, EDGE_PILOT_HOME: home, EDGE_PILOT_USER_DATA: udd };
  const inst = await run(['bridge', 'install', '--browser', browser]);
  if (!inst.ok) return null;
  const st = spawnSync(process.execPath, [EDGECTL, 'doctor'], { encoding: 'utf8', env: ENV });
  const exe = JSON.parse(st.stdout).browsers[browser].exe;
  const child = spawn(exe, [`--user-data-dir=${udd}`, `--load-extension=${path.join(home, 'extension')}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-first-run', '--no-default-browser-check',
    '--headless=new', 'about:blank'], { env: ENV, stdio: 'ignore', detached: !process.platform.startsWith('win') });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const b = JSON.parse((await run(['bridge', 'status'])).stdout).connected;
    if (b.length) return child;
  }
  child.kill();
  return null;
}

let realChild = null;
try {
  await profileChecks();
  ENV = { ...process.env, EDGE_PILOT_HOME: path.join(TMP, 'home-fresh') }; // kept tokens stay out of the real home
  await suite('fresh');
  // Subagents run edgectl side by side: two sessions started at once must not share a port, folder or tab.
  const P = [1, 2].map((i) => `smokepar${i}${process.pid}`);
  const ps = (await Promise.all(P.map((n) => run(['start', n, '--mode', 'fresh', '--browser', browser])))).map(json);
  await Promise.all(P.map((n, i) => run(['open', `${BASE}/#${i}`, '-s', n])));
  const hs = await Promise.all(P.map((n) => run(['eval', 'location.hash', '-s', n])));
  check('[parallel] two sessions started at once stay apart', ps[0].port !== ps[1].port && hs.map((h) => h.stdout.trim()).join() === '#0,#1', JSON.stringify(ps.map((p) => p.port)) + hs.map((h) => h.stdout + h.stderr).join());
  await Promise.all(P.map((n) => run(['stop', n], { allowFail: true })));
  const g = json(await run(['gc']));
  check('[gc] gc runs and reports', typeof g.agentBrowserFiles === 'number' && Array.isArray(g.records) && !JSON.stringify(json(await run(['ls']))).includes('smokepar'), JSON.stringify(g));
  if (!noReal) {
    realChild = await realBrowser();
    if (realChild) {
      await suite('real');
      const st = JSON.parse((await run(['bridge', 'status'])).stdout);
      check('[bridge] status hides the control token', st.connected.length && st.connected.every((b) => !('token' in b)), JSON.stringify(st.connected));
      const rl = JSON.parse((await run(['bridge', 'reload'])).stdout);
      const back = rl.connected.find((b) => b.pid !== st.connected[0].pid);
      check('[bridge] reload restarts extension and host', rl.reloaded[0]?.sent && back && !('token' in back), JSON.stringify(rl));
    } else console.log('skip real mode (the browser did not load the bridge extension)');
  }
} finally {
  if (realChild) { try { process.kill(process.platform.startsWith('win') ? realChild.pid : -realChild.pid); } catch { realChild.kill(); } }
  server.close();
  for (const [k, v] of savedHosts) spawnSync('reg', v ? ['add', k, '/ve', '/t', 'REG_SZ', '/d', v, '/f'] : ['delete', k, '/f'], { stdio: 'ignore' });
  if (savedHosts.length) check('[bridge] the user\'s host registration is restored', savedHosts.every(([k, v]) => readHost(k) === v), JSON.stringify(savedHosts.map(([k]) => readHost(k))));
  await new Promise((r) => setTimeout(r, 1000));
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
}
