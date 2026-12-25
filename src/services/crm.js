/**
 * Guest CRM for one restaurant. Visits, spend and favourites are always computed from real orders;
 * only what the owner types (tags, notes, birthday, follow-up…) is stored, in r.guestbook keyed by 10-digit mobile.
 */
const crypto = require('crypto');
const { inMemoryData } = require('../db');
const S = require('./saas');

const phoneKey = (v) => { const d = String(v || '').replace(/\D/g, '').slice(-10); return /^[6-9]\d{9}$/.test(d) ? d : ''; };
const istDate = (t = Date.now()) => new Date(new Date(t).getTime() + 330 * 60000).toISOString().slice(0, 10);
const REGULAR_VISITS = 3, VIP_VISITS = 8, VIP_SPEND = 10000, LAPSED_DAYS = 30, NEW_DAYS = 30;
const SEGMENTS = ['all', 'new', 'regular', 'vip', 'lapsed', 'birthday', 'followup', 'unpaid'];

const book = (r) => (r.guestbook = r.guestbook || {});
function contact(r, phone) {
  const b = book(r);
  return (b[phone] = b[phone] || { name: '', tags: [], notes: [], birthday: '', address: '', followUp: null, optOut: false, createdAt: new Date().toISOString() });
}

/** Days until the next MM-DD (0 = today), counted in India time. */
function daysToBirthday(mmdd) {
  if (!mmdd) return null;
  const today = istDate();
  const y = +today.slice(0, 4);
  const base = Date.parse(`${today}T00:00:00Z`);
  for (const yr of [y, y + 1]) {
    const t = Date.parse(`${yr}-${mmdd}T00:00:00Z`);
    if (!isNaN(t) && t >= base) return Math.round((t - base) / S.DAY);
  }
  return null; // 29 Feb outside a leap year
}

function segmentsOf(c) {
  const out = [];
  const idle = c.lastAt ? (Date.now() - new Date(c.lastAt).getTime()) / S.DAY : null;
  if (c.visits >= VIP_VISITS || c.spend >= VIP_SPEND) out.push('vip');
  if (c.visits >= REGULAR_VISITS) out.push('regular');
  if (c.visits > 0 && idle > LAPSED_DAYS) out.push('lapsed');
  if (c.visits > 0 && c.visits < REGULAR_VISITS && (Date.now() - new Date(c.firstAt).getTime()) / S.DAY <= NEW_DAYS) out.push('new');
  const bd = daysToBirthday(c.birthday);
  if (bd !== null && bd <= 7) out.push('birthday');
  if (c.followUp && c.followUp.date <= istDate()) out.push('followup');
  if (c.due > 0) out.push('unpaid');
  return out;
}

/** Every guest with a mobile number: from orders, bookings and contacts the owner added by hand. */
function list(r) {
  const map = new Map();
  const get = (phone) => {
    if (!map.has(phone)) map.set(phone, { phone, name: '', visits: 0, spend: 0, due: 0, firstAt: null, lastAt: null, bookings: 0, types: {}, dishes: {}, address: '' });
    return map.get(phone);
  };
  // orders are stored newest first, so the first name / address we meet is the latest one
  for (const o of inMemoryData.orders) {
    if (o.restaurantId !== r.id || o.status === 'cancelled') continue;
    const phone = phoneKey(o.customer && o.customer.phone);
    if (!phone) continue;
    const c = get(phone);
    c.visits += 1;
    c.spend += o.totalAmount || 0;
    if (o.payment?.status !== 'paid') c.due += o.totalAmount || 0;
    if (!c.name && o.customer.name && o.customer.name !== 'Guest') c.name = o.customer.name;
    if (!c.address && o.customer.address) c.address = o.customer.address;
    if (!c.firstAt || o.createdAt < c.firstAt) c.firstAt = o.createdAt;
    if (!c.lastAt || o.createdAt > c.lastAt) c.lastAt = o.createdAt;
    const t = o.orderType || 'dine_in';
    c.types[t] = (c.types[t] || 0) + 1;
    for (const l of o.items) c.dishes[l.name] = (c.dishes[l.name] || 0) + l.qty;
  }
  for (const b of r.reservations || []) {
    const phone = phoneKey(b.phone);
    if (!phone) continue;
    const c = get(phone);
    c.bookings += 1;
    if (!c.name) c.name = b.name;
  }
  for (const phone of Object.keys(book(r))) get(phone);

  return [...map.values()].map((c) => {
    const g = book(r)[c.phone] || {};
    const { dishes, ...rest } = c;
    const out = {
      ...rest,
      name: g.name || c.name || 'Guest', address: g.address || c.address,
      spend: Math.round(c.spend), due: Math.round(c.due), avgOrder: c.visits ? Math.round(c.spend / c.visits) : 0,
      favourite: Object.entries(dishes).sort((a, b) => b[1] - a[1])[0]?.[0] || '',
      tags: g.tags || [], birthday: g.birthday || '', followUp: g.followUp || null, optOut: !!g.optOut,
      lastMessageAt: g.lastMessageAt || null, noteCount: (g.notes || []).length, addedAt: g.createdAt || null,
    };
    out.segments = segmentsOf(out);
    return out;
  }).sort((a, b) => String(b.lastAt || b.addedAt || '').localeCompare(String(a.lastAt || a.addedAt || '')));
}

