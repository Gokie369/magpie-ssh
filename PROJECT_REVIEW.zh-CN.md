# magpie_tunet 项目审阅与优化建议

审阅日期：2026-12-30。当前结论是保留轻量架构，继续加强云端直连、模型目录一致性、配置恢复保护和运行时验证。项目范围只包含 `magpie_tunet`，未修改同级的 `tunnel agent`。

## 当前已经落地的能力

### 本地 Magpie 同步

本机面板监听 Magpie 和 OpenCode 配置文件，默认使用触发机制，文件变化后等待短暂稳定窗口再同步。也可以切换到检查模式，并自定义检查间隔。23:00 到次日 09:00 暂停自动同步，失败后使用退避重试。同步任务具备重入保护，每台主机最多并发三台，同一主机内按一次批处理串行写入。

本地同步会处理 OpenCode、Codex、Claude Code、Antigravity CLI、共享 gateway 和 T3 Antigravity。目录变化后会更新目标模型和元数据，Codex 变化会尝试刷新后台目录。有活动 Codex 任务时会延后刷新，避免中断正在运行的会话。

### 云端 Magpie 直连

面板现在把本地 Magpie 同步和云端 Magpie 直连分成两条独立路径。`/api/cloud-direct/apply` 会在远端读取云端 `/v1/models`，兼容 `data` 和 `models` 响应格式，合并 Codex 版本化目录与模型元数据，再一次性写入选中的 Codex、Claude Code、Antigravity CLI 和 Antigravity 共享 gateway。云端目录只在远端助手执行期间使用，面板不会保存网关 Key。

应用云端配置时，Key 通过 SSH 标准输入传给远端助手，不进入事件日志、API 返回或 SSH 命令参数。远端配置会保存实际连接所需的 Key，这是 Agent 直接访问云端 Magpie 的必要条件。恢复操作不需要再次提供 Key。

云端直连对每台 Agent 只保留一份固定的原始快照。重复应用不会生成时间戳备份链，恢复会校验应用后文件指纹，发现用户手工修改时拒绝覆盖。多 Agent 写入采用远端事务，后续 Agent 失败时回滚本次已经写入的配置。

T3 Antigravity 使用固定的云端 bridge 文件和固定原始快照，避免本地 Magpie 同步把云端配置覆盖。云端直连不会改变本地 Magpie 的来源状态，也不会让本地自动同步接管云端 bridge。

## 关键限制和设计取舍

- 云端 Magpie 只要提供 Base URL 和网关 Key 即可使用。远端服务器必须能访问该 Base URL，TLS 证书、DNS 和出口防火墙由远端环境决定。
- `/v1/models` 的模型 ID 是远端 Agent 目录的基础。Codex 版本化接口如果返回不同命名空间，会尝试按精确 ID 和唯一后缀匹配合并。无法唯一匹配的条目不会强行覆盖基础目录。
- Codex 的 `ultra` 和 `persistent` 来自云端目录的能力元数据。云端没有提供对应能力时，面板不会凭空声明该档位可用。
- 配置已写入只表示目标文件经过校验并写入。客户端是否已经加载配置还取决于 Codex、Claude Code 或 Antigravity 的版本和进程状态。Codex 会自动尝试刷新后台目录，无法安全刷新时会在同步详情中报告延后状态。
- 原始快照固定保留一份，手工修改管理文件后恢复会停止，以免覆盖用户的新配置。

## 当前架构地图

项目由一个本机 Node.js 面板和一组远端原生助手组成。模型请求在本地模式下由 SSH 隧道转发到本地 Magpie，云端模式下由远端 Agent 直接访问云端 Magpie。面板负责目标选择、目录读取、配置写入、状态验证和失败恢复。

```text
浏览器
  └─ index.html + i18n.js
       └─ 127.0.0.1 面板 API
            └─ server.js
                 ├─ 本地 Magpie：回环 HTTP + 文件指纹 + 触发/间隔调度
                 ├─ 本地模式 SSH：远端 Agent 请求通过 SSH 隧道回到本地 Magpie
                 ├─ 云端直连：远端 Agent 直接访问云端 Base URL
                 ├─ SSH 远端助手：sync-batch、cloud-direct、配置检查和 Codex daemon 刷新
                 ├─ native-cli.py：Codex、Claude Code 和助手分发
                 └─ tools：OpenCode、agy、Antigravity Gateway、ACP/T3 和历史修复
```

