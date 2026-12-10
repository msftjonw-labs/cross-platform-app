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
    this.hidden = tagName === "dialog";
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

interface InventoryContainer {
  id: string;
  name: string;
  image: string;
  platform: string;
  state: string;
  running: boolean;
  managed: boolean;
  deploymentId?: string;
  health: string | null;
  url?: string;
}

interface InventoryRuntime {
  platform: string;
  available: boolean;
  containers: InventoryContainer[];
  error?: { message: string };
}

interface ListedImage {
  id: string;
  description: string;
  platforms: string[];
  kind?: string;
  linux?: { image: string; containerPort?: number };
  windows?: { image: string; containerPort?: number };
}

async function fixture(options: { launchToken?: string; authenticated?: boolean; inventory?: InventoryRuntime[]; images?: ListedImage[] } = {}) {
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
  for (const id of ["filter", "create-target", "edit-target", "build-target"]) get(id).append(new Element("option", "", "both"));
  const requests: { path: string; method: string; data?: Record<string, unknown>; headers: Record<string, string>; credentials?: string }[] = [];
  let authenticated = options.authenticated ?? true;
  let forbidden = false;
  let currentDeployment: { id: string; instances: Record<string, { profile: string; hostPort?: number }> } | undefined;
  let currentOperation: Record<string, unknown> | undefined;
  let currentBuild: { id: string; imageId: string; target: string; status: string; createdAt: string; results: { platform: string; status: string; stage: string }[] } | undefined;
  const importedImages: ListedImage[] = [];
  let backendVersion = 0;
  let confirmed = true;
  let inspectionFailure = false;
  const timers = new Map<number, { callback: () => void; deadline: number }>();
  const events = new Map<string, () => void>();
  let now = 0;
  let nextTimer = 0;
  const pendingLogs = new Map<string, (value: Response) => void>();
  let inventory = options.inventory;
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
    if (path === "/v1/profiles") return Response.json([...(options.images ?? [{
      id: "demo", description: "<script>unsafe</script>", platforms: ["linux", "windows"],
      linux: { image: "demo-linux" }, windows: { image: "demo-windows" }
    }, { id: "linux", description: "Linux only", platforms: ["linux"], linux: { image: "linux-only" } }]), ...importedImages]);
    if (path === "/v1/projects/inspect" && inspectionFailure) return Response.json({ title: "Project unavailable" }, { status: 400 });
    if (path === "/v1/projects/inspect") return Response.json({
      directory: data.projectDirectory, languages: ["TypeScript"], dockerfiles: { linux: "Dockerfile.linux", windows: "Dockerfile.windows" }
    });
    if (path === "/v1/builds") {
      if (init.method === "POST") currentBuild = {
        id: "build-1", imageId: data.id, target: data.target, status: "queued", createdAt: new Date().toISOString(),
        results: (data.target === "both" ? ["linux", "windows"] : [data.target]).map((platform: string) => ({ platform, status: "pending", stage: "queued" }))
      };
      return Response.json(init.method === "POST" ? currentBuild : currentBuild ? [currentBuild] : []);
    }
    if (path === "/v1/operations" && init.method === "DELETE") {
      const cleared = (currentOperation ? 1 : 0) + (currentBuild && !["queued", "running"].includes(currentBuild.status) ? 1 : 0);
      currentOperation = undefined;
      if (currentBuild && !["queued", "running"].includes(currentBuild.status)) currentBuild = undefined;
      return Response.json({ cleared, retained: currentBuild ? 1 : 0 });
    }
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
    if (path.startsWith("/v1/containers")) return Response.json({ runtimes: inventory ?? [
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
    failInspection: () => { inspectionFailure = true; },
    completeBuild: () => {
      assert.ok(currentBuild);
      currentBuild.status = "succeeded";
      for (const result of currentBuild.results) { result.status = "succeeded"; result.stage = "ready"; }
      importedImages.push({
        id: currentBuild.imageId, description: "Imported project", kind: "imported",
        platforms: currentBuild.results.map((entry) => entry.platform),
        linux: { image: "local-project:linux", containerPort: 80 }, windows: { image: "local-project:windows" }
      });
    },
    advance: async (milliseconds: number) => {
      now += milliseconds;
      for (const [id, timer] of [...timers]) {
        if (timer.deadline <= now && timers.delete(id)) timer.callback();
      }
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    activity: (name: string) => events.get(name)?.(),
    setInventory: (value: InventoryRuntime[]) => { inventory = value; },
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

test("inventory groups live deployment details with controls and filters their action targets", async () => {
  const container: InventoryContainer = {
    id: "linux-123456789", name: "managed-linux", platform: "linux", image: "demo-linux:local",
    state: "running", running: true, managed: true, deploymentId: "demo", health: "healthy",
    url: "http://127.0.0.1:18080"
  };
  const f = await fixture({ inventory: [
    { platform: "linux", available: true, containers: [
      container,
      { ...container, id: "unmanaged", name: "unmanaged-linux", managed: false },
      { ...container, id: "orphan", name: "orphan-linux", deploymentId: "removed" }
    ] },
    { platform: "windows", available: true, containers: [
      { ...container, id: "windows-123456789", name: "managed-windows", platform: "windows",
        image: "demo-windows:local", state: "exited", running: false, health: null }
    ] }
  ] });
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  assert.ok(f.get("deployments").find((element) => element.textContent === "managed-linux"));
  assert.ok(f.get("deployments").find((element) => element.textContent === "managed-windows"));
  assert.ok(f.get("deployments").find((element) => element.textContent === "Health: healthy"));
  assert.ok(f.get("deployments").find((element) => element.tagName === "a"));
  assert.equal(f.get("containers").find((element) => element.textContent === "managed-linux"), undefined);
  assert.ok(f.get("containers").find((element) => element.textContent === "unmanaged-linux"));
  assert.ok(f.get("containers").find((element) => element.textContent === "orphan-linux"));
  assert.ok(f.get("containers").find((element) => element.textContent.includes("deployment unavailable / read-only")));
  assert.equal(f.get("containers").find((element) => element.tagName === "button"), undefined);

  f.get("filter").value = "linux";
  await f.emit(f.get("filter"), "change");
  let target = f.get("deployments").querySelector("select");
  assert.deepEqual(target.options.map((option) => option.value), ["linux"]);
  assert.equal(f.get("deployments").find((element) => element.textContent === "windows logs"), undefined);
  assert.equal(f.get("deployments").find((element) => element.textContent === "managed-windows"), undefined);
  await f.emit(f.button("Start"), "click");
  assert.deepEqual(f.requests.find((request) => request.path.endsWith("/start"))?.data, { target: "linux" });

  f.get("state-filter").value = "exited";
  await f.emit(f.get("state-filter"), "change");
  assert.equal(f.get("deployments").children.length, 0);
  f.get("filter").value = "both";
  await f.emit(f.get("filter"), "change");
  target = f.get("deployments").querySelector("select");
  assert.deepEqual(target.options.map((option) => option.value), ["windows"]);
  await f.emit(f.button("Restart"), "click");
  assert.deepEqual(f.requests.find((request) => request.path.endsWith("/restart"))?.data, { target: "windows" });
  await f.advance(5000);
  assert.equal(f.get("deployments").find((element) => element.textContent === "managed-linux"), undefined);
  assert.ok(f.get("deployments").find((element) => element.textContent === "managed-windows"));
});

test("inventory retains recovery controls for missing containers and distinguishes unavailable runtimes", async () => {
  const f = await fixture();
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  assert.ok(f.get("deployments").find((element) => element.textContent === "Container not found"));
  assert.ok(f.get("deployments").find((element) => element.textContent === "Inventory unavailable"));
  assert.ok(f.get("state-filter").options.some((option) => option.value === "missing"));
  assert.ok(f.get("state-filter").options.some((option) => option.value === "unavailable"));
  f.get("state-filter").value = "missing";
  await f.emit(f.get("state-filter"), "change");
  assert.deepEqual(f.get("deployments").querySelector("select").options.map((option) => option.value), ["linux"]);
  assert.ok(f.button("Restart"));
  f.get("state-filter").value = "unavailable";
  await f.emit(f.get("state-filter"), "change");
  assert.deepEqual(f.get("deployments").querySelector("select").options.map((option) => option.value), ["windows"]);
  f.get("state-filter").value = "";
  await f.emit(f.get("state-filter"), "change");
  f.setInventory([
    { platform: "linux", available: true, containers: [] },
    { platform: "windows", available: true, containers: [] }
  ]);
  await f.advance(5000);
  assert.equal(f.get("deployments").find((element) => element.textContent === "Inventory unavailable"), undefined);
  assert.ok(f.get("deployments").find((element) => element.textContent === "Container not found"));
  assert.deepEqual(f.get("deployments").querySelector("select").options.map((option) => option.value), ["both", "linux", "windows"]);
});

test("creation uses listed images for each target without a host-port field or override", async () => {
  const f = await fixture();
  const html = await readFile(new URL("../public/management/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /id="(?:create-port|profile-linux)"/);
  for (const target of ["linux", "windows", "both"]) {
    f.get("create-target").value = target;
    await f.emit(f.get("create-target"), "change");
    assert.deepEqual(f.get("create-profile").options.map((option) => option.value), target === "linux" ? ["demo", "linux"] : ["demo"]);
    f.get("deployment-id").value = `demo-${target}`;
    await f.emit(f.get("create-form"), "submit");
    const submitted = f.requests.filter((request) => request.path === "/v1/deployments" && request.method === "POST").at(-1);
    assert.deepEqual(submitted?.data, {
      id: `demo-${target}`, target, profile: "demo"
    });
  }
});

test("creation explains unsupported targets and rejects unlisted image selections without an API request", async () => {
  const f = await fixture({ images: [{ id: "linux", description: "Linux app", platforms: ["linux"], linux: { image: "linux-only" } }] });
  assert.equal(f.get("create-submit").disabled, true);
  assert.equal(f.get("create-availability").hidden, false);
  await f.emit(f.get("create-form"), "submit");
  assert.match(f.get("message").textContent, /Container images/);
  f.get("create-target").value = "linux";
  await f.emit(f.get("create-target"), "change");
  assert.equal(f.get("create-submit").disabled, false);
  assert.equal(f.get("create-availability").hidden, true);
  f.get("create-profile").value = "not-listed";
  await f.emit(f.get("create-form"), "submit");
  assert.match(f.get("message").textContent, /Container images/);
  assert.ok(!f.requests.some((request) => request.path === "/v1/deployments" && request.method === "POST"));
});

test("Container images shows one detail card and uses a dropdown only for multiple entries", async () => {
  const f = await fixture();
  assert.equal(f.get("image-choice").hidden, false);
  assert.deepEqual(f.get("image-selector").options.map((entry) => entry.value), ["demo", "linux"]);
  assert.equal(f.get("profiles").children.length, 1);
  f.get("image-selector").value = "linux";
  await f.emit(f.get("image-selector"), "change");
  assert.ok(f.get("profiles").find((element) => element.textContent === "linux: linux-only"));
  assert.equal(f.get("profiles").find((element) => element.textContent === "linux: demo-linux"), undefined);
  const single = await fixture({ images: [{ id: "single", description: "Only image", platforms: ["linux"], linux: { image: "app:local" } }] });
  assert.equal(single.get("image-choice").hidden, true);
  assert.equal(single.get("profiles").children.length, 1);
});

test("history clearing is confirmed and leaves deployments in place", async () => {
  const f = await fixture();
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  await f.emit(f.get("clear-history"), "click");
  assert.ok(f.requests.some((entry) => entry.path === "/v1/operations" && entry.method === "DELETE"));
  assert.ok(f.get("deployments").find((entry) => entry.textContent === "demo"));
  assert.ok(f.get("operations").find((entry) => entry.textContent === "No operations recorded."));
  assert.match(f.get("message").textContent, /Cleared 1/);
  f.cancelConfirm();
  const count = f.requests.length;
  await f.emit(f.get("clear-history"), "click");
  assert.equal(f.requests.length, count);
});

test("project wizard inspects a folder, submits only selected builders and refreshes imported image choices", async () => {
  const f = await fixture();
  await f.emit(f.get("open-build"), "click");
  f.get("build-directory").value = "C:\\Projects\\sample";
  await f.emit(f.get("inspect-project"), "click");
  assert.match(f.get("project-inspection").textContent, /TypeScript/);
  assert.equal(f.get("linux-dockerfile").value, "Dockerfile.linux");
  f.get("build-name").value = "built-app";
  f.get("build-target").value = "linux";
  await f.emit(f.get("build-target"), "change");
  assert.equal(f.get("build-windows").disabled, true);
  f.get("linux-builder").value = "linux-explicit";
  f.get("windows-builder").value = "must-not-submit";
  f.get("linux-build-port").value = "80";
  await f.emit(f.get("build-form"), "submit");
  assert.deepEqual(f.requests.find((entry) => entry.path === "/v1/builds" && entry.method === "POST")?.data, {
    id: "built-app", projectDirectory: "C:\\Projects\\sample", target: "linux",
    linux: { builder: "linux-explicit", dockerfile: "Dockerfile.linux", containerPort: 80 }
  });
  assert.equal(f.get("project-builder").hidden, true);
  assert.ok(f.get("builds").find((entry) => entry.textContent.includes("queued")));
  f.completeBuild();
  await f.advance(5000);
  assert.ok(f.get("image-selector").options.some((entry) => entry.value === "built-app"));
  f.get("create-target").value = "linux";
  await f.emit(f.get("create-target"), "change");
  assert.ok(f.get("create-profile").options.some((entry) => entry.value === "built-app"));
  f.get("create-profile").value = "built-app";
  await f.emit(f.get("create-profile"), "change");
  assert.match(f.get("create-notes").textContent, /automatically receives an available localhost port/);
  assert.match(f.get("create-notes").textContent, /own startup defaults/);
  f.failInspection();
  await f.emit(f.get("inspect-project"), "click");
  assert.equal(f.get("submit-build").disabled, true);
  assert.match(f.get("build-error").textContent, /Inspection failed/);
  f.get("build-directory").value = "C:\\Projects\\changed";
  await f.emit(f.get("build-directory"), "input");
  assert.equal(f.get("submit-build").disabled, true);
});

test("operation history opens from its top-level button, refreshes, and closes on sign-out", async () => {
  const f = await fixture();
  assert.equal(f.get("show-history").hidden, false);
  assert.equal(f.get("operation-history").hidden, true);
  await f.emit(f.get("show-history"), "click");
  assert.equal(f.get("operation-history").hidden, false);
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  assert.ok(f.get("operations").find((element) => element.textContent.includes("runtime_access_denied")));
  await f.advance(5000);
  assert.equal(f.get("operation-history").hidden, false);
  await f.emit(f.get("close-history"), "click");
  assert.equal(f.get("operation-history").hidden, true);
  await f.emit(f.get("show-history"), "click");
  await f.emit(f.get("disconnect"), "click");
  assert.equal(f.get("operation-history").hidden, true);
  assert.equal(f.get("show-history").hidden, true);
  assert.equal(f.get("operations").children.length, 0);
});

test("dashboard submits targeted create/update/lifecycle/delete requests and displays partial outcomes", async () => {
  const f = await fixture();
  await f.connect();
  f.get("deployment-id").value = "demo";
  await f.emit(f.get("create-form"), "submit");
  const created = f.requests.find((request) => request.path === "/v1/deployments" && request.method === "POST");
  assert.deepEqual(created?.data, { id: "demo", target: "both", profile: "demo" });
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
  assert.match(f.get("edit-error").textContent, /Container images/);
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
  assert.match(f.get("message").textContent, /Session expired|Launch Local Container Management/);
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
