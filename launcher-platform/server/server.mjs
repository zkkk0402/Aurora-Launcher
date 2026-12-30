// SPDX-FileCopyrightText: 2026 Aurora Launcher Platform contributors
// SPDX-License-Identifier: MIT
//
// Aurora 星轨更新平台 —— zero-dependency Node.js backend.
// Node 24: node:http + node:sqlite + node:crypto.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BLOB_DIR = path.join(DATA_DIR, 'blobs');
const SYNC_BLOB_DIR = process.env.AURORA_SYNC_BLOB_DIR || path.join(DATA_DIR, 'sync-blobs');
const KEYS_DIR = path.join(DATA_DIR, 'keys');
const ADMIN_DIR = path.join(ROOT_DIR, 'admin');
const LAUNCHER_DIR = DATA_DIR;
const DB_PATH = process.env.AURORA_DB_PATH || path.join(DATA_DIR, 'aurora.db');
const HOST = process.env.AURORA_HOST || '127.0.0.1';
const PORT = Number(process.env.AURORA_PORT || 8787);
const PUBLIC_URL = (process.env.AURORA_PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const VERSION = '0.4.0';
const DEFAULT_ADMIN_EMAIL = process.env.AURORA_ADMIN_EMAIL || 'admin@aurora.local';
const DEFAULT_ADMIN_PASSWORD = process.env.AURORA_ADMIN_PASSWORD || 'AuroraAdmin!2026';
const SYSTEM_ACTOR = { id: 'system', email: 'system@aurora.local' };
const SYNC_MAX_UPLOAD_BYTES = Number(process.env.AURORA_SYNC_MAX_UPLOAD_BYTES || 512 * 1024 * 1024);

for (const dir of [DATA_DIR, BLOB_DIR, SYNC_BLOB_DIR, KEYS_DIR, path.join(DATA_DIR, 'tmp')]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ───────────────────────────── HTTP / errors / tiny helpers ─────────────────────────────

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const nowIso = () => new Date().toISOString();
const plusMs = (ms) => new Date(Date.now() + ms).toISOString();
const newId = () => crypto.randomUUID();
const sha256Hex = (input) => crypto.createHash('sha256').update(input).digest('hex');
const randomToken = (prefix) => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA_RE = /^[a-f0-9]{64}$/;
const LOGICAL_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SAFE_PATH_RE = /^(?!\/)(?!.*\/\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*(?:^|\/)[^/]*[. ](?:\/|$))[^/\\:*?"<>|\u0000-\u001F]+(?:\/[^/\\:*?"<>|\u0000-\u001F]+)*$/;
const SAFE_FILENAME_RE = /^[^/\\:*?"<>|\u0000-\u001F]+$/;
const SEMVER_RE = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function jcs(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JCS: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => jcs(v)).join(',')}]`;
  if (typeof value === 'object') {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${jcs(value[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`JCS: unsupported value ${typeof value}`);
}

function parseJsonField(text, fallback) {
  if (text === null || text === undefined || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function parseIsoOrNull(value, field) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(422, 'VALIDATION_ERROR', `${field} 必须是 ISO 时间字符串`);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new HttpError(422, 'VALIDATION_ERROR', `${field} 不是合法时间`);
  return new Date(ms).toISOString();
}

function requireString(value, field, min = 1, max = 100000) {
  if (typeof value !== 'string') throw new HttpError(422, 'VALIDATION_ERROR', `${field} 必须是字符串`);
  const s = value;
  if (s.length < min || s.length > max) throw new HttpError(422, 'VALIDATION_ERROR', `${field} 长度需在 ${min}..${max}`);
  return s;
}

function optionalString(value, field, max = 100000) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new HttpError(422, 'VALIDATION_ERROR', `${field} 必须是字符串`);
  if (value.length > max) throw new HttpError(422, 'VALIDATION_ERROR', `${field} 超过最大长度 ${max}`);
  return value;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validatePath(value, field = 'path') {
  if (typeof value !== 'string' || value.length < 1 || value.length > 240 || !SAFE_PATH_RE.test(value)) {
    throw new HttpError(422, 'VALIDATION_ERROR', `${field} 不是安全的相对路径`);
  }
  return value;
}

// ───────────────────────────── crypto keys / signing ─────────────────────────────

function readOrCreatePrivateKey(file) {
  if (fs.existsSync(file)) return crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  return privateKey;
}

function publicRawFromPrivate(privateKey) {
  const publicKey = crypto.createPublicKey(privateKey);
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32);
}

const rootPrivateKey = readOrCreatePrivateKey(path.join(KEYS_DIR, 'root.private.pem'));
const releasePrivateKey = readOrCreatePrivateKey(path.join(KEYS_DIR, 'release.private.pem'));
const rootPublicRaw = publicRawFromPrivate(rootPrivateKey);
const releasePublicRaw = publicRawFromPrivate(releasePrivateKey);

const KEYRING_BASE_PATH = path.join(KEYS_DIR, 'keyring.base.json');
let keyringBase;
if (fs.existsSync(KEYRING_BASE_PATH)) {
  keyringBase = JSON.parse(fs.readFileSync(KEYRING_BASE_PATH, 'utf8'));
} else {
  keyringBase = {
    schemaVersion: '1.0',
    keyId: 'release-2026-01',
    alg: 'Ed25519',
    rootKeyId: 'root-2026-01',
    rootPublicKey: rootPublicRaw.toString('base64url'),
    releasePublicKey: releasePublicRaw.toString('base64url'),
    notBefore: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    notAfter: new Date(Date.now() + 2 * 365 * 24 * 3600 * 1000).toISOString(),
  };
  fs.writeFileSync(KEYRING_BASE_PATH, JSON.stringify(keyringBase, null, 2));
}

function signObject(obj, privateKey) {
  const digest = crypto.createHash('sha256').update(jcs(obj), 'utf8').digest();
  return crypto.sign(null, digest, privateKey).toString('base64url');
}

const keyringEnvelope = { ...keyringBase, rootSignature: signObject(keyringBase, rootPrivateKey) };
// Defensive self-check on every boot: a broken signing setup must never silently serve.
{
  const ok = crypto.verify(
    null,
    crypto.createHash('sha256').update(jcs(keyringBase), 'utf8').digest(),
    crypto.createPublicKey(rootPrivateKey),
    Buffer.from(keyringEnvelope.rootSignature, 'base64url'),
  );
  if (!ok) throw new Error('keyring self-verification failed');
}

function ensureLauncherTrustFile() {
  fs.mkdirSync(LAUNCHER_DIR, { recursive: true });
  const trust = { rootKeyId: keyringBase.rootKeyId, rootPublicKey: keyringBase.rootPublicKey };
  const file = path.join(LAUNCHER_DIR, 'trust.json');
  const body = JSON.stringify(trust, null, 2) + '\n';
  let old = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch { /* first run */ }
  if (old !== body) fs.writeFileSync(file, body);
}
ensureLauncherTrustFile();

const TICKET_SECRET_PATH = path.join(KEYS_DIR, 'ticket-secret.txt');
let ticketSecret;
if (fs.existsSync(TICKET_SECRET_PATH)) {
  ticketSecret = fs.readFileSync(TICKET_SECRET_PATH, 'utf8').trim();
} else {
  ticketSecret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TICKET_SECRET_PATH, ticketSecret + '\n');
}

// ───────────────────────────── SQLite schema ─────────────────────────────

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admins (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    admin_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channels (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    active_release_id TEXT,
    previous_release_id TEXT,
    poll_interval_seconds INTEGER NOT NULL DEFAULT 60,
    offline_grace_seconds INTEGER NOT NULL DEFAULT 0,
    extra_file_policy TEXT NOT NULL DEFAULT 'quarantine',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS managed_files (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    logical_id TEXT,
    name TEXT,
    version TEXT,
    filename TEXT,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS releases (
    id TEXT PRIMARY KEY,
    channel_code TEXT NOT NULL,
    release_version TEXT NOT NULL,
    title TEXT NOT NULL,
    changelog_md TEXT NOT NULL DEFAULT '',
    update_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    rollout_percent INTEGER NOT NULL DEFAULT 100,
    rollout_include_json TEXT NOT NULL DEFAULT '[]',
    files_json TEXT NOT NULL DEFAULT '[]',
    revision INTEGER,
    previous_revision INTEGER,
    manifest_id TEXT,
    manifest_sha256 TEXT,
    generated_at TEXT,
    expires_at TEXT,
    manifest_json TEXT,
    rollback_of TEXT,
    reason TEXT,
    publish_at TEXT,
    published_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    failure_reason TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_channel_revision ON releases(channel_code, revision);
  CREATE INDEX IF NOT EXISTS idx_releases_channel_created ON releases(channel_code, created_at);

  CREATE TABLE IF NOT EXISTS announcements (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body_html TEXT NOT NULL DEFAULT '',
    severity TEXT NOT NULL DEFAULT 'info',
    pinned INTEGER NOT NULL DEFAULT 0,
    pinned_order INTEGER NOT NULL DEFAULT 0,
    popup INTEGER NOT NULL DEFAULT 0,
    target_channels_json TEXT NOT NULL DEFAULT '[]',
    target_versions_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'draft',
    publish_at TEXT,
    expire_at TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    published_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS announcement_reads (
    announcement_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (announcement_id, installation_id)
  );

  CREATE TABLE IF NOT EXISTS installations (
    id TEXT PRIMARY KEY,
    launcher_version TEXT NOT NULL DEFAULT '',
    os TEXT NOT NULL DEFAULT '',
    arch TEXT NOT NULL DEFAULT '',
    locale TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_seen_at TEXT
  );

  CREATE TABLE IF NOT EXISTS installation_tokens (
    id TEXT PRIMARY KEY,
    installation_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_install_tokens_install ON installation_tokens(installation_id, kind);

  CREATE TABLE IF NOT EXISTS preflight_reports (
    id TEXT PRIMARY KEY,
    installation_id TEXT NOT NULL,
    channel_code TEXT NOT NULL,
    manifest_revision INTEGER,
    manifest_sha256 TEXT,
    result TEXT NOT NULL,
    reason_code TEXT,
    launcher_version TEXT,
    os TEXT,
    arch TEXT,
    summary_json TEXT NOT NULL DEFAULT '{}',
    mismatches_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reports_created ON preflight_reports(created_at);

  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_id TEXT,
    actor_email TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    ip_address TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    channel_code TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_assets (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('mod','texture')),
    filename TEXT NOT NULL COLLATE NOCASE,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    uploaded_by TEXT,
    UNIQUE(kind, filename)
  );
  CREATE INDEX IF NOT EXISTS idx_sync_assets_kind ON sync_assets(kind, filename);

  CREATE TABLE IF NOT EXISTS sync_state (
    kind TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0,
    snapshot_hash TEXT NOT NULL DEFAULT '',
    updated_at TEXT,
    updated_by TEXT
  );

  CREATE TABLE IF NOT EXISTS sync_snapshot_files (
    kind TEXT NOT NULL,
    filename TEXT NOT NULL COLLATE NOCASE,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    asset_id TEXT NOT NULL,
    PRIMARY KEY (kind, filename)
  );
  INSERT OR IGNORE INTO sync_state(kind, revision, snapshot_hash) VALUES ('mod', 0, ''), ('texture', 0, ''), ('bundles', 0, ''), ('servers', 0, '');

  CREATE TABLE IF NOT EXISTS sync_bundles (
    key TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    target_dir TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    entry_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    uploaded_by TEXT
  );

  CREATE TABLE IF NOT EXISTS sync_bundle_snapshot (
    key TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    target_dir TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    entry_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    uploaded_by TEXT
  );
`);

// ───────────────────────────── DB row mappers ─────────────────────────────

const boolInt = (v) => (v ? 1 : 0);
const asBool = (v) => Boolean(v);

function adminFromRow(row) {
  return row ? { id: row.id, email: row.email, displayName: row.display_name, createdAt: row.created_at } : null;
}

function fileFromRow(row) {
  if (!row) return null;
  const f = {
    id: row.id, path: row.path, kind: row.kind, source: row.source,
    sha256: row.sha256, size: Number(row.size), updatedAt: row.updated_at,
  };
  if (row.logical_id) f.logicalId = row.logical_id;
  if (row.name) f.name = row.name;
  if (row.version) f.version = row.version;
  if (row.filename) f.filename = row.filename;
  return f;
}

function releaseFromRow(row) {
  if (!row) return null;
  let fileCount = 0;
  let totalBytes = 0;
  try {
    const files = JSON.parse(row.files_json || '[]');
    fileCount = files.length;
    totalBytes = files.reduce((n, f) => n + Number(f.size || 0), 0);
  } catch { /* ignore */ }
  return {
    id: row.id,
    channelCode: row.channel_code,
    releaseVersion: row.release_version,
    title: row.title,
    changelogMd: row.changelog_md,
    updateType: row.update_type,
    status: row.status,
    rolloutPercent: Number(row.rollout_percent),
    rolloutInclude: parseJsonField(row.rollout_include_json, []),
    revision: row.revision === null || row.revision === undefined ? null : Number(row.revision),
    previousRevision: row.previous_revision === null || row.previous_revision === undefined ? null : Number(row.previous_revision),
    manifestId: row.manifest_id || null,
    manifestSha256: row.manifest_sha256 || null,
    rollbackOf: row.rollback_of || null,
    reason: row.reason || null,
    publishAt: row.publish_at || null,
    publishedAt: row.published_at || null,
    createdBy: row.created_by || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    fileCount,
    totalBytes,
  };
}

function releaseInternal(row) {
  return { ...releaseFromRow(row), files: parseJsonField(row.files_json, []), envelope: parseJsonField(row.manifest_json, null) };
}

function releaseSummary(row) {
  if (!row) return null;
  return {
    id: row.id, channelCode: row.channel_code, releaseVersion: row.release_version,
    title: row.title, status: row.status, updateType: row.update_type,
    revision: row.revision === null || row.revision === undefined ? null : Number(row.revision),
    rolloutPercent: Number(row.rollout_percent), publishedAt: row.published_at || null,
  };
}

