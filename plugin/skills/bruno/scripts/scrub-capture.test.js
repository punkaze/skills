import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSecretsFile, scrub } from "./scrub-capture.js";
import { isCredentialName } from "./lint-bru.js";

const here = dirname(fileURLToPath(import.meta.url));
const SECRETS = [
  { name: "TEST_USER", value: "qa.tester" },
  { name: "TEST_PASSWORD", value: "p@ss word!" },
  { name: "TEST_EMAIL", value: "jane.doe@corp-mail.test" },
  { name: "TEST_HANDLE", value: "jane0812345678" },
];
const isJson = (s) => {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
};
// Scrubs with SECRETS (or the given list); JSON in means valid JSON out.
const clean = (input, secrets = SECRETS) => {
  const out = scrub(input, secrets).text;
  if (isJson(input)) assert.ok(isJson(out), "output is valid JSON");
  return out;
};
const cli = (args, input) => spawnSync(process.execPath, [join(here, "scrub-capture.js"), ...args], { input, encoding: "utf8" });

test("parseSecretsFile reads .env lines and drops empty values", () => {
  assert.deepEqual(parseSecretsFile("# comment\nexport TEST_USER=qa.tester\nTEST_PASSWORD='p@ss word!'\nEMPTY=\nPIN=12\n"), [
    { name: "TEST_USER", value: "qa.tester" },
    { name: "TEST_PASSWORD", value: "p@ss word!" },
    { name: "PIN", value: "12" },
  ]);
});

test("scrub refuses to run without a usable secret value", () => {
  assert.throws(() => scrub("{}", []), /no secret value/);
  assert.throws(() => scrub("{}", [{ name: "PIN", value: "12" }]), /no secret value/);
  // M5: a whitespace-only value would match every run of spaces.
  assert.throws(() => scrub("{}", [{ name: "BLANK", value: "    " }]), /no secret value/);
});

test("listed values go first: plain, URL-encoded, form-encoded and JSON-escaped, any case", () => {
  const input = '{"user":"QA.Tester","login":"qa.tester","q":"/search?u=qa.tester&p=p%40ss%20word!","form":"p=p%40ss+word!","json":"p@ss word!","mail":"jane.doe@corp-mail.test"}';
  assert.equal(clean(input), '{"user":"<TEST_USER>","login":"<TEST_USER>","q":"/search?u=<TEST_USER>&p=<TEST_PASSWORD>","form":"p=<TEST_PASSWORD>","json":"<TEST_PASSWORD>","mail":"<TEST_EMAIL>"}');
});

test("a listed value that contains phone digits is replaced whole", () => {
  assert.equal(clean('{"handle":"jane0812345678"}'), '{"handle":"<TEST_HANDLE>"}');
});

test("emails: server-masked, used as JSON keys, %40-encoded, or left around a listed username", () => {
  const input = '{"masked":"j***@corp-mail.test","members":{"bob.smith@corp-mail.test":"admin"},"link":"/invite?email=bob.smith%40corp-mail.test","login":"qa.tester@corp-mail.test"}';
  assert.equal(clean(input), '{"masked":"user@example.com","members":{"user@example.com":"admin"},"link":"/invite?email=user%40example.com","login":"user@example.com"}');
});

test("signed-URL params are redacted, also behind JSON-escaped ampersands", () => {
  const input = '{"url":"https://files.s3.amazonaws.com/a.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLEKEY%2F20261112%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261112T000000Z&X-Amz-Expires=900&X-Amz-Signature=0f1e2d3c4b5a69788796a5b4c3d2e1f0&X-Amz-Security-Token=FQoGZXIvYXdzEXAMPLE","u2":"https://files.s3.amazonaws.com/b.png?X-Amz-Credential=AKIAEXAMPLEKEY\\u0026X-Amz-Signature=deadbeefcafe"}';
  assert.equal(clean(input), '{"url":"https://files.s3.amazonaws.com/a.png?X-Amz-Algorithm=<redacted>&X-Amz-Credential=<redacted>&X-Amz-Date=<redacted>&X-Amz-Expires=<redacted>&X-Amz-Signature=<redacted>&X-Amz-Security-Token=<redacted>","u2":"https://files.s3.amazonaws.com/b.png?X-Amz-Credential=<redacted>\\u0026X-Amz-Signature=<redacted>"}');
});

