// Where the browser binary and its user data live on Windows, Linux and macOS.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

const HOME = os.homedir();
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const PF = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.ProgramW6432].filter(Boolean);

const BROWSERS = {
  edge: {
    win: { exe: [...PF.map((p) => path.join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
      path.join(LOCAL, 'Microsoft', 'Edge', 'Application', 'msedge.exe')], data: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data') },
    mac: { exe: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'], data: path.join(HOME, 'Library', 'Application Support', 'Microsoft Edge') },
    linux: { exe: ['microsoft-edge', 'microsoft-edge-stable', '/opt/microsoft/msedge/msedge'], data: path.join(HOME, '.config', 'microsoft-edge') },
  },
  chrome: {
    win: { exe: [...PF.map((p) => path.join(p, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      path.join(LOCAL, 'Google', 'Chrome', 'Application', 'chrome.exe')], data: path.join(LOCAL, 'Google', 'Chrome', 'User Data') },
    mac: { exe: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'], data: path.join(HOME, 'Library', 'Application Support', 'Google', 'Chrome') },
    linux: { exe: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'], data: path.join(HOME, '.config', 'google-chrome') },
  },
};

function osKey() {
  return IS_WIN ? 'win' : IS_MAC ? 'mac' : 'linux';
}

function which(cmd) {
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd) ? cmd : null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(dir, cmd);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function browserInfo(name = 'edge') {
  const b = BROWSERS[name];
  if (!b) throw new Error(`unknown browser "${name}" (use edge or chrome)`);
  const o = b[osKey()];
  const envExe = process.env.EDGE_PILOT_BROWSER_EXE;
  const exe = envExe || o.exe.map(which).find(Boolean) || null;
  // Chromium keeps its profiles apart from Google Chrome
  const chromium = name === 'chrome' && osKey() === 'linux' && exe && /chromium/.test(path.basename(exe));
  const data = process.env.EDGE_PILOT_USER_DATA || (chromium ? path.join(HOME, '.config', 'chromium') : o.data);
  return { name, exe, data };
}

export function browserVersion(exe) {
  if (!exe) return null;
  try {
    if (IS_WIN) {
      // Edge and Chrome keep each installed version in a folder named after it next to the exe; reading it is
      // instant, while asking PowerShell costs about 0.4 s.
      const v = fs.readdirSync(path.dirname(exe)).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
      if (v) return v;
      const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' });
      return out.trim();
    }
    return execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// Profiles of a user data dir, with the signed-in account read from "Local State".
export function listProfiles(dataDir) {
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(path.join(dataDir, 'Local State'), 'utf8')).profile?.info_cache || {};
  } catch { /* no Local State yet */ }
  const dirs = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((d) => !/^(Guest|System) Profile$/.test(d) && fs.existsSync(path.join(dataDir, d, 'Preferences')))
    : [];
  return dirs.map((dir) => ({
    dir,
    name: cache[dir]?.name || '',
    account: cache[dir]?.user_name || '',
  }));
}

// Short names for profiles (edgectl alias), so commands and transcripts need no email: ~/.edge-pilot/aliases.json.
export const aliasesFile = () => path.join(pilotHome(), 'aliases.json');
export function loadAliases() {
  try { return JSON.parse(fs.readFileSync(aliasesFile(), 'utf8')); } catch { return {}; }
}

// Accept an alias, a profile directory ("Profile 1"), a display name or an account email.
export function resolveProfile(dataDir, want) {
  const all = listProfiles(dataDir);
  if (!want) return all.find((p) => p.dir === 'Default') || all[0];
  want = loadAliases()[String(want).toLowerCase()] || want;
  const w = want.toLowerCase();
  const hit = all.find((p) => p.dir.toLowerCase() === w)
    || all.find((p) => p.account.toLowerCase() === w)
    || all.find((p) => p.name.toLowerCase() === w)
    || all.filter((p) => p.account.toLowerCase().includes(w) || p.name.toLowerCase().includes(w));
  if (Array.isArray(hit)) {
    if (hit.length === 1) return hit[0];
    const list = all.map((p) => `  ${p.dir} | ${p.name} | ${p.account}`).join('\n');
    throw new Error(`profile "${want}" ${hit.length ? 'is ambiguous' : 'not found'}; profiles in ${dataDir}:\n${list}`);
  }
  return hit;
}

export function pilotHome() {
  return process.env.EDGE_PILOT_HOME || path.join(HOME, '.edge-pilot');
}

export function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
}
