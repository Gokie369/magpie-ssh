# magpie_tunet 项目审阅与优化建议

审阅日期：2026-12-30。当前结论：保留轻量架构，第一批的配置恢复保护、分目标同步和 ACP 模型热更新已落地；第二批补充了代理资源边界、生命周期清理、页面轮询、来源切换和云端直连。整体重写的收益低于逐项修复。

## 自动同步已启用

本机面板现已加载 T3 Antigravity 同步代码，并开启自动同步。已验证本机 Magpie 的 110 个模型与 W4130 上 T3 缓存中的 `magpie/` 模型 ID 完全一致，目录元数据指纹一致，缓存状态为 `ready`；另外保留原生 Antigravity 的 8 个模型。重复同步返回 `unchanged`。

模型目录来自本机 Magpie 的 `/v1/models`。默认触发机制监听 Magpie 和 OpenCode 配置文件，文件变化后等待 1 秒再经 SSH 刷新远端 T3 provider；检查模式按面板设置的间隔运行，默认 60 秒，允许 15 到 86400 秒。两种模式在 23:00 到次日 09:00 暂停，失败后最早间隔 30 秒重试。T3 缓存与预期 ID 集合完全一致后才记录同步成功。主机间最多并发 3 台，同一主机内按单次批处理串行写入；界面记录各主机、各 Agent 的同步状态。

保持本机面板、Magpie、SSH 隧道及远端 T3 服务运行即可。远端同步助手需要 Node.js 22，使用有效期 5 分钟的临时授权会话，刷新结束后撤销。未经配置的 T3 主机会跳过该步骤。

当前有两项使用限制：

- 初次创建 ACP Bridge 时仍要求至少有一个 Magpie 模型；运行中若目录变空，会清除 Magpie 选项，并阻止已选模型失效的会话继续发送请求。
- T3 ACP provider 的原生 8 个 Antigravity 选项仍保留；目录更新不验证每个供应商模型的工具调用兼容性。

调用链仍为 T3 Antigravity → 适配器 → 原生 `agy acp` → 会话 HTTP 代理 → Magpie。工具执行和对话行为由原生 agy 处理；供应商最终接收的请求还取决于 Magpie 的对应 provider，不能仅凭 T3 的 Agent 名称判断供应商的客户端限制是否满足。

实现位置：[目录与指纹](D:/jobs/Link/magpie_tunet/server.js:690)、[同步调度](D:/jobs/Link/magpie_tunet/server.js:869)、[SSH 刷新入口](D:/jobs/Link/magpie_tunet/server.js:1187)、[T3 刷新助手](D:/jobs/Link/magpie_tunet/tools/sync-t3-antigravity.mjs:113)。

## 阅读范围与项目结构

本次按模块检查了全部自有生产代码：`server.js`、`index.html`、`i18n.js`、`native-cli.py`、Antigravity 三个配置/桥接模块、新增 T3 同步助手、OpenCode 同步、Codex daemon 管理，以及历史发现、RPC、修复、备份和 Windows 文件操作模块。也检查了启动停止脚本、CI、测试入口和关键回归断言，并执行完整本机与远端隔离测试。随附 Tomli 按第三方依赖处理，检查了来源、许可证和实际加载路径。

当前结构的职责清楚：Node 后端管理本地状态、HTTP 与 SSH；Python 助手处理远端配置和历史文件；ACP 适配器扩展原生 Antigravity 的模型选择和路由。项目没有 npm 运行依赖，Python 旧版本的 TOML 解析器也随源码暂存，部署成本较低。

已有设计值得保留：

- 面板与远端隧道绑定回环地址，HTTP API 检查 Host、Origin 和面板 token。
- 密码只保存在进程内存中，远端使用 Magpie 占位 token，客户端元数据通过白名单筛选。
- 配置写入普遍采用临时文件和原子替换；Codex 历史修复还绑定会话 UUID、来源哈希、工具版本和目录。
- 备份清理使用服务器保存的预览凭据；Windows 与 POSIX 分别处理文件锁、路径与进程身份。
- 测试使用临时 home、模拟客户端和合成历史，具备 Windows、Linux、macOS CI 矩阵。

## 第一批：配置恢复与模型同步（已完成）

Codex 和 Claude 的冲突恢复现在只回退面板管理的字段，其他当前配置会保留；用户确认后，冲突的管理字段才会被覆盖。未冲突恢复仍使用接入前的原始快照。操作继续保留单份原始备份，不为每次恢复生成新副本。Codex 的注释-only TOML 也会保留。

