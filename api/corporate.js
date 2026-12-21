// Corporate page backend.
// GET  -> corporate gift card offer (bonus window) for the page.
// POST {action:'buy'}     -> one payment for N digital gift cards of the same amount, each loaded + bonus.
// POST {action:'inquiry'} -> corporate catering / large gift card request: saved as a Square customer note + emailed.
const { sq, LOCATION_ID, uid, send, readBody } = require('./_lib/square');
const { corpOffer, corpBonus } = require('./_lib/promo');
const { sendMail, esc } = require('./_lib/mail');

const money = (c) => '$' + (c / 100).toFixed(2);
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n || 200);
const okEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

async function makeCard(cents, bonus, paymentId) {
  const gc = await sq('/v2/gift-cards', { method: 'POST', body: { idempotency_key: uid(), location_id: LOCATION_ID(), gift_card: { type: 'DIGITAL' } } });
  const id = gc.gift_card.id;
  await sq('/v2/gift-cards/activities', { method: 'POST', body: { idempotency_key: uid(), gift_card_activity: {
    type: 'ACTIVATE', location_id: LOCATION_ID(), gift_card_id: id,
    activate_activity_details: { amount_money: { amount: cents, currency: 'USD' }, buyer_payment_instrument_ids: [paymentId] },
  } } });
  let bonusFailed = false;
  // The bonus goes on in two parts, so a corporate card never looks like a home-page holiday double
  // (those are one increment equal to the card's load, and only 10 are allowed).
  const parts = bonus > 1 ? [Math.floor(bonus / 2), bonus - Math.floor(bonus / 2)] : bonus > 0 ? [bonus] : [];
  for (const part of parts) {
    await sq('/v2/gift-cards/activities', { method: 'POST', body: { idempotency_key: uid(), gift_card_activity: {
      type: 'ADJUST_INCREMENT', location_id: LOCATION_ID(), gift_card_id: id,
      adjust_increment_activity_details: { amount_money: { amount: part, currency: 'USD' }, reason: 'COMPLIMENTARY' },
    } } }).catch((e) => { console.error('corp bonus FAILED', gc.gift_card.gan, part, e.message); bonusFailed = true; });
  }
  return { gan: gc.gift_card.gan, bonusFailed };
}

