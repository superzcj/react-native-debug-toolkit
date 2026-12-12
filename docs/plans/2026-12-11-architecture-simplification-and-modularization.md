# 架构瘦身、去业务化与模块化重构开发计划（V3 定稿版）

- **日期**：2026-12-11
- **基线版本**：4.4.0（`ca62510`）
- **核心前提**：
  1. **不需要兼容旧版本**：允许升级协议版本（`v2 -> v3`）、删除历史兼容字段/命令/旧迁移分支，同步更新单测、类型契约测试、配置文档与发包校验脚本。
  2. **临时托管整车预设**：整车日志解析暂时保留在本仓独立子路径 `./presets/vehicle` 中，**后续会整体迁回整车业务 App 仓库**。通用核心层严禁为整车定制复杂 UI DSL，且 `src/presets/vehicle.ts` 仅允许依赖公开导出的公共类型，确保日后“单文件拷走即删，历史落盘数据与双端 UI 零改动”。

## 1. 背景与已核实的核心问题

全仓源码共 **22,213 行**（不含单测与评测集）。对外公共入口（`withDebugToolkit` + `debug`）清晰稳定，但内部存在四类突出问题：

1. **业务代码侵入通用库**：
   - 手机端 `src/features/logChannels/presentation.ts`（215 行）、`LogChannelTab.tsx`（225 行）与电脑端 `node/hub/src/console/console.html`（13 处特判 + `VEHICLE_MODULES`）写死了 `channel.vehicle`，硬编码了 `4G / BLE / ECU`、车锁状态、`set_power_on_pin` 脱敏、`App->BT / VCU->BT` 解析，且双端重复维护两套字符串解析逻辑。
2. **模块反向依赖、HTTP 拦截割裂与 UI 跨级耦合**：
   - **反向依赖**：`src/utils/HubClient.ts` 与 `HubEndpointResolver.ts` 反向 import `src/features/network`（操作模块级全局数组 `daemonEndpointBlacklist`）与 `src/features/devConnect/nativeDevConnect`；`quickAccounts` 与 `tabs` 反向 import `src/core/config.ts`。
   - **HTTP 拦截割裂**：`src/utils/xhrService.ts`（282 行）只拦截 `XMLHttpRequest` 做环境域名改写与抓包，而 `src/features/network/networkInterceptor.ts`（314 行）单独拦截 `globalThis.fetch`。导致：**① 原生 `fetch`（如 Expo）完全绕过了 `environment` 域名改写**；**② `xhrService` 改写未跳过 Hub 自身地址，可能误改写发往 Hub 的心跳/上报请求**。
   - **UI 跨级窥探**：`FloatPanelView.tsx` 硬编码查找 `'connect'` Tab 并从快照里掏出 `HubClient` 实例查上传状态；`buildFeatureSummary.ts`（309 行）和 `filterFeatureSnapshot.ts` 硬编码了 12 个内置功能的内部快照结构。
3. **内部接口新旧两套标准并存**：
   - 老功能用 `setup() / cleanup()`，新功能用 `start(ctx) / dispose()`，`createFeatureDrivers.ts` 靠分支判断和 `Object.defineProperty` 动态覆写 `status` 与 `label`。
   - `src/core/featureCatalog.ts` 与 `src/utils/sessionLogKeys.ts` 各自定义了同名异义的 `LogFeatureKey`。
4. **多处严重过度设计与历史死代码**：
   - CLI 体系：`diagnoseResultSchema.js`（1,003 行，生产运行时每次输出前递归自检）、`diagnoseResumeToken.js`（912 行，本机 CLI 参数做 SHA-256 签名 + `__diagnoseAuth` 伪鉴权 + 反向命令行投影校验）、`initSkill.js`（528 行，本地拷一份 `SKILL.md` 写了底层 `O_NOFOLLOW` fd 防护、`.bak.1..999` 循环备份、`git check-ignore` 子进程与 v0 旧迁移）。
   - App 体系：`src/core/config.ts`（424 行，手写稀疏数组/原型链/`WeakMap` 校验且子模块二次重复调用）；`src/features/quickAccounts/`（近 800 行，含极少使用的 `onRollback` 事务回滚状态机与 `suspend / resume / waitForIdle` 外部挂起队列）。
   - 死代码与旧名：无引用的 `src/utils/hubCanonical.ts`（203 行）、空目录 `src/features/zustand/` 与 `src/features/thirdPartyLibs/`、未文档化的 `NetworkFeatureConfig.blacklist`、协议层把 `state` 改名 `'zustand'`。

