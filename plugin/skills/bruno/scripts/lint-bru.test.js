import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatFinding, isCredentialName, lintCollection, lintFile, literalSecrets, loadLang, TOO_LARGE_BYTES } from "./lint-bru.js";

const here = dirname(fileURLToPath(import.meta.url));
const parser = loadLang();
if (!parser) throw new Error("these tests need bru: npm install -g @usebruno/cli@4.3.0");

// A collection in a temp dir: bruno.json plus the given files.
function collection(files) {
  const dir = mkdtempSync(join(tmpdir(), "lint-bru-"));
  const all = { "bruno.json": '{"version":"1","name":"lint","type":"collection"}\n', ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// Line 13 is the first line of `extra`; a `meta` extra line shifts everything below it by one.
const REQ = (name, url, extra = "", meta = "") =>
  `meta {\n  name: ${name}\n  type: http\n  seq: 1\n${meta}}\n\nget {\n  url: ${url}\n  body: none\n  auth: none\n}\n${extra ? "\n" + extra : ""}`;
const POST = (name, url, body, block) =>
  `meta {\n  name: ${name}\n  type: http\n  seq: 1\n}\n\npost {\n  url: ${url}\n  body: ${body}\n  auth: none\n}\n\n${block}`;
const EXAMPLE_BROKEN = "example {\n  name: Broken\n  request: {\n    url: {{baseUrl}}/x\n    method: get\n    mode: text\n    body:text: '''\n      hi\n    '''\n  }\n  response: {\n    status: {\n      code: 200\n      text: OK\n    }\n  }\n}\n";
const EXAMPLE_NAMELESS = "example {\n  request: {\n    url: {{baseUrl}}/x\n    method: get\n    mode: none\n  }\n  response: {\n    status: {\n      code: 200\n      text: OK\n    }\n  }\n}\n";

const CLEAN = {
  "collection.bru": "meta {\n  name: Clean\n}\n\nauth {\n  mode: bearer\n}\n\nauth:bearer {\n  token: {{authToken}}\n}\n",
  "environments/dev.bru": "vars {\n  baseUrl: http://localhost:3000\n  apiKey: {{process.env.API_KEY}}\n  emptyToken: \n  tokenTtl: 3600\n  useApiKey: true\n}\nvars:secret [\n  authToken\n]\n",
  "users/folder.bru": "meta {\n  name: Users\n  seq: 1\n}\n",
  // The example response is a scrubbed OAuth token response (references/secrets.md-style
  // capture): access_token already scrubbed to a placeholder, token_type/expires_in are
  // plain OAuth response fields, never credentials, so the whole file must lint clean.
  // The assert block is also what keeps this request off the new no-tests warning.
  "users/list.bru": "meta {\n  name: List\n  type: http\n  seq: 1\n  tags: [\n    smoke\n  ]\n}\n\nget {\n  url: {{baseUrl}}/users?page=1\n  body: none\n  auth: inherit\n}\n\nparams:query {\n  page: 1\n  ~debug: true\n}\n\nassert {\n  res.status: eq 200\n}\n\ndocs {\n  token: this line is prose, not a credential\n}\n\nscript:post-response {\n  bru.setVar(\"authToken\", res.body.token);\n  const o = { token: res.body.token };\n}\n\nexample {\n  name: Listed\n  request: {\n    url: {{baseUrl}}/users?page=1\n    method: get\n    mode: none\n  }\n  response: {\n    status: {\n      code: 200\n      text: OK\n    }\n    body: {\n      type: json\n      content: '''\n        {\n          \"access_token\": \"<ACCESS_TOKEN>\",\n          \"token_type\": \"Bearer\",\n          \"expires_in\": 3600\n        }\n      '''\n    }\n  }\n}\n",
};

const PROBLEMS = {
  "broken.bru": POST("Broken", "{{baseUrl}}/upload", "multipartForm", "body:multipart {\n  a: b\n}\n"),
  "environments/dev.bru": "vars {\n  baseUrl: http://localhost:3000\n  apiKey: plain-secret-1\n  ~oldToken: plain-secret-2\n}\n",
  "example.bru": REQ("Example", "{{baseUrl}}/x", EXAMPLE_BROKEN + "\n" + EXAMPLE_NAMELESS),
  "inherit.bru": REQ("Inherit", "{{baseUrl}}/inherit").replace("auth: none", "auth: inherit"),
  "jwt.bru": REQ("Jwt", "{{baseUrl}}/jwt", "auth:bearer {\n  token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln\n}\n"),
  "query.bru": REQ("Query", "{{baseUrl}}/orders", "params:query {\n  page: 1\n}\n"),
  "scripts.bru": REQ("Scripts", "{{baseUrl}}/scripts", "script:post-response {\n  bru.setEnvVar(\"authToken\", res.body.token);\n  bru.setEnvVar(\"region\", \"eu\");\n  bru.setCollectionVar(\"lastId\", res.body.id);\n}\n"),
  "tagged.bru": REQ("Tagged", "{{baseUrl}}/tagged", "", "  tags: [smoke]\n"),
  "upload.bru": POST("Upload", "{{baseUrl}}/upload", "multipartForm", "body:multipart-form {\n  file: @file()\n}\n"),
};

const brief = (findings) => findings.map((f) => `${f.file}:${f.line} ${f.level} ${f.rule}`).sort();
const cli = (dir) => spawnSync(process.execPath, [join(here, "lint-bru.js"), dir], { encoding: "utf8" });

test("a clean collection has no findings", () => {
  const { files, findings } = lintCollection(collection(CLEAN), parser.lang);
  assert.equal(files, 4);
  assert.deepEqual(brief(findings), []);
});

test("each planted problem is reported at its file and line, without its value", () => {
  const { files, findings } = lintCollection(collection(PROBLEMS), parser.lang);
  assert.equal(files, 9);
  assert.deepEqual(brief(findings), [
    "broken.bru:13 error parse",
    "bruno.json:1 warn inherit-no-collection",
    "environments/dev.bru:3 error secret-literal",
    "environments/dev.bru:4 error secret-literal",
    "example.bru:1 warn no-tests",
    "example.bru:13 error example",
    "example.bru:31 error example",
    "inherit.bru:1 warn no-tests",
    "jwt.bru:1 warn no-tests",
    "jwt.bru:14 error jwt",
    "jwt.bru:14 error secret-literal",
    "query.bru:1 warn no-tests",
    "query.bru:13 error query-not-on-url",
    "scripts.bru:1 warn no-tests",
    "scripts.bru:14 error persisted-var",
    "scripts.bru:15 warn persisted-var",
    "scripts.bru:16 warn persisted-var",
    "tagged.bru:1 warn no-tests",
    "tagged.bru:5 error inline-tags",
    "upload.bru:1 warn no-tests",
    "upload.bru:14 error empty-file",
  ].sort());
  const text = findings.map(formatFinding).join("\n");
  for (const value of ["plain-secret-1", "plain-secret-2", "eyJhbGciOiJIUzI1NiJ9"]) assert.ok(!text.includes(value));
});

test("in auth:apikey only the value counts as a credential", () => {
  const src = REQ("Key", "{{baseUrl}}/key", "auth:apikey {\n  key: X-Api-Key\n  value: plain-secret-3\n  placement: header\n}\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "key.bru", src)), ["key.bru:1 warn no-tests", "key.bru:15 error secret-literal"].sort());
});

test("a YAML (OpenCollection) collection is reported and not linted further", () => {
  const dir = collection({ "opencollection.yml": "opencollection: 1.0.0\n", "a.bru": "not a bru file\n" });
  const { files, findings } = lintCollection(dir, parser.lang);
  assert.equal(files, 0);
  assert.deepEqual(brief(findings), ["opencollection.yml:1 error opencollection"]);
});

// Fix round 1: a folder.bru's tests { } block runs for every request below
// it, even one with none of its own, and cascades into a nested subfolder
// too (confirmed against the echo server) — no-tests must not fire for
// either. A sibling directory with no such ancestor still warns.
test("no-tests is cleared by a folder.bru tests { } block, cascading into a nested subfolder", () => {
  const dir = collection({
    "sub/folder.bru": 'meta {\n  name: sub\n  seq: 1\n}\n\ntests {\n  test("folder test", function() {});\n}\n',
    "sub/direct.bru": REQ("Direct", "{{baseUrl}}/direct"),
    "sub/deep/folder.bru": "meta {\n  name: deep\n  seq: 1\n}\n",
    "sub/deep/nested.bru": REQ("Nested", "{{baseUrl}}/nested"),
    "other/folder.bru": "meta {\n  name: other\n  seq: 1\n}\n",
    "other/uncovered.bru": REQ("Uncovered", "{{baseUrl}}/uncovered"),
  });
  const { findings } = lintCollection(dir, parser.lang);
  assert.deepEqual(brief(findings), ["other/uncovered.bru:1 warn no-tests"]);
});

// A collection.bru-level tests { } block covers the whole collection, root
// requests included — the root guard in hasAncestorTests, not just the
// per-directory prefix walk.
test("no-tests is cleared everywhere by a collection.bru tests { } block, root requests included", () => {
  const dir = collection({
    "collection.bru": 'meta {\n  name: Ancestor\n}\n\ntests {\n  test("collection test", function() {});\n}\n',
    "root.bru": REQ("Root", "{{baseUrl}}/root"),
    "sub/folder.bru": "meta {\n  name: sub\n  seq: 1\n}\n",
    "sub/direct.bru": REQ("Direct", "{{baseUrl}}/direct"),
  });
  const { findings } = lintCollection(dir, parser.lang);
  assert.deepEqual(brief(findings), []);
});

test("CLI exits 1 on errors, 0 on warnings only, 2 outside a collection", () => {
  const bad = cli(collection(PROBLEMS));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^lint-bru: 9 file\(s\), 11 error\(s\), 10 warning\(s\), 0 suppressed; parser @usebruno\/lang \S+ from bru \S+$/m);
  assert.match(bad.stdout, /^query\.bru:13 {2}error {2}query-not-on-url {2}query param page is only in params:query/m);
  assert.equal(cli(collection(CLEAN)).status, 0);
  assert.equal(cli(collection({ "inherit.bru": PROBLEMS["inherit.bru"] })).status, 0);
  const none = cli(mkdtempSync(join(tmpdir(), "lint-none-")));
  assert.equal(none.status, 2);
  assert.match(none.stderr, /not a collection root/);
});

test("CLI runs when invoked through a symlinked directory", () => {
  const tmp = mkdtempSync(join(tmpdir(), "lint-link-"));
  symlinkSync(here, join(tmp, "scripts"), "dir");
  const r = spawnSync(process.execPath, [join(tmp, "scripts", "lint-bru.js"), collection(CLEAN)], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /lint-bru: 4 file\(s\), 0 error\(s\), 0 warning\(s\)/);
});

// `npx --no-install bru` runs the project's own CLI, so lint must parse with that copy.
test("loadLang prefers the project's own @usebruno/cli", () => {
  const d = mkdtempSync(join(tmpdir(), "lint-local-"));
  const pkg = (name, version) => {
    const p = join(d, "node_modules", "@usebruno", name);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "package.json"), JSON.stringify({ name: `@usebruno/${name}`, version, main: "index.js" }));
    writeFileSync(join(p, "index.js"), "module.exports = { fake: true };\n");
  };
  pkg("cli", "9.9.9");
  pkg("filestore", "0.0.0");
  pkg("lang", "0.0.7");
  const p = loadLang(d);
  assert.equal(p.cliVersion, "9.9.9");
  assert.equal(p.langVersion, "0.0.7");
  assert.equal(p.lang.fake, true);
});

