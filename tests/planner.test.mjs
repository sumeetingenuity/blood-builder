import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { canonicalizeSpec, stringifyCanonical, specDigest } from '../src/canonical.mjs';
import { deriveLayoutPath, loadLayout, saveLayout, ensureLayoutDefaults } from '../src/layout.mjs';
import { validateSpec } from '../src/validator.mjs';
import { generateCode, extractBodies, replaceBodyInSource } from '../src/codegen.mjs';
import { buildSlice, formatSliceMarkdown } from '../src/slicer.mjs';
import { semanticDiff, formatSemanticDiff } from '../src/diff.mjs';
import { submitPatch, approveProposal, rejectProposal, loadPendingProposals } from '../src/patcher.mjs';
import { recordSnapshot, listHistory, diffRevisions, rollbackToRevision, getBranchInfo, switchBranch } from '../src/versioning.mjs';
import { verifySpec, submitHoleBody } from '../src/verifier.mjs';
import { initProject } from '../src/initializer.mjs';
import { createPlannerServer } from '../src/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = join(__dirname, '..', 'examples');
const ORDER_SPEC_PATH = join(EXAMPLES_DIR, 'order_pricing.spec.json');
const FAILING_PATCH_PATH = join(EXAMPLES_DIR, 'failing_effect_leak.patch.json');
const VALID_PATCH_PATH = join(EXAMPLES_DIR, 'sample_add_discount.patch.json');

function loadExampleSpec() {
  return JSON.parse(readFileSync(ORDER_SPEC_PATH, 'utf8'));
}

function makeTempDir(prefix = 'blood-planner-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSpecToTemp(spec, prefix = 'bp-') {
  const dir = makeTempDir(prefix);
  const specPath = join(dir, 'spec.json');
  writeFileSync(specPath, stringifyCanonical(spec), 'utf8');
  return { dir, specPath };
}

describe('canonical determinism & layout isolation', () => {
  it('produces byte-identical canonical JSON regardless of key or set order', () => {
    const base = loadExampleSpec();
    const shuffled = {
      state_machines: base.state_machines,
      modules: [...base.modules].reverse().map((m) => ({
        functions: [...m.functions].reverse().map((f) => ({
          status: f.status,
          is_pure: f.is_pure,
          impl_mode: f.impl_mode,
          invariants: f.invariants,
          depends_on: [...f.depends_on].reverse(),
          needs: [...f.needs].reverse(),
          ...(f.fails ? { fails: [...f.fails].reverse() } : {}),
          doc: f.doc,
          returns: f.returns,
          params: f.params,
          visibility: f.visibility,
          name: f.name,
          id: f.id
        })),
        types: [...m.types].reverse(),
        imports: [...m.imports].reverse(),
        allowed_effects: [...m.allowed_effects].reverse(),
        path: m.path,
        namespace: m.namespace,
        doc: m.doc,
        id: m.id
      })),
      project: {
        policy: base.project.policy,
        approval_mode: base.project.approval_mode,
        allowed_global_effects: [...base.project.allowed_global_effects].reverse(),
        name: base.project.name
      },
      schema_version: '1.0'
    };

    assert.equal(stringifyCanonical(base), stringifyCanonical(shuffled));
    assert.equal(specDigest(base), specDigest(shuffled));
  });

  it('isolates layout coordinates in sibling spec.layout.json without touching spec.json', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec());
    try {
      const before = readFileSync(specPath, 'utf8');
      const layoutPath = deriveLayoutPath(specPath);
      assert.equal(layoutPath, join(dir, 'spec.layout.json'));

      const layout = ensureLayoutDefaults(loadExampleSpec(), loadLayout(layoutPath));
      layout.nodes['pricing.build_quote'] = { x: 999, y: 555 };
      saveLayout(layoutPath, layout);

      const loaded = loadLayout(layoutPath);
      assert.deepEqual(loaded.nodes['pricing.build_quote'], { x: 999, y: 555 });
      assert.equal(readFileSync(specPath, 'utf8'), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects layout coordinates embedded inside spec.json', () => {
    const spec = loadExampleSpec();
    spec.modules[0].functions[0].x = 120;
    const res = validateSpec(spec);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'layout_leak'));
  });
});

