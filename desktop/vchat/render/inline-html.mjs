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
    // isEqualNode compares the light DOM when a streaming prefix becomes final.
    // Keep the measured height across scroll-out, but out of that comparison.
    setHeight(height) {
        if (!this.hostStyle) {
            const sheet = new CSSStyleSheet();
            sheet.insertRule(':host {}');
            this.attachShadow({ mode: 'closed' }).adoptedStyleSheets = [sheet];
            this.hostStyle = sheet.cssRules[0].style;
        }
        this.hostStyle.setProperty('height', `${height}px`, 'important');
    }
    connectedCallback() {
        const port = this.closest('.chat-messages-container');
        const bridge = window.foldPreview;
        let frame, token, previous, scale;
        const close = () => {
            if (!token) return;
            visible.delete(token);
            if (!visible.size) unsubscribe();
            void bridge.inlineHtml(token, null);
            token = previous = undefined;
        };
        const suspend = () => {
            if (!token || previous === HIDDEN_RECT) return;
            previous = HIDDEN_RECT;
            void bridge.inlineHtml(token, HIDDEN_RECT);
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
            let top = Math.max(0, clip?.top ?? 0);
            let end = Math.min(innerHeight, clip?.bottom ?? innerHeight);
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

            const rect = [x, y, width, height, top, end, left, right];
            if (previous && scale === devicePixelRatio && rect.length === previous.length && rect.every((n, i) => n === previous[i])) return;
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
        dialogs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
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
