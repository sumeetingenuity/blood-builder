import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { normalizeInvariant, qualifiedFnId } from './canonical.mjs';
import { generateGoCode, readGoFunctionBody } from './codegen_go.mjs';
import { generateRustCode, readRustFunctionBody } from './codegen_rust.mjs';
import { generateKotlinCode, readKotlinFunctionBody } from './codegen_kotlin.mjs';

const BEGIN_RE = /^([ \t]*)\/\/ @blood-planner:begin-body:([^\s]+)\s*$/;
const END_RE = /^([ \t]*)\/\/ @blood-planner:end-body:([^\s]+)\s*$/;

const EFFECT_TO_CAP = new Map([
  ['Fs', '.Fs'],
  ['Net', '.Net'],
  ['Process', '.Process'],
  ['Env', '.Env'],
  ['Stdio', '.Stdio'],
  ['Tty', '.Tty'],
  ['Clock', '.Clock'],
  ['Random', '.Random'],
  ['Db', '.Db'],
  ['Scheduler', '.Scheduler']
]);

const KNOWN_MOCK_LAYERS = new Map([
  ['std.sys.Fs', 'std.sys.MemFs'],
  ['std.sys.Clock', 'std.sys.Clock.Fixed'],
  ['std.sys.Env', 'std.sys.Env.Test'],
  ['std.sys.Stdio', 'std.sys.Stdio.Capture'],
  ['std.sys.Random', 'std.sys.Random.Fixed'],
  ['sql.Db', 'sql.sqlite.Memory'],
  ['std.tasks.Tasks', 'std.tasks.Tasks.Deterministic']
]);

export function beginMarker(fnId) {
  return `// @blood-planner:begin-body:${fnId}`;
}

export function endMarker(fnId) {
  return `// @blood-planner:end-body:${fnId}`;
}

/**
 * Extract all marker-delimited function bodies from an existing .blood file.
 * Returns Map<fnId, { body: string, signature: string | null }>.
 */
export function extractBodies(sourceText) {
  const bodies = new Map();
  if (!sourceText) return bodies;
  const lines = sourceText.split(/\r?\n/);
  let currentId = null;
  let currentLines = [];
  let currentSig = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (currentId === null) {
      const m = line.match(BEGIN_RE);
      if (m) {
        currentId = m[2];
        currentLines = [];
        // Scan upward for the enclosing fn signature line for mismatch detection
        currentSig = null;
        for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
          const prev = lines[j].trim();
          if (/^(pub |priv )?fn /.test(prev)) {
            currentSig = prev.replace(/\s*\{\s*$/, '').trim();
            break;
          }
        }
      }
    } else {
      const m = line.match(END_RE);
      if (m && m[2] === currentId) {
        bodies.set(currentId, { body: currentLines.join('\n'), signature: currentSig });
        currentId = null;
        currentLines = [];
        currentSig = null;
      } else {
        currentLines.push(line);
      }
    }
  }
  return bodies;
}

/**
 * Replace a single function body inside an existing .blood file while leaving
 * every structural signature and other function body completely untouched.
 */
export function replaceBodyInSource(sourceText, fnId, newBody) {
  const lines = sourceText.split(/\r?\n/);
  let startIdx = -1;
  let endIdx = -1;
  let indent = '    ';

  for (let i = 0; i < lines.length; i++) {
    const bm = lines[i].match(BEGIN_RE);
    if (bm && bm[2] === fnId) {
      startIdx = i;
      indent = bm[1] || '    ';
      continue;
    }
    if (startIdx !== -1) {
      const em = lines[i].match(END_RE);
      if (em && em[2] === fnId) {
        endIdx = i;
        break;
      }
    }
  }

  if (startIdx === -1 || endIdx === -1) {
    return { found: false, source: sourceText };
  }

  const normalizedBody = String(newBody ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '');
  const bodyLines = normalizedBody === '' ? [] : normalizedBody.split('\n').map((l) => {
    if (l.trim() === '') return '';
    return l.startsWith(indent) ? l : `${indent}${l}`;
  });

  const nextLines = [
    ...lines.slice(0, startIdx + 1),
    ...bodyLines,
    ...lines.slice(endIdx)
  ];
  return { found: true, source: nextLines.join('\n') };
}