function channelFromRow(row) {
  if (!row) return null;
  const active = row.active_release_id ? db.prepare('SELECT * FROM releases WHERE id = ?').get(row.active_release_id) : null;
  const previous = row.previous_release_id ? db.prepare('SELECT * FROM releases WHERE id = ?').get(row.previous_release_id) : null;
  return {
    code: row.code, name: row.name, description: row.description,
    enabled: asBool(row.enabled),
    activeReleaseId: row.active_release_id || null,
    previousReleaseId: row.previous_release_id || null,
    pollIntervalSeconds: Number(row.poll_interval_seconds),
    offlineGraceSeconds: Number(row.offline_grace_seconds),
    extraFilePolicy: row.extra_file_policy,
    activeRelease: releaseSummary(active),
    previousRelease: releaseSummary(previous),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function announcementFromRow(row) {
  if (!row) return null;
  return {
    id: row.id, title: row.title, bodyHtml: row.body_html, severity: row.severity,
    pinned: asBool(row.pinned), pinnedOrder: Number(row.pinned_order), popup: asBool(row.popup),
    targetChannels: parseJsonField(row.target_channels_json, []),
    targetVersions: parseJsonField(row.target_versions_json, []),
    status: row.status, publishAt: row.publish_at || null, expireAt: row.expire_at || null,
    revision: Number(row.revision), publishedAt: row.published_at || null,
    createdBy: row.created_by || null, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function auditFromRow(row) {
  if (!row) return null;
  return {
    id: row.id, actorId: row.actor_id || null, actorEmail: row.actor_email || null,
    action: row.action, targetType: row.target_type || null, targetId: row.target_id || null,
    summary: row.summary || '', createdAt: row.created_at,
  };
}

function reportFromRow(row) {
  if (!row) return null;
  return {
    id: row.id, installationId: row.installation_id, channelCode: row.channel_code,
    manifestRevision: row.manifest_revision === null || row.manifest_revision === undefined ? null : Number(row.manifest_revision),
    manifestSha256: row.manifest_sha256 || null, result: row.result, reasonCode: row.reason_code || null,
    launcherVersion: row.launcher_version || null, os: row.os || null, arch: row.arch || null,
    summary: parseJsonField(row.summary_json, {}), mismatches: parseJsonField(row.mismatches_json, []),
    createdAt: row.created_at,
  };
}

// ───────────────────────────── small DB helpers ─────────────────────────────

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

function audit(actor, action, targetType, targetId, summary, metadata = {}, ip = null) {
  db.prepare(`INSERT INTO audit_logs(id,actor_id,actor_email,action,target_type,target_id,summary,metadata_json,ip_address,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    newId(), actor?.id || null, actor?.email || null, action, targetType || null, targetId || null,
    String(summary || '').slice(0, 500), JSON.stringify(metadata || {}), ip || null, nowIso(),
  );
}

function emitEvent(type, channelCode, payload = {}) {
  db.prepare('INSERT INTO events(type, channel_code, payload_json, created_at) VALUES (?,?,?,?)')
    .run(type, channelCode || null, JSON.stringify(payload), nowIso());
}

function getChannelRow(code) {
  return db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
}

function getReleaseRow(id) {
  return db.prepare('SELECT * FROM releases WHERE id = ?').get(id);
}

function getAnnouncementRow(id) {
  return db.prepare('SELECT * FROM announcements WHERE id = ?').get(id);
}

function blobPathFor(sha) {
  return path.join(BLOB_DIR, sha);
}

function writeBlob(buffer) {
  const sha = sha256Hex(buffer);
  const dest = blobPathFor(sha);
  if (!fs.existsSync(dest)) {
    const tmp = path.join(DATA_DIR, 'tmp', `blob-${sha}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, buffer);
    try { fs.renameSync(tmp, dest); } catch (err) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw err; }
  }
  return { sha256: sha, size: buffer.length };
}

function getPublicKeyring() {
  return keyringEnvelope;
}

// ───────────────────────────── password / session helpers ─────────────────────────────

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, stored) {
  try {
    const [scheme, salt, expectedHex] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !expectedHex) return false;
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

function bearerToken(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

function createAdminSession(adminId) {
  const token = randomToken('adm_');
  const expiresAt = plusMs(12 * 3600 * 1000);
  db.prepare('INSERT INTO sessions(id,admin_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)')
    .run(newId(), adminId, sha256Hex(token), expiresAt, nowIso());
  return { token, expiresAt };
}

function requireAdmin(req) {
  const token = bearerToken(req);
  if (!token) throw new HttpError(401, 'UNAUTHENTICATED', '请先登录管理后台');
  const row = db.prepare(`SELECT s.*, a.id AS a_id, a.email AS a_email, a.display_name AS a_display_name, a.created_at AS a_created_at
                          FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = ?`).get(sha256Hex(token));
  if (!row || row.revoked_at || row.expires_at <= nowIso()) throw new HttpError(401, 'INVALID_TOKEN', '登录已过期，请重新登录');
  return adminFromRow({ id: row.a_id, email: row.a_email, display_name: row.a_display_name, created_at: row.a_created_at });
}

function loginAdmin(body, ip) {
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password) throw new HttpError(422, 'VALIDATION_ERROR', '请输入邮箱和密码');
  const row = db.prepare('SELECT * FROM admins WHERE lower(email) = ?').get(email);
  if (!row || !verifyPassword(password, row.password_hash)) throw new HttpError(401, 'INVALID_CREDENTIALS', '邮箱或密码错误');
  const { token, expiresAt } = createAdminSession(row.id);
  audit(adminFromRow(row), 'login_success', 'admin', row.id, '管理员登录', {}, ip);
  return { token, expiresAt, admin: { id: row.id, email: row.email, displayName: row.display_name } };
}

function logoutAdmin(req) {
  const token = bearerToken(req);
  if (token) db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(nowIso(), sha256Hex(token));
  return { ok: true };
}

function issueInstallationTokens(installationId, { revokeRefresh = true } = {}) {
  const now = nowIso();
  if (revokeRefresh) {
    db.prepare("UPDATE installation_tokens SET revoked_at = ? WHERE installation_id = ? AND kind = 'refresh' AND revoked_at IS NULL")
      .run(now, installationId);
  }
  const accessToken = randomToken('atl_');
  const refreshToken = randomToken('atr_');
  const accessExpiresAt = plusMs(2 * 3600 * 1000);
  const refreshExpiresAt = plusMs(30 * 24 * 3600 * 1000);
  const insert = db.prepare('INSERT INTO installation_tokens(id,installation_id,token_hash,kind,expires_at,created_at) VALUES (?,?,?,?,?,?)');
  insert.run(newId(), installationId, sha256Hex(accessToken), 'access', accessExpiresAt, now);
  insert.run(newId(), installationId, sha256Hex(refreshToken), 'refresh', refreshExpiresAt, now);
  return { installationId, accessToken, refreshToken, accessExpiresAt, refreshExpiresAt };
}

function registerInstallation(body) {
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const id = requireString(body.installationId, 'installationId', 36, 36).toLowerCase();
  if (!UUID_RE.test(id)) throw new HttpError(422, 'VALIDATION_ERROR', 'installationId 必须是 UUID');
  const launcherVersion = requireString(body.launcherVersion ?? 'unknown', 'launcherVersion', 1, 64);
  const os = requireString(body.os ?? 'unknown', 'os', 1, 32);
  const arch = requireString(body.arch ?? 'unknown', 'arch', 1, 32);
  const locale = optionalString(body.locale, 'locale', 32) || 'zh-CN';
  const now = nowIso();
  const existing = db.prepare('SELECT id FROM installations WHERE id = ?').get(id);
  if (existing) {
    db.prepare('UPDATE installations SET launcher_version=?, os=?, arch=?, locale=?, updated_at=?, last_seen_at=? WHERE id=?')
      .run(launcherVersion, os, arch, locale, now, now, id);
  } else {
    db.prepare('INSERT INTO installations(id,launcher_version,os,arch,locale,created_at,updated_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, launcherVersion, os, arch, locale, now, now, now);
  }
  return issueInstallationTokens(id);
}

function refreshInstallation(body) {
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const id = String(body.installationId || '').toLowerCase();
  const refreshToken = String(body.refreshToken || '');
  if (!UUID_RE.test(id) || refreshToken.length < 20) throw new HttpError(401, 'INVALID_REFRESH', '刷新凭据无效');
  const now = nowIso();
  const row = db.prepare("SELECT * FROM installation_tokens WHERE installation_id = ? AND token_hash = ? AND kind = 'refresh'").get(id, sha256Hex(refreshToken));
  if (!row || row.revoked_at || row.expires_at <= now) throw new HttpError(401, 'INVALID_REFRESH', '刷新凭据无效或已过期');
  db.prepare('UPDATE installation_tokens SET revoked_at = ? WHERE id = ?').run(now, row.id);
  return issueInstallationTokens(id, { revokeRefresh: false });
}

function requireInstallation(req) {
  const token = bearerToken(req);
  if (!token) throw new HttpError(401, 'UNAUTHENTICATED', '缺少启动器访问令牌');
  const now = nowIso();
  const row = db.prepare(`SELECT t.installation_id AS installation_id, t.expires_at AS token_expires_at,
                                 i.id AS i_id, i.launcher_version, i.os, i.arch, i.locale, i.created_at, i.updated_at
                          FROM installation_tokens t JOIN installations i ON i.id = t.installation_id
                          WHERE t.token_hash = ? AND t.kind = 'access'`).get(sha256Hex(token));
  if (!row || row.token_expires_at <= now) throw new HttpError(401, 'INVALID_TOKEN', '访问令牌无效或已过期');
  return {
    id: row.i_id, launcherVersion: row.launcher_version, os: row.os, arch: row.arch, locale: row.locale,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

// ───────────────────────────── managed files ─────────────────────────────

const FILE_KINDS = new Set(['mod', 'resource_pack', 'config', 'bundle_file']);
const FILE_SOURCES = new Set(['mod', 'resource_pack', 'full_bundle']);

function allowedSourceForKind(kind, source) {
  if (kind === 'mod') return source === 'mod' || source === 'full_bundle';
  if (kind === 'resource_pack') return source === 'resource_pack' || source === 'full_bundle';
  if (kind === 'config' || kind === 'bundle_file') return source === 'full_bundle';
  return false;
}

function defaultSourceForKind(kind) {
  if (kind === 'mod') return 'mod';
  if (kind === 'resource_pack') return 'resource_pack';
  return 'full_bundle';
}

function validateFileMetadata(input) {
  const kind = input.kind;
  if (!FILE_KINDS.has(kind)) throw new HttpError(422, 'VALIDATION_ERROR', 'kind 不合法');
  const source = input.source || defaultSourceForKind(kind);
  if (!FILE_SOURCES.has(source) || !allowedSourceForKind(kind, source)) throw new HttpError(422, 'VALIDATION_ERROR', 'kind 与 source 的组合不合法');
  const out = { kind, source };
  if (input.logicalId !== undefined && input.logicalId !== null && input.logicalId !== '') {
    if (typeof input.logicalId !== 'string' || !LOGICAL_RE.test(input.logicalId)) throw new HttpError(422, 'VALIDATION_ERROR', 'logicalId 不合法');
    out.logicalId = input.logicalId;
  }
  if (input.name !== undefined && input.name !== null && input.name !== '') {
    out.name = requireString(input.name, 'name', 1, 120);
  }
  if (input.version !== undefined && input.version !== null && input.version !== '') {
    out.version = requireString(input.version, 'version', 1, 64);
  }
  if (kind === 'mod' || kind === 'resource_pack') {
    if (!out.logicalId || !out.name || !out.version) throw new HttpError(422, 'VALIDATION_ERROR', 'mod/resource_pack 必须填写 logicalId、name、version');
  }
  if (input.filename !== undefined && input.filename !== null && input.filename !== '') {
    if (typeof input.filename !== 'string' || input.filename.length > 240 || !SAFE_FILENAME_RE.test(input.filename)) throw new HttpError(422, 'VALIDATION_ERROR', 'filename 不合法');
    out.filename = input.filename;
  }
  return out;
}

function decodeBase64Strict(raw) {
  if (typeof raw !== 'string') throw new HttpError(422, 'VALIDATION_ERROR', 'contentBase64 必须是 base64 字符串');
  const clean = raw.replace(/\s+/g, '');
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new HttpError(422, 'VALIDATION_ERROR', 'contentBase64 不是合法 base64');
  const buf = Buffer.from(clean, 'base64');
  if (buf.length > 64 * 1024 * 1024) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '单个文件不能超过 64 MiB');
  return buf;
}

function uploadManagedFile(body, admin, ip) {
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const filePath = validatePath(body.path);
  const meta = validateFileMetadata(body);
  const buffer = decodeBase64Strict(body.contentBase64 ?? '');
  const { sha256, size } = writeBlob(buffer);
  const now = nowIso();
  const existing = db.prepare('SELECT * FROM managed_files WHERE path = ?').get(filePath);
  let id;
  let created;
  if (existing) {
    id = existing.id; created = false;
    db.prepare(`UPDATE managed_files SET kind=?, source=?, logical_id=?, name=?, version=?, filename=?, sha256=?, size=?, updated_at=? WHERE id=?`)
      .run(meta.kind, meta.source, meta.logicalId || null, meta.name || null, meta.version || null, meta.filename || null, sha256, size, now, id);
  } else {
    id = newId(); created = true;
    db.prepare(`INSERT INTO managed_files(id,path,kind,source,logical_id,name,version,filename,sha256,size,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, filePath, meta.kind, meta.source, meta.logicalId || null, meta.name || null, meta.version || null, meta.filename || null, sha256, size, now);
  }
  const file = fileFromRow(db.prepare('SELECT * FROM managed_files WHERE id = ?').get(id));
  audit(admin, 'file.upload', 'file', id, `${created ? '上传' : '更新'}文件 ${filePath}`, { path: filePath, sha256, size, kind: meta.kind }, ip);
  return { file, created };
}

function listManagedFiles() {
  return db.prepare('SELECT * FROM managed_files ORDER BY path').all().map(fileFromRow);
}

function deleteManagedFile(id, admin, ip) {
  const row = db.prepare('SELECT * FROM managed_files WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '文件不存在');
  db.prepare('DELETE FROM managed_files WHERE id = ?').run(id);
  audit(admin, 'file.delete', 'file', id, `从文件库移除 ${row.path}`, { path: row.path, sha256: row.sha256 }, ip);
  return { ok: true };
}

// ───────────────────────────── release creation / validation / manifest ─────────────────────────────

function deriveUpdateType(files) {
  const kinds = new Set(files.map((f) => f.kind));
  if (kinds.size === 1 && kinds.has('mod')) return 'mod';
  if (kinds.size === 1 && kinds.has('resource_pack')) return 'resource_pack';
  return 'mixed';
}

function validateSnapshotFiles(files, updateType) {
  const issues = [];
  if (!Array.isArray(files) || files.length === 0) issues.push({ code: 'EMPTY_RELEASE', message: '发布单没有任何托管文件' });
  if (!Array.isArray(files)) return issues;
  const seen = new Set();
  for (const f of files) {
    const p = f?.path;
    if (typeof p !== 'string' || !SAFE_PATH_RE.test(p)) { issues.push({ code: 'INVALID_PATH', message: '文件路径不安全', path: String(p ?? '') }); continue; }
    if (seen.has(p)) issues.push({ code: 'DUPLICATE_PATH', message: '文件路径重复', path: p });
    seen.add(p);
    if (!FILE_KINDS.has(f.kind)) issues.push({ code: 'INVALID_KIND', message: 'kind 不合法', path: p });
    if (!FILE_SOURCES.has(f.source) || !allowedSourceForKind(f.kind, f.source)) issues.push({ code: 'INVALID_SOURCE', message: 'kind/source 组合不合法', path: p });
    if (f.kind === 'mod' || f.kind === 'resource_pack') {
      if (!f.logicalId || !LOGICAL_RE.test(f.logicalId)) issues.push({ code: 'INVALID_METADATA', message: 'logicalId 缺失或不合法', path: p });
      if (!f.name || f.name.length > 120) issues.push({ code: 'INVALID_METADATA', message: 'name 缺失或超长', path: p });
      if (!f.version || f.version.length > 64) issues.push({ code: 'INVALID_METADATA', message: 'version 缺失或超长', path: p });
    }
    if (f.filename && (f.filename.length > 240 || !SAFE_FILENAME_RE.test(f.filename))) issues.push({ code: 'INVALID_METADATA', message: 'filename 不合法', path: p });
    if (typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) { issues.push({ code: 'INVALID_SHA256', message: 'sha256 不合法', path: p }); continue; }
    if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size > 2147483648) { issues.push({ code: 'INVALID_SIZE', message: 'size 不合法', path: p }); continue; }
    const blob = blobPathFor(f.sha256);
    if (!fs.existsSync(blob)) issues.push({ code: 'BLOB_MISSING', message: 'blob 不存在', path: p });
    else {
      const st = fs.statSync(blob);
      if (Number(st.size) !== Number(f.size)) issues.push({ code: 'BLOB_SIZE_MISMATCH', message: `blob 大小与清单不一致（实际 ${st.size}）`, path: p });
    }
  }
  if (updateType === 'full_bundle') issues.push({ code: 'UNSUPPORTED_UPDATE_TYPE', message: '本平台不生成 full_bundle 类型发布' });
  else if (updateType !== 'rollback' && updateType !== deriveUpdateType(files)) issues.push({ code: 'UPDATE_TYPE_MISMATCH', message: 'updateType 与文件快照不一致' });
  return issues;
}

function normalizeRolloutInclude(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(422, 'VALIDATION_ERROR', 'rolloutInclude 必须是 UUID 数组');
  const out = [];
  for (const v of value) {
    if (typeof v !== 'string' || !UUID_RE.test(v)) throw new HttpError(422, 'VALIDATION_ERROR', 'rolloutInclude 包含非法 UUID');
    const s = v.toLowerCase();
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > 10000) throw new HttpError(422, 'VALIDATION_ERROR', 'rolloutInclude 过大');
  return out;
}

function createRelease(body, admin, ip) {
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const channelCode = requireString(body.channel, 'channel', 1, 32);
  const channel = getChannelRow(channelCode);
  if (!channel) throw new HttpError(404, 'CHANNEL_NOT_FOUND', '渠道不存在');
  const version = requireString(body.releaseVersion, 'releaseVersion', 1, 64);
  if (!SEMVER_RE.test(version)) throw new HttpError(422, 'VALIDATION_ERROR', 'releaseVersion 必须是 SemVer 2（如 1.2.0）');
  const title = requireString(body.title, 'title', 1, 120);
  let changelog = optionalString(body.changelogMd, 'changelogMd', 32768);
  if (changelog === null) changelog = '';
  let rolloutPercent = body.rolloutPercent === undefined ? 100 : body.rolloutPercent;
  if (!Number.isInteger(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100) throw new HttpError(422, 'VALIDATION_ERROR', 'rolloutPercent 必须是 0..100 的整数');
  const rolloutInclude = normalizeRolloutInclude(body.rolloutInclude);
  const publishAt = parseIsoOrNull(body.publishAt, 'publishAt');
  const files = listManagedFiles().map((f) => ({ ...f }));
  const derived = deriveUpdateType(files);
  let updateType = body.updateType;
  if (updateType === undefined || updateType === null || updateType === '') updateType = derived;
  if (!['mod', 'resource_pack', 'mixed'].includes(updateType)) throw new HttpError(422, 'VALIDATION_ERROR', 'updateType 只能为省略、mod、resource_pack 或 mixed');
  if (updateType !== derived) throw new HttpError(422, 'VALIDATION_ERROR', `当前文件快照推导的 updateType 是 ${derived}，与提供的 ${updateType} 不一致`);
  const dup = db.prepare("SELECT id FROM releases WHERE channel_code = ? AND release_version = ? AND update_type != 'rollback'").get(channelCode, version);
  if (dup) throw new HttpError(409, 'RELEASE_VERSION_EXISTS', '该渠道已存在相同版本号的发布单');
  const id = newId(); const now = nowIso();
  db.prepare(`INSERT INTO releases(id,channel_code,release_version,title,changelog_md,update_type,status,rollout_percent,rollout_include_json,files_json,publish_at,created_by,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, channelCode, version, title, changelog, updateType, 'draft', rolloutPercent, JSON.stringify(rolloutInclude),
    JSON.stringify(files), publishAt, admin.id, now, now,
  );
  const rel = releaseFromRow(getReleaseRow(id));
  audit(admin, 'release.create', 'release', id, `创建发布单 ${channelCode} ${version}`, { files: files.length, updateType, rolloutPercent }, ip);
  return rel;
}

function buildManifestForRelease(release, previous, revision, manifestId) {
  const now = nowIso();
  const expires = plusMs(30 * 24 * 3600 * 1000);
  const files = [...release.files].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const prevFiles = previous ? [...previous.files].sort((a, b) => a.path.localeCompare(b.path, 'en')) : [];
  const prevMap = new Map(prevFiles.map((f) => [f.path, f]));
  const nextMap = new Map(files.map((f) => [f.path, f]));
  const fileEntry = (f) => {
    const e = { path: f.path, kind: f.kind, source: f.source, sha256: f.sha256, size: Number(f.size), downloadUrl: `${PUBLIC_URL}/cdn/blobs/${f.sha256}` };
    if (f.logicalId) e.logicalId = f.logicalId;
    if (f.name) e.name = f.name;
    if (f.version) e.version = f.version;
    if (f.filename) e.filename = f.filename;
    if (f.updatedAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(f.updatedAt)) e.updatedAt = f.updatedAt;
    return e;
  };
  const baseChange = (f, action) => {
    const c = { path: f.path, action, kind: f.kind, source: f.source };
    if (f.logicalId) c.logicalId = f.logicalId;
    if (f.name) c.name = f.name;
    if (f.version) c.version = f.version;
    return c;
  };
  const changes = [];
  for (const f of files) {
    const old = prevMap.get(f.path);
    if (!old) {
      const c = baseChange(f, 'add');
      c.sha256 = f.sha256; c.size = Number(f.size); c.downloadUrl = `${PUBLIC_URL}/cdn/blobs/${f.sha256}`;
      changes.push(c);
    } else if (old.sha256 !== f.sha256 || Number(old.size) !== Number(f.size)) {
      const c = baseChange(f, 'replace');
      c.sha256 = f.sha256; c.size = Number(f.size);
      c.previousSha256 = old.sha256; c.previousSize = Number(old.size);
      c.downloadUrl = `${PUBLIC_URL}/cdn/blobs/${f.sha256}`;
      changes.push(c);
    }
  }
  for (const old of prevFiles) {
    if (!nextMap.has(old.path)) {
      const c = baseChange(old, 'delete');
      c.sha256 = null; c.size = null; c.previousSha256 = old.sha256; c.previousSize = Number(old.size);
      changes.push(c);
    }
  }
  changes.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const changeSummary = {
    add: changes.filter((c) => c.action === 'add').length,
    replace: changes.filter((c) => c.action === 'replace').length,
    delete: changes.filter((c) => c.action === 'delete').length,
    totalBytes: files.reduce((n, f) => n + Number(f.size), 0),
  };
  const payload = {
    schemaVersion: '1.0',
    manifestId,
    channel: release.channelCode,
    revision,
    previousRevision: previous ? previous.revision : null,
    releaseId: release.id,
    releaseVersion: release.releaseVersion,
    title: release.title,
    changelog: release.changelogMd || '',
    updateType: release.updateType,
    updatePolicy: 'required',
    generatedAt: now,
    expiresAt: expires,
    changeSummary,
    files: files.map(fileEntry),
    changes,
    fullBundle: null,
  };
  const manifestSha256 = sha256Hex(Buffer.from(jcs(payload), 'utf8'));
  const signature = signObject(payload, releasePrivateKey);
  const envelope = { envelopeVersion: 1, keyId: keyringBase.keyId, alg: 'Ed25519', payload, signature };
  return { payload, envelope, manifestSha256 };
}

function publishReleaseNow(releaseId, actor, ip = null) {
  const row = getReleaseRow(releaseId);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '发布单不存在');
  const release = releaseInternal(row);
  if (!['draft', 'scheduled', 'failed'].includes(release.status)) throw new HttpError(409, 'RELEASE_STATE', `当前状态 ${release.status} 不能发布`);
  const issues = validateSnapshotFiles(release.files, release.updateType);
  if (issues.length) throw new HttpError(422, 'VALIDATION_ERROR', '发布单校验未通过', { issues });
  const channel = getChannelRow(release.channelCode);
  if (!channel) throw new HttpError(404, 'CHANNEL_NOT_FOUND', '渠道不存在');
  const currentActiveRow = channel.active_release_id ? getReleaseRow(channel.active_release_id) : null;
  const isRollback = release.updateType === 'rollback';
  if (!isRollback) {
    if (!currentActiveRow && Number(release.rolloutPercent) !== 100) throw new HttpError(422, 'VALIDATION_ERROR', '渠道首次发布必须 rolloutPercent=100');
    if (currentActiveRow && Number(currentActiveRow.rollout_percent) < 100) throw new HttpError(409, 'ROLLOUT_IN_PROGRESS', '当前活跃发布仍在灰度中，暂不能发布下一版本');
  }
  const previous = currentActiveRow ? releaseInternal(currentActiveRow) : null;
  const maxRow = db.prepare('SELECT MAX(revision) AS m FROM releases WHERE channel_code = ?').get(release.channelCode);
  const revision = Number(maxRow?.m || 0) + 1;
  if (revision > 1 && !previous) throw new HttpError(409, 'CHANNEL_STATE', '渠道没有活跃发布但历史中存在 revision，拒绝生成无前驱 revision');
  const manifestId = newId();
  const built = buildManifestForRelease(release, previous, revision, manifestId);
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE releases SET status='published', revision=?, previous_revision=?, manifest_id=?, manifest_sha256=?,
                generated_at=?, expires_at=?, manifest_json=?, published_at=?, updated_at=?, failure_reason=NULL WHERE id=?`)
      .run(revision, previous ? previous.revision : null, manifestId, built.manifestSha256, built.payload.generatedAt, built.payload.expiresAt,
        JSON.stringify(built.envelope), now, now, release.id);
    db.prepare('UPDATE channels SET previous_release_id=?, active_release_id=?, updated_at=? WHERE code=?')
      .run(channel.active_release_id || null, release.id, now, release.channelCode);
    audit(actor, 'release.publish', 'release', release.id,
      `${isRollback ? '回滚发布' : '发布'} ${release.channelCode} ${release.releaseVersion}（revision ${revision}）`,
      { revision, updateType: release.updateType, manifestSha256: built.manifestSha256, rolloutPercent: release.rolloutPercent }, ip);
    emitEvent('release.published', release.channelCode, { releaseId: release.id, revision });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  return releaseFromRow(getReleaseRow(release.id));
}

function validateRelease(id) {
  const row = getReleaseRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '发布单不存在');
  const rel = releaseInternal(row);
  return { ok: validateSnapshotFiles(rel.files, rel.updateType).length === 0, issues: validateSnapshotFiles(rel.files, rel.updateType) };
}

function publishRelease(id, body, admin, ip) {
  const row = getReleaseRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '发布单不存在');
  if (!['draft', 'scheduled', 'failed'].includes(row.status)) throw new HttpError(409, 'RELEASE_STATE', `当前状态 ${row.status} 不能发布`);
  const publishAt = isPlainObject(body) && Object.prototype.hasOwnProperty.call(body, 'publishAt') ? parseIsoOrNull(body.publishAt, 'publishAt') : null;
  if (publishAt && Date.parse(publishAt) > Date.now() + 1000) {
    const prevStatus = row.status;
    db.prepare("UPDATE releases SET status='scheduled', publish_at=?, updated_at=? WHERE id=?").run(publishAt, nowIso(), id);
    audit(admin, 'release.schedule', 'release', id, `定时发布 ${row.channel_code} ${row.release_version}`, { publishAt }, ip);
    if (prevStatus === 'draft') { /* status already updated */ }
    return releaseFromRow(getReleaseRow(id));
  }
  return publishReleaseNow(id, admin, ip);
}

function rolloutRelease(id, body, admin, ip) {
  const row = getReleaseRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '发布单不存在');
  const channel = getChannelRow(row.channel_code);
  if (!channel || channel.active_release_id !== id) throw new HttpError(409, 'NOT_ACTIVE_RELEASE', '只能调整当前活跃发布的灰度');
  if (row.status !== 'published') throw new HttpError(409, 'RELEASE_STATE', '只有已发布版本可调整灰度');
  if (!isPlainObject(body) || !Number.isInteger(body.rolloutPercent) || body.rolloutPercent < 0 || body.rolloutPercent > 100) throw new HttpError(422, 'VALIDATION_ERROR', 'rolloutPercent 必须是 0..100 的整数');
  const current = Number(row.rollout_percent);
  if (current >= 100 || body.rolloutPercent < current) throw new HttpError(409, 'ROLLOUT_DECREASE_FORBIDDEN', '灰度只能保持不变或提升，不能降低');
  if (body.rolloutPercent > current) {
    db.prepare('UPDATE releases SET rollout_percent=?, updated_at=? WHERE id=?').run(body.rolloutPercent, nowIso(), id);
    audit(admin, 'release.rollout', 'release', id, `${row.channel_code} ${row.release_version} 灰度 ${current}% → ${body.rolloutPercent}%`, { from: current, to: body.rolloutPercent }, ip);
    emitEvent('release.rollout', row.channel_code, { releaseId: id, rolloutPercent: body.rolloutPercent });
  }
  return releaseFromRow(getReleaseRow(id));
}

function rollbackRelease(id, body, admin, ip) {
  const target = getReleaseRow(id);
  if (!target) throw new HttpError(404, 'NOT_FOUND', '目标发布单不存在');
  if (target.status !== 'published' || target.revision === null || !target.manifest_json) throw new HttpError(409, 'ROLLBACK_TARGET', '只能回滚到曾经发布的版本');
  if (!isPlainObject(body)) body = {};
  const reason = requireString(body.reason, 'reason', 1, 500);
  const rolloutPercent = body.rolloutPercent === undefined ? 100 : body.rolloutPercent;
  if (rolloutPercent !== 100) throw new HttpError(422, 'VALIDATION_ERROR', '回滚发布必须 rolloutPercent=100');
  let n = 1; let newVersion;
  const baseVersion = target.release_version.split('+')[0];
  do {
    newVersion = `${baseVersion}-rollback.${n}`;
    n += 1;
    if (newVersion.length > 64) { newVersion = `${baseVersion.slice(0, 42)}-rollback.${n}`; break; }
  } while (db.prepare('SELECT id FROM releases WHERE channel_code=? AND release_version=?').get(target.channel_code, newVersion));
  const idNew = newId(); const now = nowIso();
  db.prepare(`INSERT INTO releases(id,channel_code,release_version,title,changelog_md,update_type,status,rollout_percent,rollout_include_json,files_json,rollback_of,reason,created_by,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    idNew, target.channel_code, newVersion, `回滚：${target.title}`, `回滚原因：${reason}`, 'rollback', 'draft', 100, '[]', target.files_json,
    target.id, reason, admin.id, now, now,
  );
  let published;
  try { published = publishReleaseNow(idNew, admin, ip); }
  catch (err) {
    db.prepare("UPDATE releases SET status='failed', failure_reason=?, updated_at=? WHERE id=?").run(String(err.message || err).slice(0, 500), nowIso(), idNew);
    throw err;
  }
  audit(admin, 'release.rollback', 'release', published.id, `回滚 ${target.channel_code} 至 ${target.release_version} 的内容（新 revision ${published.revision}）`, { targetId: target.id, newReleaseId: published.id, reason }, ip);
  return published;
}

function listReleases(channelCode) {
  const rows = channelCode
    ? db.prepare('SELECT * FROM releases WHERE channel_code = ? ORDER BY created_at DESC, revision DESC').all(channelCode)
    : db.prepare('SELECT * FROM releases ORDER BY created_at DESC, revision DESC').all();
  return rows.map(releaseFromRow);
}

// ───────────────────────────── announcements ─────────────────────────────

const ALLOWED_HTML_TAGS = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'code', 'pre', 'hr', 'span', 'div']);

function escapeTextHtml(s) {
  return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeAnnouncementHtml(input) {
  let src = String(input || '');
  src = src.replace(/<!--[\s\S]*?-->/g, '');
  src = src.replace(/<(script|style|iframe|object|embed|svg|math|form|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, '');
  const tagRe = /<[^>]*>/g;
  let out = ''; let last = 0; let m;
  const sanitizeTag = (raw) => {
    const tm = /^<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9]*)([\s\S]*?)>$/.exec(raw);
    if (!tm) return escapeTextHtml(raw);
    const closing = Boolean(tm[1]);
    const tag = tm[2].toLowerCase();
    if (!ALLOWED_HTML_TAGS.has(tag)) return '';
    if (closing) return tag === 'br' || tag === 'hr' ? '' : `</${tag}>`;
    if (tag === 'a') {
      const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tm[3]);
      let href = hm ? (hm[1] ?? hm[2] ?? hm[3] ?? '') : '';
      href = href.trim().replace(/&amp;/g, '&');
      if (/^(https?:\/\/|mailto:)/i.test(href)) return `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">`;
      return '<a>';
    }
    return tag === 'br' || tag === 'hr' ? `<${tag}>` : `<${tag}>`;
  };
  while ((m = tagRe.exec(src)) !== null) {
    out += escapeTextHtml(src.slice(last, m.index));
    out += sanitizeTag(m[0]);
    last = tagRe.lastIndex;
  }
  out += escapeTextHtml(src.slice(last));
  return out;
}

function normalizeTargetChannels(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(422, 'VALIDATION_ERROR', 'targetChannels 必须是字符串数组');
  const out = [];
  for (const c of value) {
    if (typeof c !== 'string' || !getChannelRow(c)) throw new HttpError(422, 'VALIDATION_ERROR', `targetChannels 含未知渠道：${String(c)}`);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

function normalizeTargetVersions(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(422, 'VALIDATION_ERROR', 'targetVersions 必须是字符串数组');
  const out = [];
  for (const v of value) {
    if (typeof v !== 'string' || v.length < 1 || v.length > 64) throw new HttpError(422, 'VALIDATION_ERROR', 'targetVersions 项必须是 1..64 字符字符串');
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > 64) throw new HttpError(422, 'VALIDATION_ERROR', 'targetVersions 最多 64 项');
  return out;
}

function boolField(value, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new HttpError(422, 'VALIDATION_ERROR', `${field} 必须是布尔值`);
  return value;
}

function buildAnnouncementCandidate(existing, body) {
  const src = existing || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const title = has('title') ? body.title : src.title ?? '';
  const bodyHtml = sanitizeAnnouncementHtml(has('bodyHtml') ? body.bodyHtml ?? '' : src.bodyHtml ?? '');
  const severity = has('severity') ? body.severity : src.severity ?? 'info';
  if (!['info', 'warning', 'critical'].includes(severity)) throw new HttpError(422, 'VALIDATION_ERROR', 'severity 不合法');
  const pinned = boolField(body.pinned, 'pinned', Boolean(src.pinned));
  const popup = boolField(body.popup, 'popup', Boolean(src.popup));
  const pinnedOrder = has('pinnedOrder') ? body.pinnedOrder : src.pinnedOrder ?? 0;
  if (!Number.isInteger(pinnedOrder) || Math.abs(pinnedOrder) > 100000) throw new HttpError(422, 'VALIDATION_ERROR', 'pinnedOrder 必须是整数');
  const targetChannels = has('targetChannels') ? normalizeTargetChannels(body.targetChannels) : normalizeTargetChannels(src.targetChannels || []);
  const targetVersions = has('targetVersions') ? normalizeTargetVersions(body.targetVersions) : normalizeTargetVersions(src.targetVersions || []);
  const publishAt = has('publishAt') ? parseIsoOrNull(body.publishAt, 'publishAt') : (src.publishAt || null);
  const expireAt = has('expireAt') ? parseIsoOrNull(body.expireAt, 'expireAt') : (src.expireAt || null);
  return {
    title: requireString(title, 'title', 1, 120), bodyHtml, severity, pinned, pinnedOrder, popup,
    targetChannels, targetVersions, publishAt, expireAt,
  };
}

function createAnnouncement(body, admin, ip) {
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const c = buildAnnouncementCandidate(null, body);
  if (String(c.bodyHtml).length > 20000) throw new HttpError(422, 'VALIDATION_ERROR', 'bodyHtml 超过 20000 字符');
  const id = newId(); const now = nowIso();
  db.prepare(`INSERT INTO announcements(id,title,body_html,severity,pinned,pinned_order,popup,target_channels_json,target_versions_json,status,publish_at,expire_at,revision,created_by,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,'draft',?,?,0,?,?,?)`).run(
    id, c.title, c.bodyHtml, c.severity, boolInt(c.pinned), c.pinnedOrder, boolInt(c.popup), JSON.stringify(c.targetChannels), JSON.stringify(c.targetVersions),
    c.publishAt, c.expireAt, admin.id, now, now,
  );
  audit(admin, 'announcement.create', 'announcement', id, `创建公告《${c.title}》`, {}, ip);
  return announcementFromRow(getAnnouncementRow(id));
}

function updateAnnouncement(id, body, admin, ip) {
  const row = getAnnouncementRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '公告不存在');
  if (!['draft', 'offline', 'expired'].includes(row.status)) throw new HttpError(409, 'ANNOUNCEMENT_STATE', '当前状态的公告不可编辑');
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const existing = announcementFromRow(row);
  const c = buildAnnouncementCandidate(existing, body);
  if (String(c.bodyHtml).length > 20000) throw new HttpError(422, 'VALIDATION_ERROR', 'bodyHtml 超过 20000 字符');
  if (c.publishAt && c.expireAt && c.expireAt <= c.publishAt) throw new HttpError(422, 'VALIDATION_ERROR', 'expireAt 必须晚于 publishAt');
  db.prepare(`UPDATE announcements SET title=?, body_html=?, severity=?, pinned=?, pinned_order=?, popup=?, target_channels_json=?, target_versions_json=?, publish_at=?, expire_at=?, updated_at=? WHERE id=?`)
    .run(c.title, c.bodyHtml, c.severity, boolInt(c.pinned), c.pinnedOrder, boolInt(c.popup), JSON.stringify(c.targetChannels), JSON.stringify(c.targetVersions), c.publishAt, c.expireAt, nowIso(), id);
  audit(admin, 'announcement.update', 'announcement', id, `更新公告《${c.title}》`, {}, ip);
  return announcementFromRow(getAnnouncementRow(id));
}

function publishAnnouncement(id, body, admin, ip) {
  const row = getAnnouncementRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '公告不存在');
  if (!['draft', 'offline', 'expired', 'scheduled'].includes(row.status)) throw new HttpError(409, 'ANNOUNCEMENT_STATE', `当前状态 ${row.status} 不能发布`);
  if (!isPlainObject(body)) body = {};
  const now = nowIso();
  const effectiveRaw = Object.prototype.hasOwnProperty.call(body, 'publishAt') ? parseIsoOrNull(body.publishAt, 'publishAt') : now;
  const effective = effectiveRaw || now;
  const expireAt = Object.prototype.hasOwnProperty.call(body, 'expireAt') ? parseIsoOrNull(body.expireAt, 'expireAt') : (row.expire_at || null);
  if (expireAt && expireAt <= effective) throw new HttpError(422, 'VALIDATION_ERROR', 'expireAt 必须晚于生效时间');
  if (Date.parse(effective) > Date.now() + 1000) {
    db.prepare("UPDATE announcements SET status='scheduled', publish_at=?, expire_at=?, updated_at=? WHERE id=?").run(effective, expireAt, now, id);
    audit(admin, 'announcement.schedule', 'announcement', id, `定时发布公告《${row.title}》`, { publishAt: effective }, ip);
    return announcementFromRow(getAnnouncementRow(id));
  }
  const revision = Number(row.revision) + 1;
  db.prepare("UPDATE announcements SET status='published', publish_at=?, expire_at=?, revision=?, published_at=?, updated_at=? WHERE id=?")
    .run(effective, expireAt, revision, now, now, id);
  audit(admin, 'announcement.publish', 'announcement', id, `发布公告《${row.title}》revision ${revision}`, { revision }, ip);
  emitEvent('announcement.published', null, { announcementId: id, revision });
  return announcementFromRow(getAnnouncementRow(id));
}

function offlineAnnouncement(id, admin, ip) {
  const row = getAnnouncementRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '公告不存在');
  if (row.status === 'draft') throw new HttpError(409, 'ANNOUNCEMENT_STATE', '草稿不能下线');
  if (row.status === 'offline' || row.status === 'expired') return announcementFromRow(row);
  db.prepare("UPDATE announcements SET status='offline', updated_at=? WHERE id=?").run(nowIso(), id);
  audit(admin, 'announcement.offline', 'announcement', id, `下线公告《${row.title}》`, {}, ip);
  return announcementFromRow(getAnnouncementRow(id));
}

function deleteAnnouncement(id, admin, ip) {
  const row = getAnnouncementRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '公告不存在');
  if (row.status === 'published') throw new HttpError(409, 'ANNOUNCEMENT_STATE', '已发布公告请先下线再删除');
  db.prepare('DELETE FROM announcement_reads WHERE announcement_id = ?').run(id);
  db.prepare('DELETE FROM announcements WHERE id = ?').run(id);
  audit(admin, 'announcement.delete', 'announcement', id, `删除公告《${row.title}》`, {}, ip);
  return { ok: true };
}