// Square sends gift card numbers; we email each person a card in the company's colors with their logo.
async function uploadLogo(dataUrl, company) {
  const m = /^data:(image\/(png|jpeg|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m || m[3].length > 1400000) return null;
  const buf = Buffer.from(m[3], 'base64');
  const boundary = '----dnst' + uid().replace(/-/g, '');
  const req = JSON.stringify({ idempotency_key: uid(), image: { type: 'IMAGE', id: '#logo', image_data: { name: ('Corporate logo ' + company).slice(0, 80), caption: 'corporate gift card logo' } } });
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n' + req + '\r\n'),
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="image_file"; filename="logo.' + (m[2] === 'jpeg' ? 'jpg' : m[2]) + '"\r\nContent-Type: ' + m[1] + '\r\n\r\n'),
    buf, Buffer.from('\r\n--' + boundary + '--\r\n'),
  ]);
  const base = process.env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
  const r = await fetch(base + '/v2/catalog/images', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.SQUARE_ACCESS_TOKEN, 'Square-Version': '2024-10-17', 'Content-Type': 'multipart/form-data; boundary=' + boundary }, body }).catch(() => null);
  if (!r || !r.ok) { console.error('logo upload', r && r.status, r && (await r.text()).slice(0, 300)); return null; }
  const j = await r.json();
  return (j.image && j.image.image_data && j.image.image_data.url) || null;
}
const COLORS = { pink: ['#FB5588', '#FFFFFF'], espresso: ['#22130B', '#FBF3EA'], cream: ['#FBF3EA', '#22130B'], mint: ['#E4EFE6', '#1F3324'], navy: ['#14213D', '#FFFFFF'], gold: ['#C9A45C', '#22130B'] };
function cardEmail({ company, logoUrl, color, toName, total, cents, bonus, gan, message, from }) {
  const [bg, fg] = COLORS[color] || (/^#[0-9a-f]{6}$/i.test(color || '') ? [color, '#FFFFFF'] : COLORS.pink);
  return '<div style="font-family:Georgia,serif;color:#22130B;max-width:560px">' +
    '<p style="font-size:16px">' + (toName ? 'Hi ' + esc(toName.split(' ')[0]) + ',' : 'Hi,') + '</p><p style="font-size:16px">' + esc(company) + ' sent you a Donutste gift card.</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:520px;border-radius:18px;background:' + bg + ';color:' + fg + '"><tr><td style="padding:26px 28px">' +
    (logoUrl ? '<img src="' + esc(logoUrl) + '" alt="' + esc(company) + '" style="max-height:56px;max-width:200px;display:block;margin-bottom:14px">' : '') +
    '<div style="font-size:22px;letter-spacing:.5px">' + esc(company) + '</div>' +
    '<div style="font-size:13px;letter-spacing:3px;text-transform:uppercase;opacity:.85;margin-top:4px">Donutste gift card</div>' +
    '<div style="font-size:44px;margin:18px 0 6px">' + money(total) + '</div>' +
    (bonus ? '<div style="font-size:13px;opacity:.9">' + money(cents) + ' + ' + money(bonus) + ' holiday double</div>' : '') +
    '<div style="font-family:monospace;font-size:18px;letter-spacing:2px;margin-top:16px">' + gan.replace(/(\d{4})/g, '$1 ').trim() + '</div></td></tr></table>' +
    (message ? '<p style="font-size:16px;font-style:italic;margin-top:18px">' + esc(message) + (from ? '<br>\u2014 ' + esc(from) : '') + '</p>' : '') +
    '<p style="font-size:14px;color:#7A665A">Use your card number at checkout on <a href="https://www.donutste.com/menu/" style="color:#FB5588">donutste.com</a> or show this email at the counter.</p><p>Welcome home.</p></div>';
}

async function buy(b, res) {
  const o = corpOffer();
  const company = clean(b.company, 80), buyerName = clean(b.buyerName, 80), buyerEmail = clean(b.buyerEmail, 120), phone = clean(b.phone, 40);
  const message = clean(b.message, 300), from = clean(b.from, 80), color = clean(b.color, 20);
  // Recipients: list of {name, email}. Without a list, the buyer gets every card number (qty cards).
  const rec = (Array.isArray(b.recipients) ? b.recipients : []).map((r) => ({ name: clean(r && r.name, 80), email: clean(r && r.email, 120).toLowerCase() })).filter((r) => r.email);
  if (rec.some((r) => !okEmail(r.email))) return send(res, 400, { error: 'One of the emails doesn\u2019t look right. Please check the list.' });
  const qty = rec.length || Math.round(Number(b.qty));
  if (!(qty >= 1 && qty <= o.maxQty)) return send(res, 400, { error: 'Choose 1 to ' + o.maxQty + ' cards. For more, send us a request below.' });
  // Amount per card: same amount each, or one total split evenly (leftover cents go to the first cards).
  let amounts;
  if (b.mode === 'split') {
    const total = Math.round(Number(b.totalCents));
    const base = Math.floor(total / qty), extra = total - base * qty;
    amounts = Array.from({ length: qty }, (_, i) => base + (i < extra ? 1 : 0));
  } else amounts = Array.from({ length: qty }, () => Math.round(Number(b.cents)));
  if (amounts.some((c) => !(c >= o.minCard * 100 && c <= o.maxCard * 100))) return send(res, 400, { error: 'Each card has to be from $' + o.minCard + ' to $' + o.maxCard + '.' });
  if (!company || !buyerName || !okEmail(buyerEmail)) return send(res, 400, { error: 'Please add your company, name and email.' });
  if (!b.sourceId) return send(res, 400, { error: 'Please add a card.' });
  if (b.expectBonus && !corpBonus(amounts[0])) return send(res, 409, { error: 'The 50% bonus has ended, so we did not charge you. Please refresh to see current pricing.', ended: true });
  const total = amounts.reduce((a, c) => a + c, 0);
  if (b.expectTotal && Math.round(Number(b.expectTotal)) !== total) return send(res, 400, { error: 'The total changed. Please check your order and try again. You were not charged.' });
  // Nothing is charged if this call fails, so say so clearly.
  const pay = await sq('/v2/payments', { method: 'POST', body: {
    idempotency_key: uid(), source_id: b.sourceId, verification_token: b.verificationToken || undefined,
    amount_money: { amount: total, currency: 'USD' }, location_id: LOCATION_ID(), buyer_email_address: buyerEmail,
    note: ('Corporate gift cards: ' + company + ' (' + qty + ' cards, ' + money(total) + ')').slice(0, 500), autocomplete: true,
  } }).catch((e) => { e.notCharged = true; throw e; });
  const pid = pay.payment.id;
  const logoUrl = rec.length ? await uploadLogo(b.logo, company).catch(() => null) : null;
  // Create the cards a few at a time. Any card we fail to create is refunded automatically.
  const cards = []; let failedCents = 0, failed = 0, bonusFailed = 0, emailed = 0;
  for (let i = 0; i < qty; i += 5) {
    const idx = Array.from({ length: Math.min(5, qty - i) }, (_, k) => i + k);
    const batch = await Promise.all(idx.map((n) => { const bonus = corpBonus(amounts[n]); return makeCard(amounts[n], bonus, pid).then((c) => Object.assign(c, { n, bonus })).catch((e) => { console.error('corp card FAILED', e.message); return { n, err: true }; }); }));
    for (const c of batch) {
      const r = rec[c.n] || {}, cents = amounts[c.n];
      if (c.err) { failed++; failedCents += cents; continue; }
      if (c.bonusFailed) bonusFailed++;
      let sent = false;
      if (r.email) sent = await sendMail(r.email, company + ' sent you a Donutste gift card', cardEmail({ company, logoUrl, color, toName: r.name, total: cents + c.bonus, cents, bonus: c.bonus, gan: c.gan, message, from }));
      if (sent) emailed++;
      cards.push({ gan: c.gan, cents, bonusCents: c.bonus, name: r.name || '', email: r.email || '', emailed: sent });
    }
  }
  let refunded = 0;
  if (failedCents) {
    await sq('/v2/refunds', { method: 'POST', body: { idempotency_key: uid(), payment_id: pid, amount_money: { amount: failedCents, currency: 'USD' }, reason: 'Corporate gift cards that could not be created' } })
      .then(() => { refunded = failedCents; }).catch((e) => console.error('corp REFUND FAILED', pid, e.message));
  }
  const rows = cards.map((c, i) => '<tr><td style="padding:6px 12px 6px 0">' + (i + 1) + '</td><td style="padding:6px 12px 6px 0">' + esc(c.name || c.email || '') + (c.email && c.name ? ' &lt;' + esc(c.email) + '&gt;' : '') + '</td><td style="padding:6px 12px 6px 0">' + money(c.cents + c.bonusCents) + '</td><td style="padding:6px 0;font-family:monospace;font-size:15px;letter-spacing:1px">' + c.gan.replace(/(\d{4})/g, '$1 ').trim() + '</td></tr>').join('');
  const html = '<div style="font-family:Georgia,serif;color:#22130B"><h1 style="font-weight:400">' + esc(company) + ' gift cards</h1>' +
    '<p>' + cards.length + ' Donutste gift card' + (cards.length === 1 ? '' : 's') + ', paid ' + money(total - refunded) + '.' + (rec.length ? ' ' + emailed + ' emailed to your team.' : '') + '</p>' +
    '<table style="border-collapse:collapse;font-size:14px">' + rows + '</table>' +
    (refunded ? '<p>' + failed + ' card(s) could not be created, so we refunded ' + money(refunded) + '.</p>' : '') +
    '<p>Each card number works at checkout on donutste.com or at the counter.</p><p>Welcome home.</p></div>';
  await sendMail(buyerEmail, 'Your Donutste corporate gift cards', html);
  if (process.env.ORDER_BCC && process.env.ORDER_BCC !== buyerEmail) await sendMail(process.env.ORDER_BCC, 'Corporate gift cards sold: ' + company + ' (' + cards.length + ' cards, ' + money(total) + ')', html + '<p>Buyer: ' + esc(buyerName) + ' &lt;' + esc(buyerEmail) + '&gt; ' + esc(phone) + '</p>');
  send(res, 200, { ok: true, cards, totalCents: total, failed, refundedCents: refunded, bonusFailed, emailed, logo: !!logoUrl, receiptUrl: pay.payment.receipt_url });
}

async function inquiry(b, res) {
  const f = {
    kind: b.kind === 'cards' ? 'Corporate gift cards' : 'Corporate catering',
    company: clean(b.company, 80), name: clean(b.name, 80), email: clean(b.email, 120), phone: clean(b.phone, 40),
    date: clean(b.date, 40), guests: clean(b.guests, 20), place: clean(b.place, 160),
    wants: (Array.isArray(b.wants) ? b.wants : []).map((w) => clean(w, 40)).slice(0, 8).join(', '),
    budget: clean(b.budget, 40), message: clean(b.message, 1200),
  };
  if (!f.company || !f.name || !okEmail(f.email)) return send(res, 400, { error: 'Please add your company, name and email.' });
  const lines = [f.kind.toUpperCase() + ' REQUEST (website)', 'Company: ' + f.company, 'Contact: ' + f.name + ', ' + f.email + (f.phone ? ', ' + f.phone : ''),
    f.date && 'Date: ' + f.date, f.guests && 'People: ' + f.guests, f.place && 'Location: ' + f.place, f.wants && 'Interested in: ' + f.wants,
    f.budget && 'Budget: ' + f.budget, f.message && 'Message: ' + f.message].filter(Boolean);
  let saved = false, mailed = false;
  const parts = f.name.split(/\s+/);
  await sq('/v2/customers', { method: 'POST', body: { idempotency_key: uid(), given_name: parts[0], family_name: parts.slice(1).join(' ') || undefined,
    company_name: f.company, email_address: f.email, phone_number: f.phone || undefined, reference_id: 'corporate-inquiry', note: lines.join('\n').slice(0, 2000) } })
    .then(() => { saved = true; })
    .catch(async (e) => {
      console.error('inquiry customer', e.message);
      // A bad phone number is the usual reason Square refuses: save without it.
      await sq('/v2/customers', { method: 'POST', body: { idempotency_key: uid(), given_name: parts[0], family_name: parts.slice(1).join(' ') || undefined,
        company_name: f.company, email_address: f.email, reference_id: 'corporate-inquiry', note: lines.join('\n').slice(0, 2000) } })
        .then(() => { saved = true; }).catch((e2) => console.error('inquiry customer retry', e2.message));
    });
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) mailed = await sendMail(to, f.kind + ' request: ' + f.company, '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5">' + lines.map(esc).join('<br>') + '</div>');
  console.log('corporate inquiry', JSON.stringify(lines));
  if (!saved && !mailed) return send(res, 500, { error: 'We couldn\u2019t send your request. Please email or call us instead.' });
  if (okEmail(f.email)) await sendMail(f.email, 'We got your Donutste request', '<div style="font-family:Georgia,serif;color:#22130B"><p>Hi ' + esc(parts[0]) + ',</p><p>Thank you for thinking of Donutste for ' + esc(f.company) + '. We got your ' + esc(f.kind.toLowerCase()) + ' request and will get back to you shortly.</p><p>Welcome home.</p></div>');
  send(res, 200, { ok: true });
}

module.exports = async (req, res) => {
  if (req.method === 'GET') { res.setHeader('Cache-Control', 'no-store'); const o = corpOffer(); return send(res, 200, { active: o.active, pct: o.pct, end: o.end, minCard: o.minCard, maxCard: o.maxCard, maxQty: o.maxQty }); }
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  let b = {};
  try {
    b = await readBody(req);
    if (b.action === 'buy') return await buy(b, res);
    if (b.action === 'inquiry') return await inquiry(b, res);
    return send(res, 400, { error: 'Unknown action' });
  } catch (e) {
    console.error('corporate', e.message, JSON.stringify(e.square || ''));
    const card = e.square && e.square.find((x) => x.category === 'PAYMENT_METHOD_ERROR');
    send(res, card ? 402 : 500, { error: card ? 'Your card was declined. You were not charged. Please try another card.' : e.notCharged ? 'We couldn\u2019t charge your card, so you were not charged. Please check your card and try again.' : 'Something went wrong. If you see a charge, contact us and we will fix it right away.' });
  }
};
