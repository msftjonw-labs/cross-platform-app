import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { isOverdue, ResourceNotFoundError, storeState } from "./models.ts";
import type { CreateTask, Project, StoreState, WorkItem, WorkStatus } from "./models.ts";

export class TaskStore {
  private state: StoreState = { projects: [], tasks: [] };
  private readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();
  private release: (() => Promise<void>) | undefined;
  private closed = false;
  private readonly directory: string;
  private readonly clock: () => Date;

  constructor(directory: string, clock: () => Date = () => new Date()) {
    this.directory = directory;
    this.filePath = join(directory, "tasks.json");
    this.clock = clock;
  }

  async initialize(): Promise<void> {
    if (this.release || this.closed) throw new Error("The task store cannot be initialized twice.");
    await mkdir(this.directory, { recursive: true });
    // A heartbeat-backed lease works on both platforms and recovers after a crashed process.
    this.release = await lockfile.lock(this.filePath, { realpath: false });
    try {
      let contents: string;
      try {
        contents = await readFile(this.filePath, "utf8");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
      this.state = storeState.parse(JSON.parse(contents));
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
    await this.release?.();
    this.release = undefined;
  }

  private async read<T>(read: (state: StoreState) => T): Promise<T> {
    if (this.closed || !this.release) throw new Error("The task store is not open.");
    await this.queue;
    return structuredClone(read(this.state));
  }

  private write<T>(change: (state: StoreState) => [StoreState, T]): Promise<T> {
    if (this.closed || !this.release) return Promise.reject(new Error("The task store is not open."));
    const operation = this.queue.then(async () => {
      const [next, result] = change(this.state);
      if (next !== this.state) {
        const temporaryPath = `${this.filePath}.tmp`;
        await writeFile(temporaryPath, JSON.stringify(next, null, 2), { encoding: "utf8", flush: true });
        await rename(temporaryPath, this.filePath);
        this.state = next;
      }
      return structuredClone(result);
    });
    // Keep the queue usable after a failed operation; its caller still receives the rejection.
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  getProjects(): Promise<Project[]> {
    return this.read((state) => state.projects);
  }

  getProject(id: string): Promise<Project> {
    return this.read((state) => this.findProject(state, id));
  }

  getTasks(projectId?: string, status?: WorkStatus, overdue?: boolean): Promise<WorkItem[]> {
    return this.read((state) => state.tasks.filter((task) =>
      (projectId === undefined || task.projectId === projectId) &&
      (status === undefined || task.status === status) &&
      (overdue === undefined || task.isOverdue === overdue)));
  }

  getTask(id: string): Promise<WorkItem> {
    return this.read((state) => this.findTask(state, id));
  }

  createProject(name: string): Promise<Project> {
    return this.write((state) => {
      const project: Project = { id: randomUUID(), name: name.trim(), createdAt: this.clock().toISOString() };
      return [{ ...state, projects: [...state.projects, project] }, project];
    });
  }

  createTask(request: CreateTask): Promise<WorkItem> {
    return this.write((state) => {
      this.findProject(state, request.projectId);
      const now = this.clock();
      const task: WorkItem = {
        id: randomUUID(),
        projectId: request.projectId,
        title: request.title.trim(),
        description: request.description ?? null,
        assignee: request.assignee?.trim() ?? null,
        status: "Todo",
        dueAt: request.dueAt ?? null,
        isOverdue: isOverdue("Todo", request.dueAt ?? null, now),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        statusUpdates: [{ status: "Todo", changedAt: now.toISOString() }]
      };
      return [{ ...state, tasks: [...state.tasks, task] }, task];
    });
  }

  assignTask(id: string, assignee: string | null): Promise<WorkItem> {
    return this.updateTask(id, (task) => ({
      ...task, assignee: assignee?.trim() ?? null, updatedAt: this.clock().toISOString()
    }));
  }

  changeStatus(id: string, status: WorkStatus): Promise<WorkItem> {
    return this.updateTask(id, (task) => {
      if (task.status === status) return task;
      const now = this.clock();
      return {
        ...task, status, updatedAt: now.toISOString(),
        isOverdue: isOverdue(status, task.dueAt, now),
        statusUpdates: [...task.statusUpdates, { status, changedAt: now.toISOString() }]
      };
    });
  }

  flagOverdue(): Promise<number> {
    return this.write((state) => {
      const now = this.clock();
      let changed = 0;
      const tasks = state.tasks.map((task) => {
        const overdue = isOverdue(task.status, task.dueAt, now);
        if (task.isOverdue === overdue) return task;
        changed++;
        return { ...task, isOverdue: overdue };
      });
      return [changed === 0 ? state : { ...state, tasks }, changed];
    });
  }

  private updateTask(id: string, update: (task: WorkItem) => WorkItem): Promise<WorkItem> {
    return this.write((state) => {
      const task = this.findTask(state, id);
      const updated = update(task);
      return [updated === task ? state : {
        ...state, tasks: state.tasks.map((item) => item.id === id ? updated : item)
      }, updated];
    });
  }

  private findProject(state: StoreState, id: string): Project {
    const project = state.projects.find((item) => item.id === id);
    if (!project) throw new ResourceNotFoundError(`Project '${id}' was not found.`);
    return project;
  }

  private findTask(state: StoreState, id: string): WorkItem {
    const task = state.tasks.find((item) => item.id === id);
    if (!task) throw new ResourceNotFoundError(`Task '${id}' was not found.`);
    return task;
  }
}
