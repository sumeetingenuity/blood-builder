import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { qualifiedFnId, normalizeInvariant } from './canonical.mjs';
import { extractTypeRefs } from './validator.mjs';
import { extractBodies, formatFunctionSignature, beginMarker, endMarker } from './codegen.mjs';

/**
 * Produce a minimal, token-efficient contract slice for a single function hole.
 * Includes ONLY:
 * - Target function spec, invariants, and current marker body (if generated)
 * - Types referenced directly by its params, returns, and fails
 * - Signatures + needs/fails clauses of its direct depends_on callees (NO bodies)
 * - Module effect policy & forbidden effects
 */
export function buildSlice(spec, targetRef, options = {}) {
  const outDir = options.outDir ? resolve(options.outDir) : null;

  // Build lookups
  const fnIndex = new Map();
  const typeIndex = new Map();
  const shortMatches = new Map();

  for (const mod of spec.modules ?? []) {
    for (const td of mod.types ?? []) {
      typeIndex.set(td.name, { module_id: mod.id, ...td });
      typeIndex.set(`${mod.id}.${td.name}`, { module_id: mod.id, ...td });
    }
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      fnIndex.set(qid, { mod, fn, qid });
      const list = shortMatches.get(fn.id) ?? [];
      list.push(qid);
      shortMatches.set(fn.id, list);
    }
  }

  let targetEntry = fnIndex.get(targetRef);
  if (!targetEntry) {
    const matches = shortMatches.get(targetRef) ?? [];
    if (matches.length === 1) {
      targetEntry = fnIndex.get(matches[0]);
    } else if (matches.length > 1) {
      throw new Error(`Ambiguous function target "${targetRef}". Matches: ${matches.join(', ')}`);
    } else {
      throw new Error(`Target function "${targetRef}" not found in spec.`);
    }
  }

  const { mod, fn, qid } = targetEntry;

  // Collect referenced local types (params, returns, fails, and 1-hop nested field types)
  const neededTypeNames = new Set();
  const queue = [];
  const enqueueFromType = (expr) => {
    for (const ref of extractTypeRefs(expr)) {
      if (ref.startsWith('std.') || ref.startsWith('pkg.')) continue;
      if (typeIndex.has(ref) && !neededTypeNames.has(ref)) {
        neededTypeNames.add(ref);
        queue.push(typeIndex.get(ref));
      }
    }
  };
  for (const p of fn.params ?? []) enqueueFromType(p.type);
  enqueueFromType(fn.returns);
  for (const e of fn.fails ?? []) enqueueFromType(e);

  while (queue.length > 0) {
    const td = queue.shift();
    for (const f of td.fields ?? []) enqueueFromType(f.type);
    for (const v of td.variants ?? []) {
      if (v.payload) enqueueFromType(v.payload);
      for (const f of v.fields ?? []) enqueueFromType(f.type);
    }
  }

  const referencedTypes = [...neededTypeNames].sort().map((k) => {
    const td = typeIndex.get(k);
    return {
      module_id: td.module_id,
      name: td.name,
      kind: td.kind,
      derives: td.derives ?? [],
      ...(td.fields ? { fields: td.fields } : {}),
      ...(td.variants ? { variants: td.variants } : {})
    };
  });

  // Direct dependencies: signatures + needs only (NO bodies!)
  const dependencies = (fn.depends_on ?? []).map((depRef) => {
    let depEntry = fnIndex.get(depRef) ?? fnIndex.get(`${mod.id}.${depRef}`);
    if (!depEntry) {
      const m = shortMatches.get(depRef) ?? [];
      if (m.length === 1) depEntry = fnIndex.get(m[0]);
    }
    if (!depEntry) {
      return { id: depRef, resolved: false };
    }
    return {
      id: depEntry.qid,
      module_id: depEntry.mod.id,
      signature: formatFunctionSignature(depEntry.fn),
      needs: depEntry.fn.needs ?? [],
      fails: depEntry.fn.fails ?? [],
      is_pure: depEntry.fn.is_pure
    };
  });

  // Read current body if outDir exists
  let currentBody = null;
  let sourceFile = null;
  if (outDir) {
    const abs = join(outDir, mod.path);
    sourceFile = mod.path;
    if (existsSync(abs)) {
      const bodies = extractBodies(readFileSync(abs, 'utf8'));
      const entry = bodies.get(qid);
      if (entry !== undefined) {
        currentBody = entry.body;
      }
    }
  }

  const forbidEffects = [
    ...(spec.project?.policy?.forbid_effects?.['*'] ?? []),
    ...(spec.project?.policy?.forbid_effects?.[mod.id] ?? [])
  ];

  return {
    target: qid,
    module: {
      id: mod.id,
      path: mod.path,
      namespace: mod.namespace ?? `${spec.project.name.replace(/-/g, '_')}.${mod.id}`,
      allowed_effects: mod.allowed_effects ?? [],
      forbidden_effects: [...new Set(forbidEffects)].sort(),
      require_pure: (spec.project?.policy?.require_pure_modules ?? []).includes(mod.id)
    },
    function: {
      id: qid,
      name: fn.name,
      signature: formatFunctionSignature(fn),
      params: fn.params ?? [],
      returns: fn.returns,
      doc: fn.doc ?? '',
      needs: fn.needs ?? [],
      fails: fn.fails ?? [],
      is_pure: fn.is_pure,
      impl_mode: fn.impl_mode,
      status: fn.status,
      invariants: (fn.invariants ?? []).map(normalizeInvariant)
    },
    markers: {
      begin: beginMarker(qid),
      end: endMarker(qid)
    },
    current_body: currentBody,
    source_file: sourceFile,
    referenced_types: referencedTypes,
    dependencies
  };
}