## 2. 设计红线（防退化、防新造过度设计）

1. **不为临时业务造新轮子**：不加 `foldKey`、不加富文本分段 AST、不在核心层新造多余的中间状态枚举、不为非列表型功能硬塞单条过滤钩子。
2. **宿主安全三底线不动摇**：① 非法配置永不 `throw` 搞崩宿主业务 App（统一产出 `ConfigIssue`）；② 保留 10 秒初始化超时熔断（`initialization_timeout`）；③ 保留单 Tab 报错隔离（`partial` + `FeatureStatusView`）。
3. **全局补丁与外部回调安全**：全局 `fetch / XHR` monkey-patch 引用计数保证只包一层；`fetch(Request)` 改写绝不破坏流式或已消费 body；外部 `transform` 回调异常隔离且输出受 `16KB` 预算截断保护。

## 3. 分阶段实施计划

### 阶段 1：清死代码、改重名类型与协议升 v3 正名（纯减法）

1. **删除死代码、空目录与未文档化旧字段**
   - 删除 `src/utils/hubCanonical.ts`（203 行）。
   - 删除空目录 `src/features/zustand/`、`src/features/thirdPartyLibs/`。
   - 删除 `src/features/network/index.ts` 中未公开文档化的旧字段 `blacklist`（仅保留 `excludeUrls`）。
2. **消除内部重名类型**
   - 将 `src/utils/sessionLogKeys.ts`（及 `src/types/index.ts`、`src/features/sessionHistory/`）中的存储键类型 `LogFeatureKey` 重命名为 `SessionLogStorageKey`；全仓仅保留 `src/core/featureCatalog.ts` 对外导出的 `LogFeatureKey`。
3. **升级 `PROTOCOL_VERSION = 3`，将 `'zustand'` 彻底正名为 `'state'`**
   - `src/utils/HubClient.ts`、`src/utils/HubEndpointResolver.ts`、`node/hub/src/protocol/constants.js` 同步升级 `PROTOCOL_VERSION = 3`，并将 `DEFAULT_DATA_DIR` 从 `['.debug-toolkit', 'hub-v2']` 更新为 `['.debug-toolkit', 'hub-v3']`（天然隔离旧版含 `'zustand'` 事件的本地库）。
   - **旧版后台进程友好提示**：
     - `node/hub/src/cli/commands/hubStart.js` 启动遇到端口占用（`EADDRINUSE`）时，主动探测 `http://127.0.0.1:${port}/ready`；若发现旧协议版本的 Hub 正在运行，直接输出明确提示：`Port <port> is running an older Hub (protocol v<old>, expected v3). Stop the old process and restart 'debug-toolkit hub dev'.`
     - CLI `resolveEndpoint.js` / `diagnose` 与手机端 `HubEndpointResolver.ts` 探测到 `protocolVersion !== 3` 时，明确区分并提示“Hub 协议版本不匹配，请重启最新 Hub”，不再笼统报“未找到可用 Hub”。
   - 删除 `HubClient.ts` 中 `type === 'state' ? 'zustand' : type`，直接上报 `'state'`；清理 `src/features/state/index.ts` 的旧冗余别名字段，统一 `console.html`（`renderStateData`、删除 `.log-type-zustand`）与 `locales/{en,zh-CN}.json`（`web.type.state`）。
   - 新增跨端协议常量一致性单测（断言双端 `PROTOCOL_VERSION`、默认端口、批上限、单事件字节上限一致），并更新 `cliEndpoint.test.js` / `cli.test.js` 中的版本号与目录断言。
4. **更新 `CONTEXT.md`**：将过时的 JSONL 描述修正为 SQLite（`node:sqlite`），同步模块边界。

### 阶段 2：剥离 `channel.vehicle` 业务硬编码（采集端归一化 + 临时独立预设）

1. **极简扩展通用日志通道契约（`src/types/logChannel.ts` & `src/core/config.ts`）**
   - `LogChannelConfig` 仅新增 2 个可选字段：
     - `categories?: readonly string[]`（声明固定分类列表，1～8 项，每项 `1..24` 字节）。
     - `transform?(input: LogChannelInput): LogChannelInput | null`（写入前归一化与脱敏函数，返回 `null` 则丢弃噪声日志）。
   - `LogChannelInput` 仅新增 2 个扁平可选字段（**不加 `foldKey`**）：
     - `status?: string | number`（简短状态码或状态词，如 `500`、`'FAILED'`）
     - `durationMs?: number`（耗时毫秒数）
   - **同步打通 `src/core/config.ts` 与文档**：在 `normalizeConfig` 的 `logChannels` 解析中立即放行并校验 `categories`（浅冻结字符串数组）和 `transform`（`typeof === 'function'`），拷入 `NormalizedFeature.options`，同步更新中英文 `docs/configuration*.md`。
