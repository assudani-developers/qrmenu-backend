/**
 * Restaurant-owner API (the Flutter app). Multi-tenant: every call is scoped to the JWT's restaurant.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, generateToken } = require('../middleware/auth');
const { inMemoryData, persistDb, rebuildIndexes, findRestaurantById, recordActivity, archiveRecord, withTableLock } = require('../db');
const S = require('../services/saas');
const { scanMenu, queueLength, warm } = require('../services/menuScanner');
const RT = require('../services/realtime');
const Mailer = require('../services/mailer');
const { authLimiter } = require('../middleware/rateLimiter');

const router = express.Router();
const bad = (res, msg, code = 400) => res.status(code).json({ success: false, message: msg });
const id = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function ownerAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return bad(res, 'Please sign in', 401);
  try {
    const p = jwt.verify(token, JWT_SECRET);
    if (p.role !== 'owner' || !p.restaurantId) return bad(res, 'Not an owner token', 403);
    const r = findRestaurantById(p.restaurantId);
    if (!r) return bad(res, 'Restaurant not found', 404);
    req.rest = r;
    next();
  } catch (_) {
    return bad(res, 'Session expired, please sign in again', 401);
  }
}

function summary(r) {
  const sub = S.subscriptionState(r);
  const plans = S.getPlans();
  const pendingPayment = S.FREE_MODE ? null : inMemoryData.payments.find((p) => p.restaurantId === r.id && p.status === 'pending');
  return {
    id: r.id, name: r.name, ownerName: r.ownerName, email: r.email, emailVerified: !!r.emailVerified, taxPercent: r.taxPercent || 0, phone: r.phone, contactPhone: r.contactPhone || '', city: r.city, cuisine: r.cuisine,
    tagline: r.tagline, address: r.address, openingHours: r.openingHours, fssai: r.fssai, gstin: r.gstin, about: r.about, social: r.social, prefs: r.prefs,
    slug: r.slug, shortId: r.shortId, upiId: r.upiId, googleReviewUrl: r.googleReviewUrl,
    tables: r.tables, categories: r.categories, items: r.items, theme: r.theme, isActive: r.isActive, store: r.store, categorySchedule: r.categorySchedule,
    totalScans: r.totalScans || 0, createdAt: r.createdAt,
    subscription: { ...sub, plan: sub.plan, planDetails: plans[sub.plan], trialEndsAt: r.subscription.trialEndsAt, trialStartedAt: r.subscription.trialStartedAt },
    pendingPayment: pendingPayment ? { id: pendingPayment.id, planId: pendingPayment.planId, amount: pendingPayment.amount, date: pendingPayment.date, utrRef: pendingPayment.utrRef, status: pendingPayment.status, listPrice: pendingPayment.listPrice } : null,
    links: S.publicLinks(r),
  };
}


/* ---------- public: plans & coupon check ---------- */
/** Everything the app needs to render plans, designs and support — all from the database. */
function catalogue() {
  const c = inMemoryData.adminConfig;
  return {
    featureCatalog: S.catalog(), planOrder: S.planOrder(), plans: Object.values(S.getPlans()),
    templates: S.templates(), qrThemes: S.qrThemes(), brandColors: S.BRAND_COLORS,
    signupsOpen: c.settings.signupsOpen !== false,
    trialEnabled: c.settings.trialEnabled, trialDays: c.settings.trialDays, appPaymentLinks: !S.FREE_MODE && c.settings.appPaymentLinks !== false, freeMode: S.FREE_MODE,
    brandName: c.settings.brandName || 'ScanPlate', websiteUrl: S.menuBaseUrl(),
    support: { phone: c.adminPhone, email: c.supportEmail },
  };
}
router.get('/plans', (req, res) => res.json({ success: true, ...catalogue() }));

router.post('/coupons/validate', (req, res) => {
  const { code, plan } = req.body || {};
  const r = S.priceWithCoupon(plan || 'growth', code);
  if (!r.ok) return bad(res, r.error);
  return res.json({ success: true, ...r });
});

/* ---------- auth ---------- */
const SIGNUPS_CLOSED = 'New accounts are created by our team only. Please contact support to get your login.';
/** Strip formatting and Indian country/trunk prefix (+91, 91, 0) when a 10-digit mobile follows. */
const cleanMobile = (v) => String(v || '').replace(/\D/g, '').replace(/^(?:91|0)+(?=\d{10}$)/, '');
/** Pre-signup phone check: verify number is valid and available before merchant proceeds through wizard. */
router.post('/check-phone', authLimiter, (req, res) => {
  if (inMemoryData.adminConfig.settings.signupsOpen === false) return bad(res, SIGNUPS_CLOSED, 403);
  const cleanPhone = cleanMobile(req.body?.phone);
  if (cleanPhone.length !== 10) {
    return bad(res, 'Mobile number must be exactly 10 digits', 422);
  }
  if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
    return bad(res, 'Enter a valid 10-digit Indian mobile number starting with 6, 7, 8 or 9', 422);
  }
  const exists = inMemoryData.restaurants.some((r) => cleanMobile(r.phone) === cleanPhone);
  if (exists) {
    return res.status(409).json({ success: false, available: false, message: 'This mobile number is already registered. Please sign in.' });
  }
  return res.json({ success: true, available: true, message: 'Number is available' });
});

/* ---------- email codes (verify at sign-up, forgot password) ---------- */
const OTP = require('../services/otp');
const findByLogin = (id) => {
  const v = String(id || '').trim().toLowerCase();
  const digits = cleanMobile(v);
  return inMemoryData.restaurants.find((x) =>
    (digits.length === 10 && cleanMobile(x.phone) === digits) ||
    (v.includes('@') && String(x.email || '').trim().toLowerCase() === v)
  );
};
const sent = (res, r, email, extra = {}) => {
  if (r.wait) return bad(res, `Please wait ${r.wait} seconds before asking for a new code`, 429);
  if (!r.ok) return bad(res, r.error || 'Could not send the code', 502);
  res.json({ success: true, sentTo: OTP.mask(email), ...(r.devCode ? { devCode: r.devCode } : {}), ...extra });
};

/** Forgot password / OTP login: code goes to the email on the account (found by mobile number or email). */
router.post('/forgot-password', authLimiter, async (req, res) => {
  const { login, email } = req.body || {};
  const r = findByLogin(login) || findByLogin(email);
  if (!r) return bad(res, 'No account found with this mobile number or email', 404);
  // Never accept an address from this (signed-out) request: whoever knows the mobile number could take the account over.
  const targetEmail = r.email;
  if (!targetEmail) return res.status(422).json({ success: false, needEmail: true, message: 'There is no email on this account. Please contact support to reset your password.' });
  sent(res, await OTP.send('reset', r.id, targetEmail, r.ownerName), targetEmail, { sentEmail: OTP.mask(targetEmail) });
});

