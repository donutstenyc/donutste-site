// License e-sign + pay. V prepares a license in /admin; the shop reviews it in the portal, uploads an ID, signs,
// then pays the exact fee through a Square payment link. Rows live in Supabase table "licenses"; IDs in the private bucket "license-ids".
const crypto = require('crypto');
const { sq, uid, LOCATION_ID } = require('./square');
const { sendMail, esc } = require('./mail');
const DOCS = require('./licensing-docs');
const S = require('./supa');
const T = require('./territory');

const SITE = 'https://www.donutste.com';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const nyTime = (d) => new Date(d || Date.now()).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'long' });
const nyDate = (d) => new Date(d || Date.now()).toLocaleDateString('en-US', { timeZone: 'America/New_York', dateStyle: 'long' });
const money = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0 });
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n || 200);
const sigNorm = (x) => String(x || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
const initialsOf = (n) => String(n || '').trim().split(/\s+/).map((w) => w[0] || '').join('').toUpperCase();
const TRAINING = { virtual: 'Virtual (included)', inperson: 'In-person (quoted and charged separately, Section 3.5)', hybrid: 'Hybrid (virtual included; in-person part quoted and charged separately, Section 3.5)' };
const TRAIN_BOLD = 'In-person training is not included in the license fee. It is quoted and charged separately based on your location, travel and lodging. Virtual training is included.';
const TRAIN_P = '<p><b>' + TRAIN_BOLD + '</b></p>';
const MAX_OWNERS = 8;
const TRAIN_RAW = '&#91;Virtual (included) / In-person (extra fees, Section 3.5) / Hybrid (extra fees for the in-person part)&#93;';
const MAX_ID = 3.2 * 1024 * 1024;
const ID_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'application/pdf': 'pdf' };

function fill(lic, extra) {
  const st = DOCS.states[lic.state];
  const f = lic.fields || {}, sg = lic.signed || {}, cs = lic.countersigned || {};
  const signedDate = lic.signed_at ? nyDate(lic.signed_at) : '';
  const own = sg.owners || [];
  const ow = {};
  for (let i = 0; i < Math.max(2, own.length); i++) {
    const o = own[i] || {}, n = i + 1, na = lic.signed && !o.name ? 'N/A' : '';
    Object.assign(ow, { ['INIT_OWNER' + n]: o.name ? o.initials : na, ['OWNER' + n + '_SIGNATURE']: o.signature ? '/s/ ' + o.signature : na, ['OWNER' + n + '_NAME']: o.name || na, ['OWNER' + n + '_SIGNED_DATE']: o.signedAt ? nyDate(o.signedAt) : na });
  }
  const v = {
    EFFECTIVE_DATE: f.effectiveDate, LICENSEE_ENTITY: f.entity, LOCATION_ADDRESS: f.address, TRAINER_DAY_FEE: f.trainerDayFee, HOLDOVER_DAY_FEE: f.holdoverDayFee,
    TERRITORY_ZIPS: f.zips, TERRITORY_NAME: f.territoryName, LICENSE_FEE: (lic.fee_cents / 100).toLocaleString('en-US', { minimumFractionDigits: lic.fee_cents % 100 ? 2 : 0 }), LICENSEE_EMAIL: lic.email,
    INIT_LICENSEE: sg.signerInitials, TRAINING_CHOICE: TRAINING[f.training] || (lic.signed ? TRAINING.virtual : ''), ...ow,
    LICENSEE_SIGNATURE: sg.signerSignature && '/s/ ' + sg.signerSignature, LICENSEE_SIGNER_NAME: sg.signerName, LICENSEE_SIGNER_TITLE: sg.signerTitle, LICENSEE_SIGNED_DATE: signedDate,
    LICENSOR_SIGNATURE: cs.signature && '/s/ ' + cs.signature, LICENSOR_SIGNER_NAME: cs.name, LICENSOR_SIGNER_TITLE: cs.title, LICENSOR_SIGNED_DATE: cs.at ? nyDate(cs.at) : '',
    ...(extra || {}),
  };
  let html = (DOCS.agreementBase || '') + st.html;
  // More than 2 owners: repeat the owner signature line and add initials for each extra owner.
  if (own.length > 2) {
    const tok = (k) => '<span class="blank" data-f="' + k + '">{{' + k + '}}</span>';
    const extraIni = own.slice(2).map((o, i) => ' Owner ' + tok('INIT_OWNER' + (i + 3))).join('');
    html = html.split(tok('INIT_OWNER2')).join(tok('INIT_OWNER2') + extraIni);
    html = html.replace(/<p>(?:(?!<\/p>)[\s\S])*data-f="OWNER2_SIGNATURE"[\s\S]*?<\/p>/, (m) => m + own.slice(2).map((o, i) => m.replace(/OWNER2_/g, 'OWNER' + (i + 3) + '_')).join(''));
  }
  return html
    .replace(TRAIN_RAW, esc(TRAINING[f.training] || TRAINING.virtual))
    .replace(/<span class="blank" data-f="([A-Z0-9_]+)">\{\{[A-Z0-9_]+\}\}<\/span>/g, (m, k) => v[k]
      ? '<b class="filled" style="background:#FFF1C9">' + esc(v[k]) + '</b>'
      : '<span class="blank" style="background:#FDE3EC;padding:0 6px;border-radius:4px">' + (/SIGNATURE|INIT_|SIGNER_NAME|SIGNER_TITLE|OWNER\d+_NAME|SIGNED_DATE/.test(k) ? 'to be signed' : '&nbsp;') + '</span>');
}