// Fix round 1 & 2: credential-name matching is a word-segment test, not a substring
// test, so `keyword` and a header named `Idempotency-Key` don't false-positive, and
// bru's own auth:oauth2 config fields — access_token_url, token_placement,
// token_header_prefix, token_source, auto_fetch_token, auto_refresh_token (every
// field @usebruno/lang's jsonToBru.js writes into auth:oauth2 that isn't itself a
// credential) — aren't mistaken for credentials. client_secret still is.
test("credential-name matching is a word-segment test, not a substring test", () => {
  const src = [
    "meta {", "  name: Names", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/names?keyword=shoes", "  body: none", "  auth: none", "}", "",
    "params:query {", "  keyword: shoes", "}", "",
    "headers {",
    "  Idempotency-Key: 42aa",
    "  Authorization: literal-auth-value",
    "  X-Api-Key: literal-apikey-value",
    "}", "",
    "auth:oauth2 {",
    "  grant_type: client_credentials",
    "  access_token_url: https://example.com/token",
    "  token_placement: header",
    "  token_header_prefix: Bearer",
    "  token_source: access_token",
    "  auto_fetch_token: true",
    "  auto_refresh_token: false",
    "  client_secret: literal-oauth-secret",
    "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "names.bru", src);
  assert.deepEqual(brief(findings), [
    "names.bru:1 warn no-tests",
    "names.bru:19 error secret-literal",
    "names.bru:20 error secret-literal",
    "names.bru:31 error secret-literal",
  ].sort());
  const text = findings.map(formatFinding).join("\n");
  for (const value of ["literal-auth-value", "literal-apikey-value", "literal-oauth-secret", "42aa"]) assert.ok(!text.includes(value));
});

