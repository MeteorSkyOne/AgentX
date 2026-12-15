import type { PluginConfigScopeType } from "@agentx/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card.tsx";
import { Select } from "../ui/select.tsx";
import { extractSchemaProperties, PluginConfigFields } from "./PluginConfigFields.tsx";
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
} from "./pluginConfigFormState.ts";

interface PluginConfigFormProps {
  pluginId: string;
  token: string | null;
  orgId: string | null;
  configJsonSchema?: Record<string, unknown>;
  onClose?: () => void;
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

  const updateRawJson = (val: string) => {
    setFormState((prev) => {
      const updated = applyConfigRawJsonEdit(prev, targetKey, val);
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
    <Card data-testid={`plugin-config-form-${pluginId}`} className="mt-2.5 gap-3 bg-muted/40 p-3">
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="text-sm">Configure {pluginId}</CardTitle>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <label htmlFor={`plugin-scope-${pluginId}`}>Scope:</label>
            <Select
              id={`plugin-scope-${pluginId}`}
              aria-label={`Config scope for ${pluginId}`}
              className="w-32"
              selectClassName="h-8 text-xs"
              value={scopeType}
              onChange={(e) => setScopeType(e.target.value as PluginConfigScopeType)}
            >
              {orgId ? <option value="org">Organization</option> : null}
              <option value="global">Global</option>
            </Select>
          </div>
          {onClose ? (
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Close
            </Button>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="gap-3">
        {formState.loading ? (
          <div className="text-xs text-muted-foreground">Loading config…</div>
        ) : null}

        {formState.error ? (
          <div className="flex items-center gap-2">
            <div role="alert" className="text-xs font-semibold text-destructive">
              {formState.error}
            </div>
            {showRetry ? (
              <Button type="button" variant="outline" size="sm" onClick={triggerLoad}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : null}

        {formState.savedNotice ? (
          <div className="text-xs font-semibold text-primary">{formState.savedNotice}</div>
        ) : null}

        <PluginConfigFields
          pluginId={pluginId}
          schemaProps={schemaProps}
          requiredSet={requiredSet}
          draft={formState.draft}
          rawJson={formState.rawJson}
          isLoaded={isLoaded}
          onUpdateField={updateField}
          onUpdateRawJson={updateRawJson}
        />

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button type="button" size="sm" disabled={!saveAllowed} onClick={() => void handleSave()}>
            {formState.saving ? "Saving…" : "Save Config"}
          </Button>
          <span className="text-[11px] text-muted-foreground">
            Effective:{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono">
              {JSON.stringify(formState.effectiveConfig)}
            </code>
          </span>
        </div>
      </CardContent>
    </Card>
  );
}
