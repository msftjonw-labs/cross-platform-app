import { z } from "zod";

export const workStatus = z.preprocess(
  (value) => typeof value === "string"
    ? ["Todo", "InProgress", "Done"].find((status) => status.toLowerCase() === value.toLowerCase()) ?? value
    : value,
  z.enum(["Todo", "InProgress", "Done"])
);
export type WorkStatus = z.infer<typeof workStatus>;
const timestamp = z.iso.datetime({ offset: true });
export const guid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const name = z.string().trim().min(1).max(200);
const assignee = name.nullable().optional();

export const createProject = z.object({ name });
export const createTask = z.object({
  projectId: guid.transform((value) => value.toLowerCase()),
  title: name,
  description: z.string().max(4000).nullable().optional(),
  assignee,
  dueAt: timestamp.nullable().optional()
});
export const assignTask = z.object({ assignee });
export const changeStatus = z.object({ status: workStatus });
export type CreateTask = z.infer<typeof createTask>;

const project = z.object({
  id: guid,
  name: z.string(),
  createdAt: timestamp
});
const statusUpdate = z.object({ status: workStatus, changedAt: timestamp });
const workItem = z.object({
  id: guid,
  projectId: guid,
  title: z.string(),
  description: z.string().nullable(),
  assignee: z.string().nullable(),
  status: workStatus,
  dueAt: timestamp.nullable(),
  isOverdue: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
  statusUpdates: z.array(statusUpdate)
});
export const storeState = z.object({ projects: z.array(project), tasks: z.array(workItem) });
export type Project = z.infer<typeof project>;
export type WorkItem = z.infer<typeof workItem>;
export type StoreState = z.infer<typeof storeState>;

export class ResourceNotFoundError extends Error {}

export function isOverdue(status: WorkStatus, dueAt: string | null, now: Date): boolean {
  return status !== "Done" && dueAt !== null && Date.parse(dueAt) <= now.getTime();
}
