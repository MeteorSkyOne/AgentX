import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Select } from "../ui/select.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { resolveTypedEnumValue } from "./pluginConfigFormState.ts";

export interface JsonSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

export function extractSchemaProperties(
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

interface PluginConfigFieldsProps {
  pluginId: string;
  schemaProps: Array<[string, JsonSchemaProperty]>;
  requiredSet: ReadonlySet<string>;
  draft: Record<string, unknown>;
  rawJson: string;
  isLoaded: boolean;
  onUpdateField: (key: string, value: unknown, options?: { allowEmptyString?: boolean }) => void;
  onUpdateRawJson: (rawJson: string) => void;
}

export function PluginConfigFields({
  pluginId,
  schemaProps,
  requiredSet,
  draft,
  rawJson,
  isLoaded,
  onUpdateField,
  onUpdateRawJson,
}: PluginConfigFieldsProps) {
  if (schemaProps.length === 0) {
    return (
      <div className="grid gap-1.5">
        <Label htmlFor={`plugin-json-${pluginId}`}>JSON Configuration</Label>
        <Textarea
          id={`plugin-json-${pluginId}`}
          aria-label={`JSON configuration for ${pluginId}`}
          disabled={!isLoaded}
          rows={5}
          value={rawJson}
          onChange={(e) => onUpdateRawJson(e.target.value)}
          className="font-mono text-xs"
        />
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      {schemaProps.map(([key, prop]) => {
        const label = prop.title ?? key;
        const currentVal = draft[key];
        const isReq = requiredSet.has(key);
        const inputId = `plugin-${pluginId}-field-${key}`;

        if (Array.isArray(prop.enum) && prop.enum.length > 0) {
          const enumValues = prop.enum;
          const selectedIdx =
            currentVal === undefined
              ? -1
              : enumValues.findIndex((opt) => Object.is(opt, currentVal));
          return (
            <div key={key} className="grid gap-1.5">
              <Label htmlFor={inputId}>
                {label}
                {isReq ? " *" : ""}
              </Label>
              <Select
                id={inputId}
                aria-label={label}
                disabled={!isLoaded}
                value={selectedIdx === -1 ? "" : `opt:${selectedIdx}`}
                onChange={(e) =>
                  onUpdateField(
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
              </Select>
            </div>
          );
        }

        if (prop.type === "boolean") {
          return (
            <label
              key={key}
              className="flex cursor-pointer items-center gap-2.5 text-sm font-medium"
            >
              <input
                type="checkbox"
                aria-label={label}
                disabled={!isLoaded}
                checked={Boolean(currentVal)}
                onChange={(e) => onUpdateField(key, e.target.checked)}
                className="h-4 w-4 shrink-0 rounded-[5px] border-2 border-input bg-card accent-primary disabled:cursor-not-allowed disabled:opacity-50"
              />
              <span>{label}</span>
            </label>
          );
        }

        if (prop.type === "number" || prop.type === "integer") {
          return (
            <div key={key} className="grid gap-1.5">
              <Label htmlFor={inputId}>
                {label}
                {isReq ? " *" : ""}
              </Label>
              <Input
                id={inputId}
                type="number"
                aria-label={label}
                disabled={!isLoaded}
                min={prop.minimum}
                max={prop.maximum}
                step={prop.type === "integer" ? 1 : "any"}
                value={currentVal === undefined ? "" : String(currentVal)}
                onChange={(e) => {
                  const v = e.target.value.trim();
                  onUpdateField(key, v === "" ? undefined : Number(v));
                }}
              />
            </div>
          );
        }

        return (
          <div key={key} className="grid gap-1.5">
            <Label htmlFor={inputId}>
              {label}
              {isReq ? " *" : ""}
            </Label>
            <Input
              id={inputId}
              type="text"
              aria-label={label}
              disabled={!isLoaded}
              placeholder={prop.description ?? ""}
              value={currentVal === undefined ? "" : String(currentVal)}
              onChange={(e) => onUpdateField(key, e.target.value)}
            />
          </div>
        );
      })}
    </div>
  );
}
