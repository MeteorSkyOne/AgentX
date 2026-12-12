import { HookAbortedError, HookTimeoutError } from "./errors.ts";
import type {
  Disposer,
  HookControl,
  HookHandler,
  HookRegistrationOptions,
  Logger,
} from "./types.ts";

interface HookEntry {
  id: number;
  pluginId: string;
  priority: number;
  timeoutMs: number;
  onError: "fail_open" | "fail_closed";
  handler: HookHandler<unknown>;
}

const DEFAULT_HOOK_TIMEOUT_MS = 3_000;

export class HookPipeline {
  private readonly hooks = new Map<string, HookEntry[]>();
  private nextId = 1;
  private readonly logger: Logger;
  private readonly isPluginActive?: (pluginId: string) => boolean;

  constructor(logger: Logger, isPluginActive?: (pluginId: string) => boolean) {
    this.logger = logger;
    this.isPluginActive = isPluginActive;
  }

  register<TPayload>(
    hookName: string,
    pluginId: string,
    handler: HookHandler<TPayload>,
    options: HookRegistrationOptions = {},
  ): Disposer {
    const entry: HookEntry = {
      id: this.nextId++,
      pluginId,
      priority: options.priority ?? 0,
      timeoutMs: options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      onError: options.onError ?? "fail_open",
      handler: handler as HookHandler<unknown>,
    };

    const list = this.hooks.get(hookName) ?? [];
    list.push(entry);
    list.sort((a, b) => a.priority - b.priority || a.id - b.id);
    this.hooks.set(hookName, list);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.hooks.get(hookName);
      if (!current) return;
      const filtered = current.filter((item) => item.id !== entry.id);
      if (filtered.length === 0) {
        this.hooks.delete(hookName);
      } else {
        this.hooks.set(hookName, filtered);
      }
    };
  }

  async run<TPayload>(hookName: string, initialPayload: TPayload): Promise<TPayload> {
    const entries = this.hooks.get(hookName);
    if (!entries || entries.length === 0) {
      return initialPayload;
    }

    let current: unknown = initialPayload;
    // Snapshot so mutations during hook execution do not corrupt iteration.
    for (const entry of [...entries]) {
      if (this.isPluginActive && !this.isPluginActive(entry.pluginId)) {
        continue;
      }
      const control: HookControl = {
        abort(reason: string): never {
          throw new HookAbortedError(hookName, reason, entry.pluginId);
        },
      };

      try {
        const next = await runWithTimeout(
          () => Promise.resolve(entry.handler(current, control)),
          entry.timeoutMs,
          hookName,
          entry.pluginId,
        );
        if (next !== undefined) {
          current = next;
        }
      } catch (err) {
        if (err instanceof HookAbortedError) {
          throw err;
        }
        this.logger.error(`Hook "${hookName}" handler error`, {
          pluginId: entry.pluginId,
          onError: entry.onError,
          error: err instanceof Error ? err.message : String(err),
        });
        if (entry.onError === "fail_closed") {
          throw err;
        }
      }
    }

    return current as TPayload;
  }

  handlerCount(hookName?: string): number {
    if (hookName) {
      return this.hooks.get(hookName)?.length ?? 0;
    }
    let total = 0;
    for (const list of this.hooks.values()) {
      total += list.length;
    }
    return total;
  }
}

async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  hookName: string,
  pluginId: string,
): Promise<T> {
  if (timeoutMs <= 0) {
    return fn();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new HookTimeoutError(hookName, timeoutMs, pluginId));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