function detail(r, phone) {
  const c = list(r).find((x) => x.phone === phone);
  if (!c) return null;
  const orders = inMemoryData.orders
    .filter((o) => o.restaurantId === r.id && phoneKey(o.customer && o.customer.phone) === phone)
    .slice(0, 50)
    .map((o) => ({ id: o.id, token: o.token, status: o.status, orderType: o.orderType || 'dine_in', tableNumber: o.tableNumber, totalAmount: o.totalAmount, payment: o.payment, createdAt: o.createdAt, items: o.items.map((l) => ({ name: l.name, qty: l.qty })) }));
  const bookings = (r.reservations || []).filter((b) => phoneKey(b.phone) === phone).slice(0, 20);
  const feedback = inMemoryData.feedbacks.filter((f) => f.restaurantId === r.id && phoneKey(f.phone) === phone).slice(0, 20);
  return { ...c, notes: (book(r)[phone] || {}).notes || [], orders, bookings, feedback };
}

/** Validate and save what the owner typed. Returns an error message or null. */
function save(r, phone, b) {
  const next = {};
  if (typeof b.name === 'string') next.name = b.name.trim().slice(0, 60);
  if (typeof b.address === 'string') next.address = b.address.trim().slice(0, 240);
  if (typeof b.optOut === 'boolean') next.optOut = b.optOut;
  if (Array.isArray(b.tags)) next.tags = [...new Set(b.tags.map((t) => String(t).trim().slice(0, 24)).filter(Boolean))].slice(0, 10);
  if (b.birthday !== undefined) {
    const v = String(b.birthday || '');
    // 2000 is a leap year, so 02-29 is accepted; the round trip rejects 02-31 and friends
    if (v && (!/^\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(`2000-${v}T00:00:00Z`)) || new Date(`2000-${v}T00:00:00Z`).toISOString().slice(5, 10) !== v)) return 'Birthday should look like MM-DD';
    next.birthday = v;
  }
  if (b.followUp !== undefined) {
    if (!b.followUp) next.followUp = null;
    else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.followUp.date || '')) || isNaN(Date.parse(b.followUp.date))) return 'Pick a follow-up date';
      next.followUp = { date: b.followUp.date, note: String(b.followUp.note || '').trim().slice(0, 200) };
    }
  }
  Object.assign(contact(r, phone), next);
  return null;
}

function addNote(r, phone, text) {
  const n = { id: `nt_${crypto.randomBytes(5).toString('hex')}`, text: String(text).trim().slice(0, 500), at: new Date().toISOString() };
  const g = contact(r, phone);
  g.notes = [n, ...(g.notes || [])].slice(0, 100);
  return n;
}

module.exports = { SEGMENTS, phoneKey, list, detail, save, addNote, contact, book, daysToBirthday };
