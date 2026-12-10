import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { ManagementError } from "./models.ts";
import type { BuildProject, Configuration, ImportedImage, Platform, ProjectBuild } from "./models.ts";
import { CliRuntime } from "./runtime.ts";
import type { Runner } from "./runtime.ts";

async function exists(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function projectDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(path))) {
    throw new ManagementError(400, "invalid_project", "Enter an absolute local project folder path; network/device paths are not supported.");
  }
  let directory: string;
  try { directory = await realpath(path); }
  catch { throw new ManagementError(400, "project_unavailable", "The project folder is missing or inaccessible to the backend account."); }
  if (!(await stat(directory)).isDirectory() || dirname(directory) === directory ||
      directory.toLowerCase() === homedir().toLowerCase()) {
    throw new ManagementError(400, "invalid_project", "Choose a project folder, not a drive root, home folder, or file.");
  }
  return directory;
}

export async function inspectLocalProject(path: string) {
  const directory = await projectDirectory(path);
  const languages: string[] = [];
  if (await exists(join(directory, "package.json"))) {
    const file = join(directory, "package.json");
    if ((await stat(file)).size > 1024 * 1024) throw new ManagementError(400, "invalid_project", "package.json exceeds the 1 MiB inspection limit.");
    let value: unknown;
    try { value = JSON.parse(await readFile(file, "utf8")); }
    catch { throw new ManagementError(400, "invalid_project", "package.json could not be read as JSON."); }
    const info = z.object({ dependencies: z.record(z.string(), z.unknown()).optional(), devDependencies: z.record(z.string(), z.unknown()).optional() }).safeParse(value);
    if (!info.success) throw new ManagementError(400, "invalid_project", "package.json must contain a valid package object.");
    languages.push(await exists(join(directory, "tsconfig.json")) ||
      info.data.devDependencies?.typescript !== undefined || info.data.dependencies?.typescript !== undefined ? "TypeScript" : "JavaScript / Node.js");
  }
  if (await exists(join(directory, "Cargo.toml"))) languages.push("Rust");
  const dockerfiles: Partial<Record<Platform, string>> = {};
  for (const platform of ["linux", "windows"] as const) {
    for (const name of [`Dockerfile.${platform}`, `containers${sep}Dockerfile.${platform}`, "Dockerfile"]) {
      if (await exists(join(directory, name))) { dockerfiles[platform] = name; break; }
    }
  }
  if (!languages.length) languages.push("Other / Dockerfile-based project");
  return { directory, languages, dockerfiles };
}

export interface ProjectBuilder {
  build(input: BuildProject, platform: Platform,
    progress: (stage: ProjectBuild["results"][number]["stage"]) => Promise<void>): Promise<NonNullable<ImportedImage["linux"]>>;
}

export class BuildKitProjects implements ProjectBuilder {
  private readonly runtime: CliRuntime;
  private readonly run: Runner;

  constructor(config: Configuration, run: Runner) {
    this.run = run;
    this.runtime = new CliRuntime(config, run);
  }

  async build(input: BuildProject, platform: Platform,
    progress: (stage: ProjectBuild["results"][number]["stage"]) => Promise<void>) {
    const settings = input[platform];
    if (!settings) throw new ManagementError(400, "build_settings_missing", `Configure the ${platform} build.`);
    const directory = await projectDirectory(input.projectDirectory);
    const file = resolve(directory, settings.dockerfile);
    const within = (value: string) => {
      const path = relative(directory, value);
      return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    };
    if (isAbsolute(settings.dockerfile) || !within(file) || !await exists(file) || !within(await realpath(file))) {
      throw new ManagementError(400, "invalid_dockerfile", `Provide an existing ${platform} Dockerfile inside the project folder. Ask your IDE agent to prepare one for this app.`);
    }
    await progress("building");
    try { await this.run({ executable: "docker", args: ["buildx", "inspect", settings.builder, "--bootstrap"] }); }
    catch { throw new ManagementError(503, "builder_unavailable", `BuildKit builder '${settings.builder}' is unavailable. Configure and start a ${platform}/amd64 builder outside this app, then retry.`); }
    const temporary = await mkdtemp(join(tmpdir(), "local-container-build-"));
    try {
      const archive = join(temporary, "image.tar");
      const image = `local-container-management/${input.id}-${platform}:local`;
      try {
        await this.run({ executable: "docker", args: [
          "buildx", "build", "--builder", settings.builder, "--platform", `${platform}/amd64`,
          "--file", file, "--tag", image, "--output", `type=docker,dest=${archive}`, "--quiet", directory
        ] });
      } catch {
        throw new ManagementError(502, "build_failed", `${platform} BuildKit build or Docker archive export failed. Check the project's Dockerfile, dependencies and builder platform/export support. Run the same build with Docker CLI for compiler diagnostics.`);
      }
      await progress("loading");
      await this.runtime.load(platform, archive);
      await progress("validating");
      const custom = { image, pull: false, environment: {}, ...(settings.containerPort ? { containerPort: settings.containerPort } : {}) };
      const resolvedImage = await this.runtime.validate(platform, { custom });
      if (!resolvedImage) throw new ManagementError(502, "image_identity_missing", "Imported image did not return an immutable image ID.");
      return { ...custom, resolvedImage };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
