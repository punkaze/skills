#!/usr/bin/env node
// Re-checks the bru behaviors listed in references/verified.md against an installed bru.
//   node verify-bru.js [--bru <path-to-bru>] [--only key,key]
// Prints "<key>\t<ok|FAIL>\t<what it saw>" per case; exit 1 on any FAIL, 2 when bru can't run.
// Requests go only to an echo server on 127.0.0.1; the collections live in the OS temp dir.
// ponytail: temp collections are left for the OS to clean up.
import http from "node:http";
import { createHmac } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---------- harness ----------

// Logs one entry per request into `hits`; answers every request with the same JSON body.
function startEcho() {
  const hits = [];
  const server = http.createServer((q, r) => {
    const chunks = [];
    q.on("data", (c) => chunks.push(c));
    q.on("end", () => {
      const raw = Buffer.concat(chunks);
      const sig = q.headers["x-signature"];
      hits.push({
        m: q.method,
        u: q.url,
        ct: (q.headers["content-type"] || "").split(";")[0],
        auth: q.headers.authorization || "",
        tok: q.headers["x-tok"] || "",
        sigok: sig ? sig === createHmac("sha256", "k").update(raw).digest("hex") : null,
        files: (raw.toString("latin1").match(/filename="/g) || []).length,
        body: raw.toString("utf8"),
      });
      // A path starting /__status/<code>/... makes the echo server answer with
      // that status, for the no-tests case; every other path answers 200.
      const status = (q.url.match(/^\/__status\/(\d+)/) || [])[1];
      r.statusCode = status ? Number(status) : 200;
      r.setHeader("Content-Type", "application/json");
      r.end('{"token":"tok-from-server","id":42}');
    });
  });
  // A WebSocket handshake arrives as an HTTP upgrade: log it and hang up.
  server.on("upgrade", (q, sock) => {
    hits.push({ m: q.method, u: q.url, upgrade: q.headers.upgrade || "" });
    sock.destroy();
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => done({ server, hits, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

// Async on purpose: a sync spawn would block the in-process echo server.
function run(cmd, args, cwd, env = {}) {
  return new Promise((done) => {
    execFile(cmd, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr, out: stdout + stderr });
    });
  });
}

// A collection in a fresh temp dir: bruno.json, environments/dev.bru pointing at the echo server, plus `files`.
function collection(base, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "verify-bru-"));
  const all = {
    "bruno.json": '{"version":"1","name":"verify","type":"collection"}\n',
    "environments/dev.bru": `vars {\n  baseUrl: ${base}\n}\n`,
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// A request file. o.tags: an array writes the multi-line form, a string is written as is.
function reqFile(name, url, o = {}) {
  const meta = [`  name: ${name}`, "  type: http", `  seq: ${o.seq || 1}`];
  if (typeof o.tags === "string") meta.push(`  tags: ${o.tags}`);
  else if (o.tags) meta.push("  tags: [", ...o.tags.map((t) => `    ${t}`), "  ]");
  const head = `meta {\n${meta.join("\n")}\n}\n\n${o.method || "get"} {\n  url: ${url}\n  body: ${o.body || "none"}\n  auth: ${o.auth || "none"}\n}\n`;
  return o.blocks ? `${head}\n${o.blocks}\n` : head;
}

function findFiles(root, test) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (test(e.name)) out.push(join(d, e.name));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

const urls = (hits) => hits.map((h) => h.u).join(" ");
const read = (dir, rel) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : "");
const summaryLine = (out) => (out.match(/^.*Requests.*$/m) || [""])[0].replace(/[│|]/g, " ").replace(/\s+/g, " ").trim();

const BROKEN_EXAMPLE = `example {
  name: Broken
  request: {
    url: {{baseUrl}}/good
    method: get
    mode: text
    body:text: '''
      hi
    '''
  }
  response: {
    status: {
      code: 200
      text: OK
    }
  }
}`;

// ---------- cases: one per key in references/verified.md ----------

const CASES = {
  // SKILL.md core rule: the url: line is what gets sent.
  async "query-url-only"(t) {
    const dir = collection(t.base, {
      "q.bru": reqFile("q", "{{baseUrl}}/q?a=1", { blocks: "params:query {\n  a: 1\n  b: 2\n}" }),
    });
    await t.bru(dir, ["run", "q.bru", "--env", "dev"]);
    const sent = urls(t.hits);
    return [sent === "/q?a=1", `sent ${sent || "nothing"}`];
  },

  // SKILL.md "Green means nothing was skipped"; syntax.md: a broken example is dropped, its request still runs.
  async skip(t) {
    const dir = collection(t.base, {
      "good.bru": reqFile("good", "{{baseUrl}}/good", { blocks: BROKEN_EXAMPLE }),
      "broken.bru": reqFile("broken", "{{baseUrl}}/broken", { seq: 2, method: "post", body: "multipartForm", blocks: "body:multipart {\n  a: b\n}" }),
    });
    const r = await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--bail"]);
    const skipLine = r.stderr.includes("Skipping invalid file");
    const exampleLine = r.stderr.includes("Error parsing example content");
    const summary = summaryLine(r.stdout);
    const pass = /PASS/.test(r.stdout);
    const sent = urls(t.hits);
    // Exactly 1 Skipped (review round 1, Minor 6): /Skipped/ alone would
    // still pass a "2 Skipped" summary, which is what good.bru's dropped
    // example — not a real parse failure — would wrongly add to the count.
    const ok = r.code === 0 && skipLine && exampleLine && /\b1 Skipped\b/.test(summary) && pass && sent === "/good";
    return [ok, `exit ${r.code}; stderr: skip line ${skipLine}, example line ${exampleLine}; summary "${summary}"; PASS printed ${pass}; sent ${sent || "nothing"}`];
  },

  // SKILL.md "Green means nothing was skipped": a request with no tests or
  // assert block is reported Passed no matter the response status.
  async "no-tests"(t) {
    const dir = collection(t.base, {
      "n.bru": reqFile("n", "{{baseUrl}}/__status/401/n"),
    });
    const r = await t.bru(dir, ["run", "n.bru", "--env", "dev"]);
    const pass = /PASS/.test(r.stdout);
    const sent = urls(t.hits);
    return [r.code === 0 && pass && sent === "/__status/401/n", `exit ${r.code}; PASS printed ${pass} for a 401; sent ${sent || "nothing"}`];
  },

  // Fix round 1: a folder.bru's tests { } block runs for a request below it
  // with none of its own, cascading into a nested subfolder too.
  async "ancestor-tests"(t) {
    const dir = collection(t.base, {
      "sub/folder.bru": 'meta {\n  name: sub\n  seq: 1\n}\n\ntests {\n  test("ancestor test", function() {\n    expect(res.status).to.equal(200);\n  });\n}\n',
      "sub/deep/folder.bru": "meta {\n  name: deep\n  seq: 1\n}\n",
      "sub/deep/nested.bru": reqFile("nested", "{{baseUrl}}/nested"),
    });
    const r = await t.bru(dir, ["run", ".", "-r", "--env", "dev"]);
    const ran = /ancestor test/.test(r.stdout);
    // Two lines contain "Tests": the per-request section header and the
    // summary table row; only the row (the one with a "/") has the count.
    const testsRow = [...r.stdout.matchAll(/^.*Tests.*$/gm)].map((m) => m[0]).find((l) => l.includes("/")) || "";
    const counted = /1\/1/.test(testsRow);
    return [r.code === 0 && ran && counted, `exit ${r.code}; folder test named in output ${ran}; "Tests" row "${testsRow.trim()}"`];
  },

  // syntax.md / capture.md: only the multi-line tag form counts for --tags and --exclude-tags.
  async tags(t) {
    const dir = collection(t.base, {
      "inline.bru": reqFile("inline", "{{baseUrl}}/inline", { tags: "[smoke]" }),
      "multi.bru": reqFile("multi", "{{baseUrl}}/multi", { seq: 2, tags: ["smoke"] }),
      "wipe.bru": reqFile("wipe", "{{baseUrl}}/wipe", { seq: 3, tags: ["destructive"] }),
    });
    await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--tags", "smoke"]);
    const tagged = urls(t.hits.splice(0));
    const b = await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--exclude-tags", "destructive"]);
    const kept = urls(t.hits);
    const named = /wipe/.test(b.stdout);
    const summary = summaryLine(b.stdout);
    const ok = tagged === "/multi" && kept === "/inline /multi" && !named && !/Skipped/.test(summary);
    return [ok, `--tags smoke sent ${tagged || "nothing"}; --exclude-tags destructive sent ${kept || "nothing"}, excluded request named in output ${named}, summary "${summary}"`];
  },

  // chaining.md: unset and disabled variables go out as literal text.
  async unset(t) {
    const dir = collection(t.base, {
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  ~disabledVar: x\n}\n`,
      "u.bru": reqFile("u", "{{baseUrl}}/u/{{neverSet}}?q={{neverSet}}", { blocks: "headers {\n  X-Tok: {{disabledVar}}\n}" }),
    });
    const r = await t.bru(dir, ["run", "u.bru", "--env", "dev"]);
    const h = t.hits[0] || {};
    const literal = /^\/u\/(%7B%7B|\{\{)neverSet(%7D%7D|\}\})\?q=(%7B%7B|\{\{)neverSet(%7D%7D|\}\})$/.test(h.u || "");
    return [r.code === 0 && literal && h.tok === "{{disabledVar}}", `exit ${r.code}; url ${h.u || "not sent"}; disabled-var header ${h.tok}`];
  },

  // chaining.md: subfolders before a directory's own requests; folder seq beats names; requests by seq.
  async "folder-seq"(t) {
    const dir = collection(t.base, {
      "zeta/folder.bru": "meta {\n  name: zeta\n  seq: 1\n}\n",
      "zeta/b.bru": reqFile("b", "{{baseUrl}}/zeta-b", { seq: 1 }),
      "zeta/a.bru": reqFile("a", "{{baseUrl}}/zeta-a", { seq: 2 }),
      "alpha/folder.bru": "meta {\n  name: alpha\n  seq: 2\n}\n",
      "alpha/x.bru": reqFile("x", "{{baseUrl}}/alpha"),
      "root.bru": reqFile("root", "{{baseUrl}}/root"),
    });
    await t.bru(dir, ["run", ".", "-r", "--env", "dev"]);
    const order = urls(t.hits);
    return [order === "/zeta-b /zeta-a /alpha /root", `order ${order}`];
  },

  // chaining.md: without folder.bru seq, folders run in name order.
  async "folder-alpha"(t) {
    const dir = collection(t.base, {
      "b-dir/r.bru": reqFile("r", "{{baseUrl}}/b"),
      "a-dir/r.bru": reqFile("r", "{{baseUrl}}/a"),
    });
    await t.bru(dir, ["run", ".", "-r", "--env", "dev"]);
    const order = urls(t.hits);
    return [order === "/a /b", `order ${order}`];
  },

  // chaining.md: setVar values carry within one invocation only and never reach disk.
  async setvar(t) {
    const dir = collection(t.base, {
      "p.bru": reqFile("p", "{{baseUrl}}/p", { blocks: 'script:post-response {\n  bru.setVar("tok", res.body.token);\n}' }),
      "c.bru": reqFile("c", "{{baseUrl}}/c", { seq: 2, blocks: "headers {\n  X-Tok: {{tok}}\n}" }),
    });
    const before = read(dir, "environments/dev.bru");
    await t.bru(dir, ["run", "p.bru", "c.bru", "--env", "dev"]);
    const carried = (t.hits.splice(0).find((h) => h.u === "/c") || {}).tok === "tok-from-server";
    await t.bru(dir, ["run", "c.bru", "--env", "dev"]);
    const alone = (t.hits.find((h) => h.u === "/c") || {}).tok;
    const unchanged = read(dir, "environments/dev.bru") === before;
    return [carried && alone === "{{tok}}" && unchanged, `two paths in one run: value arrived ${carried}; consumer alone sent ${alone}; env file unchanged ${unchanged}`];
  },

  // SKILL.md "Running with bru run" (fix 13): setvar above covers two *file*
  // paths in one invocation; a login *folder* run with -r ahead of a consumer
  // folder must carry the same way, and the consumer folder run alone (no
  // login folder in the same invocation) must not see the token at all.
  async "multi-folder-chain"(t) {
    const dir = collection(t.base, {
      "auth/folder.bru": "meta {\n  name: auth\n  seq: 1\n}\n",
      "auth/login.bru": reqFile("login", "{{baseUrl}}/login", { blocks: 'script:post-response {\n  bru.setVar("authToken", res.body.token);\n}' }),
      "orders/folder.bru": "meta {\n  name: orders\n  seq: 2\n}\n",
      "orders/list.bru": reqFile("list", "{{baseUrl}}/orders", { blocks: "headers {\n  X-Tok: {{authToken}}\n}" }),
    });
    await t.bru(dir, ["run", "auth", "orders", "-r", "--env", "dev"]);
    const chained = (t.hits.splice(0).find((h) => h.u === "/orders") || {}).tok === "tok-from-server";
    await t.bru(dir, ["run", "orders", "-r", "--env", "dev"]);
    const alone = (t.hits.splice(0).find((h) => h.u === "/orders") || {}).tok;
    // Reversed arguments (review round 1, Minor 6): auth's seq (1) and name
    // both sort before orders', so the first run above can't tell argument
    // order apart from seq/name order. Swapping the arguments must swap
    // which folder runs first too, or it's not actually argument order that
    // matters here.
    await t.bru(dir, ["run", "orders", "auth", "-r", "--env", "dev"]);
    const reversed = (t.hits.find((h) => h.u === "/orders") || {}).tok;
    return [chained && alone === "{{authToken}}" && reversed === "{{authToken}}", `login folder first: orders saw the token ${chained}; orders folder alone sent ${alone}; orders argument first sent ${reversed}`];
  },

  // chaining.md / secrets.md / SKILL.md: bru 4 writes setEnvVar values into the env file it ran with.
  async setenvvar(t) {
    const env = `vars {\n  baseUrl: ${t.base}\n}\nvars:secret [\n  authToken\n]\n`;
    const dir = collection(t.base, {
      "environments/dev.bru": env,
      "p.bru": reqFile("p", "{{baseUrl}}/p", { blocks: 'script:post-response {\n  bru.setEnvVar("envTok", "persist-check-1");\n  bru.setEnvVar("authToken", "secret-check-1");\n}' }),
    });
    await t.bru(dir, ["run", "p.bru", "--env", "dev", "--env-var", "apiTok=guard-check-1"]);
    const f = read(dir, "environments/dev.bru");
    const copy = join(mkdtempSync(join(tmpdir(), "verify-bru-env-")), "dev.bru");
    writeFileSync(copy, env);
    await t.bru(dir, ["run", "p.bru", "--env-file", copy]);
    const g = readFileSync(copy, "utf8");
    const written = f.includes("envTok: persist-check-1");
    const secretNameOnly = !f.includes("secret-check-1") && /vars:secret \[\s*authToken/.test(f);
    const overrideKept = !f.includes("guard-check-1");
    const envFile = g.includes("envTok: persist-check-1");
    return [written && secretNameOnly && overrideKept && envFile, `--env file: value written ${written}, vars:secret name stays name-only ${secretNameOnly}, --env-var value kept off disk ${overrideKept}; --env-file target written ${envFile}`];
  },

  // chaining.md: bru 4 writes setCollectionVar values into collection.bru.
  async collvar(t) {
    const dir = collection(t.base, {
      "collection.bru": "meta {\n  name: verify\n}\n\ndocs {\n  keep-this-line\n}\n",
      "p.bru": reqFile("p", "{{baseUrl}}/p", { blocks: 'script:post-response {\n  bru.setCollectionVar("region", "eu-check");\n}' }),
    });
    await t.bru(dir, ["run", "p.bru", "--env", "dev"]);
    const c = read(dir, "collection.bru");
    const written = c.includes("region: eu-check");
    const docsKept = c.includes("keep-this-line");
    return [written && docsKept, `collection.bru: value written ${written}, docs block kept ${docsKept}`];
  },

  // secrets.md: .env feeds {{process.env.NAME}}; a write-back keeps the reference, not the value.
  async dotenv(t) {
    const dir = collection(t.base, {
      ".env": "VERIFY_KEY=dotenv-check-1\n",
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  apiKey: {{process.env.VERIFY_KEY}}\n}\n`,
      "d.bru": reqFile("d", "{{baseUrl}}/d", { blocks: 'headers {\n  X-Tok: {{apiKey}}\n}\n\nscript:post-response {\n  bru.setEnvVar("region", "eu-check");\n}' }),
    });
    await t.bru(dir, ["run", "d.bru", "--env", "dev"]);
    const f = read(dir, "environments/dev.bru");
    const reached = (t.hits[0] || {}).tok === "dotenv-check-1";
    const kept = f.includes("{{process.env.VERIFY_KEY}}") && !f.includes("dotenv-check-1") && f.includes("region: eu-check");
    return [reached && kept, `.env value reached the request ${reached}; after a write-back the env file keeps the reference, not the value ${kept}`];
  },

  // secrets.md: a variable exported in the shell feeds {{process.env.NAME}}.
  async "shell-env"(t) {
    const dir = collection(t.base, {
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  apiKey: {{process.env.VERIFY_KEY}}\n}\n`,
      "s.bru": reqFile("s", "{{baseUrl}}/s", { blocks: "headers {\n  X-Tok: {{apiKey}}\n}" }),
    });
    await t.bru(dir, ["run", "s.bru", "--env", "dev"], { VERIFY_KEY: "shell-check-1" });
    const reached = (t.hits[0] || {}).tok === "shell-check-1";
    return [reached, `exported value reached the request ${reached}`];
  },

  // secrets.md: report masking.
  async masking(t) {
    const dir = collection(t.base, {
      ".env": "VERIFY_KEY=mask-env-1\n",
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  apiKey: {{process.env.VERIFY_KEY}}\n}\nvars:secret [\n  authToken\n]\n`,
      "collection.bru": "meta {\n  name: verify\n}\n\nauth {\n  mode: bearer\n}\n\nauth:bearer {\n  token: {{authToken}}\n}\n",
      "w.bru": reqFile("w", "{{baseUrl}}/w", { auth: "inherit", blocks: "headers {\n  X-Tok: {{apiKey}}\n  X-Api-Key: mask-literal-1\n}" }),
    });
    const rep = join(dir, "r.json");
    const rep2 = join(dir, "r2.json");
    await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--env-var", "authToken=mask-secret-1", "--reporter-json", rep]);
    await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--env-var", "authToken=mask-secret-1", "--reporter-json", rep2, "--reporter-skip-response-body"]);
    const a = read(dir, "r.json");
    const b = read(dir, "r2.json");
    const sent = (t.hits[0] || {}).auth === "Bearer mask-secret-1";
    const leaked = ["mask-secret-1", "mask-env-1", "mask-literal-1"].filter((v) => a.includes(v)).length;
    const body = a.includes("tok-from-server");
    const dropped = b !== "" && !b.includes("tok-from-server");
    return [sent && leaked === 0 && body && dropped, `token sent ${sent}; unmasked values in report ${leaked} of 3; response body in report ${body}; --reporter-skip-response-body drops it ${dropped}`];
  },

  // syntax.md: auth: inherit resolves against collection.bru; without it no auth is sent.
  async inherit(t) {
    const dir = collection(t.base, { "i.bru": reqFile("i", "{{baseUrl}}/i", { auth: "inherit" }) });
    const args = ["run", "i.bru", "--env", "dev", "--env-var", "tokVar=inherit-check"];
    await t.bru(dir, args);
    const without = (t.hits.splice(0)[0] || {}).auth;
    writeFileSync(join(dir, "collection.bru"), "meta {\n  name: verify\n}\n\nauth {\n  mode: bearer\n}\n\nauth:bearer {\n  token: {{tokVar}}\n}\n");
    await t.bru(dir, args);
    const arrived = (t.hits[0] || {}).auth === "Bearer inherit-check";
    return [without === "" && arrived, `without collection.bru: no Authorization header ${without === ""}; with it: collection token arrived ${arrived}`];
  },

  // chaining.md: a throwing pre-request guard stops its request; --env-var values reach bodies.
  async guard(t) {
    const script = 'script:pre-request {\n  if (!bru.getVar("orderId") && !bru.getEnvVar("orderId")) {\n    throw new Error("orderId is not set");\n  }\n}';
    const dir = collection(t.base, {
      "g.bru": reqFile("g", "{{baseUrl}}/g", { method: "post", body: "json", blocks: `body:json {\n  {\n    "email": "{{userEmail}}",\n    "orderId": "{{orderId}}"\n  }\n}\n\n${script}` }),
    });
    const a = await t.bru(dir, ["run", "g.bru", "--env", "dev"]);
    const stopped = a.code === 1 && t.hits.splice(0).length === 0;
    const b = await t.bru(dir, ["run", "g.bru", "--env", "dev", "--env-var", "orderId=42", "--env-var", "userEmail=qa@example.com"]);
    const body = (t.hits[0] || {}).body || "";
    const sent = b.code === 0 && /"orderId":\s*"42"/.test(body) && body.includes("qa@example.com");
    return [stopped && sent, `unset: exit ${a.code}, not sent ${stopped}; with --env-var: exit ${b.code}, body carries both values ${sent}`];
  },

  // SKILL.md: an environment name with spaces.
  async "env-quote"(t) {
    const dir = collection(t.base, {
      "environments/dev (local).bru": `vars {\n  baseUrl: ${t.base}\n}\n`,
      "e.bru": reqFile("e", "{{baseUrl}}/envq"),
    });
    const r = await t.bru(dir, ["run", "e.bru", "--env", "dev (local)"]);
    return [r.code === 0 && t.hits.length === 1, `exit ${r.code}; sent ${t.hits.length === 1}`];
  },

  // multipart.md: @file from the collection root, empty @file(), form-urlencoded, reporter shape.
  async upload(t) {
    const dir = collection(t.base, {
      "fixtures/a.txt": "hello\n",
      "up/u.bru": reqFile("u", "{{baseUrl}}/up", { method: "post", body: "multipartForm", blocks: "body:multipart-form {\n  note: hi\n  file: @file(fixtures/a.txt)\n}" }),
      "up/empty.bru": reqFile("empty", "{{baseUrl}}/empty", { seq: 2, method: "post", body: "multipartForm", blocks: "body:multipart-form {\n  file: @file()\n}" }),
      "form.bru": reqFile("form", "{{baseUrl}}/form", { method: "post", body: "formUrlEncoded", blocks: "body:form-urlencoded {\n  grant_type: client_credentials\n  scope: read\n}" }),
    });
    const r = await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--reporter-json", join(dir, "r.json")]);
    const up = t.hits.find((h) => h.u === "/up") || {};
    const form = t.hits.find((h) => h.u === "/form") || {};
    const empty = t.hits.find((h) => h.u === "/empty") || {};
    const rootRel = up.ct === "multipart/form-data" && up.files === 1;
    const emptySent = r.code === 0 && empty.ct === "multipart/form-data" && empty.files === 0 && empty.body === "";
    const urlenc = form.ct === "application/x-www-form-urlencoded" && form.body === "grant_type=client_credentials&scope=read";
    const streams = read(dir, "r.json").includes("_streams");
    return [rootRel && emptySent && urlenc && streams, `@file resolved from the collection root ${rootRel}; empty @file() is sent as a 0-byte multipart body, exit 0 ${emptySent}; form-urlencoded body ${urlenc}; report shows _streams ${streams}`];
  },

  // sandbox.md: require() in the safe and developer sandboxes.
  async sandbox(t) {
    const mods = ["crypto-js", "axios", "uuid", "nanoid", "moment", "jsonwebtoken", "ajv", "chai", "buffer", "path", "./lib/local.js", "crypto", "node:crypto", "fs", "lodash", "child_process"];
    const script = `script:pre-request {\n  const ok = [];\n  for (const m of ${JSON.stringify(mods)}) {\n    try { require(m); ok.push(m); } catch (e) {}\n  }\n  req.setHeader("X-Tok", ok.join(","));\n}`;
    const dir = collection(t.base, { "lib/local.js": "module.exports = 1;\n", "s.bru": reqFile("s", "{{baseUrl}}/s", { blocks: script }) });
    await t.bru(dir, ["run", "s.bru", "--env", "dev"]);
    const safe = (t.hits.splice(0)[0] || {}).tok;
    await t.bru(dir, ["run", "s.bru", "--env", "dev", "--sandbox", "developer"]);
    const dev = (t.hits[0] || {}).tok;
    return [safe === mods.slice(0, 11).join(",") && dev === mods.join(","), `safe loads: ${safe}; developer loads: ${dev}`];
  },

  // sandbox.md: bare getBody() parses a JSON-typed body; getBody({ raw: true }) returns the bytes.
  async "hmac-raw"(t) {
    const sign = 'script:pre-request {\n  const CryptoJS = require("crypto-js");\n  req.setHeader("X-Tok", typeof req.getBody() + "," + typeof req.getBody({ raw: true }));\n  req.setHeader("X-Signature", CryptoJS.HmacSHA256(req.getBody({ raw: true }), bru.getEnvVar("signingKey")).toString());\n}';
    const dir = collection(t.base, {
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  signingKey: k\n}\n`,
      "text.bru": reqFile("text", "{{baseUrl}}/text", { method: "post", body: "text", blocks: `headers {\n  Content-Type: application/json\n}\n\nbody:text {\n  {"event":"ping","id":1}\n}\n\n${sign}` }),
      "json.bru": reqFile("json", "{{baseUrl}}/json", { seq: 2, method: "post", body: "json", blocks: `body:json {\n  {"event":"ping","id":1}\n}\n\n${sign}` }),
    });
    await t.bru(dir, ["run", ".", "-r", "--env", "dev"]);
    const [text, json] = ["/text", "/json"].map((u) => t.hits.find((h) => h.u === u) || {});
    const [bare, raw] = String(text.tok).split(",");
    const jsonRaw = String(json.tok).split(",")[1];
    return [bare === "object" && raw === "string" && text.sigok === true && jsonRaw === "string", `body:text with a JSON Content-Type: getBody() ${bare}, getBody({ raw: true }) ${raw}, signature matches ${text.sigok}; body:json: getBody({ raw: true }) ${jsonRaw}`];
  },

  // sandbox.md: {{vars}} in the body are interpolated after the pre-request script.
  async "hmac-vars"(t) {
    const sign = 'script:pre-request {\n  const CryptoJS = require("crypto-js");\n  req.setHeader("X-Signature", CryptoJS.HmacSHA256(req.getBody({ raw: true }), bru.getEnvVar("signingKey")).toString());\n}';
    const dir = collection(t.base, {
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  signingKey: k\n  eventId: 7\n}\n`,
      "v.bru": reqFile("v", "{{baseUrl}}/v", { method: "post", body: "text", blocks: `headers {\n  Content-Type: application/json\n}\n\nbody:text {\n  {"event":"ping","id":{{eventId}}}\n}\n\n${sign}` }),
    });
    await t.bru(dir, ["run", "v.bru", "--env", "dev"]);
    const h = t.hits[0] || {};
    const interpolated = h.body === '{"event":"ping","id":7}';
    return [interpolated && h.sigok === false, `sent body interpolated ${interpolated}; signature over getBody({ raw: true }) matches ${h.sigok}`];
  },

  // websocket.md: what bru run does with a type: ws request; --exclude-tags ws leaves it out.
  async ws(t) {
    const url = `${t.base.replace(/^http/, "ws")}/socket.io/?EIO=4&transport=websocket`;
    const dir = collection(t.base, {
      "feed.bru": `meta {\n  name: feed\n  type: ws\n  seq: 1\n  tags: [\n    ws\n  ]\n}\n\nws {\n  url: ${url}\n  body: ws\n  auth: none\n}\n\nbody:ws {\n  name: connect\n  type: text\n  content: '''\n    40/news,\n  '''\n}\n`,
    });
    const a = await t.bru(dir, ["run", ".", "-r", "--env", "dev"]);
    const upgraded = t.hits.splice(0).some((h) => h.upgrade);
    const unsupported = a.out.includes("Unsupported protocol ws:");
    const b = await t.bru(dir, ["run", ".", "-r", "--env", "dev", "--exclude-tags", "ws"]);
    return [a.code === 1 && unsupported && !upgraded && b.code === 0, `plain run: exit ${a.code}, "Unsupported protocol ws:" ${unsupported}, handshake reached the server ${upgraded}, summary "${summaryLine(a.stdout)}"; --exclude-tags ws: exit ${b.code}`];
  },

  // SKILL.md: bru run only works at the collection root.
  async "root-only"(t) {
    const dir = collection(t.base, { "sub/s.bru": reqFile("s", "{{baseUrl}}/s") });
    const r = await t.bru(join(dir, "sub"), ["run", "s.bru", "--env", "dev"]);
    const message = r.out.includes("You can run only at the root of a collection");
    return [r.code !== 0 && message && t.hits.length === 0, `exit ${r.code}; message printed ${message}`];
  },

  // SKILL.md Path A; lint-bru rule opencollection.
  async import(t) {
    const dir = mkdtempSync(join(tmpdir(), "verify-bru-import-"));
    writeFileSync(join(dir, "spec.yaml"), [
      "openapi: 3.0.0",
      "info:",
      "  title: Imp",
      '  version: "1"',
      "servers:",
      `  - url: ${t.base}`,
      "paths:",
      "  /users:",
      "    get:",
      "      operationId: listUsers",
      "      parameters:",
      "        - name: page",
      "          in: query",
      "          required: true",
      "          schema:",
      "            type: integer",
      "      responses:",
      '        "200":',
      "          description: ok",
      "",
    ].join("\n"));
    await t.bru(dir, ["import", "openapi", "-s", "spec.yaml", "-o", "yml", "-n", "Imp"]);
    await t.bru(dir, ["import", "openapi", "-s", "spec.yaml", "-o", "bru", "-n", "Imp", "--collection-format", "bru", "-g", "path"]);
    const yml = findFiles(join(dir, "yml"), (n) => n === "opencollection.yml")[0];
    const bru = findFiles(join(dir, "bru"), (n) => n.endsWith(".bru")).map((p) => readFileSync(p, "utf8"));
    const request = bru.find((s) => s.includes("params:query")) || "";
    const onlyInBlock = /^\s+url: [^?\n]*$/m.test(request) && /params:query \{\s*\n\s+~?page:/.test(request);
    let notRun = false;
    if (yml) {
      const root = dirname(yml);
      writeFileSync(join(root, "extra.bru"), reqFile("extra", `${t.base}/extra-bru`));
      t.hits.length = 0;
      const r = await t.bru(root, ["run", ".", "-r"]);
      notRun = !t.hits.some((h) => h.u === "/extra-bru") && summaryLine(r.stdout) !== "";
    }
    const ok = Boolean(yml) && bru.length > 0 && onlyInBlock && notRun;
    return [ok, `default format wrote opencollection.yml ${Boolean(yml)}; --collection-format bru wrote ${bru.length} .bru file(s); imported query param only in params:query ${onlyInBlock}${/~page:/.test(request) ? " (disabled)" : ""}; a .bru file in the YAML collection was not run ${notRun}`];
  },

  // secrets.md: --secrets-env-file is not a .env loader.
  async "secrets-env-file"(t) {
    const dir = collection(t.base, {
      "sec.env": "VERIFY_KEY=sef-check-1\n",
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  apiKey: {{process.env.VERIFY_KEY}}\n}\n`,
      "s.bru": reqFile("s", "{{baseUrl}}/s", { blocks: "headers {\n  X-Tok: {{apiKey}}\n}" }),
    });
    const r = await t.bru(dir, ["run", "s.bru", "--env", "dev", "--secrets-env-file", "sec.env"]);
    const reached = (t.hits[0] || {}).tok === "sef-check-1";
    const warned = r.out.includes("No recognised BRUNO_* secrets provider keys");
    return [!reached && warned, `file value reached {{process.env}} ${reached}; "No recognised BRUNO_*" printed ${warned}`];
  },

  // capture.md: bru docs generate and environments.
  async docs(t) {
    const example = "example {\n  name: docsexample1\n  request: {\n    url: {{baseUrl}}/d\n    method: get\n    mode: none\n  }\n  response: {\n    status: {\n      code: 200\n      text: OK\n    }\n  }\n}";
    const dir = collection(t.base, {
      "environments/dev.bru": `vars {\n  baseUrl: ${t.base}\n  plainVar: plain-docs-1\n}\n`,
      "environments/staging.bru": `vars {\n  baseUrl: ${t.base}\n  plainVar: plain-docs-2\n}\n`,
      "d.bru": reqFile("d", "{{baseUrl}}/d", { blocks: example }),
    });
    await t.bru(dir, ["docs", "generate", "-o", "a.html"]);
    await t.bru(dir, ["docs", "generate", "-o", "b.html", "--envs", "dev"]);
    await t.bru(dir, ["docs", "generate", "-o", "c.html", "--all-envs"]);
    const a = read(dir, "a.html");
    const b = read(dir, "b.html");
    const c = read(dir, "c.html");
    const shown = a.includes("docsexample1");
    const noEnv = a !== "" && !a.includes("plain-docs-1");
    const withEnv = b.includes("plain-docs-1");
    const allEnvs = c.includes("plain-docs-1") && c.includes("plain-docs-2");
    return [shown && noEnv && withEnv && allEnvs, `example in page ${shown}; no environment values by default ${noEnv}; --envs dev embeds its plain values ${withEnv}; --all-envs embeds every environment's plain values ${allEnvs}`];
  },

  // syntax.md: an unindented blank line inside a block parses like an indented one.
  async whitespace(t) {
    const body = (blank) => `body:json {\n  {\n    "a": 1,\n${blank}\n    "b": 2\n  }\n}`;
    const dir = collection(t.base, {
      "a.bru": reqFile("a", "{{baseUrl}}/a", { method: "post", body: "json", blocks: body("") }),
      "b.bru": reqFile("b", "{{baseUrl}}/b", { seq: 2, method: "post", body: "json", blocks: body("  ") }),
    });
    const r = await t.bru(dir, ["run", ".", "-r", "--env", "dev"]);
    const [a, b] = ["/a", "/b"].map((u) => (t.hits.find((h) => h.u === u) || {}).body);
    const both = a !== undefined && b !== undefined;
    return [both && a === b && !r.stderr.includes("Skipping invalid file"), `both sent ${both}; bodies identical ${a === b}`];
  },
};

// ---------- CLI ----------

async function main(argv) {
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const bin = flag("--bru") ? resolve(flag("--bru")) : "bru";
  const only = flag("--only") ? flag("--only").split(",") : null;
  const version = await run(bin, ["--version"], process.cwd());
  if (version.code !== 0) {
    console.error(`verify-bru: cannot run ${bin}`);
    return 2;
  }
  const { server, hits, base } = await startEcho();
  console.log(`# bru ${version.stdout.trim()}`);
  let failed = 0;
  for (const [key, check] of Object.entries(CASES)) {
    if (only && !only.includes(key)) continue;
    hits.length = 0;
    let ok;
    let seen;
    try {
      [ok, seen] = await check({ base, hits, bru: (cwd, args, env) => run(bin, args, cwd, env) });
    } catch (e) {
      [ok, seen] = [false, `case crashed: ${e.message}`];
    }
    if (!ok) failed++;
    console.log(`${key}\t${ok ? "ok" : "FAIL"}\t${seen}`);
  }
  server.close();
  return failed ? 1 : 0;
}

// realpath: Node resolves import.meta.url through symlinks but not argv[1], and
// skills are usually installed as symlinked directories.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
