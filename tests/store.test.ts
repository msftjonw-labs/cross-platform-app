import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { TaskStore } from "../src/store.ts";

async function directory(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "task-store-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("concurrent writes persist and survive reopening without losing status history", async (t) => {
  const path = await directory(t);
  const store = new TaskStore(path);
  t.after(() => store.close());
  await store.initialize();
  const projects = await Promise.all(Array.from({ length: 20 }, (_, i) => store.createProject(`Project ${i}`)));
  assert.equal((await store.getProjects()).length, 20);
  const project = projects[0];
  assert.ok(project);
  const task = await store.createTask({ projectId: project.id, title: "Task" });
  await store.assignTask(task.id, "Alex");
  await store.changeStatus(task.id, "InProgress");
  const expected = await store.getTask(task.id);
  await store.close();
  const reopened = new TaskStore(path);
  t.after(() => reopened.close());
  await reopened.initialize();
  assert.deepEqual(await reopened.getProjects(), projects);
  assert.deepEqual(await reopened.getTask(task.id), expected);
});

test("overdue flags update at the due-time boundary and clear for completed tasks", async (t) => {
  const path = await directory(t);
  let now = new Date("2026-01-01T00:00:00Z");
  const store = new TaskStore(path, () => now);
  t.after(() => store.close());
  await store.initialize();
  const project = await store.createProject("Project");
  const task = await store.createTask({
    projectId: project.id, title: "Task", dueAt: "2026-01-01T01:00:00+00:00"
  });
  const undated = await store.createTask({ projectId: project.id, title: "Undated" });
  assert.equal(task.isOverdue, false);
  assert.equal(await store.flagOverdue(), 0);
  now = new Date("2026-01-01T01:00:00Z");
  assert.equal(await store.flagOverdue(), 1);
  const overdue = await store.getTask(task.id);
  assert.equal(overdue.isOverdue, true);
  assert.equal(overdue.updatedAt, task.updatedAt);
  assert.equal((await store.getTask(undated.id)).isOverdue, false);
  const done = await store.changeStatus(task.id, "Done");
  assert.equal(done.isOverdue, false);
  assert.equal(await store.flagOverdue(), 0);
  assert.equal((await store.changeStatus(task.id, "Todo")).isOverdue, true);
});

test("the store excludes concurrent processes and releases its lease on close", async (t) => {
  const path = await directory(t);
  const first = new TaskStore(path);
  const second = new TaskStore(path);
  t.after(() => first.close());
  t.after(() => second.close());
  await first.initialize();
  await assert.rejects(second.initialize(), { code: "ELOCKED" });
  await first.close();
  await second.initialize();
  assert.deepEqual(await second.getProjects(), []);
});

test("a failed save leaves memory unchanged and does not poison subsequent writes", async (t) => {
  const path = await directory(t);
  const store = new TaskStore(path);
  t.after(() => store.close());
  await store.initialize();
  const temporaryPath = join(path, "tasks.json.tmp");
  await mkdir(temporaryPath);
  await assert.rejects(store.createProject("Not saved"));
  assert.deepEqual(await store.getProjects(), []);
  await rm(temporaryPath, { recursive: true });
  const project = await store.createProject("Saved");
  assert.deepEqual(await store.getProjects(), [project]);
  const persisted: unknown = JSON.parse(await readFile(join(path, "tasks.json"), "utf8"));
  assert.deepEqual(persisted, { projects: [project], tasks: [] });
});

test("existing .NET JSON timestamps load, and corrupt stores fail without retaining a lease", async (t) => {
  const path = await directory(t);
  const project = {
    id: "00000000-0000-0000-0000-000000000001",
    name: "Existing",
    createdAt: "2026-01-01T00:00:00.1234567+00:00"
  };
  const task = {
    id: "00000000-0000-0000-0000-000000000002",
    projectId: project.id,
    title: "Existing task",
    description: null,
    assignee: "Alex",
    status: "InProgress",
    dueAt: "2026-01-02T00:00:00.1234567+00:00",
    isOverdue: false,
    createdAt: project.createdAt,
    updatedAt: project.createdAt,
    statusUpdates: [{ status: "InProgress", changedAt: project.createdAt }]
  };
  await writeFile(join(path, "tasks.json"), JSON.stringify({ projects: [project], tasks: [task] }));
  const store = new TaskStore(path);
  await store.initialize();
  assert.deepEqual(await store.getProjects(), [project]);
  assert.deepEqual(await store.getTasks(), [task]);
  await store.close();
  for (const contents of ["{", "null", '{"projects":[]}', '{"projects":null,"tasks":[]}']) {
    await writeFile(join(path, "tasks.json"), contents);
    await assert.rejects(new TaskStore(path).initialize());
  }
  await writeFile(join(path, "tasks.json"), '{"projects":[],"tasks":[]}');
  const recovered = new TaskStore(path);
  t.after(() => recovered.close());
  await recovered.initialize();
});
