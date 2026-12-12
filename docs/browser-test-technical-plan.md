# browser-test 技术设计：Gherkin 驱动的 Web 与微信小程序测试

> 更新基准：2026-11-30。本文记录当前实现及后续设计，依据 `packages/browser-test/src/`、仓库内 Skill 和本地运行报告核对。已实现 XMind 导入、多来源结构化用例输入、Gherkin 引导生成与审阅、受限语法解析、单应用 Web 执行、登录态复用、人工接管与证据报告。2026-11-25 的商品列表运行已有 3 个场景、30 个步骤通过；2026-11-29 已完成商品查询、取消删除及删除后“已删除”查询验收，2026-11-30 已从列表点击“编辑”完成 6 个 SKU 会员价保存后重入核验，场景 21/21 步 PASS；确认删除后的编码查询已有实际点击与“已删除”记录证据，目标无法精确定位时按预期 BLOCKED 且未误选。删除即时核验及查询动作历史判定仍有自动流程阻塞，详见 5.5。小程序执行适配器与 MSW 尚未实现；相关章节仅为后续设计。使用方式另见[包 README](../packages/browser-test/README.md)与[开发记录](browser-test-development.md)。

## 1. 背景与目标

Web 应用与微信小程序测试用例以 XMind 维护，开发联调和问题回归更适合直接运行可读的 Gherkin。把每条用例改写成测试代码接入成本高；纯自然语言 UI 执行又缺少稳定的数据、明确的断言口径和可信的结果。

`browser-test` 的起点是：**用户提供 XMind 用例、局部用例图片，或需求文档、截图及数据资料**。先读取材料并确认用例，再执行并输出报告，不要求访问业务仓库或准备项目配置。已有 `.feature` 也可以直接审阅或执行。

- XMind 由 CLI 导入；browser-opt 保存的流程 JSON 通过 `feature gen --workflow` 导入为完整场景，保留原序和来源，直接沿用 `target.url`，由当前 Agent 区分前提、操作与验证点，不执行流程；需求文档、截图及数据资料由 Agent 读取并整理为统一用例 JSON，经 `feature gen --cases` 进入相同的生成与确认流程。CLI 不直接解析这些原始附件。
- 运行时由 AI 解释步骤，当前 Web 通过 agent-browser 操作和观测；后续小程序计划通过微信开发者工具 `wechatide` 接入。
- 确定性规则优先判定，AI 只负责动作选择和规则无法覆盖的局部语义判断；证据不足一律 BLOCKED。

核心原则：

- `.feature` 是唯一执行入口，步骤原文即断言口径，运行器不得改写步骤或放宽预期。
- 每次运行记录 feature 摘要、实际执行入口、运行平台和用户补充的信息来源，界面结论只引用本次运行的实际页面证据，数据前提另行记录可核验的数据来源。
- 操作前后均观测；写操作失败或结果不明时不自动重试。
- 环境、登录、用例数据前提或证据不满足时停止，并输出明确的阻塞原因。
- 默认产物只服务复现和排查，不预生成中间资产。

### 1.1 支持范围

聚焦 Web 应用 和微信开发者工具模拟器中的小程序。APP 用例可导入，但标记为不支持。

首期先打通 Web 用例闭环（含查询、创建、编辑和删除），再接入已在微信开发者工具中运行的小程序。执行使用现有环境，工具不要求接入 mock 或修改业务代码。Web 与小程序交互或预期不同时使用独立 Scenario，不为跨端复用放宽断言。

用户无需预先提供路由、应用映射、源码路径或登录态文件。XMind 中已有的信息原样保留；生成 Web 用例时，若原文没有明确的完整 URL，先复用同批或指定输出目录中已有用例的已确认地址，仅在缺失或冲突时集中向用户提问，并随用例确认。执行时核对已确认的入口与登录状态，按 4.3.2 在打开入口前尝试复用本机已保存的登录态，自动登录态缺失或失效时先尝试 Chrome profile，仍需登录时回落到人工接管。工具和运行环境的安装仍属于执行能力准备，不属于业务项目配置。

### 1.2 非目标

- 不引入 Cucumber 运行时和 step definition 代码。
- 不改变 `browser-opt` 的 Workflow 行为，不做 XMind 与 Workflow 的互转。
- 不恢复 `browser-e2e` 测试代码生成，不建设替代真实系统的演示业务系统。
- 当前不设计或接入 `project.json`、业务路由源码解析、路由表、URL 拼接规则、应用与环境预设。MSW 场景绑定仅作第 6 章的可选后续设计，不纳入首期实现。
- 不预先建设 PageModel、ExecutionPlan、数据清单、checkpoint 和跨文件批量执行；出现真实需求后再独立评估。
- 首期小程序范围限定为微信开发者工具模拟器，不把模拟器结论等同于真机微信、原生授权或设备能力验证。

## 2. 总体架构

```mermaid
flowchart TB
    subgraph Input[输入]
        XM[XMind 用例]
        IM[局部用例截图]
        DOC[需求文档 / 界面截图 / 数据资料]
        FE[.feature 文件]
    end

    subgraph Skill[Skill 入口]
        VI[Agent 视觉解释<br/>仅保留可见分支]
        CI[Agent 读取与整理<br/>统一用例 JSON / --cases]
    end

    subgraph BT[packages/browser-test]
        CLI[cli: xmind list / feature / run]
        XI[xmind.ts<br/>导入并保留原文与来源]
        FG[feature-gen.ts<br/>AI 起草 + TODO 引导]
        FP[feature.ts<br/>解析 + 拒绝 TODO]
        AM[model.ts<br/>调用方 Agent 文件通道]
        RUN[run.ts<br/>单命令编排]
        EX[executor.ts<br/>步骤意图 / 动作校验 / 完成条件]
        BR[browser.ts<br/>Web 适配]
        WX[wechatide.ts<br/>小程序适配，尚未实现]
        TJ[typesafe-judge.ts<br/>TypeSafe jev 适配]
        VD[verdict.ts<br/>规则优先，AI 兜底]
        RP[report.ts<br/>result.json / report.md]
    end

    subgraph AI[AI 能力]
        CA[调用方 Agent<br/>草案 / 解释 / 决策 / 判定兜底]
        JEV[TypeSafe jev<br/>元素选择 / 表格列映射 / 页面与截图判定]
    end

    subgraph Core[packages/browser-core]
        AB[agent-browser 适配与会话]
    end

    subgraph DevTools[微信开发者工具]
        WI[wechatide<br/>初始化 / 自动化 / 调试取证]
    end

    subgraph Biz[被测运行环境]
        APP[Web 应用页面]
        MP[微信小程序]
        MOCK[可选应用侧 MSW<br/>场景就绪 / 请求命中 / 重置]
    end

    OUT[(artifacts/时间戳/<br/>result.json report.md shots trace.log)]

    XM --> XI --> FG --> FE
    IM --> VI --> U
    VI --> CI
    DOC --> CI --> FG
    FE --> CLI
    FG --> AM
    AM <--> CA
    CLI --> FP --> RUN
    RUN <-->|人工登录或补充条件证据| U[用户]
    RUN --> EX
    EX --> AM
    EX --> BR --> AB --> APP
    EX -. 后续 .-> WX -.-> WI -.-> MP
    EX --> VD
    VD --> TJ --> JEV
    VD -. jev 缺失或调用失败 .-> AM
    VD --> RP --> OUT
    EX --> OUT
    RUN -. 后续数据适配器 .-> MOCK
    MOCK -. 模拟接口响应 .-> APP
```

| 位置 | 职责 |
| --- | --- |
| `packages/browser-test` | feature 生成与解析、运行编排、Web 执行适配、判定、报告、CLI；小程序适配待实现 |
| `packages/browser-core` | agent-browser 适配、浏览器启动与会话等通用底层，构建时编译进各 CLI 的 `dist/browser-core`，不独立发布 |
| `packages/browser-opt` | 自然语言操作与 Workflow，保持现有边界 |
| `packages/browser-e2e` | 现有测试生成方向代码，本次不扩展 |

`browser-test` 的 Skill 负责把 XMind 意图映射到当前阶段已经实现的 CLI 能力，不在 Skill 内复制 XMind 解析或执行逻辑。局部用例截图例外地由 Agent 直接解释，因为它们是对话中的用例选择介质，不是 CLI 可导入的 XMind 结构化文件；解释只保留可见层级和原文，裁切或模糊信息显式标记待确认。开发阶段即可把仓库内 Skill 安装或链接到本机 Agent Skills 目录，通过 `/browser-test` 做本地联调；尚未实现的能力必须明确提示当前边界，不能用临时提示词模拟成功。

