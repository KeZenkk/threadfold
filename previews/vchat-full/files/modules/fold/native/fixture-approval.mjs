import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';

const invalid = () => { throw Error('INVALID_FIXTURE_REVIEW'); };
export function reviewTimeout(raw) {
  if (raw === undefined) return;
  if (typeof raw !== 'string' || !/^[1-9]\d{1,4}$/.test(raw) || Number(raw)>20000) invalid();
  return Number(raw);
}

// No command dispatch here. The only effect is producing an in-memory preview.
// No durable approval, request token in history, or retry after restart.
export function createReview(scope, ms, changed, now = () => performance.now()) {
  let pending;
  function decide(ticket, decision) {
    const p=pending;
    if (!p || !['approve','deny'].includes(decision) || !isDeepStrictEqual(ticket,p.ticket)) return false;
    if (now()>=p.deadline) { p.finish('expired'); return false; }
    p.finish(decision);
    return true;
  }
  async function preview(args, signal, callId, runId, profile, dispatch) {
    signal.throwIfAborted();
    if (pending || !callId || !runId) invalid();
    const ticket=Object.freeze({...scope,runId,callId,tool:'demo_write',nonce:randomUUID(),
      args:Object.freeze({...args}),expiresAt:Date.now()+ms});
    const deadline=now()+ms;
    const result=Promise.withResolvers();
    const timer=setTimeout(()=>finish('expired'),ms);
    const abort=()=>finish('cancelled');
    function finish(outcome) {
      if (pending?.ticket!==ticket) return;
      pending=undefined;
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      result.resolve(outcome);
      changed();
    }
    pending={ticket,deadline,finish};
    signal.addEventListener('abort',abort,{once:true});
    changed();
    const decision=await result.promise;
    signal.throwIfAborted();
    if (decision==='deny') return '{"outcome":"denied"}';
    if (decision==='expired') return '{"outcome":"expired"}';
    if (decision!=='approve') invalid();
    await profile.checkAbility();
    signal.throwIfAborted();
    profile.authorize(`${profile.config.baseUrl}/chat/completions`);
    if (now()>=deadline) return '{"outcome":"expired"}';
    if (!isDeepStrictEqual(args,ticket.args)) invalid();
    if(dispatch) {
      try { return await dispatch(ticket.args,()=>now()<deadline); }
      catch(error) { if(error.message==='REVIEW_EXPIRED') return '{"outcome":"expired"}'; throw error; }
    }
    return JSON.stringify({outcome:'simulated',preview:ticket.args});
  }
  return {decide,preview,get ticket(){return pending?.ticket;}};
}
