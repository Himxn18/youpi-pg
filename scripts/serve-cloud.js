import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptAtRest } from '@youpi/common';
import { ensureDatabaseInitialized, getDatabase, MerchantRepository, ReceivingAccountRepository, runMigrations } from '@youpi/db';
import { hashApiKey } from '../packages/db/src/repositories/merchant.repository.js';
import { createPaymentApp } from '../apps/payment-api/src/index.js';
import { CheckoutServer } from '../apps/checkout-portal/src/server.js';
import { AdminServer } from '../apps/merchant-admin/src/server.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(rootDir, '.env');
if (!process.env.NO_DOTENV && fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(envFile); } catch {}
}

process.env.USE_SQLITE_FALLBACK = process.env.USE_SQLITE_FALLBACK || 'true';
const dbPath = path.resolve(rootDir, process.env.SQLITE_DB_PATH || './data/youpi_pg.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
process.env.SQLITE_DB_PATH = dbPath;

const publicOrigin = (
  process.env.CHECKOUT_PUBLIC_URL ||
  process.env.PUBLIC_APP_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '') ||
  process.env.BASE_CHECKOUT_URL ||
  ''
).replace(/\/+$/, '');
if (publicOrigin) {
  process.env.CHECKOUT_PUBLIC_URL = publicOrigin;
  process.env.BASE_CHECKOUT_URL = publicOrigin;
  process.env.BASE_PAYMENT_API_URL = publicOrigin;
}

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

const checkoutPortal = new CheckoutServer({ apiBaseUrl: loopbackApi });
const checkoutHttp = checkoutPortal.createServer();
const adminPortal = new AdminServer({ db, apiBaseUrl: loopbackApi });
const adminHttp = adminPortal.createServer();

const port = process.env.PORT !== undefined ? Number(process.env.PORT) : 6100;
const gateway = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];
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
console.log(`[YouPI-PG Cloud] Listening on 0.0.0.0:${actualPort} (public=${publicOrigin || 'http://localhost:' + actualPort}, db=${dbPath})`);

const closeAll = () => {
  app.destroy();
  gateway.close(() => {
    app.rawServer.close(() => process.exit(0));
  });
};
process.on('SIGINT', closeAll);
process.on('SIGTERM', closeAll);

export { gateway, app, closeAll };
