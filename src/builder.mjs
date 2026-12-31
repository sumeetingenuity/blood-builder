import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { specDigest, stringifySorted } from './canonical.mjs';
import { generateCode } from './codegen.mjs';
import { validateSpec } from './validator.mjs';
import { appendAudit, ensureSecretsFile } from './coordination.mjs';

const ARTIFACTS_DIR = '.ast-artifacts';
const MANIFEST_FILE = 'index.json';

// Single serialized build queue prevents parallel agent builds from OOM'ing low-resource VPS hosts
let activeBuildPromise = Promise.resolve();
let queuedBuilds = 0;

export const GO_TARGETS = {
  'linux-x64': { GOOS: 'linux', GOARCH: 'amd64', ext: '' },
  'linux-arm64': { GOOS: 'linux', GOARCH: 'arm64', ext: '' },
  'darwin-x64': { GOOS: 'darwin', GOARCH: 'amd64', ext: '' },
  'darwin-arm64': { GOOS: 'darwin', GOARCH: 'arm64', ext: '' },
  'windows-x64': { GOOS: 'windows', GOARCH: 'amd64', ext: '.exe' },
  'windows-arm64': { GOOS: 'windows', GOARCH: 'arm64', ext: '.exe' },
  'wasm32-unknown': { GOOS: 'js', GOARCH: 'wasm', ext: '.wasm' },
  'wasm32-wasi': { GOOS: 'wasip1', GOARCH: 'wasm', ext: '.wasm' }
};

export const RUST_TARGETS = {
  'linux-x64': { triple: 'x86_64-unknown-linux-gnu', ext: '' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-gnu', ext: '' },
  'darwin-x64': { triple: 'x86_64-apple-darwin', ext: '' },
  'darwin-arm64': { triple: 'aarch64-apple-darwin', ext: '' },
  'windows-x64': { triple: 'x86_64-pc-windows-msvc', ext: '.exe' },
  'windows-arm64': { triple: 'aarch64-pc-windows-msvc', ext: '.exe' },
  'wasm32-unknown': { triple: 'wasm32-unknown-unknown', ext: '.wasm' },
  'wasm32-wasi': { triple: 'wasm32-wasip1', ext: '.wasm' }
};

export function resolveGoTarget(target) {
  if (!target) return null;
  if (GO_TARGETS[target]) return GO_TARGETS[target];
  if (target.includes('wasm')) return GO_TARGETS['wasm32-unknown'];
  return null;
}

export function resolveRustTarget(target) {
  if (!target) return null;
  if (RUST_TARGETS[target]) return RUST_TARGETS[target];
  if (target.includes('wasm')) return RUST_TARGETS['wasm32-unknown'];
  return { triple: target, ext: target.includes('windows') ? '.exe' : '' };
}

export const KOTLIN_TARGETS = {
  'android-apk-debug': { task: 'assembleDebug', artifact: 'app/build/outputs/apk/debug/app-debug.apk', ext: '.apk' },
  'android-apk-release': { task: 'assembleRelease', artifact: 'app/build/outputs/apk/release/app-release-unsigned.apk', ext: '.apk' },
  'android-aab-release': { task: 'bundleRelease', artifact: 'app/build/outputs/bundle/release/app-release.aab', ext: '.aab' }
};

export function resolveKotlinTarget(target) {
  if (!target) return KOTLIN_TARGETS['android-apk-debug'];
  if (KOTLIN_TARGETS[target]) return KOTLIN_TARGETS[target];
  if (target.includes('aab') || target.includes('bundle')) return KOTLIN_TARGETS['android-aab-release'];
  if (target.includes('release')) return KOTLIN_TARGETS['android-apk-release'];
  return KOTLIN_TARGETS['android-apk-debug'];
}

function detectTool(bin) {
  const res = spawnSync('which', [bin], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split('\n')[0];
  }
  return null;
}

export function probeToolchain(bloodBinOverride) {
  const blood = bloodBinOverride || process.env.BLOOD_BIN || detectTool('blood');
  const clang = process.env.BLOOD_CC || detectTool('clang');
  const wasmLd = process.env.BLOOD_WASM_LD || detectTool('wasm-ld');
  const git = detectTool('git');
  const gradle = detectTool('gradle');
  const java = detectTool('java');
  const defaultSdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.HOME || '', 'Android', 'Sdk');
  const androidSdk = defaultSdk && existsSync(defaultSdk) ? defaultSdk : null;
  return {
    blood: blood || null,
    clang: clang || null,
    wasm_ld: wasmLd || null,
    git: git || null,
    gradle: gradle || null,
    java: java || null,
    android_sdk: androidSdk,
    can_check: Boolean(blood),
    can_test_vm: Boolean(blood),
    can_build_native: Boolean(blood && clang),
    can_build_wasm: Boolean(blood && clang && wasmLd),
    can_build_android: Boolean(gradle && java && androidSdk),
    queued_builds: queuedBuilds
  };
}

