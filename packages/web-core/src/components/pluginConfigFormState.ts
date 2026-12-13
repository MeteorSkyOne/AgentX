import type { PluginConfigScopeType } from "@agentx/protocol";

export interface PluginConfigFormState {
  targetKey: string;
  loadedTargetKey: string | null;
  draft: Record<string, unknown>;
  rawJson: string;
  draftVersion: number;
  effectiveConfig: Record<string, unknown>;
  loading: boolean;
  saving: boolean;
  error: string | null;
  savedNotice: string | null;
  activeLoadSeq: number;
  activeSaveSeq: number;
}

export function buildConfigTargetKey(
  token: string | null,
  pluginId: string,
  scopeType: PluginConfigScopeType,
  orgId: string | null,
): string {
  if (!token) return "";
  if (scopeType === "org" && !orgId) return "";
  const effectiveScopeId = scopeType === "org" ? (orgId ?? "") : "";
  return `${token}\0${pluginId}\0${scopeType}\0${effectiveScopeId}`;
}

export function createInitialPluginConfigFormState(targetKey = ""): PluginConfigFormState {
  return {
    targetKey,
    loadedTargetKey: null,
    draft: {},
    rawJson: "{}",
    draftVersion: 0,
    effectiveConfig: {},
    loading: false,
    saving: false,
    error: null,
    savedNotice: null,
    activeLoadSeq: 0,
    activeSaveSeq: 0,
  };
}

export function beginConfigTargetLoad(
  prev: PluginConfigFormState,
  nextTargetKey: string,
): { state: PluginConfigFormState; loadSeq: number } {
  const loadSeq = prev.activeLoadSeq + 1;
  const saveSeq = prev.activeSaveSeq + 1;
  return {
    loadSeq,
    state: {
      targetKey: nextTargetKey,
      loadedTargetKey: null,
      draft: {},
      rawJson: "{}",
      draftVersion: 0,
      effectiveConfig: {},
      loading: Boolean(nextTargetKey),
      saving: false,
      error: null,
      savedNotice: null,
      activeLoadSeq: loadSeq,
      activeSaveSeq: saveSeq,
    },
  };
}

export function applyConfigLoadSuccess(
  prev: PluginConfigFormState,
  loadSeq: number,
  targetKey: string,
  config: Record<string, unknown>,
  effectiveConfig: Record<string, unknown>,
): PluginConfigFormState {
  if (prev.activeLoadSeq !== loadSeq || prev.targetKey !== targetKey) return prev;
  return {
    ...prev,
    loadedTargetKey: targetKey,
    draft: config,
    rawJson: JSON.stringify(config, null, 2),
    draftVersion: 0,
    effectiveConfig,
    loading: false,
    error: null,
  };
}

export function applyConfigLoadFailure(
  prev: PluginConfigFormState,
  loadSeq: number,
  targetKey: string,
  message: string,
): PluginConfigFormState {
  if (prev.activeLoadSeq !== loadSeq || prev.targetKey !== targetKey) return prev;
  return {
    ...prev,
    loadedTargetKey: null,
    draft: {},
    rawJson: "{}",
    draftVersion: 0,
    effectiveConfig: {},
    loading: false,
    error: message,
  };
}

export function applyConfigFieldEdit(
  prev: PluginConfigFormState,
  targetKey: string,
  key: string,
  value: unknown,
  options: { allowEmptyString?: boolean } = {},
): PluginConfigFormState {
  if (prev.loadedTargetKey !== targetKey) return prev;
  const nextDraft = { ...prev.draft };
  if (value === undefined || (!options.allowEmptyString && value === "")) {
    delete nextDraft[key];
  } else {
    nextDraft[key] = value;
  }
  return {
    ...prev,
    draft: nextDraft,
    rawJson: JSON.stringify(nextDraft, null, 2),
    draftVersion: prev.draftVersion + 1,
    savedNotice: null,
  };
}

export function applyConfigRawJsonEdit(
  prev: PluginConfigFormState,
  targetKey: string,
  rawJson: string,
): PluginConfigFormState {
  if (prev.loadedTargetKey !== targetKey) return prev;
  return {
    ...prev,
    rawJson,
    draftVersion: prev.draftVersion + 1,
    savedNotice: null,
  };
}

export function canSavePluginConfig(state: PluginConfigFormState): boolean {
  return (
    Boolean(state.targetKey) &&
    state.loadedTargetKey === state.targetKey &&
    !state.loading &&
    !state.saving
  );
}

