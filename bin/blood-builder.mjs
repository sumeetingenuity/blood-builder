#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSpec } from '../src/validator.mjs';
import { generateCode } from '../src/codegen.mjs';
import { buildSlice, formatSliceMarkdown } from '../src/slicer.mjs';
import { formatSemanticDiff } from '../src/diff.mjs';
import { submitPatch, approveProposal, rejectProposal, loadPendingProposals } from '../src/patcher.mjs';
import { listHistory, diffRevisions, rollbackToRevision, getBranchInfo, switchBranch, recordSnapshot } from '../src/versioning.mjs';
import { verifySpec, submitHoleBody } from '../src/verifier.mjs';
import { initProject } from '../src/initializer.mjs';
import { WorkspaceManager, registerProject } from '../src/workspace.mjs';
import { buildProject, generateDeployConfigs, probeToolchain } from '../src/builder.mjs';
import { startMcpStdioServer } from '../src/mcp.mjs';
import { portProject } from '../src/porter.mjs';
import { importProject } from '../src/importer.mjs';
import { startServer } from '../src/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GUIDE_PATH = join(__dirname, '..', 'AGENT_GUIDE.md');

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(resolve(filePath), 'utf8'));
}

function printOut(data, asJson, humanText) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${humanText}\n`);
  }
}

function usage() {
  return `blood-builder — Visual AST Planner, Verifier, Codegen, Deploy Studio & MCP Server for Blood

Usage:
  blood-builder init     [dir] [--name <pkg>] [--lang blood|go|rust] [--mode manual|auto] [--example] [--no-git] [--no-codegen] [--force] [--json]
  blood-builder projects [add <spec.json> [--id ID] [--out <dir>]] [--json]
  blood-builder validate <spec.json> [--strict-sm] [--json]
  blood-builder codegen  <spec.json> --out <dir> [--dry-run] [--json]
  blood-builder slice    <spec.json> --target <mod.fn_id> [--out <dir>] [--format md|json]
  blood-builder patch    <spec.json> --diff <patch.json> [--author human|agent:<name>] [--out <dir>] [--backend auto|git|history] [--json]
  blood-builder pending  <spec.json> [--json]
  blood-builder approve  <spec.json> <proposal_id> [--out <dir>] [--backend auto|git|history] [--force] [--json]
  blood-builder reject   <spec.json> <proposal_id> [--reason TEXT] [--json]
  blood-builder snapshot <spec.json> [--author human|agent:<name>] [--summary TEXT] [--backend auto|git|history] [--json]
  blood-builder history  <spec.json> [--limit N] [--backend auto|git|history] [--json]
  blood-builder diff     <revA> <revB> [--spec <spec.json>] [--backend auto|git|history] [--json]
  blood-builder rollback <rev> [--spec <spec.json>] [--out <dir>] [--author human|agent:<name>] [--backend auto|git|history] [--json]
  blood-builder branch   <spec.json> [--switch <name>] [--create] [--json]
  blood-builder verify   <spec.json> --out <dir> [--target <mod.fn_id>] [--wasm] [--no-test] [--json]
  blood-builder hole     <spec.json> --out <dir> --target <mod.fn_id> --file <body.blood> [--no-verify] [--json]
  blood-builder build    <spec.json> --out <dir> [--target linux-x64|wasm32-unknown] [--emit exe|ir|dylib|cdylib] [--opt s|z|3] [--dev] [--json]
  blood-builder deploy   <spec.json> --out <dir> [--port 8080] [--domain app.local] [--dry-run] [--json]
  blood-builder port     <spec.json> --to <blood|go|rust> --out <new_dir> [--src <old_dir>] [--json]
  blood-builder import   <src_dir> [--out <map_dir>] [--scope internal] [--max-fns 12] [--all-fns] [--json]
  blood-builder mcp      [<spec.json>] [--out <dir>] [--registry <file>]
  blood-builder serve    [<spec.json>] [--out <dir>] [--port 4177] [--host 127.0.0.1] [--token SECRET] [--backend auto|git|history]
  blood-builder guide    [--json]