function artifactsPaths(specPath) {
  const dir = join(dirname(resolve(specPath)), ARTIFACTS_DIR);
  return { dir, manifest: join(dir, MANIFEST_FILE) };
}

export function listArtifacts(specPath) {
  const { manifest } = artifactsPaths(specPath);
  if (!existsSync(manifest)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
    return Array.isArray(parsed.artifacts) ? parsed.artifacts : [];
  } catch {
    return [];
  }
}

function recordArtifact(specPath, artifact) {
  const { dir, manifest } = artifactsPaths(specPath);
  mkdirSync(dir, { recursive: true });
  const existing = listArtifacts(specPath);
  existing.unshift(artifact);
  writeFileSync(manifest, stringifySorted({ artifacts: existing.slice(0, 50) }), 'utf8');
  return artifact;
}

/**
 * Queue a serialized `blood build` execution, store immutable artifact metadata
 * (SHA-256, size, target, rev, duration), and respect host toolchain capabilities.
 */
export function buildProject(specPath, outDir, options = {}) {
  queuedBuilds++;
  const run = () => executeBuild(specPath, outDir, options);
  const next = activeBuildPromise.then(run, run);
  activeBuildPromise = next.catch(() => {});
  return next.finally(() => { queuedBuilds = Math.max(0, queuedBuilds - 1); });
}

