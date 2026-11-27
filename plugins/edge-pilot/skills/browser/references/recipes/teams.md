# Microsoft Teams (chat service, csa, AMS)

Verified with edgectl: chatsvc and csa token capture on `teams.cloud.microsoft`, `GET .../conversations` and `GET .../csa/.../teams/users/me`. The rest comes from production collectors built on the same mechanism.

## Token

```bash
edgectl token --new --url https://teams.cloud.microsoft/ --match '/api/chatsvc/' \
  --keep-header clientinfo --keep-header behavioroverride --keep-header x-ms-client-version --save teams --reuse
edgectl token --new --url https://teams.cloud.microsoft/ --match '/api/csa/' --save csa --reuse   # chat and channel list
```

- Teams calls these APIs from web workers; `edgectl token` listens to workers too, a CDP listener on the page target alone misses them. Use `--new` so the app loads from scratch and sends the requests again.
- Open `teams.cloud.microsoft` directly: `teams.microsoft.com/v2/` redirects there only after about 40 seconds, and the new app sends no `x-skypetoken`.
- The chatsvc token audience is `https://ic3.teams.office.com`, the csa token `https://chatsvcagg.teams.microsoft.com`. Replay the kept `clientinfo` / `behavioroverride` / `x-ms-client-version` headers when present (`--token teams` sends every saved header).
- One tenant per profile: the token reads the chats of the account signed in to that profile.
- A skype token, when an API asks for one: capture the header of `/api/authsvc/` as well (`--match '/api/authsvc/' --save authsvc`), then `POST https://teams.microsoft.com/api/authsvc/v1.0/authz` with `--token authsvc`; the reply holds `tokens.skypeToken`. From a production collector on the classic host, not re-run with edgectl.
- Collectors that run unattended report "login needed" when the chatsvc request never comes or the reply is 401; `edgectl fetch` notes 401 and `edgectl token` ends with `LOGIN_NEEDED` on a sign-in page.

## Read (GET only, read markers do not move)

Chat service base: `https://teams.cloud.microsoft/api/chatsvc/<region>/v1/users/ME` (region as in the captured URL, for example `apac`, `emea`, `amer`).

| Request | Returns |
|---|---|
| `GET /conversations?view=msnp24Equivalent&pageSize=500` | Chats: `id` (`19:...@thread.v2` group, `19:<a>_<b>@unq.gbl.spaces` 1:1, `48:notes` own notes), `threadProperties.topic`, `lastMessage` |
| `GET /conversations/<url-encoded id>/messages?view=msnp24Equivalent\|supportsMessageProperties&pageSize=200&startTime=1` | Newest first; older pages via `_metadata.backwardLink` |
| `GET https://teams.cloud.microsoft/api/csa/<region>/api/v3/teams/users/me?isPrefetch=false&enableMembershipSummary=true` (token `csa`) | Every chat (`chats[]`) and every team channel (`teams[].channels[]`) |

```bash
edgectl fetch 'https://teams.cloud.microsoft/api/chatsvc/apac/v1/users/ME/conversations?view=msnp24Equivalent&pageSize=50' --token teams
```

Useful message fields: `id`, `clientmessageid`, `composetime`, `messagetype` (`RichText/Html`, `Text`, `RichText/Media_CallRecording`), `imdisplayname`, `from`, `content` (HTML), `properties.files`, `amsreferences`.

## Images and meeting transcripts (AMS)

- Image URLs: `<img src=".../views/imgo">` inside `content`. Transcript URL: `amsTranscript" uri="..."` inside a `RichText/Media_CallRecording` message.
- AMS answers 401 to the skype token; send the chatsvc Bearer token: `edgectl fetch '<ams url>' --token teams -o img.jpg`.
- A transcript fetched before Teams has processed the meeting is only `WEBVTT` with no `-->` cue: retry later instead of saving it.
- An image can be unavailable on the first read: retry for a day or two.

## Write: post a message (only after the user approved the text)

`POST /conversations/<id>/messages` with `--token teams` and body:

```json
{"content":"<p>line one<br>line two</p>","messagetype":"RichText/Html","contenttype":"text",
 "imdisplayname":"<own display name>","clientmessageid":"<19 random digits>","properties":{"importance":"","links":"[]"}}
```

Success is 200 or 201. Verify by reading the last 30 messages and finding the same `clientmessageid`; if it is missing, report "posted but not confirmed" and do not post again. `48:notes` (the account's own notes chat) is a safe place to test.

Images in a message: `POST https://as-api.asm.skype.com/v1/objects/` `{"type":"pish/image","permissions":{"<chat id>":["read"]},"sharingMode":"Inline","filename":"a.jpg"}` (headers: token, `x-ams-post-sharing-mode: Inline`), then `PUT .../objects/<id>/content/imgpsh` with the bytes, then reference `<img src=".../objects/<id>/views/imgo" itemtype="http://schema.skype.com/AMSImage" itemid="<id>">` in `content` and list the id in `amsreferences`.
