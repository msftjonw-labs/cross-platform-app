import { randomUUID } from "node:crypto";
import { ManagementError, platforms, publicError } from "./models.ts";
import type { Action, Configuration, CreateDeployment, Deployment, Instance, Operation, Platform, Target, UpdateDeployment } from "./models.ts";
import { containerName } from "./runtime.ts";
import type { ContainerView, Runtime } from "./runtime.ts";
import { ManagementStore } from "./store.ts";
import { ManagementEvents } from "./events.ts";

export class ManagementService {
  private queue: Promise<void> = Promise.resolve();
  private accepting = true;
  readonly config: Configuration;
  private readonly store: ManagementStore;
  private readonly runtime: Runtime;
  private readonly onFatal: (error: unknown) => void;
  private readonly events: ManagementEvents;

  constructor(
    config: Configuration,
    store: ManagementStore,
    runtime: Runtime,
    onFatal: (error: unknown) => void = (error) => console.error("Management persistence failed:", error),
    events = new ManagementEvents()
  ) {
    this.config = config;
    this.store = store;
    this.runtime = runtime;
    this.onFatal = onFatal;
    this.events = events;
  }

  profiles() {
    return Object.entries(this.config.profiles).map(([id, profile]) => ({
      id, description: profile.description,
      platforms: (["linux", "windows"] as const).filter((value) => profile[value] !== undefined),
      linux: profile.linux ? { image: profile.linux.image, containerPort: profile.linux.containerPort, hostPort: profile.linux.hostPort } : undefined,
      windows: profile.windows ? { image: profile.windows.image, containerPort: profile.windows.containerPort, isolation: "hyperv" } : undefined
    }));
  }

  images(platform: Platform): Promise<string[]> {
    return this.runtime.images(platform);
  }

  async deployments(): Promise<Deployment[]> {
    return (await this.store.read()).deployments;
  }

  async deployment(id: string): Promise<Deployment> {
    const deployment = (await this.store.read()).deployments.find((entry) => entry.id === id);
    if (!deployment) throw new ManagementError(404, "deployment_not_found", "Deployment does not exist.");
    return deployment;
  }

  async operations(): Promise<Operation[]> {
    return (await this.store.read()).operations;
  }

  async operation(id: string): Promise<Operation> {
    const operation = (await this.store.read()).operations.find((entry) => entry.id === id);
    if (!operation) throw new ManagementError(404, "operation_not_found", "Operation does not exist.");
    return operation;
  }

  private instance(profileId: string, platform: Platform, previous?: Instance, hostPort?: number): Instance {
    const profile = this.config.profiles[profileId];
    if (!profile || !profile[platform]) {
      throw new ManagementError(400, "unsupported_profile", `Profile '${profileId}' does not support ${platform}.`);
    }
    return {
      profile: profileId,
      ...(platform === "linux" ? { hostPort: hostPort ?? previous?.hostPort ?? profile.linux?.hostPort } : {})
    };
  }

  create(input: CreateDeployment): Promise<Operation> {
    return this.submit(input.id, "create", input.target, input);
  }

  update(id: string, input: UpdateDeployment): Promise<Operation> {
    return this.submit(id, "update", input.target, input);
  }

  action(id: string, action: "delete" | "start" | "stop" | "restart", target: Target): Promise<Operation> {
    return this.submit(id, action, target);
  }

