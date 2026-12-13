export interface ConfigValidationIssue {
  path: string;
  message: string;
}

export type ConfigValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: ConfigValidationIssue[] };

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_SCHEMA_DEPTH = 12;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

function matchesJsonSchemaType(expected: string, value: unknown): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

function validateNode(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  issues: ConfigValidationIssue[],
  depth: number,
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    issues.push({ path: path || "$", message: "Configuration nesting exceeds maximum depth" });
    return;
  }

  const schemaType = schema.type;
  if (typeof schemaType === "string") {
    if (!matchesJsonSchemaType(schemaType, value)) {
      issues.push({ path: path || "$", message: `Expected type "${schemaType}"` });
      return;
    }
  } else if (Array.isArray(schemaType)) {
    const types = schemaType.filter((t): t is string => typeof t === "string");
    if (types.length > 0 && !types.some((t) => matchesJsonSchemaType(t, value))) {
      issues.push({ path: path || "$", message: `Expected one of types: ${types.join(", ")}` });
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((allowed) => deepEqual(allowed, value))) {
      issues.push({ path: path || "$", message: "Value is not in allowed enum set" });
      return;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push({
        path: path || "$",
        message: `Must be at least ${schema.minLength} characters`,
      });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push({
        path: path || "$",
        message: `Must be at most ${schema.maxLength} characters`,
      });
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push({ path: path || "$", message: `Must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push({ path: path || "$", message: `Must be <= ${schema.maximum}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push({ path: path || "$", message: `Must contain at least ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push({ path: path || "$", message: `Must contain at most ${schema.maxItems} items` });
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items, `${path}[${i}]`, issues, depth + 1);
      }
    }
    return;
  }

  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? schema.properties : undefined;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && (!Object.hasOwn(value, req) || value[req] === undefined)) {
          issues.push({
            path: path ? `${path}.${req}` : req,
            message: `Missing required property "${req}"`,
          });
        }
      }
    }
    for (const [key, propValue] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      const propSchema = props?.[key];
      if (isPlainObject(propSchema)) {
        validateNode(propValue, propSchema, childPath, issues, depth + 1);
      } else if (schema.additionalProperties === false) {
        issues.push({ path: childPath, message: `Unknown property "${key}"` });
      } else if (isPlainObject(schema.additionalProperties)) {
        validateNode(propValue, schema.additionalProperties, childPath, issues, depth + 1);
      }
    }
  }
}

/**
 * Validates a plugin configuration payload against an optional manifest `configJsonSchema`.
 * Always enforces plain-object structure and a 64 KiB serialized byte ceiling.
 */
export function validatePluginConfig(
  rawConfig: unknown,
  configJsonSchema?: Record<string, unknown>,
  options: { enforceRequired?: boolean } = {},
): ConfigValidationResult {
  if (!isPlainObject(rawConfig)) {
    return { ok: false, issues: [{ path: "$", message: "Configuration must be a JSON object" }] };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(rawConfig);
  } catch {
    return {
      ok: false,
      issues: [{ path: "$", message: "Configuration is not JSON-serializable" }],
    };
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_CONFIG_BYTES) {
    return {
      ok: false,
      issues: [{ path: "$", message: `Configuration exceeds ${MAX_CONFIG_BYTES} byte limit` }],
    };
  }

  const normalized = JSON.parse(serialized) as Record<string, unknown>;
  if (!configJsonSchema) {
    return { ok: true, value: normalized };
  }

  const effectiveSchema: Record<string, unknown> =
    options.enforceRequired === false
      ? { ...configJsonSchema, required: undefined }
      : configJsonSchema;
  const issues: ConfigValidationIssue[] = [];
  validateNode(normalized, effectiveSchema, "", issues, 0);
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, value: normalized };
}
