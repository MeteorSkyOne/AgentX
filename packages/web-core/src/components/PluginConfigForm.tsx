import type { PluginConfigScopeType } from "@agentx/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../api/client.ts";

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
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [rawJson, setRawJson] = useState("{}");
  const [effectiveConfig, setEffectiveConfig] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const fetchSeqRef = useRef(0);

  const schemaProps = useMemo(() => extractSchemaProperties(configJsonSchema), [configJsonSchema]);
  const requiredSet = useMemo(() => {
    const req = configJsonSchema?.required;
    return new Set(Array.isArray(req) ? req.filter((v): v is string => typeof v === "string") : []);
  }, [configJsonSchema]);

  const effectiveScopeId = scopeType === "org" ? (orgId ?? "") : "";

  useEffect(() => {
    if (!token) return;
    if (scopeType === "org" && !orgId) return;
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setError(null);
    setSavedNotice(null);
    void api
      .pluginConfig(pluginId, scopeType, effectiveScopeId)
      .then((res) => {
        if (fetchSeqRef.current !== seq) return;
        setEffectiveConfig(res.effectiveConfig);
        setDraft(res.config);
        setRawJson(JSON.stringify(res.config, null, 2));
      })
      .catch((err: unknown) => {
        if (fetchSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (fetchSeqRef.current === seq) setLoading(false);
      });
  }, [api, effectiveScopeId, orgId, pluginId, scopeType, token]);

  const updateField = (key: string, value: unknown) => {
    setDraft((prev) => {
      const next = { ...prev };
      if (value === undefined || value === "") {
        delete next[key];
      } else {
        next[key] = value;
      }
      setRawJson(JSON.stringify(next, null, 2));
      return next;
    });
    setSavedNotice(null);
  };

  const handleSave = async () => {
    if (!token) return;
    const saveSeq = ++fetchSeqRef.current;
    const targetPluginId = pluginId;
    const targetScopeType = scopeType;
    const targetScopeId = effectiveScopeId;
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      let payload: Record<string, unknown> = draft;
      if (schemaProps.length === 0) {
        const parsed: unknown = JSON.parse(rawJson);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("Configuration must be a JSON object");
        }
        payload = parsed as Record<string, unknown>;
      }
      const res = await api.savePluginConfig(
        targetPluginId,
        targetScopeType,
        targetScopeId,
        payload,
      );
      if (fetchSeqRef.current !== saveSeq) return;
      setDraft(res.config);
      setRawJson(JSON.stringify(res.config, null, 2));
      setEffectiveConfig(res.effectiveConfig);
      setSavedNotice("Configuration saved");
    } catch (err) {
      if (fetchSeqRef.current !== saveSeq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (fetchSeqRef.current === saveSeq) setSaving(false);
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

      {loading ? <div style={{ fontSize: 12, color: "#6b7280" }}>Loading config…</div> : null}
      {error ? (
        <div role="alert" style={{ fontSize: 12, color: "#b91c1c" }}>
          {error}
        </div>
      ) : null}
      {savedNotice ? <div style={{ fontSize: 12, color: "#15803d" }}>{savedNotice}</div> : null}

      {schemaProps.length > 0 ? (
        <div style={{ display: "grid", gap: 8 }}>
          {schemaProps.map(([key, prop]) => {
            const label = prop.title ?? key;
            const currentVal = draft[key];
            const isReq = requiredSet.has(key);
            if (Array.isArray(prop.enum) && prop.enum.length > 0) {
              return (
                <label key={key} style={{ display: "grid", gap: 4, fontSize: 13 }}>
                  <span>
                    {label}
                    {isReq ? " *" : ""}
                  </span>
                  <select
                    aria-label={label}
                    value={currentVal === undefined ? "" : String(currentVal)}
                    onChange={(e) => updateField(key, e.target.value || undefined)}
                  >
                    <option value="">(inherit / unset)</option>
                    {prop.enum.map((opt) => (
                      <option key={String(opt)} value={String(opt)}>
                        {String(opt)}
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
            rows={5}
            value={rawJson}
            onChange={(e) => {
              setRawJson(e.target.value);
              setSavedNotice(null);
            }}
            style={{ fontFamily: "monospace", fontSize: 12 }}
          />
        </label>
      )}

      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" disabled={saving || loading} onClick={() => void handleSave()}>
          {saving ? "Saving…" : "Save Config"}
        </button>
        <span style={{ fontSize: 11, color: "#6b7280" }}>
          Effective: <code>{JSON.stringify(effectiveConfig)}</code>
        </span>
      </div>
    </div>
  );
}
