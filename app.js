/**
 * app.js -- Demo Orchestration & UI
 *
 * This is the application glue layer. It imports the two integration
 * modules (ishield.js and umfa.js) and wires them to the UI.
 *
 * A partner integrating iShield + Passkeys+ into their own app would
 * primarily study ishield.js and umfa.js. This file is demo-specific
 * and handles screens, flash messages, popups, and event listeners.
 *
 * FLOW:
 *   1. Log In        -- on a bound device authenticate() with Passkeys+, no
 *                       key and no dialog; on an unbound device (a user
 *                       arriving from the registration QR) a dialog naming
 *                       the four steps, the USB key touch, whose User ID must
 *                       match the box, a second dialog handing over to the
 *                       passkey, enroll() with Passkeys+, then the simulated
 *                       SNA number check (sna.js) and its four indicators:
 *                       USB Key, Phone# Verified, Device Bound, Passkey.
 *                       A key that does not answer (a password manager in
 *                       front of the prompt, a cancel) asks whether to go
 *                       on without it: yes goes straight to the passkey and
 *                       the USB Key pill reads false
 *   2. Actions       -- Make a Payment and Change Settings, each behind a
 *                       step-up authenticate(), and under them the panel
 *                       showing what the last ZSM + Passkeys+ ceremony proved
 *                       and whether the server validated its token. A login
 *                       lasts 36 hours: a return within them lands here, no
 *                       prompt
 *   3. Suspend       -- flag device as suspended, require the USB key to
 *                       reactivate (the button is hidden; the code stays)
 *
 * There is no New or Passkeys toggle (removed 2026-10-14): the device's own
 * state picks the ceremony, Passkeys+ is always part of it, and the User ID
 * can be changed until the login completes.
 *
 * NOTE: state.js is loaded as a classic script (non-module) so that the
 * State class is available as a global. The stateChange custom events it
 * dispatches are available but unused in this demo.
 */

import {
  getLocalEnrollmentMarker,
  ENROLLMENT_MARKER_PREFIX,
  isSuspended,
  setSuspended,
  webauthnAuthenticate
} from './ishield.js';

import {
  initializeZSMClient,
  checkAllEnrollment,
  enroll,
  authenticate,
  resetClient,
  getLastVerification
} from './umfa.js';

import {
  verifyNumber,
  isNumberVerified,
  setNumberVerified,
  getNumberVerification,
  SNA_STEPS,
  SNA_SCENARIOS
} from './sna.js';

// ---------------------------------------------------------------------------
// Shared UI helpers
// ---------------------------------------------------------------------------

function showFlash(elementId, message, state, duration = 3000) {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.textContent = message;
  el.className = 'flash ' + state;
  setTimeout(() => { el.textContent = ''; el.className = 'flash'; }, duration);
}

function getUsername() {
  return document.getElementById('username')?.value?.trim().toLowerCase() || '';
}

/**
 * Digits of a phone-shaped User ID, with the US trunk prefix dropped, so
 * "1 (913) 555-1235" and "9135551235" read as the same number. This is the
 * same rule normalizePhone in register.js applies before putting the number on
 * the key, which is what makes the two comparable.
 */
