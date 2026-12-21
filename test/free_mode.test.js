/** ScanPlate free mode (the default): every feature for everyone, ₹0, no payments, account deletion works. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 6100 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}/api`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scanplate-free-'));
let server;
const call = async (method, url, body, token) => {
  const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const signup = async (body) => {
  const email = `free${Date.now()}${Math.random().toString(36).slice(2, 6)}@test.io`;
  return call('POST', '/owner/signup', { ...body, email });
};

test.before(async () => {
  const env = { ...process.env, PORT: String(PORT), DB_FILE: path.join(dir, 'db.json'), OCR_PRELOAD: '0', SMTP_PASS: '', AUTH_RATE_MAX: '5000', RATE_LIMIT_MAX: '5000' };
  delete env.FREE_MODE;
  server = spawn('node', [path.join(__dirname, '../src/server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 40; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch (_) {} await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('server did not start');
});
test.after(async () => {
  if (server) { const done = new Promise((r) => server.once('exit', r)); server.kill(); await done; }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('catalogue: every plan costs ₹0, no trial, no payment links, ScanPlate brand', async () => {
  const c = await call('GET', '/owner/plans');
  assert.equal(c.freeMode, true);
  assert.equal(c.appPaymentLinks, false);
  assert.equal(c.trialEnabled, false);
  assert.equal(c.brandName, 'ScanPlate');
  assert.ok(c.plans.every((p) => p.price === 0));
});

test('signup without a plan gets every feature, never expires, and cannot be charged', async () => {
  const r = await signup({ name: 'Free Dhaba', ownerName: 'Owner', phone: '9333333333', password: 'secret1' });
  assert.equal(r.status, 201);
  assert.equal(r.needsPayment, false);
  const sub = r.restaurant.subscription;
  assert.equal(sub.status, 'active');
  assert.equal(sub.planName, 'Free');
  for (const k of ['ordering', 'analytics', 'customers', 'reservations', 'inventory', 'tableSpecificQr', 'menuScheduling', 'offers', 'addons', 'dishBadges']) assert.equal(sub.features[k], true, k);
  assert.equal(sub.features.templates.length, 14);
  assert.equal(sub.features.qrThemes.length, 10);
  assert.equal(r.restaurant.pendingPayment, null);
  const pay = await call('POST', '/owner/subscription/checkout-link', { plan: 'ultra' }, r.token);
  assert.equal(pay.status, 400);
  assert.match(pay.message, /free/i);
  // a feature that used to be Ultra-only works straight away
  assert.equal((await call('GET', '/owner/customers', null, r.token)).status, 200);
  // the public menu is live
  const code = r.restaurant.links.menuUrl.split('/m/')[1];
  const menu = await call('GET', `/menu/${code}`);
  assert.equal(menu.status, 200);
  assert.notEqual(menu.live, false);
});

test('delete account needs the password, then removes the restaurant and its menu', async () => {
  const r = await signup({ name: 'Bye Cafe', ownerName: 'Owner', phone: '9444444444', password: 'secret1' });
  assert.equal(r.status, 201);
  assert.equal((await call('POST', '/owner/account/delete', { password: 'wrong' }, r.token)).status, 403);
  assert.equal((await call('POST', '/owner/account/delete', { password: 'secret1' }, r.token)).status, 200);
  assert.equal((await call('GET', '/owner/me', null, r.token)).status, 404);
  assert.equal((await call('POST', '/owner/login', { phone: '9444444444', password: 'secret1' })).status, 401);
  const code = r.restaurant.links.menuUrl.split('/m/')[1];
  assert.equal((await call('GET', `/menu/${code}`)).status, 404);
  // the number can sign up again
  assert.equal((await call('POST', '/owner/check-phone', { phone: '9444444444' })).status, 200);
});

test('owner can customise a premium light design; a new design starts clean', async () => {
  const r = await signup({ name: 'Look Cafe', ownerName: 'Owner', phone: '9333333344', password: 'secret1' });
  const set = (b) => call('PATCH', '/owner/theme', b, r.token);
  const a = await set({ template: 'rajwada', headerLook: 'gulabi', cardLook: 'mogra', logoSize: 's', brandColor: '#1D4E89' });
  assert.equal(a.status, 200);
  assert.deepEqual([a.theme.headerLook, a.theme.cardLook, a.theme.logoSize, a.theme.brandColor], ['gulabi', 'mogra', 's', '#1D4E89']);
  const code = r.restaurant.links.menuUrl.split('/m/')[1];
  assert.equal((await call('GET', '/menu/' + code)).restaurant.theme.headerLook, 'gulabi');
  for (const b of [{ headerLook: 'x' }, { cardLook: 7 }, { logoSize: 'xl' }, { brandColor: '#FFFFFF' }]) assert.equal((await set(b)).status, 400);
  const n = await set({ template: 'poster' });
  assert.deepEqual([n.theme.headerLook, n.theme.cardLook, n.theme.logoSize, n.theme.brandColor], ['', '', 's', '']);
  assert.ok((await call('GET', '/owner/plans')).brandColors.length >= 8);
});

test('owner edits everything on the menu: sizes, sections, dishes', async () => {
  const r = await signup({ name: 'Edit Cafe', ownerName: 'Owner', phone: '9222222227', password: 'secret1' });
  const add = (b) => call('POST', '/owner/menu/items', b, r.token);
  const pizza = (await add({ name: 'Pizza', price: 100, category: 'Pizza', variants: [{ name: 'Small', price: 100 }, { name: 'Large', price: 200 }] })).item;
  await add({ name: 'Tea', price: 10, category: 'Wrap / Tea' });
  await add({ name: 'Coffee', price: 20, category: 'Coffee' });
  const [small] = pizza.variants;
  const up = await call('PATCH', `/owner/menu/items/${pizza.id}`, { variants: [{ ...small, price: 120 }, { name: 'Medium', price: 150 }] }, r.token);
  assert.deepEqual(up.item.variants.map((v) => [v.name, v.price]), [['Small', 120], ['Medium', 150]]);
  assert.equal(up.item.variants[0].id, small.id);
  assert.equal((await call('PATCH', `/owner/menu/items/${pizza.id}`, { variants: [{ name: '', price: 1 }] }, r.token)).status, 422);
  assert.deepEqual((await call('PATCH', `/owner/menu/items/${pizza.id}`, { variants: [] }, r.token)).item.variants, []);
  // rename + reorder in one go, timings follow the new name
  await call('PUT', '/owner/menu/schedule', { schedule: { 'Wrap / Tea': { from: '07:00', to: '11:00' } } }, r.token);
  const c = await call('PUT', '/owner/menu/categories', { categories: ['Coffee', 'Wrap / Tea', 'Pizza'], renames: { 'Wrap / Tea': 'Chai' } }, r.token);
  assert.deepEqual(c.categories, ['Coffee', 'Chai', 'Pizza']);
  let me = (await call('GET', '/owner/me', null, r.token)).restaurant;
  assert.equal(me.categorySchedule.Chai.from, '07:00');
  assert.equal(me.items.find((i) => i.name === 'Tea').category, 'Chai');
  // renaming onto an existing section merges, never duplicates
  assert.deepEqual((await call('PUT', '/owner/menu/categories', { renames: { Coffee: 'Chai' } }, r.token)).categories, ['Chai', 'Pizza']);
  // delete: move the dishes, or remove them too
  assert.equal((await call('POST', '/owner/menu/categories/delete', { name: 'Chai', moveTo: 'Nope' }, r.token)).status, 422);
  assert.equal((await call('POST', '/owner/menu/categories/delete', { name: 'Chai', moveTo: 'Pizza' }, r.token)).moved, 2);
  assert.equal((await call('POST', '/owner/menu/categories/delete', { name: 'Pizza' }, r.token)).deleted, 3);
  me = (await call('GET', '/owner/me', null, r.token)).restaurant;
  assert.deepEqual([me.items.length, me.categories.length], [0, 0]);
});
