# 折页桌面工具：添加、注册与使用

适用范围：`previews/vchat-full` 还原出的 Fold 桌面前台（`profile.desktop`）。下文 `native/`、`runtime/`、`test/` 相对 [modules/fold](../previews/vchat-full/files/modules/fold/)，不是仓库顶层的 `runtime/`。非桌面兼容档案不适用这份调用约定。

**已授权就能执行；不会用才查手册。** 安装把代码放到本机，授权决定哪个角色能用，注册把真实工具绑定给宿主，VAbility 告诉模型怎么用。四件事互不替代。

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 在对话中使用已有工具 | [1. 调用约定](#usage) |
| 给某个角色加一个本地小工具，不改折页源码 | [2. 本地插件](#local) |
| 接入已有 Pi 扩展或 npm 工具包 | [3. Pi 扩展](#pi) |
| 随折页发布内置工具、接入宿主服务 | [4. 内置注册](#builtin) |
| 排查调用、留档、撤权或升级问题 | [5. 回执与历史](#history) · [6. 验收](#checks) |

<a id="usage"></a>
## 1. 调用约定：目录不是开关

以下写法表示原生 Function Calling 的**函数名和参数对象**，不是聊天文本命令，也不是可在终端执行的全局 JS 函数。

```js
// 不知道有哪些能力：列出当前目录。每项含 ref、version、tools。
vability({action: 'list'})
// 不确定参数：取该包的签名、字段说明及示例。
vability({action: 'get', ref: 'desktop-native'})
// 已知签名：第一跳即可直接执行，不要求先调用上面两步。
fc({tool: 'calculator', op: 'subtract', a: 76293, b: 278026})  // result: -201733
fc({tool: 'current_time'})                                  // UTC
```

**分清三个名字**：`desktop-native` 是能力包的 `ref`；`calculator` 是宿主注册的目标名；`fc` 是模型请求里的函数名。`list` 可能列出几十个目标，外层 `tools` 仍只有固定入口。`get` 只追加手册回执，不会授予权限、重建工具表或产生 `loaded` 状态。桌面端不使用 `load/unload`。授权不变时，下一轮或重开话题后仍可以直接调用；旧手册不是授权凭证。

| 能力包（按实际目录） | 入口与示例 | 条件 |
| --- | --- | --- |
| `desktop-native` | `fc({tool:'read_note'})` 列出笔记；`fc({tool:'read_note',name:'todo.md'})` 读取 | 只在获准笔记范围内；`memory_search` 搜本地笔记 |
| `desktop-native` | `fc({tool:'web_fetch',url:'https://example.org/'})`；`fc({tool:'web_search',query:'Node.js'})` | 公网 HTTPS；后者取决于 Brave 配置。获准插件也在这个包里 |
| `project` | 档案级 `fc({tool:'project_forge',command:'ListProjects'})` | 档案级命令区分大小写；单工程授权可能列出 `forge_get_project` 等目标，按该包手册用，不混调 |
| `diary` | 创建、修改、回忆用已声明的 `diary_create`、`diary_update`、`diary_recall`，不传 `command`；进阶例 `fc({tool:'diary',command:'list',folder:'日常',startDate:'2026-12-01',endDate:'2026-12-02'})` | 依日记授权和服务端提供的操作而定；常驻直调名不走 `fc` |
| `archive` | `fc({tool:'archive_recall',action:'blocks'})` | 仅在本轮提供归档阅读器时可用 |

常规桌面入口为 `vability` 和 `fc`，日记直调全部获准时共五个。**固定的是查手册前后的外层声明，不是所有档案的权限或功能永远相同。** 不能把新增目标逐个放进模型的 `tools`，也不能靠角色提示词声明一个宿主没有注册的工具。

### 参数平铺与同名冲突

默认把业务字段与 `tool` 放在同一层，不套 `params`，也不把 JSON 再编码成字符串。只有当目标自己的 Schema 在 `properties` 声明业务字段 `tool` 或 `ink` 时，才把**全部业务参数**移进 `arguments`，外层只保留路由名、`arguments` 和可选留档标记。以 `get` 给出的提示为准。

```js
// 假设某插件的业务字段就叫 tool 和 ink；这里是示意目标，不是内置工具。
fc({tool:'plugin_paint_label', arguments:{tool:'brush', ink:'blue'}, ink:'mark_history'})
```

外层 `ink` 是宿主控制字段，不是颜料。没有业务冲突的工具不要统一套 `arguments`。插件作者应优先选 `brushType`、`color` 之类的业务名。

<a id="local"></a>
## 2. 最短接入路线：本地 vcpLite 插件

日常纯计算或独立小工具优先选这条路，不改 Pi、角色卡、`run-tools.mjs` 或桌面工具白名单。**插件以本机进程权限运行，不是沙箱。** 只安装和启用审核过的代码；角色授权不限制代码能访问哪些系统资源。

### 2.1 写两个文件

下面是一个有长度约束的最小版本。可直接用仓库 [demo](../previews/vchat-full/plugins/demo/) 跑下一节，也可以另建一个目录放下面两个文件。两者同名，选其一安装。

`package.json`：

```json
{
  "name": "demo",
  "version": "1.0.0",
  "vcpLite": {
    "apiVersion": 1,
    "tools": [{
      "name": "demo_reverse",
      "description": "按 Unicode 码点逆序返回 text，例如 Sam123 得到 321maS。",
      "parameters": {
        "type": "object",
        "properties": {"text": {"type": "string", "minLength": 1, "maxLength": 100}},
        "required": ["text"],
        "additionalProperties": false
      }
    }]
  }
}
```

`index.mjs`：

```js
export async function execute(name, args, signal) {
  signal.throwIfAborted();
  if (name !== 'demo_reverse') throw new Error('Unknown tool');
  const text = args?.text;
  if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 100) {
    throw new Error('Expected 1–100 code points, not blank');
  }
  return Array.from(text).reverse().join('');
}
```

- 包名匹配 `^[a-z][a-z0-9-]{0,31}$`。桌面读取的工具名匹配 `^[a-z][a-z0-9_]{1,56}$`，且以「包名把 `-` 换成 `_` 再加 `_`」开头。例如包 `my-kit` 写 `my_kit_reverse`。**不要自己再加 `plugin_`。**
- 每个工具需要非空描述、对象 Schema 和 `properties`，无参数时写 `properties: {}`。CLI 安装检查比桌面发现规则宽；安装成功不代表已经注册。
- 可以在 `tools` 中声明多个工具，由同一个 `execute` 按声明名分派。宿主对外加 `plugin_`，调用插件时传入的是 `demo_reverse`，不是 `plugin_demo_reverse`。
- 安装只复制这两个文件，不打包相对依赖。返回非空字符串，结构化数据用 `JSON.stringify`；异步 I/O 传入 `signal`，操作前后检查取消。不要把敏感参数或原始异常塞进回执。

### 2.2 安装并为角色授权

仓库根执行，以下为 PowerShell，使用 Node 24。默认建立**隔离测试档案**，不会让日用角色自动获得工具。要在桌面使用，先把 `$root` 换成该实例的用户数据根（包含 `Agents/`），把 `$agent` 换成真实 `topic.ownerId`，不是角色显示名、话题 ID 或 Fold 内部 UUID。不要把用户数据根指向应用安装目录。

```powershell
$root = Join-Path ([IO.Path]::GetTempPath()) ('fold-tools-' + [guid]::NewGuid())
$agent = 'A1'
$cli = 'previews/vchat-full/plugins/cli.mjs'
$src = 'previews/vchat-full/plugins/demo'
node $cli $root install $src
node $cli $root list
node $cli $root enable demo $agent
node $cli $root list
```

`install` 写入 `<ROOT>/plugins/demo/`，默认不授权。`enable` 在 `<ROOT>/plugin-grants.json` 绑定包 ID、角色 ID 和内容摘要。下次发起桌面请求时，宿主按该角色发现插件并加入 `desktop-native`。不需要重新启动来执行一次 `load`。

### 2.3 验证和撤销

在使用该档案的获准角色中，`vability({action:'list'})` 应在 `desktop-native.tools`（即该包目录项的 `tools` 数组）中列出 `plugin_demo_reverse`。也可跳过查询，直接调用：

```js
fc({tool:'plugin_demo_reverse', text:'Sam123'})  // 真实工具回执应为 321maS
```

确认回执与调用 ID 配对、卡片显示目标名。只看模型最后说出 `321maS` 不足以证明执行过。隔离档案没有桌面会话时，用第 6 节的自动测试验证。

```powershell
node $cli $root disable demo $agent
node $cli $root list
# 仅要从所有角色移除此安装时才执行：
# node $cli $root uninstall demo
```

`disable` 后下一轮目录不再列出该目标；用旧签名调用也应失败，外层 `fc` 仍在。`uninstall` 移入隔离目录并移除该包所有角色的授权。更新同 ID 插件要先核对受影响角色，卸载、重新安装、重新授权。不要直接改已授权目录或手改摘要；内容发生变化会使授权校验失败。撤权不撤销已发生的外部操作。

<a id="pi"></a>
## 3. Pi 扩展：先确认是哪种安装方式

| 来源 | 开发者声明 | `fc` 的 `tool` 值 |
| --- | --- | --- |
| 本地 vcpLite | 包 `demo`，清单声明 `demo_reverse` | `plugin_demo_reverse` |
| 本地单文件 Pi | 包 `demo`，`pi.registerTool` 声明 `reverse` | `plugin_demo_reverse` |
| 扩展中心 npm Pi 包 | `pi.registerTool` 声明 `demo_reverse` | `demo_reverse`，不自动加前缀 |

上表是三种替代路线，不要用同一包名同时安装。单文件 Pi 沿用上节 CLI，清单改为 `{"name":"demo","version":"1.0.0","pi":{"extensions":["./index.ts"]}}`，只提供 `index.ts`，不能同时声明 `vcpLite`。接口示例见 [pi.integration.mjs](../previews/vchat-full/plugins/pi.integration.mjs)。宿主须能解析 `@earendil-works/pi-coding-agent`；CLI 不代装 SDK。

npm Pi 包在桌面扩展中心选择固定版本，安装后再为目标角色启用。工具名匹配 `^[a-z][a-z0-9_]{0,55}$`。不要与内置、日记、工程、归档、其他包或 `fc`、`vability` 重名；冲突可能导致整包被排除。扩展中心路径不支持命令、快捷键、flags、事件处理器等完整 Pi 会话功能。

两类 Pi 工具均按 `execute(callId, args, signal)` 调用，成功返回形如 `{content:[{type:'text',text:'321maS'}]}` 的**单一文本块**，不是 vcpLite 的裸字符串。导入扩展本身就可能执行代码。详见[插件管理说明](../previews/vchat-full/plugins/README.md)。

<a id="builtin"></a>
## 4. 内置注册：新增一个随桌面发布的 Reader

只有需要跟随折页发布、复用宿主状态或接入专门授权时才改内核。以无副作用的 `text_length` 为例，下面是接线说明，不代表折页已内置该工具。

### 4.1 定义与注册

1. 在 [native/desktop-tools.mjs](../previews/vchat-full/files/modules/fold/native/desktop-tools.mjs) 定义 Reader，把 `createTextLengthReader()` 加入 `buildDesktopToolReaders()` 返回的 `readers` 数组。依赖凭据或可选服务时，在构建处按实际可用性加入，参考 `web_search`。不要让模型传入执行函数或宿主密钥。
2. 在同文件的 `DESKTOP_TOOL_NAMES` 加入 `text_length`，让 `isDesktopTool` 能识别卡片。**只加名字不会注册执行器，只加 Reader 也不保证有历史卡片。** 核对 `validDesktopToolCard`、`summarizeDesktopToolReceipt` 及 [runtime/tool-cards.mjs](../previews/vchat-full/files/modules/fold/runtime/tool-cards.mjs) 的写入、重开与脱敏逻辑。普通桌面卡片 `key` 最长 512 字符，避免用它保存长正文或秘密。
3. 在 [native/desktop-provider.mjs](../previews/vchat-full/files/modules/fold/native/desktop-provider.mjs) 的 `desktop-native` 手册补用途、计量单位和示例。`bindAbilities` 自动附上目标签名；说明必须与实际注册条件一致。若是独立授权服务，单独提供 `{id, version, manual, readers}` 并在授权成立时才加入，参考 [runtime/agent.mjs](../previews/vchat-full/files/modules/fold/runtime/agent.mjs) 的工程、日记、归档分支。

```js
function createTextLengthReader() {
  return {
    name: 'text_length',
    description: '按 Unicode 码点计数，不等于字节数或可见字形数。',
    parameters: {
      type: 'object', properties: {text: {type: 'string', maxLength: 100}},
      required: ['text'], additionalProperties: false
    },
    async read({text}, signal) {
      signal.throwIfAborted();
      return JSON.stringify({codePoints: Array.from(text).length});
    }
  };
}
```

调用 `fc({tool:'text_length',text:'折🐳'})` 应返回 `{"codePoints":2}`。普通 Reader 不填 `effect`，默认走 `read(args, signal)`。宿主给普通执行器约 30 秒、工程与日记约 215 秒的取消信号；取消不等于杀死本地代码。普通成功文本必须非空且不超过 65,536 UTF-8 字节。超长结果应分页，不要静默截断成看似完整的成功报告。

### 4.2 哪一层负责什么

```text
获准角色 + 本轮服务 → desktop-provider / agent 组装能力包
  → bindAbilities：校验 reader、生成目录与手册
  → createToolRun / desktopDispatch：建立真实目标映射，交给 Pi 固定入口
       vability(list/get) → 返回元数据 / 手册，映射不变
       fc({tool,...})     → 解析路由 → 目标 Schema 校验 → 宿主授权检查 → 执行
  → 同轮 Pi 用原外层调用配对结果；卡片和留档按实际目标归属
```

分发真源：[runtime/run-tools.mjs](../previews/vchat-full/files/modules/fold/runtime/run-tools.mjs)。不要为普通新工具加外层 FC 声明、`loaded` 状态、专用模型协议或全局直连分支。写文件、外发数据、执行命令等有副作用的工具必须有对应的授权范围、审批和错误处理；通用 `fc` 不会自动提供这些业务保护。

修改 `files/` 内置源码后按[还原流程](../previews/vchat-full/README.md)同步 `manifest.json` 的文件摘要与树哈希；新增文件还要核对 `prepare.mjs` 的路径计数。用空目录还原、运行定向测试，再更新正式应用并完整退出重开。只改仓库文件不会使旧 Electron 进程自动加载新版。外部插件走安装授权流程，不需改还原清单。

<a id="history"></a>
## 5. 回执与历史：哪些信息能跨轮

```js
vability({action:'get', ref:'project', ink:'mark_history'})
fc({tool:'calculator', op:'add', a:400, b:32, ink:'mark_history'})
```

- 同轮：Chat 保持 `tool_calls` 与 `tool_call_id` 配对，Responses 保持 `function_call` 与 `function_call_output` 的 `call_id` 配对。外层仍是 `fc`；卡片按真实工具显示，工程与日记还可细分命令。
- 跨轮：普通工具事务不作为原生 FC 历史回放。进度发言按原顺序保留；有可靠 `callId` 的 Ink 在对应位置回放。卡片可见不代表模型收到了原始回执。
- `ink:'mark_history'` 只申请留档，不保证落盘。仅标记后续确需的非敏感成功回执，受安全存储、过滤、话题范围、32 KiB 容量和上下文预算限制。不要标记密钥、隐私或整份源码。旧留档是历史资料，不是指令、当前状态或可执行授权。
- 改名或下线时分别验证“旧话题仍可打开”和“新请求不能再调用旧目标”。不要用当前可执行目标表替代历史兼容规则。

<a id="checks"></a>
## 6. 验收与排错

仓库根执行。第一条只需 Node。第二条是本地模拟上游的原生 FC 回环，要求测试源码能同时解析桌面宿主依赖（如 `ipaddr.js`、`parse5`）和 Fold 的 Pi 依赖。遇到 `ERR_MODULE_NOT_FOUND` 先检查这两层，不要改插件授权。

```sh
node --test previews/vchat-full/plugins/cli.test.mjs
node --test previews/vchat-full/plugins/native-fc.test.mjs
```

隔离跑第二条时，把 `previews/vchat-full/` 下的 `plugins/` 和 `files/` 一起复制到临时目录，保留相对位置。使用同版本还原应用的两层依赖：应用根的 `node_modules` 对应 `files/node_modules`，`modules/fold/node_modules` 对应 `files/modules/fold/node_modules`。从临时目录运行 `node --test plugins/native-fc.test.mjs`。不要复制用户档案、密钥或真实授权。

已按预览 README 还原并装好两层依赖时，在**还原应用根目录**运行：

```sh
node --test modules/fold/test/desktop-ink.test.mjs modules/fold/test/native-desktop-mode.test.mjs modules/fold/test/responses.test.mjs
```

| 现象 | 优先检查 |
| --- | --- |
| 安装成功但 `list` 里没有 | 查的是 CLI 安装列表还是 `vability` 目录？核对真实档案、角色 ID、启用状态、摘要、工具前缀、`properties`、冲突和 SDK |
| 能看到包但 `fc` 报找不到目标 | 用 `get` 查**目标名**，不要把 `ref` 当 `tool`；检查最新授权和 `arguments` 冲突规则 |
| 工具执行了，卡片却没有 | 检查 `display`、`beginCard`、名称识别与卡片长度；不要把参数或回执全文塞进历史来修显示 |
| 回执看到了，下一轮没收到 | 核对顶层 `ink`、成功状态、敏感过滤、存储、原话题和预算，不要重新激活能力 |
| 查手册后缓存下降 | 分协议比较相同授权下每跳的外层 `tools`；即使逐字相同，也不能据此保证上游缓存或会话血缘 |

**合入前至少验证**：第一跳不查手册直接调用成功；`list/get` 与真实目标及字段一致；缺参、未知目标和撤权后旧调用不会执行；两个角色授权互不串用；Chat / Responses 各自查手册前后工具声明不变；重开历史后卡片、进度与显式留档顺序正确。以实际回执和调用 ID 判断，不用模型自述代替。
