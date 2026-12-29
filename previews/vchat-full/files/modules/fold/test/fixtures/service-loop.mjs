import {createServer} from 'node:http';
import {randomUUID,createHash} from 'node:crypto';
import {listenFixture} from './topic-loop.mjs';

// No file or host-tool binding. The simulator can reply or echo a preview only.
export async function startServices() {
  const keys=Array.from({length:3},()=>`pjomr-d-${randomUUID().replaceAll('-','')}`);
  const paths={catalog:'/v1/abilities',read:'/v1/project/read',lookup:'/v1/rag/lookup',preview:'/v1/project/preview'};
  const roles=[['catalog'],['read','preview'],['lookup']];
  const files=['iris.txt','elm.txt'],terms=['reef','fog'];
  const catalog={version:7,projectId:'delta',files,terms,packs:[{id:'project',manual:'D12-CATALOG: ReadCode works on delta only.'},
    {id:'memory',manual:'D12-RAG: search by one keyword.'},{id:'proposal',manual:'D12-PREVIEW: operator approval required. Simulation only.'}]};
  const calls=[],servers=[];
  const api={catalog,calls,close:()=>{for(const s of servers){s.close();s.closeAllConnections();}}};
  try {
    for(let i=0;i<3;i++) {
      const s=createServer(async(req,res)=>{
        const chunks=[];for await(const part of req) chunks.push(part);
        const {v,id,op,args}=JSON.parse(Buffer.concat(chunks));
        const auth=req.method==='POST'&&req.headers.authorization==='Bearer '+keys[i]&&v===1&&roles[i].includes(op)&&req.url===paths[op];
        calls.push({i,auth,id,op,args});
        if(!auth) {res.writeHead(403);res.end();return;}
        const {projectId,version}=catalog;
        const result=op==='catalog'?structuredClone(catalog):op==='lookup'?{version,query:args.query,note:'D12-REF-'+args.query+'-'+version}:
          op==='read'?{projectId,version,path:args.path,value:args.path===files[0]?47:82,padding:args.path===files[0]?'':'x'.repeat(2400)}:
          {version,outcome:'simulated',preview:{projectId,path:args.path,value:args.value}};
        const compact=op==='catalog' && req.headers['x-fold-format']==='digest-v1' && !api.fullCatalog;
        const envelope={v,id,op,result:compact?{digest:createHash('sha256').update(JSON.stringify(result)).digest('hex')}:result};
        if(api.intercept?.(envelope,res,args)) return;
        res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(envelope));
      });
      servers.push(s);await listenFixture(s);
    }
    api.manifest={ports:servers.map(s=>s.address().port),keys,projectId:catalog.projectId,files:[...files],terms:[...terms],inkFiles:['iris.txt'],preview:true,hops:14,calls:28,ms:2500};
    return api;
  } catch(e) {api.close();throw e;}
}
