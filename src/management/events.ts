import type { Platform } from "./models.ts";

export interface ManagementEvent {
  timestamp: string;
  level: "info" | "error";
  message: string;
  deploymentId?: string;
  platform?: Platform;
}

export class ManagementEvents {
  private readonly entries: ManagementEvent[] = [];

  record(level: ManagementEvent["level"], message: string, deploymentId?: string, platform?: Platform): void {
    this.entries.push({ timestamp: new Date().toISOString(), level, message, deploymentId, platform });
    if (this.entries.length > 1000) this.entries.shift();
  }

  forDeployment(id: string, platform: Platform, tail: number): ManagementEvent[] {
    return this.entries.filter((entry) => entry.platform === platform &&
      (entry.deploymentId === id || entry.deploymentId === undefined)).slice(-tail).map((entry) => ({ ...entry }));
  }
}
