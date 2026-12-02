import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createApi } from "../src/server.ts";
import { TaskStore } from "../src/store.ts";

const apiKey = "test-api-key-with-at-least-32-characters";
const missingId = "00000000-0000-0000-0000-000000000000";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "task-api-"));
  const store = new TaskStore(directory);
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.initialize();
  const server = createApi(store, apiKey);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const request = (path: string, method = "GET", body?: unknown) => fetch(`${baseUrl}${path}`, {
    method,
    headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { store, request, baseUrl };
}

test("the web UI is public without exposing protected API data", async (t) => {
  const { baseUrl } = await fixture(t);
  for (const [path, type, content] of [
    ["/", "text/html", "Taskboard"],
    ["/app.js", "text/javascript", "X-Api-Key"],
    ["/styles.css", "text/css", ".topbar"]
  ] as const) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("content-type")?.startsWith(type));
    const text = await response.text();
    assert.ok(text.includes(content));
    assert.ok(!text.includes(apiKey));
    assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
  const head = await fetch(`${baseUrl}/`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  for (const path of ["/package.json", "/src/server.ts", "/__proto__", "/public/index.html"]) {
    assert.equal((await fetch(`${baseUrl}${path}`)).status, 401);
  }
  assert.equal((await fetch(`${baseUrl}/`, { method: "POST" })).status, 401);
});

test("health is public; API paths require exactly one valid API key", async (t) => {
  const { baseUrl } = await fixture(t);
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });
  const head = await fetch(`${baseUrl}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  for (const path of ["/projects", "/tasks", "/unknown"]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 401);
    assert.match(response.headers.get("content-type") ?? "", /application\/problem\+json/);
  }
  assert.equal((await fetch(`${baseUrl}/tasks`, { headers: { "X-Api-Key": "wrong" } })).status, 401);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${baseUrl}/tasks`, {
      headers: { "X-Api-Key": [apiKey, apiKey] }
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject);
    request.end();
  });
  assert.equal(status, 401);
});

test("project/task lifecycle, assignment, history, and filters preserve the API contract", async (t) => {
  const { request, store } = await fixture(t);
  const createdProject = await request("/projects", "POST", { name: "  Example  " });
  assert.equal(createdProject.status, 201);
  const [project] = await store.getProjects();
  assert.ok(project);
  assert.equal(project.name, "Example");
  assert.equal(createdProject.headers.get("location"), `/projects/${project.id}`);
  assert.deepEqual(await createdProject.json(), project);
  assert.deepEqual(await (await request("/projects")).json(), [project]);
  assert.deepEqual(await (await request(`/projects/${project.id.toUpperCase()}`)).json(), project);

  const createdTask = await request("/tasks", "POST", {
    projectId: project.id.toUpperCase(), title: "  Ship it  ", description: "Details",
    assignee: "  Alex ", dueAt: "2000-01-01T00:00:00Z"
  });
  assert.equal(createdTask.status, 201);
  const [task] = await store.getTasks();
  assert.ok(task);
  assert.equal(createdTask.headers.get("location"), `/tasks/${task.id}`);
  assert.deepEqual(await createdTask.json(), task);
  assert.equal(task.title, "Ship it");
  assert.equal(task.assignee, "Alex");
  assert.equal(task.status, "Todo");
  assert.equal(task.isOverdue, true);
  assert.deepEqual(await (await request(`/tasks/${task.id}`)).json(), task);
  assert.deepEqual(await (await request(`/tasks?projectId=${project.id}&status=todo&overdue=true`)).json(), [task]);
  assert.deepEqual(await (await request("/tasks?status=Done")).json(), []);
  assert.deepEqual(await (await request("/tasks?overdue=false")).json(), []);
  assert.deepEqual(await (await request(`/tasks?projectId=${missingId}`)).json(), []);

  assert.equal((await request(`/tasks/${task.id}/assignment`, "PUT", { assignee: " Pat " })).status, 200);
  assert.equal((await store.getTask(task.id)).assignee, "Pat");
  assert.equal((await request(`/tasks/${task.id}/assignment`, "PUT", { assignee: null })).status, 200);
  assert.equal((await store.getTask(task.id)).assignee, null);
  for (const status of ["InProgress", "InProgress", "done"]) {
    assert.equal((await request(`/tasks/${task.id}/status-updates`, "POST", { status })).status, 200);
  }
  const completed = await store.getTask(task.id);
  assert.equal(completed.status, "Done");
  assert.equal(completed.isOverdue, false);
  assert.deepEqual(completed.statusUpdates.map((entry) => entry.status), ["Todo", "InProgress", "Done"]);
  assert.deepEqual(await (await request(`/tasks/${task.id}/status-updates`)).json(), completed.statusUpdates);
});

test("invalid inputs and missing resources produce errors without writing data", async (t) => {
  const { request, store, baseUrl } = await fixture(t);
  for (const name of ["", " ", "x".repeat(201), null, 123]) {
    assert.equal((await request("/projects", "POST", { name })).status, 400);
  }
  const project = await store.createProject("Valid");
  const valid = { projectId: project.id, title: "Valid" };
  for (const input of [
    { ...valid, title: " " }, { ...valid, title: "x".repeat(201) },
    { ...valid, projectId: "invalid" }, { title: "Missing project" },
    { ...valid, description: "x".repeat(4001) }, { ...valid, assignee: " " },
    { ...valid, assignee: "x".repeat(201) }, { ...valid, dueAt: "tomorrow" },
    { ...valid, dueAt: "2026-01-01T00:00:00" }
  ]) {
    assert.equal((await request("/tasks", "POST", input)).status, 400);
  }
  for (const query of ["projectId=no", "status=Other", "overdue=maybe"]) {
    assert.equal((await request(`/tasks?${query}`)).status, 400);
  }
  for (const status of [null, 1, "Other", undefined]) {
    assert.equal((await request(`/tasks/${missingId}/status-updates`, "POST", { status })).status, 400);
  }
  assert.equal((await request("/tasks", "POST", { ...valid, projectId: missingId })).status, 404);
  for (const path of [`/tasks/${missingId}`, `/projects/${missingId}`, "/tasks/not-a-uuid", "/missing"]) {
    assert.equal((await request(path)).status, 404);
  }
  assert.equal((await request(`/tasks/${missingId}/assignment`, "PUT", { assignee: " " })).status, 400);
  assert.equal((await request(`/tasks/${missingId}/assignment`, "PUT", { assignee: null })).status, 404);
  assert.equal((await fetch(`${baseUrl}/projects`, {
    method: "POST", headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" }, body: "{"
  })).status, 400);
  assert.equal((await fetch(`${baseUrl}/projects`, {
    method: "POST", headers: { "X-Api-Key": apiKey }, body: "{}"
  })).status, 415);
  assert.equal((await fetch(`${baseUrl}/projects`, {
    method: "POST",
    headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "x".repeat(30_000_000) })
  })).status, 413);
  assert.deepEqual(await store.getTasks(), []);
  assert.equal((await store.getProjects()).length, 1);
});
