import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { stringifySorted } from './canonical.mjs';

const LEASES_FILE = '.ast-leases.json';
const AUDIT_FILE = '.ast-audit.jsonl';
const SECRETS_FILE = '.ast-secrets.env';

export function leasesPathFor(specPath) {
  return join(dirname(resolve(specPath)), LEASES_FILE);
}

export function auditPathFor(specPath) {
  return join(dirname(resolve(specPath)), AUDIT_FILE);
}

export function secretsPathFor(specPath) {
  return join(dirname(resolve(specPath)), SECRETS_FILE);
}

/**
 * Append a structured audit log entry (never throws to callers).
 */
export function appendAudit(specPath, entry) {
  try {
    const p = auditPathFor(specPath);
    mkdirSync(dirname(p), { recursive: true });
    const record = {
      timestamp: new Date().toISOString(),
      ...entry
    };
    appendFileSync(p, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  } catch {
    return null;
  }
}

export function readAuditLog(specPath, limit = 100) {
  const p = auditPathFor(specPath);
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
  return lines
    .slice(-Math.max(1, limit))
    .reverse()
    .map((l) => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
}

function loadActiveLeases(specPath) {
  const p = leasesPathFor(specPath);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    const now = Date.now();
    const active = {};
    for (const [fnId, lease] of Object.entries(parsed?.leases ?? {})) {
      if (lease && Number(lease.expires_at_ms) > now) {
        active[fnId] = lease;
      }
    }
    return active;
  } catch {
    return {};
  }
}

function saveLeases(specPath, leases) {
  const p = leasesPathFor(specPath);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, stringifySorted({ leases }), 'utf8');
}

export function listLeases(specPath) {
  return loadActiveLeases(specPath);
}

/**
 * Acquire or renew a short-TTL lease on a function hole so parallel swarm
 * workers do not overwrite each other inside the same marker region.
 */
export function acquireLease(specPath, fnId, owner, ttlSeconds = 300) {
  const leases = loadActiveLeases(specPath);
  const existing = leases[fnId];
  const now = Date.now();
  if (existing && existing.owner !== owner && Number(existing.expires_at_ms) > now) {
    return {
      ok: false,
      conflict: true,
      fn_id: fnId,
      holder: existing.owner,
      expires_at: existing.expires_at,
      reason: `Hole "${fnId}" is currently leased by "${existing.owner}" until ${existing.expires_at}.`
    };
  }
  const ttlMs = Math.max(10, Math.min(3600, Number(ttlSeconds) || 300)) * 1000;
  const lease = {
    fn_id: fnId,
    owner,
    acquired_at: existing?.owner === owner ? existing.acquired_at : new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString(),
    expires_at_ms: now + ttlMs
  };
  leases[fnId] = lease;
  saveLeases(specPath, leases);
  appendAudit(specPath, { action: 'lease_acquire', author: owner, target: fnId, ttl_s: ttlMs / 1000 });
  return { ok: true, lease };
}

export function releaseLease(specPath, fnId, owner, force = false) {
  const leases = loadActiveLeases(specPath);
  const existing = leases[fnId];
  if (!existing) {
    return { ok: true, released: false };
  }
  if (!force && existing.owner !== owner) {
    return {
      ok: false,
      conflict: true,
      holder: existing.owner,
      reason: `Cannot release lease held by "${existing.owner}".`
    };
  }
  delete leases[fnId];
  saveLeases(specPath, leases);
  appendAudit(specPath, { action: 'lease_release', author: owner, target: fnId });
  return { ok: true, released: true };
}

/**
 * Secrets manager (.ast-secrets.env with 0600 permissions, never committed to Git).
 */
export function ensureSecretsFile(specPath, defaults = {}) {
  const p = secretsPathFor(specPath);
  const existing = readSecrets(specPath);
  let changed = !existsSync(p);
  for (const [k, v] of Object.entries(defaults)) {
    if (!(k in existing)) {
      existing[k] = String(v);
      changed = true;
    }
  }
  if (changed) {
    writeSecrets(specPath, existing);
  }
  return p;
}

export function readSecrets(specPath) {
  const p = secretsPathFor(specPath);
  if (!existsSync(p)) return {};
  const out = {};
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return out;
}

export function writeSecrets(specPath, kv) {
  const p = secretsPathFor(specPath);
  mkdirSync(dirname(p), { recursive: true });
  const lines = [
    '# Untracked runtime secrets for deployed Blood app (mode 0600). Do NOT commit to Git.',
    ...Object.keys(kv).sort().map((k) => `${k}=${String(kv[k]).replace(/\r?\n/g, '')}`)
  ];
  writeFileSync(p, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(p, 0o600); } catch { /* ignore on non-posix */ }
  return p;
}

/**
 * Constant-time bearer token check for remote VPS access (--token / BLOOD_PLANNER_TOKEN).
 */
export function verifyBearerToken(req, url, expectedToken) {
  if (!expectedToken) return true;
  const authHeader = String(req.headers?.authorization ?? '');
  let supplied = '';
  if (authHeader.startsWith('Bearer ')) {
    supplied = authHeader.slice(7).trim();
  } else if (url?.searchParams?.get('token')) {
    // Allows EventSource/browser SSE clients to pass ?token=... when headers aren't customizable
    supplied = url.searchParams.get('token');
  }
  if (!supplied) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
