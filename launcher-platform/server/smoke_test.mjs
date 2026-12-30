// Aurora update platform — zero-dependency API smoke test.
// Run while the server is listening:  node server/smoke_test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASE = process.env.AURORA_TEST_BASE || 'http://127.0.0.1:8787';
const ADMIN_EMAIL = process.env.AURORA_ADMIN_EMAIL || 'admin@aurora.local';
const ADMIN_PASSWORD = process.env.AURORA_ADMIN_PASSWORD || 'AuroraAdmin!2026';
const checks = [];

function ok(condition, name, detail = '') {
  checks.push({ name, pass: Boolean(condition), detail });
  if (!condition) throw new Error(`ASSERT FAILED: ${name}${detail ? ' — ' + detail : ''}`);
  console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
}
function sha256Hex(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function b64uToBuf(value) { return Buffer.from(value, 'base64url'); }
function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isSafeInteger(value)) throw new Error('JCS smoke helper only supports safe integers'); return String(value); }
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  throw new Error('Unsupported JCS value');
}
function publicKeyFromRaw(raw) {
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return crypto.createPublicKey({ key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki' });
}
function verifyDigestSignature(rawPub, digest, signature) {
  return crypto.verify(null, digest, publicKeyFromRaw(rawPub), signature);
}

let adminToken = '';
let launcherToken = '';
let refreshToken = '';
let installationId = '';
let release;
let manifest;
let manifestSha256;
let keyring;
let trust;

async function api(method, route, { token = '', body, raw = false, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + route, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw) return res;
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* leave text */ }
  return { status: res.status, json, text, headers: res.headers };
}
function dataOf(response, name) {
  ok(response.status >= 200 && response.status < 300, name, `HTTP ${response.status}`);
  ok(response.json && response.json.data !== undefined, `${name}: {data} envelope`);
  return response.json.data;
}
function errorCode(response) { return response.json && response.json.error && response.json.error.code; }

async function main() {
  console.log(`\n=== Aurora smoke test @ ${BASE} ===`);
  trust = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'trust.json'), 'utf8'));
  ok(/^root-/.test(trust.rootKeyId) && Buffer.from(trust.rootPublicKey, 'base64url').length === 32, 'embedded trust.json contains a 32-byte root key');

  console.log('\n[1] Health & access control');
  const health = await api('GET', '/healthz');
  ok(health.status === 200 && health.json.status === 'ok' && health.json.service === 'aurora-update-platform', 'GET /healthz');
  const noAuth = await api('GET', '/api/admin/v1/dashboard/overview');
  ok(noAuth.status === 401 && errorCode(noAuth) === 'UNAUTHENTICATED', 'admin API rejects missing token with 401');
  const wrongPass = await api('POST', '/api/admin/v1/auth/login', { body: { email: ADMIN_EMAIL, password: 'definitely-wrong' } });
  ok(wrongPass.status === 401 && errorCode(wrongPass) === 'INVALID_CREDENTIALS', 'wrong admin password rejected');
  const login = await api('POST', '/api/admin/v1/auth/login', { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  const loginData = dataOf(login, 'admin login');
  adminToken = loginData.token;
  ok(typeof adminToken === 'string' && adminToken.length > 20 && loginData.admin.email === ADMIN_EMAIL, 'admin bearer token + profile issued');
  const me = dataOf(await api('GET', '/api/admin/v1/auth/me', { token: adminToken }), 'GET /auth/me');
  ok(me.email === ADMIN_EMAIL, 'GET /auth/me identifies the admin');
  const launcherNoAuth = await api('GET', '/api/launcher/v1/bootstrap?channel=stable');
  ok(launcherNoAuth.status === 401, 'launcher bootstrap rejects missing token');

  console.log('\n[2] Seeded admin data');
  // Self-provision legacy smoke fixtures via admin APIs (clean simplified DBs no longer seed legacy files/releases).
  const preReleases = dataOf(await api('GET', '/api/admin/v1/releases?channel=stable', { token: adminToken }), 'check legacy releases').items;
  if (!preReleases.some(r => r.revision === 1)) {
    const cfgBytes = fs.readFileSync(path.join(ROOT, 'seed-assets', 'aurora-client.toml'));
    dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: 'config/aurora-client.toml', kind: 'config', source: 'full_bundle', name: 'Aurora 客户端默认配置', version: '1.0.0', filename: 'aurora-client.toml', contentBase64: cfgBytes.toString('base64') } }), 'fixture upload config', 201);
    const zipPath = path.join(ROOT, 'seed-assets', 'Aurora-Welcome.zip');
    const zipBytes = fs.existsSync(zipPath) ? fs.readFileSync(zipPath) : Buffer.from('PK fixture');
    dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: 'resourcepacks/Aurora-Welcome.zip', kind: 'resource_pack', source: 'resource_pack', logicalId: 'aurora-welcome', name: 'Aurora 星轨欢迎资源包', version: '1.0.0', filename: 'Aurora-Welcome.zip', contentBase64: zipBytes.toString('base64') } }), 'fixture upload pack');
    const draftRel = dataOf(await api('POST', '/api/admin/v1/releases', { token: adminToken, body: { channel: 'stable', releaseVersion: '1.0.0', title: '测试初始发行', changelogMd: 'fixture', rolloutPercent: 100 } }), 'fixture create rev1 draft', 201);
    dataOf(await api('POST', `/api/admin/v1/releases/${draftRel.id}/publish`, { token: adminToken, body: {} }), 'fixture publish rev1');
  }
  const preAnns = dataOf(await api('GET', '/api/admin/v1/announcements', { token: adminToken }), 'check draft fixtures').items;
  if (!preAnns.some(a => a.status === 'draft')) {
    dataOf(await api('POST', '/api/admin/v1/announcements', { token: adminToken, body: { title: '测试草稿公告', bodyHtml: '<p>legacy smoke fixture draft</p>', severity: 'info' } }), 'fixture create draft announcement');
  }
  const dashboard = dataOf(await api('GET', '/api/admin/v1/dashboard/overview', { token: adminToken }), 'GET /dashboard/overview');
  ok(dashboard.counts.channels >= 1 && dashboard.counts.managedFiles >= 2 && dashboard.counts.activeReleases >= 1, 'dashboard counts seeded channels/files/releases', JSON.stringify(dashboard.counts));
  ok(Array.isArray(dashboard.activeReleases) && dashboard.activeReleases.length >= 1, 'dashboard activeReleases summary present');
  const channels = dataOf(await api('GET', '/api/admin/v1/channels', { token: adminToken }), 'GET /channels').items;
  const stable = channels.find(c => c.code === 'stable');
  ok(Boolean(stable) && stable.enabled !== false && stable.pollIntervalSeconds === 60 && stable.offlineGraceSeconds === 0 && stable.extraFilePolicy === 'quarantine', 'stable channel seeded with required policy');
  ok(stable && stable.activeRelease && stable.activeRelease.status === 'published' && stable.activeRelease.revision === 1, 'stable active release is seeded revision 1');
  const files = dataOf(await api('GET', '/api/admin/v1/files', { token: adminToken }), 'GET /files').items;
  ok(files.length >= 2 && files.every(f => /^[0-9a-f]{64}$/.test(f.sha256)), 'file inventory contains content-addressed files');
  const releases = dataOf(await api('GET', '/api/admin/v1/releases?channel=stable', { token: adminToken }), 'GET /releases').items;
  release = releases.find(r => r.id === (stable && stable.activeReleaseId)) || releases[0];
  ok(Boolean(release) && release.status === 'published' && release.revision === 1 && release.rolloutPercent === 100 && release.updatePolicy === undefined, 'seed release published, rollout 100');
  ok(release && release.fileCount === files.length && release.totalBytes === files.reduce((n, f) => n + f.size, 0), 'seed release fileCount/totalBytes match inventory');
  const announcementsAdmin = dataOf(await api('GET', '/api/admin/v1/announcements', { token: adminToken }), 'GET admin announcements').items;
  ok(announcementsAdmin.length >= 2 && announcementsAdmin.some(a => a.pinned && a.status === 'published') && announcementsAdmin.some(a => a.status === 'draft'), 'seed announcements include pinned published + draft');
  const settings = dataOf(await api('GET', '/api/admin/v1/settings', { token: adminToken }), 'GET /settings');
  ok(settings.signing === true && settings.publicUrl === BASE && settings.keyIds && settings.keyIds.rootKeyId === trust.rootKeyId, 'settings expose public URL + key ids, no private material');
  ok(!JSON.stringify(settings).includes('PRIVATE KEY'), 'settings do not include private key');
  const audit = dataOf(await api('GET', '/api/admin/v1/audit-logs?limit=20', { token: adminToken }), 'GET /audit-logs').items;
  ok(audit.length >= 1 && audit.some(a => a.action === 'login_success'), 'audit log records admin login');

  console.log('\n[3] Keyring & manifest signatures');
  keyring = dataOf(await api('GET', '/api/launcher/v1/keyring'), 'GET /keyring');
  ok(keyring.rootKeyId === trust.rootKeyId && keyring.rootPublicKey === trust.rootPublicKey && keyring.alg === 'Ed25519', 'keyring root id/key matches embedded trust anchor');
  const keyringBase = { schemaVersion: keyring.schemaVersion, keyId: keyring.keyId, alg: keyring.alg, rootKeyId: keyring.rootKeyId, rootPublicKey: keyring.rootPublicKey, releasePublicKey: keyring.releasePublicKey, notBefore: keyring.notBefore, notAfter: keyring.notAfter };
  ok(verifyDigestSignature(b64uToBuf(keyring.rootPublicKey), crypto.createHash('sha256').update(canonicalize(keyringBase)).digest(), b64uToBuf(keyring.rootSignature)), 'rootSignature verifies over SHA-256(JCS(keyringBase)) with root key');
  const adminManifest = dataOf(await api('GET', `/api/admin/v1/releases/${encodeURIComponent(release.id)}/manifest`, { token: adminToken }), 'GET admin release manifest');
  manifest = adminManifest.envelope;
  manifestSha256 = adminManifest.manifestSha256;
  ok(manifest && manifest.envelopeVersion === 1 && manifest.alg === 'Ed25519' && manifest.keyId === keyring.keyId, 'admin manifest envelope uses current release key');
  const payloadBytes = Buffer.from(canonicalize(manifest.payload), 'utf8');
  ok(sha256Hex(payloadBytes) === manifestSha256, 'manifestSha256 === SHA-256(JCS(payload))');
  ok(verifyDigestSignature(b64uToBuf(keyring.releasePublicKey), crypto.createHash('sha256').update(payloadBytes).digest(), b64uToBuf(manifest.signature)), 'manifest signature verifies with release key after root chain');
  ok(manifest.payload.revision === release.revision && manifest.payload.releaseId === release.id && manifest.payload.previousRevision === null, 'seed manifest revision 1 / releaseId / previousRevision match');
  ok(manifest.payload.updatePolicy === 'required' && manifest.payload.updateType === 'mixed' && Array.isArray(manifest.payload.files) && manifest.payload.files.length === files.length, 'manifest required policy + derived mixed type + file entries');
  ok(manifest.payload.files.every(f => f.downloadUrl === `${BASE}/cdn/blobs/${f.sha256}` && f.sha256 === sha256Hex(fs.readFileSync(path.join(ROOT, 'data', 'blobs', f.sha256)))), 'each manifest file URL matches blob and sha256 matches bytes');

  console.log('\n[4] Installation, bootstrap and manifest transport');
  installationId = crypto.randomUUID();
  const registration = await api('POST', '/api/launcher/v1/installations', { body: { installationId, launcherVersion: '0.3.0-smoke', os: 'Windows', arch: 'x64', locale: 'zh-CN' } });
  ok(registration.status === 200 || registration.status === 201, 'POST /installations accepted', `HTTP ${registration.status}`);
  const reg = dataOf(registration, 'installation registration');
  launcherToken = reg.accessToken; refreshToken = reg.refreshToken;
  ok(reg.installationId === installationId && launcherToken.length > 20 && refreshToken.length > 20, 'installation receives access + refresh tokens');
  const bootstrap = dataOf(await api('GET', '/api/launcher/v1/bootstrap?channel=stable', { token: launcherToken }), 'GET /bootstrap');
  ok(bootstrap.revision === 1 && bootstrap.selectedReleaseId === release.id && bootstrap.updatePolicy === 'required' && bootstrap.matchedRollout === true, 'bootstrap selects active revision 1 at rollout 100');
  ok(bootstrap.manifestSha256 === manifestSha256 && bootstrap.manifestId === manifest.payload.manifestId && bootstrap.manifestUrl === `${BASE}/api/launcher/v1/manifests/1?channel=stable`, 'bootstrap advertises manifest id/hash/url');
  ok(bootstrap.channel && bootstrap.channel.code === 'stable' && bootstrap.pollIntervalSeconds === 60 && bootstrap.offlineGraceSeconds === 0 && bootstrap.extraFilePolicy === 'quarantine', 'bootstrap carries channel transfer policy');
  const mresp = await api('GET', '/api/launcher/v1/manifests/1?channel=stable', { token: launcherToken, raw: true });
  const mtext = await mresp.text();
  ok(mresp.status === 200 && mresp.headers.get('etag') === `"${manifestSha256}"` && sha256Hex(Buffer.from(mtext)) === sha256Hex(Buffer.from(JSON.stringify(manifest))), 'launcher manifest endpoint returns identical signed envelope + ETag');
  const m304 = await api('GET', '/api/launcher/v1/manifests/1?channel=stable', { token: launcherToken, raw: true, headers: { 'If-None-Match': `"${manifestSha256}"` } });
  ok(m304.status === 304 && (await m304.text()) === '', 'manifest If-None-Match returns 304 with empty body');
  const missingManifest = await api('GET', '/api/launcher/v1/manifests/999?channel=stable', { token: launcherToken });
  ok(missingManifest.status === 404 && errorCode(missingManifest) === 'MANIFEST_NOT_FOUND', 'missing manifest revision → 404 MANIFEST_NOT_FOUND');
  const refreshed = dataOf(await api('POST', '/api/launcher/v1/installations/token/refresh', { body: { installationId, refreshToken } }), 'refresh installation token');
  const oldRefresh = refreshToken;
  refreshToken = refreshed.refreshToken; launcherToken = refreshed.accessToken;
  ok(launcherToken.length > 20 && refreshToken !== oldRefresh, 'refresh rotates access + refresh tokens');
  const replay = await api('POST', '/api/launcher/v1/installations/token/refresh', { body: { installationId, refreshToken: oldRefresh } });
  ok(replay.status === 401 && errorCode(replay) === 'INVALID_REFRESH', 'old refresh token is single-use and rejected');
  ok((await api('GET', '/api/launcher/v1/bootstrap?channel=stable', { token: launcherToken })).status === 200, 'rotated access token works');

  console.log('\n[5] Announcements, preflight reports and tickets');
  const publicAnnouncements = dataOf(await api('GET', '/api/launcher/v1/announcements?channel=stable&launcherVersion=0.3.0-smoke', { token: launcherToken }), 'GET launcher announcements').items;
  ok(publicAnnouncements.length >= 1 && publicAnnouncements.some(a => a.pinned) && publicAnnouncements.every(a => a.status === undefined && a.revision >= 1), 'launcher gets only active published announcements; pinned visible first');
  ok(publicAnnouncements.every(a => a.read === false), 'new installation has read=false');
  const firstAnnouncement = publicAnnouncements[0];
  const readResult = dataOf(await api('POST', `/api/launcher/v1/announcements/${firstAnnouncement.id}/read`, { token: launcherToken, body: { revision: firstAnnouncement.revision } }), 'mark announcement read');
  ok(readResult.ok === true && readResult.readAt, 'mark-read returns ok + readAt');
  const afterRead = dataOf(await api('GET', '/api/launcher/v1/announcements?channel=stable', { token: launcherToken }), 're-get launcher announcements').items;
  ok(afterRead.find(a => a.id === firstAnnouncement.id).read === true, 'read state is reflected for the installation');
  const reportResult = await api('POST', '/api/launcher/v1/preflight-reports', {
    token: launcherToken,
    body: { channel: 'stable', manifestRevision: 1, manifestSha256, result: 'update_required', reasonCode: 'MISSING_FILES', launcherVersion: '0.3.0-smoke', summary: { expected: manifest.payload.files.length, matched: 0, missing: manifest.payload.files.length, mismatched: 0, extra: 0, downloaded: 0 }, mismatches: manifest.payload.files.slice(0, 3).map(f => ({ path: f.path, reason: 'missing', expectedSha256: f.sha256, expectedSize: f.size })) },
  });
  ok(reportResult.status === 201, 'POST /preflight-reports accepted', `HTTP ${reportResult.status}`);
  const reportData = dataOf(reportResult, 'preflight report response');
  const reports = dataOf(await api('GET', '/api/admin/v1/preflight-reports?limit=20&result=update_required&channel=stable', { token: adminToken }), 'GET admin preflight reports').items;
  ok(reports.some(r => r.id === reportData.id && r.installationId === installationId && r.result === 'update_required' && r.summary.missing === manifest.payload.files.length), 'admin report list shows the submitted preflight with installation info');
  const dashboard2 = dataOf(await api('GET', '/api/admin/v1/dashboard/overview', { token: adminToken }), 'dashboard after report');
  ok(dashboard2.counts.installations >= 1 && dashboard2.counts.preflightReports >= 1 && dashboard2.preflight.updateRequired >= 1, 'dashboard counters include new installation + report');

  const blobSha = manifest.payload.files[0].sha256;
  const ticket = dataOf(await api('POST', '/api/launcher/v1/download-tickets', { token: launcherToken, body: { sha256: blobSha } }), 'issue download ticket');
  ok(ticket.url.startsWith(`${BASE}/cdn/tickets/${blobSha}?exp=`) && Boolean(ticket.expiresAt), 'download ticket URL + expiry returned');
  const ticketResp = await api('GET', new URL(ticket.url).pathname + new URL(ticket.url).search, { raw: true });
  const ticketBody = Buffer.from(await ticketResp.arrayBuffer());
  ok(ticketResp.status === 200 && sha256Hex(ticketBody) === blobSha, 'ticket URL serves the content-addressed blob');
  const badTicketUrl = new URL(ticket.url);
  badTicketUrl.searchParams.set('sig', 'A'.repeat(43));
  const badTicket = await api('GET', badTicketUrl.pathname + badTicketUrl.search, { raw: true });
  ok(badTicket.status === 403, 'tampered ticket signature rejected (403)');
  const rangeResp = await api('GET', `/cdn/blobs/${blobSha}`, { raw: true, headers: { Range: 'bytes=0-9' } });
  const rangeBody = Buffer.from(await rangeResp.arrayBuffer());
  ok(rangeResp.status === 206 && rangeResp.headers.get('content-range') === `bytes 0-9/${ticketBody.length}` && rangeBody.length === 10 && rangeBody.equals(ticketBody.subarray(0, 10)), 'blob Range bytes=0-9 → 206, Content-Range, partial bytes');
  const headResp = await api('HEAD', `/cdn/blobs/${blobSha}`, { raw: true });
  ok(headResp.status === 200 && Number(headResp.headers.get('content-length')) === ticketBody.length && headResp.headers.get('accept-ranges') === 'bytes', 'blob HEAD returns length + Accept-Ranges');
  const badRange = await api('GET', `/cdn/blobs/${blobSha}`, { raw: true, headers: { Range: 'bytes=999999-1000000' } });
  ok(badRange.status === 416, 'unsatisfiable Range rejected (416)');

  console.log('\n[6] Cleanup of admin session');
  const logout = await api('POST', '/api/admin/v1/auth/logout', { token: adminToken });
  ok(logout.status === 200 && logout.json.data.ok === true, 'admin logout succeeds');
  const afterLogout = await api('GET', '/api/admin/v1/auth/me', { token: adminToken });
  ok(afterLogout.status === 401, 'logged-out admin token is rejected');

  console.log(`\n=== PASS: ${checks.length}/${checks.length} checks ===`);
}

main().catch((err) => {
  console.error('\n=== FAIL ===');
  console.error(err.stack || err.message);
  console.error(`Passed before failure: ${checks.filter(c => c.pass).length}; failed check: ${checks.length ? checks[checks.length - 1].name : 'n/a'}`);
  process.exitCode = 1;
});