function phoneDigits(value) {
  const digits = value.replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/**
 * Reconciles the User ID on screen with the identity the key just proved.
 * The key is the authority: it hands back the user handle stored in the
 * credential, and the screen has to agree with it.
 *
 * Returns null when they are different people, or when the key returned no
 * handle at all (then nothing vouches for the typed value); the caller stops
 * either way, and keyMismatchMessage says which it was. Otherwise it returns
 * the key's own spelling and writes it into the field, so after a successful
 * touch the User ID on screen IS the credential on the key.
 */
function reconcileUserId(typed, fromKey) {
  if (!fromKey) return null;
  if (typed !== fromKey && (!phoneDigits(typed) || phoneDigits(typed) !== phoneDigits(fromKey))) {
    return null;
  }
  document.getElementById('username').value = fromKey;
  localStorage.setItem('username', fromKey);
  return fromKey;
}

/** The flash for a reconcileUserId that returned null. */
function keyMismatchMessage(typed, fromKey) {
  return fromKey
    ? `This key belongs to "${fromKey}", but the User ID box says "${typed}". Enter the ID that matches the key, or use that person's key.`
    : 'This key carries no User ID. Enroll it on the registration page first.';
}

// ---------------------------------------------------------------------------
// Confirmation Popup helpers
// ---------------------------------------------------------------------------
let popupResolve = null;
let popupPreviousFocus = null;

function showPopup(message) {
  return new Promise((resolve) => {
    popupPreviousFocus = document.activeElement;
    document.getElementById('popup-message').textContent = message;
    const popup = document.getElementById('confirm-popup');
    popup.style.display = 'flex';
    popupResolve = resolve;
    document.getElementById('popup-continue').focus();
    document.addEventListener('keydown', popupKeyHandler);
  });
}

function popupKeyHandler(e) {
  if (e.key === 'Escape') {
    hidePopup('cancel');
    return;
  }
  if (e.key === 'Tab') {
    const cancelBtn = document.getElementById('popup-cancel');
    const continueBtn = document.getElementById('popup-continue');
    if (e.shiftKey && document.activeElement === cancelBtn) {
      e.preventDefault();
      continueBtn.focus();
    } else if (!e.shiftKey && document.activeElement === continueBtn) {
      e.preventDefault();
      cancelBtn.focus();
    }
  }
}

function hidePopup(action) {
  document.removeEventListener('keydown', popupKeyHandler);
  document.getElementById('confirm-popup').style.display = 'none';
  if (popupPreviousFocus) {
    popupPreviousFocus.focus();
    popupPreviousFocus = null;
  }
  if (popupResolve) {
    popupResolve(action);
    popupResolve = null;
  }
}

// ---------------------------------------------------------------------------
// Guide dialog -- the one-button dialog in front of a ceremony: what Log In
// is about to do on a phone that is not bound yet, and the handoff from
// the USB key to the passkey. The tap on its button is also the user gesture
// the WebAuthn prompt that follows needs. Resolves 'ok' for the button and
// 'cancel' for Escape; there is no cancel button (the owner's wording,
// 2026-10-14).
// ---------------------------------------------------------------------------

/** The dialog in front of a first Log In: the four steps, then Start. */
const ONBOARDING_GUIDE = {
  title: "Let's get your phone ready.",
  lead: 'We are going to do 4 things',
  steps: [
    'Verify your FIDO USB Key',
    'Create a mobile device Passkey',
    'Cryptographically bind device',
    'Verify phone number with carrier API'
  ],
  note: 'Start with the USB FIDO Key',
  button: 'Start'
};

/**
 * The handoff once the key has answered: the key is verified, the passkey
 * is next. On a device bound without a passkey (no key touch) the same
 * dialog appears without the first line.
 */
const PASSKEY_GUIDE = {
  title: "Now let's get your mobile device Passkey enrolled",
  button: 'Continue'
};

const KEY_VERIFIED_GUIDE = {
  ...PASSKEY_GUIDE,
  title: 'Your USB FIDO Key is now verified!',
  lead: PASSKEY_GUIDE.title
};

/**
 * The same two dialogs for a number whose passkey Ideem's server already
 * holds (since 2026-12-04: the first Log In after Reset Device, which
 * replays the key and the number check). The SDK verifies that passkey
 * and binds this device to it rather than creating a second one.
 */
const REBIND_ONBOARDING_GUIDE = {
  ...ONBOARDING_GUIDE,
  steps: ONBOARDING_GUIDE.steps.map((s) => s === 'Create a mobile device Passkey' ? 'Verify your mobile device Passkey' : s)
};

const REBIND_KEY_VERIFIED_GUIDE = {
  ...KEY_VERIFIED_GUIDE,
  lead: "Now let's verify your mobile device Passkey"
};

/**
 * The key did not answer (since 2026-10-19, the owner's request for the
 * conference: a password manager stepping in front of the security-key
 * prompt and answering with a passkey, a cancelled sheet, or a key that
 * holds nothing for this site). The attendee chooses: on without the key,
 * which is the passkey and the number check as usual with the USB Key pill
 * red; or the key again. The tap on either button is the user gesture the
 * next WebAuthn prompt needs. keySkipGuide words the lead for the failure.
 */
const KEY_SKIP_GUIDE = {
  title: "The USB FIDO Key didn't answer",
  button: 'Continue without the USB Key',
  alt: 'Try the key again'
};

/** KEY_SKIP_GUIDE with its lead worded for the failure the key get returned. */
function keySkipGuide(error) {
  const name = error?.name || '';
  const message = error?.message || '';
  const what = /platform passkey/.test(message)
    ? 'A passkey answered instead of the key. A password manager may be stepping in front of the security-key prompt.'
    : name === 'NotAllowedError'
      ? 'The prompt was cancelled or timed out, or this key holds nothing for this site.'
      : message || 'The key could not be read.';
  return {
    ...KEY_SKIP_GUIDE,
    lead: `${what} You can go on without it: the passkey and the number check still run, and the USB Key indicator will show it was skipped.`
  };
}

let guideResolve = null;
let guidePreviousFocus = null;

function showGuide({ title, lead = '', steps = [], note = '', button = 'Continue', alt = '' }) {
  return new Promise((resolve) => {
    const $ = (id) => document.getElementById(id);
    guidePreviousFocus = document.activeElement;
    $('guide-title').textContent = title;
    $('guide-lead').textContent = lead;
    $('guide-lead').hidden = !lead;
    const list = $('guide-steps');
    list.replaceChildren(...steps.map((text) => {
      const item = document.createElement('li');
      item.textContent = text;
      return item;
    }));
    list.hidden = steps.length === 0;
    $('guide-note').textContent = note;
    $('guide-note').hidden = !note;
    $('guide-start').textContent = button;
    $('guide-alt').textContent = alt;
    $('guide-alt').hidden = !alt;
    $('guide-popup').style.display = 'flex';
    guideResolve = resolve;
    $('guide-start').focus();
    document.addEventListener('keydown', guideKeyHandler);
  });
}

function guideKeyHandler(e) {
  if (e.key === 'Escape') {
    hideGuide('cancel');
  } else if (e.key === 'Tab') {
    // Focus stays inside the dialog: on the one button, or between the two
    e.preventDefault();
    const start = document.getElementById('guide-start');
    const alt = document.getElementById('guide-alt');
    (document.activeElement === start && !alt.hidden ? alt : start).focus();
  }
}

function hideGuide(action) {
  document.removeEventListener('keydown', guideKeyHandler);
  document.getElementById('guide-popup').style.display = 'none';
  if (guidePreviousFocus) {
    guidePreviousFocus.focus();
    guidePreviousFocus = null;
  }
  const resolve = guideResolve;
  guideResolve = null;
  if (resolve) resolve(action);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const STATE = new State({
  loginID: null
});

// ---------------------------------------------------------------------------
// Protected actions -- each runs the Passkeys+ step-up (authenticate) and,
// once it passes, says the action was approved. Nothing is sent anywhere:
// the step-up is what the demo shows. Another action is one entry here and
// a button with the same data-action in index.html.
// ---------------------------------------------------------------------------
const PROTECTED_ACTIONS = {
  'make-payment': { label: 'Make a Payment', approved: 'Payment approved' },
  'change-settings': { label: 'Change Settings', approved: 'Settings change approved' }
};

// ---------------------------------------------------------------------------
// Verification panel -- under the actions, what the last ZSM + Passkeys+
// ceremony on this page proved: the passkey, the ZSM device binding, the
// server's validation of the token, and the WebAuthn fields behind it.
// umfa.js records the details (getLastVerification); this page names the
// step that ran the ceremony (noteVerification) and draws them
// (renderVerification).
// ---------------------------------------------------------------------------

/** { label, ...getLastVerification() } once a ceremony has succeeded on this page, else null. */
let lastCheck = null;

/** Keeps the ceremony that just succeeded under the name of the step that ran it. */
function noteVerification(label) {
  const verification = getLastVerification();
  lastCheck = verification ? { label, ...verification } : null;
}

const verifyTimeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

/** One row of the panel: its value, and 'ok', 'bad' or 'muted' for the colour. */
function setVerifyRow(id, text, state) {
  const row = document.getElementById(id);
  if (!row) return;
  row.hidden = text == null || text === '';
  const value = row.querySelector('dd');
  value.textContent = text ?? '';
  value.className = state ? `verify-${state}` : '';
}

/**
 * Draws the panel for `user`. The passkey and binding rows come from the SDK
 * (`states`, as refreshPills returns them, or read here when not given); the
 * rest from lastCheck, which is empty after a session restored on load until
 * the next action runs a step-up.
 */
async function renderVerification(user, states = null) {
  if (!document.getElementById('verification')) return;
  const { hasZSM = false, hasPasskey = false } = states ?? await enrollmentStates(user);
  const check = lastCheck && lastCheck.user === user ? lastCheck : null;
  const validation = check?.validation;

  setVerifyRow('verify-passkey',
    hasPasskey ? (check?.passkey ? 'Verified' : 'Enrolled') : 'Not enrolled',
    hasPasskey ? 'ok' : 'bad');
  setVerifyRow('verify-binding', hasZSM ? 'Bound to this device' : 'Not bound', hasZSM ? 'ok' : 'bad');
  setVerifyRow('verify-server',
    !validation ? 'Not checked yet on this visit'
      : validation.ok ? `Token validated (HTTP ${validation.status}${validation.jwt ? ', JWT issued' : ''})`
      : `Not validated (${validation.status ? `HTTP ${validation.status}` : validation.error || 'no answer'})`,
    !validation ? 'muted' : validation.ok ? 'ok' : 'bad');
  setVerifyRow('verify-last',
    check ? `${check.label}, ${verifyTimeFormat.format(new Date(check.at))}` : 'Tap an action to verify',
    check ? '' : 'muted');

  // The WebAuthn fields, folded away; only what the ceremony returned
  document.getElementById('verify-details').hidden = !check;
  setVerifyRow('verify-type', check?.clientData?.type);
  setVerifyRow('verify-challenge', check?.clientData?.challenge);
  setVerifyRow('verify-origin', check?.clientData?.origin);
  setVerifyRow('verify-credential', check?.credentialId);
  setVerifyRow('verify-hash', check?.challengeHash);
  setVerifyRow('verify-signature', check?.signature);
}

/** Whether the SDK holds a ZSM credential and a passkey for `user`. */
async function enrollmentStates(user) {
  let hasZSM = false;
  let hasPasskey = false;
  if (user) {
    try {
      await initializeZSMClient(user);
      const status = await checkAllEnrollment(user);
      if (status && !(status instanceof Error)) {
        hasZSM = status.hasZSMCred === true || !!status.zsmCredID;
        hasPasskey = status.hasRemotePasskey === true;
      }
    } catch (_) {}
  }
  return { hasZSM, hasPasskey };
}

/** (913) 555-1235 for a ten-digit number; anything else as stored. */
function formatPhone(value) {
  const text = String(value || '');
  const digits = phoneDigits(text);
  return digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : text;
}

// ---------------------------------------------------------------------------
// SNA — simulated Silent Network Authentication (sna.js)
//
// Runs once per device for a User ID: after the ZSM enrollment on an unbound
// device, or on the first login of a device bound before this existed, and
// always before the first ACTIONS screen. An attendee binding a phone sees
// the iShield touch, the passkey enrollment, the number check, then the four
// indicators. The marker sna.js leaves is what later logins check, so a
// cancelled check is asked for again next time and nothing else is lost.
// ---------------------------------------------------------------------------
const SNA_SCENARIO_KEY = 'snaScenario';

/** What the screen says when a scenario fails, by the reason sna.js gives. */
const SNA_FAILURE_MESSAGES = {
  no_match: 'Your network says this number is not on this device.',
  network_unsupported: 'Your network could not verify the number silently. Turn on cellular data and try again.'
};

/**
 * The indicator rows, in order, with what each reads when lit and when not:
 * true/false, as the status pills. The USB Key row also reads 'unknown' when
 * this device never wrote a key marker (the marker is per device, so its
 * absence proves nothing), and false when the marker says the key did not
 * vouch here: skipped, or stood in for by the passkey (since 2026-12-04;
 * before, it read 'unknown' for both while the pill already said false).
 */
const SNA_INDICATORS = [
  { id: 'ishield', on: 'true', off: 'false', unknown: 'unknown' },
  { id: 'number', on: 'true', off: 'false' },
  { id: 'device', on: 'true', off: 'false' },
  { id: 'passkey', on: 'true', off: 'false' }
];

let snaResolve = null;     // settles the ensureNumberVerified() promise
let snaAbort = null;       // cancels a check in progress
let snaStepRows = [];      // one row per SNA_STEPS entry, for the step list

/** Presenter-only: the ?sna= scenario, consumed by the one run that reads it. */
function takeSnaScenario() {
  const scenario = sessionStorage.getItem(SNA_SCENARIO_KEY);
  sessionStorage.removeItem(SNA_SCENARIO_KEY);
  return SNA_SCENARIOS.includes(scenario) ? scenario : 'success';
}

/**
 * The gate every login path passes before STATE.loginID is set. Resolves
 * true at once when this device already verified the user's number;
 * otherwise puts the SNA screen up and resolves true after a successful
 * check and Continue. Nothing resolves it false since the Cancel button went
 * (2026-10-14); the callers still handle false, through finishSna(false).
 */
function ensureNumberVerified(user) {
  if (isNumberVerified(user)) return Promise.resolve(true);
  return new Promise((resolve) => {
    snaResolve = resolve;
    renderSna({ user, phase: 'ready' });
    showScreen('SNA');
    refreshPills(user);  // the enroll has just run; the pills under the card should say so
  });
}

function finishSna(verified) {
  if (snaAbort) {
    snaAbort.abort();
    snaAbort = null;
  }
  const resolve = snaResolve;
  snaResolve = null;
  if (resolve) resolve(verified);
}

/** "Verify my number": plays the simulation and records a match. */
async function runSnaCheck() {
  const user = getUsername();
  if (!user || !snaResolve || snaAbort) return;
  renderSna({ user, phase: 'running' });
  snaAbort = new AbortController();
  try {
    const result = await verifyNumber(user, {
      scenario: takeSnaScenario(),
      signal: snaAbort.signal,
      onStep: renderSnaStep
    });
    if (result.match) {
      setNumberVerified(user, result);
      await refreshPills(user);  // Phone# Verified turns true under the card as well
      await renderSna({ user, phase: 'verified' });
    } else {
      renderSna({ user, phase: 'failed', message: SNA_FAILURE_MESSAGES[result.reason] || 'Number not verified.' });
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('[sna] check failed:', err);
    renderSna({ user, phase: 'failed', message: 'Verification failed. Try again.' });
  } finally {
    snaAbort = null;
  }
}

/**
 * Draws the SNA screen for a phase: 'ready' (the invitation), 'running'
 * (the steps playing), 'verified' (steps done, indicators in, Continue) or
 * 'failed' (the failed step stays red, Try again).
 */
async function renderSna({ user, phase, message = '' }) {
  const $ = (id) => document.getElementById(id);
  const verified = phase === 'verified';
  const failed = phase === 'failed';

  $('sna-number').textContent = formatPhone(user);
  $('sna-title').textContent = verified ? 'Number verified' : 'Verify phone number with telco carrier';
  // Nothing under the title before the check (the owner dropped that
  // sentence on 2026-10-14); a line while it runs and once it is done.
  const subtitle =
    verified ? 'Your mobile number was verified silently over your network.' :
    phase === 'running' ? 'This takes a few seconds and needs nothing from you.' : '';
  $('sna-subtitle').textContent = subtitle;
  $('sna-subtitle').hidden = !subtitle;

  if (phase === 'ready' || phase === 'running') buildSnaSteps();
  $('sna-steps').hidden = phase === 'ready';

  const status = $('sna-status');
  status.textContent = verified ? `${formatPhone(user)} Verified` : message;
  status.className = 'flash' + (verified ? ' success' : failed ? ' failure' : '');

  const verify = $('sna-verify');
  verify.hidden = !(phase === 'ready' || failed);
  verify.textContent = failed ? 'Try again' : 'Verify my number';
  $('sna-continue').hidden = !verified;

  $('sna-indicators').hidden = !verified;
  if (verified) {
    renderSnaIndicators(await snaIndicatorStates(user));
    $('sna-continue').focus();
  }
}

/**
 * One pending row per SNA_STEPS entry: the mark and the label. The API-call
 * line each step used to carry underneath (its `detail` in sna.js) is not
 * drawn since 2026-10-14; the owner wanted the screen clean.
 */
function buildSnaSteps() {
  snaStepRows = SNA_STEPS.map((step) => {
    const row = document.createElement('li');
    row.className = 'sna-step';
    const mark = document.createElement('span');
    mark.className = 'sna-step-mark';
    const label = document.createElement('span');
    label.className = 'sna-step-label';
    label.textContent = step.label;
    row.append(mark, label);
    return row;
  });
  document.getElementById('sna-steps').replaceChildren(...snaStepRows);
}

/** verifyNumber's onStep: colours the row as the step starts and ends. */
function renderSnaStep(index, step, status) {
  const row = snaStepRows[index];
  if (row) row.className = `sna-step ${status}`;
}

/**
 * What the two local markers say happened in THIS browser: whether the key
 * vouched here (the marker bindDevice writes) and whether the carrier check
 * ran here (the marker a successful check writes). A browser rebound from
 * the passkey holds markers that say the opposite, `boundFromPasskey` and
 * `carriedOver`, and reads false on both, so the pills tell the truth about
 * a private tab: the login stands, but neither of those happened here (the
 * owner's request, 2026-10-18). A device bound without the key
 * (`boundWithoutKey`, the attendee's choice when the key did not answer,
 * 2026-10-19) reads false on the key the same way. `keyMarker` separates
 * that false from the unknown of a device that never wrote a key marker at
 * all.
 */
function localMarkerStates(user) {
  const key = user ? getLocalEnrollmentMarker(user) : null;
  const number = user ? getNumberVerification(user) : null;
  return {
    keyMarker: !!key,
    keyHere: !!key && !key.boundFromPasskey && !key.boundWithoutKey,
    numberHere: !!number && !number.carriedOver
  };
}

/**
 * What the four indicators read for this user on this device. The key is
 * true, false, or null for no marker at all, as the USB Key pill reads it.
 */
async function snaIndicatorStates(user) {
  const { hasZSM, hasPasskey } = await enrollmentStates(user);
  const { keyMarker, keyHere, numberHere } = localMarkerStates(user);
  return {
    ishield: keyHere ? true : keyMarker ? false : null,
    number: numberHere,
    device: hasZSM,
    passkey: hasPasskey
  };
}

function renderSnaIndicators(states) {
  for (const { id, on, off, unknown } of SNA_INDICATORS) {
    const lit = states[id] === true;
    document.getElementById(`sna-ind-${id}`).className = 'sna-indicator ' + (lit ? 'on' : 'off');
    document.getElementById(`sna-ind-${id}-state`).textContent =
      lit ? on : (unknown && states[id] == null) ? unknown : off;
  }
}

// ---------------------------------------------------------------------------
// showScreen — simple screen switcher
// ---------------------------------------------------------------------------
const SCREEN_ANNOUNCEMENTS = {
  'LOGIN': 'Login screen. Enter your user ID and tap Log In.',
  'SNA': 'Phone number verification screen. Tap Verify my number.',
  'ACTIONS': 'Actions screen. You are logged in.'
};

function showScreen(screenId) {
  document.querySelectorAll('.screen').forEach(s => {
    s.classList.remove('active');
    s.setAttribute('aria-hidden', 'true');
  });
  const target = document.getElementById(screenId);
  if (target) {
    target.classList.add('active');
    target.setAttribute('aria-hidden', 'false');
  }

  // The User ID can always be changed before logging in. It is read-only
  // once logged in (ACTIONS) and on SNA (the number being verified is the
  // one on screen).
  document.getElementById('username').readOnly = screenId === 'ACTIONS' || screenId === 'SNA';

  // Announce screen change to screen readers
  const announcer = document.getElementById('screen-announcer');
  if (announcer) announcer.textContent = SCREEN_ANNOUNCEMENTS[screenId] || '';
}

// ---------------------------------------------------------------------------
// refreshPills — the five status pills under the card, from what this device
// and the SDK hold for `user`. updateUI draws them on every screen change;
// the SNA screen draws them too, since the enroll has just run when it comes
// up and the number check changes the second pill while it stays up.
// ---------------------------------------------------------------------------
async function refreshPills(user) {
  // The two local markers (localStorage — absent on Device B, and saying
  // boundFromPasskey / carriedOver in a browser the passkey rebound)
  const { keyMarker, keyHere, numberHere } = localMarkerStates(user);
  const hasIShield = keyHere;

  // ZSM & Passkey status (SDK)
  const { hasZSM, hasPasskey } = await enrollmentStates(user);

  function setPill(el, value) {
    el.textContent = value;
    const pill = el.closest('.pill');
    pill.classList.remove('pill-success', 'pill-danger', 'pill-neutral', 'pill-unknown');
    if (value === 'true' || value === 'Active') pill.classList.add('pill-success');
    else if (value === 'false' || value === 'Suspended') pill.classList.add('pill-danger');
    else if (value === 'unknown') pill.classList.add('pill-unknown');
    else pill.classList.add('pill-neutral');
  }

  // The four indicators the enrollment ends on: USB Key (local marker:
  // true when the key vouched here, false when a passkey rebinding stood in
  // for it or the attendee went on without it, unknown when this device
  // never wrote one), Phone# Verified (the
  // SNA marker: true when the check ran here, false when carried over or
  // never run), Device Bound (the ZSM credential), Passkey (the Passkeys+
  // credential).
  setPill(document.getElementById('ishield-status'), !user ? '--' : (keyHere ? 'true' : keyMarker ? 'false' : 'unknown'));
  setPill(document.getElementById('number-status'), !user ? '--' : (numberHere ? 'true' : 'false'));
  setPill(document.getElementById('zsm-status'), !user ? '--' : (hasZSM ? 'true' : 'false'));
  setPill(document.getElementById('passkey-status'), !user ? '--' : (hasPasskey ? 'true' : 'false'));

  // Passkeys+ pill — the key is no longer required (credential lives on the key)
  const fullyEnrolled = hasZSM && hasPasskey;
  const suspended = isSuspended(user);
  const ppStatus = !user || !fullyEnrolled ? 'Not Enrolled' : (suspended ? 'Suspended' : 'Active');
  setPill(document.getElementById('passkeys-plus-status'), ppStatus);

  return { hasIShield, hasZSM, hasPasskey, fullyEnrolled, suspended };
}

// ---------------------------------------------------------------------------
// updateUI — detect state and show correct screen + pills
// ---------------------------------------------------------------------------
async function updateUI() {
  const user = getUsername();
  const pills = await refreshPills(user);
  const { fullyEnrolled, suspended } = pills;

  // Suspend button — enabled only when fully enrolled and not already suspended
  document.getElementById('suspend-device').disabled = !(fullyEnrolled && !suspended);

  // Log In needs a User ID; its label says when the device is suspended
  const loginBtn = document.getElementById('login-btn');
  loginBtn.disabled = !user;
  loginBtn.textContent = suspended ? 'Reactivate & Log In' : 'Log In';

  // Determine which screen to show
  if (STATE.loginID) {
    // A fresh login starts the 36-hour session; a restored one keeps its time
    if (readSession()?.user !== STATE.loginID) saveSession(STATE.loginID);
    showScreen('ACTIONS');
    await renderVerification(STATE.loginID, user === STATE.loginID ? pills : null);
  } else if (snaResolve) {
    // A number check is waiting for its Verify or Continue: nothing else
    // moves the screen until it settles.
    showScreen('SNA');
  } else {
    showScreen('LOGIN');
  }
}

// ---------------------------------------------------------------------------
// bindDevice — the steps after the key has vouched for `user` and the guide
// has handed over to the passkey: the ZSM + Passkeys+ enroll (steps 2 and 3
// of the guide, one SDK call), the local key marker, the number check (step
// 4), then the actions screen.
// ---------------------------------------------------------------------------
async function bindDevice(user, { keySkipped = false, keyError = '', serverPasskey = false } = {}) {
  // With a passkey already on Ideem's server (the first Log In after Reset
  // Device), the same enroll verifies that passkey and binds this device to
  // it; it creates one only when there is none
  showFlash('flash-status', serverPasskey
    ? 'Verifying your passkey and binding this device...'
    : 'Creating your passkey and binding this device...', 'success');
  await initializeZSMClient(user);
  const enrollResult = await enroll(user, true);
  if (!enrollResult || enrollResult === false || enrollResult instanceof Error) {
    showFlash('flash-status', 'Device binding failed', 'failure');
    return false;
  }
  noteVerification('Device binding');

  // The local enrollment marker: the USB Key pill reads it as 'true', or as
  // 'false' when the attendee went on without the key (boundWithoutKey, with
  // the error the get returned, since 2026-10-19)
  localStorage.setItem(ENROLLMENT_MARKER_PREFIX + user, JSON.stringify(keySkipped
    ? { boundWithoutKey: true, keyError, createdAt: new Date().toISOString() }
    : { boundFromRemote: true, createdAt: new Date().toISOString() }));
  // The device is bound again, so a reset has been replayed in full
  clearDeviceReset();

  // The simulated SNA number check, ending on the four indicators
  if (!(await ensureNumberVerified(user))) {
    showFlash('flash-status', 'Number not verified. Tap Log In to try again.', 'failure', 4000);
    await updateUI();
    return false;
  }

  STATE.loginID = user;
  showFlash('flash-status', keySkipped ? 'Device bound (without the USB key)' : 'Device bound successfully', 'success');
  await updateUI();
  return true;
}

// ---------------------------------------------------------------------------
// bindWithPasskey — a browser storage area that holds no binding for a User
// ID whose passkey Ideem's server already knows: a private tab, another
// browser on the phone, or a second device on the same keychain. This phone
// after Reset Device was one of them until 2026-12-04; it now replays the
// key and the number check instead (login, purgeStorage). The passkey proves the person the way the key did the
// first time (since 2026-10-18): the SDK's enroll, handed the server's
// challenge for that passkey, authenticates it and rebuilds the ZSM share
// here. Enrolled in the SDK's "required" mode on purpose: in "preferred"
// mode a cancelled passkey sheet falls back to a ZSM-only enrollment with no
// proof at all, which the key path can afford (the key has vouched by then)
// and this one cannot. A cancel, or no passkey on this device, answers false
// and login() carries on to the key. The carrier check ran at the first
// binding and is not run again (the owner's rule, 2026-10-18). The two
// markers this writes say what happened: boundFromPasskey on the key marker
// and carriedOver on the number marker, so the USB Key and Phone# Verified
// pills read false in this browser, where neither happened, while Device
// Bound and Passkey read true off the SDK, which now holds a share here.
// ---------------------------------------------------------------------------
async function bindWithPasskey(user) {
  showFlash('flash-status', 'Confirm with your passkey to sign in on this browser...', 'success', 60000);
  await initializeZSMClient(user);
  const enrollResult = await enroll(user, 'required');
  if (!enrollResult || enrollResult === false || enrollResult instanceof Error) return false;
  noteVerification('Passkey sign-in on this browser');

  // The counterparts of what the first binding wrote in another storage
  // area, each saying it did not happen here (the pills read them as false)
  localStorage.setItem(ENROLLMENT_MARKER_PREFIX + user, JSON.stringify({
    boundFromPasskey: true,
    createdAt: new Date().toISOString()
  }));
  if (!isNumberVerified(user)) setNumberVerified(user, { carriedOver: true });

  STATE.loginID = user;
  showFlash('flash-status', 'Passkey verified', 'success');
  await updateUI();
  return true;
}

// ---------------------------------------------------------------------------
// login — Log In. The passkey alone on a bound device, and alone again
// on a browser that lost the binding but whose person the server knows by
// their passkey (bindWithPasskey); the USB key only where there is no
// passkey to ask instead (the first binding) and after a suspension
// (reactivation).
//
// The device's own state picks the ceremony. A device that holds a ZSM
// credential for the typed User ID and is not suspended goes straight to the
// Passkeys+ authenticate: no key, no dialog. A device with no credential for
// it, but a passkey for it on the server, is rebound by that passkey: no key,
// no dialog, no second carrier check; except on the first Log In after Reset
// Device, which walks the four steps below as a new user does, with the
// passkey verified rather than created (since 2026-12-04). A device with no
// credential and no passkey is walked through the four steps: the guide dialog names them and its
// Start runs the open get (the tap is the user gesture the prompt needs); the
// User ID the key hands back has to be the one in the box (reconcileUserId: a
// different person stops the flow, a different spelling of the same number is
// adopted); a second dialog hands over to the passkey; and bindDevice does
// the ZSM + Passkeys+ enroll and the number check. A suspended device asks
// the key, then reactivates with the passkey, with no dialog. A key that
// does not answer on an unbound device asks whether to go on without it
// (KEY_SKIP_GUIDE, since 2026-10-19): yes binds without the key, the marker
// says so and the USB Key pill reads false; a mismatch still stops.
// ---------------------------------------------------------------------------
async function login(btn = document.getElementById('login-btn')) {
  let user = getUsername();  // replaced by the key's own spelling when the key is asked
  if (!user) return;

  btn.classList.add('loading');
  btn.setAttribute('aria-busy', 'true');
  btn.setAttribute('aria-disabled', 'true');

  try {
    // Step 1: what this device already holds for that user
    await initializeZSMClient(user);
    let hasLocalZSM = false;
    let hasPasskey = false;
    let hasServerPasskey = false;  // the server's challenge for an existing passkey, which enroll authenticates rather than registering a new one
    try {
      const status = await checkAllEnrollment(user);
      if (status && !(status instanceof Error)) {
        hasLocalZSM = status.hasZSMCred === true || !!status.zsmCredID;
        hasPasskey = status.hasRemotePasskey === true;
        hasServerPasskey = !!status.pkpCredential;
      }
    } catch (_) {}
    const suspended = isSuspended(user);

    // A bound, active device: the passkey alone
    if (hasLocalZSM && !suspended) {
      // Bound without a passkey (a binding from before the passkey was
      // always part of it): enroll one first, behind the same handoff dialog
      if (!hasPasskey) {
        if (await showGuide(PASSKEY_GUIDE) !== 'ok') return;
        showFlash('flash-status', 'Enrolling Passkeys+...', 'success');
        const enrollResult = await enroll(user, true);
        if (!enrollResult || enrollResult === false || enrollResult instanceof Error) {
          showFlash('flash-status', 'Passkeys+ enrollment failed', 'failure');
          return;
        }
        noteVerification('Passkey enrollment');
        // A device bound before the number check existed gets it here
        if (!(await ensureNumberVerified(user))) {
          await updateUI();
          return;
        }
        STATE.loginID = user;
        showFlash('flash-status', 'Passkeys+ enrolled successfully', 'success');
        await updateUI();
        return;
      }

      const authResult = await authenticate(user, true);
      if (!authResult.success) {
        showFlash('flash-status', 'Login failed', 'failure');
        return;
      }
      noteVerification('Log in');
      // A device bound before the number check existed gets it here; one
      // that has it answers at once.
      if (!(await ensureNumberVerified(user))) {
        await updateUI();
        return;
      }

      STATE.loginID = user;
      await updateUI();
      return;
    }

    // No binding here, but a passkey for this User ID on the server (a
    // private tab, another browser, a second device): the passkey alone
    // rebinds it. A declined or absent passkey carries on to the key below.
    // Not after Reset Device (since 2026-12-04, the owner's rule): a reset
    // phone goes through the key and the number check again, as a new user
    // does, and only the passkey step differs (verified, not created).
    if (!hasLocalZSM && !suspended && hasServerPasskey && !wasDeviceReset()) {
      if (await bindWithPasskey(user)) return;
    }

    // Step 2: a device with nothing for this User ID sees the guide first:
    // the four steps, and Start, whose tap is what the key prompt needs.
    // With a passkey already on the server, the passkey step reads Verify.
    if (!hasLocalZSM) {
      if (await showGuide(hasServerPasskey ? REBIND_ONBOARDING_GUIDE : ONBOARDING_GUIDE) !== 'ok') return;
    }

    // Step 3: the key. A discoverable get, so whichever key is present
    // answers with the identity it holds. On an unbound device a key that
    // does not answer is not the end (since 2026-10-19): the attendee is
    // asked whether to go on without it (straight to the passkey, the USB
    // Key pill red) or try again; the tap on either button is the gesture
    // the next prompt needs. A bound (suspended) device keeps the stop: the
    // key is what reactivates it.
    let ishieldResult;
    let keySkipped = false;
    for (;;) {
      showFlash('flash-status',
        suspended ? 'Device suspended. Touch your USB key to reactivate...' : 'Touch your USB key...',
        'success', 60000);
      ishieldResult = await webauthnAuthenticate(user);
      if (ishieldResult.success) break;
      if (hasLocalZSM) {
        showFlash('flash-status',
          ishieldResult.error?.name === 'NotAllowedError'
            ? 'Cancelled, timed out, or nothing on this key for this site yet. Enroll the key on the registration page first.'
            : ishieldResult.error?.message || 'USB key authentication failed',
          'failure', 6000);
        return;
      }
      const choice = await showGuide(keySkipGuide(ishieldResult.error));
      if (choice === 'alt') continue;
      if (choice !== 'ok') return;
      keySkipped = true;
      break;
    }
    if (keySkipped) {
      // No key, so no identity to reconcile: the typed User ID stands, and
      // the binding records that the key was skipped
      showFlash('flash-status', 'Continuing without the USB key...', 'success');
      await bindDevice(user, { keySkipped: true, keyError: ishieldResult.error?.name || 'failed', serverPasskey: hasServerPasskey });
      return;
    }
    // Step 4: the User ID on screen has to be the credential the key holds.
    // A different identity stops here; a different spelling of the same
    // number is adopted, so what is on screen is literally what is on the key.
    const confirmed = reconcileUserId(user, ishieldResult.authenticatedUser);
    if (!confirmed) {
      showFlash('flash-status', keyMismatchMessage(user, ishieldResult.authenticatedUser), 'failure', 8000);
      return;
    }
    user = confirmed;
    showFlash('flash-status', 'USB key verified', 'success');

    // An unbound device: say the key is verified, hand over to the passkey,
    // then bind (ZSM + Passkeys+)
    if (!hasLocalZSM) {
      if (await showGuide(hasServerPasskey ? REBIND_KEY_VERIFIED_GUIDE : KEY_VERIFIED_GUIDE) !== 'ok') return;
      await bindDevice(user, { serverPasskey: hasServerPasskey });
      return;
    }

    // A suspended device: the key touch above plus a Passkeys+ authenticate clear it
    showFlash('flash-status', 'Authenticating to complete reactivation...', 'success');
    await initializeZSMClient(user);
    const reactivateResult = await authenticate(user, true);
    if (!reactivateResult.success) {
      showFlash('flash-status', 'Reactivation failed', 'failure');
      return;
    }
    noteVerification('Reactivation');
    setSuspended(user, false);
    STATE.loginID = user;
    await updateUI();
    showFlash('flash-status', 'Device reactivated', 'success');
  } catch (err) {
    console.error('[login] Error:', err);
    showFlash('flash-status', 'Login failed', 'failure');
  } finally {
    btn.classList.remove('loading');
    btn.removeAttribute('aria-busy');
    btn.removeAttribute('aria-disabled');
  }
}

// ---------------------------------------------------------------------------
// handleProtectedAction — the Passkeys+ step-up behind each action button,
// then the approval, and the verification panel redrawn for the ceremony
// that just ran
// ---------------------------------------------------------------------------
async function handleProtectedAction(actionKey) {
  const action = PROTECTED_ACTIONS[actionKey] ?? { label: 'Protected action', approved: 'Approved' };

  if (!STATE.loginID) {
    showFlash('action-status', `${action.label} failed`, 'failure', 2000);
    return;
  }

  const authResult = await authenticate(STATE.loginID, true);

  if (!authResult.success) {
    showFlash('action-status', `${action.label} failed: passkey not verified`, 'failure', 3000);
    return;
  }

  noteVerification(action.label);
  showFlash('action-status', action.approved, 'success', 3000);
  await renderVerification(STATE.loginID, await refreshPills(STATE.loginID));
}

// ---------------------------------------------------------------------------
// logOut
// ---------------------------------------------------------------------------
async function logOut() {
  clearSession();
  resetClient();
  STATE.reset();
  lastCheck = null;
  await updateUI();
}

// ---------------------------------------------------------------------------
// Session — a login lasts 36 hours (the owner's rule: a day from 2026-10-14,
// 36 hours since 2026-10-18). updateUI
// leaves { user, at } in localStorage the first time it sees a login for a
// User ID, and a page load within SESSION_TTL_MS for the same User ID lands
// on ACTIONS with no ceremony, provided the device is not suspended and
// still holds the ZSM credential. The timestamp is the login's; a return
// does not refresh it. Log Out clears it and Reset Device wipes it with the
// rest.
// ---------------------------------------------------------------------------
const SESSION_KEY = 'session';
const SESSION_TTL_MS = 36 * 60 * 60 * 1000;

/** The stored session when it is for someone and under 36 hours old, else null. */
function readSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const { user, at } = JSON.parse(raw);
    const age = Date.now() - Date.parse(at);
    return user && Number.isFinite(age) && age >= 0 && age < SESSION_TTL_MS ? { user, at } : null;
  } catch (_) {
    return null;
  }
}

function saveSession(user) {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify({ user, at: new Date().toISOString() })); } catch (_) { /* no storage: the session lasts this page */ }
}

function clearSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch (_) { /* nothing to clear */ }
}

/**
 * On a page load: sets STATE.loginID again when this device logged `user`
 * in within the last 36 hours and can still authenticate them. A device that has
 * lost its ZSM credential drops the session instead.
 *
 * @returns {Promise<boolean>} True when the session was restored.
 */
async function restoreSession(user) {
  const session = readSession();
  if (!session || !user || session.user !== user || isSuspended(user)) return false;
  let hasZSM = false;
  try {
    await initializeZSMClient(user);
    const status = await checkAllEnrollment(user);
    hasZSM = !!status && !(status instanceof Error) && (status.hasZSMCred === true || !!status.zsmCredID);
  } catch (_) {}
  if (!hasZSM) {
    clearSession();
    return false;
  }
  STATE.loginID = user;
  return true;
}

// ---------------------------------------------------------------------------
// purgeStorage — Reset Device: everything this device holds goes, except the
// User ID and a marker saying the reset happened, and the page reloads on its
// bare path so a ?userid= from the registration QR is not read again. It
// comes back on LOGIN with the User ID editable, as it always is before a
// login.
//
// The marker (since 2026-12-04, the owner's rule) is what tells a reset
// phone from a private tab, whose storage is just as empty: the first Log In
// after a reset replays the key and the number check, as a new user's does,
// and verifies the passkey Ideem's server still holds instead of creating
// another, where a private tab is rebound by the passkey alone. bindDevice
// clears it once the device is bound again.
// ---------------------------------------------------------------------------
const DEVICE_RESET_KEY = 'device_reset';

