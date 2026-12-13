import type { PluginConfigScopeType } from "@agentx/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../api/client.ts";
import {
  applyConfigFieldEdit,
  applyConfigLoadFailure,
  applyConfigLoadSuccess,
  applyConfigRawJsonEdit,
  applyConfigSaveFailure,
  applyConfigSaveSuccess,
  beginConfigSave,
  beginConfigTargetLoad,
  buildConfigTargetKey,
  canSavePluginConfig,
  createInitialPluginConfigFormState,
  enqueuePluginConfigRead,
  enqueuePluginConfigWrite,
  resolveTypedEnumValue,
} from "./pluginConfigFormState.ts";

interface JsonSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

interface PluginConfigFormProps {
  pluginId: string;
  token: string | null;
  orgId: string | null;
  configJsonSchema?: Record<string, unknown>;
  onClose?: () => void;
}

function extractSchemaProperties(
  schema?: Record<string, unknown>,
): Array<[string, JsonSchemaProperty]> {
  if (!schema || typeof schema.properties !== "object" || schema.properties === null) return [];
  const entries: Array<[string, JsonSchemaProperty]> = [];
  for (const [key, raw] of Object.entries(schema.properties as Record<string, unknown>)) {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      entries.push([key, raw as JsonSchemaProperty]);
    }
  }
  return entries;
}

