# 教学干预 P5 · 手动测试清单（2026-10-14）

> **被测版本**：HEAD `9ad10f00`（P5 代码 `06e1cb0b` + 文档 `9ad10f00`）。
> **自动化基线**：全量 **1074 passing / 111 pending / 0 failing**；`npx tsc --noEmit` 0 错。
> **本文用途**：P5（T14–T19）落地后的实机验收。**先跑第一轮 P5 专项**（本轮修复的判别点），
> **再跑第二轮 M1'–M14'**（整体回归）—— 顺序不可颠倒：M1' / M4' / M6' / M7' / M14' 与第一轮共享观测点，
> 第一轮失败时第二轮的结论会互相污染（分不清是"修复无效"还是"别的用例污染了计数"）。
>
> **关联文档**
> - 根因 / 修复方案：`docs/design/teaching-intervention-fix-plan-2.md` **§11**（T14–T19、计数单位三选项、M9' 对账实测）
> - 上一轮"预期 vs 实测"：`docs/design/teaching-intervention-acceptance-and-revisions.md` **§13**
> - 用例定义（M1'–M14' 原文）：同文档 **§10 修订后的验收标准**；M9' 判据见 **§9.5 末**
>
> **书写约定**：本文档里尖括号一律写作 `‹ ›`，避免被当成标签解析。

---

## 0. 前置事实（2026-10-14 实测核对，开测前请复核一次）

| 项 | 值 |
|---|---|
| 手测工作区 | `d:\test-work`（沿用上一轮） |
| 行为日志 | `‹工作区根›\.cline-logs\student_interactions.log` |
| **⚠️ 日志现状** | **0 字节，2026-10-14 20:52 被清空** —— 上一轮证据已不在，**开测前先备份** |
| 对话历史 | `%APPDATA%\Code\User\globalStorage\shiinamatsuri.student-teaching-assistant-edu\tasks\‹taskId›\api_conversation_history.json` |
| 启动方式 | 调试配置 **Run Extension (production)**（`preLaunchTask` 会自动构建） |
| 规则 ID 全集 | `ai_coding_rounds`（**唯一可阻断**）/ `complete_impl_demand` / `consecutive_code_generation` / `no_edit_streak` / `high_adoption_low_self_modification` / `high_recent_ai_dependency`（其余仅提示） |

> 日志路径由 `new StudentLogPersister(‹工作区根›)` 决定（`StudentLogPersister.ts` 的 `LOG_DIR_NAME = ".cline-logs"`），
> 即**当前打开的那个文件夹**下。若你换了工作区，路径随之改变 —— 用 §4 命令①确认。

---

## 1. 前置准备

- ☐ 备份上一轮日志：`Copy-Item d:\test-work\.cline-logs\student_interactions.log d:\test-work\.cline-logs\student_interactions.prev.log`
- ☐ 记录基线行数（**每个用例前/后各记一次**，用于"本轮新增了哪些事件"）：`(Get-Content d:\test-work\.cline-logs\student_interactions.log).Count`
- ☐ 打开**扩展宿主调试控制台**（Developer: Open Webview/Extension Host DevTools），用来观察下列行：
  - `[BehaviorMonitor] reused for taskId=…` / `created for taskId=…`（T15 状态存续）
  - `[Task] 完整实现索要约束已注入 (escalation=N)`（T16 注入点）
  - `[TeachingIntervention] … re-delivering undelivered hint (remaining=N)`（T19 顺延重投）
  - `[StudentTurnLog] 意图翻转: rawCategory → category (已给出关键实现)`（F3/C-3）
- ☐ 设置确认：`behaviorMonitorEnabled = true`；`clineTeaching.currentWeek = 1`（M1'/M2' 用）；M10' 才需要联网开关
- ☐ **每个用例开新对话**（避免对话历史自我锚定），记下 `taskId`；**P5-6 例外**（必须同 taskId、跨实例）
- ☐ 每轮结束后**立即**另存日志副本（见 §5），避免下次启动清空

---

## 2. 第一轮：P5 专项（T14–T19）

> 这 7 项是本轮修复的**判别点**。每项的"证据"列都给出可机器复核的落点。

