// Browser checks for the raffle prize draw: the office screen (lock, draw each prize) and the public draw page (check a ticket,
// practice draw, check the result, narrow phones), in a real headless Edge/Chrome against the real api.js on the in-memory database.
// The public number service is replaced by a stand-in on BOTH sides, so this runs with no network.
//   node test/gateway/ui-draw.js [output-folder]
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');
const { db, clock, api, addUser, call } = require('./harness');

const OUT = path.resolve(process.argv[2] || path.join(__dirname, 'ui-shots-draw'));
fs.mkdirSync(OUT, { recursive: true });
const BROWSERS = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'];
const BROWSER = BROWSERS.find(p => fs.existsSync(p));
if (!BROWSER) { console.log('No Edge or Chrome found: skipping the browser checks.'); process.exit(0); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
clock.live();
const DRAW_CORE = require('../../public/draw-core.js');
const numberFor = (round) => crypto.createHash('sha256').update('round-' + round).digest('hex');
global.fetch = async (url) => {
  const m = /\/public\/(\d+)$/.exec(String(url));
  if (m) return { ok: true, status: 200, json: async () => ({ round: Number(m[1]), randomness: numberFor(Number(m[1])) }) };
  throw new Error('the network is off in tests: ' + url);
};
// The same stand-in inside the browser: "latest" follows the clock, and a round is answered only once its time has come.
const BROWSER_STUB = `(() => { const real = window.fetch.bind(window); window.fetch = async (url, o) => {
  const m = /drand[^/]*\\/[0-9a-f]{64}\\/public\\/(\\d+|latest)$/.exec(String(url)); if (!m) return real(url, o);
  const now = Math.floor((Date.now() / 1000 - ${DRAW_CORE.BEACON.genesis}) / 3) + 1, round = m[1] === 'latest' ? now : Number(m[1]);
  if (round > now) return new Response('', { status: 425 });
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('round-' + round)));
  return new Response(JSON.stringify({ round, randomness: [...bytes].map(b => b.toString(16).padStart(2, '0')).join('') }), { status: 200 }); }; })()`;

const T = db.T;
T('organizations').push({ id: 'org-A', name: 'St.Vincent De Paul Church, Osterley', slug: 'svp-osterley', gateway_enabled: true, timezone: 'Europe/London', contact_email: 'office@parish.example' });
const SA = addUser('uA-sa', 'superadmin', 'org-A', Date.now() + 6 * 36e5);
Object.assign(T('users').find(u => u.id === 'uA-sa'), { mobile: '07000000001', name: 'superadmin', confidentiality_version: 1 });

const PUB = path.join(__dirname, '..', '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
    if (u.pathname === '/api/sell_screen') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ campaigns: [], organization: {}, campaign_id: null, stats: null })); req.resume(); return; }
    let body = ''; req.on('data', c => { body += c; });
    req.on('end', async () => {
      const r = await api.handler({ httpMethod: 'POST', path: u.pathname, headers: { host: req.headers.host, 'x-nf-client-connection-ip': '10.1.1.' + (1 + Math.floor(Math.random() * 200)) }, body });
      res.writeHead(r.statusCode, r.headers); res.end(r.body);
    });
    return;
  }
  let p = u.pathname; if (p === '/') p = '/index.html'; else if (p.startsWith('/draw/')) p = '/draw.html';
  const file = path.join(PUB, p);
  if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
});

