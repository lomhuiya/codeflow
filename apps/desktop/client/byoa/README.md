# BYOA 本地工作台

社区改动，基于上游 1a3bc14。独立 Electron 入口无需 CodeFlow 账号，不启动原客户端、官方服务或自动更新。模型服务仍可能联网和计费。原版桌面和 Vue 画布沿用原启动方式和服务要求。

## 启动

在仓库根目录用 Node 22.16+ 的 22.x 或 24.x 和 pnpm 10.14.0 执行以下命令。

~~~sh
pnpm install --frozen-lockfile
pnpm byoa
~~~

先在终端安装并登录需要的官方 CLI，确认从同一终端可运行 codex、claude 或 gemini。选择可信工作区后再导入流程，以免切换项目时加载已保存的版本。默认单人 Codex 只读。可点击「三人模板」加载 team.yaml，逐个选择配置，编辑 YAML 后点「检查流程」。运行前核对所有角色、模型、备用配置和数据去向。只在授权的代码副本中执行，建议用专用 Git worktree。程序不会自动提交或合并。

## 本机配置

「本机配置」定位到 Electron 用户目录下的 byoa/profiles.json，修改后重新检查流程即可。以下为示例，请保留要用的配置，并按本机修改路径、环境变量和模型。配置文件是可信的本地程序启动配置，不要用他人提供的文件覆盖。工作区或导入的 YAML 不能指定程序、密钥或 API 地址。

~~~json
{
  "codex": {"type":"codex"},
  "coder": {"type":"codex","write":true,"env":{"CODEX_HOME":"MY_WORK_CODEX_HOME"}},
  "claude": {"type":"claude"},
  "gemini": {"type":"gemini"},
  "review": {"type":"api","url":"https://example.org/v1/chat/completions","model":"replace-me","keyEnv":"REVIEW_API_KEY","includeUsage":true},
  "local": {"type":"custom","bin":"/absolute/path/to/agent","args":["--model","{model}"],"model":"my-model","timeoutMs":300000}
}
~~~

- 多账户使用不同配置名。env 的键是子进程变量名，值是父进程变量名。例如 MY_WORK_CODEX_HOME 指向已单独登录的目录。子进程默认只继承基本系统路径、用户目录、代理和 CLI 配置路径。不要在 YAML 里写密钥。
- Codex 默认 read-only。要写代码，先为 coder 指定已登录目录或移除 env 复用默认账号，再在实现节点选择 coder。write 只控制 Codex 沙箱。Claude 和 Gemini 沿用 CLI 自身权限，非交互模式下可能拒绝需要同意的操作。自定义程序按本机用户权限运行，从 stdin 读任务、stdout 写纯文本。Windows 优先使用 .exe，支持常见 npm 全局目录下的 JS 入口。遇到找不到命令可设置 bin 为绝对可执行路径，不启用 shell 或拼接命令。
- API 需要完整 Chat Completions 地址，仅允许 HTTPS 或本机 HTTP。发送文本和最近上下文，不提供本机文件工具。支持 SSE 及普通 JSON 回复。流式接口需返回 [DONE]。includeUsage 仅在服务支持时打开。展示提供商实际返回的用量、成本和限速信息，不估计订阅余额。
- 每步可设置 model、effort、confirm、retries（0–2）、fallback（最多 3 个本机配置名组成的数组）。模型和强度只覆盖首选配置，具体取值取决于 CLI 和模型。Gemini 不支持通用 effort。备用配置使用自身默认值且切换前确认。仅在尚无正文且 CLI 未找到或 API 返回 429、502、503、504 时重试或降级。默认超时十分钟。停止不会回滚文件修改或撤销已发出的请求。
- 历史记录按工作区路径保存到同目录 sessions.sqlite，明文保留最近 50 个成功步骤及最近成功流程。再次选择目录恢复。后续调用会传递最近 10 条任务与输出，截取末尾 48000 字符。切换供应商也会传递这些内容。敏感项目请先清空上下文。未完成步骤不会自动恢复，也不沿用供应商原生会话 ID。

## 画布与 YAML

原版协作画布的「导出 YAML」保存原生定义，包括项目标识与角色绑定，外发前先检查。导入仅覆盖当前可编辑草稿，保留当前工作区和版本，跨项目需重新核对角色。原生画布可往返其自身格式，无法直接导入简化的 steps 模板。

本地工作台可打开原生 start → role → end 串行图，用角色标签作为提示词，默认 Codex，每节点确认。下拉框写入顶层 byoa 映射，键为节点 ID。原画布重新导出不会持久化这个额外映射。不会获取私有专家提示词、工具或服务端策略。分支、并行、环路、字段映射等复杂图请留在原引擎中运行。需要完整角色指令时请使用 steps 格式。当前版本不包含团队服务端、云端同步或多机调度。

## 验证

~~~sh
pnpm test:byoa
pnpm test:byoa:desktop
~~~

第一条使用真实子进程、模拟 CLI 和回环 HTTP 服务。第二条启动 Electron，在临时目录测试配置切换、执行、页面重载及记录恢复。两者都不调用付费模型。Windows 跳过三个依赖 POSIX shebang 的模拟进程。发布前仍需在目标系统用已授权的各 CLI 做真实登录、写入、失败和取消验收。