function signBlock(lic) {
  const sg = lic.signed || {};
  return '<hr style="margin:28px 0;border:0;border-top:1px solid #E8DACB"><p style="font-family:Arial,sans-serif;font-size:14px"><b>Signed electronically in the licensing portal</b><br>' +
    'Licensee: ' + esc(lic.fields.entity) + '<br>Signed by: ' + esc(sg.signerName) + ', ' + esc(sg.signerTitle) + ' (typed signature matches legal name)<br>' +
    (sg.owners || []).map((o, i) => 'Owner ' + (i + 1) + ': ' + esc(o.name) + (o.signedAt ? ', signed ' + esc(nyTime(o.signedAt)) + (o.idPath ? ' with photo ID' : '') + (o.ip ? ' · IP ' + esc(o.ip) : '') : ', <b>not signed yet</b>') + '<br>').join('') + 'Licensee signed: ' + esc(nyTime(lic.signed_at)) + ' (New York time)<br>' +
    'IP address: ' + esc(sg.ip) + '<br>Photo ID: ' + (lic.id_path ? 'uploaded and kept on file' : 'not uploaded') + '<br>Document fingerprint (sha256): ' + esc(lic.doc_sha || '') +
    (lic.countersigned ? '<br><b>Countersigned</b> by ' + esc(lic.countersigned.name) + ', ' + esc(lic.countersigned.title) + ' for Donutste Doughnuts LLC on ' + esc(nyTime(lic.countersigned.at)) : '') + '</p>';
}
const wrap = (h) => '<div style="font-family:Georgia,serif;color:#22130B;max-width:760px;margin:0 auto;line-height:1.55">' + h + '</div>';

async function latestFor(customerId) {
  const rows = await S.rest('licenses?customer_id=eq.' + encodeURIComponent(customerId) + '&status=neq.void&order=created_at.desc&limit=1');
  return rows && rows[0];
}
async function getLic(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const rows = await S.rest('licenses?id=eq.' + id + '&limit=1');
  return rows && rows[0];
}
async function patch(id, body, onlyStatus) {
  return S.rest('licenses?id=eq.' + id + (onlyStatus ? '&status=eq.' + onlyStatus : ''), { method: 'PATCH', body, prefer: 'return=representation' });
}

// What the shop sees in the portal.
function forShop(lic) {
  if (!lic) return null;
  return { id: lic.id, status: lic.status, state: lic.state, stateName: DOCS.states[lic.state].name, fee: money(lic.fee_cents), entity: lic.fields.entity,
    html: fill(lic) + (lic.signed ? signBlock(lic) : ''), payUrl: lic.status === 'signed' ? lic.pay_url : '', paidAt: lic.paid_at ? nyTime(lic.paid_at) : '', receiptUrl: lic.receipt_url || '',
    ownersWaiting: ((lic.signed || {}).owners || []).filter((o) => !o.signedAt).map((o) => o.name), training: (lic.fields || {}).training || '' };
}

