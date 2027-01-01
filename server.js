/* ============================================================
   Doflow novels backend  -  server.js  (Render)  -  final
   Node 18+   |   npm i express cors firebase-admin
   ============================================================ */
'use strict';
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const admin = require('firebase-admin');

/* ---------- settings ---------- */
const PORT = process.env.PORT || 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'whytewritingservice@gmail.com').toLowerCase();
const PREFIX = process.env.COLLECTION_PREFIX || 'df2_';
const FLW_SECRET = process.env.FLW_SECRET_KEY || '';
const FLW_HASH = process.env.FLW_SECRET_HASH || '';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

const AUTHOR_PCT = 70;        /* authors keep 70% of every chapter unlock */
const SEND_FEE = 0.2;         /* fee added to every CODO transfer */
const MIN_SEND = 1;
const BETA_CUT = 5;           /* platform cut on each half of a beta fee */
const MIN_PAYOUT = 1000;
const MIN_TOPUP = 50;
const MAX_TOPUP = 1000000;
const MAX_TRIES = 5;          /* wrong PINs before a lock */
const LOCK_MIN = 15;
const PIN_CHANGE_WAIT = 24 * 3600 * 1000;
const CUR7 = ['USD', 'EUR', 'GBP', 'NGN', 'GHS', 'KES', 'ZAR'];
const PACKS = [100, 500, 1000, 5000];

/* ---------- firebase ---------- */
function loadCredential() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return admin.credential.applicationDefault();
  let txt = raw.trim();
  if (txt[0] !== '{') txt = Buffer.from(txt, 'base64').toString('utf8');
  const sa = JSON.parse(txt);
  if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  return admin.credential.cert(sa);
}
admin.initializeApp({ credential: loadCredential() });
const db = admin.firestore();
const { FieldValue, Timestamp, AggregateField } = require('firebase-admin/firestore');

const col = n => db.collection(PREFIX + n);
const ref = (n, id) => col(n).doc(String(id));
const now = () => FieldValue.serverTimestamp();
const inc = n => FieldValue.increment(n);
const r2 = x => Math.round(x * 100) / 100;
const last4 = s => String(s || '').replace(/\s/g, '').slice(-4);
const num = v => (Number.isFinite(+v) ? +v : 0);

const fail = (status, message) => Object.assign(new Error(message), { status });
const h = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    console.error('ERROR', req.method, req.path, e);
    res.status(500).json({ error: 'Something went wrong on the server. Try again.' });
  }
};

