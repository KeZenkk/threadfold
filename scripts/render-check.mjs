import { mountMessages } from '../desktop/vchat/render/index.mjs';
import { svgDrawing } from '../desktop/vchat/render/svg.mjs';

const root = document.getElementById('messages');
const errors = [];
window.addEventListener('error', event => {
  errors.push(event.message || `资源加载失败: ${event.target.src || event.target.href}`);
}, true);
window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
document.addEventListener('securitypolicyviolation', event => {
  errors.push(`CSP: ${event.violatedDirective} ${event.blockedURI}`);
});

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function user(state, text = '**提问**', scope = 'local/one') {
  return { scope, runId: 'r1', role: 'user', text, state };
}

function assistant(state, text) {
  return { scope: 'local/one', runId: 'r1', role: 'assistant', text, state };
}

function show(view, ...rows) {
  // 每次都给新对象，不能依赖快照引用相等，也不能把展示结果写回原文。
  view.update(Object.freeze(rows.map(row => Object.freeze({ ...row }))));
  const items = root.querySelectorAll('.message-item');
  check(items.length === rows.length, `预期 ${rows.length} 条，实际 ${items.length} 条`);
  return rows.map(({ role, state }, index) => {
    const item = items[index];
    check(item.matches(`.message-item.${role}`), `第 ${index + 1} 行角色应为 ${role}`);
    check(item.dataset.state === state, `${role} data-state 应为 ${state}`);
    const bodies = item.querySelectorAll('.md-content');
    check(bodies.length === 1, `${role} 正文缺失或重复`);
    return bodies[0];
  });
}

async function settle() {
  // 等待布局触发本地字体加载，并给异步错误和 CSP 事件一次派发机会。
  root.getBoundingClientRect();
  await document.fonts.ready;
  await new Promise(resolve => setTimeout(resolve, 0));
  check(!errors.length, errors.join('\n'));
}

async function unchanged(view, ...rows) {
  let changes = 0;
  const observer = new MutationObserver(records => { changes += records.length; });
  observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  try {
    show(view, ...rows);
    await settle();
    check(changes + observer.takeRecords().length === 0, '等值快照不应改动 DOM');
  } finally {
    observer.disconnect();
  }
}

function close(view) {
  view.dispose();
  view.dispose();
  check(!root.hasChildNodes(), 'dispose 后仍有消息残留');
}

const mixed = [
  '**粗体** <em>静态斜体</em> :smile:',
  '```js\nconst answer = 42;\n```',
  String.raw`$$x^2 + \frac{1}{2}$$`,
  '<details><summary>摘要</summary>保留文字</details>',
  '<script>window.renderCheckExecuted = true</script>',
  '<img src="https://render-check.invalid/pixel" onerror="window.renderCheckExecuted = true">',
  '![远程图](https://render-check.invalid/image.png)',
  '<<<[TOOL_REQUEST]>>>\ntool_name:「始」RenderCheckOnly「末」\n<<<[END_TOOL_REQUEST]>>>'
].join('\n\n');

function checkRich(body) {
  check(body.querySelector('strong')?.textContent === '粗体', 'Markdown 粗体未渲染');
  const code = body.querySelector('pre code');
  check(code?.textContent.trim() === 'const answer = 42;', '代码块正文异常');
  const keyword = code.querySelector('.hljs-keyword');
  check(keyword && getComputedStyle(keyword).color !== getComputedStyle(code).color, '缺少可见的本地语法高亮');
  check(body.querySelector('.katex')?.textContent.includes('x'), '缺少 KaTeX 公式');
  const math = body.querySelector('.katex-display');
  check(math?.querySelector('.katex-html')?.textContent.includes('x'), '缺少可见的块级公式');
  check(math.querySelector('math annotation[encoding="application/x-tex"]')?.textContent ===
    String.raw`x^2 + \frac{1}{2}`, '公式缺少 MathML 或丢失 TeX 原文');
  check(body.textContent.includes('保留文字'), '静态容器正文被吞掉');
  check(body.querySelector('em')?.textContent === '静态斜体', '静态 HTML 未保留');
  check(body.textContent.includes('😄') && !body.textContent.includes(':smile:'), '本地表情未替换');
  check(body.textContent.includes('RenderCheckOnly'), '伪工具内容应作为普通文本保留');
  check(!body.querySelector('script, iframe, object, embed, img[src], [srcset], button, form'),
    '正文含可执行、可加载或工具交互节点');
  for (const node of body.querySelectorAll('*')) {
    check(!node.getAttributeNames().some(name => /^on/i.test(name)), '正文残留事件属性');
  }
  check(!window.renderCheckExecuted, '消息脚本或事件已执行');
}

async function checkMathLayout(view) {
  root.style.width = '869px';
  root.style.overflow = 'auto';
  try {
    const text = [String.raw`前 $\rule{500em}{1em}$ 后`, String.raw`前 $x$ 和 $\frac{a}{b}$、$\sqrt{y}+x_i^2$ 后`,
      String.raw`$$\rule{500em}{1em}$$`].join('\n\n');
    const [body] = show(view, assistant('completed', text));
    await settle();
    const [wide, ...normal] = body.querySelectorAll('span:not(.katex-display) > .katex');
    const block = body.querySelector('.katex-display');
    check(root.clientWidth === 869 && body.clientWidth > 0 && wide && normal.length === 3 && block,
      '未在指定宽度挂载助手公式');
    check(root.scrollWidth === root.clientWidth && body.scrollWidth === body.clientWidth,
      `公式撑宽消息区 ${root.clientWidth} → ${root.scrollWidth} 或气泡 ${body.clientWidth} → ${body.scrollWidth}`);
    for (const box of [wide, block]) {
      box.scrollLeft = box.scrollWidth;
      check(getComputedStyle(box).overflowX === 'auto' && box.scrollLeft > 0,
        `${box.className} 超宽公式不能独立横滚`);
    }
    check(getComputedStyle(block.querySelector('.katex')).display === 'block', '块级公式被改为行内布局');
    // 空 inline-block 的底边就是所在行的基线，分别测正文与公式可见层。
    for (const math of normal) {
      const outer = document.createElement('span');
      outer.style.display = 'inline-block';
      const inner = outer.cloneNode();
      math.before(outer);
      math.querySelector('.katex-html').prepend(inner);
      const offset = inner.getBoundingClientRect().bottom - outer.getBoundingClientRect().bottom;
      check(Math.abs(offset) < 1, `行内公式基线偏移 ${offset}px`);
      check(math.scrollWidth === math.clientWidth && math.scrollHeight === math.clientHeight,
        `${math.querySelector('annotation').textContent} 行内溢出：${math.clientWidth}×${math.clientHeight}` +
        ` → ${math.scrollWidth}×${math.scrollHeight}`);
    }
  } finally {
    root.style.width = '';
    root.style.overflow = '';
  }
}