router.post('/reset-password', authLimiter, (req, res) => {
  const { login, code, password, directLogin } = req.body || {};
  const r = findByLogin(login);
  if (!r) return bad(res, 'No account found with this mobile number or email', 404);
  const c = OTP.check('reset', r.id, code);
  if (!c.ok) return bad(res, c.error, 400);

  if (password && String(password).length >= 6) {
    r.owner = S.hashPassword(password);
  } else if (!directLogin && (!password || String(password).length < 6)) {
    return bad(res, 'New password must be at least 6 characters');
  }

  r.emailVerified = true;
  persistDb();
  res.json({ success: true, token: generateToken({ role: 'owner', restaurantId: r.id }), restaurant: summary(r) });
});

router.post('/signup', (req, res) => {
  const { name, ownerName, phone, password, city, plan, cuisine, couponCode, email, startTrial, ref } = req.body || {};
  const settings = inMemoryData.adminConfig.settings;
  if (settings.signupsOpen === false) return bad(res, SIGNUPS_CLOSED, 403);
  if (!name || String(name).trim().length < 2) return bad(res, 'Enter your restaurant name');
  if (!ownerName || String(ownerName).trim().length < 2) return bad(res, 'Enter your name');
  const cleanPhone = cleanMobile(phone);
  if (cleanPhone.length !== 10) return bad(res, 'Mobile number must be exactly 10 digits', 422);
  if (!/^[6-9]\d{9}$/.test(cleanPhone)) return bad(res, 'Enter a valid 10-digit Indian mobile number', 422);
  if (!password || String(password).length < 6) return bad(res, 'Password must be at least 6 characters');
  if (!OTP.validEmail(email)) return bad(res, 'Enter a valid email address', 422);
  if (inMemoryData.restaurants.some((x) => x.email === OTP.cleanEmail(email))) return bad(res, 'This email is already used by another restaurant. Sign in instead.', 409);
  if (!S.FREE_MODE && !S.getPlans()[plan]) return bad(res, 'Choose a plan');
  if (inMemoryData.restaurants.some((r) => cleanMobile(r.phone) === cleanPhone)) {
    return bad(res, 'This mobile number is already registered. Please sign in.', 409);
  }
  const shouldStartTrial = S.FREE_MODE || startTrial !== false;
  let price = null;
  if (couponCode && !S.FREE_MODE) {
    price = S.priceWithCoupon(plan, couponCode);
    if (!price.ok) return bad(res, price.error);
    if (shouldStartTrial && !(price.coupon && price.coupon.type === 'trial_days')) {
      return bad(res, 'Discount coupons apply when you pay. Uncheck free trial to pay directly.');
    }
  }
  const r = S.createRestaurant({
    name: String(name).trim(),
    ownerName: String(ownerName).trim(),
    phone: cleanPhone,
    email,
    password,
    city,
    plan: S.getPlans()[plan] ? plan : S.planOrder().slice(-1)[0],
    cuisine,
    startTrial: shouldStartTrial,
    referralSlug: ref,
  });
  if (ref) require('../services/trackLinks').recordSignup(ref, r);
  if (price && price.coupon && shouldStartTrial && r.subscription.trialEndsAt) {
    S.findCoupon(couponCode).used += 1;
    r.subscription.trialEndsAt = new Date(new Date(r.subscription.trialEndsAt).getTime() + price.extraTrialDays * S.DAY).toISOString();
  }
  r.emailVerified = false;
  recordActivity(
    'restaurant',
    'New signup',
    S.FREE_MODE
      ? `${r.name} joined ScanPlate (free).`
      : shouldStartTrial
      ? `${r.name} joined on the ${S.getPlans()[r.subscription.plan].name} trial.`
      : `${r.name} joined on ${S.getPlans()[r.subscription.plan].name} (pending direct payment).`
  );
  persistDb();
  RT.toAdmin('restaurant:new', { id: r.id, name: r.name });
  require('../services/push').toAdmins({
    title: 'New restaurant signed up',
    body: S.FREE_MODE
      ? `${r.name} · ${r.city || ''} · Free`
      : shouldStartTrial
      ? `${r.name} · ${r.city || ''} · ${S.getPlans()[r.subscription.plan].name} trial`
      : `${r.name} · ${r.city || ''} · ${S.getPlans()[r.subscription.plan].name} (awaiting payment)`,
    url: '/dashboard/restaurants',
  });
  return res.status(201).json({
    success: true,
    token: generateToken({ role: 'owner', restaurantId: r.id }),
    restaurant: summary(r),
    needsPayment: S.FREE_MODE ? false : !shouldStartTrial,
  });
});

router.post('/login', (req, res) => {
  const { phone, password } = req.body || {};
  const rawClean = String(phone || '').replace(/\s/g, '');
  const norm = cleanMobile(phone);
  const r = inMemoryData.restaurants.find((x) => {
    if (!x.owner) return false;
    if (norm.length === 10 && cleanMobile(x.phone) === norm) return true;
    return rawClean.length > 0 && String(x.phone || '').replace(/\s/g, '') === rawClean;
  });
  if (!r || !S.verifyPassword(password, r.owner)) return bad(res, 'Wrong mobile number or password', 401);
  return res.json({ success: true, token: generateToken({ role: 'owner', restaurantId: r.id }), restaurant: summary(r) });
});

router.use(ownerAuth);

router.get('/me', (req, res) => res.json({ success: true, restaurant: summary(req.rest), ...catalogue() }));

/* ---------- profile ---------- */
router.patch('/profile', (req, res) => {
  const r = req.rest;
  const f = S.subscriptionState(r).features;
  const b = req.body || {};
  if (b.taxPercent !== undefined) r.taxPercent = Math.max(0, Math.min(28, Number(b.taxPercent) || 0));
  const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : r.name;
  if (name !== r.name && (name.length < 2 || name.length > 80)) return bad(res, 'Restaurant name must be 2 to 80 letters', 422);
  // number behind the Call button on the menu; empty = use the login number
  const contact = typeof b.contactPhone === 'string' ? b.contactPhone.replace(/[\s()-]/g, '') : r.contactPhone || '';
  if (contact && !/^\+?\d{8,13}$/.test(contact)) return bad(res, 'Enter a valid contact number', 422);
  if (typeof b.upiId === 'string' && b.upiId.trim() && !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(b.upiId.trim())) return bad(res, 'That UPI ID does not look right (example: name@okhdfc)');
  if (typeof b.gstin === 'string' && b.gstin.trim() && !/^[0-9A-Z]{15}$/.test(b.gstin.trim().toUpperCase())) return bad(res, 'GSTIN must be 15 characters');
  if (typeof b.fssai === 'string' && b.fssai.trim() && !/^[0-9]{14}$/.test(b.fssai.trim())) return bad(res, 'FSSAI licence number must be 14 digits');
  for (const k of ['tagline', 'city', 'cuisine', 'upiId', 'googleReviewUrl', 'address', 'openingHours', 'fssai', 'about']) {
    if (typeof b[k] === 'string') r[k] = b[k].trim().slice(0, k === 'about' || k === 'address' ? 400 : 140);
  }
  if (typeof b.gstin === 'string') r.gstin = b.gstin.trim().toUpperCase();
  if (b.social && typeof b.social === 'object') {
    const filled = Object.values(b.social).some((v) => String(v || '').trim());
    if (filled && !f.socialLinks) return S.planBlocked(res, 'socialLinks');
    for (const k of ['instagram', 'facebook', 'whatsapp', 'website', 'maps']) if (typeof b.social[k] === 'string') r.social[k] = b.social[k].trim().slice(0, 200);
  }
  if (Array.isArray(b.tables)) {
    const list = [...new Set(b.tables.map((t) => String(t).trim()).filter(Boolean))];
    if (list.length > (f.maxTables || 0) && list.join('|') !== (r.tables || []).join('|')) {
      return S.planBlocked(res, f.maxTables ? 'maxTables' : 'tableQr', f.maxTables ? `Your plan includes ${f.maxTables} tables. Upgrade to add more.` : 'Table QR codes start on the Growth plan');
    }
    r.tables = list;
  }
  r.contactPhone = contact;
  if (name !== r.name) {
    recordActivity('restaurant', 'Restaurant renamed', `${r.name} is now ${name}.`);
    r.name = name; // the short link (and every printed QR) stays the same
  }
  rebuildIndexes();
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, restaurant: summary(r) });
});

