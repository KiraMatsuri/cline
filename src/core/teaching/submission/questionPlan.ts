/**
 * 题数计划（P2 / 设计 §8.2）
 *
 * 旧的 QuestionCountPolicy 只看「代码多少行、描述多少字」这类全局信号，题数只能是 3/4/5，
 * 而且所有题都平摊 —— 6 个实验任务也只出 5 道，题目自然贴着代码细节。
 * 这里改成按指导书任务分配：每个任务 1-4 道（任务越复杂越多），再加 1-3 道代码/日志题，
 * 总量夹到 [3, maxTotal]（默认上限 30）。
 *
 * 为什么超限要「按复杂度最低的任务轮转 −1」：不能把题从最复杂的任务上砍掉 —— 那正是最
 * 需要考察的部分；也不能一直砍同一个任务，否则它在题数分布上被系统性歧视，所以要轮转。
 */
import { decideQuestionCount } from "./QuestionCountPolicy"
import type { GuideTask, GuideTaskDifficulty } from "./guideTaskPlanner"
import type { QuestionSignals } from "./thinkingQuestions"

export interface QuestionPlanPolicy {
	/** 默认 30 */
	maxTotal?: number
	/** 每个任务上限，默认 4 */
	maxPerTask?: number
	codeQuestions?: "auto" | 0 | 1 | 2 | 3
}

export interface QuestionPlanInput {
	tasks: GuideTask[]
	signals: QuestionSignals
	codeFiles: number
	runTraces: { exit_code?: number | null }[]
	weakness: { failedCommands: number; errorHints: number }
	/** 学生近期「为什么/区别/报错」类追问次数，默认 0 */
	questionHints?: number
	policy?: QuestionPlanPolicy
}

export interface QuestionPlan {
	total: number
	/** 与 tasks 对齐 */
	taskCounts: number[]
	codeCount: number
	reason: string
}

export const DEFAULT_MAX_TOTAL_QUESTIONS = 30
export const DEFAULT_MAX_QUESTIONS_PER_TASK = 4
export const MIN_TOTAL_QUESTIONS = 3
export const MAX_CODE_QUESTIONS = 3

/** 出现这些字眼说明任务本身要求「比较/选择」，比单纯实现更值得多问一道 */
const COMPARISON_HINT = /对比|区别|为什么|选择合适|该怎么选/

/** 难度权重：只在复杂度排序里做微调，避免短文本高难度任务被当成「最简单」砍题 */
const DIFFICULTY_WEIGHT: Record<GuideTaskDifficulty, number> = { easy: 0, medium: 1, hard: 2 }

const EMPTY_SIGNALS: QuestionSignals = {
	codeLineCount: 0,
	fileCount: 0,
	runCount: 0,
	failureCount: 0,
	descriptionChars: 0,
	codeEditCount: 0,
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value))
}

function textOf(task: GuideTask): string {
	return typeof task?.requirement === "string" ? task.requirement : ""
}

function conceptsOf(task: GuideTask): string[] {
	return Array.isArray(task?.concepts) ? task.concepts : []
}

/** 复杂度 = 要求长度 + 概念点数量 + 难度权重（设计 §8.2 的「复杂度」定义，权重只做微调） */
function complexityOf(task: GuideTask): number {
	const weight = DIFFICULTY_WEIGHT[task?.estimatedDifficulty ?? "medium"] ?? 1
	return textOf(task).length + conceptsOf(task).length * 10 + weight * 20
}

/** 从低到高排好的任务下标：削题按这个顺序轮转，复杂度最低的先减 */
function complexityOrder(tasks: GuideTask[]): number[] {
	return tasks
		.map((task, index) => ({ index, complexity: complexityOf(task) }))
		.sort((a, b) => a.complexity - b.complexity)
		.map((item) => item.index)
}

/**
 * 单个任务的题数：基础 1 道；要求长/概念多 +1；含「对比/区别/为什么」+1；
 * 全局有失败痕迹或学生追问 +1；最后夹到 [1, maxPerTask]。
 */
function countForTask(task: GuideTask, maxPerTask: number, globalBoost: boolean, reasons: string[]): number {
	const requirement = textOf(task)
	const concepts = conceptsOf(task)
	let count = 1
	if (requirement.length >= 120 || concepts.length >= 5) {
		count += 1
		reasons.push("任务要求较长/概念较多 +1")
	}
	if (COMPARISON_HINT.test(requirement)) {
		count += 1
		reasons.push("任务含对比/选择类要求 +1")
	}
	if (globalBoost) count += 1
	return clamp(count, 1, maxPerTask)
}

