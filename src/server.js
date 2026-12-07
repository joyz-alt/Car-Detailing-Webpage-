require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { Pool } = require('pg');
const nodemailer = require('nodemailer');
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT || 3000);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || '').trim();
if (ADMIN_KEY && ADMIN_KEY.length < 32) {
  console.error('ADMIN_KEY must be at least 32 characters long.');
  process.exit(1);
}
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const ACTIVE_STATUSES = ['pending', 'confirmed'];
const SERVICES = {
  Essentielle: { amount: 80, durationMinutes: 120, durationLabel: '2h30 (marge comprise)' },
  Premium: { amount: 120, durationMinutes: 210, durationLabel: '4h30 (marge comprise)' }
};
const SLOT_RULES = {
  Essentielle: ['08:00', '09:00', '10:00', '13:00', '14:00', '15:00'],
  Premium: ['08:00', '09:00', '13:00', '14:00']
};
const SLOTS = [...new Set(Object.values(SLOT_RULES).flat())].sort();
const BUFFER_MINUTES = 30;
const SERVICE_AREA_CENTER = { lat: 45.64889, lon: 0.17426 }; // Marché Victor Hugo, Angoulême
const SERVICE_AREA_RADIUS_KM = 25;
function haversineKm(a, b) {
  const radians = degrees => degrees * Math.PI / 180;
  const dLat = radians(b.lat - a.lat), dLon = radians(b.lon - a.lon);
  const lat1 = radians(a.lat), lat2 = radians(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}
async function validateServiceAddress(address) {
  if (!address || address.length < 5) return { valid: false, reason: 'Veuillez saisir une adresse complète.' };
  if (process.env.NODE_ENV === 'test' && process.env.TEST_BYPASS_SERVICE_AREA === 'true') return { valid: true, distanceKm: 0 };
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '1');
  url.searchParams.set('countrycodes', 'fr');
  url.searchParams.set('q', address + ', France');
  const response = await fetch(url, {
    headers: { 'User-Agent': 'EpureAutoBooking/1.0 (https://epure-auto.com)', 'Referer': 'https://epure-auto.com/' },
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error('Le service de vérification d’adresse est temporairement indisponible. Réessayez dans un instant.');
  const results = await response.json();
  if (!Array.isArray(results) || !results.length) return { valid: false, reason: 'Adresse introuvable. Vérifiez l’adresse saisie.' };
  const first = results[0], point = { lat: Number(first.lat), lon: Number(first.lon) };
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return { valid: false, reason: 'Cette adresse n’a pas pu être vérifiée.' };
  const distanceKm = haversineKm(SERVICE_AREA_CENTER, point);
  return distanceKm <= SERVICE_AREA_RADIUS_KM
    ? { valid: true, distanceKm: Math.round(distanceKm * 10) / 10 }
    : { valid: false, reason: 'Cette adresse se trouve en dehors de notre zone de déplacement de 25 km autour de Angoulême.' };
}

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL. Configure PostgreSQL before starting.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  ...(process.env.PGSSL === 'true' ? { ssl: { rejectUnauthorized: false } } : {})
});
const r2Configured = Boolean(process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET);
const r2Endpoint = 'https://' + process.env.R2_ACCOUNT_ID +
  (process.env.R2_JURISDICTION ? '.' + process.env.R2_JURISDICTION : '') + '.r2.cloudflarestorage.com';
const r2 = r2Configured ? new S3Client({
  region: 'auto',
  endpoint: r2Endpoint,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
  }
}) : null;
const R2_BUCKET = process.env.R2_BUCKET || '';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_PHOTOS, fileSize: MAX_PHOTO_BYTES, fields: 20, fieldSize: 20000, parts: 30 },
  fileFilter(req, file, cb) {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) return cb(new Error('Format photo non accepté. Utilisez JPG, PNG ou WEBP.'));
    cb(null, true);
  }
});

function asyncHandler(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); }
function makeId(prefix) { return (prefix || 'E') + crypto.randomBytes(6).toString('hex'); }
function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function text(value, max) { return String(value == null ? '' : value).trim().slice(0, max || 500); }
function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00.000Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
function parisToday() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return p.year + '-' + p.month + '-' + p.day;
}
function slotMinutes(time) {
  const parts = String(time).split(':').map(Number);
  return parts[0] * 60 + parts[1];
}
function parisMinutesNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
function constantTimeEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8'), right = Buffer.from(String(b || ''), 'utf8');
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}
function adminGuard(req, res, next) {
  if (!ADMIN_KEY) return res.status(503).json({ error: 'L’espace administrateur n’est pas configuré.' });
  if (!constantTimeEquals(req.headers['x-admin-key'], ADMIN_KEY)) return res.status(401).json({ error: 'Clé administrateur incorrecte ou absente.' });
  next();
}
function publicBaseUrl() { return String(process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, ''); }

function getEmailProvider() {
  if (process.env.RESEND_API_KEY && process.env.MAIL_FROM) return 'resend';
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) return 'smtp';
  return null;
}
function emailSetupReady() {
  return Boolean(ADMIN_EMAIL && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ADMIN_EMAIL) && getEmailProvider());
}
function getTransporter() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE) === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<li>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
async function deliverEmail(message) {
  const provider = getEmailProvider();
  if (!provider) throw new Error('Email provider is not configured. Set RESEND_API_KEY and MAIL_FROM, or SMTP settings.');
  if (provider === 'resend') {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'epure-email-' + message.id
      },
      body: JSON.stringify({
        from: process.env.MAIL_FROM,
        to: [message.recipient],
        subject: message.subject,
        html: message.htmlBody,
        text: message.textBody || htmlToPlainText(message.htmlBody)
      }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = result && result.message ? String(result.message).slice(0, 300) : 'HTTP ' + response.status;
      throw new Error('Resend email request failed: ' + detail);
    }
    return;
  }

  const transporter = getTransporter();
  if (!transporter) throw new Error('SMTP settings are incomplete.');
  await transporter.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: message.recipient,
    subject: message.subject,
    html: message.htmlBody,
    text: message.textBody || htmlToPlainText(message.htmlBody)
  });
}

async function enqueueEmail(db, message) {
  await db.query(
    'INSERT INTO email_outbox (dedupe_key, booking_id, recipient, subject, html_body) ' +
    'VALUES ($1, $2, $3, $4, $5) ON CONFLICT (dedupe_key) DO NOTHING',
    [message.dedupeKey, message.bookingId || null, message.recipient, message.subject, message.htmlBody]
  );
}

let emailWorkerRunning = false;
let lastEmailOutboxCleanupAt = 0;
async function processEmailQueue() {
  if (emailWorkerRunning) return;
  emailWorkerRunning = true;
  try {
    if (Date.now() - lastEmailOutboxCleanupAt >= 24 * 60 * 60 * 1000) {
      await pool.query(
        "DELETE FROM email_outbox WHERE (status = 'sent' AND sent_at < NOW() - INTERVAL '30 days') " +
        "OR (status = 'failed' AND created_at < NOW() - INTERVAL '90 days')"
      );
      lastEmailOutboxCleanupAt = Date.now();
    }
    const client = await pool.connect();
    let jobs = [];
    try {
      await client.query('BEGIN');
      await client.query(
        "UPDATE email_outbox SET status = 'pending', locked_at = NULL, next_attempt_at = NOW() " +
        "WHERE status = 'sending' AND locked_at < NOW() - INTERVAL '10 minutes'"
      );
      const selected = await client.query(
        "SELECT id FROM email_outbox WHERE status = 'pending' AND next_attempt_at <= NOW() " +
        'ORDER BY created_at ASC LIMIT 10 FOR UPDATE SKIP LOCKED'
      );
      const ids = selected.rows.map(row => row.id);
      if (ids.length) {
        const claimed = await client.query(
          "UPDATE email_outbox SET status = 'sending', attempts = attempts + 1, locked_at = NOW() " +
          'WHERE id = ANY($1::bigint[]) RETURNING id, recipient, subject, html_body AS "htmlBody", attempts',
          [ids]
        );
        jobs = claimed.rows;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => { });
      throw e;
    } finally {
      client.release();
    }

    for (const job of jobs) {
      try {
        await deliverEmail(job);
        await pool.query(
          "UPDATE email_outbox SET status = 'sent', sent_at = NOW(), locked_at = NULL, last_error = NULL WHERE id = $1",
          [job.id]
        );
      } catch (e) {
        const status = job.attempts >= 8 ? 'failed' : 'pending';
        const retryMinutes = Math.min(60, Math.pow(2, Math.max(0, job.attempts - 1)));
        await pool.query(
          'UPDATE email_outbox SET status = $2, next_attempt_at = NOW() + ($3 * INTERVAL \'1 minute\'), ' +
          'locked_at = NULL, last_error = $4 WHERE id = $1',
          [job.id, status, retryMinutes, String(e.message || e).slice(0, 500)]
        );
        console.error('[EMAIL OUTBOX] Message ' + job.id + ' attempt ' + job.attempts + ' failed: ' + String(e.message || e));
      }
    }
  } catch (e) {
    console.error('[EMAIL WORKER]', e.message || e);
  } finally {
    emailWorkerRunning = false;
  }
}

