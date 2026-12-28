import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import {
  buildHallTicketPdfBuffer,
  dispatchOrganiserAlert,
  dispatchParticipantEmail,
  generateQrDataUrl,
  readEmailPreview,
  ticketQrPayload,
} from './mailer.js';

const env = process.env;
const REQUIRED_ENV = [
  'SITE_URL',
  'SESSION_SECRET',
  'ADMIN_USER',
  'ADMIN_PASSWORD',
  'YOUPI_API_URL',
  'YOUPI_MERCHANT_ID',
  'YOUPI_MERCHANT_API_KEY',
  'YOUPI_WEBHOOK_SECRET',
];
for (const k of REQUIRED_ENV) {
  if (!String(env[k] || '').trim()) {
    throw new Error(`Set ${k} in server/.env`);
  }
}
if (env.ADMIN_PASSWORD.length < 12) throw new Error('ADMIN_PASSWORD needs 12+ characters');
for (const urlKey of ['SITE_URL', 'YOUPI_API_URL']) {
  try {
    const u = new URL(env[urlKey]);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
  } catch {
    throw new Error(`${urlKey} in server/.env must be a valid http(s) URL`);
  }
}

const YOUPI_API_URL = env.YOUPI_API_URL.replace(/\/+$/, '');
const YOUPI_PAYMENT_METHOD = (env.YOUPI_PAYMENT_METHOD || 'MANUAL_UPI').trim();
const WEBHOOK_TOLERANCE_MS = 2 * 60 * 60 * 1000;

const file = env.DB_FILE || fileURLToPath(new URL('./data/ez.db', import.meta.url));
const db = openDatabase({
  file,
  syncUrl: env.EZ_TURSO_DATABASE_URL || env.TURSO_DATABASE_URL || '',
  authToken: env.EZ_TURSO_AUTH_TOKEN || env.TURSO_AUTH_TOKEN || '',
  forceLibsql: env.USE_LIBSQL === '1',
});
db.exec(`
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, name TEXT, fee INTEGER DEFAULT 0, group_fee INTEGER DEFAULT 0, per_member INTEGER DEFAULT 0, min_size INTEGER DEFAULT 1, max_size INTEGER DEFAULT 1, enabled INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS participants(id INTEGER PRIMARY KEY, name TEXT, email TEXT, mobile TEXT, college TEXT, course TEXT, state TEXT, city TEXT);
CREATE TABLE IF NOT EXISTS registrations(id TEXT PRIMARY KEY, token TEXT, participant_id INTEGER REFERENCES participants, event_id INTEGER REFERENCES events, team TEXT, size INTEGER, members TEXT, amount INTEGER, status TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS payments(order_id TEXT PRIMARY KEY, reg_id TEXT REFERENCES registrations, gateway_id TEXT, url TEXT, amount INTEGER, status TEXT, utr TEXT, method TEXT, paid_at TEXT, created TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS paid_utr ON payments(utr) WHERE status='PAID';
CREATE TABLE IF NOT EXISTS receipts(no INTEGER PRIMARY KEY AUTOINCREMENT, reg_id TEXT UNIQUE REFERENCES registrations, order_id TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS admins(user TEXT PRIMARY KEY, salt TEXT, hash TEXT);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY, delivery_id TEXT UNIQUE, reg_id TEXT, action TEXT, detail TEXT, at TEXT);`);

