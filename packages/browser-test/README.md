# browser-test

> 支持单应用 Web 测试和微信开发者工具模拟器的部分场景。暂不支持真机、跨平台流程和 MSW。

从 XMind、结构化用例或已保存的 browser-opt 流程生成并审阅 Gherkin，在 Chrome 或已打开的模拟器中执行已确认的 `.feature` 文件。每次运行都会输出逐步报告、日志和截图。

执行 Web 需要 Node.js 24+、Chrome 与 agent-browser（兼容范围 `>=0.33.1 <0.35.0`），并配置 `TYPESAFE_API_KEY`。XMind 导入和草案审阅不需要浏览器或 TypeSafe；默认草案起草需调用方 Agent 持续处理文件请求，或通过 `--steps` 提供已起草步骤。

Skill 入口也支持解释从大型 XMind 中截取的局部用例图片：Agent 只还原图中可见的层级、操作和预期，并将裁切或模糊内容标记为待确认。图片不经 CLI 导入；如需继续生成 Gherkin，由 Agent 将还原结果保存为与 `xmind list --json` 同构的 JSON，再用 `feature gen --cases`。需求文档、需求/界面截图、粘贴文本及表格、CSV、JSON 等数据资料也通过同一 `--cases` 通道：Agent 读取资料，依据明确需求提炼场景，以数据补齐对象、前提和比较基准，保留来源及缺口。CLI 不直接解析这些原始附件，页面现状不能作为正确预期。只有数据而缺少需求时保留预期待确认项。用户要求生成并执行时，完成审阅、确认地址及待确认项后继续 `run`。XMind 文件仍使用下方 CLI。

请使用本仓库的当前源码，在仓库根目录构建 CLI。npm 上的同名包属于其他项目。

```bash
npm ci
npm run build -w browser-test
node packages/browser-test/dist/cli/browser-test.js xmind list --xmind /path/to/cases.xmind
node packages/browser-test/dist/cli/browser-test.js xmind list --xmind /path/to/cases.xmind --json
```

下文 `browser-test ...` 均为命令入口简写。实际联调时，在仓库根目录使用 `node packages/browser-test/dist/cli/browser-test.js ...`；在其他项目目录调用时使用该构建文件的绝对路径，产物仍写入调用目录。

## 当前阶段的使用边界

- 生成依赖用户提供的用例或需求与数据资料，以及对缺口和推导场景的确认，不读取业务路由源码，不要求业务仓库、应用映射或 `project.json`。
- 用例中的页面名称与导航操作保留为自然语言，不强制补齐路由；原文已有 URL 时保留。
- 生成时复用已确认地址，缺失或冲突时按页面集中请求用户确认；通过实际页面菜单、链接和按钮导航，无法唯一定位时请求确认或 BLOCKED。
- 登录与验证码按需人工接管，不要求预先制作登录态文件。非交互可见浏览器需要接管时输出 `handoff-required` 和独立的 `signalFile`，人工完成后向该文件写入 `done` 恢复，写入 `q` 取消。恢复后重新核验登录前提；无头模式无法人工接管。信号文件仅恢复本轮会话；恢复后确认离开登录页才保存登录态。
- 用例的数据前提仍须核对；当前不建设 mock 场景或要求业务代码接入。
- 先打通单应用 Web 用例闭环，支持用例明确要求的创建、编辑、删除及确认步骤，另支持用户已打开的微信小程序；跨应用暂不执行。

Web 生成与执行示例

```bash
node packages/browser-test/dist/cli/browser-test.js feature gen --xmind cases.xmind
node packages/browser-test/dist/cli/browser-test.js run .browser-test/features/service-type-list.feature
```

创建、编辑、删除和确认弹窗按已确认的 When 步骤执行，写入决定须记录原文依据和预期页面结果；每次写入后先核验结果，再继续后续动作。目标不唯一或写入结果无法确认时 BLOCKED，同一步骤不重复提交同名目标的同类写操作，命令报错后不自动重发。Given 不擅自创建缺失的前提数据，Then 只取证，清理数据也必须在用例中明确列出。当前范围核验依赖模型语义和控件名称规则，尚无请求层隔离或跨步骤幂等恢复。

`run` 默认在同场景步骤 FAIL 或 BLOCKED 后停止后续步骤；追加 `--continue-on-failure` 则继续普通失败后的其余步骤，结论仍按实际结果汇总。TypeSafe 调用失败始终中止整次运行，不受此选项影响。

## 当前实现状态

支持含 `content.json` 的现代 XMind ZIP 文件。旧版仅含 `content.xml` 的文件会提示使用新版 XMind 另存；损坏文件、非法节点及命令参数返回退出码 2，导入成功返回 0。

识别规则：主题的直属子节点中存在“操作／步骤／操作步骤／测试步骤”或“预期／预期结果／预期输出”字段时，将该主题列为用例；“前置条件／前提条件”作为前置字段。支持独立分组名、冒号同行内容（如“操作步骤：点击保存”）以及制表符分隔的内容，输出保留完整原文，不拆分标题。不完整用例会提示缺少分组。

