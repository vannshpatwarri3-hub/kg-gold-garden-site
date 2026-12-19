import { $, api, inr, esc } from './lib.js';

function status(el, message, kind = '') {
  el.textContent = message;
  el.className = `admin__status${kind ? ` status--${kind}` : ''}`;
}

function busy(btn, on) {
  btn.classList.toggle('is-busy', on);
  btn.disabled = on;
}

// ---------------------------------------------------------------------------
// Which of the three states is this page in?
// ---------------------------------------------------------------------------

function show(state) {
  const authed = state === 'authed';
  $('#loginForm').hidden = state !== 'login';
  $('#setupCard').hidden = state !== 'setup';
  $('#rateForm').hidden = !authed;
  $('#reminderCard').hidden = !authed;
  $('#bookingsCard').hidden = !authed;
  $('#subscribersCard').hidden = !authed;
  $('#signOutWrap').hidden = !authed;
  $('#redeemForm').hidden = !authed;
  $('#vouchersCard').hidden = !authed;
  if (!authed) {
    $('#redeemResult').hidden = true;
    $('#tempNotice').hidden = true;
  }
}

async function refreshState() {
  try {
    const s = await api('/api/admin/session');
    if (s.authenticated) {
      show('authed');
      // Customer records only ever load for someone who is actually logged in.
      paintData().catch(() => {});
      paintVouchers();
      return;
    }
    return show(s.passwordConfigured ? 'login' : 'setup');
  } catch {
    show('login');
  }
}

// ---------------------------------------------------------------------------
// Current rates (public — readable whether or not you are logged in)
// ---------------------------------------------------------------------------

async function paintCurrent() {
  const { rates } = await api('/api/rates');

  $('#current').innerHTML = [
    ['24K · 999', rates.gold24],
    ['22K · 916', rates.gold22],
    ['18K · 750 (incl. rose)', rates.gold18],
    ['Silver', rates.silver],
  ]
    .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${inr(v)} <span class="dim">/g</span></dd></div>`)
    .join('');

  const stamp = $('#stamp');
  if (rates.isPlaceholder) {
    stamp.textContent = 'These are placeholders. The website is showing a warning to visitors.';
    stamp.classList.add('is-placeholder');
  } else {
    const when = new Date(rates.updatedAt);
    stamp.classList.remove('is-placeholder');
    stamp.textContent = `Last updated ${when.toLocaleString('en-IN', {
      day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
    })}${rates.isStale ? ' — that is over a day ago.' : '.'}`;
  }

  for (const key of ['gold24', 'gold22', 'gold18', 'silver']) {
    const input = $(`#${key}`);
    if (input && !input.value && Number.isFinite(rates[key])) input.value = rates[key];
  }
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#loginBtn');
  const statusEl = $('#loginStatus');
  const username = $('#username').value.trim();
  const password = $('#password').value;

  if (!username) return status(statusEl, 'Please enter the ID.', 'err');
  if (!password) return status(statusEl, 'Please enter the password.', 'err');

  busy(btn, true);
  try {
    await api('/api/admin/login', { method: 'POST', body: { username, password } });
    $('#password').value = '';
    status(statusEl, '');
    await refreshState();
    await paintCurrent();
  } catch (err) {
    status(statusEl, err.message, 'err');
  } finally {
    busy(btn, false);
  }
});

$('#logout').addEventListener('click', async () => {
  try {
    await api('/api/admin/logout', { method: 'POST', body: {} });
  } catch {
    /* fall through — we re-check state either way */
  }
  await refreshState();
});

// ---------------------------------------------------------------------------
// Publish the rate
// ---------------------------------------------------------------------------

$('#rateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#save');
  const statusEl = $('#status');

  const body = {};
  for (const key of ['gold24', 'gold22', 'gold18', 'silver']) {
    const v = $(`#${key}`).value.trim();
    if (v) body[key] = Number(v);
  }

  if (!body.gold24 || !body.gold22) {
    return status(statusEl, 'The 24K and 22K rates are both required.', 'err');
  }

  busy(btn, true);
  try {
    await api('/api/rates', { method: 'POST', body });
    status(statusEl, 'Published. The website is now showing today’s rate.', 'ok');
    await paintCurrent();
  } catch (err) {
    status(statusEl, err.message, 'err');
    if (err.data?.needsLogin) await refreshState();
  } finally {
    busy(btn, false);
  }
});

// ---------------------------------------------------------------------------
// Reminder
// ---------------------------------------------------------------------------

