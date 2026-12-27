import { mountMessages } from '../desktop/vchat/render/index.mjs';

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
    check(last.querySelector('.md-content').textContent === full, '长流正文丢失');
    samples.sort((a, b) => a - b);
    return { updates: samples.length, rows: root.childElementCount, units: full.length,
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
  const question = user('pending');
  const done = user('completed');
  const final = assistant('completed', '甲乙');
  for (const text of ['甲', '甲乙']) {
    const [prompt, reply] = show(view, question, assistant('running', text));
    check(prompt.querySelector('strong')?.textContent === '提问', '用户行应直接渲染富文本');
    check(reply.textContent === text, '活动稿未按同键替换');
  }
  await unchanged(view, question, assistant('running', '甲乙'));
  check(show(view, done, final)[1].textContent.trim() === '甲乙', '终稿重复或丢失');
  close(view);
  view = mountMessages(root);
  check(show(view, done, final)[1].textContent.trim() === '甲乙', '重开未还原一问一答');

  for (const [state, label] of [['cancelled', '已停止'], ['failed', '未能完成回复'], ['interrupted', '上次运行中断']]) {
    const [prompt] = show(view, user(state));
    check(prompt.closest('.message-item').textContent.includes(label), `缺少用户行状态：${state}`);
    check(!root.querySelector('.message-item.assistant'), `${state} 不应伪造回答`);
  }
  const failed = user('failed');
  const [node] = show(view, { ...failed, failure: 'OUTPUT_LIMIT' });
  const label = node.closest('.message-item').querySelector('.message-state');
  check(label.textContent.includes('输出已达上限'), '未提示模型截断');
  check(show(view, { ...failed, failure: 'HTTP_429' })[0] === node && label.textContent.includes('请求受限'), '诊断未原位更新');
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
  let draft;
  for (let end = 1; end <= stream.length; end++) {
    const text = stream.slice(0, end);
    const body = show(view, question, assistant('running', text))[1];
    draft ??= body;
    check(body === draft && !body.childElementCount && body.textContent === text,
      `流式分片在第 ${end} 码元丢失、重复或提前解析`);
  }
  check(show(view, question, assistant('saving', mixed))[1] === draft, '保存不能重建活动稿');

  check(draft.textContent === mixed && !draft.childElementCount, '活动稿必须是完整纯文本');
  await settle();
  const rich = assistant('completed', mixed);
  const reply = show(view, done, rich)[1];
  check(draft === reply, '活动稿未在原气泡提交');
  await settle();
  checkRich(reply);
  await unchanged(view, done, rich);
  close(view);
  view = mountMessages(root);
  const reopened = show(view, done, rich)[1];
  await settle();
  checkRich(reopened);
  close(view);
  const streamLayout = checkHistoryLayout();
  await settle();
  return { status: 'PASS', boundaries: stream.length, streamLayout };
};
