// Other players' live board cursors + a fixed HUD of "what they are choosing".
// Does not show the local cursor, does not move the camera, and never leaks
// hidden information (only UV, ladder flag, action kind, and a public label).
import {
    MeshBasicMaterial, Mesh, Group, CylinderGeometry, ConeGeometry, RingGeometry,
    DoubleSide,
} from 'three';
import { PLAYER_CSS, PLAYER_HEX, toWorld } from './board3d.js';

const SEND_MS = 100;              // 10 Hz
const MIN_DU = 0.003;             // skip tiny moves (~6 px on the 2048 board)
const HIDE_MS = 2000;             // auto-hide after silence (background tab)
const TOUCH_LEAVE_MS = 280;       // short delay after finger-up
const LADDER_M = 0.055;           // UV margin treated as the income-track rim
const TEXT_MAX = 40;

const pad = (u, v) => u >= -0.02 && u <= 1.02 && v >= -0.02 && v <= 1.02;
const onLadder = (u, v) => u < LADDER_M || u > 1 - LADDER_M || v < LADDER_M || v > 1 - LADDER_M;

function sharedGeo() {
    if (sharedGeo.g) return sharedGeo.g;
    const ring = new RingGeometry(0.11, 0.16, 24);
    ring.rotateX(-Math.PI / 2);
    const pole = new CylinderGeometry(0.018, 0.022, 0.55, 8);
    const cone = new ConeGeometry(0.07, 0.14, 10);
    ring.userData.shared = pole.userData.shared = cone.userData.shared = true;
    return (sharedGeo.g = { ring, pole, cone });
}

function marker(seat) {
    const hex = PLAYER_HEX[seat] || 0xd8dee8;
    const g = new Group();
    g.name = 'pointer-' + seat;
    const mat = new MeshBasicMaterial({ color: hex, transparent: true, opacity: 0.95, depthWrite: false });
    const ringMat = new MeshBasicMaterial({ color: hex, transparent: true, opacity: 0.8, depthWrite: false, side: DoubleSide });
    const { ring, pole, cone } = sharedGeo();
    const r = new Mesh(ring, ringMat);
    const p = new Mesh(pole, mat);
    const c = new Mesh(cone, mat);
    p.position.y = 0.35;
    c.position.y = 0.70;
    r.castShadow = p.castShadow = c.castShadow = false;
    r.receiveShadow = p.receiveShadow = c.receiveShadow = false;
    g.add(r, p, c);
    g.userData = { seat, ring: r, pole: p, cone: c };
    g.renderOrder = 6;
    return g;
}

export class Pointers {
    constructor(net) {
        this.net = net;
        this.board = null;
        this.me = -1;
        this.live = false;
        this.others = new Map();          // seat -> rec
        this.meshes = new Map();
        this.last = { on: 0, u: null, v: null, ladder: 0, act: null, text: null, at: 0 };
        this.intent = { act: null, text: null };
        this.leaveT = 0;
        this.emit = false;
    }