async function ensureEmailOutboxSchema() {
  await pool.query('ALTER TABLE booking_blocks ADD COLUMN IF NOT EXISTS block_end_time TIME');
  await pool.query("ALTER TABLE booking_blocks ADD COLUMN IF NOT EXISTS block_label TEXT NOT NULL DEFAULT 'Indisponibilité'");
  await pool.query("UPDATE booking_blocks SET block_end_time = block_time + interval '1 hour' WHERE block_end_time IS NULL");
  await pool.query('ALTER TABLE booking_blocks DROP CONSTRAINT IF EXISTS booking_blocks_block_date_block_time_key');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS booking_blocks_unique_period_idx ON booking_blocks (block_date, block_time, block_end_time)');
  // Keep legacy booking labels readable while allowing the two current packages.
  await pool.query('ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_service_check');
  await pool.query("ALTER TABLE bookings ADD CONSTRAINT bookings_service_check CHECK (service IN ('Essentiel', 'Intégral', 'Entretien', 'Nettoyage complet', 'Rénovation intérieure', 'Essentielle', 'Premium'))");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_items JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_method TEXT');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS confirmation_sent_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_agreed_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS terms_version TEXT');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS privacy_version TEXT');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS early_execution_requested BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS early_execution_requested_at TIMESTAMPTZ');
  // Migrate unpaid legacy Stripe states to ordinary pending bookings.
  await pool.query("UPDATE bookings SET status = 'pending', stripe_session_id = NULL, payment_url = NULL WHERE status IN ('awaiting_payment', 'expired')");
  await pool.query('ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_status_check');
  await pool.query("ALTER TABLE bookings ADD CONSTRAINT bookings_status_check CHECK (status IN ('pending', 'confirmed', 'declined'))");
  await pool.query(
    "CREATE TABLE IF NOT EXISTS email_outbox (" +
    "id BIGSERIAL PRIMARY KEY, " +
    "dedupe_key TEXT NOT NULL UNIQUE, " +
    "booking_id TEXT REFERENCES bookings(id) ON DELETE SET NULL, " +
    "recipient TEXT NOT NULL, subject TEXT NOT NULL, html_body TEXT NOT NULL, " +
    "status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')), " +
    "attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), " +
    "next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), locked_at TIMESTAMPTZ, " +
    "last_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), sent_at TIMESTAMPTZ)"
  );
  await pool.query(
    'CREATE INDEX IF NOT EXISTS email_outbox_pending_idx ON email_outbox (status, next_attempt_at, created_at)'
  );
}

function createRateLimiter(windowMs, maxRequests) {
  const entries = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = entries.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      entries.set(key, entry);
    }
    entry.count += 1;
    if (entries.size > 5000) {
      for (const [ip, item] of entries) if (item.resetAt <= now) entries.delete(ip);
    }
    if (entry.count > maxRequests) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Trop de demandes. Réessayez un peu plus tard.' });
    }
    next();
  };
}
const bookingRateLimit = createRateLimiter(60 * 60 * 1000, 8);
const availabilityRateLimit = createRateLimiter(60 * 1000, 90);
function detectImageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg' };
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png' };
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { mime: 'image/webp' };
  }
  return null;
}

async function uploadPhoto(bookingId, file, detected) {
  if (!r2) throw new Error('Le stockage photo R2 n’est pas configuré.');
  const key = 'booking-photos/' + bookingId + '/' + crypto.randomUUID() + '.' + EXTENSIONS[detected.mime];
  await r2.send(new PutObjectCommand({
    Bucket: R2_BUCKET, Key: key, Body: file.buffer, ContentType: detected.mime,
    CacheControl: 'private, max-age=0, no-store', Metadata: { 'booking-id': bookingId }
  }));
  return {
    objectKey: key, originalName: path.basename(file.originalname || 'photo').slice(0, 120),
    contentType: detected.mime, sizeBytes: file.size
  };
}
async function deleteObjects(objects) {
  if (!r2) return;
  await Promise.allSettled(objects.map(o => r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: o.objectKey }))));
}
async function signPhoto(key) {
  if (!r2) return null;
  return getSignedUrl(r2, new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }), { expiresIn: 600 });
}

const BOOKING_SELECT =
  'SELECT b.id, b.created_at AS "createdAt", b.service, b.vehicle, b.booking_date::text AS date, ' +
  'to_char(b.booking_time, \'HH24:MI\') AS time, b.first_name AS "firstName", b.last_name AS "lastName", ' +
  'b.phone, b.email, b.address, b.water, b.electricity, b.vehicle_condition AS condition, b.note, ' +
  'b.amount_eur AS amount, b.duration_minutes AS "durationMinutes", b.duration_label AS duration, b.status, ' +
  'b.payment_items AS "paymentItems", b.payment_method AS "paymentMethod", b.payment_agreed_at AS "paymentAgreedAt", ' +
  'b.paid_at AS "paidAt", b.confirmation_sent_at AS "confirmationSentAt" FROM bookings b ';

async function getBooking(client, id, lock) {
  const result = await client.query(BOOKING_SELECT + 'WHERE b.id = $1' + (lock ? ' FOR UPDATE' : ''), [id]);
  return result.rows[0] || null;
}
async function photoList(bookingId) {
  const result = await pool.query(
    'SELECT id, object_key AS "objectKey", original_name AS name, content_type AS type FROM booking_photos WHERE booking_id = $1 ORDER BY id',
    [bookingId]
  );
  return Promise.all(result.rows.map(async p => ({ id: p.id, name: p.name, type: p.type, url: await signPhoto(p.objectKey) })));
}
async function isSlotAvailable(client, date, time, service) {
  if (!SERVICES[service] || !SLOT_RULES[service].includes(time)) return false;

  // Une seule Premium par jour, matin OU après-midi.
  if (service === 'Premium') {
    const premium = await client.query(
      'SELECT 1 FROM bookings WHERE booking_date = $1 AND status = ANY($2::text[]) AND service = $3 LIMIT 1',
      [date, ACTIVE_STATUSES, 'Premium']
    );
    if (premium.rowCount) return false;
  }

  const duration = SERVICES[service].durationMinutes + BUFFER_MINUTES;
  const booked = await client.query(
    'SELECT 1 FROM bookings WHERE booking_date = $1 AND status = ANY($2::text[]) ' +
    'AND booking_time < ($3::time + ($4 * interval \'1 minute\')) ' +
    'AND booking_time + (duration_minutes + ' + BUFFER_MINUTES + ') * interval \'1 minute\' > $3::time LIMIT 1',
    [date, ACTIVE_STATUSES, time, duration]
  );
  if (booked.rowCount) return false;

  const blocked = await client.query(
    'SELECT 1 FROM booking_blocks WHERE block_date = $1 ' +
    'AND block_time < ($2::time + ($3 * interval \'1 minute\')) ' +
    'AND COALESCE(block_end_time, block_time + interval \'1 hour\') > $2::time LIMIT 1',
    [date, time, duration]
  );
  return blocked.rowCount === 0;
}

async function isAvailableInTransaction(client, date, time, service) {
  // Verrouiller la journée pour éviter deux réservations simultanées incompatibles.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [date]);
  return isSlotAvailable(client, date, time, service);
}

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// Curated portfolio photos are served from the private source-photo folder via fixed public aliases.
const PORTFOLIO_PHOTOS = {
  '/portfolio/nathan-before-cockpit.jpeg': '../photos/nathan_tlm_31-10-2026/to use/before/WYPaQLDR.jpeg',
  '/portfolio/nathan-after-cockpit.jpeg': '../photos/nathan_tlm_31-10-2026/to use/after/PyBRKyi0.jpeg',
  '/portfolio/nathan-before-passenger.jpeg': '../photos/nathan_tlm_31-10-2026/to use/before/L8qf_Uey.jpeg',
  '/portfolio/nathan-after-passenger.jpeg': '../photos/nathan_tlm_31-10-2026/to use/after/wnhrTVDt.jpeg',
  '/portfolio/nathan-before-rear-floor.jpeg': '../photos/nathan_tlm_31-10-2026/to use/before/45d-eaSc.jpeg',
  '/portfolio/nathan-after-rear-floor.jpeg': '../photos/nathan_tlm_31-10-2026/to use/after/swN4Qdc-.jpeg'
};
app.get(Object.keys(PORTFOLIO_PHOTOS), (req, res, next) => {
  res.sendFile(path.resolve(__dirname, PORTFOLIO_PHOTOS[req.path]), e => { if (e) next(e); });
});