export function PluginConfigForm({
  pluginId,
  token,
  orgId,
  configJsonSchema,
  onClose,
}: PluginConfigFormProps) {
  const api = useMemo(() => createApiClient(() => token), [token]);
  const [scopeType, setScopeType] = useState<PluginConfigScopeType>(orgId ? "org" : "global");

  const schemaProps = useMemo(() => extractSchemaProperties(configJsonSchema), [configJsonSchema]);
  const requiredSet = useMemo(() => {
    const req = configJsonSchema?.required;
    return new Set(Array.isArray(req) ? req.filter((v): v is string => typeof v === "string") : []);
  }, [configJsonSchema]);

  const effectiveScopeId = scopeType === "org" ? (orgId ?? "") : "";
  const targetKey = buildConfigTargetKey(token, pluginId, scopeType, orgId);
  const [formState, setFormState] = useState(() => createInitialPluginConfigFormState(targetKey));
  const formStateRef = useRef(formState);
  formStateRef.current = formState;

  const triggerLoad = useMemo(
    () => () => {
      const { state: nextState, loadSeq } = beginConfigTargetLoad(formStateRef.current, targetKey);
      formStateRef.current = nextState;
      setFormState(nextState);
      if (!targetKey) return;

      void enqueuePluginConfigRead(
        targetKey,
        () => api.pluginConfig(pluginId, scopeType, effectiveScopeId),
        () =>
          formStateRef.current.activeLoadSeq === loadSeq &&
          formStateRef.current.targetKey === targetKey,
      )
        .then((res) => {
          if (!res) return;
          setFormState((prev) => {
            const updated = applyConfigLoadSuccess(
              prev,
              loadSeq,
              targetKey,
              res.config,
              res.effectiveConfig,
            );
            formStateRef.current = updated;
            return updated;
          });
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          setFormState((prev) => {
            const updated = applyConfigLoadFailure(prev, loadSeq, targetKey, message);
            formStateRef.current = updated;
            return updated;
          });
        });
    },
    [api, effectiveScopeId, pluginId, scopeType, targetKey],
  );

  useEffect(() => {
    triggerLoad();
  }, [triggerLoad]);

  const isLoaded = Boolean(targetKey) && formState.loadedTargetKey === targetKey;
  const saveAllowed = canSavePluginConfig(formState);
  const showRetry =
    Boolean(targetKey) && !formState.loading && !isLoaded && Boolean(formState.error);

  const updateField = (key: string, value: unknown, options?: { allowEmptyString?: boolean }) => {
    setFormState((prev) => {
      const updated = applyConfigFieldEdit(prev, targetKey, key, value, options);
      formStateRef.current = updated;
      return updated;
    });
  };

  const handleSave = async () => {
    const started = beginConfigSave(formStateRef.current);
    if (!started) return;
    const { state: savingState, saveSeq, saveDraftVersion } = started;
    const saveTargetKey = savingState.targetKey;
    const targetPluginId = pluginId;
    const targetScopeType = scopeType;
    const targetScopeId = effectiveScopeId;

    formStateRef.current = savingState;
    setFormState(savingState);

    try {
      let payload: Record<string, unknown> = savingState.draft;
      if (schemaProps.length === 0) {
        const parsed: unknown = JSON.parse(savingState.rawJson);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("Configuration must be a JSON object");
        }
        payload = parsed as Record<string, unknown>;
      }
      const res = await enqueuePluginConfigWrite(saveTargetKey, () =>
        api.savePluginConfig(targetPluginId, targetScopeType, targetScopeId, payload),
      );
      setFormState((prev) => {
        const updated = applyConfigSaveSuccess(
          prev,
          saveSeq,
          saveTargetKey,
          res.config,
          res.effectiveConfig,
          saveDraftVersion,
        );
        formStateRef.current = updated;
        return updated;
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFormState((prev) => {
        const updated = applyConfigSaveFailure(prev, saveSeq, saveTargetKey, message);
        formStateRef.current = updated;
        return updated;
      });
    }
  };

  return (
    <div
      data-testid={`plugin-config-form-${pluginId}`}
      style={{
        marginTop: 10,
        padding: 12,
        borderRadius: 6,
        border: "1px solid #d1d5db",
        background: "#f9fafb",
        display: "grid",
        gap: 10,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Configure {pluginId}</strong>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <label style={{ fontSize: 12 }}>
            Scope:{" "}
            <select
              aria-label={`Config scope for ${pluginId}`}
              value={scopeType}
              onChange={(e) => setScopeType(e.target.value as PluginConfigScopeType)}
            >
              {orgId ? <option value="org">Organization</option> : null}
              <option value="global">Global</option>
            </select>
          </label>
          {onClose ? (
            <button type="button" onClick={onClose}>
              Close
            </button>
          ) : null}
        </div>
      </div>

      {formState.loading ? (
        <div style={{ fontSize: 12, color: "#6b7280" }}>Loading config…</div>
      ) : null}
      {formState.error ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div role="alert" style={{ fontSize: 12, color: "#b91c1c" }}>
            {formState.error}
          </div>
          {showRetry ? (
            <button type="button" onClick={triggerLoad}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
      {formState.savedNotice ? (
        <div style={{ fontSize: 12, color: "#15803d" }}>{formState.savedNotice}</div>
      ) : null}

      {schemaProps.length > 0 ? (
        <div style={{ display: "grid", gap: 8 }}>
          {schemaProps.map(([key, prop]) => {
            const label = prop.title ?? key;
            const currentVal = formState.draft[key];
            const isReq = requiredSet.has(key);
            if (Array.isArray(prop.enum) && prop.enum.length > 0) {
              const enumValues = prop.enum;
              const selectedIdx =
                currentVal === undefined
                  ? -1
                  : enumValues.findIndex((opt) => Object.is(opt, currentVal));
              return (
                <label key={key} style={{ display: "grid", gap: 4, fontSize: 13 }}>
                  <span>
                    {label}
                    {isReq ? " *" : ""}
                  </span>
                  <select
                    aria-label={label}
                    disabled={!isLoaded}
                    value={selectedIdx === -1 ? "" : `opt:${selectedIdx}`}
                    onChange={(e) =>
                      updateField(
                        key,
                        resolveTypedEnumValue(enumValues, e.target.selectedIndex, e.target.value),
                        { allowEmptyString: true },
                      )
                    }
                  >
                    <option value="">(inherit / unset)</option>
                    {enumValues.map((opt, idx) => (
                      <option key={`${typeof opt}:${JSON.stringify(opt)}`} value={`opt:${idx}`}>
                        {opt === "" ? "(empty string)" : String(opt)}
                      </option>
                    ))}
                  </select>
                </label>
              );
            }
            if (prop.type === "boolean") {
              return (
                <label
                  key={key}
                  style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}
                >
                  <input
                    type="checkbox"
                    aria-label={label}
                    disabled={!isLoaded}
                    checked={Boolean(currentVal)}
                    onChange={(e) => updateField(key, e.target.checked)}
                  />
                  <span>{label}</span>
                </label>
              );
            }
            if (prop.type === "number" || prop.type === "integer") {
              return (
                <label key={key} style={{ display: "grid", gap: 4, fontSize: 13 }}>
                  <span>
                    {label}
                    {isReq ? " *" : ""}
                  </span>
                  <input
                    type="number"
                    aria-label={label}
                    disabled={!isLoaded}
                    min={prop.minimum}
                    max={prop.maximum}
                    step={prop.type === "integer" ? 1 : "any"}
                    value={currentVal === undefined ? "" : String(currentVal)}
                    onChange={(e) => {
                      const v = e.target.value.trim();
                      updateField(key, v === "" ? undefined : Number(v));
                    }}
                  />
                </label>
              );
            }
            return (
              <label key={key} style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span>
                  {label}
                  {isReq ? " *" : ""}
                </span>
                <input
                  type="text"
                  aria-label={label}
                  disabled={!isLoaded}
                  placeholder={prop.description ?? ""}
                  value={currentVal === undefined ? "" : String(currentVal)}
                  onChange={(e) => updateField(key, e.target.value)}
                />
              </label>
            );
          })}
        </div>
      ) : (
        <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
          <span>JSON Configuration</span>
          <textarea
            aria-label={`JSON configuration for ${pluginId}`}
            disabled={!isLoaded}
            rows={5}
            value={formState.rawJson}
            onChange={(e) => {
              const val = e.target.value;
              setFormState((prev) => {
                const updated = applyConfigRawJsonEdit(prev, targetKey, val);
                formStateRef.current = updated;
                return updated;
              });
            }}
            style={{ fontFamily: "monospace", fontSize: 12 }}
          />
        </label>
      )}

      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" disabled={!saveAllowed} onClick={() => void handleSave()}>
          {formState.saving ? "Saving…" : "Save Config"}
        </button>
        <span style={{ fontSize: 11, color: "#6b7280" }}>
          Effective: <code>{JSON.stringify(formState.effectiveConfig)}</code>
        </span>
      </div>
    </div>
  );
}
