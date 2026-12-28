import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import PDF from 'pdfkit';
import QRCode from 'qrcode';

const bundledLogo = fileURLToPath(new URL('./ez-logo.png', import.meta.url));
const publicLogo = fileURLToPath(new URL('../public/ez-logo.png', import.meta.url));
const logoPath = fs.existsSync(bundledLogo) ? bundledLogo : publicLogo;
const outboxDir =
  process.env.DB_FILE && process.env.DB_FILE !== ':memory:'
    ? path.join(path.dirname(process.env.DB_FILE), 'outbox')
    : fileURLToPath(new URL('./data/outbox', import.meta.url));

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const fmtIst = (iso) =>
  iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST' : '—';

export const receiptCode = (no) => (no ? `EZ27-R${String(no).padStart(5, '0')}` : 'PENDING');

export function ticketQrPayload(r, siteUrl) {
  const base = String(siteUrl || 'http://localhost:5173').replace(/\/+$/, '');
  return JSON.stringify({
    fest: 'ESPLENDIDEZ27',
    regId: r.id,
    receipt: receiptCode(r.receipt),
    event: r.event,
    name: r.name,
    team: r.team || null,
    size: r.size,
    amount: r.amount,
    utr: r.utr || null,
    status: r.status,
    url: `${base}/?reg=${r.id}`,
  });
}

export async function generateQrDataUrl(text) {
  return QRCode.toDataURL(text, {
    width: 240,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#1e1035', light: '#ffffff' },
  });
}

export async function buildHallTicketPdfBuffer(r, env) {
  const qrBuffer = await QRCode.toBuffer(ticketQrPayload(r, env.SITE_URL), {
    width: 220,
    margin: 1,
    errorCorrectionLevel: 'M',
    color: { dark: '#1e1035', light: '#ffffff' },
  });

  return new Promise((resolve, reject) => {
    const d = new PDF({ size: 'A4', margin: 42 });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('end', () => resolve(Buffer.concat(chunks)));
    d.on('error', reject);

    // Obsidian header banner matching the ESPLENDIDEZ '27 theme
    d.rect(0, 0, 595, 138).fill('#0B0D13');
    d.rect(0, 135, 595, 4).fill('#9333EA');
    if (fs.existsSync(logoPath)) d.image(logoPath, 42, 26, { fit: [78, 78] });

    d.fillColor('#C4A3FF').fontSize(8.5).text('DEPARTMENT OF ENGINEERING & TECHNOLOGY, USTM PRESENTS', 135, 28, { width: 418 });
    d.fillColor('#FFFFFF').fontSize(26).text("ESPLENDIDEZ '27", 135, 44);
    d.fillColor('#F2A6D0').fontSize(10).text('Where Excellence Meets Absolute Insanity', 135, 76);
    d.fillColor('#9BB4FF').fontSize(10.5).text('OFFICIAL HALL TICKET & PAYMENT CONFIRMATION', 135, 96);

    const passNo = receiptCode(r.receipt);
    d.roundedRect(42, 156, 511, 46, 8).fill('#F5F3FF').stroke('#C4A3FF');
    d.fillColor('#5B21B6').fontSize(9).text('HALL TICKET / PASS NO.', 56, 165);
    d.fillColor('#1E1035').fontSize(15).text(passNo, 56, 178);
    d.fillColor('#5B21B6').fontSize(9).text('STATUS', 260, 165);
    d.fillColor('#047857').fontSize(13).text('CONFIRMED & VERIFIED', 260, 179);
    d.fillColor('#5B21B6').fontSize(9).text('AMOUNT PAID', 445, 165);
    d.fillColor('#1E1035').fontSize(14).text(r.amount > 0 ? `INR ${r.amount}` : 'FREE ENTRY', 445, 179);

    // Left details column + Right QR pass box
    const qrBoxX = 398;
    const qrBoxY = 220;
    d.roundedRect(qrBoxX, qrBoxY, 155, 192, 10).fill('#FFFFFF').stroke('#D8B4FE');
    d.image(qrBuffer, qrBoxX + 17, qrBoxY + 14, { fit: [120, 120] });
    d.fillColor('#5B21B6').fontSize(8.5).text('SCAN AT ENTRY DESK', qrBoxX + 10, qrBoxY + 142, { width: 135, align: 'center' });
    d.fillColor('#111827').fontSize(9.5).text(r.id, qrBoxX + 10, qrBoxY + 157, { width: 135, align: 'center' });
    d.fillColor('#6B7280').fontSize(8).text(passNo, qrBoxX + 10, qrBoxY + 172, { width: 135, align: 'center' });

    d.y = 222;
    const pdfSafe = (v) => String(v ?? '').replace(/₹/g, 'Rs.');
    const fields = [
      ['Registration ID', r.id],
      ['Event', pdfSafe(r.event)],
      ['Participant', r.name],
      ['Email', r.email],
      ['Mobile', r.mobile],
      ['College / Inst.', r.college],
      ['Course & Dept.', r.course],
      ['City / State', `${r.city}, ${r.state}`],
      ['Participation', r.team ? `Team "${r.team}" (${r.size})` : 'Individual'],
      ['Team Members', r.members || '-'],
      ['Order ID', r.order_id || '-'],
      ['Transaction (UTR)', r.utr || '-'],
      ['Payment Method', r.method || 'UPI'],
      ['Verified At', fmtIst(r.paid_at || r.verified_at)],
      ['Venue & Edition', `${env.FEST_VENUE || 'Department of Engineering & Technology, USTM'} · ${env.FEST_DATES || '2027'}`],
    ];

    for (const [k, v] of fields) {
      const y = d.y;
      d.fillColor('#6B7280').fontSize(9.5).text(k, 42, y, { width: 112 });
      d.fillColor('#111827').fontSize(9.5).text(String(v), 158, y, { width: 224 });
      d.moveDown(0.45);
    }

    d.y = Math.max(d.y + 14, 440);
    d.roundedRect(42, d.y, 511, 78, 8).fill('#FAF5FF').stroke('#E9D5FF');
    const noteY = d.y + 12;
    d.fillColor('#5B21B6').fontSize(10).text('Welcome from the ESPLENDIDEZ \'27 Organising Committee', 56, noteY);
    d.fillColor('#374151').fontSize(9).text(
      '1. Carry this Hall Ticket (digital QR or printed PDF) along with a valid college ID card to the registration/event desk.\n' +
      '2. Report at your event venue at least 30 minutes prior to the scheduled round.\n' +
      '3. For assistance, contact esplendidez27@gmail.com or Instagram @esplendidez_27.',
      56,
      noteY + 16,
      { width: 483 },
    );

    d.end();
  });
}

