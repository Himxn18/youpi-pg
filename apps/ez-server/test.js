import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

let n = 0;
const gatewaySessions = new Map();

const gw = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'POST' && req.url === '/api/v1/payments') {
    assert.equal(req.headers['x-merchant-id'], 'm-test');
    assert.equal(req.headers['x-merchant-key'], 'k-test');
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const b = JSON.parse(raw);
      const paymentId = 'p' + ++n;
      gatewaySessions.set(paymentId, {
        paymentId,
        orderId: b.orderId,
        amount: b.amount,
        amountPaise: String(Math.round(Number(b.amount) * 100)),
        currency: b.currency || 'INR',
        status: 'INITIATED',
        settlementState: 'NOT_APPLICABLE',
      });
      res.end(JSON.stringify({ paymentId, checkoutUrl: `http://gw/checkout/${paymentId}`, status: 'INITIATED' }));
    });
    return;
  }
  const getMatch = req.url.match(/^\/api\/v1\/payments\/([^/]+)$/);
  if (req.method === 'GET' && getMatch) {
    assert.equal(req.headers['x-merchant-key'], 'k-test');
    const sess = gatewaySessions.get(getMatch[1]);
    if (!sess) {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: 'Not found' }));
    }
    return res.end(JSON.stringify(sess));
  }
  const cancelMatch = req.url.match(/^\/api\/v1\/checkout\/([^/]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    const sess = gatewaySessions.get(cancelMatch[1]);
    if (sess) sess.status = 'CANCELLED';
    return res.end(JSON.stringify({ success: true, status: 'CANCELLED' }));
  }
  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Unknown route' }));
}).listen(0);

Object.assign(process.env, {
  NO_LISTEN: '1',
  DB_FILE: ':memory:',
  SITE_URL: 'http://localhost:5173',
  SESSION_SECRET: 'test-session-secret-123456',
  ADMIN_USER: 'a',
  ADMIN_PASSWORD: 'test-password-1',
  YOUPI_WEBHOOK_SECRET: 'w',
  YOUPI_MERCHANT_ID: 'm-test',
  YOUPI_MERCHANT_API_KEY: 'k-test',
  YOUPI_API_URL: `http://localhost:${gw.address().port}`,
  ADMIN_ALERT_EMAIL: 'org@test.local',
});

const { server } = await import('./index.js');
server.listen(0);

const call = async (path, body, token, headers = {}) => {
  const r = await fetch(`http://localhost:${server.address().port}/api/${path}`, {
    method: body ? 'POST' : 'GET',
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, ...headers },
  });
  return {
    s: r.status,
    d: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text(),
  };
};

const admin = (await call('admin/login', { user: 'a', password: 'test-password-1' })).d.token;
const form = {
  eventId: 1,
  name: 'A',
  email: 'a@b.co',
  mobile: '9876543210',
  college: 'C',
  course: 'D',
  state: 'E',
  city: 'F',
  team: 'T',
  members: ['B'],
};

// 1. Closed event & invalid registration info
assert.equal((await call('register', form)).s, 400);
await call('admin/event', { id: 1, fee: 100, per_member: 1, min_size: 2, max_size: 5, enabled: 1 }, admin);
assert.equal((await call('register', { ...form, mobile: '12345' })).s, 400);
assert.equal((await call('register', { ...form, email: 'bad' })).s, 400);
assert.equal((await call('register', { ...form, team: '' })).s, 400);

// 2. Valid registration & duplicate check
const { id, token } = (await call('register', form)).d;
assert.equal((await call('register', form)).s, 409);
assert.equal((await call('reg/' + id, null, 'bad')).s, 404);

// 3. Create payment & cancel via API
const pay1 = await call(`reg/${id}/pay`, {}, token);
assert.equal(pay1.s, 200);
assert.equal((await call(`reg/${id}/cancel`, {}, token)).d.payment_status, 'CANCELLED');

// 4. Retry payment creates new attempt
const pay2 = await call(`reg/${id}/pay`, {}, token);
assert.equal(pay2.s, 200);
assert.equal(n, 2);

const hook = (event, extra, delivery, secret = 'w', ts = Date.now()) => {
  const raw = JSON.stringify({
    event,
    deliveryId: delivery,
    timestamp: ts,
    orderId: `${id}-${n}`,
    paymentId: `p${n}`,
    amountPaise: 20000,
    currency: 'INR',
    utr: '123456789012',
    ...extra,
  });
  return call('webhook', raw, '', {
    'x-gateway-signature': 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'),
    'x-gateway-signature-v2': 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex'),
    'x-gateway-timestamp': String(ts),
    'x-gateway-delivery-id': delivery,
  });
};
const reg = async () => (await call('reg/' + id, null, token)).d;

// 5. Invalid webhook signature, stale timestamp, mismatched amount
assert.equal((await hook('RECONCILED', { settlementState: 'RECONCILED' }, 'd2', 'wrong')).s, 401);
assert.equal((await hook('RECONCILED', { settlementState: 'RECONCILED' }, 'd2b', 'w', Date.now() - 5 * 3600 * 1000)).s, 401);
await hook('RECONCILED', { settlementState: 'RECONCILED', amountPaise: 100 }, 'd3');
assert.equal((await reg()).status, 'PENDING');

