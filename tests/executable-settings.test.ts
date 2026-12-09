import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { credentials, executableSettings } from "../src/management/executable-settings.ts";

test("executable settings resolve external paths relative to their file, independent of the working directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "executable-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "ContainerControl.settings.json");
  await writeFile(path, JSON.stringify({
    port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml"
  }));
  assert.deepEqual(await executableSettings(path), {
    port: 9091,
    configFile: join(directory, "profiles.json"),
    dataDirectory: join(directory, "state"),
    credentialsFile: join(directory, "credentials.clixml")
  });
  for (const value of [
    { port: 80, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml" },
    { port: 9091, configFile: "", dataDirectory: "state", credentialsFile: "credentials.clixml" },
    { port: 9091, configFile: "profiles.json", dataDirectory: "state" },
    { port: 9091, configFile: "profiles.json", dataDirectory: "state", credentialsFile: "credentials.clixml", apiKey: "not-allowed" }
  ]) {
    await writeFile(path, JSON.stringify(value));
    await assert.rejects(executableSettings(path));
  }
  await writeFile(path, "{");
  await assert.rejects(executableSettings(path), SyntaxError);
});

test("packaged credential import requires unique, strong, expected credential names", () => {
  const key = "test-key-with-at-least-32-characters";
  const valid = [{ name: "Management__ApiKey", value: key }, { name: "TaskApi__Key", value: key }];
  assert.deepEqual(credentials.parse(valid), valid);
  for (const input of [
    [], [valid[0]], [valid[0], valid[0]],
    [{ name: "Management__ApiKey", value: "short" }, valid[1]],
    [valid[0], { name: "NODE_OPTIONS", value: key }],
    [valid[0], { name: "TaskApi__Key", value: key, command: "untrusted" }]
  ]) {
    assert.equal(credentials.safeParse(input).success, false);
  }
});
