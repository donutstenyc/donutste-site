// Server-only Supabase calls (Vercel env SUPABASE_URL + SUPABASE_SERVICE_KEY). Works with the new sb_secret_ keys and legacy JWT keys.
const on = () => !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);
const base = () => String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
function hdr(extra) {
  const k = process.env.SUPABASE_SERVICE_KEY || '';
  const h = { apikey: k, 'Content-Type': 'application/json', ...(extra || {}) };
  if (k.startsWith('eyJ')) h.Authorization = 'Bearer ' + k; // legacy service_role JWT; new sb_secret_ keys go in apikey only
  return h;
}
async function rest(path, { method = 'GET', body, prefer } = {}) {
  if (!on()) throw new Error('supabase not set up');
  const r = await fetch(base() + '/rest/v1/' + path, { method, headers: hdr(prefer ? { Prefer: prefer } : {}), body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error('supabase ' + r.status + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : null;
}
const BUCKET = 'license-ids';
async function putFile(path, buf, type) {
  if (!on()) throw new Error('supabase not set up');
  const r = await fetch(base() + '/storage/v1/object/' + BUCKET + '/' + path, { method: 'POST', headers: hdr({ 'Content-Type': type, 'x-upsert': 'false' }), body: buf });
  if (!r.ok) throw new Error('storage ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
async function fileUrl(path, secs) {
  const r = await fetch(base() + '/storage/v1/object/sign/' + BUCKET + '/' + path, { method: 'POST', headers: hdr(), body: JSON.stringify({ expiresIn: secs || 600 }) });
  if (!r.ok) throw new Error('storage sign ' + r.status);
  const j = await r.json();
  return base() + '/storage/v1' + (j.signedURL || j.signedUrl);
}
async function delFile(path) {
  await fetch(base() + '/storage/v1/object/' + BUCKET, { method: 'DELETE', headers: hdr(), body: JSON.stringify({ prefixes: [path] }) });
}
// Short lock (Supabase function try_lock / unlock, table license_locks) so two shops can't claim the last spot at the same moment.
async function rpc(fn, args) { return rest('rpc/' + fn, { method: 'POST', body: args }); }
async function lock(key, who) {
  for (let i = 0; i < 16; i++) { if (await rpc('try_lock', { lk: key, lwho: who, lsecs: 30 })) return true; await new Promise((r) => setTimeout(r, 500)); }
  return false;
}
const unlock = (key, who) => rpc('unlock', { lk: key, lwho: who });
module.exports = { rpc, lock, unlock, on, base, hdr, rest, putFile, fileUrl, delFile };
