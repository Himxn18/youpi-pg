import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(rootDir, '.env');
if (!process.env.NO_DOTENV && fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(envFile); } catch {}
}

// Keep derived gateway crypto keys deterministic across stateless restarts when master seed is configured.
const masterSeed = (
  process.env.ENCRYPTION_MASTER_KEY ||
  process.env.SESSION_SECRET ||
  process.env.YOUPI_WEBHOOK_SECRET ||
  ''
).trim();
if (masterSeed) {
  for (const keyName of [
    'ENCRYPTION_MASTER_KEY',
    'JWT_SECRET',
    'ADMIN_API_TOKEN',
    'OBSERVER_API_TOKEN',
    'COIN_STORE_WEBHOOK_SECRET',
    'INTERNAL_SERVICE_TOKEN',
    'DEVICE_CREDENTIAL_KEY',
    'BLIND_INDEX_KEY',
  ]) {
    if (!String(process.env[keyName] || '').trim()) {
      process.env[keyName] = crypto.createHmac('sha256', masterSeed).update(`youpi:${keyName}`).digest('hex');
    }
  }
}

process.env.USE_SQLITE_FALLBACK = process.env.USE_SQLITE_FALLBACK || 'true';

const hasYoupiTurso = Boolean((process.env.YOUPI_TURSO_DATABASE_URL || process.env.TURSO_YOUPI_URL || '').trim());
const defaultDbPath = hasYoupiTurso ? path.join(os.tmpdir(), 'youpi_pg_turso.sqlite') : './data/youpi_pg.sqlite';
const dbPath = path.resolve(rootDir, process.env.SQLITE_DB_PATH || defaultDbPath);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
process.env.SQLITE_DB_PATH = dbPath;