async function checkProgressive(view) {
  const heading = '## 潮汐观测简报\n\n';
  const detail = '**深海浮标** 连续采样，信号稳定。:smile:\n\n';
  const table = '| 站点 | 深度 | 水温 |\n|---|---:|---:|\n| 南湾 | 12 m | 18 °C |\n| 北礁 | 36 m | 15 °C |\n\n';
  const code = '```js\nconst mean = (18 + 15) / 2;\n\n// **原文**\n';
  const sample = heading + detail + table + code + '```\n\n$$v = \\frac{d}{t}$$\n\n🌊 观测完成';
  const live = text => show(view, assistant('running', text))[0];
  const body = live(heading + detail + table + code);
  const title = body.querySelector('h2');
  check(title && body.querySelector('strong') && body.querySelectorAll('tbody tr').length === 2,
    '标题、段落和表格应在回答完成前排版');
  const active = body.querySelector('pre.vcp-stream-code-block code');
  check(active?.textContent === code.slice(code.indexOf('\n') + 1) && active.querySelector('.hljs-keyword') &&
    active.querySelectorAll('[data-vcp-stream-code-completed]').length === 3 && !active.querySelector('strong'),
    '开放围栏的换行、字面量或完整行高亮错误');
  live(sample);
  await settle();
  const math = body.querySelector('.katex-display');
  check(title === body.querySelector('h2') && body.querySelector('pre .hljs-keyword') && math,
    '追加时重建标题或未实时渲染已完成的代码和公式');
  check(math.scrollHeight === math.clientHeight, `短块公式纵向溢出 ${math.scrollHeight - math.clientHeight}px`);
  const width = body.offsetWidth, height = body.offsetHeight;
  show(view, assistant('completed', sample));
  check(body.offsetWidth === width && body.offsetHeight === height,
    `提交时尺寸突变：${width}×${height} → ${body.offsetWidth}×${body.offsetHeight}`);
  check(body.querySelector('h2') === title && math === body.querySelector('.katex-display'), '提交时重建已排版节点');
  live('**旧稿**\n\n未完');
  live('**修订**\r\n\r\n🌊');
  check(body.querySelector('strong')?.textContent === '修订' && body.textContent.endsWith('🌊') && !body.textContent.includes('旧稿'), '非追加快照未替换旧稿');
  for (const source of ['[文献][id]\n\n[id]: https://render-check.invalid', '- 甲\n\n- 乙', '~~~js\n\n**字面量**\n~~~\n\n尾段']) {
    for (let i = 1; i <= source.length; i++) live(source.slice(0, i));
    const final = show(view, assistant('completed', source))[0].innerHTML;
    show(view);
    check(show(view, assistant('completed', source))[0].innerHTML === final, '终稿与重开语义不一致');
  }
}

async function checkActiveBlocks(view) {
  const live = text => show(view, assistant('running', text))[0];
  const heading = '## 逐行\r\n\r\n';
  const open = heading + '~~~~js\r\n';
  const body = live(open);
  const title = body.querySelector('h2');
  const code = body.querySelector('pre code');
  const first = code?.firstElementChild;
  const literal = 'const icon = "🌊";\r\n\r\n~~~\r\n<img src="bad"> $x$\r\n';
  let keyword;
  for (let n = 1; n <= literal.length; n++) {
    const part = literal.slice(0, n);
    live(open + part);
    check(first && code === body.querySelector('pre code') && first === code.firstElementChild &&
      code.textContent === part && !body.querySelector('img,.katex,button'), `开放代码第 ${n} 码元被解释或丢失`);
    if (!part.includes('\n')) check(!first.children.length, '输入中的源码行不应反复高亮');
    else {
      keyword ??= first.querySelector('.hljs-keyword');
      check(keyword && keyword === first.querySelector('.hljs-keyword'), '已完成行的高亮子树被重建');
    }
  }
  await unchanged(view, assistant('running', open + literal));
  const revised = open + 'let updated = 1;\r\n';
  live(revised);
  check(!first.isConnected && body.querySelector('pre code')?.textContent === 'let updated = 1;\r\n' &&
    body.querySelector('h2') === title, '修订开放代码时残留旧行或重建稳定标题');
  live(revised + '~~~~');
  check(!body.querySelector('.vcp-stream-code-line') && body.querySelector('pre code')?.textContent === 'let updated = 1;\n',
    '闭合后未恢复整块语法');
  live(revised + '~~~~extra');
  check(body.querySelector('.vcp-stream-code-lines')?.textContent === 'let updated = 1;\r\n~~~~extra', '伪闭围栏没有回退');

  const header = '|**站点**|温度|\r\n|:---|---:|\r\n';
  const row = '|南\\|湾|$x$|\r\n';
  live(heading + header.slice(0, -1));
  check(!body.querySelector('table') && body.querySelector('.stream-tail')?.textContent === header.slice(0, -1),
    '分隔线尚未确定就创建表格或丢失尾稿');
  live(heading + header);
  const table = body.querySelector('table');
  const th = table?.querySelector('th strong');
  check(th?.textContent === '站点' && !table.querySelector('tbody'), '完整表头未及时独立显示');
  live(heading + header + row);
  const tr = table.querySelector('tbody tr');
  const math = tr?.querySelector('.katex');
  check(tr?.cells[0].textContent === '南|湾' && tr.cells[0].align === 'left' && tr.cells[1].align === 'right' && math,
    '增量表格丢失转义管道、对齐或单元格公式');
  const pending = '|<img src="https://render-check.invalid/x" onerror="bad()" alt="北礁">|`$x$`|';
  const prefix = heading + header + row;
  for (let n = 1; n <= pending.length; n++) {
    live(prefix + pending.slice(0, n));
    check(body.querySelector('.stream-tail')?.textContent === pending.slice(0, n) && table.rows.length === 2 &&
      th === body.querySelector('th strong') && tr === body.querySelector('tbody tr') && math === tr.querySelector('.katex'),
      `表格第 ${n} 码元丢失未决内容或重建既有单元格`);
  }
  const complete = prefix + pending + '\n';
  live(complete);
  check(table.rows.length === 3 && math === tr.querySelector('.katex') && table.rows[2].cells[0].textContent === '北礁' &&
    table.rows[2].querySelector('code')?.textContent === '$x$' && !body.querySelector('img,[onerror],.stream-tail'),
    '新增表格行未复用净化路径或重画了前行');
  live(prefix + '|旧尾');
  live(prefix + '|新尾');
  live(prefix + '|新尾|3|\n|末行|4|\n### 表后\n正文');
  check(body.querySelectorAll('tbody tr').length === 3 && body.querySelector('tbody tr:nth-child(2) td')?.textContent === '新尾' &&
    body.querySelector('h3')?.textContent === '表后' && body.querySelector('.stream-tail')?.textContent === '正文' &&
    !body.textContent.includes('北礁'), '表格修订后追加到了旧表或吞掉后继块');

  for (const [left, right] of [['$$', '$$'], ['\\[', '\\]']]) {
    const display = left + '\r\nx\r\n\r\n+ y\r\n' + right;
    for (let n = 1; n <= display.length; n++) {
      live(heading + display.slice(0, n));
      check(!body.querySelector('.katex') && body.querySelector('.stream-tail')?.textContent === display.slice(0, n),
        `独占行公式跨空行提前结算：${left} ${n}`);
    }
    live(heading + display + '\r\n');
    const formula = body.querySelector('.katex-display');
    check(formula?.querySelector('annotation')?.textContent === '\nx\n\n+ y\n', '结束行后未立即排版完整公式');
    const text = heading + display + '\r\n后文';
    live(text);
    check(formula === body.querySelector('.katex-display') && body.querySelector('.stream-tail')?.textContent === '后文',
      '后续行重建公式或被公式吞入');
    show(view, assistant('completed', text));
    check(formula === body.querySelector('.katex-display'), '公式终稿与稳定块结构不一致');
    live(heading + display.replace('x', 'z') + '\n');
    check(!formula.isConnected && body.querySelector('annotation')?.textContent.includes('z'), '修订没有重排公式');
  }
  live(heading + '`$$`\n\\$x$\n\n$x$\n尾段');
  check(body.querySelectorAll('.katex').length === 1 && body.querySelector('code')?.textContent === '$$' &&
    body.querySelector('.stream-tail')?.textContent === '尾段', '转义或代码中的分隔符污染公式边界');
}