// ---- Admin
async function prepare(b, ctx) {
  const id = clean(b.id, 80);
  const c = (await sq('/v2/customers/' + id)).customer;
  if (!c || c.reference_id !== 'licensing-nda') throw Object.assign(new Error('Signer not found'), { http: 404 });
  const st = clean(b.state, 4).toUpperCase();
  if (!DOCS.states[st] || !DOCS.states[st].html) return { error: 'Please choose a state with an approved agreement.' };
  const fee = Math.round(parseFloat(String(b.fee).replace(/[$,]/g, '')) * 100);
  if (!(fee >= 100000 && fee <= 10000000)) return { error: 'Please enter the license fee in dollars (for example 20000).' };
  const f = {
    entity: clean(b.entity, 160), address: clean(b.address, 200), zips: clean(b.zips, 300), territoryName: clean(b.territoryName, 120),
    effectiveDate: clean(b.effectiveDate, 40), holdoverDayFee: clean(b.holdoverDayFee, 20).replace(/^\$/, ''),
    training: TRAINING[b.training] ? b.training : 'virtual', ownerNames: clean(b.ownerNames, 160),
  };
  for (const [k, label] of [['entity', 'the business legal name'], ['address', 'the approved location address'], ['zips', 'the territory ZIP codes'], ['territoryName', 'the territory name'], ['effectiveDate', 'the effective date']])
    if (!f[k]) return { error: 'Please enter ' + label + '.' };
  if (!/^\d{5}(\s*,\s*\d{5})*$/.test(f.zips)) return { error: 'ZIP codes must be 5 digits, separated by commas.' };
  f.zip = f.zips.split(/\s*,\s*/)[0];
  const zi = T.zipInfo(f.zip);
  if (!zi || zi.state !== st) return { error: 'The first ZIP should be the location’s own ZIP, in ' + DOCS.states[st].name + '.' };
  f.city = zi.city;
  const geo = await T.geocode(f.address, f.zip); Object.assign(f, { lat: geo.lat, lon: geo.lon, geoHow: geo.how });
  const why = await T.check(st, { city: f.city, lat: f.lat, lon: f.lon }, f.zips.split(/\s*,\s*/));
  if (why && b.force !== 'on') return { error: why + ' (Tick “Send anyway” to override.)' };
  const email = String(c.email_address || '').toLowerCase();
  const rows = await S.rest('licenses', { method: 'POST', body: { customer_id: id, email, state: st, fields: f, fee_cents: fee }, prefer: 'return=representation' });
  const lic = rows[0];
  await ctx.addLine(id, '', (n) => n.replace(/^Status: .*$\n?/m, '').replace(/\n*$/, '') + '\nLicense prepared ' + nyTime() + ': ' + DOCS.states[st].name + ', ' + money(fee) + ', ZIPs ' + f.zips + '\nStatus: License sent (set ' + nyTime() + ')');
  const link = SITE + '/licensing/?t=' + ctx.makeToken({ c: id, e: email, s: st }) + '#license';
  const ok = await sendMail(email, 'Your license is ready to review and sign: Private Label Our Viral Pastry Dough & Recipes',
    '<div style="font-family:Arial,sans-serif;color:#22130B;max-width:620px;margin:0 auto;line-height:1.55"><p>Hi ' + esc(c.given_name || '') + ',</p>' +
    '<p>Your license agreement for ' + esc(f.entity) + ' is ready in the licensing portal. Please review it, upload a photo ID and sign. After you sign, you can pay the ' + esc(money(fee)) + ' license fee right in the portal (due within 5 days of signing).</p>' +
    '<p style="margin:26px 0"><a href="' + esc(link) + '" style="background:#FB5588;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Review and sign your license</a></p>' +
    '<p style="font-size:13px;color:#7A665A">This private link works for 30 days and only for you, so please don’t forward it.</p></div>');
  return { ok: true, id: lic.id, emailed: !!ok };
}

async function list() {
  const rows = await S.rest('licenses?status=neq.void&order=created_at.desc&limit=300');
  for (const r of rows) { if (r.status === 'signed') { const p = await checkPaid(r).catch(() => null); if (p) Object.assign(r, p); } if ((r.fields || {}).trainingQuote) await trainingPaid(r).catch(() => null); }
  return rows.map((r) => ({ id: r.id, customer: r.customer_id, email: r.email, status: r.status, state: DOCS.states[r.state] ? DOCS.states[r.state].name : r.state, fee: money(r.fee_cents), entity: r.fields.entity,
    zips: r.fields.zips, geo: r.fields.geoHow || '', selfServe: !!r.fields.selfServe, trainingChoice: TRAINING[r.fields.training] || '', needsQuote: r.status !== 'prepared' && /inperson|hybrid/.test(r.fields.training || '') && !r.fields.trainingQuote, training: r.fields.trainingQuote ? { amount: money(r.fields.trainingQuote.amount), what: r.fields.trainingQuote.what, paid: !!r.fields.trainingQuote.paidAt, url: r.fields.trainingQuote.url } : null, ownersWaiting: ((r.signed || {}).owners || []).filter((o) => !o.signedAt).map((o) => o.name), created: r.created_at, signedAt: r.signed_at, paidAt: r.paid_at, receiptUrl: r.receipt_url, hasId: !!r.id_path, countersigned: !!r.countersigned, payUrl: r.status === 'signed' ? r.pay_url : '' }));
}
async function adminView(b) {
  const lic = await getLic(b.lid);
  if (!lic) return { error: 'Not found' };
  const ids = [];
  if (lic.id_path) ids.push({ who: 'Signer: ' + lic.signed.signerName, url: await S.fileUrl(lic.id_path, 600).catch(() => ''), type: lic.signed.idType });
  for (const o of (lic.signed || {}).owners || []) if (o.idPath && !o.isSigner) ids.push({ who: 'Owner: ' + o.name, url: await S.fileUrl(o.idPath, 600).catch(() => ''), type: o.idType || '' });
  return { html: wrap(fill(lic) + (lic.signed ? signBlock(lic) : '')), ids, geo: lic.fields.geoHow || '' };
}
async function countersign(b, ctx) {
  const lic = await getLic(b.lid);
  if (!lic || !['signed', 'paid'].includes(lic.status)) return { error: 'The shop has to sign first.' };
  const waiting = ((lic.signed || {}).owners || []).filter((o) => !o.signedAt).map((o) => o.name);
  if (waiting.length) return { error: 'Still waiting for the owner covenant from ' + waiting.join(' and ') + '.' };
  const name = clean(b.name, 100), title = clean(b.title, 60), signature = clean(b.signature, 100);
  if (!name || !title) return { error: 'Please enter your name and title.' };
  if (sigNorm(signature) !== sigNorm(name)) return { error: 'Your typed signature must match your name.' };
  const cs = { name, title, signature, at: new Date().toISOString(), ip: ctx.ip };
  const rows = await patch(lic.id, { countersigned: cs });
  const done = rows[0];
  const html = wrap(fill(done) + signBlock(done));
  await sendMail(done.email, 'Your fully signed license: Private Label Our Viral Pastry Dough & Recipes', '<div style="font-family:Arial,sans-serif;color:#22130B;line-height:1.55"><p>Your license has been countersigned by Donutste Doughnuts LLC. Your fully signed copy is below for your records.</p></div>' + html);
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'License countersigned: ' + done.fields.entity, html);
  await ctx.addLine(done.customer_id, 'License countersigned ' + nyTime() + ' by ' + name).catch(() => {});
  return { ok: true };
}
async function voidLic(b, ctx) {
  const lic = await getLic(b.lid);
  if (!lic || lic.status === 'paid') return { error: 'A paid license can’t be cancelled here.' };
  await patch(lic.id, { status: 'void' });
  if (lic.pay_link_id) await sq('/v2/online-checkout/payment-links/' + lic.pay_link_id, { method: 'DELETE' }).catch(() => {});
  await ctx.addLine(lic.customer_id, 'License cancelled ' + nyTime()).catch(() => {});
  return { ok: true };
}

