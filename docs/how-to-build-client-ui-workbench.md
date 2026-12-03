# 构建客户端受控界面与自定义自由工作台

这份指南面向桌面客户端（Electron、Tauri、Qt 等）开发者：利用 Runtime Protocol `1.8` 的 `clientUi.request` 通道，让 Agent 在不读取客户端源码的前提下，安全定制界面主题/快捷按钮，并在右侧构建、切换、代操作多命名“自由工作台”（Free Workbench）。

## 开始前

确认客户端已通过本地 stdio 接入 Roll Runtime（参考 [使用自身技术栈接入 Roll](./how-to-build-roll-runtime-ui.md)）。

| 接入要素 | 要求 |
| --- | --- |
| 协议版本 | Runtime Protocol **`"1.8"`**，`initialize.features` 包含 `"client-ui"` |
| 推荐客户端包 | `@roll-agent/client-node`、`@roll-agent/protocol` |
| 信任与传输边界 | **仅限本地连接**；不进入远程 Companion Relay，也不写入 `pendingInteractions` 恢复投影 |
| 单次请求时限 | 默认 `min(now + 15s, Turn 剩余期限)`；超时或取消会触发 handler 的 `AbortSignal` |

由于运行在用户机器上的 Agent **不包含也不应搜索客户端源码**，客户端与模型的全部协作依赖以下五步闭环：

```text
1. 握手注册 clientUi.request  ──▶ Runtime 向模型注入 roll__client_ui_inspect / update
2. 划分 shell 与 workbench    ──▶ 锁定主聊天区安全边界，开放右侧独立画布
3. 响应 snapshot 自描述快照   ──▶ 下发白名单 Token、组件 catalog 与实时 stateTree
4. 校验并落地 patch 变更      ──▶ 校验 expectedRevision 与四类工作台 intent，错误返回 issues
5. 执行 act 组件动作与防串台  ──▶ 按 threadId 定位挂载面板并更新状态，返回最新快照
```

## 1. 注册处理器并按窗口启停能力

在主进程创建 `RollNodeClient` 时注册 `clientUi.request` 处理器。仅当协议协商到 `"1.8"` 且完成 `client.capabilities.set` ACK 后，Runtime 才会向模型暴露 `roll__client_ui_inspect` 与 `roll__client_ui_update`：

```ts
import { RollNodeClient } from "@roll-agent/client-node";

const client = await RollNodeClient.start({
  cwd: workspacePath,
  serverRequestHandlers: {
    "approval.request": handleApprovalRequest,
    "clientUi.request": async (params, { signal }) => {
      return await uiCustomizationHost.handleClientUiRequest(params, signal);
    },
  },
});

const init = client.getInitializationResult();
const supportsClientUi = init.features.some((feature) => feature === "client-ui");
```

若应用包含不支持工作台的极简小窗或浮窗，只需在该连接上省略此处理器，或在运行期调用 `registerServerRequestHandler("clientUi.request", handler)` 返回的注销函数：客户端会立即中止在途请求并递增 capability `revision`，Runtime 随即隐藏对应工具。

**检查结果：**注册处理器后，`thread.capabilities` 返回的工具清单包含 `roll__client_ui_inspect` 与 `roll__client_ui_update`；撤销处理器后收到 `capabilities.changed` 事件且两项工具消失。

## 2. 划分 `shell` 与 `workbench` 双空间边界

为防止模型生成的界面破坏核心聊天流，客户端布局应拆分为职责隔离的两个区域：

| 空间 | 允许定制范围 | 客户端防护重点 |
| --- | --- | --- |
| **受控壳层（`shell`）** | 主题 CSS 变量（`tokens`）、布局密度（`compact \| comfortable`）、全局顶栏快捷按钮（`quickActions`，最多 8 个） | 仅接受白名单变量名；严格校验颜色格式（hex / rgb / hsl / oklch / color-mix），拦截 `url()`、`;` 等注入向量 |
| **自由工作台（`workbench`）** | 右侧可折叠独立分栏（`open`、宽度 `280..960px`、`title`）、工作台专属快捷按钮（最多 6 个）、组件画布（`surface`） | 与聊天主视图解耦；支持顶部“撤销上一次界面修改（Undo）”横幅与一键收起 |

快捷按钮点击后直接将预设 `prompt` 填入输入框或发起新轮次 `turn.start`：通用指令放入 `shell.quickActions`，仅与当前业务面板相关的动作放入 `workbench.quickActions`（随面板切换自动显隐）。