const rotate = '<animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="1.1s" repeatCount="indefinite"/>';
const orbit = '411 370;395 386;379 370;395 354;411 370';
const leg = 'M 366 278 Q 402 320 411 370';
const poses = `${leg};M 366 278 Q 370 320 379 370;${leg}`;

async function checkMotion(live, done, header) {
  const start = '<svg viewBox="350 270 120 128"><g transform="translate(450 300)"><g>' +
    '<rect x="0" y="-3" width="16" height="6" fill="red"/>';
  const xml = start + rotate + '</g></g>' +
    `<path d="${leg}" fill="none" stroke="blue" stroke-width="4">` +
    `<animate attributeName="d" values="${poses}" dur="1.1s" repeatCount="indefinite"/></path>` +
    `<g><animateTransform attributeName="transform" type="translate" values="${orbit}" dur="1.1s" repeatCount="indefinite"/>` +
    '<circle r="5" fill="lime"/></g></svg>';
  const push = svgDrawing(document);
  const canvas = push(start);
  for (const c of xml.slice(start.length)) check(push(c) === canvas, '动画分片中断静态预览');
  check(canvas instanceof HTMLCanvasElement && canvas.getContext('2d').getImageData(111, 30, 1, 1).data[0] === 255,
    '动画未在流式期间绘制底图');
  const layers = svgDrawing(document);
  const layered = layers(start.replace('<svg ', '<svg class="art" ') + rotate.replace('/>', '>'));
  check(layered instanceof HTMLCanvasElement, '带样式的动画未给出合成画布');
  while (!layered.getContext('2d').getImageData(111, 30, 1, 1).data[0]) await settle();
  const media = window.matchMedia, create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const blobs = new Map(), revoked = new Set();
  let reduce = true;
  try {
    window.matchMedia = query => query === '(prefers-reduced-motion: reduce)' ? { matches: reduce } : media.call(window, query);
    URL.createObjectURL = blob => {
      const url = create(blob);
      blobs.set(url, blob);
      return url;
    };
    URL.revokeObjectURL = url => { revoked.add(url); revoke(url); };
    const still = svgDrawing(document)(xml.replace(` d="${leg}"`, ''), true);
    check(still instanceof HTMLCanvasElement && still.getContext('2d').getImageData(111, 30, 1, 1).data[0] === 255 &&
      still.getContext('2d').getImageData(16, 9, 1, 1).data[2] === 255 && !blobs.size, '减少动效应显示首帧而不启动 SMIL');
    reduce = false;
    const pulse = '<svg viewBox="0 0 32 32"><g><animateTransform attributeName="transform" type="scale" values="1;.5;1" dur="1s" repeatCount="indefinite"/>' +
      '<rect width="24" height="24"><animate attributeName="opacity" values="1;.1;1" dur="1s" repeatCount="indefinite"/></rect></g></svg>';
    const pulseImage = svgDrawing(document)(pulse, true);
    check(pulseImage instanceof HTMLImageElement, '缩放与透明度组合不应回退源码');
    document.body.prepend(pulseImage);
    try {
      await pulseImage.decode();
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      let dimmed = false, expanded = false;
      const until = performance.now() + 2400;
      while (!(dimmed && expanded) && performance.now() < until) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        ctx.clearRect(0, 0, 32, 32);
        ctx.drawImage(pulseImage, 0, 0);
        const inner = ctx.getImageData(3, 3, 1, 1).data[3], outer = ctx.getImageData(18, 3, 1, 1).data[3];
        if (inner > 0 && inner < 110 && !outer) dimmed = true;
        if (outer > 200) expanded = true;
      }
      check(dimmed && expanded, '呼吸图形未同时改变透明度和覆盖范围');
    } finally { pulseImage.remove(); }
    const layeredImage = layers('</animateTransform></g></g></svg>', true);
    check(layeredImage instanceof HTMLImageElement, '合成图闭合后没有切到动画终稿');
    await layeredImage.decode();
    await settle();
    check(revoked.has(layeredImage.src), '未挂载的动画终稿未回收 Blob');
    const img = push('', true);
    check(img instanceof HTMLImageElement && img.src.startsWith('blob:') && push('', true) === img, '终稿没有复用隔离动画图片');
    const blob = blobs.get(img.src);
    const serialized = await blob.text();
    check(blob.type === 'image/svg+xml' && serialized.includes(rotate.slice(0, -2)) &&
      serialized.includes(`type="translate" values="${orbit}"`) && serialized.includes(`attributeName="d" values="${poses}"`),
      '终稿丢失 SMIL 时间、旋转、平移或路径关键帧');
    document.body.prepend(img);
    try {
      await img.decode();
      await settle();
      check(revoked.has(img.src) && img.naturalWidth === 120 && img.naturalHeight === 128, '图片加载后未回收 Blob 或视口不符');
      img.remove();
      document.body.prepend(img);
      await img.decode();
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.reset();
      const frame = () => {
        ctx.clearRect(0, 0, 120, 128);
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, 120, 128).data;
      };
      const initial = frame(), moved = [false, false, false];
      const until = performance.now() + 3300;
      while (!moved.every(Boolean) && performance.now() < until) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const next = frame();
        for (let i = 0; i < next.length; i += 4) {
          if (next[i + 3] < 200) continue;
          for (let c = 0; c < 3; c++) if (next[i + c] === 255 && !initial[i + c]) moved[c] = true;
        }
      }
      check(moved.every(Boolean), `重挂后旋转、平移、路径未实际换帧：${moved}`);
    } finally { img.remove(); }
    const full = header + xml + '\n```';
    const block = live(full).querySelector('.svg-block');
    const photo = block?.querySelector('img');
    check(photo && !block.querySelector('svg,animate,animateTransform,canvas'), '闭围栏后未隔离播放');
    await photo.decode();
    block.querySelector('button').click();
    check(photo.hidden && !block.querySelector('pre').hidden, '动画不能切换到源码');
    const final = done(full);
    const settledPhoto = final.querySelector('.svg-block img');
    check(settledPhoto?.hidden && !final.querySelector('.svg-block pre').hidden, '动画结算丢失源码状态');
    check(settledPhoto === photo, '结算因新 Blob 地址重建了同源码的动画图片');
    block.querySelector('button').click();
    check(!photo.hidden && photo.offsetWidth, '动画不能切回预览');
    done('离开动画');
    const reopened = done(full).querySelector('.svg-block img');
    check(reopened && !photo.isConnected, '历史重开未恢复独立动画');
    await reopened.decode();
  } finally {
    window.matchMedia = media;
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
  }
}

