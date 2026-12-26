---
name: exmind-sync
description: >-
  Runbook for synchronizing Antigravity conversation progress with ExMind mind
  map nodes via `exmind_bridge` MCP tools, opening the sidebar mind map pane,
  and handling multi-session conflicts or offline outbox recovery. Use when the
  user asks to connect, view, track, or update an ExMind mind map node or
  roadmap during a task.
---

# ExMind 导图协同与状态同步指南

## 1. 打开侧边栏导图
- 调用 `exmind_bridge` 的 `open_mindmap` 工具打开或刷新辅助侧边栏视图（支持传入可选 `conversationId`、`projectId`、`sheetId`、`focusNodeId`）。

## 2. 标准三步进度闭环
1. **定位与绑定（开始任务前）**
   - 若怀疑本对话曾绑定过历史节点，先调用 `find_binding_by_session`。
   - 否则调用 `list_projects` 定位目标 `projectId`、`sheetId` 与 `nodeId`（缺少节点时调用 `add_child_nodes` 补建）。
   - 调用 `bind_harness_session` 绑定当前会话（`PreToolUse` Hook 会自动补齐缺失的 `sessionId` 与 `workspacePath`）：
     - 填写清晰可读的 `sessionTitle` 与精炼的初始 `todos`。
2. **里程碑同步（推进中）**
   - 每完成关键子步骤或收到里程碑提醒，调用 `update_harness_todos` 刷新待办状态（`pending` / `in_progress` / `done` / `error`）与一句话 `summary`。
   - 已绑定会话后省略 `projectId` / `sheetId` / `nodeId` 时，Bridge 会自动沿用本对话绑定坐标，不会误写其他项目。
3. **收尾回写（结束或受阻时）**
   - 所有验证通过：调用 `report_harness_result(status: "done", markNodeDone: true, appendToNote: true, summary: "一句话结果与验证结论")`。
   - 需要用户决策/等待输入：调用 `report_harness_result(status: "waiting", summary: "等待的具体事项")`。
   - 遇到无法自行解决的错误：调用 `report_harness_result(status: "error", summary: "关键报错原因")`。

## 3. 冲突与离线处理
- **`SESSION_CONFLICT`**：说明该节点正被另一活跃对话占用，优先在父节点下 `add_child_nodes` 补建子节点并绑定；仅在用户明确授权接管时才传 `forceTakeover: true`。
- **`EXMIND_OFFLINE`**：ExMind 桌面端当前未启动，写入请求已自动暂存至侧边栏待补传队列（`outbox`）；告知用户重启 ExMind 后可在侧边栏一键补传。

## 4. 批量更新与重排节点（`update_nodes`）
- 用于在同一画布内按顺序原子批量改名、移动子树、调整同级顺序或折叠/展开节点；任一项校验失败则整批不生效。
- **调用前先读版本**：必须先调用 `get_node_context` 读取目标项目的 `projectRevision`（不是全局 `revision`），作为 `expectedRevision` 传入。
- **显式传参**：始终显式传入 `projectId`、`sheetId`、`expectedRevision` 与 `updates`（每项含 `nodeId` 及至少一个变更字段：`title` / `parentId` / `index` / `isCollapsed`）；Bridge 与 Hook 不会从当前会话绑定自动回填或注入 `sessionId` / `nodeId`。
- **冲突与离线处理**：
  - 返回 `VERSION_CONFLICT` / `REVISION_CONFLICT` 时，重新读取 `get_node_context` 核对最新结构与 `projectRevision` 后再重试。
  - 返回 `EXMIND_OFFLINE` 时，`update_nodes` **不会**进入离线补传队列（`outbox`）；需先启动 ExMind 桌面端后再重试。
  - 旧版桌面端未提供 `update_nodes` 能力时返回 `UNSUPPORTED`，需升级桌面端。