test("values under token-like keys and params are replaced wherever else they appear", () => {
  const input = '{"shareToken":"q8Zr2LmN0pXyT7vW","next":"/shares/q8Zr2LmN0pXyT7vW/accept","cb":"/cb?sessionToken=Zx9yW8vU7tS6","again":"Zx9yW8vU7tS6"}';
  assert.equal(clean(input), '{"shareToken":"<redacted>","next":"/shares/<redacted>/accept","cb":"/cb?sessionToken=<redacted>","again":"<redacted>"}');
});

test("JWTs and Bearer credentials", () => {
  assert.equal(clean('{"jwt":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl","h":"Bearer abcdefgh12345678"}'), '{"jwt":"<jwt>","h":"Bearer <redacted>"}');
});

test("phones and OTPs lose their digits; dates, timestamps, IDs and versions stay; JSON stays valid", () => {
  const input = '{"phone":"+66812345678","alt":"+66 81 234 5678","local":"0812345678","masked":"081****678","msg":"Your code is 482913.","otp":"551234","verificationCode":"7788","createdAt":"2026-11-12T06:49:00Z","ts":1731390540000,"id":"4821","orderNo":"20261112000123","version":"0.41.0","price":10.5}';
  const out = clean(input);
  assert.equal(out, '{"phone":"+00000000000","alt":"+00 00 000 0000","local":"0000000000","masked":"0000000000","msg":"Your code is 000000.","otp":"<redacted>","verificationCode":"<redacted>","createdAt":"2026-11-12T06:49:00Z","ts":1731390540000,"id":"4821","orderNo":"20261112000123","version":"0.41.0","price":10.5}');
  assert.doesNotThrow(() => JSON.parse(out));
});

test("CLI fails closed, then scrubs stdin to stdout with a value-free summary on stderr", () => {
  const d = mkdtempSync(join(tmpdir(), "scrub-cli-"));
  writeFileSync(join(d, "short.env"), "PIN=12\n");
  writeFileSync(join(d, "ok.env"), "TEST_USER=qa.tester\nPIN=12\n");
  const input = '{"user":"qa.tester","token":"tok-abcdef-123456"}';
  for (const args of [[], ["--secrets", join(d, "missing.env")], ["--secrets", join(d, "short.env")]]) {
    const r = cli(args, input);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
  }
  const r = cli(["--secrets", join(d, "ok.env")], input);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{"user":"<TEST_USER>","token":"<redacted>"}');
  assert.match(r.stderr, /^scrub-capture: exact 1, json-key 1; ignored PIN \(shorter than 4 characters\)$/m);
  for (const value of ["qa.tester", "tok-abcdef-123456"]) assert.ok(!r.stderr.includes(value));
});

