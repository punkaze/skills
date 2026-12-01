---
name: bruno
description: "Bruno, the Git-friendly API client, and its CLI (bru). Use when authoring or editing .bru requests/collections, generating a collection from an OpenAPI spec or a codebase's routes, writing Bruno tests or scripts, managing environments and secrets, or running collections with `bru run` (local or CI)."
metadata:
  author: piyawat
  version: "2.3.2"
  tags: ["api-client", "bruno", "bru", "http", "testing", "ci"]
---

# Bruno — Author, Generate, and Run .bru Collections

Requires the Bruno CLI 4.2.1 or later: `npm install -g @usebruno/cli`, or the
project's pinned copy via `npx --no-install bru …`. Checked on **bru 4.4.0**
(`references/verified.md`). The bundled scripts need Node.js 18+. `<skill-dir>`
in commands means this skill's base directory. Loaded file by file? Put
`scripts/*.js` and `scripts/package.json` in one temp directory: they import
each other.

**Run `bru --version` first.** On 3.x, tell the user this skill targets bru 4
and its 1.x line covers bru 3: bru 4 writes `bru.setEnvVar` values into the
environment file, bru 3 doesn't. On 4.0–4.2.0, tell the user to upgrade: the
safe sandbox there can leak local files through a symlinked script module
(GHSA-jr7q-m2fh-w96v, fixed in 4.2.1). On another 4.x, run
`node "<skill-dir>/scripts/verify-bru.js"` once to re-check
`references/verified.md` against it.

## Generating a collection — two paths

**Path A — an OpenAPI/Swagger spec exists (preferred).** Look for
`openapi.yaml`, `swagger.json`, or a swagger endpoint, then:

```bash
bru import openapi -s <spec.yaml|url> -o <out-dir> -n "My API" --collection-format bru -g path
```

`--collection-format bru` is required: the default writes `.yml`
(OpenCollection), not `.bru`. `-g path` groups folders by URL; `tags`
(the default) groups by OpenAPI tags.

**Then fix query params — the import drops them.** It writes them only into
`params:query`, so `bru run` never sends them. Append each request's
enabled entries to its `url:` (`?k=v&…`). **Done when** lint reports no
errors.

**Path B — no spec.** Read the codebase and write a **routes manifest**
(schema and field notes `references/routes.schema.json`, example
`references/sample-manifest.json`), then run the bundled generator:

```bash
node "<skill-dir>/scripts/generate-bruno.js" --manifest routes.json --out ./api-collection
```

`--force` overwrites existing files; `--dry-run` writes nothing; `--check`
writes nothing and lists, as TSV, routes missing, extra, or differing in
method or path-param names (exit 1 on any); add `--no-missing` for a partial
suite. Extract routes by reading the code — do **not** write a per-framework
regex route scanner. List the login route first: folders get `meta { seq }`
in manifest order. **Done when**
`--check` prints `no drift`, lint reports no errors, and with the API
running, `bru run . -r --env <env>` from the output dir runs every request.

## Lint after every edit

```bash
node "<skill-dir>/scripts/lint-bru.js" <collection-root>
```

Run after every `.bru` edit, before calling a run green: it parses each file
with bru's own parser and flags what `bru run` gets wrong silently. Fix every
`error` (exit 1); read every `warn`.

## Core rules

- **Every endpoint change updates its `.bru` file in the same commit**: the
  request, `tests` and `example { }` blocks.
- **The `url:` line is what gets sent.** A param only in `params:query` is
  silently dropped: put every enabled param on the URL (`?k=v&…`) and keep
  `params:query` matching it.
- Query params use **`params:query { }`**, NOT legacy `query { }`. Path params
  keep **`:param` in the URL** plus a **`params:path { }`** block, NOT `{{param}}`.
- Requests use **`auth: inherit`** to reuse collection/folder auth; emit
  `auth:bearer` / `auth:basic` blocks only for a per-request override.
- **`bru.setEnvVar` writes to disk:** `bru run` saves the value into the
  environment file. Use `bru.setVar` for tokens and IDs; check `git status`
  after a run (`references/chaining.md`).
- **Green means nothing was skipped.** `bru run` skips a file it can't parse,
  warns on stderr, and still reports `✓ PASS` with exit 0, even with `--bail`.
  A dropped `example { }` is stderr-only, never `Skipped` (an unparseable
  file is both) — **the grep below is the real check**, not the summary.
  A request with no `tests` or `assert` block also passes on any
  status, even a 401 — give each request at least a status test.

## Running with `bru run`

Run from the **collection root** (the directory with `bruno.json`); anywhere
else fails with "You can run only at the root of a collection".

```bash
bru run . -r --env dev # the whole collection, recursively
bru run auth orders -r --env dev # auth first, or orders has no token
bru run . -r --env dev --env-var token=$TOK # one var from shell, no secret in history
bru run . -r --reporter-junit results.xml --reporter-html report.html
bru run . -r --bail --tests-only # CI: stop on first failure, only requests with tests
bru run . -r --tags smoke --exclude-tags wip # meta tags, multi-line form only (references/syntax.md)
L=$(mktemp); trap 'rm -f "$L"' EXIT
bru run . -r --env dev > "$L" 2>&1; rc=$?
if grep -E 'Skipping invalid file|Error parsing example content' "$L"; then false; else (exit $rc); fi
```

`--env` takes the env file's name without `.bru`; quote names with spaces:
`--env "dev (local)"`.

## Reference files — read the one you need

- `references/syntax.md` — any `.bru` edit: full syntax, `collection.bru`, `example { }`.
- `references/chaining.md` — requests feeding each other: order, `bru.setVar`, unset vars.
- `references/secrets.md` — environments, `vars:secret`, `.env`, gitignore, leaks.
- `references/sandbox.md` — `require()` in scripts, HMAC signing, `--sandbox developer`, untrusted collections.
- `references/multipart.md` — file uploads and form bodies.
- `references/capture.md` — filling `example { }`: capture, scrubbing, preflight.
- `references/websocket.md` — `type: ws` requests, Socket.IO servers.
- `references/adopting.md` — taking over an existing collection.
- `references/verified.md` — what was checked on which bru version.