const eventCols = new Set(db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
if (!eventCols.has('group_fee')) db.exec('ALTER TABLE events ADD COLUMN group_fee INTEGER DEFAULT 0');

const regCols = new Set(db.prepare('PRAGMA table_info(registrations)').all().map((c) => c.name));
if (!regCols.has('is_test')) db.exec('ALTER TABLE registrations ADD COLUMN is_test INTEGER DEFAULT 0');

const paymentCols = new Set(db.prepare('PRAGMA table_info(payments)').all().map((c) => c.name));
for (const [col, def] of [
  ['verified_at', 'TEXT'],
  ['verification_source', 'TEXT'],
  ['gateway_status', 'TEXT'],
  ['failure_reason', 'TEXT'],
  ['updated_at', 'TEXT'],
]) {
  if (!paymentCols.has(col)) db.exec(`ALTER TABLE payments ADD COLUMN ${col} ${def}`);
}

const q = (s, ...a) => db.prepare(s).all(...a);
const one = (s, ...a) => db.prepare(s).get(...a);
const run = (s, ...a) => db.prepare(s).run(...a);
const now = () => new Date().toISOString();
const log = (reg, action, detail = '', delivery = null) =>
  run('INSERT INTO logs(delivery_id,reg_id,action,detail,at) VALUES(?,?,?,?,?)', delivery, reg, action, detail, now());
const claimOnce = (key, reg, action, detail = '') =>
  run('INSERT OR IGNORE INTO logs(delivery_id,reg_id,action,detail,at) VALUES(?,?,?,?,?)', key, reg, action, detail, now())
    .changes > 0;

const FEST_EVENTS = [
  [1, 'Futsal', 100, 0, 1, 5, 7, 1],
  [4, 'Tug of War', 700, 0, 0, 1, 10, 1],
  [5, 'Badminton', 400, 0, 0, 2, 2, 1],
  [6, 'Volleyball', 700, 0, 0, 1, 12, 1],
  [8, 'Arm Wrestling', 300, 0, 0, 1, 1, 1],
  [9, 'Power Lifting', 500, 0, 0, 1, 1, 1],
  [10, 'BGMI', 0, 0, 0, 1, 4, 1],
  [11, 'Mobile Legends', 0, 0, 0, 1, 5, 1],
  [12, 'FIFA', 250, 0, 0, 1, 1, 1],
  [13, 'Coding Competition', 300, 0, 0, 1, 4, 1],
  [15, 'Robotics', 0, 0, 0, 1, 5, 1],
  [16, 'Debate', 300, 0, 0, 1, 2, 1],
  [17, 'Quiz', 350, 0, 0, 1, 3, 1],
  [18, 'Dance Competition', 400, 600, 0, 1, 12, 1],
  [19, 'Singing Competition', 300, 0, 0, 1, 5, 1],
  [20, 'Fashion Show', 500, 0, 0, 1, 12, 1],
  [21, 'Cosplay', 400, 0, 0, 1, 4, 1],
  [23, 'Chess', 300, 0, 0, 1, 1, 1],
  [24, 'E - Football', 250, 0, 0, 1, 1, 1],
  [25, 'Build-o-mania', 300, 0, 0, 1, 4, 1],
  [26, 'Ideathon', 400, 0, 0, 1, 4, 1],
  [27, 'Circuit Building', 350, 0, 0, 1, 4, 1],
  [28, 'Golden Night', 150, 200, 0, 1, 2, 1],
  [29, 'Test Payment (₹1)', 1, 0, 0, 1, 1, 1],
  [30, 'RC24', 0, 0, 0, 1, 2, 1],
];
if (file === ':memory:' || one('SELECT COUNT(*) n FROM events')?.n < FEST_EVENTS.length) {
  db.exec('BEGIN');
  try {
    for (const [eid, name] of FEST_EVENTS) {
      run('INSERT OR IGNORE INTO events(id,name) VALUES(?,?)', eid, name);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

if (file !== ':memory:') {
  db.exec('CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY, applied_at TEXT)');
  if (!one('SELECT 1 FROM migrations WHERE id=?', 'fest_events_v2')) {
    db.exec('BEGIN');
    try {
      for (const oldId of [2, 3, 7, 14, 22]) {
        if (one('SELECT 1 FROM registrations WHERE event_id=?', oldId)) {
          run('UPDATE events SET enabled=0 WHERE id=?', oldId);
        } else {
          run('DELETE FROM events WHERE id=?', oldId);
        }
      }
      for (const [eid, name, fee, grp, pm, minS, maxS, en] of FEST_EVENTS) {
        run(
          'INSERT INTO events(id,name,fee,group_fee,per_member,min_size,max_size,enabled) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,fee=excluded.fee,group_fee=excluded.group_fee,per_member=excluded.per_member,min_size=excluded.min_size,max_size=excluded.max_size,enabled=excluded.enabled',
          eid,
          name,
          fee,
          grp,
          pm,
          minS,
          maxS,
          en,
        );
      }
      run('INSERT INTO migrations(id,applied_at) VALUES(?,?)', 'fest_events_v2', now());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

const eventAmount = (ev, size) =>
  ev.group_fee > 0 ? (size > 1 ? ev.group_fee : ev.fee) : ev.fee * (ev.per_member ? size : 1);

const hash = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex');
const salt = crypto.randomBytes(16).toString('hex');
run('INSERT OR REPLACE INTO admins VALUES(?,?,?)', env.ADMIN_USER, salt, hash(env.ADMIN_PASSWORD, salt));

const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest('hex');
const same = (a, b) => {
  a = Buffer.from(String(a));
  b = Buffer.from(String(b));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const fail = (code, msg) => {
  throw Object.assign(new Error(msg), { code });
};

const view = (id) =>
  one(
    `SELECT r.id,r.team,r.size,r.members,r.amount,r.status,r.created,r.event_id,COALESCE(r.is_test,0) is_test,e.name event,
     p.name,p.email,p.mobile,p.college,p.course,p.state,p.city,
     y.order_id,y.gateway_id,y.utr,y.method,y.paid_at,y.verified_at,y.verification_source,y.gateway_status,y.failure_reason,y.url,y.created payment_created,y.updated_at payment_updated_at,y.status payment_status,
     c.no receipt,c.created receipt_created
     FROM registrations r
     JOIN participants p ON p.id=r.participant_id
     JOIN events e ON e.id=r.event_id
     LEFT JOIN receipts c ON c.reg_id=r.id
     LEFT JOIN payments y ON y.order_id=COALESCE(c.order_id,(SELECT order_id FROM payments WHERE reg_id=r.id ORDER BY rowid DESC LIMIT 1))
     WHERE r.id=?`,
    id,
  );

function register(b) {
  const ev = one('SELECT * FROM events WHERE id=?', Number(b.eventId));
  if (!ev?.enabled || ev.fee < 0) fail(400, 'Registration for this event is not open yet.');
  const s = (k) => {
    const v = String(b[k] ?? '').trim();
    if (!v || v.length > 120) fail(400, `Check the ${k} field.`);
    return v;
  };
  const p = ['name', 'email', 'mobile', 'college', 'course', 'state', 'city'].map(s);
  p[1] = p[1].toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(p[1])) fail(400, 'Enter a valid email address.');
  if (!/^[6-9]\d{9}$/.test(p[2])) fail(400, 'Enter a 10-digit mobile number.');
  const members = (Array.isArray(b.members) ? b.members : [])
    .map((m) => String(m).trim().slice(0, 80))
    .filter(Boolean);
  const size = 1 + members.length;
  if (size < ev.min_size || size > ev.max_size) {
    fail(400, `This event needs ${ev.min_size} to ${ev.max_size} participants.`);
  }
  const team = size > 1 ? s('team') : '';
  if (
    one(
      'SELECT 1 FROM registrations r JOIN participants p ON p.id=r.participant_id WHERE r.event_id=? AND (p.mobile=? OR p.email=?)',
      ev.id,
      p[2],
      p[1],
    )
  ) {
    fail(409, 'This mobile or email is already registered for this event. Open your saved status link, or contact the organisers.');
  }
  const id = 'EZ27-' + crypto.randomBytes(5).toString('hex').toUpperCase();
  const token = crypto.randomBytes(24).toString('hex');
  const amount = eventAmount(ev, size);
  const isTest = ev.id === 29 || /\btest\b/i.test(ev.name) ? 1 : 0;
  db.exec('BEGIN');
  try {
    const pid = run(
      'INSERT INTO participants(name,email,mobile,college,course,state,city) VALUES(?,?,?,?,?,?,?)',
      ...p,
    ).lastInsertRowid;
    run(
      'INSERT INTO registrations(id,token,participant_id,event_id,team,size,members,amount,status,created,is_test) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id,
      token,
      pid,
      ev.id,
      team,
      size,
      members.join(', '),
      amount,
      'PENDING',
      now(),
      isTest,
    );
    log(id, isTest ? 'TEST_REGISTERED' : 'REGISTERED', JSON.stringify({ eventId: ev.id, amount, size, isTest }));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { id, token };
}

function confirm(y, utr, method, source = 'GATEWAY_RECONCILED') {
  if (one('SELECT 1 FROM receipts WHERE reg_id=?', y.reg_id)) {
    return log(y.reg_id, 'EXTRA_PAYMENT_CHECK_REFUND', `${y.order_id} ${utr}`);
  }
  if (one("SELECT 1 FROM payments WHERE utr=? AND status='PAID'", utr)) {
    fail(409, 'This UTR is already used on another payment.');
  }
  const ts = now();
  db.exec('BEGIN');
  try {
    run(
      "UPDATE payments SET status='PAID',utr=?,method=?,paid_at=?,verified_at=?,verification_source=?,updated_at=? WHERE order_id=?",
      utr,
      method,
      ts,
      ts,
      source,
      ts,
      y.order_id,
    );
    run("UPDATE registrations SET status='PAID' WHERE id=?", y.reg_id);
    run('INSERT INTO receipts(reg_id,order_id,created) VALUES(?,?,?)', y.reg_id, y.order_id, ts);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const regRow = one('SELECT token FROM registrations WHERE id=?', y.reg_id);
  if (claimOnce(`EMAIL_TICKET:${y.order_id}`, y.reg_id, 'TICKET_EMAIL_QUEUED', utr)) {
    dispatchParticipantEmail({ kind: 'hall_ticket', row: view(y.reg_id), token: regRow?.token, env, log }).catch(() => {});
  }
}

function applyGatewayState(y, g, source = 'GATEWAY') {
  const utr = String(g.utr || g.customerUtr || g.bankReferenceNumber || '').trim();
  const rawEvent = String(g.event || g.internalStatus || g.status || '').toUpperCase();
  const currency = String(g.currency || 'INR').toUpperCase();
  const amountPaise = Number(g.amountPaise);
  if (!Number.isFinite(amountPaise) || amountPaise !== y.amount * 100 || currency !== 'INR') {
    return `MISMATCH_${rawEvent || 'UNKNOWN'}`;
  }
  const ts = now();
  if (y.status !== 'PAID' && y.status !== 'REFUNDED') {
    if (rawEvent === 'RECONCILED' && g.settlementState === 'RECONCILED' && /^\d{12}$/.test(utr)) {
      confirm(y, utr, 'UPI (bank statement match)', source);
    } else if (['MANUAL_REVIEW', 'OBSERVED_SUCCESS', 'SUCCESS', 'RECONCILED'].includes(rawEvent)) {
      run(
        "UPDATE payments SET status='REVIEW',utr=COALESCE(NULLIF(?,''),utr),gateway_status=?,updated_at=? WHERE order_id=?",
        utr,
        rawEvent,
        ts,
        y.order_id,
      );
      if (claimOnce(`ALERT_REVIEW:${y.order_id}`, y.reg_id, 'ORGANISER_ALERT_QUEUED', utr)) {
        dispatchOrganiserAlert({ kind: 'payment_review', row: view(y.reg_id), env, log }).catch(() => {});
      }
    } else if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(rawEvent) && y.status === 'PENDING') {
      run(
        'UPDATE payments SET status=?,gateway_status=?,failure_reason=?,updated_at=? WHERE order_id=?',
        rawEvent,
        rawEvent,
        String(g.reason || g.failureReason || ''),
        ts,
        y.order_id,
      );
    } else if (rawEvent) {
      run('UPDATE payments SET gateway_status=?,updated_at=? WHERE order_id=?', rawEvent, ts, y.order_id);
    }
  }
  return rawEvent || 'SYNCED';
}

async function verifyWithGateway(y) {
  if (!y?.gateway_id) return null;
  const res = await fetch(`${YOUPI_API_URL}/api/v1/payments/${encodeURIComponent(y.gateway_id)}`, {
    method: 'GET',
    signal: AbortSignal.timeout(10000),
    headers: {
      'X-Merchant-Key': env.YOUPI_MERCHANT_API_KEY,
    },
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const g = await res.json().catch(() => null);
  if (!g || !g.paymentId) return null;
  if (String(g.paymentId) !== String(y.gateway_id) || (g.orderId && String(g.orderId) !== String(y.order_id))) {
    log(y.reg_id, 'GATEWAY_VERIFY_MISMATCH', JSON.stringify({ expected: y.order_id, got: g.orderId }));
    return null;
  }
  const action = applyGatewayState(y, g, 'GATEWAY_API_VERIFY');
  if (action && action !== y.gateway_status) {
    log(y.reg_id, `SYNC_${action}`, JSON.stringify({ orderId: y.order_id, status: g.status, settlementState: g.settlementState }));
  }
  return g;
}

const creating = new Set();
async function pay(id) {
  const r = view(id);
  if (!r) fail(404, 'Registration not found.');
  if (r.status === 'PAID') fail(409, 'Already paid.');
  if (r.status === 'REFUNDED') fail(409, 'This registration has been refunded.');
  if (r.payment_status === 'REVIEW') fail(409, 'Your payment is being checked. Do not pay again.');

  if (r.amount === 0) {
    const orderId = `${id}-FREE`;
    const ts = now();
    db.exec('BEGIN');
    try {
      run(
        "INSERT OR REPLACE INTO payments(order_id,reg_id,gateway_id,url,amount,status,gateway_status,utr,method,paid_at,verified_at,verification_source,created,updated_at) VALUES(?,?,?,?,?,'PAID','FREE_ENTRY',NULL,?,?,?,?,?,?)",
        orderId,
        id,
        null,
        null,
        0,
        'Free Entry (No Fee)',
        ts,
        ts,
        'FREE_EVENT',
        ts,
        ts,
      );
      run("UPDATE registrations SET status='PAID' WHERE id=?", id);
      run('INSERT OR IGNORE INTO receipts(reg_id,order_id,created) VALUES(?,?,?)', id, orderId, ts);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    const regRow = one('SELECT token FROM registrations WHERE id=?', id);
    const updatedRow = view(id);
    if (claimOnce(`EMAIL_TICKET:${orderId}`, id, 'TICKET_EMAIL_QUEUED', 'FREE')) {
      dispatchParticipantEmail({ kind: 'hall_ticket', row: updatedRow, token: regRow?.token, env, log }).catch(() => {});
    }
    if (claimOnce(`ALERT_FREE:${orderId}`, id, 'ORGANISER_ALERT_QUEUED', 'FREE')) {
      dispatchOrganiserAlert({ kind: 'new_registration', row: updatedRow, env, log }).catch(() => {});
    }
    log(id, 'FREE_REGISTRATION_CONFIRMED', orderId);
    return { free: true, orderId, registration: updatedRow };
  }

  if (r.order_id && r.payment_status === 'PENDING') {
    const existingPayment = one('SELECT * FROM payments WHERE order_id=?', r.order_id);
    if (existingPayment?.gateway_id) {
      await verifyWithGateway(existingPayment);
      const refreshed = view(id);
      if (refreshed.status === 'PAID') fail(409, 'Already paid.');
      if (refreshed.payment_status === 'REVIEW') fail(409, 'Your payment is being checked. Do not pay again.');
      if (refreshed.url && refreshed.payment_status === 'PENDING') {
        return { checkoutUrl: refreshed.url, orderId: refreshed.order_id };
      }
    } else if (r.url) {
      return { checkoutUrl: r.url, orderId: r.order_id };
    }
  }

  if (creating.has(id)) fail(409, 'Checkout is already opening.');
  creating.add(id);
  try {
    const orderId = `${id}-${one('SELECT COUNT(*) n FROM payments WHERE reg_id=?', id).n + 1}`;
    const res = await fetch(`${YOUPI_API_URL}/api/v1/payments`, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        'Content-Type': 'application/json',
        'X-Merchant-Id': env.YOUPI_MERCHANT_ID,
        'X-Merchant-Key': env.YOUPI_MERCHANT_API_KEY,
        'Idempotency-Key': orderId,
      },
      body: JSON.stringify({
        orderId,
        amount: r.amount.toFixed(2),
        currency: 'INR',
        method: YOUPI_PAYMENT_METHOD,
        description: `ESPLENDIDEZ '27 - ${r.event}`,
        customer: { name: r.name, email: r.email, phoneNumber: r.mobile },
        returnUrl: `${env.SITE_URL.replace(/\/+$/, '')}/?reg=${id}`,
        metadata: { registrationId: id, eventId: r.event_id, eventName: r.event },
      }),
    }).catch(() => fail(502, 'Payment gateway is unreachable. Try again shortly.'));

    const g = await res.json().catch(() => ({}));
    if (!res.ok || !g.paymentId || !g.checkoutUrl) {
      const msg = g.error || g.message || 'Payment gateway could not start checkout.';
      log(id, 'GATEWAY_CREATE_FAILED', JSON.stringify({ status: res.status, error: msg }));
      fail(502, msg);
    }

    const ts = now();
    run(
      'INSERT INTO payments(order_id,reg_id,gateway_id,url,amount,status,gateway_status,created,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      orderId,
      id,
      g.paymentId,
      g.checkoutUrl,
      r.amount,
      'PENDING',
      String(g.status || 'INITIATED'),
      ts,
      ts,
    );
    log(id, 'CHECKOUT_CREATED', JSON.stringify({ orderId, paymentId: g.paymentId, method: YOUPI_PAYMENT_METHOD }));
    return { checkoutUrl: g.checkoutUrl, orderId, paymentId: g.paymentId };
  } finally {
    creating.delete(id);
  }
}

async function cancelPayment(id) {
  const r = view(id);
  if (!r) fail(404, 'Registration not found.');
  if (r.status === 'PAID') fail(409, 'Cannot cancel a confirmed registration.');
  if (r.payment_status === 'REVIEW') fail(409, 'Payment is under verification and cannot be cancelled.');
  if (!r.order_id || r.payment_status !== 'PENDING') fail(409, 'No active payment session to cancel.');

  const y = one('SELECT * FROM payments WHERE order_id=?', r.order_id);
  if (y?.gateway_id) {
    await fetch(`${YOUPI_API_URL}/api/v1/checkout/${encodeURIComponent(y.gateway_id)}/cancel`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { 'X-Merchant-Key': env.YOUPI_MERCHANT_API_KEY },
    }).catch(() => null);
  }
  run("UPDATE payments SET status='CANCELLED',gateway_status='CANCELLED',updated_at=? WHERE order_id=? AND status='PENDING'", now(), r.order_id);
  log(id, 'PAYMENT_CANCELLED', r.order_id);
  return view(id);
}

function webhook(raw, h) {
  const sigHeader = String(h['x-gateway-signature'] || '');
  const sigV2Header = String(h['x-gateway-signature-v2'] || '');
  const tsHeader = h['x-gateway-timestamp'];

  if (tsHeader !== undefined) {
    const tsNum = Number(tsHeader);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > WEBHOOK_TOLERANCE_MS) {
      fail(401, 'Stale webhook timestamp');
    }
  }

  const validV1 = sigHeader && same(sigHeader, 'sha256=' + hmac(env.YOUPI_WEBHOOK_SECRET, raw));
  const validV2 =
    sigV2Header &&
    tsHeader !== undefined &&
    same(sigV2Header, 'sha256=' + hmac(env.YOUPI_WEBHOOK_SECRET, `${tsHeader}.${raw}`));

  if (!validV1 && !validV2) fail(401, 'Bad signature');

  let b;
  try {
    b = JSON.parse(raw);
  } catch {
    fail(400, 'Invalid JSON');
  }

  if (b.timestamp !== undefined && b.timestamp !== null) {
    const bodyTs = Number(b.timestamp);
    if (!Number.isFinite(bodyTs) || Math.abs(Date.now() - bodyTs) > WEBHOOK_TOLERANCE_MS) {
      fail(401, 'Stale payload timestamp');
    }
    if (tsHeader !== undefined && String(tsHeader).trim() !== String(b.timestamp).trim()) {
      fail(401, 'Timestamp mismatch');
    }
  }

  const headerDelivery = h['x-gateway-delivery-id'];
  if (headerDelivery && b.deliveryId && String(headerDelivery) !== String(b.deliveryId)) {
    fail(400, 'Delivery ID mismatch');
  }

  const delivery = String(headerDelivery || b.deliveryId || '');
  if (!delivery) fail(400, 'No delivery id');
  if (one('SELECT 1 FROM logs WHERE delivery_id=?', delivery)) return;

  const y = one('SELECT * FROM payments WHERE order_id=? AND gateway_id=?', String(b.orderId), String(b.paymentId));
  if (!y) fail(404, 'Unknown order');

  const action = applyGatewayState(y, b, 'GATEWAY_WEBHOOK');
  log(y.reg_id, action, raw, delivery);
}

async function receipt(res, r) {
  const buf = await buildHallTicketPdfBuffer(r, env);
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${r.id}-hall-ticket.pdf"`,
  });
  res.end(buf);
}

const session = (user) => {
  const body = `${user}.${Date.now() + 8 * 36e5}`;
  return `${body}.${hmac(env.SESSION_SECRET, body)}`;
};
const isAdmin = (t = '') => {
  const i = t.lastIndexOf('.');
  if (i <= 0) return false;
  const body = t.slice(0, i);
  return same(t.slice(i + 1), hmac(env.SESSION_SECRET, body)) && Number(body.split('.').pop()) > Date.now();
};
const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();

const primaryOrigin = new URL(env.SITE_URL).origin;
const allowedOrigins = new Set([
  primaryOrigin,
  ...String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => {
      try { return new URL(v).origin; } catch { return v.replace(/\/+$/, ''); }
    }),
]);

export const server = http.createServer(async (req, res) => {
  const send = (code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(data === undefined ? '' : JSON.stringify(data));
  };
  const reqOrigin = String(req.headers.origin || '').trim();
  res.setHeader('Access-Control-Allow-Origin', allowedOrigins.has(reqOrigin) ? reqOrigin : primaryOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return send(204);
  try {
    const url = new URL(req.url, 'http://x');
    const reqPath = url.pathname;
    const post = req.method === 'POST';
    let raw = '';
    for await (const c of req) {
      raw += c;
      if (raw.length > 20000) fail(413, 'Too large');
    }
    if (reqPath === '/api/webhook' && post) {
      webhook(raw, req.headers);
      return send(200, { received: true });
    }
    const clientIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
    const key = clientIp + reqPath;
    if (post) {
      hits.set(key, (hits.get(key) || 0) + 1);
      if (hits.get(key) > 30) fail(429, 'Too many attempts. Wait a minute.');
    }
    const b = post ? JSON.parse(raw || '{}') : {};
    const auth = (req.headers.authorization || '').replace('Bearer ', '');

    if (reqPath === '/api/health') return send(200, { ok: true });
    if (reqPath === '/api/events') return send(200, q('SELECT * FROM events'));
    if (reqPath === '/api/register' && post) return send(201, register(b));

    const m = reqPath.match(/^\/api\/reg\/([\w-]+)(\/pay|\/verify|\/cancel|\/receipt|\/qr)?$/);
    if (m) {
      const row = one('SELECT token FROM registrations WHERE id=?', m[1]);
      if (!row || !(same(auth, row.token) || isAdmin(auth))) fail(404, 'Registration not found.');
      if (m[2] === '/pay' && post) return send(200, await pay(m[1]));
      if (m[2] === '/cancel' && post) return send(200, await cancelPayment(m[1]));
      if (m[2] === '/verify' && post) {
        const cur = view(m[1]);
        if (cur?.order_id && cur.status !== 'PAID' && cur.status !== 'REFUNDED') {
          await verifyWithGateway(one('SELECT * FROM payments WHERE order_id=?', cur.order_id));
        }
        return send(200, view(m[1]));
      }
      if (url.searchParams.get('verify') === '1') {
        const cur = view(m[1]);
        if (cur?.order_id && cur.status !== 'PAID' && cur.status !== 'REFUNDED') {
          await verifyWithGateway(one('SELECT * FROM payments WHERE order_id=?', cur.order_id));
        }
      }
      const r = view(m[1]);
      if (m[2] === '/receipt') {
        if (r.status !== 'PAID') fail(409, 'No receipt until payment is verified.');
        return await receipt(res, r);
      }
      if (m[2] === '/qr') {
        if (r.status !== 'PAID') fail(409, 'Hall ticket QR unlocks once payment is verified.');
        return send(200, {
          qrDataUrl: await generateQrDataUrl(ticketQrPayload(r, env.SITE_URL)),
          festDates: env.FEST_DATES || '2027',
          festVenue: env.FEST_VENUE || 'Department of Engineering & Technology, USTM',
        });
      }
      return send(200, r);
    }

    if (reqPath === '/api/admin/login' && post) {
      const a = one('SELECT * FROM admins WHERE user=?', String(b.user));
      if (!a || !same(hash(String(b.password), a.salt), a.hash)) fail(401, 'Wrong username or password.');
      return send(200, { token: session(a.user) });
    }
    if (!reqPath.startsWith('/api/admin/')) fail(404, 'Not found');
    if (!isAdmin(auth)) fail(401, 'Please sign in.');

    const all = () => q('SELECT id FROM registrations ORDER BY created DESC').map((r) => view(r.id));
    if (reqPath === '/api/admin/data') {
      return send(200, {
        rows: all(),
        events: q('SELECT * FROM events'),
        logs: q('SELECT reg_id,action,detail,at FROM logs ORDER BY id DESC LIMIT 500'),
      });
    }
    if (reqPath === '/api/admin/csv') {
      const cols = [
        'id', 'is_test', 'event', 'name', 'email', 'mobile', 'college', 'course', 'state', 'city',
        'team', 'size', 'members', 'amount', 'status', 'payment_status', 'gateway_status',
        'method', 'order_id', 'gateway_id', 'utr', 'receipt', 'receipt_created',
        'verification_source', 'failure_reason', 'payment_created', 'paid_at', 'verified_at', 'created',
      ];
      const cell = (v) => `"${String(v ?? '').replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
      res.writeHead(200, { 'Content-Type': 'text/csv' });
      return res.end([cols.join(), ...all().map((r) => cols.map((c) => cell(r[c])).join())].join('\n'));
    }
    if (reqPath === '/api/admin/sync-all' && post) {
      const pending = q("SELECT * FROM payments WHERE gateway_id IS NOT NULL AND status IN ('PENDING','REVIEW')");
      let synced = 0;
      for (const y of pending) {
        if (await verifyWithGateway(y)) synced++;
      }
      log(null, 'ADMIN_SYNC_ALL', `${auth.split('.')[0]} checked=${pending.length} synced=${synced}`);
      return send(200, { checked: pending.length, synced });
    }
    if (reqPath === '/api/admin/resend-email' && post) {
      const regId = String(b.regId || '').trim();
      const r = view(regId);
      const regRow = one('SELECT token FROM registrations WHERE id=?', regId);
      if (!r || !regRow) fail(404, 'Registration not found.');
      const kind = b.kind === 'welcome' ? 'welcome' : r.status === 'PAID' ? 'hall_ticket' : 'welcome';
      const result = await dispatchParticipantEmail({ kind, row: r, token: regRow.token, env, log });
      return send(200, { kind, ...result });
    }
    const previewMatch = reqPath.match(/^\/api\/admin\/email-preview\/([\w-]+)$/);
    if (previewMatch) {
      const preview = readEmailPreview(previewMatch[1]);
      if (!preview) fail(404, 'No email preview saved yet.');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(preview.html);
    }
    const deleteReg = (regId) => {
      db.exec('BEGIN');
      try {
        run('DELETE FROM receipts WHERE reg_id=?', regId);
        run('DELETE FROM logs WHERE reg_id=?', regId);
        run('DELETE FROM payments WHERE reg_id=?', regId);
        run('DELETE FROM registrations WHERE id=?', regId);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    };
    if (reqPath === '/api/admin/delete-test' && post) {
      const regId = String(b.regId || '').trim();
      const row = one('SELECT id, COALESCE(is_test,0) is_test FROM registrations WHERE id=?', regId);
      if (!row) fail(404, 'Registration not found.');
      if (!row.is_test) fail(403, 'Only TEST registrations can be deleted.');
      deleteReg(regId);
      return send(200, { deleted: regId });
    }
    if (reqPath === '/api/admin/delete' && post) {
      const regId = String(b.regId || '').trim();
      const row = view(regId);
      if (!row) fail(404, 'Registration not found.');
      deleteReg(regId);
      log(null, 'ADMIN_DELETED', `${auth.split('.')[0]} ${regId} (${row.name} · ${row.event} · ${row.status})`);
      return send(200, { deleted: regId });
    }
    if (reqPath === '/api/admin/cleanup' && post) {
      const targets = all().filter((r) => {
        const s = r.status === 'PAID' ? 'PAID' : r.status === 'REFUNDED' ? 'REFUNDED' : r.payment_status || 'PENDING';
        return !!r.is_test || ['FAILED', 'CANCELLED', 'EXPIRED'].includes(s);
      });
      for (const t of targets) deleteReg(t.id);
      log(null, 'ADMIN_CLEANUP', `${auth.split('.')[0]} removed=${targets.length}`);
      return send(200, { deleted: targets.length });
    }
    if (reqPath === '/api/admin/event' && post) {
      const n = ['fee', 'group_fee', 'per_member', 'min_size', 'max_size', 'enabled', 'id'].map((k) =>
        k === 'group_fee' && b[k] === undefined ? 0 : Number(b[k]),
      );
      if (!n.every((v) => Number.isInteger(v) && v >= 0) || n[3] < 1 || n[4] < n[3] || n[4] > 30) {
        fail(400, 'Check fee and team sizes.');
      }
      run('UPDATE events SET fee=?,group_fee=?,per_member=?,min_size=?,max_size=?,enabled=? WHERE id=?', ...n);
      log(null, 'EVENT_CHANGED', JSON.stringify(b));
      return send(200, {});
    }
    if (reqPath === '/api/admin/sync' && post) {
      const y = one('SELECT * FROM payments WHERE order_id=?', String(b.orderId || ''));
      if (!y) fail(404, 'Payment not found.');
      await verifyWithGateway(y);
      log(y.reg_id, 'ADMIN_SYNC', `${auth.split('.')[0]} ${y.order_id}`);
      return send(200, view(y.reg_id));
    }
    if (reqPath === '/api/admin/review' && post) {
      const y = one('SELECT * FROM payments WHERE order_id=?', String(b.orderId));
      if (!y || y.status === 'PAID' || y.status === 'REFUNDED') fail(409, 'Nothing to review.');
      if (b.approve) {
        if (!/^\d{12}$/.test(String(b.utr || '')) || Number(b.amount) !== y.amount) {
          fail(400, 'Enter the 12-digit UTR and the exact amount from the bank statement.');
        }
        confirm(y, String(b.utr), 'UPI (verified by organiser)', `ADMIN:${auth.split('.')[0]}`);
      } else {
        const reason = String(b.reason || '').trim();
        run("UPDATE payments SET status='FAILED',failure_reason=?,updated_at=? WHERE order_id=?", reason, now(), y.order_id);
      }
      log(y.reg_id, b.approve ? 'ADMIN_APPROVED' : 'ADMIN_REJECTED', `${auth.split('.')[0]} ${b.utr || b.reason || ''}`);
      return send(200, {});
    }
    if (reqPath === '/api/admin/refund' && post) {
      const y = one('SELECT * FROM payments WHERE order_id=?', String(b.orderId || ''));
      if (!y || y.status !== 'PAID') fail(409, 'Only paid registrations can be marked refunded.');
      const reason = String(b.reason || '').trim();
      if (!reason) fail(400, 'Enter a refund reason.');
      const ts = now();
      db.exec('BEGIN');
      try {
        run("UPDATE payments SET status='REFUNDED',failure_reason=?,updated_at=? WHERE order_id=?", reason, ts, y.order_id);
        run("UPDATE registrations SET status='REFUNDED' WHERE id=?", y.reg_id);
        log(y.reg_id, 'ADMIN_REFUNDED', `${auth.split('.')[0]} ${reason}`);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return send(200, {});
    }
    fail(404, 'Not found');
  } catch (e) {
    const known = Number.isInteger(e.code) && e.code < 600;
    if (!known) console.error(e.message);
    send(known ? e.code : 500, { error: known ? e.message : 'Something went wrong. Try again.' });
  }
});

if (!env.NO_LISTEN) server.listen(env.PORT || 8787);
export { db };
