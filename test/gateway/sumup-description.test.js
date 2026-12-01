// What SumUp's transaction list shows for a raffle purchase: the ticket numbers as a RANGE (O10001 - O10010), not every number separated by commas (2026-12-01).
// Run with:  node --test "test/gateway/*.test.js"   (no network: SumUp is replaced by a stand-in)
const test = require('node:test');
const assert = require('node:assert/strict');
const { db, clock, call, addUser } = require('./harness');

const T = (n) => db.T(n);
let SA, sumup;
function reset() {
  for (const k of Object.keys(db.tables)) delete db.tables[k];
  clock.set('2026-12-01T10:00:00Z');
  T('organizations').push({ id: 'org-A', name: 'St Vincent', slug: 'svp-osterley', timezone: 'Europe/London', gateway_enabled: true });
  SA = addUser('uA-sa', 'superadmin', 'org-A');
  sumup = [];
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST' && u.endsWith('/v0.1/checkouts')) { sumup.push(JSON.parse(opts.body || '{}')); return { ok: true, status: 200, json: async () => ({ id: 'co-' + sumup.length, hosted_checkout_url: 'https://pay.example/' + sumup.length }) }; }
    throw new Error('the network is off in tests: ' + u);
  };
}
async function raffle(start = 10001) {
  const r = await call('create_campaign', { name: 'Big Raffle', kind: 'raffle', age_restricted: true, public_page_enabled: true, public_only: true, keep_until: '2026-12-30',
    tiers: [{ name: 'Ticket', price: 2 }], blocks: [{ type: 'digital', label: 'Online', number_prefix: 'O', range_start: start, range_end: start + 99 }] }, { session: SA });
  assert.equal(r.status, 200, r.raw);
  T('tickets').forEach(t => { t.status = 'unsold'; });
  return { id: r.body.campaign.id, tier: r.body.tiers[0].id, block: r.body.blocks[0].id };
}
const buy = (c, n) => call('public_purchase', { campaign_id: c.id, block_id: c.block, tier_counts: { [c.tier]: n }, buyer_name: 'Mary Murphy', contact_value: '07700900123', client_ref: 'ref-' + Math.random().toString(36).slice(2, 12) });

test('SumUp transaction description for tickets', async (t) => {
  await t.test('ten tickets in a row are one range, with the campaign and the church as before', async () => {
    reset();
    const c = await raffle();
    const r = await buy(c, 10); assert.equal(r.status, 200, r.raw);
    assert.equal(sumup.length, 1);
    assert.equal(sumup[0].description, 'Big Raffle — tickets O10001 - O10010 · St Vincent');
  });
  await t.test('one ticket stays one number, and two stay two numbers', async () => {
    reset();
    const c = await raffle();
    await buy(c, 1); assert.equal(sumup[0].description, 'Big Raffle — ticket O10001 · St Vincent');
    await buy(c, 2); assert.equal(sumup[1].description, 'Big Raffle — tickets O10002, O10003 · St Vincent');
  });
  await t.test('fifty tickets are one short range, not fifty numbers', async () => {
    reset();
    const c = await raffle();
    await buy(c, 50);
    assert.equal(sumup[0].description, 'Big Raffle — tickets O10001 - O10050 · St Vincent');
  });
  await t.test('numbers that are not in a row are written as several ranges and singles', async () => {
    reset();
    const c = await raffle();
    await buy(c, 5);                                   // 10001-10005 taken
    T('payments').filter(p => p.status === 'pending').forEach(p => { p.status = 'failed'; });
    T('tickets').filter(x => x.status !== 'unsold').forEach((x) => { if (x.ticket_number === 10002 || x.ticket_number === 10004) { /* sold to someone else: stays taken */ } else { x.status = 'unsold'; x.payment_id = null; } });
    const r = await buy(c, 6); assert.equal(r.status, 200, r.raw);   // takes 10001, 10003, then 10005-10008
    assert.equal(sumup[1].description, 'Big Raffle — tickets O10001, O10003, O10005 - O10008 · St Vincent');
  });
});
