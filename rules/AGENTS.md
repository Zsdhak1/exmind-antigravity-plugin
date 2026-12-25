# ExMind 思维导图插件协同规则

本插件提供 `exmind_bridge` MCP 工具、侧边栏思维导图视图与自动化进度同步治理（默认「温和闭环」）。

## 适用边界（不打扰无关对话）
- **无关工作区、纯技术问答或临时极小修改**：不要主动绑定或改写导图节点。
- **已关联默认导图的正式开发任务，或用户明确要求同步 ExMind 时**：严格执行三步闭环：
  1. **启动前**：调用 `list_projects`（或 `find_binding_by_session` 恢复历史绑定）定位目标节点，必要时用 `add_child_nodes` 补建；随即调用 `bind_harness_session` 绑定当前会话（提供可读的 `sessionTitle` 与初始 `todos`）。
  2. **里程碑**：每完成关键子步骤或收到 `[ExMind 里程碑提醒]` 时，调用 `update_harness_todos` 刷新待办勾选与一句话进展摘要（严禁粘贴大段终端日志）。
  3. **收尾时**：验证完成或遇到阻塞需用户介入时，必须调用 `report_harness_result` 更新为 `done` / `waiting` / `error`（完成时建议传 `markNodeDone: true`、`appendToNote: true`）。

## 异常与冲突处理
- 返回 `SESSION_CONFLICT` 时：不要盲目传 `forceTakeover: true`，先确认是否改绑新子节点或向用户确认。
- 返回 `EXMIND_OFFLINE` 时：插件已自动将写入放入离线补传队列，请如实告知用户继续任务，不要伪造同步成功。
