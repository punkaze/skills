import { test } from "node:test";
import assert from "node:assert/strict";
import {
  slug, pathParams, resourceOf, groupRoutes, resolveAuth,
  renderRequest, renderEnvironment, renderBrunoJson, renderFolder,
  renderCollectionBru, buildCollection, writeCollection, parseArgs,
  normPath, checkDrift, readRequests,
} from "./generate-bruno.js";
import { loadLang, TOO_LARGE_BYTES } from "./lint-bru.js";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------- helpers ----------

test("slug normalizes names", () => {
  assert.equal(slug("Get User by ID"), "get-user-by-id");
  assert.equal(slug("  Create  User!! "), "create-user");
});

test("pathParams extracts :params", () => {
  assert.deepEqual(pathParams("/users/:id/posts/:postId"), ["id", "postId"]);
  assert.deepEqual(pathParams("/users"), []);
});

test("resourceOf uses folder then first segment", () => {
  assert.equal(resourceOf({ path: "/users/:id" }), "users");
  assert.equal(resourceOf({ path: "/users", folder: "people" }), "people");
  assert.equal(resourceOf({ path: "/" }), "root");
});

test("groupRoutes groups by resource", () => {
  const g = groupRoutes([
    { path: "/users", name: "a" },
    { path: "/users/:id", name: "b" },
    { path: "/orders", name: "c" },
  ]);
  assert.deepEqual(Object.keys(g), ["users", "orders"]);
  assert.equal(g.users.length, 2);
});

test("resolveAuth maps shorthands", () => {
  assert.equal(resolveAuth({ auth: true }, {}), "inherit");
  assert.equal(resolveAuth({ auth: false }, {}), "none");
  assert.equal(resolveAuth({ auth: "bearer" }, {}), "bearer");
  assert.equal(resolveAuth({}, { auth: { type: "bearer" } }), "inherit");
  assert.equal(resolveAuth({}, {}), "none");
});

// ---------- renderRequest ----------

