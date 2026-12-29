import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { stringifySorted } from './canonical.mjs';
import { deriveLayoutPath } from './layout.mjs';

export function defaultRegistryPath() {
  return process.env.BLOOD_PLANNER_REGISTRY
    ? resolve(process.env.BLOOD_PLANNER_REGISTRY)
    : join(homedir(), '.blood-planner', 'projects.json');
}

function sanitizeProjectId(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'project';
}

export function loadRegistry(registryPath = defaultRegistryPath()) {
  if (!existsSync(registryPath)) {
    return { version: '1.0', default_project: null, projects: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(registryPath, 'utf8'));
    return {
      version: '1.0',
      default_project: parsed?.default_project ?? null,
      projects: Array.isArray(parsed?.projects) ? parsed.projects : []
    };
  } catch {
    return { version: '1.0', default_project: null, projects: [] };
  }
}

export function saveRegistry(registry, registryPath = defaultRegistryPath()) {
  mkdirSync(dirname(registryPath), { recursive: true });
  writeFileSync(registryPath, stringifySorted(registry), 'utf8');
  return registry;
}

/**
 * Register a project folder/spec in the persistent registry and return its normalized entry.
 */
export function registerProject(specPathArg, options = {}) {
  const registryPath = options.registryPath ?? defaultRegistryPath();
  const absSpec = resolve(specPathArg);
  if (!existsSync(absSpec)) {
    throw new Error(`Spec file not found: ${absSpec}`);
  }
  const spec = JSON.parse(readFileSync(absSpec, 'utf8'));
  const outDir = options.outDir ? resolve(options.outDir) : dirname(absSpec);
  const layoutPath = options.layoutPath ? resolve(options.layoutPath) : deriveLayoutPath(absSpec);
  const id = sanitizeProjectId(options.id ?? spec.project?.name ?? dirname(absSpec).split('/').pop());

  const registry = loadRegistry(registryPath);
  const entry = {
    id,
    name: spec.project?.name ?? id,
    spec_path: absSpec,
    layout_path: layoutPath,
    out_dir: outDir,
    backend: options.backend ?? 'auto',
    added_at: new Date().toISOString()
  };

  const existingIdx = registry.projects.findIndex((p) => p.id === id || p.spec_path === absSpec);
  if (existingIdx !== -1) {
    registry.projects[existingIdx] = { ...registry.projects[existingIdx], ...entry };
  } else {
    registry.projects.push(entry);
  }
  if (!registry.default_project || options.setDefault) {
    registry.default_project = entry.id;
  }
  saveRegistry(registry, registryPath);
  return entry;
}

export function unregisterProject(projectId, registryPath = defaultRegistryPath()) {
  const registry = loadRegistry(registryPath);
  const before = registry.projects.length;
  registry.projects = registry.projects.filter((p) => p.id !== projectId);
  if (registry.default_project === projectId) {
    registry.default_project = registry.projects[0]?.id ?? null;
  }
  saveRegistry(registry, registryPath);
  return { removed: before !== registry.projects.length, default_project: registry.default_project };
}

/**
 * In-memory WorkspaceManager used by the HTTP server and MCP server so a single
 * process can safely orchestrate multiple Blood projects concurrently.
 */
export class WorkspaceManager {
  constructor(options = {}) {
    this.registryPath = options.registryPath ?? defaultRegistryPath();
    this.projects = new Map();
    this.defaultProjectId = null;

    if (options.loadFromRegistry) {
      const reg = loadRegistry(this.registryPath);
      for (const p of reg.projects) {
        if (existsSync(p.spec_path)) {
          this.projects.set(p.id, { ...p });
        }
      }
      if (reg.default_project && this.projects.has(reg.default_project)) {
        this.defaultProjectId = reg.default_project;
      }
    }

    if (options.initialProject) {
      this.addInMemory(options.initialProject, { setDefault: true });
    }
  }

  addInMemory(proj, options = {}) {
    const absSpec = resolve(proj.specPath ?? proj.spec_path);
    const outDir = proj.outDir || proj.out_dir ? resolve(proj.outDir ?? proj.out_dir) : dirname(absSpec);
    const layoutPath = proj.layoutPath || proj.layout_path ? resolve(proj.layoutPath ?? proj.layout_path) : deriveLayoutPath(absSpec);
    let name = proj.name;
    if (!name && existsSync(absSpec)) {
      try { name = JSON.parse(readFileSync(absSpec, 'utf8')).project?.name; } catch { /* ignore */ }
    }
    const id = sanitizeProjectId(proj.id ?? name ?? dirname(absSpec).split('/').pop());
    const entry = {
      id,
      name: name ?? id,
      spec_path: absSpec,
      layout_path: layoutPath,
      out_dir: outDir,
      backend: proj.backend ?? 'auto'
    };
    this.projects.set(id, entry);
    if (!this.defaultProjectId || options.setDefault) {
      this.defaultProjectId = id;
    }
    return entry;
  }

  registerPersistent(specPathArg, options = {}) {
    const entry = registerProject(specPathArg, { ...options, registryPath: this.registryPath });
    this.projects.set(entry.id, entry);
    if (options.setDefault || !this.defaultProjectId) {
      this.defaultProjectId = entry.id;
    }
    return entry;
  }

  unregisterPersistent(projectId) {
    const res = unregisterProject(projectId, this.registryPath);
    this.projects.delete(projectId);
    if (this.defaultProjectId === projectId) {
      this.defaultProjectId = this.projects.keys().next().value ?? null;
    }
    return res;
  }

  list() {
    return [...this.projects.values()].map((p) => {
      let exists = existsSync(p.spec_path);
      let approval_mode = null;
      let db_engine = 'none';
      if (exists) {
        try {
          const spec = JSON.parse(readFileSync(p.spec_path, 'utf8'));
          approval_mode = spec.project?.approval_mode ?? 'manual';
          db_engine = spec.project?.database?.engine ?? 'none';
          p.name = spec.project?.name ?? p.name;
        } catch { /* ignore */ }
      }
      return {
        ...p,
        exists,
        approval_mode,
        db_engine,
        is_default: p.id === this.defaultProjectId
      };
    });
  }

  get(projectId) {
    if (!projectId) {
      if (!this.defaultProjectId) return null;
      return this.projects.get(this.defaultProjectId) ?? null;
    }
    return this.projects.get(projectId) ?? null;
  }
}
