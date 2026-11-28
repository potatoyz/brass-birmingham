// Live table cursors + "what they are choosing". In-memory only: never written
// to rooms.json and never calls touch() / scheduleSave(). Independent of annot.
'use strict';

const POS_TTL_MS = 2500;          // hide a stale cursor (tab background, etc.)
const MIN_GAP_MS = 90;            // backstop ~11 Hz; intent / leave bypass this
const TEXT_MAX = 40;
const ACTS = new Set(['build', 'network', 'sell', 'develop', 'loan', 'scout', 'pass', 'pendingBonus']);

const store = new Map();          // room code -> Map<seat, rec>

const now = () => Date.now();
const num = v => typeof v === 'number' && Number.isFinite(v);
const q = v => Math.round(Math.max(-0.05, Math.min(1.05, v)) * 10000) / 10000;

function roomMap(code) {
    let s = store.get(code);
    if (!s) { s = new Map(); store.set(code, s); }
    return s;
}
function drop(code) { store.delete(code); }

function cleanText(v) {
    if (typeof v !== 'string') return null;
    const t = v.replace(/[<>&"'`\u0000-\u001f]/g, '').trim().slice(0, TEXT_MAX);
    return t || null;
}

function posFresh(r, t = now()) {
    return !!(r && r.on && t - r.posAt < POS_TTL_MS);
}

function pub(r, t = now()) {
    const out = { t: 'pointer', seat: r.seat, name: r.name, act: r.act || null, text: r.text || null };
    if (posFresh(r, t)) {
        out.on = 1;
        out.u = r.u;
        out.v = r.v;
        if (r.ladder) out.ladder = 1;
    } else {
        out.on = 0;
    }
    return out;
}

function prune(code, t = now()) {
    const s = store.get(code);
    if (!s) return;
    for (const [seat, r] of s) {
        if (!posFresh(r, t)) r.on = 0;
        if (!r.on && !r.act && !r.text) s.delete(seat);
    }
    if (!s.size) store.delete(code);
}

function snapshot(code) {
    prune(code);
    const s = store.get(code);
    if (!s) return [];
    const t = now();
    return [...s.values()].map(r => pub(r, t));
}

function mayIntent(room, seat, act) {
    if (!act) return true;
    if (!room || room.status !== 'playing' || !room.game || room.game.gameOver) return false;
    const p = room.game.players[seat];
    if (!p || p.isAI) return false;
    if (act === 'pendingBonus') return !!(room.pendingBonus && room.pendingBonus.playerId === seat);
    if (room.pendingBonus) return false;
    return room.game.currentPlayerId === seat;
}

function clearSeat(code, seat, sendTo) {
    const s = store.get(code);
    const had = !!(s && s.has(seat));
    if (s) {
        s.delete(seat);
        if (!s.size) store.delete(code);
    }
    if (had && sendTo) sendTo({ t: 'pointer', seat, on: 0, act: null, text: null });
}

// ctx: { room, ws, seat, name, sendToOthers(msg) }
function handle(ctx, msg) {
    const { room, ws, seat, name } = ctx;
    if (!room || room.status !== 'playing' || !room.game || room.game.gameOver) return;
    if (!Number.isInteger(seat) || seat < 0) return;          // spectators do not broadcast
    const p = room.game.players[seat];
    if (!p || p.isAI) return;

    const leave = msg.on === 0 || msg.on === false || msg.leave === 1 || msg.leave === true;
    const hasPos = num(msg.u) && num(msg.v);
    // Invalid coordinates are ignored (do not reject a concurrent intent/leave).
    const hasIntent = Object.prototype.hasOwnProperty.call(msg, 'act')
        || Object.prototype.hasOwnProperty.call(msg, 'text');
    if (!leave && !hasPos && !hasIntent) return;

    let act = undefined, text = undefined;
    if (Object.prototype.hasOwnProperty.call(msg, 'act')) {
        act = (typeof msg.act === 'string' && ACTS.has(msg.act)) ? msg.act : null;
        if (act && !mayIntent(room, seat, act)) act = null;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'text')) {
        text = cleanText(msg.text);
        if (text && act === null && !mayIntent(room, seat, 'build')) text = null;
        // If they sent text without a valid act and they may not advertise an
        // action, drop the text so off-turn previews cannot leak a label.
        if (text && act === undefined) {
            const s0 = store.get(room.code);
            const prev = s0 && s0.get(seat);
            const keepAct = prev && prev.act;
            if (!keepAct && !mayIntent(room, seat, 'build')) text = null;
        }
    }

    const s = roomMap(room.code);
    let r = s.get(seat);
    if (!r) {
        r = { seat, name, on: 0, u: 0, v: 0, ladder: 0, act: null, text: null, posAt: 0, sentAt: 0 };
        s.set(seat, r);
    }
    r.name = name || r.name || '玩家';

    const t = now();
    let intentChanged = false;
    if (act !== undefined && act !== r.act) { r.act = act; intentChanged = true; }
    if (text !== undefined && text !== r.text) { r.text = text; intentChanged = true; }
    if (act === null) { if (r.text && text === undefined) { r.text = null; intentChanged = true; } }

    let posChanged = false;
    if (leave) {
        if (r.on) { r.on = 0; r.posAt = t; posChanged = true; }
    } else if (hasPos) {
        const u = q(msg.u), v = q(msg.v);
        const ladder = msg.ladder === 1 || msg.ladder === true ? 1 : 0;
        if (!r.on || r.u !== u || r.v !== v || r.ladder !== ladder) {
            if (r.on && !intentChanged && t - r.sentAt < MIN_GAP_MS) {
                // Keep the latest point in memory for reconnects, but do not
                // flood other clients. Intent / leave never take this path.
                r.u = u; r.v = v; r.ladder = ladder; r.posAt = t;
                return;
            }
            r.on = 1; r.u = u; r.v = v; r.ladder = ladder; r.posAt = t;
            posChanged = true;
        }
    }

    if (!posChanged && !intentChanged) return;
    r.sentAt = t;
    if (ctx.sendToOthers) ctx.sendToOthers(pub(r, t));
}

module.exports = { handle, snapshot, drop, prune, clearSeat, store, POS_TTL_MS };
