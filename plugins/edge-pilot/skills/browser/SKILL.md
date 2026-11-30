---
name: browser
description: Drive Microsoft Edge (or Chrome) with the user's real logins through the edgectl CLI. Use for any web task that needs a signed-in account or a real browser - reading Outlook mail, Teams chats, SharePoint/OneDrive files and lists, Excel for the web, Jira, Confluence, Power BI, Business Central, Travel Compositor, Facebook, WhatsApp Web or any internal web app; calling a web app's own API with its captured token; discovering which API a page uses; screenshots, PDFs, downloads; clicking and filling forms. Works on Windows, Linux and macOS.
---

# edgectl: the user's browser, scriptable

`edgectl` (on PATH while this plugin is enabled; Node 22+) drives Edge on the user's login state: a headless copy of a profile, a persistent automation profile, or the user's running browser itself through the bridge extension (`--mode real`). Every command prints JSON. Run `edgectl help` for the full list, and read `references/cli.md` before using a command for the first time.

## Pick the method by the task

| Task | Method |
|---|---|
| Public page, no login | `WebFetch` first (free). If the site blocks crawlers or needs JavaScript: `firecrawl scrape URL --only-main-content -o page.md` (about 2 s and 1 credit per page; `firecrawl --status` shows credits). Many pages: `firecrawl map` / `firecrawl crawl`; finding pages: `firecrawl search`. Never pass the user's cookies or tokens to firecrawl |
| No login, but a CAPTCHA or bot wall stops headless Edge, or a cloud browser is wanted | browser-use MCP: `browser_login`, then `start_remote_daemon()` in `browser_exec`. Its local mode launches its own Chromium, which may open a window: skip it while the user wants headless only |
| Data from a signed-in web app (mail, chats, tickets, files, reports) | Capture the app's token once (`edgectl token`), then call its API (`edgectl fetch`). Fast, no UI side effects. Recipes per system: `references/recipes/` |
| Unknown app: which API does it call? | `edgectl net --url <page> --bodies <dir>` records every XHR/fetch with status and JSON bodies |
| Click, type, read what is on screen | `edgectl ab snapshot -i -c` (add `--selector "#main"` or `-d N` on large pages, `ab diff snapshot` after an action), then `edgectl ab click @e3`, `edgectl ab fill @e5 "text"` (agent-browser on the same session) |
| Long or repeated flow | A script that connects to `edgectl cdp` (Playwright `connect_over_cdp`) - see `references/sessions.md` |
| Visual proof | `edgectl shot file.png --full`, `edgectl shot file.png --selector "#main"`, `edgectl pdf file.pdf` |
| Needs the user's own logins now (Windows above all), or a tab the user already has open | `edgectl start s1 --mode real --profile <account>` (a minimized window of the user's browser; `--headed` shows it), add `--all-tabs` for the user's existing tabs |

## Start, work, stop

```bash
edgectl profiles                                  # real profiles and their signed-in account
edgectl alias work user@company.com               # once: a short name, so commands carry no email
edgectl start work --profile work                 # clone that profile into a headless session
edgectl token --url https://outlook.office.com/mail/ --match 'outlook\.(office\.com|cloud\.microsoft)/.*(/api/|service\.svc)' --save outlook
edgectl fetch 'https://outlook.office.com/api/v2.0/me/mailfolders?$top=10' --token outlook
edgectl stop work                                 # always stop: clones hold cookies
```

- `-s NAME` picks a session; without it the only running session is used. Several sessions can run at once.
- Session modes: `clone` (copy of a real profile, default on Linux and macOS), `persist` (a dedicated profile the user logs in to once with `edgectl login`), `fresh` (empty), `real` (the user's running browser through the bridge extension). Choose `real` when the task needs the user's live logins or open tabs, `clone`/`persist` for silent background work. Details: `references/sessions.md`.
- **Windows**: Edge encrypts cookies with app-bound encryption, so a clone starts logged out. `start` in auto mode then runs a headless clone and copies the cookies of the running profile through its bridge (nothing opens on the user's screen), else uses the linked persistent profile, else fails with `APP_BOUND` and both setup options: the bridge (`edgectl bridge install`, then the user loads the extension once per profile; no login needed afterwards), or `edgectl login <name> --for "<profile dir>" --url <site>` (the user logs in once, MFA included, then `edgectl stop <name>`).
- Errors come back as `{"error", "code"}`. `LOGIN_NEEDED` means the session reached a login page: ask the user to log in (Linux: in their normal Edge, then start a new clone; Windows: `edgectl login <name>`). Never type the user's password yourself unless they ask.

## Safety rules

1. **Reading must not change state.** Opening a mail in the Outlook UI marks it read, opening a Teams chat moves the read marker, opening an Excel file in the browser can take a co-authoring lock. Read through the API with `fetch` (GET), not through the UI.
2. For systems that must stay untouched, start with `--readonly`: a guard fails every non-GET request from any client of that browser (edgectl, agent-browser, Playwright, the page itself); in real mode the browser enforces it for the session window. Allow specific read-only POSTs with `--allow <regex>` (for example Jira `search/jql`).
3. A write (send, post, comment, upload, delete) only after the user approved that exact content. After a write, read it back and report what the read-back shows.
4. Tokens and cookies stay on the machine. `edgectl tokens` masks values; use `--print` only to pipe a value into a local script, never into chat output or an external service.
5. `edgectl stop` every session you started, then `edgectl ls` to confirm. `edgectl gc` removes leftovers of crashed runs. A forgotten clone is stopped by the next edgectl call after 60 idle minutes.
6. Real mode acts in the user's own browser: work in the session window, never close or navigate tabs you did not open, and use `--all-tabs` only when the task is about a tab the user already has open.

## Tips

- `edgectl fetch` runs inside a tab of the target origin, so cookies and CORS behave like the app. If the app redirected to another origin (outlook.office.com to outlook.cloud.microsoft), fetch retries on the page origin, then from Node with the session cookies. `--via page|node` forces one path.
- `edgectl token --reuse --save KEY` returns the saved token while it is valid, so loops do not reopen the app. Add `--keep` and the token outlives `stop`: `edgectl fetch URL --token KEY` with no session running sends it from Node until 2 minutes before it expires; `edgectl tokens --forget KEY` deletes it.
- Prefer headless sessions; open a window (`--headed`, `--mode real`, `edgectl login`) only when the user asks for one.
- Linux over ssh or cron: `start` takes the desktop session bus and desktop variables itself, so clones decrypt their cookies; `edgectl doctor` reports a missing bus or an AppArmor user-namespace restriction (then `--arg --no-sandbox`).
- `fetch --token KEY` in a running session captures an expired token again on HTTP 401 and resends once. Otherwise `fetch` notes 401/403 as an expired token or login and refuses with `LOGIN_NEEDED` when the app's tab sits on a sign-in page: start a new session (Windows copies the running Edge's cookies at start) instead of retrying.
- Wait for app state with `edgectl wait 'JS condition' --stable 2`, not fixed sleeps; it survives sign-in redirects.
- Code `DIALOG` means an alert, confirm or prompt blocks the page: `edgectl dialog dismiss` (or `accept`) clears it; `eval --dialog accept` accepts a confirm the code itself opens.
- Infinite-scroll feeds often stop loading in automation; record the feed's own query with `net --bodies` and replay it with the next cursor (`references/recipes/facebook.md`).
- `edgectl ab ...` keeps agent-browser and edgectl on the same tab in both directions.
- `edgectl open URL --new` gives each sub-task its own tab; `edgectl tabs` lists them.
- Headless sessions send a normal desktop user agent; `--ua keep` disables that.
