# Blood AST Planner — Agent Guide

This guide gives any connected AI agent (CLI, HTTP bridge, or swarm worker) the exact **verified Blood `v0.0.26` syntax** and **AST Planner workflow rules** so you never have to guess syntax or corrupt architectural contracts.

## 1. Verified Blood Syntax Cheatsheet (`v0.0.26`)

Verified directly against this repository (`skills/blood/SKILL.md`, `docs/guide/*.md`, `docs/guide/examples_tests.blood`):

- **Modules & namespaces:** NO `import` statement! Declare `namespace a.b` and reference items via qualified dot paths (`std.sys.Fs`, `pkg.mod.item`) or bare `@prelude` names (`Vec`, `Option`, `Result`, `Map`, `Set`, `Box`, `Ordering`, `NotFound`, `Eq`, `Show`).
- **Comments & semicolons:** Use `//` and `///` only (`/* */` is refused). Omit trailing semicolons `;`.
- **Visibility:** Always mark exported items/fields `pub`, and hidden items/fields `priv`.
- **Structs & enums:**
  ```blood
  @derive(Eq, Show)
  pub struct OrderLine {
      sku: str,
      qty: u64 = 1,
      unit_cents: u64,
  }

  @derive(Copy, Eq, Show)
  pub enum PricingError {
      InvalidQuantity,
      DiscountTooHigh { max_bps: u64 },
  }
  ```
- **Function signatures (`needs` / `fails` come AFTER `-> ReturnType`):**
  ```blood
  pub fn apply_discount(total_cents: u64, bps: u64) -> u64 fails { PricingError } requires bps <= 10_000 ensures { r => r <= total_cents } {
      // @blood-planner:begin-body:pricing.apply_discount
      let discount = (total_cents * bps) / 10_000
      total_cents - discount
      // @blood-planner:end-body:pricing.apply_discount
  }
  ```
- **Effects & `provide { ... }` mock handlers:**
  ```blood
  pub fn read_tax_rate(path: str) -> u64 needs { std.sys.Fs } fails { std.sys.IoError, std.Malformed } {
      let text = std.sys.Fs.read_text(path)?
      std.num.parse_u64(text.trim()) ?? 0
  }

  test "reads tax rate from memory fs" {
      provide { std.sys.MemFs } {
          std.sys.write_text("tax.txt", "825\n")?
          assert read_tax_rate("tax.txt")? == 825
      }
  }
  ```
- **Property tests (`std.Tape` & `pkg/verify`):**
  ```blood
  test "discount never exceeds subtotal" (seed: u64, mut random: std.Tape) {
      let subtotal = random.pick(1_000_000)
      let bps = random.pick(10_001)
      let out = apply_discount(subtotal, bps) catch { _ => 0 }
      assert out <= subtotal
  }
  ```
- **Package manifest (`package.blood`):**
  ```blood
  Package {
      name: "order_pricing"
      src: "src"
      caps: [.Fs, .Db]
      test_caps: [.Fs, .Db]
  }
  ```
- **Verified CLI commands:**
  - `blood check [PATH|SYM...]` — typecheck & ownership check
  - `blood test [TARGET...] [-k TEXT] [--seed N]` — run tests (exits `2` when 0 tests match)
  - `blood build --target wasm32-unknown -o out.wasm` — WebAssembly build (requires `wasm-ld`; aliases `wasm32`, `wasi`/`wasip1`)

## 2. Strict Workflow Rules

1. **Never edit generated structural signatures directly.** Always propose architectural changes via `blood-planner patch` (or `POST /api/spec/patch`) with `--author agent:<your-name>`.
2. **Never touch `spec.layout.json`.** Node coordinates belong strictly to the visual UI.
3. **Only write implementation code inside markers:**
   ```blood
   // @blood-planner:begin-body:<module.fn_id>
   // ... your Blood body here ...
   // @blood-planner:end-body:<module.fn_id>
   ```
