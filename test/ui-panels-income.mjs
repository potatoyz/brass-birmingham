// Info-panel drag + persist, income-track tokens, loan well move, off-turn
// build preview (highlights, click does not build).
// puppeteer-core lives in /workspace/shottool:
//   NODE_PATH=/workspace/shottool/node_modules node test/ui-panels-income.mjs
import puppeteer from 'puppeteer-core';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '/workspace/shots/brass-income';
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const PORT = +(process.env.PORT || 0) || (29200 + Math.floor(Math.random() * 400));
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-ui3-'));
const BASE = (process.env.BASE || `http://${HOST}:${PORT}/`).replace(/\/?$/, '/');

function startServer() {
    if (process.env.BASE) return Promise.resolve(null);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const srv = spawn('node', [path.join(ROOT, 'server/index.js')], {
        cwd: ROOT,
        env: { ...process.env, PORT: String(PORT), HOST, DATA_DIR, AI_DELAY_MS: '40' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    srv.stdout.on('data', d => { logs += d; });
    srv.stderr.on('data', d => { logs += d; });
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('server start timeout\n' + logs.slice(-800))), 15000);
        const check = () => http.get(`http://${HOST}:${PORT}/health`, r => {
            r.resume();
            if (r.statusCode === 200) { clearTimeout(t); resolve(srv); }
            else setTimeout(check, 80);
        }).on('error', () => setTimeout(check, 80));
        // health may 404 if not implemented — also accept the home page
        const tryHome = () => http.get(`http://${HOST}:${PORT}/`, r => {
            r.resume();
            if (r.statusCode === 200 || r.statusCode === 304) { clearTimeout(t); resolve(srv); }
            else setTimeout(tryHome, 80);
        }).on('error', () => setTimeout(tryHome, 80));
        setTimeout(tryHome, 120);
    });
}

