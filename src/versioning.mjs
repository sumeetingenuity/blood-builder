import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalizeSpec, stringifyCanonical, stringifySorted, specDigest } from './canonical.mjs';
import { semanticDiff } from './diff.mjs';
import { generateCode } from './codegen.mjs';

const HISTORY_DIR = '.ast-history';
const INDEX_FILE = 'index.json';
const SNAPSHOTS_DIR = 'snapshots';

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trimEnd();
}

export function detectGitRepo(specPath) {
  const cwd = dirname(resolve(specPath));
  try {
    const top = runGit(cwd, ['rev-parse', '--show-toplevel']).trim();
    return top || null;
  } catch {
    return null;
  }
}

export function resolveBackend(specPath, preferred = 'auto') {
  if (preferred === 'history') return { backend: 'history', repoRoot: null };
  const repoRoot = detectGitRepo(specPath);
  if (preferred === 'git') {
    if (!repoRoot) {
      throw new Error(`Requested git backend, but ${specPath} is not inside a Git repository.`);
    }
    return { backend: 'git', repoRoot };
  }
  return repoRoot ? { backend: 'git', repoRoot } : { backend: 'history', repoRoot: null };
}

function historyPaths(specPath) {
  const dir = join(dirname(resolve(specPath)), HISTORY_DIR);
  return {
    dir,
    index: join(dir, INDEX_FILE),
    snapshots: join(dir, SNAPSHOTS_DIR)
  };
}

function loadHistoryIndex(specPath) {
  const p = historyPaths(specPath);
  if (!existsSync(p.index)) {
    return { backend: 'history', entries: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(p.index, 'utf8'));
    return { backend: 'history', entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
  } catch {
    return { backend: 'history', entries: [] };
  }
}

function saveHistoryIndex(specPath, idx) {
  const p = historyPaths(specPath);
  mkdirSync(p.snapshots, { recursive: true });
  writeFileSync(p.index, stringifySorted(idx), 'utf8');
}

function parseTrailers(body) {
  const meta = {};
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^Blood-Planner-(Author|Validation|Patch|Rev):\s*(.+)$/);
    if (m) meta[m[1].toLowerCase()] = m[2].trim();
  }
  return meta;
}

export function getBranchInfo(specPath, options = {}) {
  const { backend, repoRoot } = resolveBackend(specPath, options.backend);
  if (backend !== 'git') {
    return { backend: 'history', current: 'local-history', branches: ['local-history'] };
  }
  let current = 'HEAD';
  try {
    current = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  } catch {
    current = 'unborn';
  }
  let branches = [];
  try {
    const out = runGit(repoRoot, ['branch', '--format=%(refname:short)']);
    branches = out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  } catch {
    branches = [];
  }
  return { backend: 'git', current, branches };
}

export function switchBranch(specPath, branchName, options = {}) {
  const { backend, repoRoot } = resolveBackend(specPath, options.backend);
  if (backend !== 'git') {
    throw new Error('Branch switching requires a Git repository.');
  }
  if (!branchName || !/^[a-zA-Z0-9._/-]+$/.test(branchName)) {
    throw new Error(`Invalid branch name "${branchName}".`);
  }
  if (options.create) {
    runGit(repoRoot, ['checkout', '-b', branchName]);
  } else {
    runGit(repoRoot, ['checkout', branchName]);
  }
  return getBranchInfo(specPath, options);
}

/**
 * Record an immutable snapshot of spec.json (and optional extra files) via Git commit
 * or .ast-history/ fallback.
 */
export function recordSnapshot(specPath, spec, metadata = {}, options = {}) {
  const absSpec = resolve(specPath);
  const canonical = canonicalizeSpec(spec);
  const digest = specDigest(canonical);
  const author = metadata.author ?? 'human';
  const summary = metadata.summary ?? 'update spec.json';
  const validationStatus = metadata.validation_status ?? 'valid';
  const timestamp = metadata.timestamp ?? new Date().toISOString();
  const extraFiles = (options.extraFiles ?? []).map((f) => resolve(f));

  const { backend, repoRoot } = resolveBackend(absSpec, options.backend);

  if (backend === 'git') {
    const relSpec = relative(repoRoot, absSpec);
    const relFiles = [relSpec, ...extraFiles.filter((f) => existsSync(f)).map((f) => relative(repoRoot, f))];
    const uniqueRelFiles = [...new Set(relFiles)];

    runGit(repoRoot, ['add', '--', ...uniqueRelFiles]);

    // Check whether the scoped files actually differ from HEAD (or repo has no commits yet)
    let hasChanges = true;
    try {
      const staged = runGit(repoRoot, ['diff', '--cached', '--name-only', '--', ...uniqueRelFiles]);
      hasChanges = staged.trim().length > 0;
    } catch {
      hasChanges = true;
    }

    const msg = [
      `ast-planner: ${summary}`,
      '',
      `Blood-Planner-Author: ${author}`,
      `Blood-Planner-Validation: ${validationStatus}`,
      `Blood-Planner-Patch: ${summary}`,
      `Blood-Planner-Rev: ${digest.slice(0, 12)}`
    ].join('\n');

    const gitEmail = author.startsWith('agent:')
      ? `${author.slice(6).replace(/[^a-zA-Z0-9._-]/g, '-')}@agent.blood-planner.local`
      : 'human@blood-planner.local';

    if (hasChanges) {
      runGit(repoRoot, [
        '-c', `user.name=${author}`,
        '-c', `user.email=${gitEmail}`,
        'commit', '--only', '-m', msg, '--', ...uniqueRelFiles
      ]);
    }

    let rev = digest.slice(0, 12);
    let branch = 'HEAD';
    try {
      rev = runGit(repoRoot, ['rev-parse', '--short', 'HEAD']).trim();
      branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    } catch {
      // keep fallback digest
    }

    return {
      backend: 'git',
      rev,
      digest: digest.slice(0, 12),
      branch,
      author,
      summary,
      validation_status: validationStatus,
      timestamp,
      committed: hasChanges
    };
  }

  // Fallback: immutable .ast-history/ snapshot store
  const p = historyPaths(absSpec);
  mkdirSync(p.snapshots, { recursive: true });
  const idx = loadHistoryIndex(absSpec);
  const seq = idx.entries.length + 1;
  const rev = `rev-${String(seq).padStart(4, '0')}-${digest.slice(0, 8)}`;
  const snapFile = join(p.snapshots, `${rev}.json`);
  writeFileSync(snapFile, stringifyCanonical(canonical), 'utf8');

  const entry = {
    rev,
    digest: digest.slice(0, 12),
    author,
    summary,
    validation_status: validationStatus,
    timestamp,
    snapshot_file: `${HISTORY_DIR}/${SNAPSHOTS_DIR}/${rev}.json`
  };
  idx.entries.push(entry);
  saveHistoryIndex(absSpec, idx);

  return { backend: 'history', ...entry, committed: true };
}

