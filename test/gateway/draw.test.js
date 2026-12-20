// The raffle prize draw: who is in it, locking, one press per prize, the public page, and checking the result independently (2026-12-13).
// Run with:  node --test "test/gateway/*.test.js"   (no network: SumUp and the public number service are replaced by stand-ins)
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { db, clock, call, addUser } = require('./harness');
const Draw = require('../../public/draw-core.js');

const T = (n) => db.T(n);
const NAME = 'Margaret Buyer', MOBILE = '07700900321';
let SA, PRIEST, ADMIN, FIN, OTHER, beaconDown, sumupPaid;
const numberFor = (round) => crypto.createHash('sha256').update('round-' + round).digest('hex');
function reset() {
  for (const k of Object.keys(db.tables)) delete db.tables[k];
  clock.set('2026-12-20T18:00:00Z');
  T('organizations').push({ id: 'org-A', name: 'St Vincent', slug: 'svp-osterley', timezone: 'Europe/London', gateway_enabled: true, contact_email: 'office@parish.example' });
  T('organizations').push({ id: 'org-B', name: 'Elsewhere', slug: 'elsewhere', timezone: 'Europe/London' });
  SA = addUser('uA-sa', 'superadmin', 'org-A'); PRIEST = addUser('uA-pr', 'priest', 'org-A'); ADMIN = addUser('uA-ad', 'admin', 'org-A'); FIN = addUser('uA-fi', 'finance', 'org-A');
  OTHER = addUser('uB-sa', 'superadmin', 'org-B');
  beaconDown = false; sumupPaid = false;
  global.fetch = async (url, opts = {}) => {
    const u = String(url), ok = (j) => ({ ok: true, status: 200, json: async () => j });
    const m = /\/public\/(\d+)$/.exec(u);
    if (m) { if (beaconDown) throw new Error('down'); return ok({ round: Number(m[1]), randomness: numberFor(Number(m[1])) }); }
    if (opts.method === 'POST' && u.endsWith('/v0.1/checkouts')) return ok({ id: 'co-1', hosted_checkout_url: 'https://pay.example/1' });
    if (opts.method === 'DELETE') return ok({});
    if (u.includes('/v0.1/checkouts/')) return ok(sumupPaid ? { status: 'PAID', date: '2026-12-20T17:59:00Z', transactions: [{ status: 'SUCCESSFUL', transaction_code: 'TX1', id: 't1' }] } : { status: 'PENDING', date: '2026-12-20T17:59:00Z', transactions: [] });
    throw new Error('the network is off in tests: ' + u);
  };
}
async function raffle() {
  const r = await call('create_campaign', { name: 'Raffle2026', kind: 'raffle', age_restricted: true, public_page_enabled: true, keep_until: '2027-01-31',
    tiers: [{ name: 'Ticket', price: 2 }], blocks: [
      { type: 'physical', label: 'Printed', number_prefix: '', range_start: 10001, range_end: 10100 },
      { type: 'digital', label: 'Online', number_prefix: 'O', range_start: 15001, range_end: 15100 },
    ] }, { session: SA });
  assert.equal(r.status, 200, r.raw);
  T('tickets').forEach(t => { t.status = 'unsold'; });
  T('campaigns').forEach(c => { c.active = true; c.is_draft = false; });
  const block = (type) => r.body.blocks.find(b => b.type === type).id;
  return { id: r.body.campaign.id, tier: r.body.tiers[0].id, printed: block('physical'), online: block('digital') };
}
async function sell(c, method, n, { block = c.printed } = {}) {
  const r = await call('record_sale', { campaign_id: c.id, tier_counts: { [c.tier]: n }, auto_assign_block_id: block, method, payer_name: NAME, contact_value: MOBILE, client_ref: 'cr-' + Math.random().toString(36).slice(2, 12), build: '9999999' }, { session: SA });
  assert.equal(r.status, 200, r.raw);
  return r.body.payment_id;
}
const draw = async (action, body, who = SA) => call(action, body, { session: who });
const ok = async (action, body, who = SA) => { const r = await draw(action, body, who); assert.equal(r.status, 200, r.raw); return r.body; };
const PRIZES = [1200, 500, 300, 100, 100, 100, 100, 100];
const wait = (s = 10) => clock.set(new Date(clock.now() + s * 1000).toISOString());
async function ready(c) {   // 40 printed by card machine + 20 online-type at the machine, prizes entered, page shown
  await sell(c, 'machine', 40);
  await sell(c, 'machine', 20, { block: c.online });
  await ok('draw_save', { campaign_id: c.id, prizes: PRIZES, published: true });
}
async function drawAll(c) {
  let d;
  for (let k = 1; k <= PRIZES.length; k++) {
    await ok('draw_next', { campaign_id: c.id, k });
    wait();
    d = await ok('draw_get', { campaign_id: c.id });
  }
  return d;
}

