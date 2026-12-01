# edge-pilot

Claude Code plugin that lets Claude drive Microsoft Edge (or Chrome) with your real logins, on Windows, Linux and macOS. It ships:

- `edgectl`, a dependency-free Node CLI (on the Bash tool's PATH while the plugin is enabled): sessions on a clone of a real profile, on a persistent automation profile, or on the user's running browser itself (real mode, through the bundled bridge extension); token capture (kept across sessions on request), in-page `fetch`, profile aliases, network recording, screenshots, PDF, downloads, cookies, and a read-only guard;
- the `edge-pilot:browser` skill, which tells Claude when to use which method, the safety rules, and recipes for Outlook, Teams, SharePoint/OneDrive (files, lists, Excel for the web), Jira/Confluence, Power BI, Business Central, Travel Compositor, WhatsApp Web, Power Automate and Facebook.

UI work (snapshot, click, fill) goes through [agent-browser](https://www.npmjs.com/package/agent-browser) attached to the same browser via `edgectl ab ...`.

## Requirements

| | |
|---|---|
| Node.js | 22 or newer (`edgectl` uses the built-in WebSocket) |
| Browser | Microsoft Edge (default) or Google Chrome |
| Optional | `npm i -g agent-browser` for `edgectl ab` |

## Install

```bash
claude plugin marketplace add ntphiep/edge-pilot
claude plugin install edge-pilot@edge-pilot
```

With a read-only deploy key and an SSH host alias (as set up on the Windows machine), add the marketplace by its SSH URL instead: `claude plugin marketplace add git@github-edge-pilot:ntphiep/edge-pilot.git`. Update later with `claude plugin marketplace update edge-pilot` and `claude plugin update edge-pilot@edge-pilot`.

Then, in a new Claude Code session: `edgectl doctor`.

## Quick start

```bash
edgectl profiles                                   # real profiles and their accounts
edgectl start work --profile you@company.com       # headless session with that profile's logins
edgectl token --url https://outlook.office.com/mail/ --match 'outlook\.(office\.com|cloud\.microsoft)/.*(/api/|service\.svc)' --save outlook
edgectl fetch 'https://outlook.office.com/api/v2.0/me/mailfolders?$top=5' --token outlook
edgectl ab snapshot -i
edgectl stop work
```

### Real mode: drive the running browser

The bridge extension lets edgectl work in a window of the user's own Edge profile, with every login it has (MFA and SSO included). Set it up once:

```bash
edgectl bridge install --open
# in each Edge profile: edge://extensions, Developer mode on, "Load unpacked", pick ~/.edge-pilot/extension
edgectl start s1 --mode real --profile you@company.com
```

### Windows: one-time login

Edge on Windows encrypts cookies with app-bound encryption, so a copied profile starts logged out. With the bridge extension loaded in that profile, `edgectl start s1 --profile you@company.com` runs headless and copies the profile's cookies through the bridge, with nothing on screen. Without the bridge, use real mode above, or create a headless persistent automation profile once per account:

```powershell
edgectl login work --for "Profile 1" --url https://outlook.office.com/mail/
# log in inside the window (MFA, "stay signed in"), then
edgectl stop work
```

From then on `edgectl start s1 --profile "Profile 1"` opens that profile, exactly as on Linux.

## Layout

| Path | Content |
|---|---|
| `.claude-plugin/marketplace.json` | Marketplace with one plugin |
| `plugins/edge-pilot/bin/edgectl` | CLI entry (`edgectl.ps1` for PowerShell, `edgectl.cmd` for cmd) |
| `plugins/edge-pilot/lib/` | CDP client, sessions, read-only guard, commands, bridge host |
| `plugins/edge-pilot/extension/` | Bridge extension for real mode (Manifest V3, chrome.debugger) |
| `plugins/edge-pilot/skills/browser/` | Skill, command reference, session guide, recipes |
| `docs/architecture.drawio` | Architecture diagram (PNG export `docs/architecture.png`, logo sources `docs/logos/SOURCES.md`) |
| `tests/smoke.mjs` | End-to-end test against a local site, in fresh mode and in real mode: `node tests/smoke.mjs` |
| `.github/workflows/smoke.yml` | GitHub Actions: `tests/smoke.mjs` with Edge and Chrome on Windows, Ubuntu and macOS, on every push and weekly |
| `tests/live.mjs` | Checks each profile with a connected bridge: a headless clone opens Outlook (or Google Account for a Gmail profile) and must not land on a login page: `node tests/live.mjs` |
