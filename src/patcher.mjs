import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { canonicalizeSpec, stringifyCanonical, stringifySorted, specDigest } from './canonical.mjs';
import { validateSpec } from './validator.mjs';
import { semanticDiff } from './diff.mjs';
import { generateCode } from './codegen.mjs';
import { recordSnapshot } from './versioning.mjs';

const PENDING_FILE = '.ast-pending.json';

export function pendingPathFor(specPath) {
  return join(dirname(resolve(specPath)), PENDING_FILE);
}

export function loadPendingProposals(specPath) {
  const p = pendingPathFor(specPath);
  if (!existsSync(p)) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data.proposals) ? data.proposals : [];
  } catch {
    return [];
  }
}

export function savePendingProposals(specPath, proposals) {
  const p = pendingPathFor(specPath);
  if (proposals.length === 0) {
    if (existsSync(p)) unlinkSync(p);
    return;
  }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, stringifySorted({ proposals }), 'utf8');
}

function findModule(spec, moduleId) {
  return (spec.modules ?? []).find((m) => m.id === moduleId);
}

function normalizeNewFunction(fn) {
  return {
    id: fn.id,
    name: fn.name ?? fn.id,
    ...(fn.visibility ? { visibility: fn.visibility } : { visibility: 'pub' }),
    params: Array.isArray(fn.params) ? fn.params : [],
    returns: fn.returns ?? '()',
    doc: fn.doc ?? '',
    needs: Array.isArray(fn.needs) ? fn.needs : [],
    ...(Array.isArray(fn.fails) && fn.fails.length > 0 ? { fails: fn.fails } : {}),
    depends_on: Array.isArray(fn.depends_on) ? fn.depends_on : [],
    invariants: Array.isArray(fn.invariants) ? fn.invariants : [],
    impl_mode: fn.impl_mode ?? 'hole',
    is_pure: fn.is_pure ?? (Array.isArray(fn.needs) ? fn.needs.length === 0 : true),
    status: fn.status ?? 'planned'
  };
}

/**
 * Apply a structured patch object to a Spec AST (without mutating the input object).
 *
 * Supported patch formats:
 * 1) `{ summary?, ops: [ { op: "add_module" | "update_module" | "remove_module" |
 *                          "add_type" | "update_type" | "remove_type" |
 *                          "add_function" | "update_function" | "remove_function" |
 *                          "add_edge" | "remove_edge" |
 *                          "add_invariant" | "remove_invariant" |
 *                          "set_approval_mode" | "update_policy" |
 *                          "add_state_machine" | "update_state_machine" | "remove_state_machine", ... } ] }`
 * 2) Direct partial arrays: `{ add_modules, add_functions, add_edges, ... }` (normalized to ops)
 */