function listAnnouncementsAdmin(status) {
  const rows = status
    ? db.prepare('SELECT * FROM announcements WHERE status = ? ORDER BY created_at DESC').all(status)
    : db.prepare('SELECT * FROM announcements ORDER BY created_at DESC').all();
  return rows.map(announcementFromRow);
}

// ───────────────────────────── channel update / reports / audit ─────────────────────────────

function updateChannel(code, body, admin, ip) {
  const row = getChannelRow(code);
  if (!row) throw new HttpError(404, 'CHANNEL_NOT_FOUND', '渠道不存在');
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const next = {
    name: row.name, description: row.description, enabled: Boolean(row.enabled),
    pollIntervalSeconds: Number(row.poll_interval_seconds), offlineGraceSeconds: Number(row.offline_grace_seconds),
    extraFilePolicy: row.extra_file_policy,
  };
  if ('name' in body) next.name = requireString(body.name, 'name', 1, 80);
  if ('description' in body) next.description = optionalString(body.description, 'description', 500) ?? '';
  if ('enabled' in body) next.enabled = boolField(body.enabled, 'enabled', next.enabled);
  if ('pollIntervalSeconds' in body) {
    if (!Number.isInteger(body.pollIntervalSeconds) || body.pollIntervalSeconds < 30 || body.pollIntervalSeconds > 3600) throw new HttpError(422, 'VALIDATION_ERROR', 'pollIntervalSeconds 必须是 30..3600 的整数');
    next.pollIntervalSeconds = body.pollIntervalSeconds;
  }
  if ('offlineGraceSeconds' in body) {
    if (!Number.isInteger(body.offlineGraceSeconds) || body.offlineGraceSeconds < 0 || body.offlineGraceSeconds > 86400) throw new HttpError(422, 'VALIDATION_ERROR', 'offlineGraceSeconds 必须是 0..86400 的整数');
    next.offlineGraceSeconds = body.offlineGraceSeconds;
  }
  if ('extraFilePolicy' in body) {
    if (!['quarantine', 'ignore', 'block'].includes(body.extraFilePolicy)) throw new HttpError(422, 'VALIDATION_ERROR', 'extraFilePolicy 不合法');
    next.extraFilePolicy = body.extraFilePolicy;
  }
  if (code === 'stable' && body.enabled === false) throw new HttpError(422, 'VALIDATION_ERROR', 'stable 渠道不可禁用');
  db.prepare('UPDATE channels SET name=?, description=?, enabled=?, poll_interval_seconds=?, offline_grace_seconds=?, extra_file_policy=?, updated_at=? WHERE code=?')
    .run(next.name, next.description, boolInt(next.enabled), next.pollIntervalSeconds, next.offlineGraceSeconds, next.extraFilePolicy, nowIso(), code);
  audit(admin, 'channel.update', 'channel', code, `更新渠道 ${code}`, next, ip);
  return channelFromRow(getChannelRow(code));
}

