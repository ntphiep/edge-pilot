// edgectl side of the bridge to the user's real browser: install the native messaging host and the extension
// files, find connected bridges, and open a session (a scope) on one of them.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browserInfo, resolveProfile, pilotHome, slug, IS_WIN } from './platform.mjs';
import { sleep } from './cdp.mjs';

export const HOST_NAME = 'com.edge_pilot.bridge';
export const EXTENSION_ID = 'fjennnianbeejnpfdpohafaehbobfbha'; // fixed by the "key" in extension/manifest.json
const LIB = path.dirname(fileURLToPath(import.meta.url));
const EXT_SRC = path.join(LIB, '..', 'extension');
const BRIDGES = () => path.join(pilotHome(), 'bridges');
const REG = {
  edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
  chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
};

class BridgeError extends Error { constructor(code, message) { super(message); this.code = code; } }

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name); const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

export function extensionDir() { return path.join(pilotHome(), 'extension'); }

// Copy the host and the extension to ~/.edge-pilot (stable paths across plugin updates) and register the host.
export function installBridge({ browsers = ['edge', 'chrome'] } = {}) {
  const dir = path.join(pilotHome(), 'bridge');
  fs.rmSync(path.join(dir, 'lib'), { recursive: true, force: true });
  copyDir(LIB, path.join(dir, 'lib'));
  copyDir(EXT_SRC, extensionDir());
  let runner;
  if (IS_WIN) {
    runner = path.join(dir, 'host.bat');
    fs.writeFileSync(runner, `@echo off\r\n"${process.execPath}" "%~dp0lib\\bridge-host.mjs" %*\r\n`);
  } else {
    runner = path.join(dir, 'host.sh');
    fs.writeFileSync(runner, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/lib/bridge-host.mjs" "$@"\n`, { mode: 0o755 });
    fs.chmodSync(runner, 0o755);
  }
  const manifest = {
    name: HOST_NAME, description: 'edge-pilot bridge host (edgectl)', path: runner, type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  };
  const manifestFile = path.join(dir, `${HOST_NAME}.json`);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const registered = [];
  for (const name of browsers) {
    if (IS_WIN) {
      execFileSync('reg', ['add', `${REG[name]}\\${HOST_NAME}`, '/ve', '/t', 'REG_SZ', '/d', manifestFile, '/f'], { stdio: 'ignore', windowsHide: true });
      registered.push(`${REG[name]}\\${HOST_NAME}`);
    } else {
      const b = browserInfo(name);
      const target = path.join(b.data, 'NativeMessagingHosts', `${HOST_NAME}.json`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(manifest, null, 2));
      registered.push(target);
    }
  }
  return { extensionDir: extensionDir(), extensionId: EXTENSION_ID, host: runner, manifest: manifestFile, registered };
}

export function uninstallBridge({ browsers = ['edge', 'chrome'] } = {}) {
  const removed = [];
  for (const name of browsers) {
    if (IS_WIN) {
      try { execFileSync('reg', ['delete', `${REG[name]}\\${HOST_NAME}`, '/f'], { stdio: 'ignore', windowsHide: true }); removed.push(`${REG[name]}\\${HOST_NAME}`); } catch { /* not there */ }
    } else {
      const f = path.join(browserInfo(name).data, 'NativeMessagingHosts', `${HOST_NAME}.json`);
      if (fs.existsSync(f)) { fs.rmSync(f); removed.push(f); }
    }
  }
  for (const d of [path.join(pilotHome(), 'bridge'), extensionDir()]) {
    if (fs.existsSync(d)) { fs.rmSync(d, { recursive: true, force: true }); removed.push(d); }
  }
  return { removed, next: `remove "edge-pilot bridge" from the extensions page of each browser profile` };
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

async function control(b, p, body) {
  const init = { headers: { 'x-edge-pilot-token': b.token }, signal: AbortSignal.timeout(body === undefined ? 3000 : 30000) };
  if (body !== undefined) Object.assign(init, { method: 'POST', body: JSON.stringify(body) }, { headers: { ...init.headers, 'content-type': 'application/json' } });
  const r = await fetch(`http://127.0.0.1:${b.port}${p}`, init);
  const j = await r.json();
  if (!r.ok) throw new BridgeError('BRIDGE_ERROR', j.error || `bridge returned ${r.status}`);
  return j;
}

// Make every connected extension load its files again from disk (after a plugin update and bridge install), then
// wait until each one is back with a new host. An extension older than 0.5.1 has no reload: Reload it by hand once.
export async function reloadBridges({ waitMs = 20000 } = {}) {
  const before = await listBridges();
  const results = [];
  for (const b of before) {
    try { await control(b, '/edge-pilot/reload', {}); results.push({ account: b.email, pid: b.pid, sent: true }); } catch (e) {
      results.push({ account: b.email, pid: b.pid, sent: false, error: e.message,
        next: 'the running extension script predates bridge reload: click Reload on "edge-pilot bridge" in the extensions page once (a browser restart may keep the old script)' });
    }
  }
  const waiting = new Set(results.filter((r) => r.sent).map((r) => r.pid));
  let after = [];
  for (let t = 0; t <= waitMs; t += 1000) {
    after = await listBridges();
    if ([...waiting].every((pid) => !after.some((x) => x.pid === pid)) && after.length >= before.length) break;
    await sleep(1000);
  }
  return { reloaded: results, connected: after.map(({ token, ...x }) => x) };
}

// Bridges whose host answers. A record is removed only when its host process is gone; a busy host is skipped.
export async function listBridges() {
  if (!fs.existsSync(BRIDGES())) return [];
  const out = [];
  for (const f of fs.readdirSync(BRIDGES()).filter((x) => x.endsWith('.json'))) {
    const file = path.join(BRIDGES(), f);
    let r; try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!pidAlive(r.pid)) { fs.rmSync(file, { force: true }); continue; }
    try {
      const live = await control(r, '/edge-pilot/info');
      if (live.pid === r.pid) out.push(live);
    } catch { /* busy or not ready */ }
  }
  return out;
}

// The bridge of a profile: by signed-in account, by the profile folder a previous match stored, or by id.
export function matchBridge(bridges, browser, want, profile) {
  const mine = bridges.filter((b) => b.browser === browser);
  if (!want) return mine.length === 1 ? mine[0] : (mine.length ? 'ambiguous' : null);
  const account = (profile?.account || (String(want).includes('@') ? want : '')).toLowerCase();
  return (account && mine.find((b) => b.email && b.email.toLowerCase() === account))
    || (profile && mine.find((b) => b.profileDir === profile.dir))
    || mine.find((b) => b.profileId === want) || null;
}

export function bridgeSetupHelp(browser = 'edge') {
  const page = browser === 'chrome' ? 'chrome://extensions' : 'edge://extensions';
  return [
    `No edge-pilot bridge is connected for this ${browser} profile. One-time setup per browser profile:`,
    '  edgectl bridge install',
    `  then in that profile open ${page}, turn on Developer mode, click "Load unpacked" and pick ${extensionDir()}`,
    'The bridge connects whenever that profile is open; check with: edgectl bridge status',
  ].join('\n');
}

// Find (or wait for) the bridge of a profile. When the profile is not open, open it in the user's browser.
export async function findBridge({ browser = 'edge', profile: want, launch = true, waitMs = 30000 } = {}) {
  const b = browserInfo(browser);
  let profile = null;
  if (want) { try { profile = resolveProfile(b.data, want); } catch { /* not a local profile name */ } }
  let hit = matchBridge(await listBridges(), b.name, want, profile);
  if (hit === 'ambiguous') {
    const list = (await listBridges()).filter((x) => x.browser === b.name).map((x) => `  ${x.email || '(no account)'} | ${x.profileId}`).join('\n');
    throw new BridgeError('AMBIGUOUS', `several ${b.name} profiles are connected; pass --profile <account>:\n${list}`);
  }
  let marker = null;
  if (!hit && launch && b.exe && (!want || profile)) {
    // Open the profile with a marker tab: the bridge that sees the marker belongs to this profile, even when the
    // profile has no signed-in account. The marker's window becomes the session window when it holds nothing else.
    marker = `about:blank#edge-pilot-${Date.now()}`;
    const args = profile ? [`--profile-directory=${profile.dir}`, marker] : [marker];
    if (process.env.EDGE_PILOT_USER_DATA) args.unshift(`--user-data-dir=${b.data}`); // a non-default browser instance
    const child = spawn(b.exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {}); child.unref();
    for (let t = 0; t < waitMs && !hit; t += 500) {
      await sleep(500);
      for (const x of (await listBridges()).filter((y) => y.browser === b.name)) {
        if ((await control(x, `/edge-pilot/has?url=${encodeURIComponent(marker)}`).catch(() => ({}))).found) { hit = x; break; }
      }
    }
    if (hit && profile) hit = await control(hit, '/edge-pilot/label', { profileDir: profile.dir }).catch(() => hit);
  }
  if (!hit) {
    const note = marker ? `\n(a blank tab ${marker} was opened in that profile; it can be closed)` : '';
    throw new BridgeError('NO_BRIDGE', bridgeSetupHelp(b.name) + note);
  }
  return { bridge: hit, profile, marker };
}

export async function openScope(bridge, { name, allTabs = false, url, adoptUrl, state }) {
  return control(bridge, '/edge-pilot/scope', { name: slug(name), all: allTabs, url, adoptUrl, state });
}

export async function closeScope(bridge, name) {
  return control(bridge, '/edge-pilot/scope/close', { name: slug(name) });
}

// Browser-enforced read-only mode for a scope (declarativeNetRequest rules in the extension).
export async function readonlyScope(bridge, name, allow = []) {
  return control(bridge, '/edge-pilot/readonly', { name: slug(name), allow });
}