export function applyPatchOps(spec, patch) {
  const next = structuredClone(spec);
  if (!Array.isArray(next.modules)) next.modules = [];
  if (!Array.isArray(next.state_machines)) next.state_machines = [];
  if (!Array.isArray(next.dependencies)) next.dependencies = [];
  if (!Array.isArray(next.tables)) next.tables = [];
  if (!Array.isArray(next.pages)) next.pages = [];
  if (!Array.isArray(next.jobs)) next.jobs = [];
  if (!next.project.policy) next.project.policy = {};
  if (!next.project.policy.forbid_effects) next.project.policy.forbid_effects = {};

  const ops = Array.isArray(patch?.ops) ? patch.ops : [];
  if (ops.length === 0 && !patch?.summary) {
    // Allow shorthand full-spec-diff-like patch if nothing else
    if (patch?.approval_mode) {
      ops.push({ op: 'set_approval_mode', approval_mode: patch.approval_mode });
    }
  }

  for (const op of ops) {
    switch (op.op) {
      case 'set_approval_mode': {
        next.project.approval_mode = op.approval_mode;
        break;
      }
      case 'update_policy': {
        if (op.allowed_global_effects) next.project.allowed_global_effects = [...op.allowed_global_effects];
        if (op.forbid_effects) next.project.policy.forbid_effects = { ...next.project.policy.forbid_effects, ...op.forbid_effects };
        if (op.require_pure_modules) next.project.policy.require_pure_modules = [...op.require_pure_modules];
        if (typeof op.allow_fn_cycles === 'boolean') next.project.policy.allow_fn_cycles = op.allow_fn_cycles;
        break;
      }
      case 'set_database': {
        next.project.database = op.database;
        break;
      }
      case 'set_frontend': {
        next.project.frontend = op.frontend;
        break;
      }
      case 'add_page': {
        const pg = op.page;
        if (!pg?.id) throw new Error('add_page requires page.id');
        next.pages = next.pages.filter((p) => p.id !== pg.id);
        next.pages.push(pg);
        break;
      }
      case 'remove_page': {
        next.pages = next.pages.filter((p) => p.id !== (op.page_id ?? op.id));
        break;
      }
      case 'add_job': {
        const jb = op.job;
        if (!jb?.id) throw new Error('add_job requires job.id');
        next.jobs = next.jobs.filter((j) => j.id !== jb.id);
        next.jobs.push(jb);
        break;
      }
      case 'remove_job': {
        next.jobs = next.jobs.filter((j) => j.id !== (op.job_id ?? op.id));
        break;
      }
      case 'add_zone': {
        const z = op.zone;
        if (!z?.id || !z?.name || !z?.kind) throw new Error('add_zone requires zone.id, zone.name, and zone.kind');
        next.zones = Array.isArray(next.zones) ? next.zones.filter((x) => x.id !== z.id) : [];
        next.zones.push({
          module_ids: [],
          table_ids: [],
          page_ids: [],
          job_ids: [],
          depends_on: [],
          ...z
        });
        break;
      }
      case 'update_zone': {
        const zid = op.zone_id ?? op.id;
        next.zones = Array.isArray(next.zones) ? next.zones : [];
        const target = next.zones.find((x) => x.id === zid);
        if (!target) throw new Error(`Zone "${zid}" not found.`);
        Object.assign(target, op.changes ?? {});
        break;
      }
      case 'remove_zone': {
        const zid = op.zone_id ?? op.id;
        next.zones = (Array.isArray(next.zones) ? next.zones : []).filter((x) => x.id !== zid);
        for (const z of next.zones) {
          if (Array.isArray(z.depends_on)) z.depends_on = z.depends_on.filter((d) => d !== zid);
        }
        break;
      }
      case 'assign_to_zone': {
        const zid = op.zone_id;
        const field = op.member_type === 'table' ? 'table_ids'
          : op.member_type === 'page' ? 'page_ids'
            : op.member_type === 'job' ? 'job_ids'
              : 'module_ids';
        const memberId = op.member_id;
        if (!zid || !memberId) throw new Error('assign_to_zone requires zone_id and member_id');
        next.zones = Array.isArray(next.zones) ? next.zones : [];
        for (const z of next.zones) {
          if (Array.isArray(z[field])) z[field] = z[field].filter((id) => id !== memberId);
        }
        const target = next.zones.find((x) => x.id === zid);
        if (!target) throw new Error(`Zone "${zid}" not found.`);
        target[field] = [...new Set([...(target[field] ?? []), memberId])];
        break;
      }
      case 'connect_zones': {
        const fromId = op.from_zone_id;
        const toId = op.to_zone_id;
        if (!fromId || !toId || fromId === toId) throw new Error('connect_zones requires distinct from_zone_id and to_zone_id');
        next.zones = Array.isArray(next.zones) ? next.zones : [];
        const src = next.zones.find((x) => x.id === fromId);
        if (!src) throw new Error(`Zone "${fromId}" not found.`);
        src.depends_on = [...new Set([...(src.depends_on ?? []), toId])];
        break;
      }
      case 'set_deploy': {
        next.project.deploy = { ...(next.project.deploy ?? {}), ...(op.deploy ?? {}) };
        break;
      }
      case 'add_dependency': {
        const dep = op.dependency;
        if (!dep?.name) throw new Error('add_dependency requires dependency.name');
        next.dependencies = next.dependencies.filter((d) => d.name !== dep.name);
        next.dependencies.push(dep);
        break;
      }
      case 'remove_dependency': {
        next.dependencies = next.dependencies.filter((d) => d.name !== (op.name ?? op.dependency_name));
        break;
      }
      case 'add_table': {
        const tbl = op.table;
        if (!tbl?.id) throw new Error('add_table requires table.id');
        next.tables = next.tables.filter((t) => t.id !== tbl.id);
        next.tables.push(tbl);
        break;
      }
      case 'remove_table': {
        next.tables = next.tables.filter((t) => t.id !== (op.table_id ?? op.id));
        break;
      }
      case 'add_module': {
        const mod = op.module;
        if (!mod?.id) throw new Error('add_module requires module.id');
        if (findModule(next, mod.id)) throw new Error(`Module "${mod.id}" already exists.`);
        next.modules.push({
          id: mod.id,
          path: mod.path ?? `src/${mod.id}.blood`,
          ...(mod.namespace ? { namespace: mod.namespace } : {}),
          ...(mod.doc ? { doc: mod.doc } : {}),
          allowed_effects: mod.allowed_effects ?? [],
          imports: mod.imports ?? [],
          types: mod.types ?? [],
          functions: (mod.functions ?? []).map(normalizeNewFunction)
        });
        break;
      }
      case 'update_module': {
        const mod = findModule(next, op.module_id ?? op.id);
        if (!mod) throw new Error(`Module "${op.module_id ?? op.id}" not found.`);
        const fields = op.changes ?? op.module ?? {};
        for (const k of ['path', 'namespace', 'doc', 'allowed_effects', 'imports']) {
          if (fields[k] !== undefined) mod[k] = fields[k];
        }
        break;
      }
      case 'remove_module': {
        const id = op.module_id ?? op.id;
        const idx = next.modules.findIndex((m) => m.id === id);
        if (idx === -1) throw new Error(`Module "${id}" not found.`);
        next.modules.splice(idx, 1);
        break;
      }
      case 'add_type': {
        const mod = findModule(next, op.module_id);
        if (!mod) throw new Error(`Module "${op.module_id}" not found.`);
        const td = op.type;
        if (!td?.id || !td?.name) throw new Error('add_type requires type.id and type.name');
        if ((mod.types ?? []).some((t) => t.id === td.id)) {
          throw new Error(`Type "${td.id}" already exists in module "${mod.id}".`);
        }
        mod.types = mod.types ?? [];
        mod.types.push(td);
        break;
      }
      case 'update_type': {
        const mod = findModule(next, op.module_id);
        if (!mod) throw new Error(`Module "${op.module_id}" not found.`);
        const td = (mod.types ?? []).find((t) => t.id === op.type_id || t.id === op.type?.id);
        if (!td) throw new Error(`Type "${op.type_id}" not found in module "${mod.id}".`);
        Object.assign(td, op.changes ?? op.type ?? {});
        break;
      }
      case 'remove_type': {
        const mod = findModule(next, op.module_id);
        if (!mod) throw new Error(`Module "${op.module_id}" not found.`);
        const idx = (mod.types ?? []).findIndex((t) => t.id === op.type_id);
        if (idx === -1) throw new Error(`Type "${op.type_id}" not found in module "${mod.id}".`);
        mod.types.splice(idx, 1);
        break;
      }
      case 'add_function': {
        const mod = findModule(next, op.module_id);
        if (!mod) throw new Error(`Module "${op.module_id}" not found.`);
        const fn = op.function;
        if (!fn?.id) throw new Error('add_function requires function.id');
        if ((mod.functions ?? []).some((f) => f.id === fn.id)) {
          throw new Error(`Function "${fn.id}" already exists in module "${mod.id}".`);
        }
        mod.functions = mod.functions ?? [];
        mod.functions.push(normalizeNewFunction(fn));
        break;
      }
      case 'update_function': {
        const { mod, fn } = locateFunction(next, op.module_id, op.fn_id ?? op.function?.id);
        const changes = op.changes ?? op.function ?? {};
        for (const [k, v] of Object.entries(changes)) {
          if (k === 'id' || k === 'x' || k === 'y') continue;
          fn[k] = v;
        }
        if (!Array.isArray(fn.needs)) fn.needs = [];
        if (!Array.isArray(fn.depends_on)) fn.depends_on = [];
        if (!Array.isArray(fn.invariants)) fn.invariants = [];
        break;
      }
      case 'remove_function': {
        const { mod, fn } = locateFunction(next, op.module_id, op.fn_id);
        mod.functions = mod.functions.filter((f) => f.id !== fn.id);
        const qid = `${mod.id}.${fn.id}`;
        // Also strip dangling edges referencing the removed function
        for (const m of next.modules) {
          for (const f of m.functions ?? []) {
            f.depends_on = (f.depends_on ?? []).filter((d) => d !== qid && d !== fn.id);
          }
        }
        break;
      }
      case 'add_edge': {
        const { fn } = locateFunction(next, op.module_id, op.from);
        if (!op.to) throw new Error('add_edge requires "to" callee ID.');
        fn.depends_on = fn.depends_on ?? [];
        if (!fn.depends_on.includes(op.to)) fn.depends_on.push(op.to);
        break;
      }
      case 'remove_edge': {
        const { fn } = locateFunction(next, op.module_id, op.from);
        fn.depends_on = (fn.depends_on ?? []).filter((d) => d !== op.to);
        break;
      }
      case 'add_invariant': {
        const { fn } = locateFunction(next, op.module_id, op.fn_id);
        fn.invariants = fn.invariants ?? [];
        fn.invariants.push(op.invariant);
        break;
      }
      case 'remove_invariant': {
        const { fn } = locateFunction(next, op.module_id, op.fn_id);
        if (typeof op.index === 'number') {
          fn.invariants.splice(op.index, 1);
        } else {
          fn.invariants = (fn.invariants ?? []).filter((i) => JSON.stringify(i) !== JSON.stringify(op.invariant));
        }
        break;
      }
      case 'add_state_machine': {
        const sm = op.state_machine;
        if (!sm?.id) throw new Error('add_state_machine requires state_machine.id');
        if (next.state_machines.some((s) => s.id === sm.id)) {
          throw new Error(`State machine "${sm.id}" already exists.`);
        }
        next.state_machines.push(sm);
        break;
      }
      case 'update_state_machine': {
        const sm = next.state_machines.find((s) => s.id === (op.state_machine_id ?? op.state_machine?.id));
        if (!sm) throw new Error(`State machine "${op.state_machine_id}" not found.`);
        Object.assign(sm, op.changes ?? op.state_machine ?? {});
        break;
      }
      case 'remove_state_machine': {
        const id = op.state_machine_id ?? op.id;
        next.state_machines = next.state_machines.filter((s) => s.id !== id);
        break;
      }
      default:
        throw new Error(`Unsupported patch operation: "${op.op}".`);
    }
  }

  return canonicalizeSpec(next);
}

