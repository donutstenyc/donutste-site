// Licensing portal (donutste.com/licensing/).
// 1. POST {action:'sign'}: the visitor signs the NDA with full legal name + email. The signed NDA is saved as a
//    Square customer (reference_id licensing-nda, note = signature record) and emailed to Donutste and the signer.
//    The signer gets a private link by email, so only a working email address can open the portal.
// 2. GET ?t=<link token>: opens the portal (deck, the signer's state agreement, call scheduling). Every open is
//    logged with a timestamp + IP in the customer's note.
// 3. POST {action:'link', email}: emails a fresh link to someone who already signed.
// 4. POST {action:'call', t, ...}: request a call; emailed to Donutste and saved on the customer.
const crypto = require('crypto');
const { sq, uid, send, readBody } = require('./_lib/square');
const { sendMail, esc } = require('./_lib/mail');
const DOCS = require('./_lib/licensing-docs');
const { listOrders, orderOp } = require('./_lib/backup');
const LIC = require('./_lib/license');
const OUT = require('./_lib/outreach');
const SUPA = require('./_lib/supa');
const TERR = require('./_lib/territory');

const REF = 'licensing-nda';
const SITE = 'https://www.donutste.com';
const LINK_DAYS = 30;
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n || 200);
const okEmail = (e) => /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i.test(e);
const okLegalName = (n) => /^[\p{L}][\p{L}'’.\-]*(\s+[\p{L}][\p{L}'’.\-]*)+$/u.test(n);
const nyTime = (d) => new Date(d || Date.now()).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'long' });
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0, 64);
const uaOf = (req) => clean(req.headers['user-agent'], 200);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Name parts: letters (any language), spaces, hyphens, apostrophes, periods. Capitals are fixed only when a part was
// typed all lowercase or ALL CAPS, so names like McDonald, DeSantis or van der Berg stay exactly as typed.
const namePart = (x) => String(x || '').normalize('NFC').replace(/\s+/g, ' ').trim();
const okPart = (x, min) => /^[\p{L}\p{M}]+(?:[ '’.\-][\p{L}\p{M}]*)*$/u.test(x) && (x.match(/\p{L}/gu) || []).length >= min;
const fixCaps = (x) => (x === x.toLowerCase() || x === x.toUpperCase()) ? x.toLowerCase().replace(/(^|[ \-'’.])(\p{L})/gu, (m, a, c) => a + c.toUpperCase()) : x;
const sigNorm = (x) => String(x || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
function key() { return crypto.createHash('sha256').update('donutste-licensing:' + (process.env.LICENSING_SECRET || process.env.SQUARE_ACCESS_TOKEN || '')).digest(); }
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function makeToken(p) { const body = b64u(JSON.stringify({ ...p, iat: Date.now() })); return body + '.' + b64u(crypto.createHmac('sha256', key()).update(body).digest()); }
function readToken(t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig) return null;
  const want = b64u(crypto.createHmac('sha256', key()).update(body).digest());
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  let p; try { p = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch { return null; }
  if (!p || !p.c || Date.now() - p.iat > LINK_DAYS * 864e5) return null;
  return p;
}

const ndaText = () => DOCS.nda.html;
const ndaVersion = () => DOCS.nda.version + ' (sha256 ' + sha(ndaText()).slice(0, 12) + ')';
const stateName = (code) => (DOCS.states[code] || {}).name || code;
const codesOf = (s) => [...new Set(String(s || '').toUpperCase().split(/[\s,]+/).filter((c) => DOCS.states[c]))];
const codesFromNames = (txt) => String(txt || '').split(/,\s*/).map((n) => Object.keys(DOCS.states).find((k) => DOCS.states[k].name === n.trim())).filter(Boolean);
function interestOf(note) {
  const m = /^States of interest: (.+)$/m.exec(note || '') || /^Business state: (.+)$/m.exec(note || '');
  const added = [...String(note || '').matchAll(/^Added state ([A-Za-z ]+?) \d/gm)].map((x) => x[1]);
  return [...new Set(codesFromNames(m ? m[1] : '').concat(codesFromNames(added.join(', '))))];
}

// Square notes are limited, so the access log keeps the signature record and the newest lines.
function withLine(note, line) {
  const all = (String(note || '') + '\n' + line).split('\n');
  const head = [], log = [];
  let inLog = false;
  for (const l of all) { if (!l.trim()) continue; if (l.startsWith('ACCESS LOG')) { inLog = true; continue; } (inLog || /^(Opened|Viewed|Printed|Call requested)/.test(l) ? log : head).push(l); }
  let out;
  do { out = head.join('\n') + '\nACCESS LOG (New York time)\n' + log.join('\n'); if (out.length > 4000) log.splice(0, 1); } while (out.length > 4000 && log.length);
  return out.slice(0, 4000);
}
// Two log lines can land at once (portal open + first document view), so retry on a version clash.
async function addLine(customerId, line, edit) {
  for (let i = 0; ; i++) {
    const cur = (await sq('/v2/customers/' + customerId)).customer;
    try {
      await sq('/v2/customers/' + customerId, { method: 'PUT', body: { note: withLine(edit ? edit(cur.note || '') : cur.note, line), version: cur.version } });
      return cur;
    } catch (e) { if (i >= 3) throw e; await new Promise((r) => setTimeout(r, 250 + 300 * i)); }
  }
}

function filledNda(f, when) {
  const v = { SIGNER_FULL_LEGAL_NAME: f.legalName, SIGNER_EMAIL: f.email, BUSINESS_LEGAL_NAME: f.company, SIGNER_TITLE: f.title, SIGNER_PHONE: f.phone, SIGNER_CITY: f.city,
    STATE: stateName(f.state), SIGNED_AT: when + ' (New York time)', SIGNER_IP: f.ip };
  return ndaText().replace(/<span class="blank" data-f="([A-Z_]+)">\{\{[A-Z_]+\}\}<\/span>/g, (m, k) => '<b style="background:#FFF1C9">' + esc(v[k] != null ? v[k] : '') + '</b>')
    .replace('Checkbox: ☐', 'Checkbox: ☑');
}
function signedCopy(f, when, ver) {
  return '<div style="font-family:Georgia,serif;color:#22130B;max-width:720px;margin:0 auto;line-height:1.55">' + filledNda(f, when) +
    '<hr style="margin:28px 0;border:0;border-top:1px solid #E8DACB"><p style="font-family:Arial,sans-serif;font-size:14px">' +
    '<b>Signed electronically</b><br>Full legal name: ' + esc(f.legalName) + '<br>Signature (typed): ' + esc(f.signature) + ' (matches full legal name)' +
    (f.title ? '<br>Title: ' + esc(f.title) : '') + '<br>Business: ' + esc(f.company || '(none)') + '<br>Email: ' + esc(f.email) + (f.phone ? '<br>Phone: ' + esc(f.phone) : '') +
    '<br>Business state: ' + esc(stateName(f.state)) + (f.city ? '<br>City: ' + esc(f.city) : '') +
    '<br>Signed: ' + esc(when) + ' (New York time)<br>IP address: ' + esc(f.ip) + '<br>NDA version: ' + esc(ver) + '</p></div>';
}

// Deep links from outreach emails: carry ?start=buy|call into the emailed portal link.
const startOf = (b) => (b.start === 'buy' || b.start === 'call' ? '&start=' + b.start : '');
async function sign(b, req, res) {
  const f = {
    first: fixCaps(namePart(clean(b.first, 40))), middle: b.noMiddle === true ? '' : fixCaps(namePart(clean(b.middle, 40))), last: fixCaps(namePart(clean(b.last, 60))), email: clean(b.email, 160).toLowerCase(), company: clean(b.company, 120), title: clean(b.title, 80),
    phone: clean(b.phone, 40), state: clean(b.state, 4).toUpperCase(), city: clean(b.city, 80), signature: clean(b.signature, 120),
    ip: ipOf(req), ua: uaOf(req),
  };
  f.legalName = [f.first, f.middle, f.last].filter(Boolean).join(' ');
  f.phoneDigits = f.phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  f.states = codesOf((Array.isArray(b.states) ? b.states.join(',') : b.states) || f.state);
  if (!okPart(f.first, 2) || !okPart(f.last, 2)) return send(res, 400, { error: 'Please enter your first and last legal name (letters only, at least 2 letters each).' });
  if (!f.middle && b.noMiddle !== true) return send(res, 400, { error: 'Please enter your middle name, or check “I have no middle name”.' });
  if (f.middle && !okPart(f.middle, 1)) return send(res, 400, { error: 'Please enter your middle name using letters only.' });
  if (!okEmail(f.email)) return send(res, 400, { error: 'Please enter a valid email address.' });
  if (f.phoneDigits.length !== 10) return send(res, 400, { error: 'Please enter a 10-digit phone number.' });
  if (!f.company) return send(res, 400, { error: 'Please enter the business legal name.' });
  if (!f.title) return send(res, 400, { error: 'Please add your title at the business (for example Owner).' });
  if (!f.city) return send(res, 400, { error: 'Please enter your city.' });
  if (!DOCS.states[f.state]) return send(res, 400, { error: 'Please choose the state your business is in.' });
  if (!f.states.length) return send(res, 400, { error: 'Please choose at least one state you are asking about.' });
  if (sigNorm(f.signature) !== sigNorm(f.legalName)) return send(res, 400, { error: 'Your signature must match your full legal name: ' + f.legalName });
  if (b.agree !== true) return send(res, 400, { error: 'Please check the box to agree to the NDA.' });
  if (b.agreeText !== true) return send(res, 400, { error: 'Please confirm you are authorized to sign.' });
  if (b.ndaVersion && b.ndaVersion !== ndaVersion()) return send(res, 409, { error: 'The NDA was just updated. Please reload the page and review it again.' });
  const when = nyTime(), ver = ndaVersion();
  const note = ['LICENSING NDA SIGNED (website)', 'Full legal name: ' + f.legalName, 'Signature (typed): ' + f.signature, f.title && 'Title: ' + f.title,
    'Business: ' + (f.company || '(none)'), 'Email: ' + f.email, f.phone && 'Phone: ' + f.phone, 'Business state: ' + stateName(f.state), 'States of interest: ' + f.states.map(stateName).join(', '), f.city && 'City: ' + f.city,
    'Signed: ' + when + ' (New York time)', 'IP: ' + f.ip, 'Device: ' + f.ua, 'NDA version: ' + ver, 'Email verified: not yet (verified when the emailed link is opened)'].filter(Boolean).join('\n');
  const parts = f.legalName.split(/\s+/);
  const base = { idempotency_key: uid(), given_name: parts[0], family_name: parts.slice(1).join(' '), company_name: f.company || undefined, email_address: f.email, reference_id: REF, note: withLine(note, '') };
  let cust;
  try { cust = await sq('/v2/customers', { method: 'POST', body: { ...base, phone_number: f.phone || undefined } }); }
  catch (e) { console.error('nda customer', e.message); cust = await sq('/v2/customers', { method: 'POST', body: { ...base, idempotency_key: uid() } }); }
  const id = cust.customer.id;
  if (OUT.okCode(b.r)) { const o = await OUT.signed(b.r, id).catch(() => null); if (o) await addLine(id, 'Came from outreach link for ' + o.name + ' (' + o.email + ')').catch(() => {}); }
  const copy = signedCopy(f, when, ver);
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'Licensing NDA signed: ' + f.legalName + ' (' + (f.company ? f.company + ', ' : '') + stateName(f.state) + ')', copy);
  const link = SITE + '/licensing/?t=' + makeToken({ c: id, e: f.email, s: f.states.join(',') }) + startOf(b);
  const ok = await sendMail(f.email, 'Your Private Label Our Viral Pastry Dough & Recipes portal link',
    '<div style="font-family:Arial,sans-serif;color:#22130B;max-width:620px;margin:0 auto;line-height:1.55"><p>Hi ' + esc(parts[0]) + ',</p>' +
    '<p>Thank you for signing the confidentiality agreement. Use this private link to open the licensing portal. It works for ' + LINK_DAYS + ' days and only for you, so please don’t forward it.</p>' +
    '<p style="margin:26px 0"><a href="' + esc(link) + '" style="background:#FB5588;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Open the licensing portal</a></p>' +
    '<p style="font-size:13px;color:#7A665A">Your signed copy of the NDA is below for your records.</p></div>' + copy);
  console.log('licensing nda signed', id, f.state);
  if (!ok) return send(res, 502, { error: 'Your signature was saved, but we couldn’t email your link. Please check the email address or contact orders@donutste.com.' });
  send(res, 200, { ok: true });
}

async function findSigner(email) {
  const r = await sq('/v2/customers/search', { method: 'POST', body: { limit: 10, query: { filter: { email_address: { exact: email }, reference_id: { exact: REF } }, sort: { field: 'CREATED_AT', order: 'DESC' } } } });
  return (r.customers || [])[0];
}

async function link(b, req, res) {
  const email = clean(b.email, 160).toLowerCase();
  if (!okEmail(email)) return send(res, 400, { error: 'Please enter a valid email address.' });
  const c = await findSigner(email).catch((e) => { console.error('nda search', e.message); return null; });
  if (c) {
    const l = SITE + '/licensing/?t=' + makeToken({ c: c.id, e: email, s: interestOf(c.note).join(',') }) + startOf(b);
    await sendMail(email, 'Your Private Label Our Viral Pastry Dough & Recipes portal link', '<div style="font-family:Arial,sans-serif;color:#22130B;line-height:1.55"><p>Here is your private link to the Private Label Our Viral Pastry Dough &amp; Recipes portal. It works for ' + LINK_DAYS + ' days.</p><p><a href="' + esc(l) + '">Open the licensing portal</a></p></div>');
  }
  // Same answer either way, so the form can't be used to check who has signed.
  send(res, 200, { ok: true });
}

function ndaFromNote(note) {
  const g = (k) => ((new RegExp('^' + k + ': (.*)$', 'm')).exec(note || '') || [])[1] || '';
  if (!g('Full legal name')) return '';
  const st = Object.keys(DOCS.states).find((k) => DOCS.states[k].name === g('Business state')) || '';
  const biz = g('Business');
  return filledNda({ legalName: g('Full legal name'), email: g('Email'), company: biz === '(none)' ? '' : biz, title: g('Title'), state: st, ip: g('IP') }, g('Signed').replace(/ \(New York time\)$/, ''));
}

async function open(t, req, res) {
  const p = readToken(t);
  if (!p) return send(res, 401, { error: 'This link has expired or isn’t valid. Enter your email below and we’ll send a new one.' });
  if (p.o != null) {
    const ov = SUPA.on() ? await LIC.ownerView(p).catch((e) => (console.error('owner view', e.message), null)) : null;
    if (!ov) return send(res, 401, { error: 'This link isn’t valid anymore. Please contact orders@donutste.com.' });
    await addLine(p.c, 'Owner opened license ' + nyTime() + ' (' + ov.name + ') · IP ' + ipOf(req)).catch(() => {});
    return send(res, 200, { ownerOnly: ov });
  }
  let cust;
  try {
    const when = nyTime();
    cust = await addLine(p.c, 'Opened portal ' + when + ' · IP ' + ipOf(req), (n) => n.replace('Email verified: not yet (verified when the emailed link is opened)', 'Email verified: ' + when));
  } catch (e) {
    console.error('portal open', e.message);
    cust = await sq('/v2/customers/' + p.c).then((x) => x.customer).catch(() => null);
    if (!cust) return send(res, 401, { error: 'We couldn’t find your signed NDA. Please sign again or contact orders@donutste.com.' }); }
  let license = null;
  if (SUPA.on()) {
    try { let l = await LIC.latestFor(p.c); if (l && l.status === 'signed') { const x = await LIC.checkPaid(l).catch((e) => (console.error('paid check', e.message), null)); if (x) l = { ...l, ...x }; } license = LIC.forShop(l); }
    catch (e) { console.error('license load', e.message); }
  }
  const mine = codesOf(p.s);
  const codes = mine.length ? mine : interestOf(cust.note);
  send(res, 200, {
    name: [cust.given_name, cust.family_name].filter(Boolean).join(' '), company: cust.company_name || '', email: p.e,
    stateName: codes.map(stateName).join(', '),
    agreements: codes.map((k) => { const st = DOCS.states[k]; return st.html ? { code: k, name: st.name, title: st.title, html: (DOCS.agreementBase || '') + st.html } : { code: k, name: st.name, note: st.note }; }),
    custom: DOCS.custom || null,
    coffee: DOCS.coffee || null,
    states: Object.entries(DOCS.states).map(([k, v]) => ({ code: k, name: v.name, ready: !!v.html })),
    nda: ndaFromNote(cust.note) || DOCS.nda.html,
    license,
    buy: SUPA.on(),
  });
}

const VIEWS = { deck: 'Viewed pitch deck', agreement: 'Viewed license agreement', agreementPrint: 'Printed / downloaded license agreement', nda: 'Viewed signed NDA', custom: 'Viewed custom recipe offer', coffee: 'Viewed coffee consulting offer', ndaPrint: 'Printed / downloaded signed NDA' };
async function view(b, req, res) {
  const p = readToken(b.t);
  if (!p) return send(res, 401, { error: 'expired' });
  const what = VIEWS[b.doc];
  if (!what) return send(res, 400, { error: 'Unknown document' });
  const vs = codesOf(b.state)[0];
  await addLine(p.c, what + (b.doc.startsWith('agreement') && vs ? ' (' + stateName(vs) + ')' : '') + ' ' + nyTime() + ' · IP ' + ipOf(req)).catch((e) => console.error('view log', e.message));
  send(res, 200, { ok: true });
}

async function call(b, req, res) {
  const p = readToken(b.t);
  if (!p) return send(res, 401, { error: 'Your link expired. Please request a new one.' });
  const times = (Array.isArray(b.times) ? b.times : []).map((x) => clean(x, 60)).filter(Boolean).slice(0, 3);
  const TOPICS = ['Custom recipe', 'Coffee consulting', 'Licensing the artisan dough recipe', 'Multiple locations'];
  const picked = (Array.isArray(b.topics) ? b.topics : [b.topics || b.topic]).map((x) => clean(x, 60)).filter((x) => TOPICS.includes(x));
  const topic = TOPICS.filter((x) => picked.includes(x)).join(', '), phone = clean(b.phone, 40), notes = clean(b.notes, 1200), tz = clean(b.tz, 60);
  if (!times.length) return send(res, 400, { error: 'Please pick at least one time that works for you.' });
  if (!topic) return send(res, 400, { error: 'Please tick at least one thing you want to talk about.' });
  if (phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '').length !== 10) return send(res, 400, { error: 'Please enter a 10-digit phone number.' });
  if (!phone) return send(res, 400, { error: 'Please add a phone number for the call.' });
  const when = nyTime();
  const cust = await addLine(p.c, 'Call requested ' + when + (topic ? ' [' + topic + ']' : '') + ': ' + times.join(' | ') + ' · ' + phone);
  const name = [cust.given_name, cust.family_name].filter(Boolean).join(' ');
  const lines = ['LICENSING CALL REQUEST', 'Name: ' + name, 'Business: ' + (cust.company_name || ''), 'Email: ' + p.e, 'Phone: ' + phone, topic && 'Topic: ' + topic, 'States: ' + codesOf(p.s).map(stateName).join(', '),
    'Preferred times' + (tz ? ' (' + tz + ')' : '') + ':', ...times.map((x, i) => '  ' + (i + 1) + '. ' + x), notes && 'Notes: ' + notes, 'Requested: ' + when + ' (New York time)'].filter(Boolean);
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'Licensing call request' + (topic ? ' (' + topic.toLowerCase() + ')' : '') + ': ' + name, '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5">' + lines.map(esc).join('<br>') + '</div>');
  await sendMail(p.e, 'We got your call request: Private Label Our Viral Pastry Dough & Recipes', '<div style="font-family:Arial,sans-serif;color:#22130B;line-height:1.55"><p>Hi ' + esc(cust.given_name || '') + ',</p><p>Thank you. We got your call request and will confirm one of these times by email:</p><p>' + times.map(esc).join('<br>') + '</p><p>Welcome home.</p></div>');
  send(res, 200, { ok: true });
}

async function addState(b, req, res) {
  const p = readToken(b.t);
  if (!p) return send(res, 401, { error: 'Your link expired. Please request a new one.' });
  const add = codesOf(b.state)[0];
  if (!add) return send(res, 400, { error: 'Please choose a state.' });
  const codes = codesOf(p.s + ',' + add);
  if (!codesOf(p.s).includes(add)) await addLine(p.c, 'Added state ' + stateName(add) + ' ' + nyTime() + ' · IP ' + ipOf(req));
  send(res, 200, { ok: true, t: makeToken({ c: p.c, e: p.e, s: codes.join(',') }) });
}

// ---- Admin (V): owner email + password (set by V), or an emailed link for first time / forgot password.
// Password hash (scrypt) lives on a Square customer record (reference_id donutste-admin-auth), never in plain text.
const ADMIN_HOURS = 12;          // emailed link sessions
const ADMIN_PW_DAYS = 30;        // password sessions ("keep me signed in")
const AUTH_REF = 'donutste-admin-auth';
const adminEmails = () => String(process.env.ADMIN_EMAILS || [process.env.INQUIRY_TO, process.env.ORDER_BCC].filter(Boolean).join(',')).toLowerCase().split(/[\s,]+/).filter(Boolean);
function readAdmin(t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig) return null;
  const want = b64u(crypto.createHmac('sha256', key()).update('admin:' + body).digest());
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  let p; try { p = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch { return null; }
  const life = p && p.pw ? ADMIN_PW_DAYS * 864e5 : ADMIN_HOURS * 36e5;
  if (!p || !p.adm || Date.now() - p.iat > life || !adminEmails().includes(p.e)) return null;
  return p;
}
function makeAdmin(e, pw) { const body = b64u(JSON.stringify({ adm: 1, e, pw: pw ? 1 : 0, iat: Date.now() })); return body + '.' + b64u(crypto.createHmac('sha256', key()).update('admin:' + body).digest()); }
async function authRec(email) {
  const r = await sq('/v2/customers/search', { method: 'POST', body: { limit: 10, query: { filter: { reference_id: { exact: AUTH_REF }, email_address: { exact: email } } } } });
  return (r.customers || [])[0] || null;
}
const authField = (c, k) => ((new RegExp('^' + k + ': (.*)$', 'm')).exec((c && c.note) || '') || [])[1] || '';
function hashPw(pw, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return 'scrypt$' + salt + '$' + crypto.scryptSync(pw, salt, 32).toString('hex'); }
function checkPw(pw, stored) {
  const [, salt, h] = String(stored || '').split('$');
  if (!salt || !h) return false;
  const got = Buffer.from(crypto.scryptSync(pw, salt, 32).toString('hex')), want = Buffer.from(h);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
async function saveAuth(email, c, fields) {
  const cur = { hash: authField(c, 'hash'), fails: authField(c, 'fails'), locked: authField(c, 'locked'), changed: authField(c, 'changed'), ...fields };
  const note = 'Donutste admin password (scrypt hash only). Do not edit.\n' + Object.entries(cur).map(([k, v]) => k + ': ' + (v || '')).join('\n');
  if (c) await sq('/v2/customers/' + c.id, { method: 'PUT', body: { note, version: c.version } });
  else await sq('/v2/customers', { method: 'POST', body: { idempotency_key: uid(), given_name: 'Donutste', family_name: 'Admin login', email_address: email, reference_id: AUTH_REF, note } });
}
async function adminPw(b, req, res) {
  const email = clean(b.email, 160).toLowerCase(), pw = String(b.password || '').slice(0, 200);
  const fail = () => send(res, 401, { error: 'That email and password don’t match. Use “Email me a link” if you forgot it.' });
  await new Promise((r) => setTimeout(r, 400));
  if (!okEmail(email) || !adminEmails().includes(email) || !pw) return fail();
  const c = await authRec(email);
  if (!c || !authField(c, 'hash')) return send(res, 401, { error: 'No password set yet. Tap “Email me a link”, open it, then choose “Set password”.' });
  const locked = Date.parse(authField(c, 'locked') || '') || 0;
  if (locked > Date.now()) return send(res, 429, { error: 'Too many tries. Wait 15 minutes or use “Email me a link”.' });
  if (!checkPw(pw, authField(c, 'hash'))) {
    const n = (parseInt(authField(c, 'fails'), 10) || 0) + 1;
    await saveAuth(email, c, n >= 5 ? { fails: '0', locked: new Date(Date.now() + 15 * 6e4).toISOString() } : { fails: String(n) });
    return fail();
  }
  if (authField(c, 'fails') !== '0' && authField(c, 'fails') !== '') await saveAuth(email, c, { fails: '0', locked: '' });
  send(res, 200, { a: makeAdmin(email, true) });
}
async function adminLink(b, req, res) {
  const email = clean(b.email, 160).toLowerCase();
  if (okEmail(email) && adminEmails().includes(email)) {
    const l = SITE + '/admin/?a=' + makeAdmin(email);
    await sendMail(email, 'Your Donutste admin sign-in link', '<div style="font-family:Arial,sans-serif;line-height:1.55"><p>Sign in to the Donutste admin. This link works for ' + ADMIN_HOURS + ' hours. Once you’re in, tap <b>Set password</b> to choose your own password, so you won’t need a link next time.</p><p><a href="' + esc(l) + '">Open the admin</a></p><p style="font-size:13px;color:#7A665A">Requested from IP ' + esc(ipOf(req)) + ' at ' + esc(nyTime()) + '. If this wasn’t you, ignore this email.</p></div>');
  }
  send(res, 200, { ok: true });
}
async function admin(b, req, res) {
  const p = readAdmin(b.a);
  if (!p) return send(res, 401, { error: 'Please sign in again.' });
  if (b.view === 'me') { const c = await authRec(p.e); return send(res, 200, { email: p.e, hasPw: !!authField(c, 'hash') }); }
  if (b.view === 'setpw') {
    const pw = String(b.password || '');
    if (pw.length < 10 || pw.length > 200) return send(res, 400, { error: 'Use at least 10 characters.' });
    const c = await authRec(p.e);
    await saveAuth(p.e, c, { hash: hashPw(pw), fails: '0', locked: '', changed: nyTime() + ' · IP ' + ipOf(req) });
    return send(res, 200, { ok: true, a: makeAdmin(p.e, true) });
  }
  if (b.view === 'signers') {
    const out = []; let cursor;
    do {
      const r = await sq('/v2/customers/search', { method: 'POST', body: { limit: 100, cursor, query: { filter: { reference_id: { exact: REF } }, sort: { field: 'CREATED_AT', order: 'DESC' } } } });
      (r.customers || []).forEach((c) => out.push({ id: c.id, name: [c.given_name, c.family_name].filter(Boolean).join(' '), company: c.company_name || '', email: c.email_address || '', phone: c.phone_number || '', created: c.created_at, note: c.note || '' }));
      cursor = r.cursor;
    } while (cursor && out.length < 500);
    return send(res, 200, { signers: out });
  }
  if (b.view === 'status') {
    const ST = ['New', 'Call requested', 'Contacted', 'License sent', 'Signed', 'Not a fit'];
    if (!ST.includes(b.status) || !b.id) return send(res, 400, { error: 'Bad request' });
    await addLine(clean(b.id, 80), '', (n) => n.replace(/^Status: .*$\n?/m, '').replace(/\n*$/, '') + '\nStatus: ' + b.status + ' (set ' + nyTime() + ')');
    return send(res, 200, { ok: true });
  }
  if (b.view === 'nda') {
    const c = (await sq('/v2/customers/' + clean(b.id, 80))).customer;
    if (!c || c.reference_id !== REF) return send(res, 404, { error: 'Not found' });
    const g = (k) => ((new RegExp('^' + k + ': (.*)$', 'm')).exec(c.note || '') || [])[1] || '';
    const ver = g('NDA version'), when = g('Signed').replace(/ \(New York time\)$/, '');
    const f = { legalName: g('Full legal name'), signature: g('Signature \\(typed\\)'), title: g('Title'), company: g('Business'), email: g('Email'), phone: g('Phone'),
      state: codesFromNames(g('Business state'))[0] || g('Business state'), city: g('City'), ip: g('IP') };
    const same = ver === ndaVersion();
    const html = same ? signedCopy(f, when, ver) : '<div style="font-family:Arial,sans-serif;max-width:720px;margin:0 auto;line-height:1.55"><p><b>This person signed ' + esc(ver) + '.</b> The site now uses ' + esc(ndaVersion()) + ', so the exact signed text is the copy emailed to you at signing (subject “Licensing NDA signed: ' + esc(f.legalName) + '”). Signature record:</p><pre style="white-space:pre-wrap">' + esc(c.note || '') + '</pre></div>';
    return send(res, 200, { html, exact: same });
  }
  const lctx = { addLine, makeToken, ip: ipOf(req) };
  if (b.view === 'prepare') { const r = await LIC.prepare(b, lctx); return send(res, r.error ? 400 : 200, r); }
  if (b.view === 'licenses') { if (!SUPA.on()) return send(res, 200, { licenses: [], states: [], off: true }); return send(res, 200, { licenses: await LIC.list(), states: Object.entries(DOCS.states).filter(([k, v]) => v.html).map(([k, v]) => ({ code: k, name: v.name })) }); }
  if (b.view === 'license') { const r = await LIC.adminView(b); return send(res, r.error ? 404 : 200, r); }
  if (b.view === 'countersign') { const r = await LIC.countersign(b, lctx); return send(res, r.error ? 400 : 200, r); }
  if (b.view === 'settings') return send(res, 200, await LIC.getSettings());
  if (b.view === 'savesettings') return send(res, 200, await LIC.setSettings(b));
  if (b.view === 'zipprices') return send(res, 200, await LIC.zipPrices(b));
  if (b.view === 'training') { const r = await LIC.trainingQuote(b); return send(res, r.error ? 400 : 200, r); }
  if (b.view === 'outreach') {
    if (!SUPA.on()) return send(res, 200, { rows: [], off: true });
    const paid = (await SUPA.rest('licenses?status=eq.paid&select=customer_id').catch(() => [])).map((x) => ({ customer: x.customer_id, paidAt: 1 }));
    return send(res, 200, { rows: await OUT.list(paid), notify: !!(await OUT.prefs()).notify });
  }
  if (b.view === 'outreachadd') return send(res, 200, await OUT.add(Array.isArray(b.rows) ? b.rows : []));
  if (b.view === 'outreachnotify') return send(res, 200, await OUT.setNotify(b.on === true));
  if (b.view === 'traffic') { if (!SUPA.on()) return send(res, 200, { hits: [] }); return send(res, 200, { hits: await SUPA.rest('portal_hits?select=day,kind,n&order=day.desc&limit=5000').catch(() => []) }); }
  if (b.view === 'void') { const r = await LIC.voidLic(b, lctx); return send(res, r.error ? 400 : 200, r); }
  if (b.view === 'orderop') {
    if (!['complete', 'reopen', 'delete'].includes(b.op) || !b.id) return send(res, 400, { error: 'Bad request' });
    await orderOp(clean(b.id, 80), b.op);
    return send(res, 200, { ok: true });
  }
  if (b.view === 'orders') {
    const days = Math.min(Math.max(parseInt(b.days, 10) || 14, 1), 90);
    const backup = async (why) => {
      const rows = await listOrders(days).catch((e) => { console.error(e.message); return null; });
      if (!rows) return send(res, 502, { error: why });
      send(res, 200, { days, source: 'backup', orders: rows.map((x) => ({ ...x, items: x.items || [], pickup: x.pickup || '' })) });
    };
    if (b.source === 'backup') return backup('The backup copy isn’t set up yet.');
    try {
    const locs = ((await sq('/v2/locations')).locations || []).filter((l) => l.status === 'ACTIVE');
    const names = Object.fromEntries(locs.map((l) => [l.id, l.name]));
    const out = []; let cursor;
    do {
      const r = await sq('/v2/orders/search', { method: 'POST', body: { location_ids: locs.map((l) => l.id).slice(0, 10), limit: 200, cursor, query: { filter: { date_time_filter: { created_at: { start_at: new Date(Date.now() - days * 864e5).toISOString() } } }, sort: { sort_field: 'CREATED_AT', sort_order: 'DESC' } } } });
      (r.orders || []).forEach((o) => {
        const f = (o.fulfillments || [])[0] || {}, d = f.pickup_details || f.shipment_details || f.delivery_details || {}, who = d.recipient || {};
        out.push({ id: o.id, created: o.created_at, state: o.state, location: names[o.location_id] || o.location_id, total: (o.total_money || {}).amount || 0,
          paid: (o.tenders || []).length > 0, name: who.display_name || '', email: who.email_address || '', phone: who.phone_number || '', pickup: d.pickup_at || '', note: d.note || o.note || '',
          items: (o.line_items || []).map((i) => i.quantity + ' × ' + i.name + (i.variation_name && i.variation_name !== 'Regular' ? ' (' + i.variation_name + ')' : '')) });
      });
      cursor = r.cursor;
    } while (cursor && out.length < 1000);
    return send(res, 200, { orders: out, days, source: 'square' });
    } catch (e) { console.error('admin orders', e.message); return backup('Square isn’t answering and the backup copy isn’t set up yet.'); }
  }
  send(res, 200, { email: p.e });
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') {
      const u = new URL(req.url, SITE);
      if (u.searchParams.get('nda')) return send(res, 200, { nda: ndaText(), version: ndaVersion(), states: Object.entries(DOCS.states).map(([k, v]) => ({ code: k, name: v.name })) });
      return await open(u.searchParams.get('t'), req, res);
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const b = await readBody(req);
    if (b.action === 'sign') return await sign(b, req, res);
    if (b.action === 'link') return await link(b, req, res);
    if (b.action === 'call') return await call(b, req, res);
    if (b.action === 'view') return await view(b, req, res);
    if (b.action === 'addstate') return await addState(b, req, res);
    if (b.action === 'licsign') {
      const p = readToken(b.t);
      if (!p) return send(res, 401, { error: 'Your link expired. Please request a new one.' });
      const r = await LIC.shopSign(b, { p, token: b.t, ip: ipOf(req), ua: uaOf(req), addLine, makeToken });
      return send(res, r.error ? 400 : 200, r);
    }
    if (['licquote', 'licbuy', 'licmap', 'ownersign'].includes(b.action)) {
      const p = readToken(b.t);
      if (!p) return send(res, 401, { error: 'Your link expired. Please request a new one.' });
      if (!SUPA.on()) return send(res, 400, { error: 'Buying online opens soon. Please book a call.' });
      const ctx = { p, token: b.t, ip: ipOf(req), ua: uaOf(req), addLine, makeToken };
      if (b.action === 'licmap') { const st = codesOf(b.state)[0]; return send(res, 200, { map: st ? await TERR.mapFor(st) : null }); }
      if (p.o != null && b.action !== 'ownersign') return send(res, 403, { error: 'Not allowed' });
      const r = b.action === 'licquote' ? await LIC.quote(b, ctx) : b.action === 'licbuy' ? await LIC.buy(b, ctx) : await LIC.ownerSign(b, ctx);
      return send(res, r.error && !r.fee ? 400 : 200, r);
    }
    if (b.action === 'selftest') return send(res, 200, await LIC.selftest());
    // Anonymous portal traffic: daily counts only (no IP, no cookies, nothing personal). Bots and scripts are skipped.
    if (b.action === 'oclick') {
      const ua = uaOf(req);
      if (!ua || /bot|crawl|spider|slurp|preview|headless|python|curl|wget|scan|monitor|facebookexternalhit|lighthouse/i.test(ua)) return send(res, 200, {});
      return send(res, 200, await OUT.click(String(b.r || ''), b.kind === 'call' ? 'call' : 'buy').catch(() => ({})));
    }
    if (b.action === 'hit') {
      const k = String(b.kind || ''), ua = uaOf(req);
      if (SUPA.on() && ['visit', 'buy', 'call'].includes(k) && ua && !/bot|crawl|spider|slurp|preview|headless|python|curl|wget|scan|monitor|facebookexternalhit|lighthouse/i.test(ua)) {
        await SUPA.rpc('portal_hit', { lk: k }).catch((e) => console.error('hit', e.message));
      }
      return send(res, 200, { ok: true });
    }
    if (b.action === 'adminlink') return await adminLink(b, req, res);
    if (b.action === 'adminpw') return await adminPw(b, req, res);
    if (b.action === 'admin') return await admin(b, req, res);
    send(res, 400, { error: 'Unknown action' });
  } catch (e) {
    console.error('licensing', e.message, JSON.stringify(e.square || ''));
    send(res, 500, { error: 'Something went wrong. Please try again or email orders@donutste.com.' });
  }
};
