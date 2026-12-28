// Copy of every website order in Donutste's own Supabase table, so orders can still be seen if Square is down.
// Needs Vercel env SUPABASE_URL + SUPABASE_SERVICE_KEY. Table: supabase/orders_backup.sql. Does nothing if not set.
const on = () => process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY;
const base = () => process.env.SUPABASE_URL.replace(/\/$/, '');
const hdr = () => ({ apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' });
async function saveOrder(row) {
  if (!on()) return;
  try {
    const r = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/orders_backup', { method: 'POST', headers: { ...hdr(), Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) });
    if (!r.ok) console.error('backup save', r.status, (await r.text()).slice(0, 200));
    // Keep storage small: completed orders are removed 30 days after their pickup.
    await fetch(base() + '/rest/v1/orders_backup?state=eq.COMPLETED&pickup=lt.' + encodeURIComponent(new Date(Date.now() - 30 * 864e5).toISOString()), { method: 'DELETE', headers: hdr() }).catch(() => {});
  } catch (e) { console.error('backup save', e.message); }
}
async function listOrders(days) {
  if (!on()) return null;
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const r = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/orders_backup?select=*&created_at=gte.' + encodeURIComponent(since) + '&order=created_at.desc&limit=1000', { headers: hdr() });
  if (!r.ok) throw new Error('backup list ' + r.status);
  return r.json();
}
async function orderOp(id, op) {
  if (!on()) throw new Error('backup not set up');
  const u = base() + '/rest/v1/orders_backup?id=eq.' + encodeURIComponent(id);
  const r = op === 'delete' ? await fetch(u, { method: 'DELETE', headers: hdr() })
    : await fetch(u, { method: 'PATCH', headers: hdr(), body: JSON.stringify({ state: op === 'complete' ? 'COMPLETED' : 'PAID' }) });
  if (!r.ok) throw new Error('backup op ' + r.status);
}
module.exports = { saveOrder, listOrders, orderOp };