// Fix round 1 & 2: a credential-named key is flagged inside a JSON body (body:json,
// and an example's captured JSON content) and when it opens a multiline value,
// without printing the value. Empty, templated and scrubbed values are left alone.
// A quoted JSON key may itself use `-` or `.` (x-api-key, api.key), same as any
// other name.
test("secret-literal reaches JSON body keys and multiline-opened keys", () => {
  const Q = "'''";
  const src = [
    "meta {", "  name: BodySecrets", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/body-secrets", "  body: json", "  auth: none", "}", "",
    "body:json {",
    "  {",
    '    "email": "a@b.com",',
    '    "password": "hunter2",',
    '    "token": "",',
    '    "refreshToken": "{{refreshToken}}",',
    '    "apiKey": "<redacted>",',
    '    "x-api-key": "literal-hyphen-key",',
    '    "api.key": "literal-dot-key"',
    "  }",
    "}", "",
    "auth:bearer {",
    "  privateKey: " + Q,
    "    literal-pem-body-line-one",
    "    literal-pem-body-line-two",
    "  " + Q,
    "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "body-secrets.bru", src);
  assert.deepEqual(brief(findings), [
    "body-secrets.bru:1 warn no-tests",
    "body-secrets.bru:16 error secret-literal",
    "body-secrets.bru:20 error secret-literal",
    "body-secrets.bru:21 error secret-literal",
    "body-secrets.bru:26 error secret-literal",
  ].sort());
  const text = findings.map(formatFinding).join("\n");
  for (const value of ["hunter2", "literal-hyphen-key", "literal-dot-key", "literal-pem-body-line-one", "literal-pem-body-line-two"]) assert.ok(!text.includes(value));
});

// Fix round 2: the JSON-body scan is scoped to body:json and example content only
// — a credential-named JSON key written in docs or tests prose, or built inside a
// script, is never flagged (lint-bru does not inspect script code beyond
// setEnvVar/setCollectionVar calls).
test("the JSON-body scan does not reach docs, tests or script blocks", () => {
  const src = [
    "meta {", "  name: DocsTests", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/docs-tests", "  body: none", "  auth: none", "}", "",
    "docs {",
    "  Sample response:",
    "  {",
    '    "apiKey": "shown-in-docs-only"',
    "  }",
    "}", "",
    "tests {",
    '  test("has apiKey", function() {',
    '    const body = { "apiKey": "shown-in-tests-only" };',
    "  });",
    "}", "",
  ].join("\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "docs-tests.bru", src)), []);
});

// Fix round 1: bru run follows a symlinked .bru file but does not descend into a
// symlinked directory.
test("listBruFiles follows a symlinked file but not a symlinked directory", () => {
  const real = collection(CLEAN);
  const dir = mkdtempSync(join(tmpdir(), "lint-symlink-"));
  writeFileSync(join(dir, "bruno.json"), '{"version":"1","name":"link","type":"collection"}\n');
  symlinkSync(join(real, "users", "list.bru"), join(dir, "linked.bru"), "file");
  symlinkSync(join(real, "users"), join(dir, "linked-dir"), "dir");
  const { files } = lintCollection(dir, parser.lang);
  assert.equal(files, 1);
});

// Final fix round: auth is a KEY_PREFIXES segment and passphrase a CRED_SEGMENTS
// entry, shared with scrub-capture.js's isSecretName — probe author-like words
// and *_url too, so none of them flip.
test("isCredentialName: auth-prefixed *Key names and passphrase are credentials; author-like words and *_url stay plain", () => {
  for (const name of ["authKey", "auth_key", "Service-Auth-Key", "passphrase"]) assert.equal(isCredentialName(name), true, name);
  for (const name of ["author", "authority", "auth_url", "authorization_url"]) assert.equal(isCredentialName(name), false, name);
});