// Explicit allow-list: do not accidentally publish server.js, environment files, or data.
const PUBLIC_FILES = new Set(['/', '/index.html', '/styles.css', '/seo-pages.css', '/app.js', '/admin.html', '/admin.js', '/success.html', '/reservation-annulee.html', '/mentions-legales.html', '/politique-confidentialite.html', '/cgv.html', '/formulaire-retractation.html', '/nettoyage-interieur-voiture-angouleme', '/nettoyage-interieur-voiture-angouleme.html', '/nettoyage-voiture-domicile-angouleme', '/nettoyage-voiture-domicile-angouleme.html', '/nettoyage-auto-professionnels', '/nettoyage-auto-professionnels.html', '/favicon.svg', '/favicon.png', '/images/nathan-before-after.webp', '/epure-auto-logo.svg', '/sitemap.xml', '/robots.txt']);
const SEO_PAGE_FILES = {
  '/nettoyage-interieur-voiture-angouleme': 'nettoyage-interieur-voiture-angouleme.html',
  '/nettoyage-voiture-domicile-angouleme': 'nettoyage-voiture-domicile-angouleme.html',
  '/nettoyage-auto-professionnels': 'nettoyage-auto-professionnels.html'
};
app.get(Object.keys(SEO_PAGE_FILES), (req, res, next) => {
  res.sendFile(path.join(__dirname, SEO_PAGE_FILES[req.path]), e => { if (e) next(e); });
});

app.get([...PUBLIC_FILES], (req, res, next) => {
  const file = req.path === '/' ? 'index.html' : req.path.slice(1);
  res.sendFile(path.join(__dirname, file), e => { if (e) next(e); });
});

app.get('/health', asyncHandler(async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true });
}));
app.get('/api/config', (req, res) => res.json({
  services: SERVICES, slots: SLOTS,
  maxPhotos: MAX_PHOTOS, maxPhotoBytes: MAX_PHOTO_BYTES,
  googleMapsBrowserApiKey: process.env.GOOGLE_MAPS_BROWSER_API_KEY || ''
}));
app.get('/api/email-status', adminGuard, asyncHandler(async (req, res) => {
  const counts = await pool.query(
    'SELECT status, COUNT(*)::int AS count FROM email_outbox GROUP BY status'
  );
  res.json({
    configured: emailSetupReady(),
    provider: getEmailProvider() || 'none',
    queue: Object.fromEntries(counts.rows.map(row => [row.status, row.count]))
  });
}));

app.get('/api/next-availability', availabilityRateLimit, asyncHandler(async (req, res) => {
  const service = text(req.query.service || 'Essentielle', 30);
  if (!SERVICES[service]) return res.status(400).json({ error: 'Prestation invalide.' });
  const requestedWeek = Number.parseInt(req.query.week || '0', 10);
  if (!Number.isInteger(requestedWeek) || requestedWeek < 0 || requestedWeek > 7) {
    return res.status(400).json({ error: 'Semaine invalide.' });
  }

  const today = parisToday();
  const todayDate = new Date(today + 'T12:00:00Z');
  const monday = new Date(todayDate);
  const weekday = (monday.getUTCDay() + 6) % 7;
  monday.setUTCDate(monday.getUTCDate() - weekday + requestedWeek * 7);
  const weekStart = monday.toISOString().slice(0, 10);
  const horizonDays = 45;
  const horizonEnd = new Date(todayDate);
  horizonEnd.setUTCDate(horizonEnd.getUTCDate() + horizonDays);
  const horizonDate = horizonEnd.toISOString().slice(0, 10);
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const weekEnd = sunday.toISOString().slice(0, 10);
  const queryEnd = weekEnd < horizonDate ? weekEnd : horizonDate;
  const client = await pool.connect();

  try {
    const bookings = await client.query(
      'SELECT booking_date::text AS date, to_char(booking_time, \'HH24:MI\') AS time, service, duration_minutes AS duration ' +
      'FROM bookings WHERE booking_date >= $1 AND booking_date <= $2 AND status = ANY($3::text[])',
      [weekStart, queryEnd, ACTIVE_STATUSES]
    );
    const blocks = await client.query(
      'SELECT block_date::text AS date, to_char(block_time, \'HH24:MI\') AS time, to_char(COALESCE(block_end_time, block_time + interval \'1 hour\'), \'HH24:MI\') AS end_time FROM booking_blocks ' +
      'WHERE block_date >= $1 AND block_date <= $2',
      [weekStart, queryEnd]
    );
    const byDate = new Map();
    for (const booking of bookings.rows) {
      if (!byDate.has(booking.date)) byDate.set(booking.date, { bookings: [], blocks: [] });
      byDate.get(booking.date).bookings.push({
        start: slotMinutes(booking.time),
        end: slotMinutes(booking.time) + Number(booking.duration) + BUFFER_MINUTES,
        service: booking.service
      });
    }
    for (const block of blocks.rows) {
      if (!byDate.has(block.date)) byDate.set(block.date, { bookings: [], blocks: [] });
      const start = slotMinutes(block.time);
      byDate.get(block.date).blocks.push({ start, end: slotMinutes(block.end_time) });
    }

    const duration = SERVICES[service].durationMinutes + BUFFER_MINUTES;
    const days = [];
    for (let offset = 0; offset < 7; offset++) {
      const dateObject = new Date(monday);
      dateObject.setUTCDate(dateObject.getUTCDate() + offset);
      const date = dateObject.toISOString().slice(0, 10);
      if (date < today || date > horizonDate) continue;
      const schedule = byDate.get(date) || { bookings: [], blocks: [] };
      const hasPremium = schedule.bookings.some(booking => booking.service === 'Premium');
      const slots = [];
      for (const time of SLOT_RULES[service]) {
        const start = slotMinutes(time);
        if (date === today && start <= parisMinutesNow()) continue;
        if (service === 'Premium' && hasPremium) continue;
        const end = start + duration;
        const overlapsBooking = schedule.bookings.some(booking => start < booking.end && end > booking.start);
        const overlapsBlock = schedule.blocks.some(block => start < block.end && end > block.start);
        if (!overlapsBooking && !overlapsBlock) slots.push({ date, time });
      }
      days.push({ date, slots });
    }

    const weekLabel = days.length
      ? new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' }).format(new Date(days[0].date + 'T12:00:00Z')) +
        ' – ' + new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(days[days.length - 1].date + 'T12:00:00Z'))
      : 'Aucune date disponible';
    const hasNextWeek = weekStart < horizonDate && requestedWeek < 7 &&
      new Date(weekStart + 'T12:00:00Z').getTime() + 7 * 86400000 <= new Date(horizonDate + 'T12:00:00Z').getTime();
    res.json({ days, weekLabel, week: requestedWeek, horizonDays, hasNextWeek });
  } finally { client.release(); }
}));

app.get('/api/availability', availabilityRateLimit, asyncHandler(async (req, res) => {
  const date = text(req.query.date, 10);
  const service = text(req.query.service || 'Essentielle', 30);
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date invalide.' });
  if (date < parisToday()) return res.status(400).json({ error: 'La date doit être aujourd’hui ou dans le futur.' });
  if (!SERVICES[service]) return res.status(400).json({ error: 'Prestation invalide.' });

  const client = await pool.connect();
  try {
    const slots = [];
    for (const time of SLOT_RULES[service]) {
      const isPast = date === parisToday() && slotMinutes(time) <= parisMinutesNow();
      const available = !isPast && await isSlotAvailable(client, date, time, service);
      slots.push({ time, available });
    }
    res.json({ slots });
  } finally { client.release(); }
}));