test("CLI runs when invoked through a symlinked directory", () => {
  const tmp = mkdtempSync(join(tmpdir(), "scrub-link-"));
  symlinkSync(here, join(tmp, "scripts"), "dir");
  writeFileSync(join(tmp, "s.env"), "TEST_USER=qa.tester\n");
  const r = spawnSync(process.execPath, [join(tmp, "scripts", "scrub-capture.js"), "--secrets", join(tmp, "s.env")], { input: '{"user":"qa.tester"}', encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{"user":"<TEST_USER>"}');
});

test("C1, M3, M5: .env values are read the way bru's dotenv reads them", () => {
  const env = 'TEST_USER=qa.tester # the QA login\nTEST_PASSWORD="Sup3r!pw" # quoted\nHASHED=abcd#tail\nESC="has \\"esc\\""\nBLANK="    "\nAPI-KEY=abcdefgh\n';
  assert.deepEqual(parseSecretsFile(env), [
    { name: "TEST_USER", value: "qa.tester" },
    { name: "TEST_PASSWORD", value: "Sup3r!pw" },
    { name: "HASHED", value: "abcd" },
    // dotenv keeps \" as is; the unescaped form is listed too.
    { name: "ESC", value: 'has \\"esc\\"' },
    { name: "ESC", value: 'has "esc"' },
    { name: "API-KEY", value: "abcdefgh" },
  ]);
  assert.equal(clean('{"u":"qa.tester","k":"abcdefgh"}', parseSecretsFile(env)), '{"u":"<TEST_USER>","k":"<API_KEY>"}');
});

test("C2: a listed value is caught form-encoded, and a credential is caught as a form body's first param", () => {
  assert.equal(
    clean('{"body":"password=p%40ss+word%21&username=qa.tester","b2":"p%40ss%20word%21","b3":"p%40ss+word!"}'),
    '{"body":"password=<TEST_PASSWORD>&username=<TEST_USER>","b2":"<TEST_PASSWORD>","b3":"<TEST_PASSWORD>"}',
  );
  assert.equal(clean('{"f":"v=it%27s%28a%29%2A%7Ex"}', [{ name: "ODD", value: "it's(a)*~x" }]), '{"f":"v=<ODD>"}');
  assert.equal(clean('{"body":"client_secret=abcDEF123456&grant_type=x"}'), '{"body":"client_secret=<redacted>&grant_type=x"}');
  assert.equal(clean("client_secret=abcDEF123456&grant_type=x&p=p%40ss+word%21"), "client_secret=<redacted>&grant_type=x&p=<TEST_PASSWORD>");
});

test("C3: invite and share links, codes and keys, and tokens in a URL fragment", () => {
  assert.equal(
    clean('{"inviteUrl":"https://app.test/invite/q8Zr2LmN0pXyT7vW","inviteCode":"X7KQ9PZM","shareKey":"Kx81mQpz77","next":"/invite/q8Zr2LmN0pXyT7vW/accept"}'),
    '{"inviteUrl":"<redacted>","inviteCode":"<redacted>","shareKey":"<redacted>","next":"/invite/<redacted>/accept"}',
  );
  assert.equal(clean('{"url":"https://app.test/shares/q8Zr2LmN0pXyT7vW","slug":"/shares/summer-photos"}'), '{"url":"https://app.test/shares/<redacted>","slug":"/shares/summer-photos"}');
  assert.equal(
    clean('{"loc":"https://app.test/cb#access_token=ya29A0AfB_byCxyzLongOpaque&token_type=bearer"}'),
    '{"loc":"https://app.test/cb#access_token=<redacted>&token_type=<redacted>"}',
  );
});

test("C4: cookies and authorization headers are redacted whole, with or without a scheme", () => {
  assert.equal(
    clean('{"set-cookie":["connect.sid=s%3AAbCdEf123456.sigXYZ; Path=/; HttpOnly"],"cookie":"sid=abcdef123456"}'),
    '{"set-cookie":["<redacted>"],"cookie":"<redacted>"}',
  );
  for (const v of ["Bearer abcdefgh12345678", "Token abcdefgh12345678", "abcdefgh12345678"]) {
    assert.equal(clean(`{"authorization":"${v}"}`), '{"authorization":"<redacted>"}');
  }
  assert.equal(
    clean("HTTP/1.1 200 OK\nSet-Cookie: sid=abcdef123456; Path=/\nAuthorization: Token abcdefgh12345678\n"),
    "HTTP/1.1 200 OK\nSet-Cookie: <redacted>\nAuthorization: <redacted>\n",
  );
});

test("I1: a 1 MB base64 blob or digit run is scrubbed in under a second", () => {
  const bytes = Buffer.from(Array.from({ length: 750000 }, (_, i) => (i * 7919) % 256));
  for (const blob of [bytes.toString("base64"), bytes.toString("base64url"), "7".repeat(1000000)]) {
    assert.ok(!blob.includes("@"));
    for (const input of [`{"blob":"${blob}"}`, `blob=${blob}`]) {
      const start = Date.now();
      clean(input);
      assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
    }
  }
});

test("I2: a short listed value never splits a JWT or a scheme credential", () => {
  assert.equal(
    clean('{"h":"Bearer xYz9DemoAbCdEfGh1234567890","file":"https://b.s3.amazonaws.com/k?X-Amz-Signature=ab12demo34cd"}', [{ name: "TEST_USER", value: "demo" }]),
    '{"h":"Bearer <redacted>","file":"https://b.s3.amazonaws.com/k?X-Amz-Signature=<redacted>"}',
  );
  assert.equal(clean('{"jwt":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.c2lnZGVtb2FiYw"}', [{ name: "X", value: "ZW1v" }]), '{"jwt":"<jwt>"}');
});

test("I3: placeholders are never scrubbed again, and a second run changes nothing", () => {
  const admin = [{ name: "ADMIN_USER", value: "admin" }, { name: "ADMIN_PASSWORD", value: "Sup3rSecret!" }];
  const once = clean('{"u":"admin","p":"Sup3rSecret!","passwordPolicy":"password","note":"admin password"}', admin);
  assert.equal(once, '{"u":"<ADMIN_USER>","p":"<ADMIN_PASSWORD>","passwordPolicy":"<redacted>","note":"<ADMIN_USER> password"}');
  assert.equal(clean(once, admin), once);
});

test("I4: every name lint treats as a credential is scrubbed to a placeholder lint accepts", () => {
  const out = clean('{"pwd":"hunter2222","privateKey":"MIIEvQIBADANBgkq","accessKey":"AKIAIOSFODNN7EXAMPLE","clientKey":"ck_live_abc123","authorization":"Bearer abcdefgh12345678","x-session":"S3ss-abcdef-99887766","otp":"551234","pin":1234}');
  assert.equal(out, '{"pwd":"<redacted>","privateKey":"<redacted>","accessKey":"<redacted>","clientKey":"<redacted>","authorization":"<redacted>","x-session":"<redacted>","otp":"<redacted>","pin":"<redacted>"}');
  for (const [k, v] of Object.entries(JSON.parse(out))) if (isCredentialName(k)) assert.match(v, /^<[A-Za-z0-9_]+>$/, k);
});

test("I5: phone formats lose their digits; order ids, timestamps and amounts stay", () => {
  assert.equal(
    clean('{"a":"081-234-5678","b":"+1 (415) 555-2671","phone":"66812345678","msisdn":66812345678,"d":"(02) 123 4567","f":"415-555-2671","orderId":"20261123001","ts":1763856000,"amount":123456,"total":"123456"}'),
    '{"a":"000-000-0000","b":"+0 (000) 000-0000","phone":"00000000000","msisdn":"00000000000","d":"(00) 000 0000","f":"000-000-0000","orderId":"20261123001","ts":1763856000,"amount":123456,"total":"123456"}',
  );
  assert.equal(clean("phone=66812345678&orderId=20261123001&ts=1763856000&amount=123456"), "phone=00000000000&orderId=20261123001&ts=1763856000&amount=123456");
});

test("I6: a request body bru stores as a JSON string is scrubbed as JSON", () => {
  const body = (refresh, session, user) => JSON.stringify({ request: { data: JSON.stringify({ refreshToken: refresh, sessionId: session, user }) } });
  const scrubbed = body("<redacted>", "<redacted>", "<TEST_USER>");
  assert.equal(clean(body("rT_9f8e7d6c5b4a3210", "s3ss10nXYZ", "qa.tester")), scrubbed);
  assert.equal(clean(`captured ${body("rT_9f8e7d6c5b4a3210", "s3ss10nXYZ", "qa.tester")}`), `captured ${scrubbed}`);
});

test("I7: listed values escaped the Go or PHP way are caught, in JSON and in text", () => {
  const odd = [{ name: "ODD", value: "p&ss<x>/y@z" }];
  assert.equal(clean('{"go":"p\\u0026ss\\u003cx\\u003e/y@z","php":"p&ss<x>\\/y\\u0040z"}', odd), '{"go":"<ODD>","php":"<ODD>"}');
  assert.equal(clean("go=p\\u0026ss\\u003cx\\u003e\\/y\\u0040z;", odd), "go=<ODD>;");
});

test("I8: an email with a %2B-encoded tag is replaced whole", () => {
  assert.equal(clean('{"q":"/u?email=jane.doe%2Bqa%40corp.test","raw":"Jane.Doe+qa@Corp.TEST"}'), '{"q":"/u?email=user%40example.com","raw":"user@example.com"}');
});

test("M1: a credential value with an escaped quote is redacted whole", () => {
  assert.equal(clean('{"token":"abc\\"defghijk"}'), '{"token":"<redacted>"}');
  assert.equal(clean('log {"token":"abc\\"defghijk"}'), 'log {"token":"<redacted>"}');
});

test("CLI: an inline .env comment still scrubs; a refusal never echoes the argument; a bare --secrets is refused", () => {
  const d = mkdtempSync(join(tmpdir(), "scrub-cli-"));
  writeFileSync(join(d, "comment.env"), "TEST_USER=qa.tester # the QA login\n");
  writeFileSync(join(d, "blank.env"), 'BLANK="    "\n');
  const ok = cli(["--secrets", join(d, "comment.env")], '{"u":"qa.tester"}');
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, '{"u":"<TEST_USER>"}');
  const mistaken = "value-passed-by-mistake";
  for (const args of [["--secrets", join(d, "blank.env")], ["--secrets", mistaken], ["--secrets", join(d, "comment.env"), "--secrets"]]) {
    const r = cli(args, '{"u":"qa.tester"}');
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.ok(!r.stderr.includes(mistaken));
  }
  assert.match(cli(["--secrets", mistaken], "{}").stderr, /cannot read the file given to --secrets/);
});

const JWT_SAMPLE = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";

test("round 2: a JWT URL-encoded inside another URL or glued to a word character is still caught", () => {
  assert.equal(
    clean(`{"next":"https://idp/logout?continue=https%3A%2F%2Fapp%2Fcb%3Fid_token%3D${JWT_SAMPLE}%26x%3D1"}`),
    '{"next":"https://idp/logout?continue=https%3A%2F%2Fapp%2Fcb%3Fid_token%3D<jwt>%26x%3D1"}',
  );
  assert.equal(clean(`Location: https://app.test/cb%23id_token%3D${JWT_SAMPLE}&state=x\n`), "Location: https://app.test/cb%23id_token%3D<jwt>&state=x\n");
  assert.equal(clean(`{"a":"%22${JWT_SAMPLE}%22","b":"Bearer%20${JWT_SAMPLE}","c":"monkeyJump.config.json"}`), '{"a":"%22<jwt>%22","b":"Bearer%20<jwt>","c":"monkeyJump.config.json"}');
});

test("round 2: one-time codes are zeroed by key in JSON, an ordinary code stays", () => {
  assert.equal(
    clean('{"mfaCode":"123456","smsCode":654321,"totp":"112233","authCode":"778899","securityCode":"4455","twoFactorCode":"908172","code":"551234","mfa":{"code":"482913"}}'),
    '{"mfaCode":"000000","smsCode":"000000","totp":"000000","authCode":"000000","securityCode":"0000","twoFactorCode":"000000","code":"000000","mfa":{"code":"000000"}}',
  );
  const ordinary = '{"code":"TH","status":{"code":200},"error":{"code":"40401"},"countryCode":"66","errorCode":"40401","items":[{"code":"SKU-1234"}]}';
  assert.equal(clean(ordinary), ordinary);
});

test("round 2: a number under a credential name is redacted, in JSON and in text", () => {
  const input = '{"password":12345678,"token":123456789012,"apiKey":987654321}';
  assert.equal(clean(input), '{"password":"<redacted>","token":"<redacted>","apiKey":"<redacted>"}');
  assert.equal(clean(`log ${input}`), 'log {"password":<redacted>,"token":"<redacted>","apiKey":"<redacted>"}');
});

test("round 3: a value too long to compile fails closed, and stderr holds no part of it", () => {
  const d = mkdtempSync(join(tmpdir(), "scrub-long-"));
  const long = "z" + "Q7".repeat(20000);
  writeFileSync(join(d, "long.env"), `LONG=${long}\n`);
  const r = cli(["--secrets", join(d, "long.env")], `{"a":"${long}","b":"x"}`);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /too long to match in every encoding, refusing to scrub/);
  assert.ok(!/Q7|zQ/.test(r.stderr));
});

