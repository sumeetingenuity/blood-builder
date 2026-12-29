import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { canonicalizeSpec, stringifyCanonical } from './canonical.mjs';
import { saveLayout } from './layout.mjs';
import { validateSpec } from './validator.mjs';
import { generateCode } from './codegen.mjs';
import { detectGitRepo, recordSnapshot } from './versioning.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = join(__dirname, '..', 'examples');

const GITIGNORE_ENTRIES = [
  '.ast-pending.json',
  '.ast-leases.json',
  '.ast-audit.jsonl',
  '.ast-secrets.env',
  '.ast-artifacts/'
];

export function defaultProjectsBaseDir() {
  return process.env.BLOOD_PLANNER_PROJECTS_DIR
    ? resolve(process.env.BLOOD_PLANNER_PROJECTS_DIR)
    : join(homedir(), 'blood-projects');
}

export function sanitizeProjectName(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[^a-zA-Z_]+/, '');
  return cleaned || 'blood_app';
}

function buildStarterSpec(name, approvalMode = 'manual') {
  const ns = name.replace(/-/g, '_');
  return canonicalizeSpec({
    schema_version: '1.0',
    project: {
      name,
      allowed_global_effects: [],
      approval_mode: approvalMode,
      policy: {
        forbid_effects: {
          core: ['std.sys.Fs', 'std.sys.Db', 'std.sys.Net']
        },
        require_pure_modules: ['core']
      }
    },
    modules: [
      {
        id: 'core',
        path: 'src/core.blood',
        namespace: `${ns}.core`,
        doc: `Pure domain core for ${name}.`,
        allowed_effects: [],
        imports: [],
        types: [
          {
            id: 'greeting',
            name: 'Greeting',
            kind: 'struct',
            visibility: 'pub',
            derives: ['Eq', 'Show'],
            doc: 'Structured greeting payload.',
            fields: [
              { name: 'message', type: 'str', visibility: 'pub' }
            ]
          }
        ],
        functions: [
          {
            id: 'greet',
            name: 'greet',
            visibility: 'pub',
            params: [
              { name: 'name', type: 'str', mode: 'borrow' }
            ],
            returns: 'Greeting',
            doc: 'Create a pure greeting for the given name.',
            needs: [],
            depends_on: [],
            invariants: [
              'post: !r.message.is_empty()'
            ],
            impl_mode: 'hole',
            is_pure: true,
            status: 'planned'
          }
        ]
      }
    ],
    state_machines: []
  });
}

function buildStarterLayout() {
  return {
    layout_version: '1.0',
    nodes: {
      'core.greet': { x: 120, y: 140 }
    },
    viewport: { x: 40, y: 40, zoom: 1 }
  };
}

function ensureGitignore(targetDir) {
  const gitignorePath = join(targetDir, '.gitignore');
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  let added = 0;
  for (const entry of GITIGNORE_ENTRIES) {
    if (!lines.includes(entry)) {
      lines.push(entry);
      added++;
    }
  }
  if (added > 0 || !existsSync(gitignorePath)) {
    const content = `${lines.filter((l, i, arr) => !(i === arr.length - 1 && l === '')).join('\n')}\n`;
    writeFileSync(gitignorePath, content, 'utf8');
    return { path: gitignorePath, updated: true };
  }
  return { path: gitignorePath, updated: false };
}

/**
 * Initialize a new Blood AST Planner project directory with:
 * - spec.json (canonical minimal starter or order_pricing example)
 * - spec.layout.json (isolated node coordinates)
 * - .gitignore (ignores .ast-pending.json)
 * - optional git init + initial snapshot
 * - optional initial codegen (package.blood, src/*.blood, src/*_tests.blood)
 */
export function initProject(targetDirArg = '.', options = {}) {
  const targetDir = resolve(targetDirArg);
  const specPath = join(targetDir, 'spec.json');
  const layoutPath = join(targetDir, 'spec.layout.json');

  if (existsSync(specPath) && !options.force) {
    throw new Error(`Refusing to overwrite existing ${specPath} (pass --force to overwrite).`);
  }

  const approvalMode = options.approvalMode === 'auto' ? 'auto' : 'manual';
  const rawName = options.name ?? basename(targetDir);
  const name = sanitizeProjectName(rawName);
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name)) {
    throw new Error(`Invalid project name "${rawName}".`);
  }

  mkdirSync(targetDir, { recursive: true });

  let spec;
  let layout;
  if (options.example || options.template === 'order_pricing') {
    spec = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'order_pricing.spec.json'), 'utf8'));
    spec.project.name = name;
    spec.project.approval_mode = approvalMode;
    spec = canonicalizeSpec(spec);
    layout = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'order_pricing.layout.json'), 'utf8'));
  } else {
    spec = buildStarterSpec(name, approvalMode);
    layout = buildStarterLayout();
  }

  if (options.database && options.database !== 'none') {
    spec.project.database = {
      engine: options.database,
      path: options.database === 'sqlite' ? 'data/app.db' : undefined,
      migrations_dir: 'migrations'
    };
  }
  if (options.frontend && options.frontend !== 'none') {
    spec.project.frontend = {
      engine: options.frontend,
      public_dir: 'web',
      title: name
    };
    if (!Array.isArray(spec.pages) || spec.pages.length === 0) {
      spec.pages = [
        { id: 'home', route: '/', title: 'Home', method: 'GET', kind: 'page', handler_fn: spec.modules[0]?.functions?.[0] ? `${spec.modules[0].id}.${spec.modules[0].functions[0].id}` : undefined }
      ];
      layout.nodes['page:home'] = { x: 40, y: 120 };
    }
  }
  spec = canonicalizeSpec(spec);

  const validation = validateSpec(spec);
  if (!validation.ok) {
    throw new Error(`Generated starter spec failed validation: ${validation.errors.map((e) => e.message).join('; ')}`);
  }

  writeFileSync(specPath, stringifyCanonical(spec), 'utf8');
  const savedLayout = saveLayout(layoutPath, layout);
  const gitignore = ensureGitignore(targetDir);

  let gitInitialized = false;
  const shouldInitGit = options.git !== false && options.backend !== 'history';
  if (shouldInitGit && !detectGitRepo(specPath)) {
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: targetDir, stdio: 'ignore' });
      gitInitialized = true;
    } catch {
      try {
        execFileSync('git', ['init'], { cwd: targetDir, stdio: 'ignore' });
        gitInitialized = true;
      } catch {
        gitInitialized = false;
      }
    }
  }

  let codegen = null;
  if (options.codegen !== false) {
    codegen = generateCode(spec, targetDir);
  }

  const snapshot = options.snapshot === false
    ? null
    : recordSnapshot(
        specPath,
        spec,
        {
          author: options.author ?? 'human',
          summary: `initialize ${name} spec`,
          validation_status: 'valid'
        },
        { backend: options.backend ?? 'auto' }
      );

  return {
    name,
    dir: targetDir,
    spec_path: specPath,
    layout_path: layoutPath,
    gitignore_path: gitignore.path,
    approval_mode: approvalMode,
    example: Boolean(options.example),
    git_initialized: gitInitialized,
    layout: savedLayout,
    validation,
    codegen,
    snapshot
  };
}
