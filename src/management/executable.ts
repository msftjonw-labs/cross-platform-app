import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { getAssetKeys, isSea } from "node:sea";
import { startManagement } from "./app.ts";
import { dashboardAsset } from "./assets.ts";
import { credentials, executableSettings } from "./executable-settings.ts";
import { openDashboard } from "./browser.ts";
import { installDiagnostics, showStartupError } from "./diagnostics.ts";
import { reopenDashboard } from "./reopen.ts";

const execute = promisify(execFile);

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--self-test") {
    if (!isSea()) throw new Error("Self-test requires the packaged executable.");
    for (const name of ["index.html", "dashboard.js", "dashboard.css"]) {
      if (!getAssetKeys().includes(name) || !(await dashboardAsset(name)).length) {
        throw new Error(`Missing embedded dashboard asset: ${name}`);
      }
    }
    console.info(JSON.stringify({ status: "ok", node: process.version, embeddedDashboard: true }));
    return;
  }
  if (!(args.length === 0 || (args.length === 2 && args[0] === "--settings" && args[1]))) {
    throw new Error("Usage: ContainerControl.exe [--settings <external-settings.json>]");
  }
  const path = resolve(args[1] ?? join(dirname(process.execPath), "ContainerControl.settings.json"));
  const settings = await executableSettings(path);
  installDiagnostics(settings.dataDirectory);
  // DPAPI CLIXML credentials remain external and can only be decrypted by their Windows account.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$values = @(Import-Clixml -LiteralPath $env:ContainerControl__Credentials)",
    "$result = @($values | ForEach-Object {",
    "if ($_ -isnot [pscredential]) { throw 'Expected PSCredential entries.' }",
    "[pscustomobject]@{ name = $_.UserName; value = $_.GetNetworkCredential().Password }",
    "})",
    "ConvertTo-Json -InputObject $result -Compress"
  ].join("\n");
  let output: string;
  try {
    const result = await execute(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024,
        encoding: "utf8", env: { ...process.env, ContainerControl__Credentials: settings.credentialsFile }
      });
    output = result.stdout;
  } catch {
    // Child-process errors may contain credential output; do not print their stdout/stderr.
    throw new Error("Cannot load saved credentials. Check the credentials path, Windows account, and PowerShell execution permissions.");
  }
  let values: ReturnType<typeof credentials.parse>;
  try {
    values = credentials.parse(JSON.parse(output.replace(/^\uFEFF/, "")));
  } catch {
    throw new Error("Saved credentials must contain one valid Management__ApiKey and one valid TaskApi__Key.");
  }
  for (const entry of values) process.env[entry.name] = entry.value;
  process.env.Management__Port = String(settings.port);
  process.env.Management__Config = settings.configFile;
  process.env.Management__Directory = settings.dataDirectory;
  if (await reopenDashboard(settings.port, process.env.Management__ApiKey!)) return;
  await startManagement(process.env, openDashboard);
}

void main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown startup error.";
  console.error("Local Container Management startup failed:", message);
  try {
    await showStartupError(`${message}\n\nCheck the settings and backend.log in the configured data directory. If an older backend is running, stop it before launching this version.`);
  } catch (notificationError) {
    console.error(notificationError instanceof Error ? notificationError.message : "Error notification failed.");
  }
  process.exitCode = 1;
});