test("round 3: a 2.5K-character value is caught form-encoded, PHP-escaped and in another case", () => {
  const value = "Q7/x ".repeat(500);
  const input = `{"form":"v=${new URLSearchParams({ v: value }).toString().slice(2)}","php":"${value.toLowerCase().replace(/\//g, "\\/")}"}`;
  assert.equal(clean(input, [{ name: "LONG", value }]), '{"form":"v=<LONG>","php":"<LONG>"}');
});

test("round 3: a number under a TTL or expiry name is kept on the OTP branch too; tokenAccount is no count", () => {
  const ttl = '{"otpExpiresIn":3600,"pinTtl":3600,"otp_expiry":3600}';
  assert.equal(clean(ttl), ttl);
  assert.equal(clean(`log ${ttl}`), `log ${ttl}`);
  assert.equal(clean('{"tokenAccount":123456789012,"max_tokens":100,"prompt_tokens":12}'), '{"tokenAccount":"<redacted>","max_tokens":100,"prompt_tokens":12}');
});

test("round 2: unterminated escaped quotes, repeated names and paths stay linear at 100 KB", () => {
  for (const input of ['x "' + '\\"'.repeat(50000), "phone".repeat(20000), "/share".repeat(17000), "eyJ".repeat(34000) + "."]) {
    const start = Date.now();
    clean(input);
    assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
  }
});