app.post('/api/bookings', bookingRateLimit, (req, res, next) => {
  if (!emailSetupReady()) {
    return res.status(503).json({
      error: 'La réservation en ligne est temporairement indisponible. Le service e-mail doit être configuré avant de recevoir les demandes.'
    });
  }
  next();
}, upload.array('photos', MAX_PHOTOS), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const service = text(body.service, 30);
  const vehicle = text(body.vehicle, 100) || 'Non renseigné';
  const date = text(body.date, 10);
  const time = text(body.time, 5);
  const firstName = text(body.firstName, 100);
  const lastName = text(body.lastName, 100);
  const phone = text(body.phone, 40);
  const email = text(body.email, 254).toLowerCase();
  const address = text(body.address, 300);
  const water = text(body.water, 10) || 'Non renseigné';
  const electricity = text(body.electricity, 10) || 'Non renseigné';
  const condition = text(body.condition, 100) || 'Non renseigné';
  const note = text(body.note, 1500);
  const legalAccepted = text(body.legalAccepted, 10);
  const earlyExecutionRequested = text(body.earlyExecutionRequested, 10) === 'true';
  const files = req.files || [];

  if (!SERVICES[service] || !date || !time || !firstName || !lastName || !phone || !email || !address || legalAccepted !== 'true') {
    return res.status(400).json({ error: 'Merci de compléter tous les champs obligatoires.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Adresse e-mail invalide.' });
  if (!isValidDate(date) || date < parisToday()) return res.status(400).json({ error: 'La date de réservation est invalide.' });
  if (!SLOT_RULES[service].includes(time)) return res.status(400).json({ error: 'Ce créneau n’est pas proposé pour cette formule.' });
  if (date === parisToday() && slotMinutes(time) <= parisMinutesNow()) return res.status(400).json({ error: 'Ce créneau est déjà passé.' });
  const withdrawalDeadline = new Date(parisToday() + 'T00:00:00Z');
  withdrawalDeadline.setUTCDate(withdrawalDeadline.getUTCDate() + 14);
  const withinWithdrawalWindow = date <= withdrawalDeadline.toISOString().slice(0, 10);
  if (withinWithdrawalWindow && !earlyExecutionRequested) {
    return res.status(400).json({ error: 'Pour un rendez-vous dans les 14 prochains jours, veuillez confirmer votre demande expresse de commencement anticipé de la prestation.' });
  }
  let serviceAddress;
  try { serviceAddress = await validateServiceAddress(address); }
  catch (e) { return res.status(503).json({ error: e.message || 'Vérification d’adresse indisponible. Réessayez.' }); }
  if (!serviceAddress.valid) return res.status(400).json({ error: serviceAddress.reason });
  if (files.length && !r2) return res.status(503).json({ error: 'Le stockage des photos n’est pas configuré. Configurez R2 avant d’envoyer des photos.' });

  const checkedFiles = [];
  for (const file of files) {
    const detected = detectImageType(file.buffer);
    if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
      return res.status(400).json({ error: 'Une photo n’est pas un fichier JPG, PNG ou WEBP valide.' });
    }
    checkedFiles.push({ file, detected });
  }

  const id = makeId();
  const photos = [];
  const client = await pool.connect();
  try {
    for (const item of checkedFiles) photos.push(await uploadPhoto(id, item.file, item.detected));

    await client.query('BEGIN');
    const available = await isAvailableInTransaction(client, date, time, service);
    if (!available) {
      await client.query('ROLLBACK');
      await deleteObjects(photos);
      return res.status(409).json({ error: 'Ce créneau vient d’être pris ou chevauche une autre prestation.' });
    }

    const details = SERVICES[service];
    await client.query(
      'INSERT INTO bookings (id, service, vehicle, booking_date, booking_time, first_name, last_name, phone, email, address, water, electricity, vehicle_condition, note, amount_eur, duration_minutes, duration_label, status, terms_accepted_at, terms_version, privacy_version, early_execution_requested, early_execution_requested_at) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,\'pending\',NOW(),\'2026-10-25\',\'2026-10-25\',$18,CASE WHEN $18 THEN NOW() ELSE NULL END)',
      [id, service, vehicle, date, time, firstName, lastName, phone, email, address, water, electricity, condition, note,
        details.amount, details.durationMinutes, details.durationLabel, earlyExecutionRequested]
    );
    for (const p of photos) {
      await client.query(
        'INSERT INTO booking_photos (booking_id, object_key, original_name, content_type, size_bytes) VALUES ($1,$2,$3,$4,$5)',
        [id, p.objectKey, p.originalName, p.contentType, p.sizeBytes]
      );
    }

    await enqueueEmail(client, {
      dedupeKey: 'booking:' + id + ':new-request-owner',
      bookingId: id,
      recipient: ADMIN_EMAIL,
      subject: 'Nouvelle réservation — ' + firstName + ' ' + lastName + ' — ' + date,
      htmlBody: '<!doctype html><html lang="fr"><head><meta charset="utf-8"></head>' +
        '<body style="margin:0;padding:24px 12px;background:#f3f4f5;font-family:Arial,Helvetica,sans-serif;color:#202329;">' +
        '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:auto;background:#fff;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">' +
        '<tr><td style="padding:22px 26px;background:#101317;color:#fff;"><div style="font-size:18px;font-weight:700;letter-spacing:2px;">ÉPURE AUTO</div><div style="margin-top:6px;color:#c6a779;font-size:12px;">NOUVELLE DEMANDE DE RÉSERVATION</div></td></tr>' +
        '<tr><td style="padding:22px 26px 8px;"><div style="font-size:12px;color:#68707a;">RÉFÉRENCE : <strong style="color:#202329;">' + escapeHtml(id) + '</strong></div>' +
        '<h1 style="margin:8px 0 4px;font-size:23px;">' + escapeHtml(firstName) + ' ' + escapeHtml(lastName) + '</h1>' +
        '<p style="margin:0;color:#68707a;font-size:13px;">Demande reçue — en attente de traitement</p></td></tr>' +
        '<tr><td style="padding:14px 26px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">' +
        '<tr><td colspan="2" style="padding:10px 12px;background:#f5f3ef;font-size:12px;font-weight:700;letter-spacing:1px;">RENDEZ-VOUS SOUHAITÉ</td></tr>' +
        '<tr><td style="padding:12px;border-bottom:1px solid #eceef0;color:#68707a;width:38%;">Date et heure</td><td style="padding:12px;border-bottom:1px solid #eceef0;font-weight:700;">' + escapeHtml(date) + ' à ' + escapeHtml(time) + '</td></tr>' +
        '<tr><td style="padding:12px;border-bottom:1px solid #eceef0;color:#68707a;">Prestation</td><td style="padding:12px;border-bottom:1px solid #eceef0;font-weight:700;">' + escapeHtml(service) + '</td></tr>' +
        '<tr><td style="padding:12px;border-bottom:1px solid #eceef0;color:#68707a;">Montant prévu</td><td style="padding:12px;border-bottom:1px solid #eceef0;font-weight:700;">' + escapeHtml(details.amount) + ' €</td></tr>' +
        '<tr><td style="padding:12px;border-bottom:1px solid #eceef0;color:#68707a;">Durée estimée</td><td style="padding:12px;border-bottom:1px solid #eceef0;">' + escapeHtml(details.durationLabel) + '</td></tr>' +
        '<tr><td style="padding:12px;color:#68707a;">Véhicule</td><td style="padding:12px;">' + escapeHtml(vehicle) + '</td></tr></table></td></tr>' +
        '<tr><td style="padding:8px 26px 14px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">' +
        '<tr><td colspan="2" style="padding:10px 12px;background:#f5f3ef;font-size:12px;font-weight:700;letter-spacing:1px;">COORDONNÉES DU CLIENT</td></tr>' +
        '<tr><td style="padding:12px;border-bottom:1px solid #eceef0;color:#68707a;width:38%;">Téléphone</td><td style="padding:12px;border-bottom:1px solid #eceef0;"><a href="tel:' + escapeHtml(phone) + '" style="color:#202329;">' + escapeHtml(phone) + '</a></td></tr>' +
        '<tr><td style="padding:12px;border-bottom:1px solid #eceef0;color:#68707a;">E-mail</td><td style="padding:12px;border-bottom:1px solid #eceef0;"><a href="mailto:' + escapeHtml(email) + '" style="color:#202329;">' + escapeHtml(email) + '</a></td></tr>' +
        '<tr><td style="padding:12px;color:#68707a;">Adresse</td><td style="padding:12px;">' + escapeHtml(address) + '</td></tr></table></td></tr>' +
        '<tr><td style="padding:8px 26px 18px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">' +
        '<tr><td colspan="2" style="padding:10px 12px;background:#f5f3ef;font-size:12px;font-weight:700;letter-spacing:1px;">INFORMATIONS PRATIQUES</td></tr>' +
        '<tr><td style="padding:10px 12px;border-bottom:1px solid #eceef0;color:#68707a;width:38%;">Accès à l’eau</td><td style="padding:10px 12px;border-bottom:1px solid #eceef0;">' + escapeHtml(water) + '</td></tr>' +
        '<tr><td style="padding:10px 12px;border-bottom:1px solid #eceef0;color:#68707a;">Électricité</td><td style="padding:10px 12px;border-bottom:1px solid #eceef0;">' + escapeHtml(electricity) + '</td></tr>' +
        '<tr><td style="padding:10px 12px;border-bottom:1px solid #eceef0;color:#68707a;">État du véhicule</td><td style="padding:10px 12px;border-bottom:1px solid #eceef0;">' + escapeHtml(condition) + '</td></tr>' +
        '<tr><td style="padding:10px 12px;color:#68707a;">Photos jointes</td><td style="padding:10px 12px;">' + photos.length + '</td></tr></table></td></tr>' +
        (note ? '<tr><td style="padding:0 26px 18px;"><div style="padding:14px 16px;background:#fffaf0;border-left:3px solid #c6a779;"><div style="margin-bottom:6px;font-size:11px;font-weight:700;letter-spacing:1px;color:#8a6a3e;">NOTE DU CLIENT</div><div style="font-size:14px;line-height:1.6;">' + escapeHtml(note) + '</div></div></td></tr>' : '') +
        '<tr><td style="padding:18px 26px 24px;"><a href="' + escapeHtml(publicBaseUrl()) + '/admin.html" style="display:inline-block;padding:12px 18px;background:#101317;color:#fff;text-decoration:none;border-radius:5px;font-size:13px;font-weight:700;">OUVRIR L’ESPACE PRO</a></td></tr>' +
        '</table><p style="max-width:640px;margin:12px auto 0;color:#8a9098;font-size:11px;text-align:center;">Notification automatique Épure Auto</p></body></html>',
      textBody: 'NOUVELLE DEMANDE DE RÉSERVATION\nRéférence : ' + id + '\nStatut : En attente de traitement\n\nRENDEZ-VOUS SOUHAITÉ\nDate et heure : ' + date + ' à ' + time + '\nPrestation : ' + service + '\nMontant prévu : ' + details.amount + ' €\nDurée estimée : ' + details.durationLabel + '\nVéhicule : ' + vehicle + '\n\nCOORDONNÉES DU CLIENT\nNom : ' + firstName + ' ' + lastName + '\nTéléphone : ' + phone + '\nE-mail : ' + email + '\nAdresse : ' + address + '\n\nINFORMATIONS PRATIQUES\nAccès à l’eau : ' + water + '\nÉlectricité : ' + electricity + '\nÉtat du véhicule : ' + condition + '\nPhotos jointes : ' + photos.length + (note ? '\n\nNOTE DU CLIENT\n' + note : '') + '\n\nEspace pro : ' + publicBaseUrl() + '/admin.html'
    });
    await enqueueEmail(client, {
      dedupeKey: 'booking:' + id + ':request-received-customer',
      bookingId: id,
      recipient: email,
      subject: 'Votre demande de rendez-vous a bien été reçue | Épure Auto',
      htmlBody: '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
        '<body style="margin:0;padding:24px 12px;background:#f3f4f5;font-family:Arial,Helvetica,sans-serif;color:#202329;">' +
        '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Merci pour votre demande. Nous revenons vers vous très prochainement pour confirmer votre rendez-vous.</div>' +
        '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:auto;background:#fff;border-radius:12px;overflow:hidden;">' +
        '<tr><td style="background:#101317;padding:28px;text-align:center;"><div style="font-size:23px;font-weight:bold;letter-spacing:3px;color:#fff;">ÉPURE AUTO<span style="color:#c6a779;">.</span></div><div style="margin-top:8px;font-size:11px;letter-spacing:2px;color:#c6a779;">LE SOIN DU DÉTAIL</div></td></tr>' +
        '<tr><td style="padding:32px;"><div style="font-size:11px;font-weight:bold;letter-spacing:1.5px;color:#a17d4d;">DEMANDE BIEN REÇUE</div>' +
        '<h1 style="margin:12px 0 18px;font-size:25px;color:#202329;">Bonjour ' + escapeHtml(firstName) + ' !</h1>' +
        '<p style="font-size:15px;line-height:1.7;color:#4d535b;">Merci d’avoir choisi Épure Auto. Nous sommes ravis que vous nous confiiez le soin de votre véhicule.</p>' +
        '<p style="font-size:15px;line-height:1.7;color:#4d535b;">Votre demande a bien été enregistrée. Nous allons vérifier les derniers détails et reviendrons vers vous rapidement pour vous confirmer le rendez-vous.</p>' +
        '<div style="margin:24px 0;padding:20px;border:1px solid #e8e5df;border-radius:8px;background:#faf9f7;"><div style="margin-bottom:14px;font-size:11px;font-weight:bold;letter-spacing:1.4px;color:#a17d4d;">VOTRE DEMANDE</div>' +
        '<p style="font-size:14px;line-height:1.7;color:#4d535b;"><strong style="color:#202329;">Prestation</strong><br>' + escapeHtml(service) + '<br><strong style="color:#202329;">Date souhaitée</strong><br>' + escapeHtml(date) + '<br><strong style="color:#202329;">Horaire souhaité</strong><br>' + escapeHtml(time) + '</p></div>' +
        '<div style="margin:24px 0;padding:16px 18px;border-left:3px solid #c6a779;background:#f8f6f2;"><p style="margin:0;font-size:14px;line-height:1.7;color:#4d535b;"><strong style="color:#202329;">En toute simplicité :</strong> aucun paiement n’est demandé lors de la réservation. Vous réglerez après la prestation, une fois le nettoyage terminé et le montant final convenu ensemble.</p></div>' +
        '<p style="font-size:14px;line-height:1.7;color:#4d535b;">Une question ou une précision à nous transmettre ? Vous pouvez simplement répondre à cet e-mail.</p>' +
        '<p style="margin-top:22px;font-size:15px;line-height:1.7;color:#202329;">À très bientôt,<br><strong>L’équipe Épure Auto</strong></p></td></tr>' +
        '<tr><td style="padding:22px;background:#101317;text-align:center;color:#c4c7cb;font-size:12px;line-height:1.7;">Nettoyage intérieur automobile à domicile<br>Angoulême et alentours<br><a href="https://epure-auto.com" style="color:#fff;">epure-auto.com</a></td></tr></table>' +
        '<p style="max-width:560px;margin:16px auto;font-size:11px;line-height:1.6;color:#858b92;text-align:center;">Cet e-mail confirme la bonne réception de votre demande. Votre rendez-vous sera définitif après notre confirmation.</p></body></html>',
      textBody: 'Bonjour ' + firstName + ' !\n\nMerci d’avoir choisi Épure Auto. Nous sommes ravis que vous nous confiiez le soin de votre véhicule.\n\nVotre demande a bien été enregistrée. Nous allons vérifier les derniers détails et reviendrons vers vous rapidement pour vous confirmer le rendez-vous.\n\nVOTRE DEMANDE\nPrestation : ' + service + '\nDate souhaitée : ' + date + '\nHoraire souhaité : ' + time + '\n\nAucun paiement n’est demandé lors de la réservation. Vous réglerez après la prestation, une fois le nettoyage terminé et le montant final convenu ensemble.\n\nUne question ou une précision ? Vous pouvez simplement répondre à cet e-mail.\n\nÀ très bientôt,\nL’équipe Épure Auto\nNettoyage intérieur automobile à domicile — Angoulême et alentours\nhttps://epure-auto.com\n\nCet e-mail confirme la bonne réception de votre demande. Votre rendez-vous sera définitif après notre confirmation.'
    });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { });
    await deleteObjects(photos);
    throw e;
  } finally { client.release(); }

  void processEmailQueue().catch(e => console.error('[EMAIL BOOKING QUEUE]', e.message));



  res.status(201).json({
    booking: {
      id, service, vehicle, date, time, firstName, lastName, amount: SERVICES[service].amount, status: 'pending', paymentUrl: null,
      photos: photos.map(p => ({ name: p.originalName, type: p.contentType }))
    },
    message: 'Demande enregistrée. Aucun paiement n’est demandé en ligne ; le règlement aura lieu après la prestation.'
  });
}));