function checkCards(view) {
  const head = '<article style="background:linear-gradient(110deg,#0a1621,#182234);color:#fff;padding:16px;border-radius:16px;position:fixed" onclick="window.renderCheckExecuted=true">';
  const columns = '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px"><b>已合并</b><b>评审中</b><b>可写入</b></div>';
  const chart = '<svg viewBox="0 0 260 80"><rect width="260" height="80" fill="#103041"/><path stroke="white" d="M60 40H200"/><text x="12" y="42" fill="white">主站</text></svg>';
  const tail = '<code>https://example.invalid</code><button onclick="bad()">复制链接</button>' +
    '<span style="background:url(https://render-check.invalid/img);position:absolute">报告</span></article>';
  const source = head + columns + chart + tail;
  const draft = text => show(view, assistant('running', text))[0];
  const done = text => show(view, assistant('completed', text))[0];
  for (const prefix of ['', '```html\n']) {
    const body = draft(prefix + head + columns);
    const grid = body.querySelector('.visual-card [style*="grid"]');
    check(grid && getComputedStyle(grid).display === 'grid' && grid.children.length === 3, '三栏卡片未实时排版');
    draft(prefix + source + '<script>window.bad=true');
    check(!body.querySelector('script,[onclick],iframe,fold-html') && body.querySelector('canvas'), '静态预绘越权或遗漏拓扑');
    check(!draft(prefix + head + '修订').textContent.includes('已合并'), '卡片修订遗留旧文');
  }
  const report = done(source);
  const card = report.querySelector('.visual-card');
  check(card?.style.backgroundImage.includes('linear-gradient') && !card.style.position && !card.querySelector('span').style.backgroundImage &&
    card.querySelector('canvas') && card.querySelector('.card-copy') && !card.querySelector('[onclick],svg,script'), '卡片终稿样式、复制或隔离错误');
  check(!show(view, user('completed', source))[0].querySelector('.visual-card,canvas,button,[style]'), '用户消息不能激活卡片');
  for (const kind of ['xml', '', 'image/svg+xml']) check(done('```' + kind + '\n' + chart + '\n```').querySelector('.svg-block canvas'), '缺失 SVG 别名 ' + kind);
}

