# Filling `example { }` blocks

Block syntax: `references/syntax.md`.

**Workflow rule:** whenever creating or editing an endpoint's `.bru` file,
always add or update its `example { }` block(s) — don't leave this for a
separate pass. An example is one of two kinds: **captured** (a real response
from a live call) or **code-derived** (its shape and values read off the
handler or serializer, labelled as below). A code-derived example is fine by
default. **Never invent a response:** if neither a capture nor the code gives
you the shape, ask the user. If getting a REAL captured response would
require actually calling the live endpoint (`bru run`, curl against a running
server, etc.), ask the user before doing that — don't invoke a live endpoint
unprompted just to harvest a response for documentation.

When a live check against the endpoint already happened this session (an e2e
verification pass, manual testing, etc.) or the user explicitly asks for real
captured responses, use the actual response instead of a code-derived one —
real evidence beats a guess, and it's already sitting there. If that same
verification pass cheaply exercised more than one distinct case (a boundary
flag flipping true/false, an empty vs. populated result), capture each as its
own named `example { }` block — don't invent extra live calls beyond what real
testing already produced just to fill out cases. A large real response (a long
array, a deeply nested payload) is still worth trimming to one or two
representative elements for readability — note the trim in `description`
(e.g. "trimmed to 1 of 5 records"), and never edit the values themselves.

## Label code-derived examples

When an example comes from reading the code rather than a live call:

- start its `description` with `Code-derived` and name the source, e.g.
  `description: Code-derived from OrdersController.create`;
- add `(inferred)` when a field's value or shape can't be read off the code
  with confidence;
- list the examples that *are* real captures in `collection.bru`'s `docs { }`,
  so a reader knows everything else is code-derived:

```bru
meta {
  name: My API
}

docs {
  ## Examples
  Captured from a live run: `auth/login.bru` (Success), `orders/create-order.bru` (Created).
  Every other `example { }` is code-derived and says so in its `description`.
}
```

## Preflight before any capture

Before building anything to capture live responses (a runner script, a list of
requests to call), prove the stack serves an
authenticated request end to end, in one `bru run`: login, one authenticated
`GET`, one harmless write.

```bash
bru run auth/login.bru users/list-users.bru notes/create-note.bru --env dev
```

If any of the three fails for a reason outside the collection — an upstream
service, VPN, DNS, a missing client certificate — stop and ask the user whether
to fix the environment or fill the examples from code instead.

**No safe write, or a read-only session:** drop the write and run just the
login plus one authenticated `GET`, then read the response — status and
shape (the fields a real reply has) look right.

```bash
bru run auth/login.bru users/list-users.bru --env dev
```

This proves login and a read path only — it does **not** prove write access;
treat any write-path example as code-derived until a real write is actually
exercised.

## Scrub a capture before it goes into an example

A captured response carries the test account's details and whatever tokens
the run produced. Write the run's report to a temporary directory outside the
repo, scrub it, delete the raw copy, and read only the scrubbed one:

```bash
T=$(mktemp -d)
bru run auth/login.bru users/list-users.bru --env dev --reporter-json "$T/raw.json" > /dev/null
node "<skill-dir>/scripts/scrub-capture.js" --secrets .env < "$T/raw.json" > "$T/scrubbed.json"
rm "$T/raw.json"
```

- `--secrets` takes a `.env`-style file of `NAME=value` lines and can be
  repeated. Together the files must hold every value that identifies the test
  account or grants access: username, email, password, phone, API keys. Pass
  only those values, not a whole app config, when picking them out takes just
  a few words. The collection's gitignored `.env` usually holds most of them;
  add the app's own env file (`--secrets ../.env.local`) when the account
  lives there. Never `cat` these files or the raw report.
- `--secrets-from-bru <collection-root>` loads whatever lint's `secret-literal`
  and `jwt` rules would flag in that collection's `.bru` files, instead of a
  `.env` — use it when credentials are written into `.bru` files (e.g. local
  seed accounts). Repeatable and combinable with `--secrets`. It reads the
  same scan lint's findings come from, not lint's report: a `docs { }`
  `lint-allow` line (`references/secrets.md`) still loads the value here.
- **It fails closed:** without a `--secrets` or `--secrets-from-bru`, with a
  file or collection it can't read, with no value of 4 or more characters, or
  with a listed value too long to match in every encoding, it exits 2 and
  writes nothing.