    attach(board) {
        this.board = board;
        const root = this.root = new Group();
        root.name = 'pointers';
        board.scene.add(root);
        const el = board.renderer.domElement;
        el.addEventListener('pointermove', e => this.onPtr(e), { passive: true });
        el.addEventListener('pointerdown', e => this.onPtr(e), { passive: true });
        el.addEventListener('pointerup', e => this.onPtrUp(e), { passive: true });
        el.addEventListener('pointercancel', e => this.onPtrUp(e), { passive: true });
        el.addEventListener('pointerleave', e => this.onPtrLeave(e), { passive: true });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.sendLeave(true);
        });
        const prevAfter = board.afterRender;
        const prevWant = board.wantFrames;
        board.afterRender = () => { if (prevAfter) prevAfter(); this.afterRender(); };
        board.wantFrames = () => !!(this.needFrames() || (prevWant && prevWant()));
        this.ensureHud();
        board.dirty = true;
    }

    setLive(on) {
        const next = !!on;
        if (!next) {
            this.sendLeave(true);
            this.others.clear();
            this.hideMeshes();
            this.renderHud();
            this.renderLabels();
        }
        this.live = next;
        if (this.board) this.board.dirty = true;
    }

    // ---------------------------------------------------------------- send
    canSend() {
        return !!(this.live && this.emit && this.me >= 0 && this.net && this.net.connected);
    }

    onPtr(e) {
        if (!this.canSend() || !this.board) return;
        if (e.pointerType === 'touch' && e.type === 'pointermove' && e.buttons === 0 && e.pressure === 0) return;
        const p = this.board.uvAt(e.clientX, e.clientY);
        if (!p || !pad(p.u, p.v)) {
            if (e.pointerType === 'touch') return;          // finger still down off-board: wait for up
            this.sendLeave(false);
            return;
        }
        if (this.leaveT) { clearTimeout(this.leaveT); this.leaveT = 0; }
        this.sendPos(p.u, p.v, onLadder(p.u, p.v) ? 1 : 0, false);
    }
    onPtrUp(e) {
        if (!this.canSend()) return;
        if (e.pointerType === 'touch' || e.pointerType === 'pen') {
            if (this.leaveT) clearTimeout(this.leaveT);
            this.leaveT = setTimeout(() => { this.leaveT = 0; this.sendLeave(false); }, TOUCH_LEAVE_MS);
        }
    }
    onPtrLeave(e) {
        if (!this.canSend()) return;
        if (e.pointerType === 'touch' || e.pointerType === 'pen') return;
        this.sendLeave(false);
    }

    sendPos(u, v, ladder, force) {
        if (!this.canSend()) return;
        const t = performance.now();
        const L = this.last;
        const moved = L.u == null || Math.hypot(u - L.u, v - L.v) >= MIN_DU || L.ladder !== ladder || !L.on;
        const intentNow = L.act !== this.intent.act || L.text !== this.intent.text;
        if (!force && !moved && !intentNow) return;
        if (!force && !intentNow && L.on && t - L.at < SEND_MS && !(!L.on && moved)) return;
        const msg = { t: 'pointer', u, v };
        if (ladder) msg.ladder = 1;
        if (intentNow || L.act || L.text || this.intent.act || this.intent.text) {
            msg.act = this.intent.act;
            msg.text = this.intent.text;
        }
        this.net.send(msg);
        this.last = { on: 1, u, v, ladder, act: this.intent.act, text: this.intent.text, at: t };
    }

    sendLeave(force) {
        const L = this.last;
        const intentNow = L.act !== this.intent.act || L.text !== this.intent.text;
        if (!L.on && !intentNow && !force) return;
        if (!this.canSend()) { this.last.on = 0; return; }
        const msg = { t: 'pointer', on: 0, act: this.intent.act, text: this.intent.text };
        this.net.send(msg);
        this.last = { on: 0, u: L.u, v: L.v, ladder: 0, act: this.intent.act, text: this.intent.text, at: performance.now() };
    }

    // Called whenever the local action / bonus / turn state may have changed.
    // Intent-only messages go out immediately (no 10 Hz wait).
    syncIntent(next) {
        const act = next && next.act ? next.act : null;
        const text = next && next.text ? String(next.text).slice(0, TEXT_MAX) : null;
        const changed = this.intent.act !== act || this.intent.text !== text;
        this.intent = { act, text };
        if (!changed) return;
        if (!this.canSend()) { this.last.act = act; this.last.text = text; return; }
        if (this.last.on && this.last.u != null) this.sendPos(this.last.u, this.last.v, this.last.ladder, true);
        else this.sendLeave(true);
    }

    // ---------------------------------------------------------------- recv
    onMessage(m) {
        if (m.t === 'pointers') {
            this.others.clear();
            for (const p of m.list || []) this.ingest(p, true);
        } else if (m.t === 'pointer') {
            this.ingest(m, false);
        } else return;
        this.renderHud();
        if (this.board) this.board.dirty = true;
    }

    ingest(m, snap) {
        if (!Number.isInteger(m.seat) || m.seat < 0) return;
        if (m.seat === this.me) return;                     // never draw ourselves
        const clearAll = m.on === 0 && (m.act == null || m.act === '') && (m.text == null || m.text === '');
        if (clearAll && !snap) { this.drop(m.seat); return; }
        let r = this.others.get(m.seat);
        if (!r) {
            r = { seat: m.seat, name: '', u: 0, v: 0, su: null, sv: null, ladder: 0, on: 0, act: null, text: null, t: 0 };
            this.others.set(m.seat, r);
        }
        if (m.name) r.name = m.name;
        if ('act' in m) r.act = m.act || null;
        if ('text' in m) r.text = m.text || null;
        const now = performance.now();
        if (m.on === 0) {
            r.on = 0; r.t = now;
        } else if (m.on && Number.isFinite(m.u) && Number.isFinite(m.v)) {
            r.on = 1; r.u = m.u; r.v = m.v; r.ladder = m.ladder ? 1 : 0; r.t = now;
            if (r.su == null || snap) { r.su = r.u; r.sv = r.v; }
        }
        if (!r.on && !r.act && !r.text) this.drop(m.seat);
    }

    drop(seat) {
        this.others.delete(seat);
        const g = this.meshes.get(seat);
        if (g && this.root) this.root.remove(g);
        this.meshes.delete(seat);
    }

    visible(r, now = performance.now()) {
        return !!(this.live && r && r.on && now - r.t < HIDE_MS);
    }

    hideMeshes() {
        for (const [seat, g] of this.meshes) { if (this.root) this.root.remove(g); }
        this.meshes.clear();
    }

    // ---------------------------------------------------------------- render
    needFrames() {
        if (!this.live || !this.others.size) return false;
        const now = performance.now();
        let want = false;
        for (const r of this.others.values()) {
            if (this.visible(r, now)) {
                if (r.su == null || Math.hypot(r.u - r.su, r.v - r.sv) > 1e-4) want = true;
                else want = true;                            // keep the ring softly alive
            } else if (this.meshes.has(r.seat)) want = true; // one last frame to hide
        }
        return want;
    }

    afterRender() {
        if (!this.board) return;
        this.syncMeshes();
        this.renderLabels();
    }

    syncMeshes() {
        const now = performance.now();
        const dt = this._lastTick ? Math.min(48, now - this._lastTick) : 16;
        this._lastTick = now;
        const k = 1 - Math.exp(-dt / 70);
        for (const r of this.others.values()) {
            const show = this.visible(r, now);
            let g = this.meshes.get(r.seat);
            if (!show) {
                if (g) { g.visible = false; }
                continue;
            }
            if (!g) { g = marker(r.seat); this.root.add(g); this.meshes.set(r.seat, g); }
            g.visible = true;
            if (r.su == null) { r.su = r.u; r.sv = r.v; }
            r.su += (r.u - r.su) * k;
            r.sv += (r.v - r.sv) * k;
            const y = r.ladder ? 0.20 : 0.02;
            g.position.copy(toWorld(r.su, r.sv, y));
        }
        for (const [seat, g] of this.meshes) {
            if (!this.others.has(seat) || !this.visible(this.others.get(seat), now)) g.visible = false;
        }
    }

    ensureHud() {
        if (this.hud) return this.hud;
        let el = document.getElementById('intent-hud');
        if (!el) {
            el = document.createElement('div');
            el.id = 'intent-hud';
            el.className = 'intent-hud';
            el.hidden = true;
            const game = document.getElementById('game');
            if (game) game.appendChild(el);
        }
        this.hud = el;
        let labels = document.getElementById('pointer-labels');
        if (!labels) {
            labels = document.createElement('div');
            labels.id = 'pointer-labels';
            labels.className = 'pointer-labels';
            const stage = document.getElementById('stage') || (this.board && this.board.container);
            if (stage) stage.appendChild(labels);
        }
        this.labels = labels;
        return el;
    }

    renderHud() {
        const el = this.ensureHud();
        const rows = [];
        if (this.live) {
            for (const r of [...this.others.values()].sort((a, b) => a.seat - b.seat)) {
                if (!r.text) continue;
                const col = PLAYER_CSS[r.seat] || '#d8dee8';
                rows.push(`<div class="intent-item" data-seat="${r.seat}" data-act="${r.act || ''}" style="--pc:${col}">${escapeHtml(r.text)}</div>`);
            }
        }
        el.innerHTML = rows.join('');
        el.hidden = rows.length === 0;
        el.dataset.count = String(rows.length);
    }

    renderLabels() {
        const box = this.labels; if (!box || !this.board) return;
        const now = performance.now();
        const used = new Set();
        const rect = this.board.renderer.domElement.getBoundingClientRect();
        const srect = (box.parentElement || box).getBoundingClientRect();
        for (const r of this.others.values()) {
            if (!this.visible(r, now) || !r.name) continue;
            used.add(r.seat);
            let lab = box.querySelector(`[data-seat="${r.seat}"]`);
            if (!lab) {
                lab = document.createElement('div');
                lab.className = 'ptr-name';
                lab.dataset.seat = String(r.seat);
                box.appendChild(lab);
            }
            const col = PLAYER_CSS[r.seat] || '#d8dee8';
            lab.style.setProperty('--pc', col);
            lab.textContent = r.name;
            const u = r.su == null ? r.u : r.su, v = r.sv == null ? r.v : r.sv;
            const p = this.board.uvToScreen(u, v, r.ladder ? 0.85 : 0.72);
            if (p.z > 1 || p.x < -40 || p.y < -40 || p.x > rect.width + 40 || p.y > rect.height + 40) {
                lab.hidden = true; continue;
            }
            lab.hidden = false;
            const x = rect.left - srect.left + p.x;
            const y = rect.top - srect.top + p.y - 28;
            lab.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) translate(-50%, 0)`;
        }
        for (const lab of [...box.children]) {
            if (!used.has(+lab.dataset.seat)) lab.remove();
        }
    }

    // Test helper
    debugState() {
        const now = performance.now();
        return {
            live: this.live,
            me: this.me,
            others: [...this.others.values()].map(r => ({
                seat: r.seat, name: r.name, on: this.visible(r, now) ? 1 : 0,
                u: r.u, v: r.v, su: r.su, sv: r.sv, ladder: r.ladder,
                act: r.act, text: r.text,
            })),
            hud: [...document.querySelectorAll('#intent-hud .intent-item')].map(el => ({
                seat: +el.dataset.seat, act: el.dataset.act, text: el.textContent,
                visible: !!(el.offsetWidth && el.offsetHeight),
            })),
        };
    }
}

function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
