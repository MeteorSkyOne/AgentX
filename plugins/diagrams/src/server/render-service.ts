import { createHash } from "node:crypto";
import type { Disposer } from "@agentx/plugin-sdk";
import {
  type DiagramFormat,
  MAX_DIAGRAM_SOURCE_BYTES,
  MAX_DIAGRAM_SVG_BYTES,
  type RenderDiagramResponse,
  utf8ByteLength,
} from "../schema.ts";
import { D2CliRenderer } from "./d2-renderer.ts";
import { renderMermaidSvg } from "./mermaid-renderer.ts";
import { DiagramRenderError, sanitizeSvg } from "./svg-sanitizer.ts";

const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;

interface CacheEntry {
  svg: string;
  expiresAt: number;
}

interface InFlightEntry {
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

export interface DiagramRenderServiceOptions {
  d2Command?: string;
  d2TimeoutMs?: number;
  maxSourceBytes?: number;
  maxSvgBytes?: number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  now?: () => number;
}

export class DiagramRenderService {
  private readonly d2: D2CliRenderer;
  private readonly maxSourceBytes: number;
  private readonly maxSvgBytes: number;
  private readonly cacheTtlMs: number;
  private readonly cacheMaxEntries: number;
  private readonly now: () => number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly activePromises = new Set<Promise<unknown>>();
  private shutdownAbort = new AbortController();
  private accepting = false;

  constructor(options: DiagramRenderServiceOptions = {}) {
    this.maxSourceBytes = options.maxSourceBytes ?? MAX_DIAGRAM_SOURCE_BYTES;
    this.maxSvgBytes = options.maxSvgBytes ?? MAX_DIAGRAM_SVG_BYTES;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.cacheMaxEntries = options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
    this.d2 = new D2CliRenderer({
      command: options.d2Command,
      timeoutMs: options.d2TimeoutMs,
      maxSvgBytes: this.maxSvgBytes,
    });
  }

  arm(): Disposer {
    this.accepting = true;
    this.shutdownAbort = new AbortController();
    return () => {
      this.accepting = false;
      if (!this.shutdownAbort.signal.aborted) {
        this.shutdownAbort.abort(new Error("diagrams plugin stopped"));
      }
      this.cache.clear();
      this.inFlight.clear();
    };
  }

  quiesce(): void {
    this.accepting = false;
  }

  async drain(graceMs = 500): Promise<void> {
    this.accepting = false;
    if (!this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error("diagrams plugin draining"));
    }
    if (this.activePromises.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(Array.from(this.activePromises)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, graceMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async render(
    format: DiagramFormat,
    source: string,
    callerSignal?: AbortSignal,
  ): Promise<RenderDiagramResponse> {
    if (!this.accepting) {
      throw new DiagramRenderError(503, "plugin_draining", "Diagrams renderer is shutting down");
    }
    if (source.trim().length === 0) {
      throw new DiagramRenderError(400, "validation_error", "Diagram source is required");
    }
    if (utf8ByteLength(source) > this.maxSourceBytes) {
      throw new DiagramRenderError(
        400,
        "source_too_large",
        `Diagram source exceeds ${this.maxSourceBytes} bytes`,
      );
    }

    if (callerSignal?.aborted) {
      throw new DiagramRenderError(503, "render_aborted", "Diagram render request aborted");
    }

    const key = `${format}:${createHash("sha256").update(source).digest("hex")}`;
    const cached = this.getCached(key);
    if (cached !== null) {
      return { format, svg: cached, cached: true };
    }

    let entry = this.inFlight.get(key);
    const shared = entry !== undefined;
    if (!entry) {
      const controller = new AbortController();
      const onShutdownAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(this.shutdownAbort.signal.reason);
        }
      };
      if (this.shutdownAbort.signal.aborted) {
        onShutdownAbort();
      } else {
        this.shutdownAbort.signal.addEventListener("abort", onShutdownAbort, { once: true });
      }
      const created = this.renderUncached(format, source, key, controller.signal);
      entry = { promise: created, controller, waiters: 0, settled: false };
      this.inFlight.set(key, entry);
      this.activePromises.add(created);
      void created
        .catch(() => {})
        .finally(() => {
          if (entry) entry.settled = true;
          this.shutdownAbort.signal.removeEventListener("abort", onShutdownAbort);
          if (this.inFlight.get(key) === entry) {
            this.inFlight.delete(key);
          }
          this.activePromises.delete(created);
        });
    }

    entry.waiters += 1;
    try {
      const svg = await this.awaitWithCallerAbort(entry.promise, callerSignal);
      return { format, svg, cached: shared };
    } finally {
      entry.waiters -= 1;
      if (!entry.settled && entry.waiters <= 0 && !entry.controller.signal.aborted) {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
        entry.controller.abort(new Error("all diagram render callers aborted"));
      }
    }
  }

  private async renderUncached(
    format: DiagramFormat,
    source: string,
    key: string,
    signal: AbortSignal,
  ): Promise<string> {
    const rawSvg =
      format === "mermaid" ? renderMermaidSvg(source) : await this.d2.render(source, signal);
    const safeSvg = sanitizeSvg(rawSvg, this.maxSvgBytes);
    this.setCached(key, safeSvg);
    return safeSvg;
  }

  private async awaitWithCallerAbort(
    promise: Promise<string>,
    callerSignal?: AbortSignal,
  ): Promise<string> {
    if (!callerSignal) return promise;
    if (callerSignal.aborted) {
      throw new DiagramRenderError(503, "render_aborted", "Diagram render request aborted");
    }
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<string>((_, reject) => {
          onAbort = () =>
            reject(new DiagramRenderError(503, "render_aborted", "Diagram render request aborted"));
          callerSignal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) callerSignal.removeEventListener("abort", onAbort);
    }
  }

  private getCached(key: string): string | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    // Refresh LRU recency
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.svg;
  }

  private setCached(key: string, svg: string): void {
    if (this.cacheMaxEntries <= 0) return;
    const now = this.now();
    this.cache.delete(key);
    this.cache.set(key, { svg, expiresAt: now + this.cacheTtlMs });

    for (const [k, v] of this.cache) {
      if (now >= v.expiresAt || this.cache.size > this.cacheMaxEntries) {
        this.cache.delete(k);
      } else {
        break;
      }
    }
  }
}
