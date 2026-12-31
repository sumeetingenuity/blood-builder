import { createHash } from 'node:crypto';

function uniqueSortedStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function compareById(a, b) {
  const ai = String(a?.id ?? '');
  const bi = String(b?.id ?? '');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

/**
 * Recursively sort all object keys alphabetically so JSON output is 100% deterministic.
 */
export function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = sortKeysDeep(value[key]);
      }
    }
    return out;
  }
  return value;
}

/**
 * Normalize a Spec AST into canonical structure:
 * - Sorted keys at every nesting level
 * - Sorted & deduplicated set-like arrays (effects, imports, needs, fails, depends_on, states, events, derives)
 * - Modules, types, functions, and state_machines sorted by id
 * - Preserves semantic order of params, struct fields, enum variants, and invariants
 */
export function canonicalizeSpec(spec) {
  const copy = structuredClone(spec);

  if (copy.project) {
    if (Array.isArray(copy.project.allowed_global_effects)) {
      copy.project.allowed_global_effects = uniqueSortedStrings(copy.project.allowed_global_effects);
    }
    if (copy.project.policy) {
      if (copy.project.policy.forbid_effects && typeof copy.project.policy.forbid_effects === 'object') {
        const normForbid = {};
        for (const k of Object.keys(copy.project.policy.forbid_effects).sort()) {
          normForbid[k] = uniqueSortedStrings(copy.project.policy.forbid_effects[k]);
        }
        copy.project.policy.forbid_effects = normForbid;
      }
      if (Array.isArray(copy.project.policy.require_pure_modules)) {
        copy.project.policy.require_pure_modules = uniqueSortedStrings(copy.project.policy.require_pure_modules);
      }
    }
  }

  if (Array.isArray(copy.dependencies)) {
    copy.dependencies = copy.dependencies
      .map((d) => {
        const nd = { ...d };
        if (Array.isArray(nd.caps)) nd.caps = uniqueSortedStrings(nd.caps);
        if (Array.isArray(nd.grants)) {
          nd.grants = nd.grants
            .map((g) => ({ ...g, caps: uniqueSortedStrings(g.caps) }))
            .sort((a, b) => (a.via ?? []).join('.').localeCompare((b.via ?? []).join('.')));
        }
        return nd;
      })
      .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
  }

  if (Array.isArray(copy.tables)) {
    copy.tables = copy.tables
      .map((t) => ({ ...t }))
      .sort(compareById);
  }

  if (Array.isArray(copy.pages)) {
    copy.pages = copy.pages
      .map((p) => ({ ...p }))
      .sort(compareById);
  }

  if (Array.isArray(copy.jobs)) {
    copy.jobs = copy.jobs
      .map((j) => ({ ...j }))
      .sort(compareById);
  }

  if (Array.isArray(copy.zones)) {
    copy.zones = copy.zones
      .map((z) => ({
        ...z,
        ...(Array.isArray(z.module_ids) ? { module_ids: uniqueSortedStrings(z.module_ids) } : {}),
        ...(Array.isArray(z.table_ids) ? { table_ids: uniqueSortedStrings(z.table_ids) } : {}),
        ...(Array.isArray(z.page_ids) ? { page_ids: uniqueSortedStrings(z.page_ids) } : {}),
        ...(Array.isArray(z.job_ids) ? { job_ids: uniqueSortedStrings(z.job_ids) } : {}),
        ...(Array.isArray(z.depends_on) ? { depends_on: uniqueSortedStrings(z.depends_on) } : {})
      }))
      .sort(compareById);
  }

  if (Array.isArray(copy.modules)) {
    copy.modules = copy.modules.map((mod) => {
      const m = { ...mod };
      m.allowed_effects = uniqueSortedStrings(m.allowed_effects);
      m.imports = uniqueSortedStrings(m.imports);
      if (Array.isArray(m.types)) {
        m.types = m.types
          .map((t) => {
            const nt = { ...t };
            if (Array.isArray(nt.derives)) nt.derives = uniqueSortedStrings(nt.derives);
            return nt;
          })
          .sort(compareById);
      } else {
        m.types = [];
      }
      if (Array.isArray(m.functions)) {
        m.functions = m.functions
          .map((fn) => {
            const nf = { ...fn };
            nf.needs = uniqueSortedStrings(nf.needs);
            if (Array.isArray(nf.fails)) nf.fails = uniqueSortedStrings(nf.fails);
            nf.depends_on = uniqueSortedStrings(nf.depends_on);
            if (!Array.isArray(nf.invariants)) nf.invariants = [];
            if (!Array.isArray(nf.params)) nf.params = [];
            return nf;
          })
          .sort(compareById);
      } else {
        m.functions = [];
      }
      return m;
    }).sort(compareById);
  }

  if (Array.isArray(copy.state_machines)) {
    copy.state_machines = copy.state_machines
      .map((sm) => {
        const ns = { ...sm };
        ns.states = uniqueSortedStrings(ns.states);
        ns.events = uniqueSortedStrings(ns.events);
        if (Array.isArray(ns.transitions)) {
          ns.transitions = [...ns.transitions].sort((a, b) => {
            const ka = `${a.from}\0${a.event}\0${a.to}\0${a.guard ?? ''}`;
            const kb = `${b.from}\0${b.event}\0${b.to}\0${b.guard ?? ''}`;
            return ka < kb ? -1 : ka > kb ? 1 : 0;
          });
        }
        return ns;
      })
      .sort(compareById);
  }

  return sortKeysDeep(copy);
}

/**
 * Serialize a Spec AST canonically with trailing newline for minimal Git diffs.
 */
export function stringifyCanonical(spec) {
  return `${JSON.stringify(canonicalizeSpec(spec), null, 2)}\n`;
}

/**
 * Serialize any JSON object with sorted keys and trailing newline.
 */
export function stringifySorted(obj) {
  return `${JSON.stringify(sortKeysDeep(obj), null, 2)}\n`;
}

/**
 * Compute deterministic short SHA-256 digest of a canonical spec.
 */
export function specDigest(spec) {
  return createHash('sha256').update(stringifyCanonical(spec)).digest('hex');
}

export function deepEqual(a, b) {
  return JSON.stringify(sortKeysDeep(a)) === JSON.stringify(sortKeysDeep(b));
}

export function qualifiedFnId(moduleId, fnId) {
  return fnId.includes('.') ? fnId : `${moduleId}.${fnId}`;
}

export function normalizeInvariant(inv) {
  if (typeof inv === 'string') {
    const trimmed = inv.trim();
    if (trimmed.startsWith('pre:')) return { kind: 'pre', expr: trimmed.slice(4).trim(), raw: inv };
    if (trimmed.startsWith('post:')) return { kind: 'post', expr: trimmed.slice(5).trim(), raw: inv };
    if (trimmed.startsWith('state:')) return { kind: 'state', expr: trimmed.slice(6).trim(), raw: inv };
    if (trimmed.startsWith('property:')) return { kind: 'property', expr: trimmed.slice(9).trim(), raw: inv };
    return { kind: 'property', expr: trimmed, raw: inv };
  }
  return { kind: inv.kind ?? 'property', expr: String(inv.expr ?? '').trim(), doc: inv.doc, raw: inv };
}
