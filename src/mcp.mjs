import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { validateSpec } from './validator.mjs';
import { generateCode } from './codegen.mjs';
import { buildSlice } from './slicer.mjs';
import { submitPatch, approveProposal, rejectProposal, loadPendingProposals } from './patcher.mjs';
import { listHistory, diffRevisions, rollbackToRevision } from './versioning.mjs';
import { verifySpec, submitHoleBody } from './verifier.mjs';
import { acquireLease, releaseLease, listLeases, appendAudit } from './coordination.mjs';
import { buildProject, generateDeployConfigs, probeToolchain, listArtifacts } from './builder.mjs';
import { portProject } from './porter.mjs';
import { importProject } from './importer.mjs';
import { specDigest } from './canonical.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GUIDE_PATH = join(__dirname, '..', 'AGENT_GUIDE.md');

export const MCP_TOOLS = [
  {
    name: 'list_projects',
    description: 'List all Blood projects registered in this planner workspace.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_guide',
    description: 'Return AGENT_GUIDE.md with verified Blood syntax rules and project policy.',
    inputSchema: {
      type: 'object',
      properties: { project_id: { type: 'string', description: 'Optional project ID (defaults to active project).' } }
    }
  },
  {
    name: 'get_spec',
    description: 'Read the canonical Spec AST (spec.json), its base_rev digest, validation status, and pending proposals.',
    inputSchema: {
      type: 'object',
      properties: { project_id: { type: 'string' } }
    }
  },
  {
    name: 'validate_spec',
    description: 'Run static architectural verification (DAG cycles, effect leaks, purity, deps, DB, state machines).',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        strict_sm: { type: 'boolean' }
      }
    }
  },
  {
    name: 'patch_spec',
    description: 'Propose a structured Spec AST patch (supports optimistic concurrency via base_rev).',
    inputSchema: {
      type: 'object',
      required: ['summary', 'ops'],
      properties: {
        project_id: { type: 'string' },
        author: { type: 'string', description: 'e.g. agent:architect' },
        summary: { type: 'string' },
        base_rev: { type: 'string', description: 'Optional spec digest from get_spec to prevent conflicts.' },
        ops: { type: 'array', items: { type: 'object' } }
      }
    }
  },
  {
    name: 'approve_patch',
    description: 'Approve a queued pending proposal (manual approval mode).',
    inputSchema: {
      type: 'object',
      required: ['proposal_id'],
      properties: {
        project_id: { type: 'string' },
        proposal_id: { type: 'string' }
      }
    }
  },
  {
    name: 'reject_patch',
    description: 'Reject a queued pending proposal.',
    inputSchema: {
      type: 'object',
      required: ['proposal_id'],
      properties: {
        project_id: { type: 'string' },
        proposal_id: { type: 'string' },
        reason: { type: 'string' }
      }
    }
  },
  {
    name: 'get_slice',
    description: 'Get minimal token-efficient context contract for one function hole (no dependency bodies).',
    inputSchema: {
      type: 'object',
      required: ['fn_id'],
      properties: {
        project_id: { type: 'string' },
        fn_id: { type: 'string', description: 'Qualified module.fn_id' }
      }
    }
  },
  {
    name: 'acquire_lease',
    description: 'Acquire a short-TTL exclusive lock on a function hole before editing it.',
    inputSchema: {
      type: 'object',
      required: ['fn_id', 'owner'],
      properties: {
        project_id: { type: 'string' },
        fn_id: { type: 'string' },
        owner: { type: 'string' },
        ttl_seconds: { type: 'integer' }
      }
    }
  },
  {
    name: 'release_lease',
    description: 'Release an active hole lease.',
    inputSchema: {
      type: 'object',
      required: ['fn_id', 'owner'],
      properties: {
        project_id: { type: 'string' },
        fn_id: { type: 'string' },
        owner: { type: 'string' }
      }
    }
  },
  {
    name: 'submit_hole',
    description: 'Write Blood implementation code strictly inside a function hole marker region and verify.',
    inputSchema: {
      type: 'object',
      required: ['fn_id', 'body'],
      properties: {
        project_id: { type: 'string' },
        fn_id: { type: 'string' },
        body: { type: 'string' },
        owner: { type: 'string' },
        verify: { type: 'boolean' }
      }
    }
  },
  {
    name: 'verify_project',
    description: 'Run validate -> codegen -> blood check -> blood test (--engine vm if clang absent).',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        target: { type: 'string' },
        wasm: { type: 'boolean' }
      }
    }
  },
  {
    name: 'build_project',
    description: 'Queue a serialized blood build producing a checksummed artifact under .ast-artifacts/.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        target: { type: 'string' },
        emit: { type: 'string' },
        opt: { type: 'string' },
        dev: { type: 'boolean' },
        author: { type: 'string' }
      }
    }
  },
  {
    name: 'export_deploy',
    description: 'Generate systemd unit, nginx reverse-proxy route, and SQLite backup script (low-resource VPS ready).',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        port: { type: 'integer' },
        domain: { type: 'string' },
        dry_run: { type: 'boolean' }
      }
    }
  },
  {
    name: 'add_zone',
    description: 'Add or update a macro architecture zone/layer (client, gateway, pure, service, data, jobs, external, infra) on the interactive canvas.',
    inputSchema: {
      type: 'object',
      required: ['id', 'name', 'kind'],
      properties: {
        project_id: { type: 'string' },
        id: { type: 'string' },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['client', 'gateway', 'pure', 'service', 'data', 'jobs', 'external', 'infra'] },
        doc: { type: 'string' },
        module_ids: { type: 'array', items: { type: 'string' } },
        depends_on: { type: 'array', items: { type: 'string' } }
      }
    }
  },
  {
    name: 'assign_to_zone',
    description: 'Assign a module, table, page, or job to a macro architecture zone.',
    inputSchema: {
      type: 'object',
      required: ['zone_id', 'member_id'],
      properties: {
        project_id: { type: 'string' },
        zone_id: { type: 'string' },
        member_id: { type: 'string' },
        member_type: { type: 'string', enum: ['module', 'table', 'page', 'job'] }
      }
    }
  },
  {
    name: 'import_project',
    description: 'Read-only scan of an existing Go, Rust, Blood, or Kotlin/Android project into canonical spec.json + auto-laid-out spec.layout.json for visualization, effect auditing, and slicing.',
    inputSchema: {
      type: 'object',
      required: ['src_dir'],
      properties: {
        src_dir: { type: 'string', description: 'Path to existing Go, Rust, Blood, or Kotlin/Android project directory.' },
        out_dir: { type: 'string', description: 'Output directory for spec.json and spec.layout.json.' },
        scope: { type: 'string', description: 'Subdirectory to scan (defaults to internal if present).' },
        max_fns_per_mod: { type: 'integer', description: 'Max functions per module (default 12).' }
      }
    }
  },
  {
    name: 'port_project',
    description: 'Deterministically port a project spec and scaffold the full target-language skeleton (blood, go, or rust) plus a bottom-up agent translation queue (port_queue.json & PORT_PLAN.md).',
    inputSchema: {
      type: 'object',
      required: ['to_language', 'out_dir'],
      properties: {
        project_id: { type: 'string' },
        to_language: { type: 'string', enum: ['blood', 'go', 'rust', 'kotlin'] },
        out_dir: { type: 'string', description: 'Output directory for the ported project.' },
        src_dir: { type: 'string', description: 'Optional source directory to extract existing marker bodies from.' }
      }
    }
  },
  {
    name: 'get_history',
    description: 'List Git commits or .ast-history snapshots for the project spec.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        limit: { type: 'integer' }
      }
    }
  },
  {
    name: 'semantic_diff',
    description: 'Compute a semantic graph diff between two revisions or WORKING.',
    inputSchema: {
      type: 'object',
      required: ['from'],
      properties: {
        project_id: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' }
      }
    }
  },
  {
    name: 'rollback_spec',
    description: 'Roll back spec.json to a prior revision while safely preserving editable function bodies.',
    inputSchema: {
      type: 'object',
      required: ['rev'],
      properties: {
        project_id: { type: 'string' },
        rev: { type: 'string' },
        author: { type: 'string' }
      }
    }
  }
];

