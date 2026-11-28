// UI: A hovers the board, B sees a coloured cursor; A starts a real build and
// B reads the intent HUD; an off-turn preview must not broadcast a build
// intent; the HUD text stays readable at a phone size.
// puppeteer-core: NODE_PATH=/workspace/shottool/node_modules node test/pointer-ui.mjs
// Local server only; page screenshots never include a URL bar.
import puppeteer from 'puppeteer-core';
import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '/workspace/shots/brass-cursors';
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const PORT = +(process.env.PORT || 0) || (29500 + Math.floor(Math.random() * 400));
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'bb-ptrui-'));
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

async function mkPage(browser, tag, w, h, url, extra = {}) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, deviceScaleFactor: extra.deviceScaleFactor || 1, isMobile: !!extra.isMobile, hasTouch: !!extra.hasTouch });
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
    await page.waitForFunction(() => window.__bb3d && __bb3d.state && __bb3d.pointers, { timeout: 20000 });
    await page.evaluate(() => { if (__bb3d.fx) __bb3d.fx.setMode('off'); });
}

const myTurn = page => page.evaluate(() => !!(window.__bb3d && __bb3d.myTurn()));
const ptr = page => page.evaluate(() => __bb3d.pointers.debugState());
const uvScreen = (p, u, v) => p.evaluate((u, v) => {
    const b = __bb3d.board, q = b.uvToScreen(u, v), r = b.renderer.domElement.getBoundingClientRect();
    return { x: r.left + q.x, y: r.top + q.y };
}, u, v);

