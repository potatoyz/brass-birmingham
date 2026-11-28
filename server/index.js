// Brass: Birmingham online server: static files + WebSocket rooms.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const E = require('./engine');
const Annot = require('./annot');
const Pointers = require('./pointers');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = parseInt(process.env.PORT || '28789', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const AI_DELAY_MS = parseInt(process.env.AI_DELAY_MS || '1100', 10);
const UNDO_TIMEOUT_MS = Math.max(200, parseInt(process.env.UNDO_TIMEOUT_MS || '60000', 10));
// Room auto-close: a room with no live human connection (seated player or
// spectator) for ROOM_IDLE_TTL_S seconds is closed and deleted (memory +
// rooms.json). AI seats never keep a room alive. Checked every ROOM_SWEEP_MS.
const ROOM_IDLE_TTL_MS = Math.max(1, parseFloat(process.env.ROOM_IDLE_TTL_S || '3600')) * 1000;
const ROOM_SWEEP_MS = Math.max(50, parseInt(process.env.ROOM_SWEEP_MS || String(5 * 60 * 1000), 10));
const BOOT_AT = Date.now();
const MAX_ROOMS = 300;
const ROOT = path.join(__dirname, '..');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');

// ---------------------------------------------------------------------------
// Static files (whitelisted)
// ---------------------------------------------------------------------------
const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
    '.ico': 'image/x-icon',
};
const STATIC_DIRS = ['js', 'css', 'assets'];
const gzCache = new Map();

function serveStatic(req, res, urlPath) {
    let rel = decodeURIComponent(urlPath);
    if (rel === '/' || rel === '/index.html') rel = '/index.html';
    else {
        const top = rel.split('/')[1];
        if (!STATIC_DIRS.includes(top)) return notFound(res);
    }
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT + path.sep)) return notFound(res);
    fs.stat(file, (err, st) => {
        if (err || !st.isFile()) return notFound(res);
        const ext = path.extname(file).toLowerCase();
        const type = MIME[ext] || 'application/octet-stream';
        const isText = /text|javascript|json|svg/.test(type);
        const headers = {
            'Content-Type': type,
            'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=604800',
            'Last-Modified': st.mtime.toUTCString(),
        };
        if (req.headers['if-modified-since'] && new Date(req.headers['if-modified-since']) >= new Date(st.mtime.toUTCString())) {
            res.writeHead(304, headers); return res.end();
        }
        const acceptGz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        if (isText && acceptGz) {
            const key = file + ':' + st.mtimeMs;
            let buf = gzCache.get(key);
            if (!buf) { buf = zlib.gzipSync(fs.readFileSync(file)); gzCache.set(key, buf); }
            headers['Content-Encoding'] = 'gzip';
            headers['Vary'] = 'Accept-Encoding';
            headers['Content-Length'] = buf.length;
            res.writeHead(200, headers);
            return res.end(req.method === 'HEAD' ? undefined : buf);
        }
        headers['Content-Length'] = st.size;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(file).pipe(res);
    });
}
function notFound(res) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); }

