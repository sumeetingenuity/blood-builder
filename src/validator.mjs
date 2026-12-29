import { qualifiedFnId } from './canonical.mjs';

const VALID_APPROVAL_MODES = new Set(['manual', 'auto']);
const VALID_IMPL_MODES = new Set(['hole', 'external']);
const VALID_STATUSES = new Set([
  'planned',
  'awaiting_approval',
  'approved',
  'filling',
  'verifying',
  'verified',
  'error'
]);
const VALID_TYPE_KINDS = new Set(['struct', 'enum']);
const VALID_VISIBILITIES = new Set(['pub', 'priv']);
const VALID_PARAM_MODES = new Set(['borrow', 'mut', 'move']);

const VALID_DB_ENGINES = new Set(['none', 'sqlite', 'postgres']);
const VALID_FRONTEND_ENGINES = new Set(['none', 'htmx_alpine', 'static', 'ui_web']);
const VALID_DEP_SOURCES = new Set(['.Blood', '.Path', '.Git']);
const VALID_CAP_NAMES = new Set([
  '.Fs', '.Net', '.Process', '.Env', '.Stdio', '.Tty', '.Clock', '.Random', '.Db', '.Scheduler'
]);

const BLOOD_PRIMITIVES = new Set([
  'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
  'f32', 'f64', 'bool', 'str', 'char', '()',
  'never', 'Self'
]);

const BLOOD_PRELUDE_TYPES = new Set([
  'Vec', 'Box', 'Option', 'Result', 'Map', 'Set', 'OrderedMap',
  'Shared', 'Channel', 'Sink', 'Ordering', 'NotFound', 'Malformed',
  'Overflow', 'view', 'buf', 'simd'
]);

/**
 * Extract referenced unqualified user type names from a Blood type annotation.
 * Leaves std.* qualified paths, primitives, and prelude containers out.
 */
export function extractTypeRefs(typeExpr) {
  if (!typeExpr || typeof typeExpr !== 'string') return [];
  const cleaned = typeExpr
    .replace(/\b(view|mut|move|fn|from|fails|needs)\b/g, ' ')
    .replace(/[(),\[\];{}<>->?=:]/g, ' ');
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const refs = [];
  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) continue;
    if (BLOOD_PRIMITIVES.has(tok) || BLOOD_PRELUDE_TYPES.has(tok)) continue;
    // External qualified paths (std.*, pkg.*) are checked only for syntax, not local spec defs
    if (tok.includes('.')) {
      refs.push(tok);
      continue;
    }
    if (/^[A-Z][a-zA-Z0-9_]*$/.test(tok)) {
      refs.push(tok);
    }
  }
  return [...new Set(refs)];
}

/**
 * Check if a forbidden effect pattern matches a declared effect.
 * Supports exact match (e.g. "std.sys.Fs") and prefix/category match ("std.sys.*" or short name "Fs").
 */
export function effectMatchesRule(effect, rule) {
  if (effect === rule) return true;
  if (rule.endsWith('.*')) {
    const prefix = rule.slice(0, -1);
    return effect.startsWith(prefix);
  }
  const shortEffect = effect.split('.').pop();
  const shortRule = rule.split('.').pop();
  if (!rule.includes('.') && shortEffect === shortRule) return true;
  return false;
}

/**
 * Run DFS cycle detection over a directed graph adjacency map.
 * Returns array of unique cycle paths (each an array of node IDs ending with the start node).
 */