// ---- Shop
async function saveId(file, prefix) {
  const type = String((file || {}).type || '').toLowerCase();
  if (!ID_TYPES[type]) return { error: 'Please upload a photo or PDF of a government-issued photo ID.' };
  const buf = Buffer.from(String(file.data || ''), 'base64');
  if (buf.length < 2000 || buf.length > MAX_ID) return { error: 'The ID file must be under 3 MB. Try a smaller photo.' };
  const path = prefix + '-' + Date.now() + '.' + ID_TYPES[type];
  await S.putFile(path, buf, type);
  return { path, type, sha: sha(buf).slice(0, 16) };
}
const ownerLink = (ctx, lic, k) => SITE + '/licensing/?t=' + ctx.makeToken({ c: lic.customer_id, e: lic.signed.owners[k].email, s: lic.state, o: lic.id, k }) + '#license';

async function shopSign(b, ctx) {
  const lic = await getLic(b.lid);
  if (!lic || lic.customer_id !== ctx.p.c || ctx.p.o || lic.status !== 'prepared') return { error: 'This license isn’t ready to sign. Please reload the page.' };
  const s = { signerName: clean(b.signerName, 100), signerTitle: clean(b.signerTitle, 60), signerSignature: clean(b.signerSignature, 100), signerInitials: clean(b.signerInitials, 6).toUpperCase() };
  if (s.signerName.split(' ').length < 2) return { error: 'Please enter your full legal name.' };
  if (!s.signerTitle) return { error: 'Please enter your title (for example Owner).' };
  if (sigNorm(s.signerSignature) !== sigNorm(s.signerName)) return { error: 'Your signature must match your full legal name: ' + s.signerName };
  if (s.signerInitials !== initialsOf(s.signerName)) return { error: 'Please type your initials (' + initialsOf(s.signerName) + ').' };
  // Owners (any number, up to MAX_OWNERS). The signer can be an owner; other owners get their own link to sign and upload an ID.
  const owners = [];
  const listed = Array.isArray(b.owners) ? b.owners : [1, 2].map((k) => ({ name: b['owner' + k + 'Name'], email: b['owner' + k + 'Email'] }));
  if (listed.length > MAX_OWNERS) return { error: 'Please list up to ' + MAX_OWNERS + ' owners. Book a call if the business has more.' };
  for (let i = 0; i < listed.length; i++) {
    const k = i + 1, name = clean((listed[i] || {}).name, 100), email = clean((listed[i] || {}).email, 160).toLowerCase();
    if (!name && !email) continue;
    if (name.split(' ').length < 2) return { error: 'Please enter owner ' + k + '’s full legal name.' };
    const me = sigNorm(name) === sigNorm(s.signerName);
    if (!me && !/^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i.test(email)) return { error: 'Please enter an email for ' + name + ' so they can sign.' };
    if (owners.some((o) => sigNorm(o.name) === sigNorm(name))) return { error: name + ' is listed twice.' };
    owners.push({ name, email: me ? lic.email : email, isSigner: me });
  }
  if (!owners.length) return { error: 'Please list at least one owner of the business.' };
  if (b.agree !== true) return { error: 'Please check the box to agree to the license agreement.' };
  if (b.authorized !== true) return { error: 'Please confirm you are authorized to sign for the business.' };
  const f = lic.fields || {};
  const why0 = await T.check(lic.state, { city: f.city, lat: f.lat, lon: f.lon }, String(f.zips || '').split(/\s*,\s*/).filter(Boolean), lic.id);
  if (why0 && f.zip) return { error: why0 + ' Please book a call and we’ll help you find an open area.' };
  const id = await saveId(b.idFile, lic.id + '/signer');
  if (id.error) return id;
  const now = new Date().toISOString();
  owners.forEach((o) => { if (o.isSigner) Object.assign(o, { signature: s.signerSignature, initials: s.signerInitials, signedAt: now, ip: ctx.ip, idPath: id.path }); });
  Object.assign(s, { ip: ctx.ip, device: ctx.ua, idType: id.type, idSha: id.sha, owners });
  const fields = { ...f, effectiveDate: f.effectiveDate || nyDate(now) };
  const draft = { ...lic, fields, signed: s, signed_at: now, id_path: id.path };
  const docSha = sha(fill(draft));
  // Claim the spot atomically: one signer per state at a time re-checks availability and marks the license signed (the 5-day hold).
  const lock = await S.lock('lic-' + lic.state, lic.id);
  if (!lock) return { error: 'Someone else is signing for this area right now. Please try again in a minute.' };
  let held;
  try {
    const why = await T.check(lic.state, { city: f.city, lat: f.lat, lon: f.lon }, String(f.zips || '').split(/\s*,\s*/).filter(Boolean), lic.id);
    if (why && f.zip) return { error: why + ' Please book a call and we’ll help you find an open area.' };
    held = await patch(lic.id, { status: 'signed', fields, signed: s, signed_at: now, id_path: id.path, doc_sha: docSha }, 'prepared');
  } finally { await S.unlock('lic-' + lic.state, lic.id).catch(() => {}); }
  if (!held || !held.length) return { error: 'This license was already signed. Please reload the page.' };
  const back = SITE + '/licensing/?t=' + ctx.token + '#license';
  let pl = null;
  try {
    const loc = LOCATION_ID(); // Donutste Bakery Primera - To Go (V 12-29)
    pl = (await sq('/v2/online-checkout/payment-links', { method: 'POST', body: {
      idempotency_key: uid(),
      quick_pay: { name: 'License fee: Private Label Our Viral Pastry Dough & Recipes (' + DOCS.states[lic.state].name + ')', price_money: { amount: lic.fee_cents, currency: 'USD' }, location_id: loc },
      checkout_options: { redirect_url: back, ask_for_shipping_address: false },
      pre_populated_data: { buyer_email: lic.email },
      payment_note: 'License ' + lic.id + ' · ' + f.entity,
    } })).payment_link;
  } catch (e) { console.error('license pay link', e.message); }
  const rows = pl ? await patch(lic.id, { pay_link_id: pl.id, pay_url: pl.url, order_id: pl.order_id }, 'signed') : held;
  const done = (rows && rows[0]) || held[0];
  const copy = wrap(fill(done) + signBlock(done));
  await ctx.addLine(lic.customer_id, 'License signed ' + nyTime(now) + ' by ' + s.signerName + ' · IP ' + ctx.ip, (n) => n.replace(/^Status: .*$\n?/m, '').replace(/\n*$/, '') + '\nStatus: Signed (set ' + nyTime() + ')').catch((e) => console.error('lic note', e.message));
  for (let k = 0; k < owners.length; k++) if (!owners[k].isSigner) {
    await sendMail(owners[k].email, 'Please sign the owner covenant for ' + f.entity + ': Private Label Our Viral Pastry Dough & Recipes',
      '<div style="font-family:Arial,sans-serif;color:#22130B;max-width:620px;margin:0 auto;line-height:1.55"><p>Hi ' + esc(owners[k].name.split(' ')[0]) + ',</p><p>' + esc(s.signerName) + ' signed a recipe license agreement for ' + esc(f.entity) + ' and listed you as an owner. Each owner signs the confidentiality and non-compete covenant and uploads a photo ID.</p>' +
      '<p style="margin:26px 0"><a href="' + esc(ownerLink(ctx, done, k)) + '" style="background:#FB5588;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Review and sign</a></p><p style="font-size:13px;color:#7A665A">This private link works for 30 days and only for you.</p></div>');
  }
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'License signed: ' + f.entity + ' (' + DOCS.states[done.state].name + ', ' + money(done.fee_cents) + ')', '<div style="font-family:Arial,sans-serif;line-height:1.5"><p>The shop signed and uploaded a photo ID. Open /admin to see the ID and countersign once every owner has signed. Payment link sent to the shop: ' + (pl ? 'yes' : 'NO, the Square link failed') + '.</p></div>' + copy);
  if (to && /inperson|hybrid/.test(f.training || '')) await sendMail(to, 'Training quote needed: ' + f.entity + ', ' + (f.city || '') + ', ' + done.state,
    '<div style="font-family:Arial,sans-serif;line-height:1.5"><p><b>' + esc(f.entity) + '</b> chose <b>' + esc(TRAINING[f.training]) + '</b> training.</p><p>Location: ' + esc(f.address || '') + '<br>Contact: ' + esc(s.signerName) + ' · ' + esc(done.email) + '</p><p>Open /admin and use “Send training quote” on this license. It shows a “Needs training quote” badge until you send it.</p></div>');
  await sendMail(done.email, 'Your signed license and how to pay: Private Label Our Viral Pastry Dough & Recipes',
    '<div style="font-family:Arial,sans-serif;color:#22130B;max-width:620px;margin:0 auto;line-height:1.55"><p>Thank you for signing. Your license fee of ' + esc(money(done.fee_cents)) + ' is due within 5 days of signing.</p>' +
    (pl ? '<p style="margin:26px 0"><a href="' + esc(pl.url) + '" style="background:#FB5588;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Pay your license fee</a></p>' : '<p>We’ll email you a secure payment link shortly.</p>') +
    '<p>Training you chose: ' + esc(TRAINING[f.training] || TRAINING.virtual) + '</p>' + TRAIN_P +
    (owners.some((o) => !o.isSigner) ? '<p>We also emailed the other owner' + (owners.filter((o) => !o.isSigner).length > 1 ? 's' : '') + ' a link to sign the owner covenant.</p>' : '') +
    '<p style="font-size:13px;color:#7A665A">Your signed copy is below. You’ll get the fully signed copy after Donutste Doughnuts LLC countersigns.</p></div>' + copy);
  return { ok: true, payUrl: pl ? pl.url : '' };
}

