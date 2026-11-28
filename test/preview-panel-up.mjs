// Off-turn build-preview panel stays fully on screen, above the hand/actions.
//   NODE_PATH=/workspace/shottool/node_modules node test/preview-panel-up.mjs
import puppeteer from 'puppeteer-core';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '/workspace/shots/brass-preview-panel';
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const PORT = +(process.env.PORT || 0) || (29300 + Math.floor(Math.random() * 400));
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-preview-panel-'));
const BASE = (process.env.BASE || `http://${HOST}:${PORT}/`).replace(/\/?$/, '/');

function startServer() {
    if (process.env.BASE) return Promise.resolve(null);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const srv = spawn('node', [path.join(ROOT, 'server/index.js')], {
        cwd: ROOT,
        env: { ...process.env, PORT: String(PORT), HOST, DATA_DIR, AI_DELAY_MS: '12000' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    srv.stdout.on('data', d => { logs += d; });
    srv.stderr.on('data', d => { logs += d; });
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('server start timeout\n' + logs.slice(-800))), 15000);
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

const overlapArea = (a, b) => {
    const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return x * y;
};

const inPageLayout = () => ({
    vw: window.innerWidth,
    vh: window.innerHeight,
    preview: document.body.classList.contains('build-preview'),
    panelClass: document.querySelector('#panel')?.className || '',
    pos: getComputedStyle(document.querySelector('#panel')).position,
    panel: (() => { const b = document.querySelector('#panel').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; })(),
    hand: (() => { const b = document.querySelector('#hand').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; })(),
    actions: (() => { const b = document.querySelector('#actions').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; })(),
    title: (() => { const e = document.querySelector('#panel .ptitle'); if (!e) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, text: e.innerText }; })(),
    exit: (() => { const e = document.querySelector('#panel [data-b=cancel-preview]'); if (!e) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, text: e.innerText }; })(),
    why: (() => { const e = document.querySelector('#panel .prev-why'); if (!e) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, text: e.innerText }; })(),
    okBtn: (() => { const e = document.querySelector('#panel [data-b=ok]'); if (!e) return null; const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, text: e.innerText }; })(),
});

function assertPanelInView(label, L, { expectPreview = true, expectWhy = false } = {}) {
    const eps = 1.5;
    ok(`${label}: panel fully in the viewport`,
        L.panel.top >= -eps && L.panel.bottom <= L.vh + eps && L.panel.left >= -eps && L.panel.right <= L.vw + eps,
        JSON.stringify({ vw: L.vw, vh: L.vh, panel: L.panel }));
    const oh = overlapArea(L.panel, L.hand);
    const oa = overlapArea(L.panel, L.actions);
    ok(`${label}: little or no overlap with #hand`, oh <= 4, `overlap=${oh.toFixed(1)} panel=${JSON.stringify(L.panel)} hand=${JSON.stringify(L.hand)}`);
    ok(`${label}: little or no overlap with #actions`, oa <= 4, `overlap=${oa.toFixed(1)} panel=${JSON.stringify(L.panel)} actions=${JSON.stringify(L.actions)}`);
    if (expectPreview) {
        ok(`${label}: preview mode is on`, L.preview && /preview/.test(L.panelClass) && L.pos === 'fixed', JSON.stringify({ preview: L.preview, cls: L.panelClass, pos: L.pos }));
        const vis = (r, name) => {
            ok(`${label}: ${name} is visible in the panel and viewport`,
                !!r && r.top >= -eps && r.bottom <= L.vh + eps && r.top >= L.panel.top - eps && r.bottom <= L.panel.bottom + eps && r.right > r.left,
                JSON.stringify(r));
        };
        vis(L.title, 'title');
        vis(L.exit, 'exit button');
        if (expectWhy) vis(L.why, 'cost/block footer');
    }
}

const srv = await startServer();
const browser = await launch();
const page = await browser.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(e.message));

await page.setViewport({ width: 1600, height: 1000 });
await page.goto(BASE + '?test=1', { waitUntil: 'networkidle0' });
await page.type('#name', '我');
await page.click('[data-solo][data-create="4"]');
await page.waitForFunction(() => window.__bb3d && __bb3d.state && document.querySelector('#game').classList.contains('active'), { timeout: 25000 });
await page.evaluate(() => { if (__bb3d.fx) __bb3d.fx.speed = 1; });
await sleep(600);

async function checkLoanPanel() {
    await page.click('[data-a=loan]');
    await sleep(300);
    const loan = await page.evaluate(inPageLayout);
    const text = await page.evaluate(() => document.querySelector('#panel')?.innerText || '');
    ok('on-turn loan: confirm panel is usable',
        /贷款/.test(text) && loan.pos !== 'fixed' && !loan.preview && loan.panel.top >= -1 && loan.panel.bottom <= loan.vh + 1,
        JSON.stringify({ pos: loan.pos, preview: loan.preview, panel: loan.panel, text: text.slice(0, 120) }));
    ok('on-turn loan: panel sits in the dock, not covering the hand',
        overlapArea(loan.panel, loan.hand) <= 4 && loan.panel.bottom <= loan.hand.top + 4,
        JSON.stringify({ panel: loan.panel, hand: loan.hand, overlap: overlapArea(loan.panel, loan.hand) }));
    const hasCancel = await page.$('#panel [data-b=cancel]');
    if (hasCancel) await hasCancel.click();
    await sleep(200);
}

