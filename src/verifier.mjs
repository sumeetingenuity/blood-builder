import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonicalizeSpec, stringifyCanonical, qualifiedFnId } from './canonical.mjs';
import { validateSpec } from './validator.mjs';
import { generateCode, replaceBodyInSource } from './codegen.mjs';

function detectTool(bin) {
  const res = spawnSync('which', [bin], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split('\n')[0];
  }
  return null;
}

function runCommand(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024
  });
  return {
    ok: res.status === 0,
    exit_code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ? res.error.message : null
  };
}

/**
 * Parse Blood compiler diagnostics and map them back to Spec AST function/module IDs.
 */
function mapDiagnosticsToSpecIds(spec, rawOutput) {
  const mapped = [];
  const text = String(rawOutput ?? '');
  if (!text.trim()) return mapped;

  for (const mod of spec.modules ?? []) {
    const fileMatch = text.includes(mod.path);
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      if (text.includes(qid) || (fileMatch && new RegExp(`\\b${fn.name}\\b`).test(text))) {
        mapped.push({ target_id: qid, module_id: mod.id, file: mod.path });
      }
    }
  }
  return mapped;
}

/**
 * Run the full verification loop:
 *   1. Static validate spec.json
 *   2. Deterministic codegen into outDir (preserving editable bodies)
 *   3. Invoke `blood check` (and optional `blood test`) when `blood` is installed
 *   4. If `--wasm`, invoke `blood build --target wasm32-unknown -o <out>.wasm` (or report missing wasm-ld/blood)
 *   5. Update node statuses (`verified` vs `error`) in spec.json if requested
 */
