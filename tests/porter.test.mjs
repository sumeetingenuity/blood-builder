import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject } from '../src/initializer.mjs';
import { portProject } from '../src/porter.mjs';
import { MCP_TOOLS } from '../src/mcp.mjs';

describe('porter: deterministic cross-language skeleton port', () => {
  it('ports a Blood spec to Rust & Go with bottom-up queue and extracted marker bodies', () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'bb-port-src-'));
    const goDir = mkdtempSync(join(tmpdir(), 'bb-port-go-'));
    const rsDir = mkdtempSync(join(tmpdir(), 'bb-port-rs-'));
    try {
      initProject(srcDir, { name: 'billing', example: true, git: false, codegen: true });

      // Put a recognizable custom marker body in src/pricing.blood
      const pricingPath = join(srcDir, 'src/pricing.blood');
      const updated = readFileSync(pricingPath, 'utf8').replace(
        '// @blood-planner:end-body:pricing.apply_discount',
        '    subtotal_cents // custom-marker-body-123\n// @blood-planner:end-body:pricing.apply_discount'
      );
      writeFileSync(pricingPath, updated, 'utf8');

      // Port Blood -> Go
      const goPlan = portProject(join(srcDir, 'spec.json'), { toLanguage: 'go', outDir: goDir });
      assert.equal(goPlan.from_language, 'blood');
      assert.equal(goPlan.to_language, 'go');
      assert.ok(existsSync(join(goDir, 'go.mod')));
      assert.ok(existsSync(join(goDir, 'internal/pricing/pricing.go')));
      assert.ok(existsSync(join(goDir, 'port_queue.json')));
      assert.ok(existsSync(join(goDir, 'PORT_PLAN.md')));
      assert.ok(existsSync(join(goDir, 'spec.layout.json')));

      // Pure leaves appear before callers in bottom-up queue
      const evalIdx = goPlan.queue.findIndex((q) => q.fn_id === 'pricing.apply_discount');
      const callerIdx = goPlan.queue.findIndex((q) => q.fn_id === 'pricing.build_quote');
      assert.ok(evalIdx !== -1 && callerIdx !== -1 && evalIdx < callerIdx);
      assert.match(goPlan.queue[evalIdx].source_body, /custom-marker-body-123/);

      // Port Blood -> Rust
      const rsPlan = portProject(join(srcDir, 'spec.json'), { toLanguage: 'rust', outDir: rsDir });
      assert.equal(rsPlan.to_language, 'rust');
      assert.ok(existsSync(join(rsDir, 'Cargo.toml')));
      assert.ok(existsSync(join(rsDir, 'src/lib.rs')));
      assert.ok(existsSync(join(rsDir, 'src/pricing.rs')));
      assert.ok(rsPlan.queue.every((q) => q.slice_est_tokens > 0));

      // Verify MCP tool is registered
      assert.ok(MCP_TOOLS.some((t) => t.name === 'port_project'));
    } finally {
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(goDir, { recursive: true, force: true });
      rmSync(rsDir, { recursive: true, force: true });
    }
  });
});
