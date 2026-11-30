// Live check of the everyday path on this machine: for every browser profile with an account,
// start a headless clone with that profile's cookies, open a page that needs the account, and check it is not a
// login page. Uses real accounts and sends no form; run it by hand: node tests/live.mjs
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const EDGECTL = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'plugins', 'edge-pilot', 'bin', 'edgectl');
const ctl = (...a) => execFileSync(process.execPath, [EDGECTL, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// signed in when the page settles on the app host; a login page lives on another host
const PAGES = [
  { match: /@gmail\.com$/, url: 'https://myaccount.google.com/', ok: /^myaccount\.google\.com$/ },
  { match: /./, url: 'https://outlook.office.com/mail/', ok: /^outlook\.cloud\.microsoft$/ },
];

let failures = 0;
// Windows clones get their cookies through the bridge, so only profiles with a connected bridge count there;
// Linux and macOS clones decrypt the copied cookies themselves, so every profile with an account counts.
const accounts = process.platform === 'win32'
  ? JSON.parse(ctl('bridge', 'status')).connected.map((b) => b.email)
  : JSON.parse(ctl('profiles')).profiles.map((p) => p.account);
for (const [i, email] of accounts.filter(Boolean).entries()) {
  const page = PAGES.find((p) => p.match.test(email));
  const name = `live${process.pid}n${i}`;
  const t0 = Date.now();
  let host = '';
  try {
    ctl('start', name, '--profile', email, '--url', page.url);
    // Outlook always leaves its first host (for the app or a login host); Google stays on it when signed in
    const leave = page.url.includes('outlook') ? ` && location.host !== '${new URL(page.url).host}'` : '';
    try { ctl('wait', `document.readyState === 'complete'${leave}`, '--stable', '4', '--timeout', '30', '-s', name); } catch { /* report where it stayed */ }
    host = ctl('eval', 'location.host', '-s', name);
  } catch (e) { host = `error: ${(e.stderr || e.message).split('\n')[0]}`; }
  finally { try { ctl('stop', name); } catch { /* already gone */ } }
  const ok = page.ok.test(host);
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${email} ${page.url} -> ${host} (${Date.now() - t0} ms)`);
}
console.log(failures ? `${failures} profile(s) not signed in` : 'all profiles signed in');
process.exit(failures ? 1 : 0);