2. **锁死 `createLogChannelFeature.record(input)` 的五步安全流水线**
   - 严格按以下顺序执行：
     1. **基础判空与 `source.sequence` 去重推进水位线**：若带合法 `source`，在 `transform` 之前完成重复判定并推进水位线（防止被 `transform` 返回 `null` 丢弃的高频噪音因水位线未推进而在重放时反复执行正则）。
     2. **输入安全快照**：执行 `sanitizeDebugLogEntry` 剥离恶意 getter 与循环引用。
     3. **异常隔离执行 `transform`**：用 `try/catch` 调用 `config.transform(sanitized)`；返回 `null` 则直接返回 `'recorded'`（已消费丢弃）；若 `transform` 抛错则捕获降级使用原 `sanitized` 输入，绝不搞崩宿主 App。
     4. **输出合法性兜底与 `MAX_ENTRY_BYTES (16KB)` 截断**：校验转换后的字段类型（含 `status`、`durationMs`），对超预算报文执行统一截断。
     5. **落盘与推送 Hub**：写入内存缓冲、调度 `logStorage` 持久化并调用 `onAppend` 推送 `HubClient`（注：已核实 `SessionHistoryTab.tsx` 第 261 行仅读取 `summary / category / message`，天然兼容归一化后的落盘数据）。
   - `LogChannelFeature` 暴露只读 `channelDescriptor: { id: string; title: string; categories?: readonly string[] }`，经 `HubClient._openSessionInternal` 随 `device.logChannels` 上报；同步在 `node/hub/src/protocol/validation.js` 校验可选的 `channel.categories`。
3. **临时独立子路径 `./presets/vehicle`（零私有依赖，随时可迁走）**
   - 新建 `src/presets/vehicle.ts`，导出 `createVehicleLogChannel(overrides?)`：
     - 仅 `import type { LogChannelConfig, LogChannelInput } from '../index'`，零内部私有依赖，**严禁从 `src/index.ts` 转导出**。
     - 在 `transform` 内一次性完成：级别重算、`CMD -> BLE/4G` 归类、蓝牙指令摘要、`message` 与 `data` 双重 PIN 码脱敏、`status / durationMs` 提取、以及把 `push.renew / push.subscribed` 的 `summary` 归一化为固定标识文本（从而直接利用通用 `level + category + (summary ?? 首行)` 规则实现相邻折叠，无需 `foldKey`）。
   - 在 `package.json#exports` 中参照现有 `"./adapters/zustand"` 补齐 `"./presets/vehicle"` 的全部 5 个条件（`types / react-native / import / require / default`，与项目 `react-native >= 0.76.6` 默认 Metro `packageExports` 解析保持一致），同步更新 `scripts/verify-package.mjs` 与 `scripts/__tests__/verify-package.test.mjs`。
4. **双端 UI 删除全部 `channel.vehicle` 分支并修复 3 个网页端细节**
   - **手机端 `LogChannelTab.tsx` 与 `presentation.ts`**：删除 `vehicle ? ... : ...` 双套样式分叉与全部车联网函数，统一为单套清爽紧凑行布局（顶栏 `时间 · 分类 · 状态/耗时`，收起态 `summary ?? 首行` + `×N` 折叠范围，展开态格式化 `message` 代码块 + 复制按钮）。
   - **电脑端 `console.html`**：删除 `VEHICLE_MODULES` 与全部 13 处 `channel.vehicle` 特判，同时守住三个体验细节：
     1. **通用服务端分页导出**：将“按当前筛选条件向服务端分页拉取最多 5,000 条导出 `.txt`”升级为所有 `channel.*` 的通用能力，不退化为仅导内存 1,000 条；
     2. **修复级别阈值过滤**：消除旧 `info-error` 在 `All` 总视图漏掉 `warn` 日志的 Bug，统一采用单调级别阈值（`debug < info < warn < error`，`All` 视图默认 `>= info` 自动包含 `warn` 与 `error`）；
     3. **限制并排泳道列数与失败判定**：分类筛选药丸在 `categories.length >= 2` 时展示，而 `ALL (Aligned)` 多列并排时间轴仅在 **`2 <= categories.length <= 4`** 时启用（避免多分类挤成窄条）；`isFailed(event)` 同步识别 `severity === 'error'` 或数值 `status >= 400`。
   - **Demo 真机验收覆盖**：在 `Demo/App.tsx` 挂载一个通用多分类通道与 `createVehicleLogChannel()` 模拟发送按钮（未来迁走 `vehicle` 时删一行即可）。

