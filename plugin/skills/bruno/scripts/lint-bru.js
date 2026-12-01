#!/usr/bin/env node
// Lints a Bruno collection with the parser the installed bru runs with.
//   node lint-bru.js [collection-root]
// Prints "file:line  level  rule  message" per finding, then a summary line.
// Exit 1 on any error finding, 2 when the root isn't a collection or bru isn't installed.
// Messages name variables, rules and reference files, never values.
// Does not inspect script code beyond setEnvVar/setCollectionVar calls.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Detection stays a prefix test (header.payload); the trailing optional groups only widen
// the match so the *value* --secrets-from-bru loads includes the signature segment too.
const JWT = /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)?/;
// A leading {{var}} or scheme://host before the path, same as generate-bruno.js's normPath strips.
const LEADING_BASE = /^(\{\{[^}]+\}\}|[a-z][a-z0-9+.-]*:\/\/[^/]+)/i;

// Word segments a name splits into: camelCase, `_`, `-` and `.` boundaries, lowercased.
const nameSegments = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, "$1_$2").split(/[_\-.]+/).filter(Boolean).map((s) => s.toLowerCase());
const CRED_SEGMENTS = new Set(["token", "secret", "password", "passwd", "pwd", "authorization", "apikey", "passphrase"]);
const KEY_PREFIXES = new Set(["api", "access", "private", "secret", "client", "signing", "auth"]);
// Config field names that would otherwise false-positive: every field @usebruno/lang's
// jsonToBru.js writes into an auth:oauth2 block that isn't itself a credential (grant_type,
// username, client_id, scope, state, pkce, credentials_placement/id are never flagged either,
// but don't contain a flagged segment to begin with), plus token_type, a plain field of the
// OAuth token response itself (RFC 6749), never a credential.
const NON_CREDENTIAL_NAMES = new Set([
  "token_placement", "token_header_prefix", "token_query_key", "token_source", "auto_fetch_token", "auto_refresh_token",
  "tokenPlacement", "tokenHeaderPrefix", "tokenQueryKey", "tokenSource", "autoFetchToken", "autoRefreshToken",
  "token_type", "tokenType",
]);

// A credential-shaped name: a whole segment is token/secret/password/..., or
// a `key` segment preceded by api/access/private/secret/client/signing — not a
// substring match, so `keyword` and `Idempotency-Key` don't trigger it.
export function isCredentialName(name) {
  if (/_url$|Url$/.test(name) || NON_CREDENTIAL_NAMES.has(name)) return false;
  const segs = nameSegments(name);
  return segs.some((s, i) => CRED_SEGMENTS.has(s) || (s === "key" && KEY_PREFIXES.has(segs[i - 1])));
}

// ---------- parser ----------

function findCli(from) {
  try {
    return createRequire(resolve(from, "noop.js")).resolve("@usebruno/cli/package.json");
  } catch {}
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return createRequire(join(root, "noop.js")).resolve("@usebruno/cli/package.json");
  } catch {
    return null;
  }
}

// The @usebruno/lang copy `bru run` parses with: the one @usebruno/filestore resolves.
// A project-local CLI (what `npx --no-install bru` runs) wins over the global one.
export function loadLang(from = process.cwd()) {
  const cliPkg = findCli(from);
  if (!cliPkg) return null;
  try {
    const req = createRequire(createRequire(cliPkg).resolve("@usebruno/filestore/package.json"));
    return {
      lang: req("@usebruno/lang"),
      langVersion: req("@usebruno/lang/package.json").version,
      cliVersion: JSON.parse(readFileSync(cliPkg, "utf8")).version,
    };
  } catch {
    return null;
  }
}

// The parser logs "match failed" noise for bad input; keep it off the output.
export function quiet(fn) {
  const saved = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = () => {};
  try {
    return fn();
  } finally {
    [console.log, console.error, console.warn] = saved;
  }
}

// bru's parser (lang.bruToJsonV2) needs roughly 1.5 GB RSS per MB of source, which
// crashes Node's default heap well under a typical saved-example file; skip the
// parser above this cap and let callers fall back to their unparsed/too-large path.
export const TOO_LARGE_BYTES = 1_000_000;

export function parseFile(lang, kind, src) {
  if (Buffer.byteLength(src, "utf8") > TOO_LARGE_BYTES) {
    const err = new Error(`${Buffer.byteLength(src, "utf8")} bytes: too large to parse`);
    err.tooLarge = true;
    throw err;
  }
  if (kind === "env") return quiet(() => lang.bruToEnvJsonV2(src));
  if (kind === "request") return quiet(() => lang.bruToJsonV2(src));
  return quiet(() => lang.collectionBruToJson(src));
}

