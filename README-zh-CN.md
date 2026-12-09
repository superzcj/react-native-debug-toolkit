# React Native Debug Toolkit

**从 App 里的一次操作，追到问题背后的运行证据。**

[English](README.md) · [体验 Demo](https://github.com/superzcj/react-native-debug-toolkit/blob/main/Demo/README.md) · [接入指南](docs/integration.zh-CN.md) · [配置参考](docs/configuration.zh-CN.md)

面向开发和内测构建的 React Native 调试工具包：在 App 内检查 HTTP 请求和控制台日志，在本地 Web Console 跟踪设备活动，再把运行证据交给 AI 编程助手结合源码分析。

手机上复现，电脑上查看，交给 AI 继续定位。

<p align="center"><img src="demo.gif" width="380" alt="复现结账失败，查看 HTTP 响应、状态、埋点、环境切换和日志同步。" /></p>

<p align="center"><sub>请求响应、状态、埋点、环境切换、文本传递与日志同步，约 18 秒。</sub></p>

## 三种排查方式，串起同一次操作

| 在哪里排查        | 能帮你做什么                                                                         |
| ----------------- | ------------------------------------------------------------------------------------ |
| **App 内**        | 悬浮面板集中展示请求、控制台和状态变化，真机复现时就能直接检查。                     |
| **浏览器里**      | 本地 Hub 汇集设备会话，支持搜索日志、展开请求详情；操作 App 时，新事件实时进入列表。 |
| **AI 编程工具里** | 只读诊断命令提供运行证据，供编程助手结合源码排查；App 接入直接按文档操作。           |

无需账号或云端日志服务。Hub 运行在自己的电脑上。

![Web 端查看同步日志、Staging 请求、埋点属性和手机传来的文本](docs/media/hub.gif)

**把设备上的信息带到电脑：**手机操作产生的日志自动汇集到 Hub；需要传一段调试文本时，在 Clip 输入后点 Copy，电脑端 Console 即可查看、复制。

## 覆盖日常调试的关键环节

| 功能                    | 可以检查或控制什么                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| **Network**             | 来自 XMLHttpRequest 和全局 fetch 的请求状态、耗时、请求头与请求/响应正文；文本和 JSON 响应可查看 |
| **Console / Native**    | 集中查看 JS 输出和支持采集的原生日志                                                             |
| **状态变化**            | Zustand 动作及前后状态，也可显式记录其他状态方案                                                 |
| **Navigation 导航**     | 页面跳转、前后路由与耗时                                                                         |
| **Track 埋点**          | 核对埋点名称、属性和触发时间，检查是否按预期触发                                                 |
| **自定义 Tab**          | 展示项目自己的实时快照，例如购物车、功能开关、用户上下文                                         |
| **环境切换**            | 在配置的开发/测试环境间切换，替换 API host 或 URL 前缀并保存选择                                 |
| **手机 → Mac 文本传递** | 通过 Clip/Copy 把文本写入 Console，在 Mac 的 Hub 中查看、复制                                    |
| **快捷操作**            | 长按悬浮球执行配置的业务操作，例如切换环境、刷新页面                                             |
| **日志同步**            | 将请求、JS/原生日志、状态、导航和埋点同步到本地 Hub；支持上传一次与持续同步                      |
| **测试账号 / 历史会话** | 接入业务账号切换，回看保留的历史日志                                                             |
| **视图检查**            | 在 Debug 构建中直接检查原生视图树、盒模型与 3D 分层视角（Release 构建不引入）                    |

Network 和 Console 在初始化后自动采集；状态、导航、埋点及业务工具按需接入。[查看接入示例与采集范围](docs/configuration.zh-CN.md)

## 按问题查找运行证据

- **在真机上查看 HTTP 请求：**在 Network 面板或本地 Web Console 查看 XHR/全局 fetch 的状态、请求头、耗时及文本/JSON 正文。
- **排查状态或导航变化：**接入 Zustand adapter、导航 ref 或显式事件，对照请求查看发生了哪些变化。
- **核对埋点：**记录事件名称与属性，确认一次用户操作触发了哪些事件。
- **让 AI 读取运行日志：**通过本地 Hub 和诊断 CLI，把同一份运行证据交给编程助手结合源码排查。工具箱本身不调用 AI API。

## 快速接入

### 加入 App 内面板

当前接入指南面向 React Native CLI。另已使用隔离的 Expo 58 / RN 0.88.0 / Nitro 0.37.1 App，通过 iOS 模拟器 Release 构建和原生运行检查。Expo Go 不支持；Expo Router、新组合的 Android 和旧架构仍未验证。各项检查的范围见[支持矩阵](docs/integration.zh-CN.md#1-找到现有根入口)。

在现有 React Native CLI App 安装包与原生依赖：

```sh
npm install react-native-debug-toolkit react-native-mmkv@4.3.2 react-native-nitro-modules@0.35.10 @react-native-clipboard/clipboard@1.16.3
cd ios
pod install
cd ..
```

包裹现有根组件：

```tsx
import React from "react";
import { Text } from "react-native";
import { withDebugToolkit } from "react-native-debug-toolkit";

function App() {
  return <Text>My App</Text>;
}
export default withDebugToolkit(App);
```

包装器注册默认页面。Network、Console、Native 在安装后采集；State、Navigation、Track、Environment、Accounts、Custom 等页面会在提供 source、ref、事件或真实业务数据后显示内容。Connect 自动使用原生 App 标识，不需要在示例中填写 `appId`。[查看完整配置与示例](docs/configuration.zh-CN.md)。

重新构建原生 App，点击悬浮入口即可检查。单独使用 App 内面板无需启动 Hub。指定简体中文时，在 HOC 中传入 `withDebugToolkit(App, { locale: 'zh-CN' })`；省略 locale 会跟随设备语言。

### 连接浏览器与 AI

Hub 默认不自动探测。4.4.0 已包含 `withDebugToolkitMetro`；要在 `hub dev` 运行时自动连接，请在 App 的 Metro 配置中包装已有配置并重启 Metro：

```js
const { getDefaultConfig } = require('@react-native/metro-config');
const { withDebugToolkitMetro } = require('react-native-debug-toolkit/metro');
module.exports = withDebugToolkitMetro(getDefaultConfig(__dirname), { projectRoot: __dirname });
```

Expo 使用 `expo/metro-config` 的 `getDefaultConfig`；已有自定义配置直接传给包装器。未接入包装器时，Connect 仍可手动上传。

在业务 App 根目录启动 Hub：

```sh
npx --no-install debug-toolkit hub dev
```

Hub 使用内置的 `node:sqlite` 数据库，要求 Node.js 22.x 至少为 22.13，23.x 至少为 23.4，也可使用 24 或更高版本。从 JSONL 存储升级后，请重载 App 创建新会话。旧的 `events.jsonl` 会话仍保留在磁盘上，Hub 不再显示。

打开 [localhost:3800](http://127.0.0.1:3800/)。接入 Metro 包装器后，Debug 构建在 Hub 运行时连接，Hub 退出后停止。若关闭 Fast Refresh，启停 Hub 后需手动重载 App。真机需使用电脑可达的局域网地址。

需要让 AI 帮忙排查时，可安装一次诊断 Skill：

```sh
npx --no-install debug-toolkit init
```

提交生成的 `.agents/skills/react-native-debug-toolkit/SKILL.md` 和 `AGENTS.md` 改动。在能加载它们并访问 Hub 的编程助手中，复现问题后直接说：

> 看一下刚才结账为什么失败，结合运行日志定位相关代码。

Toolkit 提供运行证据，AI 编程助手负责分析。接入 App 本身不需要 Skill，按[接入指南](docs/integration.zh-CN.md)即可完成。[连接配置、构建模式与排障 →](docs/setup.zh-CN.md)

复现问题后，读取供程序和 AI 处理的诊断结果：

```sh
npx --no-install debug-toolkit diagnose --json
```

返回结果会指出可用的运行证据，或继续采集所需的下一步操作。诊断命令只读取证据；`hub dev` 在本地保存日志，`init` 安装可选 Skill。详见[诊断响应示例](docs/setup.zh-CN.md#最小-ai-诊断示例)。

## 用一次真实请求体验

[Demo](https://github.com/superzcj/react-native-debug-toolkit/blob/main/Demo/README.md) 自带本地购物 API：触发库存不足，查看 **HTTP 409 与 JSON 响应**，跟踪 **状态和埋点**，切换到 **Staging 环境**再发起请求，观察 **201 实时进入 Hub**，最后用 Clip 传一段文本到电脑。业务数据为示例，请求经过真实的 React Native 网络链路。

用于 Debug/内测构建。Release 默认关闭，内部构建需显式启用并在 Connect 手动上传；公开生产包保持关闭。Hub 仅在可信网络使用，分享前检查日志内容；日志默认不脱敏。

[MIT 许可证](LICENSE)

## 应用日志通道

通过静态通道配置，让手机面板和 Hub 都有独立的一级日志 tab。原始 message/data 始终保留，summary 只提供辅助文案。

```tsx
withDebugToolkit(App, {
  logChannels: [
    { id: "ble", title: "蓝牙", maxLogs: 1000, maxBytes: 2 * 1024 * 1024 },
  ],
});

await debug.ready();
debug.log("ble", {
  message: "ATT write acknowledged",
  summary: "NFC 设置 · 已发送",
  category: "tx",
  source: { id: "sdk-instance", sequence: 1 },
  attachments: [{ label: "明文", value: "00 01 ff" }],
  data: { receipt: "attWriteResponse" },
});
debug.open("channel.ble");
```

`debug.log` 同步返回 recorded / duplicate / disabled / not_ready / invalid，无需等待磁盘或 Hub。每个 source.id 内按递增 sequence 投递。清空保留有界去重水位，避免旧缓存补回来。

通道的级别筛选支持多选（`[全部] [Info] [Error (N)] [Debug]`），默认选中 **Info + Error**，打开即可同时看到正常业务日志与异常报错，不混入诊断噪声；勾选 **Debug** 可查看诊断详情并开启 **Fold ×N** 折叠连续重复步骤。旧记录未指定 `level` 时，带 `detail: true` 的按 Debug 处理。

手机顶栏保留模块单选（`ALL / 4G / BLE / ECU`）与级别多选标签，开启 Debug 后可切换 **Fold ×N**。点日志行原位展开一份详情，查看缩进后的 JSON 和按段排版的 HTTP 正文。**复制** 保留原文的完整时间戳和前缀。

Hub 设备卡片显示 4 位短会话 ID，可按备注、设备或会话 ID 搜索。日志页支持按时间范围查询、切换正序和倒序、高亮搜索词。用 ↑ / ↓ 在当前页的命中位置间跳转，用分页按钮查看其他页。整车日志可多选模块和级别，在对齐的时间轴上对照 4G（`App4GLog`）、BLE（`AppBleLog`）和 ECU（`TFTLog`）。点击 `corrId` 或 `cmdId` 可以跨页签查看同一 ID 的记录。

**导出 .txt** 从 Hub 分页获取符合当前筛选的记录。整车日志可再选模块和日期，在历史模式下只导出所选日期与时间窗重合的部分。**导出原始 JSON** 包含该通道在 Hub 中保留的原始事件。

手机每通道默认保留最近 1,000 条或 2 MiB，单条超过 16 KiB 会标记截断。Hub 实时视图每通道显示最近 1,000 条。历史时间窗先读取最多 5,000 条，达到上限且还有更多记录时，会为当前打开的日志通道再查询最多 5,000 条并去重。传输缓冲丢失会产生缺口记录。清空手机历史后 Hub 历史仍可查。

通道 ID 支持 1–40 位英文字母、数字、下划线和短横线，最多配置 16 个通道。Toolkit 不解析蓝牙业务协议。