export function formatSliceMarkdown(slice) {
  const lines = [
    `# Slice Contract: \`${slice.target}\``,
    '',
    `- **Module:** \`${slice.module.id}\` (\`${slice.module.path}\`, namespace \`${slice.module.namespace}\`)`,
    `- **Allowed effects:** ${slice.module.allowed_effects.length ? slice.module.allowed_effects.map((e) => `\`${e}\``).join(', ') : '_none (pure)_'}`,
    `- **Forbidden effects:** ${slice.module.forbidden_effects.length ? slice.module.forbidden_effects.map((e) => `\`${e}\``).join(', ') : '_none_'}`,
    `- **Status:** \`${slice.function.status}\` | **Pure:** \`${slice.function.is_pure}\` | **Mode:** \`${slice.function.impl_mode}\``,
    '',
    '## Signature',
    '```blood',
    slice.function.signature,
    '```',
    ''
  ];

  if (slice.function.doc) {
    lines.push(slice.function.doc, '');
  }

  if (slice.function.invariants.length > 0) {
    lines.push('## Invariants');
    for (const inv of slice.function.invariants) {
      lines.push(`- **[${inv.kind}]** \`${inv.expr}\``);
    }
    lines.push('');
  }

  if (slice.referenced_types.length > 0) {
    lines.push('## Referenced Types');
    for (const t of slice.referenced_types) {
      lines.push(`- \`${t.module_id}.${t.name}\` (${t.kind})`);
      if (t.fields) {
        for (const f of t.fields) lines.push(`  - \`${f.name}: ${f.type}\``);
      }
      if (t.variants) {
        for (const v of t.variants) lines.push(`  - \`.${v.name}\`${v.payload ? `(${v.payload})` : ''}`);
      }
    }
    lines.push('');
  }

  if (slice.dependencies.length > 0) {
    lines.push('## Direct Dependencies (signatures only)');
    for (const d of slice.dependencies) {
      if (d.resolved === false) {
        lines.push(`- \`${d.id}\` _(unresolved)_`);
      } else {
        lines.push(`- \`${d.signature}\` (needs: [${d.needs.join(', ')}])`);
      }
    }
    lines.push('');
  }

  lines.push('## Editable Hole Markers');
  lines.push('```blood');
  lines.push(slice.markers.begin);
  lines.push(slice.current_body ?? '    // write implementation here');
  lines.push(slice.markers.end);
  lines.push('```');
  return `${lines.join('\n')}\n`;
}