$('#runReminder').addEventListener('click', async () => {
  const btn = $('#runReminder');
  const statusEl = $('#reminderStatus');

  busy(btn, true);
  try {
    const res = await api('/api/reminder/run', { method: 'POST', body: { force: true } });

    // Direct WhatsApp sending is optional and needs Meta credentials; when it
    // was never set up, listing "not configured" per owner only reads as a fault.
    const tried = (res.whatsapp ?? []).filter((w) => w.reason !== 'not_configured');
    const wa = tried.length
      ? ` WhatsApp — ${tried.map((w) => `${w.owner}: ${w.sent ? 'sent' : w.reason.replace(/_/g, ' ')}`).join(' · ')}`
      : '';

    // "Not set up" and "set up but failed" are different problems with
    // different fixes, so they must never share a message again.
    // Name the inbox it actually went to — it is Sunil's, not the shop's.
    let message = `Reminder emailed to ${res.emailTo || 'the shop'} with tap-to-send links.${wa}`;
    if (!res.emailDelivered) {
      message =
        res.emailReason === 'not_configured'
          ? `Email is not set up on the server yet, so the reminder was not sent.${wa}`
          : `The reminder email could not be sent: ${res.emailError || 'no reason was given'}.${wa}`;
    }
    status(statusEl, message, res.emailDelivered ? 'ok' : 'warn');
  } catch (err) {
    status(statusEl, err.message, 'err');
    if (err.data?.needsLogin) await refreshState();
  } finally {
    busy(btn, false);
  }
});

// ---------------------------------------------------------------------------
// What the website has collected. Owners only — the endpoint behind this is
// locked, and none of it is ever rendered into a public page.
// ---------------------------------------------------------------------------

const dayLabel = (iso) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });

const stampLabel = (iso) =>
  new Date(iso).toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });

function bookingRow(b) {
  let tag = '<span class="tag tag--ok">confirmed</span>';
  if (b.status === 'cancelled') tag = '<span class="tag tag--off">cancelled</span>';
  else if (b.isToday) tag = '<span class="tag tag--now">today</span>';
  else if (b.isPast) tag = '<span class="tag tag--past">past</span>';

  const contact = [
    `<a href="tel:+91${esc(b.phone)}">+91 ${esc(b.phone)}</a>`,
    b.email ? `<a href="mailto:${esc(b.email)}">${esc(b.email)}</a>` : null,
  ]
    .filter(Boolean)
    .join(' &middot; ');

  return `
    <article class="record">
      <div class="record__head"><strong>${esc(b.name)}</strong>${tag}</div>
      <p class="record__when">${esc(dayLabel(b.date))} at ${esc(b.timeLabel ?? b.time)}${
        b.purpose ? ` &middot; ${esc(b.purpose)}` : ''
      }</p>
      <p class="record__contact">${contact}</p>
      ${b.notes ? `<p class="record__notes">${esc(b.notes)}</p>` : ''}
      <p class="record__meta">${esc(b.reference)} &middot; booked ${esc(stampLabel(b.createdAt))}</p>
      ${
        b.status === 'cancelled' || b.isPast
          ? ''
          : `<p class="record__actions"><button type="button" class="linkbtn" data-cancel="${esc(b.reference)}">Cancel this booking</button></p>`
      }
    </article>`;
}

function subscriberRow(s) {
  const tag = s.alertBelow
    ? `<span class="tag tag--ok">alert below ${inr(s.alertBelow)}</span>`
    : '<span class="tag tag--past">no price alert</span>';

  return `
    <article class="record">
      <div class="record__head"><strong>${esc(s.name || 'No name given')}</strong>${tag}</div>
      <p class="record__contact"><a href="mailto:${esc(s.email)}">${esc(s.email)}</a></p>
      <p class="record__meta">Joined ${esc(stampLabel(s.subscribedAt))}</p>
    </article>`;
}

async function paintData() {
  const btn = $('#refreshData');
  busy(btn, true);
  try {
    const d = await api('/api/admin/data');
    const c = d.counts;
    $('#tempNotice').hidden = d.durable !== false;

    $('#bookingsSummary').textContent =
      c.appointments === 0
        ? 'Nobody has asked for a viewing yet.'
        : `${c.appointments} in total · ${c.upcoming} still to come · ${c.today} today.`;
    $('#bookings').innerHTML =
      d.appointments.map(bookingRow).join('') || '<p class="records__empty">Nothing here yet.</p>';

    $('#subscribersSummary').textContent =
      c.subscribers === 0
        ? 'Nobody has signed up for rate alerts yet.'
        : `${c.subscribers} on the list · ${c.alerts} waiting for a price to be reached.`;
    $('#subscribers').innerHTML =
      d.subscribers.map(subscriberRow).join('') || '<p class="records__empty">Nothing here yet.</p>';
  } catch (err) {
    $('#bookingsSummary').textContent = err.message;
    if (err.data?.needsLogin) await refreshState();
  } finally {
    busy(btn, false);
  }
}

$('#refreshData').addEventListener('click', () => {
  paintData();
  paintVouchers();
});

// ---------------------------------------------------------------------------
// ₹500 codes
// ---------------------------------------------------------------------------

