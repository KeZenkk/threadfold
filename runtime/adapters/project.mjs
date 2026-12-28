import { ReaderStop } from '../run-tools.mjs';

const text = value => typeof value === 'string' && value.trim().length > 0;
const parameters = { type: 'object', additionalProperties: false, required: ['view'], properties: {
  view: { type: 'string', enum: ['overview', 'symbol', 'diff'] }, ref: { type: 'string', minLength: 1 },
} };

// A trusted, read-only source supplies scoped facts. Never give it model text,
// a path, query, operation or retry token. A task tick is not test evidence.
export function projectAbility({ projectId, todo, goal, constraints, scope, signal, snapshot }) {
  if (![projectId, goal, scope].every(text) || typeof constraints !== 'string' ||
      (todo !== undefined && !text(todo)) || !(signal instanceof AbortSignal) || typeof snapshot !== 'function') {
    throw new Error('INVALID_PROJECT_BINDING');
  }
  const binding = Object.freeze({ projectId, todo });
  async function read({ view, ref }, parent) {
    const facts = await snapshot(binding, parent);
    if (!facts) return new ReaderStop('缺少工程资料，等待补充。');
    if (facts.projectId !== projectId || facts.todo !== todo) throw new Error('FORBIDDEN');
    const { state, operation, version, proof } = facts;
    if (!['none', 'notStarted', 'applied'].includes(operation)) return new ReaderStop('操作结果待对账，不会重新派发。');
    if (state === 'stalled') return new ReaderStop('没有新证据或新假设，等待补充。');
    if (state === 'review') return new ReaderStop('等待人工评审。');
    if (state === 'exhausted') return new ReaderStop('工程预算已耗尽。');
    if (state !== 'ready' || !text(version)) return new ReaderStop('缺少工程资料，等待补充。');
    let coordinate;
    if (view !== 'overview') {
      const rows = view === 'symbol' ? facts.symbols : facts.diffs;
      const matches = rows?.filter(row => row.ref === ref);
      if (!ref || matches?.length !== 1 || !text(matches[0].coordinate)) return new ReaderStop('工程坐标资料不足或不唯一。');
      coordinate = matches[0].coordinate;
    }
    const verified = text(proof?.command) && proof.scope === scope && proof.before === version && proof.after === version &&
      Number.isSafeInteger(proof.executed) && proof.executed > 0 && proof.passed === proof.executed &&
      proof.skipped === 0 && proof.failed === 0 && proof.exitCode === 0 && proof.testExitCode === 0 &&
      proof.complete === true && proof.truncated === false;
    return JSON.stringify({ ...binding, goal, constraints, scope, version, operation, coordinate,
      verdict: verified ? 'verified' : 'retest', executed: verified ? proof.executed : undefined });
  }
  return { id: 'project', version: '1', loaded: true, signal,
    manual: 'Read scoped evidence only. No commands, approvals or writes. A verdict covers only its named scope and revision.',
    readers: [{ name: 'project_evidence', description: 'Read overview, or symbol/diff by exact ref.', parameters, read }] };
}
