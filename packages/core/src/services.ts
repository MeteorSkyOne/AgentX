import type { PluginManifest } from "@agentx/protocol";
import { PluginCycleError, PluginDependencyError, PluginError } from "./errors.ts";
import type { Disposer } from "./types.ts";

interface ServiceRecord {
  ownerPluginId: string;
  instance: unknown;
}

export class ServiceRegistry {
  private readonly services = new Map<string, ServiceRecord>();

  provide(name: string, ownerPluginId: string, instance: unknown): Disposer {
    const existing = this.services.get(name);
    if (existing) {
      throw new PluginError(
        "SERVICE_ALREADY_PROVIDED",
        `Service "${name}" is already provided by plugin "${existing.ownerPluginId}"`,
        ownerPluginId,
      );
    }
    this.services.set(name, { ownerPluginId, instance });

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.services.get(name);
      if (current && current.ownerPluginId === ownerPluginId) {
        this.services.delete(name);
      }
    };
  }

  get(name: string): unknown {
    return this.services.get(name)?.instance;
  }

  has(name: string): boolean {
    return this.services.has(name);
  }

  ownerOf(name: string): string | undefined {
    return this.services.get(name)?.ownerPluginId;
  }

  list(): string[] {
    return Array.from(this.services.keys()).sort();
  }
}

/**
 * Deterministic topological sort of plugin manifests based on `provides` and `inject`.
 * Detects both missing required services and dependency cycles upfront.
 */
export function resolveStartOrder(
  manifests: PluginManifest[],
  preExistingServices: ReadonlySet<string>,
): PluginManifest[] {
  const providerByService = new Map<string, string>();
  const manifestById = new Map<string, PluginManifest>();

  for (const manifest of manifests) {
    manifestById.set(manifest.id, manifest);
    for (const service of manifest.provides) {
      const existing = providerByService.get(service);
      if (existing && existing !== manifest.id) {
        throw new PluginError(
          "DUPLICATE_SERVICE_PROVIDER",
          `Service "${service}" declared by both "${existing}" and "${manifest.id}"`,
          manifest.id,
        );
      }
      providerByService.set(service, manifest.id);
    }
  }

  const edges = new Map<string, string[]>();
  for (const manifest of manifests) {
    const deps: string[] = [];
    for (const req of manifest.inject.required) {
      if (preExistingServices.has(req)) continue;
      const providerId = providerByService.get(req);
      if (!providerId) {
        throw new PluginDependencyError(manifest.id, req);
      }
      if (providerId === manifest.id) {
        throw new PluginCycleError([manifest.id, manifest.id]);
      }
      deps.push(providerId);
    }
    for (const opt of manifest.inject.optional) {
      const providerId = providerByService.get(opt);
      if (providerId && providerId !== manifest.id && !deps.includes(providerId)) {
        deps.push(providerId);
      }
    }
    edges.set(manifest.id, deps);
  }

  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const ordered: PluginManifest[] = [];

  const visit = (pluginId: string): void => {
    const current = state.get(pluginId);
    if (current === "visited") return;
    if (current === "visiting") {
      const cycleStart = stack.indexOf(pluginId);
      throw new PluginCycleError([...stack.slice(cycleStart), pluginId]);
    }
    state.set(pluginId, "visiting");
    stack.push(pluginId);
    for (const depId of edges.get(pluginId) ?? []) {
      visit(depId);
    }
    stack.pop();
    state.set(pluginId, "visited");
    const manifest = manifestById.get(pluginId);
    if (manifest) ordered.push(manifest);
  };

  for (const manifest of manifests) {
    visit(manifest.id);
  }
  return ordered;
}
