import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject } from '../src/initializer.mjs';
import { generateCode } from '../src/codegen.mjs';
import { verifySpec } from '../src/verifier.mjs';
import { searchCatalog } from '../src/catalog.mjs';
import { renderGoMod } from '../src/codegen_go.mjs';

describe('Rust target & multi-language plugin catalogs', () => {
  it('scaffolds Cargo.toml, src/lib.rs, module .rs files, and preserves marker bodies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-rust-'));
    try {
      const res = initProject(dir, {
        name: 'order_pricing_rs',
        language: 'rust',
        example: true,
        git: false,
        codegen: true
      });
      assert.equal(res.name, 'order_pricing_rs');
      assert.ok(existsSync(join(dir, 'Cargo.toml')));
      assert.ok(existsSync(join(dir, 'src/lib.rs')));
      assert.ok(existsSync(join(dir, 'src/pricing.rs')));
      assert.ok(existsSync(join(dir, 'src/storage.rs')));

      const cargoToml = readFileSync(join(dir, 'Cargo.toml'), 'utf8');
      assert.match(cargoToml, /name = "order-pricing-rs"/);
      assert.match(cargoToml, /edition = "2021"/);

      const libRs = readFileSync(join(dir, 'src/lib.rs'), 'utf8');
      assert.match(libRs, /pub mod pricing;/);
      assert.match(libRs, /pub mod storage;/);

      const pricingRs = readFileSync(join(dir, 'src/pricing.rs'), 'utf8');
      assert.match(pricingRs, /Pure module: zero external I\/O/);
      assert.match(pricingRs, /@blood-planner:begin-body:pricing\.apply_discount/);
      assert.match(pricingRs, /#\[cfg\(test\)\]/);

      // Preserve safe custom body across regen
      const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
      const edited = pricingRs.replace('Ok(0)', '// custom rust logic preserved\n    Ok(_subtotal_cents)');
      writeFileSync(join(dir, 'src/pricing.rs'), edited, 'utf8');
      const cg1 = generateCode(spec, dir);
      assert.equal(cg1.purity_violations.length, 0);
      assert.match(readFileSync(join(dir, 'src/pricing.rs'), 'utf8'), /custom rust logic preserved/);

      // Verify succeeds (runs cargo check/test if installed, otherwise codegen_only)
      const v1 = verifySpec(join(dir, 'spec.json'), dir);
      assert.equal(v1.ok, true);
      assert.equal(v1.language, 'rust');

      // Forbidden I/O token in pure Rust module must be flagged
      const dirty = readFileSync(join(dir, 'src/pricing.rs'), 'utf8').replace(
        'Ok(_subtotal_cents)',
        'let _ = std::fs::read_to_string("secret.env");\n    Ok(_subtotal_cents)'
      );
      writeFileSync(join(dir, 'src/pricing.rs'), dirty, 'utf8');
      const v2 = verifySpec(join(dir, 'spec.json'), dir);
      assert.equal(v2.ok, false);
      assert.equal(v2.stage, 'purity_scan');
      assert.equal(v2.diagnostics[0].token, 'std::fs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits Go require() block and serves curated Go & Rust plugin catalogs', () => {
    const goMod = renderGoMod({
      project: { name: 'pulsewatch', language: 'go' },
      dependencies: [
        { name: 'github.com/gin-gonic/gin', tag: 'v1.10.0', source: '.Blood' },
        { name: 'modernc.org/sqlite', version: '1.33.1', source: '.Blood' }
      ]
    });
    assert.match(goMod, /require \(/);
    assert.match(goMod, /github\.com\/gin-gonic\/gin v1\.10\.0/);
    assert.match(goMod, /modernc\.org\/sqlite v1\.33\.1/);

    const goSqlite = searchCatalog('go', 'sqlite');
    assert.ok(goSqlite.some((p) => p.name === 'modernc.org/sqlite'));

    const rustAxum = searchCatalog('rust', 'axum');
    assert.ok(rustAxum.some((p) => p.name === 'axum'));
  });
});
