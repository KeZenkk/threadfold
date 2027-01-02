import { wireEstimate } from './context.mjs';
import { createHash } from 'node:crypto';
export const guide =
  '长任务用 start 和 next 开始持续心流。有效工作自动续接，改变计划用 continue 与 next；delay 为整数秒（至少 2 秒，可填 600 或更长，客户端需保持运行）。插话优先，未改计划将保留预约。等待用户用 wait；完成用 complete。暂停由用户恢复。';
export function adaptive(tool) {
  const seen = new WeakSet();
  return {
    wire: tool ? { retry: tool.retry, failure: tool.failure } : undefined,

    batch(group, proof) {
      if (seen.has(group)) return;
      seen.add(group);
      tool?.success?.();
      if (!tool) return;
      for (const [i, c] of (group.calls ?? []).entries()) {
        const name = c.hostName ?? c.name,
          row = group.results?.[i];
        if (!row || ['flow_plan', 'vability', 'ask_user'].includes(name)) continue;
        if (proof?.(c.id)?.state === 'unknown') {
          tool?.unsafe?.();
          continue;
        }
        if (row.isError) continue;
        const fingerprint = createHash('sha256')
          .update(JSON.stringify([name, c.args, row.content]))
          .digest('hex');
        tool?.progress?.(fingerprint);
      }
    },
    project: (body, limit, cuts) => projectStatus(body, limit, cuts, tool?.status?.()),
  };
}

// Only scheduler state. Never interpolate model-controlled plans or tool text.
function projectStatus(body, limit, cuts, status) {
  if (!status) return body;
  const notes = [];
  const label = status.paused
    ? '用户或保护机制已暂停续接，勿自行恢复'
    : status.waiting
      ? '等待用户，不主动催促'
      : status.kind === 'chat'
        ? '用户插话，未改变计划则保留原预约'
        : status.kind === 'wake'
          ? '定时唤醒'
          : '活动进行中';
  notes.push(
    `心流：${label}，已续接 ${status.count} 次。${status.interrupted ? '先处理用户的新消息。' : ''}${status.action === 'complete' ? '已申请结束。' : status.action === 'wait' ? '已申请等待。' : status.paused ? '' : '完成用 complete，需要用户时用 wait。'}`,
  );
  const data = JSON.parse(body),
    text = '\n\n[本次运行状态] ' + notes.join(' ');
  if (typeof data.instructions === 'string') data.instructions += text;
  else {
    const head = (data.messages ?? data.input)?.[0];
    if (!['system', 'developer'].includes(head?.role)) return body;
    if (typeof head.content === 'string') head.content += text;
    else if (Array.isArray(head.content) && typeof head.content.at(-1)?.text === 'string')
      head.content.at(-1).text += text;
    else return body;
  }
  const wire = JSON.stringify(data);
  if (wireEstimate(wire) > limit) {
    cuts?.push({ source: 'optional', reason: 'CONTEXT_LIMIT', bytes: Buffer.byteLength(text) });
    return body;
  }
  return wire;
}