test('the draw arithmetic', async (t) => {
  await t.test('the same inputs always give the same ticket, and every position is inside the list', async () => {
    const list = Draw.sortTickets(['O15002', '10001', 'O15001', '10010', '10002']);
    assert.deepEqual(list, ['10001', '10002', '10010', 'O15001', 'O15002']);
    const print = await Draw.fingerprint(list);
    assert.equal(print, await Draw.fingerprint([...list].reverse()));
    assert.notEqual(print, await Draw.fingerprint(list.slice(1)));
    assert.equal(await Draw.winner(list, print, numberFor(1), 1, new Set()), await Draw.winner(list, print, numberFor(1), 1, new Set()));
    const left = await Draw.winner(list, print, numberFor(2), 2, new Set(['10001', '10002', '10010', 'O15001']));
    assert.equal(left, 'O15002');
  });
  await t.test('no ticket is favoured (10 tickets, 20,000 draws)', async () => {
    const seen = new Array(10).fill(0);
    for (let i = 0; i < 20000; i++) seen[await Draw.pickIndex('abc', numberFor(i), 1, 10)]++;
    for (const n of seen) assert.ok(n > 1800 && n < 2200, 'each about 2,000: ' + seen.join(','));
  });
});

test('the draw', async (t) => {
  await t.test('only paid tickets go in: not uncounted cash, not cancelled or refunded sales', async () => {
    reset(); const c = await raffle();
    await ready(c);
    await sell(c, 'cash', 3);
    const gone = await sell(c, 'machine', 2);
    await ok('void_sale', { payment_id: gone, reason: 'entered twice' });
    const back = await sell(c, 'machine', 1);
    Object.assign(T('payments').find(p => p.id === back), { refund_amount: 2 });
    const d = await ok('draw_get', { campaign_id: c.id });
    assert.equal(d.counts.eligible, 60);
    assert.equal(d.counts.cash_pending, 3);
  });
  await t.test('uncounted cash is left out of the list and recorded in the history, but never stops the lock', async () => {
    reset(); const c = await raffle();
    await ready(c); await sell(c, 'cash', 3);
    const d = await ok('draw_lock', { campaign_id: c.id });
    assert.equal(d.entry_count, 60);
    assert.ok(T('campaigns')[0].draw_locked_at, 'sales are closed');
    const entry = T('raffle_draws')[0].log.find((l) => l.what === 'locked');
    assert.equal(entry.cash_left_out, 3, 'the history says how many were left out');
  });
  await t.test('once locked, nothing can be sold or cancelled, and an unpaid online purchase is closed', async () => {
    reset(); const c = await raffle();
    await ready(c);
    const first = T('payments')[0].id;
    const bought = await call('public_purchase', { campaign_id: c.id, block_id: c.online, tier_counts: { [c.tier]: 2 }, buyer_name: 'Not Paid', contact_value: '07700900999', client_ref: 'ref-unpaid-9' });
    assert.equal(bought.status, 200, bought.raw);
    const d = await ok('draw_lock', { campaign_id: c.id });
    assert.equal(d.entry_count, 60);
    assert.equal(T('payments').find(p => p.payer_name === 'Not Paid').status, 'void');
    const again = await call('public_purchase', { campaign_id: c.id, block_id: c.online, tier_counts: { [c.tier]: 1 }, buyer_name: 'Too Late', contact_value: '07700900998', client_ref: 'ref-late-1' });
    assert.notEqual(again.status, 200);
    const seller = await call('record_sale', { campaign_id: c.id, tier_counts: { [c.tier]: 1 }, auto_assign_block_id: c.printed, method: 'cash', payer_name: NAME, contact_value: MOBILE, client_ref: 'cr-toolate01', build: '9999999' }, { session: SA });
    assert.equal(seller.status, 400); assert.match(seller.body.error, /closed for the prize draw/);
    assert.equal((await draw('void_sale', { payment_id: first, reason: 'x' })).status, 400);
  });
  await t.test('an online payment made just before the lock is in the draw', async () => {
    reset(); const c = await raffle();
    await ready(c);
    await call('public_purchase', { campaign_id: c.id, block_id: c.online, tier_counts: { [c.tier]: 2 }, buyer_name: 'Just Paid', contact_value: '07700900555', client_ref: 'ref-paid-001' });
    sumupPaid = true;
    assert.equal((await ok('draw_lock', { campaign_id: c.id })).entry_count, 62);
  });
  await t.test('each press names a public number that does not exist yet; a double press draws one prize', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_lock', { campaign_id: c.id });
    const a = await ok('draw_next', { campaign_id: c.id, k: 1 });
    assert.equal(a.picks.length, 1);
    assert.equal(a.picks[0].ticket, null, 'no winner before the number is published');
    assert.ok(Draw.roundTime(a.picks[0].round) > clock.now(), 'the number is still in the future');
    assert.equal(a.picks[0].amount, 100, 'smallest prize first');
    const b = await ok('draw_next', { campaign_id: c.id, k: 1 });
    assert.equal(b.picks.length, 1); assert.equal(b.picks[0].round, a.picks[0].round);
    wait();
    const d = await ok('draw_next', { campaign_id: c.id, k: 1 });
    assert.equal(d.picks.length, 1, 'an old press does not start the next prize');
    assert.match(d.picks[0].ticket, /^(O?\d{5})$/);
    assert.equal(d.picks[0].winner.name, NAME);
  });
  await t.test('if the number service cannot be reached the prize waits for the same number', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_lock', { campaign_id: c.id });
    const a = await ok('draw_next', { campaign_id: c.id, k: 1 });
    beaconDown = true; wait();
    assert.equal((await ok('draw_get', { campaign_id: c.id })).picks[0].ticket, null);
    beaconDown = false; wait(600);
    const d = await ok('draw_get', { campaign_id: c.id });
    assert.equal(d.picks[0].round, a.picks[0].round);
    assert.ok(d.picks[0].ticket);
  });
  await t.test('eight prizes, eight different tickets, the top prize last, and no unlocking afterwards', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_lock', { campaign_id: c.id });
    const d = await drawAll(c);
    assert.deepEqual(d.picks.map(p => p.amount), [100, 100, 100, 100, 100, 300, 500, 1200]);
    assert.equal(new Set(d.picks.map(p => p.ticket)).size, 8);
    assert.equal((await ok('draw_next', { campaign_id: c.id, k: 9 })).picks.length, 8);
    assert.equal((await draw('draw_unlock', { campaign_id: c.id, reason: 'again please' })).status, 400);
    assert.equal((await draw('draw_save', { campaign_id: c.id, prizes: [5] })).status, 400);
  });
  await t.test('consolation prizes (goods) are drawn after the cash prizes, from the same list, and nobody wins twice', async () => {
    reset(); const c = await raffle(); await ready(c);
    const saved = await ok('draw_save', { campaign_id: c.id, extras: ['2 x Hamper', ' Bottle of wine ', '', '3×Chocolates'] });
    assert.deepEqual(saved.extras, ['Hamper', 'Hamper', 'Bottle of wine', 'Chocolates', 'Chocolates', 'Chocolates']);
    assert.deepEqual(saved.prizes, [100, 100, 100, 100, 100, 300, 500, 1200], 'the cash prizes are untouched');
    assert.equal((await draw('draw_save', { campaign_id: c.id, extras: 'Hamper' })).status, 400);
    await ok('draw_lock', { campaign_id: c.id });
    assert.equal((await draw('draw_save', { campaign_id: c.id, extras: ['Hamper'] })).status, 400, 'no change once locked');
    let d;
    for (let k = 1; k <= 8; k++) { await ok('draw_next', { campaign_id: c.id, k }); wait(); d = await ok('draw_get', { campaign_id: c.id }); }
    assert.equal(d.picks.length, 8);
    // ONE press draws all six consolation prizes, from one public number
    const press = await ok('draw_next', { campaign_id: c.id, k: 9 });
    assert.equal(press.picks.length, 14, 'all the consolation prizes are named by that one press');
    assert.equal(new Set(press.picks.slice(8).map(p => p.round)).size, 1, 'one public number for all of them');
    assert.ok(press.picks.slice(8).every(p => p.ticket === null), 'none is known before that number exists');
    assert.equal((await ok('draw_next', { campaign_id: c.id, k: 9 })).picks.length, 14, 'a double press changes nothing');
    assert.equal((await ok('draw_next', { campaign_id: c.id, k: 10 })).picks.length, 14, 'nor can they be pressed one by one');
    wait(); d = await ok('draw_get', { campaign_id: c.id });
    assert.deepEqual(d.picks.map(p => p.amount), [100, 100, 100, 100, 100, 300, 500, 1200, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(d.picks.map(p => p.label), [null, null, null, null, null, null, null, null, 'Hamper', 'Hamper', 'Bottle of wine', 'Chocolates', 'Chocolates', 'Chocolates']);
    assert.equal(new Set(d.picks.map(p => p.ticket)).size, 14, 'a ticket that won a cash prize cannot also win a consolation prize');
    assert.equal((await ok('draw_next', { campaign_id: c.id, k: 15 })).picks.length, 14, 'no more than the prizes entered');
    // the public page, and a stranger working the winners out again
    const page = (await call('public_draw', { slug: 'svp-osterley' })).body;
    assert.deepEqual(page.extras, saved.extras);
    assert.equal(page.picks[8].label, 'Hamper'); assert.equal(page.picks[0].label, null);
    const list = Draw.sortTickets((await call('public_draw_list', { campaign_id: c.id })).body.tickets), taken = new Set();
    for (const p of page.picks) { assert.equal(await Draw.winner(list, page.fingerprint, p.randomness, p.k, taken), p.ticket); taken.add(p.ticket); }
    const check = async (ticket) => (await call('public_draw_check', { campaign_id: c.id, ticket })).body;
    const cons = await check(d.picks[10].ticket), cash = await check(d.picks[7].ticket);
    assert.equal(cons.won_label, 'Bottle of wine'); assert.equal(cons.won, 0);
    assert.equal(cash.won, 1200); assert.equal(cash.won_label, undefined);
  });
  await t.test('the list cannot be locked if there are fewer paid tickets than cash and consolation prizes together', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_save', { campaign_id: c.id, prizes: new Array(50).fill(10), extras: ['11 x Hamper'] });   // 61 prizes, 60 tickets
    const r = await draw('draw_lock', { campaign_id: c.id });
    assert.equal(r.status, 400); assert.match(r.body.error, /fewer paid tickets than prizes/);
    assert.ok(!T('campaigns')[0].draw_locked_at, 'sales stay open');
    assert.equal((await draw('draw_save', { campaign_id: c.id, extras: ['51 x Hamper'] })).status, 400, 'no more than 50 consolation prizes');
    await ok('draw_save', { campaign_id: c.id, extras: ['10 x Hamper'] });
    assert.equal((await ok('draw_lock', { campaign_id: c.id })).entry_count, 60);
  });
  await t.test('the office gets each winner with the details needed to contact them and to check the payment; the public never does', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_lock', { campaign_id: c.id });
    const d = await drawAll(c);
    for (const p of d.picks) {
      assert.equal(p.winner.name, NAME); assert.equal(p.winner.contact, MOBILE);
      assert.equal(p.winner.method, 'machine'); assert.equal(p.winner.status, 'paid');
      assert.ok(p.winner.paid >= 40 && p.winner.paid <= 80, 'the amount of that purchase');
      assert.ok([40, 20].includes(p.winner.tickets_in_purchase), 'tickets in that purchase');
      assert.ok(p.winner.sold_by && p.winner.sold_by !== 'Bought online', 'who sold it');
      assert.ok(p.winner.booked_at);
    }
    const pub = (await call('public_draw', { slug: 'svp-osterley' })).raw;
    assert.equal(JSON.parse(pub).org.contact_email, 'office@parish.example', 'the public page carries the parish email for winners to write to');
    assert.ok(!pub.includes('sold_by') && !pub.includes('tickets_in_purchase') && !pub.includes('payer'), 'nothing of this on the public page');
    assert.ok([403, 401].includes((await draw('draw_get', { campaign_id: c.id }, FIN)).status), 'finance cannot see the winners');
  });
  await t.test('before the first prize the list can be unlocked, and the history says why', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_lock', { campaign_id: c.id });
    assert.equal((await draw('draw_unlock', { campaign_id: c.id, reason: ' ' })).status, 400);
    const d = await ok('draw_unlock', { campaign_id: c.id, reason: 'late cash handed in' });
    assert.equal(d.locked_at, null);
    await sell(c, 'machine', 1);
    const p = await ok('public_draw', { campaign_id: c.id }, null);
    assert.deepEqual(p.history.map(h => h.what), ['locked', 'unlocked']);
    assert.equal(p.history[1].reason, 'late cash handed in');
  });
  await t.test('the public page shows numbers only, and anyone can work the winners out again from it', async () => {
    reset(); const c = await raffle(); await ready(c);
    await ok('draw_lock', { campaign_id: c.id });
    await drawAll(c);
    const r = await call('public_draw', { slug: 'svp-osterley' });
    assert.equal(r.status, 200, r.raw);
    assert.ok(!r.raw.includes(NAME) && !r.raw.includes('07700900') && !r.raw.includes('payment'), 'no names, numbers or payment ids');
    const page = r.body;
    const list = Draw.sortTickets((await call('public_draw_list', { campaign_id: c.id })).body.tickets);
    assert.equal(await Draw.fingerprint(list), page.fingerprint);
    const taken = new Set();
    for (const p of page.picks) {
      assert.equal(p.randomness, numberFor(p.round));
      assert.ok(Draw.roundTime(p.round) > Date.parse(p.requested_at));
      assert.equal(await Draw.winner(list, page.fingerprint, p.randomness, p.k, taken), p.ticket);
      taken.add(p.ticket);
    }
    assert.equal(page.picks.length, 8);
  });
  await t.test('the buying page links to the draw page only while that page is switched on, also after sales close', async () => {
    reset(); const c = await raffle(); await ready(c);
    const info = async () => (await call('public_campaign_info', { campaign_id: c.id })).body;
    assert.deepEqual((await info()).draw, { path: '/draw.html?c=' + c.id });
    await ok('draw_save', { campaign_id: c.id, published: false });
    assert.equal((await info()).draw, null);
    await ok('draw_save', { campaign_id: c.id, published: true });
    await ok('draw_lock', { campaign_id: c.id });
    const closed = await info();
    assert.equal(closed.state, 'closed'); assert.ok(closed.draw);
  });

  await t.test('practice is offered only through the private link, and only until the list is locked', async () => {
    reset(); const c = await raffle(); await ready(c);
    const key = (await ok('draw_get', { campaign_id: c.id })).practice_key;
    assert.match(key, /^[A-Za-z0-9_-]{20}$/);
    const page = async (practice) => (await call('public_draw', { slug: 'svp-osterley', practice })).body;
    for (const wrong of [undefined, '', 'guess', key.slice(0, 19)]) { const p = await page(wrong); assert.equal(p.practice, false); assert.equal(p.practice_closed, false); }
    assert.equal((await page(key)).practice, true);
    assert.ok(!(await call('public_draw', { slug: 'svp-osterley' })).raw.includes(key), 'the public page never carries the key');
    const locked = await ok('draw_lock', { campaign_id: c.id });
    assert.equal(locked.practice_key, null);
    const after = await page(key);
    assert.equal(after.practice, false); assert.equal(after.practice_closed, true);
  });
  await t.test('checking a ticket', async () => {
    reset(); const c = await raffle(); await ready(c); await sell(c, 'cash', 1);
    const check = async (ticket) => (await call('public_draw_check', { campaign_id: c.id, ticket })).body;
    assert.deepEqual(await check('10001'), { found: true, ticket: '10001', locked: false, status: 'in', won: null });
    assert.equal((await check('10041')).status, 'not_paid');
    assert.equal((await check('10099')).status, 'not_sold');
    assert.equal((await check('99999')).found, false);
    assert.equal((await check('o15001')).ticket, 'O15001');
    assert.equal((await check('015001')).ticket, 'O15001', 'a zero typed for the letter O still finds it');
    await ok('draw_lock', { campaign_id: c.id });
    await ok('draw_next', { campaign_id: c.id, k: 1 }); wait();
    const d = await ok('draw_get', { campaign_id: c.id });
    assert.equal((await check(d.picks[0].ticket)).won, 100);
    assert.equal((await check('10041')).status, 'out');
  });
  await t.test('only the SuperAdmin or Priest of that church; the public page only when shown', async () => {
    reset(); const c = await raffle(); await ready(c);
    for (const who of [ADMIN, FIN, null]) for (const a of ['draw_get', 'draw_lock', 'draw_next', 'draw_save', 'draw_unlock']) assert.ok([401, 403].includes((await draw(a, { campaign_id: c.id, k: 1 }, who)).status), a);
    assert.equal((await draw('draw_get', { campaign_id: c.id }, OTHER)).status, 404);
    assert.equal((await draw('draw_get', { campaign_id: c.id }, PRIEST)).status, 200);
    await ok('draw_save', { campaign_id: c.id, published: false });
    for (const a of ['public_draw', 'public_draw_list', 'public_draw_check']) assert.equal((await call(a, { campaign_id: c.id, ticket: '10001' })).status, 404, a);
  });
  await t.test('the parish page offers the draw while it is shown, and stops selling once locked', async () => {
    reset(); const c = await raffle(); await ready(c);
    T('campaigns')[0].listed_on_gateway = true;
    let g = (await call('public_gateway', { slug: 'svp-osterley' })).body;
    assert.deepEqual(g.draw, { path: '/draw/svp-osterley' });
    assert.equal(g.sections.involved.length, 1);
    await ok('draw_lock', { campaign_id: c.id });
    g = (await call('public_gateway', { slug: 'svp-osterley' })).body;
    assert.equal(g.sections.involved.length, 0);
    await ok('draw_save', { campaign_id: c.id, published: false });
    assert.equal((await call('public_gateway', { slug: 'svp-osterley' })).body.draw, null);
  });
});
