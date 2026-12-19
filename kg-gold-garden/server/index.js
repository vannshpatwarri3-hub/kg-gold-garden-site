import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { istNow } from './time.js';
import { fileURLToPath } from 'node:url';

import { BUSINESS, CATEGORIES, PURITY, BULLION, FINISHES } from './config.js';
import { startReminderSchedule, runReminder } from './reminder.js';
import { getProducts, getTestimonials, getMuhurat } from './catalogue.js';
import {
  runRateDropAlerts,
  validateAlertBelow,
  stopAlerts,
  newStopToken,
  stopUrlFor,
} from './alerts.js';
import {
  COOKIE,
  createSession,
  isPasswordConfigured,
  parseCookies,
  sessionCookie,
  verifyPassword,
  verifySession,
  verifyUsername,
} from './auth.js';
import { ensureDirs, readJson, writeJson, append, update } from './store.js';
import { getRates, setRates, computePrice } from './rates.js';
import { reply as chatReply, chatMeta, whatsappLink } from './chat.js';
import { llmsTxt } from './llms.js';
import { PAGES, isServicePage, renderPage } from './pages.js';
import { issueVoucher, redeemVoucher, listVouchers, voidVoucher, isDurable } from './vouchers.js';
import {
  send,
  isMailConfigured,
  welcomeEmail,
  appointmentEmail,
  ownerAppointmentNotice,
  ownerSubscriberNotice,
} from './mailer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
const PORT = process.env.PORT || 4400;

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(16).toString('hex');
const ADMIN_TOKEN_GENERATED = !process.env.ADMIN_TOKEN;

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

/**
 * The page carries an inline JSON-LD block for search engines, which a strict
 * `script-src 'self'` would block. Rather than weaken the policy with
 * 'unsafe-inline', hash the block at startup so edits to it keep working.
 */