### 阶段 3：合并 HTTP 拦截器、收敛核心层与统一 `DebugFeature` 内部契约

1. **合并 `xhrService.ts` 与 `networkInterceptor.ts` 为单一 `src/utils/httpInterceptor.ts`**
   - **全局幂等劫持**：`globalThis.fetch` 与 `XMLHttpRequest.prototype` 采用引用计数管理，确保进程内最多只包裹一层（热重载或多实例单测卸载归零时恢复原函数）。
   - **统一三步流水线**：对 XHR 与原生 `fetch` 统一按当前活跃注册表执行：
     1. **忽略放行**：命中 `ignoredEndpoints` 或 `/symbolicate` 直接走原始请求（不改写域名、不抓包）；
     2. **安全 URL 改写（同时覆盖 XHR 与原生 `fetch`）**：**仅当 `rewrittenUrl !== originalUrl` 时才改写**。对于 `fetch(input, init)`：若 `input` 为字符串或 `URL` 直接传新 URL 字符串；若 `input instanceof Request`，先检查 `input.bodyUsed`（已消费则跳过改写，绝不锁流搞崩业务请求），未消费时安全提取 `method / headers / credentials / mode / cache / redirect / referrer / integrity / keepalive / signal` 及未读 body（再叠加 `init` 覆盖）构造新 `Request`；
     3. **抓包通知**：保留 `withXhrInvocationContext` 防止基于 XHR polyfill 的 `fetch` 重复记账。
   - 删除 `src/features/network/index.ts` 的模块全局 `daemonEndpointBlacklist` 与 `addToBlacklist`，改由 Host 注入实例级 `ignoredEndpoints`。
2. **下沉原生桥并收敛核心编排（保住容错，不造多余中间枚举）**
   - `src/features/devConnect/nativeDevConnect.ts` 下沉至 `src/utils/nativeBridge.ts`，彻底清零 `utils -> features` 反向依赖。
   - 收敛核心编排，用显式受控包装替代 `Object.defineProperty` 属性劫持；**明确保留 `INITIALIZATION_DEADLINE_MS = 10_000` 超时熔断和单 Feature 启动异常的 `partial` 隔离降级（`FeatureStatusView`）**。
   - `ToolkitHostSnapshot` 直接暴露 `hubStatus: { state: HubConnectionState | 'disabled'; streaming: boolean; endpoint?: string }`（直接复用 `HubClient` 现有 `HubConnectionState`，不新造 7 态中间枚举，也不在核心层塞颜色码与文案）；删除 `FloatPanelView` 从 `connect` Tab 快照偷掏 `HubClient` 的代码；删除 `FeatureDataProvider.subscribe` 空实现。
3. **统一唯一一套 `DebugFeature` 内部接口并拆分肥胖 UI 组件**
   - 废除 `setup() / cleanup()`，升级 `createChannelFeature.ts` 及全部 13 个内置功能统一为 `start(ctx) / dispose()`（同步更新 `featureLifecycle.test.ts`）。
   - 保持 `action?: true` + `onSelect?()` 清晰区分 `viewInspector` 这类动作项与常规面板 Tab。
   - 在 Tab 型 `DebugFeature<TSnapshot>` 上仅增加两个整体粒度的可选自描述钩子（不加别扭的单条 `isErrorItem`）：
     - `getSummary?(snapshot: TSnapshot): FeatureSummary`
     - `filterSnapshot?(snapshot: TSnapshot, query: string, onlyErrors: boolean): TSnapshot`
     将 `buildFeatureSummary.ts` 与 `filterFeatureSnapshot.ts` 的各功能分支迁回对应 Feature，UI 层不再硬编码任何内置功能名。
   - 职责拆分两个超大 UI 文件（不造新插件抽象）：`DevConnectTabV4.tsx`（597 行）去版本号重命名为 `DevConnectTab.tsx` 并拆分表单/推荐子组件；`SessionHistoryTab.tsx`（706 行）拆分为会话时间轴列表与会话日志详情组件。

