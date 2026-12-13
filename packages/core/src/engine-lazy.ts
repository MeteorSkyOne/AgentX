import { PluginManifestSchema } from "@agentx/protocol";
import type { RegisteredPlugin } from "./engine-helpers.ts";
import { PluginLifecycleError } from "./errors.ts";
import type { PluginScope } from "./scope.ts";
import {
  attachLazyPluginMetadata,
  type DefinitionResolvedReason,
  getLazyPluginMetadata,
  type LazyPluginMetadata,
  type PluginDefinition,
} from "./types.ts";

const MAX_LAZY_RESOLVE_DEPTH = 8;

export function applyReloadReplacement<TConfig>(
  pluginId: string,
  record: RegisteredPlugin,
  replacement: PluginDefinition<TConfig>,
  reason: DefinitionResolvedReason = "replace",
): void {
  const manifest = PluginManifestSchema.parse(replacement.manifest);
  if (manifest.id !== pluginId) {
    throw new PluginLifecycleError(
      pluginId,
      `Replacement manifest id "${manifest.id}" does not match "${pluginId}"`,
    );
  }
  const replacementMeta = getLazyPluginMetadata(replacement as PluginDefinition<unknown>);
  if (reason === "replace" && replacementMeta?.resolveDefinition) {
    record.resolveDefinition = replacementMeta.resolveDefinition;
    record.pendingReplacementMeta = replacementMeta;
    return;
  }
  const prevDef = record.definition;
  const prevPermissions = record.permissions;
  const prevResolver = record.resolveDefinition;
  const prevPendingMeta = record.pendingReplacementMeta;
  record.definition = {
    manifest,
    setup: replacement.setup as PluginDefinition<unknown>["setup"],
  };
  record.permissions = new Set(manifest.permissions);
  record.resolveDefinition = replacementMeta?.resolveDefinition;
  record.pendingReplacementMeta = undefined;
  try {
    record.onDefinitionResolved?.(manifest, reason, replacementMeta);
  } catch (err) {
    record.definition = prevDef;
    record.permissions = prevPermissions;
    record.resolveDefinition = prevResolver;
    record.pendingReplacementMeta = prevPendingMeta;
    throw err;
  }
}

export async function resolveLazyPluginDefinition(
  record: RegisteredPlugin,
  scope: PluginScope,
): Promise<boolean> {
  let resolver = record.resolveDefinition;
  if (!resolver) return true;
  const pluginId = record.definition.manifest.id;
  const seen = new Set<NonNullable<RegisteredPlugin["resolveDefinition"]>>();
  let finalDef: PluginDefinition<unknown> | undefined;
  let lastPluginDir: string | undefined = record.pendingReplacementMeta?.pluginDir;
  let finalMeta: LazyPluginMetadata | undefined;

  for (let depth = 0; resolver; depth++) {
    if (record.stopRequestedDuringStart || scope.isClosed) return false;
    if (depth >= MAX_LAZY_RESOLVE_DEPTH) {
      throw new PluginLifecycleError(
        pluginId,
        `Lazy plugin "${pluginId}" exceeded max resolution depth (${MAX_LAZY_RESOLVE_DEPTH})`,
      );
    }
    if (seen.has(resolver)) {
      throw new PluginLifecycleError(pluginId, `Lazy plugin "${pluginId}" resolver cycle detected`);
    }
    seen.add(resolver);
    const resolved = await resolver(scope.signal);
    if (record.stopRequestedDuringStart || scope.isClosed) return false;
    if (!resolved) {
      throw new PluginLifecycleError(
        pluginId,
        `Lazy plugin "${pluginId}" resolver returned no definition`,
      );
    }
    const manifest = PluginManifestSchema.parse(resolved.manifest);
    if (manifest.id !== pluginId) {
      throw new PluginLifecycleError(
        pluginId,
        `Replacement manifest id "${manifest.id}" does not match "${pluginId}"`,
      );
    }
    const meta = getLazyPluginMetadata(resolved);
    if (meta?.pluginDir !== undefined) lastPluginDir = meta.pluginDir;
    finalMeta = meta;
    finalDef = { manifest, setup: resolved.setup };
    resolver = meta?.resolveDefinition;
  }

  if (!finalDef) return true;
  const nextDir = finalMeta?.pluginDir ?? lastPluginDir;
  const committed =
    nextDir !== undefined || finalMeta?.webEntryPath !== undefined
      ? attachLazyPluginMetadata(finalDef, {
          pluginDir: nextDir,
          webEntryPath: finalMeta?.webEntryPath,
          isPlaceholderManifest: false,
        })
      : finalDef;
  applyReloadReplacement(pluginId, record, committed, "lazy");
  return true;
}
