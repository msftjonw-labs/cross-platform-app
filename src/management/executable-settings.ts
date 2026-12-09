import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const settings = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  configFile: z.string().trim().min(1),
  dataDirectory: z.string().trim().min(1),
  credentialsFile: z.string().trim().min(1)
});

export async function executableSettings(path: string) {
  const parsed = settings.parse(JSON.parse(await readFile(path, "utf8")));
  const directory = dirname(resolve(path));
  return {
    port: parsed.port,
    configFile: resolve(directory, parsed.configFile),
    dataDirectory: resolve(directory, parsed.dataDirectory),
    credentialsFile: resolve(directory, parsed.credentialsFile)
  };
}

export const credentials = z.array(z.strictObject({
  name: z.enum(["Management__ApiKey", "TaskApi__Key"]),
  value: z.string().refine((value) => value.trim().length >= 32)
})).length(2).refine((values) => new Set(values.map((value) => value.name)).size === 2,
  "Exactly one management key and one task-application key are required.");