### 阶段 4：重型模块脱水瘦身（`config`、`quickAccounts`、`HubClient`、CLI 体系）

1. **`src/core/config.ts` 瘦身（424 行 -> ~150 行）**
   - 保留顶层字面量 `FEATURE_FIELDS` 与 `FEATURE_DEFAULTS` 以通过 `scripts/check-doc-config.mjs`；保留“任何非法输入永不 `throw`、统一产出 `ConfigIssue[]`”契约。
   - 砍掉稀疏数组探测、原型链比对、`WeakMap` 路径记忆以及 `quickAccounts` / `tabs` 内部反向调用 `normalizeConfig` 的二次校验。
2. **精简 `quickAccounts` 并对齐 `environment.switchTo` 返回值**
   - `quickAccounts`：删除 `onRollback`、`debug.accounts.suspend() / resume() / waitForIdle()` 及 `controller.ts`；保留静态 `items` / 动态 `source`、`busy` 防连点、`AbortSignal`、`onSwitch / onSuccess / onError`、`closeOnSuccess` 与最近账号持久化。同步从 `FEATURE_FIELDS.accounts` 与中英文 `docs/configuration*.md` 移除 `onRollback`。
   - `environment`：`debug.environment.switchTo(id)` 返回值升级为 `Promise<EnvironmentSwitchResult>`（`{ status: 'success' | 'not_found' | 'busy' | 'disabled' | 'error'; error?: unknown }`），同步更新 `type-tests/integration.tsx` 与 `docs/integration*.md`。
3. **拆分 `HubClient.ts`（792 行 -> 2 个聚焦文件）**
   - `src/utils/HubEventBuffer.ts`（~160 行，纯同步内存缓冲、字节上限、批次打包、`gap` 统计）+ `src/utils/HubClient.ts`（~320 行，会话、心跳、重试、前后台切换、`sendCopy / syncNow`）。
4. **CLI 体系精准大瘦身（净删 ~2,500 行过度实现，100% 保住 `SKILL.md` 与 AI 评测集）**
   - **删除无用兼容命令**：删除 `status.js`、`context.js`（已核实无单测调用 `statusCommand/contextCommand`）及 `init-skill` 别名，同步更新 `evals/runtime-diagnostics/cliBroker.js` 的 `ALLOWED_SUBCOMMANDS`。
   - **重写瘦身 `initSkill.js`（528 行 -> ~110 行）**：删除底层 `O_NOFOLLOW` fd 包装、`.bak.1..999` 循环备份、`git check-ignore` 子进程、旧版 v0 Skill YAML/标题迁移以及 `fixtures/skills/legacy-SKILL.md`、`evals/.../baselines/legacy-SKILL.md`；用标准 `fs` 实现干净的 `init [--check] [--update] [--json]` 与 `AGENTS.md` 标记段更新，同步精简 `initSkillCli.test.js`。
   - **移出并削薄 `diagnoseResultSchema.js`（1,003 行）**：移出生产 CLI 运行时（生产侧只留 ~50 行状态常量与退出码映射），测试侧削薄为直接契约断言辅助函数。
   - **简化 `diagnoseResumeToken.js`（912 行 -> ~140 行）**：保留 `--resume-token` 参数名（满足 `SKILL.md` 与 `score.js`），砍掉 SHA-256 签名、`__diagnoseAuth` 伪鉴权与反向命令行投影比对，改为无签名 Base64URL JSON 状态存取 + 基础冲突参数校验。
   - **精准瘦身 `diagnoseTargetResolver.js`（629 行 -> ~420 行）**：**保留** `eval:runtime-skill` 评测场景依赖的 `only_stale / no_time_overlap / paused_empty / targetMatch` 核心诊断分支，仅清理冗余的 `contentTrust` 层层包装样板代码与旧 token 释放仪式。

## 4. 每阶段必跑验收门禁

1. `npm run lint`
2. `npm run typecheck && npm run typecheck:api && npm run typecheck:docs`
3. `npm run check:docs`（配置默认表与中英文 `docs/configuration*.md` 100% 对齐）
4. `npm test`（App 全量单测 + Hub/CLI 单测）
5. `npm run build && npm run test:package`（`bob build` 产物、`./presets/vehicle` 子路径与 npm tarball 校验全绿）
