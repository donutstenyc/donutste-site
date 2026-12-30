// ZIP + map data for the licensing states, built once per server start from npm packages (zipcodes, us-atlas, d3-geo).
const STATES = ['FL', 'GA', 'AL', 'SC', 'NC', 'TN', 'MS', 'LA', 'CA', 'NY', 'NJ', 'PA', 'NV', 'NH', 'AK', 'AZ', 'AR', 'CO', 'CT', 'DE', 'DC', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'ME', 'MD', 'MA', 'MI', 'MN', 'MO', 'MT', 'NE', 'NM', 'ND', 'OH', 'OK', 'OR', 'RI', 'SD', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY'];
const FIPS = { FL: '12', GA: '13', AL: '01', SC: '45', NC: '37', TN: '47', MS: '28', LA: '22', CA: '06', NY: '36', NJ: '34', PA: '42', NV: '32', NH: '33', AK: '02', AZ: '04', AR: '05', CO: '08', CT: '09', DE: '10', DC: '11', HI: '15', ID: '16', IL: '17', IN: '18', IA: '19', KS: '20', KY: '21', ME: '23', MD: '24', MA: '25', MI: '26', MN: '27', MO: '29', MT: '30', NE: '31', NM: '35', ND: '38', OH: '39', OK: '40', OR: '41', RI: '44', SD: '46', TX: '48', UT: '49', VT: '50', VA: '51', WA: '53', WV: '54', WI: '55', WY: '56' };
// Company-only USPS ZIP names (banks, agencies) are not real cities, so they never show on the map.
const CORP = /\b(co|corp|inc|bank|accounting|finance|mastercard|insurance|lending|dept|svc|bmc|mail box|contest mail|american express|internal revenue|federal communications|return center|edison|light co|parisians|citicorp)\b|^mid florida|^defense|^first union|^amsouth|^bank of/i;
let ZIPS = null;
function zips() {
  if (ZIPS) return ZIPS;
  const codes = require('zipcodes').codes; ZIPS = {};
  for (const k of Object.keys(codes)) { const c = codes[k]; if (STATES.includes(c.state) && /^\d{5}$/.test(c.zip) && !CORP.test(c.city)) ZIPS[c.zip] = [c.city, +(+c.latitude).toFixed(3), +(+c.longitude).toFixed(3), c.state]; }
  return ZIPS;
}
const MAPS = {};
function map(st) {
  if (MAPS[st] || !FIPS[st]) return MAPS[st] || null;
  const topo = require('topojson-client'), d3 = require('d3-geo');
  const us = require('us-atlas/states-10m.json');
  const f = topo.feature(us, us.objects.states).features.find((x) => x.id === FIPS[st]);
  const W = 600, H = 440, pr = d3.geoMercator().rotate(st === 'AK' ? [150, 0] : [0, 0]).fitExtent([[10, 10], [W - 10, H - 10]], f);
  MAPS[st] = { w: W, h: H, d: d3.geoPath(pr)(f).replace(/(\d+\.\d)\d+/g, '$1'), s: pr.scale(), t: pr.translate() };
  Object.defineProperty(MAPS[st], 'pr', { value: pr });
  return MAPS[st];
}
module.exports = { zips, map, STATES };