const inlineScriptHashes = await (async () => {
  try {
    const { readFile } = await import('node:fs/promises');
    const html = await readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');
    return [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map(
      (m) => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`
    );
  } catch {
    return [];
  }
})();

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // frame-ancestors below is what modern browsers obey; this is the older
  // header, kept for the phones and tablets that predate CSP level 2.
  res.setHeader('X-Frame-Options', 'DENY');

  // The site asks for none of these, so refuse them outright: a script that
  // somehow got in still could not reach a camera, a microphone or a location.
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'
  );

  // Render terminates TLS at its edge, so the app only learns the visitor's
  // real scheme from this header. Only promise HSTS when the request genuinely
  // arrived over HTTPS — sending it on plain http (or on localhost) would pin a
  // browser to a scheme the server is not actually serving.
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol;
  if (proto === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      ["script-src 'self'", ...inlineScriptHashes].join(' '),
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      // Nothing here embeds Flash, Java or a PDF viewer, and every form on the
      // site posts to this origin. Saying so closes two more injection routes.
      "object-src 'none'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
});

/**
 * One address per page. "/privacy/" used to 404 while "/gold-rate-ahmedabad/"
 * served a duplicate of the page; every trailing-slash path now redirects once,
 * permanently, to the address without it.
 *
 * GET and HEAD only — redirecting a POST would quietly turn it into a GET and
 * drop the form. Leading slashes are collapsed too, because "//evil.com/"
 * would otherwise redirect to "//evil.com", which browsers treat as another
 * website: an open redirect wearing this shop's name.
 */
app.use((req, res, next) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && req.path.length > 1 && req.path.endsWith('/')) {
    const query = req.originalUrl.slice(req.originalUrl.indexOf('?') === -1 ? req.originalUrl.length : req.originalUrl.indexOf('?'));
    return res.redirect(301, `/${req.path.replace(/^\/+|\/+$/g, '')}${query}`);
  }
  next();
});

/**
 * Nothing under /api/ may be cached.
 *
 * Without an explicit instruction a browser is free to guess how long a
 * response stays good, and Safari in particular guesses generously. That is how
 * a phone ends up showing yesterday's gold rate — or the "not set yet" notice —
 * hours after the counter has entered today's, while a laptop that happened to
 * fetch later shows the right one. For a shop whose whole page turns on a
 * number that changes daily, a stale answer is worse than a slow one.
 *
 * The images and stylesheets below are still cached normally; this covers only
 * the endpoints that report changing state.
 */
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache'); // for HTTP/1.0 caches on older devices
  res.setHeader('Expires', '0');
  next();
});

// --- simple in-memory rate limiting ----------------------------------------
const buckets = new Map();
function limit(name, max, windowMs) {
  return (req, res, next) => {
    const key = `${name}:${req.ip}`;
    const now = Date.now();
    const hits = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
    if (hits.length >= max) {
      // Say how long, rather than leaving someone guessing when to retry.
      const waitMs = windowMs - (now - Math.min(...hits));
      const mins = Math.ceil(waitMs / 60000);
      return res.status(429).json({
        ok: false,
        error: `Too many attempts. Please wait ${mins} minute${mins === 1 ? '' : 's'} and try again.`,
        retryAfterSeconds: Math.ceil(waitMs / 1000),
      });
    }
    hits.push(now);
    buckets.set(key, hits);
    next();
  };
}

/** Forget a visitor's attempts — called once they prove who they are. */
const clearLimit = (name, req) => buckets.delete(`${name}:${req.ip}`);
setInterval(() => buckets.clear(), 15 * 60e3).unref();

// --- admin auth -------------------------------------------------------------

/**
 * Two ways in: the session cookie set by logging in with the password, or the
 * ADMIN_TOKEN header (kept so scripts and cron jobs still work). If a password
 * has been configured, that is the route a human should use.
 */
function isAdmin(req) {
  if (verifySession(parseCookies(req.headers.cookie)[COOKIE])) return true;
  const token = req.get('x-admin-token');
  return Boolean(token) && token === ADMIN_TOKEN;
}

function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  res.status(401).json({
    ok: false,
    error: isPasswordConfigured()
      ? 'Please log in to change the rate.'
      : 'Invalid admin token.',
    needsLogin: isPasswordConfigured(),
  });
}

app.get('/api/admin/session', (req, res) => {
  res.json({
    ok: true,
    authenticated: isAdmin(req),
    passwordConfigured: isPasswordConfigured(),
  });
});

// Enough to stop guessing at scale, forgiving enough for a shopkeeper who
// mistypes. A successful login clears the count entirely (see below).
app.post('/api/admin/login', limit('login', 12, 10 * 60e3), (req, res) => {
  if (!isPasswordConfigured()) {
    return res.status(503).json({
      ok: false,
      error:
        'No admin password has been set yet. Run "npm run set-password" and add the line it prints to your .env file.',
    });
  }

  const okUser = verifyUsername(req.body?.username);
  const okPass = verifyPassword(String(req.body?.password ?? ''), process.env.ADMIN_PASSWORD_HASH);

  // Both are checked before replying, and one message covers either failure —
  // never reveal which half was wrong.
  if (!okUser || !okPass) {
    return res.status(401).json({ ok: false, error: 'That ID or password is not correct.' });
  }

  // Proved who they are — a few earlier typos should not count against them.
  clearLimit('login', req);
  res.setHeader('Set-Cookie', sessionCookie(createSession(), { secure: req.secure }));
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', sessionCookie('', { clear: true, secure: req.secure }));
  res.json({ ok: true });
});

/**
 * Everything the showroom has collected: who booked a viewing, and who signed
 * up for rate alerts.
 *
 * This is real customers' names, phone numbers and email addresses, so it sits
 * behind requireAdmin and is never rendered into a public page. There is no
 * public route anywhere that returns these files.
 */
app.get('/api/admin/data', requireAdmin, async (_req, res, next) => {
  try {
    const [appointments, subscribers] = await Promise.all([
      readJson('appointments.json', []),
      readJson('subscribers.json', []),
    ]);

    const todayKey = new Date().toISOString().slice(0, 10);

    // Newest first — the showroom wants to see what has just come in.
    const bookings = [...appointments].reverse().map((b) => ({
      ...b,
      isPast: b.date < todayKey,
      isToday: b.date === todayKey,
    }));

    res.json({
      ok: true,
      durable: isDurable,
      appointments: bookings,
      subscribers: [...subscribers].reverse(),
      counts: {
        appointments: appointments.length,
        upcoming: bookings.filter((b) => !b.isPast && b.status !== 'cancelled').length,
        today: bookings.filter((b) => b.isToday && b.status !== 'cancelled').length,
        subscribers: subscribers.filter((s) => s.status === 'active').length,
        alerts: subscribers.filter((s) => s.alertBelow).length,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * The counter's side of the ₹500 codes. Both routes are behind the admin login:
 * a visitor can neither list codes nor test one.
 */
app.get('/api/admin/vouchers', requireAdmin, async (_req, res, next) => {
  try {
    res.json({ ok: true, durable: isDurable, vouchers: await listVouchers() });
  } catch (err) {
    next(err);
  }
});

app.post('/api/admin/vouchers/redeem', limit('redeem', 60, 10 * 60e3), requireAdmin, async (req, res, next) => {
  try {
    res.json({ ok: true, ...(await redeemVoucher(req.body?.code)) });
  } catch (err) {
    next(err);
  }
});

/** Whether the confirmation email of a recent booking has left yet. */
const mailStatus = new Map();
app.get('/api/appointments/:reference/email', limit('mailstatus', 30, 10 * 60e3), (req, res) => {
  res.json({ ok: true, emailStatus: mailStatus.get(clean(req.params.reference, 20)) ?? 'unknown' });
});

/**
 * Wait for an email the visitor is about to be told about — but never longer
 * than a visitor should sit at a spinner. Resolves to:
 *   'sent'    EmailJS accepted it
 *   'failed'  it was not sent (and is in data/outbox/ with the reason)
 *   'pending' still going after `ms`; it may yet arrive, so say exactly that
 */
function settleWithin(sending, ms = 8000) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  return Promise.race([
    sending.then(
      (r) => (r.delivered ? 'sent' : 'failed'),
      () => 'failed'
    ),
    late,
  ]).finally(() => clearTimeout(timer));
}

// --- validation helpers -----------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

/**
 * Trim, cap the length, and strip control characters.
 *
 * The stripping is the part that earns its place. Values from these forms reach
 * mail headers — the owner's booking notice puts the customer's name straight
 * into the Subject line, and their address into Reply-To — and a carriage
 * return inside a header is exactly how header injection is done. EmailJS now
 * builds those headers from our template fields, and may well guard against it
 * too — but a value that cannot contain a newline cannot be smuggled through
 * anything, now or after some future change of provider.
 *
 * `multiline` keeps real line breaks for fields that only ever reach a message
 * body and never a header.
 */
// Every C0 control character plus DEL. Built from codepoints rather than
// typed literally, so the source stays readable and diffable.
const CONTROL_CHARS = new RegExp('[\u0000-\u001F\u007F]', 'g');
// The same, but sparing U+000A so genuine line breaks survive in body text.
const CONTROL_BUT_NEWLINE = new RegExp('[\u0000-\u0009\u000B-\u001F\u007F]', 'g');

const clean = (v, max = 200, { multiline = false } = {}) =>
  String(v ?? '')
    .replace(multiline ? CONTROL_BUT_NEWLINE : CONTROL_CHARS, '')
    .trim()
    .slice(0, max);

function validEmail(v) {
  return EMAIL_RE.test(v) && v.length <= 254;
}
function normalisePhone(v) {
  const digits = String(v ?? '').replace(/\D/g, '');
  const local = digits.startsWith('91') && digits.length === 12 ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(local) ? local : null;
}

// --- appointment slots ------------------------------------------------------
const SLOT_MINUTES = 30;
const MAX_OPEN_PER_PHONE = 3;
const SLOTS_PER_TIME = 2; // two customers can be attended to at once

function slotsForDate(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  if (!BUSINESS.hours.openDays.includes(d.getDay())) return [];

  const out = [];
  const end = BUSINESS.hours.closeHour * 60 - SLOT_MINUTES;
  for (let m = BUSINESS.hours.openHour * 60; m <= end; m += SLOT_MINUTES) {
    const h = Math.floor(m / 60);
    const mm = String(m % 60).padStart(2, '0');
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    out.push({ value: `${String(h).padStart(2, '0')}:${mm}`, label: `${h12}:${mm} ${suffix}` });
  }
  return out;
}

function withinBookingWindow(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  const today = new Date(`${istNow().date}T00:00:00Z`);
  const max = new Date(today);
  max.setUTCDate(max.getUTCDate() + 60);
  return d >= today && d <= max;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

// For a free uptime monitor: answering keeps the site awake on a free plan.
app.get('/healthz', (_req, res) => res.type('text/plain').send('ok'));

app.get('/api/config', async (_req, res) => {
  res.json({
    business: {
      name: BUSINESS.name,
      tagline: BUSINESS.tagline,
      address: {
        line1: BUSINESS.address.line1,
        line2: BUSINESS.address.line2,
        area: BUSINESS.address.area,
        city: BUSINESS.address.city,
        state: BUSINESS.address.state,
        pincode: BUSINESS.address.pincode,
        full: BUSINESS.address.full,
      },
      mapsUrl: BUSINESS.mapsUrl,
      owners: BUSINESS.owners.map((o) => ({
        name: o.name,
        phone: o.phone,
        display: `+91 ${o.phone.slice(0, 5)} ${o.phone.slice(5)}`,
        tel: `tel:+91${o.phone}`,
        // The WhatsApp handset, for links the browser builds itself. Falls back
        // to the calling number for owners who use one phone for both.
        waPhone: o.whatsapp ?? o.phone,
        waDisplay: `+91 ${(o.whatsapp ?? o.phone).slice(0, 5)} ${(o.whatsapp ?? o.phone).slice(5)}`,
        whatsapp: whatsappLink(o, `Hello ${BUSINESS.name}, I found you through your website.`),
      })),
      email: BUSINESS.email.primary,
      social: BUSINESS.social,
      // Only stats with a real value reach the browser.
      stats: {
        ...BUSINESS.stats,
        items: BUSINESS.stats.items.filter((s) => s.value !== null && s.value !== undefined),
      },
      hours: BUSINESS.hours,
      assurances: BUSINESS.assurances,
      gstRate: BUSINESS.gstRate,
    },
    purity: PURITY,
    categories: CATEGORIES,
    finishes: FINISHES,
    bullion: BULLION,
    chat: chatMeta(),
    mail: { configured: isMailConfigured() },
  });
});

app.get('/api/rates', async (_req, res, next) => {
  try {
    const r = await getRates();
    res.json({ ok: true, rates: r });
  } catch (err) {
    next(err);
  }
});

app.post('/api/rates', limit('rates', 30, 60e3), requireAdmin, async (req, res, next) => {
  try {
    const rates = await setRates(req.body ?? {}, clean(req.body?.actor, 60) || 'showroom');
    res.json({ ok: true, rates });

    // After replying — nobody should wait on the post for an email run.
    runRateDropAlerts(rates, siteOrigin(req)).catch((err) => console.error('[alerts]', err));
  } catch (err) {
    next(err);
  }
});

app.post('/api/reminder/run', limit('reminder', 10, 60e3), requireAdmin, async (req, res, next) => {
  try {
    res.json({ ok: true, ...(await runReminder({ force: Boolean(req.body?.force) })) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/products', async (_req, res, next) => {
  try {
    res.json({ ok: true, ...(await getProducts()) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/testimonials', async (_req, res, next) => {
  try {
    res.json({ ok: true, ...(await getTestimonials()) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/muhurat', async (_req, res, next) => {
  try {
    res.json({ ok: true, ...(await getMuhurat()) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/quote', async (req, res, next) => {
  try {
    const rates = await getRates();
    res.json({ ok: true, quote: computePrice({ rates, ...req.body }) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/slots', async (req, res, next) => {
  try {
    const date = clean(req.query.date, 10);
    const all = slotsForDate(date);
    if (all === null) return res.status(400).json({ ok: false, error: 'Invalid date.' });
    if (!withinBookingWindow(date)) {
      return res.json({ ok: true, open: false, reason: 'outside_window', slots: [] });
    }
    if (all.length === 0) {
      return res.json({ ok: true, open: false, reason: 'closed', slots: [] });
    }

    const booked = await readJson('appointments.json', []);
    const taken = booked.filter((b) => b.date === date && b.status !== 'cancelled');
    const counts = taken.reduce((acc, b) => ((acc[b.time] = (acc[b.time] ?? 0) + 1), acc), {});

    // Don't offer a slot that has already passed today.
    const now = istNow();
    const isToday = date === now.date;
    const minutesNow = now.minutes;

    res.json({
      ok: true,
      open: true,
      slots: all.map((s) => {
        const [h, m] = s.value.split(':').map(Number);
        const past = isToday && h * 60 + m <= minutesNow + 30;
        return { ...s, available: !past && (counts[s.value] ?? 0) < SLOTS_PER_TIME };
      }),
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/appointments', limit('appt', 6, 10 * 60e3), limit('apptDay', 12, 24 * 60 * 60e3), async (req, res, next) => {
  try {
    // A hidden field no person sees or fills. A bot that fills it is turned away quietly.
    if (clean(req.body?.website, 100)) {
      return res.status(400).json({ ok: false, errors: { name: 'Something went wrong. Please try again.' } });
    }
    const name = clean(req.body?.name, 80);
    const phone = normalisePhone(req.body?.phone);
    const email = clean(req.body?.email, 254);
    const date = clean(req.body?.date, 10);
    const time = clean(req.body?.time, 5);
    const purpose = clean(req.body?.purpose, 80) || 'General enquiry';
    // Only ever reaches the message body, so real line breaks are kept.
    const notes = clean(req.body?.notes, 500, { multiline: true });

    const errors = {};
    if (name.length < 2) errors.name = 'Please enter your name.';
    if (!phone) errors.phone = 'Please enter a valid 10-digit Indian mobile number.';
    if (email && !validEmail(email)) errors.email = 'That email address does not look right.';
    if (!withinBookingWindow(date)) errors.date = 'Please choose a date within the next 60 days.';

    const slots = slotsForDate(date);
    if (!slots || slots.length === 0) {
      errors.date = errors.date ?? `${BUSINESS.hours.closedLabel} — please choose another day.`;
    } else if (!slots.some((s) => s.value === time)) {
      errors.time = 'Please choose a time from the list.';
    }

    if (Object.keys(errors).length) {
      return res.status(400).json({ ok: false, errors });
    }

    const reference = `KG-${date.replace(/-/g, '').slice(4)}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

    const label = slots.find((s) => s.value === time)?.label ?? time;
    const prettyDate = new Date(`${date}T00:00:00`).toLocaleDateString('en-IN', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

    const booking = {
      reference,
      name,
      phone,
      email: email || null,
      date,
      time,
      timeLabel: label,
      purpose,
      notes: notes || null,
      status: 'confirmed',
      createdAt: new Date().toISOString(),
    };
    // Both are saved at the same moment, so the customer is not kept waiting.
    // The slot check and the save happen together, so two people can never
    // take the last place at the same moment.
    let refusal = null;
    await update('appointments.json', [], (list) => {
      const live = list.filter((b) => b.date === date && b.status !== 'cancelled');
      const today = istNow().date;
      const open = list.filter((b) => b.phone === phone && b.status !== 'cancelled' && b.date >= today);
      if (open.length >= MAX_OPEN_PER_PHONE) {
        refusal = { phone: `This number already has ${MAX_OPEN_PER_PHONE} upcoming private viewings. Please attend one first, or call the shop to change it.` };
        return list;
      }
      if (live.some((b) => b.phone === phone)) {
        refusal = { date: 'This number already has a private viewing on that day. Please choose another date.' };
        return list;
      }
      if (live.filter((b) => b.time === time).length >= SLOTS_PER_TIME) {
        refusal = { time: 'That slot was just taken. Please pick another time.' };
        return list;
      }
      return [...list, booking];
    });
    if (refusal) return res.status(409).json({ ok: false, errors: refusal });
    const code = await issueVoucher(booking);

    /**
     * The visitor sees their code at once; nothing here waits for email. The
     * customer's copy is queued first and the showroom's about a second later,
     * because EmailJS takes one email a second. The page asks afterwards
     * whether the customer's copy went, so it never claims more than happened.
     */
    const detail = { ...booking, date: prettyDate, time: label, code };
    if (email) {
      mailStatus.set(reference, 'pending');
      setTimeout(() => mailStatus.delete(reference), 10 * 60e3).unref();
      send({ to: email, ...appointmentEmail(detail) }).then(
        (r) => mailStatus.set(reference, r.delivered ? 'sent' : 'failed'),
        () => mailStatus.set(reference, 'failed')
      );
    }
    send({ to: BUSINESS.email.primary, ...ownerAppointmentNotice(detail) }).catch((err) =>
      console.error('[appointment mail]', err)
    );

    res.json({
      ok: true,
      reference,
      date: prettyDate,
      time: label,
      code,
      emailStatus: email ? 'pending' : 'none',
      whatsapp: whatsappLink(
        BUSINESS.owners[0],
        `Hello ${BUSINESS.name}, I have booked an appointment. Reference ${reference}, ${prettyDate} at ${label}.`
      ),
    });
  } catch (err) {
    next(err);
  }
});

/** Shop owner cancels a booking: the slot opens again and the code stops working. */
app.post('/api/admin/appointments/:reference/cancel', limit('cancel', 40, 10 * 60e3), requireAdmin, async (req, res, next) => {
  try {
    const reference = clean(req.params.reference, 40);
    let found = false;
    await update('appointments.json', [], (list) =>
      list.map((b) => {
        if (b.reference !== reference || b.status === 'cancelled') return b;
        found = true;
        return { ...b, status: 'cancelled', cancelledAt: new Date().toISOString() };
      })
    );
    if (!found) return res.status(404).json({ ok: false, error: 'That booking was not found, or is already cancelled.' });
    await voidVoucher(reference);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/subscribe', limit('sub', 6, 10 * 60e3), async (req, res, next) => {
  try {
    const name = clean(req.body?.name, 80);
    const email = clean(req.body?.email, 254);

    if (!validEmail(email)) {
      return res.status(400).json({ ok: false, errors: { email: 'Please enter a valid email address.' } });
    }

    const rates = await getRates();
    const alert = validateAlertBelow(req.body?.alertBelow, rates);
    if (!alert.ok) {
      return res.status(400).json({ ok: false, errors: { alertBelow: alert.error } });
    }

    const list = await readJson('subscribers.json', []);
    const existing = list.find((s) => s.email.toLowerCase() === email.toLowerCase());

    const price = `₹${alert.value.toLocaleString('en-IN')}`;

    if (existing) {
      // Someone coming back — to change their figure, or after stopping their
      // alerts with the link — is switched back on rather than turned away.
      const wasStopped = existing.status !== 'active';
      if (wasStopped || alert.value !== existing.alertBelow) {
        existing.alertBelow = alert.value;
        existing.alertedAt = null;
        existing.status = 'active';
        existing.stopToken ||= newStopToken();
        delete existing.stoppedAt;
        await writeJson('subscribers.json', list);
        return res.json({
          ok: true,
          alreadySubscribed: true,
          message: `${wasStopped ? 'Welcome back.' : 'Updated.'} We will write to you when 22K reaches ${price}.`,
        });
      }
      return res.json({
        ok: true,
        alreadySubscribed: true,
        message: `You already have an alert for ${price} — no need to sign up again.`,
      });
    }

    const record = {
      name: name || null,
      email,
      alertBelow: alert.value,
      alertedAt: null,
      subscribedAt: new Date().toISOString(),
      status: 'active',
      stopToken: newStopToken(),
    };
    await append('subscribers.json', record);

    // Same order as bookings: the customer's welcome note first, so it is on its
    // way within a couple of seconds, then the showroom's copy. The page waits
    // for the welcome note so it can say truthfully whether it went.
    const toCustomer = send({
      to: email,
      ...welcomeEmail(name, { target: alert.value, stopUrl: stopUrlFor(siteOrigin(req), record) }),
    });
    send({ to: BUSINESS.email.primary, ...ownerSubscriberNotice(record) }).catch((err) =>
      console.error('[subscribe mail]', err)
    );
    const emailStatus = await settleWithin(toCustomer);

    const welcomeLine = {
      sent: 'You are on the list. A welcome note has been sent to your inbox.',
      pending: 'You are on the list. Your welcome note is still being sent.',
      failed: 'You are on the list. We could not send your welcome note just now.',
    }[emailStatus];

    res.json({
      ok: true,
      emailStatus,
      message:
        `${welcomeLine} We will write to you separately the day 22K reaches ${price}.`,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * The "stop these alerts" link in every alert email lands on /stop-alerts, a
 * page with a button that posts here. The link itself never stops anything:
 * mail security scanners open every link in an email to check it, so a link
 * that unsubscribed on open would quietly unsubscribe people who never asked.
 */
app.post('/api/stop-alerts', limit('stop', 10, 10 * 60e3), async (req, res, next) => {
  try {
    const { stopped } = await stopAlerts(req.body?.token);
    res.json({
      ok: true,
      stopped,
      // Either way they will get no alerts — say so plainly, without saying
      // whether any given address is on the list.
      message: stopped
        ? 'Done. You will not receive any more rate alerts from us.'
        : 'This link is not on our alert list, so you will not receive any rate alerts from us.',
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/chat', limit('chat', 30, 5 * 60e3), async (req, res, next) => {
  try {
    const message = clean(req.body?.message, 800);
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    res.json({ ok: true, ...(await chatReply(message, history)) });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Search engines
// ---------------------------------------------------------------------------

/**
 * Where this site actually lives, with no trailing slash. Both files below have
 * to name the site absolutely, so PUBLIC_URL is the answer whenever it is set.
 * Failing that we read the host off the request — behind Render's proxy the
 * original scheme survives only in x-forwarded-proto.
 */
function siteOrigin(req) {
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol;
  return `${proto}://${req.get('host')}`;
}

/**
 * Dedicated pages for the things the shop does — the rate, the jewellery, the
 * bullion, how a price is built, and where to find us.
 *
 * Registered before the single-page catch-all, so /gold-rate-ahmedabad is a
 * page in its own right rather than the front page wearing a different address.
 */
app.get('/:slug', async (req, res, next) => {
  if (!isServicePage(req.params.slug)) return next();
  try {
    const html = await renderPage(req.params.slug, siteOrigin(req));
    if (!html) return next();

    // The page carries its own JSON-LD block, which the startup scan of
    // index.html never saw and whose hash is therefore missing from the policy.
    // Restate the policy for this one response with that block's hash added,
    // rather than loosening script-src for the whole site.
    const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    const csp = res.getHeader('Content-Security-Policy');
    if (ld && typeof csp === 'string') {
      const digest = crypto.createHash('sha256').update(ld[1], 'utf8').digest('base64');
      res.setHeader(
        'Content-Security-Policy',
        csp.replace("script-src 'self'", `script-src 'self' 'sha256-${digest}'`)
      );
    }

    res.type('html').send(html);
  } catch (err) {
    next(err);
  }
});

// A plain-language summary of the shop for language models (llmstxt.org).
app.get('/llms.txt', (req, res) => {
  res.type('text/plain').send(llmsTxt(siteOrigin(req)));
});

app.get('/robots.txt', (req, res) => {
  res
    .type('text/plain')
    .send(
      [
        'User-agent: *',
        'Allow: /',
        // The rate page needs a password, and the JSON endpoints are no use to
        // anyone reading search results. Keep both out of the index.
        'Disallow: /admin',
        'Disallow: /api/',
        '',
        `Sitemap: ${siteOrigin(req)}/sitemap.xml`,
        '',
      ].join('\n')
    );
});

/**
 * One page, one entry.
 *
 * The catalogue deep links (?piece=…) are drawn by the browser out of the same
 * HTML, so listing all thirty would hand Google thirty copies of one page
 * rather than thirty pages — which counts against a site, not for it.
 */
app.get('/sitemap.xml', async (req, res, next) => {
  try {
    const { updatedAt } = await getRates();
    const lastmod = (updatedAt ?? new Date().toISOString()).slice(0, 10);
    res.type('application/xml').send(
      `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${siteOrigin(req)}/</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>daily</changefreq>
  </url>
${PAGES.map((page) => `  <url>
    <loc>${siteOrigin(req)}/${page.slug}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>`).join("\n")}
  <url>
    <loc>${siteOrigin(req)}/privacy</loc>
    <lastmod>2026-09-07</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.3</priority>
  </url>
</urlset>
`
    );
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

// three.js and motion are served from node_modules so the site works with no CDN
// and no build step. motion ships a UMD bundle, which needs no import map.
app.use(
  '/vendor/three',
  express.static(path.join(ROOT, 'node_modules/three/build'), {
    maxAge: '30d',
    immutable: true,
  })
);
app.use(
  '/vendor/motion',
  express.static(path.join(ROOT, 'node_modules/motion/dist'), {
    maxAge: '30d',
    immutable: true,
  })
);
app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ ok: false, error: 'Not found' });
  res.status(404).sendFile(path.join(ROOT, 'public', 'index.html'));
});

app.use((err, _req, res, _next) => {
  const status = err.status ?? 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({
    ok: false,
    error: status >= 500 ? 'Something went wrong at our end. Please try again.' : err.message,
  });
});

await ensureDirs();
await getRates(); // seed data/rates.json on first boot

app.listen(PORT, () => {
  const rule = '─'.repeat(64);
  console.log(`\n${rule}`);
  console.log(`  ${BUSINESS.name} — running on http://localhost:${PORT}`);
  console.log(rule);
  console.log(`  Email      ${isMailConfigured() ? `sending as ${BUSINESS.email.primary}` : 'NOT configured — mail queues to data/outbox/'}`);
  console.log(`  Chatbot    ${process.env.ANTHROPIC_API_KEY ? 'intent engine + Claude' : 'intent engine (set ANTHROPIC_API_KEY to add Claude)'}`);
  console.log(
    `  Rate page  http://localhost:${PORT}/admin  ${
      isPasswordConfigured()
        ? '(password protected)'
        : 'NO PASSWORD SET — run "npm run set-password"'
    }`
  );
  console.log(`  Admin key  ${ADMIN_TOKEN}${ADMIN_TOKEN_GENERATED ? '  (generated — set ADMIN_TOKEN in .env to keep it stable)' : ''}`);
  startReminderSchedule();
  console.log(`${rule}\n`);
});