app.get('/api/admin/email-outbox', adminGuard, asyncHandler(async (req, res) => {
  const [counts, messages] = await Promise.all([
    pool.query(
      "SELECT COUNT(*) FILTER (WHERE status = 'sent')::int AS sent, " +
      "COUNT(*) FILTER (WHERE status = 'pending')::int AS pending, " +
      "COUNT(*) FILTER (WHERE status = 'sending')::int AS sending, " +
      "COUNT(*) FILTER (WHERE status = 'failed')::int AS failed FROM email_outbox"
    ),
    pool.query(
      'SELECT id, booking_id AS "bookingId", recipient, subject, status, attempts, next_attempt_at AS "nextAttemptAt", ' +
      'last_error AS "lastError", created_at AS "createdAt" ' +
      "FROM email_outbox WHERE status IN ('pending', 'sending', 'failed') " +
      "ORDER BY CASE status WHEN 'failed' THEN 0 WHEN 'sending' THEN 1 ELSE 2 END, created_at DESC LIMIT 50"
    )
  ]);
  res.json({
    configured: emailSetupReady(), provider: getEmailProvider() || 'none',
    counts: counts.rows[0], messages: messages.rows
  });
}));

app.post('/api/admin/email-outbox/:id/retry', adminGuard, asyncHandler(async (req, res) => {
  const result = await pool.query(
    "UPDATE email_outbox SET status = 'pending', attempts = 0, next_attempt_at = NOW(), " +
    "locked_at = NULL, last_error = NULL WHERE id = $1 AND status = 'failed' RETURNING id",
    [req.params.id]
  );
  if (!result.rowCount) {
    return res.status(409).json({ error: 'Ce message n’est pas en échec ou n’existe plus.' });
  }
  void processEmailQueue().catch(e => console.error('[EMAIL MANUAL RETRY]', e.message));
  res.status(202).json({ ok: true, message: 'Le message a été remis en file d’attente.' });
}));

