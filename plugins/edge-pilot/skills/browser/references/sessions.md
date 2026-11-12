# Sessions, logins and scripts

## Session modes

| Mode | Login state | Lifetime | Use |
|---|---|---|---|
| `clone` | Copy of a real profile (cookies, local and session storage, preferences) in a temp folder | Deleted by `stop` | Linux and macOS: works while the user's Edge is open, never touches the real profile |
| `persist` | Dedicated profile in `~/.edge-pilot/profiles/NAME`, logged in once by the user | Kept | Windows; or any machine where a stable automation login is wanted |
| `fresh` | Empty profile | Deleted by `stop` | Public sites, tests |

`--mode auto` (default) clones, except where a clone cannot carry cookies (Windows app-bound encryption, or a cookie file locked by the running browser): then it opens the persistent profile linked to that real profile, or fails with `APP_BOUND` / `SOURCE_LOCKED` and the exact setup command.

### Windows: why a clone is logged out

Edge and Chrome on Windows (Chromium 127 and later) encrypt cookies with an app-bound key kept in `Local State` (`os_crypt.app_bound_encrypted_key`); cookie values start with `v20` ([Google Security Blog](https://security.googleblog.com/2024/07/improving-security-of-chrome-cookies-on.html)). A browser started on a copied user data dir cannot decrypt them and starts logged out; this was tested on Edge 157, in the desktop session and over SSH. Chromium 136 and later also ignore `--remote-debugging-port` on the default user data dir ([Chrome blog](https://developer.chrome.com/blog/remote-debugging-port)), so the real profile cannot be driven directly. The supported path is a persistent automation profile:

```bash
edgectl login work --for "Profile 1" --url https://outlook.office.com/mail/
# the user logs in inside the window (MFA, "stay signed in"), then:
edgectl stop work
edgectl start s1 --profile "Profile 1"      # opens persistent profile "work" automatically
```

Cookies written by that persistent profile survive restarts (`stop` closes the browser gracefully so they are flushed). When a site logs the profile out later, run the same `login` command again.

On Windows a headless browser is created through WMI (`Win32_Process.Create`), so it does not die with the terminal, SSH session or agent runner that started it; `edgectl stop` ends it.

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
| `~/.edge-pilot/profiles/NAME/` | Persistent profile; delete the folder to forget its login |
| `<tmp>/edge-pilot-clone-*` | Clone and fresh user data dirs, deleted by `stop` or `gc` |
