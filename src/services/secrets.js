/** Secrets that must never have a value written in the code. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
// values that were once published in this repository (as SHA-256), so anyone could know them
const PUBLISHED = new Set([
  'b0df0f4ff0e775f52679afb65803560ff4a703d24f44afaea8de6555748f1f2b',
  'f46b6cd09887a65332e39fc5a783d17411a533b5edfd78f1a8d3834d8c18997b',
  'e2186dbdb1bb4193608605e84f33208765b5693b55edd4f730a719a100eeea6f',
]);
const isPublished = (v) => PUBLISHED.has(sha(v));

/** JWT_SECRET from the environment, else a random one kept next to the database (created on first start). */
function jwtSecret() {
  const env = (process.env.JWT_SECRET || '').trim();
  if (env && !isPublished(env)) return env;
  if (env) console.warn('[Security] JWT_SECRET is a published example value, so it is ignored. Set a long random one.');
  const file = path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, '../../data/db.json')), '.jwt-secret');
  const read = () => { try { return fs.readFileSync(file, 'utf8').trim(); } catch (_) { return ''; } };
  const saved = read();
  if (saved.length >= 32) return saved;
  const fresh = crypto.randomBytes(48).toString('base64url');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // two processes may start together: the first one wins, the other reads its value
    fs.writeFileSync(file, fresh, { mode: 0o600, flag: saved ? 'w' : 'wx' });
    return fresh;
  } catch (e) {
    const other = read();
    if (other.length >= 32) return other;
    console.warn(`[Security] Could not save the sign-in secret (${e.code}). Everyone must sign in again after each restart. Set JWT_SECRET.`);
    return fresh;
  }
}

module.exports = { jwtSecret, isPublished };
