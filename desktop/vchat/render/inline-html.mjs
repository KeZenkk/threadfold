// The host owns all active content. This element only measures its empty slot.
const visible = new Map();
let unsubscribe;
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
        const layout = () => {
            frame = 0;
            const { x, y, width, height, bottom } = this.getBoundingClientRect();
            const clip = port?.getBoundingClientRect();
            const start = Math.max(0, clip?.top ?? 0);
            const end = Math.min(innerHeight, clip?.bottom ?? innerHeight);
            if (!width || !height || bottom <= start || y >= end || x >= innerWidth || x + width <= 0 ||
                document.hidden || document.querySelector('dialog[open], :popover-open')) return close();
            const rect = [x, y, width, height, start, end];
            if (previous && scale === devicePixelRatio && rect.every((n, i) => n === previous[i])) return;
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
        const schedule = event => {
            if (event && (event.type === 'animationend' || event.type === 'transitionend') &&
                event.target?.closest?.('.composer-tool-light, .reply-wait, .floating-glass-pill')) return;
            frame ||= requestAnimationFrame(layout);
        };
        const size = new ResizeObserver(schedule);
        size.observe(this);
        if (port) {
            size.observe(port);
            size.observe(this.closest('.chat-messages'));
        }
        const visibility = new IntersectionObserver(schedule);
        visibility.observe(this);
        const events = new AbortController();
        for (const type of ['scroll', 'resize', 'toggle', 'visibilitychange', 'transitionend', 'animationend']) {
            window.addEventListener(type, schedule, { capture: true, passive: true, signal: events.signal });
        }
        this.detach = () => {
            events.abort();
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
