import { $, api, esc, reducedMotion } from './lib.js';

/** The pop-up that hands the customer their ₹500 code. */
function showReward(res) {
  const dialog = document.createElement('dialog');
  dialog.className = 'reward';
  dialog.setAttribute('aria-labelledby', 'rewardTitle');
  const code = esc(res.code);
  dialog.innerHTML = `
    <div class="reward__card">
      <img class="reward__mark" src="/assets/logo-mark.png" alt="" width="80" height="80" decoding="async">
      <h2 class="reward__title" id="rewardTitle">Congratulations</h2>
      <p class="reward__quote">&ldquo;Gold is chosen once and kept for generations. We are honoured to be part of yours.&rdquo;</p>
      <div class="reward__seal">
        <p class="reward__seal-label">Your code</p>
        <p class="reward__code" translate="no"><span>${code.slice(0, 4)}</span><span>${code.slice(4)}</span></p>
        <p class="reward__seal-note">&#8377;500 off making charges</p>
      </div>
      <p class="reward__lines">Valid only on ${esc(res.date)}, from 10:30 AM to 8 PM. Show it at the counter when your bill is made.</p>
      <p class="reward__mail" data-mail-line></p>
      <div class="reward__actions">
        <button type="button" class="reward__copy" data-copy><span class="btn__label">Copy code</span></button>
        <button type="button" class="reward__close" data-close>Close</button>
      </div>
      <p class="visually-hidden" role="status" data-copied></p>
    </div>`;
  document.body.appendChild(dialog);

  const copy = dialog.querySelector('[data-copy] .btn__label');
  dialog.querySelector('[data-copy]').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(res.code);
      copy.textContent = 'Copied';
      dialog.querySelector('[data-copied]').textContent = 'Code copied';
    } catch {
      copy.textContent = 'Please note it down';
    }
  });
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
}

/** Say what really happened to the email, without making anyone wait for it. */
function reportEmail(res, email) {
  const say = (text) =>
    document.querySelectorAll('[data-mail-line]').forEach((el) => (el.textContent = text));
  const keep = 'Please take a screenshot or note the code.';

  if (res.emailStatus === 'none') return say(keep);
  say(`We are emailing your code to ${email}.`);

  let tries = 0;
  const check = async () => {
    tries += 1;
    let emailStatus = 'unknown';
    try {
      ({ emailStatus } = await api(`/api/appointments/${encodeURIComponent(res.reference)}/email`));
    } catch {
      /* leave the line as it is */
    }
    if (emailStatus === 'sent') return say(`Your code has been emailed to ${email}.`);
    if (emailStatus === 'failed') return say(`We could not email you just now. ${keep}`);
    if (tries < 5) setTimeout(check, 2000);
  };
  setTimeout(check, 2000);
}

const iso = (d) => d.toISOString().slice(0, 10);

function setBusy(btn, busy) {
  btn.classList.toggle('is-busy', busy);
  btn.disabled = busy;
}

function clearErrors(form) {
  form.querySelectorAll('.field.has-error').forEach((f) => f.classList.remove('has-error'));
  form.querySelectorAll('.field__error').forEach((e) => (e.textContent = ''));
}

function showErrors(form, errors) {
  let first = null;
  for (const [key, message] of Object.entries(errors ?? {})) {
    const slot = form.querySelector(`[data-error-for="${key}"]`);
    if (!slot) continue;
    slot.textContent = message;
    slot.closest('.field')?.classList.add('has-error');
    first = first ?? form.querySelector(`[name="${key}"]`);
  }
  first?.focus();
}

function status(el, message, kind = '') {
  el.textContent = message;
  el.className = `${el.classList.contains('alerts__status') ? 'alerts__status' : 'appt__status'}${
    kind ? ` status--${kind}` : ''
  }`;
}

// ---------------------------------------------------------------------------
// Appointment booking
// ---------------------------------------------------------------------------

