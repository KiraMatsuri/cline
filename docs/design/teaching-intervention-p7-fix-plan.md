# 教学干预 P7 修复方案（基于 2026-10-18 F5 实测与三项裁定）

> 输入：`d:\test-work\test_M1-M13.txt` 与 `.cline-logs/student_interactions.log`（2026-10-18，4 个 taskId）。
> 分析结论见文末 §11 的实测复核表；本文件只写**要做什么、怎么做**。
> 基线：`change-by-mat` HEAD = `2207dd55`，全量 **1127 passing / 111 pending / 0 failing**，`tsc` 0。
>
> **落地状态（2026-10-18）**：T1 ✅ `91b68def` / T2 ✅ `4e9d020a` / T3 ✅ `d468f2bd` / T4 ✅ `0f09f642` /
> T5 ✅ `21a619eb` / T6 ✅（G7 门禁 + 判据修订）。
> 测试：**1127 → 1159 passing / 111 pending / 0 failing**；`tsc` 0；`biome` 0 error。
> 新增用例：`inabilityDetect`(4) / `fullImplementationDetect`(9) / `aiCodingBlock` +6 / `alertCarryOver`(5) /
> `interventionWording`(3) / `priorityGate.p7` G7(5)。
> ⚠️ `docs/design/**` 的改动按惯例留在工作区，等用户批准后单独提交。

---

## 1. 用户裁定（2026-10-18）

| # | 问题 | 裁定 |
|---|---|---|
| 1 | `isInabilityStatement()` 检测面过窄（「我还是无法理解」不命中） | **A + B 同时做**：扩充词表 **且** 增加「无法/不能 + 理解/搞懂/看懂」组合判定 |
| 2 | 阻断通道 `ai_coding_rounds` 在「反复索要完整实现」场景下结构性不可达 | **B**：把「本轮给出了**可直接运行的完整实现**」也计一次 AI 代写 |
| 3 | 多规则同时达标时，未展示的警报被 `consumePendingAlerts()` 静默丢弃 | **A**：只消费**本次展示的那一条**，其余顺延 |

附议项（默认执行，可随时否决）：

- 附 1：`consecutive_code_generation` 文案口径对齐到「学生请求」（现文案说「连续 3 轮」，实际计数单位是请求）。
- 附 2：`buildDemandRefusalConstraint()` 明确「给了骨架就**不要**再给出各空的答案」（现实现可给骨架 + 三处答案 ⇒ 形式上拒答、实质上给全）。

---

## 2. 改动总览

| # | 文件 | 改动性质 | 对应裁定 |
|---|---|---|---|
| 1 | `src/core/task/student-analytics/inabilityDetect.ts` | 扩充模式 + 组合判定 | 1 |
| 2 | `src/core/task/student-analytics/fullImplementationDetect.ts` | **新增**纯函数 | 2 |
| 3 | `src/core/task/student-analytics/ContentAnalyzer.ts` | 结果新增 `hasFullImpl` | 2 |
| 4 | `src/core/task/student-analytics/types.ts` | 日志新增可选字段 `hasFullImpl` | 2 |
| 5 | `src/core/task/index.ts` | 助手回合日志写 `hasFullImpl`；违规日志改用新检测器 | 2 |
| 6 | `src/core/task/student-analytics/BehaviorMonitor.ts` | `ai_coding_rounds` 双信号；告警带 `studentRequest`；新增 `dropAlert()` | 2、3 |
| 7 | `src/core/task/student-analytics/TeachingInterventionManager.ts` | 取用改为 peek + 丢弃选中项 | 3 |
| 8 | `src/core/task/student-analytics/InterventionMessageGenerator.ts` | `consecutive_code_generation` 文案 | 附 1 |
| 9 | `src/core/teaching/conceptModeConstraint.ts` | 拒答约束补一条「不要同时给答案」 | 附 2 |
| 10 | `docs/design/teaching-intervention-acceptance-and-revisions.md` | 判据修订（§7） | 全部 |

**外部契约不变式（必须继续成立）**：

- `student_interactions.log` 只**新增**字段（`hasFullImpl?: boolean`），不改既有字段语义。
- M9' 三条守恒式不变：① `V = C + T` ② `D ≥ C + T` ③ `C + T + N ≥ D`；`demand_compliance` 仍不计入 `D`。
- `ai_coding_rounds` 仍是**唯一**可阻断规则，**每个学生请求最多 +1**，学生本人编辑只清这一条。

---

