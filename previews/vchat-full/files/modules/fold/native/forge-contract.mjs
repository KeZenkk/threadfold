import {createHash,createHmac} from 'node:crypto';
import {join} from 'node:path';
export const hash=s=>createHash('sha256').update(s).digest('hex');
export const sign=(key,text)=>createHmac('sha256',key).update(text).digest('hex');
export const linkFile=(root,agent,topic)=>join(root,'fold-keys',`forge-${hash(JSON.stringify([agent,topic]))}.json`);
export const profileLinkFile=root=>join(root,'fold-keys','forge-profile.json');
export const validId=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,180}$/.test(x);
const str={type:'string'},bool={type:'boolean'},num={type:'integer',minimum:1};
const inkEnum={type:'string',enum:['mark_history']};
const obj={type:'object',additionalProperties:true};
const def=(command,description,properties,required=[],additionalProperties=false)=>({command,description,parameters:{type:'object',properties,required,additionalProperties}});
const pdef=(command,description,properties,required=[],additionalProperties=false)=>def(command,description,{...properties,ink:inkEnum},required,additionalProperties);
export const actions=['ListWorkspaces','ListProjects','SearchProjects','CreateProject','DeleteProjects','RestoreProjects','PurgeProjects','ListMounts','RegisterWorkTopic','CreateFile','RemoveFile','MoveFile','MoveCode','CopyCode','ResolveEdit','Rollback','SubmitReport','UpdateHome','Outline','FindSymbol','References','Trace','SearchHistory','GetNodeDiff'];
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
export const profileTools={
  forge_list_workspaces:pdef('ListWorkspaces','列出已登记的工作区别名与根目录。',{}),
  forge_list_projects:pdef('ListProjects','列出已有工程（可按 workspace、status、limit、search 筛选）。',{workspace:str,workspaceAlias:str,status:str,limit:num,search:str,query:str}),
  forge_create_project:pdef('CreateProject','在指定工作区创建或绑定工程，返回 projectId。dir 为工作区内相对子目录（如 threadfold-v2）。',{workspace:str,workspaceAlias:str,name:str,projectName:str,dir:str,directory:str,root:str,todos:str},['name']),
  forge_get_project:pdef('GetProject','查看工程概况、Todo、近期变更与报告。',{projectId:str,timeline:num,full:bool},['projectId']),
  forge_update_todos:pdef('UpdateTodos','管理 Todo：add 换行分隔标题，doing/done/pending/blocked/remove 逗号分隔序号；真实切入 doing 时可触发浪潮增量召回。',{projectId:str,add:str,doing:str,done:str,pending:str,blocked:str,remove:str,seq:num,title:str,note:str},['projectId']),
  forge_read_code:pdef('ReadCode','读取工程内相对路径源码：file、file:10-30 或 file#symbol。',{projectId:str,path:str},['projectId','path']),
  forge_query:pdef('Query','工程首选调查工具：JS 异步函数体，直接 await 并 return。支持 q.files/q.search/q.read/q.outline/q.symbols/q.refs/q.unit/q.unitCallers/q.slice/q.graph/q.solve/q.history/q.diff/q.stageEdit（commit:true + reason 原子提交）。',{projectId:str,code:str,scope:str,commit:bool,reason:str,todo:num,timeoutMs:num,format:str},['projectId','code']),
  forge_edit_code:pdef('EditCode','基于准确原文做局部或跨文件原子修改（也支持 capsuleId 施工胶囊及 fix1..N/target1..N/acceptFix/rename/overwrite 等草稿校准字段）。',{projectId:str,path:str,target:str,replace:str,content:str,expect:str,expectedHash:str,start:num,end:num,lines:str,op:str,after:str,before:str,symbol:str,pick:str,range:str,mode:str,revertOnSyntaxError:bool,acceptFix:bool,rename:str,overwrite:bool,edits:{type:'array',items:obj,maxItems:8},files:{type:'array',items:obj,maxItems:4},capsuleId:str,draftRevision:num,draftEdits:{type:'array',items:obj},reason:str,todo:num},['projectId','reason'],true),
  forge_bash:pdef('Bash','在工程内执行 Git Bash（构建、测试、Git 核验）。核对退出码、实际执行数、失败、跳过与截断。',{projectId:str,script:str,workdir:str,timeoutMs:num,maxBytes:num,observe:str,probe:str,query:str,experiment:str,full:bool},['projectId','script']),
  forge_eval_symbol:pdef('EvalSymbol','直接运行工程内指定符号或测试。',{projectId:str,path:str,args:{type:'array',items:{}},kwargs:obj,setup:str,timeoutMs:num,symbol:str,pick:num,line:num,package:str,features:str,target:str,testPick:str},['projectId','path']),
  forge_action:pdef(null,'执行其他 ProjectForge 原生命令（ListWorkspaces、ListProjects、SearchProjects、CreateProject、DeleteProjects、RestoreProjects、PurgeProjects、ListMounts、RegisterWorkTopic、CreateFile、RemoveFile、MoveFile、MoveCode、CopyCode、ResolveEdit、Rollback、SubmitReport、UpdateHome、Outline、FindSymbol、References、Trace、SearchHistory、GetNodeDiff）。',{command:{type:'string',enum:actions},projectId:str,params:obj},['command','params']),
};
export const manual='Independent ProjectForge. Load project before use. Single authorized project; no projectId, maid, operationId or scope arguments. Get project first. Separate investigation, edits and verification. Pending actions require terminal approval. Never repeat an unknown action; reconcile it with the owner. Only an actual switch into doing can add one batch of optional Todo notes.';
export const profileManual=`## V工程（ProjectForge · 全工作区原生 FC）

你已直接连接本机独立的 ProjectForge Node + Rust 服务，无需再单独装载 \`project\` 能力包，也无需人工逐次确认。所有调用均走原生 Function Calling，不要输出文本工具请求标记。

### 一、发现与选择工程
- \`forge_list_workspaces({})\`：查看全部已登记工作区别名与根目录。
- \`forge_list_projects({ workspace?, status?, limit?, search? })\`：列出已有工程与 \`projectId\`。
- \`forge_create_project({ workspace, name, dir?, todos? })\`：在工作区创建/登记工程（\`dir\` 为相对子目录，如 \`threadfold-v2\`）。
- \`forge_get_project({ projectId, timeline?, full? })\`：接手工程时先查看概况、Todo 与变更脉络。

### 二、调查与读码
- \`forge_query({ projectId, code, scope?, format?, commit?, reason?, todo? })\`：首选调查工具，\`code\` 为 JS 异步函数体，直接 \`await\` 与 \`return\`。常用原语：
  - \`q.files()\`、\`q.search(pattern, { max_results })\`、\`q.read(path)\`
  - \`q.outline(path)\`、\`q.symbols(query)\`、\`q.refs(symbol)\`
  - \`q.unit(target)\`、\`q.unitCallers(target, { snippet: true })\`、\`q.slice(...)\`、\`q.graph(...)\`、\`q.solve(...)\`
  - \`q.history({ limit })\`、\`q.diff(path)\`、\`q.stageEdit(...)\`（默认预演；传 \`commit:true\` + 非空 \`reason\` 才原子提交）
- \`forge_read_code({ projectId, path })\`：支持 \`file\`、\`file:10-30\` 或 \`file#symbol\`。

### 三、修改、执行与收尾
- \`forge_edit_code({ projectId, path?, target?, replace?, expectedHash?, edits?, files?, capsuleId?, reason, todo? })\`：局部/跨文件原子编辑，自动快照留痕。
- \`forge_bash({ projectId, script, workdir?, timeoutMs?, observe?, probe?, query? })\`：真实测试、构建与 Git 核验；必须检查退出码、实际执行数、失败、跳过与截断。
- \`forge_eval_symbol({ projectId, path, symbol?, args?, kwargs? })\`：运行工程符号或单测。
- \`forge_update_todos({ projectId, add?, doing?, done?, pending?, blocked?, remove?, seq?, title?, note? })\`：单批只切一个主要 \`doing\`；真实新进入 \`doing\` 会自动向浪潮检索相关经验，结项可触发 T1 上下文折叠。
- \`forge_action({ command, projectId?, params })\`：支持 \`CreateFile\`、\`RemoveFile\`、\`MoveFile\`、\`MoveCode\`、\`CopyCode\`、\`ResolveEdit\`、\`Rollback\`、\`SubmitReport\`、\`UpdateHome\`、\`Outline\`、\`FindSymbol\`、\`References\`、\`Trace\`、\`SearchHistory\`、\`GetNodeDiff\`、\`SearchProjects\`、\`DeleteProjects\`、\`RestoreProjects\`、\`ListMounts\` 等原生命令。

### 四、可逆压缩与历史回查
- 若 \`archive_recall\` 已在工具表内：\`blocks\` 枚举块、\`search\` 搜原文、\`read\` 按 \`blockId\` 分页读回（\`sb:\` 摘要沿 \`sources\` 递归追溯）、\`user_messages\` 查真实用户消息。回读只证明当时的回执，不代表当前文件未变。
- 若某次写操作返回 \`unknown\`，先核对现场文件与工程历史，不要盲目重复执行同一写入。
`;