router.patch('/prefs', (req, res) => {
  const b = req.body || {};
  for (const k of ['orderSound', 'receiptAnimation', 'autoAccept']) if (typeof b[k] === 'boolean') req.rest.prefs[k] = b[k];
  persistDb();
  res.json({ success: true, prefs: req.rest.prefs });
});

/* ---------- look: ready-made templates + QR design (no fiddly colour pickers) ---------- */
router.patch('/theme', (req, res) => {
  const r = req.rest;
  const f = S.subscriptionState(r).features;
  const b = req.body || {};
  const t = { ...r.theme };
  if (b.template !== undefined) {
    const tpl = S.templateById(b.template);
    if (!tpl) return bad(res, 'Unknown design');
    if (!(f.templates || []).includes(b.template)) return S.planBlocked(res, 'templates', `The ${tpl.name} design is on the ${S.getPlans()[S.requiredPlanFor('templates', b.template)].name} plan`, b.template);
    // a new design starts with its own header, dish style and colour
    if (b.template !== t.template) Object.assign(t, { headerLook: '', cardLook: '', brandColor: '' });
    t.template = b.template;
  }
  for (const k of ['headerLook', 'cardLook']) {
    if (b[k] === undefined) continue;
    if (b[k] !== '' && !S.LIGHT_IDS.includes(b[k])) return bad(res, 'Unknown style');
    t[k] = b[k];
  }
  if (b.logoSize !== undefined) {
    if (!['s', 'm', 'l'].includes(b.logoSize)) return bad(res, 'Logo size must be s, m or l');
    t.logoSize = b.logoSize;
  }
  if (b.brandColor !== undefined) {
    if (b.brandColor !== '' && !S.BRAND_COLORS.includes(b.brandColor)) return bad(res, 'Pick one of the listed colours');
    t.brandColor = b.brandColor;
  }
  if (b.qrTheme !== undefined) {
    const q = S.qrThemeById(b.qrTheme);
    if (!q) return bad(res, 'Unknown QR design');
    if (!(f.qrThemes || []).includes(b.qrTheme)) return S.planBlocked(res, 'qrThemes', `The ${q.name} QR design is on the ${S.getPlans()[S.requiredPlanFor('qrThemes', b.qrTheme)].name} plan`, b.qrTheme);
    t.qrTheme = b.qrTheme;
  }
  if (typeof b.coverUrl === 'string' && b.coverUrl && !f.coverImage) return S.planBlocked(res, 'coverImage');
  if (typeof b.announcement === 'string' && b.announcement.trim() && !f.announcement) return S.planBlocked(res, 'announcement');
  for (const k of ['showVegToggle', 'showSearch']) if (typeof b[k] === 'boolean') t[k] = b[k];
  for (const k of ['welcome', 'logoUrl', 'coverUrl', 'announcement']) if (typeof b[k] === 'string') t[k] = b[k].trim().slice(0, 300);
  r.theme = t;
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, theme: t, links: S.publicLinks(r) });
});

/* ---------- alerts on this phone/browser (Web Push, works on iPhone home-screen app; no third-party account) ---------- */
const push = require('../services/push');
router.get('/push/key', (req, res) => res.json({ success: true, publicKey: push.publicKey() }));
router.post('/push/subscribe', (req, res) => (push.subscribe((req.body || {}).subscription, `rest:${req.rest.id}`) ? res.json({ success: true }) : bad(res, 'Invalid subscription')));
router.post('/push/unsubscribe', (req, res) => { push.unsubscribe(String((req.body || {}).endpoint || '')); res.json({ success: true }); });
router.post('/push/test', (req, res) => { push.toRestaurant(req.rest.id, { title: 'Order alerts are on', body: 'New orders and table calls will show here.', url: './' }); res.json({ success: true }); });

/* ---------- menu: photo scan -> preview -> import ---------- */
/** Instant clarity check before the (slow) OCR: blur, darkness, glare and size. */
const { checkPhoto } = require('../services/photoQuality');
/** The scan screen opened: start the OCR engine now so the scan itself is quick. */
router.post('/menu/warmup', (req, res) => { warm(); res.json({ success: true }); });

router.post('/menu/check-photo', async (req, res) => {
  const m = String((req.body || {}).image || '').match(/^(?:data:image\/[a-z+]+;base64,)?(.+)$/);
  if (!m || m[1].length < 100) return bad(res, 'No photo received');
  res.json({ success: true, quality: await checkPhoto(Buffer.from(m[1], 'base64')) });
});

/** Scans run as a background job so a slow page never times out the request; the app polls for progress. */
const scanJobs = new Map();
const JOB_TTL = 15 * 60 * 1000;
function sweepJobs() { const now = Date.now(); for (const [k, j] of scanJobs) if (now - j.at > JOB_TTL) scanJobs.delete(k); }
function jobView(j) { return { success: true, id: j.id, status: j.status, page: j.page, pages: j.pages, queued: j.queued, startedAt: j.at, menu: j.menu, message: j.message, quality: j.quality }; }

