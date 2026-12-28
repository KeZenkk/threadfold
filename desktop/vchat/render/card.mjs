// Inline presentation only. Never install a model stylesheet in the chat page.
const paint = new Set(`color background background-color background-image border border-top border-right border-bottom border-left border-color border-width border-style border-radius box-shadow padding padding-inline padding-block padding-top padding-bottom padding-left padding-right margin margin-inline margin-block margin-top margin-bottom margin-left margin-right display flex flex-wrap flex-direction flex-grow align-items align-self justify-content grid-template-columns gap row-gap column-gap font-size font-weight line-height letter-spacing text-align text-decoration font-style width max-width`.split(' '));
const functions = new Set(['rgb','rgba','hsl','hsla','linear-gradient','radial-gradient','repeating-linear-gradient','repeating-radial-gradient','min','max','minmax','clamp','repeat','calc']);

export function styleCard(source, target) {
    // Use individual CSSOM setters, not cssText. No escapes, URLs, custom
    // properties, !important, quoted resources or selectors cross this boundary.
    for (const declaration of (source.getAttribute('data-card-style') ?? '').split(';')) {
        const colon = declaration.indexOf(':');
        const key = declaration.slice(0, colon).trim().toLowerCase();
        if (colon < 1 || !paint.has(key)) continue;
        const value = declaration.slice(colon + 1).trim().toLowerCase();
        if (!/^[a-z0-9#%.,()+ \t\r\n-]+$/.test(value)) continue;
        if (Array.from(value.matchAll(/([a-z-]+)\(/g)).some(([, fn]) => !functions.has(fn))) continue;
        if (key === 'display' && !/^(?:inline|block|inline-block|flex|inline-flex|grid|inline-grid)$/.test(value)) continue;
        if (key.startsWith('margin') && /-\d|\(/.test(value)) continue;
        if (key === 'grid-template-columns' && /repeat\(/.test(value) &&
            !/^repeat\(\s*(?:auto-fit|auto-fill|[1-9]\d?)\s*,[^#]*\)$/.test(value)) continue;
        target.style.setProperty(key, value);
    }
}

// No hidden clipboard payload: only the immediately preceding visible code.
export function copyControl(code) {
    const button = code.ownerDocument.createElement('button');
    button.type = 'button';
    button.className = 'card-copy';
    button.textContent = '复制';
    button.addEventListener('click', async event => {
        if (!event.isTrusted) return;
        try {
            await navigator.clipboard.writeText(code.textContent);
            button.textContent = '已复制';
        } catch {
            const range = code.ownerDocument.createRange();
            range.selectNodeContents(code);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
            button.textContent = '已选中，按 Ctrl+C';
        }
    });
    return button;
}
