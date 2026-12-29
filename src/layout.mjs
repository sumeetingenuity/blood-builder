import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { stringifySorted, qualifiedFnId } from './canonical.mjs';

/**
 * Derive sibling layout path:
 *   foo.spec.json -> foo.layout.json
 *   spec.json     -> spec.layout.json
 *   foo.json      -> foo.layout.json
 */
export function deriveLayoutPath(specPath) {
  const dir = dirname(specPath);
  const name = basename(specPath);
  if (name.endsWith('.spec.json')) {
    return join(dir, `${name.slice(0, -'.spec.json'.length)}.layout.json`);
  }
  if (name.endsWith('.json')) {
    return join(dir, `${name.slice(0, -'.json'.length)}.layout.json`);
  }
  return join(dir, `${name}.layout.json`);
}

export function emptyLayout() {
  return {
    layout_version: '1.0',
    nodes: {},
    viewport: { x: 40, y: 40, zoom: 1 }
  };
}

export function loadLayout(layoutPath) {
  if (!existsSync(layoutPath)) {
    return emptyLayout();
  }
  try {
    const parsed = JSON.parse(readFileSync(layoutPath, 'utf8'));
    return {
      layout_version: '1.0',
      nodes: parsed?.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : {},
      viewport: parsed?.viewport && typeof parsed.viewport === 'object'
        ? {
            x: Number.isFinite(parsed.viewport.x) ? parsed.viewport.x : 40,
            y: Number.isFinite(parsed.viewport.y) ? parsed.viewport.y : 40,
            zoom: Number.isFinite(parsed.viewport.zoom) && parsed.viewport.zoom > 0 ? parsed.viewport.zoom : 1
          }
        : { x: 40, y: 40, zoom: 1 }
    };
  } catch {
    return emptyLayout();
  }
}

export function saveLayout(layoutPath, layout) {
  mkdirSync(dirname(layoutPath), { recursive: true });
  const collapsed = Array.isArray(layout?.collapsed_modules)
    ? [...new Set(layout.collapsed_modules.filter((m) => typeof m === 'string'))].sort()
    : [];
  const normalized = {
    layout_version: '1.0',
    nodes: {},
    collapsed_modules: collapsed,
    viewport: {
      x: Math.round((Number(layout?.viewport?.x) || 0) * 100) / 100,
      y: Math.round((Number(layout?.viewport?.y) || 0) * 100) / 100,
      zoom: Math.round((Number(layout?.viewport?.zoom) || 1) * 1000) / 1000
    }
  };
  for (const key of Object.keys(layout?.nodes ?? {}).sort()) {
    const pos = layout.nodes[key];
    if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
      normalized.nodes[key] = {
        x: Math.round(Number(pos.x)),
        y: Math.round(Number(pos.y))
      };
    }
  }
  writeFileSync(layoutPath, stringifySorted(normalized), 'utf8');
  return normalized;
}

/**
 * Ensure every function and state machine node has deterministic coordinates
 * without ever mutating spec.json.
 */
export function ensureLayoutDefaults(spec, layout) {
  const nodes = { ...(layout?.nodes ?? {}) };
  let modX = 80;
  for (const mod of spec.modules ?? []) {
    let fnY = 120;
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      if (!nodes[qid]) {
        nodes[qid] = { x: modX, y: fnY };
      }
      fnY += 140;
    }
    modX += 380;
  }
  let smY = 120;
  for (const sm of spec.state_machines ?? []) {
    const sid = `sm:${sm.id}`;
    if (!nodes[sid]) {
      nodes[sid] = { x: modX, y: smY };
    }
    smY += 170;
  }
  return {
    layout_version: '1.0',
    nodes,
    viewport: layout?.viewport ?? { x: 40, y: 40, zoom: 1 },
    collapsed_modules: Array.isArray(layout?.collapsed_modules) ? layout.collapsed_modules : []
  };
}

/**
 * Deterministic layered DAG auto-layout (pure modules left -> effectful middle -> external/DB right).
 * Writes coordinates strictly to layout object — never touches spec.json.
 */