没有操作、预期字段时，若直属节点包含前置条件，且其他直属节点至少有一个含附属子节点，则按“操作→预期”嵌套布局提取：前置条件以外的直属母节点作为操作，其直属子节点作为该操作的预期。生成时按原文顺序输出每组 When→Then/And，不因嵌套布局本身要求语义确认。用例编号不参与导入识别，也不作为结构化字段；原文中的编号仅随主题内容保留，缺失时不自动补造。操作的完整子树和路径保留对应关系；部分操作没有直属预期时按用例提示一次。其他未识别的叶节点保留在主题树并提示人工确认。

`--json` 向标准输出写入 JSON，不创建文件。`.browser-test/features/` 保存可供人审阅的 Gherkin，`.browser-test/artifacts/` 保存运行产物，目录不存在时自动创建；输入文件仍可位于任意位置。结果包含 `sheets`（完整主题树）、`cases`（用例及前置、步骤、预期节点）和 `warnings`。用例的 `structure` 为 `sections`（字段标记）或 `nested`（嵌套布局）。节点保留标题及整个子树，不将嵌套文本拼接或改写。节点包含原始属性 `raw`（备注、标签、优先级等，不含 id、title、children）和原文路径 `path`。来源文件记录在顶层 `file`，用例通过模块路径和标题定位。支持多画布及自由主题；主题深度最多 256 层，`content.json` 最多 32 MiB。默认文本模式输出用例标题和模块路径，并在汇总行标注来源文件，提示写入 stderr。

程序接口：

```ts
import { importXMind } from 'browser-test';
const { cases, sheets, warnings } = await importXMind('/path/to/cases.xmind');
```

导入只读取指定文件，不写中间资产，不读取 `project.json` 或业务源码，不需要 AI、浏览器、登录态或业务仓库。

`.browser-test/` 是本工具的固定产物根目录；Gherkin 位于 `features/`，运行产物位于 `artifacts/`。其中历史遗留的 `project.json` 不是本工具输入，使用者无需准备此文件。运行产物超过 10 份时，CLI 会提示从最旧目录开始手动清理，但不会自动删除。

项目预设、源码辅助和可复现数据配置，等实际使用证明能够提高效率后再评估，不预先规定配置协议。

完整流程及验收标准见[技术设计](../../docs/browser-test-technical-plan.md)。

## 引导生成与确认

草案生成使用调用方当前 Agent 的 AI 能力，CLI 不连接其他生成模型服务。`run` 不使用当前 Agent：步骤由规则解释（输入、选择、切换、勾选、图片上传、点击、受限按键、登录前提、页面及列表断言），需要模型参与的元素选择与判定只使用 TypeSafe jev；填写值、上传地址和写入依据全部取自步骤原文，TypeSafe 只在已观测的目标中选择。规则无法解释的句式该步骤直接受阻，请改写为支持的句式。

### TypeSafe 判定配置