// An owner (not the person who signed for the business) signs the owner covenant with their own link.
async function ownerView(p) {
  const lic = await getLic(p.o);
  if (!lic || lic.customer_id !== p.c || !lic.signed || !(lic.signed.owners || [])[p.k]) return null;
  const o = lic.signed.owners[p.k];
  return { id: lic.id, entity: lic.fields.entity, stateName: DOCS.states[lic.state].name, name: o.name, done: !!o.signedAt, html: fill(lic) + signBlock(lic) };
}
async function ownerSign(b, ctx) {
  const p = ctx.p, lic = await getLic(p.o);
  if (!lic || lic.customer_id !== p.c || !['signed', 'paid'].includes(lic.status)) return { error: 'This link isn’t valid anymore.' };
  const owners = (lic.signed || {}).owners || [], o = owners[p.k];
  if (!o || o.signedAt) return { error: 'This owner has already signed.' };
  const sig = clean(b.signature, 100), ini = clean(b.initials, 6).toUpperCase();
  if (sigNorm(sig) !== sigNorm(o.name)) return { error: 'Your signature must match your full legal name: ' + o.name };
  if (ini !== initialsOf(o.name)) return { error: 'Please type your initials (' + initialsOf(o.name) + ').' };
  if (b.agree !== true) return { error: 'Please check the box to agree to the owner covenant.' };
  const id = await saveId(b.idFile, lic.id + '/owner' + (p.k + 1));
  if (id.error) return id;
  owners[p.k] = { ...o, signature: sig, initials: ini, signedAt: new Date().toISOString(), ip: ctx.ip, idPath: id.path, idType: id.type };
  const rows = await patch(lic.id, { signed: { ...lic.signed, owners } });
  await ctx.addLine(lic.customer_id, 'Owner covenant signed ' + nyTime() + ' by ' + o.name + ' · IP ' + ctx.ip).catch(() => {});
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'Owner covenant signed: ' + o.name + ' (' + lic.fields.entity + ')', wrap(fill(rows[0]) + signBlock(rows[0])));
  return { ok: true };
}