export function computeAutoLayout(spec) {
  const nodes = {};
  const modDepth = new Map();
  const mods = spec.modules ?? [];
  const modById = new Map(mods.map((m) => [m.id, m]));

  // Compute topological depth for each module based on imports + cross-module depends_on
  const modDeps = new Map();
  for (const mod of mods) {
    const deps = new Set(mod.imports ?? []);
    for (const fn of mod.functions ?? []) {
      for (const d of fn.depends_on ?? []) {
        if (d.includes('.')) {
          const targetMod = d.split('.')[0];
          if (targetMod !== mod.id && modById.has(targetMod)) deps.add(targetMod);
        }
      }
    }
    modDeps.set(mod.id, [...deps]);
  }

  function depthOf(id, visiting = new Set()) {
    if (modDepth.has(id)) return modDepth.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const deps = modDeps.get(id) ?? [];
    const d = deps.length === 0 ? 0 : Math.max(...deps.map((dep) => depthOf(dep, visiting) + 1));
    visiting.delete(id);
    modDepth.set(id, d);
    return d;
  }

  for (const mod of mods) depthOf(mod.id);

  // Group modules by depth column (pure modules naturally land leftmost)
  const columns = new Map();
  for (const mod of mods) {
    const col = modDepth.get(mod.id) ?? 0;
    const arr = columns.get(col) ?? [];
    arr.push(mod);
    columns.set(col, arr);
  }

  let colX = 60;
  // Place frontend screens/pages & cron jobs on the leftmost column (Screens/Jobs -> Logic -> Data -> Packages)
  if ((spec.pages ?? []).length > 0 || (spec.jobs ?? []).length > 0) {
    let leftY = 90;
    for (const pg of spec.pages ?? []) {
      nodes[`page:${pg.id}`] = { x: colX, y: leftY };
      leftY += 116;
    }
    for (const jb of spec.jobs ?? []) {
      nodes[`job:${jb.id}`] = { x: colX, y: leftY };
      leftY += 112;
    }
    colX += 320;
  }

  for (const colIdx of [...columns.keys()].sort((a, b) => a - b)) {
    let curY = 90;
    const colMods = columns.get(colIdx).sort((a, b) => {
      const aPure = (a.allowed_effects ?? []).length === 0 ? 0 : 1;
      const bPure = (b.allowed_effects ?? []).length === 0 ? 0 : 1;
      return aPure - bPure || a.id.localeCompare(b.id);
    });
    for (const mod of colMods) {
      for (const fn of mod.functions ?? []) {
        nodes[qualifiedFnId(mod.id, fn.id)] = { x: colX, y: curY };
        curY += 126;
      }
      for (const sm of (spec.state_machines ?? []).filter((s) => s.module_id === mod.id)) {
        nodes[`sm:${sm.id}`] = { x: colX, y: curY };
        curY += 140;
      }
      for (const tbl of (spec.tables ?? []).filter((t) => t.module_id === mod.id)) {
        nodes[`tbl:${tbl.id}`] = { x: colX, y: curY };
        curY += 120;
      }
      curY += 44;
    }
    colX += 340;
  }

  // Place detached state machines, tables, and external dependencies on the rightmost boundary column
  let boundaryY = 90;
  for (const sm of (spec.state_machines ?? []).filter((s) => !s.module_id)) {
    nodes[`sm:${sm.id}`] = { x: colX, y: boundaryY };
    boundaryY += 140;
  }
  for (const tbl of (spec.tables ?? []).filter((t) => !t.module_id)) {
    nodes[`tbl:${tbl.id}`] = { x: colX, y: boundaryY };
    boundaryY += 120;
  }
  for (const dep of spec.dependencies ?? []) {
    nodes[`dep:${dep.name}`] = { x: colX, y: boundaryY };
    boundaryY += 108;
  }

  return {
    layout_version: '1.0',
    nodes,
    viewport: { x: 28, y: 24, zoom: 0.9 },
    collapsed_modules: []
  };
}