const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        let active = 0;
        for (const r of rooms.values()) if (r.emptySince == null) active++;
        return res.end(JSON.stringify({
            ok: true, rooms: rooms.size, activeRooms: active, idleRooms: rooms.size - active,
            idleTtlSec: ROOM_IDLE_TTL_MS / 1000, rssMB: Math.round(process.memoryUsage().rss / 1048576),
            uptime: Math.round(process.uptime()),
        }));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    try { serveStatic(req, res, urlPath); } catch (e) { notFound(res); }
});

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------
const rooms = new Map();          // code -> room
const conns = new Set();          // live ws connections
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genCode() {
    for (let i = 0; i < 1000; i++) {
        let c = '';
        for (let j = 0; j < 4; j++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
        if (!rooms.has(c)) return c;
    }
    throw new Error('no code');
}
function cleanName(n) {
    n = String(n || '').replace(/[<>&"'`\u0000-\u001f]/g, '').trim().slice(0, 16);
    return n || '玩家';
}
function cleanToken(t) { t = String(t || ''); return /^[A-Za-z0-9_-]{16,64}$/.test(t) ? t : null; }

function newRoom(hostToken, hostName, numSeats) {
    const code = genCode();
    const room = {
        code, createdAt: Date.now(), updatedAt: Date.now(), hostToken,
        status: 'lobby', numSeats,
        seats: Array.from({ length: 4 }, () => ({ token: null, name: '', ai: false, difficulty: 'normal' })),
        members: {},                // token -> { name }
        game: null,                 // GameState instance (runtime)
        version: 0, log: [], pendingBonus: null, event: null, eventSeq: 0,
        history: [],                // snapshots taken before each successful human action
        undoRequest: null, undoSeq: 0,
        emptySince: null,           // ms timestamp when the last human connection left (null = someone online)
    };
    room.members[hostToken] = { name: hostName };
    room.seats[0].token = hostToken;
    room.seats[0].name = hostName;
    rooms.set(code, room);
    return room;
}

function seatOf(room, token) {
    for (let i = 0; i < room.numSeats; i++) if (room.seats[i].token === token) return i;
    return -1;
}
function onlineTokens(room) {
    const s = new Set();
    for (const c of conns) if (c.code === room.code && c.token) s.add(c.token);
    return s;
}
function hasHumanConn(code) {
    for (const c of conns) if (c.code === code && c.token) return true;
    return false;
}
// Re-evaluate whether a room currently has any live human connection and
// start/stop its idle clock accordingly.
function notePresence(code) {
    const room = code && rooms.get(code);
    if (!room) return;
    if (hasHumanConn(code)) {
        if (room.emptySince != null) { room.emptySince = null; scheduleSave(); }
    } else if (room.emptySince == null) {
        room.emptySince = Date.now();
        scheduleSave();
    }
}
function setConnRoom(ws, code) {
    const prev = ws.code;
    ws.code = code;
    if (prev && prev !== code) notePresence(prev);
    if (code) notePresence(code);
}
function addLog(room, playerId, message, type = 'action', d = null) {
    const e = { playerId, message, type, ts: Date.now() };
    if (d) e.d = d;
    room.log.unshift(e);
    if (room.log.length > 150) room.log.length = 150;
}

function publicRoom(room) {
    const online = onlineTokens(room);
    const seats = room.seats.slice(0, room.numSeats).map((s, i) => {
        const p = room.game ? room.game.players[i] : null;
        return {
            index: i,
            name: s.name || (s.ai ? `AI ${i + 1}` : ''),
            human: !!s.token,
            ai: room.game ? !!p.isAI : s.ai,
            difficulty: room.game ? p.aiDifficulty : s.difficulty,
            online: !!s.token && online.has(s.token),
            host: !!s.token && s.token === room.hostToken,
        };
    });
    const seatTokens = new Set(room.seats.slice(0, room.numSeats).map(s => s.token).filter(Boolean));
    const spectators = Object.entries(room.members)
        .filter(([t]) => !seatTokens.has(t) && online.has(t)).map(([, m]) => m.name);
    return { code: room.code, status: room.status, numSeats: room.numSeats, seats, spectators };
}

function viewFor(room, seat) {
    if (!room.game) return null;
    const v = E.cloneData(room.game);
    v.players.forEach((p, i) => { if (i !== seat) p.hand = p.hand.map(() => ({ type: 'hidden' })); });
    v.drawDeck = v.drawDeck.map(() => 0);
    return v;
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function sendRoom(ws, room) {
    const seat = seatOf(room, ws.token);
    send(ws, {
        t: 'room',
        room: publicRoom(room),
        you: { seat, isHost: ws.token === room.hostToken },
        game: viewFor(room, seat),
        version: room.version,
        log: room.log.slice(0, 100).map((e, i) => (i < 60 || !e.d) ? e : { playerId: e.playerId, message: e.message, type: e.type, ts: e.ts }),
        pendingBonus: room.pendingBonus && room.pendingBonus.playerId === seat && seat >= 0
            ? { count: room.pendingBonus.count, types: E.developableTypes(room.game, seat) }
            : (room.pendingBonus ? { waiting: room.pendingBonus.playerId } : null),
        event: room.event,
        undo: publicUndo(room, seat),
    });
}

function broadcast(room) {
    for (const c of conns) if (c.code === room.code) sendRoom(c, room);
}

function touch(room, changedGame) {
    room.updatedAt = Date.now();
    if (changedGame) room.version++;
    scheduleSave();
}

// ---------------------------------------------------------------------------
// Undo (regret) consensus
// ---------------------------------------------------------------------------
// history[] holds a snapshot of (game, log, pendingBonus, event, eventSeq,
// status) taken immediately before each successful human action, plus a label
// for that action. One regret restores the latest snapshot, which also drops
// any AI moves that followed the human action, so the table never lands in
// the middle of an AI turn.
const HISTORY_CAP = 200;
const undoTimers = new Map();

function cloneJson(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }

function playerName(room, pid) {
    if (pid == null) return '玩家';
    if (room.game && room.game.players[pid]) return room.game.players[pid].name;
    const s = room.seats[pid];
    return (s && s.name) || '玩家';
}

function humanSeats(room) {
    const out = [];
    for (let i = 0; i < room.numSeats; i++) {
        const s = room.seats[i];
        if (s && s.token) out.push({ seat: i, token: s.token, name: playerName(room, i) });
    }
    return out;
}

function captureState(room, playerId) {
    return {
        game: JSON.parse(E.serialize(room.game)),
        log: cloneJson(room.log),
        pendingBonus: cloneJson(room.pendingBonus),
        event: cloneJson(room.event),
        eventSeq: room.eventSeq,
        status: room.status,
        playerId,
        summary: null,
    };
}

function clearUndoTimer(room) {
    const t = undoTimers.get(room.code);
    if (t) { clearTimeout(t); undoTimers.delete(room.code); }
}

function clearUndoRequest(room) {
    clearUndoTimer(room);
    room.undoRequest = null;
}

function cancelAI(room) {
    const t = aiTimers.get(room.code);
    if (t) { clearTimeout(t); aiTimers.delete(room.code); }
}

function playingOk(room) {
    return room.status === 'playing' && room.game && !room.game.gameOver;
}

function canUndoNow(room) {
    return !!(playingOk(room) && room.history && room.history.length);
}

function requestBlockReason(room, seat) {
    if (room.status === 'lobby' || !room.game) return '对局尚未开始';
    if (room.status === 'ended' || (room.game && room.game.gameOver)) return '对局已结束';
    if (seat < 0) return '观战者不能请求悔棋';
    if (room.undoRequest) return '已有进行中的悔棋请求';
    if (!room.history || !room.history.length) return '没有可撤回的动作';
    return null;
}

function publicUndo(room, seat) {
    const reason = requestBlockReason(room, seat);
    const humans = humanSeats(room);
    const req = room.undoRequest;
    let request = null;
    if (req && playingOk(room)) {
        const agreedSet = new Set(req.agreed);
        const agreed = humans.filter(h => agreedSet.has(h.seat)).map(h => ({ seat: h.seat, name: h.name }));
        const pending = humans.filter(h => !agreedSet.has(h.seat)).map(h => ({ seat: h.seat, name: h.name }));
        const remainingMs = Math.max(0, req.expiresAt - Date.now());
        request = {
            id: req.id,
            by: { seat: req.bySeat, name: playerName(room, req.bySeat) },
            agreed,
            pending,
            expiresAt: req.expiresAt,
            remainingMs,
            youVoted: seat >= 0 && agreedSet.has(seat),
            youCanVote: seat >= 0 && humans.some(h => h.seat === seat) && !agreedSet.has(seat),
        };
    }
    return {
        canUndo: canUndoNow(room),
        canRequest: !reason,
        reason,
        depth: (room.history && room.history.length) || 0,
        request,
    };
}

function scheduleUndoTimeout(room) {
    clearUndoTimer(room);
    const req = room.undoRequest;
    if (!req) return;
    const ms = Math.max(0, req.expiresAt - Date.now());
    undoTimers.set(room.code, setTimeout(() => {
        undoTimers.delete(room.code);
        if (!rooms.has(room.code) || room.undoRequest !== req) return;
        expireUndo(room);
    }, ms));
}

function expireUndo(room) {
    if (!room.undoRequest) return;
    addLog(room, room.undoRequest.bySeat, '悔棋请求超时，已取消', 'system');
    clearUndoRequest(room);
    touch(room, false);
    broadcast(room);
    scheduleAI(room);
}

function cancelUndo(room, bySeat, message) {
    if (!room.undoRequest) return;
    addLog(room, bySeat, message, 'system');
    clearUndoRequest(room);
    touch(room, false);
    broadcast(room);
    scheduleAI(room);
}

function allHumansAgreed(room) {
    const req = room.undoRequest;
    if (!req) return false;
    const agreed = new Set(req.agreed);
    return humanSeats(room).every(h => agreed.has(h.seat));
}

function executeUndo(room) {
    if (!canUndoNow(room)) { clearUndoRequest(room); return false; }
    const snap = room.history.pop();
    const request = room.undoRequest;
    cancelAI(room);
    room.game = E.hydrate(snap.game);
    room.log = cloneJson(snap.log) || [];
    room.pendingBonus = cloneJson(snap.pendingBonus);
    room.event = cloneJson(snap.event);
    room.eventSeq = snap.eventSeq;
    room.status = snap.status || 'playing';
    // Re-add the vote trail so the restored log still records the consensus.
    if (request) {
        addLog(room, request.bySeat, `${playerName(room, request.bySeat)} 请求悔棋`, 'system');
        for (const seat of request.agreed) {
            if (seat !== request.bySeat) addLog(room, seat, `${playerName(room, seat)} 同意悔棋`, 'system');
        }
    }
    const who = playerName(room, snap.playerId);
    const what = snap.summary || '上一动作';
    addLog(room, snap.playerId, `悔棋成功：撤回了 ${who} 的「${what}」及之后的行动`, 'system');
    clearUndoRequest(room);
    touch(room, true);
    broadcast(room);
    scheduleAI(room);
    return true;
}

function beginUndoRequest(room, bySeat) {
    const reason = requestBlockReason(room, bySeat);
    if (reason) return { ok: false, message: reason };
    const last = room.history[room.history.length - 1];
    const req = {
        id: ++room.undoSeq,
        bySeat,
        agreed: [bySeat],
        expiresAt: Date.now() + UNDO_TIMEOUT_MS,
        summary: last && last.summary,
        playerId: last && last.playerId,
    };
    room.undoRequest = req;
    cancelAI(room);
    addLog(room, bySeat, `${playerName(room, bySeat)} 请求悔棋`, 'system');
    if (allHumansAgreed(room)) {
        executeUndo(room);
        return { ok: true, done: true };
    }
    scheduleUndoTimeout(room);
    touch(room, false);
    broadcast(room);
    return { ok: true, done: false };
}

function voteUndo(room, seat, accept, id) {
    const req = room.undoRequest;
    if (!req) return { ok: false, message: '当前没有悔棋请求' };
    if (id != null && id !== req.id) return { ok: false, message: '该悔棋请求已结束' };
    if (seat < 0) return { ok: false, message: '观战者不能表决' };
    if (!humanSeats(room).some(h => h.seat === seat)) return { ok: false, message: '只有座位上的真人玩家可以表决' };
    if (!accept) {
        cancelUndo(room, seat, `${playerName(room, seat)} 拒绝悔棋，请求已取消`);
        return { ok: true, rejected: true };
    }
    if (!req.agreed.includes(seat)) {
        req.agreed.push(seat);
        addLog(room, seat, `${playerName(room, seat)} 同意悔棋`, 'system');
    }
    if (allHumansAgreed(room)) {
        executeUndo(room);
        return { ok: true, done: true };
    }
    touch(room, false);
    broadcast(room);
    return { ok: true, done: false };
}


// ---------------------------------------------------------------------------
// Game flow
// ---------------------------------------------------------------------------
function startGame(room) {
    const n = room.numSeats;
    const names = [], ai = [];
    for (let i = 0; i < n; i++) {
        const s = room.seats[i];
        names.push(s.token ? s.name : (s.name || `AI ${i + 1}`));
        ai.push({ isAI: !s.token && s.ai, difficulty: s.difficulty || 'normal' });
    }
    room.game = E.newGame(names, ai);
    room.status = 'playing';
    Pointers.drop(room.code);
    room.log = [];
    room.pendingBonus = null;
    room.event = null;
    room.history = [];
    clearUndoRequest(room);
    addLog(room, null, `游戏开始：${n} 名玩家`, 'system');
    addLog(room, null, '运河时代', 'era');
    addLog(room, null, `轮到 ${room.game.currentPlayer.name}`, 'system');
}

function advance(room, prevPid) {
    const s = room.game;
    const round = s.round, era = s.era;
    const { r: tr, ledger } = E.withLedger(s, () => s.advanceTurn());
    const rd = E.summarize(ledger, 'round', null);
    if (rd.income) addLog(room, null, `${era === 'canal' ? '运河' : '铁路'}时代第 ${round} 轮结束：收入结算`, 'income', rd);
    for (const ev of s.lastRoundEvents || []) addLog(room, ev.playerId, ev.message);
    s.lastRoundEvents = [];
    if (tr === 'endCanalEra') {
        const scores = s.endCanalEra();
        addLog(room, null, '运河时代计分', 'era', { act: 'score', scores: scores.map(x => ({ pid: x.playerId, link: x.linkVP, ind: x.industryVP, total: x.totalVP })) });
        addLog(room, null, '铁路时代', 'era');
        room.event = { id: ++room.eventSeq, kind: 'scoring', title: '运河时代结束', scores };
        addLog(room, null, `轮到 ${s.currentPlayer.name}`, 'system');
    } else if (tr === 'endGame') {
        const scores = s.endGame();
        addLog(room, null, '最终计分', 'era', { act: 'score', scores: scores.map(x => ({ pid: x.playerId, link: x.linkVP, ind: x.industryVP, total: x.totalVP })) });
        room.status = 'ended';
        Pointers.drop(room.code);
        room.event = { id: ++room.eventSeq, kind: 'gameover', scores };
    } else if (s.currentPlayerId !== prevPid) {
        addLog(room, null, `轮到 ${s.currentPlayer.name}`, 'system');
    }
}

function doAction(room, pid, msg, isAI) {
    const snap = (!isAI && room.game) ? captureState(room, pid) : null;
    const r = E.applyAction(room.game, pid, msg, isAI);
    if (!r.ok) return r;
    if (snap) {
        snap.summary = r.logText || r.message;
        room.history = room.history || [];
        room.history.push(snap);
        if (room.history.length > HISTORY_CAP) room.history.shift();
    }
    addLog(room, pid, r.logText || r.message, 'action', r.detail);
    if (r.pendingDevelopBonuses > 0 && E.developableTypes(room.game, pid).length > 0) {
        room.pendingBonus = { playerId: pid, count: r.pendingDevelopBonuses };
    } else {
        advance(room, pid);
    }
    return r;
}

function finishBonus(room) {
    const pid = room.pendingBonus.playerId;
    room.pendingBonus = null;
    advance(room, pid);
}

const aiTimers = new Map();
function scheduleAI(room) {
    if (aiTimers.has(room.code)) return;
    if (room.undoRequest) return;
    if (room.status !== 'playing' || !room.game || room.game.gameOver) return;
    const s = room.game;
    if (room.pendingBonus) {
        if (!s.players[room.pendingBonus.playerId].isAI) return;
    } else if (!s.currentPlayer.isAI) return;
    aiTimers.set(room.code, setTimeout(() => {
        aiTimers.delete(room.code);
        if (!rooms.has(room.code) || room.status !== 'playing' || room.undoRequest) return;
        try { aiStep(room); } catch (e) { console.error('AI error', room.code, e); }
        touch(room, true);
        broadcast(room);
        scheduleAI(room);
    }, AI_DELAY_MS));
}

function aiStep(room) {
    const s = room.game;
    if (room.pendingBonus) {
        const pid = room.pendingBonus.playerId;
        const removed = s.players[pid].isAI ? new E.GameLogic(s).applyFreeDevelop(pid, room.pendingBonus.count) : [];
        if (removed.length) addLog(room, pid, `使用商人奖励：免费发展 ${removed.join('、')}`);
        return finishBonus(room);
    }
    const pid = s.currentPlayerId;
    const d = E.chooseAI(s, pid);
    let r = doAction(room, pid, d, true);
    if (!r.ok) {
        console.warn('AI action rejected', room.code, d.action, r.message);
        r = doAction(room, pid, { action: 'pass', cardIndex: 0 }, true);
    }
}

// ---------------------------------------------------------------------------
// WebSocket protocol
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024 });

wss.on('connection', (ws) => {
    ws.token = null; ws.code = null; ws.isAlive = true;
    conns.add(ws);
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        try { handle(ws, msg); } catch (e) {
            console.error('handler error', e);
            send(ws, { t: 'error', message: '服务器错误' });
        }
    });
    ws.on('close', () => {
        conns.delete(ws);
        const room = ws.code && rooms.get(ws.code);
        if (room) {
            const seat = seatOf(room, ws.token);
            let still = false;
            if (ws.token) {
                for (const c of conns) if (c.code === room.code && c.token === ws.token) { still = true; break; }
            }
            if (seat >= 0 && !still) {
                Pointers.clearSeat(room.code, seat, m => {
                    for (const c of conns) if (c.code === room.code) send(c, m);
                });
            }
            notePresence(room.code); broadcast(room);
        }
    });
});

