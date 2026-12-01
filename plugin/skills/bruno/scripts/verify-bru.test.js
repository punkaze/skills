import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Skills are installed as symlinked directories; the CLI must run through one.
test("verify-bru runs through a symlinked directory and checks one case against the installed bru", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "verify-link-"));
  symlinkSync(here, join(tmp, "scripts"), "dir");
  const out = execFileSync(process.execPath, [join(tmp, "scripts", "verify-bru.js"), "--only", "query-url-only"], { encoding: "utf8" });
  assert.match(out, /^# bru \d+\.\d+\.\d+$/m);
  assert.match(out, /^query-url-only\tok\t/m);
});