/* Firestore timestamps become plain milliseconds before they leave the server */
const toMs = v => (v && typeof v.toMillis === 'function') ? v.toMillis() : v;
const plain = (d, id) => {
  const o = { id };
  Object.keys(d || {}).forEach(k => { o[k] = toMs(d[k]); });
  return o;
};

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || !ORIGINS.length || ORIGINS.includes(origin)) return cb(null, true);
    cb(null, false);
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Authorization', 'Content-Type']
}));
app.use(express.json({
  limit: '60kb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

/* small in-memory rate limiter */
const hits = new Map();
setInterval(() => { const t = Date.now(); hits.forEach((v, k) => { if (v.reset < t) hits.delete(k); }); }, 60000).unref();
const limit = (name, max, windowMs) => (req, res, next) => {
  const key = name + ':' + (req.uid || req.ip);
  const t = Date.now();
  let v = hits.get(key);
  if (!v || v.reset < t) { v = { n: 0, reset: t + windowMs }; hits.set(key, v); }
  if (++v.n > max) return res.status(429).json({ error: 'Too many requests. Slow down and try again soon.' });
  next();
};

/* ---------- who is calling ---------- */
const authed = async (req, res, next) => {
  try {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return res.status(401).json({ error: 'Sign in first.' });
    const t = await admin.auth().verifyIdToken(m[1]);
    req.uid = t.uid;
    req.email = String(t.email || '').toLowerCase();
    /* only the owner's verified email is ever the admin. Nobody can award it to themselves. */
    req.isAdmin = req.email === ADMIN_EMAIL && t.email_verified === true;
    next();
  } catch (e) {
    res.status(401).json({ error: 'Your session expired. Sign in again.' });
  }
};
const adminOnly = (req, res, next) => req.isAdmin ? next() : res.status(403).json({ error: 'Not allowed.' });
const api = [authed, limit('api', 240, 60000)];
const adm = [authed, adminOnly, limit('adm', 240, 60000)];

app.get('/', (req, res) => res.json({ ok: true, name: 'Doflow novels backend' }));
app.get('/health', (req, res) => res.json({ ok: true }));

/* ---------- shared helpers ---------- */
async function nameOf(uid) {
  try {
    const s = await ref('users', uid).get();
    const d = s.exists ? s.data() : {};
    return String(d.penName || d.name || d.displayName || 'Reader').slice(0, 60);
  } catch (e) { return 'Reader'; }
}
function audit(uid, action, detail, result) {
  return col('auditLog').add({ uid, action: String(action).slice(0, 60), detail: String(detail || '').slice(0, 200), result: String(result || '').slice(0, 100), route: '', source: 'server', ts: now() }).catch(() => {});
}
function addTx(t, uid, o) {
  const r = col('codoTransactions').doc();
  t.set(r, { uid, status: 'settled', createdAt: now(), ...o });
  return r.id;
}
function addLedger(t, e) {
  if (!(Math.abs(e.amount) > 0)) return;
  t.set(col('platformLedger').doc(), { type: e.type, amount: r2(e.amount), ref: e.ref || '', note: e.note || '', ts: now() });
  t.set(ref('platformSettings', 'totals'), { earned: inc(r2(e.amount)) }, { merge: true });
}
function notify(t, to, type, text, route) {
  const r = col('notifications').doc();
  const d = { to, from: 'system', type, text: String(text).slice(0, 200), route: route || '', read: false, ts: now() };
  if (t) t.set(r, d); else r.set(d).catch(() => {});
}

/* ---------- PIN ---------- */
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const samePin = (pin, salt, hash) => {
  const a = Buffer.from(hashPin(pin, salt), 'hex'), b = Buffer.from(String(hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
async function checkPin(uid, pin, human, wrongText) {
  if (!/^\d{4,6}$/.test(String(pin || ''))) throw fail(400, human ? 'Enter your PIN (4 to 6 digits)' : 'wrong_pin');
  const r = ref('payoutProfiles', uid);
  const res = await db.runTransaction(async t => {
    const s = await t.get(r), p = s.exists ? s.data() : {};
    if (!p.pinHash) throw fail(400, human ? 'Create a PIN first.' : 'pin_not_set');
    const lk = p.pinLock || { n: 0, until: 0 };
    if (lk.until > Date.now()) throw fail(429, human ? 'Too many wrong PINs. Try again later.' : 'pin_locked');
    if (samePin(pin, p.pinSalt, p.pinHash)) {
      if (lk.n) t.set(r, { pinLock: { n: 0, until: 0 } }, { merge: true });
      return { ok: true };
    }
    const n = (lk.n || 0) + 1, locked = n >= MAX_TRIES;
    t.set(r, { pinLock: locked ? { n: 0, until: Date.now() + LOCK_MIN * 60000 } : { n, until: 0 } }, { merge: true });
    return { ok: false, locked };
  });
  if (res.ok) return;
  if (res.locked) throw fail(429, human ? 'Too many wrong PINs. Try again later.' : 'pin_locked');
  throw fail(400, human ? (wrongText || 'Wrong PIN') : 'wrong_pin');
}
function pinFields(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { pinSalt: salt, pinHash: hashPin(pin, salt), pinSetAt: Date.now(), pinLock: { n: 0, until: 0 } };
}

/* ---------- Flutterwave ---------- */
async function flw(method, path, body) {
  if (!FLW_SECRET) throw fail(503, 'Payments are not switched on yet.');
  const r = await fetch('https://api.flutterwave.com/v3' + path, {
    method,
    headers: { Authorization: 'Bearer ' + FLW_SECRET, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && j.status === 'success', data: j.data, message: j.message };
}

/* ============================================================
   PAYOUT METHOD  (same for every user, including the owner)
   ============================================================ */
const publicAccount = a => a ? {
  method: a.method, country: a.country, bank: a.bank || '', provider: a.provider || '',
  holder: a.holder || '', verified: !!a.verified, mask: a.mask || ''
} : null;

app.get('/api/payout/me', api, h(async (req, res) => {
  const r = ref('payoutProfiles', req.uid);
  const out = await db.runTransaction(async t => {
    const s = await t.get(r), p = s.exists ? s.data() : {};
    if (p.pending && p.pending.effectiveAt <= Date.now()) {
      t.set(r, { current: p.pending.account, pending: FieldValue.delete() }, { merge: true });
      p.current = p.pending.account; p.pending = null;
    }
    return p;
  });
  res.json({
    hasPin: !!out.pinHash,
    current: publicAccount(out.current),
    pending: out.pending ? { account: publicAccount(out.pending.account), effectiveAt: out.pending.effectiveAt } : null
  });
}));

const bankCache = new Map();
app.get('/api/banks', api, h(async (req, res) => {
  const c = String(req.query.country || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return res.json({ banks: [] });
  const hit = bankCache.get(c);
  if (hit && hit.t > Date.now() - 3600000) return res.json({ banks: hit.banks });
  let banks = [];
  try {
    const r = await flw('GET', '/banks/' + c);
    if (r.ok && Array.isArray(r.data)) banks = r.data.map(b => ({ code: b.code, name: b.name })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) { /* no bank list for this country */ }
  bankCache.set(c, { t: Date.now(), banks });
  res.json({ banks });
}));

const norm = s => String(s || '').toUpperCase().replace(/[^A-Z]/g, '');
async function resolveName(bankCode, accountNumber) {
  const r = await flw('POST', '/accounts/resolve', { account_number: accountNumber, account_bank: bankCode });
  if (!r.ok || !r.data || !r.data.account_name) return null;
  return r.data.account_name;
}
app.post('/api/payout/verify', api, limit('verify', 20, 600000), h(async (req, res) => {
  const { bankCode, accountNumber } = req.body || {};
  if (!/^[A-Za-z0-9]{2,12}$/.test(String(bankCode || '')) || !/^\d{6,20}$/.test(String(accountNumber || '')))
    throw fail(400, 'Check the bank and the account number.');
  let name = null;
  try { name = await resolveName(bankCode, accountNumber); } catch (e) { if (e.status) throw e; }
  if (!name) throw fail(404, 'We could not confirm the name on that account.');
  res.json({ name });
}));

app.post('/api/payout/pin', api, limit('pin', 20, 600000), h(async (req, res) => {
  const { pin, newPin } = req.body || {};
  if (!/^\d{4,6}$/.test(String(newPin || ''))) throw fail(400, 'PIN must be 4 to 6 digits');
  const r = ref('payoutProfiles', req.uid);
  const s = await r.get();
  if (s.exists && s.data().pinHash) await checkPin(req.uid, pin, true, 'Wrong current PIN');
  await r.set(pinFields(newPin), { merge: true });
  res.json({ ok: true });
}));

app.post('/api/payout/save', api, limit('psave', 20, 600000), h(async (req, res) => {
  const b = req.body || {};
  const r = ref('payoutProfiles', req.uid);
  const snap = await r.get(), p = snap.exists ? snap.data() : {};
  let setPin = null;
  if (p.pinHash) await checkPin(req.uid, b.pin, true);
  else {
    if (!/^\d{4,6}$/.test(String(b.pin || ''))) throw fail(400, 'PIN must be 4 to 6 digits');
    setPin = pinFields(b.pin);
  }
  const country = String(b.country || '').toUpperCase().slice(0, 2);
  if (!/^[A-Z]{2}$/.test(country) && country !== 'XX') throw fail(400, 'Choose the country.');
  const holder = String(b.holder || '').trim().slice(0, 80);
  if (holder.length < 2) throw fail(400, 'Enter the account holder name.');
  const acc = { method: b.method === 'mobile' ? 'mobile' : 'bank', country, holder, verified: false, riskAccepted: !!b.riskAccepted, bank: '', provider: '' };
  if (acc.method === 'mobile') {
    const mn = String(b.mobileNumber || '').replace(/[\s-]/g, '');
    if (!/^\+\d{8,15}$/.test(mn)) throw fail(400, 'Use the international format, for example +254700000000.');
    acc.provider = String(b.provider || 'Other').slice(0, 40); acc.mobileNumber = mn; acc.mask = last4(mn);
  } else if (b.iban) {
    const ib = String(b.iban).replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(ib)) throw fail(400, 'That IBAN does not look right.');
    const sw = String(b.swift || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(sw)) throw fail(400, 'That SWIFT or BIC does not look right.');
    acc.iban = ib; acc.swift = sw; acc.bank = String(b.bankName || '').slice(0, 80); acc.mask = last4(ib);
    if (!acc.bank) throw fail(400, 'Enter the bank name.');
  } else {
    const an = String(b.accountNumber || '').replace(/\s/g, '');
    if (!/^\d{6,20}$/.test(an)) throw fail(400, 'Enter the account number.');
    acc.accountNumber = an; acc.bankCode = String(b.bankCode || '').slice(0, 12); acc.bank = String(b.bankName || '').slice(0, 80); acc.mask = last4(an);
    if (!acc.bank) throw fail(400, 'Choose or type the bank.');
    /* the server decides if it is verified. The app's word is not enough */
    if (b.verified && acc.bankCode && acc.bankCode !== '__o') {
      try { const nm = await resolveName(acc.bankCode, an); if (nm && norm(nm) === norm(holder)) acc.verified = true; } catch (e) { /* stays unverified */ }
    }
  }
  if (!acc.verified && !b.riskAccepted) throw fail(400, 'Tick the risk box to save an account that could not be verified.');
  const update = { ...(setPin || {}), updatedAt: now() };
  let status = 'active', effectiveAt = 0;
  if (!p.current) update.current = acc;
  else { effectiveAt = Date.now() + PIN_CHANGE_WAIT; update.pending = { account: acc, effectiveAt }; status = 'pending'; }
  await r.set(update, { merge: true });
  audit(req.uid, 'Payout method', acc.method + ' ••••' + acc.mask, status);
  res.json(status === 'pending' ? { status, effectiveAt } : { status });
}));

/* ============================================================
   CODO ACCOUNT NUMBER, LOOKUP AND SENDING
   ============================================================ */
const checkDigit = p => { let s = 0; for (let i = 0; i < p.length; i++) { let d = +p[p.length - 1 - i]; if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } s += d; } return (10 - s % 10) % 10; };
const validNumber = n => /^\d{10}$/.test(String(n)) && checkDigit(String(n).slice(0, 9)) === +String(n)[9];
const makeNumber = () => { let p = String(1 + crypto.randomInt(9)); for (let i = 1; i < 9; i++) p += crypto.randomInt(10); return p + checkDigit(p); };

app.get('/api/codo/account', api, h(async (req, res) => {
  const ur = ref('users', req.uid);
  const s = await ur.get();
  if (s.exists && validNumber(s.data().codoNumber)) return res.json({ number: s.data().codoNumber });
  for (let i = 0; i < 8; i++) {
    const n = makeNumber();
    try {
      const out = await db.runTransaction(async t => {
        const u = await t.get(ur);
        if (u.exists && validNumber(u.data().codoNumber)) return u.data().codoNumber;
        const ar = ref('codoAccounts', n);
        if ((await t.get(ar)).exists) return null;
        t.set(ar, { uid: req.uid, createdAt: now() });
        t.set(ur, { codoNumber: n }, { merge: true });
        return n;
      });
      if (out) return res.json({ number: out });
    } catch (e) { if (e.status) throw e; }
  }
  throw fail(500, 'Could not make your number. Try again.');
}));

app.get('/api/codo/lookup', api, limit('lookup', 30, 60000), h(async (req, res) => {
  const n = String(req.query.number || '').replace(/\D/g, '');
  if (!validNumber(n)) throw fail(400, 'That account number is not valid.');
  const a = await ref('codoAccounts', n).get();
  if (!a.exists) throw fail(404, 'Account not found.');
  if (a.data().uid === req.uid) throw fail(400, 'You cannot send CODO to yourself.');
  res.json({ name: await nameOf(a.data().uid) });
}));

app.post('/api/codo/send', api, limit('send', 30, 600000), h(async (req, res) => {
  const b = req.body || {};
  const to = String(b.to || '').replace(/\D/g, '');
  const amount = r2(+b.amount);
  const note = String(b.note || '').trim().slice(0, 80);
  const key = String(b.key || '');
  if (!validNumber(to)) throw fail(400, 'That account number is not valid.');
  if (!(amount >= MIN_SEND) || amount > 1000000 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) throw fail(400, 'Minimum is ' + MIN_SEND + ' CODO.');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw fail(400, 'Bad request.');
  const acc = await ref('codoAccounts', to).get();
  if (!acc.exists) throw fail(404, 'Account not found.');
  const toUid = acc.data().uid;
  if (toUid === req.uid) throw fail(400, 'You cannot send CODO to yourself.');
  const done = await ref('transfers', req.uid + '_' + key).get();
  if (!done.exists) await checkPin(req.uid, b.pin, false);
  const total = r2(amount + SEND_FEE);
  const [fromName, toName] = await Promise.all([nameOf(req.uid), nameOf(toUid)]);
  const out = await db.runTransaction(async t => {
    const tr = ref('transfers', req.uid + '_' + key);
    const prev = await t.get(tr);
    if (prev.exists) return prev.data().result;
    const [su, ru] = await Promise.all([t.get(ref('users', req.uid)), t.get(ref('users', toUid))]);
    const sb = num((su.data() || {}).codoBalance);
    if (sb < total) throw fail(400, 'insufficient_balance');
    const rb = num((ru.data() || {}).codoBalance);
    const id = crypto.randomBytes(4).toString('hex').toUpperCase();
    t.set(ref('users', req.uid), { codoBalance: r2(sb - total) }, { merge: true });
    t.set(ref('users', toUid), { codoBalance: r2(rb + amount) }, { merge: true });
    addTx(t, req.uid, { type: 'transfer_out', codo: -total, fee: SEND_FEE, note: note || 'Sent to ' + toName, counterparty: toName, ref: id, balanceAfter: r2(sb - total) });
    addTx(t, toUid, { type: 'transfer_in', codo: amount, note: note || 'Received from ' + fromName, counterparty: fromName, ref: id, balanceAfter: r2(rb + amount) });
    addLedger(t, { type: 'send_fee', amount: SEND_FEE, ref: id, note: 'Transfer fee' });
    const result = { id, balance: r2(sb - total) };
    t.set(tr, { result, at: now() });
    return result;
  });
  res.json(out);
}));

/* ============================================================
   TOP UP  (prices come from the table the owner edits)
   ============================================================ */
const START = { USD: 1, EUR: .93, GBP: .79, NGN: 1500, GHS: 15, KES: 130, ZAR: 18 };
const nice = x => x >= 100 ? Math.round(x) : Math.round(x * 100) / 100;
const defaultPrices = () => {
  const o = {};
  CUR7.forEach(c => { const p = {}; PACKS.forEach(k => { p[k] = nice(k / 100 * START[c]); }); o[c] = { rate: Math.round(START[c] / 100 * 1e4) / 1e4, packs: p }; });
  return o;
};
async function priceTable() {
  const base = defaultPrices();
  let d = {};
  try { const s = await ref('config', 'prices').get(); if (s.exists) d = s.data(); } catch (e) { /* use defaults */ }
  CUR7.forEach(c => {
    const x = d[c] || {};
    if (+x.rate > 0) base[c].rate = +x.rate;
    PACKS.forEach(k => { const v = +(x.packs && x.packs[k]); if (v > 0) base[c].packs[k] = v; });
  });
  return base;
}
const priceFor = (t, cur, codo) => {
  const c = t[CUR7.includes(cur) ? cur : 'USD'];
  return c.packs[codo] > 0 ? c.packs[codo] : Math.ceil(codo * c.rate * 100) / 100;
};

app.post('/api/topup/init', api, limit('topinit', 20, 600000), h(async (req, res) => {
  const codo = Math.floor(+(req.body || {}).codo);
  let currency = String((req.body || {}).currency || 'USD').toUpperCase();
  if (!CUR7.includes(currency)) currency = 'USD';
  if (!(codo >= MIN_TOPUP) || codo > MAX_TOPUP) throw fail(400, 'Minimum top-up is ' + MIN_TOPUP + ' CODO.');
  const amount = priceFor(await priceTable(), currency, codo);
  const tx_ref = 'DF-' + req.uid.slice(0, 6) + '-' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  await ref('topups', tx_ref).set({ uid: req.uid, codo, amount, currency, status: 'pending', createdAt: now() });
  res.json({ tx_ref, amount, currency });
}));

async function creditTopup(tx_ref, transactionId, onlyUid) {
  const tr = ref('topups', tx_ref);
  const s = await tr.get();
  if (!s.exists) throw fail(404, 'We could not find that payment.');
  const tp = s.data();
  if (onlyUid && tp.uid !== onlyUid) throw fail(403, 'That payment belongs to someone else.');
  if (tp.status === 'done') return { ok: true, already: true };
  const v = await flw('GET', '/transactions/' + encodeURIComponent(transactionId) + '/verify');
  const d = v.data || {};
  if (!v.ok || d.status !== 'successful' || d.tx_ref !== tx_ref) throw fail(402, 'The payment has not been confirmed yet.');
  if (String(d.currency).toUpperCase() !== tp.currency || +d.amount + 0.001 < +tp.amount) throw fail(402, 'The amount paid does not match.');
  const out = await db.runTransaction(async t => {
    const cur = await t.get(tr);
    if (cur.data().status === 'done') return { ok: true, already: true };
    const ur = ref('users', tp.uid), u = await t.get(ur);
    const bal = num((u.data() || {}).codoBalance);
    t.update(tr, { status: 'done', transactionId: String(transactionId), doneAt: now() });
    t.set(ur, { codoBalance: r2(bal + tp.codo) }, { merge: true });
    addTx(t, tp.uid, { type: 'topup', codo: tp.codo, note: 'Top-up ' + tp.currency + ' ' + tp.amount, ref: tx_ref, amount: tp.amount, currency: tp.currency, balanceAfter: r2(bal + tp.codo) });
    return { ok: true, balance: r2(bal + tp.codo) };
  });
  return out;
}
app.post('/api/topup/verify', api, limit('topver', 30, 600000), h(async (req, res) => {
  const { tx_ref, transaction_id } = req.body || {};
  if (!tx_ref || !transaction_id) throw fail(400, 'Bad request.');
  res.json(await creditTopup(String(tx_ref), String(transaction_id), req.uid));
}));
/* Flutterwave tells us about the payment too, in case the phone closed before verify ran */
app.post('/api/flutterwave/webhook', h(async (req, res) => {
  if (!FLW_HASH || req.headers['verif-hash'] !== FLW_HASH) return res.status(401).end();
  const d = (req.body || {}).data || {};
  res.status(200).end();
  if (d.tx_ref && d.id && (req.body.event === 'charge.completed' || d.status === 'successful')) {
    try { await creditTopup(String(d.tx_ref), String(d.id), null); } catch (e) { console.warn('webhook', e.message); }
  }
}));

/* ============================================================
   CHAPTER UNLOCK  (70% author, 30% platform, never charged twice)
   ============================================================ */
app.post('/api/chapter-unlock', api, limit('unlock', 60, 60000), h(async (req, res) => {
  const { bookId, chapterId } = req.body || {};
  if (!bookId || chapterId == null) throw fail(400, 'chapter_not_found');
  const br = ref('books', bookId);
  const bs = await br.get();
  if (!bs.exists) throw fail(404, 'chapter_not_found');
  const book = bs.data();
  let cs = await br.collection('chapters').doc(String(chapterId)).get();
  if (!cs.exists) {
    const q = await br.collection('chapters').where('n', '==', Number(chapterId)).limit(1).get();
    if (q.empty) throw fail(404, 'chapter_not_found');
    cs = q.docs[0];
  }
  const ch = cs.data();
  const n = ch.n;
  const okStatus = (ch.status || 'published') === 'published' && (!ch.scheduledAt || +ch.scheduledAt <= Date.now());
  if (book.status !== 'published' || !okStatus) throw fail(404, 'chapter_not_found');
  const price = Math.floor(+ch.price || 0);
  if (!(price > 0) || book.priceType === 'free' || book.authorId === req.uid) throw fail(400, 'chapter_is_free');
  const entId = req.uid + '_' + bookId + '_' + n;
  const out = await db.runTransaction(async t => {
    const er = ref('entitlements', entId);
    const [es, bu] = await Promise.all([t.get(er), t.get(ref('users', req.uid))]);
    const bal = num((bu.data() || {}).codoBalance);
    if (es.exists) return { balance: bal, already: true };
    if (bal < price) throw fail(400, 'insufficient_balance');
    const authorShare = Math.floor(price * AUTHOR_PCT / 100), platform = price - authorShare;
    t.set(ref('users', req.uid), { codoBalance: r2(bal - price) }, { merge: true });
    if (book.authorId) t.set(ref('users', book.authorId), { earningsCodo: inc(authorShare) }, { merge: true });
    const label = (book.title || 'Book') + ' · ' + (ch.title || 'Chapter ' + n);
    addTx(t, req.uid, { type: 'chapter_unlock', codo: -price, note: label, bookId, chapterId: n, authorId: book.authorId || '', authorShare, platformShare: platform, ref: entId, balanceAfter: r2(bal - price) });
    if (book.authorId && authorShare > 0) addTx(t, book.authorId, { type: 'earning', codo: authorShare, note: label, bookId, chapterId: n, ref: entId });
    addLedger(t, { type: 'chapter_commission', amount: platform, ref: entId, note: label });
    t.set(er, { uid: req.uid, bookId, chapterId: n, price, authorId: book.authorId || '', ts: now() });
    return { balance: r2(bal - price) };
  });
  res.json(out);
}));

/* ============================================================
   READER PAYOUTS
   ============================================================ */
app.post('/api/payout/request', api, limit('prq', 10, 600000), h(async (req, res) => {
  const amount = r2(+(req.body || {}).amountCodo);
  if (!(amount >= MIN_PAYOUT)) throw fail(400, 'below_minimum');
  const pr = await ref('payoutProfiles', req.uid).get();
  const acc = pr.exists ? pr.data().current : null;
  if (!acc) throw fail(400, 'Add a payout method first.');
  const penName = await nameOf(req.uid);
  const out = await db.runTransaction(async t => {
    const ur = ref('users', req.uid), u = await t.get(ur);
    const earn = num((u.data() || {}).earningsCodo);
    if (earn < amount) throw fail(400, 'insufficient_earnings');
    const pr2 = col('payouts').doc();
    t.set(ur, { earningsCodo: r2(earn - amount) }, { merge: true });
    t.set(pr2, {
      uid: req.uid, penName, amountCodo: amount, status: 'pending', requestedAt: now(),
      method: acc.method, country: acc.country, bank: acc.bank || '', provider: acc.provider || '', accountMasked: acc.mask || '',
      holder: acc.holder || '', verified: !!acc.verified
    });
    addTx(t, req.uid, { type: 'payout', codo: -amount, note: 'Payout request', ref: pr2.id, payoutStatus: 'pending' });
    return { id: pr2.id };
  });
  res.json(out);
}));

app.get('/api/admin/payouts', adm, h(async (req, res) => {
  const status = String(req.query.status || 'pending');
  if (!['pending', 'approved', 'paid', 'rejected'].includes(status)) throw fail(400, 'Bad status.');
  const q = await col('payouts').where('status', '==', status).limit(300).get();
  const items = q.docs.map(d => plain(d.data(), d.id)).sort((a, b) => num(a.requestedAt) - num(b.requestedAt));
  res.json({ items });
}));
app.post('/api/admin/payouts/:action', adm, h(async (req, res) => {
  const action = req.params.action, { id, reason, reference } = req.body || {};
  if (!['approve', 'reject', 'paid'].includes(action) || !id) throw fail(400, 'Bad request.');
  const r = ref('payouts', id);
  const out = await db.runTransaction(async t => {
    const s = await t.get(r);
    if (!s.exists) throw fail(404, 'Not found.');
    const p = s.data();
    if (action === 'approve') {
      if (p.status !== 'pending') throw fail(400, 'This request is not waiting for approval.');
      t.update(r, { status: 'approved', approvedAt: now() });
    } else if (action === 'paid') {
      if (p.status !== 'approved') throw fail(400, 'Approve it before marking it paid.');
      t.update(r, { status: 'paid', providerTransferRef: String(reference || '').slice(0, 80), paidAt: now() });
    } else {
      if (p.status !== 'pending' && p.status !== 'approved') throw fail(400, 'This request can no longer be rejected.');
      const ur = ref('users', p.uid), u = await t.get(ur);
      const earn = num((u.data() || {}).earningsCodo);
      t.update(r, { status: 'rejected', rejectionReason: String(reason || '').slice(0, 200), rejectedAt: now() });
      t.set(ur, { earningsCodo: r2(earn + p.amountCodo) }, { merge: true });
      addTx(t, p.uid, { type: 'refund', codo: p.amountCodo, note: 'Payout rejected: ' + String(reason || '').slice(0, 100), ref: id });
    }
    return { ok: true, uid: p.uid, amount: p.amountCodo };
  });
  audit(req.uid, 'Payout ' + action, id, out.amount + ' CODO');
  notify(null, out.uid, 'wal', action === 'paid' ? 'Your payout of ' + out.amount + ' CODO has been paid.' : action === 'approve' ? 'Your payout of ' + out.amount + ' CODO was approved.' : 'Your payout was rejected. The amount is back in your earnings.', 'payouts');
  res.json({ ok: true });
}));

app.get('/api/admin/ledger', adm, h(async (req, res) => {
  const days = Math.max(0, Math.min(3650, Math.floor(+req.query.range || 0)));
  let q = col('platformLedger');
  if (days) q = q.where('ts', '>=', Timestamp.fromMillis(Date.now() - days * 864e5));
  const s = await q.limit(1000).get();
  res.json({ items: s.docs.map(d => plain(d.data(), d.id)) });
}));

/* ============================================================
   BETA PAYMENT  (full fee held at hire, half on accept, half after approval)
   ============================================================ */
const left = j => { const e = j.escrow || {}; return r2(num(e.total) - num(e.released) - num(e.refunded)); };
function payReader(t, jobRef, job, gross, label) {
  gross = Math.min(r2(gross), left(job));
  if (!(gross > 0)) return job;
  const cut = r2(gross * BETA_CUT / 100), net = r2(gross - cut);
  const e = job.escrow || {};
  t.set(ref('users', job.readerUid), { earningsCodo: inc(net) }, { merge: true });
  addTx(t, job.readerUid, { type: 'beta_release', codo: net, note: label + ': ' + job.bookTitle, jobId: jobRef.id, commission: cut, ref: jobRef.id });
  addLedger(t, { type: 'beta_commission', amount: cut, ref: jobRef.id, note: label + ': ' + job.bookTitle });
  const escrow = { ...e, released: r2(num(e.released) + gross), commission: r2(num(e.commission) + cut) };
  t.update(jobRef, { escrow });
  return { ...job, escrow };
}
function refundAuthor(t, jobRef, job, authorBal, label) {
  const amt = left(job);
  if (!(amt > 0)) return job;
  const e = job.escrow || {};
  t.set(ref('users', job.authorUid), { codoBalance: r2(authorBal + amt) }, { merge: true });
  addTx(t, job.authorUid, { type: 'refund', codo: amt, note: label + ': ' + job.bookTitle, jobId: jobRef.id, ref: jobRef.id, balanceAfter: r2(authorBal + amt) });
  const escrow = { ...e, refunded: r2(num(e.refunded) + amt) };
  t.update(jobRef, { escrow });
  return { ...job, escrow };
}
async function jobTx(jobId, fn) {
  const jr = ref('betaJobs', jobId);
  return db.runTransaction(async t => {
    const s = await t.get(jr);
    if (!s.exists) throw fail(404, 'This job was not found.');
    return fn(t, jr, s.data());
  });
}

app.post('/api/beta/hire', api, limit('hire', 20, 600000), h(async (req, res) => {
  const b = req.body || {};
  const readerUid = String(b.readerUid || ''), bookId = String(b.bookId || '');
  if (!readerUid || !bookId) throw fail(400, 'Bad request.');
  if (readerUid === req.uid) throw fail(400, 'You cannot hire yourself.');
  const deadline = Math.floor(+b.deadline);
  if (!(deadline > Date.now() + 36e5) || deadline > Date.now() + 120 * 864e5) throw fail(400, 'Pick a deadline between tomorrow and 120 days away.');
  const [bs, rs] = await Promise.all([ref('books', bookId).get(), ref('betaReaders', readerUid).get()]);
  if (!bs.exists || bs.data().authorId !== req.uid) throw fail(403, 'You can only hire for your own book.');
  const reader = rs.exists ? rs.data() : null;
  if (!reader || reader.verified !== true) throw fail(400, 'This reader is not verified.');
  if (reader.available === false) throw fail(400, 'This reader is busy right now.');
  const cs = await ref('books', bookId).collection('chapters').get();
  let chapters = cs.docs.map(d => d.data()).filter(c => c.n != null).sort((a, c) => a.n - c.n);
  if (!chapters.length) throw fail(400, 'This book has no chapters yet.');
  const scope = b.scope === 'pick' ? 'pick' : 'all';
  if (scope === 'pick') {
    const want = new Set((Array.isArray(b.chapters) ? b.chapters : []).map(Number));
    chapters = chapters.filter(c => want.has(c.n));
    if (!chapters.length) throw fail(400, 'Choose at least one chapter.');
  }
  if (chapters.length > 200) throw fail(400, 'That is too many chapters for one job.');
  const rate = Math.max(0, Math.floor(num(reader.rate))), fee = rate * chapters.length;
  const authorName = await nameOf(req.uid), readerName = String(reader.name || (await nameOf(readerUid)));
  const bookTitle = String(bs.data().title || 'Untitled');
  const out = await db.runTransaction(async t => {
    const ur = ref('users', req.uid), u = await t.get(ur);
    const bal = num((u.data() || {}).codoBalance);
    if (bal < fee) throw fail(400, 'insufficient_balance');
    const jr = col('betaJobs').doc();
    t.set(jr, {
      authorUid: req.uid, authorName, readerUid, readerName, bookId, bookTitle, scope,
      chapters: chapters.map(c => ({ n: c.n, title: c.title || 'Chapter ' + c.n, words: num(c.words) })),
      rate, fee, message: String(b.message || '').trim().slice(0, 400), deadline, status: 'offered', bookNote: '',
      escrow: { total: fee, released: 0, refunded: 0, commission: 0 }, createdAt: now()
    });
    if (fee > 0) {
      t.set(ur, { codoBalance: r2(bal - fee) }, { merge: true });
      addTx(t, req.uid, { type: 'beta_hold', codo: -fee, note: 'Beta fee held: ' + bookTitle, jobId: jr.id, ref: jr.id, balanceAfter: r2(bal - fee) });
    }
    return { jobId: jr.id, bookTitle, fee, balance: r2(bal - fee) };
  });
  res.json(out);
}));

/* beta readers may read the chapters they were hired for, and only while the job is open */
const accessId = (uid, bookId, n) => uid + '_' + bookId + '_' + n;
function grantAccess(t, jobRef, job) {
  (job.chapters || []).forEach(c => t.set(ref('betaAccess', accessId(job.readerUid, job.bookId, c.n)), { uid: job.readerUid, bookId: job.bookId, n: c.n, jobId: jobRef.id, at: now() }));
}
function revokeAccess(t, job) {
  (job.chapters || []).forEach(c => t.delete(ref('betaAccess', accessId(job.readerUid, job.bookId, c.n))));
}

app.post('/api/beta/accept', api, h(async (req, res) => {
  const id = (req.body || {}).jobId;
  await jobTx(id, async (t, jr, job) => {
    if (job.readerUid !== req.uid) throw fail(403, 'Not your offer.');
    if (job.status !== 'offered') throw fail(400, 'This offer is no longer open.');
    if (num(job.deadline) < Date.now()) throw fail(400, 'The deadline has already passed.');
    payReader(t, jr, job, Math.floor(num((job.escrow || {}).total) / 2), 'Beta payment, first half');
    grantAccess(t, jr, job);
    t.update(jr, { status: 'active', acceptedAt: now() });
  });
  res.json({ ok: true });
}));
app.post('/api/beta/decline', api, h(async (req, res) => {
  const { jobId, reason } = req.body || {};
  await jobTx(jobId, async (t, jr, job) => {
    if (job.readerUid !== req.uid) throw fail(403, 'Not your offer.');
    if (job.status !== 'offered') throw fail(400, 'This offer is no longer open.');
    const u = await t.get(ref('users', job.authorUid));
    refundAuthor(t, jr, job, num((u.data() || {}).codoBalance), 'Beta fee refunded');
    t.update(jr, { status: 'declined', declineReason: String(reason || '').slice(0, 200) });
  });
  res.json({ ok: true });
}));
async function endJob(req, res, reason) {
  const id = (req.body || {}).jobId;
  await jobTx(id, async (t, jr, job) => {
    if (job.authorUid !== req.uid) throw fail(403, 'Not your job.');
    if (job.status !== 'offered' && job.status !== 'active') throw fail(400, 'This job cannot be cancelled now.');
    if (reason === 'missed_deadline' && !(job.status === 'active' && num(job.deadline) < Date.now())) throw fail(400, 'The deadline has not passed yet.');
    const u = await t.get(ref('users', job.authorUid));
    refundAuthor(t, jr, job, num((u.data() || {}).codoBalance), 'Beta fee refunded');
    revokeAccess(t, job);
    t.update(jr, { status: 'cancelled', endReason: reason });
  });
  res.json({ ok: true });
}
app.post('/api/beta/cancel', api, h((req, res) => endJob(req, res, 'author_cancelled')));
app.post('/api/beta/expire', api, h((req, res) => endJob(req, res, 'missed_deadline')));
app.post('/api/beta/approve', api, h(async (req, res) => {
  const id = (req.body || {}).jobId;
  await jobTx(id, async (t, jr, job) => {
    if (job.authorUid !== req.uid) throw fail(403, 'Not your job.');
    if (job.status !== 'submitted') throw fail(400, 'There is nothing to approve yet.');
    payReader(t, jr, job, left(job), 'Beta payment, final');
    revokeAccess(t, job);
    t.update(jr, { status: 'completed', completedAt: now() });
  });
  res.json({ ok: true });
}));

/* ============================================================
   ADMIN: SUMMARY, USERS, TRANSACTIONS, REFUNDS
   ============================================================ */
app.get('/api/admin/summary', adm, h(async (req, res) => {
  const out = { users: null, walletTotal: null, pendingCount: null, pendingCodo: null, refunds: null };
  try { out.users = (await col('users').count().get()).data().count; } catch (e) { /* stays empty */ }
  try { out.walletTotal = r2((await col('users').aggregate({ s: AggregateField.sum('codoBalance') }).get()).data().s || 0); } catch (e) { /* stays empty */ }
  try {
    const q = await col('payouts').where('status', 'in', ['pending', 'approved']).limit(500).get();
    out.pendingCount = q.size; out.pendingCodo = r2(q.docs.reduce((a, d) => a + num(d.data().amountCodo), 0));
  } catch (e) { /* stays empty */ }
  try { out.refunds = (await col('codoTransactions').where('type', '==', 'refund').count().get()).data().count; } catch (e) { /* stays empty */ }
  res.json(out);
}));

app.get('/api/admin/users', adm, h(async (req, res) => {
  const lim = Math.max(1, Math.min(200, Math.floor(+req.query.limit || 100)));
  const q = String(req.query.q || '').trim().toLowerCase();
  const [us, au, br] = await Promise.all([col('users').limit(1000).get(), col('authors').limit(1000).get(), col('betaReaders').limit(1000).get()]);
  const authors = new Set(au.docs.map(d => d.data().uid)), betas = new Set(br.docs.filter(d => d.data().verified === true).map(d => d.id));
  const items = us.docs.map(d => {
    const u = d.data();
    return { uid: d.id, name: u.penName || u.name || u.displayName || '', email: u.email || '', codoBalance: num(u.codoBalance), earningsCodo: num(u.earningsCodo), joinedAt: toMs(u.createdAt) || 0, isAuthor: authors.has(d.id), isBetaReader: betas.has(d.id), communityCreator: u.communityCreator === true };
  }).filter(u => !q || [u.name, u.email, u.uid].some(v => String(v).toLowerCase().includes(q)))
    .sort((a, b) => num(b.joinedAt) - num(a.joinedAt)).slice(0, lim);
  res.json({ items });
}));

app.get('/api/admin/transactions', adm, h(async (req, res) => {
  const lim = Math.max(1, Math.min(300, Math.floor(+req.query.limit || 100)));
  const type = String(req.query.type || ''), uid = String(req.query.uid || '');
  let docs;
  if (type || uid) {
    let q = col('codoTransactions');
    if (uid) q = q.where('uid', '==', uid); else q = q.where('type', '==', type);
    docs = (await q.limit(400).get()).docs;
    if (uid && type) docs = docs.filter(d => d.data().type === type);
  } else {
    docs = (await col('codoTransactions').orderBy('createdAt', 'desc').limit(lim).get()).docs;
  }
  const items = docs.map(d => plain(d.data(), d.id)).sort((a, b) => num(b.createdAt) - num(a.createdAt)).slice(0, lim);
  const ids = [...new Set(items.map(i => i.uid).filter(Boolean))].slice(0, 40);
  const names = {};
  await Promise.all(ids.map(async u => { names[u] = await nameOf(u); }));
  items.forEach(i => { i.userName = names[i.uid] || ''; });
  res.json({ items });
}));

app.post('/api/admin/refund', adm, limit('refund', 30, 600000), h(async (req, res) => {
  const { txId, reason } = req.body || {};
  if (!txId || String(reason || '').trim().length < 5) throw fail(400, 'Give a short reason.');
  const out = await db.runTransaction(async t => {
    const tr = ref('codoTransactions', txId), s = await t.get(tr);
    if (!s.exists) throw fail(404, 'Transaction not found.');
    const tx = s.data();
    if (tx.type !== 'chapter_unlock' || !(num(tx.codo) < 0)) throw fail(400, 'Only chapter unlocks can be refunded.');
    if (tx.refunded) throw fail(400, 'This was already refunded.');
    const amt = Math.abs(num(tx.codo));
    const ur = ref('users', tx.uid), u = await t.get(ur);
    const bal = num((u.data() || {}).codoBalance);
    t.update(tr, { refunded: true, refundedAt: now() });
    t.set(ur, { codoBalance: r2(bal + amt) }, { merge: true });
    addTx(t, tx.uid, { type: 'refund', codo: amt, note: 'Refund: ' + (tx.note || 'chapter unlock'), refundOf: txId, ref: txId, balanceAfter: r2(bal + amt) });
    if (tx.authorId && num(tx.authorShare) > 0) {
      t.set(ref('users', tx.authorId), { earningsCodo: inc(-num(tx.authorShare)) }, { merge: true });
      addTx(t, tx.authorId, { type: 'refund', codo: -num(tx.authorShare), note: 'Refund taken back: ' + (tx.note || ''), refundOf: txId, ref: txId });
    }
    addLedger(t, { type: 'other', amount: -num(tx.platformShare), ref: txId, note: 'Refund: ' + (tx.note || '') });
    if (tx.bookId != null && tx.chapterId != null) t.delete(ref('entitlements', tx.uid + '_' + tx.bookId + '_' + tx.chapterId));
    return { ok: true, balance: r2(bal + amt), uid: tx.uid };
  });
  audit(req.uid, 'Refund', txId, String(reason).slice(0, 90));
  notify(null, out.uid, 'wal', 'Your chapter purchase was refunded.', 'wallet');
  res.json({ ok: true, balance: out.balance });
}));

/* ============================================================
   ADMIN: PLATFORM COMMISSION WITHDRAWAL
   ============================================================ */
const totalsRef = () => ref('platformSettings', 'totals');
app.get('/api/admin/platform/balance', adm, h(async (req, res) => {
  const [ts, ws] = await Promise.all([totalsRef().get(), col('platformWithdrawals').limit(200).get()]);
  const t = ts.exists ? ts.data() : {};
  const earned = r2(num(t.earned)), withdrawn = r2(num(t.withdrawn));
  const withdrawals = ws.docs.map(d => plain(d.data(), d.id)).sort((a, b) => num(b.requestedAt) - num(a.requestedAt));
  res.json({ earned, withdrawn, available: r2(earned - withdrawn), withdrawals });
}));
app.get('/api/admin/platform/account', adm, h(async (req, res) => {
  const s = await ref('platformSettings', 'account').get();
  const a = s.exists ? s.data() : null;
  res.json({ account: a ? { method: a.method, bank: a.bank || '', provider: a.provider || '', holder: a.holder || '', mask: a.mask || '' } : null });
}));
app.post('/api/admin/platform/account', adm, limit('pacc', 10, 600000), h(async (req, res) => {
  const { account: a, pin } = req.body || {};
  await checkPin(req.uid, pin, true);
  if (!a || !['bank', 'iban', 'mobile'].includes(a.method)) throw fail(400, 'Choose a method.');
  const clean = s => String(s || '').trim().slice(0, 80);
  const o = { method: a.method, holder: clean(a.holder), updatedAt: now() };
  if (o.holder.length < 2) throw fail(400, 'Enter the account holder name.');
  if (a.method === 'bank') { o.country = clean(a.country); o.bank = clean(a.bank); o.number = clean(a.number).replace(/\s/g, ''); o.mask = last4(o.number); if (!o.bank || o.number.length < 6) throw fail(400, 'Check the bank details.'); }
  else if (a.method === 'iban') { o.bank = clean(a.bank); o.iban = clean(a.iban).replace(/\s/g, '').toUpperCase(); o.swift = clean(a.swift).toUpperCase(); o.mask = last4(o.iban); if (!o.bank || o.iban.length < 15 || !o.swift) throw fail(400, 'Check the IBAN details.'); }
  else { o.provider = clean(a.provider); o.phone = clean(a.phone).replace(/[\s-]/g, ''); o.mask = last4(o.phone); if (!o.provider || o.phone.length < 8) throw fail(400, 'Check the mobile money details.'); }
  await ref('platformSettings', 'account').set(o);
  audit(req.uid, 'Platform account', o.method + ' ••••' + o.mask, 'saved');
  res.json({ ok: true });
}));
app.post('/api/admin/platform/withdraw', adm, limit('pwd', 10, 600000), h(async (req, res) => {
  const amount = r2(+(req.body || {}).amountCodo);
  if (!(amount > 0)) throw fail(400, 'Enter an amount.');
  await checkPin(req.uid, (req.body || {}).pin, true);
  const as = await ref('platformSettings', 'account').get();
  if (!as.exists) throw fail(400, 'Set the platform account first.');
  const a = as.data();
  const out = await db.runTransaction(async t => {
    const tr = totalsRef(), s = await t.get(tr), d = s.exists ? s.data() : {};
    const avail = r2(num(d.earned) - num(d.withdrawn));
    if (amount > avail) throw fail(400, 'That is more than the available commission.');
    const wr = col('platformWithdrawals').doc();
    t.set(wr, { amountCodo: amount, status: 'requested', requestedAt: now(), bank: a.bank || a.provider || '', mask: a.mask || '', holder: a.holder || '', by: req.uid });
    t.set(tr, { withdrawn: inc(amount) }, { merge: true });
    return { ok: true, id: wr.id };
  });
  audit(req.uid, 'Platform withdrawal', amount + ' CODO', 'requested');
  res.json(out);
}));
app.post('/api/admin/platform/paid', adm, h(async (req, res) => {
  const { id, reference } = req.body || {};
  if (!id || String(reference || '').trim().length < 3) throw fail(400, 'Enter the transfer reference.');
  await db.runTransaction(async t => {
    const r = ref('platformWithdrawals', id), s = await t.get(r);
    if (!s.exists || s.data().status !== 'requested') throw fail(400, 'This withdrawal cannot be marked paid.');
    t.update(r, { status: 'paid', reference: String(reference).trim().slice(0, 80), paidAt: now() });
  });
  audit(req.uid, 'Platform withdrawal paid', id, String(reference).slice(0, 60));
  res.json({ ok: true });
}));
app.post('/api/admin/platform/cancel', adm, h(async (req, res) => {
  const id = (req.body || {}).id;
  await db.runTransaction(async t => {
    const r = ref('platformWithdrawals', id), s = await t.get(r);
    if (!s.exists || s.data().status !== 'requested') throw fail(400, 'This withdrawal cannot be cancelled.');
    t.update(r, { status: 'cancelled', cancelledAt: now() });
    t.set(totalsRef(), { withdrawn: inc(-num(s.data().amountCodo)) }, { merge: true });
  });
  audit(req.uid, 'Platform withdrawal cancelled', id, '');
  res.json({ ok: true });
}));

/* ---------- the end ---------- */
app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
  console.error('UNHANDLED', err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

if (require.main === module) {
  app.listen(PORT, () => console.log('Doflow backend listening on ' + PORT));
}
module.exports = { app, checkDigit, validNumber, priceFor, defaultPrices };