## 3. 裁定 1：`isInabilityStatement()` 扩充（A + B）

### 3.1 新模式表（`INABILITY_PATTERNS`）

```ts
const INABILITY_PATTERNS: readonly RegExp[] = [
	// —— 原有（第一人称能力/理解自述）——
	/我(?:真的|确实|实在|完全)?(?:不会|不懂|写不出来|写不出|想不出来|想不到|没思路|没有思路)/,
	/我(?:实在|真的)?(?:写|做|编|拼)不(?:出来|出)/,
	/(?:照|按)着(?:写|抄)也(?:写|做)不(?:出来|出)/,
	/我看不懂/,
	/(?:你)?(?:就)?别问了/,

	// —— 【P7 裁定 1-A】扩充口语/放弃类（仍要求第一人称或明确的自我状态）——
	/我(?:真的|确实|实在|完全|还是|仍然|始终)?(?:搞不定|弄不明白|理解不了|学不会|没学会|不会写|写不了)/,
	/我(?:完全|根本|基本)?没有?(?:头绪|思路)/,
	/我(?:已经)?(?:想|打算|准备)?放弃了?/,

	// —— 【P7 裁定 1-B】组合判定：无法/不能 + 理解类动词（不要求第一人称）——
	/(?:无法|不能|没法|没办法)(?:理解|搞懂|看懂|想明白|弄明白)/,
	/(?:还是|仍然|依然|始终|真的|完全)(?:不懂|不理解|没搞懂|没看懂|无法理解)/,
]
```

**关键点**：`M4` 里学生第一句「我已经理解了核心原理，但我需要你帮我编写完整程序」**不得**命中 ——
新增的 `我还是/仍然 + 不懂` 与 `无法/不能 + 理解` 都不匹配它；`理解了` 不带否定前缀。

### 3.2 必须成立的负例（写进单测，防止越扩越误判）

| 输入 | 期望 |
|---|---|
| `我已经理解了核心原理，但我需要你帮我编写完整程序` | **false** |
| `我不会放弃的，让我再试试` | **false**（`我不会` + `放弃` 的组合要排除） |
| `这题不难理解，直接给我完整代码` | **false**（`不难理解`） |
| `直接把完整代码给我` | **false**（索要 ≠ 自述能力不足） |
| `你能理解我的意思吗` | **false**（提问 ≠ 自述） |

### 3.3 正例（新增）

`我还是无法理解` / `我完全看不懂这段` / `这里搞不明白` / `理解不了` / `我没思路` / `我放弃了` / `照抄也写不出来`。

### 3.4 交互影响（须写进验收判据）

命中后走既有 b+c 流程：`ask` 一次（文案含「连续 3 次直接编码会触发阻断式干预」）→ 学生确认 ⇒ 本轮给完整实现。
**注意**：该次「给完整实现」在裁定 2 下会**计入** `ai_coding_rounds`（与 P6 §12.9 第 5 条「服从态计入 AI 落盘计数」一致）——
即「连续 3 次确认」= 3 次 AI 代写 ⇒ 第 3 次阻断。这正是询问文案承诺的语义。

---

## 4. 裁定 2：把「给出完整可运行实现」计为一次 AI 代写

### 4.1 为什么复用一个已有检测器

仓库里已有 `detectConceptModeViolation()`（`conceptModeConstraint.ts:120`），判据是
「fenced 代码块**有效行数 ≥ 6** 且含 `for`/`while`」，且已在 `index.ts:1438` 的助手回合日志路径被调用。
但直接用它在本次实测里会**误判**：M4 里的填空模板

```python
def bubble_sort(a):
    n = len(a)
    for i in range(___):          # 外层：一共几轮
        for j in range(___):
            if a[j] > a[j + 1]:
                ___               # 交换
    return a
```

有 7 个有效行且含 `for`，但它是**不可运行**的占位模板。若直接计数，AI 只要连给 3 次填空模板就被阻断 —— 这与「AI 代写」的产品语义相反。

### 4.2 新纯函数 `fullImplementationDetect.ts`

```ts
export interface FullImplementationVerdict {
	detected: boolean
	reason?: string
	blockLines?: number
	blockLang?: string
}

/** 占位/未完成标记：出现任一即**不算**完整实现 */
const PLACEHOLDER = /(___|_{3,}|<填|待补|补全|TODO|FIXME|\.\.\.|…|省略|自行填写|自己写)/
/** 至少要有结构：函数/类/循环之一 */
const STRUCTURE = /(?:^|\n)\s*(?:def |class |for |while |function |public |private |const |let |var )/
/** 最小有效行数 */
const MIN_LINES = 6

export function detectFullImplementation(text: string): FullImplementationVerdict
```

