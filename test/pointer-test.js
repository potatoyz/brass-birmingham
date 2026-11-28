// Live cursor + intent protocol: seated humans see each other; spectators
// cannot broadcast; leave / disconnect clear the cursor; intent is immediate;
// messages carry no hidden info; reconnects get a snapshot; bad u,v ignored.
// Spawns a local server on 127.0.0.1. Does not talk to any remote host.
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = 29300 + Math.floor(Math.random() * 400);
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bbptr-'));
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const URL = `ws://127.0.0.1:${PORT}/ws`;

let srv = null, logs = '';
let failures = 0;
function check(cond, msg) {
    console.log((cond ? 'PASS ' : 'FAIL ') + msg);
    if (!cond) failures++;
    return !!cond;
}

function startServer(extraEnv = {}) {
    logs = '';
    return new Promise((resolve, reject) => {
        srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
            env: {
                ...process.env,
                PORT: String(PORT),
                HOST: '127.0.0.1',
                DATA_DIR,
                AI_DELAY_MS: '40',
                ...extraEnv,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        srv.stdout.on('data', d => { logs += d; if (/listening/.test(d)) resolve(); });
        srv.stderr.on('data', d => { logs += d; process.stderr.write('[server] ' + d); });
        setTimeout(() => reject(new Error('server start timeout\n' + logs.slice(-800))), 15000);
    });
}
function stopServer() {
    return new Promise(r => {
        if (!srv) return r();
        srv.once('exit', r);
        srv.kill('SIGTERM');
        setTimeout(() => { try { srv.kill('SIGKILL'); } catch {} }, 2000);
    }).then(() => { srv = null; });
}

class Client {
    constructor(name, token) {
        this.name = name;
        this.token = token || crypto.randomBytes(16).toString('hex');
        this.last = null;
        this.msgs = [];
        this.waiters = [];
    }
    open() {
        return new Promise((resolve, reject) => {
            this.ws = new WebSocket(URL);
            this.ws.on('open', () => { this.send({ t: 'hello', token: this.token }); resolve(); });
            this.ws.on('error', reject);
            this.ws.on('message', d => this.onMsg(JSON.parse(d)));
        });
    }
    close() {
        return new Promise(r => { this.ws.once('close', r); this.ws.close(); });
    }
    send(o) { this.ws.send(JSON.stringify(o)); }
    onMsg(m) {
        this.msgs.push(m);
        if (m.t === 'room') this.last = m;
        for (const w of this.waiters.slice()) {
            if (w.pred(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(m); }
        }
    }
    wait(pred, ms = 5000, from = 0) {
        const already = this.msgs.slice(from).find(pred);
        if (already) return Promise.resolve(already);
        return new Promise((resolve, reject) => {
            const wrap = m => this.msgs.indexOf(m) >= from && pred(m);
            const w = { pred: wrap, resolve };
            this.waiters.push(w);
            setTimeout(() => {
                const i = this.waiters.indexOf(w);
                if (i >= 0) { this.waiters.splice(i, 1); reject(new Error(`${this.name}: timeout waiting`)); }
            }, ms);
        });
    }
    waitNew(pred, ms = 5000) { return this.wait(pred, ms, this.msgs.length); }
    mark() { return this.msgs.length; }
    pointers() { return this.msgs.filter(m => m.t === 'pointer' || m.t === 'pointers'); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function hiddenKeys(obj, acc = []) {
    if (!obj || typeof obj !== 'object') return acc;
    for (const [k, v] of Object.entries(obj)) {
        const lk = k.toLowerCase();
        if (/(hand|card|industry|cost|pendingdata|tiletype|slotindex)/.test(lk)) acc.push(k);
        if (v && typeof v === 'object') hiddenKeys(v, acc);
    }
    return acc;
}

async function setupGame() {
    const A = new Client('甲');
    const B = new Client('乙');
    await A.open(); await B.open();
    await A.wait(m => m.t === 'hello');
    await B.wait(m => m.t === 'hello');
    A.send({ t: 'create', name: '甲', seats: 2 });
    const room = await A.wait(m => m.t === 'room' && m.room && m.room.code);
    const code = room.room.code;
    B.send({ t: 'join', code, name: '乙' });
    await A.wait(m => m.t === 'room' && m.room.seats.filter(s => s.human).length === 2);
    A.send({ t: 'start' });
    await A.wait(m => m.t === 'room' && m.room.status === 'playing' && m.game);
    await B.wait(m => m.t === 'room' && m.room.status === 'playing' && m.game);
    return { A, B, code };
}

(async () => {
    await startServer();
    try {
        const { A, B, code } = await setupGame();

        // ---- 1. B receives A's position + intent; A does not get its own echo
        const beforeA = A.mark();
        const pWait = B.waitNew(m => m.t === 'pointer' && m.seat === 0 && m.on === 1);
        A.send({ t: 'pointer', u: 0.42, v: 0.55, act: 'build', text: '甲正在选建造地点' });
        const pos = await pWait;
        check(pos.u === 0.42 && pos.v === 0.55, `B got A's UV (${pos.u}, ${pos.v})`);
        check(pos.act === 'build' && pos.text === '甲正在选建造地点', `B got intent text: ${pos.text}`);
        check(pos.seat === 0 && pos.name === '甲', `seat/name on cursor: seat=${pos.seat} name=${pos.name}`);
        check(!A.msgs.slice(beforeA).some(m => m.t === 'pointer'), 'A does not receive an echo of its own cursor');

        // ---- 2. invalid u,v ignored (no broadcast)
        const markB = B.mark();
        A.send({ t: 'pointer', u: 'nope', v: 0.5 });
        A.send({ t: 'pointer', u: NaN, v: 0.2 });
        A.send({ t: 'pointer', u: Infinity, v: 0.2 });
        await sleep(120);
        check(!B.msgs.slice(markB).some(m => m.t === 'pointer'), 'invalid u,v are ignored');

        // ---- 3. intent change is immediate (even within the rate window)
        A.send({ t: 'pointer', u: 0.43, v: 0.55 });
        const intentWait = B.waitNew(m => m.t === 'pointer' && m.act === 'loan');
        A.send({ t: 'pointer', act: 'loan', text: '甲正在贷款' });
        const intent = await intentWait;
        check(intent.act === 'loan' && intent.text === '甲正在贷款', 'intent change arrives immediately');

        // ---- 4. no hidden fields on cursor messages
        const leak = hiddenKeys(intent).concat(hiddenKeys(pos));
        check(leak.length === 0, 'cursor messages have no hand/card/cost fields' + (leak.length ? ` (${leak})` : ''));

        // ---- 5. leave board clears the cursor but can keep intent
        const leaveWait = B.waitNew(m => m.t === 'pointer' && m.seat === 0 && m.on === 0);
        A.send({ t: 'pointer', on: 0, act: 'loan', text: '甲正在贷款' });
        const left = await leaveWait;
        check(left.on === 0, 'leaving the board clears the cursor');
        check(left.act === 'loan' && left.text === '甲正在贷款', 'intent is kept after leaving the board');

        // put the cursor back for later snapshot / disconnect tests
        A.send({ t: 'pointer', u: 0.31, v: 0.60, ladder: 1, act: 'loan', text: '甲正在贷款' });
        await B.waitNew(m => m.t === 'pointer' && m.seat === 0 && m.on === 1);

        // ---- 6. rooms.json is not written because of cursor traffic
        await sleep(500);
        const beforeSave = fs.existsSync(ROOMS_FILE) ? fs.readFileSync(ROOMS_FILE, 'utf8') : '';
        check(!/pointer|正在贷款|0\.31/.test(beforeSave), 'rooms.json has no cursor payload before burst');
        const mtime0 = fs.existsSync(ROOMS_FILE) ? fs.statSync(ROOMS_FILE).mtimeMs : 0;
        for (let i = 0; i < 8; i++) {
            A.send({ t: 'pointer', u: 0.31 + i * 0.01, v: 0.60, act: 'loan', text: '甲正在贷款' });
            await sleep(30);
        }
        await sleep(600);
        const afterSave = fs.existsSync(ROOMS_FILE) ? fs.readFileSync(ROOMS_FILE, 'utf8') : '';
        const mtime1 = fs.existsSync(ROOMS_FILE) ? fs.statSync(ROOMS_FILE).mtimeMs : 0;
        check(afterSave === beforeSave && mtime1 === mtime0, 'pointer traffic does not rewrite rooms.json');
        check(!/"t"\s*:\s*"pointer"/.test(afterSave) && !/正在贷款/.test(afterSave), 'rooms.json never stores cursors');

        // ---- 7. spectator send is not broadcast
        const S = new Client('观众');
        await S.open();
        await S.wait(m => m.t === 'hello');
        const snapWait = S.waitNew(m => m.t === 'pointers');
        S.send({ t: 'join', code, name: '观众' });
        await S.wait(m => m.t === 'room' && m.you && m.you.seat === -1);
        const snap = await snapWait;
        const listed = (snap.list || []).find(p => p.seat === 0 && p.on === 1);
        check(!!listed && listed.act === 'loan' && Number.isFinite(listed.u),
            'late joiner snapshot includes current cursor + intent');

        const markAB = Math.min(A.mark(), B.mark());
        const aFrom = A.mark(), bFrom = B.mark();
        S.send({ t: 'pointer', u: 0.2, v: 0.2, act: 'build', text: '观众正在选建造地点' });
        await sleep(150);
        check(!A.msgs.slice(aFrom).some(m => m.t === 'pointer' && m.seat === -1)
            && !B.msgs.slice(bFrom).some(m => m.t === 'pointer' && /观众/.test(m.name || m.text || '')),
            'spectator pointer is not broadcast');

        // ---- 8. reconnect gets the current cursor
        await S.close();
        const S2 = new Client('观众', S.token);
        await S2.open();
        await S2.wait(m => m.t === 'hello');
        const snap2Wait = S2.waitNew(m => m.t === 'pointers');
        S2.send({ t: 'join', code, name: '观众' });
        const snap2 = await snap2Wait;
        const listed2 = (snap2.list || []).find(p => p.seat === 0);
        check(!!listed2 && listed2.on === 1 && listed2.text === '甲正在贷款',
            'reconnect snapshot still has the live cursor and intent');

        // ---- 9. disconnect clears that seat's cursor
        A.send({ t: 'pointer', u: 0.5, v: 0.5, act: 'build', text: '甲正在选建造地点' });
        await B.waitNew(m => m.t === 'pointer' && m.seat === 0 && m.on === 1 && m.act === 'build');
        const clearWait = B.waitNew(m => m.t === 'pointer' && m.seat === 0 && m.on === 0 && (m.act == null || m.act === null));
        await A.close();
        const cleared = await clearWait;
        check(cleared.on === 0 && !cleared.act && !cleared.text, 'disconnect clears that seat cursor and intent');

        await B.close();
        await S2.close();
    } catch (e) {
        console.error(e);
        failures++;
    } finally {
        await stopServer();
    }
    console.log(failures ? `${failures} failure(s)` : 'pointer protocol checks passed');
    process.exit(failures ? 1 : 0);
})();
