import { expect } from "chai"
import { describe, it } from "mocha"

import { buildThinkingQuestionsPayload } from "../panelPayload"
import { parseCustomQuestionHint } from "../customQuestions"
import { BUNDLE_LIMITS, type BundleQuestion } from "../bundleTypes"

/**
 * 答题面板载荷（P3 / PP-1 ~ PP-6）
 *
 * 重点是两件事：可选材料字段「有才出现」（面板据此判断显不显示提示），
 * 以及自拟题建议提示的解析（指导书写「每个任务点不少于 N 道」时要乘任务数）。
 */

const QUESTIONS: BundleQuestion[] = [{ seq: 1, question: "什么是类型转换？", difficulty: "easy" }]

function source(overrides: Record<string, unknown> = {}) {
	return {
		assignmentId: "a1",
		assignmentTitle: "实验02 语法与变量类型",
		questions: QUESTIONS,
		codeFiles: [{ relPath: "main.py", sizeBytes: 120 }],
		logPath: "/tmp/x.log",
		logLineCount: 42,
		runTraceCount: 3,
		generatedBy: "llm" as const,
		submittedAt: "2026-11-01T00:00:00.000Z",
		...overrides,
	}
}

describe("自拟题建议提示（P3 / PP-1~PP-3）", () => {
	it("PP-1 每个任务点不少于 N 道 → 乘以任务数", () => {
		const guide = "三、思考题\n每个任务点自拟思考题不少于 3 道，写清思路。"
		expect(parseCustomQuestionHint(guide, 5)).to.equal("指导书建议本次实验至少自拟 15 道思考题（不满足也可以提交）")
	})

	it("PP-2 只有总数要求时不乘任务数；中文数字也能解析", () => {
		expect(parseCustomQuestionHint("本次实验自拟思考题不少于三道。", 6)).to.equal(
			"指导书建议本次实验至少自拟 3 道思考题（不满足也可以提交）",
		)
	})

	it("PP-3 指导书没提自拟题、为空或任务数为 0 时不产生提示", () => {
		expect(parseCustomQuestionHint("请完成下面的实验。", 4)).to.equal(undefined)
		expect(parseCustomQuestionHint(undefined, 4)).to.equal(undefined)
		expect(parseCustomQuestionHint("自拟思考题不少于 2 道。", 0)).to.equal("指导书建议本次实验至少自拟 2 道思考题（不满足也可以提交）")
	})
})

describe("答题面板载荷组装（P3 / PP-4~PP-6）", () => {
	it("PP-4 可选材料字段缺省时不出现在载荷里（面板据此判断显不显示）", () => {
		const payload = buildThinkingQuestionsPayload(source())
		expect(payload.assignmentDescription).to.equal(undefined)
		expect(payload.customQuestionHint).to.equal(undefined)
		expect(payload.guideChars).to.equal(undefined)
		expect("customQuestionHint" in payload).to.equal(false)
		expect(payload.questions).to.deep.equal(QUESTIONS)
		expect(payload.logLineCount).to.equal(42)
	})

	it("PP-5 材料字段与自拟题提示原样透传（0 也要保留）", () => {
		const payload = buildThinkingQuestionsPayload(
			source({
				assignmentDescription: "一句简介",
				guideSource: "attachment",
				guideChars: 0,
				guideTaskCount: 0,
				textbookCount: 0,
				customQuestionHint: "指导书建议本次实验至少自拟 3 道思考题（不满足也可以提交）",
				redactionHits: 0,
				llmProvider: "openrouter",
			}),
		)
		expect(payload.guideChars).to.equal(0)
		expect(payload.guideTaskCount).to.equal(0)
		expect(payload.textbookCount).to.equal(0)
		expect(payload.redactionHits).to.equal(0)
		expect(payload.customQuestionHint).to.contain("至少自拟 3 道")
		expect(payload.llmProvider).to.equal("openrouter")
		expect(payload.llmModel).to.equal(undefined)
	})

	it("PP-6 空数组字段要么省略要么原样保留，不产生 undefined 元素", () => {
		const payload = buildThinkingQuestionsPayload(source({ unsavedFiles: [] }))
		expect("unsavedFiles" in payload).to.equal(false)
		expect(Array.isArray(payload.questions)).to.equal(true)
		expect(payload.questions.length).to.equal(1)
		expect(BUNDLE_LIMITS.maxCustomQuestions).to.equal(35)
	})
})