async function checkSvg(view) {
  const live = text => show(view, assistant('running', text))[0];
  const done = text => show(view, assistant('completed', text))[0];
  const pixel = (canvas, x) => Array.from(canvas.getContext('2d').getImageData(x, 10, 1, 1).data).join(',');
  const header = '## 图例\n\n```svg\n';
  const start = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40">\n<g>';
  const rect = '<rect width="30" height="20" fill="#ff0000"/>';
  const circle = '<circle cx="55" cy="10" r="8" fill="blue"/>';
  const first = header + start + rect;
  const body = live(header);
  const title = body.querySelector('h2');
  for (let i = header.length + 1; i < first.length; i++) {
    live(first.slice(0, i));
    check(!body.querySelector('canvas'), '图元还未完成就创建了可见预览');
  }
  live(first);
  const canvas = body.querySelector('canvas');
  check(canvas?.offsetWidth && pixel(canvas, 10) === '255,0,0,255' && pixel(canvas, 55) === '0,0,0,0',
    'SVG 未在根元素和围栏闭合前画出首个图元');
  await unchanged(view, assistant('running', first));
  for (let i = 1; i <= circle.length; i++) live(first + circle.slice(0, i));
  check(body.querySelector('canvas') === canvas && body.querySelector('h2') === title &&
    pixel(canvas, 55) === '0,0,255,255' && pixel(canvas, 10) === '255,0,0,255', '第二个图元未追加到原画布');
  const revised = first.replace('#ff0000', '#00ff00');
  live(revised);
  const fresh = body.querySelector('canvas');
  check(fresh && !canvas.isConnected && pixel(fresh, 10) === '0,255,0,255' && pixel(fresh, 55) === '0,0,0,0',
    '修订后仍有旧图元');
  const source = revised.slice(header.length) + '\n' + circle + '</g>\n</svg>';
  const full = header + source + '\n```';
  live(full);
  const block = body.querySelector('.svg-block');
  const pre = block?.querySelector('pre');
  const toggle = block?.querySelector('button');
  check(toggle && pre.hidden && pre.querySelector('code.hljs.language-svg .hljs-attr') &&
    pre.textContent === source + '\n', '完整围栏应保留逐字高亮源码');
  toggle.click();
  check(pre.offsetHeight && !block.querySelector('canvas').offsetHeight, '未切到源码');
  toggle.click();
  check(!pre.offsetHeight && block.querySelector('canvas').offsetHeight, '未切回预览');
  live(full + '\n\n尾段');
  check(block.isConnected && body.textContent.endsWith('尾段'), '追加正文丢图或重建已完成图块');
  const settled = done(full + '\n\n尾段').innerHTML;
  show(view);
  const reopened = done(full + '\n\n尾段');
  check(reopened.innerHTML === settled && pixel(reopened.querySelector('canvas'), 55) === '0,0,255,255',
    '终稿重开结构或绘图不一致');
  check(!show(view, user('completed', full))[0].querySelector('canvas,button'), '用户代码不应变成绘图');
  const fake = '<pre data-svg="1"><code class="language-svg">&lt;svg&gt;' +
    rect.replace('<', '&lt;') + '&lt;/svg&gt;</code></pre>';
  check(!done(fake).querySelector('canvas,button'), 'HTML 冒充助手围栏');
  const tilde = full.replaceAll('```', '~~~~').replace('svg\n', 'SVG\n').replaceAll('\n', '\r\n');
  check(done(tilde).querySelector('canvas'), '波浪围栏或 CRLF 未识别');
  live(first);
  const stopped = show(view, assistant('failed', first))[0];
  check(!stopped.querySelector('canvas') && stopped.textContent.includes(rect), '中断后残留未完成图');
  for (const partial of [first, first + '\n```', full.slice(0, -3), full.replace('```svg', '````svg')]) {
    const fallback = done(partial);
    check(!fallback.querySelector('canvas,button') && fallback.querySelector('pre code')?.textContent.includes('<rect'),
      '根标签或围栏不完整时未保留源码');
  }
  const glass = header + '<svg width="120" height="80"><defs><radialGradient id="helmetGlass">' +
    '<stop stop-color="#ff0000"/><stop offset="100%" style="stop-color:#0000ff;stop-opacity:20%"/>' +
    '</radialGradient><linearGradient id="sky"><stop stop-color="red"/><stop offset="1" stop-color="blue"/>' +
    '</linearGradient></defs><ellipse cx="60" cy="40" rx="50" ry="25" fill="url(#helmetGlass)"/>';
  for (let i = header.length; i <= glass.length; i++) live(glass.slice(0, i));
  const helmet = live(glass).querySelector('canvas');
  const alpha = (x, y) => helmet.getContext('2d').getImageData(x, y, 1, 1).data[3];
  check(helmet && alpha(60,40) > 235 && alpha(100,40) < 110 && alpha(60,60) > 65 &&
    Math.abs(alpha(60,60) - alpha(100,40)) < 10, '径向渐变未在闭合前按椭圆边界绘制');
  const responsive = '```svg\n<svg viewBox="0 0 800 520" width="100%" height="auto">' +
    '<defs><clipPath id="earthClip"><circle cx="50" cy="50" r="40"/></clipPath></defs>' +
    '<g clip-path="url(#earthClip)"><rect width="100" height="100" fill="blue"/></g>';
  for (const bubble of [() => live(responsive), () => done(responsive + '</svg>\n```')]) {
    const c = bubble().querySelector('canvas');
    check(c && Math.abs(c.width / c.height - 800 / 520) < .01, '自适应 SVG 须按 viewBox 比例绘制');
    const ctx = c.getContext('2d');
    // The Blob image decoder runs independently of the frame clock.
    const deadline = performance.now() + 2000;
    while (!ctx.getImageData(50 * c.width / 800, 50 * c.height / 520, 1, 1).data[3] && performance.now() < deadline) await settle();
    check(ctx.getImageData(50 * c.width / 800, 50 * c.height / 520, 1, 1).data[2] === 255 &&
      !ctx.getImageData(0, 0, 1, 1).data[3], '自适应 SVG 裁剪内外像素不符');
  }
  const painting = glass + '<rect width="80" height="12" fill="url(#sky)"/></svg>\n```';
  const painted = done(painting).querySelector('canvas');
  check(painted && +pixel(painted, 5).split(',')[0] > 220 && +pixel(painted, 75).split(',')[2] > 220, '终稿线性渐变丢失');
  check(!done(painting.replace('id="sky"', 'id="other"')).querySelector('canvas'), '渐变跨图泄露');
  const terrain = glass.replace('<svg ', '<svg xmlns:xlink="http://www.w3.org/1999/xlink" ') +
    '<!--山脊--><title>月面</title><desc>月面路径</desc>' +
    '<path d="M20 20 C20 0 100 0 100 20 L100 40 H20 Z" fill="url(#sky)"/>';
  for (let i = glass.indexOf('<svg') + 1; i <= terrain.length; i++) live(terrain.slice(0, i));
  for (const phase of ['流式', '终稿']) {
    const image = (phase === '流式' ? live(terrain) : done(terrain + '</svg>\n```')).querySelector('canvas');
    const sample = x => image.getContext('2d').getImageData(x, 25, 1, 1).data;
    check(image && sample(24)[0] > 225 && sample(95)[2] > 225 && Math.abs(sample(60)[0] - sample(60)[2]) < 8,
      phase + '路径渐变没有按路径自身边界着色');
  }
  const artwork = header + '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 48">\n' +
    '<!-- 第一组：色带 > 定义 --><defs><linearGradient id="band" gradientTransform="rotate(0)">' +
    '<stop stop-color="red"/><stop offset="100%" stop-color="blue"/></linearGradient>' +
    '<clipPath id="cut"><rect width="32" height="20"/></clipPath>' +
    '<filter id="shift" x="-50%" width="200%"><feOffset dx="4"/></filter>' +
    '<g id="lamp"><circle r="5" style="fill:lime"/></g></defs>\n' +
    '<style>.band { fill: url(#band) } .dash { stroke: blue; stroke-width: 4; stroke-dasharray: 8 8 }</style>' +
    '<!-- 第二组：平移与裁切 --><g transform="translate(4 0)" clip-path="url(#cut)">' +
    '<path class="band" d="M0 0H40V20H0Z"/>';
  const lights = '</g>\n<!-- 第三组：灯和虚线 --><g><use xlink:href="#lamp" x="51" y="10" filter="url(#shift)"/>' +
    '<path class="dash" d="M70 10h40"/><text x="5" y="40" font-size="16"><tspan>月面</tspan></text>';
  const complexBody = live(header);
  for (let i = header.length + 1; i <= artwork.length; i++) live(artwork.slice(0, i));
  const preview = complexBody.querySelector('canvas');
  async function checkArtwork(image, complete) {
    check(image?.offsetWidth && image.width === 120 && image.height === 48, '复杂图缺失画布或视口错误');
    while (pixel(image, complete ? 55 : 6) === '0,0,0,0') await settle();
    check(+pixel(image, 6).split(',')[0] > 220 && +pixel(image, 34).split(',')[2] > 175 &&
      pixel(image, 40) === '0,0,0,0', '样式、渐变、变换或剪裁像素错误');
    if (!complete) return check(pixel(image, 55) === '0,0,0,0', '未追加的图元提前出现');
    check(pixel(image, 55) === '0,255,0,255' && pixel(image, 48) === '0,0,0,0' &&
      pixel(image, 74) === '0,0,255,255' && pixel(image, 82) === '0,0,0,0', '内部 use、滤镜或虚线丢失');
    check(image.getContext('2d').getImageData(5, 24, 40, 20).data.some(v => v), '中文文字未绘制');
  }
  await checkArtwork(preview, false);
  for (let i = 1; i <= lights.length; i++) {
    check(live(artwork + lights.slice(0, i)).querySelector('canvas') === preview, '复杂图追加时回退源码或替换了画布');
  }
  await checkArtwork(preview, true);
  const closed = artwork + lights + '</g></svg>\n```';
  const completed = live(closed).querySelector('.svg-block');
  const finalBody = done(closed);
  check(completed && finalBody.querySelector('.svg-block') === completed && completed.querySelector('pre').hidden &&
    !finalBody.querySelector('svg,img,style,use,filter'), '复杂图围栏结算时丢失节点或泄露 SVG DOM');
  await checkArtwork(completed.querySelector('canvas'), true);
  show(view);
  await checkArtwork(done(closed).querySelector('canvas'), true);
  const fold = '<details onclick="window.renderCheckExecuted=true"><summary>测试</summary>\n\n**内文**\n\n</details>';
  const panel = live(fold).querySelector('details');
  check(panel && !panel.open && panel.querySelector('strong') && !panel.hasAttribute('onclick'), '折叠块跨空行或净化错误');
  panel.querySelector('summary').click();
  const interactive = fold + '\n\n' + painting + '\n\n';
  live(interactive).querySelector('.svg-block button').click();
  live(interactive + '尾部');
  check(panel.isConnected && panel.open, '追加导致折叠块丢失');
  const settledBody = done(interactive + '尾部');
  check(settledBody.querySelector('details').open && !settledBody.querySelector('.svg-block pre').hidden, '终稿重置交互');
  const unsafe = [
    '<script>window.renderCheckExecuted=true</script>', '<foreignObject><button>伪造</button></foreignObject>',
    '<style>@import "https://render-check.invalid/css";</style>', '<g onload="window.renderCheckExecuted=true"/>',
    '<image href="https://render-check.invalid/a"/>', '<use xlink:href="file:///secret"/>',
    '<a href="javascript:alert(1)"/>', '<animate attributeName="x"/>', '<set attributeName="href"/>',
    ...['href="#x"', 'xlink:href="https://render-check.invalid/x"', 'onbegin="window.renderCheckExecuted=true"',
      'begin="x.click"', 'style="fill:red"', 'by="1"', 'values="0;360"'].map(attr => rotate.replace('/>', ` ${attr}/>`)),
    ...['0;1.1', '-1;0', 'NaN;0', '1;url(#x)', '0;1e999'].map(values =>
      `<animate attributeName="opacity" values="${values}" dur="1s"/>`),
    '<animateTransform attributeName="transform" type="scale" values="1;1 2 3" dur="1s"/>',
    rotate.replace('transform', 'href'), rotate.replace('rotate', 'matrix'), rotate.replace('360 0 0', 'NaN'),
    rotate.replace('0 0 0', '0 0'), rotate.replace('1.1s', '0s'), rotate.replace('indefinite', '-1'),
    rotate.replace('360 0 0', '1e999'), rotate.replace('/>', '><g/></animateTransform>'),
    `<animateTransform attributeName="transform" type="translate" values="${orbit};;1 0" dur="1s"/>`,
    `<animate attributeName="d" values="${poses}" dur="1s"/>`,
    ...['url(#lamp)', 'M 1 1 Q 3', 'M 1 1 L1e999 2', 'M 1 1;file:///secret', 'M 1 1;u&#114;l(https://render-check.invalid/x)'].map(value =>
      `<path d="${leg}"><animate attributeName="d" values="${leg};${value}" dur="1s"/></path>`),
    `<path d="${leg}"><animate attributeName="&#104;ref" values="${poses}" dur="1s"/></path>`,
    '<rect fill="url(https://render-check.invalid/paint)"/>', '<g style="background:url(data:text/html,x)"/>',
    '<g id="messages"/>', '<g xmlns="http://www.w3.org/1999/xhtml"/>', '<?xml-stylesheet href="x"?>',
    '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///secret">]>', '</g></g>', '<circle r="NaN"/>',
    '<use href="&#x68;ttps://render-check.invalid/a#x"/>', '<g xml:base="https://render-check.invalid/"/>',
    '<filter><feImage href="file:///secret"/></filter>', '<style>.x{fill:url(https://render-check.invalid/a)}</style>',
    '<style>.x{fill:u&#114;l(file:///secret)}</style>', String.raw`<g style="fill:u\72l(file:///secret)"/>`,
  ];
  for (const bad of unsafe) {
    live(first);
    const poisoned = first + bad;
    const rejected = live(poisoned);
    check(!rejected.querySelector('canvas') && rejected.textContent.includes(bad), '非法追加未撤下预览：' + bad);
    const result = done(poisoned + '</g></svg>\n```');
    check(result.querySelector('pre code')?.textContent.includes(bad) &&
      !result.querySelector('canvas,svg,img,button,script,style,iframe,object,embed,[id],[src],[href],[onload]'),
      '非法图未作为纯源码隔离：' + bad);
  }
  await settle();
  check(!window.renderCheckExecuted, 'SVG 触发了脚本');
  await checkMotion(live, done, header);
}

