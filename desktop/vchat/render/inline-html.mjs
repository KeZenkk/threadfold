// The host owns all active content. This element only measures its empty slot.
const visible = new Map();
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
    #backdropUrl;
    #prewarm;
    #ensureHostStyle() {
        if (!this.#hostStyle) {
            const sheet = new CSSStyleSheet();
            sheet.insertRule(':host { background-repeat: no-repeat; }');
            this.attachShadow({ mode: 'closed' }).adoptedStyleSheets = [sheet];
            this.#hostStyle = sheet.cssRules[0].style;
        }
        return this.#hostStyle;
    }
    // isEqualNode compares the light DOM when a streaming prefix becomes final.
    // Keep the measured height across scroll-out, but out of that comparison.
    setHeight(height) {
        this.#ensureHostStyle().setProperty('height', `${height}px`, 'important');
        this.#prewarm?.();
    }
    async #setBackdrop(snap, isActive) {
        const bytes = snap?.bytes;
        if (!bytes?.byteLength) return;
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
        const img = new Image();
        img.src = url;
        try {
            await img.decode();
        } catch {
            URL.revokeObjectURL(url);
            return;
        }
        if (!this.isConnected || !isActive()) {
            URL.revokeObjectURL(url);
            return;
        }
        const style = this.#ensureHostStyle();
        const prev = this.#backdropUrl;
        this.#backdropUrl = url;
        style.setProperty('background-image', `url("${url}")`);
        if (snap.full) {
            style.setProperty('background-position', '0 0');
            style.setProperty('background-size', '100% 100%');
        } else {
            style.setProperty('background-position', `${snap.offsetX}px ${snap.offsetY}px`);
            style.setProperty('background-size', `${snap.sliceW}px ${snap.sliceH}px`);
        }
        if (prev) URL.revokeObjectURL(prev);
    }
    #clearBackdrop() {
        if (this.#backdropUrl) {
            URL.revokeObjectURL(this.#backdropUrl);
            this.#backdropUrl = undefined;
        }
        if (this.#hostStyle) {
            this.#hostStyle.removeProperty('background-image');
            this.#hostStyle.removeProperty('background-position');
            this.#hostStyle.removeProperty('background-size');
        }
    }
    connectedCallback() {
        const port = this.closest('.chat-messages-container');
        const bridge = window.foldPreview;
        let frame, token, previous, scale, prewarmTimer;
        let suspendSeq = 0, wasOverlayClipped = false;
        this.#prewarm = () => {
            clearTimeout(prewarmTimer);
            if (!token || typeof bridge?.captureHtml !== 'function') return;
            const id = token;
            prewarmTimer = setTimeout(() => {
                if (id !== token || !previous || previous === HIDDEN_RECT) return;
                void bridge.captureHtml(id).then(snap => snap && this.#setBackdrop(snap, () => id === token));
            }, 140);
        };
        const close = () => {
            ++suspendSeq;
            wasOverlayClipped = false;
            clearTimeout(prewarmTimer);
            this.#clearBackdrop();
            if (!token) return;
            visible.delete(token);
            if (!visible.size) unsubscribe();
            void bridge.inlineHtml(token, null);
            token = previous = undefined;
        };
        const suspend = () => {
            if (!token || previous === HIDDEN_RECT) return;
            previous = HIDDEN_RECT;
            const id = token;
            const seq = ++suspendSeq;
            if (typeof bridge.captureHtml !== 'function') {
                void bridge.inlineHtml(id, HIDDEN_RECT);
                return;
            }
            bridge.captureHtml(id).then(async snap => {
                if (snap && id === token) await this.#setBackdrop(snap, () => id === token);
            }).finally(() => {
                if (id === token && previous === HIDDEN_RECT && seq === suspendSeq) {
                    void bridge.inlineHtml(id, HIDDEN_RECT);
                }
            });
        };
        const schedule = event => {
            if (event && (event.type === 'animationend' || event.type === 'transitionend') &&
                event.target?.closest?.('.composer-tool-light, .reply-wait, .floating-glass-pill')) return;
            frame ||= requestAnimationFrame(layout);
        };
        const layout = () => {
            frame = 0;
            const { x, y, width, height, bottom } = this.getBoundingClientRect();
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
                void bridge.captureHtml(id).then(snap => snap && this.#setBackdrop(snap, () => id === token));
            }
            wasOverlayClipped = overlayClipped;

            const rect = [x, y, width, height, top, end, left, right];
            if (previous && scale === devicePixelRatio && rect.length === previous.length && rect.every((n, i) => n === previous[i])) return;
            ++suspendSeq;
            scale = devicePixelRatio;
            previous = rect;
            let source;
            if (!token) {
                if (!visible.size) unsubscribe = bridge.onHtmlSize((id, height) => visible.get(id)?.setHeight(height));
                token = crypto.randomUUID();
                visible.set(token, this);
                source = this.nextElementSibling.textContent;
            }
            const id = token;
            bridge.inlineHtml(id, rect, source).then(ok => {
                if (!ok && id === token) {
                    this.parentNode.querySelector('.html-source').click();
                    this.parentNode.querySelector('.html-label').textContent = '无法加载隔离预览';
                }
            });
        };
        const size = new ResizeObserver(schedule);
        size.observe(this);
        if (port) {
            size.observe(port);
            size.observe(this.closest('.chat-messages'));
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

export function htmlBlock(document, pre) {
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
