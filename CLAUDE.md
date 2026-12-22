# CLAUDE.md / AGENTS.md (AgentX v2)

This repository is on branch `v2/ts-rewrite`: the full-stack TypeScript + Bun microkernel & plugin-first rewrite of AgentX.

Authoritative architecture specs:
- [docs/architecture/RFC-001-v2-architecture.md](docs/architecture/RFC-001-v2-architecture.md)
- [docs/architecture/RFC-002-v1-migration.md](docs/architecture/RFC-002-v1-migration.md)

## Commands

```bash
bun run verify       # Full local verification with check, coverage, fresh build, Chromium and mobile WebKit
bun run check        # Typecheck + Biome lint + architecture guardrails + bun test
bun run typecheck    # Strict TypeScript check (tsc --noEmit)
bun run lint         # Biome check across packages/, plugins/, scripts/
bun run lint:fix     # Biome auto-format & safe fixes
bun run guardrails   # Enforce file size limits & package boundary rules
bun run test         # Run all bun:test suites under packages/ and plugins/
bun run build:bin    # Rebuild dist/agentx with the current frontend and backend
bun run e2e          # Run desktop and mobile Chromium scenarios in parallel
```

## Mandatory Testing

For full local verification, use `bun run verify` once. It runs `bun run check` with coverage, `bun run build:bin` in an isolated directory and both browser suites. For new features use `bun run verify --feature --enforce <source-path>`, repeating `--enforce` for every feature file. The command checks incremental coverage using this run's LCOV data: **80%** for frontend UI components (`.tsx`/`.jsx`) and **90%** for all other production source files (changed executable lines for modified files; full-file lines and functions for newly added files). It compares the working tree to HEAD by default. Pass `--base <commit>` to include committed changes. See [local verification](scripts/e2e/README.md#本地完整验证).

1. **Every code change** must pass `bun run check` before completion. Run the tests that exercise the changed behavior, including any relevant suites outside `bun run check`.
2. **Every new feature** must include unit or integration tests meeting **incremental coverage thresholds**: **at least 80%** for frontend UI components (`.tsx`/`.jsx`) and **at least 90%** for all other production source files (backend, kernel, SDK, stores, hooks, helpers). For modified existing files, coverage is measured on **added/modified executable lines** against the base commit; for newly added files, both line and function coverage must meet the threshold. Run the coverage check for each affected package or plugin. Pass each feature file explicitly via `--enforce` so missing coverage fails the check.
3. **Every new feature also requires E2E coverage.** Add or extend scenarios that verify the user-visible result and key failure paths. Cover both desktop and mobile for shared features and the affected platform for platform-specific features. For CLI or API features, exercise the actual command or endpoint end to end. Rebuild with `bun run build:bin` and run `bun run e2e` for browser features.
4. **Report verification** with the commands run, results, measured coverage and E2E scenarios exercised. If a required check fails or cannot run, explain the blocker and leave the change marked unverified.

Use a `feat(scope): ...` commit for new behavior. CI also recognizes a `feat` PR title, the `feat` or `feature` label, and newly added production JS/TS files. In a registered Python E2E scenario, put `# covers: path/to/source.ts` immediately above a new or changed `assert` or Playwright `expect(...).to_...` assertion. List all relevant source paths separated by spaces. Shared features require executed assertions on both desktop and mobile. See [the CI gate instructions](scripts/e2e/README.md#ci-功能门禁) for platform-specific features and local verification.

Example coverage check for feature files (incremental against `HEAD` by default; pass `--base <commit>` after committing, or `--full` for whole-file checks). Repeat `--enforce` for additional files.

```bash
bun run scripts/check-coverage.ts --target packages/web-core \
  --enforce packages/web-core/src/components/AuthGate.tsx
```

## Architecture & Four-Layer Boundaries

```text
packages/
├── protocol/      # Host shared Zod schemas & types ONLY (no internal dependencies)
├── core/          # Self-contained Cordis-style plugin engine (depends only on protocol)
├── plugin-sdk/    # Plugin authoring SDK, DynamicPluginRouter, ProcessPool, createTestHost()
├── kernel/        # Stable core services (DB, HTTP/WS, Auth, Chat, Orchestrator, PluginHost)
├── web-core/      # React 19 + Zustand + TanStack Query + Kernel Hono RPC + UI Slot Registry
└── cli/           # Entrypoint & single-binary assembly (start / dev / plugin / mcp / migrate-v1)

plugins/           # First-party & external plugins (self-contained: schema/server/web/migrations/tests)
legacy/            # READ-ONLY archive of v1 Go + React codebase for migration reference. NEVER edit.
```

### Hard Architecture Rules (Enforced by `bun run guardrails`)
1. **Strict unidirectional DAG**:
   - `packages/protocol` must never import any `@agentx/*` package.
   - `packages/core` may only import `@agentx/protocol`.
   - `plugins/*` must NEVER import `@agentx/kernel` (use `@agentx/plugin-sdk` + `ctx.service(...)`).
   - Nothing in `packages/` or `plugins/` may import from `legacy/`.
2. **Plugin autonomy (North Star #1)**: Adding or modifying a business plugin must require ZERO edits to `@agentx/kernel` or `@agentx/protocol`. Each plugin owns its own `schema.ts`, Hono sub-router (`export type MyRoutes = typeof routes`), frontend `hc<MyRoutes>('/api/plugins/<key>')` RPC client, migrations (`p_<plugin>_*`), and tests.
3. **File size ceiling**: Keep non-test source files ideally ≤ 300 lines; hard ceiling is **450 lines** (checked by `bun run guardrails`). Split cleanly before exceeding.
4. **No `any` & strict types**: TypeScript `strict: true` + `noUncheckedIndexedAccess: true` + Biome `noExplicitAny: error`.
5. **Lifecycle discipline**: Every resource registered by a plugin (event listener, hook, HTTP route, command, runtime, timer, process pool) MUST be bound via `ctx.effect(...)` so plugin stop/reload unwinds cleanly in LIFO order. Long-running plugins MUST register `ctx.onDrain(...)`.
6. **Bun compile note (verified in M0)**: Always output `bun build --compile` binaries to `dist/` on the project filesystem (never directly into `/tmp` tmpfs on Linux, which can produce zeroed files across filesystems).

## Commit Messages

Use Conventional Commits for all commits. Never include `Co-Authored-By` lines.

```text
<type>(<scope>): <summary>
```

- `type`: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `build`, or `ci`.
- `scope`: e.g. `core`, `protocol`, `sdk`, `kernel`, `web`, `cli`, `plugin-<name>`, `architecture`, `repo`.
- Keep one complete feature or fix (code + tests) in a single commit.
