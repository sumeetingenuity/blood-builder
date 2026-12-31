import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { normalizeInvariant, qualifiedFnId } from './canonical.mjs';

const BEGIN_RE = /^([ \t]*)\/\/ @blood-planner:begin-body:([^\s]+)\s*$/;
const END_RE = /^([ \t]*)\/\/ @blood-planner:end-body:([^\s]+)\s*$/;

const FORBIDDEN_KOTLIN_IO_TOKENS = [
  'java.io.File',
  'java.net.',
  'HttpURLConnection',
  'okhttp3.',
  'retrofit2.',
  'android.database.',
  'SharedPreferences',
  'Room.databaseBuilder',
  'FileInputStream',
  'FileOutputStream'
];

function sanitizeIdent(raw) {
  return String(raw ?? '').replace(/[^a-zA-Z0-9_]/g, '_');
}

function toSnake(raw) {
  return sanitizeIdent(raw)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

function toPascal(raw) {
  return sanitizeIdent(raw)
    .split('_')
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join('');
}

function toCamel(raw) {
  const p = toPascal(raw);
  return p ? p[0].toLowerCase() + p.slice(1) : '';
}

export function kotlinPackageName(spec) {
  const appId = sanitizeIdent(spec.project?.name || 'app')
    .replace(/_+/g, '')
    .toLowerCase() || 'app';
  return `com.example.${appId}`;
}

export function kotlinPackageDir(spec) {
  return kotlinPackageName(spec).replace(/\./g, '/');
}

export function kotlinFilePathFor(mod, spec = null) {
  const pkgPath = spec ? kotlinPackageDir(spec) : 'com/example/app';
  return join('app', 'src', 'main', 'java', pkgPath, `${toPascal(mod.id)}.kt`);
}

function kotlinTestFilePathFor(mod, spec) {
  return join('app', 'src', 'test', 'java', kotlinPackageDir(spec), `${toPascal(mod.id)}Test.kt`);
}

function mapKotlinType(typeExpr, currentModId, typeSetByMod, typeOwners = new Map()) {
  if (!typeExpr) return 'Unit';
  const t = String(typeExpr).trim();

  if (t.startsWith('[') && t.endsWith(']')) {
    return `List<${mapKotlinType(t.slice(1, -1), currentModId, typeSetByMod, typeOwners)}>`;
  }
  const optMatch = t.match(/^Option<(.+)>$/);
  if (optMatch) {
    return `${mapKotlinType(optMatch[1], currentModId, typeSetByMod, typeOwners)}?`;
  }
  if (t.endsWith('?')) {
    return `${mapKotlinType(t.slice(0, -1), currentModId, typeSetByMod, typeOwners)}?`;
  }

  const primitives = {
    str: 'String',
    string: 'String',
    String: 'String',
    bool: 'Boolean',
    Boolean: 'Boolean',
    u8: 'Int',
    u16: 'Int',
    u32: 'Int',
    u64: 'Long',
    i8: 'Int',
    i16: 'Int',
    i32: 'Int',
    i64: 'Long',
    Int: 'Int',
    Long: 'Long',
    f32: 'Float',
    f64: 'Double',
    Float: 'Float',
    Double: 'Double',
    unit: 'Unit',
    Unit: 'Unit',
    '()': 'Unit',
    any: 'Any',
    Any: 'Any'
  };
  if (Object.prototype.hasOwnProperty.call(primitives, t)) {
    return primitives[t];
  }

  if (t.includes('.')) {
    const [, typeName] = t.split('.', 2);
    return toPascal(typeName);
  }
  if (typeSetByMod?.get(currentModId)?.has(t)) return toPascal(t);
  const owner = typeOwners.get(t);
  if (owner && owner !== currentModId) return toPascal(t);
  return toPascal(t);
}

function defaultKotlinExpr(ktType) {
  if (!ktType || ktType === 'Unit') return 'Unit';
  if (ktType.endsWith('?')) return 'null';
  if (ktType === 'String') return '""';
  if (ktType === 'Boolean') return 'false';
  if (ktType === 'Int') return '0';
  if (ktType === 'Long') return '0L';
  if (ktType === 'Float') return '0f';
  if (ktType === 'Double') return '0.0';
  if (ktType.startsWith('List<')) return 'emptyList()';
  return `TODO("Implement ${ktType}")`;
}

function buildTypeMaps(spec) {
  const typeSetByMod = new Map();
  const typeOwners = new Map();
  for (const mod of spec.modules ?? []) {
    const set = new Set();
    for (const t of mod.types ?? []) {
      set.add(t.name);
      set.add(t.id);
      typeOwners.set(t.name, mod.id);
      typeOwners.set(t.id, mod.id);
    }
    typeSetByMod.set(mod.id, set);
  }
  return { typeSetByMod, typeOwners };
}

export function extractKotlinBodies(sourceText) {
  const bodies = new Map();
  if (!sourceText) return bodies;
  const lines = sourceText.split(/\r?\n/);
  let currentId = null;
  let currentLines = [];

  for (const line of lines) {
    if (currentId === null) {
      const m = line.match(BEGIN_RE);
      if (m) {
        currentId = m[2];
        currentLines = [];
      }
    } else {
      const m = line.match(END_RE);
      if (m && m[2] === currentId) {
        bodies.set(currentId, { body: currentLines.join('\n') });
        currentId = null;
        currentLines = [];
      } else {
        currentLines.push(line);
      }
    }
  }
  return bodies;
}

export function renderSettingsGradle(spec) {
  const name = sanitizeIdent(spec.project?.name || 'android-app').replace(/_/g, '-');
  return [
    'pluginManagement {',
    '    repositories {',
    '        google()',
    '        mavenCentral()',
    '        gradlePluginPortal()',
    '    }',
    '}',
    'dependencyResolutionManagement {',
    '    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)',
    '    repositories {',
    '        google()',
    '        mavenCentral()',
    '    }',
    '}',
    `rootProject.name = "${name}"`,
    'include(":app")',
    ''
  ].join('\n');
}

export function renderRootBuildGradle() {
  return [
    'plugins {',
    '    id("com.android.application") version "8.5.2" apply false',
    '    id("org.jetbrains.kotlin.android") version "1.9.24" apply false',
    '}',
    ''
  ].join('\n');
}

export function renderGradleProperties() {
  return [
    'org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8',
    'android.useAndroidX=true',
    'kotlin.code.style=official',
    'android.nonTransitiveRClass=true',
    ''
  ].join('\n');
}

export function renderAppBuildGradle(spec) {
  const pkg = kotlinPackageName(spec);
  const depLines = [
    '    implementation("androidx.core:core-ktx:1.13.1")',
    '    implementation("androidx.appcompat:appcompat:1.7.0")',
    '    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.4")'
  ];
  const seen = new Set([
    'androidx.core:core-ktx',
    'androidx.appcompat:appcompat',
    'androidx.lifecycle:lifecycle-runtime-ktx'
  ]);
  for (const dep of spec.dependencies ?? []) {
    if (!dep?.name || seen.has(dep.name)) continue;
    seen.add(dep.name);
    const ver = dep.tag || dep.version || '1.0.0';
    const conf = dep.test_only ? 'testImplementation' : 'implementation';
    depLines.push(`    ${conf}("${dep.name}:${ver}")`);
  }
  if (!seen.has('junit:junit')) {
    depLines.push('    testImplementation("junit:junit:4.13.2")');
  }

  return [
    'plugins {',
    '    id("com.android.application")',
    '    id("org.jetbrains.kotlin.android")',
    '}',
    '',
    'android {',
    `    namespace = "${pkg}"`,
    '    compileSdk = 34',
    '',
    '    defaultConfig {',
    `        applicationId = "${pkg}"`,
    '        minSdk = 24',
    '        targetSdk = 34',
    '        versionCode = 1',
    '        versionName = "0.1.0"',
    '        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"',
    '    }',
    '',
    '    buildTypes {',
    '        release {',
    '            isMinifyEnabled = false',
    '        }',
    '    }',
    '',
    '    compileOptions {',
    '        sourceCompatibility = JavaVersion.VERSION_17',
    '        targetCompatibility = JavaVersion.VERSION_17',
    '    }',
    '    kotlinOptions {',
    '        jvmTarget = "17"',
    '    }',
    '}',
    '',
    'dependencies {',
    ...depLines,
    '}',
    ''
  ].join('\n');
}

export function renderAndroidManifest(spec) {
  const pkg = kotlinPackageName(spec);
  const label = spec.project?.name || 'BloodApp';
  const needsInternet = (spec.modules ?? []).some((m) =>
    (m.allowed_effects ?? []).some((e) => e.includes('Net') || e.includes('Http'))
  );
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    ...(needsInternet ? ['    <uses-permission android:name="android.permission.INTERNET" />', ''] : []),
    '    <application',
    '        android:allowBackup="true"',
    `        android:label="${label}"`,
    '        android:supportsRtl="true">',
    '        <activity',
    '            android:name=".MainActivity"',
    '            android:exported="true">',
    '            <intent-filter>',
    '                <action android:name="android.intent.action.MAIN" />',
    '                <category android:name="android.intent.category.LAUNCHER" />',
    '            </intent-filter>',
    '        </activity>',
    '    </application>',
    '</manifest>',
    `<!-- package: ${pkg} -->`,
    ''
  ].join('\n');
}