function recordPreflightReport(body, installation, ip) {
  if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
  const allowedResults = ['pass', 'update_required', 'verify_failed', 'rejected', 'error'];
  if (!allowedResults.includes(body.result)) throw new HttpError(422, 'VALIDATION_ERROR', 'result 不合法');
  const channelCode = body.channel ? requireString(body.channel, 'channel', 1, 32) : 'stable';
  if (!getChannelRow(channelCode)) throw new HttpError(422, 'VALIDATION_ERROR', 'channel 不存在');
  let manifestRevision = body.manifestRevision ?? null;
  if (manifestRevision !== null) {
    if (!Number.isInteger(manifestRevision) || manifestRevision < 0) throw new HttpError(422, 'VALIDATION_ERROR', 'manifestRevision 不合法');
  }
  let manifestSha256 = body.manifestSha256 ?? null;
  if (manifestSha256 !== null && (typeof manifestSha256 !== 'string' || !SHA_RE.test(manifestSha256))) throw new HttpError(422, 'VALIDATION_ERROR', 'manifestSha256 不合法');
  const reasonCode = body.reasonCode === undefined || body.reasonCode === null ? null : requireString(body.reasonCode, 'reasonCode', 1, 64);
  let summary = {};
  if (body.summary !== undefined) {
    if (!isPlainObject(body.summary)) throw new HttpError(422, 'VALIDATION_ERROR', 'summary 必须是对象');
    for (const key of ['expected', 'matched', 'missing', 'mismatched', 'extra', 'downloaded', 'deleted']) {
      if (body.summary[key] !== undefined) {
        if (!Number.isInteger(body.summary[key]) || body.summary[key] < 0) throw new HttpError(422, 'VALIDATION_ERROR', `summary.${key} 必须是非负整数`);
        summary[key] = body.summary[key];
      }
    }
  }
  let mismatches = [];
  if (body.mismatches !== undefined) {
    if (!Array.isArray(body.mismatches)) throw new HttpError(422, 'VALIDATION_ERROR', 'mismatches 必须是数组');
    if (body.mismatches.length > 50) throw new HttpError(422, 'VALIDATION_ERROR', 'mismatches 最多 50 条');
    mismatches = body.mismatches.map((m) => {
      if (!isPlainObject(m) || typeof m.path !== 'string' || m.path.length > 260) throw new HttpError(422, 'VALIDATION_ERROR', 'mismatches 项不合法');
      const out = { path: m.path };
      if (typeof m.reason === 'string' && m.reason.length <= 64) out.reason = m.reason;
      for (const key of ['expectedSha256', 'actualSha256']) {
        if (typeof m[key] === 'string' && m[key].length <= 80) out[key] = m[key];
      }
      for (const key of ['expectedSize', 'actualSize']) {
        if (m[key] === null || m[key] === undefined || (Number.isInteger(m[key]) && m[key] >= 0)) out[key] = m[key] ?? null;
      }
      return out;
    });
  }
  let summaryJson = JSON.stringify(summary);
  if (summaryJson.length > 4000) throw new HttpError(422, 'VALIDATION_ERROR', 'summary 过大');
  let mismatchesJson = JSON.stringify(mismatches);
  if (mismatchesJson.length > 30000) throw new HttpError(422, 'VALIDATION_ERROR', 'mismatches 过大');
  const id = newId(); const now = nowIso();
  const launcherVersion = body.launcherVersion ? requireString(body.launcherVersion, 'launcherVersion', 1, 64) : installation.launcherVersion;
  db.prepare(`INSERT INTO preflight_reports(id,installation_id,channel_code,manifest_revision,manifest_sha256,result,reason_code,launcher_version,os,arch,summary_json,mismatches_json,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, installation.id, channelCode, manifestRevision, manifestSha256, body.result, reasonCode, launcherVersion,
    installation.os, installation.arch, summaryJson, mismatchesJson, now,
  );
  db.prepare('UPDATE installations SET updated_at=?, last_seen_at=? WHERE id=?').run(now, now, installation.id);
  return { id, recordedAt: now };
}

function listPreflightReports({ limit = 100, result = '', channel = '' } = {}) {
  let lim = Number(limit);
  if (!Number.isInteger(lim) || lim < 1) lim = 100;
  if (lim > 500) lim = 500;
  const clauses = []; const params = [];
  if (result) { clauses.push('result = ?'); params.push(result); }
  if (channel) { clauses.push('channel_code = ?'); params.push(channel); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM preflight_reports ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, lim).map(reportFromRow);
}

function auditLogs(limit = 200) {
  let lim = Number(limit);
  if (!Number.isInteger(lim) || lim < 1) lim = 200;
  if (lim > 500) lim = 500;
  return db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?').all(lim).map(auditFromRow);
}

// ───────────────────────────── dashboard & launch selection ─────────────────────────────

function dashboardOverview() {
  const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const statusCounts = {};
  for (const row of db.prepare('SELECT result, COUNT(*) AS n FROM preflight_reports GROUP BY result').all()) statusCounts[row.result] = Number(row.n);
  const totalReports = Object.values(statusCounts).reduce((a, b) => a + b, 0);
  const pass = statusCounts.pass || 0;
  const channels = db.prepare('SELECT * FROM channels ORDER BY code').all();
  const activeReleases = channels.filter((c) => c.active_release_id).map((c) => releaseSummary(getReleaseRow(c.active_release_id))).filter(Boolean);
  const recentRows = db.prepare('SELECT * FROM preflight_reports ORDER BY created_at DESC LIMIT 6').all().map(reportFromRow);
  const recentAudit = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 6').all().map(auditFromRow);
  return {
    counts: {
      modAssets: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_assets WHERE kind = 'mod'").get().n),
      textureAssets: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_assets WHERE kind = 'texture'").get().n),
      channels: channels.length, activeReleases: activeReleases.length, managedFiles: count('managed_files'),
      announcements: count('announcements'),
      publishedAnnouncements: Number(db.prepare("SELECT COUNT(*) AS n FROM announcements WHERE status = 'published'").get().n),
      installations: count('installations'), preflightReports: totalReports, auditLogs: count('audit_logs'),
    },
    preflight: {
      total: totalReports, pass, updateRequired: statusCounts.update_required || 0, verifyFailed: statusCounts.verify_failed || 0,
      rejected: statusCounts.rejected || 0, error: statusCounts.error || 0,
      passRate: totalReports ? Math.round((pass / totalReports) * 1000) / 10 : 0,
    },
    activeReleases, recentReports: recentRows, recentAudit, generatedAt: nowIso(),
  };
}

function rolloutBucket(channelCode, releaseId, installationId) {
  const digest = crypto.createHash('sha256').update(`${channelCode}:${releaseId}:${installationId}`).digest();
  return Number(digest.readBigUInt64BE(0) % 100n);
}

function bootstrapFor(installation, channelCode) {
  const channel = getChannelRow(channelCode);
  if (!channel || !channel.enabled) throw new HttpError(404, 'CHANNEL_NOT_FOUND', '渠道不存在或未启用');
  const base = {
    channel: { code: channel.code, name: channel.name },
    serverTime: nowIso(),
    pollIntervalSeconds: Number(channel.poll_interval_seconds),
    offlineGraceSeconds: Number(channel.offline_grace_seconds),
    extraFilePolicy: channel.extra_file_policy,
    updatePolicy: 'required',
  };
  if (!channel.active_release_id) {
    return {
      ...base, revision: null, previousRevision: null, releaseVersion: null, releaseTitle: null, manifestId: null,
      manifestSha256: null, manifestUrl: null, generatedAt: null, expiresAt: null, selectedReleaseId: null,
      rolloutPercent: 0, matchedRollout: false,
    };
  }
  const active = getReleaseRow(channel.active_release_id);
  const include = parseJsonField(active.rollout_include_json, []);
  const bucket = rolloutBucket(channelCode, active.id, installation.id);
  const matched = Number(active.rollout_percent) >= 100 || include.includes(installation.id) || bucket < Number(active.rollout_percent);
  let selected = active;
  if (!matched) selected = channel.previous_release_id ? getReleaseRow(channel.previous_release_id) : null;
  if (!selected) {
    return {
      ...base, revision: null, previousRevision: null, releaseVersion: null, releaseTitle: null, manifestId: null,
      manifestSha256: null, manifestUrl: null, generatedAt: null, expiresAt: null, selectedReleaseId: null,
      rolloutPercent: Number(active.rollout_percent), matchedRollout: matched,
    };
  }
  return {
    ...base,
    revision: Number(selected.revision), previousRevision: selected.previous_revision === null ? null : Number(selected.previous_revision),
    releaseVersion: selected.release_version, releaseTitle: selected.title, manifestId: selected.manifest_id,
    manifestSha256: selected.manifest_sha256, manifestUrl: `${PUBLIC_URL}/api/launcher/v1/manifests/${selected.revision}?channel=${encodeURIComponent(channelCode)}`,
    generatedAt: selected.generated_at, expiresAt: selected.expires_at, selectedReleaseId: selected.id,
    rolloutPercent: Number(active.rollout_percent), matchedRollout: matched,
  };
}

function getManifestByRevision(channelCode, revision) {
  const row = db.prepare('SELECT * FROM releases WHERE channel_code = ? AND revision = ?').get(channelCode, revision);
  if (!row || !row.manifest_json) return null;
  return { row, envelope: parseJsonField(row.manifest_json, null) };
}

function listLauncherAnnouncements(installation, query) {
  const channelCode = query.get('channel') || 'stable';
  if (!getChannelRow(channelCode)) throw new HttpError(404, 'CHANNEL_NOT_FOUND', '渠道不存在');
  const now = nowIso();
  const rows = db.prepare(`SELECT * FROM announcements WHERE status = 'published' AND publish_at <= ? AND (expire_at IS NULL OR expire_at > ?)
                           ORDER BY pinned DESC, pinned_order DESC, published_at DESC`).all(now, now);
  const items = [];
  for (const row of rows) {
    const targets = parseJsonField(row.target_channels_json, []);
    if (targets.length && !targets.includes(channelCode)) continue;
    const read = db.prepare('SELECT revision FROM announcement_reads WHERE announcement_id = ? AND installation_id = ?').get(row.id, installation.id);
    items.push({
      id: row.id, title: row.title, bodyHtml: row.body_html, severity: row.severity,
      pinned: asBool(row.pinned), pinnedOrder: Number(row.pinned_order), popup: asBool(row.popup),
      targetChannels: targets, targetVersions: parseJsonField(row.target_versions_json, []),
      revision: Number(row.revision), publishedAt: row.published_at, expireAt: row.expire_at,
      read: Boolean(read && Number(read.revision) >= Number(row.revision)),
    });
  }
  return items;
}

function markAnnouncementRead(id, installation, body) {
  const row = getAnnouncementRow(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '公告不存在');
  if (!Number.isInteger(body?.revision) || body.revision < 1) throw new HttpError(422, 'VALIDATION_ERROR', 'revision 不合法');
  const now = nowIso();
  const existing = db.prepare('SELECT revision FROM announcement_reads WHERE announcement_id=? AND installation_id=?').get(id, installation.id);
  if (existing) {
    if (body.revision > Number(existing.revision)) {
      db.prepare('UPDATE announcement_reads SET revision=?, read_at=? WHERE announcement_id=? AND installation_id=?').run(body.revision, now, id, installation.id);
    }
  } else {
    db.prepare('INSERT INTO announcement_reads(announcement_id,installation_id,revision,read_at) VALUES (?,?,?,?)').run(id, installation.id, body.revision, now);
  }
  return { ok: true, readAt: now };
}

// ───────────────────────────── scheduler ─────────────────────────────

function schedulerTick() {
  const now = nowIso();
  try {
    for (const row of db.prepare("SELECT * FROM announcements WHERE status = 'scheduled' AND publish_at IS NOT NULL AND publish_at <= ?").all(now)) {
      try {
        if (row.expire_at && row.expire_at <= now) {
          db.prepare("UPDATE announcements SET status='expired', updated_at=? WHERE id=?").run(now, row.id);
        } else {
          const revision = Number(row.revision) + 1;
          db.prepare("UPDATE announcements SET status='published', revision=?, published_at=?, updated_at=? WHERE id=?").run(revision, now, now, row.id);
          audit(SYSTEM_ACTOR, 'announcement.publish', 'announcement', row.id, `定时发布公告《${row.title}》revision ${revision}`, { revision }, null);
        }
      } catch (err) { console.error('[scheduler announcement]', err.message); }
    }
    for (const row of db.prepare("SELECT * FROM announcements WHERE status = 'published' AND expire_at IS NOT NULL AND expire_at <= ?").all(now)) {
      try {
        db.prepare("UPDATE announcements SET status='expired', updated_at=? WHERE id=?").run(now, row.id);
        audit(SYSTEM_ACTOR, 'announcement.expire', 'announcement', row.id, `公告《${row.title}》到期下线`, {}, null);
      } catch (err) { console.error('[scheduler expire]', err.message); }
    }
    for (const row of db.prepare("SELECT * FROM releases WHERE status = 'scheduled' AND publish_at IS NOT NULL AND publish_at <= ?").all(now)) {
      try {
        publishReleaseNow(row.id, SYSTEM_ACTOR, null);
      } catch (err) {
        db.prepare("UPDATE releases SET status='failed', failure_reason=?, updated_at=? WHERE id=?").run(String(err.message || err).slice(0, 500), nowIso(), row.id);
        audit(SYSTEM_ACTOR, 'release.publish_failed', 'release', row.id, `定时发布失败 ${row.channel_code} ${row.release_version}：${err.message}`, {}, null);
      }
    }
  } catch (err) { console.error('[scheduler]', err); }
}

// ───────────────────────────── seed ─────────────────────────────

function seedDatabase() {
  const now = nowIso();
  if (Number(db.prepare('SELECT COUNT(*) AS n FROM admins').get().n) === 0) {
    db.prepare('INSERT INTO admins(id,email,display_name,password_hash,created_at) VALUES (?,?,?,?,?)')
      .run(newId(), DEFAULT_ADMIN_EMAIL.toLowerCase(), 'Aurora 管理员', hashPassword(DEFAULT_ADMIN_PASSWORD), now);
  }
  if (!getChannelRow('stable')) {
    db.prepare(`INSERT INTO channels(code,name,description,enabled,poll_interval_seconds,offline_grace_seconds,extra_file_policy,created_at,updated_at)
                VALUES ('stable','稳定版','官方稳定渠道，所有玩家默认使用的星轨客户端版本',1,60,0,'quarantine',?,?)`).run(now, now);
  }
  if (getSetting('seed.simplified_v2_done', '') !== '1') {
    const insert = db.prepare(`INSERT INTO announcements(id,title,body_html,severity,pinned,pinned_order,popup,target_channels_json,target_versions_json,status,publish_at,expire_at,revision,published_at,created_by,created_at,updated_at)
                               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM announcements').get().n) === 0) {
      insert.run(
        newId(), '欢迎使用 Aurora 启动器',
        '<p>欢迎回来！本启动器会自动连接后台获取最新的 Mod 与材质内容。</p><p>如果启动器右下角弹出更新提示，点击「立即更新」即可一键同步；也可以随时点击「检查更新」按钮手动检查。</p>',
        'info', 1, 100, 0, '[]', '[]', 'published', new Date(Date.now() - 60000).toISOString(), null, 1, new Date(Date.now() - 60000).toISOString(), SYSTEM_ACTOR.id, now, now,
      );
      insert.run(
        newId(), '正版与离线登录说明',
        '<p>左侧上方可切换「正版」微软账号登录或「离线」原版登录。</p><p>首次游玩请先在「新设置」中确认后台地址与游戏目录，并点击「检查更新」同步 Mod 和材质。</p>',
        'info', 0, 0, 0, '[]', '[]', 'published', new Date(Date.now() - 30000).toISOString(), null, 1, new Date(Date.now() - 30000).toISOString(), SYSTEM_ACTOR.id, now, now,
      );
    } else {
      // Migrate only untouched system seed announcements from the legacy v1 demo; never touch admin-authored ones.
      const oldWelcome = db.prepare("SELECT * FROM announcements WHERE title = '欢迎来到 Aurora 星轨更新平台' AND created_by = 'system'").get();
      if (oldWelcome) {
        db.prepare('UPDATE announcements SET title=?, body_html=?, severity=?, popup=0, pinned=1, pinned_order=100, updated_at=? WHERE id=?')
          .run('欢迎使用 Aurora 启动器', '<p>欢迎回来！本启动器会自动连接后台获取最新的 Mod 与材质内容。</p><p>如果启动器右下角弹出更新提示，点击「立即更新」即可一键同步；也可以随时点击「检查更新」按钮手动检查。</p>', 'info', now, oldWelcome.id);
      }
      const oldPreflight = db.prepare("SELECT * FROM announcements WHERE title = '启动预检与强制更新说明' AND created_by = 'system'").get();
      if (oldPreflight) {
        db.prepare('UPDATE announcements SET title=?, body_html=?, severity=?, updated_at=? WHERE id=?')
          .run('正版与离线登录说明', '<p>左侧上方可切换「正版」微软账号登录或「离线」原版登录。</p><p>首次游玩请先在「新设置」中确认后台地址与游戏目录，并点击「检查更新」同步 Mod 和材质。</p>', 'info', now, oldPreflight.id);
      }
      db.prepare("DELETE FROM announcements WHERE title = '下一次星轨维护预告（草稿）' AND created_by = 'system' AND status = 'draft'").run();
    }
    setSetting('seed.simplified_v2_done', '1');
  }
  // Idempotent cleanup of the legacy demo draft seed even if it was published by an older test run.
  db.prepare("DELETE FROM announcements WHERE title = '下一次星轨维护预告（草稿）' AND created_by = 'system'").run();
}

