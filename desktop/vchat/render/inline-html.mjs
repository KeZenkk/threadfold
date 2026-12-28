// Active content stays in the guest. Only decoded pixels enter the measured slot.
const visible = new Map();
const snapshots = new Map();

function fnv1aHash(source) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 0x01000193);
    return hash >>> 0;
}

function remember(key, height, snap) {
    const old = snapshots.get(key);
    if (old) {
        if (old.snap !== snap) old.snap?.bitmap.close();
        snapshots.delete(key);
    } else if (snapshots.size === 24) {
        const oldest = snapshots.keys().next().value;
        snapshots.get(oldest).snap?.bitmap.close();
        snapshots.delete(oldest);
    }
    snapshots.set(key, { height, snap });
}

const decode = bytes => createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
const streams = new Map();
let unsubscribeFrames;

function startStream(bridge, id, paint) {
    if (!streams.size) unsubscribeFrames = bridge.onHtmlFrame(async frame => {
        let bitmap;
        try {
            const draw = streams.get(frame.id);
            if (!draw) return;
            bitmap = await decode(frame.bytes);
            if (draw === streams.get(frame.id)) draw({ ...frame, bitmap });
        } finally {
            bitmap?.close();
            bridge.ackHtmlFrame(frame.id, frame.sessionId);
        }
    });
    streams.set(id, paint);
    return bridge.streamHtml?.(id, true);
}

function stopStream(bridge, id) {
    if (!streams.delete(id)) return;
    void bridge.streamHtml?.(id, false);
    if (!streams.size) unsubscribeFrames();
}

async function capture(bridge, id, active) {
    const frame = await bridge.captureHtml(id);
    if (!frame || !active()) return;
    const { bytes, ...slice } = frame;
    const bitmap = await decode(bytes);
    if (active()) return { ...slice, bitmap };
    bitmap.close();
}

const watchedAnimations = new WeakSet();
const HIDDEN_RECT = Object.freeze([0, 0, 0, 0, 0, 0, 0, 0]);
let unsubscribe;

function watchAnimations(node, schedule) {
    const anims = node?.getAnimations?.() ?? [];
    let active = false;
    for (const anim of anims) {
        if (anim.playState === 'finished' || anim.playState === 'idle') continue;
        active = true;
        if (!watchedAnimations.has(anim)) {
            watchedAnimations.add(anim);
            anim.finished.then(schedule, schedule);
        }
    }
    return active;
}

class InlineHtml extends HTMLElement {
    #hostStyle;
    #shadow;