每台主机分别记录各 Agent 的同步状态与指纹。OpenCode、Codex、Claude、agy、共享 gateway 通过一次远端 `sync-batch` 处理，T3 刷新单独执行；不同主机最多并发 3 台。自动同步跳过已成功目标，只重试失败目标，跳过目标状态 5 分钟后重新检查；手动同步会重新核对全部目标。目录轮询有重入保护，失败或轮询期间再次发生变化时继续收敛到最新目录。

ACP Bridge 初始化后每 30 秒刷新 Magpie 目录，新建或恢复会话前也会按需检查。目录变化会向现有会话发送模型选项更新；已删除模型会阻止对应会话继续发起请求。运行中目录允许为空并清除旧 Magpie 选项。

## 第二批：资源、界面和运行稳健性（已完成 / 有限保留项）

ACP 代理现在限制目录响应为 16 MiB、生成请求体为 32 MiB，拒绝无效 JSON 和压缩生成请求，过滤 hop-by-hop 请求头，并设置上游空闲超时。子进程关闭会清理请求、代理和 session 映射，先发送 TERM，1.5 秒后仍存活则发送 KILL。启动、RPC 调用和请求映射会随进程失败清理。面板隐藏时跳过界面刷新，关闭时清理轮询与同步定时器，并缓存本地配置文件及目录指纹。

ACP worker 仍按会话隔离并持续服务于该会话；进程关闭、失败和 bridge 关闭路径均会清理映射。项目当前没有新增独立的 ACP 空闲会话超时，以免无依据地结束长时间未活动但仍需恢复的会话。

## 5. P2：统一模型能力元数据（部分完成）

模型 ID 来自实时 Magpie，但 Codex、Claude 和配置助手所用能力主要取自本机 OpenCode 配置，ACP 则直接使用 Magpie 元数据。两条路径对相同模型可能得到不同的思考等级和限制。

输出上限字段已加入后端白名单，可传到共享 gateway 和 Codex 目录。Codex 目录仍从内置模板复制部分未显式声明的能力；ACP 则直接使用 Magpie 元数据。模型出现在列表中不代表已经验证对应能力。

建议统一内部模型结构，至少包含路由 ID、显示名称、协议、思考等级、上下文、输出上限和工具/图片能力。Magpie 提供的实际数据优先，OpenCode 补充缺失字段；再分别映射到各客户端。未知能力保留为未知，避免沿用其他模型的能力。

尚未统一不同客户端的能力结构，也没有统一上下文、输出上限、工具与图片能力的可信来源。证据：[元数据筛选](D:/jobs/Link/magpie_tunet/server.js:870)、[gateway 输出上限](D:/jobs/Link/magpie_tunet/tools/agy-gateway.py:104)、[Codex 模板生成](D:/jobs/Link/magpie_tunet/native-cli.py:85)、[ACP 元数据使用](D:/jobs/Link/magpie_tunet/tools/agy-magpie-acp.mjs:28)。

## 6. P2：统一配置文件和状态记录的提交顺序

单文件原子写入不能保证多个文件一起成功。`native-cli.py` 在接入时先写 record 再写配置；gateway 先写配置再写 record。进程被终止或磁盘写入失败时，会出现配置与记录不一致。agy 的 `commit()` 已有写入失败后的回滚，可作为统一方案的起点，但突然断电仍需要恢复流程。

建议统一“保存原始状态 → 记录待提交操作 → 写配置 → 校验 → 标记完成”的流程。启动时识别未完成操作，并根据文件状态恢复。先在配置助手中共用该能力，再扩展到需要多文件一致性的操作。

验收重点：模拟第二次文件写入失败后，重新运行能识别并恢复，不把部分成功显示为接入完成。

证据：[native 提交顺序](D:/jobs/Link/magpie_tunet/native-cli.py:487)、[gateway 提交顺序](D:/jobs/Link/magpie_tunet/tools/agy-gateway.py:244)、[agy 回滚实现](D:/jobs/Link/magpie_tunet/tools/agy-config.py:229)。

## 7. P2：减少重复状态探测并稳定界面更新（部分完成）

页面每 15 秒刷新状态；`/api/state` 和自动同步各自需要读取当前 Magpie 状态。配置文件摘要已按文件元数据缓存，减少相同内容反复计算；页面隐藏时停止轮询。多个标签页仍分别查询状态。

