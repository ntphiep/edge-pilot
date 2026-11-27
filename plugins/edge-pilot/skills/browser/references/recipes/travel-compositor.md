# Travel Compositor

From production collectors; not re-run with edgectl. Travel Compositor is a travel booking SaaS: each customer is an operator with one or more microsites, often served under the customer's own domain (white label).

## API (no browser needed)

The API answers on the customer's domain and on `online.travelcompositor.com` alike; the credentials pick the data, not the host.

| Request (base `https://<host>/resources`) | Returns |
|---|---|
| `POST /authentication/authenticate` `{"username":...,"password":...,"micrositeId":...}` | `{"token": ...}`; send it as header `auth-token` |
| `GET /booking/getBookings?microsite=<id>&from=YYYYMMDD&to=YYYYMMDD&ufrom=YYYYMMDD&uto=YYYYMMDD&first=0&limit=50` | Bookings in `bookedTrip`, total in `pagination.totalResults`; `ufrom`/`uto` filter by last update |

The API user's credentials belong in the project's `.env`, never in a command line or a transcript.

## Documentation and the admin pages (browser)

The OpenAPI documentation ("TRAVEL COMPOSITOR API 1.0.0") lives behind the admin login of the customer's domain:

```bash
edgectl start tc --profile <alias>
edgectl open "https://<customer domain>/admin/api/" --wait 5000
edgectl wait "!/login/i.test(location.pathname) && !document.querySelector('input[type=password]')" --timeout 30
```

If the page shows the login form (fields "User or email" and "Password"), stop and ask the user to log in; never type the password. After the login:

| Page | Content |
|---|---|
| `/admin/api/documentation/index.xhtml` | API documentation pages |
| `/admin/api/` (Swagger UI) | The OpenAPI definition; save it with `edgectl fetch "https://<customer domain>/admin/api/swagger.json" -o travel-compositor-openapi.json` (path read from the Swagger UI page, check it there first) |
