// Sells a Donutste digital gift card for the exact amount chosen ($10–$500).
// 1) charge the card  2) create a DIGITAL gift card  3) ACTIVATE it for that amount.
const { sq, LOCATION_ID, uid, send, readBody } = require('./_lib/square');
const { giftBonus, giftLeft, giftLabel } = require('./_lib/promo');
module.exports = async (req, res) => {
  // GET: how many promo (doubled) gift cards are left, for the site's counter.
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    if (req.query && req.query.dbg) {
      const { sq } = require('./_lib/square'); const out = {};
      for (const [k, qs] of Object.entries({ a: '', b: 'type=ADJUST_INCREMENT', c: 'type=ADJUST_INCREMENT&sort_order=DESC&limit=100', d: 'begin_time=2026-12-15T23:30:00Z&end_time=' + new Date().toISOString(), e: 'location_id=' + LOCATION_ID() })) {
        try { const j = await sq('/v2/gift-cards/activities' + (qs ? '?' + qs : '')); out[k] = 'ok ' + (j.gift_card_activities || []).length; } catch (e) { out[k] = String(e.message).slice(0, 120); }
      }
      return send(res, 200, out);
    }
    try { return send(res, 200, { left: await giftLeft() }); } catch (e) { return send(res, 200, { left: null, err: String(e.message || e).slice(0, 300) }); }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { cents, sourceId, verificationToken, buyerName, buyerEmail, toName, toEmail, message, expectBonus } = await readBody(req);
    const amt = Math.round(Number(cents));
    if (!(amt >= 1000 && amt <= 50000)) return send(res, 400, { error: 'Choose an amount from $10 to $500.' });
    if (!sourceId || !buyerEmail) return send(res, 400, { error: 'Please add your email and card.' });
    // Promo cap: check BEFORE charging. If the buyer was shown a bonus that is no longer available, don't charge.
    let bonus = giftBonus(amt);
    if (bonus > 0) {
      const left = await giftLeft().catch((e) => { console.error('giftLeft', e.message); return null; });
      if (left !== null && left <= 0) bonus = 0;
    }
    if (expectBonus && !bonus) return send(res, 409, { error: 'Sorry, all of the doubled gift cards were just claimed. You were not charged.', soldOut: true });
    const money = { amount: amt, currency: 'USD' };
    const pay = await sq('/v2/payments', { method: 'POST', body: {
      idempotency_key: uid(), source_id: sourceId, verification_token: verificationToken || undefined,
      amount_money: money, location_id: LOCATION_ID(), buyer_email_address: buyerEmail,
      note: 'Donutste gift card' + (toName ? ' for ' + String(toName).slice(0, 60) : ''), autocomplete: true,
    } });
    const gc = await sq('/v2/gift-cards', { method: 'POST', body: { idempotency_key: uid(), location_id: LOCATION_ID(), gift_card: { type: 'DIGITAL' } } });
    await sq('/v2/gift-cards/activities', { method: 'POST', body: { idempotency_key: uid(), gift_card_activity: {
      type: 'ACTIVATE', location_id: LOCATION_ID(), gift_card_id: gc.gift_card.id,
      activate_activity_details: { amount_money: money, buyer_payment_instrument_ids: [pay.payment.id] },
    } } });
    // Promo bonus (e.g. holiday double: $50+ card gets the same amount again) is loaded onto the same card.
    let bonusFailed = false;
    if (bonus > 0) {
      await sq('/v2/gift-cards/activities', { method: 'POST', body: { idempotency_key: uid(), gift_card_activity: {
        type: 'ADJUST_INCREMENT', location_id: LOCATION_ID(), gift_card_id: gc.gift_card.id,
        adjust_increment_activity_details: { amount_money: { amount: bonus, currency: 'USD' }, reason: 'COMPLIMENTARY' },
      } } }).catch((e) => { console.error('gift bonus FAILED', gc.gift_card.gan, e.message); bonusFailed = true; });
    }
    const gan = gc.gift_card.gan;
    // Optional email to the recipient/buyer through Resend (only if RESEND_API_KEY is set).
    if (process.env.RESEND_API_KEY) {
      const to = [toEmail || buyerEmail].filter(Boolean);
      const html = '<div style="font-family:Georgia,serif;color:#22130B"><h1 style="font-weight:400">A Donutste gift card' + (toName ? ' for ' + esc(toName) : '') + '</h1>' +
        '<p style="font-size:28px">$' + ((amt + bonus) / 100).toFixed(2) + '</p>' + (bonus ? '<p>Includes a $' + (bonus / 100).toFixed(2) + ' ' + giftLabel().toLowerCase() + ' match. Redeemable starting January after the new year.</p>' : '') + '<p>Card number<br><b style="font-size:20px;letter-spacing:2px">' + gan.replace(/(\d{4})/g, '$1 ').trim() + '</b></p>' +
        (message ? '<p><i>' + esc(message) + '</i>' + (buyerName ? '<br>— ' + esc(buyerName) : '') + '</p>' : '') +
        '<p>Use it at checkout on donutste.com or show it at the counter.<br>Welcome home.</p></div>';
      await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.MAIL_FROM || 'Donutste <orders@donutste.com>', to, cc: toEmail && buyerEmail !== toEmail ? [buyerEmail] : undefined, subject: 'Your Donutste gift card', html }) }).catch(() => {});
    }
    send(res, 200, { ok: true, gan, cents: amt, bonusCents: bonus, bonusFailed, receiptUrl: pay.payment.receipt_url });
  } catch (e) {
    console.error('gift-card', e.message, JSON.stringify(e.square || ''));
    const card = e.square && e.square.find((x) => x.category === 'PAYMENT_METHOD_ERROR');
    send(res, card ? 402 : 500, { error: card ? 'Your card was declined. Please try another card.' : 'We couldn’t create the gift card. You were not charged twice; please contact us if you see a charge.' });
  }
};
function esc(s) { return String(s).slice(0, 400).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