## 3. 返回自描述快照（`operation: "snapshot"`）

模型首次定制或代操作前会无参调用 `roll__client_ui_inspect`（对应 `operation: "snapshot"`，默认 `includeCatalog !== false`）。客户端返回的内容就是模型的**唯一接口说明书**：

```ts
if (params.operation === "snapshot") {
  const current = store.getSnapshot();
  const resolved = store.resolveForThread(params.threadId);
  const liveStateTree = resolved.open
    ? await queryRendererStateTree(resolved.activeWorkbench?.id, signal)
    : undefined;

  return {
    status: "ok",
    revision: current.revision,
    snapshot: {
      capabilities: {
        shellTokens: ["--accent", "--surface-bg", "--border-subtle"],
        workbenchModes: ["declarative"],
        ...(params.includeCatalog === false ? {} : { catalog: WORKBENCH_COMPONENT_CATALOG }),
      },
      shell: {
        tokens: current.shell.tokens,
        density: current.shell.density,
        quickActions: current.shell.quickActions,
      },
      workbench: {
        open: resolved.open,
        ...(resolved.activeWorkbench
          ? {
              activeWorkbenchId: resolved.activeWorkbench.id,
              title: resolved.activeWorkbench.title,
              widthPx: resolved.activeWorkbench.widthPx,
              mode: resolved.activeWorkbench.surface?.mode,
              quickActions: resolved.activeWorkbench.quickActions,
            }
          : {}),
        savedWorkbenches: store.listSavedSummaries(),
        ...(liveStateTree ? { stateTree: liveStateTree } : {}),
      },
    },
  };
}
```

设计 `catalog` 与 `stateTree` 时的关键约定：

- **`catalog` 写清积木契约**：列出客户端支持的声明式组件 `type`（如 `Stack`、`Card`、`DataTable`、`FilterBar`、`MetricGrid`）、每个组件的必填/可选 `props` 以及组件间状态引用方式。
- **`stateTree` 暴露实时状态与可执行动作签名**：不仅返回用户当前在面板上的选中项、勾选框和筛选词，还要列出已挂载 `componentId` 支持的 `actions` 名称与参数形状（例如 `{ selectRows: { rowIds: "string[]" }, setFilter: { keyword: "string" } }`），供模型后续准确构造 `act` 请求。

**检查结果：**模型在零本地仓库代码的前提下，仅凭一次 `inspect` 即可构造出符合客户端 `catalog` 规范的完整工作台。

## 4. 处理多工作台状态机与乐观并发（`operation: "patch"`）

客户端应在本地持久化存储中维护单调递增的非负整数 `revision`（用户手动在工作台上勾选/输入、或每次成功执行 `patch` / `act` 时递增 `revision`）、已保存的工作台字典 `workbenches` 以及会话绑定表 `threadBindings[threadId]`。

### 4.1 校验 `expectedRevision` 防止覆盖用户并发操作

当模型基于上一次快照（例如 `revision: 3`）生成新面板期间，用户可能刚刚在工作台表格中手动勾选了数据（使客户端升至 `revision: 4`）。若请求携带了过期的 `expectedRevision`，客户端必须直接拒绝：

```ts
if (params.expectedRevision !== undefined && params.expectedRevision !== store.revision) {
  return {
    status: "rejected",
    reason: `界面状态已变更（当前 revision=${String(store.revision)}，请求 expectedRevision=${String(params.expectedRevision)}），请先重新读取快照合并用户最新操作。`,
    issues: [
      {
        path: "expectedRevision",
        message: `Expected revision ${String(params.expectedRevision)}, current revision is ${String(store.revision)}`,
      },
    ],
  };
}
```

Runtime 会将 `status: "rejected"` 记为 `invalid_input` 工具错误，并把完整的 `reason` 与 `issues` 保留给模型，引导模型重新 `inspect` 合并用户勾选后再提交。

### 4.2 实现四类多工作台 `intent`

当 `params.payload.kind === "workbench"` 时，按 `payload.intent ?? "upsert"` 分发：

