/** No published password or key works, and sub-admins can do exactly what they were given. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const OLD_PW = '9413879444';
const OLD_KEYS = ['qr_menu_super_secure_stateless_secret_key_2026', 'change-me'];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scanplate-sec-'));
const DB = path.join(dir, 'db.json');
const servers = [];

async function start(extra = {}, db = DB) {
  const port = 7000 + Math.floor(Math.random() * 900);
  const env = { ...process.env, PORT: String(port), DB_FILE: db, OCR_PRELOAD: '0', SMTP_PASS: '', AUTH_RATE_MAX: '5000', RATE_LIMIT_MAX: '5000', ADMIN_EMAIL: 'boss', ADMIN_PASSWORD: 'pw-test-1', JWT_SECRET: '', ...extra };
  const p = spawn('node', [path.join(__dirname, '../src/server.js')], { env, stdio: 'ignore' });
  servers.push(p);
  const base = `http://127.0.0.1:${port}/api`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {} await new Promise((r) => setTimeout(r, 200)); }
  const call = async (method, url, body, token) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const stop = async () => { if (p.exitCode === null) { const d = new Promise((r) => p.once('exit', r)); p.kill(); await d; } };
  return { call, stop };
}
test.after(async () => { for (const p of servers) p.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test('the old default password and old user names are refused, whatever the server is set to', async () => {
  for (const pw of ['', OLD_PW]) {
    const s = await start({ ADMIN_PASSWORD: pw }, path.join(dir, `d${pw.length}`, 'db.json'));
    for (const u of ['boss', 'piyushassudani', 'admin@qrmenu.pro']) for (const p of [OLD_PW, '', undefined]) assert.notEqual((await s.call('POST', '/admin/login', { username: u, password: p })).status, 200);
    await s.stop();
  }
});

test('tokens signed with a published key are refused; the generated key survives a restart', async () => {
  let s = await start({ JWT_SECRET: 'change-me' });
  for (const k of OLD_KEYS) assert.equal((await s.call('GET', '/admin/export', null, jwt.sign({ role: 'superadmin', email: 'boss' }, k))).status, 401);
  const { token } = await s.call('POST', '/admin/login', { username: 'boss', password: 'pw-test-1' });
  assert.equal((await s.call('GET', '/admin/export', null, token)).status, 200);
  await s.stop();
  assert.equal(fs.statSync(path.join(dir, '.jwt-secret')).mode & 0o777, 0o600);
  s = await start();
  assert.equal((await s.call('GET', '/admin/export', null, token)).status, 200);
  await s.stop();
});

test('an old default password saved from the console cannot lock the admin out', async () => {
  const d = path.join(dir, 'saved'); fs.mkdirSync(d);
  const db = path.join(d, 'db.json');
  let s = await start({}, db); await s.stop();
  const j = JSON.parse(fs.readFileSync(db, 'utf8'));
  process.env.DB_FILE = path.join(d, 'unused.json'); // saas.js loads the database module
  j.adminConfig.admin = { email: 'boss', ...require('../src/services/saas').hashPassword(OLD_PW) };
  assert.ok(j.adminConfig.admin.hash);
  fs.writeFileSync(db, JSON.stringify(j));
  s = await start({}, db);
  assert.equal((await s.call('POST', '/admin/login', { username: 'boss', password: OLD_PW })).status, 403);
  assert.equal((await s.call('POST', '/admin/login', { username: 'boss', password: 'pw-test-1' })).status, 200);
  await s.stop();
});

test('sub-admins: every route follows its permission, unlisted routes are closed, changes apply at once', async () => {
  const s = await start();
  const { call } = s;
  const boss = (await call('POST', '/admin/login', { username: 'boss', password: 'pw-test-1' })).token;
  const NONE = Object.fromEntries(['restaurants_view', 'restaurants_create', 'restaurants_edit', 'restaurants_delete', 'payments_view', 'payments_verify', 'payments_delete', 'coupons_view', 'coupons_manage', 'orders_view', 'settings_manage'].map((k) => [k, false]));
  const sub = (await call('POST', '/admin/subadmins', { username: 'helper', password: 'secret1', permissions: NONE }, boss)).subAdmin;
  const tok = (await call('POST', '/admin/login', { username: 'helper', password: 'secret1' })).token;
  const give = (p) => call('PATCH', `/admin/subadmins/${sub.id}`, { permissions: { ...NONE, ...p } }, boss);

  // every route in the file, tried with no permission at all
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/admin.js'), 'utf8');
  const routes = [...src.matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)].map((m) => [m[1].toUpperCase(), m[2]]).filter(([, p]) => p !== '/login');
  assert.ok(routes.length > 45);
  const open = [];
  for (const [m, p] of routes) for (const u of [p, `${p}/`, p.toUpperCase()]) if ((await call(m, `/admin${u.replace(/:\w+/gi, 'x')}`, m === 'GET' ? null : {}, tok)).status !== 403) open.push(`${m} ${p}`);
  assert.deepEqual([...new Set(open)].sort(), ['GET /me', 'GET /overview', 'GET /plans', 'GET /settings', 'POST /push/unsubscribe', 'POST /restaurants/bulk']);
  for (const action of ['delete', 'suspend', 'activate', 'change_plan', 'extend_trial']) assert.equal((await call('POST', '/admin/restaurants/bulk', { action, ids: ['x'], plan: 'growth' }, tok)).status, 403, action);

  const r = (await call('POST', '/admin/restaurants', { name: 'Test', phone: '9822222222' }, boss)).restaurant;
  assert.deepEqual((await call('GET', '/admin/overview', null, tok)).expiringSoon, []);
  await give({ restaurants_view: true, restaurants_edit: true });
  assert.equal((await call('GET', `/admin/restaurants/${r.id}`, null, tok)).status, 200);
  assert.equal((await call('PATCH', `/admin/restaurants/${r.id}/toggle-status`, {}, tok)).status, 200);
  assert.equal((await call('DELETE', `/admin/restaurants/${r.id}`, null, tok)).status, 403);
  await give({ restaurants_delete: true });
  assert.equal((await call('DELETE', `/admin/restaurants/${r.id}`, null, tok)).status, 200);

  // staff managers cannot raise themselves or others above their own access
  await give({ settings_manage: true });
  assert.equal((await call('PATCH', `/admin/subadmins/${sub.id}`, { permissions: { restaurants_delete: true } }, tok)).status, 403);
  assert.equal((await call('POST', '/admin/subadmins', { username: 'friend', password: 'secret1', permissions: { ...NONE, payments_delete: true } }, tok)).status, 403);
  assert.equal((await call('POST', '/admin/subadmins', { username: 'friend', password: 'secret1', permissions: NONE }, tok)).status, 200);
  const strong = (await call('POST', '/admin/subadmins', { username: 'strong', password: 'secret1', permissions: { ...NONE, payments_delete: true } }, boss)).subAdmin;
  assert.equal((await call('PATCH', `/admin/subadmins/${strong.id}`, { password: 'hijack1' }, tok)).status, 403);
  assert.equal((await call('DELETE', `/admin/subadmins/${strong.id}`, null, tok)).status, 403);
  assert.equal((await call('GET', '/admin/export', null, tok)).status, 403);

  await call('PATCH', `/admin/subadmins/${sub.id}`, { isActive: false }, boss);
  assert.equal((await call('GET', '/admin/me', null, tok)).status, 401);
  await s.stop();
});