  private async submit(
    id: string, action: Action, target: Target,
    input?: { profile?: string; linuxHostPort?: number; custom?: CreateDeployment["custom"] }
  ): Promise<Operation> {
    if (!this.accepting) throw new ManagementError(503, "service_unavailable", "The management service is stopping or requires recovery.");
    if (target === "windows" && input?.linuxHostPort !== undefined) {
      throw new ManagementError(400, "invalid_port_target", "linuxHostPort requires a Linux target.");
    }
    const selected = platforms(target);
    const operation = await this.store.change((state) => {
      if (state.operations.some((entry) => entry.deploymentId === id && ["queued", "running"].includes(entry.status))) {
        throw new ManagementError(409, "deployment_busy", "Another operation is in progress for this deployment.");
      }
      let deployment = state.deployments.find((entry) => entry.id === id);
      if (action === "create") {
        if (deployment) throw new ManagementError(409, "deployment_exists", "Deployment already exists. Use PATCH to update or add a platform.");
        const now = new Date().toISOString();
        deployment = { id, createdAt: now, updatedAt: now, instances: {} };
        state.deployments.push(deployment);
      }
      if (!deployment) throw new ManagementError(404, "deployment_not_found", "Deployment does not exist.");
      for (const platform of selected) {
        const previous = deployment.instances[platform];
        if (action === "create" || action === "update") {
          const custom = input?.custom?.[platform];
          if (custom) {
            deployment.instances[platform] = {
              custom, ...(platform === "linux" && input?.linuxHostPort !== undefined ? { hostPort: input.linuxHostPort } : {})
            };
            continue;
          }
          if (previous?.custom && !input?.profile) {
            if (input?.linuxHostPort !== undefined) {
              if (!previous.custom.containerPort) throw new ManagementError(400, "missing_container_port", "This custom image has no configured container port.");
              previous.hostPort = input.linuxHostPort;
            }
            continue;
          }
          const profileId = input?.profile ?? previous?.profile;
          if (!profileId) throw new ManagementError(400, "profile_required", `Specify a profile to add ${platform}.`);
          deployment.instances[platform] = this.instance(profileId, platform, previous, input?.linuxHostPort);
        } else if (!previous) {
          throw new ManagementError(400, "platform_not_deployed", `Deployment does not include ${platform}.`);
        }
      }
      // Check desired port reservations before any runtime changes.
      const reservations = new Map<number, string>();
      for (const entry of state.deployments) {
        const port = entry.instances.linux?.hostPort;
        if (port === undefined) continue;
        if (reservations.has(port)) throw new ManagementError(409, "port_reserved", `Linux port ${port} is already reserved by another deployment.`);
        reservations.set(port, entry.id);
      }
      deployment.updatedAt = new Date().toISOString();
      const entry: Operation = {
        id: randomUUID(), deploymentId: id, action, target, status: "queued",
        createdAt: new Date().toISOString(),
        results: selected.map((platform) => ({ platform, status: "pending" }))
      };
      state.operations.push(entry);
      return entry;
    });
    const task = this.queue.then(() => this.execute(operation.id));
    this.queue = task.catch((error: unknown) => {
      this.accepting = false;
      this.onFatal(error);
    });
    return operation;
  }

  private async execute(operationId: string): Promise<void> {
    // A prior persistence failure must stop subsequent queued runtime mutations.
    if (!this.accepting) return;
    await this.store.change((state) => {
      const operation = state.operations.find((entry) => entry.id === operationId);
      if (!operation) throw new Error("Queued operation is missing.");
      operation.status = "running";
    });
    const state = await this.store.read();
    const operation = state.operations.find((entry) => entry.id === operationId);
    const deployment = state.deployments.find((entry) => entry.id === operation?.deploymentId);
    if (!operation || !deployment) throw new Error("Operation deployment is missing.");
    for (const platform of platforms(operation.target)) {
      let failure: ReturnType<typeof publicError> | undefined;
      let url: string | undefined;
      this.events.record("info", `${operation.action} started.`, deployment.id, platform);
      try {
        const instance = deployment.instances[platform];
        if (!instance) throw new Error("Operation instance is missing.");
        if (["create", "update", "restart", "start"].includes(operation.action)) {
          this.events.record("info", instance.custom?.pull && !instance.custom.resolvedImage
            ? "Pulling and validating the selected image." : "Validating the selected image.", deployment.id, platform);
          const resolved = await this.runtime.validate(platform, instance);
          if (instance.custom && resolved) {
            instance.custom.resolvedImage = resolved;
            await this.store.change((next) => {
              const saved = next.deployments.find((entry) => entry.id === deployment.id)?.instances[platform]?.custom;
              if (!saved) throw new Error("Custom image instance is missing.");
              saved.resolvedImage = resolved;
            });
          }
        }
        if (["delete", "update", "restart"].includes(operation.action)) {
          this.events.record("info", "Removing the previous container if present.", deployment.id, platform);
          await this.runtime.remove(platform, state.managerId, deployment.id);
        }
        if (["create", "update", "restart"].includes(operation.action)) {
          this.events.record("info", "Creating the container.", deployment.id, platform);
          await this.runtime.create(platform, state.managerId, deployment.id, instance);
        } else if (operation.action === "start") {
          await this.runtime.start(platform, state.managerId, deployment.id);
        } else if (operation.action === "stop") {
          await this.runtime.stop(platform, state.managerId, deployment.id);
        }
        if (!["delete", "stop"].includes(operation.action)) {
          this.events.record("info", "Checking container readiness.", deployment.id, platform);
          url = await this.runtime.ready(platform, state.managerId, deployment.id, instance);
        }
      } catch (error) {
        failure = publicError(error);
        console.error(`Management ${operation.action} ${deployment.id}/${platform} failed (${failure.code}).`);
      }
      this.events.record(failure ? "error" : "info",
        failure ? `${operation.action} failed (${failure.code}): ${failure.message}` : `${operation.action} succeeded.`,
        deployment.id, platform);
      await this.store.change((next) => {
        const savedOperation = next.operations.find((entry) => entry.id === operationId);
        const result = savedOperation?.results.find((entry) => entry.platform === platform);
        const savedDeployment = next.deployments.find((entry) => entry.id === deployment.id);
        if (!result || !savedDeployment) throw new Error("Operation result is missing.");
        result.status = failure ? "failed" : "succeeded";
        result.error = failure;
        result.url = url;
        if (!failure && operation.action === "delete") delete savedDeployment.instances[platform];
        savedDeployment.updatedAt = new Date().toISOString();
      });
    }
    await this.store.change((next) => {
      const saved = next.operations.find((entry) => entry.id === operationId);
      if (!saved) throw new Error("Operation is missing.");
      const successes = saved.results.filter((entry) => entry.status === "succeeded").length;
      saved.status = successes === saved.results.length ? "succeeded" : successes === 0 ? "failed" : "partial";
      saved.finishedAt = new Date().toISOString();
      next.deployments = next.deployments.filter((entry) => Object.keys(entry.instances).length > 0);
    });
  }

