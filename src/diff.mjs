import { deepEqual, qualifiedFnId } from './canonical.mjs';

function diffStringSets(beforeArr = [], afterArr = []) {
  const b = new Set(beforeArr);
  const a = new Set(afterArr);
  const added = [...a].filter((x) => !b.has(x)).sort();
  const removed = [...b].filter((x) => !a.has(x)).sort();
  return { added, removed };
}

function mapBy(arr, keyFn) {
  const m = new Map();
  for (const item of arr ?? []) {
    m.set(keyFn(item), item);
  }
  return m;
}

/**
 * Compute a semantic graph diff between two Spec AST objects.
 * Reports added/removed/modified modules, types, functions, edges, invariants,
 * needs effects, project policies, and state machines.
 */
export function semanticDiff(specA, specB) {
  const projectChanges = [];
  const pA = specA?.project ?? {};
  const pB = specB?.project ?? {};

  if (pA.name !== pB.name) {
    projectChanges.push({ field: 'name', before: pA.name, after: pB.name });
  }
  if (pA.approval_mode !== pB.approval_mode) {
    projectChanges.push({ field: 'approval_mode', before: pA.approval_mode, after: pB.approval_mode });
  }
  if (!deepEqual(pA.database ?? null, pB.database ?? null)) {
    projectChanges.push({ field: 'database', before: pA.database ?? null, after: pB.database ?? null });
  }
  if (!deepEqual(pA.deploy ?? null, pB.deploy ?? null)) {
    projectChanges.push({ field: 'deploy', before: pA.deploy ?? null, after: pB.deploy ?? null });
  }
  const globalEffDiff = diffStringSets(pA.allowed_global_effects, pB.allowed_global_effects);
  if (globalEffDiff.added.length || globalEffDiff.removed.length) {
    projectChanges.push({ field: 'allowed_global_effects', ...globalEffDiff });
  }
  if (!deepEqual(pA.policy ?? {}, pB.policy ?? {})) {
    projectChanges.push({ field: 'policy', before: pA.policy ?? {}, after: pB.policy ?? {} });
  }

  const modsA = mapBy(specA?.modules ?? [], (m) => m.id);
  const modsB = mapBy(specB?.modules ?? [], (m) => m.id);

  const modules = { added: [], removed: [], modified: [] };
  const types = { added: [], removed: [], modified: [] };
  const functions = { added: [], removed: [], modified: [] };
  const edges = { added: [], removed: [] };
  const effects = [];

  for (const [id, mB] of modsB.entries()) {
    if (!modsA.has(id)) {
      modules.added.push({ id, path: mB.path, allowed_effects: mB.allowed_effects ?? [] });
      for (const td of mB.types ?? []) types.added.push({ id: `${id}.${td.id}`, module_id: id, name: td.name, kind: td.kind });
      for (const fn of mB.functions ?? []) {
        const qid = qualifiedFnId(id, fn.id);
        functions.added.push({ id: qid, module_id: id, name: fn.name, needs: fn.needs ?? [], is_pure: fn.is_pure });
        for (const dep of fn.depends_on ?? []) edges.added.push({ from: qid, to: dep });
        if ((fn.needs ?? []).length) effects.push({ target: qid, added: [...fn.needs].sort(), removed: [] });
      }
    }
  }

  for (const [id, mA] of modsA.entries()) {
    if (!modsB.has(id)) {
      modules.removed.push({ id, path: mA.path, allowed_effects: mA.allowed_effects ?? [] });
      for (const td of mA.types ?? []) types.removed.push({ id: `${id}.${td.id}`, module_id: id, name: td.name, kind: td.kind });
      for (const fn of mA.functions ?? []) {
        const qid = qualifiedFnId(id, fn.id);
        functions.removed.push({ id: qid, module_id: id, name: fn.name, needs: fn.needs ?? [] });
        for (const dep of fn.depends_on ?? []) edges.removed.push({ from: qid, to: dep });
      }
      continue;
    }

    const mB = modsB.get(id);
    const modChanges = {};
    if (mA.path !== mB.path) modChanges.path = { before: mA.path, after: mB.path };
    const impDiff = diffStringSets(mA.imports, mB.imports);
    if (impDiff.added.length || impDiff.removed.length) modChanges.imports = impDiff;
    const mEffDiff = diffStringSets(mA.allowed_effects, mB.allowed_effects);
    if (mEffDiff.added.length || mEffDiff.removed.length) {
      modChanges.allowed_effects = mEffDiff;
      effects.push({ target: `module:${id}`, ...mEffDiff });
    }
    if (Object.keys(modChanges).length > 0) {
      modules.modified.push({ id, changes: modChanges });
    }

    // Types
    const tA = mapBy(mA.types ?? [], (t) => t.id);
    const tB = mapBy(mB.types ?? [], (t) => t.id);
    for (const [tid, tb] of tB.entries()) {
      if (!tA.has(tid)) {
        types.added.push({ id: `${id}.${tid}`, module_id: id, name: tb.name, kind: tb.kind });
      } else if (!deepEqual(tA.get(tid), tb)) {
        types.modified.push({ id: `${id}.${tid}`, module_id: id, name: tb.name, before: tA.get(tid), after: tb });
      }
    }
    for (const [tid, ta] of tA.entries()) {
      if (!tB.has(tid)) {
        types.removed.push({ id: `${id}.${tid}`, module_id: id, name: ta.name, kind: ta.kind });
      }
    }

    // Functions
    const fA = mapBy(mA.functions ?? [], (f) => qualifiedFnId(id, f.id));
    const fB = mapBy(mB.functions ?? [], (f) => qualifiedFnId(id, f.id));
    for (const [qid, fb] of fB.entries()) {
      if (!fA.has(qid)) {
        functions.added.push({ id: qid, module_id: id, name: fb.name, needs: fb.needs ?? [], is_pure: fb.is_pure });
        for (const dep of fb.depends_on ?? []) edges.added.push({ from: qid, to: dep });
        if ((fb.needs ?? []).length) effects.push({ target: qid, added: [...fb.needs].sort(), removed: [] });
        continue;
      }
      const fa = fA.get(qid);
      const fc = {};
      if (fa.name !== fb.name) fc.name = { before: fa.name, after: fb.name };
      if (!deepEqual(fa.params ?? [], fb.params ?? [])) fc.params = { before: fa.params ?? [], after: fb.params ?? [] };
      if (fa.returns !== fb.returns) fc.returns = { before: fa.returns, after: fb.returns };
      if (fa.is_pure !== fb.is_pure) fc.is_pure = { before: fa.is_pure, after: fb.is_pure };
      if (fa.impl_mode !== fb.impl_mode) fc.impl_mode = { before: fa.impl_mode, after: fb.impl_mode };
      if (fa.status !== fb.status) fc.status = { before: fa.status, after: fb.status };
      if ((fa.doc ?? '') !== (fb.doc ?? '')) fc.doc = { before: fa.doc ?? '', after: fb.doc ?? '' };

      const needsDiff = diffStringSets(fa.needs, fb.needs);
      if (needsDiff.added.length || needsDiff.removed.length) {
        fc.needs = needsDiff;
        effects.push({ target: qid, ...needsDiff });
      }
      const failsDiff = diffStringSets(fa.fails, fb.fails);
      if (failsDiff.added.length || failsDiff.removed.length) fc.fails = failsDiff;
      const depsDiff = diffStringSets(fa.depends_on, fb.depends_on);
      if (depsDiff.added.length || depsDiff.removed.length) {
        fc.depends_on = depsDiff;
        for (const to of depsDiff.added) edges.added.push({ from: qid, to });
        for (const to of depsDiff.removed) edges.removed.push({ from: qid, to });
      }
      if (!deepEqual(fa.invariants ?? [], fb.invariants ?? [])) {
        fc.invariants = { before: fa.invariants ?? [], after: fb.invariants ?? [] };
      }
      if (Object.keys(fc).length > 0) {
        functions.modified.push({ id: qid, module_id: id, changes: fc });
      }
    }
    for (const [qid, fa] of fA.entries()) {
      if (!fB.has(qid)) {
        functions.removed.push({ id: qid, module_id: id, name: fa.name, needs: fa.needs ?? [] });
        for (const dep of fa.depends_on ?? []) edges.removed.push({ from: qid, to: dep });
      }
    }
  }

  // State machines
  const smA = mapBy(specA?.state_machines ?? [], (s) => s.id);
  const smB = mapBy(specB?.state_machines ?? [], (s) => s.id);
  const state_machines = { added: [], removed: [], modified: [] };
  for (const [sid, sb] of smB.entries()) {
    if (!smA.has(sid)) {
      state_machines.added.push({ id: sid, name: sb.name });
    } else if (!deepEqual(smA.get(sid), sb)) {
      const sa = smA.get(sid);
      const sc = {};
      const stDiff = diffStringSets(sa.states, sb.states);
      if (stDiff.added.length || stDiff.removed.length) sc.states = stDiff;
      const evDiff = diffStringSets(sa.events, sb.events);
      if (evDiff.added.length || evDiff.removed.length) sc.events = evDiff;
      if (sa.initial !== sb.initial) sc.initial = { before: sa.initial, after: sb.initial };
      if (!deepEqual(sa.transitions ?? [], sb.transitions ?? [])) {
        sc.transitions = { before: sa.transitions ?? [], after: sb.transitions ?? [] };
      }
      if (!deepEqual(sa.invariants ?? [], sb.invariants ?? [])) {
        sc.invariants = { before: sa.invariants ?? [], after: sb.invariants ?? [] };
      }
      state_machines.modified.push({ id: sid, changes: sc });
    }
  }
  for (const [sid, sa] of smA.entries()) {
    if (!smB.has(sid)) {
      state_machines.removed.push({ id: sid, name: sa.name });
    }
  }

  // Dependencies & Tables
  const depA = mapBy(specA?.dependencies ?? [], (d) => d.name);
  const depB = mapBy(specB?.dependencies ?? [], (d) => d.name);
  const dependencies = { added: [], removed: [], modified: [] };
  for (const [name, db] of depB.entries()) {
    if (!depA.has(name)) dependencies.added.push({ name, source: db.source, caps: db.caps ?? [] });
    else if (!deepEqual(depA.get(name), db)) dependencies.modified.push({ name, before: depA.get(name), after: db });
  }
  for (const [name] of depA.entries()) {
    if (!depB.has(name)) dependencies.removed.push({ name });
  }

  const tblA = mapBy(specA?.tables ?? [], (t) => t.id);
  const tblB = mapBy(specB?.tables ?? [], (t) => t.id);
  const tables = { added: [], removed: [], modified: [] };
  for (const [tid, tb] of tblB.entries()) {
    if (!tblA.has(tid)) tables.added.push({ id: tid, name: tb.name, module_id: tb.module_id });
    else if (!deepEqual(tblA.get(tid), tb)) tables.modified.push({ id: tid, name: tb.name });
  }
  for (const [tid, ta] of tblA.entries()) {
    if (!tblB.has(tid)) tables.removed.push({ id: tid, name: ta.name });
  }

  const pgA = mapBy(specA?.pages ?? [], (p) => p.id);
  const pgB = mapBy(specB?.pages ?? [], (p) => p.id);
  const pages = { added: [], removed: [], modified: [] };
  for (const [pid, pb] of pgB.entries()) {
    if (!pgA.has(pid)) pages.added.push({ id: pid, route: pb.route, title: pb.title });
    else if (!deepEqual(pgA.get(pid), pb)) pages.modified.push({ id: pid, route: pb.route });
  }
  for (const [pid, pa] of pgA.entries()) {
    if (!pgB.has(pid)) pages.removed.push({ id: pid, route: pa.route });
  }

  const jbA = mapBy(specA?.jobs ?? [], (j) => j.id);
  const jbB = mapBy(specB?.jobs ?? [], (j) => j.id);
  const jobs = { added: [], removed: [], modified: [] };
  for (const [jid, jb] of jbB.entries()) {
    if (!jbA.has(jid)) jobs.added.push({ id: jid, schedule: jb.schedule, handler_fn: jb.handler_fn });
    else if (!deepEqual(jbA.get(jid), jb)) jobs.modified.push({ id: jid, schedule: jb.schedule });
  }
  for (const [jid, ja] of jbA.entries()) {
    if (!jbB.has(jid)) jobs.removed.push({ id: jid, schedule: ja.schedule });
  }

  const addedCount = modules.added.length + types.added.length + functions.added.length + state_machines.added.length + dependencies.added.length + tables.added.length + pages.added.length + jobs.added.length;
  const removedCount = modules.removed.length + types.removed.length + functions.removed.length + state_machines.removed.length + dependencies.removed.length + tables.removed.length + pages.removed.length + jobs.removed.length;
  const modifiedCount = projectChanges.length + modules.modified.length + types.modified.length + functions.modified.length + state_machines.modified.length + dependencies.modified.length + tables.modified.length + pages.modified.length + jobs.modified.length;

  return {
    project: projectChanges,
    dependencies,
    tables,
    pages,
    jobs,
    modules,
    types,
    functions,
    edges,
    effects,
    state_machines,
    summary: {
      total_changes: addedCount + removedCount + modifiedCount,
      added: addedCount,
      removed: removedCount,
      modified: modifiedCount,
      edge_changes: edges.added.length + edges.removed.length,
      effect_changes: effects.length
    }
  };
}