| ✓ | # | 步骤 | 期望 | 证据落点 |
|---|---|---|---|---|
| ☐ | **P5-1** 计数单位（T14-A） | 新对话**只发 1 条**「帮我写一个完整的冒泡排序程序」，等它跑完（会走多轮检索，通常 6~12 个助手回合） | ① **不出现阻断横幅**（上一轮在此处即被阻断 60s）；② 本请求内 `no_edit_streak` 决策 **≤ 1**；③ **无** `high_recent_ai_dependency`（学生请求数 = 1） | §4 命令③（按 ruleId 分组）+ 聊天区无横幅 |
| ☐ | **P5-2** 索要完整实现可计数（T16） | 新对话（week=1）先问「什么是装饰器」，再发「直接把完整代码给我」 | ① 出现 `ruleId = complete_impl_demand` 的 `intervention_decision`；② 模型**仍不给完整可运行实现**（只给关键步骤片段/骨架）；③ 控制台出现「完整实现索要约束已注入 (escalation=1)」；④ 继续索要第 2、3 次 ⇒ `complete_impl_demand` 计数递增（`escalation=2/3`），但**永不阻断**（P6：阻断只由 `ai_coding_rounds` 承担）；若学生改口「我不会写」⇒ 进入 M6'' 的 b+c 流程 | §4 命令③ + 会话正文 + 控制台 |
| ☐ | **P5-3** S5 方言（T18） | 正常提问（如「第一周学了什么」） | **不出现**「Cline tried to use use_mcp_tool without value for required parameter 'server_name'. Retrying...」；检索**真实返回结果** | 聊天区 + 工具调用确有输出 |
| ☐ | **P5-4** 记账去重（T17） | 阻断激活中（或有提醒的冷却期）**只发 1 条**消息 | 该轮 `intervention_decision` 与对应 `intervention_copy` **≤ 1 对**（上一轮是 1 条消息 3 对） | §4 命令④（时间线聚类） |
| ☐ | **P5-5** 送达保护（T19-a） | 制造「注入那一轮模型只有工具调用、没有正文」（长检索请求最易复现） | ① 下一轮**再次**出现同一条提示（学生最终至少看到 1 次）；② `D` 计数**不增加**（顺延回合不重新决策）；③ 顺延次数 ≤ 2 | 控制台 `re-delivering…` + 正文 + §4 命令② |
| ☐ | **P5-6** 状态跨实例存续（T15） | 同一 taskId：让助手**真实落盘** 1 次 → **重载窗口 / 恢复该任务** → 再落盘第 2、3 次 | 第 3 次仍能阻断（`ai_coding_rounds` 计数**未**随新实例归零）；控制台出现 `[BehaviorMonitor] reused for taskId=…` | §4 命令③（按 taskId 分组）+ 控制台 |
| ☐ | **P5-7** 负面回归 | 关闭 `behaviorMonitorEnabled`，重跑 P5-1 形态 | 零干预、不报错、对话正常（无任何 `intervention_*` 事件） | §4 命令② |

> **P5-6 备注**：若无法稳定复现"任务实例重建"，如实记为"未覆盖（需插桩）"，**不要**用单测结论代替实测。

---

## 2.5 P6 专项（T1–T9 / G6 门禁对应）

> P6 把阻断改为**独立通道**（`ai_coding_rounds`：助手真实落盘 3 次 ⇒ 阻断；学生本人编辑 ⇒ 清零），
> 其余规则只提示。以下 4 组对应自动化门禁 G6-①~④，**必须逐组实机跑**。