describe('static verifier', () => {
  it('validates the bundled order_pricing example spec with zero errors', () => {
    const res = validateSpec(loadExampleSpec());
    assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
    // OrderLifecycle intentionally has unhandled (Paid, Cancel) etc. -> warning
    assert.ok(res.warnings.some((w) => w.code === 'sm_unhandled_events'));
  });

  it('detects module and function DAG cycles', () => {
    const spec = loadExampleSpec();
    // Module cycle: pricing -> storage -> pricing
    spec.modules[0].imports = ['storage'];
    // Function cycle: compute_subtotal -> build_quote -> compute_subtotal
    spec.modules[0].functions[0].depends_on = ['pricing.build_quote'];

    const res = validateSpec(spec);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'module_cycle'));
    assert.ok(res.errors.some((e) => e.code === 'function_cycle'));
  });

  it('detects forbidden effect leakage and purity violations', () => {
    const spec = loadExampleSpec();
    const fn = spec.modules[0].functions.find((f) => f.id === 'build_quote');
    fn.needs = ['std.sys.Fs'];
    fn.is_pure = true;

    const res = validateSpec(spec);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'purity_violation'));
    assert.ok(res.errors.some((e) => e.code === 'effect_forbidden'));
    assert.ok(res.errors.some((e) => e.code === 'effect_leak'));
  });

  it('detects transitive effect mismatch across callers', () => {
    const spec = loadExampleSpec();
    // Add an impure helper in storage and call it from a function declaring no Clock effect
    spec.modules[1].functions.push({
      id: 'audit_only',
      name: 'audit_only',
      params: [],
      returns: '()',
      doc: '',
      needs: ['std.sys.Fs'],
      depends_on: ['storage.save_quote'], // requires std.sys.Clock transitively!
      invariants: [],
      impl_mode: 'hole',
      is_pure: false,
      status: 'planned'
    });
    const res = validateSpec(spec);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'transitive_effect_mismatch' && e.details?.missing_effect === 'std.sys.Clock'));
  });

  it('detects unresolved types, imports, and callees', () => {
    const spec = loadExampleSpec();
    spec.modules[0].imports = ['ghost_module'];
    spec.modules[0].functions[0].returns = 'MysteryType';
    spec.modules[0].functions[0].depends_on = ['pricing.nonexistent'];

    const res = validateSpec(spec);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'unresolved_import'));
    assert.ok(res.errors.some((e) => e.code === 'unresolved_type'));
    assert.ok(res.errors.some((e) => e.code === 'unresolved_callee'));
  });

  it('reports unreachable state-machine states', () => {
    const spec = loadExampleSpec();
    spec.state_machines[0].states.push('Archived');
    const res = validateSpec(spec);
    assert.ok(res.warnings.some((w) => w.code === 'sm_unreachable_state' && w.details?.state === 'Archived'));
    const strict = validateSpec(spec, { strictStateMachines: true });
    assert.equal(strict.ok, false);
  });
});

