// Contact form handler for POST /api/contact (called from worker/index.js).
//
// 1. Always: emails the enquiry to CONTACT_TO via Resend (https://resend.com).
// 2. Only when Cloudflare Turnstile is configured AND the visitor passed it: also emails a short confirmation
//    to the visitor (Reply-To = CONTACT_TO). Without Turnstile nobody can trigger mail to an arbitrary address.
//
// 3. When NOTION_TOKEN and NOTION_DATABASE_ID are set: also saves the enquiry as a row in a Notion database (CRM),
//    see worker/notion.js. A Notion failure never fails the request: the mail is the safe route.
//
// Until RESEND_API_KEY is set the handler answers 503 and the page falls back to a prefilled mailto: link, so
// nothing is lost. Without TURNSTILE_SECRET_KEY the form works as before, minus the confirmation.
//
// Settings (Cloudflare dashboard → Workers & Pages → makeitlive → Settings → Variables and Secrets), all as *secrets*
// unless noted:
//   RESEND_API_KEY        required to send anything
//   TURNSTILE_SECRET_KEY  enables the bot check (the public site key lives in index.html, data-sitekey)
//   TURNSTILE_HOSTNAMES   optional, comma-separated hostnames a token may come from, default www.makeitlive.agency + makeitlive.agency
//   CONTACT_TO            optional, default "bookings@makeitlive.agency"
//   NOTION_TOKEN, NOTION_DATABASE_ID   optional, both needed to fill the Notion CRM (see worker/notion.js)
//   SHEETS_URL, SHEETS_SECRET          optional, both needed to add a row to a Google Sheet (see worker/sheets.js)
//   CONTACT_FROM          optional, default "Make It Live <noreply@mail.makeitlive.agency>" (domain verified in Resend)

import { saveToNotion, startStatus } from './notion.js';
import { saveToSheet } from './sheets.js';

const EVENT_TYPES = ['Corporate', 'Wedding', 'Festival', 'Private party', 'Other'];
const SERVICES = ['DJ', 'Live musician', 'Live band', 'Performers', 'Photo & video', 'Full event support'];

const NL = {
  types: { Corporate: 'Corporate', Wedding: 'Bruiloft', Festival: 'Festival', 'Private party': 'Privéfeest', Other: 'Anders' },
  services: { DJ: "DJ's", 'Live musician': 'Live musicians', 'Live band': 'Live band', Performers: 'Performers', 'Photo & video': 'Foto & video', 'Full event support': 'Full event support' }
};

const TEXT = {
  nl: {
    subject: 'Bedankt voor je aanvraag | Make It Live',
    hi: (n) => `Hoi ${n},`,
    intro: 'Bedankt voor je bericht! We hebben je aanvraag goed ontvangen en antwoorden je binnen één werkdag.',
    got: 'Dit hebben we ontvangen:',
    type: 'Type event', date: 'Datum', looking: 'Waar je naar op zoek bent', message: 'Je bericht',
    more: 'Wil je iets aanvullen? Antwoord gewoon op deze mail.',
    bye: 'Tot snel,',
    footer: 'Je ontvangt deze mail omdat je het contactformulier op www.makeitlive.agency invulde. We gebruiken je gegevens alleen om je te antwoorden. Meer info: https://www.makeitlive.agency/privacy'
  },
  en: {
    subject: 'Thank you for your enquiry | Make It Live',
    hi: (n) => `Hi ${n},`,
    intro: "Thank you for your message! We received your enquiry and will reply within one working day.",
    got: 'This is what we received:',
    type: 'Type of event', date: 'Date', looking: 'What you are looking for', message: 'Your message',
    more: 'Want to add something? Just reply to this email.',
    bye: 'Talk soon,',
    footer: 'You are receiving this email because you filled in the contact form on www.makeitlive.agency. We only use your details to reply to you. More info: https://www.makeitlive.agency/privacy'
  }
};

const clean = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
const oneLine = (v, max) => clean(v, max).replace(/\s+/g, ' ');
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const reply = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra }
  });

async function sendMail(key, payload) {
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return r.ok;
  } catch (e) {
    return false;
  }
}

