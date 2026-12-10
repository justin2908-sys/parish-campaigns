// "Find your ticket" on the buy page also finds ONLINE tickets a seller sold for cash or on the card machine (2026-12-10).
// Run with:  node --test "test/gateway/*.test.js"   (no network: SumUp is replaced by a stand-in)
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, clock, call, addUser } = require('./harness');

const T = (n) => db.T(n);
const MOBILE = '07700900123';
let SA;
function reset() {
  for (const k of Object.keys(db.tables)) delete db.tables[k];
  clock.set('2026-12-10T10:00:00Z');
  T('organizations').push({ id: 'org-A', name: 'St Vincent', slug: 'svp-osterley', timezone: 'Europe/London', gateway_enabled: true });
  SA = addUser('uA-sa', 'superadmin', 'org-A');
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST' && u.endsWith('/v0.1/checkouts')) return { ok: true, status: 200, json: async () => ({ id: 'co-1', hosted_checkout_url: 'https://pay.example/1' }) };
    throw new Error('the network is off in tests: ' + u);
  };
}
async function party() {
  const r = await call('create_campaign', { name: 'Christmas Party', kind: 'event', public_page_enabled: true, keep_until: '2027-01-30',
    tiers: [{ name: 'Adult', price: 20 }], blocks: [
      { type: 'digital', label: 'Online', number_prefix: 'C', range_start: 1, range_end: 50 },
      { type: 'physical', label: 'Printed', number_prefix: 'P', range_start: 101, range_end: 150 },
    ] }, { session: SA });
  assert.equal(r.status, 200, r.raw);
  T('tickets').forEach(t => { t.status = 'unsold'; });
  T('campaigns').forEach(c => { c.is_active = true; c.opened_at = c.opened_at || '2026-12-01T00:00:00Z'; });
  const block = (type) => r.body.blocks.find(b => b.type === type).id;
  return { id: r.body.campaign.id, tier: r.body.tiers[0].id, online: block('digital'), printed: block('physical') };
}
async function sell(c, method, n, { block = c.online, contact = MOBILE } = {}) {
  const r = await call('record_sale', { campaign_id: c.id, tier_counts: { [c.tier]: n }, auto_assign_block_id: block, method, payer_name: 'Mary Murphy', contact_value: contact, client_ref: 'cr-' + Math.random().toString(36).slice(2, 12), build: '9999999' }, { session: SA });
  assert.equal(r.status, 200, r.raw);
  clock.set(new Date(Date.parse('2026-12-10T10:00:00Z') + T('payments').length * 60000).toISOString());
  return r.body.payment_id;
}
const find = async (c, contact_value = MOBILE) => {
  const r = await call('public_find_tickets', { campaign_id: c.id, contact_value });
  assert.equal(r.status, 200, r.raw);
  return r.body.purchases;
};

test('Find your ticket: online tickets sold in person', async (t) => {
  await t.test('a cash sale is found straight away, before the treasurer has counted the cash in', async () => {
    reset();
    const c = await party();
    const id = await sell(c, 'cash', 5);
    assert.equal(T('payments').find(p => p.id === id).status, 'pending');
    const found = await find(c);
    assert.equal(found.length, 1);
    assert.equal(found[0].payment_id, id);
    assert.deepEqual(found[0].tickets, ['C1', 'C2', 'C3', 'C4', 'C5']);
    assert.equal(found[0].amount, 100);
  });
  await t.test('and it is still found once the cash has been counted in', async () => {
    reset();
    const c = await party();
    await sell(c, 'cash', 1);
    T('payments')[0].status = 'paid';
    assert.equal((await find(c)).length, 1);
  });
  await t.test('a card machine sale is found, alongside the cash one, newest first', async () => {
    reset();
    const c = await party();
    const cash = await sell(c, 'cash', 1);
    const card = await sell(c, 'machine', 2);
    const found = await find(c);
    assert.deepEqual(found.map(p => p.payment_id), [card, cash]);
  });
  await t.test('a printed ticket is not listed — the buyer is holding it', async () => {
    reset();
    const c = await party();
    await sell(c, 'cash', 2, { block: c.printed });
    await sell(c, 'machine', 1, { block: c.printed });
    assert.deepEqual(await find(c), []);
  });
  await t.test('a cancelled sale is not listed', async () => {
    reset();
    const c = await party();
    const id = await sell(c, 'cash', 1);
    const v = await call('void_sale', { payment_id: id, reason: 'entered twice' }, { session: SA });
    assert.equal(v.status, 200, v.raw);
    assert.deepEqual(await find(c), []);
  });
  await t.test('someone else\'s number finds nothing, and neither does an online payment that was never made', async () => {
    reset();
    const c = await party();
    await sell(c, 'cash', 1);
    assert.deepEqual(await find(c, '07700900999'), []);
    const r = await call('public_purchase', { campaign_id: c.id, block_id: c.online, tier_counts: { [c.tier]: 1 }, buyer_name: 'Sam Unpaid', contact_value: '07700900555', client_ref: 'ref-unpaid-1' });
    assert.equal(r.status, 200, r.raw);
    assert.deepEqual(await find(c, '07700900555'), []);
  });
});