describe('patcher & approval modes', () => {
  it('queues valid patch in manual mode and commits only upon approve', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec());
    const outDir = join(dir, 'gen');
    try {
      const validPatch = JSON.parse(readFileSync(VALID_PATCH_PATH, 'utf8'));
      const queued = submitPatch(specPath, validPatch, { author: 'agent:planner', backend: 'history' });
      assert.equal(queued.status, 'awaiting_approval');
      assert.equal(queued.validation.ok, true);
      assert.equal(loadPendingProposals(specPath).length, 1);

      // spec.json must NOT be modified while awaiting approval
      const beforeSpec = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.ok(!beforeSpec.modules[0].functions.some((f) => f.id === 'compute_tax'));

      // Approve triggers commit, codegen, and history snapshot
      const approved = approveProposal(specPath, queued.proposal_id, { outDir, backend: 'history' });
      assert.equal(approved.status, 'approved');
      assert.ok(approved.snapshot);
      assert.equal(loadPendingProposals(specPath).length, 0);

      const afterSpec = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.ok(afterSpec.modules[0].functions.some((f) => f.id === 'compute_tax'));
      assert.ok(existsSync(join(outDir, 'src/pricing.blood')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows rejecting a queued proposal cleanly', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec());
    try {
      const validPatch = JSON.parse(readFileSync(VALID_PATCH_PATH, 'utf8'));
      const queued = submitPatch(specPath, validPatch, { author: 'agent:planner', backend: 'history' });
      const rej = rejectProposal(specPath, queued.proposal_id, 'not needed');
      assert.equal(rej.status, 'rejected');
      assert.equal(loadPendingProposals(specPath).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-approves valid patch and rejects failing effect-leak patch in auto mode', () => {
    const spec = loadExampleSpec();
    spec.project.approval_mode = 'auto';
    const { dir, specPath } = writeSpecToTemp(spec);
    const outDir = join(dir, 'gen');
    try {
      const failingPatch = JSON.parse(readFileSync(FAILING_PATCH_PATH, 'utf8'));
      const rejected = submitPatch(specPath, failingPatch, {
        author: 'agent:rogue-worker',
        outDir,
        backend: 'history'
      });
      assert.equal(rejected.status, 'rejected');
      assert.equal(rejected.validation.ok, false);
      assert.ok(rejected.validation.errors.some((e) => e.code === 'effect_forbidden'));
      // Snapshot must NOT have been recorded for rejected patch
      assert.equal(listHistory(specPath, { backend: 'history' }).entries.length, 0);

      const validPatch = JSON.parse(readFileSync(VALID_PATCH_PATH, 'utf8'));
      const approved = submitPatch(specPath, validPatch, {
        author: 'agent:planner',
        outDir,
        backend: 'history'
      });
      assert.equal(approved.status, 'approved');
      assert.ok(approved.snapshot);
      assert.equal(listHistory(specPath, { backend: 'history' }).entries.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('codegen determinism & body preservation', () => {
  it('generates verified Blood v0.0.26 syntax and preserves marker bodies verbatim across regenerations', () => {
    const spec = loadExampleSpec();
    const outDir = makeTempDir('bp-codegen-');
    try {
      const first = generateCode(spec, outDir);
      assert.ok(first.files.some((f) => f.relative_path === 'package.blood'));
      assert.ok(first.files.some((f) => f.relative_path === 'src/pricing.blood'));
      assert.ok(first.files.some((f) => f.relative_path === 'src/pricing_tests.blood'));

      const pricingPath = join(outDir, 'src/pricing.blood');
      const pricingSrc = readFileSync(pricingPath, 'utf8');
      assert.match(pricingSrc, /^namespace order_pricing\.pricing$/m);
      assert.doesNotMatch(pricingSrc, /^import /m);
      assert.match(pricingSrc, /-> u64 fails \{ PricingError \} requires bps <= 10_000 ensures \{ r => r <= subtotal_cents \}/);
      assert.match(pricingSrc, /@derive\(Copy, Eq, Show\)\s+pub enum OrderLifecycleState/);

      const storageSrc = readFileSync(join(outDir, 'src/storage.blood'), 'utf8');
      assert.match(storageSrc, /-> order_pricing\.pricing\.Quote needs \{ std\.sys\.Clock, std\.sys\.Fs \} fails \{ order_pricing\.pricing\.PricingError, std\.sys\.IoError \}/);

      const storageTests = readFileSync(join(outDir, 'src/storage_tests.blood'), 'utf8');
      assert.match(storageTests, /provide \{ std\.sys\.Clock\.Fixed, std\.sys\.MemFs \}/);
      assert.match(storageTests, /mut random: std\.Tape/);

      // Inject custom hand-written implementation inside markers
      const customBody = `    let discount = (subtotal_cents * bps) / 10_000\n    subtotal_cents - discount`;
      const patched = replaceBodyInSource(pricingSrc, 'pricing.apply_discount', customBody);
      assert.equal(patched.found, true);
      writeFileSync(pricingPath, patched.source, 'utf8');

      // Mutate spec doc & regenerate: body MUST survive verbatim!
      const spec2 = structuredClone(spec);
      spec2.modules[0].functions.find((f) => f.id === 'apply_discount').doc = 'Updated doc string.';
      generateCode(spec2, outDir);

      const afterSrc = readFileSync(pricingPath, 'utf8');
      assert.match(afterSrc, /Updated doc string\./);
      const bodies = extractBodies(afterSrc);
      assert.equal(bodies.get('pricing.apply_discount')?.body, customBody);

      // Re-running codegen again must be byte-identical
      const snapA = readFileSync(pricingPath, 'utf8');
      generateCode(spec2, outDir);
      assert.equal(readFileSync(pricingPath, 'utf8'), snapA);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('context slicer', () => {
  it('returns compact contract with referenced types and dependency signatures only (no bodies)', () => {
    const spec = loadExampleSpec();
    const outDir = makeTempDir('bp-slice-');
    try {
      generateCode(spec, outDir);
      const depPath = join(outDir, 'src/pricing.blood');
      const updated = replaceBodyInSource(
        readFileSync(depPath, 'utf8'),
        'pricing.compute_subtotal',
        '    let secret_internal_var = 42\n    secret_internal_var'
      );
      writeFileSync(depPath, updated.source, 'utf8');

      const slice = buildSlice(spec, 'pricing.build_quote', { outDir });
      assert.equal(slice.target, 'pricing.build_quote');
      assert.deepEqual(slice.referenced_types.map((t) => t.name).sort(), ['OrderLine', 'PricingError', 'Quote']);
      assert.equal(slice.dependencies.length, 2);
      assert.ok(slice.module.forbidden_effects.includes('std.sys.Fs'));

      const jsonStr = JSON.stringify(slice);
      assert.ok(!jsonStr.includes('secret_internal_var'), 'slice must never leak callee bodies');

      const md = formatSliceMarkdown(slice);
      assert.match(md, /Slice Contract: `pricing\.build_quote`/);
      assert.match(md, /begin-body:pricing\.build_quote/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('versioning: native Git + .ast-history fallback + semantic diff + rollback', () => {
  it('commits to native Git, switches branches, diffs semantically, and rolls back safely', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec(), 'bp-git-');
    const outDir = join(dir, 'gen');
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
      const initial = recordSnapshot(specPath, loadExampleSpec(), { author: 'human', summary: 'initial spec' }, { backend: 'git' });
      assert.equal(initial.backend, 'git');

      // Generate and write a custom body in pricing.compute_subtotal
      generateCode(loadExampleSpec(), outDir);
      const pFile = join(outDir, 'src/pricing.blood');
      const bodyStr = '    // preserved-across-rollback\n    0';
      writeFileSync(pFile, replaceBodyInSource(readFileSync(pFile, 'utf8'), 'pricing.compute_subtotal', bodyStr).source, 'utf8');

      // Create feature branch and commit a valid auto patch
      switchBranch(specPath, 'feat/tax', { create: true, backend: 'git' });
      assert.equal(getBranchInfo(specPath, { backend: 'git' }).current, 'feat/tax');

      const patch = JSON.parse(readFileSync(VALID_PATCH_PATH, 'utf8'));
      const res = submitPatch(specPath, patch, {
        author: 'agent:planner',
        forceMode: 'auto',
        outDir,
        backend: 'git'
      });
      assert.equal(res.status, 'approved');

      const hist = listHistory(specPath, { backend: 'git' });
      assert.equal(hist.entries.length, 2);
      assert.equal(hist.entries[0].author, 'agent:planner');

      const d = diffRevisions(specPath, initial.rev, 'HEAD', { backend: 'git' });
      assert.equal(d.diff.functions.added.length, 1);
      assert.equal(d.diff.functions.added[0].id, 'pricing.compute_tax');
      assert.match(formatSemanticDiff(d.diff), /\+ fn pricing\.compute_tax/);

      // Roll back to initial revision -> compute_tax removed, custom body preserved!
      const rb = rollbackToRevision(specPath, initial.rev, { outDir, author: 'human', backend: 'git' });
      assert.ok(rb.snapshot.rev);
      const rolledSpec = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.ok(!rolledSpec.modules[0].functions.some((f) => f.id === 'compute_tax'));
      assert.equal(extractBodies(readFileSync(pFile, 'utf8')).get('pricing.compute_subtotal')?.body, bodyStr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to .ast-history snapshots outside Git repos', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec(), 'bp-hist-');
    try {
      const s1 = recordSnapshot(specPath, loadExampleSpec(), { author: 'human', summary: 'v1' }, { backend: 'auto' });
      assert.equal(s1.backend, 'history');

      const patch = JSON.parse(readFileSync(VALID_PATCH_PATH, 'utf8'));
      submitPatch(specPath, patch, { author: 'agent:planner', forceMode: 'auto', backend: 'auto' });

      const hist = listHistory(specPath, { backend: 'auto' });
      assert.equal(hist.backend, 'history');
      assert.equal(hist.entries.length, 2);

      const d = diffRevisions(specPath, s1.rev, 'WORKING', { backend: 'auto' });
      assert.equal(d.diff.functions.added.length, 1);

      rollbackToRevision(specPath, s1.rev, { author: 'human', backend: 'auto' });
      const rolledSpec = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.ok(!rolledSpec.modules[0].functions.some((f) => f.id === 'compute_tax'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('verification loop', () => {
  it('gracefully skips live compiler when blood is unavailable and reports wasm requirement', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec());
    const outDir = join(dir, 'gen');
    try {
      const res = verifySpec(specPath, outDir, { wasm: true, bloodBin: '' });
      assert.equal(res.ok, true);
      assert.equal(res.stage, 'static_only');
      assert.equal(res.steps.blood_check.skipped, true);
      assert.equal(res.steps.wasm_build.skipped, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs blood check/test via BLOOD_BIN and updates node statuses to verified', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec());
    const outDir = join(dir, 'gen');
    const stubBlood = join(dir, 'mock-blood');
    writeFileSync(stubBlood, '#!/bin/sh\necho "mock blood $*"\nexit 0\n', 'utf8');
    chmodSync(stubBlood, 0o755);
    try {
      const res = submitHoleBody(specPath, outDir, 'pricing.apply_discount', '    subtotal_cents', {
        bloodBin: stubBlood,
        verify: true
      });
      assert.equal(res.saved, true);
      assert.equal(res.verify.stage, 'verified');
      const updated = JSON.parse(readFileSync(specPath, 'utf8'));
      assert.equal(updated.modules[0].functions.find((f) => f.id === 'apply_discount').status, 'verified');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Agent Bridge HTTP API', () => {
  it('serves guide, spec, layout, slice, patch, history, diff, hole, and rollback endpoints', async () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec(), 'bp-api-');
    const outDir = join(dir, 'gen');
    const { server } = createPlannerServer({ specPath, outDir, backend: 'history' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const guideRes = await fetch(`${base}/api/agent/guide`);
      assert.equal(guideRes.status, 200);
      const guideData = await guideRes.json();
      assert.ok(guideData.guide_markdown.includes('Verified Blood Syntax'));
      assert.equal(guideData.blood_syntax.no_imports, true);

      // Update layout via API without modifying spec.json
      const beforeSpec = readFileSync(specPath, 'utf8');
      await fetch(`${base}/api/layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodes: { 'pricing.apply_discount': { x: 42, y: 84 } }, viewport: { x: 0, y: 0, zoom: 1.1 } })
      });
      assert.equal(readFileSync(specPath, 'utf8'), beforeSpec);

      // Switch to auto mode and submit valid patch
      await fetch(`${base}/api/approval-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'auto' })
      });

      const patchData = JSON.parse(readFileSync(VALID_PATCH_PATH, 'utf8'));
      const pRes = await fetch(`${base}/api/spec/patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: 'agent:swarm', patch: patchData })
      });
      assert.equal(pRes.status, 200);
      const pJson = await pRes.json();
      assert.equal(pJson.status, 'approved');

      // Submit failing effect leak -> HTTP 422
      const failPatch = JSON.parse(readFileSync(FAILING_PATCH_PATH, 'utf8'));
      const fRes = await fetch(`${base}/api/spec/patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: 'agent:rogue', patch: failPatch })
      });
      assert.equal(fRes.status, 422);

      // Fetch slice and submit hole body
      const sliceRes = await fetch(`${base}/api/slice/pricing.compute_tax`);
      assert.equal(sliceRes.status, 200);
      const slice = await sliceRes.json();
      assert.equal(slice.target, 'pricing.compute_tax');

      const holeRes = await fetch(`${base}/api/hole/pricing.compute_tax`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: '(amount_cents * tax_bps) / 10_000', verify: false })
      });
      assert.equal(holeRes.status, 200);

      // Status & history
      const status = await (await fetch(`${base}/api/status`)).json();
      assert.equal(status.validation_ok, true);
      const hist = await (await fetch(`${base}/api/history`)).json();
      assert.equal(hist.entries.length, 1);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('project initialization (init)', () => {
  it('scaffolds minimal starter with git init, layout, .gitignore, codegen, and initial snapshot', () => {
    const dir = makeTempDir('bp-init-');
    try {
      const res = initProject(dir, { name: 'demo_app' });
      assert.equal(res.name, 'demo_app');
      assert.equal(res.validation.ok, true);
      assert.equal(res.validation.summary.warning_count, 0);
      assert.equal(res.git_initialized, true);
      assert.equal(res.snapshot.backend, 'git');
      assert.ok(existsSync(join(dir, 'spec.json')));
      assert.ok(existsSync(join(dir, 'spec.layout.json')));
      assert.ok(existsSync(join(dir, '.gitignore')));
      assert.ok(existsSync(join(dir, 'package.blood')));
      assert.ok(existsSync(join(dir, 'src/core.blood')));
      assert.ok(existsSync(join(dir, 'AGENTS.md')));
      assert.ok(existsSync(join(dir, 'CLAUDE.md')));
      assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /Verified Blood Syntax/);
      assert.match(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), /@AGENTS\.md/);
      assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /\.ast-pending\.json/);

      // Refuses overwrite without --force
      assert.throws(() => initProject(dir, { name: 'demo_app' }), /Refusing to overwrite/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports --example and --no-git (.ast-history fallback)', () => {
    const dir = makeTempDir('bp-init-ex-');
    try {
      const res = initProject(dir, { name: 'shop_calc', example: true, git: false, approvalMode: 'auto' });
      assert.equal(res.name, 'shop_calc');
      assert.equal(res.approval_mode, 'auto');
      assert.equal(res.git_initialized, false);
      assert.equal(res.snapshot.backend, 'history');
      const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'));
      assert.equal(spec.project.name, 'shop_calc');
      assert.equal(spec.modules.length, 2);
      assert.ok(existsSync(join(dir, '.ast-history/index.json')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('production features: deps, database, auto-layout, workspaces, auth, build/deploy, MCP/WebMCP', () => {
  it('validates external dependencies and emits package.blood deps, test_deps, and grants', async () => {
    const { renderPackageBlood } = await import('../src/codegen.mjs');
    const spec = loadExampleSpec();
    spec.dependencies = [
      { name: 'http', source: '.Blood', caps: ['.Net', '.Clock'], grants: [{ via: ['http', 'tls'], caps: ['.Fs'] }] },
      { name: 'verify', source: '.Blood', caps: [], test_only: true }
    ];
    assert.equal(validateSpec(spec).ok, true);
    const pkg = renderPackageBlood(spec);
    assert.match(pkg, /deps: \[/);
    assert.match(pkg, /name: "http", source: \.Blood, caps: \[\.Clock, \.Net\]/);
    assert.match(pkg, /test_deps: \[/);
    assert.match(pkg, /Grant \{ via: \["http", "tls"\], caps: \[\.Fs\] \}/);
  });

  it('generates @derive(sql.Row), SQL migration, and sql.sqlite.Memory test scaffold for sqlite apps', () => {
    const spec = loadExampleSpec();
    spec.project.database = { engine: 'sqlite', path: 'data/app.db' };
    spec.modules[1].allowed_effects.push('sql.Db');
    spec.project.allowed_global_effects.push('sql.Db');
    spec.tables = [
      {
        id: 'quotes',
        name: 'quotes',
        module_id: 'storage',
        columns: [
          { name: 'id', type: 'INTEGER', primary_key: true },
          { name: 'order_id', type: 'TEXT', unique: true },
          { name: 'note', type: 'TEXT', nullable: true }
        ]
      }
    ];
    spec.modules[1].functions.push({
      id: 'insert_quote',
      name: 'insert_quote',
      params: [{ name: 'row', type: 'QuotesRow' }],
      returns: '()',
      doc: '',
      needs: ['sql.Db'],
      depends_on: [],
      invariants: ['pre: !row.order_id.is_empty()'],
      impl_mode: 'hole',
      is_pure: false,
      status: 'planned'
    });

    const val = validateSpec(spec);
    assert.equal(val.ok, true, JSON.stringify(val.errors));

    const outDir = makeTempDir('bp-db-');
    try {
      generateCode(spec, outDir);
      assert.ok(existsSync(join(outDir, 'migrations/0001_init.sql')));
      assert.match(readFileSync(join(outDir, 'migrations/0001_init.sql'), 'utf8'), /CREATE TABLE IF NOT EXISTS quotes/);
      assert.match(readFileSync(join(outDir, 'src/storage.blood'), 'utf8'), /@derive\(sql\.Row, Eq, Show\) pub struct QuotesRow/);
      assert.match(readFileSync(join(outDir, 'src/storage_tests.blood'), 'utf8'), /provide \{ std\.sys\.Clock\.Live, sql\.sqlite\.Memory \}/);
      assert.match(readFileSync(join(outDir, 'package.blood'), 'utf8'), /name: "sql\.sqlite"/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('allows intra-module recursion when policy.allow_fn_cycles is true', () => {
    const spec = loadExampleSpec();
    spec.project.policy.allow_fn_cycles = true;
    spec.modules[0].functions[0].depends_on = ['pricing.compute_subtotal'];
    const res = validateSpec(spec);
    assert.equal(res.ok, true);
    assert.ok(res.warnings.some((w) => w.code === 'function_cycle_allowed'));
  });

  it('computes deterministic layered DAG auto-layout placing pure modules left of effectful adapters', async () => {
    const { computeAutoLayout } = await import('../src/layout.mjs');
    const layout = computeAutoLayout(loadExampleSpec());
    assert.ok(layout.nodes['pricing.compute_subtotal'].x < layout.nodes['storage.save_quote'].x);
  });

  it('enforces hole leases, optimistic concurrency (409), bearer token auth (401), deploy configs, and WebMCP', async () => {
    const { acquireLease, releaseLease, readSecrets } = await import('../src/coordination.mjs');
    const { generateDeployConfigs, buildProject } = await import('../src/builder.mjs');
    const { WorkspaceManager } = await import('../src/workspace.mjs');

    const spec = loadExampleSpec();
    spec.project.approval_mode = 'auto';
    spec.project.database = { engine: 'sqlite', path: 'data/app.db' };
    const { dir, specPath } = writeSpecToTemp(spec, 'bp-prod-');
    const outDir = join(dir, 'out');
    const regPath = join(dir, 'projects.json');

    // Hole lease conflict check
    const l1 = acquireLease(specPath, 'pricing.apply_discount', 'agent:a', 60);
    assert.equal(l1.ok, true);
    const l2 = acquireLease(specPath, 'pricing.apply_discount', 'agent:b', 60);
    assert.equal(l2.conflict, true);
    assert.equal(releaseLease(specPath, 'pricing.apply_discount', 'agent:a').ok, true);

    // Deploy configs (systemd + nginx + sqlite backup + 0600 secrets)
    const dep = generateDeployConfigs(specPath, outDir, { port: 9091, domain: 'orders.example.com' });
    assert.equal(dep.files.length, 3);
    assert.match(dep.systemd_unit, /ReadWritePaths=/);
    assert.match(dep.nginx_conf, /server 127\.0\.0\.1:9091/);
    assert.ok(dep.backup_script);
    assert.equal(readSecrets(specPath).PORT, '9091');

    // Build pipeline with stub blood + clang
    const stubBlood = join(dir, 'stub-blood');
    writeFileSync(stubBlood, '#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done\nprintf "ELF" > "$out"\nexit 0\n', 'utf8');
    chmodSync(stubBlood, 0o755);
    const origCc = process.env.BLOOD_CC;
    process.env.BLOOD_CC = stubBlood;
    try {
      const built = await buildProject(specPath, outDir, { target: 'linux-x64', bloodBin: stubBlood, author: 'agent:ci' });
      assert.equal(built.ok, true);
      assert.equal(built.artifact.size_bytes, 3);
      assert.equal(built.artifact.sha256.length, 64);
    } finally {
      if (origCc === undefined) delete process.env.BLOOD_CC; else process.env.BLOOD_CC = origCc;
    }

    // Multi-project server with --token auth + 409 conflict + WebMCP
    const wm = new WorkspaceManager({ registryPath: regPath });
    wm.registerPersistent(specPath, { id: 'orders', outDir, backend: 'history', setDefault: true });
    const { server } = createPlannerServer({ workspace: wm, token: 'secret-vps-token' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer secret-vps-token' };

    try {
      // Unauthorized without token
      assert.equal((await fetch(`${base}/api/projects`)).status, 401);

      // Authorized workspace listing
      const projRes = await (await fetch(`${base}/api/projects`, { headers: authHeaders })).json();
      assert.equal(projRes.projects.length, 1);
      assert.equal(projRes.projects[0].id, 'orders');

      // Secrets endpoint never leaks values
      const secRes = await (await fetch(`${base}/api/projects/orders/secrets`, { headers: authHeaders })).json();
      assert.ok(secRes.keys.includes('PORT'));
      assert.equal(secRes.values, undefined);

      // Optimistic concurrency conflict (409)
      const conflictRes = await fetch(`${base}/api/projects/orders/spec/patch`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ author: 'agent:stale', summary: 'stale', base_rev: 'deadbeef0000', ops: [] })
      });
      assert.equal(conflictRes.status, 409);

      // WebMCP tools & call
      const mcpTools = await (await fetch(`${base}/api/mcp/tools`, { headers: authHeaders })).json();
      assert.ok(mcpTools.tools.length >= 15);
      const mcpCall = await (await fetch(`${base}/api/mcp/call`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'validate_spec', arguments: { project_id: 'orders' } })
      })).json();
      assert.equal(mcpCall.result.ok, true);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles stdio JSON-RPC MCP initialize, tools/list, and tools/call', () => {
    const { dir, specPath } = writeSpecToTemp(loadExampleSpec(), 'bp-mcp-');
    try {
      const cli = join(__dirname, '..', 'bin', 'blood-builder.mjs');
      const input = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'validate_spec', arguments: {} } })
      ].join('\n') + '\n';
      const out = execFileSync(process.execPath, [cli, 'mcp', specPath], { input, encoding: 'utf8' });
      const lines = out.trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.length, 3);
      assert.equal(lines[0].result.serverInfo.name, 'blood-builder');
      assert.ok(lines[1].result.tools.length >= 15);
      const payload = JSON.parse(lines[2].result.content[0].text);
      assert.equal(payload.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('frontend (HTMX + Alpine), auto-path project creation & package manager API', () => {
  it('generates HTMX + Alpine frontend starter and nginx /static/ route without clobbering edits', async () => {
    const { generateDeployConfigs } = await import('../src/builder.mjs');
    const dir = makeTempDir('bp-fe-');
    try {
      const res = initProject(dir, { name: 'budget_web', database: 'sqlite', frontend: 'htmx_alpine' });
      assert.equal(res.validation.ok, true);
      const htmlPath = join(dir, 'web/index.html');
      assert.ok(existsSync(htmlPath));
      const html = readFileSync(htmlPath, 'utf8');
      assert.match(html, /htmx\.org/);
      assert.match(html, /alpinejs/);

      // Ensure hand edits to web/index.html are preserved on regeneration
      writeFileSync(htmlPath, '<!-- custom-user-html -->\n', 'utf8');
      generateCode(JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8')), dir);
      assert.equal(readFileSync(htmlPath, 'utf8'), '<!-- custom-user-html -->\n');

      // nginx config serves /static/ directly from web/
      const dep = generateDeployConfigs(join(dir, 'spec.json'), dir, { dryRun: true });
      assert.match(dep.nginx_conf, /location \/static\//);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates a new project with auto-derived folder path via POST /api/projects/create and manages plugins', async () => {
    const baseDir = makeTempDir('bp-create-base-');
    const regDir = makeTempDir('bp-reg-');
    const regPath = join(regDir, 'projects.json');
    const { server } = createPlannerServer({ registryPath: regPath });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const createRes = await (await fetch(`${base}/api/projects/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'habit-tracker', base_dir: baseDir, database: 'sqlite', frontend: 'htmx_alpine' })
      })).json();
      assert.equal(createRes.ok, true);
      assert.equal(createRes.project.id, 'habit-tracker');
      assert.ok(existsSync(join(baseDir, 'habit-tracker/spec.json')));
      assert.ok(existsSync(join(baseDir, 'habit-tracker/web/index.html')));

      // Add & remove plugin synced with spec.json
      const addRes = await (await fetch(`${base}/api/projects/habit-tracker/pkg/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'http', caps: ['.Net', '.Clock'], auto_apply: true })
      })).json();
      assert.equal(addRes.status, 'approved');
      assert.match(readFileSync(join(baseDir, 'habit-tracker/package.blood'), 'utf8'), /name: "http"/);

      const rmRes = await (await fetch(`${base}/api/projects/habit-tracker/pkg/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'http', auto_apply: true })
      })).json();
      assert.equal(rmRes.status, 'approved');
    } finally {
      server.close();
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(regDir, { recursive: true, force: true });
    }
  });
});

describe('jobs (cron/timers), concurrency hints, and hot-reload dylib builds', () => {
  it('validates jobs[], auto-adds schedule dep, emits deterministic Tasks mock, and exports systemd timers', async () => {
    const { generateDeployConfigs, buildProject } = await import('../src/builder.mjs');
    const spec = loadExampleSpec();
    spec.project.allowed_global_effects.push('std.tasks.Tasks');
    spec.modules[1].allowed_effects.push('std.tasks.Tasks');
    spec.modules[1].functions[0].needs.push('std.tasks.Tasks');
    spec.modules[1].functions[0].max_concurrency = 4;
    spec.jobs = [
      { id: 'nightly_rollup', name: 'Nightly Rollup', schedule: 'daily', handler_fn: 'storage.save_quote', mode: 'cron', max_concurrency: 2 }
    ];

    const val = validateSpec(spec);
    assert.equal(val.ok, true, JSON.stringify(val.errors));

    const { dir, specPath } = writeSpecToTemp(spec, 'bp-jobs-');
    const outDir = join(dir, 'out');
    try {
      generateCode(spec, outDir);
      assert.match(readFileSync(join(outDir, 'package.blood'), 'utf8'), /name: "schedule"/);
      assert.match(readFileSync(join(outDir, 'src/storage.blood'), 'utf8'), /scope\(max_concurrency = 4\)/);
      assert.match(readFileSync(join(outDir, 'src/storage_tests.blood'), 'utf8'), /std\.tasks\.Tasks\.Deterministic/);

      const dep = generateDeployConfigs(specPath, outDir, { port: 8088, domain: 'jobs.local' });
      assert.equal(dep.timers.length, 1);
      assert.match(dep.timers[0].timer_unit, /OnCalendar=daily/);
      assert.ok(dep.files.some((f) => f.endsWith('nightly_rollup.timer')));

      // Hot-reload dylib build preset passes --emit dylib --state-type --export-rt
      const stubBlood = join(dir, 'stub-blood');
      writeFileSync(stubBlood, '#!/bin/sh\nout=""\necho "$*" > "$0.args"\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done\nprintf "SO" > "$out"\nexit 0\n', 'utf8');
      chmodSync(stubBlood, 0o755);
      const origCc = process.env.BLOOD_CC;
      process.env.BLOOD_CC = stubBlood;
      try {
        const built = await buildProject(specPath, outDir, { emit: 'dylib', stateType: 'app.State', exportRt: true, bloodBin: stubBlood });
        assert.equal(built.ok, true);
        const args = readFileSync(`${stubBlood}.args`, 'utf8');
        assert.match(args, /--emit dylib/);
        assert.match(args, /--export-rt/);
        assert.match(args, /--state-type app\.State/);
      } finally {
        if (origCc === undefined) delete process.env.BLOOD_CC; else process.env.BLOOD_CC = origCc;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