| `intent` | `workbenchId` 要求 | 客户端行为 |
| --- | --- | --- |
| `"create"` | 可选（若提供须非空白，冲突时追加序号） | 新建独立工作台并绑定当前 `params.threadId`，**绝不覆盖**已保存的其他工作台 |
| `"upsert"` | 可选 | 更新指定 `workbenchId`，省略时更新当前 `params.threadId` 绑定的工作台（若尚无绑定则自动创建）；当 `surface` 省略（`undefined`）时仅更新标题/开关/`quickActions`，保留原组件状态；当 `surface: null` 时清空画布 |
| `"switch"` | **必填**（非空白） | 校验目标 `workbenchId` 存在后，将当前 `params.threadId` 绑定切换过去并展开；不存在时返回 `status: "rejected"` 并列出可用 `savedWorkbenches` |
| `"delete"` | **必填**（非空白） | 仅按显式传入的 `workbenchId` 删除目标工作台；**切勿在缺失 ID 时回退删除当前活动面板** |

### 4.3 渲染模式选型与结构化报错

- **声明式模式（`mode: "declarative"`，`specVersion: 1`，推荐首选）**：由客户端自身的组件树渲染 JSON 节点。遇到未知组件类型、非法属性名或断开的状态引用时，**不要静默吞掉错误**，而是返回 `status: "rejected"` 并在 `issues`（最多 32 条）中标明精确字段路径（如 `payload.surface.root.children[1].columns`）与允许的字段清单。
- **沙盒代码模式（`mode: "sandboxed-code"`，可选进阶）**：仅在确需任意动态视图时启用。必须运行在独立沙盒 `iframe`（仅开启 `sandbox="allow-scripts"`，严禁 `allow-same-origin`、Node 集成或 Electron preload 桥接，并配置禁止外联的严格 CSP），仅通过受控 `postMessage` 交换序列化 `props` 与事件。

## 5. 执行组件代操作并防止多会话串台（`operation: "act"`）

当用户要求“帮我在右侧面板筛出高分项并勾选前三条”时，模型会发送 `operation: "act"`（携带 `componentId`、`action`、可选 `args` 与可选 `expectedRevision`）。

主进程与 Renderer 协作时须遵守以下顺序：

1. **校验会话工作台与版本号**：先校验 `expectedRevision`，再按 `params.threadId` 查找绑定的 `activeWorkbench`。若当前未展开有效工作台，返回 `status: "rejected"`。
2. **携带目标 `workbenchId` 转发 Renderer**：主进程向 Renderer 发送 IPC 执行请求时，必须同时附带解析出的 `workbenchId`：
   ```ts
   const executed = await queryRendererExecuteAction(
     {
       workbenchId: activeWorkbench.id,
       componentId: params.componentId,
       action: params.action,
       args: params.args ?? {},
     },
     signal,
   );
   ```
3. **Renderer 核对当前挂载身份**：如果后台会话 A 的 `act` 到达时用户已将前台视图切换到会话 B 的工作台，Renderer 检测到 `mountedWorkbenchId !== query.workbenchId` 时应拒绝执行并返回清晰原因（`status: "rejected"` 或 `"unavailable"`），防止动作误落在会话 B 的同名组件上。
4. **递增版本并返回最新快照**：执行成功后递增 `revision`，返回 `{ status: "ok", revision, actionResult, snapshot }`，让模型当场确认界面状态变化。

## 安全与上线检查清单

- `clientUi.request` 仅在本地受信进程内注册，不向公网或未经鉴权的远程端透传；
- Handler 全程透传并监听 `context.signal`：收到取消、超时或窗口销毁时立即终止挂起的 Renderer IPC 查询；
- `shell.tokens` 严格执行变量名白名单与 CSS 颜色语法校验；
- `intent: "delete"` 与 `"switch"` 均严格校验目标 `workbenchId` 存在，绝不隐式删除当前面板；
- `expectedRevision` 不匹配时稳定返回 `status: "rejected"`，保护用户并发手动修改；
- Renderer 执行 `act` 前核对当前挂载的 `workbenchId`，杜绝多会话同名组件串台；
- 返回 `"unavailable"` 仅用于宿主当前不支持或窗口不可达；参数/组件/版本问题一律返回 `"rejected"` 及 `issues` 以便模型修正。

## 相关文档

- [Runtime Protocol v1 参考 — Client UI（1.8）](./runtime-protocol-v1-reference.md#client-ui18)
- [`@roll-agent/client-node` API 参考](./client-node-reference.md)
- [使用自身技术栈接入 Roll](./how-to-build-roll-runtime-ui.md)
- [让第三方 App 展示 Subagent 的结构化结果（Protocol 1.5 `app-output`）](./how-to-consume-app-output.md)
