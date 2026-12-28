# 本地调度与隔离交付

## 入口

- 独立桌面运行 pnpm byoa。选择目录，输入任务，选择本地 Super Agent 配置，点击「生成计划」。计划会替换左侧 YAML，请先导出有用的草稿。检查步骤、模型、数据去向和写权限后点「运行流程」。无需登录 CodeFlow。
- 原桌面运行 pnpm dev:desktop:source。在可写的本地会话工具栏点击「BYOA 对话」。选择执行目录和配置，可以直接发送任务，也可以切换到「本地 Super Agent」。生成后手工修改计划，再确认执行。只读、共享或受限会话不提供这个操作。原应用自己的服务依赖不变。
- 这是独立的本机执行路径。不会导入原版消息、附件、云端任务状态或上游 Super Agent 的工具权限。只使用本面板的任务和已选择的本机上下文。调度器仅接收本次任务及配置名称、类别和写入标记，按提示生成最多 8 步。调度器不得使用自定义 CLI 或 write 配置。模型有可能输出无效计划，此时不会运行后续步骤。非 Codex CLI 是否有文件写权限取决于它自身的设置，提示词不能替代隔离。
- 生成的配置没有自动发布权限。CLI 自身会以当前用户权限运行，只选择可信目录、指令、程序和配置。切勿把不信任的项目交给可写配置。

## 续聊

在原生「BYOA 对话」中恢复记录或勾选「续接本机历史」。首次成功后默认续接。独立桌面需在第一轮就勾选「单步续聊」。只有单步、本机配置名、角色、提示词、模型、强度、写权限、执行目录及配置路径一致时，才会使用上一轮提供的会话 UUID。Codex 使用 exec resume，Claude 和 Gemini 使用 --resume。若上一轮没有可识别的 ID，继续用文本上下文。若 CLI 拒绝续接，不自动重做任务，可关闭续聊后重试。清空本地 SQLite 记录不会删除厂商 CLI 自身保存的数据。

给不同账号使用独立配置名和配置目录。相同目录内重新登录不同账户不会被可靠识别，此时请先清空本机上下文。不要在同一配置下混用不同客户的数据。切换供应商且保留历史会将最近文本传给新供应商。

## 双分支开发示例

在「本机配置」中按 [使用说明](README.md) 添加 coder，配置 type 为 codex、write 为 true，保留只读 codex 和已登录的 claude。独立工作台选择干净的 Git 根目录，导入 [coding.yaml](coding.yaml)。可将两个 coder 改为不同的本机 CLI。

1. Claude 规划任务。检查任务边界后批准创建工作树。
2. 每个隔离步骤从同一 HEAD 创建独立的 byoa/ 分支和相邻目录。每组 2–4 个 CLI，所有成员必须设置相同的 parallel 名称和 isolate 为 true，只允许放在流程末尾。工作树隔离跟踪文件，不隔离操作系统权限、Git 公共配置、凭据、端口或数据库。依赖、未跟踪文件和忽略文件不会复制。
3. 分支间看不到彼此的修改。成功或失败都保留已创建的目录和分支，执行记录中会显示位置，也可用 git worktree list 查询。失败或取消时未完成的修改可能仍在磁盘上。没有自动合并和自动删除。完成审查后逐个处理。
4. 对要交付的每个分支，检查 git status 和 git diff，明确地 git add 指定文件，不要预先 commit。若需要跨分支联合验证，请先由人整合待验收改动，再运行联合测试。

## 从已暂存变更到草稿 PR

由操作者准备仓库外的本机 JSON 策略。以下仅为示例，替换为实际仓库、目标分支、工作树创建时的完整 HEAD、精确的暂存文件列表和本机测试程序路径。命令数组首项是绝对可执行路径，Windows 可使用 node.exe 加 JS 入口。测试运行目录为选定工作树。不要从模型生成的 YAML 中加载发布策略。

~~~json
{
  "repo": "OWNER/PROJECT",
  "base": "main",
  "baseSha": "替换为40位提交哈希",
  "title": "修复重复订单回调",
  "files": ["src/orders.js", "tests/orders.test.js"],
  "tests": [["C:\\Program Files\\nodejs\\node.exe", "--test", "tests/orders.test.js"]],
  "reviewer": "codex"
}
~~~

在 CodeFlow 仓库根目录执行，BYOA_HOME 指向含 profiles.json 的可信配置目录。保持该目录在开发工作树之外。reviewer 只能是只读 Codex 配置。预检会调用真实 CLI 并可能消耗额度。

~~~powershell
$env:BYOA_HOME = "D:\Amhub\config"
pnpm byoa:deliver "D:\dev\byoa-实际目录" "D:\Amhub\orders.json"
~~~

预检验证工作分支、基线、精确暂存清单、空白错误和未暂存文件，然后执行全部测试并要求只读评审末行给出 PASS。失败会阻止发布。检查通过后，若确认将该分支发布到指定 GitHub 仓库，执行以下命令。

~~~powershell
pnpm byoa:deliver "D:\dev\byoa-实际目录" "D:\Amhub\orders.json" --publish
~~~

发布会重新测试与评审。需要本机 Git 和已登录的 GitHub CLI，并要求 origin 推送地址与策略仓库一致、远端目标分支仍在指定基线。只推送已核对的提交，再用 gh pr create --draft 创建草稿，绝不自动合并。测试、评审和 PR 属于不同操作，没有跨系统事务。提交后推送失败需检查本地日志；推送后建 PR 失败需先检查远端分支及已有 PR。不要重复提交、强推或重置原工作树。示例只支持 github.com 标准 HTTPS/SSH 地址和单父提交。

## 验收范围

pnpm test:byoa 覆盖真实临时 Git 仓库和子进程，发布用例替换远端 Git 和 gh 调用。pnpm test:byoa:chat 在独立 Electron 测试窗口挂载真实 Vue 面板及预加载脚本，用测试宿主和回环模型接口验证交互。完整应用、Windows、macOS、账号订阅和真实草稿 PR 需在目标环境另行验证。
