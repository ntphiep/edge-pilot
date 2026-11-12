# WhatsApp Web (read the local cache)

From a production collector; not re-run with edgectl. Unofficial: it depends on WhatsApp Web internals that change without notice. Linux and macOS only in practice, because it needs a clone of the profile where WhatsApp Web is already linked (on Windows a clone loses the login).

## Steps

```bash
edgectl start wa --profile Default --include IndexedDB --include "Service Worker"
edgectl open https://web.whatsapp.com/ --wait domcontentloaded
```

1. Wait (poll every 150 ms, up to 120 s) until this succeeds in the page: `window.require('WAWebDbEncryptionKey').DbEncKeyStore.getDbMsgEncKeys({tableName:'message'})`. The key arrives from the server at login and stays in memory.
2. Take the session offline right away so the copy stops talking to the server: through a Playwright CDP session, `Network.emulateNetworkConditions {offline:true, latency:0, downloadThroughput:0, uploadThroughput:0}` (an edgectl `eval` cannot do this; use a script on `edgectl cdp`).
3. In the page, open IndexedDB `model-storage`, read stores `chat`, `contact`, `message` read-only, and decrypt each `msgRowOpaqueData` with `window.require('WAWebIdbEncryption').decryptDbMaterial(data, 'message', false)`. The result is protobuf; collect its printable UTF-8 strings.
4. `edgectl stop wa`.

If the key never loads and the page shows a QR code (`div[data-testid="qrcode"]`, text "Log into WhatsApp"), the profile is not linked.

## Side effects

- While the copy is online (about 2 seconds), the user's own WhatsApp Web tab shows "Use here". Run rarely, never on a frequent poll.
- The cache holds only what the user's WhatsApp Web already received; compare the newest cached message time with `chat.t` and report the lag.
- There is no send path: a copied profile would take over the user's session.