- It catches, with no fixed order between the rules: listed values — plain,
  URL-encoded and JSON-escaped, in any letter case — become `<NAME>`, except
  a digits-only listed value, whose digits become `0`; any value under a
  token-, secret-, password- or OTP-like JSON key or query param, or inside an
  object held under one, and, if it has 8 or more characters (16 or more if
  letters only), wherever else it recurs (a share token in a later URL); JWTs and
  `Bearer`/`Basic` credentials; signed-URL params (`X-Amz-*`, `X-Goog-*`,
  `Signature`, `sig`, `Policy`, `Key-Pair-Id`); emails (also server-masked
  `a***@…` and `%40`-encoded); and phone numbers and OTPs (their digits
  become `0`).
- A listed value of 5 or fewer digits is left as is instead of zeroed, but only
  when its name's last segment is one of a fixed allowlist (`port`, `db`,
  `index`, `count`, `limit`, `timeout`, `version`, and a few more like them) —
  every other short numeric name, `PASS`, `PIN1`, `ACCOUNT_ID` included, is
  still scrubbed.
- A value under a name ending `_at`/`_date`/`_time`/`_timestamp`/`_on` is left
  as is when it's an epoch number (10 or 13 digits) or an ISO-8601 date/time,
  even though the name itself looks like a credential
  (`refresh_token_expired_at`); any other value there, or a longer digit run
  that isn't really epoch-shaped, is still scrubbed.
- stderr counts what it replaced per rule, never the values. The rules can't
  know every field your API returns: read the bodies you copy for anything
  else that identifies a person, and ask the user when unsure.

## From the scrubbed report to `example { }`

`bru run --reporter-json` (above) writes an array with one entry per
iteration; each holds `results[]`, one per request **in run order**, each an
object with `request`, `response` and `test.filename` (the request's own
path, e.g. `users/list-users.bru`). The field that becomes an example's
response body is **`response.data`** — already the parsed JSON body,
scrubbed string by string by `scrub-capture.js` same as everywhere else in
the report. `response.status` and `response.statusText` are the example's
`status.code` and `status.text`.

**Select the result by `test.filename`, never by position:** the capture
above runs the login request first, so `results[0]` is always the login
response — never the one you're filling an example for.

```bash
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const r=d[0].results.find((x)=>x.test.filename===process.argv[2]);
if(!r) throw new Error("no result for "+process.argv[2]);
console.log(JSON.stringify(r.response.data,null,2).split("\n").map((l)=>"        "+l).join("\n"))' \
  "$T/scrubbed.json" users/list-users.bru
```

That pretty-prints `response.data` and indents every line **8 spaces** — one
level deeper than `content: '''` itself, exactly as `references/syntax.md`
"Response examples" shows it. Paste the result between `content: '''` and
the closing `'''`. Then lint the file and run it — neither should complain:

```bash
node "<skill-dir>/scripts/lint-bru.js" .
bru run <file>.bru --env dev 2>&1 | grep -E 'Skipping invalid file|Error parsing example content'
```

A silent grep (no output, exit 1) means the example parsed; a non-zero lint
exit or a parse-related line means the indentation or nesting is off
(`references/syntax.md` "Inside `request:`, every section is a block").

## Destructive requests

Tag requests that delete data or change it irreversibly, using the multi-line
form (a one-line `tags: [destructive]` is ignored by `--exclude-tags`):

```bru
meta {
  name: Cancel Order
  type: http
  seq: 4
  tags: [
    destructive
  ]
}

post {
  url: {{baseUrl}}/orders/:id/cancel
  body: none
  auth: inherit
}

params:path {
  id: {{orderId}}
}
```

- Run captures with `--exclude-tags destructive`: excluded requests are not
  sent and don't appear in the run summary.
- Pair each destructive request with one that restores the state (re-create
  the record, change the setting back) and run them together, only when the
  user asks.

## Publishing examples as a page

`bru docs generate -o <file>.html`, run from the collection root, writes one
standalone HTML page for the collection, `example { }` blocks included. It
leaves environments out unless you pass `--envs <names>` or `--all-envs`, and
those embed each included environment's plain `vars { }` values: pass them
only for an environment without credentials. Its `--help` says it links the
git repo by default and `--no-git-link` leaves the link out (unverified).