function checkHistoryLayout() {
  root.style.height = '160px';
  root.style.overflow = 'auto';
  const view = mountMessages(root);
  const selection = window.getSelection();
  try {
    // 同样的无外部字体段落，首挂与回看时滚动范围应一致。
    const rows = Array.from({ length: 511 }, (_, i) => {
      const runId = `history-${i}`;
      return [
        { ...user('completed', i === 0 ? '**回看锚点**' : '**普通消息**'), runId },
        { ...assistant('completed', '已保存的回复'), runId },
      ];
    }).flat();
    show(view, ...rows);
    const height = root.scrollHeight;
    check(root.scrollTop > 0 && Math.abs(height - root.clientHeight - root.scrollTop) <= 1,
      '长历史首挂没有跟随到底');
    check(window.find('回看锚点', true, false, true), '无法查找屏外历史消息');
    root.scrollTop = 0;
    check(root.scrollHeight === height, '回看时历史高度发生变化');
    show(view, ...rows, user('pending'), assistant('running', '活动稿'));
    check(root.scrollTop === 0 && selection.toString() === '回看锚点', '追加消息打断阅读或丢失选区');
    root.scrollTop = root.scrollHeight;
    const before = root.scrollTop;
    show(view, ...rows, user('pending'), assistant('running', '活动稿\n新增行'));
    check(root.scrollTop > before && Math.abs(root.scrollHeight - root.clientHeight - root.scrollTop) <= 1,
      '底部活动稿增高后未继续跟随');

    // H1 上限：511 轮已保存 + 当前轮。只计 RENDER 更新与同步布局，不含生成、IPC 或绘制。
    const first = root.firstElementChild, last = root.lastElementChild;
    const samples = [];
    const prefix = '活动稿\n新增行\n';
    const full = (prefix + mixed.repeat(Math.ceil(8192 / mixed.length))).slice(0, 8192);
    let reads = 0;
    const history = new Proxy(Object.freeze([...rows, user('pending')]), {
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
        return target[prop];
      },
    });
    view.update(history, assistant('running', prefix));
    reads = 0;
    for (let end = 32; end <= full.length; end += 32) {
      const snapshot = assistant('running', full.slice(0, end));
      const start = performance.now();
      view.update(history, snapshot);
      const gap = root.scrollHeight - root.scrollTop - root.clientHeight;
      samples.push(performance.now() - start);
      check(Math.abs(gap) <= 1 && first === root.firstElementChild && last === root.lastElementChild &&
        root.childElementCount === 1024, `流式更新丢失位置或重建气泡：${end}`);
    }
    check(reads === 0, '同修订更新不应重扫历史');
    const measuredRows = root.childElementCount;
    const live = last.querySelector('.md-content');
    const fences = full.split('```js\n').slice(1);
    const codes = [...live.querySelectorAll('pre code')];
    check(codes.length === fences.length && codes.every((code, i) => code.textContent === fences[i].split('```')[0]),
      '长流中开放或完成的代码块丢失、源码不符');
    view.update([...rows, user('completed'), assistant('completed', full)]);
    const html = live.innerHTML;
    view.update([]);
    check(show(view, assistant('completed', full))[0].innerHTML === html, '长流终稿与重开内容不同');
    samples.sort((a, b) => a - b);
    return { updates: samples.length, rows: measuredRows, units: full.length,
      p50: samples[Math.ceil(samples.length * .5) - 1], p95: samples[Math.ceil(samples.length * .95) - 1] };
  } finally {
    selection.removeAllRanges();
    close(view);
    root.style.height = '';
    root.style.overflow = '';
  }
}

