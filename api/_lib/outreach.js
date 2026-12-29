// Personal outreach links: /licensing/?start=buy&r=CODE. Codes live in Supabase table "outreach".
const crypto = require('crypto');
const S = require('./supa');
const { sendMail, esc } = require('./mail');

const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
const newCode = () => [...crypto.randomBytes(8)].map((b) => ABC[b % ABC.length]).join('');
const okCode = (c) => /^[a-z0-9]{6,12}$/.test(String(c || ''));
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const okEmail = (e) => /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i.test(e);
const SITE = 'https://www.donutste.com';
const links = (code) => ({ buy: SITE + '/licensing/?start=buy&r=' + code, call: SITE + '/licensing/?start=call&r=' + code });

async function add(rows) {
  const existing = await S.rest('outreach?select=code,email');
  const byEmail = Object.fromEntries(existing.map((x) => [x.email, x.code]));
  const out = [], bad = [], ins = [];
  for (const r of (rows || []).slice(0, 2000)) {
    const name = clean(r.name, 120), email = clean(r.email, 160).toLowerCase();
    if (!name || !okEmail(email)) { bad.push(clean((r.name || '') + ', ' + (r.email || ''), 200)); continue; }
    let code = byEmail[email];
    if (!code) { code = newCode(); byEmail[email] = code; ins.push({ code, name, email }); }
    out.push({ name, email, code, ...links(code) });
  }
  for (let i = 0; i < ins.length; i += 500) await S.rest('outreach', { method: 'POST', body: ins.slice(i, i + 500), prefer: 'return=minimal' });
  return { ok: true, created: ins.length, rows: out, bad };
}

async function list(licenses) {
  const rows = await S.rest('outreach?select=*&order=created_at.desc&limit=5000');
  const paid = new Set((licenses || []).filter((l) => l.paidAt).map((l) => l.customer));
  return rows.map((r) => ({ ...r, ...links(r.code), status: paid.has(r.customer_id) ? 'Bought' : r.nda_at ? 'Signed NDA' : r.clicks ? 'Clicked' : 'Not clicked' }));
}

const prefs = async () => ((await S.rest('settings?key=eq.outreach&select=value').catch(() => []))[0] || {}).value || {};
async function setNotify(on) {
  await S.rest('settings', { method: 'POST', body: { key: 'outreach', value: { ...(await prefs()), notify: !!on }, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
  return { ok: true, notify: !!on };
}

// A click on a personal link. Returns the email so the NDA form can be prefilled.
async function click(code, kind) {
  if (!okCode(code) || !S.on()) return {};
  const rows = await S.rpc('outreach_click', { lc: code }).catch((e) => (console.error('oclick', e.message), null));
  const r = rows && rows[0];
  if (!r) return {};
  if (r.clicks === 1) {
    const p = await prefs();
    const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
    if (p.notify && to) await sendMail(to, 'Outreach click: ' + r.name, '<div style="font-family:Arial,sans-serif;line-height:1.5"><p><b>' + esc(r.name) + '</b> (' + esc(r.email) + ') just opened their ' + (kind === 'call' ? 'Book a call' : 'Buy now') + ' link for the first time.</p><p>See every shop in /admin under Outreach links.</p></div>').catch(() => {});
  }
  return { email: r.email };
}

// When an outreach shop signs the NDA, link the code to their record.
async function signed(code, customerId) {
  if (!okCode(code) || !S.on()) return null;
  const rows = await S.rest('outreach?code=eq.' + code, { method: 'PATCH', body: { customer_id: customerId, nda_at: new Date().toISOString() }, prefer: 'return=representation' }).catch(() => null);
  return rows && rows[0];
}

module.exports = { add, list, setNotify, prefs, click, signed, okCode };
