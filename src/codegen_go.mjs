import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { normalizeInvariant, qualifiedFnId } from './canonical.mjs';

const BEGIN_RE = /^([ \t]*)\/\/ @blood-planner:begin-body:([^\s]+)\s*$/;
const END_RE = /^([ \t]*)\/\/ @blood-planner:end-body:([^\s]+)\s*$/;

const FORBIDDEN_GO_IO_TOKENS = [
  'net/http',
  'http.Get',
  'http.Post',
  'os.Open',
  'os.ReadFile',
  'os.WriteFile',
  'os.Create',
  'database/sql'
];

function sanitizeIdent(raw) {
  return String(raw ?? '').replace(/[^a-zA-Z0-9_]/g, '_');
}

function toPascal(raw) {
  return sanitizeIdent(raw)
    .split('_')
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function toCamel(raw) {
  const p = toPascal(raw);
  if (!p) return 'val';
  return p[0].toLowerCase() + p.slice(1);
}

function goFuncName(fn) {
  const base = toPascal(fn.name || fn.id);
  return fn.visibility === 'priv' ? toCamel(fn.name || fn.id) : base;
}

export function goFilePathFor(mod) {
  const pkg = sanitizeIdent(mod.id).toLowerCase();
  return join('internal', pkg, `${pkg}.go`);
}

export function goTestFilePathFor(mod) {
  const pkg = sanitizeIdent(mod.id).toLowerCase();
  return join('internal', pkg, `${pkg}_test.go`);
}

function buildTypeOwnerMap(spec) {
  const owners = new Map();
  for (const mod of spec.modules ?? []) {
    for (const t of mod.types ?? []) {
      owners.set(t.name, mod.id);
      owners.set(t.id, mod.id);
    }
  }
  return owners;
}

function mapGoType(typeExpr, currentModId, typeSetByMod, typeOwners = new Map()) {
  if (!typeExpr) return 'any';
  let t = String(typeExpr).trim();

  // Slices: [T] -> []T
  if (t.startsWith('[') && t.endsWith(']')) {
    return `[]${mapGoType(t.slice(1, -1), currentModId, typeSetByMod, typeOwners)}`;
  }

  // Option<T> -> *T
  const optMatch = t.match(/^Option<(.+)>$/);
  if (optMatch) {
    return `*${mapGoType(optMatch[1], currentModId, typeSetByMod, typeOwners)}`;
  }

  // Primitives
  const primitives = {
    str: 'string',
    string: 'string',
    bool: 'bool',
    u8: 'uint8',
    u16: 'uint16',
    u32: 'uint32',
    u64: 'uint64',
    i8: 'int8',
    i16: 'int16',
    i32: 'int32',
    i64: 'int64',
    f32: 'float32',
    f64: 'float64',
    unit: '',
    '()': ''
  };
  if (Object.prototype.hasOwnProperty.call(primitives, t)) {
    return primitives[t];
  }

  // Cross-module qualified type: other_mod.TypeName
  if (t.includes('.')) {
    const [modId, typeName] = t.split('.', 2);
    if (modId === currentModId) return toPascal(typeName);
    return `${sanitizeIdent(modId).toLowerCase()}.${toPascal(typeName)}`;
  }

  // Local type
  if (typeSetByMod?.get(currentModId)?.has(t)) {
    return toPascal(t);
  }

  // Unqualified type owned by another module (e.g. OrderLine from pricing)
  const owner = typeOwners.get(t);
  if (owner && owner !== currentModId) {
    return `${sanitizeIdent(owner).toLowerCase()}.${toPascal(t)}`;
  }

  return toPascal(t);
}

function zeroReturnFor(goType) {
  if (!goType) return '';
  if (goType === 'string') return '""';
  if (goType === 'bool') return 'false';
  if (/^(u?int\d*|float\d+)$/.test(goType)) return '0';
  if (goType.startsWith('[]') || goType.startsWith('*') || goType === 'any') return 'nil';
  return `${goType}{}`;
}

export function extractGoBodies(sourceText) {
  const bodies = new Map();
  if (!sourceText) return bodies;
  const lines = sourceText.split(/\r?\n/);
  let currentId = null;
  let currentLines = [];

  for (const line of lines) {
    if (currentId === null) {
      const m = line.match(BEGIN_RE);
      if (m) {
        currentId = m[2];
        currentLines = [];
      }
    } else {
      const m = line.match(END_RE);
      if (m && m[2] === currentId) {
        bodies.set(currentId, { body: currentLines.join('\n') });
        currentId = null;
        currentLines = [];
      } else {
        currentLines.push(line);
      }
    }
  }
  return bodies;
}

function buildTypeSetByMod(spec) {
  const map = new Map();
  for (const mod of spec.modules ?? []) {
    const set = new Set();
    for (const t of mod.types ?? []) {
      set.add(t.name);
      set.add(t.id);
    }
    map.set(mod.id, set);
  }
  return map;
}

function collectCrossModuleImports(spec, mod, typeSetByMod, typeOwners) {
  const imps = new Set();
  const projMod = sanitizeIdent(spec.project.name).toLowerCase();
  const scanType = (raw) => {
    let t = String(raw ?? '').trim();
    if (t.startsWith('[') && t.endsWith(']')) t = t.slice(1, -1).trim();
    const optMatch = t.match(/^Option<(.+)>$/);
    if (optMatch) t = optMatch[1].trim();
    if (t.includes('.')) {
      const modId = t.split('.', 1)[0];
      if (modId && modId !== mod.id && typeSetByMod.has(modId)) {
        imps.add(`${projMod}/internal/${sanitizeIdent(modId).toLowerCase()}`);
      }
      return;
    }
    const owner = typeOwners.get(t);
    if (owner && owner !== mod.id && !typeSetByMod.get(mod.id)?.has(t)) {
      imps.add(`${projMod}/internal/${sanitizeIdent(owner).toLowerCase()}`);
    }
  };
  for (const fn of mod.functions ?? []) {
    for (const p of fn.params ?? []) scanType(p.type);
    if (fn.returns) scanType(fn.returns);
  }
  return [...imps].sort();
}

export function renderGoMod(spec) {
  const modName = sanitizeIdent(spec.project.name).toLowerCase();
  const lines = [`module ${modName}`, '', 'go 1.22'];
  const deps = (spec.dependencies ?? []).filter((d) => d && d.name && (d.name.includes('/') || d.name.includes('.')));
  if (deps.length > 0) {
    lines.push('', 'require (');
    for (const d of deps) {
      const ver = d.tag || d.version || 'v0.0.0';
      const normalized = ver.startsWith('v') ? ver : `v${ver}`;
      lines.push(`\t${d.name} ${normalized}`);
    }
    lines.push(')');
  }
  return lines.join('\n') + '\n';
}

export function renderModuleGo(spec, mod, existingBodies = new Map()) {
  const pkg = sanitizeIdent(mod.id).toLowerCase();
  const typeSetByMod = buildTypeSetByMod(spec);
  const typeOwners = buildTypeOwnerMap(spec);
  const pureSet = new Set(spec.project?.policy?.require_pure_modules ?? []);
  const isPureMod = pureSet.has(mod.id) || (mod.allowed_effects ?? []).length === 0;
  const purityViolations = [];
  const imports = collectCrossModuleImports(spec, mod, typeSetByMod, typeOwners);

  const lines = [];
  lines.push(`// Code generated by blood-builder (language=go). Structural signatures are managed by spec.json.`);
  lines.push(`// Place handwritten implementation inside @blood-planner:begin-body / end-body markers.`);
  lines.push(`package ${pkg}`);
  lines.push('');

  if (imports.length > 0) {
    lines.push('import (');
    for (const imp of imports) {
      lines.push(`\t"${imp}"`);
    }
    lines.push(')');
    lines.push('');
  }

  if (mod.doc) {
    lines.push(`// ${mod.doc}`);
  }
  if (isPureMod) {
    lines.push(`// Pure module: zero external I/O or network effects allowed.`);
  } else {
    lines.push(`// Declared effects: ${(mod.allowed_effects ?? []).join(', ')}`);
  }
  lines.push('');

  // Effect boundary interfaces (explicit contract mirrors Blood's needs { ... })
  for (const eff of mod.allowed_effects ?? []) {
    const shortName = eff.split('.').pop();
    const ifaceName = `${toPascal(shortName)}Effect`;
    lines.push(`// ${ifaceName} represents the declared "${eff}" effect boundary.`);
    lines.push(`type ${ifaceName} interface{}`);
    lines.push('');
  }

  // Types (structs & enums)
  const declaredTypeNames = new Set();
  for (const t of mod.types ?? []) {
    const goName = t.visibility === 'priv' ? toCamel(t.name) : toPascal(t.name);
    if (declaredTypeNames.has(goName)) continue;
    declaredTypeNames.add(goName);
    if (t.doc) lines.push(`// ${t.doc}`);
    if (t.kind === 'enum') {
      lines.push(`type ${goName} string`);
      lines.push('');
      if ((t.variants ?? []).length > 0) {
        lines.push('const (');
        for (const v of t.variants) {
          const vName = typeof v === 'string' ? v : v.name;
          lines.push(`\t${goName}${toPascal(vName)} ${goName} = "${vName}"`);
        }
        lines.push(')');
        lines.push('');
      }
    } else {
      lines.push(`type ${goName} struct {`);
      const seenFields = new Set();
      for (const f of t.fields ?? []) {
        const fName = f.visibility === 'priv' ? toCamel(f.name) : toPascal(f.name);
        if (!fName || seenFields.has(fName)) continue;
        seenFields.add(fName);
        const fType = mapGoType(f.type, mod.id, typeSetByMod, typeOwners) || 'any';
        const tag = f.visibility === 'priv' ? '' : ` \`json:"${sanitizeIdent(f.name).toLowerCase()}"\``;
        lines.push(`\t${fName} ${fType}${tag}`);
      }
      lines.push('}');
      lines.push('');
    }
  }

  // Functions
  const usedQids = new Set();
  const usedFuncNames = new Set(declaredTypeNames);
  for (const fn of mod.functions ?? []) {
    const qid = qualifiedFnId(mod.id, fn.id);
    usedQids.add(qid);
    let fnName = goFuncName(fn);
    if (usedFuncNames.has(fnName)) fnName = `${fnName}Fn`;
    usedFuncNames.add(fnName);
    const params = (fn.params ?? []).map((p, idx) => {
      const pName = toCamel(p.name) || `arg${idx}`;
      const pType = mapGoType(p.type, mod.id, typeSetByMod, typeOwners) || 'any';
      return `${pName} ${pType}`;
    });
    const rawRet = mapGoType(fn.returns, mod.id, typeSetByMod, typeOwners);
    const hasErr = Array.isArray(fn.fails) && fn.fails.length > 0;
    let retSig = '';
    if (rawRet && hasErr) retSig = ` (${rawRet}, error)`;
    else if (rawRet) retSig = ` ${rawRet}`;
    else if (hasErr) retSig = ' error';

    if (fn.doc) lines.push(`// ${fnName} — ${fn.doc}`);
    const invs = (fn.invariants ?? []).map(normalizeInvariant).filter(Boolean);
    for (const inv of invs) {
      lines.push(`// @invariant ${inv}`);
    }
    if ((fn.needs ?? []).length > 0) {
      lines.push(`// @needs ${(fn.needs ?? []).join(', ')}`);
    } else {
      lines.push(`// @pure`);
    }

    lines.push(`func ${fnName}(${params.join(', ')})${retSig} {`);
    lines.push(`\t// @blood-planner:begin-body:${qid}`);

    const prev = existingBodies.get(qid);
    if (prev && prev.body.trim().length > 0) {
      if (isPureMod) {
        for (const tok of FORBIDDEN_GO_IO_TOKENS) {
          if (prev.body.includes(tok)) {
            purityViolations.push({ target_id: qid, token: tok, message: `Pure Go module "${mod.id}" body references forbidden I/O token "${tok}".` });
          }
        }
      }
      lines.push(prev.body);
    } else {
      const zero = zeroReturnFor(rawRet);
      if (rawRet && hasErr) lines.push(`\treturn ${zero}, nil`);
      else if (rawRet) lines.push(`\treturn ${zero}`);
      else if (hasErr) lines.push(`\treturn nil`);
    }
    lines.push(`\t// @blood-planner:end-body:${qid}`);
    lines.push('}');
    lines.push('');
  }

  const orphanedBodies = [];
  for (const qid of existingBodies.keys()) {
    if (!usedQids.has(qid)) orphanedBodies.push(qid);
  }

  return {
    content: lines.join('\n').trimEnd() + '\n',
    purityViolations,
    orphanedBodies
  };
}

export function renderModuleGoTests(spec, mod) {
  const pkg = sanitizeIdent(mod.id).toLowerCase();
  const fns = mod.functions ?? [];
  if (fns.length === 0) return '';

  const lines = [
    `package ${pkg}`,
    '',
    'import "testing"',
    ''
  ];
  for (const fn of fns) {
    const tName = `Test${toPascal(fn.name || fn.id)}`;
    lines.push(`func ${tName}(t *testing.T) {`);
    lines.push(`\t// Scaffold generated by blood-builder for ${qualifiedFnId(mod.id, fn.id)}`);
    lines.push(`}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function generateGoCode(spec, outDir, options = {}, sharedHelpers = {}) {
  const targetRoot = resolve(outDir);
  mkdirSync(targetRoot, { recursive: true });

  const files = [];
  const orphanedBodies = [];
  const purityViolations = [];

  if (options.emitPackage !== false) {
    const goModPath = join(targetRoot, 'go.mod');
    const content = renderGoMod(spec);
    if (!options.dryRun) writeFileSync(goModPath, content, 'utf8');
    files.push({ path: goModPath, relative_path: 'go.mod', kind: 'manifest', bytes: Buffer.byteLength(content) });
  }

  if (sharedHelpers.renderSqlMigration) {
    const migrationSql = sharedHelpers.renderSqlMigration(spec);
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
  }

  if (sharedHelpers.renderFrontendFiles) {
    for (const feFile of sharedHelpers.renderFrontendFiles(spec)) {
      const absFe = join(targetRoot, feFile.relative_path);
      if (!existsSync(absFe)) {
        if (!options.dryRun) {
          mkdirSync(dirname(absFe), { recursive: true });
          writeFileSync(absFe, feFile.content, 'utf8');
        }
        files.push({ path: absFe, relative_path: feFile.relative_path, kind: feFile.kind, bytes: Buffer.byteLength(feFile.content) });
      }
    }
  }

  for (const mod of spec.modules ?? []) {
    const relPath = goFilePathFor(mod);
    const absPath = join(targetRoot, relPath);
    const existingText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
    const existingBodies = extractGoBodies(existingText);
    const rendered = renderModuleGo(spec, mod, existingBodies);

    if (!options.dryRun) {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, rendered.content, 'utf8');
    }
    files.push({
      path: absPath,
      relative_path: relPath,
      kind: 'module',
      language: 'go',
      module_id: mod.id,
      preserved_bodies: existingBodies.size,
      bytes: Buffer.byteLength(rendered.content)
    });
    orphanedBodies.push(...rendered.orphanedBodies);
    purityViolations.push(...rendered.purityViolations);

    const relTestPath = goTestFilePathFor(mod);
    const absTestPath = join(targetRoot, relTestPath);
    const testContent = renderModuleGoTests(spec, mod);
    if (testContent) {
      if (!options.dryRun) {
        mkdirSync(dirname(absTestPath), { recursive: true });
        writeFileSync(absTestPath, testContent, 'utf8');
      }
      files.push({
        path: absTestPath,
        relative_path: relTestPath,
        kind: 'tests',
        language: 'go',
        module_id: mod.id,
        bytes: Buffer.byteLength(testContent)
      });
    }
  }

  return {
    out_dir: targetRoot,
    language: 'go',
    files,
    signature_changes: [],
    orphaned_bodies: orphanedBodies,
    purity_violations: purityViolations
  };
}

export function readGoFunctionBody(spec, outDir, fnId) {
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      if (qid === fnId || fn.id === fnId) {
        const absPath = join(resolve(outDir), goFilePathFor(mod));
        if (!existsSync(absPath)) {
          return { found: false, file: absPath, qid, body: null };
        }
        const bodies = extractGoBodies(readFileSync(absPath, 'utf8'));
        const entry = bodies.get(qid);
        return { found: entry !== undefined, file: absPath, qid, body: entry?.body ?? null };
      }
    }
  }
  return { found: false, file: null, qid: fnId, body: null };
}
