import { expect } from "chai"
import { describe, it } from "mocha"

import type { GuideTask, GuideTaskDifficulty } from "../guideTaskPlanner"
import type { QuestionSignals } from "../thinkingQuestions"
import {
	DEFAULT_MAX_QUESTIONS_PER_TASK,
	DEFAULT_MAX_TOTAL_QUESTIONS,
	MIN_TOTAL_QUESTIONS,
	planQuestionCounts,
	type QuestionPlanInput,
	type QuestionPlanPolicy,
} from "../questionPlan"

/**
 * 题数计划（P2 / Q-1 ~ Q-19）
 *
 * 规格是设计 §8.2：任务题按复杂度 1-4 道、代码题 1-3 道、总量夹到 [3, maxTotal]，
 * 超限时按「复杂度最低的任务轮转 -1」，任务全到 1 后仍超再削代码题；
 * 指导书解析失败（tasks 为空）必须退回旧策略，行为不突变。
 */

function signals(overrides: Partial<QuestionSignals> = {}): QuestionSignals {
	return {
		codeLineCount: 0,
		fileCount: 0,
		runCount: 0,
		failureCount: 0,
		descriptionChars: 0,
		codeEditCount: 0,
		...overrides,
	}
}

function makeTask(
	index: number,
	requirement = "完成基本要求。",
	concepts: string[] = [],
	difficulty: GuideTaskDifficulty = "easy",
): GuideTask {
	return { index, title: "任务 " + index, requirement, concepts, readingRefs: [], estimatedDifficulty: difficulty }
}

function makeInput(overrides: Partial<QuestionPlanInput> = {}): QuestionPlanInput {
	return {
		tasks: [makeTask(1)],
		signals: signals(),
		codeFiles: 2,
		runTraces: [],
		weakness: { failedCommands: 0, errorHints: 0 },
		...overrides,
	}
}

