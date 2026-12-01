import { resolve } from "node:path";

export interface AppSettings {
  apiKey: string;
  dataDirectory: string;
  overdueIntervalMs: number;
  port: number;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): AppSettings {
  const apiKey = env.Api__Key;
  if (!apiKey?.trim() || apiKey.length < 32) {
    throw new Error("Set Api__Key to a secret of at least 32 characters.");
  }
  const directory = env.Storage__Directory ?? "data";
  if (!directory.trim()) {
    throw new Error("Storage__Directory cannot be blank.");
  }
  const seconds = Number(env.Overdue__IntervalSeconds ?? "60");
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
    throw new Error("Overdue__IntervalSeconds must be between 1 and 86400.");
  }
  const port = Number(env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be between 1 and 65535.");
  }
  return { apiKey, dataDirectory: resolve(directory), overdueIntervalMs: seconds * 1000, port };
}
