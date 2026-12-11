---
name: review-pr
description: 独立 PR 审查标准流程（基于 Anthropic 官方 pr-review-toolkit 与 code-review 底座，附加本仓隔离 worktree 实测、坑清单核对、固定通过/打回模板与漏 bug 补坑 PR 流程）。PR 创建（非 Draft）、标为 Ready 或手动 @ 时调用。
---

# 独立 PR 审查（review-pr）

> **方法论底座**：本技能直接采用 Anthropic 官方开源插件 `anthropics/claude-plugins-official`（commit `60e6c44`，Apache-2.0）的 4 份专精审查基准（见同目录 `references/`）与 `code-review` 的二次核实/误报过滤机制；外层仅叠加本仓库验证命令、坑清单与输出契约。以后接入新项目时，整目录复制 `.claude/skills/review-pr/` 并只修改下方「仓库配置」即可。

## 仓库配置（跨项目复用时仅改此处）

- **GitHub 仓库**：`superzcj/react-native-debug-toolkit`
- **默认基线分支**：`main`
- **本地主仓路径**：`/Users/zcj/Documents/RNProject/react-native-debug-toolkit`（只读引用，绝不修改其分支或未提交改动）
- **必读规范**：根 `AGENTS.md`、`CONTEXT.md`、`docs/review-pitfalls.md`
- **验证命令（按改动范围必跑，仓库根执行）**：
  - `npm run typecheck`
  - `npm run lint`
  - `npm test`（或 `npx jest <受影响测试路径>`）
  - `npm run check:docs`（涉及配置项或 `docs/configuration*.md`）
  - `npm run typecheck:api` / `npm run test:package`（涉及导出、`package.json` 或公共类型）

---

## 硬红线（绝不违反）

- **不改业务代码、不合并 PR、不发布、不打放行/Approve 标签**（仅用 `gh pr comment` 发布意见，严禁 `gh pr review --approve`）。
- 仅当用户明确指出漏审 bug 时，按文末「漏 bug 补坑流程」单独开分支、**只改 `docs/review-pitfalls.md`** 提 PR。
- 审查必须基于真实源码与实测命令输出；未跑或受限失败的命令必须如实写出命令与报错，严禁编造或跳过不报。

---

## 执行流程

### 第 1 步：前置守卫与复审判断

```sh
gh pr view <PR_NUMBER> --repo superzcj/react-native-debug-toolkit \
  --json number,title,body,state,isDraft,baseRefName,headRefName,headRefOid,files,comments,url
```

1. `state !== "OPEN"` → 直接停止，不评论。
2. 自动触发且 `isDraft === true` → 直接停止，不评论。
3. **幂等与增量复审**：检查 `comments` 中是否已有本 bot 的历史审查评论：
   - 若已审过同一个 `headRefOid` 且非人工手动 `@` → 跳过，不重复刷屏。
   - 若已有上一轮打回评论且出现了新 commit（或人工手动 `@`）→ 进入**增量复审**：先逐条核对上一轮所有阻断项是否真正修掉，再审新增改动。

### 第 2 步：读取完整上下文（不只看 diff hunk）

1. 拉取完整 diff：`gh pr diff <PR_NUMBER> --repo superzcj/react-native-debug-toolkit`。
2. 读取「仓库配置」列出的所有必读规范与 `docs/review-pitfalls.md`。
3. 拉取 PR head 到隔离临时 worktree（绝不动用户主工作区），并**阅读被改文件的完整上下文与关键调用方**，防止只看 diff 片段造成误报或漏掉状态竞态：

```sh
git -C /Users/zcj/Documents/RNProject/react-native-debug-toolkit fetch origin pull/<PR_NUMBER>/head:refs/remotes/origin/pr-<PR_NUMBER>
WT_DIR="$(mktemp -d /tmp/review-toolkit-pr-<PR_NUMBER>-XXXXXX)"
git -C /Users/zcj/Documents/RNProject/react-native-debug-toolkit worktree add --detach "$WT_DIR" "refs/remotes/origin/pr-<PR_NUMBER>"
```

### 第 3 步：在临时 worktree 独立跑验证命令

在 `"$WT_DIR"` 中按改动范围实际运行验证命令（不轻信 PR 描述里的“已通过”），记录**完整命令、退出码与关键输出**。审查结束前务必清理：

```sh
git -C /Users/zcj/Documents/RNProject/react-native-debug-toolkit worktree remove --force "$WT_DIR"
```

### 第 4 步：按 Anthropic 官方底座执行四维专精审查 + 坑清单核对