router.post('/menu/scan', async (req, res) => {
  const r = req.rest;
  const images = (req.body.images || []).slice(0, 6).map((i) => {
    const m = String(i.data || '').match(/^data:(image\/[a-z+]+);base64,(.+)$/);
    return m ? { mediaType: m[1].replace('jpg', 'jpeg'), data: m[2] } : { mediaType: i.mediaType || 'image/jpeg', data: String(i.data || '') };
  }).filter((i) => i.data.length > 100);
  if (!images.length) return bad(res, 'Add at least one menu photo');
  for (const [i, img] of images.entries()) {
    const q = await checkPhoto(Buffer.from(img.data, 'base64'));
    if (!q.ok) return res.status(422).json({ success: false, quality: q, page: i + 1, message: `Photo ${images.length > 1 ? i + 1 + ' ' : ''}is not clear enough: ${q.reason}` });
  }
  if (req.body.async) {
    sweepJobs();
    for (const j of scanJobs.values()) if (j.rid === r.id && j.status === 'running') return res.json(jobView(j)); // one scan at a time per restaurant
    const job = { id: id('scan'), rid: r.id, status: 'running', page: 0, pages: images.length, queued: queueLength(), at: Date.now() };
    scanJobs.set(job.id, job);
    scanMenu(images, (p) => {
      if (typeof p === 'object' && p !== null) {
        job.page = Number(p.page) || 0;
        job.pages = Number(p.pages) || images.length;
        job.queued = Number(p.queued) || 0;
      } else if (typeof p === 'number') {
        job.page = p;
      }
    })
      .then((menu) => Object.assign(job, { status: 'done', menu, page: job.pages }))
      .catch((e) => Object.assign(job, { status: 'failed', message: e.message }));
    return res.json(jobView(job));
  }
  try {
    const menu = await scanMenu(images);
    res.json({ success: true, menu });
  } catch (e) {
    bad(res, e.message, 422);
  }
});

router.get('/menu/scan/:job', (req, res) => {
  const j = scanJobs.get(req.params.job);
  if (!j || j.rid !== req.rest.id) return bad(res, 'This scan has expired. Please scan again.', 404);
  res.json(jobView(j));
});

router.post('/menu/import', (req, res) => {
  const r = req.rest;
  const sub = S.subscriptionState(r);
  const { categories = [], replace = false, tagline, template } = req.body || {};
  const incoming = [];
  const catNames = replace ? [] : [...r.categories];
  for (const c of categories) {
    const cname = String(c.name || '').trim();
    if (!cname) continue;
    if (!catNames.includes(cname)) catNames.push(cname);
    for (const i of c.items || []) {
      if (!i.name) continue;
      incoming.push({
        id: id('d'), name: String(i.name).trim(), category: cname, price: Number(i.price) || 0,
        description: String(i.description || '').trim(), isVeg: i.isVeg !== false, spiceLevel: i.spiceLevel || 'none',
        isAvailable: true, imageUrl: '', images: [], tags: i.tags || [],
        variants: (i.variants || []).map((v) => ({ id: id('v'), name: v.name, price: Number(v.price) || 0 })),
        modifiers: [],
      });
    }
  }
  r.items = replace ? incoming : [...r.items, ...incoming];
  r.categories = catNames.filter((n) => r.items.some((i) => i.category === n));
  if (tagline && !r.tagline) r.tagline = String(tagline).slice(0, 140);
  if (template && (sub.features.templates || []).includes(template)) r.theme.template = template;
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, imported: incoming.length, restaurant: summary(r) });
});

/* ---------- menu: manual CRUD (unlimited dishes on every plan) ---------- */
const DIETS = ['jain', 'vegan', 'glutenFree', 'nuts', 'egg', 'dairy', 'soy', 'sesame'];
/** Validates the richer dish fields (offer price, add-ons, diet, ingredients, allergens, spice, prep time, calories). */
function dishExtras(b, f, cur) {
  const patch = {};
  const price = b.price !== undefined ? Number(b.price) : cur ? cur.price : 0;
  if (b.offerPrice !== undefined) {
    if (b.offerPrice === null || b.offerPrice === '' || Number(b.offerPrice) === 0) patch.offerPrice = null;
    else {
      if (!f.offers) return { error: (res) => S.planBlocked(res, 'offers', 'Offer prices & deals are on Growth and Ultra') };
      const op = Number(b.offerPrice);
      if (!(op > 0 && op < price)) return { error: (res) => bad(res, 'Offer price must be lower than the regular price') };
      patch.offerPrice = op;
    }
  }
  if (Array.isArray(b.addons)) {
    if (b.addons.length && !f.addons) return { error: (res) => S.planBlocked(res, 'addons', 'Add-ons like extra cheese are on Growth and Ultra') };
    const list = [];
    for (const a of b.addons.slice(0, 12)) {
      const n = String(a.name || '').trim();
      const p = Number(a.price);
      if (!n) continue;
      if (!(p >= 0)) return { error: (res) => bad(res, `Add-on “${n}” needs a price (0 or more)`) };
      list.push({ id: a.id || id('a'), name: n.slice(0, 40), price: p });
    }
    patch.addons = list;
  }
  if (Array.isArray(b.diet)) patch.diet = b.diet.filter((d) => DIETS.includes(d));
  if (typeof b.ingredients === 'string') patch.ingredients = b.ingredients.trim().slice(0, 500);
  if (Array.isArray(b.allergens)) patch.allergens = b.allergens.map(String).filter((a) => DIETS.includes(a)).slice(0, 8);
  if (b.spiceLevel !== undefined) patch.spiceLevel = ['none', 'mild', 'medium', 'hot'].includes(b.spiceLevel) ? b.spiceLevel : 'none';
  if (b.prepTime !== undefined) patch.prepTime = Math.max(0, Math.min(180, parseInt(b.prepTime, 10) || 0)) || null;
  if (b.calories !== undefined) patch.calories = Math.max(0, Math.min(5000, parseInt(b.calories, 10) || 0)) || null;
  return { patch };
}
/** Sizes / portions (Half, Full, 9 inch…). Returns null when not sent, or { error }. */
function dishSizes(b) {
  if (!Array.isArray(b.variants)) return { list: null };
  const list = [];
  for (const v of b.variants.slice(0, 10)) {
    const name = String((v || {}).name || '').trim().slice(0, 40);
    const price = Number((v || {}).price);
    if (!name) return { error: 'Give every size a name' };
    if (!(price >= 0)) return { error: `Size “${name}” needs a price (0 or more)` };
    list.push({ id: v.id || id('v'), name, price });
  }
  return { list };
}
const BADGES = ['bestseller', 'chef', 'new', 'spicy'];
/** Dish photos: 1 on Starter, up to 3 on Growth & Ultra (plan value `photosPerDish`). */
function dishImages(b, f, res) {
  let list = Array.isArray(b.images) ? b.images : typeof b.imageUrl === 'string' ? (b.imageUrl ? [b.imageUrl] : []) : null;
  if (list === null) return { list: null };
  list = list.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//.test(u)).slice(0, 6);
  const max = Number(f.photosPerDish) || 0;
  if (list.length > max) return { error: () => S.planBlocked(res, 'photosPerDish', max ? `Your plan allows ${max} photo${max === 1 ? '' : 's'} per dish. Upgrade for more.` : 'Dish photos are not on your plan', list.length) };
  return { list };
}
router.post('/menu/items', (req, res) => {
  const r = req.rest;
  const f = S.subscriptionState(r).features;
  const b = req.body || {};
  if (!b.name || !String(b.name).trim()) return bad(res, 'Dish name required');
  if (Number(b.price) < 0) return bad(res, 'Price cannot be negative');
  const badge = (b.tags || []).some((t) => BADGES.includes(t));
  if (badge && !f.dishBadges) return S.planBlocked(res, 'dishBadges', 'Bestseller & chef special tags are on Growth and Ultra');
  const ph = dishImages(b, f, res);
  if (ph.error) return ph.error();
  const sizes = dishSizes(b);
  if (sizes.error) return bad(res, sizes.error, 422);
  const cat = String(b.category || 'Menu').trim();
  const item = {
    id: id('d'), name: String(b.name).trim(), category: cat, price: Number(b.price) || 0,
    description: String(b.description || ''), ingredients: String(b.ingredients || '').trim().slice(0, 500),
    allergens: Array.isArray(b.allergens) ? b.allergens.map(String).filter((a) => DIETS.includes(a)).slice(0, 8) : [],
    isVeg: b.isVeg !== false, spiceLevel: b.spiceLevel || 'none',
    isAvailable: true, images: ph.list || [], imageUrl: (ph.list || [])[0] || '', tags: (b.tags || []).map(String).slice(0, 6),
    variants: sizes.list || [], modifiers: [],
  };
  const extra = dishExtras(b, f, null);
  if (extra.error) return extra.error(res);
  Object.assign(item, extra.patch);
  r.items.push(item);
  if (!r.categories.includes(cat)) r.categories.push(cat);
  persistDb();
  RT.menuUpdated(r);
  res.status(201).json({ success: true, item });
});

