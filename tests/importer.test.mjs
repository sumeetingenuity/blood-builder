import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importProject } from '../src/importer.mjs';
import { MCP_TOOLS } from '../src/mcp.mjs';

describe('importer: read-only Go codebase mapping', () => {
  it('maps pure and effectful Go packages, structs, functions, and auto-layout', () => {
    const src = mkdtempSync(join(tmpdir(), 'bb-imp-src-'));
    const out = mkdtempSync(join(tmpdir(), 'bb-imp-out-'));
    try {
      mkdirSync(join(src, 'internal/mathcore'), { recursive: true });
      mkdirSync(join(src, 'internal/fetcher'), { recursive: true });
      writeFileSync(join(src, 'go.mod'), 'module demoapp\n\ngo 1.22\n\nrequire github.com/gorilla/websocket v1.5.3\n');
      writeFileSync(join(src, 'internal/mathcore/calc.go'), [
        'package mathcore',
        '',
        'type Signal struct {',
        '\tSymbol string `json:"symbol"`',
        '\tScore  float64 `json:"score"`',
        '}',
        '',
        'func ComputeScore(price float64) float64 {',
        '\treturn price * 2',
        '}'
      ].join('\n'));
      writeFileSync(join(src, 'internal/fetcher/http.go'), [
        'package fetcher',
        '',
        'import (',
        '\t"net/http"',
        '\t"demoapp/internal/mathcore"',
        ')',
        '',
        'func FetchSignal(url string) (mathcore.Signal, error) {',
        '\t_, _ = http.Get(url)',
        '\t_ = mathcore.ComputeScore(1.0)',
        '\treturn mathcore.Signal{}, nil',
        '}'
      ].join('\n'));

      const res = importProject(src, { outDir: out });
      assert.equal(res.language, 'go');
      assert.equal(res.module_count, 2);
      assert.equal(res.pure_module_count, 1);
      assert.equal(res.effectful_module_count, 1);
      assert.deepEqual(res.pure_modules, ['mathcore']);
      assert.ok(existsSync(join(out, 'spec.json')));
      assert.ok(existsSync(join(out, 'spec.layout.json')));

      const spec = JSON.parse(readFileSync(join(out, 'spec.json'), 'utf8'));
      const fetcher = spec.modules.find((m) => m.id === 'fetcher');
      assert.ok(fetcher.imports.includes('mathcore'));
      assert.ok(fetcher.allowed_effects.includes('std.net.Http'));
      assert.ok(fetcher.functions[0].depends_on.includes('mathcore.computescore'));
      assert.ok(MCP_TOOLS.some((t) => t.name === 'import_project'));
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('maps existing Rust crates (Cargo.toml + src/*.rs) with pure/effectful detection', () => {
    const src = mkdtempSync(join(tmpdir(), 'bb-imp-rs-src-'));
    const out = mkdtempSync(join(tmpdir(), 'bb-imp-rs-out-'));
    try {
      mkdirSync(join(src, 'src'), { recursive: true });
      writeFileSync(join(src, 'Cargo.toml'), '[package]\nname = "rsdemo"\nversion = "0.1.0"\n\n[dependencies]\naxum = "0.7"\nserde = "1"\n');
      writeFileSync(join(src, 'src/pricing.rs'), 'pub struct Quote {\n    pub total: u64,\n}\npub fn calc_total(a: u64) -> u64 {\n    a * 2\n}\n');
      writeFileSync(join(src, 'src/api.rs'), 'use reqwest::Client;\npub fn fetch_quote(id: u64) -> Result<u64, String> {\n    Ok(pricing::calc_total(id))\n}\n');

      const res = importProject(src, { outDir: out });
      assert.equal(res.language, 'rust');
      assert.equal(res.module_count, 2);
      assert.deepEqual(res.pure_modules, ['pricing']);
      assert.equal(res.effectful_module_count, 1);

      const spec = JSON.parse(readFileSync(join(out, 'spec.json'), 'utf8'));
      const api = spec.modules.find((m) => m.id === 'api');
      assert.ok(api.allowed_effects.includes('std.net.Http'));
      assert.ok(api.functions[0].depends_on.includes('pricing.calc_total'));
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('maps existing Blood packages (package.blood + src/*.blood) with native needs{}', () => {
    const src = mkdtempSync(join(tmpdir(), 'bb-imp-bl-src-'));
    const out = mkdtempSync(join(tmpdir(), 'bb-imp-bl-out-'));
    try {
      mkdirSync(join(src, 'src'), { recursive: true });
      writeFileSync(join(src, 'package.blood'), 'Package {\n    name: "bldemo"\n}\n');
      writeFileSync(join(src, 'src/math.blood'), 'pub fn add_fee(x: u64) -> u64 {\n    x + 1\n}\n');
      writeFileSync(join(src, 'src/io_mod.blood'), 'pub fn save(x: u64) -> bool needs { std.sys.Fs } fails { std.sys.IoError } {\n    let _ = math.add_fee(x)\n    true\n}\n');

      const res = importProject(src, { outDir: out });
      assert.equal(res.language, 'blood');
      assert.equal(res.module_count, 2);
      assert.deepEqual(res.pure_modules, ['math']);
      assert.equal(res.effectful_module_count, 1);

      const spec = JSON.parse(readFileSync(join(out, 'spec.json'), 'utf8'));
      const ioMod = spec.modules.find((m) => m.id === 'io_mod');
      assert.deepEqual(ioMod.allowed_effects, ['std.sys.Fs']);
      assert.ok(ioMod.functions[0].depends_on.includes('math.add_fee'));
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });
});
