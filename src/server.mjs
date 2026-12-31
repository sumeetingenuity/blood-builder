import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalizeSpec, stringifyCanonical, specDigest, qualifiedFnId } from './canonical.mjs';
import { loadLayout, saveLayout, ensureLayoutDefaults, computeAutoLayout } from './layout.mjs';
import { validateSpec } from './validator.mjs';
import { generateCode } from './codegen.mjs';
import { buildSlice } from './slicer.mjs';
import { loadPendingProposals, submitPatch, approveProposal, rejectProposal } from './patcher.mjs';
import { listHistory, diffRevisions, rollbackToRevision, getBranchInfo, switchBranch } from './versioning.mjs';
import { verifySpec, submitHoleBody } from './verifier.mjs';
import { WorkspaceManager } from './workspace.mjs';
import {
  acquireLease,
  releaseLease,
  listLeases,
  appendAudit,
  readAuditLog,
  readSecrets,
  writeSecrets,
  verifyBearerToken
} from './coordination.mjs';
import { probeToolchain, buildProject, listArtifacts, generateDeployConfigs } from './builder.mjs';
import { initProject, defaultProjectsBaseDir, sanitizeProjectName } from './initializer.mjs';
import { searchCatalog } from './catalog.mjs';
import { MCP_TOOLS, invokeMcpTool } from './mcp.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, '..', 'web');
const GUIDE_PATH = join(__dirname, '..', 'AGENT_GUIDE.md');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8'
};

const VERIFIED_SYNTAX_RULES = {
  version: 'v0.0.26',
  no_imports: true,
  namespace_syntax: 'namespace a.b',
  comments: '// and /// only (/* */ refused)',
  semicolons: 'omit trailing semicolons',
  visibility: 'pub on exported items/fields, priv on hidden items/fields',
  signature_syntax: 'pub fn name(param: Type) -> ReturnType needs { Effect } fails { Error } requires cond ensures { r => cond }',
  provide_syntax: 'provide { std.sys.MemFs } { ... }',
  db_layers: {
    sqlite_test: 'provide { std.sys.Clock.Live, sql.sqlite.Memory } { ... }',
    sqlite_pkg: 'bsqlite / sql.sqlite (pure Blood WAL, zero daemon overhead)',
    postgres_pkg: 'pg / sql.pg (pre-alpha unaudited TLS/SCRAM)'
  },
  test_syntax: 'test "name" (seed: u64, mut random: std.Tape) { ... }',
  manifest_file: 'package.blood',
  cli: {
    check: 'blood check [PATH|SYM...]',
    test: 'blood test [TARGET...] [-k TEXT] [--engine vm|native]',
    build: 'blood build [ENTRY] -o OUT --release --opt s --target linux-x64',
    wasm: 'blood build --target wasm32-unknown -o out.wasm'
  }
};

