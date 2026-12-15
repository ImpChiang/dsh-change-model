# dsh-change-model · 模型换档

[![version](https://img.shields.io/badge/version-0.4.1-blue)](https://github.com/ImpChiang/dsh-change-model/releases/tag/v0.4.1)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

让 Agent 按任务场景**自主切换模型预设与思考深度**。排查疑难时升到高推理档位，改文案、跑测试时回到日常档位——不用手动改设置，也不必在提问时交代"用深度思考"。

也可以按**工作阶段**分工：一个模型负责规划，另一个负责实现（见[按阶段分工](#按阶段分工一个模型规划另一个执行)）。

三个能力面**彼此独立**，可任意组合：

| 能力面 | 作用 | 开关 |
| --- | --- | --- |
| **Jev 自动换档** | 每轮对话开局读一次最新指令，判断任务类型，自动在档位间换档 | `jev.enabled` |
| **自由调模工具** | Agent 用 `set_model` / `list_models` 按任务难度切换 provider、model、reasoningEffort | `modelTools.enabled` |
| **档位工具** | Agent 只能在部署声明的档位间切换（`switch_preset` / `list_presets`） | `presetTools.enabled` |

只开 Jev、只开工具、都开、都关，都是合法配置。

---

## 安装

这是一个 Host 插件 bundle（`package.json` 声明 `dsh.bundle.patch`）。三种安装方式任选：

**从 GitHub 安装**（推荐给其他人用）：

```text
plugin_manager  action: install_bundle  target: github:ImpChiang/dsh-change-model
```

也可以在 Harness 的插件管理器里填 `ImpChiang/dsh-change-model`；固定版本可写 `github:ImpChiang/dsh-change-model#v0.4.1`。

**从本地目录安装**（开发时）：

```text
plugin_manager  action: install_bundle  target: D:\DSH_Plugins\dsh-change-model
```

**命令行**（等价操作，需要 profile 已初始化、Harness 已退出）：

```bash
dsh plugin --profile desktop add github:ImpChiang/dsh-change-model
```

安装后 profile 的 `package.json` 依赖与 bundle 列表由管理器写入，`cordis.patch.yml` 中的行由本包的 patch 提供——**不要手改 profile 的依赖与 bundle 列表**。想改本机路由，请按 [在你自己的 profile 里覆盖](#在你自己的-profile-里覆盖而不是改这个仓库) 用 `id: change-model` 覆盖，那是 profile 正常的用法。

零配置即可用：不声明 `presets` 时自动获得内置的 `low` / `medium` / `high` 三档（只调思考深度，沿用当前模型）。**发布版不内置任何 provider 或 model**，所以任何部署装上都可用。

> 依赖：本包以 `peerDependencies` 声明 `@deepseek-ai/schemastery`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`，由 Harness 安装目录提供，无需单独安装。本包没有构建步骤（无 `prepare`/`postinstall`），从 git 安装不会触发 pnpm 的构建审批。

---

## 快速开始

最小配置（等价于默认值）：

```yaml
- insert:
    - id: change-model
      name: 'dsh-change-model'
      config:
        enabled: true
        jev: { enabled: true, strategy: rules }
        modelTools: { enabled: true }
        presetTools: { enabled: true }
```

自定义档位（推荐按"由低到高"顺序声明）：

```yaml
- insert:
    - id: change-model
      name: 'dsh-change-model'
      config:
        presets:
          - id: everyday                     # 只声明思考强度 → 沿用当前模型
            reasoningEffort: low
            label: 日常
            description: 改文案、跑测试、格式化、机械式重命名
          - id: standard
            reasoningEffort: medium
            description: 常规编码、写文档、一般分析
          - id: deep                         # 指定完整路由 → 真正换模型
            provider: deepseek-account
            model: deepseek-pro
            reasoningEffort: max
            description: 疑难排查、架构权衡、复杂重构
        jev:
          strategy: rules
          planPreset: deep                   # Plan 模式使用哪一档
          map: { low: everyday, medium: standard, high: deep }
        strategy: |
          优先用能完成的档位。
          - 日常改动、文案、跑测试：everyday
          - 常规实现、文档、一般分析：standard
          - 疑难排查、架构权衡、长链路推理：deep
```

---

## 按阶段分工：一个模型规划，另一个执行

插件本身**不绑定任何 provider 或 model**：档位写什么，它就切到什么。因此"先由规划模型出方案、再由执行模型改代码"只需要把两个档位指向**你自己部署里真实存在**的模型。仓库自带的 `cordis.patch.yml` 是零配置的思考深度阶梯（`presets: []`），任何人装上即可用。

### 先看清你的部署有什么

```text
list_models
```

它会列出 provider、model，以及每个模型自报的思考强度阶梯。**`kg`、`deepseek-account` 这类分组只在定义了它们的部署里存在**，照抄别人的 provider id 一定失败。

### 声明两个档位

```yaml
presets:
  - id: planner
    provider: <你的规划模型 provider>
    model: <你的规划模型 id>
    description: 调研、方案设计、验收标准
  - id: coder
    provider: <你的执行模型 provider>
    model: <你的执行模型 id>
    description: 按批准的计划实现、跑测试
jev:
  planPreset: planner
  map: { low: coder, medium: coder, high: coder }
modelTools: { enabled: false }
presetTools: { enabled: true }
```

- `planPreset`：Plan 模式固定用规划模型。
- `map` 把 low/medium/high **全部**指向执行模型，这样再难的任务也不会把规划模型拉回来——分工按阶段，不按难度。
- 只声明 `reasoningEffort` 的档位不换模型、只调思考深度，是跨部署最安全的形式。
- 完整可复制版本见 [examples/stage-routing.yml](examples/stage-routing.yml)。

### 在你自己的 profile 里覆盖，而不是改这个仓库

bundle patch 只是默认值。个人机器上的模型选择写进 profile 的 `cordis.patch.yml`，按 id 覆盖该行：

```yaml
- id: change-model
  config:
    presets: [ ... ]
    jev: { ... }
    modelTools: { enabled: false }
```

这样升级插件不会冲掉你的路由，发布出去的默认值也不会替别人假设模型。

### 开关在哪

计划模式没有独立侧栏开关，**入口是输入框的斜杠命令**：

```text
/plan                # 只进入计划模式
/plan 你的任务        # 进入计划模式并发送任务
/plan off            # 退出
```

进入后输入框区域会出现「计划」chip，点它同样可以退出。规划完成后模型通过 `exit_plan_mode` 提交计划，你在审批对话框里批准才会退出计划模式并开始执行。

### 验收

1. 重启 DSH 后新建会话，输入 `/plan 你的任务`。
2. 快照或 `list_presets` 应显示 `preset: planner`，`plan mode: active`，路由是你声明的规划模型。
3. 批准计划后，下一次执行请求应变为 `preset: coder`，路由是执行模型。
4. 用一次"重构/根因/架构"的执行指令确认仍停留在 `coder`。

如果规划阶段就显示 `preset: coder`，先看快照里的 `plan mode:`：`inactive` 说明该会话没真正进入计划模式，与路由配置无关。

同一会话保留可见消息和工具结果，但不会共享不同模型的隐藏推理或供应商侧缓存，规划必须显式交付目标、约束、文件、实现步骤、测试和验收标准。

### 路由不可用时

`resolveCallConfig` 校验失败时插件只记一条告警并保持当前路由，不会中断回合，也不会自动换别的 provider。因此"档位没生效"通常是 provider/model 写错或该账号没有权限，看日志里的 `could not switch to preset` 即可定位。

---

## 配置参考

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关掉后不注册任何工具、不自动换档、不注入上下文。 |
| `presets` | `[]` | 档位声明，由低到高。留空 → 内置 `low`/`medium`/`high`。 |
| `presets[].id` | 必填 | 档位标识，`switch_preset` 用它切换。 |
| `presets[].label` | `id` | 展示名。 |
| `presets[].description` | — | 用途说明；会写进给模型看的档位目录。 |
| `presets[].provider` | — | 与 `model` 同时声明才会换路由；都留空 = 沿用当前模型。 |
| `presets[].model` | — | 同上。 |
| `presets[].reasoningEffort` | — | 思考强度，如 `low`/`medium`/`high`/`max`。 |
| `strategy` | 内置文案 | **同一份文本**：既作为 Agent 的策略提示，也作为 Jev 的判定依据。 |
| `jev.enabled` | `true` | 自动换档开关。 |
| `jev.strategy` | `rules` | `rules`：零成本确定性规则；`llm`：用当前路由发一次受限分类调用。 |
| `jev.defaultLevel` | `medium` | 指令无明确信号时的档位。 |
| `jev.minLevel` / `jev.maxLevel` | `low` / `high` | Jev 可选档位的上下限（护栏）。 |
| `jev.map` | `{}` | 显式 `level → preset id` 映射；未列出的按档位顺序映射。 |
| `jev.planPreset` | 自动 | Plan 模式使用的档位；留空取 `high`，否则取最强档。 |
| `jev.includeSubagents` | `false` | 是否也给子代理换档。 |
| `jev.judge.model` | 当前模型 | LLM 判定用的模型。 |
| `jev.judge.timeoutMs` | `8000` | 判定超时；超时自动回落到规则引擎。 |
| `jev.judge.maxTokens` | `96` | 判定输出上限。 |
| `modelTools.enabled` | `true` | 暴露 `set_model` / `list_models`。 |
| `presetTools.enabled` | `true` | 暴露 `switch_preset` / `list_presets`。 |
| `context.section` | `true` | 系统提示中加入"模型路由"策略段（策略 + 档位目录）。 |
| `context.status` | `true` | 路由/档位/Plan 状态变化时注入一条运行时状态快照。 |

未知字段、类型错误、非法枚举都会在挂载时抛出明确错误（不会静默降级）。

---

## 档位语义

- **只声明 `reasoningEffort`**：只调思考深度，provider/model 沿用当前会话——这就是"同一个模型上自动调节思考深度"。
- **声明 `provider` + `model`**：真正换模型；`reasoningEffort` 可选。
- **只给其中一个**（provider 或 model）或**两个都不给且也不给 effort**：挂载时报错。
- **档位顺序即强度顺序**：Jev 的 `low` 映射首个档位、`high` 映射末个档位、`medium` 映射中间档位（单档位则永远命中它）。需要精确控制时用 `jev.map`。
- **思考强度自动适配**：档位里写的 effort 若模型自报的阶梯里没有，就按阶梯位置映射——`low` 取最低的思考档、`high` 取最高档、`medium` 取中间档，未知名（如 `ultra`）按"最强"处理；`off`/`none` 这类"关闭思考"的档不参与映射，只有显式写 `reasoningEffort: off` 才会用到。因此声明的 effort 名字在模型上没有时依然生效。
- **档位名按"意图"显示**：例如模型阶梯是 `off / low / high / max`、没有 `medium` 时，`medium` 档会落到 `high`；状态快照仍显示 `preset: medium`、`route: … effort=high`，即"档位意图 + 解析后的实际强度"都可见。

> 本机（`off / low / high / max` 阶梯）想要三档完全分开，建议显式声明：
>
> ```yaml
> presets:
>   - { id: low, reasoningEffort: low }
>   - { id: medium, reasoningEffort: high }
>   - { id: high, reasoningEffort: max }
> ```

---

## Jev 自动换档

Jev 是本插件内置的**决策内核**：把"这轮该用什么档位"收敛成一个**闭合枚举**（`low` / `medium` / `high`）的强类型判定（TypeSafe）——任何来源（规则引擎或模型判定）的输出都必须通过运行时校验才允许移动会话，非法输出一律回落，不会出现"说了但没生效"或"改到不存在的档位"。

**时机**：每轮对话第一次组装系统提示词时（`system-prompt/assemble` 最外层）读一次**最新一条人类指令**；同一轮的后续步骤沿用当轮判定，不重复判定。中途 `steer` 插入新指令会触发重新判定。判定发生在组装快照之前，所以**当轮请求即生效**，不是下一轮。若 Agent 在同一轮内主动换档（工具调用），本轮后续步骤不再自动回冲，直到出现新指令。

**rules 策略**（默认，零 token）：
- 高信号：根因、排查、调试、重构、架构、权衡、竞态、死锁、性能瓶颈、为什么、深度思考…以及英文 debug / root cause / refactor / trade-off 等；
- 低信号：改文案、润色、翻译、排版、重命名、跑测试、错别字、简单、一句话…以及 reword / rename / lint 等；
- 结构信号：代码块、堆栈/异常文本、超长指令 → 升档；短指令**只有在没有任何深信号时**才作为"日常"佐证（避免 "debug this" 被短句拖回中档）；
- 输出是一个**闭合、可校验**的决策：`level`（low/medium/high）+ `confidence` + `reason` + 命中信号。

**llm 策略**（`jev.strategy: llm`）：用当前会话路由发起一次分类调用（`maxTokens` 上限、独立超时、最低思考档），要求严格 JSON 契约；返回值必须通过类型校验才可采用，解析失败 / 超时 / provider 异常一律回落规则引擎，并在日志中记录一次告警。**注意**：该模式会把最新指令片段发给当前模型，按需开启。

**Plan 模式自动升降级**：每次组装都会检查 Plan 模式（含尚未提交的选择）。Plan 模式生效时强制使用 `jev.planPreset`（默认最强档）；退出后下一次判定按任务重新选择，可能降档。

---

## 工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `set_model` | `provider?`、`model?`、`reasoningEffort?` | 自由调模。只传 `reasoningEffort` = 只调思考深度；`reasoningEffort: "default"` = 清掉显式强度回到模型默认。换 provider 时必须同时给 `model`。 |
| `list_models` | `provider?` | 列出路由与模型，并给出每个模型**自报的思考强度**（最多 24 条，超出标记 truncated）。 |
| `switch_preset` | `preset` | 切到声明档位；未知档位报错并列出可用 id。 |
| `list_presets` | — | 列出档位、当前路由与当前档位、最近一次自动判定理由。 |

所有切换都**从下一次请求生效**，并作为 `model/selection` 事件写入会话日志（可 resume、可回放，UI 的模型选择同步更新）。

---

## 运行时上下文

1. **策略段**（`change-model:policy`，系统提示 order 620）：档位目录 + 共用策略 + 可用工具说明。文本只依赖配置，**不随档位变化**，不会因为换档抖动系统提示前缀。
2. **状态快照**：路由、档位或 Plan 状态发生变化时，注入一条 durable 用户消息：

   ```text
   [change-model] Session routing
   - route: deepseek-account/deepseek-flash (effort=high)
   - preset: deep
   - decided by: Jev rules → high (confidence 0.79): score +5 from high:根因, high:排查, shape:stack-trace
   - plan mode: inactive
   - presets: everyday, standard, deep; switch with switch_preset / set_model
   ```

   没有变化就**不重复注入**，避免长期历史膨胀。

---

## 与 Harness 的对接方式

- **切换路径**：`ctx.sessionController.agents.selectForNextRequest` —— 与 Web UI 选模型走同一条通道（写 `model/selection`、更新会话级选择、UI 同步）。部署里没有 Session 控制器时，回退为 `agent/request` 最外层覆写（控制器之后一旦出现，回退路径自动停用，不会和 UI 手动选择的模型对打）。
- **校验**：先经 `ctx.llm.resolveCallConfig` 验证路由与思考强度，再落地；不合法就跳过并告警一次（同一会话同一档位只告警一次）。
- **判定位置**：`system-prompt/assemble` 使用 `prepend`，早于 Session 控制器对选择做快照，因此当轮生效。
- **Plan 模式**：优先读 `ctx.planMode.get(agent)`（含 `pending`）；该服务在 preset 组内被隔离时，改为读会话日志中最新一条 `plan/mode` 事件。

---

## 成本与缓存

- `rules` 判定：0 token、同步、无网络。
- `llm` 判定：每轮一次小调用（约 96 输出 token 上限 + 一条短指令输入）。
- 状态快照：仅在变化时产生一条消息。
- 系统提示：策略段固定，换档不重写提示；只有真正换 provider/model 时才改变路由（与手动换模型成本一致）。

---

## 已知限制

- **已在真实会话验证**：2026-11-10 在 DSH 0.2.1-rc.5 的 Web GUI 中跑通一次完整交接（会话日志为证）：`/plan` 进入计划模式 → 路由 `planner` → 规划模型只做只读操作 → `exit_plan_mode` 提交 → 批准后切换到 `coder` → 执行模型写文件、跑测试并完成。当时观察到的"批准后第一步仍用规划模型""快照显示 `plan mode: inactive` 却配旧 `preset`"两个问题已在 0.3.0 修复，见下一条。
- **换档时机（0.3.0 起）**：路由在 `agent/pre-step` 的**后置阶段**执行，此时 Plan 模式已把 `plan/mode` 落盘，因此退出计划模式的那一步就运行在执行模型上，快照也与之一致；`system-prompt/assemble` 仍保留一次兜底路由，同一步内只生效一次。
- **与 UI 手动调模的关系（0.3.0 起）**：会话日志里的 `model/selection` 事件是唯一事实来源。用户在 UI 里选的模型会被识别为"外部选择"，插件在该轮不再覆盖它，快照显示 `a manual selection outside this plugin`；下一条指令重新开放自动判定。插件自己的切换写下的同类事件不会被误判（按 provider/model 与已安装路由比对）。
- **planMode 服务被隔离**：DSH 的 preset 把 `dsh-plan-mode` 挂在带 `isolate: { planMode: true }` 的组里，组外的 bundle 插件 `ctx.get('planMode')` 恒为 `undefined`。因此本插件优先读服务，读不到时回退到会话日志中最新一条 `plan/mode` 事件——这也是当前部署实际生效的路径。
- **子代理默认不换档**：`jev.includeSubagents: false`。需要时显式打开。
- **首轮无路由信息时**：档位若只声明思考强度，而会话既无历史请求头也无部署默认模型（`agentDefaultModel`），该轮无法解析路由，会跳过换档并记录一条告警；后续轮次自动恢复。
- **配置严格**：出现未知字段会拒绝挂载（与 DSH 内置插件一致），方便发现拼写错误。

---

## 验证状态

```bash
cd D:\DSH_Plugins\dsh-change-model
npm run check   # 全部源文件语法检查
npm test        # 63 个用例：档位语义 / Jev 规则与契约 / 配置解析 / 引擎端到端
```

- `test/presets.test.mjs`（14）：内置档位回落、非法声明、顺序映射、`jev.map`、Plan 档位、强度映射。
- `test/jev.test.mjs`（14）：中英词表、结构信号、短句抑制、Plan 强制、JSON 提取、判定校验、护栏钳制、提示词拼装。
- `test/config.test.mjs`（6）：默认值、独立开关、自定义档位、未知字段与非法值。
- `test/engine.test.mjs`（22，含 4 个 GPT 规划 / DeepSeek 执行配方用例与 2 个服务隔离用例）：自动换档发生在组装前、同轮只判定一次、升降档、模型主动换档在本轮不被回冲、状态快照去重、两个工具面、Plan 升降级、planMode 服务被隔离时从 `plan/mode` 日志读取、LLM 判定回落、强度映射、开关独立、策略段、子代理、无 Session 控制器时的回退路由。

另外做过两项一次性验证（脚本不随包发布）：

- 用 Harness 自带的真实 `@deepseek-ai/schemastery` 构建并校验 `Config`：默认值与 `lib/config.js` 完全一致，非法值被拒绝。
- 把真实 `index.js` 放进带桩 `dsh-tools` / `dsh-llm` 的沙箱，用 fake ctx 跑通 `apply()` → 四个工具注册 → 策略段 → 一次组装换档 → 状态快照 → 三个工具往返。

---

## 目录结构

```text
dsh-change-model/
  index.js            # 插件入口：Config、inject、apply
  lib/
    config.js         # 配置解析（默认值、严格校验、冻结）
    schema.js         # schemastery 行配置 schema（设置页表单）
    presets.js        # 档位声明/顺序/映射/强度适配
    jev.js            # Jev 决策内核：规则引擎、判定契约、提示词
    judge.js          # LLM 判定（受限调用 + 超时 + 解析回落）
    engine.js         # 路由核心：换档、状态快照、四个工具
    util.js           # 纯工具函数
  locale/{en,zh}.json # 插件标题与描述
  icon.svg            # 插件图标
  cordis.patch.yml    # bundle patch（插入插件行，默认零配置）
  examples/           # 可复制的按阶段分工配置
  test/               # 63 个用例
```

---

## 更新日志

### v0.4.1

- **修复**：0.4.0 的选择器在页面上不显示。只读状态路由用 `ctx.get('webServer')` 取服务，但本插件的 `inject` 只声明了 `tools`/`systemPrompt`/`llm`，取到的一直是 `undefined`，路由从未注册；浏览器请求 404 后拿不到档位，控件按「不足两个档位不渲染」的规则隐藏。现在改用 `ctx.inject(['webServer'], …)` 注册，与内置插件一致，并改用 `webServer` 要求的原生 `handler(req, res, peer)` 签名。
- **修复**：`agents` 服务不是硬依赖，会话查找改为容错，取不到时返回「未找到」而不是抛错。

### v0.4.0

- **界面选择模型分工**：输入框工具行新增两个下拉（规划模型 / 工作模型），选完立即对当前会话生效，`/plan` 自动使用所选规划模型。无需改配置文件，也不必重开会话。
- **`/stage` 命令**：界面与 Agent 共用的入口。`/stage` 查看当前分工与可选档位，`/stage planner=planner coder=coder` 设置，`/stage planner=default` 清除。
- **只读状态路由** `/change-model/stage`：界面读取分工走它，不写入会话日志。这一点很关键——命令执行会追加 `command/run` + `command/done`，对话视图会把它渲染成一行，若界面用命令读取，每次打开会话都会留下一行无意义的记录。
- **配置**：新增 `selector`（`enabled`、`plannerPreset`、`coderPreset`）。声明两个以上档位时默认开启。
- **测试**：新增 1 个用例覆盖只读路由不写日志，共 63 个。

### v0.3.0

- **换档提前到 pre-step 后置阶段**：路由不再只发生在 `system-prompt/assemble`，而是在 `agent/pre-step` 的后置阶段（`await next()` 之后）执行。此时 Plan 模式已提交 `plan/mode`，因此**退出计划模式的那一步就跑在执行模型上**，不再滞后一步。装配阶段保留一次兜底，同一步内通过 `routeSeq` 去重，只生效一次。
- **状态快照与路由同源**：快照在同一处理器里、路由之后生成，"`plan mode: inactive` 却配旧 preset"的瞬时不一致消失。
- **尊重 UI 手动选择**：以会话日志的 `model/selection` 事件为事实来源，识别出插件之外的选择并采纳，该轮不再覆盖；快照会写明 `a manual selection outside this plugin`。插件自己写入的同类事件按 provider/model 比对，不会被误判。
- **测试**：新增 4 个用例（UI 选择不被覆盖、退出计划模式同步换档、双钩子只换一次、自身切换不误判），共 59 个。

### v0.2.0

- **修复**：preset 用 `isolate: { planMode: true }` 把计划模式服务隔离在组内时，组外的插件 `ctx.get('planMode')` 恒为 `undefined`，导致开了计划模式仍按普通模式路由。现在优先读服务，读不到时回退到会话日志里最新一条 `plan/mode` 事件。
- **可移植**：`cordis.patch.yml` 不再写死任何 provider/model，默认 `presets: []`（内置思考深度阶梯），任何部署零配置即可用。
- **新增** `examples/stage-routing.yml`：按阶段分工的可复制模板，使用占位符而非某台机器的真实 id。
- **文档**：新增"先看清你的部署有什么（`list_models`）"、`/plan` 开关位置、真实会话验证结论；README 不再假设 `kg` 等私有分组存在。
- **验证**：56 个用例通过，并在真实 Web GUI 会话中跑通"规划模型出方案 → 审批 → 执行模型写代码"的完整交接。

### v0.1.0

- 首个发布：Jev 自动换档、`set_model` / `list_models` 自由调模、`switch_preset` / `list_presets` 档位切换、运行时策略段与状态快照。

---

## License

MIT

