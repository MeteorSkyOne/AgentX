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

  test("P1 #3 (R1) & P2 #4 (R2): sequenceDiagram preserves exact participants/arrows (all 8 heads), non-overlapping nested frames, and stateDiagram separates start/end", async () => {
    const seqBasic = renderMermaidSvg(`
      sequenceDiagram
        Alice->>Bob: request
        Bob-->>Alice: response
    `);
    const basicParticipants = Array.from(seqBasic.matchAll(/data-participant-id="([^"]+)"/g)).map(
      (m) => m[1],
    );
    expect(basicParticipants).toEqual(["Alice", "Bob"]);
    expect(seqBasic).toContain('data-seq-from="Alice" data-seq-to="Bob" data-seq-dashed="false"');
    expect(seqBasic).toContain('data-seq-from="Bob" data-seq-to="Alice" data-seq-dashed="true"');

    const seqHyphen = renderMermaidSvg(`
      sequenceDiagram
        web-client->>api-server: GET
        api-server-->>web-client: 200
    `);
    const hyphenParticipants = Array.from(seqHyphen.matchAll(/data-participant-id="([^"]+)"/g)).map(
      (m) => m[1],
    );
    expect(hyphenParticipants).toEqual(["web-client", "api-server"]);
    expect(seqHyphen).toContain(
      'data-seq-from="api-server" data-seq-to="web-client" data-seq-dashed="true"',
    );

    const seqAlt = renderMermaidSvg(`
      sequenceDiagram
        alt valid
          Alice->>Bob: request
        else invalid
          Bob-->>Alice: response
        end
    `);
    expect(seqAlt).not.toBe(seqBasic);
    expect(seqAlt).toContain('data-sequence-frame="alt"');
    expect(seqAlt).toContain("[valid]");
    expect(seqAlt).toContain("[else invalid]");

    expect(() =>
      renderMermaidSvg(`
        sequenceDiagram
          loop retry
            Alice->>Bob: ping
          else nope
            Bob-->>Alice: pong
          end
      `),
    ).toThrow(DiagramRenderError);

    const stateSvg = renderMermaidSvg(`
      stateDiagram-v2
        [*] --> Idle
        Idle --> Running : start
        Running --> [*]
    `);
    expect(stateSvg).toContain('data-node-id="__start__"');
    expect(stateSvg).toContain('data-node-id="__end__"');
    expect(stateSvg).not.toContain("__start_end__");

    // P2 #4 (R2): All 8 sequence arrows produce 8 visually & structurally distinct sanitized SVGs
    const allArrows = ["->>", "->", "-x", "-)", "-->>", "-->", "--x", "--)"] as const;
    const arrowSvgs = allArrows.map((op) =>
      sanitizeSvg(renderMermaidSvg(`sequenceDiagram\n  Alice${op}Bob: ping`)),
    );
    expect(new Set(arrowSvgs).size).toBe(allArrows.length);
    expect(arrowSvgs[0]).toContain('marker-end="url(#dgm-seq-arrow)"');
    expect(arrowSvgs[1]).not.toContain("marker-end=");
    expect(arrowSvgs[2]).toContain('marker-end="url(#dgm-seq-cross)"');
    expect(arrowSvgs[3]).toContain('marker-end="url(#dgm-seq-async)"');
    expect(arrowSvgs[4]).toContain('stroke-dasharray="6 4"');
    expect(arrowSvgs[5]).toContain('stroke-dasharray="6 4"');
    expect(arrowSvgs[5]).not.toContain("marker-end=");
    expect(arrowSvgs[6]).toContain('marker-end="url(#dgm-seq-cross)"');
    expect(arrowSvgs[7]).toContain('marker-end="url(#dgm-seq-async)"');

    // P2 #4 (R2): Nested control blocks (loop > alt/else) reserve distinct vertical rows without overlapping headers
    const nestedSvg = sanitizeSvg(
      renderMermaidSvg(`
        sequenceDiagram
          loop retry
            alt valid
              A->>B: send
            else invalid
              B-->>A: reject
            end
          end
      `),
    );
    const extractTextY = (label: string): number => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = new RegExp(`<text[^>]*\\by="([0-9.]+)"[^>]*>${escaped}</text>`).exec(nestedSvg);
      expect(m?.[1]).toBeDefined();
      return Number(m?.[1]);
    };
    const loopY = extractTextY("loop");
    const retryY = extractTextY("[retry]");
    const altY = extractTextY("alt");
    const validY = extractTextY("[valid]");
    const elseY = extractTextY("[else invalid]");
    expect(loopY).toBe(retryY);
    expect(altY).toBe(validY);
    // Inner alt header must sit strictly below outer loop header (>= 20px badge height separation)
    expect(altY - loopY).toBeGreaterThanOrEqual(24);
    expect(elseY - altY).toBeGreaterThanOrEqual(40);

    // P2 #2 (R3): Participant names starting with directive keywords (activate*, title-*, etc.)
    // must NOT be silently dropped as directives, while real directives remain accepted.
    for (const participantName of [
      "notification-service",
      "activateService",
      "title-service",
      "deactivate-worker",
      "autonumber_svc",
    ]) {
      const svg = sanitizeSvg(
        renderMermaidSvg(`
          sequenceDiagram
            autonumber
            title: Flow for ${participantName}
            participant ${participantName}
            participant API
            activate ${participantName}
            ${participantName}->>API: request
            API-->>${participantName}: response
            deactivate ${participantName}
        `),
      );
      const msgs = Array.from(svg.matchAll(/data-seq-from="([^"]+)" data-seq-to="([^"]+)"/g)).map(
        (m) => `${m[1]}->${m[2]}`,
      );
      expect(msgs).toEqual([`${participantName}->API`, `API->${participantName}`]);
    }

    // P2 #1 (R2): Mermaid label with XML-illegal control char is rejected end-to-end by DiagramRenderService
    const renderSvc = new DiagramRenderService();
    const disposeSvc = renderSvc.arm();
    try {
      let caught: unknown;
      try {
        await renderSvc.render("mermaid", 'flowchart TD\n  A["bad\u0007bell"] --> B');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DiagramRenderError);
      expect((caught as DiagramRenderError).status).toBe(400);
      expect((caught as DiagramRenderError).code).toBe("invalid_svg_xml");
    } finally {
      disposeSvc();
    }
  });

  test("P1 #4 & P2 #2 (R1): flowchart scanning stays O(n) without blocking event loop, enforces ID/label bounds, and supports semicolons & subgraphs", async () => {
    const semiSvg = sanitizeSvg(renderMermaidSvg("graph TD; A-->B; B-->C"));
    expect(semiSvg).toContain('data-node-id="A"');
    expect(semiSvg).toContain('data-node-id="B"');
    expect(semiSvg).toContain('data-node-id="C"');

    const sgSvg = sanitizeSvg(
      renderMermaidSvg(`
        flowchart LR
          subgraph core [Core Layer]
            K[Kernel] --> E[Engine]
          end
          E --> P[Plugin]
      `),
    );
    expect(sgSvg).toContain('data-subgraph-id="core"');
    expect(sgSvg).toContain("Core Layer");

    const timerStart = performance.now();
    let timerDriftMs = 0;
    const timerPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerDriftMs = performance.now() - timerStart;
        resolve();
      }, 15);
    });

    const hugeId = "A".repeat(64_000);
    const t0 = performance.now();
    expect(() => renderMermaidSvg(`flowchart TD\n  ${hugeId} --> B`)).toThrow(DiagramRenderError);
    expect(() => renderMermaidSvg(`flowchart TD\n  A["${"X".repeat(1000)}"] --> B`)).toThrow(
      DiagramRenderError,
    );
    const longChain = Array.from({ length: 25 }, (_, i) => `Node_${i}[Label ${i}]`).join(" --> ");
    const chainSvg = renderMermaidSvg(`flowchart LR\n  ${longChain}`);
    expect(chainSvg).toContain('data-node-id="Node_24"');
    const elapsedMs = performance.now() - t0;

    await timerPromise;
    expect(elapsedMs).toBeLessThan(80);
    expect(timerDriftMs).toBeLessThan(120);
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

      // 6. Singleflight caller abort: aborting 1 of 2 callers keeps caller 2 alive;
      //    aborting ALL callers terminates the D2 subprocess immediately; XML prolog accepted.
      const abortPidFile = join(dir, "abort-child.pid");
      const prologSlowScript = createFakeD2Script(
        dir,
        `
        cat >/dev/null
        sleep 0.15
        printf '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"><text>prolog-ok</text></svg>'
        `,
      );
      const prologService = new DiagramRenderService({
        d2Command: prologSlowScript,
        d2TimeoutMs: 5_000,
      });
      const disposeProlog = prologService.arm();
      try {
        const c1 = new AbortController();
        const c2 = new AbortController();
        const p1 = prologService.render("d2", "shared -> abort", c1.signal);
        const p2 = prologService.render("d2", "shared -> abort", c2.signal);
        c1.abort();
        let err1: unknown;
        try {
          await p1;
        } catch (err) {
          err1 = err;
        }
        expect(err1).toBeInstanceOf(DiagramRenderError);
        expect((err1 as DiagramRenderError).code).toBe("render_aborted");
        const res2 = await p2;
        expect(res2.svg).toContain("prolog-ok");
      } finally {
        disposeProlog();
      }

      const abortHangScript = createFakeD2Script(
        dir,
        `
        cat >/dev/null
        sleep 30 &
        echo $! > "${abortPidFile}"
        wait
        `,
      );
      const abortAllService = new DiagramRenderService({
        d2Command: abortHangScript,
        d2TimeoutMs: 10_000,
      });
      const disposeAbortAll = abortAllService.arm();
      try {
        const ac = new AbortController();
        const pending = abortAllService.render("d2", "abort -> all", ac.signal);
        await Bun.sleep(100);
        ac.abort();
        let caught: unknown;
        try {
          await pending;
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DiagramRenderError);
        expect((caught as DiagramRenderError).code).toBe("render_aborted");
        await Bun.sleep(120);
        const pid = Number.parseInt(readFileSync(abortPidFile, "utf8").trim(), 10);
        expect(pid).toBeGreaterThan(0);
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      } finally {
        disposeAbortAll();
      }

      // 7. P2 #1 (R3/R4): Invalid XML from D2 CLI (duplicate/glued/unquoted/unescaped-'<' attrs)
      // is rejected 400 on every call and NEVER cached; valid quoted '>' attribute succeeds and caches
      const badXmlPayloads = [
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" width="6"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5"height="6"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width=5/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><text title="A < B">Hello</text></svg>',
      ];
      for (const [idx, payload] of badXmlPayloads.entries()) {
        const badScript = createFakeD2Script(
          dir,
          `
          cat >/dev/null
          printf '%s' '${payload}'
          `,
        );
        const badService = new DiagramRenderService({ d2Command: badScript });
        const disposeBad = badService.arm();
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            let caught: unknown;
            try {
              await badService.render("d2", `bad_${idx} -> attr`);
            } catch (err) {
              caught = err;
            }
            expect(caught).toBeInstanceOf(DiagramRenderError);
            expect((caught as DiagramRenderError).status).toBe(400);
            expect((caught as DiagramRenderError).code).toBe("invalid_svg_xml");
          }
        } finally {
          disposeBad();
        }
      }

      const validGtScript = createFakeD2Script(
        dir,
        `
        cat >/dev/null
        printf '%s' '<svg xmlns="http://www.w3.org/2000/svg"><text title="A > B">Hello</text></svg>'
        `,
      );
      const validGtService = new DiagramRenderService({ d2Command: validGtScript });
      const disposeValidGt = validGtService.arm();
      try {
        const first = await validGtService.render("d2", "gt -> ok");
        const second = await validGtService.render("d2", "gt -> ok");
        expect(first.cached).toBe(false);
        expect(second.cached).toBe(true);
        expect(first.svg).toContain("Hello");
      } finally {
        disposeValidGt();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
