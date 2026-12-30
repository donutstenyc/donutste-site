// Territory pricing + availability. ZIP data comes from api/_lib/geodata.js {zip:[USPS city, lat, lon, state]}.
// Price (V 12-30): $25K when the location ZIP's USPS city is a major city in Florida, $20K for a major city in any other state, $15K everywhere else
// (city only, not the metro). V can move single ZIPs between the three prices in /admin.
const GEO = require('./geodata');
const Z = () => GEO.zips();
const S = require('./supa');

const DEFAULTS = {
  majorCities: { FL: ['Orlando', 'Miami', 'Tampa', 'Jacksonville', 'Fort Lauderdale'], GA: ['Atlanta'], AL: ['Birmingham'], SC: ['Charleston', 'Columbia'], NC: ['Charlotte', 'Raleigh'],
    TN: ['Nashville', 'Memphis'], MS: ['Jackson'], LA: ['New Orleans', 'Baton Rouge'], CA: ['Los Angeles', 'San Francisco', 'San Diego', 'San Jose', 'Sacramento'], NY: ['New York City'], NJ: ['Newark', 'Jersey City'], PA: ['Philadelphia', 'Pittsburgh'], NV: ['Las Vegas', 'Reno'], NH: ['Manchester'],
    AK: ['Anchorage'], AZ: ['Phoenix', 'Tucson', 'Scottsdale'], AR: ['Little Rock'], CO: ['Denver', 'Colorado Springs'], CT: ['Hartford', 'New Haven', 'Stamford'], DE: ['Wilmington'], DC: ['Washington'], HI: ['Honolulu'], ID: ['Boise'], IL: ['Chicago'], IN: ['Indianapolis'], IA: ['Des Moines'], KS: ['Wichita'], KY: ['Louisville', 'Lexington'], ME: ['Portland'], MD: ['Baltimore'], MA: ['Boston', 'Cambridge'], MI: ['Detroit', 'Grand Rapids'], MN: ['Minneapolis', 'St. Paul'], MO: ['Kansas City', 'St. Louis'], MT: ['Billings'], NE: ['Omaha', 'Lincoln'], NM: ['Albuquerque'], ND: ['Fargo'], OH: ['Columbus', 'Cleveland', 'Cincinnati'], OK: ['Oklahoma City', 'Tulsa'], OR: ['Portland'], RI: ['Providence'], SD: ['Sioux Falls'], TX: ['Houston', 'Dallas', 'Austin', 'San Antonio', 'Fort Worth'], UT: ['Salt Lake City'], VT: ['Burlington'], VA: ['Virginia Beach', 'Richmond', 'Arlington'], WA: ['Seattle', 'Spokane'], WV: ['Charleston'], WI: ['Milwaukee', 'Madison'], WY: ['Cheyenne'] },
  fee25: 2500000, fee20: 2000000, fee15: 1500000, premiumStates: ['FL'], zips25: [], zips20: [], zips15: [], trainerDayFee: '', holdoverDayFee: '', perTerritory: 2,
};
let cache = null, cacheAt = 0;
async function settings() {
  if (cache && Date.now() - cacheAt < 30000) return cache;
  let v = {};
  if (S.on()) { try { const r = await S.rest('settings?key=eq.licensing&select=value'); v = (r[0] || {}).value || {}; } catch (e) { console.error('settings', e.message); } }
  cache = { ...DEFAULTS, ...v, majorCities: { ...DEFAULTS.majorCities, ...(v.majorCities || {}) } };
  // Older settings (2 prices): ZIPs moved to the old major price keep $25K, ZIPs moved to the old regular price keep $20K.
  if (!v.zips25 && v.plus25) cache.zips25 = v.plus25;
  if (!v.zips20 && v.minus25) cache.zips20 = v.minus25;
  cacheAt = Date.now();
  return cache;
}
async function saveSettings(v) {
  await S.rest('settings', { method: 'POST', body: { key: 'licensing', value: v, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
  cache = null;
}
const NYC_CITIES = ['new york', 'brooklyn', 'bronx', 'staten island'];
const isNyc = (zip) => { const z = Z()[zip]; if (!z || z[3] !== 'NY') return false; return NYC_CITIES.includes(z[0].toLowerCase()) || /^(111|113|114|116)/.test(zip) || ['11004', '11005'].includes(zip); };
const cityKey = (s) => String(s).toLowerCase().replace(/^st\.?\s+/, 'saint ').replace(/^ft\.?\s+/, 'fort ').trim();
function majorCityOf(zip, st) {
  const z = Z()[zip]; if (!z) return '';
  for (const c of st.majorCities[z[3]] || []) {
    if (/^new york city$/i.test(c) ? isNyc(zip) : cityKey(z[0]) === cityKey(c)) return c;
  }
  return '';
}
function priceOf(zip, st) {
  for (const t of [25, 20, 15]) if ((st['zips' + t] || []).includes(zip)) return { fee: st['fee' + t], major: t > 15, why: 'set by Donutste' };
  const m = majorCityOf(zip, st), z = Z()[zip];
  if (!m) return { fee: st.fee15, major: false, why: '' };
  const prem = z && (st.premiumStates || ['FL']).includes(z[3]);
  return { fee: prem ? st.fee25 : st.fee20, major: true, why: m + (prem ? ' (Florida major city)' : ' (major city)') };
}
const zipInfo = (zip) => { const z = Z()[zip]; return z ? { zip, city: z[0], lat: z[1], lon: z[2], state: z[3] } : null; };
const miles = (a, b) => { const R = 3958.8, r = Math.PI / 180, dl = (b.lat - a.lat) * r, dn = (b.lon - a.lon) * r; const h = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

// Slots: 2 licensed locations per city (USPS city of the location ZIP), at least 20 miles apart (straight line), across all states.
// A signed license holds its slot for 5 days while it waits for payment; paid licenses hold it for good.
const HOLD_DAYS = 5, MIN_MILES = 20;
async function takenLocs(excludeId) {
  if (!S.on()) return [];
  const rows = await S.rest('licenses?status=in.(signed,paid)&select=id,state,status,signed_at,fields');
  return rows.filter((r) => r.id !== excludeId && (r.status === 'paid' || Date.now() - new Date(r.signed_at).getTime() < HOLD_DAYS * 864e5))
    .map((r) => { const f = r.fields || {}; const zi = zipInfo(f.zip) || {}; return { id: r.id, state: r.state, zip: f.zip, city: f.city || zi.city, lat: f.lat || zi.lat, lon: f.lon || zi.lon, zips: String(f.zips || '').split(/\s*,\s*/).filter(Boolean) }; })
    .filter((l) => l.lat != null);
}
// Where a new shop could go. Returns '' when OK, else the reason.
async function check(state, loc, zips, excludeId) {
  const st = await settings(), locs = await takenLocs(excludeId), per = st.perTerritory || 2;
  const sameCity = locs.filter((l) => l.state === state && String(l.city).toLowerCase() === String(loc.city).toLowerCase());
  if (sameCity.length >= per) return loc.city + ' already has ' + per + ' licensed locations.';
  const near = locs.find((l) => miles(l, loc) < MIN_MILES);
  if (near) return 'This location is less than ' + MIN_MILES + ' miles from an existing licensed location. Locations must be at least ' + MIN_MILES + ' miles apart.';
  const n = {}; locs.forEach((l) => l.zips.forEach((z) => { n[z] = (n[z] || 0) + 1; }));
  const full = zips.find((z) => n[z] >= per);
  if (full) return 'ZIP ' + full + ' is already taken.';
  return '';
}
// Gone cities in a state: 2 licensed there, or every part of the city (its ZIP centers) is within 20 miles of a licensed shop.
async function goneCities(state) {
  const st = await settings(), locs = await takenLocs(), per = st.perTerritory || 2;
  if (!locs.length) return [];
  const cities = {};
  for (const [z, v] of Object.entries(Z())) if (v[3] === state) (cities[v[0]] = cities[v[0]] || []).push({ zip: z, lat: v[1], lon: v[2] });
  const out = [];
  for (const [city, all] of Object.entries(cities)) {
    // Ignore stray ZIPs filed under a city but far from it (e.g. Kennedy Space Center ZIPs listed as Orlando).
    const med = (k) => all.map((z) => z[k]).sort((x, y) => x - y)[Math.floor(all.length / 2)];
    const mid = { lat: med('lat'), lon: med('lon') };
    const zs = all.filter((z) => miles(z, mid) <= 30);
    const count = locs.filter((l) => l.state === state && String(l.city).toLowerCase() === city.toLowerCase()).length;
    const covered = zs.every((z) => locs.some((l) => miles(l, z) < MIN_MILES));
    if (count >= per || covered) out.push({ city, lat: zs.reduce((a, z) => a + z.lat, 0) / zs.length, lon: zs.reduce((a, z) => a + z.lon, 0) / zs.length });
  }
  return out.sort((a, b) => a.city.localeCompare(b.city));
}
const project = (m, lat, lon) => { if (m.pr) return m.pr([lon, lat]); const r = Math.PI / 180; return [m.t[0] + m.s * lon * r, m.t[1] - m.s * Math.log(Math.tan(Math.PI / 4 + (lat * r) / 2))]; };
// The map for one state: outline + only the gone cities (never the available ones).
async function mapFor(state) {
  const m = GEO.map(state); if (!m) return null;
  const gone = await goneCities(state);
  return { w: m.w, h: m.h, d: m.d, gone: gone.map((g) => ({ city: g.city, pt: project(m, g.lat, g.lon).map((v) => Math.round(v * 10) / 10) })) };
}
// Street address to lat/lon with the free US Census geocoder; falls back to the ZIP center.
async function geocode(address, zip) {
  try {
    const u = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=' + encodeURIComponent(address);
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 6000);
    const j = await fetch(u, { signal: ctl.signal }).then((r) => r.json()); clearTimeout(tm);
    const m = ((j.result || {}).addressMatches || [])[0];
    if (m && m.coordinates) return { lat: +m.coordinates.y.toFixed(5), lon: +m.coordinates.x.toFixed(5), how: 'street address (US Census)' };
  } catch (e) { console.error('geocode', e.message); }
  const z = zipInfo(zip);
  return z ? { lat: z.lat, lon: z.lon, how: 'ZIP center (address not found)' } : null;
}
module.exports = { get ZIPS() { return Z(); }, settings, saveSettings, priceOf, majorCityOf, zipInfo, miles, takenLocs, check, goneCities, mapFor, geocode, MIN_MILES, DEFAULTS };