export function initAppointment({ config }) {
  const form = $('#apptForm');
  if (!form) return;

  const dateInput = $('#apptDate');
  const timeSel = $('#apptTime');
  const submit = $('#apptSubmit');
  const statusEl = $('#apptStatus');

  const today = new Date();
  const max = new Date();
  max.setDate(max.getDate() + 60);
  dateInput.min = iso(today);
  dateInput.max = iso(max);

  async function loadSlots() {
    const date = dateInput.value;
    clearErrors(form);
    if (!date) {
      timeSel.innerHTML = '<option value="">Pick a date first</option>';
      return;
    }

    timeSel.disabled = true;
    timeSel.innerHTML = '<option value="">Checking availability…</option>';

    try {
      const data = await api(`/api/slots?date=${encodeURIComponent(date)}`);

      if (!data.open) {
        const why =
          data.reason === 'closed'
            ? `${config.business.hours.closedLabel} — please pick another day.`
            : 'Please choose a date within the next 60 days.';
        timeSel.innerHTML = '<option value="">Not available</option>';
        showErrors(form, { date: why });
        return;
      }

      const open = data.slots.filter((s) => s.available);
      if (!open.length) {
        timeSel.innerHTML = '<option value="">Fully booked</option>';
        showErrors(form, { date: 'Every slot that day is taken. Please try another date.' });
        return;
      }

      timeSel.innerHTML =
        '<option value="">Choose a time</option>' +
        data.slots
          .map(
            (s) =>
              `<option value="${esc(s.value)}"${s.available ? '' : ' disabled'}>${esc(s.label)}${
                s.available ? '' : ' — taken'
              }</option>`
          )
          .join('');
    } catch (err) {
      timeSel.innerHTML = '<option value="">Could not load times</option>';
      status(statusEl, err.message, 'err');
    } finally {
      timeSel.disabled = false;
    }
  }

  dateInput.addEventListener('change', loadSlots);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearErrors(form);
    status(statusEl, '');

    const body = Object.fromEntries(new FormData(form).entries());

    // Cheap client-side checks so the obvious mistakes never cost a round trip.
    const local = {};
    if (!String(body.name ?? '').trim()) local.name = 'Please enter your name.';
    if (!/^[6-9]\d{9}$/.test(String(body.phone ?? '').replace(/\D/g, '').slice(-10)))
      local.phone = 'Please enter a valid 10-digit Indian mobile number.';
    if (!body.date) local.date = 'Please choose a date.';
    if (!body.time) local.time = 'Please choose a time.';
    if (Object.keys(local).length) return showErrors(form, local);

    setBusy(submit, true);
    try {
      const res = await api('/api/appointments', { method: 'POST', body });

      form.hidden = true;
      const receipt = document.createElement('div');
      receipt.className = 'appt__receipt';
      receipt.setAttribute('role', 'status');

      receipt.innerHTML = `
        <h4>Your appointment is confirmed</h4>
        <dl>
          <div><dt>Reference</dt><dd>${esc(res.reference)}</dd></div>
          <div><dt>Date</dt><dd>${esc(res.date)}</dd></div>
          <div><dt>Time</dt><dd>${esc(res.time)}</dd></div>
          <div><dt>₹500 code</dt><dd class="appt__code" translate="no">${esc(res.code)}</dd></div>
        </dl>
        <p class="appt__mail" data-mail-line></p>
        <a class="btn btn--outline" style="margin-top:16px" href="${esc(res.whatsapp)}" target="_blank" rel="noopener">
          Send us a WhatsApp note
        </a>`;
      form.parentElement.appendChild(receipt);
      receipt.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
      showReward(res);
      reportEmail(res, body.email);
    } catch (err) {
      if (err.data?.errors) showErrors(form, err.data.errors);
      else status(statusEl, err.message, 'err');
      if (err.status === 409) loadSlots();
    } finally {
      setBusy(submit, false);
    }
  });
}

// ---------------------------------------------------------------------------
// Rate-alert subscription
// ---------------------------------------------------------------------------

export function initSubscribe() {
  const form = $('#subForm');
  if (!form) return;

  const submit = $('#subSubmit');
  const statusEl = $('#subStatus');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearErrors(form);
    status(statusEl, '');

    const body = Object.fromEntries(new FormData(form).entries());
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(String(body.email ?? ''))) {
      return showErrors(form, { email: 'Please enter a valid email address.' });
    }
    // An empty box means "no alert", not "alert me at zero".
    if (!String(body.alertBelow ?? '').trim()) delete body.alertBelow;

    setBusy(submit, true);
    try {
      const res = await api('/api/subscribe', { method: 'POST', body });
      // "Saved" and "emailed" are different claims — say which one happened.
      status(statusEl, res.message, res.emailStatus === 'failed' ? 'warn' : 'ok');
      if (!res.alreadySubscribed) form.reset();
    } catch (err) {
      if (err.data?.errors) showErrors(form, err.data.errors);
      else status(statusEl, err.message, 'err');
    } finally {
      setBusy(submit, false);
    }
  });
}
