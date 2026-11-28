// Placed industry tiles (and canal/rail links) must keep a coloured owner
// border but must not show a corner initial/seat badge that covers the art.
// HUD / player-panel badges stay. Screenshots go to SHOTS (default
// /workspace/shots/brass-hotfix-initials).
//   BASE=http://127.0.0.1:PORT SHOTS=... TAG=after node test/hide-tile-initials.mjs
import puppeteer from 'puppeteer-core';
import fs from 'fs';

const BASE = process.env.BASE || 'http://127.0.0.1:28791/';
const SHOTS = process.env.SHOTS || '/workspace/shots/brass-hotfix-initials';
const TAG = process.env.TAG || 'after';
const ASSERT_BADGES = process.env.ASSERT_BADGES === '1';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const errors = [];
const ok = (name, cond, info = '') => {
    results.push({ name, ok: !!cond });
    console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' — ' + info : ''}`);
};

fs.mkdirSync(SHOTS, { recursive: true });

const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(BASE.replace(/\/?$/, '/') + '?test=1', { waitUntil: 'networkidle0' });
await page.type('#name', '张伟');
await page.click('[data-solo][data-create="4"]');
await page.waitForFunction(() => window.__bb3d && __bb3d.state && __bb3d.board, { timeout: 20000 });
await page.evaluate(() => { if (__bb3d.fx && __bb3d.fx.setMode) __bb3d.fx.setMode('off'); });
await sleep(400);

// Inject placed tiles + links on the 3D board only (does not touch the rules
// engine). Freeze refresh so a later server tick cannot wipe them.
const placed = await page.evaluate(() => {
    const a = __bb3d;
    const tile = (type, playerId, level, cubes = 0, flipped = false) => ({
        type, playerId, level, flipped, resourceCubes: cubes,
        tileData: { level, resourceCubes: cubes },
    });
    const industries = {
        birmingham_0: tile('coalMine', 0, 1, 2),
        birmingham_1: tile('cottonMill', 1, 1),
        walsall_0: tile('brewery', 2, 1, 1),
        dudley_0: tile('ironWorks', 3, 1, 1),
        cannock_0: tile('coalMine', 0, 2, 0, true),
    };
    const links = {
        'birmingham-walsall': { type: 'canal', playerId: 0 },
        'birmingham-dudley': { type: 'canal', playerId: 1 },
        'dudley-wolverhampton': { type: 'canal', playerId: 2 },
    };
    const inject = () => {
        const s = Object.assign(Object.create(Object.getPrototypeOf(a.state)), a.state);
        s.boardIndustries = { ...(a.state.boardIndustries || {}), ...industries };
        s.boardLinks = { ...(a.state.boardLinks || {}), ...links };
        a.board.update(s, a.me);
    };
    a.refresh = () => {};
    inject();
    return {
        tileKeys: Object.keys(industries),
        linkIds: Object.keys(links),
        names: a.state.players.map(p => p.name),
    };
});
console.log('placed', JSON.stringify(placed));
// Let tile textures finish loading.
await sleep(1500);

const inspect = () => page.evaluate(() => {
    const b = __bb3d.board;
    const scan = (groups, wantKind) => {
        const items = [];
        for (const g of groups) {
            if (wantKind && g.userData.kind !== wantKind && g.name !== wantKind) continue;
            const planes = [], boxes = [];
            g.traverse(o => {
                if (!o.isMesh || !o.geometry) return;
                if (o.geometry.type === 'PlaneGeometry') {
                    planes.push({
                        name: o.name || '',
                        y: +o.position.y.toFixed(4),
                        w: +(o.geometry.parameters?.width || 0).toFixed(4),
                        x: +o.position.x.toFixed(4),
                        z: +o.position.z.toFixed(4),
                        renderOrder: o.renderOrder || 0,
                    });
                }
                if (o.geometry.type === 'BoxGeometry') {
                    boxes.push({
                        name: o.name || '',
                        w: +(o.geometry.parameters?.width || 0).toFixed(4),
                        h: +(o.geometry.parameters?.height || 0).toFixed(4),
                        d: +(o.geometry.parameters?.depth || 0).toFixed(4),
                    });
                }
            });
            // The old corner badge was a ~0.30–0.34 plane on top of the piece
            // (y ≈ 0.14–0.18). The owner glow sits on the board at y ≈ 0.006.
            const cornerBadges = planes.filter(p => p.y > 0.05 && p.w > 0.2 && p.w <= 0.45);
            const hasPlinth = boxes.some(x => x.name === 'ownerPlinth' || (x.h <= 0.08 && x.h >= 0.04 && Math.max(x.w, x.d) > 0.2));
            const hasGlow = planes.some(p => p.y < 0.02 && (p.name === 'ownerGlow' || p.w >= 0.3));
            items.push({
                kind: g.userData.kind || g.name,
                key: g.userData.key || g.userData.connId || g.userData.slotKey,
                cornerBadges,
                hasPlinth,
                hasGlow,
                planeYs: planes.map(p => p.y),
            });
        }
        return items;
    };
    const hud = [...document.querySelectorAll('#hud-badge .ob, #opps .ob, .opp .ob, .pcard .ob, #players .ob')];
    const allOb = [...document.querySelectorAll('.ob')].map(e => e.textContent.replace(/\s+/g, ''));
    return {
        tiles: scan(b.gTiles.children, 'tile'),
        links: scan(b.gBuiltLinks.children.filter(g => g.name === 'linkTile'), null),
        hudInitials: allOb,
        hudBadgeCount: document.querySelectorAll('.ob').length,
    };
});

const report = await inspect();
fs.writeFileSync(`${SHOTS}/${TAG}-inspect.json`, JSON.stringify(report, null, 2));
console.log('inspect', JSON.stringify(report, null, 2));

ok('injected industry tiles are on the board', report.tiles.length >= 5, `tiles=${report.tiles.length}`);
ok('injected canal links are on the board', report.links.length >= 3, `links=${report.links.length}`);

const tileBadges = report.tiles.reduce((n, t) => n + t.cornerBadges.length, 0);
const linkBadges = report.links.reduce((n, t) => n + t.cornerBadges.length, 0);
if (ASSERT_BADGES) {
    ok('BEFORE: placed industry tiles still have a corner initial badge (baseline)', tileBadges >= report.tiles.length, `tileBadges=${tileBadges}`);
    ok('BEFORE: placed canal/rail links still have a corner initial badge (baseline)', linkBadges >= report.links.length, `linkBadges=${linkBadges}`);
} else {
    ok('placed industry tiles do not render a corner player-initial badge', tileBadges === 0, `tileBadges=${tileBadges}`);
    ok('placed canal/rail links do not render a corner player-initial badge', linkBadges === 0, `linkBadges=${linkBadges}`);
}
ok('every placed industry tile still has a coloured plinth/border', report.tiles.every(t => t.hasPlinth), report.tiles.filter(t => !t.hasPlinth).map(t => t.key).join(','));
ok('every placed industry tile still has a coloured glow/border', report.tiles.every(t => t.hasGlow), report.tiles.filter(t => !t.hasGlow).map(t => t.key).join(','));
ok('every placed link still has a coloured plinth/border', report.links.every(t => t.hasPlinth), report.links.filter(t => !t.hasPlinth).map(t => t.key).join(','));
ok('HUD / player panels still show owner initials', report.hudBadgeCount > 0 && report.hudInitials.some(t => /张/.test(t)), `badges=${JSON.stringify(report.hudInitials)}`);

const look = (u, v, d) => page.evaluate((u, v, d) => {
    const b = __bb3d.board;
    // Keep whatever insets are current; we only pan/zoom the camera.
    const t = b.controls.target;
    t.set((u - 0.5) * 20, 0, (v - 0.5) * 20);
    b.camera.position.set(t.x, d * Math.cos(0.38), t.z + d * Math.sin(0.38));
    b.controls.update();
    b.dirty = true;
}, u, v, d);

const hideChrome = on => page.evaluate(on => {
    const ids = ['#hud', '#opps', '#toolbar', '#side-right', '#info-l', '#info-r',
        '#ticker', '#log', '#view-ctl', '#annot-ctl', '#dock', '#preview', '#toasts', '#tip'];
    for (const s of ids) {
        const e = document.querySelector(s);
        if (e) e.style.display = on ? 'none' : '';
    }
    if (__bb3d.layoutInsets) __bb3d.layoutInsets();
}, on);

const uvOf = (kind, id) => page.evaluate((kind, id) => {
    const b = __bb3d.board;
    let g;
    if (kind === 'tile') g = b.gTiles.children.find(x => x.userData.key === id);
    if (g) return { u: g.position.x / 20 + 0.5, v: g.position.z / 20 + 0.5 };
    const p = kind === 'link' ? b.linkWorld(id) : null;
    return p ? { u: p.x / 20 + 0.5, v: p.z / 20 + 0.5 } : null;
}, kind, id);

// Wide context shot with HUD visible (panel initials must remain).
await hideChrome(false);
await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 1 });
await sleep(400);
await page.evaluate(() => { if (__bb3d.board.resetView) __bb3d.board.resetView(); });
await sleep(500);
await page.screenshot({ path: `${SHOTS}/${TAG}-board.png` });
await page.screenshot({ path: `${SHOTS}/${TAG}-hud-badges.png` });

// Close-ups: set the viewport first (resize triggers resetView), then aim.
await page.setViewport({ width: 1100, height: 900, deviceScaleFactor: 2 });
await hideChrome(true);
await sleep(400);
const tileUV = await uvOf('tile', 'birmingham_0');
const linkUV = await uvOf('link', 'birmingham-walsall');
const mid = tileUV || { u: 0.62, v: 0.68 };
await look(mid.u - 0.015, mid.v - 0.01, 5.4);
await sleep(500);
await page.screenshot({ path: `${SHOTS}/${TAG}-cluster.png` });
if (tileUV) {
    await look(tileUV.u, tileUV.v, 2.5);
    await sleep(500);
    await page.screenshot({ path: `${SHOTS}/${TAG}-tile-close.png` });
}
if (linkUV) {
    await look(linkUV.u, linkUV.v, 2.7);
    await sleep(500);
    await page.screenshot({ path: `${SHOTS}/${TAG}-link-close.png` });
}

ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
const fail = results.filter(r => !r.ok);
console.log(`\n${results.length - fail.length}/${results.length} passed`);
process.exit(fail.length ? 1 : 0);
