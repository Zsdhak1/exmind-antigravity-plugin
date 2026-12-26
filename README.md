# ExMind 插件

- **Codex** 版本见 [Codex 安装与使用说明](CODEX.md)。在仓库根目录执行 `npm run install:codex` 即可安装预构建版本。
- **Antigravity** 版本沿用下方安装方式。两个版本共享源码，分别构建到 `codex/dist/` 和 `dist/`。

## ExMind Antigravity Plugin

ExMind 思维导图 × Antigravity 插件：在 Antigravity 侧边栏提供交互式思维导图 / 大纲双模视图（MCP App），并通过 Hooks、Rules 与 Skill 打通 Agent 任务状态同步治理闭环。

## 核心能力

- **侧边栏双模视图**：支持 **思维导图（SVG 树状布局、缩放平移、节点高亮）** 与 **大纲视图** 无缝切换，配合 **节点详情抽屉** 查看备注、待办进度、关联会话与快捷操作。
- **多项目 / 多画布精准寻址**：通过 `exmind_bridge` 与 ExMind 桌面端本地 MCP/HTTP/SSE 通信（`127.0.0.1:47831`），支持跨项目、跨画布读取快照与 `304` 增量缓存。
- **SSE 实时同步与重启检测**：支持实时变更唤醒、`bootId` 重启检测、断连即时唤醒，并内置对 **ExMind 桌面端 v1.1.0** 的向后兼容轮询兜底。
- **离线容灾与待补传队列**：桌面端离线时自动降级为只读磁盘快照；写入操作暂存至本地待补传队列（outbox），恢复连接后可安全重放（带会话冲突保护）。
- **生命周期治理（温和闭环）**：内置 `SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`Stop` 钩子与 `exmind-sync` 技能，默认 `gentle` 温和模式（可选 `strict` / `off`），纯问答或无关工作区零打扰、零写盘。

## 环境要求

- Node.js 20+
- ExMind 桌面端（开启本地 MCP 服务，默认监听 `127.0.0.1:47831`）

## 安装方式

### 方式一：通过 GitHub URL 直接安装（免构建）

本仓库已包含构建产物 `dist/bridge.cjs` 与 `dist/ui/sidebar.html`，可直接在 Antigravity / AGY Market 中使用本仓库地址安装：

```text
https://github.com/Zsdhak1/exmind-antigravity-plugin
```

### 方式二：本地源码构建与安装

```bash
npm install
npm run build
npm run install:local
```

`npm run install:local` 会将运行时文件复制到 `~/.gemini/config/plugins/exmind`。

## 开发与验证

```bash
# 构建 bridge.cjs 与单文件 sidebar.html
npm run build

# 运行全量验证套件（M1 / M2 / M3 与 Codex）
npm test
```

> **说明**：请保留并提交 `dist/` 目录，以保证其他用户通过 GitHub URL 安装插件时无需手动执行 `npm install && npm run build`。

## 仓库结构

- `plugin.json` / `mcp_config.json` / `hooks.json`：Antigravity 插件清单与 MCP / Hook 配置
- `src/`：Stdio Bridge MCP Server、ExMind 客户端、状态存储与共享 FS 工具
- `ui/`：侧边栏 MCP App 前端源码（SVG 导图、大纲、抽屉）
- `hooks/`：零依赖生命周期钩子（`exmind-hook.mjs`）
- `rules/` / `skills/`：协作规则与 `exmind-sync` 技能
- `dist/`：预构建运行时产物（随仓库提交）
- `scripts/`：构建与本地安装脚本
- `test/`：M1 / M2 / M3 自动化验证脚本
