/**
 * The ₹500 making-charges code given with every private viewing.
 *
 * WHY THE CODE CHECKS ITSELF
 *   Half of the 8 characters are random and the other half are a signature of
 *   those, made with a secret only this server holds. The server can therefore
 *   tell a genuine code from an invented one even if its records were ever lost.
 *   What a signature cannot remember is whether a code was already USED, or the
 *   inbox of codes: those live in the store (store.js), which keeps them in the
 *   database when one is connected.
 */
import crypto from 'node:crypto';
import { readJson, update, isDurable } from './store.js';
import { istNow } from './time.js';

export { isDurable };

export const VOUCHER_AMOUNT = 500;

/** A code works on the day of the booked viewing, and only while the shop is open. */
export const VALID_FROM = 10 * 60 + 30; // 10:30 AM
export const VALID_TO = 20 * 60; // 8:00 PM

/**
 * Where a code stands right now (India time).
 *   used | void (booking cancelled) | upcoming (visit day not here yet) | early (visit day, shop not open yet)
 *   valid | expired (visit day gone, or shop shut on the visit day) | open (no date on record)
 */
export function voucherState(v, now = istNow()) {
  if (v.redeemedAt) return 'used';
  if (v.voidedAt) return 'void';
  if (!v.visitDate) return 'open';
  if (now.date < v.visitDate) return 'upcoming';
  if (now.date > v.visitDate) return 'expired';
  if (now.minutes < VALID_FROM) return 'early';
  if (now.minutes >= VALID_TO) return 'expired';
  return 'valid';
}

const FILE = 'vouchers.json';
// No 0/O or 1/I: the code is read aloud and typed at a shop counter.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = new RegExp(`^[${ALPHABET}]{8}$`);

const SECRET =
  process.env.VOUCHER_SECRET ||
  process.env.ADMIN_SESSION_SECRET ||
  process.env.ADMIN_PASSWORD_HASH ||
  crypto.randomBytes(32).toString('hex');

const sign = (body) =>
  [...crypto.createHmac('sha256', SECRET).update(body).digest().subarray(0, 4)]
    .map((byte) => ALPHABET[byte % 32])
    .join('');

const newCode = () => {
  const body = Array.from({ length: 4 }, () => ALPHABET[crypto.randomInt(32)]).join('');
  return body + sign(body);
};

/** Accepts what a person types: lower case, spaces, a dash in the middle. */
export const normaliseCode = (raw) =>
  String(raw ?? '').slice(0, 40).toUpperCase().replace(/[^A-Z0-9]/g, '');

const isGenuine = (code) => sign(code.slice(0, 4)) === code.slice(4);

export async function listVouchers() {
  const now = istNow();
  return [...(await readJson(FILE, []))].reverse().map((v) => ({ ...v, state: voucherState(v, now) }));
}

async function findVoucher(code) {
  return (await readJson(FILE, [])).find((v) => v.code === code) ?? null;
}

/** Make and store a code for a booking. */
export async function issueVoucher(booking) {
  const voucher = {
    code: '',
    reference: booking.reference,
    name: booking.name,
    phone: booking.phone,
    email: booking.email,
    visitDate: booking.date,
    visitTime: booking.timeLabel,
    createdAt: booking.createdAt,
    redeemedAt: null,
  };

  await update(FILE, [], (list) => {
    do voucher.code = newCode();
    while (list.some((v) => v.code === voucher.code));
    return [...list, voucher];
  });

  return voucher.code;
}

/**
 * Use a code at the counter. One code, one time.
 *   'redeemed'  take the discount off
 *   'used'      it was already taken off
 *   'early'     the viewing day (or opening time) has not come yet
 *   'expired'   the viewing day has gone, so the code no longer works
 *   'invalid'   not a code this shop issued
 */
export async function redeemVoucher(raw, now = istNow()) {
  const code = normaliseCode(raw);
  if (!CODE_RE.test(code)) return { result: 'invalid' };

  const found = await findVoucher(code);
  if (!found && !isGenuine(code)) return { result: 'invalid' };
  if (found?.redeemedAt) return { result: 'used', voucher: found };
  if (found?.voidedAt) return { result: 'void', voucher: found };
  if (found) {
    const state = voucherState(found, now);
    if (state === 'upcoming' || state === 'early') return { result: 'early', voucher: found };
    if (state === 'expired') return { result: 'expired', voucher: found };
  }

  const redeemedAt = new Date().toISOString();
  // Genuine code whose booking record has been wiped: honour it, say so, and
  // remember it from now on.
  const blank = { code, reference: null, name: null, phone: null, email: null, visitDate: null, visitTime: null, createdAt: redeemedAt };

  let outcome;
  await update(FILE, [], (list) => {
    const current = list.find((v) => v.code === code);
    if (current?.redeemedAt) {
      outcome = { result: 'used', voucher: current };
      return list;
    }
    const state = current ? voucherState(current, now) : 'open';
    if (state === 'void') {
      outcome = { result: 'void', voucher: current };
      return list;
    }
    if (state === 'upcoming' || state === 'early') {
      outcome = { result: 'early', voucher: current };
      return list;
    }
    if (state === 'expired') {
      outcome = { result: 'expired', voucher: current };
      return list;
    }
    const voucher = { ...(current ?? blank), redeemedAt };
    outcome = { result: 'redeemed', recordMissing: !current, voucher };
    return current ? list.map((v) => (v.code === code ? voucher : v)) : [...list, voucher];
  });
  return outcome;
}

/** A cancelled booking takes its code with it. Returns true if a code was voided. */
export async function voidVoucher(reference) {
  let done = false;
  await update(FILE, [], (list) =>
    list.map((v) => {
      if (v.reference !== reference || v.redeemedAt || v.voidedAt) return v;
      done = true;
      return { ...v, voidedAt: new Date().toISOString() };
    })
  );
  return done;
}