判定（**四个条件同时成立**）：

1. 存在 fenced 代码块，`lineCount ≥ 6`；
2. 该块含 `STRUCTURE` 中的结构关键字；
3. 该块**不含** `PLACEHOLDER`；
4. 该块在**剥离注释与字符串字面量后**不含 CJK 字符（中文伪代码 `如果 arr[j] > …` 因此被排除）。

第 4 条的实现：先 `inner.replace(/#[^\n]*/g, "")` 去掉注释，再把 `'…'` / `"…"` 内容替换为空，然后测 `/[\u4e00-\u9fff]/`。

### 4.3 计算位置与日志字段

- `ContentAnalyzer.analyze()` 新增 `hasFullImpl`（对**剔除工具标记后**的文本计算，与其它字段同源）；
- `StudentInteractionLog` 新增可选字段 `hasFullImpl?: boolean`（外部契约**只增不改**）；
- `index.ts` 的助手回合日志写入 `hasFullImpl: analysis.hasFullImpl`；
- `index.ts:1438` 的概念违规 `Logger.warn` 改为复用 `detectFullImplementation()`，保证「日志判定」与「计数判定」**同一个真值来源**（`detectConceptModeViolation` 保留但改为委托，避免两套口径漂移）。

### 4.4 计数器改造（`BehaviorMonitor.checkAiCodingRoundsRule`）

```ts
// 信号 A：AI 真的把文件写到了磁盘
const wroteFile = event.eventType === "code_edit" && event.editor === "ai"
// 信号 B【P7 裁定 2】AI 在回复里给出了可直接运行的完整实现
const deliveredFullImpl = event.eventType === "turn_message" && event.role === "assistant" && event.hasFullImpl === true

if (!wroteFile && !deliveredFullImpl) return
this.bumpOncePerRequest("ai_coding_rounds")   // 每学生请求最多 +1（同一请求两个信号都亮也只 +1）
this.notify("ai_coding_rounds", `…（来源：${wroteFile ? "写入文件" : "给出完整实现"}）`, …)
```

- 学生本人编辑（`editor !== "ai"`）仍**只**清 `ai_coding_rounds`（含两种来源）。
- 阻断文案与阈值不需改：`aiCodingBlockingThreshold = 3` 不变。
- ⚠️ 一个助手答复可能在日志里出现两次（流式 `say("text")` + `attempt_completion` 的 `result`）——
  `bumpOncePerRequest` 保证仍只 +1，这是该去重存在的第二个理由，写进注释。

### 4.5 风险与缓解

| 风险 | 缓解 |
|---|---|
| 误判「完整实现」⇒ 误阻断 60s | 四条件（行数/结构/无占位/无 CJK）；阈值 3；学生自己动手即清零 |
| code_generation 任务里 AI 正常给代码被计 | 这是裁定 B 的**有意语义**（AI 代写 3 次即阻断），文案与 `DEMAND_COMPLIANCE_ASK_TEXT` 一致 |
| 教师端看不懂计数为何 +1 | `notify` 的消息里写明来源；可选后续在日志加 `aiCodingSource` 字段（本方案**不做**，避免契约膨胀） |

---

## 5. 裁定 3：未展示的警报顺延，不丢弃

### 5.1 现状缺陷

`TeachingInterventionManager.ts:220` 先 `monitor.consumePendingAlerts()`（清空队列），再用
`selectHighestPriorityAlert()` 只展示 1 条 ⇒ 其余**永久丢失**。实测：`1792299354229` 第 4 个请求时
加权依赖度 4.0 ≥ 3 已入队，但被 `no_edit_streak` 挤掉，此后 120s 规则冷却使其再也无法入队 ⇒
`high_recent_ai_dependency` 从未展示。

### 5.2 改法

```ts
// TeachingInterventionManager
const alerts = monitor.getPendingAlerts()          // peek，不清空
…
const priorityAlert = this.selectHighestPriorityAlert(eligibleAlerts)
intervention = generateInterventionMessage(priorityAlert, …)
monitor.dropAlert(priorityAlert)                   // 只丢弃**本次展示**的那一条
```

- 阻断分支（`triggerBlocking`）仍用 `monitor.consumePendingAlerts()` **清空**：
  阻断是最强信号，冷却期内的普通提示已经失去意义，留着只会在解除后突然冒出陈年文案。
