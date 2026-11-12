# Jira and Confluence (Atlassian Cloud)

From production collectors; not re-run with edgectl. Authentication is the session cookie of `<site>.atlassian.net`; no header is captured. Same-origin `fetch` from a tab of the site carries it.

## Log the session in

```bash
edgectl open https://<site>.atlassian.net/jira/ --wait 5000
edgectl fetch https://<site>.atlassian.net/rest/api/3/myself      # 200 = logged in
```

If the page lands on `id.atlassian.com` and the account signs in with Microsoft: fill the email (`input[type="email"]`, `#username`), click Continue, click the Microsoft button, click the account tile; the Microsoft account of the profile is already signed in, so no password is typed. With agent-browser: `edgectl ab snapshot -i`, then `ab fill`, `ab click`.

## Read

| Request | Returns |
|---|---|
| `GET /rest/api/3/myself` | Current user |
| `POST /rest/api/3/search/jql` `{"jql":"project = KEY AND updated >= \"2026-01-01\" ORDER BY updated ASC","maxResults":50,"fields":["*all"],"expand":"changelog","nextPageToken":"..."}` | Issues with changelog; repeat with `nextPageToken` until absent. Read-only POST |
| `GET /rest/api/3/issue/KEY-1?fields=summary,status,assignee` | One issue |
| `GET /rest/api/3/issue/KEY-1/transitions` | Possible transitions |
| `GET /wiki/rest/api/content/search?cql=<url-encoded CQL>&limit=50&expand=body.storage,version,history` | Confluence pages (`space = SPACE AND lastmodified >= "2026-01-01"`) |

```bash
edgectl fetch https://<site>.atlassian.net/rest/api/3/search/jql -H 'Content-Type: application/json' \
  -d '{"jql":"project = KEY ORDER BY updated DESC","maxResults":20,"fields":["summary","status"]}'
```

In a `--readonly` session allow the search POST: `--allow '/rest/api/3/search/jql$'`. A 401 or 403 from Confluence means the Atlassian session is not logged in.

## Write (only after the user approved it)

Bodies use Atlassian Document Format: `{"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"text","text":"..."}]}]}`; a `text` node must not be empty.

| Request | Success |
|---|---|
| `POST /rest/api/3/issue` `{"fields":{"project":{"id":"..."},"issuetype":{"id":"..."},"summary":"...","description":<ADF>}}` | 201 |
| `POST /rest/api/3/issue/KEY-1/comment` `{"body":<ADF>}` | 201 |
| `POST /rest/api/3/issue/KEY-1/transitions` `{"transition":{"id":"..."}}` | 204 |
| `PUT /rest/api/3/issue/KEY-1/assignee` `{"accountId":"..."}` | 204 |
| `POST /rest/api/3/issue/KEY-1/remotelink` `{"globalId":"<stable id>","object":{"url":"...","title":"..."}}` | 200 or 201; the same `globalId` updates instead of duplicating |

Read the object back after each write.
