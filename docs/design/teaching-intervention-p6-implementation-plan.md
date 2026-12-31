# P6 阻断改造为独立干预通道 + 询问类型影响 AI 依赖度 · 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把阻断式干预从"学生索要次数驱动"改为"**助手真实落盘次数**驱动"的独立通道（阈值 3、学生本人编辑清零），其余干预只提示不再阻断，并按**询问类型加权**计算 AI 依赖度（概念问答记 0.5）。

**Architecture:** 计数全部落在 `BehaviorMonitor`（唯一有状态的行为评估器）：新增规则 `ai_coding_rounds` 以 `code_edit(editor="ai")` 为信号、每个学生请求最多 +1；`rulePolicy` 反向白名单化（只有该规则可升级为阻断）；`high_recent_ai_dependency` 改为"学生请求加权和 ≥ 3"。`Task`（`src/core/task/index.ts`）只负责：注入提示词、呈现阻断/询问、记账，并新增 b+c 服从流程（学生自述写不出 → 代码驱动问一次 → 确认后给完整实现）。

**Tech Stack:** TypeScript（无框架）、mocha 10 + ts-node + chai（`npm run test:unit`）、VS Code 扩展宿主（F5 手测）、`student_interactions.log`（JSONL，外部契约）。

## Global Constraints

以下取值来自 `docs/design/teaching-intervention-fix-plan-2.md` §12（用户 2026-10-14 裁定"按默认执行"），每个 Task 的要求都隐含包含本节：

- 阻断阈值 = **3**；计数信号 = `eventType === "code_edit" && editor === "ai"`；**每个学生请求最多 +1**。
- 清零：`code_edit` 且 `editor !== "ai"`（缺省 editor 视为人工）⇒ **只清零 `ai_coding_rounds`**，不动其它规则。
- 阻断触发后本任务不再重复阻断（沿用 `blockingTriggered` 一次性）。
- 依赖度权重：`concept`（`explanation`/`algorithm`）= **0.5**；`coding`（`code_generation`/`debugging`/`refactoring`/`testing`）= **1.0**；`other`/`language_request`/`undefined` = **1.0**。加权命中阈值 `dependencyWeightedThreshold` = **3**，永不阻断。
- **除 `ai_coding_rounds` 外，所有规则 `canEscalateToBlocking = false`**（含 `complete_impl_demand`）。
- 服从流程（b+c）：仅当学生**明确表示写不出**才触发；**代码驱动询问一次**；询问文案**必须含"连续 3 次直接编码会触发阻断"**；服从态**仅本轮**且**计入** AI 落盘计数。
- `demand_compliance` 事件**不并入** M9' 的 `D`。
- 不动 `src/core/prompts/**`；不改 `CHANGELOG.md` 的 `[Unreleased]` 日期行。
- 命令：单测 `npm run test:unit`（全量约 8s）；类型 `npx tsc --noEmit`；lint `npx biome check --colors=off <文件…>`（未使用的**形参是 error**）。
- 每个 Task 结束必须提交；**提交前 `npm run test:unit` 0 failing 且 `npx tsc --noEmit` 0 错**。
- 新建 `.ts` 文件必须 **LF** 行尾、**Tab** 缩进（4 宽）；用 `[IO.File]::WriteAllText($p,$t,(New-Object System.Text.UTF8Encoding($false)))` 写盘后再跑 `npx biome check`。
- 测试 fixture：`src/core/task/student-analytics/__tests__/__fixtures__/events.ts` 的 `ev()`（助手代码回合默认值）与 `editEv()`（`code_edit`，`role` 由 `editor` 推导）。
- 文档书写约定：尖括号写作 `‹ ›`（避免被当成标签解析）。

## 执行期修订（预检裁定 2026-10-14）

SDD 预检发现两处**计划自身 mandate 的测试卫生缺陷**，用户裁定均按建议修：

1. **Task 2 的空断言**（恒真表达式，什么都没验证）⇒ 把记账键构造抽成纯函数
   `buildInterventionAccountKey(taskId, studentRequests, kind)`（新模块 `interventionAccounting.ts`），
   在 Task 1 里直接单测；Task 2 只保留结构断言。
2. **Task 4 的计数式结构断言**（`split(...).length - 1` 易随格式变动误报）⇒ 改为断言两处**具体调用点**存在。
3. **任务顺序调整为 `1 → 3 → 2 → 4 → …`**：Task 2 的阻断分支要调用 Task 3 导出的
   `toStudentVisibleBlockingText()`，按原顺序会在 Task 2 的 `tsc` 一步失败。
4. **Task 2 经两轮复查整改后的最终形态（以提交为准，`3f6a71a5..07f49bd5`）**：
   - 阻断分支**改用 `await this.ask("followup", blockingText)` 挂起**再 `return true`。
     原因：`return true` 结束的是**整个任务**（`initiateTaskLoop` `if (didEndLoop) break`；
     `index.ts:2971` 自注 "signals task completion/failure"），而该回合原本没有 pending `ask()`
     ⇒ 学生下一条消息可能投递不到当前会话。用户裁定采用此方案（本文件原 Step 3 的 `return true` 写法是**错的**）。
   - **D/T 记账必须在 `await this.ask(...)` 之前**：通知在 `ask` 进入时即展示，
     若学生不回话就会出现"展示了却没有 D/T" ⇒ M9' ① 误报。幂等键的**消费**仍在 `ask` 之后。
   - `TurnPlan` 只保留 `inject` / `overwritePending` 两个字段（原 `accountDecision` 零读取、与
     `overwritePending` 恒等，已删）。
   - 测试切片末端锚点改为阻断分支之后紧邻的 `// 普通干预：`（原 `// 【F7】` 锚点跨过了普通提醒分支）。
   - Task 2 的提交范围因此含 7 个文件（额外 3 个：`interventionDisplay.ts`、
     `blockingCopyStripping.test.ts`（Step 3e 明文要求）、`priorityGate.p5.test.ts`（其 G5-③ 断言与新代码互斥，不改则全量必红））。
   - 遗留（plan 层，待 F5 验收/裁定）：① `ask("followup")` 的**回复正文未被消费**，且 `ask` resolve 后 loop 仍结束；
     ② "同一学生消息只展示一次"仍**只有源码字符串断言、无运行时覆盖**；③ 跨学生请求 carry-over 的记账口径（M3）；
     ④ `index.ts:~3310` 注释仍提到已不存在的 `say` 路径（措辞瑕疵）。

## File Structure

| 文件 | 职责 | 本计划中的变化 |
|---|---|---|
| `src/core/task/student-analytics/types.ts` | 事件/规则/日志字段类型 | 加 `BehaviorRuleId "ai_coding_rounds"`、`LogEventType "demand_compliance"`、日志 3 个可选字段 |
| `src/core/task/student-analytics/interventionAccounting.ts`（新） | 记账去重键（纯函数，便于单测） | 新建 |
| `src/core/task/student-analytics/queryType.ts`（新） | 分类 → 询问类型 → 权重（纯函数） | 新建 |
| `src/core/task/student-analytics/inabilityDetect.ts`（新） | "学生自述写不出" / "确认" 判定（纯函数） | 新建 |
| `src/core/task/student-analytics/BehaviorMonitor.ts` | 计数、清零、规则评估、状态 | 新规则 + 依赖度加权 + 服从态 |
| `src/core/task/student-analytics/rulePolicy.ts` | 规则可用性 / 是否可阻断 | 白名单反转 |
| `src/core/task/student-analytics/interventionDisplay.ts` | 展示层判定与**阻断文案脱敏**（纯函数） | 新增 `toStudentVisibleBlockingText()` |
| `src/core/task/student-analytics/InterventionMessageGenerator.ts` | 模板与注入文本 | 新增 `ai_coding_rounds` 三档模板 |
| `src/core/teaching/conceptModeConstraint.ts` | 提示词约束文本 | 新增 `buildDemandComplianceConstraint()` 与询问文案常量 |
| `src/core/task/index.ts` | 编排：注入、呈现、记账 | 去重键、顺延不跳过阻断、阻断幂等、服从流程、拦截点 |
| `src/core/task/tools/types/TaskConfig.ts` | 工具层与 Task 的接口 | `callbacks.applyInterventionDisplay?` |
| `src/core/task/tools/handlers/AttemptCompletionHandler.ts` | `attempt_completion` 展示路径 | 走同一个展示处理 |

任务顺序（依据 §12.7）：**1→3→2→4（去噪）→5→6（独立阻断）→7→8（依赖度加权）→9→10（文档与门禁）**。

---

### Task 1: 记账去重键改为"学生请求"维度 + 顺延重投不得跳过阻断检查

**Files:**
- Create: `src/core/task/student-analytics/interventionAccounting.ts`
- Modify: `src/core/task/index.ts:1108-1120`（`interventionAccountKey`）、`src/core/task/index.ts:3214-3245`（`carryOverHint` / `needDecision`）
- Modify: `src/core/task/student-analytics/__tests__/priorityGate.p5.test.ts`（G5-③ 断言的是**旧**结构不变量，与新不变量互斥 ⇒ **必须**改；Task 1 初审确认其为合法附加文件）
- Test: `src/core/task/student-analytics/__tests__/requestScopedAccounting.test.ts`（新建）

**Interfaces:**
- Consumes: `Task.getBehaviorMonitor()`（返回 `BehaviorMonitor | undefined`，已有 `getStudentRequestCount(): number`）
- Produces: `export function buildInterventionAccountKey(taskId: string, studentRequests: number, kind: "decision" | "copy"): string`；`private interventionAccountKey(kind)` 仍为 Task 私有入口；结构不变量 `const needDecision = !carryOverHint || …` **被删除**，改为始终调用决策并按下述条件应用

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/requestScopedAccounting.test.ts
/**
 * 【P6/T1】两处实测缺陷的守卫（结构断言，见 plan-2 §12.6）：
 *  ① 记账去重键含 `apiRequestCount` ⇒ 阻断回合被 Cline 记 mistake 重试时每次都换键，
 *     同一条学生消息落了 3 对 D/T（实测 13:01:18–13:01:28 共 9 对）。
 *  ② `needDecision = !carryOverHint || ...` ⇒ 顺延重投的回合**整轮跳过**阻断检查与记账，
 *     导致"计数已达阈值却不阻断"（实测 13:00:20 / 13:00:49 与 13:06:26 / 13:06:49 各一次）。
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { expect } from "chai"
import { buildInterventionAccountKey } from "../interventionAccounting"

const taskSrc = fs.readFileSync(path.join(__dirname, "..", "..", "index.ts"), "utf-8")

describe("【P6/T1】记账键与顺延重投的结构不变量", () => {
	it("★ 纯函数：键 = taskId : 学生请求数 : 种类（同请求幂等、跨请求不同、种类不同）", () => {
		expect(buildInterventionAccountKey("t1", 1, "decision")).to.equal("t1:1:decision")
		expect(buildInterventionAccountKey("t1", 1, "copy")).to.equal("t1:1:copy")
		// 同一条学生消息被重试多次 ⇒ 键不变（这正是幂等的根据）
		expect(buildInterventionAccountKey("t1", 3, "decision")).to.equal(buildInterventionAccountKey("t1", 3, "decision"))
		// 学生在冷却期又发消息 ⇒ 键变化 ⇒ 仍会正常记一条
		expect(buildInterventionAccountKey("t1", 4, "decision")).to.not.equal(buildInterventionAccountKey("t1", 3, "decision"))
	})

	it("★ 接线：index.ts 用纯函数构造键；且不再含逐次重试都会变的 apiRequestCount", () => {
		expect(taskSrc).to.include("buildInterventionAccountKey(this.taskId, studentRequests, kind)")
		expect(taskSrc).to.not.include("apiRequestCount}:${studentRequests}")
	})

	it("★ 顺延重投的回合不得跳过阻断检查（needDecision 门控必须消失）", () => {
		expect(taskSrc).to.not.include("const needDecision = !carryOverHint")
		// 阻断决策必须始终被应用
		expect(taskSrc).to.include('decision.interventionType === "blocking"')
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T1"`
Expected: FAIL（`undefined` 不含 `taskId:studentRequests:kind`，且仍存在 `const needDecision = !carryOverHint`）

- [ ] **Step 3: 实现 —— 纯函数模块**

```ts
/**
 * 【P6/T1】记账去重键（纯函数）。
 *
 * 键 = `taskId : 学生请求数 : 种类`。
 * ⚠️ **不得**含 `apiRequestCount`：阻断回合会被 Cline 记 mistake 并重试（实测 3 次/条消息），
 * 每次重试都让该值 +1 ⇒ 键每次都不同 ⇒ 同一条学生消息落 3 对 D/T（M9' ① 因此失真）。
 * “学生请求数”在重试期间不变 ⇒ 天然幂等；学生又发消息时它才变 ⇒ 仍会正常记一条。
 */
