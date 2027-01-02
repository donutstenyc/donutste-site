// Live menu from Square: items in the Wednesday / Thursday / Saturday / Pop-up categories,
// pickup hours from the location's business hours, plus the current pop-up (popup.json).
const { getMenu, send } = require('./_lib/square');
module.exports = async (req, res) => {
  try {
    const m = await getMenu(req.query && (req.query.debug === 'cat' ? 'cat' : req.query.debug === '1'));
    send(res, 200, m, 'public, s-maxage=30, stale-while-revalidate=30');
  } catch (e) {
    console.error('menu', e.message);
    send(res, 502, { error: 'Menu unavailable' });
  }
};
