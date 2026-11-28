// UI screenshots for the undo-request banner and before/after rollback.
// puppeteer-core: NODE_PATH=/workspace/shottool/node_modules node test/undo-ui.mjs
// Local server only; page screenshots never include a URL bar.
import puppeteer from 'puppeteer-core';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '/workspace/shots/brass-undo';
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const PORT = +(process.env.PORT || 0) || (29400 + Math.floor(Math.random() * 400));
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-undoui-'));
const BASE = `http://${HOST}:${PORT}/`;

let failures = 0;
function check(cond, msg) {
    console.log((cond ? 'PASS ' : 'FAIL ') + msg);
    if (!cond) failures++;
    return !!cond;
}

function startServer() {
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
        const tryHome = () => http.get(BASE, r => {
            r.resume();
            if (r.statusCode === 200 || r.statusCode === 304) ok();
            else setTimeout(tryHome, 80);
        }).on('error', () => setTimeout(tryHome, 80));
        setTimeout(tryHome, 80);
    });
}

const args = ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const launch = () => puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args });

async function mkPage(browser, tag, w, h, url) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
    page.tag = tag;
    page.on('pageerror', e => console.warn(`[${tag}] pageerror: ${e.message}`));
    await page.goto(url, { waitUntil: 'networkidle0' });
    return page;
}

async function shot(page, name) {
    const dest = path.join(SHOTS, `${name}.png`);
    await page.screenshot({ path: dest });
    console.log('shot', dest);
    return dest;
}

async function readyGame(page) {
    await page.waitForFunction(() => window.__bb3d && __bb3d.state, { timeout: 20000 });
    await page.evaluate(() => { if (__bb3d.fx) __bb3d.fx.setMode('off'); });
}

const moneyOf = page => page.evaluate(() => {
    const el = document.querySelector('#hud-money b');
    return el ? el.textContent : null;
});
const versionOf = page => page.evaluate(() => __bb3d && __bb3d.version);
const myTurn = page => page.evaluate(() => !!(window.__bb3d && __bb3d.myTurn()));
const canRequest = page => page.evaluate(() => !!(__bb3d.msg && __bb3d.msg.undo && __bb3d.msg.undo.canRequest));
const hasBanner = page => page.evaluate(() => {
    const el = document.querySelector('#undo-banner');
    return !!(el && !el.hidden && el.offsetHeight > 0);
});
const bannerText = page => page.evaluate(() => {
    const el = document.querySelector('#undo-banner');
    return el && !el.hidden ? el.innerText : '';
});

async function waitTurn(page, ms = 20000) {
    await page.waitForFunction(() => window.__bb3d && __bb3d.myTurn(), { timeout: ms });
}

async function doLoan(page) {
    await waitTurn(page);
    await page.click('[data-a="loan"]');
    await sleep(200);
    await page.waitForSelector('#hand button.card', { visible: true });
    await page.click('#hand button.card');
    await sleep(200);
    await page.waitForSelector('[data-b="ok"]:not([disabled])', { visible: true });
    const v = await versionOf(page);
    await page.click('[data-b="ok"]');
    await page.waitForFunction(prev => __bb3d && __bb3d.version !== prev, { timeout: 10000 }, v);
}

