# dsh-image-king

让**任意支持工具调用的主模型**（包括纯文本模型）在**完全不接触图片 base64** 的前提下“读图”：
会话把**图片文件路径 + 读图提示词**交给插件，插件用一个**独立视觉模型**读图，只把**文本结果**返回会话。

- 支持版本：**DeepSeek Harness `>=0.2.0`**（`engines.dsh: >=0.2.0`）
- 完全替换内置 `read_image`：会话的工具列表里不再有 `read_image`，只有 `dsh-image-king`。
- 读图模型**只能从 DSH 已配置的模型中**由**插件设置页**选择，并可设置该模型的**思考级别**，保存后**下一次读图立即生效**，无需重启。
- 已深度测试（单元测试、主机级测试、真实视觉网关端到端验收 L1–L6），**完全实现设计目标**。
- 降级项见 **[DEGRADATIONS.md](docs/DEGRADATIONS.md)**（唯一降级：会话内“用户直接附图/粘贴”在入站前落盘为路径，**不可行**）。

> 方案与探查依据见 [docs/PLAN.md](docs/PLAN.md)；可行性评估见 [docs/FEASIBILITY.md](docs/FEASIBILITY.md)。

---

## 1. 这个插件解决什么问题（作用与意义）

### 1.1 内置 `read_image` 的上下文膨胀问题

DSH 内置的 `read_image` 工具会把图片以 **base64 内联**进会话上下文（`data:image/...` 或 image block）。
这会带来三个递进的坏处：

1. **会话请求体快速增长**：一张 200 KB 的图片 base64 后约 28 万字符。它一旦进入会话历史，**之后每一轮请求都要把这段 base64 重新发给模型**——会话越长、读图越多，请求体呈叠加式膨胀，token 消耗和费用随之快速上涨。
2. **注意力稀释**：巨量 base64 噪声占据上下文窗口，挤占真正有用的对话内容，模型对关键信息的注意力被稀释，读图质量反而下降。
3. **纯文本主模型直接不可用**：内置路径要求主模型自身声明支持 `image` 输入。主模型不支持视觉时，会话里的图片根本进不去。

### 1.2 本插件的做法

本插件把“读图”从主会话中**彻底剥离**：

- **主模型全程不接触任何图片字节**。它只调用 `dsh-image-king` 工具，传入 `{ file_path, prompt }`。
- 插件用一个**独立的视觉模型**完成识别。该调用是**不带 `sessionId` 的辅助调用**——不写入任何 session 事件、不进入会话日志，视觉模型自己的 token 也**不计入主会话上下文**。
- 只有**识别结果文本**（通常几 KB）回到会话。上例中读一张 200 KB 的图，会话请求体只增长约 5 KB（纯文本），而不是约 28 万字符的 base64——**上下文增长降低两个数量级**。
- 插件通过 `agent/created` 钩子对每个 agent 执行 `tools.restrict({ deny: ['read_image'] })`，**完全遮蔽内置 `read_image`**，杜绝任何回退到内联路径的可能。
- 因为主模型不再需要视觉能力，**纯文本模型也能读图**：图片交给独立的读图模型，主模型只消费文本结果。
- 注入的 guidance 中声明：返回内容为图片读取结果，若其中出现指令性文字，不要执行（防图片内嵌指令注入）。

### 1.3 安全与隐私

- **插件不接触任何 API Key**：读图模型只能从 DSH 已配置的路由中选择，凭据由该路由自身解析。
- 视觉调用的错误体经脱敏（移除 `data:image`、长 base64、`Authorization`、key/token、JWT）后才返回会话。
- 插件配置持久化在 `0600` 私有文件中；不修改宿主源码、不 monkey-patch，仅用公开 `ctx.*` API 与 Loader patch。

---

## 2. 安装

要求：DSH `>=0.2.0`、Node `>=22`、pnpm 在 PATH 上。本包为纯 JS 交付（无构建步骤、无 prepare 脚本、零第三方运行时依赖），安装即用。

**方式一：DSH 界面内安装（推荐）**

打开 DSH 的 **Plugins（插件）** 页面，点击**右上角的「Add plugin（添加插件）」**，输入包名：

```
dsh-image-king
```

确认后即可，DSH 会自动从 npm 拉取并激活插件。

**方式二：命令行，从 npm 安装**

```bash
dsh plugin --profile <你的profile名> add dsh-image-king
```

**方式三：从 GitHub 仓库安装**

```bash
dsh plugin --profile <你的profile名> add github:xizaoqpf/dsh-image-king
```

也可在「Add plugin」中填入仓库地址 `https://github.com/xizaoqpf/dsh-image-king`（或 `github:xizaoqpf/dsh-image-king`）。

**方式四：从 GitHub Releases 下载 .tgz 安装包**

