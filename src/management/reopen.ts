export async function reopenDashboard(port: number, apiKey: string): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/v1/browser`, {
      method: "POST", headers: { "X-Api-Key": apiKey }, redirect: "error", signal: AbortSignal.timeout(20_000)
    });
  } catch (error) {
    if (error instanceof TypeError && error.cause instanceof Error && "code" in error.cause && error.cause.code === "ECONNREFUSED") return false;
    throw new Error("Cannot contact the existing backend. Check whether it is restarting or the configured port is in use.");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("An existing listener could not reopen the dashboard. Check its version, saved credentials, and configured port, or stop it before launching again.");
  }
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("opened" in result) || result.opened !== true) {
    throw new Error("The existing listener did not confirm opening the dashboard.");
  }
  return true;
}
