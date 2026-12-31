# magpie_tunet 架构复审与优化记录

复审日期为 2026-12-31。范围仅包含 magpie_tunet，没有修改同级的 tunnel agent。本次检查云端直连凭据、Agent 模型目录应用、只读连通性预检、HTTP 接口边界、配置回滚、前后端模块职责与回归测试。

## 结论摘要

项目继续采用零运行时依赖的 Node.js 单进程面板，并由 Python/Node 原生助手在目标机执行各 Agent 的配置写入。SSH 隧道同步与云端直连保持为两条独立数据路径。云端直连写入目标 Agent 后，目标 Agent 可直接请求云端 Magpie，面板和 SSH 隧道不需要常驻。

本次落地的结构改进包括

- 将 HTTP 路由匹配、JSON 请求体限制、统一响应包络、安全响应头和请求 ID 提取到 lib/http-api.js
- 将云端 Base URL 与 Key 的本机安全存取提取到 lib/cloud-direct-settings.js
- 将云端多主机编排、响应校验、并发限制、状态更新与密钥脱敏提取到 lib/cloud-direct-service.js
- 增加按目标服务器执行的只读云端连接检查。它读取模型目录、验证 Key 并返回模型数量与目录指纹，不保存新 Key 或写 Agent 文件
- 将 SSH 配置文件的词法解析、通配符匹配和 Host 条目合并提取到 lib/ssh-config.js
- 将单页拆成 index.html、app.css、app.js 与 i18n.js，并删除重复的国际化脚本引用
- 将云端 Key 的状态检查改为实际解密。无法由当前用户恢复的凭据会报为配置不可用，不再仅凭文件存在显示“已保存”
- 保持旧的云端认证字段只用于迁移兼容。新本机设置记录和远端 Agent 管理记录不再保存认证模式，面板只提供通用网关 Key

## 运行时与数据路径

```text
浏览器
  ├─ index.html  页面结构和 panel token
  ├─ app.css     主题和布局
  ├─ i18n.js     中英文文案
  └─ app.js      视图状态和交互
       │ 本机回环 HTTP，X-Panel-Token
       ▼
lib/http-api.js  API 路由、请求解析、锁和响应包络
       │
       ▼
server.js       状态、同步调度、SSH 执行、业务服务组合和启动关闭
  ├─ 本地 Magpie  文件变更触发或可配置间隔检查
  ├─ SSH 隧道     远端 Agent 请求回到本地 Magpie
  ├─ 云端直连服务 lib/cloud-direct-service.js
  │    └─ SSH stdin 上的临时助手 tools/cloud-direct.py
  │         ├─ 远端读取云端模型目录
  │         ├─ native-cli.py 配置 Codex 与 Claude Code
  │         ├─ tools/agy-config.py 配置 Antigravity CLI
  │         └─ tools/agy-gateway.py 配置 Antigravity 共享网关
  ├─ lib/cloud-direct-settings.js  本机云端凭据存取
  └─ lib/ssh-config.js             SSH 配置解析
```

云端直连助手每次由面板通过 SSH 临时传送，凭据通过 SSH 标准输入传入。Key 不进入命令行参数、持久的远端请求文件、面板日志或 HTTP 响应。只读预检不调用配置写入器、不保存 Key，也不创建快照。远端 Agent 配置中会保存其实际连接云端所需的凭据，这是 Agent 在面板关闭后仍能访问网关的必要条件。

## 云端认证与凭据生命周期

认证设置只保留一个网关 Key，不再向用户提供 Bearer 与 x-api-key 之间的选择。模型目录、Codex 和 Claude Code 的云端请求使用 Authorization: Bearer。Antigravity 继续通过 Gemini 网关协议传递同一 Key，因为该客户端使用 Gemini 的凭据接口。旧版本保存的 auth 字段可读取，但新记录会在保存时迁移为统一格式。SSH 主机仍保留密钥或密码登录选择，该设置属于 SSH 连接，不属于云端 Magpie 认证。

本机设置存储在用户数据目录的 cloud-direct.json。Windows 使用当前登录用户的 DPAPI。Linux 与 macOS 使用仅当前用户可读写的文件权限。设置 API 只返回 Base URL 和 keySaved。读取状态会先尝试解密 Key，因此“已保存”表示当前面板进程可以恢复并复用该 Key。

