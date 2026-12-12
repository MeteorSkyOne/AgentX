import type { Permission } from "@agentx/protocol";

export class PluginError extends Error {
  readonly pluginId?: string;
  readonly code: string;

  constructor(code: string, message: string, pluginId?: string, cause?: unknown) {
    super(message, { cause });
    this.name = "PluginError";
    this.code = code;
    this.pluginId = pluginId;
  }
}

export class PluginDependencyError extends PluginError {
  readonly missingService: string;

  constructor(pluginId: string, missingService: string) {
    super(
      "PLUGIN_MISSING_DEPENDENCY",
      `Plugin "${pluginId}" requires service "${missingService}" which is not provided by any active plugin`,
      pluginId,
    );
    this.name = "PluginDependencyError";
    this.missingService = missingService;
  }
}

export class PluginCycleError extends PluginError {
  readonly cycle: string[];

  constructor(cycle: string[]) {
    super("PLUGIN_DEPENDENCY_CYCLE", `Circular plugin dependency detected: ${cycle.join(" -> ")}`);
    this.name = "PluginCycleError";
    this.cycle = cycle;
  }
}

export class PluginPermissionError extends PluginError {
  readonly permission: Permission;

  constructor(pluginId: string, permission: Permission) {
    super(
      "PLUGIN_PERMISSION_DENIED",
      `Plugin "${pluginId}" attempted to use undeclared permission "${permission}"`,
      pluginId,
    );
    this.name = "PluginPermissionError";
    this.permission = permission;
  }
}

export class PluginLifecycleError extends PluginError {
  constructor(pluginId: string, message: string, cause?: unknown) {
    super("PLUGIN_LIFECYCLE_ERROR", message, pluginId, cause);
    this.name = "PluginLifecycleError";
  }
}

export class HookAbortedError extends PluginError {
  readonly hookName: string;
  readonly reason: string;

  constructor(hookName: string, reason: string, pluginId?: string) {
    super("HOOK_ABORTED", `Hook "${hookName}" aborted: ${reason}`, pluginId);
    this.name = "HookAbortedError";
    this.hookName = hookName;
    this.reason = reason;
  }
}

export class HookTimeoutError extends PluginError {
  readonly hookName: string;
  readonly timeoutMs: number;

  constructor(hookName: string, timeoutMs: number, pluginId?: string) {
    super("HOOK_TIMEOUT", `Hook "${hookName}" handler timed out after ${timeoutMs}ms`, pluginId);
    this.name = "HookTimeoutError";
    this.hookName = hookName;
    this.timeoutMs = timeoutMs;
  }
}
