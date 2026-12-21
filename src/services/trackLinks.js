/**
 * Tracked Campaign Links: create short shareable links (e.g. /r/jaipur-wa -> https://scanplate.pages.dev?ref=jaipur-wa)
 * and see real clicks, unique visitors, device/OS/browser breakdown, referrer source, and sign-up conversions in Admin.
 * Privacy-friendly: raw IP addresses are NEVER stored (only a salted SHA-256 fingerprint hash).
 */
const crypto = require('crypto');
const { inMemoryData, persistDb } = require('../db');

const DEFAULT_TARGET = () => (process.env.DEFAULT_APP_URL || 'https://scanplate.pages.dev').replace(/\/$/, '');
const MAX_EVENTS = 250;
const MAX_VISITORS = 5000;

const BOT_RE = /(WhatsApp\/|facebookexternalhit|Facebot|Twitterbot|TelegramBot|Slackbot|Discordbot|LinkedInBot|Googlebot|bingbot|DuckDuckBot|Applebot|curl\/|wget\/|python-requests|HeadlessChrome|bot\b|crawler|spider|preview)/i;

function ensureLinks() {
  if (!Array.isArray(inMemoryData.trackLinks)) inMemoryData.trackLinks = [];
  return inMemoryData.trackLinks;
}

function cleanSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function randomSlug() {
  return 'sp-' + crypto.randomBytes(3).toString('hex');
}

