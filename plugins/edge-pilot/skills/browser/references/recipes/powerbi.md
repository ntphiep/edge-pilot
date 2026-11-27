# Power BI

From production collectors; not re-run with edgectl. The REST API uses an Azure CLI token; the browser is for rendering report pages.

## REST API

```bash
TOKEN=$(az account get-access-token --resource https://analysis.windows.net/powerbi/api --query accessToken -o tsv)
curl -s -H "Authorization: Bearer $TOKEN" https://api.powerbi.com/v1.0/myorg/groups
```

| Request (base `https://api.powerbi.com/v1.0/myorg/`) | Returns |
|---|---|
| `GET groups` | Workspaces |
| `GET groups/<group>/datasets`, `GET groups/<group>/reports` | Semantic models, reports (`webUrl`, `datasetId`) |
| `GET groups/<group>/reports/<report>/pages` | Pages: internal `name`, `displayName`, `order` |
| `GET groups/<group>/datasets/<dataset>/refreshes?$top=10` | Refresh history |
| `POST groups/<group>/datasets/<dataset>/executeQueries` `{"queries":[{"query":"EVALUATE INFO.TABLES()"}]}` | Model metadata through DAX `INFO` functions (read-only POST) |

Without Azure CLI, a token can be captured from the Power BI page instead: `edgectl token --url https://app.powerbi.com/home --match 'api\.powerbi\.com|analysis\.windows\.net' --save pbi`.

## Screenshots of report pages

1. `edgectl open 'https://app.powerbi.com/home?experience=power-bi' --wait 5000`, then wait until the host is `app.powerbi.com` and the path does not start with `/signin` (the redirects of a fresh session are slow; check with `edgectl eval location.href`).
2. `edgectl open 'https://app.powerbi.com/groups/<group>/reports/<report>/<pageName>?experience=power-bi'`.
3. Wait until the page is calm: `edgectl wait "document.querySelector('[data-testid=display-area]') && document.querySelectorAll('visual-container').length > 0 && ![...document.querySelectorAll('.powerbi-spinner, [role=progressbar]')].some((e) => e.offsetParent)" --stable 2 --every 1000 --timeout 120`.
4. `edgectl shot page.png --selector '[data-testid="display-area"]' --width 1600 --height 1000`.

Reports with automatic page refresh show a spinner every few seconds: take the shot after a timeout and mark it incomplete. Skip "Usage metrics" reports and paginated reports.

## Write (only after the user approved it)

`POST groups/<group>/datasets/<dataset>/refreshes` `{"notifyOption":"NoNotification"}` returns 202 with `x-ms-request-id`; poll `refreshes?$top=10` for that request id. Shared capacity allows 8 refreshes a day.