setInterval(() => {
    for (const ws of conns) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
    }
}, 30000);

function noRoomMsg(code) {
    return `房间 ${code || '?'} 已关闭或不存在（房间内无人在线满 ${fmtTtl()}会自动关闭）`;
}
function fmtTtl() {
    const s = ROOM_IDLE_TTL_MS / 1000;
    return s >= 3600 && s % 3600 === 0 ? `${s / 3600} 小时` : s >= 60 && s % 60 === 0 ? `${s / 60} 分钟` : `${s} 秒`;
}
function err(ws, message) { send(ws, { t: 'error', message }); }

function handle(ws, msg) {
    if (msg.t === 'hello') {
        const tok = cleanToken(msg.token);
        if (!tok) return err(ws, '无效身份');
        ws.token = tok;
        return send(ws, { t: 'hello', ok: true });
    }
    if (!ws.token) return err(ws, '请先连接');
    if (msg.t === 'ping') return send(ws, { t: 'pong' });

    if (msg.t === 'create') {
        if (rooms.size >= MAX_ROOMS) return err(ws, '房间数已满，请稍后再试');
        const n = [2, 3, 4].includes(msg.seats) ? msg.seats : 4;
        const room = newRoom(ws.token, cleanName(msg.name), n);
        setConnRoom(ws, room.code);
        touch(room, true);
        return broadcast(room);
    }
    if (msg.t === 'join') {
        const code = String(msg.code || '').toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) return send(ws, { t: 'error', message: noRoomMsg(code), code: 'noroom' });
        const name = cleanName(msg.name);
        setConnRoom(ws, code);
        const seat = seatOf(room, ws.token);
        if (!room.members[ws.token]) room.members[ws.token] = { name };
        if (seat < 0 && room.status === 'lobby') {
            room.members[ws.token].name = name;
            const free = room.seats.slice(0, room.numSeats).findIndex(s => !s.token && !s.ai);
            if (free >= 0) { room.seats[free].token = ws.token; room.seats[free].name = name; }
        }
        touch(room, false);
        broadcast(room);
        // current (unexpired) annotations / cursors for late joiners / reconnects
        send(ws, { t: 'annots', strokes: Annot.snapshot(code, ws.token) });
        return send(ws, { t: 'pointers', list: Pointers.snapshot(code) });
    }

    const room = ws.code && rooms.get(ws.code);
    if (!room) {
        if (ws.code) { const c = ws.code; ws.code = null; return send(ws, { t: 'error', message: noRoomMsg(c), code: 'noroom' }); }
        return err(ws, '你不在房间中');
    }
    const isHost = ws.token === room.hostToken;
    const mySeat = seatOf(room, ws.token);

    if (msg.t === 'annot') {
        const name = mySeat >= 0 && room.game ? room.game.players[mySeat].name : ((room.members[ws.token] || {}).name || '观众');
        return Annot.handle({
            room, ws, seat: mySeat, name,
            sendTo: mk => { for (const c of conns) if (c.code === room.code) send(c, mk(c)); },
        }, msg);
    }
    if (msg.t === 'pointer') {
        const name = mySeat >= 0 && room.game ? room.game.players[mySeat].name : ((room.members[ws.token] || {}).name || '观众');
        return Pointers.handle({
            room, ws, seat: mySeat, name,
            sendToOthers: m => { for (const c of conns) if (c.code === room.code && c !== ws) send(c, m); },
        }, msg);
    }

    switch (msg.t) {
        case 'leave': {
            if (room.status === 'lobby' && mySeat >= 0) {
                room.seats[mySeat] = { token: null, name: '', ai: false, difficulty: 'normal' };
                if (isHost) {
                    const other = room.seats.slice(0, room.numSeats).find(s => s.token);
                    if (other) room.hostToken = other.token;
                }
            }
            if (mySeat >= 0) {
                Pointers.clearSeat(room.code, mySeat, m => {
                    for (const c of conns) if (c.code === room.code && c !== ws) send(c, m);
                });
            }
            setConnRoom(ws, null);
            touch(room, false);
            broadcast(room);
            return send(ws, { t: 'left' });
        }
        case 'sit': { // lobby: take a specific free seat (or move)
            if (room.status !== 'lobby') return err(ws, '游戏已开始');
            const i = msg.seat;
            if (!Number.isInteger(i) || i < 0 || i >= room.numSeats) return;
            const s = room.seats[i];
            if (s.token || s.ai) return err(ws, '该座位已被占用');
            if (mySeat >= 0) room.seats[mySeat] = { token: null, name: '', ai: false, difficulty: 'normal' };
            room.seats[i] = { token: ws.token, name: room.members[ws.token].name, ai: false, difficulty: 'normal' };
            touch(room, false); return broadcast(room);
        }
        case 'standUp': {
            if (room.status !== 'lobby' || mySeat < 0) return;
            room.seats[mySeat] = { token: null, name: '', ai: false, difficulty: 'normal' };
            touch(room, false); return broadcast(room);
        }
        case 'setSeats': {
            if (!isHost || room.status !== 'lobby') return err(ws, '只有房主可以修改');
            const n = msg.n;
            if (![2, 3, 4].includes(n)) return;
            for (let i = n; i < 4; i++) {
                if (room.seats[i].token === room.hostToken) return err(ws, '请先换到前面的座位');
            }
            for (let i = n; i < 4; i++) room.seats[i] = { token: null, name: '', ai: false, difficulty: 'normal' };
            room.numSeats = n;
            touch(room, false); return broadcast(room);
        }
        case 'setAI': {
            if (!isHost) return err(ws, '只有房主可以设置 AI');
            const i = msg.seat;
            if (!Number.isInteger(i) || i < 0 || i >= room.numSeats) return;
            const diff = ['easy', 'normal', 'hard'].includes(msg.difficulty) ? msg.difficulty : 'normal';
            if (room.status === 'lobby') {
                const s = room.seats[i];
                if (s.token) return err(ws, '该座位有玩家，请先移出');
                room.seats[i] = { token: null, name: msg.on ? `AI ${i + 1}` : '', ai: !!msg.on, difficulty: diff };
                touch(room, false); return broadcast(room);
            }
            if (room.status === 'playing') {
                const p = room.game.players[i];
                if (!msg.on && !room.seats[i].token) return err(ws, '该座位没有真人玩家，只能由 AI 控制');
                p.isAI = !!msg.on;
                if (msg.on) {
                    p.aiDifficulty = diff;
                    Pointers.clearSeat(room.code, i, m => {
                        for (const c of conns) if (c.code === room.code) send(c, m);
                    });
                }
                addLog(room, i, msg.on ? '由 AI 接管' : '恢复为真人操作');
                touch(room, true); broadcast(room); return scheduleAI(room);
            }
            return;
        }
        case 'kick': {
            if (!isHost || room.status !== 'lobby') return;
            const i = msg.seat;
            if (!Number.isInteger(i) || i < 0 || i >= room.numSeats) return;
            if (room.seats[i].token === room.hostToken) return;
            room.seats[i] = { token: null, name: '', ai: false, difficulty: 'normal' };
            touch(room, false); return broadcast(room);
        }
        case 'reclaim': { // seat owner takes their seat back from the AI
            if (room.status !== 'playing' || mySeat < 0) return;
            room.game.players[mySeat].isAI = false;
            addLog(room, mySeat, '恢复为真人操作');
            touch(room, true); return broadcast(room);
        }
        case 'start': {
            if (!isHost) return err(ws, '只有房主可以开始');
            if (room.status !== 'lobby') return;
            const seats = room.seats.slice(0, room.numSeats);
            if (seats.some(s => !s.token && !s.ai)) return err(ws, '还有空座位：等人加入，或设为 AI');
            startGame(room);
            touch(room, true); broadcast(room); return scheduleAI(room);
        }
        case 'restart': { // back to lobby after a finished game
            if (!isHost || room.status !== 'ended') return;
            room.status = 'lobby'; room.game = null; room.event = null; room.pendingBonus = null; room.log = [];
            room.history = [];
            clearUndoRequest(room);
            Annot.drop(room.code);
            Pointers.drop(room.code);
            touch(room, true); return broadcast(room);
        }
        case 'action': {
            if (room.status !== 'playing' || !room.game) return err(ws, '游戏未在进行');
            const s = room.game;
            if (mySeat < 0) return err(ws, '观战者不能操作');
            if (room.undoRequest) return err(ws, '正在等待悔棋表决');
            if (room.pendingBonus) return err(ws, '等待奖励选择');
            if (s.currentPlayerId !== mySeat) return err(ws, '还没轮到你');
            if (s.players[mySeat].isAI) return err(ws, '你的座位正由 AI 控制');
            if (msg.version !== undefined && msg.version !== room.version) {
                sendRoom(ws, room);
                return err(ws, '局面已更新，请重新操作');
            }
            const r = doAction(room, mySeat, msg, false);
            if (!r.ok) { sendRoom(ws, room); return send(ws, { t: 'result', ok: false, message: r.message }); }
            touch(room, true);
            send(ws, { t: 'result', ok: true, message: r.message });
            broadcast(room); return scheduleAI(room);
        }
        case 'bonus': {
            if (room.undoRequest) return err(ws, '正在等待悔棋表决');
            const pb = room.pendingBonus;
            if (!pb || pb.playerId !== mySeat) return;
            if (msg.type === 'skip') {
                finishBonus(room);
            } else {
                const removed = E.applyFreeDevelop(room.game, mySeat, msg.type);
                if (!removed) return err(ws, '无效选择');
                addLog(room, mySeat, `使用商人奖励：免费发展 ${removed}`);
                pb.count--;
                if (pb.count <= 0 || E.developableTypes(room.game, mySeat).length === 0) finishBonus(room);
            }
            touch(room, true); broadcast(room); return scheduleAI(room);
        }
        case 'undoRequest': {
            const r = beginUndoRequest(room, mySeat);
            if (!r.ok) return err(ws, r.message);
            return;
        }
        case 'undoVote': {
            const r = voteUndo(room, mySeat, !!msg.accept, msg.id);
            if (!r.ok) return err(ws, r.message);
            return;
        }
    }
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
let saveTimer = null;
function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 400);
}
function saveNow() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const out = [];
        for (const r of rooms.values()) {
            const { game, ...rest } = r;
            out.push({ ...rest, game: game ? JSON.parse(E.serialize(game)) : null });
        }
        const tmp = ROOMS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(out));
        fs.renameSync(tmp, ROOMS_FILE);
    } catch (e) { console.error('save failed', e); }
}
function load() {
    try {
        const arr = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
        for (const r of arr) {
            if (r.game) r.game = E.hydrate(r.game);
            if (!Array.isArray(r.history)) r.history = [];
            if (typeof r.undoSeq !== 'number') r.undoSeq = 0;
            // Nobody is connected right after a restart. Keep a persisted idle
            // clock; rooms that were active (or saved by an older version)
            // start counting from boot.
            if (typeof r.emptySince !== 'number') { r.emptySince = BOOT_AT; scheduleSave(); }
            rooms.set(r.code, r);
            if (r.undoRequest) {
                if (!r.undoRequest.expiresAt || r.undoRequest.expiresAt <= Date.now()) {
                    r.undoRequest = null;
                } else {
                    scheduleUndoTimeout(r);
                }
            }
        }
        console.log(`loaded ${rooms.size} rooms`);
    } catch (e) {
        if (e.code !== 'ENOENT') console.error('load failed', e);
    }
}
function closeRoom(room, reason) {
    const code = room.code;
    const t = aiTimers.get(code);
    if (t) { clearTimeout(t); aiTimers.delete(code); }
    clearUndoTimer(room);
    for (const c of conns) {
        if (c.code !== code) continue;
        c.code = null;
        send(c, { t: 'error', message: noRoomMsg(code), code: 'noroom' });
    }
    rooms.delete(code);
    Annot.drop(code);
    Pointers.drop(code);
    console.log(`[cleanup] closed room ${code} (${reason}; status=${room.status}, seats=${room.numSeats})`);
}
function sweepRooms() {
    const now = Date.now();
    let n = 0;
    for (const room of [...rooms.values()]) {
        if (hasHumanConn(room.code)) { if (room.emptySince != null) { room.emptySince = null; scheduleSave(); } continue; }
        if (room.emptySince == null) { room.emptySince = now; scheduleSave(); continue; }
        const idle = now - room.emptySince;
        if (idle >= ROOM_IDLE_TTL_MS) { closeRoom(room, `no human online for ${Math.round(idle / 1000)}s`); n++; }
    }
    if (n) {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        saveNow();
        console.log(`[cleanup] closed ${n} idle room(s); ${rooms.size} left, rss ${Math.round(process.memoryUsage().rss / 1048576)}MB`);
    }
    return n;
}

load();
sweepRooms();
for (const r of rooms.values()) scheduleAI(r);
setInterval(sweepRooms, ROOM_SWEEP_MS).unref();
// drop expired annotations (memory only) once a minute
setInterval(() => {
    for (const [code, s] of Annot.store) {
        if (!rooms.has(code)) { Annot.drop(code); continue; }
        Annot.prune(s);
        if (!s.strokes.size) Annot.drop(code);
    }
}, 60 * 1000).unref();
console.log(`[cleanup] room idle sweeper started: close after ${ROOM_IDLE_TTL_MS / 1000}s with no human online, check every ${ROOM_SWEEP_MS / 1000}s; ${rooms.size} rooms loaded`);

function shutdown() { if (saveTimer) clearTimeout(saveTimer); saveNow(); process.exit(0); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => console.log(`Brass online listening on http://${HOST}:${PORT} (data: ${DATA_DIR})`));

module.exports = { rooms };
