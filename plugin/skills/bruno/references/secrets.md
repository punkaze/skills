# Environments and secrets

## Environment files

```bru
vars {
  baseUrl: http://localhost:3000
}
vars:secret [
  authToken
]
```

Secret variable **names** go in `vars:secret [ ]`; their **values are never
written to disk** — set them at runtime or via the GUI. Bruno also supports typed
vars (`@number`, `@boolean`, `@object`) and multiline values with `'''…'''`.

## Where credentials live

A credential-shaped value — anything under a name like `*key*`, `*token*`,
`*secret*`, `*password*`, or an `Authorization` header value — never sits as a
literal in a plain `vars { }` entry or a `.bru` file, enabled or disabled
(`~name:` is still committed). It goes in one of two places:

- a **`vars:secret [ ]`** name, whose value never touches the file, or
- a gitignored **`.env`** file at the collection root.

A script never stores one with `bru.setEnvVar` or `bru.setCollectionVar`:
`bru run` writes those values to disk (`references/chaining.md`). Use
`bru.setVar`. `scripts/lint-bru.js` flags credential-shaped names holding
literal values, JWT-shaped strings and those calls.

A negative test (wrong password, malformed token) can hold a deliberate fake
literal on purpose: name it in that request file's `docs { }` as `lint-allow
secret-literal: <name>[, <name>…]` (the same form for `jwt`) — **request
files only**; the same line in `collection.bru` or `folder.bru` is parsed
(never silent) but ignored, with a warning naming it. It suppresses only
that name's finding, only in that file, and **never one inside `example { }`
or `docs { }` itself** — a captured response still needs the scrubber
(`references/capture.md`), never an allow line, so a real token pasted into
an example is always reported in full. Every suppressed finding still
prints, as a non-failing `info` line naming the rule and field, never the
value, so a suppression is never silent either; a name that never matches a
finding warns `unused-lint-allow`. A real credential still never goes behind
an allow line either way: it belongs in `vars:secret` or `.env`.

## Loading secrets for CLI runs

Reference the secret from the environment file and keep the value in the
collection's gitignored `.env`. `bru run` reads that file itself; in CI, a real
environment variable with the same name works the same way:

```bru
vars {
  baseUrl: http://localhost:3000
  apiKey: {{process.env.API_KEY}}
}
vars:secret [
  signingKey
]
```

```bash
# <collection-root>/.env — gitignored, never committed
API_KEY=replace-me
```

Requests keep using `{{apiKey}}`. Never type a secret literal on the command
line (`--env-var apiKey=…` lands in shell history); pass a `vars:secret` value
only from a variable that is already set: `--env-var signingKey="$SIGNING_KEY"`.

`--secrets-env-file` is not a `.env` loader: it takes the connection settings
of an external secret manager (`BRUNO_*` keys exported from the Bruno app).
Given a plain `KEY=value` file it prints `No recognised BRUNO_* secrets
provider keys found`, and the values never reach `{{process.env.NAME}}`.
External secret managers are outside this skill.

### When the values already live in the app's env file

`{{process.env.NAME}}` also reads variables exported in the shell. If the
project keeps its secrets in its own env file outside the collection (for
example the app's `.env.local` one folder up), load that file for the run
instead of copying the values into a second `.env`:

```bash
(set -a; . ../.env.local; set +a; bru run . -r --env dev)
```

The subshell keeps the values out of your interactive shell. `.` sources the
file as shell, not as plain key-value pairs: only do this for a trusted,
plain `KEY=value` file, quote any value with a space or `$`, and know that a
value containing `$(…)` or backticks executes.

## What the CLI masks in reports

`--reporter-json` reports mask the `Authorization` and `X-Api-Key` headers
(`Bearer ********`) and the values of `.env` entries and of `vars:secret` names
passed with `--env-var`. They do not mask tokens inside response bodies, such
as a login response: add `--reporter-skip-response-body` before sharing a
report from a run that logs in.

## Commit templates, gitignore the real files

Commit `environments/<name>.template.bru` with empty values; gitignore the real
environment files and `.env`. Use `**/` patterns: a pattern containing a slash,
such as `api/environments/*.bru`, only matches relative to the `.gitignore`'s
own directory and silently misses a collection nested anywhere else.

```gitignore
**/environments/*.bru
!**/environments/*.template.bru
.env
```

Check with `--no-index`, which also covers files that are already tracked
(plain `git check-ignore` skips those):

```bash
git check-ignore -v --no-index path/to/collection/environments/dev.bru           # prints the ignoring rule
git check-ignore -v --no-index path/to/collection/environments/dev.template.bru  # prints the ! rule
```

A real env file that is already tracked stays tracked until
`git rm --cached <file>` (your local copy is kept).

## Inspect env files by name only

Never `cat` an environment file or `.env`: the values land in the transcript or
log. List the names:

```bash
sed -nE 's/^[[:space:]]+(~?[A-Za-z0-9_.-]+):.*/\1/p' environments/dev.bru
sed -nE 's/^([A-Za-z0-9_]+)=.*/\1/p' .env
```

## After a leak

A credential that was ever committed (even disabled with `~`, even since
blanked) or printed into a transcript, log or CI output is leaked: rotate or
revoke it. Blanking the line doesn't remove it from git history.