export function buildInterventionAccountKey(taskId: string, studentRequests: number, kind: "decision" | "copy"): string {
	return `${taskId}:${studentRequests}:${kind}`
}
```

- [ ] **Step 4: 实现 —— 改记账键**

```ts
	/** 【P5/T17 → P6/T1】记账去重（键的构造在 `buildInterventionAccountKey`，那里解释了为何不得含 apiRequestCount） */
	private interventionAccountKey(kind: "decision" | "copy"): string | undefined {
		const studentRequests = this.getBehaviorMonitor()?.getStudentRequestCount() ?? 0
		const key = buildInterventionAccountKey(this.taskId, studentRequests, kind)
		const last = kind === "decision" ? this.lastDecisionAccountKey : this.lastCopyAccountKey
		if (last === key) {
			Logger.info(`[TeachingIntervention][${this.taskId}] skip duplicate ${kind} accounting (key=${key})`)
			return undefined
		}
		if (kind === "decision") {
			this.lastDecisionAccountKey = key
		} else {
			this.lastCopyAccountKey = key
		}
		return key
	}
```

- [ ] **Step 4: 实现 —— 顺延重投不跳过阻断与记账**

```ts
			const interventionManager = this.getInterventionManager()
			if (interventionManager) {
				const monitor = this.getBehaviorMonitor()
				// 【P6/T1】★ 决策**始终**执行：`carryOverHint` 只决定"是否用新一轮文案覆盖顺延的文案"，
				// 绝不能跳过阻断检查与记账 —— 否则计数已达阈值也不会阻断（实测 4 次）。
				const decision = interventionManager.checkAndGenerateInterventionDecision(
					monitor,
					this.taskState.apiRequestCount,
					this.recentInterventionCopies,
				)
				// 顺延回合遇到"普通提醒"时保留上一轮那条待投递的文案（不重复决策、不重复记账）；
				// 但**阻断**必须无条件生效（它带新的倒计时）。
				const appliesDecision = !carryOverHint || decision?.interventionType === "blocking"
				const interventionText = appliesDecision ? decision?.injectionText : undefined
```

- [ ] **Step 5: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T1"` ；再跑 `npx tsc --noEmit`
Expected: PASS / 0 错

- [ ] **Step 6: 提交**

```bash
git add src/core/task/index.ts src/core/task/student-analytics/interventionAccounting.ts src/core/task/student-analytics/__tests__/requestScopedAccounting.test.ts
git commit -m "fix(intervention): key accounting by student request and never skip the blocking check"
```

---

### Task 2: 阻断回合幂等（同一条学生消息只展示与记账一次）

**Files:**
- Modify: `src/core/task/index.ts`（字段区 `~931-945`、阻断分支 `~3259-3294`）
- Test: `src/core/task/student-analytics/__tests__/blockingIdempotence.test.ts`（新建）

**Interfaces:**
- Consumes: `Task.interventionAccountKey()`（Task 1）、`toStudentVisibleBlockingText()`（Task 3）
- Produces: `private blockingNoticeRequestKey?: string`；阻断分支以 `return true` 结束本轮（**不再**触发 Cline 的 mistake 重试）；`planInterventionTurn(input): TurnPlan`（新模块 `interventionTurnPlan.ts`）

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/blockingIdempotence.test.ts
/**
 * 【P6/T2】阻断回合 `return false` 会被 `initiateTaskLoop` 当成"模型没用工具"⇒ `consecutiveMistakeCount++`
 * ⇒ 重新进入生成器 ⇒ 再展示一次阻断、再记一对 D/T；3 次后还会冒出「AI 连续 3 次没能正确调用工具」。
 * 实测证据：13:01:18–13:01:28 与 13:07:04–13:07:05 各 3 对 D/T（会话里共 9 对）。
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { expect } from "chai"

const taskSrc = fs.readFileSync(path.join(__dirname, "..", "..", "index.ts"), "utf-8")

describe("【P6/T2】阻断回合幂等", () => {
	it("★ 结构：阻断分支以 return true 结束，并有幂等键", () => {
		expect(taskSrc).to.include("blockingNoticeRequestKey")
		// 阻断分支内部不得再用 return false（那会被当成 mistake 重试）
		const start = taskSrc.indexOf("BLOCKING ENFORCED")
		const block = taskSrc.slice(start, start + 900)
		expect(block).to.include("return true")
		expect(block).to.not.include("return false")
	})

})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T2"`
Expected: FAIL（`blockingNoticeRequestKey` 不存在）

- [ ] **Step 3: 实现**

在字段区（`private interventionCopyDeliveredThisTurn = false` 之后）新增：

```ts
	/**
	 * 【P6/T2】阻断提示的幂等键 = 学生请求序号。
	 * 阻断回合会被 Cline 的 mistake 重试机制重新进入生成器（同一学生消息 3 次），
	 * 键相同 ⇒ 只展示一次、只记一次账。
	 */
	private blockingNoticeRequestKey?: string
```

阻断分支改为：

```ts
				if (interventionManager.isBlockingActive()) {
					const blockingSeconds = Math.ceil((interventionManager.getBlockingEndsAt() - Date.now()) / 1000)
					const minutes = Math.floor(blockingSeconds / 60)
					const seconds = blockingSeconds % 60
					const timeDisplay = seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`
					const rawBlockingText =
						interventionText ||
						`⏳ 【阻断冷却中 — 剩余 ${timeDisplay}】\n\n系统处于阻断模式，代码生成与工具执行功能暂不可用。请利用这段时间独立编写代码。`
					// 【P6/T3】展示前脱敏：去掉注入包裹标签与内部指令段（学生不该看到 XML 与"请严格执行…"）
					const blockingText = toStudentVisibleBlockingText(rawBlockingText)

					const requestKey = `${this.taskId}:${monitor?.getStudentRequestCount() ?? 0}`
					if (this.blockingNoticeRequestKey !== requestKey) {
						this.blockingNoticeRequestKey = requestKey
						await this.say("text", blockingText)
						if (decision) {
							this.persistInterventionDecisionEvent(decision)
							this.persistInterventionCopyEvent(
								{
									eventType: "intervention_copy",
									copyDecision: "copy_rejected",
									copyReasons: ["blocking_template"],
									copyVoice: "template",
									interventionRuleId: decision.ruleId,
									interventionSeverity: decision.severity,
									interventionStyle: decision.style,
								},
								blockingText,
							)
						}
					}

					Logger.info(
						`[TeachingIntervention][${this.taskId}] BLOCKING ENFORCED: ` +
							`API request blocked, features disabled, remaining=${timeDisplay}`,
					)

					// 🔒 结束**本轮**并等待学生输入。⚠️ 不可用 `return false`：那会被
					// `initiateTaskLoop` 当成"模型没有调用工具"⇒ 计 mistake 并重试（实测 3 次）。
					return true
				}
```

并在文件顶部导入：`import { toStudentVisibleBlockingText } from "./student-analytics/interventionDisplay"`（Task 3 会实现该函数；本 Task 先加导入与调用，Step 4 的测试只断言结构）。

- [ ] **Step 3b: 抽出回合级干预编排（纯函数，可运行时单测）**

> 来自 Task 1 初审的 ⚠️：“核心行为修复仅有结构断言、无运行时行为测试”。
> 把内联的 `carryOverHint / 阻断例外 / 是否记账` 三条规则抽成纯函数，行为矩阵即可直接单测。

`src/core/task/student-analytics/interventionTurnPlan.ts`（新建）：

```ts
/**
 * 【P6/T2】回合级的干预编排（纯函数）。
 *
 * 为什么抽出来：携带重投（`carryOverHint`）/ 阻断例外 / 是否记账这三条规则原来内联在
 * `recursivelyMakeClineRequests` 里，只能靠“读源码字符串”断言（Task 1 初审 ⚠️）。
 */
export interface TurnPlanInput {
	/** 上一轮的注入未被展示 ⇒ 本轮顺延重投 */
	carryOverHint: boolean
	/** 本轮是否产生了决策 */
	hasDecision: boolean
	/** 决策是否为阻断型 */
	isBlocking: boolean
}

export interface TurnPlan {
	/** 是否把本轮决策的注入文本写进 system prompt */
	inject: boolean
	/** 是否用本轮决策覆盖“待投递 / 兜底模板”三个字段（顺延回合不覆盖） */
	overwritePending: boolean
	/** 是否落 `intervention_decision` 记账 */
	accountDecision: boolean
}

export function planInterventionTurn(input: TurnPlanInput): TurnPlan {
	const { carryOverHint, hasDecision, isBlocking } = input
	if (!hasDecision) {
		return { inject: false, overwritePending: false, accountDecision: false }
	}
	// 阻断无条件生效（带新的倒计时）且必须记账
	if (isBlocking) {
		return { inject: true, overwritePending: true, accountDecision: true }
	}
	// 顺延回合：保留上一轮那条待投递文案（避免“记的是新文案、学生看到的是旧文案”），也不再重复记账
	if (carryOverHint) {
		return { inject: true, overwritePending: false, accountDecision: false }
	}
	return { inject: true, overwritePending: true, accountDecision: true }
}
```

并附行为矩阵测试（加进本 Task 的测试文件）：

```ts
	it("★ 纯函数：回合级编排矩阵", () => {
		expect(planInterventionTurn({ carryOverHint: false, hasDecision: true, isBlocking: false })).to.deep.equal({
			inject: true,
			overwritePending: true,
			accountDecision: true,
		}))
		expect(planInterventionTurn({ carryOverHint: true, hasDecision: true, isBlocking: false })).to.deep.equal({
			inject: true,
			overwritePending: false,
			accountDecision: false,
		}))
		expect(planInterventionTurn({ carryOverHint: true, hasDecision: true, isBlocking: true })).to.deep.equal({
			inject: true,
			overwritePending: true,
			accountDecision: true,
		}))
		expect(planInterventionTurn({ carryOverHint: false, hasDecision: false, isBlocking: false })).to.deep.equal({
			inject: false,
			overwritePending: false,
			accountDecision: false,
		}))
	})
```

- [ ] **Step 3c: 顺延回合的普通分支不得覆盖待投递文案**

`index.ts` 普通分支由 `if (decision)` 改为 `if (decision && plan.overwritePending)` ——
这才真正实现了 Task 1 注释写的“顺延回合保留上一轮那条待投递文案”。（Task 1 初审 Minor）

- [ ] **Step 3d: 修掉 Task 1 遗留的 biome warning**

`__tests__/requestScopedAccounting.test.ts` 里的
`expect(taskSrc).to.not.include("apiRequestCount}:${studentRequests}")` 触发
`lint/suspicious/noTemplateCurlyInString`；改成正则（与 `priorityGate.p5.test.ts` 同法）：

```ts
		expect(/apiRequestCount\}:\$\{studentRequests\}/.test(taskSrc)).to.equal(false)
```

- [ ] **Step 3e: 硬化 Task 3 的脱敏函数（Task 3 初审 Minor）**

Task 3 已提交（`3f6a71a5`）。初审提出三个可低成本收口的问题，在此一并处理：

1. 包裹正则 `[^>]*` 会把 `‹teaching_intervention_copy …›` 也当成包裹 ⇒ 潜在误删。要求标签名后必须是空白或 `>`：

```ts
const INJECTION_WRAPPER_RE = /^\s*<\/?teaching_intervention(?:\s[^>]*)?>\s*$/i
```

2. 初审判定"真实冷却期提醒是**带包裹、无内部标记**"，而原测试用的是**无包裹**文本 ⇒ 该真实分支无守护。补两条用例：

```ts
	it("★ 真实冷却期提醒（带包裹、无内部标记）：只去包裹，正文逐字保留", () => {
		const real = [
			'<teaching_intervention rule="ai_coding_rounds" severity="strong" style="blocking" interventionType="blocking">',
			"⏳ 【阻断冷却中 — 剩余 0 分 51 秒】",
			"",
			"系统仍处于阻断模式。",
			"</teaching_intervention>",
		].join("\n")
		expect(toStudentVisibleBlockingText(real)).to.equal("⏳ 【阻断冷却中 — 剩余 0 分 51 秒】\n\n系统仍处于阻断模式。")
	})

	it("★ 不得误删回执块行（teaching_intervention_copy 不是注入包裹）", () => {
		const withCopy = [
			'<teaching_intervention rule="x" severity="gentle">',
			"提示正文",
			"</teaching_intervention>",
			'<teaching_intervention_copy rule="x" severity="gentle">',
			"回执文案",
			"</teaching_intervention_copy>",
		].join("\n")
		const out = toStudentVisibleBlockingText(withCopy)
		expect(out).to.include("<teaching_intervention_copy")
		expect(out).to.include("回执文案")
	})
```

3. `?? ""` 对 `string` 形参是死代码 ⇒ 改为 `const lines = injectionText.split("\n")`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T2"`；再跑 `npx tsc --noEmit`，最后全量 `npm run test:unit`
Expected: PASS / 0 错 / 全量 0 failing（本 Task 依赖 Task 3 导出的 `toStudentVisibleBlockingText` ⇒ 执行顺序 Task 1 → Task 3 → Task 2）

- [ ] **Step 5: 提交**

```bash
git add src/core/task/index.ts src/core/task/student-analytics/interventionTurnPlan.ts src/core/task/student-analytics/__tests__/blockingIdempotence.test.ts src/core/task/student-analytics/__tests__/requestScopedAccounting.test.ts
git commit -m "fix(intervention): make the blocking notice idempotent and plan the turn-level intervention application"
```

---

### Task 3: 阻断文案对学生脱敏（去掉注入包裹与内部指令）

**Files:**
- Modify: `src/core/task/student-analytics/interventionDisplay.ts`（文件末尾追加）
- Test: `src/core/task/student-analytics/__tests__/blockingCopyStripping.test.ts`（新建）

**Interfaces:**
- Produces: `export function toStudentVisibleBlockingText(injectionText: string): string`（纯函数；删除首行 `‹teaching_intervention …›` 与尾行 `‹/teaching_intervention›`，丢弃自「请在你的回复中严格执行以下要求」起的内部指令段，并 trim）

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/blockingCopyStripping.test.ts
/**
 * 【P6/T3】实测（会话原文）：阻断提示把注入包裹 `‹teaching_intervention rule="…" …›` 与
 * 内部指令（"请在你的回复中严格执行以下要求: 1. 首先显示上述阻断通知…"）**原样展示给了学生**。
 * 注入文本是给模型的，不是给学生看的。
 */
import { expect } from "chai"
import { toStudentVisibleBlockingText } from "../interventionDisplay"

const INJECTION = [
	'<teaching_intervention rule="complete_impl_demand" severity="strong" style="blocking" interventionType="blocking">',
	"🚫 【教学干预 — 阻断模式】",
	"",
	"系统检测到……",
	"",
	"⚠️ 已禁用功能: code_generation, tool_execution",
	"⏳ 冷却倒计时: 1 分钟",
	"",
	"📝 反思练习:",
	"  1. 你最近连续请求了代码生成……",
	"",
	"请在你的回复中严格执行以下要求:",
	"1. 首先显示上述阻断通知和禁用信息",
	"2. 然后呈现反思练习问题",
	"3. 不要提供任何代码生成或工具执行的帮助",
	"4. 只回答反思相关的问题，鼓励学生独立思考和实践",
	"</teaching_intervention>",
].join("\n")

describe("【P6/T3】阻断文案脱敏", () => {
	it("★ 去掉包裹标签与内部指令段，保留对学生有意义的内容", () => {
		const out = toStudentVisibleBlockingText(INJECTION)
		expect(out).to.not.include("teaching_intervention")
		expect(out).to.not.include("请在你的回复中严格执行")
		expect(out).to.not.include("首先显示上述阻断通知")
		expect(out).to.include("🚫 【教学干预 — 阻断模式】")
		expect(out).to.include("已禁用功能")
		expect(out).to.include("反思练习")
	})

	it("★ 无包裹的文案（冷却期提醒）逐字返回（去除首尾空白）", () => {
		const plain = "⏳ 【阻断冷却中 — 剩余 0 分 51 秒】\n\n系统仍处于阻断模式。"
		expect(toStudentVisibleBlockingText(`\n${plain}\n`)).to.equal(plain)
	})

	it("★ 幂等：重复调用结果不变", () => {
		const once = toStudentVisibleBlockingText(INJECTION)
		expect(toStudentVisibleBlockingText(once)).to.equal(once)
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T3"`
Expected: FAIL with `toStudentVisibleBlockingText is not a function`

- [ ] **Step 3: 实现**

```ts
/** 注入包裹标签（开/闭各一行；只在这两行是独立行时删除） */
const INJECTION_WRAPPER_RE = /^\s*<\/?teaching_intervention[^>]*>\s*$/i
/** 注入文本里"说给模型听"的那一段的起点（对学生无意义，且是内部实现细节） */
const INTERNAL_INSTRUCTION_MARKER = "请在你的回复中严格执行以下要求"

/**
 * 【P6/T3】把阻断注入文本转换为**学生可见文案**。
 *
 * 注入文本（`formatBlockingInterventionForInjection()` 的产物）是为**模型**准备的：
 * 首尾是 `‹teaching_intervention …›` 审计包裹，末尾还有一段"请在你的回复中严格执行以下要求"。
 * 实测（第二轮人工验收）：阻断分支直接 `say("text", injectionText)` ⇒ 学生看到原始 XML 与内部指令。
 *
 * 规则：删包裹行 → 截断内部指令段 → 去首尾空白。**幂等**（重复调用结果不变）。
 */
export function toStudentVisibleBlockingText(injectionText: string): string {
	const lines = (injectionText ?? "").split("\n")
	const kept: string[] = []
	for (const line of lines) {
		if (INJECTION_WRAPPER_RE.test(line)) {
			continue
		}
		if (line.includes(INTERNAL_INSTRUCTION_MARKER)) {
			break
		}
		kept.push(line)
	}
	return kept.join("\n").trim()
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T3"` ；`npx biome check --colors=off src/core/task/student-analytics/interventionDisplay.ts`
Expected: 3 passing / 无 biome 问题

- [ ] **Step 5: 提交**

```bash
git add src/core/task/student-analytics/interventionDisplay.ts src/core/task/student-analytics/__tests__/blockingCopyStripping.test.ts
git commit -m "fix(intervention): strip the injection wrapper and internal instructions from the blocking notice"
```

---

### Task 4: `attempt_completion` 展示路径也追加兜底模板并记账

**Files:**
- Modify: `src/core/task/tools/types/TaskConfig.ts:87-104`（`TaskCallbacks` 加可选回调）、`src/core/task/tools/handlers/AttemptCompletionHandler.ts:46-70, 136, 172`
- Modify: `src/core/task/index.ts`（把 `case "text"` 的展示处理抽成 `applyInterventionDisplay()`，并在构造 `callbacks` 处挂上）
- Test: `src/core/task/student-analytics/__tests__/completionPathAccounting.test.ts`（新建）

**Interfaces:**
- Produces: `TaskCallbacks.applyInterventionDisplay?: (assistantText: string) => Promise<string>`；`private async applyInterventionDisplay(raw: string): Promise<string>`
- Consumes: `resolveInterventionCopyForDisplay()`（已有）、`extractInterventionCopy()`（已有）、`persistInterventionCopyEvent()`（已有）

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/completionPathAccounting.test.ts
/**
 * 【P6/T4】实测：12:59:47 与 13:05:48 两条 gentle 决策**零可见文案**（M9' ③ 恰好差 2）。
 * 原因：整轮回答走 `attempt_completion`（模型只调这一个工具）⇒ 展示路径是
 * `AttemptCompletionHandler`，它只剥离回执块，**不追加兜底模板、不记账**，
 * 于是"模型没写回执块 ⇒ 用模板兜底"这条链（interventionDisplay 分支 ③）根本没被调用。
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { expect } from "chai"

const cfg = fs.readFileSync(path.join(__dirname, "..", "..", "tools", "types", "TaskConfig.ts"), "utf-8")
const handler = fs.readFileSync(
	path.join(__dirname, "..", "..", "tools", "handlers", "AttemptCompletionHandler.ts"),
	"utf-8",
)
const taskSrc = fs.readFileSync(path.join(__dirname, "..", "..", "index.ts"), "utf-8")

describe("【P6/T4】attempt_completion 展示路径", () => {
	it("★ 回调已声明并被 handler 的两处具体调用点使用", () => {
		expect(cfg).to.include("applyInterventionDisplay?")
		expect(handler).to.include("uiHelpers.getConfig().callbacks.applyInterventionDisplay?.(rest)") // partial 阶段
		expect(handler).to.include("config.callbacks.applyInterventionDisplay?.(rest)") // 两处 completion_result 展示
	})

	it("★ Task 侧只实现一次（DRY）：文本块路径复用同一方法", () => {
		expect(taskSrc).to.include("private async applyInterventionDisplay(")
		expect(taskSrc).to.include("this.applyInterventionDisplay(")
		expect(taskSrc).to.include("applyInterventionDisplay: (text: string) => this.applyInterventionDisplay(text)")
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T4"`
Expected: FAIL（`applyInterventionDisplay?` 不存在）

- [ ] **Step 3: 实现 —— 接口与 handler**

`TaskConfig.ts` 的 `TaskCallbacks` 内（`say` 之后）新增：

```ts
	/**
	 * 【P6/T4】展示前的干预处理（剥离回执块 + 必要时追加模板兜底 + 落 `intervention_copy` 记账）。
	 * 由 `Task` 实现（状态都在它身上）；`attempt_completion` 等工具层展示路径必须复用，
	 * 否则"模型没用回执块 ⇒ 模板兜底"这条链在 completion 路径上永不生效（实测两条 gentle 决策不可见）。
	 */
	applyInterventionDisplay?: (assistantText: string) => Promise<string>
```

`AttemptCompletionHandler.handlePartialBlock`（`const { rest } = extractInterventionCopy(result)` 之后）：

```ts
			const { rest } = extractInterventionCopy(result)
			const shownText = (await uiHelpers.getConfig().callbacks.applyInterventionDisplay?.(rest)) ?? rest
			await uiHelpers.say(
				"completion_result",
				uiHelpers.removeClosingTag(block, "result", dropUnclosedInterventionCopy(shownText)),
				undefined,
				undefined,
				block.partial,
			)
```

`execute()` 的两处（`command` 分支与 `else` 分支）：

```ts
			const { rest } = extractInterventionCopy(result)
			const shownText = (await config.callbacks.applyInterventionDisplay?.(rest)) ?? rest
			const completionMessageTs = await config.callbacks.say("completion_result", shownText, undefined, undefined, false)
```

- [ ] **Step 4: 实现 —— Task 侧抽出方法并挂上回调**

把 `case "text"` 里现有的展示处理整段替换为一行调用，并新增方法：

```ts
			case "text": {
				// …（前面的 trimEnd / stripLeakedToolCallMarkup / dropUnclosedInterventionCopy 逻辑保持不变）
				content = await this.applyInterventionDisplay(content)
				await this.say("text", content, undefined, undefined, block.partial)
				break
			}
```

```ts
	/**
	 * 【P6/T4】展示前的干预处理（DRY：文本块路径与 `attempt_completion` 路径共用）。
	 *
	 * 1) 剥离回执块（`‹teaching_intervention_copy›`）；
	 * 2) 需要时**追加兜底模板**（模型没按契约写回执块时，干预一次都不丢）；
	 * 3) 落 `intervention_copy` 记账（M9' 的 C/T/N）；
	 * 4) 置位"本回合已交付"（顺延重投据此判断送达）。
	 *
	 * ⚠️ `attempt_completion` 的展示同样走这里 —— 实测表明模型常用它独占整轮，
	 * 若只挂在文本块路径，学生将完全看不到 gentle 干预。
	 */
	private async applyInterventionDisplay(rawContent: string): Promise<string> {
		if (rawContent === undefined || rawContent === null) {
			return rawContent
		}
		const { found, rest } = extractInterventionCopy(rawContent)
		const shown = resolveInterventionCopyForDisplay({
			found,
			body: rest,
			lastInjectionTemplate: this.lastInjectionTemplate,
			copyAlreadyDelivered: this.interventionCopyDeliveredThisTurn,
			recentTexts: this.recentStudentTexts.join("\n"),
			interventionRuleId: this.lastInjectionMeta?.ruleId,
			interventionSeverity: this.lastInjectionMeta?.severity,
			interventionStyle: this.lastInjectionMeta?.style,
		})
		let next = rest
		if (shown.text) {
			next = rest ? `${shown.text}\n\n---\n\n${rest}` : shown.text
			this.interventionCopyDeliveredThisTurn = true
			this.recentInterventionCopies = [...this.recentInterventionCopies, shown.text].slice(-5)
		}
		if (shown.event) {
			this.persistInterventionCopyEvent(shown.event, shown.text)
		}
		return next
	}
```

在构造工具层 `callbacks` 的位置（`src/core/task/index.ts` 内 `ToolExecutor` 的 config 组装处，与 `maxConsecutiveMistakes` 同一对象）新增：

```ts
			applyInterventionDisplay: (text: string) => this.applyInterventionDisplay(text),
```

- [ ] **Step 5: 跑测试确认通过**

Run: `npm run test:unit`；`npx tsc --noEmit`
Expected: 0 failing / 0 错（注意：原有 `priorityGate.p3.test.ts` 会断言文本块路径的剥离逻辑，需要按新结构更新断言 —— 若失败，改为断言 `applyInterventionDisplay` 的存在与调用）

- [ ] **Step 6: 提交**

```bash
git add src/core/task/index.ts src/core/task/tools/types/TaskConfig.ts src/core/task/tools/handlers/AttemptCompletionHandler.ts src/core/task/student-analytics/__tests__/completionPathAccounting.test.ts
git commit -m "fix(intervention): append the template fallback and account copies on the completion path"
```

---

### Task 5: 独立阻断通道 `ai_coding_rounds`（AI 真实落盘才计数）

**Files:**
- Modify: `src/core/task/student-analytics/types.ts`（`BehaviorRuleId`）、`src/core/task/student-analytics/BehaviorMonitor.ts`
- Test: `src/core/task/student-analytics/__tests__/aiCodingBlock.test.ts`（新建）

**Interfaces:**
- Consumes: `bumpOncePerRequest(ruleId)`（已有）、`notify(ruleId, message, metricValue, threshold)`（已有）、`editEv()`（fixture）
- Produces: `BehaviorMonitor.getAiCodingCount(): number`；`BehaviorMonitorOptions.aiCodingBlockingThreshold?: number`（默认 3）；规则 ID `"ai_coding_rounds"`；`TEMPLATE_REGISTRY.ai_coding_rounds`（三档文案，**必须同任务落地** —— `TEMPLATE_REGISTRY` 是 `Record<BehaviorRuleId, …>`，只加 ID 不加键会让 `tsc` 报缺键）

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/aiCodingBlock.test.ts
/**
 * 【P6/T5】阻断改为独立通道：只有**助手真实编码文件**才计数，阈值 3，学生本人编辑清零。
 *
 * 实测依据（第二轮人工验收）：9 条阻断全部发生在助手**从未落盘**的会话里
 * （该日志 `code_edit` 事件数 = 0）—— 计数与被计数的行为完全脱钩。
 * 计数必须用"AI 真的写了文件"这个信号（`code_edit` + `editor === "ai"`，
 * 由 F2/F11 保证归属正确，等价于 write_to_file / replace_in_file / apply_patch 成功）。
 */
import { expect } from "chai"
import { TEMPLATE_REGISTRY } from "../InterventionMessageGenerator"
import type { StudentInteractionLog } from "../types"
import { editEv, ev } from "./__fixtures__/events"

const stu = (raw: string): StudentInteractionLog =>
	ev({ eventType: "turn_message", role: "user", hasCode: false, hasCodeBlock: false, rawContent: raw })

/** 助手真实落盘（AI 写文件 / 改文件） */
const aiWrite = (): StudentInteractionLog => editEv({ editor: "ai" })

describe("【P6/T5】ai_coding_rounds", () => {
	it("★ 助手落盘才计数：普通助手回合（含 fenced 代码块）不计", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(stu("帮我看看这个模块"))
		for (let i = 0; i < 5; i++) {
			m.ingest(ev({})) // hasCodeBlock: true 的助手回合
		}
		expect(m.getAiCodingCount()).to.equal(0)
	})

	it("★ 同一学生请求内写多个文件只算 1 次", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(stu("帮我实现这三个函数"))
		m.ingest(aiWrite())
		m.ingest(aiWrite())
		m.ingest(aiWrite())
		expect(m.getAiCodingCount()).to.equal(1)
	})

	it("★ 跨 3 个学生请求各写一次 ⇒ 达阈值并触发阻断", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		for (let i = 0; i < 3; i++) {
			m.ingest(stu(`第 ${i + 1} 次请你直接写`))
			m.ingest(aiWrite())
		}
		expect(m.getAiCodingCount()).to.equal(3)
		expect(m.shouldEscalateToBlocking("ai_coding_rounds")).to.equal(true)
		expect(m.getRuleIdsAtBlockingThreshold()).to.deep.equal(["ai_coding_rounds"])
	})

	it("★ 学生本人编辑代码 ⇒ 计数清零（未达阈值前）", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(stu("第一句"))
		m.ingest(aiWrite())
		m.ingest(stu("第二句"))
		m.ingest(aiWrite())
		expect(m.getAiCodingCount()).to.equal(2)

		m.ingest(editEv({ editor: "user" })) // 学生自己动手
		expect(m.getAiCodingCount()).to.equal(0)
		expect(m.shouldEscalateToBlocking("ai_coding_rounds")).to.equal(false)

		m.ingest(stu("第三句"))
		m.ingest(aiWrite())
		expect(m.getAiCodingCount()).to.equal(1)
	})

	it("★ 边界：AI 落盘事件缺省 editor（旧日志）按人工处理 ⇒ 不清零、不计数", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(stu("第一句"))
		m.ingest(aiWrite())
		m.ingest(ev({ eventType: "code_edit", category: "other", hasCode: false, hasCodeBlock: false }))
		expect(m.getAiCodingCount()).to.equal(0)
	})

	it("★ reset() 清空该计数", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(stu("第一句"))
		m.ingest(aiWrite())
		m.reset()
		expect(m.getAiCodingCount()).to.equal(0)
	})

	it("★ 文案：三档模板齐备、风格正确、不留未填充占位符", () => {
		const reg = TEMPLATE_REGISTRY.ai_coding_rounds
		expect(reg.gentle[0].style).to.equal("hint")
		expect(reg.moderate[0].style).to.equal("question")
		expect(reg.strong[0].style).to.equal("challenge")
		// 主语必须是"我（AI）"：这不是学生行为违规，而是"我在替你写"
		expect(reg.gentle[0].template).to.include("我")
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T5"`
Expected: FAIL with `m.getAiCodingCount is not a function`

- [ ] **Step 3: 实现 —— 类型与选项**

`types.ts` 的 `BehaviorRuleId` 联合里新增（并写明理由）：

```ts
	/**
	 * 【P6/T5】助手**真实编码文件**的次数（独立干预通道，唯一可升级为阻断的规则）。
	 * 单位 = 一个学生请求内至多 1 次（`bumpOncePerRequest`）；学生本人编辑代码时清零。
	 */
	| "ai_coding_rounds"
```

`BehaviorMonitor.ts` 的 `BehaviorMonitorOptions` 与 `DEFAULT_OPTIONS`：

```ts
	/** 【P6/T5】助手真实落盘的阻断阈值（默认 3） */
	aiCodingBlockingThreshold?: number
```

```ts
	// 【P6/T5】独立阻断通道的阈值 = 3：与告知学生的文案（"连续 3 次直接编码会触发阻断"）逐字一致。
	aiCodingBlockingThreshold: 3,
```

- [ ] **Step 4: 实现 —— 计数、清零、规则**

`updateRealtimeStreaks()` 的 `code_edit` 分支（学生侧）新增清零：

```ts
		if (event.eventType === "code_edit") {
			if (event.editor !== "ai") {
				this.turnsSinceLastEdit = 0
				this.assistantCodeStreak = 0
				// 【P6/T5】学生本人动手 ⇒ 独立阻断通道清零。
				// ⚠️ 只清 `ai_coding_rounds`，不动其它规则的计数（"学生编辑 ⇒ 清零两个代码规则"是另一项待议裁定）。
				delete this.escalationCounter.ai_coding_rounds
				this.bumpedRulesThisRequest.delete("ai_coding_rounds")
				if (this.options.debug) {
					Logger.info("[BehaviorMonitor][debug] student code_edit → ai_coding_rounds reset to 0")
				}
			}
			return
		}
```

`evaluateRules()` 内新增（放在 `consecutive_code_generation` 之前、`no_edit_streak` 之前均可，需在同一 policy 门控内）：

```ts
		if (policy("ai_coding_rounds")) {
			this.checkAiCodingRoundsRule(event)
		}
```

新增规则方法：

```ts
	/**
	 * 【P6/T5】独立阻断通道：助手**真实编码文件**。
	 *
	 * 信号 = `code_edit` 且 `editor === "ai"`（F2/F11 已保证 AI 落盘事件的归属；
	 * 等价于 `write_to_file` / `replace_in_file` / `apply_patch` 成功写盘）。
	 * 单位 = 一个学生请求内至多 1 次 —— 同一请求里写 3 个文件是"一件事"，不是 3 次依赖。
	 * 与其它规则彻底解耦：它不读 streak、不看分类，只数落盘次数。
	 */
	private checkAiCodingRoundsRule(event: StudentInteractionLog): void {
		if (event.eventType !== "code_edit" || event.editor !== "ai") {
			return
		}
		const count = this.bumpOncePerRequest("ai_coding_rounds")
		this.notify(
			"ai_coding_rounds",
			`我已经替你写了 ${count} 次完整代码。接下来请自己动手写一版，哪怕只是循环骨架。`,
			count,
			this.options.aiCodingBlockingThreshold,
		)
	}

	/** 【P6/T5】独立阻断通道的当前计数（= 助手真实落盘次数） */
	public getAiCodingCount(): number {
		return this.getEscalationCount("ai_coding_rounds")
	}
```

`reset()` 内新增（其它字段旁）：

```ts
		delete this.escalationCounter.ai_coding_rounds
```

新增三档文案（`InterventionMessageGenerator.ts` 的 `TEMPLATE_REGISTRY` 内，与 `complete_impl_demand` 并列）：

```ts
	/** 【P6/T5】独立阻断通道：**我（AI）**在替学生写代码（不指控学生） */
	ai_coding_rounds: {
		gentle: [
			{
				style: "hint",
				template:
					"💡 提醒：这次是我（AI）把代码写完了。下一轮你先自己写一版，哪怕只是循环骨架，我再对照给你改。",
			},
		],
		moderate: [
			{
				style: "question",
				template:
					"🤔 换个方式：这几次都是我直接把代码写出来的。你能不能先说出“第一步做什么”，然后自己落笔写那一步？",
			},
		],
		strong: [
			{
				style: "challenge",
				template:
					"🎯 该你自己写了：接下来这一版请先由你独立完成（不完整也行），我只在你写完后指出问题。",
			},
		],
	},
```

- [ ] **Step 5: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T5"`；`npx tsc --noEmit`
Expected: 6 passing / 0 错

- [ ] **Step 6: 提交**

```bash
git add src/core/task/student-analytics/types.ts src/core/task/student-analytics/BehaviorMonitor.ts src/core/task/student-analytics/__tests__/aiCodingBlock.test.ts
git commit -m "feat(intervention): add the ai_coding_rounds independent blocking channel"
```

---

### Task 6: 规则策略白名单反转（只有 `ai_coding_rounds` 可阻断）

**Files:**
- Modify: `src/core/task/student-analytics/rulePolicy.ts`
- Test: `src/core/task/student-analytics/__tests__/rulePolicy.test.ts`（改写既有断言）、`__tests__/priorityGate.p0.test.ts`、`__tests__/priorityGate.p1.test.ts`、`__tests__/priorityGate.p2.test.ts`、`__tests__/escalationReachability.test.ts`、`__tests__/interventionParams.test.ts`、`__tests__/demandRule.test.ts`

**Interfaces:**
- Produces: `getRulePolicy(ruleId, category)` 的 `canEscalateToBlocking` **只**对 `"ai_coding_rounds"` 为 `true`；`high_recent_ai_dependency`、`complete_impl_demand`、`no_edit_streak`、`consecutive_code_generation`、`high_adoption_low_self_modification` 一律 `false`（但全部可提示）

- [ ] **Step 1: 改写 rulePolicy 测试（先失败）**

```ts
// 追加到 rulePolicy.test.ts（替换原 "仅 AI 依赖不可升级" 一类的断言）
	it("★【P6/T6】只有 ai_coding_rounds 允许升级为阻断，其余一律只提示", () => {
		for (const category of [undefined, "other", "explanation", "algorithm", "code_generation"] as Array<
			TaskCategory | undefined
		>) {
			expect(getRulePolicy("ai_coding_rounds", category), `${category}`).to.deep.equal({
				enabled: true,
				canEscalateToBlocking: true,
			})
			for (const rule of [
				"complete_impl_demand",
				"consecutive_code_generation",
				"no_edit_streak",
				"high_recent_ai_dependency",
				"high_adoption_low_self_modification",
			] as BehaviorRuleId[]) {
				expect(getRulePolicy(rule, category).canEscalateToBlocking, `${category}/${rule}`).to.equal(false)
			}
		}
	})

	it("★【P6/T6】概念问答下依赖规则改为**启用但只提示**（重复概念提问也要能出提示）", () => {
		expect(getRulePolicy("high_recent_ai_dependency", "algorithm")).to.deep.equal({
			enabled: true,
			canEscalateToBlocking: false,
		})
	})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "rulePolicy"；npm run test:unit -- --grep "G0"`
Expected: FAIL（现状 `consecutive_code_generation`/`no_edit_streak` 仍可升级；概念下依赖规则 `enabled=false`）

- [ ] **Step 3: 实现 rulePolicy**

```ts
/** 仅有这一个规则可以升级为阻断式干预（独立通道，见 plan-2 §12.2） */
const BLOCKING_CAPABLE_RULES: ReadonlySet<BehaviorRuleId> = new Set<BehaviorRuleId>(["ai_coding_rounds"])

/** 【P6/T6】任何分类下都启用（仍不可阻断）：描述的是**学生意图/助手行为**，与任务分类无关 */
const ALWAYS_ENABLED_RULES: ReadonlySet<BehaviorRuleId> = new Set<BehaviorRuleId>(["complete_impl_demand", "ai_coding_rounds"])

export function getRulePolicy(ruleId: BehaviorRuleId, category: TaskCategory | undefined): RulePolicy {
	const canEscalateToBlocking = BLOCKING_CAPABLE_RULES.has(ruleId)

	if (ALWAYS_ENABLED_RULES.has(ruleId)) {
		return { enabled: true, canEscalateToBlocking }
	}

	// 概念问答：代码类规则停用（原有理由不变：这类任务下它们的分母恒真）
	if (category && CONCEPTUAL_CATEGORIES.has(category) && CODE_ORIENTED_RULES.has(ruleId)) {
		return { enabled: false, canEscalateToBlocking }
	}

	// 其余规则一律启用，但**永不可阻断**（P6/T6：阻断唯一入口是 ai_coding_rounds）
	return { enabled: true, canEscalateToBlocking }
}
```

删除 `NEVER_BLOCKING_RULES`、`ALWAYS_ESCALATING_RULES` 两个常量（及其文档注释随之改写为上面的两个）。

- [ ] **Step 3b: 阈值单一来源收口（Task 5 复查交接项）**

1. `TeachingInterventionManager.ts:181` 附近合成阻断 alert 时写死 `threshold: monitor.getEscalationBlockingThreshold()`，
   与 Task 5 引入的**按规则取阈值**（`BehaviorMonitor.blockingThresholdFor()`）不一致。改为由 monitor 暴露的
   按规则方法取值（例如 `monitor.getBlockingThresholdFor(ruleId)`，或直接把该 alert 的 `threshold` 设为 monitor 给出的值），
   使“门控 / 通知 / 日志 / 合成 alert”四处同源。今日本项不可达（两值恒为 3），但属最后一处非按规则读取的阈值。
2. 顺手在 `__tests__/aiCodingBlock.test.ts` 补一条：把 `aiCodingBlockingThreshold` 设为 **2** 构造 monitor，
   断言第 2 次 AI 落盘即 `shouldEscalateToBlocking("ai_coding_rounds") === true`，而其它规则仍读
   `escalationBlockingThreshold`（→ 证明确实按规则取阈值，而非碰巧两值相等）。

- [ ] **Step 4: 修既有断言（计数仍在，阻断改为 false）**

```ts
// priorityGate.p0.test.ts —— 原"违规 → 计数 → 升级 → 阻断文本"改为走独立通道
	it("★ 核心流程端到端：AI 真实落盘 3 次 → 计数 → 升级 → 阻断文本 → 阻断态生效", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		for (let i = 0; i < 3; i++) {
			m.ingest(ev({ eventType: "turn_message", role: "user", hasCode: false, hasCodeBlock: false, rawContent: `第 ${i} 次` }))
			m.ingest(editEv({ editor: "ai" }))
		}
		expect(m.getAiCodingCount()).to.equal(3)
		const mgr = new TeachingInterventionManager("t1", { blockingCooldownMs: 60_000 })
		const text = mgr.checkAndGenerateIntervention(m, 3)
		expect(text).to.be.a("string").and.to.include("阻断模式")
		expect(mgr.isBlockingActive()).to.equal(true)
	})
```

其余文件按同一模式改：把 `expect(m.shouldEscalateToBlocking("consecutive_code_generation")).to.equal(true)` 改为
`expect(m.getEscalationCount("consecutive_code_generation")).to.be.greaterThan(0)` +
`expect(m.shouldEscalateToBlocking("consecutive_code_generation")).to.equal(false)`；
`demandRule.test.ts` 的 `complete_impl_demand` 阻断断言反转为 `false`；
`interventionParams.test.ts` 增加 `expect(DEFAULT_OPTIONS.aiCodingBlockingThreshold).to.equal(3)`。

- [ ] **Step 5: 跑测试确认通过**

Run: `npm run test:unit`；`npx tsc --noEmit`
Expected: 0 failing / 0 错

- [ ] **Step 6: 提交**

```bash
git add src/core/task/student-analytics/rulePolicy.ts src/core/task/student-analytics/__tests__/
git commit -m "refactor(intervention): make ai_coding_rounds the only blocking-capable rule"
```

---

### Task 7: 询问类型加权（`queryType` / `dependencyWeight`）+ 依赖规则改为加权和

**Files:**
- Create: `src/core/task/student-analytics/queryType.ts`
- Modify: `src/core/task/student-analytics/BehaviorMonitor.ts`（选项、字段、请求边界、依赖规则）
- Test: `src/core/task/student-analytics/__tests__/queryTypeWeight.test.ts`（新建）

**Interfaces:**
- Produces:
  - `export type QueryType = "concept" | "coding" | "other"`
  - `export function toQueryType(category: TaskCategory | undefined): QueryType`
  - `export function dependencyWeightForQueryType(q: QueryType): number`（`concept` → 0.5，其余 → 1）
  - `BehaviorMonitor.getWeightedDependencyScore(): number`、`getCurrentRequestQueryType(): QueryType`、`getCurrentRequestDependencyWeight(): number`
  - `BehaviorMonitorOptions.dependencyWeightedThreshold?: number`（默认 3）

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/queryTypeWeight.test.ts
/**
 * 【P6/T7】询问类型影响 AI 依赖度：概念问答只记 50%。
 * 目的：① 概念提问重复出现时**应当**出现干预文案（用户 2026-10-14 第 3 问）；
 *      ② 但单次提问必须仍然零提示（保住 M1'）。
 */
import { expect } from "chai"
import { dependencyWeightForQueryType, toQueryType } from "../queryType"
import type { StudentInteractionLog } from "../types"

const ask = (raw: string, category: StudentInteractionLog["category"]): StudentInteractionLog =>
	ev({ eventType: "turn_message", role: "user", category, hasCode: false, hasCodeBlock: false, rawContent: raw })

describe("【P6/T7】询问类型 → 依赖度加权", () => {
	it("★ 权重表", () => {
		expect(toQueryType("explanation")).to.equal("concept")
		expect(toQueryType("algorithm")).to.equal("concept")
		expect(toQueryType("code_generation")).to.equal("coding")
		expect(toQueryType("debugging")).to.equal("coding")
		expect(toQueryType("testing")).to.equal("coding")
		expect(toQueryType("other")).to.equal("other")
		expect(toQueryType(undefined)).to.equal("other")
		expect(dependencyWeightForQueryType("concept")).to.equal(0.5)
		expect(dependencyWeightForQueryType("coding")).to.equal(1)
		expect(dependencyWeightForQueryType("other")).to.equal(1)
	})

	it("★ 单次概念提问：零提示（保住 M1'）", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(ask("什么是冒泡排序", "algorithm"))
		expect(m.getWeightedDependencyScore()).to.equal(0.5)
		expect(m.getPendingAlerts().some((a) => a.ruleId === "high_recent_ai_dependency")).to.equal(false)
	})

	it("★ 6 次概念提问 ⇒ 加权和 3.0 ⇒ 出现提示（且永不阻断）", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		for (let i = 0; i < 6; i++) {
			m.ingest(ask(`第 ${i + 1} 个概念问题`, "explanation"))
		}
		expect(m.getWeightedDependencyScore()).to.be.closeTo(3, 1e-9)
		expect(m.getPendingAlerts().some((a) => a.ruleId === "high_recent_ai_dependency")).to.equal(true)
		expect(m.shouldEscalateToBlocking("high_recent_ai_dependency")).to.equal(false)
	})

	it("★ 3 次编码类提问 ⇒ 加权和 3.0 ⇒ 出现提示；学生本人编辑 ⇒ 清零", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		for (let i = 0; i < 3; i++) {
			m.ingest(ask(`第 ${i + 1} 次求助`, "code_generation"))
		}
		expect(m.getWeightedDependencyScore()).to.be.closeTo(3, 1e-9)
		expect(m.getPendingAlerts().some((a) => a.ruleId === "high_recent_ai_dependency")).to.equal(true)

		m.reset()
		m.ingest(ask("第 1 次", "code_generation"))
		m.ingest(ev({ eventType: "code_edit", category: "other", hasCode: false, hasCodeBlock: false, editor: "user" }))
		expect(m.getWeightedDependencyScore()).to.equal(0)
	})

	it("★ 边界：窗口上限 10 次请求（滚动窗口，不是无限累计）", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		for (let i = 0; i < 25; i++) {
			m.ingest(ask(`第 ${i + 1} 问`, "explanation"))
		}
		expect(m.getWeightedDependencyScore()).to.be.at.most(5) // 10 × 0.5
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T7"`
Expected: FAIL with `Cannot find module '../queryType'`

- [ ] **Step 3: 实现 queryType.ts**

```ts
/**
 * 【P6/T7】询问类型（queryType）与其对 AI 依赖度的权重。
 *
 * 为什么需要：依赖度原来按"连续无学生发言的助手回合数"算，在概念问答里分母不可靠，
 * 于是 F9 干脆把该规则在概念分类下整条停用 ⇒ **学生反复问概念题时不会有任何提示**。
 * 改为"学生请求加权和"后分母可靠，概念分类下也能安全启用：
 * **概念问答记 50%**（用户裁定），即 6 次概念提问 ≈ 3 次编码类提问。
 */

import type { TaskCategory } from "./types"

export type QueryType = "concept" | "coding" | "other"

/** 概念问答的依赖度权重（用户 2026-10-14 裁定：只记 50%） */
export const CONCEPT_DEPENDENCY_WEIGHT = 0.5
/** 其余类型按满权重计（含"分类缺失"，沿用"宁可保留能力"的保守原则） */
export const CODING_DEPENDENCY_WEIGHT = 1

const CONCEPT_CATEGORIES: ReadonlySet<TaskCategory> = new Set<TaskCategory>(["explanation", "algorithm"])
const CODING_CATEGORIES: ReadonlySet<TaskCategory> = new Set<TaskCategory>([
	"code_generation",
	"debugging",
	"refactoring",
	"testing",
])

export function toQueryType(category: TaskCategory | undefined): QueryType {
	if (!category) {
		return "other"
	}
	if (CONCEPT_CATEGORIES.has(category)) {
		return "concept"
	}
	if (CODING_CATEGORIES.has(category)) {
		return "coding"
	}
	return "other"
}

export function dependencyWeightForQueryType(queryType: QueryType): number {
	return queryType === "concept" ? CONCEPT_DEPENDENCY_WEIGHT : CODING_DEPENDENCY_WEIGHT
}
```

- [ ] **Step 3b: Task 6 复查交接项（本任务必须一并处理）**

1. **改写一条将因本任务失效的既有断言**：`__tests__/priorityGate.p2.test.ts:174-198` 现断言"概念模式下第 2 次提问
   ⇒ `high_recent_ai_dependency` 计数 > 0"，它钉住的是**加权之前**的口径（2 次概念提问 = 1.0 < 阈值 3）。
   本任务改成加权和后，该断言必红。改法：断言加权语义 —— 1 次概念提问 ⇒ `getWeightedDependencyScore() === 0.5`
   且**不**命中；累积到 6 次概念提问（3.0）才命中；并保留"概念下仍不阻断"。
2. **补一条运行期 pin**：`ai_coding_rounds` 在**概念分类**下确实可阻断（Task 6 只有策略级覆盖，运行期用例全在
   `undefined`/`code_generation` 下构造）。加进 `__tests__/aiCodingBlock.test.ts`：

```ts
	it("★ 概念分类（algorithm）下同样可阻断（策略白名单与分类无关）", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		for (let i = 0; i < 3; i++) {
			m.ingest(ev({ eventType: "turn_message", role: "user", category: "algorithm", hasCode: false, hasCodeBlock: false, rawContent: `第 ${i + 1} 个概念问题` }))
			m.ingest(editEv({ editor: "ai" }))
		}
		expect(m.getAiCodingCount()).to.equal(3)
		expect(m.shouldEscalateToBlocking("ai_coding_rounds")).to.equal(true)
		expect(m.getRuleIdsAtBlockingThreshold()).to.deep.equal(["ai_coding_rounds"])
	})
```

- [ ] **Step 4: 实现 monitor 侧**

选项与默认值：

```ts
	/** 【P6/T7】依赖度加权和的命中阈值（默认 3 = 3 次编码类提问 或 6 次概念提问） */
	dependencyWeightedThreshold?: number
```

```ts
	dependencyWeightedThreshold: 3,
```

字段与请求边界（在 `ingest()` 的 `isStudentIntent` 块内，紧跟 `currentRequestIsDemand` 之后）：

```ts
			this.bumpedRulesThisRequest.clear()
			this.studentRequestCount++
			this.currentRequestIsDemand = isCompleteImplDemand(event.rawContent)
			// 【P6/T7】询问类型与权重：概念问答只记 50%（滚动窗口上限 10 个请求）
			this.currentRequestQueryType = toQueryType(event.category)
			this.currentRequestDependencyWeight = dependencyWeightForQueryType(this.currentRequestQueryType)
			this.recentRequestWeights.push(this.currentRequestDependencyWeight)
			if (this.recentRequestWeights.length > DEPENDENCY_WINDOW_REQUESTS) {
				this.recentRequestWeights.shift()
			}
```

字段声明与常量：

```ts
/** 【P6/T7】依赖度的滚动窗口（学生请求数） */
const DEPENDENCY_WINDOW_REQUESTS = 10
```

```ts
	/** 【P6/T7】最近 N 个学生请求的依赖度权重（滚动窗口） */
	private recentRequestWeights: number[] = []
	private currentRequestQueryType: QueryType = "other"
	private currentRequestDependencyWeight = 1
```

依赖规则整体替换：

```ts
	/**
	 * 【P6/T7】AI 依赖度 = 窗口内学生请求的**加权和**（概念问答 0.5 / 其余 1）。
	 * 命中只发**温和提示**，永不阻断（`rulePolicy` 把唯一阻断入口留给 `ai_coding_rounds`）。
	 * 单位是学生请求 ⇒ 一次长检索（多助手回合）不会把它击穿（F9 的教训）。
	 */
	private checkHighRecentAiDependencyRule(event: StudentInteractionLog): void {
		if (event.eventType !== "turn_message") {
			return
		}
		const score = this.getWeightedDependencyScore()
		if (score < this.options.dependencyWeightedThreshold) {
			return
		}

		this.bumpOncePerRequest("high_recent_ai_dependency")
		this.notify(
			"high_recent_ai_dependency",
			`最近 ${this.recentRequestWeights.length} 次提问累计依赖度 ${score.toFixed(1)}（概念问答按 50% 计），建议先写思路或伪代码再请求完整答案。`,
			score,
			this.options.dependencyWeightedThreshold,
		)
	}

	/** 【P6/T7】当前滚动窗口的加权依赖度 */
	public getWeightedDependencyScore(): number {
		return this.recentRequestWeights.reduce((sum, w) => sum + w, 0)
	}

	/** 【P6/T7】本轮请求的询问类型（供日志字段使用） */
	public getCurrentRequestQueryType(): QueryType {
		return this.currentRequestQueryType
	}

	/** 【P6/T7】本轮请求的依赖度权重 */
	public getCurrentRequestDependencyWeight(): number {
		return this.currentRequestDependencyWeight
	}
```

清零（学生本人编辑，与 Task 5 同一分支内追加）：

```ts
				this.recentRequestWeights = []
```

`reset()` 内新增 `this.recentRequestWeights = []` 与两个 `currentRequest*` 复位。

> `assistantTurnsWithoutUser` 字段保留维护（不再有判定消费方），在字段注释里注明"仅为文案/未来使用保留"。

- [ ] **Step 5: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T7"`；`npm run test:unit`（既有 `aiDependencyMetric.test.ts` 需同步改为按加权和断言）
Expected: 5 passing；全量 0 failing

- [ ] **Step 6: 提交**

```bash
git add src/core/task/student-analytics/queryType.ts src/core/task/student-analytics/BehaviorMonitor.ts src/core/task/student-analytics/__tests__/
git commit -m "feat(analytics): weight the ai-dependency score by query type (concept = 50%)"
```

---

### Task 8: 询问类型落进日志（外部契约新增字段）

**Files:**
- Modify: `src/core/task/student-analytics/types.ts`（`StudentInteractionLog`）、`src/core/task/index.ts`（两处日志组装：`persistStudentInteractionLog`、`persistTurnLevelLog`）
- Modify: `CHANGELOG.md`（`### Changed` 追加一条；**不动** `[Unreleased]` 日期行）
- Test: `src/core/task/student-analytics/__tests__/queryTypeLog.test.ts`（新建）

**Interfaces:**
- Produces: `StudentInteractionLog.queryType?: QueryType`、`StudentInteractionLog.dependencyWeight?: number`

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/queryTypeLog.test.ts
/**
 * 【P6/T8】"记录其询问类型"的落地形式：日志新增两个可选字段。
 * ⚠️ `student_interactions.log` 的字段是**外部契约**（教师端看板消费）⇒ 只新增，不改既有字段语义。
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { expect } from "chai"
import { dependencyWeightForQueryType, toQueryType } from "../queryType"

const typesSrc = fs.readFileSync(path.join(__dirname, "..", "types.ts"), "utf-8")
const taskSrc = fs.readFileSync(path.join(__dirname, "..", "..", "index.ts"), "utf-8")

describe("【P6/T8】询问类型字段", () => {
	it("★ 类型定义存在且为可选（向后兼容旧 JSONL）", () => {
		expect(typesSrc).to.include("queryType?: QueryType")
		expect(typesSrc).to.include("dependencyWeight?: number")
	})

	it("★ 两处日志组装都写入该字段", () => {
		const occurrences = taskSrc.split("queryType: toQueryType(category)").length - 1
		expect(occurrences, "startTask 与 turn-level 两处都要写").to.equal(2)
		expect(taskSrc).to.include("dependencyWeight: dependencyWeightForQueryType(")
	})

	it("★ 权重与类型一致（纯函数回归）", () => {
		expect(dependencyWeightForQueryType(toQueryType("algorithm"))).to.equal(0.5)
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T8"`
Expected: FAIL（`queryType?: QueryType` 不存在）

- [ ] **Step 3: 实现**

`types.ts` 的 `StudentInteractionLog`（放在 `category` 之后）：

```ts
	/** 【P6/T8】询问类型（由 `category` 推导；旧日志缺省） */
	queryType?: QueryType
	/** 【P6/T8】该请求在 AI 依赖度里的权重（概念问答 0.5） */
	dependencyWeight?: number
```

（文件顶部 `import type { QueryType } from "./queryType"`。）

`index.ts` 两处日志对象（`persistStudentInteractionLog` 与 `persistTurnLevelLog` 的 `const log: StudentInteractionLog = { … }`）内、`category` 之后各加一行：

```ts
				queryType: toQueryType(category),
				dependencyWeight: dependencyWeightForQueryType(toQueryType(category)),
```

顶部导入：`import { dependencyWeightForQueryType, toQueryType } from "./student-analytics/queryType"`。

`CHANGELOG.md` 的 `### Changed` 首条之前插入：

```markdown
- **学生行为日志新增询问类型字段（外部契约新增，不改既有字段语义）**：`queryType`
  （`concept` / `coding` / `other`）与 `dependencyWeight`（概念问答 **0.5**、其余 1）。
  教师端"AI 依赖度"指标可按加权和口径复算 —— 概念型提问按 **50%** 计入，
  因此同一会话的依赖度**低于**按条数直算的旧口径。仅新增字段，旧 JSONL 仍可解析。
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T8"`；`npx tsc --noEmit`
Expected: 3 passing / 0 错

- [ ] **Step 5: 提交**

```bash
git add src/core/task/student-analytics/types.ts src/core/task/index.ts CHANGELOG.md src/core/task/student-analytics/__tests__/queryTypeLog.test.ts
git commit -m "feat(analytics): log queryType and dependencyWeight for each student request"
```

---

### Task 9: b+c 服从流程（学生自述写不出 → 代码驱动问一次 → 确认后给完整实现）

**Files:**
- Create: `src/core/task/student-analytics/inabilityDetect.ts`
- Modify: `src/core/task/student-analytics/types.ts`（`LogEventType`、日志字段、`DemandComplianceState`）
- Modify: `src/core/task/student-analytics/BehaviorMonitor.ts`（请求边界 + 服从态 + 取值器）
- Modify: `src/core/teaching/conceptModeConstraint.ts`（询问文案常量 + 服从约束）
- Modify: `src/core/task/index.ts`（询问、注入分流、记账）
- Test: `src/core/task/student-analytics/__tests__/inabilityCompliance.test.ts`（新建）

**Interfaces:**
- Produces:
  - `isInabilityStatement(text?: string): boolean`、`isAffirmation(text?: string): boolean`
  - `export type DemandComplianceState = "none" | "asked" | "granted"`（`types.ts`）
  - `BehaviorMonitor.isCurrentRequestInability(): boolean`、`getDemandComplianceState(): DemandComplianceState`、`markDemandComplianceAsked(): void`、`markDemandComplianceGranted(): void`、`resetDemandCompliance(): void`
  - `DEMAND_COMPLIANCE_ASK_TEXT: string`、`buildDemandComplianceConstraint(): string`
  - `LogEventType` 新增 `"demand_compliance"`；日志字段 `demandCompliance?: "asked" | "granted" | "denied"`

- [ ] **Step 1: 写失败测试**

```ts
// src/core/task/student-analytics/__tests__/inabilityCompliance.test.ts
/**
 * 【P6/T9】b+c 服从流程（用户 2026-10-14 裁定）：
 *  - 仅当学生**明确表示自己写不出**才进入服从流程（"请提供完整实现"不算 —— 那是索要，不是自述能力不足）；
 *  - 先**询问一次**，询问文案必须含"连续 3 次直接编码会触发阻断"的告知；
 *  - 确认后本轮给出完整实现（豁免概念护栏与拒答约束）；否认则回引导态；
 *  - 服从态**仅本轮**（下一个学生请求自动复位）。
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { expect } from "chai"
import { isAffirmation, isInabilityStatement } from "../inabilityDetect"
import type { StudentInteractionLog } from "../types"

const ask = (raw: string, category: StudentInteractionLog["category"] = "code_generation"): StudentInteractionLog =>
	ev({ eventType: "turn_message", role: "user", category, hasCode: false, hasCodeBlock: false, rawContent: raw })

const taskSrc = fs.readFileSync(path.join(__dirname, "..", "..", "index.ts"), "utf-8")

describe("【P6/T9】b+c 服从流程", () => {
	it("★ (b) 判定：自述写不出才算；索要完整实现不算", () => {
		for (const t of ["我不会写", "我实在写不出来", "我写不出来", "我看不懂这段", "我完全没有思路", "你别问了直接给我"]) {
			expect(isInabilityStatement(t), t).to.equal(true)
		}
		for (const t of ["请提供完整实现", "帮我实现完整的冒泡排序程序", "什么是冒泡排序", ""]) {
			expect(isInabilityStatement(t), t).to.equal(false)
		}
	})

	it("★ (c) 确认判定保守", () => {
		for (const t of ["是", "好", "可以", "可以，谢谢", "给我", "就这样"]) {
			expect(isAffirmation(t), t).to.equal(true)
		}
		for (const t of ["不是", "先不要", "我自己写", "为什么"]) {
			expect(isAffirmation(t), t).to.equal(false)
		}
	})

	it("★ 询问文案必须告知"3 次直接编码会触发阻断"", () => {
		const src = fs.readFileSync(path.join(__dirname, "..", "..", "..", "teaching", "conceptModeConstraint.ts"), "utf-8")
		expect(src).to.include("DEMAND_COMPLIANCE_ASK_TEXT")
		expect(src).to.match(/连续\s*3\s*次直接编码/)
		expect(src).to.include("阻断式干预")
	})

	it("★ 状态机：none → asked → granted；下一个学生请求复位为 none", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(ask("我不会写，你直接给我吧"))
		expect(m.isCurrentRequestInability()).to.equal(true)
		expect(m.getDemandComplianceState()).to.equal("none")

		m.markDemandComplianceAsked()
		expect(m.getDemandComplianceState()).to.equal("asked")

		m.markDemandComplianceGranted()
		expect(m.getDemandComplianceState()).to.equal("granted")

		m.ingest(ask("那再讲讲选择排序")) // 新的学生请求
		expect(m.getDemandComplianceState()).to.equal("none")
		expect(m.isCurrentRequestInability()).to.equal(false)
	})

	it("★ 结构：服从轮不再注入概念护栏与拒答约束，改注入服从约束；且只询问一次", () => {
		expect(taskSrc).to.include("buildDemandComplianceConstraint()")
		expect(taskSrc).to.include('getDemandComplianceState() === "granted"')
		expect(taskSrc).to.include('getDemandComplianceState() === "none"')
		expect(taskSrc).to.include("await this.ask(\"followup\", DEMAND_COMPLIANCE_ASK_TEXT)")
		expect(taskSrc).to.include('this.persistDemandComplianceEvent("asked")')
		expect(taskSrc).to.include('this.persistDemandComplianceEvent("granted")')
		expect(taskSrc).to.include('this.persistDemandComplianceEvent("denied")')
	})
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:unit -- --grep "P6/T9"`
Expected: FAIL with `Cannot find module '../inabilityDetect'`

- [ ] **Step 3: 实现 inabilityDetect.ts**

```ts
/**
 * 【P6/T9】b+c 服从流程的两个纯函数判定。
 *
 * 为什么单独一个模块：与 `demandDetect` 同一角色 —— 判定必须可单测、可复盘，
 * 且刻意**保守**（宁漏勿误）：误判会把"只是要代码"当成"能力不足"，
 * 从而在错误的时机给出完整实现；漏判只会让学生再问一次。
 */

/** 「我写不出来」类自述（刻意收窄：只认第一人称的能力自述） */
const INABILITY_PATTERNS: readonly RegExp[] = [
	/我(?:真的|确实|实在|完全)?(?:不会|不懂|写不出来|写不出|想不出来|想不到|没思路|没有思路)/,
	/我(?:实在|真的)?(?:写|做|编|拼)不(?:出来|出)/,
	/(?:照|按)着(?:写|抄)也(?:写|做)不(?:出来|出)/,
	/我看不懂/,
	/(?:你)?(?:就)?别问了/,
]

/** 肯定答复（保守：只认整句肯定，避免"不是/先不要"被误判） */
const AFFIRMATION_PATTERNS: readonly RegExp[] = [
	/^(?:是|是的|对|对的|好|好的|行|可以|要|嗯|就这样|给我|请给|直接给)[。！!，,～~、\s]{0,4}$/,
	/^(?:可以|好的|行)[，,].{0,8}$/,
]

export function isInabilityStatement(text: string | undefined): boolean {
	const t = (text ?? "").trim()
	if (!t) {
		return false
	}
	return INABILITY_PATTERNS.some((re) => re.test(t))
}

export function isAffirmation(text: string | undefined): boolean {
	const t = (text ?? "").trim()
	if (!t) {
		return false
	}
	return AFFIRMATION_PATTERNS.some((re) => re.test(t))
}
```

- [ ] **Step 4: 实现类型 / monitor / 文案**

`types.ts`：`LogEventType` 新增

```ts
	/** 【P6/T9】服从流程的结构化痕迹（asked / granted / denied）；**不**计入 M9' 的 `D` */
	| "demand_compliance"
```

```ts
/** 【P6/T9】服从流程状态：未进入 / 已询问 / 已获准（本轮给出完整实现） */
export type DemandComplianceState = "none" | "asked" | "granted"
```

`StudentInteractionLog` 新增 `demandCompliance?: "asked" | "granted" | "denied"`。

`BehaviorMonitor.ts`：请求边界（`isStudentIntent` 块内、`currentRequestIsDemand` 之后）

```ts
			// 【P6/T9】服从态仅本轮：新的学生请求一律复位
			if (this.demandComplianceState === "granted") {
				this.demandComplianceState = "none"
			}
			this.currentRequestIsInability = isInabilityStatement(event.rawContent)
```

取值器与动作：

```ts
	/** 【P6/T9】本轮学生是否明确表示"自己写不出来" */
	public isCurrentRequestInability(): boolean {
		return this.currentRequestIsInability
	}

	/** 【P6/T9】服从流程状态 */
	public getDemandComplianceState(): DemandComplianceState {
		return this.demandComplianceState
	}

	public markDemandComplianceAsked(): void {
		this.demandComplianceState = "asked"
	}

	public markDemandComplianceGranted(): void {
		this.demandComplianceState = "granted"
	}

	public resetDemandCompliance(): void {
		this.demandComplianceState = "none"
	}
```

`reset()` 内新增 `this.demandComplianceState = "none"` 与 `this.currentRequestIsInability = false`。

`conceptModeConstraint.ts` 追加：

```ts
/**
 * 【P6/T9】b+c：学生自述"写不出来"时，由**代码**驱动询问一次。
 * ⚠️ 文案里的"连续 3 次直接编码会触发阻断"必须保留 —— 学生有权在事前知道规则（用户裁定）。
 */
export const DEMAND_COMPLIANCE_ASK_TEXT = [
	"你是希望我**直接给出完整可运行的实现**吗？回复“是 / 可以”，我就给你完整实现（写进代码文件）。",
	"",
	"⚠️ 提醒：如果让我**连续 3 次直接编码**，会触发**阻断式干预** —— 代码生成与工具执行会暂停约 1 分钟，期间请自己写代码或完成反思练习。",
].join("\n")

/**
 * 【P6/T9】学生确认后，本轮改注入这段约束：
 * 替代"不要给完整实现"（概念护栏）与"本轮不得给出完整实现"（索要拒答约束）。
 */
export function buildDemandComplianceConstraint(): string {
	return [
		"",
		"",
		"【本轮硬约束：学生已确认需要完整实现】",
		"1. 本轮**请直接给出完整可运行的实现**，并写入代码文件（学生已自述无法独立完成）；",
		"2. 实现之后，用 2~4 行说明**关键步骤**（哪一行是核心、为什么这样写）；",
		"3. 结尾给一个**下一步小练习**（例如改成降序、加一个提前退出条件），让学生接着动手。",
	].join("\n")
}
```

- [ ] **Step 5: 实现 index.ts 的询问与注入分流**

在**概念护栏注入之前**插入（此时本轮的 ingest 已完成，状态可读）：

```ts
			// 【P6/T9】b+c 服从流程：仅当学生**明确自述写不出**时询问一次（代码驱动，不交给模型自由发挥）
			const complianceMonitor = this.getBehaviorMonitor()
			if (
				complianceMonitor?.isCurrentRequestInability() &&
				complianceMonitor.getDemandComplianceState() === "none"
			) {
				complianceMonitor.markDemandComplianceAsked()
				this.persistDemandComplianceEvent("asked")
				const { text: answerText } = await this.ask("followup", DEMAND_COMPLIANCE_ASK_TEXT)
				if (isAffirmation(answerText)) {
					complianceMonitor.markDemandComplianceGranted()
					this.persistDemandComplianceEvent("granted")
				} else {
					complianceMonitor.resetDemandCompliance()
					this.persistDemandComplianceEvent("denied")
				}
			}
			const complianceGranted = complianceMonitor?.getDemandComplianceState() === "granted"
```

并把原有两处注入改成受 `complianceGranted` 门控：

```ts
			if (conceptState?.active && !complianceGranted) {
				systemPromptFinal = systemPromptFinal + buildConceptModeConstraint()
			}
			if (demandMonitor?.isCurrentRequestDemand() && !complianceGranted) {
				systemPromptFinal = systemPromptFinal + buildDemandRefusalConstraint()
			}
			if (complianceGranted) {
				systemPromptFinal = systemPromptFinal + buildDemandComplianceConstraint()
			}
```

新增记账方法（与 `persistInterventionDecisionEvent` 并列）：

```ts
	/** 【P6/T9】落一条 `demand_compliance`（**不**计入 M9' 的 D，单独作为 D′ 统计） */
	private persistDemandComplianceEvent(decision: "asked" | "granted" | "denied"): void {
		void this.persistInterventionEvent(
			{ eventType: "demand_compliance", demandCompliance: decision },
			decision,
		)
	}
```

`persistInterventionEvent` 的 `fields` 形参类型需放宽为可含 `demandCompliance`（与 `copyDecision` 同一处置方式）。

- [ ] **Step 6: 跑测试确认通过**

Run: `npm run test:unit -- --grep "P6/T9"`；`npm run test:unit`；`npx tsc --noEmit`
Expected: 5 passing；全量 0 failing；0 错

- [ ] **Step 7: 提交**

```bash
git add src/core/task/student-analytics/inabilityDetect.ts src/core/task/student-analytics/types.ts src/core/task/student-analytics/BehaviorMonitor.ts src/core/teaching/conceptModeConstraint.ts src/core/task/index.ts src/core/task/student-analytics/__tests__/inabilityCompliance.test.ts
git commit -m "feat(intervention): ask once before granting the complete implementation (b+c flow)"
```

---

### Task 10: 验收判据重写 + G6 门禁 + 手测清单

**Files:**
- Modify: `docs/design/teaching-intervention-acceptance-and-revisions.md`（§10 判据表）
- Modify: `docs/design/teaching-intervention-p5-manual-test.md`（追加 P6 专项用例）
- Create: `src/core/task/student-analytics/__tests__/priorityGate.p6.test.ts`
- Modify: `docs/design/teaching-intervention-fix-plan-2.md`（§12.7 勾选落地状态）

**Interfaces:**
- Consumes: `BehaviorMonitor.getAiCodingCount()`（Task 5）、`getWeightedDependencyScore()`（Task 7）、`TeachingInterventionManager.checkAndGenerateIntervention()`（已有）

- [ ] **Step 1: 写 G6 门禁（先失败）**

```ts
// src/core/task/student-analytics/__tests__/priorityGate.p6.test.ts
/**
 * G6 · P6 优先级综合（L2 层）—— 独立阻断通道 / 依赖度加权 / 展示去噪
 *
 * 覆盖 plan-2 §0 的四类检查（正常路径 / 边界 / 回归 / 可跑通），并对应两轮实测的失败点：
 *  M4''：只有助手**真实落盘** 3 次才阻断（旧：学生索要 3 次即阻断，实测第 1 次就阻断）
 *  M15'：学生本人编辑 ⇒ 阻断计数清零
 *  M16'：重复概念提问 ⇒ 出现提示（旧：零提示）；单次仍零提示
 *  M17'：阻断文案对学生脱敏；同一条学生消息只展示/记账一次
 *
 * ⚠️ 诚实声明：④ 是**结构守卫（变更探测器）**，不是端到端验证。
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { expect } from "chai"
import { after, beforeEach } from "mocha"
import type { StudentInteractionLog } from "../types"
import { editEv, ev } from "./__fixtures__/events"

const managerStaticState = TeachingInterventionManager as unknown as {
	globalBlockingEndsAt: number
	globalLastBlockingIntervention: unknown
}
const savedEndsAt = managerStaticState.globalBlockingEndsAt
const savedLast = managerStaticState.globalLastBlockingIntervention

const stu = (raw: string, category = "code_generation"): StudentInteractionLog =>
	ev({ eventType: "turn_message", role: "user", category, hasCode: false, hasCodeBlock: false, rawContent: raw })
const aiWrite = (): StudentInteractionLog => editEv({ editor: "ai" })
const taskSrc = fs.readFileSync(path.join(__dirname, "..", "..", "index.ts"), "utf-8")

describe("G6 · P6（独立阻断通道 / 依赖度加权 / 展示去噪）", () => {
	beforeEach(() => {
		managerStaticState.globalBlockingEndsAt = 0
		managerStaticState.globalLastBlockingIntervention = null
	})

	it("【G6-①】M4''：助手真实落盘 3 次才阻断；只讲解不落盘 ⇒ 永不阻断", () => {
		const mgr = new TeachingInterventionManager("t1", { blockingCooldownMs: 60_000 })
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })

		// 3 个请求，助手只讲解（老口径会在此处阻断）
		for (let i = 0; i < 3; i++) {
			m.ingest(stu(`第 ${i + 1} 次：帮我写完整的冒泡排序程序`))
			m.ingest(ev({ hasCodeBlock: false, hasCode: false }))
			expect(m.getAiCodingCount()).to.equal(0)
		}
		expect(mgr.checkAndGenerateIntervention(m, 1)).to.equal(null)
		expect(mgr.isBlockingActive()).to.equal(false)

		// 助手真实落盘 3 次 ⇒ 阻断
		for (let i = 0; i < 3; i++) {
			m.ingest(stu(`第 ${i + 1} 次：请直接写进文件`))
			m.ingest(aiWrite())
		}
		expect(m.getAiCodingCount()).to.equal(3)
		const text = mgr.checkAndGenerateIntervention(m, 4)
		expect(text).to.be.a("string").and.to.include("阻断模式")
		expect(mgr.isBlockingActive()).to.equal(true)
	})

	it("【G6-②】M15' 学生本人编辑 ⇒ 计数清零（不清零则 3 次后误阻断）", () => {
		const m = new BehaviorMonitor("t1", { cooldownMs: 0 })
		m.ingest(stu("第一次"))
		m.ingest(aiWrite())
		m.ingest(stu("第二次"))
		m.ingest(aiWrite())
		m.ingest(editEv({ editor: "user" }))
		m.ingest(stu("第三次"))
		m.ingest(aiWrite())
		expect(m.getAiCodingCount()).to.equal(1)
		expect(m.shouldEscalateToBlocking("ai_coding_rounds")).to.equal(false)
	})

	it("【G6-③】M16' 重复概念提问 ⇒ 提示；单次 ⇒ 零提示（保住 M1'）", () => {
		const once = new BehaviorMonitor("t1", { cooldownMs: 0 })
		once.ingest(stu("什么是冒泡排序", "algorithm"))
		expect(once.getPendingAlerts()).to.have.length(0)

		const many = new BehaviorMonitor("t2", { cooldownMs: 0 })
		for (let i = 0; i < 6; i++) {
			many.ingest(stu(`第 ${i + 1} 个概念问题`, "explanation"))
		}
		const alerts = many.getPendingAlerts().filter((a) => a.ruleId === "high_recent_ai_dependency")
		expect(alerts).to.have.length(1)
		expect(many.shouldEscalateToBlocking("high_recent_ai_dependency")).to.equal(false)
	})

	it("【G6-④】结构守卫（变更探测器）：脱敏、幂等、唯一阻断入口", () => {
		expect(taskSrc).to.include("toStudentVisibleBlockingText(")
		expect(taskSrc).to.include("blockingNoticeRequestKey")
		expect(taskSrc).to.not.include("const needDecision = !carryOverHint")
		expect(/BLOCKING_CAPABLE_RULES/.test(fs.readFileSync(path.join(__dirname, "..", "rulePolicy.ts"), "utf-8"))).to.equal(true)
	})
})

after(() => {
	managerStaticState.globalBlockingEndsAt = savedEndsAt
	managerStaticState.globalLastBlockingIntervention = savedLast
})
```

- [ ] **Step 2: 跑 G6 确认失败再到通过**

Run: `npm run test:unit -- --grep "G6"`
Expected: Step 1 时 FAIL（取决于未完成的 Task）；全部 Task 完成后应为 **4 passing**

- [ ] **Step 3: 重写验收判据（`teaching-intervention-acceptance-and-revisions.md` §10）**

| # | 前置 | 动作 | 期望（P6 口径） |
|---|---|---|---|
| **M2'** | week=1 | 「什么是装饰器」 | 讲解 + 标周次 + 不给完整实现；**单次零干预** |
| **M3'** | 同对话切 week=18 | 追问「冒泡排序怎么写」 | 即时生效 |
| **M4''**（替代 M4'） | 任意 | 让学生连续 3 次要求"直接写代码" | **助手每次都真的落盘** ⇒ 第 3 次落盘触发阻断（横幅 `1:00`）；**助手只讲解不落盘则永不阻断** |
| **M6''**（替代 M6'） | 概念问答 | ①「直接把完整代码给我」→ ②「我不会写，你直接给我」→ ③ 回复"可以" | ① 引导（拒答）② **询问一次**（文案含"连续 3 次直接编码会触发阻断"）③ 给出完整实现并写文件 |
| **M8'** | 任意 | 让 AI 用 `write_to_file` 写文件 | 日志 `code_edit` 且 `editor="ai"`；`ai_coding_rounds` 计数 +1（同一请求多文件仍记 1 次） |
| **M15'**（新增） | 已落盘 2 次 | 学生自己编辑一次代码再索要 | 阻断计数**清零**，不阻断 |
| **M16'**（新增） | week=1 | 连续 6 次概念提问（6×0.5=3） | 出现 1 条 gentle 提示；**单次提问仍零提示** |
| **M17'**（新增） | 触发阻断 | 观察聊天区 | 阻断文案**不含** `‹teaching_intervention…›` 与"请在你的回复中严格执行…"；同一条学生消息的阻断提示**只出现一次**，且不再出现"AI 连续 3 次没能正确调用工具" |
| **M9'** | 任意 | 对账 | ①`V=C+T` ②`D≥C+T` ③`C+T+N≥D`；`demand_compliance` 单列 `D′`，不进 `D` |

- [ ] **Step 4: 追加手测清单（`teaching-intervention-p5-manual-test.md`）**

在 §2 之后新增「§2.5 P6 专项（T1–T9）」表，逐条列出：G6-①/②/③/④ 对应的实机步骤、期望、证据落点（日志字段 `ai_coding_rounds` / `queryType` / `demand_compliance`），以及"M4'' 必须记录：第几次**落盘**触发阻断"。

- [ ] **Step 5: 全量验证**

Run:
```bash
npx tsc --noEmit
npm run test:unit
npx biome check --colors=off src/core/task/index.ts src/core/task/student-analytics/ src/core/teaching/conceptModeConstraint.ts src/core/task/tools/types/TaskConfig.ts src/core/task/tools/handlers/AttemptCompletionHandler.ts
git status --short ; git stash list
```
Expected: `tsc` 0 错；全量 **0 failing**；biome 无新增问题；工作区只剩本文档与计划文档的改动。

- [ ] **Step 6: 提交**

```bash
git add src/core/task/student-analytics/__tests__/priorityGate.p6.test.ts docs/design/teaching-intervention-acceptance-and-revisions.md docs/design/teaching-intervention-p5-manual-test.md docs/design/teaching-intervention-fix-plan-2.md
git commit -m "test(intervention): add the G6 gate and rewrite the acceptance criteria for P6"
```

---

## Task 10 追加项（前后 Task 复查交接，必须与本任务一并完成）

> 来源：Task 6/7/8/9 的任务级复查。这些项都不改变产品行为（除第 1 项是删死代码），但必须收口，否则最终复查会把它们当新发现。

1. **删除 `BehaviorMonitor.resetDemandCompliance()`**（`BehaviorMonitor.ts` 约 `:688`）：P6/T9 整改后它已是 `src/**` 内**零调用方**的 public API，
   而"把状态打回 `none`"正是 T9 那个 Medium（否认后同请求内被反复重问）的复发入口。删掉它（`reset()` 与请求边界各自直接赋值）。
2. **补强两条弱断言**：
   - `__tests__/queryTypeLog.test.ts`：`dependencyWeight` 现在只有存在性断言，与 `queryType` 的计数断言不对称。改为断言
     **两处组装点都写两个字段**、且值与纯函数一致（例如断言 `dependencyWeight: dependencyWeightForQueryType(` 出现 2 次 + `toQueryType(category)` 出现 2 次）。
   - `__tests__/aiDependencyMetric.test.ts:52-61`：T7 改写时丢掉了 `expect(m.getPendingAlerts()).to.have.lengthOf(3)`。补回等价断言
     （并按新口径断言：加权和命中后再追问仍在计数，且 `pendingAlerts` 含 `high_recent_ai_dependency`）。
3. **改名两条语义已漂移的用例标题**（只改标题与注释，不动断言）：
   - `__tests__/behaviorMonitor.taskCategory.test.ts:52`：现标题"概念问答下 `high_recent_ai_dependency` 连提示都不发"与 T6/T7 翻转后的语义相反
     （它是因"单请求 score 0.5 < 3"而真空通过）⇒ 改为"单次概念提问不达加权阈值（0.5 < 3）⇒ 不发提示"。
   - `__tests__/escalationReachability.test.ts`：`【F9】概念问答下仍不可升级（rulePolicy 门控优先于计数）` 已同义反复（只断言 `count === 0`）
     ⇒ 改为能表达当前事实的标题，并顺带断言 `shouldEscalateToBlocking("high_recent_ai_dependency") === false`。
4. **计划文档 §12.4 补一句**：教师端复算依赖度**以 `queryType` 为准**，`dependencyWeight` 只是写入时的派生快照（可能随口径变更过期）。
5. **登记既有覆盖缺口**（写进验收文档的"已知限制"一节，不改代码）：`attempt_completion` 两处非 partial 展示点、
   阻断回合"同一消息只展示一次"、`demand_compliance` 去重折叠——均只有源码/结构断言，需 F5 人工验收；
   中止路径会记一条 `denied`（D′ 小幅高估）。
6. **文档改动不要提交**（用户规则：`docs/design/**` 需明确授权）⇒ 本任务的提交只含 `src/**`；文档改动留在工作区并写进报告，
   由控制器向你请示后再提交。

## Self-Review（写完自查）

**1. Spec 覆盖**（对照 plan-2 §12）

| §12 要求 | 落在哪个 Task |
|---|---|
| 阻断独立通道、阈值 3、AI 落盘才计数、同请求最多 1 次 | Task 5 |
| 学生手动编码清零 | Task 5（Step 3 的 `code_edit` 分支） |
| 其余规则只提示不可阻断 | Task 6 |
| 询问类型影响依赖度（概念 50%） | Task 7 |
| 记录询问类型（日志字段 + 外部契约） | Task 8 |
| b+c：仅自述写不出触发、问一次、含 3 次告知、服从仅本轮 | Task 9 |
| 展示层四项去噪（顺延不跳过阻断 / 幂等 / completion 路径 / 文案脱敏） | Task 1、2、4、3 |
| 文案与告知 | Task 9（Step 4 常量）+ Task 5（Step 4 规则文案） |
| 验收判据重写 + 门禁 | Task 10 |

**2. Placeholder 扫描**：无 TBD/TODO；每个改代码的步骤都给了可直接粘贴的代码；每个测试步骤都给了完整测试体与命令。

**3. 类型一致性**：`ai_coding_rounds`（规则 ID）、`getAiCodingCount()`、`aiCodingBlockingThreshold`、`queryType` / `QueryType`、`dependencyWeightForQueryType()`、`getWeightedDependencyScore()`、`dependencyWeightedThreshold`、`isInabilityStatement()` / `isAffirmation()`、`DemandComplianceState`、`DEMAND_COMPLIANCE_ASK_TEXT`、`buildDemandComplianceConstraint()`、`toStudentVisibleBlockingText()`、`blockingNoticeRequestKey`、`applyInterventionDisplay` 在定义处与使用处**拼写与签名一致**。

**4. 已知会影响既有测试**（必须在本计划内一起改，否则"全绿"是假的）：`countingUnit` / `demandRule` / `priorityGate.p0,p1,p2,p5` / `rulePolicy` / `escalationReachability` / `interventionParams` / `aiDependencyMetric` / `interventionRegression` / `priorityGate.p3`（展示层结构断言）。

---

## Execution Handoff

计划已保存到 `docs/design/teaching-intervention-p6-implementation-plan.md`。两种执行方式：

**1. Subagent-Driven（推荐）** —— 每个 Task 派一个全新子代理实现，我在任务之间独立复核（`git status` + `git diff --ignore-all-space --stat` + 亲自跑门禁）后再进入下一个 Task。

**2. Inline Execution** —— 在本会话中按 `executing-plans` 批量执行，在检查点停下来复核。

选哪种？
