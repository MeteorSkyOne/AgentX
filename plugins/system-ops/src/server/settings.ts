import type { PluginStorageContract, SystemRuntimeServiceContract } from "@agentx/plugin-sdk";
import {
  type RuntimeCommands,
  type ServerSettings,
  ServerSettingsUpdateInputSchema,
  type ServerTlsSettings,
} from "../../schema.ts";

const SCOPE_INSTANCE = "instance";
const SCOPE_SECRETS = "instance:secrets";
const KEY_SERVER_SETTINGS = "serverSettings";
const KEY_TLS_CERT_PEM = "tlsCertPem";
const KEY_TLS_KEY_PEM = "tlsKeyPem";
const MAX_PEM_BYTES = 256 * 1024;

interface StoredServerSettings {
  listenIp: string;
  listenPort: number;
  runtimeCommands: RuntimeCommands;
  maxConcurrentRuns: number;
  tls: {
    enabled: boolean;
    listenPort: number;
    certFile: string;
    keyFile: string;
  };
  restartRequired: boolean;
}

export class SystemOpsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemOpsValidationError";
  }
}

function formatHostPort(ip: string, port: number): string {
  return ip.includes(":") && !ip.startsWith("[") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

function validatePemBody(body: string, label: string): string {
  const trimmed = body.trim();
  if (Buffer.byteLength(trimmed, "utf8") > MAX_PEM_BYTES) {
    throw new SystemOpsValidationError(`${label} PEM exceeds maximum allowed size`);
  }
  if (!trimmed.includes("-----BEGIN ") || !trimmed.includes("-----END ")) {
    throw new SystemOpsValidationError(`${label} must be PEM encoded`);
  }
  return trimmed;
}

export class ServerSettingsService {
  private readonly pluginId: string;
  private readonly storage: PluginStorageContract;
  private readonly startupSnapshot: StoredServerSettings;
  private readonly addrOverride: string;

  constructor(
    pluginId: string,
    storage: PluginStorageContract,
    systemRuntime: SystemRuntimeServiceContract,
  ) {
    this.pluginId = pluginId;
    this.storage = storage;
    const bind = systemRuntime.startupBind;
    this.addrOverride = bind?.addrOverride?.trim() ?? "";
    this.startupSnapshot = {
      listenIp: bind?.listenIp?.trim() || "127.0.0.1",
      listenPort: typeof bind?.listenPort === "number" ? bind.listenPort : 3000,
      runtimeCommands: {
        claude: systemRuntime.runtimeCommands.claude ?? "claude",
        codex: systemRuntime.runtimeCommands.codex ?? "codex",
        pi: systemRuntime.runtimeCommands.pi ?? "pi",
        agy: systemRuntime.runtimeCommands.agy ?? "agy",
      },
      maxConcurrentRuns: systemRuntime.maxConcurrentRuns,
      tls: {
        enabled: Boolean(bind?.tlsEnabled),
        listenPort: typeof bind?.tlsListenPort === "number" ? bind.tlsListenPort : 8443,
        certFile: "",
        keyFile: "",
      },
      restartRequired: false,
    };
  }

  private readStored(): StoredServerSettings {
    const raw = this.storage.getKv<Partial<StoredServerSettings>>(
      this.pluginId,
      SCOPE_INSTANCE,
      KEY_SERVER_SETTINGS,
    );
    if (!raw) return this.startupSnapshot;
    return {
      listenIp: raw.listenIp?.trim() || this.startupSnapshot.listenIp,
      listenPort:
        typeof raw.listenPort === "number" ? raw.listenPort : this.startupSnapshot.listenPort,
      runtimeCommands: {
        claude: raw.runtimeCommands?.claude?.trim() || this.startupSnapshot.runtimeCommands.claude,
        codex: raw.runtimeCommands?.codex?.trim() || this.startupSnapshot.runtimeCommands.codex,
        pi: raw.runtimeCommands?.pi?.trim() || this.startupSnapshot.runtimeCommands.pi,
        agy: raw.runtimeCommands?.agy?.trim() || this.startupSnapshot.runtimeCommands.agy,
      },
      maxConcurrentRuns:
        typeof raw.maxConcurrentRuns === "number"
          ? raw.maxConcurrentRuns
          : this.startupSnapshot.maxConcurrentRuns,
      tls: {
        enabled: Boolean(raw.tls?.enabled),
        listenPort:
          typeof raw.tls?.listenPort === "number"
            ? raw.tls.listenPort
            : this.startupSnapshot.tls.listenPort,
        certFile: raw.tls?.certFile?.trim() ?? "",
        keyFile: raw.tls?.keyFile?.trim() ?? "",
      },
      restartRequired: Boolean(raw.restartRequired),
    };
  }

  getEffectiveRuntimeCommands(): RuntimeCommands {
    return this.readStored().runtimeCommands;
  }

  getSettings(organizationId: string): ServerSettings {
    const stored = this.readStored();
    const hasCertPem = Boolean(
      this.storage.getKv<string>(this.pluginId, SCOPE_SECRETS, KEY_TLS_CERT_PEM),
    );
    const hasKeyPem = Boolean(
      this.storage.getKv<string>(this.pluginId, SCOPE_SECRETS, KEY_TLS_KEY_PEM),
    );

    const tls: ServerTlsSettings = {
      enabled: stored.tls.enabled,
      listenPort: stored.tls.listenPort,
      certFile: stored.tls.certFile,
      keyFile: stored.tls.keyFile,
      certConfigured: hasCertPem || stored.tls.certFile.length > 0,
      keyConfigured: hasKeyPem || stored.tls.keyFile.length > 0,
    };

    const effectiveHttpAddr =
      this.addrOverride || formatHostPort(stored.listenIp, stored.listenPort);
    const effectiveHttpsAddr = tls.enabled
      ? formatHostPort(stored.listenIp, tls.listenPort)
      : undefined;

    const settingsDifferFromStartup =
      stored.listenIp !== this.startupSnapshot.listenIp ||
      stored.listenPort !== this.startupSnapshot.listenPort ||
      stored.maxConcurrentRuns !== this.startupSnapshot.maxConcurrentRuns ||
      stored.runtimeCommands.claude !== this.startupSnapshot.runtimeCommands.claude ||
      stored.runtimeCommands.codex !== this.startupSnapshot.runtimeCommands.codex ||
      stored.runtimeCommands.pi !== this.startupSnapshot.runtimeCommands.pi ||
      stored.runtimeCommands.agy !== this.startupSnapshot.runtimeCommands.agy ||
      stored.tls.enabled !== this.startupSnapshot.tls.enabled ||
      (stored.tls.enabled && stored.tls.listenPort !== this.startupSnapshot.tls.listenPort);

    return {
      organizationId,
      listenIp: stored.listenIp,
      listenPort: stored.listenPort,
      addrOverrideActive: Boolean(this.addrOverride),
      ...(this.addrOverride ? { addrOverrideValue: this.addrOverride } : {}),
      effectiveAddr: effectiveHttpAddr,
      effectiveHttpAddr,
      ...(effectiveHttpsAddr ? { effectiveHttpsAddr } : {}),
      restartRequired: stored.restartRequired || settingsDifferFromStartup,
      runtimeCommands: stored.runtimeCommands,
      maxConcurrentRuns: stored.maxConcurrentRuns,
      tls,
    };
  }

  updateSettings(organizationId: string, rawInput: unknown): ServerSettings {
    const parsed = ServerSettingsUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SystemOpsValidationError(
        parsed.error.issues[0]?.message ?? "Invalid server settings input",
      );
    }

    const input = parsed.data;
    if (input.listenPort === input.tls.listenPort) {
      throw new SystemOpsValidationError("HTTP and HTTPS listen ports must be different");
    }

    const current = this.readStored();
    const certPemTrimmed = input.tls.certPem?.trim() ?? "";
    const keyPemTrimmed = input.tls.keyPem?.trim() ?? "";

    const validCertPem = certPemTrimmed ? validatePemBody(certPemTrimmed, "certificate") : null;
    const validKeyPem = keyPemTrimmed ? validatePemBody(keyPemTrimmed, "private key") : null;

    const existingCertPem = Boolean(
      this.storage.getKv<string>(this.pluginId, SCOPE_SECRETS, KEY_TLS_CERT_PEM),
    );
    const existingKeyPem = Boolean(
      this.storage.getKv<string>(this.pluginId, SCOPE_SECRETS, KEY_TLS_KEY_PEM),
    );

    const nextCertFile =
      input.tls.certFile.trim() || (validCertPem ? "stored://tls-cert.pem" : current.tls.certFile);
    const nextKeyFile =
      input.tls.keyFile.trim() || (validKeyPem ? "stored://tls-key.pem" : current.tls.keyFile);

    const certAvailable = Boolean(validCertPem || existingCertPem || nextCertFile);
    const keyAvailable = Boolean(validKeyPem || existingKeyPem || nextKeyFile);

    if (input.tls.enabled && (!certAvailable || !keyAvailable)) {
      throw new SystemOpsValidationError(
        "TLS requires both a certificate and private key path or PEM content",
      );
    }

    if (validCertPem) {
      this.storage.setKv(this.pluginId, SCOPE_SECRETS, KEY_TLS_CERT_PEM, validCertPem);
    }
    if (validKeyPem) {
      this.storage.setKv(this.pluginId, SCOPE_SECRETS, KEY_TLS_KEY_PEM, validKeyPem);
    }

    const nextCommands: RuntimeCommands = {
      claude: input.runtimeCommands?.claude?.trim() || current.runtimeCommands.claude,
      codex: input.runtimeCommands?.codex?.trim() || current.runtimeCommands.codex,
      pi: input.runtimeCommands?.pi?.trim() || current.runtimeCommands.pi,
      agy: input.runtimeCommands?.agy?.trim() || current.runtimeCommands.agy,
    };

    const tlsPemUpdatedWhileActive = Boolean(
      input.tls.enabled && this.startupSnapshot.tls.enabled && (validCertPem || validKeyPem),
    );
    const nextStored: StoredServerSettings = {
      listenIp: input.listenIp,
      listenPort: input.listenPort,
      runtimeCommands: nextCommands,
      maxConcurrentRuns: input.maxConcurrentRuns ?? current.maxConcurrentRuns,
      tls: {
        enabled: input.tls.enabled,
        listenPort: input.tls.listenPort,
        certFile: nextCertFile,
        keyFile: nextKeyFile,
      },
      restartRequired: tlsPemUpdatedWhileActive,
    };

    this.storage.setKv(this.pluginId, SCOPE_INSTANCE, KEY_SERVER_SETTINGS, nextStored);
    return this.getSettings(organizationId);
  }
}