app.get('/api/admin/bookings', adminGuard, asyncHandler(async (req, res) => {
  const result = await pool.query(BOOKING_SELECT + 'ORDER BY CASE WHEN b.booking_date >= CURRENT_DATE THEN 0 ELSE 1 END, CASE WHEN b.booking_date >= CURRENT_DATE THEN b.booking_date END ASC, b.booking_date DESC, b.booking_time ASC, b.created_at DESC');
  res.json(await Promise.all(result.rows.map(async b => ({ ...b, photos: await photoList(b.id) }))));
}));
app.get('/api/admin/blocks', adminGuard, asyncHandler(async (req, res) => {
  const r = await pool.query(
    "SELECT id, block_date::text AS date, to_char(block_time, 'HH24:MI') AS time, " +
    "to_char(COALESCE(block_end_time, block_time + interval '1 hour'), 'HH24:MI') AS end_time, block_label AS label " +
    "FROM booking_blocks ORDER BY block_date, block_time"
  );
  res.json(r.rows);
}));
app.post('/api/admin/blocks', adminGuard, asyncHandler(async (req, res) => {
  const date = text(req.body && req.body.date, 10), time = text(req.body && req.body.time, 5);
  const endTime = text(req.body && req.body.endTime, 5), label = text(req.body && req.body.label, 80) || 'Indisponibilité';
  const validClock = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (!isValidDate(date) || date < parisToday() || !validClock(time) || !validClock(endTime) || slotMinutes(endTime) <= slotMinutes(time)) {
    return res.status(400).json({ error: 'Choisissez une date et une plage horaire valide. La fin doit être après le début.' });
  }
  await pool.query('INSERT INTO booking_blocks (id, block_date, block_time, block_end_time, block_label) VALUES ($1,$2,$3,$4,$5)',
    [makeId('B'), date, time, endTime, label]);
  res.json({ ok: true });
}));
app.delete('/api/admin/blocks/:id', adminGuard, asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM booking_blocks WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));



app.post('/api/admin/bookings', adminGuard, asyncHandler(async (req, res) => {
  const body = req.body || {}, service = text(body.service, 30), date = text(body.date, 10), time = text(body.time, 5);
  const firstName = text(body.firstName, 100) || 'Non renseigné', lastName = text(body.lastName, 100) || 'Non renseigné';
  const phone = text(body.phone, 40) || 'Non renseigné', email = text(body.email, 254).toLowerCase();
  const address = text(body.address, 300) || 'Non renseignée', vehicle = text(body.vehicle, 100) || 'Non renseigné';
  const water = text(body.water, 10) || 'Non renseigné', electricity = text(body.electricity, 10) || 'Non renseigné';
  const condition = text(body.condition, 100) || 'Non renseigné', note = text(body.note, 1500);
  if (!SERVICES[service]) return res.status(400).json({ error: 'Choisissez une formule valide.' });
  if (!isValidDate(date) || date < parisToday() || !SLOTS.includes(time)) return res.status(400).json({ error: 'Choisissez une date future et un horaire valide.' });
  if (date === parisToday() && slotMinutes(time) <= parisMinutesNow()) return res.status(400).json({ error: 'Cet horaire est déjà passé.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Adresse e-mail invalide.' });
  const id = makeId(), details = SERVICES[service], client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [date]);
    if (service === 'Premium') {
      const premium = await client.query('SELECT 1 FROM bookings WHERE booking_date = $1 AND status = ANY($2::text[]) AND service = $3 LIMIT 1', [date, ACTIVE_STATUSES, 'Premium']);
      if (premium.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Une autre prestation Premium est déjà prévue ce jour-là.' }); }
    }
    const duration = details.durationMinutes + BUFFER_MINUTES;
    const overlap = await client.query(
      'SELECT 1 FROM bookings WHERE booking_date = $1 AND status = ANY($2::text[]) AND booking_time < ($3::time + ($4 * interval \'1 minute\')) ' +
      'AND booking_time + (duration_minutes + ' + BUFFER_MINUTES + ') * interval \'1 minute\' > $3::time LIMIT 1',
      [date, ACTIVE_STATUSES, time, duration]);
    const blocked = await client.query(
      'SELECT 1 FROM booking_blocks WHERE block_date = $1 AND block_time < ($2::time + ($3 * interval \'1 minute\')) AND COALESCE(block_end_time, block_time + interval \'1 hour\') > $2::time LIMIT 1',
      [date, time, duration]);
    if (overlap.rowCount || blocked.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Ce créneau chevauche une autre réservation ou un créneau bloqué.' }); }
    await client.query(
      'INSERT INTO bookings (id, service, vehicle, booking_date, booking_time, first_name, last_name, phone, email, address, water, electricity, vehicle_condition, note, amount_eur, duration_minutes, duration_label, status) ' +
      "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending')",
      [id, service, vehicle, date, time, firstName, lastName, phone, email, address, water, electricity, condition, note, details.amount, details.durationMinutes, details.durationLabel]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  res.status(201).json({ ok: true, booking: { id, service, vehicle, date, time, firstName, lastName, phone, email, address, amount: details.amount, status: 'pending' } });
}));

app.patch('/api/admin/bookings/:id', adminGuard, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const booking = await getBooking(client, req.params.id, true);
    if (!booking) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }

    const service = text(body.service || booking.service, 30);
    const date = text(body.date || booking.date, 10);
    const time = text(body.time || booking.time, 5);
    const firstName = text(body.firstName == null ? booking.firstName : body.firstName, 100);
    const lastName = text(body.lastName == null ? booking.lastName : body.lastName, 100);
    const phone = text(body.phone == null ? booking.phone : body.phone, 40);
    const email = text(body.email == null ? booking.email : body.email, 254).toLowerCase();
    const address = text(body.address == null ? booking.address : body.address, 300);
    const vehicle = text(body.vehicle == null ? booking.vehicle : body.vehicle, 100) || 'Non renseigné';
    const water = text(body.water == null ? booking.water : body.water, 10) || 'Non renseigné';
    const electricity = text(body.electricity == null ? booking.electricity : body.electricity, 10) || 'Non renseigné';
    const condition = text(body.condition == null ? booking.condition : body.condition, 100) || 'Non renseigné';
    const note = text(body.note == null ? booking.note : body.note, 1500);

    const serviceDetails = SERVICES[service] || null;
    if (!serviceDetails && service !== booking.service) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Choisissez une formule actuelle valide.' });
    }
    const validTime = serviceDetails ? SLOT_RULES[service].includes(time) : SLOTS.includes(time);
    // Admins may update customer details after a completed appointment.
    // Keep an existing past booking date editable, but never allow moving a booking to a new past date.
    if (!isValidDate(date) || (date < parisToday() && date !== booking.date) || !validTime) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'La date ou l’heure ne correspond pas à un créneau proposé pour cette formule.' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Vérifiez l’adresse e-mail.' });
    }
    if (booking.status === 'confirmed' && service !== booking.service) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'La formule d’une prestation déjà payée ne peut pas être modifiée ici. Le règlement enregistré doit rester cohérent avec le reçu.' });
    }

    // Lock both dates in a stable order before checking the new slot.
    for (const lockedDate of [...new Set([booking.date, date])].sort()) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockedDate]);
    }
    if (service === 'Premium') {
      const premium = await client.query(
        'SELECT 1 FROM bookings WHERE id <> $1 AND booking_date = $2 AND status = ANY($3::text[]) AND service = $4 LIMIT 1',
        [booking.id, date, ACTIVE_STATUSES, 'Premium']
      );
      if (premium.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Une autre prestation Premium est déjà prévue ce jour-là.' });
      }
    }
    const duration = (serviceDetails ? serviceDetails.durationMinutes : Number(booking.durationMinutes)) + BUFFER_MINUTES;
    const overlap = await client.query(
      'SELECT 1 FROM bookings WHERE id <> $1 AND booking_date = $2 AND status = ANY($3::text[]) ' +
      'AND booking_time < ($4::time + ($5 * interval \'1 minute\')) ' +
      'AND booking_time + (duration_minutes + ' + BUFFER_MINUTES + ') * interval \'1 minute\' > $4::time LIMIT 1',
      [booking.id, date, ACTIVE_STATUSES, time, duration]
    );
    const blocked = await client.query(
      'SELECT 1 FROM booking_blocks WHERE block_date = $1 ' +
      'AND block_time < ($2::time + ($3 * interval \'1 minute\')) ' +
      'AND COALESCE(block_end_time, block_time + interval \'1 hour\') > $2::time LIMIT 1',
      [date, time, duration]
    );
    if (overlap.rowCount || blocked.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ce créneau chevauche une autre réservation ou un créneau bloqué.' });
    }

    await client.query(
      'UPDATE bookings SET service = $2, booking_date = $3, booking_time = $4, first_name = $5, last_name = $6, ' +
      'phone = $7, email = $8, address = $9, vehicle = $10, water = $11, electricity = $12, vehicle_condition = $13, note = $14, ' +
      'amount_eur = CASE WHEN status = \'pending\' AND $18 THEN $15 ELSE amount_eur END, ' +
      'duration_minutes = CASE WHEN status = \'pending\' AND $18 THEN $16 ELSE duration_minutes END, ' +
      'duration_label = CASE WHEN status = \'pending\' AND $18 THEN $17 ELSE duration_label END WHERE id = $1',
      [booking.id, service, date, time, firstName, lastName, phone, email, address, vehicle, water, electricity, condition, note,
        serviceDetails ? serviceDetails.amount : booking.amount,
        serviceDetails ? serviceDetails.durationMinutes : booking.durationMinutes,
        serviceDetails ? serviceDetails.durationLabel : booking.duration, Boolean(serviceDetails)]
    );
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

