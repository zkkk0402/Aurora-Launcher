// Isolated end-to-end test for Mod / texture library and sync API.
// Usage: node server/sync_test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmpRoot = path.join(ROOT, `.test-sync-${process.pid}`);

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function waitReady(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url + '/healthz');
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become ready');
}

let passed = 0;
const check = (cond, name) => {
  assert.ok(cond, name);
  passed += 1;
  console.log('  ok -', name);
};

let child;
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(__dirname, 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      AURORA_PORT: String(port),
      AURORA_PUBLIC_URL: base,
      AURORA_DB_PATH: path.join(tmpRoot, 'test.db'),
      AURORA_SYNC_BLOB_DIR: path.join(tmpRoot, 'sync-blobs'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  child.stderr.on('data', (d) => { serverErr += d.toString(); });
  await waitReady(base);

  // 1. auth required for admin sync endpoints
  {
    const r = await fetch(`${base}/api/admin/v1/sync/assets?kind=mod`);
    check(r.status === 401, 'admin sync endpoints require login (401)');
  }

  const loginRes = await fetch(`${base}/api/admin/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@aurora.local', password: 'AuroraAdmin!2026' }),
  });
  assert.equal(loginRes.status, 200, 'admin login 200');
  const token = (await loginRes.json()).data.token;
  const authHeaders = { Authorization: `Bearer ${token}` };

  const api = async (method, route, body, raw = false) => {
    const headers = { ...authHeaders };
    let payload;
    if (body !== undefined) {
      if (raw) { headers['Content-Type'] = 'application/octet-stream'; payload = body; }
      else { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    }
    const r = await fetch(base + route, { method, headers, body: payload });
    const j = await r.json();
    return { status: r.status, body: j };
  };

  // 2. initial state & public player manifest
  {
    const { status, body } = await api('GET', '/api/admin/v1/sync/assets?kind=mod');
    check(status === 200 && body.data.items.length === 0 && body.data.sync.revision === 0, 'initial mod library empty at revision 0');
    const pub = await (await fetch(`${base}/api/sync/v1/manifest`)).json();
    check(pub.data.mod.revision === 0 && pub.data.mod.files.length === 0 && pub.data.texture.revision === 0, 'public manifest reachable without login');
  }

  // 3. upload auto-save (not yet synced to players)
  const sodium1 = crypto.randomBytes(32768);
  const sodium2 = crypto.randomBytes(41000);
  const iris1 = crypto.randomBytes(20000);
  const texture1 = crypto.randomBytes(50000);
  {
    const { status, body } = await api('POST', '/api/admin/v1/sync/assets?kind=mod&filename=' + encodeURIComponent('sodium.jar'), sodium1, true);
    check(status === 201 && body.data.created && body.data.item.sha256 === sha256(sodium1), 'upload mod auto-saves with correct sha256 (201)');
    check(body.data.item.synced === false && body.data.sync.pendingChanges && body.data.sync.added === 1, 'newly saved mod marked pending (not synced yet)');
    const pub = await (await fetch(`${base}/api/sync/v1/manifest`)).json();
    check(pub.data.mod.files.length === 0, 'player manifest unchanged before clicking sync');

    // path traversal rejected
    const bad = await api('POST', '/api/admin/v1/sync/assets?kind=mod&filename=' + encodeURIComponent('../evil.jar'), sodium1, true);
    check(bad.status === 422, 'path traversal filename rejected (422)');

    // second mod + texture uploads
    await api('POST', '/api/admin/v1/sync/assets?kind=mod&filename=iris.jar', iris1, true);
    const tRes = await api('POST', '/api/admin/v1/sync/assets?kind=texture&filename=' + encodeURIComponent('材质包 Faithful.zip'), texture1, true);
    check(tRes.status === 201 && tRes.body.data.item.filename === '材质包 Faithful.zip', 'unicode texture filename supported');
  }

  // 4. sync mod pushes snapshot to players (independent from texture)
  {
    const { status, body } = await api('POST', '/api/admin/v1/sync/publish', { kind: 'mod' });
    check(status === 200 && body.data.changed && body.data.revision === 1 && body.data.sync.fileCount === 2, 'mod sync publishes revision 1');
    const pub = await (await fetch(`${base}/api/sync/v1/manifest`)).json();
    check(pub.data.mod.files.length === 2 && pub.data.mod.revision === 1 && pub.data.texture.revision === 0, 'player sees mod snapshot only, texture untouched');

    // download blob + Range + sha256 integrity
    const f = pub.data.mod.files.find((x) => x.filename === 'sodium.jar');
    const dl = await fetch(base + f.url);
    const buf = Buffer.from(await dl.arrayBuffer());
    check(dl.status === 200 && sha256(buf) === sha256(sodium1), 'player downloads mod blob byte-identical');

    const range = await fetch(base + f.url, { headers: { Range: 'bytes=0-99' } });
    check(range.status === 206 && Number(range.headers.get('content-length')) === 100, 'blob download supports HTTP Range (206)');

    // idempotent sync does not bump revision
    const again = await api('POST', '/api/admin/v1/sync/publish', { kind: 'mod' });
    check(again.body.data.changed === false && again.body.data.revision === 1, 'clicking sync with no changes is idempotent (revision stays 1)');
  }

  // 5. replace same filename updates existing entry (case-insensitive), removal on next sync
  {
    const rep = await api('POST', '/api/admin/v1/sync/assets?kind=mod&filename=SODIUM.JAR', sodium2, true);
    check(rep.status === 200 && rep.body.data.created === false && rep.body.data.item.sha256 === sha256(sodium2), 're-upload same filename replaces record instead of duplicating');
    const list = await api('GET', '/api/admin/v1/sync/assets?kind=mod');
    check(list.body.data.items.length === 2, 'mod list still has 2 records after replacement');
    check(list.body.data.sync.updated === 1 && list.body.data.sync.pendingChanges, 'diff detects 1 updated file pending sync');

    // delete iris from library: not yet removed from player manifest until sync
    const irisItem = list.body.data.items.find((i) => i.filename.toLowerCase() === 'iris.jar');
    await api('DELETE', '/api/admin/v1/sync/assets/' + irisItem.id);
    let pub = await (await fetch(`${base}/api/sync/v1/manifest`)).json();
    check(pub.data.mod.files.some((f) => f.filename === 'iris.jar'), 'deleting from library does not affect players until sync clicked');

    const delDiff = (await api('GET', '/api/admin/v1/sync/state')).body.data.mod;
    check(delDiff.removed === 1 && delDiff.updated === 1, 'diff tracks both removed (1) and updated (1) before sync');

    await api('POST', '/api/admin/v1/sync/publish', { kind: 'mod' });
    pub = await (await fetch(`${base}/api/sync/v1/manifest`)).json();
    check(pub.data.mod.revision === 2 && pub.data.mod.files.length === 1 && pub.data.mod.files[0].filename === 'SODIUM.JAR', 'after sync players get updated single file and removal applied');

    const dl = await fetch(base + pub.data.mod.files[0].url);
    check(sha256(Buffer.from(await dl.arrayBuffer())) === sha256(sodium2), 'updated file downloads new content with matching sha256');
  }

  // 6. texture sync independently + publish all
  {
    await api('POST', '/api/admin/v1/sync/publish', { kind: 'all' });
    const pub = await (await fetch(`${base}/api/sync/v1/manifest`)).json();
    check(pub.data.texture.revision === 1 && pub.data.texture.files.length === 1 && pub.data.mod.revision === 2, 'publish all syncs texture without bumping unchanged mod');
  }

  // 7. public announcements endpoint works without auth
  {
    const r = await fetch(`${base}/api/sync/v1/announcements?channel=stable`);
    const j = await r.json();
    check(r.status === 200 && Array.isArray(j.data.items), 'public sync announcements endpoint returns items without token');
  }

  // 8. overview includes new counts
  {
    const ov = await api('GET', '/api/admin/v1/dashboard/overview');
    check(ov.body.data.counts.modAssets === 1 && ov.body.data.counts.textureAssets === 1, 'overview exposes modAssets / textureAssets counts');
  }

  console.log(`\nALL SYNC API TESTS PASSED (${passed} assertions)`);
} catch (err) {
  console.error('SYNC API TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  if (child) child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { console.warn('cleanup warning:', e.message); }
}
