import type { PluginContext, PluginDefinition } from "@agentx/core";
import { type PluginManifest, PluginManifestSchema } from "@agentx/protocol";
import type { z } from "zod";

export interface DefinePluginInput<TConfigSchema extends z.ZodTypeAny | undefined = undefined> {
  manifest: z.input<typeof PluginManifestSchema>;
  configSchema?: TConfigSchema;
  setup(
    ctx: PluginContext<
      TConfigSchema extends z.ZodTypeAny ? z.infer<TConfigSchema> : Record<string, unknown>
    >,
  ): void | Promise<void>;
}

/**
 * Strongly-typed helper for authoring AgentX v2 plugins.
 * Parses and normalizes the manifest upfront and optionally validates plugin config with Zod.
 */
export function definePlugin<TConfigSchema extends z.ZodTypeAny | undefined = undefined>(
  input: DefinePluginInput<TConfigSchema>,
): PluginDefinition<
  TConfigSchema extends z.ZodTypeAny ? z.infer<TConfigSchema> : Record<string, unknown>
> {
  const manifest: PluginManifest = PluginManifestSchema.parse(input.manifest);

  return {
    manifest,
    setup(ctx) {
      if (!input.configSchema) {
        return input.setup(
          ctx as PluginContext<
            TConfigSchema extends z.ZodTypeAny ? z.infer<TConfigSchema> : Record<string, unknown>
          >,
        );
      }

      const schema = input.configSchema;
      const wrappedCtx: PluginContext<z.infer<typeof schema>> = {
        ...ctx,
        getConfig: (scope) => schema.parse(ctx.getConfig(scope)),
      };
      return input.setup(
        wrappedCtx as PluginContext<
          TConfigSchema extends z.ZodTypeAny ? z.infer<TConfigSchema> : Record<string, unknown>
        >,
      );
    },
  };
}
