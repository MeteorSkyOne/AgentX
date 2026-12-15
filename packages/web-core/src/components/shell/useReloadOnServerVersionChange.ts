import { useEffect, useRef, useState } from "react";

export type ReloadForVersion = (version: string) => void;

export function pageURLForVersion(href: string, version: string): string {
  const url = new URL(href);
  url.searchParams.set("_agentx_version", version);
  return url.toString();
}

export function reloadPageForVersion(version: string): void {
  if (typeof window !== "undefined") {
    window.location.replace(pageURLForVersion(window.location.href, version));
  }
}

export async function fetchServerBuildVersion(
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const res = await fetcher("/healthz", { cache: "no-store", signal });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { buildVersion?: unknown };
    return typeof body.buildVersion === "string" && body.buildVersion.length > 0
      ? body.buildVersion
      : undefined;
  } catch {
    return undefined;
  }
}

export function useReloadOnServerVersionChange(
  version: string | undefined,
  reload: ReloadForVersion = reloadPageForVersion,
): void {
  const loadedVersion = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!version) return;
    if (loadedVersion.current === undefined) {
      loadedVersion.current = version;
      return;
    }
    if (loadedVersion.current !== version) {
      loadedVersion.current = version;
      reload(version);
    }
  }, [reload, version]);
}

export function useServerVersionPoller({
  enabled = true,
  pollIntervalMs = 60_000,
  reconnectCount = 0,
  fetcher = fetch,
  reload = reloadPageForVersion,
}: {
  enabled?: boolean;
  pollIntervalMs?: number;
  reconnectCount?: number;
  fetcher?: typeof fetch;
  reload?: ReloadForVersion;
} = {}): string | undefined {
  const [buildVersion, setBuildVersion] = useState<string | undefined>(undefined);
  useReloadOnServerVersionChange(buildVersion, reload);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const controller = new AbortController();

    const check = async () => {
      const next = await fetchServerBuildVersion(fetcher, controller.signal);
      if (!disposed && next) {
        setBuildVersion(next);
      }
    };

    void check();
    const timer = setInterval(() => {
      void check();
    }, pollIntervalMs);

    return () => {
      disposed = true;
      controller.abort();
      clearInterval(timer);
    };
  }, [enabled, pollIntervalMs, fetcher]);

  useEffect(() => {
    if (!enabled || reconnectCount === 0) return;
    let disposed = false;
    const controller = new AbortController();
    void fetchServerBuildVersion(fetcher, controller.signal).then((next) => {
      if (!disposed && next) {
        setBuildVersion(next);
      }
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [enabled, reconnectCount, fetcher]);

  return buildVersion;
}