// ───────────────────────────── Mod / texture asset library & sync ─────────────────────────────

const SYNC_KINDS = new Set(['mod', 'texture']);
const WINDOWS_RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$']);

function parseSyncKind(value) {
  const kind = String(value || 'mod').toLowerCase();
  if (!SYNC_KINDS.has(kind)) throw new HttpError(422, 'INVALID_KIND', '类型必须是 mod 或 texture');
  return kind;
}

function validateSyncFilename(value) {
  if (typeof value !== 'string') throw new HttpError(422, 'VALIDATION_ERROR', 'filename 必须是字符串');
  const name = value.trim();
  if (!name || name !== value || name === '.' || name === '..') throw new HttpError(422, 'VALIDATION_ERROR', '文件名不能为空或包含首尾空格');
  if (name.length > 180) throw new HttpError(422, 'VALIDATION_ERROR', '文件名不能超过 180 个字符');
  if (/[/\\:*?"<>|\u0000-\u001F]/.test(name)) throw new HttpError(422, 'VALIDATION_ERROR', '文件名包含非法字符');
  const stem = name.split('.')[0].toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(stem) || /^(COM|LPT)[1-9]$/.test(stem)) throw new HttpError(422, 'VALIDATION_ERROR', '文件名是系统保留名称');
  return name;
}

function syncBlobPathFor(sha) {
  return path.join(SYNC_BLOB_DIR, sha);
}

function syncSnapshotHash(rows) {
  const normalized = rows
    .map((r) => ({ f: String(r.filename).toLowerCase(), s: r.sha256, z: Number(r.size) }))
    .sort((a, b) => a.f.localeCompare(b.f, 'en'));
  return sha256Hex(JSON.stringify(normalized));
}

function syncAssetFromRow(row, snapshotMap) {
  const snap = snapshotMap ? snapshotMap.get(String(row.filename).toLowerCase()) : null;
  return {
    id: row.id,
    kind: row.kind,
    filename: row.filename,
    size: Number(row.size),
    sha256: row.sha256,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    uploadedBy: row.uploaded_by,
    published: Boolean(snap),
    synced: Boolean(snap && snap.sha256 === row.sha256 && Number(snap.size) === Number(row.size)),
  };
}

function syncStatusFor(kind) {
  const state = db.prepare('SELECT * FROM sync_state WHERE kind = ?').get(kind) || { kind, revision: 0, snapshot_hash: '', updated_at: null, updated_by: null };
  const assets = db.prepare('SELECT * FROM sync_assets WHERE kind = ? ORDER BY filename COLLATE NOCASE ASC').all(kind);
  const snapshot = db.prepare('SELECT * FROM sync_snapshot_files WHERE kind = ? ORDER BY filename COLLATE NOCASE ASC').all(kind);
  const snapMap = new Map(snapshot.map((r) => [String(r.filename).toLowerCase(), r]));
  const assetMap = new Map(assets.map((r) => [String(r.filename).toLowerCase(), r]));
  let added = 0; let updated = 0; let removed = 0;
  for (const a of assets) {
    const s = snapMap.get(String(a.filename).toLowerCase());
    if (!s) added += 1;
    else if (s.sha256 !== a.sha256 || Number(s.size) !== Number(a.size)) updated += 1;
  }
  for (const s of snapshot) {
    if (!assetMap.has(String(s.filename).toLowerCase())) removed += 1;
  }
  const totalBytes = assets.reduce((sum, r) => sum + Number(r.size), 0);
  return {
    kind,
    revision: Number(state.revision),
    assetCount: assets.length,
    fileCount: snapshot.length,
    totalBytes,
    pendingChanges: added + updated + removed > 0,
    added, updated, removed,
    updatedAt: state.updated_at,
    updatedBy: state.updated_by,
    lastSyncedAt: state.updated_at,
  };
}

function listSyncAssetsAdmin(kind) {
  const snapshot = db.prepare('SELECT * FROM sync_snapshot_files WHERE kind = ?').all(kind);
  const snapMap = new Map(snapshot.map((r) => [String(r.filename).toLowerCase(), r]));
  const rows = db.prepare('SELECT * FROM sync_assets WHERE kind = ? ORDER BY updated_at DESC, filename COLLATE NOCASE ASC').all(kind);
  return { kind, items: rows.map((r) => syncAssetFromRow(r, snapMap)), sync: syncStatusFor(kind) };
}

async function saveRawBodyToSyncBlob(req, { maxBytes = SYNC_MAX_UPLOAD_BYTES, expectZip = false } = {}) {
  const contentLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `单个文件不能超过 ${Math.round(maxBytes / 1048576)} MiB`);
  }
  const syncTmpDir = path.join(SYNC_BLOB_DIR, '.tmp');
  fs.mkdirSync(syncTmpDir, { recursive: true });
  const tmp = path.join(syncTmpDir, `sync-${newId()}.upload`);
  const ws = fs.createWriteStream(tmp, { flags: 'wx' });
  let streamErr = null;
  ws.on('error', (e) => { streamErr = e; });
  const hash = crypto.createHash('sha256');
  let size = 0;
  const head = [];
  let headLen = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `单个文件不能超过 ${Math.round(maxBytes / 1048576)} MiB`);
      if (headLen < 4) { head.push(chunk); headLen += chunk.length; }
      hash.update(chunk);
      if (!ws.write(chunk)) await new Promise((resolve) => ws.once('drain', resolve));
    }
    if (streamErr) throw streamErr;
    await new Promise((resolve, reject) => {
      ws.once('finish', resolve);
      ws.once('error', reject);
      ws.end();
    });
    if (streamErr) throw streamErr;
    if (expectZip) {
      const hbuf = Buffer.concat(head);
      if (size < 4 || hbuf[0] !== 0x50 || hbuf[1] !== 0x4B) {
        throw new HttpError(422, 'INVALID_ZIP', '扩展分卷必须是有效的 zip 压缩包（缺少 PK 头）');
      }
    }
  } catch (err) {
    try { ws.destroy(); } catch { /* ignore */ }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  const sha256 = hash.digest('hex');
  const dest = syncBlobPathFor(sha256);
  try {
    if (!fs.existsSync(dest)) {
      try { fs.renameSync(tmp, dest); }
      catch (err) {
        if (err && err.code === 'EXDEV') { fs.copyFileSync(tmp, dest); fs.unlinkSync(tmp); }
        else throw err;
      }
    } else if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  return { sha256, size, blobPath: dest };
}

async function readRawBodyBuffer(req, maxBytes = 16 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `文件不能超过 ${Math.round(maxBytes / 1048576)} MiB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function uploadSyncAsset(req, kind, filenameRaw, admin, ip) {
  const filename = validateSyncFilename(filenameRaw);
  const maxBytes = SYNC_MAX_UPLOAD_BYTES;
  const contentLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `单个文件不能超过 ${Math.round(maxBytes / 1048576)} MiB`);
  }
  const syncTmpDir = path.join(SYNC_BLOB_DIR, '.tmp');
  fs.mkdirSync(syncTmpDir, { recursive: true });
  const tmp = path.join(syncTmpDir, `sync-${newId()}.upload`);
  const ws = fs.createWriteStream(tmp, { flags: 'wx' });
  let streamErr = null;
  ws.on('error', (e) => { streamErr = e; });
  const hash = crypto.createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `单个文件不能超过 ${Math.round(maxBytes / 1048576)} MiB`);
      hash.update(chunk);
      if (!ws.write(chunk)) await new Promise((resolve) => ws.once('drain', resolve));
    }
    if (streamErr) throw streamErr;
    await new Promise((resolve, reject) => {
      ws.once('finish', resolve);
      ws.once('error', reject);
      ws.end();
    });
    if (streamErr) throw streamErr;
  } catch (err) {
    try { ws.destroy(); } catch { /* ignore */ }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  const sha256 = hash.digest('hex');
  const dest = syncBlobPathFor(sha256);
  try {
    if (!fs.existsSync(dest)) {
      try { fs.renameSync(tmp, dest); }
      catch (err) {
        if (err && err.code === 'EXDEV') { fs.copyFileSync(tmp, dest); fs.unlinkSync(tmp); }
        else throw err;
      }
    } else if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  const now = nowIso();
  const existing = db.prepare('SELECT * FROM sync_assets WHERE kind = ? AND filename = ?').get(kind, filename);
  let id;
  if (existing) {
    id = existing.id;
    db.prepare('UPDATE sync_assets SET filename=?, size=?, sha256=?, updated_at=?, uploaded_by=? WHERE id=?')
      .run(filename, size, sha256, now, admin?.id || null, id);
  } else {
    id = newId();
    db.prepare('INSERT INTO sync_assets(id,kind,filename,size,sha256,created_at,updated_at,uploaded_by) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, kind, filename, size, sha256, now, now, admin?.id || null);
  }
  audit(admin || SYSTEM_ACTOR, existing ? 'sync.asset.replace' : 'sync.asset.upload', kind, id,
    `${existing ? '更新' : '上传'}${kind === 'mod' ? ' Mod' : '材质'}文件 ${filename}（自动保存）`,
    { kind, filename, size, sha256, replaced: Boolean(existing) }, ip);
  const row = db.prepare('SELECT * FROM sync_assets WHERE id = ?').get(id);
  const snapshot = db.prepare('SELECT * FROM sync_snapshot_files WHERE kind = ?').all(kind);
  const snapMap = new Map(snapshot.map((r) => [String(r.filename).toLowerCase(), r]));
  return { created: !existing, item: syncAssetFromRow(row, snapMap), sync: syncStatusFor(kind) };
}

function deleteSyncAsset(id, admin, ip) {
  const row = db.prepare('SELECT * FROM sync_assets WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '文件记录不存在');
  db.prepare('DELETE FROM sync_assets WHERE id = ?').run(id);
  audit(admin || SYSTEM_ACTOR, 'sync.asset.delete', row.kind, id,
    `删除库中的${row.kind === 'mod' ? ' Mod' : '材质'}文件记录 ${row.filename}`,
    { kind: row.kind, filename: row.filename, sha256: row.sha256 }, ip);
  return { ok: true, deletedId: id, sync: syncStatusFor(row.kind) };
}

function publishSyncKind(kind, admin, ip) {
  const state = db.prepare('SELECT * FROM sync_state WHERE kind = ?').get(kind);
  const rows = db.prepare('SELECT * FROM sync_assets WHERE kind = ? ORDER BY filename COLLATE NOCASE ASC').all(kind);
  const snapshotHash = syncSnapshotHash(rows);
  if (state && state.snapshot_hash === snapshotHash) {
    return { changed: false, kind, revision: Number(state.revision), sync: syncStatusFor(kind) };
  }
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  let revision;
  try {
    db.prepare('DELETE FROM sync_snapshot_files WHERE kind = ?').run(kind);
    const insert = db.prepare('INSERT INTO sync_snapshot_files(kind,filename,sha256,size,asset_id) VALUES (?,?,?,?,?)');
    for (const r of rows) insert.run(kind, r.filename, r.sha256, r.size, r.id);
    db.prepare('UPDATE sync_state SET revision=revision+1, snapshot_hash=?, updated_at=?, updated_by=? WHERE kind=?')
      .run(snapshotHash, now, admin?.id || null, kind);
    revision = Number(state?.revision || 0) + 1;
    const globalRevision = Number(getSetting('sync.global_revision', '0')) + 1;
    setSetting('sync.global_revision', globalRevision);
    audit(admin || SYSTEM_ACTOR, 'sync.publish', kind, kind,
      `同步${kind === 'mod' ? ' Mod' : '材质'}到玩家（revision ${revision}，${rows.length} 个文件）`,
      { kind, revision, globalRevision, fileCount: rows.length }, ip);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  return { changed: true, kind, revision, sync: syncStatusFor(kind) };
}

// ───────────────────────────── Extended bundles & server list sync ─────────────────────────────

function validateBundleKey(value) {
  const key = String(value || '').trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) throw new HttpError(422, 'VALIDATION_ERROR', '分卷 key 只能包含字母、数字、点、下划线或连字符（1-64 位）');
  return key;
}

function validateBundleTargetDir(value) {
  const dir = String(value ?? '.').trim().replace(/\\/g, '/');
  if (dir === '.') return '.';
  if (!dir || dir.length > 120 || dir.startsWith('/') || dir.endsWith('/') || dir.includes(':')) {
    throw new HttpError(422, 'VALIDATION_ERROR', '目标子目录不合法（只能为 . 或相对目录如 resourcepacks）');
  }
  for (const seg of dir.split('/')) {
    if (!seg || seg === '.' || seg === '..' || /[\u0000-\u001F]/.test(seg)) {
      throw new HttpError(422, 'VALIDATION_ERROR', '目标子目录不能包含 .. 或空段');
    }
  }
  return dir;
}

function bundleFromRow(row, snapshotMap) {
  const snap = snapshotMap ? snapshotMap.get(row.key) : null;
  return {
    key: row.key,
    title: row.title,
    targetDir: row.target_dir,
    size: Number(row.size),
    sha256: row.sha256,
    entryCount: Number(row.entry_count || 0),
    updatedAt: row.updated_at,
    synced: Boolean(snap && snap.sha256 === row.sha256 && snap.target_dir === row.target_dir),
  };
}

function bundleSyncStatus() {
  const state = db.prepare("SELECT * FROM sync_state WHERE kind = 'bundles'").get() || { revision: 0, updated_at: null };
  const working = db.prepare('SELECT * FROM sync_bundles ORDER BY key ASC').all();
  const snapshot = db.prepare('SELECT * FROM sync_bundle_snapshot ORDER BY key ASC').all();
  const snapMap = new Map(snapshot.map((r) => [r.key, r]));
  const workMap = new Map(working.map((r) => [r.key, r]));
  let added = 0; let updated = 0; let removed = 0;
  for (const w of working) {
    const s = snapMap.get(w.key);
    if (!s) added += 1;
    else if (s.sha256 !== w.sha256 || s.target_dir !== w.target_dir || Number(s.size) !== Number(w.size)) updated += 1;
  }
  for (const s of snapshot) if (!workMap.has(s.key)) removed += 1;
  return {
    kind: 'bundles',
    revision: Number(state.revision),
    bundleCount: working.length,
    publishedCount: snapshot.length,
    totalBytes: working.reduce((sum, r) => sum + Number(r.size), 0),
    pendingChanges: added + updated + removed > 0,
    added, updated, removed,
    updatedAt: state.updated_at,
    lastSyncedAt: state.updated_at,
  };
}

async function uploadBundleAsset(req, query, admin, ip) {
  const key = validateBundleKey(query.get('key'));
  const title = requireString(query.get('title') || key, 'title', 1, 120);
  const targetDir = validateBundleTargetDir(query.get('targetDir') || '.');
  const entryCountRaw = Number(query.get('entryCount') || 0);
  const entryCount = Number.isInteger(entryCountRaw) && entryCountRaw >= 0 ? entryCountRaw : 0;
  const { sha256, size } = await saveRawBodyToSyncBlob(req, { expectZip: true });
  const now = nowIso();
  const existing = db.prepare('SELECT * FROM sync_bundles WHERE key = ?').get(key);
  if (existing) {
    db.prepare('UPDATE sync_bundles SET title=?, target_dir=?, size=?, sha256=?, entry_count=?, updated_at=?, uploaded_by=? WHERE key=?')
      .run(title, targetDir, size, sha256, entryCount, now, admin?.id || null, key);
  } else {
    db.prepare('INSERT INTO sync_bundles(key,title,target_dir,size,sha256,entry_count,created_at,updated_at,uploaded_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(key, title, targetDir, size, sha256, entryCount, now, now, admin?.id || null);
  }
  audit(admin || SYSTEM_ACTOR, existing ? 'sync.bundle.replace' : 'sync.bundle.upload', 'bundles', key,
    `${existing ? '更新' : '上传'}扩展分卷 ${title}（${targetDir}）`, { key, title, targetDir, size, sha256 }, ip);
  const snapshot = db.prepare('SELECT * FROM sync_bundle_snapshot').all();
  const snapMap = new Map(snapshot.map((r) => [r.key, r]));
  const row = db.prepare('SELECT * FROM sync_bundles WHERE key = ?').get(key);
  return { created: !existing, item: bundleFromRow(row, snapMap), sync: bundleSyncStatus() };
}

function deleteBundleAsset(key, admin, ip) {
  const row = db.prepare('SELECT * FROM sync_bundles WHERE key = ?').get(String(key));
  if (!row) throw new HttpError(404, 'NOT_FOUND', '扩展分卷不存在');
  db.prepare('DELETE FROM sync_bundles WHERE key = ?').run(String(key));
  audit(admin || SYSTEM_ACTOR, 'sync.bundle.delete', 'bundles', String(key), `删除扩展分卷记录 ${row.title}`, { key: String(key) }, ip);
  return { ok: true, deletedKey: String(key), sync: bundleSyncStatus() };
}

function normalizeServerItems(value) {
  if (!Array.isArray(value)) throw new HttpError(422, 'VALIDATION_ERROR', '服务器列表 items 必须是数组');
  if (value.length > 500) throw new HttpError(422, 'VALIDATION_ERROR', '服务器列表最多 500 条');
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (!isPlainObject(raw)) throw new HttpError(422, 'VALIDATION_ERROR', '服务器条目必须是对象');
    const ip = String(raw.ip || '').trim();
    const name = String(raw.name || '').trim() || ip;
    if (!ip || ip.length > 128 || /\s/.test(ip) || /[\u0000-\u001F]/.test(ip)) throw new HttpError(422, 'VALIDATION_ERROR', `服务器地址不合法：${ip || '(空)'}`);
    if (name.length > 120 || /[\u0000-\u001F]/.test(name)) throw new HttpError(422, 'VALIDATION_ERROR', `服务器名称不合法：${name}`);
    let iconBase64 = typeof raw.iconBase64 === 'string' ? raw.iconBase64.replace(/\s+/g, '') : '';
    if (iconBase64.length > 400000 || (iconBase64 && !/^[A-Za-z0-9+/=]+$/.test(iconBase64))) throw new HttpError(422, 'VALIDATION_ERROR', `服务器 ${ip} 的图标数据不合法`);
    const dupKey = ip.toLowerCase();
    if (seen.has(dupKey)) continue;
    seen.add(dupKey);
    out.push({ name, ip, iconBase64, iconTag: Number(raw.iconTag) === 7 ? 7 : 8 });
  }
  return out;
}

function workingServers() {
  return normalizeServerItems(parseJsonField(getSetting('sync.servers.working', '[]'), []));
}
function publishedServers() {
  return normalizeServerItems(parseJsonField(getSetting('sync.servers.published', '[]'), []));
}

function serverSyncStatus() {
  const state = db.prepare("SELECT * FROM sync_state WHERE kind = 'servers'").get() || { revision: 0, updated_at: null };
  const working = parseJsonField(getSetting('sync.servers.working', '[]'), []);
  const published = parseJsonField(getSetting('sync.servers.published', '[]'), []);
  const normWorking = working.map((s) => `${s.ip.toLowerCase()}|${s.name}|${s.iconBase64 || ''}`).sort().join(';');
  const normPublished = published.map((s) => `${s.ip.toLowerCase()}|${s.name}|${s.iconBase64 || ''}`).sort().join(';');
  return {
    kind: 'servers',
    revision: Number(state.revision),
    count: working.length,
    publishedCount: published.length,
    pendingChanges: normWorking !== normPublished,
    updatedAt: state.updated_at,
    lastSyncedAt: state.updated_at,
  };
}

function saveWorkingServers(items, admin, ip, actionLabel) {
  const normalized = normalizeServerItems(items);
  setSetting('sync.servers.working', JSON.stringify(normalized));
  audit(admin || SYSTEM_ACTOR, 'sync.servers.update', 'servers', 'servers', actionLabel || `更新服务器列表工作副本（${normalized.length} 条）`, { count: normalized.length }, ip);
  return serverListAdminSummary();
}

function serverListAdminSummary() {
  return { items: workingServers(), publishedItems: publishedServers(), sync: serverSyncStatus() };
}

function isLocalServerAddress(ip) {
  const host = String(ip || '').split(':')[0].trim().toLowerCase();
  return host === '0.0.0.0' || host === 'localhost' || host === '127.0.0.1' || host.startsWith('127.');
}

function parseServersDatNbt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) throw new HttpError(422, 'BAD_NBT', '文件太小，不是有效的 servers.dat');
  let pos = 0;
  const need = (n) => { if (!Number.isInteger(n) || n < 0 || pos + n > buf.length) throw new HttpError(422, 'BAD_NBT', 'servers.dat 数据不完整或已损坏'); };
  const u8 = () => { need(1); return buf.readUInt8(pos++); };
  const i8 = () => { need(1); return buf.readInt8(pos++); };
  const u16 = () => { need(2); const v = buf.readUInt16BE(pos); pos += 2; return v; };
  const i16 = () => { need(2); const v = buf.readInt16BE(pos); pos += 2; return v; };
  const i32 = () => { need(4); const v = buf.readInt32BE(pos); pos += 4; return v; };
  const i64 = () => { need(8); const v = Number(buf.readBigInt64BE(pos)); pos += 8; return v; };
  const f32 = () => { need(4); const v = buf.readFloatBE(pos); pos += 4; return v; };
  const f64 = () => { need(8); const v = buf.readDoubleBE(pos); pos += 8; return v; };
  const utf = () => { const len = u16(); need(len); const s = buf.subarray(pos, pos + len).toString('utf8'); pos += len; return s; };
  const payload = (tag) => {
    switch (tag) {
      case 1: return i8();
      case 2: return i16();
      case 3: return i32();
      case 4: return i64();
      case 5: return f32();
      case 6: return f64();
      case 7: { const n = i32(); need(n); const b = Buffer.from(buf.subarray(pos, pos + n)); pos += n; return b; }
      case 8: return utf();
      case 9: { const et = i8(); const n = i32(); if (n > 100000) throw new HttpError(422, 'BAD_NBT', 'NBT 列表过长'); const arr = []; for (let i = 0; i < n; i++) arr.push(payload(et)); return arr; }
      case 10: { const obj = Object.create(null); while (true) { const t = u8(); if (t === 0) break; const nm = utf(); obj[nm] = payload(t); } return obj; }
      case 11: { const n = i32(); need(n * 4); const arr = []; for (let i = 0; i < n; i++) arr.push(i32()); return arr; }
      case 12: { const n = i32(); need(n * 8); const arr = []; for (let i = 0; i < n; i++) arr.push(i64()); return arr; }
      default: throw new HttpError(422, 'BAD_NBT', `不支持的 NBT 标签类型 ${tag}`);
    }
  };
  if (u8() !== 10) throw new HttpError(422, 'BAD_NBT', '根节点不是 NBT 复合标签');
  utf();
  const root = payload(10);
  if (!Array.isArray(root?.servers)) throw new HttpError(422, 'BAD_NBT', '文件中没有找到 servers 列表');
  return root.servers.map((entry) => {
    let iconBase64 = '';
    if (entry && Buffer.isBuffer(entry.icon)) iconBase64 = entry.icon.toString('base64');
    else if (entry && typeof entry.icon === 'string') iconBase64 = entry.icon.replace(/\s+/g, '');
    return {
      name: entry && typeof entry.name === 'string' ? entry.name : 'Minecraft 服务器',
      ip: entry && typeof entry.ip === 'string' ? entry.ip : '',
      iconBase64,
      iconTag: entry && typeof entry.icon === 'string' ? 8 : 7,
    };
  });
}

function publishBundles(admin, ip) {
  const state = db.prepare("SELECT * FROM sync_state WHERE kind = 'bundles'").get();
  const rows = db.prepare('SELECT * FROM sync_bundles ORDER BY key ASC').all();
  const snapshotHash = sha256Hex(JSON.stringify(rows.map((r) => ({ k: r.key, t: r.title, d: r.target_dir, s: r.sha256, z: Number(r.size), e: Number(r.entry_count) }))));
  if (state && state.snapshot_hash === snapshotHash) {
    return { changed: false, kind: 'bundles', revision: Number(state.revision), sync: bundleSyncStatus() };
  }
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM sync_bundle_snapshot').run();
    const ins = db.prepare('INSERT INTO sync_bundle_snapshot(key,title,target_dir,size,sha256,entry_count,created_at,updated_at,uploaded_by) VALUES (?,?,?,?,?,?,?,?,?)');
    for (const r of rows) ins.run(r.key, r.title, r.target_dir, r.size, r.sha256, r.entry_count, r.created_at, now, r.uploaded_by);
    db.prepare("UPDATE sync_state SET revision=revision+1, snapshot_hash=?, updated_at=?, updated_by=? WHERE kind='bundles'")
      .run(snapshotHash, now, admin?.id || null);
    const revision = Number(state?.revision || 0) + 1;
    const globalRevision = Number(getSetting('sync.global_revision', '0')) + 1;
    setSetting('sync.global_revision', globalRevision);
    audit(admin || SYSTEM_ACTOR, 'sync.bundles.publish', 'bundles', 'bundles', `同步扩展分卷到玩家（revision ${revision}，${rows.length} 个分卷）`, { revision, globalRevision, count: rows.length }, ip);
    db.exec('COMMIT');
    return { changed: true, kind: 'bundles', revision, sync: bundleSyncStatus() };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function publishServers(admin, ip) {
  const state = db.prepare("SELECT * FROM sync_state WHERE kind = 'servers'").get();
  const working = workingServers();
  const snapshotHash = sha256Hex(JSON.stringify([...working].sort((a, b) => a.ip.localeCompare(b.ip))));
  if (state && state.snapshot_hash === snapshotHash) {
    return { changed: false, kind: 'servers', revision: Number(state.revision), sync: serverSyncStatus() };
  }
  const now = nowIso();
  setSetting('sync.servers.published', JSON.stringify(working));
  db.prepare("UPDATE sync_state SET revision=revision+1, snapshot_hash=?, updated_at=?, updated_by=? WHERE kind='servers'")
    .run(snapshotHash, now, admin?.id || null);
  const revision = Number(state?.revision || 0) + 1;
  const globalRevision = Number(getSetting('sync.global_revision', '0')) + 1;
  setSetting('sync.global_revision', globalRevision);
  audit(admin || SYSTEM_ACTOR, 'sync.servers.publish', 'servers', 'servers', `同步服务器列表到玩家（revision ${revision}，${working.length} 个服务器）`, { revision, globalRevision, count: working.length }, ip);
  return { changed: true, kind: 'servers', revision, sync: serverSyncStatus() };
}

function publishSync(body, admin, ip) {
  const requested = body && typeof body.kind === 'string' ? body.kind : 'all';
  if (requested === 'all') {
    const results = ['mod', 'texture'].map((k) => publishSyncKind(k, admin, ip));
    const bundles = publishBundles(admin, ip);
    const servers = publishServers(admin, ip);
    return { results, bundles, servers, state: syncStateSummary() };
  }
  if (requested === 'bundles') return { ...publishBundles(admin, ip), state: syncStateSummary() };
  if (requested === 'servers') return { ...publishServers(admin, ip), state: syncStateSummary() };
  const kind = parseSyncKind(requested);
  const result = publishSyncKind(kind, admin, ip);
  return { ...result, state: syncStateSummary() };
}

function syncStateSummary() {
  return {
    globalRevision: Number(getSetting('sync.global_revision', '0')),
    mod: syncStatusFor('mod'),
    texture: syncStatusFor('texture'),
    bundles: bundleSyncStatus(),
    servers: serverSyncStatus(),
  };
}

function bundlesManifestForLauncher() {
  const rows = db.prepare('SELECT * FROM sync_bundle_snapshot ORDER BY key ASC').all();
  const state = db.prepare("SELECT * FROM sync_state WHERE kind = 'bundles'").get();
  const items = rows.map((r) => ({
    key: r.key, title: r.title, targetDir: r.target_dir, size: Number(r.size), sha256: r.sha256,
    entryCount: Number(r.entry_count || 0), url: `/cdn/sync-blobs/${r.sha256}`,
  }));
  return {
    kind: 'bundles', revision: Number(state?.revision || 0), fileCount: items.length,
    totalBytes: items.reduce((sum, x) => sum + x.size, 0), items,
  };
}

function manifestForSyncKind(kind) {
  const rows = db.prepare('SELECT * FROM sync_snapshot_files WHERE kind = ? ORDER BY filename COLLATE NOCASE ASC').all(kind);
  const state = db.prepare('SELECT * FROM sync_state WHERE kind = ?').get(kind);
  const files = rows.map((r) => ({
    filename: r.filename,
    size: Number(r.size),
    sha256: r.sha256,
    url: `/cdn/sync-blobs/${r.sha256}`,
  }));
  return {
    kind,
    revision: Number(state?.revision || 0),
    fileCount: files.length,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    files,
  };
}

function syncManifestForLauncher() {
  const sState = db.prepare("SELECT * FROM sync_state WHERE kind = 'servers'").get();
  return {
    globalRevision: Number(getSetting('sync.global_revision', '0')),
    serverTime: nowIso(),
    mod: manifestForSyncKind('mod'),
    texture: manifestForSyncKind('texture'),
    bundles: bundlesManifestForLauncher(),
    servers: { kind: 'servers', revision: Number(sState?.revision || 0), items: publishedServers() },
  };
}

function listPublicSyncAnnouncements(query) {
  const channelCode = query.get('channel') || 'stable';
  if (!getChannelRow(channelCode)) throw new HttpError(404, 'CHANNEL_NOT_FOUND', '渠道不存在');
  const now = nowIso();
  const rows = db.prepare(`SELECT * FROM announcements WHERE status = 'published' AND publish_at <= ? AND (expire_at IS NULL OR expire_at > ?)
                           ORDER BY pinned DESC, pinned_order DESC, published_at DESC`).all(now, now);
  const items = [];
  for (const row of rows) {
    const targets = parseJsonField(row.target_channels_json, []);
    if (targets.length && !targets.includes(channelCode)) continue;
    items.push({
      id: row.id, title: row.title, bodyHtml: row.body_html, severity: row.severity,
      pinned: asBool(row.pinned), publishedAt: row.published_at, expireAt: row.expire_at,
      revision: Number(row.revision),
    });
  }
  return items;
}

function sendSyncBlob(req, res, sha) {
  if (!SHA_RE.test(sha) || !fs.existsSync(syncBlobPathFor(sha))) throw new HttpError(404, 'BLOB_NOT_FOUND', '文件不存在');
  const file = syncBlobPathFor(sha);
  const st = fs.statSync(file);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'ETag': `"${sha}"`,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  };
  let start = 0; let end = st.size - 1; let status = 200;
  const range = req.headers.range;
  if (range) {
    const rm = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    let valid = Boolean(rm);
    if (valid) {
      if (st.size === 0) valid = false;
      else if (rm[1] === '' && rm[2] === '') valid = false;
      else if (rm[1] === '') {
        const suffix = Number(rm[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) valid = false;
        else { start = Math.max(0, st.size - suffix); end = st.size - 1; }
      } else {
        start = Number(rm[1]);
        end = rm[2] === '' ? st.size - 1 : Number(rm[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= st.size) valid = false;
        if (end >= st.size) end = st.size - 1;
      }
    }
    if (!valid) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    headers['Content-Length'] = end - start + 1;
  } else {
    headers['Content-Length'] = st.size;
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || st.size === 0) { res.end(); return; }
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', (err) => { console.error('[sync blob stream]', err.message); res.destroy(err); });
  stream.pipe(res);
}

// ───────────────────────────── HTTP plumbing ─────────────────────────────

function route(method, pattern, auth, handler, opts = {}) {
  const keys = [];
  const regex = new RegExp('^' + pattern.replace(/:([A-Za-z]+)/g, (_, key) => { keys.push(key); return '([^/]+)'; }) + '$');
  routes.push({ method, regex, keys, auth, handler, limit: opts.limit || 2 * 1024 * 1024, raw: Boolean(opts.raw) });
}
const routes = [];

async function readJson(req, maxBytes) {
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `请求体超过限制（${Math.round(maxBytes / 1048576)} MiB）`);
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大');
    chunks.push(chunk);
  }
  if (total === 0) return {};
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'BAD_JSON', '请求体不是合法 JSON'); }
  if (parsed === null || typeof parsed !== 'object') throw new HttpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象或数组');
  return parsed;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, err) {
  if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
  let status = 500; let code = 'INTERNAL_ERROR'; let message = '服务器内部错误'; let details;
  if (err instanceof HttpError) { status = err.status; code = err.code; message = err.message; details = err.details; }
  else console.error('[unhandled]', err);
  const error = { code, message };
  if (details !== undefined) error.details = details;
  sendJson(res, status, { error });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

async function serveAdminStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '请求方法不允许');
  let rel = pathname;
  if (rel === '/') rel = '/admin/index.html';
  else if (rel === '/admin' || rel === '/admin/') rel = '/admin/index.html';
  else if (!rel.startsWith('/admin/')) throw new HttpError(404, 'NOT_FOUND', '页面不存在');
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch { throw new HttpError(400, 'BAD_REQUEST', '路径编码不合法'); }
  const relative = decoded.replace(/^\/admin\//, '');
  const candidate = path.resolve(ADMIN_DIR, relative);
  const allowedPrefix = ADMIN_DIR.endsWith(path.sep) ? ADMIN_DIR : ADMIN_DIR + path.sep;
  if (candidate !== path.join(ADMIN_DIR, 'index.html') && !candidate.startsWith(allowedPrefix)) throw new HttpError(404, 'NOT_FOUND', '页面不存在');
  let file = candidate;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // SPA fallback for a path-like frontend route; assets with extensions should stay 404.
    if (path.extname(rel)) throw new HttpError(404, 'NOT_FOUND', '静态资源不存在');
    file = path.join(ADMIN_DIR, 'index.html');
    if (!fs.existsSync(file)) throw new HttpError(503, 'FRONTEND_MISSING', '管理前端尚未安装');
  }
  const st = fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = { 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on('error', err => { try { res.destroy(err); } catch { /* ignore */ } reject(err); });
    stream.on('close', resolve);
    stream.pipe(res);
  }).catch(err => { console.error('[static]', err.message); });
}

function sendBlob(req, res, sha, { allowTickets = false } = {}) {
  if (!SHA_RE.test(sha) || !fs.existsSync(blobPathFor(sha))) throw new HttpError(404, 'BLOB_NOT_FOUND', '文件不存在');
  const file = blobPathFor(sha);
  const st = fs.statSync(file);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'ETag': `"${sha}"`,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  };
  let start = 0; let end = st.size - 1; let status = 200;
  const range = req.headers.range;
  if (range) {
    const rm = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    let valid = Boolean(rm);
    if (valid) {
      if (st.size === 0) valid = false;
      else if (rm[1] === '' && rm[2] === '') valid = false;
      else if (rm[1] === '') {
        const suffix = Number(rm[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) valid = false;
        else { start = Math.max(0, st.size - suffix); end = st.size - 1; }
      } else {
        start = Number(rm[1]);
        end = rm[2] === '' ? st.size - 1 : Number(rm[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= st.size) valid = false;
        if (end >= st.size) end = st.size - 1;
      }
    }
    if (!valid) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}`, 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    headers['Content-Length'] = end - start + 1;
  } else {
    headers['Content-Length'] = st.size;
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || st.size === 0) { res.end(); return; }
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', (err) => { console.error('[blob stream]', err.message); res.destroy(err); });
  stream.pipe(res);
}