test("renderRequest emits params:query, not legacy query", () => {
  const out = renderRequest(
    { method: "GET", path: "/users", name: "List Users", query: { page: 1, limit: 10 } },
    1, {}
  );
  assert.match(out, /params:query \{/);
  assert.doesNotMatch(out, /\nquery \{/);
  assert.match(out, /page: 1/);
});

// bru run sends only the url: line; params:query alone is never sent.
test("renderRequest puts query params on the url line and mirrors them in params:query", () => {
  const out = renderRequest(
    { method: "GET", path: "/users/:id", name: "Get User", query: { expand: "profile", limit: 10 } },
    1, {}
  );
  assert.match(out, /url: \{\{baseUrl\}\}\/users\/:id\?expand=profile&limit=10\n/);
  assert.match(out, /params:query \{\n {2}expand: profile\n {2}limit: 10\n\}/);
});

test("renderRequest appends with & when the path already has a query", () => {
  const out = renderRequest(
    { method: "GET", path: "/search?type=user", name: "Search", query: { q: "{{term}}" } },
    1, {}
  );
  assert.match(out, /url: \{\{baseUrl\}\}\/search\?type=user&q=\{\{term\}\}\n/);
});

test("renderRequest leaves the url alone without query params", () => {
  const out = renderRequest({ method: "GET", path: "/users", name: "List" }, 1, {});
  assert.match(out, /url: \{\{baseUrl\}\}\/users\n/);
});

test("renderRequest keeps :param in url and emits params:path", () => {
  const out = renderRequest({ method: "GET", path: "/users/:id", name: "Get User" }, 2, {});
  assert.match(out, /url: \{\{baseUrl\}\}\/users\/:id/);
  assert.match(out, /params:path \{/);
  assert.match(out, /\n {2}id: /);
  assert.doesNotMatch(out, /\{\{id\}\}/);
});

test("renderRequest uses auth: inherit for authed child, no inline token block", () => {
  const out = renderRequest({ method: "GET", path: "/users", name: "List", auth: true }, 1, {});
  assert.match(out, /auth: inherit/);
  assert.doesNotMatch(out, /auth:bearer \{/);
});

test("renderRequest emits auth:bearer block only for explicit bearer", () => {
  const out = renderRequest({ method: "GET", path: "/me", name: "Me", auth: "bearer" }, 1, {});
  assert.match(out, /auth: bearer/);
  assert.match(out, /auth:bearer \{\n {2}token: \{\{authToken\}\}/);
});

test("renderRequest emits body:json + Content-Type for POST with body", () => {
  const out = renderRequest(
    { method: "POST", path: "/users", name: "Create", body: { name: "x" } }, 1, {}
  );
  assert.match(out, /body: json/);
  assert.match(out, /body:json \{/);
  assert.match(out, /Content-Type: application\/json/);
});

test("renderRequest emits meta tags, token-capture script, and test presets", () => {
  const out = renderRequest(
    { method: "POST", path: "/auth/login", name: "Login", body: { email: "" },
      tags: ["smoke", "auth"], script: "token-capture", tests: ["status-200"] }, 1, {}
  );
  // A one-line `tags: [a, b]` parses as a string, which --tags ignores.
  assert.match(out, /\n {2}tags: \[\n {4}smoke\n {4}auth\n {2}\]\n\}/);
  assert.match(out, /script:post-response \{/);
  assert.match(out, /bru\.setVar\("authToken", res\.body\.token\)/);
  assert.doesNotMatch(out, /setEnvVar/);
  assert.match(out, /tests \{/);
  assert.match(out, /expect\(res\.status\)\.to\.equal\(200\)/);
});

// ---------- environment / bruno.json / folder ----------

test("renderEnvironment writes vars and vars:secret names only (no secret values)", () => {
  const out = renderEnvironment({
    name: "dev", baseUrl: "http://localhost:3000",
    vars: { userId: 1 }, secretVars: ["authToken", "apiKey"],
  });
  assert.match(out, /vars \{\n {2}baseUrl: http:\/\/localhost:3000/);
  assert.match(out, /userId: 1/);
  assert.match(out, /vars:secret \[\n {2}authToken,\n {2}apiKey\n\]/);
  assert.doesNotMatch(out, /\n {2}authToken:/);
});

test("renderBrunoJson omits ignore unless provided", () => {
  const a = renderBrunoJson({ name: "My API" });
  assert.match(a, /"version": "1"/);
  assert.match(a, /"type": "collection"/);
  assert.doesNotMatch(a, /ignore/);
  const b = renderBrunoJson({ name: "My API", ignore: ["node_modules"] });
  assert.match(b, /"ignore"/);
});

test("renderFolder writes name and seq", () => {
  assert.equal(renderFolder("users", 2), "meta {\n  name: Users\n  seq: 2\n}\n");
});

// ---------- collection.bru ----------

test("renderCollectionBru emits bearer auth for the collection root", () => {
  const out = renderCollectionBru({ name: "My API", auth: { type: "bearer" } });
  assert.match(out, /meta \{\n {2}name: My API\n\}/);
  assert.match(out, /auth \{\n {2}mode: bearer\n\}/);
  assert.match(out, /auth:bearer \{\n {2}token: \{\{authToken\}\}\n\}/);
});

test("renderCollectionBru emits basic auth with username/password vars", () => {
  const out = renderCollectionBru({ name: "My API", auth: { type: "basic" } });
  assert.match(out, /auth \{\n {2}mode: basic\n\}/);
  assert.match(out, /auth:basic \{\n {2}username: \{\{username\}\}\n {2}password: \{\{password\}\}\n\}/);
});

test("renderCollectionBru defaults to mode none without manifest auth", () => {
  const out = renderCollectionBru({ name: "My API" });
  assert.match(out, /auth \{\n {2}mode: none\n\}/);
  assert.doesNotMatch(out, /auth:bearer/);
});

// ---------- assembler / writer / CLI ----------

const MANIFEST = {
  name: "My API", baseUrl: "http://localhost:3000",
  auth: { type: "bearer" },
  environments: [{ name: "dev", baseUrl: "http://localhost:3000", secretVars: ["authToken"] }],
  routes: [
    { method: "POST", path: "/auth/login", name: "Login", body: { email: "" },
      auth: false, script: "token-capture", tests: ["status-200"] },
    { method: "GET", path: "/users/:id", name: "Get User", auth: true, tests: ["status-200"] },
  ],
};

test("buildCollection returns expected file map", () => {
  const files = buildCollection(MANIFEST);
  const keys = Object.keys(files);
  assert.ok(keys.includes("bruno.json"));
  assert.ok(keys.includes("collection.bru"));
  assert.match(files["collection.bru"], /mode: bearer/);
  assert.ok(keys.includes("environments/dev.bru"));
  assert.ok(keys.includes("auth/folder.bru"));
  assert.ok(keys.includes("auth/login.bru"));
  assert.ok(keys.includes("users/folder.bru"));
  assert.ok(keys.includes("users/get-user.bru"));
});

// bru run orders folders alphabetically unless folder.bru has meta { seq }.
test("buildCollection numbers folders in order of each resource's first route", () => {
  const files = buildCollection({
    name: "Order", baseUrl: "http://localhost:3000",
    routes: [
      { method: "POST", path: "/session/login", name: "Login" },
      { method: "GET", path: "/accounts", name: "List Accounts" },
      { method: "POST", path: "/session/logout", name: "Logout" },
      { method: "GET", path: "/2024/report", name: "Report" },
    ],
  });
  assert.match(files["session/folder.bru"], /\n {2}seq: 1\n/);
  assert.match(files["accounts/folder.bru"], /\n {2}seq: 2\n/);
  assert.match(files["2024/folder.bru"], /\n {2}seq: 3\n/);
  assert.match(files["session/logout.bru"], /\n {2}seq: 2\n/);
});

test("writeCollection writes, then is idempotent without --force", () => {
  const out = mkdtempSync(join(tmpdir(), "bruno-test-"));
  const files = buildCollection(MANIFEST);
  const r1 = writeCollection(files, out, {});
  assert.ok(r1.written.length > 0);
  assert.ok(existsSync(join(out, "users/get-user.bru")));
  const r2 = writeCollection(files, out, {});
  assert.equal(r2.written.length, 0);
  assert.equal(r2.skipped.length, r1.written.length);
});

test("writeCollection --dry-run writes nothing", () => {
  const out = mkdtempSync(join(tmpdir(), "bruno-test-"));
  const files = buildCollection(MANIFEST);
  const r = writeCollection(files, out, { dryRun: true });
  assert.ok(r.written.length > 0);
  assert.equal(existsSync(join(out, "bruno.json")), false);
});

test("writeCollection --force overwrites", () => {
  const out = mkdtempSync(join(tmpdir(), "bruno-test-"));
  const files = buildCollection(MANIFEST);
  writeCollection(files, out, {});
  writeFileSync(join(out, "bruno.json"), "STALE");
  writeCollection(files, out, { force: true });
  assert.notEqual(readFileSync(join(out, "bruno.json"), "utf8"), "STALE");
});

test("writeCollection refuses paths outside --out and writes nothing", () => {
  const out = mkdtempSync(join(tmpdir(), "bruno-test-"));
  for (const m of [
    { environments: [{ name: "../../evil", vars: {} }], routes: [] },
    { routes: [{ name: "a", method: "GET", path: "/a", folder: "../escape" }] },
    { routes: [{ name: "a", method: "GET", path: "/a", folder: ".." }] },
  ]) {
    const files = buildCollection({ name: "x", ...m });
    assert.throws(() => writeCollection(files, out, {}), /outside --out/);
  }
  assert.equal(existsSync(join(out, "bruno.json")), false);
  const nested = buildCollection({ name: "x", routes: [{ name: "a", method: "GET", path: "/a", folder: "admin/users" }] });
  assert.ok(writeCollection(nested, out, {}).written.includes("admin/users/a.bru"));
});

test("parseArgs reads flags", () => {
  const a = parseArgs(["--manifest", "m.json", "--out", "o", "--force"]);
  assert.equal(a.manifest, "m.json");
  assert.equal(a.out, "o");
  assert.equal(a.force, true);
  assert.equal(a.dryRun, false);
});

// Skills are usually installed as a symlinked directory (~/.claude/skills/x ->
// ~/.agents/skills/x). Node resolves import.meta.url through the symlink but
// not process.argv[1], so a naive "am I main?" check silently does nothing.
test("CLI runs when invoked through a symlinked directory", async () => {
  const { symlinkSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const here = dirname(fileURLToPath(import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "bruno-link-"));
  symlinkSync(here, join(tmp, "scripts"), "dir");
  const out = join(tmp, "out");
  const stdout = execFileSync(process.execPath, [
    join(tmp, "scripts", "generate-bruno.js"),
    "--manifest", join(here, "..", "references", "sample-manifest.json"),
    "--out", out,
  ], { encoding: "utf8" });
  assert.match(stdout, /wrote \d+ file\(s\)/);
  assert.ok(existsSync(join(out, "bruno.json")));
});

// ---------- drift check ----------

test("normPath strips a leading {{var}} or scheme://host and the query string", () => {
  assert.equal(normPath("{{baseUrl}}/users/:id/?expand=1"), "/users/:id");
  assert.equal(normPath("https://api.example.com/users"), "/users");
  assert.equal(normPath("/search?type=user"), "/search");
});

test("checkDrift reports unparsed, param-name, method, missing and extra drift", () => {
  const rows = checkDrift(
    [
      { method: "GET", path: "/users" },
      { method: "GET", path: "/notes/:noteId" },
      { method: "POST", path: "/orders" },
      { method: "DELETE", path: "/sessions" },
    ],
    [
      { method: "get", url: "{{baseUrl}}/users?page=1", file: "users/list.bru" },
      { method: "get", url: "{{baseUrl}}/notes/:noteSlug", file: "notes/get.bru" },
      { method: "put", url: "{{baseUrl}}/orders", file: "orders/create.bru" },
      { method: "get", url: "{{baseUrl}}/legacy", file: "legacy/old.bru" },
      { unparsed: true, file: "broken.bru" },
    ],
  );
  assert.deepEqual(rows, [
    ["unparsed", "-", "-", "-", "-", "broken.bru"],
    ["params", "GET", "/notes/:noteId", "GET", "/notes/:noteSlug", "notes/get.bru"],
    ["method", "POST", "/orders", "PUT", "/orders", "orders/create.bru"],
    ["missing", "DELETE", "/sessions", "-", "-", "-"],
    ["extra", "-", "-", "GET", "/legacy", "legacy/old.bru"],
  ]);
});

// 2.1.0 fix 2: a {{var}} path segment is a style issue (lint's inline-var-param),
// not drift — it matches a manifest :param position with no row.
test("checkDrift: a {{var}} path segment matches a manifest :param, no row (fix 2)", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/devices/:id/status" }],
    [{ method: "get", url: "{{baseUrl}}/devices/{{deviceId}}/status", file: "devices/status.bru" }],
  );
  assert.deepEqual(rows, []);
});

// 2.1.0 fix 3: a literal test value also matches a manifest :param position,
// with no false `extra` + `missing` pair.
test("checkDrift: a literal path segment matches a manifest :param, no row (fix 3)", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/check-code/:subscriptionCode" }],
    [{ method: "get", url: "{{baseUrl}}/check-code/code1", file: "check-code/get.bru" }],
  );
  assert.deepEqual(rows, []);
});

// 2.1.0: an exact route (/users/me) wins over a wildcard route (/users/:id)
// with the same prefix — each request matches only its own route.
test("checkDrift: an exact route wins over a wildcard route with the same prefix", () => {
  const rows = checkDrift(
    [
      { method: "GET", path: "/users/me" },
      { method: "GET", path: "/users/:id" },
    ],
    [
      { method: "get", url: "{{baseUrl}}/users/me", file: "users/me.bru" },
      { method: "get", url: "{{baseUrl}}/users/123", file: "users/get.bru" },
    ],
  );
  assert.deepEqual(rows, []);
});

// 2.1.0: several requests with different literal values (a success and a
// failure case, common in e2e suites) can all match one wildcard route.
test("checkDrift: several requests with different literal param values all match one route", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/check-code/:subscriptionCode" }],
    [
      { method: "get", url: "{{baseUrl}}/check-code/code1", file: "check-code/success.bru" },
      { method: "get", url: "{{baseUrl}}/check-code/code2", file: "check-code/failure.bru" },
    ],
  );
  assert.deepEqual(rows, []);
});

// 2.1.0 fix round 1: a route matched exactly by one request must stay
// available for another request to wildcard-match — the route isn't
// "consumed" by the first match.
test("checkDrift: a literal request is not orphaned when the same route also has an exact request", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/users/:id" }],
    [
      { method: "get", url: "{{b}}/users/:id", file: "a.bru" },
      { method: "get", url: "{{b}}/users/42", file: "b.bru" },
    ],
  );
  assert.deepEqual(rows, []);
});

// Same orphaning bug, via the "params" (named-shape) pass instead of an exact
// match: the :uid/:id name mismatch still gets its params row, but /users/42
// must not become a false extra.
test("checkDrift: a literal request is not orphaned when the same route also has a :name-mismatch request", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/users/:id" }],
    [
      { method: "get", url: "{{b}}/users/:uid", file: "a.bru" },
      { method: "get", url: "{{b}}/users/42", file: "b.bru" },
    ],
  );
  assert.deepEqual(rows, [["params", "GET", "/users/:id", "GET", "/users/:uid", "a.bru"]]);
});

