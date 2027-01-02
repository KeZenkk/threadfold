import { openPilotPort } from './session-port.mjs';
import { topic as legacyTopic } from './owner.mjs';

const denied = () => ({ success: false, error: 'PILOT_DENIED' });
export function mainFrameGuard(getWindow,url) {
  return event=>{
    const wc=getWindow()?.webContents;
    return !!wc && !wc.isDestroyed() && wc===event?.sender && event.senderFrame===wc.mainFrame &&
      wc.getURL()===url && event.senderFrame?.url===url;
  };
}
export async function openNativeHost({ root, port, getWindow, url, composerDraftStore, continuity, sampleTools, binding, changed, settings, prefixPin, product, flowForTopic }) {
  const topic=binding ? Object.freeze({...binding}) : legacyTopic;
  const p = await openPilotPort(root, port, {continuity, sampleTools, binding, changed, settings, prefixPin, flowForTopic, compact:!!product, daily:product?.daily===true, desktop:product?.desktop===true});
  const classify=p.classify;
  const trusted = mainFrameGuard(getWindow,url);
  const reserved = id => String(id).toLowerCase().replace(/[. ]+$/, '') === topic.topicId.toLowerCase();
  function owned(scope) {
    if (!reserved(scope?.topicId)) return false;
    if (scope.topicId !== topic.topicId || scope.itemId !== topic.ownerId || scope.itemType !== 'agent') throw Error('DENIED');
    return true;
  }
  async function verifyDraft(event, receipt) {
    if (!trusted(event) || classify(receipt.topic) !== 'pilot' || !Array.isArray(receipt.ids) || !receipt.ids.length) return false;
    const rows = await p.command('waiting',{topic});
    const available = new Set(rows.waiting?.filter(e=>e.state==='returned').map(e=>e.id));
    return trusted(event) && receipt.ids.every(id=>available.has(id));
  }
  async function route(event, name, body, original) {
    if (!trusted(event)) return denied();
    switch (classify(body?.topic)) {
      case 'original': return original(name, body);
      case 'pilot': {
        if (name !== 'confirm-returned') return p.command(name, body);
        if (!Array.isArray(body.ids) || !body.ids.every(id => composerDraftStore?.didPersistReturn(id)) ||
            !await verifyDraft(event,{topic,ids:body.ids})) return denied();
        const result = await p.command(name, body);
        if (result.success) composerDraftStore.forgetReturns(body.ids);
        return result;
      }
      default: return denied();
    }
  }
  async function view(event, key, ack) {
    if (!trusted(event)) return denied();
    if (p.closed) return { success: true, closed: true };
    if (key === undefined) return { success: true, pilot: p.subscribe() };
    try {
      const frame = await p.pull(key, ack);
      if (!trusted(event)) return denied();
      // Crash or reload after persisted draft but before confirm-returned.
      for (const row of frame?.queues ?? []) {
        const ids = row.returned.filter(e=>composerDraftStore?.didPersistReturn(e.id)).map(e=>e.id);
        if (!ids.length) continue;
        const receipt = await p.command('confirm-returned',{topic,ids});
        if (!receipt.success) return denied();
        composerDraftStore.forgetReturns(ids);
        row.returned = row.returned.filter(e=>!ids.includes(e.id));
      }
      return trusted(event) ? { success: true, frame } : denied();
    } catch (error) {
      if (error.message !== 'STALE_VIEW') throw error;
      return p.closed ? { success: true, closed: true } : denied();
    }
  }
  return { topic, deliver:p.deliver, registerFile:p.registerFile, classify, trusted, reserved, owned, route, view, verifyDraft, activityChanged:p.activityChanged, isBusy:()=>p.busy, attachFinish:p.attachFinish, revokeContinuity:p.revokeContinuity, readRows:p.readRows, replaceRows:p.replaceRows, drain:p.drain,
    isReplying: (id, except) => id === topic.ownerId && !!p.active && p.active !== except,
    get reclaimable() { return p.reclaimable && !p.busy && !p.unsaved; },
    get unsaved() { return p.unsaved; },
    get busy() { return p.busy; },
    get active() { return p.active; } };
}