// ───────────────────────────── routes ─────────────────────────────

// Public / health
route('GET', '/healthz', 'none', ({ res }) => sendJson(res, 200, { status: 'ok', service: 'aurora-update-platform', time: nowIso() }));
route('POST', '/api/admin/v1/auth/login', 'none', ({ res, body, ip }) => sendJson(res, 200, { data: loginAdmin(body, ip) }));
route('GET', '/api/admin/v1/auth/me', 'admin', ({ res, admin }) => sendJson(res, 200, { data: admin }));
route('POST', '/api/admin/v1/auth/logout', 'admin', ({ req, res }) => sendJson(res, 200, { data: logoutAdmin(req) }));

// Admin dashboard / channels
route('GET', '/api/admin/v1/dashboard/overview', 'admin', ({ res }) => sendJson(res, 200, { data: dashboardOverview() }));
route('GET', '/api/admin/v1/channels', 'admin', ({ res }) => sendJson(res, 200, { data: { items: db.prepare('SELECT * FROM channels ORDER BY code').all().map(channelFromRow) } }));
route('PATCH', '/api/admin/v1/channels/:code', 'admin', ({ res, params, body, admin, ip }) => sendJson(res, 200, { data: updateChannel(params.code, body, admin, ip) }));
route('GET', '/api/admin/v1/files', 'admin', ({ res }) => sendJson(res, 200, { data: { items: listManagedFiles() } }));
route('POST', '/api/admin/v1/files', 'admin', ({ res, body, admin, ip }) => {
  const result = uploadManagedFile(body, admin, ip);
  sendJson(res, result.created ? 201 : 200, { data: result });
}, { limit: 96 * 1024 * 1024 });
route('DELETE', '/api/admin/v1/files/:id', 'admin', ({ res, params, admin, ip }) => sendJson(res, 200, { data: deleteManagedFile(params.id, admin, ip) }));

