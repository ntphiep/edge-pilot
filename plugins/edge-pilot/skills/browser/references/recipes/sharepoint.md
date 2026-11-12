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
