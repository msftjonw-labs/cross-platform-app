import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { buildProject, configuration, ManagementError } from "../src/management/models.ts";
import { BuildKitProjects, inspectLocalProject } from "../src/management/projects.ts";
import type { Command, Runner } from "../src/management/runtime.ts";

async function project(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "project-build-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "package.json"), JSON.stringify({ devDependencies: { typescript: "*" } }));
  await writeFile(join(directory, "Cargo.toml"), '[package]\nname = "sample"\nversion = "1.0.0"\n');
  await writeFile(join(directory, "Dockerfile.linux"), "FROM scratch\n");
  await mkdir(join(directory, "containers"));
  await writeFile(join(directory, "containers", "Dockerfile.windows"), "FROM scratch\n");
  return directory;
}

test("project inspection detects TypeScript and Rust without changing source files and rejects invalid roots", async (t) => {
  const directory = await project(t);
  const result = await inspectLocalProject(directory);
  assert.deepEqual(result.languages, ["TypeScript", "Rust"]);
  assert.equal(result.dockerfiles.linux, "Dockerfile.linux");
  assert.equal(result.dockerfiles.windows, join("containers", "Dockerfile.windows"));
  assert.equal(await readFile(join(directory, "Dockerfile.linux"), "utf8"), "FROM scratch\n");
  await assert.rejects(inspectLocalProject("."), { code: "invalid_project" });
  await assert.rejects(inspectLocalProject(join(directory, "missing")), { code: "project_unavailable" });
  await writeFile(join(directory, "package.json"), "invalid json");
  await assert.rejects(inspectLocalProject(directory), { code: "invalid_project" });
});

test("BuildKit uses explicit OS builders, exports archives, loads the selected stores and validates immutable image IDs", async (t) => {
  const directory = await project(t);
  const commands: Command[] = [];
  const archives: string[] = [];
  const runner: Runner = async (command) => {
    commands.push(command);
    if (command.executable === "docker" && command.args.includes("--output")) {
      archives.push(command.args[command.args.indexOf("--output") + 1]!.slice("type=docker,dest=".length));
    }
    return { stdout: command.args.includes("inspect") && command.executable !== "docker"
      ? JSON.stringify([{ Id: `sha256:${"a".repeat(64)}`, Os: command.executable === "wslc" ? "linux" : "windows", Architecture: "amd64" }]) : "", stderr: "" };
  };
  const builder = new BuildKitProjects(configuration.parse({
    namespace: "test-images", wslcSession: "test-session", profiles: { demo: { linux: { image: "demo:local" } } }
  }), runner);
  const input = buildProject.parse({
    id: "my-app", target: "both", projectDirectory: directory,
    linux: { builder: "linux-remote", dockerfile: "Dockerfile.linux", containerPort: 80 },
    windows: { builder: "windows-remote", dockerfile: join("containers", "Dockerfile.windows") }
  });
  const stages: string[] = [];
  for (const platform of ["linux", "windows"] as const) {
    const result = await builder.build(input, platform, async (stage) => { stages.push(stage); });
    assert.equal(result.resolvedImage, `sha256:${"a".repeat(64)}`);
    assert.equal(result.pull, false);
    assert.deepEqual(result.environment, {});
    assert.ok(commands.some((command) => command.executable === "docker" &&
      command.args.includes(`${platform}/amd64`) && command.args.includes(`${platform}-remote`)));
  }
  assert.deepEqual(stages, ["building", "loading", "validating", "building", "loading", "validating"]);
  assert.ok(commands.some((command) => command.executable === "wslc" &&
    command.args.slice(0, 4).join(" ") === "--session test-session load --input"));
  assert.ok(commands.some((command) => command.executable === "nerdctl" &&
    command.args.slice(0, 4).join(" ") === "--namespace test-images load --input"));
  assert.equal(archives.length, 2);
  for (const archive of archives) await assert.rejects(stat(dirname(archive)), { code: "ENOENT" });
});

test("builds reject Dockerfiles outside the project and report unavailable builders without loading images", async (t) => {
  const directory = await project(t);
  const commands: Command[] = [];
  const builder = new BuildKitProjects(configuration.parse({ profiles: { demo: { linux: { image: "demo" } } } }), async (command) => {
    commands.push(command);
    throw new ManagementError(502, "runtime_command_failed", "Unavailable");
  });
  const input = buildProject.parse({
    id: "my-app", target: "linux", projectDirectory: directory,
    linux: { builder: "missing-builder", dockerfile: join("..", "outside", "Dockerfile") }
  });
  await assert.rejects(builder.build(input, "linux", async () => {}), { code: "invalid_dockerfile" });
  assert.equal(commands.length, 0);
  input.linux!.dockerfile = "Dockerfile.linux";
  await assert.rejects(builder.build(input, "linux", async () => {}), { code: "builder_unavailable" });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.executable, "docker");
  assert.equal(buildProject.safeParse({ ...input, windows: { builder: "wrong", dockerfile: "Dockerfile.windows" } }).success, false);
});