`;
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const asJson = Boolean(flags.json);

  if (!cmd || cmd === 'help' || flags.help) {
    process.stdout.write(usage());
    return;
  }

  switch (cmd) {
    case 'init': {
      const targetDir = positionals[1] ?? '.';
      const res = initProject(targetDir, {
        name: flags.name,
        language: flags.lang,
        approvalMode: flags.mode,
        example: Boolean(flags.example),
        git: !flags['no-git'],
        codegen: !flags['no-codegen'],
        force: Boolean(flags.force),
        backend: flags.backend ?? 'auto',
        author: flags.author ?? 'human'
      });
      const lines = [
        `Initialized Blood Builder project "${res.name}" in ${res.dir}`,
        `  spec:       spec.json (${res.approval_mode} mode)`,
        `  layout:     spec.layout.json`,
        `  gitignore:  .gitignore`,
        res.codegen ? `  generated:  ${res.codegen.files.length} file(s)` : '  generated:  skipped (--no-codegen)',
        res.snapshot ? `  snapshot:   ${res.snapshot.backend}:${res.snapshot.rev}` : '  snapshot:   none',
        '',
        'Next steps:',
        `  blood-builder serve ${join(targetDir, 'spec.json')} --out ${targetDir} --port 4177`
      ];
      printOut(res, asJson, lines.join('\n'));
      break;
    }

    case 'validate': {
      const specPath = positionals[1];
      if (!specPath) throw new Error('validate requires <spec.json>');
      const res = validateSpec(readJson(specPath), { strictStateMachines: Boolean(flags['strict-sm']) });
      const lines = [
        res.ok
          ? `OK: ${specPath} passed static verification (${res.summary.warning_count} warning(s)).`
          : `FAIL: ${specPath} has ${res.summary.error_count} error(s), ${res.summary.warning_count} warning(s).`
      ];
      for (const d of res.diagnostics) {
        lines.push(`  [${d.severity.toUpperCase()}] ${d.code} (${d.target_id}): ${d.message}`);
      }
      printOut(res, asJson, lines.join('\n'));
      if (!res.ok) process.exitCode = 1;
      break;
    }

    case 'codegen': {
      const specPath = positionals[1];
      const outDir = flags.out;
      if (!specPath || !outDir) throw new Error('codegen requires <spec.json> --out <dir>');
      const res = generateCode(readJson(specPath), outDir, { dryRun: Boolean(flags['dry-run']) });
      const lines = [`Generated ${res.files.length} file(s) in ${res.out_dir}`];
      for (const f of res.files) {
        const extra = f.preserved_bodies ? ` (preserved ${f.preserved_bodies} body block(s))` : '';
        lines.push(`  - ${f.relative_path} [${f.kind}]${extra}`);
      }
      if (res.signature_changes.length) {
        lines.push(`  Signature changes detected: ${res.signature_changes.length}`);
      }
      if (res.orphaned_bodies.length) {
        lines.push(`  Orphaned bodies detected: ${res.orphaned_bodies.map((o) => o.fn_id).join(', ')}`);
      }
      printOut(res, asJson, lines.join('\n'));
      break;
    }

    case 'slice': {
      const specPath = positionals[1];
      const target = flags.target;
      if (!specPath || !target) throw new Error('slice requires <spec.json> --target <mod.fn_id>');
      const slice = buildSlice(readJson(specPath), target, { outDir: flags.out });
      const format = flags.format ?? (asJson ? 'json' : 'md');
      if (format === 'json') {
        process.stdout.write(`${JSON.stringify(slice, null, 2)}\n`);
      } else {
        process.stdout.write(formatSliceMarkdown(slice));
      }
      break;
    }

    case 'patch': {
      const specPath = positionals[1];
      const patchPath = flags.diff;
      if (!specPath || !patchPath) throw new Error('patch requires <spec.json> --diff <patch.json>');
      const res = submitPatch(specPath, readJson(patchPath), {
        author: flags.author ?? 'human',
        outDir: flags.out,
        backend: flags.backend ?? 'auto',
        forceMode: flags.mode,
        strictStateMachines: Boolean(flags['strict-sm'])
      });
      const lines = [`Patch ${res.status.toUpperCase()} (${res.approval_mode} mode) — ${res.summary}`];
      if (res.proposal_id) lines.push(`  Proposal ID: ${res.proposal_id}`);
      if (res.reason) lines.push(`  Reason: ${res.reason}`);
      if (res.snapshot) lines.push(`  Snapshot: ${res.snapshot.backend}:${res.snapshot.rev}`);
      if (res.diff) lines.push(`  ${formatSemanticDiff(res.diff)}`);
      if (!res.validation.ok) {
        for (const e of res.validation.errors) {
          lines.push(`  [ERROR] ${e.code} (${e.target_id}): ${e.message}`);
        }
      }
      printOut(res, asJson, lines.join('\n'));
      if (res.status === 'rejected') process.exitCode = 1;
      break;
    }

    case 'pending': {
      const specPath = positionals[1];
      if (!specPath) throw new Error('pending requires <spec.json>');
      const proposals = loadPendingProposals(specPath);
      const lines = proposals.length === 0
        ? ['No pending proposals.']
        : proposals.map((p) => `  ${p.id} [${p.author}] ${p.summary} (valid: ${p.validation.ok})`);
      printOut({ proposals }, asJson, lines.join('\n'));
      break;
    }

    case 'approve': {
      const [specPath, propId] = [positionals[1], positionals[2]];
      if (!specPath || !propId) throw new Error('approve requires <spec.json> <proposal_id>');
      const res = approveProposal(specPath, propId, {
        outDir: flags.out,
        backend: flags.backend ?? 'auto',
        force: Boolean(flags.force)
      });
      const text = res.status === 'approved'
        ? `Approved ${propId} -> snapshot ${res.snapshot?.backend}:${res.snapshot?.rev}`
        : `Blocked ${propId}: ${res.reason}`;
      printOut(res, asJson, text);
      if (res.status !== 'approved') process.exitCode = 1;
      break;
    }

    case 'reject': {
      const [specPath, propId] = [positionals[1], positionals[2]];
      if (!specPath || !propId) throw new Error('reject requires <spec.json> <proposal_id>');
      const res = rejectProposal(specPath, propId, flags.reason ?? '');
      printOut(res, asJson, `Rejected ${propId}`);
      break;
    }

    case 'snapshot': {
      const specPath = positionals[1];
      if (!specPath) throw new Error('snapshot requires <spec.json>');
      const spec = readJson(specPath);
      const val = validateSpec(spec);
      const snap = recordSnapshot(
        specPath,
        spec,
        {
          author: flags.author ?? 'human',
          summary: flags.summary ?? 'manual snapshot',
          validation_status: val.ok ? 'valid' : 'invalid'
        },
        { backend: flags.backend ?? 'auto' }
      );
      printOut(snap, asJson, `Snapshot recorded: ${snap.backend}:${snap.rev} (${snap.author}) — ${snap.summary}`);
      break;
    }

    case 'history': {
      const specPath = positionals[1];
      if (!specPath) throw new Error('history requires <spec.json>');
      const res = listHistory(specPath, {
        limit: flags.limit,
        backend: flags.backend ?? 'auto'
      });
      const lines = [`History (${res.backend}, branch: ${res.branch}): ${res.entries.length} entry/entries`];
      for (const e of res.entries) {
        lines.push(`  ${e.rev}  ${e.timestamp}  [${e.author}]  (${e.validation_status})  ${e.summary}`);
      }
      printOut(res, asJson, lines.join('\n'));
      break;
    }

    case 'diff': {
      const revA = positionals[1];
      const revB = positionals[2] ?? 'WORKING';
      const specPath = flags.spec ?? 'spec.json';
      if (!revA) throw new Error('diff requires <revA> <revB> [--spec <spec.json>]');
      const res = diffRevisions(specPath, revA, revB, { backend: flags.backend ?? 'auto' });
      printOut(res, asJson, `Diff ${res.from} -> ${res.to}\n${formatSemanticDiff(res.diff)}`);
      break;
    }

    case 'rollback': {
      const rev = positionals[1];
      const specPath = flags.spec ?? 'spec.json';
      if (!rev) throw new Error('rollback requires <rev> [--spec <spec.json>]');
      const res = rollbackToRevision(specPath, rev, {
        outDir: flags.out,
        author: flags.author ?? 'human',
        backend: flags.backend ?? 'auto'
      });
      const lines = [`Rolled back ${specPath} to ${rev} (new snapshot: ${res.snapshot.backend}:${res.snapshot.rev})`];
      if (res.codegen?.signature_changes?.length) {
        lines.push(`  Warning: ${res.codegen.signature_changes.length} function signature(s) changed; preserved bodies need review.`);
      }
      printOut(res, asJson, lines.join('\n'));
      break;
    }

    case 'branch': {
      const specPath = positionals[1];
      if (!specPath) throw new Error('branch requires <spec.json>');
      const res = flags.switch
        ? switchBranch(specPath, flags.switch, { create: Boolean(flags.create), backend: flags.backend ?? 'auto' })
        : getBranchInfo(specPath, { backend: flags.backend ?? 'auto' });
      printOut(res, asJson, `Backend: ${res.backend} | Current: ${res.current} | Branches: ${res.branches.join(', ')}`);
      break;
    }

    case 'verify': {
      const specPath = positionals[1];
      const outDir = flags.out;
      if (!specPath || !outDir) throw new Error('verify requires <spec.json> --out <dir>');
      const res = verifySpec(specPath, outDir, {
        targetFn: flags.target,
        wasm: Boolean(flags.wasm),
        runTests: !flags['no-test'],
        strictStateMachines: Boolean(flags['strict-sm'])
      });
      const lines = [`Verify: ${res.ok ? 'PASS' : 'FAIL'} (stage: ${res.stage})`];
      lines.push(`  validate: ${res.steps.validate.ok ? 'ok' : `fail (${res.steps.validate.summary.error_count} errors)`}`);
      if (res.steps.codegen) lines.push(`  codegen: ${res.steps.codegen.file_count} file(s)`);
      if (res.steps.blood_check) {
        lines.push(`  blood check: ${res.steps.blood_check.skipped ? `skipped (${res.steps.blood_check.reason})` : res.steps.blood_check.ok ? 'ok' : 'fail'}`);
      }
      if (res.steps.wasm_build) {
        lines.push(`  wasm build: ${res.steps.wasm_build.skipped ? `skipped (${res.steps.wasm_build.reason})` : res.steps.wasm_build.ok ? `ok (${res.steps.wasm_build.output})` : 'fail'}`);
      }
      printOut(res, asJson, lines.join('\n'));
      if (!res.ok) process.exitCode = 1;
      break;
    }

    case 'hole': {
      const specPath = positionals[1];
      if (!specPath || !flags.out || !flags.target || !flags.file) {
        throw new Error('hole requires <spec.json> --out <dir> --target <mod.fn_id> --file <body.blood>');
      }
      const body = readFileSync(resolve(flags.file), 'utf8');
      const res = submitHoleBody(specPath, flags.out, flags.target, body, { verify: !flags['no-verify'] });
      printOut(res, asJson, `Updated hole ${res.fn_id} in ${res.file}${res.verify ? ` (verify: ${res.verify.stage})` : ''}`);
      break;
    }

    case 'serve': {
      const specPath = positionals[1];
      await startServer({
        specPath: specPath ? resolve(specPath) : null,
        outDir: flags.out ? resolve(flags.out) : specPath ? dirname(resolve(specPath)) : null,
        port: Number(flags.port ?? 4177),
        host: flags.host ?? '127.0.0.1',
        token: flags.token ?? process.env.BLOOD_PLANNER_TOKEN ?? null,
        registryPath: flags.registry,
        loadFromRegistry: !specPath || Boolean(flags.workspace),
        backend: flags.backend ?? 'auto'
      });
      break;
    }

    case 'projects': {
      if (positionals[1] === 'add') {
        const sp = positionals[2];
        if (!sp) throw new Error('projects add requires <spec.json>');
        const entry = registerProject(sp, {
          id: flags.id,
          outDir: flags.out,
          backend: flags.backend ?? 'auto',
          registryPath: flags.registry
        });
        printOut({ project: entry }, asJson, `Registered project "${entry.id}" (${entry.spec_path})`);
      } else {
        const wm = new WorkspaceManager({ loadFromRegistry: true, registryPath: flags.registry });
        const list = wm.list();
        const text = list.length === 0
          ? 'No registered projects. Run: blood-planner projects add <spec.json>'
          : list.map((p) => `  ${p.id}${p.is_default ? ' *' : ''}  [${p.approval_mode}]  db:${p.db_engine}  ${p.spec_path}`).join('\n');
        printOut({ projects: list, toolchain: probeToolchain() }, asJson, text);
      }
      break;
    }

    case 'build': {
      const specPath = positionals[1];
      if (!specPath || !flags.out) throw new Error('build requires <spec.json> --out <dir>');
      const res = await buildProject(specPath, flags.out, {
        target: flags.target,
        emit: flags.emit,
        opt: flags.opt,
        dev: Boolean(flags.dev),
        entry: flags.entry,
        author: flags.author ?? 'human'
      });
      const text = res.ok
        ? `Built ${res.artifact.target} (${res.artifact.size_bytes} bytes, sha256:${res.artifact.sha256.slice(0, 12)}) -> ${res.artifact.path}`
        : `Build ${res.stage}: ${res.reason ?? res.stderr ?? 'failed'}`;
      printOut(res, asJson, text);
      if (!res.ok) process.exitCode = 1;
      break;
    }

    case 'import': {
      const srcDir = positionals[1];
      if (!srcDir) {
        throw new Error('Usage: blood-builder import <src_dir> [--out <map_dir>] [--scope internal] [--max-fns 12] [--all-fns] [--json]');
      }
      const res = importProject(srcDir, {
        outDir: flags.out,
        scope: flags.scope,
        name: flags.name,
        maxFnsPerMod: flags['max-fns'] ? Number(flags['max-fns']) : 12,
        exportedOnly: !flags['all-fns']
      });
      const text = [
        `Imported "${res.project}" (${res.language}) from ${res.src_dir} [scope: ${res.scope}]`,
        `  modules:    ${res.module_count} (${res.pure_module_count} pure, ${res.effectful_module_count} effectful)`,
        `  functions:  ${res.function_count}`,
        `  spec:       ${res.spec_path}`,
        `  layout:     ${res.layout_path}`,
        '',
        'Visualize it:',
        `  blood-builder serve ${res.spec_path} --out ${res.out_dir} --port 4177`
      ].join('\n');
      printOut(res, asJson, text);
      break;
    }

    case 'port': {
      const specPath = positionals[1];
      if (!specPath || !flags.to) {
        throw new Error('Usage: blood-builder port <spec.json> --to <blood|go|rust> --out <new_dir> [--src <old_dir>] [--json]');
      }
      const res = portProject(specPath, {
        toLanguage: flags.to,
        outDir: flags.out,
        srcDir: flags.src
      });
      const text = [
        `Ported "${res.project}" skeleton: ${res.from_language} -> ${res.to_language}`,
        `  out_dir:    ${res.out_dir}`,
        `  generated:  ${res.files_generated} file(s)`,
        `  queue:      ${res.functions_to_port} function(s) (pure leaves first)`,
        `  plan:       ${res.plan_md_path}`,
        `  queue json: ${res.queue_path}`
      ].join('\n');
      printOut(res, asJson, text);
      break;
    }

    case 'deploy': {
      const specPath = positionals[1];
      if (!specPath || !flags.out) throw new Error('deploy requires <spec.json> --out <dir>');
      const res = generateDeployConfigs(specPath, flags.out, {
        port: flags.port,
        domain: flags.domain,
        routePrefix: flags['route-prefix'],
        dryRun: Boolean(flags['dry-run'])
      });
      const text = res.files.length
        ? `Generated deploy configs for "${res.project}" (systemd + nginx${res.backup_script ? ' + sqlite backup' : ''}):\n${res.files.map((f) => `  - ${f}`).join('\n')}`
        : `Previewed deploy configs for "${res.project}" (dry-run)`;
      printOut(res, asJson, text);
      break;
    }

    case 'mcp': {
      const specPath = positionals[1];
      const wm = new WorkspaceManager({
        registryPath: flags.registry,
        loadFromRegistry: !specPath || Boolean(flags.workspace),
        initialProject: specPath
          ? { specPath: resolve(specPath), outDir: flags.out ? resolve(flags.out) : dirname(resolve(specPath)), backend: flags.backend ?? 'auto' }
          : null
      });
      startMcpStdioServer(wm);
      break;
    }

    case 'guide': {
      if (!existsSync(GUIDE_PATH)) throw new Error('AGENT_GUIDE.md not found.');
      const guide = readFileSync(GUIDE_PATH, 'utf8');
      printOut({ guide }, asJson, guide);
      break;
    }

    default:
      throw new Error(`Unknown command "${cmd}".\n\n${usage()}`);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
});