export function renderMainActivityKt(spec) {
  const pkg = kotlinPackageName(spec);
  return [
    `package ${pkg}`,
    '',
    'import android.os.Bundle',
    'import androidx.appcompat.app.AppCompatActivity',
    '',
    'class MainActivity : AppCompatActivity() {',
    '    override fun onCreate(savedInstanceState: Bundle?) {',
    '        super.onCreate(savedInstanceState)',
    '        // Generated by blood-builder — wire your UI or Compose screen here.',
    '    }',
    '}',
    ''
  ].join('\n');
}

export function renderModuleKt(spec, mod, existingBodies = new Map()) {
  const pkg = kotlinPackageName(spec);
  const { typeSetByMod, typeOwners } = buildTypeMaps(spec);
  const isPure = (mod.allowed_effects ?? []).length === 0;
  const purityViolations = [];
  const lines = [
    `package ${pkg}`,
    '',
    `// Generated by blood-builder from module "${mod.id}" (${isPure ? 'pure' : 'effectful'}).`,
    ''
  ];

  // Types (data class / enum class)
  const declaredTypes = new Set();
  for (const t of mod.types ?? []) {
    const ktName = toPascal(t.name);
    if (!ktName || declaredTypes.has(ktName)) continue;
    declaredTypes.add(ktName);
    if (t.doc) lines.push(`/** ${t.doc} */`);
    if (t.kind === 'enum') {
      lines.push(`enum class ${ktName} {`);
      const variants = (t.variants ?? []).map((v) => sanitizeIdent(typeof v === 'string' ? v : v.name).toUpperCase()).filter(Boolean);
      lines.push(variants.length ? variants.map((v) => `    ${v}`).join(',\n') : '    UNKNOWN');
      lines.push('}', '');
    } else {
      const fields = (t.fields ?? []).map((f) => {
        const fName = toCamel(f.name) || 'field';
        const fType = mapKotlinType(f.type, mod.id, typeSetByMod, typeOwners) || 'Any';
        return `    val ${fName}: ${fType}`;
      });
      if (fields.length === 0) {
        lines.push(`class ${ktName}`, '');
      } else {
        lines.push(`data class ${ktName}(`);
        lines.push(fields.join(',\n'));
        lines.push(')', '');
      }
    }
  }

  // Functions
  const usedQids = new Set();
  for (const fn of mod.functions ?? []) {
    const qid = qualifiedFnId(mod.id, fn.id);
    usedQids.add(qid);
    const fnName = toCamel(fn.name || fn.id) || sanitizeIdent(fn.id);
    const params = (fn.params ?? []).map((p, idx) => {
      const pName = toCamel(p.name) || `arg${idx}`;
      const pType = mapKotlinType(p.type, mod.id, typeSetByMod, typeOwners) || 'Any';
      return `${pName}: ${pType}`;
    });
    const retType = mapKotlinType(fn.returns, mod.id, typeSetByMod, typeOwners) || 'Unit';
    if (fn.doc) lines.push(`/** ${fn.doc} */`);
    for (const inv of fn.preconditions ?? []) {
      const n = normalizeInvariant(inv);
      lines.push(`// @requires: ${n.expr ?? n.text ?? ''}`);
    }
    for (const inv of fn.postconditions ?? []) {
      const n = normalizeInvariant(inv);
      lines.push(`// @ensures: ${n.expr ?? n.text ?? ''}`);
    }
    const vis = fn.visibility === 'priv' ? 'private ' : '';
    const retSuffix = retType && retType !== 'Unit' ? `: ${retType}` : '';
    lines.push(`${vis}fun ${fnName}(${params.join(', ')})${retSuffix} {`);
    lines.push(`    // @blood-planner:begin-body:${qid}`);
    const existing = existingBodies.get(qid);
    if (existing) {
      if (existing.body) lines.push(existing.body);
      if (isPure || fn.is_pure) {
        for (const tok of FORBIDDEN_KOTLIN_IO_TOKENS) {
          if (existing.body.includes(tok)) {
            purityViolations.push({
              code: 'kotlin_purity_violation',
              severity: 'error',
              target_id: qid,
              message: `Pure Kotlin function "${qid}" contains forbidden I/O token "${tok}".`
            });
          }
        }
      }
    } else if (retType !== 'Unit') {
      lines.push(`    return ${defaultKotlinExpr(retType)}`);
    } else {
      lines.push('    // TODO: implement');
    }
    lines.push(`    // @blood-planner:end-body:${qid}`);
    lines.push('}', '');
  }

  const orphanedBodies = [];
  for (const qid of existingBodies.keys()) {
    if (!usedQids.has(qid)) orphanedBodies.push(qid);
  }

  return {
    content: lines.join('\n').trimEnd() + '\n',
    purityViolations,
    orphanedBodies
  };
}