app.delete('/api/admin/bookings/:id', adminGuard, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  let photos = [];
  try {
    await client.query('BEGIN');
    const booking = await getBooking(client, req.params.id, true);
    if (!booking) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }
    const photoResult = await client.query(
      'SELECT object_key AS "objectKey" FROM booking_photos WHERE booking_id = $1',
      [booking.id]
    );
    photos = photoResult.rows;
    await client.query('DELETE FROM bookings WHERE id = $1', [booking.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  // Database rows cascade; remove the corresponding private R2 objects as well.
  await deleteObjects(photos);
  res.json({ ok: true, deleted: true });
}));


app.post('/api/admin/bookings/:id/confirm', adminGuard, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  let booking;
  try {
    await client.query('BEGIN');
    booking = await getBooking(client, req.params.id, true);
    if (!booking) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Réservation introuvable.' }); }
    if (booking.status !== 'pending') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Seule une demande en attente peut être confirmée.' }); }
    if (!booking.email || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(booking.email)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Aucune adresse e-mail client valide n’est enregistrée.' });
    }
    if (booking.confirmationSentAt) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'L’e-mail de confirmation a déjà été envoyé.' }); }
    const dateLabel = new Date(booking.date + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
    const emailHtml =
      '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
      '<body style="margin:0;padding:24px 12px;background:#f3f4f5;font-family:Arial,Helvetica,sans-serif;color:#202329;">' +
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:auto;background:#fff;border-radius:12px;overflow:hidden;">' +
      '<tr><td style="background:#101317;padding:28px;text-align:center;"><div style="font-size:23px;font-weight:bold;letter-spacing:3px;color:#fff;">ÉPURE AUTO<span style="color:#c6a779;">.</span></div><div style="margin-top:8px;font-size:11px;letter-spacing:2px;color:#c6a779;">LE SOIN DU DÉTAIL</div></td></tr>' +
      '<tr><td style="padding:32px;"><div style="font-size:11px;font-weight:bold;letter-spacing:1.5px;color:#a17d4d;">RENDEZ-VOUS CONFIRMÉ</div><h1 style="margin:12px 0 18px;font-size:25px;color:#202329;">Bonne nouvelle, ' + escapeHtml(booking.firstName) + ' !</h1>' +
      '<p style="font-size:15px;line-height:1.7;color:#4d535b;">Votre rendez-vous avec Épure Auto est confirmé. Merci pour votre confiance !</p>' +
      '<div style="margin:24px 0;padding:20px;border:1px solid #e8e5df;border-radius:8px;background:#faf9f7;"><div style="margin-bottom:14px;font-size:11px;font-weight:bold;letter-spacing:1.4px;color:#a17d4d;">VOTRE RENDEZ-VOUS</div>' +
      '<p style="font-size:14px;line-height:1.8;color:#4d535b;"><strong>Date</strong><br>' + escapeHtml(dateLabel) +
      '<br><strong>Horaire</strong><br>' + escapeHtml(booking.time) +
      '<br><strong>Formule</strong><br>' + escapeHtml(booking.service) +
      '<br><strong>Tarif prévu</strong><br>' + escapeHtml(booking.amount) + ' €' +
      '<br><strong>Adresse de l’intervention</strong><br>' + escapeHtml(booking.address || 'Adresse à convenir') +
      '<br><strong>Véhicule</strong><br>' + escapeHtml(booking.vehicle || 'Non renseigné') + '</p></div>' +
      '<div style="margin:24px 0;padding:16px 18px;border-left:3px solid #c6a779;background:#f8f6f2;"><p style="margin:0;font-size:14px;line-height:1.7;color:#4d535b;"><strong>Informations pratiques</strong><br>Merci de prévoir un emplacement accessible pour votre véhicule. Si un accès à l’eau ou à l’électricité est nécessaire, nous conviendrons ensemble des modalités avant l’intervention. Le règlement s’effectue après la prestation.</p></div>' +
      '<p style="font-size:14px;line-height:1.7;color:#4d535b;">Une question ou un empêchement ? Répondez à cet e-mail ou contactez-nous au <a href="tel:+330627721540" style="color:#202329;font-weight:bold;">06 27 72 15 40</a>.</p>' +
      '<p style="margin-top:22px;font-size:15px;line-height:1.7;color:#202329;">À très bientôt,<br><strong>L’équipe Épure Auto</strong></p></td></tr>' +
      '<tr><td style="padding:22px;background:#101317;text-align:center;color:#c4c7cb;font-size:12px;line-height:1.7;">Nettoyage intérieur automobile à domicile<br>Angoulême et alentours<br><a href="https://epure-auto.com" style="color:#fff;">epure-auto.com</a></td></tr></table></body></html>';
    await enqueueEmail(client, { dedupeKey: 'booking:' + booking.id + ':confirmed-customer', bookingId: booking.id, recipient: booking.email, subject: 'Votre rendez-vous est confirmé ! | Épure Auto', htmlBody: emailHtml });
    await client.query('UPDATE bookings SET confirmation_sent_at = NOW() WHERE id = $1', [booking.id]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
  void processEmailQueue().catch(e => console.error('[EMAIL CONFIRMATION QUEUE]', e.message));
  const result = await pool.query('SELECT status FROM email_outbox WHERE dedupe_key = $1', ['booking:' + booking.id + ':confirmed-customer']);
  res.json({ ok: true, emailStatus: result.rows[0] ? result.rows[0].status : 'pending' });
}));