保存凭据只验证格式和本机可恢复性，不证明云端服务可达，也不证明 Key 被云端接受。用户可在选择目标服务器后执行“检查云端连接”，从每台服务器读取目录并查看模型数量和错误。该预检不写 Agent 配置。成功读取目录并返回模型数才证明该远端能连通云端且 Key 可用。面板重启后进入云端直连页，应能看到原 Base URL 与已保存状态，Key 输入框保持空白。若显示配置不可用，应重新录入并保存 Key。

## Agent 模型目录行为

| Agent | 应用时写入 | 模型目录来源 | 认证路径 | 备注 |
| --- | --- | --- | --- | --- |
| Codex | provider、Base URL、Bearer Key、模型目录与能力元数据 | 目标服务器读取云端 /v1/models，并尝试合并 Codex 版本化目录 | Authorization: Bearer | 目录变化时由面板尝试刷新 Codex 后台，活动任务可能导致延后 |
| Claude Code | Base URL、Key、模型缓存 | 与同次应用读取的云端目录保持一致 | Authorization: Bearer | 应用和缓存采用事务式写入与验证 |
| Antigravity CLI | CLI 私有设置、Gemini 网关参数与自定义模型 | 同次云端模型目录 | Gemini 协议使用同一个 Key | 目标服务器的 agy 需支持 --settings，不支持时会拒绝应用，避免写坏用户全局设置 |
| Antigravity 共享网关 | 共享网关配置与模型目录 | 同次云端模型目录 | Gemini 网关协议使用同一个 Key | T3 bridge 作为可选集成独立处理 |

当云端 Magpie 新增或删除供应商、模型，或者修改模型元数据后，重新执行“一键应用”会重新读取目录并更新所选远端 Agent。当前云端直连没有驻留在远端的同步守护进程，也不会在面板关闭后自动推送变化。这个行为符合 Agent 直接访问云端的运行方式，同时避免让本机面板成为运行时依赖。

Codex 的 ultra 与 persistent 能力取决于云端目录返回的模型元数据或 Codex 版本化目录。服务端没有提供的档位不能由面板可靠推断。模型 ID 与档位元数据必须同时对照远端 /v1/models 与版本化结果排查。

## HTTP 接口约定

