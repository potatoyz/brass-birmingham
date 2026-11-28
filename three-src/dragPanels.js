// Freely draggable info panels. Positions are stored in localStorage and
// clamped to the viewport so a panel cannot be dragged fully off-screen.
// Dragging uses pointer capture on a dedicated handle so the 3D orbit/pan
// camera is not moved (the canvas never sees the pointer).

const LS = 'bb3d_panel_pos';
export const DRAG_PANEL_IDS = ['hud', 'opps', 'side-right', 'info-l', 'info-r', 'ticker'];

const load = () => {
    try { return JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch { return {}; }
};
const save = (pos) => { try { localStorage.setItem(LS, JSON.stringify(pos)); } catch { /* private mode */ } };

export function clampPanelPos(el, left, top) {
    const w = el.offsetWidth || el.getBoundingClientRect().width;
    const h = el.offsetHeight || el.getBoundingClientRect().height;
    const vw = window.innerWidth, vh = window.innerHeight;
    const keep = 48;
    left = Math.min(vw - keep, Math.max(keep - w, left));
    top = Math.min(vh - keep, Math.max(0, top));
    return { left: Math.round(left), top: Math.round(top) };
}

function applyBox(el, box) {
    if (!el || !box) return;
    el.style.left = box.left + 'px';
    el.style.top = box.top + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    el.classList.add('is-dragged');
}

export function initDragPanels(opts = {}) {
    const getControls = opts.getControls || (() => null);
    const onMoved = opts.onMoved || (() => {});
    let pos = load();
    let dragging = null;

    const elOf = id => document.getElementById(id);

    const ensureHandle = (el) => {
        if (!el || el.querySelector(':scope > .drag-handle')) return;
        const h = document.createElement('button');
        h.type = 'button';
        h.className = 'drag-handle';
        h.title = '拖动这个信息板块';
        h.setAttribute('aria-label', '拖动这个信息板块');
        h.innerHTML = '<span></span><span></span><span></span>';
        el.insertBefore(h, el.firstChild);
    };

    const applyOne = (id) => {
        const el = elOf(id);
        if (!el || !pos[id]) { el && el.classList.remove('is-dragged'); return false; }
        if (el.hidden || getComputedStyle(el).display === 'none') return false;
        applyBox(el, clampPanelPos(el, pos[id].left, pos[id].top));
        return true;
    };

    const applyAll = () => { for (const id of DRAG_PANEL_IDS) applyOne(id); };

    const has = id => !!(pos[id] && pos[id].left != null && pos[id].top != null);

    const reset = () => {
        pos = {};
        try { localStorage.removeItem(LS); } catch { /* */ }
        for (const id of DRAG_PANEL_IDS) {
            const el = elOf(id);
            if (!el) continue;
            el.classList.remove('is-dragged');
            el.style.left = el.style.top = el.style.right = el.style.bottom = '';
        }
        if (opts.onReset) opts.onReset();
    };

    const clampAll = () => {
        for (const id of DRAG_PANEL_IDS) {
            if (!pos[id]) continue;
            const el = elOf(id);
            if (!el || el.hidden) continue;
            pos[id] = clampPanelPos(el, pos[id].left, pos[id].top);
            applyBox(el, pos[id]);
        }
        save(pos);
    };

    const bind = (id) => {
        const el = elOf(id);
        if (!el || el.dataset.dragBound) return;
        el.dataset.dragBound = '1';
        ensureHandle(el);
        const handle = el.querySelector(':scope > .drag-handle');
        if (!handle) return;
        handle.addEventListener('pointerdown', ev => {
            if (ev.button != null && ev.button !== 0) return;
            ev.preventDefault();
            ev.stopPropagation();
            const r = el.getBoundingClientRect();
            dragging = { id, el, dx: ev.clientX - r.left, dy: ev.clientY - r.top };
            handle.classList.add('on');
            el.classList.add('dragging');
            try { handle.setPointerCapture(ev.pointerId); } catch { /* */ }
            const c = getControls();
            if (c) { dragging.prevEnabled = c.enabled; c.enabled = false; }
        });
        const move = ev => {
            if (!dragging || dragging.id !== id) return;
            ev.preventDefault();
            const box = clampPanelPos(el, ev.clientX - dragging.dx, ev.clientY - dragging.dy);
            pos[id] = box;
            applyBox(el, box);
        };
        const up = ev => {
            if (!dragging || dragging.id !== id) return;
            move(ev);
            handle.classList.remove('on');
            el.classList.remove('dragging');
            const c = getControls();
            if (c && dragging.prevEnabled !== undefined) c.enabled = dragging.prevEnabled;
            dragging = null;
            save(pos);
            onMoved();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
        // Don't let a click on the handle also toggle buttons underneath.
        handle.addEventListener('click', ev => ev.stopPropagation());
    };

    const bindAll = () => { for (const id of DRAG_PANEL_IDS) bind(id); applyAll(); };

    window.addEventListener('resize', () => { clampAll(); });

    return { bindAll, applyAll, applyOne, has, reset, clampAll, positions: () => ({ ...pos }) };
}