function voucherRow(v) {
  const tags = {
    used: ['past', 'used'], expired: ['past', 'expired'], void: ['off', 'cancelled'],
    upcoming: ['ok', 'waiting'], early: ['ok', 'valid today'], valid: ['ok', 'valid today'], open: ['ok', 'not used'],
  };
  const [tone, word] = tags[v.state] ?? tags.open;
  const tag = `<span class="tag tag--${tone}">${word}</span>`;
  return `
    <article class="record">
      <div class="record__head"><strong class="record__code" translate="no">${esc(v.code)}</strong>${tag}</div>
      <p class="record__when">${esc(v.name || 'Booking record not available')}${
        v.phone ? ` &middot; <a href="tel:+91${esc(v.phone)}">+91&nbsp;${esc(v.phone)}</a>` : ''
      }</p>
      <p class="record__meta">${
        v.redeemedAt
          ? `Used ${esc(stampLabel(v.redeemedAt))}`
          : v.state === 'void'
            ? 'Booking cancelled. This code no longer works'
            : v.state === 'expired'
            ? `Expired. It was for ${esc(dayLabel(v.visitDate))}`
            : `Given ${esc(stampLabel(v.createdAt))}. Works on ${esc(dayLabel(v.visitDate))}, 10:30 AM to 8 PM`
      }</p>
    </article>`;
}

async function paintVouchers() {
  try {
    const d = await api('/api/admin/vouchers');
    const count = (st) => d.vouchers.filter((v) => v.state === st).length;
    const waiting = d.vouchers.filter((v) => ['upcoming', 'early', 'valid', 'open'].includes(v.state)).length;
    $('#vouchersSummary').textContent = d.vouchers.length
      ? `${d.vouchers.length} given · ${count('used')} used · ${waiting} waiting · ${count('expired')} expired · ${count('void')} cancelled.`
      : 'No codes yet. One is created with every private viewing booked.';
    $('#vouchers').innerHTML = d.vouchers.map(voucherRow).join('');
    $('#vouchersWarn').hidden = d.durable;
  } catch (err) {
    $('#vouchersSummary').textContent = err.message;
  }
}

function redeemMessage({ result, voucher, recordMissing }) {
  if (result === 'invalid') {
    return ['err', 'Invalid code', 'This is not a code from your website. Please check it and type it again.'];
  }
  if (result === 'early') {
    return ['warn', 'Not valid yet', `This code works only on ${dayLabel(voucher.visitDate)}, from 10:30 AM to 8 PM. Do not give the discount today.`];
  }
  if (result === 'expired') {
    return ['err', 'Code expired', `This code was for ${dayLabel(voucher.visitDate)} and no longer works. The customer can book another private viewing for a new code.`];
  }
  if (result === 'void') {
    return ['err', 'Booking cancelled', 'This private viewing was cancelled, so the code no longer works. Do not give the discount.'];
  }
  if (result === 'used') {
    return ['warn', 'Already used', `This code was used on ${stampLabel(voucher.redeemedAt)}. Do not give the discount again.`];
  }
  const who = voucher.name ? ` Booked by ${voucher.name}, +91 ${voucher.phone}.` : '';
  const check = recordMissing
    ? ' The code is genuine, but its booking record is no longer on the server, so please confirm it was not used before.'
    : '';
  return ['ok', 'Successfully redeemed', `Take ₹500 off the making charges.${who}${check}`];
}

// Two taps, no pop-up: the first asks, the second cancels.
$('#bookings').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-cancel]');
  if (!btn) return;
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Tap again to cancel for good';
    btn.classList.add('linkbtn--armed');
    setTimeout(() => {
      if (btn.isConnected && btn.dataset.armed === '1') {
        btn.dataset.armed = '';
        btn.textContent = 'Cancel this booking';
        btn.classList.remove('linkbtn--armed');
      }
    }, 5000);
    return;
  }
  busy(btn, true);
  try {
    await api(`/api/admin/appointments/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: 'POST' });
    await Promise.all([paintData(), paintVouchers()]);
  } catch (err) {
    btn.textContent = err.message;
    busy(btn, false);
    if (err.data?.needsLogin) await refreshState();
  }
});

$('#redeemForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#redeemBtn');
  const input = $('#voucherCode');
  const box = $('#redeemResult');
  const show = (kind, title, text) => {
    box.className = `redeem__result redeem__result--${kind}`;
    box.innerHTML = `<strong>${esc(title)}</strong><p>${esc(text)}</p>`;
    box.hidden = false;
  };

  if (!input.value.trim()) {
    input.focus();
    return show('err', 'No code entered', 'Type the 8-character code first.');
  }

  busy(btn, true);
  try {
    const res = await api('/api/admin/vouchers/redeem', { method: 'POST', body: { code: input.value } });
    show(...redeemMessage(res));
    if (res.result === 'redeemed') input.value = '';
    await paintVouchers();
  } catch (err) {
    show('err', 'Could not check the code', `${err.message} Please try again.`);
    if (err.data?.needsLogin) await refreshState();
  } finally {
    busy(btn, false);
  }
});

// ---------------------------------------------------------------------------

await refreshState();
paintCurrent().catch((err) => status($('#status'), err.message, 'err'));