router.patch('/menu/items/:itemId', (req, res) => {
  const r = req.rest;
  const f = S.subscriptionState(r).features;
  const it = r.items.find((x) => x.id === req.params.itemId);
  if (!it) return bad(res, 'Dish not found', 404);
  const b = req.body || {};
  const sizes = dishSizes(b);
  if (sizes.error) return bad(res, sizes.error, 422);
  for (const k of ['name', 'category', 'description', 'spiceLevel']) if (typeof b[k] === 'string') it[k] = b[k].trim();
  if (b.price !== undefined) it.price = Number(b.price) || 0;
  if (typeof b.isVeg === 'boolean') it.isVeg = b.isVeg;
  if (typeof b.isAvailable === 'boolean') it.isAvailable = b.isAvailable;
  if (Array.isArray(b.tags)) {
    if (b.tags.some((t) => BADGES.includes(t)) && !f.dishBadges) return S.planBlocked(res, 'dishBadges', 'Bestseller & chef special tags are on Growth and Ultra');
    it.tags = b.tags.map(String).slice(0, 6);
  }
  if (b.price !== undefined && Number(b.price) < 0) return bad(res, 'Price cannot be negative');
  const extra = dishExtras(b, f, it);
  if (extra.error) return extra.error(res);
  Object.assign(it, extra.patch);
  if (sizes.list) it.variants = sizes.list;
  const ph = dishImages(b, f, res);
  if (ph.error) return ph.error();
  if (ph.list) { it.images = ph.list; it.imageUrl = ph.list[0] || ''; }
  if (!r.categories.includes(it.category)) r.categories.push(it.category);
  r.categories = r.categories.filter((n) => r.items.some((i) => i.category === n));
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, item: it });
});

/* Bulk price change: percent or flat ₹, optionally one section, rounded to a friendly step. */
router.post('/menu/items/bulk-price', (req, res) => {
  const r = req.rest;
  const b = req.body || {};
  const mode = b.mode === 'flat' ? 'flat' : 'percent';
  const value = Number(b.value);
  const step = [1, 5, 10].includes(Number(b.round)) ? Number(b.round) : 1;
  if (!isFinite(value) || value === 0) return bad(res, 'Enter how much to change prices by');
  if (mode === 'percent' && (value < -90 || value > 300)) return bad(res, 'Percent change must be between -90% and 300%');
  if (mode === 'flat' && Math.abs(value) > 100000) return bad(res, 'That change is too large');
  const cat = typeof b.category === 'string' && b.category ? b.category : null;
  const ids = Array.isArray(b.itemIds) ? new Set(b.itemIds.map(String)) : null;
  const next = (p) => {
    const raw = mode === 'percent' ? p * (1 + value / 100) : p + value;
    return Math.max(0, Math.round(raw / step) * step);
  };
  let changed = 0;
  for (const it of r.items) {
    if (cat && it.category !== cat) continue;
    if (ids && !ids.has(it.id)) continue;
    const priced = (it.price || 0) > 0 || (it.variants || []).some((v) => (v.price || 0) > 0);
    if (!priced) continue;
    if ((it.price || 0) > 0) it.price = next(it.price);
    if (Array.isArray(it.variants)) it.variants = it.variants.map((v) => ({ ...v, price: (v.price || 0) > 0 ? next(v.price) : v.price }));
    changed += 1;
  }
  if (!changed) return bad(res, 'No priced dishes matched', 404);
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, changed, items: r.items });
});

router.delete('/menu/items/:itemId', (req, res) => {
  const r = req.rest;
  const n = r.items.length;
  const item = r.items.find((x) => x.id === req.params.itemId);
  r.items = r.items.filter((x) => x.id !== req.params.itemId);
  if (r.items.length === n) return bad(res, 'Dish not found', 404);
  if (item) archiveRecord('items', { ...item, restaurantId: r.id, restaurantName: r.name }, 'Deleted by owner', r.phone || 'owner');
  r.categories = r.categories.filter((c) => r.items.some((i) => i.category === c));
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true });
});

/** Reorder and rename sections. Renaming to a name that exists merges the two sections. */
router.put('/menu/categories', (req, res) => {
  const r = req.rest;
  const b = req.body || {};
  const known = new Set(r.categories);
  const map = new Map();
  for (const [from, to] of Object.entries(b.renames || {})) {
    const t = String(to || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!known.has(from)) continue;
    if (!t) return bad(res, 'Give the section a name', 422);
    map.set(from, t);
  }
  const to = (c) => map.get(c) || c;
  const order = (Array.isArray(b.categories) ? b.categories : []).map(String).filter((c) => known.has(c));
  r.categories = [...new Set([...order, ...r.categories].map(to))];
  r.items.forEach((i) => { i.category = to(i.category); });
  const times = {};
  for (const [c, w] of Object.entries(r.categorySchedule || {})) if (!times[to(c)] || !map.has(c)) times[to(c)] = w;
  r.categorySchedule = times;
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, categories: r.categories });
});

