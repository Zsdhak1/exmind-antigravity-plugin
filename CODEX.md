# ExMind for Codex

需要 Node.js 20+、提供 `codex plugin` 命令的 Codex CLI 和已开启本地 MCP 服务的 ExMind 桌面端。默认连接 `127.0.0.1:47831`。插件不依赖 Antigravity。

## 安装与检查

将压缩包完整解压到长期保留的目录。在含有 `.agents` 和 `codex` 的目录执行以下命令。也可以直接在源码仓库根目录执行，预构建版本无需安装 npm 依赖。

```sh
codex plugin marketplace add .
codex plugin add exmind@exmind-local
codex mcp list
```

确认列表中有已启用的 `exmind`。在同一用户配置下启动 Codex CLI，运行 `/hooks` 审阅来自 `exmind@exmind-local` 的五个钩子，信任需要的钩子。重新打开 Codex 会话使配置生效。升级时从同一来源重新安装并复查变化的钩子。

先试用“查看当前 ExMind 导图，只读列出一级节点和待办进度”。确认目标后可要求“把本会话绑定到指定节点，按实现、测试、验收三个待办跟踪进度”。需要跨会话关联时，可要求“把这个项目和画布设为当前工作区的默认导图”。

## 能力和差异

- 支持 MCP Apps 的宿主可加载交互导图和大纲，提供缩放、节点详情、待办和会话操作。实际展示方式由宿主决定。没有图形视图时，使用 `open_mindmap` 返回的文字大纲和 `get_node_context` 查看详情。预览最多 150 个节点。附件操作显示本地路径，不调用 Antigravity 专有侧栏。
- SessionStart 恢复关联。PreToolUse 用当前 session_id 和 cwd 补齐 ExMind 工具参数。缺少会话编号时，绑定、更新、汇报、解绑和补传会拒绝执行，不猜测最近活跃会话。未信任钩子时仍可只读浏览或显式指定会话编号。
- PostToolUse 统计 apply_patch 与已绑定任务的 Bash 操作，结合 UserPromptSubmit 检查里程碑。Stop 在桌面端在线且任务仍在进行时提醒收尾，避免连续阻塞。问答和无关工作区不自动绑定。
- 离线时尝试读取磁盘快照。会话绑定、待办更新、结果回写及解绑工具可进入本地补传队列。以返回的 queuedInOutbox 为准。恢复连接后要求“检查并补传本会话的 ExMind 队列”。冲突时核对目标，避免直接强制接管。
- 插件将工作区路径、会话编号、标题、关联信息和待补传参数保存在 `$CODEX_HOME/exmind`，默认 `~/.codex/exmind`。绑定、更新待办或补传时，插件按会话 ID 从本机 Codex 的 session_index.jsonl 读取最新对话标题并同步到 ExMind。若索引不可用，才使用已有标题或会话记录前 256 KiB 内的首条提问摘要。重命名后需再次同步对应节点才会更新。任务摘要请写入 summary。
- 可在启动 Codex 前设置 `EXMIND_CODEX_DATA` 指定插件数据目录、`EXMIND_PORT` 指定服务端口、`EXMIND_DATA_DIR` 指定 ExMind 离线数据目录。

在导图的「进度同步」菜单中选择「自动提醒（推荐）」「强制检查」或「关闭提醒」。选择会应用到所有工作区。钩子会提醒 Codex 调用工具更新任务，只有工具成功写入后，导图上的进度才会变化。

也可以在插件数据目录的 `settings.json` 调整提醒。默认配置如下。

```json
{
  "mode": "gentle",
  "milestoneWriteThreshold": 4,
  "milestoneMinutesThreshold": 5
}
```

`strict` 会在已关联工作区首次未绑定的 apply_patch 前拒绝一次，提示先绑定或确认跳过。Codex 目前不支持 PreToolUse 的 ask 决策。`off` 关闭提醒和编辑统计，保留显式 ExMind 调用的会话参数补全。

## 卸载与开发

卸载前先检查待补传队列。运行 `codex plugin remove exmind@exmind-local` 卸载插件。工作区映射和待补传数据独立保留。

在源码仓库用 `npm ci` 安装依赖，`npm run build:codex` 仅构建 Codex 版本，`npm run build` 构建两个版本，`npm test` 运行全部测试。发布时一并保留 `.agents/plugins/marketplace.json` 和 `codex/`，包括隐藏文件。

参考 [Codex 插件构建文档](https://developers.openai.com/codex/plugins/build) 和 [Hooks 协议与信任设置](https://developers.openai.com/codex/hooks)。
