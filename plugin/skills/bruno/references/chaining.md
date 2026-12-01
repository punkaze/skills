# Chaining requests

When one request produces a value (a token, an ID) that later requests use,
the chain depends on run order, running producer and consumer in one
invocation, and catching unset variables.

## Run order

`bru run` orders each directory like this:

- **Subfolders first, then the directory's own requests.** A request at the
  collection root runs *after* every folder — keep producers such as login
  inside a folder.
- **Folders alphabetically**, unless their `folder.bru` has `meta { seq }`;
  then `seq` wins. Give every folder a `seq`, the login folder first:

```bru
meta {
  name: Auth
  seq: 1
}
```

- **Requests by `meta { seq }`**, not by file name.

The bundled generator writes every `folder.bru` with a `seq` in manifest order.

## Producer and consumer in one invocation

`bru.setVar` values live for one `bru run` invocation:

- `bru run . -r --env dev` — the whole collection; values carry across folders.
- `bru run auth/login.bru orders/create-order.bru --env dev` — several paths in
  one invocation carry values too; list the producer first.
- `bru run auth orders -r --env dev` — the folder form of the same thing:
  list the login folder first and add `-r` so each folder's own subfolders
  run too (`references/verified.md` key `multi-folder-chain`). `bru run
  orders -r --env dev` alone never sees a value only `auth` sets.
- `bru run orders/create-order.bru --env dev` on its own never sees a value
  another request sets.

## Unset variables are sent as literal text

An unset or disabled (`~`) variable is not an error: the request goes out with
the literal `{{name}}` in its URL, header or body (percent-encoded as
`%7B%7Bname%7D%7D` in a URL path), and `bru run` prints no warning. A `{{` or
`%7B%7B` in a server log or request URL means a producer didn't run. Make
consumers fail at the cause:

```bru
script:pre-request {
  if (!bru.getVar("orderId") && !bru.getEnvVar("orderId")) {
    throw new Error("orderId is not set: run orders/create-order.bru first, in the same bru run");
  }
}
```

A pre-request script that throws fails its request, which is then not sent.

## Per-run values in bodies come from variables

Write per-run values (a test user's email, an ID) as `{{vars}}` in bodies, not
literals, so a run can retarget them with `--env-var` instead of editing files:

```bru
body:json {
  {
    "email": "{{userEmail}}",
    "orderId": "{{orderId}}"
  }
}
```

```bash
bru run . -r --env dev --env-var userEmail=qa@example.com
```

## Document the chain

List each producer → consumer pair in `collection.bru`'s `docs { }`:

```bru
meta {
  name: My API
}

docs {
  ## Running requests in order
  - `auth/login.bru` sets `authToken`, used by every request with `auth: inherit`
  - `orders/create-order.bru` sets `orderId`, used by `orders/get-order.bru` and `orders/cancel-order.bru`
}
```

## Variables in scripts

- `bru.setVar(key, val)` / `bru.getVar(key)` — runtime variable: kept in
  memory for one `bru run` invocation, never written to disk. **Use it for
  tokens and IDs that requests pass to each other.**
- `bru.setEnvVar(key, val)` / `bru.getEnvVar(key)` — environment variable.
  **`bru run` writes a changed value into the environment file it ran with**
  (`--env <name>` or `--env-file <path>`) as a plain `name: value` line. A
  name listed in that file's `vars:secret [ ]` stays name-only, and a value
  passed with `--env-var` and left unchanged is not written. Never store a
  credential this way: run with another environment file, the same script
  writes it in plain text.
- `bru.setCollectionVar(key, val)` — collection variable, written into
  `collection.bru` the same way.
- Response: `res.status`, `res.body`, `res.responseTime`.

After a run, `git status` shows any tracked file the run rewrote;
`scripts/lint-bru.js` flags every `setEnvVar` and `setCollectionVar` call. To
run a collection whose scripts call `bru.setEnvVar` without touching its
environment file, run against a temporary copy:

```bash
T=$(mktemp -d); cp environments/dev.bru "$T/dev.bru"
bru run . -r --env-file "$T/dev.bru"
rm -r "$T"
```

Outside a git repo, `git status` has nothing to compare against: `shasum` the
environment files and `collection.bru` before and after instead.

```bash
hashes() { find environments collection.bru -name '*.bru' -type f -exec shasum {} + 2>/dev/null | sort; }
before=$(hashes)
bru run . -r --env dev
after=$(hashes)
[ "$before" = "$after" ] || echo "a run rewrote an environment file or collection.bru"
```

`environments/*.bru` as a literal glob breaks this under zsh: an unmatched
glob (no `environments/` folder) is a shell error there, not an empty
expansion, so the whole command never runs and both hashes come out empty —
silently passing even when `collection.bru` changed. `find` takes each path
as a plain argument, not a glob, so a missing `environments/` only drops
that one path instead of aborting the command. Piping `find` into `xargs
shasum` has the same silent failure for a name with a space — the skill's
own `--env "dev (local)"` example (`references/verified.md` key
`env-quote`) — since `xargs` splits it into two words neither of which
exists; `-exec shasum {} +` passes each path whole instead. The final `sort`
orders `shasum`'s own output lines (by hash, since they differ run to run),
not the file list; the comparison only needs it to be deterministic.