function sendJson(res, status, data) {
  const body = `${JSON.stringify(data, null, 2)}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(body);
}

function readBodyJson(req) {
  return new Promise((resolveBody, rejectBody) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        rejectBody(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', rejectBody);
  });
}

/**
 * Create the local/VPS HTTP + SSE + WebMCP server supporting single or multi-project workspaces
 * and optional bearer token authentication (--token / BLOOD_PLANNER_TOKEN).
 */
export function createPlannerServer(config) {
  const workspace = config.workspace ?? new WorkspaceManager({
    registryPath: config.registryPath,
    loadFromRegistry: Boolean(config.loadFromRegistry),
    initialProject: config.specPath
      ? {
          specPath: config.specPath,
          layoutPath: config.layoutPath,
          outDir: config.outDir,
          backend: config.backend ?? 'auto'
        }
      : null
  });

  const authToken = config.token ?? process.env.BLOOD_PLANNER_TOKEN ?? null;
  const bloodBin = config.bloodBin;

  const sseClients = new Set();
  const broadcast = (projectId, event, payload) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify({ project_id: projectId, ...payload })}\n\n`;
    for (const client of sseClients) {
      try { client.write(msg); } catch { sseClients.delete(client); }
    }
  };

  const getProj = (projectId) => {
    const p = workspace.get(projectId);
    if (!p) throw new Error(projectId ? `Project "${projectId}" not found.` : 'No active project registered.');
    return p;
  };

  const readSpec = (proj) => JSON.parse(readFileSync(proj.spec_path, 'utf8'));

  const buildStatusPayload = (proj) => {
    const spec = readSpec(proj);
    const validation = validateSpec(spec);
    const pending = loadPendingProposals(proj.spec_path);
    const leases = listLeases(proj.spec_path);
    const nodes = [];
    for (const mod of spec.modules ?? []) {
      for (const fn of mod.functions ?? []) {
        const qid = qualifiedFnId(mod.id, fn.id);
        const fnDiags = validation.diagnostics.filter((d) => d.target_id === qid);
        nodes.push({
          id: qid,
          module_id: mod.id,
          name: fn.name,
          status: fn.status,
          is_pure: fn.is_pure,
          needs: fn.needs ?? [],
          impl_mode: fn.impl_mode,
          leased_by: leases[qid]?.owner ?? null,
          errors: fnDiags.filter((d) => d.severity === 'error').length,
          warnings: fnDiags.filter((d) => d.severity === 'warning').length
        });
      }
    }
    return {
      project_id: proj.id,
      project: spec.project.name,
      base_rev: specDigest(spec).slice(0, 12),
      approval_mode: spec.project.approval_mode,
      database_engine: spec.project.database?.engine ?? 'none',
      validation_ok: validation.ok,
      error_count: validation.summary.error_count,
      warning_count: validation.summary.warning_count,
      pending_count: pending.length,
      nodes
    };
  };

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let pathname = url.pathname;

    // Public lightweight auth probe so browser knows whether to ask for bearer token
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      return sendJson(res, 200, {
        auth_required: Boolean(authToken),
        authenticated: verifyBearerToken(req, url, authToken)
      });
    }

    // Protect all /api/* routes when --token is enabled
    if (pathname.startsWith('/api/') && !verifyBearerToken(req, url, authToken)) {
      return sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required.' });
    }

    try {
      // --- Global Workspace & WebMCP routes ---
      if (req.method === 'GET' && pathname === '/api/projects') {
        return sendJson(res, 200, {
          projects: workspace.list(),
          default_project: workspace.defaultProjectId,
          default_base_dir: defaultProjectsBaseDir()
        });
      }
      if (req.method === 'POST' && pathname === '/api/projects/create') {
        const body = await readBodyJson(req);
        const safeName = sanitizeProjectName(body.name);
        const baseDir = body.base_dir ? resolve(body.base_dir) : defaultProjectsBaseDir();
        const targetDir = body.custom_path ? resolve(body.custom_path) : join(baseDir, safeName);
        const initRes = initProject(targetDir, {
          name: safeName,
          language: body.language ?? 'blood',
          approvalMode: body.approval_mode ?? 'manual',
          template: body.template ?? 'blank',
          example: body.template === 'order_pricing',
          database: body.database ?? 'none',
          frontend: body.frontend ?? 'none',
          git: body.git !== false
        });
        const entry = workspace.registerPersistent(initRes.spec_path, {
          id: safeName,
          outDir: initRes.dir,
          setDefault: true
        });
        broadcast(entry.id, 'workspace_updated', { added: entry.id });
        return sendJson(res, 200, { ok: true, project: entry, init: initRes });
      }
      if (req.method === 'POST' && pathname === '/api/projects/register') {
        const body = await readBodyJson(req);
        if (!body.spec_path) return sendJson(res, 400, { error: 'spec_path is required.' });
        const entry = workspace.registerPersistent(body.spec_path, {
          id: body.id,
          outDir: body.out_dir,
          backend: body.backend ?? 'auto',
          setDefault: Boolean(body.set_default)
        });
        broadcast(entry.id, 'workspace_updated', { added: entry.id });
        return sendJson(res, 200, { ok: true, project: entry });
      }
      if (req.method === 'DELETE' && pathname.match(/^\/api\/projects\/([^/]+)$/)) {
        const pid = decodeURIComponent(pathname.split('/')[3]);
        const result = workspace.unregisterPersistent(pid);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (req.method === 'GET' && pathname === '/api/toolchain') {
        return sendJson(res, 200, probeToolchain(bloodBin));
      }

      // WebMCP endpoints (browser/HTTP agents)
      if (req.method === 'GET' && pathname === '/api/mcp/tools') {
        return sendJson(res, 200, {
          protocol: 'webmcp/1.0',
          server: 'blood-builder',
          auth_required: Boolean(authToken),
          tools: MCP_TOOLS
        });
      }
      if (req.method === 'POST' && pathname === '/api/mcp/call') {
        const body = await readBodyJson(req);
        if (!body.name) return sendJson(res, 400, { error: 'Tool "name" is required.' });
        const result = await invokeMcpTool(workspace, body.name, body.arguments ?? {}, {
          bloodBin,
          onMutate: (pid, payload) => broadcast(pid, 'spec_updated', payload)
        });
        const status = result?.conflict ? 409 : result?.status === 'rejected' ? 422 : 200;
        return sendJson(res, status, { tool: body.name, result });
      }

      // SSE event stream
      if (req.method === 'GET' && (pathname === '/api/events' || pathname.match(/^\/api\/projects\/[^/]+\/events$/))) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, projects: workspace.list().map((p) => p.id) })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // Rewrite /api/projects/:id/<rest> -> /api/<rest> with scoped projectId
      let projectId = url.searchParams.get('project') || null;
      const scopedMatch = pathname.match(/^\/api\/projects\/([^/]+)(\/.*)$/);
      if (scopedMatch) {
        projectId = decodeURIComponent(scopedMatch[1]);
        pathname = `/api${scopedMatch[2]}`;
      }

      // --- Project-scoped routes ---
      if (req.method === 'GET' && pathname === '/api/agent/guide') {
        const proj = workspace.get(projectId);
        const spec = proj ? readSpec(proj) : null;
        const markdown = existsSync(GUIDE_PATH) ? readFileSync(GUIDE_PATH, 'utf8') : '';
        return sendJson(res, 200, {
          guide_markdown: markdown,
          blood_syntax: VERIFIED_SYNTAX_RULES,
          project: spec
            ? {
                id: proj.id,
                name: spec.project.name,
                approval_mode: spec.project.approval_mode,
                allowed_global_effects: spec.project.allowed_global_effects,
                database: spec.project.database ?? { engine: 'none' },
                policy: spec.project.policy
              }
            : null,
          mcp_tools_url: '/api/mcp/tools',
          endpoints: {
            projects: 'GET /api/projects | POST /api/projects/register',
            guide: 'GET /api/agent/guide',
            spec: 'GET /api/spec (or /api/projects/:id/spec)',
            patch: 'POST /api/spec/patch (supports base_rev -> 409)',
            pending: 'GET /api/pending | POST /api/pending/:id/approve|reject',
            leases: 'GET /api/leases | POST/DELETE /api/lease/:fn_id',
            slice: 'GET /api/slice/:fn_id',
            hole: 'POST /api/hole/:fn_id',
            verify: 'POST /api/verify',
            build: 'POST /api/build | GET /api/artifacts',
            deploy: 'POST /api/deploy/export (systemd + nginx + backup)',
            secrets: 'GET /api/secrets (keys only) | PUT /api/secrets',
            history: 'GET /api/history | GET /api/diff | POST /api/rollback',
            audit: 'GET /api/audit',
            webmcp: 'GET /api/mcp/tools | POST /api/mcp/call',
            toolchain: 'GET /api/toolchain'
          }
        });
      }

      if (pathname.startsWith('/api/')) {
        const proj = getProj(projectId);

        if (req.method === 'GET' && pathname === '/api/spec') {
          const spec = readSpec(proj);
          const validation = validateSpec(spec);
          const layout = ensureLayoutDefaults(spec, loadLayout(proj.layout_path));
          const pending = loadPendingProposals(proj.spec_path);
          const leases = listLeases(proj.spec_path);
          let branch;
          try { branch = getBranchInfo(proj.spec_path, { backend: proj.backend }); }
          catch { branch = { backend: 'history', current: 'local-history', branches: ['local-history'] }; }
          return sendJson(res, 200, {
            project_id: proj.id,
            base_rev: specDigest(spec).slice(0, 12),
            spec,
            validation,
            layout,
            pending,
            leases,
            branch,
            out_dir: proj.out_dir,
            toolchain: probeToolchain(bloodBin)
          });
        }

        if (req.method === 'GET' && pathname === '/api/status') {
          return sendJson(res, 200, buildStatusPayload(proj));
        }

        if (req.method === 'GET' && pathname === '/api/layout') {
          const spec = readSpec(proj);
          return sendJson(res, 200, ensureLayoutDefaults(spec, loadLayout(proj.layout_path)));
        }
        if (req.method === 'PUT' && pathname === '/api/layout') {
          const body = await readBodyJson(req);
          const saved = saveLayout(proj.layout_path, body);
          return sendJson(res, 200, { ok: true, layout: saved });
        }
        if (req.method === 'POST' && pathname === '/api/layout/auto') {
          const spec = readSpec(proj);
          const saved = saveLayout(proj.layout_path, computeAutoLayout(spec));
          return sendJson(res, 200, { ok: true, layout: saved });
        }

        if (req.method === 'POST' && pathname === '/api/spec/patch') {
          const body = await readBodyJson(req);
          const author = body.author ?? 'human';
          const patch = body.patch ?? body;
          const result = submitPatch(proj.spec_path, patch, {
            author,
            outDir: proj.out_dir,
            backend: proj.backend,
            forceMode: body.mode,
            baseRev: body.base_rev ?? patch.base_rev
          });
          appendAudit(proj.spec_path, { action: 'patch', author, status: result.status, summary: result.summary ?? '' });
          if (result.status !== 'conflict' && result.status !== 'rejected') {
            broadcast(proj.id, 'spec_updated', { reason: 'patch', status: result.status, author });
          }
          const code = result.status === 'conflict' ? 409 : result.status === 'rejected' ? 422 : 200;
          return sendJson(res, code, result);
        }

        if (req.method === 'POST' && pathname === '/api/approval-mode') {
          const body = await readBodyJson(req);
          if (body.mode !== 'manual' && body.mode !== 'auto') {
            return sendJson(res, 400, { error: 'mode must be "manual" or "auto"' });
          }
          const spec = readSpec(proj);
          spec.project.approval_mode = body.mode;
          writeFileSync(proj.spec_path, stringifyCanonical(canonicalizeSpec(spec)), 'utf8');
          appendAudit(proj.spec_path, { action: 'approval_mode', mode: body.mode });
          broadcast(proj.id, 'spec_updated', { reason: 'approval_mode', mode: body.mode });
          return sendJson(res, 200, { ok: true, approval_mode: body.mode });
        }

        if (req.method === 'GET' && pathname === '/api/pending') {
          return sendJson(res, 200, { proposals: loadPendingProposals(proj.spec_path) });
        }
        const approveMatch = pathname.match(/^\/api\/pending\/([^/]+)\/approve$/);
        if (req.method === 'POST' && approveMatch) {
          const body = await readBodyJson(req);
          const pid = decodeURIComponent(approveMatch[1]);
          const result = approveProposal(proj.spec_path, pid, { outDir: proj.out_dir, backend: proj.backend, force: Boolean(body.force) });
          appendAudit(proj.spec_path, { action: 'approve', proposal_id: pid, status: result.status });
          broadcast(proj.id, 'spec_updated', { reason: 'approve', status: result.status });
          return sendJson(res, result.status === 'blocked' ? 422 : 200, result);
        }
        const rejectMatch = pathname.match(/^\/api\/pending\/([^/]+)\/reject$/);
        if (req.method === 'POST' && rejectMatch) {
          const body = await readBodyJson(req);
          const pid = decodeURIComponent(rejectMatch[1]);
          const result = rejectProposal(proj.spec_path, pid, body.reason ?? '');
          appendAudit(proj.spec_path, { action: 'reject', proposal_id: pid });
          broadcast(proj.id, 'spec_updated', { reason: 'reject' });
          return sendJson(res, 200, result);
        }

        // Leases
        if (req.method === 'GET' && pathname === '/api/leases') {
          return sendJson(res, 200, { leases: listLeases(proj.spec_path) });
        }
        const leaseMatch = pathname.match(/^\/api\/lease\/(.+)$/);
        if (leaseMatch && req.method === 'POST') {
          const fnId = decodeURIComponent(leaseMatch[1]);
          const body = await readBodyJson(req);
          const resLease = acquireLease(proj.spec_path, fnId, body.owner ?? 'agent:worker', body.ttl_seconds);
          broadcast(proj.id, 'spec_updated', { reason: 'lease', fn_id: fnId });
          return sendJson(res, resLease.conflict ? 409 : 200, resLease);
        }
        if (leaseMatch && req.method === 'DELETE') {
          const fnId = decodeURIComponent(leaseMatch[1]);
          const body = await readBodyJson(req);
          const resLease = releaseLease(proj.spec_path, fnId, body.owner ?? url.searchParams.get('owner') ?? '', Boolean(body.force));
          broadcast(proj.id, 'spec_updated', { reason: 'lease_release', fn_id: fnId });
          return sendJson(res, resLease.conflict ? 409 : 200, resLease);
        }

        // Validate / Codegen / Verify / Build / Deploy
        if (req.method === 'POST' && pathname === '/api/validate') {
          return sendJson(res, 200, validateSpec(readSpec(proj)));
        }
        if (req.method === 'POST' && pathname === '/api/codegen') {
          const result = generateCode(readSpec(proj), proj.out_dir);
          appendAudit(proj.spec_path, { action: 'codegen', files: result.files.length });
          broadcast(proj.id, 'spec_updated', { reason: 'codegen' });
          return sendJson(res, 200, result);
        }
        if (req.method === 'POST' && pathname === '/api/verify') {
          const body = await readBodyJson(req);
          const result = verifySpec(proj.spec_path, proj.out_dir, { targetFn: body.target ?? null, wasm: Boolean(body.wasm), runTests: body.run_tests !== false, bloodBin });
          appendAudit(proj.spec_path, { action: 'verify', target: body.target ?? 'all', ok: result.ok, stage: result.stage });
          broadcast(proj.id, 'spec_updated', { reason: 'verify', ok: result.ok });
          return sendJson(res, 200, result);
        }
        if (req.method === 'POST' && pathname === '/api/build') {
          const body = await readBodyJson(req);
          const result = await buildProject(proj.spec_path, proj.out_dir, {
            target: body.target,
            emit: body.emit,
            opt: body.opt,
            dev: Boolean(body.dev),
            entry: body.entry,
            stateType: body.state_type,
            exportRt: Boolean(body.export_rt),
            author: body.author ?? 'human',
            bloodBin
          });
          broadcast(proj.id, 'spec_updated', { reason: 'build', ok: result.ok });
          return sendJson(res, result.ok ? 200 : 422, result);
        }
        if (req.method === 'GET' && pathname === '/api/artifacts') {
          return sendJson(res, 200, { artifacts: listArtifacts(proj.spec_path), toolchain: probeToolchain(bloodBin) });
        }
        if (req.method === 'POST' && pathname === '/api/deploy/export') {
          const body = await readBodyJson(req);
          const result = generateDeployConfigs(proj.spec_path, proj.out_dir, {
            port: body.port,
            domain: body.domain,
            routePrefix: body.route_prefix,
            healthPath: body.health_path,
            user: body.user,
            memoryMax: body.memory_max,
            binaryPath: body.binary_path,
            dryRun: Boolean(body.dry_run),
            author: body.author ?? 'human'
          });
          return sendJson(res, 200, result);
        }

        // Secrets (return key names only on GET so raw secrets never leak over browser UI)
        if (req.method === 'GET' && pathname === '/api/secrets') {
          return sendJson(res, 200, { keys: Object.keys(readSecrets(proj.spec_path)).sort() });
        }
        if (req.method === 'PUT' && pathname === '/api/secrets') {
          const body = await readBodyJson(req);
          const current = readSecrets(proj.spec_path);
          for (const [k, v] of Object.entries(body.values ?? {})) {
            if (v === null) delete current[k];
            else current[k] = String(v);
          }
          const path = writeSecrets(proj.spec_path, current);
          appendAudit(proj.spec_path, { action: 'secrets_update', keys: Object.keys(body.values ?? {}) });
          return sendJson(res, 200, { ok: true, path, keys: Object.keys(current).sort() });
        }

        // Audit, history, diff, rollback, branch
        if (req.method === 'GET' && pathname === '/api/audit') {
          const limit = Number(url.searchParams.get('limit') ?? 100);
          return sendJson(res, 200, { entries: readAuditLog(proj.spec_path, limit) });
        }

        // Package/library search (Blood CLI + curated offline catalogs for Go & Rust)
        if (req.method === 'GET' && pathname === '/api/pkg/search') {
          const query = (url.searchParams.get('q') ?? '').trim();
          const projSpec = readSpec(proj);
          const lang = projSpec.project?.language ?? 'blood';
          if (lang === 'go' || lang === 'rust' || lang === 'kotlin') {
            return sendJson(res, 200, { ok: true, language: lang, packages: searchCatalog(lang, query) });
          }
          const tc = probeToolchain(bloodBin);
          if (!tc.blood) {
            return sendJson(res, 200, { ok: false, packages: [], reason: 'blood compiler not found on PATH.' });
          }
          const args = query ? ['pkg', 'search', query] : ['pkg', 'search'];
          const out = spawnSync(tc.blood, args, { cwd: proj.out_dir, encoding: 'utf8', timeout: 15_000 });
          const packages = [];
          for (const line of String(out.stdout ?? '').split(/\r?\n/)) {
            const m = line.match(/^([a-zA-Z0-9_.-]+)(?:\s+\(([^)]+)\))?\s+\[([^\]]*)\]\s+(.*?)(?:\s+\(blood pkg add [^)]+\))?$/);
            if (!m) continue;
            const caps = m[3].split(',').map((c) => c.trim()).filter((c) => c && !c.includes('ffi')).map((c) => (c.startsWith('.') ? c : `.${c}`));
            packages.push({
              name: m[1],
              tag: m[2] ?? '',
              caps,
              description: m[4].trim(),
              has_ffi: m[3].includes('ffi'),
              workspace_only: (m[2] ?? '').includes('workspace-only')
            });
          }
          return sendJson(res, 200, { ok: true, packages: packages.slice(0, 40) });
        }
        if (req.method === 'POST' && pathname === '/api/pkg/add') {
          const body = await readBodyJson(req);
          if (!body.name) return sendJson(res, 400, { error: 'Package name is required.' });
          const dep = {
            name: body.name,
            source: body.source ?? '.Blood',
            caps: Array.isArray(body.caps) ? body.caps : [],
            test_only: Boolean(body.test_only),
            ...(body.path ? { path: body.path } : {}),
            ...(body.url ? { url: body.url } : {}),
            ...(body.rev ? { rev: body.rev } : {}),
            ...(body.tag ? { tag: body.tag } : {})
          };
          const patchRes = submitPatch(
            proj.spec_path,
            { summary: `Add package ${dep.name}`, ops: [{ op: 'add_dependency', dependency: dep }] },
            { author: 'human', outDir: proj.out_dir, backend: proj.backend, forceMode: body.auto_apply ? 'auto' : undefined }
          );
          appendAudit(proj.spec_path, { action: 'pkg_add', package: dep.name, status: patchRes.status });
          broadcast(proj.id, 'spec_updated', { reason: 'pkg_add', package: dep.name });
          return sendJson(res, patchRes.status === 'rejected' ? 422 : 200, patchRes);
        }
        if (req.method === 'POST' && pathname === '/api/pkg/remove') {
          const body = await readBodyJson(req);
          if (!body.name) return sendJson(res, 400, { error: 'Package name is required.' });
          const patchRes = submitPatch(
            proj.spec_path,
            { summary: `Remove package ${body.name}`, ops: [{ op: 'remove_dependency', name: body.name }] },
            { author: 'human', outDir: proj.out_dir, backend: proj.backend, forceMode: body.auto_apply ? 'auto' : undefined }
          );
          broadcast(proj.id, 'spec_updated', { reason: 'pkg_remove', package: body.name });
          return sendJson(res, 200, patchRes);
        }
        if (req.method === 'GET' && pathname === '/api/history') {
          const limit = Number(url.searchParams.get('limit') ?? 50);
          return sendJson(res, 200, listHistory(proj.spec_path, { backend: proj.backend, limit }));
        }
        if (req.method === 'GET' && pathname === '/api/diff') {
          const from = url.searchParams.get('from');
          const to = url.searchParams.get('to') ?? 'WORKING';
          if (!from) return sendJson(res, 400, { error: 'Query param "from" is required.' });
          return sendJson(res, 200, diffRevisions(proj.spec_path, from, to, { backend: proj.backend }));
        }
        if (req.method === 'POST' && pathname === '/api/rollback') {
          const body = await readBodyJson(req);
          if (!body.rev) return sendJson(res, 400, { error: 'Body field "rev" is required.' });
          const result = rollbackToRevision(proj.spec_path, body.rev, { outDir: proj.out_dir, author: body.author ?? 'human', backend: proj.backend });
          appendAudit(proj.spec_path, { action: 'rollback', author: body.author ?? 'human', rev: body.rev });
          broadcast(proj.id, 'spec_updated', { reason: 'rollback', rev: body.rev });
          return sendJson(res, 200, result);
        }
        if (req.method === 'GET' && pathname === '/api/branch') {
          return sendJson(res, 200, getBranchInfo(proj.spec_path, { backend: proj.backend }));
        }
        if (req.method === 'POST' && pathname === '/api/branch/switch') {
          const body = await readBodyJson(req);
          const info = switchBranch(proj.spec_path, body.branch, { backend: proj.backend, create: Boolean(body.create) });
          broadcast(proj.id, 'spec_updated', { reason: 'branch_switch', branch: info.current });
          return sendJson(res, 200, info);
        }

        // Slice & Hole
        const sliceMatch = pathname.match(/^\/api\/slice\/(.+)$/);
        if (req.method === 'GET' && sliceMatch) {
          const fnId = decodeURIComponent(sliceMatch[1]);
          return sendJson(res, 200, buildSlice(readSpec(proj), fnId, { outDir: proj.out_dir }));
        }
        const holeMatch = pathname.match(/^\/api\/hole\/(.+)$/);
        if (req.method === 'POST' && holeMatch) {
          const fnId = decodeURIComponent(holeMatch[1]);
          const body = await readBodyJson(req);
          if (body.owner) {
            const held = listLeases(proj.spec_path)[fnId];
            if (held && held.owner !== body.owner) {
              return sendJson(res, 409, { conflict: true, reason: `Hole "${fnId}" leased by "${held.owner}" until ${held.expires_at}.` });
            }
          }
          const result = submitHoleBody(proj.spec_path, proj.out_dir, fnId, body.body ?? '', {
            verify: body.verify !== false,
            bloodBin,
            wasm: Boolean(body.wasm)
          });
          appendAudit(proj.spec_path, { action: 'hole', author: body.owner ?? 'human', target: fnId, verify: result.verify?.stage });
          broadcast(proj.id, 'spec_updated', { reason: 'hole', fn_id: fnId });
          return sendJson(res, 200, result);
        }

        return sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
      }

      // Static files for web studio
      if (req.method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        if (rel.includes('..')) return sendJson(res, 403, { error: 'Forbidden' });
        const filePath = join(WEB_DIR, rel);
        if (existsSync(filePath)) {
          const ext = extname(filePath);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
          res.end(readFileSync(filePath));
          return;
        }
      }

      return sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  });

  return { server, workspace };
}

export function startServer(config) {
  const port = config.port ?? 4177;
  const host = config.host ?? '127.0.0.1';
  const { server, workspace } = createPlannerServer(config);
  return new Promise((resolveStart) => {
    server.listen(port, host, () => {
      const addr = server.address();
      const authMode = (config.token ?? process.env.BLOOD_PLANNER_TOKEN) ? 'BEARER TOKEN ENABLED' : 'local (no token)';
      process.stdout.write(`Blood Builder running at http://${host}:${addr.port}\n`);
      process.stdout.write(`  Auth:     ${authMode}\n`);
      process.stdout.write(`  Projects: ${workspace.list().map((p) => p.id).join(', ') || '(none)'}\n`);
      process.stdout.write(`  Agent:    http://${host}:${addr.port}/api/agent/guide\n`);
      process.stdout.write(`  WebMCP:   http://${host}:${addr.port}/api/mcp/tools\n`);
      resolveStart(server);
    });
  });
}
