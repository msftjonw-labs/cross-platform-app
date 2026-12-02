import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { assignTask, changeStatus, createProject, createTask, guid, ResourceNotFoundError, workStatus } from "./models.ts";
import type { TaskStore } from "./store.ts";

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(response: ServerResponse, status: number, value: unknown, problem = false): void {
  response.writeHead(status, { "Content-Type": problem ? "application/problem+json" : "application/json" });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 30_000_000) {
      request.resume();
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new HttpError(400, "A valid JSON body is required.");
    throw error;
  }
}

export function createApi(store: TaskStore, apiKey: string) {
  const expectedKey = createHash("sha256").update(apiKey).digest();
  return createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (error instanceof z.ZodError) {
        const errors: Record<string, string[]> = {};
        for (const issue of error.issues) {
          const field = issue.path.join(".") || "body";
          (errors[field] ??= []).push(issue.message);
        }
        json(response, 400, { title: "One or more validation errors occurred.", status: 400, errors }, true);
      } else if (error instanceof ResourceNotFoundError) {
        console.warn(error.message);
        json(response, 404, { title: error.message, status: 404 }, true);
      } else if (error instanceof HttpError) {
        json(response, error.status, { title: error.message, status: error.status }, true);
      } else {
        console.error("Request failed:", error);
        json(response, 500, { title: "An unexpected error occurred.", status: 500 }, true);
      }
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = request.method === "HEAD" ? "GET" : request.method;
    const assets: Record<string, { file: string; type: string }> = {
      "/": { file: "index.html", type: "text/html; charset=utf-8" },
      "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
      "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" }
    };
    const asset = Object.hasOwn(assets, path) ? assets[path] : undefined;
    if (method === "GET" && asset) {
      const content = await readFile(new URL(`../public/${asset.file}`, import.meta.url));
      response.writeHead(200, {
        "Content-Type": asset.type,
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store"
      });
      response.end(request.method === "HEAD" ? undefined : content);
      return;
    }
    if (path !== "/healthz") {
      const keys = request.headersDistinct["x-api-key"];
      const key = keys?.length === 1 ? keys[0] : undefined;
      if (!key || !timingSafeEqual(expectedKey, createHash("sha256").update(key).digest())) {
        throw new HttpError(401, "A valid X-Api-Key header is required.");
      }
    }

    if (method === "GET" && path === "/healthz") {
      json(response, 200, { status: "ok" });
    } else if (method === "GET" && path === "/projects") {
      json(response, 200, await store.getProjects());
    } else if (method === "POST" && path === "/projects") {
      const input = createProject.parse(await body(request));
      const project = await store.createProject(input.name);
      response.setHeader("Location", `/projects/${project.id}`);
      json(response, 201, project);
    } else if (method === "GET" && path === "/tasks") {
      const projectId = url.searchParams.get("projectId") ?? undefined;
      const status = url.searchParams.get("status") ?? undefined;
      const overdue = url.searchParams.get("overdue") ?? undefined;
      const filters = z.object({
        projectId: guid.transform((value) => value.toLowerCase()).optional(),
        status: workStatus.optional(),
        overdue: z.enum(["true", "false"]).transform((value) => value === "true").optional()
      }).parse({ projectId, status, overdue });
      json(response, 200, await store.getTasks(filters.projectId, filters.status, filters.overdue));
    } else if (method === "POST" && path === "/tasks") {
      const task = await store.createTask(createTask.parse(await body(request)));
      response.setHeader("Location", `/tasks/${task.id}`);
      json(response, 201, task);
    } else {
      const match = /^\/(projects|tasks)\/([^/]+)(?:\/(assignment|status-updates))?$/.exec(path);
      const id = match?.[2];
      if (!match || !id || !guid.safeParse(id).success) throw new HttpError(404, "Not Found");
      const normalizedId = id.toLowerCase();
      const resource = match[1];
      const action = match[3];
      if (resource === "projects" && action === undefined && method === "GET") {
        json(response, 200, await store.getProject(normalizedId));
      } else if (resource === "tasks" && action === undefined && method === "GET") {
        json(response, 200, await store.getTask(normalizedId));
      } else if (resource === "tasks" && action === "assignment" && method === "PUT") {
        const input = assignTask.parse(await body(request));
        json(response, 200, await store.assignTask(normalizedId, input.assignee ?? null));
      } else if (resource === "tasks" && action === "status-updates" && method === "POST") {
        const input = changeStatus.parse(await body(request));
        json(response, 200, await store.changeStatus(normalizedId, input.status));
      } else if (resource === "tasks" && action === "status-updates" && method === "GET") {
        json(response, 200, (await store.getTask(normalizedId)).statusUpdates);
      } else {
        throw new HttpError(404, "Not Found");
      }
    }
  }
}
