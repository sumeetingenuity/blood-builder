# Blood Builder

[![npm version](https://img.shields.io/npm/v/blood-builder?color=ef4444)](https://www.npmjs.com/package/blood-builder)
[![CI](https://github.com/sumeetingenuity/blood-builder/actions/workflows/ci.yml/badge.svg)](https://github.com/sumeetingenuity/blood-builder/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-34d399.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-38bdf8.svg)](package.json)

A standalone, zero-dependency **Visual AST Planner, Static Effect Verifier, Code Generator, Git-Backed Versioning Studio, Build/Deploy Manager, and MCP/WebMCP Server** for the [Blood](https://github.com/anomalyco/blood) programming language — now with opt-in **Go** and **Rust** targets bringing Blood-style effect boundaries to Go and Rust codebases.

![Blood Builder demo — visual AST canvas, marker-preserved code, effect leak blocker, semantic diff review cards, Git history, and token benchmark](https://raw.githubusercontent.com/sumeetingenuity/blood-builder/main/assets/demo.gif)

## Quickstart

Requires **Node.js >= 20** (zero npm dependencies).

```sh
# Initialize a new Blood project (or pass --lang go / --lang rust) and launch the Visual Studio
npx blood-builder init my_app --name my_app && npx blood-builder serve my_app/spec.json --out my_app --port 4177
```

Or install globally:

```sh
npm install -g blood-builder
```

## Why Developers Use It

- **Visual Studio (Light & Dark)** — design screens (`HTMX + Alpine.js` / `Static` / `ui.web`), pure & effectful Blood modules, `needs { ... }` effect boundaries, state machines, SQL tables (`bsqlite` / `pg`), cron/background jobs, and plugins on an interactive drag-and-connect canvas.
- **Strict Layout Separation** — `spec.json` stores canonical sorted-key architecture only; visual `{ x, y }` coordinates live strictly in `spec.layout.json`, so dragging cards never dirties Git diffs.
- **Static Architectural Verifier** — catches schema errors, unresolved types/callees, DAG cycles (with optional `policy.allow_fn_cycles`), forbidden capabilities, purity violations, transitive effect mismatches, and incomplete state machines *before* codegen.
- **Direct Blood `v0.0.26` Codegen** — emits `package.blood` (`deps`, `test_deps`, `caps`, `grants`), qualified cross-module types, `needs { ... }` / `fails { ... }` / `requires` / `ensures`, `@derive(sql.Row)` structs, SQL migrations, `provide { ... }` mock scaffolds (`MemFs`, `Clock.Fixed`, `sql.sqlite.Memory`, `Tasks.Deterministic`), and HTMX + Alpine starter pages while preserving code inside `@blood-planner:begin-body` / `end-body` markers verbatim.
- **Ask First & Auto-Apply Reviews + Git History** — queue AI agent patches behind semantic diff cards before committing; native Git commits, branch switching, semantic graph diffs, and non-destructive rollbacks (with `.ast-history/` fallback outside Git repos).
- **Multi-Language Targets (`blood` | `go` | `rust`)** — Blood `v0.0.26` is the default first-class target. Opt in via `--lang go` or `--lang rust` (or the `+ New Project` modal dropdown) for `go.mod` / `Cargo.toml` codegen, marker-preserved bodies, pure-module I/O leak guards, curated offline library/crate catalogs, `go vet`/`go test` & `cargo check`/`cargo test` verification, and cross-OS target builds (`linux`, `darwin`, `windows`, `wasm32`).
- **Build & Deploy (`systemd` + `nginx`)** — serialized build queue (native, `--opt s|z`, `wasm32-unknown`, hot-reload `--emit dylib`), checksummed artifact ledger, and generated `systemd` `.service`/`.timer`, `nginx` (`/static/` offload), and SQLite backup configs.
- **18 Built-in MCP / WebMCP Tools** — wire up Claude, Codex, Cursor, or browser agents via `blood-builder mcp`, `GET /api/mcp/tools`, `POST /api/mcp/call`, and `navigator.modelContext` (including `port_project`).

## Measured Token Benchmark

Measured directly on a 3-module Blood Budget App (`budget`, `analytics`, `ledger`, 9 functions) using `blood-builder slice` (`~4 chars ≈ 1 token` estimate):

| Context sent to an AI agent | Chars | Est. Tokens | Reduction |
|---|---:|---:|---:|
| Active `.blood` source only (4 files) | 6,504 | ~1,626 | baseline |
| Active `.blood` source + tests (7 files) | 10,569 | ~2,643 | — |
| Blood's full `SKILL.md` | 17,948 | ~4,487 | baseline |
| Blood Builder `AGENT_GUIDE.md` | 7,120 | ~1,780 | **~60% smaller** |
| **Average `blood-builder slice` (per fn)** | **1,320** | **~330** | **~80% smaller** vs src only (**~88%** vs src + tests) |

*(Vs an agent already using `blood map` / `blood show`, the main win is bundling contract + referenced types + callee signatures + invariants + module policy in one call and avoiding failed effect/architecture retries. For tiny 1-file scripts, direct `blood run` is faster.)*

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

## CLI Reference

```sh
blood-builder init     [dir] [--name <pkg>] [--lang blood|go|rust] [--mode manual|auto] [--example] [--no-git] [--no-codegen]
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
blood-builder port     <spec.json> --to <blood|go|rust> --out <new_dir> [--src <old_dir>] [--json]
blood-builder mcp      [<spec.json>] [--out <dir>]
blood-builder serve    [<spec.json>] [--out <dir>] [--port 4177] [--host 127.0.0.1] [--token SECRET]
```

## Security & Provenance

- **Zero runtime npm dependencies** — inspect the full source in [`src/`](src/) and [`bin/blood-builder.mjs`](bin/blood-builder.mjs).
- **CI & verifiable publishing** — tests run on Node 20 & 22 via [`.github/workflows/ci.yml`](.github/workflows/ci.yml), and tagged releases (`v*`) publish via [`.github/workflows/publish.yml`](.github/workflows/publish.yml) using `npm publish --provenance --access public`.
- **Untracked local secrets** — `.ast-secrets.env` (`0600`) and optional `--token` bearer auth for remote VPS access behind TLS.

## Development

```sh
npm test                  # 34 tests (~770 ms, incl. Go vet/test & Rust codegen)
npm run validate:example  # Validate bundled order_pricing spec
npm run pack:npm          # Build publishable tarball into ./dist
```

## License

MIT — see [LICENSE](LICENSE).