4. **Always read a slice before filling a hole.** Use `slice` / `GET /api/slice/:fn_id` to minimize token usage and stay strictly within the function's contract and effect bounds.
5. **Respect `approval_mode`:**
   - In `manual` mode, your patch queues as `awaiting_approval` until a human approves it.
   - In `auto` mode, your patch auto-commits & regenerates **only if** static validation passes with zero errors (cycles, effect leaks, purity violations, unresolved references).
6. **Never invent nonexistent stdlib helpers.** Remember Blood has no `import`, no `todo()`, no `let mut`, no `as` casts (use `.to_u64()`), and no `+` on `str` (use `"$a$b"` or `.push()`).
7. **Always verify before finishing.** Run `verify` / `POST /api/hole/:fn_id` and confirm diagnostics are clean.

## 3. Example Payloads

### Propose a Graph Edit (`POST /api/spec/patch` or `patch --diff file.json`)
```json
{
  "author": "agent:planner",
  "summary": "Add pure loyalty bonus calculator",
  "ops": [
    {
      "op": "add_function",
      "module_id": "pricing",
      "function": {
        "id": "loyalty_bonus",
        "name": "loyalty_bonus",
        "visibility": "pub",
        "params": [{ "name": "subtotal_cents", "type": "u64" }],
        "returns": "u64",
        "doc": "Compute 1% loyalty points from subtotal in cents.",
        "needs": [],
        "depends_on": [],
        "invariants": ["post: r <= subtotal_cents"],
        "impl_mode": "hole",
        "is_pure": true,
        "status": "planned"
      }
    }
  ]
}
```

### Read a Minimal Function Slice
- CLI: `blood-planner slice spec.json --target pricing.compute_total --out ./generated --format md`
- HTTP: `GET http://127.0.0.1:4177/api/slice/pricing.compute_total`

### Submit an Implementation Body
- HTTP:
  ```json
  POST /api/hole/pricing.loyalty_bonus
  {
    "body": "subtotal_cents / 100",
    "verify": true
  }
  ```

### Query Graph History & Semantic Diff
- CLI: `blood-planner history spec.json --json`
- CLI: `blood-planner diff HEAD~1 HEAD --spec spec.json --json`
- HTTP: `GET /api/history`
- HTTP: `GET /api/diff?from=<revA>&to=<revB>`
- HTTP: `POST /api/rollback` with `{ "rev": "<rev>", "author": "agent:guardian" }`

## 4. Production Coordination, Database, MCP & WebMCP

- **Database apps (`project.database` + `tables[]`):**
  - Default low-resource engine: `"sqlite"` (pure-Blood `bsqlite` / `sql.sqlite`, zero daemon overhead).
  - Codegen emits `@derive(sql.Row)` structs, `migrations/0001_init.sql`, and test scaffolds using `provide { std.sys.Clock.Live, sql.sqlite.Memory }`.
  - Optional `"postgres"` uses `pkg/pg` (note: pre-alpha unaudited TLS/SCRAM).
- **Optimistic concurrency:** Always read `base_rev` from `GET /api/spec` (or `get_spec` MCP tool) and pass it in `patch_spec` / `POST /api/spec/patch`. Stale writes return `409 Conflict` so parallel agents can rebase safely.
- **Hole leases:** Call `POST /api/lease/:fn_id` (or MCP `acquire_lease`) with `{ "owner": "agent:<name>" }` before filling a hole, and release when done.
- **MCP (stdio):** Run `blood-planner mcp` (uses `~/.blood-planner/projects.json` or a direct `<spec.json>` argument).
- **WebMCP (HTTP / browser):**
  - `GET /api/mcp/tools` — tool manifest (`webmcp/1.0`)
  - `POST /api/mcp/call` — invoke any tool (`{ "name": "...", "arguments": { ... } }`)
- **Remote VPS Auth:** When started with `--token <secret>` (or `BLOOD_PLANNER_TOKEN`), pass `Authorization: Bearer <secret>` on all `/api/*` requests.
- **Build & Deploy:** `blood-planner build` runs a serialized queue producing checksummed artifacts under `.ast-artifacts/`; `blood-planner deploy` emits `systemd` (with `ReadWritePaths` for SQLite WAL), `nginx`, and a SQLite backup script alongside untracked `.ast-secrets.env` (`0600`).
