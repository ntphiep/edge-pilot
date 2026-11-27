# Business Central

From production collectors and Microsoft Learn; not re-run with edgectl. Data goes through the API with an Azure CLI token; the browser is only for looking at pages.

## API

```bash
TOKEN=$(az account get-access-token --resource https://api.businesscentral.dynamics.com --tenant <tenant id> --query accessToken -o tsv)
curl -s -H "Authorization: Bearer $TOKEN" "https://api.businesscentral.dynamics.com/v2.0/<environment>/api/v2.0/companies"
```

| Request | Returns | Source |
|---|---|---|
| `GET .../v2.0/<environment>/api/v2.0/companies` | Companies with `id` | [API endpoint structure](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/webservices/api-endpoint-structure) |
| `GET .../api/v2.0/companies(<id>)/<entity>?$count=true` | `customers`, `vendors`, `accounts`, `salesInvoices`, `purchaseInvoices`, `dimensions`, `dimensionValues`, `currencies`, `paymentTerms` | [API v2.0 reference](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/) |
| `GET .../v2.0/<environment>/ODataV4/Company('<name>')/<published page or query>` | Web services the admin published (pages not in the standard API) | [OData web services](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/webservices/odata-web-services) |

Large lists come in pages: send `Prefer: odata.maxpagesize=1000` and follow `@odata.nextLink`. The environment name is case sensitive in some tenants; take it from the admin center or from the page URL.

Without Azure CLI, capture the token the web client sends: `edgectl token --url "https://businesscentral.dynamics.com/<tenant id>/<environment>" --match 'api\.businesscentral\.dynamics\.com' --save bc`. Not tried yet: the web client may use a token with another audience.

## Pages in the web client

Open a page directly with a deep link instead of clicking through the role center:

```bash
edgectl open "https://businesscentral.dynamics.com/<tenant id>/<environment>?company=<company, URL-encoded>&page=<page id>" --wait 8000
edgectl wait "document.querySelector('iframe') && true" --timeout 60
```

| Page id | Page |
|---|---|
| 20 | General Ledger Entries |
| 22 | Customer List |
| 143 | Posted Sales Invoices |
| 9301 | Sales Invoice List |

The page renders inside an iframe; read it with `edgectl eval --frame <frame url regex>`. Wide lists do not fit the window: shrink the page before a screenshot with `edgectl eval "document.body.style.zoom='0.75'"` in that frame (or `--width 1700 --height 1000` on `edgectl shot`).

## Write (only after the user approved it)

POST, PATCH and DELETE on the same entities, and bound actions such as `POST .../salesInvoices(<id>)/Microsoft.NAV.post` (204, posts the invoice and cannot be undone). PATCH needs `If-Match: <@odata.etag>` of the record.