describe("题数计划 planQuestionCounts（P2 / Q-1~Q-19）", () => {
	it("Q-1 单任务 + 有代码文件：任务题 1 道、代码题 1 道，总量补足到 3", () => {
		const plan = planQuestionCounts(makeInput())
		expect(plan.taskCounts).to.deep.equal([1])
		expect(plan.codeCount).to.equal(1)
		expect(plan.total).to.equal(MIN_TOTAL_QUESTIONS)
		expect(plan.reason).to.contain("共 3 道")
	})

	it("Q-2 任务要求长度 ≥120 → 该任务 +1 道", () => {
		const plan = planQuestionCounts(makeInput({ tasks: [makeTask(1, "甲".repeat(130))] }))
		expect(plan.taskCounts).to.deep.equal([2])
	})

	it("Q-3 任务概念点 ≥5 → 该任务 +1 道", () => {
		const task = makeTask(1, "完成要求。", ["字符串", "列表", "字典", "循环", "函数"])
		expect(planQuestionCounts(makeInput({ tasks: [task] })).taskCounts).to.deep.equal([2])
	})

	it("Q-4 要求含「对比/区别/为什么」→ 该任务 +1 道", () => {
		expect(planQuestionCounts(makeInput({ tasks: [makeTask(1, "对比 list 与 tuple 的区别")] })).taskCounts).to.deep.equal([2])
		expect(planQuestionCounts(makeInput({ tasks: [makeTask(1, "为什么选择合适的数据结构？")] })).taskCounts).to.deep.equal([2])
	})

	it("Q-5 全局有失败运行痕迹或学生追问 → 每个任务再 +1 道", () => {
		const failed = planQuestionCounts(
			makeInput({ tasks: [makeTask(1), makeTask(2)], weakness: { failedCommands: 2, errorHints: 1 } }),
		)
		expect(failed.taskCounts).to.deep.equal([2, 2])

		const hinted = planQuestionCounts(makeInput({ tasks: [makeTask(1), makeTask(2)], questionHints: 3 }))
		expect(hinted.taskCounts).to.deep.equal([2, 2])
	})

	it("Q-6 单任务题数夹到 [1, maxPerTask]，自定义 maxPerTask=2 生效", () => {
		const complexTask = makeTask(1, "对比".repeat(80), ["a", "b", "c", "d", "e"])
		const plan = planQuestionCounts(
			makeInput({ tasks: [complexTask], weakness: { failedCommands: 1, errorHints: 0 }, policy: { maxPerTask: 2 } }),
		)
		expect(plan.taskCounts).to.deep.equal([2])
		expect(plan.taskCounts[0]).to.be.at.most(2)
		expect(DEFAULT_MAX_QUESTIONS_PER_TASK).to.equal(4)
	})

	it("Q-7 存在失败运行 traces（exit_code 是数字且非 0）→ 代码题 2 道", () => {
		const plan = planQuestionCounts(makeInput({ runTraces: [{ exit_code: 0 }, { exit_code: 2 }] }))
		expect(plan.codeCount).to.equal(2)
	})

	it("Q-8 exit_code 为 0/null/缺省 → 代码题 1 道", () => {
		expect(planQuestionCounts(makeInput({ runTraces: [{ exit_code: 0 }] })).codeCount).to.equal(1)
		expect(planQuestionCounts(makeInput({ runTraces: [{ exit_code: null }] })).codeCount).to.equal(1)
		expect(planQuestionCounts(makeInput({ runTraces: [{}] })).codeCount).to.equal(1)
	})

	it("Q-9 没有代码文件 → 代码题 0 道", () => {
		const plan = planQuestionCounts(makeInput({ codeFiles: 0 }))
		expect(plan.codeCount).to.equal(0)
		expect(plan.total).to.equal(MIN_TOTAL_QUESTIONS) // 任务题 1 道 + 补足
	})

	it("Q-10 学生追问 +1 与代码量大 +1 同时作用于代码题，夹到 3", () => {
		const plan = planQuestionCounts(
			makeInput({
				signals: signals({ codeLineCount: 120, codeEditCount: 12 }),
				questionHints: 2,
				runTraces: [{ exit_code: 1 }],
			}),
		)
		expect(plan.codeCount).to.equal(3) // 2 + 1 + 1 夹到 3
	})

	it("Q-11 signals.codeLineCount ≥80 或 codeEditCount ≥10 → 代码题 +1", () => {
		expect(planQuestionCounts(makeInput({ signals: signals({ codeLineCount: 80 }) })).codeCount).to.equal(2)
		expect(planQuestionCounts(makeInput({ signals: signals({ codeEditCount: 10 }) })).codeCount).to.equal(2)
		expect(planQuestionCounts(makeInput({ signals: signals({ codeLineCount: 79, codeEditCount: 9 }) })).codeCount).to.equal(1)
	})

	it("Q-12 显式 codeQuestions 数字覆盖自动规则（含无代码文件时也照用，超界夹到 [0,3]）", () => {
		expect(planQuestionCounts(makeInput({ policy: { codeQuestions: 0 } })).codeCount).to.equal(0)
		expect(planQuestionCounts(makeInput({ codeFiles: 0, policy: { codeQuestions: 2 } })).codeCount).to.equal(2)
		const outOfRange = { codeQuestions: 9 } as unknown as QuestionPlanPolicy
		expect(planQuestionCounts(makeInput({ policy: outOfRange })).codeCount).to.equal(3)
		expect(planQuestionCounts(makeInput({ policy: { codeQuestions: "auto" } })).codeCount).to.equal(1)
	})

	it("Q-13 超过 maxTotal 时按复杂度最低轮转削任务题，总量精确落到上限", () => {
		const tasks = [makeTask(1, "对比数据"), makeTask(2, "对比数据"), makeTask(3, "对比数据"), makeTask(4, "对比数据")]
		const plan = planQuestionCounts(makeInput({ tasks, policy: { maxTotal: 6 } }))
		const sum = plan.taskCounts.reduce((total, count) => total + count, 0)
		expect(plan.total).to.equal(6)
		expect(sum + plan.codeCount).to.equal(6)
		expect(plan.taskCounts.every((count) => count >= 1)).to.equal(true)
		expect(plan.reason).to.contain("轮转削平")
	})

	it("Q-14 所有任务都到下限仍超限 → 改削代码题（最低 0 道）", () => {
		const tasks = [makeTask(1), makeTask(2), makeTask(3)]
		const plan = planQuestionCounts(makeInput({ tasks, runTraces: [{ exit_code: 3 }], policy: { maxTotal: 3 } }))
		expect(plan.total).to.equal(3)
		expect(plan.codeCount).to.equal(0)
		expect(plan.taskCounts).to.deep.equal([1, 1, 1])
		expect(plan.reason).to.contain("改削代码题")
	})

	it("Q-15 题量不足 3 道时补足到 3 道，并在 reason 里说明", () => {
		const plan = planQuestionCounts(makeInput({ codeFiles: 0 }))
		expect(plan.total).to.equal(MIN_TOTAL_QUESTIONS)
		expect(plan.reason).to.contain("补足")
	})

	it("Q-16 tasks 为空 → 退回旧策略 decideQuestionCount，taskCounts 为空、codeCount 为 0", () => {
		const plan = planQuestionCounts(makeInput({ tasks: [], codeFiles: 3 }))
		expect(plan.taskCounts).to.deep.equal([])
		expect(plan.codeCount).to.equal(0)
		expect(plan.total).to.be.within(3, 5)
		expect(plan.reason).to.match(/指导书未解析出任务，沿用旧规则：\d+ 道/)
	})

	it("Q-17 tasks 为空时旧策略结果仍受 policy.maxTotal 夹取", () => {
		const plan = planQuestionCounts(
			makeInput({
				tasks: [],
				signals: signals({ codeLineCount: 500, failureCount: 5, descriptionChars: 5000, runCount: 9 }),
				policy: { maxTotal: 4 },
			}),
		)
		expect(plan.total).to.be.within(3, 4)
		expect(plan.total).to.be.at.most(4)
	})

	it("Q-18 削题优先削复杂度最低的任务（复杂任务保住题数）", () => {
		const cheap = makeTask(1, "要求较短。") // 复杂度最低
		const middle = makeTask(2, "乙".repeat(130))
		const hard = makeTask(3, "丙".repeat(130), [], "hard")
		const plan = planQuestionCounts(makeInput({ tasks: [cheap, middle, hard], policy: { maxTotal: 5 } }))
		expect(plan.taskCounts).to.deep.equal([1, 1, 2])
		expect(plan.total).to.equal(5)
	})

	it("Q-19 reason 用中文简述计划依据，包含任务数与总数", () => {
		const plan = planQuestionCounts(makeInput({ tasks: [makeTask(1), makeTask(2)] }))
		expect(plan.reason).to.contain("2 个任务")
		expect(plan.reason).to.contain("共 " + plan.total + " 道")
		expect(DEFAULT_MAX_TOTAL_QUESTIONS).to.equal(30)
	})
})