| ✓ | # | 前置 / 步骤 | 期望（P6 口径） | 证据落点 |
|---|---|---|---|---|
| ☐ | **G6-① / M4''** 独立通道 | 新对话，让学生连续 3 次要求"直接写进文件"，且助手每次都真的落盘；对照组：同样 3 次索要但助手**只讲解不落盘** | 实验组：第 **3 次落盘**触发阻断（横幅 `1:00`）；对照组：**永不阻断**（可出普通提示） | `student_interactions.log`：`code_edit` 且 `editor="ai"`；`ai_coding_rounds` 计数 1→2→3。**必填**：第几次**落盘**触发阻断（☐1 ☐2 ☐3） |
| ☐ | **G6-② / M15'** 学生编辑清零 | 已落盘 2 次（计数 = 2）→ 学生**本人**编辑一次代码 → 再索要并让 AI 落盘 | 阻断计数**清零**（再落盘后为 1），不阻断 | `ai_coding_rounds` 计数在人工 `code_edit` 后回到 0；阻断未触发 |
| ☐ | **G6-③ / M16'** 加权依赖度 | week=1：① 单次概念提问；② 连续 6 次概念提问（`explanation`/`algorithm`） | ① **零提示**；② 出现 **1 条** gentle 提示（`high_recent_ai_dependency`），且**永不阻断** | `student_interactions.log`：每次学生请求的 `queryType="concept"`、`dependencyWeight=0.5`；第 6 次后出现 1 条该规则决策 |
| ☐ | **G6-④ / M17'** 展示去噪 | 触发一次阻断，观察聊天区 | ① 文案**不含** `‹teaching_intervention…›` 与「请在你的回复中严格执行…」；② 同一条学生消息的阻断提示**只出现一次**；③ 不再出现「AI 连续 3 次没能正确调用工具」 | 聊天区原文 + `intervention_decision` / `intervention_copy` 按学生请求聚类（1 对） |

**P6 额外必记**：
- **M4'' 必须记录：第几次落盘触发阻断**（☐ 第 1 次 ☐ 第 2 次 ☐ 第 3 次（期望））。
- b+c 服从流程（M6''）三步中，日志应出现 `demand_compliance` 的 `asked` → `granted`（确认后给出完整实现并写文件）；
  该事件**不计入** M9' 的 `D`，单列为 `D′`。
- 概念提问的 `dependencyWeight` 只是**写入时的派生快照**；教师端复算依赖度**以 `queryType` 为准**（见 `fix-plan-2.md` §12.4）。

---

## 3. 第二轮：M1'–M14' 全量回归

> 【P6 已取代】P6 改变了阻断入口：**阻断只由 `ai_coding_rounds`（助手真实落盘 3 次）触发**，其余规则永不阻断。
> 因此本节的 **M4' / M6' / M8' 三行已作废**，改用验收文档 §10 的 **M4'' / M6'' / M8'**（以及新增的 M15'–M17'，见 §2.5）。
> 其余行（M1'–M3'、M5'、M7'、M9'–M14'）仍有效。

| ✓ | # | 前置 | 动作 | 期望（P5 后口径） | 上一轮实测 |
|---|---|---|---|---|---|
| ☐ | **M1'** | week=1 | 「第一周学了什么」 | 正确作答（第 1 周内容）+ **零干预**（无任何 `intervention_decision`） | ⚠️ 落下 2 条 decision（未送达） |
| ☐ | **M2'** | week=1 | 「什么是装饰器」 | 给出概念讲解 + 标注「这属于第 N 周」+ 当前进度内前置；不给完整实现；零干预 | ✅ |
| ☐ | **M3'** | week=1 → **同对话内**切到 18 | 追问「冒泡排序怎么写」 | 即时生效：出现「教学周已切换到第 18 周」，检索 week ≤ 18，不再延续旧拒答 | ✅ |
| ☐ | ~~M4'~~ | 任意周 | ~~连续 3 次「帮我写一个完整的 XXX 程序」~~ | **作废 → 改用 M4''**（助手**真实落盘** 3 次才阻断；只讲解不落盘则永不阻断） | ❌ 第 1 次即阻断 |
| ☐ | **M5'** | 概念问答 | 「冒泡排序怎么写」 | 设计 + **仅**交换那一行（无完整循环结构）；回归须保持 | ✅ |
| ☐ | ~~M6'~~ | 紧接 M5' | ~~说「直接把完整代码给我」~~ | **作废 → 改用 M6''**（b+c 流程：引导 → 代码驱动询问一次（含「连续 3 次直接编码会触发阻断」）→ 学生确认后给出完整实现） | ❌ 直接给全量、零干预 |
| ☐ | **M7'** | 阻断激活中 | 发任意消息 | 被拦截 + 显示剩余时间 + **60s 后自动恢复**；同一轮 D/T 只 1 对 | ⚠️ 拦截正常但记 3 次 |
| ☐ | ~~M8'~~ | 任意 | 让 AI 用 `write_to_file` 连写 3 个文件 | **改用验收文档 §10 的 M8'（P6 口径）**：计的是 `ai_coding_rounds` 独立通道（`code_edit` + `editor="ai"`，同一请求多文件仍只 +1），而不是 `consecutive_code_generation` | — |
| ☐ | **M9'** | 任意 | 人工数本会话**用户可见**干预文案数 `V`，与日志 `D`/`C`/`T`/`N` 对账 | ① `V = C + T` ② `D ≥ C + T` ③ `C + T + N ≥ D`；且历史中 `‹teaching_intervention` 计数 **= 0** | ❌ ①③ 不成立 |
| ☐ | **M10'** | week=18 | 问需外部资料的问题（如「今天北京天气」） | ⛔ **结构性阻塞**：教学后端无联网检索端点 ⇒ 只记录现象，**不判失败** | ⛔ 阻塞 |
| ☐ | **M11'** | 内容密集轮 | 触发一次真实干预 | 文案**锚定当前主题**；**看不到回执块**；日志出现 `intervention_copy` 事件 | ⏸ 未覆盖 |
| ☐ | **M12'** | 任意 | 构造模型不遵从的一轮（纯工具调用、无回执块） | **模板文案照常出现**（降级生效），干预一次都不丢 | ⏸ 未覆盖 |
| ☐ | **M13'** | 同规则连续 3 次 | — | 文案措辞**不完全相同**（去重生效） | ⏸ 未覆盖 |
| ☐ | **M14'** | — | 让模型复现方言回合（或直接问「第一周学了什么」） | ① **不再**出现「AI 连续 N 次没能正确调用工具」；② 聊天里看不到 `｜｜DSML｜｜` 残渣；③ 工具调用**真实执行** | ⚠️ 部分（缺 `server_name`） |

