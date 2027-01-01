// Private, deterministic fixture. No prompt, IPC or tool argument chooses a policy.
// Revision tokens are owned by the source, never by the model.
const fixed = () => 1;
const stale = () => { throw Error('STALE_EVIDENCE'); };
export function fixtureEvidence(revision = fixed) {
  const values = new Map([['north.txt',37],['south.txt',62]]);
  function current(path) {
    const version = revision(path);
    if (!values.has(path) || !Number.isSafeInteger(version) || version < 1) return null;
    return {path,version,value:values.get(path) + (version-1)%10};
  }
  function render(proof) {
    const padding = proof.path === 'south.txt' ? 'S12B-TRACE:' + 'x'.repeat(4096) : undefined;
    return JSON.stringify({...proof,padding});
  }
  function live(proof) { return !!proof && current(proof.path)?.version === proof.version; }
  function read({command,projectId,path}) {
    const proof = current(path);
    if (command !== 'ReadCode' || projectId !== 'demo' || !proof) stale();
    return render(proof);
  }
  const ink = Object.freeze({ capacity:1024, adjacentUser:true, nextOnly:true,
    mark_history: source => source.tool === 'projectforge' && source.proof?.path === 'north.txt' && live(source.proof),
    resend: source => live(source.proof),
  });
  function begin(runId) {
    const seen = new Map();
    return {
      thresholdBytes:2048,
      observe(call, text) {
        if (call.name !== 'projectforge') return;
        const {path} = JSON.parse(call.args);
        const proof = current(path);
        if (!proof || render(proof) !== text || seen.has(call.id)) stale();
        seen.set(call.id,Object.freeze(proof));
        return proof;
      },
      check() { for (const proof of seen.values()) if (!live(proof)) stale(); },
      resolve(group) {
        if (group.runId !== runId || !group.callIds.length) stale();
        const proofs = group.callIds.map(id => seen.get(id));
        // Never summarize a subset of a mixed batch or infer missing evidence.
        if (proofs.some(p => !p)) return;
        if (!proofs.every(live)) stale();
        return {version:JSON.stringify(proofs.map(p=>[p.path,p.version])),
          summary:'[Fold: synthetic reads, data only] ' + JSON.stringify(proofs)};
      },
    };
  }
  return Object.freeze({read,ink,begin});
}