function wasDeviceReset() {
  try { return !!localStorage.getItem(DEVICE_RESET_KEY); } catch (_) { return false; }
}

function clearDeviceReset() {
  try { localStorage.removeItem(DEVICE_RESET_KEY); } catch (_) { /* nothing to clear */ }
}

function purgeStorage() {
  const username = getUsername();
  localStorage.clear();
  sessionStorage.clear();
  if (username) localStorage.setItem('username', username);
  localStorage.setItem(DEVICE_RESET_KEY, new Date().toISOString());
  try { indexedDB.deleteDatabase('ideem'); } catch (_) { /* ignore */ }
  window.location.replace(window.location.pathname);
}

// ---------------------------------------------------------------------------
// suspendDevice — suspend Passkeys+ login, require iShield re-auth
// ---------------------------------------------------------------------------
async function suspendDevice() {
  const user = getUsername();
  if (!user) return;

  if (isSuspended(user)) return;

  const action = await showPopup('Suspend Passkeys+ login? You will need your USB key to reactivate.');
  if (action === 'cancel') return;

  setSuspended(user, true);
  logOut();
  await updateUI();
}

// ---------------------------------------------------------------------------
// DOMContentLoaded — wire up event listeners
// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  // Log In
  document.getElementById('login-btn').addEventListener('click', () => login());

  // Protected action buttons: data-action names the PROTECTED_ACTIONS entry
  document.querySelectorAll('button.btn-action[data-action]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      btn.classList.add('loading');
      btn.setAttribute('aria-busy', 'true');
      btn.setAttribute('aria-disabled', 'true');
      try {
        await handleProtectedAction(btn.dataset.action);
      } finally {
        btn.classList.remove('loading');
        btn.removeAttribute('aria-busy');
        btn.removeAttribute('aria-disabled');
      }
    });
  });

  // Log Out
  document.getElementById('logout-btn').addEventListener('click', () => logOut());

  // The SNA screen: Verify plays the simulated check and Continue settles
  // the gate the login path is waiting on. There is no Cancel (removed
  // 2026-10-14): the way to a different User ID is Log Out afterwards, or
  // Reset Device.
  document.getElementById('sna-verify').addEventListener('click', () => runSnaCheck());
  document.getElementById('sna-continue').addEventListener('click', () => finishSna(true));

  // Suspend Device
  document.getElementById('suspend-device').addEventListener('click', () => suspendDevice());

  // Reset Device
  document.getElementById('reset-device').addEventListener('click', () => purgeStorage());

  // Confirmation Popup buttons
  document.getElementById('popup-continue').addEventListener('click', () => hidePopup('continue'));
  document.getElementById('popup-cancel').addEventListener('click', () => hidePopup('cancel'));

  // The guide dialog's button, and the second one KEY_SKIP_GUIDE shows
  document.getElementById('guide-start').addEventListener('click', () => hideGuide('ok'));
  document.getElementById('guide-alt').addEventListener('click', () => hideGuide('alt'));

  // Restore username from localStorage
  const savedUsername = localStorage.getItem('username');
  if (savedUsername) {
    document.getElementById('username').value = savedUsername;
  }

  // Auto-populate from URL parameters. ?userid= is what the registration
  // page's QR code carries: the user scans it and arrives with their
  // number already in the field, having typed nothing. Log In then reads
  // the key, which holds that number, and binds this phone to it.
  const urlParams = new URLSearchParams(window.location.search);
  const urlUserId = urlParams.get('userid');
  if (urlUserId) {
    document.getElementById('username').value = urlUserId;
    localStorage.setItem('username', urlUserId);
  }

  // ?sna= is for the presenter: nomatch or unsupported plays that IDlayr
  // outcome on the next number check, once, and the default success returns.
  const urlSna = urlParams.get('sna');
  if (urlSna) {
    sessionStorage.setItem(SNA_SCENARIO_KEY, urlSna.trim().toLowerCase());
    urlParams.delete('sna');
  }

  if (urlSna) {
    const query = urlParams.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : ''));
  }

  // ?msg= — show flash message from redirect
  const urlMsg = urlParams.get('msg');
  if (urlMsg) {
    showFlash('flash-status', urlMsg, 'success', 6000);
  }

  // Show hint when clicking the read-only username field: the session owns
  // the identity once logged in, and the number check owns it while it runs.
  document.getElementById('username').addEventListener('click', (e) => {
    if (!e.target.readOnly) return;
    showFlash('flash-status',
      STATE.loginID ? 'Log Out to change the User ID' : 'Finish the number check first',
      'failure', 3000);
  });

  // Persist username on input, update button state, and recheck enrollment status
  let usernameTimer = null;
  document.getElementById('username').addEventListener('input', (e) => {
    const user = getUsername();
    localStorage.setItem('username', user);
    document.getElementById('login-btn').disabled = !user;

    if (usernameTimer) clearTimeout(usernameTimer);
    usernameTimer = setTimeout(() => updateUI(), 800);
  });

  // Still logged in from the last 36 hours? Then straight to the actions.
  (async () => {
    await restoreSession(getUsername());
    await updateUI();
  })();
});