function locateFunction(spec, moduleId, fnRef) {
  if (!fnRef) throw new Error('Function reference is required.');
  if (moduleId) {
    const mod = findModule(spec, moduleId);
    if (!mod) throw new Error(`Module "${moduleId}" not found.`);
    const fn = (mod.functions ?? []).find((f) => f.id === fnRef || `${mod.id}.${f.id}` === fnRef);
    if (!fn) throw new Error(`Function "${fnRef}" not found in module "${moduleId}".`);
    return { mod, fn };
  }
  if (fnRef.includes('.')) {
    const [modId, ...rest] = fnRef.split('.');
    const shortId = rest.join('.');
    const mod = findModule(spec, modId);
    if (mod) {
      const fn = (mod.functions ?? []).find((f) => f.id === shortId || f.id === fnRef);
      if (fn) return { mod, fn };
    }
  }
  for (const mod of spec.modules ?? []) {
    const fn = (mod.functions ?? []).find((f) => f.id === fnRef || `${mod.id}.${f.id}` === fnRef);
    if (fn) return { mod, fn };
  }
  throw new Error(`Function "${fnRef}" not found.`);
}

/**
 * Submit a patch proposal against specPath respecting approval_mode:
 * - "manual": validate & save to pending approval queue (.ast-pending.json) with status "awaiting_approval"
 * - "auto":   auto-approve, commit to spec.json, trigger codegen (if outDir), and snapshot ONLY if
 *             validate passes with ZERO errors; otherwise reject with structured diagnostics!
 */
