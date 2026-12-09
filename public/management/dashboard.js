const $ = (id) => document.getElementById(id);
let connected = false;
let session = 0;
let controller = new AbortController();
let timer;
let idleTimer;
let idle = false;
let lastActivity = Date.now();
let refreshTask;
let profiles = [];
let deployments = [];
let operations = [];
let runtimes = [];
let editing;
let submitting = false;
let deploymentSignature = "";
const logViews = new Map();
const selections = new Map();
const pending = (operation) => ["queued", "running"].includes(operation.status);
const selectedPlatforms = (target) => target === "both" ? ["linux", "windows"] : [target];

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function message(text, error = false) {
  $("message").textContent = text;
  $("message").className = error ? "error" : "";
}

function disconnect() {
  session++;
  connected = false;
  controller.abort();
  controller = new AbortController();
  clearTimeout(timer);
  clearTimeout(idleTimer);
  idle = false;
  refreshTask = undefined;
  profiles = [];
  deployments = [];
  operations = [];
  runtimes = [];
  selections.clear();
  deploymentSignature = "";
  logViews.clear();
  editing = undefined;
  $("workspace").hidden = true;
  $("login").hidden = false;
  $("disconnect").hidden = true;
  $("restart-backend").hidden = true;
  $("stop-backend").hidden = true;
  $("connection").textContent = "Disconnected";
  $("editor").close();
  for (const id of ["runtimes", "containers", "deployments", "operations", "profiles"]) $(id).replaceChildren();
  for (const platform of ["linux", "windows"]) {
    $(`${platform}-images`).replaceChildren();
    $(`${platform}-environment`).value = "";
  }
  message("");
}

function pauseIfIdle() {
  if (!connected || idle || Date.now() - lastActivity < 15 * 60 * 1000) return false;
  idle = true;
  clearTimeout(timer);
  clearTimeout(idleTimer);
  $("connection").textContent = "Idle / polling paused";
  message("Dashboard polling is paused after 15 minutes of inactivity. Refresh the page to resume.");
  return true;
}

function activity() {
  if (!connected || idle || pauseIfIdle()) return;
  lastActivity = Date.now();
  clearTimeout(idleTimer);
  idleTimer = setTimeout(pauseIfIdle, 15 * 60 * 1000);
}

async function api(path, method = "GET", data) {
  const response = await fetch(path, {
    method, signal: controller.signal, cache: "no-store", credentials: "same-origin",
    headers: data === undefined ? {} : { "Content-Type": "application/json" },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
  const value = await response.json();
  if (!response.ok) {
    if (response.status === 401) {
      disconnect();
      message("Your session has ended. Launch Container Control again to open a new sign-in link.", true);
    }
    const details = value.errors ? ` ${JSON.stringify(value.errors)}` : "";
    throw new Error(`${value.title ?? "Request failed"}${details}`);
  }
  return value;
}

function badge(status) {
  return node("span", status, `badge ${["succeeded", "running", "failed", "partial", "interrupted"].includes(status) ? status : ""}`);
}

function appLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || url.username || url.password) return node("span", "Unavailable");
    const host = url.hostname;
    if (!(host === "127.0.0.1" || host === "localhost" || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))) {
      return node("span", "Unavailable");
    }
    const link = node("a", "Open app");
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  } catch {
    return node("span", "Unavailable");
  }
}

