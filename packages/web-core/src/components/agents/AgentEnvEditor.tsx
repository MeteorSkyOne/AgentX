import type { AgentEnvPatch } from "@agentx/protocol";
import { Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "../../ui/button.tsx";
import { cn } from "../../ui/cn.ts";
import { Input } from "../../ui/input.tsx";

export interface AgentEnvRow {
  id: string;
  originalKey?: string;
  originalValue?: string;
  key: string;
  value: string;
}

let nextRowId = 0;

function createRowId(): string {
  nextRowId += 1;
  return `env-row-${nextRowId}`;
}

export function agentEnvRows(env: Record<string, string>): AgentEnvRow[] {
  return Object.entries(env)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({
      id: createRowId(),
      originalKey: key,
      originalValue: value,
      key,
      value,
    }));
}

export function buildAgentEnvPatch(
  original: Record<string, string>,
  rows: AgentEnvRow[],
): { patch: AgentEnvPatch; error?: undefined } | { patch?: undefined; error: string } {
  const set: Record<string, string> = {};
  const unset: string[] = [];
  const seen = new Set<string>();
  const kept = new Set<string>();

  for (const row of rows) {
    const key = row.key.trim();
    if (!row.originalKey && !key && !row.value) continue;
    if (!key) return { error: "Variable name is required" };
    if (/[\s=]/.test(key)) return { error: `Invalid variable name: ${key}` };
    if (seen.has(key)) return { error: `Duplicate variable: ${key}` };
    seen.add(key);

    if (!row.originalKey) {
      set[key] = row.value;
      continue;
    }

    kept.add(row.originalKey);
    const valueEdited = row.value !== row.originalValue;
    if (key === row.originalKey) {
      if (valueEdited) {
        set[key] = row.value;
      }
    } else if (row.originalValue === "[REDACTED]" && !valueEdited) {
      return { error: `Enter a new value to rename redacted secret ${row.originalKey}` };
    } else {
      unset.push(row.originalKey);
      set[key] = row.value;
    }
  }

  for (const key of Object.keys(original)) {
    if (!kept.has(key)) {
      unset.push(key);
    }
  }

  return { patch: { set, unset } };
}

function rowChanged(row: AgentEnvRow): boolean {
  return !row.originalKey || row.value !== row.originalValue || row.key.trim() !== row.originalKey;
}

export interface AgentEnvEditorProps {
  env: Record<string, string>;
  onSave: (patch: AgentEnvPatch) => Promise<void>;
}

export function AgentEnvEditor({ env, onSave }: AgentEnvEditorProps) {
  const envSignature = useMemo(
    () => JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))),
    [env],
  );
  const [rows, setRows] = useState<AgentEnvRow[]>(() => agentEnvRows(env));
  const [status, setStatus] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuild rows when serialized server env changes
  useEffect(() => {
    setRows(agentEnvRows(env));
  }, [envSignature]);

  const removedCount = useMemo(() => {
    const kept = new Set(rows.map((r) => r.originalKey).filter((k): k is string => Boolean(k)));
    return Object.keys(env).filter((k) => !kept.has(k)).length;
  }, [env, rows]);

  const dirty =
    removedCount > 0 ||
    rows.some((row) => rowChanged(row) && (row.originalKey || row.key || row.value));

  function updateRow(id: string, change: Partial<AgentEnvRow>) {
    setStatus(null);
    setErrorText(null);
    setRows((cur) => cur.map((r) => (r.id === id ? { ...r, ...change } : r)));
  }

  function removeRow(id: string) {
    setStatus(null);
    setErrorText(null);
    setRows((cur) => cur.filter((r) => r.id !== id));
  }

  function addRow() {
    setStatus(null);
    setErrorText(null);
    setRows((cur) => [...cur, { id: createRowId(), key: "", value: "" }]);
  }

  function discard() {
    setRows(agentEnvRows(env));
    setStatus(null);
    setErrorText(null);
  }

  async function save() {
    const result = buildAgentEnvPatch(env, rows);
    if (result.error !== undefined) {
      setErrorText(result.error);
      return;
    }
    const hasChanges = Object.keys(result.patch.set).length > 0 || result.patch.unset.length > 0;
    if (!hasChanges) {
      setStatus("No changes");
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      await onSave(result.patch);
      setStatus("Saved");
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <span className="text-xs font-bold tracking-wider text-muted-foreground uppercase">
            Environment Variables
          </span>
          <p className="text-[11px] text-muted-foreground">
            Existing secrets shown as [REDACTED] stay intact unless modified or removed.
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={addRow}>
          <Plus className="h-3.5 w-3.5" />
          Add
        </Button>
      </div>

      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
          No variables configured
        </p>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => (
            <div
              key={row.id}
              className={cn(
                "flex items-center gap-1.5 rounded-xl border-2 border-border bg-card p-1.5",
                rowChanged(row) && "border-primary/60 bg-accent/25",
              )}
            >
              <Input
                value={row.key}
                onChange={(e) => updateRow(row.id, { key: e.target.value })}
                placeholder="NAME"
                aria-label="Variable name"
                className="h-8 min-w-0 flex-1 font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
              <Input
                value={row.value}
                onChange={(e) => updateRow(row.id, { value: e.target.value })}
                placeholder="value"
                aria-label={`Value for ${row.key || "new variable"}`}
                className="h-8 min-w-0 flex-[1.4] font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                title="Remove variable"
                aria-label={`Remove ${row.key || "variable"}`}
                onClick={() => removeRow(row.id)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {removedCount > 0 ? (
        <p className="text-xs text-muted-foreground">
          {removedCount} variable{removedCount === 1 ? "" : "s"} will be removed.
        </p>
      ) : null}

      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="flex-1"
          onClick={discard}
          disabled={!dirty || saving}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Discard
        </Button>
        <Button
          type="button"
          size="sm"
          className="flex-1"
          onClick={() => void save()}
          disabled={!dirty || saving}
        >
          <Save className="h-3.5 w-3.5" />
          Save env
        </Button>
      </div>

      {errorText ? (
        <p role="alert" className="text-xs font-medium text-destructive">
          {errorText}
        </p>
      ) : null}
      {status ? <p className="text-xs text-primary">{status}</p> : null}
    </div>
  );
}
