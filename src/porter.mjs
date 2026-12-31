import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonicalizeSpec, stringifyCanonical, qualifiedFnId } from './canonical.mjs';
import { generateCode, readFunctionBody } from './codegen.mjs';
import { goFilePathFor } from './codegen_go.mjs';
import { rustFilePathFor } from './codegen_rust.mjs';
import { kotlinFilePathFor } from './codegen_kotlin.mjs';
import { buildSlice } from './slicer.mjs';

const VALID_LANGUAGES = new Set(['blood', 'go', 'rust', 'kotlin']);

function targetFilePathFor(spec, mod) {
  const lang = spec.project?.language ?? 'blood';
  if (lang === 'go') return goFilePathFor(mod);
  if (lang === 'rust') return rustFilePathFor(mod);
  if (lang === 'kotlin') return kotlinFilePathFor(mod, spec);
  return mod.path;
}

/**
 * Topologically order functions bottom-up (pure leaves first -> callers -> effectful adapters).
 * Safely falls back to declaration order if cycles exist (e.g. allow_fn_cycles: true).
 */
export function orderFunctionsBottomUp(spec) {
  const fnMap = new Map();
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      fnMap.set(qid, { mod, fn, qid });
    }
  }

  const visited = new Set();
  const visiting = new Set();
  const ordered = [];

  function visit(qid) {
    if (visited.has(qid) || visiting.has(qid)) return;
    const entry = fnMap.get(qid);
    if (!entry) return;
    visiting.add(qid);
    for (const dep of entry.fn.depends_on ?? []) {
      if (fnMap.has(dep)) visit(dep);
    }
    visiting.delete(qid);
    visited.add(qid);
    ordered.push(entry);
  }

  // Visit pure modules first so leaves appear at the top of the queue
  const entries = [...fnMap.values()].sort((a, b) => {
    const aPure = (a.mod.allowed_effects ?? []).length === 0 ? 0 : 1;
    const bPure = (b.mod.allowed_effects ?? []).length === 0 ? 0 : 1;
    if (aPure !== bPure) return aPure - bPure;
    return a.qid.localeCompare(b.qid);
  });

  for (const e of entries) visit(e.qid);
  return ordered;
}

function renderPortPlanMarkdown(plan) {
  const lines = [
    `# Port Plan: ${plan.project} (${plan.from_language} → ${plan.to_language})`,
    '',
    `Generated deterministically by \`blood-builder port\`. Structural skeleton is already emitted in \`${plan.out_dir}\`.`,
    '',
    '## Agent Workflow',
    'Walk the queue below **top to bottom** (pure leaves first → callers → effectful adapters).',
    'For each function:',
    '1. Read the extracted `source_body` from `port_queue.json` and the compact `slice` contract.',
    `2. Translate only the logic inside \`// @blood-planner:begin-body:<id>\` / \`end-body:<id>\` in the target file.`,
    `3. Run \`blood-builder verify ${join(plan.out_dir, 'spec.json')} --out ${plan.out_dir}\` after each batch.`,
    '',
    '## Ordered Port Queue',
    '',
    '| # | Function | Kind | Target File | Source Body | Slice Est. Tokens |',
    '|---:|---|---|---|---|---:|'
  ];
  plan.queue.forEach((item, idx) => {
    const kind = item.is_pure ? 'pure' : `effects: ${item.needs.join(', ') || 'mod'}`;
    const hasSrc = item.source_body && item.source_body.trim().length > 0 ? 'yes' : 'empty';
    lines.push(`| ${idx + 1} | \`${item.fn_id}\` | ${kind} | \`${item.target_file}\` | ${hasSrc} | ~${item.slice_est_tokens} |`);
  });
  return lines.join('\n') + '\n';
}

/**
 * Deterministically port a project spec and scaffold the full target-language
 * skeleton (go.mod / Cargo.toml / package.blood, modules, types, signatures,
 * SQL migrations, frontend files, and test stubs) plus a bottom-up agent queue
 * (`port_queue.json` and `PORT_PLAN.md`) containing extracted source marker bodies
 * and compact context slices.
 */
export function portProject(specPath, options = {}) {
  const absSpec = resolve(specPath);
  const srcDir = resolve(options.srcDir ?? dirname(absSpec));
  const toLang = String(options.toLanguage ?? '').trim().toLowerCase();

  if (!VALID_LANGUAGES.has(toLang)) {
    throw new Error(`Invalid target language "${options.toLanguage}". Expected one of: blood, go, rust.`);
  }

  const outDir = resolve(options.outDir ?? `${srcDir}-${toLang}`);
  const srcSpec = JSON.parse(readFileSync(absSpec, 'utf8'));
  const fromLang = srcSpec.project?.language ?? 'blood';

  const targetSpec = canonicalizeSpec({
    ...srcSpec,
    project: {
      ...srcSpec.project,
      language: toLang
    }
  });

  mkdirSync(outDir, { recursive: true });
  const targetSpecPath = join(outDir, 'spec.json');
  writeFileSync(targetSpecPath, stringifyCanonical(targetSpec), 'utf8');

  // Preserve visual layout coordinates in the ported project
  const srcLayoutPath = join(srcDir, 'spec.layout.json');
  const targetLayoutPath = join(outDir, 'spec.layout.json');
  if (existsSync(srcLayoutPath) && srcLayoutPath !== targetLayoutPath) {
    copyFileSync(srcLayoutPath, targetLayoutPath);
  }

  // Generate full deterministic target skeleton
  const codegen = generateCode(targetSpec, outDir, { language: toLang });

  // Build bottom-up translation queue with extracted source marker bodies + slices
  const ordered = orderFunctionsBottomUp(targetSpec);
  const queue = ordered.map(({ mod, fn, qid }) => {
    const srcBodyRes = readFunctionBody(srcSpec, srcDir, qid);
    const slice = buildSlice(targetSpec, qid, { outDir });
    const sliceJson = JSON.stringify(slice);
    return {
      fn_id: qid,
      module_id: mod.id,
      is_pure: Boolean(fn.is_pure),
      needs: fn.needs ?? [],
      depends_on: fn.depends_on ?? [],
      source_language: fromLang,
      source_file: srcBodyRes.file,
      source_body: srcBodyRes.body ?? '',
      target_language: toLang,
      target_file: targetFilePathFor(targetSpec, mod),
      marker_begin: `// @blood-planner:begin-body:${qid}`,
      marker_end: `// @blood-planner:end-body:${qid}`,
      slice_est_tokens: Math.max(1, Math.round(sliceJson.length / 4)),
      slice
    };
  });

  const plan = {
    project: targetSpec.project.name,
    from_language: fromLang,
    to_language: toLang,
    src_dir: srcDir,
    out_dir: outDir,
    spec_path: targetSpecPath,
    files_generated: codegen.files.length,
    functions_to_port: queue.length,
    queue
  };

  const queuePath = join(outDir, 'port_queue.json');
  const mdPath = join(outDir, 'PORT_PLAN.md');
  writeFileSync(queuePath, JSON.stringify(plan, null, 2) + '\n', 'utf8');
  writeFileSync(mdPath, renderPortPlanMarkdown(plan), 'utf8');

  return {
    ...plan,
    queue_path: queuePath,
    plan_md_path: mdPath
  };
}