// 2.1.0 fix round 2, issue 1: a duplicate manifest route must not overwrite
// another's index in the keyed-pass Map — a single matching request covers
// every route sharing its key, not just the last one built into the Map.
test("checkDrift: a single request covers every duplicate manifest route sharing its key", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/a/:x" }, { method: "GET", path: "/a/:x" }],
    [{ method: "get", url: "{{b}}/a/:x", file: "r.bru" }],
  );
  assert.deepEqual(rows, []);
  const viaWildcard = checkDrift(
    [{ method: "GET", path: "/a/:x" }, { method: "GET", path: "/a/:x" }],
    [{ method: "get", url: "{{b}}/a/1", file: "r.bru" }],
  );
  assert.deepEqual(viaWildcard, []);
});

// 2.1.0 fix round 2, issue 2: the method pass must prefer a route whose path
// matches the request exactly over one that only matches it by wildcard —
// plain findIndex in manifest order could otherwise pick an unrelated
// wildcard route ahead of the one real match that differs only by method.
test("checkDrift: the method pass prefers an exact-path route over a wildcard route", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/users/:id" }, { method: "POST", path: "/users/me" }],
    [{ method: "put", url: "{{b}}/users/me", file: "r.bru" }],
  );
  assert.deepEqual(rows, [
    ["method", "POST", "/users/me", "PUT", "/users/me", "r.bru"],
    ["missing", "GET", "/users/:id", "-", "-", "-"],
  ]);
});

