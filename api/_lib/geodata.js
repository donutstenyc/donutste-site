// ZIP + map data for the 12 licensing states, built once per server start from npm packages (zipcodes, us-atlas, d3-geo).
const STATES = ['FL', 'GA', 'AL', 'SC', 'NC', 'TN', 'MS', 'LA', 'CA', 'NY', 'NJ', 'PA', 'NV', 'NH'];
const FIPS = { FL: '12', GA: '13', AL: '01', SC: '45', NC: '37', TN: '47', MS: '28', LA: '22', CA: '06', NY: '36', NJ: '34', PA: '42', NV: '32', NH: '33' };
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
  const W = 600, H = 440, pr = d3.geoMercator().fitExtent([[10, 10], [W - 10, H - 10]], f);
  MAPS[st] = { w: W, h: H, d: d3.geoPath(pr)(f).replace(/(\d+\.\d)\d+/g, '$1'), s: pr.scale(), t: pr.translate() };
  return MAPS[st];
}
module.exports = { zips, map, STATES };
