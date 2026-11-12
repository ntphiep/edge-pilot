# Outlook mail (Outlook REST v2.0)

Verified with edgectl: token capture and `GET /api/v2.0/me/mailfolders`. The rest comes from production collectors built on the same mechanism.

## Token

```bash
edgectl token --url https://outlook.office.com/mail/ \
  --match 'outlook\.(office\.com|cloud\.microsoft)/.*(/api/|service\.svc)' --save outlook --reuse
```

The token audience is `https://outlook.office.com`; it lives about 1 hour to 1 day (see `exp` in the output). Outlook web may redirect to `outlook.cloud.microsoft`: call the API on the origin the page landed on (edgectl `fetch` does this by itself and says so on stderr). If the final page is `login.microsoftonline.com`, `login.microsoft.com` or `login.live.com`, the session needs a new login.

## Read (GET only, nothing is marked read)

Base: `https://outlook.office.com/api/v2.0/me`. Headers: the token, plus `Prefer: outlook.body-content-type="text"` (or `"html"`).

| Request | Returns |
|---|---|
| `GET /mailfolders?$top=100&$select=DisplayName,TotalItemCount,ChildFolderCount,Id` | Top-level folders |
| `GET /mailfolders/{id}/childfolders?$top=100&$select=...` | Child folders (one level) |
| `GET /mailfolders/{id}/messages?$top=50&$select=Id,InternetMessageId,Subject,From,ToRecipients,CcRecipients,ReceivedDateTime,IsRead,HasAttachments,ConversationId,BodyPreview,WebLink,Body,UniqueBody&$filter=ReceivedDateTime ge 2026-01-01T00:00:00Z&$orderby=ReceivedDateTime desc` | Messages, paged by `@odata.nextLink` (re-base it on the page origin) |
| `GET /mailfolders/inbox/messages?$top=20&$filter=ReceivedDateTime gt <ISO>&$orderby=ReceivedDateTime desc` | New mail since a watermark |
| `GET /messages/{id}?$select=UniqueBody,Body` | One message; `Body` is the whole thread, `UniqueBody` only the new part |
| `GET /messages?$filter=InternetMessageId eq '<id>'&$select=Id` | Find a message again: REST `Id` changes when a mail moves folder, `InternetMessageId` does not |
| `GET /messages/{id}/attachments?$select=Name,ContentType,Size,IsInline` | Attachment list |
| `GET /messages/{id}/attachments?$filter=IsInline eq false` | Attachments with `ContentBytes` (base64) |

```bash
edgectl fetch 'https://outlook.office.com/api/v2.0/me/mailfolders/inbox/messages?$top=10&$select=Subject,From,ReceivedDateTime,IsRead' \
  --token outlook -H 'Prefer: outlook.body-content-type="text"'
```

## Side effects to avoid

- Opening a mail in the Outlook UI marks it read. Read through the API only.
- Do not fetch external images of a mail body: a remote image can tell the sender the mail was opened. Inline (`cid:`) images come from the attachments endpoint.
- Folders to skip when reading everything: Deleted Items, Junk Email, Drafts, Outbox, Conversation History.

## Write (only after the user approved the content)

| Request | Effect |
|---|---|
| `POST /messages/{id}/createreplyall` (or `/createreply`), no body, 201 | Reply draft in Drafts; nothing is sent |
| `PATCH /messages/{draftId}` `{"Body":{"ContentType":"HTML","Content":"..."}}` | Set the draft body (insert new text right after `<body>`, above the quote) |
| `POST /messages/{draftId}/attachments` `{"@odata.type":"#Microsoft.OutlookServices.FileAttachment","Name":"a.pdf","ContentBytes":"<base64>"}` | Attachment under 3 MB |

Read the draft back (`GET /messages/{draftId}?$select=IsDraft,Subject,ToRecipients,ParentFolderId,Body`) and leave sending to the user.
