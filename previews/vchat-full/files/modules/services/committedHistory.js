'use strict';
const path = require('node:path');
const { createHash } = require('node:crypto');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const scope = t => ({ itemType:t.ownerType, itemId:t.ownerId, topicId:t.topicId });
const count = (v, fallback, max, min = 1) => v == null ? fallback : Number.isSafeInteger(v) ? Math.min(max,Math.max(min,v)) : fail('INVALID_LIMIT');
const digest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const fold = s => String(s).toLowerCase();

// Overlay at the shared CDS client boundary. No mirror files, no model access,
// no Rust writes, no watcher. Only the native main process holds this reference.
function createCommittedHistory(host, root) {
    if (!host?.pilotTopics || !host.inspectRows) return null;
    const topics = () => host.pilotTopics();
    const owned = t => host.classify(t)==='pilot';
    const collision = (t,list=topics()) => list.some(p=>fold(p.ownerId)===fold(t?.ownerId) && fold(p.topicId)===fold(t?.topicId));
    function check(t) {
        if (owned(t)) return true;
        if (collision(t) || host.classify(t)!=='original') fail('UNKNOWN_HISTORY_OWNER');
        return false;
    }
    function assertLegacyPath(file) {
        const parts=path.relative(path.resolve(root,'UserData'),path.resolve(file)).split(path.sep);
        if (parts.length!==4 || fold(parts[1])!=='topics' || fold(parts[3])!=='history.json' || parts[0]==='..' ||
            collision({ownerId:parts[0].replace(/[. ]+$/,''),topicId:parts[2].replace(/[. ]+$/,'')})) fail('FOLD_OWNED');
    }
    async function snapshot(t) {
        if (!check(t)) fail('NOT_FOLD');
        const generation=host.generation(t);
        const rows=await host.inspectRows(scope(t));
        if (host.draining || host.generation(t)!==generation || !owned(t)) fail('FOLD_INDEX_CHANGED');
        return {rows, revision:digest(rows)};
    }
    async function search(req, original, memories=false) {
        const matches=()=>topics().filter(t=>fold(t.ownerId)===fold(req.ownerId));
        const list=matches();
        if (!list.length) return original();
        if (req.ownerType!=='agent'||list.some(t=>t.ownerId!==req.ownerId)) fail('UNKNOWN_HISTORY_OWNER');
        const query=typeof req.query==='string' && req.query.trim().toLowerCase();
        if (!query || query.length>4096) fail('INVALID_QUERY');
        const exact=!memories && req.topicId;
        const omit=memories ? req.excludeCurrentTopic&&req.currentTopicId : req.excludeTopicId;
        const limit=count(memories?req.resultLimit:req.limit,20,500);
        const allowed=list.filter(t=>(!exact||t.topicId===exact)&&t.topicId!==omit);
        if(exact && collision({...req,topicId:exact},list) && !owned(req)) fail('UNKNOWN_HISTORY_OWNER');
        const versions=allowed.map(t=>host.generation(t));
        const old=exact && owned(req) ? {} : await original();
        const values=[];
        for(const t of allowed) {
            if(values.length>=limit) break;
            const {rows}=await snapshot(t);
            const view=(row,i)=>({ ...t,rowId:null,msgId:row.id,ordinal:i,role:row.role,speakerName:row.name??null,
                speakerAgentId:row.agentId??null,contentRaw:row.content,contentText:row.content,timestamp:row.timestamp??null,metadata:{} });
            for(let i=0;i<rows.length && values.length<limit;i++) {
                if(typeof rows[i].content!=='string'||!rows[i].content.toLowerCase().includes(query))continue;
                if(!memories) values.push({score:1,message:view(rows[i],i)});
                else {
                    const lo=Math.max(0,i-count(req.windowBefore,2,100,0));
                    const hi=Math.min(rows.length-1,i+count(req.windowAfter,2,100,0));
                    values.push({...t,topicName:null,startOrdinal:lo,endOrdinal:hi,score:1,
                        messages:rows.slice(lo,hi+1).map((r,j)=>view(r,lo+j))});
                    i=hi;
                }
            }
        }
        if(host.draining || list.length!==matches().length || allowed.some((t,i)=>host.generation(t)!==versions[i]))fail('FOLD_INDEX_CHANGED');
        const key=memories?'windows':'hits';
        for (const v of old[key]??[]) {
            const m=memories?v:v.message;
            if (values.length<limit && m?.ownerId===req.ownerId && m.ownerType===req.ownerType && (!exact||m.topicId===exact) && m.topicId!==omit && host.classify(m)==='original' && !collision(m,list)) values.push(v);
        }
        // Do not return a stale preformatted string supplied by the legacy index.
        if (!memories) return {hits:values,degraded:!!old.degraded,projection:'committed-literal'};
        const windows=[];let remaining=count(req.maxChars,12000,1000000);
        for(const w of values){const cost=JSON.stringify(w).length;if(cost<=remaining){windows.push(w);remaining-=cost;}}
        return {windows,formattedResult:'',degraded:!!old.degraded,projection:'committed-literal'};
    }
    const versions=new Map(), pending=new Map();
    async function project(topic,known) {
        const key=JSON.stringify([topic.ownerType,topic.ownerId,topic.topicId]);
        const generation=host.generation(topic);
        const current=pending.get(key);
        if(current && current.generation===generation && current.known===known) return current.promise;
        const previous=versions.get(key);
        const reuse=previous && previous.digest===known && previous.generation===generation;
        const probe={previous:reuse ? previous.source : null, unchanged:Symbol()};
        const job={generation,known};
        job.promise=(async()=>{
            const rows=await host.inspectRows(scope(topic),false,probe);
            if(host.draining || host.generation(topic)!==generation || !owned(topic)) fail('FOLD_INDEX_CHANGED');
            if(reuse && rows===probe.unchanged) return {digest:known};
            const normalized=rows.map(m=>m.timestamp==null?{...m,timestamp:0}:m);
            const encoded=JSON.stringify(normalized);
            const hash=createHash('sha256').update(encoded).digest('hex');
            if(Buffer.byteLength(encoded)>32*1024*1024-256) fail('FOLD_FRAME_LIMIT');
            if(probe.source){
                if(versions.size>=512)versions.delete(versions.keys().next().value);
                versions.set(key,{digest:hash,source:probe.source,generation});
            }
            return known===hash ? {digest:hash} : {digest:hash,rows:normalized};
        })();
        pending.set(key,job);
        try{return await job.promise;}
        finally{if(pending.get(key)===job)pending.delete(key);}
    }
    // Only negotiated with the child we spawned. Never accept paths or uncommitted data.
    async function committedBatches({id,topic,count,known}) {
        if(host.draining || count!==host.committedTopicCount()) fail('FOLD_INDEX_CHANGED');
        if(!count && topic===null) return JSON.stringify({id,digest:''})+'\n';
        if(!topic || !owned(topic)) fail('UNKNOWN_HISTORY_OWNER');
        // Only a generation change during the asynchronous read is retryable.
        const result=await project(topic,known).catch(error=>{
            if(error.code!=='FOLD_INDEX_CHANGED' || host.draining || !owned(topic)) throw error;
            return project(topic,known);
        });
        return JSON.stringify({id,...result})+'\n';
    }
    return Object.freeze({check,snapshot,assertLegacyPath,search,topics,
        committedBatches:host.productMode && host.committedTopicCount ? committedBatches : undefined});
}
module.exports={createCommittedHistory};