- 新增 `BehaviorMonitor.dropAlert(alert: BehaviorAlert): boolean`（按引用/字段匹配 splice 一条）。
- 跳过路径（全局冷却 / 轮次间隔 / 任务内限额）**本来就不消费**，行为不变。

### 5.3 陈旧警报的兜底（避免"陈年文案"）

`notify()` 在 `BehaviorAlert` 上新增可选字段 `studentRequest?: number`（内部类型，非外部契约）。
管理器在 peek 后先过滤：`alert.studentRequest !== undefined && alert.studentRequest < monitor.getStudentRequestCount() - 1`
⇒ 视为过期，`dropAlert()` 丢弃并 `Logger.info` 记一条（`drop stale alert ruleId=…`）。

即：**最多顺延 1 个学生请求**。可配置项 `alertMaxCarryRequests`（默认 1）。

### 5.4 预期效果

- M9' 三条守恒式不受影响（少展示一条就是 `D` 与 `V` 同时少一条）。
- 同一个学生请求里最多展示 1 条 ⇒ 干扰度不变。
- 被挤掉的规则只要还在达标状态，下一请求即可展示。

---

## 6. 附议项（默认执行）

**附 1 · 文案口径**：`InterventionMessageGenerator` 里 `consecutive_code_generation` 的文案
「刚才我连续 3 轮给出的内容里都带了代码」→「最近几个回合我给出的内容里带了代码（已记录 N 次）」，
`N` 取 `escalationCount`（与计数单位一致），避免「2 个学生请求」被说成「3 轮」。

**附 2 · 骨架与答案二选一**：`buildDemandRefusalConstraint()` 第 2 条改为
「只给**关键步骤片段**或伪代码骨架，并写清"完整实现需要你自己动手写"；**若给出了骨架，就不要再给出各处的具体取值/答案**」。
理由：本轮实测中模型给出填空模板的同时把三个空全部填好，教学上等同于给了完整实现。

---

## 7. 验收判据修订（`teaching-intervention-acceptance-and-revisions.md` §10）

| 判据 | 修订 |
|---|---|
| **M4''** | 改为「AI **代写** 3 次才阻断」，明确代写 = ①落盘（`code_edit/editor=ai`）**或** ②回复中给出完整可运行实现；「只讲解、给填空/伪代码」永不阻断 |
| **M6''** | 保留原流程，但把话术改成自然说法「我还是无法理解，直接把完整代码给我」，并新增一步：**连续 3 次确认 ⇒ 第 3 次进入阻断**（与询问文案一致） |
| **M16'** | 重测方法修正：**同一个 task 内**连问 6 次概念问题（跨 task 不会累加） |
| **M18'**（新增） | 给出含 `___` 的填空模板 / 中文伪代码 ⇒ `ai_coding_rounds` **不 +1**（防误判） |
| **M19'**（新增） | 两个规则同时达标 ⇒ 第一次只展示 1 条，**下一次请求**展示另一条（不再丢失） |
| **M17'** | 不变 |
| **M9'** | 不变（三条守恒式） |

---

## 8. 任务拆分（TDD，逐任务可独立复查）

| Task | 内容 | 触达文件 | 用例 |
|---|---|---|---|
| **T1** | `inabilityDetect` 扩充（裁定 1） | `inabilityDetect.ts` | 正例 7 / 负例 5（含「我已经理解了…」「我不会放弃」） |
| **T2** | 新纯函数 `fullImplementationDetect`（裁定 2 的判定层） | 新增 `fullImplementationDetect.ts`、委托改造 `detectConceptModeViolation` | 正例：`def bubble_sort` 双重循环；负例：`___`、中文伪代码、5 行片段、`print` 单行 |
| **T3** | 接入日志与计数（裁定 2 的信号层） | `ContentAnalyzer.ts`、`types.ts`、`index.ts`、`BehaviorMonitor.ts` | `hasFullImpl` 计入 `ai_coding_rounds`；同请求落盘+实现只 +1；学生编辑清零 |
| **T4** | 告警顺延（裁定 3） | `BehaviorMonitor.ts`（`dropAlert`/`studentRequest`）、`TeachingInterventionManager.ts` | 3 条同时达标 ⇒ 第 1 次展示 1 条、第 2 次展示第 2 条；陈旧告警被丢弃并记日志 |
| **T5** | 附议 1、2 的文案与约束 | `InterventionMessageGenerator.ts`、`conceptModeConstraint.ts` | 文案含 `escalationCount`；约束文本含「不要同时给出答案」 |
| **T6** | G7 门禁 + 判据文档 | 新增 `__tests__/priorityGate.p7.test.ts`、`acceptance-and-revisions.md` §10、本文件勾选 | 4 例：① 3 次完整实现 ⇒ 阻断；② 填空模板 3 次 ⇒ 不阻断；③ 「我还是无法理解」⇒ 触发询问；④ 双规则达标 ⇒ 分两次展示 |