test("a literal value under a header named authKey is flagged, without the value", () => {
  const src = REQ("AuthKeyHeader", "{{baseUrl}}/authkey", "headers {\n  authKey: literal-authkey-value\n}\n");
  const findings = lintFile(parser.lang, "request", "authkey.bru", src);
  assert.deepEqual(brief(findings), ["authkey.bru:1 warn no-tests", "authkey.bru:14 error secret-literal"].sort());
  assert.ok(!findings.map(formatFinding).join("\n").includes("literal-authkey-value"));
});

// Final fix round: the JSON-body scan matches every "key": "value" pair on a
// line (not just a whole pretty-printed line), and now also reaches
// body:graphql:vars, one more JSON-scanned block.
test("the JSON-body scan matches every key/value pair on one line, including inside body:graphql:vars", () => {
  const oneLine = [
    "meta {", "  name: OneLineJson", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/one-line-json", "  body: json", "  auth: none", "}", "",
    "body:json {",
    '  {"email":"a@b.test","password":"x"}',
    "}", "",
  ].join("\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "one-line-json.bru", oneLine)), ["one-line-json.bru:1 warn no-tests", "one-line-json.bru:14 error secret-literal"].sort());

  const graphqlVars = [
    "meta {", "  name: GraphqlVars", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/graphql", "  body: graphql", "  auth: none", "}", "",
    "body:graphql {",
    "  query { me { id } }",
    "}", "",
    "body:graphql:vars {",
    "  {",
    '    "apiKey": "literal-graphql-key"',
    "  }",
    "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "graphql-vars.bru", graphqlVars);
  // Also covers fix 1: a graphql request still has json.http, so it gets the
  // no-tests warning like any other http request.
  assert.deepEqual(brief(findings), ["graphql-vars.bru:1 warn no-tests", "graphql-vars.bru:19 error secret-literal"].sort());
  assert.ok(!findings.map(formatFinding).join("\n").includes("literal-graphql-key"));
});