主机卡片现按 alias 复用 DOM，更新卡片内部状态时不替换整组卡片；SSH 和模型选项也按签名避免无变化时重建。

尚未让多个面板标签页与自动同步共享一次短时 Magpie 请求；状态刷新仍为轮询。若服务器规模或实际负载显示需要，可加入跨界面状态快照，再评估 SSE。当前规模不需要先引入完整前端框架。

证据：[指纹缓存](D:/jobs/Link/magpie_tunet/server.js:900)、[按主机更新卡片](D:/jobs/Link/magpie_tunet/index.html:788)、[页面轮询](D:/jobs/Link/magpie_tunet/index.html:1321)。

## 8. P2：把“配置已写入”和“原生客户端已使用”分开验证

共享 gateway 助手把字段写入 `~/.gemini/config/config.json`，其 `status()` 根据本地 record 和文件哈希判断接入状态。当前 4 个 gateway 测试验证了配置生成与恢复，但没有证明不同 Antigravity 版本都会消费这些字段。

建议像 agy CLI 的 `--settings` 能力探测一样，识别已安装的原生入口及版本，并用其配置/模型查询接口验证实际生效状态。状态可以分别显示“配置已写入”“客户端已识别”和“最近一次请求成功”，避免把写文件成功直接显示为整个接入已验证。

证据：[gateway 状态依据](D:/jobs/Link/magpie_tunet/tools/agy-gateway.py:149)、[当前配置格式](D:/jobs/Link/magpie_tunet/tools/agy-gateway.py:130)、[已有 CLI 能力探测](D:/jobs/Link/magpie_tunet/tools/agy-config.py:193)。

## 9. P3：稳定接口后再拆分大文件

`server.js` 约 2960 行，`index.html` 约 1859 行，已覆盖隧道、配置、目录、daemon、历史修复和备份管理。职责增长会使小功能修改牵动大型测试夹具。

建议按 transport、catalog、client integrations、history 和 HTTP routes 拆后端；前端拆为主机卡片、设置和历史工具。保留现有 `start.bat`、`npm start`、API 数据含义与零 npm 运行依赖。优先抽离已有稳定边界，不同时更换框架或协议。

这项主要降低维护成本，应放在前述正确性和运行稳定性问题之后。

## 本次已完成的修复与验证

除以上两批外，保留并完成先前的 T3 provider 识别、流式刷新完成判定、同步后精确 ID 核对和元数据指纹处理。T3 同步成功后不会把“等待刷新完成”误判为超时；未安装桥接的主机可跳过 T3 步骤。

本轮 Windows 验证：`npm test` 完整通过；JavaScript、前端和 Python 语法检查通过，Node 共有 85 个用例通过（后端 73、ACP 7、T3 5）；Python 共运行 215 项，其中 164 项通过、51 项按平台条件跳过。`git diff --check` 通过。

此前的 Linux SSH 隔离测试和远端 T3 缓存实机核对仍是单独历史验证，本轮没有重新连接远端。

仍需持续跟踪的事项包括：跨客户端统一模型能力数据、配置与状态记录的多文件事务、Antigravity Gateway 的原生客户端消费验证，以及按实际负载决定是否缓存跨标签页状态或拆分模块。ACP worker 继续按会话隔离，当前不设置静默空闲回收，避免误杀需要恢复的长会话。目录同步证明模型发现与缓存刷新链路可用；具体供应商模型的工具调用、上下文和取消行为仍需按实际使用模型验收。

## 当前架构地图

项目由一个本机 Node.js 面板和一组远端原生助手组成。模型请求仍由 Magpie 承载，面板负责来源选择、SSH 配置同步、状态验证和失败恢复。

```text
浏览器
  └─ index.html + i18n.js
       └─ 127.0.0.1 面板 API
            └─ server.js
                 ├─ 本地 Magpie：回环 HTTP + 文件指纹 + 触发/间隔调度
                 ├─ 云端 Magpie：Base URL + 网关 Key + /v1/models 探测
                 ├─ SSH 反向隧道：本地 Magpie 模式的 Agent 请求通道
                 ├─ SSH 远端助手：sync-batch、配置检查、Codex daemon 刷新
                 ├─ native-cli.py：Codex、Claude Code 和助手分发
                 └─ tools：OpenCode、agy、Antigravity Gateway、ACP/T3 和历史修复
```

### 模块边界