function executeBuild(specPath, outDir, options = {}) {
  const absSpec = resolve(specPath);
  const absOut = resolve(outDir);
  const spec = JSON.parse(readFileSync(absSpec, 'utf8'));
  const validation = validateSpec(spec);
  if (!validation.ok) {
    return {
      ok: false,
      stage: 'validate',
      reason: 'Static verification failed before build.',
      validation
    };
  }

  generateCode(spec, absOut);

  const tc = probeToolchain(options.bloodBin);
  const target = options.target ?? spec.project?.deploy?.target ?? 'linux-x64';
  const emit = options.emit ?? 'exe';
  const opt = options.opt ?? spec.project?.deploy?.opt ?? 's';
  const dev = Boolean(options.dev);
  const entry = options.entry ?? '';
  const stateType = options.stateType ?? '';
  const exportRt = Boolean(options.exportRt);
  const digest = specDigest(spec).slice(0, 12);
  const isWasm = target.includes('wasm');
  const isWindows = target.includes('windows') || target.includes('win32');
  const isDarwin = target.includes('darwin') || target.includes('macos');
  const lang = spec.project?.language ?? 'blood';
  const ext = isWasm
    ? '.wasm'
    : emit === 'ir'
      ? '.ll'
      : emit === 'dylib' || emit === 'cdylib'
        ? (isWindows ? '.dll' : isDarwin ? '.dylib' : '.so')
        : emit === 'staticlib'
          ? (isWindows ? '.lib' : '.a')
          : (isWindows ? '.exe' : '');
  const artifactDir = join(artifactsPaths(absSpec).dir, `${digest}-${target}-${Date.now()}`);
  const outputPath = join(artifactDir, `${spec.project.name}${ext}`);

  // Go build target (`go build` with cross-OS GOOS/GOARCH)
  if (lang === 'go') {
    const goBin = detectTool('go');
    if (!goBin) {
      return { ok: false, stage: 'toolchain_missing', language: 'go', toolchain: tc, reason: 'go binary not found on PATH.' };
    }
    const goTarget = resolveGoTarget(target);
    const goEnv = goTarget ? { ...process.env, GOOS: goTarget.GOOS, GOARCH: goTarget.GOARCH } : process.env;
    const goExt = goTarget ? goTarget.ext : ext;
    const goOut = join(artifactDir, `${spec.project.name}${goExt}`);
    mkdirSync(artifactDir, { recursive: true });
    const args = ['build', '-o', goOut, './...'];
    const started = Date.now();
    const res = spawnSync(goBin, args, { cwd: absOut, env: goEnv, encoding: 'utf8', timeout: 300_000, maxBuffer: 10 * 1024 * 1024 });
    const durationMs = Date.now() - started;
    if (res.status !== 0) {
      appendAudit(absSpec, { action: 'build_failed', author: options.author ?? 'human', target, rev: digest, duration_ms: durationMs });
      return { ok: false, stage: 'build_failed', language: 'go', command: `${goBin} ${args.join(' ')}`, env_target: goTarget ? `${goTarget.GOOS}/${goTarget.GOARCH}` : 'host', exit_code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', duration_ms: durationMs };
    }
    return { ok: true, stage: 'built', language: 'go', command: `${goBin} ${args.join(' ')}`, env_target: goTarget ? `${goTarget.GOOS}/${goTarget.GOARCH}` : 'host', output_path: goOut, duration_ms: durationMs };
  }

  // Rust build target (`cargo build` with cross-OS --target triple)
  if (lang === 'rust') {
    const cargoBin = detectTool('cargo');
    if (!cargoBin) {
      return { ok: false, stage: 'toolchain_missing', language: 'rust', toolchain: tc, reason: 'cargo binary not found on PATH.' };
    }
    const rustTarget = resolveRustTarget(target);
    mkdirSync(artifactDir, { recursive: true });
    const args = ['build'];
    if (!dev) args.push('--release');
    if (rustTarget?.triple) args.push('--target', rustTarget.triple);
    const started = Date.now();
    const res = spawnSync(cargoBin, args, { cwd: absOut, encoding: 'utf8', timeout: 300_000, maxBuffer: 10 * 1024 * 1024 });
    const durationMs = Date.now() - started;
    if (res.status !== 0) {
      appendAudit(absSpec, { action: 'build_failed', author: options.author ?? 'human', target, rev: digest, duration_ms: durationMs });
      return { ok: false, stage: 'build_failed', language: 'rust', command: `${cargoBin} ${args.join(' ')}`, target_triple: rustTarget?.triple ?? 'host', exit_code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', duration_ms: durationMs };
    }
    return { ok: true, stage: 'built', language: 'rust', command: `${cargoBin} ${args.join(' ')}`, target_triple: rustTarget?.triple ?? 'host', duration_ms: durationMs };
  }

  // Android Kotlin + Gradle build target (`./gradlew` or `gradle`)
  if (lang === 'kotlin') {
    const gradlewPath = join(absOut, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
    const gradleBin = existsSync(gradlewPath) ? gradlewPath : detectTool('gradle');
    if (!gradleBin) {
      return {
        ok: false,
        stage: 'toolchain_missing',
        language: 'kotlin',
        toolchain: tc,
        reason: 'Neither ./gradlew nor global `gradle` binary was found. Open the generated folder in Android Studio or install Gradle + JDK 17.'
      };
    }
    const ktTarget = resolveKotlinTarget(target);
    const task = dev && !target?.includes('release') ? 'assembleDebug' : ktTarget.task;
    const gradleEnv = tc.android_sdk
      ? { ...process.env, ANDROID_HOME: tc.android_sdk, ANDROID_SDK_ROOT: tc.android_sdk }
      : process.env;
    const started = Date.now();
    const res = spawnSync(gradleBin, [task], { cwd: absOut, env: gradleEnv, encoding: 'utf8', timeout: 600_000, maxBuffer: 10 * 1024 * 1024 });
    const durationMs = Date.now() - started;
    if (res.status !== 0) {
      appendAudit(absSpec, { action: 'build_failed', author: options.author ?? 'human', target, rev: digest, duration_ms: durationMs });
      return { ok: false, stage: 'build_failed', language: 'kotlin', command: `${gradleBin} ${task}`, target, exit_code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', duration_ms: durationMs };
    }
    return { ok: true, stage: 'built', language: 'kotlin', command: `${gradleBin} ${task}`, target, output_path: join(absOut, ktTarget.artifact), duration_ms: durationMs };
  }

  if (!tc.blood) {
    return {
      ok: false,
      stage: 'toolchain_missing',
      toolchain: tc,
      reason: 'blood compiler binary not found on PATH.'
    };
  }
  if (emit !== 'ir' && isWasm && !tc.can_build_wasm) {
    return {
      ok: false,
      stage: 'toolchain_missing',
      toolchain: tc,
      reason: 'WebAssembly build requires both clang and wasm-ld on PATH (or use --emit ir).',
      command: `blood build ${entry || ''} --target ${target} --opt ${opt} -o ${outputPath}`.trim()
    };
  }
  if (emit !== 'ir' && !isWasm && !tc.can_build_native) {
    return {
      ok: false,
      stage: 'toolchain_missing',
      toolchain: tc,
      reason: 'Native build requires Clang 16+ (set BLOOD_CC or install clang) or emit LLVM IR with --emit ir.',
      command: `blood build ${entry || ''} --target ${target} --opt ${opt} -o ${outputPath}`.trim()
    };
  }

  mkdirSync(artifactDir, { recursive: true });
  const args = ['build'];
  if (entry) args.push(entry);
  args.push('-o', outputPath, '--target', target, '--emit', emit);
  if (exportRt) args.push('--export-rt');
  if (stateType) args.push('--state-type', stateType);
  if (dev) args.push('--dev');
  else args.push('--release', '--opt', String(opt));

  const started = Date.now();
  const res = spawnSync(tc.blood, args, {
    cwd: absOut,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 10 * 1024 * 1024
  });
  const durationMs = Date.now() - started;

  if (res.status !== 0 || !existsSync(outputPath)) {
    appendAudit(absSpec, { action: 'build_failed', author: options.author ?? 'human', target, rev: digest, duration_ms: durationMs });
    return {
      ok: false,
      stage: 'build_failed',
      command: `${tc.blood} ${args.join(' ')}`,
      exit_code: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      duration_ms: durationMs
    };
  }

  const binBytes = readFileSync(outputPath);
  const sha256 = createHash('sha256').update(binBytes).digest('hex');
  const size = statSync(outputPath).size;
  const artifact = recordArtifact(absSpec, {
    id: `${digest}-${Date.now()}`,
    rev: digest,
    project: spec.project.name,
    target,
    emit,
    opt: dev ? 'dev' : opt,
    path: outputPath,
    size_bytes: size,
    sha256,
    duration_ms: durationMs,
    created_at: new Date().toISOString(),
    author: options.author ?? 'human'
  });

  appendAudit(absSpec, { action: 'build_ok', author: options.author ?? 'human', artifact_id: artifact.id, target, size_bytes: size });
  return {
    ok: true,
    stage: 'built',
    command: `${tc.blood} ${args.join(' ')}`,
    artifact
  };
}

/**
 * Generate production systemd unit + nginx reverse-proxy route + SQLite backup script
 * tailored for low-resource single-server hosting.
 */
export function generateDeployConfigs(specPath, outDir, options = {}) {
  const absSpec = resolve(specPath);
  const absOut = resolve(outDir);
  const spec = JSON.parse(readFileSync(absSpec, 'utf8'));
  const deploy = spec.project?.deploy ?? {};
  const db = spec.project?.database ?? { engine: 'none' };

  const name = spec.project.name;
  const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '-');
  const port = Number(options.port ?? deploy.port ?? 8080);
  const domain = options.domain ?? deploy.domain ?? `${safeName}.local`;
  const routePrefix = options.routePrefix ?? deploy.route_prefix ?? '/';
  const healthPath = options.healthPath ?? deploy.health_path ?? '/health';
  const user = options.user ?? deploy.user ?? 'blood';
  const memoryMax = options.memoryMax ?? deploy.memory_max ?? '256M';
  const binaryPath = options.binaryPath ?? join(absOut, 'bin', safeName);
  const dataDir = join(absOut, 'data');
  const envFile = join(absOut, '.ast-secrets.env');

  // Seed untracked .ast-secrets.env with non-secret DB path defaults (0600)
  const secretDefaults = { PORT: String(port) };
  if (db.engine === 'sqlite') {
    secretDefaults[db.env_var ?? 'DATABASE_PATH'] = join(absOut, db.path ?? 'data/app.db');
  } else if (db.engine === 'postgres') {
    secretDefaults[db.env_var ?? 'DATABASE_URL'] = 'postgres://user:CHANGE_ME@127.0.0.1:5432/' + safeName;
  }
  if (!options.dryRun) {
    ensureSecretsFile(absSpec, secretDefaults);
  }

  const rwPaths = [dataDir];
  const systemdUnit = [
    `[Unit]`,
    `Description=Blood app: ${name}`,
    `After=network.target`,
    ``,
    `[Service]`,
    `Type=simple`,
    `User=${user}`,
    `WorkingDirectory=${absOut}`,
    `EnvironmentFile=-${envFile}`,
    `ExecStart=${binaryPath}`,
    `Restart=on-failure`,
    `RestartSec=3`,
    `MemoryMax=${memoryMax}`,
    `CPUQuota=100%`,
    `NoNewPrivileges=true`,
    `PrivateTmp=true`,
    `ProtectSystem=strict`,
    `ProtectHome=read-only`,
    `ReadWritePaths=${rwPaths.join(' ')}`,
    `StandardOutput=journal`,
    `StandardError=journal`,
    ``,
    `[Install]`,
    `WantedBy=multi-user.target`,
    ``
  ].join('\n');

  const fe = spec.project?.frontend;
  const staticBlock = fe && fe.engine !== 'none'
    ? [
        `    location /static/ {`,
        `        alias ${join(absOut, fe.public_dir ?? 'web')}/;`,
        `        expires 7d;`,
        `        access_log off;`,
        `    }`,
        ``
      ].join('\n')
    : '';

  const nginxConf = [
    `# Generated by blood-planner for "${name}" (low-resource reverse proxy route)`,
    `upstream blood_${safeName.replace(/-/g, '_')} {`,
    `    server 127.0.0.1:${port} max_fails=3 fail_timeout=10s;`,
    `    keepalive 8;`,
    `}`,
    ``,
    `server {`,
    `    listen 80;`,
    `    server_name ${domain};`,
    ``,
    staticBlock ? `${staticBlock}` : '',
    `    location = ${healthPath} {`,
    `        proxy_pass http://blood_${safeName.replace(/-/g, '_')}${healthPath};`,
    `        access_log off;`,
    `    }`,
    ``,
    `    location ${routePrefix} {`,
    `        proxy_pass http://blood_${safeName.replace(/-/g, '_')};`,
    `        proxy_http_version 1.1;`,
    `        proxy_set_header Connection "";`,
    `        proxy_set_header Host $host;`,
    `        proxy_set_header X-Real-IP $remote_addr;`,
    `        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`,
    `        proxy_set_header X-Forwarded-Proto $scheme;`,
    `        proxy_read_timeout 60s;`,
    `    }`,
    `}`,
    ``
  ].join('\n');

  const backupScript = db.engine === 'sqlite'
    ? [
        `#!/bin/sh`,
        `# Safe SQLite backup for "${name}"`,
        `set -eu`,
        `DB_FILE="${join(absOut, db.path ?? 'data/app.db')}"`,
        `OUT_DIR="${join(absOut, 'backups')}"`,
        `mkdir -p "$OUT_DIR"`,
        `STAMP=$(date -u +%Y%m%dT%H%M%SZ)`,
        `if command -v sqlite3 >/dev/null 2>&1; then`,
        `  sqlite3 "$DB_FILE" ".backup '$OUT_DIR/${safeName}-$STAMP.db'"`,
        `else`,
        `  cp "$DB_FILE" "$OUT_DIR/${safeName}-$STAMP.db"`,
        `fi`,
        `echo "Backed up to $OUT_DIR/${safeName}-$STAMP.db"`,
        ``
      ].join('\n')
    : null;

  const deployDir = join(absOut, 'deploy');
  const files = [];
  if (!options.dryRun) {
    mkdirSync(deployDir, { recursive: true });
    const unitPath = join(deployDir, `${safeName}.service`);
    const nginxPath = join(deployDir, `${safeName}.nginx.conf`);
    writeFileSync(unitPath, systemdUnit, 'utf8');
    writeFileSync(nginxPath, nginxConf, 'utf8');
    files.push(unitPath, nginxPath);
    if (backupScript) {
      const bkpPath = join(deployDir, `backup-${safeName}.sh`);
      writeFileSync(bkpPath, backupScript, { encoding: 'utf8', mode: 0o755 });
      files.push(bkpPath);
    }
    appendAudit(absSpec, { action: 'deploy_export', author: options.author ?? 'human', files: files.length, port, domain });
  }

  // Generate systemd .timer + oneshot .service units for declared jobs[]
  const timers = [];
  for (const job of spec.jobs ?? []) {
    const safeJob = `${safeName}-${job.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    const timerUnit = [
      `[Unit]`,
      `Description=Timer for ${name} job: ${job.name}`,
      ``,
      `[Timer]`,
      `OnCalendar=${job.schedule}`,
      `Persistent=true`,
      `Unit=${safeJob}.service`,
      ``,
      `[Install]`,
      `WantedBy=timers.target`,
      ``
    ].join('\n');
    const jobService = [
      `[Unit]`,
      `Description=Scheduled job for ${name}: ${job.name}`,
      ``,
      `[Service]`,
      `Type=oneshot`,
      `User=${user}`,
      `WorkingDirectory=${absOut}`,
      `EnvironmentFile=-${envFile}`,
      `ExecStart=${binaryPath} --job ${job.id}`,
      `MemoryMax=128M`,
      `NoNewPrivileges=true`,
      ``
    ].join('\n');
    timers.push({ id: job.id, name: job.name, timer_unit: timerUnit, service_unit: jobService });
    if (!options.dryRun) {
      const tPath = join(deployDir, `${safeJob}.timer`);
      const sPath = join(deployDir, `${safeJob}.service`);
      writeFileSync(tPath, timerUnit, 'utf8');
      writeFileSync(sPath, jobService, 'utf8');
      files.push(tPath, sPath);
    }
  }

  return {
    project: name,
    port,
    domain,
    database_engine: db.engine,
    secrets_file: envFile,
    files,
    timers,
    systemd_unit: systemdUnit,
    nginx_conf: nginxConf,
    backup_script: backupScript
  };
}
