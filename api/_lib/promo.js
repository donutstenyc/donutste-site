// Gift card bonus promos (promo.json). Dates are inclusive, in the shop's time zone.
// type "double": a card of $min to $max gets a bonus equal to its amount, for the first `limit` cards
// (counted from Square: PROMOTION increments of $min+ made since countFrom).
// Otherwise: `bonus` dollars on every `every` dollars.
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
// How many promo cards are left (null = no limit). Counts doubled cards already loaded in Square.
async function giftLeft() {
  const g = active(); if (!g || !g.limit) return null;
  // Newest first; stop once we reach activity older than countFrom (Square rejects some begin_time filters).
  const from = Date.parse(g.countFrom);
  let used = 0, cursor, older = false;
  do {
    const q = new URLSearchParams({ type: 'ADJUST_INCREMENT', sort_order: 'DESC', limit: '100' });
    if (cursor) q.set('cursor', cursor);
    const j = await sq('/v2/gift-cards/activities?' + q);
    for (const a of j.gift_card_activities || []) {
      if (Date.parse(a.created_at) < from) { older = true; continue; }
      const d = a.adjust_increment_activity_details || {};
      if (d.reason === 'PROMOTION' && d.amount_money && d.amount_money.amount >= g.min * 100) used++;
    }
    cursor = older ? null : j.cursor;
  } while (cursor);
  return Math.max(0, g.limit - used);
}
const giftLabel = () => (P.giftBonus && P.giftBonus.label) || 'Holiday';
module.exports = { giftBonus, giftLeft, giftLabel };