// 2.3.0 fix 11: --check must name every offending file, not just one per
// route key. Review round 1, Minor 7: this was already true in 2.2.0 — these
// are regression tests, not a reproduction of a real bug — and the file
// order here is already what listBruFiles (readRequests' source) guarantees
// (localeCompare), since checkDrift itself has no reason to re-sort it.
test("checkDrift: two extra requests on the same unknown route both get their own row", () => {
  const rows = checkDrift(
    [],
    [
      { method: "get", url: "{{b}}/legacy", file: "legacy/first.bru" },
      { method: "get", url: "{{b}}/legacy", file: "legacy/second.bru" },
    ],
  );
  assert.deepEqual(rows, [
    ["extra", "-", "-", "GET", "/legacy", "legacy/first.bru"],
    ["extra", "-", "-", "GET", "/legacy", "legacy/second.bru"],
  ]);
});

test("checkDrift: two files with params drift against one manifest route both get their own row", () => {
  const rows = checkDrift(
    [{ method: "GET", path: "/users/:id" }],
    [
      { method: "get", url: "{{b}}/users/:uid", file: "users/a.bru" },
      { method: "get", url: "{{b}}/users/:vid", file: "users/c.bru" },
    ],
  );
  assert.deepEqual(rows, [
    ["params", "GET", "/users/:id", "GET", "/users/:uid", "users/a.bru"],
    ["params", "GET", "/users/:id", "GET", "/users/:vid", "users/c.bru"],
  ]);
});

