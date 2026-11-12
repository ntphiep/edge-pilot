// End-to-end smoke test of edgectl against a local test site. Needs Edge (or EDGE_PILOT_BROWSER_EXE) and Node 22+.
// Usage: node tests/smoke.mjs [--browser chrome]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EDGECTL = path.join(ROOT, 'plugins', 'edge-pilot', 'bin', 'edgectl');
const browser = process.argv.includes('--browser') ? process.argv[process.argv.indexOf('--browser') + 1] : 'edge';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-pilot-smoke-'));
const S = `smoke${process.pid}`;
const RO = `smokero${process.pid}`;

const PAGE = `<!doctype html><title>Smoke</title><h1 id="h">hello</h1>
<a id="dl" href="/file.txt" download>download</a>
<script>fetch('/api/data', { headers: { Authorization: 'Bearer test-token-1234567890' } });</script>`;

const server = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.setHeader('set-cookie', 'sid=abc; Path=/'); return res.end(PAGE); }
  if (req.url === '/api/data') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, auth: req.headers.authorization || null, method: req.method })); }
  if (req.url === '/file.txt') { res.setHeader('content-disposition', 'attachment; filename="file.txt"'); return res.end('file body'); }
  res.statusCode = 404; res.end('no');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

function run(args, { allowFail = false } = {}) {
  // async server in this process: run edgectl in a child and wait without blocking the event loop
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile(process.execPath, [EDGECTL, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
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

try {
  const st = json(await run(['start', S, '--mode', 'fresh', '--browser', browser]));
  check('start fresh session', st.port > 0, JSON.stringify(st));
  const op = json(await run(['open', `${BASE}/`, '-s', S]));
  check('open page', op.title === 'Smoke', JSON.stringify(op));
  check('eval', (await run(['eval', 'document.getElementById("h").textContent', '-s', S])).stdout.trim() === 'hello');
  const tk = json(await run(['token', '--url', `${BASE}/`, '--match', '/api/data', '--save', 'api', '-s', S, '--timeout', '20']));
  check('token capture', tk.key === 'api' && tk.headers.authorization.startsWith('Bearer tes'), JSON.stringify(tk));
  const f = await run(['fetch', `${BASE}/api/data`, '--token', 'api', '-s', S]);
  check('fetch with token', JSON.parse(f.stdout).auth === 'Bearer test-token-1234567890', f.stdout);
  const fp = await run(['fetch', `${BASE}/api/data`, '-d', 'x', '-s', S]);
  check('fetch POST', JSON.parse(fp.stdout).method === 'POST', fp.stdout);
  const ck = json(await run(['cookies', '-s', S]));
  check('cookies', ck.some((c) => c.name === 'sid'), JSON.stringify(ck));
  const nt = await run(['net', '--url', `${BASE}/`, '--seconds', '3', '--match', 'api/data', '-s', S]);
  check('net records API call', nt.stdout.includes('/api/data'), nt.stdout);
  const shot = json(await run(['shot', path.join(TMP, 'a.png'), '--full', '-s', S]));
  check('screenshot', fs.statSync(shot.out).size > 1000);
  const pdf = json(await run(['pdf', path.join(TMP, 'a.pdf'), '-s', S]));
  check('pdf', fs.readFileSync(pdf.out).subarray(0, 4).toString() === '%PDF');
  const dl = json(await run(['download', '--click', '#dl', '--dir', TMP, '-s', S, '--timeout', '30']));
  check('download by click', fs.readFileSync(dl.out, 'utf8') === 'file body', JSON.stringify(dl));
  const ab = spawnSync(process.execPath, [EDGECTL, 'doctor'], { encoding: 'utf8' });
  if (/agent-browser \d/.test(ab.stdout)) {
    const snap = await run(['ab', '-s', S, 'snapshot', '-i']);
    check('agent-browser snapshot on session', snap.stdout.includes('download'), snap.stdout + snap.stderr);
  } else console.log('skip agent-browser (not installed)');

  json(await run(['start', RO, '--mode', 'fresh', '--readonly', '--browser', browser]));
  await run(['open', `${BASE}/`, '-s', RO]);
  const post = await run(['eval', 'fetch("/api/data",{method:"POST"}).then(r=>"passed").catch(()=>"blocked")', '-s', RO]);
  check('read-only guard blocks POST', post.stdout.trim() === 'blocked', post.stdout);
  const get = await run(['eval', 'fetch("/api/data").then(r=>r.status)', '-s', RO]);
  check('read-only guard lets GET through', get.stdout.trim() === '200', get.stdout);
  const fr = await run(['fetch', `${BASE}/api/data`, '-d', 'x', '-s', RO], { allowFail: true });
  check('read-only fetch POST refused', /READONLY/.test(fr.stderr), fr.stderr);
} finally {
  for (const n of [S, RO]) await run(['stop', n], { allowFail: true });
  const left = (await run(['ls'])).stdout;
  check('sessions stopped', !left.includes(S) && !left.includes(RO), left);
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
  process.exit(failures ? 1 : 0);
}