// 2.0.1 fix round, bug 1: a file over the parse cap (bru's own parser can take
// 2.4 GB RSS / 7 s on a 1.5 MB file, and crashes Node's default heap above a few
// MB) gets a `too-large` warn instead of a crash, and the line scans — which
// don't need the parser — still find a real JWT and secret-literal elsewhere.
test("too-large: a file over the parse cap warns instead of crashing, and line scans still run", () => {
  const extra = `docs {\n  ${"x".repeat(TOO_LARGE_BYTES)}\n}\n\nauth:bearer {\n  token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln\n}\n`;
  const src = REQ("Big", "{{baseUrl}}/big", extra);
  const findings = lintFile(parser.lang, "request", "big.bru", src);
  assert.deepEqual(brief(findings), [
    "big.bru:1 warn too-large",
    "big.bru:18 error jwt",
    "big.bru:18 error secret-literal",
  ].sort());
  const tooLarge = findings.find((f) => f.rule === "too-large");
  assert.match(tooLarge.message, /^not parsed: bru's parser needs about 1\.5 GB of memory per MB of \.bru \(\d+\.\d MB\); move large example bodies out or trim them \(references\/capture\.md\)$/);
});

// 2.0.1 fix round, bug 1: the real crash case was a 4.4 MB file; lint (the CLI,
// end to end) must get through one about that size in seconds, not minutes.
test("too-large: lint finishes in seconds on a collection with one ~4.5 MB file", () => {
  const dir = collection({ "huge.bru": REQ("Huge", "{{baseUrl}}/huge", `docs {\n  ${"y".repeat(4_500_000)}\n}\n`) });
  const start = Date.now();
  const r = cli(dir);
  const ms = Date.now() - start;
  assert.ok(ms < 10_000, `lint took ${ms}ms`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^huge\.bru:1 {2}warn {2}too-large/m);
});

// 2.0.1 fix round, bug 2: assert values are operators (isString, eq 200) and
// vars:post-response values are expressions (res.body.token), not literals —
// a credential-shaped key (token, authToken) there is not a leak. The same key
// under vars:pre-request is still a real literal and still gets flagged.
test("secret-literal skips assert and vars:post-response, but still catches vars:pre-request", () => {
  const extra = [
    "assert {",
    "  res.body.data.token: isString",
    "  res.status: eq 200",
    "}",
    "",
    "vars:post-response {",
    "  authToken: res.body.token",
    "}",
    "",
    "vars:pre-request {",
    "  apiKey: literal-pre-request-secret",
    "}",
    "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "assert.bru", REQ("AssertPostResponse", "{{baseUrl}}/x", extra));
  assert.deepEqual(brief(findings), ["assert.bru:23 error secret-literal"]);
  assert.ok(!findings.map(formatFinding).join("\n").includes("literal-pre-request-secret"));
});

// 2.0.1 fix round, bug 3: a legacy `query { }` block reports at its own line,
// not line 1, and its message names the legacy block and the fix.
test("query-not-on-url points at a legacy query { } block's own line, naming it in the message", () => {
  const src = REQ("LegacyQuery", "{{baseUrl}}/orders", "query {\n  page: 1\n}\n");
  const findings = lintFile(parser.lang, "request", "legacy-query.bru", src);
  assert.deepEqual(brief(findings), ["legacy-query.bru:1 warn no-tests", "legacy-query.bru:13 error query-not-on-url"].sort());
  assert.match(findings[0].message, /^query param page is only in the legacy query \{ \} block, so bru run never sends it: rename it params:query and put the params on the url: line \(SKILL\.md\)$/);
});

// 2.1.0 fix 1: a request with neither a tests nor an assert block is reported
// Passed on any status, even a 401; either block present clears the warning.
test("no-tests warns on a request with no tests or assert block; tests or assert clears it", () => {
  const none = REQ("None", "{{baseUrl}}/n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "n.bru", none)), ["n.bru:1 warn no-tests"]);

  const withTests = REQ("WithTests", "{{baseUrl}}/n", 'tests {\n  test("status is 200", function() {\n    expect(res.status).to.equal(200);\n  });\n}\n');
  assert.deepEqual(brief(lintFile(parser.lang, "request", "t.bru", withTests)), []);

  const withAssert = REQ("WithAssert", "{{baseUrl}}/n", "assert {\n  res.status: eq 200\n}\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "a.bru", withAssert)), []);
});

// Fix round 1, minor 2: a disabled (~) assertion doesn't run, so it must not
// count as "has an assert" — no-tests still fires.
test("no-tests still fires when the only assert is disabled", () => {
  const disabled = REQ("Disabled", "{{baseUrl}}/n", "assert {\n  ~res.status: eq 200\n}\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "d.bru", disabled)), ["d.bru:1 warn no-tests"]);
});

// Fix round 1, minor 3: a test( call inside script:post-response runs and is
// reported like any other test (confirmed against the echo server on bru
// 4.3.0, even though it doesn't move bru's own "Tests" summary count), so it
// also clears no-tests.
test("no-tests is cleared by a test( call inside script:post-response", () => {
  const scriptTest = REQ("ScriptTest", "{{baseUrl}}/n", 'script:post-response {\n  test("status is 200", function() {\n    expect(res.status).to.equal(200);\n  });\n}\n');
  assert.deepEqual(brief(lintFile(parser.lang, "request", "s.bru", scriptTest)), []);

  // A plain setVar with no test( call still warns.
  const noTest = REQ("NoScriptTest", "{{baseUrl}}/n", 'script:post-response {\n  bru.setVar("x", 1);\n}\n');
  assert.deepEqual(brief(lintFile(parser.lang, "request", "p.bru", noTest)), ["p.bru:1 warn no-tests"]);
});

// Fix round 2, issue 3: the test( match is anchored to the start of a
// statement, so a RegExp .test(...) call and a commented-out test( don't
// false-negative the no-tests warning.
test("no-tests still fires for a .test(...) regex call or a commented-out test( in script:post-response", () => {
  const regexTest = REQ("RegexTest", "{{baseUrl}}/n", 'script:post-response {\n  if (/x/.test(res.body.id)) {\n    bru.setVar("x", 1);\n  }\n}\n');
  assert.deepEqual(brief(lintFile(parser.lang, "request", "rx.bru", regexTest)), ["rx.bru:1 warn no-tests"]);

  const commentedTest = REQ("CommentedTest", "{{baseUrl}}/n", 'script:post-response {\n  // test("status is 200", function() {});\n  bru.setVar("x", 1);\n}\n');
  assert.deepEqual(brief(lintFile(parser.lang, "request", "ct.bru", commentedTest)), ["ct.bru:1 warn no-tests"]);
});

// 2.1.0 fix 5: a path segment that's only a {{var}} is the wrong style — SKILL.md
// wants :param in the url plus params:path. A segment that's partly a var, a
// query-string var, and the leading {{baseUrl}} are each left alone.
test("inline-var-param warns on a {{var}} path segment, naming the variable; partial, query and base forms are not flagged", () => {
  const flagged = REQ("Flagged", "{{baseUrl}}/devices/{{deviceId}}/status", "assert {\n  res.status: eq 200\n}\n");
  const findings = lintFile(parser.lang, "request", "flagged.bru", flagged);
  assert.deepEqual(brief(findings), ["flagged.bru:8 warn inline-var-param"]);
  assert.match(findings[0].message, /^path segment \{\{deviceId\}\} is a variable, not a path param: use :deviceId in the url plus params:path \(SKILL\.md core rules\)$/);

  const partial = REQ("Partial", "{{baseUrl}}/v{{version}}/x", "assert {\n  res.status: eq 200\n}\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "partial.bru", partial)), []);

  const twoVars = REQ("TwoVars", "{{baseUrl}}/{{a}}-{{b}}", "assert {\n  res.status: eq 200\n}\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "two-vars.bru", twoVars)), []);

  const queryVar = REQ("QueryVar", "{{baseUrl}}/search?x={{term}}", "assert {\n  res.status: eq 200\n}\n");
  assert.deepEqual(brief(lintFile(parser.lang, "request", "query-var.bru", queryVar)), []);
});

// Fix round 1, Minor 1: the triple-quoted credential's finding is pushed at the opening
// line (like 2.1.0 did), with its value filled in as the body lines arrive — so a JWT
// inside the body doesn't end up ordered before it, and an unclosed value still reports.
test("fix round 1 (Minor 1): a JWT inside a credential's triple-quoted value doesn't reorder the triple's own finding after it", () => {
  const src = REQ("JwtTriple", "{{baseUrl}}/jwt", "auth:bearer {\n  privateKey: '''\n    eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln\n  '''\n}\n");
  const findings = lintFile(parser.lang, "request", "jwt-triple.bru", src);
  const secretFinding = findings.find((f) => f.rule === "secret-literal");
  const jwtFinding = findings.find((f) => f.rule === "jwt");
  assert.ok(secretFinding && jwtFinding, "both findings present");
  assert.ok(secretFinding.line < jwtFinding.line, "secret-literal sits at the opening line, before the inner jwt line");
  assert.ok(findings.indexOf(secretFinding) < findings.indexOf(jwtFinding), "findings keep that same order — the opening-line one isn't pushed after the inner one");
});

test("fix round 1 (Minor 1): an unclosed triple-quoted credential value still reports, with the lines collected before EOF", () => {
  const src = ["auth:bearer {", "  privateKey: '''", "    partial-pem-body-line"].join("\n");
  const found = literalSecrets(src).find((s) => s.name === "privateKey");
  assert.ok(found, "the unclosed triple's finding survives instead of being dropped");
  assert.ok(found.value.includes("partial-pem-body-line"));
});

// Fix round 1, Minor 3: a value --secrets-from-bru loads matches what a capture actually
// holds, and a one-line triple-quote's markers never leak into the loaded value.
test("fix round 1 (Minor 3): a body:json credential value with an escaped quote and backslash is decoded, with the raw escaped form kept too", () => {
  const rawValue = 'a\\"b\\\\c@d.test'; // bru source text: a\"b\\c@d.test
  const decodedValue = 'a"b\\c@d.test'; // what that actually decodes to: a"b\c@d.test
  const src = [
    "meta {", "  name: Login", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/login", "  body: json", "  auth: none", "}", "",
    "body:json {", "  {", `    "password": "${rawValue}"`, "  }", "}", "",
  ].join("\n");
  const values = literalSecrets(src).filter((s) => s.name === "password").map((s) => s.value);
  assert.ok(values.includes(decodedValue), "decoded form present");
  assert.ok(values.includes(rawValue), "raw (still-escaped) form kept too");
});

test("fix round 1 (Minor 3): a one-line triple-quoted credential value has its quote markers stripped", () => {
  const src = ["auth:bearer {", "  privateKey: '''pem-body-on-one-line'''", "}"].join("\n");
  const found = literalSecrets(src).find((s) => s.name === "privateKey");
  assert.equal(found.value, "pem-body-on-one-line");
});

// 2.3.0 fix 16: a docs { } `lint-allow <rule>: <name>[, <name>…]` line
// suppresses only that rule's finding for that exact name, only in that file,
// and lintCollection counts the suppression — a negative test's deliberate
// fake credential no longer has to trip secret-literal/jwt with no escape.
// Review round 1, Important 2: a suppressed finding is never dropped — it
// still prints, at level "info" (never "error"/"warn", so the exit code is
// unaffected), naming the rule and field, never the value.
test("fix 16: an allowed name is suppressed to an info line (still visible, still counted); an unlisted name in the same file still errors", () => {
  const src = [
    "meta {", "  name: WrongPassword", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/login", "  body: json", "  auth: none", "}", "",
    "body:json {", "  {", '    "password": "wrongpass123",', '    "apiKey": "leaked-value-999"', "  }", "}", "",
    "tests {", '  test("status is 401", function() {', "    expect(res.status).to.equal(401);", "  });", "}", "",
    "docs {", "  lint-allow secret-literal: password", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "wrongpass.bru", src);
  const secretLiteral = findings.filter((f) => f.rule === "secret-literal");
  assert.equal(secretLiteral.length, 2, "both password and apiKey are still findings");
  const apiKey = secretLiteral.find((f) => f.message.startsWith("apiKey"));
  assert.equal(apiKey.level, "error", "apiKey still errors");
  const passwordInfo = secretLiteral.find((f) => f !== apiKey);
  assert.equal(passwordInfo.level, "info", "password is suppressed, but visible as info");
  assert.match(passwordInfo.message, /^password suppressed by lint-allow/);
  assert.ok(!passwordInfo.message.includes("wrongpass123"), "never the value");
  const { suppressed } = lintCollection(collection({ "wrongpass.bru": src }), parser.lang);
  assert.equal(suppressed, 1);
});

test("fix 16: a lint-allow name that matches no finding in the file warns unused-lint-allow", () => {
  const src = [
    "meta {", "  name: NoMatch", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/x", "  body: none", "  auth: none", "}", "",
    "tests {", '  test("status is 200", function() {', "    expect(res.status).to.equal(200);", "  });", "}", "",
    "docs {", "  lint-allow secret-literal: neverMatches", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "nomatch.bru", src);
  assert.deepEqual(findings.map((f) => f.rule), ["unused-lint-allow"]);
  assert.equal(findings[0].level, "warn");
  assert.match(findings[0].message, /neverMatches/);
});

test("fix 16: a lint-allow line in one file has no effect on the same name in another file", () => {
  const files = {
    "a.bru": [
      "meta {", "  name: A", "  type: http", "  seq: 1", "}", "",
      "post {", "  url: {{baseUrl}}/a", "  body: json", "  auth: none", "}", "",
      "body:json {", "  {", '    "password": "wrongpass123"', "  }", "}", "",
      "tests {", '  test("status is 401", function() {', "    expect(res.status).to.equal(401);", "  });", "}", "",
      "docs {", "  lint-allow secret-literal: password", "}", "",
    ].join("\n"),
    "b.bru": [
      "meta {", "  name: B", "  type: http", "  seq: 1", "}", "",
      "post {", "  url: {{baseUrl}}/b", "  body: json", "  auth: none", "}", "",
      "body:json {", "  {", '    "password": "otherwrong456"', "  }", "}", "",
      "tests {", '  test("status is 401", function() {', "    expect(res.status).to.equal(401);", "  });", "}", "",
    ].join("\n"),
  };
  const { findings, suppressed } = lintCollection(collection(files), parser.lang);
  assert.equal(suppressed, 1);
  assert.ok(!findings.some((f) => f.file === "a.bru" && f.rule === "secret-literal" && f.level === "error"), "a.bru's own allow suppresses its finding");
  assert.ok(findings.some((f) => f.file === "a.bru" && f.rule === "secret-literal" && f.level === "info"), "a.bru's suppression is still visible");
  assert.ok(findings.some((f) => f.file === "b.bru" && f.rule === "secret-literal" && f.level === "error" && f.message.startsWith("password")), "b.bru has no allow of its own, so it still errors");
});

test("fix 16: a lint-allow for one rule doesn't suppress another rule's finding on the same line; 'lint-allow jwt: jwt' is the jwt form", () => {
  const body = (allow) => [
    "meta {", "  name: Jwt", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/jwt", "  body: none", "  auth: none", "}", "",
    "auth:bearer {", "  token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln", "}", "",
    "tests {", '  test("status is 200", function() {', "    expect(res.status).to.equal(200);", "  });", "}", "",
    "docs {", ...allow.map((l) => `  ${l}`), "}", "",
  ].join("\n");

  const onlySecret = lintFile(parser.lang, "request", "a.bru", body(["lint-allow secret-literal: token"]));
  const jwtFinding = onlySecret.find((f) => f.rule === "jwt");
  assert.ok(jwtFinding && jwtFinding.level === "error", "jwt still errors: the secret-literal allow doesn't cover it");
  const secretFinding = onlySecret.find((f) => f.rule === "secret-literal");
  assert.ok(secretFinding && secretFinding.level === "info", "token's secret-literal finding is suppressed to info");

  const both = lintFile(parser.lang, "request", "b.bru", body(["lint-allow secret-literal: token", "lint-allow jwt: jwt"]));
  assert.ok(!both.some((f) => (f.rule === "jwt" || f.rule === "secret-literal") && f.level === "error"), "both suppressed to info once both rules are allowed");
  assert.equal(both.filter((f) => f.level === "info").length, 2);
});

// Review round 1, Important 1: a line that merely *looks* like "docs {" (at
// column 0, inside a script or body:text block) is not a real docs block —
// only the parser's own `docs` field can grant an allow. Both tricks from
// the review's probe1.mjs (script:pre-request, body:text), confirmed to
// leak before this fix.
test("fix 16 / review round 1 Important 1: a line that only looks like docs { } inside a script block is not a real allow", () => {
  const src = [
    "meta {", "  name: Trick", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/x", "  body: none", "  auth: none", "}", "",
    "auth:basic {", "  username: u", "  password: realpass99", "}", "",
    "script:pre-request {", "  const a = 1;", "docs {", "  lint-allow secret-literal: password", "  const b = 2;", "}", "",
    "tests {", '  test("status is 200", function() {', "    expect(res.status).to.equal(200);", "  });", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "trick.bru", src);
  const password = findings.find((f) => f.rule === "secret-literal");
  assert.ok(password && password.level === "error", "the real auth:basic password still errors — the faked docs block never reached it");
});

test("fix 16 / review round 1 Important 1: the same trick inside body:text also fails to suppress", () => {
  const src = [
    "meta {", "  name: Trick", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/x", "  body: text", "  auth: none", "}", "",
    "auth:basic {", "  username: u", "  password: realpass99", "}", "",
    "body:text {", "  hello", "docs {", "  lint-allow secret-literal: password", "}", "",
    "tests {", '  test("status is 200", function() {', "    expect(res.status).to.equal(200);", "  });", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "trick2.bru", src);
  const password = findings.find((f) => f.rule === "secret-literal");
  assert.ok(password && password.level === "error");
});

test("fix 16 / review round 1 Important 1: a file that fails to parse gets no allow at all, even with a real docs { } block", () => {
  const src = [
    "meta {", "  name: Broken", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/upload", "  body: multipartForm", "  auth: none", "}", "",
    "auth:basic {", "  username: u", "  password: realpass99", "}", "",
    "body:multipart {", "  a: b", "}", "",
    "docs {", "  lint-allow secret-literal: password", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "broken.bru", src);
  assert.ok(findings.some((f) => f.rule === "parse" && f.level === "error"), "the file itself fails to parse");
  const password = findings.find((f) => f.rule === "secret-literal");
  assert.ok(password && password.level === "error", "the allow line never applies when json is null");
});

