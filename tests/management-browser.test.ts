import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { openDashboard } from "../src/management/browser.ts";

test("browser launch failures are reported without exposing the sign-in link", { skip: process.platform !== "win32" }, async () => {
  const original = process.env.SystemRoot;
  const token = "test-launch-token-never-log-this";
  process.env.SystemRoot = join(tmpdir(), "container-control-missing-system-root");
  try {
    await assert.rejects(openDashboard(`http://127.0.0.1:9091/#launch=${token}`), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /could not open the default browser/i);
      assert.ok(!error.message.includes(token));
      return true;
    });
  } finally {
    if (original === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = original;
  }
});
