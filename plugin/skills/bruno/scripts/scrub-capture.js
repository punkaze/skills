#!/usr/bin/env node
// Scrubs a captured response, or a whole `bru run --reporter-json` report, before any of
// it goes into an example { } block.
//   node scrub-capture.js --secrets <file> [--secrets-from-bru <collection-root>] ...
//     < captured > scrubbed
// Fails closed: exit 2 and nothing on stdout without a secrets value of MIN_LENGTH+
// characters, from a --secrets file or a --secrets-from-bru collection. stderr counts
// replacements per rule, never values.
// Valid JSON is scrubbed string by string (a string holding JSON, as bru stores request
// bodies, is scrubbed as JSON), so the output stays valid JSON. Other text is one string.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCredentialName, listBruFiles, literalSecrets } from "./lint-bru.js";

export const MIN_LENGTH = 4;
const PLACEHOLDER = /^<[A-Za-z0-9_]+>$/;

// Names whose values are credentials: lint's list, plus names only a capture holds.
const STRONG = /token|secret|passw|credential|signature|authorization|cookie|api[_-]?key/i;
const EXTRA = new Set(["pwd", "otp", "pin", "passcode", "sig", "sid", "session"]);
// An invite, share, verify or reset link or code works as a credential too (inviteUrl, shareKey).
const LINK = /invit|share|verif|reset|confirm|magic/i;
const LINK_SEGMENTS = new Set(["code", "key", "url", "uri", "link"]);
const segments = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/);
export function isSecretName(name) {
  const segs = segments(name);
  if (LINK.test(name) && segs.some((s) => LINK_SEGMENTS.has(s))) return true;
  if (/_url$|Url$/.test(name)) return false;
  return isCredentialName(name) || STRONG.test(name) || segs.some((s) => EXTRA.has(s));
}
// Signed-URL params: every one of them is part of the signature.
const SIGNED_URL_PARAM = /^(?:X-(?:Amz|Goog)-|Policy$|Key-Pair-Id$)/i;
const isSecretParam = (name, value) => (isSecretName(name) && !isTimeExempt(name, value)) || SIGNED_URL_PARAM.test(name);
// A one-time code: an otp/totp/pin/passcode name, a code qualified as one (mfaCode,
// smsCode, securityCode, twoFactorCode), or a bare code, as in text mode, unless it sits
// under a status or error ({"error":{"code":"40401"}}). Only 4-8 digits are zeroed, so
// "code":"TH" and "code":200 stay anyway.
const OTP_WORDS = new Set(["otp", "totp", "hotp", "mfa", "2fa", "sms", "auth", "oauth", "security", "two", "factor", "verify", "verification", "login", "access", "onetime"]);
const isOtpName = (name, parent) => {
  const segs = segments(name);
  if (segs.some((s) => ["otp", "totp", "hotp", "passcode", "pin"].includes(s))) return true;
  if (!segs.includes("code")) return false;
  if ([...segs, ...segments(parent)].some((s) => OTP_WORDS.has(s))) return true;
  return segs.length === 1 && !/status|error|err|result|response|http/i.test(parent);
};
const isPhoneName = (name) => /phone|mobile|msisdn/i.test(name) || segments(name).includes("tel");
// A number under a name ending in a TTL, expiry or count word is config, not a credential
// (tokenTtl, expires_in, max_tokens, *Count). Strings under these names follow the normal rules.
// By the last segment, so tokenAccount is not a count.
const isCountName = (name) => {
  const segs = segments(name);
  const last = segs.at(-1);
  return ["ttl", "expiry", "expiration", "expires", "tokens", "count"].includes(last) || (last === "in" && segs.at(-2) === "expires");
};
// A key whose last segment (same segments() split) is at/date/time/timestamp/on isn't a
// secret after all when its OWN value is epoch-shaped (10 or 13 digits) or looks like an
// ISO-8601 date/time (refresh_token_expired_at, tokenCreatedAt). Any other string under it
// still follows the normal rules (token_on: "abc..." stays redacted; a 20+-digit value
// under api_key_at or access_token_expiry isn't a real timestamp either). A count name
// (isCountName) is a separate, pre-existing exemption that already covers JSON numbers
// only, never strings — this doesn't widen it to strings too.
const TIME_SEGMENTS = new Set(["at", "date", "time", "timestamp", "on"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const EPOCH = /^\d{10}$|^\d{13}$/;
const isTimeExempt = (name, value) => TIME_SEGMENTS.has(segments(name).at(-1)) && (EPOCH.test(value) || ISO_DATE.test(value));

// bru reads .env with dotenv 16 rules (@usebruno/filestore parseDotEnv): an unquoted value
// ends at "#", quotes are stripped, and \n expands inside double quotes. dotenv keeps \" as
// is, so a double-quoted value is listed both as dotenv reads it and unescaped.
const DOTENV_LINE = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm;
export function parseSecretsFile(text) {
  const out = [];
  for (const m of text.replace(/\r\n?/g, "\n").matchAll(DOTENV_LINE)) {
    let value = (m[2] || "").trim();
    const quote = value[0];
    value = value.replace(/^(['"`])([\s\S]*)\1$/, "$2");
    if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    const unescaped = quote === '"' ? value.replace(/\\(["\\])/g, "$1") : value;
    // A whitespace-only value would match every run of spaces: drop it like an empty one.
    for (const v of new Set([value, unescaped])) if (v.trim()) out.push({ name: m[1], value: v });
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hex = (n, width) => n.toString(16).toUpperCase().padStart(width, "0");
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
// Every way one character of a value shows up in a report: as is, URL- or form-encoded
// (form encoders also encode !'()*~), JSON-, Go- or PHP-escaped (\u0026, \/), or as an
// HTML entity. Matching per character also catches a value with mixed encodings.
function charPattern(c) {
  // No encoder touches letters, digits or _.- (they stay literal, which keeps the regex fast).
  if (/[\w.-]/.test(c)) return escapeRe(c);
  const code = c.codePointAt(0);
  const units = [...Array(c.length).keys()].map((i) => `\\u${hex(c.charCodeAt(i), 4)}`).join("");
  const forms = new Set([c, encodeURIComponent(c), JSON.stringify(c).slice(1, -1), units, `&#${code};`, `&#x${hex(code, 1)};`]);
  if (c === " ") forms.add("+");
  if (c === "/") forms.add("\\/");
  if (/[!'()*~]/.test(c)) forms.add(`%${hex(code, 2)}`);
  if (ENTITIES[c]) forms.add(ENTITIES[c]);
  return `(?:${[...forms].map(escapeRe).join("|")})`;
}
const valuePattern = (v) => [...v].map(charPattern).join("");

// Every pattern below can only start at a token boundary or a fixed keyword, so none of
// them backtracks across a long run (a 1 MB base64 blob or digit run stays linear).
// A quoted string, or an escape pair outside one, so an escaped quote never starts a match.
const STRING = /"(?:[^"\\\n]|\\.)*"|\\./g;
// A dotted chain of token characters; the jwt rule finds the JWT inside it (see jwtIn).
const CHAIN = /(?<![\w.-])[\w-]+(?:\.[\w-]*)+/g;
// ponytail: a scheme credential is 8+ token characters with a non-letter, or 16+ letters,
// so "Basic information" stays; an authorization header or key catches the rest.
const SCHEME = /\b(Bearer|Basic|Token)\s+(?=[A-Za-z]{16}|[A-Za-z]*[\d._~+/=-])[\w.~+/=-]{8,}/gi;
const HEADER = /^([ \t]*([\w-]+)[ \t]*:[ \t]*)(\S.*)$/gm;
// "key": "value" or "key": number (also one a listed value was held inside).
const KV = /"([^"\\\n]{1,200})"(\s*:\s*)(?:"((?:[^"\\\n]|\\.)*)"|(-?[\d\uE000-\uF8FF][\d.eE+\uE000-\uF8FF-]*))/g;
// name=value in a query, a fragment (#access_token=), a form body (first param too) or a cookie.
const PARAM = /(\\u0026|^|[^\w.-])([\w.-]+)=([^&#"'\s\\;<>]+)/gm;
// A path; the link rule redacts a token-like segment after an invite, share, verify or
// reset segment (/invite/q8Zr2LmN0pXy).
const PATH = /(?:\/[\w-]*)+/g;
const EMAIL = /(?<![\w.+*%\uE000-\uF8FF-])[\w.+*%\uE000-\uF8FF-]+(@|%40)[A-Za-z0-9*-]+(?:\.[A-Za-z0-9*-]+)*\.[A-Za-z]{2,}/g;
// A phone: "+" then 8-15 digits; "(02) 123 4567"; 2-4/3-4/4 digit groups with one separator
// (081-234-5678); or a national number starting with 0. A bare digit run is an ID, amount or
// timestamp unless a phone-like name holds it (PHONE_KEYED, or isPhoneName for JSON).
const PHONE = /(?<![\w+*.-])(?:\+[\d*](?:[ .()-]{0,2}[\d*]){7,14}|\(\d{1,4}\)[ .-]?\d{3,4}[ .-]?\d{3,4}|\d{2,4}([ .-])\d{3,4}\1\d{4}|0[\d*]{8,10})(?![\w*]|[.-]\d)/g;
// name=number or "name": "number"; the rule checks isPhoneName(name).
const PHONE_KEYED = /(?<![\w-])([\w-]+)("?\s*[:=]\s*"?)(\+?[\d*][\d*\s().-]{6,20}[\d*])/g;
// ponytail: an OTP is 4-8 digits within 20 characters after otp/code/passcode/pin, so a
// 4+ digit error code right after "code" is zeroed too.
const OTP = /((?:otp|code|passcode|\bpin)[^0-9\n]{0,20}?)(\d{4,8})(?!\d)/gi;
const zero = (s) => s.replace(/[\d*]/g, "0");
const digitCount = (s) => (s.match(/\d/g) || []).length;

const isJson = (s) => {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
};
// Calls fn(token, name, isKey, parent) for each string and number token of valid JSON text
// and splices back what it returns. name is the key the value sits under (an array's items
// sit under the array's key), parent the key its object sits under. Everything else
// (layout, escapes, big numbers) stays as is.
function mapJson(src, fn) {
  const outer = [];
  let name = "";
  return src.replace(/("(?:[^"\\]|\\.)*")(\s*:)?|[{[]|[}\]]|-?\d[\d.eE+-]*/g, (tok, str, colon) => {
    if (tok === "{" || tok === "[") outer.push(name);
    else if (tok === "}" || tok === "]") name = outer.pop();
    else if (colon) {
      const out = fn(str, name, true, outer.at(-1) ?? "") + colon;
      name = JSON.parse(str);
      return out;
    } else return fn(tok, name, false, outer.at(-1) ?? "");
    return tok;
  });
}

// Values under credential names, or held in an object under a credential-named key
// (8+ characters, not a plain word like "password"), to replace wherever else they
// appear, e.g. a share token echoed into a later URL path.
export function harvest(text, found = new Set()) {
  const add = (name, v, parent = "") => {
    if (typeof v !== "string" || (!isSecretName(name) && !isSecretName(parent)) || PLACEHOLDER.test(v) || isTimeExempt(name, v)) return;
    if (v.length >= 8 && (/[^A-Za-z]/.test(v) || v.length >= 16)) found.add(v);
    // The credential of "Bearer <token>", for when the token recurs on its own.
    const scheme = v.match(/^(?:Bearer|Basic|Token)\s+(\S{8,})$/i);
    if (scheme) found.add(scheme[1]);
    // A link's own token, for when it recurs without the link.
    if (LINK.test(name)) for (const seg of v.split(/[/?#&=]/)) if (/^[\w-]{8,}$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)) found.add(seg);
  };
  for (const m of text.matchAll(PARAM)) add(m[2], m[3]);
  if (isJson(text)) {
    mapJson(text, (tok, name, isKey, parent) => {
      if (tok[0] !== '"') {
        if (!isCountName(name)) add(name, tok, parent);
        return tok;
      }
      const v = JSON.parse(tok);
      if (!isKey) add(name, v, parent);
      // Escaped text (\u0026 between params) or a string holding JSON: look inside it too.
      if (v !== tok.slice(1, -1) || /^\s*[[{]/.test(v)) harvest(v, found);
      return tok;
    });
  } else {
    for (const m of text.matchAll(KV)) if (m[4] === undefined || !isCountName(m[1])) add(m[1], m[4] ?? (isJson(`"${m[3]}"`) ? JSON.parse(`"${m[3]}"`) : m[3]));
    for (const m of text.matchAll(STRING)) if (m[0][0] === '"' && m[0].includes("\\") && isJson(m[0])) harvest(JSON.parse(m[0]), found);
  }
  return [...found];
}

// A refusal: main prints its fixed message, which never holds a value.
const refusal = (message) => Object.assign(new Error(message), { code: "REFUSED" });
// V8 compiles a regex on first use and can't compile the pattern of a very long value (a
// 40K-character literal, say). Matching it any other way would miss encodings, so the run
// fails closed. (Forcing that compile up front makes every later match ~3x slower.)
const guard = (fn) => {
  try {
    return fn();
  } catch (e) {
    throw e instanceof SyntaxError ? refusal("a secret value is too long to match in every encoding, refusing to scrub") : e;
  }
};

const NO_SECRET = `no secret value of ${MIN_LENGTH}+ characters loaded, refusing to scrub: list the test account's username, email, password and API keys in a --secrets file or load them with --secrets-from-bru`;

export function scrub(input, secrets) {
  const usable = secrets.filter((s) => s.value.trim().length >= MIN_LENGTH);
  if (!usable.length) throw refusal(NO_SECRET);
  // A listed value that's just digits, 5 or fewer of them, is config (a port, a DB index,
  // a small count) ONLY when its name's last segment says so — an allowlist, since any
  // other secret-shaped name (PASS, PINCODE, ACCOUNT_ID, a bare KEY, ...) must still be
  // scrubbed, as in 2.1.0.
  const PORT_SEGMENTS = new Set(["port", "db", "index", "idx", "count", "workers", "concurrency", "limit", "max", "min", "size", "timeout", "ttl", "retries", "attempts", "version", "year", "days"]);
  const isPortLike = ({ name, value }) => /^\d+$/.test(value) && value.length <= 5 && PORT_SEGMENTS.has(segments(name).at(-1));
  const ignoredPorts = [...new Set(usable.filter(isPortLike).map((s) => s.name))];
  const keep = usable.filter((s) => !isPortLike(s));
  if (!keep.length) throw refusal(NO_SECRET);
  const counts = {};
  // A digits-only value becomes zeros of the same length; a name keeps only [A-Za-z0-9_].
  const listed = keep.map(({ name, value }) => ({ value, label: /^\d+$/.test(value) ? "0".repeat(value.length) : `<${name.replace(/\W/g, "_")}>` }));
  // A harvested value is redacted where it was found, so only one that recurs needs the
  // exact pass. Longest first, so a value that contains another is replaced whole.
  const occurrences = (v) => guard(() => (input.match(new RegExp(valuePattern(v), "gi")) || []).length);
  const harvested = harvest(input).filter((v) => occurrences(v) > 1).map((value) => ({ value, label: "<redacted>" }));
  const exact = [...listed, ...harvested].sort((a, b) => b.value.length - a.value.length);
  // ponytail: V8 stops optimizing a regex past ~20 KB of source (a 4 MB report then takes
  // minutes), so the values go into regexes of ~10 KB each (a longer value gets its own),
  // applied in order.
  const chunks = [];
  for (const e of exact) {
    const src = `(${valuePattern(e.value)})`;
    if (!chunks.length || chunks.at(-1).src.length + src.length > 10000) chunks.push({ src: "", entries: [] });
    const c = chunks.at(-1);
    c.src += `${c.src && "|"}${src}`;
    c.entries.push(e);
  }
  for (const c of chunks) c.re = new RegExp(c.src, "gi");
  // Placeholders an earlier run wrote, so scrubbing twice changes nothing.
  const ownRe = new RegExp(`<(?:redacted|jwt${listed.map((e) => (e.label[0] === "<" ? `|${e.label.slice(1, -1)}` : "")).join("")})>`, "g");

  const text = (s) => {
    // Each placeholder is held as one private-use character until the end, so no later
    // rule can match inside it or split it.
    // ponytail: a private-use character already in the input can turn into a label; rare.
    const labels = [];
    const hold = (label) => String.fromCharCode(0xe000 + (labels.includes(label) ? labels.indexOf(label) : labels.push(label) - 1));
    const rule = (name, re, fn) => {
      s = guard(() =>
        s.replace(re, (...m) => {
          const out = fn(...m);
          if (out !== m[0]) counts[name] = (counts[name] || 0) + 1;
          return out;
        }),
      );
    };
    const live = (v) => v && !/^[\uE000-\uF8FF]$/.test(v);
    s = s.replace(ownRe, hold);
    // 1. Whole credentials first, so a short listed value can never split one.
    // A JWT may follow a word character or %XX (id_token%3DeyJ…); glued to one, its
    // payload must start with eyJ too, so "monkeyJump.config.json" stays.
    rule("jwt", CHAIN, (m) => {
      const segs = m.split(".");
      const out = [];
      for (let i = 0; i < segs.length; i++) {
        const at = segs[i].indexOf("eyJ");
        if (at >= 0 && i + 2 < segs.length && segs[i + 1] && (at === 0 || segs[i + 1].startsWith("eyJ"))) {
          out.push(segs[i].slice(0, at) + hold("<jwt>"));
          i += 2;
        } else out.push(segs[i]);
      }
      return out.join(".");
    });
    rule("bearer", SCHEME, (m, kind) => `${kind} ${hold("<redacted>")}`);
    // 2. Listed and harvested values.
    for (const c of chunks) rule("exact", c.re, (m, ...g) => hold(c.entries[g.findIndex((x) => x !== undefined)].label));
    // 3. Credentials by name (a number under one too).
    rule("header", HEADER, (m, lead, name, v) => (isSecretName(name) && !isTimeExempt(name, v) && live(v) ? lead + hold("<redacted>") : m));
    rule("json-key", KV, (m, key, sep, v, num) => (isSecretName(key) && !isTimeExempt(key, v ?? num) && live(v ?? num) && (num === undefined || !isCountName(key)) ? `"${key}"${sep}"${hold("<redacted>")}"` : m));
    rule("url-param", PARAM, (m, lead, name, v) => (isSecretParam(name, v) && live(v) ? `${lead}${name}=${hold("<redacted>")}` : m));
    rule("link", PATH, (m) => m.split("/").map((seg, i, a) => (i && LINK.test(a[i - 1]) && seg.length >= 8 && /\d/.test(seg) && /[A-Za-z]/.test(seg) ? hold("<redacted>") : seg)).join("/"));
    // 4. Personal data: emails (also masked a***@…, %40-encoded, or around a held username),
    //    phones and one-time codes.
    rule("email", EMAIL, (m, at) => `user${at}example.com`);
    rule("phone", PHONE_KEYED, (m, name, sep, num) => (isPhoneName(name) && digitCount(num) >= 8 && digitCount(num) <= 15 ? name + sep + zero(num) : m));
    rule("phone", PHONE, zero);
    // A bare number right under a TTL, expiry or count name ("otpExpiresIn":3600) is kept.
    const countKey = (lead) => (lead.match(/^([\w-]*)"?\s*[:=]\s*$/) || [])[1];
    rule("otp", OTP, (m, lead, digits) => (isCountName(countKey(lead) ?? "") ? m : lead + "0".repeat(digits.length)));
    return s.replace(/[\uE000-\uF8FF]/g, (c) => labels[c.charCodeAt(0) - 0xe000] ?? c);
  };

  // One JSON string or number, by the key it sits under and its object's key.
  const value = (v, name, isString, parent) => {
    let out = isString && /^\s*[[{]/.test(v) && isJson(v) ? json(v) : text(v);
    if (out && !PLACEHOLDER.test(out) && (isSecretName(name) || isSecretName(parent)) && (isString || !isCountName(name)) && !isTimeExempt(name, out)) {
      counts["json-key"] = (counts["json-key"] || 0) + 1;
      out = "<redacted>";
    } else if (isOtpName(name, parent) && /^\d{4,8}$/.test(out) && (isString || !isCountName(name))) {
      // Zeroed like the text-mode otp rule does; a number becomes a string, so JSON stays valid.
      counts.otp = (counts.otp || 0) + 1;
      out = zero(out);
    } else if (isPhoneName(name) && digitCount(out) >= 8 && digitCount(out) <= 15 && zero(out) !== out) {
      counts.phone = (counts.phone || 0) + 1;
      out = zero(out);
    }
    return out;
  };
  const json = (src) =>
    mapJson(src, (tok, name, isKey, parent) => {
      const isString = tok[0] === '"';
      const v = isString ? JSON.parse(tok) : tok;
      const out = isKey ? text(v) : value(v, name, isString, parent);
      if (out === v) return tok;
      // Keep the producer's escaping: Go writes & as \u0026, PHP writes / as \/.
      let enc = JSON.stringify(out);
      if (tok.includes("\\u0026")) enc = enc.replace(/&/g, "\\u0026");
      if (tok.includes("\\/")) enc = enc.replace(/\//g, "\\/");
      return enc;
    });

  if (isJson(input)) return { text: json(input), counts, ignoredPorts };
  // Not JSON: a quoted string inside it that holds JSON is still scrubbed as JSON.
  const nested = input.replace(STRING, (tok) => {
    const v = isJson(tok) ? JSON.parse(tok) : "";
    return /^\s*[[{]/.test(v) && isJson(v) ? JSON.stringify(json(v)) : tok;
  });
  return { text: text(nested), counts, ignoredPorts };
}

// { name, reason } per ignored value, grouped by reason, plus how many values
// --secrets-from-bru loaded — names and counts only, never a value.
export function summary(counts, ignored = [], fromBru = 0) {
  const parts = Object.entries(counts).map(([rule, n]) => `${rule} ${n}`);
  const groups = new Map();
  for (const { name, reason } of ignored) groups.set(reason, [...(groups.get(reason) || []), name]);
  const skipped = [...groups].map(([reason, names]) => `; ignored ${names.join(", ")} (${reason})`).join("");
  const bru = fromBru ? `; loaded ${fromBru} value(s) from .bru files` : "";
  return `scrub-capture: ${parts.join(", ") || "nothing replaced"}${skipped}${bru}`;
}

// { name, value } for every secret-literal/jwt literal lint would flag across a
// collection's .bru files — what --secrets-from-bru loads instead of a .env file.
function secretsFromBru(root) {
  const out = [];
  for (const { rel } of listBruFiles(root)) out.push(...literalSecrets(readFileSync(join(root, rel), "utf8")));
  return out;
}

function main(argv) {
  // Every --secrets needs its file and every --secrets-from-bru its collection root: a
  // bare one is a usage error, not something to skip.
  const files = argv.flatMap((a, i) => (a === "--secrets" ? [argv[i + 1]] : []));
  const bruRoots = argv.flatMap((a, i) => (a === "--secrets-from-bru" ? [argv[i + 1]] : []));
  const usage = "Usage: node scrub-capture.js --secrets <file> [--secrets <file>...] [--secrets-from-bru <collection-root>...] < captured > scrubbed";
  if ((!files.length && !bruRoots.length) || files.some((f) => !f || f === "--secrets") || bruRoots.some((r) => !r || r === "--secrets-from-bru")) {
    console.error(usage);
    return 2;
  }
  const secrets = [];
  for (const f of files) {
    try {
      secrets.push(...parseSecretsFile(readFileSync(f, "utf8")));
    } catch {
      // Never echo the argument: it may be a value passed by mistake.
      console.error("scrub-capture: cannot read the file given to --secrets, refusing to scrub");
      return 2;
    }
  }
  let fromBru = 0;
  for (const root of bruRoots) {
    try {
      const found = secretsFromBru(root);
      fromBru += found.length;
      secrets.push(...found);
    } catch {
      console.error("scrub-capture: cannot read the collection given to --secrets-from-bru, refusing to scrub");
      return 2;
    }
  }
  let result;
  try {
    result = scrub(readFileSync(0, "utf8"), secrets);
  } catch (e) {
    // Only the refusal's own message is printed: any other error's message (a V8 regex
    // error, say) can quote a value.
    console.error(`scrub-capture: ${e.code === "REFUSED" ? e.message : "scrubbing failed, refusing to write output"}`);
    return 2;
  }
  process.stdout.write(result.text);
  const ignored = [
    ...secrets.filter((s) => s.value.trim().length < MIN_LENGTH).map((s) => ({ name: s.name, reason: `shorter than ${MIN_LENGTH} characters` })),
    ...result.ignoredPorts.map((name) => ({ name, reason: "looks like a port, index or count, not a secret" })),
  ];
  console.error(summary(result.counts, ignored, fromBru));
  return 0;
}

// realpath: Node resolves import.meta.url through symlinks but not argv[1], and
// skills are usually installed as symlinked directories.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) process.exitCode = main(process.argv.slice(2));