test("round 2: a number under a TTL, expiry or count name is kept; a real numeric credential is not", () => {
  const usage = '{"usage":{"prompt_tokens":12,"completion_tokens":34,"total_tokens":46},"expires_in":3600,"tokenTtl":900}';
  assert.equal(clean(usage), usage);
  assert.equal(clean(`log ${usage}`), `log ${usage}`);
  assert.equal(clean('{"token":123456789012,"password":12345678}'), '{"token":"<redacted>","password":"<redacted>"}');
  // The exception is for numbers only.
  assert.equal(clean('{"max_tokens":"abc12345xyz"}'), '{"max_tokens":"<redacted>"}');
});

test("final fix round: a value held in an object under a credential-named key is redacted too; the TTL exception still wins", () => {
  assert.equal(
    clean('{"token":{"access":"aBcDeFgHiJ1234567890","refresh":"zYxWvUtSrQ0987654321"}}'),
    '{"token":{"access":"<redacted>","refresh":"<redacted>"}}',
  );
  assert.equal(clean('{"apiKey":{"value":"aBcDeFgHiJ1234567890"}}'), '{"apiKey":{"value":"<redacted>"}}');
  const ttl = '{"token":{"expires_in":3600}}';
  assert.equal(clean(ttl), ttl);
});

// 2.2.0 fix 6: --secrets-from-bru. A tiny .bru collection in a temp dir.
function bruCollection(files) {
  const dir = mkdtempSync(join(tmpdir(), "scrub-bru-"));
  const all = { "bruno.json": '{"version":"1","name":"t","type":"collection"}\n', ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

test("fix 6: --secrets-from-bru loads a body:json credential literal and a JWT literal, and redacts both without either value reaching stdout or stderr", () => {
  const dir = bruCollection({
    "auth/login.bru": [
      "meta {", "  name: Login", "  type: http", "  seq: 1", "}", "",
      "post {", "  url: {{baseUrl}}/login", "  body: json", "  auth: bearer", "}", "",
      "body:json {", "  {", '    "password": "seedPass123"', "  }", "}", "",
      "auth:bearer {", `  token: ${JWT_SAMPLE}`, "}", "",
    ].join("\n"),
  });
  const input = `{"password":"seedPass123","jwt":"${JWT_SAMPLE}"}`;
  const r = cli(["--secrets-from-bru", dir], input);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{"password":"<password>","jwt":"<jwt>"}');
  assert.match(r.stderr, /loaded \d+ value\(s\) from \.bru files/);
  for (const value of ["seedPass123", "eyJhbGciOiJIUzI1NiJ9"]) {
    assert.ok(!r.stdout.includes(value));
    assert.ok(!r.stderr.includes(value));
  }
});

test("fix 6: --secrets-from-bru is repeatable and combinable with --secrets; a collection with no literals is refused", () => {
  const dir1 = bruCollection({
    "auth/login.bru": [
      "meta {", "  name: Login", "  type: http", "  seq: 1", "}", "",
      "post {", "  url: {{baseUrl}}/login", "  body: json", "  auth: none", "}", "",
      "body:json {", "  {", '    "password": "seedPass123"', "  }", "}", "",
    ].join("\n"),
  });
  const dir2 = bruCollection({
    "auth/jwt.bru": [
      "meta {", "  name: Jwt", "  type: http", "  seq: 1", "}", "",
      "get {", "  url: {{baseUrl}}/jwt", "  body: none", "  auth: bearer", "}", "",
      "auth:bearer {", `  token: ${JWT_SAMPLE}`, "}", "",
    ].join("\n"),
  });
  const d = mkdtempSync(join(tmpdir(), "scrub-bru-env-"));
  writeFileSync(join(d, "s.env"), "TEST_USER=qa.tester\n");
  const input = `{"user":"qa.tester","password":"seedPass123","jwt":"${JWT_SAMPLE}"}`;
  const r = cli(["--secrets", join(d, "s.env"), "--secrets-from-bru", dir1, "--secrets-from-bru", dir2], input);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{"user":"<TEST_USER>","password":"<password>","jwt":"<jwt>"}');

  const empty = bruCollection({
    "ping.bru": ["meta {", "  name: Ping", "  type: http", "  seq: 1", "}", "", "get {", "  url: {{baseUrl}}/ping", "  body: none", "  auth: none", "}", ""].join("\n"),
  });
  const refused = cli(["--secrets-from-bru", empty], '{"a":"b"}');
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /--secrets.*--secrets-from-bru|--secrets-from-bru.*--secrets/);
});

test("fix 7: a short digits-only listed value under a non-secret name (PORT) is ignored; a password, PIN or phone of the same shape is not", () => {
  const secrets = [
    { name: "PORT", value: "3001" },
    { name: "PASSWORD", value: "31415926" },
    { name: "PIN", value: "4821" },
    { name: "TEST_PHONE", value: "0812345678" },
  ];
  const input = '{"baseUrl":"http://localhost:3001/health","note":"31415926 4821 0812345678"}';
  assert.equal(clean(input, secrets), '{"baseUrl":"http://localhost:3001/health","note":"00000000 0000 0000000000"}');
});

test("fix 7: CLI names an ignored port-like value on stderr, never printing it", () => {
  const d = mkdtempSync(join(tmpdir(), "scrub-port-"));
  writeFileSync(join(d, "app.env"), "PORT=3001\nTEST_USER=qa.tester\n");
  const r = cli(["--secrets", join(d, "app.env")], '{"baseUrl":"http://localhost:3001","user":"qa.tester"}');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '{"baseUrl":"http://localhost:3001","user":"<TEST_USER>"}');
  assert.match(r.stderr, /ignored PORT/);
  assert.ok(!r.stderr.includes("3001"));
});

