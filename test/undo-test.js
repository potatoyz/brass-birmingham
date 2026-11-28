// Undo-request protocol: all seated humans must agree; AI does not vote.
// Spawns a local server (127.0.0.1). Does not talk to any remote host.
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const E = require('../server/engine');

const PORT = 29200 + Math.floor(Math.random() * 400);
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bbundo-'));
const URL = `ws://127.0.0.1:${PORT}/ws`;
const TIMEOUT_MS = 800;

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
                UNDO_TIMEOUT_MS: String(TIMEOUT_MS),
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
    // Wait for a matching message from index `from` (default: 0, i.e. any).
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
}

function attachCursorWait(c) { /* waitNew is cursor-safe on the class */ void c; }

function pidOf(g) {
    if (g.currentPlayerId != null) return g.currentPlayerId;
    return g.turnOrder[g.currentPlayerIndex];
}
function fp(m) {
    const g = m.game;
    return {
        currentPlayerId: pidOf(g),
        currentPlayerIndex: g.currentPlayerIndex,
        round: g.round,
        era: g.era,
        actionsThisTurn: g.actionsThisTurn,
        money: g.players.map(p => p.money),
        hands: g.players.map(p => p.hand.length),
        incomeSpace: g.players.map(p => p.incomeSpace),
        vp: g.players.map(p => p.vp),
        industries: Object.keys(g.boardIndustries || {}).sort(),
        links: Object.keys(g.boardLinks || {}).sort(),
        deck: g.drawDeck ? g.drawDeck.length : 0,
        discard: (g.discardPile && g.discardPile.length) || 0,
    };
}
function sameFp(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function explainFp(label, a, b) {
    if (sameFp(a, b)) return;
    console.log('  DIFF', label);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const av = JSON.stringify(a[k]), bv = JSON.stringify(b[k]);
        if (av !== bv) console.log('   ', k, 'got', av, 'want', bv);
    }
}

function waitBump(clients, prevVersion, extra = () => true, ms = 5000) {
    const list = Array.isArray(clients) ? clients : [clients];
    // Use each client's current buffer length as the cursor so we never
    // match a historical room message from an earlier step.
    return Promise.all(list.map(c => c.wait(
        m => m.t === 'room' && m.game && m.version > prevVersion && extra(m),
        ms,
        c.mark(),
    )));
}

async function sendAndWait(clients, sendFn, pred, ms = 5000) {
    const list = Array.isArray(clients) ? clients : [clients];
    const from = list.map(c => c.mark());
    sendFn();
    const msgs = await Promise.all(list.map((c, i) => c.wait(m => m.t === 'room' && pred(m), ms, from[i])));
    return msgs[0];
}

function currentClient(clients) {
    const pid = pidOf(clients[0].last.game);
    return clients.find(c => c.last && c.last.you.seat === pid);
}

function act(c, action = 'pass') {
    const seat = c.last.you.seat;
    const g = c.last.game;
    const handLen = g.players[seat].hand.length;
    if (handLen < 1) throw new Error(`${c.name}: empty hand`);
    c.send({ t: 'action', action, cardIndex: 0, pendingData: {}, version: c.last.version });
}

function hiddenOk(m, seat) {
    if (!m.game) return true;
    return m.game.players.every((p, i) => {
        if (i === seat) return p.hand.every(c => c && c.type !== 'hidden');
        return p.hand.every(c => c && c.type === 'hidden');
    }) && m.game.drawDeck.every(x => x === 0);
}

async function setupTwoHumans() {
    const a = new Client('甲');
    const b = new Client('乙');
    attachCursorWait(a); attachCursorWait(b);
    await a.open(); await b.open();
    a.send({ t: 'create', name: '甲', seats: 2 });
    const r0 = await a.wait(m => m.t === 'room');
    const code = r0.room.code;
    b.send({ t: 'join', code, name: '乙' });
    await b.wait(m => m.t === 'room' && m.you.seat === 1);
    a.send({ t: 'start' });
    await Promise.all([
        a.wait(m => m.t === 'room' && m.game),
        b.wait(m => m.t === 'room' && m.game),
    ]);
    return { a, b, code };
}

async function setupHumanAI() {
    const a = new Client('甲');
    attachCursorWait(a);
    await a.open();
    a.send({ t: 'create', name: '甲', seats: 2 });
    const r0 = await a.wait(m => m.t === 'room');
    const code = r0.room.code;
    a.send({ t: 'setAI', seat: 1, on: true, difficulty: 'normal' });
    await a.wait(m => m.t === 'room' && m.room.seats[1].ai);
    a.send({ t: 'start' });
    await a.wait(m => m.t === 'room' && m.game);
    return { a, code };
}

