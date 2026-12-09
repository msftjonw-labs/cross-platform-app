import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

test("windowless backend diagnostics go to a bounded rotating file rather than stdout", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "management-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "backend.log"), "x".repeat(1024 * 1024));
  const moduleUrl = new URL("../src/management/diagnostics.ts", import.meta.url).href;
  const script = `import { installDiagnostics } from ${JSON.stringify(moduleUrl)};
installDiagnostics(process.argv[1]); console.info("Backend ready"); console.error("Runtime failed (%s)", "test_error");`;
  const output = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, directory], { windowsHide: true });
  assert.equal(output.stdout, "");
  assert.equal(output.stderr, "");
  const log = await readFile(join(directory, "backend.log"), "utf8");
  assert.match(log, /\[info\] Backend ready/);
  assert.match(log, /\[error\] Runtime failed \(test_error\)/);
  assert.equal((await readFile(join(directory, "backend.log.1"))).length, 1024 * 1024);
});