// 6. Pending / REVIEW states must not confirm registration
await hook('OBSERVED_SUCCESS', {}, 'd4');
assert.equal((await reg()).payment_status, 'REVIEW');
assert.equal((await reg()).status, 'PENDING');
assert.equal((await call(`reg/${id}/receipt`, null, token)).s, 409);

// 7. Duplicate delivery & verified RECONCILED webhook
await hook('RECONCILED', { settlementState: 'RECONCILED' }, 'd5');
await hook('RECONCILED', { settlementState: 'RECONCILED' }, 'd5');
assert.equal((await reg()).status, 'PAID');
assert.ok((await call(`reg/${id}/receipt`, null, token)).d.startsWith('%PDF'));

// 8. Second registration verified via GET /api/v1/payments/:id sync (delayed webhook / refresh)
const r2 = (await call('register', { ...form, email: 'c@d.co', mobile: '9876543211' })).d;
await call(`reg/${r2.id}/pay`, {}, r2.token);
gatewaySessions.get('p3').status = 'RECONCILED';
gatewaySessions.get('p3').settlementState = 'RECONCILED';
gatewaySessions.get('p3').utr = '999888777666';
const verified = (await call(`reg/${r2.id}/verify`, {}, r2.token)).d;
assert.equal(verified.status, 'PAID');
assert.equal(verified.utr, '999888777666');

// 9. Admin refund
assert.equal((await call('admin/refund', { orderId: `${r2.id}-1`, reason: 'Duplicate entry' }, admin)).s, 200);
assert.equal((await call(`reg/${r2.id}`, null, r2.token)).d.status, 'REFUNDED');

// 10. Tiered solo/group & single/double pricing
await call('admin/event', { id: 18, fee: 400, group_fee: 600, per_member: 0, min_size: 1, max_size: 12, enabled: 1 }, admin);
const soloRes = await call('register', { ...form, eventId: 18, email: 'solo@d.co', mobile: '9876543212', team: '', members: [] });
assert.equal(soloRes.s, 201);
assert.equal((await call(`reg/${soloRes.d.id}`, null, soloRes.d.token)).d.amount, 400);
const grpRes = await call('register', { ...form, eventId: 18, email: 'grp@d.co', mobile: '9876543213', team: 'Crew', members: ['B', 'C'] });
assert.equal(grpRes.s, 201);
assert.equal((await call(`reg/${grpRes.d.id}`, null, grpRes.d.token)).d.amount, 600);

// 11. Admin data includes timestamps & receipt metadata + sync-all works
const adminData = (await call('admin/data', null, admin)).d;
const paidRow = adminData.rows.find((row) => row.id === id);
assert.ok(paidRow.receipt >= 1);
assert.ok(paidRow.receipt_created);
assert.ok(paidRow.payment_created);
assert.equal((await call('admin/sync-all', {}, admin)).s, 200);

// 12. Interactive Hall Ticket QR endpoint & Admin resend-email work
const qrRes = await call(`reg/${id}/qr`, null, token);
assert.equal(qrRes.s, 200);
assert.ok(qrRes.d.qrDataUrl.startsWith('data:image/png;base64,'));
assert.equal((await call(`reg/${grpRes.d.id}/qr`, null, grpRes.d.token)).s, 409);
const resendRes = await call('admin/resend-email', { regId: id, kind: 'hall_ticket' }, admin);
assert.equal(resendRes.s, 200);
assert.equal(resendRes.d.ok, true);

// 13. ₹1 Test Payment event sets is_test=1 and only test rows can be deleted via delete-test
await call('admin/event', { id: 29, fee: 1, group_fee: 0, per_member: 0, min_size: 1, max_size: 1, enabled: 1 }, admin);
const testReg = (await call('register', { ...form, eventId: 29, email: 't1@d.co', mobile: '9876543214', team: '', members: [] })).d;
const testRow = (await call(`reg/${testReg.id}`, null, testReg.token)).d;
assert.equal(testRow.is_test, 1);
assert.equal(testRow.amount, 1);
assert.equal((await call('admin/delete-test', { regId: id }, admin)).s, 403);
assert.equal((await call('admin/delete-test', { regId: testReg.id }, admin)).s, 200);

