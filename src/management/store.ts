import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { state } from "./models.ts";
import type { State } from "./models.ts";

export class ManagementStore {
  private value: State = { version: 1, managerId: randomUUID(), deployments: [], operations: [], catalog: {}, builds: [] };
  private queue: Promise<void> = Promise.resolve();
  private release: (() => Promise<void>) | undefined;
  private closed = false;
  private readonly path: string;
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
    this.path = join(directory, "management.json");
  }

  async initialize(): Promise<void> {
    if (this.release || this.closed) throw new Error("Management store cannot be initialized twice.");
    await mkdir(this.directory, { recursive: true });
    this.release = await lockfile.lock(this.path, { realpath: false });
    try {
      try {
        this.value = state.parse(JSON.parse(await readFile(this.path, "utf8")));
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      await this.change((next) => {
        for (const build of next.builds) {
          if (!["queued", "running"].includes(build.status)) continue;
          build.status = "interrupted";
          build.finishedAt = new Date().toISOString();
          for (const result of build.results) {
            if (result.status !== "pending") continue;
            result.status = "interrupted";
            result.stage = "failed";
            result.error = { code: "service_restarted", message: "Build interrupted. Inspect Container images before retrying with a new image name." };
          }
          console.warn(`Project build ${build.id} was interrupted.`);
        }
        for (const operation of next.operations) {
          if (operation.status !== "queued" && operation.status !== "running") continue;
          operation.status = "interrupted";
          operation.finishedAt = new Date().toISOString();
          for (const result of operation.results) {
            if (result.status !== "pending") continue;
            result.status = "interrupted";
            result.error = { code: "service_restarted", message: "Service stopped before completion. Inspect the deployment before retrying." };
          }
          console.warn(`Management operation ${operation.id} was interrupted.`);
        }
      });
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async read(): Promise<State> {
    if (!this.release || this.closed) throw new Error("Management store is not open.");
    await this.queue;
    return structuredClone(this.value);
  }

  change<T>(update: (next: State) => T | Promise<T>): Promise<T> {
    if (!this.release || this.closed) return Promise.reject(new Error("Management store is not open."));
    const operation = this.queue.then(async () => {
      const next = structuredClone(this.value);
      const result = await update(next);
      state.parse(next);
      await writeFile(`${this.path}.tmp`, JSON.stringify(next, null, 2), { encoding: "utf8", flush: true });
      await rename(`${this.path}.tmp`, this.path);
      this.value = next;
      return structuredClone(result);
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
    await this.release?.();
    this.release = undefined;
  }
}