function renderModuleTestKt(spec, mod) {
  const pkg = kotlinPackageName(spec);
  const cls = `${toPascal(mod.id)}Test`;
  return [
    `package ${pkg}`,
    '',
    'import org.junit.Assert.assertTrue',
    'import org.junit.Test',
    '',
    `class ${cls} {`,
    '    @Test',
    '    fun moduleCompiles() {',
    '        assertTrue(true)',
    '    }',
    '}',
    ''
  ].join('\n');
}

export function generateKotlinCode(spec, outDir, options = {}, sharedHelpers = {}) {
  const targetRoot = resolve(outDir);
  mkdirSync(targetRoot, { recursive: true });
  const files = [];
  const orphanedBodies = [];
  const purityViolations = [];

  const writeIfMissing = (relPath, content, kind) => {
    const absPath = join(targetRoot, relPath);
    if (existsSync(absPath)) return;
    if (!options.dryRun) {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, content, 'utf8');
    }
    files.push({ path: absPath, relative_path: relPath, kind, bytes: Buffer.byteLength(content) });
  };

  if (options.emitPackage !== false) {
    const writeAlways = (relPath, content, kind) => {
      const absPath = join(targetRoot, relPath);
      if (!options.dryRun) {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
      }
      files.push({ path: absPath, relative_path: relPath, kind, bytes: Buffer.byteLength(content) });
    };
    writeAlways('settings.gradle.kts', renderSettingsGradle(spec), 'manifest');
    writeAlways('build.gradle.kts', renderRootBuildGradle(), 'manifest');
    writeAlways('gradle.properties', renderGradleProperties(), 'manifest');
    writeAlways('app/build.gradle.kts', renderAppBuildGradle(spec), 'manifest');
    writeAlways('app/src/main/AndroidManifest.xml', renderAndroidManifest(spec), 'manifest');
    writeIfMissing(join('app', 'src', 'main', 'java', kotlinPackageDir(spec), 'MainActivity.kt'), renderMainActivityKt(spec), 'entry');
  }

  if (sharedHelpers.renderSqlMigration) {
    const migrationSql = sharedHelpers.renderSqlMigration(spec);
    if (migrationSql) {
      const relMig = join(spec.project?.database?.migrations_dir ?? 'migrations', '0001_init.sql');
      const absMig = join(targetRoot, relMig);
      if (!options.dryRun) {
        mkdirSync(dirname(absMig), { recursive: true });
        writeFileSync(absMig, migrationSql, 'utf8');
      }
      files.push({ path: absMig, relative_path: relMig, kind: 'migration', bytes: Buffer.byteLength(migrationSql) });
    }
  }

  for (const mod of spec.modules ?? []) {
    const relPath = kotlinFilePathFor(mod, spec);
    const absPath = join(targetRoot, relPath);
    const existingText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
    const existingBodies = extractKotlinBodies(existingText);
    const rendered = renderModuleKt(spec, mod, existingBodies);
    if (!options.dryRun) {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, rendered.content, 'utf8');
    }
    files.push({
      path: absPath,
      relative_path: relPath,
      kind: 'module',
      language: 'kotlin',
      module_id: mod.id,
      preserved_bodies: existingBodies.size,
      bytes: Buffer.byteLength(rendered.content)
    });
    orphanedBodies.push(...rendered.orphanedBodies);
    purityViolations.push(...rendered.purityViolations);

    writeIfMissing(kotlinTestFilePathFor(mod, spec), renderModuleTestKt(spec, mod), 'tests');
  }

  return {
    out_dir: targetRoot,
    language: 'kotlin',
    files,
    signature_changes: [],
    orphaned_bodies: orphanedBodies,
    purity_violations: purityViolations
  };
}

export function readKotlinFunctionBody(spec, outDir, fnId) {
  for (const mod of spec.modules ?? []) {
    for (const fn of mod.functions ?? []) {
      const qid = qualifiedFnId(mod.id, fn.id);
      if (qid === fnId || fn.id === fnId) {
        const absPath = join(resolve(outDir), kotlinFilePathFor(mod, spec));
        if (!existsSync(absPath)) {
          return { found: false, file: absPath, qid, body: null };
        }
        const bodies = extractKotlinBodies(readFileSync(absPath, 'utf8'));
        const entry = bodies.get(qid);
        return { found: entry !== undefined, file: absPath, qid, body: entry?.body ?? null };
      }
    }
  }
  return { found: false, file: null, qid: fnId, body: null };
}