- `server.js` 是编排层，管理本机状态、HTTP API、SSH 隧道、Magpie 目录指纹、来源切换、同步锁、事件日志和恢复入口。
- `index.html` 是无运行时依赖的单页界面，包含布局、样式和交互逻辑。`i18n.js` 提供中英文消息。
- `native-cli.py` 在本机或 SSH 远端按白名单修改 Codex 和 Claude Code 配置，并用固定原始快照保护恢复。
- `tools/sync-opencode.py` 合并 OpenCode 1.x/2.x provider。`tools/agy-config.py` 处理 agy，`tools/agy-gateway.py` 处理 Antigravity 共享网关。
- `tools/agy-magpie-acp.mjs` 负责 ACP 会话代理和目录更新。`tools/sync-t3-antigravity.mjs` 通过临时授权刷新 T3 Antigravity 缓存。
- `tools/codex-daemon.py` 管理 Codex 后台目录刷新。`tools/codex-history-repair/` 负责历史修复、备份预览和清理。
- 运行数据放在系统用户数据目录，配置快照和凭据不写入 Git 工作区。面板接入每个 Agent 只保留一份固定原始快照。

当前生产代码规模约为 `server.js` 2960 行、`index.html` 1859 行、`i18n.js` 1185 行、`native-cli.py` 926 行。这个规模仍可维护，但新功能应优先沿现有边界增加测试，避免继续向两个单体文件堆叠无关逻辑。

## 下一批具体优化建议

### P1：把云端验证和远端写入分成两个动作

现在“应用来源并同步”会在一次操作中验证云端、保存云端凭据并写入所有远端 Agent。建议增加“验证云端连接”按钮，只执行 Base URL、网关 Key、通用模型目录和 Codex 版本化目录检查，成功后再由用户执行应用同步。这样可以在不改变远端配置的情况下发现地址、Key、TLS 或模型目录问题，也能减少重复同步。

### P1：统一模型能力的内部数据结构

当前 `normalizedMagpieCatalog`、`modelMetadata`、Codex 目录生成、agy 元数据和 ACP 元数据各自做了一次映射。同一个模型的 `ultra`、`persistent`、上下文窗口、输出上限、工具和图片能力可能在不同 Agent 适配器中得到不同结果。建议建立一个内部模型对象，固定包含路由 ID、显示名称、协议、思考档位、上下文窗口、输出上限、工具能力和图片能力。Magpie 返回的字段优先，OpenCode 只补缺失字段，未知能力保持未知。

### P1：为多文件接入增加提交日志

Codex/Claude、agy 和共享网关都需要同时写配置文件、原始快照和状态记录。单文件原子替换只能保证单个文件，进程被终止时仍可能留下“配置已写入、记录未完成”的中间状态。建议统一为“保存原始状态 → 写入 pending 记录 → 写配置 → 重新读取校验 → 标记 committed”，面板启动时恢复未完成操作。

### P1：区分三种验证状态

现在部分 Agent 的“成功”主要表示配置文件已经写入。建议在同步详情中分别显示“配置已写入”“客户端已识别”“最近一次请求成功”。这样可以区分配置格式正确但客户端版本不支持、客户端已识别但上游认证失败等情况，减少用户误以为必须重启后台的判断。

### P2：增加失败目标批量重试和同步预览

目前可以查看每个目标并单独重试。可以再增加“仅重试失败项”和“预览将要修改的字段”，让多服务器同步的恢复成本更低，也让用户在首次接入云端前看到 Codex、Claude Code、OpenCode、agy 和 Antigravity 将被修改的范围。

### P2：在保持边界后拆分单体文件

先把 `server.js` 按已经存在的边界拆成 `transport`、`magpie-catalog`、`sync-engine`、`agent-adapters`、`history` 和 `routes`，再把 `index.html` 的内联脚本拆成主机卡片、同步页面、设置和历史工具模块。拆分时保持 `npm start`、启动脚本、API 数据结构和零 npm 运行依赖不变。

### P3：减少重复状态探测

当前页面刷新、自动同步和手动同步已经有部分缓存和重入保护。后续可以让同一时间窗口内的页面查询、同步任务和健康检查共享一份短时 Magpie 快照，并清理或正式使用 `magpieFingerprintCache`。服务器规模较小时无需引入 SSE 或前端框架。

建议执行顺序是先做云端“验证连接”与统一模型能力，再做多文件提交日志和三态验证，最后拆分文件。这样可以直接改善当前最容易遇到的云端接入、模型档位不完整和重启判断问题。
