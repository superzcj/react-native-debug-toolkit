---
name: review-pr
description: 独立 PR 审查标准流程（含通过/打回判定、固定输出模板、test-gap 核查清单、本地命令实证要求与漏 bug 补坑 PR 流程）。PR 创建（非 Draft）、标为 Ready 或被手动 @ 时调用。
---

# 独立 PR 审查（review-pr）

## 触发与红线

- **触发时机**：PR 创建（非 Draft）、Draft 标为 Ready，或人工手动 `@`；**不对普通 push 自动重复开审**。
- **Draft 跳过**：若是自动触发且 `gh pr view` 显示 `isDraft: true`，直接停止，不发表审查意见。
- **硬红线**：
  - 不改业务代码、不合并 PR、不发布、不打放行/Approve 标签（仅用 `gh pr comment` 发评审意见，严禁 `gh pr review --approve`）。
  - 仅当用户明确指出漏审 bug 时，允许按文末「漏 bug 补坑流程」单独开分支、**只改 `docs/review-pitfalls.md`** 提 PR。

---

## 审查步骤

### 1. 拉取 PR 信息与完整 diff

```sh
gh pr view <PR_NUMBER> --repo superzcj/react-native-debug-toolkit --json number,title,body,isDraft,baseRefName,headRefName,headRefOid,files,url
gh pr diff <PR_NUMBER> --repo superzcj/react-native-debug-toolkit
```

若是自动触发且 `isDraft === true`，立即退出。

### 2. 读取仓库约束与坑清单

- 必读 [AGENTS.md](../../../AGENTS.md)、[CONTEXT.md](../../../CONTEXT.md) 与历史坑清单 [docs/review-pitfalls.md](../../../docs/review-pitfalls.md)。

### 3. 隔离检出并独立运行验证命令（禁止只信 PR 自述）

绝不修改用户当前主工作区（`/Users/zcj/Documents/RNProject/react-native-debug-toolkit`）的分支或未提交改动。在临时 worktree 中检出 PR head 执行验证，完成后立即清理：

```sh
# 1. 拉取 PR head 并创建独立 worktree
git -C /Users/zcj/Documents/RNProject/react-native-debug-toolkit fetch origin pull/<PR_NUMBER>/head:refs/remotes/origin/pr-<PR_NUMBER>
WT_DIR="$(mktemp -d /tmp/review-toolkit-pr-<PR_NUMBER>-XXXXXX)"
git -C /Users/zcj/Documents/RNProject/react-native-debug-toolkit worktree add --detach "$WT_DIR" "refs/remotes/origin/pr-<PR_NUMBER>"

# 2. 依赖未装时按需 npm ci（离线优先或记录真实状态）
# 3. 必跑受影响检查（保留命令、退出码与关键输出）：
#    - npm run typecheck
#    - npm run lint
#    - npm test（或 npx jest <受影响测试>）
#    - npm run typecheck:api / npm run check:docs / npm run test:package（按改动范围选择）

# 4. 审查结束务必清理临时 worktree
git -C /Users/zcj/Documents/RNProject/react-native-debug-toolkit worktree remove --force "$WT_DIR"
```

- **真实性纪律**：每条命令都必须贴真实命令、退出码与关键输出；未运行或因环境受限失败的，**必须如实写出命令与报错**，严禁省略或假装通过。

### 4. 逐项深审 diff（重点拦边界 bug 与状态 bug）

1. **边界条件**：`null`/`undefined`/空串/空数组/`0`/负数/越界、重复触发与重入、Hub 未启动/断连/超时、大 payload 或事件窗口截断、多端/多协议版本兼容（`src/` 与 `node/hub/` 常量一致性）。
2. **状态机与状态一致性**：
   - HubClient / SessionManager / Feature 生命周期的启动、重连、重置、停用与卸载是否完全收敛，有无定时器/监听器泄漏或脏状态残留。
   - 异步请求/SSE/批上报乱序返回或重试是否导致重复 ACK、序列号错位或覆盖新会话状态。
   - App 端配置归一化、持久化（storage adapter）与默认配置文档（`docs/configuration*.md`）是否同步。
3. **模块边界与导出契约**：`src/core/`、`src/features/`、`src/utils/`、`node/hub/` 职责清晰；修改 `exports`、`files`、`protocol` 常量或配置项时同步检查打包与文档契约。
4. **坑清单核对**：逐条核对 `docs/review-pitfalls.md`，命中即引用编号并列为阻断项。

### 5. `test-gap` 清单核查（逐项必填）

- [ ] **边界输入**：空值、零值、极值、空集合、非法配置或重复调用是否有单测断言？
- [ ] **状态转移**：会话/连接/功能开关的启动、重连、失败、重置、乱序异步返回是否覆盖？
- [ ] **异常与降级**：Hub 不可达、请求超时、序列化失败、权限受限等错误路径是否验证可观测行为而非静默失败？
- [ ] **回归用例**：修 bug 的 PR 是否附带“改前必红、改后必绿”的最小回归测试？
- [ ] **测试诚信**：是否存在删用例、放宽断言、整块 mock 绕过被测逻辑或用固定 `sleep` 掩盖时序？

### 6. 独立裁决并发布评论

- **打回条件（满足任意一条即打回）**：存在可复现/可推导的边界 bug 或状态 bug、命中坑清单未处理、破坏导出/协议契约、存在明显高风险 `test-gap`、必跑验证命令失败且属本 PR 引入。
- **通过条件**：无阻断项、关键命令实测通过且 `test-gap` 无高风险缺口。
- 用 `gh pr comment <PR_NUMBER> --repo superzcj/react-native-debug-toolkit --body-file <file>` 发布审查意见（**绝不使用 `--approve`，绝不打放行标签**），并在会话回复同样结论。

---

## 固定输出格式

```markdown
## 审核结论：通过 / 打回

- **PR**：#<num>（`superzcj/react-native-debug-toolkit`，head: `<short-sha>`）
- **阻断项（打回原因）**：
  - `path/to/file.ts:L10-L25` — <现象 → 触发路径 → 实际后果 → 修复建议>（无则写“无”）
- **非阻断建议**：
  - <最多 3 条，无则写“无”>
- **Test-Gap 清单**：
  - [x]/[ ] 边界输入：<具体说明>
  - [x]/[ ] 状态转移：<具体说明>
  - [x]/[ ] 异常与降级：<具体说明>
  - [x]/[ ] 回归用例：<具体说明>
  - [x]/[ ] 测试诚信：<具体说明>
- **坑清单核对**：命中 `P-XXX` / 未命中已知坑
- **本地验证命令与实测输出**：
  ```text
  $ <实际执行的命令>
  exit: <code>
  <关键真实输出>
  ```
```

---

## 漏 bug 补坑流程（仅用户指出漏审 bug 时）

1. 明确漏审 bug 的根因、触发条件、症状与来源 PR/commit。
2. 基于 `origin/main` 开临时 worktree 与分支 `docs/pitfall-<简短英文slug>`，**仅修改 `docs/review-pitfalls.md`**，绝不改动任何业务代码。
3. 按坑清单模板新增 1 条（编号递增）。
4. 提交并推分支，用 `gh pr create --base main --title "docs(review): 补充坑清单 P-XXX <简述>"` 提 PR，随后清理临时 worktree。