app.post('/api/admin/bookings/:id/decline', adminGuard, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  let booking;
  try {
    await client.query('BEGIN');
    booking = await getBooking(client, req.params.id, true);
    if (!booking) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }
    if (booking.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Seule une demande en attente peut être refusée.' });
    }
    const changed = await client.query(
      "UPDATE bookings SET status = 'declined' WHERE id = $1 AND status = 'pending' RETURNING id",
      [req.params.id]
    );
    if (!changed.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Le statut a changé. Actualisez la page.' });
    }
    await enqueueEmail(client, {
      dedupeKey: 'booking:' + booking.id + ':declined',
      bookingId: booking.id,
      recipient: booking.email,
      subject: 'Épure Auto — demande ' + booking.id,
      htmlBody: '<p>Bonjour ' + escapeHtml(booking.firstName) + ',</p><p>Nous sommes désolés, le créneau demandé n’est finalement pas disponible. Nous reviendrons vers vous pour proposer un autre créneau.</p>'
    });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { });
    throw e;
  } finally {
    client.release();
  }
  void processEmailQueue().catch(e => console.error('[EMAIL REFUS QUEUE]', e.message));
  res.json({ ok: true });
}));

app.post('/api/admin/bookings/:id/payment', adminGuard, asyncHandler(async (req, res) => {
  const requestedService = text(req.body && req.body.service, 30);
  const paymentMethod = text(req.body && req.body.paymentMethod, 20);
  const customerAgreed = req.body && req.body.customerAgreed === true;
  const rawAddons = req.body && Array.isArray(req.body.addons) ? req.body.addons : [];
  if (!SERVICES[requestedService]) return res.status(400).json({ error: 'Choisissez une formule valide.' });
  if (!['card', 'cash'].includes(paymentMethod)) return res.status(400).json({ error: 'Choisissez le mode de règlement : carte ou espèces.' });
  if (!customerAgreed) return res.status(400).json({ error: 'Confirmez que le client a accepté la formule, les suppléments et le montant final.' });
  if (rawAddons.length > 10) return res.status(400).json({ error: 'Vous pouvez ajouter 10 suppléments maximum.' });
  const addons = [];
  for (const item of rawAddons) {
    const name = text(item && item.name, 100), amount = Number(item && item.amount);
    if (!name || !Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > 1000) return res.status(400).json({ error: 'Chaque supplément ou réduction doit avoir un intitulé et un montant entier compris entre -1 000 et 1 000 €, différent de zéro.' });
    addons.push({ name, amount });
  }
  const packageDetails = SERVICES[requestedService];
  const paymentItems = [{ name: 'Formule ' + requestedService, amount: packageDetails.amount }, ...addons];
  const totalAmount = paymentItems.reduce((sum, item) => sum + item.amount, 0);
  if (!Number.isSafeInteger(totalAmount) || totalAmount < 0 || totalAmount > 10000) return res.status(400).json({ error: 'Le montant total doit être compris entre 0 et 10 000 €.' });

  const client = await pool.connect();
  let booking;
  try {
    await client.query('BEGIN');
    booking = await getBooking(client, req.params.id, true);
    if (!booking) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Réservation introuvable.' }); }
    if (booking.status !== 'pending') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Seule une réservation en attente peut être marquée comme payée.' }); }
    if (packageDetails.durationMinutes > Number(booking.durationMinutes)) {
      const overlap = await client.query(
        'SELECT 1 FROM bookings WHERE id <> $1 AND booking_date = $2 AND status = ANY($3::text[]) ' +
        'AND booking_time < ($4::time + ($5 * interval \'1 minute\')) ' +
        'AND booking_time + (duration_minutes + ' + BUFFER_MINUTES + ') * interval \'1 minute\' > $4::time LIMIT 1',
        [booking.id, booking.date, ACTIVE_STATUSES, booking.time, packageDetails.durationMinutes + BUFFER_MINUTES]
      );
      const blocked = await client.query(
        'SELECT 1 FROM booking_blocks WHERE block_date = $1 ' +
        'AND block_time < ($2::time + ($3 * interval \'1 minute\')) ' +
        'AND COALESCE(block_end_time, block_time + interval \'1 hour\') > $2::time LIMIT 1',
        [booking.date, booking.time, packageDetails.durationMinutes + BUFFER_MINUTES]
      );
      if (overlap.rowCount || blocked.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Cette formule est plus longue et chevaucherait un autre rendez-vous ou un créneau bloqué. Choisissez une formule plus courte ou modifiez le planning.' });
      }
    }
    const updated = await client.query(
      "UPDATE bookings SET service = $2, amount_eur = $3, duration_minutes = $4, duration_label = $5, " +
      "payment_items = $6::jsonb, payment_method = $7, payment_agreed_at = NOW(), status = 'confirmed', paid_at = NOW(), " +
      "stripe_session_id = NULL, stripe_payment_intent_id = NULL, payment_url = NULL " +
      "WHERE id = $1 AND status = 'pending' RETURNING id",
      [booking.id, requestedService, totalAmount, packageDetails.durationMinutes, packageDetails.durationLabel, JSON.stringify(paymentItems), paymentMethod]
    );
    if (!updated.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Le statut de la réservation a changé. Actualisez la page.' }); }
    const itemSummary = paymentItems.map(item => '<li>' + escapeHtml(item.name) + ' : <strong>' + escapeHtml(item.amount) + ' €</strong></li>').join('');
    const methodLabel = paymentMethod === 'card' ? 'Carte bancaire' : 'Espèces';
    if (booking.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)) {
  await enqueueEmail(client, {
    dedupeKey: 'booking:' + booking.id + ':receipt', bookingId: booking.id, recipient: booking.email,
    subject: 'Épure Auto — reçu de votre prestation',
    htmlBody: '<p>Bonjour ' + escapeHtml(booking.firstName) + ',</p>' +
      '<p>Merci pour votre confiance. Nous confirmons que votre règlement a été reçu après la prestation.</p>' +
      '<p><strong>Véhicule :</strong> ' + escapeHtml(booking.vehicle) + '<br><strong>Date :</strong> ' + escapeHtml(booking.date) + ' à ' + escapeHtml(booking.time) +
      '<br><strong>Mode de règlement :</strong> ' + methodLabel + '</p><ul>' + itemSummary + '</ul>' +
      '<p><strong>Total réglé : ' + escapeHtml(totalAmount) + ' €</strong></p>' +
      '<p>Ce courriel récapitule le règlement enregistré par Épure Auto. Conservez-le pour vos dossiers.</p><p>À bientôt,<br>Épure Auto</p>'
  });
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => { }); throw e; }
  finally { client.release(); }
  if (booking.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)) void processEmailQueue().catch(e => console.error('[EMAIL RECEIPT QUEUE]', e.message));
  const emailResult = await pool.query('SELECT status FROM email_outbox WHERE dedupe_key = $1', ['booking:' + booking.id + ':receipt']);
  const emailStatus = emailResult.rows[0] ? emailResult.rows[0].status : 'not_applicable';
  res.json({ ok: true, totalAmount, paymentMethod, emailSent: emailStatus === 'sent', emailStatus });
}));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof multer.MulterError) {
    const message = error.code === 'LIMIT_FILE_SIZE' ? 'Chaque photo doit faire 5 Mo maximum.' :
      error.code === 'LIMIT_FILE_COUNT' ? 'Vous pouvez envoyer 5 photos maximum.' : 'Fichiers envoyés invalides.';
    return res.status(400).json({ error: message });
  }
  if (error.message && error.message.includes('Format photo non accepté')) return res.status(400).json({ error: error.message });
  console.error('[SERVER ERROR]', error.stack || error.message);
  res.status(500).json({ error: 'Une erreur serveur est survenue. Réessayez plus tard.' });
});

async function start() {
  try {
    await pool.query('SELECT 1');
    await ensureEmailOutboxSchema();
    app.listen(PORT, '0.0.0.0', () => {
      console.log('Épure Auto server listening on port ' + PORT);
      void processEmailQueue().catch(e => console.error('[EMAIL WORKER START]', e.message));
    });
    const emailWorkerTimer = setInterval(() => {
      void processEmailQueue().catch(e => console.error('[EMAIL WORKER TIMER]', e.message));
    }, 30000);
    emailWorkerTimer.unref();
  } catch (e) {
    console.error('Impossible de préparer PostgreSQL :', e.message);
    process.exit(1);
  }
}
start();

process.on('SIGTERM', async () => {
  await pool.end().catch(() => { });
  if (r2) r2.destroy();
  process.exit(0);
});
