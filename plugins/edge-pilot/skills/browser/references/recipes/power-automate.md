# Power Automate (flow API)

From a prototype; not re-run with edgectl.

## Token

```bash
edgectl token --url 'https://make.powerautomate.com/environments/<env-id>/connections' \
  --match 'api\.flow\.microsoft\.com|api\.powerapps\.com|powerplatform\.com' --save flow --timeout 60
edgectl net --url 'https://make.powerautomate.com/environments/<env-id>/connections' --match connections --bodies ./pa-net --seconds 25
```

The second command saves the JSON of the connections the page loads (`properties.apiId`, `properties.statuses[].status == "Connected"`, connection `name`), needed for connection references.

## API

Base `https://api.flow.microsoft.com/providers/Microsoft.ProcessSimple/environments/<env-id>`, query `api-version=2016-11-01`, header from `--token flow`. The token also works outside the browser.

| Request | Effect |
|---|---|
| `GET /flows` | List flows |
| `GET /flows/<id>/runs?$top=10`, `GET /flows/<id>/runs/<run>/actions` | Runs and action results |
| WRITE `POST /flows` `{"properties":{"displayName","definition","connectionReferences","state":"Started"}}` | Create |
| WRITE `PATCH /flows/<id>` | Update |
| WRITE `POST /flows/<id>/stop`, `/start`, `/triggers/<name>/run` | Stop, start, run now |

Connection reference shape: `{"connectionName":"<connection id>","source":"Embedded","id":"/providers/Microsoft.PowerApps/apis/shared_office365","tier":"Standard","apiName":"office365"}`.

An HTTP action makes a flow premium; without a premium licence the flow is suspended (`flowSuspensionReason: BillingConsumption`).
