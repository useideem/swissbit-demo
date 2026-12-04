/**
 * register.js -- Registration: type a user in, save them to the user
 * database, write their number onto a FIDO key, and hand that number to the
 * demo on their own phone
 *
 * The operator types first name, last name, phone, email and company and
 * presses Register. The record is saved to the user API (see saveAttendee for
 * what the API keeps), and the page shows what the database now holds.
 * Enroll FIDO Key then writes the phone number, as bare digits, onto the
 * inserted key as a discoverable credential (key-enroll.js: the measured
 * create the key tester defaults to), and only then does a QR code appear,
 * pointing at the demo with ?userid=<digits>. The user scans that with their
 * phone, lands on the LOGIN screen with the number in the User ID field,
 * presses Log In, and the get reads the number back off the key: ZSM +
 * Passkeys+ enrollment and the number check follow.
 *
 * THE WRITES are the registration (to the user database) and the credential
 * (to the key).
 */

import { enrollKey, shareEnrollment, detectBrowser, ERROR_HINTS } from './key-enroll.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The Ideem user API, reached through the proxy this site runs at /db.
 * dev-server.mjs and api/db.js both forward to it.
 */
const DB_BASE = './db';

/**
 * How long a read of the user database may take before the page gives up on
 * it (the by-phone check and read-back behind Register). A write gets
 * WRITE_TIMEOUT_MS, longer, and cutting one short cannot leave a duplicate
 * behind: the retry finds a record the timed-out create did make by phone
 * number and updates it (saveAttendee).
 */
export const DB_TIMEOUT_MS = 6000;
export const WRITE_TIMEOUT_MS = 15000;

/**
 * Where the QR code sends the user's phone. A phone cannot reach this
 * computer's localhost, so a page served from there points at the deployment
 * instead; the credential written here is bound to this hostname, though, so
 * showQr warns when the two differ.
 */
const PUBLIC_DEMO_ORIGIN = 'https://swissbit-ideem.vercel.app';
const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** E.164 allows 15 digits; 7 is the shortest number worth accepting. */
const MIN_DIGITS = 7;
const MAX_DIGITS = 15;

/** Enough of an email check to catch a typo, no more. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// Pure helpers (exported for the test harness)
// ---------------------------------------------------------------------------

/**
 * The signal a database call runs under: fires at `timeoutMs`, or sooner
 * when the caller's own signal does. fetch then rejects with a TimeoutError
 * or an AbortError.
 */
