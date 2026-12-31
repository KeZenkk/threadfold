import {createHash,createHmac} from 'node:crypto';
import {join} from 'node:path';
import {manifestToolDefinitions} from './forge-manifest-tools.mjs';
export const hash=s=>createHash('sha256').update(s).digest('hex');
export const sign=(key,text)=>createHmac('sha256',key).update(text).digest('hex');
export const linkFile=(root,agent,topic)=>join(root,'fold-keys',`forge-${hash(JSON.stringify([agent,topic]))}.json`);
export const profileLinkFile=root=>join(root,'fold-keys','forge-profile.json');
export const validId=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,180}$/.test(x);
const str={type:'string'},bool={type:'boolean'},num={type:'integer',minimum:1};
const obj={type:'object',additionalProperties:true};
const def=(command,description,properties,required=[],additionalProperties=false)=>({command,description,parameters:{type:'object',properties,required,additionalProperties}});
export const actions=Object.values(manifestToolDefinitions).map(t=>t.command);
const singleActions=['CreateFile','RemoveFile','MoveFile','MoveCode','CopyCode','ResolveEdit','Rollback','SubmitReport','UpdateHome','Outline','FindSymbol','References','Trace','SearchHistory','GetNodeDiff'];
export const tools={
  forge_get_project:def('GetProject','Current project, Todo IDs, recent batches and report.',{timeline:num,full:bool}),
  forge_update_todos:def('UpdateTodos','Change Todos. add newline-separated titles; status fields comma-separated IDs. Only one newly doing ID triggers optional memory.',{add:str,doing:str,done:str,pending:str,blocked:str,remove:str,seq:num,title:str,note:str}),
  forge_read_code:def('ReadCode','Read project-relative text: file, file:10-30 or file#symbol.',{path:str},['path']),
  forge_query:def('Query','JS async body: return await q.files(), q.search(regex), q.read(path), q.unit(target), q.slice, q.diff, q.history, q.solve. q.stageEdit is preview unless commit:true with reason.',{code:str,commit:bool,reason:str,todo:num,timeoutMs:num,format:str},['code']),
  forge_edit_code:def('EditCode','Atomic targeted edits or preview capsule. edits: [{target,replace}], files: [{path,edits}]. Use expectedHash or exact original.',{path:str,target:str,replace:str,expectedHash:str,edits:{type:'array',items:obj,maxItems:8},files:{type:'array',items:obj,maxItems:4},capsuleId:str,draftRevision:num,draftEdits:{type:'array',items:obj},reason:str,todo:num},['reason']),
  forge_bash:def('Bash','Run approved Git Bash in project. Check exit, truncation, actual counts and skips. Not sandboxed.',{script:str,workdir:str,timeoutMs:num,maxBytes:num,observe:str,probe:str,query:str,experiment:str,full:bool},['script']),
  forge_eval_symbol:def('EvalSymbol','Run approved project symbol or test. Not sandboxed.',{path:str,args:{type:'array',items:{}},kwargs:obj,setup:str,timeoutMs:num,symbol:str,pick:num,line:num,package:str,features:str,target:str,testPick:str},['path']),
  forge_action:def(null,'Other approved single-project actions. params contains native command fields only, e.g. CreateFile {path,content,reason}, MoveFile {from,to,reason}, SubmitReport {conclusion,status}.',{command:{type:'string',enum:singleActions},params:obj},['command','params']),
};
function relaxSchemaForGateway(def){
  const properties={};
  const required=new Set(def.parameters.required||[]);
  for(const [k,v] of Object.entries(def.parameters.properties||{})){
    const copy={...v};
    if(!required.has(k)&&copy.type==='string'&&copy.minLength!==undefined)delete copy.minLength;
    properties[k]=copy;
  }
  return {...def,parameters:{...def.parameters,properties,additionalProperties:true}};
}
export const profileTools=Object.fromEntries(Object.entries(manifestToolDefinitions).map(([name,def])=>[name,relaxSchemaForGateway(def)]));
export const manual='Independent ProjectForge. Use fc with tool set to the listed reader name. Single authorized project; no projectId, maid, operationId or scope arguments. Get project first. Separate investigation, edits and verification. Pending actions require terminal approval. Never repeat an unknown action; reconcile it with the owner. Only an actual switch into doing can add one batch of optional Todo notes.';
// Wire names and durable card names are different contracts. Only the desktop
// profile exposes this reader; the private host protocol stays command-specific.
export const profileEntry='project_forge';
const commandNames=new Map(Object.entries(profileTools).map(([name,t])=>[t.command,name]));
export const profileName=command=>commandNames.get(command);
export const profileReader={
  description:'',
  parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:true},
};
function signature({command,parameters:{properties,required}}){
  const fields=Object.entries(properties).filter(([k])=>k!=='ink').map(([k,v])=>{
    const hint=v.enum?v.enum.join('|'):v.type==='boolean'?'bool':v.type==='array'?'[]':v.type==='object'?'object':v.type==='integer'?'int':'';
    return k+(required.includes(k)?'':'?')+(hint?':'+hint:'');
  });
  return command+'('+fields.join(', ')+')';
}
const signatures=Object.values(profileTools).map(signature).join('\n');
export const profileManual=`# V工程协作与代码施工（ProjectForge · 折页桌面档案）

使用 fc，tool="project_forge"：command 区分大小写，其余参数同层平铺，不用 params，不拼接工具名。示例：{"tool":"project_forge","command":"Query","projectId":"p1","code":"return await q.files()"}（p1 换成真实 ID）。? 表示可选或依其他字段而定，布尔值必须使用 JSON true/false，省略不用的字段。

${signatures}

所有文件相对路径均相对于对应工程根。折页桥接层自动注入署名 \`maid\`、\`operationId\` 与真实话题 \`vcpContext\`，**严禁在工具参数中手工传 maid / valet / agent / operationId**。

## 1. 起手定锚、工程、首页与待办
- 先调 \`ListWorkspaces\` 核对工作区别名与根路径（新增工作区直调 \`CreateWorkspace(path, alias?, createDir?)\`，由折页宿主直接写入自身 \`workspaces.json\` 并热刷新内存列表）。
- 查工程用 \`ListProjects\` 或 \`SearchProjects(workspace, query, limit?, includeDeleted?)\`（\`workspace\` 必填且不可为 \`all\`）。
- 确认无匹配工程时才调 \`CreateProject(name, workspace?, dir?, todos?)\`：**若目标仓是工作区下的子目录（如 \`code\` 下的 \`threadfold-v2\`），务必显式传 \`dir="threadfold-v2"\`**，切勿漏传 \`dir\` 把父目录绑成工程根。
- **话题会话接球**：本话题操作过唯一有效工程后，非高危命令支持省略 \`projectId\` 由原生 \`sessionBinding\` 自动接球；多工程或高危命令（\`Bash\` / \`RemoveFile\` / \`Rollback\` / \`MountRepo\` / \`RemoveMount\`）务必显式传 \`projectId\`。
- 接手先调 \`GetProject(projectId?, timeline=10)\`；写跨轮计划用 \`UpdateHome(projectId?, content, section?, main?)\`；关联话题用 \`RegisterWorkTopic(projectId?, topicId)\`。
- \`UpdateTodos\`：\`add\` 用换行或逗号分隔标题；\`doing/done/pending/blocked/remove\` 传逗号分隔序号；\`seq + title/note\` 改单项；写命令带 \`todo=序号\` 会自动标 \`doing\` 并关联改动；单项新切入 \`doing\` 可触发浪潮增量召回。
- 报告与生命周期：\`SubmitReport(projectId?, conclusion, issues?, status="review"|"accepted"|"active")\`；软删/恢复/永清直调 \`DeleteProjects\` / \`RestoreProjects\` / \`PurgeProjects\`（均不删磁盘文件）。

## 2. \`Query\` — 工程调查与原子编辑（常规代码调查首选）
\`Query(projectId?, code, format="auto"|"compact"|"md"|"json", scope="project"|"workspace", timeoutMs?, commit?, reason?, todo?)\`
- \`code\` 是 JS 异步函数体，直接 \`await\` / \`return\`，不包外层函数、不写 TS。复杂调查在脚本内完成定位与筛选，只回传关键坐标、片段、计数与反例（默认 10s / 最高 30s）。
- 原语速查：\`q.files\`、\`q.search(text, {glob?, is_regex?, case_sensitive?, context_lines?, max_results?})\`（限量参数叫 \`max_results\`）、\`q.read(target | targets[])\`、\`q.outline\`、\`q.symbols\`、\`q.refs\`、\`q.unit\`、\`q.unitCallers\`、\`q.slice\`、\`q.graph\`、\`q.solve\`（Z3 需宿主 \`PROJECTFORGE_Z3_BINARY\`）、\`q.history\`、\`q.diff\`、\`q.stageEdit\` / \`q.stagedEdits\`（仅同次原 AST 节点；外层 \`commit:true + reason\` 原子直写，省略 \`commit\` 签发 \`cap_\` 预览胶囊）。
- 其他结构命令：\`Outline\`、\`FindSymbol\`、\`References\`、\`Trace\`、\`FederatedImpact\`、\`SearchHistory\`（省略 \`projectId\` 跨工程查账）、\`GetNodeDiff\`。
- **证据纪律**：读原结果 \`.meta.coverage\` / \`.reasons\`；空命中仅在范围正确且 \`coverage==="complete"\` 时才算排除。

## 3. \`EditCode\`、失败草稿胶囊 \`cap_d_*\` 与消歧
- 单步编辑：\`path\`（支持 \`文件#符号\`）+ \`target\` + \`replace\`（无 \`target\` 时 \`content\` 替换整符号；\`target\` 支持首行 + 独立一行 \`...\` + 尾行）；行区间 \`start+end\` 或 \`lines\` 配 \`content\`；\`op="insert"\` 配 \`after="0"|"end"|"symbol:名"\` 或 \`before\`；\`op="delete"\` 配 \`start+end\` 或 \`symbol\`。
- 批量原子编辑：单次 \`files\` 至多 **4** 个文件，同文件 \`edits\` 至多 **8** 步（基于同一快照，禁重叠）。
- **失败草稿胶囊 \`cap_d_*\`（15 分钟）**：\`EditCode\` / \`CreateFile\` 零写入失败时会打印 \`cap_d_… · revision N\` 与槽位（slot 按回执 @N 原样填）。先用 \`ReadCode(capsuleId="cap_d_…", slot=N, lines="1-40")\` 查看，再调对应命令携带 \`capsuleId\`、\`draftRevision\`、\`draftEdits\`（或 \`fix1\` / \`acceptFix\` / \`rename\` / \`overwrite\`）差量抢救，无需重发全文。
- 仅有实际 ticketId 时按候选调 \`ResolveEdit(ticketId, pick)\`（30 分钟）。无票多文件歧义：核实候选行后用 EditCode + capsuleId + draftRevision + reason + \`fixes=[{"index":1,"pick":2}]\`（仅示例：校准项 #1 选候选 2）。index 与 fixN 按 #N，不是步骤号或 @槽位；无明确校准项先复核，不猜。files 草稿禁顶层 pick，null 不能撤销；acceptFix 只用于高置信字段改名。

## 4. 文件、代码块、试跑与 \`Bash\`
- \`ReadCode\`：支持 \`path\` / \`paths\` / \`glob\` / \`lines\` / \`find\` / \`showLine\` / \`@alias/rel\` / \`capsuleId+slot\`。PDF/Office 自动提取文本；**图片/音视频等二进制在当前折页单文本工具通道中只返回格式与字节大小元数据，不回传像素**。
- \`CreateFile\` / \`RemoveFile\` / \`MoveFile\` / \`MoveCode\` / \`CopyCode\`（\`MoveCode\` / \`CopyCode\` 必须传 \`after\` 或 \`before\`，支持 \`block\` / \`create\` / \`indent\`）。
- \`EvalSymbol\`：\`path="文件#符号"\` 运行真实导出符号或 Rust \`#[test]\`（JS/Py 成功状态 \`returned\`，Rust 通过 \`passed\`）。
- \`Bash\`：工程内单次非交互 Git Bash（\`workdir\` 相对工程根）。\`probe\` 须配 \`observe\`，\`query\` 须配 \`observe\` 或 \`experiment\`，\`experiment\` 须配 \`script="#pf-experiment"\`；observe=文件#函数 配 node --test 文件，probe 为同步函数文本，query 为可使用 obs 与 q 的只读 JS 函数体。experiment 使用同次原 AST 节点 stageEdit，返回 {entry,files?,args?}，不得混用 observe/probe。核对退出码、通过数、跳过项、截断与末尾真值收据（\`FAKE_GREEN\` 或 \`exit 0\` 遮蔽失败会如实标 \`failed\`）。

## 5. 回退、跨仓挂载与异常对账
- \`Rollback(projectId, batch="last"|bX, dryRun?, force?, reason?)\`（或 \`toNode+path\`）；\`MountRepo\` / \`ListMounts\` / \`RemoveMount\` 管理 \`@alias\` 只读联邦子仓。
- 超 60 KB 回执保留头部与末尾 2 KB 并标 \`TRUNCATED\`；如需完整内容请缩小区间（如 \`file:M-N\`、\`GetProject(timeline=5)\`、\`Bash\` 分段读取）。
- 失败时检查回执与实际写入状态再决定后续动作；唯有写操作中途失联返回 **\`UNKNOWN <op>: stop and reconcile; do not retry.\`** 时，才必须先停手用 \`GetProject\` / \`Query(q.diff)\` 对账，严禁盲目重发。`;

