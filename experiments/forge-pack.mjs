import { projectAbility } from '../runtime/adapters/project.mjs';
import { ReaderStop } from '../runtime/run-tools.mjs';
import { links } from './forge-links.mjs';

// Only trusted, small synthetic fixtures. Never pass model input to snapshot().
export function forgePack(options, { version, files, targets }) {
  const gate = projectAbility(options).readers[0];
  const sources = new Map(files);
  const refs = new Map([...targets].map(([ref, { path, name }]) => [ref, { path, name }]));
  const parameters = { type: 'object', additionalProperties: false, required: ['ref', 'view'], properties: {
    ref: { type: 'string', enum: [...refs.keys()] }, view: { type: 'string', enum: ['links', 'missing'] },
  } };
  async function read({ ref, view }, signal) {
    const check = () => { options.signal.throwIfAborted(); signal.throwIfAborted(); };
    check();
    if (!refs.has(ref) || !['links', 'missing'].includes(view)) return new ReaderStop('Unknown target or view');
    const evidence = await gate.read({ view: 'symbol', ref }, signal);
    check();
    if (evidence instanceof ReaderStop) return evidence;
    const { path, name } = refs.get(ref);
    const meta = JSON.parse(evidence);
    if (meta.version !== version) return new ReaderStop('Stale snapshot');
    const result = links(sources, path, name);
    const def = result.definition;
    if (!def || meta.coordinate !== `${path}:${def.line}`) return new ReaderStop('Coordinate mismatch');
    if (view === 'links') return JSON.stringify({ version, ...result });
    const required = def.destructured?.filter(key => !def.defaults?.includes(key));
    const candidates = [], unknown = [];
    for (const { file, line, supplied } of result.calls) {
      if (!required || !supplied) { unknown.push({ file, line }); continue; }
      const missing = required.filter(key => !supplied.includes(key));
      if (missing.length) candidates.push({ file, line, missing });
    }
    return JSON.stringify({ version, scope: result.scope, skipped: result.skipped, total: result.calls.length, candidates, unknown });
  }
  return { id: 'forge', version: '1', loaded: false, signal: options.signal,
    manual: 'Use links for direct callers or missing for possible omitted keys. Unknown and skipped are not clean results.',
    readers: [{ name: 'forge_query', description: 'Analyze direct JS callers by authorized reference.', parameters, read }] };
}
