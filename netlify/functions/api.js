// Campaigns — backend API (generalized from BBQ Ticketing v3.10)
// All requests: POST /api/:action  body: JSON { session?, ...payload }
//
// Role hierarchy: platform_owner (global, org_id null) creates Organizations and each
// one's first SuperAdmin. superadmin/admin/seller are scoped to exactly one Organization
// (session.org_id) — every query below that touches org-scoped data filters by it.

const { createClient } = require('@supabase/supabase-js');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
// No insecure fallback: the original silently signed sessions with the literal string
// 'change-me' if this env var was ever left unset, which would let anyone forge a valid
// session (including Platform Owner) just by knowing that default. Fail loudly instead.
if (!process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET environment variable is not set — refusing to start with an insecure default.');
}
const SESSION_SECRET = process.env.SESSION_SECRET;
const SUMUP_API_KEY = process.env.SUMUP_API_KEY;
const SUMUP_MERCHANT_CODE = process.env.SUMUP_MERCHANT_CODE;

const MIN_PASSWORD_LENGTH = 8;
function assertPasswordStrength(password) {
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    throw httpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
}

// ---------- session token helpers (lightweight signed token, no external deps) ----------
function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifySession(token) {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null; // constant-time compare
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch { return null; }
}
// A Priest can do everything a SuperAdmin can (decided 2026-11-12): wherever SuperAdmin is allowed, so is Priest. The one thing a Priest cannot
// do is touch a SuperAdmin's account (see requireNotSuperAdminTarget), so the church's owner login cannot be taken over or locked out.
const isSuperLike = (role) => role === 'superadmin' || role === 'priest';
// A Volunteer (added 2026-11-16) helps with the parish page, Repository orders, Listings approval and Light a Candle. They never create or change
// campaigns and never touch money. A Volunteer ticked "also sells tickets" is let through wherever a Seller is, and nowhere else extra.
const sellsTickets = (s) => !!s && (s.role === 'seller' || (s.role === 'volunteer' && !!s.also_sells));
function requireRole(session, roles) {
  if (!session) throw httpError(401, 'Not logged in');
  if (!roles.includes(session.role) && !(session.role === 'priest' && roles.includes('superadmin')) && !(roles.includes('seller') && sellsTickets(session))) throw httpError(403, 'Not permitted for this action');
}
// Org-scoped roles must always act within their own org — this guards every handler
// that takes a campaign/user id against reaching across into another church's data.
function requireOrgRole(session, roles) {
  requireRole(session, roles);
  if (!session.org_id) throw httpError(403, 'This action requires an Organization-scoped account');
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// ---------- abuse limits ----------
// The caller's address as Netlify's edge reports it (the client can't set this header).
let clientIp = '';
// The caller's address, scrambled with a secret key (HMAC): enough to count requests per visitor and to cap
// unpaid purchases, but it can't be turned back into the address, and nothing stores the readable one.
function scrambleIp(raw) {
  if (!raw) return '';
  return 'h:' + crypto.createHmac('sha256', SESSION_SECRET).update('ip:' + raw).digest('hex').slice(0, 24);
}

// Attempt counters live in the database (rate_limits) because each request may run on a
// different server instance. If the counter itself is unreachable we let the request through
// rather than lock everyone out.
async function rateHit(key, windowSeconds) {
  const { data, error } = await supabase.rpc('rate_hit', { p_key: key, p_window_seconds: windowSeconds });
  return error ? 0 : Number(data);
}
async function ratePeek(key, windowSeconds) {
  const { data, error } = await supabase.rpc('rate_peek', { p_key: key, p_window_seconds: windowSeconds });
  return error ? 0 : Number(data);
}
async function rateReset(key) { await supabase.rpc('rate_reset', { p_key: key }); }

// The database returns at most 1,000 rows per request — silently. A campaign has thousands of ticket
// rows, so anything that reads tickets or payments in bulk pages through with fetchAll (build() must
// give a fresh, ordered query each time), or looks up only the rows it needs (ticketsForPayments).
async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw httpError(500, error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function ticketsForPayments(paymentIds, columns) {
  const ids = [...new Set(paymentIds)]; if (!ids.length) return [];
  const chunks = []; for (let i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
  const parts = await Promise.all(chunks.map(chunk => fetchAll(() => supabase.from('tickets').select(columns).in('payment_id', chunk).order('id'))));
  return parts.flat();
}

// Runs the stale-hold sweep at most once a minute, whoever triggers it, so the public page can
// free abandoned holds itself without every visitor causing SumUp lookups.
async function sweepIfDue() {
  if ((await rateHit('sweep', 60)) === 1) {
    await releaseStalePendingLinkPayments();
    await supabase.rpc('rate_prune');
  }
}

// Free text from a person: control characters and line breaks flattened, length capped.
const MAX_NAME_LENGTH = 80, MAX_CONTACT_LENGTH = 254;
function cleanName(v, what) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > MAX_NAME_LENGTH) throw httpError(400, `${what || 'The name'} is too long (${MAX_NAME_LENGTH} characters at most).`);
  return s;
}
function cleanClientRef(v) {
  if (v == null || v === '') return null;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(v))) throw httpError(400, 'Invalid request reference.');
  return String(v);
}
// Fingerprint of a user's password hash, carried in their login token: resetting the password
// changes it, which ends every session issued before the reset.
const passwordFingerprint = (hash) => crypto.createHash('sha256').update(String(hash)).digest('base64url').slice(0, 16);
// Used to spend the same time on an unknown mobile number as on a real one.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

const json = (status, body) => ({
  statusCode: status,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// ---------- Platform Owner / Organizations ----------

async function bootstrapPlatformOwner({ mobile, name, password }) {
  const { count } = await supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'platform_owner');
  if (count > 0) throw httpError(403, 'Setup already complete. Ask the existing Platform Owner to add you.');
  assertPasswordStrength(password);
  const hash = await bcrypt.hash(password, 10);
  const { data, error } = await supabase.from('users')
    .insert({ mobile, name, role: 'platform_owner', org_id: null, password_hash: hash })
    .select().single();
  if (error) throw httpError(500, error.message);
  return { ok: true, user: safeUser(data) };
}

async function createOrganization(session, { name }) {
  requireRole(session, ['platform_owner']);
  if (!name || !name.trim()) throw httpError(400, 'Give the organization a name');
  const { data, error } = await supabase.from('organizations').insert({ name: name.trim() }).select().single();
  if (error) throw httpError(400, error.message);
  return { ok: true, organization: data };
}

async function listOrganizations(session) {
  requireRole(session, ['platform_owner']);
  const { data, error } = await supabase.from('organizations').select('*').order('created_at');
  if (error) throw httpError(500, error.message);
  return { organizations: data };
}

// ---------- Platform Owner: narrow SuperAdmin account recovery ----------
// Deliberately narrow: Platform Owner can find and recover a locked-out SuperAdmin (by
// mobile number, since that's all a Platform Owner has to identify them with) — nothing
// more. No visibility into any church's campaigns, sales, or other users; a locked-out
// Admin/Seller is recovered by their own church's SuperAdmin, not escalated here.
async function platformFindUser(session, { mobile }) {
  requireRole(session, ['platform_owner']);
  if (!mobile || !mobile.trim()) throw httpError(400, 'Enter a mobile number');
  const { data: user } = await supabase.from('users').select('id, name, mobile, role, active, org_id').eq('mobile', mobile.trim()).eq('role', 'superadmin').maybeSingle();
  if (!user) throw httpError(404, 'No SuperAdmin found with that mobile number');
  const { data: org } = await supabase.from('organizations').select('name').eq('id', user.org_id).single();
  return { user: { id: user.id, name: user.name, mobile: user.mobile, active: user.active, org_name: org ? org.name : '' } };
}
async function platformResetSuperadminPassword(session, { user_id, new_password }) {
  requireRole(session, ['platform_owner']);
  assertPasswordStrength(new_password);
  const { data: user } = await supabase.from('users').select('id, role').eq('id', user_id).maybeSingle();
  if (!user || user.role !== 'superadmin') throw httpError(404, 'SuperAdmin not found');
  const hash = await bcrypt.hash(new_password, 10);
  const { error } = await supabase.from('users').update({ password_hash: hash }).eq('id', user_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
async function platformSetSuperadminActive(session, { user_id, active }) {
  requireRole(session, ['platform_owner']);
  const { data: user } = await supabase.from('users').select('id, role').eq('id', user_id).maybeSingle();
  if (!user || user.role !== 'superadmin') throw httpError(404, 'SuperAdmin not found');
  const { error } = await supabase.from('users').update({ active }).eq('id', user_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// ---------- Auth & Users ----------

const PUBLIC_REQ_MAX = 1500, PUBLIC_REQ_WINDOW_SECONDS = 300;
const LOGIN_MAX_FAILS = 5, LOGIN_IP_MAX_FAILS = 30, LOGIN_WINDOW_SECONDS = 15 * 60;
async function login({ mobile, password }) {
  const m = String(mobile == null ? '' : mobile).trim().slice(0, 32);
  // Counted per mobile number TYPED (whether or not it exists, so an attacker learns nothing from
  // who gets locked) and per address. Only wrong attempts count; a good login clears the count.
  const keyMobile = 'login:m:' + m.replace(/[^\d+]/g, ''), keyIp = 'login:ip:' + clientIp;
  const [fm, fi] = await Promise.all([ratePeek(keyMobile, LOGIN_WINDOW_SECONDS), ratePeek(keyIp, LOGIN_WINDOW_SECONDS)]);
  if (fm >= LOGIN_MAX_FAILS || fi >= LOGIN_IP_MAX_FAILS) {
    throw httpError(429, 'Too many failed attempts. Please wait 15 minutes and try again — or ask your SuperAdmin to reset your password.');
  }
  const { data: user } = await supabase.from('users').select('*').eq('mobile', m).eq('active', true).maybeSingle();
  const ok = await bcrypt.compare(String(password == null ? '' : password), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    await Promise.all([rateHit(keyMobile, LOGIN_WINDOW_SECONDS), rateHit(keyIp, LOGIN_WINDOW_SECONDS)]);
    // One message for unknown number, wrong password and disabled account alike.
    throw httpError(401, 'Incorrect mobile number or password.');
  }
  await rateReset(keyMobile);
  const session = signSession({ uid: user.id, role: user.role, org_id: user.org_id, name: user.name, pf: passwordFingerprint(user.password_hash), exp: Date.now() + 1000 * 60 * 60 * 2 });
  return { session, user: safeUser(user), needs_consent: needsConsent(user) };
}

// A Seller must accept once — before doing anything else — that they're 18+ and that a payment
// link they send goes out from their OWN phone (their own WhatsApp/SMS/email account, not the
// church's). Bumping this number makes every Seller accept again next time they log in — the
// wording changed, so their earlier agreement no longer covers it.
const CURRENT_CONSENT_VERSION = 1;
function needsConsent(u) { return (u.role === 'seller' || (u.role === 'volunteer' && !!u.also_sells)) && (u.consent_version || 0) < CURRENT_CONSENT_VERSION; }

// Every authenticated request re-checks that the account still exists, is still active, and
// still has the password the token was issued for — so disabling someone or resetting their
// password ends their session immediately instead of at the 2-hour expiry. A Seller who hasn't
// accepted the current consent is also signed out (skipConsent lets accept_consent itself through).
async function assertSessionLive(session, { skipConsent } = {}) {
  const { data: u } = await supabase.from('users').select('active, password_hash, role, consent_version, also_sells').eq('id', session.uid).maybeSingle();
  // A role change (e.g. SuperAdmin -> Seller) ends the old session at once rather than lingering up to 2 hours.
  if (!u || !u.active || u.role !== session.role || !session.pf || session.pf !== passwordFingerprint(u.password_hash)) {
    throw httpError(401, 'Your session has ended — please log in again.');
  }
  session.also_sells = !!u.also_sells;   // read fresh on every request, so ticking or unticking "also sells" takes effect at once
  if (!skipConsent && needsConsent(u)) throw httpError(401, 'Please log in again to review the seller terms.');
}

// Recorded once the Seller taps "I'm 18+ and I understand". Declining isn't a server action — they
// simply aren't given a session that can do anything, and can try again whenever they're ready.
async function acceptConsent(session) {
  requireRole(session, ['seller']);
  await supabase.from('users').update({ consent_version: CURRENT_CONSENT_VERSION, consented_at: new Date().toISOString() }).eq('id', session.uid);
  return { ok: true };
}

function safeUser(u) { return { id: u.id, mobile: u.mobile, name: u.name, role: u.role, org_id: u.org_id, also_sells: !!u.also_sells }; }

async function createUser(session, { org_id, mobile, name, role, password, disabled_campaign_ids, also_sells }) {
  // Platform Owner creates a new Organization's first SuperAdmin (org_id required, explicit).
  // A SuperAdmin creates Admins/Sellers/other SuperAdmins within their own org only —
  // org_id is never taken from the caller here, always the session's own, so a SuperAdmin
  // can never plant a user into a different church.
  let targetOrgId;
  if (session && session.role === 'platform_owner') {
    if (role !== 'superadmin') throw httpError(400, 'Platform Owner can only create a SuperAdmin for a new Organization');
    if (!org_id) throw httpError(400, 'org_id is required');
    targetOrgId = org_id;
  } else {
    requireOrgRole(session, ['superadmin']);
    if (!['seller', 'admin', 'superadmin', 'finance', 'priest', 'volunteer'].includes(role)) throw httpError(400, 'Invalid role');
    if (role === 'superadmin' && session.role !== 'superadmin') throw httpError(403, 'Only a SuperAdmin can create another SuperAdmin.');
    targetOrgId = session.org_id;
  }
  assertPasswordStrength(password);
  const cleanedName = cleanName(name, 'The name');
  const cleanedMobile = String(mobile == null ? '' : mobile).trim();
  if (!cleanedName || !cleanedMobile) throw httpError(400, 'A name and a mobile number are required.');
  if (cleanedMobile.length > 32) throw httpError(400, 'That mobile number is too long.');
  const hash = await bcrypt.hash(password, 10);
  const { data, error } = await supabase.from('users')
    .insert({ mobile: cleanedMobile, name: cleanedName, role, org_id: targetOrgId, password_hash: hash, created_by: session.uid, also_sells: role === 'volunteer' && !!also_sells })
    .select().single();
  if (error) throw httpError(400, error.message);
  if (disabled_campaign_ids && disabled_campaign_ids.length) {
    await supabase.from('user_campaigns').insert(disabled_campaign_ids.map(campaign_id => ({ user_id: data.id, campaign_id, assigned_by: session.uid })));
  }
  return { ok: true, user: safeUser(data) };
}

// Default is full access to every active campaign. A row in user_campaigns means this
// specific campaign is explicitly DISABLED for this user — the table is an exclusion list,
// not an allow-list. Open to Admins as well as SuperAdmins: this is day-to-day rostering,
// not account creation/deletion, which stays SuperAdmin-only.
async function setDisabledCampaigns(session, { user_id, disabled_campaign_ids }) {
  requireOrgRole(session, ['admin', 'superadmin']);
  await requireCampaignsInOwnOrg(session, disabled_campaign_ids || []);
  await supabase.from('user_campaigns').delete().eq('user_id', user_id);
  if (disabled_campaign_ids && disabled_campaign_ids.length) {
    const { error } = await supabase.from('user_campaigns').insert(disabled_campaign_ids.map(campaign_id => ({ user_id, campaign_id, assigned_by: session.uid })));
    if (error) throw httpError(400, error.message);
  }
  return { ok: true };
}

// Tick or untick "also sells tickets" on a Volunteer. Takes effect on their very next tap (the session is checked against the account each time).
async function setUserAlsoSells(session, { user_id, also_sells }) {
  requireOrgRole(session, ['superadmin']);
  await requireUserInOwnOrg(session, user_id);
  const { data: u } = await supabase.from('users').select('role').eq('id', user_id).maybeSingle();
  if (!u || u.role !== 'volunteer') throw httpError(400, 'This only applies to a Volunteer.');
  const { error } = await supabase.from('users').update({ also_sells: !!also_sells }).eq('id', user_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

async function setUserActive(session, { user_id, active }) {
  requireOrgRole(session, ['superadmin']);
  await requireUserInOwnOrg(session, user_id);
  await requireNotSuperAdminTarget(session, user_id);
  const { error } = await supabase.from('users').update({ active }).eq('id', user_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

async function resetPassword(session, { user_id, new_password }) {
  requireOrgRole(session, ['superadmin']);
  await requireUserInOwnOrg(session, user_id);
  await requireNotSuperAdminTarget(session, user_id);
  assertPasswordStrength(new_password);
  const hash = await bcrypt.hash(new_password, 10);
  const { error } = await supabase.from('users').update({ password_hash: hash }).eq('id', user_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// A Priest may manage every account except a SuperAdmin's: no disabling it, no resetting its password, no creating another one.
async function requireNotSuperAdminTarget(session, user_id) {
  if (session.role === 'superadmin') return;
  const { data } = await supabase.from('users').select('role').eq('id', user_id).maybeSingle();
  if (data && data.role === 'superadmin') throw httpError(403, 'Only a SuperAdmin can change a SuperAdmin’s account.');
}
async function requireUserInOwnOrg(session, user_id) {
  const { data } = await supabase.from('users').select('org_id').eq('id', user_id).maybeSingle();
  if (!data || data.org_id !== session.org_id) throw httpError(404, 'User not found');
}
async function requireCampaignsInOwnOrg(session, campaignIds) {
  if (!campaignIds.length) return;
  const { data } = await supabase.from('campaigns').select('id, org_id').in('id', campaignIds);
  if ((data || []).some(c => c.org_id !== session.org_id)) throw httpError(403, 'Campaign not found in your Organization');
}

async function listUsers(session) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const { data: users } = await supabase.from('users').select('id,mobile,name,role,active,created_at,also_sells').eq('org_id', session.org_id).order('created_at');
  const { data: disabled } = users.length ? await supabase.from('user_campaigns').select('user_id, campaign_id').in('user_id', users.map(u => u.id)) : { data: [] };   // only this organisation's people (the whole table is every customer's)
  const { data: campaigns } = await supabase.from('campaigns').select('id, name').eq('org_id', session.org_id);
  const out = users.map(u => ({
    ...u,
    disabled_campaign_ids: disabled.filter(a => a.user_id === u.id).map(a => a.campaign_id),
    disabled_campaign_names: disabled.filter(a => a.user_id === u.id).map(a => (campaigns.find(c => c.id === a.campaign_id) || {}).name).filter(Boolean),
  }));
  return { users: out };
}

// ---------- Organization settings, Campaigns, Tiers, Ticket Blocks ----------

// The church's name, address and thank-you line, shown on every ticket message from any of its
// campaigns. Read by any org-scoped role (a seller needs them to build a message), set by SuperAdmin.
async function getOrgSettings(session) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin', 'finance']);
  const { data, error } = await supabase.from('organizations').select('id, name, address, thank_you_text, contact_email, privacy_url, lottery_reg_number, lottery_authority, lottery_valid_until').eq('id', session.org_id).single();
  if (error) throw httpError(500, error.message);
  return { organization: data };
}
// The thank-you line added to the public page and to every payment-link / ticket message.
const MAX_THANK_YOU_LENGTH = 400;
async function setOrgThankYou(session, { thank_you_text }) {
  requireOrgRole(session, ['superadmin']);
  const text = String(thank_you_text == null ? '' : thank_you_text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > MAX_THANK_YOU_LENGTH) throw httpError(400, `Keep the thank-you message under ${MAX_THANK_YOU_LENGTH} characters.`);
  const { error } = await supabase.from('organizations').update({ thank_you_text: text || null }).eq('id', session.org_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
async function setOrgAddress(session, { address }) {
  requireOrgRole(session, ['superadmin']);
  const { error } = await supabase.from('organizations').update({ address: (address || '').trim() || null }).eq('id', session.org_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// Free-text, deliberately unstructured rather than rigid fields like "prizes" or
// "draw_date": every campaign type needs different things on its ticket (a raffle has
// prizes and a draw date, a dinner has neither) — a SuperAdmin writes whatever's relevant
// once, and it's reused verbatim in every ticket message for that campaign.
// The optional one-line tagline under the name on the public page (50 characters at most, one line, no line breaks).
// Making the same campaign twice must not happen: a double tap or a retry on a weak signal carries the same reference, so the second request gets the first
// campaign back instead of making another (the unique index on (org_id, client_ref) settles a true race); and a campaign cannot take the name of one the
// church already has (a ticketed event and a registration form are different families, so they may share a name).
async function campaignByClientRef(orgId, clientRef) {
  if (!clientRef) return null;
  const { data } = await supabase.from('campaigns').select('*').eq('org_id', orgId).eq('client_ref', clientRef).maybeSingle();
  return data || null;
}
const campaignNameKey = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
async function requireFreshCampaignName(orgId, name, family) {
  const { data } = await supabase.from('campaigns').select('id, name, kind').eq('org_id', orgId).eq('binned', false);
  const clash = (data || []).find(c => campaignNameKey(c.name) === campaignNameKey(name) && ((c.kind === 'registration') === (family === 'registration')));
  if (clash) throw httpError(400, `You already have ${family === 'registration' ? 'a form' : 'a campaign'} called “${clash.name}”. Choose a different name, or open that one. (If it was a mistake, move the extra one to the Recycle Bin.)`);
}
const TAGLINE_MAX = 50;
function cleanTagline(v) { return gwText(v, TAGLINE_MAX, 'The tagline') || null; }
async function setCampaignDetails(session, { campaign_id, details_text, tagline }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const patch = {};
  if (details_text !== undefined) patch.details_text = (details_text || '').trim() || null;   // whatever is not sent is left as it is
  if (tagline !== undefined) patch.tagline = cleanTagline(tagline);
  if (!Object.keys(patch).length) return { ok: true };
  const { error } = await supabase.from('campaigns').update(patch).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// tiers: [{ name, price }]
// blocks: [{ type: 'physical'|'digital', label?, range_start, range_end, number_prefix? }]
// Physical and digital blocks are structurally identical now — both declare a real numbered
// range and pre-populate every number as 'unsold'. number_prefix (e.g. "O") is display-only,
// and only meaningful for digital: a physical ticket must show exactly the number printed on
// it (non-negotiable #8), so a physical block's prefix is always forced blank here.
async function createCampaign(session, { name, client_ref, tagline, tiers, blocks, details_text, public_only, age_restricted, public_page_enabled, physical_payment_methods, online_payment_methods, default_ticket_qty, kind, opens_on, closes_on, keep_until, retention_days, is_draft, waiting_list }) {
  requireOrgRole(session, ['superadmin']);
  if (!name || !name.trim()) throw httpError(400, 'Give the campaign a name');
  const ref = cleanClientRef(client_ref);
  const again = await campaignByClientRef(session.org_id, ref);
  if (again) return { ok: true, campaign: again, replay: true };   // the same press, sent twice
  if (!tiers || !tiers.length) throw httpError(400, 'Add at least one price tier');
  if (!blocks || !blocks.length) throw httpError(400, 'Add at least one ticket block');
  // What kind of campaign: how people sign up. A raffle (choose numbers) is the 18+ kind. A registration
  // (details first) isn't built yet. Callers that don't say keep the old meaning of age_restricted.
  if (kind === 'registration') throw httpError(400, "Registrations aren't available yet.");
  if (kind !== undefined && !['raffle', 'event'].includes(kind)) throw httpError(400, 'Choose raffle or ticket event.');
  const campaignKind = kind || (age_restricted === false ? 'event' : 'raffle');
  // Dates (UK calendar days). Every campaign says how long its personal details are kept, so they can
  // never live on indefinitely: they're removed 30 to 90 days (their choice, 30 suggested) after this date.
  const dates = {
    opens_on: cleanDate(opens_on, 'The opening date'),
    closes_on: cleanDate(closes_on, 'The closing date'),
    keep_until: cleanDate(keep_until, 'The "keep the details until" date', { required: true }),
    retention_days: cleanRetentionDays(retention_days),
  };
  checkDateOrder(dates);
  // A public buy page (whether public-only, or public-and-Sellers) needs somewhere to sell from —
  // it only ever lists ONLINE tickets. Checked before anything is created, same as everything else here.
  const wantsPublicPage = public_page_enabled === undefined ? true : !!public_page_enabled;
  if (wantsPublicPage && !blocks.some(b => b.type === 'digital')) {
    throw httpError(400, 'A public buy page needs at least one online series — add one, or turn the public page off for this campaign.');
  }
  // A waiting list is for a ticket event (not a raffle) sold on the public page.
  const wantsList = !!waiting_list;
  if (wantsList) {
    if (campaignKind === 'raffle') throw httpError(400, "A raffle can't have a waiting list.");
    if (!wantsPublicPage || !blocks.some(b => b.type === 'digital')) throw httpError(400, 'A waiting list needs a public buy page with online tickets.');
  }
  // Checked BEFORE anything is created, so a mistake leaves nothing half-built behind.
  const ranges = blocks.map((b, i) => {
    if (!['physical', 'digital'].includes(b.type)) throw httpError(400, `Unknown block type: ${b.type}`);
    const s = Number(b.range_start), e = Number(b.range_end);
    if (b.range_start === '' || b.range_end === '' || !Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s) {
      throw httpError(400, `Series ${i + 1}: enter a first and last number (whole numbers, from 1 up), with the last at or after the first.`);
    }
    if (e - s + 1 > MAX_SERIES_SIZE) throw httpError(400, `Series ${i + 1}: a series can hold at most ${MAX_SERIES_SIZE.toLocaleString()} tickets.`);
    const label = (b.label && b.label.trim()) || `Series ${i + 1}`;
    return { s, e, label: `${label} (${b.type === 'digital' ? 'online' : 'physical'})` };
  });
  // Every ticket number must belong to exactly ONE series in the campaign — physical or online.
  // The same number in a physical and an online series makes no sense: which ticket is it?
  const bySize = ranges.slice().sort((a, b) => a.s - b.s);
  let widest = bySize[0];
  for (const cur of bySize.slice(1)) {
    if (cur.s <= widest.e) {
      const from = cur.s, to = Math.min(cur.e, widest.e);
      throw httpError(400, `${widest.label} ${widest.s}–${widest.e} and ${cur.label} ${cur.s}–${cur.e} both include ${from === to ? `number ${from}` : `numbers ${from}–${to}`}. Every ticket number must belong to exactly one series, so give each series its own range.`);
    }
    if (cur.e > widest.e) widest = cur;
  }

  await requireFreshCampaignName(session.org_id, name, 'ticketed');
  const { data: campaign, error: campErr } = await supabase.from('campaigns')
    .insert({
      org_id: session.org_id, name: name.trim(), client_ref: ref, tagline: cleanTagline(tagline), created_by: session.uid, details_text: (details_text || '').trim() || null,
      // public_only: a self-service campaign (e.g. an online-only registration) that never shows on a
      // Seller's Sell screen — Admins/SuperAdmins are unaffected and can still sell it in person if needed.
      public_only: !!public_only,
      // age_restricted: the public page's 18+ confirmation and number-picking — the raffle kind. An ordinary
      // paid event that isn't gambling (a dinner, a pilgrimage) is the other kind.
      kind: campaignKind, age_restricted: campaignKind === 'raffle',
      ...dates,
      // A new campaign made through the wizard starts as a draft: invisible to Sellers and the public until opened.
      is_draft: !!is_draft, active: !is_draft,
      public_page_enabled: wantsPublicPage, waiting_list: wantsList,
      // Left out = all three, as before. The wizard sends its own defaults (no payment link for physical).
      physical_payment_methods: physical_payment_methods === undefined ? PAYMENT_METHODS : cleanPaymentMethods(physical_payment_methods, 'physical tickets'),
      online_payment_methods: online_payment_methods === undefined ? PAYMENT_METHODS : cleanPaymentMethods(online_payment_methods, 'online tickets'),
      default_ticket_qty: default_ticket_qty === undefined ? 0 : cleanDefaultQty(default_ticket_qty),
    })
    .select().single();
  if (campErr && campErr.code === '23505' && ref) { const raced = await campaignByClientRef(session.org_id, ref); if (raced) return { ok: true, campaign: raced, replay: true }; }
  if (campErr) throw httpError(400, campErr.message);

  const { data: tierRows, error: tierErr } = await supabase.from('tiers')
    .insert(tiers.map((t, i) => ({ campaign_id: campaign.id, name: t.name.trim(), price: Number(t.price), sort_order: i })))
    .select();
  if (tierErr) throw httpError(400, 'Campaign created but tiers failed: ' + tierErr.message);

  const blockRows = [];
  let digitalCount = 0;
  for (const b of blocks) {
    const isDigital = b.type === 'digital';
    const label = isDigital
      ? (b.label && b.label.trim()) || ((++digitalCount) === 1 ? 'Online' : `Online ${digitalCount}`)
      : (b.label && b.label.trim()) || 'Main';
    blockRows.push(await insertBlockWithTickets(campaign.id, b, label));
  }

  return { ok: true, campaign, tiers: tierRows, blocks: blockRows };
}

// Inserts one ticket block and pre-populates every ticket number in its range as 'unsold' —
// physical and digital alike. Shared by createCampaign and addBlockToCampaign.
async function insertBlockWithTickets(campaign_id, b, label) {
  const isDigital = b.type === 'digital';
  const range_start = Number(b.range_start), range_end = Number(b.range_end);
  const { data: block, error: blockErr } = await supabase.from('ticket_blocks')
    .insert({
      campaign_id, type: b.type, label, range_start, range_end,
      number_prefix: isDigital ? (b.number_prefix || '').trim() : '',
    })
    .select().single();
  if (blockErr) throw httpError(500, 'A ticket block failed: ' + blockErr.message);

  const rows = [];
  for (let n = range_start; n <= range_end; n++) rows.push({ campaign_id, block_id: block.id, ticket_number: n });
  for (let i = 0; i < rows.length; i += 500) {
    const { error: e2 } = await supabase.from('tickets').insert(rows.slice(i, i + 500));
    if (e2) {
      // Don't leave a half-populated series behind: remove what was inserted, then the block.
      await supabase.from('tickets').delete().eq('block_id', block.id);
      await supabase.from('ticket_blocks').delete().eq('id', block.id);
      throw httpError(500, 'Ticket generation failed, nothing was added: ' + e2.message);
    }
  }
  return block;
}

const MAX_SERIES_SIZE = 50000; // sanity cap on one series, not a business rule

// Adds another series (a physical top-up, or a second online series) to an existing campaign.
// The new range may not overlap ANY ticket number already in the campaign: physical sales
// look tickets up by campaign + number, so two tickets sharing a number would be ambiguous.
async function addBlockToCampaign(session, { campaign_id, type, label, range_start, range_end, number_prefix }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  if (!['physical', 'digital'].includes(type)) throw httpError(400, 'Choose physical or online');
  const start = Number(range_start), end = Number(range_end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw httpError(400, 'Enter a start and end number, with end at or after start');
  }
  if (end - start + 1 > MAX_SERIES_SIZE) throw httpError(400, `A series can hold at most ${MAX_SERIES_SIZE.toLocaleString()} tickets`);

  const { data: campaign } = await supabase.from('campaigns').select('id, binned').eq('id', campaign_id).maybeSingle();
  if (!campaign) throw httpError(404, 'Campaign not found');
  if (campaign.binned) throw httpError(400, 'This campaign is in the Recycle Bin — restore it first');

  const { data: clash } = await supabase.from('tickets').select('ticket_number')
    .eq('campaign_id', campaign_id).gte('ticket_number', start).lte('ticket_number', end).order('ticket_number');
  if (clash && clash.length) {
    const first = clash[0].ticket_number, last = clash[clash.length - 1].ticket_number;
    throw httpError(400, `${first === last ? `Number ${first} is` : `Numbers ${first}–${last} (${clash.length} in your range) are`} already used in this campaign — pick a range that doesn't overlap an existing series.`);
  }

  const { data: existing } = await supabase.from('ticket_blocks').select('type, label').eq('campaign_id', campaign_id);
  const sameType = (existing || []).filter(b => b.type === type).length;
  let finalLabel = (label || '').trim();
  if (!finalLabel) finalLabel = type === 'digital' ? `Online ${sameType + 1}` : `Series ${sameType + 1}`;
  if ((existing || []).some(b => b.label.toLowerCase() === finalLabel.toLowerCase())) {
    throw httpError(400, `This campaign already has a series called "${finalLabel}" — use a different name so sellers can tell them apart.`);
  }

  const block = await insertBlockWithTickets(campaign_id, { type, range_start: start, range_end: end, number_prefix }, finalLabel);
  return { ok: true, block };
}

// What's already sold or reserved in each of a campaign's series — the Edit series screen shows it so
// nobody has to guess how far a series can be cut back.
async function campaignBlockUsage(session, { campaign_id }) {
  requireOrgRole(session, ['admin', 'superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const { data: blocks } = await supabase.from('ticket_blocks').select('id').eq('campaign_id', campaign_id);
  const usage = await Promise.all((blocks || []).map(async (b) => {
    const [{ count }, { data: top }] = await Promise.all([
      supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('block_id', b.id).neq('status', 'unsold'),
      supabase.from('tickets').select('ticket_number').eq('block_id', b.id).neq('status', 'unsold').order('ticket_number', { ascending: false }).limit(1),
    ]);
    return { block_id: b.id, in_use: count || 0, highest_in_use: top && top.length ? top[0].ticket_number : null };
  }));
  return { usage };
}

// Changes where an existing series ENDS — cut it back (100 -> 50) or stretch it (100 -> 150).
// Cutting back only ever removes tickets nobody has sold or reserved, and refuses otherwise (the
// lowest you can go is the highest number already in use), done in one step in the database so a
// sale landing at the same moment can't leave a half-trimmed series. Stretching can't run into any
// number already used in the campaign, same rule as adding a series.
async function editBlockEnd(session, { block_id, range_end }) {
  requireOrgRole(session, ['superadmin']);
  const { data: block } = await supabase.from('ticket_blocks').select('id, campaign_id, label, range_start, range_end').eq('id', block_id).maybeSingle();
  if (!block) throw httpError(404, 'Series not found');
  await requireCampaignsInOwnOrg(session, [block.campaign_id]);
  const { data: campaign } = await supabase.from('campaigns').select('binned').eq('id', block.campaign_id).maybeSingle();
  if (campaign && campaign.binned) throw httpError(400, 'This campaign is in the Recycle Bin — restore it first');
  const newEnd = Number(range_end);
  if (range_end === '' || range_end === null || !Number.isInteger(newEnd)) throw httpError(400, 'Enter the last number as a whole number.');
  if (newEnd < block.range_start) throw httpError(400, `The last number can't be below the first (${block.range_start}).`);
  if (newEnd === block.range_end) throw httpError(400, `That series already ends at ${newEnd} — nothing to change.`);
  if (newEnd - block.range_start + 1 > MAX_SERIES_SIZE) throw httpError(400, `A series can hold at most ${MAX_SERIES_SIZE.toLocaleString()} tickets`);

  if (newEnd < block.range_end) {
    const { count } = await supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('block_id', block.id).gt('ticket_number', newEnd).neq('status', 'unsold');
    if (count) {
      const { data: top } = await supabase.from('tickets').select('ticket_number').eq('block_id', block.id).neq('status', 'unsold').order('ticket_number', { ascending: false }).limit(1);
      const highest = top && top.length ? top[0].ticket_number : block.range_start;
      throw httpError(400, `${count} ticket${count === 1 ? '' : 's'} between ${newEnd + 1} and ${block.range_end} ${count === 1 ? 'is' : 'are'} already sold or reserved, so the series can't be cut back that far. The lowest you can go is ${highest}.`);
    }
    const { error } = await supabase.rpc('shrink_block', { p_block_id: block.id, p_new_end: newEnd });
    if (error) {
      if (String(error.message).includes('IN_USE')) throw httpError(409, 'One of those tickets was just sold or reserved, so nothing was changed — check the series and try again.');
      throw httpError(500, 'Could not shorten the series: ' + error.message);
    }
    return { ok: true, removed: block.range_end - newEnd, range_end: newEnd };
  }

  const from = block.range_end + 1;
  const { data: clash } = await supabase.from('tickets').select('ticket_number').eq('campaign_id', block.campaign_id).gte('ticket_number', from).lte('ticket_number', newEnd).order('ticket_number');
  if (clash && clash.length) {
    const first = clash[0].ticket_number, last = clash[clash.length - 1].ticket_number;
    throw httpError(400, `${first === last ? `Number ${first} is` : `Numbers ${first}–${last} are`} already used by another series in this campaign, so this one can't stretch that far.`);
  }
  const rows = [];
  for (let n = from; n <= newEnd; n++) rows.push({ campaign_id: block.campaign_id, block_id: block.id, ticket_number: n });
  for (let i = 0; i < rows.length; i += 500) {
    const { error: e2 } = await supabase.from('tickets').insert(rows.slice(i, i + 500));
    if (e2) {
      await supabase.from('tickets').delete().eq('block_id', block.id).gt('ticket_number', block.range_end);
      throw httpError(500, 'Could not add the extra tickets, nothing was changed: ' + e2.message);
    }
  }
  const { error: e3 } = await supabase.from('ticket_blocks').update({ range_end: newEnd }).eq('id', block.id);
  if (e3) {
    await supabase.from('tickets').delete().eq('block_id', block.id).gt('ticket_number', block.range_end);
    throw httpError(500, 'Could not update the series, nothing was changed: ' + e3.message);
  }
  return { ok: true, added: newEnd - block.range_end, range_end: newEnd };
}

// The payment buttons a Seller can be given, and a plain name for each in messages.
const PAYMENT_METHODS = ['cash', 'machine', 'link'];
const PAYMENT_METHOD_NAMES = { cash: 'Cash', machine: 'Machine', link: 'Pay by link' };
function cleanPaymentMethods(v, what) {
  if (!Array.isArray(v) || !v.length) throw httpError(400, `Pick at least one payment option for ${what}.`);
  const out = [...new Set(v.map(String))];
  if (out.some(m => !PAYMENT_METHODS.includes(m))) throw httpError(400, 'Payment options must be cash, machine or link.');
  return PAYMENT_METHODS.filter(m => out.includes(m));   // always stored in the same order
}

// ---------- campaign dates, draft state, preview ----------
// Dates are UK calendar days ('YYYY-MM-DD'), compared as text. "Today" is always the UK date, whatever
// time zone the server runs in.
function ukToday() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }); }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function formatDay(s) { const [y, m, d] = String(s).split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; }
function cleanDate(v, what, { required } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw httpError(400, `Pick ${what}.`);
    return null;
  }
  const s = String(v).trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + 'T00:00:00Z') : null;   // "2026-13-45" is an Invalid Date, so check before toISOString
  const ok = !!parsed && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === s;
  if (!ok) throw httpError(400, `${what} isn't a valid date.`);
  const year = Number(s.slice(0, 4));
  if (year < 2020 || year > 2100) throw httpError(400, `${what} looks wrong — check the year.`);
  return s;
}
function checkDateOrder({ opens_on, closes_on, keep_until }) {
  if (opens_on && closes_on && closes_on < opens_on) throw httpError(400, "The closing date can't be before the opening date.");
  if (keep_until && closes_on && keep_until < closes_on) throw httpError(400, 'Keep the details until a date on or after the closing date.');
  if (keep_until && opens_on && keep_until < opens_on) throw httpError(400, 'Keep the details until a date on or after the opening date.');
}
// Is this campaign taking sales or applications today? draft / inactive / not_open / closed / open.
function campaignOpenState(c) {
  if (c.binned) return 'unavailable';
  if (c.is_draft) return 'draft';
  if (!c.active) return 'inactive';
  if (c.draw_locked_at) return 'closed';   // the list for the prize draw is frozen: no more tickets
  const today = ukToday();
  if (c.opens_on && today < c.opens_on) return 'not_open';
  if (c.closes_on && today > c.closes_on) return 'closed';
  return 'open';
}
function notOpenMessage(c, state) {
  if (c.draw_locked_at) return 'Ticket sales have closed for the prize draw.';
  if (state === 'not_open') return `This opens on ${formatDay(c.opens_on)}.`;
  if (state === 'closed') return `This closed on ${formatDay(c.closes_on)}.`;
  return 'This campaign is not available for purchase right now.';
}
// The campaign a public visitor is allowed to act on right now (look up numbers, buy), or a refusal.
async function openPublicCampaign(campaign_id, preview) {
  const { data: c } = await supabase.from('campaigns').select('id, active, binned, is_draft, opens_on, closes_on, draw_locked_at').eq('id', campaign_id).eq('public_page_enabled', true).maybeSingle();
  const state = c ? campaignOpenState(c) : 'unavailable';
  // A private preview link may look numbers up on a campaign that isn't open yet; buying is never allowed from it.
  if (state !== 'open' && !(c && !c.binned && preview && validPreviewToken(preview, campaign_id))) {
    throw httpError(404, c ? notOpenMessage(c, state) : 'This campaign is not available for purchase right now.');
  }
  return c;
}
// A private link that lets an Admin see a draft (or closed) campaign's public page exactly as the public will,
// for 24 hours. It only ever shows the page — a preview can never buy anything.
function previewSignature(campaign_id, exp) { return crypto.createHmac('sha256', SESSION_SECRET).update(`preview:${campaign_id}:${exp}`).digest('base64url'); }
function makePreviewToken(campaign_id) { const exp = Date.now() + 24 * 60 * 60 * 1000; return `${exp}.${previewSignature(campaign_id, exp)}`; }
function validPreviewToken(token, campaign_id) {
  const [exp, sig] = String(token || '').split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const want = Buffer.from(previewSignature(campaign_id, exp)), got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
async function campaignPreviewLink(session, { campaign_id }) {
  await requireCampaignManager(session, campaign_id);
  return { token: makePreviewToken(campaign_id) };
}

// Opening, closing and keep-until dates (and how many days later the details are removed), changed after creation.
// Moving "keep until" so that the removal day has already passed would remove that campaign's personal details at the
// next daily clean-up, so that needs an explicit confirmation.
async function setCampaignDates(session, { campaign_id, opens_on, closes_on, keep_until, retention_days, confirm }) {
  await requireCampaignManager(session, campaign_id);
  const { data: existing } = await supabase.from('campaigns').select('retention_days').eq('id', campaign_id).maybeSingle();
  const dates = {
    opens_on: cleanDate(opens_on, 'The opening date'),
    closes_on: cleanDate(closes_on, 'The closing date'),
    keep_until: cleanDate(keep_until, 'The "keep the details until" date', { required: true }),
    // Not sent = unchanged (an old screen keeps whatever the campaign already has).
    retention_days: cleanRetentionDays(retention_days, existing && existing.retention_days ? existing.retention_days : RETENTION_MAX_DAYS),
  };
  checkDateOrder(dates);
  const delDay = new Date(dates.keep_until + 'T00:00:00Z'); delDay.setUTCDate(delDay.getUTCDate() + dates.retention_days);
  const deleteOn = delDay.toISOString().slice(0, 10);
  const willClearNow = deleteOn < ukToday();
  if (willClearNow && !confirm) {
    const [{ count: pay }, { count: tix }] = await Promise.all([
      supabase.from('payments').select('id', { count: 'exact', head: true }).eq('campaign_id', campaign_id).or('payer_name.not.is.null,contact_value.not.is.null,client_ip.not.is.null'),
      supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('campaign_id', campaign_id).not('attendee_name', 'is', null),
    ]);
    if ((pay || 0) + (tix || 0) > 0) {
      throw httpError(409, `That date is already more than ${dates.retention_days} days ago, so the names and contact details of ${pay || 0} sale${pay === 1 ? '' : 's'} would be removed at the next daily clean-up. Choose a later date, or confirm to remove them.`);
    }
  }
  const { error } = await supabase.from('campaigns').update(dates).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true, delete_on: deleteOn, ...dates };
}

// A draft becomes a live campaign: visible to Sellers (if it's for them) and the public page works.
async function openCampaign(session, { campaign_id }) {
  await requireCampaignManager(session, campaign_id);
  const { error } = await supabase.from('campaigns').update({ is_draft: false, active: true }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// The church's contact email (shown on public pages as the person to ask about their details) and the link to
// its privacy notice. Both optional; the link must be a web address.
async function setOrgPrivacy(session, { contact_email, privacy_url }) {
  requireOrgRole(session, ['superadmin']);
  const email = String(contact_email == null ? '' : contact_email).trim().toLowerCase();
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw httpError(400, "That email address doesn't look right.");
  const url = String(privacy_url == null ? '' : privacy_url).trim();
  if (url && (url.length > 500 || !/^https:\/\/[^\s]+\.[^\s]+$/.test(url))) throw httpError(400, 'The privacy notice link must start with https://');
  const { error } = await supabase.from('organizations').update({ contact_email: email || null, privacy_url: url || null }).eq('id', session.org_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// The church's lottery registration with its local council (a registered society lottery): shown on every raffle's
// public page and ticket. The "valid until" date only drives a warning when a raffle runs past it.
async function setOrgLottery(session, { lottery_reg_number, lottery_authority, lottery_valid_until }) {
  requireOrgRole(session, ['superadmin']);
  const num = String(lottery_reg_number == null ? '' : lottery_reg_number).trim();
  const auth = String(lottery_authority == null ? '' : lottery_authority).trim();
  if (num.length > 40) throw httpError(400, 'The registration number is too long.');
  if (auth.length > 80) throw httpError(400, 'The council name is too long.');
  if (num && !/^[A-Za-z0-9 ./-]+$/.test(num)) throw httpError(400, 'The registration number can only hold letters, numbers, spaces and - / .');
  const until = cleanDate(lottery_valid_until, 'The registration end date');
  const { error } = await supabase.from('organizations').update({ lottery_reg_number: num || null, lottery_authority: auth || null, lottery_valid_until: until }).eq('id', session.org_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// How many tickets a Seller's Sell screen has pre-selected at the start of every sale (e.g. 5 for a raffle
// sold in fives). Whole number 0–50; 0 means start empty.
function cleanDefaultQty(v) {
  const n = Number(v);
  if (v === '' || v === null || v === undefined || !Number.isInteger(n) || n < 0 || n > 50) throw httpError(400, 'Pick a whole number from 0 to 50 (0 = start empty).');
  return n;
}
async function setDefaultTicketQty(session, { campaign_id, quantity }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const n = cleanDefaultQty(quantity);
  const { error } = await supabase.from('campaigns').update({ default_ticket_qty: n }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true, default_ticket_qty: n };
}

// Which payment buttons Sellers get for this campaign's physical tickets and for its online tickets —
// either may be given alone. (Admins/Sellers only; the public buy page always pays by link.)
async function setPaymentOptions(session, { campaign_id, physical, online }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const patch = {};
  if (physical !== undefined) patch.physical_payment_methods = cleanPaymentMethods(physical, 'physical tickets');
  if (online !== undefined) patch.online_payment_methods = cleanPaymentMethods(online, 'online tickets');
  if (!Object.keys(patch).length) throw httpError(400, 'Nothing to change');
  const { error } = await supabase.from('campaigns').update(patch).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true, ...patch };
}

const STALE_MINUTES = 35; // SumUp hosted checkouts are valid ~30 min; give a small buffer

// Base URL of this deployment, used to tell SumUp where to send payment notifications.
let baseUrl = process.env.URL || '';

// The single place that asks SumUp what actually happened to a checkout and updates our
// records to match. Used by the SumUp notification, the manual status check, the stale
// sweep and resend — so a payment is never marked paid (or failed) by two different rules.
// We never trust a notification's own content: it only tells us WHICH checkout to re-check,
// and the answer always comes from SumUp's API using our key.
async function syncCheckout(payment) {
  if (!payment.sumup_checkout_id) return payment.status;
  const resp = await fetch(`https://api.sumup.com/v0.1/checkouts/${payment.sumup_checkout_id}`, {
    headers: { 'Authorization': `Bearer ${SUMUP_API_KEY}` },
  });
  let data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw httpError(502, `SumUp status check failed (HTTP ${resp.status})`);

  // SumUp never flips an unpaid hosted checkout to "expired" in its API: a link nobody paid stays
  // PENDING forever, even though its payment page stops accepting payment after ~30 minutes
  // (seen: still PENDING, no transactions, no expiry field, 87 minutes on). So an unpaid checkout
  // older than STALE_MINUTES counts as expired — and is CANCELLED at SumUp first, so it can
  // never be paid afterwards. If SumUp refuses to cancel (it may have been paid a moment ago) we
  // look again before deciding anything.
  const checkoutAgeMin = (Date.now() - Date.parse(data.date || payment.created_at)) / 60000;
  // A card that is declined, or a payment screen abandoned, makes SumUp report FAILED — but the SAME link can still be paid
  // by a retry a minute later (seen: a link reported failed, then paid 5 minutes after it was made). So a FAILED report is not
  // the end while the link is still inside its time: the tickets stay held. Once the link is older than STALE_MINUTES it is
  // cancelled at SumUp first (so it can never be paid afterwards), and only then does it count as failed.
  if (data.status === 'FAILED' && payment.status === 'pending' && !paidAtSumup(data)) {
    if (checkoutAgeMin <= STALE_MINUTES) return payment.status;
    const cancelled = await cancelSumupCheckout(payment.sumup_checkout_id);
    if (!cancelled.ok) {
      const again = await fetch(`https://api.sumup.com/v0.1/checkouts/${payment.sumup_checkout_id}`, { headers: { 'Authorization': `Bearer ${SUMUP_API_KEY}` } });
      const d2 = await again.json().catch(() => ({}));
      if (again.ok) data = d2;
    }
  }
  if (data.status === 'PENDING' && payment.status === 'pending' && !(data.transactions || []).length && checkoutAgeMin > STALE_MINUTES) {
    const cancelled = await cancelSumupCheckout(payment.sumup_checkout_id);
    if (cancelled.ok) data = { ...data, status: 'EXPIRED' };
    else {
      const again = await fetch(`https://api.sumup.com/v0.1/checkouts/${payment.sumup_checkout_id}`, { headers: { 'Authorization': `Bearer ${SUMUP_API_KEY}` } });
      const d2 = await again.json().catch(() => ({}));
      if (again.ok) data = d2;
    }
  }

  if (data.status === 'PAID') {
    const tx = (data.transactions || [])[0] || {};
    if (payment.status === 'paid') return 'paid';
    if (payment.status === 'void') {
      // Paid after an Admin voided the sale — money has actually moved, so make that loud.
      await supabase.from('payments').update({
        sumup_transaction_code: tx.transaction_code || null, sumup_transaction_id: tx.id || null,
        void_reason: `${payment.void_reason || ''} — WARNING: SumUp shows this checkout WAS PAID (${tx.transaction_code || 'no code'}). Refund needed.`,
        attention_note: `Paid at SumUp${tx.transaction_code ? ` (${tx.transaction_code})` : ''} after this sale was voided, and its tickets were released. Refund it in SumUp (then record the refund), or give the buyer new ticket numbers.`,
        attention_done_at: null, attention_done_by: null,
      }).eq('id', payment.id);
      return 'void';
    }
    // Paid after we had already given up on the link (it was marked failed and its online tickets released): put the same
    // numbers back if nobody has taken them. If somebody has, the money is real and the tickets are gone — say so loudly.
    const gone = payment.status === 'pending' ? [] : await reclaimSnapshotTickets(payment);
    await supabase.from('payments').update({ status: 'paid', sumup_transaction_code: tx.transaction_code || null, sumup_transaction_id: tx.id || null }).eq('id', payment.id);
    if (gone.length) await flagPaidWithoutTickets(payment, gone, tx.transaction_code);
    if (payment.status === 'failed') await restoreRegistrationAfterLatePayment(payment, tx.transaction_code);
    await supabase.from('tickets').update({ status: 'paid' }).eq('payment_id', payment.id);
    await supabase.from('registrations').update({ status: 'submitted' }).eq('payment_id', payment.id).eq('status', 'awaiting_payment');   // a paid registration is now in
    await shopOrderPaid(payment);   // a Repository order for this payment is now paid (or is taken back if it had been given up)
    await listingPaid(payment);     // a Listings fee: the listing now waits for the office to approve it
    await candlePaid(payment);      // a candle request: now paid, so it goes on the list
    await donationPaid(payment);    // a donation: now paid
    return 'paid';
  }
  if ((data.status === 'FAILED' || data.status === 'EXPIRED') && payment.status === 'pending') {
    await supabase.from('payments').update({ status: 'failed' }).eq('id', payment.id);
    await supabase.from('registrations').update({ status: 'cancelled', decision_note: 'Payment not completed' }).eq('payment_id', payment.id).eq('status', 'awaiting_payment');   // the place goes back
    await shopOrderFailed(payment);   // a Repository order for this payment is cancelled and its stock goes back
    await listingFailed(payment);     // a Listings fee that never came: the listing is cancelled
    await candleFailed(payment);      // a candle request that was never paid is cancelled
    await donationFailed(payment);    // a donation that was never paid is cancelled
    // A PHYSICAL ticket stays 'held' — it's already in someone's hand, so it must never
    // quietly become resellable; only an explicit Admin Void does that. An ONLINE ticket was
    // never physically handed to anyone, so an unpaid one is simply released back to its series.
    const { data: rows } = await supabase.from('tickets').select('id, ticket_blocks!inner(type)').eq('payment_id', payment.id);
    const onlineIds = (rows || []).filter(t => t.ticket_blocks.type === 'digital').map(t => t.id);
    if (onlineIds.length) await supabase.from('tickets').update({ status: 'unsold', tier_id: null, payment_id: null, sold_by: null, sold_at: null }).in('id', onlineIds);
    return 'failed';
  }
  return payment.status;
}

// Has SumUp taken the money for this checkout? (Its own status names are "SUCCESSFUL" / "PAID" for a completed card payment.)
function paidAtSumup(data) {
  return (data.transactions || []).some(t => ['SUCCESSFUL', 'PAID'].includes(String(t && t.status || '').toUpperCase()));
}
// Takes back, for a payment that has just turned out to be paid, the tickets it was for and that were released in between —
// provided they are still unsold. Returns the ones that could not be put back (somebody else now holds them).
async function reclaimSnapshotTickets(payment) {
  const snap = Array.isArray(payment.ticket_snapshot) ? payment.ticket_snapshot : [];
  if (!snap.length) return [];
  const { data: held } = await supabase.from('tickets').select('block_id, ticket_number').eq('payment_id', payment.id);
  const have = new Set((held || []).map(t => `${t.block_id}:${t.ticket_number}`));
  const lost = [];
  for (const s of snap) {
    if (have.has(`${s.block_id}:${s.ticket_number}`)) continue;
    const { data: got } = await supabase.from('tickets').update({ status: 'paid', tier_id: s.tier_id, payment_id: payment.id, sold_at: payment.sold_at || new Date().toISOString() })
      .eq('campaign_id', payment.campaign_id).eq('block_id', s.block_id).eq('ticket_number', s.ticket_number).eq('status', 'unsold').is('payment_id', null).select('id');
    if (!got || !got.length) lost.push(s);
  }
  return lost;
}
// A payment that is paid but whose tickets now belong to somebody else. It stays "paid" (the money is real) and is put in front
// of an Admin in Needs Attention until they have refunded it or given the buyer new numbers.
async function flagPaidWithoutTickets(payment, lost, code) {
  const { data: blocks } = await supabase.from('ticket_blocks').select('id, number_prefix').eq('campaign_id', payment.campaign_id);
  const label = (s) => `${((blocks || []).find(b => b.id === s.block_id) || {}).number_prefix || ''}${s.ticket_number}`;
  const note = `Paid at SumUp${code ? ` (${code})` : ''}, but ${lost.map(label).join(', ')} had already been given to someone else. Refund this payment, or give the buyer new ticket numbers.`;
  await supabase.from('payments').update({ attention_note: note, attention_done_at: null, attention_done_by: null }).eq('id', payment.id);
}
// A registration's place goes back the moment its payment is written off. If that payment then turns out to be paid, the person
// has paid for a place they no longer hold: restore it if it is still free, otherwise flag it for an Admin.
async function restoreRegistrationAfterLatePayment(payment, code) {
  const { data: reg } = await supabase.from('registrations').select('id, reg_number, status, decision_note').eq('payment_id', payment.id).maybeSingle();
  if (!reg || reg.status !== 'cancelled' || reg.decision_note !== 'Payment not completed') return;
  const { data: c } = await supabase.from('campaigns').select('id, places').eq('id', payment.campaign_id).maybeSingle();
  const left = c ? await registrationPlacesLeft(c) : 0;
  if (left === null || left > 0) { await supabase.from('registrations').update({ status: 'submitted', decision_note: null }).eq('id', reg.id); return; }
  await supabase.from('payments').update({ attention_note: `Paid at SumUp${code ? ` (${code})` : ''}, but the place for registration ${displayRegNumber(reg.reg_number)} had already gone to someone else. Refund this payment, or accept the registration anyway.`, attention_done_at: null, attention_done_by: null }).eq('id', payment.id);
}

async function releaseStalePendingLinkPayments() {
  const cutoff = new Date(Date.now() - STALE_MINUTES * 60 * 1000).toISOString();
  const { data: stale } = await supabase.from('payments')
    .select('*').eq('method', 'link').eq('status', 'pending').lt('created_at', cutoff);
  for (const p of stale || []) {
    try { await syncCheckout(p); } catch { /* leave it for the next sweep rather than guessing */ }
  }
}

async function listCampaigns(session, { include_inactive } = {}) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin', 'finance', 'volunteer']);
  // A Volunteer who does not sell, or who is looking at the Campaigns tab rather than the Sell screen, gets a look-only list: ongoing campaigns,
  // never drafts, registration forms or anything switched off.
  const lookOnly = session.role === 'volunteer' && (include_inactive || !session.also_sells);
  const asSeller = sellsTickets(session) && !lookOnly;
  // The database is an ocean away from the server, so every round trip counts: independent
  // queries run side by side rather than one after another. The expired-link sweep doesn't change
  // what this returns (campaigns, prices, series), so it overlaps the first query, and only runs
  // at most once a minute (sweepIfDue) instead of on every screen load.
  let q = supabase.from('campaigns').select('*').eq('org_id', session.org_id).eq('binned', false).order('created_at');
  const sellableOnly = !lookOnly && !(include_inactive && !asSeller);   // the Sell screen vs the Admin lists
  if (sellableOnly || lookOnly) q = q.eq('active', true);
  const [{ data: campaigns }] = await Promise.all([q, sweepIfDue().catch(() => { /* housekeeping only */ })]);

  const campaignIds = campaigns.map(c => c.id);
  const [{ data: tiers }, { data: blocks }, disabledRes] = await Promise.all([
    campaignIds.length ? supabase.from('tiers').select('*').in('campaign_id', campaignIds).order('sort_order') : { data: [] },
    campaignIds.length ? supabase.from('ticket_blocks').select('*').in('campaign_id', campaignIds) : { data: [] },
    // A row here means this specific campaign is explicitly DISABLED for this user —
    // default is full access to every active campaign, unless a SuperAdmin switched one off.
    asSeller ? supabase.from('user_campaigns').select('campaign_id').eq('user_id', session.uid) : { data: [] },
  ]);

  let visible = campaigns;
  if (asSeller) {
    const disabledIds = new Set(((disabledRes && disabledRes.data) || []).map(a => a.campaign_id));
    visible = campaigns.filter(c => !disabledIds.has(c.id) && !c.public_only);
  }
  if (lookOnly) visible = visible.filter(c => c.kind !== 'registration' && !c.is_draft);
  // Something to sell from only appears while it is actually open: not before its opening date, not after it closes.
  // An online-only campaign is never sold in person, so it is not on anyone's Sell screen (Seller, Admin or SuperAdmin alike).
  if (sellableOnly) visible = visible.filter(c => c.kind !== 'registration' && !c.public_only && campaignOpenState(c) === 'open');
  visible = visible.filter(c => !shopIsHiddenCampaign(c));   // the Repository's weekend campaigns and the Listings months are never listed

  return {
    campaigns: visible.map(c => ({
      ...c,
      tiers: tiers.filter(t => t.campaign_id === c.id),
      blocks: blocks.filter(b => b.campaign_id === c.id),
    })),
  };
}

async function setCampaignActive(session, { campaign_id, active }) {
  await requireCampaignManager(session, campaign_id);
  const { error } = await supabase.from('campaigns').update({ active }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// Binning is deliberately different from Inactive: Inactive campaigns still count in "All
// Campaigns" totals (their history really happened). Binned campaigns are excluded entirely
// from every dashboard and every seller's stats, as if they never existed for reporting
// purposes — while the underlying tickets/payments are kept, not wiped, so a mistaken bin
// can be undone and reports can still be pulled if needed.
async function binCampaign(session, { campaign_id }) {
  await requireCampaignManager(session, campaign_id);   // SuperAdmin, or Finance / Priest for a registration form they made
  const { error } = await supabase.from('campaigns').update({ binned: true }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
// Delete a DRAFT for good (a campaign or form that was started and never opened). Only while it is a draft, and only if nothing has ever happened on it:
// no sale, no payment, no registration, no waiting-list entry. Anything that was opened is moved to the Recycle Bin instead, never deleted.
async function deleteDraftCampaign(session, { campaign_id }) {
  await requireCampaignManager(session, campaign_id);   // SuperAdmin or Priest; Finance only for a registration form they made themselves
  const { data: c } = await supabase.from('campaigns').select('id, name, is_draft, form_def').eq('id', campaign_id).maybeSingle();
  if (!c || shopIsHiddenCampaign(c)) throw httpError(404, 'Campaign not found');
  if (!c.is_draft) throw httpError(400, 'Only a draft can be deleted. A campaign that has been opened can be moved to the Recycle Bin instead.');
  const n = async (table, extra) => { let q = supabase.from(table).select('id', { count: 'exact', head: true }).eq('campaign_id', c.id); if (extra) q = extra(q); const { count } = await q; return count || 0; };
  const [payments, regs, waiting, sold, recon] = await Promise.all([n('payments'), n('registrations'), n('waiting_list'), n('tickets', q => q.neq('status', 'unsold')), n('cash_recon')]);
  if (payments || regs || waiting || sold || recon) throw httpError(400, 'This draft already has activity on it, so it cannot be deleted. Move it to the Recycle Bin instead.');
  for (const table of ['user_campaigns', 'tickets', 'ticket_blocks', 'tiers']) {
    const { error } = await supabase.from(table).delete().eq('campaign_id', c.id);
    if (error) throw httpError(400, 'Could not delete the draft: ' + error.message);
  }
  const { error } = await supabase.from('campaigns').delete().eq('id', c.id).eq('org_id', session.org_id).eq('is_draft', true);
  if (error) throw httpError(400, 'Could not delete the draft: ' + error.message);
  return { ok: true, name: c.name };
}
async function restoreCampaign(session, { campaign_id }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  // Force Inactive on restore — reactivating (making it sellable again) is a separate,
  // deliberate step, not an automatic side-effect of un-binning.
  const { error } = await supabase.from('campaigns').update({ binned: false, active: false }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
// Changes who can buy a campaign after it's already been created: hidden from Sellers (public_only)
// and/or whether the public buy page works at all (public_page_enabled) — either may be given alone.
async function setCampaignVisibility(session, { campaign_id, public_only, public_page_enabled }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const patch = {};
  if (public_only !== undefined) patch.public_only = !!public_only;
  if (public_page_enabled !== undefined) {
    if (public_page_enabled) {
      const { data: blocks } = await supabase.from('ticket_blocks').select('id').eq('campaign_id', campaign_id).eq('type', 'digital').limit(1);
      if (!blocks || !blocks.length) throw httpError(400, 'This campaign has no online series — add one before turning the public page on.');
    }
    patch.public_page_enabled = !!public_page_enabled;
  }
  if (!Object.keys(patch).length) throw httpError(400, 'Nothing to change');
  const { error } = await supabase.from('campaigns').update(patch).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
async function listBinnedCampaigns(session) {
  requireOrgRole(session, ['superadmin']);
  const { data } = await supabase.from('campaigns').select('*').eq('org_id', session.org_id).eq('binned', true).order('created_at');
  return { campaigns: data };
}

function csvEscape(val) {
  if (val === null || val === undefined) return '';
  let s = String(val);
  // A buyer's name comes from a public form. Spreadsheets treat a leading = + - @ as a formula,
  // so defuse those (leaving ordinary phone numbers and amounts alone).
  if (typeof val === 'string' && /^[=+\-@\t\r]/.test(s) && !/^[+-]?[0-9][0-9 ()-]*$/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCampaignReport(session, { campaign_id }) {
  requireOrgRole(session, ['superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const { data: campaign } = await supabase.from('campaigns').select('*').eq('id', campaign_id).single();
  if (!campaign) throw httpError(404, 'Campaign not found');

  const { data: tiers } = await supabase.from('tiers').select('*').eq('campaign_id', campaign_id);
  const { data: blocks } = await supabase.from('ticket_blocks').select('*').eq('campaign_id', campaign_id);
  const tickets = await fetchAll(() => supabase.from('tickets').select('*').eq('campaign_id', campaign_id).order('ticket_number'));
  const payments = await fetchAll(() => supabase.from('payments').select('*').eq('campaign_id', campaign_id).order('id'));
  const { data: users } = await supabase.from('users').select('id,name').eq('org_id', session.org_id);
  const userName = (id) => (users.find(u => u.id === id) || {}).name || '';
  const tierName = (id) => (tiers.find(t => t.id === id) || {}).name || '';
  const blockLabel = (id) => (blocks.find(b => b.id === id) || {}).label || '';
  const displayNumber = (t) => `${(blocks.find(b => b.id === t.block_id) || {}).number_prefix || ''}${t.ticket_number}`;
  const paymentById = {};
  for (const p of payments) paymentById[p.id] = p;

  const headers = [
    'Ticket Number', 'Display Number', 'Block', 'Tier', 'Ticket Status', 'Buyer Name', 'Method', 'Payment Amount',
    'Payment Status', 'Seller', 'Sold At', 'Cash Confirmed By', 'Cash Confirmed At',
    'Voided', 'Void Reason', 'SumUp Reference', 'SumUp Transaction Code', 'Link Sent To', 'Link Sent Via', 'Link Sent At',
    'Refund Amount', 'Refund Note', 'Refunded At',
  ];
  const rows = tickets.map(t => {
    const p = t.payment_id ? paymentById[t.payment_id] : null;
    return [
      t.ticket_number,
      displayNumber(t),
      blockLabel(t.block_id),
      tierName(t.tier_id),
      t.status,
      p ? p.payer_name || '' : '',
      p ? p.method : '',
      p ? Number(p.amount).toFixed(2) : '',
      p ? p.status : '',
      userName(t.sold_by),
      t.sold_at || '',
      p && p.cash_confirmed_by ? userName(p.cash_confirmed_by) : '',
      p && p.cash_confirmed_at ? p.cash_confirmed_at : '',
      p && p.voided ? 'Yes' : '',
      p ? p.void_reason || '' : '',
      p ? p.sumup_checkout_ref || '' : '',
      p ? p.sumup_transaction_code || '' : '',
      p ? p.contact_value || '' : '',
      p ? p.contact_channel || '' : '',
      p ? p.link_shared_at || '' : '',
      p && p.refund_amount != null ? Number(p.refund_amount).toFixed(2) : '', p ? p.refund_note || '' : '', p ? p.refunded_at || '' : '',
    ];
  });
  // A voided or expired sale no longer holds any ticket row (voiding deliberately frees the number),
  // so it would otherwise vanish from this report entirely. Its permanent snapshot puts it back in,
  // appended at the end, against the number(s) it was actually for.
  const coveredPaymentIds = new Set(tickets.filter(t => t.payment_id).map(t => t.payment_id));
  for (const p of payments) {
    if (!Array.isArray(p.ticket_snapshot) || !p.ticket_snapshot.length || coveredPaymentIds.has(p.id)) continue;
    for (const t of p.ticket_snapshot) {
      rows.push([
        t.ticket_number,
        `${(blocks.find(b => b.id === t.block_id) || {}).number_prefix || ''}${t.ticket_number}`,
        blockLabel(t.block_id), tierName(t.tier_id),
        '(released — see Payment Status)',
        p.payer_name || '', p.method, Number(p.amount).toFixed(2), p.status, userName(p.seller_id), '',
        p.cash_confirmed_by ? userName(p.cash_confirmed_by) : '', p.cash_confirmed_at || '',
        p.voided ? 'Yes' : '', p.void_reason || '', p.sumup_checkout_ref || '', p.sumup_transaction_code || '',
        p.contact_value || '', p.contact_channel || '', p.link_shared_at || '',
        p.refund_amount != null ? Number(p.refund_amount).toFixed(2) : '', p.refund_note || '', p.refunded_at || '',
      ]);
    }
  }

  const csv = [headers, ...rows].map(r => r.map(csvEscape).join(',')).join('\n');
  const filename = `${campaign.name.replace(/[^a-z0-9-]/gi, '_')}-report-${new Date().toISOString().slice(0, 10)}.csv`;
  return { csv, filename };
}

// ---------- Selling ----------

// A payment's seller_id is null exactly when a buyer purchased directly with no seller
// involved (see publicPurchase below) — a real, intentional case, distinct from "we have an
// id but can't find that user" (which would be a genuine data problem).
function sellerLabel(sellerId, users) {
  if (!sellerId) return 'Online (self-service)';
  const u = users.find(x => x.id === sellerId);
  return u ? u.name : 'Unknown';
}

// Fetch a ticket to check it's unsold & find it, without locking it yet. Works the same for
// a physical or online series now — both pre-populate real rows across a declared range.
async function checkTicket(session, { campaign_id, ticket_number }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const { data } = await supabase.from('tickets').select('*')
    .eq('campaign_id', campaign_id).eq('ticket_number', ticket_number).maybeSingle();
  if (!data) throw httpError(404, `Ticket ${ticket_number} doesn't exist in this campaign`);
  if (data.status !== 'unsold') throw httpError(409, `Ticket ${ticket_number} is already ${data.status}`);
  return { ok: true };
}

// The same check for a whole run of numbers in ONE request (a seller selling 20 tickets used to
// send 20). Returns one result per number, in the order asked: { ticket_number, ok } or
// { ticket_number, ok: false, error } with the exact wording the single check uses.
const MAX_BATCH_CHECK = 200;
async function checkTickets(session, { campaign_id, ticket_numbers }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  if (!Array.isArray(ticket_numbers) || !ticket_numbers.length) throw httpError(400, 'No ticket numbers to check');
  if (ticket_numbers.length > MAX_BATCH_CHECK) throw httpError(400, `Check at most ${MAX_BATCH_CHECK} numbers at a time`);
  const nums = ticket_numbers.map(Number);
  if (nums.some(n => !Number.isInteger(n))) throw httpError(400, 'Ticket numbers must be whole numbers');
  const { data: rows } = await supabase.from('tickets').select('ticket_number, status').eq('campaign_id', campaign_id).in('ticket_number', nums);
  const statusByNum = Object.fromEntries((rows || []).map(r => [r.ticket_number, r.status]));
  const results = nums.map(n => {
    if (!(n in statusByNum)) return { ticket_number: n, ok: false, error: `Ticket ${n} doesn't exist in this campaign` };
    if (statusByNum[n] !== 'unsold') return { ticket_number: n, ok: false, error: `Ticket ${n} is already ${statusByNum[n]}` };
    return { ticket_number: n, ok: true };
  });
  return { results };
}

// tier_counts: { [tier_id]: count }. Exactly one of:
//   ticket_numbers   — specific numbers wanted (a "lucky number" pick, or physical's usual
//                      sequential entry). Resolved by campaign + number, not a pre-chosen
//                      block — a campaign can have more than one block of a type (e.g. a
//                      physical top-up, or a second online series).
//   auto_assign_block_id — "any available", claims the lowest-numbered unsold tickets in
//                      that one specific block (needed here since a campaign could have more
//                      than one pool to choose from).
// One buyer name covers the whole transaction.
// client_ref: a random reference the phone generates per sale attempt. If the reply is lost
// on a weak signal and the seller retries, the same reference makes this return the ORIGINAL
// sale rather than creating a second one (see replaySale).
// The Sell screen sends its build date with every sale. A phone that has had the app open since before an update
// still runs the old screen, which may leave out something the server now requires, so it is told plainly to
// refresh instead of getting a confusing error. Raise this date whenever a sale needs something new from the screen.
const MIN_SELL_BUILD = '2026-10-13';
async function recordSale(session, { campaign_id, tier_counts, ticket_numbers, auto_assign_block_id, method, payer_name, contact_value, client_ref, build }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin']);
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  client_ref = cleanClientRef(client_ref);
  if (client_ref) {
    const replay = await replaySale(client_ref, session.uid);
    if (replay) return replay;
  }
  if (String(build || '') < MIN_SELL_BUILD) {
    const outdated = httpError(409, 'The app has been updated. Please refresh this page (pull down, or close the app and open it again), then record the sale. Nothing has been recorded yet.');
    outdated.code = 'app_outdated';   // lets a screen new enough to know this ask for the update itself
    throw outdated;
  }
  if (!['cash', 'machine', 'link'].includes(method)) throw httpError(400, 'Payment method must be cash, machine or link');
  if (!!ticket_numbers === !!auto_assign_block_id) {
    throw httpError(400, 'Specify either exact ticket numbers or a block to auto-assign from, not both or neither.');
  }

  const { data: campaign } = await supabase.from('campaigns').select('*').eq('id', campaign_id).single();
  if (!campaign) throw httpError(404, 'Campaign not found');
  if (campaign.public_only) throw httpError(400, 'This campaign is online only, so it cannot be sold in person. Nothing has been recorded.');
  // A campaign takes sales only while it is open: opened (not a draft), switched on, and between its dates.
  const openState = campaignOpenState(campaign);
  if (campaign.draw_locked_at) throw httpError(400, 'Ticket sales have closed for the prize draw. Nothing has been recorded.');
  if (openState !== 'open') {
    throw httpError(400, openState === 'not_open' ? `Sales for this campaign open on ${formatDay(campaign.opens_on)}.`
      : openState === 'closed' ? `Sales for this campaign closed on ${formatDay(campaign.closes_on)}.`
      : "This campaign isn't open for sales.");
  }
  const { data: tiers } = await supabase.from('tiers').select('*').eq('campaign_id', campaign_id);
  const { data: blocks } = await supabase.from('ticket_blocks').select('*').eq('campaign_id', campaign_id);

  const counts = tiers.map(t => ({ tier: t, count: Number(tier_counts[t.id]) || 0 }));
  const totalCount = counts.reduce((s, c) => s + c.count, 0);
  if (totalCount <= 0) throw httpError(400, 'Enter at least one ticket count');
  if (!Number.isInteger(totalCount) || counts.some(c => !Number.isInteger(c.count) || c.count < 0)) {
    throw httpError(400, 'Ticket counts must be whole numbers, zero or more.');
  }
  const buyerName = cleanName(payer_name, 'The buyer name');

  const tierIdSequence = [];
  counts.forEach(c => { for (let i = 0; i < c.count; i++) tierIdSequence.push(c.tier.id); });
  const amount = counts.reduce((s, c) => s + c.count * Number(c.tier.price), 0);

  // Cash/Machine/Link are all available for online tickets too, same as physical — the
  // trust model is identical whether a seller is standing there taking cash for a physical
  // ticket or an online lucky number, since it's the same seller vouching for it in person
  // either way. Link-only is a rule for an *unattended* sale (no seller present, e.g. a
  // future public buyer-direct page), not a rule about the ticket's type as such — this
  // action is only ever reachable by an authenticated seller/admin/superadmin, so that
  // restriction doesn't apply here.
  let autoAssignBlock = null;
  const soldTypes = new Set();   // which kinds of ticket (physical / digital) this sale covers
  if (auto_assign_block_id) {
    autoAssignBlock = blocks.find(b => b.id === auto_assign_block_id);
    if (!autoAssignBlock) throw httpError(404, 'Ticket block not found in this campaign');
    soldTypes.add(autoAssignBlock.type);
  } else if (!ticket_numbers.length || ticket_numbers.length !== totalCount) {
    throw httpError(400, `Entered ${ticket_numbers ? ticket_numbers.length : 0} ticket number(s) but ${totalCount} were specified — these must match.`);
  } else {
    // Picking a specific "lucky number" for an online ticket is reserved for the public
    // buyer page (/buy.html, via public_purchase) — this action is only ever reachable by an
    // authenticated seller/admin/superadmin, who always get the next available number(s)
    // instead, same as a physical seller working through their stack.
    const nums = ticket_numbers.map(Number);
    const { data: existingRows } = await supabase.from('tickets').select('block_id').eq('campaign_id', campaign_id).in('ticket_number', nums);
    const touchedBlockIds = new Set((existingRows || []).map(r => r.block_id));
    if (blocks.some(b => touchedBlockIds.has(b.id) && b.type === 'digital')) {
      throw httpError(400, 'Choosing a specific online ticket number is only available to buyers on the public purchase page — use "Any available" here instead.');
    }
    for (const b of blocks) if (touchedBlockIds.has(b.id)) soldTypes.add(b.type);
  }
  // The Admin chooses, per campaign, which payment buttons a Seller gets for physical tickets and for
  // online tickets (e.g. no "Pay by link" for printed tickets handed over on the spot). Enforced here, not
  // just by hiding the button. The public buy page is a separate channel and always pays by link.
  for (const t of soldTypes) {
    const allowed = (t === 'digital' ? campaign.online_payment_methods : campaign.physical_payment_methods) || PAYMENT_METHODS;
    if (!allowed.includes(method)) {
      throw httpError(400, `${PAYMENT_METHOD_NAMES[method]} isn't available for ${t === 'digital' ? 'online' : 'physical'} tickets in this campaign — use ${allowed.map(m => PAYMENT_METHOD_NAMES[m]).join(' or ')} instead.`);
    }
  }
  // Every sale needs the buyer's name and a mobile number or email, whatever the ticket or payment method:
  // it is how a raffle winner is reached and how a buyer is found again. (They are removed automatically
  // 90 days after the campaign's "keep until" date.)
  const isOnlineSale = !!(autoAssignBlock && autoAssignBlock.type === 'digital');
  if (!buyerName) {
    throw httpError(400, method === 'link' ? "Enter the buyer's name — the payment link is sent to them." : isOnlineSale ? "An online ticket needs the buyer's name — the ticket lives on their phone." : "Enter the buyer's name.");
  }
  if (!String(contact_value || '').trim() && method !== 'link') {
    throw httpError(400, isOnlineSale ? "An online ticket needs the buyer's mobile number or email — that is where their ticket is sent." : "Enter the buyer's mobile number or email.");
  }
  const contact = parseContact(contact_value);

  const initialStatus = method === 'cash' ? 'cash_pending' : (method === 'machine' ? 'paid' : 'held');

  const { data: payment, error: payErr } = await supabase.from('payments')
    .insert({ campaign_id, method, amount, status: 'pending', seller_id: session.uid, payer_name: buyerName || null, contact_value: contact ? contact.value : null, client_ref: client_ref || null })
    .select().single();
  if (payErr) {
    // Two copies of the same attempt raced each other: the unique client_ref let only one in.
    if (payErr.code === '23505' && client_ref) {
      const replay = await replaySale(client_ref, session.uid);
      if (replay) return replay;
    }
    throw httpError(500, payErr.message);
  }

  if (auto_assign_block_id) {
    const { error: claimErr } = await supabase.rpc('claim_lowest_available_tickets', {
      p_block_id: auto_assign_block_id, p_tier_ids: tierIdSequence, p_status: initialStatus, p_payment_id: payment.id, p_sold_by: session.uid,
    });
    if (claimErr) {
      await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'not enough tickets available' }).eq('id', payment.id);
      throw httpError(409, `Not enough tickets are available in "${autoAssignBlock.label}" right now — try a smaller quantity.`);
    }
  } else {
    // Atomic, all-or-nothing claim, resolved by campaign + ticket number rather than a
    // pre-chosen block. The DB function rolls back every update if even one requested ticket
    // isn't currently 'unsold', so there's no window where a crash or network blip could
    // leave a sale half-claimed.
    const items = ticket_numbers.map((num, i) => ({ ticket_number: Number(num), tier_id: tierIdSequence[i] }));
    const { error: claimErr } = await supabase.rpc('claim_specific_tickets', {
      p_campaign_id: campaign_id, p_items: items, p_status: initialStatus, p_payment_id: payment.id, p_sold_by: session.uid,
    });
    if (claimErr) {
      // Even though the claim failed, we already know exactly which numbers were asked for —
      // record them now, on the payment itself, so this attempt still shows what it was FOR even
      // after nothing is left to join to (this ticket now belongs to whoever's claim won the race).
      const attemptSnapshot = items.map(it => {
        const blk = blocks.find(b => it.ticket_number >= b.range_start && it.ticket_number <= b.range_end);
        return { ticket_number: it.ticket_number, tier_id: it.tier_id, block_id: blk ? blk.id : null };
      });
      await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'ticket unavailable at claim time', ticket_snapshot: attemptSnapshot }).eq('id', payment.id);
      // Figure out WHY the claim failed, so the message is accurate rather than assuming a
      // race — the far more common cause is a typo or wrong campaign selected. Nothing was
      // actually claimed (the function rolled itself back), so this reads fresh state.
      for (const num of ticket_numbers.map(Number)) {
        const { data: existing } = await supabase.from('tickets').select('status').eq('campaign_id', campaign_id).eq('ticket_number', num).maybeSingle();
        if (!existing) throw httpError(404, `Ticket ${num} doesn't exist in ${campaign.name} — check the campaign selected and the number entered.`);
        if (existing.status !== 'unsold') throw httpError(409, `Ticket ${num} is already ${existing.status} — sale cancelled, please recheck.`);
      }
      throw httpError(409, 'One or more tickets became unavailable — sale cancelled, please recheck.');
    }
  }

  // Read back exactly what was claimed — the caller (esp. an auto-assigned sale, whose
  // numbers it couldn't have known in advance) needs the real tickets, both to display them
  // and to restore an accurate Undo if the payment method was mis-tapped.
  const { data: soldTicketRows } = await supabase.from('tickets').select('ticket_number, tier_id, block_id').eq('payment_id', payment.id).order('ticket_number');
  const tierNameById = Object.fromEntries(tiers.map(t => [t.id, t.name]));
  const blockById = Object.fromEntries(blocks.map(b => [b.id, b]));
  const soldTickets = soldTicketRows.map(t => ({
    ticket_number: t.ticket_number, tier_id: t.tier_id, tier_name: tierNameById[t.tier_id],
    display_number: `${(blockById[t.block_id] || {}).number_prefix || ''}${t.ticket_number}`,
  }));
  // Recorded once, permanently, on the payment itself — so this sale still shows its ticket
  // number(s) even after a later void frees them (voiding deliberately unlinks the live tickets).
  const ticketSnapshot = soldTicketRows.map(t => ({ ticket_number: t.ticket_number, tier_id: t.tier_id, block_id: t.block_id }));

  if (method === 'cash') {
    const { error: cashErr } = await supabase.from('payments').update({ status: 'pending', ticket_snapshot: ticketSnapshot }).eq('id', payment.id);
    if (cashErr) { await abortSale(payment.id, 'could not record the sale'); throw httpError(500, SALE_NOT_SAVED); }
    return { ok: true, payment_id: payment.id, amount, method: 'cash', contact_value: contact ? contact.value : undefined, tickets: soldTickets };
  }
  if (method === 'machine') {
    // Tapped on the POS machine outside the church and already confirmed there — we're just logging it.
    const { error: machineErr } = await supabase.from('payments').update({ status: 'paid', ticket_snapshot: ticketSnapshot }).eq('id', payment.id);
    if (machineErr) { await abortSale(payment.id, 'could not record the sale'); throw httpError(500, SALE_NOT_SAVED); }
    return { ok: true, payment_id: payment.id, amount, method: 'machine', contact_value: contact ? contact.value : undefined, tickets: soldTickets };
  }

  // link: a fresh SumUp checkout for THIS sale. Its reference is this sale's own id, so every
  // payment SumUp reports can be matched back to exactly these tickets and this buyer.
  // What this sale is for is written down BEFORE the SumUp link exists, so money can never arrive for a sale we cannot identify.
  const { error: snapErr } = await supabase.from('payments').update({ ticket_snapshot: ticketSnapshot }).eq('id', payment.id);
  if (snapErr) { await abortSale(payment.id, 'could not record the sale'); throw httpError(500, SALE_NOT_SAVED); }
  const created = await createSumupCheckout({ payment_id: payment.id, refSuffix: '', amount, campaignName: campaign.name, ticketNumbers: soldTickets.map(t => t.display_number) });
  if (!created.ok) {
    await releaseSaleTickets(payment.id);
    await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'could not create SumUp payment link' }).eq('id', payment.id);
    throw httpError(502, created.message);
  }
  const { error: linkErr } = await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url, ticket_snapshot: ticketSnapshot }).eq('id', payment.id);
  if (linkErr) { await abortSale(payment.id, 'could not save the payment link', created.checkout_id); throw httpError(500, SALE_NOT_SAVED); }   // the link is closed, so nobody can pay for a sale we have no record of
  return { ok: true, payment_id: payment.id, amount, method: 'link', pay_url: created.pay_url, contact_value: contact.value, contact_kind: contact.kind, tickets: soldTickets };
}

// Returns the response an earlier attempt with this client_ref produced, or null if there was
// no such attempt. This is what makes a retry safe after a dropped connection: the sale either
// already happened (we hand back the same result) or it didn't (null, so the caller proceeds).
async function replaySale(client_ref, expectedSellerId) {
  const { data: p } = await supabase.from('payments').select('*').eq('client_ref', client_ref).maybeSingle();
  if (!p) return null;
  if ((p.seller_id || null) !== (expectedSellerId || null)) throw httpError(409, 'That reference has already been used.');
  if (p.status === 'void') {
    throw httpError(409, `That earlier attempt didn't go through${p.void_reason ? ` (${p.void_reason})` : ''} — please try again.`);
  }
  const { data: rows } = await supabase.from('tickets').select('ticket_number, tier_id, block_id').eq('payment_id', p.id).order('ticket_number');
  if (!rows || !rows.length || (p.method === 'link' && !p.link_url)) {
    throw httpError(409, 'This sale is still being processed — give it a few seconds, then check Recent sales before trying again.');
  }
  const { data: tiers } = await supabase.from('tiers').select('id, name').eq('campaign_id', p.campaign_id);
  const { data: blocks } = await supabase.from('ticket_blocks').select('id, number_prefix').eq('campaign_id', p.campaign_id);
  const tierNameById = Object.fromEntries((tiers || []).map(t => [t.id, t.name]));
  const prefixByBlock = Object.fromEntries((blocks || []).map(b => [b.id, b.number_prefix || '']));
  const tickets = rows.map(t => ({
    ticket_number: t.ticket_number, tier_id: t.tier_id, tier_name: tierNameById[t.tier_id],
    display_number: `${prefixByBlock[t.block_id] || ''}${t.ticket_number}`,
  }));
  const base = { ok: true, replayed: true, payment_id: p.id, amount: Number(p.amount), method: p.method, tickets };
  if (p.method !== 'link') return base;
  const contact = parseContact(p.contact_value);
  return { ...base, pay_url: p.link_url, contact_value: contact.value, contact_kind: contact.kind };
}

// ---------- Public buyer-direct purchase (no session, no seller) ----------
// Everything below is deliberately narrow: reachable only for a campaign that is active and
// not binned, only against its DIGITAL blocks (a physical ticket needs an in-person handover
// that doesn't exist in this flow), and always Pay by Link — there's no seller here to vouch
// for cash. Unlike the seller-attended recordSale above, a buyer here MAY pick a specific
// "lucky number" (see docs/scope-v1.0.md §13) — that restriction was about sellers, not
// online tickets as such.
const MAX_PUBLIC_PURCHASE_QTY = 50; // a sane per-transaction cap, not a business rule — guards
                                     // against a single automated request grabbing a whole series (raised from 20 on 2026-11-16 at the
                                     // parish's request: the per-address ceiling on unpaid tickets, PUBLIC_MAX_HELD_PER_IP, is what really bounds a flood)

// What a buyer sees before paying: campaign name/details, church name/address, tiers, and
// which online block(s) exist (with their range, so a lucky-number field can say what's valid).
async function publicCampaignInfo({ campaign_id, preview }) {
  // This is the first thing every visitor waits for, so the three lookups run side by side (the
  // church details ride along with the campaign row) — one round trip to the database, not five.
  // It lists series and prices, not which numbers are free, so it has no need for the stale-hold sweep.
  const [{ data: campaign }, { data: tiers }, { data: blocks }, placesLeft, queued, { data: drawPage }] = await Promise.all([
    supabase.from('campaigns').select('id, name, tagline, details_text, org_id, age_restricted, default_ticket_qty, waiting_list, retention_days, active, binned, is_draft, opens_on, closes_on, draw_locked_at, organizations(name, address, thank_you_text, contact_email, privacy_url, lottery_reg_number, lottery_authority)').eq('id', campaign_id).eq('binned', false).eq('public_page_enabled', true).maybeSingle(),
    supabase.from('tiers').select('id, name, price').eq('campaign_id', campaign_id).order('sort_order'),
    supabase.from('ticket_blocks').select('id, label, number_prefix, range_start, range_end').eq('campaign_id', campaign_id).eq('type', 'digital'),
    onlinePlacesLeft(campaign_id), waitingCount(campaign_id),
    supabase.from('raffle_draws').select('published').eq('campaign_id', campaign_id).maybeSingle(),
  ]);
  if (!campaign) throw httpError(404, 'This campaign is not available for purchase right now.');
  // A draft or switched-off campaign shows nothing to the public. A private preview link lets an Admin see it
  // exactly as the public will (but see "preview" below: it can never buy). A campaign that simply hasn't
  // opened yet, or has closed, still shows its name with a plain message instead of an error.
  const isPreview = validPreviewToken(preview, campaign.id);
  const state = campaignOpenState(campaign);
  if (!isPreview && (state === 'draft' || state === 'inactive' || state === 'unavailable')) throw httpError(404, 'This campaign is not available for purchase right now.');
  if (!blocks || !blocks.length) throw httpError(400, 'This campaign has no online tickets available.');
  const org = campaign.organizations;
  return {
    campaign: { id: campaign.id, name: campaign.name, tagline: campaign.tagline || '', details_text: campaign.details_text, age_restricted: campaign.age_restricted !== false, default_qty: campaign.default_ticket_qty || 0, retention_days: campaign.retention_days || RETENTION_MAX_DAYS },
    org: { name: org ? org.name : '', address: org ? org.address : '', thank_you: org ? org.thank_you_text : null, contact_email: org ? org.contact_email : null, privacy_url: org ? org.privacy_url : null,
      // Only a raffle (a lottery) carries the council registration.
      lottery: org && campaign.age_restricted !== false && org.lottery_reg_number ? { number: org.lottery_reg_number, authority: org.lottery_authority || null } : null },
    state: isPreview ? 'open' : state,   // a preview always shows the buying page, whatever the dates
    opens_on: campaign.opens_on, closes_on: campaign.closes_on,
    preview: isPreview,
    // Fully booked, and whether the waiting list is what the buyer should see instead of the buying page.
    sold_out: placesLeft === 0,
    waiting_list: !!campaign.waiting_list,
    queue_open: !!campaign.waiting_list && (placesLeft === 0 || queued > 0),
    tiers, blocks,
    // A raffle whose draw page is switched on: the buying page links to it (check a ticket number, see the winners).
    draw: drawPage && drawPage.published ? { path: `/draw.html?c=${campaign.id}` } : null,
  };
}

// Live "is this lucky number free" check for the public page — online tickets only.
async function publicCheckTicket({ campaign_id, ticket_number, preview }) {
  await openPublicCampaign(campaign_id, preview);
  const { data } = await supabase.from('tickets').select('status, ticket_blocks!inner(type)')
    .eq('campaign_id', campaign_id).eq('ticket_number', ticket_number).eq('ticket_blocks.type', 'digital').maybeSingle();
  if (!data) throw httpError(404, `Ticket ${ticket_number} doesn't exist in this campaign`);
  if (data.status !== 'unsold') throw httpError(409, `Ticket ${ticket_number} is already ${data.status}`);
  return { ok: true };
}

// The same check for several numbers in one request (the buy page's basket, max 20 — the
// per-purchase cap). Online tickets only. One result per number, in the order asked.
async function publicCheckTickets({ campaign_id, ticket_numbers, preview }) {
  await openPublicCampaign(campaign_id, preview);
  if (!Array.isArray(ticket_numbers) || !ticket_numbers.length) throw httpError(400, 'No ticket numbers to check');
  if (ticket_numbers.length > MAX_PUBLIC_PURCHASE_QTY) throw httpError(400, `Check at most ${MAX_PUBLIC_PURCHASE_QTY} numbers at a time`);
  const nums = ticket_numbers.map(Number);
  if (nums.some(n => !Number.isInteger(n))) throw httpError(400, 'Ticket numbers must be whole numbers');
  const { data: rows } = await supabase.from('tickets').select('ticket_number, status, ticket_blocks!inner(type)')
    .eq('campaign_id', campaign_id).eq('ticket_blocks.type', 'digital').in('ticket_number', nums);
  const statusByNum = Object.fromEntries((rows || []).map(r => [r.ticket_number, r.status]));
  return {
    results: nums.map(n => {
      if (!(n in statusByNum)) return { ticket_number: n, ok: false, error: `Ticket ${n} doesn't exist in this campaign` };
      if (statusByNum[n] !== 'unsold') return { ticket_number: n, ok: false, error: `Ticket ${n} is already taken` };
      return { ticket_number: n, ok: true };
    }),
  };
}

// The "shuffle" button: up to `count` random online numbers that are still free, skipping any
// the buyer already holds in their basket. These are suggestions only — nothing is reserved
// until they pay, and the purchase itself re-checks every number atomically.
async function publicRandomNumbers({ campaign_id, block_id, count, exclude, preview }) {
  await Promise.all([
    openPublicCampaign(campaign_id, preview),
    sweepIfDue().catch(() => { /* housekeeping only */ }),
  ]);
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PUBLIC_PURCHASE_QTY) throw httpError(400, `Ask for between 1 and ${MAX_PUBLIC_PURCHASE_QTY} numbers`);
  const skip = (Array.isArray(exclude) ? exclude : []).map(Number).filter(Number.isInteger).slice(0, 100);
  const { data, error } = await supabase.rpc('random_unsold_numbers', { p_campaign_id: campaign_id, p_block_id: block_id || null, p_count: n, p_exclude: skip });
  if (error) throw httpError(500, 'Could not pick numbers right now — please try again.');
  return { numbers: (data || []).map(Number) };
}

// Stops one visitor from tying up a whole series with unpaid purchases (each holds its numbers
// until the 30-minute payment link lapses). The ceilings are set so that a whole congregation
// sharing the church wifi is fine; they only bite on a flood.
const PUBLIC_MAX_HELD_PER_IP = 200, PUBLIC_MAX_PURCHASES_PER_IP_HOUR = 60, PUBLIC_MAX_OPEN_PER_CONTACT = 5;
async function enforcePublicPurchaseLimits(contactValue, qty) {
  if (clientIp) {
    const { data: open } = await supabase.from('payments').select('id').eq('client_ip', clientIp).eq('status', 'pending').is('seller_id', null);
    const ids = (open || []).map(p => p.id);
    if (ids.length) {
      const { count } = await supabase.from('tickets').select('id', { count: 'exact', head: true }).in('payment_id', ids);
      if ((count || 0) + qty > PUBLIC_MAX_HELD_PER_IP) {
        throw httpError(429, 'You already have several unpaid payments open. Please complete them, or wait for them to expire (30 minutes), before starting another.');
      }
    }
    if ((await rateHit(`pub:buy:${clientIp}`, 3600)) > PUBLIC_MAX_PURCHASES_PER_IP_HOUR) {
      throw httpError(429, 'Too many purchases from your connection just now — please wait a while and try again.');
    }
  }
  if (!contactValue) return;   // a donation can be given without any contact details: only the connection limits apply
  const { count: openForContact } = await supabase.from('payments').select('id', { count: 'exact', head: true }).eq('contact_value', contactValue).eq('status', 'pending').is('seller_id', null);
  if ((openForContact || 0) >= PUBLIC_MAX_OPEN_PER_CONTACT) {
    throw httpError(429, 'This mobile number or email already has several unpaid payments open — please complete them, or wait for them to expire (30 minutes).');
  }
}

// The purchase itself. block_id picks which online pool for "any available"; ticket_numbers
// is a buyer's own lucky-number pick — exactly one of the two, same contract as recordSale.
async function publicPurchase({ campaign_id, block_id, tier_counts, ticket_numbers, buyer_name, contact_value, client_ref }) {
  client_ref = cleanClientRef(client_ref);
  if (client_ref) {
    const replay = await replaySale(client_ref, null);
    if (replay) return replay;
  }
  const { data: campaign } = await supabase.from('campaigns').select('*').eq('id', campaign_id).eq('active', true).eq('binned', false).eq('public_page_enabled', true).maybeSingle();
  if (!campaign) throw httpError(404, 'This campaign is not available for purchase right now.');
  const openState = campaignOpenState(campaign);
  if (openState !== 'open') throw httpError(400, notOpenMessage(campaign, openState));
  // While anyone is on the waiting list the places are held for them: nobody jumps the queue.
  if (campaign.waiting_list && (await waitingCount(campaign.id)) > 0) throw httpError(409, 'All places are taken at the moment — please join the waiting list.');
  const { data: tiers } = await supabase.from('tiers').select('*').eq('campaign_id', campaign_id);
  const { data: onlineBlocks } = await supabase.from('ticket_blocks').select('*').eq('campaign_id', campaign_id).eq('type', 'digital');
  if (!onlineBlocks || !onlineBlocks.length) throw httpError(400, 'This campaign has no online tickets available.');

  const counts = tiers.map(t => ({ tier: t, count: Number((tier_counts || {})[t.id]) || 0 }));
  const totalCount = counts.reduce((s, c) => s + c.count, 0);
  if (totalCount <= 0) throw httpError(400, 'Choose at least one ticket.');
  if (totalCount > MAX_PUBLIC_PURCHASE_QTY) throw httpError(400, `You can buy at most ${MAX_PUBLIC_PURCHASE_QTY} tickets in one purchase — please make a separate purchase for more.`);
  if (!Number.isInteger(totalCount) || counts.some(c => !Number.isInteger(c.count) || c.count < 0)) {
    throw httpError(400, 'Ticket counts must be whole numbers, zero or more.');
  }
  const buyerName = cleanName(buyer_name, 'Your name');
  if (!buyerName) throw httpError(400, 'Please enter your name.');
  const contact = parseContact(contact_value, "Please enter your mobile number or email — that's where your ticket is sent.");
  await sweepIfDue();
  await enforcePublicPurchaseLimits(contact.value, totalCount);

  const tierIdSequence = [];
  counts.forEach(c => { for (let i = 0; i < c.count; i++) tierIdSequence.push(c.tier.id); });
  const amount = counts.reduce((s, c) => s + c.count * Number(c.tier.price), 0);

  const usingLuckyNumbers = !!(ticket_numbers && ticket_numbers.length);
  let targetBlock = null;
  if (!usingLuckyNumbers) {
    targetBlock = block_id ? onlineBlocks.find(b => b.id === block_id) : (onlineBlocks.length === 1 ? onlineBlocks[0] : null);
    if (!targetBlock) throw httpError(400, onlineBlocks.length > 1 ? 'Choose which ticket pool to buy from.' : 'That ticket pool is not available for this campaign.');
  } else if (ticket_numbers.length !== totalCount) {
    throw httpError(400, `Entered ${ticket_numbers.length} ticket number(s) but ${totalCount} were specified — these must match.`);
  }

  const { data: payment, error: payErr } = await supabase.from('payments')
    .insert({ campaign_id, method: 'link', amount, status: 'pending', seller_id: null, payer_name: buyerName, contact_value: contact.value, client_ref: client_ref || null, client_ip: clientIp || null })
    .select().single();
  if (payErr) {
    if (payErr.code === '23505' && client_ref) {
      const replay = await replaySale(client_ref, null);
      if (replay) return replay;
    }
    throw httpError(500, payErr.message);
  }

  if (usingLuckyNumbers) {
    const nums = ticket_numbers.map(Number);
    const onlineBlockIds = new Set(onlineBlocks.map(b => b.id));
    const { data: existingRows } = await supabase.from('tickets').select('ticket_number, block_id').eq('campaign_id', campaign_id).in('ticket_number', nums);
    const allOnline = existingRows.length === nums.length && existingRows.every(r => onlineBlockIds.has(r.block_id));
    if (!allOnline) {
      await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'requested number not a valid online ticket' }).eq('id', payment.id);
      throw httpError(400, 'One or more of those numbers are not valid online tickets for this campaign — please recheck.');
    }
    const items = ticket_numbers.map((num, i) => ({ ticket_number: Number(num), tier_id: tierIdSequence[i] }));
    const { error: claimErr } = await supabase.rpc('claim_specific_tickets', {
      p_campaign_id: campaign_id, p_items: items, p_status: 'held', p_payment_id: payment.id, p_sold_by: null,
    });
    if (claimErr) {
      const attemptSnapshot = items.map(it => {
        const blk = onlineBlocks.find(b => it.ticket_number >= b.range_start && it.ticket_number <= b.range_end);
        return { ticket_number: it.ticket_number, tier_id: it.tier_id, block_id: blk ? blk.id : null };
      });
      await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'ticket unavailable at claim time', ticket_snapshot: attemptSnapshot }).eq('id', payment.id);
      for (const num of nums) {
        const { data: existing } = await supabase.from('tickets').select('status').eq('campaign_id', campaign_id).eq('ticket_number', num).maybeSingle();
        if (!existing) throw httpError(404, `Ticket ${num} doesn't exist in this campaign.`);
        if (existing.status !== 'unsold') throw httpError(409, `Ticket ${num} is already ${existing.status} — please choose another.`);
      }
      throw httpError(409, 'One or more of those numbers became unavailable — please recheck.');
    }
  } else {
    const { error: claimErr } = await supabase.rpc('claim_lowest_available_tickets', {
      p_block_id: targetBlock.id, p_tier_ids: tierIdSequence, p_status: 'held', p_payment_id: payment.id, p_sold_by: null,
    });
    if (claimErr) {
      await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'not enough tickets available' }).eq('id', payment.id);
      throw httpError(409, `Not enough tickets are available right now — try a smaller quantity.`);
    }
  }

  const { data: soldTicketRows } = await supabase.from('tickets').select('ticket_number, tier_id, block_id').eq('payment_id', payment.id).order('ticket_number');
  const tierNameById = Object.fromEntries(tiers.map(t => [t.id, t.name]));
  const blockById = Object.fromEntries(onlineBlocks.map(b => [b.id, b]));
  const soldTickets = soldTicketRows.map(t => ({
    ticket_number: t.ticket_number, tier_name: tierNameById[t.tier_id],
    display_number: `${(blockById[t.block_id] || {}).number_prefix || ''}${t.ticket_number}`,
  }));
  const ticketSnapshot = soldTicketRows.map(t => ({ ticket_number: t.ticket_number, tier_id: t.tier_id, block_id: t.block_id }));

  // What this sale is for is written down BEFORE the SumUp link exists, so money can never arrive for a sale we cannot identify.
  const { error: snapErr } = await supabase.from('payments').update({ ticket_snapshot: ticketSnapshot }).eq('id', payment.id);
  if (snapErr) { await abortSale(payment.id, 'could not record the sale'); throw httpError(500, SALE_NOT_SAVED); }
  const created = await createSumupCheckout({ payment_id: payment.id, refSuffix: '', amount, campaignName: campaign.name, ticketNumbers: soldTickets.map(t => t.display_number) });
  if (!created.ok) {
    await releaseSaleTickets(payment.id);
    await supabase.from('payments').update({ status: 'void', voided: true, void_reason: 'could not create SumUp payment link' }).eq('id', payment.id);
    throw httpError(502, created.message);
  }
  const { error: linkErr } = await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url, ticket_snapshot: ticketSnapshot }).eq('id', payment.id);
  if (linkErr) { await abortSale(payment.id, 'could not save the payment link', created.checkout_id); throw httpError(500, SALE_NOT_SAVED); }   // the link is closed, so nobody can pay for a sale we have no record of
  return { ok: true, payment_id: payment.id, pay_url: created.pay_url, amount, tickets: soldTickets };
}

// Creates the SumUp hosted checkout for one sale. checkout_reference = this sale's id (plus a
// resend suffix), and return_url is where SumUp notifies us when the status changes.
//
// The reference is cosmetic, not load-bearing: reconciliation matches on SumUp's own
// checkout id (sumup_checkout_id), never on this string. So it's built purely to be
// readable on SumUp's own side — CAMPAIGN-SHORTID — so scanning the SumUp dashboard or
// export shows at a glance which campaign a payment belongs to, e.g. "RAFFLE2026-A1B2C3D4".
function campaignSlug(name) {
  return (name || 'CAMPAIGN').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20) || 'CAMPAIGN';
}
// The church's name, so SumUp's payment page (and the receipt) says who is being paid.
async function orgNameForPayment(payment_id) {
  const { data: p } = await supabase.from('payments').select('campaign_id').eq('id', payment_id).maybeSingle();
  if (!p) return '';
  const { data: c } = await supabase.from('campaigns').select('org_id').eq('id', p.campaign_id).maybeSingle();
  if (!c) return '';
  const { data: o } = await supabase.from('organizations').select('name').eq('id', c.org_id).maybeSingle();
  return o ? o.name : '';
}
// Ticket numbers as they appear on SumUp's transaction list: a run of three or more in a row is a range (O10001 - O10010), not every number
// separated by commas. Others stay as they are (O10001, O10002, O10007). A very long list is cut short with the count.
function ticketRangeText(numbers) {
  const items = (numbers || []).map(String).map(s => { const m = /^(.*?)(\d+)$/.exec(s); return m ? { s, prefix: m[1], n: Number(m[2]) } : { s, prefix: null, n: 0 }; });
  items.sort((a, b) => (a.prefix === null) - (b.prefix === null) || (a.prefix || '').localeCompare(b.prefix || '') || a.n - b.n);
  const out = [];
  for (let i = 0; i < items.length;) {
    let j = i;
    if (items[i].prefix !== null) while (j + 1 < items.length && items[j + 1].prefix === items[i].prefix && items[j + 1].n === items[j].n + 1) j++;
    if (j - i >= 2) { out.push(`${items[i].s} - ${items[j].s}`); i = j + 1; } else { out.push(items[i].s); i++; }
  }
  return out.length > 6 ? `${out.slice(0, 6).join(', ')} … (${items.length} tickets)` : out.join(', ');
}
async function createSumupCheckout({ payment_id, refSuffix, amount, campaignName, ticketNumbers, description, redirectUrl }) {
  const ref = `${campaignSlug(campaignName)}-${payment_id.slice(0, 8).toUpperCase()}${refSuffix}`;
  const orgName = await orgNameForPayment(payment_id);
  const resp = await fetch('https://api.sumup.com/v0.1/checkouts', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${SUMUP_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      checkout_reference: ref, amount: Number(amount), currency: 'GBP', merchant_code: SUMUP_MERCHANT_CODE,
      description: description ? `${description}${orgName ? ` · ${orgName}` : ''}` : `${campaignName} — ticket${ticketNumbers.length > 1 ? 's' : ''} ${ticketRangeText(ticketNumbers)}${orgName ? ` · ${orgName}` : ''}`,
      // SumUp has TWO different addresses and they must not be mixed up:
      //  - redirect_url: where the BUYER'S BROWSER is sent back to (SumUp's success page shows a
      //    button to it). Our ticket page — carries this sale's own unguessable id, and the page
      //    discloses nothing sensitive.
      //  - return_url: a BACKEND callback; SumUp POSTs here when the payment's status changes.
      // (Both were once wrongly the ticket page, so buyers ended on SumUp's page with no way back
      // and SumUp's notifications went to a page that cannot receive them.)
      redirect_url: redirectUrl || `${baseUrl}/ticket.html?payment_id=${payment_id}`,
      return_url: `${baseUrl}/api/sumup_webhook`,
      hosted_checkout: { enabled: true },
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    return { ok: false, message: `SumUp checkout creation failed (HTTP ${resp.status}): ${data.message || data.error_message || data.error || JSON.stringify(data) || resp.statusText}` };
  }
  if (!data.hosted_checkout_url) return { ok: false, message: 'SumUp created the checkout but returned no payment link — check the SumUp account has hosted checkout enabled.' };
  return { ok: true, checkout_id: data.id, ref, pay_url: data.hosted_checkout_url };
}

// Public — deliberately no session required. This is what ticket.html calls after a buyer
// pays a link, to show them their own confirmation. Safe to expose without login because:
// (a) it's addressed only by the payment's own id, a random UUID that isn't guessable or
// enumerable; (b) it discloses nothing sensitive — no seller identity, no other buyers, no
// internal ids; (c) the paid/unpaid status always comes fresh from syncCheckout (SumUp
// itself), never from anything the caller claims.
async function publicPaymentStatus({ payment_id }) {
  if (!payment_id) throw httpError(400, 'payment_id is required');
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(name, details_text, org_id, age_restricted)').eq('id', payment_id).maybeSingle();
  if (!payment) throw httpError(404, 'Sale not found');

  // Fetched BEFORE syncCheckout deliberately: an expired/failed ONLINE sale gets its ticket
  // rows released (cleared) by syncCheckout, so reading them first captures what the buyer
  // was actually assigned — needed both to know physical-vs-online, and to still show them
  // which number they had even if it's since been let go.
  const { data: ticketRows } = await supabase.from('tickets').select('ticket_number, tier_id, block_id').eq('payment_id', payment_id);
  const { data: tiers } = await supabase.from('tiers').select('id, name').eq('campaign_id', payment.campaign_id);
  const { data: blocks } = await supabase.from('ticket_blocks').select('id, type, number_prefix').eq('campaign_id', payment.campaign_id);
  const blockById = Object.fromEntries((blocks || []).map(b => [b.id, b]));
  const tierNameById = Object.fromEntries((tiers || []).map(t => [t.id, t.name]));
  const tickets = (ticketRows || []).map(t => ({
    display_number: `${(blockById[t.block_id] || {}).number_prefix || ''}${t.ticket_number}`,
    tier_name: tierNameById[t.tier_id] || 'Ticket',
  }));
  const isPhysical = ticketRows && ticketRows.length ? blockById[ticketRows[0].block_id].type === 'physical' : true;

  // A link sale is only paid once SumUp says so. A seller-attended sale (cash / machine) has no
  // link to check: the seller took the money in person, so its ticket page shows as issued
  // unless the sale was voided — this is what lets an online ticket bought in person be kept too.
  let status;
  if (payment.method === 'link') status = payment.status === 'paid' ? 'paid' : await syncCheckout(payment);
  else status = payment.status === 'void' ? 'void' : 'paid';
  const { data: org } = await supabase.from('organizations').select('name, address, thank_you_text, contact_email, privacy_url, lottery_reg_number, lottery_authority').eq('id', payment.campaigns.org_id).single();

  return {
    status, // 'paid' | 'pending' | 'failed' | 'void'
    is_physical: isPhysical,
    amount: Number(payment.amount),
    buyer_name: payment.payer_name,
    campaign_name: payment.campaigns.name,
    campaign_details: payment.campaigns.details_text,
    org_name: org ? org.name : '',
    org_address: org ? org.address : '',
    org_contact_email: org ? org.contact_email : null,
    org_privacy_url: org ? org.privacy_url : null,
    org_lottery: org && payment.campaigns.age_restricted !== false && org.lottery_reg_number ? { number: org.lottery_reg_number, authority: org.lottery_authority || null } : null,
    thank_you: org ? org.thank_you_text : null,
    tickets,
    sold_at: payment.created_at,
  };
}

// "Find my ticket": a buyer can look their ticket up again from the mobile/email they bought with —
// exactly as it was entered, nothing else needed. It covers online purchases (e.g. they closed
// SumUp's page before coming back) and online tickets a seller sold them for cash or on the card
// machine, which exist only on the buyer's phone. A printed ticket sold in person is not listed: the
// buyer is holding it. It is limited to the one campaign whose page they are on and rate-limited per
// visitor and per contact — so it can't be used to browse other people's tickets. Every purchase
// under that contact is returned (not just one name), since a shared phone or email can cover more
// than one purchase — each result shows whose it was.
const FIND_MAX_PER_HOUR = 10;
const FIND_MAX_RESULTS = 10;
async function publicFindTickets({ campaign_id, contact_value }) {
  if (clientIp && (await rateHit(`find:${clientIp}`, 3600)) > FIND_MAX_PER_HOUR) {
    throw httpError(429, 'Too many searches from your connection — please wait a while and try again.');
  }
  const contact = parseContact(contact_value, 'Please enter the mobile number or email you bought with.');
  if ((await rateHit(`find:c:${contact.value}`, 3600)) > FIND_MAX_PER_HOUR) {
    throw httpError(429, 'Too many searches for that contact — please wait a while and try again.');
  }
  const { data: campaign } = await supabase.from('campaigns').select('id').eq('id', campaign_id).eq('binned', false).maybeSingle();
  if (!campaign) throw httpError(404, 'This campaign is not available.');

  const { data: rows } = await supabase.from('payments').select('id, amount, created_at, payer_name, status, method, sumup_checkout_id, campaign_id')
    .eq('campaign_id', campaign_id).in('method', ['link', 'cash', 'machine']).eq('contact_value', contact.value).in('status', ['paid', 'pending'])
    .order('created_at', { ascending: false }).limit(50);
  const { data: blocks } = await supabase.from('ticket_blocks').select('id, type, number_prefix').eq('campaign_id', campaign_id);
  const blockById = Object.fromEntries((blocks || []).map(b => [b.id, b]));
  const purchases = [];
  let checked = 0;
  for (const p of rows || []) {
    if (purchases.length >= FIND_MAX_RESULTS) break;
    const inPerson = p.method !== 'link';
    let status = p.status;
    // Paid online a moment ago and our records haven't caught up yet? Ask SumUp (a few at most).
    if (!inPerson && status === 'pending' && checked < 3) { checked++; try { status = await syncCheckout(p); } catch { /* leave it out this time */ } }
    // Cash is "pending" until the treasurer counts it in, but the buyer has already paid the seller.
    if (status !== 'paid' && !(p.method === 'cash' && status === 'pending')) continue;
    const { data: tix } = await supabase.from('tickets').select('ticket_number, block_id').eq('payment_id', p.id).order('ticket_number');
    const found = (tix || []).filter(t => !inPerson || (blockById[t.block_id] || {}).type === 'digital');
    if (inPerson && !found.length) continue;
    purchases.push({ payment_id: p.id, amount: Number(p.amount), sold_at: p.created_at, payer_name: p.payer_name, tickets: found.map(t => `${(blockById[t.block_id] || {}).number_prefix || ''}${t.ticket_number}`) });
  }
  return { purchases };
}

// Puts a sale's tickets back to unsold — physical and online alike, both are real
// pre-populated rows now, so releasing one is always a reset, never a delete.
const SALE_NOT_SAVED = 'Something went wrong saving this sale. Nothing has been charged — please try again.';
// Undoes a sale that could not be saved completely: closes any SumUp link made for it, frees its tickets, and voids it.
async function abortSale(payment_id, reason, checkoutId) {
  if (checkoutId) await cancelSumupCheckout(checkoutId);
  await releaseSaleTickets(payment_id);
  await supabase.from('payments').update({ status: 'void', voided: true, void_reason: reason }).eq('id', payment_id);
}
async function releaseSaleTickets(payment_id) {
  await supabase.from('tickets').update({ status: 'unsold', tier_id: null, payment_id: null, sold_by: null, sold_at: null, attendee_name: null }).eq('payment_id', payment_id);
}

// A Pay-by-Link sale must record where the link went, so a physical ticket handed to someone
// can be tied to their mobile/email and its paid status pinpointed.
function parseContact(raw, emptyMessage) {
  const v = String(raw || '').trim();
  if (v.length > MAX_CONTACT_LENGTH) throw httpError(400, 'That mobile number or email is too long.');
  if (!v) throw httpError(400, emptyMessage || "Enter the buyer's mobile number or email — that's how we know who the payment link was sent to.");
  if (v.includes('@')) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw httpError(400, "That email address doesn't look right.");
    return { value: v.toLowerCase(), kind: 'email' };
  }
  const digits = v.replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 10) throw httpError(400, "That mobile number looks too short.");
  return { value: digits, kind: 'phone' };
}

// Self-service, no-reason-needed correction for a mis-tapped payment method (Cash vs Card) —
// distinct from voidSale below, which is the admin-only, reason-required audit-trail path for
// anything after this short window closes or once cash has been reconciled. Enforced
// server-side (not just a client-side timer) so the window can't be bypassed: only the
// selling seller, only within UNDO_WINDOW_SECONDS, only before reconciliation touches it.
const UNDO_WINDOW_SECONDS = 15; // a little more than the 8s countdown the UI shows, for network latency
const DRAW_LOCKED_NO_CANCEL = 'The list for the prize draw is locked, so this sale cannot be cancelled.';
async function undoSale(session, { payment_id }) {
  requireRole(session, ['seller', 'admin', 'superadmin']);
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(draw_locked_at)').eq('id', payment_id).single();
  if (!payment) throw httpError(404, 'Payment not found');
  if (payment.seller_id !== session.uid) throw httpError(403, 'You can only undo a sale you made yourself');
  if (payment.campaigns && payment.campaigns.draw_locked_at) throw httpError(400, DRAW_LOCKED_NO_CANCEL);
  if (payment.method === 'link') throw httpError(400, "A pay-by-link sale can't be undone — the link has already been created. Ask an Admin to Void it.");
  if (payment.status === 'void') throw httpError(400, 'Already voided');
  if (payment.cash_recon_batch_id) throw httpError(400, 'This sale has already been reconciled — ask an Admin to Void it instead.');
  const ageSeconds = (Date.now() - new Date(payment.created_at).getTime()) / 1000;
  if (ageSeconds > UNDO_WINDOW_SECONDS) throw httpError(400, 'The Undo window has passed — ask an Admin to Void it instead.');

  // Every block now pre-populates real rows, physical or online, so undoing a sale is always
  // just releasing those rows back to unsold — same numbers, ready to reclaim on resubmission.
  // (In practice this only ever runs for Cash/Machine: online tickets are link-only, and a
  // link sale can't reach here at all — see the check above.)
  await releaseSaleTickets(payment_id);
  await supabase.from('payments').delete().eq('id', payment_id);
  return { ok: true };
}

// Status of a Pay-by-Link sale. The SumUp notification normally updates it first; this asks
// SumUp directly as a fallback, so the seller's screen is right even if a notification is late.
async function checkoutStatus(session, { payment_id }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin', 'finance']);
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(org_id)').eq('id', payment_id).single();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  if (payment.status === 'paid' || payment.status === 'failed' || payment.status === 'void') return { status: payment.status };
  return { status: await syncCheckout(payment) };
}

// SumUp calls this when a checkout's status changes. It is deliberately open (SumUp has no
// session), so it trusts nothing in the request: it only reads WHICH checkout changed, then
// re-fetches that checkout from SumUp with our own key and updates our records from that.
async function sumupWebhook(body) {
  // SumUp's notification shapes differ between products; the checkout id may sit under any of
  // these. Try each against OUR records — an id that isn't one of our checkouts simply matches
  // nothing, so a wrong guess is harmless.
  const candidates = [body.checkout_id, body.payload && body.payload.checkout_id, body.id, body.payload && body.payload.id]
    .filter(v => typeof v === 'string' && v.length > 0 && v.length < 100);
  if (!candidates.length) return { ok: true, ignored: 'no checkout id' };
  const { data: payment } = await supabase.from('payments').select('*').in('sumup_checkout_id', candidates).limit(1).maybeSingle();
  if (!payment) return { ok: true, ignored: 'unknown checkout' };
  const status = await syncCheckout(payment);
  return { ok: true, status };
}

// Diagnostic for SuperAdmins: proves the SumUp key can actually create payment links, so a
// permissions problem shows up here, on purpose, rather than in the middle of a real sale.
// Creates a £0.01 test checkout and immediately cancels it — no money moves.
async function sumupCheck(session) {
  requireOrgRole(session, ['superadmin']);
  const steps = [];
  if (!SUMUP_API_KEY) return { ok: false, steps: [{ step: 'API key', ok: false, detail: 'SUMUP_API_KEY is not set on the site.' }] };
  if (!SUMUP_MERCHANT_CODE) return { ok: false, steps: [{ step: 'Merchant code', ok: false, detail: 'SUMUP_MERCHANT_CODE is not set on the site.' }] };

  const me = await fetch('https://api.sumup.com/v0.1/me', { headers: { Authorization: `Bearer ${SUMUP_API_KEY}` } });
  const meData = await me.json().catch(() => ({}));
  steps.push({ step: 'API key accepted by SumUp', ok: me.ok, detail: me.ok ? `Account: ${(meData.merchant_profile && meData.merchant_profile.merchant_code) || 'ok'}` : `HTTP ${me.status} — ${meData.message || meData.error_message || 'rejected'}` });
  if (!me.ok) return { ok: false, steps };

  const ref = `PC-TEST-${Date.now()}`;
  const co = await fetch('https://api.sumup.com/v0.1/checkouts', {
    method: 'POST',
    headers: { Authorization: `Bearer ${SUMUP_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkout_reference: ref, amount: 0.01, currency: 'GBP', merchant_code: SUMUP_MERCHANT_CODE, description: 'Connection test', redirect_url: `${baseUrl}/ticket.html`, return_url: `${baseUrl}/api/sumup_webhook`, hosted_checkout: { enabled: true } }),
  });
  const coData = await co.json().catch(() => ({}));
  steps.push({ step: 'Can create a payment link', ok: co.ok, detail: co.ok ? 'Yes' : `HTTP ${co.status} — ${coData.message || coData.error_message || JSON.stringify(coData)}` });
  steps.push({ step: 'Link is a shareable payment page', ok: !!coData.hosted_checkout_url, detail: coData.hosted_checkout_url ? 'Yes' : 'No hosted link returned — hosted checkout may not be enabled on the account.' });
  if (co.ok && coData.id) {
    // Buyers only get back to our ticket page if SumUp holds our redirect address. Read the
    // checkout back to see whether it does (SumUp may not repeat it, in which case only a real
    // payment can prove it — say so rather than claim a certainty we don't have).
    const back = await fetch(`https://api.sumup.com/v0.1/checkouts/${coData.id}`, { headers: { Authorization: `Bearer ${SUMUP_API_KEY}` } });
    const backData = await back.json().catch(() => ({}));
    const echoed = coData.redirect_url || backData.redirect_url;
    steps.push({ step: 'Buyers are sent back to our ticket page after paying', ok: !echoed || String(echoed).includes('/ticket.html'), detail: echoed ? `Yes — SumUp holds ${echoed}` : 'Sent to SumUp (it does not repeat this back, so a real payment is the only proof)' });
    const del = await fetch(`https://api.sumup.com/v0.1/checkouts/${coData.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${SUMUP_API_KEY}` } });
    steps.push({ step: 'Test checkout cancelled', ok: del.ok, detail: del.ok ? 'Yes — nothing left behind' : `HTTP ${del.status} (harmless — it will simply expire)` });
  }
  return { ok: steps.every(s => s.ok || s.step === 'Test checkout cancelled'), steps };
}

// Records HOW the payment link was sent (SMS / WhatsApp / Email) and when, alongside the
// contact it was addressed to, so a handed-over ticket can be pinned to a person and channel.
async function logLinkShared(session, { payment_id, channel }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin']);
  if (!['sms', 'whatsapp', 'email'].includes(channel)) throw httpError(400, 'channel must be sms, whatsapp or email');
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(org_id)').eq('id', payment_id).single();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  if (payment.method !== 'link') throw httpError(400, 'Only pay-by-link sales have a link to share');
  if (sellsTickets(session) && payment.seller_id !== session.uid) throw httpError(403, 'Not your sale');
  const isEmail = (payment.contact_value || '').includes('@');
  if (channel === 'email' && !isEmail) throw httpError(400, 'That contact is a mobile number, not an email.');
  if (channel !== 'email' && isEmail) throw httpError(400, 'That contact is an email, not a mobile number.');
  await supabase.from('payments').update({ contact_channel: channel, link_shared_at: new Date().toISOString() }).eq('id', payment_id);
  return { ok: true };
}

// Void is for correcting a sale where no money has actually moved yet: a mistaken Cash or
// Pay at Machine log (nothing electronic to unwind — any real refund happens by hand), or a
// Pay by Link sale that hasn't been paid. Once SumUp confirms a link was PAID, the buyer's
// money has genuinely moved, and voiding would silently return the ticket to the pool while
// they'd already paid for it — that must never be allowed from here; a real refund happens
// in SumUp directly. Re-checks with SumUp rather than trusting a possibly-stale DB status,
// in case a notification was delayed.
async function voidSale(session, { payment_id, reason }) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  if (!reason || !reason.trim()) throw httpError(400, 'A void reason is required');
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(org_id, draw_locked_at)').eq('id', payment_id).single();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  if (payment.status === 'void') throw httpError(400, 'Already voided');
  if (payment.campaigns.draw_locked_at) throw httpError(400, DRAW_LOCKED_NO_CANCEL);
  if (payment.method === 'link') {
    const status = await syncCheckout(payment);
    const paidMsg = "This has been paid via SumUp — a paid Pay by Link sale can't be voided here. Refund it directly in SumUp if needed.";
    if (status === 'paid') throw httpError(400, paidMsg);
    if (status === 'pending' && payment.sumup_checkout_id) {
      // Still-open link: close it so the buyer can't pay for a sale that's being voided. If
      // SumUp refuses because it was paid a moment ago, the re-check catches that; any other
      // failure doesn't block the void (a late payment is flagged loudly by syncCheckout).
      const cancelled = await cancelSumupCheckout(payment.sumup_checkout_id);
      if (!cancelled.ok && (await syncCheckout(payment)) === 'paid') throw httpError(400, paidMsg);
    }
  }
  await supabase.from('tickets').update({ status: 'unsold', tier_id: null, payment_id: null, sold_by: null, sold_at: null, attendee_name: null }).eq('payment_id', payment_id);
  await supabase.from('payments').update({ status: 'void', voided: true, voided_by: session.uid, voided_at: new Date().toISOString(), void_reason: reason }).eq('id', payment_id);
  await supabase.from('registrations').update({ status: 'cancelled', decision_note: 'Payment voided' }).eq('payment_id', payment_id).in('status', ['awaiting_payment', 'submitted']);
  return { ok: true };
}

// A refund is made BY HAND (in SumUp, or in cash). This only records that it happened, so the books and the
// buyer's record agree: how much, and a note (e.g. "Refunded in SumUp, application not accepted"). It does not
// move money and does not release the tickets. Recording it again replaces the earlier note.
async function recordRefund(session, { payment_id, amount, note }) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const text = String(note == null ? '' : note).trim();
  if (!text) throw httpError(400, 'Add a short note saying why and how it was refunded.');
  if (text.length > 500) throw httpError(400, 'Keep the refund note under 500 characters.');
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(org_id)').eq('id', payment_id).maybeSingle();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  if (payment.status === 'void' || payment.status === 'failed') throw httpError(400, "This sale was voided or never paid, so there's nothing to refund.");
  // Only money actually received can be refunded: a link not yet paid, or cash not yet handed over (pending), has received £0.
  if (payment.status !== 'paid') throw httpError(400, payment.method === 'link' ? "This payment link hasn't been paid, so there's nothing to refund." : "This payment hasn't been received yet (cash still to reconcile), so there's nothing to refund. Void the sale instead if it was cancelled.");
  const total = Number(payment.amount);
  const value = amount === undefined || amount === null || amount === '' ? total : Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(value) || value <= 0 || value > total) throw httpError(400, `The refund must be more than £0 and no more than £${total.toFixed(2)}.`);
  const { error } = await supabase.from('payments').update({ refund_amount: value, refund_note: text, refunded_at: new Date().toISOString(), refunded_by: session.uid }).eq('id', payment_id);
  if (error) throw httpError(500, error.message);
  return { ok: true, refund_amount: value };
}

// Lump-sum cash reconciliation: oldest-first greedy match against a seller's pending cash payments
async function cashRecon(session, { seller_id, campaign_id, amount_received, expected_pending }) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  if (!campaign_id) throw httpError(400, 'A campaign must be selected — cash is reconciled per campaign, not lumped together');
  await requireCampaignsInOwnOrg(session, [campaign_id]);
  const handed = Math.round(Number(amount_received) * 100) / 100;
  if (amount_received === '' || amount_received === null || amount_received === undefined || !Number.isFinite(handed) || handed <= 0) throw httpError(400, 'Enter the amount of cash handed over (more than £0).');
  const { data: pending } = await supabase.from('payments')
    .select('*').eq('seller_id', seller_id).eq('campaign_id', campaign_id).eq('method', 'cash').eq('status', 'pending')
    .order('created_at', { ascending: true });
  // The screen showed what this seller was holding when it was opened. If that has moved (more sales, a void) the amount being counted is checked against the wrong figure, so stop and say so.
  if (expected_pending !== undefined && expected_pending !== null) {
    const nowTotal = Math.round((pending || []).reduce((t, p) => t + Math.round(Number(p.amount) * 100), 0)) / 100;
    if (Math.abs(nowTotal - Number(expected_pending)) > 0.004) throw httpError(409, `The cash this seller is holding has changed since you opened this screen (it is now £${nowTotal.toFixed(2)}). Please look at the new amount and try again.`);
  }

  let remaining = handed;
  const matched = [];
  for (const p of pending || []) {
    if (remaining + 1e-9 >= Number(p.amount)) {
      matched.push(p);
      remaining = Math.round((remaining - Number(p.amount)) * 100) / 100;
    } else break;
  }

  const stillPendingRows = (pending || []).slice(matched.length);
  // A leftover amount only means genuine surplus if there's nothing left to apply it to.
  // If sales are still pending, that leftover is a partial/insufficient payment toward the
  // *next* one, not "extra money" — mislabeling this as surplus was actively misleading.
  const isSurplus = remaining > 0 && stillPendingRows.length === 0;
  const isShortfall = remaining > 0 && stillPendingRows.length > 0;

  const { data: reconRow, error } = await supabase.from('cash_recon').insert({
    seller_id, campaign_id, amount_received: handed, confirmed_by: session.uid,
    fully_matched: remaining === 0,
    surplus_amount: isSurplus ? remaining : 0,
    shortfall_amount: isShortfall ? remaining : 0,
  }).select().single();
  if (error) throw httpError(500, error.message);

  for (const p of matched) {
    await supabase.from('payments').update({ status: 'paid', cash_confirmed_by: session.uid, cash_confirmed_at: new Date().toISOString(), cash_recon_batch_id: reconRow.id }).eq('id', p.id);
    await supabase.from('tickets').update({ status: 'paid' }).eq('payment_id', p.id);
  }

  return {
    ok: true,
    matched_count: matched.length,
    matched_amount: matched.reduce((s, p) => s + Number(p.amount), 0),
    surplus: isSurplus ? remaining : 0,
    shortfall: isShortfall ? remaining : 0,
    still_pending: stillPendingRows.map(p => ({ id: p.id, amount: p.amount, created_at: p.created_at })),
  };
}

// Any Pay-by-Link payment still marked pending is asked about at SumUp before a list or total is
// built, so money that has actually arrived never keeps showing as "Pending" (SumUp's notification
// can be late, or missed). Bounded — newest 15, and paid/failed ones are never re-asked — so
// opening a screen can't fan out into a flood of SumUp calls.
async function syncOpenLinkPayments(campaignIds) {
  if (!campaignIds || !campaignIds.length) return;
  const { data: open } = await supabase.from('payments').select('*').in('campaign_id', campaignIds)
    .eq('method', 'link').eq('status', 'pending').not('sumup_checkout_id', 'is', null)
    .order('created_at', { ascending: false }).limit(15);
  await Promise.all((open || []).map(p => syncCheckout(p).catch(() => { /* leave it pending; the next look will try again */ })));
}

async function dashboardState(session, { campaign_id } = {}) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  await releaseStalePendingLinkPayments();

  const { data: orgCampaigns } = await supabase.from('campaigns').select('id').eq('org_id', session.org_id).eq('binned', false);
  const orgCampaignIds = orgCampaigns.map(c => c.id);
  await syncOpenLinkPayments(campaign_id ? [campaign_id].filter(id => orgCampaignIds.includes(id)) : orgCampaignIds);
  const scopedIds = campaign_id ? [campaign_id] : orgCampaignIds;
  if (campaign_id && !orgCampaignIds.includes(campaign_id)) throw httpError(404, 'Campaign not found');

  // Ticket totals are counted by the database (grouped by status and tier) — a campaign has far more
  // than the 1,000 rows one request can return.
  const [{ data: rollup, error: rollupError }, payments, { data: users }, { data: tiers }] = await Promise.all([
    supabase.rpc('ticket_rollup', { p_campaign_ids: scopedIds }),
    fetchAll(() => supabase.from('payments').select('*').in('campaign_id', scopedIds).neq('status', 'void').order('id')),
    supabase.from('users').select('id,name,role').eq('org_id', session.org_id),
    supabase.from('tiers').select('id, name, price, campaign_id').in('campaign_id', scopedIds),
  ]);
  if (rollupError) throw httpError(500, rollupError.message);
  const countWhere = (pred) => (rollup || []).filter(pred).reduce((s, r) => s + Number(r.n), 0);

  const soldStatuses = ['paid', 'cash_pending', 'held'];
  const sold = countWhere(r => soldStatuses.includes(r.status));
  const unsold = countWhere(r => r.status === 'unsold');

  // Roll up by tier NAME (not id) so "All Campaigns" sensibly combines e.g. every
  // campaign's own "Adult" tier into one line, even though each has a distinct tier row.
  const tierById = {};
  for (const t of tiers) tierById[t.id] = t;
  const tierBreakdown = {};
  for (const r of (rollup || []).filter(r => soldStatuses.includes(r.status))) {
    const tier = tierById[r.tier_id];
    const name = tier ? tier.name : 'Unknown';
    tierBreakdown[name] = tierBreakdown[name] || { name, soldCount: 0, amount: 0 };
    tierBreakdown[name].soldCount += Number(r.n);
    tierBreakdown[name].amount += (tier ? Number(tier.price) : 0) * Number(r.n);
  }

  const cardTotal = payments.filter(p => (p.method === 'link' && p.status === 'paid') || p.method === 'machine').reduce((s, p) => s + Number(p.amount), 0);
  const cashConfirmed = payments.filter(p => p.method === 'cash' && p.status === 'paid').reduce((s, p) => s + Number(p.amount), 0);
  const cashPending = payments.filter(p => p.method === 'cash' && p.status === 'pending').reduce((s, p) => s + Number(p.amount), 0);
  const cashTotal = cashConfirmed + cashPending;
  const totalCollected = cardTotal + cashTotal;

  const sellerMap = {};
  for (const p of payments) {
    if (p.status === 'failed' || p.status === 'void') continue;
    const key = sellerLabel(p.seller_id, users);
    sellerMap[key] = sellerMap[key] || { card: 0, cash_confirmed: 0, cash_pending: 0 };
    if ((p.method === 'link' && p.status === 'paid') || p.method === 'machine') sellerMap[key].card += Number(p.amount);
    if (p.method === 'cash' && p.status === 'paid') sellerMap[key].cash_confirmed += Number(p.amount);
    if (p.method === 'cash' && p.status === 'pending') sellerMap[key].cash_pending += Number(p.amount);
  }

  // integrity check
  const total = countWhere(() => true);
  const paidCount = countWhere(r => r.status === 'paid');
  const cashPendingCount = countWhere(r => r.status === 'cash_pending');
  const heldCount = countWhere(r => r.status === 'held');
  const integrityOk = (unsold + paidCount + cashPendingCount + heldCount) === total;

  return {
    sold, unsold, total, heldCount,
    tierBreakdown: Object.values(tierBreakdown),
    totalCollected, cardTotal, cashTotal, cashConfirmed, cashPending,
    linkPending: payments.filter(p => p.method === 'link' && p.status === 'pending').reduce((s, p) => s + Number(p.amount), 0),
    sellerBreakdown: sellerMap,
    integrityOk,
  };
}

// Shows tickets grouped by tier ("Adult: 1, 2 · Child: 3, 4") rather than concatenating a
// letter onto each number by default — the number shown is exactly the block's own display
// number (raw for physical, prefixed for an online series, e.g. "O15221"), never invented.
function groupTicketsForDisplay(payment, allTickets, tiers, blocks) {
  // The snapshot taken at sale time is the source of truth once it exists — it's the only thing that
  // still says what this sale was for after a void or an expiry unlinks the live ticket rows. Older
  // payments made before this existed fall back to the live join (accurate for as long as the link holds).
  const snapshot = Array.isArray(payment.ticket_snapshot) ? payment.ticket_snapshot : null;
  const mine = (snapshot && snapshot.length) ? snapshot : allTickets.filter(t => t.payment_id === payment.id);
  const byTier = {};
  for (const t of mine) {
    const tier = tiers.find(x => x.id === t.tier_id);
    const block = blocks.find(x => x.id === t.block_id);
    const name = tier ? tier.name : 'Unknown';
    const num = `${(block && block.number_prefix) || ''}${t.ticket_number}`;
    (byTier[name] = byTier[name] || []).push(num);
  }
  return Object.entries(byTier).map(([name, nums]) => `${name}: ${nums.join(', ')}`);
}

async function listRecentPayments(session, { campaign_id } = {}) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const { data: orgCampaigns } = await supabase.from('campaigns').select('id').eq('org_id', session.org_id).eq('binned', false);
  const orgCampaignIds = orgCampaigns.map(c => c.id);
  // A campaign id is in every public link, so it is never proof that it is ours: only this organisation's own campaigns may be asked for.
  if (campaign_id && !orgCampaignIds.includes(campaign_id)) throw httpError(404, 'Campaign not found');
  await syncOpenLinkPayments(campaign_id ? [campaign_id] : orgCampaignIds);
  let q = supabase.from('payments').select('*').order('created_at', { ascending: false }).limit(75);
  q = campaign_id ? q.eq('campaign_id', campaign_id) : q.in('campaign_id', orgCampaignIds);
  const { data: payments } = await q;
  const { data: users } = await supabase.from('users').select('id,name').eq('org_id', session.org_id);
  const tickets = await ticketsForPayments(payments.map(p => p.id), 'payment_id, ticket_number, tier_id, block_id, attendee_name');
  const { data: tiers } = await supabase.from('tiers').select('id, name').in('campaign_id', orgCampaignIds);
  const { data: blocks } = await supabase.from('ticket_blocks').select('id, number_prefix').in('campaign_id', orgCampaignIds);
  const out = payments.map(p => ({
    id: p.id,
    seller: sellerLabel(p.seller_id, users),
    method: p.method, amount: p.amount, status: p.status,
    payer_name: p.payer_name, contact_value: p.contact_value, contact_channel: p.contact_channel,
    refund_amount: p.refund_amount, refund_note: p.refund_note, refunded_at: p.refunded_at,
    created_at: p.created_at,
    tickets: groupTicketsForDisplay(p, tickets, tiers, blocks),
  }));
  await attachRegistrationNumbers(out);
  return { payments: out };
}
async function attachRegistrationNumbers(list) {
  const ids = list.map(p => p.id);
  if (!ids.length) return;
  const { data: regs } = await supabase.from('registrations').select('payment_id, reg_number').in('payment_id', ids);
  const by = Object.fromEntries((regs || []).map(r => [r.payment_id, displayRegNumber(r.reg_number)]));
  for (const p of list) if (by[p.id] && !(p.tickets && p.tickets.length)) p.tickets = [`Registration ${by[p.id]}`];
}

async function listIncompletePayments(session, { campaign_id } = {}) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  await releaseStalePendingLinkPayments();
  const { data: orgCampaigns } = await supabase.from('campaigns').select('id').eq('org_id', session.org_id).eq('binned', false);
  const orgCampaignIds = orgCampaigns.map(c => c.id);
  if (campaign_id && !orgCampaignIds.includes(campaign_id)) throw httpError(404, 'Campaign not found');   // see listRecentPayments
  await syncOpenLinkPayments(campaign_id ? [campaign_id] : orgCampaignIds);
  let q = supabase.from('payments').select('*').eq('method', 'link').in('status', ['pending', 'failed']).order('created_at', { ascending: false });
  q = campaign_id ? q.eq('campaign_id', campaign_id) : q.in('campaign_id', orgCampaignIds);
  const { data: payments } = await q;
  const { data: users } = await supabase.from('users').select('id,name').eq('org_id', session.org_id);
  const tickets = await ticketsForPayments((payments || []).map(p => p.id), 'payment_id, ticket_number, tier_id, block_id');
  const { data: tiers } = await supabase.from('tiers').select('id, name').in('campaign_id', orgCampaignIds);
  const { data: blocks } = await supabase.from('ticket_blocks').select('id, number_prefix').in('campaign_id', orgCampaignIds);
  const out = (payments || []).map(p => ({
    id: p.id,
    seller: sellerLabel(p.seller_id, users),
    payer_name: p.payer_name,
    contact_value: p.contact_value, contact_channel: p.contact_channel, link_url: p.link_url, link_shared_at: p.link_shared_at,
    amount: p.amount,
    status: p.status, // 'pending' = link issued, not yet paid. 'failed' = expired/declined, needs resend.
    created_at: p.created_at,
    resend_count: p.resend_count,
    tickets: groupTicketsForDisplay(p, tickets, tiers, blocks),
  }));
  await attachRegistrationNumbers(out);
  // Paid, but the tickets were given to somebody else while the link looked dead: money received, nothing to show for it.
  let fq = supabase.from('payments').select('*').in('status', ['paid', 'void']).not('attention_note', 'is', null).is('attention_done_at', null).order('created_at', { ascending: false });
  fq = campaign_id ? fq.eq('campaign_id', campaign_id) : fq.in('campaign_id', orgCampaignIds);
  const { data: flagged } = await fq;
  const paid_without_tickets = (flagged || []).map(p => ({
    id: p.id, status: p.status, payer_name: p.payer_name, contact_value: p.contact_value, amount: p.amount, created_at: p.created_at, note: p.attention_note,
    sumup_transaction_code: p.sumup_transaction_code, tickets: groupTicketsForDisplay(p, [], tiers, blocks),
  }));
  return { payments: out, paid_without_tickets };
}
// An Admin has refunded the payment or given the buyer new numbers: take it off Needs Attention.
async function paymentAttentionDone(session, { payment_id }) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const { data: payment } = await supabase.from('payments').select('id, campaigns!inner(org_id)').eq('id', payment_id).maybeSingle();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  const { error } = await supabase.from('payments').update({ attention_done_at: new Date().toISOString(), attention_done_by: session.uid }).eq('id', payment_id);   // the note stays, as the record of what happened
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// A wrong mobile/email typed at the sale: fix it (the link itself is unchanged and, if still live,
// can simply be sent again to the right person). A seller can only touch their own sale; nothing
// that is already paid or voided.
async function updateLinkContact(session, { payment_id, contact_value }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin', 'finance']);
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(org_id)').eq('id', payment_id).single();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  if (sellsTickets(session) && payment.seller_id !== session.uid) throw httpError(403, 'You can only change the details on your own sale.');
  if (payment.method !== 'link') throw httpError(400, 'Only pay-by-link sales have a contact to change');
  if (payment.status === 'paid' || payment.status === 'void') throw httpError(400, `This payment is already ${payment.status} — there is nothing left to send.`);
  const contact = parseContact(contact_value);
  await supabase.from('payments').update({ contact_value: contact.value, contact_channel: null, link_shared_at: null }).eq('id', payment_id);
  return { ok: true, contact_value: contact.value, contact_kind: contact.kind, pay_url: payment.link_url, status: payment.status };
}

// The signed-in person's OWN pay-by-link sales that are still unpaid, however long ago — so a buyer
// who comes back a week later ("here's my ticket, I still need to pay") can be given a fresh link.
// A physical ticket stays held for its buyer, so an expired link only needs a fresh one; an online
// ticket whose link expired has been released and is not listed.
async function myOpenLinks(session) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin']);
  const { data: orgCampaigns } = await supabase.from('campaigns').select('id, name').eq('org_id', session.org_id).eq('binned', false);
  const campaignName = Object.fromEntries((orgCampaigns || []).map(c => [c.id, c.name]));
  await syncOpenLinkPayments(Object.keys(campaignName));
  const { data: payments } = await supabase.from('payments').select('*').eq('seller_id', session.uid).eq('method', 'link')
    .in('status', ['pending', 'failed']).in('campaign_id', Object.keys(campaignName)).order('created_at', { ascending: false }).limit(60);
  const list = payments || [];
  const [tickets, { data: blocks }] = await Promise.all([
    ticketsForPayments(list.map(p => p.id), 'payment_id, ticket_number, block_id'),
    supabase.from('ticket_blocks').select('id, number_prefix, type').in('campaign_id', Object.keys(campaignName)),
  ]);
  const typeByBlock = Object.fromEntries((blocks || []).map(b => [b.id, b.type]));
  const out = list.map(p => {
    const mine = tickets.filter(t => t.payment_id === p.id);
    return {
      id: p.id, campaign_id: p.campaign_id, campaign_name: campaignName[p.campaign_id],
      payer_name: p.payer_name, contact_value: p.contact_value, link_url: p.link_url,
      amount: p.amount, status: p.status, created_at: p.created_at,
      link_shared_at: p.link_shared_at, contact_channel: p.contact_channel, resend_count: p.resend_count,
      is_online: mine.some(t => typeByBlock[t.block_id] === 'digital'),
      numbers: mine.sort((a, b) => a.ticket_number - b.ticket_number).map(t => {
        const b = (blocks || []).find(x => x.id === t.block_id); return `${(b && b.number_prefix) || ''}${t.ticket_number}`;
      }),
      tickets_held: mine.length,
    };
  }).filter(p => p.tickets_held > 0);   // an expired online sale (tickets already released) has nothing left to pay for
  return { links: out };
}

// Cancels a still-open SumUp checkout so its link can no longer be paid. SumUp refuses (non-2xx)
// if the checkout has already been paid, which is exactly the signal callers need.
async function cancelSumupCheckout(checkoutId) {
  try {
    const r = await fetch(`https://api.sumup.com/v0.1/checkouts/${checkoutId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${SUMUP_API_KEY}` } });
    return { ok: r.ok, status: r.status };
  } catch { return { ok: false, status: 0 }; }
}

// Who may resend: an Admin/SuperAdmin any link sale in their church; a Seller only their OWN
// sale of PHYSICAL tickets whose link is dead (expired/failed). Either way a new link is only
// ever issued when the old one can no longer be paid — never two live links for one sale.
async function resendPayment(session, { payment_id }) {
  requireOrgRole(session, ['seller', 'admin', 'superadmin', 'finance']);
  const isSeller = sellsTickets(session);
  const { data: payment } = await supabase.from('payments').select('*, campaigns!inner(org_id, name, draw_locked_at)').eq('id', payment_id).single();
  if (!payment || payment.campaigns.org_id !== session.org_id) throw httpError(404, 'Payment not found');
  if (isSeller && payment.seller_id !== session.uid) throw httpError(403, 'You can only resend a link for your own sale.');
  if (payment.campaigns.draw_locked_at) throw httpError(400, 'Ticket sales have closed for the prize draw.');
  if (payment.method !== 'link') throw httpError(400, 'Only pay-by-link sales can have their link resent');
  if (payment.status === 'paid' || payment.status === 'void') throw httpError(400, `Cannot resend — this payment is already ${payment.status}`);
  const { data: regOnPayment } = await supabase.from('registrations').select('id').eq('payment_id', payment.id).maybeSingle();
  if (regOnPayment) throw httpError(400, "This payment is for a registration. If it didn't go through, ask them to fill in the form again.");

  // If the old checkout was actually paid (e.g. the notification was late), don't issue a
  // second link. Note: this may also release online tickets back to unsold right here if
  // SumUp now reports them failed/expired (see syncCheckout) — checked next.
  const current = await syncCheckout(payment);
  if (current === 'paid') throw httpError(400, 'That payment has just come through — no need to resend.');

  // A physical ticket stays 'held' on failure/expiry (still tied to this payment, ready to
  // reclaim for a fresh link). An online ticket is released immediately instead — nobody's
  // physically holding it — so by the time an Admin resends, those numbers may already be
  // gone to someone else. Detect that rather than silently reissuing numbers that moved on.
  const { data: currentTickets } = await supabase.from('tickets').select('*').eq('payment_id', payment.id);
  if (!currentTickets || !currentTickets.length) {
    throw httpError(400, "These tickets have already been released back to the series (an unpaid online ticket frees up once its link expires) — start a new sale for this buyer instead.");
  }

  if (isSeller) {
    const { data: blocksForType } = await supabase.from('ticket_blocks').select('id, type').eq('campaign_id', payment.campaign_id);
    const typeById = Object.fromEntries((blocksForType || []).map(b => [b.id, b.type]));
    if (currentTickets.some(t => typeById[t.block_id] === 'digital')) throw httpError(400, 'An online ticket can’t be resent — start a new sale for this buyer instead.');
  }

  // The old link is still open (unpaid, not yet expired). Issuing a second link now would leave
  // two payable links for one sale. A seller just re-shares the existing link; an Admin
  // deliberately replacing it has the old one cancelled first (SumUp refuses if it was just paid).
  if (current === 'pending') {
    if (isSeller) throw httpError(400, 'That link is still live — just send the same link again. A fresh one can be made once it expires.');
    const cancelled = await cancelSumupCheckout(payment.sumup_checkout_id);
    if (!cancelled.ok) {
      const again = await syncCheckout(payment);
      if (again === 'paid') throw httpError(400, 'That payment has just come through — no need to resend.');
      throw httpError(502, `Couldn't cancel the old link at SumUp (HTTP ${cancelled.status}), so no new link was issued — try again in a moment.`);
    }
  } else if (payment.sumup_checkout_id) {
    // The old link was written off here, but an older payment may never have had it cancelled at SumUp. Close it for certain
    // before a second one exists, so the buyer can never be charged twice. (SumUp refusing may only mean it is already closed.)
    const cancelled = await cancelSumupCheckout(payment.sumup_checkout_id);
    if (!cancelled.ok && (await syncCheckout(payment)) === 'paid') throw httpError(400, 'That payment has just come through — no need to resend.');
  }

  for (const t of currentTickets) {
    await supabase.from('tickets').update({ status: 'held', payment_id: payment.id, sold_by: session.uid, sold_at: new Date().toISOString() }).eq('id', t.id);
  }

  const { data: blocks } = await supabase.from('ticket_blocks').select('id, number_prefix').eq('campaign_id', payment.campaign_id);
  const prefixByBlock = Object.fromEntries((blocks || []).map(b => [b.id, b.number_prefix || '']));
  const created = await createSumupCheckout({
    payment_id: payment.id, refSuffix: `-R${payment.resend_count + 1}`, amount: payment.amount,
    campaignName: payment.campaigns.name,
    ticketNumbers: currentTickets.sort((a, b) => a.ticket_number - b.ticket_number).map(t => `${prefixByBlock[t.block_id] || ''}${t.ticket_number}`),
  });
  if (!created.ok) throw httpError(502, created.message);

  await supabase.from('payments').update({
    status: 'pending', sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url,
    resend_count: payment.resend_count + 1, link_shared_at: null, contact_channel: null,
  }).eq('id', payment.id);

  return { ok: true, pay_url: created.pay_url, amount: payment.amount };
}

// How many days after "keep the details until" the names and contact details are removed. Chosen per campaign, between 30 and 90 days;
// 30 is suggested for a new campaign (long enough to reconcile the accounts). Campaigns that existed before it was a choice stay on 90.
const RETENTION_DEFAULT_DAYS = 30, RETENTION_MIN_DAYS = 30, RETENTION_MAX_DAYS = 90;
function cleanRetentionDays(v, fallback = RETENTION_DEFAULT_DAYS) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < RETENTION_MIN_DAYS || n > RETENTION_MAX_DAYS) throw httpError(400, `Names and contact details can be kept for between ${RETENTION_MIN_DAYS} and ${RETENTION_MAX_DAYS} days after the "keep until" date. Enter a whole number in that range.`);
  return n;
}

// Personal details are removed that campaign's own retention_days (30 to 90) after its "keep the details until" date — not
// after the day of purchase, so a raffle's winner can still be reached after the draw. A database job does it
// every night (retention_run); the Admin banner shows what is waiting and can run it now. Campaigns that
// predate the date (keep_until empty) are never touched automatically; the banner asks for a date instead.
async function retentionFlags(session) {
  requireOrgRole(session, ['superadmin']);
  const [{ data: pending, error }, { data: undated }] = await Promise.all([
    supabase.rpc('retention_pending', { p_org: session.org_id }),   // each campaign's own number of days is used inside the database
    supabase.from('campaigns').select('id, name').eq('org_id', session.org_id).eq('binned', false).is('keep_until', null).order('created_at'),
  ]);
  if (error) throw httpError(500, error.message);
  const p = pending || { payments: 0, tickets: 0, registrations: 0 };
  return { count: p.payments + p.tickets + (p.registrations || 0), payments: p.payments, tickets: p.tickets, registrations: p.registrations || 0, undated: undated || [] };
}

// Clears personal identifiers only (name, contact, IP address, ticket-holder name). Amounts, ticket numbers,
// dates and totals are deliberately kept — churches typically need financial records
// retained for several years for accounting/Charity Commission purposes, even though
// GDPR says the personal data attached to them shouldn't linger past its purpose.
async function anonymizeOldData(session) {
  requireOrgRole(session, ['superadmin']);
  const { data, error } = await supabase.rpc('retention_run', { p_org: session.org_id });
  if (error) throw httpError(500, error.message);
  return { ok: true, payments_cleared: data.payments, tickets_cleared: data.tickets, registrations_cleared: data.registrations || 0 };
}

async function sellerState(session, { campaign_id } = {}) {
  requireRole(session, ['seller', 'admin', 'superadmin']);
  const payQ = () => { let q = supabase.from('payments').select('*').eq('seller_id', session.uid).neq('status', 'void').neq('status', 'failed').order('id'); if (campaign_id) q = q.eq('campaign_id', campaign_id); return q; };
  // The ticket total is a COUNT (the database only returns 1,000 rows at a time, so counting rows
  // would under-report a seller who has sold more than that). Both queries run side by side.
  let tixQ = supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('sold_by', session.uid).neq('status', 'unsold');
  if (campaign_id) tixQ = tixQ.eq('campaign_id', campaign_id);
  const [payments, { count: ticketCount }] = await Promise.all([fetchAll(payQ), tixQ]);

  const ticketsSoldCount = ticketCount || 0;
  const cashConfirmed = payments.filter(p => p.method === 'cash' && p.status === 'paid').reduce((s, p) => s + Number(p.amount), 0);
  const cashPending = payments.filter(p => p.method === 'cash' && p.status === 'pending').reduce((s, p) => s + Number(p.amount), 0);
  const cashCollected = cashConfirmed + cashPending; // all cash sold, reconciled or not
  const cardTotal = payments.filter(p => (p.method === 'link' && p.status === 'paid') || p.method === 'machine').reduce((s, p) => s + Number(p.amount), 0);

  const linkPending = payments.filter(p => p.method === 'link' && p.status === 'pending').reduce((s, p) => s + Number(p.amount), 0);

  return { ticketsSoldCount, cashCollected, cashReconciled: cashConfirmed, cardTotal, linkPending };
}

// Everything the Sell screen needs in ONE round trip (it used to be three in a row), which
// matters on a weak signal. campaign_id is the seller's last-used campaign; if it's no longer
// available the first one is used, and the chosen id is returned so the phone stays in step.
async function sellScreen(session, { campaign_id } = {}) {
  // Campaigns, church details and this seller's stats don't depend on each other, so they load
  // side by side. The stats are fetched for the campaign the phone asked for; only if that
  // campaign is no longer available (so a different one is chosen) do they need fetching again.
  const [{ campaigns }, { organization }, guessedStats] = await Promise.all([
    listCampaigns(session),
    getOrgSettings(session),
    campaign_id ? sellerState(session, { campaign_id }) : Promise.resolve(null),
  ]);
  const chosen = campaigns.find(c => c.id === campaign_id) || campaigns[0] || null;
  let stats = null;
  if (chosen) stats = (chosen.id === campaign_id && guessedStats) ? guessedStats : await sellerState(session, { campaign_id: chosen.id });
  return { campaigns, organization, campaign_id: chosen ? chosen.id : null, stats };
}

// ---------- router ----------
// ---------- Waiting list (ticket events, never raffles) ----------
// A campaign with a waiting list says "fully booked — join the list" once every online place is taken. From then on the
// public page stays closed to new bookings for as long as anyone is on the list (nobody jumps the queue): the organiser
// emails everyone once from Settings, then clears the list, and the places open to everyone, first come first served.
// Only an email address is kept, and only until the list is cleared (or the campaign's retention date).
const MAX_WAITING_LIST = 1000;
async function onlinePlacesLeft(campaign_id) {
  const { count } = await supabase.from('tickets').select('id, ticket_blocks!inner(type)', { count: 'exact', head: true })
    .eq('campaign_id', campaign_id).eq('status', 'unsold').eq('ticket_blocks.type', 'digital');
  return count || 0;
}
async function waitingCount(campaign_id) {
  const { count } = await supabase.from('waiting_list').select('id', { count: 'exact', head: true }).eq('campaign_id', campaign_id);
  return count || 0;
}
async function publicJoinWaitingList({ campaign_id, email }) {
  if (clientIp && (await rateHit(`wl:${clientIp}`, 3600)) > 10) throw httpError(429, 'Too many attempts from your connection — please try again later.');
  const { data: c } = await supabase.from('campaigns').select('id, kind, places, active, binned, is_draft, opens_on, closes_on, draw_locked_at, waiting_list').eq('id', campaign_id).eq('binned', false).eq('public_page_enabled', true).maybeSingle();
  if (!c || !c.waiting_list || campaignOpenState(c) !== 'open') throw httpError(404, 'There is no waiting list for this campaign.');
  const v = String(email == null ? '' : email).trim().toLowerCase();
  if (!v || v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw httpError(400, 'Please enter your email address.');
  const [left, queue] = await Promise.all([c.kind === 'registration' ? registrationPlacesLeft(c) : onlinePlacesLeft(c.id), waitingCount(c.id)]);
  if ((left === null || left > 0) && queue === 0) return { available: true };   // places are open after all: they can simply book
  if (queue >= MAX_WAITING_LIST) throw httpError(409, 'The waiting list is full.');
  const { error } = await supabase.from('waiting_list').insert({ campaign_id: c.id, email: v });
  if (error && error.code !== '23505') throw httpError(500, 'Could not add you to the waiting list — please try again.');
  return { ok: true, already: !!error };   // adding the same address twice is harmless
}
// SuperAdmin: who is waiting (the addresses are only handed to the browser to build one email), and how many places are free.
async function waitingListGet(session, { campaign_id }) {
  await requireCampaignManager(session, campaign_id);
  const { data: c } = await supabase.from('campaigns').select('name, waiting_list, kind, places, id').eq('id', campaign_id).single();
  const { data: rows } = await supabase.from('waiting_list').select('email').eq('campaign_id', campaign_id).order('created_at');
  return { enabled: !!c.waiting_list, name: c.name, count: (rows || []).length, emails: (rows || []).map(r => r.email), places_left: c.kind === 'registration' ? (await registrationPlacesLeft(c)) : await onlinePlacesLeft(campaign_id) };
}
async function setWaitingList(session, { campaign_id, enabled }) {
  await requireCampaignManager(session, campaign_id);
  const { data: c } = await supabase.from('campaigns').select('kind, places, public_page_enabled, waiting_list').eq('id', campaign_id).single();
  if (!enabled) {
    if (c.waiting_list && (await waitingCount(campaign_id)) > 0) throw httpError(409, 'Email everyone on the list and clear it first — turning it off would leave their addresses behind.');
  } else {
    if (c.kind === 'raffle') throw httpError(400, "A raffle can't have a waiting list.");
    if (c.kind === 'registration') {
      if (c.places == null) throw httpError(400, 'A waiting list needs a limit on places.');
    } else {
      const { count } = await supabase.from('ticket_blocks').select('id', { count: 'exact', head: true }).eq('campaign_id', campaign_id).eq('type', 'digital');
      if (!c.public_page_enabled || !count) throw httpError(400, 'A waiting list needs a public buy page with online tickets.');
    }
  }
  const { error } = await supabase.from('campaigns').update({ waiting_list: !!enabled }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true, enabled: !!enabled };
}
// "I've sent the email": the list is emptied (the addresses are deleted) and the places open to everyone.
async function waitingListClear(session, { campaign_id, confirm }) {
  await requireCampaignManager(session, campaign_id);
  if (confirm !== true) throw httpError(400, 'Confirm that you have emailed everyone and want to clear the list.');
  const { data } = await supabase.from('waiting_list').delete().eq('campaign_id', campaign_id).select('id');
  return { ok: true, cleared: (data || []).length };
}

// ---------- Registrations: a form people fill in (details first), with optional payment, approval and uploads ----------
// The form is defined on the campaign (form_def). A person's submission is a row in `registrations`; one registration
// is one place; the number they keep is "R" + its number. Everything personal lives in that row (and its files) so
// it can be exported, erased, and removed by the nightly retention job.
const REG_PREFIX = 'R';
const REG_FIELD_TYPES = ['text', 'longtext', 'number', 'date', 'dropdown', 'multichoice', 'yesno', 'phone', 'email', 'address', 'file', 'note', 'heading'];
const REG_CHOICE_TYPES = ['dropdown', 'multichoice', 'yesno'];   // the kinds of question another question can depend on
const isRegQuestion = (f) => f.type !== 'note' && f.type !== 'heading';   // a note or a heading is only something to read: it has no answer
const REG_OTHER = 'Other';   // the choice that lets a person type their own answer
const MAX_REG_PARTY = 10;    // most places one registration may take
const MAX_REG_FIELDS = 40, MAX_REG_PLACES = 2000, MAX_UPLOAD_BYTES = 3 * 1024 * 1024, MAX_UPLOAD_TOTAL = 3.5 * 1024 * 1024;
const UPLOAD_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

function cleanText(v, max, what) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (s.length > max) throw httpError(400, `${what} is too long (${max} characters at most).`);
  return s;
}
// Validates and tidies a form definition coming from the browser. Nothing here is trusted: ids, types and
// lengths are all re-checked, so a hand-made request can't smuggle odd content into a public page.
function cleanFormDef(def) {
  const d = def && typeof def === 'object' ? def : {};
  const rawFields = Array.isArray(d.fields) ? d.fields : [];
  if (rawFields.length > MAX_REG_FIELDS) throw httpError(400, `A form can have at most ${MAX_REG_FIELDS} questions.`);
  const seen = new Set();
  const fields = rawFields.map((f, i) => {
    if (!f || typeof f !== 'object') throw httpError(400, 'A question is not valid.');
    if (!REG_FIELD_TYPES.includes(f.type)) throw httpError(400, `Question ${i + 1}: choose what kind of answer it takes.`);
    const isNote = f.type === 'note', isHeading = f.type === 'heading';
    const label = cleanText(f.label, isNote ? 1200 : isHeading ? 120 : 200, isNote ? `Note ${i + 1}` : isHeading ? `Heading ${i + 1}` : `Question ${i + 1}`);
    if (!label) throw httpError(400, isNote ? `Note ${i + 1} needs its text.` : isHeading ? `Heading ${i + 1} needs its text.` : `Question ${i + 1} needs its wording.`);
    let id = /^[a-z][a-z0-9_]{0,23}$/.test(String(f.id || '')) ? String(f.id) : `q${i + 1}`;
    while (seen.has(id)) id += 'x';
    seen.add(id);
    let options = [], allow_other = false, max_choices = null;
    if (f.type === 'dropdown' || f.type === 'multichoice') {
      options = (Array.isArray(f.options) ? f.options : []).map(o => cleanText(o, 100, 'An option')).filter(Boolean);
      if (options.length < 2) throw httpError(400, `Question ${i + 1} (${label}): ${f.type === 'dropdown' ? 'a dropdown' : 'a tick-box question'} needs at least two options.`);
      if (options.length > 40) throw httpError(400, `Question ${i + 1}: too many options (40 at most).`);
      if (new Set(options.map(o => o.toLowerCase())).size !== options.length) throw httpError(400, `Question ${i + 1} (${label}): two of the options are the same.`);
      allow_other = !!f.allow_other;
      if (allow_other && options.some(o => o.toLowerCase() === REG_OTHER.toLowerCase())) throw httpError(400, `Question ${i + 1} (${label}): "Other" is added for you, so take it out of the options.`);
      if (f.type === 'multichoice' && f.max_choices !== undefined && f.max_choices !== null && f.max_choices !== '') {
        const m = Number(f.max_choices);
        if (!Number.isInteger(m) || m < 1 || m > options.length + (allow_other ? 1 : 0)) throw httpError(400, `Question ${i + 1} (${label}): "choose up to" must be a whole number from 1 to ${options.length + (allow_other ? 1 : 0)}.`);
        max_choices = m;
      }
    }
    const out = { id, type: f.type, label, help: isNote || isHeading ? '' : cleanText(f.help, 300, 'The hint'), required: isNote || isHeading ? false : !!f.required, sensitive: isNote || isHeading ? false : !!f.sensitive, options };
    if (allow_other) out.allow_other = true;
    if (max_choices) out.max_choices = max_choices;
    if (f.show_if) out.show_if = f.show_if;   // checked below, once every question's final id is known
    return out;
  });
  // "Show this only if …": it must depend on an EARLIER question that has choices, and name choices that really exist.
  fields.forEach((f, i) => {
    if (!f.show_if) return;
    const s = f.show_if, label = f.label.slice(0, 40);
    const ctrl = fields.slice(0, i).find(x => x.id === s.field);
    if (!ctrl || !REG_CHOICE_TYPES.includes(ctrl.type)) throw httpError(400, `"${label}": it can only depend on an earlier question that has choices (a dropdown, tick boxes or yes/no).`);
    const valid = ctrl.type === 'yesno' ? ['yes', 'no'] : [...ctrl.options, ...(ctrl.allow_other ? [REG_OTHER] : [])];
    const values = [...new Set((Array.isArray(s.values) ? s.values : []).map(v => String(v)))];
    if (!values.length || values.some(v => !valid.includes(v))) throw httpError(400, `"${label}": choose which answers to "${ctrl.label.slice(0, 40)}" make it appear.`);
    f.show_if = { field: ctrl.id, op: s.op === 'is_not' ? 'is_not' : 'is', values };
  });
  const rawAgs = Array.isArray(d.agreements) ? d.agreements : [];
  if (rawAgs.length > 8) throw httpError(400, 'A form can have at most 8 agreements.');
  const agreements = rawAgs.map((a, i) => {
    const text = cleanText(a && a.text, 1200, `Agreement ${i + 1}`);
    if (!text) throw httpError(400, `Agreement ${i + 1} needs its wording.`);
    return { id: `a${i + 1}`, kind: a.kind === 'optional' ? 'optional' : 'required', text };
  });
  let payment = null;
  if (d.payment && typeof d.payment === 'object') {
    const money = (v) => Math.round(Number(v) * 100) / 100;
    const label = cleanText(d.payment.label, 120, 'The payment label');
    const mode = d.payment.mode === 'fixed' ? 'fixed' : d.payment.mode === 'choices' ? 'choices' : 'range';
    const checkRange = () => {
      const min = money(d.payment.min), max = money(d.payment.max == null || d.payment.max === '' ? 500 : d.payment.max);
      if (!Number.isFinite(min) || min < 1) throw httpError(400, 'The minimum payment must be at least £1 (or turn payment off).');
      if (!Number.isFinite(max) || max < min || max > 5000) throw httpError(400, 'The maximum payment must be at least the minimum, and no more than £5,000.');
      return { min, max };
    };
    if (mode === 'fixed') {
      const amount = money(d.payment.amount);
      if (!Number.isFinite(amount) || amount < 1 || amount > 5000) throw httpError(400, 'A fixed price must be from £1 to £5,000.');
      payment = { mode: 'fixed', amount, per_place: !!d.payment.per_place, label };
    } else if (mode === 'choices') {
      const amounts = [...new Set((Array.isArray(d.payment.amounts) ? d.payment.amounts : []).map(money))].sort((a, b) => a - b);
      if (amounts.length < 2 || amounts.length > 6) throw httpError(400, 'Give between two and six suggested amounts (or use a fixed price).');
      if (amounts.some(a => !Number.isFinite(a) || a < 1 || a > 5000)) throw httpError(400, 'Each suggested amount must be from £1 to £5,000.');
      payment = { mode: 'choices', amounts, allow_other: !!d.payment.allow_other, label };
      if (payment.allow_other) Object.assign(payment, checkRange());
    } else payment = { ...checkRange(), label };
  }
  // "How many places?": when on, the person says how many places their registration takes (themselves and a companion, say).
  let party = null;
  if (d.party && typeof d.party === 'object') {
    const mx = Number(d.party.max);
    if (!Number.isInteger(mx) || mx < 2 || mx > MAX_REG_PARTY) throw httpError(400, `The most places one registration can take must be a whole number from 2 to ${MAX_REG_PARTY}.`);
    party = { max: mx, label: cleanText(d.party.label, 150, 'The places question') || 'How many places do you need, including yourself?' };
  }
  if (payment && payment.per_place && !party) throw httpError(400, 'To charge per place, turn on "How many places does one registration take?" as well.');
  const out = {
    intro: cleanText(d.intro, 2000, 'The introduction'),
    contact_mode: d.contact_mode === 'both' ? 'both' : 'either',
    fields, agreements, payment, approval: !!d.approval,
  };
  if (party) out.party = party;
  return out;
}
// What a person owes for this form, worked out on the server from its payment setting.
function registrationPayAmount(cfg, amountIn, party) {
  const money = (v) => Math.round(Number(v) * 100) / 100, pounds = (v) => `£${Number(v).toFixed(2)}`;
  if (cfg.mode === 'fixed') return money(cfg.amount * (cfg.per_place ? party : 1));
  const a = money(amountIn);
  if (!Number.isFinite(a) || a <= 0) throw httpError(400, cfg.mode === 'choices' ? 'Please choose an amount.' : `Please enter an amount from ${pounds(cfg.min)} to ${pounds(cfg.max)}.`);
  if (cfg.mode === 'choices') {
    if (cfg.amounts.includes(a)) return a;
    if (!cfg.allow_other) throw httpError(400, 'Please choose one of the amounts shown.');
    if (a < cfg.min || a > cfg.max) throw httpError(400, `Please enter an amount from ${pounds(cfg.min)} to ${pounds(cfg.max)}.`);
    return a;
  }
  if (a < cfg.min || a > cfg.max) throw httpError(400, `Please enter an amount from ${pounds(cfg.min)} to ${pounds(cfg.max)}.`);
  return a;
}
function cleanPlaces(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_REG_PLACES) throw httpError(400, `Places must be a whole number from 1 to ${MAX_REG_PLACES.toLocaleString()} (or leave it blank for no limit).`);
  return n;
}
const REG_ACTIVE_STATUSES = ['awaiting_payment', 'submitted', 'accepted'];   // these hold a place; cancelled and declined give it back
async function registrationsUsed(campaign_id) {   // places in use: the database adds up each registration's party size
  const { data, error } = await supabase.rpc('registration_used', { p_campaign: campaign_id });
  if (error) throw httpError(500, 'Could not count the places — please try again.');
  return Number(data) || 0;
}
async function registrationPlacesLeft(c) {   // null = no limit
  if (c.places == null) return null;
  return Math.max(0, c.places - (await registrationsUsed(c.id)));
}

// A registration form is created like any campaign, by the SuperAdmin — or by Admin, Finance or the Priest, who can then
// manage their own forms.
async function createRegistrationCampaign(session, { name, client_ref, details_text, opens_on, closes_on, keep_until, retention_days, is_draft, places, waiting_list, form_def }) {
  requireOrgRole(session, ['superadmin', 'admin', 'finance', 'priest']);
  const cleanedName = String(name == null ? '' : name).trim();
  if (!cleanedName) throw httpError(400, 'Give the form a name');
  const ref = cleanClientRef(client_ref);
  const again = await campaignByClientRef(session.org_id, ref);
  if (again) return { ok: true, campaign: again, replay: true };   // the same press, sent twice
  const dates = {
    opens_on: cleanDate(opens_on, 'The opening date'),
    closes_on: cleanDate(closes_on, 'The closing date'),
    keep_until: cleanDate(keep_until, 'The "keep the details until" date', { required: true }),
    retention_days: cleanRetentionDays(retention_days),
  };
  checkDateOrder(dates);
  const def = cleanFormDef(form_def);
  const limit = cleanPlaces(places);
  const wantsList = !!waiting_list;
  if (wantsList && limit == null) throw httpError(400, 'A waiting list needs a limit on places.');
  await requireFreshCampaignName(session.org_id, cleanedName, 'registration');
  const { data: campaign, error } = await supabase.from('campaigns').insert({
    org_id: session.org_id, name: cleanedName, client_ref: ref, created_by: session.uid, details_text: (details_text || '').trim() || null,
    kind: 'registration', age_restricted: false, public_only: false, public_page_enabled: true,
    ...dates, is_draft: !!is_draft, active: !is_draft, waiting_list: wantsList, places: limit, form_def: def,
  }).select().single();
  if (error && error.code === '23505' && ref) { const raced = await campaignByClientRef(session.org_id, ref); if (raced) return { ok: true, campaign: raced, replay: true }; }
  if (error) throw httpError(400, error.message);
  return { ok: true, campaign };
}

// A person may manage a campaign if they are the SuperAdmin, or if it is a registration form they created themselves.
async function requireCampaignManager(session, campaign_id) {
  requireOrgRole(session, ['superadmin', 'admin', 'finance', 'priest']);
  const { data: c } = await supabase.from('campaigns').select('org_id, kind, created_by').eq('id', campaign_id).maybeSingle();
  if (!c || c.org_id !== session.org_id) throw httpError(404, 'Campaign not found');
  if (!isSuperLike(session.role) && !(c.kind === 'registration' && c.created_by === session.uid)) throw httpError(403, 'Not permitted for this action');
  return c;
}

// ---- the public side
function displayRegNumber(n) { return `${REG_PREFIX}${n}`; }
async function publicRegistrationInfo({ campaign_id, preview }) {
  const { data: campaign } = await supabase.from('campaigns')
    .select('id, name, details_text, org_id, kind, active, binned, is_draft, opens_on, closes_on, waiting_list, places, form_def, organizations(name, address, thank_you_text, contact_email, privacy_url)')
    .eq('id', campaign_id).eq('kind', 'registration').eq('binned', false).eq('public_page_enabled', true).maybeSingle();
  if (!campaign) throw httpError(404, 'This form is not available right now.');
  const isPreview = validPreviewToken(preview, campaign.id);
  const state = campaignOpenState(campaign);
  // A draft or a binned form shows nothing. A paused (deactivated) one says so plainly instead of looking broken.
  if (!isPreview && (state === 'draft' || state === 'unavailable')) throw httpError(404, 'This form is not available right now.');
  const [left, queued] = await Promise.all([registrationPlacesLeft(campaign), waitingCount(campaign.id)]);
  const def = campaign.form_def || { fields: [], agreements: [], contact_mode: 'either' };
  const org = campaign.organizations;
  const soldOut = left !== null && left === 0;
  return {
    campaign: { id: campaign.id, name: campaign.name, details_text: campaign.details_text },
    org: { name: org ? org.name : '', address: org ? org.address : '', thank_you: org ? org.thank_you_text : null, contact_email: org ? org.contact_email : null, privacy_url: org ? org.privacy_url : null },
    form: { intro: def.intro || '', contact_mode: def.contact_mode || 'either', fields: def.fields || [], agreements: def.agreements || [], payment: def.payment || null, approval: !!def.approval, party: def.party || null },
    state: isPreview ? 'open' : state, opens_on: campaign.opens_on, closes_on: campaign.closes_on, preview: isPreview,
    places_left: left, sold_out: soldOut, waiting_list: !!campaign.waiting_list, queue_open: !!campaign.waiting_list && (soldOut || queued > 0),
  };
}

function validateRegPhone(v, what) {
  const c = parseContact(v, `Please enter ${what}.`);
  if (c.kind !== 'phone') throw httpError(400, `${what.charAt(0).toUpperCase() + what.slice(1)} should be a phone number.`);
  return c.value;
}
function validateRegEmail(v, what) {
  const e = cleanText(v, 254, 'The email address').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw httpError(400, `Please enter ${what} as an email address.`);
  return e;
}
// One answer, checked against its question. Returns the cleaned value ('' when an optional question is left blank).
// A choice question (one from a list, or several): returns { value, choices }. `value` is what staff read (a typed "Other" answer is
// spelled out); `choices` is the plain list of what was picked ("Other" stays "Other"), which the counts and the show-only-if rules use.
function validateChoice(f, raw, other) {
  const label = f.label;
  const multi = f.type === 'multichoice';
  let picked = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw]);
  picked = [...new Set(picked.map(x => String(x)))];
  if (!picked.length) {
    if (f.required) throw httpError(400, `Please answer: ${label}`);
    return { value: multi ? [] : '', choices: [] };
  }
  if (!multi && picked.length > 1) throw httpError(400, `Please choose just one option for "${label}".`);
  const valid = [...f.options, ...(f.allow_other ? [REG_OTHER] : [])];
  for (const p of picked) if (!valid.includes(p)) throw httpError(400, `Please choose from the options for "${label}".`);
  if (multi && f.max_choices && picked.length > f.max_choices) throw httpError(400, `Please choose no more than ${f.max_choices} for "${label}".`);
  const text = cleanText(other, 200, `The "Other" answer for "${label}"`);
  const wantsOther = picked.includes(REG_OTHER);
  if (wantsOther && !text) throw httpError(400, `Please type your answer where it says Other for "${label}".`);
  const shown = picked.map(p => p === REG_OTHER ? `${REG_OTHER}: ${text}` : p);
  return { value: multi ? shown : shown[0], choices: picked };
}
// Which questions are showing, given the answers so far. A question that depends on another is hidden when that one is hidden.
function regQuestionShown(f, chosenBy, hidden) {
  if (!f.show_if) return true;
  if (hidden.has(f.show_if.field)) return false;
  const picked = chosenBy[f.show_if.field] || [];
  const hit = picked.some(v => f.show_if.values.includes(v));
  return f.show_if.op === 'is_not' ? !hit : hit;
}
function validateAnswer(f, raw, other) {
  if (f.type === 'file') return '';   // the file itself arrives separately (see publicRegister)
  if (!isRegQuestion(f)) return '';   // a note or a heading has no answer
  if (f.type === 'dropdown' || f.type === 'multichoice') return validateChoice(f, raw, other).value;
  const empty = raw === undefined || raw === null || raw === '' || (typeof raw === 'object' && !Array.isArray(raw) && Object.values(raw).every(x => !String(x || '').trim()));
  if (empty) {
    if (f.required) throw httpError(400, `Please answer: ${f.label}`);
    return '';
  }
  const label = f.label;
  switch (f.type) {
    case 'text': return cleanText(raw, 300, `"${label}"`);
    case 'longtext': return cleanText(raw, 4000, `"${label}"`);
    case 'number': {
      const n = Number(String(raw).trim());
      if (!Number.isFinite(n)) throw httpError(400, `"${label}" should be a number.`);
      return String(n);
    }
    case 'date': {
      const s = String(raw).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(s + 'T00:00:00Z').getTime()) || new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) !== s) throw httpError(400, `"${label}" should be a date.`);
      const y = Number(s.slice(0, 4)); if (y < 1900 || y > 2100) throw httpError(400, `"${label}" looks wrong — check the year.`);
      return s;
    }
    case 'yesno': {
      const s = String(raw).toLowerCase();
      if (!['yes', 'no'].includes(s)) throw httpError(400, `Please choose Yes or No for "${label}".`);
      return s;
    }
    case 'phone': return validateRegPhone(raw, label);
    case 'email': return validateRegEmail(raw, label);
    case 'address': {
      const a = typeof raw === 'object' ? raw : {};
      const line1 = cleanText(a.line1, 120, 'The address'), line2 = cleanText(a.line2, 120, 'The address'), city = cleanText(a.city, 80, 'The town or city'), postcode = cleanText(a.postcode, 12, 'The postcode').toUpperCase();
      if (!line1 || !city || !postcode) throw httpError(400, `Please give the street, town or city and postcode for "${label}".`);
      if (!/^[A-Z0-9][A-Z0-9 ]{2,9}$/.test(postcode)) throw httpError(400, `That postcode doesn't look right for "${label}".`);
      return { line1, line2, city, postcode };
    }
    case 'file': return '';   // the file itself arrives separately; see below
    default: throw httpError(400, 'Unknown question type.');
  }
}
function fileLooksLike(buf, kind) {
  if (kind === 'pdf') return buf.slice(0, 4).toString('latin1') === '%PDF';
  if (kind === 'jpeg') return buf[0] === 0xFF && buf[1] === 0xD8;
  if (kind === 'png') return buf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47]));
  if (kind === 'webp') return buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP';
  return false;
}

async function publicRegister({ campaign_id, name, phone, email, answers, others, party: partyIn, agreements, files, amount, client_ref, website }) {
  if (website) return { ok: true, registration_id: null, reg_number: 0, display_number: '', status: 'submitted' };   // the hidden spam-trap box was filled in: pretend, store nothing
  if (clientIp && (await rateHit(`reg:${clientIp}`, 3600)) > 60) throw httpError(429, 'Too many submissions from your connection — please try again later.');
  client_ref = cleanClientRef(client_ref);
  const { data: campaign } = await supabase.from('campaigns').select('*').eq('id', campaign_id).eq('kind', 'registration').eq('active', true).eq('binned', false).eq('public_page_enabled', true).maybeSingle();
  if (!campaign) throw httpError(404, 'This form is not available right now.');
  if (client_ref) {   // a lost reply and a second tap must not register twice
    const { data: again } = await supabase.from('registrations').select('id, reg_number, status').eq('campaign_id', campaign.id).eq('client_ref', client_ref).maybeSingle();
    if (again) return { ok: true, registration_id: again.id, reg_number: again.reg_number, display_number: displayRegNumber(again.reg_number), status: again.status, replay: true };
  }
  const openState = campaignOpenState(campaign);
  if (openState !== 'open') throw httpError(400, notOpenMessage(campaign, openState));
  if (campaign.waiting_list && (await waitingCount(campaign.id)) > 0) throw httpError(409, 'All places are taken at the moment — please join the waiting list.');
  const def = campaign.form_def || { fields: [], agreements: [], contact_mode: 'either' };

  // Who is registering, and how to reach them.
  const cleanedName = cleanName(name, 'Your name');
  if (!cleanedName) throw httpError(400, 'Please enter your name.');
  const both = def.contact_mode === 'both';
  const hasPhone = !!String(phone || '').trim(), hasEmail = !!String(email || '').trim();
  if (both && !(hasPhone && hasEmail)) throw httpError(400, 'Please give both a mobile number and an email address.');
  if (!hasPhone && !hasEmail) throw httpError(400, 'Please give a mobile number or an email address — it is how you find your registration again.');
  const phoneV = hasPhone ? validateRegPhone(phone, 'your mobile number') : null;
  const emailV = hasEmail ? validateRegEmail(email, 'your email address') : null;

  // The questions, each checked against its definition; labels are copied in so the record stays readable if the form is edited later.
  const given = answers && typeof answers === 'object' ? answers : {};
  const filesIn = files && typeof files === 'object' ? files : {};
  const stored = [];
  const fileRows = [];
  let totalBytes = 0;
  const othersIn = others && typeof others === 'object' ? others : {};
  const chosenBy = {}, hidden = new Set();   // what was picked on each choice question, and which questions are not showing
  for (const f of def.fields) {
    if (!isRegQuestion(f)) continue;   // notes and headings hold no answer
    if (!regQuestionShown(f, chosenBy, hidden)) { hidden.add(f.id); continue; }   // not showing for this person: no answer, nothing required
    let value, choices = null;
    if (f.type === 'dropdown' || f.type === 'multichoice') ({ value, choices } = validateChoice(f, given[f.id], othersIn[f.id]));
    else value = validateAnswer(f, given[f.id]);
    if (choices) chosenBy[f.id] = choices;
    else if (f.type === 'yesno') chosenBy[f.id] = value ? [value] : [];
    if (f.type === 'file') {
      const up = filesIn[f.id];
      if (!up || !up.data) { if (f.required) throw httpError(400, `Please attach a file for: ${f.label}`); }
      else {
        const kind = UPLOAD_TYPES[String(up.mime || '')];
        if (!kind) throw httpError(400, `"${f.label}": please attach a PDF or a photo (JPEG, PNG or WebP).`);
        const buf = Buffer.from(String(up.data), 'base64');
        if (!buf.length || buf.length > MAX_UPLOAD_BYTES) throw httpError(400, `"${f.label}": the file must be under 3 MB.`);
        totalBytes += buf.length;
        if (totalBytes > MAX_UPLOAD_TOTAL) throw httpError(400, 'The attached files are too large together (3.5 MB at most).');
        if (!fileLooksLike(buf, kind)) throw httpError(400, `"${f.label}": that file doesn't look like a ${kind.toUpperCase()}.`);
        const filename = cleanText(up.filename, 120, 'The file name').replace(/[\\/:*?"<>|]/g, '_') || `file.${kind}`;
        fileRows.push({ field_id: f.id, filename, mime: up.mime, size: buf.length, data: '\\x' + buf.toString('hex') });
        value = filename;
      }
    }
    const entry = { id: f.id, label: f.label, type: f.type, value, sensitive: !!f.sensitive };
    if (choices) entry.choices = choices;
    stored.push(entry);
  }
  // Places: one, unless the form asks how many and they said more.
  let party = 1;
  if (def.party) {
    party = partyIn === undefined || partyIn === null || partyIn === '' ? 1 : Number(partyIn);
    if (!Number.isInteger(party) || party < 1 || party > def.party.max) throw httpError(400, `Please choose from 1 to ${def.party.max} places.`);
  }
  const givenAgs = agreements && typeof agreements === 'object' ? agreements : {};
  const agreed = def.agreements.map(a => {
    const accepted = !!givenAgs[a.id];
    if (a.kind === 'required' && !accepted) throw httpError(400, `Please tick to agree: ${a.text.slice(0, 120)}${a.text.length > 120 ? '…' : ''}`);
    return { id: a.id, kind: a.kind, text: a.text, accepted };
  });

  // A form that takes a payment collects it as part of submitting: an amount they choose between a minimum and maximum, a fixed price
  // (optionally per place), or one of some suggested amounts (plus "Other"). The server works the amount out; it never trusts a price from the page.
  const payCfg = def.payment || null;
  let payAmount = null, paymentId = null;
  if (payCfg) {
    payAmount = registrationPayAmount(payCfg, amount, party);
    if (!(payAmount > 0 && payAmount <= 5000)) throw httpError(400, 'That comes to more than £5,000 — please reduce the number of places.');
    await enforcePublicPurchaseLimits(emailV || phoneV, 1);
    const { data: pay, error: payErr } = await supabase.from('payments').insert({ campaign_id: campaign.id, method: 'link', amount: payAmount, status: 'pending', seller_id: null, payer_name: cleanedName, contact_value: emailV || phoneV, client_ip: clientIp || null }).select().single();
    if (payErr) throw httpError(500, 'Could not start your payment — please try again.');
    paymentId = pay.id;
  }
  const voidPayment = (why) => paymentId ? supabase.from('payments').update({ status: 'void', voided: true, void_reason: why }).eq('id', paymentId) : null;

  // Take the next number and a place in one step.
  const { data: claim, error: claimErr } = await supabase.rpc('register_claim', {
    p_campaign: campaign.id, p_name: cleanedName, p_phone: phoneV, p_email: emailV, p_answers: stored, p_agreements: agreed,
    p_status: payCfg ? 'awaiting_payment' : 'submitted', p_payment: paymentId, p_ip: clientIp || null, p_client_ref: client_ref, p_party: party,
  });
  if (claimErr) {
    await voidPayment('registration not saved');
    const tooMany = /TOO_MANY:(\d+)/.exec(String(claimErr.message));
    if (tooMany) throw httpError(409, `Sorry — only ${tooMany[1]} place${tooMany[1] === '1' ? ' is' : 's are'} left, so please choose ${tooMany[1] === '1' ? '1 place' : `${tooMany[1]} places or fewer`}.`);
    if (String(claimErr.message).includes('FULL')) throw httpError(409, campaign.waiting_list ? 'All places have just been taken — please join the waiting list.' : 'Sorry — this is fully booked.');
    if (claimErr.code === '23505' && client_ref) {
      const { data: again } = await supabase.from('registrations').select('id, reg_number, status').eq('campaign_id', campaign.id).eq('client_ref', client_ref).maybeSingle();
      if (again) return { ok: true, registration_id: again.id, reg_number: again.reg_number, display_number: displayRegNumber(again.reg_number), status: again.status, replay: true };
    }
    throw httpError(500, 'Could not save your registration — please try again.');
  }
  const row = Array.isArray(claim) ? claim[0] : claim;
  if (fileRows.length) {
    const { error: fErr } = await supabase.from('registration_files').insert(fileRows.map(r => ({ ...r, registration_id: row.reg_id })));
    if (fErr) {
      await supabase.from('registrations').delete().eq('id', row.reg_id);
      await voidPayment('registration not saved');
      throw httpError(500, 'Could not save the attached file — please try again.');
    }
  }
  if (!payCfg) return { ok: true, registration_id: row.reg_id, reg_number: row.number, display_number: displayRegNumber(row.number), status: 'submitted' };
  const created = await createSumupCheckout({ payment_id: paymentId, refSuffix: '', amount: payAmount, campaignName: campaign.name, ticketNumbers: [displayRegNumber(row.number)],
    description: `${campaign.name} — registration ${displayRegNumber(row.number)}`, redirectUrl: `${baseUrl}/registration.html?id=${row.reg_id}` });
  if (!created.ok) {
    await supabase.from('registrations').update({ status: 'cancelled', decision_note: 'Could not start the payment' }).eq('id', row.reg_id);
    await voidPayment('could not create SumUp payment link');
    throw httpError(502, created.message);
  }
  await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url }).eq('id', paymentId);
  return { ok: true, registration_id: row.reg_id, reg_number: row.number, display_number: displayRegNumber(row.number), status: 'awaiting_payment', pay_url: created.pay_url, amount: payAmount };
}

function publicRegistrationShape(r, campaign, org, def) {
  return {
    id: r.id, number: r.reg_number, display_number: displayRegNumber(r.reg_number), name: r.name, status: r.status, created_at: r.created_at,
    campaign_name: campaign.name, campaign_details: campaign.details_text, approval: !!(def && def.approval),
    org_name: org ? org.name : '', org_address: org ? org.address : '', thank_you: org ? org.thank_you_text : null,
    org_contact_email: org ? org.contact_email : null, org_privacy_url: org ? org.privacy_url : null,
  };
}
// The person's own page: their number and where it stands. (The id is unguessable and the page shows no answers.)
async function publicRegistrationStatus({ registration_id }) {
  if (!registration_id) throw httpError(400, 'registration_id is required');
  let { data: r } = await supabase.from('registrations').select('id, reg_number, name, status, created_at, campaign_id, payment_id').eq('id', registration_id).maybeSingle();
  if (!r) throw httpError(404, 'Registration not found');
  let payUrl = null, paid = null;
  if (r.payment_id) {
    const { data: pay } = await supabase.from('payments').select('*').eq('id', r.payment_id).maybeSingle();
    if (pay) {
      if (r.status === 'awaiting_payment') {
        try { await syncCheckout(pay); } catch { /* SumUp unreachable: show what we know */ }
        ({ data: r } = await supabase.from('registrations').select('id, reg_number, name, status, created_at, campaign_id, payment_id').eq('id', registration_id).maybeSingle());
      }
      if (r.status === 'awaiting_payment') payUrl = pay.link_url;
      paid = { amount: Number(pay.amount), status: pay.status };
    }
  }
  const { data: campaign } = await supabase.from('campaigns').select('name, details_text, org_id, form_def').eq('id', r.campaign_id).single();
  const { data: org } = await supabase.from('organizations').select('name, address, thank_you_text, contact_email, privacy_url').eq('id', campaign.org_id).single();
  return { ...publicRegistrationShape(r, campaign, org, campaign.form_def), pay_url: payUrl, payment: paid };
}
async function publicFindRegistrations({ campaign_id, contact_value }) {
  if (clientIp && (await rateHit(`find:${clientIp}`, 3600)) > FIND_MAX_PER_HOUR) throw httpError(429, 'Too many look-ups from your connection — please try again later.');
  const c = parseContact(contact_value, 'Please enter the mobile number or email you registered with.');
  const { data: rows } = await supabase.from('registrations').select('id, reg_number, name, status, created_at')
    .eq('campaign_id', campaign_id).neq('status', 'cancelled').in(c.kind === 'email' ? 'email' : 'phone', contactVariants(c)).order('created_at', { ascending: false }).limit(20);
  return { registrations: (rows || []).map(r => ({ id: r.id, display_number: displayRegNumber(r.reg_number), name: r.name, status: r.status, created_at: r.created_at })) };
}

// ---- the organiser side (SuperAdmin, Admin, Finance, Priest — never Sellers — and only after the confidentiality statement)
async function registrationForms(session) {
  requireOrgRole(session, CONFIDENTIAL_ROLES);
  await requireConfidentiality(session);
  const { data: campsAll } = await supabase.from('campaigns').select('*').eq('org_id', session.org_id).eq('kind', 'registration').eq('binned', false).order('created_at', { ascending: false });
  const camps = (campsAll || []).filter(c => !shopIsHiddenCampaign(c));   // the Repository's hidden weekend campaigns are not forms
  const ids = camps.map(c => c.id);
  const [{ data: regs }, { data: waits }, { data: users }] = await Promise.all([
    ids.length ? supabase.from('registrations').select('campaign_id, status, party_size').in('campaign_id', ids) : { data: [] },
    ids.length ? supabase.from('waiting_list').select('campaign_id').in('campaign_id', ids) : { data: [] },
    supabase.from('users').select('id, name').eq('org_id', session.org_id),
  ]);
  const nameOf = Object.fromEntries((users || []).map(u => [u.id, u.name]));
  const forms = (camps || []).map(c => {
    const mine = (regs || []).filter(r => r.campaign_id === c.id);
    const by = (s) => mine.filter(r => r.status === s).length;
    const def = c.form_def || {};
    return {
      id: c.id, name: c.name, state: campaignOpenState(c), is_draft: c.is_draft, active: c.active, opens_on: c.opens_on, closes_on: c.closes_on, keep_until: c.keep_until, retention_days: c.retention_days,
      places: c.places, waiting_list: !!c.waiting_list, waiting_count: (waits || []).filter(w => w.campaign_id === c.id).length,
      total: mine.filter(r => r.status !== 'cancelled' && r.status !== 'declined').length,   // registrations still standing
      places_used: mine.filter(r => REG_ACTIVE_STATUSES.includes(r.status)).reduce((n, r) => n + (r.party_size || 1), 0),   // places they hold between them
      awaiting_payment: by('awaiting_payment'), submitted: by('submitted'), accepted: by('accepted'), declined: by('declined'), cancelled: by('cancelled'),
      approval: !!def.approval, payment: def.payment || null, field_count: (def.fields || []).length, form_def: def, details_text: c.details_text,
      created_by: c.created_by, created_by_name: nameOf[c.created_by] || '', can_manage: isSuperLike(session.role) || c.created_by === session.uid,
    };
  });
  return { forms };
}
async function requireRegistrationCampaign(session, campaign_id) {
  requireOrgRole(session, CONFIDENTIAL_ROLES);
  await requireConfidentiality(session);
  const { data: c } = await supabase.from('campaigns').select('*').eq('id', campaign_id).eq('kind', 'registration').maybeSingle();
  if (!c || c.org_id !== session.org_id) throw httpError(404, 'Form not found');
  return c;
}
async function registrationsList(session, { campaign_id }) {
  const c = await requireRegistrationCampaign(session, campaign_id);
  const { data: rows } = await supabase.from('registrations').select('id, reg_number, name, phone, email, status, created_at, decision_note, payment_id, party_size').eq('campaign_id', c.id).order('reg_number');
  const payIds = (rows || []).map(r => r.payment_id).filter(Boolean);
  const { data: pays } = payIds.length ? await supabase.from('payments').select('id, amount, status').in('id', payIds) : { data: [] };
  const payBy = Object.fromEntries((pays || []).map(p => [p.id, p]));
  return {
    campaign: { id: c.id, name: c.name, form_def: c.form_def },
    registrations: (rows || []).map(r => ({ id: r.id, display_number: displayRegNumber(r.reg_number), number: r.reg_number, name: r.name, phone: r.phone, email: r.email, status: r.status, created_at: r.created_at, decision_note: r.decision_note, party_size: r.party_size || 1, payment: r.payment_id ? { amount: Number((payBy[r.payment_id] || {}).amount || 0), status: (payBy[r.payment_id] || {}).status } : null })),
  };
}
async function registrationGet(session, { registration_id }) {
  const { data: r } = await supabase.from('registrations').select('*').eq('id', registration_id).maybeSingle();
  if (!r) throw httpError(404, 'Registration not found');
  const c = await requireRegistrationCampaign(session, r.campaign_id);
  const [{ data: files }, { data: pay }, { data: decider }] = await Promise.all([
    supabase.from('registration_files').select('id, field_id, filename, mime, size').eq('registration_id', r.id),
    r.payment_id ? supabase.from('payments').select('id, amount, status, method, sumup_transaction_code, refund_amount, refund_note').eq('id', r.payment_id).maybeSingle() : { data: null },
    r.decided_by ? supabase.from('users').select('name').eq('id', r.decided_by).maybeSingle() : { data: null },
  ]);
  return {
    registration: { id: r.id, display_number: displayRegNumber(r.reg_number), name: r.name, phone: r.phone, email: r.email, status: r.status, created_at: r.created_at, party_size: r.party_size || 1, answers: r.answers, agreements: r.agreements, decision_note: r.decision_note, decided_at: r.decided_at, decided_by: decider ? decider.name : null },
    files: files || [], payment: pay || null, campaign: { id: c.id, name: c.name, approval: !!(c.form_def && c.form_def.approval) },
  };
}
async function registrationFile(session, { file_id }) {
  const { data: f } = await supabase.from('registration_files').select('id, filename, mime, data, registration_id').eq('id', file_id).maybeSingle();
  if (!f) throw httpError(404, 'File not found');
  const { data: r } = await supabase.from('registrations').select('campaign_id').eq('id', f.registration_id).maybeSingle();
  await requireRegistrationCampaign(session, r.campaign_id);
  const hex = String(f.data || '');
  const buf = Buffer.from(hex.startsWith('\\x') ? hex.slice(2) : hex, 'hex');
  return { filename: f.filename, mime: f.mime, data: buf.toString('base64') };
}
async function registrationDecide(session, { registration_id, decision, note }) {
  const { data: r } = await supabase.from('registrations').select('id, campaign_id, status, payment_id').eq('id', registration_id).maybeSingle();
  if (!r) throw httpError(404, 'Registration not found');
  const c = await requireRegistrationCampaign(session, r.campaign_id);
  if (!['accepted', 'declined', 'cancelled'].includes(decision)) throw httpError(400, 'Choose accepted, declined or cancelled.');
  if (decision !== 'accepted' && !String(note || '').trim()) throw httpError(400, 'Add a short note saying why.');
  if (r.status === 'awaiting_payment') throw httpError(409, 'They have not finished paying yet.');
  const text = cleanText(note, 500, 'The note');
  const { error } = await supabase.from('registrations').update({ status: decision, decision_note: text || null, decided_by: session.uid, decided_at: new Date().toISOString() }).eq('id', r.id);
  if (error) throw httpError(500, error.message);
  let refundDue = null;
  if (decision !== 'accepted' && r.payment_id) {
    const { data: p } = await supabase.from('payments').select('amount, status').eq('id', r.payment_id).maybeSingle();
    if (p && p.status === 'paid') refundDue = Number(p.amount);
  }
  return { ok: true, status: decision, refund_due: refundDue };
}

function regFileHeaders(def) { return def.fields.filter(isRegQuestion).map(f => f.label); }
// One stored answer as plain text (an address on one line, several choices joined, nothing for a question that was not shown).
function regAnswerText(a) {
  if (!a) return '';
  const v = a.value;
  if (Array.isArray(v)) return v.join('; ');
  if (v && typeof v === 'object') return [v.line1, v.line2, v.city, v.postcode].filter(Boolean).join(', ');
  return v == null ? '' : String(v);
}
// Counts for the office: for every choice question, how many people (and places) picked each option, plus the full list laid out for printing.
// Only registrations that hold a place count (declined and cancelled do not).
async function registrationTable(session, { campaign_id }) {
  const c = await requireRegistrationCampaign(session, campaign_id);
  const def = c.form_def || { fields: [], agreements: [] };
  const { data: rows } = await supabase.from('registrations').select('*').eq('campaign_id', c.id).order('reg_number');
  const live = (rows || []).filter(r => REG_ACTIVE_STATUSES.includes(r.status));
  const qs = def.fields.filter(isRegQuestion);
  const counts = def.fields.filter(f => REG_CHOICE_TYPES.includes(f.type)).map(f => {
    const options = f.type === 'yesno' ? ['yes', 'no'] : [...f.options, ...(f.allow_other ? [REG_OTHER] : [])];
    const tally = Object.fromEntries(options.map(o => [o, { people: 0, places: 0 }]));
    let blank = 0;
    for (const r of live) {
      const a = (r.answers || []).find(x => x.id === f.id);
      if (!a) { blank++; continue; }   // not asked (hidden for them) or left blank
      const picked = Array.isArray(a.choices) ? a.choices : (a.value ? [String(a.value)] : []);
      if (!picked.length) { blank++; continue; }
      for (const p of picked) { if (!tally[p]) tally[p] = { people: 0, places: 0 }; tally[p].people++; tally[p].places += r.party_size || 1; }
    }
    return { id: f.id, label: f.label, type: f.type, options: Object.entries(tally).map(([option, t]) => ({ option, people: t.people, places: t.places })), not_answered: blank };
  });
  return {
    campaign: { id: c.id, name: c.name }, columns: qs.map(f => ({ id: f.id, label: f.label, sensitive: !!f.sensitive, type: f.type })),
    rows: live.map(r => {
      const ans = Object.fromEntries((r.answers || []).map(a => [a.id, a]));
      return { display_number: displayRegNumber(r.reg_number), name: r.name || '', phone: r.phone || '', email: r.email || '', party_size: r.party_size || 1, status: r.status, answers: Object.fromEntries(qs.map(f => [f.id, regAnswerText(ans[f.id])])) };
    }),
    people: live.length, places: live.reduce((n, r) => n + (r.party_size || 1), 0), counts,
  };
}
async function registrationsExport(session, { campaign_id }) {
  const c = await requireRegistrationCampaign(session, campaign_id);
  const def = c.form_def || { fields: [], agreements: [] };
  const { data: rows } = await supabase.from('registrations').select('*').eq('campaign_id', c.id).order('reg_number');
  const payIds = (rows || []).map(r => r.payment_id).filter(Boolean);
  const { data: pays } = payIds.length ? await supabase.from('payments').select('id, amount, status').in('id', payIds) : { data: [] };
  const payBy = Object.fromEntries((pays || []).map(p => [p.id, p]));
  const qs = def.fields.filter(isRegQuestion);   // notes and headings are not columns
  const headers = ['Registration', 'Registered at', 'Name', 'Mobile', 'Email', 'Places', ...qs.map(f => f.label + (f.sensitive ? ' (sensitive)' : '')), ...def.agreements.map(a => `${a.kind === 'optional' ? 'Optional' : 'Agreed'}: ${a.text.slice(0, 80)}`), 'Status', 'Decision note', 'Paid (£)', 'Payment status'];
  const lines = (rows || []).map(r => {
    const ans = Object.fromEntries((r.answers || []).map(a => [a.id, a]));
    const ag = Object.fromEntries((r.agreements || []).map(a => [a.id, a]));
    const p = r.payment_id ? payBy[r.payment_id] : null;
    return [displayRegNumber(r.reg_number), r.created_at, r.name || '', r.phone || '', r.email || '', r.party_size || 1, ...qs.map(f => regAnswerText(ans[f.id])), ...def.agreements.map(a => (ag[a.id] && ag[a.id].accepted) ? 'Yes' : 'No'), r.status, r.decision_note || '', p ? Number(p.amount).toFixed(2) : '', p ? p.status : ''];
  });
  const csv = [headers, ...lines].map(row => row.map(csvEscape).join(',')).join('\n');
  return { csv, filename: `${c.name.replace(/[^a-z0-9-]/gi, '_')}-registrations-${new Date().toISOString().slice(0, 10)}.csv` };
}
// Before anyone has registered the whole form can be changed. Once people have registered only safe changes are allowed, so that every
// response still matches what was asked: fix wording and hints, add options, add notes, headings or new OPTIONAL questions, change the
// introduction. Removing, re-ordering or re-typing a question, taking an option away, or changing the agreements, payment, places question,
// approval or contact rule is refused.
function checkSafeFormChange(oldDef, newDef) {
  const oldF = oldDef.fields || [], newF = newDef.fields || [];
  const newById = Object.fromEntries(newF.map((f, i) => [f.id, { f, i }]));
  let last = -1;
  for (const o of oldF) {
    const n = newById[o.id];
    if (!n) throw httpError(409, `People have already registered, so "${o.label.slice(0, 60)}" can't be removed. You can reword it, or leave it.`);
    if (n.i < last) throw httpError(409, 'People have already registered, so the questions can no longer be put in a different order.');
    last = n.i;
    if (n.f.type !== o.type) throw httpError(409, `People have already registered, so "${o.label.slice(0, 60)}" can't be changed to a different kind of question.`);
    const gone = (o.options || []).filter(x => !(n.f.options || []).includes(x));
    if (gone.length) throw httpError(409, `People have already registered, so the option "${gone[0]}" can't be taken away from "${o.label.slice(0, 60)}".`);
    if (!!o.allow_other && !n.f.allow_other) throw httpError(409, `People have already registered, so "Other" can't be taken away from "${o.label.slice(0, 60)}".`);
    if (JSON.stringify(o.show_if || null) !== JSON.stringify(n.f.show_if || null)) throw httpError(409, `People have already registered, so when "${o.label.slice(0, 60)}" shows can't be changed now.`);
    if (!!o.required !== !!n.f.required) throw httpError(409, `People have already registered, so "${o.label.slice(0, 60)}" can't be switched between required and optional now.`);
  }
  const oldIds = new Set(oldF.map(f => f.id));
  for (const f of newF) if (!oldIds.has(f.id) && f.required) throw httpError(409, `People have already registered, so a new question ("${f.label.slice(0, 60)}") has to be optional.`);
  const same = (a, b) => JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b);
  if (!same(oldDef.agreements, newDef.agreements)) throw httpError(409, 'People have already registered, so the agreements can no longer be changed.');
  if (!same(oldDef.payment, newDef.payment)) throw httpError(409, 'People have already registered, so the payment can no longer be changed.');
  if (!same(oldDef.party, newDef.party)) throw httpError(409, 'People have already registered, so the number-of-places question can no longer be changed.');
  if (!!oldDef.approval !== !!newDef.approval) throw httpError(409, 'People have already registered, so approval can no longer be switched.');
  if ((oldDef.contact_mode || 'either') !== (newDef.contact_mode || 'either')) throw httpError(409, 'People have already registered, so the contact rule can no longer be changed.');
}
async function setRegistrationForm(session, { campaign_id, form_def, details_text }) {
  await requireCampaignManager(session, campaign_id);
  const { count } = await supabase.from('registrations').select('id', { count: 'exact', head: true }).eq('campaign_id', campaign_id);
  const def = cleanFormDef(form_def);
  if (count) {
    const { data: cur } = await supabase.from('campaigns').select('form_def').eq('id', campaign_id).single();
    checkSafeFormChange((cur && cur.form_def) || {}, def);
  }
  const patch = { form_def: def };
  if (details_text !== undefined) patch.details_text = String(details_text || '').trim() || null;
  const { error } = await supabase.from('campaigns').update(patch).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
async function setRegistrationPlaces(session, { campaign_id, places }) {
  const camp = await requireCampaignManager(session, campaign_id);
  const limit = cleanPlaces(places);
  const used = await registrationsUsed(campaign_id);
  if (limit !== null && limit < used) throw httpError(400, `${used} place${used === 1 ? ' is' : 's are'} already taken, so the limit can't be below ${used}.`);
  const { data: c } = await supabase.from('campaigns').select('waiting_list').eq('id', campaign_id).single();
  if (limit === null && c.waiting_list) throw httpError(409, 'Turn the waiting list off first — it needs a limit on places.');
  const { error } = await supabase.from('campaigns').update({ places: limit }).eq('id', campaign_id);
  if (error) throw httpError(400, error.message);
  return { ok: true, places: limit };
}

// ---------- Confidentiality statement ----------
// Anyone who can see people's registrations (which can hold children's details) accepts a short statement once,
// before the first time they do. Bumping the number makes everyone accept the new wording again.
const CURRENT_CONFIDENTIALITY_VERSION = 1;
const CONFIDENTIAL_ROLES = ['superadmin', 'admin', 'finance', 'priest'];
async function requireConfidentiality(session) {
  const { data: u } = await supabase.from('users').select('confidentiality_version').eq('id', session.uid).maybeSingle();
  if (!u || (u.confidentiality_version || 0) < CURRENT_CONFIDENTIALITY_VERSION) {
    const e = httpError(403, 'Please read and accept the confidentiality statement first.');
    e.code = 'confidentiality_required';
    throw e;
  }
}
async function confidentialityStatus(session) {
  requireOrgRole(session, CONFIDENTIAL_ROLES);
  const { data: u } = await supabase.from('users').select('confidentiality_version, confidentiality_at').eq('id', session.uid).maybeSingle();
  return { accepted: !!u && (u.confidentiality_version || 0) >= CURRENT_CONFIDENTIALITY_VERSION, version: CURRENT_CONFIDENTIALITY_VERSION, accepted_at: u ? u.confidentiality_at : null };
}
async function acceptConfidentiality(session) {
  requireOrgRole(session, CONFIDENTIAL_ROLES);
  const { error } = await supabase.from('users').update({ confidentiality_version: CURRENT_CONFIDENTIALITY_VERSION, confidentiality_at: new Date().toISOString() }).eq('id', session.uid);
  if (error) throw httpError(500, error.message);
  return { ok: true };
}

// Registration responses. The registration forms themselves arrive in a later phase; this is the door they
// will use, so the access rules (SuperAdmin, Admin, Finance and Priest only, after the confidentiality statement,
// never Sellers) are already in force and tested.
async function registrationResponses(session) {
  requireOrgRole(session, CONFIDENTIAL_ROLES);
  await requireConfidentiality(session);
  return { forms: [] };
}

// ---------- Data and privacy: find, export and erase everything held about one person ----------
function maskSubject(c) {
  if (c.kind === 'email') { const [u, d] = c.value.split('@'); return u.slice(0, 1) + '•••@' + d; }
  const v = c.value; return v.slice(0, 2) + '•'.repeat(Math.max(3, v.length - 5)) + v.slice(-3);
}
function subjectHash(c) { return crypto.createHmac('sha256', SESSION_SECRET).update('subject:' + c.value).digest('hex').slice(0, 24); }
// A phone number may have been typed 07…, +44… or 44…: look for all of them.
function contactVariants(c) {
  if (c.kind === 'email') return [c.value];
  const digits = c.value.replace(/\D/g, ''), last10 = digits.slice(-10);
  return [...new Set([c.value, digits, '0' + last10, '+44' + last10, '44' + last10])];
}
async function findPersonRecords(session, query) {
  const c = parseContact(query, 'Enter the mobile number or email to look up.');
  const { data: camps } = await supabase.from('campaigns').select('id, name, keep_until, retention_days, closes_on, kind').eq('org_id', session.org_id);
  const campById = Object.fromEntries((camps || []).map(x => [x.id, x]));
  const ids = Object.keys(campById);
  let payments = [];
  if (ids.length) {
    const { data } = await supabase.from('payments').select('*').in('campaign_id', ids).in('contact_value', contactVariants(c)).order('created_at', { ascending: false });
    payments = data || [];
  }
  const payIds = payments.map(p => p.id);
  const { data: tix } = payIds.length ? await supabase.from('tickets').select('payment_id, ticket_number, block_id, attendee_name').in('payment_id', payIds) : { data: [] };
  const blockIds = [...new Set((tix || []).map(t => t.block_id))];
  const { data: blocks } = blockIds.length ? await supabase.from('ticket_blocks').select('id, number_prefix').in('id', blockIds) : { data: [] };
  const prefix = Object.fromEntries((blocks || []).map(b => [b.id, b.number_prefix || '']));
  const today = ukToday();
  const records = payments.map(p => {
    const camp = campById[p.campaign_id] || {};
    return {
      payment_id: p.id, campaign: camp.name || '', created_at: p.created_at, amount: Number(p.amount), method: p.method, status: p.status,
      name: p.payer_name, contact: p.contact_value, link_sent_via: p.contact_channel,
      refund_amount: p.refund_amount, refund_note: p.refund_note, void_reason: p.void_reason,
      stored_ip_scrambled: p.client_ip,
      tickets: (tix || []).filter(t => t.payment_id === p.id).map(t => ({ number: `${prefix[t.block_id] || ''}${t.ticket_number}`, attendee_name: t.attendee_name })),
      keep_until: camp.keep_until, auto_removal_on: camp.keep_until ? addDaysISO(camp.keep_until, camp.retention_days || RETENTION_MAX_DAYS) : null,
      campaign_still_running: !!(camp.closes_on ? today <= camp.closes_on : !camp.keep_until || today <= camp.keep_until),
    };
  });
  let registrations = [];
  if (ids.length) {
    const { data: rg } = await supabase.from('registrations').select('id, campaign_id, reg_number, name, phone, email, answers, agreements, status, created_at').in('campaign_id', ids).in(c.kind === 'email' ? 'email' : 'phone', contactVariants(c));
    registrations = rg || [];
  }
  let waiting = [];
  if (c.kind === 'email' && ids.length) {
    const { data: w } = await supabase.from('waiting_list').select('id, campaign_id, created_at').in('campaign_id', ids).eq('email', c.value);
    waiting = (w || []).map(x => ({ id: x.id, campaign: (campById[x.campaign_id] || {}).name || '', joined_at: x.created_at }));
  }
  return { c, payments, records, waiting, registrations, campNames: Object.fromEntries(Object.entries(campById).map(([k, v]) => [k, v.name])), ticketCount: (tix || []).length };
}
function addDaysISO(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
async function logPrivacyRequest(session, kind, c, payments, tickets) {
  await supabase.from('privacy_requests').insert({ org_id: session.org_id, user_id: session.uid, kind, subject_masked: maskSubject(c), subject_hash: subjectHash(c), found_payments: payments, found_tickets: tickets });
}
async function privacySearch(session, { query }) {
  requireOrgRole(session, ['superadmin']);
  await requireConfidentiality(session);
  const r = await findPersonRecords(session, query);
  await logPrivacyRequest(session, 'search', r.c, r.records.length, r.ticketCount);
  return { subject: maskSubject(r.c), kind: r.c.kind, records: r.records, waiting: r.waiting.map(({ id, ...w }) => w), registrations: r.registrations.map(g => ({ number: displayRegNumber(g.reg_number), campaign: (r.campNames || {})[g.campaign_id] || '', status: g.status, created_at: g.created_at, name: g.name, phone: g.phone, email: g.email })) };
}
async function privacyExport(session, { query }) {
  requireOrgRole(session, ['superadmin']);
  await requireConfidentiality(session);
  const r = await findPersonRecords(session, query);
  await logPrivacyRequest(session, 'export', r.c, r.records.length, r.ticketCount);
  return { export: { generated_at: new Date().toISOString(), subject: r.c.value, kind: r.c.kind, note: 'Everything St Vincent\'s Parish Campaigns holds about this contact detail.', records: r.records, waiting_list: r.waiting.map(({ id, ...w }) => w), registrations: r.registrations.map(g => ({ number: displayRegNumber(g.reg_number), campaign: (r.campNames || {})[g.campaign_id] || '', status: g.status, created_at: g.created_at, name: g.name, phone: g.phone, email: g.email, answers: g.answers, agreements: g.agreements })) } };
}
// Erase = remove the person, keep the books: name, contact, scrambled address, attendee names and free-text notes go;
// amounts, dates, methods and ticket numbers stay so the accounts and the draw still add up.
async function privacyErase(session, { query, confirm }) {
  requireOrgRole(session, ['superadmin']);
  await requireConfidentiality(session);
  if (confirm !== true) throw httpError(400, 'Confirm that you want to erase these records.');
  const r = await findPersonRecords(session, query);
  const ids = r.payments.map(p => p.id);
  let tix = 0;
  if (ids.length) {
    const { error } = await supabase.from('payments').update({ payer_name: null, contact_value: null, client_ip: null, refund_note: null, void_reason: null, contact_channel: null }).in('id', ids);
    if (error) throw httpError(500, error.message);
    const { data: t } = await supabase.from('tickets').update({ attendee_name: null }).in('payment_id', ids).not('attendee_name', 'is', null).select('id');
    tix = (t || []).length;
  }
  if (r.waiting.length) await supabase.from('waiting_list').delete().in('id', r.waiting.map(w => w.id));
  if (r.registrations.length) {
    const rids = r.registrations.map(g => g.id);
    await supabase.from('registration_files').delete().in('registration_id', rids);
    await supabase.from('registrations').update({ name: null, phone: null, email: null, answers: [], decision_note: null, client_ip: null }).in('id', rids);
  }
  await logPrivacyRequest(session, 'erase', r.c, ids.length, tix);
  return { ok: true, payments_erased: ids.length, attendee_names_erased: tix, waiting_erased: r.waiting.length, registrations_erased: r.registrations.length };
}
async function privacyLog(session) {
  requireOrgRole(session, ['superadmin']);
  await requireConfidentiality(session);
  const { data } = await supabase.from('privacy_requests').select('kind, subject_masked, found_payments, found_tickets, created_at, user_id').eq('org_id', session.org_id).order('created_at', { ascending: false }).limit(50);
  const { data: users } = await supabase.from('users').select('id, name').eq('org_id', session.org_id);
  const nameOf = Object.fromEntries((users || []).map(u => [u.id, u.name]));
  return { requests: (data || []).map(x => ({ ...x, by: nameOf[x.user_id] || '', user_id: undefined })) };
}

const actions = {
  public_join_waiting_list: (s, b) => publicJoinWaitingList(b),
  waiting_list_get: (s, b) => waitingListGet(s, b),
  set_waiting_list: (s, b) => setWaitingList(s, b),
  waiting_list_clear: (s, b) => waitingListClear(s, b),
  confidentiality_status: (s) => confidentialityStatus(s),
  accept_confidentiality: (s) => acceptConfidentiality(s),
  registration_responses: (s) => registrationForms(s),
  registration_forms: (s) => registrationForms(s),
  registration_list: (s, b) => registrationsList(s, b),
  registration_get: (s, b) => registrationGet(s, b),
  registration_file: (s, b) => registrationFile(s, b),
  registration_decide: (s, b) => registrationDecide(s, b),
  registrations_export: (s, b) => registrationsExport(s, b),
  registration_table: (s, b) => registrationTable(s, b),
  set_registration_form: (s, b) => setRegistrationForm(s, b),
  set_registration_places: (s, b) => setRegistrationPlaces(s, b),
  public_registration_info: (s, b) => publicRegistrationInfo(b),
  public_register: (s, b) => publicRegister(b),
  public_registration_status: (s, b) => publicRegistrationStatus(b),
  public_find_registrations: (s, b) => publicFindRegistrations(b),
  privacy_search: (s, b) => privacySearch(s, b),
  privacy_export: (s, b) => privacyExport(s, b),
  privacy_erase: (s, b) => privacyErase(s, b),
  privacy_log: (s) => privacyLog(s),
  bootstrap_platform_owner: (s, b) => bootstrapPlatformOwner(b),
  create_organization: (s, b) => createOrganization(s, b),
  list_organizations: (s) => listOrganizations(s),
  platform_find_user: (s, b) => platformFindUser(s, b),
  platform_reset_superadmin_password: (s, b) => platformResetSuperadminPassword(s, b),
  platform_set_superadmin_active: (s, b) => platformSetSuperadminActive(s, b),

  login: (s, b) => login(b),
  create_user: (s, b) => createUser(s, b),
  accept_consent: (s) => acceptConsent(s),
  set_user_active: (s, b) => setUserActive(s, b),
  set_user_also_sells: (s, b) => setUserAlsoSells(s, b),
  reset_password: (s, b) => resetPassword(s, b),
  list_users: (s) => listUsers(s),

  get_org_settings: (s) => getOrgSettings(s),
  set_org_address: (s, b) => setOrgAddress(s, b),
  set_org_thank_you: (s, b) => setOrgThankYou(s, b),
  create_campaign: (s, b) => (b && b.kind === 'registration') ? createRegistrationCampaign(s, b) : createCampaign(s, b),
  set_campaign_details: (s, b) => setCampaignDetails(s, b),
  list_campaigns: (s, b) => listCampaigns(s, b),
  set_disabled_campaigns: (s, b) => setDisabledCampaigns(s, b),
  set_campaign_active: (s, b) => setCampaignActive(s, b),
  set_campaign_visibility: (s, b) => setCampaignVisibility(s, b),
  sell_screen: (s, b) => sellScreen(s, b),
  add_block_to_campaign: (s, b) => addBlockToCampaign(s, b),
  edit_block_end: (s, b) => editBlockEnd(s, b),
  set_payment_options: (s, b) => setPaymentOptions(s, b),
  set_default_ticket_qty: (s, b) => setDefaultTicketQty(s, b),
  set_campaign_dates: (s, b) => setCampaignDates(s, b),
  open_campaign: (s, b) => openCampaign(s, b),
  campaign_preview_link: (s, b) => campaignPreviewLink(s, b),
  set_org_privacy: (s, b) => setOrgPrivacy(s, b),
  set_org_lottery: (s, b) => setOrgLottery(s, b),
  campaign_block_usage: (s, b) => campaignBlockUsage(s, b),
  bin_campaign: (s, b) => binCampaign(s, b),
  restore_campaign: (s, b) => restoreCampaign(s, b),
  delete_draft_campaign: (s, b) => deleteDraftCampaign(s, b),
  list_binned_campaigns: (s) => listBinnedCampaigns(s),
  export_campaign_report: (s, b) => exportCampaignReport(s, b),

  check_ticket: (s, b) => checkTicket(s, b),
  check_tickets: (s, b) => checkTickets(s, b),
  record_sale: (s, b) => recordSale(s, b),
  checkout_status: (s, b) => checkoutStatus(s, b),
  public_payment_status: (s, b) => publicPaymentStatus(b),
  public_campaign_info: (s, b) => publicCampaignInfo(b),
  public_check_ticket: (s, b) => publicCheckTicket(b),
  public_check_tickets: (s, b) => publicCheckTickets(b),
  public_random_numbers: (s, b) => publicRandomNumbers(b),
  public_find_tickets: (s, b) => publicFindTickets(b),
  public_purchase: (s, b) => publicPurchase(b),
  log_link_shared: (s, b) => logLinkShared(s, b),
  sumup_check: (s) => sumupCheck(s),  sumup_webhook: (s, b) => sumupWebhook(b),
  undo_sale: (s, b) => undoSale(s, b),
  void_sale: (s, b) => voidSale(s, b),
  record_refund: (s, b) => recordRefund(s, b),
  cash_recon: (s, b) => cashRecon(s, b),
  dashboard_state: (s, b) => dashboardState(s, b),
  list_recent_payments: (s, b) => listRecentPayments(s, b),
  list_incomplete_payments: (s, b) => listIncompletePayments(s, b),
  resend_payment: (s, b) => resendPayment(s, b),
  update_link_contact: (s, b) => updateLinkContact(s, b),
  my_open_links: (s) => myOpenLinks(s),
  retention_flags: (s) => retentionFlags(s),
  anonymize_old_data: (s) => anonymizeOldData(s),
  seller_state: (s, b) => sellerState(s, b),
};

const READ_ONLY_PUBLIC = new Set(['public_campaign_info', 'public_check_ticket', 'public_check_tickets']);
const UNLIMITED_PUBLIC = new Set();   // no per-visitor ceiling: the draw page, which a whole hall on one wifi refreshes every few seconds

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  // Where SumUp should send payment notifications — this deployment's own address.
  // Use the address the request actually came to, so a draft preview sends buyers back to the
  // preview and the live site to the live site. Only our own Netlify addresses (or the site's
  // configured address) are trusted; anything else falls back to the configured address.
  const reqHost = String(event.headers['x-forwarded-host'] || event.headers.host || '').split(',')[0].trim().toLowerCase();
  const configuredHost = process.env.URL ? new URL(process.env.URL).host.toLowerCase() : '';
  baseUrl = (/^[a-z0-9.-]+$/.test(reqHost) && (reqHost.endsWith('.netlify.app') || reqHost === configuredHost))
    ? `https://${reqHost}` : (process.env.URL || `https://${reqHost}`);
  clientIp = scrambleIp(String(event.headers['x-nf-client-connection-ip'] || String(event.headers['x-forwarded-for'] || '').split(',')[0] || '').trim().slice(0, 64));
  const action = event.path.split('/').pop();
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON' }); }

  const session = body.session ? verifySession(body.session) : null;
  if (body.session && !session) return json(401, { error: 'Session expired, please log in again' });

  const fn = actions[action];
  if (!fn) return json(404, { error: `Unknown action: ${action}` });

  try {
    const isPublic = action.startsWith('public_');
    // Public pages: a generous per-visitor ceiling on requests (a whole church on one wifi
    // still fits), there to stop scraping and floods rather than real buyers.
    const limited = () => httpError(429, 'Too many requests from your connection — please wait a few minutes and try again.');
    // A logged-in request must still belong to an active account with the password the token was made for.
    if (session && !isPublic && action !== 'sumup_webhook') await assertSessionLive(session, { skipConsent: action === 'accept_consent' });
    let result;
    if (isPublic && UNLIMITED_PUBLIC.has(action)) {
      result = await fn(session, body);
    } else if (isPublic && READ_ONLY_PUBLIC.has(action)) {
      // Pure look-ups change nothing, so the flood check and the look-up run at the same time
      // (a flooder simply gets the 429 and the answer is thrown away) — saves a database round trip.
      const [hits, r] = await Promise.all([rateHit(`pub:req:${clientIp}`, PUBLIC_REQ_WINDOW_SECONDS), fn(session, body).then(v => ({ v }), e => ({ e }))]);
      if (hits > PUBLIC_REQ_MAX) throw limited();
      if (r.e) throw r.e;
      result = r.v;
    } else {
      if (isPublic && (await rateHit(`pub:req:${clientIp}`, PUBLIC_REQ_WINDOW_SECONDS)) > PUBLIC_REQ_MAX) throw limited();
      result = await fn(session, body);
    }
    if (!(isPublic && READ_ONLY_PUBLIC.has(action))) gwCache.clear();   // something may have changed: the parish page is built fresh next time
    return json(200, result);
  } catch (e) {
    return json(e.status || 500, e.code ? { error: e.message || 'Server error', code: e.code } : { error: e.message || 'Server error' });
  }
};

// ---------- Parish Gateway (Phase 1): one public page per organisation, at /go/<slug> ----------
// Everything below is additive. The page is OFF for every organisation until a SuperAdmin switches it on, and a campaign
// is only listed once somebody switches it on. The public side shows names, dates, places left and the organisation's
// own details — never a person, a payment, a ticket or a registration, and never a raffle's sales.
// It keeps its own "today" (in the organisation's time zone) instead of ukToday(), and its own opening test instead of
// campaignOpenState(), so nothing the rest of the app does can move.
const GATEWAY_ROLES = ['superadmin', 'admin', 'finance', 'priest', 'volunteer'];   // may change what is on the page
const GATEWAY_RESERVED_SLUGS = ['api', 'admin', 'go', 'assets', 'fonts'];
// All wording the public sees that comes from the server lives here, one object per kind of organisation.
const GATEWAY_WORDING = {
  church: { cta: { raffle: 'Buy tickets', event: 'Reserve a place', registration: 'Register' } },
};
const GATEWAY_VERTICAL = 'church';
const GATEWAY_SECTIONS = ['involved', 'registration'];
const gwSectionOf = (kind) => (kind === 'registration' ? 'registration' : 'involved');

// ----- time, in the organisation's own zone
function gwValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}
function gwToday(tz, at) { return (at || new Date()).toLocaleDateString('en-CA', { timeZone: tz }); }
function gwParts(ms, tz) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const g = (t) => Number(p.find(x => x.type === t).value);
  return { y: g('year'), mo: g('month'), d: g('day'), h: g('hour'), mi: g('minute'), s: g('second') };
}
function gwOffsetMs(ms, tz) { const t = gwParts(ms, tz); return Date.UTC(t.y, t.mo - 1, t.d, t.h, t.mi, t.s) - Math.floor(ms / 1000) * 1000; }
// '2026-11-03T18:30' typed in the organisation's zone → the exact moment (ISO, UTC); null if it isn't a real date and time
function gwLocalToIso(naive, tz) {
  const s = String(naive == null ? '' : naive).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  if (Number.isNaN(asUtc) || new Date(asUtc).toISOString().slice(0, 16) !== s) return null;
  if (+m[1] < 2020 || +m[1] > 2100) return null;
  let guess = asUtc - gwOffsetMs(asUtc, tz);
  guess = asUtc - gwOffsetMs(guess, tz);   // second pass settles the hour either side of a clock change
  return new Date(guess).toISOString();
}
function gwIsoToLocal(iso, tz) {
  if (!iso) return '';
  const t = gwParts(new Date(iso).getTime(), tz), p2 = (n) => String(n).padStart(2, '0');
  return `${t.y}-${p2(t.mo)}-${p2(t.d)}T${p2(t.h)}:${p2(t.mi)}`;
}
// draft / inactive / not_open / closed / open, judged on the organisation's own calendar day
function gwOpenState(c, today) {
  if (c.binned) return 'unavailable';
  if (c.is_draft) return 'draft';
  if (!c.active) return 'inactive';
  if (c.opens_on && today < c.opens_on) return 'not_open';
  if (c.closes_on && today > c.closes_on) return 'closed';
  return 'open';
}

// ----- checks on what an admin types (the browser is never trusted)
function gwText(v, max, what, { required } = {}) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (required && !s) throw httpError(400, `${what} can't be empty.`);
  if (s.length > max) throw httpError(400, `${what} is too long (${max} characters at most).`);
  return s;
}
// https only, a real host with a dot, no spaces. javascript:, data:, mailto:, http: and the rest are refused.
function gwUrl(v, what, { required } = {}) {
  const s = String(v == null ? '' : v).trim();
  if (!s) { if (required) throw httpError(400, `Add ${what}.`); return null; }
  const bad = () => httpError(400, `${what} must start with https:// and be a full web address.`);
  if (s.length > 2000 || /[\s\u0000-\u001f\u007f<>"']/.test(s) || !/^https:\/\//i.test(s)) throw bad();
  let u; try { u = new URL(s); } catch { throw bad(); }
  if (u.protocol !== 'https:' || !u.hostname.includes('.') || /^\.|\.$|\.\./.test(u.hostname) || u.username || u.password) throw bad();
  return u.href.length <= 2000 ? u.href : s;
}
function gwSlug(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(s)) throw httpError(400, 'The page address can use lowercase letters, numbers and hyphens, 3 to 40 characters.');
  if (GATEWAY_RESERVED_SLUGS.includes(s)) throw httpError(400, 'That address is reserved. Please choose another.');
  return s;
}

// ----- what the page lists
const gwByClose = (a, b) => String(a.closes_on || '9999-12-31').localeCompare(String(b.closes_on || '9999-12-31')) || String(a.name).localeCompare(String(b.name));
// Automatic: closing soonest. Custom: the stored order; anything not in it goes to the end (soonest first).
function gwSort(items, stored) {
  if (!stored) return items.slice().sort(gwByClose);
  const pos = new Map(stored.map((id, i) => [id, i]));
  return items.slice().sort((a, b) => ((pos.has(a.id) ? pos.get(a.id) : 1e9) - (pos.has(b.id) ? pos.get(b.id) : 1e9)) || gwByClose(a, b));
}
async function gwOnlineCampaignIds(ids) {   // campaigns that have online (digital) tickets
  if (!ids.length) return new Set();
  const { data } = await supabase.from('ticket_blocks').select('campaign_id').eq('type', 'digital').in('campaign_id', ids);
  return new Set((data || []).map(b => b.campaign_id));
}
async function gwOnlinePlacesTotal(campaign_id) {   // every online place a campaign has, taken or not
  const { count } = await supabase.from('tickets').select('id, ticket_blocks!inner(type)', { count: 'exact', head: true }).eq('campaign_id', campaign_id).eq('ticket_blocks.type', 'digital');
  return count || 0;
}
async function gwOrders(orgId) {
  const { data } = await supabase.from('gateway_order').select('section, item_ids').eq('org_id', orgId);
  const out = { involved: null, registration: null };
  for (const r of data || []) out[r.section] = r.item_ids || [];
  return out;
}

// ---- "Today in the Church": the day's feast or celebration, and where to read the Mass readings.
// The name of the day comes from the open General Roman Calendar data (calapi.inadiutorium.cz, which serves plain http only).
// The readings text is copyrighted, so it is never copied: the page links to Universalis, which publishes the readings as they are read
// at Mass in England and Wales. "About today" goes to Vatican News' Saint of the Day for that date. If the calendar service is
// unreachable the page still shows the two links, just without the name of the day; it never fails because of it.
const GW_LITURGY_URL = 'http://calapi.inadiutorium.cz/api/v0/en/calendars/general-en/';
const GW_READINGS_BASE = 'https://universalis.com/europe.england.westminster/';
const GW_SAINTS_BASE = 'https://www.vaticannews.va/en/saints/';
const GW_COLOURS = ['white', 'red', 'green', 'violet', 'rose', 'black'];
const GW_SEASONS = { ordinary: 'Ordinary Time', advent: 'Advent', christmas: 'Christmas', lent: 'Lent', easter: 'Easter' };
const GW_RANKS = { solemnity: 'Solemnity', feast: 'Feast', memorial: 'Memorial', 'optional memorial': 'Optional memorial', sunday: 'Sunday' };
const gwLiturgyCache = new Map();   // 'YYYY-MM-DD' -> { at, value }; a good answer is kept for hours, a failure only for two minutes
async function gwLiturgicalDay(date, fetchImpl) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const hit = gwLiturgyCache.get(date), nowMs = Date.now();
  if (hit && nowMs - hit.at < (hit.value ? 12 * 3600e3 : 120e3)) return hit.value;
  let value = null;
  try {
    const [y, m, d] = date.split('-').map(Number);
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 2000);
    let r; try { r = await (fetchImpl || fetch)(`${GW_LITURGY_URL}${y}/${m}/${d}`, { signal: ctl.signal, headers: { Accept: 'application/json' } }); } finally { clearTimeout(timer); }
    if (r && r.ok) {
      const j = await r.json(), c = Array.isArray(j.celebrations) ? j.celebrations[0] : null;
      if (j.date === date && c && typeof c.title === 'string' && c.title.trim() && c.title.length <= 160) {
        const rank = String(c.rank || '').toLowerCase();
        value = {
          title: c.title.trim(),
          rank: GW_RANKS[rank] || '',
          season: GW_SEASONS[String(j.season || '').toLowerCase()] || '',
          colour: GW_COLOURS.includes(String(c.colour || '').toLowerCase()) ? String(c.colour).toLowerCase() : null,
        };
      }
    }
  } catch { value = null; }
  if (gwLiturgyCache.size > 30) gwLiturgyCache.delete(gwLiturgyCache.keys().next().value);
  gwLiturgyCache.set(date, { at: nowMs, value });
  return value;
}
async function gwDaily(org, today) {
  if (org.gateway_daily === false) return null;
  const celebration = await gwLiturgicalDay(today);
  return {
    date: today, celebration,
    readings_url: `${GW_READINGS_BASE}${today.replace(/-/g, '')}/mass.htm`,
    about_url: `${GW_SAINTS_BASE}${today.slice(5, 7)}/${today.slice(8, 10)}.html`,
  };
}

// ---- the public page's data
const GATEWAY_PUBLIC_MAX = 240, GATEWAY_PUBLIC_WINDOW_SECONDS = 300;
// The parish page is looked at far more often than it changes, so its answer is kept for a short while (GATEWAY_CACHE_SECONDS, 30 by default; 0 switches this off).
// Any change made through the app empties it at once; another running copy of the server can be up to that many seconds behind.
const gwCache = new Map();   // slug -> { at, value }
async function publicGateway(b) {
  const s = String((b && b.slug) == null ? '' : b.slug).trim().toLowerCase();
  const ttl = Number(process.env.GATEWAY_CACHE_SECONDS === undefined ? 30 : process.env.GATEWAY_CACHE_SECONDS) * 1000;
  const hit = ttl > 0 ? gwCache.get(s) : null;
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await publicGatewayBuild(b);
  if (ttl > 0) { if (gwCache.size > 50) gwCache.clear(); gwCache.set(s, { at: Date.now(), value }); }
  return value;
}
async function publicGatewayBuild({ slug }) {
  const s = String(slug == null ? '' : slug).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(s)) throw httpError(404, 'This page is not available.');
  const [org, hits] = await Promise.all([
    supabase.from('organizations').select('id, name, display_name, address, contact_email, timezone, gateway_enabled, gateway_phone, gateway_hours, gateway_whatsapp, gateway_daily').eq('slug', s).maybeSingle().then(r => r.data),
    clientIp ? rateHit(`gw:${clientIp}`, GATEWAY_PUBLIC_WINDOW_SECONDS) : 0,
  ]);
  if (hits > GATEWAY_PUBLIC_MAX) throw httpError(429, 'Too many requests from your connection — please wait a few minutes and try again.');
  if (!org || !org.gateway_enabled) throw httpError(404, 'This page is not available.');
  const tz = gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London';
  const now = new Date(), today = gwToday(tz, now);
  const [linksRes, annsRes, campsRes, itemsRes, orders, daily, shopRow, listingsRow, candlesRow, donationRow, drawRes] = await Promise.all([
    supabase.from('gateway_links').select('position, label, sub, url').eq('org_id', org.id).order('position'),
    supabase.from('gateway_announcements').select('message, link_url, urgent, starts_at, ends_at, created_at').eq('org_id', org.id).lte('starts_at', now.toISOString()).order('created_at', { ascending: false }).limit(50),
    supabase.from('campaigns').select('id, name, kind, active, binned, is_draft, public_page_enabled, opens_on, closes_on, places, waiting_list, gateway_cta, draw_locked_at').eq('org_id', org.id).eq('listed_on_gateway', true).eq('binned', false),
    supabase.from('gateway_items').select('id, section, label, url, cta, starts_on, ends_on').eq('org_id', org.id).eq('listed', true),
    gwOrders(org.id),
    gwDaily(org, today),
    shopSettings(org.id),
    listingSettings(org.id),
    candleSettings(org.id),
    donationSettings(org.id),
    supabase.from('raffle_draws').select('campaign_id').eq('org_id', org.id).eq('published', true).limit(1),
  ]);
  const wording = GATEWAY_WORDING[GATEWAY_VERTICAL];
  const live = (annsRes.data || []).find(a => !a.ends_at || new Date(a.ends_at) > now);   // newest one that has started and not ended
  // Only a campaign with a working public page is listed: a registration form, or tickets sold online.
  const open = (campsRes.data || []).filter(c => c.public_page_enabled && !c.draw_locked_at && gwOpenState(c, today) === 'open');
  // Every campaign, and every question about it, is asked of the database at the same moment (one wait, not one after another).
  const built = await Promise.all(open.map(async (c) => {
    const isReg = c.kind === 'registration', isRaffle = c.kind === 'raffle';
    const [onlineIds, left, total, waiting] = await Promise.all([
      isReg ? null : gwOnlineCampaignIds([c.id]),
      isReg ? registrationPlacesLeft(c) : isRaffle ? null : onlinePlacesLeft(c.id),   // a raffle never shows how many are left, or sold
      isReg ? (c.places == null ? null : c.places) : isRaffle ? null : gwOnlinePlacesTotal(c.id),
      c.waiting_list && !isRaffle ? waitingCount(c.id) : 0,
    ]);
    if (!isReg && !onlineIds.has(c.id)) return null;   // tickets must be sold online for it to be listed
    const full = (left !== null && left === 0) || waiting > 0;   // somebody queuing means nobody jumps the queue
    return {
      section: gwSectionOf(c.kind),
      item: { id: c.id, source: 'campaign', name: c.name, closes_on: c.closes_on, opens_on: c.opens_on, places_left: left, places_total: total, full, waiting_list: !!c.waiting_list && !isRaffle,
        cta: c.gateway_cta || wording.cta[c.kind] || wording.cta.event,
        href: `${c.kind === 'registration' ? '/register.html' : '/buy.html'}?campaign_id=${c.id}` },
    };
  }));
  const campaigns = built.filter(Boolean);
  const manual = (itemsRes.data || []).filter(i => i.starts_on <= today && today <= i.ends_on).map(i => ({
    section: i.section,
    item: { id: i.id, source: 'manual', name: i.label, closes_on: i.ends_on, opens_on: i.starts_on, places_left: null, places_total: null, full: false, waiting_list: false, cta: i.cta || wording.cta[i.section === 'registration' ? 'registration' : 'event'] || 'Find out more', href: i.url },
  }));
  const sections = {};
  for (const sec of GATEWAY_SECTIONS) sections[sec] = gwSort([...campaigns, ...manual].filter(x => x.section === sec).map(x => x.item), orders[sec]);
  return {
    org: { name: org.display_name || org.name, address: org.address || null, contact_email: org.contact_email || null, timezone: tz, phone: org.gateway_phone || null, hours: org.gateway_hours || null, whatsapp: org.gateway_whatsapp || null },
    daily,
    draw: (drawRes.data || []).length ? { path: `/draw/${s}` } : null,   // the raffle draw page, once the office shows it
    candles: candlesRow && candlesRow.enabled && candleActiveAltars(candlesRow).length ? { path: `/candles/${s}` } : null,   // Light a Candle, only while it is open
    donate: donationRow && donationRow.enabled ? { path: `/donate/${s}`, position: Number(donationRow.door_position) || 1 } : null,   // "Make a Donation", the first door on the page, only while it is open
    listings: listingsRow && listingsRow.enabled ? { path: `/listings/${s}` } : null,   // the Listings shortcut, only while it is open
    shop: shopRow && shopRow.enabled ? { path: `/shop/${s}` } : null,   // the Repository: a shopping-bag shortcut on the page, only while it is open for orders
    links: (linksRes.data || []).map(l => ({ label: l.label, sub: l.sub || '', url: l.url })),
    announcement: live ? { message: live.message, link_url: live.link_url || null, urgent: !!live.urgent, ends_at: live.ends_at || null } : null,
    sections,
  };
}

// ---- the admin screen
async function gwOrg(session) {
  requireOrgRole(session, GATEWAY_ROLES);
  const { data: org } = await supabase.from('organizations').select('id, name, slug, gateway_enabled, timezone, display_name, gateway_phone, gateway_hours, gateway_whatsapp, gateway_daily').eq('id', session.org_id).maybeSingle();
  if (!org) throw httpError(404, 'Organisation not found');
  if (!gwValidTimezone(org.timezone)) org.timezone = 'Europe/London';
  return org;
}
function gwAnnouncementState(a, now) {
  if (!a) return 'off';
  if (new Date(a.starts_at) > now) return 'scheduled';
  if (a.ends_at && new Date(a.ends_at) <= now) return 'ended';
  return 'live';
}
async function gatewayGet(session) {
  const org = await gwOrg(session), tz = org.timezone, now = new Date(), today = gwToday(tz, now);
  const [linksRes, annsRes, campsRes, itemsRes, orders] = await Promise.all([
    supabase.from('gateway_links').select('position, label, sub, url').eq('org_id', org.id).order('position'),
    supabase.from('gateway_announcements').select('id, message, link_url, urgent, starts_at, ends_at, created_at').eq('org_id', org.id).order('created_at', { ascending: false }).limit(20),
    supabase.from('campaigns').select('id, name, kind, active, binned, is_draft, public_page_enabled, opens_on, closes_on, listed_on_gateway, gateway_cta, form_def').eq('org_id', org.id).eq('binned', false),
    supabase.from('gateway_items').select('id, section, label, url, cta, starts_on, ends_on, listed').eq('org_id', org.id),
    gwOrders(org.id),
  ]);
  const camps = (campsRes.data || []).filter(c => !shopIsHiddenCampaign(c));   // the Repository's hidden weekend campaigns are not on offer
  const online = await gwOnlineCampaignIds(camps.filter(c => c.kind !== 'registration').map(c => c.id));
  const rows = [
    ...camps.map(c => {
      const eligible = !!c.public_page_enabled && (c.kind === 'registration' || online.has(c.id));
      return { id: c.id, source: 'campaign', section: gwSectionOf(c.kind), kind: c.kind, name: c.name, opens_on: c.opens_on, closes_on: c.closes_on, listed: !!c.listed_on_gateway,
        state: gwOpenState(c, today), eligible, reason: eligible ? '' : (!c.public_page_enabled ? 'Its public page is switched off' : 'It has no online tickets'), cta: c.gateway_cta || '' };
    }),
    ...(itemsRes.data || []).map(i => ({ id: i.id, source: 'manual', section: i.section, kind: 'link', name: i.label, opens_on: i.starts_on, closes_on: i.ends_on, listed: !!i.listed, state: today < i.starts_on ? 'not_open' : today > i.ends_on ? 'closed' : 'open', eligible: true, reason: '', cta: i.cta || '', url: i.url })),
  ];
  const sections = {};
  for (const sec of GATEWAY_SECTIONS) sections[sec] = { mode: orders[sec] ? 'custom' : 'automatic', items: gwSort(rows.filter(r => r.section === sec), orders[sec]) };
  const anns = annsRes.data || [];
  const current = anns.find(a => gwAnnouncementState(a, now) === 'live') || anns.find(a => gwAnnouncementState(a, now) === 'scheduled') || anns[0] || null;
  const link = (n) => { const l = (linksRes.data || []).find(x => x.position === n); return { position: n, label: l ? l.label : '', sub: l ? l.sub : '', url: l ? l.url : '' }; };
  return {
    can_manage: isSuperLike(session.role),
    org: { name: org.name, slug: org.slug || '', enabled: !!org.gateway_enabled, timezone: tz, display_name: org.display_name || '', phone: org.gateway_phone || '', hours: org.gateway_hours || '', whatsapp: org.gateway_whatsapp || '', daily: org.gateway_daily !== false, page_path: org.slug ? `/go/${org.slug}` : null },
    links: [link(1), link(2), link(3)],
    announcement: current ? { message: current.message, link_url: current.link_url || '', urgent: !!current.urgent, starts_at: gwIsoToLocal(current.starts_at, tz), ends_at: gwIsoToLocal(current.ends_at, tz), state: gwAnnouncementState(current, now) } : null,
    sections, today, now_local: gwIsoToLocal(now.toISOString(), tz),
  };
}

async function gatewaySaveLinks(session, { links }) {
  const org = await gwOrg(session);
  if (!Array.isArray(links) || !links.length || links.length > 3) throw httpError(400, 'Nothing to save.');
  const clean = [], clear = [];
  for (const l of links) {
    const position = Number(l && l.position);
    if (![1, 2, 3].includes(position)) throw httpError(400, 'A link must be number 1, 2 or 3.');
    const label = gwText(l.label, 60, 'The title'), sub = gwText(l.sub, 60, 'The line underneath'), rawUrl = String(l.url == null ? '' : l.url).trim();
    if (!label && !rawUrl && !sub) { clear.push(position); continue; }   // an empty row removes that link
    if (!label) throw httpError(400, `Link ${position}: give it a title.`);
    let url; try { url = gwUrl(rawUrl, 'The web address', { required: true }); } catch (e) { throw httpError(400, `Link ${position}: ${e.message}`); }
    clean.push({ org_id: org.id, position, label, sub, url, updated_by: session.uid, updated_at: new Date().toISOString() });
  }
  if (clean.length) {
    const { error } = await supabase.from('gateway_links').upsert(clean, { onConflict: 'org_id,position' });
    if (error) throw httpError(400, error.message);
  }
  if (clear.length) await supabase.from('gateway_links').delete().eq('org_id', org.id).in('position', clear);
  return { ok: true };
}

async function gatewaySaveAnnouncement(session, b) {
  const org = await gwOrg(session), tz = org.timezone, now = new Date();
  const message = gwText(b.message, 200, 'The message', { required: true });
  const link_url = gwUrl(b.link_url, 'The link');
  const starts = b.starts_at ? gwLocalToIso(b.starts_at, tz) : now.toISOString();
  if (!starts) throw httpError(400, "The start isn't a valid date and time.");
  let ends = null;
  if (b.ends_at) { ends = gwLocalToIso(b.ends_at, tz); if (!ends) throw httpError(400, "The end isn't a valid date and time."); }
  if (ends && new Date(ends) <= new Date(starts)) throw httpError(400, "The end can't be before the start.");
  if (ends && new Date(ends) <= now) throw httpError(400, 'That end time has already passed.');
  const { error } = await supabase.from('gateway_announcements').insert({ org_id: org.id, message, link_url, urgent: !!b.urgent, starts_at: starts, ends_at: ends, created_by: session.uid });
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
// Takes the notice down: one that is showing ends now; one still waiting for its start is removed.
async function gatewayClearAnnouncement(session) {
  const org = await gwOrg(session), nowIso = new Date().toISOString();
  const { data } = await supabase.from('gateway_announcements').select('id, starts_at, ends_at').eq('org_id', org.id);
  const ended = [], waiting = [];
  for (const a of data || []) {
    if (a.ends_at && new Date(a.ends_at) <= new Date(nowIso)) continue;
    (new Date(a.starts_at) > new Date(nowIso) ? waiting : ended).push(a.id);
  }
  if (ended.length) await supabase.from('gateway_announcements').update({ ends_at: nowIso }).eq('org_id', org.id).in('id', ended);
  if (waiting.length) await supabase.from('gateway_announcements').delete().eq('org_id', org.id).in('id', waiting);
  return { ok: true, ended: ended.length, removed: waiting.length };
}

// ----- the order of each section
async function gwOrderRemove(orgId, id) {
  const { data } = await supabase.from('gateway_order').select('section, item_ids').eq('org_id', orgId);
  for (const r of data || []) {
    if ((r.item_ids || []).includes(id)) await supabase.from('gateway_order').update({ item_ids: r.item_ids.filter(x => x !== id), updated_at: new Date().toISOString() }).eq('org_id', orgId).eq('section', r.section);
  }
}
async function gwOrderPrepend(orgId, section, id) {   // only when that section has a custom order
  const { data } = await supabase.from('gateway_order').select('item_ids').eq('org_id', orgId).eq('section', section).maybeSingle();
  if (data) await supabase.from('gateway_order').update({ item_ids: [id, ...(data.item_ids || []).filter(x => x !== id)], updated_at: new Date().toISOString() }).eq('org_id', orgId).eq('section', section);
}
async function gatewaySetOrder(session, { section, ids }) {
  const org = await gwOrg(session);
  if (!GATEWAY_SECTIONS.includes(section)) throw httpError(400, 'Unknown section.');
  if (ids === null || ids === undefined) {   // back to automatic
    await supabase.from('gateway_order').delete().eq('org_id', org.id).eq('section', section);
    return { ok: true, mode: 'automatic' };
  }
  if (!Array.isArray(ids) || ids.length > 200 || ids.some(x => typeof x !== 'string' || x.length > 64) || new Set(ids).size !== ids.length) throw httpError(400, 'That order is not valid.');
  const [{ data: camps }, { data: items }] = await Promise.all([
    supabase.from('campaigns').select('id, kind').eq('org_id', org.id).eq('binned', false),
    supabase.from('gateway_items').select('id').eq('org_id', org.id).eq('section', section),
  ]);
  const valid = new Set([...(camps || []).filter(c => gwSectionOf(c.kind) === section).map(c => c.id), ...(items || []).map(i => i.id)]);
  if (ids.some(id => !valid.has(id))) throw httpError(400, 'That order includes something that is not in this section.');   // never moves an item between sections, never reaches another organisation
  const { error } = await supabase.from('gateway_order').upsert({ org_id: org.id, section, item_ids: ids, updated_at: new Date().toISOString() }, { onConflict: 'org_id,section' });
  if (error) throw httpError(400, error.message);
  return { ok: true, mode: 'custom' };
}

// ----- items added by hand
async function gatewayItemSave(session, b) {
  const org = await gwOrg(session);
  if (!GATEWAY_SECTIONS.includes(b.section)) throw httpError(400, 'Choose where it should appear.');
  const row = {
    section: b.section,
    label: gwText(b.label, 60, 'The name', { required: true }),
    url: gwUrl(b.url, 'The web address', { required: true }),
    cta: gwText(b.cta, 24, 'The button words') || null,
    starts_on: cleanDate(b.starts_on, 'The start date', { required: true }),
    ends_on: cleanDate(b.ends_on, 'The end date', { required: true }),
  };
  if (row.ends_on < row.starts_on) throw httpError(400, 'The end date is before the start date.');
  if (b.id) {
    const { data: old } = await supabase.from('gateway_items').select('id, section').eq('id', b.id).eq('org_id', org.id).maybeSingle();
    if (!old) throw httpError(404, 'Item not found');
    const { error } = await supabase.from('gateway_items').update(row).eq('id', old.id).eq('org_id', org.id);
    if (error) throw httpError(400, error.message);
    if (old.section !== row.section) { await gwOrderRemove(org.id, old.id); await gwOrderPrepend(org.id, row.section, old.id); }
    return { ok: true, id: old.id };
  }
  const { data, error } = await supabase.from('gateway_items').insert({ ...row, org_id: org.id, listed: true, created_by: session.uid }).select('id').single();
  if (error) throw httpError(400, error.message);
  await gwOrderPrepend(org.id, row.section, data.id);   // a new item lands at the top of a custom order
  return { ok: true, id: data.id };
}
async function gatewayItemDelete(session, { id }) {
  const org = await gwOrg(session);
  const { data: old } = await supabase.from('gateway_items').select('id').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!old) throw httpError(404, 'Item not found');
  await supabase.from('gateway_items').delete().eq('id', old.id).eq('org_id', org.id);
  await gwOrderRemove(org.id, old.id);
  return { ok: true };
}
// "On the page" for a manual item
async function gatewayItemSetListed(session, { id, listed }) {
  const org = await gwOrg(session);
  const { data: old } = await supabase.from('gateway_items').select('id').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!old) throw httpError(404, 'Item not found');
  await supabase.from('gateway_items').update({ listed: !!listed }).eq('id', old.id).eq('org_id', org.id);
  return { ok: true };
}
// "On the page" for a campaign. Only a campaign with a working public page can be put on.
async function campaignSetListed(session, { campaign_id, listed, cta }) {
  const org = await gwOrg(session);
  const { data: c } = await supabase.from('campaigns').select('id, kind, org_id, public_page_enabled, binned').eq('id', campaign_id).maybeSingle();
  if (!c || c.org_id !== org.id || c.binned) throw httpError(404, 'Campaign not found');
  const patch = { listed_on_gateway: !!listed };
  if (cta !== undefined) patch.gateway_cta = gwText(cta, 24, 'The button words') || null;
  if (listed) {
    const ok = c.public_page_enabled && (c.kind === 'registration' || (await gwOnlineCampaignIds([c.id])).has(c.id));
    if (!ok) throw httpError(400, c.public_page_enabled ? 'This campaign has no online tickets, so it has no page to link to.' : 'This campaign has no public page to link to. Switch its public page on first.');
  }
  const { error } = await supabase.from('campaigns').update(patch).eq('id', c.id).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// ----- the organisation's own details on the page
// The WhatsApp channel link: only a real channel address (https://whatsapp.com/channel/<code>) is accepted, so nothing else can be put on the button.
function gwWhatsapp(v) {
  const s = gwUrl(v, 'The WhatsApp channel link');
  if (!s) return null;
  const u = new URL(s);
  if (!/^(www\.)?whatsapp\.com$/i.test(u.hostname) || !/^\/channel\/[A-Za-z0-9_-]{8,64}\/?$/.test(u.pathname)) {
    throw httpError(400, 'Paste the channel link from WhatsApp. It looks like https://whatsapp.com/channel/… (open your channel, tap its name, then “Share” or “Copy link”).');
  }
  return `https://whatsapp.com${u.pathname.replace(/\/$/, '')}`;   // no query or tracking parts
}
async function gatewaySetDetails(session, { phone, hours, whatsapp, daily }) {
  const org = await gwOrg(session);
  const patch = { gateway_phone: gwText(phone, 40, 'The phone number') || null, gateway_hours: gwText(hours, 120, 'The office hours') || null };
  if (whatsapp !== undefined) patch.gateway_whatsapp = gwWhatsapp(whatsapp);   // left out = unchanged (an older screen never wipes it)
  if (daily !== undefined) patch.gateway_daily = !!daily;
  const { error } = await supabase.from('organizations').update(patch).eq('id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
// SuperAdmin only: the page address and the name shown on it. Changing an address that is already in use needs confirm: true,
// because every printed code or short link that points to the old one stops working until it is re-pointed.
async function gatewaySetAddress(session, b) {
  requireOrgRole(session, ['superadmin']);
  const org = await gwOrg(session), patch = {};
  if (b.slug !== undefined) {
    const slug = gwSlug(b.slug);
    if (org.slug && org.slug !== slug && !b.confirm) throw Object.assign(httpError(409, `Changing the address stops "/go/${org.slug}" working. Any short link or QR code pointing to it must be re-pointed. Confirm to continue.`), { code: 'confirm_slug_change' });
    patch.slug = slug;
  }
  if (b.display_name !== undefined) patch.display_name = gwText(b.display_name, 80, 'The name') || null;
  if (b.timezone !== undefined) { if (!gwValidTimezone(b.timezone)) throw httpError(400, "That isn't a time zone the page knows (for example Europe/London)."); patch.timezone = b.timezone; }
  if (!Object.keys(patch).length) throw httpError(400, 'Nothing to change.');
  const { error } = await supabase.from('organizations').update(patch).eq('id', org.id);
  if (error) throw httpError(error.code === '23505' ? 409 : 400, error.code === '23505' ? 'That address is already used by another organisation.' : error.message);
  return { ok: true, page_path: `/go/${patch.slug || org.slug}` };
}
async function gatewaySetEnabled(session, { enabled }) {
  requireOrgRole(session, ['superadmin']);
  const org = await gwOrg(session);
  if (enabled && !org.slug) throw httpError(400, 'Give the page an address first.');
  const { error } = await supabase.from('organizations').update({ gateway_enabled: !!enabled }).eq('id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true, enabled: !!enabled };
}

Object.assign(actions, {
  public_gateway: (s, b) => publicGateway(b),
  gateway_get: (s) => gatewayGet(s),
  gateway_save_links: (s, b) => gatewaySaveLinks(s, b),
  gateway_save_announcement: (s, b) => gatewaySaveAnnouncement(s, b),
  gateway_clear_announcement: (s) => gatewayClearAnnouncement(s),
  gateway_item_save: (s, b) => gatewayItemSave(s, b),
  gateway_item_delete: (s, b) => gatewayItemDelete(s, b),
  gateway_item_set_listed: (s, b) => gatewayItemSetListed(s, b),
  gateway_set_order: (s, b) => gatewaySetOrder(s, b),
  campaign_set_listed: (s, b) => campaignSetListed(s, b),
  gateway_set_details: (s, b) => gatewaySetDetails(s, b),
  gateway_set_address: (s, b) => gatewaySetAddress(s, b),
  gateway_set_enabled: (s, b) => gatewaySetEnabled(s, b),
});
READ_ONLY_PUBLIC.add('public_gateway');   // a pure look-up, so the flood check runs alongside it

// The page's data may be reused briefly by the network between visits; it carries no cookies and no personal data.
const baseHandler = exports.handler;
exports.handler = async (event) => {
  const res = await baseHandler(event);
  if (res && res.statusCode === 200 && ['public_shop', 'public_listings'].includes(String(event.path || '').split('/').pop())) {   // the shop window may be reused for half a minute; the order itself always checks the live stock
    res.headers = { ...res.headers, 'Cache-Control': 'public, max-age=30, stale-while-revalidate=120' };
  }
  if (res && res.statusCode === 200 && String(event.path || '').split('/').pop() === 'public_gateway') {
    res.headers = { ...res.headers, 'Cache-Control': 'public, max-age=60, stale-while-revalidate=300' };
  }
  return res;
};

Object.assign(actions, { payment_attention_done: (s, b) => paymentAttentionDone(s, b) });

// ---------- Books check, and the check against SumUp ----------
// The old "integrity check" only confirmed that unsold + paid + held added up to the total, which is always true, so it stayed green
// while one pair of tickets was paid for twice. This one tests what actually has to be true: every payment that says it is paid
// holds the tickets it was for, no ticket is paid for twice, a ticket and its payment agree, every card payment has its SumUp
// code, nothing has been waiting for a card for hours, and what was paid matches what the tickets cost. A payment an Admin has
// marked "Sorted" is not counted again.
const LEDGER_PENDING_HOURS = 2;
async function ledgerCheck(session, { campaign_id } = {}) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const { data: orgCampaigns } = await supabase.from('campaigns').select('id, name').eq('org_id', session.org_id).eq('binned', false);
  const ids = (orgCampaigns || []).map(c => c.id);
  if (campaign_id && !ids.includes(campaign_id)) throw httpError(404, 'Campaign not found');
  const scoped = campaign_id ? [campaign_id] : ids;
  if (!scoped.length) return { ok: true, problems: [], checked: { payments: 0, tickets: 0 } };
  const nameOf = Object.fromEntries((orgCampaigns || []).map(c => [c.id, c.name]));
  const [payments, sold, tiersRes, blocksRes, regsRes, unsoldRes, shopOrdersRes, listingsRes, candlesRes, donationsRes] = await Promise.all([
    fetchAll(() => supabase.from('payments').select('id, campaign_id, method, status, amount, ticket_snapshot, sumup_transaction_code, created_at, attention_done_at').in('campaign_id', scoped).order('id')),
    fetchAll(() => supabase.from('tickets').select('id, campaign_id, block_id, ticket_number, status, payment_id').in('campaign_id', scoped).neq('status', 'unsold').order('id')),
    supabase.from('tiers').select('id, price').in('campaign_id', scoped),
    supabase.from('ticket_blocks').select('id, number_prefix').in('campaign_id', scoped),
    supabase.from('registrations').select('payment_id').not('payment_id', 'is', null).in('campaign_id', scoped),
    supabase.from('tickets').select('id', { count: 'exact', head: true }).in('campaign_id', scoped).eq('status', 'unsold').not('payment_id', 'is', null),
    supabase.from('repository_orders').select('payment_id').not('payment_id', 'is', null).eq('org_id', session.org_id),
    supabase.from('listings').select('payment_id').not('payment_id', 'is', null).eq('org_id', session.org_id),
    supabase.from('candle_requests').select('payment_id').not('payment_id', 'is', null).eq('org_id', session.org_id),
    supabase.from('donations').select('payment_id').not('payment_id', 'is', null).eq('org_id', session.org_id),
  ]);
  const price = Object.fromEntries((tiersRes.data || []).map(t => [t.id, Number(t.price)]));
  const prefix = Object.fromEntries((blocksRes.data || []).map(b => [b.id, b.number_prefix || '']));
  const regPay = new Set([...(regsRes.data || []), ...(shopOrdersRes.data || []), ...(listingsRes.data || []), ...(candlesRes.data || []), ...(donationsRes.data || [])].map(r => r.payment_id));   // payments for a registration or a Repository order hold no tickets, on purpose
  const byId = new Map(payments.map(p => [p.id, p]));
  const live = new Map();
  for (const t of sold) if (t.payment_id) { if (!live.has(t.payment_id)) live.set(t.payment_id, []); live.get(t.payment_id).push(t); }
  const snapOf = (p) => (Array.isArray(p.ticket_snapshot) ? p.ticket_snapshot : []);
  const numLabel = (s) => `${prefix[s.block_id] || ''}${s.ticket_number}`;
  const gbp = (n) => `£${Number(n).toFixed(2)}`;
  const problems = [];
  const add = (code, message, payment_id) => problems.push({ code, message, payment_id: payment_id || null });
  const few = (arr, n = 4) => arr.slice(0, n).join('; ') + (arr.length > n ? `; and ${arr.length - n} more` : '');

  // 1. paid, but it does not hold the tickets it was for
  for (const p of payments) {
    if (p.status !== 'paid' || regPay.has(p.id) || p.attention_done_at) continue;
    const snap = snapOf(p), held = (live.get(p.id) || []).length;
    if (snap.length && held < snap.length) add('paid_without_tickets', `${nameOf[p.campaign_id]}: ${gbp(p.amount)} paid${p.sumup_transaction_code ? ` (${p.sumup_transaction_code})` : ''} but it holds only ${held} of its ${snap.length} tickets (${snap.map(numLabel).join(', ')}).`, p.id);
  }
  // 2. the same ticket paid for by two payments
  const owners = new Map();   // "campaign:number" -> paid payments whose snapshot names it
  for (const p of payments) {
    if (p.status !== 'paid' || regPay.has(p.id)) continue;
    for (const s of snapOf(p)) { const k = `${p.campaign_id}:${s.ticket_number}`; if (!owners.has(k)) owners.set(k, []); owners.get(k).push({ p, s }); }
  }
  const groups = new Map();
  for (const [, list] of owners) {
    const ps = [...new Set(list.map(x => x.p.id))];
    if (ps.length < 2 || list.some(x => x.p.attention_done_at)) continue;
    const key = ps.slice().sort().join('+');
    if (!groups.has(key)) groups.set(key, { ps: list.map(x => x.p).filter((p, i, a) => a.findIndex(q => q.id === p.id) === i), nums: [] });
    groups.get(key).nums.push(numLabel(list[0].s));
  }
  for (const g of groups.values()) {
    const lacking = g.ps.find(p => (live.get(p.id) || []).length < snapOf(p).length) || g.ps[0];   // the one that has lost its tickets, so one press of "dealt with" clears both messages
    add('ticket_sold_twice', `${nameOf[g.ps[0].campaign_id]}: ${g.nums.join(', ')} ${g.nums.length > 1 ? 'are' : 'is'} recorded as paid for by ${g.ps.length} different payments (${g.ps.map(p => gbp(p.amount)).join(' and ')}).`, lacking.id);
  }
  // 3. a ticket and its payment disagree
  const a1 = [], a2 = [], a3 = [];
  for (const t of sold) {
    const label = `${nameOf[t.campaign_id]} ${prefix[t.block_id] || ''}${t.ticket_number}`;
    if (!t.payment_id) { a1.push(label); continue; }
    const p = byId.get(t.payment_id);
    if (!p) { a1.push(label); continue; }
    if (t.status === 'paid' && p.status !== 'paid') a2.push(`${label} (payment is ${p.status})`);
    if (t.status === 'held' && p.status === 'void') a2.push(`${label} (payment is void)`);
    if (t.status !== 'paid' && p.status === 'paid' && !regPay.has(p.id)) a3.push(`${label} (is ${t.status})`);
  }
  if (a1.length) add('ticket_without_payment', `${a1.length} ticket${a1.length > 1 ? 's' : ''} sold or held with no payment behind ${a1.length > 1 ? 'them' : 'it'}: ${few(a1)}.`);
  if (a2.length) add('ticket_paid_payment_not', `${a2.length} ticket${a2.length > 1 ? 's are' : ' is'} marked sold but ${a2.length > 1 ? 'their payments are' : 'its payment is'} not paid: ${few(a2)}.`);
  if (a3.length) add('payment_paid_ticket_not', `${a3.length} ticket${a3.length > 1 ? 's' : ''} still not marked paid although the payment was: ${few(a3)}.`);
  if ((unsoldRes.count || 0) > 0) add('unsold_with_payment', `${unsoldRes.count} unsold ticket${unsoldRes.count > 1 ? 's' : ''} still point${unsoldRes.count > 1 ? '' : 's'} at a payment.`);
  // 4. a card payment with no SumUp code; 5. waiting for a card for hours; 6. the amount does not match the tickets
  const noCode = payments.filter(p => p.method === 'link' && p.status === 'paid' && !p.sumup_transaction_code && !p.attention_done_at && !regPay.has(p.id));
  if (noCode.length) add('paid_without_code', `${noCode.length} card payment${noCode.length > 1 ? 's are' : ' is'} marked paid with no SumUp transaction code: ${few(noCode.map(p => `${nameOf[p.campaign_id]} ${gbp(p.amount)} on ${String(p.created_at).slice(0, 10)}`))}.`, noCode[0].id);
  const stuck = payments.filter(p => p.method === 'link' && p.status === 'pending' && Date.now() - Date.parse(p.created_at) > LEDGER_PENDING_HOURS * 3600000);
  if (stuck.length) add('pending_too_long', `${stuck.length} card payment${stuck.length > 1 ? 's have' : ' has'} been waiting for payment for more than ${LEDGER_PENDING_HOURS} hours: ${few(stuck.map(p => `${nameOf[p.campaign_id]} ${gbp(p.amount)}`))}.`, stuck[0].id);
  const wrong = [];
  for (const p of payments) {
    const snap = snapOf(p);
    if (p.status !== 'paid' || !snap.length || p.attention_done_at || regPay.has(p.id) || snap.some(s => price[s.tier_id] === undefined)) continue;
    const expected = snap.reduce((sum, s) => sum + price[s.tier_id], 0);
    if (Math.abs(expected - Number(p.amount)) > 0.005) wrong.push(`${nameOf[p.campaign_id]}: paid ${gbp(p.amount)} for tickets that cost ${gbp(expected)}`);
  }
  if (wrong.length) add('amount_mismatch', `${wrong.length} payment${wrong.length > 1 ? 's do' : ' does'} not match the price of ${wrong.length > 1 ? 'their' : 'its'} tickets: ${few(wrong)}.`);
  return { ok: problems.length === 0, problems, checked: { payments: payments.length, tickets: sold.length } };
}

// Check what SumUp says it took against what we have. The Admin saves SumUp's own list of transactions (Reports → export as a CSV) and
// pastes or opens it here. It reads every SumUp transaction code (they look like TAAA6RM3KPB) from the file, whatever its columns, and
// compares them with the codes on our payments. Nothing from the file is kept.
const SUMUP_CODE_RE = /\bT(?=[A-Z0-9]{0,9}[0-9])[A-Z0-9]{10}\b/g;
const maskLine = (line) => String(line).replace(/[^\s,;"]+@[^\s,;"]+/g, '…').replace(/\d{6,}/g, '…').replace(/\s+/g, ' ').trim().slice(0, 160);
async function sumupReconcile(session, { text, from } = {}) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) throw httpError(400, "That file looks empty. Export SumUp's transactions as a CSV and open that file.");
  if (raw.length > 3000000) throw httpError(400, 'That file is too large (3 MB at most). Export a shorter date range.');
  const fromDay = from ? cleanDate(from, 'The start date') : null;
  const seen = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const found = line.match(SUMUP_CODE_RE);
    if (found) for (const code of found) if (!seen.has(code)) seen.set(code, line);
  }
  if (!seen.size) throw httpError(400, "I couldn't find any SumUp transaction codes in that file (they look like TAAA6RM3KPB). Is it SumUp's transaction export, saved as a CSV?");
  const { data: orgCampaigns } = await supabase.from('campaigns').select('id, name').eq('org_id', session.org_id);
  const ids = (orgCampaigns || []).map(c => c.id), nameOf = Object.fromEntries((orgCampaigns || []).map(c => [c.id, c.name]));
  const { data: ours } = ids.length ? await supabase.from('payments').select('id, campaign_id, method, status, amount, created_at, sumup_transaction_code').in('campaign_id', ids).not('sumup_transaction_code', 'is', null) : { data: [] };
  const byCode = new Map((ours || []).map(p => [p.sumup_transaction_code, p]));
  const names = (orgCampaigns || []).map(c => String(c.name).toLowerCase());
  const looksOnline = (line) => { const l = line.toLowerCase(); return /\btickets?\b|registration|— /.test(l) || names.some(n => n && l.includes(n)); };
  const matched = [], notRecorded = [], otherTakings = [], recordedAsNotPaid = [];
  for (const [code, line] of seen) {
    const p = byCode.get(code);
    if (p) { if (p.status === 'paid') matched.push(code); else recordedAsNotPaid.push({ code, campaign: nameOf[p.campaign_id], amount: Number(p.amount), status: p.status, line: maskLine(line) }); }
    else if (looksOnline(line)) notRecorded.push({ code, line: maskLine(line) });
    else otherTakings.push({ code, line: maskLine(line) });
  }
  // paid card payments of ours that SumUp's list does not show (only for dates the list covers)
  const { data: paidLinks } = ids.length ? await supabase.from('payments').select('id, campaign_id, amount, created_at, sumup_transaction_code').in('campaign_id', ids).eq('method', 'link').eq('status', 'paid') : { data: [] };
  const notInSumup = (paidLinks || []).filter(p => p.sumup_transaction_code && !seen.has(p.sumup_transaction_code) && (!fromDay || String(p.created_at).slice(0, 10) >= fromDay))
    .map(p => ({ code: p.sumup_transaction_code, campaign: nameOf[p.campaign_id], amount: Number(p.amount), created_at: p.created_at }));
  const cap = (a) => a.slice(0, 200);
  return {
    sumup_codes: seen.size, matched: matched.length,
    not_recorded: cap(notRecorded), recorded_as_not_paid: cap(recordedAsNotPaid), not_in_sumup: cap(notInSumup), other_takings: otherTakings.length,
    ok: !notRecorded.length && !recordedAsNotPaid.length && !notInSumup.length,
  };
}

Object.assign(actions, {
  ledger_check: (s, b) => ledgerCheck(s, b),
  sumup_reconcile: (s, b) => sumupReconcile(s, b),
});

// ---------- The Repository (parish shop) online ----------
// A parishioner picks items on /shop/<address>, chooses which weekend Mass to collect at, and pays by card on the page. Orders close at a
// cut-off each week (Wednesday midnight by default): an order made after it is for the following weekend. The office reads the orders
// (grouped by weekend and Mass), the repository manager makes up each one under its reference, and ticks it prepared and collected.
//  * The items are the parish's own list (brought across once from SumUp's item export, then kept here); stock is optional per item.
//  * Payment is exactly the existing SumUp card payment: a row in `payments`, the same notification, the same sweep, refunds, books check.
//    Each collection weekend has one hidden campaign (kind registration, form_def.shop) only so that payment has somewhere to sit and its
//    personal details are cleared by the normal retention job. It never appears in any list of campaigns or forms.
//  * Name and contact are kept on the payment only, never on the order.
const SHOP_ROLES = ['superadmin', 'admin', 'finance', 'priest'];
const SHOP_DESK_ROLES = [...SHOP_ROLES, 'volunteer'];   // a Volunteer sees the orders and marks them prepared or collected - nothing else here
const SHOP_MAX_LINES = 40, SHOP_MAX_QTY = 20, SHOP_MAX_TOTAL = 500, SHOP_WEEKENDS_OFFERED = 2, SHOP_MAX_SLOTS = 8, SHOP_MAX_IMPORT_ROWS = 1000;
const shopRef = (n) => `REP-${String(n).padStart(3, '0')}`;
const shopAddDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const shopWeekdayOf = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();
const shopDayLabel = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const shopTimeLabel = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h >= 12 ? 'pm' : 'am'}`; };
const SHOP_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const shopSaturdayOf = (iso) => (shopWeekdayOf(iso) === 0 ? shopAddDays(iso, -1) : shopAddDays(iso, 6 - shopWeekdayOf(iso)));   // the Saturday of the collection weekend

async function shopSettings(orgId, { create } = {}) {
  let { data } = await supabase.from('repository_settings').select('*').eq('org_id', orgId).maybeSingle();
  if (!data && create) {
    await supabase.from('repository_settings').upsert({ org_id: orgId }, { onConflict: 'org_id' });
    ({ data } = await supabase.from('repository_settings').select('*').eq('org_id', orgId).maybeSingle());
  }
  return data || { org_id: orgId, enabled: false, slots: [], cutoff_weekday: 3, cutoff_time: '23:59', intro_text: null, next_ref: 1 };
}
const shopCutoffText = (s) => `Order by ${SHOP_WEEKDAYS[s.cutoff_weekday]} ${s.cutoff_time === '23:59' ? 'midnight' : shopTimeLabel(s.cutoff_time)} to collect this weekend. Later orders are for the following weekend.`;

// The collection choices on offer right now: the next weekends whose cut-off has not passed, each with the parish's Masses on that weekend.
function shopOptions(settings, tz, now) {
  const slots = (settings.slots || []).slice().sort((a, b) => (b.weekday === 6) - (a.weekday === 6) || String(a.time).localeCompare(String(b.time)));
  if (!slots.length) return [];
  const today = gwToday(tz, now);
  const toSat = (6 - shopWeekdayOf(today) + 7) % 7;
  const back = (6 - settings.cutoff_weekday + 7) % 7;   // days from the cut-off day to that weekend's Saturday
  const out = [];
  let found = 0;
  for (let w = 0; w < 8 && found < SHOP_WEEKENDS_OFFERED; w++) {
    const sat = shopAddDays(today, toSat + 7 * w);
    const closesIso = gwLocalToIso(`${shopAddDays(sat, -back)}T${settings.cutoff_time}`, tz);
    if (!closesIso || new Date(closesIso) <= now) continue;
    found++;
    for (const s of slots) {
      const date = s.weekday === 6 ? sat : shopAddDays(sat, 1);
      out.push({ key: `${date}|${s.id}`, date, slot_id: s.id, weekend: sat, closes_at: closesIso, label: `${shopDayLabel(date)}, ${shopTimeLabel(s.time)} — ${s.label}` });
    }
  }
  return out;
}

function shopCleanSlots(v) {
  if (!Array.isArray(v)) throw httpError(400, 'The Mass times are missing.');
  if (v.length > SHOP_MAX_SLOTS) throw httpError(400, `Add up to ${SHOP_MAX_SLOTS} Mass times.`);
  const seen = new Set(), out = [];
  for (const s of v) {
    const label = gwText(s && s.label, 60, 'The Mass name', { required: true });
    const weekday = Number(s && s.weekday);
    if (weekday !== 6 && weekday !== 0) throw httpError(400, 'Each Mass must be on a Saturday or a Sunday.');
    const time = String((s && s.time) || '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw httpError(400, 'Give each Mass a time, like 18:00.');
    let id = String((s && s.id) || '').trim();
    if (!/^[a-z0-9]{2,12}$/.test(id) || seen.has(id)) id = 's' + crypto.randomBytes(3).toString('hex');
    seen.add(id);
    out.push({ id, label, weekday, time });
  }
  return out;
}

// One hidden campaign per collection weekend: the home for that weekend's payments, and the date its personal details are cleared by.
async function shopWeekendCampaign(orgId, weekend) {
  const find = async () => { const { data } = await supabase.from('repository_weekends').select('campaign_id').eq('org_id', orgId).eq('weekend', weekend).maybeSingle(); return data ? data.campaign_id : null; };
  const have = await find();
  if (have) return have;
  const { data: c, error } = await supabase.from('campaigns').insert({
    org_id: orgId, name: `Repository, weekend of ${shopDayLabel(weekend).replace(/^\w+ /, '')}`, kind: 'registration', age_restricted: false, public_only: false, public_page_enabled: false,
    active: true, is_draft: false, listed_on_gateway: false, keep_until: shopAddDays(weekend, 31), form_def: { shop: true, weekend },
  }).select().single();
  if (error || !c) throw httpError(500, 'Could not start your order — please try again.');
  const { error: linkErr } = await supabase.from('repository_weekends').insert({ org_id: orgId, weekend, campaign_id: c.id });
  if (linkErr) {   // somebody else made this weekend's campaign a moment ago: use theirs
    await supabase.from('campaigns').delete().eq('id', c.id);
    const again = await find();
    if (again) return again;
    throw httpError(500, 'Could not start your order — please try again.');
  }
  return c.id;
}
const shopIsHiddenCampaign = (c) => !!(c && c.form_def && (c.form_def.shop || c.form_def.listings || c.form_def.candles || c.form_def.donations));   // the Repository's weekend campaigns, the Listings months, the Candles months and the Donations months

// ----- the public side
async function shopOrgBySlug(slug) {
  const s = String(slug == null ? '' : slug).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(s)) throw httpError(404, 'This page is not available.');
  const { data: org } = await supabase.from('organizations').select('id, name, display_name, timezone, slug, privacy_url').eq('slug', s).maybeSingle();
  if (!org) throw httpError(404, 'This page is not available.');
  const settings = await shopSettings(org.id);
  if (!settings.enabled) throw httpError(404, 'The repository is not taking online orders right now.');
  return { org, settings, tz: gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London' };
}
async function publicShop({ slug }) {
  const { org, settings, tz } = await shopOrgBySlug(slug);
  const now = new Date(), today = gwToday(tz, now);
  const [{ data: items }, units] = await Promise.all([
    supabase.from('repository_items').select('id, name, description, category, price, stock, sort, featured, added_at, image_path, hearts').eq('org_id', org.id).eq('available', true),
    shopPopularity(org.id, now),
  ]);
  const newSince = new Date(now.getTime() - 14 * 864e5).toISOString();
  const oldest = (items || []).reduce((m, i) => (i.added_at && (!m || i.added_at < m) ? i.added_at : m), null);
  const hasOlder = !!oldest && oldest < newSince;   // the very first import is not "new": only items that arrive in a later sync are
  const scored = (items || []).map(i => {
    const out = i.stock === 0, season = shopSeason(i.category, today), pop = units.get(i.id) || 0, isNew = hasOlder && !!i.added_at && i.added_at >= newSince;
    return { i, out, season, pop, isNew, score: (out ? -100 : 0) + (i.featured ? 6 : 0) + (season ? season.boost : 0) + Math.log2(1 + pop) * 3 + heartBoost(i.hearts) + (isNew ? 1 : 0) };
  });
  const catSeason = new Map();   // a category is "in season" if any rule matches it today
  for (const s of scored) if (s.season && !catSeason.has(s.i.category || '')) catSeason.set(s.i.category || '', s.season);
  const catCount = new Map();
  for (const s of scored) catCount.set(s.i.category || '', (catCount.get(s.i.category || '') || 0) + 1);
  const cats = [...catCount.keys()].sort((a, b) => ((catSeason.get(b) ? catSeason.get(b).boost : 0) - (catSeason.get(a) ? catSeason.get(a).boost : 0)) || (a === '') - (b === '') || a.localeCompare(b));
  const catRank = new Map(cats.map((c, n) => [c, n]));
  scored.sort((a, b) => (catRank.get(a.i.category || '') - catRank.get(b.i.category || '')) || (b.score - a.score) || (a.i.sort - b.i.sort) || String(a.i.name).localeCompare(String(b.i.name)));
  const live = scored.filter(s => !s.out);
  const top = (list, n) => list.slice(0, n).map(s => s.i.id);
  const byScore = (list) => list.slice().sort((a, b) => b.score - a.score || String(a.i.name).localeCompare(String(b.i.name)));
  const seasonLabel = [...catSeason.values()].sort((a, b) => b.boost - a.boost)[0];
  const shelves = [
    { key: 'picks', title: 'Our picks', ids: top(byScore(live.filter(s => s.i.featured)), 10) },
    { key: 'season', title: seasonLabel ? `In season: ${seasonLabel.label}` : 'In season', ids: top(byScore(live.filter(s => s.season)), 10) },
    { key: 'loved', title: 'Parish favourites', ids: top(byScore(live.filter(s => (s.i.hearts || 0) >= HEART_SHELF_MIN)).sort((a, b) => b.i.hearts - a.i.hearts), 8) },
    { key: 'popular', title: 'Popular right now', ids: top(byScore(live.filter(s => s.pop > 0)).sort((a, b) => b.pop - a.pop), 8) },
    { key: 'new', title: 'New in', ids: top(byScore(live.filter(s => s.isNew)), 8) },
  ].filter(sh => sh.ids.length >= 2 || (sh.key === 'picks' && sh.ids.length));
  return {
    org: { name: org.display_name || org.name, privacy_url: org.privacy_url || null },
    intro: settings.intro_text || null,
    cutoff_text: shopCutoffText(settings),
    img_base: shopImageBase(),
    categories: cats.map(c => ({ name: c, count: catCount.get(c), season: catSeason.has(c) })),
    shelves,
    items: scored.map(s => ({ id: s.i.id, name: s.i.name, description: s.i.description || '', category: s.i.category || '', price: Number(s.i.price), img: s.i.image_path || null,
      sold_out: s.out, left: s.i.stock !== null && s.i.stock !== undefined && s.i.stock > 0 && s.i.stock <= 5 ? s.i.stock : null, hearts: s.i.hearts || 0 })),
    options: shopOptions(settings, tz, now).map(o => ({ key: o.key, label: o.label, weekend: o.weekend })),
  };
}

function shopOrderShape(o, lines, extra) {
  return { id: o.id, ref: shopRef(o.ref_no), status: o.status, collect_date: o.collect_date, slot_label: o.slot_label, total: Number(o.total), created_at: o.created_at,
    lines: (lines || []).map(l => ({ name: l.item_name, qty: l.qty, unit_price: Number(l.unit_price) })), ...(extra || {}) };
}
async function publicShopOrder({ slug, items, collect, name, phone, email, client_ref, website }) {
  if (website) return { ok: true, order_id: null, ref: '', status: 'awaiting_payment' };   // the hidden spam-trap box was filled in: pretend, store nothing
  if (clientIp && (await rateHit(`shop:${clientIp}`, 3600)) > 40) throw httpError(429, 'Too many orders from your connection — please try again later.');
  client_ref = cleanClientRef(client_ref);
  const { org, settings, tz } = await shopOrgBySlug(slug);
  if (client_ref) {   // a lost reply and a second tap must not order twice
    const { data: again } = await supabase.from('repository_orders').select('*').eq('org_id', org.id).eq('client_ref', client_ref).maybeSingle();
    if (again) {
      const { data: pay } = again.payment_id ? await supabase.from('payments').select('link_url, status').eq('id', again.payment_id).maybeSingle() : { data: null };
      return { ok: true, order_id: again.id, ref: shopRef(again.ref_no), status: again.status, total: Number(again.total), pay_url: again.status === 'awaiting_payment' && pay ? pay.link_url : null, replay: true };
    }
  }
  // who is ordering, and how to reach them
  const cleanedName = cleanName(name, 'Your name');
  if (!cleanedName) throw httpError(400, 'Please enter your name.');
  const hasPhone = !!String(phone || '').trim(), hasEmail = !!String(email || '').trim();
  if (!hasPhone && !hasEmail) throw httpError(400, 'Please give a mobile number or an email address, so we can reach you about your order.');
  const phoneV = hasPhone ? validateRegPhone(phone, 'your mobile number') : null;
  const emailV = hasEmail ? validateRegEmail(email, 'your email address') : null;
  // what they chose to buy
  if (!Array.isArray(items) || !items.length) throw httpError(400, 'Please choose at least one item.');
  if (items.length > SHOP_MAX_LINES) throw httpError(400, 'That is a lot of different items — please order in two goes.');
  const want = new Map();
  for (const l of items) {
    const id = String(l && l.id || '');
    const qty = Number(l && l.qty);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !Number.isInteger(qty) || qty < 1 || qty > SHOP_MAX_QTY) throw httpError(400, `Please choose between 1 and ${SHOP_MAX_QTY} of each item.`);
    want.set(id, (want.get(id) || 0) + qty);
  }
  if ([...want.values()].some(q => q > SHOP_MAX_QTY)) throw httpError(400, `Please choose no more than ${SHOP_MAX_QTY} of one item.`);
  // when they will collect it: must be one of the choices on offer right now
  const option = shopOptions(settings, tz, new Date()).find(o => o.key === String(collect || ''));
  if (!option) throw httpError(409, 'That collection time is no longer available — please choose again.');
  // the prices come from our own list, never from the page
  const { data: rows } = await supabase.from('repository_items').select('id, name, price, stock, available').eq('org_id', org.id).in('id', [...want.keys()]);
  const byId = new Map((rows || []).map(r => [r.id, r]));
  let total = 0;
  for (const [id, qty] of want) {
    const it = byId.get(id);
    if (!it || !it.available) throw httpError(409, `Sorry, ${it ? it.name : 'one of the items'} is no longer available — please look at your basket again.`);
    if (it.stock !== null && it.stock !== undefined && it.stock < qty) throw httpError(409, it.stock === 0 ? `Sorry, ${it.name} has just sold out.` : `Sorry, only ${it.stock} of ${it.name} ${it.stock === 1 ? 'is' : 'are'} left.`);
    total += Math.round(Number(it.price) * 100) * qty;
  }
  total = total / 100;
  if (!(total > 0 && total <= SHOP_MAX_TOTAL)) throw httpError(400, `An order can be up to £${SHOP_MAX_TOTAL}. Please order the rest separately.`);
  await enforcePublicPurchaseLimits(emailV || phoneV, 1);

  const campaignId = await shopWeekendCampaign(org.id, option.weekend);
  const { data: pay, error: payErr } = await supabase.from('payments').insert({ campaign_id: campaignId, method: 'link', amount: total, status: 'pending', seller_id: null, payer_name: cleanedName, contact_value: emailV || phoneV, client_ip: clientIp || null }).select().single();
  if (payErr) throw httpError(500, 'Could not start your payment — please try again.');
  const voidPayment = (why) => supabase.from('payments').update({ status: 'void', voided: true, void_reason: why }).eq('id', pay.id);
  const { data: claim, error: claimErr } = await supabase.rpc('shop_place_order', {
    p_org: org.id, p_collect: option.date, p_slot_id: option.slot_id, p_slot_label: option.label,
    p_lines: [...want].map(([item_id, qty]) => ({ item_id, qty })), p_expected_total: total, p_client_ref: client_ref, p_payment: pay.id,
  });
  if (claimErr) {
    await voidPayment('order not saved');
    const msg = String(claimErr.message || '');
    let m;
    if ((m = /SOLD_OUT:(.*):(\d+)/.exec(msg))) throw httpError(409, Number(m[2]) === 0 ? `Sorry, ${m[1]} has just sold out.` : `Sorry, only ${m[2]} of ${m[1]} ${Number(m[2]) === 1 ? 'is' : 'are'} left.`);
    if ((m = /NOT_AVAILABLE:(.*)/.exec(msg))) throw httpError(409, `Sorry, ${m[1]} is no longer available — please look at your basket again.`);
    if (msg.includes('PRICE_CHANGED')) throw httpError(409, 'A price has just changed — please look at your basket again.');
    if (claimErr.code === '23505' && client_ref) {
      const { data: again } = await supabase.from('repository_orders').select('id, ref_no, status, total').eq('org_id', org.id).eq('client_ref', client_ref).maybeSingle();
      if (again) return { ok: true, order_id: again.id, ref: shopRef(again.ref_no), status: again.status, total: Number(again.total), replay: true };
    }
    throw httpError(500, 'Could not save your order — please try again.');
  }
  const row = Array.isArray(claim) ? claim[0] : claim;
  const created = await createSumupCheckout({ payment_id: pay.id, refSuffix: '', amount: total, campaignName: 'Repository', ticketNumbers: [shopRef(row.ref_no)],
    description: `Repository order ${shopRef(row.ref_no)}`, redirectUrl: `${baseUrl}/shop.html?order=${row.order_id}` });
  if (!created.ok) {
    await supabase.rpc('shop_cancel_order', { p_order: row.order_id, p_reason: 'Could not start the payment', p_only_unpaid: true });
    await voidPayment('could not create SumUp payment link');
    throw httpError(502, created.message);
  }
  await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url }).eq('id', pay.id);
  return { ok: true, order_id: row.order_id, ref: shopRef(row.ref_no), status: 'awaiting_payment', total, pay_url: created.pay_url };
}
// The buyer's own page: the reference and where the order stands (the id is unguessable; the page shows no contact details).
async function publicShopStatus({ order_id }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(order_id || ''))) throw httpError(400, 'order is required');
  let { data: o } = await supabase.from('repository_orders').select('*').eq('id', order_id).maybeSingle();
  if (!o) throw httpError(404, 'Order not found');
  let pay = null;
  if (o.payment_id) {
    ({ data: pay } = await supabase.from('payments').select('*').eq('id', o.payment_id).maybeSingle());
    if (pay && o.status === 'awaiting_payment') {
      try { await syncCheckout(pay); } catch { /* SumUp unreachable: show what we know */ }
      ({ data: o } = await supabase.from('repository_orders').select('*').eq('id', order_id).maybeSingle());
    }
  }
  const [{ data: lines }, { data: org }] = await Promise.all([
    supabase.from('repository_order_lines').select('item_name, qty, unit_price').eq('order_id', o.id),
    supabase.from('organizations').select('name, display_name, slug, contact_email').eq('id', o.org_id).maybeSingle(),
  ]);
  return shopOrderShape(o, lines, { org_name: org ? (org.display_name || org.name) : '', org_slug: org ? org.slug : null, org_contact_email: org ? org.contact_email : null, pay_url: o.status === 'awaiting_payment' && pay ? pay.link_url : null });
}

// ----- what happens to an order when its payment is settled (called from syncCheckout; never allowed to break a payment check)
async function shopOrderPaid(payment) {
  try {
    const { data: o } = await supabase.from('repository_orders').select('id, status, ref_no').eq('payment_id', payment.id).maybeSingle();
    if (!o) return;
    if (o.status === 'awaiting_payment') { await supabase.from('repository_orders').update({ status: 'paid', paid_at: new Date().toISOString() }).eq('id', o.id); return; }
    if (o.status === 'cancelled') {   // paid after we had given it up: take the stock back if it is still there, otherwise say so loudly
      const { data: res } = await supabase.rpc('shop_reinstate_order', { p_order: o.id });
      if (typeof res === 'string' && res.startsWith('SOLD_OUT:')) {
        await supabase.from('payments').update({ attention_note: `Paid at SumUp, but ${res.slice(9)} had sold out before the payment arrived (order ${shopRef(o.ref_no)}). Refund this payment, or find the item and keep the order.`, attention_done_at: null, attention_done_by: null }).eq('id', payment.id);
      }
    }
  } catch { /* the payment itself is already recorded; the office can see the order in the list */ }
}
async function shopOrderFailed(payment) {
  try {
    const { data: o } = await supabase.from('repository_orders').select('id').eq('payment_id', payment.id).maybeSingle();
    if (o) await supabase.rpc('shop_cancel_order', { p_order: o.id, p_reason: 'Payment not completed', p_only_unpaid: true });
  } catch { /* the sweep will try again */ }
}

// ----- the office side (Admin, SuperAdmin, Finance, Priest)
async function shopOrgOfSession(session, roles = SHOP_ROLES) {
  requireOrgRole(session, roles);
  const { data: org } = await supabase.from('organizations').select('id, name, slug, timezone, gateway_enabled').eq('id', session.org_id).maybeSingle();
  if (!org) throw httpError(404, 'Organisation not found');
  if (!gwValidTimezone(org.timezone)) org.timezone = 'Europe/London';
  return org;
}
function shopItemShape(i) { return { id: i.id, name: i.name, description: i.description || '', category: i.category || '', sku: i.sku || '', barcode: i.barcode || '', price: Number(i.price), stock: i.stock === undefined ? null : i.stock, available: i.available !== false,
  featured: !!i.featured, image: shopImageUrl(i.image_path), has_picture: !!i.image_src, from_sumup: !!i.sumup_variant_id, hearts: i.hearts || 0 }; }
async function shopGet(session) {
  const org = await shopOrgOfSession(session, SHOP_DESK_ROLES);
  const settings = await shopSettings(org.id, { create: true });
  const { data: items } = await supabase.from('repository_items').select('*').eq('org_id', org.id);
  const list = (items || []).slice().sort((a, b) => String(a.category || '~').localeCompare(String(b.category || '~')) || (a.sort - b.sort) || String(a.name).localeCompare(String(b.name)));
  return {
    org: { name: org.name, slug: org.slug || '', page_path: org.slug ? `/shop/${org.slug}` : null, timezone: org.timezone },
    settings: { enabled: !!settings.enabled, slots: settings.slots || [], cutoff_weekday: settings.cutoff_weekday, cutoff_time: settings.cutoff_time, intro_text: settings.intro_text || '', last_sync_at: settings.last_sync_at || null, last_sync_note: settings.last_sync_note || '' },
    items: list.map(shopItemShape),
    pictures_todo: [...new Set(list.filter(i => i.image_src && i.image_src !== i.image_done_src).map(i => i.image_src))],   // the office's browser makes these small pictures
    options_now: shopOptions(settings, org.timezone, new Date()).map(o => ({ key: o.key, label: o.label })),
    can_manage: ['superadmin', 'admin', 'finance', 'priest'].includes(session.role),
  };
}
function shopCleanItem(b) {
  const name = gwText(b.name, 120, 'The item name', { required: true });
  const price = Math.round(Number(String(b.price == null ? '' : b.price).replace(/[£,\s]/g, '')) * 100) / 100;
  if (!Number.isFinite(price) || price <= 0 || price > 500) throw httpError(400, 'The price must be more than £0 and no more than £500.');
  let stock = null;
  if (b.stock !== null && b.stock !== undefined && String(b.stock).trim() !== '') {
    stock = Number(b.stock);
    if (!Number.isInteger(stock) || stock < 0 || stock > 100000) throw httpError(400, 'The stock must be a whole number, 0 or more. Leave it empty if you do not count this item.');
  }
  return { name, price, stock, description: gwText(b.description, 300, 'The description') || null, category: gwText(b.category, 60, 'The category') || null, sku: gwText(b.sku, 60, 'The code') || null, available: b.available !== false, ...(b.featured === undefined ? {} : { featured: !!b.featured }) };
}
async function shopItemSave(session, b) {
  const org = await shopOrgOfSession(session);
  const row = shopCleanItem(b || {});
  if (b.id) {
    const { data: old } = await supabase.from('repository_items').select('id').eq('id', b.id).eq('org_id', org.id).maybeSingle();
    if (!old) throw httpError(404, 'Item not found');
    const { error } = await supabase.from('repository_items').update({ ...row, updated_at: new Date().toISOString() }).eq('id', old.id).eq('org_id', org.id);
    if (error) throw httpError(400, error.message);
    return { ok: true, id: old.id };
  }
  const { data, error } = await supabase.from('repository_items').insert({ ...row, org_id: org.id }).select('id').single();
  if (error) throw httpError(400, error.message);
  return { ok: true, id: data.id };
}
async function shopItemDelete(session, { id }) {
  const org = await shopOrgOfSession(session);
  const { data: old } = await supabase.from('repository_items').select('id').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!old) throw httpError(404, 'Item not found');
  await supabase.from('repository_items').delete().eq('id', old.id).eq('org_id', org.id);   // past orders keep the item's name and price
  await supabase.from('hearts').delete().eq('kind', 'item').eq('target_id', old.id);
  return { ok: true };
}
async function shopItemSetAvailable(session, { id, available }) {
  const org = await shopOrgOfSession(session);
  const { data: old } = await supabase.from('repository_items').select('id').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!old) throw httpError(404, 'Item not found');
  await supabase.from('repository_items').update({ available: !!available, updated_at: new Date().toISOString() }).eq('id', old.id).eq('org_id', org.id);
  return { ok: true };
}
async function shopItemSetFeatured(session, { id, featured }) {   // "our pick": shown near the top of the shop
  const org = await shopOrgOfSession(session);
  const { data: old } = await supabase.from('repository_items').select('id').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!old) throw httpError(404, 'Item not found');
  await supabase.from('repository_items').update({ featured: !!featured, updated_at: new Date().toISOString() }).eq('id', old.id).eq('org_id', org.id);
  return { ok: true };
}
async function shopSetSettings(session, b) {
  const org = await shopOrgOfSession(session);
  const patch = { updated_at: new Date().toISOString() };
  if (b.slots !== undefined) patch.slots = shopCleanSlots(b.slots);
  if (b.cutoff_weekday !== undefined) {
    const d = Number(b.cutoff_weekday);
    if (!Number.isInteger(d) || d < 0 || d > 6) throw httpError(400, 'Choose the day orders close.');
    patch.cutoff_weekday = d;
  }
  if (b.cutoff_time !== undefined) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.cutoff_time))) throw httpError(400, 'Give the closing time like 23:59.');
    patch.cutoff_time = String(b.cutoff_time);
  }
  if (b.intro_text !== undefined) patch.intro_text = gwText(b.intro_text, 400, 'The welcome line') || null;
  const current = await shopSettings(org.id, { create: true });
  if (b.enabled !== undefined) {
    if (b.enabled) {
      if (!org.slug) throw httpError(400, 'Give the parish page an address first (Admin → Parish page).');
      const slots = patch.slots || current.slots || [];
      if (!slots.length) throw httpError(400, 'Add at least one Mass time before opening the repository to orders.');
    }
    patch.enabled = !!b.enabled;
  }
  const { error } = await supabase.from('repository_settings').update(patch).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// ----- bringing the items across from SumUp's export (Catalog → Items → Export). Whatever the columns are called, it looks for the
// name, price, category, code, description and variation, shows what it found, and only saves when told to.
function shopParseCsv(text) {
  const t = String(text == null ? '' : text).replace(/^﻿/, '');
  const first = t.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t'].map(d => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cur = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (ch !== '\r') cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim()));
}
function shopReadImport(text) {
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) throw httpError(400, "That file looks empty. In SumUp, open Catalog, then Items, then Export, and open the file you get.");
  if (raw.length > 1500000) throw httpError(400, 'That file is too large (1.5 MB at most).');
  const rows = shopParseCsv(raw);
  if (rows.length < 2) throw httpError(400, 'I could only find one line in that file. It needs a heading line and then one line per item.');
  const norm = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
  const head = rows[0].map(norm);
  if (head.includes('itemiddonotchange') || head.includes('variantiddonotchange')) {   // SumUp's own export
    if (rows.length - 1 > SHOP_MAX_IMPORT_ROWS) throw httpError(400, `That file has more than ${SHOP_MAX_IMPORT_ROWS} lines. Please import it in parts.`);
    return shopReadSumup(rows, head);
  }
  const col = (names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
  const iName = col(['itemname', 'name', 'item', 'productname', 'product', 'title']);
  const iPrice = col(['price', 'unitprice', 'sellingprice', 'saleprice', 'priceincltax', 'pricegbp']);
  if (iName < 0 || iPrice < 0) throw httpError(400, `I could not find the ${iName < 0 ? 'item name' : 'price'} column. The first line of the file should include a column called "${iName < 0 ? 'Item name' : 'Price'}". The columns I found are: ${rows[0].map(h => String(h).trim()).filter(Boolean).slice(0, 12).join(', ')}.`);
  const iCat = col(['category', 'categoryname', 'group', 'itemcategory']), iSku = col(['sku', 'itemcode', 'code', 'barcode', 'itemsku']), iDesc = col(['description', 'desc', 'details', 'itemdescription']);
  const iVar = col(['variation', 'variations', 'variationname', 'variant', 'option', 'size']);
  if (rows.length - 1 > SHOP_MAX_IMPORT_ROWS) throw httpError(400, `That file has more than ${SHOP_MAX_IMPORT_ROWS} items. Please import it in parts.`);
  const items = [], skipped = [], seen = new Set();
  rows.slice(1).forEach((r, idx) => {
    const line = idx + 2, cell = (i) => (i >= 0 && r[i] !== undefined ? String(r[i]).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '');
    let name = cell(iName);
    if (!name) { skipped.push({ line, reason: 'no item name' }); return; }
    const variation = cell(iVar);
    if (variation && !/^(regular|default|standard|none|n\/a|-)$/i.test(variation)) name = `${name} (${variation})`;
    const price = Math.round(Number(cell(iPrice).replace(/[£,\s]/g, '')) * 100) / 100;
    if (!Number.isFinite(price) || price <= 0) { skipped.push({ line, name, reason: 'no price' }); return; }
    if (price > 500) { skipped.push({ line, name, reason: 'price over £500' }); return; }
    if (name.length > 120) { skipped.push({ line, name: name.slice(0, 40), reason: 'name too long' }); return; }
    const sku = cell(iSku).slice(0, 60), key = sku ? `s:${sku.toLowerCase()}` : `n:${name.toLowerCase()}`;
    if (seen.has(key)) { skipped.push({ line, name, reason: 'listed twice' }); return; }
    seen.add(key);
    items.push({ name, price, category: cell(iCat).slice(0, 60) || null, sku: sku || null, description: cell(iDesc).slice(0, 300) || null, line });
  });
  return { items, skipped, columns: { name: rows[0][iName], price: rows[0][iPrice], category: iCat >= 0 ? rows[0][iCat] : null, sku: iSku >= 0 ? rows[0][iSku] : null, description: iDesc >= 0 ? rows[0][iDesc] : null, variation: iVar >= 0 ? rows[0][iVar] : null } };
}
// SumUp's own export has 47 columns. An item with options is one "parent" line (name, category, picture, no price) followed by one line per
// option (no name; the option's name, price, quantity and permanent id); a single-option item is one line. When the file has the parish's
// repository categories ("R-General", "R-Christmas"...) only those are brought across: BBQ, Tambola and the like belong to other campaigns.
function shopReadSumup(rows, head) {
  const col = (n) => head.indexOf(n);
  const I = { name: col('itemname'), vari: col('variations'), price: col('price'), track: col('trackinventoryyesno'), qty: col('quantity'), barcode: col('barcode'), sku: col('sku'),
    desc: col('descriptiononlinestoreandinvoicesonly'), cat: col('category'), disp: col('displayiteminonlinestoreyesno'), itemId: col('itemiddonotchange'), varId: col('variantiddonotchange'),
    imgs: [1, 2, 3, 4, 5, 6, 7].map(n => col('image' + n)).filter(i => i >= 0) };
  if (I.name < 0 || I.price < 0) throw httpError(400, 'This looks like a SumUp file, but it has no "Item name" or "Price" column. Please export it again from Catalog, then Items.');
  const clean = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const cell = (r, i) => (i >= 0 && r[i] !== undefined ? clean(r[i]) : '');
  const repoCat = (c) => { for (const part of String(c || '').split('||')) { const m = /^R\s*-\s*(.+)$/i.exec(part.trim()); if (m) return clean(m[1]).slice(0, 60); } return null; };
  const firstImage = (r) => { for (const i of I.imgs) { const u = cell(r, i); if (/^https:\/\/[a-z0-9.-]*sumup\.com\/[^\s]{3,250}$/i.test(u)) return u; } return null; };
  const stripHtml = (s) => clean(String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')).slice(0, 300);
  const anyRepo = rows.slice(1).some(r => repoCat(r[I.cat]));
  const items = [], skipped = [], seen = new Set();
  let notRepo = 0, base = null;
  const closeBase = () => { if (base && base.container && !base.options) skipped.push({ line: base.line, name: base.name, reason: 'no price' }); };
  rows.slice(1).forEach((r, idx) => {
    const line = idx + 2, name = cell(r, I.name), variation = cell(r, I.vari), priceRaw = cell(r, I.price), varId = cell(r, I.varId);
    if (name) {
      closeBase();
      const cat = cell(r, I.cat);
      base = { name, line, cat, repo: repoCat(cat), track: cell(r, I.track), disp: cell(r, I.disp), itemId: cell(r, I.itemId), desc: stripHtml(cell(r, I.desc)), image: firstImage(r), container: !priceRaw && !varId, options: 0 };
      if (base.container) return;   // the parent of an item with options: its options follow
    } else if (!base) { skipped.push({ line, reason: 'no item name' }); return; }
    if (anyRepo && !base.repo) { notRepo++; return; }
    const isOption = !name;
    let display = base.name;
    if (variation && (isOption || !/^(regular|default|standard|none|n\/a|-)$/i.test(variation))) display = `${base.name} (${variation})`;
    const price = Math.round(Number(priceRaw.replace(/[£,\s]/g, '')) * 100) / 100;
    if (!Number.isFinite(price) || price <= 0) { skipped.push({ line, name: display.slice(0, 60), reason: 'no price' }); if (isOption) base.options++; return; }
    if (price > 500) { skipped.push({ line, name: display.slice(0, 60), reason: 'price over £500' }); if (isOption) base.options++; return; }
    if (display.length > 120) { skipped.push({ line, name: display.slice(0, 40), reason: 'name too long' }); return; }
    if (isOption) base.options++;
    const barcode = cell(r, I.barcode).slice(0, 60), sku = cell(r, I.sku).slice(0, 60), key = varId || barcode || display.toLowerCase();
    if (seen.has(key)) { skipped.push({ line, name: display.slice(0, 60), reason: 'listed twice' }); return; }
    seen.add(key);
    const track = (cell(r, I.track) || base.track) === 'Yes';
    const qty = Number(cell(r, I.qty));
    items.push({ name: display, price, category: base.repo || clean(base.cat.split('||')[0]).slice(0, 60) || null, sku: sku || null, barcode: barcode || null, description: base.desc || null,
      stock: track ? (Number.isFinite(qty) ? Math.max(0, Math.round(qty)) : 0) : null, available: base.disp !== 'No', image_src: base.image,
      sumup_item_id: (cell(r, I.itemId) || base.itemId || null), sumup_variant_id: varId || null, line });
  });
  closeBase();
  return { items, skipped, not_repository: notRepo, format: 'sumup', columns: { name: rows[0][I.name], price: rows[0][I.price], category: I.cat >= 0 ? rows[0][I.cat] : null, sku: I.barcode >= 0 ? rows[0][I.barcode] : null, description: I.desc >= 0 ? rows[0][I.desc] : null, variation: I.vari >= 0 ? rows[0][I.vari] : null } };
}
// What is promised to people but not yet taken off the shelf: orders being paid for, and paid ones not yet made up. A weekly sync takes this away
// from SumUp's count, so the shop never offers something already promised. (Made-up and collected orders have left the shelf already.)
async function shopReservedByItem(orgId) {
  const { data: os } = await supabase.from('repository_orders').select('id, status').eq('org_id', orgId).in('status', ['awaiting_payment', 'paid']);
  const ids = (os || []).map(o => o.id), out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await supabase.from('repository_order_lines').select('item_id, qty').in('order_id', ids.slice(i, i + 100));
    for (const l of data || []) if (l.item_id) out.set(l.item_id, (out.get(l.item_id) || 0) + l.qty);
  }
  return out;
}
const shopSameStock = (a, b) => (a === undefined ? null : a) === (b === undefined ? null : b);
// The weekly sync (and the first import). SumUp's export is the truth for name, price and stock; what the office decided here (on/off, featured) stays.
async function shopImport(session, { text, commit, switch_off_missing }) {
  const org = await shopOrgOfSession(session);
  const read = shopReadImport(text);
  const sumup = read.format === 'sumup';
  const { data: have } = await supabase.from('repository_items').select('*').eq('org_id', org.id);
  const byVar = new Map(), byBarcode = new Map(), bySku = new Map(), byName = new Map();
  for (const h of have || []) { if (h.sumup_variant_id) byVar.set(h.sumup_variant_id, h); if (h.barcode) byBarcode.set(h.barcode, h); if (h.sku) bySku.set(h.sku.toLowerCase(), h); byName.set(String(h.name).toLowerCase(), h); }
  const reserved = sumup ? await shopReservedByItem(org.id) : new Map();
  const matched = new Set();
  const plan = read.items.map(it => {
    let hit = (it.sumup_variant_id && byVar.get(it.sumup_variant_id)) || (it.barcode && byBarcode.get(it.barcode)) || (it.sku && bySku.get(it.sku.toLowerCase())) || byName.get(it.name.toLowerCase()) || null;
    if (hit && matched.has(hit.id)) hit = null;   // two lines of the file never claim the same item
    if (hit) matched.add(hit.id);
    const held = hit ? (reserved.get(hit.id) || 0) : 0;
    return { ...it, existing: hit, existing_id: hit ? hit.id : null, held, new_stock: sumup ? (it.stock === null ? null : Math.max(0, it.stock - held)) : undefined };
  });
  const gone = sumup ? (have || []).filter(h => h.sumup_variant_id && !matched.has(h.id) && h.available !== false) : [];
  const priceChanges = plan.filter(p => p.existing && Number(p.existing.price) !== p.price);
  const stockChanges = sumup ? plan.filter(p => p.existing && !shopSameStock(p.existing.stock, p.new_stock)) : [];
  const pictures = new Set(plan.filter(p => p.image_src && (!p.existing || p.existing.image_done_src !== p.image_src)).map(p => p.image_src));
  const summary = {
    format: read.format || 'plain', found: plan.length, new_items: plan.filter(p => !p.existing_id).length, updated: plan.filter(p => p.existing_id).length,
    stock_changed: stockChanges.length, price_changed: priceChanges.length, missing: gone.length, not_repository: read.not_repository || 0, pictures_to_prepare: pictures.size,
    held_back: plan.reduce((s, p) => s + p.held, 0),
    skipped: read.skipped.slice(0, 50), skipped_count: read.skipped.length, columns: read.columns,
    sample: plan.slice(0, 12).map(p => ({ name: p.name, price: p.price, category: p.category || '', is_new: !p.existing_id })),
    new_names: plan.filter(p => !p.existing_id).slice(0, 12).map(p => p.name),
    stock_changes: stockChanges.slice(0, 15).map(p => ({ name: p.name, from: p.existing.stock === undefined ? null : p.existing.stock, to: p.new_stock })),
    price_changes: priceChanges.slice(0, 10).map(p => ({ name: p.name, from: Number(p.existing.price), to: p.price })),
    missing_names: gone.slice(0, 15).map(h => h.name),
  };
  if (!commit) return { ok: true, committed: false, ...summary };
  const now = new Date().toISOString();
  const fresh = plan.filter(p => !p.existing_id).map((p, i) => ({
    org_id: org.id, name: p.name, price: p.price, category: p.category, sku: p.sku, barcode: p.barcode || null, description: p.description, stock: sumup ? p.new_stock : null, available: sumup ? p.available : true, sort: i,
    sumup_item_id: p.sumup_item_id || null, sumup_variant_id: p.sumup_variant_id || null, image_src: p.image_src || null, featured: false, added_at: now, seen_at: now, created_at: now, updated_at: now }));
  if (fresh.length) { const { error } = await supabase.from('repository_items').insert(fresh); if (error) throw httpError(400, error.message); }
  const seenIds = [];
  for (const p of plan.filter(x => x.existing_id)) {   // only what really changed is written, so a weekly sync is quick
    const h = p.existing, patch = {};
    if (h.name !== p.name) patch.name = p.name;
    if (Number(h.price) !== p.price) patch.price = p.price;
    if (p.category && h.category !== p.category) patch.category = p.category;
    if (p.sku && h.sku !== p.sku) patch.sku = p.sku;
    if (p.barcode && h.barcode !== p.barcode) patch.barcode = p.barcode;
    if (p.description && h.description !== p.description) patch.description = p.description;
    if (sumup && !shopSameStock(h.stock, p.new_stock)) patch.stock = p.new_stock;
    if (p.sumup_variant_id && h.sumup_variant_id !== p.sumup_variant_id) patch.sumup_variant_id = p.sumup_variant_id;
    if (p.sumup_item_id && h.sumup_item_id !== p.sumup_item_id) patch.sumup_item_id = p.sumup_item_id;
    if (p.image_src && h.image_src !== p.image_src) patch.image_src = p.image_src;
    seenIds.push(h.id);
    if (Object.keys(patch).length) { patch.updated_at = now; const { error } = await supabase.from('repository_items').update(patch).eq('id', h.id).eq('org_id', org.id); if (error) throw httpError(400, error.message); }
  }
  for (let i = 0; i < seenIds.length; i += 100) await supabase.from('repository_items').update({ seen_at: now }).eq('org_id', org.id).in('id', seenIds.slice(i, i + 100));
  let switchedOff = 0;
  if (sumup && switch_off_missing !== false && gone.length) {   // no longer in SumUp: taken off sale, never deleted
    await supabase.from('repository_items').update({ available: false, updated_at: now }).eq('org_id', org.id).in('id', gone.map(g => g.id));
    switchedOff = gone.length;
  }
  const note = `${summary.new_items} new, ${summary.stock_changed} stock changes, ${summary.price_changed} price changes${switchedOff ? `, ${switchedOff} taken off sale` : ''}`;
  await shopSettings(org.id, { create: true });
  await supabase.from('repository_settings').update({ last_sync_at: now, last_sync_note: note }).eq('org_id', org.id);
  return { ok: true, committed: true, switched_off: switchedOff, note, ...summary };
}

// ----- small product pictures. The office's browser makes them (SumUp's own pictures are about 650 KB each, far too heavy for a phone), and
// the server only checks and stores them. Each is named by what is in it, so it can be kept by every browser for a year.
const shopImageUrl = (p) => (p ? `${String(process.env.SUPABASE_URL || '').replace(/\/$/, '')}/storage/v1/object/public/repository/${p}` : null);
const shopImageBase = () => `${String(process.env.SUPABASE_URL || '').replace(/\/$/, '')}/storage/v1/object/public/repository/`;
async function shopImageSave(session, { src, data }) {
  const org = await shopOrgOfSession(session);
  const s = String(src == null ? '' : src);
  if (!/^https:\/\/[^\s]{5,290}$/.test(s)) throw httpError(400, 'The picture address is missing.');
  const b64 = String(data == null ? '' : data);
  if (!b64 || b64.length > 140000) throw httpError(400, 'That picture is too large.');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > 100000) throw httpError(400, 'That picture is too large (100 KB at most).');
  const isWebp = buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (!isWebp && !isJpeg) throw httpError(400, 'The picture must be a WebP or a JPEG.');
  const { data: users } = await supabase.from('repository_items').select('id').eq('org_id', org.id).eq('image_src', s);
  if (!users || !users.length) throw httpError(404, 'No item uses that picture any more.');
  const path = `${org.id}/${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24)}.${isWebp ? 'webp' : 'jpg'}`;
  const { error } = await supabase.storage.from('repository').upload(path, buf, { contentType: isWebp ? 'image/webp' : 'image/jpeg', upsert: true, cacheControl: '31536000' });
  if (error) throw httpError(500, 'Could not store the picture: ' + error.message);
  await supabase.from('repository_items').update({ image_path: path, image_done_src: s }).eq('org_id', org.id).eq('image_src', s);
  return { ok: true, items: users.length, bytes: buf.length };
}

// ----- what to show first. A shop of 200 things sells better when the likely things come first: what the parish has been selling lately, what is
// in season (Christmas from mid-October, Communion in spring...), what the office picked, and what is new. Nothing is hidden: everything is still
// in its category, and search finds anything. The seasons are guesses at the usual parish year and are easy to change here.
const SHOP_SEASONS = [
  { match: /christmas|advent|nativity/i, label: 'Christmas', from: '10-15', to: '01-06', boost: 4 },
  { match: /easter|lent/i, label: 'Easter', from: '02-10', to: '04-30', boost: 4 },
  { match: /communion/i, label: 'First Communion', from: '03-01', to: '07-15', boost: 3 },
  { match: /confirmation/i, label: 'Confirmation', from: '03-01', to: '06-30', boost: 3 },
];
const shopInWindow = (md, from, to) => (from <= to ? (md >= from && md <= to) : (md >= from || md <= to));
function shopSeason(category, today) {   // { label, boost } if this category is in season on this date, else null
  const md = String(today).slice(5);
  for (const s of SHOP_SEASONS) if (s.match.test(String(category || '')) && shopInWindow(md, s.from, s.to)) return { label: s.label, boost: s.boost };
  return null;
}
async function shopPopularity(orgId, now, days = 120) {   // units sold per item in paid orders over the last few months
  const since = new Date(now.getTime() - days * 864e5).toISOString();
  const { data: os } = await supabase.from('repository_orders').select('id, status, created_at').eq('org_id', orgId).gte('created_at', since).limit(5000);
  const ids = (os || []).filter(o => ['paid', 'prepared', 'collected'].includes(o.status)).map(o => o.id), units = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await supabase.from('repository_order_lines').select('item_id, qty').in('order_id', ids.slice(i, i + 100));
    for (const l of data || []) if (l.item_id) units.set(l.item_id, (units.get(l.item_id) || 0) + l.qty);
  }
  return units;
}

// ----- the orders list
async function shopOrders(session, { weekend } = {}) {
  const org = await shopOrgOfSession(session, SHOP_DESK_ROLES);
  const { data: all } = await supabase.from('repository_orders').select('*').eq('org_id', org.id).order('ref_no', { ascending: true }).limit(5000);
  const orders = all || [];
  const byWeekend = new Map();
  for (const o of orders) { const w = shopSaturdayOf(String(o.collect_date)); if (!byWeekend.has(w)) byWeekend.set(w, []); byWeekend.get(w).push(o); }
  const today = gwToday(org.timezone, new Date());
  const weekends = [...byWeekend.keys()].sort().reverse().map(w => {
    const live = byWeekend.get(w).filter(o => o.status !== 'cancelled' && o.status !== 'awaiting_payment');
    return { weekend: w, label: shopDayLabel(w), orders: live.length, to_prepare: live.filter(o => o.status === 'paid').length };
  });
  let chosen = /^\d{4}-\d{2}-\d{2}$/.test(String(weekend || '')) ? String(weekend) : null;
  if (!chosen) { const upcoming = [...byWeekend.keys()].filter(w => shopAddDays(w, 1) >= today).sort()[0]; chosen = upcoming || (weekends[0] && weekends[0].weekend) || null; }
  const mine = chosen && byWeekend.get(chosen) ? byWeekend.get(chosen) : [];
  const ids = mine.map(o => o.id), payIds = mine.map(o => o.payment_id).filter(Boolean);
  const [lineRes, payRes] = await Promise.all([
    ids.length ? supabase.from('repository_order_lines').select('order_id, item_name, qty, unit_price').in('order_id', ids) : { data: [] },
    payIds.length ? supabase.from('payments').select('id, payer_name, contact_value, status, amount, refund_amount, sumup_transaction_code').in('id', payIds) : { data: [] },
  ]);
  const lines = new Map(), pays = new Map((payRes.data || []).map(p => [p.id, p]));
  for (const l of lineRes.data || []) { if (!lines.has(l.order_id)) lines.set(l.order_id, []); lines.get(l.order_id).push(l); }
  const out = mine.map(o => { const p = pays.get(o.payment_id); return shopOrderShape(o, lines.get(o.id), {
    name: p ? (p.payer_name || '(details cleared)') : '', contact: p ? (p.contact_value || '') : '', payment_id: o.payment_id, paid_at: o.paid_at, prepared_at: o.prepared_at, collected_at: o.collected_at,
    cancel_reason: o.cancel_reason || '', refunded: p && p.refund_amount ? Number(p.refund_amount) : 0, sumup_code: p ? p.sumup_transaction_code || '' : '',
  }); });
  const volunteer = session.role === 'volunteer';   // a Volunteer packs the orders; they are not shown refunds, SumUp codes or what the week took
  if (volunteer) out.forEach(o => { o.refunded = 0; o.sumup_code = ''; });
  const live = out.filter(o => o.status === 'paid' || o.status === 'prepared' || o.status === 'collected');
  return {
    weekends, weekend: chosen, weekend_label: chosen ? shopDayLabel(chosen) : '', orders: out,
    totals: { orders: live.length, to_prepare: live.filter(o => o.status === 'paid').length, taken: volunteer ? null : Math.round(live.reduce((s, o) => s + o.total * 100, 0)) / 100 },
  };
}
async function shopOrderMark(session, { order_id, status }) {
  const org = await shopOrgOfSession(session, SHOP_DESK_ROLES);
  const { data: o } = await supabase.from('repository_orders').select('id, status').eq('id', order_id).eq('org_id', org.id).maybeSingle();
  if (!o) throw httpError(404, 'Order not found');
  if (!['paid', 'prepared', 'collected'].includes(status)) throw httpError(400, 'Choose prepared or collected.');
  if (!['paid', 'prepared', 'collected'].includes(o.status)) throw httpError(400, o.status === 'awaiting_payment' ? 'This order has not been paid yet.' : 'This order was cancelled.');
  const now = new Date().toISOString();
  const patch = { status, prepared_at: status === 'paid' ? null : (status === 'prepared' ? now : undefined), collected_at: status === 'collected' ? now : null };
  if (patch.prepared_at === undefined) delete patch.prepared_at;
  const { error } = await supabase.from('repository_orders').update(patch).eq('id', o.id).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true, status };
}
async function shopOrderCancel(session, { order_id, reason, refund_amount, refund_note }) {
  const org = await shopOrgOfSession(session);
  const { data: o } = await supabase.from('repository_orders').select('id, status, payment_id, ref_no').eq('id', order_id).eq('org_id', org.id).maybeSingle();
  if (!o) throw httpError(404, 'Order not found');
  if (o.status === 'cancelled') throw httpError(400, 'This order is already cancelled.');
  const why = gwText(reason, 150, 'The reason', { required: true });
  let refunded = null;
  if (refund_amount !== undefined && refund_amount !== null && refund_amount !== '') {
    if (!o.payment_id || !['paid', 'prepared', 'collected'].includes(o.status)) throw httpError(400, 'This order was not paid, so there is nothing to refund.');
    refunded = (await recordRefund(session, { payment_id: o.payment_id, amount: refund_amount, note: refund_note || `Repository order ${shopRef(o.ref_no)} cancelled: ${why}` })).refund_amount;
  }
  const { data: res, error } = await supabase.rpc('shop_cancel_order', { p_order: o.id, p_reason: `Cancelled by the office: ${why}`, p_only_unpaid: false });
  if (error) throw httpError(500, error.message);
  return { ok: true, status: res, refunded };
}

Object.assign(actions, {
  public_shop: (s, b) => publicShop(b),
  public_shop_order: (s, b) => publicShopOrder(b),
  public_shop_status: (s, b) => publicShopStatus(b),
  shop_get: (s) => shopGet(s),
  shop_item_save: (s, b) => shopItemSave(s, b),
  shop_item_delete: (s, b) => shopItemDelete(s, b),
  shop_item_set_available: (s, b) => shopItemSetAvailable(s, b),
  shop_item_set_featured: (s, b) => shopItemSetFeatured(s, b),
  shop_set_settings: (s, b) => shopSetSettings(s, b),
  shop_import: (s, b) => shopImport(s, b),
  shop_image_save: (s, b) => shopImageSave(s, b),
  shop_orders: (s, b) => shopOrders(s, b),
  shop_order_mark: (s, b) => shopOrderMark(s, b),
  shop_order_cancel: (s, b) => shopOrderCancel(s, b),
});
READ_ONLY_PUBLIC.add('public_shop');

// ---------- Listings (the parish classifieds) ----------
// Parishioners offer goods or services (for sale, free, or a service) for 1 to 4 weeks. Everything is by email only: the lister's address is never
// on the page; a visitor presses "Copy email address" and the address is handed over then (counted, and limited per visitor). The office approves
// each listing before it appears, and the lister's days start from approval. A listing fee is suggested from its length and pictures; the lister may
// choose either suggestion or "Other", including 0. A fee is an ordinary SumUp card payment (a row in `payments`, so refunds, the books check and
// Needs Attention all work); each month has one hidden campaign to hold them. The church takes no part in any deal and checks nothing: the page says so.
const LISTING_ROLES = ['superadmin', 'admin', 'finance', 'priest'];
const LISTING_DESK_ROLES = [...LISTING_ROLES, 'volunteer'];   // a Volunteer sees the listings and approves or declines the waiting ones - nothing else
const LISTING_CATEGORIES = ['Services & trades', 'Food & baking', 'Furniture & home', 'Clothes & children', 'Garden & outdoors', 'Other'];
const LISTING_KINDS = { sell: 'For sale', free: 'Free to a good home', service: 'Service offered' };
const LISTING_DAY_CHOICES = [7, 14, 21, 30], LISTING_MAX_IMAGES = 4, LISTING_MAX_FEE = 200, LISTING_DISCLAIMER_VERSION = 1;
const LISTING_ACTIVE = ['awaiting_payment', 'pending_review', 'live'], LISTING_ENDED = ['rejected', 'withdrawn', 'removed', 'expired', 'cancelled'];
const LISTING_DISCLAIMER = 'Listings are between parishioners. The church does not check, recommend or guarantee any listing, takes no payment from and has no part in any deal between the people involved, and is not responsible for the goods or services offered or their quality. Please check things for yourself, directly with the person who listed them.';
const LISTING_AGREEMENT = 'I understand that the church does not check or guarantee my listing, takes no part in any deal and is not responsible for the goods or services offered. I have not put a phone number or email address in my listing.';
const listingToken = () => crypto.randomBytes(16).toString('hex');
const roundUpHalf = (n) => Math.ceil(n * 2 - 1e-9) / 2;

async function listingSettings(orgId, { create } = {}) {
  let { data } = await supabase.from('listings_settings').select('*').eq('org_id', orgId).maybeSingle();
  if (!data && create) {
    await supabase.from('listings_settings').upsert({ org_id: orgId }, { onConflict: 'org_id' });
    ({ data } = await supabase.from('listings_settings').select('*').eq('org_id', orgId).maybeSingle());
  }
  return data || { org_id: orgId, enabled: false, intro_text: null, price_base: 3, price_per_extra_week: 1.5, price_per_image: 0.5 };
}
// The two suggested amounts for a listing of this length and number of pictures. The page never works these out itself: it reads this table.
function listingQuote(st, days, images) {
  const extraWeeks = Math.max(0, Math.round(days / 7) - 1);
  const raw = Number(st.price_base) + extraWeeks * Number(st.price_per_extra_week) + images * Number(st.price_per_image);
  const suggested = Math.min(LISTING_MAX_FEE, Math.max(0, roundUpHalf(raw)));
  let supporter = Math.min(LISTING_MAX_FEE, roundUpHalf(suggested * 1.5));
  if (supporter < suggested + 1) supporter = Math.min(LISTING_MAX_FEE, suggested + 1);
  return { suggested, supporter };
}
function listingQuoteTable(st) {
  const out = [];
  for (const days of LISTING_DAY_CHOICES) for (let n = 0; n <= LISTING_MAX_IMAGES; n++) out.push({ days, images: n, ...listingQuote(st, days, n) });
  return out;
}
const listingImageBase = () => `${String(process.env.SUPABASE_URL || '').replace(/\/$/, '')}/storage/v1/object/public/listings/`;

// ----- what a lister may write: plain words. No email address, no phone number, no web address (they are how people get contacted or tricked)
function listingBody(v, max, what, { min = 0, multiline = false } = {}) {
  let s = String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  s = multiline ? s.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim() : s.replace(/\s+/g, ' ').trim();
  if (s.length < min) throw httpError(400, `${what} is too short (at least ${min} characters).`);
  if (s.length > max) throw httpError(400, `${what} is too long (${max} characters at most).`);
  return s;
}
function listingContactDetail(s) {   // true if the text holds an email address, a web address or a phone number
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(s) || /(https?:\/\/|www\.)\S+/i.test(s)) return true;
  for (const m of s.matchAll(/\+?\d[\d\s().-]{7,}\d/g)) if (m[0].replace(/\D/g, '').length >= 9) return true;
  return false;
}
function listingCheckText(s, what) {
  if (listingContactDetail(s)) throw httpError(400, `Please don't put phone numbers, email addresses or web links in ${what}. People contact you through the “Copy email address” button, so your email stays private.`);
  return s;
}
function listingCheckImage(b64, maxBytes) {
  const s = String(b64 == null ? '' : b64);
  if (!s || s.length > Math.ceil(maxBytes * 1.4) + 8) throw httpError(400, 'A picture is too large.');
  const buf = Buffer.from(s, 'base64');
  if (!buf.length || buf.length > maxBytes) throw httpError(400, 'A picture is too large.');
  const isWebp = buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (!isWebp && !isJpeg) throw httpError(400, 'Pictures must be WebP or JPEG.');
  return { buf, ext: isWebp ? 'webp' : 'jpg', type: isWebp ? 'image/webp' : 'image/jpeg' };
}
async function listingMonthCampaign(orgId, today) {
  const month = today.slice(0, 7);
  const find = async () => { const { data } = await supabase.from('listing_months').select('campaign_id').eq('org_id', orgId).eq('month', month).maybeSingle(); return data ? data.campaign_id : null; };
  const have = await find();
  if (have) return have;
  const [y, m] = month.split('-').map(Number), last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const { data: c, error } = await supabase.from('campaigns').insert({
    org_id: orgId, name: `Listings, ${label}`, kind: 'registration', age_restricted: false, public_only: false, public_page_enabled: false,
    active: true, is_draft: false, listed_on_gateway: false, keep_until: shopAddDays(last, 75), form_def: { listings: true, month },
  }).select().single();
  if (error || !c) throw httpError(500, 'Could not start your listing — please try again.');
  const { error: linkErr } = await supabase.from('listing_months').insert({ org_id: orgId, month, campaign_id: c.id });
  if (linkErr) {
    await supabase.from('campaigns').delete().eq('id', c.id);
    const again = await find();
    if (again) return again;
    throw httpError(500, 'Could not start your listing — please try again.');
  }
  return c.id;
}

// ----- the public side
async function listingOrgBySlug(slug) {
  const s = String(slug == null ? '' : slug).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(s)) throw httpError(404, 'This page is not available.');
  const { data: org } = await supabase.from('organizations').select('id, name, display_name, timezone, slug, privacy_url').eq('slug', s).maybeSingle();
  if (!org) throw httpError(404, 'This page is not available.');
  const settings = await listingSettings(org.id);
  if (!settings.enabled) throw httpError(404, 'Listings are not open right now.');
  return { org, settings, tz: gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London' };
}
const listingLive = (l, nowMs) => l.status === 'live' && l.ends_at && new Date(l.ends_at).getTime() > nowMs;
const listingImg = (l, which) => ((Array.isArray(l.images) ? l.images : []).map(i => i[which]).filter(Boolean));
function listingDaysLeft(l, nowMs) { return Math.max(0, Math.ceil((new Date(l.ends_at).getTime() - nowMs) / 864e5)); }
// How high a listing sits: what the office pinned, how new it is, and how much people have looked at it and asked about it (per day it has been up, so a
// new listing is not buried by an old one). It is not influenced by what was paid.
function listingScore(l, nowMs) {
  const age = Math.max(0, (nowMs - new Date(l.starts_at || l.created_at).getTime()) / 864e5);
  const rate = ((l.views || 0) + 3 * (l.contacts || 0)) / (age + 2);
  return (l.featured ? 6 : 0) + (age < 3 ? 5 : age < 7 ? 3 : age < 14 ? 1 : 0) + Math.log2(1 + rate * 7) * 2 + heartBoost(l.hearts);
}
// Hearts are a small, capped nudge (never more than 4 points, against 6 for an office pick and 5 for being brand new), so a few friends cannot take over the page.
function heartBoost(n) { return Math.min(4, Math.log2(1 + Math.max(0, Number(n) || 0)) * 1.5); }
const HEART_SHELF_MIN = 3;   // a "loved" shelf appears once something has this many hearts
// Housekeeping, at most every half hour: listings whose time is up are marked ended; a listing that ended (or was refused or withdrawn) more than two
// weeks ago loses its email address, text and pictures. Visitors' counted-once markers older than 90 days go.
async function listingsSweep(orgId, now) {
  const nowIso = now.toISOString();
  await supabase.from('listings').update({ status: 'expired' }).eq('org_id', orgId).eq('status', 'live').lt('ends_at', nowIso);
  const cut = new Date(now.getTime() - 14 * 864e5).toISOString();
  const { data: old } = await supabase.from('listings').select('id, images, ends_at, reviewed_at, created_at').eq('org_id', orgId).in('status', LISTING_ENDED).is('purged_at', null).limit(60);
  const due = (old || []).filter(l => String(l.ends_at || l.reviewed_at || l.created_at) < cut);
  for (const l of due) {
    const files = (Array.isArray(l.images) ? l.images : []).flatMap(i => [i.t, i.f]).filter(Boolean);
    if (files.length) { try { await supabase.storage.from('listings').remove(files); } catch { /* the row is still cleared; a stray file is harmless */ } }
    await supabase.from('listings').update({ email: null, display_name: null, description: '', images: [], purged_at: nowIso }).eq('id', l.id).eq('org_id', orgId);
  }
  await supabase.from('listing_events').delete().lt('day', new Date(now.getTime() - 90 * 864e5).toISOString().slice(0, 10));
  await supabase.from('hearts').delete().lt('created_at', new Date(now.getTime() - 180 * 864e5).toISOString());   // who hearted what is not kept for ever (the running count stays)
}
async function publicListings({ slug }) {
  const { org, settings, tz } = await listingOrgBySlug(slug);
  const now = new Date(), nowMs = now.getTime();
  try { if ((await rateHit(`lsweep:${org.id}`, 1800)) === 1) await listingsSweep(org.id, now); } catch { /* housekeeping only */ }
  const { data: rows } = await supabase.from('listings').select('id, title, description, category, kind, price_text, display_name, images, featured, views, contacts, hearts, starts_at, ends_at, status, created_at').eq('org_id', org.id).eq('status', 'live').limit(500);
  const live = (rows || []).filter(l => listingLive(l, nowMs)).map(l => ({ l, score: listingScore(l, nowMs), age: Math.max(0, (nowMs - new Date(l.starts_at || l.created_at).getTime()) / 864e5) }));
  live.sort((a, b) => b.score - a.score || String(b.l.starts_at).localeCompare(String(a.l.starts_at)));
  const card = (x) => ({ id: x.l.id, title: x.l.title, snippet: String(x.l.description || '').replace(/\s+/g, ' ').slice(0, 140), category: x.l.category, kind: x.l.kind, price: x.l.price_text || '', name: x.l.display_name || '',
    thumb: listingImg(x.l, 't')[0] || null, pictures: listingImg(x.l, 't').length, is_new: x.age < 7, days_left: listingDaysLeft(x.l, nowMs), pick: !!x.l.featured, hearts: x.l.hearts || 0 });
  const top = (list, n) => list.slice(0, n).map(x => x.l.id);
  const shelves = [
    { key: 'picks', title: 'Picked by the office', ids: top(live.filter(x => x.l.featured), 6) },
    { key: 'loved', title: 'Loved by the parish', ids: top(live.filter(x => (x.l.hearts || 0) >= HEART_SHELF_MIN).sort((a, b) => (b.l.hearts - a.l.hearts) || (b.score - a.score)), 8) },
    { key: 'new', title: 'Just added', ids: top(live.filter(x => x.age < 7).sort((a, b) => a.age - b.age), 8) },
    { key: 'viewed', title: 'Most viewed', ids: top(live.filter(x => x.l.views >= 3).sort((a, b) => (b.l.views / (b.age + 2)) - (a.l.views / (a.age + 2))), 8) },
    { key: 'contacted', title: 'Most asked about', ids: top(live.filter(x => x.l.contacts >= 1).sort((a, b) => (b.l.contacts / (b.age + 2)) - (a.l.contacts / (a.age + 2))), 8) },
  ].filter(sh => sh.ids.length >= 2 || (sh.key === 'picks' && sh.ids.length));
  const count = (f) => { const m = new Map(); for (const x of live) m.set(f(x.l), (m.get(f(x.l)) || 0) + 1); return m; };
  const cats = count(l => l.category), kinds = count(l => l.kind);
  return {
    org: { name: org.display_name || org.name, privacy_url: org.privacy_url || null },
    intro: settings.intro_text || null, disclaimer: LISTING_DISCLAIMER, agreement: LISTING_AGREEMENT, agreement_version: LISTING_DISCLAIMER_VERSION,
    img_base: listingImageBase(),
    categories: LISTING_CATEGORIES.map(c => ({ name: c, count: cats.get(c) || 0 })),
    kinds: Object.entries(LISTING_KINDS).map(([k, label]) => ({ key: k, label, count: kinds.get(k) || 0 })),
    shelves, listings: live.map(card),
    new_listing: { max_images: LISTING_MAX_IMAGES, day_choices: LISTING_DAY_CHOICES, quotes: listingQuoteTable(settings), max_fee: LISTING_MAX_FEE },
  };
}
async function listingForVisitor(slug, id) {
  const { org, tz } = await listingOrgBySlug(slug);
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw httpError(404, 'That listing is not available.');
  const { data: l } = await supabase.from('listings').select('*').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!l || !listingLive(l, Date.now())) throw httpError(404, 'That listing is no longer available.');
  return { org, tz, l };
}
const listingDay = (tz) => gwToday(tz, new Date());
async function publicListingView({ slug, id }) {
  const { tz, l } = await listingForVisitor(slug, id);
  if (clientIp) { try { await supabase.rpc('listing_event', { p_listing: l.id, p_kind: 'view', p_day: listingDay(tz), p_ip: clientIp }); } catch { /* a missed count is harmless */ } }
  return { id: l.id, title: l.title, description: l.description, category: l.category, kind: l.kind, price: l.price_text || '', name: l.display_name || '', hearts: l.hearts || 0, images: listingImg(l, 'f'), thumbs: listingImg(l, 't'),
    days_left: listingDaysLeft(l, Date.now()), ends_label: new Date(l.ends_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: tz }), disclaimer: LISTING_DISCLAIMER };
}
// The email address is only ever sent here, on a press of the button, to one visitor at a time (40 an hour), and the press is counted (once a day per visitor).
async function publicListingContact({ slug, id }) {
  if (clientIp && (await rateHit(`lcontact:${clientIp}`, 3600)) > 40) throw httpError(429, 'Too many requests from your connection — please try again later.');
  const { tz, l } = await listingForVisitor(slug, id);
  if (!l.email) throw httpError(404, 'That listing is no longer available.');
  if (clientIp) { try { await supabase.rpc('listing_event', { p_listing: l.id, p_kind: 'contact', p_day: listingDay(tz), p_ip: clientIp }); } catch { /* a missed count is harmless */ } }
  return { ok: true, email: l.email, subject: `Your listing: ${l.title}` };
}
// A heart on a listing or a Repository item: one per visitor per thing (the visitor is a scrambled address), and it can be taken back. Returns the new count.
// Several people on one wifi share one heart: that is the price of needing no sign-in, and it keeps the count honest rather than easy to inflate.
async function publicHeart({ slug, kind, id, on }) {
  if (!['listing', 'item'].includes(kind)) throw httpError(400, 'Something went wrong. Please try again.');
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw httpError(404, 'That is no longer available.');
  if (!clientIp) throw httpError(400, 'We could not record your heart just now. Please try again.');
  if ((await rateHit(`heart:${clientIp}`, 3600)) > 120) throw httpError(429, 'Too many hearts from your connection — please try again later.');
  let targetId;
  if (kind === 'listing') {
    const { l } = await listingForVisitor(slug, id);
    targetId = l.id;
  } else {
    const { org } = await shopOrgBySlug(slug);
    const { data: it } = await supabase.from('repository_items').select('id').eq('id', id).eq('org_id', org.id).eq('available', true).maybeSingle();
    if (!it) throw httpError(404, 'That is no longer available.');
    targetId = it.id;
  }
  const { data, error } = await supabase.rpc('heart_set', { p_kind: kind, p_target: targetId, p_ip: clientIp, p_on: on !== false });
  if (error) throw httpError(500, 'We could not record your heart just now. Please try again.');
  return { ok: true, hearts: Number(data) || 0, on: on !== false };
}
async function publicListingReport({ slug, id, reason }) {
  if (clientIp && (await rateHit(`lreport:${clientIp}`, 3600)) > 10) throw httpError(429, 'Too many reports from your connection — please try again later.');
  const { tz, l } = await listingForVisitor(slug, id);
  const why = listingBody(reason, 200, 'The reason', { min: 3 });
  let counted = true;
  if (clientIp) { const { data } = await supabase.rpc('listing_event', { p_listing: l.id, p_kind: 'report', p_day: listingDay(tz), p_ip: clientIp }); counted = data !== false; }
  if (counted) await supabase.from('listing_reports').insert({ listing_id: l.id, reason: why });
  return { ok: true };
}

async function publicListingCreate(b) {
  if (b.website) return { ok: true, token: null, status: 'pending_review' };   // the hidden spam-trap box was filled in: pretend, store nothing
  if (clientIp && (await rateHit(`lnew:${clientIp}`, 86400)) > 8) throw httpError(429, 'Too many listings from your connection today — please try again tomorrow.');
  const { org, settings, tz } = await listingOrgBySlug(b.slug);
  const client_ref = cleanClientRef(b.client_ref);
  if (client_ref) {   // a lost reply and a second tap must not list twice
    const { data: again } = await supabase.from('listings').select('id, token, status, fee, payment_id').eq('org_id', org.id).eq('client_ref', client_ref).maybeSingle();
    if (again) {
      const { data: pay } = again.payment_id ? await supabase.from('payments').select('link_url').eq('id', again.payment_id).maybeSingle() : { data: null };
      return { ok: true, token: again.token, status: again.status, fee: Number(again.fee), pay_url: again.status === 'awaiting_payment' && pay ? pay.link_url : null, replay: true };
    }
  }
  if (b.agree !== true) throw httpError(400, 'Please tick the box to say you understand the church does not check or guarantee listings.');
  const title = listingCheckText(listingBody(b.title, 70, 'The title', { min: 5 }), 'the title');
  const description = listingCheckText(listingBody(b.description, 1200, 'The description', { min: 20, multiline: true }), 'the description');
  const priceText = b.price_text ? listingCheckText(listingBody(b.price_text, 40, 'The price'), 'the price') : '';
  const displayName = b.display_name ? listingCheckText(listingBody(b.display_name, 40, 'Your name'), 'your name') : '';
  if (!LISTING_CATEGORIES.includes(b.category)) throw httpError(400, 'Please choose a category.');
  if (!LISTING_KINDS[b.kind]) throw httpError(400, 'Please say whether it is for sale, free, or a service.');
  const days = Number(b.days);
  if (!Number.isInteger(days) || days < 7 || days > 30) throw httpError(400, 'A listing runs for 1 to 4 weeks (7 to 30 days).');
  if (b.email === undefined || !String(b.email).trim()) throw httpError(400, 'Please give your email address. It is how people reach you, and it is never shown on the page.');
  const email = validateRegEmail(b.email, 'your email address');
  const again = String(b.email_confirm == null ? '' : b.email_confirm).trim().toLowerCase();   // typed twice, so a slip cannot send the lister's messages to a stranger
  if (!again) throw httpError(400, 'Please type your email address a second time, to be sure it is right.');
  if (again !== email) throw httpError(400, 'The two email addresses do not match. Please check them.');
  const images = Array.isArray(b.images) ? b.images : [];
  if (images.length > LISTING_MAX_IMAGES) throw httpError(400, `Up to ${LISTING_MAX_IMAGES} pictures, please.`);
  const prepared = images.map(i => ({ t: listingCheckImage(i && i.t, 40000), f: listingCheckImage(i && i.f, 150000) }));
  const amount = Math.round(Number(b.amount) * 100) / 100;
  if (b.amount === undefined || b.amount === null || b.amount === '' || !Number.isFinite(amount) || amount < 0 || amount > LISTING_MAX_FEE) throw httpError(400, `Please choose what you would like to give for your listing (£0 to £${LISTING_MAX_FEE}). £0 is fine.`);
  const { count: open } = await supabase.from('listings').select('id', { count: 'exact', head: true }).eq('org_id', org.id).eq('email', email).in('status', LISTING_ACTIVE);
  if ((open || 0) >= 3) throw httpError(409, 'You already have three listings open with this email address. Please wait for one to finish, or withdraw one.');

  const today = gwToday(tz, new Date()), token = listingToken();
  let payment = null;
  if (amount > 0) {
    await enforcePublicPurchaseLimits(email, 1);
    const campaignId = await listingMonthCampaign(org.id, today);
    const { data: pay, error: payErr } = await supabase.from('payments').insert({ campaign_id: campaignId, method: 'link', amount, status: 'pending', seller_id: null, payer_name: displayName || 'Listing', contact_value: email, client_ip: clientIp || null }).select().single();
    if (payErr) throw httpError(500, 'Could not start your payment — please try again.');
    payment = pay;
  }
  const voidPayment = (why) => (payment ? supabase.from('payments').update({ status: 'void', voided: true, void_reason: why }).eq('id', payment.id) : null);
  const { data: row, error } = await supabase.from('listings').insert({
    org_id: org.id, token, title, description, category: b.category, kind: b.kind, price_text: priceText || null, display_name: displayName || null, email, days,
    status: amount > 0 ? 'awaiting_payment' : 'pending_review', fee: amount, payment_id: payment ? payment.id : null, agreed_version: LISTING_DISCLAIMER_VERSION, agreed_at: new Date().toISOString(), client_ref,
  }).select().single();
  if (error || !row) {
    await voidPayment('listing not saved');
    if (error && error.code === '23505' && client_ref) {
      const { data: again } = await supabase.from('listings').select('token, status, fee').eq('org_id', org.id).eq('client_ref', client_ref).maybeSingle();
      if (again) return { ok: true, token: again.token, status: again.status, fee: Number(again.fee), replay: true };
    }
    throw httpError(500, 'Could not save your listing — please try again.');
  }
  const stored = [];
  const undo = async () => { try { if (stored.length) await supabase.storage.from('listings').remove(stored); } catch { /* stray files are harmless */ } await supabase.from('listings').delete().eq('id', row.id); await voidPayment('listing not saved'); };
  const paths = [];
  for (let n = 0; n < prepared.length; n++) {
    const t = `${org.id}/${row.id}/${n}-t.${prepared[n].t.ext}`, f = `${org.id}/${row.id}/${n}-f.${prepared[n].f.ext}`;
    for (const [p, im] of [[t, prepared[n].t], [f, prepared[n].f]]) {
      const { error: upErr } = await supabase.storage.from('listings').upload(p, im.buf, { contentType: im.type, upsert: true, cacheControl: '31536000' });
      if (upErr) { await undo(); throw httpError(500, 'Could not store your pictures — please try again.'); }
      stored.push(p);
    }
    paths.push({ t, f });
  }
  if (paths.length) await supabase.from('listings').update({ images: paths }).eq('id', row.id);
  if (!payment) return { ok: true, token, status: 'pending_review', fee: 0 };
  const created = await createSumupCheckout({ payment_id: payment.id, refSuffix: '', amount, campaignName: 'Listings', ticketNumbers: [row.id.slice(0, 6).toUpperCase()],
    description: `Listing: ${title.slice(0, 50)}`, redirectUrl: `${baseUrl}/listings.html?manage=${token}` });
  if (!created.ok) { await undo(); throw httpError(502, created.message); }
  await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url }).eq('id', payment.id);
  return { ok: true, token, status: 'awaiting_payment', fee: amount, pay_url: created.pay_url };
}
// The lister's own page (reached by their private link): where the listing stands, how people have responded, and a way to take it down.
async function listingByToken(token) {
  if (!/^[0-9a-f]{32}$/.test(String(token || ''))) throw httpError(404, 'We could not find that listing.');
  const { data: l } = await supabase.from('listings').select('*').eq('token', token).maybeSingle();
  if (!l) throw httpError(404, 'We could not find that listing.');
  return l;
}
async function publicListingManage({ token }) {
  let l = await listingByToken(token);
  let pay = null;
  if (l.payment_id) {
    ({ data: pay } = await supabase.from('payments').select('*').eq('id', l.payment_id).maybeSingle());
    if (pay && l.status === 'awaiting_payment') { try { await syncCheckout(pay); } catch { /* SumUp unreachable: show what we know */ } l = await listingByToken(token); }
  }
  const { data: org } = await supabase.from('organizations').select('name, display_name, slug, contact_email, timezone').eq('id', l.org_id).maybeSingle();
  const tz = org && gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London', nowMs = Date.now();
  const status = l.status === 'live' && !listingLive(l, nowMs) ? 'expired' : l.status;
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: tz }) : '');
  return { title: l.title, status, category: l.category, kind: l.kind, price: l.price_text || '', days: l.days, fee: Number(l.fee), review_note: l.review_note || '', views: l.views, contacts: l.contacts,
    starts: day(l.starts_at), ends: day(l.ends_at), days_left: status === 'live' ? listingDaysLeft(l, nowMs) : null, thumbs: listingImg(l, 't'), img_base: listingImageBase(),
    pay_url: status === 'awaiting_payment' && pay ? pay.link_url : null, can_withdraw: LISTING_ACTIVE.includes(status),
    org_name: org ? (org.display_name || org.name) : '', org_slug: org ? org.slug : null, org_contact_email: org ? org.contact_email : null };
}
async function publicListingWithdraw({ token }) {
  const l = await listingByToken(token);
  if (!LISTING_ACTIVE.includes(l.status)) throw httpError(400, 'This listing has already ended.');
  await supabase.from('listings').update({ status: 'withdrawn', review_note: l.review_note }).eq('id', l.id);
  return { ok: true };
}

// ----- what happens to a listing when its fee is settled (called from syncCheckout; never allowed to break a payment check)
async function listingPaid(payment) {
  try {
    const { data: l } = await supabase.from('listings').select('id, status').eq('payment_id', payment.id).maybeSingle();
    if (l && (l.status === 'awaiting_payment' || l.status === 'cancelled')) await supabase.from('listings').update({ status: 'pending_review', review_note: null }).eq('id', l.id);
  } catch { /* the payment itself is already recorded; the office can see the listing */ }
}
async function listingFailed(payment) {
  try {
    const { data: l } = await supabase.from('listings').select('id, status').eq('payment_id', payment.id).maybeSingle();
    if (l && l.status === 'awaiting_payment') await supabase.from('listings').update({ status: 'cancelled', review_note: 'Payment not completed' }).eq('id', l.id);
  } catch { /* the sweep will try again */ }
}

// ----- the office side (Admin, SuperAdmin, Finance, Priest)
async function listingsOrg(session, roles = LISTING_ROLES) {
  requireOrgRole(session, roles);
  const { data: org } = await supabase.from('organizations').select('id, name, slug, timezone').eq('id', session.org_id).maybeSingle();
  if (!org) throw httpError(404, 'Organisation not found');
  if (!gwValidTimezone(org.timezone)) org.timezone = 'Europe/London';
  return org;
}
async function listingsGet(session) {
  const org = await listingsOrg(session, LISTING_DESK_ROLES), settings = await listingSettings(org.id, { create: true });
  try { await listingsSweep(org.id, new Date()); } catch { /* housekeeping only */ }
  const { data: all } = await supabase.from('listings').select('*').eq('org_id', org.id).limit(1000);
  const rows = all || [], nowMs = Date.now();
  const payIds = rows.map(r => r.payment_id).filter(Boolean);
  const { data: pays } = payIds.length ? await supabase.from('payments').select('id, status, amount, refund_amount').in('id', payIds) : { data: [] };
  const payOf = new Map((pays || []).map(p => [p.id, p]));
  const url = (p) => (p ? `${listingImageBase()}${p}` : null);
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: org.timezone }) : '');
  const shape = (l) => { const p = payOf.get(l.payment_id); return { id: l.id, title: l.title, description: l.description, category: l.category, kind: l.kind, price: l.price_text || '', name: l.display_name || '', email: l.email || '', days: l.days, fee: Number(l.fee),
    paid: !!p && p.status === 'paid', refunded: p && p.refund_amount ? Number(p.refund_amount) : 0, payment_id: l.payment_id, status: l.status, featured: !!l.featured, views: l.views, contacts: l.contacts, hearts: l.hearts || 0, reports: l.reports,
    thumbs: listingImg(l, 't').map(url), images: listingImg(l, 'f').map(url), created: day(l.created_at), starts: day(l.starts_at), ends: day(l.ends_at), days_left: listingLive(l, nowMs) ? listingDaysLeft(l, nowMs) : null, review_note: l.review_note || '' }; };
  const ids = rows.filter(r => r.reports > 0 && r.status === 'live').map(r => r.id);
  const { data: reps } = ids.length ? await supabase.from('listing_reports').select('listing_id, reason').in('listing_id', ids) : { data: [] };
  const reasons = new Map();
  for (const r of reps || []) { if (!reasons.has(r.listing_id)) reasons.set(r.listing_id, []); reasons.get(r.listing_id).push(r.reason); }
  const by = (st) => rows.filter(r => r.status === st);
  return {
    org: { name: org.name, slug: org.slug || '', page_path: org.slug ? `/listings/${org.slug}` : null },
    can_manage: session.role !== 'volunteer',
    settings: { enabled: !!settings.enabled, intro_text: settings.intro_text || '', price_base: Number(settings.price_base), price_per_extra_week: Number(settings.price_per_extra_week), price_per_image: Number(settings.price_per_image) },
    quotes: listingQuoteTable(settings), disclaimer: LISTING_DISCLAIMER,
    waiting: by('pending_review').sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).map(shape),
    live: rows.filter(r => listingLive(r, nowMs)).sort((a, b) => listingScore(b, nowMs) - listingScore(a, nowMs)).map(l => ({ ...shape(l), reasons: reasons.get(l.id) || [] })),
    ended: rows.filter(r => LISTING_ENDED.includes(r.status) || (r.status === 'live' && !listingLive(r, nowMs))).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 20).map(shape),
    counts: { waiting: by('pending_review').length, live: rows.filter(r => listingLive(r, nowMs)).length, reported: rows.filter(r => listingLive(r, nowMs) && r.reports > 0).length },
  };
}
async function listingsOne(session, id, roles) {
  const org = await listingsOrg(session, roles);
  const { data: l } = await supabase.from('listings').select('*').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!l) throw httpError(404, 'Listing not found');
  return { org, l };
}
async function listingsReview(session, { id, decision, note, refund_amount, refund_note }) {
  const { l } = await listingsOne(session, id, LISTING_DESK_ROLES);
  if (l.status !== 'pending_review') throw httpError(400, l.status === 'awaiting_payment' ? 'This listing has not been paid for yet.' : 'This listing has already been dealt with.');
  const nowMs = Date.now();
  if (decision === 'approve') {
    await supabase.from('listings').update({ status: 'live', starts_at: new Date(nowMs).toISOString(), ends_at: new Date(nowMs + l.days * 864e5).toISOString(), reviewed_at: new Date(nowMs).toISOString(), review_note: null }).eq('id', l.id);
    return { ok: true, status: 'live' };
  }
  if (decision !== 'reject') throw httpError(400, 'Choose approve or reject.');
  const why = listingBody(note, 300, 'The reason', { min: 3 });
  let refunded = null;
  if (refund_amount !== undefined && refund_amount !== null && refund_amount !== '') {
    if (!l.payment_id || !(Number(l.fee) > 0)) throw httpError(400, 'This listing had no fee, so there is nothing to refund.');
    refunded = (await recordRefund(session, { payment_id: l.payment_id, amount: refund_amount, note: refund_note || `Listing "${l.title}" not accepted: ${why}` })).refund_amount;
  }
  await supabase.from('listings').update({ status: 'rejected', review_note: why, reviewed_at: new Date(nowMs).toISOString() }).eq('id', l.id);
  return { ok: true, status: 'rejected', refunded };
}
async function listingsTakedown(session, { id, note }) {
  const { l } = await listingsOne(session, id);
  if (!listingLive(l, Date.now())) throw httpError(400, 'This listing is not live.');
  await supabase.from('listings').update({ status: 'removed', review_note: listingBody(note, 300, 'The reason', { min: 3 }), reviewed_at: new Date().toISOString() }).eq('id', l.id);
  return { ok: true };
}
async function listingsSetFeatured(session, { id, featured }) {
  const { l } = await listingsOne(session, id);
  await supabase.from('listings').update({ featured: !!featured }).eq('id', l.id);
  return { ok: true };
}
async function listingsDismissReports(session, { id }) {
  const { l } = await listingsOne(session, id);
  await supabase.from('listing_reports').delete().eq('listing_id', l.id);
  await supabase.from('listings').update({ reports: 0 }).eq('id', l.id);
  return { ok: true };
}
async function listingsSetSettings(session, b) {
  const org = await listingsOrg(session), patch = { updated_at: new Date().toISOString() };
  const num = (v, max, what) => { const n = Math.round(Number(v) * 100) / 100; if (!Number.isFinite(n) || n < 0 || n > max) throw httpError(400, `${what} must be between £0 and £${max}.`); return n; };
  if (b.intro_text !== undefined) patch.intro_text = gwText(b.intro_text, 300, 'The welcome line') || null;
  if (b.price_base !== undefined) patch.price_base = num(b.price_base, 50, 'The starting price');
  if (b.price_per_extra_week !== undefined) patch.price_per_extra_week = num(b.price_per_extra_week, 50, 'The price per extra week');
  if (b.price_per_image !== undefined) patch.price_per_image = num(b.price_per_image, 20, 'The price per picture');
  if (b.enabled !== undefined) {
    if (b.enabled && !org.slug) throw httpError(400, 'Give the parish page an address first (Admin → Parish page).');
    patch.enabled = !!b.enabled;
  }
  await listingSettings(org.id, { create: true });
  const { error } = await supabase.from('listings_settings').update(patch).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

Object.assign(actions, {
  public_listings: (s, b) => publicListings(b),
  public_listing_view: (s, b) => publicListingView(b),
  public_listing_contact: (s, b) => publicListingContact(b),
  public_listing_report: (s, b) => publicListingReport(b),
  public_heart: (s, b) => publicHeart(b),
  public_listing_create: (s, b) => publicListingCreate(b),
  public_listing_manage: (s, b) => publicListingManage(b),
  public_listing_withdraw: (s, b) => publicListingWithdraw(b),
  listings_get: (s) => listingsGet(s),
  listings_review: (s, b) => listingsReview(s, b),
  listings_takedown: (s, b) => listingsTakedown(s, b),
  listings_set_featured: (s, b) => listingsSetFeatured(s, b),
  listings_dismiss_reports: (s, b) => listingsDismissReports(s, b),
  listings_set_settings: (s, b) => listingsSetSettings(s, b),
});
READ_ONLY_PUBLIC.add('public_listings');

// ---------- Cash Recon: exactly what a seller should hand over ----------
// Before an Admin takes a seller's cash, this says how much that seller is holding that has not been reconciled: in total, per campaign, and sale by sale
// (oldest first, with a running total, so a part-payment can be seen to cover the first few sales). It also lists every seller who is holding cash, and what
// was reconciled with this seller lately, so the same cash is not counted twice.
async function cashPending(session, { seller_id } = {}) {
  requireOrgRole(session, ['admin', 'superadmin', 'finance']);
  const { data: camps } = await supabase.from('campaigns').select('id, name').eq('org_id', session.org_id).eq('binned', false);
  const campById = new Map((camps || []).map(c => [c.id, c])), campIds = [...campById.keys()];
  const { data: users } = await supabase.from('users').select('id, name, active').eq('org_id', session.org_id);
  const userBy = new Map((users || []).map(u => [u.id, u]));
  if (seller_id && !userBy.has(seller_id)) throw httpError(404, 'Seller not found');
  const pending = campIds.length ? await fetchAll(() => supabase.from('payments').select('id, seller_id, campaign_id, amount, created_at, payer_name, ticket_snapshot').eq('method', 'cash').eq('status', 'pending').in('campaign_id', campIds).order('created_at', { ascending: true }).order('id')) : [];
  const pennies = (n) => Math.round(Number(n) * 100);
  const by = new Map();   // seller -> { pennies, count, campaigns }
  for (const p of pending) {
    if (!p.seller_id || !userBy.has(p.seller_id)) continue;
    const e = by.get(p.seller_id) || { pennies: 0, count: 0, campaigns: new Set() };
    e.pennies += pennies(p.amount); e.count++; e.campaigns.add(p.campaign_id); by.set(p.seller_id, e);
  }
  const sellers = (users || []).filter(u => u.active !== false || by.has(u.id)).map(u => { const e = by.get(u.id); return { id: u.id, name: u.name, active: u.active !== false, total: e ? e.pennies / 100 : 0, count: e ? e.count : 0, campaigns: e ? e.campaigns.size : 0 }; })
    .sort((a, b) => (b.total - a.total) || String(a.name).localeCompare(String(b.name)));
  if (!seller_id) return { sellers };

  const mine = pending.filter(p => p.seller_id === seller_id);
  const tickets = await ticketsForPayments(mine.map(p => p.id), 'payment_id, ticket_number, tier_id, block_id');
  const { data: tiers } = campIds.length ? await supabase.from('tiers').select('id, name').in('campaign_id', campIds) : { data: [] };
  const { data: blocks } = campIds.length ? await supabase.from('ticket_blocks').select('id, number_prefix').in('campaign_id', campIds) : { data: [] };
  const groups = new Map();
  for (const p of mine) {
    if (!groups.has(p.campaign_id)) groups.set(p.campaign_id, { campaign_id: p.campaign_id, name: campById.get(p.campaign_id).name, pennies: 0, sales: [] });
    const g = groups.get(p.campaign_id);
    g.pennies += pennies(p.amount);
    g.sales.push({ id: p.id, amount: Number(p.amount), created_at: p.created_at, buyer: p.payer_name || '', what: groupTicketsForDisplay(p, tickets, tiers || [], blocks || []), running: g.pennies / 100 });
  }
  const campaigns = [...groups.values()].map(g => ({ campaign_id: g.campaign_id, name: g.name, total: g.pennies / 100, count: g.sales.length, oldest: g.sales[0].created_at, sales: g.sales })).sort((a, b) => String(a.oldest).localeCompare(String(b.oldest)));
  const { data: recs } = campIds.length ? await supabase.from('cash_recon').select('*').eq('seller_id', seller_id).in('campaign_id', campIds).order('created_at', { ascending: false }).limit(5) : { data: [] };
  const recIds = (recs || []).map(r => r.id);
  const { data: matched } = recIds.length ? await supabase.from('payments').select('cash_recon_batch_id, amount').in('cash_recon_batch_id', recIds) : { data: [] };
  const recent = (recs || []).map(r => { const ms = (matched || []).filter(m => m.cash_recon_batch_id === r.id); return { id: r.id, created_at: r.created_at, campaign: (campById.get(r.campaign_id) || {}).name || '', received: Number(r.amount_received), by: (userBy.get(r.confirmed_by) || {}).name || '', sales: ms.length, matched: Math.round(ms.reduce((s, m) => s + pennies(m.amount), 0)) / 100, surplus: Number(r.surplus_amount || 0), shortfall: Number(r.shortfall_amount || 0) }; });
  return { sellers, seller: { id: seller_id, name: userBy.get(seller_id).name, total: campaigns.reduce((s, c) => s + pennies(c.total), 0) / 100, count: mine.length, campaigns, recent } };
}
Object.assign(actions, { cash_pending: (s, b) => cashPending(s, b) });

// ---------- Light a Candle, and the Thursday email ----------
// A parishioner asks for candles to be lit at one of the parish's candle stands on a chosen day (any day of the next weeks, Monday to Sunday), and gives an
// offering of £1.50 to £5 a candle by card on the page. Requests for a week close on the cut-off (Wednesday midnight, as for the Repository), so the list for
// that week is complete when it goes out on Thursday. The office sees the list in Admin and ticks each one "lit"; on Thursday morning an email goes to the
// parish office with the candles for the coming week and the Repository orders for the coming weekend, as a reminder (the Admin screen is the real record).
// The payment is the ordinary SumUp card payment (a row in `payments`, held in one hidden campaign a month); the person's name and contact stay on the
// payment only. An optional intention ("who it is for") is private to the office: never in the email, and cleared a month after the day.
const CANDLE_ROLES = ['superadmin', 'admin', 'finance', 'priest'];
const CANDLE_DESK_ROLES = [...CANDLE_ROLES, 'volunteer'];   // a Volunteer sees the week's requests and ticks each candle as it is lit - nothing else
const CANDLE_MIN = 1.5, CANDLE_MAX = 5, CANDLE_SUGGESTED = [1.5, 2, 3, 5], CANDLE_MAX_CANDLES = 10, CANDLE_WEEKS_OFFERED = 4;
const candleRef = (n) => `CAN-${String(n).padStart(3, '0')}`;
const candleDefaultAltars = () => [{ id: 'mary', name: 'Altar of Our Lady', active: true }, { id: 'anthony', name: 'Altar of St Anthony of Padua', active: true }];

async function candleSettings(orgId, { create } = {}) {
  let { data } = await supabase.from('candle_settings').select('*').eq('org_id', orgId).maybeSingle();
  if (!data && create) {
    await supabase.from('candle_settings').upsert({ org_id: orgId }, { onConflict: 'org_id' });
    ({ data } = await supabase.from('candle_settings').select('*').eq('org_id', orgId).maybeSingle());
  }
  return data || { org_id: orgId, enabled: false, altars: candleDefaultAltars(), intro_text: null, cutoff_weekday: 3, cutoff_time: '23:59', next_ref: 1 };
}
const candleActiveAltars = (st) => (Array.isArray(st.altars) ? st.altars : []).filter(a => a && a.active !== false);
// The weeks on offer: the next Mondays whose cut-off has not passed, each with its seven days.
function candleWeeks(settings, tz, now) {
  const today = gwToday(tz, now), toMon = (1 - shopWeekdayOf(today) + 7) % 7, back = (1 - settings.cutoff_weekday + 7) % 7;
  const out = [];
  for (let w = 0; w < 10 && out.length < CANDLE_WEEKS_OFFERED; w++) {
    const monday = shopAddDays(today, toMon + 7 * w);
    const closesIso = gwLocalToIso(`${shopAddDays(monday, -back)}T${settings.cutoff_time}`, tz);
    if (!closesIso || new Date(closesIso) <= now) continue;
    out.push({ monday, closes_at: closesIso, label: `Week of ${shopDayLabel(monday)}`, dates: Array.from({ length: 7 }, (_, i) => { const d = shopAddDays(monday, i); return { date: d, label: shopDayLabel(d), short: new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' }) }; }) });
  }
  return out;
}
const candleCutoffText = (s) => `Requests for a week close on ${SHOP_WEEKDAYS[s.cutoff_weekday]} ${s.cutoff_time === '23:59' ? 'midnight' : shopTimeLabel(s.cutoff_time)}, so the list is ready for the Thursday before it.`;
async function candleMonthCampaign(orgId, today) {
  const month = today.slice(0, 7);
  const find = async () => { const { data } = await supabase.from('candle_months').select('campaign_id').eq('org_id', orgId).eq('month', month).maybeSingle(); return data ? data.campaign_id : null; };
  const have = await find();
  if (have) return have;
  const [y, m] = month.split('-').map(Number), last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const { data: c, error } = await supabase.from('campaigns').insert({ org_id: orgId, name: `Candles, ${label}`, kind: 'registration', age_restricted: false, public_only: false, public_page_enabled: false,
    active: true, is_draft: false, listed_on_gateway: false, keep_until: shopAddDays(last, 75), form_def: { candles: true, month } }).select().single();
  if (error || !c) throw httpError(500, 'Could not start your request — please try again.');
  const { error: linkErr } = await supabase.from('candle_months').insert({ org_id: orgId, month, campaign_id: c.id });
  if (linkErr) { await supabase.from('campaigns').delete().eq('id', c.id); const again = await find(); if (again) return again; throw httpError(500, 'Could not start your request — please try again.'); }
  return c.id;
}
// The intention is cleared a month after its day.
async function candlesSweep(orgId, now) {
  const cut = shopAddDays(now.toISOString().slice(0, 10), -30);
  await supabase.from('candle_requests').update({ intention: null }).eq('org_id', orgId).lt('light_date', cut).not('intention', 'is', null);
}

// ----- the public side
async function candleOrgBySlug(slug) {
  const s = String(slug == null ? '' : slug).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(s)) throw httpError(404, 'This page is not available.');
  const { data: org } = await supabase.from('organizations').select('id, name, display_name, timezone, slug, privacy_url').eq('slug', s).maybeSingle();
  if (!org) throw httpError(404, 'This page is not available.');
  const settings = await candleSettings(org.id);
  if (!settings.enabled || !candleActiveAltars(settings).length) throw httpError(404, 'Candle requests are not open right now.');
  return { org, settings, tz: gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London' };
}
async function publicCandles({ slug }) {
  const { org, settings, tz } = await candleOrgBySlug(slug);
  try { if ((await rateHit(`csweep:${org.id}`, 21600)) === 1) await candlesSweep(org.id, new Date()); } catch { /* housekeeping only */ }
  return {
    org: { name: org.display_name || org.name, privacy_url: org.privacy_url || null }, intro: settings.intro_text || null,
    altars: candleActiveAltars(settings).map(a => ({ id: a.id, name: a.name })),
    offering: { min: CANDLE_MIN, max: CANDLE_MAX, suggested: CANDLE_SUGGESTED }, max_candles: CANDLE_MAX_CANDLES,
    weeks: candleWeeks(settings, tz, new Date()).map(w => ({ monday: w.monday, label: w.label, dates: w.dates })),
    cutoff_text: candleCutoffText(settings),
  };
}
async function publicCandleRequest({ slug, light_date, altar_id, candles, per_candle, name, phone, email, intention, client_ref, website }) {
  if (website) return { ok: true, request_id: null, ref: '', status: 'awaiting_payment' };   // the hidden spam-trap box was filled in: pretend, store nothing
  if (clientIp && (await rateHit(`candle:${clientIp}`, 3600)) > 30) throw httpError(429, 'Too many requests from your connection — please try again later.');
  client_ref = cleanClientRef(client_ref);
  const { org, settings, tz } = await candleOrgBySlug(slug);
  if (client_ref) {   // a lost reply and a second tap must not light twice
    const { data: again } = await supabase.from('candle_requests').select('*').eq('org_id', org.id).eq('client_ref', client_ref).maybeSingle();
    if (again) {
      const { data: pay } = again.payment_id ? await supabase.from('payments').select('link_url').eq('id', again.payment_id).maybeSingle() : { data: null };
      return { ok: true, request_id: again.id, ref: candleRef(again.ref_no), status: again.status, total: Number(again.total), pay_url: again.status === 'awaiting_payment' && pay ? pay.link_url : null, replay: true };
    }
  }
  const cleanedName = cleanName(name, 'Your name');
  if (!cleanedName) throw httpError(400, 'Please enter your name.');
  const hasPhone = !!String(phone || '').trim(), hasEmail = !!String(email || '').trim();
  if (!hasPhone && !hasEmail) throw httpError(400, 'Please give a mobile number or an email address, so we can reach you if there is a problem.');
  const phoneV = hasPhone ? validateRegPhone(phone, 'your mobile number') : null;
  const emailV = hasEmail ? validateRegEmail(email, 'your email address') : null;
  const altar = candleActiveAltars(settings).find(a => a.id === altar_id);
  if (!altar) throw httpError(400, 'Please choose where the candle should be lit.');
  const week = candleWeeks(settings, tz, new Date()).find(w => w.dates.some(d => d.date === light_date));
  if (!week) throw httpError(409, 'That day is no longer open for requests — please choose another.');
  const n = Number(candles);
  if (!Number.isInteger(n) || n < 1 || n > CANDLE_MAX_CANDLES) throw httpError(400, `Please choose from 1 to ${CANDLE_MAX_CANDLES} candles.`);
  const each = Math.round(Number(per_candle) * 100) / 100;
  if (!Number.isFinite(each) || each < CANDLE_MIN || each > CANDLE_MAX) throw httpError(400, `The offering for each candle is from £${CANDLE_MIN.toFixed(2)} to £${CANDLE_MAX.toFixed(2)}.`);
  const total = Math.round(each * 100) * n / 100;
  const why = intention ? listingBody(intention, 120, 'The intention') : '';
  await enforcePublicPurchaseLimits(emailV || phoneV, 1);
  const today = gwToday(tz, new Date());
  const campaignId = await candleMonthCampaign(org.id, today);
  const { data: pay, error: payErr } = await supabase.from('payments').insert({ campaign_id: campaignId, method: 'link', amount: total, status: 'pending', seller_id: null, payer_name: cleanedName, contact_value: emailV || phoneV, client_ip: clientIp || null }).select().single();
  if (payErr) throw httpError(500, 'Could not start your payment — please try again.');
  const voidPayment = (w) => supabase.from('payments').update({ status: 'void', voided: true, void_reason: w }).eq('id', pay.id);
  const { data: refData, error: refErr } = await supabase.rpc('candle_next_ref', { p_org: org.id });
  const refNo = Array.isArray(refData) ? refData[0] : refData;
  if (refErr || !refNo) { await voidPayment('request not saved'); throw httpError(500, 'Could not save your request — please try again.'); }
  const { data: row, error } = await supabase.from('candle_requests').insert({ org_id: org.id, ref_no: refNo, payment_id: pay.id, light_date, altar_id: altar.id, altar_name: altar.name, candles: n, per_candle: each, total, intention: why || null, client_ref, status: 'awaiting_payment' }).select().single();
  if (error || !row) { await voidPayment('request not saved'); throw httpError(500, 'Could not save your request — please try again.'); }
  const created = await createSumupCheckout({ payment_id: pay.id, refSuffix: '', amount: total, campaignName: 'Candles', ticketNumbers: [candleRef(refNo)],
    description: `Candles ${candleRef(refNo)}, ${altar.name}`, redirectUrl: `${baseUrl}/candles.html?request=${row.id}` });
  if (!created.ok) { await supabase.from('candle_requests').update({ status: 'cancelled', cancel_reason: 'Could not start the payment', cancelled_at: new Date().toISOString() }).eq('id', row.id); await voidPayment('could not create SumUp payment link'); throw httpError(502, created.message); }
  await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url }).eq('id', pay.id);
  return { ok: true, request_id: row.id, ref: candleRef(refNo), status: 'awaiting_payment', total, pay_url: created.pay_url };
}
async function publicCandleStatus({ request_id }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(request_id || ''))) throw httpError(400, 'request is required');
  let { data: r } = await supabase.from('candle_requests').select('*').eq('id', request_id).maybeSingle();
  if (!r) throw httpError(404, 'Request not found');
  let pay = null;
  if (r.payment_id) {
    ({ data: pay } = await supabase.from('payments').select('*').eq('id', r.payment_id).maybeSingle());
    if (pay && r.status === 'awaiting_payment') { try { await syncCheckout(pay); } catch { /* SumUp unreachable: show what we know */ } ({ data: r } = await supabase.from('candle_requests').select('*').eq('id', request_id).maybeSingle()); }
  }
  const { data: org } = await supabase.from('organizations').select('name, display_name, slug').eq('id', r.org_id).maybeSingle();
  return { ref: candleRef(r.ref_no), status: r.status, date_label: shopDayLabel(String(r.light_date)), altar: r.altar_name, candles: r.candles, per_candle: Number(r.per_candle), total: Number(r.total),
    pay_url: r.status === 'awaiting_payment' && pay ? pay.link_url : null, org_name: org ? (org.display_name || org.name) : '', org_slug: org ? org.slug : null };
}
async function candlePaid(payment) {
  try {
    const { data: r } = await supabase.from('candle_requests').select('id, status').eq('payment_id', payment.id).maybeSingle();
    if (r && (r.status === 'awaiting_payment' || (r.status === 'cancelled'))) await supabase.from('candle_requests').update({ status: 'paid', paid_at: new Date().toISOString(), cancel_reason: null, cancelled_at: null }).eq('id', r.id);
  } catch { /* the payment itself is already recorded; the office can see the request */ }
}
async function candleFailed(payment) {
  try {
    const { data: r } = await supabase.from('candle_requests').select('id, status').eq('payment_id', payment.id).maybeSingle();
    if (r && r.status === 'awaiting_payment') await supabase.from('candle_requests').update({ status: 'cancelled', cancel_reason: 'Payment not completed', cancelled_at: new Date().toISOString() }).eq('id', r.id);
  } catch { /* the sweep will try again */ }
}

// ----- the office side
async function candlesOrg(session, roles = CANDLE_ROLES) {
  requireOrgRole(session, roles);
  const { data: org } = await supabase.from('organizations').select('id, name, slug, timezone, contact_email').eq('id', session.org_id).maybeSingle();
  if (!org) throw httpError(404, 'Organisation not found');
  if (!gwValidTimezone(org.timezone)) org.timezone = 'Europe/London';
  return org;
}
const mailReady = () => !!(mailer || (process.env.MAIL_USER && process.env.MAIL_APP_PASSWORD));
async function digestRow(orgId, { create } = {}) {
  let { data } = await supabase.from('weekly_digest').select('*').eq('org_id', orgId).maybeSingle();
  if (!data && create) { await supabase.from('weekly_digest').upsert({ org_id: orgId }, { onConflict: 'org_id' }); ({ data } = await supabase.from('weekly_digest').select('*').eq('org_id', orgId).maybeSingle()); }
  return data || { org_id: orgId, enabled: false, to_email: null, last_week_start: null, last_sent_at: null, last_status: null, last_note: null, last_attempt_at: null };
}
function digestShape(d, org) {
  return { enabled: !!d.enabled, to_email: d.to_email || '', sends_to: d.to_email || org.contact_email || '', mail_ready: mailReady(), last_sent_at: d.last_sent_at || null, last_attempt_at: d.last_attempt_at || null, last_status: d.last_status || null, last_note: d.last_note || '', last_week_start: d.last_week_start || null };
}
async function candlesGet(session) {
  const org = await candlesOrg(session, CANDLE_DESK_ROLES), settings = await candleSettings(org.id, { create: true }), now = new Date();
  try { await candlesSweep(org.id, now); } catch { /* housekeeping only */ }
  const dg = await digestRow(org.id, { create: true });
  const today = gwToday(org.timezone, now), nextMonday = shopAddDays(today, ((1 - shopWeekdayOf(today) + 7) % 7) || 7);
  return {
    org: { name: org.name, slug: org.slug || '', page_path: org.slug ? `/candles/${org.slug}` : null, timezone: org.timezone },
    settings: { enabled: !!settings.enabled, altars: Array.isArray(settings.altars) ? settings.altars : candleDefaultAltars(), intro_text: settings.intro_text || '', cutoff_weekday: settings.cutoff_weekday, cutoff_time: settings.cutoff_time },
    can_manage: session.role !== 'volunteer',
    digest: digestShape(dg, org), next_monday: nextMonday, this_monday: shopAddDays(today, -((shopWeekdayOf(today) + 6) % 7)),
  };
}
async function candlesWeek(session, { monday } = {}) {
  const org = await candlesOrg(session, CANDLE_DESK_ROLES);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(monday || '')) || shopWeekdayOf(String(monday)) !== 1) throw httpError(400, 'Choose a Monday.');
  const { data: rows } = await supabase.from('candle_requests').select('*').eq('org_id', org.id).gte('light_date', monday).lte('light_date', shopAddDays(monday, 6)).order('ref_no', { ascending: true }).limit(2000);
  const payIds = (rows || []).map(r => r.payment_id).filter(Boolean);
  const { data: pays } = payIds.length ? await supabase.from('payments').select('id, payer_name, contact_value, status, refund_amount').in('id', payIds) : { data: [] };
  const payOf = new Map((pays || []).map(p => [p.id, p]));
  const out = (rows || []).map(r => { const p = payOf.get(r.payment_id); return { id: r.id, ref: candleRef(r.ref_no), status: r.status, date: String(r.light_date), date_label: shopDayLabel(String(r.light_date)), altar: r.altar_name, candles: r.candles, per_candle: Number(r.per_candle), total: Number(r.total),
    name: p ? (p.payer_name || '(details cleared)') : '', contact: p ? (p.contact_value || '') : '', intention: r.intention || '', lit_at: r.lit_at, cancel_reason: r.cancel_reason || '', refunded: p && p.refund_amount ? Number(p.refund_amount) : 0, payment_id: r.payment_id }; });
  const live = out.filter(r => r.status === 'paid' || r.status === 'lit');
  return { monday, label: `Week of ${shopDayLabel(monday)}`, requests: out, totals: { requests: live.length, candles: live.reduce((s, r) => s + r.candles, 0), to_light: live.filter(r => r.status === 'paid').reduce((s, r) => s + r.candles, 0), offered: Math.round(live.reduce((s, r) => s + r.total * 100, 0)) / 100 } };
}
async function candlesMark(session, { id, lit }) {
  const org = await candlesOrg(session, CANDLE_DESK_ROLES);
  const { data: r } = await supabase.from('candle_requests').select('id, status').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!r) throw httpError(404, 'Request not found');
  if (!['paid', 'lit'].includes(r.status)) throw httpError(400, r.status === 'awaiting_payment' ? 'This request has not been paid yet.' : 'This request was cancelled.');
  await supabase.from('candle_requests').update(lit ? { status: 'lit', lit_at: new Date().toISOString() } : { status: 'paid', lit_at: null }).eq('id', r.id);
  return { ok: true, status: lit ? 'lit' : 'paid' };
}
async function candlesCancel(session, { id, reason, refund_amount, refund_note }) {
  const org = await candlesOrg(session);
  const { data: r } = await supabase.from('candle_requests').select('id, status, payment_id, ref_no').eq('id', id).eq('org_id', org.id).maybeSingle();
  if (!r) throw httpError(404, 'Request not found');
  if (r.status === 'cancelled') throw httpError(400, 'This request is already cancelled.');
  const why = gwText(reason, 150, 'The reason', { required: true });
  let refunded = null;
  if (refund_amount !== undefined && refund_amount !== null && refund_amount !== '') {
    if (!r.payment_id || !['paid', 'lit'].includes(r.status)) throw httpError(400, 'This request was not paid, so there is nothing to refund.');
    refunded = (await recordRefund(session, { payment_id: r.payment_id, amount: refund_amount, note: refund_note || `Candles ${candleRef(r.ref_no)} cancelled: ${why}` })).refund_amount;
  }
  await supabase.from('candle_requests').update({ status: 'cancelled', cancel_reason: `Cancelled by the office: ${why}`, cancelled_at: new Date().toISOString() }).eq('id', r.id);
  return { ok: true, status: 'cancelled', refunded };
}
async function candlesSetSettings(session, b) {
  const org = await candlesOrg(session), patch = { updated_at: new Date().toISOString() };
  const current = await candleSettings(org.id, { create: true });
  if (b.intro_text !== undefined) patch.intro_text = gwText(b.intro_text, 300, 'The welcome line') || null;
  if (b.cutoff_weekday !== undefined) { const d = Number(b.cutoff_weekday); if (!Number.isInteger(d) || d < 0 || d > 6) throw httpError(400, 'Choose the day requests close.'); patch.cutoff_weekday = d; }
  if (b.cutoff_time !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.cutoff_time))) throw httpError(400, 'Give the closing time like 23:59.'); patch.cutoff_time = String(b.cutoff_time); }
  if (b.altars !== undefined) {
    if (!Array.isArray(b.altars) || !b.altars.length || b.altars.length > 4) throw httpError(400, 'Add from one to four candle stands.');
    const seen = new Set();
    patch.altars = b.altars.map(a => { let id = String((a && a.id) || '').trim(); if (!/^[a-z0-9]{2,12}$/.test(id) || seen.has(id)) id = 'a' + crypto.randomBytes(3).toString('hex'); seen.add(id); return { id, name: gwText(a && a.name, 50, 'The name of the candle stand', { required: true }), active: !(a && a.active === false) }; });
  }
  if (b.enabled !== undefined) {
    if (b.enabled) {
      if (!org.slug) throw httpError(400, 'Give the parish page an address first (Admin → Parish page).');
      if (!candleActiveAltars({ altars: patch.altars || current.altars }).length) throw httpError(400, 'Switch on at least one candle stand before opening.');
    }
    patch.enabled = !!b.enabled;
  }
  const { error } = await supabase.from('candle_settings').update(patch).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}

// ----- the Thursday email
let mailer = null;   // tests put a stand-in here; otherwise the parish Gmail account sends it (MAIL_USER and MAIL_APP_PASSWORD, set once in Netlify)
exports.setMailer = (fn) => { mailer = fn; };
async function sendMail(msg) {
  if (mailer) return mailer(msg);
  const nodemailer = require('nodemailer');
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_APP_PASSWORD } });
  return tr.sendMail({ from: `"${process.env.MAIL_FROM_NAME || 'Parish Campaigns'}" <${process.env.MAIL_USER}>`, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
}
const digestEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Everything the volunteer needs and nothing more: names, altars, days, candle counts, order references and items. No phone numbers, no email
// addresses, and never an intention.
async function digestContent(org, monday) {
  const tz = org.timezone, sunday = shopAddDays(monday, 6), sat = shopAddDays(monday, 5);
  const { data: reqs } = await supabase.from('candle_requests').select('*').eq('org_id', org.id).gte('light_date', monday).lte('light_date', sunday).in('status', ['paid', 'lit']).order('ref_no', { ascending: true }).limit(2000);
  const payIds = [...(reqs || []).map(r => r.payment_id)].filter(Boolean);
  const { data: orders } = await supabase.from('repository_orders').select('*').eq('org_id', org.id).gte('collect_date', sat).lte('collect_date', sunday).in('status', ['paid', 'prepared']).order('ref_no', { ascending: true }).limit(2000);
  const orderIds = (orders || []).map(o => o.id);
  const { data: lines } = orderIds.length ? await supabase.from('repository_order_lines').select('order_id, item_name, qty').in('order_id', orderIds) : { data: [] };
  const orderPay = [...(orders || []).map(o => o.payment_id)].filter(Boolean);
  const allPay = [...new Set([...payIds, ...orderPay])];
  const { data: pays } = allPay.length ? await supabase.from('payments').select('id, payer_name').in('id', allPay) : { data: [] };
  const nameOf = new Map((pays || []).map(p => [p.id, p.payer_name || '(name cleared)']));
  // candles: day, then candle stand
  const days = new Map();
  for (const r of reqs || []) { const d = String(r.light_date); if (!days.has(d)) days.set(d, new Map()); const al = days.get(d); if (!al.has(r.altar_name)) al.set(r.altar_name, []); al.get(r.altar_name).push({ name: nameOf.get(r.payment_id) || '', n: r.candles, lit: r.status === 'lit' }); }
  const candleTotal = (reqs || []).reduce((s, r) => s + r.candles, 0);
  // repository: collection Mass, then order
  const slots = new Map();
  for (const o of orders || []) { if (!slots.has(o.slot_label)) slots.set(o.slot_label, []); slots.get(o.slot_label).push({ ref: shopRef(o.ref_no), name: nameOf.get(o.payment_id) || '', lines: (lines || []).filter(l => l.order_id === o.id).map(l => ({ name: l.item_name, qty: l.qty })) }); }
  const pick = new Map();
  for (const l of lines || []) pick.set(l.item_name, (pick.get(l.item_name) || 0) + l.qty);
  const title = `${org.name}: Thursday list`, weekLabel = `Week of ${shopDayLabel(monday)}`;
  const t = [title, weekLabel, '', `LIGHT A CANDLE: ${(reqs || []).length} request${(reqs || []).length === 1 ? '' : 's'}, ${candleTotal} candle${candleTotal === 1 ? '' : 's'}`];
  const h = [`<h2 style="margin:0 0 4px">${digestEsc(title)}</h2><p style="margin:0 0 16px;color:#555">${digestEsc(weekLabel)}</p>`, `<h3 style="margin:16px 0 6px">Light a candle: ${(reqs || []).length} request${(reqs || []).length === 1 ? '' : 's'}, ${candleTotal} candle${candleTotal === 1 ? '' : 's'}</h3>`];
  if (!days.size) { t.push('No candle requests for this week.'); h.push('<p>No candle requests for this week.</p>'); }
  for (const d of [...days.keys()].sort()) {
    t.push('', shopDayLabel(d)); h.push(`<p style="margin:10px 0 2px"><b>${digestEsc(shopDayLabel(d))}</b></p>`);
    for (const [altar, list] of days.get(d)) {
      const n = list.reduce((s, x) => s + x.n, 0);
      t.push(`  ${altar} (${n} candle${n === 1 ? '' : 's'}): ${list.map(x => `${x.name} x${x.n}${x.lit ? ' (lit)' : ''}`).join('; ')}`);
      h.push(`<p style="margin:0 0 4px 12px">${digestEsc(altar)} <span style="color:#555">(${n} candle${n === 1 ? '' : 's'})</span>: ${list.map(x => `${digestEsc(x.name)} &times;${x.n}${x.lit ? ' (lit)' : ''}`).join('; ')}</p>`);
    }
  }
  t.push('', `REPOSITORY ORDERS FOR THE WEEKEND (${shopDayLabel(sat)} and ${shopDayLabel(sunday)}): ${(orders || []).length} paid order${(orders || []).length === 1 ? '' : 's'}`);
  h.push(`<h3 style="margin:20px 0 6px">Repository orders for the weekend (${digestEsc(shopDayLabel(sat))} and ${digestEsc(shopDayLabel(sunday))}): ${(orders || []).length} paid order${(orders || []).length === 1 ? '' : 's'}</h3>`);
  if (!slots.size) { t.push('No paid orders yet for this weekend.'); h.push('<p>No paid orders yet for this weekend.</p>'); }
  for (const label of [...slots.keys()].sort()) {
    t.push('', label); h.push(`<p style="margin:10px 0 2px"><b>${digestEsc(label)}</b></p>`);
    for (const o of slots.get(label)) { const what = o.lines.map(l => `${l.qty} x ${l.name}`).join(', '); t.push(`  ${o.ref}  ${o.name}: ${what}`); h.push(`<p style="margin:0 0 4px 12px"><b>${digestEsc(o.ref)}</b> ${digestEsc(o.name)}: ${digestEsc(o.lines.map(l => `${l.qty} × ${l.name}`).join(', '))}</p>`); }
  }
  if (pick.size) {
    const items = [...pick.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    t.push('', 'All the items to get out: ' + items.map(([n, q]) => `${n} x${q}`).join('; ')); h.push(`<p style="margin:12px 0 2px"><b>All the items to get out:</b> ${digestEsc(items.map(([n, q]) => `${n} ×${q}`).join('; '))}</p>`);
  }
  const foot = 'This is a reminder. The full lists (including any intentions for candles) are in the parish Campaigns screen, under Admin: Candles and Repository. Orders not yet paid are not included.';
  t.push('', foot); h.push(`<p style="margin:20px 0 0;color:#555;font-size:13px">${digestEsc(foot)}</p>`);
  return { subject: `Thursday list: ${weekLabel}`, text: t.join('\n'), html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111">${h.join('')}</div>`, counts: { requests: (reqs || []).length, candles: candleTotal, orders: (orders || []).length } };
}
// Sends the email for one organisation. A normal (scheduled) run only sends on a Thursday morning (8 o'clock or after, the parish's own time), once a week,
// and only if it is switched on; a forced run (the "Send now" button) always sends. The result is written down either way, so the office can see it.
async function digestSend(orgId, { force, now } = {}) {
  now = now || new Date();
  const { data: org } = await supabase.from('organizations').select('id, name, display_name, timezone, contact_email').eq('id', orgId).maybeSingle();
  if (!org) return { skipped: 'no organisation' };
  const tz = gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London';
  org.timezone = tz; org.name = org.display_name || org.name;
  const row = await digestRow(orgId, { create: true });
  const today = gwToday(tz, now), dow = shopWeekdayOf(today), monday = shopAddDays(today, ((1 - dow + 7) % 7) || 7);
  if (!force) {
    if (!row.enabled) return { skipped: 'switched off' };
    const hour = gwParts(now.getTime(), tz).h;
    if (dow !== 4 || hour < 8) return { skipped: 'not Thursday morning yet' };
    if (row.last_week_start && String(row.last_week_start) === monday && row.last_status === 'sent') return { skipped: 'already sent this week' };
  }
  const to = row.to_email || org.contact_email;
  const record = async (patch) => { await supabase.from('weekly_digest').update({ ...patch, last_attempt_at: now.toISOString(), updated_at: now.toISOString() }).eq('org_id', orgId); };
  if (!to) { await record({ last_status: 'failed', last_note: 'There is no email address to send it to.' }); return { ok: false, error: 'There is no email address to send it to.' }; }
  if (!mailReady()) { await record({ last_status: 'failed', last_note: 'Email sending has not been set up yet.' }); return { ok: false, error: 'Email sending has not been set up yet.' }; }
  try {
    const c = await digestContent(org, monday);
    await sendMail({ to, subject: c.subject, text: c.text, html: c.html });
    await record({ last_status: 'sent', last_sent_at: now.toISOString(), last_week_start: monday, last_note: `Sent to ${to}: ${c.counts.requests} candle request${c.counts.requests === 1 ? '' : 's'}, ${c.counts.orders} repository order${c.counts.orders === 1 ? '' : 's'}.` });
    return { ok: true, to, counts: c.counts };
  } catch (e) {
    const msg = String(e && e.message || 'The email could not be sent.').slice(0, 250);
    await record({ last_status: 'failed', last_note: msg });
    return { ok: false, error: msg };
  }
}
// Called by the scheduled function three times on Thursday mornings (so a failed attempt is tried again an hour later).
exports.runWeeklyDigests = async (now) => {
  const { data: rows } = await supabase.from('weekly_digest').select('org_id').eq('enabled', true);
  const out = [];
  for (const r of rows || []) { try { out.push({ org: r.org_id, ...(await digestSend(r.org_id, { now })) }); } catch (e) { out.push({ org: r.org_id, ok: false, error: String(e && e.message) }); } }
  return out;
};
async function digestSetSettings(session, b) {
  const org = await candlesOrg(session);
  const patch = { updated_at: new Date().toISOString() };
  if (b.to_email !== undefined) patch.to_email = String(b.to_email || '').trim() ? validateRegEmail(b.to_email, 'the email address') : null;
  if (b.enabled !== undefined) patch.enabled = !!b.enabled;
  await digestRow(org.id, { create: true });
  const { error } = await supabase.from('weekly_digest').update(patch).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
async function digestSendNow(session) {
  const org = await candlesOrg(session);
  if (!mailReady()) throw httpError(400, 'Email sending has not been set up yet. It needs the parish Gmail account and an app password added once in Netlify (the steps are in the Admin screen).');
  const r = await digestSend(org.id, { force: true });
  if (!r.ok) throw httpError(502, r.error || 'The email could not be sent.');
  return { ok: true, to: r.to, counts: r.counts };
}
async function digestPreview(session) {
  const org = await candlesOrg(session);
  const { data: o } = await supabase.from('organizations').select('id, name, display_name, timezone').eq('id', org.id).maybeSingle();
  const tz = org.timezone, today = gwToday(tz, new Date()), monday = shopAddDays(today, ((1 - shopWeekdayOf(today) + 7) % 7) || 7);
  const c = await digestContent({ id: org.id, name: o.display_name || o.name, timezone: tz }, monday);
  return { subject: c.subject, text: c.text, counts: c.counts };
}

Object.assign(actions, {
  public_candles: (s, b) => publicCandles(b),
  public_candle_request: (s, b) => publicCandleRequest(b),
  public_candle_status: (s, b) => publicCandleStatus(b),
  candles_get: (s) => candlesGet(s),
  candles_week: (s, b) => candlesWeek(s, b),
  candles_mark: (s, b) => candlesMark(s, b),
  candles_cancel: (s, b) => candlesCancel(s, b),
  candles_set_settings: (s, b) => candlesSetSettings(s, b),
  digest_set: (s, b) => digestSetSettings(s, b),
  digest_send_now: (s) => digestSendNow(s),
  digest_preview: (s) => digestPreview(s),
});
READ_ONLY_PUBLIC.add('public_candles');

// ---------- Make a Donation ----------
// A parishioner gives any amount from £1 to £5,000 (£10 suggested) by card, on a page of their own: /donate/<address>. Nothing else is asked: a name and a
// way to be reached are both optional. The payment is the ordinary SumUp card payment (a row in `payments`, held in one hidden campaign a month, so
// refunds, the SumUp check and the nightly clearing of personal details all work as for everything else). The donations table holds only the
// reference, amount and status; the giver's name and contact stay on the payment.
const DONATION_ROLES = ['superadmin', 'admin', 'finance', 'priest'];
const DONATION_MIN = 1, DONATION_MAX = 5000, DONATION_SUGGESTED = 10, DONATION_QUICK = [10, 20, 50, 100];
const donationRef = (n) => `DON-${String(n).padStart(3, '0')}`;
const DONATION_MAX_PURPOSES = 8, DONATION_PURPOSE_MAX = 100, DONATION_PURPOSE_LABEL_MAX = 40;
const donationPurposes = (st) => (Array.isArray(st.purposes) ? st.purposes : []).filter(p => typeof p === 'string' && p.trim()).slice(0, DONATION_MAX_PURPOSES);
async function donationSettings(orgId, { create } = {}) {
  let { data } = await supabase.from('donation_settings').select('*').eq('org_id', orgId).maybeSingle();
  if (!data && create) {
    await supabase.from('donation_settings').upsert({ org_id: orgId }, { onConflict: 'org_id' });
    ({ data } = await supabase.from('donation_settings').select('*').eq('org_id', orgId).maybeSingle());
  }
  return data || { org_id: orgId, enabled: false, intro_text: null, next_ref: 1 };
}
async function donationMonthCampaign(orgId, today) {
  const month = today.slice(0, 7);
  const find = async () => { const { data } = await supabase.from('donation_months').select('campaign_id').eq('org_id', orgId).eq('month', month).maybeSingle(); return data ? data.campaign_id : null; };
  const have = await find();
  if (have) return have;
  const [y, m] = month.split('-').map(Number), last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const { data: c, error } = await supabase.from('campaigns').insert({ org_id: orgId, name: `Donations, ${label}`, kind: 'registration', age_restricted: false, public_only: false, public_page_enabled: false,
    active: true, is_draft: false, listed_on_gateway: false, keep_until: shopAddDays(last, 75), form_def: { donations: true, month } }).select().single();
  if (error || !c) throw httpError(500, 'Could not start your donation — please try again.');
  const { error: linkErr } = await supabase.from('donation_months').insert({ org_id: orgId, month, campaign_id: c.id });
  if (linkErr) { await supabase.from('campaigns').delete().eq('id', c.id); const again = await find(); if (again) return again; throw httpError(500, 'Could not start your donation — please try again.'); }
  return c.id;
}
async function donationOrgBySlug(slug) {
  const s = String(slug == null ? '' : slug).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(s)) throw httpError(404, 'This page is not available.');
  const { data: org } = await supabase.from('organizations').select('id, name, display_name, timezone, slug, privacy_url, contact_email').eq('slug', s).maybeSingle();
  if (!org) throw httpError(404, 'This page is not available.');
  const settings = await donationSettings(org.id);
  if (!settings.enabled) throw httpError(404, 'Donations are not open right now.');
  return { org, settings, tz: gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London' };
}
async function publicDonationInfo({ slug }) {
  const { org, settings } = await donationOrgBySlug(slug);
  return { org: { name: org.display_name || org.name, privacy_url: org.privacy_url || null, contact_email: org.contact_email || null }, intro: settings.intro_text || null, amount: { min: DONATION_MIN, max: DONATION_MAX, suggested: DONATION_SUGGESTED, quick: DONATION_QUICK }, purposes: donationPurposes(settings) };
}
async function publicDonationCreate({ slug, amount, purpose, name, contact, client_ref, website }) {
  if (website) return { ok: true, donation_id: null, ref: '', status: 'awaiting_payment' };   // the hidden spam-trap box was filled in: pretend, store nothing
  if (clientIp && (await rateHit(`donate:${clientIp}`, 3600)) > 30) throw httpError(429, 'Too many requests from your connection — please try again later.');
  client_ref = cleanClientRef(client_ref);
  const { org, tz } = await donationOrgBySlug(slug);
  if (client_ref) {   // a lost reply and a second tap must not give twice
    const { data: again } = await supabase.from('donations').select('*').eq('org_id', org.id).eq('client_ref', client_ref).maybeSingle();
    if (again) {
      const { data: pay } = again.payment_id ? await supabase.from('payments').select('link_url').eq('id', again.payment_id).maybeSingle() : { data: null };
      return { ok: true, donation_id: again.id, ref: donationRef(again.ref_no), status: again.status, amount: Number(again.amount), pay_url: again.status === 'awaiting_payment' && pay ? pay.link_url : null, replay: true };
    }
  }
  const raw = String(amount == null ? '' : amount).replace(/[£,\s]/g, '');
  const value = Math.round(Number(raw) * 100) / 100;
  if (raw === '' || !Number.isFinite(value)) throw httpError(400, 'Please enter the amount you would like to give.');
  if (value < DONATION_MIN || value > DONATION_MAX) throw httpError(400, `A donation can be from £${DONATION_MIN.toFixed(2)} to £${DONATION_MAX.toLocaleString('en-GB')}.00. For a larger gift, please contact the parish office.`);
  const cleanedName = cleanName(name, 'Your name') || null;
  const purposeV = gwText(purpose, DONATION_PURPOSE_MAX, 'What your gift is for') || null;
  let contactV = null;
  if (String(contact || '').trim()) contactV = String(contact).includes('@') ? validateRegEmail(contact, 'your email address') : validateRegPhone(contact, 'your mobile number');
  await enforcePublicPurchaseLimits(contactV, 1);
  const campaignId = await donationMonthCampaign(org.id, gwToday(tz, new Date()));
  const { data: pay, error: payErr } = await supabase.from('payments').insert({ campaign_id: campaignId, method: 'link', amount: value, status: 'pending', seller_id: null, payer_name: cleanedName, contact_value: contactV, client_ip: clientIp || null }).select().single();
  if (payErr) throw httpError(500, 'Could not start your payment — please try again.');
  const voidPayment = (w) => supabase.from('payments').update({ status: 'void', voided: true, void_reason: w }).eq('id', pay.id);
  const { data: refData, error: refErr } = await supabase.rpc('donation_next_ref', { p_org: org.id });
  const refNo = Array.isArray(refData) ? refData[0] : refData;
  if (refErr || !refNo) { await voidPayment('donation not saved'); throw httpError(500, 'Could not save your donation — please try again.'); }
  const { data: row, error } = await supabase.from('donations').insert({ org_id: org.id, ref_no: refNo, payment_id: pay.id, amount: value, purpose: purposeV, client_ref, status: 'awaiting_payment' }).select().single();
  if (error || !row) { await voidPayment('donation not saved'); throw httpError(500, 'Could not save your donation — please try again.'); }
  const created = await createSumupCheckout({ payment_id: pay.id, refSuffix: '', amount: value, campaignName: 'Donation', ticketNumbers: [donationRef(refNo)],
    description: `Donation ${donationRef(refNo)}${purposeV ? ' · ' + purposeV : ''}`, redirectUrl: `${baseUrl}/donate.html?donation=${row.id}` });
  if (!created.ok) { await supabase.from('donations').update({ status: 'cancelled', cancel_reason: 'Could not start the payment', cancelled_at: new Date().toISOString() }).eq('id', row.id); await voidPayment('could not create SumUp payment link'); throw httpError(502, created.message); }
  await supabase.from('payments').update({ sumup_checkout_id: created.checkout_id, sumup_checkout_ref: created.ref, link_url: created.pay_url }).eq('id', pay.id);
  return { ok: true, donation_id: row.id, ref: donationRef(refNo), status: 'awaiting_payment', amount: value, pay_url: created.pay_url };
}
async function publicDonationStatus({ donation_id }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(donation_id || ''))) throw httpError(400, 'donation is required');
  let { data: r } = await supabase.from('donations').select('*').eq('id', donation_id).maybeSingle();
  if (!r) throw httpError(404, 'Donation not found');
  let pay = null;
  if (r.payment_id) {
    ({ data: pay } = await supabase.from('payments').select('*').eq('id', r.payment_id).maybeSingle());
    if (pay && r.status === 'awaiting_payment') { try { await syncCheckout(pay); } catch { /* SumUp unreachable: show what we know */ } ({ data: r } = await supabase.from('donations').select('*').eq('id', donation_id).maybeSingle()); }
  }
  const { data: org } = await supabase.from('organizations').select('name, display_name, slug').eq('id', r.org_id).maybeSingle();
  return { ref: donationRef(r.ref_no), status: r.status, amount: Number(r.amount), purpose: r.purpose || null, pay_url: r.status === 'awaiting_payment' && pay ? pay.link_url : null, org_name: org ? (org.display_name || org.name) : '', org_slug: org ? org.slug : null };
}
async function donationPaid(payment) {
  try {
    const { data: r } = await supabase.from('donations').select('id, status').eq('payment_id', payment.id).maybeSingle();
    if (r && (r.status === 'awaiting_payment' || r.status === 'cancelled')) await supabase.from('donations').update({ status: 'paid', paid_at: new Date().toISOString(), cancel_reason: null, cancelled_at: null }).eq('id', r.id);
  } catch { /* the payment itself is already recorded; the office can see the donation */ }
}
async function donationFailed(payment) {
  try {
    const { data: r } = await supabase.from('donations').select('id, status').eq('payment_id', payment.id).maybeSingle();
    if (r && r.status === 'awaiting_payment') await supabase.from('donations').update({ status: 'cancelled', cancel_reason: 'Payment not completed', cancelled_at: new Date().toISOString() }).eq('id', r.id);
  } catch { /* nothing more to do: the payment is already marked failed */ }
}

// ----- the office side
async function donationsOrg(session) {
  requireOrgRole(session, DONATION_ROLES);
  const { data: org } = await supabase.from('organizations').select('id, name, slug, timezone').eq('id', session.org_id).maybeSingle();
  if (!org) throw httpError(404, 'Organisation not found');
  if (!gwValidTimezone(org.timezone)) org.timezone = 'Europe/London';
  return org;
}
async function donationsGet(session) {
  const org = await donationsOrg(session), settings = await donationSettings(org.id, { create: true });
  const { data: rows } = await supabase.from('donations').select('*').eq('org_id', org.id).order('ref_no', { ascending: false }).limit(200);
  const payIds = (rows || []).map(r => r.payment_id).filter(Boolean);
  const { data: pays } = payIds.length ? await supabase.from('payments').select('id, payer_name, contact_value, refund_amount').in('id', payIds) : { data: [] };
  const payOf = new Map((pays || []).map(p => [p.id, p]));
  const donations = (rows || []).map(r => { const p = payOf.get(r.payment_id); return { id: r.id, ref: donationRef(r.ref_no), status: r.status, amount: Number(r.amount), purpose: r.purpose || '', created_at: r.created_at, paid_at: r.paid_at,
    name: p ? (p.payer_name || '') : '', contact: p ? (p.contact_value || '') : '', refunded: p && p.refund_amount ? Number(p.refund_amount) : 0, payment_id: r.payment_id }; });
  const month = gwToday(org.timezone, new Date()).slice(0, 7);
  const paid = donations.filter(d => d.status === 'paid');
  const net = (d) => Math.round((d.amount - d.refunded) * 100);
  const inMonth = paid.filter(d => d.paid_at && gwToday(org.timezone, new Date(d.paid_at)).slice(0, 7) === month);
  const groups = new Map();   // this month's paid gifts, totalled by purpose (the same words in any capitals count together)
  for (const d of inMonth) { const label = String(d.purpose || '').trim(), key = label.toLowerCase(); if (!groups.has(key)) groups.set(key, { purpose: label, count: 0, pennies: 0 }); const g = groups.get(key); g.count++; g.pennies += net(d); }
  const by_purpose = [...groups.values()].map(g => ({ purpose: g.purpose, count: g.count, total: g.pennies / 100 })).sort((a, b) => b.total - a.total);
  return {
    org: { name: org.name, slug: org.slug || '', page_path: org.slug ? `/donate/${org.slug}` : null, timezone: org.timezone },
    settings: { enabled: !!settings.enabled, purposes: donationPurposes(settings), intro_text: settings.intro_text || '', door_position: Number(settings.door_position) || 1 },
    links: ((await supabase.from('gateway_links').select('position, label').eq('org_id', org.id).order('position')).data || []).map(l => l.label),   // the other big buttons, so the office can choose where this one goes among them
    by_purpose,
    totals: { this_month: inMonth.reduce((s, d) => s + net(d), 0) / 100, this_month_count: inMonth.length, shown: paid.reduce((s, d) => s + net(d), 0) / 100, shown_count: paid.length },
    donations,
  };
}
async function donationsSetSettings(session, b) {
  const org = await donationsOrg(session), patch = { updated_at: new Date().toISOString() };
  await donationSettings(org.id, { create: true });
  if (b.intro_text !== undefined) patch.intro_text = gwText(b.intro_text, 300, 'The welcome line') || null;
  if (b.purposes !== undefined) {
    if (!Array.isArray(b.purposes) || b.purposes.length > DONATION_MAX_PURPOSES) throw httpError(400, `Give up to ${DONATION_MAX_PURPOSES} suggested purposes.`);
    const seen = new Set(), list = [];
    for (const raw of b.purposes) { const p = gwText(raw, DONATION_PURPOSE_LABEL_MAX, 'A purpose'); if (!p || seen.has(p.toLowerCase())) continue; seen.add(p.toLowerCase()); list.push(p); }
    patch.purposes = list;
  }
  if (b.door_position !== undefined) {
    const n = Number(b.door_position);
    if (!Number.isInteger(n) || n < 1 || n > 10) throw httpError(400, 'Choose where the Make a Donation button goes.');
    patch.door_position = n;
  }
  if (b.enabled !== undefined) {
    if (b.enabled && !org.slug) throw httpError(400, 'Give the parish page an address first (Admin → Parish page).');
    patch.enabled = !!b.enabled;
  }
  const { error } = await supabase.from('donation_settings').update(patch).eq('org_id', org.id);
  if (error) throw httpError(400, error.message);
  return { ok: true };
}
Object.assign(actions, {
  public_donation_info: (s, b) => publicDonationInfo(b),
  public_donation_create: (s, b) => publicDonationCreate(b),
  public_donation_status: (s, b) => publicDonationStatus(b),
  donations_get: (s) => donationsGet(s),
  donations_set_settings: (s, b) => donationsSetSettings(s, b),
});
READ_ONLY_PUBLIC.add('public_donation_info');

// ---- Money statement: every pound that came in, and every refund that went out, across all campaigns, for any dates.
// One line per movement. "Money in" is a payment that has been received (a card or online payment confirmed, or cash handed over and
// reconciled), dated when it was received. "Refund" is a refund the office recorded, dated when it was recorded, with who recorded it.
// Cash that sellers are still holding is not money received yet, so it is not here until it has been handed in.
// No buyer names or contact details appear: a statement is for the books. Only staff names (who took, confirmed or refunded it).
const STATEMENT_ROLES = ['superadmin', 'admin', 'finance', 'priest'];
const STATEMENT_MAX_DAYS = 400, STATEMENT_MAX_LINES = 5000, STATEMENT_BULK_AT = 200;   // past 200 payments, what each was for is read in bulk rather than a few at a time
const STATEMENT_PRESETS = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'last_30', 'this_year', 'last_year', 'all'];
const stmtIso = (y, m0, d) => new Date(Date.UTC(y, m0, d)).toISOString().slice(0, 10);
const stmtValidDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
function statementRange(preset, from, to, today) {
  if (preset) {
    if (!STATEMENT_PRESETS.includes(preset)) throw httpError(400, 'Choose one of the quick dates, or type your own From and To.');
    const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)) - 1, monday = shopAddDays(today, -((shopWeekdayOf(today) + 6) % 7));
    switch (preset) {
      case 'today': return [today, today];
      case 'yesterday': return [shopAddDays(today, -1), shopAddDays(today, -1)];
      case 'this_week': return [monday, shopAddDays(monday, 6)];
      case 'last_week': return [shopAddDays(monday, -7), shopAddDays(monday, -1)];
      case 'this_month': return [stmtIso(y, m, 1), stmtIso(y, m + 1, 0)];
      case 'last_month': return [stmtIso(y, m - 1, 1), stmtIso(y, m, 0)];
      case 'last_30': return [shopAddDays(today, -29), today];
      case 'all': return ['2000-01-01', '2099-12-31'];   // everything ever received or refunded (the screen is told the real first and last dates)
      case 'this_year': return [`${y}-01-01`, `${y}-12-31`];
      default: return [`${y - 1}-01-01`, `${y - 1}-12-31`];   // last_year
    }
  }
  if (!stmtValidDate(from) || !stmtValidDate(to)) throw httpError(400, 'Choose a From date and a To date.');
  if (from > to) throw httpError(400, 'The From date must be on or before the To date.');
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > STATEMENT_MAX_DAYS) throw httpError(400, 'Choose a period of up to 13 months at a time.');
  return [from, to];
}
// A run of ticket numbers is written short: A5–A12, A15.
function stmtTicketText(list) {
  const by = new Map();
  for (const t of list) { const k = t.prefix; if (!by.has(k)) by.set(k, []); by.get(k).push(Number(t.n)); }
  const out = [];
  for (const [prefix, nums] of [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    nums.sort((a, b) => a - b);
    let i = 0;
    while (i < nums.length) { let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++; out.push(j > i ? `${prefix}${nums[i]}–${prefix}${nums[j]}` : `${prefix}${nums[i]}`); i = j + 1; }
  }
  return out.length > 12 ? `${out.slice(0, 12).join(', ')} … (${list.length} tickets)` : out.join(', ');
}
async function statementGet(session, { preset, from, to } = {}) {
  requireOrgRole(session, STATEMENT_ROLES);
  const { data: org } = await supabase.from('organizations').select('id, name, display_name, timezone').eq('id', session.org_id).maybeSingle();
  if (!org) throw httpError(404, 'Organisation not found');
  const tz = gwValidTimezone(org.timezone) ? org.timezone : 'Europe/London', today = gwToday(tz, new Date());
  const [fromD, toD] = statementRange(preset, from, to, today);
  const base = { org: { name: org.display_name || org.name, timezone: tz }, preset: preset || null, from: fromD, to: toD, today };
  const camps = await fetchAll(() => supabase.from('campaigns').select('id, name, kind, form_def').eq('org_id', org.id).order('id'));
  if (!camps.length) return { ...base, lines: [], totals: { in: 0, in_count: 0, refunds: 0, refund_count: 0, net: 0 }, by_campaign: [], truncated: false };
  const campOf = new Map(camps.map(c => [c.id, c]));
  const campLabel = (c) => { const f = (c && c.form_def) || {}; return f.shop ? 'Repository' : f.listings ? 'Listings' : f.candles ? 'Light a Candle' : f.donations ? 'Donations' : (c ? c.name : ''); };
  // A one-day margin each side is read, then each line is placed on its own local date, so the day boundaries are the parish's, not UTC's.
  const lo = new Date(`${shopAddDays(fromD, -1)}T00:00:00Z`).toISOString(), hi = new Date(`${shopAddDays(toD, 2)}T00:00:00Z`).toISOString();
  const cols = 'id, campaign_id, method, amount, status, seller_id, sumup_checkout_ref, sumup_transaction_code, cash_confirmed_by, paid_at, refund_amount, refund_note, refunded_at, refunded_by, ticket_snapshot';
  const ids = camps.map(c => c.id);
  const [paidRows, refundRows] = await Promise.all([
    fetchAll(() => supabase.from('payments').select(cols).in('campaign_id', ids).eq('status', 'paid').gte('paid_at', lo).lt('paid_at', hi).order('id')),
    fetchAll(() => supabase.from('payments').select(cols).in('campaign_id', ids).not('refund_amount', 'is', null).gte('refunded_at', lo).lt('refunded_at', hi).order('id')),
  ]);
  const local = (iso) => gwToday(tz, new Date(iso));
  const events = [];
  for (const p of paidRows) if (p.paid_at && local(p.paid_at) >= fromD && local(p.paid_at) <= toD) events.push({ kind: 'in', at: p.paid_at, p });
  for (const p of refundRows) if (p.refunded_at && local(p.refunded_at) >= fromD && local(p.refunded_at) <= toD) events.push({ kind: 'refund', at: p.refunded_at, p });
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || (a.p.id < b.p.id ? -1 : 1));
  const truncated = events.length > STATEMENT_MAX_LINES;
  const shown = truncated ? events.slice(-STATEMENT_MAX_LINES) : events;   // too many: the latest are kept
  if (preset === 'all') { base.from = shown.length ? local(shown[0].at) : today; base.to = shown.length ? local(shown[shown.length - 1].at) : today; }

  // What each payment was for: the booking reference the office and the buyer know it by.
  const payIds = [...new Set(shown.map(e => e.p.id))];
  const chunks = []; for (let i = 0; i < payIds.length; i += 40) chunks.push(payIds.slice(i, i + 40));
  const bulk = payIds.length > STATEMENT_BULK_AT, wanted = new Set(payIds);
  // a few payments: ask for exactly those; a great many: read each table's payment links whole and keep the ones wanted
  const per = async (table, columns, scope) => bulk
    ? (await fetchAll(() => scope(supabase.from(table).select(columns).not('payment_id', 'is', null)).order('id'))).filter(r => wanted.has(r.payment_id))
    : (await Promise.all(chunks.map(ch => fetchAll(() => supabase.from(table).select(columns).in('payment_id', ch).order('id'))))).flat();
  const byOrg = (q) => q.eq('org_id', org.id), byCamp = (q) => q.in('campaign_id', payCamps);
  const payCamps = [...new Set(shown.map(e => e.p.campaign_id))];
  const staffIds = [...new Set(shown.flatMap(e => [e.p.seller_id, e.p.cash_confirmed_by, e.p.refunded_by]).filter(Boolean))];
  const [regs, orders, candles, gifts, lists, tix, blocks, staff] = payIds.length ? await Promise.all([
    per('registrations', 'id, payment_id, reg_number', byCamp),
    per('repository_orders', 'id, payment_id, ref_no', byOrg),
    per('candle_requests', 'id, payment_id, ref_no', byOrg),
    per('donations', 'id, payment_id, ref_no, purpose', byOrg),
    per('listings', 'id, payment_id, title', byOrg),
    bulk ? [] : ticketsForPayments(payIds, 'id, payment_id, ticket_number, block_id'),   // a great many: the ticket numbers kept on each payment are used instead
    fetchAll(() => supabase.from('ticket_blocks').select('id, number_prefix').in('campaign_id', payCamps).order('id')),
    staffIds.length ? supabase.from('users').select('id, name').in('id', staffIds).then(r => r.data || []) : [],
  ]) : [[], [], [], [], [], [], [], []];
  const prefixOf = new Map(blocks.map(b => [b.id, b.number_prefix || '']));
  const what = new Map();   // payment_id -> { type, ref, detail }
  for (const r of regs) what.set(r.payment_id, { type: 'Registration', ref: `R${r.reg_number}` });
  for (const r of orders) what.set(r.payment_id, { type: 'Repository order', ref: shopRef(r.ref_no) });
  for (const r of candles) what.set(r.payment_id, { type: 'Light a Candle', ref: candleRef(r.ref_no) });
  for (const r of gifts) what.set(r.payment_id, { type: 'Donation', ref: donationRef(r.ref_no), detail: r.purpose || '' });
  for (const r of lists) what.set(r.payment_id, { type: 'Listing fee', ref: `Listing: ${r.title}` });
  const liveTix = new Map();
  for (const t of tix) { if (!liveTix.has(t.payment_id)) liveTix.set(t.payment_id, []); liveTix.get(t.payment_id).push({ prefix: prefixOf.get(t.block_id) || '', n: t.ticket_number }); }
  const nameOf = new Map(staff.map(u => [u.id, u.name]));
  const who = (id) => (id ? nameOf.get(id) || 'Former user' : '');
  const lines = shown.map(({ kind, at, p }) => {
    const c = campOf.get(p.campaign_id), w = what.get(p.id);
    let type = w ? w.type : '', ref = w ? w.ref : '';
    if (!w) {
      const snap = Array.isArray(p.ticket_snapshot) ? p.ticket_snapshot : [];
      const list = liveTix.get(p.id) || snap.map(s => ({ prefix: prefixOf.get(s.block_id) || '', n: s.ticket_number }));
      if (list.length) { type = 'Tickets'; ref = stmtTicketText(list); }
    }
    const paymentRef = p.sumup_transaction_code || p.sumup_checkout_ref || (p.method === 'cash' ? 'Cash' : '');
    const line = {
      kind, at, date: local(at), amount: Math.round((kind === 'in' ? Number(p.amount) : Number(p.refund_amount)) * 100) / 100,
      campaign_id: p.campaign_id, campaign: campLabel(c), type, booking_ref: ref, detail: (w && w.detail) || '',
      payment_ref: paymentRef, payment_id: p.id, method: p.method,
    };
    if (kind === 'in') { line.taken_by = p.seller_id ? who(p.seller_id) : 'Online'; line.confirmed_by = p.method === 'cash' ? who(p.cash_confirmed_by) : ''; }
    else { line.refunded_by = who(p.refunded_by); line.note = p.refund_note || ''; line.of_amount = Math.round(Number(p.amount) * 100) / 100; }
    return line;
  });
  const sum = (arr) => Math.round(arr.reduce((t, l) => t + Math.round(l.amount * 100), 0)) / 100;
  const ins = lines.filter(l => l.kind === 'in'), outs = lines.filter(l => l.kind === 'refund');
  const groups = new Map();
  for (const l of lines) {
    const g = groups.get(l.campaign) || { campaign: l.campaign, in: 0, in_count: 0, refunds: 0, refund_count: 0 };
    if (l.kind === 'in') { g.in = Math.round((g.in + l.amount) * 100) / 100; g.in_count++; } else { g.refunds = Math.round((g.refunds + l.amount) * 100) / 100; g.refund_count++; }
    groups.set(l.campaign, g);
  }
  const by_campaign = [...groups.values()].map(g => ({ ...g, net: Math.round((g.in - g.refunds) * 100) / 100 })).sort((a, b) => b.in - a.in || a.campaign.localeCompare(b.campaign));
  return { ...base, lines, truncated, by_campaign, totals: { in: sum(ins), in_count: ins.length, refunds: sum(outs), refund_count: outs.length, net: Math.round((sum(ins) - sum(outs)) * 100) / 100 } };
}
Object.assign(actions, {
  statement_get: (s, b) => statementGet(s, b),
});

// ---------- the raffle prize draw ----------
// Lock the list (sales close, the tickets in the draw are frozen and fingerprinted), then one press per prize. Each press names a
// FUTURE round of a public random number service; the winner is worked out from that number and the frozen list by
// public/draw-core.js, the same file the public page uses to practise and to check. Nobody can choose or repeat a result,
// and the database refuses to change one. Only a SuperAdmin (or Priest) can lock or draw.
const Draw = require('../../public/draw-core.js');
const DRAW_ROUNDS_AHEAD = 2;   // the public number named is 3 to 6 seconds in the future
const DRAW_MAX_PRIZES = 50;

async function drawCampaign(session, campaign_id) {
  requireOrgRole(session, ['superadmin']);
  const { data: c } = await supabase.from('campaigns').select('*').eq('id', campaign_id).eq('org_id', session.org_id).eq('binned', false).maybeSingle();
  if (!c) throw httpError(404, 'Campaign not found');
  if (c.kind !== 'raffle') throw httpError(400, 'Only a raffle has a prize draw.');
  return c;
}
const DRAW_COLUMNS = 'campaign_id, org_id, published, prizes, extras, locked_at, fingerprint, entry_count, log';
// Prizes are drawn in one run: the cash prizes smallest first, then the consolation prizes (goods, each with a name).
const drawTotal = (row) => (row.prizes || []).length + (row.extras || []).length;
// The name of a consolation prize pick, or null for a cash prize.
const drawExtraLabel = (row, k) => { const i = Number(k) - (row.prizes || []).length - 1; return i >= 0 ? (row.extras || [])[i] || 'Consolation prize' : null; };
async function drawRow(campaign_id, columns) {
  const { data, error } = await supabase.from('raffle_draws').select(columns || DRAW_COLUMNS).eq('campaign_id', campaign_id).maybeSingle();
  if (error) throw httpError(500, error.message);
  return data || null;
}
async function drawEnsureRow(c) {
  const row = await drawRow(c.id);
  if (row) return row;
  const { error } = await supabase.from('raffle_draws').insert({ campaign_id: c.id, org_id: c.org_id, published: false, prizes: [], log: [] });
  if (error && error.code !== '23505') throw httpError(500, error.message);
  return drawRow(c.id);
}
async function drawPicks(campaign_id) {
  const { data, error } = await supabase.from('raffle_draw_picks').select('*').eq('campaign_id', campaign_id).order('k');
  if (error) throw httpError(500, error.message);
  return data || [];
}
// Who is in the draw right now: a ticket that has been PAID FOR and not refunded in full.
async function drawTickets(campaign_id) {
  const [blocksRes, tickets, payments] = await Promise.all([
    supabase.from('ticket_blocks').select('id, number_prefix').eq('campaign_id', campaign_id),
    fetchAll(() => supabase.from('tickets').select('ticket_number, block_id, status, payment_id').eq('campaign_id', campaign_id).neq('status', 'unsold').order('ticket_number')),
    fetchAll(() => supabase.from('payments').select('id, status, amount, refund_amount').eq('campaign_id', campaign_id).order('id')),
  ]);
  const prefix = Object.fromEntries((blocksRes.data || []).map(b => [b.id, b.number_prefix || '']));
  const pay = new Map(payments.map(p => [p.id, p]));
  const eligible = [], counts = { eligible: 0, cash_pending: 0, online_pending: 0 };
  for (const t of tickets) {
    const p = pay.get(t.payment_id);
    if (t.status === 'cash_pending') counts.cash_pending++;
    else if (t.status === 'held') counts.online_pending++;
    else if (t.status === 'paid' && p && p.status === 'paid' && !(Number(p.refund_amount) > 0 && Number(p.refund_amount) >= Number(p.amount))) {
      eligible.push({ label: `${prefix[t.block_id] || ''}${t.ticket_number}`, payment_id: t.payment_id });
    }
  }
  counts.eligible = eligible.length;
  return { eligible, counts };
}
// Before the list is frozen, every online payment still open is settled: paid ones are in, unpaid ones are closed at SumUp so nobody can pay afterwards.
async function drawCloseOnlinePayments(campaign_id) {
  const { data: open } = await supabase.from('payments').select('*').eq('campaign_id', campaign_id).eq('method', 'link').eq('status', 'pending').limit(200);
  const settle = async (p) => {
    const stillOpen = 'An online payment is still being made. Please try locking again in a few minutes.';
    let status;
    try {
      status = await syncCheckout(p);
      if (status === 'pending' && p.sumup_checkout_id) {
        const cancelled = await cancelSumupCheckout(p.sumup_checkout_id);
        status = await syncCheckout(p);
        if (status === 'pending' && !cancelled.ok) throw httpError(409, stillOpen);
      }
    } catch (e) { throw e.status === 409 ? e : httpError(502, 'An online payment could not be checked with SumUp. Please try again in a minute.'); }
    if (status === 'pending') await abortSale(p.id, 'ticket sales closed for the prize draw');
  };
  for (let i = 0; i < (open || []).length; i += 5) await Promise.all(open.slice(i, i + 5).map(settle));
}
function drawPrizes(list) {
  if (!Array.isArray(list)) throw httpError(400, 'Enter the prize amounts.');
  const amounts = list.map(Number);
  if (!amounts.length || amounts.length > DRAW_MAX_PRIZES) throw httpError(400, `Enter between 1 and ${DRAW_MAX_PRIZES} prizes.`);
  if (amounts.some(a => !(a > 0) || a > 25000)) throw httpError(400, 'Each prize must be an amount in pounds, up to £25,000.');
  return amounts.map(a => Math.round(a * 100) / 100).sort((a, b) => a - b);   // drawn smallest first, so it builds to the top prize
}
// Consolation prizes: names such as "Hamper". "8 x Hamper" means eight of them. Drawn after the cash prizes, in the order given.
function drawExtras(list) {
  if (!Array.isArray(list)) throw httpError(400, 'Enter the consolation prizes.');
  const out = [];
  for (const raw of list) {
    const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const m = /^(\d{1,2})\s*[x×]\s*(.+)$/i.exec(text);
    const count = m ? Number(m[1]) : 1, name = (m ? m[2] : text).trim().slice(0, 60);
    if (!count) throw httpError(400, 'A consolation prize needs a number of at least 1.');
    for (let i = 0; i < count; i++) out.push(name);
  }
  if (out.length > DRAW_MAX_PRIZES) throw httpError(400, `Enter no more than ${DRAW_MAX_PRIZES} consolation prizes.`);
  return out;
}

// Finishes a press whose public number has now been published. It gives the same answer whoever runs it, however often.
// The consolation prizes share one press and one public number, so several picks can be waiting for the same round: they are worked out together, in order.
async function drawSettle(campaign_id, picks) {
  const first = picks.find(p => !p.ticket);
  if (!first || Date.now() < Draw.roundTime(Number(first.round))) return picks;
  const randomness = await Draw.fetchRound(Number(first.round), fetch);
  if (!randomness) return picks;
  const row = await drawRow(campaign_id, 'entries, entry_payments, fingerprint');
  const taken = new Set(picks.filter(p => p.ticket).map(p => p.ticket));
  const waiting = picks.filter(p => !p.ticket && Number(p.round) === Number(first.round)).sort((a, b) => a.k - b.k);
  for (const open of waiting) {
    const ticket = await Draw.winner(row.entries, row.fingerprint, randomness, open.k, taken);
    taken.add(ticket);
    const { error } = await supabase.from('raffle_draw_picks').update({ ticket, randomness, payment_id: (row.entry_payments || {})[ticket] || null, drawn_at: new Date().toISOString() }).eq('id', open.id).is('ticket', null);
    if (error) throw httpError(500, error.message);
  }
  return drawPicks(campaign_id);
}

// Practice draws are for the people the office chooses, not the public at large (a cropped picture of a practice "winner" could go round as
// real). The office copies a private link carrying this key; it stops working once the real list is locked. Practice changes nothing.
const drawPracticeKey = (campaign_id) => crypto.createHmac('sha256', SESSION_SECRET).update(`draw-practice:${campaign_id}`).digest('base64url').slice(0, 20);
// The office's view: counts before locking, and who the winners are afterwards.
async function drawAdmin(c) {
  const row = (await drawRow(c.id)) || { published: false, prizes: [], extras: [], log: [] };
  const [picks, org] = await Promise.all([
    drawPicks(c.id).then(p => drawSettle(c.id, p)),
    supabase.from('organizations').select('slug').eq('id', c.org_id).maybeSingle().then(r => r.data),
  ]);
  const counts = row.locked_at ? null : (await drawTickets(c.id)).counts;
  const ids = picks.map(p => p.payment_id).filter(Boolean);
  const { data: pays } = ids.length ? await supabase.from('payments').select('id, payer_name, contact_value, method, seller_id, amount, status, created_at, paid_at, sumup_transaction_code, sumup_checkout_ref, cash_confirmed_by, refund_amount, ticket_snapshot').in('id', ids) : { data: [] };
  const sellerIds = [...new Set((pays || []).flatMap(p => [p.seller_id, p.cash_confirmed_by]).filter(Boolean))];
  const { data: sellers } = sellerIds.length ? await supabase.from('users').select('id, name').in('id', sellerIds) : { data: [] };
  const sellerName = new Map((sellers || []).map(u => [u.id, u.name]));
  const payOf = new Map((pays || []).map(p => [p.id, p]));
  return {
    campaign: { id: c.id, name: c.name }, slug: org ? org.slug : null,
    practice_key: row.locked_at ? null : drawPracticeKey(c.id),
    published: !!row.published, prizes: (row.prizes || []).map(Number), extras: row.extras || [], locked_at: row.locked_at || null, fingerprint: row.fingerprint || null, entry_count: row.entry_count || null, counts,
    picks: picks.map(p => {
      const pay = payOf.get(p.payment_id);
      return { k: p.k, amount: Number(p.amount), label: drawExtraLabel(row, p.k), ticket: p.ticket || null, round: Number(p.round), drawn_at: p.drawn_at || null,
        winner: pay ? { name: pay.payer_name || '', contact: pay.contact_value || '', sold_by: pay.seller_id ? sellerName.get(pay.seller_id) || '' : 'Bought online',
          method: pay.method, paid: Number(pay.amount), status: pay.status, booked_at: pay.created_at || null, paid_at: pay.paid_at || null,
          payment_ref: pay.sumup_transaction_code || pay.sumup_checkout_ref || (pay.method === 'cash' ? 'Cash' : ''),
          cash_counted_by: pay.method === 'cash' && pay.cash_confirmed_by ? sellerName.get(pay.cash_confirmed_by) || '' : '',
          refunded: Number(pay.refund_amount) > 0 ? Number(pay.refund_amount) : 0,
          tickets_in_purchase: Array.isArray(pay.ticket_snapshot) ? pay.ticket_snapshot.length : null } : null };
    }),
  };
}
async function drawGet(session, { campaign_id }) { return drawAdmin(await drawCampaign(session, campaign_id)); }
async function drawSave(session, { campaign_id, prizes, extras, published }) {
  const c = await drawCampaign(session, campaign_id);
  const row = await drawEnsureRow(c);
  const patch = {};
  if (prizes !== undefined) {
    if (row.locked_at) throw httpError(400, 'The list is locked, so the prizes cannot be changed.');
    patch.prizes = drawPrizes(prizes);
  }
  if (extras !== undefined) {
    if (row.locked_at) throw httpError(400, 'The list is locked, so the prizes cannot be changed.');
    patch.extras = drawExtras(extras);
  }
  if (published !== undefined) patch.published = !!published;
  if (Object.keys(patch).length) {
    const { error } = await supabase.from('raffle_draws').update(patch).eq('campaign_id', c.id);
    if (error) throw httpError(500, error.message);
  }
  return drawAdmin(c);
}
// cash_pending: the number of uncounted cash tickets the person was shown and agreed to leave out. If it has changed, they are asked again.
async function drawLock(session, { campaign_id, cash_pending }) {
  const c = await drawCampaign(session, campaign_id);
  const row = await drawEnsureRow(c);
  if (row.locked_at) return drawAdmin(c);
  if (!(row.prizes || []).length) throw httpError(400, 'Enter the prizes first.');
  const at = new Date().toISOString();
  const reopen = () => supabase.from('campaigns').update({ draw_locked_at: null }).eq('id', c.id);
  const { error: closeErr } = await supabase.from('campaigns').update({ draw_locked_at: at }).eq('id', c.id);   // sales close first, so nothing new arrives while the list is made
  if (closeErr) throw httpError(500, closeErr.message);
  try {
    await drawCloseOnlinePayments(c.id);
    const t = await drawTickets(c.id);
    if (t.counts.online_pending) throw httpError(409, 'An online payment is still being made. Please try locking again in a few minutes.');
    if (t.counts.cash_pending !== Number(cash_pending || 0)) throw httpError(409, `${t.counts.cash_pending} ticket(s) sold for cash have not been counted in and would be left out. Refresh this screen and check before locking.`);
    if (t.eligible.length < drawTotal(row)) throw httpError(400, 'There are fewer paid tickets than prizes.');
    const entries = Draw.sortTickets(t.eligible.map(e => e.label));
    const fingerprint = await Draw.fingerprint(entries);
    const { error } = await supabase.from('raffle_draws').update({
      locked_at: at, locked_by: session.uid, entries, fingerprint, entry_count: entries.length,
      entry_payments: Object.fromEntries(t.eligible.map(e => [e.label, e.payment_id])),
      log: [...(row.log || []), { at, what: 'locked', entry_count: entries.length, fingerprint, cash_left_out: t.counts.cash_pending }],
    }).eq('campaign_id', c.id);
    if (error) throw httpError(500, error.message);
  } catch (e) { await reopen(); throw e; }
  return drawAdmin(c);
}
// Only before the first prize (for example, cash handed in late). It is written in the public history.
async function drawUnlock(session, { campaign_id, reason }) {
  const c = await drawCampaign(session, campaign_id);
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!why) throw httpError(400, 'Say why the list is being unlocked — everyone can see this.');
  const row = await drawRow(c.id);
  if (!row || !row.locked_at) return drawAdmin(c);
  if ((await drawPicks(c.id)).length) throw httpError(400, 'A prize has been drawn, so the list can no longer be unlocked.');
  const { error } = await supabase.from('raffle_draws').update({ locked_at: null, locked_by: null, entries: null, entry_payments: null, fingerprint: null, entry_count: null, log: [...(row.log || []), { at: new Date().toISOString(), what: 'unlocked', reason: why }] }).eq('campaign_id', c.id);
  if (error) throw httpError(500, error.message);
  await supabase.from('campaigns').update({ draw_locked_at: null }).eq('id', c.id);
  return drawAdmin(c);
}
// k: the number of the prize the person believes is next, so a double tap or a stale screen can never draw two.
async function drawNext(session, { campaign_id, k }) {
  const c = await drawCampaign(session, campaign_id);
  const row = await drawRow(c.id);
  if (!row || !row.locked_at) throw httpError(400, 'Lock the list before drawing.');
  const picks = await drawSettle(c.id, await drawPicks(c.id));
  const next = picks.length + 1;
  if (!picks.some(p => !p.ticket) && next <= drawTotal(row) && Number(k) === next) {
    const round = Draw.roundAt(Date.now()) + DRAW_ROUNDS_AHEAD, requested_at = new Date().toISOString();
    // One press for each cash prize; one press for ALL the consolation prizes together (one public number, one insert, so it is all or nothing).
    const last = next === row.prizes.length + 1 ? drawTotal(row) : next;
    const rows = [];
    for (let n = next; n <= last; n++) rows.push({ campaign_id: c.id, k: n, amount: n <= row.prizes.length ? row.prizes[n - 1] : 0, round, requested_at, requested_by: session.uid });
    const { error } = await supabase.from('raffle_draw_picks').insert(rows);
    if (error && error.code !== '23505') throw httpError(500, error.message);
  }
  return drawAdmin(c);
}

// ----- the public side: no names, no contact details, ever
async function publicDrawRow({ campaign_id, slug }) {
  const closed = () => httpError(404, 'The draw page is not open yet.');
  let row;
  if (slug) {
    const { data: org } = await supabase.from('organizations').select('id').eq('slug', String(slug).trim().toLowerCase()).maybeSingle();
    if (!org) throw closed();
    const { data } = await supabase.from('raffle_draws').select(DRAW_COLUMNS).eq('org_id', org.id).eq('published', true).order('created_at', { ascending: false }).limit(1);
    row = (data || [])[0];
  } else {
    if (!/^[0-9a-f-]{8,64}$/i.test(String(campaign_id || ''))) throw closed();
    row = await drawRow(campaign_id);
  }
  if (!row || !row.published) throw closed();
  return row;
}
const drawPageCache = new Map();   // everyone in the hall asks every few seconds: one answer is reused for a moment
async function publicDraw(b) {
  const page = await publicDrawPage(b);
  const invited = !!b.practice && String(b.practice) === drawPracticeKey(page.campaign.id);
  return { ...page, practice: invited && !page.locked_at, practice_closed: invited && !!page.locked_at };
}
async function publicDrawPage(b) {
  const ttl = process.env.GATEWAY_CACHE_SECONDS === '0' ? 0 : 1500;
  const key = String(b.slug || b.campaign_id || '');
  const hit = drawPageCache.get(key);
  if (ttl && hit && Date.now() - hit.at < ttl) return hit.value;
  const row = await publicDrawRow(b);
  const [c, org, picks, tiers] = await Promise.all([
    supabase.from('campaigns').select('*').eq('id', row.campaign_id).maybeSingle().then(r => r.data),
    supabase.from('organizations').select('name, lottery_reg_number, lottery_authority').eq('id', row.org_id).maybeSingle().then(r => r.data),
    drawPicks(row.campaign_id).then(p => drawSettle(row.campaign_id, p)),
    supabase.from('tiers').select('price').eq('campaign_id', row.campaign_id).then(r => r.data || []),
  ]);
  if (!c || c.binned) throw httpError(404, 'The draw page is not open yet.');
  const open = picks.find(p => !p.ticket);
  const value = {
    campaign: { id: c.id, name: c.name, details_text: c.details_text || '', price: tiers.length === 1 ? Number(tiers[0].price) : null, closes_on: c.closes_on || null },
    org: { name: org ? org.name : '', lottery: org && org.lottery_reg_number ? { number: org.lottery_reg_number, authority: org.lottery_authority || null } : null },
    sales_open: campaignOpenState(c) === 'open',
    locked_at: row.locked_at || null, fingerprint: row.fingerprint || null, entry_count: row.entry_count || null,
    prizes: (row.prizes || []).map(Number), extras: row.extras || [],
    picks: picks.filter(p => p.ticket).map(p => ({ k: p.k, amount: Number(p.amount), label: drawExtraLabel(row, p.k), ticket: p.ticket, round: Number(p.round), randomness: p.randomness, requested_at: p.requested_at, drawn_at: p.drawn_at })),
    pending: open ? { k: open.k, count: picks.filter(p => !p.ticket).length, amount: Number(open.amount), label: drawExtraLabel(row, open.k), round: Number(open.round), ready_in_ms: Math.max(0, Draw.roundTime(Number(open.round)) - Date.now()) } : null,
    history: (row.log || []).map(l => ({ at: l.at, what: l.what, entry_count: l.entry_count, fingerprint: l.fingerprint, reason: l.reason })),
  };
  drawPageCache.set(key, { at: Date.now(), value });
  return value;
}
// The ticket numbers in the draw (numbers only): the frozen list, or before locking, the tickets paid for so far.
async function publicDrawList(b) {
  const row = await publicDrawRow(b);
  if (row.locked_at) {
    const full = await drawRow(row.campaign_id, 'entries');
    return { locked: true, tickets: full.entries };
  }
  return { locked: false, tickets: Draw.sortTickets((await drawTickets(row.campaign_id)).eligible.map(e => e.label)) };
}
// "Is my ticket in the draw?" Only the number's digits matter (ticket numbers are unique in a raffle), so "O15001", "015001" and "15001" all work.
async function publicDrawCheck(b) {
  const row = await publicDrawRow(b);
  const digits = String(b.ticket || '').replace(/^\s*[oO]/, '').replace(/\D/g, '');
  if (!digits || digits.length > 9) throw httpError(400, 'Type the number on your ticket.');
  const { data: t } = await supabase.from('tickets').select('ticket_number, block_id, status, payment_id').eq('campaign_id', row.campaign_id).eq('ticket_number', Number(digits)).maybeSingle();
  if (!t) return { found: false };
  const { data: block } = await supabase.from('ticket_blocks').select('number_prefix').eq('id', t.block_id).maybeSingle();
  const label = `${(block && block.number_prefix) || ''}${t.ticket_number}`;
  const picks = await drawPicks(row.campaign_id);
  const won = picks.find(p => p.ticket === label);
  if (row.locked_at) {
    const full = await drawRow(row.campaign_id, 'entries');
    const extra = won ? drawExtraLabel(row, won.k) : null;   // a consolation prize has no amount: it comes with its name
    return { found: true, ticket: label, locked: true, status: (full.entries || []).includes(label) ? 'in' : 'out', won: won ? Number(won.amount) : null, ...(extra ? { won_label: extra } : {}) };
  }
  let status = 'not_sold';
  if (t.status === 'cash_pending' || t.status === 'held') status = 'not_paid';
  else if (t.status === 'paid') status = 'in';
  return { found: true, ticket: label, locked: false, status, won: null };
}
Object.assign(actions, {
  draw_get: (s, b) => drawGet(s, b),
  draw_save: (s, b) => drawSave(s, b),
  draw_lock: (s, b) => drawLock(s, b),
  draw_unlock: (s, b) => drawUnlock(s, b),
  draw_next: (s, b) => drawNext(s, b),
  public_draw: (s, b) => publicDraw(b),
  public_draw_list: (s, b) => publicDrawList(b),
  public_draw_check: (s, b) => publicDrawCheck(b),
});
for (const a of ['public_draw', 'public_draw_list', 'public_draw_check']) READ_ONLY_PUBLIC.add(a);
UNLIMITED_PUBLIC.add('public_draw');
