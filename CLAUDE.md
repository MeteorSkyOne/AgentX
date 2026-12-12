# CLAUDE.md / AGENTS.md (AgentX v2)

This repository is on branch `v2/ts-rewrite`: the full-stack TypeScript + Bun microkernel & plugin-first rewrite of AgentX.

Authoritative architecture specs:
- [docs/architecture/RFC-001-v2-architecture.md](docs/architecture/RFC-001-v2-architecture.md)
- [docs/architecture/RFC-002-v1-migration.md](docs/architecture/RFC-002-v1-migration.md)

## Commands

```bash
bun run check        # Full gate: typecheck + biome lint + architecture guardrails + bun test
bun run typecheck    # Strict TypeScript check (tsc --noEmit)
bun run lint         # Biome check across packages/, plugins/, scripts/
bun run lint:fix     # Biome auto-format & safe fixes
bun run guardrails   # Enforce file size limits & package boundary rules
bun run test         # Run all bun:test suites under packages/ and plugins/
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