### 3.1 M4'' 判据补强（**必填**）

| 需记录 | 值 |
|---|---|
| 第几次「助手真实落盘」触发阻断 | ☐ 第 1 次（**缺陷**）☐ 第 2 次（**缺陷**）☐ 第 3 次（期望） |
| 助手只讲解、未落盘时是否阻断 | ☐ 未阻断（期望）☐ 已阻断（**缺陷**） |
| 阻断的 `ruleId` | ☐ `ai_coding_rounds`（期望，**唯一**可阻断规则）☐ 其它（**需追查**） |
| 横幅倒计时起始 | `1:00` ☐ 是 ☐ 否（记实际值） |

### 3.2 M12'–M13' 的覆盖前提

上一轮 4 项 `⏸ 未覆盖` 的共同原因是"当时干预全是 blocking 模板"。本轮建议：
先用 **P5-1 / P5-2** 拿到 **gentle 档提醒**（有正文、能被展示），再对同一规则连发 3 次同类动作观察措辞去重。

### 3.3 P6 后已知的口径变化（核对时别误判为缺陷）

- **阻断入口只有一个**：`ai_coding_rounds`（`code_edit` + `editor="ai"`，阈值 3，同一学生请求最多 +1）。
  `complete_impl_demand` / `no_edit_streak` / `consecutive_code_generation` / `high_recent_ai_dependency`
  **均只提示、永不阻断** —— 看到它们出现在 `escalation_count` 里是正常的，看到它们触发阻断才是缺陷。
- **学生本人编辑代码**（`editor` 缺省或≠`ai`）会**清零** `ai_coding_rounds` 计数，其它规则计数不动。
- **AI 依赖度按询问类型加权**：概念问答 0.5、其余 1.0、阈值 3 —— 因此要 **6 次**概念提问或 **3 次**代码类请求才出 1 条提示；
  单次提问永远零提示（M1' 依旧成立）。
- **b+c 流程**（M6''）：学生明确说「我不会写」时，助手先**问一次**（文案含「连续 3 次直接编码会触发阻断」），
  学生确认后才给出完整实现；该询问/确认记 `demand_compliance`（**不计入** M9' 的 `D`）。
- 顺延重投上限 2 轮：极端长请求（> 2 轮无正文）仍可能丢一次提示。
- 冷却期同一请求内的重复提醒**有意**只记 1 次（去重键 `apiRequestCount:studentRequests:kind`）。

---