### 模块边界

- `server.js` 是编排层，管理本地状态、HTTP API、SSH、目录指纹、同步锁、事件日志、云端直连和恢复入口。
- `index.html` 是无运行时依赖的单页界面，包含布局、样式和交互逻辑。`i18n.js` 提供中英文消息。
- `native-cli.py` 在远端按白名单修改 Codex 和 Claude Code 配置，并使用固定原始快照保护恢复。
- `tools/cloud-direct.py` 读取云端目录，生成各 Agent 配置，执行多文件事务并在失败时回滚。
- `tools/sync-opencode.py` 合并 OpenCode 1.x/2.x provider。`tools/agy-config.py` 处理 agy，`tools/agy-gateway.py` 处理 Antigravity 共享 gateway。
- `tools/agy-magpie-acp.mjs` 负责 ACP 会话代理和目录更新。`tools/sync-t3-antigravity.mjs` 通过临时授权刷新 T3 Antigravity 缓存。
- 运行数据放在系统用户数据目录，配置快照和凭据不写入 Git 工作区。面板接入每个 Agent 只保留一份固定原始快照。

## 已完成的测试覆盖

Node 测试覆盖本地同步、云端直连输入校验、SSH 批处理并发限制、Key 脱敏、固定 snapshot、手工修改冲突、T3 bridge 回滚、Codex daemon 刷新和配置恢复。Python 测试覆盖 Codex、Claude Code、Antigravity CLI、共享 gateway、云端模型目录解析、事务回滚和跨平台路径处理。

每次发布前应执行 `npm test`、`node tools/test.js --check-only` 和 `git diff --check`。远端实机验证应另外确认远端能访问 Base URL，Agent 进程能读取对应配置，模型列表和实际请求使用的是同一组 ID。

## 下一批具体优化建议

### P1：增加云端独立预检

云端直连目前会在一次操作中读取目录并写入远端配置。后续可以增加只验证 Base URL、网关 Key、通用模型目录和 Codex 版本化目录的预检按钮，预检成功后再执行应用。这样可以在不修改远端文件的情况下发现地址、Key、TLS 或目录格式问题。

### P1：为异常终止补充 pending 和 committed 状态

当前每个文件已经使用原子替换，批次失败也会回滚。进程被强制终止或主机断电时，仍可能出现配置文件已经写入而状态记录尚未完成的窗口。可以增加轻量的待提交记录，在下次操作开始时识别并按文件指纹恢复，不增加新的备份副本。

### P1：区分配置、客户端和请求三种状态

同步详情可以分别展示配置已经写入、客户端已经识别和最近一次请求成功。这样能区分配置格式正确但客户端版本不支持、客户端已识别但云端认证失败等情况，也能减少不必要的后台重启。

### P2：增加失败项批量重试和修改预览

当前可以查看每个目标的结果并单独重试。后续可以增加仅重试失败项和预览将修改字段，让多服务器同步的恢复成本更低，也让用户在首次应用云端配置前看到 Codex、Claude Code、OpenCode、agy 和 Antigravity 的变更范围。

### P2：稳定接口后拆分单体文件

可以先按现有边界拆分 `server.js` 的 transport、目录、同步、Agent 适配器、历史和路由模块，再拆分 `index.html` 的主机卡片、同步页面、设置和历史工具。拆分时保持启动脚本、API 数据结构和零 npm 运行依赖不变。

### P3：共享短时目录快照

页面刷新、自动同步和手动同步已经有缓存与重入保护。后续可以让同一时间窗口内的状态查询、同步任务和健康检查共享一份短时 Magpie 快照。当前服务器规模无需引入 SSE 或前端框架。

建议顺序是先做云端预检和异常终止恢复，再做三态验证与失败项批量重试，最后拆分文件。这样能继续改善云端接入、模型档位完整性和重启判断，同时保持现有轻量部署方式。