function formatParam(p, typeQualifier) {
  const modePrefix = p.mode === 'mut' ? 'mut ' : p.mode === 'move' ? 'move ' : '';
  const ty = typeQualifier ? typeQualifier(p.type) : p.type;
  return `${modePrefix}${p.name}: ${ty}`;
}

export function rowTypeNameFor(tbl) {
  if (tbl.row_type) return tbl.row_type;
  return `${tbl.name.charAt(0).toUpperCase()}${tbl.name.slice(1).replace(/_([a-z])/g, (_, c) => c.toUpperCase())}Row`;
}

function sqlTypeToBlood(sqlType, nullable) {
  let base = 'str';
  if (sqlType === 'INTEGER') base = 'i64';
  else if (sqlType === 'REAL') base = 'f64';
  else if (sqlType === 'BLOB') base = 'Vec<u8>';
  else if (sqlType === 'BOOLEAN') base = 'bool';
  return nullable ? `Option<${base}>` : base;
}

export function renderTableRowStruct(tbl) {
  const name = rowTypeNameFor(tbl);
  const lines = [];
  if (tbl.doc) lines.push(`/// ${tbl.doc}`);
  lines.push(`/// Row mapping for SQL table "${tbl.name}".`);
  lines.push(`@derive(sql.Row, Eq, Show) pub struct ${name} {`);
  for (const col of tbl.columns ?? []) {
    lines.push(`    pub ${col.name}: ${sqlTypeToBlood(col.type, Boolean(col.nullable))},`);
  }
  lines.push('}');
  return lines.join('\n');
}

