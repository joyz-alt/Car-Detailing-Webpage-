'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const { Pool } = require('pg');

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DATABASE_URL) {
  throw new Error('Set TEST_DATABASE_URL to a dedicated disposable PostgreSQL database. Never point integration tests at production.');
}

let pool;
let child;
let baseUrl;
let adminKey;
let childLogs = '';

async function getFreePort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForHealth(timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('Test server exited early. Logs:\n' + childLogs);
    }
    try {
      const response = await fetch(baseUrl + '/health');
      if (response.ok) return;
    } catch (_) {
      // The application may still be starting.
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('Test server did not become healthy. Logs:\n' + childLogs);
}

function buildBookingForm(overrides = {}) {
  const fields = {
    service: 'Essentielle',
    date: bookingDate,
    time: '09:00',
    firstName: 'Test',
    lastName: 'Client',
    phone: '+33600000000',
    email: 'client@example.test',
    address: '1 rue de Test, Angoulême',
    legalAccepted: 'true',
    note: 'Réservation d’intégration automatisée'
  };
  Object.assign(fields, overrides);
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

const bookingDate = (() => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 40);
  return d.toISOString().slice(0, 10);
})();

let firstBookingId;

before(async () => {
  pool = new Pool({ connectionString: TEST_DATABASE_URL });
  // Integration tests must run against a dedicated disposable database.
  await pool.query('TRUNCATE email_outbox, booking_blocks, bookings RESTART IDENTITY CASCADE');

  const port = await getFreePort();
  baseUrl = 'http://127.0.0.1:' + port;
  adminKey = crypto.randomBytes(32).toString('hex');
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      NODE_ENV: 'test',
      TEST_BYPASS_SERVICE_AREA: 'true',
      PGSSL: 'false',
      PORT: String(port),
      ADMIN_KEY: adminKey,
      ADMIN_EMAIL: 'owner@example.test',
      PUBLIC_URL: baseUrl,
      RESEND_API_KEY: '',
      MAIL_FROM: 'Epure Auto <no-reply@example.test>',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      SMTP_SECURE: 'false',
      SMTP_USER: 'test',
      SMTP_PASS: 'test',
      R2_ACCOUNT_ID: '',
      R2_JURISDICTION: '',
      R2_ACCESS_KEY_ID: '',
      R2_SECRET_ACCESS_KEY: '',
      R2_BUCKET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', chunk => { childLogs = (childLogs + chunk.toString()).slice(-5000); });
  child.stderr.on('data', chunk => { childLogs = (childLogs + chunk.toString()).slice(-5000); });
  await waitForHealth();
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([
      once(child, 'exit'),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]);
  }
  if (pool) await pool.end();
});