export function submitPatch(specPath, patch, options = {}) {
  const absSpec = resolve(specPath);
  const currentSpec = JSON.parse(readFileSync(absSpec, 'utf8'));
  const currentDigest = specDigest(currentSpec).slice(0, 12);
  // Optimistic concurrency check when base_rev is supplied by parallel agents
  const expectedBase = options.baseRev ?? patch?.base_rev ?? null;
  if (expectedBase && expectedBase !== currentDigest) {
    return {
      status: 'conflict',
      conflict: true,
      expected_base_rev: expectedBase,
      current_rev: currentDigest,
      reason: `Optimistic concurrency conflict: expected base_rev "${expectedBase}", but current spec digest is "${currentDigest}". Re-read spec and rebase patch.`
    };
  }
  const author = options.author ?? patch?.author ?? 'human';
  const summary = patch?.summary ?? `patch (${(patch?.ops ?? []).map((o) => o.op).join(', ') || 'update'})`;
  const proposedSpec = applyPatchOps(currentSpec, patch);
  const validation = validateSpec(proposedSpec, { strictStateMachines: options.strictStateMachines });
  const diff = semanticDiff(currentSpec, proposedSpec);
  const approvalMode = options.forceMode ?? currentSpec.project?.approval_mode ?? 'manual';

  if (approvalMode === 'auto') {
    if (!validation.ok) {
      return {
        status: 'rejected',
        approval_mode: 'auto',
        author,
        summary,
        validation,
        diff,
        reason: 'Auto-approve rejected patch due to static verification errors.'
      };
    }
    // Mark newly added functions as approved when auto-approved
    for (const fAdded of diff.functions.added) {
      const loc = locateFunction(proposedSpec, fAdded.module_id, fAdded.id);
      if (loc.fn.status === 'planned' || loc.fn.status === 'awaiting_approval') {
        loc.fn.status = 'approved';
      }
    }
    const finalSpec = canonicalizeSpec(proposedSpec);
    writeFileSync(absSpec, stringifyCanonical(finalSpec), 'utf8');

    let codegen = null;
    if (options.outDir) {
      codegen = generateCode(finalSpec, options.outDir);
    }

    const snapshot = options.skipSnapshot
      ? null
      : recordSnapshot(
          absSpec,
          finalSpec,
          { author, summary, validation_status: 'valid' },
          {
            backend: options.backend,
            extraFiles: options.commitGenerated && codegen ? codegen.files.map((f) => f.path) : []
          }
        );

    return {
      status: 'approved',
      approval_mode: 'auto',
      author,
      summary,
      validation,
      diff,
      codegen,
      snapshot,
      spec: finalSpec
    };
  }

  // Manual mode: mark touched/added functions awaiting_approval in proposal copy and queue
  const stagedSpec = structuredClone(proposedSpec);
  for (const fAdded of diff.functions.added) {
    try {
      const loc = locateFunction(stagedSpec, fAdded.module_id, fAdded.id);
      loc.fn.status = 'awaiting_approval';
    } catch { /* ignore */ }
  }
  const proposal = {
    id: `prop-${randomUUID().slice(0, 8)}`,
    status: 'awaiting_approval',
    author,
    summary,
    created_at: new Date().toISOString(),
    patch,
    validation,
    diff,
    proposed_spec: canonicalizeSpec(stagedSpec)
  };
  const proposals = loadPendingProposals(absSpec);
  proposals.push(proposal);
  savePendingProposals(absSpec, proposals);

  return {
    status: 'awaiting_approval',
    approval_mode: 'manual',
    proposal_id: proposal.id,
    author,
    summary,
    validation,
    diff
  };
}