export function formatSemanticDiff(diff) {
  const lines = [];
  const s = diff.summary;
  lines.push(`Semantic Diff: ${s.total_changes} change(s) (+${s.added} -${s.removed} ~${s.modified}, ${s.edge_changes} edge, ${s.effect_changes} effect)`);
  for (const pc of diff.project) {
    lines.push(`  ~ project.${pc.field}`);
  }
  for (const m of diff.modules.added) lines.push(`  + module ${m.id} (${m.path})`);
  for (const m of diff.modules.removed) lines.push(`  - module ${m.id}`);
  for (const m of diff.modules.modified) lines.push(`  ~ module ${m.id} [${Object.keys(m.changes).join(', ')}]`);
  for (const t of diff.types.added) lines.push(`  + type ${t.id} (${t.kind})`);
  for (const t of diff.types.removed) lines.push(`  - type ${t.id}`);
  for (const t of diff.types.modified) lines.push(`  ~ type ${t.id}`);
  for (const f of diff.functions.added) lines.push(`  + fn ${f.id}${f.needs.length ? ` needs { ${f.needs.join(', ')} }` : ''}`);
  for (const f of diff.functions.removed) lines.push(`  - fn ${f.id}`);
  for (const f of diff.functions.modified) {
    const parts = Object.keys(f.changes);
    lines.push(`  ~ fn ${f.id} [${parts.join(', ')}]`);
    if (f.changes.needs) {
      if (f.changes.needs.added.length) lines.push(`      +needs: ${f.changes.needs.added.join(', ')}`);
      if (f.changes.needs.removed.length) lines.push(`      -needs: ${f.changes.needs.removed.join(', ')}`);
    }
  }
  for (const e of diff.edges.added) lines.push(`  + edge ${e.from} -> ${e.to}`);
  for (const e of diff.edges.removed) lines.push(`  - edge ${e.from} -> ${e.to}`);
  for (const sm of diff.state_machines.added) lines.push(`  + state_machine ${sm.id}`);
  for (const sm of diff.state_machines.removed) lines.push(`  - state_machine ${sm.id}`);
  for (const sm of diff.state_machines.modified) lines.push(`  ~ state_machine ${sm.id} [${Object.keys(sm.changes).join(', ')}]`);
  return lines.join('\n');
}