// ---- Self-serve buying (no call needed)
function placeOf(b, st) {
  const zip = clean(b.zip, 5), z = T.zipInfo(zip);
  if (!z || z.state !== st) return { error: 'Please enter a 5-digit ZIP code in ' + (DOCS.states[st] || {}).name + ' for your location.' };
  const near = [b.zip2, b.zip3].map((x) => clean(x, 5)).filter(Boolean);
  for (const n of near) {
    const zi = T.zipInfo(n);
    if (!zi || zi.state !== st) return { error: 'Nearby ZIP ' + n + ' isn’t a ZIP code in ' + DOCS.states[st].name + '.' };
    if (T.miles(z, zi) > 25) return { error: 'Nearby ZIP ' + n + ' is more than 25 miles from your location. Pick ZIPs close to your shop.' };
  }
  return { zip, city: z.city, zips: [...new Set([zip, ...near])], z };
}
async function quote(b, ctx) {
  const st = clean(b.state, 4).toUpperCase();
  if (!DOCS.states[st] || !DOCS.states[st].html) return { error: 'Please choose your state.' };
  const pl = placeOf(b, st); if (pl.error) return pl;
  const set = await T.settings(), pr = T.priceOf(pl.zip, set);
  const why = await T.check(st, { city: pl.city, lat: pl.z.lat, lon: pl.z.lon }, pl.zips);
  return { ok: !why, error: why ? why + ' Book a call and we’ll help you find an open area.' : '', fee: money(pr.fee), city: pl.city, major: pr.major, zips: pl.zips };
}
async function buy(b, ctx) {
  const set = await T.settings();
  const st = clean(b.state, 4).toUpperCase();
  if (!DOCS.states[st] || !DOCS.states[st].html) return { error: 'Please choose your state.' };
  const pl = placeOf(b, st); if (pl.error) return pl;
  const entity = clean(b.entity, 160), address = clean(b.address, 200);
  if (!entity) return { error: 'Please enter the business legal name.' };
  if (address.length < 6) return { error: 'Please enter the street address of your location.' };
  if (!TRAINING[b.training]) return { error: 'Please choose virtual, in-person or hybrid training.' };
  const full = address + ', ' + pl.city + ', ' + st + ' ' + pl.zip;
  const geo = await T.geocode(full, pl.zip);
  const why = await T.check(st, { city: pl.city, lat: geo.lat, lon: geo.lon }, pl.zips);
  if (why) return { error: why + ' Book a call and we’ll help you find an open area.' };
  const pr = T.priceOf(pl.zip, set);
  const c = (await sq('/v2/customers/' + ctx.p.c)).customer;
  // Replace an older unsigned license, so only one is open at a time.
  const old = await latestFor(ctx.p.c);
  if (old && old.status === 'prepared') await patch(old.id, { status: 'void' });
  if (old && old.status === 'signed') return { error: 'You already signed a license. Please pay it, or book a call if something changed.' };
  const fields = { entity, address: full, zip: pl.zip, city: pl.city, zips: pl.zips.join(', '), territoryName: pl.city, lat: geo.lat, lon: geo.lon, geoHow: geo.how,
    effectiveDate: '', training: b.training, selfServe: true, priceWhy: pr.why };
  const rows = await S.rest('licenses', { method: 'POST', body: { customer_id: ctx.p.c, email: String(c.email_address || ctx.p.e).toLowerCase(), state: st, fields, fee_cents: pr.fee }, prefer: 'return=representation' });
  await ctx.addLine(ctx.p.c, 'Started Buy now ' + nyTime() + ': ' + DOCS.states[st].name + ', ' + pl.city + ' ' + pl.zip + ', ' + money(pr.fee)).catch(() => {});
  return { ok: true, license: forShop(rows[0]) };
}

