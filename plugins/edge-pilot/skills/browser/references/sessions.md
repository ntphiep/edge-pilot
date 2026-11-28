# Sessions, logins and scripts

## Session modes

| Mode | Login state | Lifetime | Use |
|---|---|---|---|
| `clone` | Copy of a real profile (cookies, local and session storage, preferences) in a temp folder | Deleted by `stop` | Linux and macOS: works while the user's Edge is open, never touches the real profile |
| `persist` | Dedicated profile in `~/.edge-pilot/profiles/NAME`, logged in once by the user | Kept | Windows; or any machine where a stable automation login is wanted |
| `fresh` | Empty profile | Deleted by `stop` | Public sites, tests |
| `real` | The user's running browser profile itself, through the bridge extension | `stop` closes the session window | Any machine, Windows above all: every login of that profile, MFA and SSO included, with no copy and no login step |

`--mode auto` (default) clones. On Windows, where a copied profile cannot decrypt its cookies, it clones everything except the cookies and copies the cookies of the running profile through its bridge extension (read with `chrome.cookies`: no window, no tab, no debugging bar); the session stays headless and the output reports `cookiesCopied`. Without a connected bridge it opens the persistent profile linked to that real profile, or fails with `APP_BOUND` and both setup options. A cookie file locked by the running browser leads to the linked persistent profile, else the same headless clone with cookies copied through the bridge, else `SOURCE_LOCKED`. Every clone drops the per-site and default zoom of the real profile (`partition.per_host_zoom_levels` and `partition.default_zoom_level` in `Preferences`), so screenshots and measurements come out at 100 %.

On Linux, Edge and Chrome read the cookie key from the desktop keyring (KWallet, GNOME keyring) over the session D-Bus and choose the keyring by `XDG_CURRENT_DESKTOP` and `KDE_SESSION_VERSION`. A shell opened by ssh or cron has none of these, and a clone then starts with no cookies (tested on KDE Plasma: 0 cookies without the variables, 1435 with them). `start` takes the bus socket `$XDG_RUNTIME_DIR/bus` and the desktop variables of the graphical session (`systemctl --user show-environment`) for every variable that is unset. With no desktop login there is no bus: the session starts with a warning; use `--arg --password-store=kwallet5` (KDE) or `gnome-libsecret` (GNOME), or a persistent profile.

Pick the mode by the task: `real` when the work needs the user's own logins right now or a page the user already has open; `clone` or `persist` for long, silent or parallel background work that must not open windows on the user's screen.

### Windows: why a clone is logged out

