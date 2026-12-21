// Gift card bonus promos (promo.json). Dates are inclusive, in the shop's time zone.
// type "double": a card of $min to $max gets a bonus equal to its amount, for the first "limit" cards
// (counted from Square: bonus increments of $min-$max that equal the card's first load, made since countFrom).
// Otherwise: bonus dollars on every every dollars.
// Bonus money is added with Square reason COMPLIMENTARY (Square has no PROMOTION reason).
const { sq, todayIn } = require('./square');
let P = {}; try { P = require('../../promo.json'); } catch (_) {}
function active(tz) {
  const g = P.giftBonus; if (!g) return null;
  const today = todayIn(tz || 'America/New_York');
  return today < g.start || today > g.end ? null : g;
}
function giftBonus(cents, tz) {
  const g = active(tz); if (!g) return 0;
  if (g.type === 'double') return cents >= g.min * 100 && (!g.max || cents <= g.max * 100) ? cents : 0;
  return Math.floor(cents / (g.every * 100)) * g.bonus * 100;
}
// Gift card activities of one type since from, newest first (Square rejects some begin_time filters).
async function since(type, from) {
  const out = []; let cursor, older = false;
  do {
    const q = new URLSearchParams({ type, sort_order: 'DESC', limit: '100' });
    if (cursor) q.set('cursor', cursor);
    const j = await sq('/v2/gift-cards/activities?' + q);
    for (const a of j.gift_card_activities || []) {
      if (Date.parse(a.created_at) < from) { older = true; continue; }
      out.push(a);
    }
    cursor = older ? null : j.cursor;
  } while (cursor);
  return out;
}
// How many promo cards are left (null = no limit). Counts doubled cards already loaded in Square.
// Only a bonus equal to the card's first load counts (a double); corporate 50% bonuses never do.
async function giftLeft() {
  const g = active(); if (!g || !g.limit) return null;
  const from = Date.parse(g.countFrom);
  const amt = (a) => { const d = a.adjust_increment_activity_details || {}; return d.amount_money ? d.amount_money.amount : 0; };
  const inc = (await since('ADJUST_INCREMENT', from)).filter((a) => {
    const v = amt(a); return v >= g.min * 100 && (!g.max || v <= g.max * 100);
  });
  if (!inc.length) return g.limit;
  const load = {};
  for (const a of await since('ACTIVATE', from)) {
    const d = a.activate_activity_details || {};
    if (d.amount_money) load[a.gift_card_id] = d.amount_money.amount;
  }
  const used = inc.filter((a) => load[a.gift_card_id] === amt(a)).length;
  return Math.max(0, g.limit - used);
}
const giftLabel = () => (P.giftBonus && P.giftBonus.label) || 'Holiday';
// Corporate gift cards: pct% bonus on every card from start to end (inclusive).
function corpOffer(tz) {
  const c = Object.assign({ pct: 50, minCard: 10, maxCard: 500, maxQty: 100 }, P.corporate || {});
  const today = todayIn(tz || 'America/New_York');
  c.active = !!(P.corporate && today >= c.start && today <= c.end);
  return c;
}
function corpBonus(cents, tz) {
  const c = corpOffer(tz); return c.active ? Math.round(cents * c.pct / 100) : 0;
}
module.exports = { giftBonus, giftLeft, giftLabel, corpOffer, corpBonus };