let proc, ws, nid = 0; const pending = new Map(); const pageErrors = [];
const send = (method, params) => new Promise((res, rej) => { const i = ++nid; const t = setTimeout(() => { pending.delete(i); rej(new Error('browser did not answer ' + method)); }, 20000); pending.set(i, (d) => { clearTimeout(t); res(d); }); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => { const x = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (x.result.exceptionDetails) throw new Error(JSON.stringify(x.result.exceptionDetails).slice(0, 400)); return x.result.result.value; };
async function launch() {
  const dbg = 9500 + Math.floor(Math.random() * 400);
  proc = spawn(BROWSER, ['--headless=new', '--disable-gpu', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--no-first-run', '--remote-debugging-port=' + dbg, '--user-data-dir=' + path.join(OUT, 'profile' + Date.now()), '--window-size=420,900', 'about:blank'], { stdio: 'ignore' });
  let target; for (let i = 0; i < 60 && !target; i++) { await sleep(500); try { target = (await (await realFetch(`http://127.0.0.1:${dbg}/json`)).json()).find(t => t.type === 'page'); } catch { /* starting */ } }
  ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => { ws.onopen = r; });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
    if (d.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true, promptText: 'late cash' }).catch(() => {});
    if (d.method === 'Runtime.exceptionThrown' && !/chrome-extension:/.test(JSON.stringify(d.params.exceptionDetails))) pageErrors.push(JSON.stringify(d.params.exceptionDetails).slice(0, 300));
  };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_STUB });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.onScreen = (id) => { const e = document.getElementById(id); return !!e && e.getClientRects().length > 0; };' });
}
const realFetch = (url) => new Promise((res, rej) => http.get(url, (r) => { let s = ''; r.on('data', c => { s += c; }); r.on('end', () => res({ json: async () => JSON.parse(s) })); }).on('error', rej));
const view = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 });
async function open(url, wait) { await send('Page.navigate', { url }); for (let i = 0; i < 60; i++) { await sleep(250); try { if (await ev(`!!(${wait})`)) return true; } catch { /* page loading */ } } return false; }
async function shot(name) {
  try {
    const m = await send('Page.getLayoutMetrics');
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.ceil(m.result.cssContentSize.width), height: Math.min(4000, Math.ceil(m.result.cssContentSize.height)), scale: 1 } });
    fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.result.data, 'base64'));
  } catch (e) { console.log('  (screenshot skipped: ' + e.message + ')'); }
}
const waitFor = async (expr, ms = 20000) => { for (let i = 0; i < ms / 250; i++) { await sleep(250); try { if (await ev(`!!(${expr})`)) return true; } catch { /* busy */ } } return false; };
const click = (sel, text) => ev(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => !${JSON.stringify(text || '')} || x.textContent.trim().includes(${JSON.stringify(text || '')})); if (!e) return 'NOT FOUND'; e.click(); return 'ok'; })()`);
let failures = 0;
const check = (name, ok, extra) => { if (!ok) failures++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra && !ok ? ' — ' + extra : '')); };
const measure = (root) => ev(`(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && r.right > 0; };
  const small = [], targets = [];
  for (const e of document.querySelectorAll(${JSON.stringify(root)} + ' *')) {
    if (!vis(e) || e.closest('svg,script,style')) continue;
    if ([...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 14.99) small.push(e.tagName + ':' + e.textContent.trim().slice(0, 25));
    if (e.matches('button, input:not([type=checkbox]), summary')) { const r = e.getBoundingClientRect(); if (r.height < 43.5) targets.push(e.tagName + ':' + (e.textContent || e.id).trim().slice(0, 25) + ':' + Math.round(r.height)); }
  }
  return { hscroll: document.documentElement.scrollWidth > innerWidth + 1, small: small.slice(0, 5), targets: targets.slice(0, 5) };
})()`);

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://localhost:' + server.address().port;
  const made = await call('create_campaign', { name: 'Raffle2026', kind: 'raffle', age_restricted: true, public_page_enabled: true, keep_until: '2027-12-31', details_text: '1st Prize £1,200 · 2nd £500 · 3rd £300 · five of £100',
    tiers: [{ name: 'Ticket', price: 2 }], blocks: [{ type: 'physical', label: 'Printed', number_prefix: '', range_start: 10001, range_end: 10200 }, { type: 'digital', label: 'Online', number_prefix: 'O', range_start: 15001, range_end: 15100 }] }, { session: SA });
  T('tickets').forEach(t => { t.status = 'unsold'; });
  T('campaigns').forEach(c => { c.active = true; c.is_draft = false; });
  const id = made.body.campaign.id, tier = made.body.tiers[0].id;
  const block = (type) => made.body.blocks.find(b => b.type === type).id;
  const sell = (n, method, b) => call('record_sale', { campaign_id: id, tier_counts: { [tier]: n }, auto_assign_block_id: b, method, payer_name: 'Margaret Buyer', contact_value: '07700900321', client_ref: 'cr-' + Math.random().toString(36).slice(2, 12), build: '9999999' }, { session: SA });
  await sell(50, 'machine', block('physical')); await sell(10, 'machine', block('digital')); await sell(3, 'cash', block('physical'));

  await launch();
  await view(390, 844);
  await open(base + '/theme.css', 'document.body');
  await ev(`localStorage.setItem('pc_session', JSON.stringify({ session: ${JSON.stringify(SA)}, user: ${JSON.stringify({ id: 'uA-sa', name: 'superadmin', role: 'superadmin', org_id: 'org-A', mobile: '07000000001' })}, campaigns: [], org: null, lastCampaignId: null })); 'ok'`);
  await open(base + '/index.html', "document.querySelector('#headerRight button')");
  for (let k = 0; k < 6; k++) { await ev(`viewMode = 'admin'; render(); 'ok'`); if (await waitFor(`document.querySelector('.tabs button')`, 2500)) break; }
  check('a raffle has a "Prize draw" button under Campaigns', await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Prize draw'))`));
  await click('button', 'Prize draw');
  check('the draw screen shows 60 paid tickets and warns that 3 cash tickets would be left out', await waitFor(`/60 paid tickets/.test(document.getElementById('adminContent').innerText) && /3 ticket\\(s\\) sold for cash/.test(document.getElementById('adminContent').innerText)`), await ev(`document.getElementById('adminContent').innerText.slice(0, 500)`));
  await ev(`document.getElementById('drawPrizes').value = '£1200, 500, 300, 100, 100, 100, 100, 100'; document.getElementById('drawExtras').value = '3'; 'ok'`);
  await click('button', 'Save prizes');
  check('saving the prizes says so', await waitFor(`/Prizes saved/.test((document.getElementById('toast') || {}).textContent)`));
  check('the number of consolation prizes is kept and shown back as 3', await ev(`document.getElementById('drawExtras').value === '3'`));
  await ev(`document.querySelector('.gw-switch input').click(); 'ok'`);
  check('the public page can be switched on', await waitFor(`/now public/.test(document.getElementById('toast').textContent)`));
  let m = await measure('#adminContent');
  check('office screen at 390px: no sideways scroll, big enough text and buttons', !m.hscroll && !m.small.length && !m.targets.length, JSON.stringify(m));
  await shot('admin-before-lock');

  const openLog = await open(base + '/draw/svp-osterley', `!document.getElementById('main').hidden`);
  check('the public page opens at /draw/<parish>', openLog && await ev(`/Tickets are still on sale/.test(document.getElementById('status').textContent) && document.querySelectorAll('#board li').length === 12 && /Consolation prizes/.test(document.getElementById('board').textContent) && document.querySelectorAll('#board li .nm').length === 11`));
  await ev(`document.getElementById('tkt').value = '10001'; document.getElementById('checkBtn').click(); 'ok'`);
  check('checking a paid ticket says it will be in the draw', await waitFor(`/will be in the draw/.test(document.getElementById('answer').textContent)`));
  check('before the draw the public page does not talk about collecting prizes yet', await ev(`!onScreen('claimCard')`));
  check('the ordinary public page has no practice button', await ev(`!onScreen('practiceCard') && !onScreen('pStart')`));
  const key = (await call('draw_get', { campaign_id: id }, { session: SA })).body.practice_key;
  const buy = base + '/buy.html?campaign_id=' + id;
  const linkFacts = () => ev(`(() => { const a = document.querySelector('a.drawlink'); if (!a) return null; const r = a.getBoundingClientRect(); return { text: a.textContent.trim(), href: a.getAttribute('href'), target: a.getAttribute('target'), h: Math.round(r.height), font: parseFloat(getComputedStyle(a).fontSize), top: Math.round(r.top), hscroll: document.documentElement.scrollWidth > innerWidth + 1 }; })()`);
  await open(buy, "document.querySelector('.top h1')");
  let l = await linkFacts();
  check('the buying page has a link for ticket holders, near the top, opening in a new tab', l && /Already have a ticket/.test(l.text) && l.href === '/draw.html?c=' + id && l.target === '_blank' && l.h >= 44 && l.font >= 15 && l.top < 300 && !l.hscroll, JSON.stringify(l));
  await shot('buy-with-link-390');
  await view(320, 640); await open(buy, "document.querySelector('.top h1')"); l = await linkFacts();
  check('and fits a 320px phone', l && l.h >= 44 && !l.hscroll, JSON.stringify(l));
  await view(390, 844);
  await open(base + l.href, "!document.getElementById('main').hidden");
  check('the link opens the draw page', await ev(`document.querySelectorAll('#board li').length === 12`));
  await open(base + '/draw/svp-osterley?practice=' + key, `!document.getElementById('main').hidden`);
  check('the private practice link does', await waitFor(`onScreen('pStart')`));
  await click('#pStart');
  check('a practice draw can be started before anything is locked, clearly marked PRACTICE', await waitFor(`!document.getElementById('flag').hidden && !document.getElementById('practiceBtns').hidden`));
  await click('#pNext');
  check('the first practice prize is drawn and listed', await waitFor(`/Practice winner: ticket/.test(document.getElementById('note').textContent)`), await ev(`document.getElementById('note').textContent`));
  m = await measure('#main');
  check('public page at 390px: no sideways scroll, big enough text and buttons', !m.hscroll && !m.small.length && !m.targets.length, JSON.stringify(m));
  await shot('public-practice-390');
  // jump the practice to just before the consolation prizes: ONE press then shows all three together
  await ev(`practice.picks = practice.list.slice(0, 8).map((t, i) => ({ k: i + 1, amount: practice.prizes[i], ticket: t, round: 1, randomness: 'x' })); paintBoard(); $('pNext').disabled = false; 'ok'`);
  await click('#pNext');
  check('practice: one press draws the three consolation prizes together', await waitFor(`practice.picks.length === 11 && getComputedStyle(document.getElementById('group')).display !== 'none' && document.querySelectorAll('#group .chip').length === 3 && [...document.querySelectorAll('#group .chip b')].every(b => /^O?\\d{5}$/.test(b.textContent)) && /Practice winners/.test(document.getElementById('note').textContent) && document.getElementById('pNext').disabled`, 40000), await ev(`document.getElementById('note').textContent`));
  check('and the practice winners are three different tickets, none of the first eight', await ev(`new Set(practice.picks.map(p => p.ticket)).size === 11`));
  await click('#pEnd');
  check('ending practice clears it away: the banner and practice buttons are off the screen, no winners listed', await ev(`!onScreen('flag') && !onScreen('practiceBtns') && !document.querySelector('#board .tk:not(.none)')`));

  await open(base + '/index.html', "document.querySelector('#headerRight button')");
  for (let k = 0; k < 6; k++) { await ev(`viewMode = 'admin'; render(); 'ok'`); if (await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Prize draw'))`, 2500)) break; }
  await click('button', 'Prize draw');
  await waitFor(`/Lock the list and close sales/.test(document.getElementById('adminContent').innerText)`);
  await click('button', 'Lock the list and close sales');
  check('locking shows the code of the list and the first prize button', await waitFor(`/The list is locked/.test(document.getElementById('adminContent').innerText) && /Draw Runner-up — £100 \\(1 of 8\\)/.test(document.getElementById('adminContent').innerText)`), await ev(`document.getElementById('adminContent').innerText.slice(0, 600)`));
  await shot('admin-locked');
  for (let k = 1; k <= 5; k++) {
    await click('button.primary', `(${k} of 8)`);
    const got = await waitFor(`document.querySelectorAll('#adminContent b').length && /\\(${k + 1} of 8\\)/.test(document.getElementById('adminContent').innerText)`);
    if (!got) { check('prize ' + k + ' is drawn', false, await ev(`document.getElementById('adminContent').innerText.slice(0, 600)`)); break; }
  }
  // The last three cash prizes are watched LIVE on the public page, which celebrates 3rd, 2nd and (much more) 1st.
  await open(base + '/draw/svp-osterley', `!document.getElementById('main').hidden`);
  const press = async (k) => { const r = await call('draw_next', { campaign_id: id, k }, { session: SA }); if (r.status !== 200) console.log('  (draw_next ' + k + ' answered ' + r.status + ': ' + String(r.raw).slice(0, 120) + ')'); return r; };
  const badgeOff = () => waitFor(`!document.getElementById('badge').classList.contains('on')`, 20000);
  await press(6);
  check('3rd prize: a bronze badge appears, the stage glows and confetti falls', await waitFor(`document.getElementById('badge').classList.contains('p3') && /Third prize/.test(document.getElementById('badge').textContent) && document.getElementById('stage').classList.contains('glow3')`, 40000));
  check('confetti has been launched (pieces are in the air)', await ev('fx.count() > 0'));
  const pageVisible = await ev("document.visibilityState === 'visible'");   // a hidden test-browser tab pauses animation frames, so nothing can be painted
  if (!pageVisible) console.log('  (test browser tab is hidden: the canvas painting check is skipped)');
  check('and is really drawn on the canvas', !pageVisible || await waitFor(`(() => { const c = document.getElementById('fx'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i]) return true; return false; })()`, 8000), await ev(`JSON.stringify({ count: fx.count(), vis: document.visibilityState, calm, w: document.getElementById('fx').width, h: document.getElementById('fx').height, iw: innerWidth })`));
  check('3rd prize is smaller than 1st: no full-screen takeover', await ev(`!document.getElementById('fanfare').classList.contains('on')`));
  await badgeOff();
  await press(7);
  check('2nd prize: a silver badge appears', await waitFor(`document.getElementById('badge').classList.contains('p2') && /Second prize/.test(document.getElementById('badge').textContent)`, 40000));
  await badgeOff();
  await press(8);
  check('1st prize: the whole screen turns into a celebration with the amount and the winning number', await waitFor(`document.getElementById('fanfare').classList.contains('on') && /£1,200/.test(document.getElementById('ffAmount').textContent) && /^O?\\d{5}$/.test(document.getElementById('ffNum').textContent) && document.getElementById('ffPractice').hidden`, 40000), await ev(`JSON.stringify({ picks: live.picks.map(p => p.k), pending: live.pending, busy, on: document.getElementById('fanfare').className, amt: document.getElementById('ffAmount').textContent, num: document.getElementById('ffNum').textContent })`));
  check('the number on the celebration is the number on the winners list', await ev(`document.getElementById('ffNum').textContent === document.querySelector('#board li .tk').textContent`));
  await sleep(1500);
  m = await measure('#fanfare');
  check('1st prize screen at 390px: no sideways scroll, big enough text, Continue button big enough', !m.hscroll && !m.small.length && !m.targets.length, JSON.stringify(m));
  await shot('fanfare-390');
  await view(1366, 768); await sleep(600); await shot('fanfare-1366'); await view(320, 640); await sleep(400);
  check('and it fits a 320px phone', await ev(`(() => { const r = document.querySelector('#fanfare .box').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1; })()`));
  await view(390, 844);
  await click('#ffClose');
  check('tapping Continue closes it straight away', await waitFor(`!document.getElementById('fanfare').classList.contains('on')`, 3000));
  check('then the winners list is complete for the cash prizes', await waitFor(`document.querySelectorAll('#board .tk:not(.none)').length === 8`, 8000));
  // back to the office screen for the consolation prizes
  await open(base + '/index.html', "document.querySelector('#headerRight button')");
  for (let k = 0; k < 6; k++) { await ev(`viewMode = 'admin'; render(); 'ok'`); if (await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Prize draw'))`, 2500)) break; }
  await click('button', 'Prize draw');
  await waitFor(`/Draw all 3 consolation prizes together/.test(document.getElementById('adminContent').innerText)`);
  check('after the cash prizes there is ONE button for all the consolation prizes', await ev(`[...document.querySelectorAll('button.primary')].filter(b => !b.disabled).length === 1`));
  await click('button.primary', 'consolation prizes together');
  check('one press draws all three, and the toast says so', await waitFor(`/Every prize has been drawn/.test(document.getElementById('adminContent').innerText)`, 40000), await ev(`document.getElementById('adminContent').innerText.slice(0, 600)`));
  check('all eleven prizes drawn, with names hidden until asked', await ev(`/Every prize has been drawn/.test(document.getElementById('adminContent').innerText) && !/Margaret Buyer/.test(document.getElementById('adminContent').innerText)`));
  await ev(`[...document.querySelectorAll('#adminContent input[type=checkbox]')].pop().click(); 'ok'`);
  check('ticking "Show names" shows who won', await waitFor(`/Margaret Buyer/.test(document.getElementById('adminContent').innerText)`));
  await click('button', 'Download the winners');
  check('the Download button says what it did', await waitFor(`/Downloaded 11 winners/.test(document.getElementById('toast').textContent)`, 5000), await ev(`document.getElementById('toast').textContent`));
  const csv = (await ev('drawCsv()')).replace(/^\uFEFF/, '').split('\r\n');
  const blank = csv.indexOf('');
  check('the winners file has a header, then 11 winners, the 1st prize first and the consolation prizes last', blank === 12 && /^Prize,Prize amount \(£\),Ticket number,Winner name,Mobile or email,Sold by,How it was paid/.test(csv[0]) && /^1st prize,1200,/.test(csv[1]) && csv.slice(9, 12).every(r => /^Consolation prize,,/.test(r)), JSON.stringify(csv.slice(0, 3)));
  check('each winner has name, mobile (with a space so Excel keeps the 0), who sold it and how it was paid', csv.slice(1, 12).every(r => r.includes('Margaret Buyer') && r.includes('07700 900321') && r.includes('superadmin') && r.includes('Card machine')), csv[1]);
  check('and the file ends with the list code and a warning about personal details', csv.some(r => /^Code of the list,/.test(r)) && csv.some(r => /personal details/.test(r)));
  await shot('admin-done');

  await open(base + '/draw/svp-osterley?practice=' + key, `!document.getElementById('main').hidden`);
  check('once the list is locked the practice link says it is closed', await waitFor(`onScreen('practiceCard') && !onScreen('pStart') && /Practice is closed/.test(document.getElementById('practiceText').textContent)`));
  await open(base + '/draw/svp-osterley', `!document.getElementById('main').hidden`);
  check('after the real draw nothing says PRACTICE', await ev(`!onScreen('flag') && !onScreen('practiceBtns')`));
  check('the three consolation prizes show together on the stage, side by side', await waitFor(`getComputedStyle(document.getElementById('group')).display !== 'none' && document.querySelectorAll('#group .chip').length === 3 && [...document.querySelectorAll('#group .chip b')].every(b => /^O?\\d{5}$/.test(b.textContent)) && /^Consolation prizes$/.test(document.getElementById('what').textContent.trim())`, 20000), await ev(`document.getElementById('group').innerHTML.slice(0, 400)`));
  m = await measure('#main');
  check('with the consolation prizes on the stage, 390px phone: no sideways scroll, big enough text', !m.hscroll && !m.small.length && !m.targets.length, JSON.stringify(m));
  await shot('public-group-390');
  check('the public page lists eleven winning tickets (the consolation prizes too) and no names', await ev(`document.querySelectorAll('#board .tk:not(.none)').length === 11 && /Consolation prizes/.test(document.getElementById('board').textContent) && !/Margaret/.test(document.body.innerText) && /complete/.test(document.getElementById('status').textContent)`));
  check('once every prize is drawn the page says how to collect: contacted by the parish, write to the parish email, paper ticket stub, online ticket owner check, consolation prizes first come first served',
    await waitFor(`onScreen('claimCard') && (() => { const t = document.getElementById('claimCard').innerText; const a = document.querySelector('#claimCard a'); return /Collecting your prize/.test(t) && /contacted by the parish/.test(t) && /ticket number/.test(t) && /contact details/.test(t) && /ticket stub/.test(t) && /own the mobile number or email/.test(t) && /first come, first served/.test(t) && /There are 3/.test(t) && a && a.getAttribute('href') === 'mailto:office@parish.example'; })()`), await ev(`document.getElementById('claimCard').innerText`));
  m = await measure('#claimCard');
  check('the collecting-your-prize card at 390px: no sideways scroll, big enough text', !m.hscroll && !m.small.length, JSON.stringify(m));
  await click('#verifyBtn');
  check('"Check the result" works everything out again and matches', await waitFor(`/Everything matches/.test(document.getElementById('checks').textContent)`), await ev(`document.getElementById('checks').innerText.slice(0, 500)`));
  await open(buy, "document.querySelector('.fatal h1')");
  l = await linkFacts();
  check('once sales have closed the buying page links to the winners', l && /see the winners/.test(l.text) && l.h >= 44 && !l.hscroll, JSON.stringify(l));
  await shot('buy-closed-390');
  await open(base + '/draw/svp-osterley', "!document.getElementById('main').hidden");
  await view(320, 700); await sleep(500);
  m = await measure('#main');
  check('public page at 320px: no sideways scroll, big enough text and buttons', !m.hscroll && !m.small.length && !m.targets.length, JSON.stringify(m));
  await shot('public-done-320');
  await view(1366, 768); await click('#bigBtn'); await sleep(800);
  check('big screen keeps the draw and the winners only', await ev(`document.body.classList.contains('big') && getComputedStyle(document.getElementById('checkForm').closest('.card')).display === 'none' && getComputedStyle(document.querySelector('.boardcard')).display !== 'none'`));
  await shot('public-big');
  check('no script errors on any screen', !pageErrors.length, pageErrors.join(' | '));

  console.log(failures ? failures + ' FAILED' : 'ALL PASSED');
  try { proc.kill(); } catch { /* gone */ }
  server.close(); process.exit(failures ? 1 : 0);
})().catch((e) => { console.log('CRASHED', e); try { proc.kill(); } catch { /* gone */ } process.exit(1); });