// Admin Mod / texture library & sync (new simplified workflow)
route('GET', '/api/admin/v1/sync/assets', 'admin', ({ res, query }) => {
  const kind = parseSyncKind(query.get('kind') || 'mod');
  sendJson(res, 200, { data: listSyncAssetsAdmin(kind) });
});
route('POST', '/api/admin/v1/sync/assets', 'admin', async ({ req, res, query, admin, ip }) => {
  const kind = parseSyncKind(query.get('kind') || 'mod');
  const result = await uploadSyncAsset(req, kind, query.get('filename'), admin, ip);
  sendJson(res, result.created ? 201 : 200, { data: result });
}, { raw: true });
route('DELETE', '/api/admin/v1/sync/assets/:id', 'admin', ({ res, params, admin, ip }) => {
  sendJson(res, 200, { data: deleteSyncAsset(params.id, admin, ip) });
});
route('POST', '/api/admin/v1/sync/publish', 'admin', ({ res, body, admin, ip }) => {
  sendJson(res, 200, { data: publishSync(body, admin, ip) });
});
route('GET', '/api/admin/v1/sync/state', 'admin', ({ res }) => sendJson(res, 200, { data: syncStateSummary() }));

// Extended bundles & server list (same publish gate: players only see published snapshots)
route('GET', '/api/admin/v1/sync/bundles', 'admin', ({ res }) => {
  const snapshot = db.prepare('SELECT * FROM sync_bundle_snapshot').all();
  const snapMap = new Map(snapshot.map((r) => [r.key, r]));
  const rows = db.prepare('SELECT * FROM sync_bundles ORDER BY key ASC').all();
  sendJson(res, 200, { data: { items: rows.map((r) => bundleFromRow(r, snapMap)), sync: bundleSyncStatus(), serverList: serverListAdminSummary() } });
});
route('POST', '/api/admin/v1/sync/bundles', 'admin', async ({ req, res, query, admin, ip }) => {
  const result = await uploadBundleAsset(req, query, admin, ip);
  sendJson(res, result.created ? 201 : 200, { data: result });
}, { raw: true });
route('DELETE', '/api/admin/v1/sync/bundles/:key', 'admin', ({ res, params, admin, ip }) => {
  sendJson(res, 200, { data: deleteBundleAsset(params.key, admin, ip) });
});
route('GET', '/api/admin/v1/sync/server-list', 'admin', ({ res }) => sendJson(res, 200, { data: serverListAdminSummary() }));
route('POST', '/api/admin/v1/sync/server-list', 'admin', ({ res, body, admin, ip }) => {
  sendJson(res, 200, { data: saveWorkingServers(body?.items, admin, ip, `编辑服务器列表（${Array.isArray(body?.items) ? body.items.length : 0} 条）`) });
});
route('POST', '/api/admin/v1/sync/server-list/import', 'admin', async ({ req, res, query, admin, ip }) => {
  const buf = await readRawBodyBuffer(req, 16 * 1024 * 1024);
  const rawItems = parseServersDatNbt(buf);
  const filterLocal = query.get('filterLocal') !== '0';
  const kept = filterLocal ? rawItems.filter((s) => s.ip && !isLocalServerAddress(s.ip)) : rawItems.filter((s) => s.ip);
  const skippedLocalCount = rawItems.length - kept.length;
  const summary = saveWorkingServers(kept, admin, ip, `从 servers.dat 导入服务器列表（${kept.length} 条，过滤本机占位 ${skippedLocalCount} 条）`);
  sendJson(res, 200, { data: { ...summary, importedCount: kept.length, skippedLocalCount } });
}, { raw: true });