// 2.0.1 fix round, bug 1: the shared parse path (lint-bru.js's parseFile) skips
// bru's own parser above the size cap, so a huge .bru file fails safe as
// `unparsed` here too, the same way a file the parser rejects outright does.
test("readRequests reports a too-large file as unparsed, the same shared parse path lint-bru.js uses", () => {
  const parser = loadLang();
  if (!parser) throw new Error("this test needs bru: npm install -g @usebruno/cli@4.3.0");
  const dir = mkdtempSync(join(tmpdir(), "bruno-toolarge-"));
  writeFileSync(join(dir, "bruno.json"), '{"version":"1","name":"big","type":"collection"}\n');
  writeFileSync(join(dir, "big.bru"), `meta {\n  name: Big\n  type: http\n  seq: 1\n}\n\nget {\n  url: {{baseUrl}}/big\n  body: none\n  auth: none\n}\n\ndocs {\n  ${"x".repeat(TOO_LARGE_BYTES)}\n}\n`);
  assert.deepEqual(readRequests(dir, parser.lang), [{ unparsed: true, file: "big.bru" }]);
});

test("parseArgs reads --check", () => {
  assert.equal(parseArgs(["--check"]).check, true);
  assert.equal(parseArgs([]).check, false);
});

test("parseArgs reads --no-missing", () => {
  assert.equal(parseArgs(["--check", "--no-missing"]).noMissing, true);
  assert.equal(parseArgs([]).noMissing, false);
});