export function renderSqlMigration(spec) {
  const engine = spec.project?.database?.engine ?? 'none';
  const tables = spec.tables ?? [];
  if (engine === 'none' || tables.length === 0) return null;
  const lines = [
    `-- Generated by blood-planner for "${spec.project.name}" (engine: ${engine})`,
    `-- Compatible with pkg/sql migrations (sql.migrate).`,
    ''
  ];
  for (const tbl of tables) {
    lines.push(`CREATE TABLE IF NOT EXISTS ${tbl.name} (`);
    const colDefs = (tbl.columns ?? []).map((c) => {
      const parts = [`    ${c.name} ${c.type}`];
      if (c.primary_key) parts.push('PRIMARY KEY');
      if (!c.nullable && !c.primary_key) parts.push('NOT NULL');
      if (c.unique) parts.push('UNIQUE');
      if (c.default !== undefined && c.default !== '') parts.push(`DEFAULT ${c.default}`);
      if (c.references) parts.push(`REFERENCES ${c.references}`);
      return parts.join(' ');
    });
    lines.push(colDefs.join(',\n'));
    lines.push(');');
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function buildTypeNamespaceMap(spec) {
  const map = new Map();
  for (const mod of spec?.modules ?? []) {
    const ns = mod.namespace ?? `${spec.project.name.replace(/-/g, '_')}.${mod.id}`;
    for (const td of mod.types ?? []) {
      if (!map.has(td.name)) {
        map.set(td.name, { moduleId: mod.id, namespace: ns, qualified: `${ns}.${td.name}` });
      }
    }
    for (const tbl of (spec?.tables ?? []).filter((t) => t.module_id === mod.id)) {
      const rname = rowTypeNameFor(tbl);
      if (!map.has(rname)) {
        map.set(rname, { moduleId: mod.id, namespace: ns, qualified: `${ns}.${rname}` });
      }
    }
  }
  return map;
}

export function qualifyTypeExpr(typeExpr, currentModId, typeNsMap) {
  if (!typeExpr || !typeNsMap || typeNsMap.size === 0) return typeExpr;
  return String(typeExpr).replace(/(?<![.\w])([A-Z][a-zA-Z0-9_]*)(?![\w])/g, (match) => {
    const owner = typeNsMap.get(match);
    if (owner && owner.moduleId !== currentModId) {
      return owner.qualified;
    }
    return match;
  });
}

export function formatFunctionSignature(fn, options = {}) {
  const qualify = options.qualifyType ?? null;
  const vis = fn.visibility ?? 'pub';
  const params = (fn.params ?? []).map((p) => formatParam(p, qualify)).join(', ');
  const ret = qualify ? qualify(fn.returns) : fn.returns;
  let sig = `${vis} fn ${fn.name}(${params}) -> ${ret}`;
  if (Array.isArray(fn.needs) && fn.needs.length > 0) {
    sig += ` needs { ${fn.needs.join(', ')} }`;
  }
  if (Array.isArray(fn.fails) && fn.fails.length > 0) {
    const fails = qualify ? fn.fails.map((e) => qualify(e)) : fn.fails;
    sig += ` fails { ${fails.join(', ')} }`;
  }
  const invs = (fn.invariants ?? []).map(normalizeInvariant);
  const pres = invs.filter((i) => i.kind === 'pre');
  const posts = invs.filter((i) => i.kind === 'post');
  for (const pre of pres) {
    sig += ` requires ${pre.expr}`;
  }
  for (const post of posts) {
    sig += ` ensures { r => ${post.expr} }`;
  }
  return sig;
}

function renderTypeDef(td) {
  const lines = [];
  if (td.doc) {
    for (const dl of String(td.doc).split('\n')) {
      lines.push(`/// ${dl}`);
    }
  }
  const vis = td.visibility ?? 'pub';
  const derives = Array.isArray(td.derives) && td.derives.length > 0 ? `@derive(${td.derives.join(', ')}) ` : '';
  if (td.kind === 'struct') {
    const fields = td.fields ?? [];
    if (fields.length === 0) {
      lines.push(`${derives}${vis} struct ${td.name} {}`);
    } else {
      lines.push(`${derives}${vis} struct ${td.name} {`);
      for (const f of fields) {
        const fvis = f.visibility ? `${f.visibility} ` : '';
        const def = f.default !== undefined ? ` = ${f.default}` : '';
        lines.push(`    ${fvis}${f.name}: ${f.type}${def},`);
      }
      lines.push('}');
    }
  } else if (td.kind === 'enum') {
    const variants = td.variants ?? [];
    lines.push(`${derives}${vis} enum ${td.name} {`);
    for (const v of variants) {
      if (Array.isArray(v.fields) && v.fields.length > 0) {
        const fl = v.fields.map((f) => `${f.name}: ${f.type}`).join(', ');
        lines.push(`    ${v.name} { ${fl} },`);
      } else if (v.payload) {
        lines.push(`    ${v.name}(${v.payload}),`);
      } else {
        lines.push(`    ${v.name},`);
      }
    }
    lines.push('}');
  }
  return lines.join('\n');
}

function renderStateMachineType(sm) {
  const lines = [];
  if (sm.doc) {
    for (const dl of String(sm.doc).split('\n')) {
      lines.push(`/// ${dl}`);
    }
  }
  lines.push(`/// State machine "${sm.id}" (initial: ${sm.initial})`);
  lines.push(`@derive(Copy, Eq, Show)`);
  lines.push(`pub enum ${sm.name}State {`);
  for (const st of sm.states ?? []) {
    lines.push(`    ${st},`);
  }
  lines.push('}');
  lines.push('');
  lines.push(`@derive(Copy, Eq, Show)`);
  lines.push(`pub enum ${sm.name}Event {`);
  for (const ev of sm.events ?? []) {
    lines.push(`    ${ev},`);
  }
  lines.push('}');
  return lines.join('\n');
}

function defaultStubBody(fn, qid) {
  if (fn.returns === '()') {
    return `    // TODO(blood-planner): implement ${qid}`;
  }
  return `    // TODO(blood-planner): implement ${qid} -> ${fn.returns}`;
}

export function renderModuleBlood(spec, mod, existingBodies = new Map()) {
  const ns = mod.namespace ?? `${spec.project.name.replace(/-/g, '_')}.${mod.id}`;
  const typeNsMap = buildTypeNamespaceMap(spec);
  const qualifyType = (expr) => qualifyTypeExpr(expr, mod.id, typeNsMap);
  const lines = [
    `// Generated by blood-planner from spec.json (schema_version: ${spec.schema_version}).`,
    `// Do NOT edit signatures outside @blood-planner markers; update spec.json via patch instead.`,
    ''
  ];
  if (mod.doc) {
    for (const dl of String(mod.doc).split('\n')) {
      lines.push(`/// ${dl}`);
    }
  }
  lines.push(`namespace ${ns}`);
  if ((mod.imports ?? []).length > 0) {
    lines.push(`// arch-deps: ${mod.imports.join(', ')} (Blood uses qualified namespace dot paths)`);
  }
  if ((mod.allowed_effects ?? []).length > 0) {
    lines.push(`// allowed-effects: { ${mod.allowed_effects.join(', ')} }`);
  } else {
    lines.push('// allowed-effects: {} (pure module)');
  }
  lines.push('');

  for (const td of mod.types ?? []) {
    lines.push(renderTypeDef(td));
    lines.push('');
  }

  // Emit @derive(sql.Row) structs for tables attached to this module
  const modTables = (spec.tables ?? []).filter((t) => t.module_id === mod.id);
  for (const tbl of modTables) {
    lines.push(renderTableRowStruct(tbl));
    lines.push('');
  }

  // Emit state machines attached to this module
  const modSms = (spec.state_machines ?? []).filter((sm) => sm.module_id === mod.id);
  for (const sm of modSms) {
    lines.push(renderStateMachineType(sm));
    lines.push('');
  }

  const signatureChanges = [];
  const usedIds = new Set();

  for (const fn of mod.functions ?? []) {
    const qid = qualifiedFnId(mod.id, fn.id);
    usedIds.add(qid);
    if (fn.doc) {
      for (const dl of String(fn.doc).split('\n')) {
        lines.push(`/// ${dl}`);
      }
    }
    const invs = (fn.invariants ?? []).map(normalizeInvariant);
    const propInvs = invs.filter((i) => i.kind === 'property' || i.kind === 'state');
    if (propInvs.length > 0) {
      for (const inv of propInvs) {
        lines.push(`/// invariant (${inv.kind}): ${inv.expr}`);
      }
    }

    // Hint deterministic concurrency scope when function specifies max_concurrency
    if (fn.max_concurrency) {
      lines.push(`/// concurrency: scope(max_concurrency = ${fn.max_concurrency})`);
    }

    const sig = formatFunctionSignature(fn, { qualifyType });
    const existing = existingBodies.get(qid);
    if (existing && existing.signature) {
      const normalizedNew = sig.replace(/\s+/g, ' ').trim();
      const normalizedOld = existing.signature.replace(/\s+/g, ' ').trim();
      if (normalizedNew !== normalizedOld) {
        signatureChanges.push({
          fn_id: qid,
          previous_signature: existing.signature,
          new_signature: sig
        });
      }
    }

    lines.push(`${sig} {`);
    lines.push(`    ${beginMarker(qid)}`);
    if (existing !== undefined) {
      if (existing.body.length > 0) {
        lines.push(existing.body);
      }
    } else if (fn.impl_mode === 'external') {
      lines.push(`    // external implementation bound for ${qid}`);
    } else {
      lines.push(defaultStubBody(fn, qid));
    }
    lines.push(`    ${endMarker(qid)}`);
    lines.push('}');
    lines.push('');
  }

  const orphanedBodies = [];
  for (const [id, data] of existingBodies.entries()) {
    if (!usedIds.has(id)) {
      orphanedBodies.push({ fn_id: id, signature: data.signature, body: data.body });
    }
  }

  return {
    content: `${lines.join('\n').trimEnd()}\n`,
    signatureChanges,
    orphanedBodies
  };
}

export function renderModuleTestsBlood(spec, mod, existingBodies = new Map()) {
  const ns = mod.namespace ?? `${spec.project.name.replace(/-/g, '_')}.${mod.id}`;
  const neededEffects = new Set();
  for (const fn of mod.functions ?? []) {
    for (const eff of fn.needs ?? []) neededEffects.add(eff);
  }
  const modSms = (spec.state_machines ?? []).filter((sm) => sm.module_id === mod.id);

  const lines = [
    `// Generated verification & mock scaffolds for module "${mod.id}".`,
    `namespace ${ns}.tests`,
    ''
  ];

  // Emit provide { ... } mock layer scaffolds for declared effects
  const mockProviders = [];
  for (const eff of [...neededEffects].sort()) {
    if (KNOWN_MOCK_LAYERS.has(eff)) {
      mockProviders.push(KNOWN_MOCK_LAYERS.get(eff));
    } else {
      const safeName = eff.split('.').pop();
      lines.push(`// Mock scaffold for effect "${eff}"`);
      lines.push(`// layer ${safeName}.Mock: ${eff} { ... }`);
      mockProviders.push(`${eff}.Mock`);
    }
  }
  if (mockProviders.length > 0) {
    lines.push('');
  }

  for (const fn of mod.functions ?? []) {
    const qid = qualifiedFnId(mod.id, fn.id);
    const invs = (fn.invariants ?? []).map(normalizeInvariant);
    const testId = `test:${qid}`;
    const existing = existingBodies.get(testId);
    const fnNeeds = fn.needs ?? [];
    const allKnownMocks = fnNeeds.every((e) => KNOWN_MOCK_LAYERS.has(e));
    const fnEffects = fnNeeds.map((e) => KNOWN_MOCK_LAYERS.get(e) ?? `${e}.Mock`);

    if (invs.length === 0 && !existing) {
      continue;
    }

    // sql.sqlite.Memory requires std.sys.Clock.Live in provide
    const providedLayers = [...fnEffects];
    if (fnNeeds.includes('sql.Db') && !providedLayers.includes('std.sys.Clock.Fixed') && !providedLayers.includes('std.sys.Clock.Live')) {
      providedLayers.unshift('std.sys.Clock.Live');
    }

    lines.push(`/// Contract verification stub for ${qid}`);
    lines.push(`test "verify ${fn.name}" (seed: u64, mut random: std.Tape) {`);
    lines.push(`    ${beginMarker(testId)}`);
    if (existing !== undefined) {
      if (existing.body.length > 0) lines.push(existing.body);
    } else if (fnEffects.length > 0 && !allKnownMocks) {
      lines.push(`    // TODO: implement mock layers for custom effects: ${fnNeeds.filter((e) => !KNOWN_MOCK_LAYERS.has(e)).join(', ')}`);
      lines.push(`    // provide { ${providedLayers.join(', ')} } {`);
      lines.push(`    let _sample = random.pick(100)`);
      for (const inv of invs) {
        lines.push(`    // [${inv.kind}] ${inv.expr}`);
      }
      lines.push(`    // assert <contract holds for ${qid}>`);
      lines.push(`    // }`);
    } else {
      const indent = providedLayers.length > 0 ? '        ' : '    ';
      if (providedLayers.length > 0) {
        lines.push(`    provide { ${providedLayers.join(', ')} } {`);
      }
      lines.push(`${indent}let _sample = random.pick(100)`);
      for (const inv of invs) {
        lines.push(`${indent}// [${inv.kind}] ${inv.expr}`);
      }
      lines.push(`${indent}// assert <contract holds for ${qid}>`);
      if (providedLayers.length > 0) {
        lines.push('    }');
      }
    }
    lines.push(`    ${endMarker(testId)}`);
    lines.push('}');
    lines.push('');
  }

  for (const sm of modSms) {
    const testId = `test:sm:${sm.id}`;
    const existing = existingBodies.get(testId);
    lines.push(`/// State-machine verification stub for ${sm.id}`);
    lines.push(`test "verify state machine ${sm.id}" {`);
    lines.push(`    ${beginMarker(testId)}`);
    if (existing !== undefined) {
      if (existing.body.length > 0) lines.push(existing.body);
    } else {
      lines.push(`    // Verify initial=${sm.initial}, states=[${(sm.states ?? []).join(', ')}]`);
      for (const inv of sm.invariants ?? []) {
        const n = normalizeInvariant(inv);
        lines.push(`    // [${n.kind}] ${n.expr}`);
      }
      lines.push(`    // pkg/verify: let sp = verify.spec<Model, ${sm.name}State, ${sm.name}Event>(model)`);
    }
    lines.push(`    ${endMarker(testId)}`);
    lines.push('}');
    lines.push('');
  }

  if (lines.length <= 4) {
    return null;
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function formatDepEntry(dep) {
  const parts = [`name: "${dep.name}"`];
  if (dep.source === '.Blood') {
    parts.push('source: .Blood');
  } else if (dep.source === '.Path') {
    parts.push(`source: .Path { path: "${dep.path}" }`);
  } else if (dep.source === '.Git') {
    const refPart = dep.rev ? `rev: "${dep.rev}"` : `tag: "${dep.tag}"`;
    parts.push(`source: .Git { url: "${dep.url}", ${refPart} }`);
  }
  if (Array.isArray(dep.caps) && dep.caps.length > 0) {
    const normCaps = [...new Set(dep.caps.map((c) => (c.startsWith('.') ? c : `.${c}`)))].sort();
    parts.push(`caps: [${normCaps.join(', ')}]`);
  }
  return `        Dep { ${parts.join(', ')} }`;
}

export function renderPackageBlood(spec) {
  const caps = new Set();
  for (const eff of spec.project.allowed_global_effects ?? []) {
    const short = eff.split('.').pop();
    if (EFFECT_TO_CAP.has(short)) {
      caps.add(EFFECT_TO_CAP.get(short));
    }
  }
  const dbEngine = spec.project?.database?.engine ?? 'none';
  if (dbEngine === 'sqlite') {
    caps.add('.Clock');
    caps.add('.Fs');
  } else if (dbEngine === 'postgres') {
    caps.add('.Clock');
    caps.add('.Fs');
    caps.add('.Net');
    caps.add('.Random');
  }

  const allDeps = [...(spec.dependencies ?? [])];
  const hasDep = (n) => allDeps.some((d) => d.name === n);
  if (dbEngine !== 'none' && !hasDep('sql')) {
    allDeps.push({ name: 'sql', source: '.Blood', caps: ['.Clock'] });
  }
  if (dbEngine === 'sqlite' && !hasDep('sql.sqlite') && !hasDep('bsqlite')) {
    allDeps.push({ name: 'sql.sqlite', source: '.Blood', caps: ['.Clock', '.Fs'] });
  } else if (dbEngine === 'postgres' && !hasDep('pg') && !hasDep('sql.pg')) {
    allDeps.push({ name: 'sql.pg', source: '.Blood', caps: ['.Clock', '.Fs', '.Net', '.Random'] });
  }
  const hasCronJob = (spec.jobs ?? []).some((j) => (j.mode ?? 'cron') === 'cron');
  if (hasCronJob && !hasDep('schedule')) {
    allDeps.push({ name: 'schedule', source: '.Blood', caps: ['.Clock'] });
  }

  const prodDeps = allDeps.filter((d) => !d.test_only);
  const testDeps = allDeps.filter((d) => d.test_only);
  const grants = [];
  for (const d of allDeps) {
    for (const g of d.grants ?? []) {
      const via = (g.via ?? []).map((v) => `"${v}"`).join(', ');
      const gcaps = (g.caps ?? []).map((c) => (c.startsWith('.') ? c : `.${c}`)).join(', ');
      grants.push(`        Grant { via: [${via}], caps: [${gcaps}] }`);
    }
  }

  const capsList = [...caps].sort();
  const pkgName = spec.project.name.replace(/-/g, '_');
  const lines = [
    `/// Generated by blood-planner from spec.json for "${spec.project.name}".`,
    `Package {`,
    `    name: "${pkgName}"`,
    `    src: "src"`,
    `    caps: [${capsList.join(', ')}]`,
    `    test_caps: [${capsList.join(', ')}]`
  ];
  if (prodDeps.length > 0) {
    lines.push('    deps: [');
    for (const d of prodDeps) lines.push(formatDepEntry(d));
    lines.push('    ]');
  }
  if (testDeps.length > 0) {
    lines.push('    test_deps: [');
    for (const d of testDeps) lines.push(formatDepEntry(d));
    lines.push('    ]');
  }
  if (grants.length > 0) {
    lines.push('    grants: [');
    for (const g of grants) lines.push(g);
    lines.push('    ]');
  }
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

function testFilePathFor(modPath) {
  if (modPath.endsWith('.blood')) {
    return `${modPath.slice(0, -'.blood'.length)}_tests.blood`;
  }
  return `${modPath}_tests.blood`;
}

/**
 * Translate a Spec AST to deterministic .blood files under outDir,
 * preserving hand-written / agent-written code inside @blood-planner markers verbatim.
 */
export function renderFrontendFiles(spec) {
  const fe = spec.project?.frontend;
  if (!fe || fe.engine === 'none') return [];
  const pubDir = fe.public_dir ?? 'web';
  const title = fe.title ?? spec.project.name;
  const pages = spec.pages ?? [];

  if (fe.engine === 'htmx_alpine') {
    const navLinks = pages.length
      ? pages.map((p) => `<button class="nav-pill" hx-get="${p.route}" hx-target="#main-panel" hx-swap="innerHTML">${p.title}</button>`).join('\n      ')
      : `<button class="nav-pill" hx-get="/api/health" hx-target="#main-panel" hx-swap="innerHTML">Status</button>`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <link rel="stylesheet" href="/static/app.css" />
  <!-- Zero-build frontend stack: HTMX + Alpine.js served alongside your Blood binary -->
  <script src="https://unpkg.com/htmx.org@2.0.4" defer></script>
  <script src="https://unpkg.com/alpinejs@3.14.8/dist/cdn.min.js" defer></script>
</head>
<body x-data="{ menuOpen: false }">
  <header class="site-header">
    <h1>${title}</h1>
    <nav class="site-nav">
      ${navLinks}
    </nav>
  </header>
  <main id="main-panel" class="site-main">
    <section class="welcome-card">
      <h2>Welcome to ${title}</h2>
      <p>Powered by a fast Blood backend with HTMX partial updates and Alpine.js client state.</p>
    </section>
  </main>
</body>
</html>
`;
    const css = `body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f8fb; color: #1f2937; }
.site-header { display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; background: #ffffff; border-bottom: 1px solid #e5e7eb; }
.site-header h1 { margin: 0; font-size: 18px; }
.site-nav { display: flex; gap: 8px; }
.nav-pill { border: 1px solid #d1d5db; background: #ffffff; color: #1f2937; border-radius: 999px; padding: 6px 14px; cursor: pointer; }
.nav-pill:hover { background: #eff6ff; border-color: #60a5fa; }
.site-main { max-width: 960px; margin: 28px auto; padding: 0 20px; }
.welcome-card { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04); }
`;
    return [
      { relative_path: `${pubDir}/index.html`, content: html, kind: 'frontend' },
      { relative_path: `${pubDir}/app.css`, content: css, kind: 'frontend' }
    ];
  }

  if (fe.engine === 'static') {
    return [
      {
        relative_path: `${pubDir}/index.html`,
        content: `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>Static frontend for ${spec.project.name}.</p></body></html>\n`,
        kind: 'frontend'
      }
    ];
  }

  return [];
}

export function generateCode(spec, outDir, options = {}) {
  const lang = options.language ?? spec.project?.language ?? 'blood';
  if (lang === 'go') {
    return generateGoCode(spec, outDir, options, {
      renderSqlMigration,
      renderFrontendFiles
    });
  }
  if (lang === 'rust') {
    return generateRustCode(spec, outDir, options, {
      renderSqlMigration,
      renderFrontendFiles
    });
  }
  if (lang === 'kotlin') {
    return generateKotlinCode(spec, outDir, options, {
      renderSqlMigration
    });
  }

  const targetRoot = resolve(outDir);
  mkdirSync(targetRoot, { recursive: true });

  const files = [];
  const signatureChanges = [];
  const orphanedBodies = [];

  if (options.emitPackage !== false) {
    const pkgPath = join(targetRoot, 'package.blood');
    const content = renderPackageBlood(spec);
    if (!options.dryRun) {
      writeFileSync(pkgPath, content, 'utf8');
    }
    files.push({ path: pkgPath, relative_path: 'package.blood', kind: 'manifest', bytes: Buffer.byteLength(content) });
  }

  // Emit SQL migration when database + tables are configured
  const migrationSql = renderSqlMigration(spec);
  if (migrationSql) {
    const migDir = spec.project?.database?.migrations_dir ?? 'migrations';
    const relMig = join(migDir, '0001_init.sql');
    const absMig = join(targetRoot, relMig);
    if (!options.dryRun) {
      mkdirSync(dirname(absMig), { recursive: true });
      writeFileSync(absMig, migrationSql, 'utf8');
    }
    files.push({ path: absMig, relative_path: relMig, kind: 'migration', bytes: Buffer.byteLength(migrationSql) });
  }

  // Emit frontend starter files (only create if absent so hand-edited templates aren't clobbered)
  for (const feFile of renderFrontendFiles(spec)) {
    const absFe = join(targetRoot, feFile.relative_path);
    if (!existsSync(absFe)) {
      if (!options.dryRun) {
        mkdirSync(dirname(absFe), { recursive: true });
        writeFileSync(absFe, feFile.content, 'utf8');
      }
      files.push({ path: absFe, relative_path: feFile.relative_path, kind: feFile.kind, bytes: Buffer.byteLength(feFile.content) });
    }
  }

  for (const mod of spec.modules ?? []) {
    const relPath = mod.path;
    const absPath = join(targetRoot, relPath);
    const existingText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
    const existingBodies = extractBodies(existingText);
    const rendered = renderModuleBlood(spec, mod, existingBodies);

    if (!options.dryRun) {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, rendered.content, 'utf8');
    }
    files.push({
      path: absPath,
      relative_path: relPath,
      kind: 'module',
      module_id: mod.id,
      preserved_bodies: existingBodies.size,
      bytes: Buffer.byteLength(rendered.content)
    });
    signatureChanges.push(...rendered.signatureChanges);
    orphanedBodies.push(...rendered.orphanedBodies);

    // Companion verification & mock scaffold file
    const relTestPath = testFilePathFor(relPath);
    const absTestPath = join(targetRoot, relTestPath);
    const existingTestText = existsSync(absTestPath) ? readFileSync(absTestPath, 'utf8') : '';
    const existingTestBodies = extractBodies(existingTestText);
    const testContent = renderModuleTestsBlood(spec, mod, existingTestBodies);
    if (testContent) {
      if (!options.dryRun) {
        mkdirSync(dirname(absTestPath), { recursive: true });
        writeFileSync(absTestPath, testContent, 'utf8');
      }
      files.push({
        path: absTestPath,
        relative_path: relTestPath,
        kind: 'tests',
        module_id: mod.id,
        preserved_bodies: existingTestBodies.size,
        bytes: Buffer.byteLength(testContent)
      });
    }
  }

  return {
    out_dir: targetRoot,
    files,
    signature_changes: signatureChanges,
    orphaned_bodies: orphanedBodies
  };
}

/**
 * Read the current marker body for a single function ID from outDir.
 */
export function readFunctionBody(spec, outDir, fnId) {
  if (spec.project?.language === 'go') {
    return readGoFunctionBody(spec, outDir, fnId);
  }
  if (spec.project?.language === 'rust') {
    return readRustFunctionBody(spec, outDir, fnId);
  }
  if (spec.project?.language === 'kotlin') {
    return readKotlinFunctionBody(spec, outDir, fnId);
  }
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      if (qid === fnId || fn.id === fnId) {
        const absPath = join(resolve(outDir), mod.path);
        if (!existsSync(absPath)) {
          return { found: false, file: absPath, qid, body: null };
        }
        const bodies = extractBodies(readFileSync(absPath, 'utf8'));
        const entry = bodies.get(qid);
        return {
          found: entry !== undefined,
          file: absPath,
          qid,
          body: entry?.body ?? null,
          signature: entry?.signature ?? null
        };
      }
    }
  }
  return { found: false, file: null, qid: fnId, body: null };
}
