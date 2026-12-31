import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { initProject } from '../src/initializer.mjs';
import { generateCode } from '../src/codegen.mjs';
import { verifySpec } from '../src/verifier.mjs';

function hasGo() {
  return spawnSync('which', ['go'], { encoding: 'utf8' }).status === 0;
}

describe('Go target codegen & verification', () => {
  it('scaffolds go.mod, internal packages, test stubs, and passes go vet / go test', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-go-'));
    try {
      const res = initProject(dir, {
        name: 'order_pricing_go',
        language: 'go',
        example: true,
        git: false,
        codegen: true
      });
      assert.equal(res.name, 'order_pricing_go');
      assert.ok(existsSync(join(dir, 'go.mod')));
      assert.ok(existsSync(join(dir, 'internal/pricing/pricing.go')));
      assert.ok(existsSync(join(dir, 'internal/pricing/pricing_test.go')));
      assert.ok(existsSync(join(dir, 'internal/storage/storage.go')));

      const goMod = readFileSync(join(dir, 'go.mod'), 'utf8');
      assert.match(goMod, /module order_pricing_go/);
      assert.match(goMod, /go 1\.22/);

      const pricingGo = readFileSync(join(dir, 'internal/pricing/pricing.go'), 'utf8');
      assert.match(pricingGo, /Pure module: zero external I\/O/);
      assert.match(pricingGo, /@blood-planner:begin-body:pricing\.apply_discount/);

      const verify = verifySpec(join(dir, 'spec.json'), dir);
      assert.equal(verify.ok, true, JSON.stringify(verify.diagnostics));
      assert.equal(verify.language, 'go');
      if (hasGo()) {
        assert.equal(verify.go_available, true);
        assert.equal(verify.stage, 'go_test');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves handwritten Go marker bodies and flags forbidden I/O in pure modules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-go-pure-'));
    try {
      initProject(dir, {
        name: 'pure_check_go',
        language: 'go',
        example: true,
        git: false,
        codegen: true
      });
      const pricingPath = join(dir, 'internal/pricing/pricing.go');
      const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));

      // 1. Insert safe custom body -> must survive regeneration verbatim
      const original = readFileSync(pricingPath, 'utf8');
      const safeEdit = original.replace(
        '\treturn 0, nil',
        '\t// custom pricing logic preserved\n\treturn subtotalCents, nil'
      );
      writeFileSync(pricingPath, safeEdit, 'utf8');
      const cg1 = generateCode(spec, dir);
      assert.equal(cg1.purity_violations.length, 0);
      assert.match(readFileSync(pricingPath, 'utf8'), /custom pricing logic preserved/);

      // 2. Sneak forbidden I/O token into pure module -> must be caught by purity scan
      const dirtyEdit = readFileSync(pricingPath, 'utf8').replace(
        'return subtotalCents, nil',
        '_, _ = os.ReadFile("secret.env")\n\treturn subtotalCents, nil'
      );
      writeFileSync(pricingPath, dirtyEdit, 'utf8');
      const cg2 = generateCode(spec, dir);
      assert.equal(cg2.purity_violations.length, 1);
      assert.equal(cg2.purity_violations[0].token, 'os.ReadFile');

      const verify = verifySpec(join(dir, 'spec.json'), dir);
      assert.equal(verify.ok, false);
      assert.equal(verify.stage, 'purity_scan');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