function resolveProject(workspace, projectId) {
  const proj = workspace.get(projectId);
  if (!proj) {
    throw new Error(projectId ? `Project "${projectId}" not found.` : 'No project registered.');
  }
  return proj;
}

/**
 * Shared tool dispatcher used by BOTH stdio MCP server and HTTP/browser WebMCP endpoints.
 */
export async function invokeMcpTool(workspace, toolName, args = {}, hooks = {}) {
  const onMutate = hooks.onMutate ?? (() => {});
  const bloodBin = hooks.bloodBin;

  switch (toolName) {
    case 'list_projects':
      return { projects: workspace.list(), toolchain: probeToolchain(bloodBin) };

    case 'get_guide': {
      const proj = workspace.get(args.project_id);
      const spec = proj && existsSync(proj.spec_path) ? JSON.parse(readFileSync(proj.spec_path, 'utf8')) : null;
      return {
        guide_markdown: existsSync(GUIDE_PATH) ? readFileSync(GUIDE_PATH, 'utf8') : '',
        project: spec ? { name: spec.project.name, approval_mode: spec.project.approval_mode, database: spec.project.database, policy: spec.project.policy } : null
      };
    }

    case 'get_spec': {
      const proj = resolveProject(workspace, args.project_id);
      const spec = JSON.parse(readFileSync(proj.spec_path, 'utf8'));
      return {
        project_id: proj.id,
        base_rev: specDigest(spec).slice(0, 12),
        spec,
        validation: validateSpec(spec),
        pending: loadPendingProposals(proj.spec_path),
        leases: listLeases(proj.spec_path),
        artifacts: listArtifacts(proj.spec_path)
      };
    }

    case 'validate_spec': {
      const proj = resolveProject(workspace, args.project_id);
      const spec = JSON.parse(readFileSync(proj.spec_path, 'utf8'));
      return validateSpec(spec, { strictStateMachines: Boolean(args.strict_sm) });
    }

    case 'patch_spec': {
      const proj = resolveProject(workspace, args.project_id);
      const res = submitPatch(
        proj.spec_path,
        { summary: args.summary, ops: args.ops ?? [] },
        { author: args.author ?? 'agent:mcp', outDir: proj.out_dir, backend: proj.backend, baseRev: args.base_rev }
      );
      appendAudit(proj.spec_path, { action: 'mcp_patch', author: args.author ?? 'agent:mcp', status: res.status, summary: args.summary });
      if (res.status === 'approved' || res.status === 'awaiting_approval') {
        onMutate(proj.id, { reason: 'patch', status: res.status });
      }
      return res;
    }

    case 'approve_patch': {
      const proj = resolveProject(workspace, args.project_id);
      const res = approveProposal(proj.spec_path, args.proposal_id, { outDir: proj.out_dir, backend: proj.backend });
      appendAudit(proj.spec_path, { action: 'mcp_approve', proposal_id: args.proposal_id, status: res.status });
      onMutate(proj.id, { reason: 'approve', status: res.status });
      return res;
    }

    case 'reject_patch': {
      const proj = resolveProject(workspace, args.project_id);
      const res = rejectProposal(proj.spec_path, args.proposal_id, args.reason ?? '');
      onMutate(proj.id, { reason: 'reject' });
      return res;
    }

    case 'get_slice': {
      const proj = resolveProject(workspace, args.project_id);
      const spec = JSON.parse(readFileSync(proj.spec_path, 'utf8'));
      return buildSlice(spec, args.fn_id, { outDir: proj.out_dir });
    }

    case 'acquire_lease': {
      const proj = resolveProject(workspace, args.project_id);
      return acquireLease(proj.spec_path, args.fn_id, args.owner, args.ttl_seconds);
    }

    case 'release_lease': {
      const proj = resolveProject(workspace, args.project_id);
      return releaseLease(proj.spec_path, args.fn_id, args.owner);
    }

    case 'submit_hole': {
      const proj = resolveProject(workspace, args.project_id);
      if (args.owner) {
        const leases = listLeases(proj.spec_path);
        const held = leases[args.fn_id];
        if (held && held.owner !== args.owner) {
          return { ok: false, conflict: true, reason: `Hole "${args.fn_id}" leased by "${held.owner}" until ${held.expires_at}.` };
        }
      }
      const res = submitHoleBody(proj.spec_path, proj.out_dir, args.fn_id, args.body, {
        verify: args.verify !== false,
        bloodBin
      });
      appendAudit(proj.spec_path, { action: 'mcp_hole', author: args.owner ?? 'agent:mcp', target: args.fn_id, verify: res.verify?.stage });
      onMutate(proj.id, { reason: 'hole', fn_id: args.fn_id });
      return res;
    }

    case 'verify_project': {
      const proj = resolveProject(workspace, args.project_id);
      const res = verifySpec(proj.spec_path, proj.out_dir, { targetFn: args.target, wasm: Boolean(args.wasm), bloodBin });
      onMutate(proj.id, { reason: 'verify', ok: res.ok });
      return res;
    }

    case 'build_project': {
      const proj = resolveProject(workspace, args.project_id);
      const res = await buildProject(proj.spec_path, proj.out_dir, {
        target: args.target,
        emit: args.emit,
        opt: args.opt,
        dev: Boolean(args.dev),
        author: args.author ?? 'agent:mcp',
        bloodBin
      });
      onMutate(proj.id, { reason: 'build', ok: res.ok });
      return res;
    }

    case 'export_deploy': {
      const proj = resolveProject(workspace, args.project_id);
      return generateDeployConfigs(proj.spec_path, proj.out_dir, {
        port: args.port,
        domain: args.domain,
        dryRun: Boolean(args.dry_run)
      });
    }

    case 'add_zone': {
      const proj = resolveProject(workspace, args.project_id);
      const res = submitPatch(
        proj.spec_path,
        {
          summary: `Add zone ${args.name}`,
          ops: [{ op: 'add_zone', zone: { id: args.id, name: args.name, kind: args.kind, doc: args.doc, module_ids: args.module_ids ?? [], depends_on: args.depends_on ?? [] } }]
        },
        { author: 'agent:mcp', outDir: proj.out_dir, backend: proj.backend }
      );
      onMutate(proj.id, { reason: 'add_zone', zone_id: args.id });
      return res;
    }

    case 'assign_to_zone': {
      const proj = resolveProject(workspace, args.project_id);
      const res = submitPatch(
        proj.spec_path,
        {
          summary: `Assign ${args.member_id} to zone ${args.zone_id}`,
          ops: [{ op: 'assign_to_zone', zone_id: args.zone_id, member_id: args.member_id, member_type: args.member_type ?? 'module' }]
        },
        { author: 'agent:mcp', outDir: proj.out_dir, backend: proj.backend }
      );
      onMutate(proj.id, { reason: 'assign_to_zone', zone_id: args.zone_id });
      return res;
    }

    case 'import_project': {
      return importProject(args.src_dir, {
        outDir: args.out_dir,
        scope: args.scope,
        maxFnsPerMod: args.max_fns_per_mod
      });
    }

    case 'port_project': {
      const proj = resolveProject(workspace, args.project_id);
      const res = portProject(proj.spec_path, {
        toLanguage: args.to_language,
        outDir: args.out_dir,
        srcDir: args.src_dir ?? proj.out_dir
      });
      appendAudit(proj.spec_path, { action: 'mcp_port', author: 'agent:mcp', to_language: args.to_language, out_dir: args.out_dir });
      return res;
    }

    case 'get_history': {
      const proj = resolveProject(workspace, args.project_id);
      return listHistory(proj.spec_path, { backend: proj.backend, limit: args.limit });
    }

    case 'semantic_diff': {
      const proj = resolveProject(workspace, args.project_id);
      return diffRevisions(proj.spec_path, args.from, args.to ?? 'WORKING', { backend: proj.backend });
    }

    case 'rollback_spec': {
      const proj = resolveProject(workspace, args.project_id);
      const res = rollbackToRevision(proj.spec_path, args.rev, {
        outDir: proj.out_dir,
        author: args.author ?? 'agent:mcp',
        backend: proj.backend
      });
      appendAudit(proj.spec_path, { action: 'mcp_rollback', author: args.author ?? 'agent:mcp', rev: args.rev });
      onMutate(proj.id, { reason: 'rollback', rev: args.rev });
      return res;
    }

    default:
      throw new Error(`Unknown MCP tool: "${toolName}".`);
  }
}

/**
 * Start a stdio JSON-RPC 2.0 MCP server compatible with Claude, Cursor, Antigravity, etc.
 */
export function startMcpStdioServer(workspace, options = {}) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const { id, method, params } = req;
    // Notifications (no id) require no response
    if (id === undefined && method === 'notifications/initialized') return;

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'blood-builder', version: '1.0.0' }
          }
        });
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
      } else if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        const result = await invokeMcpTool(workspace, toolName, toolArgs, { bloodBin: options.bloodBin });
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: result?.ok === false || result?.status === 'rejected' || result?.conflict === true
          }
        });
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err.message }
      });
    }
  });
}