window.runRenderChecks = async function () {
  check(typeof require === 'undefined' && typeof process === 'undefined', '页面不应拥有 Node 能力');
  let view = mountMessages(root);
  // 无标记单行保留 Marked 段落及尾换行，但首次展示不应再创建 HTML 解析模板。
  const plain = '你好 Threadfold 42，今天晴朗！😄';
  const create = Document.prototype.createElement;
  let templates = 0;
  Document.prototype.createElement = function (tag, ...args) {
    if (tag === 'template') templates++;
    return create.call(this, tag, ...args);
  };
  try {
    const [body] = show(view, user('completed', plain));
    check(body.innerHTML === `<p>${plain}</p>\n`, '普通段落结构改变');
    check(templates === 0, '无标记段落不应解析 HTML');
  } finally {
    Document.prototype.createElement = create;
  }
  for (const [text, html] of [['  abc', '<p>abc</p>\n'], ['a\nb', '<p>a<br>b</p>\n'],
    ['a &amp; b', '<p>a &amp; b</p>\n'], ['a :smile:', '<p>a 😄</p>\n']]) {
    check(show(view, user('completed', text))[0].innerHTML === html, '段落边界错误：' + text);
  }
  show(view);
  // 只统计惰性模板树，避免把页面和公式库对已挂载 DOM 的读取算进来。
  const children = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes');
  let lists = 0;
  Object.defineProperty(Node.prototype, 'childNodes', {
    ...children, get() {
      if (this.ownerDocument !== document) lists++;
      return children.get.call(this);
    },
  });
  try {
    const [body] = show(view, user('completed', '**甲**<!--略-->乙<em>丙</em>\n\n```js\nconst n = 3;\n```'));
    check(body.querySelector('p')?.textContent === '甲乙丙', '模板兄弟节点丢失或乱序');
    check(body.querySelector('pre .hljs-number')?.textContent === '3', '代码模板末尾高亮丢失');
    check(lists === 0, `惰性模板不应逐层读取实时子列表，实际 ${lists} 次`);
  } finally {
    Object.defineProperty(Node.prototype, 'childNodes', children);
  }
  show(view);
  const blank = show(view, assistant('running', ' \n\u200b'))[0];
  check(blank.querySelector('.reply-wait'), '不可见分片不能提前撤下等待提示');
  for (const source of ['<!-- only -->', '<script>window.bad = 1</script>', '\u200b', '&nbsp;']) {
    const [body] = show(view, assistant('completed', source));
    check(body.innerText.includes('没有可显示的正文') && !body.querySelector('script'), '净化后为空时应保留可见提示');
  }
  show(view);
  const question = user('pending');
  const done = user('completed');
  const final = assistant('completed', '甲乙');
  const waiting = assistant('running', '');
  const [, bubble] = show(view, question, waiting);
  const hint = bubble.querySelector('.reply-wait[role="status"]');
  check(hint?.textContent === '等待回复' && hint.getBoundingClientRect().width > 0, '首字前缺少可见的等待提示');
  await unchanged(view, question, waiting);
  for (const activity of ['等待模型回复', '服务暂不可用，准备重试', '正在思考']) {
    show(view, question, { ...waiting, activity, text: ' ' });
    check(bubble.hidden && root.querySelector('.message-activity')?.textContent === activity, '等待与状态重复');
  }
  show(view, question, { ...waiting, activity: '正在检索' });
  check(bubble.hidden && !hint.getClientRects().length && root.querySelector('.message-activity')?.textContent === '正在检索', '活动与等待提示重叠');
  check(show(view, question, waiting)[1] === bubble && !bubble.hidden && hint.isConnected, '检索结束后等待气泡丢失');
  for (const text of ['甲', '甲乙']) {
    const [prompt, reply] = show(view, question, assistant('running', text));
    check(prompt.querySelector('strong')?.textContent === '提问', '用户行应直接渲染富文本');
    check(reply === bubble && !hint.isConnected && reply.textContent === text, '首字未原位接管等待气泡');
  }
  await unchanged(view, question, assistant('running', '甲乙'));
  check(show(view, done, final)[1].textContent.trim() === '甲乙', '终稿重复或丢失');
  close(view);
  view = mountMessages(root);
  check(show(view, done, final)[1].textContent.trim() === '甲乙', '重开未还原一问一答');

  for (const [state, label] of [['cancelled', '已停止'], ['failed', '未能完成回复'], ['interrupted', '上次运行中断']]) {
    show(view, question, waiting);
    const [prompt] = show(view, user(state));
    check(prompt.closest('.message-item').textContent.includes(label), `缺少用户行状态：${state}`);
    check(!root.querySelector('.message-item.assistant'), `${state} 不应伪造回答`);
  }
  const failed = user('failed');
  const [node] = show(view, { ...failed, failure: 'OUTPUT_LIMIT' });
  const label = node.closest('.message-item').querySelector('.message-state');
  check(label.textContent.includes('输出已达上限'), '未提示模型截断');
  check(show(view, { ...failed, failure: 'HTTP_429' })[0] === node && label.textContent.includes('请求受限'), '诊断未原位更新');
  for (const [status, reason] of [[502, '网关'], [503, '不可用'], [504, '超时'], [529, '服务']]) {
    show(view, { ...failed, failure: 'HTTP_' + status });
    check(label.textContent.includes('HTTP ' + status) && label.textContent.includes(reason), '服务错误未显示状态码 ' + status);
  }
  show(view, { ...failed, failure: 'EMPTY_REPLY' });
  check(label.textContent.includes('没有返回正文'), '空正文与未发送应区分');
  for (const failure of ['INVALID_AGENT', 'INVALID_PROMPT', 'PROMPT_LIMIT', 'PROMPT_CYCLE', 'PROMPT_UNAVAILABLE']) {
    const [long] = show(view, { ...failed, text: '长消息。'.repeat(250), failure });
    const hint = long.closest('.message-item').querySelector('.message-state');
    check(hint.textContent.includes('未发送') && hint.offsetHeight > 0 &&
      hint.getBoundingClientRect().top >= long.getBoundingClientRect().bottom - 1, '未发送原因应出现在长消息下方');
  }
  show(view, { ...failed, failure: 'private-secret' });
  check(label.textContent === '未能完成回复', '未知诊断不应显示');
  const other = user('completed', '另一话题', 'local/two');
  const [first, second] = show(view, done, other);
  check(first.textContent.trim() === '提问' && second.textContent.trim() === '另一话题', '跨 scope 同 runId 串行');
  check(show(view, other)[0].textContent.trim() === '另一话题' && !first.isConnected, '移除错误的话题');
  show(view);
  check(!root.hasChildNodes(), '空快照未清空挂载点');

  const [a, b] = show(view, done, other);
  const [movedB, movedA] = show(view, other, done);
  check(a === movedA && b === movedB, '重排时气泡身份丢失');
  const history = a.querySelector('strong');
  for (const state of ['running', 'saving', 'unsaved']) {
    const [old, live] = show(view, done, assistant(state, '<em>未保存</em>'));
    check(old === a && old.querySelector('strong') === history, '历史被重新解析');
    check(live.textContent === '<em>未保存</em>' && !live.children.length, '活动稿不应解析 HTML');
  }
  const syntax = ['`$x$ :smile:`', String.raw`\(x_1\) \[y\]`, Array(70).fill('$a$').join(' ')].join('\n\n');
  const formula = show(view, done, assistant('completed', syntax))[1];
  check(formula.querySelector('code')?.textContent === '$x$ :smile:', '代码中的标记不应被替换');
  check(formula.querySelectorAll('.katex').length === 72, '合法公式被截断');
  const broken = '$a{'.repeat(2700);
  const [recovered] = show(view, assistant('completed', broken + ' $x$\n\n' + String.raw`$a{b} + \{c\}$`));
  check(recovered.textContent.startsWith(broken) && recovered.querySelectorAll('.katex').length === 2,
    '未闭合括号不能吞掉后续或其他段落中的合法公式');
  await checkMathLayout(view);
  await checkProgressive(view);
  await checkActiveBlocks(view);
  await checkSvg(view);
  checkCards(view);
  const [tasks] = show(view, user('completed', '- [x] 已读\n- [ ] 待读'));
  check(!tasks.querySelector('input') && tasks.textContent.includes('[x] 已读') &&
    tasks.textContent.includes('[ ] 待读'), '任务列表丢失完成状态或引入控件');
  const [table] = show(view, user('completed', '|名称|数量|\n|:---:|---:|\n|折页|1|'));
  check(table.querySelector('th')?.align === 'center' && table.querySelector('td:last-child')?.align === 'right',
    '表格列对齐丢失');
  const [escaped] = show(view, user('completed', '&#36;x&#36; &amp; $y$'));
  check(escaped.textContent.startsWith('$x$ & ') && escaped.querySelectorAll('.katex').length === 1 &&
    escaped.querySelector('annotation')?.textContent === 'y', '实体被当作公式分隔符或影响相邻公式');
  const macros = String.raw`$\gdef\tfisolated{Q}\tfisolated$ $\tfisolated$`;
  const isolated = show(view, done, assistant('completed', macros))[1];
  check(isolated.querySelector('.katex-html')?.textContent === 'Q', '未显示宏展开后的行内公式');
  check(isolated.textContent.includes(String.raw`$\tfisolated$`), '宏跨公式泄漏或错误原文丢失');
  const link = String.raw`$\href{https://render-check.invalid/}{x}$`;
  const denied = show(view, done, assistant('completed', link))[1];
  check(denied.querySelector('.katex') && !denied.querySelector('a, [href]'), '公式不应产生可导航链接');
  const previous = view;
  close(previous);
  view = mountMessages(root);
  const [current] = show(view, other);
  previous.update([done]);
  previous.dispose();
  check(current.isConnected && root.childElementCount === 1, '旧视图卸载后又写入新挂载点');

  // U04：只变 state，不变正文，防止增量比较跳过终稿净化与排版。
  // Split even inside VCP markers, Markdown fences, TeX, HTML and surrogate pairs.
  const stream = mixed + '\n🌊';
  let draft, firstBlock, activeCode, activeLine, stableCode, stableMath;
  const firstBreak = stream.indexOf('\n\n') + 2;
  const codeStart = stream.indexOf('```js\n') + '```js\n'.length;
  const codeEnd = stream.indexOf('\n```', codeStart) + '\n```'.length;
  const mathEnd = stream.indexOf('$$\n', codeEnd) + '$$\n'.length;
  for (let end = 1; end <= stream.length; end++) {
    const text = stream.slice(0, end);
    const body = show(view, question, assistant('running', text))[1];
    draft ??= body;
    check(body === draft && !body.querySelector('script,style,iframe,object,embed,img,[src],[href],[onerror],button,form'),
      `流式分片在第 ${end} 码元重建气泡或引入活动内容`);
    if (end < firstBreak) check(body.textContent === text && !body.children.length, '未完成段落应保留原文');
    else {
      firstBlock ??= body.querySelector('strong');
      check(firstBlock?.textContent === '粗体' && firstBlock === body.querySelector('strong'), '已完成段落未排版或被重建');
      const tail = body.querySelector('.stream-tail');
      const code = body.querySelector('pre code');
      if (end >= codeStart && end < codeEnd) {
        activeCode ??= code;
        activeLine ??= code?.firstElementChild;
        check(!tail && activeLine && activeCode === code && activeLine === code.firstElementChild &&
          code.textContent === text.slice(codeStart) && code.children.length === text.slice(codeStart).split('\n').length,
          `第 ${end} 码元开放源码、行数或节点身份不符`);
        continue;
      }
      if (end < codeStart) check(!code, '未收到完整起始行就创建围栏');
      else {
        stableCode ??= code;
        check(stableCode === code && code?.textContent === stream.slice(codeStart, codeEnd - 3) &&
          code.querySelector('.hljs-keyword') && !activeCode.isConnected, '闭合后代码重复、重建或高亮丢失');
      }
      const math = body.querySelector('.katex-display');
      if (end < mathEnd) check(!math, '未收到完整公式行就结算');
      else {
        stableMath ??= math;
        check(math && stableMath === math, '公式边界未及时结算或节点被替换');
      }
      const closed = text.indexOf('</details>');
      if (closed !== -1) check(body.querySelector('details summary')?.textContent === '摘要', '完整折叠块未及时结算');
      const boundary = Math.max(text.lastIndexOf('\n\n') + 2,
        end < codeEnd ? 0 : codeEnd + Number(end > codeEnd), end < mathEnd ? 0 : mathEnd,
        closed < 0 ? 0 : closed + (text.includes('</details>\n') ? '</details>\n' : '</details>').length);
      check(end === boundary ? !tail : tail?.textContent === text.slice(boundary), `第 ${end} 码元尾段与原文不符`);
    }
  }
  check(show(view, question, assistant('saving', mixed))[1] === draft, '保存不能重建活动稿');

  checkRich(draft);
  check(draft.textContent.endsWith('<<<[END_TOOL_REQUEST]>>>'), '修订稿尾段不匹配');
  await settle();
  const rich = assistant('completed', mixed);
  const reply = show(view, done, rich)[1];
  check(draft === reply, '活动稿未在原气泡提交');
  await settle();
  checkRich(reply);
  await unchanged(view, done, rich);
  const settledHTML = reply.innerHTML;
  close(view);
  view = mountMessages(root);
  const reopened = show(view, done, rich)[1];
  check(reopened.innerHTML === settledHTML, '流式终稿与一次性挂载不一致');
  await settle();
  checkRich(reopened);
  close(view);
  const streamLayout = checkHistoryLayout();
  await settle();
  return { status: 'PASS', boundaries: stream.length, streamLayout };
};