// ---- on-turn confirm panel must stay in the dock, not use the lifted preview layout
await page.waitForFunction(() => __bb3d.myTurn && __bb3d.myTurn(), { timeout: 45000 });
await checkLoanPanel();
const didLoan = true;

// ---- go off-turn so we can open the preview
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

await page.click('#hand .card');
await sleep(400);

const desk = await page.evaluate(inPageLayout);
assertPanelInView('desktop', desk);

// click a highlighted slot so the cost/block footer appears
const slotKey = await page.evaluate(() => [...(__bb3d.board.hl.slots || [])][0] || null);
if (slotKey) {
    const slotPt = await page.evaluate(key => __bb3d.board.screenOf('slot', key), slotKey);
    if (slotPt && slotPt.x > 0) {
        await page.mouse.click(slotPt.x, slotPt.y);
        await sleep(400);
    }
}
const desk2 = await page.evaluate(inPageLayout);
assertPanelInView('desktop after slot click', desk2, { expectWhy: !!desk2.why });
await page.screenshot({ path: path.join(SHOTS, 'desktop.png') });

// long list: keep title + exit (and why, if present) visible while the body scrolls
await page.evaluate(() => {
    const list = document.querySelector('#panel .prev-list') || document.querySelector('#panel .preview-body');
    if (!list) return;
    const host = document.querySelector('#panel .prev-list') || list;
    for (let i = 0; i < 24; i++) {
        const d = document.createElement('div');
        d.textContent = `测试地点 ${i + 1} · 棉纺厂（£${10 + i}）`;
        host.appendChild(d);
    }
    const body = document.querySelector('#panel .preview-body');
    if (body) body.scrollTop = body.scrollHeight;
});
await sleep(200);
const long = await page.evaluate(inPageLayout);
assertPanelInView('desktop long list', long, { expectWhy: !!long.why });
const scrolled = await page.evaluate(() => {
    const body = document.querySelector('#panel .preview-body');
    return body ? { scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight } : null;
});
ok('desktop long list: body can scroll while the frame stays put',
    !!scrolled && scrolled.scrollHeight > scrolled.clientHeight + 8 && scrolled.scrollTop > 0,
    JSON.stringify(scrolled));
await page.screenshot({ path: path.join(SHOTS, 'desktop-long.png') });

async function openOffTurnPreview() {
    for (let i = 0; i < 4 && await page.evaluate(() => !!(__bb3d.myTurn && __bb3d.myTurn())); i++) {
        const v = await page.evaluate(() => {
            const a = __bb3d;
            a.net.send({ t: 'action', version: a.version, action: 'pass', cardIndex: 0, pendingData: {} });
            return a.version;
        });
        await page.waitForFunction(v => __bb3d.version !== v, { timeout: 8000 }, v);
        await sleep(200);
    }
    await page.waitForFunction(() => __bb3d.state && !__bb3d.myTurn() && __bb3d.me >= 0 && __bb3d.msg.room.status === 'playing' && document.querySelector('#hand .card'), { timeout: 20000 });
    await page.click('#hand .card');
    await sleep(400);
    const slotKey = await page.evaluate(() => [...(__bb3d.board.hl.slots || [])][0] || null);
    if (slotKey) {
        const slotPt = await page.evaluate(key => __bb3d.board.screenOf('slot', key), slotKey);
        if (slotPt && slotPt.x > 0) {
            await page.mouse.click(slotPt.x, slotPt.y);
            await sleep(300);
        }
    }
}

async function fillLongList() {
    await page.evaluate(() => {
        const list = document.querySelector('#panel .prev-list') || document.querySelector('#panel .preview-body');
        if (!list) return;
        const host = document.querySelector('#panel .prev-list') || list;
        for (let i = 0; i < 24; i++) {
            const d = document.createElement('div');
            d.textContent = `测试地点 ${i + 1} · 棉纺厂（£${10 + i}）`;
            host.appendChild(d);
        }
        const body = document.querySelector('#panel .preview-body');
        if (body) body.scrollTop = body.scrollHeight;
    });
    await sleep(200);
}

// ---- mobile. Switching to phone emulation reloads the page; rejoin, then reopen preview.
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await sleep(700);
await page.waitForFunction(() => window.__bb3d && __bb3d.state && document.querySelectorAll('#hand .card').length > 0, { timeout: 30000 });
await sleep(400);
await openOffTurnPreview();
const mob = await page.evaluate(inPageLayout);
assertPanelInView('mobile', mob, { expectWhy: !!mob.why });
await page.screenshot({ path: path.join(SHOTS, 'mobile.png') });

await fillLongList();
const mobLong = await page.evaluate(inPageLayout);
assertPanelInView('mobile long list', mobLong, { expectWhy: !!mobLong.why });
const mobScroll = await page.evaluate(() => {
    const body = document.querySelector('#panel .preview-body');
    return body ? { scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight } : null;
});
ok('mobile long list: body can scroll while the frame stays put',
    !!mobScroll && mobScroll.scrollHeight > mobScroll.clientHeight + 8 && mobScroll.scrollTop > 0,
    JSON.stringify(mobScroll));
await page.screenshot({ path: path.join(SHOTS, 'mobile-long.png') });

ok('no page errors', errors.length === 0, errors.slice(0, 4).join(' | '));
await browser.close();
if (srv) srv.kill('SIGTERM');
const fail = results.filter(r => !r.ok);
console.log(`${results.length - fail.length}/${results.length} passed`);
if (fail.length) {
    console.error('FAILED:', fail.map(f => f.name).join('; '));
    process.exit(1);
}
