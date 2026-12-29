# Blood Builder

A standalone, zero-dependency **Visual AST Planner, Static Verifier, Code Generator, Git-Backed Versioning Engine, Build/Deploy Studio, and MCP/WebMCP Server** for the [Blood](https://github.com/anomalyco/blood) programming language.

## Features

- **Visual Workflow Studio (Light & Dark themes)** — design screens (`HTMX + Alpine.js` / `Static` / `ui.web`), pure & effectful Blood modules, `needs { ... }` effect boundaries, state machines, SQL tables (`bsqlite` / `pg`), cron/background jobs, and plugins on an interactive drag-and-connect canvas.
- **Strict Layout Separation** — `spec.json` stores canonical sorted-key architecture only; visual `{ x, y }` coordinates and collapsed state live strictly in `spec.layout.json`.
- **Static Architectural Verifier** — catches schema errors, unresolved types/callees, DAG cycles (with optional `policy.allow_fn_cycles`), effect leaks, forbidden capabilities, purity violations, transitive effect mismatches, and incomplete state machines *before* codegen.
- **Direct Blood `v0.0.26` Codegen** — emits `package.blood` (with `deps`, `test_deps`, `caps`, `grants`), qualified cross-module types, `needs { ... }` / `fails { ... }` / `requires` / `ensures`, `@derive(sql.Row)` structs, SQL migrations (`migrations/0001_init.sql`), `provide { ... }` mock scaffolds (`MemFs`, `Clock.Fixed`, `sql.sqlite.Memory`, `Tasks.Deterministic`), and HTMX + Alpine starter pages while preserving code inside `@blood-planner:begin-body` / `end-body` markers verbatim.
- **Native Git Versioning + `.ast-history/` Fallback** — path-scoped commits, branch switching, semantic graph diffs, and non-destructive rollbacks.
- **Multi-Project Workspace & Agent Coordination** — manage multiple Blood projects in one Studio instance, auto-create folders via `+ New Project`, enforce optimistic concurrency (`base_rev` → `409 Conflict`), hole leases, append-only audit logs, untracked `.ast-secrets.env` (`0600`), and optional `--token` bearer auth for remote VPS access.
- **Build & Deploy (`systemd` + `nginx`)** — serialized `blood build` queue (native, size-optimized `--opt s|z`, WebAssembly, and hot-reload `--emit dylib --state-type --export-rt`), checksummed artifact ledger, and generated `systemd` `.service` + `.timer`, `nginx` (with `/static/` offload), and SQLite backup script.
- **Built-in Blood Package Browser** — search and add official offline Blood packages (`blood pkg search`) synced with `spec.json`.
- **MCP (stdio) & WebMCP (HTTP / Browser)** — 17 shared tools accessible via `blood-builder mcp`, `GET /api/mcp/tools`, `POST /api/mcp/call`, and `navigator.modelContext`.

## Install

Requires **Node.js >= 20** (zero npm dependencies). Optionally install [Blood](https://blood-lang.org) for live `blood check` / `blood test` / `blood build`.

```sh
# From npm (once published)
npm install -g blood-builder

# Or locally from this repo
npm link
```

## Quick Start

```sh
# 1. Initialize a new Blood project
blood-builder init my_app --name my_app

# 2. Launch the Visual Studio
blood-builder serve my_app/spec.json --out my_app --port 4177

# Or run in multi-project mode with bearer token protection (for a VPS behind nginx TLS)
blood-builder serve --host 127.0.0.1 --port 4177 --token "$BLOOD_PLANNER_TOKEN"
```

## CLI Reference

```sh
blood-builder init     [dir] [--name <pkg>] [--mode manual|auto] [--example] [--no-git] [--no-codegen]
blood-builder projects [add <spec.json> [--id ID] [--out <dir>]]
blood-builder validate <spec.json> [--strict-sm] [--json]
blood-builder codegen  <spec.json> --out <dir> [--dry-run]
blood-builder slice    <spec.json> --target <mod.fn_id> [--out <dir>] [--format md|json]
blood-builder patch    <spec.json> --diff <patch.json> [--author human|agent:<name>] [--out <dir>]
blood-builder approve  <spec.json> <proposal_id> [--out <dir>]
blood-builder reject   <spec.json> <proposal_id>
blood-builder history  <spec.json> [--limit N]
blood-builder diff     <revA> <revB> [--spec <spec.json>]
blood-builder rollback <rev> [--spec <spec.json>] [--out <dir>]
blood-builder verify   <spec.json> --out <dir> [--target <mod.fn_id>] [--wasm]
blood-builder build    <spec.json> --out <dir> [--target linux-x64|wasm32-unknown] [--emit exe|dylib|ir] [--opt s|z|3]
blood-builder deploy   <spec.json> --out <dir> [--port 8080] [--domain app.example.com]
blood-builder mcp      [<spec.json>] [--out <dir>]
blood-builder serve    [<spec.json>] [--out <dir>] [--port 4177] [--host 127.0.0.1] [--token SECRET]
```

## Token & Speed Benchmark

Measured directly on a 3-module Blood Budget App (`budget`, `analytics`, `ledger`, 9 functions) using `blood-builder slice` (`~4 chars ≈ 1 token` estimate):

| Context sent to an AI agent | Chars | Est. Tokens | Reduction |
|---|---:|---:|---:|
| Active `.blood` source only (4 files) | 6,504 | ~1,626 | baseline |
| Active `.blood` source + tests (7 files) | 10,569 | ~2,643 | — |
| Blood's full `SKILL.md` | 17,948 | ~4,487 | baseline |
| Blood Builder `AGENT_GUIDE.md` | 7,120 | ~1,780 | **~60% smaller** |
| **Average `blood-builder slice` (per fn)** | **1,320** | **~330** | **~80% smaller** vs src only (**~88%** vs src + tests) |
| Smallest / largest slice | 876–1,791 | ~219–448 | **72–87% smaller** vs src only |

Because a `slice` only bundles the target function, its referenced types, direct callee signatures (no bodies), invariants, and module policy, context size stays roughly **~250–600 tokens** even as the codebase grows to dozens of modules. *(Note: versus an agent already using `blood map` / `blood show`, real-world savings come mainly from bundling everything in one call and avoiding failed architecture/effect retries. For tiny 1-file scripts, direct `blood run` is faster.)*

## Connect AI Agents (MCP)

```json
{
  "mcpServers": {
    "blood-builder": {
      "command": "blood-builder",
      "args": ["mcp"]
    }
  }
}
```

HTTP/browser agents can inspect `GET /api/agent/guide` and `GET /api/mcp/tools`, and invoke tools via `POST /api/mcp/call`.

## Development & Publishing to npm

```sh
# Run test suite (30 tests, ~700 ms)
npm test

# Build publishable tarball into ./dist
npm run pack:npm

# Publish to npm (when logged in via `npm login`)
npm publish
```

## License

MIT — see [LICENSE](LICENSE).
