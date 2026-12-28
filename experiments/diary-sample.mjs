import { randomUUID } from 'node:crypto';

// Contract demo only. One private, in-memory notebook per host grant.
// Never register writes as Readers. No paths, secrets or real VCP writes.
export function sampleBook(author, clock) {
  const notes = new Map();
  let active = true;
  function save(old, content, tags) {
    if (!active) throw Error('REVOKED');
    if (typeof content !== 'string' || !content.trim() || /^\s*tag:/im.test(content) || /file:\/\//i.test(content)) throw Error('INVALID_BODY');
    if (!Array.isArray(tags) || !tags.length || tags.some(t => typeof t !== 'string' || !t.trim() || /[,，\r\n]/.test(t))) throw Error('INVALID_TAGS');
    const ordered = [...new Set([...(old?.tags ?? []), ...tags.map(t => t.trim())])];
    const { date, time } = clock();
    const body = `${old?.body ?? `[${date}] - ${author}`}\n[${old ? date + ' ' : ''}${time}] ${content.trim()}`;
    const id = old?.id ?? randomUUID();
    const revision = (old?.revision ?? 0) + 1;
    notes.set(id, { id, revision, body, tags: ordered });
    return { id, revision };
  }
  return {
    diary_create({ content, tags }) { return save(null, content, tags); },
    diary_update({ id, revision, content, tags }) {
      if (!active) throw Error('REVOKED');
      const old = notes.get(id);
      if (!old || old.revision !== revision) throw Error('CONFLICT');
      return save(old, content, tags);
    },
    preview(id) {
      if (!active) throw Error('REVOKED');
      const note = notes.get(id);
      if (!note) throw Error('NOT_FOUND');
      return `${note.body}\nTag: ${note.tags.join(', ')}`;
    },
    revoke() { active = false; notes.clear(); }
  };
}
