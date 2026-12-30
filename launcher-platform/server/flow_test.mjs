// Aurora platform — lifecycle integration test (throw-away instance expected).
// It mutates the target server: uploads files, creates releases, rollbacks, announcements.
// Usage: AURORA_TEST_BASE=http://127.0.0.1:8790 node server/flow_test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASE = process.env.AURORA_TEST_BASE || 'http://127.0.0.1:8787';
const ADMIN_EMAIL = process.env.AURORA_ADMIN_EMAIL || 'admin@aurora.local';
const ADMIN_PASSWORD = process.env.AURORA_ADMIN_PASSWORD || 'AuroraAdmin!2026';
let passed = 0; let adminToken = '';
const checks = [];
function ok(cond, name, detail = '') { checks.push(name); if (!cond) throw new Error(`ASSERT FAILED: ${name}${detail ? ' — ' + detail : ''}`); passed += 1; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function uuidToBucket(channel, releaseId, installationId) {
  const d = crypto.createHash('sha256').update(`${channel}:${releaseId}:${installationId}`).digest();
  return Number(d.readBigUInt64BE(0) % 100n);
}
function findUuid(releaseId, predicate, label) {
  for (let i = 0; i < 200000; i++) { const id = crypto.randomUUID(); if (predicate(uuidToBucket('stable', releaseId, id))) return id; }
  throw new Error('cannot find UUID for ' + label);
}

async function api(method, route, { token = '', body, raw = false, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + route, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  if (raw) return res;
  const text = await res.text(); let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, json, text, headers: res.headers };
}
function dataOf(r, name, expectedStatus) {
  if (expectedStatus !== undefined) ok(r.status === expectedStatus, name, `HTTP ${r.status}`);
  else ok(r.status >= 200 && r.status < 300, name, `HTTP ${r.status}`);
  ok(r.json && r.json.data !== undefined, `${name}: data envelope`);
  return r.json.data;
}
function expectError(r, status, code, name) {
  ok(r.status === status && r.json && r.json.error && r.json.error.code === code, name, `HTTP ${r.status} ${r.json?.error?.code || ''}`);
}
async function register(id) {
  const r = await api('POST', '/api/launcher/v1/installations', { body: { installationId: id, launcherVersion: '0.3.0-flow', os: 'Windows', arch: 'x64' } });
  return dataOf(r, `register ${id.slice(0, 8)}`).accessToken;
}
async function bootstrap(token) {
  return dataOf(await api('GET', '/api/launcher/v1/bootstrap?channel=stable', { token }), 'bootstrap');
}
async function adminManifest(id) {
  return dataOf(await api('GET', `/api/admin/v1/releases/${id}/manifest`, { token: adminToken }), 'admin manifest');
}
async function waitFor(fn, description, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
function fileMap(payload) { return new Map(payload.files.map(f => [f.path, f])); }
function assertSnapshotInvariants(payload, label) {
  ok(payload.schemaVersion === '1.0' && payload.updatePolicy === 'required' && payload.fullBundle === null, `${label}: schemaVersion/updatePolicy/fullBundle invariants`);
  ok(payload.files.every(f => f.downloadUrl === `${BASE}/cdn/blobs/${f.sha256}`), `${label}: every downloadUrl follows PUBLIC_URL + content address`);
  const actual = payload.files.reduce((n, f) => n + f.size, 0);
  ok(payload.changeSummary.totalBytes === actual, `${label}: changeSummary.totalBytes = Σ files[].size (${actual})`);
  ok(payload.changes.length === payload.changeSummary.add + payload.changeSummary.replace + payload.changeSummary.delete, `${label}: changeSummary counts = changes length`);
  ok([...payload.files.map(f => f.path)].sort().join('\n') === payload.files.map(f => f.path).join('\n'), `${label}: files sorted by path`);
  ok([...payload.changes.map(c => c.path)].sort().join('\n') === payload.changes.map(c => c.path).join('\n'), `${label}: changes sorted by path`);
}

async function main() {
  console.log(`\n=== Aurora lifecycle integration test @ ${BASE} ===`);
  const login = dataOf(await api('POST', '/api/admin/v1/auth/login', { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } }), 'admin login');
  adminToken = login.token;

  console.log('\n[1] Channel update validation');
  const patched = dataOf(await api('PATCH', '/api/admin/v1/channels/stable', { token: adminToken, body: { pollIntervalSeconds: 30, description: '流程测试期间的稳定渠道' } }), 'PATCH stable pollInterval=30');
  ok(patched.pollIntervalSeconds === 30 && patched.name === '稳定版', 'stable channel allowed fields updated');
  expectError(await api('PATCH', '/api/admin/v1/channels/stable', { token: adminToken, body: { pollIntervalSeconds: 5 } }), 422, 'VALIDATION_ERROR', 'pollIntervalSeconds=5 rejected');
  expectError(await api('PATCH', '/api/admin/v1/channels/stable', { token: adminToken, body: { enabled: false } }), 422, 'VALIDATION_ERROR', 'stable channel cannot be disabled');
  dataOf(await api('PATCH', '/api/admin/v1/channels/stable', { token: adminToken, body: { pollIntervalSeconds: 60, description: '官方稳定渠道，所有玩家默认使用的星轨客户端版本' } }), 'restore stable channel');

  console.log('\n[2] Managed file upload / overwrite / reject');
  // Self-provision the legacy rev1 fixture via admin APIs (server no longer seeds legacy releases into clean DBs).
  const existingReleases = dataOf(await api('GET', '/api/admin/v1/releases?channel=stable', { token: adminToken }), 'check existing releases').items;
  if (!existingReleases.some(r => r.revision === 1)) {
    const cfgBytes = fs.readFileSync(path.join(ROOT, 'seed-assets', 'aurora-client.toml'));
    dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: 'config/aurora-client.toml', kind: 'config', source: 'full_bundle', name: 'Aurora 客户端默认配置', version: '1.0.0', filename: 'aurora-client.toml', contentBase64: cfgBytes.toString('base64') } }), 'fixture upload config', 201);
    const zipPath = path.join(ROOT, 'seed-assets', 'Aurora-Welcome.zip');
    const zipBytes = fs.existsSync(zipPath) ? fs.readFileSync(zipPath) : Buffer.from('PK fixture');
    dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: 'resourcepacks/Aurora-Welcome.zip', kind: 'resource_pack', source: 'resource_pack', logicalId: 'aurora-welcome', name: 'Aurora 星轨欢迎资源包', version: '1.0.0', filename: 'Aurora-Welcome.zip', contentBase64: zipBytes.toString('base64') } }), 'fixture upload pack');
    const draftRel = dataOf(await api('POST', '/api/admin/v1/releases', { token: adminToken, body: { channel: 'stable', releaseVersion: '1.0.0', title: '测试初始发行', changelogMd: 'fixture', rolloutPercent: 100 } }), 'fixture create rev1 draft', 201);
    dataOf(await api('POST', `/api/admin/v1/releases/${draftRel.id}/publish`, { token: adminToken, body: {} }), 'fixture publish rev1');
  }
  const originalFiles = dataOf(await api('GET', '/api/admin/v1/files', { token: adminToken }), 'GET inventory').items;
  const seedConfig = originalFiles.find(f => f.path === 'config/aurora-client.toml');
  ok(Boolean(seedConfig) && seedConfig.kind === 'config', 'seed config file found for replace test');
  expectError(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: '../escape.txt', kind: 'config', contentBase64: Buffer.from('x').toString('base64') } }), 422, 'VALIDATION_ERROR', 'unsafe path ../escape.txt rejected');
  const modContent = Buffer.from('Aurora flow-test module binary v1\n', 'utf8');
  const modUpload = dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: 'mods/aurora-flow-test.jar', kind: 'mod', source: 'mod', logicalId: 'aurora-flow-test', name: 'Aurora Flow Test', version: '1.0.0', filename: 'aurora-flow-test.jar', contentBase64: modContent.toString('base64') } }), 'upload new mod file', 201);
  let modFile = modUpload.file || modUpload;
  ok(modUpload.created === true && modFile.sha256 === sha256Hex(modContent), 'new mod uploaded as created=true + sha matches bytes');
  const modBlobFetch = await api('GET', `/cdn/blobs/${modFile.sha256}`, { raw: true });
  ok(modBlobFetch.status === 200 && Buffer.from(await modBlobFetch.arrayBuffer()).equals(modContent), 'uploaded mod blob downloadable byte-for-byte');
  const updatedConfigContent = Buffer.from('# flow-test updated config\n' + fs.readFileSync(path.join(ROOT, 'seed-assets', 'aurora-client.toml')), 'utf8');
  const configOverwrite = dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: seedConfig.path, kind: 'config', source: 'full_bundle', name: seedConfig.name, version: '1.0.0-flow', filename: seedConfig.filename, contentBase64: updatedConfigContent.toString('base64') } }), 'overwrite existing config path');
  ok(configOverwrite.created === true || configOverwrite.created === false, 'overwrite response has boolean created');
  ok(configOverwrite.created === false && configOverwrite.file.sha256 === sha256Hex(updatedConfigContent), 'same-path upload returns 200 created=false and new sha');
  ok(configOverwrite.file.id === seedConfig.id, 'same-path upload keeps managed file id');

  console.log('\n[3] Release lifecycle: draft → validate → publish rev2 (rollout 50 + include)');
  const rev1 = dataOf(await api('GET', '/api/admin/v1/releases?channel=stable', { token: adminToken }), 'list releases').items.find(r => r.revision === 1);
  ok(Boolean(rev1) && rev1.status === 'published', 'seed rev1 found');
  const m1 = await adminManifest(rev1.id);
  assertSnapshotInvariants(m1.envelope.payload, 'rev1 manifest');
  const includeIds = Array.from({ length: 16 }, () => crypto.randomUUID());
  const create2 = await api('POST', '/api/admin/v1/releases', { token: adminToken, body: { channel: 'stable', releaseVersion: '1.0.1-flow', title: '流程测试版本 1.0.1', changelogMd: '- 新增测试模组\n- 更新默认配置', rolloutPercent: 50, rolloutInclude: includeIds } });
  const rev2 = dataOf(create2, 'create rev2 draft', 201);
  ok(rev2.status === 'draft' && rev2.revision === null && rev2.rolloutPercent === 50 && Array.isArray(rev2.rolloutInclude) && rev2.rolloutInclude.length === 16, 'rev2 draft snapshot created with 50% rollout + include list');
  expectError(await api('POST', '/api/admin/v1/releases', { token: adminToken, body: { channel: 'stable', releaseVersion: '1.0.1-flow', title: 'duplicate' } }), 409, 'RELEASE_VERSION_EXISTS', 'duplicate non-rollback releaseVersion rejected');
  const valid2 = dataOf(await api('POST', `/api/admin/v1/releases/${rev2.id}/validate`, { token: adminToken, body: {} }), 'validate rev2');
  ok(valid2.ok === true && Array.isArray(valid2.issues) && valid2.issues.length === 0, 'rev2 validation passes with zero issues');
  const pub2 = dataOf(await api('POST', `/api/admin/v1/releases/${rev2.id}/publish`, { token: adminToken, body: {} }), 'publish rev2', 200);
  ok(pub2.status === 'published' && pub2.revision === 2 && pub2.previousRevision === 1 && pub2.rolloutPercent === 50, 'rev2 published at revision 2 / previousRevision 1 / rollout 50');
  expectError(await api('POST', `/api/admin/v1/releases/${rev2.id}/publish`, { token: adminToken, body: {} }), 409, 'RELEASE_STATE', 'already published release cannot be republished');
  const m2 = await adminManifest(rev2.id);
  const p2 = m2.envelope.payload; assertSnapshotInvariants(p2, 'rev2 manifest');
  ok(p2.revision === 2 && p2.previousRevision === 1 && p2.releaseId === rev2.id && p2.updateType === 'mixed', 'rev2 manifest revision chain + derived mixed type');
  const c2 = new Map(p2.changes.map(c => [c.path, c]));
  ok(c2.get('mods/aurora-flow-test.jar')?.action === 'add' && c2.get('mods/aurora-flow-test.jar')?.sha256 === modFile.sha256 && c2.get('mods/aurora-flow-test.jar')?.size === modContent.length, 'rev2 change list adds new mod with sha + size + downloadUrl');
  ok(c2.get('config/aurora-client.toml')?.action === 'replace' && c2.get('config/aurora-client.toml')?.previousSha256 === seedConfig.sha256 && c2.get('config/aurora-client.toml')?.previousSize === seedConfig.size, 'rev2 change list replaces config with previous sha/size');
  ok(p2.changeSummary.add === 1 && p2.changeSummary.replace === 1 && p2.changeSummary.delete === 0 && p2.changes.length === 2, 'rev2 changeSummary add=1 replace=1 delete=0');
  ok(fileMap(p2).get('config/aurora-client.toml').sha256 === sha256Hex(updatedConfigContent), 'rev2 target files point at updated config');

  console.log('\n[4] Rollout gates and hash bucketing');
  const forcedId = includeIds.find(id => uuidToBucket('stable', rev2.id, id) >= 50);
  ok(Boolean(forcedId), 'found an include-list UUID that would miss the 50% bucket (tests forced include)');
  const normalId = findUuid(rev2.id, b => b >= 50, 'unmatched');
  const lowId = findUuid(rev2.id, b => b < 50, 'matched');
  ok(uuidToBucket('stable', rev2.id, forcedId) >= 50 && uuidToBucket('stable', rev2.id, normalId) >= 50 && uuidToBucket('stable', rev2.id, lowId) < 50, 'bucket test vectors independently computed');
  const forcedToken = await register(forcedId); const normalToken = await register(normalId); const lowToken = await register(lowId);
  const bForced = await bootstrap(forcedToken);
  ok(bForced.matchedRollout === true && bForced.selectedReleaseId === rev2.id && bForced.revision === 2 && bForced.releaseVersion === '1.0.1-flow', 'rolloutInclude forces rev2 for an otherwise-unmatched installation');
  const bNormal = await bootstrap(normalToken);
  ok(bNormal.matchedRollout === false && bNormal.selectedReleaseId === rev1.id && bNormal.revision === 1 && bNormal.manifestSha256 === m1.manifestSha256, 'unmatched installation falls back to previous rev1 manifest');
  ok(bNormal.rolloutPercent === 50, 'bootstrap rolloutPercent describes active rev2 while serving previous rev1');
  const bLow = await bootstrap(lowToken);
  ok(bLow.matchedRollout === true && bLow.selectedReleaseId === rev2.id && bLow.revision === 2, 'bucket-hit installation receives rev2');
  const m2BeforeRollout = (await adminManifest(rev2.id)).manifestSha256;
  const roll75 = dataOf(await api('POST', `/api/admin/v1/releases/${rev2.id}/rollout`, { token: adminToken, body: { rolloutPercent: 75 } }), 'raise rollout to 75', 200);
  ok(roll75.rolloutPercent === 75 && roll75.revision === 2, 'rollout raises active rev2 to 75 without changing revision');
  const roll75again = dataOf(await api('POST', `/api/admin/v1/releases/${rev2.id}/rollout`, { token: adminToken, body: { rolloutPercent: 75 } }), 'rollout 75 idempotent');
  ok(roll75again.rolloutPercent === 75, 'equal rollout value is idempotent below 100');
  expectError(await api('POST', `/api/admin/v1/releases/${rev2.id}/rollout`, { token: adminToken, body: { rolloutPercent: 74 } }), 409, 'ROLLOUT_DECREASE_FORBIDDEN', 'rollout decrease rejected');
  expectError(await api('POST', `/api/admin/v1/releases/${rev2.id}/rollout`, { token: adminToken, body: { rolloutPercent: 101 } }), 422, 'VALIDATION_ERROR', 'rollout >100 rejected');
  const m2AfterRollout = await adminManifest(rev2.id);
  ok(m2AfterRollout.manifestSha256 === m2BeforeRollout && m2AfterRollout.envelope.payload.rolloutPercent === undefined && m2AfterRollout.envelope.payload.revision === 2, 'rollout change does not mutate signed manifest bytes');

  console.log('\n[5] Publish blocked during rollout; rev3 contains an added config file');
  const extraContent = Buffer.from('flow test extra config payload\n', 'utf8');
  const extraUpload = dataOf(await api('POST', '/api/admin/v1/files', { token: adminToken, body: { path: 'config/flow-extra.txt', kind: 'config', source: 'full_bundle', name: 'Flow extra', version: '1.0.0', contentBase64: extraContent.toString('base64') } }), 'upload flow-extra config', 201);
  let extraFile = extraUpload.file || extraUpload;
  const rev3 = dataOf(await api('POST', '/api/admin/v1/releases', { token: adminToken, body: { channel: 'stable', releaseVersion: '1.0.2-flow', title: '流程测试版本 1.0.2', rolloutPercent: 100 } }), 'create rev3 draft', 201);
  expectError(await api('POST', `/api/admin/v1/releases/${rev3.id}/publish`, { token: adminToken, body: {} }), 409, 'ROLLOUT_IN_PROGRESS', 'publish next release blocked while active rollout is 75%');
  dataOf(await api('POST', `/api/admin/v1/releases/${rev2.id}/rollout`, { token: adminToken, body: { rolloutPercent: 100 } }), 'complete rev2 rollout 100', 200);
  const bNormalAfter = await bootstrap(normalToken);
  ok(bNormalAfter.matchedRollout === true && bNormalAfter.selectedReleaseId === rev2.id && bNormalAfter.revision === 2, 'at rollout 100 the previously unmatched installation receives rev2');
  const valid3 = dataOf(await api('POST', `/api/admin/v1/releases/${rev3.id}/validate`, { token: adminToken, body: {} }), 'validate rev3');
  ok(valid3.ok === true, 'rev3 with added config validates');
  const pub3 = dataOf(await api('POST', `/api/admin/v1/releases/${rev3.id}/publish`, { token: adminToken, body: {} }), 'publish rev3 after rev2 completes', 200);
  ok(pub3.status === 'published' && pub3.revision === 3 && pub3.previousRevision === 2, 'rev3 published at revision 3 / previousRevision 2');
  const m3 = await adminManifest(rev3.id); const p3 = m3.envelope.payload;
  assertSnapshotInvariants(p3, 'rev3 manifest');
  ok(p3.changes.length === 1 && p3.changes[0].path === 'config/flow-extra.txt' && p3.changes[0].action === 'add' && p3.changes[0].sha256 === extraFile.sha256 && p3.changeSummary.add === 1 && p3.changeSummary.replace === 0 && p3.changeSummary.delete === 0, 'rev3 manifest diff = one added config file');
  ok(fileMap(p3).get('config/flow-extra.txt').size === extraContent.length, 'rev3 manifest lists new config size');
  ok((await adminManifest(rev2.id)).manifestSha256 === m2.manifestSha256, 'rev2 manifest remains byte-identical after a later release publishes');

  console.log('\n[6] Rollback creates a new published release at revision 4');
  const rb = dataOf(await api('POST', `/api/admin/v1/releases/${rev1.id}/rollback`, { token: adminToken, body: { reason: '自动化流程测试：回滚到初始版本', rolloutPercent: 100 } }), 'rollback to rev1', 201);
  ok(rb.updateType === 'rollback' && rb.rollbackOf === rev1.id && rb.status === 'published' && rb.revision === 4 && rb.previousRevision === 3 && rb.rolloutPercent === 100, 'rollback returns new published release revision 4 / rollbackOf rev1');
  ok(rb.releaseVersion === `${rev1.releaseVersion}-rollback.1` && rb.title === `回滚：${rev1.title}` && rb.changelogMd.includes('自动化流程测试'), 'rollback version/title/changelog derived from target + reason');
  const m4 = await adminManifest(rb.id); const p4 = m4.envelope.payload;
  assertSnapshotInvariants(p4, 'rollback manifest');
  ok(p4.updateType === 'rollback' && p4.revision === 4 && p4.previousRevision === 3 && p4.releaseId === rb.id, 'rollback manifest payload has updateType rollback + revision chain');
  ok(JSON.stringify(p4.files) === JSON.stringify(m1.envelope.payload.files), 'rollback manifest files are the original rev1 snapshot (config restored)');
  const c4 = new Map(p4.changes.map(c => [c.path, c]));
  ok(p4.changes.length === 3 && p4.changeSummary.add === 0 && p4.changeSummary.replace === 1 && p4.changeSummary.delete === 2, 'rollback diff vs rev3: 1 replace + 2 deletes');
  ok(c4.get('config/aurora-client.toml')?.action === 'replace' && c4.get('config/aurora-client.toml')?.sha256 === seedConfig.sha256 && c4.get('config/aurora-client.toml')?.previousSha256 === sha256Hex(updatedConfigContent), 'rollback change restores original config sha and records previous sha');
  ok(c4.get('mods/aurora-flow-test.jar')?.action === 'delete' && c4.get('mods/aurora-flow-test.jar')?.sha256 === null && c4.get('mods/aurora-flow-test.jar')?.size === null, 'rollback change deletes mod with null size/sha (no downloadUrl)');
  ok(c4.get('config/flow-extra.txt')?.action === 'delete' && c4.get('config/flow-extra.txt')?.previousSha256 === extraFile.sha256, 'rollback change deletes added extra config with previousSha');
  const bAfterRollback = await bootstrap(normalToken);
  ok(bAfterRollback.selectedReleaseId === rb.id && bAfterRollback.revision === 4 && bAfterRollback.releaseVersion === rb.releaseVersion && bAfterRollback.manifestSha256 === m4.manifestSha256 && bAfterRollback.updatePolicy === 'required', 'bootstrap now points all clients to the new rollback revision 4');
  ok((await adminManifest(rev1.id)).manifestSha256 === m1.manifestSha256 && (await adminManifest(rev2.id)).manifestSha256 === m2.manifestSha256, 'rev1/rev2 historical manifests unchanged after rollback');

  console.log('\n[7] Scheduler: scheduled release + scheduled announcement');
  const rev5 = dataOf(await api('POST', '/api/admin/v1/releases', { token: adminToken, body: { channel: 'stable', releaseVersion: '1.0.3-flow', title: '流程测试版本 1.0.3（定时）', rolloutPercent: 100 } }), 'create rev5 scheduled draft', 201);
  const schedAt = new Date(Date.now() + 3500).toISOString();
  const scheduled = dataOf(await api('POST', `/api/admin/v1/releases/${rev5.id}/publish`, { token: adminToken, body: { publishAt: schedAt } }), 'schedule rev5 publish', 200);
  ok(scheduled.status === 'scheduled' && scheduled.revision === null && scheduled.publishAt === schedAt, 'future publishAt stores rev5 as scheduled (not yet revisioned)');
  const pub5 = await waitFor(async () => {
    const items = dataOf(await api('GET', '/api/admin/v1/releases?channel=stable', { token: adminToken }), 'poll releases').items;
    const r = items.find(x => x.id === rev5.id);
    return r && r.status === 'published' ? r : null;
  }, 'scheduled rev5 publish');
  ok(pub5.revision === 5 && pub5.previousRevision === 4 && pub5.status === 'published', 'scheduler published rev5 as revision 5 / previousRevision 4');
  const m5 = await adminManifest(rev5.id);
  assertSnapshotInvariants(m5.envelope.payload, 'scheduled rev5 manifest');
  ok(m5.envelope.payload.revision === 5 && m5.envelope.payload.previousRevision === 4, 'scheduler generated signed manifest with chained revision 5');
  const bAfterRev5 = await bootstrap(normalToken);
  ok(bAfterRev5.selectedReleaseId === rev5.id && bAfterRev5.revision === 5, 'bootstrap serves scheduled-published rev5');

  const annTitle = '流程测试公告 ' + Date.now();
  const dirtyHtml = '<h2>维护通知</h2><p><strong>安全测试</strong><script>alert(1)</script><a href="javascript:alert(2)" onclick="x">bad</a><a href="https://example.com/ok" onclick="evil()">good</a><img src=x onerror=alert(3)><iframe src="https://evil.example"></iframe></p>';
  const ann = dataOf(await api('POST', '/api/admin/v1/announcements', { token: adminToken, body: { title: annTitle, bodyHtml: dirtyHtml, severity: 'warning', pinned: true, pinnedOrder: 100, popup: true, targetChannels: ['stable'], targetVersions: ['1.0.0'] } }), 'create draft announcement', 201);
  ok(ann.status === 'draft' && ann.revision === 0, 'new announcement starts draft revision 0');
  ok(!/<script|<iframe|onclick|onerror|javascript:/i.test(ann.bodyHtml) && /<h2>维护通知<\/h2>/.test(ann.bodyHtml) && /https:\/\/example\.com\/ok/.test(ann.bodyHtml), 'announcement HTML sanitizer strips scripts/iframes/event attrs/javascript URLs and keeps safe markup/links');
  ok(ann.bodyHtml.includes('rel="noopener noreferrer"') && ann.targetChannels[0] === 'stable' && ann.pinned === true && ann.popup === true, 'sanitized link gets rel=noopener and targets/flags saved');
  const annPatched = dataOf(await api('PATCH', `/api/admin/v1/announcements/${ann.id}`, { token: adminToken, body: { title: annTitle + '（更新）' } }), 'patch draft announcement');
  ok(annPatched.title.endsWith('（更新）') && annPatched.status === 'draft', 'draft announcement patch persists');
  const annScheduledAt = new Date(Date.now() + 3500).toISOString();
  const annScheduled = dataOf(await api('POST', `/api/admin/v1/announcements/${ann.id}/publish`, { token: adminToken, body: { publishAt: annScheduledAt } }), 'schedule announcement');
  ok(annScheduled.status === 'scheduled' && annScheduled.revision === 0, 'future announcement publish stored as scheduled revision 0');
  const annPublished = await waitFor(async () => {
    const items = dataOf(await api('GET', '/api/admin/v1/announcements', { token: adminToken }), 'poll announcements').items;
    const a = items.find(x => x.id === ann.id);
    return a && a.status === 'published' && a.revision === 1 ? a : null;
  }, 'scheduled announcement publish');
  ok(annPublished.publishedAt && annPublished.revision === 1, 'scheduler publishes scheduled announcement and bumps revision to 1');
  const launcherAnn = dataOf(await api('GET', '/api/launcher/v1/announcements?channel=stable&launcherVersion=0.3.0-flow', { token: normalToken }), 'launcher announcements');
  const seen = launcherAnn.items.find(a => a.id === ann.id);
  ok(Boolean(seen) && seen.read === false && seen.popup === true && seen.pinned === true && seen.severity === 'warning', 'published targeted announcement visible to launcher with read=false');
  const marked = dataOf(await api('POST', `/api/launcher/v1/announcements/${ann.id}/read`, { token: normalToken, body: { revision: annPublished.revision } }), 'mark announcement read');
  ok(marked.ok === true && Boolean(marked.readAt), 'launcher mark-read persists');
  const afterRead = dataOf(await api('GET', '/api/launcher/v1/announcements?channel=stable', { token: normalToken }), 'launcher announcements after read');
  ok(afterRead.items.find(a => a.id === ann.id).read === true, 'launcher list reflects read=true');
  expectError(await api('PATCH', `/api/admin/v1/announcements/${ann.id}`, { token: adminToken, body: { title: 'cannot edit' } }), 409, 'ANNOUNCEMENT_STATE', 'published announcement cannot be edited');
  const offline = dataOf(await api('POST', `/api/admin/v1/announcements/${ann.id}/offline`, { token: adminToken, body: {} }), 'offline announcement');
  ok(offline.status === 'offline', 'published announcement can be taken offline');
  const afterOffline = dataOf(await api('GET', '/api/launcher/v1/announcements?channel=stable', { token: normalToken }), 'launcher announcements after offline');
  ok(!afterOffline.items.some(a => a.id === ann.id), 'offline announcement disappears from launcher list');
  const deletedAnn = dataOf(await api('DELETE', `/api/admin/v1/announcements/${ann.id}`, { token: adminToken }), 'delete offline announcement');
  ok(deletedAnn.ok === true, 'offline announcement can be deleted');

  console.log('\n[8] Inventory delete does not touch historical manifests/blobs');
  dataOf(await api('DELETE', `/api/admin/v1/files/${modFile.id}`, { token: adminToken }), 'delete mod from inventory');
  dataOf(await api('DELETE', `/api/admin/v1/files/${extraFile.id}`, { token: adminToken }), 'delete extra config from inventory');
  const finalFiles = dataOf(await api('GET', '/api/admin/v1/files', { token: adminToken }), 'GET inventory after deletes').items;
  ok(!finalFiles.some(f => f.path === 'mods/aurora-flow-test.jar') && !finalFiles.some(f => f.path === 'config/flow-extra.txt'), 'deleted paths removed from current inventory');
  const m3After = await adminManifest(rev3.id);
  ok(m3After.manifestSha256 === m3.manifestSha256 && fileMap(m3After.envelope.payload).has('mods/aurora-flow-test.jar') && fileMap(m3After.envelope.payload).has('config/flow-extra.txt'), 'historical rev3 manifest still contains its snapshot after inventory deletes');
  const blobAfter = await api('GET', `/cdn/blobs/${modFile.sha256}`, { raw: true });
  ok(blobAfter.status === 200 && Buffer.from(await blobAfter.arrayBuffer()).equals(modContent), 'content-addressed blob still servable after inventory entry deleted');

  console.log('\n[9] Audit trail + cleanup');
  const audits = dataOf(await api('GET', '/api/admin/v1/audit-logs?limit=500', { token: adminToken }), 'GET audit trail').items;
  const actions = new Set(audits.map(a => a.action));
  for (const wanted of ['file.upload', 'file.delete', 'release.create', 'release.publish', 'release.rollout', 'release.rollback', 'announcement.create', 'announcement.update', 'announcement.publish', 'announcement.offline', 'announcement.delete', 'channel.update']) {
    ok(actions.has(wanted), `audit trail includes ${wanted}`);
  }
  ok(audits.some(a => a.actorEmail === 'system@aurora.local' && a.action === 'announcement.publish'), 'scheduler actions are audited as system actor');
  const logout = dataOf(await api('POST', '/api/admin/v1/auth/logout', { token: adminToken }), 'admin logout');
  ok(logout.ok === true, 'admin logout ok');
  console.log(`\n=== PASS: ${passed} lifecycle checks ===`);
}

main().catch((err) => {
  console.error('\n=== FAIL ===');
  console.error(err.stack || err.message);
  console.error(`Passed: ${passed}; total checks reached: ${checks.length}`);
  process.exitCode = 1;
});
