// Log panel: vertical scroll only (no horizontal scrollbar). Long lines wrap.
// puppeteer-core lives in /workspace/shottool:
//   NODE_PATH=/workspace/shottool/node_modules node test/log-no-xscroll.mjs
// TAG=before|after (screenshot prefix). ASSERT=0 skips the no-x-scroll checks
// (used to capture the pre-fix overflow).
import puppeteer from 'puppeteer-core';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '/workspace/shots/brass-log-scroll';
const TAG = process.env.TAG || 'after';
const ASSERT = process.env.ASSERT !== '0';
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const PORT = +(process.env.PORT || 0) || (29300 + Math.floor(Math.random() * 400));
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-logx-'));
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
        const ok = () => { clearTimeout(t); resolve(srv); };
        const tryHome = () => http.get(`http://${HOST}:${PORT}/`, r => {
            r.resume();
            if (r.statusCode === 200 || r.statusCode === 304) ok();
            else setTimeout(tryHome, 80);
        }).on('error', () => setTimeout(tryHome, 80));
        setTimeout(tryHome, 80);
    });
}

const MEASURE_JS = () => {
    const measure = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { sel, missing: true };
        const cs = getComputedStyle(el);
        return {
            sel,
            sw: el.scrollWidth, cw: el.clientWidth,
            sh: el.scrollHeight, ch: el.clientHeight,
            dx: el.scrollWidth - el.clientWidth,
            dy: el.scrollHeight - el.clientHeight,
            overflowX: cs.overflowX, overflowY: cs.overflowY,
            visible: !!(el.offsetWidth || el.offsetHeight),
        };
    };
    const dock = document.querySelector('#log-dock');
    const popup = document.querySelector('#log');
    return {
        wide: document.body.classList.contains('wide-info'),
        showLog: document.body.classList.contains('show-log'),
        vw: innerWidth, vh: innerHeight,
        logN: (__bb3d.msg.log || []).length,
        dockN: document.querySelectorAll('#log-dock .le').length,
        popupN: document.querySelectorAll('#log .le').length,
        hasLoan: (__bb3d.msg.log || []).some(e => e.d && e.d.act === 'loan'),
        hasBuild: (__bb3d.msg.log || []).some(e => e.d && e.d.act === 'build'),
        dock: measure('#log-dock'),
        lscroll: measure('#log-dock .lscroll'),
        popup: measure('#log'),
        dockBoxW: dock && dock.getBoundingClientRect().width,
        popupBoxW: popup && popup.getBoundingClientRect().width,
    };
};

function checkNoX(name, m, results, ok) {
    if (!m || m.missing || !m.visible) {
        ok(`${name} present`, false, m && m.missing ? 'missing' : 'not visible');
        return;
    }
    ok(`${name} no x-scroll (scrollWidth<=clientWidth+1)`, m.dx <= 1, `${m.sel} dx=${m.dx} sw=${m.sw} cw=${m.cw} overflowX=${m.overflowX}`);
}

