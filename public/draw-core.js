// The raffle draw's arithmetic, in ONE file. The server uses it to draw the real winners, and the public draw page loads this
// very same file for practice draws and for "Check the result yourself" - so what people rehearse and check is what really runs.
//
//   1. The list of tickets in the draw is sorted and frozen. Its SHA-256 "fingerprint" is published.
//   2. For each prize we name a FUTURE round of the public random number service (drand, quicknet: a new number every 3 seconds,
//      made jointly by independent organisations; nobody, including us, can know it in advance).
//   3. winner = SHA-256(fingerprint | that number | prize number) turned into a position in the list of tickets not yet drawn,
//      with no position more likely than another (numbers that would bias the result are thrown away and the next one tried).
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(require('crypto').webcrypto.subtle);
  else root.DrawCore = make(root.crypto.subtle);
})(typeof self !== 'undefined' ? self : this, function (subtle) {
  'use strict';
  const BEACON = {
    name: 'drand (quicknet)',
    chain: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971',
    genesis: 1692803367,   // seconds; round 1
    period: 3,
    relays: ['https://api.drand.sh', 'https://drand.cloudflare.com', 'https://api2.drand.sh', 'https://api3.drand.sh'],
  };
  const roundAt = (ms) => Math.floor((ms / 1000 - BEACON.genesis) / BEACON.period) + 1;
  const roundTime = (round) => (BEACON.genesis + (round - 1) * BEACON.period) * 1000;
  const roundUrl = (relay, round) => `${relay}/${BEACON.chain}/public/${round}`;

  async function sha256Hex(text) {
    const bytes = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  // Tickets in one fixed order (letters first as written, then by number), so the same list always gives the same fingerprint.
  function sortTickets(list) {
    const parts = (s) => { const m = /^(\D*)(\d+)$/.exec(s); return m ? [m[1], Number(m[2])] : [s, 0]; };
    return [...list].map(String).sort((a, b) => { const x = parts(a), y = parts(b); return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]; });
  }
  const fingerprint = (tickets) => sha256Hex(sortTickets(tickets).join('\n'));

  // A position from 0 to n-1. 48 bits of the hash are used; the few values at the top that would favour low positions are rejected.
  async function pickIndex(print, randomness, prizeNumber, n) {
    if (!Number.isInteger(n) || n < 1) throw new Error('There are no tickets to draw from.');
    const span = 281474976710656, limit = Math.floor(span / n) * n;
    for (let attempt = 0; ; attempt++) {
      const x = parseInt((await sha256Hex(`${print}|${randomness}|${prizeNumber}|${attempt}`)).slice(0, 12), 16);
      if (x < limit) return x % n;
    }
  }
  // tickets: the frozen list, already sorted. taken: a Set of tickets that have already won.
  async function winner(tickets, print, randomness, prizeNumber, taken) {
    const left = tickets.filter(t => !taken.has(t));
    return left[await pickIndex(print, randomness, prizeNumber, left.length)];
  }

  // The same question is put to all the service's addresses at once; the first proper answer is used. null = not published yet / unreachable.
  async function ask(path, fetchFn, ok) {
    const one = async (relay) => {
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 3500);
      try {
        const res = await fetchFn(`${relay}/${BEACON.chain}/public/${path}`, { signal: ctl.signal });
        if (!res.ok) throw new Error('not yet');
        const j = await res.json();
        if (!ok(j)) throw new Error('unexpected answer');
        return j;
      } finally { clearTimeout(timer); }
    };
    try { return await Promise.any(BEACON.relays.map(one)); } catch { return null; }
  }
  const HEX64 = /^[0-9a-f]{64}$/;
  async function fetchRound(round, fetchFn) {
    const j = await ask(String(round), fetchFn, (x) => Number(x.round) === round && HEX64.test(x.randomness));
    return j ? j.randomness : null;
  }
  async function latestRound(fetchFn) {
    const j = await ask('latest', fetchFn, (x) => Number.isInteger(Number(x.round)));
    return j ? Number(j.round) : null;
  }

  return { BEACON, roundAt, roundTime, roundUrl, sha256Hex, sortTickets, fingerprint, pickIndex, winner, fetchRound, latestRound };
});