// Launcher / public sync & announcements (used by the PCL-based client)
route('GET', '/api/sync/v1/manifest', 'none', ({ res }) => sendJson(res, 200, { data: syncManifestForLauncher() }));
route('GET', '/api/sync/v1/announcements', 'none', ({ res, query }) => sendJson(res, 200, { data: { items: listPublicSyncAnnouncements(query) } }));
route('GET', '/cdn/sync-blobs/:sha', 'none', ({ req, res, params }) => sendSyncBlob(req, res, params.sha));
route('HEAD', '/cdn/sync-blobs/:sha', 'none', ({ req, res, params }) => sendSyncBlob(req, res, params.sha));

// Admin releases
route('GET', '/api/admin/v1/releases', 'admin', ({ res, query }) => sendJson(res, 200, { data: { items: listReleases(query.get('channel') || '') } }));
route('POST', '/api/admin/v1/releases', 'admin', ({ res, body, admin, ip }) => sendJson(res, 201, { data: createRelease(body, admin, ip) }));
route('POST', '/api/admin/v1/releases/:id/validate', 'admin', ({ res, params }) => sendJson(res, 200, { data: validateRelease(params.id) }));
route('POST', '/api/admin/v1/releases/:id/publish', 'admin', ({ res, params, body, admin, ip }) => sendJson(res, 200, { data: publishRelease(params.id, body, admin, ip) }));
route('POST', '/api/admin/v1/releases/:id/rollout', 'admin', ({ res, params, body, admin, ip }) => sendJson(res, 200, { data: rolloutRelease(params.id, body, admin, ip) }));
route('POST', '/api/admin/v1/releases/:id/rollback', 'admin', ({ res, params, body, admin, ip }) => sendJson(res, 201, { data: rollbackRelease(params.id, body, admin, ip) }));
route('GET', '/api/admin/v1/releases/:id/manifest', 'admin', ({ res, params }) => {
  const row = getReleaseRow(params.id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', '发布单不存在');
  if (!row.manifest_json) throw new HttpError(409, 'RELEASE_NOT_PUBLISHED', '该发布单尚未发布，没有 manifest');
  sendJson(res, 200, { data: { envelope: parseJsonField(row.manifest_json, null), manifestSha256: row.manifest_sha256 } });
});

// Admin announcements
route('GET', '/api/admin/v1/announcements', 'admin', ({ res, query }) => sendJson(res, 200, { data: { items: listAnnouncementsAdmin(query.get('status') || '') } }));
route('POST', '/api/admin/v1/announcements', 'admin', ({ res, body, admin, ip }) => sendJson(res, 201, { data: createAnnouncement(body, admin, ip) }));
route('PATCH', '/api/admin/v1/announcements/:id', 'admin', ({ res, params, body, admin, ip }) => sendJson(res, 200, { data: updateAnnouncement(params.id, body, admin, ip) }));
route('POST', '/api/admin/v1/announcements/:id/publish', 'admin', ({ res, params, body, admin, ip }) => sendJson(res, 200, { data: publishAnnouncement(params.id, body, admin, ip) }));
route('POST', '/api/admin/v1/announcements/:id/offline', 'admin', ({ res, params, admin, ip }) => sendJson(res, 200, { data: offlineAnnouncement(params.id, admin, ip) }));
route('DELETE', '/api/admin/v1/announcements/:id', 'admin', ({ res, params, admin, ip }) => sendJson(res, 200, { data: deleteAnnouncement(params.id, admin, ip) }));

// Admin reports / audit / settings
route('GET', '/api/admin/v1/preflight-reports', 'admin', ({ res, query }) => sendJson(res, 200, {
  data: { items: listPreflightReports({ limit: query.get('limit') || 100, result: query.get('result') || '', channel: query.get('channel') || '' }) },
}));
route('GET', '/api/admin/v1/audit-logs', 'admin', ({ res, query }) => sendJson(res, 200, { data: { items: auditLogs(query.get('limit') || 200) } }));
route('GET', '/api/admin/v1/settings', 'admin', ({ res }) => sendJson(res, 200, {
  data: {
    publicUrl: PUBLIC_URL,
    keyIds: { rootKeyId: keyringBase.rootKeyId, releaseKeyId: keyringBase.keyId, keyId: keyringBase.keyId },
    rootPublicKey: keyringBase.rootPublicKey, releasePublicKey: keyringBase.releasePublicKey,
    signing: true, serverTime: nowIso(), version: VERSION,
  },
}));

// Launcher public
route('GET', '/api/launcher/v1/keyring', 'none', ({ res }) => sendJson(res, 200, { data: getPublicKeyring() }));
route('POST', '/api/launcher/v1/installations', 'none', ({ res, body }) => sendJson(res, 200, { data: registerInstallation(body) }));
route('POST', '/api/launcher/v1/installations/token/refresh', 'none', ({ res, body }) => sendJson(res, 200, { data: refreshInstallation(body) }));

// Launcher authenticated
route('GET', '/api/launcher/v1/bootstrap', 'launcher', ({ res, query, installation }) => {
  const channel = query.get('channel') || 'stable';
  db.prepare('UPDATE installations SET last_seen_at = ? WHERE id = ?').run(nowIso(), installation.id);
  sendJson(res, 200, { data: bootstrapFor(installation, channel) });
});
route('GET', '/api/launcher/v1/manifests/:revision', 'launcher', ({ req, res, params, query }) => {
  const revision = Number(params.revision);
  const channel = query.get('channel') || 'stable';
  if (!Number.isInteger(revision) || revision < 1) throw new HttpError(404, 'MANIFEST_NOT_FOUND', 'manifest 不存在');
  const found = getManifestByRevision(channel, revision);
  if (!found || !found.envelope) throw new HttpError(404, 'MANIFEST_NOT_FOUND', 'manifest 不存在');
  const etag = `"${found.row.manifest_sha256}"`;
  const headers = { 'ETag': etag, 'Cache-Control': 'private, no-cache' };
  if (req.headers['if-none-match'] === etag || req.headers['if-none-match'] === '*') {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  sendJson(res, 200, found.envelope, headers);
});
route('GET', '/api/launcher/v1/announcements', 'launcher', ({ res, query, installation }) => sendJson(res, 200, { data: { items: listLauncherAnnouncements(installation, query) } }));
route('POST', '/api/launcher/v1/announcements/:id/read', 'launcher', ({ res, params, body, installation }) => sendJson(res, 200, { data: markAnnouncementRead(params.id, installation, body) }));
route('POST', '/api/launcher/v1/preflight-reports', 'launcher', ({ res, body, installation, ip }) => sendJson(res, 201, { data: recordPreflightReport(body, installation, ip) }));
route('POST', '/api/launcher/v1/download-tickets', 'launcher', ({ res, body }) => {
  if (!isPlainObject(body) || typeof body.sha256 !== 'string' || !SHA_RE.test(body.sha256) || !fs.existsSync(blobPathFor(body.sha256))) throw new HttpError(404, 'BLOB_NOT_FOUND', '文件不存在');
  const exp = Math.floor(Date.now() / 1000) + 900;
  const sig = crypto.createHmac('sha256', ticketSecret).update(`${body.sha256}.${exp}`).digest('base64url');
  sendJson(res, 200, { data: { url: `${PUBLIC_URL}/cdn/tickets/${body.sha256}?exp=${exp}&sig=${sig}`, expiresAt: new Date(exp * 1000).toISOString() } });
});

// Content blobs / tickets
const getBlobRoute = (method, pattern, ticket) => route(method, pattern, 'none', ({ req, res, params, query }) => {
  if (ticket) {
    const expRaw = query.get('exp') || '';
    const sig = query.get('sig') || '';
    const exp = Number(expRaw);
    if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) throw new HttpError(403, 'INVALID_TICKET', '下载票据无效或已过期');
    const expected = crypto.createHmac('sha256', ticketSecret).update(`${params.sha}.${exp}`).digest('base64url');
    const a = Buffer.from(expected); const b = Buffer.from(sig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(403, 'INVALID_TICKET', '下载票据无效或已过期');
  }
  sendBlob(req, res, params.sha, { allowTickets: ticket });
});
getBlobRoute('GET', '/cdn/blobs/:sha', false);
getBlobRoute('HEAD', '/cdn/blobs/:sha', false);
getBlobRoute('GET', '/cdn/tickets/:sha', true);
getBlobRoute('HEAD', '/cdn/tickets/:sha', true);

// ───────────────────────────── request dispatcher / boot ─────────────────────────────

seedDatabase();

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-None-Match',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { throw new HttpError(400, 'BAD_REQUEST', 'URL 不合法'); }
    const pathname = url.pathname;
    const method = req.method || 'GET';
    let pathMatched = false;
    for (const r of routes) {
      const match = r.regex.exec(pathname);
      if (!match) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((key, i) => {
        try { params[key] = decodeURIComponent(match[i + 1]); } catch { params[key] = match[i + 1]; }
      });
      let admin = null; let installation = null;
      if (r.auth === 'admin') admin = requireAdmin(req);
      else if (r.auth === 'launcher') installation = requireInstallation(req);
      let body = {};
      if (method !== 'GET' && method !== 'HEAD' && !r.raw) body = await readJson(req, r.limit);
      const ip = req.socket.remoteAddress || null;
      await r.handler({ req, res, params, query: url.searchParams, body, admin, installation, ip });
      return;
    }
    if (pathname.startsWith('/api/') || pathname.startsWith('/cdn/')) throw new HttpError(404, 'NOT_FOUND', '接口或资源不存在');
    if (pathMatched) throw new HttpError(405, 'METHOD_NOT_ALLOWED', '请求方法不允许');
    await serveAdminStatic(req, res, pathname);
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(`[error] ${req.method} ${req.url}`, err);
    if (!res.headersSent) sendError(res, err);
    else { try { res.end(); } catch { /* ignore */ } }
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(PORT, HOST, () => {
  console.log(`[${nowIso()}] Aurora 星轨更新平台 v${VERSION}`);
  console.log(`  管理后台: ${PUBLIC_URL}/admin/`);
  console.log(`  健康检查: ${PUBLIC_URL}/healthz`);
  console.log(`  数据: ${DB_PATH}`);
  console.log(`  托管文件目录: ${BLOB_DIR}`);
  if (DEFAULT_ADMIN_EMAIL === 'admin@aurora.local') console.log('  演示管理员: admin@aurora.local / AuroraAdmin!2026（请勿用于公网）');
});
server.on('error', (err) => { console.error('[server]', err); process.exitCode = 1; });

const schedulerTimer = setInterval(() => { try { schedulerTick(); } catch (err) { console.error('[scheduler outer]', err); } }, 5000);
setTimeout(() => { try { schedulerTick(); } catch (err) { console.error('[scheduler initial]', err); } }, 1000);

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`[${nowIso()}] ${signal} received, closing...`);
  clearInterval(schedulerTimer);
  server.close(() => {
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
