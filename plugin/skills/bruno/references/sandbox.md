# Script sandbox

`bru run` runs scripts in `--sandbox safe` by default: an isolated JavaScript
engine with a fixed set of modules. `--sandbox developer` runs scripts with
Node's built-in modules (such as `fs` and `crypto`) — use it only for a
collection you trust, and only when the safe sandbox can't do the job.

## Running a collection you didn't write

Its scripts run on your machine, so treat a cloned or downloaded collection
like any other code:

- **bru 3.x has a known sandbox leak with no 3.x fix** (GHSA-jr7q-m2fh-w96v,
  fixed in bru 4.2.1). A script in the safe sandbox can `require()` a symlink
  inside the collection that points at a private file (`~/.ssh/id_rsa`,
  `.env`) and post its contents anywhere. For collections from outside your
  team, run them on bru 4.2.1 or later instead.
- Look for symlinks before the first run: `find . -type l`. A collection has
  no reason to ship one.
- Read every `script:*` and `tests` block, plus `collection.bru` and each
  `folder.bru`, which run before every request under them.
- Never pass `--sandbox developer`: it hands those scripts `fs` and
  `child_process`.

## `require()` in the safe sandbox

| Loads | Fails with `Cannot find module …` |
|---|---|
| `crypto-js`, `axios`, `uuid`, `nanoid`, `moment`, `jsonwebtoken`, `ajv`, `chai`, `buffer`, `path` | `crypto`, `node:crypto`, `fs`, `lodash`, `child_process` |
| a relative path to a `.js` file in the collection, e.g. `require("./lib/sign.js")` | |

A failing `require()` fails its request, which is then not sent. For hashing
and HMAC use `crypto-js`: its `HmacSHA256` matches Node's
`crypto.createHmac("sha256", …)`.

`--sandbox developer` is justified when a script needs a Node built-in with no
safe equivalent (`fs` to read a file at run time) or an npm package outside the
table. It is not needed for hashing or signing.

## Sign the exact bytes you send (HMAC)

`req.getBody()` with no options parses the body as JSON whenever the
request's `Content-Type` header contains `json` — and that check runs on the
header alone, not on the body mode. An explicit `Content-Type:
application/json` turns this on even for `body:text`, so plain
`req.getBody()` hands back a parsed object instead of the bytes that go over
the wire, and `CryptoJS.HmacSHA256()` of that object won't match the
signature the receiver computes from the raw request. Pass `{ raw: true }` to
get the literal string instead — verified for `body:text` and `body:json`.

`{ raw: true }` still isn't the sent bytes if the body contains `{{vars}}`:
Bruno interpolates variables into the request *after* the pre-request script
runs, so `req.getBody({ raw: true })` returns the template with `{{var}}`
still in it, and a signature over that template won't match the interpolated
body that actually goes out. Keep a signed body literal — no `{{vars}}`
inside it:

```bru
meta {
  name: Signed Event
  type: http
  seq: 1
}

post {
  url: {{baseUrl}}/hooks/ingest
  body: text
  auth: none
}

headers {
  Content-Type: application/json
}

body:text {
  {"event":"ping","id":1}
}

script:pre-request {
  const CryptoJS = require("crypto-js");
  const raw = req.getBody({ raw: true });
  req.setHeader("X-Signature", CryptoJS.HmacSHA256(raw, bru.getEnvVar("signingKey")).toString());
}
```

Don't sign a hand-copied string literal of the body either: it goes stale
the first time someone edits the body.