  async inventory(target: Target, deploymentId?: string) {
    const state = await this.store.read();
    const deployment = deploymentId ? await this.deployment(deploymentId) : undefined;
    return Promise.all(platforms(target).map(async (platform) => {
      try {
        let containers: ContainerView[];
        if (deployment) {
          const existing = deployment.instances[platform]
            ? await this.runtime.inspect(platform, containerName(state.managerId, deployment.id, platform), state.managerId)
            : undefined;
          containers = existing ? [existing] : [];
        } else {
          containers = await this.runtime.list(platform, state.managerId);
        }
        const visible: ContainerView[] = [];
        for (const container of containers) {
          const tracked = state.deployments.find((entry) => entry.id === container.deploymentId);
          const instance = tracked?.instances[platform];
          if (container.managed && container.running && tracked && instance &&
              container.name === containerName(state.managerId, tracked.id, platform)) {
            try {
              container.url = await this.runtime.address(platform, state.managerId, tracked.id, instance);
            } catch (error) {
              if (!(error instanceof ManagementError && error.code === "container_not_running")) throw error;
              // A lifecycle operation may stop or remove the container after the inventory snapshot.
              const latest = await this.runtime.inspect(platform, container.name, state.managerId);
              if (latest) visible.push(latest);
              continue;
            }
          }
          visible.push(container);
        }
        return { platform, available: true, containers: visible };
      } catch (error) {
        const failure = publicError(error);
        console.error(`Management inventory ${platform} failed (${failure.code}).`);
        this.events.record("error", `Inventory failed (${failure.code}): ${failure.message}`, deploymentId, platform);
        return { platform, available: false, containers: [], error: failure };
      }
    }));
  }

  async logs(id: string, platform: Platform, tail: number): Promise<string> {
    const deployment = await this.deployment(id);
    if (!deployment.instances[platform]) throw new ManagementError(404, "platform_not_deployed", "Platform is not part of this deployment.");
    return this.runtime.logs(platform, (await this.store.read()).managerId, id, tail, deployment.instances[platform]);
  }

  async logSnapshot(id: string, platform: Platform, tail: number) {
    const deployment = await this.deployment(id);
    if (!deployment.instances[platform]) throw new ManagementError(404, "platform_not_deployed", "Platform is not part of this deployment.");
    let text = "";
    let containerError: ReturnType<typeof publicError> | undefined;
    try {
      text = await this.logs(id, platform, tail);
    } catch (error) {
      if (!(error instanceof ManagementError)) throw error;
      containerError = publicError(error);
      console.error(`Management logs ${id}/${platform} failed (${error.code}).`);
    }
    return { platform, text, management: this.events.forDeployment(id, platform, tail), ...(containerError ? { containerError } : {}) };
  }

  async close(): Promise<void> {
    // Drain already accepted work before closing the durable store.
    await this.queue;
    this.accepting = false;
  }
}
