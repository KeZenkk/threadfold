export function mountFlow(current) {
  const anchor = document.getElementById('contextPressureBtn');
  const invoke = (window.chatAPI || window.electronAPI)?.foldFlowControl;
  if (!anchor || !invoke || document.getElementById('foldFlowBtn')) return;
  const b = document.createElement('button');
  b.id = 'foldFlowBtn';
  b.type = 'button';
  b.className = 'chat-workspace-button';
  b.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 12h5l3-8 4 16 3-8h5"/></svg>';
  const bar = document.createElement('span');
  bar.id = 'foldFlowControls';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', '心流控制');
  const label = document.createElement('span');
  label.setAttribute('aria-live', 'polite');
  label.style.cssText = 'max-width:12em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  bar.append(label);
  bar.style.cssText =
    'display:none;align-items:center;gap:5px;flex-wrap:wrap;font-size:12px;color:var(--primary-text);background:var(--secondary-bg);padding:3px 6px;border:1px solid var(--border-color);border-radius:8px;';
  function button(id) {
    const x = document.createElement('button');
    x.id = id;
    x.type = 'button';
    x.style.cssText =
      'font-size:12px;cursor:pointer;background:var(--panel-bg);color:var(--primary-text);border:1px solid var(--border-color);border-radius:6px;padding:3px 6px;white-space:nowrap';
    bar.append(x);
    return x;
  }
  const pause = button('foldFlowPause'),
    stop = button('foldFlowStop');
  stop.textContent = '停止心流';
  stop.title = '取消后续调度，不撤销已执行操作，不中断当前生成';
  b.hidden = true;
  anchor.before(b, bar);
  let shown = '',
    busy = false,
    disposed = false,
    state,
    queued;
  const key = () => JSON.stringify(current());
  function hide() {
    b.hidden = true;
    bar.style.display = 'none';
    shown = '';
    state = null;
  }
  function render(s) {
    const active = ['running', 'scheduled', 'yielding', 'waiting', 'paused', 'pausing'].includes(s.state);
    const reason = {
      network: '连续 5 次网络异常',
      auth: '鉴权失败',
      rate: '服务限流',
      reconcile: '先核对写入结果',
      admission: '未确认接入',
      failed: '请求失败',
      interrupted: '插话未完成',
    }[s.reason];
    const time = s.wakeAt == null ? '' : new Date(s.wakeAt).toLocaleString();
    const text = {
      ready: '心流工具可用，未启动持续活动，单击关闭',
      off: '单击开启手动心流，Shift+单击开启智能心流（可能消耗额度）',
      auto: '智能心流就绪，单击关闭',
      armed: '手动心流就绪，单击取消',
      running: '心流中',
      yielding: '插话中',
      scheduled: '预约 ' + time,
      waiting: '等待用户',
      paused: reason || '已暂停',
      pausing: '本轮结束后暂停',
    }[s.state];
    if (!text) throw Error('FLOW_STATE');
    state = s;
    b.hidden = false;
    b.title = active ? text + ' · 单击停止心流，Alt+单击暂停或恢复' : text;
    b.setAttribute('aria-label', b.title);
    b.setAttribute('aria-pressed', String(s.state !== 'off'));
    b.style.color = s.state === 'off' ? '' : 'var(--highlight-text,#16b394)';
    bar.style.display = active ? 'inline-flex' : 'none';
    const title =
      text +
      ' · 已续接 ' +
      (s.count ?? 0) +
      ' 次 · 连续异常 ' +
      (s.errors ?? 0) +
      '/5' +
      (s.state !== 'scheduled' && time ? ' · 原预约 ' + time : '');
    if (label.textContent !== text) label.textContent = text;
    label.title = title;
    bar.title = title;
    pause.textContent =
      s.state === 'pausing'
        ? '撤销暂停'
        : s.paused
          ? '恢复心流'
          : s.state === 'scheduled'
            ? '暂停预约'
            : s.state === 'running'
              ? '本轮结束后暂停'
              : '暂停心流';
    pause.title = s.reason === 'reconcile' ? '恢复后先只读核对写入状态' : pause.textContent;
  }
  async function sync(action = 'inspect') {
    const ids = current(),
      target = JSON.stringify(ids);
    if (target !== shown || !ids) {
      hide();
      if (!ids || action !== 'inspect') return;
    }
    if (disposed) return;
    if (busy) {
      if (action !== 'inspect' && queued?.action !== 'stop') queued = { target, action };
      return;
    }
    busy = true;
    try {
      if (action !== 'inspect') await invoke(...ids, action);
      if (disposed || target !== key()) return;
      const s = await invoke(...ids, 'inspect');
      if (!disposed && target === key()) {
        render(s);
        shown = target;
      }
    } catch {
      if (target === key()) {
        hide();
        if (action !== 'inspect') window.alert('操作未确认，请核对话题状态。');
      }
    } finally {
      busy = false;
      const next = queued;
      queued = null;
      if (next && next.target === key()) void sync(next.action);
    }
  }
  const toggle = () => sync(state?.paused ? 'resume' : 'pause');
  pause.addEventListener('click', toggle);
  stop.addEventListener('click', () => sync('stop'));
  b.addEventListener('click', (e) => {
    if (e.altKey && bar.style.display !== 'none') return toggle();
    return sync(state?.state === 'off' ? (e.shiftKey ? 'auto' : 'arm') : 'stop');
  });
  const visible = () => {
    if (!document.hidden) sync();
  };
  document.addEventListener('visibilitychange', visible);
  const timer = setInterval(visible, 1200);
  sync();
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    },
    { once: true },
  );
}