const publicOrigin = (
  process.env.CHECKOUT_PUBLIC_URL ||
  process.env.PUBLIC_APP_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  (process.env.RENDER_EXTERNAL_HOSTNAME ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` : '') ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '') ||
  process.env.BASE_CHECKOUT_URL ||
  ''
).replace(/\/+$/, '');
if (publicOrigin) {
  process.env.CHECKOUT_PUBLIC_URL = publicOrigin;
  process.env.BASE_CHECKOUT_URL = publicOrigin;
  process.env.BASE_PAYMENT_API_URL = publicOrigin;
}

const addOrigin = (envKey, candidate) => {
  const clean = String(candidate || '').trim();
  if (!clean) return;
  try {
    const origin = new URL(clean).origin;
    const existing = String(process.env[envKey] || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    if (!existing.includes(origin)) existing.push(origin);
    process.env[envKey] = existing.join(',');
  } catch {}
};

addOrigin('YOUPI_ALLOWED_ORIGINS', publicOrigin);
if (process.env.SITE_URL) {
  addOrigin('YOUPI_ALLOWED_ORIGINS', process.env.SITE_URL);
  addOrigin('YOUPI_ALLOWED_RETURN_ORIGINS', process.env.SITE_URL);
}

const { encryptAtRest } = await import('@youpi/common');
const { ensureDatabaseInitialized, getDatabase, MerchantRepository, ReceivingAccountRepository, runMigrations } = await import('@youpi/db');
const { hashApiKey } = await import('../packages/db/src/repositories/merchant.repository.js');
const { createPaymentApp } = await import('../apps/payment-api/src/index.js');
const { CheckoutServer } = await import('../apps/checkout-portal/src/server.js');
const { AdminServer } = await import('../apps/merchant-admin/src/server.js');

const db = getDatabase(dbPath);
ensureDatabaseInitialized(db);
const { defaultMerchant } = runMigrations(db);

const merchantId = (process.env.YOUPI_MERCHANT_ID || defaultMerchant.id || '00000000-0000-0000-0000-000000000001').trim();
const merchantRepo = new MerchantRepository(db);
const merchant = merchantRepo.findById(merchantId) || defaultMerchant;

const updates = {};
if (process.env.DEFAULT_MERCHANT_NAME) updates.businessName = process.env.DEFAULT_MERCHANT_NAME.trim();
if (process.env.YOUPI_MERCHANT_WEBHOOK_URL) updates.webhookUrl = process.env.YOUPI_MERCHANT_WEBHOOK_URL.trim();
if (Object.keys(updates).length > 0) merchantRepo.update(merchant.id, updates);

if (process.env.YOUPI_MERCHANT_API_KEY) {
  db.execute('UPDATE merchants SET api_key_hash=?, updated_at=? WHERE id=?', [
    hashApiKey(process.env.YOUPI_MERCHANT_API_KEY.trim()),
    new Date().toISOString(),
    merchant.id,
  ]);
}
if (process.env.YOUPI_WEBHOOK_SECRET) {
  db.execute('UPDATE merchants SET webhook_secret=?, updated_at=? WHERE id=?', [
    encryptAtRest(process.env.YOUPI_WEBHOOK_SECRET.trim()),
    new Date().toISOString(),
    merchant.id,
  ]);
}

const vpa = (process.env.DEFAULT_PAYEE_VPA || '').trim();
const payeeName = (process.env.DEFAULT_PAYEE_NAME || process.env.DEFAULT_MERCHANT_NAME || '').trim();
if (vpa) {
  const accRepo = new ReceivingAccountRepository(db);
  const active = accRepo.findByMerchantId(merchant.id);
  if (active.length > 0) {
    db.execute('UPDATE payment_receiving_accounts SET upi_id=?, payee_name=?, is_active=1 WHERE id=?', [
      vpa,
      payeeName || active[0].payeeName,
      active[0].id,
    ]);
  } else {
    accRepo.create({
      id: '00000000-0000-0000-0000-000000000002',
      merchantId: merchant.id,
      upiId: vpa,
      payeeName: payeeName || merchant.businessName,
      isActive: true,
    });
  }
}

const app = createPaymentApp(db);
await new Promise((resolve) => app.rawServer.listen(0, '127.0.0.1', resolve));
const apiPort = app.rawServer.address().port;
const loopbackApi = `http://127.0.0.1:${apiPort}`;

// Optionally mount unified ESPLENDIDEZ '27 API & Registration Server inside the same cloud container
let ezServer = null;
let ezDb = null;
const ezEntry = path.join(rootDir, 'apps', 'ez-server', 'index.js');
const shouldMountEz =
  fs.existsSync(ezEntry) &&
  process.env.DISABLE_EZ_SERVER !== 'true' &&
  Boolean(String(process.env.SITE_URL || '').trim() && String(process.env.ADMIN_PASSWORD || '').trim());

if (shouldMountEz) {
  process.env.NO_LISTEN = '1';
  process.env.YOUPI_API_URL = loopbackApi;
  process.env.YOUPI_MERCHANT_ID = (process.env.YOUPI_MERCHANT_ID || merchant.id).trim();
  process.env.ADMIN_USER = (process.env.ADMIN_USER || 'organiser').trim();
  if ((process.env.EZ_TURSO_DATABASE_URL || process.env.TURSO_DATABASE_URL) && !process.env.DB_FILE) {
    process.env.DB_FILE = path.join(os.tmpdir(), 'ez_turso.db');
  }
  const ezMod = await import(pathToFileURL(ezEntry).href);
  ezServer = ezMod.server;
  ezDb = ezMod.db;
  await new Promise((resolve) => ezServer.listen(0, '127.0.0.1', resolve));
  const ezPort = ezServer.address().port;
  if (!process.env.YOUPI_MERCHANT_WEBHOOK_URL) {
    process.env.YOUPI_ALLOW_PRIVATE_WEBHOOKS = process.env.YOUPI_ALLOW_PRIVATE_WEBHOOKS || 'true';
    merchantRepo.update(merchant.id, { webhookUrl: `http://127.0.0.1:${ezPort}/api/webhook` });
  }
}

const checkoutPortal = new CheckoutServer({ apiBaseUrl: loopbackApi });
const checkoutHttp = checkoutPortal.createServer();
const adminPortal = new AdminServer({ db, apiBaseUrl: loopbackApi });
const adminHttp = adminPortal.createServer();

const isEzRoute = (pathname) =>
  pathname === '/api/health' ||
  pathname === '/api/events' ||
  pathname === '/api/register' ||
  pathname === '/api/webhook' ||
  pathname === '/api/reg' ||
  pathname.startsWith('/api/reg/') ||
  (pathname.startsWith('/api/admin/') && pathname !== '/api/admin/tickets');

const port = process.env.PORT !== undefined ? Number(process.env.PORT) : 6100;
const gateway = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];
  if (ezServer && isEzRoute(pathname)) {
    return ezServer.emit('request', req, res);
  }
  if (pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/auth/')) {
    return app.rawServer.emit('request', req, res);
  }
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    req.url = req.url.replace(/^\/admin(?=\/|\?|$)/, '') || '/';
    return adminHttp.emit('request', req, res);
  }
  return checkoutHttp.emit('request', req, res);
});

await new Promise((resolve) => gateway.listen(port, '0.0.0.0', resolve));
const actualPort = gateway.address().port;
console.log(
  `[YouPI-PG Cloud] Listening on 0.0.0.0:${actualPort} (public=${publicOrigin || 'http://localhost:' + actualPort}, ezMounted=${Boolean(ezServer)}, youpiTurso=${hasYoupiTurso})`
);

const closeAll = () => {
  try { ezDb?.sync?.(); } catch {}
  try { db?.sync?.(); } catch {}
  app.destroy();
  gateway.closeAllConnections?.();
  app.rawServer.closeAllConnections?.();
  ezServer?.closeAllConnections?.();
  gateway.close(() => {
    ezServer?.close?.();
    app.rawServer.close(() => process.exit(0));
  });
};
process.on('SIGINT', closeAll);
process.on('SIGTERM', closeAll);

export { gateway, app, ezServer, ezDb, db, closeAll };
