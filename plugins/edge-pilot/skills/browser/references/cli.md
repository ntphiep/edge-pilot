# edgectl command reference

All commands print JSON on stdout (except `fetch`, which prints the response body, and `ab`, which prints agent-browser output). Errors print `{"error": "...", "code": "..."}` on stderr and exit 1. `-s NAME` (or `--session NAME`) picks the session; without it the only running session is used.

## Sessions

| Command | What it does |
|---|---|
| `doctor` | Browser paths and versions, real profiles, agent-browser version, sessions, persistent profiles, aliases. On Linux also the session D-Bus (needed to decrypt cloned cookies) and whether AppArmor restricts user namespaces |
| `profiles [--browser chrome]` | Real profiles: `dir` ("Default", "Profile 1"), display `name`, signed-in `account` |
| `alias [NAME PROFILE] [--remove NAME]` | Short name for a profile, stored in `~/.edge-pilot/aliases.json` and accepted by every `--profile` and `--for`, so commands carry no email. Without arguments: list the aliases |
| `start [NAME] [options]` | Launch a session (see below). Re-running with the name of a live session returns it (`"reused": true`) |
| `ls` | Sessions with `alive`, mode, profile, CDP URL |
| `stop [NAME] \| --all` | Clones and fresh sessions: kill the browser and delete the folder (under 1 s). Persistent profiles: close the browser gracefully (flushes their cookies), then kill leftovers |
| `gc` | Remove records of dead sessions, clone folders older than 1 hour that no live session owns, and files of agent-browser daemons that are gone |
| `cdp [NAME]` | CDP HTTP URL, port, WebSocket URL, and the connect line for Playwright and agent-browser |
| `login NAME [--for PROFILE] [--url URL]` | Open a headed window on the persistent profile NAME so the user can log in. `--for` links it to a real profile, so `start --profile PROFILE` picks it (Windows) |
| `import NAME --profile PROFILE [--full]` | Copy a real profile into persistent profile NAME (the browser must be closed; on Windows cookies do not carry over) |
| `persist` | Persistent profiles and what they are linked to |
| `bridge install [--browser edge\|chrome] [--open]` | Copy the bridge extension to `~/.edge-pilot/extension` and register its native messaging host (registry on Windows, `NativeMessagingHosts` folder elsewhere). `--open` opens the extensions page. The user then loads the extension once per profile |
| `bridge status` | Connected browser profiles (account, browser version, open scopes); the control token is left out, and `next` appears when the extension or host is older than edgectl |
| `bridge reload` | Make each connected extension load its files again from disk and wait for its new host; run after a plugin update and `bridge install`. An extension older than 0.5.1 cannot reload itself: Reload it by hand once |
| `bridge uninstall` | Remove the host registration and the copied files; the extension is removed from the extensions page by hand |

`start` options:

| Option | Meaning |
|---|---|
| `--profile P` | Real profile by alias, dir, account email or display name (partial match allowed when unique). Default: `Default` |
| `--mode auto\|clone\|persist\|fresh\|real` | `auto` (default): clone. On Windows, and wherever the running browser locks the cookie file, a headless clone whose cookies are copied from the running profile through its bridge; else the linked persistent profile. Nothing opens on screen. Clones never inherit the profile's per-site zoom. `real`: a new window of the user's running browser through the bridge extension |
| `--all-tabs` | With `--mode real`: the session reaches every tab of that profile instead of its own window (to work on a tab the user already opened) |
| `--persist NAME` | Use persistent profile NAME (`~/.edge-pilot/profiles/NAME`) |
| `--headed` | Show the window (login, debugging). Default headless |
| `--readonly [--allow RE]...` | Start the guard that fails non-GET requests except URLs matching an `--allow` regex. Log: `~/.edge-pilot/sessions/NAME.guard.log`. In real mode the browser enforces it (extension rules, no log), and `--allow` must be a regex the browser accepts (RE2) |
| `--url URL` | First page |
| `--include ENTRY` | Extra profile entries to clone, comma separated or repeated (`IndexedDB`, `"Service Worker"`) |
| `--full` | Clone the whole profile except caches, history and extensions |
| `--browser edge\|chrome` | Default edge |
| `--port N` | Fixed DevTools port (default: a free one) |
| `--arg FLAG` | Extra browser flag, repeatable |
| `--ua STRING\|keep` | User agent. Headless default: the desktop UA of the installed version |
| `--window-size W,H` | Window size |