// Paid when the payment link's order is paid. Marks the row once and emails receipts once.
async function checkPaid(lic) {
  if (!lic || lic.status !== 'signed' || !lic.order_id) return null;
  const o = (await sq('/v2/orders/' + lic.order_id)).order;
  const paid = o && (o.state === 'COMPLETED' || ((o.tenders || []).length && ((o.net_amount_due_money || {}).amount || 0) === 0));
  if (!paid) return null;
  let receipt = '';
  const t = (o.tenders || [])[0];
  if (t && t.payment_id) receipt = ((await sq('/v2/payments/' + t.payment_id).catch(() => ({}))).payment || {}).receipt_url || '';
  const rows = await patch(lic.id, { status: 'paid', paid_at: new Date().toISOString(), receipt_url: receipt }, 'signed');
  if (!rows || !rows.length) return { status: 'paid' };
  const done = rows[0];
  const body = '<div style="font-family:Arial,sans-serif;color:#22130B;max-width:620px;margin:0 auto;line-height:1.55"><p><b>License fee paid: ' + esc(money(done.fee_cents)) + '</b></p><p>Licensee: ' + esc(done.fields.entity) + '<br>State: ' + esc(DOCS.states[done.state].name) + '<br>Territory ZIPs: ' + esc(done.fields.zips) + '<br>Paid: ' + esc(nyTime(done.paid_at)) + ' (New York time)<br>Square order: ' + esc(done.order_id) + '</p>' + (receipt ? '<p><a href="' + esc(receipt) + '">View your Square receipt</a></p>' : '') + '</div>';
  await sendMail(done.email, 'Payment received: your license fee', body + '<div style="font-family:Arial,sans-serif;max-width:620px;margin:0 auto"><p>Training you chose: ' + esc(TRAINING[done.fields.training] || TRAINING.virtual) + '</p>' + TRAIN_P + '<p>Thank you! We’ll be in touch to schedule your training.</p></div>');
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'License fee PAID: ' + done.fields.entity + ' ' + money(done.fee_cents), body);
  return { status: 'paid', paid_at: done.paid_at, receipt_url: receipt };
}

// Live check of the Supabase setup with the real keys. Returns only yes/no answers, never data.
async function selftest() {
  const out = { configured: S.on(), ordersTable: false, licensesTable: false, idUpload: false, idRead: false };
  if (!out.configured) return out;
  out.ordersTable = await S.rest('orders_backup?select=id&limit=1').then(() => true).catch((e) => (console.error('selftest orders', e.message), false));
  out.licensesTable = await S.rest('licenses?select=id&limit=1').then(() => true).catch((e) => (console.error('selftest licenses', e.message), false));
  const p = 'selftest/' + Date.now() + '.png';
  out.idUpload = await S.putFile(p, Buffer.from('selftest'), 'image/png').then(() => true).catch((e) => (console.error('selftest put', e.message), false));
  if (out.idUpload) {
    out.idRead = await S.fileUrl(p, 60).then((u) => fetch(u)).then((r) => r.text()).then((t) => t === 'selftest').catch((e) => (console.error('selftest read', e.message), false));
    await S.delFile(p).catch(() => {});
  }
  // Spot lock: first claim wins, a second claimer is refused, release works.
  const w = 'selftest-' + Date.now();
  out.spotLock = await (async () => { const a = await S.rpc('try_lock', { lk: w, lwho: 'a', lsecs: 30 }), b = await S.rpc('try_lock', { lk: w, lwho: 'b', lsecs: 30 }); await S.unlock(w, 'a'); return a === true && b === false; })().catch((e) => (console.error('selftest lock', e.message), false));
  out.outreach = await S.rpc('outreach_click', { lc: 'selftest00' }).then((r) => Array.isArray(r)).catch((e) => (console.error('selftest outreach', e.message), false));
  out.traffic = await S.rpc('portal_hit', { lk: 'selftest' }).then(() => S.rest('portal_hits?kind=eq.selftest', { method: 'DELETE' })).then(() => true).catch((e) => (console.error('selftest traffic', e.message), false));
  return out;
}

