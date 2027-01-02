// Prices the box with Square (tax included). With a code, also checks and applies the discount.
const { sq, LOCATION_ID, POPUP_LOCATION_ID, DAYS, send, readBody } = require('./_lib/square');
const { findDiscount } = require('./_lib/discount');
module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const { code, day, lines } = await readBody(req);
    let popMain = false; try { const M = require('../popup.json'); popMain = !!(M && M.date && M.mainLoc); } catch (_) {}
    const popLoc = (day === 'Pop' && !popMain) || (DAYS.find((x) => x.key === day) || {}).atPopupLoc;
    const LOC = popLoc ? POPUP_LOCATION_ID() : LOCATION_ID();
    let d = null;
    if (code) { d = await findDiscount(code, LOC); if (!d) return send(res, 404, { error: 'That code isn’t valid.' }); }
    const items = (Array.isArray(lines) ? lines : []).filter((l) => l && l.varId && Number(l.qty) > 0).slice(0, 40);
    const j = await sq('/v2/orders/calculate', { method: 'POST', body: { order: {
      location_id: LOC, pricing_options: { auto_apply_taxes: true },
      line_items: items.map((l) => ({ catalog_object_id: String(l.varId), quantity: String(Math.floor(Math.min(50, l.qty))) })),
      discounts: d ? [{ catalog_object_id: d.id, scope: 'ORDER' }] : undefined,
    } } });
    const o = j.order;
    send(res, 200, { ok: true, name: d ? d.name : '', total: Number(o.total_money.amount) / 100, off: Number((o.total_discount_money || {}).amount || 0) / 100, tax: Number((o.total_tax_money || {}).amount || 0) / 100 });
  } catch (e) { console.error("discount", e.message); send(res, 500, { error: 'Couldn’t check that code. Please try again.' }); }
};