function findCycles(adj) {
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];
  const cycles = [];
  const seenKeys = new Set();

  function dfs(node) {
    color.set(node, 1);
    stack.push(node);
    const neighbors = adj.get(node) ?? [];
    for (const next of neighbors) {
      if (!adj.has(next)) continue;
      const c = color.get(next) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next];
        const minNode = [...cycle.slice(0, -1)].sort()[0];
        const body = cycle.slice(0, -1);
        const minIdx = body.indexOf(minNode);
        const key = [...body.slice(minIdx), ...body.slice(0, minIdx)].join('->');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push(cycle);
        }
      } else if (c === 0) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(node, 2);
  }

  for (const node of [...adj.keys()].sort()) {
    if ((color.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }
  return cycles;
}

/**
 * Validate a Spec AST against schema rules, references, DAG acyclicity,
 * effect bounds, purity rules, transitive effects, and state-machine completeness.
 */
export function validateSpec(spec, options = {}) {
  const strictStateMachines = Boolean(options.strictStateMachines);
  const diagnostics = [];

  const add = (severity, code, message, target_id = 'project', module_id = null, field = null, details = undefined) => {
    const entry = { severity, code, message, target_id };
    if (module_id) entry.module_id = module_id;
    if (field) entry.field = field;
    if (details !== undefined) entry.details = details;
    diagnostics.push(entry);
  };

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    add('error', 'schema_invalid', 'Spec root must be a JSON object.');
    return buildResult(diagnostics);
  }

  if (spec.schema_version !== '1.0') {
    add('error', 'schema_version', `Expected schema_version "1.0", got ${JSON.stringify(spec.schema_version)}.`, 'project', null, 'schema_version');
  }

  // Reject layout coordinates accidentally embedded inside spec.json
  if ('layout' in spec || 'positions' in spec) {
    add('error', 'layout_leak', 'Visual layout coordinates must live in spec.layout.json, never inside spec.json.', 'project');
  }

  const project = spec.project;
  if (!project || typeof project !== 'object') {
    add('error', 'schema_invalid', 'Missing required "project" object.', 'project', null, 'project');
    return buildResult(diagnostics);
  }

  if (!project.name || typeof project.name !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(project.name)) {
    add('error', 'schema_invalid', `Invalid project.name: ${JSON.stringify(project.name)}.`, 'project', null, 'project.name');
  }
  if (!VALID_APPROVAL_MODES.has(project.approval_mode)) {
    add('error', 'schema_invalid', `project.approval_mode must be "manual" or "auto", got ${JSON.stringify(project.approval_mode)}.`, 'project', null, 'project.approval_mode');
  }
  if (!Array.isArray(project.allowed_global_effects)) {
    add('error', 'schema_invalid', 'project.allowed_global_effects must be an array.', 'project', null, 'project.allowed_global_effects');
  }

  const globalEffects = Array.isArray(project.allowed_global_effects) ? project.allowed_global_effects : [];
  const policy = project.policy && typeof project.policy === 'object' ? project.policy : {};
  const forbidEffects = policy.forbid_effects && typeof policy.forbid_effects === 'object' ? policy.forbid_effects : {};
  const requirePureModules = new Set(Array.isArray(policy.require_pure_modules) ? policy.require_pure_modules : []);
  const allowFnCycles = Boolean(policy.allow_fn_cycles);

  // Database config validation
  const dbCfg = project.database;
  if (dbCfg !== undefined) {
    if (!dbCfg || typeof dbCfg !== 'object' || !VALID_DB_ENGINES.has(dbCfg.engine)) {
      add('error', 'schema_invalid', `project.database.engine must be one of none|sqlite|postgres.`, 'project', null, 'project.database');
    } else if (dbCfg.engine === 'postgres') {
      add('warning', 'db_postgres_prealpha', 'pkg/pg uses pre-alpha unaudited TLS/SCRAM; prefer sqlite (bsqlite) for production single-node deployments.', 'project', null, 'project.database');
    }
  }

  // Frontend config validation
  const feCfg = project.frontend;
  if (feCfg !== undefined && (!feCfg || typeof feCfg !== 'object' || !VALID_FRONTEND_ENGINES.has(feCfg.engine))) {
    add('error', 'schema_invalid', 'project.frontend.engine must be one of none|htmx_alpine|static|ui_web.', 'project', null, 'project.frontend');
  }

  // External dependencies validation
  const seenDeps = new Set();
  for (const dep of spec.dependencies ?? []) {
    if (!dep?.name || typeof dep.name !== 'string') {
      add('error', 'schema_invalid', 'Dependency missing name.', 'deps', null, 'dependencies');
      continue;
    }
    if (seenDeps.has(dep.name)) {
      add('error', 'duplicate_id', `Duplicate dependency "${dep.name}".`, `dep:${dep.name}`, null, 'dependencies');
    }
    seenDeps.add(dep.name);
    if (!VALID_DEP_SOURCES.has(dep.source)) {
      add('error', 'schema_invalid', `Dependency "${dep.name}" source must be .Blood, .Path, or .Git.`, `dep:${dep.name}`, null, 'source');
    }
    if (dep.source === '.Path' && !dep.path) {
      add('error', 'schema_invalid', `Dependency "${dep.name}" with source .Path requires "path".`, `dep:${dep.name}`, null, 'path');
    }
    if (dep.source === '.Git' && (!dep.url || (!dep.rev && !dep.tag))) {
      add('error', 'schema_invalid', `Dependency "${dep.name}" with source .Git requires "url" and "rev" or "tag".`, `dep:${dep.name}`, null, 'url');
    }
    for (const cap of dep.caps ?? []) {
      const normalized = cap.startsWith('.') ? cap : `.${cap}`;
      if (!VALID_CAP_NAMES.has(normalized)) {
        add('error', 'invalid_capability', `Dependency "${dep.name}" declares unknown capability "${cap}".`, `dep:${dep.name}`, null, 'caps');
      }
    }
  }

  if (!Array.isArray(spec.modules)) {
    add('error', 'schema_invalid', 'Spec must contain a "modules" array.', 'project', null, 'modules');
    return buildResult(diagnostics);
  }

  // Index modules, types, and functions
  const modulesById = new Map();
  const typesByModule = new Map(); // modId -> Set<typeName>
  const allLocalTypes = new Set(); // typeName across all modules
  const functionsByQid = new Map(); // qid -> { mod, fn, qid }
  const functionsByShortId = new Map(); // fn.id -> [qid...]

  for (const mod of spec.modules) {
    if (!mod || typeof mod !== 'object') {
      add('error', 'schema_invalid', 'Each module entry must be an object.', 'modules');
      continue;
    }
    if (!mod.id || typeof mod.id !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(mod.id)) {
      add('error', 'schema_invalid', `Invalid module id: ${JSON.stringify(mod.id)}.`, String(mod.id ?? 'unknown'), null, 'id');
      continue;
    }
    if (modulesById.has(mod.id)) {
      add('error', 'duplicate_id', `Duplicate module id "${mod.id}".`, mod.id, mod.id, 'id');
      continue;
    }
    if (!mod.path || typeof mod.path !== 'string') {
      add('error', 'schema_invalid', `Module "${mod.id}" missing required "path".`, mod.id, mod.id, 'path');
    }
    if (!Array.isArray(mod.allowed_effects)) {
      add('error', 'schema_invalid', `Module "${mod.id}" missing "allowed_effects" array.`, mod.id, mod.id, 'allowed_effects');
    }
    if (!Array.isArray(mod.imports)) {
      add('error', 'schema_invalid', `Module "${mod.id}" missing "imports" array.`, mod.id, mod.id, 'imports');
    }

    modulesById.set(mod.id, mod);
    const modTypeNames = new Set();
    typesByModule.set(mod.id, modTypeNames);

    const seenTypeIds = new Set();
    for (const td of mod.types ?? []) {
      if (!td.id || typeof td.id !== 'string') {
        add('error', 'schema_invalid', `Type in module "${mod.id}" missing id.`, mod.id, mod.id, 'types');
        continue;
      }
      if (seenTypeIds.has(td.id)) {
        add('error', 'duplicate_id', `Duplicate type id "${td.id}" in module "${mod.id}".`, `${mod.id}.${td.id}`, mod.id, 'types');
      }
      seenTypeIds.add(td.id);
      if (!td.name || !/^[A-Z][a-zA-Z0-9_]*$/.test(td.name)) {
        add('error', 'schema_invalid', `Invalid type name "${td.name}" in module "${mod.id}".`, `${mod.id}.${td.id}`, mod.id, 'name');
      }
      if (!VALID_TYPE_KINDS.has(td.kind)) {
        add('error', 'schema_invalid', `Type "${td.name}" kind must be "struct" or "enum".`, `${mod.id}.${td.id}`, mod.id, 'kind');
      }
      if (td.visibility && !VALID_VISIBILITIES.has(td.visibility)) {
        add('error', 'schema_invalid', `Type "${td.name}" visibility must be "pub" or "priv".`, `${mod.id}.${td.id}`, mod.id, 'visibility');
      }
      modTypeNames.add(td.name);
      allLocalTypes.add(td.name);
      allLocalTypes.add(`${mod.id}.${td.name}`);
      if (mod.namespace) allLocalTypes.add(`${mod.namespace}.${td.name}`);
    }

    const seenFnIds = new Set();
    for (const fn of mod.functions ?? []) {
      if (!fn.id || typeof fn.id !== 'string') {
        add('error', 'schema_invalid', `Function in module "${mod.id}" missing id.`, mod.id, mod.id, 'functions');
        continue;
      }
      const qid = qualifiedFnId(mod.id, fn.id);
      if (seenFnIds.has(fn.id) || functionsByQid.has(qid)) {
        add('error', 'duplicate_id', `Duplicate function id "${qid}".`, qid, mod.id, 'id');
        continue;
      }
      seenFnIds.add(fn.id);
      if (!fn.name || typeof fn.name !== 'string') {
        add('error', 'schema_invalid', `Function "${qid}" missing name.`, qid, mod.id, 'name');
      }
      if (!fn.returns || typeof fn.returns !== 'string') {
        add('error', 'schema_invalid', `Function "${qid}" missing returns type.`, qid, mod.id, 'returns');
      }
      if (!Array.isArray(fn.params)) {
        add('error', 'schema_invalid', `Function "${qid}" missing params array.`, qid, mod.id, 'params');
      } else {
        for (const p of fn.params) {
          if (!p.name || !p.type) {
            add('error', 'schema_invalid', `Function "${qid}" has param missing name or type.`, qid, mod.id, 'params');
          }
          if (p.mode && !VALID_PARAM_MODES.has(p.mode)) {
            add('error', 'schema_invalid', `Function "${qid}" param "${p.name}" has invalid mode "${p.mode}".`, qid, mod.id, 'params');
          }
        }
      }
      if (!Array.isArray(fn.needs)) {
        add('error', 'schema_invalid', `Function "${qid}" missing needs array.`, qid, mod.id, 'needs');
      }
      if (!Array.isArray(fn.depends_on)) {
        add('error', 'schema_invalid', `Function "${qid}" missing depends_on array.`, qid, mod.id, 'depends_on');
      }
      if (!Array.isArray(fn.invariants)) {
        add('error', 'schema_invalid', `Function "${qid}" missing invariants array.`, qid, mod.id, 'invariants');
      }
      if (!VALID_IMPL_MODES.has(fn.impl_mode)) {
        add('error', 'schema_invalid', `Function "${qid}" impl_mode must be "hole" or "external".`, qid, mod.id, 'impl_mode');
      }
      if (typeof fn.is_pure !== 'boolean') {
        add('error', 'schema_invalid', `Function "${qid}" is_pure must be boolean.`, qid, mod.id, 'is_pure');
      }
      if (!VALID_STATUSES.has(fn.status)) {
        add('error', 'schema_invalid', `Function "${qid}" has invalid status "${fn.status}".`, qid, mod.id, 'status');
      }
      if (fn.visibility && !VALID_VISIBILITIES.has(fn.visibility)) {
        add('error', 'schema_invalid', `Function "${qid}" visibility must be "pub" or "priv".`, qid, mod.id, 'visibility');
      }
      if ('x' in fn || 'y' in fn) {
        add('error', 'layout_leak', `Function "${qid}" contains layout coordinates; move x/y to spec.layout.json.`, qid, mod.id);
      }

      functionsByQid.set(qid, { mod, fn, qid });
      const list = functionsByShortId.get(fn.id) ?? [];
      list.push(qid);
      functionsByShortId.set(fn.id, list);
    }
  }

  // Helper to resolve callee reference inside a module
  // Helper to resolve callee reference inside a module
  // Also register row_type structs generated from tables[]
  const tableIds = new Set();
  for (const tbl of spec.tables ?? []) {
    const targetId = `tbl:${tbl.id ?? 'unknown'}`;
    if (!tbl.id || !tbl.name || !Array.isArray(tbl.columns) || tbl.columns.length === 0) {
      add('error', 'schema_invalid', `Table "${tbl.id ?? 'unknown'}" requires id, name, and non-empty columns.`, targetId, tbl.module_id ?? null, 'tables');
      continue;
    }
    if (tableIds.has(tbl.id)) {
      add('error', 'duplicate_id', `Duplicate table id "${tbl.id}".`, targetId, tbl.module_id ?? null, 'tables');
    }
    tableIds.add(tbl.id);
    if (tbl.module_id && !modulesById.has(tbl.module_id)) {
      add('error', 'unresolved_module', `Table "${tbl.id}" references unknown module "${tbl.module_id}".`, targetId, tbl.module_id, 'module_id');
    }
    const rowType = tbl.row_type ?? `${tbl.name.charAt(0).toUpperCase()}${tbl.name.slice(1).replace(/_([a-z])/g, (_, c) => c.toUpperCase())}Row`;
    allLocalTypes.add(rowType);
    if (tbl.module_id) {
      typesByModule.get(tbl.module_id)?.add(rowType);
      allLocalTypes.add(`${tbl.module_id}.${rowType}`);
    }
  }
  if ((spec.tables ?? []).length > 0 && (!dbCfg || dbCfg.engine === 'none')) {
    add('warning', 'db_tables_without_engine', 'spec.tables is non-empty, but project.database.engine is "none" (or unset). Set engine to "sqlite" or "postgres".', 'project', null, 'project.database');
  }

  function resolveCallee(ref, currentModId) {
    if (functionsByQid.has(ref)) return ref;
    const sameModQid = `${currentModId}.${ref}`;
    if (functionsByQid.has(sameModQid)) return sameModQid;
    const shortMatches = functionsByShortId.get(ref);
    if (shortMatches && shortMatches.length === 1) return shortMatches[0];
    return null;
  }

  // Module-level checks: imports, forbidden global/module effects, type references
  const moduleAdj = new Map();
  const fnAdj = new Map();
  for (const mod of modulesById.values()) {
    moduleAdj.set(mod.id, []);
    const modForbidden = [
      ...(forbidEffects['*'] ?? []),
      ...(forbidEffects[mod.id] ?? [])
    ];
    for (const eff of mod.allowed_effects ?? []) {
      if (globalEffects.length > 0 && !globalEffects.some((g) => effectMatchesRule(eff, g))) {
        add('error', 'effect_exceeds_global', `Module "${mod.id}" allows effect "${eff}" which is not in project.allowed_global_effects.`, mod.id, mod.id, 'allowed_effects', { effect: eff });
      }
      const forbiddenRule = modForbidden.find((r) => effectMatchesRule(eff, r));
      if (forbiddenRule) {
        add('error', 'effect_forbidden', `Module "${mod.id}" allows effect "${eff}" forbidden by policy rule "${forbiddenRule}".`, mod.id, mod.id, 'allowed_effects', { effect: eff, rule: forbiddenRule });
      }
    }
    if (requirePureModules.has(mod.id) && (mod.allowed_effects ?? []).length > 0) {
      add('error', 'purity_violation', `Module "${mod.id}" is required to be pure by policy, but allows effects: ${mod.allowed_effects.join(', ')}.`, mod.id, mod.id, 'allowed_effects');
    }

    for (const imp of mod.imports ?? []) {
      if (!modulesById.has(imp)) {
        add('error', 'unresolved_import', `Module "${mod.id}" imports unknown module "${imp}".`, mod.id, mod.id, 'imports', { target: imp });
      } else {
        moduleAdj.get(mod.id).push(imp);
      }
    }

    // Check type definitions' field/variant type refs
    for (const td of mod.types ?? []) {
      const checkTypeRef = (typeStr, where) => {
        for (const ref of extractTypeRefs(typeStr)) {
          if (ref.startsWith('std.') || ref.startsWith('pkg.')) continue;
          const base = ref.includes('.') ? ref.split('.').pop() : ref;
          const known =
            allLocalTypes.has(ref) ||
            (ref.includes('.') && modulesById.has(ref.split('.')[0]) && typesByModule.get(ref.split('.')[0])?.has(base));
          if (!known) {
            add('error', 'unresolved_type', `Type "${mod.id}.${td.name}" (${where}) references unknown type "${ref}".`, `${mod.id}.${td.id}`, mod.id, where, { ref });
          }
        }
      };
      for (const f of td.fields ?? []) checkTypeRef(f.type, `field:${f.name}`);
      for (const v of td.variants ?? []) {
        if (v.payload) checkTypeRef(v.payload, `variant:${v.name}`);
        for (const f of v.fields ?? []) checkTypeRef(f.type, `variant:${v.name}.${f.name}`);
      }
    }
  }

  // Function-level checks: unresolved types/callees, purity, effect leakage
  const resolvedDeps = new Map(); // qid -> string[]
  for (const { mod, fn, qid } of functionsByQid.values()) {
    fnAdj.set(qid, []);
    resolvedDeps.set(qid, []);

    const modAllowed = new Set(mod.allowed_effects ?? []);
    const modForbidden = [
      ...(forbidEffects['*'] ?? []),
      ...(forbidEffects[mod.id] ?? [])
    ];
    const fnNeeds = Array.isArray(fn.needs) ? fn.needs : [];

    // Type references in params, returns, and fails
    const checkFnTypeRef = (typeStr, where) => {
      for (const ref of extractTypeRefs(typeStr)) {
        if (ref.startsWith('std.') || ref.startsWith('pkg.')) continue;
        const base = ref.includes('.') ? ref.split('.').pop() : ref;
        const known =
          allLocalTypes.has(ref) ||
          (ref.includes('.') && modulesById.has(ref.split('.')[0]) && typesByModule.get(ref.split('.')[0])?.has(base));
        if (!known) {
          add('error', 'unresolved_type', `Function "${qid}" (${where}) references unknown type "${ref}".`, qid, mod.id, where, { ref });
        }
      }
    };
    for (const p of fn.params ?? []) checkFnTypeRef(p.type, `param:${p.name}`);
    if (fn.returns) checkFnTypeRef(fn.returns, 'returns');
    for (const errType of fn.fails ?? []) checkFnTypeRef(errType, 'fails');

    // Purity check
    if (fn.is_pure && fnNeeds.length > 0) {
      add('error', 'purity_violation', `Pure function "${qid}" cannot declare needs: ${fnNeeds.join(', ')}.`, qid, mod.id, 'needs', { needs: fnNeeds });
    }
    if (requirePureModules.has(mod.id) && !fn.is_pure) {
      add('error', 'purity_violation', `Function "${qid}" must have is_pure: true in pure module "${mod.id}".`, qid, mod.id, 'is_pure');
    }

    // Effect bounds and forbidden policy check
    for (const eff of fnNeeds) {
      const forbiddenRule = modForbidden.find((r) => effectMatchesRule(eff, r));
      if (forbiddenRule) {
        add('error', 'effect_forbidden', `Function "${qid}" requests forbidden effect "${eff}" (blocked by policy "${forbiddenRule}").`, qid, mod.id, 'needs', { effect: eff, rule: forbiddenRule });
      }
      if (!modAllowed.has(eff) && !modAllowed.has('*')) {
        add('error', 'effect_leak', `Function "${qid}" declares effect "${eff}" not in module "${mod.id}" allowed_effects [${(mod.allowed_effects ?? []).join(', ')}].`, qid, mod.id, 'needs', { effect: eff });
      }
      if (globalEffects.length > 0 && !globalEffects.some((g) => effectMatchesRule(eff, g))) {
        add('error', 'effect_exceeds_global', `Function "${qid}" declares effect "${eff}" not in project.allowed_global_effects.`, qid, mod.id, 'needs', { effect: eff });
      }
      if (eff === 'sql.Db' && (!dbCfg || dbCfg.engine === 'none')) {
        add('warning', 'db_effect_without_engine', `Function "${qid}" needs sql.Db but project.database.engine is not configured (set "sqlite" or "postgres").`, qid, mod.id, 'needs');
      }
    }

    // Dependency references
    for (const dep of fn.depends_on ?? []) {
      const targetQid = resolveCallee(dep, mod.id);
      if (!targetQid) {
        add('error', 'unresolved_callee', `Function "${qid}" depends on unknown callee "${dep}".`, qid, mod.id, 'depends_on', { target: dep });
      } else {
        resolvedDeps.get(qid).push(targetQid);
        fnAdj.get(qid).push(targetQid);
        const targetModId = functionsByQid.get(targetQid).mod.id;
        if (targetModId !== mod.id && !moduleAdj.get(mod.id).includes(targetModId)) {
          moduleAdj.get(mod.id).push(targetModId);
        }
      }
    }
  }

  // DAG cycle checks
  for (const cycle of findCycles(moduleAdj)) {
    add('error', 'module_cycle', `Circular module dependency detected: ${cycle.join(' -> ')}.`, cycle[0], cycle[0], 'imports', { cycle });
  }
  for (const cycle of findCycles(fnAdj)) {
    const startMod = functionsByQid.get(cycle[0])?.mod.id ?? null;
    if (allowFnCycles) {
      const allSameMod = cycle.every((id) => functionsByQid.get(id)?.mod.id === startMod);
      if (allSameMod) {
        add('warning', 'function_cycle_allowed', `Recursive function cycle allowed by policy.allow_fn_cycles: ${cycle.join(' -> ')}.`, cycle[0], startMod, 'depends_on', { cycle });
        continue;
      }
    }
    add('error', 'function_cycle', `Circular function dependency detected: ${cycle.join(' -> ')}.`, cycle[0], startMod, 'depends_on', { cycle });
  }

  // Transitive effect computation (cycle-safe memoized DFS)
  const transitiveEffects = new Map();
  function computeTransitiveEffects(qid, visiting = new Set()) {
    if (transitiveEffects.has(qid)) return transitiveEffects.get(qid);
    if (visiting.has(qid)) return new Set(functionsByQid.get(qid)?.fn.needs ?? []);
    visiting.add(qid);
    const result = new Set(functionsByQid.get(qid)?.fn.needs ?? []);
    for (const dep of resolvedDeps.get(qid) ?? []) {
      for (const eff of computeTransitiveEffects(dep, visiting)) {
        result.add(eff);
      }
    }
    visiting.delete(qid);
    transitiveEffects.set(qid, result);
    return result;
  }

  for (const { mod, fn, qid } of functionsByQid.values()) {
    const declared = new Set(fn.needs ?? []);
    for (const depQid of resolvedDeps.get(qid) ?? []) {
      const depEffects = computeTransitiveEffects(depQid);
      for (const eff of depEffects) {
        if (!declared.has(eff)) {
          add(
            'error',
            'transitive_effect_mismatch',
            `Function "${qid}" calls "${depQid}" which requires effect "${eff}", but "${qid}" does not declare "${eff}" in needs.`,
            qid,
            mod.id,
            'needs',
            { callee: depQid, missing_effect: eff }
          );
        }
      }
    }
  }

  // State machine completeness checks
  const seenPageIds = new Set();
  for (const page of spec.pages ?? []) {
    const pid = `page:${page.id ?? 'unknown'}`;
    if (!page.id || !page.route || !page.title) {
      add('error', 'schema_invalid', `Page "${page.id ?? 'unknown'}" requires id, route, and title.`, pid, null, 'pages');
      continue;
    }
    if (seenPageIds.has(page.id)) {
      add('error', 'duplicate_id', `Duplicate page id "${page.id}".`, pid, null, 'pages');
    }
    seenPageIds.add(page.id);
    if (page.handler_fn && !resolveCallee(page.handler_fn, '')) {
      add('error', 'unresolved_callee', `Page "${page.id}" references unknown handler function "${page.handler_fn}".`, pid, null, 'handler_fn');
    }
  }

  const seenJobIds = new Set();
  for (const job of spec.jobs ?? []) {
    const jid = `job:${job.id ?? 'unknown'}`;
    if (!job.id || !job.name || !job.schedule || !job.handler_fn) {
      add('error', 'schema_invalid', `Job "${job.id ?? 'unknown'}" requires id, name, schedule, and handler_fn.`, jid, null, 'jobs');
      continue;
    }
    if (seenJobIds.has(job.id)) {
      add('error', 'duplicate_id', `Duplicate job id "${job.id}".`, jid, null, 'jobs');
    }
    seenJobIds.add(job.id);
    if (!resolveCallee(job.handler_fn, '')) {
      add('error', 'unresolved_callee', `Job "${job.id}" references unknown handler function "${job.handler_fn}".`, jid, null, 'handler_fn');
    }
  }

  const seenSmIds = new Set();
  for (const sm of spec.state_machines ?? []) {
    const smTarget = `sm:${sm.id ?? 'unknown'}`;
    if (!sm.id || seenSmIds.has(sm.id)) {
      add('error', 'duplicate_id', `Invalid or duplicate state_machine id "${sm.id}".`, smTarget, sm.module_id ?? null, 'state_machines');
      continue;
    }
    seenSmIds.add(sm.id);
    if (sm.module_id && !modulesById.has(sm.module_id)) {
      add('error', 'unresolved_module', `State machine "${sm.id}" references unknown module "${sm.module_id}".`, smTarget, sm.module_id, 'module_id');
    }
    const states = new Set(sm.states ?? []);
    const events = new Set(sm.events ?? []);
    if (!states.has(sm.initial)) {
      add('error', 'sm_invalid_initial', `State machine "${sm.id}" initial state "${sm.initial}" is not in states.`, smTarget, sm.module_id ?? null, 'initial');
    }
    const outgoing = new Map();
    const handledPairs = new Set();
    for (const s of states) outgoing.set(s, new Set());
    for (const tr of sm.transitions ?? []) {
      if (!states.has(tr.from)) {
        add('error', 'sm_unknown_state', `State machine "${sm.id}" transition from unknown state "${tr.from}".`, smTarget, sm.module_id ?? null, 'transitions');
      }
      if (!states.has(tr.to)) {
        add('error', 'sm_unknown_state', `State machine "${sm.id}" transition to unknown state "${tr.to}".`, smTarget, sm.module_id ?? null, 'transitions');
      }
      if (!events.has(tr.event)) {
        add('error', 'sm_unknown_event', `State machine "${sm.id}" transition uses unknown event "${tr.event}".`, smTarget, sm.module_id ?? null, 'transitions');
      }
      if (outgoing.has(tr.from)) outgoing.get(tr.from).add(tr.to);
      handledPairs.add(`${tr.from}\0${tr.event}`);
    }
    // Reachability BFS
    if (states.has(sm.initial)) {
      const visited = new Set([sm.initial]);
      const queue = [sm.initial];
      while (queue.length > 0) {
        const cur = queue.shift();
        for (const nxt of outgoing.get(cur) ?? []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      for (const s of states) {
        if (!visited.has(s)) {
          add(
            strictStateMachines ? 'error' : 'warning',
            'sm_unreachable_state',
            `State machine "${sm.id}" has unreachable state "${s}" from initial "${sm.initial}".`,
            smTarget,
            sm.module_id ?? null,
            'states',
            { state: s }
          );
        }
      }
    }
    // Unhandled (state, event) pairs
    const unhandled = [];
    for (const s of states) {
      for (const ev of events) {
        if (!handledPairs.has(`${s}\0${ev}`)) {
          unhandled.push({ state: s, event: ev });
        }
      }
    }
    if (unhandled.length > 0) {
      const preview = unhandled.slice(0, 6).map((p) => `(${p.state}, ${p.event})`).join(', ');
      const suffix = unhandled.length > 6 ? ` ... (+${unhandled.length - 6} more)` : '';
      add(
        strictStateMachines ? 'error' : 'warning',
        'sm_unhandled_events',
        `State machine "${sm.id}" has ${unhandled.length} unhandled (state, event) pairs: ${preview}${suffix}.`,
        smTarget,
        sm.module_id ?? null,
        'transitions',
        { unhandled }
      );
    }
  }

  return buildResult(diagnostics);
}

function buildResult(diagnostics) {
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');
  const byCode = {};
  for (const d of diagnostics) {
    byCode[d.code] = (byCode[d.code] ?? 0) + 1;
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    diagnostics,
    summary: {
      error_count: errors.length,
      warning_count: warnings.length,
      by_code: byCode
    }
  };
}
