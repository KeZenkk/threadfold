import { join } from 'node:path';
import { channel } from 'node:diagnostics_channel';

import finishService from '../../services/chatReplyFinish.js';
import ledgerService from '../../services/replyEffectsLedger.js';
import titles from '../../services/topicAutoTitle.js';
import titleInput from '../../shared/topicTitleInput.js';
import titleSaver from '../../services/agentTopicTitle.js';
import notifications from '../../services/desktopTaskNotification.js';
import trajectory from '../../modelTrajectory.js';
import {topic as legacyTopic,sameTopic} from './owner.mjs';
const diagnostics = channel('vchat.fold.fixture.finish');


// Separate ledger namespace: a Rust reset MUST NOT settle an active Pi run.
// The pilot uses no desktop notification service and no flowlock dispatcher.
export async function installPilotFinish(options) {
  if (options.host.setInitializer) {
    options.host.setInitializer((host,dir)=>installOne({...options,host,dir,router:options.host}));
    return;
  }
  return installOne(options);
}
async function installOne({host,router,dataRoot,dir,agentConfigManager,recorder,viewing,
  titleEnabled=false,send,flowForTopic,logger=console,observe=event=>diagnostics.publish(event)}) {
  const topic=host.topic ?? legacyTopic;
  const {ownerId:agentId,topicId}=topic;
  const key=trajectory.sessionKeyFromContext({agentId,topicId});
  const same=value=>sameTopic(value,topic);
  const ledger = ledgerService.createReplyEffectsLedger({file:join(dir ?? join(dataRoot,'fold-s12'),'effects.json'),logger});
  const saveTitle = titleSaver.createAgentTopicTitleSaver({agentConfigManager});
  const readAgent = () => agentConfigManager.readAgentConfig(agentId);
  const active = () => same(viewing());
  const report = (label,error) => logger.error('[Fold finish]',label,error?.code ?? 'ERROR');
  const life = new AbortController();
  const trace = new Map();
  let recovering=true, titleBusy=false, onFrame, onFinished;
  const subscription = {
    onFrame(f) { onFrame=f; return ()=>{onFrame=null;}; },
    onFinished(f) { onFinished=f; return ()=>{onFinished=null;}; },
  };
  const notify = notifications.createReplyOutcomeNotifier({
    service:{notify({messageId,status,isActiveTopic}) {
      if (!isActiveTopic && !active()) observe({type:'notice',id:messageId,status});
      return {sent:false,reason:'fixture'};
    }},
  });
  async function markUnread(outcome) {
    if (outcome.phase!=='completed' || active()) return;
    let changed=false;
    await agentConfigManager.updateAgentConfig(agentId,config=>{
      const item=config.topics?.find(t=>t.id===topicId);
      if (!item || item.unread || active()) return config;
      changed=true;
      return {...config,topics:config.topics.map(t=>t===item?{...t,unread:true,unreadSource:'auto'}:t)};
    });
    if (changed) observe({type:'unread',id:outcome.id});
  }
  const engine=host.attachFinish(({readRows,isClosing,savedAnswer,titleSource,stats,modelId})=>{
    async function attempt(target) {
      if (recovering || !titleEnabled || titleBusy || life.signal.aborted || target.agentId!==agentId || target.topicId!==topicId) return;
      titleBusy=true;
      try {
        const config=await readAgent();
        const item=config?.topics?.find(t=>t.id===topicId);
        if (!item || !titleInput.isUntitled(item.name,'agent')) return;
        const source=titleSource();
        if (!source || source.rows.length!==4 || !source.valid()) return;
        const text=titles.buildSummaryContent(source.rows,config.name || 'AI','用户');
        const signal=AbortSignal.any([life.signal,AbortSignal.timeout(5000)]);
        const title=titles.cleanTitle(await source.generate(text,signal));
        if (!title || signal.aborted || !source.valid()) return;
        const saved=await saveTitle(agentId,topicId,title,{onlyIfDefault:true,
          stillValid:()=>!signal.aborted && source.valid()});
        if (saved.success) observe({type:'title',id:source.rows.at(-1).id});
        else if (!saved.skipped) throw Error('TITLE_SAVE');
      } finally { titleBusy=false; }
    }
    const flowErrors=new Map();
    const finish=finishService.createChatReplyFinish({
      core:subscription,ledger,notify: payload => recovering ? undefined : notify(payload),logger,
      autoTitle:{attempt},flowlock:{settle:async()=>{}},
      readHistory:async target=>same(target)?readRows():[],
      async send(name,outcome) {
        if (!same(outcome.topic)) return;
        if (!recovering) {
          try { if (!life.signal.aborted && !isClosing() && !router?.draining) flowForTopic?.(topic)?.settle(outcome.id,outcome.phase,flowErrors.get(outcome.id));flowErrors.delete(outcome.id); } catch(error) { report('flow settlement',error); }
          try { await markUnread(outcome); } catch(error) { report('unread',error); }
        }
        observe({type:'finished',id:outcome.id,phase:outcome.phase});
        // The view owns text and cards. Global refresh needs only identity and counters.
        // Quit cancels a waiting review. Its terminal notification must not
        // trigger a second read through the already draining topic router.
        const count=router?.draining || isClosing() ? readRows().length : undefined;
        send(name,{id:outcome.id,topic,phase:outcome.phase,pressure:outcome.pressure,fold:true,foldCount:count});
      },
    });
    function accept(event) {
      const id=event.runId;
      if (event.type==='started') {
        if (trace.has(id) || ledger.isDone(id)) return;
        onFrame({turns:[{id,topic,phase:'streaming'}]});
        // A single logical trajectory per answer. No messages, raw tool frames or prompts.
        try {
          const hops=[], retries=[];
          const call=recorder.begin({sessionKey:key,requestId:id,model:modelId(),
            source:trajectory.sourceFromContext({agentId,topicId}),params:{fold:true,hops,retries},messages:[]});
          trace.set(id,{call,hops,retries});
        } catch(error) { report('begin trajectory',error); }
        return;
      }
      if (event.type!=='settled' || ledger.isDone(id)) return;
      const phase=event.retracted?'retracted':event.status;
      if(!recovering && phase==='failed' && event.failure && flowForTopic)flowErrors.set(id,event.failure);
      const meter=stats(id), total=meter?.total, last=meter?.last;
      const {call,hops,retries}=trace.get(id) ?? {};
      if(event.retryLog) retries?.push(...event.retryLog);trace.delete(id);
      if (meter?.hops) hops?.push(...meter.hops);
      if (call) {
        try {
          if (total?.input!=null && total.output!=null) call.chunk({usage:{prompt_tokens:total.input,
            completion_tokens:total.output,...(total.cacheRead==null?{}:{prompt_tokens_details:{cached_tokens:total.cacheRead}})}});
          call.finish({aborted:phase==='cancelled'||phase==='retracted',
            error:phase==='failed'?{name:'Error',message:event.failure ?? 'FOLD_FAILED'}:null});
        } catch(error) { report('trajectory',error); }
      }
      finish.setViewing(viewing());
      const message=savedAnswer(id);
      const pressure=last?.input==null?null:{usage:{inputTokens:last.input,outputTokens:last.output}};
      onFinished({id,topic,phase,message,pressure,error:phase==='failed'?'FOLD_FAILED':null});
    }
    return { accept, idle:finish.idle, async close() {
      life.abort();await finish.idle();await ledger.flush();
      await recorder.list(key,{limit:1});finish.dispose();
    }};
  });
  onFrame({reset:true,turns:[]});
  await engine.idle();
  recovering=false;
  return engine;
}