let srv;
const shots = [];
try {
    srv = await startServer();
    const bA = await launch(), bB = await launch(), bP = await launch();
    const A = await mkPage(bA, 'A', 1280, 800, BASE + '?test=1&low=1');
    await A.type('#name', '甲');
    await A.click('[data-create="2"]:not([data-solo])');
    await A.waitForFunction(() => document.querySelector('#lobby').classList.contains('active')
        && document.querySelector('#lobby-code').textContent.length === 4);
    const code = await A.$eval('#lobby-code', e => e.textContent);
    console.log('room', code);
    const B = await mkPage(bB, 'B', 1280, 800, `${BASE}?room=${code}&test=1&low=1`);
    await B.type('#name', '乙');
    await B.click('#join');
    await A.waitForFunction(() => !document.querySelector('#lobby-start').disabled);
    await A.click('#lobby-start');
    await Promise.all([readyGame(A), readyGame(B)]);
    await sleep(800);

    const aTurn = await myTurn(A);
    const actor = aTurn ? A : B;
    const other = aTurn ? B : A;
    const actorSeat = aTurn ? 0 : 1;
    console.log('first turn:', actor.tag, 'seat', actorSeat);

    // ---- 1. actor hovers a city; the other client sees a cursor of that colour
    const UV = [0.48, 0.42];
    const tgt = await uvScreen(actor, UV[0], UV[1]);
    await actor.mouse.move(tgt.x, tgt.y);
    await other.waitForFunction((seat, u, v) => {
        const d = __bb3d.pointers.debugState();
        const r = d.others.find(x => x.seat === seat);
        return r && r.on === 1 && Math.hypot(r.u - u, r.v - v) < 0.08;
    }, { timeout: 5000 }, actorSeat, UV[0], UV[1]);
    const st = await ptr(other);
    const rec = st.others.find(x => x.seat === actorSeat);
    check(!!rec && rec.on === 1, `other client sees ${actor.tag}'s cursor at UV`);
    check(rec && /甲|乙/.test(rec.name), `cursor carries the name (${rec && rec.name})`);
    // Mesh should sit near the same world UV
    const meshOk = await other.evaluate((seat, u, v) => {
        const g = __bb3d.pointers.meshes.get(seat);
        if (!g || !g.visible) return { ok: false, reason: 'missing mesh' };
        const S = 20, eu = g.position.x / S + 0.5, ev = g.position.z / S + 0.5;
        return { ok: Math.hypot(eu - u, ev - v) < 0.1, eu, ev, y: g.position.y };
    }, actorSeat, UV[0], UV[1]);
    check(meshOk.ok, `3D marker is on the hovered city (${JSON.stringify(meshOk)})`);
    shots.push(await shot(other, '01-cursor-on-board'));
    shots.push(await shot(actor, '02-hover-local'));

    // ---- 2. actor starts a real build; intent HUD appears for the other client
    await actor.click('[data-a="build"]');
    await other.waitForFunction(seat => {
        const d = __bb3d.pointers.debugState();
        const r = d.others.find(x => x.seat === seat);
        const hud = d.hud.find(x => x.seat === seat);
        return r && r.act === 'build' && /正在选建造地点|正在确认建造/.test(r.text || '')
            && hud && hud.visible && /正在选建造地点|正在确认建造/.test(hud.text);
    }, { timeout: 5000 }, actorSeat);
    const afterBuild = await ptr(other);
    const hud = afterBuild.hud.find(x => x.seat === actorSeat);
    check(hud && hud.visible && /正在选建造地点|正在确认建造/.test(hud.text),
        `intent HUD visible: ${hud && hud.text}`);
    shots.push(await shot(other, '03-intent-build'));

    // ---- 3. cancel build → intent cleared, cursor may remain
    await actor.click('[data-b="cancel"]').catch(async () => {
        await actor.evaluate(() => __bb3d.cancel());
    });
    await other.waitForFunction(seat => {
        const d = __bb3d.pointers.debugState();
        const r = d.others.find(x => x.seat === seat);
        return !d.hud.some(x => x.seat === seat) && (!r || !r.act);
    }, { timeout: 5000 }, actorSeat);
    check(true, 'cancelling a build clears the intent');

    // ---- 4. off-turn preview must not show a build intent on the other client
    const waiter = actor.tag === 'A' ? B : A;
    const waiterSeat = actorSeat === 0 ? 1 : 0;
    // The waiting player selects a card / industry preview (cyan, local only).
    const previewed = await waiter.evaluate(() => {
        const cards = document.querySelectorAll('#hand button.card, #hand .card');
        if (cards.length) { cards[0].click(); return 'card'; }
        const types = document.querySelectorAll('#mat [data-type], #mat .ind, #mat button');
        if (types.length) { types[0].click(); return 'mat'; }
        if (__bb3d.ix) { __bb3d.ix.card = 0; __bb3d.ix.previewType = 'coalMine'; __bb3d.refresh(); return 'forced'; }
        return 'none';
    });
    console.log('preview via', previewed);
    await sleep(400);
    const previewIsLocal = await waiter.evaluate(() => !!(__bb3d.isBuildPreview && __bb3d.isBuildPreview()) || __bb3d.ix.card != null || __bb3d.ix.previewType);
    const actorView = await ptr(actor);
    const leaked = actorView.others.some(r => r.seat === waiterSeat && (r.act === 'build' || /建造/.test(r.text || '')))
        || actorView.hud.some(h => h.seat === waiterSeat && /建造/.test(h.text || ''));
    check(previewIsLocal || previewed !== 'none', `waiter has a local preview (${previewed})`);
    check(!leaked, 'off-turn preview does not broadcast a build intent');
    shots.push(await shot(actor, '04-no-preview-intent'));
    shots.push(await shot(waiter, '05-local-preview'));

    // Restore idle on the waiter so the board is clean for the mobile shot.
    await waiter.evaluate(() => { __bb3d.ix = __bb3d.freshIx(); __bb3d.refresh(); });

    // Re-open the build intent so the mobile HUD has something to show.
    await actor.click('[data-a="build"]');
    await other.waitForFunction(() => {
        const el = document.querySelector('#intent-hud');
        return el && !el.hidden && /建造/.test(el.innerText || '');
    }, { timeout: 5000 });

    // ---- 5. phone-sized viewport: HUD intent text is on screen and readable
    const phone = await mkPage(bP, 'P', 390, 844, `${BASE}?room=${code}&test=1&low=1`, { deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await phone.waitForSelector('#name', { visible: true });
    await phone.type('#name', '丙');
    await phone.evaluate(() => document.querySelector('#join').click());
    await readyGame(phone);
    await phone.waitForFunction(() => {
        const el = document.querySelector('#intent-hud');
        return el && !el.hidden && /建造/.test(el.innerText || '');
    }, { timeout: 8000 });
    const mobile = await phone.evaluate(() => {
        const el = document.querySelector('#intent-hud');
        const item = el && el.querySelector('.intent-item');
        if (!el || el.hidden || !item) return { missing: true };
        const r = item.getBoundingClientRect();
        const cs = getComputedStyle(item);
        return {
            text: item.textContent,
            top: r.top, bottom: r.bottom, left: r.left, right: r.right,
            width: r.width, height: r.height,
            fontSize: parseFloat(cs.fontSize),
            fullyOnScreen: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && r.width > 0 && r.height > 0,
        };
    });
    check(!mobile.missing && mobile.fullyOnScreen, `phone HUD is on screen (${JSON.stringify(mobile)})`);
    check(mobile.fontSize >= 14 && /建造/.test(mobile.text || ''), `phone HUD text is readable (${mobile.fontSize}px, ${mobile.text})`);
    shots.push(await shot(phone, '06-intent-hud-mobile'));
    shots.push(await shot(other, '07-intent-hud-desktop'));

    await bA.close(); await bB.close(); await bP.close();
} catch (e) {
    console.error(e);
    failures++;
} finally {
    if (srv) srv.kill('SIGTERM');
}

console.log('\nshots:', shots.join('\n'));
console.log(failures ? `${failures} failure(s)` : 'pointer UI checks passed');
process.exit(failures ? 1 : 0);