test('health endpoint connects to PostgreSQL', async () => {
  const response = await fetch(baseUrl + '/health');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test('a valid customer request is stored and queues two notifications', async () => {
  const response = await fetch(baseUrl + '/api/bookings', {
    method: 'POST',
    body: buildBookingForm()
  });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  assert.equal(payload.booking.service, 'Essentielle');
  assert.equal(payload.booking.amount, 80);
  assert.equal(payload.booking.status, 'pending');
  firstBookingId = payload.booking.id;

  const stored = await pool.query('SELECT id, status, amount_eur FROM bookings WHERE id = $1', [firstBookingId]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].status, 'pending');
  assert.equal(Number(stored.rows[0].amount_eur), 80);

  const outbox = await pool.query(
    'SELECT recipient, dedupe_key FROM email_outbox WHERE booking_id = $1 ORDER BY dedupe_key',
    [firstBookingId]
  );
  assert.equal(outbox.rowCount, 2);
  assert.ok(outbox.rows.some(row => row.recipient === 'owner@example.test'));
  assert.ok(outbox.rows.some(row => row.recipient === 'client@example.test'));
});

test('availability exposes only the six selected start times and applies the 30-minute buffer', async () => {
  const response = await fetch(baseUrl + '/api/availability?date=' + bookingDate + '&service=' + encodeURIComponent('Essentielle'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(payload.slots.map(slot => slot.time), ['08:00', '09:00', '10:00', '13:00', '14:00', '15:00']);
  // The existing 09:00 Essentielle booking occupies its estimated 2 hours plus 30-minute buffer.
  assert.equal(payload.slots.find(slot => slot.time === '10:00').available, false);
  assert.equal(payload.slots.find(slot => slot.time === '13:00').available, true);
});

test('an overlapping booking request is rejected', async () => {
  const response = await fetch(baseUrl + '/api/bookings', {
    method: 'POST',
    body: buildBookingForm({ email: 'second@example.test' })
  });
  assert.equal(response.status, 409);
  const payload = await response.json();
  assert.match(payload.error, /créneau|chevauche/i);

  const bookings = await pool.query('SELECT COUNT(*)::int AS count FROM bookings WHERE booking_date = $1', [bookingDate]);
  assert.equal(bookings.rows[0].count, 1);
});

test('malformed customer email is rejected without inserting a booking', async () => {
  const response = await fetch(baseUrl + '/api/bookings', {
    method: 'POST',
    body: buildBookingForm({ time: '13:00', email: 'not-an-email' })
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /e-mail/i);
  const bookings = await pool.query('SELECT COUNT(*)::int AS count FROM bookings WHERE booking_date = $1', [bookingDate]);
  assert.equal(bookings.rows[0].count, 1);
});

test('admin endpoints reject unauthenticated requests and show saved booking/outbox data', async () => {
  const denied = await fetch(baseUrl + '/api/admin/bookings');
  assert.equal(denied.status, 401);

  const headers = { 'x-admin-key': adminKey };
  const bookingsResponse = await fetch(baseUrl + '/api/admin/bookings', { headers });
  assert.equal(bookingsResponse.status, 200);
  const bookings = await bookingsResponse.json();
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].id, firstBookingId);

  const outboxResponse = await fetch(baseUrl + '/api/admin/email-outbox', { headers });
  assert.equal(outboxResponse.status, 200);
  const outbox = await outboxResponse.json();
  assert.equal(outbox.configured, true);
  assert.equal(outbox.messages.length, 2);
});


test('admin can edit a booking while preserving payment state and rejects unauthenticated edits', async () => {
  const endpoint = baseUrl + '/api/admin/bookings/' + encodeURIComponent(firstBookingId);
  const denied = await fetch(endpoint, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ firstName: 'Changed' }) });
  assert.equal(denied.status, 401);
  const response = await fetch(endpoint, {
    method: 'PATCH',
    headers: { 'x-admin-key': adminKey, 'content-type': 'application/json' },
    body: JSON.stringify({ firstName: 'Client corrigé', phone: '+33611111111', note: 'Informations corrigées' })
  });
  assert.equal(response.status, 200, await response.text());
  const stored = await pool.query('SELECT first_name, phone, note, status FROM bookings WHERE id = $1', [firstBookingId]);
  assert.equal(stored.rows[0].first_name, 'Client corrigé');
  assert.equal(stored.rows[0].phone, '+33611111111');
  assert.equal(stored.rows[0].note, 'Informations corrigées');
  assert.equal(stored.rows[0].status, 'pending');
});



test('admin can create a manual booking outside the service radius with optional customer details', async () => {
  const manualDate = new Date(); manualDate.setUTCDate(manualDate.getUTCDate() + 42);
  const date = manualDate.toISOString().slice(0, 10), endpoint = baseUrl + '/api/admin/bookings';
  const denied = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ service: 'Essentielle', date, time: '08:00' }) });
  assert.equal(denied.status, 401);
  const response = await fetch(endpoint, { method: 'POST', headers: { 'x-admin-key': adminKey, 'content-type': 'application/json' },
    body: JSON.stringify({ service: 'Essentielle', date, time: '08:00', address: 'Adresse hors zone' }) });
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload)); assert.equal(payload.booking.status, 'pending');
  assert.equal(payload.booking.firstName, 'Non renseigné'); assert.equal(payload.booking.email, '');
  const stored = await pool.query('SELECT first_name, last_name, phone, email, address, amount_eur, status FROM bookings WHERE id = $1', [payload.booking.id]);
  assert.equal(stored.rowCount, 1); assert.equal(stored.rows[0].first_name, 'Non renseigné');
  assert.equal(stored.rows[0].last_name, 'Non renseigné'); assert.equal(stored.rows[0].phone, 'Non renseigné');
  assert.equal(stored.rows[0].email, ''); assert.equal(stored.rows[0].address, 'Adresse hors zone');
  assert.equal(Number(stored.rows[0].amount_eur), 80); assert.equal(stored.rows[0].status, 'pending');
});

