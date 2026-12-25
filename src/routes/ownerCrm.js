/** Guest CRM for the owner app (mounted inside /api/owner after ownerAuth). */
const express = require('express');
const { persistDb } = require('../db');
const S = require('../services/saas');
const CRM = require('../services/crm');

const router = express.Router();
const bad = (res, msg, code = 400) => res.status(code).json({ success: false, message: msg });

router.use('/crm', (req, res, next) => {
  if (!S.subscriptionState(req.rest).features.customers) return S.planBlocked(res, 'customers', 'Your customer list is on the Ultra plan');
  next();
});

router.get('/crm', (req, res) => {
  const all = CRM.list(req.rest);
  const buyers = all.filter((c) => c.visits > 0);
  const counts = Object.fromEntries(CRM.SEGMENTS.map((s) => [s, s === 'all' ? all.length : all.filter((c) => c.segments.includes(s)).length]));
  const spend = buyers.reduce((n, c) => n + c.spend, 0);
  res.json({
    success: true, customers: all, counts,
    tags: [...new Set(all.flatMap((c) => c.tags))].sort(),
    summary: { total: all.length, repeat: buyers.filter((c) => c.visits > 1).length, repeatRate: buyers.length ? Math.round((buyers.filter((c) => c.visits > 1).length * 100) / buyers.length) : 0, spend, avgSpend: buyers.length ? Math.round(spend / buyers.length) : 0 },
  });
});

router.post('/crm', (req, res) => {
  const b = req.body || {};
  const phone = CRM.phoneKey(b.phone);
  if (!phone) return bad(res, 'Enter a valid 10-digit mobile number', 422);
  if (!String(b.name || '').trim()) return bad(res, 'Enter the customer’s name', 422);
  if (CRM.detail(req.rest, phone)) return bad(res, 'This customer is already in your list', 409);
  const err = CRM.save(req.rest, phone, b);
  if (err) return bad(res, err, 422);
  persistDb();
  res.status(201).json({ success: true, customer: CRM.detail(req.rest, phone) });
});

/** Opening WhatsApp for a campaign marks who was messaged, so nobody gets the same offer twice. */
router.post('/crm/:phone/messaged', withGuest, (req, res) => {
  CRM.contact(req.rest, req.phone).lastMessageAt = new Date().toISOString();
  persistDb();
  res.json({ success: true });
});

function withGuest(req, res, next) {
  req.phone = CRM.phoneKey(req.params.phone);
  req.guest = req.phone && CRM.detail(req.rest, req.phone);
  if (!req.guest) return bad(res, 'Customer not found', 404);
  next();
}

router.get('/crm/:phone', withGuest, (req, res) => res.json({ success: true, customer: req.guest }));

router.patch('/crm/:phone', withGuest, (req, res) => {
  const err = CRM.save(req.rest, req.phone, req.body || {});
  if (err) return bad(res, err, 422);
  persistDb();
  res.json({ success: true, customer: CRM.detail(req.rest, req.phone) });
});

router.post('/crm/:phone/notes', withGuest, (req, res) => {
  if (!String((req.body || {}).text || '').trim()) return bad(res, 'Write a note first', 422);
  CRM.addNote(req.rest, req.phone, req.body.text);
  persistDb();
  res.status(201).json({ success: true, customer: CRM.detail(req.rest, req.phone) });
});

router.delete('/crm/:phone/notes/:note', withGuest, (req, res) => {
  const g = CRM.contact(req.rest, req.phone);
  g.notes = (g.notes || []).filter((n) => n.id !== req.params.note);
  persistDb();
  res.json({ success: true, customer: CRM.detail(req.rest, req.phone) });
});

module.exports = router;