async function verifyTurnstile(secret, token, ip, allowedHosts) {
  try {
    const form = new FormData();
    form.append('secret', secret);
    form.append('response', token);
    if (ip) form.append('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const d = await r.json();
    if (!d || d.success !== true) return false;
    // The token must have been issued on one of our own hostnames ('*' switches this check off, for local tests)
    if (allowedHosts.includes('*')) return true;
    return allowedHosts.includes(String(d.hostname || '').toLowerCase());
  } catch (e) {
    return false;
  }
}

function prettyDate(date, lang) {
  if (!date) return '';
  try {
    return new Date(date + 'T00:00:00Z').toLocaleDateString(lang === 'nl' ? 'nl-BE' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  } catch (e) {
    return date;
  }
}

function confirmationMail(d) {
  const t = TEXT[d.lang];
  const type = d.lang === 'nl' ? NL.types[d.type] || d.type : d.type;
  const services = d.services.map((s) => (d.lang === 'nl' ? NL.services[s] || s : s)).join(', ');
  const rows = [[t.type, type]];
  if (d.date) rows.push([t.date, prettyDate(d.date, d.lang)]);
  if (services) rows.push([t.looking, services]);

  const text = [
    t.hi(d.name), '', t.intro, '', t.got,
    ...rows.map(([k, v]) => `- ${k}: ${v}`),
    ...(d.message ? ['', `${t.message}:`, d.message] : []),
    '', t.more, '', t.bye, 'Make It Live', 'You bring the people. We Make It Live.', '', t.footer
  ].join('\n');

  const font = 'font-family:Arial,Helvetica,sans-serif;color:#17161a;';
  const html =
    `<div style="${font}max-width:560px;margin:0 auto;padding:24px;font-size:15px;line-height:1.55">` +
    `<p style="margin:0 0 16px">${esc(t.hi(d.name))}</p><p style="margin:0 0 20px">${esc(t.intro)}</p>` +
    `<p style="margin:0 0 8px;font-weight:bold;color:#7d5a1f">${esc(t.got)}</p>` +
    '<table cellpadding="4" style="border-collapse:collapse;margin:0 0 16px">' +
    rows.map(([k, v]) => `<tr><td style="color:#777;padding-right:14px">${esc(k)}</td><td>${esc(v)}</td></tr>`).join('') +
    '</table>' +
    (d.message ? `<p style="margin:0 0 4px;color:#777">${esc(t.message)}</p><p style="margin:0 0 20px;white-space:pre-wrap;border-left:3px solid #c9a24b;padding-left:12px">${esc(d.message)}</p>` : '') +
    `<p style="margin:0 0 20px">${esc(t.more)}</p><p style="margin:0">${esc(t.bye)}<br><strong>Make It Live</strong><br>` +
    '<span style="color:#7d5a1f">You bring the people. We Make It Live.</span></p>' +
    `<hr style="border:0;border-top:1px solid #e5e0d8;margin:24px 0 12px"><p style="margin:0;font-size:12px;color:#777">${esc(t.footer)}</p></div>`;
  return { subject: t.subject, text, html };
}

export async function handleContact(request, env, ctx) {
  if (request.method !== 'POST') return reply(405, { error: 'method_not_allowed' }, { Allow: 'POST' });

  let body = {};
  try { body = (await request.json()) || {}; } catch (e) { body = {}; }

  // Honeypot: real visitors never fill this in. Pretend success so bots move on.
  if (body.website) return reply(200, { ok: true });

  const callbackRequest = body.callbackRequest === true;
  const name = oneLine(body.name, 100);
  const email = callbackRequest ? '' : oneLine(body.email, 200);
  const phone = oneLine(body.phone, 40);
  const phoneCountry = oneLine(body.phoneCountry, 5);
  const nationalPhone = phone.slice(phoneCountry.length).trim();
  const phoneDigits = phone.replace(/\D/g, '');
  const validPhone = /^\+[1-9]\d{0,3}$/.test(phoneCountry) &&
    phone.startsWith(phoneCountry + ' ') && /^[0-9() .-]+$/.test(nationalPhone) &&
    nationalPhone.replace(/\D/g, '').length >= 6 && phoneDigits.length <= 15;
  const type = callbackRequest ? 'Terugbelverzoek' : EVENT_TYPES.includes(body.type) ? body.type : '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : '';
  const message = clean(body.message, 3000);
  const services = (Array.isArray(body.services) ? body.services : []).filter((s) => SERVICES.includes(s));
  const lang = body.lang === 'en' ? 'en' : 'nl';

  const validCallbackPhone = /^\+?[0-9() .-]+$/.test(phone) && phoneDigits.length >= 6 && phoneDigits.length <= 15;
  const validEnquiry = type && validPhone && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  if (!name || !(callbackRequest ? validCallbackPhone : validEnquiry)) return reply(400, { error: 'invalid' });

  const key = env.RESEND_API_KEY;
  if (!key) return reply(503, { error: 'not_configured' });

  // Bot check. When configured it is mandatory: no valid token, no mail at all.
  let human = false;
  if (env.TURNSTILE_SECRET_KEY) {
    const token = clean(body.turnstileToken, 2048);
    const hosts = (env.TURNSTILE_HOSTNAMES || 'www.makeitlive.agency,makeitlive.agency').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (!token || !(await verifyTurnstile(env.TURNSTILE_SECRET_KEY, token, request.headers.get('CF-Connecting-IP'), hosts))) {
      return reply(403, { error: 'captcha' });
    }
    human = true;
  }

  const to = env.CONTACT_TO || 'bookings@makeitlive.agency';
  const from = env.CONTACT_FROM || 'Make It Live <noreply@mail.makeitlive.agency>';

  const rows = [
    ['Name', name],
    ...(email ? [['Email', email]] : []),
    ['Mobile', phone],
    ['Event type', type],
    ['Date', date ? prettyDate(date, lang) : '-'],
    ['Looking for', services.join(', ') || '-'],
    ['Language', lang]
  ];
  const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n\n' + (message || '(no message)');
  const html =
    '<table cellpadding="6" style="font-family:Arial,sans-serif;font-size:15px">' +
    rows.map(([k, v]) => `<tr><td style="color:#777">${k}</td><td>${esc(v)}</td></tr>`).join('') +
    '</table><p style="font-family:Arial,sans-serif;font-size:15px;white-space:pre-wrap">' +
    esc(message || '(no message)') + '</p>';

  const delivered = await sendMail(key, { from, to: [to], ...(email ? { reply_to: email } : {}), subject: `Website | ${type} | ${name}`, text, html });
  if (!delivered) return reply(502, { error: 'upstream' });

  // Confirmation to the visitor: only for verified humans, and a failure here never fails the request.
  if (human && email) {
    const c = confirmationMail({ name, type, date, services, message, lang });
    const job = sendMail(key, { from, to: [email], reply_to: to, subject: c.subject, text: c.text, html: c.html });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job); else await job;
  }

  // Enquiry in the CRM (Notion) and in the Google Sheet (Dutch labels, as the team works in Dutch). Each is optional and
  // independent: errors are logged, never shown to the visitor, and the mail above is the safe route.
  const lead = {
    name, email, phone, date, message, status: startStatus(message),
    type: NL.types[type] || type,
    services: services.map((x) => NL.services[x] || x),
    lang: lang.toUpperCase()
  };
  const run = async (job) => { if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job); else await job; };
  if (env.NOTION_TOKEN && env.NOTION_DATABASE_ID) {
    await run(saveToNotion(env, lead).then(() => console.log('Notion: row saved')).catch((e) => console.error(String(e && e.message || e))));
  } else {
    console.warn('Notion: skipped, NOTION_TOKEN and/or NOTION_DATABASE_ID are not set on this Worker');
  }
  if (env.SHEETS_URL && env.SHEETS_SECRET) {
    await run(saveToSheet(env, { ...lead, services: lead.services.join(', ') }).then(() => console.log('Sheet: row saved')).catch((e) => console.error(String(e && e.message || e))));
  }
  return reply(200, { ok: true, confirmation: human && Boolean(email) });
}