const results = [], errors = [];
const ok = (name, cond, info = '') => { results.push({ name, ok: !!cond }); console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`); };

let srv;
try {
    srv = await startServer();
    const browser = await puppeteer.launch({
        executablePath: '/usr/bin/google-chrome',
        headless: 'new',
        args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080 });
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE + '?test=1', { waitUntil: 'networkidle0' });
    await page.type('#name', '我');
    await page.click('[data-solo][data-create="4"]');
    await page.waitForFunction(() => window.__bb3d && __bb3d.state, { timeout: 20000 });
    await page.evaluate(() => { __bb3d.fx.speed = 0; if (__bb3d.fx.mode !== undefined) __bb3d.fx.mode = 'off'; });

    let tookLoan = false;
    for (let guard = 0; guard < 80; guard++) {
        await page.waitForFunction(() => __bb3d.myTurn(), { timeout: 60000 });
        const st = await page.evaluate(() => {
            const a = __bb3d;
            const log = a.msg.log || [];
            return {
                round: a.state.round,
                acts: a.state.actionsThisTurn,
                canLoan: a.state.canTakeLoan(a.me),
                hand: (a.state.players[a.me] && a.state.players[a.me].hand || []).length,
                builds: log.filter(e => e.d && e.d.act === 'build').length,
                loans: log.filter(e => e.d && e.d.act === 'loan').length,
                detailed: log.filter(e => e.d).length,
            };
        });
        if (st.round >= 4 && st.acts === 0 && st.builds >= 2 && (st.loans >= 1 || st.detailed >= 8)) break;
        const v = await page.evaluate((wantLoan) => {
            const a = __bb3d;
            if (wantLoan && a.state.canTakeLoan(a.me) && a.state.players[a.me].hand.length) {
                a.net.send({ t: 'action', version: a.version, action: 'loan', cardIndex: 0, pendingData: {} });
                return { v: a.version, loan: true };
            }
            const s = Object.assign(Object.create(GameState.prototype), JSON.parse(JSON.stringify(a.msg.game)));
            const d = AIPlayer.chooseAction(s, new GameLogic(s), a.me, 'normal');
            a.net.send({ t: 'action', version: a.version, ...d });
            return { v: a.version, loan: false };
        }, !tookLoan && st.canLoan);
        if (v.loan) tookLoan = true;
        await page.waitForFunction(ver => __bb3d.version !== ver, { timeout: 8000 }, v.v);
        await sleep(150);
    }

    // Extra long lines so wrap vs x-scroll is obvious (real loan/build rows stay too).
    await page.evaluate(() => {
        const a = __bb3d;
        const longLoc = 'Wolverhampton-Coalbrookdale-Stoke-on-Trent-Warrington';
        const longMsg = '建造 陶瓷 III @' + longLoc + '，并补充说明：' + '煤炭铁矿商人啤酒来源与翻面收入变化详情'.repeat(6);
        a.msg.log.unshift({
            type: '', ts: Date.now(), playerId: 0, message: longMsg,
            d: {
                act: 'build',
                main: { t: 'pottery', lv: 3, loc: longLoc },
                spent: 30,
                res: [
                    { r: 'coal', src: 'tile', loc: longLoc, owner: 0, n: 2 },
                    { r: 'iron', src: 'market', price: 6, n: 1 },
                    { r: 'beer', src: 'merchant', loc: longLoc, n: 1 },
                ],
                inc: [{ pid: 0, from: 10, to: 7 }],
            },
        });
        a.msg.log.unshift({
            type: 'system', ts: Date.now(), message: '超长系统说明：' + '贷款回退三个收入等级并把棋子放到新等级最高的那一格，同时记录花费来源与无法横向撑开面板。'.repeat(4),
        });
        a.renderLog();
    });
    await sleep(400);

    // ---- 1920 dock ----
    let info = await page.evaluate(MEASURE_JS);
    console.log('1920', JSON.stringify(info, null, 1));
    ok('1920 wide-info dock visible', info.wide && info.lscroll && !info.lscroll.missing && info.dockN > 3);
    ok('1920 has build (and loan if legal)', info.hasBuild, `loan=${info.hasLoan} build=${info.hasBuild} logN=${info.logN}`);
    if (ASSERT) {
        checkNoX('1920 #log-dock .lscroll', info.lscroll, results, ok);
        ok('1920 dock still scrolls vertically', info.lscroll.dy > 0, `dy=${info.lscroll.dy} sh=${info.lscroll.sh} ch=${info.lscroll.ch}`);
    } else {
        console.log(`BEFORE 1920 lscroll dx=${info.lscroll && info.lscroll.dx} dy=${info.lscroll && info.lscroll.dy} overflowX=${info.lscroll && info.lscroll.overflowX}`);
    }
    await page.screenshot({ path: `${SHOTS}/${TAG}-1920-dock.png` });
    const dockEl = await page.$('#log-dock');
    if (dockEl) await dockEl.screenshot({ path: `${SHOTS}/${TAG}-1920-dock-zoom.png` });
    const lscrollEl = await page.$('#log-dock .lscroll');
    if (lscrollEl) await lscrollEl.screenshot({ path: `${SHOTS}/${TAG}-1920-lscroll.png` });

    // ---- 1280 popup ----
    await page.setViewport({ width: 1280, height: 800 });
    await sleep(800);
    await page.evaluate(() => document.body.classList.add('show-log'));
    await sleep(400);
    info = await page.evaluate(MEASURE_JS);
    console.log('1280', JSON.stringify(info, null, 1));
    ok('1280 popup log visible', info.showLog && info.popup && info.popup.visible && info.popupN > 3);
    if (ASSERT) {
        checkNoX('1280 #log', info.popup, results, ok);
        ok('1280 popup still scrolls vertically', info.popup.dy > 0, `dy=${info.popup.dy}`);
    } else {
        console.log(`BEFORE 1280 #log dx=${info.popup && info.popup.dx} dy=${info.popup && info.popup.dy} overflowX=${info.popup && info.popup.overflowX}`);
    }
    await page.screenshot({ path: `${SHOTS}/${TAG}-1280-popup.png` });
    const logEl = await page.$('#log');
    if (logEl) await logEl.screenshot({ path: `${SHOTS}/${TAG}-1280-popup-zoom.png` });

    // ---- phone drawer ----
    await page.evaluate(() => document.body.classList.remove('show-log'));
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await sleep(800);
    await page.waitForFunction(() => window.__bb3d && __bb3d.state && __bb3d.msg && __bb3d.msg.log && document.querySelector('#log'), { timeout: 30000 });
    await page.evaluate(() => { __bb3d.fx.speed = 0; if (__bb3d.fx.mode !== undefined) __bb3d.fx.mode = 'off'; });
    // Re-inject long lines if a mobile-emulation reload wiped them.
    await page.evaluate(() => {
        const a = __bb3d;
        const longLoc = 'Wolverhampton-Coalbrookdale-Stoke-on-Trent-Warrington';
        if (!(a.msg.log || []).some(e => (e.message || '').includes('超长系统说明'))) {
            const longMsg = '建造 陶瓷 III @' + longLoc + '，并补充说明：' + '煤炭铁矿商人啤酒来源与翻面收入变化详情'.repeat(6);
            a.msg.log.unshift({
                type: '', ts: Date.now(), playerId: 0, message: longMsg,
                d: {
                    act: 'build', main: { t: 'pottery', lv: 3, loc: longLoc }, spent: 30,
                    res: [
                        { r: 'coal', src: 'tile', loc: longLoc, owner: 0, n: 2 },
                        { r: 'iron', src: 'market', price: 6, n: 1 },
                        { r: 'beer', src: 'merchant', loc: longLoc, n: 1 },
                    ],
                    inc: [{ pid: 0, from: 10, to: 7 }],
                },
            });
            a.msg.log.unshift({
                type: 'system', ts: Date.now(),
                message: '超长系统说明：' + '贷款回退三个收入等级并把棋子放到新等级最高的那一格，同时记录花费来源与无法横向撑开面板。'.repeat(4),
            });
        }
        a.renderLog();
        document.body.classList.add('show-log');
    });
    await sleep(500);
    info = await page.evaluate(MEASURE_JS);
    console.log('390', JSON.stringify(info, null, 1));
    ok('390 phone log drawer visible', info.showLog && info.popup && info.popup.visible && info.popupN > 3);
    if (ASSERT) {
        checkNoX('390 #log', info.popup, results, ok);
        ok('390 drawer still scrolls vertically', info.popup.dy > 0, `dy=${info.popup.dy}`);
    } else {
        console.log(`BEFORE 390 #log dx=${info.popup && info.popup.dx} dy=${info.popup && info.popup.dy} overflowX=${info.popup && info.popup.overflowX}`);
    }
    await page.screenshot({ path: `${SHOTS}/${TAG}-390-popup.png` });
    const mobLog = await page.$('#log');
    if (mobLog) await mobLog.screenshot({ path: `${SHOTS}/${TAG}-390-popup-zoom.png` });

    ok('no console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await browser.close();
} finally {
    if (srv) srv.kill('SIGTERM');
}

const fail = results.filter(r => !r.ok);
console.log(`\n${results.length - fail.length}/${results.length} passed (${TAG})`);
process.exit(fail.length ? 1 : 0);