A clone or fresh session unused for 60 minutes is stopped by the next edgectl call (its folder holds a copy of the profile's cookies); `EDGE_PILOT_IDLE_MINUTES` changes the limit, `0` turns it off. Persistent, real-mode and headed sessions are never stopped this way.

Environment: `EDGE_PILOT_HOME` (default `~/.edge-pilot`), `EDGE_PILOT_BROWSER_EXE`, `EDGE_PILOT_USER_DATA`. On Linux, in a shell from ssh or cron, `start` points `DBUS_SESSION_BUS_ADDRESS` at `$XDG_RUNTIME_DIR/bus` (default `/run/user/<uid>/bus`) and takes `XDG_CURRENT_DESKTOP`, `KDE_SESSION_VERSION` and the other desktop variables from `systemctl --user show-environment`: without them the browser cannot pick the desktop keyring and cloned cookies stay encrypted. Without a desktop login, pass `--arg --password-store=kwallet5` (KDE) or `gnome-libsecret` (GNOME), or use a persistent profile. When the browser does not start and `doctor` shows `apparmorRestrictsUserns: true`, add `--arg --no-sandbox`.

## Tabs and pages

Commands act on the session's current tab: the last tab edgectl or `ab` used. `--tab T` picks another (id prefix from `tabs`, index, or URL substring); `--new` opens a new tab and makes it current.

| Command | What it does |
|---|---|
| `tabs` | `[{i, id, current, title, url}]` |
| `open URL [--new] [--wait load\|domcontentloaded\|none\|MS]` | Navigate; prints final url and title. A failed page load is retried once when the host answers a TLS handshake from this machine, otherwise the error is `NETWORK` |
| `close-tab [--tab T]` | Close a tab |
| `eval JS\|@file.js\|- [--url URL] [--timeout S] [--frame URL_RE] [--dialog accept\|dismiss]` | Evaluate in the page (promises awaited), print the JSON value. `--frame` evaluates in the iframe whose URL matches (Excel and Word Online keep their UI in one), cross-origin iframes included, in every mode. An alert, confirm, prompt or beforeunload dialog the code opens is dismissed and the call fails with code `DIALOG` and the dialog text; `--dialog accept` accepts it and returns the value |
| `dialog accept\|dismiss [--text T]` | Answer the dialog that blocks the tab (`--text` fills a prompt). A dialog that opened between edgectl commands cannot be answered through DevTools: `dismiss` then replaces the tab with a new one on the same URL. Any command on a blocked tab fails after 3 s with code `DIALOG` |
| `wait JS\|@file.js\|- [--stable N] [--every MS] [--timeout S]` | Poll until the expression is truthy `N` times in a row (default 1, every 500 ms, 60 s). Errors while the document is replaced (sign-in redirects, navigation) count as not ready. Ends with `WAIT_TIMEOUT`, or `LOGIN_NEEDED` when the tab sits on a sign-in page |
| `send METHOD [JSON\|@file.json] [--root]` | Raw DevTools command on the tab, or on the browser with `--root` (for example `Browser.grantPermissions` for the clipboard). Overrides tied to the DevTools session (`Emulation.*`, `Network.emulateNetworkConditions`) end when the command exits: use a script on `edgectl cdp` for those |
| `shot FILE [--url U] [--full] [--selector CSS] [--width W --height H]` | PNG or JPEG (by extension). `--selector` waits until the element stops moving, captures it, measures it again and retakes the shot when it moved (3 tries, `retakes` in the output); the page scroll is restored |
| `pdf FILE [--url U]` | Print to PDF (headless only) |
| `cookies [--domain D] [--url U] [--format json\|netscape\|header]` | Cookies of the session; `header` gives a `Cookie:` value for `--url` |
| `download --url U \| --click CSS [--dir D] [--timeout S]` | Wait for the browser download and print its path |

## API work

```bash
# 1. capture the header the app sends to its API
edgectl token --url https://teams.cloud.microsoft/ --match '/api/chatsvc/' \
  --keep-header clientinfo --save teams
# 2. call the API with that header, from inside the app's tab
edgectl fetch 'https://teams.cloud.microsoft/api/chatsvc/apac/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=50' --token teams
```

| Command | What it does |
|---|---|
| `token --match RE [--url PAGE] [--header H]... [--keep-header H]... [--save KEY] [--reuse] [--timeout S] [--print] [--new]` | Listen on the tab (after opening `--url`) for the first request whose URL matches RE and carries every `--header` (default `authorization`). Saves the headers under KEY (default: the request host) in `~/.edge-pilot/sessions/NAME.tokens.json` (mode 600) and prints them masked with the decoded JWT `aud`, `scp`, `exp`, `upn`. `--keep-header` stores extra headers of the same request when present. `--reuse` returns the saved (or kept) token while it has more than 2 minutes left. `--keep` also stores it in `~/.edge-pilot/tokens.json` (mode 600), which outlives `stop`; a token without a readable expiry is kept for 50 minutes |
| `tokens [--print] [--kept] [--forget KEY]` | Saved tokens of the session (`--kept`: the kept ones), with `valid`; `--forget KEY` deletes a kept token |
| `fetch URL [-X METHOD] [-H "K: V"]... [-d DATA\|@file\|-] [--token KEY] [--from PAGE_URL] [-o FILE] [--headers] [--via page\|node]` | HTTP request with the session's cookies. Default method GET, or POST with `-d`. Body on stdout, `HTTP <status>` on stderr (`--headers` prints status and response headers as JSON on stderr). `-o FILE` saves binary content and prints `{status, contentType, bytes, out}`. Exit 1 when the status is 400 or more |
| `net [--url U] [--match RE] [--seconds N] [--bodies DIR] [--bodies-all]` | Record requests for N seconds (default 15): one JSON line each with method, url, type, status, mime, postData (first 2000 characters, secrets masked). `--bodies DIR` saves XHR/fetch text bodies as `NNN-*.txt` and the whole body of each request that has one as `NNN-*.request.txt` (field `postFile`, mode 600, secrets included), so a request can be replayed with `fetch -d @file` |

With `--token KEY` and no session running, `fetch` sends the request from Node with the kept token (`NO_TOKEN` when none is kept, `TOKEN_EXPIRED` within 2 minutes of its expiry), so a polling loop does not need a browser between captures.

With `--token KEY` in a running session, an HTTP 401 makes `fetch` capture the token again the way `token` captured it (same page and pattern) and resend the request once; stderr then notes `capturing it again`. A kept token is updated too.

How `fetch` reaches the server: inside a tab whose origin matches the URL (opening one when needed, so cookies and CORS behave like the app); when the page cannot reach it (CORS), it retries on the origin the app redirected to, then sends the request from Node with the session cookies. In a `--readonly` session a non-GET request never falls back to Node.

## agent-browser on the session

`edgectl ab <agent-browser args>` runs agent-browser against the session's browser (`--cdp <port>`, one agent-browser daemon per session launch). Before the command, agent-browser is switched to edgectl's current tab; after it, edgectl follows the tab agent-browser left active.

```bash
edgectl ab snapshot -i            # accessibility tree with @eN refs
edgectl ab snapshot -i -c -d 6 --selector "#main"   # fewer tokens: compact, depth 6, one region
edgectl ab diff snapshot          # only what changed since the last snapshot
edgectl ab click @e3
edgectl ab fill @e5 "text"
edgectl ab wait --load networkidle
edgectl ab get text @e7
```

Write agent-browser's selector scope as `--selector`: edgectl reads `-s` as its own session option. `edgectl ab upload <sel> <file>` sets a file input; `edgectl ab batch "click @e1" "fill @e2 x"` runs several commands in one call.

agent-browser must be installed (`npm i -g agent-browser`); `edgectl doctor` shows its version.