/** 代码/日志题：失败 → 2，否则（有代码）1；追问 +1、代码量大/改得多 +1；夹到 [1, 3] */
function countForCode(input: QuestionPlanInput, questionHints: number, reasons: string[]): number {
	const policy = input.policy ?? {}
	if (typeof policy.codeQuestions === "number") {
		// 显式配置是教师/学生的直接选择，覆盖自动规则（含「无代码文件置 0」）
		return clamp(Math.floor(policy.codeQuestions), 0, MAX_CODE_QUESTIONS)
	}
	if (Math.max(0, input.codeFiles ?? 0) === 0) return 0

	const traces = Array.isArray(input.runTraces) ? input.runTraces : []
	const hasFailedRun = traces.some((trace) => trace && typeof trace.exit_code === "number" && trace.exit_code !== 0)
	let count = hasFailedRun ? 2 : 1
	if (hasFailedRun) reasons.push("存在失败运行痕迹，代码题 2 道")

	if (questionHints > 0) {
		count += 1
		reasons.push("学生近期追问较多 +1")
	}
	const signals = input.signals ?? EMPTY_SIGNALS
	if (signals.codeLineCount >= 80 || signals.codeEditCount >= 10) {
		count += 1
		reasons.push("代码量大/改动次数多 +1")
	}
	return clamp(count, 1, MAX_CODE_QUESTIONS)
}

/**
 * 计算这次提交该出多少道题。
 *
 * 无任务时退回旧的 decideQuestionCount（3/4/5），保证指导书解析失败时行为不突变；
 * 有任务时按任务复杂度分配，总量超上限就削题，最终返回与 tasks 对齐的 taskCounts。
 */
export function planQuestionCounts(input: QuestionPlanInput): QuestionPlan {
	const policy = input?.policy ?? {}
	const maxTotal = Math.max(1, policy.maxTotal ?? DEFAULT_MAX_TOTAL_QUESTIONS)
	const maxPerTask = Math.max(1, policy.maxPerTask ?? DEFAULT_MAX_QUESTIONS_PER_TASK)
	const tasks = Array.isArray(input?.tasks) ? input.tasks : []
	const signals = input?.signals ?? EMPTY_SIGNALS

	if (tasks.length === 0) {
		const decision = decideQuestionCount(signals, { auto: true })
		const total = clamp(decision.count, MIN_TOTAL_QUESTIONS, maxTotal)
		return { total, taskCounts: [], codeCount: 0, reason: "指导书未解析出任务，沿用旧规则：" + total + " 道" }
	}

	const questionHints = Math.max(0, Math.floor(input.questionHints ?? 0))
	const weakness = input.weakness ?? { failedCommands: 0, errorHints: 0 }
	// 设计 §8.2 的「该任务对应代码存在失败痕迹或学生追问过相关概念」只能近似成全局信号：
	// 提交包里的 runTraces / 追问记录没有按任务打标，只能给所有任务一起 +1。
	const globalBoost = (weakness.failedCommands ?? 0) > 0 || questionHints > 0

	const reasons: string[] = []
	const taskCounts = tasks.map((task) => countForTask(task, maxPerTask, globalBoost, reasons))
	let codeCount = countForCode(input, questionHints, reasons)
	let total = taskCounts.reduce((sum, count) => sum + count, 0) + codeCount
	const plannedTotal = total

	// 超限：先按复杂度从低到高轮转削任务题，保证每个任务至少留 1 道
	let rotated = false
	if (total > maxTotal) {
		const order = complexityOrder(tasks)
		let guard = 0
		while (total > maxTotal && guard < 1000) {
			let changed = false
			for (const index of order) {
				if (total <= maxTotal) break
				if (taskCounts[index] > 1) {
					taskCounts[index] -= 1
					total -= 1
					rotated = true
					changed = true
				}
			}
			if (!changed) break // 所有任务都只剩 1 道，任务题没法再削
			guard += 1
		}
	}

	// 任务题都到下限后仍超限：削代码题，最低 0 道
	let codeReduced = false
	if (total > maxTotal && codeCount > 0) {
		const reduce = Math.min(codeCount, total - maxTotal)
		codeCount -= reduce
		total -= reduce
		codeReduced = reduce > 0
	}

	// 下限 3 道：任务少时允许「题数多于任务数」，否则学生只能看到 1-2 道题
	let padded = false
	if (total < MIN_TOTAL_QUESTIONS) {
		total = clamp(MIN_TOTAL_QUESTIONS, MIN_TOTAL_QUESTIONS, maxTotal)
		padded = true
	}

	const detail: string[] = []
	detail.push(
		"按指导书 " + tasks.length + " 个任务计划：" + taskCounts.join("+") + " 道任务题 + " + codeCount + " 道代码题",
	)
	if (globalBoost) detail.push("有失败运行痕迹或学生追问，每个任务 +1 道")
	if (rotated) detail.push("计划 " + plannedTotal + " 道超过上限 " + maxTotal + " 道，已按复杂度最低轮转削平")
	if (codeReduced) detail.push("任务题已到下限，改削代码题")
	if (padded) detail.push("题量不足 " + MIN_TOTAL_QUESTIONS + " 道，按最低 " + total + " 道补足")
	if (codeCount === 0 && typeof policy.codeQuestions === "number") detail.push("按设置不计代码题")

	return {
		total,
		taskCounts,
		codeCount,
		reason: detail.join("；") + "，共 " + total + " 道",
	}
}