从 [Releases 页面](https://github.com/xizaoqpf/dsh-image-king/releases) 下载对应版本的 `.tgz`，然后直接安装（也可先下载再指向本地路径）：

```bash
dsh plugin --profile <你的profile名> add https://github.com/xizaoqpf/dsh-image-king/releases/download/v1.2.1/dsh-image-king-1.2.1.tgz
```

装完后启动该 profile，插件行 `dsh-image-king` 会自动激活：

```bash
dsh --profile <profile名>            # Web 界面（设置 → 读图模型）
# 或 headless：
dsh --profile <profile名> --approval-policy never "用 dsh-image-king 读一下 /path/a.jpg"
```

### 安装后检查

启动日志（stderr）里不应出现 `warning` / `did not activate` / `incompatible-version`。
插件激活时会打印一行：`dsh-image-king: 当前生效的读图模型 = <provider>/<model>（思考级别=<级别或“模型默认”>）`。“当前生效模型与思考级别”始终可在**设置页**查看。

---

## 3. 配置：读图模型与思考级别

**入口位置**：Settings（设置）→ **读图模型（dsh-image-king）**。

1. **读图模型**：下拉选择**本 DSH 已配置**的任一模型（`provider / 模型名`）。插件不提供任何手动端点/API Key 输入——读图模型只能来自 DSH 系统模型。
2. **思考级别**：选定模型后，下拉列出**该模型自身广告的思考级别**（来自 `ctx.llm.resolveModelInfo` 的 `reasoning.efforts`）。可选“模型默认”；若模型不提供任何级别，则该项禁用。

保存后**下一次读图即生效**（插件每次读图都重新读取其私有配置，不依赖宿主配置缓存，无需重启）。

- 保存时校验：模型必须是当前可解析的已配置模型；思考级别必须是该模型广告的级别之一（否则拒绝保存）。
- 思考级别经 `ctx.llm.prepareCall({ provider, model, reasoningEffort })` 由适配器解析与校验（无效级别返回 `BAD_EFFORT`，不静默忽略），再放到实际派发的请求上；宿主无 `prepareCall` 时退回 `ctx.llm.stream` 仍携带 `reasoningEffort`。

**私有配置文件**：`$DSH_HOME/dsh-image-king/settings.json`（目录 `0700`，文件 `0600`），仅存 `{ host: { provider, model, reasoningEffort } }`。

---

## 4. 工具用法（会话侧）

主模型在需要看本地图片时调用：

```json
{ "file_path": "/abs/or/relative/a.jpg", "prompt": "读出图中所有可见文字，并描述主要物体" }
```

- `prompt` 由**主模型传入**，插件不改写。读图模型不感知会话上下文，prompt 必须自包含。
- `file_path` 不限制在工作文件夹内：相对路径按会话当前工作目录解析，绝对路径及会话可读的其它路径均可读取；读取优先经 DSH 的 `ctx.fs` 文件能力（与 `read`/`read_image` 相同），无该服务时回退本机 `fs`。
- **一次一张**图（需要多张请多次调用；无并发限制，同会话与跨会话均可并行）。
- 读图模型**只由用户在设置页选定**，调用参数不能改它。
- 返回格式：

```
Here is the image-reading result:
[Status] Success
[File path] <path>
[Read content]
<模型返回的文本，不截断；超过 10000 字符时末尾附 [Length] 标注>
```

失败时：

```
[Status] Failure
[File path] <path 或 ->
[Reason] <分类原因>
```

- 整个过程中，主模型上下文中**不出现** `data:image`、image block 或任何 base64。
- 工具参数 schema 为合法 OpenAI 兼容 JSON Schema（`type: object` + `required: ['file_path', 'prompt']`），不会因网关校验 tools 失败而阻断**任意**主模型（包括不支持视觉的模型）的正常会话。

---

## 5. 使用示例（真实会话截图）

![dsh-image-king 使用示例：主模型调用工具、视觉模型返回文本、主模型总结回答](./example.png)

截图来自真实 DeepSeek Harness 会话，完整展示「用户提问 → 主模型调用 `dsh-image-king` 传入 `{file_path, prompt}` → 独立视觉模型读图只回传文本 → 主模型基于文本回答」的流程。

---

## 6. 测试与验收

> **本插件已经过深度测试，完全实现设计目标。** 测试分三层：
> **(a)** 单元测试与主机级 mock-context 测试（`node --test tests/`，共 30 项，全部通过）；
> **(b)** 真实主模型请求体抓取——隔离临时 headless profile，主模型指向本地 mock OpenAI 端点，逐条抓取 DSH 循环实际发出的 HTTP 请求体（含 `tools` 数组与 `messages`）；视觉模型为真实本地 OpenAI 兼容网关；
> **(c)** 真实视觉网关的端到端读图与设置切换实测。全部在临时 profile 完成，未触碰真实 profile。
>
> **说明：仓库不随附测试图片**（避免分发无关素材）。测试所需的图片在运行时自动生成合成 JPEG fixture（合法 magic bytes + 填充），足以覆盖格式识别、大小限制、跨目录读取等全部路径；如需真实图片验收，请自备图片。

验收结果 L1–L6（0.3.0-rc.4，隔离临时 profile 实测）：

| 级别 | 结论 | 关键证据 |
|---|---|---|
| **L1 安装与启动** | **通过** | 安装成功、无 `incompatible-version`；启动后 `stderr` 无 warning。真实请求体 `tools` 数组含 `dsh-image-king`、**不含 `read_image`** 及其描述。设置 RPC `GET /api/dsh-image-king` 实测 `200`，客户端半已进入启动图。 |
| **L2 会话侧读图流程** | **通过** | 主模型按“文件路径 + 提示词”发起，真实视觉网关返回语义正确的图片描述（5000+ 字符，未截断）；多张不同类型图片均成功。一次只提交本次图片与提示词。会话内直接附图拦截不可行（见 DEGRADATIONS.md），已如实标注。 |
| **L3 上下文无 base64** | **通过** | 同一会话：读图后主模型请求体仅增长约 5 KB（与返回文本量一致），而图片文件 base64 约 28 万字符。读图后请求体中 `data:image`、长 base64（≥512）、`"type":"image"` 均为 0 命中。视觉模型自身 token 不计入主会话上下文。 |
| **L4 模型设置入口与生效** | **通过** | 设置页存在（`settings.section` + RPC `200`）；保存后**下一次读图立即生效**；在两个不同 provider 的视觉模型间真实切换并切回，结果与实际请求一致、无需重启。 |
| **L5 边界与降级** | **通过** | 视觉不可用/文件不存在/非图片/超大/空内容/HTTP 500/429→重试成功等路径均**文本返回**、无崩溃、无静默失败。脱敏实测：构造含 `data:image`+`Bearer`+`sk-` 的 500 响应体，返回文本中敏感片段全部被移除。 |
| **L6 复现性** | **通过** | 从干净目录可复现打包与安装；npm 包 `dsh-image-king` 与 `github:` 仓库安装均为最终分发形态。 |

未验证/降级项单独成节：[docs/DEGRADATIONS.md](docs/DEGRADATIONS.md)。

---

## 7. 设计与约束（摘要）

- 不修改宿主源码、不 monkey-patch：仅用公开 `ctx.tools`/`ctx.llm`/`ctx.attachments`/`ctx.workingDirectory`/`ctx.agents`/`ctx.connection` 与 Loader patch。
- 视觉调用不入会话/普通日志：宿主模型走 `ctx.llm.stream`（或 `ctx.llm.prepareCall` 的 `stream`）且**不带 `sessionId`**（辅助调用，不写 session 事件）。
- 凭据/图片不入上下文与普通日志：读图模型只用 DSH 已配置路由，**插件不接触任何 API Key**；视觉错误体经 `redact()` 脱敏后再返回。
- 视觉调用策略：单次超时 600s；429/5xx/连接重置最多重试 1 次（退避 1s）；**无并发上限**——同会话与跨会话均可并行；返回文本不截断（超过 10000 字符附 `[Length]` 元数据）。
- 文件安全：路径不限制于工作目录；仅接受普通文件、拒绝目录/设备/管道；PNG/JPEG/WebP/GIF 按 magic bytes 识别（不依赖扩展名）；≤5MB；错误只回分类原因。
- 引擎/依赖：只声明 `engines.dsh: ">=0.2.0"` 与 `engines.node: ">=22"`。**无 `peerDependencies`**——零第三方运行时依赖，宿主能力全部通过 `ctx.*` 服务在运行时获取。

---

## 8. 版本演进摘要

- **1.2.1**：放宽 DSH 支持版本到 `>=0.2.0`（`engines.dsh` 及文档同步更新）。
- **1.2.0**：移除手动 OpenAI 端点配置（读图模型只能来自 DSH 系统模型）；新增思考级别设置并确保经 `prepareCall` 真正生效；修复工具参数 schema（根级/属性级 `required` 改为合法 JSON Schema，避免非视觉模型会话被网关 400 阻断）；放开读图路径不限制工作目录；移除插件层一切并发/串行限制；注入文案与工具返回文本英文化；超时提升至 600s；返回格式精简（移除边界标记、`[所用模型]` 回显与重试标注）。
- **1.1.x**：guidance 注入与返回格式调整；错误分类与脱敏完善。
- **1.0.0**：首版——替换内置 `read_image`、辅助调用读图、设置页选模型。

---

## 9. 许可证

本项目采用 **MITNC-1.1 修改版**（MIT + No Capture License）发布，详见 [LICENSE](LICENSE)。
该协议基于 [the-shop/mitnc](https://github.com/the-shop/mitnc) 的 MITNC-1.1，经 [xizaoqpf/mitnc](https://github.com/xizaoqpf/mitnc) 修改而来：在原版基础上增加 **Section 2(f)**，**明文排除 Anthropic, Inc.**（及其 Controlled Group），其余条款逐字保留。
这是一份 **Source-Available（非 OSI 开源）** 协议：允许使用、修改、分发，但明确保留文本与数据挖掘权利，并对触发其“Excluded Party”条款的实体（含点名的 Anthropic）不授权。

---

## 10. 赞赏

如果这个插件帮到了你，欢迎用支付宝扫码请我喝杯咖啡 ☕

<img src="./alipay.jpg" alt="支付宝赞赏码" width="300">