test("--check prints no drift for a fresh collection, then TSV rows and exit 1 on drift", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const manifest = join(here, "..", "references", "sample-manifest.json");
  const out = mkdtempSync(join(tmpdir(), "bruno-check-"));
  const gen = (extra) => spawnSync(process.execPath, [join(here, "generate-bruno.js"), "--manifest", manifest, "--out", out, ...extra], { encoding: "utf8" });
  gen([]);
  const clean = gen(["--check"]);
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /^no drift: 3 route\(s\), 3 request\(s\)$/m);
  rmSync(join(out, "users", "get-user.bru"));
  writeFileSync(join(out, "users", "avatar.bru"), renderRequest({ method: "GET", path: "/users/:userId/avatar", name: "Avatar" }, 9, {}));
  const drift = gen(["--check"]);
  assert.equal(drift.status, 1);
  assert.match(drift.stdout, /^kind\tmethod\tmanifest-path\tcollection-method\tcollection-path\tfile$/m);
  assert.match(drift.stdout, /^missing\tGET\t\/users\/:id\t-\t-\t-$/m);
  assert.match(drift.stdout, /^extra\t-\t-\tGET\t\/users\/:userId\/avatar\tusers\/avatar\.bru$/m);
});

// 2.1.0 fix 4: --no-missing is for a partial suite — a `missing` route (one the
// suite never meant to cover) is dropped, so it alone can't fail the check.
test("--check --no-missing: only missing rows exits 0 and prints the partial-success line", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const manifest = join(here, "..", "references", "sample-manifest.json");
  const out = mkdtempSync(join(tmpdir(), "bruno-nomissing-"));
  const gen = (extra) => spawnSync(process.execPath, [join(here, "generate-bruno.js"), "--manifest", manifest, "--out", out, ...extra], { encoding: "utf8" });
  gen([]);
  rmSync(join(out, "users", "get-user.bru"));
  const r = gen(["--check", "--no-missing"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^no drift: 3 route\(s\), 2 request\(s\) \(missing not checked\)$/m);
});

// --no-missing drops `missing` rows only — any other kind still fails the check.
test("--check --no-missing: an extra row still exits 1, with missing rows left out of the TSV", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const manifest = join(here, "..", "references", "sample-manifest.json");
  const out = mkdtempSync(join(tmpdir(), "bruno-nomissing2-"));
  const gen = (extra) => spawnSync(process.execPath, [join(here, "generate-bruno.js"), "--manifest", manifest, "--out", out, ...extra], { encoding: "utf8" });
  gen([]);
  rmSync(join(out, "users", "get-user.bru"));
  writeFileSync(join(out, "users", "avatar.bru"), renderRequest({ method: "GET", path: "/users/:userId/avatar", name: "Avatar" }, 9, {}));
  const r = gen(["--check", "--no-missing"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^extra\t-\t-\tGET\t\/users\/:userId\/avatar\tusers\/avatar\.bru$/m);
  assert.doesNotMatch(r.stdout, /missing/);
});

test("final fix round: --check with a missing or invalid manifest fails closed: exit 2, nothing on stdout, one line on stderr", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const out = mkdtempSync(join(tmpdir(), "bruno-badmanifest-"));
  const gen = (manifest) => spawnSync(process.execPath, [join(here, "generate-bruno.js"), "--manifest", manifest, "--out", out, "--check"], { encoding: "utf8" });

  const missing = join(out, "missing.json");
  const r1 = gen(missing);
  assert.equal(r1.status, 2);
  assert.equal(r1.stdout, "");
  assert.equal(r1.stderr, `generate-bruno: cannot read manifest ${missing}\n`);

  const bad = join(out, "bad.json");
  writeFileSync(bad, "{not json");
  const r2 = gen(bad);
  assert.equal(r2.status, 2);
  assert.equal(r2.stdout, "");
  assert.equal(r2.stderr, "generate-bruno: invalid manifest JSON\n");
});
