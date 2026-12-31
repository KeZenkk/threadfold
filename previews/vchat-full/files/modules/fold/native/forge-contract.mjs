import {createHash,createHmac} from 'node:crypto';
import {join} from 'node:path';
export const hash=s=>createHash('sha256').update(s).digest('hex');
export const sign=(key,text)=>createHmac('sha256',key).update(text).digest('hex');
export const linkFile=(root,agent,topic)=>join(root,'fold-keys',`forge-${hash(JSON.stringify([agent,topic]))}.json`);
export const profileLinkFile=root=>join(root,'fold-keys','forge-profile.json');
export const validId=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,180}$/.test(x);
const str={type:'string'},bool={type:'boolean'},num={type:'integer',minimum:1},idx={type:'integer',minimum:0};
const inkEnum={type:'string',enum:['mark_history']};
const obj={type:'object',additionalProperties:true};
const strArr={type:'array',items:str,maxItems:64};
const def=(command,description,properties,required=[],additionalProperties=false)=>({command,description,parameters:{type:'object',properties,required,additionalProperties}});
const pdef=(command,description,properties,required=[],additionalProperties=false)=>def(command,description,{...properties,ink:inkEnum},required,additionalProperties);
export const actions=['ListWorkspaces','CreateWorkspace','ListProjects','SearchProjects','CreateProject','DeleteProjects','RestoreProjects','PurgeProjects','MountRepo','ListMounts','RemoveMount','RegisterWorkTopic','CreateFile','RemoveFile','MoveFile','MoveCode','CopyCode','ResolveEdit','Rollback','SubmitReport','UpdateHome','Outline','FindSymbol','References','Trace','FederatedImpact','SearchHistory','GetNodeDiff'];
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
  forge_list_workspaces:pdef('ListWorkspaces','列出当前宿主已登记的全部工作区（alias 与根路径）。',{}),
  forge_list_projects:pdef('ListProjects','列出已有工程（默认最近 10 项；可按 workspace、query/search、status、limit、includeDeleted 筛选）。',{workspace:str,workspaceAlias:str,status:str,limit:num,search:str,query:str,includeDeleted:bool}),
  forge_search_projects:pdef('SearchProjects','在指定工作区内检索工程（workspace 必填且不可为 all）。',{workspace:str,query:str,limit:num},['workspace','query']),
  forge_create_project:pdef('CreateProject','在指定工作区创建或绑定工程，返回 projectId。dir 为工作区内相对子目录（如 threadfold-v2），子项目务必传 dir。',{workspace:str,workspaceAlias:str,name:str,projectName:str,dir:str,directory:str,root:str,todos:str},['name']),
  forge_get_project:pdef('GetProject','查看工程概况、Todo、近期变更批次与报告脉络。',{projectId:str,timeline:num,full:bool},['projectId']),
  forge_register_work_topic:pdef('RegisterWorkTopic','将当前施工话题登记关联到工程。',{projectId:str,topicId:str},['projectId','topicId']),
  forge_update_todos:pdef('UpdateTodos','管理 Todo：add 换行或逗号分隔标题；doing/done/pending/blocked/remove 逗号分隔序号；seq+title/note 改单项；单项新入 doing 可触发浪潮增量召回。',{projectId:str,add:str,doing:str,done:str,pending:str,blocked:str,remove:str,seq:num,title:str,note:str},['projectId']),
  forge_submit_report:pdef('SubmitReport','提交阶段或验收报告（status 为 review|accepted|active）。',{projectId:str,conclusion:str,issues:str,status:str,full:bool},['projectId','conclusion']),
  forge_query:pdef('Query','常规代码调查首选：JS 异步函数体，直接 await 并 return（不包外层函数、不写 TS）。支持 q.files/q.search/q.read/q.outline/q.symbols/q.refs/q.unit/q.unitCallers/q.slice/q.graph/q.solve/q.history/q.diff/q.stageEdit（commit:true + reason 原子落盘，省略 commit 生成 cap_ 预览胶囊）。',{projectId:str,code:str,scope:str,commit:bool,reason:str,todo:num,timeoutMs:num,format:str},['projectId','code']),
  forge_read_code:pdef('ReadCode','读取工程相对路径文件（或 @alias/rel 挂载仓文件、图片/PDF/Office，或 capsuleId+slot 草稿胶囊槽位）。支持 path（file、file:10-30、file#symbol）、paths 或 glob。',{projectId:str,path:str,paths:strArr,glob:str,lines:str,find:str,symbol:str,range:str,context:num,pick:num,line:num,capsuleId:str,slot:idx},['projectId']),
  forge_edit_code:pdef('EditCode','基于准确原文做局部或跨文件原子编辑，或消费/校准 cap_* 与 cap_d_* 施工胶囊（支持 edits≤8、files≤4、fix1..N、target1..N、acceptFix、rename、overwrite、draftRevision、draftEdits）。',{projectId:str,path:str,target:str,replace:str,content:str,expect:str,expectedHash:str,start:num,end:num,lines:str,op:str,after:str,before:str,symbol:str,pick:str,range:str,mode:str,revertOnSyntaxError:bool,acceptFix:bool,rename:str,overwrite:bool,edits:{type:'array',items:obj,maxItems:8},files:{type:'array',items:obj,maxItems:4},capsuleId:str,draftRevision:num,draftEdits:{type:'array',items:obj,maxItems:32},reason:str,todo:num},['projectId','reason'],true),
  forge_resolve_edit:pdef('ResolveEdit','消歧多处匹配的编辑票据（30 分钟有效；单步 pick="2"|"1,3"|"all"，多步 "2:1;5:3"）。',{projectId:str,ticketId:str,pick:str},['ticketId','pick']),
  forge_create_file:pdef('CreateFile','新建工程文件（自动建父目录；同名默认拒绝，overwrite:true 先留快照再覆盖）。',{projectId:str,path:str,content:str,reason:str,overwrite:bool,todo:num,revertOnSyntaxError:bool},['projectId','path','content','reason']),
  forge_remove_file:pdef('RemoveFile','删除工程文件（自动存快照并移入回收站，可 Rollback 恢复）。',{projectId:str,path:str,paths:strArr,reason:str},['projectId','reason']),
  forge_move_file:pdef('MoveFile','移动或重命名工程内文件（目标已存在则拒绝）。',{projectId:str,from:str,to:str,reason:str},['projectId','from','to','reason']),
  forge_move_code:pdef('MoveCode','跨文件或同文件剪切迁移代码块（from 支持 文件:M-N 或 文件#符号，目标位置用 after 或 before 指定）。',{projectId:str,from:str,to:str,reason:str,lines:str,start:num,end:num,target:str,symbol:str,expect:str,range:str,pick:num,line:num,after:str,before:str,indent:str,todo:num,revertOnSyntaxError:bool},['projectId','from','reason']),
  forge_copy_code:pdef('CopyCode','跨文件或同文件复制代码块（from 支持 文件:M-N 或 文件#符号，目标位置用 after 或 before 指定）。',{projectId:str,from:str,to:str,reason:str,lines:str,start:num,end:num,target:str,symbol:str,expect:str,range:str,pick:num,line:num,after:str,before:str,indent:str,todo:num,revertOnSyntaxError:bool},['projectId','from','reason']),
  forge_bash:pdef('Bash','在工程内执行单次非交互 Git Bash（workdir 相对工程根；支持 observe/probe/query 运行态触达观测与 #pf-experiment 候选实验）。核对退出码、通过数、跳过项、截断与末尾真值收据。',{projectId:str,script:str,workdir:str,timeoutMs:num,maxBytes:num,observe:str,probe:str,query:str,experiment:str,full:bool},['projectId','script']),
  forge_eval_symbol:pdef('EvalSymbol','直接运行工程内真实导出符号或 Rust #[test]（path="文件#符号"；JS/Py 正常返回状态为 returned，Rust 测试通过为 passed）。',{projectId:str,path:str,args:{type:'array',items:{},maxItems:32},kwargs:obj,setup:str,timeoutMs:num,symbol:str,pick:num,line:num,package:str,features:str,target:str,testPick:str},['projectId','path']),
  forge_rollback:pdef('Rollback','回退工程账本批次（batch="last" 或指定批次，或 toNode+path 回退单文件；dryRun:true 预演，force:true 留快照强制覆盖）。',{projectId:str,batch:str,toNode:str,path:str,dryRun:bool,force:bool,reason:str},['projectId']),
  forge_mount_repo:pdef('MountRepo','挂载其他登记工作区或白名单目录为只读子仓 @alias（供 forge_read_code / Outline 跨仓核验真源）。',{projectId:str,alias:str,workspace:str,root:str},['projectId','alias']),
  forge_trace:pdef('Trace','静态追踪跨层桥接调用链（target 前缀 ipc:/api:/global:/page:/ffi:/file:）。',{projectId:str,target:str,scope:str,glob:str,traceMode:str},['projectId','target']),
  forge_federated_impact:pdef('FederatedImpact','分析跨仓 http/ws/vcp-tool 协议与契约波及影响。',{projectId:str,changedPaths:strArr},['projectId']),
  forge_action:pdef(null,'执行其余 ProjectForge 原生命令（CreateWorkspace、DeleteProjects、RestoreProjects、PurgeProjects、ListMounts、RemoveMount、UpdateHome、Outline、FindSymbol、References、SearchHistory、GetNodeDiff 等）。',{command:{type:'string',enum:actions},projectId:str,params:obj},['command','params']),
};
export const manual='Independent ProjectForge. Load project before use. Single authorized project; no projectId, maid, operationId or scope arguments. Get project first. Separate investigation, edits and verification. Pending actions require terminal approval. Never repeat an unknown action; reconcile it with the owner. Only an actual switch into doing can add one batch of optional Todo notes.';
export const profileManual=`# V工程协作与代码施工（ProjectForge · 折页原生版）

所有文件相对路径均相对于对应工程根。折页桥接层会自动注入署名 maid 与 operationId，**严禁在工具参数中手工传 maid / valet / agent / operationId**。

## 1. 起手定锚、工程与待办
- 先调 \`forge_list_workspaces\` 核对工作区别名与根路径，再调 \`forge_list_projects\`（或 \`forge_search_projects(workspace, query)\`，workspace 必填且不可为 \`all\`）取真实 \`projectId\`。
- 确认无匹配工程时才调 \`forge_create_project(name, workspace?, dir?, todos?)\`：**若目标仓是工作区下的子目录（如 \`code\` 工作区下的 \`threadfold-v2\`），务必显式传 \`dir="threadfold-v2"\`**，切勿漏传 \`dir\` 把整个父目录绑成工程根。
- 接手已有工程先调 \`forge_get_project(projectId, timeline=10)\` 核清近期批次与未完 Todo；需要登记话题时用 \`forge_register_work_topic(projectId, topicId)\`。
- \`forge_update_todos\`：\`add\` 用换行或逗号分隔标题；\`doing/done/pending/blocked/remove\` 传逗号分隔序号（如 \`"1,3"\`）；\`seq + title/note\` 改单项；写命令带 \`todo=序号\` 会自动标 \`doing\` 并关联改动；单项新切入 \`doing\` 时可触发浪潮增量记忆召回。主线一次只领一项 \`doing\`。
- 验收通过后调 \`forge_submit_report(projectId, conclusion, issues?, status="review"|"accepted"|"active")\`。软删/恢复/清退走 \`forge_action(command="DeleteProjects"|"RestoreProjects"|"PurgeProjects", params={...})\`（仅操作账本记录，不删磁盘文件）。

## 2. \`forge_query\` — 工程调查与原子编辑（常规代码调查只用它）
\`forge_query(projectId, code, format="auto"|"compact"|"md"|"json", scope="project"|"workspace", timeoutMs?, commit?, reason?, todo?)\`
- \`code\` 是 JS 异步函数体，直接 \`await\` / \`return\`，**不包外层函数、不写 TS 类型注解**。复杂调查在脚本内完成定位、关联与筛选，只回传决定结论的坐标、片段、计数与反例（默认 10s / 最高 30s，默认输出 16 KiB）。
- \`q\` 原语速查（除 \`q.stageEdit\` / \`q.stagedEdits\` 与 \`graph\` 的同步方法外均需 \`await\`；优先传同轮原对象接力，少拼路径和行号）：
  - \`q.files(glob? | {glob?, hash?})\`：列文件（可带 \`hash:true\`，查 \`.meta\`）。
  - \`q.search(text, {glob?, is_regex?, case_sensitive?, context_lines?, max_results?})\`：默认正则、忽略大小写；**限量参数叫 \`max_results\`，不是 \`limit\`**。
  - \`q.read(target | targets[])\`：支持 \`"file"\` | \`"file:M-N"\` | \`"file:head:N"\` | \`"file:tail:N"\` | \`"file#符号"\`，或直接传同轮 \`Entry | Decl | Hit | AstNode | Span\` 原对象混批读取（最多 2048 项 / 24 MiB，任一错误整批拒绝）。
  - \`q.outline(path)\`、\`q.symbols({name?, kind?, glob?, exact?, limit?})\`
  - \`q.refs(name, {path?, glob?, includeTests?, limit?, budgetMs?, maxPerFile?})\`：引用≠调用；区分 \`import-bound\`、\`code-lexical\`、\`dispatch-key\`。
  - \`q.unit(target, {deep?, snippet?, readSites?})\`：提取定义内部 \`bindings/calls/returns/branches/throws/node\`（JS/TS/TSX、Python、Rust；\`AstNode\` 的 \`[start,end)\` 为 UTF-8 字节区间而非 JS 字符索引）。
  - \`q.unitCallers(target, {includeTests?, maxFiles?, maxCalls?, snippet?})\`：查谁调用该定义。
  - \`q.slice(entry, {prop? | project?, bridges?})\`：逆查字段来源或去向；停在形参 \`s.stop\` 时，先 \`r = await q.unitCallers(s.stop)\`，再用匹配的 \`r.calls[i]\` 原对象调 \`await q.slice(s.stop, {caller: c})\` 跨调用方续查；Electron IPC 可开 \`bridges:true\`。
  - \`q.graph(glob?)\`：\`.files()\` / \`.depsOf(path)\` / \`.rdepsOf(path)\` / \`.ipc()\` 同步，\`.bridge(channel, {field?, forwards?})\` 异步。
  - \`q.solve({vars, constraints, cases?, core?, minimize?|maximize?, timeoutMs?})\`：Z3 约束求解找反例或分歧（前缀表达式如 \`['>=','x',1]\`；\`sat\` 赋值须回真实源码核验，\`unknown\` 不排除候选）。
  - \`q.history({path?, glob?, query?, content?, actor?, op?, batch?, todo?, limit?})\`（工程账本，非 Git 历史）、\`q.diff("bN"|"nN"|path|{node?,batch?,path?,staged?})\`。
  - \`q.stageEdit(path, {target, replace, symbol?})\` 或 \`q.stageEdit(astNode, nodeEdit)\` + \`q.stagedEdits()\`：同步暂存（≤256 步，文本与节点模式不混用；**节点模式仅接受同次 Query 返回的原 AST 节点，严禁复制或自拼对象**）。仅 \`scope="project"\` 可提交：外层传 \`commit: true\` + 非空 \`reason\` 才预检、语法校验并原子落盘；省略 \`commit\` 则签发一次性预览胶囊 \`cap_…\`（15 分钟），确认后用 \`forge_edit_code(projectId, capsuleId, reason)\` 消费。
- **证据纪律**：读原结果 \`.meta.coverage\` / \`.reasons\`（\`map/filter/slice\` 新数组不继承 \`.meta\`）；空命中仅在范围正确且 \`coverage==="complete"\` 时才算排除。

## 3. \`forge_edit_code\`、失败草稿胶囊 \`cap_d_*\` 与消歧
- 单步编辑：\`path\`（支持 \`"文件#符号"\` 限缩窗口）+ \`target\` + \`replace\`（无 \`target\` 时传 \`content\` 替换整符号；\`target\` 支持首行 + 独立一行 \`...\` + 尾行跨段匹配）；行区间替换 \`start+end\` 或 \`lines\` 配 \`content\`；\`op="insert"\` 配 \`content\` 与 \`after="N"|"end"|"symbol:名"\`（\`"0"\` 为文件头）或 \`before="N"|"symbol:名"\`；\`op="delete"\` 配 \`start+end\` 或 \`symbol\`。
- 批量原子编辑：单次 \`files\` 至多 **4** 个文件，同文件 \`edits\` 至多 **8** 步（基于同一快照，禁重叠）。预计超过 6 个文件或跨 2 个以上模块时先 \`forge_update_todos\` 拆阶段。
- **失败草稿胶囊 \`cap_d_*\`（15 分钟）**：\`forge_edit_code\` / \`forge_create_file\` 因锚点漂移、缺字段或语法拒绝而零写入时，回执会印 \`cap_d_… · revision N\` 与槽位 \`@1/@2…\`。无需重发全文：先用 \`forge_read_code(projectId, capsuleId="cap_d_…", slot=1, lines="1-40")\` 查看，再按回执提示调用 \`forge_edit_code(projectId, capsuleId="cap_d_…", fix1="accept"|"修正值", acceptFix=true, rename="旧:新", overwrite=true, draftRevision=N, draftEdits=[{slot:1, target:"旧锚", replace:"新锚"}], reason="…")\` 差量抢救。
- 多处匹配不落盘，按候选调 \`forge_resolve_edit(ticketId, pick)\`（30 分钟有效；单步 \`"2"\` / \`"1,3"\` / \`"all"\`，多步 \`"2:1;5:3"\`）。

## 4. 文件、代码块、试跑与 \`forge_bash\`
- 文件与代码块：\`forge_create_file\`（同名拒绝，\`overwrite:true\` 先存快照）、\`forge_remove_file\`（移回收站留快照）、\`forge_move_file\`、\`forge_move_code\` / \`forge_copy_code\`（\`from="文件:M-N"\` 或 \`"文件#符号"\`，**目标位置必须传 \`after\` 或 \`before\`**，\`to\` 缺省为同文件）。
- \`forge_eval_symbol\`：\`path="文件#符号"\` 必须指向模块真实导出符号或 Rust \`#[test]\`（不支持 \`globalThis\` 临时变量）；**JS/Py 正常执行状态为 \`returned\`，Rust 测试通过为 \`passed\`**。
- \`forge_bash\`：工程内单次非交互 Git Bash（\`workdir\` 相对工程根）。查测试真实触达可配 \`node --test <1..16个测试文件>\` + \`observe="lib.js#fn"\`（或 UTF-8 字节区间 JSON）+ \`probe\` / \`query\`；一次性候选实验传 \`script="#pf-experiment"\` + \`experiment\`。务必核对退出码、通过数、跳过项、截断及末尾 \`🧾 真值收据\`（\`FAKE_GREEN\` 零通过或脚本 \`exit 0\` 遮蔽前序失败时外层会标 \`failed\`，绝不可当通过）。

## 5. 回退、跨仓挂载与异常对账纪律
- 回退与查账：\`forge_rollback(projectId, batch="last", dryRun?, force?, reason?)\`（或 \`toNode+path\` 回退单文件）；跨工程查账调 \`forge_action(command="SearchHistory", params={...})\`（省略 \`projectId\`）。
- 跨仓只读挂载与影响：\`forge_mount_repo(projectId, alias, workspace?|root?)\` 挂载后，用 \`forge_read_code(projectId, path="@alias/相对路径")\` 只读核验对端协议，修改仍回对端工程；跨层追踪用 \`forge_trace\`，跨仓协议波及用 \`forge_federated_impact\`。
- **错误与 \`UNKNOWN\` 边界**：普通 \`failed\`（参数预检、锚点不符、文件不存在、命令非零退出）均无未知落盘副作用，直接按报错修正参数继续；唯有写操作中途失联返回 **\`UNKNOWN <op>: stop and reconcile; do not retry.\`** 时，才必须先停手并用 \`forge_get_project\` / \`forge_query(q.diff)\` 对账确认磁盘状态，严禁盲目重发同一写操作。`;