async function main() {
    await startServer();
    try {
        // ------------------------------------------------------------------
        // 1) Lobby / no history: request is refused
        // ------------------------------------------------------------------
        {
            const a = new Client('甲-lobby');
            attachCursorWait(a);
            await a.open();
            a.send({ t: 'create', name: '甲', seats: 2 });
            const r = await a.wait(m => m.t === 'room');
            check(!r.undo || !r.undo.canRequest, 'lobby: canRequest is false');
            check(r.undo && r.undo.reason === '对局尚未开始', 'lobby: reason is 对局尚未开始');
            a.send({ t: 'undoRequest' });
            const e = await a.waitNew(m => m.t === 'error');
            check(/尚未开始/.test(e.message), 'lobby: undoRequest rejected');
            await a.close();
        }

        const { a, b } = await setupTwoHumans();
        check(a.last.undo && a.last.undo.canUndo === false, 'start: canUndo false');
        check(a.last.undo.reason === '没有可撤回的动作', 'start: reason is 没有可撤回的动作');
        check(hiddenOk(a.last, 0) && hiddenOk(b.last, 1), 'start: hands hidden correctly');
        a.send({ t: 'undoRequest' });
        const e0 = await a.waitNew(m => m.t === 'error');
        check(/没有可撤回/.test(e0.message), 'start: undoRequest rejected when no history');

        // Spectator cannot request or vote
        const spec = new Client('观众');
        attachCursorWait(spec);
        await spec.open();
        spec.send({ t: 'join', code: a.last.room.code, name: '观众' });
        const sm = await spec.wait(m => m.t === 'room');
        check(sm.you.seat < 0, 'spectator has no seat');
        check(sm.undo && sm.undo.reason === '观战者不能请求悔棋', 'spectator: cannot request');
        spec.send({ t: 'undoRequest' });
        const se = await spec.waitNew(m => m.t === 'error');
        check(/观战者/.test(se.message), 'spectator: undoRequest rejected');

        // ------------------------------------------------------------------
        // 2) After one successful action, a request appears; reject keeps state
        // ------------------------------------------------------------------
        const before = fp(a.last);
        const cur = currentClient([a, b]);
        const actorSeat = cur.last.you.seat;
        act(cur, 'loan');
        await Promise.all([
            a.waitNew(m => m.t === 'room' && m.version !== before && m.game),
            b.waitNew(m => m.t === 'room' && m.game && m.version !== (b.last && 0)),
        ]).catch(() => null);
        // The above wait on b is sloppy if version already updated; fall back:
        await a.wait(m => m.t === 'room' && m.game && fp(m).money[actorSeat] !== before.money[actorSeat], 5000);
        await b.wait(m => m.t === 'room' && m.game && m.version === a.last.version, 5000);
        const after = fp(a.last);
        check(!sameFp(before, after), 'loan changed public state');
        check(a.last.undo.canUndo && a.last.undo.depth === 1, 'after loan: canUndo, depth 1');
        check(a.last.undo.canRequest && b.last.undo.canRequest, 'both humans can request');
        check(hiddenOk(a.last, 0) && hiddenOk(b.last, 1), 'after loan: hands still hidden');

        // Mid-request: A requests, B rejects
        a.send({ t: 'undoRequest' });
        const reqA = await a.waitNew(m => m.t === 'room' && m.undo && m.undo.request);
        const reqB = await b.wait(m => m.t === 'room' && m.undo && m.undo.request && m.version === reqA.version);
        check(reqA.undo.request.by.seat === 0, 'request names the initiator (seat 0)');
        check(reqA.undo.request.agreed.some(x => x.seat === 0), 'initiator auto-agreed');
        check(reqA.undo.request.pending.some(x => x.seat === 1), 'other human still pending');
        check(reqA.undo.request.youVoted === true && reqA.undo.request.youCanVote === false, 'initiator already voted');
        check(reqB.undo.request.youCanVote === true && reqB.undo.request.youVoted === false, 'other human can vote');
        check(reqA.undo.request.remainingMs > 0 && reqA.undo.request.remainingMs <= TIMEOUT_MS + 50, 'countdown remainingMs set');
        check(!reqA.undo.canRequest, 'cannot start a second request');
        a.send({ t: 'undoRequest' });
        const eDup = await a.waitNew(m => m.t === 'error');
        check(/进行中/.test(eDup.message), 'second request rejected');

        // Actions frozen during the vote
        const frozenBefore = fp(a.last);
        const maybeCur = currentClient([a, b]);
        if (maybeCur) {
            act(maybeCur, 'pass');
            const eAct = await maybeCur.waitNew(m => m.t === 'error' || (m.t === 'result' && !m.ok));
            check(/悔棋表决/.test(eAct.message), 'action rejected during vote');
            check(sameFp(fp(a.last), frozenBefore) || a.last.version === reqA.version, 'state unchanged after rejected action');
        }

        // Spectator cannot vote
        spec.send({ t: 'undoVote', accept: true, id: reqA.undo.request.id });
        const sve = await spec.waitNew(m => m.t === 'error');
        check(/观战者|表决/.test(sve.message), 'spectator cannot vote');

        // B rejects
        const afterLoan = fp(a.last);
        b.send({ t: 'undoVote', accept: false, id: reqB.undo.request.id });
        const rej = await a.waitNew(m => m.t === 'room' && !(m.undo && m.undo.request));
        await b.wait(m => m.t === 'room' && m.version === rej.version);
        check(sameFp(fp(rej), afterLoan), 'reject: game state unchanged');
        check(rej.undo.canUndo && rej.undo.canRequest, 'reject: can request again');
        check((rej.log || []).some(e => /拒绝悔棋/.test(e.message)), 'log records the rejection');

        // ------------------------------------------------------------------
        // 3) Agree: state rolls back to before the loan
        // ------------------------------------------------------------------
        a.send({ t: 'undoRequest' });
        const req2 = await b.waitNew(m => m.t === 'room' && m.undo && m.undo.request);
        b.send({ t: 'undoVote', accept: true, id: req2.undo.request.id });
        const undone = await a.waitNew(m => m.t === 'room' && m.game && !(m.undo && m.undo.request) && m.version !== req2.version);
        await b.wait(m => m.t === 'room' && m.version === undone.version);
        check(sameFp(fp(undone), before), 'agree: state matches pre-loan fingerprint (money/hands/turn/board)');
        check(undone.undo.canUndo === false, 'after one undo: no further history');
        check((undone.log || []).some(e => /悔棋成功/.test(e.message)), 'log records successful undo');
        check((undone.log || []).some(e => /请求悔棋/.test(e.message)), 'log records the request');
        check((undone.log || []).some(e => /同意悔棋/.test(e.message)), 'log records the agreement');
        check(!(undone.log || []).some(e => e.type === 'action' && /贷款/.test(e.message)), 'undone action line is gone from the log');
        check(hiddenOk(undone, 0) && hiddenOk(b.last, 1), 'after undo: hands still hidden');

        // ------------------------------------------------------------------
        // 4) Reconnect mid-request, then agree
        // ------------------------------------------------------------------
        act(currentClient([a, b]), 'loan');
        await a.waitNew(m => m.t === 'room' && m.undo && m.undo.canUndo);
        await b.wait(m => m.t === 'room' && m.version === a.last.version);
        const midBefore = fp(a.last);
        // whoever can request
        a.send({ t: 'undoRequest' });
        await b.waitNew(m => m.t === 'room' && m.undo && m.undo.request);
        const reqId = b.last.undo.request.id;
        const bToken = b.token;
        await b.close();
        const b2 = new Client('乙-重连', bToken);
        attachCursorWait(b2);
        await b2.open();
        b2.send({ t: 'join', code: a.last.room.code, name: '乙' });
        const back = await b2.wait(m => m.t === 'room' && m.game);
        check(back.undo && back.undo.request && back.undo.request.id === reqId, 'reconnect: pending request is visible');
        check(back.undo.request.youCanVote === true, 'reconnect: can still vote');
        check(back.you.seat === 1, 'reconnect: same seat');
        b2.send({ t: 'undoVote', accept: true, id: reqId });
        const undone2 = await a.waitNew(m => m.t === 'room' && m.game && !(m.undo && m.undo.request) && m.version !== back.version);
        await b2.wait(m => m.t === 'room' && m.version === undone2.version);
        check(sameFp(fp(undone2), before), 'reconnect agree: rolled back to pre-loan (start) state');
        // b is now b2
        await spec.close();

        // ------------------------------------------------------------------
        // 5) Multiple undos: two human actions, undo twice
        // ------------------------------------------------------------------
        // Use pass so both can act in the first round (1 action each).
        const s0 = fp(a.last);
        const v0 = a.last.version;
        const c1 = currentClient([a, b2]);
        act(c1, 'pass');
        await waitBump([a, b2], v0);
        const s1 = fp(a.last);
        const c2 = currentClient([a, b2]);
        check(c2 && c2.last.you.seat !== c1.last.you.seat, 'second action is the other human');
        const v1 = a.last.version;
        act(c2, 'pass');
        await waitBump([a, b2], v1, m => m.undo && m.undo.depth === 2);
        const s2 = fp(a.last);
        check(a.last.undo.depth === 2, 'after two human actions: undo depth is 2');
        check(!sameFp(s2, s1) && !sameFp(s2, s0), 'after two passes: state moved twice');
        const rA = await sendAndWait([a, b2], () => a.send({ t: 'undoRequest' }), m => m.undo && m.undo.request);
        await sendAndWait([a, b2], () => b2.send({ t: 'undoVote', accept: true, id: rA.undo.request.id }),
            m => !(m.undo && m.undo.request) && m.undo.depth === 1);
        const u1 = a.last;
        explainFp('undo#1 vs after first pass', fp(u1), s1);
        check(sameFp(fp(u1), s1), 'first of two undos: back to after the first pass');
        const rB = await sendAndWait([a, b2], () => a.send({ t: 'undoRequest' }), m => m.undo && m.undo.request);
        await sendAndWait([a, b2], () => b2.send({ t: 'undoVote', accept: true, id: rB.undo.request.id }),
            m => !(m.undo && m.undo.request) && m.undo.depth === 0);
        const u0 = a.last;
        explainFp('undo#2 vs start', fp(u0), s0);
        check(sameFp(fp(u0), s0), 'second of two undos: back to the starting state');

        await a.close(); await b2.close();

        // ------------------------------------------------------------------
        // 6) 1 human + AI: request executes immediately, including AI follow-up
        // ------------------------------------------------------------------
        const { a: h } = await setupHumanAI();
        // Opening turn order is shuffled, so the AI may move first. Play until
        // a human action is followed by at least one AI action, then regret.
        let hBefore = null;
        let usedLoan = false;
        for (let i = 0; i < 10 && !hBefore; i++) {
            await h.wait(m => m.t === 'room' && m.game && pidOf(m.game) === 0
                && !(m.game.players[0].isAI) && !(m.pendingBonus && m.pendingBonus.types), 8000);
            const before = fp(h.last);
            const v = h.last.version;
            const action = usedLoan ? 'pass' : 'loan';
            act(h, action);
            if (action === 'loan') usedLoan = true;
            await h.wait(m => m.t === 'room' && m.game && m.version > v, 5000, h.mark());
            const vHuman = h.last.version;
            // Wait for an AI action newer than the human's (log is newest-first).
            const followed = await h.wait(m => {
                if (!(m.t === 'room' && m.game && m.version > vHuman)) return false;
                const acts = (m.log || []).filter(e => e.type === 'action');
                return acts.length && acts[0].playerId !== 0;
            }, 3000, h.mark()).then(() => true).catch(() => false);
            if (followed) hBefore = before;
        }
        check(!!hBefore, 'human+AI: reached a human action that the AI then followed');
        const mid = fp(h.last);
        check(!sameFp(mid, hBefore), 'human+AI: state changed after human+AI actions');
        const instant = await sendAndWait(h, () => h.send({ t: 'undoRequest' }),
            m => (m.log || []).some(e => /悔棋成功/.test(e.message)));
        check(!(instant.undo && instant.undo.request), 'human+AI: request executed immediately (no pending vote)');
        check(sameFp(fp(instant), hBefore), 'human+AI: state rolled back past the human action and the AI follow-up');
        check((instant.log || []).some(e => /悔棋成功/.test(e.message) && /及之后的行动/.test(e.message)),
            'human+AI: success log mentions the rollback of follow-up actions');
        await h.close();

        // ------------------------------------------------------------------
        // 7) Timeout cancels the request and leaves the state alone
        // ------------------------------------------------------------------
        const pair = await setupTwoHumans();
        const x = pair.a, y = pair.b;
        const tBefore = fp(x.last);
        act(currentClient([x, y]), 'loan');
        await x.wait(m => m.t === 'room' && m.game && m.undo && m.undo.canUndo);
        await y.wait(m => m.t === 'room' && m.version === x.last.version);
        const tAfter = fp(x.last);
        x.send({ t: 'undoRequest' });
        await y.waitNew(m => m.t === 'room' && m.undo && m.undo.request);
        const timed = await x.waitNew(m => m.t === 'room' && !(m.undo && m.undo.request), TIMEOUT_MS + 2500);
        await y.wait(m => m.t === 'room' && m.version === timed.version);
        check(sameFp(fp(timed), tAfter), 'timeout: game state unchanged');
        check(!sameFp(fp(timed), tBefore), 'timeout: the loan is still on the board');
        check((timed.log || []).some(e => /超时/.test(e.message)), 'timeout: log records the expiry');
        check(timed.undo.canRequest, 'timeout: can request again');
        await x.close(); await y.close();

        console.log('\n' + (failures ? `${failures} failure(s)` : 'all undo protocol checks passed'));
    } finally {
        await stopServer();
    }
    process.exit(failures ? 1 : 0);
}

main().catch(async e => {
    console.error(e);
    try { await stopServer(); } catch {}
    process.exit(2);
});