// Keep literal content/query fields untouched; strip empty optional strings everywhere else.
const preserveEmptyFields=new Set(['content','replace','target','code','script','reason','conclusion','expect','title','note','issues','add','doing','done','pending','blocked','remove']);
const numericHintFields=new Set(['timeline','limit','timeoutMs','maxBytes','start','end','line','context','depth','drift','draftRevision','slot','seq','budgetMs','maxPerFile','maxLines','maxHits','node','testPick']);
export function cleanProfileArgs(command,args){
  if(!args||typeof args!=='object'||Array.isArray(args))return args;
  const clean={...args};
  const draft=command==='EditCode' && Object.entries(clean).some(([k,v])=>/^capsule(id)?$/i.test(k) && typeof v==='string' && v.trim().startsWith('cap_d_'));
  for(const [k,v] of Object.entries(clean)){
    if(draft && /^pick$/i.test(k) && (v==null || (typeof v==='string' && !v.trim())))
      throw Error('草稿 pick 不能为空或 null；不能用它撤销选择。多文件请核对 #N 后用 fixes 指定候选。');
    if(v===undefined||v===null){delete clean[k];continue;}
    if(typeof v==='string'&&!v.trim()){
      // Bash.query is a JS body, whereas SearchProjects/ListProjects.query is a search filter; empty string means unset in both.
      if((!preserveEmptyFields.has(k)&&!/^(?:replace|target|expect|content)\d+$/.test(k))||command==='Bash'||(command==='Query'&&k==='reason'))delete clean[k];
      continue;
    }
    if(numericHintFields.has(k)&&typeof v==='string'&&/^\d+$/.test(v.trim())){
      const n=Number(v.trim());
      if(Number.isSafeInteger(n))clean[k]=n;
    }
  }
  return clean;
}
// Either endpoint may be upgraded first. Never mutate the message used by the card.
export function bashOptions(args){return cleanProfileArgs('Bash',args);}