/** Delete a section: its dishes move to `moveTo`, or are deleted with it. */
router.post('/menu/categories/delete', (req, res) => {
  const r = req.rest;
  const name = String((req.body || {}).name || '');
  const moveTo = String((req.body || {}).moveTo || '');
  if (!r.categories.includes(name)) return bad(res, 'Section not found', 404);
  if (moveTo && (moveTo === name || !r.categories.includes(moveTo))) return bad(res, 'Choose another section to move the dishes to', 422);
  const inside = r.items.filter((i) => i.category === name);
  if (moveTo) inside.forEach((i) => { i.category = moveTo; });
  else {
    inside.forEach((i) => archiveRecord('items', { ...i, restaurantId: r.id, restaurantName: r.name }, 'Deleted by owner', r.phone || 'owner'));
    r.items = r.items.filter((i) => i.category !== name);
  }
  r.categories = r.categories.filter((c) => c !== name);
  if (r.categorySchedule) delete r.categorySchedule[name];
  persistDb();
  RT.menuUpdated(r);
  res.json({ success: true, categories: r.categories, moved: moveTo ? inside.length : 0, deleted: moveTo ? 0 : inside.length });
});

/* ---------- subscription / coupons / trial ---------- */
router.get('/subscription', (req, res) => {
  const r = req.rest;
  const pays = inMemoryData.payments.filter((p) => p.restaurantId === r.id);
  res.json({ success: true, subscription: summary(r).subscription, payments: pays, plans: Object.values(S.getPlans()) });
});

/** Switch plan while on trial (free) – keeps the remaining trial days. */
router.post('/subscription/switch-trial-plan', (req, res) => {
  if (S.FREE_MODE) return res.json({ success: true, restaurant: summary(req.rest) });
  const r = req.rest;
  const { plan } = req.body || {};
  if (!S.getPlans()[plan]) return bad(res, 'Unknown plan');
  if (S.subscriptionState(r).status !== 'trial') return bad(res, 'Plan can be switched freely only during the trial');
  r.subscription.plan = plan; r.currentPlan = plan; r.plan = plan;
  persistDb();
  res.json({ success: true, restaurant: summary(r) });
});

/**
 * Paying happens on the website (no payment gateway, no in-app purchase): the app asks for a one-time
 * checkout link, the website shows the bill, takes the UPI payment + reference, and the admin verifies it.
 */
router.post('/subscription/checkout-link', (req, res) => {
  if (S.FREE_MODE) return bad(res, 'ScanPlate is completely free right now. There is nothing to pay.');
  const r = req.rest;
  const plan = (req.body || {}).plan || r.subscription.plan;
  if (!S.getPlans()[plan]) return bad(res, 'Unknown plan');
  const crypto = require('crypto');
  const co = { id: crypto.randomBytes(12).toString('hex'), restaurantId: r.id, plan, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString() };
  inMemoryData.checkouts = (inMemoryData.checkouts || []).filter((c) => new Date(c.expiresAt).getTime() > Date.now());
  inMemoryData.checkouts.unshift(co);
  persistDb();
  res.json({ success: true, url: `${S.menuBaseUrl()}/pay/${co.id}`, expiresAt: co.expiresAt });
});

/* ---------- orders / kitchen (Growth & Ultra) ---------- */
const { calculateOrderBill } = require('../utils/calculator');
const { phoneKey } = require('../services/crm');
function needOrdering(req, res, next) {
  if (!S.subscriptionState(req.rest).features.ordering) return S.planBlocked(res, 'ordering', 'Table ordering & the live kitchen screen are on Growth and Ultra');
  next();
}
const FLOW = { pending: ['cooking', 'cancelled'], cooking: ['ready', 'cancelled'], ready: ['served'], served: [], cancelled: [] };
function isTodayInIst(isoStr) {
  if (!isoStr) return false;
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return false;
    const orderDate = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    return orderDate === todayDate;
  } catch (_) {
    return false;
  }
}

router.get('/orders', needOrdering, (req, res) => {
  const mine = inMemoryData.orders.filter((o) => o.restaurantId === req.rest.id).slice(0, 300);
  const counts = {};
  for (const o of mine) counts[o.status] = (counts[o.status] || 0) + 1;
  const revenueToday = mine.filter((o) => o.status !== 'cancelled' && (isTodayInIst(o.createdAt) || isTodayInIst(o.payment && o.payment.paidAt))).reduce((n, o) => n + (o.totalAmount || 0), 0);
  res.json({ success: true, orders: mine, counts, revenueToday });
});
router.patch('/orders/:oid/status', needOrdering, (req, res) => {
  const o = inMemoryData.orders.find((x) => x.id === req.params.oid && x.restaurantId === req.rest.id);
  if (!o) return bad(res, 'Order not found', 404);
  const st = (req.body || {}).status;
  if (!(FLOW[o.status] || []).includes(st)) return bad(res, `Cannot move an order from ${o.status} to ${st}`, 409);
  o.status = st; o.updatedAt = new Date().toISOString();
  persistDb();
  RT.orderUpdate(o);
  res.json({ success: true, order: o });
});
router.patch('/orders/:oid/payment', needOrdering, (req, res) => {
  const o = inMemoryData.orders.find((x) => x.id === req.params.oid && x.restaurantId === req.rest.id);
  if (!o) return bad(res, 'Order not found', 404);
  const { status = 'paid', method = 'cash' } = req.body || {};
  o.payment = {
    status: status === 'paid' ? 'paid' : 'unpaid',
    method: status === 'paid' ? String(method).toLowerCase() : null,
    paidAt: status === 'paid' ? new Date().toISOString() : null,
  };
  o.updatedAt = new Date().toISOString();
  persistDb();
  RT.orderUpdate(o);
  res.json({ success: true, order: o });
});
/** Customer ledger / hisaab */
router.get('/customers', (req, res) => {
  if (!S.subscriptionState(req.rest).features.customers) return S.planBlocked(res, 'customers', 'Your guest list is on the Ultra plan'); // plan limit
  const mine = inMemoryData.orders.filter((o) => o.restaurantId === req.rest.id);
  const map = new Map();
  for (const o of mine) {
    const phone = String(o.customer?.phone || '').trim();
    const guestId = String(o.guestId || '').trim();
    const name = String(o.customer?.name || '').trim() || 'Guest';
    const key = phone || guestId || `${name}_${o.id}`;
    if (!map.has(key)) {
      map.set(key, {
        id: key,
        identifier: key, // the app deletes a guest's history by this
        name,
        phone: phone || '',
        guestId: guestId || '',
        totalOrders: 0,
        totalSpent: 0,
        lastOrderAt: o.createdAt,
        orders: [],
      });
    }
    const c = map.get(key);
    c.totalOrders += 1;
    if (o.status !== 'cancelled') c.totalSpent += (o.totalAmount || 0);
    c.orders.push({ id: o.id, token: o.token, tableNumber: o.tableNumber, totalAmount: o.totalAmount, status: o.status, payment: o.payment, createdAt: o.createdAt });
  }
  const list = Array.from(map.values()).sort((a, b) => (b.lastOrderAt || '').localeCompare(a.lastOrderAt || ''));
  // total / repeat / visits / spend / lastAt keep the Customers screen of already-installed app versions working
  for (const c of list) Object.assign(c, { visits: c.totalOrders, spend: Math.round(c.totalSpent), lastAt: c.lastOrderAt, favourite: '' });
  res.json({ success: true, customers: list, total: list.length, repeat: list.filter((c) => c.totalOrders > 1).length });
});
router.delete('/customers/:identifier', (req, res) => {
  if (!S.subscriptionState(req.rest).features.customers) return S.planBlocked(res, 'customers');
  const target = decodeURIComponent(req.params.identifier).trim();
  inMemoryData.orders = inMemoryData.orders.filter((o) => {
    if (o.restaurantId !== req.rest.id) return true;
    const phone = String(o.customer?.phone || '').trim();
    const guestId = String(o.guestId || '').trim();
    const nameKey = `${String(o.customer?.name || '').trim()}_${o.id}`;
    if (phone === target || guestId === target || nameKey === target || o.id === target) return false;
    return true;
  });
  persistDb();
  res.json({ success: true, message: 'Customer order history cleared successfully' });
});
/** Staff / waiter punches an order for a table. */
router.post('/orders', needOrdering, async (req, res) => {
  const r = req.rest;
  const { tableNumber, items, customerNotes, name, phone } = req.body || {};
  if (!tableNumber) return bad(res, 'Choose a table');
  if (phone && !phoneKey(phone)) return bad(res, 'Enter a valid 10-digit mobile number');
  if (!Array.isArray(items) || !items.length) return bad(res, 'Add at least one dish');
  const lines = [];
  for (const it of items) {
    const d = r.items.find((x) => x.id === it.dishId);
    if (!d) return bad(res, 'Dish not found', 404);
    const qty = parseInt(it.qty, 10);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) return bad(res, 'Invalid quantity');
    lines.push({ dishId: d.id, name: d.name, qty, price: S.effectivePrice(r, d, null), modifiers: [], notes: null });
  }
  const billing = calculateOrderBill({ items: lines, taxRatePercent: r.taxPercent || 0, discountPercent: 0 });
  const order = await withTableLock(`${r.id}_${tableNumber}`, async () => {
    r.orderSeq = (r.orderSeq || 0) + 1;
    const o = { id: `${r.shortId}-${r.orderSeq}`, token: r.orderSeq, trackKey: '', restaurantId: r.id, tableNumber: String(tableNumber), customer: { name: String(name || '').trim().slice(0, 60) || 'Walk-in', phone: phoneKey(phone) }, status: 'pending', items: lines, billing, totalAmount: billing.grandTotal, customerNotes: customerNotes || null, orderType: String(tableNumber) === 'Takeaway' ? 'takeaway' : 'dine_in', payment: { status: 'unpaid', method: null }, source: 'staff', createdAt: new Date().toISOString() };
    inMemoryData.orders.unshift(o);
    persistDb();
    RT.orderNew(r, o);
    return o;
  });
  res.status(201).json({ success: true, order });
});