export function dbSignal(signal = null, timeoutMs = DB_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Words a failed database call for the flash: the timeout by its length, the rest as thrown. */
export function describeDbError(err, timeoutMs = DB_TIMEOUT_MS) {
  if (err?.name === 'TimeoutError') return `no answer within ${Math.round(timeoutMs / 1000)} seconds`;
  if (err?.name === 'AbortError') return 'cancelled';
  return err?.message || String(err);
}

/**
 * Bare digits of a phone number, the form the key, the database and the
 * ?userid= parameter all use. The US trunk prefix on an 11-digit number is
 * dropped, the same rule as phoneDigits in app.js. The record the API
 * returns may carry dashes (the owner's test user is "512-555-1234"), so
 * this runs on everything before it is handed on.
 */
export function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/** "(913) 555-1234" for a ten-digit number; anything else as it came. */
export function formatPhone(value) {
  const text = String(value || '');
  const digits = normalizePhone(text);
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : text;
}

/**
 * The URL the user's phone opens once the key is enrolled: the demo with the
 * number in the User ID field. app.js reads ?userid= on load, so the phone
 * takes the login path and reads the number back off the key.
 */
export function registerUrl(phone, origin, hostname) {
  const base = LOCAL_HOSTNAMES.includes(hostname) ? PUBLIC_DEMO_ORIGIN : origin;
  return `${base}/?userid=${encodeURIComponent(phone)}`;
}

/** First and last name from a record, or a placeholder when both are blank. */
export function attendeeName(record) {
  return [record?.firstName, record?.lastName].map(s => String(s || '').trim()).filter(Boolean).join(' ') || 'Unnamed user';
}

/**
 * Looks a user up by phone number. The API matches the stored string exactly
 * and answers with an array, so bare digits in, first element out (the /db
 * proxy falls back to a digit match when the exact one finds nothing).
 *
 * Gives up after DB_TIMEOUT_MS (a TimeoutError), or when `signal` fires.
 *
 * @returns {Promise<object|null>} The record, or null when there is none.
 */
export async function findUserByPhone(phone, fetchImpl = fetch, { signal = null } = {}) {
  const res = await fetchImpl(`${DB_BASE}/users/phone/${encodeURIComponent(phone)}`, { cache: 'no-store', signal: dbSignal(signal) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`lookup returned ${res.status}`);
  const body = await res.json();
  return Array.isArray(body) ? body[0] ?? null : body;
}

/** What the record carries about where it came from; the API does keep this field. */
function registrationNote() {
  return `Registered ${new Date().toISOString().slice(0, 10)}`;
}

/**
 * Checks the registration form. Returns { record } with the names and the
 * company trimmed, the phone as bare digits and a null email or company
 * when none was given, or { error } with one line to show.
 */
export function validateAttendee({ firstName, lastName, phone, email, company }) {
  const first = String(firstName || '').trim();
  const last = String(lastName || '').trim();
  const digits = normalizePhone(phone);
  const mail = String(email || '').trim();
  const firm = String(company || '').trim();
  if (!first || !last) return { error: 'First and last name are both needed.' };
  if (!digits) return { error: 'A phone number is needed; it becomes the User ID.' };
  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) {
    return { error: `That phone number has ${digits.length} digits; it needs ${MIN_DIGITS} to ${MAX_DIGITS}.` };
  }
  if (mail && !EMAIL_PATTERN.test(mail)) return { error: 'That email address does not look right.' };
  return { record: { firstName: first, lastName: last, phone: digits, email: mail || null, company: firm || null } };
}

/**
 * Saves the user to the user database (docs/user-api.md):
 *
 *   PUT /users/:id   when the phone number is already in the database: an
 *                    update keeping that record's photo, rather than a
 *                    duplicate, which the API would allow.
 *   POST /users      otherwise, a new record.
 *
 * email and Company (the API's spelling) go in both bodies; the API keeps
 * them on a POST and ignores them on a PUT, and no read returns them. A PUT
 * body never carries a balance: the API answers 400 to one that does. The
 * POST sends a balance of 0, which the API accepts; this app keeps no
 * points.
 *
 * Nothing here waits forever: the reads give up at DB_TIMEOUT_MS and the
 * write at WRITE_TIMEOUT_MS. A create cut short may still have landed, which
 * is why the retry's by-phone check runs first and turns such a create into
 * an update.
 *
 * @returns {Promise<{ how: 'update'|'create', record: object }>}
 */
export async function saveAttendee({ firstName, lastName, phone, email, company }, fetchImpl = fetch) {
  const fields = { firstName, lastName, phone, email, Company: company ?? null };
  const existing = await findUserByPhone(phone, fetchImpl);
  const body = { ...fields, photo: existing?.photo ?? null, customAttrib: registrationNote() };
  const res = await fetchImpl(existing ? `${DB_BASE}/users/${existing.userId}` : `${DB_BASE}/users`, {
    method: existing ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: dbSignal(null, WRITE_TIMEOUT_MS),
    body: JSON.stringify(existing ? body : { ...body, balance: 0 })
  });
  if (!res.ok) throw new Error(`${existing ? 'update' : 'create'} returned ${res.status}`);

  // What the database holds now, read the way the demo will read it
  const record = (await findUserByPhone(phone, fetchImpl)) ?? { ...fields };
  return { how: existing ? 'update' : 'create', record };
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const $ = id => document.getElementById(id);

let flashTimer;
let currentAttendee = null;  // { phone, firstName, lastName, displayName } the key step is for

function showFlash(message, state, duration = 6000) {
  const el = $('flash-status');
  clearTimeout(flashTimer);
  el.textContent = message;
  el.className = 'flash ' + state;
  if (duration) {
    flashTimer = setTimeout(() => { el.textContent = ''; el.className = 'flash'; }, duration);
  }
}

function clearFlash() {
  clearTimeout(flashTimer);
  $('flash-status').textContent = '';
  $('flash-status').className = 'flash';
}

/** Register on the form: check it, save it, then offer the key step. */
async function registerAttendee() {
  const checked = validateAttendee({
    firstName: $('first-name').value,
    lastName: $('last-name').value,
    phone: $('phone').value,
    email: $('email').value,
    company: $('company').value
  });
  if (checked.error) {
    showFlash(checked.error, 'failure');
    return;
  }

  const btn = $('register-btn');
  btn.classList.add('loading');
  btn.disabled = true;
  showFlash(`Registering ${attendeeName(checked.record)}...`, 'info', 0);
  let saved;
  try {
    saved = await saveAttendee(checked.record);
  } catch (err) {
    showFlash(`The user database did not take the registration (${describeDbError(err, WRITE_TIMEOUT_MS)}). Check the details and press Register again.`, 'failure', 0);
    return;
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
  }

  $('form-section').hidden = true;
  // What was typed, under what the database now holds. The email and company
  // stay on screen whatever the API kept: a create stores them, an update of
  // a record the phone number already had does not, and the note says which.
  const record = {
    ...checked.record,
    ...saved.record,
    email: saved.record?.email || checked.record.email,
    company: saved.record?.Company || checked.record.company
  };
  showFlash(`Registered ${attendeeName(record)}`, 'success');
  const note = saved.how === 'update'
    ? 'This phone number was already in the user database, so that record was updated with the name; the database keeps email and company only on a record it creates.'
    : '';
  showAttendee(record, note);
}

/**
 * Points the footer's Login link at the demo with this number in the User ID
 * box (app.js reads ?userid= on load), or at the bare page when there is none.
 * Relative, so it stays on this origin, where the key was just written.
 */
function setLoginLink(phone) {
  $('login-link').href = phone ? `./index.html?userid=${encodeURIComponent(phone)}` : './index.html';
}

/** Fills the details section and, when the record has a number, offers the key step. */
function showAttendee(record, note = '') {
  $('attendee-name').textContent = attendeeName(record);
  $('attendee-phone').textContent = record.phone ? formatPhone(record.phone) : 'not on record';
  $('attendee-email').textContent = record.email || 'not on record';
  $('attendee-company').textContent = record.Company || record.company || 'not on record';
  $('attendee-section').hidden = false;
  $('again-section').hidden = false;

  const phone = normalizePhone(record.phone);
  setLoginLink(phone);
  if (!phone) {
    note = 'This record has no phone number, so there is nothing to put on a key. Register the user again with one.';
  }
  $('attendee-note').textContent = note;
  $('attendee-note').hidden = !note;
  if (!phone) return;

  currentAttendee = {
    phone,
    firstName: String(record.firstName || '').trim(),
    lastName: String(record.lastName || '').trim(),
    displayName: attendeeName(record)
  };
  $('enroll-warnings').replaceChildren();
  $('enroll-key-btn').textContent = 'Enroll FIDO Key';
  $('enroll-section').hidden = false;
  $('qr-section').hidden = true;   // only once the number is on a key
  $('enroll-section').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * Enroll FIDO Key: the key-enroll.js create for the user on screen, then the
 * warnings the key earned and, since the record is already in the database,
 * the hand-off code.
 */
async function enrollAttendeeKey() {
  if (!currentAttendee) return;
  const { phone, displayName, firstName, lastName } = currentAttendee;

  const btn = $('enroll-key-btn');
  btn.classList.add('loading');
  btn.disabled = true;
  $('enroll-warnings').replaceChildren();
  $('qr-section').hidden = true;
  showFlash('Insert the FIDO Key and touch it...', 'info', 0);

  let result;
  try {
    result = await enrollKey({ phone, displayName, firstName, lastName });
  } catch (err) {
    const hint = ERROR_HINTS[err.name] ? ` ${ERROR_HINTS[err.name]}` : '';
    showFlash(`${err.name}: ${err.message}${hint}`, 'failure', 12000);
    return;
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
  }

  shareEnrollment(result.entry, result.rpId);
  $('enroll-warnings').replaceChildren(...result.warnings.map(text => {
    const p = document.createElement('p');
    p.className = 'en-warning';
    p.textContent = text;
    return p;
  }));
  btn.textContent = 'Enroll another FIDO Key';
  showFlash(result.ok ? `FIDO key enrolled for ${displayName}` : 'Key enrolled, but check the warnings', result.ok ? 'success' : 'failure');
  await showQr(phone);
}

/**
 * Draws the scan-to-open code. The generator is vendored and loaded on
 * demand, so if it is missing the link is still shown.
 */
async function showQr(phone) {
  const url = registerUrl(phone, location.origin, location.hostname);
  $('qr-link').textContent = url;
  $('qr-link').href = url;

  // A credential is bound to the RP ID it was created under, so a key enrolled
  // on localhost is useless to the deployment the QR opens. Say so here rather
  // than let it surface as a key that mysteriously will not work.
  const sameOrigin = url.startsWith(location.origin + '/');
  $('qr-note').textContent = sameOrigin ? '' :
    `This page is running on ${location.origin}, so the credential just written belongs to ${location.hostname}. `
    + 'The QR opens the deployment instead, where that credential does not exist. Register from the deployment itself for a key the scanned page can use.';
  $('qr-note').hidden = sameOrigin;

  try {
    const { qrcode } = await import('./vendor/qrcode-generator/dist/qrcode.mjs');
    const qr = qrcode(0, 'M');    // 0: smallest version the data fits in
    qr.addData(url);
    qr.make();
    // Geometry only; nothing from the record reaches the markup.
    $('qr-code').innerHTML = qr.createSvgTag({ cellSize: 8, margin: 8 * 4, scalable: true });
    $('qr-code').hidden = false;
  } catch (err) {
    console.error('[register] QR generator failed:', err);
    $('qr-code').replaceChildren();
    $('qr-code').hidden = true;
  }

  $('qr-section').hidden = false;
  $('qr-section').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** Back to an empty form, ready for the next user. */
function resetPage() {
  currentAttendee = null;
  setLoginLink(null);
  clearFlash();
  $('register-form').reset();
  $('form-section').hidden = false;
  $('attendee-section').hidden = true;
  $('attendee-note').hidden = true;
  $('enroll-section').hidden = true;
  $('enroll-warnings').replaceChildren();
  $('qr-section').hidden = true;
  $('qr-code').replaceChildren();
  $('again-section').hidden = true;
  $('first-name').focus();
}

/** Names the browser in the footer and warns in desktop Chrome. */
async function showBrowserInfo() {
  const { label, chromium, desktop } = await detectBrowser();
  $('browser-info').textContent = `Browser: ${label}`;
  $('chrome-warning').hidden = !(chromium && desktop);
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {
  $('register-form').addEventListener('submit', event => {
    event.preventDefault();
    registerAttendee();
  });

  // Show the number the way it will be stored: digits only
  $('phone').addEventListener('blur', () => {
    const digits = normalizePhone($('phone').value);
    if (digits) $('phone').value = digits;
  });

  $('enroll-key-btn').addEventListener('click', () => enrollAttendeeKey());
  if (!window.PublicKeyCredential) {
    $('enroll-key-btn').disabled = true;
    $('enroll-key-btn').textContent = 'This browser has no WebAuthn support';
  }

  $('register-another-btn').addEventListener('click', () => resetPage());

  showBrowserInfo();
  $('first-name').focus();
});