test("fix round 1: the port rule is an allowlist by the name's last segment, not a blocklist — every other short digits-only name still scrubs", () => {
  const leak = ["PASS", "TEST_PASS", "DB_PASS", "PINCODE", "PIN1", "PASSKEY", "KEY", "CVV2", "TEST_USER", "USERNAME", "TEST_LOGIN", "ACCOUNT_ID", "TAX_ID"];
  for (const name of leak) {
    assert.equal(clean('{"v":"48213"}', [{ name, value: "48213" }]), '{"v":"00000"}', name);
  }
});

test("fix round 1: PORT, DB_PORT, REDIS_DB, QUEUE_CONCURRENCY and RATE_LIMIT are kept; a 6-digit value under PORT is still scrubbed", () => {
  const kept = ["PORT", "DB_PORT", "REDIS_DB", "QUEUE_CONCURRENCY", "RATE_LIMIT"];
  for (const name of kept) {
    const secrets = [{ name, value: "48213" }, { name: "TEST_USER2", value: "qa.tester" }];
    assert.equal(clean('{"v":"48213","u":"qa.tester"}', secrets), '{"v":"48213","u":"<TEST_USER2>"}', name);
  }
  assert.equal(clean('{"v":"123456"}', [{ name: "PORT", value: "123456" }]), '{"v":"000000"}');
});

test("fix 8: a timestamp under a token/count-suffixed name survives; a real secret under the same shape, or a non-date string there, does not", () => {
  const input = '{"refresh_token_expired_at":"2026-11-23T10:00:00.000Z","tokenCreatedAt":1700000000000,"access_token":"aBcDeFgHiJ1234567890","token_expired_at":"not-a-date"}';
  assert.equal(
    clean(input),
    '{"refresh_token_expired_at":"2026-11-23T10:00:00.000Z","tokenCreatedAt":1700000000000,"access_token":"<redacted>","token_expired_at":"<redacted>"}',
  );
});

test("fix round 1: the timestamp exemption only accepts an epoch-shaped (10 or 13 digit) number or an ISO date — a longer digit string under the same name shape is still a credential", () => {
  assert.equal(clean('{"api_key_at":"12345678901234567890123"}'), '{"api_key_at":"<redacted>"}');
  assert.equal(clean('{"access_token_expiry":"12345678901234567890"}'), '{"access_token_expiry":"<redacted>"}');
  const kept = '{"refresh_token_expired_at":"1700000000000"}';
  assert.equal(clean(kept), kept);
});