依次严格读取并执行同目录 `references/` 原文基准（上游示例日志函数名替换为本仓实际日志规范）：

1. **`references/code-reviewer.md`（必跑）**：检查逻辑 bug、边界条件（`null`/`undefined`/空集合/`0`/负数/越界/重入/乱序异步/Hub 断连超时/协议双端一致）、状态一致性与 `AGENTS.md` / `CONTEXT.md` 规范合规；每条按 **0–100 置信度**打分。
2. **`references/silent-failure-hunter.md`（涉及错误处理、异步、网络、Hub 传输、兜底逻辑时必跑）**：排查空 `catch`、过宽 `catch`、未记录日志的降级/early-return、把失败伪装成成功的静默吞错。
3. **`references/pr-test-analyzer.md`（必跑，输出 `Test-Gap 清单`）**：按行为覆盖率（非行覆盖率）核查边界输入、状态转移、异常与降级路径、修 bug 回归锁死及测试诚信（无删用例/放宽断言/`sleep` 兜底），逐条按 **1–10 重要度**评级（8–10 为必须补齐的阻断缺口）。
4. **`references/type-design-analyzer.md`（新增/修改状态机、领域类型、配置结构或协议形状时必跑）**：核查不变量是否收紧、是否存在可表示的非法状态或双端契约漂移。
5. **坑清单逐条核对**：对照 `docs/review-pitfalls.md` 所有条目，命中即引用编号（`P-XXX`）。

### 第 5 步：二次反证核实 + 误报过滤（防乱打回）

对第 4 步产出的每一条候选问题，回到源码与调用方做**二次独立反证核实**，并剔除以下误报（源自 Anthropic `code-review`）：
- 未改动的存量代码问题（非本 PR 引入）
- 看起来可疑但外层/类型系统已实际兜底的正确代码
- `typecheck` / `lint` 已自动拦截的语法或风格项（直接归入实测命令失败，不重复写主观意见）
- 无实际触发路径的纯理论假设或资深工程师不会拦的吹毛求疵
- 代码中已有明确注释/豁免说明的已知权衡

**分级裁决门槛**：
- **阻断项（触发「打回」）**：满足任一即阻断——① 二次核实后置信度 **≥ 80** 的 bug / 边界漏洞 / 状态机缺陷 / 静默失败 / 仓库硬规则违背；② `pr-test-analyzer` 评 **8–10 分**的关键 test-gap；③ 命中 `docs/review-pitfalls.md` 未处理；④ 必跑验证命令失败且属本 PR 引入。
- **非阻断建议**：置信度 70–79 或 test-gap 5–7 分，最多列 3 条，不触发打回。
- **直接丢弃**：置信度 < 70 或未通过二次核实的问题，**禁止写入评论**。

### 第 6 步：发布评论（绝不 Approve）

用 `gh pr comment <PR_NUMBER> --repo superzcj/react-native-debug-toolkit --body-file <file>` 发到 PR 评论，并在本次对话返回相同内容。代码引用尽量带 `文件:行号`（或完整 SHA 链接）。

---

## 固定输出格式

```markdown
## 审核结论：通过 / 打回

- **PR**：#<num>（`superzcj/react-native-debug-toolkit`，head: `<full-or-short-sha>`）
- **复审状态**：首审 / 复审（上一轮阻断项已核对：<状态>）
- **阻断项（打回原因，置信度 ≥ 80 / Test-Gap 8–10）**：
  - `[置信度 92][code-reviewer]` `path/to/file.ts:L10-L25` — <现象 → 触发路径 → 实际后果 → 修复建议>（无则写“无”）
- **非阻断建议（最多 3 条）**：
  - <无则写“无”>
- **Test-Gap 清单（参考 `pr-test-analyzer`）**：
  - [x]/[ ] 边界输入（评分 X/10）：<具体说明>
  - [x]/[ ] 状态转移（评分 X/10）：<具体说明>
  - [x]/[ ] 异常与降级（评分 X/10）：<具体说明>
  - [x]/[ ] 回归用例（评分 X/10）：<具体说明>
  - [x]/[ ] 测试诚信（无删用例/放宽断言/`sleep`）：<具体说明>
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
2. 基于 `origin/main` 开临时 worktree 与新分支 `docs/pitfall-<简短英文slug>`，**仅修改 `docs/review-pitfalls.md`**，绝不改动任何业务代码。
3. 按坑清单模板追加 1 条（编号递增）。
4. 提交并推分支，用 `gh pr create --base main --title "docs(review): 补充坑清单 P-XXX <简述>"` 提 PR，随后清理临时 worktree。
