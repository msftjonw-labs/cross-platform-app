import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

class Element {
  tagName: string;
  textContent = "";
  className = "";
  hidden = false;
  disabled = false;
  children: Element[] = [];
  attributes: Record<string, string> = {};
  listeners = new Map<string, () => Promise<void> | void>();
  private selected = "";

  constructor(tagName = "div", text = "", value = "") {
    this.tagName = tagName;
    this.textContent = text;
    this.selected = value;
  }
  get value(): string {
    return this.selected || (this.tagName === "select" ? this.children[0]?.value ?? "" : "");
  }
  set value(value: string) { this.selected = value; }
  get options() { return this.children; }
  append(...children: (Element | string)[]) {
    this.children.push(...children.map((child) => typeof child === "string" ? new Element("text", child) : child));
  }
  replaceChildren(...children: Element[]) { this.children = children; this.selected = ""; this.textContent = ""; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(event: string, listener: () => Promise<void> | void) { this.listeners.set(event, listener); }
  querySelector(tag: string): Element {
    const result = this.find((element) => element.tagName === tag);
    if (!result) throw new Error(`Missing ${tag}`);
    return result;
  }
  find(predicate: (element: Element) => boolean): Element | undefined {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const nested = child.find(predicate);
      if (nested) return nested;
    }
    return undefined;
  }
  showModal() { this.hidden = false; }
  close() { this.hidden = true; }
}