    #ensureHostStyle() {
        if (!this.#hostStyle) {
            const sheet = new CSSStyleSheet();
            sheet.insertRule(':host { position: relative; overflow: clip; }');
            this.#shadow = this.attachShadow({ mode: 'closed' });
            this.#shadow.adoptedStyleSheets = [sheet];
            this.#hostStyle = sheet.cssRules[0].style;
        }
        return this.#hostStyle;
    }
    // isEqualNode compares the light DOM when a streaming prefix becomes final.
    // Keep the measured height across scroll-out, but out of that comparison.
    setHeight(height) {
        this.#ensureHostStyle().setProperty('height', `${height}px`, 'important');
    }
    #setBackdrop(snap) {
        // Paint synchronously without moving a decoded frame out of another slot.
        this.#ensureHostStyle();
        let canvas = this.#shadow.firstChild;
        if (!canvas) {
            canvas = document.createElement('canvas');
            this.#shadow.append(canvas);
        }
        if (canvas.width !== snap.bitmap.width || canvas.height !== snap.bitmap.height) {
            canvas.width = snap.bitmap.width;
            canvas.height = snap.bitmap.height;
        }
        canvas.getContext('2d').drawImage(snap.bitmap, 0, 0);
        Object.assign(canvas.style, {
            position: 'absolute', display: 'block', pointerEvents: 'none',
            left: snap.offsetX + 'px', top: snap.offsetY + 'px',
            width: snap.sliceW + 'px', height: snap.sliceH + 'px',
        });
    }
    #clearBackdrop() {
        this.#shadow?.replaceChildren();
    }
    connectedCallback() {
        const port = this.closest('.chat-messages-container');
        const bridge = window.foldPreview;
        const source = this.nextElementSibling.textContent;
        const hash = fnv1aHash(source);
        const keyFor = width => hash + ':' + Math.round(width / 8);
        let frame, token, previous, scale, restored, live = false;
        let suspendSeq = 0, wasOverlayClipped = false;
        const restore = width => {
            restored = keyFor(width);
            const cached = snapshots.get(restored);
            if (!cached) return false;
            remember(restored, cached.height, cached.snap);
            this.setHeight(cached.height);
            if (cached.snap) this.#setBackdrop(cached.snap);
            return true;
        };
        if (snapshots.size) restore(this.getBoundingClientRect().width);

        let timers = [];
        const cancelWarmup = () => {
            timers.forEach(clearTimeout);
            timers = [];
        };
        const prewarm = () => {
            cancelWarmup();
            const id = token, [, , width, height] = previous;
            const key = keyFor(width);
            remember(key, height, snapshots.get(key)?.snap);
            const active = () => id === token && !wasOverlayClipped && previous[2] === width && previous[3] === height;
            timers = [80, 300].map(delay => setTimeout(async () => {
                const snap = await capture(bridge, id, active);
                if (snap) remember(key, height, snap);
            }, delay));
        };
        const close = () => {
            ++suspendSeq;
            wasOverlayClipped = false;
            cancelWarmup();
            live = false;
            restored = undefined;
            this.#clearBackdrop();
            if (!token) return;
            stopStream(bridge, token);
            visible.delete(token);
            if (!visible.size) unsubscribe();
            void bridge.inlineHtml(token, null);
            token = previous = undefined;
        };
        const suspend = () => {
            if (!token || previous === HIDDEN_RECT) return;
            cancelWarmup();
            previous = HIDDEN_RECT;
            const id = token;
            const seq = ++suspendSeq;
            if (typeof bridge.captureHtml !== 'function') {
                void bridge.inlineHtml(id, HIDDEN_RECT);
                return;
            }
            const pending = () => id === token && previous === HIDDEN_RECT && seq === suspendSeq;
            capture(bridge, id, pending).then(async snap => {
                if (!snap) return;
                this.#setBackdrop(snap);
                snap.bitmap.close();
                // Decoding is not painting. Give the host a paint before removing
                // the native surface, even when reduced motion skips transitions.
                if (pending()) await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
            }).finally(async () => {
                if (!pending()) return;
                if (!document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches &&
                    window.foldHarness?.readHarness?.().sandboxCache !== 'cold') {
                    await startStream(bridge, id, snap => this.#setBackdrop(snap));
                }
                if (pending()) await bridge.inlineHtml(id, HIDDEN_RECT);
                else stopStream(bridge, id);
            });
        };
        const schedule = event => {
            if (event?.type === 'visibilitychange' && document.hidden) stopStream(bridge, token);
            if (event && (event.type === 'animationend' || event.type === 'transitionend') &&
                event.target?.closest?.('.composer-tool-light, .reply-wait, .floating-glass-pill')) return;
            frame ||= requestAnimationFrame(layout);
        };
        const layout = () => {
            frame = 0;
            let { x, y, width, height, bottom } = this.getBoundingClientRect();
            const clip = port?.getBoundingClientRect();
            const baseTop = Math.max(0, clip?.top ?? 0);
            const baseEnd = Math.min(innerHeight, clip?.bottom ?? innerHeight);
            let top = baseTop;
            let end = baseEnd;
            let left = 0;
            let right = innerWidth;
            if (!width || !height || bottom <= top || y >= end || x >= right || x + width <= left || document.hidden) {
                return close();
            }
            // A hidden slot may have had no width at connection. Don't repaint offscreen slots on scroll.
            if (!token && restored !== keyFor(width) && restore(width)) {
                ({ x, y, width, height, bottom } = this.getBoundingClientRect());
            }
            let modalOpen = false;
            for (const dialog of document.querySelectorAll('dialog')) {
                const animating = watchAnimations(dialog, schedule);
                if (dialog.open || animating) modalOpen = true;
            }
            if (modalOpen) return suspend();

            let trackingOverlay = false;
            const overlays = [...document.querySelectorAll('[popover]')];
            if (document.body.classList.contains('sidebar-overlay')) {
                const sidebar = document.getElementById('sidebar');
                if (sidebar) overlays.push(sidebar);
            }
            if (innerWidth <= 1024) {
                const inspector = document.getElementById('vcpSidePane');
                if (inspector) overlays.push(inspector);
            }
            for (const overlay of overlays) {
                const animating = watchAnimations(overlay, schedule);
                const open = overlay.hasAttribute('popover') ? overlay.matches(':popover-open') : !overlay.hidden;
                if (!open && !animating) continue;
                if (animating) trackingOverlay = true;
                const box = overlay.getBoundingClientRect();
                if (box.width <= 0 || box.height <= 0) continue;
                const visLeft = Math.max(left, x), visRight = Math.min(right, x + width);
                const visTop = Math.max(top, y), visBottom = Math.min(end, bottom);
                if (box.right <= visLeft || box.left >= visRight || box.bottom <= visTop || box.top >= visBottom) continue;
                const w = visRight - visLeft, h = visBottom - visTop;
                const candidates = [
                    { area: w * Math.max(0, Math.min(visBottom, box.top) - visTop), apply: () => { end = Math.min(end, box.top); } },
                    { area: w * Math.max(0, visBottom - Math.max(visTop, box.bottom)), apply: () => { top = Math.max(top, box.bottom); } },
                    { area: Math.max(0, Math.min(visRight, box.left) - visLeft) * h, apply: () => { right = Math.min(right, box.left); } },
                    { area: Math.max(0, visRight - Math.max(visLeft, box.right)) * h, apply: () => { left = Math.max(left, box.right); } },
                ];
                candidates.sort((a, b) => b.area - a.area);
                if (candidates[0].area <= 0) return suspend();
                candidates[0].apply();
            }
            if (trackingOverlay) frame ||= requestAnimationFrame(layout);
            if (Math.min(right, x + width) <= Math.max(left, x) || Math.min(end, bottom) <= Math.max(top, y)) {
                return suspend();
            }

            const overlayClipped = top > baseTop || end < baseEnd || left > 0 || right < innerWidth;
            if (overlayClipped && !wasOverlayClipped && token && typeof bridge.captureHtml === 'function') {
                const id = token;
                cancelWarmup();
                void capture(bridge, id, () => id === token && wasOverlayClipped && previous !== HIDDEN_RECT).then(snap => {
                    if (!snap) return;
                    this.#setBackdrop(snap);
                    snap.bitmap.close();
                });
            }
            const warm = wasOverlayClipped || previous?.[2] !== width || previous?.[3] !== height;
            wasOverlayClipped = overlayClipped;

            const rect = [x, y, width, height, top, end, left, right];
            if (previous && scale === devicePixelRatio && rect.length === previous.length && rect.every((n, i) => n === previous[i])) return;
            if (previous === HIDDEN_RECT) stopStream(bridge, token);
            ++suspendSeq;
            scale = devicePixelRatio;
            previous = rect;
            const opening = !token;
            if (opening) {
                if (!visible.size) unsubscribe = bridge.onHtmlSize((id, height) => visible.get(id)?.setHeight(height));
                token = crypto.randomUUID();
                visible.set(token, this);
            }
            const id = token;
            bridge.inlineHtml(id, rect, opening ? source : undefined).then(ok => {
                if (id !== token) return;
                if (!ok) {
                    this.parentNode.querySelector('.html-source').click();
                    this.parentNode.querySelector('.html-label').textContent = '无法加载隔离预览';
                    return;
                }
                // Placement updates can resolve before the initial guest has loaded.
                if (opening) live = true;
                if (!live || previous === HIDDEN_RECT || wasOverlayClipped) return;
                if (warm && bridge.captureHtml) prewarm();
                if (this.#shadow?.firstChild) requestAnimationFrame(() => requestAnimationFrame(() => {
                    if (id === token && previous !== HIDDEN_RECT && !wasOverlayClipped) this.#clearBackdrop();
                }));
            });
        };
        const size = new ResizeObserver(schedule);
        size.observe(this);
        if (port) {
            size.observe(port);
            const list = this.closest('.chat-messages');
            if (list) size.observe(list);
        }
        const visibility = new IntersectionObserver(schedule);
        visibility.observe(this);
        const dialogs = new MutationObserver(schedule);
        dialogs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open', 'hidden'] });
        const events = new AbortController();
        for (const type of ['scroll', 'resize', 'toggle', 'beforetoggle', 'close', 'cancel', 'visibilitychange', 'transitionend', 'transitioncancel', 'animationend']) {
            window.addEventListener(type, schedule, { capture: true, passive: true, signal: events.signal });
        }
        this.detach = () => {
            events.abort();
            dialogs.disconnect();
            size.disconnect();
            visibility.disconnect();
            cancelAnimationFrame(frame);
            close();
        };
        schedule();
    }
    disconnectedCallback() { this.detach(); }
}
customElements.define('fold-html', InlineHtml);

export function htmlBlock(document, pre, highlightSource) {
    const block = document.createElement('div');
    block.className = 'html-block';
    const label = document.createElement('span');
    label.className = 'html-label';
    label.textContent = 'HTML · 离线沙箱';
    const view = document.createElement('fold-html');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'html-source';
    const show = source => {
        if (source && highlightSource) {
            highlightSource();
            highlightSource = null;
        }
        view.hidden = source;
        pre.hidden = !source;
        toggle.textContent = source ? '查看预览' : '查看源码';
    };
    show(false);
    toggle.addEventListener('click', () => show(pre.hidden));
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'html-preview';
    action.textContent = '独立预览 HTML';
    action.addEventListener('click', async () => {
        action.disabled = true;
        try {
            const result = await document.defaultView.foldPreview.openHtml(pre.textContent);
            action.textContent = result.error || '独立预览 HTML';
        } finally {
            action.disabled = false;
        }
    });
    // Source and controls share one identity during prefix reuse.
    block.append(label, toggle, action, view, pre);
    return block;
}