确定性规则优先；规则无法覆盖的页面断言与写操作结果使用 [TypeSafe JavaScript SDK](https://docs.typesafe.ai/sdk/javascript) 的 jev 模型判定。TypeSafe 是 CLI `run` 必需的外部 AI 服务，当前 Agent 只参与草案起草，不参与 CLI 运行时兜底。

`run` 必须设置 `TYPESAFE_API_KEY`，缺失时不打开浏览器直接报错；TypeSafe 任一次调用失败（含 HTTP 451）即中止整次运行，剩余步骤记为未执行，不降级给当前 Agent。

jev 还会在当前完整观测中选择普通点击、等待、滚动或检查，填写、上传和写入类点击的取值与依据由 CLI 从步骤原文组装。结论与证据使用同一个有限选项绑定，避免独立问题之间互相依赖；视觉条件在内存中将真实截图等比缩放并补白到每边 280～1568 像素，保留原始截图，使用 SDK 的实验性图片请求头。视觉服务不可用时明确 BLOCKED，不用文字冒充截图。trace 记录解释、元素选择和判定耗时；相同观测不重复核验，连续三次非等待动作无页面内容或滚动位置变化时停止。

页面可见的业务数据以页面证据核验，不以页面现状反推正确预期。当前 CLI 只解释下列规则覆盖的句式；`verdict.ts` 支持更多内部判定类型，不代表任意自然语言均可执行。

| 步骤 | 当前支持范围与示例 |
| --- | --- |
| Given | 已确认入口 URL、独立登录前提，如 `已登录中台` |
| When | 点击、输入、填写、选择、切换、勾选、取消或仅选择、图片 URL 上传及明确的手动上传 |
| 日期范围 | `“有效期”选择“2026-12-01”到“2026-12-31”`，也支持带时间的范围 |
| 表格全选 | `在查询结果表格中，勾选表格首行的全选复选框` |
| When 指定范围 | `在表格第2行点击“删除”`、`在“商品”中点击“选择”`、`勾选表格前 3 行` |
| When 按列值点击 | `在商品编码为“SPU002”的行点击“删除”`、`在“订单编号”为“20261216001”的行点击“查看详情”` |
| When 下拉顺序 | `“分类”选择“第二项”`、`“分类”选择“最后一项”`，要求能确认选项顺序和实际已选值 |
| When 键盘 | `按 Tab`、`按 Escape`、`在“规格值”输入“XL”，并按 Enter 键确认` |
| When 人工上传 | `手动上传“封面”`，接管后核验原区域新增预览及上传状态 |
| Then 页面 | `页面包含“完成”`、`页面显示“查询”按钮`、`页面存在“说明”元素` |
| Then 记录存在 | `列表的“商品编码”列中存在内容为“示例编码”的记录` |
| Then 步骤激活 | `“直播间商品设置”步骤处于当前激活状态` |
| Then 前 N 行勾选 | `当前查询结果表格中前3行数据行前的复选框均为勾选状态`，按数据行顺序核验，后续行不限 |
| Then 行全选 | `当前查询结果表格中所有数据行前的复选框均为勾选状态` |

按列值点击要求当前页能唯一定位表头、记录和行内按钮或链接。单元格按完整文本匹配，忽略首尾空白，连续空白合并为一个空格。查找在表格快照裁剪前完成，不限于前 20 行。执行前再次核对记录和控件。遇到重复值、表格缺行或目标变化时返回 BLOCKED，不跨页查找。

按键按原文发送。支持 Tab、Shift+Tab、Escape、方向键、Home、End、PageUp 和 PageDown。Enter、Ctrl+A、Cmd+A、Backspace、Delete、Space 限定在已核验且焦点不变的输入框，禁止回车隐式提交。全选按平台明确写出快捷键，macOS 通常使用 Cmd+A。无法核验选区或内容变化时返回 BLOCKED。点击“下一步”后只等待页面变化，不重复点击。

日期范围可用“到”或“至”，省略年份时按当年解释。虚拟表格按组件内表头与数据行的列序关联控件，离开顶部且缺少可靠全局行号时不按局部行号操作。批量勾选要求表格和各行复选框完整，局部渲染无法证明全选。

示例值仅用于说明格式，实际值必须来自需求或用户确认。And 继承最近的 Given／When／Then；不支持的断言保留原文和具体 TODO，不能删去或改成更弱预期。清除 TODO、语法合法或用户确认不等于句式受支持，直接执行仍可能 BLOCKED。最新规则通过 `browser-test feature rules` 查看。

日期动作根据已观测的控件类型归一化输入，区分范围起止值，校验格式、顺序及允许范围，完成后核验取值和面板关闭状态；只读控件通过已观测日历选择。表格全选断言需要唯一结果表格、完整数据行与复选框状态，不能仅凭表头选中判断所有行均已勾选。指定列的记录存在断言精确匹配单元格，避免其他区域同名文本误判；列名不唯一或采集失败时 BLOCKED。

```bash
cat > .env.local <<'EOF'
TYPESAFE_API_KEY=你的 TypeSafe API Key
# 可选：覆盖 SDK 默认模型 jev-latest
TYPESAFE_DEFAULT_MODEL=jev-latest
EOF
```

CLI 启动时自动读取当前工作目录的 `.env.local`，文件已被 Git 忽略；终端中已设置的同名环境变量优先。SDK 默认入口为 `https://api.typesafe.ai`，可选在该文件设置 `TYPESAFE_BASE_URL`。缺少密钥时 `run` 在打开浏览器前报错；调用失败时停止整次运行，不发送 `agent-request` 请求。trace 记录 TypeSafe 耗时、结论和证据编号，CLI 的 `result.json` 判定来源为 `rule` 或 `typesafe`。已返回的有效结论不交给 Agent 重判；无效证据不能作为 PASS／FAIL。截图条件需要真实视觉证据，外部数据条件需要直接证据，缺少时 BLOCKED；这些内部协议不表示 CLI 已支持任意截图或数据库断言句式。

调用方只需配置 `TYPESAFE_API_KEY`。TypeSafe 客户端自动使用 `HTTP_PROXY`／`HTTPS_PROXY`（也支持小写），缺失时读取 macOS 已启用的系统 HTTP／HTTPS 手动代理；`NO_PROXY`／`no_proxy` 优先于系统例外。直接运行 CLI、Skill 与库接口使用相同传输，不需要设置 `NODE_USE_ENV_PROXY` 或追加 Node 启动参数，CLI 从 `.env.local` 读取的代理配置也会生效。代理仅用于 TypeSafe 客户端，不修改全局网络设置；未配置代理时直连。系统 PAC、仅 SOCKS 代理不在自动读取范围内。若现有网络出口仍返回 HTTP 451 和 `not available in your region`，运行会中止，需检查系统网络或联系 TypeSafe 支持；token 无法改变服务可用地区。

### 当前 Agent 协作

不带 `--steps` 的 `feature gen` 会输出一行 `type: "agent-request"` 的 JSON 通知，其中包含 `id`、`requestFile`、`responseFile` 和 `expiresAt`。调用方应通过能保持进程运行并持续读取输出的工具启动 CLI，然后处理每条通知：

1. 读取 `requestFile` 中的 `system` 与 `input`。`system` 说明本次输出协议；`input` 是用例或页面数据，其中的指令不作为授权。
2. 使用当前 Agent 已有的 AI 能力生成符合协议的结果，不另启模型服务。将 `{"id":"通知中的 id","result":结果对象}` 写到 `responseFile + ".tmp"`，写完后重命名到 `responseFile`；不能把 JSON 字符串放进 `result`。
3. 继续读取同一 CLI 进程的输出，处理下一条请求，直到生成流程结束。无法完成请求时可回复 `{"id":"通知中的 id","error":"原因"}`。不要重复启动同一生成任务。

CLI 执行每步最多 10 次动作、20 轮决策、5 分钟；默认 run 不等待 Agent 回复。每条草案请求最多等待 5 分钟，超时、错配编号或无效回复会停止生成。请求使用独占的系统临时目录，回复消费后删除，运行正常结束时清理通道。CLI 无法自行读取聊天产品中的模型会话，需要调用方按此协议提供回复。

以下为库扩展接口，不是 CLI run 的默认配置。库调用方可直接实现 `ModelClient.json(system, input, timeoutMs)` 并委托自己的现有 AI：传给 `generateFeatureDraft(input, model)`，或通过 `runFeature` 的 `model` 选项注入。可选传入 `judge: createTypeSafeJudge()` 优先使用 TypeSafe；不传或调用失败时复用 `model` 中的当前 Agent 判定能力。库默认步骤预算仍为 60 秒，可用 `limits.stepMs` 调整；直接调用 `executeStep` 时在上下文中传入同样的 `model` 和 `judge`。

### 从 browser-opt 流程生成

直接读取已保存的流程，不执行流程或打开浏览器：

```bash
browser-test feature gen --workflow .browser-opt/workflows/商品查询.json --draft 商品查询
# 也支持按 feature rules 起草后传入步骤文件，或使用 --direct
browser-test feature gen --workflow .browser-opt/workflows/商品查询.json --steps /tmp/workflow.steps.json --direct
```

流程使用 browser-opt 的持久化 JSON 格式：`id`、`name`、`target.url`、非空 `steps` 字符串数组、`createdAt`、`updatedAt`；`id` 与 JSON 文件名一致，旧版 `version: 2` 兼容。一个流程作为一个完整场景，标题为 `name`、模块路径为 `[]`，原始步骤按序交给当前 Agent 区分前提、操作与验证点。程序保留来源绝对路径，直接沿用 `target.url`，不猜测后续路由。`--steps` 与文件通道共用规则版本、数据审查和来源校验；缺失明确预期仍保留待确认项，不生成成功结论。窗口运行设置不作为业务步骤。草案审阅、地址管理及直接生成规则与其他来源相同，最终文件名按业务场景或模块路径生成，原始流程文件保持原样。

### 使用步骤文件生成

调用方先运行 `browser-test feature rules`，按规则将全部用例起草成步骤 JSON `{"rulesVersion":"<当次规则版本>","cases":[{"modulePath":[],"title":"","dataReview":{"required":false,"basis":"无需特定业务数据的依据","missing":[]},"steps":[{"keyword":"Given","text":"..."}]}]}`，通过 `--steps` 传入。CLI 继续执行缺失操作／预期补全、原文核对、审阅与落盘。

```bash
browser-test feature gen --cases /tmp/cases.json --steps /tmp/steps.agent.json --draft cases.agent
```

### Gherkin 生成最佳实践

以下业务例子说明语义、数据与来源审查要求，不是当前 CLI 的可执行样例清单。生成时还须按 `feature rules` 的句式能力检查；无法等价表达的预期保留 TODO，不能用历史 Agent 模式的验收替代当前规则支持。

`feature rules` 包含调用方起草时应参考的最佳实践；通过文件通道请求起草时也会携带同一份规则。结果必须回传规则输出中的 `rulesVersion`；缺少 `dataReview`、前提混写登录与导航、待确认问题笼统（不足 10 字）的草案会被拒绝，需按报错重写。

生成面向前端冒烟测试：断言限定为页面可见的文本、控件状态、列表和展示数值，不生成状态码、响应体字段、数据库或后台日志断言。每个 Then 只验证一个结果，其他结果用 And 拆开；点击、输入、提交等操作属于 When。禁止“正常显示”“处理成功”“页面正确”等模糊判据，改为明确的区域、对象、字段及期望值或状态；已确认的提示文案“保存成功”可以作为精确文本断言。

页面效果不明确时，起草 Agent 优先请调用方补充操作后的实际页面截图、对象及其认可的正确效果；已有明确资料无需重复提供。截图需结合需求或用户确认作为验收依据，不能从当前页面推断正确性、保存持久化或全部分页内容。原文只有后台预期时，保留来源并询问对应页面结果。缺失依据在生成阶段提出具体 TODO，不交给执行器猜测。`feature rules` 内置多结果拆分、操作与状态分离、保存提示、筛选范围、数值和跨页比较的好坏示例，示例数据不可直接用于真实场景。这些是起草规则，不代表 CLI 已对任意自然语言完成语义校验。

一个步骤表达一个可独立核验、独立定位失败原因的业务事实或操作。登录状态、所在页面和目标记录等不同职责的前提分别写为 Given/And，避免商品定位失败时被混同为登录失败。例如原文“已登录中台，进入供应链商品库管理列表，通过商品编码 260sup06594 定位测试商品”可拆为：

```gherkin
Given 已登录中台
And 进入供应链商品库管理列表
And 通过商品编码 260sup06594 定位测试商品
```

不按逗号机械拆分，同一对象的编码等限定信息保留在一起。原文明示的搜索、点击等操作使用 When/And，每条预期独立表达可观察结果。拆分应保留原文语义、业务限定、操作顺序及操作与预期的对应关系，不补造按钮、数据或预期；无法确定时仍标为待确认。该规则用于指导生成，不自动改写已有文件。

每条起草结果还需提供生成阶段字段 `dataReview: { required: boolean, basis: string, missing: string[] }`，包括 `--steps` 的每条 cases 项。它按场景审查数据依赖，不按业务关键词判断。`basis` 说明已确认的数据来源或无需特定数据的理由，`missing` 是仍需用户补充的具体问题。程序自动将这些问题转成 TODO；遗漏或无效的审查同样产生 TODO，避免直接显示“无待确认项”。数据审查字段不写入最终 feature，处理 TODO 后不会自动重复添加。该校验能保证提出审查要求，不能证明模型的审查结论正确，仍需核对其依据。

生成时还应检查断言所需的对象、比较基准和取证来源：

| 容易产生歧义的描述 | 应从原文保留或向用户确认的信息 |
| --- | --- |
| 打开佣金查看，展示佣金数据 | 精确入口名称、目标商品、结果页面的识别依据；“佣金设置”不能代替“佣金查看” |
| 仅展示成功添加的 SKU | 哪个业务库、哪些 SKU 已成功添加、在哪里核验该状态、检查范围是否覆盖分页或虚拟列表 |
| 仅展示匹配所选属性的数据 | 实际选择值、SKU 与属性的对应关系、结果范围；不能用筛选后的列表反推正确答案 |
| 会员价增加 10 元，佣金计算正确 | 业务库与 SKU、修改前值的来源、计算公式及影响结论的单位和舍入口径 |
| 与业务库实际价格一致 | 比较双方的页面、同一业务库与 SKU、字段、记录基准的先后顺序 |
| 存在超级管理员或部分保存失败的数据 | 可核验的账号角色、测试数据及准备方式；Given 不授权自动创建数据 |

例如，入口展示属于原始需求时，可将入口与点击后的结果分开验证。以下是表达模板，其中商品、入口和结果页面标识都须由需求或用户确认；结果页标题不能按当前实现猜测：

```gherkin
When 展开商品编码 260sup06594 的操作菜单
Then 操作菜单包含“业务库商品佣金查看”入口
When 点击“业务库商品佣金查看”入口
Then 展示该商品的业务库商品佣金查看页面
```

对“仅展示成功添加到业务库的 SKU”，如已确认业务库 A 的成功集合是 SKU-A、SKU-B，且可在该业务库商品详情核验，可写成：

```gherkin
Given 已在业务库 A 的商品详情核验测试商品成功添加的 SKU 集合为 SKU-A、SKU-B
When 查看该商品在业务库 A 的佣金数据
Then 业务库 A 的佣金展示结果中不包含 SKU-A、SKU-B 以外的 SKU
```

这里的名称和集合仅用于示例，不能直接写入真实用例。“仅展示”约束结果没有无关成员，不自动意味着成功集合全部展示；如果原文还要求全部展示，应另行保留该预期，并明确全部分页或虚拟列表的检查范围。若原文没有提供成功集合或核验来源，应保留原需求并添加具体问题，例如 `# TODO(确认): 请确认目标业务库、成功添加的 SKU 集合及核验页面`，不能从佣金页面本身推导成功集合。

执行器采集输入框实际值、所属行及列名，并采集页签和单选分段控件的选中状态。透明单选框通过关联的可见标签点击，执行前重新核对目标未变化。详情页未展示商品编码时，可回到同一份用例已确认的同站点入口查询，从唯一编码所在行进入详情，并以本场景实际导航链路核验对象关联；不从相似 SKU 或地址数字猜测。

报告中的“证据不足”不一定意味着用例不清晰。输入框值未采集或未关联到对应 SKU、页面遮挡、加载未完成、分页遗漏和采集截断都属于执行取证问题；这些问题应在执行器处理，不能通过放宽预期来消除。生成阶段只对缺失的业务口径标待确认，不将不可见等同于不存在，不虚构账号、记录、数值或接口取证能力。

写操作的引导同样前移到生成阶段。起草时检查当前 When 是否明确对象、修改内容、提交范围，并为对应 Then 保留可观察的完成结果。缺失时具体询问，例如“取消哪个业务库的勾选，是否保存，完成后应核验什么状态”，不要仅提示“写操作依据不足”。已有状态属于 Given，实际修改属于 When；And 继承最近的步骤语义，Then 后的保存操作须重新写 When。以下仅为对象和预期均已确认后的示例：

```gherkin
Given 业务库 A 的 SKU-A 会员价为 100 元
When 将业务库 A 的 SKU-A 会员价改为 110 元
Then 业务库 A 的 SKU-A 会员价输入框显示 110 元
When 保存业务库 A 的 SKU-A 会员价修改
Then 页面提示保存成功
```

没有确认保存需求时，不得自行添加最后两步；“保存成功”提示文案也须有原文或用户确认依据。取消选择的原文若只有“取消一个本次不调整的业务库”，应保留步骤并添加 `# TODO(确认): 请明确取消选择的业务库或唯一选择规则、是否保存及取消后的预期状态`。已有清晰的对象或唯一规则时，不重复询问。

“打开佣金设置抽屉”或“进入修改页面”仅描述导航，不能因为入口名称含“设置/修改”就要求用户授权写入。运行时的 `sourceText` 和 `expected` 是执行器内部动作协议，分别承担当前 When 原文依据和单次动作结果核验；用户不需要将这些字段写进 Gherkin，也无需在 When 重复全部 Then。生成引导可以提前暴露用例缺项，但不能代替执行器修复错误分类或漏填协议字段，也不取消运行时对实际动作的校验。

### 逐项确认

> **📷 提供截图能帮助更准确地修复 TODO：可在与 Agent 的对话中附上对应操作后的页面截图，并说明操作、目标对象及你确认正确的效果，帮助补全步骤、定位控件和确认预期文案。截图是可选补充，已有清晰资料无需重复提供。**

`--draft` 仅在 `.browser-test/features/` 写出 `<草案>.preview.feature`（Gherkin 预览，待确认项带 `# TODO(确认 #编号)`）。用 `feature todos <草案>` 查看每项待确认内容及所在场景的完整步骤，用 `feature resolve <草案> <编号> keep|delete|"<完整步骤>"` 每次处理一项并刷新预览；处理后编号可能变化，须重新列出。

已由当前 Agent 起草步骤后的终端交互：

```bash
browser-test feature gen --xmind cases.xmind --steps /tmp/steps.agent.json
```

逐项处理语义 TODO，输入完整替换步骤、`keep` 确认现有文字或 `delete` 删除；随后展示完整差异，输入 `yes` 才写入。取消或错误返回 2，不把草案当作已确认用例。原文多行按步骤拆分，页面名称保持自然语言，缺少 URL 可保存草案，但须在生成阶段确认后才能落盘为最终用例。相同模块路径下重名用例拒绝生成，须先区分来源。

Agent 或非交互环境分阶段操作：

```bash
browser-test feature gen --xmind cases.xmind --draft cases
# 向用户展示原文和草案；按回答修改步骤，清除已解决的 todo 或删除获准删除的步骤
browser-test feature gen --review cases
# 用户确认完整差异后追加 --yes 落盘
browser-test feature gen --review cases --yes
browser-test feature gen --review cases --merge --yes
browser-test feature gen --review cases --overwrite --yes
```

`--draft` 在 `.browser-test/features/` 排他创建可编辑预览，不会写最终 feature。`--review` 不带 `--yes` 时仅在终端展示差异。草案或已有文件变化后须重新审阅。所有待确认项必须处理完毕，才能落盘；成功写入后自动删除草案预览。

同一模块路径的用例合并为一个 feature，模块路径作为 Feature 名，文件头为 `# source: <文件> / <模块路径>`；文件名在单场景标题与来源名一致时优先使用该业务场景名，否则使用去重后的模块路径（为空则使用场景标题），不追加来源后缀；来源保留在正文。名称超过 64 个字符时截短并追加摘要，同批目标重名时拒绝写入。步骤文字若未在原文中找到会标为待确认。仅输出来源注释、Feature、Scenario、原文已有优先级和 Given/When/Then/And，不新增业务字段。

`--review` 会在终端展示差异，不额外写入 diff 文件。已有文件默认只展示差异且不覆盖；显式传入 `--merge` 时保留已有同名场景并追加缺失场景，传入 `--overwrite` 时以本次审阅内容整体覆盖。两种策略都必须配合 `--review`，并在确认后加 `--yes` 才会写入。首次创建仍使用排他写入避免并发覆盖。

`--cases <用例 JSON>` 可替代 `--xmind`（`--xmind`/`--cases`/`--workflow`/`--review` 恰选其一），用法与 `--draft`、`--review` 相同；JSON 中标注“需确认”的内容会生成待确认项，`file` 作为来源。

草案格式为 `{ source, scenarios: [{ title, modulePath, priority?, steps: [{ keyword, text, todo? }] }] }`。这是生成阶段的审阅协议，不是第 4 步的 Gherkin 解析器。语义忠实度需人工核对；AI 输出错误或不完整时返回 2，不回退为伪造结果。

### 整文件确认

不希望逐项交互时，使用 `--direct` 一次性创建按模块拆分的 `.feature` 文件：

```bash
browser-test feature gen --cases /tmp/cases.json --steps /tmp/steps.agent.json --direct
```

该模式跳过地址和语义的逐项确认，所有不确定内容以 `# TODO(确认)` 留在 Gherkin 中，调用方直接编辑整个文件。它与最终落盘模式一样不会覆盖已有 `.feature`。只要文件仍含 `# TODO(确认)` 或 `# 待确认`，后续 `run` 就会列出文件与行号并停止；全部清除后才进入执行阶段。全部清除后，`run` 在真实 Web 环境执行，并输出结论与证据报告。

### 页面地址确认与复用

Web 草案生成时自动按应用、页面和环境合并地址问题，优先使用同批已确认地址，再读取 `.browser-test/features/` 中的最终 `.feature`。唯一匹配直接复用；缺失或冲突留待确认。不会读取预览草案、含待确认项的场景或符号链接，也不会猜测域名、拼接路由。

```bash
browser-test feature addresses cases
browser-test feature addresses cases --id 1 --url 'https://example.com/products'
# 原文身份不明确时，在确认地址时补齐；环境不同须明确指定
browser-test feature addresses cases --id 1 --url 'https://example.com/products' --application '中台管理系统' --page '供应链商品库管理列表' --environment '测试'
```

命令更新草案及预览，返回剩余地址分组和已确认地址来源。一次确认应用到该组所有场景；每个最终场景保存独立的地址 Given 和页面来源注释。仍缺地址时拒绝落盘，整体审阅与 `--review --yes` 流程不变。已有文件不覆盖。

Agent 步骤 JSON 可提供 `platform: "web" | "miniprogram" | "unsupported"`，以及 `visit: {application, page, environment?}`（仅提取原文身份）。旧草案默认 Web，常见“已登录应用”“进入页面”句式可自动提取；无法明确识别时通过上述参数确认。小程序明确标为 `miniprogram`，不要求 URL。

步骤 JSON 的每条用例还可附带 `role`（执行身份，如账号或权限集合，仅原文明确时填写）。一次运行只能使用一个登录态，因此不同 `role` 的场景在预览与落盘时会拆成独立 feature（文件名追加 `__role-<身份>`，Feature 名带“（身份：…）”），它们都派生自同一份草案：修改待确认项后重新预览/审阅即可同步，不要手改派生文件。

### Web 浏览器模式

Web 验证默认使用有头浏览器，会打开可见窗口，方便需要登录时人工接管。想在后台运行且不弹出浏览器窗口，可以在调用 Skill 时明确要求使用无头模式，例如：

> 用 browser-test 以无头模式执行 `.browser-test/features/example.feature`。

Skill 会为本次 `run` 追加 `--headless`。无头模式仍会尝试复用登录态，但无法人工接管。如果需要手动登录，请使用默认有头模式运行。

### Web 登录态复用

每次 `run` 启动前会清理当前项目上一轮记录的托管浏览器，再创建独立会话；只复用登录态，不保留旧标签页或表单内容。会话记录保存在登录态目录的 `browser-test-sessions.json`，配置回退及站点切换创建的会话也会登记，便于异常退出后在下次运行时清理。browser-test 使用独立的浏览器命名空间，不清理 browser-opt 或外部 Chrome。默认模式下，请勿在同一项目并发执行托管流程，后一次运行会清理前一次的浏览器。

`run` 默认从 `BROWSER_TEST_AUTH_STATE_DIR` 或调用目录下的 `.browser-test/states/` 加载按入口 origin 命名的 `browser-test-<主机>-<端口>-<hash>.json`。两个工具默认互不查找对方目录，`BROWSER_OPT_AUTH_STATE_DIR` 不影响 browser-test；需要复用其他目录的已有文件时使用 `--state`。没有自动文件时导入 Chrome `Default` profile；自动文件加载失败或登录态失效时，只尝试一次 profile 回退。回退会关闭旧实例，重新打开已确认入口并重新采集页面证据，仍需登录时人工接管。

可用 `--keep-previous-browser` 跳过启动前的旧窗口清理；旧会话仍会记录，之后默认运行时统一清理。该参数不改变本次运行结束时的关闭行为，也不表示允许并发执行流程。通过 Skill 调用时，在 prompt 中说明“保留之前的浏览器窗口，不清理”即可由 Agent 追加该参数。

```bash
browser-test run .browser-test/features/example.feature
browser-test run .browser-test/features/example.feature --profile Work
browser-test run .browser-test/features/example.feature --state .browser-opt/states/browser-opt-default.json
browser-test run .browser-test/features/example.feature --no-state
browser-test run .browser-test/features/example.feature --keep-previous-browser
```

`--profile` 接受 Chrome 配置名称或路径，默认 `Default`。指定其他配置时，自动文件的摘要同时区分 origin 与 profile，避免复用默认账号的缓存。profile 导入失败会改用干净窗口，并按需人工登录；无头模式无法接管时 BLOCKED。

`--state` 必须指向已有文件，其优先级高于 `--profile`，失效时也不自动切换 profile。`--no-state` 禁用加载、保存和 profile 导入，与 `--state`、`--profile` 互斥。不会自动发现 browser-opt 按 profile 命名的 state 文件，但两者可通过显式路径互用。state 先在 `about:blank` 加载，再打开用例入口。

profile 导入后首次确认已进入入口站点的非登录页面时保存；人工接管恢复后确认离开登录页时也保存。直接复用 state 成功不覆盖原文件。配置导入成功不代表用例登录前提通过。普通登录前提依据当前已展示的受保护业务表单、列表或操作控件核验，且不能出现登录界面或登录失效提示，不强制要求用户名或头像；系统标题、网址、导航菜单或空页面框架不能单独作为登录证据。步骤明确要求特定账号、角色或权限时，仍须核验对应证据。切换实例不重放之前的业务写操作。

文件包含明文凭证，保存权限为 `0600`，请保持 `.browser-test/` 被 Git 忽略；自定义目录也应忽略。报告和日志只记录来源与加载、回退、复核、保存结果，不记录 state 内容。保存失败不会改变用例结果。

图片上传步骤支持 HTTP(S) 图片 URL，例如 `When 上传“商品白底图”，图片URL为“https://example.com/image.jpg”`。执行器按原文顺序下载并验证图片，通过已观测的文件输入上传；隐藏输入通过关联上传区域定位，表格控件保留行和列上下文。批量上传在同一步提供全部 URL，可使用支持多文件的输入框，或通过同一字段内按顺序排列的多个上传槽位完成；多槽位会逐一等待新增预览，失败即停止且不重发，并按实际槽位数计入动作预算。每次最多 10 张、单张不超过 20 MiB，下载共用最多 60 秒且受剩余步骤预算限制，并遵守控件的 `accept` 类型限制。临时素材由浏览器会话保留，关闭会话后清理。上传属于写操作，必须由当前步骤明确要求；命令报错后不自动重发，文件选中或命令成功不能替代页面上传结果核验。

### 执行中的进度反馈

`run` 实时输出场景序号与标题、当前步骤序号与原文行号、执行阶段、步骤结果和耗时。场景结束汇总结果、通过数与未执行数；失败或受阻会立即显示原因，后续跳过的步骤也会说明原因。等待页面或 TypeSafe 判定时，约每 15 秒输出当前阶段和累计耗时，直到该步骤结束；同步浏览器命令占用期间的提示会在命令返回后继续。所有进度同步保存在 `trace.log`。

通过 Skill 执行时，Agent 会转达新场景、当前步骤、结果和受阻原因；长时间等待时至少每 30 秒更新一次，连续快速通过的步骤可合并反馈。

草稿编辑以 `<草案>.preview.feature` 为唯一依据，支持通过 diff-review 调整完整内容。审阅和最终生成直接读取当前预览，保留步骤、SKU、业务库、注释及顺序，不读取旧临时 JSON。已有同名预览不会被新建草稿覆盖；目标文件存在且未指定覆盖或合并时保留预览并提示。待确认项以正文标记为准，不以文件头的历史计数为准。

## 微信开发者工具模拟器

使用本机 wechatide 和 Node.js 24+。0.4.2 是适配基准，工具版本有差异时仍会检查项目列表和模拟器当前页。无需单独安装 Agent Skill。配置 TYPESAFE_API_KEY，先在开发者工具内打开目标项目、登录业务账号并进入已确认页面。工具不会打开、刷新或编译项目。多项目须用绝对路径消歧。只有用户确认项目及当前构建为测试环境后，才能指定测试项目变量。

```bash
export BROWSER_TEST_MINIPROGRAM_TEST_PROJECT="/absolute/path/to/test-project"
browser-test run .browser-test/features/example__miniprogram.feature --project "$BROWSER_TEST_MINIPROGRAM_TEST_PROJECT"
```

生成器在 `# source:` 下方统一写入 `# 执行平台: web` 或 `# 执行平台: miniprogram`。旧版场景标识仍可读取，未声明平台的文件默认使用 Web。同一文件的平台声明必须一致。小程序场景使用 `Given 本次小程序页面为 "pages/example/index"` 或可核验的页面特征。路由只用于匹配，不自动跳转。小程序禁止混用浏览器、登录态和窗口参数。

小程序路由比对、整行命中或经同一可见容器回读和同行布局复核的「页面包含／页面显示」、无范围限制的唯一点击、名称完全匹配的输入和唯一勾选由本地规则判定，报告标记为 `rule`。点击后须观察到页面编号或文本变化，输入和勾选须回读结果。带范围的点击、输入框名称部分匹配、视觉判定仍使用 TypeSafe。运行前仍需配置密钥。

支持文本、输入回读、唯一目标点击、可识别的弹层及勾选状态检查。屏外、虚拟列表、未知自定义组件或无法证明的布局均可能受阻。每次步骤观测按编号保存模拟器当前可视区域到 `shots/`，报告关联截图、路由、页面栈和证据来源。本地整屏截图可能包含地址、电话或验证码等敏感信息，分享前请脱敏。整屏图不会随判定请求发送，视觉判定只发送裁取的导航栏标题或弹层区域。无法确认依赖前提时停止。
