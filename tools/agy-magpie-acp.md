# 在 T3 的 Antigravity 中选择 Magpie 模型

在 W4130 的 T3 聊天窗口选择 **Antigravity**，搜索 `magpie/`，即可选择 Magpie 模型。例如 `magpie/auto/deepseek-v4.1-flash` 或 `magpie/agr-gemini/gemini-4-neon`。思考等级从 Magpie 元数据读取，在独立下拉框中选择。

当前远端已安装到 `/home/gokie/.t3/tools/antigravity-magpie/`。T3 的 Antigravity `binaryPath` 指向其中的 `bin/agy`，该入口调用 `agy-magpie-acp.mjs`；真正的 Antigravity 仍是 `/home/gokie/.local/bin/agy`。普通终端中的 `agy` 使用原有入口。

## 模型与连接

适配器每次启动从 `GOOGLE_GEMINI_BASE_URL` 对应网关的 `/v1/models` 获取目录。当前地址为 `http://127.0.0.1:3425`。T3 继续使用 `gemini-api-key` 提供 Magpie 凭据。适配器读取目录后，在桥接层处理 T3 的认证请求，避免再次调用原生 ACP 的 API Key 登录流程。

原生 `agy acp` 使用 Gateway 模式和 `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`。推理走 Gemini 兼容接口，例如 `/v1beta/models/<模型 ID>:streamGenerateContent`。原生客户端生成 `antigravity/cli/1.6.0` 开头的 User-Agent，适配器原样转发。Magpie 转发到供应商时还可能调整请求，Magpie 的客户端记录只能证明入站标识。

Magpie 模型在 ACP 中使用 `magpie/<原始模型 ID>`；请求发送到 Magpie 时去掉最外层 `magpie/`，保留供应商和路由组名称。原有 8 个内置模型也保留，列表名称以 `Antigravity ·` 开头；自定义模型以 `Magpie ·` 开头。`magpie_tunet` 自动同步本机模型目录后，会刷新 T3 的 Antigravity 模型缓存，ACP Bridge 每 30 秒检查目录。已有会话收到模型选项更新通知，不需重连。

T3 会重新生成 ACP 的 `settings.json`。适配器通过 `--cli_dir_name magpie-gateway` 隔离原生 CLI 设置，继续使用原有会话目录。8 个内置选项按 agy 1.6.0 固定，升级后需重新核对。Magpie 的模型目录独立动态加载。

从旧版升级时，如果建会话提示 `Authentication required`，请在没有 ACP 会话运行时检查对应 T3 profile 内的 `antigravity-acp/cache/acp-auth-state.json`。若内容仅为 `{"methodId":"gemini-api-key"}`，将它改名备份后重新连接。保留 T3 的密钥和 `settings.json`。若切回旧版，可在原文件不存在时把备份改回原名。

保持本机面板和 Magpie 运行，开启“自动同步”后，面板每 5 秒检查目录和相关元数据，变化后等待 1 秒再同步；失败后最早间隔 30 秒重试。远端目录同步需要 Node.js 22 和运行中的 T3 服务，使用临时授权会话完成刷新后即撤销。Bridge 每 30 秒检查模型目录，发现变化时通知现有会话；手动新建或恢复会话前也会检查。运行中的 Bridge 遇到空目录会移除所有 Magpie 选项，Bridge 初次启动仍要求至少一个模型。一轮推理会固定使用开始时的目录快照。若当前会话模型被删除，下一轮请求会被拒绝并要求重新选择。

## 执行路径

T3 Antigravity provider → `bin/agy` → 适配器 → 原生 `agy acp` → 每个会话独立的本机 Gemini HTTP 代理 → Magpie。对话、权限请求、终端、文件、MCP 与工具执行仍由原生 Antigravity 处理。

适配器向 T3 提供扩展的 ACP 模型选项，处理自定义模型与思考等级选择，并在 Gemini 请求中应用它们。请求的对话内容、工具定义和工具结果交给原生 Antigravity；辅助推理请求也发送到当前选择的 Magpie 模型。每个会话独立启动原生 ACP 和 HTTP 代理，防止并行会话串用模型。选择保存在 profile 内的 `magpie-bridge/selections/`，用于恢复会话。

原生 Antigravity 的自动压缩阈值仍采用其内置设置。选择上下文窗口更小的上游模型时，可在接近上限前使用 `/compact`；切换自定义模型不会修改 Antigravity 内部的上下文窗口设置。

代理只监听远端的 `127.0.0.1` 随机端口，随 ACP 进程退出。`magpie-bridge/requests.ndjson` 只记录请求时间、模型、思考等级、路径和 HTTP 状态，不记录密钥、提示词或工具内容。

## 验证与维护

本地运行 `node --test tools/agy-magpie-acp.test.mjs` 验证路由、思考等级、输出上限、工具数据保留和取消通知。

在 W4130 使用 agy 1.6.0 和独立测试会话验证了 Gateway 的 Gemini 流式请求。`magpie/agr-gemini/gemini-4-neon` 返回 HTTP 200 和预期文本，Magpie 的 `agent` 字段为 `antigravity`。T3 的认证和目录探测通过，实测缓存状态为 `ready`，包含 110 个 Magpie 模型和 8 个内置选项。Neon 的思考等级包括 low、medium、high 和 xhigh。

旧版曾验证两个并行原生会话分别调用 DeepSeek 和 Gemini、使用 `run_command` 读取测试文件以及恢复原模型选择。切换 Gateway 后尚未重做这组真实工具调用测试。

更新时，将此目录中的 `agy-magpie-acp.mjs` 上传到上述远端安装目录，然后在 T3 中重新连接 Antigravity。适配器支持 Node.js 18 及以上版本；远端现用 Node.js 22。

恢复原版连接时，在 **W4130 → Antigravity → 二进制路径** 中填回 `/home/gokie/.local/bin/agy`，再重新连接。改动前的完整配置快照保存在安装目录的 `settings.before-bridge.json`；只恢复二进制路径即可退出适配器，不必用旧快照覆盖后续设置。