export function listHistory(specPath, options = {}) {
  const absSpec = resolve(specPath);
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 50;
  const { backend, repoRoot } = resolveBackend(absSpec, options.backend);

  if (backend === 'git') {
    const relSpec = relative(repoRoot, absSpec);
    let raw = '';
    try {
      raw = runGit(repoRoot, [
        'log',
        `-n`, String(limit),
        '--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s%x1f%b%x1e',
        '--',
        relSpec
      ]);
    } catch {
      return { backend: 'git', branch: getBranchInfo(absSpec, options).current, entries: [] };
    }
    const entries = raw
      .split('\x1e')
      .map((rec) => rec.trim())
      .filter(Boolean)
      .map((rec) => {
        const [fullHash, shortHash, timestamp, gitAuthor, subject, body = ''] = rec.split('\x1f');
        const trailers = parseTrailers(body);
        return {
          rev: shortHash,
          full_rev: fullHash,
          timestamp,
          author: trailers.author ?? gitAuthor,
          summary: trailers.patch ?? subject.replace(/^ast-planner:\s*/, ''),
          validation_status: trailers.validation ?? 'unknown',
          digest: trailers.rev ?? shortHash
        };
      });
    return {
      backend: 'git',
      branch: getBranchInfo(absSpec, options).current,
      entries
    };
  }

  const idx = loadHistoryIndex(absSpec);
  const entries = [...idx.entries].reverse().slice(0, limit);
  return { backend: 'history', branch: 'local-history', entries };
}

/**
 * Load a Spec AST from a revision identifier, branch name, HEAD, WORKING, or snapshot ID.
 */
export function loadSpecAtRevision(specPath, rev, options = {}) {
  const absSpec = resolve(specPath);
  if (!rev || rev === 'WORKING') {
    return JSON.parse(readFileSync(absSpec, 'utf8'));
  }

  const { backend, repoRoot } = resolveBackend(absSpec, options.backend);
  if (backend === 'git') {
    const relSpec = relative(repoRoot, absSpec).replace(/\\/g, '/');
    const content = runGit(repoRoot, ['show', `${rev}:${relSpec}`]);
    return JSON.parse(content);
  }

  const idx = loadHistoryIndex(absSpec);
  const target =
    rev === 'HEAD'
      ? idx.entries[idx.entries.length - 1]
      : idx.entries.find((e) => e.rev === rev || e.rev.startsWith(rev) || e.digest === rev);

  if (!target) {
    throw new Error(`Snapshot revision "${rev}" not found in ${HISTORY_DIR}/.`);
  }
  const snapAbs = join(dirname(absSpec), target.snapshot_file);
  return JSON.parse(readFileSync(snapAbs, 'utf8'));
}

export function diffRevisions(specPath, revA, revB = 'WORKING', options = {}) {
  const specA = loadSpecAtRevision(specPath, revA, options);
  const specB = loadSpecAtRevision(specPath, revB, options);
  return {
    from: revA,
    to: revB,
    diff: semanticDiff(specA, specB)
  };
}

/**
 * Roll back spec.json to <rev>, safely regenerate code preserving bodies,
 * and record a new rollback snapshot so history remains auditable & non-destructive.
 */
export function rollbackToRevision(specPath, rev, options = {}) {
  const absSpec = resolve(specPath);
  const currentSpec = existsSync(absSpec) ? JSON.parse(readFileSync(absSpec, 'utf8')) : null;
  const targetSpec = canonicalizeSpec(loadSpecAtRevision(absSpec, rev, options));
  const diff = currentSpec ? semanticDiff(currentSpec, targetSpec) : null;

  writeFileSync(absSpec, stringifyCanonical(targetSpec), 'utf8');

  let codegen = null;
  if (options.outDir) {
    codegen = generateCode(targetSpec, options.outDir, {
      emitPackage: options.emitPackage
    });
  }

  const extraFiles = codegen ? codegen.files.map((f) => f.path) : [];
  const snapshot = recordSnapshot(
    absSpec,
    targetSpec,
    {
      author: options.author ?? 'human',
      summary: `rollback to ${rev}`,
      validation_status: 'rolled_back'
    },
    {
      backend: options.backend,
      extraFiles: options.commitGenerated ? extraFiles : []
    }
  );

  return {
    rolled_back_to: rev,
    snapshot,
    diff,
    codegen
  };
}
