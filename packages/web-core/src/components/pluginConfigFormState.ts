import type { PluginConfigScopeType } from "@agentx/protocol";

export interface PluginConfigFormState {
  targetKey: string;
  loadedTargetKey: string | null;
  draft: Record<string, unknown>;
  rawJson: string;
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
    effectiveConfig: {},
    loading: false,
    error: message,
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
): { state: PluginConfigFormState; saveSeq: number } | null {
  if (!canSavePluginConfig(prev)) return null;
  const saveSeq = prev.activeSaveSeq + 1;
  return {
    saveSeq,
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
): PluginConfigFormState {
  if (prev.activeSaveSeq !== saveSeq || prev.targetKey !== targetKey) return prev;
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
 * Maps a `<select>` selection (where index 0 is the unset/inherit placeholder) back to
 * the original JSON-typed enum value (preserving numbers, booleans, nulls, and strings).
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
  const matched = enumValues.find((opt) => String(opt) === rawValue);
  return matched !== undefined ? matched : rawValue;
}