export function verifySpec(specPath, outDir, options = {}) {
  const absSpec = resolve(specPath);
  const absOut = resolve(outDir);
  const spec = JSON.parse(readFileSync(absSpec, 'utf8'));
  const bloodBin = options.bloodBin ?? process.env.BLOOD_BIN ?? detectTool('blood');
  const targetFn = options.targetFn ?? null;
  const wantWasm = Boolean(options.wasm);
  const runTests = options.runTests !== false;

  const steps = {
    validate: null,
    codegen: null,
    blood_check: null,
    blood_test: null,
    wasm_build: null
  };

  // Step 1: Static validation
  const validation = validateSpec(spec, { strictStateMachines: options.strictStateMachines });
  steps.validate = validation;

  if (!validation.ok) {
    const errorIds = new Set(validation.errors.map((e) => e.target_id));
    if (options.updateStatus !== false) {
      updateNodeStatuses(absSpec, spec, (qid) => {
        if (targetFn && qid !== targetFn) return null;
        return errorIds.has(qid) ? 'error' : null;
      });
    }
    return {
      ok: false,
      stage: 'validate',
      blood_available: Boolean(bloodBin),
      steps,
      diagnostics: validation.errors
    };
  }

  // Step 2: Codegen (always preserves bodies verbatim)
  const codegen = generateCode(spec, absOut);
  steps.codegen = {
    out_dir: codegen.out_dir,
    file_count: codegen.files.length,
    signature_changes: codegen.signature_changes,
    orphaned_bodies: codegen.orphaned_bodies,
    purity_violations: codegen.purity_violations ?? []
  };

  // Go toolchain verification path (`go vet ./...` + `go test ./...`)
  if ((spec.project?.language ?? 'blood') === 'go') {
    const goBin = options.goBin ?? process.env.GO_BIN ?? detectTool('go');
    if ((codegen.purity_violations ?? []).length > 0) {
      return {
        ok: false,
        stage: 'purity_scan',
        language: 'go',
        go_available: Boolean(goBin),
        steps,
        diagnostics: codegen.purity_violations
      };
    }
    if (!goBin) {
      return {
        ok: true,
        stage: 'codegen_only',
        language: 'go',
        go_available: false,
        skipped_reason: 'Local `go` toolchain not found on PATH; static validation and Go codegen succeeded.',
        steps,
        diagnostics: validation.warnings
      };
    }
    const vetRes = runCommand(goBin, ['vet', './...'], absOut);
    steps.go_vet = vetRes;
    if (!vetRes.ok) {
      return {
        ok: false,
        stage: 'go_vet',
        language: 'go',
        go_available: true,
        steps,
        diagnostics: [{ code: 'go_vet_failed', severity: 'error', message: (vetRes.stderr || vetRes.stdout || 'go vet failed').trim() }]
      };
    }
    if (runTests) {
      const testRes = runCommand(goBin, ['test', './...'], absOut);
      steps.go_test = testRes;
      if (!testRes.ok) {
        return {
          ok: false,
          stage: 'go_test',
          language: 'go',
          go_available: true,
          steps,
          diagnostics: [{ code: 'go_test_failed', severity: 'error', message: (testRes.stderr || testRes.stdout || 'go test failed').trim() }]
        };
      }
    }
    return {
      ok: true,
      stage: runTests ? 'go_test' : 'go_vet',
      language: 'go',
      go_available: true,
      steps,
      diagnostics: validation.warnings
    };
  }

  // Rust toolchain verification path (`cargo check` + `cargo test`)
  if ((spec.project?.language ?? 'blood') === 'rust') {
    const cargoBin = options.cargoBin ?? process.env.CARGO_BIN ?? detectTool('cargo');
    if ((codegen.purity_violations ?? []).length > 0) {
      return {
        ok: false,
        stage: 'purity_scan',
        language: 'rust',
        cargo_available: Boolean(cargoBin),
        steps,
        diagnostics: codegen.purity_violations
      };
    }
    if (!cargoBin) {
      return {
        ok: true,
        stage: 'codegen_only',
        language: 'rust',
        cargo_available: false,
        skipped_reason: 'Local `cargo` toolchain not found on PATH; static validation and Rust codegen succeeded.',
        steps,
        diagnostics: validation.warnings
      };
    }
    const checkRes = runCommand(cargoBin, ['check'], absOut);
    steps.cargo_check = checkRes;
    if (!checkRes.ok) {
      return {
        ok: false,
        stage: 'cargo_check',
        language: 'rust',
        cargo_available: true,
        steps,
        diagnostics: [{ code: 'cargo_check_failed', severity: 'error', message: (checkRes.stderr || checkRes.stdout || 'cargo check failed').trim() }]
      };
    }
    if (runTests) {
      const testRes = runCommand(cargoBin, ['test'], absOut);
      steps.cargo_test = testRes;
      if (!testRes.ok) {
        return {
          ok: false,
          stage: 'cargo_test',
          language: 'rust',
          cargo_available: true,
          steps,
          diagnostics: [{ code: 'cargo_test_failed', severity: 'error', message: (testRes.stderr || testRes.stdout || 'cargo test failed').trim() }]
        };
      }
    }
    return {
      ok: true,
      stage: runTests ? 'cargo_test' : 'cargo_check',
      language: 'rust',
      cargo_available: true,
      steps,
      diagnostics: validation.warnings
    };
  }

  // Android Kotlin + Gradle verification path (`./gradlew :app:testDebugUnitTest` or `gradle`)
  if ((spec.project?.language ?? 'blood') === 'kotlin') {
    const gradlewPath = join(absOut, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
    const gradleBin = options.gradleBin ?? process.env.GRADLE_BIN ?? (existsSync(gradlewPath) ? gradlewPath : detectTool('gradle'));
    if ((codegen.purity_violations ?? []).length > 0) {
      return {
        ok: false,
        stage: 'purity_scan',
        language: 'kotlin',
        gradle_available: Boolean(gradleBin),
        steps,
        diagnostics: codegen.purity_violations
      };
    }
    if (!gradleBin) {
      return {
        ok: true,
        stage: 'codegen_only',
        language: 'kotlin',
        gradle_available: false,
        skipped_reason: 'Local `./gradlew` / `gradle` toolchain not found on PATH; static validation and Android Kotlin/Gradle codegen succeeded.',
        steps,
        diagnostics: validation.warnings
      };
    }
    const task = runTests ? ':app:testDebugUnitTest' : ':app:compileDebugKotlin';
    const checkRes = runCommand(gradleBin, [task], absOut);
    steps.gradle_check = checkRes;
    if (!checkRes.ok) {
      return {
        ok: false,
        stage: 'gradle_check',
        language: 'kotlin',
        gradle_available: true,
        steps,
        diagnostics: [{ code: 'gradle_check_failed', severity: 'error', message: (checkRes.stderr || checkRes.stdout || 'gradle check failed').trim() }]
      };
    }
    return {
      ok: true,
      stage: runTests ? 'gradle_test' : 'gradle_compile',
      language: 'kotlin',
      gradle_available: true,
      steps,
      diagnostics: validation.warnings
    };
  }

  // Step 3: `blood check` & `blood test`
  let allPassed = true;
  const mappedErrors = [];

  if (!bloodBin) {
    steps.blood_check = {
      skipped: true,
      ok: null,
      reason: 'Local `blood` compiler binary not found on PATH (set BLOOD_BIN or install Blood to execute live compiler checks).',
      command: `blood check ${absOut}`
    };
    if (runTests) {
      steps.blood_test = {
        skipped: true,
        ok: null,
        reason: 'Local `blood` compiler binary not found on PATH.',
        command: `blood test ${absOut}`
      };
    }
    if (wantWasm) {
      const wasmLd = detectTool('wasm-ld');
      steps.wasm_build = {
        skipped: true,
        ok: null,
        wasm_ld_available: Boolean(wasmLd),
        reason: !bloodBin
          ? 'Local `blood` binary not found. When installed, runs: blood build --target wasm32-unknown -o ' + join(absOut, `${spec.project.name}.wasm`)
          : 'wasm-ld not found.',
        command: `blood build --target wasm32-unknown -o ${join(absOut, `${spec.project.name}.wasm`)}`
      };
    }
  } else {
    const checkTarget = targetFn ? findModulePathForFn(spec, targetFn) ?? '.' : '.';
    const checkRes = runCommand(bloodBin, ['check', checkTarget], absOut);
    const checkMapped = !checkRes.ok ? mapDiagnosticsToSpecIds(spec, `${checkRes.stdout}\n${checkRes.stderr}`) : [];
    steps.blood_check = {
      skipped: false,
      command: `${bloodBin} check ${checkTarget}`,
      ...checkRes,
      mapped_targets: checkMapped
    };
    if (!checkRes.ok) {
      allPassed = false;
      mappedErrors.push(...checkMapped.map((m) => m.target_id));
    }

    if (runTests && checkRes.ok) {
      const hasClang = Boolean(detectTool('clang') || process.env.BLOOD_CC);
      const testArgs = targetFn ? ['test', findModulePathForFn(spec, targetFn) ?? '.'] : ['test'];
      if (!hasClang) {
        testArgs.push('--engine', 'vm');
      }
      const testRes = runCommand(bloodBin, testArgs, absOut);
      const combinedOut = `${testRes.stdout}\n${testRes.stderr}`;
      const hasRefused = /\brefused\s+\S+/i.test(combinedOut) || /error:/.test(combinedOut);
      // Exit code 2 in `blood test` means 0 matching tests only when nothing was refused
      const zeroMatches = testRes.exit_code === 2 && !hasRefused;
      const testOk = testRes.ok || zeroMatches;
      const testMapped = !testOk ? mapDiagnosticsToSpecIds(spec, combinedOut) : [];
      steps.blood_test = {
        skipped: false,
        command: `${bloodBin} ${testArgs.join(' ')}`,
        engine: hasClang ? 'auto' : 'vm',
        zero_tests: zeroMatches,
        ...testRes,
        ok: testOk,
        mapped_targets: testMapped
      };
      if (!testOk) {
        allPassed = false;
        mappedErrors.push(...testMapped.map((m) => m.target_id));
      }
    }

    if (wantWasm && checkRes.ok) {
      const wasmLd = detectTool('wasm-ld');
      const wasmOut = join(absOut, `${spec.project.name}.wasm`);
      if (!wasmLd) {
        steps.wasm_build = {
          skipped: true,
          ok: null,
          wasm_ld_available: false,
          reason: 'wasm-ld is not installed locally. Install LLVM/lld (wasm-ld) or use `--emit=ir` for host-free IR emission.',
          command: `${bloodBin} build --target wasm32-unknown -o ${wasmOut}`
        };
      } else {
        const wasmRes = runCommand(bloodBin, ['build', '--target', 'wasm32-unknown', '-o', wasmOut], absOut);
        steps.wasm_build = {
          skipped: false,
          wasm_ld_available: true,
          output: wasmOut,
          command: `${bloodBin} build --target wasm32-unknown -o ${wasmOut}`,
          ...wasmRes
        };
        if (!wasmRes.ok) allPassed = false;
      }
    }
  }

  // Step 5: Update node statuses
  if (options.updateStatus !== false) {
    const errSet = new Set(mappedErrors);
    updateNodeStatuses(absSpec, spec, (qid) => {
      if (targetFn && qid !== targetFn) return null;
      if (!bloodBin) {
        // Static validation passed and codegen succeeded; mark approved when blood binary isn't present
        return allPassed ? 'approved' : 'error';
      }
      if (allPassed) return 'verified';
      return errSet.has(qid) || targetFn === qid || errSet.size === 0 ? 'error' : 'verified';
    });
  }

  return {
    ok: allPassed && validation.ok,
    stage: !bloodBin ? 'static_only' : allPassed ? 'verified' : 'compiler_error',
    blood_available: Boolean(bloodBin),
    steps,
    mapped_error_ids: [...new Set(mappedErrors)]
  };
}

/**
 * Submit an implementation body strictly for a single function's marker region
 * and optionally run verification immediately.
 */
export function submitHoleBody(specPath, outDir, fnId, body, options = {}) {
  const absSpec = resolve(specPath);
  const absOut = resolve(outDir);
  const spec = JSON.parse(readFileSync(absSpec, 'utf8'));

  // Ensure skeleton exists first
  generateCode(spec, absOut);

  let targetMod = null;
  let targetQid = null;
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      if (qid === fnId || fn.id === fnId) {
        targetMod = mod;
        targetQid = qid;
        break;
      }
    }
    if (targetMod) break;
  }

  if (!targetMod) {
    throw new Error(`Function "${fnId}" not found in spec.`);
  }

  const absFile = join(absOut, targetMod.path);
  const source = readFileSync(absFile, 'utf8');
  const updated = replaceBodyInSource(source, targetQid, body);
  if (!updated.found) {
    throw new Error(`Markers for "${targetQid}" not found in ${absFile}.`);
  }
  writeFileSync(absFile, updated.source, 'utf8');

  // Set status to filling before verify
  updateNodeStatuses(absSpec, spec, (qid) => (qid === targetQid ? 'filling' : null));

  let verify = null;
  if (options.verify !== false) {
    verify = verifySpec(absSpec, absOut, {
      targetFn: targetQid,
      bloodBin: options.bloodBin,
      runTests: options.runTests,
      wasm: options.wasm
    });
  }

  return {
    fn_id: targetQid,
    file: targetMod.path,
    saved: true,
    verify
  };
}

function findModulePathForFn(spec, targetQid) {
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      if (qualifiedFnId(mod.id, fn.id) === targetQid || fn.id === targetQid) {
        return mod.path;
      }
    }
  }
  return null;
}

function updateNodeStatuses(absSpec, spec, resolver) {
  let changed = false;
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      const next = resolver(qid);
      if (next && fn.status !== next) {
        fn.status = next;
        changed = true;
      }
    }
  }
  if (changed) {
    writeFileSync(absSpec, stringifyCanonical(canonicalizeSpec(spec)), 'utf8');
  }
}