所有 /api/* 请求都要求 X-Panel-Token。写入请求使用 JSON 对象。所有正常 API 响应采用相同结构

```json
{ "ok": true, "data": {} }
```

错误响应采用稳定错误码、用户可读消息和请求 ID

```json
{ "ok": false, "error": { "code": "methodNotAllowed", "message": "...", "requestId": "..." } }
```

同时返回 X-Request-Id 和 X-Magpie-Api-Version: 1。错误请求会使用 HTTP 状态码，路由存在但方法错误时返回 405 与 Allow。JSON 请求体按字节限制为 1 MB。并发冲突使用 409。密钥和 SSH 密码不返回给 UI。

规范路径为 /api/v1/...，旧 /api/... 路径映射到同一处理器以保持兼容。完整路由表、请求形状、锁语义和远端助手包络见 API_CONTRACT.md。常用端点按用途分组如下

| 用途 | 端点 |
| --- | --- |
| 面板状态 | GET /api/state |
| 本地 Magpie 同步 | POST /api/sync/all、POST /api/hosts/{alias}/sync-target |
| 云端凭据 | GET/PUT/DELETE /api/cloud-direct/settings |
| 云端直连检查、应用与恢复 | POST /api/cloud-direct/probe、POST /api/cloud-direct/apply、POST /api/cloud-direct/restore |
| 服务器管理 | /api/hosts 及对应的更新、登录、隧道和检测端点 |
| Agent 配置 | /api/hosts/{alias}/native/*、Codex 修复与备份端点 |
| 本机 Codex 工具 | /api/local/* |
| 日志与面板生命周期 | /api/logs、/api/shutdown |

内部远端助手沿用 { ok, data } 成功封装。云端批次在 data.results 中按服务器和 Agent 返回细项。单个 Agent 失败只回滚该 Agent 事务，其他 Agent 会继续处理。目标服务器不支持 Antigravity 独立设置时，相关失败会显示具体错误。

## 配置写入与备份策略

云端直连为各 Agent 保存一份固定原始快照。重复应用更新当前管理配置，不生成按时间无限增长的备份。恢复前比对应用后指纹，发现用户自行改过管理字段时拒绝静默覆盖。多 Agent 由每 Agent 单独事务保护，应用失败时回滚该 Agent 的文件。

本地同步与云端直连状态分开保存。云端模式不会在面板重启时自动把远端切回本地网关。用户清除本机云端凭据只影响本机保存的 Base URL 与 Key，不会改变远端 Agent 已有配置。

原子文件替换和异常回滚已覆盖一般操作失败。当前没有跨重启的事务日志，因此在远端进程被强制终止或主机断电恰好发生在多文件提交期间时，仍可能需要根据面板状态重新应用或恢复。现有固定快照与冲突检测可避免盲目覆盖，但不能把多文件变更升级为文件系统级原子事务。

## 本次测试与需要实机验证的边界

测试入口为 npm test。它会自动发现 lib 下的 Node 测试和根目录、tools 下的 Python 测试，并检查 JavaScript、MJS 与 Python 语法。回归用例覆盖凭据保存及解密、统一 Bearer 请求、远端只读探测、云端目录校验、各 Agent 写入与独立回滚、Codex 刷新、HTTP 统一包络、锁、请求体字节限制和 SSH 配置解析。完整测试最终结果应以本轮最后一次 npm test 输出为准。自动化使用临时用户目录和模拟 SSH 子进程，不访问真实远端服务器或云端 Key。

自动化测试无法替代真实目标环境验证。上线前应在至少一台目标服务器使用只读预检确认 DNS、TLS、防火墙和 Key，再检查 /v1/models 目录及 Codex 版本化目录，随后应用一个 Agent 并验证模型选择与调用。Antigravity CLI 需要支持 --settings。若不支持，界面会报告该 Agent 失败而继续处理后续 Agent。另需确认服务器上的 Agent 版本和 T3 bridge 安装路径。

本轮最终回归测试于 2026-12-31 通过。Node.js 测试 131 项全部通过；Python 共 284 项，其中 233 项通过、51 项按环境条件跳过，失败为 0。`npm run check` 通过。自动化测试没有连接真实云端网关或用户服务器。Windows DPAPI、远端 DNS/TLS、防火墙、Key 接受情况和真实 Agent 运行态仍需在目标环境验证。

## 架构复审结论与后续优化

### 优先项

- 为远端助手的每个 Agent 结果补充统一的错误分类字段，同时保留对旧字符串错误的兼容。这样可以区分目录读取、CLI 能力检查、配置冲突、文件提交、恢复和回滚失败
- 为 cloud-direct.py 的多文件提交增加可恢复的 pending/committed 标记，以应对强制终止或断电发生在多个文件写入之间的情况。设计需复用每 Agent 的固定快照，不增加滚动备份，并对人工编辑保持冲突保护

### 结构项

- server.js 仍承载同步调度、SSH 命令构造、Agent 状态和路由注册。可按同步、主机、Codex 历史和日志等独立领域继续抽出服务模块，每次拆分应先建立模块测试再移动代码
- app.js 当前仍包含多个视图和事件绑定。等 API 契约稳定后，可按主机仪表板、同步、云端直连和 Codex 历史拆成浏览器模块，保持无打包器部署和清晰加载顺序
- 当前 /api/v1 已作为规范路径，旧 /api 路径继续兼容。下一步应根据真实外部调用情况安排旧路径弃用时间，并发布契约版本迁移说明
- 现有契约测试覆盖路由注册、标准包络和关键云端流程。可再逐步补齐剩余路由的请求字段、错误码和敏感字段契约测试。新增 Agent 应通过统一适配器返回目录指纹、配置写入和回滚状态

### 运行效率

- 目前面板规模适合 Node 单进程和现有文件缓存。除非主机数量或同步耗时明显增加，不建议引入数据库、前端框架、常驻远端守护进程或更重的构建系统
- 应用时每台服务器各读取一次模型目录，以确认各自可达性。只读预检也按服务器单独访问，当前不做跨操作缓存，避免连接检查结果与随后应用时实际目录不一致。SSH 主机并发限制为 3
- 继续保持零运行时依赖和无构建步骤。只有在前端状态复杂度或维护成本有实测增长后，再拆分 app.js；新增文件应有独立接口与测试，避免单纯按文件大小拆分
