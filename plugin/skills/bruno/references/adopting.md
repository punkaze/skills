# Adopting an existing collection

Run this checklist from the collection root before adding to a collection
someone else built, and fix what each step finds first. No step prints a
credential value.

## 1. Lint

```bash
node "<skill-dir>/scripts/lint-bru.js" .
```

Lint parses every file with the installed bru's parser and reports, by file
and line, what `bru run` gets wrong without failing: skipped files, `.bru`
files too large for the parser to handle safely, `example { }` blocks it
would drop, query params only in `params:query`, empty `@file()`, one-line
tags, JWT-shaped strings, credential-shaped names holding literal values,
`bru.setEnvVar` / `bru.setCollectionVar` calls, whose values `bru run` writes
to disk, a request with no `tests` or `assert` block (`no-tests`: it passes
on any status, even a 401), and a `{{var}}` used where a path param belongs
(`inline-var-param`). Each message names the reference file with the fix.
Rotate any credential it finds (`references/secrets.md`). A deliberate fake
in a negative test can be named as a `lint-allow` line instead — it still
prints as a visible `info` line, and a stale one warns `unused-lint-allow`
(`references/secrets.md`).

## 2. Nothing is skipped at run time

Check the env's `baseUrl` points at a local or dev server first. Untagged
DELETE/POST requests still run whatever `--exclude-tags` says, so look for
them before running against anything but a throwaway local server. Then
exclude destructive requests (`references/capture.md`):

```bash
L=$(mktemp -d); trap 'rm -r "$L"' EXIT
bru run . -r --env <env> --exclude-tags destructive > "$L/run.log" 2>&1
grep -nE 'Skipping invalid file|Error parsing example content' "$L/run.log"
git status --short
```

`git status` lists any tracked environment file or `collection.bru` the run
rewrote through `bru.setEnvVar` or `bru.setCollectionVar`
(`references/chaining.md`); restore it with `git checkout -- <file>`.

## 3. Environment files are gitignored

```bash
git check-ignore -v --no-index environments/*.bru
```

It prints the ignoring rule for each ignored file. Fix the rules per
`references/secrets.md`.

## 4. One auth layer

```bash
grep -rlE --include='*.bru' '^auth:(bearer|basic) \{' . | grep -v 'collection.bru$'
grep -rliE --include='*.bru' '^[[:space:]]+authorization:' .
```

Collections pick up several layers: per-request `auth:bearer` blocks,
`Authorization` headers on requests or in `collection.bru`. Flatten them to
collection `auth` in `collection.bru` plus `auth: inherit` on requests; keep a
per-request block only where a request truly needs different auth.

## 5. Every folder has a `seq`

```bash
find . -type d ! -name . ! -path './environments*' ! -path '*/node_modules*' ! -path '*/.git*' -exec sh -c 'grep -qs "^  seq:" "$1/folder.bru" || echo "$1"' _ {} \;
```

Ignore folders that hold no requests (such as `fixtures`). Order the rest with
`folder.bru` `meta { seq }`, login first, and write the producer → consumer
map into `collection.bru` `docs { }` (`references/chaining.md`).

## 6. Requests match the code's routes

When the API's code is at hand, write a routes manifest from it
(`references/routes.schema.json`) and compare it with the collection. SKILL.md
says not to write a per-framework regex route scanner; a **one-off** script
that joins a mount table you read by hand (prefix → router file) with the
routes read from each file is fine — the difference is reusability, not
tooling. Reading Express routes by hand, watch for:

- the first matching registration wins, so a later duplicate route never runs;
- a commented-out route (`// router.get(...)`) still reads like a live one;
- a controller method defined but never mounted on any router;
- the same router mounted under several prefixes — one route, several paths.

Then compare with the collection:

```bash
node "<skill-dir>/scripts/generate-bruno.js" --manifest routes.json --out . --check
```

Each TSV row is a route with no request (`missing`), a request with no route
(`extra`, often dead), a pair whose path-param names differ (`params`, such
as `:noteId` against `:noteSlug`), a pair whose method differs (`method`), or
a file it couldn't parse (`unparsed`). A manifest `:param` matches any one
segment on the request side — a literal, a `{{var}}`, or a `:name` — so a
hardcoded test value or a `{{var}}` path segment is not drift. Fix or delete
requests until it prints `no drift`.

Add `--no-missing` when the collection is deliberately partial — a test
suite that covers only part of the API, or one living beside a full
collection — so an untested route doesn't fail the check; run without it on
a collection meant to cover the whole API, so a dropped route still shows.