export function beginConfigSave(
  prev: PluginConfigFormState,
): { state: PluginConfigFormState; saveSeq: number; saveDraftVersion: number } | null {
  if (!canSavePluginConfig(prev)) return null;
  const saveSeq = prev.activeSaveSeq + 1;
  return {
    saveSeq,
    saveDraftVersion: prev.draftVersion,
    state: {
      ...prev,
      saving: true,
      error: null,
      savedNotice: null,
      activeSaveSeq: saveSeq,
    },
  };
}

export function applyConfigSaveSuccess(
  prev: PluginConfigFormState,
  saveSeq: number,
  targetKey: string,
  config: Record<string, unknown>,
  effectiveConfig: Record<string, unknown>,
  saveDraftVersion?: number,
): PluginConfigFormState {
  if (prev.activeSaveSeq !== saveSeq || prev.targetKey !== targetKey) return prev;
  const editedDuringSave = saveDraftVersion !== undefined && prev.draftVersion !== saveDraftVersion;
  if (editedDuringSave) {
    return {
      ...prev,
      loadedTargetKey: targetKey,
      effectiveConfig,
      saving: false,
      error: null,
      savedNotice: null,
    };
  }
  return {
    ...prev,
    loadedTargetKey: targetKey,
    draft: config,
    rawJson: JSON.stringify(config, null, 2),
    effectiveConfig,
    saving: false,
    error: null,
    savedNotice: "Configuration saved",
  };
}

export function applyConfigSaveFailure(
  prev: PluginConfigFormState,
  saveSeq: number,
  targetKey: string,
  message: string,
): PluginConfigFormState {
  if (prev.activeSaveSeq !== saveSeq || prev.targetKey !== targetKey) return prev;
  return {
    ...prev,
    saving: false,
    error: message,
  };
}

/**
 * Maps a `<select>` selection (where index 0 / value "" is the unset/inherit placeholder and
 * option i+1 uses value "opt:<i>") back to the original JSON-typed enum value, preserving
 * numbers, booleans, nulls, and explicit empty strings.
 */
export function resolveTypedEnumValue(
  enumValues: readonly unknown[],
  selectedIndex: number,
  rawValue: string,
): unknown {
  if (selectedIndex === 0) return undefined;
  if (selectedIndex > 0 && selectedIndex <= enumValues.length) {
    return enumValues[selectedIndex - 1];
  }
  if (rawValue === "") return undefined;
  if (rawValue.startsWith("opt:")) {
    const idx = Number(rawValue.slice(4));
    if (Number.isInteger(idx) && idx >= 0 && idx < enumValues.length) {
      return enumValues[idx];
    }
  }
  const matched = enumValues.find((opt) => String(opt) === rawValue);
  return matched !== undefined ? matched : rawValue;
}

const targetWriteQueues = new Map<string, Promise<void>>();

/**
 * Serializes configuration writes per concrete `(token, pluginId, scopeType, scopeId)` target
 * across scope switches and component remounts so an older delayed PUT can never overtake and
 * overwrite a newer confirmed save, while independent scopes/plugins write concurrently.
 */
export function enqueuePluginConfigWrite<T>(targetKey: string, run: () => Promise<T>): Promise<T> {
  if (!targetKey) return run();
  const prev = targetWriteQueues.get(targetKey) ?? Promise.resolve();
  const next = prev.then(run, run);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  targetWriteQueues.set(targetKey, tail);
  void tail.finally(() => {
    if (targetWriteQueues.get(targetKey) === tail) {
      targetWriteQueues.delete(targetKey);
    }
  });
  return next;
}

export function resetPluginConfigWriteQueues(): void {
  targetWriteQueues.clear();
}

/**
 * Waits for any queued writes targeting `targetKey` to settle before issuing a GET load so
 * returning to a scope or reopening the form never reads stale pre-write fields and overwrites
 * another field's saved update. Independent targets load concurrently without blocking.
 */
export async function enqueuePluginConfigRead<T>(
  targetKey: string,
  run: () => Promise<T>,
  shouldContinue?: () => boolean,
): Promise<T | null> {
  if (!targetKey) return run();
  for (;;) {
    const pending = targetWriteQueues.get(targetKey);
    if (!pending) break;
    await pending;
    if (shouldContinue && !shouldContinue()) return null;
  }
  return run();
}