test('admin can confirm a booking and queue one customer confirmation email', async () => {
  const endpoint = baseUrl + '/api/admin/bookings/' + encodeURIComponent(firstBookingId) + '/confirm';
  const headers = { 'x-admin-key': adminKey };
  const response = await fetch(endpoint, { method: 'POST', headers });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.ok(['pending', 'sending', 'sent', 'failed'].includes(payload.emailStatus));
  const confirmation = await pool.query(
    'SELECT recipient, subject, html_body FROM email_outbox WHERE booking_id = $1 AND dedupe_key = $2',
    [firstBookingId, 'booking:' + firstBookingId + ':confirmed-customer']
  );
  assert.equal(confirmation.rowCount, 1);
  assert.equal(confirmation.rows[0].recipient, 'client@example.test');
  assert.match(confirmation.rows[0].subject, /rendez-vous est confirmé/i);
  assert.match(confirmation.rows[0].html_body, /RENDEZ-VOUS CONFIRMÉ/);
  assert.match(confirmation.rows[0].html_body, /80 €/);
  const duplicate = await fetch(endpoint, { method: 'POST', headers });
  assert.equal(duplicate.status, 409);
});

test('manual payment requires customer agreement and records itemized receipt details', async () => {
  const endpoint = baseUrl + '/api/admin/bookings/' + encodeURIComponent(firstBookingId) + '/payment';
  const headers = { 'x-admin-key': adminKey, 'content-type': 'application/json' };
  const missingAgreement = await fetch(endpoint, { method: 'POST', headers,
    body: JSON.stringify({ service: 'Essentielle', paymentMethod: 'cash', addons: [] }) });
  assert.equal(missingAgreement.status, 400);
  assert.match((await missingAgreement.json()).error, /accepté|accept/i);
  const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({
    service: 'Essentielle', paymentMethod: 'cash', customerAgreed: true,
    addons: [{ name: 'Poils d’animaux', amount: 20 }, { name: 'Traitement des taches', amount: 15 }]
  }) });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.totalAmount, 115);
  assert.equal(payload.paymentMethod, 'cash');
  const stored = await pool.query('SELECT status, amount_eur, payment_method, payment_items, payment_agreed_at, paid_at FROM bookings WHERE id = $1', [firstBookingId]);
  assert.equal(stored.rows[0].status, 'confirmed');
  assert.equal(Number(stored.rows[0].amount_eur), 115);
  assert.equal(stored.rows[0].payment_method, 'cash');
  assert.equal(stored.rows[0].payment_items.length, 3);
  assert.ok(stored.rows[0].payment_agreed_at);
  assert.ok(stored.rows[0].paid_at);
  const receipt = await pool.query('SELECT recipient, subject, html_body FROM email_outbox WHERE booking_id = $1 AND dedupe_key = $2',
    [firstBookingId, 'booking:' + firstBookingId + ':receipt']);
  assert.equal(receipt.rowCount, 1);
  assert.equal(receipt.rows[0].recipient, 'client@example.test');
  assert.match(receipt.rows[0].subject, /reçu/i);
  assert.match(receipt.rows[0].html_body, /Poils d’animaux/);
  assert.match(receipt.rows[0].html_body, /115 €/);
});

test('admin can permanently delete a booking and unauthenticated deletion is rejected', async () => {
  const endpoint = baseUrl + '/api/admin/bookings/' + encodeURIComponent(firstBookingId);
  const denied = await fetch(endpoint, { method: 'DELETE' });
  assert.equal(denied.status, 401);
  const response = await fetch(endpoint, { method: 'DELETE', headers: { 'x-admin-key': adminKey } });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.deepEqual(payload, { ok: true, deleted: true });
  const stored = await pool.query('SELECT id FROM bookings WHERE id = $1', [firstBookingId]);
  assert.equal(stored.rowCount, 0);
  const outbox = await pool.query('SELECT booking_id FROM email_outbox WHERE dedupe_key LIKE $1', ['booking:' + firstBookingId + ':%']);
  assert.ok(outbox.rows.every(row => row.booking_id === null));
});