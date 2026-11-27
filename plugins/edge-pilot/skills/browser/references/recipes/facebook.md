# Facebook (profile timeline)

Verified with edgectl 0.4.0 on Windows (headless clone, cookies copied through the bridge): first page and the next page of a profile timeline. Unofficial: the GraphQL query names and fields are Facebook internals that change without notice.

## Why not the UI

In automation the timeline shows the pinned post and the newest post, then stays on "This is taking longer than expected": scrolling sends no further query. The page's own GraphQL query, replayed with the next cursor, returns the rest.

## Steps

```bash
edgectl start fb --profile <account> --readonly --allow 'facebook\.com/api/graphql/' --url https://www.facebook.com/<user>/
edgectl wait 'document.querySelectorAll("div[aria-posinset]").length > 0' --timeout 30
edgectl net --url https://www.facebook.com/<user>/ --match 'api/graphql' --seconds 15 --bodies ./fb-net
```

1. In `./fb-net`, the response `NNN-*.txt` that holds `"post_id"` and `"page_info":{"has_next_page":true,"end_cursor":"..."}` is the timeline (query `ProfileCometTimelineFeedRefetchQuery`, field `fb_api_req_friendly_name` of the request). The body is several JSON documents, one per line (deferred parts).
2. Its request is `NNN-*.request.txt` (form encoded). Set `cursor` inside the JSON of form field `variables` to that `end_cursor`, keep every other field (`fb_dtsg`, `doc_id`, `lsd`).
3. `edgectl fetch https://www.facebook.com/api/graphql/ -X POST -H 'content-type: application/x-www-form-urlencoded' -d @next.form -o page2.txt`, then repeat with the new `end_cursor` until `has_next_page` is false.
4. `edgectl stop fb`.

## Fields of a post

Each post is a node with `"__typename":"Story"`, `post_id`, `comet_sections`; inside it the first `creation_time` (Unix seconds), the `url` containing `/posts/`, `/reel/`, `/videos/` or `permalink`, and every `message.text` (the shared post's text included).

## Side effects

- `--allow` lets GraphQL POSTs through the read-only guard; queries and mutations share that endpoint, so send only the recorded timeline query.
- The request files hold `fb_dtsg` (a session token): keep them local and delete them after the run.
