import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCode } from '../src/codegen.mjs';
import { searchCatalog } from '../src/catalog.mjs';
import { portProject } from '../src/porter.mjs';
import { importProject } from '../src/importer.mjs';
import { resolveKotlinTarget } from '../src/builder.mjs';

function makeKotlinSpec() {
  return {
    schema_version: 1,
    project: {
      name: 'PulseAndroid',
      version: '0.1.0',
      language: 'kotlin',
      approval_mode: 'auto'
    },
    dependencies: [
      { name: 'com.squareup.okhttp3:okhttp', tag: '4.12.0', caps: ['.Net'] }
    ],
    modules: [
      {
        id: 'pricing',
        path: 'src/pricing.blood',
        allowed_effects: [],
        imports: [],
        types: [
          {
            id: 'quote',
            name: 'Quote',
            kind: 'struct',
            visibility: 'pub',
            fields: [
              { name: 'symbol', type: 'string' },
              { name: 'price', type: 'f64' }
            ]
          }
        ],
        functions: [
          {
            id: 'apply_fee',
            name: 'apply_fee',
            visibility: 'pub',
            is_pure: true,
            needs: [],
            fails: [],
            params: [
              { name: 'amount', type: 'f64' },
              { name: 'bps', type: 'i32' }
            ],
            returns: 'f64',
            depends_on: [],
            status: 'approved'
          }
        ]
      },
      {
        id: 'api',
        path: 'src/api.blood',
        allowed_effects: ['std.net.Http'],
        imports: ['pricing'],
        types: [],
        functions: [
          {
            id: 'fetch_quote',
            name: 'fetch_quote',
            visibility: 'pub',
            is_pure: false,
            needs: ['std.net.Http'],
            fails: [],
            params: [{ name: 'symbol', type: 'string' }],
            returns: 'string',
            depends_on: [],
            status: 'approved'
          }
        ]
      }
    ]
  };
}

describe('Android Kotlin + Gradle target', () => {
  it('scaffolds Gradle Kotlin DSL project, AndroidManifest, data classes, and preserves marker bodies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-kt-'));
    try {
      const spec = makeKotlinSpec();
      const first = generateCode(spec, dir);
      assert.equal(first.language, 'kotlin');
      assert.ok(existsSync(join(dir, 'settings.gradle.kts')));
      assert.ok(existsSync(join(dir, 'build.gradle.kts')));
      assert.ok(existsSync(join(dir, 'gradle.properties')));
      assert.ok(existsSync(join(dir, 'app/build.gradle.kts')));
      assert.ok(existsSync(join(dir, 'app/src/main/AndroidManifest.xml')));
      assert.ok(existsSync(join(dir, 'app/src/main/java/com/example/pulseandroid/MainActivity.kt')));

      const appGradle = readFileSync(join(dir, 'app/build.gradle.kts'), 'utf8');
      assert.match(appGradle, /com\.squareup\.okhttp3:okhttp:4\.12\.0/);
      assert.match(appGradle, /compileSdk = 34/);

      const manifest = readFileSync(join(dir, 'app/src/main/AndroidManifest.xml'), 'utf8');
      assert.match(manifest, /android\.permission\.INTERNET/);

      const pricingPath = join(dir, 'app/src/main/java/com/example/pulseandroid/Pricing.kt');
      const pricingSrc = readFileSync(pricingPath, 'utf8');
      assert.match(pricingSrc, /data class Quote\(/);
      assert.match(pricingSrc, /fun applyFee\(amount: Double, bps: Int\): Double/);

      // Inject handwritten body and verify preservation across regeneration
      const edited = pricingSrc.replace(
        '    return 0.0',
        '    return amount * (1.0 + bps / 10000.0)'
      );
      writeFileSync(pricingPath, edited, 'utf8');
      const second = generateCode(spec, dir);
      assert.equal(second.purity_violations.length, 0);
      assert.match(readFileSync(pricingPath, 'utf8'), /amount \* \(1\.0 \+ bps \/ 10000\.0\)/);

      // Pure module forbidden I/O detection
      const polluted = edited.replace(
        'return amount * (1.0 + bps / 10000.0)',
        'val f = java.io.File("/tmp/x"); return amount'
      );
      writeFileSync(pricingPath, polluted, 'utf8');
      const third = generateCode(spec, dir);
      assert.ok(third.purity_violations.length > 0);
      assert.equal(third.purity_violations[0].code, 'kotlin_purity_violation');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves curated Android catalog, resolves Gradle targets, ports to Kotlin, and imports Kotlin projects', () => {
    const hits = searchCatalog('kotlin', 'retrofit');
    assert.ok(hits.some((p) => p.name === 'com.squareup.retrofit2:retrofit'));

    assert.equal(resolveKotlinTarget('android-apk-debug').task, 'assembleDebug');
    assert.equal(resolveKotlinTarget('android-aab-release').task, 'bundleRelease');

    const root = mkdtempSync(join(tmpdir(), 'bb-kt-rt-'));
    try {
      const srcSpecPath = join(root, 'source.json');
      const spec = makeKotlinSpec();
      spec.project.language = 'blood';
      writeFileSync(srcSpecPath, JSON.stringify(spec, null, 2), 'utf8');

      const portedDir = join(root, 'android-port');
      const ported = portProject(srcSpecPath, { toLanguage: 'kotlin', outDir: portedDir });
      assert.equal(ported.to_language, 'kotlin');
      assert.ok(existsSync(join(portedDir, 'app/build.gradle.kts')));
      assert.ok(existsSync(join(portedDir, 'PORT_PLAN.md')));

      const apiKtPath = join(portedDir, 'app/src/main/java/com/example/pulseandroid/Api.kt');
      writeFileSync(apiKtPath, readFileSync(apiKtPath, 'utf8').replace('return ""', 'val c = okhttp3.OkHttpClient(); return c.toString()'), 'utf8');

      const importedDir = join(root, 'reimport');
      const imp = importProject(portedDir, { outDir: importedDir });
      assert.equal(imp.language, 'kotlin');
      assert.ok(imp.module_count >= 2);
      assert.ok(imp.pure_modules.includes('pricing'));
      assert.ok(imp.effectful_modules.some((m) => m.id === 'api'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
