# magpie SSH 隧道面板

[English](README.md) | 简体中文

这是一个运行在 Windows 上的 SSH 反向隧道管理面板，用来把本机运行的 [magpie](https://github.com/yetone/magpie) 网关连接到一台或多台 Linux/Unix 服务器。面板使用系统自带的 `ssh`、原生 `codex` 和原生 `claude` 命令，不安装或维护任何 CLI 包装器。

## 功能原理

每台服务器建立如下转发：

```text
远程 127.0.0.1:<远程端口>  <-- SSH 反向隧道 -->  本机 127.0.0.1:<本机 magpie 端口>
```

这样，服务器上的 CLI 就能使用 Windows 本机的 magpie。每台服务器可以单独开启，也可以全部开启；隧道断开后会自动退避重连。

## 环境要求

### Windows 本机

- Windows 10 或 Windows 11。
- Node.js 18 或更新版本：<https://nodejs.org/>。
- Windows OpenSSH 客户端（Windows 通常自带 `ssh`、`ssh-keygen` 和 `scp`）。
- 本机已经运行 magpie，或者允许面板启动 magpie：<https://github.com/yetone/magpie>。

### 远程服务器

- Linux 或其他 Unix-like SSH 服务器。
- 可用的 SSH 登录和用户主目录。
- `curl`，用于连接检查和推理测试。
- `python3` 3.7 或更新版本，用于同步、原生配置和历史修复。TOML 解析器已随工具附带，无需 pip 或额外 Python 包。
- 建议安装 `bash`，用于发现 CLI 路径和执行可选的 Codex 后台重启。

## 下载和启动

在 GitHub 页面通过 **Code → Download ZIP** 下载并解压，然后双击 `start-hidden.vbs`，完全不会出现窗口；如果想看到控制台日志，则双击 `start.bat`。也可以使用 Git：

```powershell
git clone https://github.com/Gokie369/magpie-ssh.git
cd magpie-ssh
wscript start-hidden.vbs
```

面板默认只监听 `http://127.0.0.1:3480`，通常会自动打开浏览器。项目没有需要执行 `npm install` 的依赖。

### 无窗口启动

`start-hidden.vbs` 用完全相同的方式启动后台，但不会出现 cmd/PowerShell 窗口。输出写入 `%LOCALAPPDATA%\magpie-ssh-panel\panel.log`（UTF-8，超过 1 MB 时自动丢弃最旧的行，文件始终不超过 1 MB），因此启动错误仍然可以排查。停止时用网页里的“退出面板”，或双击 `stop-hidden.vbs`；无窗口模式下没有 Ctrl+C 可用。

`start.bat` / `stop.bat` 仍保留，用于需要查看控制台时排障。桌面快捷方式应指向 `wscript.exe "<目录>\start-hidden.vbs"`（或直接指向 `start-hidden.vbs`），才能保持无窗口。

面板将服务器选择、端口和本机设置保存在 `%LOCALAPPDATA%\magpie-ssh-panel\hosts.json`，与代码仓库分开。旧版项目目录中的 `hosts.json` 会在启动时迁移到这个位置，成功写入后移除旧文件。密码不写入此文件。Linux 的运行数据目录为 `${XDG_STATE_HOME:-~/.local/state}/magpie-ssh-panel/`。

事件列表保存在同一用户数据目录的 `events.jsonl`，有大小上限，重启后仍可查看。文件仅保存事件类型、服务器别名、数值计数和已知 CLI 名称；错误原文、会话名称、模型回复和凭据不落盘，完整消息只保留在本次进程内存中。面板管理的 SSH 进程有关闭和超时上限，必要时强制结束卡住的本地子进程；同时点击启动 magpie 只会执行一次启动。

## 快速开始

1. 启动 magpie，确认本机 API 监听 `3425` 端口；也可以在“设置”里改端口。
2. 打开面板，选择“添加服务器”。
3. 从“本机 SSH 配置中的服务器”选择扫描到的别名。面板读取 `~/.ssh/config` 和其中的 `Include` 文件，支持多个文件、通配符和含空格的路径；“重新扫描本机 SSH”可刷新列表。扫描不执行 `Match exec`、代理命令或读取私钥内容，真正连接仍由系统 OpenSSH 解释原始配置（包括跳板机及其他 SSH 设置）。
4. 新别名可以手动填写地址、用户、SSH 端口和可选的本地私钥路径，保存到本机 `~/.ssh/config`。远程隧道端口通常填写 `3425`。
5. 选择“本地密钥 / SSH Agent”或“服务器密码”。密钥模式复用 SSH 配置中的 `IdentityFile`、默认密钥和 Agent；有口令的密钥需先加入 Agent。密码模式直接使用密码，不安装密钥；密码只在本次面板进程内存中用于连接和重连，退出后清除，重启后在服务器卡片“连接方式”重新输入。若希望改成专用密钥，可单独使用“配置免密登录”，仅在明确点击此操作时生成密钥并安装公钥。
6. 打开服务器卡片上的开关。用“检查”验证远程 HTTP 通路，用“网关推理测试”验证网关模型能否返回文本。
7. 可以开启“面板启动时自动开启隧道”和“自动同步 magpie 配置”。

不同物理服务器可以使用相同远程端口。同一台物理服务器上的不同用户共享端口空间，需要使用不同端口。隧道两端都绑定回环地址，不是公开反向代理。

首次 SSH 连接使用 OpenSSH `StrictHostKeyChecking=accept-new`：新指纹会自动记录，但已记录的指纹发生变化时会拒绝连接。安全要求较高时，请提前人工核对服务器指纹。

本地 SSH 文件、私钥和密码不会作为配置同步内容发送到远程或仓库。扫描结果仅供本机回环面板使用。运行配置、密码助手和新日志写入仓库外的用户数据目录；仓库还忽略 `hosts*.json`、`.ssh/`、环境变量文件、私钥文件、日志、数据库备份和本地导出。代码和测试使用虚构服务器与会话示例。

## 在本机或服务器直连供应商

直连按机器和 CLI 生效。选中的 Codex 或 Claude Code 会直接访问供应商，推理请求不经过 Magpie 或反向隧道。其他客户端继续使用各自的配置。面板修改的是 CLI 配置，不修改 Magpie 程序。

1. 如果 Magpie 正在管理本机 CLI，先在 Magpie 中断开该客户端或选回原生模型。关闭待切换的客户端及其常驻进程。本机需要可用的 `python` 命令，远端需要 `python3`，版本均为 3.7 或更高。
2. 在“本机直连”中选择 Codex 或 Claude Code。要改服务器，请点对应服务器卡片中该 CLI 的“直连”。选择协议匹配的供应商，或手填不含密钥的 HTTPS 基础地址。Codex 使用 Responses API，地址通常以 `/v1` 结尾。Claude Code 使用 Anthropic API，按供应商要求选择 `x-api-key` 或 Bearer。不要填完整的 `/v1/responses` 或 `/v1/messages` 请求地址。
3. 如需停止本机 Magpie 对该条目的路由、回退和常规后台刷新，单独确认“在 Magpie 中停用”。该开关调用 `magpie provider off`，**影响共用本机网关的所有客户端**，包括从远端直连弹窗操作时。停用项仍可直连。请核对同一供应商的其他条目和临时停用的到期时间。手填地址没有关联开关。
4. 核对供应商原始模型 ID，填入专用 API Key，确认“应用直连”。面板不会从 Magpie 导出已有密钥。**专用密钥会明文保存在目标 CLI 配置中**。Codex 使用 `CODEX_HOME` 下的 `config.toml`，默认在 `~/.codex/`。Claude Code 使用 `~/.claude/settings.json`。只有确认远端应用时才会通过 SSH 发送专用密钥，请先核对服务器身份。
5. 重新启动客户端和常驻后台，通过新会话验证。面板的“网关推理测试”仍走网关。直连不使用 Magpie 的路由、回退、代理或模型目录，模型能力由 CLI 和供应商决定。Codex 使用独立的 `panel_direct`，按供应商分组的旧会话可能暂时不可见。

在同一弹窗点“恢复原配置”可还原面板首次接入前的配置，重启客户端后生效。恢复不会更改 Magpie 的供应商开关，需要时单独点“在 Magpie 中启用”。请检查 CLI 启动参数、环境变量、配置档和 Magpie 后续写入是否覆盖了直连设置。已有请求、后台任务和其他条目仍可能被供应商识别，直连无法保证供应商看不到任何 Magpie 活动。

## 通过网关原生接入 Codex、Claude Code 和 Antigravity CLI

服务器卡片提供 Codex、Claude Code 和 Antigravity CLI 的接入/恢复按钮。Antigravity CLI 需先在服务器安装 `agy`（支持 `--settings`）；点击“检查”会检测安装情况，未安装时不会自动下载。接入后仍然使用原生命令：

```bash
codex
claude
agy   # agy 接入后新开终端，或先执行 source ~/.bashrc
codex -m <magpie-model-id>
claude --model <magpie-model-id>
```

不会安装 `codex-magpie` 或 `claude-magpie` 包装器。

### Codex

- 在 Codex 0.180.0 中，输入 `/model` 并选择 `codex/gpt-6.3-astra`。Persistent 在第一层推理菜单，Ultra 在 **More reasoning…** 子菜单。按 `s` 只对当前会话生效，按回车设为默认值。
- 同步 Codex 时，面板只请求一次 Magpie 的版本化目录，供本轮所选服务器共用。按模型同步推理档位及默认值、服务档位、输入类型、上下文窗口和多代理设置。匹配到远端 Codex 内置模型时，保留原版模板和指令。面板不会从网关目录导入提示词或工具定义。旧版网关可回退到普通模型列表。两份列表的模型 ID 不一致时，保留原 Codex 目录，其他 Agent 仍可同步。
- 托管后台刷新后，面板逐项核对模型 ID 和推理档位。客户端提供默认推理档位、输入类型、服务档位 ID 和多代理版本时也一并核对。只有版本化接口发生变化时，可点击“同步 magpie 配置”立即获取最新目录。日常刷新状态不会下载这份大目录。
- 保留原来的 `model_provider` ID，因此已有 Codex 会话仍属于原来的 provider/history 列表。
- 把该 provider 指向 `http://127.0.0.1:<远程端口>/v1`，使用 Responses API 和本地占位 bearer token。真实上游凭据仍保留在 Windows 本机的 magpie 中。
- 写入 `~/.codex/magpie-models.json`，通过 `model_catalog_json` 注册实时 magpie 模型和可用的思考程度，之后可以在 `/model` 中选择。
- 目录同步允许正常切换模型、思考程度及其他无关设置，保留当前 `config.toml` 字节、原始备份和恢复冲突基准；provider、端点、认证或目录路径被修改时仍拒绝同步。面板会刷新真实的当前模型和配置变更状态。
- 自动同步或面板中的同步操作发现 Codex 目录变化后，会自动刷新远端托管后台并验证实际模型目录，不需要再手动点击重启。检测到 Codex 正在执行任务时会等待任务结束，之后自动重试。刷新失败也会按退避间隔重试。手动重启按钮仍保留，适合需要立即强制刷新的场景。
- 启动后通过 `daemon version`、进程身份及只读 `config/read`、分页 `model/list` 检查实际加载结果，显示后台版本和模型数。失败会显示诊断，不再仅凭命令退出成功判定完成。整个检查不调用模型。
- 重启可能中断使用该托管后台的任务。VS Code 扩展及 `codex --no-daemon` 运行的是独立进程，需要重新加载 VS Code 窗口或重开 CLI；后台重启也不会自动升级独立安装的后台包。已有 CLI 界面仍缓存旧列表时，可重开后检查 `/model`。

每张服务器卡片还提供“Codex 目录”。留空时从服务器环境或登录 shell 读取 `CODEX_HOME`，未设置则使用 `~/.codex`；显式填写绝对路径或 `~/...` 时优先采用。原生配置、模型目录、会话发现、历史修复、备份管理和后台服务命令统一使用该目录。Claude 仍使用正常的 `~/.claude` 配置和恢复记录。切换目录后需要重新检查历史或预览备份。

Codex 配置通过完整 TOML 解析器读取，写入前校验编辑后的语义。支持多行字符串、带引号和点分键、内联表，并保留无关语句的原始文本。Python 3.11+ 使用 `tomllib`，旧版本使用随工具附带、未修改的 Tomli 2.0.1 源码和许可证。

### Claude Code

同步详情中的模型数来自远端 Claude Code 的网关缓存。面板通过隧道读取 Claude 可用的模型别名，逐项比对 ID 和显示名称，只更新绑定当前网关的已有缓存。如果尚未生成缓存，请先启动一次 Claude Code，再执行同步。已打开的会话若仍显示旧列表，重新打开该会话即可。

目录不完整或出现重复 ID 时保留旧缓存。开启自动同步并选择触发模式后，同步失败最多追加三次重试，夜间暂停规则照常生效。

- 修改 `~/.claude/settings.json`，写入远程 magpie 地址、模型和认证 token。
- 新安装默认关闭 `bypassPermissions`。只有在确认服务器和项目可信时，才在“设置”里开启；它会跳过 Claude Code 的权限确认，安全风险较高。
- 新接入时保留用户设置的输出上限、压缩阈值和网络偏好。缺失的压缩阈值由 Magpie 或本机 OpenCode 提供的窗口大小推算，例如 40 万窗口对应 32 万压缩阈值。后续同步仅更新仍由面板管理的阈值。
- 旧版接入仅在当前配置和原始快照的哈希都匹配时，才会移除面板写入的 32768 输出上限或恢复用户原值。自动同步会保留原有的非必要网络请求限制。如需使用接入前的网络设置，请先核对本地修改，再恢复原配置并重新接入。

### Antigravity CLI（agy）

- 使用 Gemini 协议：`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<远程端口>`（不加 `/v1`），以及本地占位 `GEMINI_API_KEY=magpie`，真实上游凭据仍在 Windows 的 magpie。magpie 必须支持 Gemini `/v1beta` 接口。
- 写入独立的 `~/.gemini/antigravity-cli/magpie-ssh-settings.json`，包含 `modelProvider=gemini`、默认模型和 `customModelsConfig.customModels`。不把 API-key 模式永久写进用户的 `settings.json`，不修改 Google 登录、会话历史或 Antigravity 桌面版共享网关。
- 在 `.bashrc`、当前 Bash 登录启动文件（`.bash_profile` / `.bash_login` / `.profile` 中实际生效的一份）以及已有 `.zshrc` 中加入 `magpie-ssh agy` 标记块。该函数只给原始 `agy` 进程传递会话配置和环境，不安装另一套 CLI，不污染父 shell 的环境变量。新终端直接输入 `agy` 即可；旧 Bash 执行 `source ~/.bashrc`，旧 Zsh 执行 `source ~/.zshrc`。
- `/model` 中选择 `magpie/<供应商>/<模型>`；可用的 `low/medium/high/xhigh/max` 思考程度按元数据加入独立模型项。也可用 `agy --model magpie/<模型 ID>`，命令行选择优先于默认值。模型目录随“同步 magpie 配置”更新；已有 ACP 会话会收到目录变更通知。当前选择的模型若被移除，该会话会明确拒绝后续请求并要求重新选择。
- `agy remote-control`、`--remote-control`、`usage`、安装更新、帮助以及显式 `--settings` 命令绕过面板函数的网关参数，保留原始账号行为。若原本已启用其他 `AGY_LLM_GATEWAY_URL`、桌面共享 gateway 或第三方 agy 函数，面板会拒绝覆盖；请先解除冲突。
- 点击“恢复 Antigravity CLI”移除面板函数并恢复独立配置。已有 shell 的函数在重开终端后移除；如果启动文件有其他修改，只删除面板标记块，保留其他修改。面板保留本次接入前的固定原始备份，不创建滚动备份。agy 自己通过 `/model` 写入用户配置的面板模型项会恢复到原选择，其他用户设置保留。

此接入是让 **agy 使用 magpie**，不是把 Google 账号登录令牌同步到服务器，也不是安装 magpie 的 `agy-cli` 上游 provider 插件。

Codex/Claude 接入都会先按字节保存一份固定原始快照，不会反复追加备份。点击“恢复 Codex”或“恢复 Claude”即可恢复接入前由面板管理的配置。若配置已被修改，恢复前会要求确认，并只还原面板管理的字段，保留其他当前设置；被修改过的管理字段会被覆盖，不会另建当前文件备份。配置未发生冲突时，恢复会写回原始快照。恢复 Codex 时，面板还会重启它的后台 app-server，以清除缓存的模型目录。重启会中断正在运行的 Codex 任务；之后请退出并重新打开 Codex TUI，VS Code 里的 Codex 窗口也要重新加载，列表才会更新。

## 云端直连 Agent 配置

侧栏中的**云端直连**页面可以把选定服务器上的 Codex、Claude Code、Antigravity CLI 和 Antigravity 共享网关配置为直接调用云端 Magpie。SSH 只负责把配置和模型目录写入远端。应用完成后，Agent 通过云端 Base URL 请求模型，不需要本地 SSH 反向隧道。

勾选 Antigravity CLI 时，远端登录 shell 的 PATH 中必须有支持 `--settings` 的 `agy`。如果缺少该命令或版本不支持，只回滚 Antigravity CLI 自己的配置，Codex、Claude Code 和 Antigravity 共享网关仍会继续处理。Antigravity 共享网关不依赖 `agy` CLI。

面板在写入前会读取 /v1/models。它兼容 data 和 models 两种返回格式，限制分页规模，并合并可选的 Codex 版本化目录。选定的 Agent 会使用同一份完整模型 ID 集合。Codex 会接收上下文上限、输出上限、ultra 和 persistent 等推理档位、服务等级和能力字段，只要云端目录发布了这些字段。Claude Code 也会使用同一份完整目录更新模型缓存。

### 应用云端直连

1. 启动面板，并在**服务器**页面添加需要管理的 SSH 服务器。
2. 打开侧栏的**云端直连**。
3. 填写云端 Magpie 提供的 HTTPS Base URL。地址可以以 /v1 结尾，不要再追加 /models、/responses、/messages、/chat/completions 或 /v1beta。
4. 填写网关 Key。云端目录、Codex 和 Claude Code 统一使用 Authorization: Bearer。Antigravity 使用 Gemini 网关自身的 Key 传递方式。
5. 先选择目标服务器。可点击**检查云端连接**，从每台服务器验证 Key 和模型目录，不写 Agent 配置，也不会保存新输入的 Key。
6. 选择要修改的 Agent，点击**一键应用**。
7. 查看每台服务器和 Agent 的结果。每个 Agent 独立提交。失败后若能安全回滚，助手会继续处理下一个 Agent。若回滚遇到冲突，只暂停这台服务器的后续写入。

Key 输入后会从页面清除，不会写入 hosts.json、事件日志或 API 响应。面板把 Base URL 和 Key 保存在单独的 cloud-direct.json 中，Windows 使用当前用户 DPAPI 保护 Key，Linux/macOS 使用仅当前用户可读写的 0600 文件。远端 Agent 要在面板关闭后继续连接云端，因此 Key 也会保存在被选中的远端 Agent 配置中。每种配置只保留一份固定的原始快照，不会生成按时间堆积的备份链。

重启面板后，确认**云端直连**页显示原 Base URL 和 Key 已保存。Key 输入框留空即可复用。选择服务器，点击**检查云端连接**，确认每台服务器能返回模型数和目录指纹。点击**刷新远端状态**查看各 Agent 的实际配置。若网关允许匿名读取目录，需在 T3 Code 中选择一个云端模型，发起一次请求确认推理权限。仅保存本机设置不会改动服务器。

Codex 会获得独立的云端模型目录。模型目录或配置确实变化后，面板会请求验证过的后台刷新。Codex 有正在运行的任务时，刷新会延后到安全时机。已有的 TUI、VS Code 或 T3 Code 窗口可能需要重新打开模型选择器。

每次点击“一键应用”都会重新读取云端 `/v1/models`，并把当前目录写到所选 Agent。云端 Magpie 增删供应商或模型后，已配置的远端服务器不会收到推送，面板也不会在后台常驻轮询。再次点击“一键应用”即可刷新 Codex、Claude Code 和 Antigravity 的模型列表及 Codex 后台。需要时重新打开 Agent 的模型选择器。Agent 请求会直接访问云端 Base URL，面板关闭或 SSH 隧道停止后仍可调用，前提是远端服务器能访问该 Base URL。

如果远端存在由本项目管理的 T3 Antigravity bridge，面板也会更新它。T3 bridge 使用单独的固定快照 ~/.t3/userdata/antigravity-magpie-cloud.original.bak。激活后手工修改 bridge 文件会阻止覆盖或恢复，直到先检查当前文件。没有由本项目管理的 T3 安装不会被改动。

重新应用时，仍在目录中的当前模型会优先保留。T3 Code 的 Claude 列表还会保留原有自定义项，总数可能多于网关目录。Antigravity CLI 和共享网关共用本项目管理的 T3 桥接配置，最后一个云端接入口恢复时才会复原桥接配置。

如果写入时断线，请对同一台服务器重试**一键应用**或**一键恢复**。助手会先处理未完成的写入。若提示文件冲突，请另存手动修改，核对报错文件并将它还原到已知版本后再试。临时恢复记录位于远端用户目录的 `.magpie-tunet/cloud-direct.pending.json`，可能含先前的凭据，请勿分享或直接删除。完成后记录会自动清理。

### 恢复原始配置

选择相同的服务器和 Agent，不需要填写 Key，点击**一键恢复**。面板只恢复本项目拥有的云端直连字段。文件格式允许时，其他无关修改会通过字段级合并保留。如果激活后的网关地址、凭据、Provider 路由或 T3 bridge 被手工修改，恢复会报告冲突并保持当前文件不变。检查修改内容后，再次执行恢复即可。

本地 Magpie 和 SSH 反向隧道同步仍保留在原来的**模型同步**页面。两条路径相互隔离，本地模型监听器不会覆盖正在使用的云端直连配置。需要远端 Agent 再次调用本地 Magpie 时，使用模型同步页面的本地同步控制。

页面结构文件为 index.html、app.css、app.js 和 i18n.js。规范 API 路径为 `/api/v1/...`，旧的 `/api/...` 路径在迁移期间继续兼容。JSON 响应统一使用 `{ ok: true, data }` 或 `{ ok: false, error: { code, message, requestId } }`，并返回 `X-Magpie-Api-Version: 1` 和 `X-Request-Id`。前端请求客户端集中补齐版本路径，视图代码继续使用稳定的路由辅助函数。路由分组和调用行为见 [API_CONTRACT.md](API_CONTRACT.md)。

## OpenCode 和自动同步

在服务器卡片上点击“同步 OpenCode 配置”，会把本机 magpie provider 合并到远程 OpenCode 配置中。其他 provider 和设置会保留，远程 `baseURL` 会按该服务器的隧道端口更新，模型列表也会同步。

若本机 Magpie 同时提供 `provider.magpie` 和 `providers.magpie`，面板会一次写入两份配置。OpenCode 1.x 可读取旧格式，2.x 保留自己的选项和推理档位。相同模型只计数一次。

面板会监视本机以下内容：

- `~/.config/magpie/providers.json`
- `~/.config/magpie/settings.json`
- `~/.config/opencode/opencode.json`
- magpie 实际返回的 `/v1/models` 列表

开启自动同步后，检测到变化会等待片刻，再同步到所有已配置服务器。成功取得的实时列表具有最终效力，空列表也会清除面板所管理 provider 和已接入 Codex 目录中的旧模型。网关不可用或返回无效列表时，OpenCode 同步保留服务器原有模型列表，自动目录同步等待恢复。OpenCode 配置和 Codex 目录内容相同时跳过写入；同步保留其他 provider 和设置，不创建滚动备份。已有 `opencode.jsonc` 时，不会静默创建 `opencode.json` 将其遮蔽。

如果服务器的 T3 Antigravity provider 已配置本项目的 `antigravity-magpie` ACP 启动器，同一轮自动同步也会刷新 T3 的 Antigravity 模型缓存。面板经 SSH 发送模型 ID 和目录指纹，在远端触发 provider 目录更新，并核对 T3 缓存中的 `magpie/` 模型 ID 与本机列表完全相同。目录或思考等级、输出上限等元数据变化时会重新刷新；目录未变且缓存一致时跳过探测。没有配置该启动器的服务器会跳过。

保持本机面板和 Magpie 运行，并开启“自动同步”。设置中的“触发机制”是默认模式，面板监听 `~/.config/magpie/providers.json`、`settings.json` 和 OpenCode 配置文件，文件发生变化后等待 1 秒再开始同步。设置中的“检查模式”按自定义间隔检查，默认 60 秒，允许填写 15 到 86400 秒。23:00 到次日 09:00 两种自动模式都会暂停，早上 09:00 自动恢复；失败后最早间隔 30 秒重试，Codex 后台刷新也会单独重试。直接由运行中的网关返回变化、但没有更新本地配置文件时，请点击“同步 magpie 配置”手动触发，或使用检查模式。实际完成时间取决于各服务器的 SSH 和同步耗时。远端需要 Node.js 22（内置 WebSocket）和正在运行的 T3 服务。同步助手创建有效期 5 分钟的临时 T3 会话，刷新完成后立即撤销。手动同步同样会自动刷新 Codex 后台。

刷新后，新建和恢复的 ACP 会话使用新目录，已有会话也会收到模型选项更新通知。已开始的一轮继续使用开始时的目录快照；当前模型被删除后，后续新一轮请求会被阻止，直到用户重新选择模型。运行中的 Bridge 遇到空目录会清除 Magpie 模型选项，不会遗留看似可用的旧模型；恢复模型后会自动重新同步。Bridge 初次启动仍要求至少有一个模型。

当前 Codex 不接受空的自定义模型目录。网关返回空列表时，面板如实清空磁盘目录并提示先恢复模型；重启前会检查并停止操作，避免把仍正常运行的后台停掉。恢复网关模型后重新同步，再执行重启。

发送的客户端元数据采用显式白名单：已知运行包、模型 ID 和名称、思考变体、安全的生成参数、已支持的兼容字段、能力、费用和上下文/输出上限。未知字段、自定义运行包路径、任意请求体、请求头、环境值及 `{env:...}` / `{file:...}` 引用均不发送；白名单外的自定义扩展需要在远端手动合并。远端使用固定的 `magpie` 占位 token，上游凭据、登录文件、额度等本机网关数据留在本机。

面板会按实时目录补齐两种 OpenCode 配置中缺失的模型信息。即使本机没有配置 OpenCode 的 Magpie 提供商，Antigravity 和 Claude 也能使用网关返回的模型信息。菜单中的模型和服务档位表示客户端可选项。工具调用、多媒体输入、实际速度、计费和授权取决于网关与上游服务，账号或云服务专属功能可能仍需恢复原版登录。

## Codex 历史兼容修复

若 Windows 因目录联接不受信任而报告错误 448，请将 `CODEX_HOME` 指向真实目录并重启面板。面板保留系统信任策略，拒绝跟随历史目录内部的链接。

一次处理三类历史兼容错误：`The requested item was created under a different Azure OpenAI resource`、`The encrypted content ... could not be verified` / `Encrypted content could not be decrypted or parsed`，以及 `Item ... not found` / `store=false`。`Error running remote compact task` 是外层提示，适用范围仍看后面附带的内层错误。正常历史也会包含密文和服务端 ID，发现它们并不证明会话有故障，不应定期清理。

本机使用首页“本机 Codex”中的“历史修复”；SSH 使用对应服务器卡片上的同名按钮。修复窗口中的“会话所在位置”可以切换本机和服务器，备份窗口也有独立的位置选择。

**Windows 本地修复**读取面板进程环境中的 `CODEX_HOME`，未设置时使用 `~/.codex`。它直接读取本机索引、只读 SQLite 元数据和活动会话文件，不需要 SSH；会话名称采用最新索引名称，活动数据库路径优先于过期的重复文件，重名或路径不明确时停止。仅检查不启动 Codex、不生成备份、不调用模型。

本机写入前需要结束任务和后台终端，退出 Codex 桌面版、CLI 以及 VS Code 的 Codex 扩展。面板会显示检测到的客户端 PID，并在备份和写入前重新检查，不会主动结束客户端。Windows 原生全范围写锁阻止其他 Codex 写入；修复使用原子文件替换并保留原文件访问权限，同时校验会话 UUID、文件和配置哈希。会自动发现 PATH、Codex 桌面版和 VS Code 扩展携带的可执行文件，修复后通过独立的短时 app-server 重新加载原 UUID；可选验证使用最新已结束轮次。找不到可执行文件时仍可修复文件，需手动重新打开会话，API 验证不可用。面板需要本机 Python 3.7+；修改 `CODEX_HOME` 后重启面板使其生效。

操作步骤：

1. 从最近会话中选择，或输入名称（例如 `sample-session`）或 UUID。列表采用最新名称，实际选择使用 UUID，避免重名和改名造成歧义。
2. 可选粘贴完整报错，帮助确认适用范围；无需选择修复模式。
3. 直接点“一键修复”。后台自动检查并绑定当前会话 UUID、完整继承链、配置哈希、解析后的历史目录和工具版本，然后备份、合并修复并重载原 UUID。无需先手动检查；可选“仅检查”查看候选改动，它只读，不备份、不重启服务、不调用模型。历史、配置或目录在检查后变化时，旧检查失效。
4. 备份原始及候选记录、存在的会话索引和历史 SQLite 到 `CODEX_HOME/backups/history-repair/<时间>-<会话ID>/`。替换旧备份和写历史之前检查磁盘剩余空间，SQLite 备份进度也有超时限制。新备份完整写入后先替换该会话旧备份，再检查写锁并写入历史；每个会话最多保留一份。
5. 面板显示三类处理数量、备份替换结果、重载结果和 API 验证状态，支持下载 JSON 报告。可勾选“修复后验证”：通过原会话及当前中转发送一次真实请求，使用完整有效上下文并产生普通 API 用量。未验证、文件已修复但验证失败、验证返回 `OK` 会分别显示。没有可修复项时不创建新备份、重载服务或调用模型。

合并修复先清除已知格式的可选服务端历史项 ID（包括消息、推理、工具项和压缩检查点 ID），再清空已知 `reasoning.encrypted_content`，最后移除当前有效上下文中没有摘要、内容或密文的空推理占位项，包括刚清空密文后变空的记录。同步调整压缩历史的元数据，避免错位。加密中间 agent 消息片段只有在本条消息已有完整的 `MESSAGE` / `FINAL_ANSWER` 明文正文，或相同发送方、接收方及轮次已有明文最终答复时才会移除；中途打断的消息不必另有最终答复，已有明文逐字保留。清理会丢失对应的内部推理状态。

分页会话会沿 `session_meta.history_base` 逐段检查继承的有效前缀，报告和检查凭证绑定整条继承链。每条物理记录的字节长度、序号、分段边界和未继承的尾部保持不变；顶层空推理项改为同序号的无内容计数事件，以免产生分页序号缺口。一次备份包含所有分段的原件和候选文件，每会话仍最多一份。来源缺失、循环、身份冲突或边界不匹配时停止。允许 `CODEX_HOME` 本身为符号链接或 Windows 目录联接，但拒绝 `sessions` / `archived_sessions` 下的链接，写锁与写入均使用解析后的目录。多文件写入中断时报告已写入的文件，保留完整备份。

归档会话在列表中标记“已归档”，可以检查和修复，并保留归档状态；修复后跳过自动恢复加载。需要在 Codex 中先恢复该会话，再重新打开或进行 API 验证。当前会话数据库不可读时停止发现，不会退回旧数据库后误选过期记录。

可读摘要和消息、工具参数及结果、调用配对的 `call_id`、会话 ID、当前中转、provider 和模型配置均保留。工具业务数据内出现的 `id`、`type` 或 `encrypted_content` 不会被当作历史项清理。加密 `compaction` 检查点的上下文密文保持完全一致；若故障来自该密文本身不兼容，验证仍可能失败。已知 agent 消息若没有可确认的完整明文正文或同轮最终答复，合并修复会保留其密文和元数据，继续处理其他已知项，并在报告中列出保留数量；若随后仍报解密错误，需要继续核实。未知密文结构仍会停止修复，不能通过删除承载上下文的检查点绕过。

SSH 修复要求会话空闲；有任务在执行、等待操作或存在后台终端时，工具会停止，不会主动结束它们。SSH 修复会短暂中断其他客户端，它们会自动重连。Windows 本机采用前述退出客户端和原生文件锁的方式防止缓存覆盖。完成后回到原会话继续；界面仍显示旧错误时刷新或重新打开该会话。

中转在不同账号、部署或 Azure 资源间轮换也可能触发这些错误。如果修复后几轮内反复出现，需要让中转方根据 `trace_id` 检查同一会话的资源和密文兼容性，本地修复不能保证后续路由兼容。不要用它处理 401、429、额度不足或网络错误。

参考 [codex-api-compat](https://github.com/Lester0504/codex-api-compat) 增强了非十六进制服务端 ID 的识别，并将 429、限流和临时繁忙与历史损坏区分。长服务端 ID 只在已知历史项的可选 `id` 字段清理，短本地 ID 保留。只有 ID 的 `item_reference` 无法证明完整上下文，工具会停止并说明原因，不会直接删除引用。没有递归删除业务字段或压缩密文，也没有重新接入兼容代理；当前中转和 provider 设置沿用原配置。

工具源码在 `tools/codex-history-repair/`。本机直接运行这些脚本；SSH 每次发送到服务器临时目录执行，不会改动服务器上已有的 `~/.codex/tools/` 副本。

### 修复备份清理

首页“本机 Codex”、服务器卡片和“历史修复”窗口都提供“备份管理”。它列出所选位置 `CODEX_HOME/backups/history-repair/`（默认 `~/.codex/backups/history-repair/`）中的内容、大小，以及按单份规则清理旧备份时的保留原因。预览会统计嵌套目录中的文件，包括其他工具留下的配置和兼容层归档；符号链接和 Windows 目录联接只统计链接，不访问目标。

规则固定为**每个会话最多一份修复备份，自动替换开启**；旧版保存的份数与自动清理设置会自动迁移。新备份在临时目录完整写入并同步到磁盘之前，旧备份一直可用；完整写入后转为正式备份，清除该会话旧副本，再开始修复历史。生成期间会短暂同时存在旧备份与临时文件。修复失败、重载失败或验证失败均只留本次完整备份，不再因“最近生成”“未完成修复”或“曾验证成功”额外保留副本。备份写入失败时清除本次临时内容、保留旧备份。

“预览清理”只读取目录和报告；“清理预览中的旧备份”只删除该次预览列出的目录。预览有效期为 15 分钟；预览后新增备份、文件改变或工具版本更新时需重新预览。清理限定为已识别备份目录中的已知普通文件，不使用递归删除。

“一键清空所有备份”会在一次确认后删除**所选本机或服务器**上述目录内的全部内容，包括最后一份备份、未完成备份、配置副本、旧兼容层和压缩归档；不会保留每个会话最近一份。范围固定在该备份目录内，实际 `sessions`、会话索引、当前配置和其他备份目录不受影响。清空后为零份，下次历史修复仍会先生成新备份。

清空按照预览的完整目录树、文件内容哈希、元数据和解析后的 `CODEX_HOME` 执行：新增或改动的内容、目录目标变化或工具更新会令旧预览失效。Linux 通过目录文件描述符逐层删除，Windows 使用固定的原生文件句柄并拒绝跟随重解析点，不执行宽泛的路径递归删除。清空与修复共用互斥锁。删除失败时停止，并报告已移除的项、字节数、剩余内容和错误。删除不可撤销。刷新或打开窗口只做预览，不会自动清空。

旧版已经积累的备份不会因刷新或启动面板而删除。修复时自动整理目标会话；也可在“备份管理”预览并清理这台服务器所有会话的旧副本。备份生成、替换、历史修复与验证共用远程互斥锁；其他清理不能在过程中删除正在使用的快照。异常目录、符号链接或权限导致无法安全替换时停止修复并报告原因，不会继续新增备份。若文件系统拒绝删除，可能暂有未清完的目录，需先处理该错误；后续重试会先整理已有目录。

## 语言和常用控制

网页右上角提供中英文切换。选择会保存到浏览器 local storage，并通过请求头发送给本地 API，用于翻译错误和日志。

- “全部开启 / 全部关闭”只影响本面板管理的隧道。
- “退出面板”会关闭面板及其隧道，但不会关闭 magpie。
- 关闭浏览器标签页不会停止后台或隧道。
- 可用“退出面板”、`stop-hidden.vbs`（无窗口）或 `stop.bat` 正常关闭；控制台模式下也可以 Ctrl+C。
- 面板已运行时再次双击 `start-hidden.vbs` 或 `start.bat`，会打开现有面板，不会启动第二个面板。
- 面板可以发现不属于自己的 SSH 隧道进程；只有确认后才会结束指定的一条进程。

## 安全说明

- 面板和隧道端点都绑定 `127.0.0.1`；不要把 `3480` 端口通过代理或端口转发暴露到外网。
- 每次启动生成随机 API token，并拒绝跨站浏览器请求。它用于防止误操作，不是本机不同 Windows 用户之间的权限隔离。
- 密码只用于 SSH 认证，不会写入 `hosts.json`。密码连接会在本次面板进程内存中保留用于重连；安装公钥是单独的显式操作。
- 面板不提供任意远程终端执行入口，只发送范围明确的检查和配置脚本。
- `bypassPermissions` 可能让危险命令无需确认。除非服务器和项目完全可信，否则请保持关闭。
- SSH 主机指纹变化和无效 JSON/配置会被拒绝，不会静默覆盖。

## 排障

### 远程端口被占用

发生端口冲突时，面板会先检查监听者是否属于当前远程用户的旧 SSH 会话。如果能够安全确认，就向旧 SSH 会话发送普通 `TERM` 信号，然后立即重连。面板不会结束普通服务、其他用户的 SSH 会话，也不会使用 `kill -9`。如果无法确认归属，面板会保留监听者并退避重试；此时可以手动结束旧隧道或换一个远程端口。

### 显示 SSH 已建立，但检查失败

确认本机 magpie 正在运行，设置里的本机端口与 magpie 一致，并在远程服务器运行：

```bash
curl http://127.0.0.1:<远程端口>/v1/models
```

### `/model` 仍然是旧的 Codex 列表

点击服务器卡片上的“重启 Codex 后台”，或在服务器运行：

```bash
codex app-server daemon restart
```

这可能中断正在执行的 Codex 任务。临时排查时可运行 `codex --no-daemon`。

### CLI 配置在接入后被修改

面板会标记配置已变化。重新接入或恢复时会先要求确认。Codex 和 Claude 恢复只还原面板管理的字段，保留其他现有设置；这些管理字段若有手动修改会被覆盖。冲突恢复不会另建滚动备份，接入前固定原始快照仍保留。

### 面板无法启动

确认 Node.js 是 18 或更新版本，`3480` 端口没有被其他程序占用，并检查 `hosts.json` 是否为合法 JSON。无效的 `hosts.json` 会导致面板拒绝启动，不会清空服务器列表。

## 文件和开发

- `server.js`：本地后台、HTTP API、SSH 进程管理和同步。
- `index.html`：网页界面。
- `i18n.js`：中英文消息表。
- `native-cli.py`：远程原生 CLI 配置及按字节备份/恢复助手。
- `tools/agy-config.py`、`tools/agy-gateway.py`：Antigravity CLI 与共享网关的配置助手。
- `tools/agy-magpie-acp.mjs`：在原生 Antigravity ACP 会话中提供 Magpie 模型和路由；使用说明见 `tools/agy-magpie-acp.md`。
- `tools/sync-t3-antigravity.mjs`：刷新远端 T3 Antigravity 目录并验证模型 ID。
- `tools/toml-config.py`、`tools/vendor/tomli/`：校验后的 TOML 编辑、旧 Python 使用的解析器及许可证。
- `tools/sync-opencode.py`：provider 目录同步、相同内容跳过写入及原子替换。
- `tools/codex-history-repair/`：Codex 三类历史兼容问题合并修复、单份备份替换及隔离回放测试；CLI 默认只检查。
- `start.bat` / `stop.bat`：带控制台的 Windows 启动和关闭脚本。
- `start-hidden.vbs` / `stop-hidden.vbs`：无窗口启动和关闭；输出写入 `panel.log`。
- `tools/test.js`、`tools/test-ssh.py`、`tools/config.test.py` 及其他 `*.test.*` 文件：跨平台测试入口和隔离回归。
- `.github/workflows/test.yml`：覆盖 Windows、Linux、macOS 和所支持 Node/Python 版本的测试矩阵。

在项目目录运行测试：

```powershell
npm test
npm run check
npm run test:node
npm run test:python
# 可选：需要本机 Codex 可执行文件的原生分页链检查
python -B tools/codex-history-repair/lineage.integration.py --binary <codex 路径>
# 可选：在你指定的服务器上验证
python -B tools/test-ssh.py <ssh别名> --native
```

`npm test` 除 Node 外还需要 Git 和 Python 3.7+；如解释器自动发现失败，可将 `PYTHON` 设置为解释器路径。入口检查语法并运行 Node 和 Python 套件，Python 禁用 site packages。单元测试使用隔离 home、模拟客户端和临时备份树，清除继承的 Codex 状态覆盖变量，不连接真实服务器或修改实际 CLI 配置。平台专属测试会在其他系统跳过，CI 矩阵分别覆盖 Windows 句柄/目录联接和 POSIX 锁/删除。

可选 SSH 入口只传输明确列出的源码和测试到临时目录，排除 Git 元数据及所有本机运行文件和私有文件，结束后移除临时目录。`--native` 额外使用已安装的 Codex 对合成回环端点测试原 UUID 重载和继承上下文回放，捕获一次由模拟端点主动拒绝的请求；不向外部模型发送请求，也不访问真实会话。单独运行原生检查采用相同隔离。

## 许可证

本项目采用 [MIT License](LICENSE)。magpie、Codex、Claude Code、OpenCode 和 Node.js 归各自作者所有。

随工具附带的 Tomli 2.0.1 使用其[上游 MIT 许可证](tools/vendor/tomli/LICENSE)，来源和已校验发布包哈希记录在 [tools/vendor/README.md](tools/vendor/README.md)。
