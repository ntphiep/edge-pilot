# SharePoint and OneDrive files

From production collectors; not re-run with edgectl. No token is captured: the profile's cookies authenticate SharePoint REST, and SharePoint rejects Azure CLI tokens, so the calls must run in the browser session.

## Start the session on the right page

| Case | Open first |
|---|---|
| Own OneDrive | `https://<tenant>-my.sharepoint.com/personal/<user_path>/_layouts/15/onedrive.aspx` |
| Folder sharing link | The link itself; the redirect carries `?id=<server-relative folder path>`, the site root matches `(https://[^/]+/(?:sites\|personal)/[^/]+)` |
| Before an upload | `<site-url>/Shared%20Documents/Forms/AllItems.aspx`, never a `Doc.aspx` link (see side effects) |

```bash
edgectl open 'https://<tenant>.sharepoint.com/sites/<site>/Shared%20Documents/Forms/AllItems.aspx' --wait 8000
```

## Read (GET)

Header: `Accept: application/json;odata=nometadata`. `<root>` is the site or personal OneDrive URL. Quote a path as an OData literal: double single quotes, wrap in single quotes, percent-encode.

| Request | Returns |
|---|---|
| `GET <root>/_api/web/GetFolderByServerRelativePath(decodedurl='<path>')?$expand=Folders,Files,Files/ModifiedBy` | Folder with sub-folders and files (skip the system folder `Forms`) |
| `GET <root>/_api/web/GetFolderByServerRelativePath(decodedurl='<path>')/Files?$select=Name,ServerRelativeUrl,Length,TimeLastModified,UniqueId` | Files of one folder |
| `GET <root>/_api/web/GetFileByServerRelativePath(decodedurl='<path>')/$value` | File bytes |
| `GET https://<host>/_api/v2.0/shares/u!<base64url of the sharing link, no padding>/driveItem` | Metadata of a link-shared item |
| `GET https://<host>/_api/v2.0/shares/u!<encoded>/driveItem/content` | Bytes of a link-shared file |
| `GET <root>/_api/web/lists/getbytitle('<list>')/items?$top=5000` | List items |

```bash
edgectl fetch "https://<tenant>.sharepoint.com/sites/<site>/_api/web/GetFileByServerRelativePath(decodedurl='/sites/<site>/Shared Documents/report.xlsx')/\$value" -o report.xlsx
```

Check each download: the byte count must equal the listing's `Length`. HTTP 401 means the profile's login expired; 403 or 404 means the share or its owner is gone.

## Side effects to avoid

- Opening a workbook in Excel for the web takes a co-authoring lock; a later upload fails with HTTP 423 (`SPFileLockException`).
- A sharing link opens only what is shared with the signed-in account; a landing page without `?id=` means it did not open.

## Write (only after the user approved it)

1. `POST <site>/_api/contextinfo` returns `FormDigestValue`.
2. `POST <site>/_api/web/GetFolderByServerRelativePath(decodedurl='<folder>')/Files/AddUsingPath(decodedurl='<name>',overwrite=true)` with the file bytes as body and header `X-RequestDigest: <digest>`.
3. Read `/$value` back and compare bytes.

Before overwriting, compare the SHA-256 of the current remote file with the version the user approved; stop if it changed.

## Write cells of a locked workbook (upload got 423)

When someone has the workbook open, the upload fails with 423; write only the changed cells through Excel for the web instead (co-authoring merges them). From a production tool driven by Playwright over CDP; not re-run with edgectl. Run it on the session's endpoint (`edgectl cdp` prints the `connect_over_cdp` line):

1. Open the workbook's `Doc.aspx?...&action=edit` link in a new tab of the session and wait (up to 2 minutes) for the frame that contains `#FormulaBar-NameBox-input`; Excel runs in an iframe of another origin.
2. Grant clipboard access to that frame's origin and to the SharePoint origin: `context.grant_permissions(["clipboard-read","clipboard-write"], origin=...)`, or `edgectl send Browser.grantPermissions '{"permissions":["clipboardReadWrite","clipboardSanitizedWrite"],"origin":"<frame origin>"}' --root`.
3. Per cell: click the name box, fill the address (`D7`), press Enter; write the value with `navigator.clipboard.write([new ClipboardItem({'text/html': <one-cell table>, 'text/plain': ...})])` evaluated in the frame, then press Ctrl+V. Line breaks inside a cell are `<br style="mso-data-placement:same-cell"/>` in the HTML.
4. An empty target value: select the cell and press Delete.
5. Pasting brings the source format; copy the column's format back with the Format Painter button (`get_by_role("button", name="Format Painter")`) from a reference cell.
6. Wait 15 seconds before closing so the edits sync, then download the file and compare the cells with the target.

## Lists: create and configure (only after the user approved it)

From a production setup script that sends these calls with the session's cookies (Playwright `context.request`); not re-run with edgectl. Every POST needs a fresh `X-RequestDigest` from `POST <site>/_api/contextinfo`. `<L>` is `<site>/_api/web/lists/getbytitle('<list>')`.

| Step | Request | Body and headers |
|---|---|---|
| Exists? | `GET <site>/_api/web/lists?$select=Id&$filter=Title eq '<list>'` | |
| Create list | `POST <site>/_api/web/lists` | `{"Title":"<list>","BaseTemplate":100,"Description":"..."}`, `odata=nometadata` |
| Versioning on | `POST <L>` | `{"__metadata":{"type":"SP.List"},"EnableVersioning":true}`, `odata=verbose`, `X-HTTP-Method: MERGE`, `IF-MATCH: *` |
| Add a column | `POST <L>/fields/createfieldasxml` | `{"parameters":{"SchemaXml":"<Field Type=\"Choice\" DisplayName=\"Status\" Name=\"Status\">...</Field>","Options":0}}` |
| Change choices | `POST <L>/fields/getbyinternalnameortitle('<field>')` | `{"__metadata":{"type":"SP.FieldChoice"},"Choices":{"__metadata":{"type":"Collection(Edm.String)"},"results":[...]}}`, verbose, MERGE |
| Create a view | `POST <L>/views` | `{"__metadata":{"type":"SP.View"},"Title":"...","PersonalView":false,"RowLimit":100}`, verbose |
| View filter, default | `POST <L>/views/getbytitle('<view>')` | `{"__metadata":{"type":"SP.View"},"ViewQuery":"<OrderBy>...</OrderBy>","DefaultView":true}`, verbose, MERGE |
| View columns | `POST .../viewfields/removeallviewfields`, then `POST .../viewfields/addviewfield('<field>')` per column | |
| Add an item | `POST <L>/items` | the fields as JSON, `odata=nometadata` |
| Update an item | `POST <L>/items(<id>)` | changed fields, MERGE |

Read the existing columns first (`GET <L>/fields?$select=InternalName`) and create only the missing ones, so the script can run again.