async function fixture(options: { launchToken?: string; authenticated?: boolean } = {}) {
  const html = await readFile(new URL("../public/management/index.html", import.meta.url), "utf8");
  const elements = new Map<string, Element>();
  for (const match of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"/g)) {
    elements.set(match[2]!, new Element(match[1]));
  }
  const get = (id: string) => {
    const element = elements.get(id);
    assert.ok(element, `Element ${id} exists`);
    return element;
  };
  get("create-form").append(new Element("button"));
  get("custom-form").append(new Element("button"));
  for (const id of ["filter", "create-target", "edit-target"]) get(id).append(new Element("option", "", "both"));
  get("custom-target").append(new Element("option", "", "linux"));
  for (const platform of ["linux", "windows"]) get(`${platform}-pull`).append(new Element("option", "", "local"));
  const requests: { path: string; method: string; data?: Record<string, unknown>; headers: Record<string, string>; credentials?: string }[] = [];
  let authenticated = options.authenticated ?? true;
  let forbidden = false;
  let currentDeployment: { id: string; instances: Record<string, { profile: string; hostPort?: number }> } | undefined;
  let currentOperation: Record<string, unknown> | undefined;
  let backendVersion = 0;
  let confirmed = true;
  const timers = new Map<number, { callback: () => void; deadline: number }>();
  const events = new Map<string, () => void>();
  let now = 0;
  let nextTimer = 0;
  const pendingLogs = new Map<string, (value: Response) => void>();
  let fragment = options.launchToken ? `#launch=${options.launchToken}` : "";
  const fetch = async (path: string, init: { method: string; headers: Record<string, string>; body?: string; credentials?: string }) => {
    const data = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ path, method: init.method, data, headers: init.headers, credentials: init.credentials });
    if (path === "/v1/session" && init.method === "POST") {
      assert.equal(fragment, "", "Launch token is removed from browser history before exchange.");
      authenticated = data.launchToken === options.launchToken;
      return Response.json({ authenticated }, { status: authenticated ? 200 : 401 });
    }
    if (forbidden || !authenticated) return Response.json({ title: "Session expired" }, { status: 401 });
    if (path === "/v1/session") {
      if (init.method === "DELETE") authenticated = false;
      return Response.json({ authenticated });
    }
    if (path === "/v1/backend") return Response.json({ instanceId: String(backendVersion) });
    if (path === "/v1/backend/restart") {
      backendVersion++;
      return Response.json({ status: "accepted", action: "restart" }, { status: 202 });
    }
    if (path === "/v1/backend/stop") return Response.json({ status: "accepted", action: "stop" }, { status: 202 });
    if (path.startsWith("/v1/images?")) return Response.json({ images: ["nginx:stable", "registry.example.com/app:latest"] });
    if (path === "/v1/profiles") return Response.json([{
      id: "demo", description: "<script>unsafe</script>", platforms: ["linux", "windows"],
      linux: { image: "demo-linux" }, windows: { image: "demo-windows" }
    }, { id: "linux", description: "Linux only", platforms: ["linux"], linux: { image: "linux-only" } }]);
    if (init.method !== "GET") {
      if (init.method === "POST" && path === "/v1/deployments") {
        currentDeployment = { id: data.id, instances: Object.fromEntries(
          (data.target === "both" ? ["linux", "windows"] : [data.target]).map((platform: string) =>
            [platform, { profile: data.profile, ...(platform === "linux" ? { hostPort: data.linuxHostPort ?? 18080 } : {}) }])
        ) };
      }
      if (init.method === "DELETE") currentDeployment = undefined;
      currentOperation = {
        id: "operation-1", deploymentId: "demo", action: init.method === "DELETE" ? "delete" : "create",
        target: data?.target ?? "both", createdAt: new Date().toISOString(), status: "partial",
        results: [{ platform: "linux", status: "succeeded", url: "http://localhost:18080" },
          { platform: "windows", status: "failed", error: { code: "runtime_access_denied", message: "Access denied" } }]
      };
      return Response.json(currentOperation, { status: 202 });
    }
    if (path === "/v1/deployments") return Response.json(currentDeployment ? [currentDeployment] : []);
    if (path === "/v1/operations") return Response.json(currentOperation ? [currentOperation] : []);
    if (path.includes("/logs?")) return new Promise<Response>((resolve) => {
      pendingLogs.set(new URL(path, "http://localhost").searchParams.get("platform")!, resolve);
    });
    if (path.startsWith("/v1/containers")) return Response.json({ runtimes: [
      { platform: "linux", available: true, containers: [{
        id: "123456789012345", name: "<img src=x onerror=alert(1)>", image: "demo-linux",
        platform: "linux", state: "running", running: true, managed: false, health: null,
        url: "javascript:alert(1)"
      }, {
        id: "stopped123456", name: "stopped-container", image: "demo-linux",
        platform: "linux", state: "exited", running: false, managed: false, health: null
      }] },
      { platform: "windows", available: false, containers: [], error: { message: "Windows runtime access denied" } }
    ] });
    throw new Error(`Unexpected ${path}`);
  };
  runInNewContext(await readFile(new URL("../public/management/dashboard.js", import.meta.url), "utf8"), {
    document: {
      getElementById: get, createElement: (tag: string) => new Element(tag),
      addEventListener: (event: string, callback: () => void) => events.set(event, callback)
    },
    Option: class extends Element {
      constructor(text: string, value: string) { super("option", text, value); }
    },
    fetch, URL, URLSearchParams, AbortController,
    Date: class extends Date { static now() { return now; } },
    location: { get hash() { return fragment; }, pathname: "/", search: "" },
    history: { replaceState: () => { fragment = ""; } },
    setTimeout: (callback: () => void, delay: number) => {
      const id = ++nextTimer;
      timers.set(id, { callback, deadline: now + delay });
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    confirm: () => confirmed
  });
  async function emit(element: Element, event: string) {
    const listener = element.listeners.get(event);
    assert.ok(listener, `Listener ${event} exists`);
    await Reflect.apply(listener, undefined, [{ preventDefault() {} }]);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }
  const button = (text: string) => {
    const result = get("deployments").find((element) => element.tagName === "button" && element.textContent === text);
    assert.ok(result, `Button ${text} exists`);
    return result;
  };
  async function connect() {
    await emit(get("reconnect"), "click");
  }
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return {
    get, requests, connect, emit, button, timers,
    advance: async (milliseconds: number) => {
      now += milliseconds;
      for (const [id, timer] of [...timers]) {
        if (timer.deadline <= now && timers.delete(id)) timer.callback();
      }
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    activity: (name: string) => events.get(name)?.(),
    deny: () => { forbidden = true; },
    cancelConfirm: () => { confirmed = false; },
    releaseLogs: (platform = "linux", value: Record<string, unknown> = { text: "sensitive logs", management: [] }) =>
      pendingLogs.get(platform)?.(Response.json(value))
  };
}

test("dashboard restores a cookie session without key entry, renders runtime errors safely, and signs out", async () => {
  const f = await fixture();
  await f.connect();
  assert.equal(f.get("workspace").hidden, false);
  assert.ok(f.requests.every((request) => request.headers["X-Api-Key"] === undefined));
  assert.ok(f.requests.every((request) => request.credentials === "same-origin"));
  assert.ok(f.get("runtimes").find((element) => element.textContent.includes("Windows runtime access denied")));
  assert.ok(f.get("containers").find((element) => element.textContent === "<img src=x onerror=alert(1)>"));
  assert.equal(f.get("containers").find((element) => element.tagName === "a"), undefined);
  assert.equal(f.get("create-profile").options.length, 1);
  f.get("create-target").value = "linux";
  await f.emit(f.get("create-target"), "change");
  assert.equal(f.get("create-profile").options.length, 2);
  await f.emit(f.get("disconnect"), "click");
  assert.equal(f.get("workspace").hidden, true);
  assert.equal(f.get("containers").children.length, 0);
  assert.equal(f.get("profiles").children.length, 0);
});

test("inventory state filter combines with platform and survives polling without extra filter requests", async () => {
  const f = await fixture();
  assert.deepEqual(f.get("state-filter").options.map((option) => option.value), ["", "exited", "running"]);
  const before = f.requests.length;
  f.get("state-filter").value = "exited";
  await f.emit(f.get("state-filter"), "change");
  assert.ok(f.get("containers").find((element) => element.textContent === "stopped-container"));
  assert.equal(f.get("containers").find((element) => element.textContent === "<img src=x onerror=alert(1)>"), undefined);
  f.get("filter").value = "windows";
  await f.emit(f.get("filter"), "change");
  assert.equal(f.get("containers").find((element) => element.textContent === "stopped-container"), undefined);
  f.get("filter").value = "linux";
  await f.emit(f.get("filter"), "change");
  assert.ok(f.get("containers").find((element) => element.textContent === "stopped-container"));
  assert.equal(f.requests.length, before);
  await f.advance(5000);
  assert.equal(f.get("state-filter").value, "exited");
  assert.equal(f.get("filter").value, "linux");
  assert.ok(f.get("containers").find((element) => element.textContent === "stopped-container"));
  f.get("state-filter").value = "";
  await f.emit(f.get("state-filter"), "change");
  assert.ok(f.get("containers").find((element) => element.textContent === "<img src=x onerror=alert(1)>"));
});

test("dashboard lists local images and launches generic per-platform images with registry pulling", async () => {
  const f = await fixture();
  await f.emit(f.get("load-linux-images"), "click");
  assert.deepEqual(f.get("linux-images").options.map((option) => option.value), ["nginx:stable", "registry.example.com/app:latest"]);
  f.get("custom-target").value = "both";
  await f.emit(f.get("custom-target"), "change");
  assert.equal(f.get("custom-windows").disabled, false);
  f.get("custom-id").value = "custom-demo";
  f.get("linux-image").value = "nginx:stable";
  f.get("linux-pull").value = "pull";
  f.get("linux-container-port").value = "80";
  f.get("custom-host-port").value = "18100";
  f.get("linux-environment").value = "MODE=demo\nGREETING=hello=world";
  f.get("windows-image").value = "registry.example.com/app:windows";
  await f.emit(f.get("custom-form"), "submit");
  const submitted = f.requests.find((request) => request.path === "/v1/deployments" && request.method === "POST");
  assert.deepEqual(submitted?.data, {
    id: "custom-demo", target: "both", linuxHostPort: 18100,
    custom: {
      linux: { image: "nginx:stable", pull: true, containerPort: 80, environment: { MODE: "demo", GREETING: "hello=world" } },
      windows: { image: "registry.example.com/app:windows", pull: false, environment: {} }
    }
  });
});

test("custom-image form rejects malformed environment and incomplete Linux port mapping", async () => {
  const f = await fixture();
  f.get("linux-environment").value = "invalid";
  await f.emit(f.get("custom-form"), "submit");
  assert.match(f.get("message").textContent, /KEY=value/);
  f.get("linux-environment").value = "";
  f.get("linux-container-port").value = "80";
  await f.emit(f.get("custom-form"), "submit");
  assert.match(f.get("message").textContent, /both the Linux container port/);
  assert.ok(!f.requests.some((request) => request.path === "/v1/deployments" && request.method === "POST"));
});

test("dashboard submits targeted create/update/lifecycle/delete requests and displays partial outcomes", async () => {
  const f = await fixture();
  await f.connect();
  f.get("deployment-id").value = "demo";
  f.get("create-port").value = "18090";
  await f.emit(f.get("create-form"), "submit");
  const created = f.requests.find((request) => request.path === "/v1/deployments" && request.method === "POST");
  assert.deepEqual(created?.data, { id: "demo", target: "both", profile: "demo", linuxHostPort: 18090 });
  assert.ok(f.get("operations").find((element) => element.textContent.includes("runtime_access_denied")));
  await f.emit(f.button("Edit / add platform"), "click");
  f.get("edit-target").value = "linux";
  await f.emit(f.get("edit-target"), "change");
  f.get("edit-port").value = "18091";
  await f.emit(f.get("edit-form"), "submit");
  const updated = f.requests.find((request) => request.method === "PATCH");
  assert.deepEqual(updated?.data, { target: "linux", linuxHostPort: 18091 });
  const target = f.get("deployments").find((element) => element.tagName === "select");
  assert.ok(target);
  target.value = "windows";
  await f.emit(target, "change");
  await f.emit(f.button("Restart"), "click");
  assert.deepEqual(f.requests.find((request) => request.path.endsWith("/restart"))?.data, { target: "windows" });
  await f.emit(f.button("Delete"), "click");
  assert.ok(f.requests.some((request) => request.method === "DELETE" && request.path === "/v1/deployments/demo?target=windows"));
});

test("dashboard cancels destructive actions, validates empty edits, and ignores log responses after disconnect", async () => {
  const f = await fixture();
  await f.connect();
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  f.cancelConfirm();
  const count = f.requests.length;
  await f.emit(f.button("Delete"), "click");
  assert.equal(f.requests.length, count);
  await f.emit(f.button("Edit / add platform"), "click");
  await f.emit(f.get("edit-form"), "submit");
  assert.match(f.get("edit-error").textContent, /Choose a profile/);
  await f.emit(f.button("linux logs"), "click");
  await f.emit(f.get("disconnect"), "click");
  f.releaseLogs();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.get("deployments").children.length, 0);
});