function options(select, target, keep = false) {
  const previous = select.value;
  select.replaceChildren();
  if (keep) select.append(new Option("Keep existing profiles", ""));
  for (const profile of profiles) {
    if (selectedPlatforms(target).every((platform) => profile.platforms.includes(platform))) {
      select.append(new Option(profile.id, profile.id));
    }
  }
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

function configureCreate() {
  options($("create-profile"), $("create-target").value);
  $("create-port").disabled = $("create-target").value === "windows";
}

function render() {
  $("runtimes").replaceChildren(...runtimes.map((runtime) => {
    const card = node("article", undefined, `panel ${runtime.available ? "" : "unavailable"}`);
    const title = node("div", undefined, "heading");
    title.append(node("h2", runtime.platform === "linux" ? "Linux / WSLc" : "Windows / nerdctl"), badge(runtime.available ? "available" : "unavailable"));
    card.append(title, node("p", runtime.available
      ? `${runtime.containers.length} containers / ${runtime.containers.filter((container) => container.running).length} running`
      : runtime.error?.message ?? "Runtime unavailable.", "muted"));
    return card;
  }));
  const target = $("filter").value;
  const selectedState = $("state-filter").value;
  const states = new Set(runtimes.flatMap((runtime) => runtime.containers.map((container) => container.state)));
  if (selectedState) states.add(selectedState);
  $("state-filter").replaceChildren(new Option("All states", ""),
    ...[...states].sort().map((state) => new Option(state, state)));
  $("state-filter").value = selectedState;
  const visible = runtimes.filter((runtime) => target === "both" || runtime.platform === target);
  const rows = visible.flatMap((runtime) => runtime.containers
    .filter((container) => !selectedState || container.state === selectedState).map((container) => {
    const row = node("tr");
    const name = node("td");
    name.append(node("strong", container.name), node("small", container.id.slice(0, 12)));
    const state = node("td");
    state.append(badge(container.state), node("small", `Health: ${container.health ?? "not configured"}`));
    const link = node("td");
    link.append(container.url ? appLink(container.url) : node("span", "-"));
    row.append(name, node("td", container.platform), node("td", container.image), state,
      node("td", container.managed ? `Managed: ${container.deploymentId ?? "-"}` : "Unmanaged / read-only"), link);
    return row;
  }));
  if (!rows.length) {
    const row = node("tr");
    const cell = node("td", visible.some((runtime) => !runtime.available)
      ? "Inventory unavailable for one or more platforms. See runtime status above."
      : "No containers found for this filter.", "empty");
    cell.colSpan = 6;
    row.append(cell);
    rows.push(row);
  }
  $("containers").replaceChildren(...rows);
  $("deployment-count").textContent = String(deployments.length);
  for (const key of logViews.keys()) {
    if (!deployments.some((deployment) => Object.keys(deployment.instances).some((platform) => `${deployment.id}/${platform}` === key))) logViews.delete(key);
  }
  const signature = JSON.stringify([deployments, operations.map((operation) => [operation.deploymentId, operation.status]), submitting]);
  if (signature !== deploymentSignature) {
    $("deployments").replaceChildren(...(deployments.length ? deployments.map(deploymentCard) : [node("p", "No managed deployments yet. Create one using a profile or custom images.", "empty")]));
    deploymentSignature = signature;
  }
  $("operations").replaceChildren(...(operations.length ? [...operations].reverse().map((operation) => {
    const card = node("article", undefined, "operation");
    const title = node("div", undefined, "heading");
    title.append(node("h3", `${operation.action} / ${operation.deploymentId} / ${operation.target}`), badge(operation.status));
    card.append(title, node("small", `${operation.id} / ${new Date(operation.createdAt).toLocaleString()}`));
    for (const result of operation.results) {
      const line = node("p");
      line.append(node("strong", `${result.platform}: `), badge(result.status));
      if (result.error) line.append(node("span", ` ${result.error.code}: ${result.error.message}`));
      if (result.url) line.append(" ", appLink(result.url));
      card.append(line);
    }
    return card;
  }) : [node("p", "No operations recorded.", "empty")]));
}

function deploymentCard(deployment) {
  const card = node("article", undefined, "deployment");
  const busy = submitting || operations.some((operation) => operation.deploymentId === deployment.id && pending(operation));
  const heading = node("div", undefined, "heading");
  heading.append(node("h3", deployment.id), badge(busy ? "operation pending" : "ready for action"));
  card.append(heading);
  for (const [platform, instance] of Object.entries(deployment.instances)) {
    card.append(node("p", `${platform}: ${instance.custom?.image ?? instance.profile}${instance.custom?.resolvedImage ? ` / pinned ${instance.custom.resolvedImage.slice(0, 19)}` : ""}${instance.hostPort ? ` / localhost:${instance.hostPort}` : platform === "windows" ? " / private NAT" : ""}`, "muted"));
  }
  const toolbar = node("div", undefined, "toolbar");
  const label = node("label", "Action target", "inline");
  const target = node("select");
  target.setAttribute("aria-label", `Action target for ${deployment.id}`);
  const deployed = Object.keys(deployment.instances);
  if (deployed.length === 2) target.append(new Option("Both platforms", "both"));
  for (const platform of deployed) target.append(new Option(platform, platform));
  if ([...target.options].some((option) => option.value === selections.get(deployment.id))) target.value = selections.get(deployment.id);
  target.addEventListener("change", () => selections.set(deployment.id, target.value));
  label.append(target);
  toolbar.append(label);
  for (const action of ["start", "stop", "restart", "edit", "delete"]) {
    const button = node("button", action === "edit" ? "Edit / add platform" : action[0].toUpperCase() + action.slice(1), action === "delete" ? "danger" : "secondary");
    button.disabled = busy;
    button.addEventListener("click", () => {
      if (action === "edit") openEditor(deployment, target.value);
      else void lifecycle(deployment.id, action, target.value);
    });
    toolbar.append(button);
  }
  card.append(toolbar);
  const logs = node("div", undefined, "toolbar");
  for (const platform of deployed) {
    const button = node("button", `${platform} logs`, "secondary");
    button.addEventListener("click", () => void showLogs(deployment.id, platform, card));
    logs.append(button);
  }
  card.append(logs);
  for (const platform of deployed) {
    const view = logViews.get(`${deployment.id}/${platform}`);
    if (view) card.append(view.panel);
  }
  return card;
}

async function refresh() {
  if (!connected) return;
  if (refreshTask) return refreshTask;
  clearTimeout(timer);
  const current = session;
  const task = (async () => {
    const [nextDeployments, nextOperations, inventory] = await Promise.all([
      api("/v1/deployments"), api("/v1/operations"), api("/v1/containers?target=both")
    ]);
    if (current !== session) return;
    deployments = nextDeployments;
    operations = nextOperations;
    runtimes = inventory.runtimes;
    render();
    $("updated").textContent = `Last refreshed ${new Date().toLocaleTimeString()}. Inventory is live; deployment specifications are desired state.`;
  })();
  refreshTask = task;
  try {
    await task;
  } finally {
    if (current === session) {
      refreshTask = undefined;
      if (connected && !idle) timer = setTimeout(() => {
        if (pauseIfIdle()) return;
        void refresh().catch((error) => {
          if (current === session && error.name !== "AbortError") message(`Refresh failed; displayed data may be stale. ${error.message}`, true);
        });
      }, 5000);
    }
  }
}

async function mutate(path, method, data) {
  if (submitting) return;
  submitting = true;
  const current = session;
  try {
    const operation = await api(path, method, data);
    if (current !== session) return;
    message(`Accepted ${operation.action} for ${operation.deploymentId} (${operation.target}). Follow operation history for the final outcome.`);
    // Let any older inventory request finish before fetching the accepted operation.
    try {
      if (refreshTask) await refreshTask;
      await refresh();
    } catch (error) {
      if (current === session && error.name !== "AbortError") {
        message(`Operation ${operation.id} was accepted, but refresh failed: ${error.message}. Refresh before retrying.`, true);
      }
    }
    return operation;
  } finally {
    submitting = false;
    if (current === session && connected) render();
  }
}

async function lifecycle(id, action, target) {
  if (["delete", "restart", "stop"].includes(action) &&
      !confirm(`${action.toUpperCase()} ${id} on ${target}? ${action === "delete" ? "Data volumes will be retained." : "The selected applications will be interrupted."}`)) return;
  try {
    const path = `/v1/deployments/${encodeURIComponent(id)}`;
    await mutate(action === "delete" ? `${path}?target=${target}` : `${path}/${action}`,
      action === "delete" ? "DELETE" : "POST", action === "delete" ? undefined : { target });
  } catch (error) {
    if (error.name !== "AbortError") message(error.message, true);
  }
}

function openEditor(deployment, target) {
  editing = deployment.id;
  $("edit-title").textContent = `Update ${deployment.id}`;
  $("edit-target").value = target;
  $("edit-profile").value = "";
  options($("edit-profile"), target, true);
  $("edit-port").value = "";
  $("edit-port").disabled = target === "windows";
  $("edit-error").textContent = "";
  $("editor").showModal();
}

async function showLogs(id, platform, card) {
  const current = session;
  const key = `${id}/${platform}`;
  let view = logViews.get(key);
  if (!view) {
    const panel = node("section", undefined, "deployment-logs");
    panel.setAttribute("aria-label", `${platform} logs for ${id}`);
    const heading = node("div", undefined, "heading");
    const close = node("button", "Close logs", "secondary");
    const output = node("pre");
    view = { panel, output, request: 0 };
    const ownView = view;
    close.addEventListener("click", () => { ownView.request++; panel.hidden = true; });
    heading.append(node("h4", `${platform} logs`), close);
    panel.append(heading, node("p", "Container output and related management-service events. Last 100 entries; click the OS logs button again to refresh. Management events are kept in memory for this backend process.", "muted"), output);
    logViews.set(key, view);
  }
  card.append(view.panel);
  const request = ++view.request;
  view.panel.hidden = false;
  view.output.textContent = "Loading...";
  try {
    const result = await api(`/v1/deployments/${encodeURIComponent(id)}/logs?platform=${platform}&tail=100`);
    if (current === session && logViews.get(key) === view && request === view.request) {
      const management = (result.management ?? []).map((entry) => `${entry.timestamp} [${entry.level}] ${entry.message}`).join("\n");
      view.output.textContent = `CONTAINER LOGS\n${result.containerError ? `Unable to read container logs (${result.containerError.code}): ${result.containerError.message}` : result.text || "No container log output."}\n\nMANAGEMENT SERVICE LOGS\n${management || "No related management events recorded in this backend process."}`;
    }
  } catch (error) {
    if (current === session && logViews.get(key) === view && request === view.request && error.name !== "AbortError") view.output.textContent = `Unable to load logs: ${error.message}`;
  }
}

async function connect(launchToken) {
  disconnect();
  const current = session;
  const button = $("reconnect");
  button.disabled = true;
  try {
    if (launchToken !== undefined) {
      await api("/v1/session", "POST", { launchToken });
    } else {
      await api("/v1/session");
    }
    const approved = await api("/v1/profiles");
    if (current !== session) return;
    profiles = approved;
    configureCreate();
    $("profiles").replaceChildren(...profiles.map((profile) => {
      const card = node("article", undefined, "profile");
      card.append(node("strong", profile.id), node("p", profile.description, "muted"));
      for (const platform of profile.platforms) card.append(node("small", `${platform}: ${profile[platform].image}`));
      return card;
    }));
    connected = true;
    lastActivity = Date.now();
    idleTimer = setTimeout(pauseIfIdle, 15 * 60 * 1000);
    await refresh();
    if (current !== session) return;
    $("workspace").hidden = false;
    $("login").hidden = true;
    $("disconnect").hidden = false;
    $("restart-backend").hidden = false;
    $("stop-backend").hidden = false;
    $("create-fields").disabled = false;
    $("connection").textContent = "Connected / localhost";
    message("Connected. Runtime access failures appear in the overview.");
  } catch (error) {
    if (current === session && error.name !== "AbortError") {
      disconnect();
      message(`Connection failed: ${error.message}`, true);
    }
  } finally {
    button.disabled = false;
  }
}

$("reconnect").addEventListener("click", () => { void connect(); });
$("restart-backend").addEventListener("click", async () => {
  if (!confirm("Restart the management backend? Running containers will not be stopped.")) return;
  const current = session;
  const button = $("restart-backend");
  button.disabled = true;
  try {
    const previous = await api("/v1/backend");
    await api("/v1/backend/restart", "POST");
    connected = false;
    clearTimeout(timer);
    clearTimeout(idleTimer);
    $("workspace").inert = true;
    $("connection").textContent = "Restarting backend";
    message("Restarting the backend; waiting for it to come back.");
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && current === session) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        const backend = await api("/v1/backend");
        if (backend.instanceId === previous.instanceId) continue;
        connected = true;
        idle = false;
        lastActivity = Date.now();
        idleTimer = setTimeout(pauseIfIdle, 15 * 60 * 1000);
        await refresh();
        message("Backend restarted. Containers were not stopped.");
        $("connection").textContent = "Connected / localhost";
        return;
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
    }
    if (current === session) message("Backend did not restart within two minutes. Check the backend and refresh this page.", true);
  } catch (error) {
    if (current === session && error.name !== "AbortError") message(`Backend restart failed: ${error.message}`, true);
  } finally {
    $("workspace").inert = false;
    button.disabled = false;
  }
});
$("stop-backend").addEventListener("click", async () => {
  if (!confirm("Stop the management backend? Running containers will not be stopped.")) return;
  try {
    await api("/v1/backend/stop", "POST");
    disconnect();
    message("Backend stopped. Launch Container Control to reconnect.");
  } catch (error) {
    if (error.name !== "AbortError") message(`Backend stop failed: ${error.message}`, true);
  }
});
$("disconnect").addEventListener("click", async () => {
  try {
    await api("/v1/session", "DELETE");
    disconnect();
    message("Signed out. Launch Container Control again for a new sign-in link.");
  } catch (error) {
    if (error.name !== "AbortError") message(`Sign-out failed: ${error.message}`, true);
  }
});
$("filter").addEventListener("change", render);
$("state-filter").addEventListener("change", render);
$("create-target").addEventListener("change", configureCreate);
function configureCustom() {
  const platforms = selectedPlatforms($("custom-target").value);
  for (const platform of ["linux", "windows"]) {
    $(`custom-${platform}`).hidden = !platforms.includes(platform);
    $(`custom-${platform}`).disabled = !platforms.includes(platform);
  }
}
$("custom-target").addEventListener("change", configureCustom);
for (const platform of ["linux", "windows"]) {
  $(`load-${platform}-images`).addEventListener("click", async () => {
    const current = session;
    const button = $(`load-${platform}-images`);
    button.disabled = true;
    try {
      const result = await api(`/v1/images?platform=${platform}`);
      if (current !== session) return;
      $(`${platform}-images`).replaceChildren(...result.images.map((image) => new Option(image, image)));
      message(`Loaded ${result.images.length} local ${platform} images. Select a suggestion in the image field or type a registry reference.`);
    } catch (error) {
      if (current === session && error.name !== "AbortError") message(`Could not list ${platform} images: ${error.message}`, true);
    } finally {
      button.disabled = false;
    }
  });
}
$("custom-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = session;
  const button = $("custom-submit");
  button.disabled = true;
  try {
    const target = $("custom-target").value;
    const custom = {};
    for (const platform of selectedPlatforms(target)) {
      const environment = {};
      for (const line of $(`${platform}-environment`).value.split(/\r?\n/).filter((line) => line.trim())) {
        const index = line.indexOf("=");
        const key = line.slice(0, index).trim();
        if (index < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(environment, key)) {
          throw new Error("Environment entries must be unique KEY=value pairs.");
        }
        Object.defineProperty(environment, key, { value: line.slice(index + 1), enumerable: true });
      }
      const port = $(`${platform}-container-port`).value;
      custom[platform] = {
        image: $(`${platform}-image`).value.trim(), pull: $(`${platform}-pull`).value === "pull",
        environment, ...(port ? { containerPort: Number(port) } : {})
      };
    }
    const hostPort = $("custom-host-port").value;
    if (target !== "windows" && Boolean(hostPort) !== Boolean(custom.linux.containerPort)) {
      throw new Error("Specify both the Linux container port and localhost port, or leave both empty.");
    }
    const operation = await mutate("/v1/deployments", "POST", {
      id: $("custom-id").value, target, custom,
      ...(target !== "windows" && hostPort ? { linuxHostPort: Number(hostPort) } : {})
    });
    if (operation && current === session) $("custom-id").value = "";
  } catch (error) {
    if (current === session && error.name !== "AbortError") message(error.message, true);
  } finally {
    button.disabled = false;
  }
});
$("refresh").addEventListener("click", () => {
  void refresh().then(() => message("Inventory refreshed.")).catch((error) => {
    if (error.name !== "AbortError") message(`Refresh failed: ${error.message}`, true);
  });
});
$("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const current = session;
  const button = $("create-form").querySelector("button");
  button.disabled = true;
  try {
    const target = $("create-target").value;
    const port = $("create-port").value;
    const operation = await mutate("/v1/deployments", "POST", {
      id: $("deployment-id").value, profile: $("create-profile").value, target,
      ...(target !== "windows" && port ? { linuxHostPort: Number(port) } : {})
    });
    if (operation && current === session) $("deployment-id").value = "";
  } catch (error) {
    if (error.name !== "AbortError") message(error.message, true);
  } finally {
    button.disabled = false;
  }
});
$("edit-target").addEventListener("change", () => {
  options($("edit-profile"), $("edit-target").value, true);
  $("edit-port").disabled = $("edit-target").value === "windows";
});
$("cancel-edit").addEventListener("click", () => $("editor").close());
$("edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const target = $("edit-target").value;
  const profile = $("edit-profile").value;
  const port = target !== "windows" ? $("edit-port").value : "";
  if (!profile && !port) {
    $("edit-error").textContent = "Choose a profile or enter a Linux host port.";
    return;
  }
  $("save-edit").disabled = true;
  try {
    const operation = await mutate(`/v1/deployments/${encodeURIComponent(editing)}`, "PATCH", {
      target, ...(profile ? { profile } : {}), ...(port ? { linuxHostPort: Number(port) } : {})
    });
    if (operation) $("editor").close();
  } catch (error) {
    if (error.name !== "AbortError") $("edit-error").textContent = error.message;
  } finally {
    $("save-edit").disabled = false;
  }
});
for (const event of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
  document.addEventListener(event, activity, { passive: true });
}

{
  const launchToken = new URLSearchParams(location.hash.slice(1)).get("launch");
  if (launchToken !== null) history.replaceState(null, "", location.pathname + location.search);
  void connect(launchToken ?? undefined);
}