function buildWelcomeHtml(r, token, env) {
  const site = String(env.SITE_URL || 'http://localhost:5173').replace(/\/+$/, '');
  const statusUrl = `${site}/?reg=${encodeURIComponent(r.id)}${token ? `#${encodeURIComponent(token)}` : ''}`;
  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#07080A;font-family:'Segoe UI',Arial,sans-serif;color:#e4e4e7;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#0B0D13;border:1px solid #2e1f4d;border-radius:20px;overflow:hidden;">
    <tr>
      <td style="padding:28px 28px 22px;background:linear-gradient(135deg,#12152B,#2A1F4D 60%,#3A1F44);border-bottom:2px solid #9333EA;">
        <div style="font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#C4A3FF;font-weight:700;">Department of Engineering &amp; Technology, USTM</div>
        <h1 style="margin:8px 0 4px;font-size:28px;color:#ffffff;letter-spacing:0.5px;">ESPLENDIDEZ '27</h1>
        <div style="font-size:13px;color:#F2A6D0;font-style:italic;">Where Excellence Meets Absolute Insanity</div>
      </td>
    </tr>
    <tr>
      <td style="padding:26px 28px;">
        <h2 style="margin:0 0 10px;font-size:19px;color:#ffffff;">Welcome, ${esc(r.name)}!</h2>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#d4d4d8;">
          Thank you for registering with us! On behalf of the <strong>ESPLENDIDEZ '27 Organising Committee</strong> at USTM, we are thrilled to have you join our 2027 chapter.
        </p>
        <table width="100%" cellspacing="0" cellpadding="8" style="background:#12141C;border:1px solid #27272a;border-radius:12px;font-size:13px;margin-bottom:18px;">
          <tr><td style="color:#a1a1aa;width:140px;">Registration ID</td><td style="color:#ffffff;font-weight:700;">${esc(r.id)}</td></tr>
          <tr><td style="color:#a1a1aa;">Event</td><td style="color:#ffffff;font-weight:600;">${esc(r.event)}</td></tr>
          <tr><td style="color:#a1a1aa;">Participation</td><td style="color:#ffffff;">${esc(r.team ? `Team "${r.team}" (${r.size})` : 'Individual')}</td></tr>
          <tr><td style="color:#a1a1aa;">Registration Fee</td><td style="color:#C4A3FF;font-weight:700;">₹${esc(r.amount)}</td></tr>
        </table>
        <p style="margin:0 0 18px;font-size:13px;color:#a1a1aa;">
          Complete your UPI payment (if pending) and track your verification status anytime. Once verified, your official <strong>Interactive Hall Ticket &amp; QR E-Pass</strong> will be sent straight to your inbox.
        </p>
        <a href="${esc(statusUrl)}" style="display:inline-block;padding:12px 24px;border-radius:999px;background:linear-gradient(90deg,#B9C6FF,#B4A4FF,#E9A8D6);color:#0B0B1A;font-weight:700;font-size:14px;text-decoration:none;">
          Complete Payment / Check Status →
        </a>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 28px;background:#090A0F;border-top:1px solid #1f1f27;font-size:12px;color:#71717a;">
        Warm regards,<br/><strong style="color:#d4d4d8;">Organising Committee — ESPLENDIDEZ '27, USTM</strong><br/>
        Email: esplendidez27@gmail.com · Instagram: @esplendidez_27
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildHallTicketHtml(r, token, env, { useCidLogo, qrSrc }) {
  const site = String(env.SITE_URL || 'http://localhost:5173').replace(/\/+$/, '');
  const ticketUrl = `${site}/?reg=${encodeURIComponent(r.id)}&ticket=1${token ? `#${encodeURIComponent(token)}` : ''}`;
  const passNo = receiptCode(r.receipt);
  const logoImg = useCidLogo
    ? `<img src="cid:ez-logo" alt="ESPLENDIDEZ '27" width="52" height="52" style="border-radius:12px;display:block;" />`
    : '';
  return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#07080A;font-family:'Segoe UI',Arial,sans-serif;color:#e4e4e7;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#0B0D13;border:1px solid #6d28d9;border-radius:22px;overflow:hidden;box-shadow:0 20px 60px rgba(147,51,234,0.28);">
    <tr>
      <td style="padding:26px 28px;background:linear-gradient(135deg,#12152B,#2A1F4D 55%,#3A1F44);border-bottom:2px solid #C4A3FF;">
        <table width="100%" cellspacing="0" cellpadding="0">
          <tr>
            <td style="vertical-align:middle;">
              <div style="font-size:10.5px;letter-spacing:1.4px;text-transform:uppercase;color:#C4A3FF;font-weight:700;">Department of Engineering &amp; Technology, USTM Presents</div>
              <h1 style="margin:6px 0 3px;font-size:30px;color:#ffffff;letter-spacing:0.6px;">ESPLENDIDEZ '27</h1>
              <div style="font-size:12.5px;color:#F2A6D0;font-style:italic;">Where Excellence Meets Absolute Insanity</div>
            </td>
            <td style="width:60px;text-align:right;vertical-align:middle;">${logoImg}</td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:24px 28px 10px;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(16,185,129,0.16);border:1px solid rgba(52,211,153,0.45);color:#6ee7b7;font-size:11.5px;font-weight:700;letter-spacing:0.5px;">
          ✓ OFFICIAL HALL TICKET · CONFIRMED ENTRY PASS
        </div>
        <h2 style="margin:14px 0 8px;font-size:20px;color:#ffffff;">Welcome to ESPLENDIDEZ '27, ${esc(r.name)}!</h2>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#d4d4d8;">
          Your payment has been verified and your seat is confirmed! On behalf of the <strong>ESPLENDIDEZ '27 Organising Committee (USTM)</strong>, we look forward to welcoming you on campus. Present this Hall Ticket (or the attached PDF) at the venue check-in desk.
        </p>

        <table width="100%" cellspacing="0" cellpadding="0" style="background:#12141C;border:1px solid #3b2a66;border-radius:16px;overflow:hidden;margin-bottom:20px;">
          <tr>
            <td style="padding:18px;vertical-align:top;">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#9BB4FF;">Pass Number</div>
              <div style="font-size:20px;font-weight:800;color:#ffffff;margin-bottom:12px;">${esc(passNo)}</div>
              <table width="100%" cellspacing="0" cellpadding="4" style="font-size:13px;">
                <tr><td style="color:#a1a1aa;width:120px;">Event</td><td style="color:#ffffff;font-weight:700;">${esc(r.event)}</td></tr>
                <tr><td style="color:#a1a1aa;">Reg ID</td><td style="color:#e4e4e7;font-family:monospace;">${esc(r.id)}</td></tr>
                <tr><td style="color:#a1a1aa;">Participant</td><td style="color:#ffffff;">${esc(r.name)}</td></tr>
                <tr><td style="color:#a1a1aa;">College</td><td style="color:#e4e4e7;">${esc(r.college)}</td></tr>
                <tr><td style="color:#a1a1aa;">Team</td><td style="color:#e4e4e7;">${esc(r.team ? `${r.team} (${r.size})` : 'Individual')}</td></tr>
                ${r.members ? `<tr><td style="color:#a1a1aa;">Members</td><td style="color:#e4e4e7;">${esc(r.members)}</td></tr>` : ''}
                <tr><td style="color:#a1a1aa;">Amount Paid</td><td style="color:#6ee7b7;font-weight:700;">${r.amount > 0 ? `₹${esc(r.amount)}` : 'Free Entry (₹0)'}</td></tr>
                <tr><td style="color:#a1a1aa;">UTR Ref</td><td style="color:#e4e4e7;font-family:monospace;">${esc(r.utr || '—')}</td></tr>
                <tr><td style="color:#a1a1aa;">Verified</td><td style="color:#e4e4e7;">${esc(fmtIst(r.paid_at || r.verified_at))}</td></tr>
              </table>
            </td>
            <td style="width:165px;padding:18px;background:#ffffff;text-align:center;vertical-align:middle;">
              <img src="${esc(qrSrc)}" alt="Hall Ticket QR" width="132" height="132" style="display:block;margin:0 auto;" />
              <div style="margin-top:8px;font-size:10px;font-weight:700;color:#4c1d95;letter-spacing:0.6px;">SCAN AT CHECK-IN</div>
              <div style="margin-top:2px;font-size:10.5px;color:#374151;font-family:monospace;">${esc(r.id)}</div>
            </td>
          </tr>
        </table>

        <div style="text-align:center;margin:22px 0;">
          <a href="${esc(ticketUrl)}" style="display:inline-block;padding:13px 26px;border-radius:999px;background:linear-gradient(90deg,#B9C6FF,#B4A4FF,#E9A8D6);color:#0B0B1A;font-weight:700;font-size:14px;text-decoration:none;">
            Open Interactive Hall Ticket &amp; E-Pass →
          </a>
        </div>

        <div style="padding:14px 16px;background:rgba(196,163,255,0.08);border:1px solid rgba(196,163,255,0.25);border-radius:12px;font-size:12.5px;color:#d4d4d8;line-height:1.55;">
          <strong style="color:#C4A3FF;">Entry Instructions:</strong><br/>
          • Bring a valid college/institution ID along with this Hall Ticket.<br/>
          • Arrive at the ${esc(env.FEST_VENUE || 'Department of Engineering & Technology, USTM')} desk 30 minutes before your event.<br/>
          • Your official PDF Hall Ticket &amp; Payment Receipt is attached to this email.
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 28px;background:#090A0F;border-top:1px solid #1f1f27;font-size:12px;color:#71717a;">
        See you at the fest!<br/><strong style="color:#e4e4e7;">Organising Committee — ESPLENDIDEZ '27, USTM</strong><br/>
        Helpdesk: esplendidez27@gmail.com · Instagram: @esplendidez_27
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function createTransport(env) {
  const user = String(env.SMTP_USER || '').trim();
  const pass = String(env.SMTP_PASS || '').trim();
  if (!user || !pass) return null;
  const port = Number(env.SMTP_PORT || 465);
  return nodemailer.createTransport({
    host: String(env.SMTP_HOST || 'smtp.gmail.com').trim(),
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

export async function dispatchParticipantEmail({ kind, row, token, env, log }) {
  if (!row || !row.email) return { ok: false, skipped: true };
  const isMemoryTest = env.DB_FILE === ':memory:' || env.NO_LISTEN === '1';
  const from = String(env.SMTP_FROM || `"ESPLENDIDEZ '27 Organising Committee" <${env.SMTP_USER || 'esplendidez27@gmail.com'}>`).trim();

  let subject;
  let previewHtml;
  let smtpHtml;
  const attachments = [];

  if (kind === 'hall_ticket') {
    subject = `Official Hall Ticket & Welcome — ESPLENDIDEZ '27 (${row.event} · ${row.id})`;
    const qrDataUrl = await generateQrDataUrl(ticketQrPayload(row, env.SITE_URL));
    const qrBuffer = await QRCode.toBuffer(ticketQrPayload(row, env.SITE_URL), {
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#1e1035', light: '#ffffff' },
    });
    const pdfBuffer = await buildHallTicketPdfBuffer(row, env);
    previewHtml = buildHallTicketHtml(row, token, env, { useCidLogo: false, qrSrc: qrDataUrl });
    const hasLogo = fs.existsSync(logoPath);
    smtpHtml = buildHallTicketHtml(row, token, env, { useCidLogo: hasLogo, qrSrc: 'cid:hall-ticket-qr' });
    attachments.push({ filename: `${row.id}-hall-ticket.pdf`, content: pdfBuffer, contentType: 'application/pdf' });
    attachments.push({ filename: 'qr.png', content: qrBuffer, cid: 'hall-ticket-qr' });
    if (hasLogo) attachments.push({ filename: 'ez-logo.png', path: logoPath, cid: 'ez-logo' });
  } else {
    subject = `Welcome to ESPLENDIDEZ '27 – USTM! Registration Received (${row.id})`;
    previewHtml = buildWelcomeHtml(row, token, env);
    smtpHtml = previewHtml;
  }

  let previewFile = null;
  if (!isMemoryTest) {
    fs.mkdirSync(outboxDir, { recursive: true });
    previewFile = path.join(outboxDir, `${row.id}-${kind}.html`);
    fs.writeFileSync(previewFile, previewHtml, 'utf8');
  }

  const transport = isMemoryTest ? null : createTransport(env);
  if (!transport) {
    log(row.id, kind === 'hall_ticket' ? 'TICKET_EMAIL_PREVIEW' : 'WELCOME_EMAIL_PREVIEW', `${row.email}${previewFile ? ` (saved ${path.basename(previewFile)})` : ''}`);
    return { ok: true, mode: 'preview', previewFile };
  }

  try {
    const info = await transport.sendMail({
      from,
      to: row.email,
      subject,
      html: smtpHtml,
      attachments,
    });
    log(row.id, kind === 'hall_ticket' ? 'TICKET_EMAIL_SENT' : 'WELCOME_EMAIL_SENT', `${row.email} (${info.messageId})`);
    return { ok: true, mode: 'smtp', messageId: info.messageId };
  } catch (err) {
    log(row.id, kind === 'hall_ticket' ? 'TICKET_EMAIL_FAILED' : 'WELCOME_EMAIL_FAILED', `${row.email}: ${err.message}`);
    return { ok: false, mode: 'smtp', error: err.message };
  }
}

export function readEmailPreview(regId) {
  for (const kind of ['hall_ticket', 'welcome']) {
    const p = path.join(outboxDir, `${regId}-${kind}.html`);
    if (fs.existsSync(p)) return { kind, html: fs.readFileSync(p, 'utf8') };
  }
  return null;
}

export async function dispatchOrganiserAlert({ kind, row, env, log }) {
  const to = String(env.ADMIN_ALERT_EMAIL || env.SMTP_USER || '').trim();
  if (!row || !to) return { ok: false, skipped: true };
  const isMemoryTest = env.DB_FILE === ':memory:' || env.NO_LISTEN === '1';
  const site = String(env.SITE_URL || 'http://localhost:5173').replace(/\/+$/, '');
  const adminUrl = kind === 'payment_review'
    ? `${site}/admin?review=${encodeURIComponent(row.id)}`
    : `${site}/admin`;
  const testTag = row.is_test ? '[TEST] ' : '';
  const subject = kind === 'payment_review'
    ? `${testTag}Verify ₹${row.amount} Payment — ${row.name} (UTR: ${row.utr || 'Pending'})`
    : `${testTag}New Registration — ${row.name} (${row.event} · ${row.amount > 0 ? `₹${row.amount}` : 'Free Entry'})`;

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:20px;background:#07080A;font-family:'Segoe UI',Arial,sans-serif;color:#e4e4e7;">
  <div style="max-width:560px;margin:0 auto;background:#0B0D13;border:1px solid #6d28d9;border-radius:16px;padding:24px;">
    <div style="font-size:11px;text-transform:uppercase;letter-spacing:1.2px;color:#C4A3FF;font-weight:700;">ESPLENDIDEZ '27 · Organiser Alert</div>
    <h2 style="margin:8px 0 12px;color:#ffffff;font-size:20px;">
      ${kind === 'payment_review' ? `${esc(testTag)}Payment UTR Submitted — Ready to Verify` : `${esc(testTag)}New Event Registration`}
    </h2>
    <table width="100%" cellspacing="0" cellpadding="6" style="background:#12141C;border:1px solid #27272a;border-radius:10px;font-size:13px;margin-bottom:18px;">
      <tr><td style="color:#a1a1aa;width:130px;">Participant</td><td style="color:#ffffff;font-weight:600;">${esc(row.name)} (${esc(row.mobile)})</td></tr>
      <tr><td style="color:#a1a1aa;">Email</td><td style="color:#e4e4e7;">${esc(row.email)}</td></tr>
      <tr><td style="color:#a1a1aa;">Event</td><td style="color:#ffffff;font-weight:600;">${esc(row.event)}</td></tr>
      <tr><td style="color:#a1a1aa;">Amount</td><td style="color:#6ee7b7;font-weight:700;">${row.amount > 0 ? `₹${esc(row.amount)}` : 'Free Entry (No Fee)'}</td></tr>
      <tr><td style="color:#a1a1aa;">Reg ID</td><td style="color:#e4e4e7;font-family:monospace;">${esc(row.id)}</td></tr>
      ${row.utr ? `<tr><td style="color:#a1a1aa;">Submitted UTR</td><td style="color:#fde68a;font-family:monospace;font-weight:700;">${esc(row.utr)}</td></tr>` : ''}
    </table>
    <a href="${esc(adminUrl)}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:linear-gradient(90deg,#B9C6FF,#B4A4FF,#E9A8D6);color:#0B0B1A;font-weight:700;font-size:13px;text-decoration:none;">
      ${kind === 'payment_review' ? 'Open & Verify Payment Now →' : 'View in Organiser Panel →'}
    </a>
  </div>
</body>
</html>`;

  if (!isMemoryTest) {
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, `ALERT-${row.id}-${kind}.html`), html, 'utf8');
  }

  const transport = isMemoryTest ? null : createTransport(env);
  if (!transport) {
    log(row.id, `ORGANISER_ALERT_PREVIEW`, `${kind} -> ${to}`);
    return { ok: true, mode: 'preview' };
  }
  const from = String(env.SMTP_FROM || `"ESPLENDIDEZ '27 Alerts" <${env.SMTP_USER}>`).trim();
  try {
    await transport.sendMail({ from, to, subject, html });
    log(row.id, 'ORGANISER_ALERT_SENT', `${kind} -> ${to}`);
    return { ok: true, mode: 'smtp' };
  } catch (err) {
    log(row.id, 'ORGANISER_ALERT_FAILED', err.message);
    return { ok: false, error: err.message };
  }
}
