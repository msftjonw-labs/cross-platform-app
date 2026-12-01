import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import { loadSettings } from "../src/settings.ts";

const Api__Key = "test-api-key-with-at-least-32-characters";

test("configuration keeps existing environment names and validates startup settings", () => {
  const settings = loadSettings({ Api__Key, Storage__Directory: "data", Overdue__IntervalSeconds: "1", PORT: "5068" });
  assert.equal(settings.overdueIntervalMs, 1000);
  assert.equal(settings.port, 5068);
  assert.ok(isAbsolute(settings.dataDirectory));
  assert.equal(loadSettings({ Api__Key }).overdueIntervalMs, 60_000);
  assert.equal(loadSettings({ Api__Key }).port, 8080);
  for (const env of [
    {}, { Api__Key: "short" }, { Api__Key, Storage__Directory: " " },
    ...["0", "86401", "1.5", "invalid", ""].map((value) => ({ Api__Key, Overdue__IntervalSeconds: value })),
    ...["0", "65536", "1.5", "invalid", ""].map((value) => ({ Api__Key, PORT: value }))
  ]) {
    assert.throws(() => loadSettings(env));
  }
});
