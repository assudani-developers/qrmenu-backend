/** Admin-only account creation, direct-link orders (pickup / delivery) and the guest CRM. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 6500 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}/api`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scanplate-crm-'));
let server, admin, owner, slug, dish;
const call = async (method, url, body, token) => {
  const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let j = {};
  try { j = JSON.parse(text); } catch (_) {}
  return { status: r.status, text, ...j };
};

test.before(async () => {
  const env = { ...process.env, PORT: String(PORT), DB_FILE: path.join(dir, 'db.json'), OCR_PRELOAD: '0', SMTP_PASS: '', AUTH_RATE_MAX: '5000', RATE_LIMIT_MAX: '5000', ADMIN_EMAIL: 'a@t.io', ADMIN_PASSWORD: 'pw-test-1' };
  delete env.FREE_MODE;
  server = spawn('node', [path.join(__dirname, '../src/server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 40; i++) { try { if ((await fetch(BASE + '/health')).ok) break; } catch (_) {} await new Promise((r) => setTimeout(r, 250)); }
  admin = (await call('POST', '/admin/login', { email: 'a@t.io', password: 'pw-test-1' })).token;
  assert.ok(admin);
});
test.after(async () => {
  if (server) { const done = new Promise((r) => server.once('exit', r)); server.kill(); await done; }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('admin closes sign-ups: nobody can register, admin still creates working logins', async () => {
  assert.equal((await call('GET', '/owner/plans')).signupsOpen, true);
  assert.equal((await call('PUT', '/admin/settings', { signupsOpen: false }, admin)).status, 200);
  assert.equal((await call('GET', '/owner/plans')).signupsOpen, false);
  assert.equal((await call('POST', '/owner/check-phone', { phone: '9811111111' })).status, 403);
  assert.equal((await call('POST', '/owner/signup', { name: 'Sneaky', ownerName: 'Sam', phone: '9811111111', password: 'secret1', email: 's@t.io' })).status, 403);

  assert.equal((await call('POST', '/admin/restaurants', { name: 'No Phone' }, admin)).status, 422);
  const c = await call('POST', '/admin/restaurants', { name: 'Admin Made', ownerName: 'Asha', phone: '+91 98222 22222' }, admin);
  assert.equal(c.status, 201);
  assert.equal(c.credentials.phone, '9822222222');
  assert.match(c.credentials.loginUrl, /\/app\/$/);
  assert.equal((await call('POST', '/admin/restaurants', { name: 'Copy', phone: '9822222222' }, admin)).status, 409);
  const l = await call('POST', '/owner/login', { phone: c.credentials.phone, password: c.credentials.password });
  assert.equal(l.status, 200);
  // Older app builds may prepend +91, 91, 0, spaces or hyphens on login.
  for (const variant of ['+919822222222', '+91 98222 22222', '919822222222', '09822222222', '98222-22222']) {
    const vl = await call('POST', '/owner/login', { phone: variant, password: c.credentials.password });
    assert.equal(vl.status, 200, `login should succeed for ${variant}`);
  }
  assert.equal((await call('POST', '/owner/login', { phone: '+919822222222', password: 'wrong' })).status, 401);
  owner = l.token; slug = l.restaurant.shortId;
  assert.match(l.restaurant.links.orderUrl, /\?order=1$/);
  assert.ok(!fs.readFileSync(path.join(dir, 'db.json'), 'utf8').includes(c.credentials.password));
});

test('an account without an email cannot be taken over through forgot password', async () => {
  const r = await call('POST', '/owner/forgot-password', { login: '9822222222', email: 'attacker@evil.io' });
  assert.equal(r.status, 422);
  assert.equal((await call('GET', '/owner/me', null, owner)).restaurant.email, '');
});

test('sub-admins need the permission to create accounts or reopen sign-ups', async () => {
  await call('POST', '/admin/subadmins', { username: 'helper', password: 'secret1', permissions: { restaurants_create: false } }, admin);
  const { token } = await call('POST', '/admin/login', { username: 'helper', password: 'secret1' });
  assert.equal((await call('POST', '/admin/restaurants', { name: 'X', phone: '9833333333' }, token)).status, 403);
  assert.equal((await call('PUT', '/admin/settings', { signupsOpen: true }, token)).status, 403);
});

test('direct orders: off by default, then pickup and delivery with charges, minimum and address', async () => {
  dish = (await call('POST', '/owner/menu/items', { name: 'Thali', category: 'Main', price: 200 }, owner)).item;
  const items = [{ dishId: dish.id, qty: 1 }];
  const guest = { name: 'Neha', phone: '9876500000' };
  assert.equal((await call('POST', '/orders', { slug, orderType: 'takeaway', items, ...guest })).status, 403);
  assert.equal((await call('PATCH', '/owner/store', { deliveryFee: -5 }, owner)).status, 400);
  await call('PATCH', '/owner/store', { pickup: true, delivery: true, deliveryFee: 40, freeDeliveryAbove: 500, minOrder: 150, deliveryArea: 'C-Scheme' }, owner);
  const m = await call('GET', `/menu/${slug}`);
  assert.deepEqual([m.restaurant.store.pickup, m.restaurant.store.delivery, m.restaurant.store.deliveryFee], [true, true, 40]);

  assert.equal((await call('POST', '/orders', { slug, orderType: 'drone', items, ...guest })).status, 400);
  assert.equal((await call('POST', '/orders', { slug, orderType: 'takeaway', items, name: 'Neha' })).status, 400); // phone
  assert.equal((await call('POST', '/orders', { slug, orderType: 'delivery', items, ...guest })).status, 400); // address
  const p = await call('POST', '/orders', { slug, orderType: 'takeaway', items, ...guest });
  assert.equal(p.status, 201);
  assert.equal(p.order.totalAmount, 200);
  const d = await call('POST', '/orders', { slug, orderType: 'delivery', items, address: '12 MG Road, Jaipur', ...guest });
  assert.equal(d.order.totalAmount, 240);
  const big = await call('POST', '/orders', { slug, orderType: 'delivery', items: [{ dishId: dish.id, qty: 3 }], address: '12 MG Road, Jaipur', ...guest });
  assert.equal(big.order.totalAmount, 600); // free above 500
  await call('PATCH', '/owner/store', { minOrder: 300 }, owner);
  assert.equal((await call('POST', '/orders', { slug, orderType: 'takeaway', items, ...guest })).status, 400);
  assert.equal((await call('POST', '/orders', { slug, table: 'Table 1', items })).status, 201); // table orders keep no minimum

  const t = await call('GET', `/orders/${d.order.id}/track?key=${d.order.trackKey}`);
  assert.equal(t.order.orderType, 'delivery');
  assert.equal(t.order.deliveryAddress, '12 MG Road, Jaipur');
  const o = (await call('GET', '/owner/orders', null, owner)).orders.find((x) => x.id === d.order.id);
  assert.equal(o.tableNumber, 'Delivery');
  assert.equal(o.customer.address, '12 MG Road, Jaipur');
});

test('CRM: guests come from orders, owner adds tags, notes, birthday, follow-up', async () => {
  let c = await call('GET', '/owner/crm', null, owner);
  const n = c.customers.find((x) => x.phone === '9876500000');
  assert.deepEqual([n.name, n.visits, n.spend, n.favourite, n.address], ['Neha', 3, 1040, 'Thali', '12 MG Road, Jaipur']);
  assert.ok(n.segments.includes('regular') && n.segments.includes('unpaid') && !n.segments.includes('lapsed'));
  assert.equal(c.counts.regular, 1);
  assert.equal(c.summary.repeatRate, 100);

  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  assert.equal((await call('PATCH', '/owner/crm/9876500000', { birthday: '02-31' }, owner)).status, 422);
  const u = await call('PATCH', '/owner/crm/9876500000', { birthday: today.slice(5), tags: ['Jain', 'Jain', 'Office'], followUp: { date: today, note: 'Party order' } }, owner);
  assert.deepEqual(u.customer.tags, ['Jain', 'Office']);
  assert.ok(u.customer.segments.includes('birthday') && u.customer.segments.includes('followup'));
  const note = await call('POST', '/owner/crm/9876500000/notes', { text: 'Likes window seat' }, owner);
  assert.equal(note.customer.notes[0].text, 'Likes window seat');
  assert.equal((await call('DELETE', `/owner/crm/9876500000/notes/${note.customer.notes[0].id}`, null, owner)).customer.notes.length, 0);
  assert.equal((await call('POST', '/owner/crm/9876500000/messaged', null, owner)).status, 200);

  assert.equal((await call('POST', '/owner/crm', { name: '=HYPERLINK("x")', phone: '9800000001' }, owner)).status, 201);
  assert.equal((await call('POST', '/owner/crm', { name: 'Again', phone: '9800000001' }, owner)).status, 409);
  assert.equal((await call('PATCH', '/owner/crm/9999999999', { name: 'Ghost' }, owner)).status, 404);
  c = await call('GET', '/owner/crm', null, owner);
  assert.equal(c.summary.total, 2);
  const csv = await call('GET', '/owner/customers.csv', null, owner);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""x"")"`)); // never runs as a formula in Excel
  // owner notes never reach the public menu
  assert.ok(!(await call('GET', `/menu/${slug}`)).text.includes('Party order'));
});

test('CRM is private to each restaurant', async () => {
  const c = await call('POST', '/admin/restaurants', { name: 'Other Place', phone: '9844444444', password: 'secret1' }, admin);
  const t = (await call('POST', '/owner/login', { phone: '9844444444', password: c.credentials.password })).token;
  assert.equal((await call('GET', '/owner/crm', null, t)).summary.total, 0);
  assert.equal((await call('GET', '/owner/crm/9876500000', null, t)).status, 404);
});

test('staff orders carry the guest into the CRM; ledger delete works by identifier', async () => {
  const o = await call('POST', '/owner/orders', { tableNumber: 'Takeaway', name: 'Ravi', phone: '98765 11111', items: [{ dishId: dish.id, qty: 1 }] }, owner);
  assert.equal(o.order.orderType, 'takeaway');
  assert.ok((await call('GET', '/owner/crm/9876511111', null, owner)).success);
  const l = await call('GET', '/owner/customers', null, owner);
  const ravi = l.customers.find((x) => x.name === 'Ravi');
  assert.equal(typeof l.total, 'number');
  assert.equal(ravi.visits, 1);
  await call('DELETE', `/owner/customers/${encodeURIComponent(ravi.identifier)}`, null, owner);
  assert.ok(!(await call('GET', '/owner/customers', null, owner)).customers.some((x) => x.name === 'Ravi'));
});