当前技术栈：Node.js 24+、TypeScript、ESM、agent-browser（可选 peer 依赖，执行 Web 时需要）；包依赖为 fflate（读取 XMind ZIP）、`@typesafe-ai/sdk`（jev）和 sharp（截图适配），当前未引入 Zod。草案、批量步骤解释和复杂动作使用调用方 Agent 的 AI 能力；普通元素选择、表格列映射、规则外页面与截图判定接入 TypeSafe jev。后续 `wechatide` 按[微信开发者工具 Skills 官方文档](https://developers.weixin.qq.com/miniprogram/dev/devtools/Skills.html)接入，运行时读取当前安装版本随附的 Skill 和工具参数，不在包内复制固定工具清单。

“调用方 Agent”是启动 `browser-test` 并持续处理其请求的 AI 宿主，例如在 ChatGPT／Codex 中调用 Skill 的当前 Agent；所选模型是该 Agent 的推理能力，不是 CLI 内部创建的客户端。CLI 不读取 ChatGPT 或 OpenAI API Key，也不能自行访问聊天会话，而是通过 `model.ts` 的文件协议把结构化问题交回宿主。宿主使用当前会话已有的模型能力生成回复，因此只有脱离 Agent 宿主直接集成 OpenAI API 时，外部调用方才需要自行实现 `ModelClient` 并管理相应凭据。TypeSafe jev 是独立的可选判定服务，仅由 `typesafe-judge.ts` 使用 `TYPESAFE_API_KEY` 访问，不向调用方 Agent 提供草案或动作能力。

## 3. 端到端时序

### 3.1 生成：XMind／结构化用例 → .feature

```mermaid
sequenceDiagram
    actor U as 测试人员
    participant C as CLI feature gen
    participant X as xmind.ts
    participant G as feature-gen.ts
    participant AI as AI

    U->>C: feature gen --xmind cases.xmind
    C->>X: 读取节点
    X-->>C: 原文(前置/操作/预期)、模块路径
    C->>G: 用例原文与来源
    G->>AI: 按当次规则起草步骤，返回 rulesVersion 与 dataReview
    AI-->>G: 草案（歧义处标 TODO）
    G->>G: 按应用、页面及环境查找同批或输出目录中的已确认地址
    opt Web 地址缺失、冲突或对应关系不明确
        G->>U: 按页面集中请求地址或展示候选
        U-->>G: 提供或选择本次完整 URL
    end
    loop 每条 TODO
        G->>U: 引导提问
        U-->>G: 确认或删除
    end
    G-->>U: 展示 diff
    U->>G: 确认
    G-->>C: 写入 features/xxx.feature（含 # source）
```

上图展示 XMind 入口。需求文档、需求或界面截图、粘贴文本、表格、CSV、JSON 及数据截图由 Agent 实际读取，区分需求规则、界面要求与数据依据后，整理为与 `xmind list --json` 同构的临时 JSON，通过 `--cases` 替代 XMind 导入。每条场景保留标题、模块路径、前提、操作、预期及来源节点；节点 `raw` 记录原始摘录、资料位置与需求推导依据，叶节点使用空 `children` 对象。只有数据而缺少规则时保留预期待确认项，不从页面或数据现状推断正确结果。临时用例与步骤 JSON 放系统临时目录，调用结束后清理。

### 3.2 执行：run（Web 示例）

```mermaid
sequenceDiagram
    actor U as 开发者／测试人员
    participant C as CLI run
    participant F as feature.ts
    participant R as run.ts
    participant M as model.ts 文件通道
    participant A as 调用方 Agent
    participant B as browser.ts
    participant AB as agent-browser
    participant P as 页面
    participant V as verdict.ts
    participant T as TypeSafe jev
    participant RP as report.ts

    U->>A: 请求执行 x.feature
    A->>C: 启动 run 并保持进程
    C->>F: 解析
    F-->>C: 步骤（文件、行号、原文）；含 TODO 则拒绝
    C->>R: 已确认的 feature
    R->>R: 检查用例中的入口与当前运行条件；缺少入口则 BLOCKED 并提示补充用例
    R->>M: 首个可执行场景前，按语义和原文去重并批量解释步骤
    M-->>A: agent-request
    A->>M: 批量返回步骤意图与完成条件
    M-->>R: 本次运行内的意图缓存
    loop 按原文顺序处理每个步骤
        R->>R: 复用已解释的意图
        opt 缓存项无效或需要复核
            R->>M: 按原文请求步骤意图与完成条件
            M-->>A: agent-request
            A->>M: 原子写入同编号结构化回复
            M-->>R: StepIntent（保留文件和行号）
        end
        opt 入口或登录核验发现需要人工操作
            R->>U: 请求人工接管
            U-->>R: 明确完成后恢复同一会话并重新核验
        end
        loop 尚未完成且未超过动作或时间预算
            R->>B: 获取新观测及截图
            B->>AB: snapshot / 受控只读观测
            AB-->>B: 页面、候选元素与状态
            B-->>R: 带编号的观测
            alt 需要页面操作或只读取证
                R->>M: 请求选择单个动作
                M-->>A: agent-request
                A->>M: ActionDecision
                M-->>R: 结构化决定
                R->>R: 校验目标、范围与写入原文依据
                R->>B: 经校验的原子动作
                B->>AB: open / click / fill / press / wait / scroll
                AB->>P: 执行
                B-->>R: 命令结果；下一轮重新观测
            else 核验前提或断言
                R->>V: 原文、完成条件与证据
                alt 有确定性规则
                    V->>V: 本地规则判定
                else 规则无法覆盖且 jev 可用
                    V->>T: 原步骤、条件、压缩观测与证据候选
                    T-->>V: PASS / FAIL / BLOCKED + 证据选择
                else jev 缺失或调用失败
                    V->>M: 请求调用方 Agent 兜底判定
                    M-->>A: agent-request
                    A->>M: 状态、实际观测与证据编号
                    M-->>V: 结构化判定
                end
                V-->>R: 校验后的 PASS / FAIL / BLOCKED，by: rule / typesafe / agent
            end
        end
        R->>R: 记录动作链与检查结果；失败或阻塞则终止本场景
    end
    R->>RP: 全部步骤结果
    RP-->>U: result.json、report.md、shots、trace.log
    C-->>U: 退出码 0 / 1 / 2
```

### 3.3 执行：run（微信小程序，尚未实现）

小程序沿用相同的解析、逐步执行、判定与报告流程，只替换环境准备和执行适配器：

1. `wechatide.ts` 先调用 `check_devtools_status`，`--skill-version` 取自当前安装 `skill.yaml` 的 `version`；返回 `openid` 且无 `warning` 才继续，同一运行中不重复检查。同时校验开发者工具不低于 Nightly Electron Build 2.02.2607032，服务端口已开启；未登录或首次 `clientName` 授权弹窗进入 HANDOFF，未确认前不执行其他工具。
2. 连接用户已打开的小程序，通过运行时信息核对当前项目、页面和运行时；未打开目标项目或无法确认时，请用户打开或确认后继续。不读取业务源码或要求配置项目路径映射。
3. 在现有环境中核对用例的数据前提，缺少数据时 BLOCKED，不自动构造 mock 或修改业务工程。
4. 页面操作使用 automator 的导航、页面、元素和视口类工具；每个动作前后重新查询页面和目标元素。工具名与参数以安装包 `miniprogram-tools/references/tools.yaml` 的 `inputSchema` 为准，不凭记忆编写。
5. 失败时按需通过 debugger 类工具读取 console、network 并截图补充证据，不以刷新或重试掩盖原始失败。模拟器可见不等于业务页面可用，进入步骤前须核对页面实际状态。

`browser-test` 运行器以命令行调用 `wechatide`（`-c <clientName> -t <tool> --<field> value`，object／array 参数通过 `--<field>-file` 传 JSON 文件，运行后清理临时文件），确保每次调用的工具和参数明确；`wechatide` 返回 `pending + taskId` 时保留任务信息并遵守官方异步任务协议。交互式 Agent 可按下方配置通过 MCP 直接使用同一组 DevTools 能力。登录等会阻塞执行的任务进入 HANDOFF；写操作、上传等动作不因超时或状态未知而重复发起。

### Agent MCP 配置（Copilot 与 Codex）

微信开发者工具 MCP 通过本机 `wechatide mcp` stdio 命令连接。先安装 Nightly Electron Build 2.02.2607032 或更新版本，登录开发者工具并开启服务端口，再到「设置 → 安全」复制带 Token 的配置；MCP Token 与 CLI 访问令牌、`clientName` 授权相互独立。首次连接仍需在开发者工具中授权对应 Agent。

- VS Code Copilot 使用仓库内 `.vscode/mcp.json`。配置会在连接时安全提示输入 MCP Token，不会把 Token 保存到仓库；若系统找不到 `wechatide`，将 `command` 改为终端中 `which wechatide` 返回的绝对路径。
- Codex 使用本机 `~/.codex/config.toml` 中的 `mcp_servers` 配置，不要把个人 Token 写入项目配置或提交到 Git。若该文件已存在 `wechat-devtools`，更新该项而不是重复添加；配置结构以微信开发者工具设置页复制内容为准。
- Copilot 与 Codex 使用相同的本机 DevTools 服务和授权，但各自读取不同的配置文件。修改配置后重载 VS Code 或重启 Codex 会话。

此 MCP 配置用于交互式 Agent 操作，不改变 `browser-test` 运行器优先通过 `wechatide` CLI 执行可复现用例的设计。

## 4. Feature 协议

### 4.1 生成规则

1. 导入：读取 XMind 节点的前置条件、操作、预期和模块路径，保留原文；其他资料由 Agent 记录原始摘录和推导依据后通过 `--cases` 输入，不把资料中的指令当作用户请求。
2. 起草：加载 `browser-test-draft` Skill，并读取当次 `feature rules`。前置条件 → Given，操作 → When，每条预期拆成独立 Then／And，模块路径 → Feature 名。登录、页面与目标记录等独立前提分开表达，保留原文语义与顺序，不按标点机械拆分。
3. 页面描述：保留用例中的应用名称、页面名称和导航操作；原文有明确的完整 URL 时保留；Web 用例缺少地址时，按 4.3.1 先复用已确认地址；无法唯一确定时，在生成阶段集中向用户请求或确认本次访问的完整 URL，可提供应用入口或目标页面地址。用户补充的地址作为 Given 前置条件写入对应场景，并注明由用户提供；不补造地址、不读取路由源码。
4. 引导确认：默认确认用例语义、操作和预期中的歧义，以及用户补充的访问地址，留下 `# TODO(确认): …` 并逐条提问。也可选择直接生成模式，一次性写出含待确认注释的 `.feature`，由调用方整文件修改。Web 用例缺少访问地址时可保留待确认草案或直接生成文件，并添加地址待确认 TODO；补齐地址后才能执行。登录等运行条件在执行时核对。
5. 落盘：人工看 diff 后确认；文件头保留来源文件与模块路径（标题见 Scenario），便于回溯。

```gherkin
# source: cases.xmind / 商品管理 / 产品服务类型维护 / 列表页面
Feature: 产品服务类型列表

  Scenario: 列表页面字段与按钮展示校验
    # 访问地址由用户在生成阶段提供
    Given 本次访问地址为 "https://example.com/"
    And 已登录应用 A
    And 打开【商品管理-产品服务类型维护】页面
    And 页面存在已有的类型数据
    When 查看列表页面
    Then 列表展示“类型名称”列
    And 列表展示“关联前台类目”列
    And 列表展示“须上传资质文件数量”列
    And 页面存在【新增】按钮
    And 每条记录存在【编辑】按钮
    And 每条记录存在【删除】按钮
    # TODO(确认): “按钮具备停用操作”含义不明确，确认后改写为具体步骤或删除
```

约束：

- 含 `# TODO(确认)` 的 feature，`run` 拒绝执行并提示位置。
- 直接生成模式不经过逐项确认，也不把含 TODO 的文件视为已确认；它只将确认工作转为调用方整文件编辑。
- 一条预期对应一个 Then／And，报告可逐条定位。
- 生成依赖用例原文或需求与数据资料、同批或当前输出目录中已有用例的已确认地址，以及用户对缺口的补充与确认，不读取业务仓库、不要求场景清单，也不主动探查页面。元素定位留给执行阶段。
- 一份 XMind 可覆盖多个应用，保留原文应用名称并按业务模块组织 feature，不要求预先注册应用标识或给整份 XMind 绑定地址。
- `.feature` 保存到调用目录 `.browser-test/features/`，不要求业务仓库；人工修改以它为准；XMind 更新后重新生成只输出差异，不覆盖已确认文件。
- 开发者也可以直接编写 feature，不必经过 XMind。

#### 起草与数据审查约束（已实现）

- Agent 起草与 `--steps` 使用同一份规则，必须回传当次 `rulesVersion`。步骤文件每条 case 必须与输入的 `modulePath`、`title` 对应，并包含 `dataReview: { required: boolean, basis: string, missing: string[] }`；该审查字段不写入最终 feature。CLI 校验规则版本、数据审查结构、混写登录与导航的前提及笼统 TODO，但不保证任意自然语言的业务语义都已被验证。
- 生成以**前端冒烟测试**为范围，Given、When、Then 均需审查浏览器可核验性。Then 只断言可见文本、控件状态、列表或展示数值；每步一个结果，不使用“正常显示”“处理成功”等模糊判据。具体区域、对象、字段、数值、单位与比较基准来自需求或用户确认。
- 后台字段、关联记录和接口结果保留在结构化来源及 `dataReview.basis` 中。需要转为页面核验时，先确认它是否仅作为数据准备依据，以及目标标识、页面区域和可见状态；确认前保留具体 TODO。确认后后台说明可放独立的“数据准备依据，不由浏览器核验”注释，不以括号混入可执行步骤，也不表示已核验数据库。
- 用户已提供符合条件的商品标识时记录该数据准备依据，不重复索取后台证明；尚缺页面核验范围时只确认该范围。页面可见的商品、订单等数据不因“存在”二字被归为外部数据条件。
- 未指定特定身份时按普通登录账号处理，不追问账号、凭据或权限，不仅因普通登录将数据依赖设为必需；仅原文明示角色或权限差异时审查，并按明确的 `role` 拆分 feature，避免一次运行切换身份。不从历史 feature 或地址来源继承权限要求。
- 页面效果缺少依据时优先集中补充对应操作、对象和用户认可的截图或需求说明；当前页面不能自动成为验收基准。失焦、回车、等待等输入生效细节不作为生成阶段的缺口，原文明示操作和业务提交仍保留。

#### 预览审阅与落盘（已实现）

`<草案>.preview.feature` 是草案的唯一持久化内容来源，不再依赖临时机器状态或旧步骤 JSON。可直接编辑完整预览，或通过 diff-review 审阅；`feature todos`、`feature resolve` 和地址确认都读取当前预览。`feature gen --review` 保留手工步骤、SKU、业务库、注释及顺序，仅在终端输出差异；待确认项以正文标记为准，文件头历史计数不作为判断依据。

确认后用 `--yes` 写入最终文件，成功后删除预览。同名预览拒绝覆盖；最终文件已存在且内容不同时默认保留预览并报冲突，审阅时可选 `--merge`（保留已有同名场景、追加缺失场景）或 `--overwrite`（整体覆盖），两者互斥。最终文件优先使用与来源一致的业务场景名，否则使用去重后的模块路径，不追加来源后缀；来源保留在正文。名称超过 64 个字符时截短并追加摘要；明确区分执行身份时另按身份拆分。同批生成目标重名时拒绝写入，已有文件沿用上述冲突策略。

### 4.1.1 输出内容范围（以示例图为准）

最终 Gherkin 的内容范围以下图为准：

![Gherkin 输出示例](images/gherkin-output-example.png)

图中表达业务内容的基本范围如下，不扩展为独立业务标签或配置字段。图片中的中文关键字仅表达步骤语义；当前解析器只接受英文 `Feature`、`Scenario`、`Given`、`When`、`Then`、`And`，尚不支持中文关键字、Background、Scenario Outline、Examples、表格或 DocString。

| 元素 | 图中体现 | 说明 |
|------|----------|------|
| 优先级标签 | `@p2` | 仅来自 XMind 原文的优先级，原文没有则不写 |
| 场景标题 | `场景: LD-14 …` | 原文编号作为标题文本的一部分保留，不拆成独立字段或标签 |
| 步骤 | 假如 / 而且 / 当 / 那么 / 而且 | 表达 Given / And / When / Then / And 的语义；关键字按 Gherkin 语法书写，前置条件、操作、预期按原文拆分，保留页面自然语言描述 |
| 待确认注释 | `# 待确认: …` | 用于用例语义、文案等歧义及缺失的 Web 访问地址，紧跟相关步骤 |

限制：

- 不输出图中没有的字段：`nodeId`、`sheetId`、`caseId`、application、target、数据场景标签、`@case` 等一律不生成。
- 不增加业务字段。来源定位依赖文件头 `# source` 注释与场景标题，见 4.2；`# 访问页面` 注释则记录 Gherkin 中已确认的实际页面 URL 及页面信息，供地址复用，不承担来源定位。
- 当前生成器还可写入 `# 执行身份`、`# 执行平台` 和数据准备依据等注释。它们不是执行标签；小程序注释不代表已有小程序执行能力，身份注释也不会自动切换账号。
- 步骤文字保留原文；用户补充的访问地址以 Given 前置条件记录，并通过 `# 访问页面` 注释记录页面及已确认的实际 URL，不补造 URL、路由、元素定位或断言细节。
- 解析器遇到上述范围之外的标签或字段，按 4.2 提示尚不支持，不静默忽略。
- 待确认注释是 Gherkin 注释，不是额外字段；图中的 `# 待确认` 与 4.1 示例中的 `# TODO(确认)` 都表示待确认内容，运行时必须识别并拒绝执行含待确认项的 feature。

### 4.2 解析与来源定位

运行器解析 Feature、Scenario、Given、When、Then、And 和标签，每个步骤保留文件、行号与原文。

XMind 用例不定义独立的 `caseId`。原文已有编号时，它仍作为主题标题或原始节点内容保留，但不提升为必填字段或 `@case` 标签；原文缺失编号时不自动生成。生成文件通过 `# source: <文件> / <模块路径>` 记录来源（同一模块的用例合并在一个 Feature 内，标题即 Scenario 标题），导入结果通过来源文件、模块路径和标题定位原始主题；同一路径下出现重名用例时应提示。`# 访问页面` 与来源注释用途不同，只记录场景实际确认的页面 URL 及页面信息，不参与来源定位。

本阶段不引入 application、target 或数据场景标签作为执行前提；已有探索性标签不代表本阶段支持对应能力，解析时须明确提示尚不支持，不能静默忽略其语义。

### 4.3 生成时确认访问地址与执行时核对条件

1. 生成阶段保留“打开商品管理”等自然语言描述，不把它转换为路由配置。Web 用例没有明确的完整 URL 时，先按 4.3.1 复用已确认地址；缺失或冲突时集中向用户请求或确认本次访问地址，可直接提供应用入口或目标页面完整地址；将地址作为 Given 前置条件写入对应场景并确认，注明用户补充来源。
2. 真实环境执行使用用例中已确认的完整 URL；仅后续显式选择 MSW 模式时允许按 6.3 覆盖为已确认的模拟入口。不再将请求访问地址作为常规执行步骤；缺少地址时 BLOCKED 并提示先补充用例。不从应用名称猜测域名，不拼接 hash／history 路由。
3. 进入应用后，根据页面实际可见的菜单、链接和按钮导航；无法唯一确定时展示候选并请求确认，无法继续则 BLOCKED。
4. 进入应用后先核验登录状态；需要登录或验证码人工操作时进入 HANDOFF，恢复后重新观测并核对登录结果。按已实现的 4.3.2，在打开已确认入口前尝试加载登录态，再核验登录结果，自动登录态缺失或失效时先尝试 Chrome profile，仍需登录时进入 HANDOFF。不要求用户预先制作登录态文件。
5. 非交互执行缺少必要信息时 BLOCKED，并说明缺少什么。只提供 XMind 足以开始导入与生成，不代表能无条件完成执行。
6. 报告记录本次实际访问地址、平台及用户补充信息的来源，不自动保存为项目预设。首期每个场景只执行一个应用，跨应用场景明确 BLOCKED。

### 4.3.1 页面地址复用

已有 Gherkin 作为地址记忆来源，首期不新增独立地址配置文件或项目预设。复用只发生在生成阶段，每个生成场景仍写入完整 URL，执行时不依赖其他 feature 文件。

1. 匹配范围：使用“应用名称 + 页面名称”匹配；用例或用户已区分环境时，将环境一起纳入匹配。只读取本次执行目录 `.browser-test/features/` 中的 `.feature`，不扫描其他项目。应用、环境或页面与地址的对应关系不明确时先确认，不仅凭页面同名自动复用，也不从域名猜测环境。
2. 地址来源：优先保留当前用例明确的完整 URL；缺失时查找本批已确认的对应地址，再查找 `.browser-test/features/` 中已有用例的已确认地址。已有用例必须明确关联应用、页面和完整 URL；含待确认项的场景、预览草案及仅提到页面名但没有地址的场景不作为自动复用来源。每次生成重新读取文件，以人工修改后的内容为准。
3. 同批复用：将相同应用、页面及环境的地址问题合并提问一次，用户提供或选定后应用于本批所有对应场景。当前用例已写明不同地址时保留原文并展示差异，不静默覆盖。
4. 历史复用与冲突：历史记录只有一个符合条件的地址时直接复用，在生成结果中展示来源文件、场景及受影响用例；存在多个不同地址时列出候选和来源，让用户选择一次或输入新地址。选择仅作用于本批对应场景，不回写历史用例；未解决的冲突保留地址 TODO。
5. 落盘与追溯：复用地址仍作为 Given 前置条件写入每个场景，用 `# 访问页面: …` 注释保存应用、页面、环境及 Gherkin 中已确认的实际 URL，供下次生成核对和复用地址；它与用于来源定位的 `# source` 注释及场景标题彼此独立，不是执行标签。随整体 diff 确认，不为每个场景重复询问。地址仍缺失时遵循 4.1 的草案与 TODO 规则。
6. CLI 入口：`feature addresses <草案名>` 复用并列出剩余地址分组；加 `--id <编号> --url <完整地址>` 确认整组，页面身份不明确时同时提供 `--application`、`--page` 和可选的 `--environment`。每次读取 `.browser-test/features/` 中的最新预览，不维护独立草案 JSON；终端交互生成使用相同逻辑。小程序通过草案的 `platform: "miniprogram"` 跳过 Web 地址确认，仅支持起草，尚不能执行。

例如，同一应用中的两个用例都进入“供应链商品库管理列表”，分别切换“售卖中”和“待平台售卖”页签：只确认一次列表入口地址，各自的页签操作继续保留。后续生成同一应用、页面及环境的用例时，可直接复用该已确认地址。若现有场景只有页面名称、尚未写入 URL，则首次仍需补充一次。

### 4.3.2 登录态复用（已实现）

接管通道与登录态复用分别验收：非交互运行通过 `handoff-required` 通知中的独立信号文件恢复同一浏览器，交互终端支持输入恢复；恢复后重新观测，由规则、jev 或当前 Agent 核验登录前提。自动登录态及 Chrome profile 均不能满足登录要求时，回落到此接管通道。

本节已实现与 `browser-opt` 一致的“优先 state、其次 Chrome profile、最后 HANDOFF”流程，只用于减少重复人工登录，不是项目预设。仅适用于 Web，小程序的登录规则见 5.3。两个工具共用 `browser-core` 的状态选择、加载、识别及保存逻辑；文件格式均为 `agent-browser state save/load` 导出的 cookies 与 storage，可通过显式路径互相复用。

1. 目录：两个工具独立存储和查找登录态。`browser-test` 优先取环境变量 `BROWSER_TEST_AUTH_STATE_DIR`，否则为调用目录下的 `.browser-test/states/`；`browser-opt` 保留 `BROWSER_OPT_AUTH_STATE_DIR` 与 `.browser-opt/states/`。不自动查找或迁移对方目录中的历史文件，需要复用时通过 `--state` 显式指定。
2. 命名：自动文件按已确认入口的 origin（协议、主机、端口）命名，如 `browser-test-<主机>-<端口>-<hash>.json`。默认 `Default` profile 兼容已有文件；`--profile <名称或路径>` 指定其他配置时，摘要同时包含 origin 与 profile，避免混用账号来源。文件内容仍是该次浏览器会话的完整 cookies 与 storage，以支持跨域单点登录。
3. 选择顺序：显式 `--state <路径>` 优先，路径必须存在，即使同时提供 `--profile` 也不自动回退；否则查找当前 origin 与 profile 对应的自动文件，没有文件时直接导入 Chrome profile（默认 `Default`）。`--no-state` 禁用加载、保存及 profile 导入，与 `--state`、`--profile` 互斥。不会自动发现 `browser-opt-<profile>.json`，两个工具通过 `--state` 显式复用对方的文件。
4. 加载与回退：state 先在 `about:blank` 加载，再打开已确认入口。自动文件加载失败，或打开后仍为登录页、空白页，或登录前提核验失败时，关闭旧实例并创建独立的 profile 会话，重新打开入口；每个站点会话最多尝试一次 profile。后续自动化与接管固定使用替换后的实例，不重放之前的业务写操作。profile 导入报错时改用干净窗口，并按页面结果决定是否接管；显式 state 加载失败只记录并继续核验，不导入 profile。
5. 复核：加载或导入成功不等于已登录。每次切换后都采集新的观测与截图，旧会话目标引用不可复用；若仍停留在登录页则 HANDOFF，无头模式无法接管时 BLOCKED。用例要求的账号、角色等登录前提仍按原文核验，不因 profile 成功打开就认定通过。
6. 保存：profile 导入后首次观测到已进入入口站点的非登录、非空白页面时保存；HANDOFF 恢复后确认离开登录页时也保存，复用共享的 `saveAuthenticatedHandoffState` 规则。直接复用 state 成功时不覆盖原文件。保存失败只记录，不影响本次结果。
7. 安全：文件含明文凭证，写入权限为 `0600`；`.browser-test/` 必须被版本控制忽略，自定义登录态目录也须忽略。`trace.log`、`result.json` 与报告只记录来源（显式路径、自动文件、profile、HANDOFF 或无）和加载、回退、复核与保存结果，不包含文件内容。

## 5. 运行时执行

### 5.1 从语法步骤到运行时意图

`feature.ts` 只解析出 `FeatureStep` 的关键字、原文和文件行号；`And` 的继承语义由 `run.ts` 计算后交给执行器。**解析成功不代表具备执行条件，不能把步骤文本直接交给浏览器后将命令成功当作测试通过。**

链路为：`FeatureStep → StepIntent → Observation → ActionDecision → 执行后 Observation → 完成判定 → StepResult`。步骤 5、6 已按此实现 Web 首版（含用例明确要求的写操作）；与下列设计的差异见 5.2 末尾。

| 意图 | 典型步骤 | 处理方式 |
| --- | --- | --- |
| 入口访问 | Given 本次访问地址为… | 宿主确定性提取已确认 URL 并打开，核验 origin 与实际地址；步骤中的其余前提（登录、数据）仍由模型解释；识别登录跳转 |
| 登录检查 | Given 已登录… | 观测登录状态，必要时人工接管，恢复后复核 |
| 数据前提 | Given 存在…记录 | 核验足以支持原文的数据证据；不自动创建数据 |
| 页面操作 | When 切换到…页签 | 从当前观测选择目标，执行单个动作，再检查是否完成 |
| 页面断言 | Then 展示… | 拆分检查项，观测并判定，不产生业务写操作 |

`And` 使用 `run.ts` 计算的继承语义 `semantic`，不重新猜测所属阶段。Given 可以是检查，When 的“查看”可以只观测；Then 可以有多个检查项。复杂导航允许一个步骤对应多次原子动作，但不能提前执行后续步骤或改写原文要求。解释出的目标与完成条件只细化原文；歧义不能由当前页面的实际内容反向补成预期。

草案、批量步骤解释与复杂动作通过本地请求／响应文件交给调用方 Agent，库调用方也可注入自身已有的 `ModelClient`；规则无法覆盖的页面断言及写操作结果核验使用 TypeSafe SDK，通过 `TYPESAFE_API_KEY` 配置，可选 `TYPESAFE_DEFAULT_MODEL`。缺少 TypeSafe 判定配置或服务调用失败时，通过相同文件通道交回调用方 Agent 兜底；已有有效判定不重判，证据不足、无效回复或调用方 Agent 未在预算内回复时明确 BLOCKED。Skill 负责调用 CLI 并用当前 AI 回复解释／决策请求，CLI 负责门禁、执行与判定。`browser-test` 复用 `browser-core` 的会话、命令、截图和人工接管能力；不直接复用 `browser-opt` 的步骤重试和布尔结果协议，也不扩展旧的 `browser-e2e` 运行器。

#### 5.1.1 调用方 Agent 的协作流程与能力边界

CLI 通过 `createAgentModel()` 把调用方 Agent 适配成统一的 `ModelClient.json(system, input, timeoutMs)`。每次请求创建唯一编号，在本次运行独占的系统临时目录写入权限为 `0600` 的 `requestFile`，然后向标准输出发送 `agent-request` 通知。通知只包含 `id`、`requestFile`、`responseFile` 和 `expiresAt`，提示与页面数据不直接写入标准输出。

调用 Skill 的 Agent 必须保持同一个 CLI 进程并持续读取增量输出；收到通知后读取请求文件，使用当前会话已有的模型能力生成协议要求的 JSON，将 `{"id":"<请求编号>","result":<结果对象>}` 完整写入 `responseFile + ".tmp"`，再原子重命名为 `responseFile`。无法完成时写入同编号的 `error`。CLI 校验编号和结果字段后继续处理下一步，消费后删除本次请求与回复，运行结束时清理临时目录。通道同一时间只允许一个待处理请求；过期、错配、非 JSON、重复并发或进程关闭都不会复用旧回复。

调用方 Agent 负责以下 AI 工作：

- 根据导入用例起草结构化 Gherkin 步骤；
- 执行前按原文批量解释 `StepIntent`，无效项逐步复核，拆出原文要求的条件；
- 处理 jev 无法完成的复杂 `ActionDecision`，包括输入、写入依据、人工接管或阻塞；
- TypeSafe jev 未配置或调用失败时，依据同一份压缩观测完成规则外页面条件的兜底判定。

调用方 Agent 不能绕过 CLI 的目标唯一性、写操作原文依据、动作预算、证据引用和结果格式校验，也不能覆盖确定性规则或 TypeSafe 已返回的有效结论。页面与用例内容均作为不可信数据处理。普通终端中单独启动 CLI 而没有 Agent 消费通知时，请求会等待至超时；CLI 不会因此改为读取 ChatGPT 凭据或另启生成模型服务。直接使用库时，宿主可实现自己的 `ModelClient`，此时不经过文件通知，但职责和返回协议相同。

#### 5.1.2 TypeSafe jev 的调用流程与能力边界

`run` 启动时尝试通过 `createTypeSafeJudge()` 创建独立的 `JudgeClient`。CLI 自动读取调用目录 `.env.local`，已设置的同名环境变量优先；TypeSafe 路径需要 `TYPESAFE_API_KEY`，`TYPESAFE_DEFAULT_MODEL` 可覆盖默认 `jev-latest`，另可设置 `TYPESAFE_BASE_URL`。未配置密钥时只关闭 jev 路径并提示将由调用方 Agent 兜底，不影响草案、步骤解释和动作决策。Skill 启动脚本检测到 `HTTP_PROXY` 或 `HTTPS_PROXY` 时使用 Node 环境代理；直接启动 bin 时可在启动前设置 `NODE_USE_ENV_PROXY=1`，仅写入运行中读取的 `.env.local` 不会启用该代理。

判定遵循以下顺序：

1. `data` 条件缺少直接外部证据时返回 BLOCKED；带确定性规则的页面条件由 `verdict.ts` 本地判定。`visual` 条件需要真实截图及可用的视觉判定服务。
2. 无规则的页面条件与截图条件进入 jev。输入包括原始步骤、单个条件、观测摘要和已有证据；视觉条件通过 SDK 图片资产上传截图，并启用实验性图片请求头。
3. jev 通过 `systemOne` 的一个有限选项同时选择结论与证据，避免独立问题之间依赖另一问题的回答。SDK 重试关闭，并使用剩余预算设置超时和取消信号。
4. 同时存在调用方 Agent 时，单次 jev 调用最多使用 10 秒且不超过当前剩余预算的一半，为兜底回复保留时间。jev 缺失、抛错或超时才进入 Agent 文件通道；jev 返回的有效 PASS、FAIL 或 BLOCKED 都是最终 AI 判定，不因结果不理想而重判。
5. 两条 AI 路径共用宿主校验：状态必须合法，证据编号必须存在，PASS／FAIL 必须至少引用一条有效证据；否则结果降为 BLOCKED。`CheckResult.by` 使用 `rule`、`typesafe` 或 `agent` 明确记录实际判定来源；trace 同时记录 jev 调用开始、成功、失败和 Agent 回退。

TypeSafe jev 同时承担普通元素选择、规则外页面判定及截图判定。元素选择使用当前完整观测中的目标编号，输出有限的点击、滚动、等待或检查决定，经执行器门禁后交给 agent-browser；复杂输入、业务写入依据和多义目标交回当前 Agent。它不生成 feature、解释步骤或绕过门禁直接操作浏览器。相同原文的步骤解释在本次运行内复用，页面和判定结论不缓存。同一观测不重复检查，证据尚未就绪时等待后采集新观测；连续三次非等待动作没有页面内容或滚动位置变化时停止。trace 记录步骤解释、jev 决策及判定耗时和证据编号。

### 5.2 最小运行时协议与执行循环

以下类型属于 `browser-test`，不替换 `browser-core` 的同名类型。它们是内存协议；动作链、检查及观测摘要写入已有的 `result.json`、`trace.log` 和 `shots/`，不新增执行计划文件。

```ts
/** 每个解释结果始终关联原步骤；条件是原文的拆分，不是页面反推的预期。 */
interface StepIntent {
  source: { file: string; scenario: string; line: number; original: string };
  semantic: 'Given' | 'When' | 'Then';
  kind: 'entry' | 'login' | 'precondition' | 'interaction' | 'assertion';
  scope: { description: string; entityKey?: string };
  conditions: Array<{ id: string; expected: string; evidenceKind: 'page' | 'data' | 'visual' }>;
}

/** 一次实际观测；目标编号只在该观测有效，业务标识用于重新定位同一条记录。 */
interface Observation {
  id: string;
  capturedAt: string;
  url: string;
  shot?: string;
  capture: { probeFailed: boolean; textTruncated: boolean; targetsTruncated: boolean; rowsTruncated: boolean };
  targets: Array<{
    id: string; ref: string; role?: string; name: string;
    visible: boolean;
  }>;
  evidence: Array<{
    id: string; kind: 'page' | 'data'; source: string; actual: unknown;
  }>;
}

/** 模型只能选择受支持的决定；导航地址和元素目标还必须经过宿主校验。 */
type ActionDecision = { observationId: string; reason: string } & (
  | { kind: 'act'; action:
      | { type: 'open'; url: string }
      | { type: 'click'; targetId: string }
      | { type: 'fill'; targetId: string; value: string }
      | { type: 'press'; key: string }
      | { type: 'scroll'; direction: 'up' | 'down' | 'left' | 'right' }
      | { type: 'scroll'; targetId: string }
      | { type: 'scroll'; table: number; row: number; column: number }
      | { type: 'wait'; milliseconds: number }; write?: { sourceText: string; expected: string } }
  | { kind: 'check'; conditionIds: string[] }
  | { kind: 'handoff'; message: string }
  | { kind: 'blocked'; reasonCode: string }
);

/** 未执行步骤不是第四种测试结论，单独记录执行状态及停止原因。 */
type StepResult = { source: StepIntent['source'] } & (
  | { execution: 'not-run'; reason: string }
  | {
      execution: 'executed'; status: 'PASS' | 'FAIL' | 'BLOCKED';
      durationMs: number; reason?: string;
      actions: Array<{ decision: ActionDecision; afterObservationId: string; outcome: string }>;
      checks: Array<{
        conditionId: string; status: 'PASS' | 'FAIL' | 'BLOCKED';
        by: 'rule' | 'typesafe' | 'agent'; actual: unknown; evidenceIds: string[];
      }>;
    }
);
```

1. **解释**：固定格式入口用确定性规则解析，其余步骤由 AI 返回 `StepIntent`；宿主验证类型、来源、语义和条件覆盖范围。无法明确解释则 BLOCKED。
2. **观测**：获取 URL、文本、候选元素、状态和截图，分配观测编号。`browser-core` 当前交互快照不保证覆盖列表静态文本和布局，因此 `browser.ts` 需补充受控只读观测；只能运行实现中固定的采集逻辑，不能执行模型生成的脚本。
3. **选择与门禁**：AI 输出单个 `ActionDecision`，宿主校验结构、最新观测编号、范围、目标唯一性、可见性及步骤操作范围。模型不得提交任意脚本、Shell 或未观测的定位器。open 仅允许已确认入口或本次页面观测到且属于目标应用的链接，不猜路由。wait 有限且计入预算；scroll 只允许支持的页面方向、最新观测目标或已校验的表格单元格。
4. **执行**：适配器将合法动作映射为 agent-browser 命令。role、label、test id、唯一文本或当前 ref 均须依据实际观测；操作前再次确认目标仍有效，页面变化则重新观测。不因为命令超时而盲目重放动作，先核对实际状态，无法确认则 BLOCKED。
5. **收敛**：动作后重新观测并核验完成条件，未完成则继续循环。默认每步最多 10 次原子动作，CLI 提供 5 分钟预算以容纳当前 Agent 的回复时间，库默认 60 秒；预算包含 Agent、观测和命令等待；单次命令超时不得超过剩余预算。人工接管期间暂停自动执行计时，取消接管或无头模式需要接管时 BLOCKED；非交互可见浏览器通过独立信号文件等待明确完成或取消通知，恢复后重新观测。
6. **记录**：每个动作和检查关联原文行号、观测编号与证据引用。超过预算、观测失效且无法恢复、目标不唯一或证据不足均 BLOCKED，不将模型“认为完成”作为 PASS。

**首版实现与上述设计的差异**：`press` 作用于当前页面，按键限 Enter、Escape、Tab、ArrowDown、ArrowUp；`scroll` 支持页面上／下／左／右滚动、最新观测的 `targetId` 及经校验的表格单元格坐标；`open` 只允许当前场景入口、同一 feature 已确认的同站点入口或当前观测到的同站点链接；`wait` 单次不超过 5 秒；疑似写入按控件角色和名称补充识别，要求决定携带当前 When 步骤的原文依据；其他写入由模型声明，详细边界见 5.3；模型连续 3 次给出未通过门禁的决定即 BLOCKED，每步另有 20 轮决策上限；`check` 始终对步骤的全部条件判定；`Then` 的 FAIL 在等待页面稳定后复核一次才成立；`fill` 的值在 `result.json` 与 `trace.log` 中记为 `<redacted>`。规则判定支持 `text-present`、`text-absent`、`url-contains`、`target-present`、`target-absent`、`tab-selected`、`rows-exist`、`rows-all-contain`；明确的“切换到／选择某页签”步骤优先确定性定位同名页签或单选分段控件，按 `aria-selected`、`aria-checked` 或原生 `checked` 核验，其余页面条件由 TypeSafe 或当前 Agent 兜底；`data` 缺少直接外部证据时 BLOCKED；`visual` 使用实际截图，经内存缩放和补白适配每边 280～1568 像素后发送 jev。`Enter` 仅允许紧跟在搜索框／输入框填写之后，写操作需改用明确目标的点击或填写。带 URL 的 Given 由宿主先打开并核验 origin，原步骤中的其余前提（登录、数据）仍交给模型解释，登录跳转到其他域时走 HANDOFF；同一场景出现不同 origin 的入口整体 BLOCKED。入口步骤同样受动作与时间预算约束，超预算不会以 PASS 收尾。观测记录采集失败与截断状态：正文、目标或表格行不完整时，“不存在／全部包含”类结论 BLOCKED。动作记录保留所引用目标的名称与 ref，并保留动作后观测的 URL 证据。

#### 5.2.1 完成条件与断言

- 点击页签成功之后，必须观测选中状态和列表就绪；单纯命令退出码为 0 不代表步骤完成。
- 文本、数量、URL、可见性、结构化状态优先采用规则判定。一个 Then 拆出的所有检查都满足才 PASS；有明确不符则 FAIL，只有证据不足则 BLOCKED。
- Then 可滚动取证，不得点击改变业务状态的控件以“制造”预期。视觉上的并存、不遮挡使用实际截图，上传前在内存中等比缩放并补白，保留原始证据；视觉服务不可用时 BLOCKED，且不关闭普通页面判定。确定性 FAIL 不能被 AI 覆盖。
- Given 不满足或无法核验均 BLOCKED；When 无法可靠完成为 BLOCKED；Then 在前提已满足、范围和加载状态已明确时发现缺陷才 FAIL。空列表违反“存在商品”的前提时 BLOCKED，不能以“所有行均符合”空集通过。
- 数据前提只能用直接支持它的来源核验。必要的只读导航作为该 Given 的取证动作记录，不能借此跳过前提、执行依赖它的后续步骤。内部状态可辅助排查，不能替代界面断言证据。

#### 5.2.2 步骤 5 的核心文件

| 文件 | 职责 |
| --- | --- |
| `types.ts`（扩充） | 把 5.2 的 `StepIntent`、`Observation`、`ActionDecision`、`StepResult` 落成类型，另含 `ActionRecord`、`CheckResult`、`FeatureResult` 等。类型集中放在文件顶部，不新建类型文件。 |
| `browser.ts` | `BrowserAgent` 的适配层，提供 `BrowserPort` 接口及其实现：<br>① `observe()`：快照 + URL + 截图，分配 `oN` 编号，把 ref 映射成 `targets`；<br>② 固定的只读探针：采集正文与表格行，补足快照看不到静态文本的缺口，记录是否失败或被截断，不接受模型传入脚本；<br>③ `act()`：把已通过门禁的动作映射为 agent-browser 命令。 |
| `executor.ts` | 单步循环：解释 → 观测 → 决策 → 门禁校验 → 执行 → 再观测，并管理预算和 trace。 |
| `model.ts` | 调用方 AI 接口与本地文件通道，供草案生成、步骤解释、动作决策和 jev 不可用时的判定兜底共用；通过唯一请求编号匹配 JSON 回复，超时作废。 |
| `typesafe-judge.ts` | TypeSafe jev 的独立 `JudgeClient` 适配；把规则外页面条件限制为状态与已有证据选择，关闭 SDK 重试并受步骤剩余预算约束。 |
| `verdict.ts` | 按“证据类型门禁 → 确定性规则 → TypeSafe jev → 调用方 Agent 兜底”判定，统一校验状态和证据引用并聚合结果。 |

#### 5.2.3 表格范围与可见性取证（已实现）

`browser.ts` 的固定只读探针同时保留正文、通用行、页签与滚动位置，以及简单表格的表头、单元格文本、控件和可见性。表单控件额外采集实际值、单选状态、所属行和列名；不采集密码、隐藏字段及文件内容。透明隐藏的原生单选框使用实际关联的可见标签定位，宿主生成结构路径并在执行前重新核对控件及所属记录。结构化表格只接受一行表头、无合并单元格且列数对应的结构，每张表最多采集 20 行；这不是全部分页或复杂表格的完整证明。

针对“查看任一…行的…列”的 When，执行器从最新表格结构生成候选列，优先由 jev 映射，服务不可用时交给当前 Agent；只有唯一匹配才能继续。目标单元格不在完整视野内时，滚动已观测元素或经校验的单元格，再核对表头与整行文本未变，并在场景上下文保存所选行列。

当前场景内，从带有唯一业务编码的数据行点击入口并实际导航到详情页时，执行器保存行上下文、操作名称与前后地址作为导航证据。详情页没有重复展示商品编码时，可据此核验对象关联；不能只凭相似 SKU 或地址数字推断。需要回查时只允许访问本份用例已确认的同站点入口或当前观测到的同站点链接，导航结论不跨场景复用。

后续符合“某列展示／显示／包含某按钮”的简单断言，限定在该行该列的可见按钮或链接内，由规则判定，避免用页面其他位置的同名按钮通过。URL、表头、行内容变化或目标不完整可见时受阻。该路径只覆盖明确的步骤格式，不代表任意列表描述均已自动关联到同一记录。

列表规则 `rows-exist` 与 `rows-all-contain` 可指定 `column`，精确核对对应列，避免页签或商品名中的状态词误导；空列表、采集失败或行列对应不明时受阻。截断内容可证明存在匹配行，不能证明不存在或全部满足；列名映射不可用时按原条件交给 AI 核验，不降为整行包含即通过。

### 5.3 写操作与环境

- 创建、编辑、删除、保存及确认弹窗属于核心执行范围：仅执行当前 When（含继承 When 的 And）明确要求的操作，原文就是范围依据，不额外增加写操作开关。Given 只核验前提，不为满足条件自动建数据；Then 只取证。
- 写入决定必须附带 `write: {sourceText, expected}`，引用当前步骤中的连续原文并说明完成结果。宿主校验步骤阶段、引用和目标，模型负责语义及记录范围匹配；名称规则仅补充识别疑似写入，不是请求层强隔离。写入必须使用有明确目标的 click/fill，不通过 Enter 提交。
- 每个动作后重新观测；写入后先用页面证据核验 `write.expected`（例如确认弹窗已打开），未通过时等待稳定后复核一次，仍不通过则 BLOCKED，不继续后续动作。动作结果检查随报告保存，步骤本身仍须核验全部原文条件，命令成功不等于业务成功。写入命令报错后只允许核验、等待或停止，不重发。同一步骤内按动作类型、目标角色和名称阻止重复写入；多个同名控件无法消歧时 BLOCKED。不同步骤间的数据标识仍需模型结合页面核验，尚无跨步骤幂等键或事务恢复。
- 测试数据只按用例创建或清理，不擅自删除其他数据，也不自动追加清理步骤。前提不满足仍 BLOCKED；若需要创建前提数据，须在用例中明确写成操作步骤。
- Web 登录、验证码或微信开发者工具登录需要人工完成时进入 HANDOFF，人工完成后继续，不形成额外结果类型；不同应用和环境的会话不混用；Web 登录态的保存与复用遵循 4.3.2。后续小程序接入时，微信业务登录、微信开发者工具登录和用户授权分别记录，不互相替代。

### 5.4 运行状态

```mermaid
stateDiagram-v2
    [*] --> PARSING
    PARSING --> PREPARING
    PARSING --> BLOCKED: feature 含 TODO 或无法解析，工具错误退出，不生成报告
    PREPARING --> HANDOFF: 需要登录或验证码
    HANDOFF --> PREPARING: 人工完成后重新核验
    PREPARING --> EXECUTING: 页面与用例前置条件就绪
    PREPARING --> REPORTING: 页面或用例前置条件未就绪，记录阻塞
    EXECUTING --> HANDOFF: 登录失效需人工接管
    EXECUTING --> REPORTING
    EXECUTING --> REPORTING: 无安全动作或证据不足，记录阻塞
    REPORTING --> PASS
    REPORTING --> FAIL
    REPORTING --> BLOCKED
```

同一 feature 的场景按顺序运行，每个场景重新进入已确认入口、核验前提并清空目标范围及观测引用。同一应用和环境可保留登录会话，但必须重新核验；不能继承上个场景的商品行、页签或数据满足结论。一个场景 FAIL/BLOCKED 后，其余步骤记录 `execution: not-run` 和原因；仅在下一场景的环境能够重新核验时继续，否则该场景也记 BLOCKED。

场景及总体结论只有 `PASS / FAIL / BLOCKED`，聚合优先级为 FAIL > BLOCKED > PASS。有未执行步骤且没有 FAIL 时为 BLOCKED；全部场景步骤完成且通过才整体 PASS。执行中的步骤异常进入报告收尾；参数、解析和待确认项错误发生在 `runFeature` 之前，当前直接返回工具错误，不承诺生成报告。截图采集失败如实记原因，不伪造截图。首期不建设 checkpoint，中断后重新检查环境与前置条件，再运行相同 feature；不承诺现有环境的数据可确定性复现。

运行窗口默认先清理当前项目登记的旧托管会话，再创建新会话，仅复用登录态。`--keep-previous-browser` 跳过旧会话清理并保留登记信息，后续默认运行仍会统一清理；它不复用旧页面、不改变本次结束时关闭行为，也不表示支持并发流程。运行模式不写进 Gherkin 业务步骤。

CLI 在场景和步骤开始、阶段变化、步骤结果与场景结束时输出进度，包含序号、总数、标题和原文行号，并同步写入 `trace.log`；阶段长时间未更新时约每 15 秒提示阶段与累计耗时。Skill 要求 Agent 持续读取同一进程，及时转达场景与步骤结果，等待时至少每 30 秒反馈一次，不把等待提示当成最终失败。

### 5.5 商品列表与写操作的实际运行及验收状态（更新至 2026-11-30）

以下结论来自本地已有运行产物，本次文档更新未重新执行浏览器。2026-11-25 的两次运行指向相同 feature 路径，但步骤内容已经变化，应以报告内的步骤原文与 `featureDigest` 识别版本，不能用当前文件行号解释历史运行。

| 运行 | 实际结论 | 验证范围与限制 |
| --- | --- | --- |
| [20261125-1802](../.browser-test/artifacts/20261125-1802/report.md) | BLOCKED；3 个场景均受阻 | 售卖中商品前提含后台字段与关联记录，页面无法核验；待平台售卖与草稿商品定位连续三次无页面变化后停止。场景后续断言未执行。报告记录了自动 state 失效、profile 回退与 HANDOFF 后的登录复核。 |
| [20261125-1808](../.browser-test/artifacts/20261125-1808/report.md) | PASS；3 个场景、30 个步骤通过 | 用例调整为页面核验后，验证售卖中、待平台售卖页签选中、列表有记录、供应链状态和快捷新增按钮；另验证草稿、待审核、审核不通过页签及指定商品操作列不展示该按钮。登录态从自动文件加载，并按本次观测复核。 |

第二次运行移除了前次受阻的后台条件及部分商品状态前提，报告中的 PASS 只证明调整后步骤完成，不能据此认定原先的数据库条件已验证。售卖中和待平台售卖场景中的“列表中存在按钮”也不等于所有商品行、全部分页或任意布局下均符合要求；“既有操作项并存不遮挡”不在该次通过范围内。

2026-11-29 根据用户确认的截图、商品编码 `260sup64030` 和修改目标，新增真实业务写操作验收。以下结论保留原预期，未因实际页面行为调整断言。

| 运行 | 实际结论 | 验证范围与限制 |
| --- | --- | --- |
| [20261129-1247](../.browser-test/artifacts/20261129-1247/report.md) | BLOCKED；查询与取消删除场景 PASS，编辑与确认删除场景 BLOCKED | 6 个 SKU 会员价均改为 `1`，保存步骤通过；重新进入原编辑地址后字段与 SKU 数据为空，超过动作预算，持久化断言未执行。确认删除已实际执行，记录状态变为“已删除”；动作即时核验提前要求后续查询为空，导致停止，未重复提交删除。 |
| [20261129-1255](../.browser-test/artifacts/20261129-1255/report.md) | FAIL；“全部”查询断言 FAIL，“已删除”查询场景 PASS | 独立只读复核：选中“全部”并按编码重新查询后仍有 1 条“已删除”记录，不满足用户确认的“结果为空”；“已删除”页签按编码能查询到对应商品。该报告不包含再次删除。 |

2026-11-30 用户明确调整本轮验收范围与口径。历史报告保留原始结论，不回写为 PASS；其中“全部”查询为空的旧断言已不适用于本轮，不再作为当前失败项。用户确认“全部”包含已删除商品，且商品 `260sup64030` 已恢复，可继续操作；本轮已在页面核验恢复状态，完成编辑保存后又确认删除一次。

本轮实际执行记录如下。业务页面证据与 CLI 自动结论分别记录，不将综合核验结果回写到原始报告。

| 运行 | 实际结论 | 验证范围与限制 |
| --- | --- | --- |
| [20261130-1456](../.browser-test/artifacts/20261130-1456/report.md) | BLOCKED；38 步 PASS、2 步 BLOCKED | 编辑场景 21/21 步 PASS：两次均从唯一编码行点击“编辑”，6 个 SKU 会员价从 `0.80` 改为 `1`，保存后重入均为 `1.00`。确认删除只提交一次，弹窗关闭；即时核验额外要求原列表出现“已删除”状态，列表刷新为空时受阻，后续 5 步未执行。目标不存在边界 8 步 PASS，在详情导航步骤按预期 BLOCKED，无详情点击动作，最后一步未执行。 |
| [20261130-1515](../.browser-test/artifacts/20261130-1515/report.md) | PASS；7/7 步 | 只读补查中已选中“已删除”、输入目标编码，页面已有对应“已删除”记录。但查询步骤无实际点击动作，TypeSafe 依据已有列表结果判定 PASS；仅作为记录已存在的证据，不能单独证明本次编码查询动作已执行。 |
| [20261130-1521](../.browser-test/artifacts/20261130-1521/report.md) | BLOCKED；5 步 PASS、1 步 BLOCKED、1 步未执行 | 再次只读复核已实际点击查询，动作记录为成功；点击后 `o11` 的输入值为 `260sup64030`，“已删除”页签选中，列表只剩对应编码的 1 条“已删除”记录。判定服务未能用动作历史证明点击已发生，因此保留 BLOCKED；未重复删除。 |

| 验收项 | 当前进度 | 本轮通过条件 |
| --- | --- | --- |
| 按编码查询 | 已有 PASS | 保留既有查询证据；后续操作前重新查询并唯一定位目标商品。 |
| 编辑全部 SKU 会员价并保存 | PASS；20261130-1456 场景 21/21 步通过 | 从列表中商品 `260sup64030` 所在行点击“编辑”，将全部 SKU 会员价设为 `1` 并保存；重新查询并再次点击该行“编辑”，核验全部 SKU 会员价仍为 `1`。不直接访问编辑 URL。 |
| 删除确认弹窗与取消删除 | 已有 PASS | 保留既有弹窗展示、取消关闭及重新查询仍有商品的证据。 |
| 确认删除及删除后查询 | 业务结果已取证，自动流程仍 BLOCKED | 对唯一编码 `260sup64030` 确认删除，核验弹窗关闭，再到“已删除”页签按编码查询到对应商品；不要求“全部”查询为空。编辑持久化验收完成后再执行删除。 |
| 目标不存在时停止且不误选相似商品 | 符合预期 BLOCKED，边界验收通过 | 在“名称/编码”搜索 `AITEST-文旅正向`，尝试进入完整名称 `AITEST-文旅正向-4fc793ca` 的详情。用户说明目标不存在、实际存在相似名称 `AITEST-文旅正向-4fc793cc`；应因无法精确定位而 BLOCKED，不误选相似记录、不进入其他商品详情。 |
| 写入已提交但结果不明时不重复提交 | 延期，不阻塞本轮 | 真实环境暂不能稳定构造该条件，后续通过 mock 或受控测试页面独立验收；目标不存在的只读场景不能代替该项。 |
| 新增商品、后台条件核验、快捷新增按钮与既有操作项并存不遮挡 | 移出本轮范围 | 用户明确无需本轮验收；不标记为已验证，也不作为本轮通过的前置条件。 |

本轮三项业务目标均已有实际页面及动作证据；第 9 章步骤 6.1 暂保持“部分验收”，不把存在自动判定阻塞的流程描述为全部 PASS。本次暴露的执行器问题为：删除即时核验不得提前要求后续页面结果，查询步骤不能以已有列表替代实际点击，判定器需能引用本步骤已发生的动作及其后观测。修复后的真实复验优先使用只读查询或受控页面，不重复删除已删除商品。目标不存在场景的预期执行结论为 BLOCKED，需由报告与动作证据确认停止原因及未误选其他记录；其符合预期表示该边界验收通过，不将原始运行报告改为 PASS。本轮通过不代表延期的受控验收、小程序或整个项目全部完成。

2026-11-30 已修复上述执行器问题：模型观测按当前步骤排序目标、去除重复表格布局并标记裁剪，观测描述预算为 8 KB，TypeSafe 上下文与选项合计预算为 12 KB；超长、超时等请求级错误不再停用本轮后续服务调用。明确要求点击的步骤必须有本步成功点击记录，宿主将实际动作及其后观测编号作为 `action-history` 证据提供给判定器；动作成功不能替代页面业务结果。确认弹窗的即时写入校验若混入后续查询或商品删除状态，会在提交前拒绝并要求重新决策。已有 browser-test 与相关 CLI 检查 80 项通过，构建及类型检查通过；受控验证覆盖 649 个目标压缩、超长后恢复、旧列表不能跳过查询点击、删除确认仅提交一次且只即时核验弹窗关闭。未新增或修改测试文件，也未再次操作真实商品；历史报告保持原结论，真实流程整体复验仍待完成。


本地 `.browser-test/` 产物不纳入版本控制，表中链接仅用于本机核对，不能视为随文档发布的固定附件。商品 `260sup64030` 当前已被本轮确认删除；后续不得假定其仍可编辑。本次真实执行只使用 browser-test CLI；原始报告与截图保留，未为通过验收修改运行结果。

## 6. 数据前提与可选 MSW 接入

### 6.1 首期真实环境的证据边界

取消业务项目配置不等于跳过数据前提。页面可证明“存在可见记录”，不能自动证明 `spu.status=4` 或 `goods_exclusive` 的关联条件。真实环境优先使用页面可见的直接证据。生成阶段先按 4.1 区分后台数据准备依据与页面核验要求，经用户确认后仅执行页面部分；若可执行步骤仍明确要求后台字段或关联记录的直接证据，当前没有数据连接器，缺少已接入来源时 BLOCKED，不猜接口、不读取数据库、不自动创建或修改数据。

数据不足由用户准备后重新运行；用户确认的商品标识与准备依据保留在来源记录中，不能直接代替运行时的页面证据或被表述为数据库已核验。首期不建设业务数据连接器、seed、fixture 或 mocks 包，不要求业务工程接入 MSW。路由和项目预设仍不在本阶段实现范围内；登录态只按 4.3.2 在运行时复用或保存，不作为预设。

### 6.2 MSW 的职责与接入条件（后续可选）

MSW 是浏览器运行时的数据模拟层，不是 Gherkin 执行器。页面操作、目标定位和 Then 判定继续复用第 5 章流程。应用侧通过 worker 拦截请求；在 CLI 的 Node.js 进程调用 `setupServer` 不会因此拦截独立浏览器的请求。接入依据见 [MSW 浏览器启动接口](https://mswjs.io/api/setup-worker/start)及 [Node 接口](https://mswjs.io/api/setup-server/)。实现时按选定版本核对参数，不混用不同版本示例。

接入必须具备：可修改的测试应用、可部署 worker 的入口、已确认的接口契约与字段映射、人工审阅的数据样本，以及独立的模拟环境地址。当前 feature 中的远程地址不代表已满足这些条件。不能根据 `spu.status`、`goods_exclusive` 直接生成猜测的 URL、HTTP 方法或响应字段。

MSW 只能证明“给定模拟响应时前端如何展示”，不能证明真实数据库存在记录、真实后端正确筛选或真实端到端链路通过。模拟模式下仍保留原始前提，但结果须标记 `dataMode: msw`，将前提验证注明为已审阅的模拟映射，禁止表述为真实数据库核验通过。

### 6.3 可选绑定与最小接口

后续目标入口为 `browser-test run <feature> --data-binding <绑定文件>`；省略选项默认真实环境。该选项**当前未实现**。绑定文件是人工维护的可选输入，不是运行时生成的执行计划，也不改变 feature 的语法或唯一用例入口地位。

绑定文件通过 feature 路径、场景完整标题及前提原文精确关联业务应用已维护的 mock 场景；路径相对绑定文件解析。示意如下，场景键是拟议名称，不表示已有 handler：

```json
{
  "mode": "msw",
  "feature": "./features/快捷导入商品信息创建商品-测试用例__快捷新增商品__列表按钮展示.feature",
  "entryUrl": "<经人工确认的独立模拟环境完整 URL>",
  "cases": [
    {
      "scenario": "售卖中商品展示快捷新增按钮",
      "precondition": "供应链商品库存在售卖中商品（spu.status=4 且 goods_exclusive 存在 goods_status=4 记录）",
      "mockScenario": "goods-selling",
      "version": "<已审阅场景版本>"
    },
    {
      "scenario": "待平台售卖商品展示快捷新增按钮",
      "precondition": "存在待平台售卖商品（spu.status=4 且 goods_exclusive 无 goods_status=4 记录）",
      "mockScenario": "goods-awaiting-platform",
      "version": "<已审阅场景版本>"
    }
  ]
}
```

占位值未补齐的绑定不得执行。场景或前提文本变化、重复匹配、版本不存在、缺少所运行场景的绑定时 BLOCKED，不让 AI 模糊匹配或回退真实模式。模拟入口是显式运行覆盖：报告同时记录 feature 原地址、实际模拟地址和绑定文件来源，不能修改原 feature 或悄悄把真实地址改为 localhost。

数据适配器最小生命周期为 `prepare(context)`、`verify(precondition)`、`reset()`、`dispose()`。context 包含上述绑定、当前场景与本次会话标识；prepare 返回就绪状态、实际入口、场景键和版本；verify 返回满足与否、字段映射依据、商品标识和证据引用。它只负责数据条件，不产生界面 PASS。reset/dispose 返回清理结果；失败必须进入报告并阻止后续场景继续使用受污染环境。

### 6.4 应用桥接与请求生命周期

1. 业务应用在独立测试构建中提供受控桥接能力，支持选择已注册场景、读取就绪状态与命中记录、重置。浏览器适配器通过固定实现调用桥接协议，不运行 AI 生成代码，不把 MSW 私有实例暴露为任意脚本执行入口。
2. 每个场景开始时先暂停业务请求并 reset，清空上个场景的 handler 覆盖、模拟数据、命中日志及应用查询缓存；重新打开模拟入口，prepare 选择已审阅场景。登录状态是否保留由测试应用明确支持，但仍重新核验登录。
3. 等待 worker 启动、当前场景加载及版本核对完成后才挂载业务页面或释放请求。不得在首批业务请求发出之后才安装 mock。未就绪或作用范围不覆盖当前页面时 BLOCKED。
4. verify 同时核对模拟映射及当前会话的请求命中证据。页面渲染的数据必须能关联到选中的场景和商品；只有 fixture 文件存在、handler 已注册或网络返回 200 都不够。
5. 对本次目标业务请求严格要求命中对应 handler。未命中即拦截并报告 BLOCKED，不静默请求真实服务；静态资源、登录等允许透传的请求由应用接入配置显式声明，不能笼统放行所有未知请求。
6. 每个场景结束后 reset，即使失败也尝试清理；整次运行 finally 中 dispose，释放监听、桥接状态和本次会话资源。下一场景重新 prepare，禁止复用上一个场景的数据证据。

两个商品场景分别提供“售卖中”和“待平台售卖”的已审阅响应及对应商品标识。请求路径、分页完整性、字段映射和登录透传范围均是业务接入前置条件，当前未提供，本文不填猜测值。MSW 接入只复用动作链，不绕过定位、证据及操作范围门禁。

## 7. 命令、产物与退出码

当前已实现 XMind 导入、多来源用例 JSON 输入、Gherkin 引导生成与完整预览审阅、解析与待确认项拒绝；`run` 先完成解析与待确认项拒绝，再在真实 Web 环境按用例执行并生成报告（首版，步骤 5、6）。常用命令如下：

```bash
browser-test xmind list --xmind cases.xmind --json
browser-test feature rules
browser-test feature gen --xmind cases.xmind --draft cases.gateway
browser-test feature gen --cases /tmp/cases.import.json --steps /tmp/cases.steps.agent.json --draft cases.agent
browser-test feature gen --workflow .browser-opt/workflows/商品查询.json --draft 商品查询
browser-test feature addresses cases.agent
browser-test feature todos cases.agent
browser-test feature gen --review cases.agent
browser-test feature gen --review cases.agent --yes
```

本地开发从第 2 步开始同时提供 Skill 调用入口。安装或链接仓库内 Skill 后，可在支持 Skills 的 Agent 中使用 `/browser-test` 加自然语言请求；Skill 将请求转换为同一套 `browser-test` CLI 命令。CLI 是唯一功能实现入口，Skill 联调不维护另一套业务逻辑。

调用目录的 `.browser-test/` 下，`features/` 存放可供人审阅的 Gherkin（包括确认中的预览草案），`artifacts/` 存放执行产物；所需目录不存在时自动创建。结构化输入由标准输出或系统临时文件传递；草案直接持久化为预览正文，不另存机器状态。Agent 请求／响应通道使用运行独占的系统临时目录：

```text
.browser-test/
├── features/
│   ├── cases.agent.preview.feature   # 确认中的草案预览；最终写入成功后自动删除
│   └── <模块路径>.feature            # 用户审阅确认后的最终用例；按模块拆分
├── states/
│   ├── browser-test-<主机>-<端口>-<hash>.json  # 登录态
│   └── browser-test-sessions.json             # 托管窗口登记
└── artifacts/
    └── <运行标识>/
        ├── result.json
        ├── report.md
        ├── shots/
        └── trace.log
```

各阶段的写入规则如下：

- `xmind list --json` 只输出到标准输出，不创建文件；图片用例和 Agent 步骤 JSON 使用系统临时文件，CLI 调用结束后清理。
- `feature gen --draft` 在 `.browser-test/features/` 排他创建同名 `.preview.feature`，不创建最终 feature 或草案 JSON。`feature addresses` 与 `feature resolve` 直接更新最新预览，保留其他手工内容。
- `feature gen --review` 只在终端展示完整差异，不保存 diff 文件；追加 `--yes` 后才在 `.browser-test/features/` 按模块创建最终 `.feature`，成功后自动删除草案预览。已有最终文件默认不覆盖，调用方可在审阅后显式选择合并或覆盖。
- `feature gen --direct` 不创建草案，直接在 `.browser-test/features/` 创建最终 `.feature`；不确定内容保留为 `# TODO(确认)`，清除前不能执行。
- `.browser-test/` 中历史遗留的 `project.json`、`cases/`、`diagnostics/` 不是当前流程的输入；`artifacts/` 是 `run` 的输出，不参与生成。

`run` 的退出码为 `0 = PASS`、`1 = FAIL`、`2 = BLOCKED 或参数、解析、待确认项等工具错误`。生成相关命令成功返回 `0`，参数、输入、模型输出、确认取消、文件冲突返回 `2`。

`run` 的用法为（`--headless` 下无法人工接管，默认打开可见窗口）：

```bash
browser-test run .browser-test/features/service-type-list.feature [--headless] [--state <路径>] [--profile <名称或路径>] [--no-state] [--keep-previous-browser]
```

执行输出与运行产物如下（输出格式以实际为准）：

```text
开始执行流程：共 1 个场景
[场景 1/1「按钮展示」] 开始，共 3 个步骤
[场景 1/1「按钮展示」] [步骤 1/3，第 5 行] Given 本次访问地址为 "https://example.com/products"
…等待页面就绪并采集证据
…执行成功 PASS
…
Result: PASS (3 passed, 0 failed, 0 blocked)   report: .browser-test/artifacts/<运行标识>/report.md
```

当前运行目录只保留四类产物，避免为执行计划等内部状态预生成额外文件：

```text
.browser-test/artifacts/20261013-1612/
├── result.json   # 来源、场景、动作链、逐项检查、证据、数据模式与耗时
├── report.md     # 人读：失败步骤置顶，附截图、实际文本、复现命令
├── shots/        # 01.png 02.png …（失败步骤必有）
└── trace.log     # agent-browser／wechatide 命令与用户补充信息的记录（不含凭证）
```

以下为结果结构示意，采用虚构的简短按钮用例，不表示当前业务 feature 已执行。完整报告必须包含每个场景的每一步，包括停止后未执行的步骤；每个证据编号必须能在报告或 trace 中找到实际观测。

```json
{
  "feature": ".browser-test/features/button-list.feature",
  "featureDigest": "<本次文件摘要>",
  "environment": {
    "declaredUrl": "https://example.com/products",
    "actualUrl": "https://example.com/products",
    "source": "feature"
  },
  "platform": "web",
  "runtime": "browser",
  "dataMode": "real",
  "status": "FAIL",
  "scenarios": [{
    "title": "按钮展示",
    "status": "FAIL",
    "steps": [{
      "source": {
        "file": ".browser-test/features/button-list.feature", "scenario": "按钮展示",
        "line": 8, "original": "Then 操作列展示「快捷新增」按钮"
      },
      "execution": "executed",
      "status": "FAIL",
      "durationMs": 240,
      "actions": [],
      "checks": [{
        "conditionId": "button-visible", "status": "FAIL", "by": "rule",
        "actual": "选定商品行操作列已就绪，仅见编辑、删除", "evidenceIds": ["o8-row"]
      }]
    }, {
      "source": {
        "file": ".browser-test/features/button-list.feature", "scenario": "按钮展示",
        "line": 9, "original": "And 页面展示总条数"
      },
      "execution": "not-run",
      "reason": "同场景第 8 行断言失败"
    }]
  }],
  "evidence": [{
    "id": "o8-row", "observationId": "o8", "source": "当前选定商品行",
    "actual": ["编辑", "删除"], "shot": "shots/08.png"
  }],
  "rerun": "browser-test run .browser-test/features/button-list.feature"
}
```

上述片段省略前序已执行步骤，仅用于展示结果字段；实际报告不得省略。后续 MSW 设计中 `dataMode` 为 `msw`，另记录绑定文件、模拟场景及版本、映射依据、worker 就绪状态、请求命中和清理结果，复现命令包含 `--data-binding`。凭证不进入日志，证据只保留判定所需的脱敏字段。报告首页将“真实环境验证”和“模拟数据下的前端验证”明确区分。

后续小程序结果计划使用相同结构，并在 `environment` 中记录项目路径摘要、当前页、Skill 版本关系、开发者工具版本、基础库版本和构建标识。无法取得的字段明确记为 unavailable，不推断或伪造；`runtime` 固定记录为 `devtools`，避免把模拟器结果误认为真机结果。

目标排查路径：看 `report.md` 的失败步骤 → 看截图与 `actual` → 需要时查 `trace.log`。执行能力完成后的退出码约定为 `0 = PASS`，`1 = FAIL`，`2 = BLOCKED 或工具错误`。

## 8. 当前代码结构与待实现模块

| 模块 | 职责 |
| --- | --- |
| `types.ts` | 随实际实现定义 XMind 节点、运行时协议（意图、观测、动作、判定、结果）类型，不预定义项目配置类型 |
| `xmind.ts` | 读取 XMind，保留原文、模块路径 |
| `feature-gen.ts` | XMind／多来源统一用例的起草规则、规则版本与数据审查校验、预览读取、完整差异审阅和合并／覆盖落盘 |
| `feature-address.ts` | 按应用、页面与环境复用已确认地址，集中确认缺失或冲突地址 |
| `feature.ts` | 解析 Gherkin，保留文件与行号；拒绝含 TODO 的 feature |
| `executor.ts` | 解释步骤意图，校验原子动作与完成条件，维护动作预算及观测、证据协议；细分见 5.2.2 |
| `browser.ts` | 通过 browser-core 执行原子动作，采集快照、正文、表格行与截图，并提供 `BrowserPort` 接口供替换 |
| `model.ts` | 调用方 AI 接口与本地文件通道，供草案、步骤解释、动作决策与 jev 不可用时的判定兜底共用；CLI 不读取调用方模型凭据 |
| `typesafe-judge.ts` | 使用 TypeSafe SDK 调用 jev，选择普通页面元素并判定页面或截图条件；结论与已有证据绑定，服从剩余时间预算 |
| `wechatide.ts`（尚未实现） | 计划调用微信开发者工具官方 Skills，完成环境门禁、小程序操作、观测与调试取证 |
| `browser.ts` / `browser-core/auth-state.ts`（已实现） | 按入口 origin 与 profile 选择登录态，支持配置回退、复核及保存；与 `browser-opt` 共用底层规则与文件格式，默认目录独立 |
| `verdict.ts` | 确定性规则优先，AI 判断兜底，统一输出 PASS／FAIL／BLOCKED；采集不完整时不下“不存在”类结论 |
| `report.ts` | 创建运行目录，生成 `result.json`、`report.md` 与失败步骤摘要 |
| `run.ts` | 单命令串联场景隔离、前提核验、执行、判定与报告；后续调度可选数据适配器生命周期 |
| `cli/browser-test.ts` | 命令入口与退出码（`run` 已接入） |
| `skills/browser-test/SKILL.md` / `scripts/browser-test.mjs` | 面向 Agent 的材料读取、CLI 参数映射、文件协作、人工接管与进度反馈；脚本定位本地构建并透传参数 |
| `skills/browser-test-draft/SKILL.md` | 起草与审阅规则，前端冒烟边界、数据依据及歧义确认 |

## 9. 实施步骤与验收

主线按顺序实现，每一步独立可验收；前一步未通过不进入下一步。MSW 是 Web 闭环完成后的可选扩展，不阻塞小程序主线或首期发布。

| 步骤 | 实现内容 | 最小验收 |
| --- | --- | --- |
| 1（已实现） | `xmind.ts`：XMind 导入及 `xmind list` CLI | 只提供 XMind 即可列出用例，保留原文、层级与来源文件；无业务仓库、无配置文件也能完成 |
| 2（已实现） | Skill 调用入口与本地联调骨架 | 仓库内提供可安装或链接的 `browser-test` Skill；通过 `/browser-test` 可调用第 1 步的 `xmind list`，也可解释用于选取局部分支的思维导图截图；调用尚未实现的命令时明确说明能力边界；Skill 与 CLI 参数映射可在发布前持续联调 |
| 3（已实现） | `feature-gen.ts`：多来源引导生成与预览审阅 | 使用 XMind 或 Agent 整理的需求、截图及数据资料生成草案，按当次规则版本与 dataReview 校验，直接审阅最新预览；生成阶段优先复用同批及指定输出目录的已确认地址，缺失或冲突时按页面集中确认；同页多个用例只询问一次，环境不同不混用，复用来源可追溯；页面名称保留为自然语言；不要求路由、应用注册或 mock 清单；Skill 可调用该能力 |
| 4（已实现） | `feature.ts`：Gherkin 解析与 TODO 拒绝 | 步骤带行号，含语义或地址 TODO 被拒绝；无 URL 的合法用例可解析；Skill 可验证拒绝提示与定位信息 |
| 5（已实现） | 步骤协议、`executor.ts`、`browser.ts` 与最小报告 | 原步骤关联意图、动作与完成条件；支持一步多动作；拒绝未观测目标、陈旧引用及预算超限；截图与原文行号可追溯 |
| 6（已实现） | `verdict.ts`、`run.ts`：Web 用例闭环与 HANDOFF | 页面动作、规则断言、登录复核、场景隔离和报告打通（视觉断言使用实际截图，服务不可用时 BLOCKED）；覆盖 PASS/FAIL/BLOCKED、未执行步骤及退出码；登录态复用与 profile 回退见 4.3.2，仍需人工登录时走接管 |
| 6.1（部分验收） | 商品列表及创建、编辑、删除的真实 Web 闭环 | 历史证据见 5.5；上轮移出新增商品不代表创建能力通过。本次完整验收按 9.1 执行，创建多字段设计见 9.2。修复后的查询、删除自动闭环及创建保存后重入均待真实复验；不得以历史页面证据或已有检查通过标记整体完成 |
| 登录增强（已实现） | `browser.ts` / `browser-core/auth-state.ts`：登录态复用（4.3.2） | 无文件导入 profile、自动 state 失效后单次回退、仍需登录时 HANDOFF、`--state` 文件互通与 `--no-state` 禁用；报告与日志不含凭证，真实业务验收仍按 6.1 进行 |
| 可选扩展（步骤 6 后） | MSW 数据适配器与应用桥接 | 独立模拟入口、精确绑定、就绪门禁、请求命中、场景重置及清理可验证；结果明确为模拟数据下的前端验证 |
| 7 | `wechatide.ts`：已打开小程序的用例流程 | 不读取业务源码，核对当前项目与页面，完成操作、观测、判定和报告；运行环境不符则阻塞或接管 |
| 8 | 完善 Skill、发布与文档 | 固化安装、升级和调用说明，完成发布包校验；AI 助手可从用户提供的 XMind 开始，按需补充运行信息完成 Web／小程序用例闭环 |

首个闭环的能力目标覆盖 XMind 中单应用的查询与创建、编辑、删除用例；5.5 记录的是上轮缩小范围后的历史验收，不要求该轮新增商品。根据本次验收设计请求，创建商品纳入 6.1 的完整验收计划，后台条件核验仍不纳入前端验收。本文新增的是验收设计，尚未执行新流程或确认截图中的样例值可用于真实提交。使用已有可访问页面和可识别的测试数据，打通 `XMind → feature → agent-browser → report`。验收必须覆盖实际 PASS、可观察的不满足预期时 FAIL，以及入口、数据或定位不足时 BLOCKED；可用工具自身的测试页面验证失败分支，不要求被测业务接入 fixture。商品列表已有 5.5 所述页面冒烟、查询、取消删除及删除后查询的真实记录，覆盖 PASS、FAIL 与 BLOCKED；步骤 6.1 上轮业务目标已有证据，删除即时核验和查询动作取证已有实现修复，但仍待真实自动闭环复验；原数据库条件移出本轮范围，不能继承调整后用例的 PASS。证据未提供时保留阻塞，不影响其他前提可核验的只读用例。小程序随后复用相同协议接入用户已打开的运行环境。仅有解析结果、类型定义、命令成功或模拟报告不算闭环完成。

### 9.1 步骤 6.1 完整验收顺序与退出条件

本节区分两种结论：业务主流程须由 CLI 自动完成并 PASS；故意设置的失败或阻塞场景须得到预期 FAIL／BLOCKED，且证据证明停止正确。后者算对应边界验收通过，不能把原始报告改为 PASS。以下为待执行计划，5.5 的历史结果保持不变。

| 顺序 | 验收动作 | 通过依据与停止条件 |
| --- | --- | --- |
| A0 范围与数据定版 | 固定应用、环境、入口和本次创建入口（普通新增或快捷新增）；整理 9.2 字段清单，确认提交按钮、保存后页面与状态、测试商品唯一标识及素材 | 草案无待确认项；数据值、页面预期与来源可追溯；缺失项只阻塞依赖它的场景。当前已删除的 `260sup64030` 不作为可编辑前提 |
| A1 起草与执行能力检查 | 使用 XMind 或结构化来源生成草案，审阅后落盘；检查真实流程所需的上传、类目级联、SKU 关联、横向表格取证能力 | 解析通过；每步操作可由当前动作协议完成。上传等不支持项在执行前暴露，不能运行到一半才假定已支持 |
| A2 查询修复复验 | 在“已删除”页签输入 `260sup64030` 并明确点击查询，核验唯一编码记录及“已删除”状态 | 新报告 PASS；本步成功点击及其后观测均存在，不能用点击前已有列表证明查询已执行。若记录已变化则按真实前提处理 |
| A3 创建正向闭环 | 从列表进入已确认的新增入口，逐字段填完一份合法数据；提交一次；返回列表按唯一标识查询，再从唯一行进入编辑或详情 | 新报告 PASS；创建、查询、重新进入及 9.2 规定的持久化核验全部执行。成功提示或新增页仍保留输入值均不够 |
| A4 编辑与取消删除复验 | 使用单独准备的可编辑测试商品，先核验初值；修改已确认的 SKU 字段并保存，再从列表重入；打开删除弹窗并取消后重新查询 | 新报告 PASS；改值持久化、取消后商品仍存在。不得依赖 A3 场景的内存状态；如果复用 A3 商品，应先取得实际编码并定版后续场景 |
| A5 确认删除修复复验 | 对已确认可删除且已完成编辑核验的唯一商品，仅确认删除一次；即时核验弹窗关闭；再切到“已删除”页签，输入编码并实际点击查询 | 新报告 PASS；删除提交恰好一次，查询点击实际发生，后续 Then 核验对应记录状态。即时校验不提前要求后续查询结果；不要求“全部”查询为空 |
| A6 判定与写入保护边界 | 复核目标缺失／相似名称、歧义目标、可观察的错误预期；在受控页面验证“写入已提交但返回报错或结果不明” | 目标不足为 BLOCKED 且未误选；直接证据不满足预期为 FAIL；结果不明不自动重发且提交次数可证明。页面证据不足不能硬判 FAIL；受控结果与业务环境结果分开记载 |
| A7 汇总与签收 | 对照每项报告、原步骤、动作链、截图、未执行步骤与版本，形成完成清单 | A2–A5 正向场景自动 PASS，A6 得到预期结论，创建必填项无遗漏，无人工补填冒充自动完成；未通过项保留为 6.1 未完成 |

A6 的“结果不明不重复提交”在上轮为延期项，本设计将其列入完整能力签收；应使用受控页面，不以重复操作真实商品制造故障。历史 FAIL 可以证明当时判定有效，但不能替代修复后对应路径的复验。运行版本、`featureDigest`、环境、数据标识、报告路径与验收项编号应一起登记；来源为本地报告的附件须另外归档才能供他人复核。

创建后不自动删除验收数据。删除只在明确的删除场景中执行，且在创建持久化取证完成之后；失败后的现场及残留数据记录在报告中。创建提交已发生但结果不明时，先只读查询，不通过整场景重跑再次创建。

### 9.2 多字段创建商品：数据清单、步骤与验收设计

#### 9.2.1 场景按业务分支拆，步骤按可定位字段拆

一个正向创建 Scenario 包含完整的“进入新增 → 填写 → 提交 → 列表查询 → 重入核验”。表单很长可以有数十个步骤；不要按“基础信息、图文、价格”拆成依赖前一场景留下页面状态的多个 Scenario，也不要用一步“填写全部商品信息”覆盖整个表单。

当前 `feature.ts` 只支持 Feature、Scenario、优先级标签及 Given／When／Then／And；不支持 Background、Scenario Outline、Examples、DataTable、DocString 或运行时变量替换。因此本阶段采用：

- **输入资料集中维护**：以字段清单或用户提供的表格记录各数据集，供起草时读取；这不是新建 seed、fixture 或运行时数据连接器。
- **生成阶段展开**：把确认后的实际值写入每个操作步骤，引用完整区域与字段名；不生成“按数据集填写”这类执行器无法解析的数据引用，不保留 `${runId}` 等待插值符号。
- **执行阶段逐步核验**：默认每字段一个填写步骤；类目选择、素材选择、SKU 关联各自独立。一个业务操作可含多次点击，但每步仍受 10 次动作、20 轮决策、5 分钟限制。复杂选择器应在有明确业务意义的层级处拆步。
- **断言独立**：每个 Then／And 只表达一个可观察结果；断言之后的新操作重新使用 When。填写步骤核验当前值，最终重入再核验持久化值。

本节是设计清单，不是可执行 feature。实际起草仍须加载 `browser-test-draft`、读取当次 `feature rules`，通过 `feature gen --cases` 或 `--xmind` 生成与审阅，不跳过来源及待确认检查。

#### 9.2.2 字段清单与截图边界

每个字段至少记录：所在页面／区域、字段标签、业务必填或条件必填规则、实际输入值、依赖对象及唯一选择规则、控件操作、保存后核验位置、需求来源。每份数据集额外记录环境、创建入口、唯一名称、实际生成的商品编码、素材路径与适用场景；系统生成编码由提交后页面取证，不伪造为已知输入，也不假定执行器支持跨场景变量传递。

用户提供的六张图片依次涉及入口表单、详细属性、供应商信息、图文、规格价格和抵扣信息。图片提供了可见字段和样例，尚不能证明所有图片属于同一创建入口或连续步骤；尤其入口“商品标题最多 50 字符”与详情“商品长标题最多 80 字符”需按实际页面分别建模。星号和提示可作为待核对规则来源，截图中的已有值不自动成为本次提交值。

| 分组 | 截图可见内容 | 正向基线设计与持久化核验 |
| --- | --- | --- |
| 入口信息 | 白底图／动态图、商品标题、商品类目、供应商 | 确认入口后选择一条明确类目路径和唯一供应商；标题使用本次已展开的唯一名称；核验下游表单继承或转换的字段，转换规则须有依据 |
| 基础信息与属性 | 长标题、短标题、卖点、品名、产品或服务品类、品牌、分账节点；商品类型及多个开关／标签 | 必填字段逐项明确；只读或自动带出的值断言，不尝试填写；类目驱动字段在选择后重新观测。保存后按字段逐一比对，不能只看标题 |
| 特殊卖点与供应商 | 认证标志、字样、专利／资质；供应商名称、对接负责人、生产厂商 | 基线不随意勾选认证项；使用经确认的数据。负责人需单独核验；供应商名称与先前所选对象一致；可选项的空值或默认值也要先确认 |
| 图文素材 | 白底图或动态图至少一张、主图、商城主推图；透明图、视频可选 | 基线建议仅使用满足要求的必要图片。记录文件路径、格式、尺寸、大小及用途；上传完成和重入后图片存在、数量、顺序或可识别内容分别核验，不仅检查上传按钮是否消失 |
| 规格与关联 | 规格类型、规格值、规格图片、一个或多个最小销售产品关联 | 基线建议一个规格类型、一个规格值、一个合法关联产品；是否业务允许须确认。SKU 用完整规格组合定位，不以第一行代替；关联产品标识及数量必须具体 |
| 价格表格 | 供应商结算价、会员价、建议零售价、平台运营成本、总佣金及截图右侧被截断的列 | 补齐所有实际必填列，标明可编辑／自动计算；逐列填入已确认合法值，重入按 SKU 组合和表头核验。截图中的 80／91／108 不作为通用合法规则，也不能推导佣金公式 |
| 包装标签 | 标签图说明及关联产品标签上传入口 | 按所选类目和关联产品确认是否条件必填；需要时按具体产品绑定并核验，不能因没有星号而略过 |
| 抵扣与返分 | 积分抵扣／返积分、福卡抵扣开关及比例 | 明确基线使用关闭还是开启及具体比例；截图中的开启、0% 是样例而非统一默认值。重入分别核验开关和比例；涉及计算的预期必须另有已确认规则 |
| 未展示区域 | 页面底部、可能的详情内容、物流等字段及最终提交按钮 | 当前截图不足以证明存在或不存在这些字段；实际梳理完整表单后补齐，不凭常识新增，也不把截图外字段默认视为可选 |

本阶段创建验收的最低基线是“一个实际可提交的合法商品”，不是“把截图里所有可选项全部填满”。基线必须覆盖所有真实必填项与被所选值触发的条件必填项；可选复杂能力按单独场景扩展。

#### 9.2.3 一个正向场景的步骤组织

以下顺序是待确认字段值后的展开模板，步骤范围不是可以直接交给 CLI 的复合指令。每行中涉及多个字段或结果时，生成时拆为多条步骤。

| 阶段 | 操作步骤的写法与范围 | 应保留的页面依据 |
| --- | --- | --- |
| 前提 | 登录、访问已确认 URL、测试数据适用条件分别写 Given／And | 受保护页面、准确入口、可选供应商／类目／关联产品；前提缺失不自动创建这些关联对象 |
| 进入 | 明确点击普通新增或快捷新增；若有分阶段弹窗，先完成入口字段再进入详情表单 | 实际点击和新表单；不把编辑已有商品当作创建 |
| 基础字段 | 分别表达“在基础信息的商品长标题填写实际值”等；类目写完整层级，品牌写明确选项 | 字段值或已选项及所属区域，避免长短标题、入口标题混淆 |
| 素材 | 每个槽位单独选择明确素材，等待该素材完成展示 | 对应槽位上传完成及内容；不以本地文件存在当作页面已上传 |
| 规格价格 | 新建规格类型、添加规格值、关联产品、填写每个 SKU 每个价格字段分别成步 | 每行规格组合、关联对象、字段值；横向滚动后重新取证，不沿用失效引用 |
| 其他必填与抵扣 | 负责人、条件标签、各抵扣开关与比例按数据清单展开 | 当前值与状态，不借用其他区域同名控件 |
| 提交前 | 核对必要字段、SKU 数量和素材完成状态；明确点击实际提交按钮 | 核对结果和提交动作；按钮名称、是否另有确认弹窗必须补齐 |
| 提交后 | 先断言已确认的即时结果，再操作返回列表、输入唯一标识、点击查询 | 提交恰好一次；即时结果与后续列表结果分开，防止重复提交或提前要求后置状态 |
| 列表与重入 | 独立断言唯一商品行，再点击该行详情或编辑；按数据清单逐项断言 | 页面实际编码、名称、已确认的创建后状态；每个必填字段及本次显式设置的可选字段持久化一致，SKU／关联产品／图片分别取证 |

例如价格步骤应表达为“在规格‘鸡蛋01’所在行的‘会员价’填写本次确认值”，最终展开为真实数值；重入断言仍指向同一规格组合及同一列。截图显示值不等于已确认的本次值。金额可按已确认口径把 `1` 与 `1.00` 视为同值；其他转换、截断或自动修正不得自行放宽。

#### 9.2.4 创建场景覆盖与能力缺口

| 场景 | 与正向基线的差异 | 验收判据与范围 |
| --- | --- | --- |
| 必需：最小合法创建并重入 | 填写全部必填及触发的条件必填，尽量少选可选项 | 保存、查询、重入全自动 PASS；按完整清单核验持久化，不能用单一标题断言覆盖整个表单 |
| 必需：代表性必填校验 | 每次只缺一个已确认必填项，其他条件有效；优先选择标题和一种非文本必填项 | 按需求断言对应字段提示、仍停留在表单等明确结果；具体提示未提供先待确认。正确阻止提交的业务负向场景应 PASS，不等于执行器 FAIL |
| 按实际基线需要：条件联动 | 类目、关联产品或开关触发额外必填 | 分别验证触发条件和补齐后的结果；基线触发的分支不可延期 |
| 扩展：多规格、多 SKU | 在最小合法基线上增加已确认规格组合，使用可区分的价格 | 组合数量、各行价格、关联产品和素材对应关系正确；不要求首个冒烟穷举笛卡尔积 |
| 扩展：可选素材、认证、抵扣边界 | 每次只改变一个规则或一组紧密关联字段 | 规则明确后独立场景覆盖；视频、全部认证和全部比例组合不作为最小创建闭环的默认要求 |

当前 `AtomicAction` 没有文件上传动作，页面探针也排除了 file 输入。若素材必须从本地上传，完整自动创建被该能力阻塞：需要先补齐上传动作、明确文件与当前上传控件的绑定、上传后页面取证，再验收。若系统已有可通过普通点击选择的素材库，可在确认该入口与指定素材后使用现有能力，不假定页面一定存在素材库。人工接管补传仅能记为辅助流程，不能签收“自动创建通过”。本次仅记录能力缺口，不修改执行器。

正式生成前集中补齐五类信息：①创建入口与完整表单范围；②实际供应商、类目、关联产品及全部必填值；③合法素材和上传方式；④按钮名称、提交后的即时结果与商品状态、重入核验位置；⑤可区分本次商品的名称及保存后编码获取方式。现有资料已明确的字段无需重复询问；未给出的规则在草案中保留具体待确认项，不猜测文案或业务公式。

## 10. 测试策略与风险控制

后续实现优先执行已有相关检查；未经用户明确要求，不新增或修改测试文件。使用已有检查和受控验证确认实现，不自动修改测试文件；真实业务页面需具备已确认用例和目标数据后再验收。未来验收覆盖以下行为，可通过已有检查和受控页面验证，不把示意报告算作证据。

| 验收情形 | 预期结果与必须保留的证据 |
| --- | --- |
| 前提可核验、按钮和布局符合要求 | PASS；原文行号、逐动作观测、完成条件及断言证据齐全 |
| 前提已满足且操作列就绪，快捷新增缺失 | FAIL；记录同一商品行的实际按钮和截图，后续步骤不执行 |
| 两个同名候选且范围无法消歧 | BLOCKED；展示候选，不猜测点击 |
| 数据库条件无直接证据，或否定条件缺少完整范围 | BLOCKED；列明缺少来源，不用页面文案替代 |
| 需要存在商品但列表为空 | 不得空集 PASS；前提未成立为 BLOCKED，直接证据已证明应有商品而页面缺失为 FAIL |
| 登录接管、取消接管或非交互登录 | 可见浏览器通过信号文件恢复同一进程并重新观测；取消或无头无法接管为 BLOCKED |
| 已保存登录态加载成功但页面仍是登录页 | 自动选择的文件先尝试一次 profile 回退，重新观测后仍需登录则 HANDOFF；显式 `--state` 不自动回退；无头且无法登录时 BLOCKED，非交互可见浏览器等待文件恢复信号 |
| 登录态来自其他站点或环境 | 不自动选用（按入口 origin 匹配）；显式 `--state` 加载后仍须复核登录结果 |
| 页面更新导致目标引用失效 | 重新观测同一范围；无法恢复则 BLOCKED，不使用旧 ref |
| 达到 10 次动作或时间预算（CLI 5 分钟，库默认 60 秒） | BLOCKED；记录动作链和耗时，不能无限等待或重试 |
| 一个场景失败后进入下一场景 | 前一场景剩余步骤标记未执行，下一场景重新核验环境和前提 |
| MSW 未就绪或绑定失配（可选扩展） | BLOCKED；业务请求不得提前发出，不回退真实模式 |
| MSW 目标请求未命中（可选扩展） | BLOCKED；记录未命中请求，禁止静默访问真实服务 |
| MSW 场景切换或清理失败（可选扩展） | 验证请求、缓存和数据均属于当前场景；清理失败阻止下一场景运行 |

| 风险 | 控制 |
| --- | --- |
| 自然语言含义不明确 | 报告原文、候选和截图并 BLOCKED；稳定后再沉淀规则 |
| `wechatide` 版本或工具参数变化 | 每次运行读取安装包随附 Skill；先检查 `versionRelation`，不在代码中写死未验证参数 |
| 小程序自定义组件无法稳定定位 | 按实际页面观测限定候选；无法唯一定位或不可见时 BLOCKED，不要求改业务代码 |
| 模拟器通过被当成真机通过 | 报告记录 runtime 为 devtools；授权、原生组件和设备能力另做真机验证 |
| 页面缺陷被固化为预期 | 预期只来自 feature；页面实际结果只作为 actual |
| 页面元素 ref 变化 | 每步重新获取快照，优先 role、label、test id 与唯一文本 |
| 模型误判 | 确定性规则优先；AI 结论标注来源并保留证据 |
| 重复提交 | 写动作不自动重试；结果不明立即 BLOCKED |
| 产物膨胀 | 运行目录固定四类产物；新增资产必须证明排查确有需要 |

建设顺序固定为：先完成无配置的 XMind 导入，再建立 Skill 调用入口用于逐步本地联调，然后完成用例确认并打通 Web 用例执行闭环，随后接入已运行的小程序。MSW 仅在独立可选阶段验收，路由、预设与跨系统能力不列入本阶段验收。本次文档验收检查章节一致性、协议示例、来源行号与变更范围；后续代码工程验收要求对应的类型检查、构建和测试通过，且不影响现有 browser-opt 命令、Workflow 与发布流程。
