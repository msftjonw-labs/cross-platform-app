const element = (id) => document.getElementById(id);
let apiKey = "";
let projects = [];
let selectedProject = "";
const statusNames = { Todo: "To do", InProgress: "In progress", Done: "Done" };
let busy = false;

function message(text, error = false) {
  element("message").textContent = text;
  element("message").classList.toggle("error", error);
}

function disconnect() {
  apiKey = "";
  projects = [];
  selectedProject = "";
  element("api-key").value = "";
  element("workspace").hidden = true;
  element("disconnect").hidden = true;
  element("connect-panel").hidden = false;
  element("task-list").replaceChildren();
  element("project-list").replaceChildren();
  element("task-project").replaceChildren();
  element("project-form").reset();
  element("task-form").reset();
  element("status-filter").value = "";
  element("overdue-filter").value = "";
}

async function request(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401) disconnect();
    const fields = Object.entries(result.errors ?? {}).map(([field, errors]) => `${field}: ${errors.join(", ")}`);
    throw new Error([result.title ?? `Request failed (${response.status}).`, ...fields].join(" "));
  }
  return result;
}

async function perform(action, success = "") {
  if (busy) return;
  busy = true;
  message("");
  const controls = [...document.querySelectorAll("button, input, select, textarea")];
  const disabled = controls.map((control) => control.disabled);
  controls.forEach((control) => { control.disabled = true; });
  element("workspace").setAttribute("aria-busy", "true");
  try {
    await action();
    message(success);
  } catch (error) {
    message(error instanceof Error ? error.message : String(error), true);
  } finally {
    controls.forEach((control, index) => { control.disabled = disabled[index]; });
    element("create-task").disabled = projects.length === 0;
    element("workspace").removeAttribute("aria-busy");
    busy = false;
  }
}

function renderProjects() {
  const list = element("project-list");
  list.replaceChildren();
  for (const project of [{ id: "", name: "All projects" }, ...projects]) {
    const button = document.createElement("button");
    button.textContent = project.name;
    button.setAttribute("aria-current", String(project.id === selectedProject));
    button.addEventListener("click", () => perform(async () => {
      selectedProject = project.id;
      renderProjects();
      await loadTasks();
    }));
    list.append(button);
  }
  const select = element("task-project");
  const previous = select.value;
  select.replaceChildren();
  for (const project of projects) {
    const option = document.createElement("option");
    option.value = project.id;
    option.textContent = project.name;
    select.append(option);
  }
  if (selectedProject || projects.some((project) => project.id === previous)) {
    select.value = selectedProject || previous;
  }
  element("create-task").disabled = projects.length === 0;
}

function dateLabel(value) {
  return new Date(value).toLocaleString();
}

async function loadTasks() {
  const filters = new URLSearchParams();
  if (selectedProject) filters.set("projectId", selectedProject);
  if (element("status-filter").value) filters.set("status", element("status-filter").value);
  if (element("overdue-filter").value) filters.set("overdue", element("overdue-filter").value);
  const tasks = await request(`/tasks?${filters}`);
  element("task-heading").textContent = projects.find((project) => project.id === selectedProject)?.name ?? "All tasks";
  element("task-count").textContent = `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}`;
  const list = element("task-list");
  list.replaceChildren();
  if (tasks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "panel empty";
    empty.textContent = projects.length === 0 ? "Start by creating your first project." : "No tasks match this view. Create a task or change your filters.";
    list.append(empty);
  }
  for (const task of tasks) {
    const card = element("task-template").content.cloneNode(true);
    card.querySelector("h3").textContent = task.title;
    card.querySelector(".project-tag").textContent = projects.find((project) => project.id === task.projectId)?.name ?? "Project";
    card.querySelector(".description").textContent = task.description ?? "";
    card.querySelector(".due").textContent = task.dueAt ? `Due ${dateLabel(task.dueAt)}` : "No due date";
    const badge = card.querySelector(".badge");
    badge.textContent = task.isOverdue ? "Overdue" : statusNames[task.status];
    badge.classList.toggle("overdue", task.isOverdue);
    const status = card.querySelector(".task-status");
    status.value = task.status;
    status.setAttribute("aria-label", `Status for ${task.title}`);
    status.addEventListener("change", () => {
      const next = status.value;
      void perform(async () => {
        try {
          await request(`/tasks/${task.id}/status-updates`, "POST", { status: next });
        } catch (error) {
          status.value = task.status;
          throw error;
        }
        await loadTasks();
      }, "Task status updated.");
    });
    const assignment = card.querySelector(".assignment");
    assignment.value = task.assignee ?? "";
    assignment.setAttribute("aria-label", `Assignee for ${task.title}`);
    card.querySelector(".assignment-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void perform(async () => {
        await request(`/tasks/${task.id}/assignment`, "PUT", { assignee: assignment.value.trim() || null });
        await loadTasks();
      }, "Assignment saved.");
    });
    const history = card.querySelector(".history");
    for (const update of task.statusUpdates) {
      const entry = document.createElement("li");
      entry.textContent = `${statusNames[update.status]} - ${dateLabel(update.changedAt)}`;
      history.append(entry);
    }
    list.append(card);
  }
}

async function refresh() {
  projects = await request("/projects");
  renderProjects();
  await loadTasks();
}

element("connect-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void perform(async () => {
    apiKey = element("api-key").value;
    element("api-key").value = "";
    try {
      await refresh();
    } catch (error) {
      disconnect();
      throw error;
    }
    element("connect-panel").hidden = true;
    element("workspace").hidden = false;
    element("disconnect").hidden = false;
  });
});

element("disconnect").addEventListener("click", () => {
  disconnect();
  message("Disconnected. Your API key has been cleared.");
});
element("refresh").addEventListener("click", () => perform(refresh));
for (const id of ["status-filter", "overdue-filter"]) {
  element(id).addEventListener("change", () => perform(loadTasks));
}
element("project-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void perform(async () => {
    const project = await request("/projects", "POST", { name: element("project-name").value.trim() });
    element("project-form").reset();
    selectedProject = project.id;
    await refresh();
  }, "Project created.");
});
element("task-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void perform(async () => {
    const due = element("task-due").value;
    await request("/tasks", "POST", {
      projectId: element("task-project").value,
      title: element("task-title").value.trim(),
      description: element("task-description").value || null,
      assignee: element("task-assignee").value.trim() || null,
      dueAt: due ? new Date(due).toISOString() : null
    });
    element("task-form").reset();
    await refresh();
  }, "Task created. Active filters may hide it.");
});