/* ---------- notifications ---------- */
router.get('/notifications', (req, res) => {
  const list = req.rest.notifications.slice(0, 60);
  res.json({ success: true, notifications: list, unread: req.rest.notifications.filter((n) => !n.read).length });
});
router.post('/notifications/read', (req, res) => {
  const ids = (req.body || {}).ids;
  req.rest.notifications.forEach((n) => { if (!ids || ids.includes(n.id)) n.read = true; });
  persistDb();
  res.json({ success: true });
});
router.get('/feedback', (req, res) => res.json({ success: true, feedbacks: inMemoryData.feedbacks.filter((f) => f.restaurantId === req.rest.id).slice(0, 100) }));

/* ---------- account (owner profile) ---------- */
router.patch('/account', authLimiter, (req, res) => {
  const r = req.rest; const b = req.body || {};
  const ownerName = typeof b.ownerName === 'string' ? b.ownerName.trim() : r.ownerName;
  if (ownerName !== r.ownerName && (ownerName.length < 2 || ownerName.length > 60)) return bad(res, 'Enter your name', 422);
  if (typeof b.email === 'string' && OTP.cleanEmail(b.email) !== r.email) return bad(res, 'Confirm the new email with a code first', 403);
  const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  if (typeof b.phone === 'string' && digits(b.phone) !== digits(r.phone)) {
    // the mobile number is the login, so changing it needs the password
    const phone = b.phone.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(phone)) return bad(res, 'Enter a valid 10-digit Indian mobile number', 422);
    if (!S.verifyPassword(b.currentPassword, r.owner)) return bad(res, 'Enter your current password to change the login number', 403);
    if (inMemoryData.restaurants.some((x) => x.id !== r.id && digits(x.phone) === phone)) return bad(res, 'This mobile number is already used by another restaurant', 409);
    r.phone = phone;
    rebuildIndexes();
  }
  r.ownerName = ownerName;
  persistDb();
  res.json({ success: true, restaurant: summary(r) });
});
/** Change / add email: code goes to the NEW address, then /account/email/verify saves it. */
router.post('/account/email', authLimiter, async (req, res) => {
  const e = OTP.cleanEmail((req.body || {}).email);
  if (!OTP.validEmail(e)) return bad(res, 'Enter a valid email address');
  if (inMemoryData.restaurants.some((x) => x.email === e && x.id !== req.rest.id)) return bad(res, 'This email is used by another restaurant', 409);
  sent(res, await OTP.send('email', `${req.rest.id}:${e}`, e, req.rest.ownerName), e);
});
router.post('/account/email/verify', authLimiter, (req, res) => {
  const r = req.rest; const e = OTP.cleanEmail((req.body || {}).email);
  const c = OTP.check('email', `${r.id}:${e}`, (req.body || {}).code);
  if (!c.ok) return bad(res, c.error, 400);
  r.email = e; r.emailVerified = true;
  persistDb();
  res.json({ success: true, restaurant: summary(r) });
});
router.post('/account/password', (req, res) => {
  const { current, next } = req.body || {};
  if (!S.verifyPassword(current, req.rest.owner)) return bad(res, 'Current password is wrong', 403);
  if (!next || String(next).length < 6) return bad(res, 'New password must be at least 6 characters');
  req.rest.owner = S.hashPassword(next);
  persistDb();
  res.json({ success: true });
});

/**
 * Delete account (Google Play requirement): the owner confirms with their password, then the restaurant, its menu,
 * orders, guest feedback and checkout links are permanently removed and the public menu stops working.
 */
router.post('/account/delete', (req, res) => {
  const r = req.rest;
  const { password } = req.body || {};
  if (!S.verifyPassword(password, r.owner)) return bad(res, 'Password is wrong', 403);
  const id = r.id;
  inMemoryData.restaurants = inMemoryData.restaurants.filter((x) => x.id !== id);
  for (const k of ['orders', 'feedbacks', 'checkouts']) {
    if (Array.isArray(inMemoryData[k])) inMemoryData[k] = inMemoryData[k].filter((x) => x.restaurantId !== id);
  }
  if (Array.isArray(inMemoryData.pushSubs)) inMemoryData.pushSubs = inMemoryData.pushSubs.filter((x) => x.who !== `rest:${id}`);
  rebuildIndexes();
  recordActivity('restaurant', 'Account deleted', `${r.name} deleted their account from the app.`);
  persistDb();
  res.json({ success: true });
});

