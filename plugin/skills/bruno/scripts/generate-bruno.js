#!/usr/bin/env node
import { readFileSync, mkdirSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLang, listBruFiles, parseFile } from "./lint-bru.js";

// ---------- pure helpers ----------

export function slug(str) {
  return String(str).trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function pathParams(path) {
  return [...String(path).matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);
}

export function resourceOf(route) {
  if (route.folder) return route.folder;
  const seg = String(route.path).split("/").filter(Boolean)[0] || "root";
  return seg.replace(/^:/, "").replace(/[^A-Za-z0-9_-]/g, "") || "root";
}

export function groupRoutes(routes) {
  const groups = {};
  for (const r of routes) {
    const key = resourceOf(r);
    (groups[key] ||= []).push(r);
  }
  return groups;
}

export function resolveAuth(route, manifest) {
  const a = route.auth;
  if (a === false) return "none";
  if (typeof a === "string") return a;
  if (a === true) return "inherit";
  const ct = manifest && manifest.auth && manifest.auth.type;
  return ct && ct !== "none" ? "inherit" : "none";
}

function cap(s) {
  return String(s).charAt(0).toUpperCase() + String(s).slice(1);
}

function indentJson(obj, n) {
  const pad = " ".repeat(n);
  return JSON.stringify(obj, null, 2).split("\n").map((l) => pad + l).join("\n");
}

// ---------- renderers ----------

const TEST_PRESETS = {
  "status-200": 'test("status is 200", function() {\n  expect(res.status).to.equal(200);\n});',
  "status-201": 'test("status is 201", function() {\n  expect(res.status).to.equal(201);\n});',
  "status-2xx": 'test("status is 2xx", function() {\n  expect(res.status).to.be.within(200, 299);\n});',
};

export function renderRequest(route, seq, manifest = {}) {
  const method = String(route.method).toLowerCase();
  const auth = resolveAuth(route, manifest);
  const hasBody = ["post", "put", "patch"].includes(method) && route.body != null;
  const L = [];

  L.push("meta {");
  L.push(`  name: ${route.name}`);
  L.push("  type: http");
  L.push(`  seq: ${seq}`);
  // One-line `tags: [a, b]` parses as the string "[a, b]", which --tags and
  // --exclude-tags ignore. Bruno reads only the multi-line list form.
  if (route.tags && route.tags.length) L.push("  tags: [", ...route.tags.map((t) => `    ${t}`), "  ]");
  L.push("}", "");

  // bru run sends the url: line as written; params:query is only a mirror the
  // GUI keeps in sync. Put every query param on the url or it is never sent.
  // ponytail: values are written raw (no encoding), same as params:query.
  const query = Object.entries(route.query || {});
  const qs = query.length
    ? (String(route.path).includes("?") ? "&" : "?") + query.map(([k, v]) => `${k}=${v}`).join("&")
    : "";
  L.push(`${method} {`);
  L.push(`  url: {{baseUrl}}${route.path}${qs}`);
  L.push(`  body: ${hasBody ? "json" : "none"}`);
  L.push(`  auth: ${auth}`);
  L.push("}", "");

  if (auth === "bearer") {
    L.push("auth:bearer {", "  token: {{authToken}}", "}", "");
  } else if (auth === "basic") {
    L.push("auth:basic {", "  username: {{username}}", "  password: {{password}}", "}", "");
  }

  const pps = pathParams(route.path);
  if (pps.length) {
    L.push("params:path {");
    for (const p of pps) L.push(`  ${p}: `);
    L.push("}", "");
  }

  if (query.length) {
    L.push("params:query {");
    for (const [k, v] of query) L.push(`  ${k}: ${v}`);
    L.push("}", "");
  }

  const headers = { Accept: "application/json", ...(route.headers || {}) };
  if (hasBody) headers["Content-Type"] = "application/json";
  L.push("headers {");
  for (const [k, v] of Object.entries(headers)) L.push(`  ${k}: ${v}`);
  L.push("}", "");

  if (hasBody) {
    L.push("body:json {", indentJson(route.body, 2), "}", "");
  }

  if (route.script === "token-capture") {
    // Use bru.setVar (runtime-only) so the captured token is never written to
    // disk — unlike bru.setEnvVar, whose value bru run (4.x) writes into the
    // environment file.
    L.push("script:post-response {");
    L.push("  if (res.status >= 200 && res.status < 300 && res.body && res.body.token) {");
    L.push('    bru.setVar("authToken", res.body.token);');
    L.push("  }");
    L.push("}", "");
  }

  if (route.tests && route.tests.length) {
    L.push("tests {");
    for (const t of route.tests) {
      const block = TEST_PRESETS[t];
      if (block) for (const line of block.split("\n")) L.push("  " + line);
    }
    L.push("}", "");
  }

  if (route.docs) {
    L.push("docs {", `  ${route.docs}`, "}", "");
  }

  return L.join("\n").replace(/\n+$/, "\n");
}

export function renderEnvironment(env) {
  const L = ["vars {", `  baseUrl: ${env.baseUrl}`];
  for (const [k, v] of Object.entries(env.vars || {})) L.push(`  ${k}: ${v}`);
  L.push("}");
  const secrets = env.secretVars || [];
  if (secrets.length) {
    L.push("vars:secret [");
    L.push(secrets.map((s) => `  ${s}`).join(",\n"));
    L.push("]");
  }
  return L.join("\n") + "\n";
}

export function renderBrunoJson(manifest) {
  const obj = { version: "1", name: manifest.name, type: "collection" };
  if (manifest.ignore && manifest.ignore.length) obj.ignore = manifest.ignore;
  return JSON.stringify(obj, null, 2) + "\n";
}

export function renderFolder(name, seq) {
  return `meta {\n  name: ${cap(name)}\n  seq: ${seq}\n}\n`;
}

// collection.bru at the root is what `auth: inherit` in child requests
// resolves against — without it, "inherited" requests send no auth at all.
export function renderCollectionBru(manifest) {
  const type = (manifest.auth && manifest.auth.type) || "none";
  const L = ["meta {", `  name: ${manifest.name}`, "}", ""];
  L.push("auth {", `  mode: ${type}`, "}");
  if (type === "bearer") {
    L.push("", "auth:bearer {", "  token: {{authToken}}", "}");
  } else if (type === "basic") {
    L.push("", "auth:basic {", "  username: {{username}}", "  password: {{password}}", "}");
  }
  return L.join("\n") + "\n";
}

// ---------- assembler ----------

export function buildCollection(manifest) {
  const files = {};
  files["bruno.json"] = renderBrunoJson(manifest);
  files["collection.bru"] = renderCollectionBru(manifest);
  for (const env of manifest.environments || []) {
    files[`environments/${env.name}.bru`] = renderEnvironment(env);
  }
  const routes = manifest.routes || [];
  const groups = groupRoutes(routes);
  // bru run orders folders alphabetically unless folder.bru has meta { seq }.
  // A Set keeps first-appearance order; Object.entries(groups) would move
  // integer-like folder names ("2024") to the front.
  let folderSeq = 1;
  for (const resource of new Set(routes.map(resourceOf))) {
    files[`${resource}/folder.bru`] = renderFolder(resource, folderSeq++);
    let seq = 1;
    for (const r of groups[resource]) {
      files[`${resource}/${slug(r.name)}.bru`] = renderRequest(r, seq++, manifest);
    }
  }
  return files;
}

// ---------- side effects ----------

export function writeCollection(files, outDir, { force = false, dryRun = false } = {}) {
  // An environment name or route folder from the manifest ("../x") must not
  // write outside outDir. Checked for every file before any is written.
  const root = resolve(outDir);
  for (const rel of Object.keys(files)) {
    const back = relative(root, resolve(root, rel));
    if (!back || back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back)) {
      throw new Error(`generate-bruno: refusing to write outside --out: ${rel}`);
    }
  }
  const written = [];
  const skipped = [];
  for (const [rel, content] of Object.entries(files)) {
    const full = join(outDir, rel);
    if (existsSync(full) && !force) { skipped.push(rel); continue; }
    if (!dryRun) {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    written.push(rel);
  }
  return { written, skipped };
}

// ---------- drift check (--check) ----------

// "{{baseUrl}}/users/:id/?expand=1" and "https://api.example.com/users/:id" -> "/users/:id"
export function normPath(p) {
  const s = String(p)
    .replace(/^(\{\{[^}]+\}\}|[a-z][a-z0-9+.-]*:\/\/[^/]+)/i, "")
    .split(/[?#]/)[0]
    .replace(/\/+$/, "");
  return s.startsWith("/") ? s : `/${s}`;
}

// Only ":name" segments become ":" — a {{var}} or a literal segment stays
// itself. Two :name routes with different param names still line up here; a
// {{var}} or a literal segment never does, so it falls through to the
// wildcard pass below.
export function namedShape(path) {
  return normPath(path).replace(/:[A-Za-z0-9_]+/g, ":");
}

// A RegExp matching normPath(path) literally, except each whole ":name" segment
// becomes a one-segment wildcard: a literal, a {{var}}, or a :name on the
// request side all match it there.
export function wildcardRegex(path) {
  const pattern = normPath(path)
    .split("/")
    .map((seg) => (/^:[A-Za-z0-9_]+$/.test(seg) ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp(`^${pattern}$`);
}

// Method and url of every request file under dir; a file the parser rejects comes back as { unparsed }.
export function readRequests(dir, lang) {
  return listBruFiles(dir)
    .filter((f) => f.kind === "request")
    .flatMap(({ rel }) => {
      try {
        const j = parseFile(lang, "request", readFileSync(join(dir, rel), "utf8"));
        return j.http ? [{ method: j.http.method, url: j.http.url || "", file: rel }] : [];
      } catch {
        return [{ unparsed: true, file: rel }];
      }
    });
}

// Rows of [kind, method, manifest-path, collection-method, collection-path, file].
// Pass order: exact method+path (no row); same method, same :name-shape but
// different param names ("params" — unchanged for :name vs :name); same method,
// matching the route with each manifest :param as a one-segment wildcard — a
// literal, a {{var}}, or a :name on the request side all count (no row, several
// requests can share one route); same wildcard shape but the method differs
// ("method"). Leftovers are missing or extra.
//
// Matched routes stay candidates: a route one request matched exactly must
// still be reachable by another request's wildcard match. Only requests are
// consumed; a route is "missing" only if no request matched it in any pass.
export function checkDrift(routes, requests) {
  // Fix 11 turned out to already name one row per offending file (the
  // per-y iteration below already did); the real gap was order, and that's
  // `readRequests`' job, not this function's — it reads `requests` from
  // `listBruFiles`, which already sorts by file (`localeCompare`, review
  // round 1 Minor 7). A second sort here, by raw character code, would only
  // disagree with that one for paths differing in case.
  const rows = requests.filter((x) => x.unparsed).map((x) => ["unparsed", "-", "-", "-", "-", x.file]);
  const r = routes.map((x) => ({ method: String(x.method).toUpperCase(), path: normPath(x.path) }));
  let q = requests.filter((x) => !x.unparsed).map((x) => ({ method: String(x.method).toUpperCase(), path: normPath(x.url), file: x.file }));
  const covered = new Set();
  // Duplicate manifest routes (same method and path) are covered together.
  const cover = (i) => r.forEach((x, j) => { if (x.method === r[i].method && x.path === r[i].path) covered.add(j); });

  const keyedPasses = [
    [(x) => `${x.method} ${x.path}`, null],
    [(x) => `${x.method} ${namedShape(x.path)}`, "params"],
  ];
  for (const [key, kind] of keyedPasses) {
    // A Map keyed by a single route overwrites a duplicate manifest route's
    // index with the last one sharing that key; group into arrays instead so
    // a match covers every route index that shares it, not just one.
    const routeIdxsByKey = new Map();
    r.forEach((x, i) => {
      const k = key(x);
      const idxs = routeIdxsByKey.get(k);
      if (idxs) idxs.push(i);
      else routeIdxsByKey.set(k, [i]);
    });
    q = q.filter((y) => {
      const idxs = routeIdxsByKey.get(key(y));
      if (!idxs) return true;
      for (const i of idxs) covered.add(i);
      if (kind) rows.push([kind, r[idxs[0]].method, r[idxs[0]].path, y.method, y.path, y.file]);
      return false;
    });
  }

  // Wildcard passes: same method (no row), then any method ("method" row).
  // Every route is a candidate, matched or not, so a request can still land
  // on a route another request already matched exactly or by name.
  q = q.filter((y) => {
    const i = r.findIndex((x) => x.method === y.method && wildcardRegex(x.path).test(y.path));
    if (i === -1) return true;
    cover(i);
    return false;
  });
  // Method pass: a route whose path exactly matches the request's wins over
  // one that only matches it by wildcard — manifest order alone (plain
  // findIndex) could otherwise prefer an unrelated wildcard route ahead of
  // the one real match that differs only by method.
  q = q.filter((y) => {
    let i = r.findIndex((x) => x.path === y.path);
    if (i === -1) i = r.findIndex((x) => wildcardRegex(x.path).test(y.path));
    if (i === -1) return true;
    cover(i);
    rows.push(["method", r[i].method, r[i].path, y.method, y.path, y.file]);
    return false;
  });

  r.forEach((x, i) => { if (!covered.has(i)) rows.push(["missing", x.method, x.path, "-", "-", "-"]); });
  for (const x of q) rows.push(["extra", "-", "-", x.method, x.path, x.file]);
  return rows;
}

// --no-missing drops `missing` rows (an untested route in a partial suite) from
// both the exit code and the TSV; every other kind is still reported in full.
function runCheck(manifest, dir, { noMissing = false } = {}) {
  if (!existsSync(join(dir, "bruno.json"))) {
    console.error(`generate-bruno: ${dir} is not a collection root (no bruno.json)`);
    return 2;
  }
  const parser = loadLang(dir);
  if (!parser) {
    console.error("generate-bruno: --check needs bru: no @usebruno/cli in this project or globally");
    return 2;
  }
  const routes = manifest.routes || [];
  const requests = readRequests(dir, parser.lang);
  const allRows = checkDrift(routes, requests);
  const rows = noMissing ? allRows.filter((row) => row[0] !== "missing") : allRows;
  if (!rows.length) {
    console.log(`no drift: ${routes.length} route(s), ${requests.length} request(s)${noMissing ? " (missing not checked)" : ""}`);
    return 0;
  }
  console.log(["kind", "method", "manifest-path", "collection-method", "collection-path", "file"].join("\t"));
  for (const row of rows) console.log(row.join("\t"));
  return 1;
}

// ---------- CLI ----------

export function parseArgs(argv) {
  const args = { force: false, dryRun: false, check: false, noMissing: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--manifest") args.manifest = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--force") args.force = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--check") args.check = true;
    else if (a === "--no-missing") args.noMissing = true;
    else if (a === "-h" || a === "--help") args.help = true;
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help || !args.manifest || !args.out) {
    console.log("Usage: node generate-bruno.js --manifest <path> --out <dir> [--force] [--dry-run] [--check [--no-missing]]");
    process.exit(args.help ? 0 : 1);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(args.manifest, "utf8"));
  } catch (e) {
    console.error(e instanceof SyntaxError ? "generate-bruno: invalid manifest JSON" : `generate-bruno: cannot read manifest ${args.manifest}`);
    process.exitCode = 2;
    return;
  }
  if (args.check) {
    process.exitCode = runCheck(manifest, args.out, { noMissing: args.noMissing });
    return;
  }
  const files = buildCollection(manifest);
  let written, skipped;
  try {
    ({ written, skipped } = writeCollection(files, args.out, { force: args.force, dryRun: args.dryRun }));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
    return;
  }
  console.log(`${args.dryRun ? "[dry-run] " : ""}wrote ${written.length} file(s) to ${args.out}`);
  if (skipped.length) {
    console.log(`skipped ${skipped.length} existing file(s) (use --force to overwrite)`);
  }
}

// realpath: Node resolves import.meta.url through symlinks but not argv[1], and
// skills are usually installed as symlinked directories.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) main(process.argv.slice(2));