// ---------- files ----------

// The same walk as bru run: skips node_modules and .git; environments/ at the root holds env files.
// bru run follows a symlinked file but does not descend into a symlinked directory.
export function listBruFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        isDir = false;
        isFile = st.isFile();
      }
      if (isDir) {
        if (e.name !== "node_modules" && e.name !== ".git") walk(full);
        continue;
      }
      if (!isFile || !e.name.endsWith(".bru")) continue;
      const rel = relative(root, full).split(sep).join("/");
      const kind = rel.startsWith("environments/") ? "env"
        : e.name === "collection.bru" || e.name === "folder.bru" ? "folder" : "request";
      out.push({ rel, kind });
    }
  };
  walk(root);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

// ---------- rules ----------

const lineAt = (src, index) => src.slice(0, index).split("\n").length;
// The parser's own reason, without its code frame (which quotes source lines).
const expected = (message) => (String(message).match(/^Expected .*$/m) || ["cannot parse"])[0];
// A JSON "key": "value" pair, as body:json, body:graphql:vars and captured
// example bodies hold them, pretty-printed or packed several to a line. A
// scrub placeholder (<NAME>, <redacted>) is already scrubbed. The value allows
// \" and \\ so an escaped quote never ends the match early.
const JSON_KV = /"([A-Za-z0-9_.-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const SCRUBBED = /^<[A-Za-z0-9_]+>$/;
// A JSON string literal's escapes (\", \\, \n, \uXXXX, ...), decoded the way the value
// actually reads at runtime; the raw (still-escaped) text is kept alongside it since a
// capture may hold either form.
const jsonDecode = (s) => {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
};
// Only these top-level blocks hold literal JSON: a request's own body:json and
// body:graphql:vars, and an example's request/response bodies (both nested
// inside `example { ... }`). docs, tests and script:* are never scanned here
// — see scanLines below.
const JSON_BLOCKS = new Set(["body:json", "body:graphql:vars", "example"]);
// A key opening a multiline value (`privateKey: '''`), before the quoted body.
const TRIPLE_KEY = /^\s*~?([A-Za-z0-9_.-]+)\s*:\s*'''\s*$/;

// Line rules run on every file, parsed or not. One line-by-line scan per file, as
// { line, level, rule, message, name, value, block }: name/value are only set for
// secret-literal and jwt — the literal a credential check flagged — so --secrets-from-bru
// can read a secrets list from the exact same scan scanLines turns into lint findings
// below. block is the enclosing block at that line (null outside any), so scanLines can
// tell a finding inside example { } or docs { } from one anywhere else (review round 1,
// Important 2) — lint-allow never reaches those: a captured response still needs the
// scrubber, never an allow line.
function scanFile(src) {
  const out = [];
  let block = null;
  let inTriple = false;
  let triple = null; // { name, line, lines } while buffering a credential's triple-quoted body
  src.split("\n").forEach((text, i) => {
    const line = i + 1;
    const jwt = text.match(JWT);
    if (jwt) out.push({ line, level: "error", rule: "jwt", message: "JWT-shaped string: move it to vars:secret or .env and rotate it (references/secrets.md)", name: "jwt", value: jwt[0], block });
    if (/@file\(\s*\)/.test(text)) out.push({ line, level: "error", rule: "empty-file", message: "empty @file(): bru run sends an empty multipart body and still passes; point it at a committed fixture (references/multipart.md)" });
    // A quoted JSON credential value, only inside a JSON-scanned block
    // (including a triple-quoted response content line) — never in docs,
    // tests or scripts. One line can hold more than one "key": "value" pair.
    if (JSON_BLOCKS.has(block)) {
      for (const jm of text.matchAll(JSON_KV)) {
        if (jm[2] && !jm[2].includes("{{") && !SCRUBBED.test(jm[2]) && isCredentialName(jm[1])) {
          out.push({ line, level: "error", rule: "secret-literal", message: `${jm[1]} holds a literal value: move it to vars:secret or .env (references/secrets.md)`, name: jm[1], value: jsonDecode(jm[2]), raw: jm[2], block });
        }
      }
    }
    // Pushed as soon as the opening line is read (same position an unclosed value keeps),
    // then its value is filled in as the body lines arrive — so an unclosed triple still
    // reports (with whatever was collected so far) and a JWT inside it doesn't reorder
    // this finding after its own.
    if ((text.match(/'''/g) || []).length % 2) {
      if (!inTriple) {
        const tk = text.match(TRIPLE_KEY);
        if (tk && isCredentialName(tk[1])) {
          triple = { line, level: "error", rule: "secret-literal", message: `${tk[1]} holds a literal value: move it to vars:secret or .env (references/secrets.md)`, name: tk[1], value: "", block };
          out.push(triple);
        } else triple = null;
      } else {
        triple = null;
      }
      inTriple = !inTriple;
      return;
    }
    if (inTriple) {
      if (triple) triple.value = triple.value ? `${triple.value}\n${text}` : text;
      return;
    }
    if (/^\S.*[{[]\s*$/.test(text)) {
      block = text.replace(/\s*[{[]\s*$/, "");
      return;
    }
    if (/^[}\]]\s*$/.test(text)) {
      block = null;
      return;
    }
    if (!block) return;
    if (/^script:|^tests$/.test(block)) {
      const m = text.match(/\bbru\.(setEnvVar|setCollectionVar)\(\s*(?:(["'`])([^"'`]*)\2)?/);
      if (m) {
        const where = m[1] === "setEnvVar" ? "the environment file" : "collection.bru";
        out.push({ line, level: m[3] && isCredentialName(m[3]) ? "error" : "warn", rule: "persisted-var",
          message: `bru.${m[1]}${m[3] ? ` ${m[3]}` : ""}: bru run writes the value into ${where} on disk; use bru.setVar for tokens and IDs (references/chaining.md)` });
      }
      return;
    }
    // assert values are operators (isString, eq 200), and vars:post-response values
    // are expressions (res.body.token), not literals — neither is a credential leak.
    if (block === "docs" || block === "assert" || block === "vars:post-response") return;
    const kv = text.match(/^\s*~?([A-Za-z0-9_.-]+)\s*:\s*(.*?)\s*$/);
    if (!kv || !kv[2] || kv[2].includes("{{")) return;
    // A bare number or boolean is config (tokenTtl: 3600, useApiKey: true), not a credential.
    if (/^(-?\d+(\.\d+)?|true|false)$/.test(kv[2])) return;
    // In auth:apikey, `key` is the header name and `value` the credential.
    const credential = block === "auth:apikey" ? kv[1] === "value" : isCredentialName(kv[1]);
    // A one-line triple-quote (key: '''abc''') never toggles inTriple above (it has two
    // '''s, an even count); strip the markers so the value is the body, not the quotes.
    const value = /^'''[\s\S]*'''$/.test(kv[2]) ? kv[2].slice(3, -3) : kv[2];
    if (credential) out.push({ line, level: "error", rule: "secret-literal", message: `${kv[1]} holds a literal value: move it to vars:secret or .env (references/secrets.md)`, name: kv[1], value, block });
  });
  return out;
}

// docs { } lines "lint-allow <rule>: <name>[, <name>…]" (fix 16), read only from
// the parser's own `docs` string — never from a raw-text block scan. A raw scan
// can be faked by a line that merely looks like "docs {" inside a script or
// body:text block (review round 1, Important 1); the parser can't be, since it
// decides what's really inside docs { } the same way bru run does. A name
// outside [A-Za-z0-9_.-]+ (a value pasted in by mistake) makes its whole line
// malformed — skipped, counted, never echoed (Minor 4). A rule other than
// secret-literal/jwt (a typo, different case) is collected separately — never
// applied, but never silent either (review round 2, finding 3). -> { allow:
// Map<rule, Map<name, used>>, malformed: count, unknownRule: { rule, names }[] },
// for scanLines to apply, and lintFile to warn on any of the three.
function parseLintAllow(docs) {
  const allow = new Map();
  let malformed = 0;
  const unknownRule = [];
  String(docs || "").split("\n").forEach((text) => {
    const m = text.match(/^\s*lint-allow\s+(\S+?)\s*:\s*(.+?)\s*$/);
    if (!m) return;
    const names = m[2].split(",").map((s) => s.trim()).filter(Boolean);
    const valid = names.length > 0 && names.every((n) => /^[A-Za-z0-9_.-]+$/.test(n));
    if (m[1] !== "secret-literal" && m[1] !== "jwt") {
      if (valid) unknownRule.push({ rule: m[1], names });
      else malformed++;
      return;
    }
    if (!valid) {
      malformed++;
      return;
    }
    const byName = allow.get(m[1]) || new Map();
    for (const name of names) byName.set(name, false);
    allow.set(m[1], byName);
  });
  return { allow, malformed, unknownRule };
}

// Applies parseLintAllow's allow map to scanFile's findings. A finding whose
// rule and name both appear in allow is still added — never dropped — but at
// a non-failing "info" level instead of its own, naming the rule and the
// field, never the value, so a suppression is never silent and never changes
// the exit code (review round 1, Important 2). A finding inside example { }
// or docs { } is never eligible: a captured response still needs the scrubber
// (references/capture.md), not an allow line, so a real token pasted into an
// example is always reported in full.
function scanLines(src, add, allow) {
  for (const f of scanFile(src)) {
    const names = allow.get(f.rule);
    const exempt = f.block === "example" || f.block === "docs";
    if (names && f.name && !exempt && names.has(f.name)) {
      names.set(f.name, true);
      add(f.line, "info", f.rule, `${f.name} suppressed by lint-allow (references/secrets.md)`);
      continue;
    }
    add(f.line, f.level, f.rule, f.message);
  }
}

// { name, value } for every secret-literal/jwt literal scanFile finds in one file's text —
// what --secrets-from-bru loads, straight from the same scan lint's own findings use. A
// body:json value with a JSON escape in it (\", \\, ...) is listed decoded, since that's
// what a capture actually holds, plus its still-escaped raw form, since either might recur.
export function literalSecrets(src) {
  const out = [];
  for (const f of scanFile(src)) {
    if (f.rule !== "secret-literal" && f.rule !== "jwt") continue;
    out.push({ name: f.name, value: f.value });
    if (f.raw !== undefined && f.raw !== f.value) out.push({ name: f.name, value: f.raw });
  }
  return out;
}

// A `test(` call inside script:post-response runs and is reported like any
// other test (confirmed against the echo server on bru 4.3.0), even with no
// top-level `tests { }` block — so it also clears the no-tests warning.
// Matched only at the start of a line (after indentation): a `.test(` call
// (RegExp's own method) or a commented-out `// test(` aren't a real test.
function hasPostResponseTest(src) {
  let block = null;
  for (const text of src.split("\n")) {
    if (/^\S.*\{\s*$/.test(text)) {
      block = text.replace(/\s*\{\s*$/, "");
    } else if (/^\}\s*$/.test(text)) {
      block = null;
    } else if (block === "script:post-response" && /^\s*test\(/.test(text)) {
      return true;
    }
  }
  return false;
}

export function lintFile(lang, kind, rel, src) {
  const out = [];
  const add = (line, level, rule, message) => out.push({ file: rel, line, level, rule, message });
  let json = null;
  try {
    json = parseFile(lang, kind, src);
  } catch (e) {
    if (e && e.tooLarge) {
      const mb = (Buffer.byteLength(src, "utf8") / 1_000_000).toFixed(1);
      add(1, "warn", "too-large", `not parsed: bru's parser needs about 1.5 GB of memory per MB of .bru (${mb} MB); move large example bodies out or trim them (references/capture.md)`);
    } else {
      const at = String(e && e.message).match(/Line (\d+), col \d+/);
      add(at ? Number(at[1]) : 1, "error", "parse", `${expected(e && e.message)}: bru run cannot use this file (references/syntax.md)`);
    }
  }
  // docs { } lint-allow (fix 16; review round 1 Important 1 / Minor 9): read
  // from the parser's own docs field, so a file that fails to parse (json
  // null) gets none at all. One shared anchor line for every allow-related
  // warning below — good enough to find a multi-line docs block by — is the
  // *last* raw "docs {" in the file, not the first: a fake one inside a
  // script or body:text block (same trick as Important 1) always sits above
  // the real docs block in every example this skill writes, so the first
  // match anchored warnings to the fake block instead (review round 2,
  // finding 2).
  const docsMatches = [...src.matchAll(/^docs \{/gm)];
  const docsLine = lineAt(src, docsMatches.length ? docsMatches[docsMatches.length - 1].index : 0);
  const { allow, malformed, unknownRule } = parseLintAllow(json && json.docs);
  for (let i = 0; i < malformed; i++) add(docsLine, "warn", "malformed-lint-allow", "malformed lint-allow line (references/secrets.md)");
  // A rule that isn't secret-literal/jwt (a typo, different case) never
  // suppresses anything, but it's never silent either (review round 2,
  // finding 3) — names only, the attempted rule word is not a value.
  for (const { rule, names } of unknownRule) {
    for (const name of names) add(docsLine, "warn", "unknown-lint-allow-rule", `lint-allow ${rule}: ${name} — "${rule}" isn't a supported rule (secret-literal, jwt) (references/secrets.md)`);
  }
  if (kind !== "request") {
    // collection.bru / folder.bru: parsed (so a stray allow line is never
    // silent) but never applied — only a request file's own docs { } can
    // suppress that request's own findings.
    for (const [rule, names] of allow) {
      for (const name of names.keys()) add(docsLine, "warn", "lint-allow-ignored", `lint-allow ${rule}: ${name} is ignored outside request files (references/secrets.md)`);
    }
    scanLines(src, add, new Map());
    return out;
  }
  scanLines(src, add, allow);
  for (const [rule, names] of allow) {
    for (const [name, used] of names) {
      if (!used) add(docsLine, "warn", "unused-lint-allow", `lint-allow ${rule}: ${name} matched no ${rule} finding in this file (stale allow?)`);
    }
  }
  if (!json) return out;

  const examples = json.examples || [];
  [...src.matchAll(/^example \{/gm)].forEach((m, i) => {
    const ex = examples[i];
    if (!ex || ex.error) {
      add(lineAt(src, m.index), "error", "example", `${ex && ex.error ? `${expected(ex.error)}: ` : ""}bru run drops this example block (references/syntax.md)`);
    } else if (!ex.name || !ex.response || !ex.response.status) {
      add(lineAt(src, m.index), "error", "example", "example block needs a name and a response status (references/syntax.md)");
    }
  });

  const url = (json.http && json.http.url) || "";
  const onUrl = new Set((url.split("?")[1] || "").split("&").map((p) => p.split("=")[0]));
  // params:query is current syntax; legacy `query { }` parses the same params but
  // isn't where the fix message or the reported line should point.
  const paramsAt = src.search(/^params:query \{/m);
  const legacyAt = src.search(/^query \{/m);
  const legacy = paramsAt < 0 && legacyAt >= 0;
  const queryLine = lineAt(src, Math.max(legacy ? legacyAt : paramsAt, 0));
  for (const p of json.params || []) {
    if (p.type === "query" && p.enabled && !onUrl.has(p.name)) {
      const message = legacy
        ? `query param ${p.name} is only in the legacy query { } block, so bru run never sends it: rename it params:query and put the params on the url: line (SKILL.md)`
        : `query param ${p.name} is only in params:query, so bru run never sends it: add it to the url: line (SKILL.md)`;
      add(queryLine, "error", "query-not-on-url", message);
    }
  }

  if (json.meta && typeof json.meta.tags === "string") {
    add(lineAt(src, Math.max(src.search(/^\s+tags:/m), 0)), "error", "inline-tags", "one-line tags parse as text, so --tags and --exclude-tags pass over this request: use the multi-line form (references/syntax.md)");
  }

  // SKILL.md "Green means nothing was skipped": with none of these, bru run
  // counts this request as passed on any status, even a 401. http only — a
  // type: ws request has no json.http and no status to assert on. A disabled
  // (~) assertion doesn't run, so it doesn't count; lintCollection also clears
  // this when an ancestor collection.bru/folder.bru has its own tests { }.
  const hasAssert = json.assertions && json.assertions.some((a) => a.enabled);
  if (json.http && !json.tests && !hasAssert && !hasPostResponseTest(src)) {
    add(lineAt(src, Math.max(src.search(/^meta \{/m), 0)), "warn", "no-tests", "no tests or assert: bru run counts this request as passed on any status, even 401 (SKILL.md)");
  }

  // SKILL.md core rules: a path param is :name in the url, not {{var}} — a
  // whole path segment that's only a {{var}} is the wrong style, flagged
  // once per file. Query-string vars and a leading {{baseUrl}} don't count.
  const varSegs = url.replace(LEADING_BASE, "").split(/[?#]/)[0].split("/")
    .filter((seg) => /^\{\{[^}]+\}\}$/.test(seg));
  if (varSegs.length) {
    const names = varSegs.map((s) => s.slice(2, -2));
    const urlLine = lineAt(src, Math.max(src.search(/^\s*url:/m), 0));
    const message = varSegs.length > 1
      ? `path segments ${varSegs.join(", ")} are variables, not path params: use ${names.map((n) => `:${n}`).join(", ")} in the url plus params:path (SKILL.md core rules)`
      : `path segment ${varSegs[0]} is a variable, not a path param: use :${names[0]} in the url plus params:path (SKILL.md core rules)`;
    add(urlLine, "warn", "inline-var-param", message);
  }
  return out;
}

// "collection.bru" -> ".", "sub/folder.bru" -> "sub" (rel always uses "/", set by listBruFiles).
const dirOf = (rel) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".");

// True when rel's own directory, or any ancestor up to the root, is in dirsWithTests.
function hasAncestorTests(rel, dirsWithTests) {
  if (dirsWithTests.has(".")) return true;
  const parts = dirOf(rel).split("/");
  let acc = "";
  for (const p of parts) {
    if (p === ".") break;
    acc = acc ? `${acc}/${p}` : p;
    if (dirsWithTests.has(acc)) return true;
  }
  return false;
}

export function lintCollection(root, lang) {
  if (existsSync(join(root, "opencollection.yml"))) {
    return {
      files: 0,
      findings: [{ file: "opencollection.yml", line: 1, level: "error", rule: "opencollection", message: "YAML (OpenCollection) collection: bru run reads only its .yml files, never a .bru file, and lint-bru checks .bru only" }],
      suppressed: 0,
    };
  }
  const files = listBruFiles(root);
  const findings = [];
  let inherit = 0;
  // A `tests { }` block in collection.bru or a folder.bru runs for every
  // request below it, even one with no tests of its own, and cascades into
  // nested subfolders too (confirmed against the echo server, bru 4.3.0,
  // references/verified.md key ancestor-tests) — collect which directories
  // have one before linting requests, so no-tests can skip them.
  const dirsWithTests = new Set();
  for (const { rel, kind } of files) {
    if (kind !== "folder") continue;
    try {
      const json = parseFile(lang, "folder", readFileSync(join(root, rel), "utf8"));
      if (json && json.tests) dirsWithTests.add(dirOf(rel));
    } catch {
      // A folder.bru/collection.bru the parser rejects is reported as its own
      // parse-error finding below; it can't have a tests { } block either way.
    }
  }
  for (const { rel, kind } of files) {
    const src = readFileSync(join(root, rel), "utf8");
    let fileFindings = lintFile(lang, kind, rel, src);
    if (kind === "request" && hasAncestorTests(rel, dirsWithTests)) {
      fileFindings = fileFindings.filter((f) => f.rule !== "no-tests");
    }
    findings.push(...fileFindings);
    if (kind === "request" && /^\s+auth: inherit\s*$/m.test(src)) inherit++;
  }
  if (inherit && !existsSync(join(root, "collection.bru"))) {
    findings.push({ file: "bruno.json", line: 1, level: "warn", rule: "inherit-no-collection", message: `${inherit} request(s) use auth: inherit and there is no collection.bru to inherit from (references/syntax.md)` });
  }
  // A suppressed finding is still a finding (level "info"); the count is
  // just how many of those this run produced, not a side channel.
  return { files: files.length, findings, suppressed: findings.filter((f) => f.level === "info").length };
}

export function formatFinding(f) {
  return `${f.file}:${f.line}  ${f.level}  ${f.rule}  ${f.message}`;
}

// ---------- CLI ----------

function main(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("Usage: node lint-bru.js [collection-root]");
    return 0;
  }
  const root = argv[0] || ".";
  if (!existsSync(join(root, "bruno.json")) && !existsSync(join(root, "opencollection.yml"))) {
    console.error(`lint-bru: ${root} is not a collection root (no bruno.json)`);
    return 2;
  }
  const parser = loadLang(root);
  if (!parser) {
    console.error("lint-bru: no @usebruno/cli in this project or globally: npm install -g @usebruno/cli");
    return 2;
  }
  const { files, findings, suppressed } = lintCollection(root, parser.lang);
  for (const f of findings) console.log(formatFinding(f));
  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.filter((f) => f.level === "warn").length;
  console.log(`lint-bru: ${files} file(s), ${errors} error(s), ${warnings} warning(s), ${suppressed} suppressed; parser @usebruno/lang ${parser.langVersion} from bru ${parser.cliVersion}`);
  return errors ? 1 : 0;
}

// realpath: Node resolves import.meta.url through symlinks but not argv[1], and
// skills are usually installed as symlinked directories.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) process.exitCode = main(process.argv.slice(2));
