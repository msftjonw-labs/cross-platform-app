import { z } from "zod";

export const platform = z.enum(["linux", "windows"]);
export type Platform = z.infer<typeof platform>;
export const target = z.enum(["linux", "windows", "both"]);
export type Target = z.infer<typeof target>;
export const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const port = z.number().int().min(1024).max(65535);
const image = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/);
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const runtimeProfile = z.strictObject({
  image,
  containerPort: z.number().int().min(1).max(65535).default(8080),
  healthPath: z.string().regex(/^\/[a-zA-Z0-9/_-]*$/).default("/healthz"),
  environment: z.record(variable, variable).default({})
});
const customImage = z.strictObject({
  image: image.refine((value) => !value.includes("://"), "Use a registry image reference, not a URL."),
  pull: z.boolean().default(false),
  containerPort: z.number().int().min(1).max(65535).optional(),
  environment: z.record(variable, z.string().max(4096).refine((value) => !value.includes("\0")))
    .refine((value) => Object.keys(value).length <= 32, "At most 32 environment variables are allowed.").default({})
});
const customImages = z.strictObject({
  linux: customImage.optional(),
  windows: customImage.optional()
});
export const configuration = z.strictObject({
  namespace: identifier.default("cross-platform-api"),
  wslcSession: identifier.optional(),
  commandTimeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
  healthTimeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  profiles: z.record(identifier, z.strictObject({
    description: z.string().max(500).default(""),
    linux: runtimeProfile.extend({ hostPort: port.default(18080) }).optional(),
    windows: runtimeProfile.optional()
  }).refine((value) => value.linux || value.windows, "A profile must support at least one platform."))
}).refine((value) => Object.keys(value.profiles).length > 0, "At least one profile is required.");
export type Configuration = z.infer<typeof configuration>;
export type RuntimeProfile = z.infer<typeof runtimeProfile>;

export const createDeployment = z.strictObject({
  id: identifier,
  profile: identifier.optional(),
  custom: customImages.optional(),
  target,
  linuxHostPort: port.optional()
}).superRefine((value, context) => {
  if ((value.profile === undefined) === (value.custom === undefined)) {
    context.addIssue({ code: "custom", message: "Specify either a profile or custom images, not both." });
  }
  if (value.custom) {
    for (const os of ["linux", "windows"] as const) {
      if ((value.target === "both" || value.target === os) !== (value.custom[os] !== undefined)) {
        context.addIssue({ code: "custom", message: `Provide a ${os} image only when that platform is selected.` });
      }
    }
    if (value.custom.linux && ((value.linuxHostPort === undefined) !== (value.custom.linux.containerPort === undefined))) {
      context.addIssue({ code: "custom", message: "Linux port publishing requires both a host port and a container port." });
    }
  }
});
export const updateDeployment = z.strictObject({
  target,
  profile: identifier.optional(),
  linuxHostPort: port.optional()
}).refine((value) => value.profile !== undefined || value.linuxHostPort !== undefined,
  "Specify a profile or linuxHostPort.");
export const targetRequest = z.strictObject({ target });
export type CreateDeployment = z.infer<typeof createDeployment>;
export type UpdateDeployment = z.infer<typeof updateDeployment>;
export type Action = "create" | "update" | "delete" | "start" | "stop" | "restart";

export const instance = z.strictObject({
  profile: identifier.optional(),
  custom: customImage.extend({ resolvedImage: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() }).optional(),
  hostPort: port.optional()
}).refine((value) => (value.profile === undefined) !== (value.custom === undefined),
  "An instance requires either a profile or custom image.");
export type Instance = z.infer<typeof instance>;
export const deployment = z.strictObject({
  id: identifier,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  instances: z.strictObject({ linux: instance.optional(), windows: instance.optional() })
});
export type Deployment = z.infer<typeof deployment>;
const operationResult = z.strictObject({
  platform,
  status: z.enum(["pending", "succeeded", "failed", "interrupted"]),
  url: z.string().url().optional(),
  error: z.strictObject({ code: z.string(), message: z.string() }).optional()
});
export const operation = z.strictObject({
  id: z.uuid(),
  deploymentId: identifier,
  action: z.enum(["create", "update", "delete", "start", "stop", "restart"]),
  target,
  status: z.enum(["queued", "running", "succeeded", "partial", "failed", "interrupted"]),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  results: z.array(operationResult)
});
export type Operation = z.infer<typeof operation>;
export const state = z.strictObject({
  version: z.literal(1),
  managerId: z.uuid(),
  deployments: z.array(deployment),
  operations: z.array(operation)
});
export type State = z.infer<typeof state>;

export class ManagementError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function platforms(value: Target): Platform[] {
  return value === "both" ? ["linux", "windows"] : [value];
}

export function publicError(error: unknown): { code: string; message: string } {
  return error instanceof ManagementError
    ? { code: error.code, message: error.message }
    : { code: "internal_error", message: "An unexpected management error occurred. Check the service log." };
}