export function approveProposal(specPath, proposalId, options = {}) {
  const absSpec = resolve(specPath);
  const proposals = loadPendingProposals(absSpec);
  const idx = proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    throw new Error(`Pending proposal "${proposalId}" not found.`);
  }
  const proposal = proposals[idx];
  const finalSpec = canonicalizeSpec(proposal.proposed_spec);
  const validation = validateSpec(finalSpec, { strictStateMachines: options.strictStateMachines });
  if (!validation.ok && !options.force) {
    return {
      status: 'blocked',
      proposal_id: proposalId,
      validation,
      reason: 'Proposal has static verification errors. Fix before approving (or pass --force).'
    };
  }

  // Promote awaiting_approval nodes to approved
  for (const mod of finalSpec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      if (fn.status === 'awaiting_approval') {
        fn.status = 'approved';
      }
    }
  }

  writeFileSync(absSpec, stringifyCanonical(finalSpec), 'utf8');
  proposals.splice(idx, 1);
  savePendingProposals(absSpec, proposals);

  let codegen = null;
  if (options.outDir) {
    codegen = generateCode(finalSpec, options.outDir);
  }

  const snapshot = options.skipSnapshot
    ? null
    : recordSnapshot(
        absSpec,
        finalSpec,
        {
          author: proposal.author,
          summary: proposal.summary,
          validation_status: validation.ok ? 'valid' : 'forced_with_errors'
        },
        {
          backend: options.backend,
          extraFiles: options.commitGenerated && codegen ? codegen.files.map((f) => f.path) : []
        }
      );

  return {
    status: 'approved',
    proposal_id: proposalId,
    author: proposal.author,
    summary: proposal.summary,
    validation,
    diff: proposal.diff,
    codegen,
    snapshot,
    spec: finalSpec
  };
}

export function rejectProposal(specPath, proposalId, reason = '') {
  const absSpec = resolve(specPath);
  const proposals = loadPendingProposals(absSpec);
  const idx = proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    throw new Error(`Pending proposal "${proposalId}" not found.`);
  }
  const [removed] = proposals.splice(idx, 1);
  savePendingProposals(absSpec, proposals);
  return {
    status: 'rejected',
    proposal_id: proposalId,
    summary: removed.summary,
    reason
  };
}
