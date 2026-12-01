# Verified behaviors

Every behavior this skill states about `bru` is a row below, checked against
**bru 4.4.0** (`@usebruno/lang` 0.42.0; also passed on 4.3.0) by running requests against a local
HTTP echo server. **Key** names the case in `scripts/verify-bru.js`, which
re-checks the rows against the installed bru:

```bash
node "<skill-dir>/scripts/verify-bru.js"
node "<skill-dir>/scripts/verify-bru.js" --bru ./node_modules/.bin/bru --only setenvvar,skip
```

It prints `<key>  ok|FAIL  <what it saw>` per case and exits 1 on any FAIL.
Its requests go only to 127.0.0.1, and its collections live in the OS temp
directory. A FAIL means the installed bru behaves differently from the row:
trust what it saw over these docs.

| Behavior | Status | Key |
|---|---|---|
| A query param only in `params:query` is not sent; the `url:` line is | verified | `query-url-only` |
| An unparseable file is skipped with `Skipping invalid file` on stderr; the summary counts it as `Skipped`, and bru still prints PASS and exits 0, even with `--bail` | verified | `skip` |
| A request with no `tests` or `assert` block is reported Passed no matter the response status, even a 401 | verified | `no-tests` |
| A `tests { }` block in `collection.bru` or a `folder.bru` runs for a request below it with none of its own, cascading into a nested subfolder too; `assert { }` is not valid syntax in either file (a parse error, not a runtime skip) | verified | `ancestor-tests` |
| A broken `example { }` is dropped with `Error parsing example content` on stderr; its request still runs and is not counted `Skipped` in the summary — only a file the parser rejects outright is | verified | `skip` |
| A one-line `tags: [x]` is passed over by `--tags` and `--exclude-tags`; the multi-line form works | verified | `tags` |
| Requests left out by `--exclude-tags` are not sent and not named in the run output | verified | `tags` |
| Unset and disabled (`~`) variables are sent as literal `{{name}}` text, percent-encoded in a URL path | verified | `unset` |
| Subfolders run before a directory's own requests; `folder.bru` `seq` orders folders; request `seq` orders requests | verified | `folder-seq` |
| Without `seq`, folders run in name order | verified | `folder-alpha` |
| `bru.setVar` values carry across paths in one invocation, not into the next one, and never reach disk | verified | `setvar` |
| `bru run <login-folder> <consumer-folder> -r` runs the login folder first and the consumer folder sees the `bru.setVar` value; the consumer folder run alone does not, and neither does it when the arguments are given in the opposite order (argument order governs, not `seq` or folder name) | verified | `multi-folder-chain` |
| `bru.setEnvVar` values are written into the file given by `--env` or `--env-file`; a `vars:secret` name stays name-only; an `--env-var` value passed through unchanged is not written | verified | `setenvvar` |
| `bru.setCollectionVar` values are written into `collection.bru`, and its `docs { }` block survives | verified | `collvar` |
| `.env` at the collection root feeds `{{process.env.NAME}}`; a write-back keeps the reference, not the value | verified | `dotenv` |
| A variable exported in the shell feeds `{{process.env.NAME}}` | verified | `shell-env` |
| `--reporter-json` masks `Authorization`, `X-Api-Key`, `.env` values and `--env-var` secrets, not response bodies; `--reporter-skip-response-body` drops the bodies | verified | `masking` |
| `auth: inherit` without `collection.bru` sends no `Authorization` header | verified | `inherit` |
| A pre-request script that throws stops its request (exit 1); `--env-var` values reach bodies | verified | `guard` |
| `--env "dev (local)"` selects an environment whose name has spaces | verified | `env-quote` |
| `@file(path)` resolves from the collection root; an empty `@file()` is sent as a 0-byte multipart body with no file parts, and the run exits 0; form-urlencoded bodies are sent encoded; reports show multipart bodies as `_streams` | verified | `upload` |
| The safe sandbox loads the modules listed in `references/sandbox.md`; `--sandbox developer` also loads Node built-ins | verified | `sandbox` |
| Bare `req.getBody()` parses a JSON-typed body; `req.getBody({ raw: true })` returns the string, and an HMAC over it matches | verified | `hmac-raw` |
| `{{vars}}` in a body are still uninterpolated when a pre-request script runs | verified | `hmac-vars` |
| `bru run` fails a `type: ws` request with `Unsupported protocol ws:`; `--exclude-tags ws` leaves it out | verified | `ws` |
| `bru run` outside the collection root fails with "You can run only at the root of a collection" | verified | `root-only` |
| `bru import openapi` writes YAML unless given `--collection-format bru`; imported query params sit only in `params:query`; a `.bru` file in a YAML collection is never run | verified | `import` |
| `--secrets-env-file` does not feed `{{process.env.NAME}}` | verified | `secrets-env-file` |
| `bru docs generate` includes `example { }` blocks and leaves environments out unless given `--envs` or `--all-envs`, which embed plain values | verified | `docs` |
| An unindented blank line inside a block parses like an indented one | verified | `whitespace` |
| `npx --no-install bru` runs the project's pinned copy | verified with bru 3.5.3; this is npm behavior, independent of the bru version | — |
| `bru.setEnvVar` is not written to the environment file | verified with bru 3.5.3 | — |
| The Bruno app keeps `params:query` in step with `url:` | unverified | — |
| How the Bruno app sends `body:ws` messages | unverified | — |
| The Socket.IO frames in `references/websocket.md` | verified against a socket.io 4 server, independent of bru | — |
