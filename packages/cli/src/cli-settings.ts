import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { KernelTlsOptions } from "@agentx/kernel";

const SYSTEM_OPS_PLUGIN_ID = "@agentx/plugin-system-ops";

export interface SavedSystemOpsBootConfig {
  listenIp?: string;
  listenPort?: number;
  tlsListenPort?: number;
  tls?: KernelTlsOptions;
  runtimeCommands?: Record<string, string>;
  maxConcurrentRuns?: number;
}

interface StoredServerSettingsRow {
  listenIp?: string;
  listenPort?: number;
  runtimeCommands?: Record<string, string>;
  maxConcurrentRuns?: number;
  tls?: {
    enabled?: boolean;
    listenPort?: number;
    certFile?: string;
    keyFile?: string;
  };
  restartRequired?: boolean;
}

function readPemMaterial(inlinePem: string | undefined, filePath: string | undefined): string {
  if (inlinePem && inlinePem.trim().length > 0) return inlinePem;
  const trimmedPath = filePath?.trim() ?? "";
  if (!trimmedPath || trimmedPath.startsWith("stored://")) return "";
  if (!existsSync(trimmedPath)) return "";
  try {
    return readFileSync(trimmedPath, "utf8");
  } catch {
    return "";
  }
}

export function loadSystemOpsBootConfig(
  dbPath: string,
  options: { clearRestartFlag?: boolean } = {},
): SavedSystemOpsBootConfig {
  if (!dbPath || dbPath === ":memory:" || !existsSync(dbPath)) {
    return {};
  }

  let sqlite: Database | null = null;
  try {
    sqlite = options.clearRestartFlag
      ? new Database(dbPath)
      : new Database(dbPath, { readonly: true });
    const rows = sqlite
      .query<{ scope_key: string; key: string; value_json: string }, [string]>(
        "SELECT scope_key, key, value_json FROM plugin_kv WHERE plugin_id = ? AND scope_key IN ('instance', 'instance:secrets')",
      )
      .all(SYSTEM_OPS_PLUGIN_ID);

    let settingsRow: StoredServerSettingsRow | undefined;
    let certPem: string | undefined;
    let keyPem: string | undefined;

    for (const row of rows) {
      const parsed: unknown = JSON.parse(row.value_json);
      if (row.scope_key === "instance" && row.key === "serverSettings") {
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          settingsRow = parsed as StoredServerSettingsRow;
        }
      } else if (row.scope_key === "instance:secrets" && row.key === "tlsCertPem") {
        if (typeof parsed === "string") certPem = parsed;
      } else if (row.scope_key === "instance:secrets" && row.key === "tlsKeyPem") {
        if (typeof parsed === "string") keyPem = parsed;
      }
    }

    if (!settingsRow) return {};

    if (options.clearRestartFlag && settingsRow.restartRequired) {
      const cleared = { ...settingsRow, restartRequired: false };
      sqlite
        .query(
          "UPDATE plugin_kv SET value_json = ? WHERE plugin_id = ? AND scope_key = 'instance' AND key = 'serverSettings'",
        )
        .run(JSON.stringify(cleared), SYSTEM_OPS_PLUGIN_ID);
    }

    let tls: KernelTlsOptions | undefined;
    if (settingsRow.tls?.enabled) {
      const cert = readPemMaterial(certPem, settingsRow.tls.certFile);
      const key = readPemMaterial(keyPem, settingsRow.tls.keyFile);
      if (cert && key) {
        tls = { cert, key };
      }
    }

    return {
      listenIp: settingsRow.listenIp?.trim() || undefined,
      listenPort: typeof settingsRow.listenPort === "number" ? settingsRow.listenPort : undefined,
      tlsListenPort:
        typeof settingsRow.tls?.listenPort === "number" ? settingsRow.tls.listenPort : undefined,
      tls,
      runtimeCommands: settingsRow.runtimeCommands,
      maxConcurrentRuns:
        typeof settingsRow.maxConcurrentRuns === "number"
          ? settingsRow.maxConcurrentRuns
          : undefined,
    };
  } catch {
    return {};
  } finally {
    sqlite?.close();
  }
}