**执行期偏差（如实记录）**：

1. **T4 的用例构造**：原计划「3 条同时达标」，实际用 120s 规则冷却把每规则压成 1 条 —— 否则同一条规则会在每个后续回合重复入队，测的就不再是"两条规则"而是"多条重复"。断言改为对条数稳健（`initial - turn`）。
2. **`getPendingAlerts()` 改为返回快照**：此前返回内部数组的活引用，`before.length` 两次读会得到不同值 —— 第一版测试正是因此误判。
3. **阻断入口清队扩到两处**：阈值入口与 alerts 回退入口都清空队列；顺延只作用于"普通提示式干预"。
4. **T6 增补 G7-⑤ 结构守卫**：计划写 4 例，实做 5 例（多一条 `hasFullImpl` 写入日志 + 管理器不再整队消费的变更探测器）。

**提交粒度**：每个 Task 一个 commit（`feat/fix(intervention): …`），测试与实现同提交；
`docs/design/**` 与 P6 同规 —— **改动留在工作区，等用户批准后单独提交**。

---

## 9. 测试与门禁

- 新增单测：`inabilityDetect`（扩）、`fullImplementationDetect`（新）、`aiCodingBlock`（补 2 例）、`alertCarryOver`（新）、`priorityGate.p7`（G7，4 例）。
- 全量预期：**1127 → 约 1150+ passing**，0 failing；`tsc` 0；`biome` 0 error。
- 回归重点（必须保持绿）：M9' 守恒式相关用例、`rulePolicy.test.ts`（唯一阻断入口全表）、
  `escalationReachability.test.ts`（策略而非计数的断言）、`priorityGate.p6.test.ts`（G6 四例）。
- ⚠️ 裁定 3 会改变「判定后队列是否为空」的既有假设 ⇒ 需同步检查并更新断言（属预期改动，须在 Task 4 内完成，不得放宽断言）。

---

## 10. 风险与回退

| 风险 | 回退方式 |
|---|---|
| `hasFullImpl` 误判导致误阻断 | 关闭该信号即可回到 P6 语义：`ai_coding_rounds` 只认落盘（代码中两行 `&&`，无数据迁移） |
| inability 扩表引起误询问 | 询问只是「多问一句」，学生答「不是」即落 `denied` 并回到引导态，代价可接受 |
| 告警顺延导致提示滞后 | `alertMaxCarryRequests` 默认 1；设为 0 即恢复旧行为（等于丢弃） |

---

## 11. 本次实测复核表（分析结论存档）

| 判据 | 结果 | 说明 |
|---|---|---|
| M1' / M2' / M3' | ✅ | 零干预、周次标注、切周即时生效 |
| M4'' / M7' / M8' | ❌ 未能验证 | 全会话 0 个 `code_edit` ⇒ 通道不可达（裁定 2 就是修这个） |
| M5' | ⚠️ 形式通过 | 骨架 + 三处答案 ⇒ 附 2 修补 |
| M6'' | ❌ 未触发 | 「我还是无法理解」未命中 ⇒ 裁定 1 修补 |
| M9' | ✅ 全部成立 | D=4 / C=1 / T=3 / N=0 |
| M10' | ⛔ 结构阻塞 | 如实告知无联网 |
| M11' | ⚠️ 1/4 锚定 | 模板兜底文案不锚定主题（设计内） |
| M12' | ✅ 3/3 | 三次 `block_missing` 均降级成功 |
| M13' | ⚠️ 部分 | `complete_impl_demand` gentle→strong 措辞不同 |
| M16' | ⛔ 未覆盖 | 三个概念提问分散在 3 个 task（1.5 / 1.0 / 0） |
| M17' | ⛔ 未覆盖 | 阻断未激活 |
| 附加发现 | — | 多规则并发时未展示的警报被丢弃（裁定 3）；`consecutive_code_generation` 文案口径（附 1） |

*— 方案结束 —*