// 14. Repeated/concurrent payment status updates send only ONE alert mail and ONE Hall Ticket mail per payment
const dupReg = (await call('register', { ...form, eventId: 18, email: 'once@d.co', mobile: '9876543215', team: '', members: [] })).d;
const dupPay = (await call(`reg/${dupReg.id}/pay`, {}, dupReg.token)).d;
const dupGwId = 'p' + n;
const dupHook = (event, extra, delivery) => {
  const ts = Date.now();
  const raw = JSON.stringify({
    event,
    deliveryId: delivery,
    timestamp: ts,
    orderId: dupPay.orderId,
    paymentId: dupGwId,
    amountPaise: 40000,
    currency: 'INR',
    ...extra,
  });
  return call('webhook', raw, '', {
    'x-gateway-signature': 'sha256=' + crypto.createHmac('sha256', 'w').update(raw).digest('hex'),
    'x-gateway-signature-v2': 'sha256=' + crypto.createHmac('sha256', 'w').update(`${ts}.${raw}`).digest('hex'),
    'x-gateway-timestamp': String(ts),
    'x-gateway-delivery-id': delivery,
  });
};
gatewaySessions.get(dupGwId).status = 'MANUAL_REVIEW';
gatewaySessions.get(dupGwId).utr = '';
await Promise.all([
  dupHook('MANUAL_REVIEW', { utr: '293501354403' }, 'dup-1'),
  dupHook('MANUAL_REVIEW', { utr: '293501354403' }, 'dup-2'),
  call(`reg/${dupReg.id}/verify`, {}, dupReg.token),
  call('admin/sync-all', {}, admin),
]);
gatewaySessions.get(dupGwId).utr = '293501354403';
await call(`reg/${dupReg.id}/verify`, {}, dupReg.token);
gatewaySessions.get(dupGwId).status = 'RECONCILED';
gatewaySessions.get(dupGwId).settlementState = 'RECONCILED';
await Promise.all([
  dupHook('RECONCILED', { settlementState: 'RECONCILED', utr: '293501354403' }, 'dup-3'),
  dupHook('RECONCILED', { settlementState: 'RECONCILED', utr: '293501354403' }, 'dup-4'),
  call(`reg/${dupReg.id}/verify`, {}, dupReg.token),
]);
let dupLogs = [];
for (let i = 0; i < 30; i++) {
  dupLogs = (await call('admin/data', null, admin)).d.logs.filter((l) => l.reg_id === dupReg.id);
  if (
    dupLogs.some((l) => l.action === 'ORGANISER_ALERT_PREVIEW') &&
    dupLogs.some((l) => l.action === 'TICKET_EMAIL_PREVIEW')
  ) {
    break;
  }
  await new Promise((r) => setTimeout(r, 50));
}
await new Promise((r) => setTimeout(r, 50));
dupLogs = (await call('admin/data', null, admin)).d.logs.filter((l) => l.reg_id === dupReg.id);
assert.equal(dupLogs.filter((l) => l.action === 'ORGANISER_ALERT_QUEUED').length, 1);
assert.equal(dupLogs.filter((l) => l.action === 'ORGANISER_ALERT_PREVIEW').length, 1);
assert.equal(dupLogs.filter((l) => l.action === 'TICKET_EMAIL_QUEUED').length, 1);
assert.equal(dupLogs.filter((l) => l.action === 'TICKET_EMAIL_PREVIEW').length, 1);

// 15. Admin delete & cleanup remove unnecessary registrations cleanly
assert.equal((await call('admin/delete', { regId: dupReg.id }, admin)).s, 200);
assert.equal((await call(`reg/${dupReg.id}`, null, dupReg.token)).s, 404);
await call('register', { ...form, eventId: 29, email: 'cl@d.co', mobile: '9876543216', team: '', members: [] });
const cleanupRes = await call('admin/cleanup', {}, admin);
assert.equal(cleanupRes.s, 200);
assert.ok(cleanupRes.d.deleted >= 1);

// 16. Free event (BGMI id=10, fee=0, enabled=1) confirms instantly, emails participant + alerts organiser
await call('admin/event', { id: 10, fee: 0, group_fee: 0, per_member: 0, min_size: 1, max_size: 4, enabled: 1 }, admin);
const freeReg = (await call('register', { ...form, eventId: 10, email: 'free@d.co', mobile: '9876543217', team: 'Alpha', members: ['B'] })).d;
const freePay = await call(`reg/${freeReg.id}/pay`, {}, freeReg.token);
assert.equal(freePay.s, 200);
assert.equal(freePay.d.free, true);
assert.equal(freePay.d.registration.status, 'PAID');
assert.ok((await call(`reg/${freeReg.id}/receipt`, null, freeReg.token)).d.startsWith('%PDF'));
let freeLogs = [];
for (let i = 0; i < 30; i++) {
  freeLogs = (await call('admin/data', null, admin)).d.logs.filter((l) => l.reg_id === freeReg.id);
  if (
    freeLogs.some((l) => l.action === 'TICKET_EMAIL_PREVIEW') &&
    freeLogs.some((l) => l.action === 'ORGANISER_ALERT_PREVIEW')
  ) {
    break;
  }
  await new Promise((r) => setTimeout(r, 50));
}
assert.equal(freeLogs.filter((l) => l.action === 'TICKET_EMAIL_PREVIEW').length, 1);
assert.equal(freeLogs.filter((l) => l.action === 'ORGANISER_ALERT_PREVIEW').length, 1);

console.log('All payment tests passed');
server.close();
gw.close();
process.exit(0);