/* ---------- dish photo upload ---------- */
const multer = require('multer');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const ImageVault = require('../services/imageVault');
const uploadDir = path.join(__dirname, '../../uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (q, f, cb) => cb(null, !f.mimetype || /^image\/|octet-stream|application\//.test(f.mimetype) || /\.(jpe?g|png|webp|heic|heif|gif)$/i.test(f.originalname)),
});
router.post('/upload', upload.single('image'), async (req, res) => {
  const kind = String(req.query.kind || 'dish');
  const rot = parseInt(req.query.rotate, 10) || 0;
  const aspect = String(req.query.aspect || (kind === 'logo' ? '1:1' : kind === 'cover' ? '16:9' : '4:3'));
  const f = S.subscriptionState(req.rest).features;
  if (kind === 'dish' && !(f.photosPerDish > 0)) return S.planBlocked(res, 'photosPerDish');
  if (kind === 'cover' && !f.coverImage) return S.planBlocked(res, 'coverImage');
  if (!req.file) return bad(res, 'No image received');
  try {
    const name = `${req.rest.shortId}_${Date.now().toString(36)}.webp`;
    let sImg = sharp(req.file.buffer);
    if (rot) {
      sImg = sImg.rotate(rot);
    } else {
      sImg = sImg.rotate(); // auto-orient by EXIF
    }
    let targetW = 1000;
    let targetH = 1000;
    let fit = 'inside';
    if (aspect === '1:1') {
      targetW = 800; targetH = 800; fit = 'cover';
    } else if (aspect === '4:3') {
      targetW = 800; targetH = 600; fit = 'cover';
    } else if (aspect === '16:9') {
      targetW = 960; targetH = 540; fit = 'cover';
    }
    await sImg.resize(targetW, targetH, { fit, withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(uploadDir, name));
    ImageVault.preserveFile(name);
    const origin = process.env.PUBLIC_API_URL || 'https://qrmenu.piyushassudani.in';
    res.json({ success: true, url: `${origin.replace(/\/$/, '')}/uploads/${name}` });
  } catch (_) { bad(res, 'That file is not a photo we can read. Use a JPG, PNG, WEBP or HEIC image.', 422); }
});

/* ---------- analytics (Growth+) ---------- */
router.get('/analytics', (req, res) => {
  const r = req.rest;
  const f = S.subscriptionState(r).features;
  if (!f.analytics) return S.planBlocked(res, 'analytics', 'Scan & dish analytics are on Growth and Ultra');
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * S.DAY).toISOString().slice(0, 10);
    days.push({ date: d, scans: (r.scanDaily && r.scanDaily[d]) || 0 });
  }
  const top = [...r.items].sort((a, b) => (b.views || 0) - (a.views || 0)).slice(0, 5).map((i) => ({ name: i.name, views: i.views || 0 }));
  const orders = inMemoryData.orders.filter((o) => o.restaurantId === r.id && o.status !== 'cancelled');
  const sold = {};
  for (const o of orders) for (const l of o.items) sold[l.name] = (sold[l.name] || 0) + l.qty;
  const bestSellers = Object.entries(sold).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, qty]) => ({ name, qty }));
  const revenue = orders.reduce((n, o) => n + (o.totalAmount || 0), 0);
  res.json({ success: true, totalScans: r.totalScans || 0, days, top, bestSellers, orderCount: orders.length, revenue, avgOrder: orders.length ? Math.round(revenue / orders.length) : 0 });
});

/* ---------- disputes & grievances ---------- */
router.get('/grievances', (req, res) => {
  const list = (inMemoryData.grievances || [])
    .filter((g) => g.restaurantId === req.rest.id)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ success: true, grievances: list });
});

router.post('/grievances', async (req, res) => {
  const b = req.body || {};
  const category = String(b.category || 'other').trim();
  const description = String(b.description || '').trim();
  if (!description || description.length < 10) {
    return bad(res, 'Please provide at least 10 characters describing your dispute or grievance');
  }

  const ticketId = `GRV-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const g = {
    id: ticketId,
    restaurantId: req.rest.id,
    restaurantName: req.rest.name,
    ownerName: req.rest.ownerName,
    ownerPhone: req.rest.phone,
    ownerEmail: req.rest.email || b.contactEmail || '',
    category,
    subject: String(b.subject || category).slice(0, 120),
    description,
    utrRef: String(b.utrRef || '').trim(),
    contactPhone: String(b.contactPhone || req.rest.phone || '').trim(),
    contactEmail: String(b.contactEmail || req.rest.email || '').trim(),
    status: 'acknowledged',
    createdAt: new Date().toISOString(),
    acknowledgedAt: new Date().toISOString(),
  };

  if (!Array.isArray(inMemoryData.grievances)) inMemoryData.grievances = [];
  inMemoryData.grievances.push(g);
  recordActivity('grievance', `Dispute / Grievance filed by ${req.rest.name}`, `${category}: Ticket ${ticketId}`);
  persistDb();

  // Send email to admin / Nodal officer
  try {
    const adminEmail = process.env.ADMIN_EMAIL || 'assudanigroup@gmail.com';
    await Mailer.send(
      adminEmail,
      `[Dispute / Grievance ${ticketId}] ${req.rest.name}: ${category}`,
      `Grievance Ticket: ${ticketId}\n` +
      `Restaurant: ${req.rest.name} (ShortID: ${req.rest.shortId})\n` +
      `Owner: ${req.rest.ownerName} (${req.rest.phone})\n` +
      `Category: ${category}\n` +
      `UTR / Reference: ${g.utrRef || 'N/A'}\n` +
      `Callback Phone: ${g.contactPhone}\n` +
      `Contact Email: ${g.contactEmail}\n\n` +
      `Details / Description:\n${description}\n\n` +
      `Registered At: ${g.createdAt}\n` +
      `Statutory SLA: Acknowledged immediately · Formal resolution within 24-48 business hours.`
    );
  } catch (_) {}

  res.json({
    success: true,
    ticketId,
    grievance: g,
    message: 'Your dispute / grievance has been registered. Under DPDP Act 2023 & Consumer Protection rules, Nodal Officer (Piyush Assudani) will review and reach out within 24 hours.',
    nodalOfficer: {
      name: 'Piyush Assudani',
      role: 'Founder & Grievance Officer, Assudani Developers',
      email: 'assudanigroup@gmail.com',
      phone: '+91 9413879444',
    },
  });
});

router.use(require('./ownerOps'));
router.use(require('./ownerCrm'));
router.use(require('./ownerAdvanced'));

module.exports = router;
module.exports.summary = summary;