const args = ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const launch = () => puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args });
const errors = [], results = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond }); console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`); };

const srv = await startServer();
const browser = await launch();
const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080 });
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(e.message));
await page.goto(BASE + '?test=1', { waitUntil: 'networkidle0' });
await page.type('#name', '我');
await page.click('[data-solo][data-create="4"]');
await page.waitForFunction(() => window.__bb3d && __bb3d.state && document.querySelector('#game').classList.contains('active'), { timeout: 25000 });
await page.evaluate(() => { if (__bb3d.fx) __bb3d.fx.speed = 1; });
await sleep(800);

const markerInfo = () => page.evaluate(() => __bb3d.board.incomeMarkerInfo());
const spaces = () => page.evaluate(() => __bb3d.state.players.map(p => p.incomeSpace));

// ---- income tokens on the printed track at game start (all on well 10)
const m0 = await markerInfo();
ok('4 income tokens on the board', m0.length === 4, JSON.stringify(m0));
ok('all start on well 10', m0.every(m => m.space === 10) && (await spaces()).every(s => s === 10), JSON.stringify(await spaces()));
{
    const xz = m0.map(m => `${m.x.toFixed(3)},${m.z.toFixed(3)}`);
    ok('same-well tokens are offset, not overlapping', new Set(xz).size === 4, xz.join(' | '));
    const spread = Math.max(...m0.map(m => m.x)) - Math.min(...m0.map(m => m.x))
        + Math.max(...m0.map(m => m.z)) - Math.min(...m0.map(m => m.z));
    ok('same-well spread is visible but tight', spread > 0.2 && spread < 2.5, spread.toFixed(3));
}

async function focusWell(space) {
    await page.evaluate(space => {
        const b = __bb3d.board, p = b.incomeWorld(space, 0, 1, 0);
        b.controls.target.set(p.x, 0, p.z);
        b.camera.position.set(p.x, 6.2, p.z + 3.0);
        b.camera.lookAt(b.controls.target);
        b.controls.update(); b.dirty = true;
    }, space);
    await sleep(250);
}
await focusWell(10);
await page.screenshot({ path: path.join(SHOTS, 'income-track-desktop.png') });

// ---- loan: token moves, money +30, preview text shows wells + £
await page.evaluate(() => __bb3d.board.resetView());
await sleep(200);
const beforeLoan = await page.evaluate(() => ({
    space: __bb3d.state.players[__bb3d.me].incomeSpace,
    money: __bb3d.state.players[__bb3d.me].money,
    level: __bb3d.state.getIncomeLevel(__bb3d.me),
    turn: __bb3d.myTurn(),
}));
ok('it is my turn at the start', beforeLoan.turn);
// pick a card and open the loan confirm so we can read the cost copy
await page.click('#hand .card');
await sleep(200);
await page.click('.act[data-a="loan"]');
await sleep(200);
const loanCopy = await page.evaluate(() => document.querySelector('#panel')?.innerText || '');
ok('loan panel shows £30 gain', /£30/.test(loanCopy), loanCopy.slice(0, 200));
ok('loan panel shows wells moved and income change', /回退\s*\d+\s*格/.test(loanCopy) && /收入/.test(loanCopy) && /第\s*\d+\s*格/.test(loanCopy), loanCopy.slice(0, 240));
await page.screenshot({ path: path.join(SHOTS, 'loan-before.png') });
const justBefore = await page.evaluate(() => ({ money: __bb3d.state.players[__bb3d.me].money, version: __bb3d.version }));
await page.click('#panel [data-b="ok"]');
await page.waitForFunction(() => __bb3d.state.players[__bb3d.me].incomeSpace === 7, { timeout: 8000 });
const afterLoanMoney = await page.evaluate(() => {
    const a = __bb3d, p = a.state.players[a.me];
    const log = document.querySelector('#log, .log, #side-left')?.innerText || document.body.innerText;
    return { money: p.money, space: p.incomeSpace, log, settled: /收入结算/.test(log), hasLoan30: /贷款\+£30/.test(log) };
});
ok('loan log shows +£30', afterLoanMoney.hasLoan30, afterLoanMoney.log.slice(0, 400));
// Confirming a loan can also be the last action of the round; income then
// settles in the same burst (level −3 → pay £3), so cash may already be +27.
ok('loan pays £30', afterLoanMoney.hasLoan30 && (afterLoanMoney.money === justBefore.money + 30 || afterLoanMoney.money === justBefore.money + 27),
    `${justBefore.money} → ${afterLoanMoney.money} (settled=${afterLoanMoney.settled})`);
await sleep(900);
const afterLoan = await page.evaluate(() => ({
    space: __bb3d.state.players[__bb3d.me].incomeSpace,
    money: __bb3d.state.players[__bb3d.me].money,
    level: __bb3d.state.getIncomeLevel(__bb3d.me),
    markers: __bb3d.board.incomeMarkerInfo(),
    me: __bb3d.me,
}));
ok('loan moved the marker 3 wells (0→−3 band)', afterLoan.space === beforeLoan.space - 3 && afterLoan.space === 7, JSON.stringify({ beforeLoan, afterLoan: { space: afterLoan.space, money: afterLoan.money, level: afterLoan.level } }));
ok('loan income 0 → −3', afterLoan.level === -3);
const mine = afterLoan.markers.find(m => m.pid === afterLoan.me);
ok('3D token followed the new well', mine && mine.space === 7, JSON.stringify(mine));
const others = afterLoan.markers.filter(m => m.pid !== afterLoan.me);
ok('other tokens stayed on well 10', others.every(m => m.space === 10), JSON.stringify(others));
await focusWell(7);
await page.screenshot({ path: path.join(SHOTS, 'loan-after.png') });

// ---- panel drag + persist + camera isolation + reset
await page.evaluate(() => __bb3d.board.resetView());
await sleep(200);
const cam0 = await page.evaluate(() => {
    const t = __bb3d.board.controls.target;
    return { x: t.x, y: t.y, z: t.z };
});
const hud0 = await page.$eval('#hud', e => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; });
const handle = await page.$('#hud > .drag-handle');
ok('hud has a visible drag handle', !!(handle) && await page.$eval('#hud > .drag-handle', e => e.offsetWidth > 0 && e.offsetHeight > 0));
const hb = await handle.boundingBox();
await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
await page.mouse.down();
await page.mouse.move(hb.x + 260, hb.y + 140, { steps: 12 });
await page.mouse.up();
await sleep(200);
const hud1 = await page.$eval('#hud', e => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top }; });
ok('hud moved after drag', Math.abs(hud1.l - hud0.l) > 80 && Math.abs(hud1.t - hud0.t) > 40, JSON.stringify({ hud0, hud1 }));
const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('bb3d_panel_pos') || '{}'));
ok('drag position saved in localStorage', stored.hud && Math.abs(stored.hud.left - hud1.l) < 3, JSON.stringify(stored.hud));
const cam1 = await page.evaluate(() => { const t = __bb3d.board.controls.target; return { x: t.x, y: t.y, z: t.z }; });
ok('dragging a panel does not pan the 3D camera', Math.hypot(cam1.x - cam0.x, cam1.y - cam0.y, cam1.z - cam0.z) < 0.05, JSON.stringify({ cam0, cam1 }));
await page.screenshot({ path: path.join(SHOTS, 'panels-dragged.png') });

await page.reload({ waitUntil: 'networkidle0' });
await page.waitForFunction(() => window.__bb3d && __bb3d.state && document.querySelector('#game').classList.contains('active'), { timeout: 25000 });
await sleep(600);
const hud2 = await page.$eval('#hud', e => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top }; });
ok('hud position restored after refresh', Math.abs(hud2.l - hud1.l) < 8 && Math.abs(hud2.t - hud1.t) < 8, JSON.stringify({ hud1, hud2 }));

ok('reset button is visible', await page.$eval('#btn-reset-panels', e => !!(e.offsetWidth && e.offsetHeight)));
await page.click('#btn-reset-panels');
await sleep(300);
const hud3 = await page.$eval('#hud', e => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top }; });
ok('reset restores a default-like hud position', Math.abs(hud3.l - hud0.l) < 20 && Math.abs(hud3.t - hud0.t) < 20, JSON.stringify({ hud0, hud3 }));
const stored2 = await page.evaluate(() => localStorage.getItem('bb3d_panel_pos'));
ok('reset clears saved positions', !stored2 || stored2 === '{}', stored2);

// ---- off-turn build preview. After refresh the next round may already be
// our turn again; pass once so we are waiting and can preview without submitting.
for (let i = 0; i < 4 && await page.evaluate(() => !!(__bb3d.myTurn && __bb3d.myTurn())); i++) {
    const v = await page.evaluate(() => {
        const a = __bb3d;
        a.net.send({ t: 'action', version: a.version, action: 'pass', cardIndex: 0, pendingData: {} });
        return a.version;
    });
    await page.waitForFunction(v => __bb3d.version !== v, { timeout: 8000 }, v);
    await sleep(200);
}
await page.waitForFunction(() => __bb3d.state && !__bb3d.myTurn() && __bb3d.me >= 0 && __bb3d.msg.room.status === 'playing', { timeout: 20000 });
const pre = await page.evaluate(() => ({
    money: __bb3d.state.players[__bb3d.me].money,
    board: Object.keys(__bb3d.state.boardIndustries || {}),
    version: __bb3d.version,
    hand: __bb3d.my.hand.length,
}));
ok('off-turn: no preview highlights yet', await page.evaluate(() => !document.body.classList.contains('build-preview') && (__bb3d.board.hl.slots.size || 0) === 0));
await page.click('#hand .card');
await sleep(400);
const prev = await page.evaluate(() => ({
    preview: document.body.classList.contains('build-preview'),
    tag: !!document.querySelector('#panel .preview-tag'),
    slots: [...(__bb3d.board.hl.slots || [])],
    color: (() => { const k = [...__bb3d.board.hl.slots][0]; const m = k && __bb3d.board.slotMeshes.get(k); return m ? '#' + m.material.color.getHexString() : null; })(),
    panel: document.querySelector('#panel')?.innerText || '',
}));
ok('off-turn: selecting a card turns on preview highlights', prev.preview && prev.slots.length > 0, JSON.stringify({ n: prev.slots.length, color: prev.color }));
ok('off-turn: panel shows a 预览 badge', prev.tag && /预览/.test(prev.panel), prev.panel.slice(0, 180));
ok('off-turn: highlight colour is preview cyan, not turn gold', prev.color && !/^#ffd34d$/i.test(prev.color), prev.color);

const slotKey = prev.slots[0];
const slotPt = await page.evaluate(key => {
    const p = __bb3d.board.screenOf('slot', key);
    return p;
}, slotKey);
ok('legal preview slot is on screen', !!(slotPt && slotPt.x > 0), JSON.stringify(slotPt));
await page.mouse.click(slotPt.x, slotPt.y);
await sleep(400);
const post = await page.evaluate(() => ({
    money: __bb3d.state.players[__bb3d.me].money,
    board: Object.keys(__bb3d.state.boardIndustries || {}),
    version: __bb3d.version,
    mode: __bb3d.ix.mode,
    panel: document.querySelector('#panel')?.innerText || '',
}));
ok('clicking a highlighted slot off-turn does not build', post.version === pre.version && JSON.stringify(post.board) === JSON.stringify(pre.board) && post.money === pre.money, JSON.stringify({ pre, post: { money: post.money, board: post.board, version: post.version, mode: post.mode } }));
ok('off-turn click stays in preview, does not enter a real build', post.mode === 'idle' && /预览/.test(post.panel));
await page.screenshot({ path: path.join(SHOTS, 'build-preview-offturn.png') });

// ---- mobile: drag still works, track tokens visible
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await sleep(800);
await focusWell(7);
await page.screenshot({ path: path.join(SHOTS, 'income-track-mobile.png') });
const mh = await page.$('#hud > .drag-handle');
ok('mobile: drag handle present', !!(mh));
if (mh) {
    const r0 = await page.$eval('#hud', e => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top }; });
    const bb = await mh.boundingBox();
    await page.touchscreen.touchStart(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await page.touchscreen.touchMove(Math.min(300, bb.x + 80), bb.y + 90);
    await page.touchscreen.touchEnd();
    await sleep(200);
    const r1 = await page.$eval('#hud', e => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top }; });
    ok('mobile: panel can be dragged', Math.abs(r1.l - r0.l) > 20 || Math.abs(r1.t - r0.t) > 20, JSON.stringify({ r0, r1 }));
    const vw = 390, vh = 844;
    ok('mobile: dragged panel stays in the viewport', r1.l < vw - 20 && r1.t < vh - 20 && r1.l + 40 > 0 && r1.t >= -1, JSON.stringify(r1));
    await page.screenshot({ path: path.join(SHOTS, 'panels-dragged-mobile.png') });
}

ok('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
await browser.close();
if (srv) srv.kill('SIGTERM');
const fail = results.filter(r => !r.ok);
console.log(`\n${results.length - fail.length}/${results.length} passed`);
console.log('shots', SHOTS);
process.exit(fail.length ? 1 : 0);
