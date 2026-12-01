import { setTimeout } from "node:timers/promises";
import { createApi } from "./server.ts";
import { loadSettings } from "./settings.ts";
import { TaskStore } from "./store.ts";

const settings = loadSettings();
const store = new TaskStore(settings.dataDirectory);
await store.initialize();
const server = createApi(store, settings.apiKey);
const controller = new AbortController();

try {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, "0.0.0.0", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
} catch (error) {
  await store.close();
  throw error;
}
console.info(`Task API listening on port ${settings.port}.`);

async function runOverdueWorker(): Promise<void> {
  while (!controller.signal.aborted) {
    const count = await store.flagOverdue();
    if (count > 0) console.info(`Updated overdue flags for ${count} task(s).`);
    try {
      await setTimeout(settings.overdueIntervalMs, undefined, { signal: controller.signal });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError" && controller.signal.aborted) return;
      throw error;
    }
  }
}

let stopping: Promise<void> | undefined;
function shutdown(): Promise<void> {
  stopping ??= (async () => {
    controller.abort();
    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeIdleConnections();
      });
    } finally {
      await worker;
      await store.close();
    }
  })();
  return stopping;
}

function fail(error: unknown): void {
  console.error("Task API failed:", error);
  process.exitCode = 1;
  void shutdown().catch((shutdownError: unknown) => {
    console.error("Shutdown failed:", shutdownError);
    process.exitCode = 1;
  });
}

const worker = runOverdueWorker().catch((error: unknown) => {
  console.error("Overdue processing failed:", error);
  fail(error);
});

server.on("error", fail);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().catch((error: unknown) => {
      console.error("Shutdown failed:", error);
      process.exitCode = 1;
    });
  });
}