// Review round 1, Important 2: allows never reach a finding inside example { }
// or docs { } — a captured response still needs the scrubber, so a real
// token pasted into an example is always reported in full, even with a
// file-wide "lint-allow jwt: jwt".
test("fix 16 / review round 1 Important 2: lint-allow never suppresses a finding inside example { }", () => {
  const fake = "eyJhbGciOiJub25lIn0.eyJ4IjoxfQ.bad";
  const real = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyZWFsIn0.c2lnbmF0dXJl";
  const src = `meta {\n  name: BadToken\n  type: http\n  seq: 1\n}\n\nget {\n  url: {{baseUrl}}/me\n  body: none\n  auth: bearer\n}\n\nauth:bearer {\n  token: ${fake}\n}\n\ntests {\n  test("s", function() { expect(res.status).to.equal(401); });\n}\n\nexample {\n  name: ok\n  request: {\n    url: {{baseUrl}}/me\n    method: get\n    mode: none\n  }\n  response: {\n    status: {\n      code: 200\n      text: OK\n    }\n    body: {\n      type: json\n      content: '''\n        {"data": "${real}"}\n      '''\n    }\n  }\n}\n\ndocs {\n  lint-allow secret-literal: token\n  lint-allow jwt: jwt\n}\n`;
  const findings = lintFile(parser.lang, "request", "bad-token.bru", src);
  const jwtFindings = findings.filter((f) => f.rule === "jwt");
  assert.equal(jwtFindings.length, 2, "the fake token (auth:bearer) and the real one (example) both still produce a jwt finding");
  assert.equal(jwtFindings.filter((f) => f.level === "info").length, 1, "only the fake one (outside example) is suppressed");
  const exampleJwt = jwtFindings.find((f) => f.level === "error");
  assert.ok(exampleJwt, "the one inside example { } always errors, allow or not");
  assert.ok(!exampleJwt.message.includes(real), "never the value");
});