let srv;
const shots = [];
try {
    srv = await startServer();
    const bA = await launch(), bB = await launch();
    const A = await mkPage(bA, 'A', 1280, 800, BASE + '?test=1&low=1');
    await A.type('#name', '甲');
    await A.click('[data-create="2"]:not([data-solo])');
    await A.waitForFunction(() => document.querySelector('#lobby').classList.contains('active')
        && document.querySelector('#lobby-code').textContent.length === 4);
    const code = await A.$eval('#lobby-code', e => e.textContent);
    console.log('room', code);
    const B = await mkPage(bB, 'B', 1440, 900, `${BASE}?room=${code}&test=1&low=1`);
    await B.type('#name', '乙');
    await B.click('#join');
    await A.waitForFunction(() => !document.querySelector('#lobby-start').disabled);
    await A.click('#lobby-start');
    await Promise.all([readyGame(A), readyGame(B)]);
    await sleep(600);

    // Whose turn is it? That player takes a loan so money visibly jumps.
    const aTurn = await myTurn(A);
    const actor = aTurn ? A : B;
    const other = aTurn ? B : A;
    const actorName = actor.tag;
    console.log('first turn:', actorName);

    const moneyBefore = {
        A: await moneyOf(A),
        B: await moneyOf(B),
    };
    shots.push(await shot(A, '01-before-loan-A'));
    await doLoan(actor);
    await sleep(400);
    const moneyAfter = {
        A: await moneyOf(A),
        B: await moneyOf(B),
    };
    check(moneyAfter[actorName] !== moneyBefore[actorName], `loan changed ${actorName}'s money ${moneyBefore[actorName]} → ${moneyAfter[actorName]}`);
    shots.push(await shot(actor, '02-after-loan-actor'));
    shots.push(await shot(other, '03-after-loan-other'));

    // Disabled-at-start is already past; button should now be requestable.
    check(await canRequest(A) && await canRequest(B), 'both can request undo after the loan');
    await other.click('#btn-undo');
    await Promise.all([
        A.waitForFunction(() => document.querySelector('#undo-banner') && !document.querySelector('#undo-banner').hidden, { timeout: 5000 }),
        B.waitForFunction(() => document.querySelector('#undo-banner') && !document.querySelector('#undo-banner').hidden, { timeout: 5000 }),
    ]);
    const textOther = await bannerText(other);
    const textActor = await bannerText(actor);
    check(await hasBanner(A) && await hasBanner(B), 'banner visible on both clients');
    check(/悔棋请求/.test(textOther) && /请求撤回/.test(textOther), 'initiator banner names the request');
    check(/同意/.test(textActor) && /拒绝/.test(textActor), 'the other player sees 同意/拒绝');
    check(/\d+\s*秒/.test(textActor) && /\d+\s*秒/.test(textOther), 'countdown is shown');
    shots.push(await shot(other, '04-request-banner-initiator'));
    shots.push(await shot(actor, '05-request-banner-voter'));

    // Mobile viewport of the voter, after a resize + relayout
    await actor.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
    await actor.evaluate(() => { if (__bb3d.layoutInsets) __bb3d.layoutInsets(); if (__bb3d.renderUndo) __bb3d.renderUndo(); });
    await sleep(400);
    shots.push(await shot(actor, '06-request-banner-mobile'));
    const mobileBanner = await actor.evaluate(() => {
        const el = document.querySelector('#undo-banner');
        if (!el || el.hidden) return { missing: true };
        const r = el.getBoundingClientRect();
        const ok = el.querySelector('.ub-ok'), no = el.querySelector('.ub-no');
        const obr = ok && ok.getBoundingClientRect();
        const nbr = no && no.getBoundingClientRect();
        return {
            top: r.top, bottom: r.bottom, width: r.width, height: r.height,
            fullyOnScreen: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
            hasVote: !!(ok && no),
            voteOnScreen: !!(obr && nbr && obr.top >= 0 && nbr.bottom <= innerHeight),
        };
    });
    check(!mobileBanner.missing && mobileBanner.fullyOnScreen, 'mobile banner is fully on screen');
    check(mobileBanner.hasVote && mobileBanner.voteOnScreen, 'mobile 同意/拒绝 buttons are on screen');

    await actor.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await actor.evaluate(() => { if (__bb3d.layoutInsets) __bb3d.layoutInsets(); if (__bb3d.renderUndo) __bb3d.renderUndo(); });
    await sleep(250);

    await actor.waitForSelector('#undo-banner .ub-ok', { visible: true });
    const v2 = await versionOf(A);
    await actor.click('#undo-banner .ub-ok');
    await A.waitForFunction(prev => __bb3d && __bb3d.version !== prev
        && !(__bb3d.msg.undo && __bb3d.msg.undo.request), { timeout: 8000 }, v2);
    await sleep(400);
    const moneyUndone = {
        A: await moneyOf(A),
        B: await moneyOf(B),
    };
    check(moneyUndone.A === moneyBefore.A && moneyUndone.B === moneyBefore.B,
        `after agree, money restored (A ${moneyUndone.A}, B ${moneyUndone.B})`);
    check(!(await hasBanner(A)) && !(await hasBanner(B)), 'banner hidden after a successful undo');
    shots.push(await shot(actor, '07-after-undo-actor'));
    shots.push(await shot(other, '08-after-undo-other'));

    // Button disabled when nothing is left to undo
    const reason = await A.evaluate(() => {
        const b = document.querySelector('#btn-undo');
        return { hidden: b.hidden, aria: b.getAttribute('aria-disabled'), title: b.title };
    });
    check(reason.aria === 'true' && /没有可撤回/.test(reason.title), 'button disabled with 没有可撤回的动作');

    await bA.close(); await bB.close();
} catch (e) {
    console.error(e);
    failures++;
} finally {
    if (srv) srv.kill('SIGTERM');
}

console.log('\nshots:', shots.join('\n'));
console.log(failures ? `${failures} failure(s)` : 'undo UI checks passed');
process.exit(failures ? 1 : 0);