// In-person training is quoted separately (not in the license fee). V enters the amount; the shop gets its own Square checkout.
async function trainingQuote(b) {
  const lic = await getLic(b.lid);
  if (!lic || !['signed', 'paid'].includes(lic.status)) return { error: 'Send a training quote after the license is signed.' };
  const amt = Math.round(parseFloat(String(b.amount).replace(/[$,]/g, '')) * 100);
  if (!(amt >= 100 && amt <= 10000000)) return { error: 'Please enter the training amount in dollars.' };
  const what = clean(b.what, 200) || 'In-person training';
  const pl = (await sq('/v2/online-checkout/payment-links', { method: 'POST', body: {
    idempotency_key: uid(),
    quick_pay: { name: what + ' (' + lic.fields.entity + ')', price_money: { amount: amt, currency: 'USD' }, location_id: LOCATION_ID() },
    pre_populated_data: { buyer_email: lic.email }, payment_note: 'Training for license ' + lic.id,
  } })).payment_link;
  const tq = { amount: amt, what, url: pl.url, orderId: pl.order_id, sentAt: new Date().toISOString() };
  await patch(lic.id, { fields: { ...lic.fields, trainingQuote: tq } });
  await sendMail(lic.email, 'Your in-person training quote: ' + money(amt), '<div style="font-family:Arial,sans-serif;color:#22130B;max-width:620px;margin:0 auto;line-height:1.55"><p>Here is your quote for ' + esc(what) + ': <b>' + esc(money(amt)) + '</b>. This is separate from your license fee and is based on your location, travel and lodging.</p><p style="margin:26px 0"><a href="' + esc(pl.url) + '" style="background:#FB5588;color:#fff;padding:14px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Pay for training</a></p></div>');
  const to = process.env.INQUIRY_TO || process.env.ORDER_BCC;
  if (to) await sendMail(to, 'Training quote sent: ' + lic.fields.entity + ' ' + money(amt), '<p style="font-family:Arial,sans-serif">' + esc(what) + ': ' + esc(money(amt)) + '. Square checkout: ' + esc(pl.url) + '</p>');
  return { ok: true };
}
async function trainingPaid(lic) {
  const tq = (lic.fields || {}).trainingQuote;
  if (!tq || tq.paidAt || !tq.orderId) return tq || null;
  const o = (await sq('/v2/orders/' + tq.orderId).catch(() => ({}))).order;
  if (o && (o.state === 'COMPLETED' || ((o.tenders || []).length && ((o.net_amount_due_money || {}).amount || 0) === 0))) {
    tq.paidAt = new Date().toISOString(); await patch(lic.id, { fields: { ...lic.fields, trainingQuote: tq } });
  }
  return tq;
}
async function getSettings() { const s = await T.settings(); return { ...s, zips25: s.zips25 || [], zips20: s.zips20 || [], zips15: s.zips15 || [] }; }
async function setSettings(b) {
  const cur = await T.settings();
  const zl = (x) => [...new Set(String(x || '').split(/[\s,]+/).filter((z) => /^\d{5}$/.test(z)))];
  const mc = {};
  for (const line of String(b.majorCities || '').split('\n')) { const m = /^\s*([A-Z]{2})\s*:\s*(.+)$/i.exec(line); if (m && DOCS.states[m[1].toUpperCase()]) mc[m[1].toUpperCase()] = m[2].split(',').map((c) => clean(c, 60)).filter(Boolean); }
  const dollars = (x) => { const n = Math.round(parseFloat(String(x).replace(/[$,]/g, '')) * 100); return n >= 100000 ? n : null; };
  const z25 = zl(b.zips25), z20 = zl(b.zips20).filter((z) => !z25.includes(z)), z15 = zl(b.zips15).filter((z) => !z25.includes(z) && !z20.includes(z));
  const v = { majorCities: Object.keys(mc).length ? mc : cur.majorCities, fee25: dollars(b.fee25) || cur.fee25, fee20: dollars(b.fee20) || cur.fee20, fee15: dollars(b.fee15) || cur.fee15,
    premiumStates: ['FL'], zips25: z25, zips20: z20, zips15: z15, plus25: [], minus25: [], perTerritory: 2 };
  await T.saveSettings(v);
  return { ok: true };
}
// ZIP -> price list for one state, for V to check and move ZIPs.
async function zipPrices(b) {
  const st = clean(b.state, 4).toUpperCase(), set = await T.settings();
  const rows = Object.entries(T.ZIPS).filter(([, v]) => v[3] === st).map(([z, v]) => { const p = T.priceOf(z, set); return [z, v[0], p.fee / 100, p.why]; }).sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
  return { rows };
}
module.exports = { latestFor, forShop, prepare, list, adminView, countersign, voidLic, shopSign, ownerView, ownerSign, quote, buy, checkPaid, selftest, getLic, getSettings, setSettings, zipPrices, trainingQuote };