function isValidTarget(url) {
  try {
    const u = new URL(String(url || '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch (_) {
    return false;
  }
}

function parseUserAgent(uaRaw) {
  const ua = String(uaRaw || '');
  const bot = BOT_RE.test(ua);

  // OS
  let os = 'Other';
  if (/iPhone|iPod/i.test(ua)) os = 'iOS';
  else if (/iPad/i.test(ua)) os = 'iPadOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux|CrOS/i.test(ua)) os = 'Linux';

  // Device type
  let device = 'Desktop';
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
    device = 'Tablet';
  } else if (/iPhone|iPod|Mobile|Android|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    device = 'Mobile';
  }

  // Friendly device label (e.g. "Android Phone", "iPhone", "MacBook / Desktop")
  let deviceLabel = 'Desktop';
  if (os === 'iOS') deviceLabel = 'iPhone';
  else if (os === 'iPadOS') deviceLabel = 'iPad';
  else if (os === 'Android' && device === 'Tablet') deviceLabel = 'Android Tablet';
  else if (os === 'Android') deviceLabel = 'Android Phone';
  else if (os === 'Windows') deviceLabel = 'Windows PC';
  else if (os === 'macOS') deviceLabel = 'Mac';
  else if (os === 'Linux') deviceLabel = 'Linux PC';

  // Browser / In-app browser
  let browser = 'Other';
  if (/WhatsApp/i.test(ua)) browser = 'WhatsApp';
  else if (/Instagram/i.test(ua)) browser = 'Instagram';
  else if (/FBAN|FBAV|FB_IAB/i.test(ua)) browser = 'Facebook';
  else if (/Telegram/i.test(ua)) browser = 'Telegram';
  else if (/EdgA?|Edge/i.test(ua)) browser = 'Edge';
  else if (/OPR|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung';
  else if (/CriOS|Chrome/i.test(ua)) browser = 'Chrome';
  else if (/FxiOS|Firefox/i.test(ua)) browser = 'Firefox';
  else if (/Safari/i.test(ua) && !/Chrome|Chromium/i.test(ua)) browser = 'Safari';

  return { bot, os, device, deviceLabel, browser };
}

function parseReferrer(refRaw) {
  const s = String(refRaw || '').trim();
  if (!s) return 'Direct / App';
  try {
    const h = new URL(s).hostname.replace(/^www\./, '').toLowerCase();
    if (h.includes('whatsapp')) return 'WhatsApp';
    if (h.includes('instagram')) return 'Instagram';
    if (h.includes('facebook') || h.includes('fb.com')) return 'Facebook';
    if (h.includes('t.me') || h.includes('telegram')) return 'Telegram';
    if (h.includes('youtube') || h.includes('youtu.be')) return 'YouTube';
    if (h.includes('google')) return 'Google';
    return h.slice(0, 40);
  } catch (_) {
    return 'Direct / App';
  }
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.headers['cf-connecting-ip'] || req.ip || req.socket?.remoteAddress || 'unknown';
}

function incMap(obj, key) {
  const k = key || 'Other';
  obj[k] = (obj[k] || 0) + 1;
}

function recordClick(link, req) {
  const ua = req.headers['user-agent'] || '';
  const info = parseUserAgent(ua);
  // Do not inflate click stats with WhatsApp / social link-preview bots
  if (info.bot) return { ignored: true, reason: 'bot' };

  const ip = clientIp(req);
  const hash = crypto.createHash('sha256').update(`${link.id}|${ip}|${ua}`).digest('hex').slice(0, 12);
  link.visitorHashes = Array.isArray(link.visitorHashes) ? link.visitorHashes : [];
  const isUnique = !link.visitorHashes.includes(hash);
  if (isUnique) {
    link.visitorHashes.push(hash);
    if (link.visitorHashes.length > MAX_VISITORS) link.visitorHashes = link.visitorHashes.slice(-MAX_VISITORS);
    link.uniqueClicks = (link.uniqueClicks || 0) + 1;
  }

  link.clicks = (link.clicks || 0) + 1;
  link.devices = link.devices || {};
  link.os = link.os || {};
  link.browsers = link.browsers || {};
  link.sources = link.sources || {};
  link.daily = link.daily || {};

  incMap(link.devices, info.deviceLabel);
  incMap(link.os, info.os);
  incMap(link.browsers, info.browser);

  const source = parseReferrer(req.headers.referer || req.headers.referrer || req.query.src);
  incMap(link.sources, source);

  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  link.daily[day] = (link.daily[day] || 0) + 1;

  const country = String(req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || '').toUpperCase().slice(0, 2) || '';
  const event = {
    at: new Date().toISOString(),
    unique: isUnique,
    device: info.device,
    deviceLabel: info.deviceLabel,
    os: info.os,
    browser: info.browser,
    source,
    country,
  };
  link.events = Array.isArray(link.events) ? link.events : [];
  link.events.unshift(event);
  if (link.events.length > MAX_EVENTS) link.events = link.events.slice(0, MAX_EVENTS);
  link.lastClickAt = event.at;
  persistDb();
  return { ignored: false, event };
}

function recordSignup(refSlug, restaurant) {
  const slug = cleanSlug(refSlug);
  if (!slug) return null;
  const link = ensureLinks().find((l) => l.slug === slug);
  if (!link) return null;
  link.signups = (link.signups || 0) + 1;
  link.lastSignupAt = new Date().toISOString();
  link.signupList = Array.isArray(link.signupList) ? link.signupList : [];
  link.signupList.unshift({ id: restaurant.id, name: restaurant.name, city: restaurant.city || '', at: link.lastSignupAt });
  if (link.signupList.length > 50) link.signupList = link.signupList.slice(0, 50);
  persistDb();
  return link;
}

function buildDestination(link) {
  const base = isValidTarget(link.targetUrl) ? link.targetUrl : DEFAULT_TARGET();
  const u = new URL(base);
  if (!u.searchParams.has('ref')) u.searchParams.set('ref', link.slug);
  return u.toString();
}

function shortBaseUrl(req) {
  const env = process.env.PUBLIC_API_URL;
  if (env) return env.replace(/\/$/, '');
  if (req) return `${req.protocol}://${req.get('host')}`;
  return 'https://qrmenu.piyushassudani.in';
}

function viewLink(link, req) {
  const base = shortBaseUrl(req);
  const clicks = link.clicks || 0;
  const signups = link.signups || 0;
  return {
    id: link.id,
    name: link.name,
    slug: link.slug,
    shortUrl: `${base}/r/${link.slug}`,
    targetUrl: link.targetUrl || DEFAULT_TARGET(),
    sourceTag: link.sourceTag || '',
    isActive: link.isActive !== false,
    createdAt: link.createdAt,
    lastClickAt: link.lastClickAt || null,
    lastSignupAt: link.lastSignupAt || null,
    clicks,
    uniqueClicks: link.uniqueClicks || 0,
    signups,
    conversionRate: clicks > 0 ? Math.round((signups / clicks) * 1000) / 10 : 0,
    devices: link.devices || {},
    os: link.os || {},
    browsers: link.browsers || {},
    sources: link.sources || {},
    daily: link.daily || {},
    events: (link.events || []).slice(0, 50),
    signupList: (link.signupList || []).slice(0, 25),
  };
}

function createLink({ name, slug, targetUrl, sourceTag }) {
  const links = ensureLinks();
  const cleanName = String(name || '').trim().slice(0, 80);
  if (!cleanName) return { ok: false, error: 'Give this link a name (e.g. Jaipur WhatsApp Group)' };
  let s = cleanSlug(slug || cleanName);
  if (!s || s.length < 2) s = randomSlug();
  if (links.some((l) => l.slug === s)) {
    if (slug) return { ok: false, error: `Short code "${s}" is already taken. Try another.` };
    s = `${s.slice(0, 20)}-${crypto.randomBytes(2).toString('hex')}`;
  }
  const dest = String(targetUrl || DEFAULT_TARGET()).trim();
  if (!isValidTarget(dest)) return { ok: false, error: 'Enter a valid http/https target URL' };

  const link = {
    id: `lnk-${crypto.randomBytes(4).toString('hex')}`,
    name: cleanName,
    slug: s,
    targetUrl: dest,
    sourceTag: String(sourceTag || '').trim().slice(0, 40),
    isActive: true,
    createdAt: new Date().toISOString(),
    clicks: 0,
    uniqueClicks: 0,
    signups: 0,
    devices: {},
    os: {},
    browsers: {},
    sources: {},
    daily: {},
    events: [],
    signupList: [],
    visitorHashes: [],
  };
  links.unshift(link);
  persistDb();
  return { ok: true, link };
}

module.exports = {
  DEFAULT_TARGET,
  ensureLinks,
  cleanSlug,
  isValidTarget,
  parseUserAgent,
  recordClick,
  recordSignup,
  buildDestination,
  viewLink,
  createLink,
};
