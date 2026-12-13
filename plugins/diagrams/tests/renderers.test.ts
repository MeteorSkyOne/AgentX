import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMermaidSvg } from "../src/server/mermaid-renderer.ts";
import { DiagramRenderService } from "../src/server/render-service.ts";
import { DiagramRenderError, sanitizeSvg } from "../src/server/svg-sanitizer.ts";

function createFakeD2Script(dir: string, scriptBody: string): string {
  const path = join(dir, "fake-d2.sh");
  writeFileSync(path, `#!/bin/sh\n${scriptBody}\n`, "utf8");
  chmodSync(path, 0o755);
  return path;
}

describe("@agentx/plugin-diagrams Mermaid & D2 renderers (TDD)", () => {
  test("renders Mermaid flowchart, sequence, state, and pie diagrams with XML-escaped XSS labels", () => {
    const flowSvg = sanitizeSvg(
      renderMermaidSvg(`
        flowchart LR
          A["<script>alert(1)</script> & User"] -->|clicks| B{Valid?}
          B -->|yes| C((OK))
          B -.->|retry| A
      `),
    );
    expect(flowSvg.startsWith("<svg")).toBe(true);
    expect(flowSvg).toContain("&lt;script&gt;alert(1)");
    expect(flowSvg.toLowerCase()).not.toContain("<script>");

    const seqSvg = sanitizeSvg(
      renderMermaidSvg(`
        sequenceDiagram
          actor U as User
          participant S as Server
          U->>S: POST /render
          Note over U,S: Sanitized
          S-->>U: 200 OK
      `),
    );
    expect(seqSvg).toContain("POST /render");
    expect(seqSvg).toContain("200 OK");

    const stateSvg = sanitizeSvg(
      renderMermaidSvg(`
        stateDiagram-v2
          [*] --> Idle
          Idle --> Active : start
          Active --> [*]
      `),
    );
    expect(stateSvg).toContain("Idle");
    expect(stateSvg).toContain("Active");

    const pieSvg = sanitizeSvg(
      renderMermaidSvg(`
        pie title Languages
          "TypeScript" : 80
          "Python" : 20
      `),
    );
    expect(pieSvg).toContain("Languages");
    expect(pieSvg).toContain("TypeScript (80%)");
  });

  test("rejects invalid Mermaid syntax, unclosed blocks, and complexity DoS cleanly", () => {
    expect(() => renderMermaidSvg("notAValidDiagram\n  A --> B")).toThrow(DiagramRenderError);
    expect(() => renderMermaidSvg("flowchart TD\n  subgraph Unclosed\n  A --> B")).toThrow(
      DiagramRenderError,
    );
    expect(() => renderMermaidSvg("flowchart TD\n  A[unclosed --> B")).toThrow(DiagramRenderError);
    expect(() => renderMermaidSvg("flowchart TD\n  %% only comments")).toThrow(DiagramRenderError);

    const tooManyNodes = [
      "flowchart TD",
      ...Array.from({ length: 505 }, (_, i) => `N${i}[Node ${i}]`),
    ].join("\n");
    expect(() => renderMermaidSvg(tooManyNodes)).toThrow(DiagramRenderError);
  });

  test("D2 CLI renderer supports singleflight + LRU cache, sanitizes output, enforces timeouts & kills orphan children, and rejects oversized/broken output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentx-d2-test-"));
    try {
      // 1. Valid D2 output containing hostile script tag -> sanitized + cached + singleflight deduped
      const countFile = join(dir, "hits.txt");
      const okScript = createFakeD2Script(
        dir,
        `
        echo x >> "${countFile}"
        cat >/dev/null
        sleep 0.08
        printf '<svg width="120" height="60" onload="alert(1)"><script>evil()</script><rect width="120" height="60"/><text>D2 OK</text></svg>'
        `,
      );

      let now = 1_000;
      const service = new DiagramRenderService({
        d2Command: okScript,
        d2TimeoutMs: 2_000,
        cacheTtlMs: 60_000,
        cacheMaxEntries: 2,
        now: () => now,
      });
      const dispose = service.arm();
      try {
        const [r1, r2] = await Promise.all([
          service.render("d2", "a -> b"),
          service.render("d2", "a -> b"),
        ]);
        expect(r1.svg).toContain("D2 OK");
        expect(r1.svg.toLowerCase()).not.toContain("<script");
        expect(r1.svg.toLowerCase()).not.toContain("onload");
        expect(r2.svg).toBe(r1.svg);
        // Singleflight collapsed both concurrent calls into 1 subprocess invocation
        expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

        // Cache hit
        const r3 = await service.render("d2", "a -> b");
        expect(r3.cached).toBe(true);
        expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

        // TTL expiration triggers fresh render
        now += 65_000;
        const r4 = await service.render("d2", "a -> b");
        expect(r4.cached).toBe(false);
        expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);
      } finally {
        dispose();
      }

      // 2. Timeout kills detached process group including spawned child sleep
      const childPidFile = join(dir, "child.pid");
      const hangScript = createFakeD2Script(
        dir,
        `
        cat >/dev/null
        sleep 30 &
        echo $! > "${childPidFile}"
        wait
        `,
      );
      const timeoutService = new DiagramRenderService({
        d2Command: hangScript,
        d2TimeoutMs: 180,
      });
      const disposeTimeout = timeoutService.arm();
      try {
        let caught: unknown;
        try {
          await timeoutService.render("d2", "hang -> forever");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DiagramRenderError);
        expect((caught as DiagramRenderError).status).toBe(504);

        await Bun.sleep(100);
        const childPid = Number.parseInt(readFileSync(childPidFile, "utf8").trim(), 10);
        expect(childPid).toBeGreaterThan(0);
        let childAlive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          childAlive = false;
        }
        expect(childAlive).toBe(false);
      } finally {
        disposeTimeout();
      }

      // 3. Oversized SVG output is aborted and rejected with 400
      const bigScript = createFakeD2Script(
        dir,
        `
        cat >/dev/null
        printf '<svg xmlns="http://www.w3.org/2000/svg">'
        dd if=/dev/zero bs=1024 count=20 2>/dev/null | tr '\\0' 'x'
        printf '</svg>'
        `,
      );
      const bigService = new DiagramRenderService({
        d2Command: bigScript,
        maxSvgBytes: 4096,
      });
      const disposeBig = bigService.arm();
      try {
        let caught: unknown;
        try {
          await bigService.render("d2", "big -> svg");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DiagramRenderError);
        expect((caught as DiagramRenderError).code).toBe("svg_output_too_large");
      } finally {
        disposeBig();
      }

      // 4. Non-zero exit code -> 400 with stderr detail (and NOT cached)
      const errScript = createFakeD2Script(
        dir,
        `
        cat >/dev/null
        echo "err: invalid connection on line 1" >&2
        exit 1
        `,
      );
      const errService = new DiagramRenderService({ d2Command: errScript });
      const disposeErr = errService.arm();
      try {
        let caught: unknown;
        try {
          await errService.render("d2", "bad syntax");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DiagramRenderError);
        expect((caught as DiagramRenderError).status).toBe(400);
        expect((caught as DiagramRenderError).message).toContain("invalid connection");
      } finally {
        disposeErr();
      }

      // 5. Unavailable binary -> 503 d2_command_unavailable
      const missingService = new DiagramRenderService({
        d2Command: join(dir, "definitely-missing-d2-binary"),
      });
      const disposeMissing = missingService.arm();
      try {
        let caught: unknown;
        try {
          await missingService.render("d2", "a -> b");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DiagramRenderError);
        expect((caught as DiagramRenderError).status).toBe(503);
        expect((caught as DiagramRenderError).code).toBe("d2_command_unavailable");
      } finally {
        disposeMissing();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