test("fix 16 / review round 1 Important 2: lint-allow never suppresses a finding inside docs { } itself", () => {
  const fake = "eyJhbGciOiJub25lIn0.eyJ4IjoxfQ.bad";
  const real = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyZWFsIn0.c2lnbmF0dXJl";
  const src = [
    "meta {", "  name: DocsJwt", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/x", "  body: none", "  auth: bearer", "}", "",
    "auth:bearer {", `  token: ${fake}`, "}", "",
    "tests {", '  test("status is 200", function() {', "    expect(res.status).to.equal(200);", "  });", "}", "",
    "docs {", `  sample response token: ${real}`, "  lint-allow secret-literal: token", "  lint-allow jwt: jwt", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "docsjwt.bru", src);
  const jwtFindings = findings.filter((f) => f.rule === "jwt");
  assert.equal(jwtFindings.length, 2);
  assert.equal(jwtFindings.filter((f) => f.level === "error").length, 1, "the one written into docs prose still errors");
});

// Review round 1, Minor 4: a name outside [A-Za-z0-9_.-]+ (a value pasted in
// by mistake) makes the whole line malformed — never echoed back, even in
// the warning that reports it.
test("fix 16 / review round 1 Minor 4: a malformed allow line (a value, not a name) warns without echoing it", () => {
  const src = [
    "meta {", "  name: Malformed", "  type: http", "  seq: 1", "}", "",
    "get {", "  url: {{baseUrl}}/x", "  body: none", "  auth: none", "}", "",
    "tests {", '  test("status is 200", function() {', "    expect(res.status).to.equal(200);", "  });", "}", "",
    "docs {", "  lint-allow secret-literal: password=hunter2xyz", "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "malformed.bru", src);
  assert.deepEqual(findings.map((f) => f.rule), ["malformed-lint-allow"]);
  assert.equal(findings[0].level, "warn");
  assert.equal(findings[0].message, "malformed lint-allow line (references/secrets.md)");
  assert.ok(!findings[0].message.includes("hunter2xyz"), "never echoes the pasted-in value");
  assert.ok(!findings[0].message.includes("password=hunter2xyz"));
});

// Review round 1, Minor 9: allows apply only to request files; in
// collection.bru/folder.bru they're parsed (never silent) but ignored, and
// warn with names only.
test("fix 16 / review round 1 Minor 9: a lint-allow line in collection.bru is ignored, named in a warning, and suppresses nothing", () => {
  const src = [
    "meta {", "  name: f", "}", "",
    "auth:basic {", "  username: u", "  password: realpass99", "}", "",
    "docs {", "  lint-allow secret-literal: password", "}", "",
  ].join("\n");
  const { findings } = lintCollection(collection({ "collection.bru": src }), parser.lang);
  const password = findings.find((f) => f.rule === "secret-literal");
  assert.ok(password && password.level === "error", "the allow never applies outside a request file");
  const ignored = findings.find((f) => f.rule === "lint-allow-ignored");
  assert.ok(ignored && ignored.level === "warn");
  assert.match(ignored.message, /password/);
});

// Review round 2, finding 2: a fake "docs {" line inside a script block (the
// Important 1 trick) sits above the real docs { } block in every example
// this skill writes — anchoring warnings to the *first* "docs {" in the raw
// file pointed at the fake one instead of the real one. The last match is
// the real block here.
test("review round 2, finding 2: an allow-related warning anchors to the real docs { }, not a fake one earlier in the file", () => {
  const src = [
    "meta {", "  name: X", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/x", "  body: none", "  auth: none", "}", "",
    "script:pre-request {", "  const a = 1;", "docs {", "  x", "}", "",
    "docs {", "  lint-allow secret-literal: neverMatches", "}", "",
    "tests {", '  test("s", function() { expect(res.status).to.equal(200); });', "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "x.bru", src);
  const unused = findings.find((f) => f.rule === "unused-lint-allow");
  assert.ok(unused, "still warns");
  assert.equal(unused.line, 19, "anchored to the real docs { } (line 19), not the fake one inside the script (line 15)");
});

// Review round 2, finding 3: a rule other than secret-literal/jwt (a typo, a
// different case) used to be silently ignored — no suppression, no warning.
// Now it warns unknown-lint-allow-rule, naming the rule attempted and the
// name, and the real finding it was aimed at still errors.
test("review round 2, finding 3: an unsupported lint-allow rule warns instead of silently doing nothing", () => {
  const src = [
    "meta {", "  name: X", "  type: http", "  seq: 1", "}", "",
    "post {", "  url: {{baseUrl}}/x", "  body: json", "  auth: none", "}", "",
    "body:json {", "  {", '    "password": "wrongpass1"', "  }", "}", "",
    "docs {", "  lint-allow secret_literal: password", "  lint-allow Secret-Literal: password", "}", "",
    "tests {", '  test("s", function() { expect(res.status).to.equal(200); });', "}", "",
  ].join("\n");
  const findings = lintFile(parser.lang, "request", "x.bru", src);
  const unknown = findings.filter((f) => f.rule === "unknown-lint-allow-rule");
  assert.equal(unknown.length, 2, "one per misspelled rule line");
  assert.ok(unknown.every((f) => f.level === "warn"));
  assert.match(unknown[0].message, /secret_literal/);
  assert.match(unknown[1].message, /Secret-Literal/);
  const password = findings.find((f) => f.rule === "secret-literal");
  assert.ok(password && password.level === "error", "neither misspelled rule actually suppressed the real finding");
});