test("OS logs show container and management output inline, survive polling, and keep panels independent", async () => {
  const f = await fixture();
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  await f.emit(f.button("linux logs"), "click");
  await f.emit(f.button("windows logs"), "click");
  const linux = f.get("deployments").find((element) => element.attributes["aria-label"] === "linux logs for demo")!;
  const windows = f.get("deployments").find((element) => element.attributes["aria-label"] === "windows logs for demo")!;
  assert.ok(linux && windows);
  f.releaseLogs("linux", {
    text: "<script>container output</script>",
    management: [{ timestamp: "2026-01-01T00:00:00Z", level: "info", message: "create succeeded." }]
  });
  f.releaseLogs("windows", {
    text: "", containerError: { code: "container_missing", message: "Container does not exist." },
    management: [{ timestamp: "2026-01-01T00:00:00Z", level: "error", message: "create failed." }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(linux.querySelector("pre").textContent, /CONTAINER LOGS\n<script>container output<\/script>/);
  assert.match(linux.querySelector("pre").textContent, /MANAGEMENT SERVICE LOGS[\s\S]*create succeeded/);
  assert.match(windows.querySelector("pre").textContent, /Unable to read container logs \(container_missing\)/);
  assert.match(windows.querySelector("pre").textContent, /create failed/);
  await f.advance(5000);
  assert.match(linux.querySelector("pre").textContent, /create succeeded/);
  await f.emit(linux.querySelector("button"), "click");
  assert.equal(linux.hidden, true);
  assert.equal(windows.hidden, false);
});

test("dashboard authentication failure disconnects rather than retaining protected data", async () => {
  const f = await fixture();
  await f.connect();
  f.deny();
  await f.emit(f.get("refresh"), "click");
  assert.equal(f.get("workspace").hidden, true);
  assert.equal(f.get("containers").children.length, 0);
  assert.match(f.get("message").textContent, /Session expired|session has ended/);
});

test("dashboard automatically exchanges its launch fragment before loading protected data", async () => {
  const token = "a".repeat(64);
  const f = await fixture({ authenticated: false, launchToken: token });
  assert.equal(f.get("workspace").hidden, false);
  assert.equal(f.requests[0]?.path, "/v1/session");
  assert.equal(f.requests[0]?.method, "POST");
  assert.deepEqual(f.requests[0]?.data, { launchToken: token });
  assert.ok(f.requests.some((request) => request.path === "/v1/profiles"));
});

test("dashboard without a valid session shows launch instructions instead of a key-entry field", async () => {
  const f = await fixture({ authenticated: false });
  assert.equal(f.get("workspace").hidden, true);
  assert.match(f.get("message").textContent, /Session expired|Launch Container Control/);
  assert.ok(!f.requests.some((request) => request.path === "/v1/profiles"));
});

test("dashboard pauses polling after 15 minutes of inactivity but resets the deadline on user input", async () => {
  const f = await fixture();
  await f.advance(14 * 60_000);
  f.activity("keydown");
  await f.advance(14 * 60_000);
  assert.notEqual(f.get("connection").textContent, "Idle / polling paused");
  await f.advance(60_000);
  assert.equal(f.get("connection").textContent, "Idle / polling paused");
  assert.match(f.get("message").textContent, /Refresh the page/);
  const count = f.requests.length;
  f.activity("pointerdown");
  await f.advance(60_000);
  assert.equal(f.requests.length, count);
  assert.equal(f.get("workspace").hidden, false);
  const reloaded = await fixture();
  assert.equal(reloaded.get("connection").textContent, "Connected / localhost");
});

test("dashboard stops the backend only after confirmation and preserves no protected display", async () => {
  const f = await fixture();
  await f.emit(f.get("stop-backend"), "click");
  assert.ok(f.requests.some((request) => request.path === "/v1/backend/stop" && request.method === "POST"));
  assert.equal(f.get("workspace").hidden, true);
  assert.match(f.get("message").textContent, /Backend stopped/);
});

test("dashboard waits for the restarted backend and reconnects without signing out", async () => {
  const f = await fixture();
  const restart = f.emit(f.get("restart-backend"), "click");
  await new Promise((resolve) => setImmediate(resolve));
  await f.advance(1000);
  await restart;
  assert.ok(f.requests.some((request) => request.path === "/v1/backend/restart" && request.method === "POST"));
  assert.equal(f.get("connection").textContent, "Connected / localhost");
  assert.equal(f.get("workspace").hidden, false);
  assert.match(f.get("message").textContent, /Backend restarted/);
});