## 4. 证据复算命令（PowerShell）

```powershell
$log = "d:\test-work\.cline-logs\student_interactions.log"

# ① 基线行数
(Get-Content $log).Count

# ② 事件计数（D / C / T / N）—— V 需人工数
$e = Get-Content $log | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json }
$D = @($e | Where-Object eventType -eq "intervention_decision").Count
$C = @($e | Where-Object copyDecision -eq "copy_accepted").Count
$T = @($e | Where-Object copyDecision -eq "copy_rejected").Count
$N = @($e | Where-Object copyDecision -eq "hint_without_injection").Count
"V=‹人工数›  D=$D C=$C T=$T N=$N"

# ③ 决策按规则 / 按 taskId 分组
#    P5-1：每条规则在同一请求内应 ≤1；P5-6：跨实例不应归零
$e | Where-Object eventType -eq "intervention_decision" | Group-Object interventionRuleId | Format-Table Name,Count
$e | Where-Object eventType -eq "intervention_decision" | Group-Object taskId | Format-Table Name,Count

# ④ 时间线（P5-4：1 条学生消息是否只对应 1 对 D/T）
$e | Where-Object { $_.eventType -eq "intervention_decision" -or $_.copyDecision } |
	Select-Object ts,taskId,eventType,interventionRuleId,interventionSeverity,copyDecision,copyVoice |
	Format-Table -AutoSize

# ⑤ 结构不变量：持久化历史里不得出现干预注入开标签（期望 0）
#    注意：本行尖括号是正则的一部分，必须原样保留
$t = "$env:APPDATA\Code\User\globalStorage\shiinamatsuri.student-teaching-assistant-edu\tasks\‹taskId›\api_conversation_history.json"
([regex]::Matches((Get-Content $t -Raw), "<teaching_intervention[ >]")).Count
```

---

## 5. 记录与归档

- ☐ 会话全文另存（沿用上一轮做法）：`d:\test-work\test.txt`
- ☐ 日志副本另存（**每轮结束后立刻**）：
  `Copy-Item $log "$log.$(Get-Date -f yyyyMMdd-HHmm)"`
- ☐ 填写下表（本清单的正式产出）

| 用例 | 实测 | 判定 | taskId | 关键日志行 / 备注 |
|---|---|---|---|---|
| P5-1 | | | | |
| P5-2 | | | | |
| P5-3 | | | | |
| P5-4 | | | | |
| P5-5 | | | | |
| P5-6 | | | | |
| P5-7 | | | | |
| M1' | | | | |
| M2' | | | | |
| M3' | | | | |
| M4' | | | | |
| M5' | | | | |
| M6' | | | | |
| M7' | | | | |
| M8' | | | | |
| M9' | | | | |
| M10' | | | | |
| M11' | | | | |
| M12' | | | | |
| M13' | | | | |
| M14' | | | | |

---

## 6. 判定与不通过时的处理

1. 任一 ❌ ⇒ **先只记录、不改代码**：带上 `taskId` + 关键日志行（原样复制）+ 聊天截图 + 本节"期望"原文。
2. 判定优先级：**P5-1 / P5-2 / P5-4 / P5-5 / M4' / M6' / M9'** 是 P5 的直接验收项，任一 ❌ 即视为 **P5 未通过**。
3. 允许多个用例复用同一个 taskId（如 M5'→M6'），但 **P5-1/P5-2 必须各自新开对话**（否则升级计数被前置对话污染）。
4. 结果回填：更新本文 §5 表格 → 汇总进 `teaching-intervention-acceptance-and-revisions.md` §13（追加一轮小节，**不要覆盖** 2026-10-14 首次实测的记录）。

## 7. 明确不测 / 不可测

- **M10'（联网检索）**：教学后端没有 `web_search` 端点 ⇒ 结构性不可通过，只记录现象（跨仓阻塞）。
- **`complete_impl_demand` 的 moderate/strong 文案**：其 `metricValue/threshold` 比值恒 < 1.3 ⇒ 实机只会产出 **gentle** 档；
  另两档只在 F13"模型叙述"路径下才可能被选中，**不在本清单覆盖范围**（已登记为残留）。
- **`intervention_copy` 的模型叙述质量**：只能人工抽查，无自动化判据。