Edge and Chrome on Windows (Chromium 127 and later) encrypt cookies with an app-bound key kept in `Local State` (`os_crypt.app_bound_encrypted_key`); cookie values start with `v20` ([Google Security Blog](https://security.googleblog.com/2024/07/improving-security-of-chrome-cookies-on.html)). A browser started on a copied user data dir cannot decrypt them and starts logged out; this was tested on Edge 157, in the desktop session and over SSH. Chromium 136 and later also ignore `--remote-debugging-port` on the default user data dir ([Chrome blog](https://developer.chrome.com/blog/remote-debugging-port)), so the real profile cannot be opened with a DevTools port. Three supported paths remain: auto mode with the bridge extension loaded (headless clone plus the running profile's cookies, the default), real mode through the bridge extension (next section), or a headless persistent automation profile:

```bash
edgectl login work --for "Profile 1" --url https://outlook.office.com/mail/
# the user logs in inside the window (MFA, "stay signed in"), then:
edgectl stop work
edgectl start s1 --profile "Profile 1"      # opens persistent profile "work" automatically
```

Cookies written by that persistent profile survive restarts (`stop` closes the browser gracefully so they are flushed). When a site logs the profile out later, run the same `login` command again.

On Windows a headless browser is created through WMI (`Win32_Process.Create`), so it does not die with the terminal, SSH session or agent runner that started it; `edgectl stop` ends it.

## Real mode: the bridge extension

The extension `edge-pilot bridge` (folder `extension/` of the plugin) runs inside the user's browser profile and executes Chrome DevTools Protocol commands with the [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger) API. The browser starts its native messaging host (`lib/bridge-host.mjs`, [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)) as soon as the profile opens; the host serves a local endpoint that edgectl, agent-browser and Playwright use like a DevTools port.

One-time setup per machine, then per browser profile:

```bash
edgectl bridge install --open
# in the profile: edge://extensions, Developer mode on, "Load unpacked", pick ~/.edge-pilot/extension
edgectl bridge status                       # the profile's account appears under "connected"
edgectl start s1 --mode real --profile me@company.com
```

- Each real-mode session opens its own window of that profile and sees only the tabs of that window; `stop` closes it. `--all-tabs` instead reaches every tab of the profile and `stop` closes nothing.
- If the profile is not open, `start --mode real` opens it in the user's browser and waits up to 30 s for the bridge.
- While a tab is driven, the browser normally shows a bar saying that "edge-pilot bridge" started debugging it. Clicking Cancel on that bar detaches the session from the tab.
- Everything edgectl offers works in real mode: `open`, `eval`, `fetch`, `token` (workers included), `net`, `shot`, `pdf`, `cookies`, `download`, `ab`, `--readonly`, and Playwright `connect_over_cdp` (with the URL `edgectl cdp` prints).
- `--readonly` in real mode is enforced by the browser itself (declarativeNetRequest rules of the extension) in every tab of the session window, new tabs included. Requests of service workers, which belong to no tab, are not covered in a window session. With `--all-tabs` the rules cover the whole profile, the user's own browsing included.
- The local endpoints need a token that is part of the session's CDP URL, and refuse any request that carries an Origin header (web pages, other extensions).
- Not available: the `Browser` domain (except version and downloads), creating browser contexts, clearing cookies, and pages the extension may not touch (`edge://`, other extensions, the Web Store).
- Downloads started by a tab of the session land in the browser's download folder first and are then moved to `--dir`; downloads of the user's other tabs are left alone. If the browser asks where to save each file, that dialog appears.
- The extension needs Developer mode because it is not published in a store. After a plugin update run `edgectl bridge install` then `edgectl bridge reload`: the extension loads its new files and its host restarts, with no click (an extension older than 0.5.1 needs one click on Reload first).

### Profile data that some sites need

The default clone copies `Cookies`, `Network`, `Local Storage`, `Session Storage`, `Preferences`, `Secure Preferences` and the root `Local State`. Sites that keep their login in IndexedDB need more:

```bash
edgectl start wa --profile Default --include IndexedDB --include "Service Worker"   # WhatsApp Web
edgectl start big --profile Default --full                                          # everything except caches
```

## Several accounts at once

Each session is its own browser process with its own port, so sessions for different profiles run side by side:

```bash
edgectl start client --profile shared@client.com
edgectl start own --profile me@company.com
edgectl -s client fetch ...
edgectl -s own fetch ...
```

One persistent profile can be open in only one session; a second `start` on it fails with `PROFILE_BUSY` and names the session to reuse.

## Read-only guard

`edgectl start NAME --readonly` starts a background guard attached to every page, iframe and worker of that browser. It fails every request whose method is not GET, HEAD or OPTIONS (logged to `~/.edge-pilot/sessions/NAME.guard.log`), whoever sends it. Read-only POST endpoints are allowed by regex:

```bash
edgectl start jira --profile me@company.com --readonly --allow '/rest/api/3/search/jql$'
```

The guard does not stop GET requests that change state on badly designed servers, and it does not stop UI side effects that happen through GET (for example a mail opened in the Outlook UI). Reading through the API remains the rule.

## Scripts on the same browser

`edgectl cdp` prints the CDP URL. Python (Playwright):

```python
import json, os, subprocess
from playwright.sync_api import sync_playwright

# edgectl is a .cmd shim on Windows, hence shell=True there
cdp = json.loads(subprocess.check_output(["edgectl", "cdp", "work"], shell=os.name == "nt"))["cdp"]
with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(cdp)
    ctx = browser.contexts[0]              # the default context holds the profile's cookies
    page = ctx.new_page()
    page.goto("https://example.com", wait_until="domcontentloaded")
    print(page.title())
    page.close()                            # do not call browser.close(): it would end the session
```

Node (playwright-core, no browser download needed):

```js
import { chromium } from 'playwright-core';
const browser = await chromium.connectOverCDP(process.env.CDP);   // CDP=$(edgectl cdp work | jq -r .cdp)
const page = await browser.contexts()[0].newPage();
```

Token capture inside a script follows the same pattern as `edgectl token`: register `page.on("request")` before `goto`, keep the first matching `authorization` header, then call the API with `page.evaluate(fetch(...))` so the request runs on the app's origin.

## Files and cleanup

| Path | Content |
|---|---|
| `~/.edge-pilot/sessions/NAME.json` | Session record (pid, port, user data dir, current tab) |
| `~/.edge-pilot/sessions/NAME.tokens.json` | Captured headers, mode 600, deleted by `stop` |
| `~/.edge-pilot/tokens.json` | Tokens captured with `token --keep`, mode 600, kept after `stop`; expired ones are dropped on the next write, `tokens --forget KEY` deletes one |
| `~/.edge-pilot/aliases.json` | Profile aliases from `edgectl alias` |
| `~/.edge-pilot/profiles/NAME/` | Persistent profile; delete the folder to forget its login |
| `<tmp>/edge-pilot-clone-*` | Clone and fresh user data dirs, deleted by `stop` or `gc` |
| `~/.edge-pilot/extension/` | The bridge extension to load with "Load unpacked" |
| `~/.edge-pilot/bridge/` | Native messaging host and its manifest |
| `~/.edge-pilot/bridges/PROFILE_ID.json` | One record per connected browser profile (control port, account), removed when the profile closes |
