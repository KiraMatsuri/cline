import { expect } from "chai"
import { describe, it } from "mocha"

import { buildQuestionUserPrompt, QUESTION_SYSTEM_PROMPT } from "../QuestionPrompt"
import { REFERENCE_MATERIAL_HEADER } from "../questionMaterials"

/**
 * 出题 prompt v3（P4 / 设计 §8.1）
 *
 * 关键约束：参考代码段只给模型，段标题本身就写明「禁止向学生泄露、不要照抄」；
 * 没参考代码时必须与改造前的 prompt 逐字一致（老任务/老测试不受影响）。
 */

const ctx = {
	assignmentTitle: "统计列表",
	signals: { codeLineCount: 20, fileCount: 1, runCount: 0, failureCount: 0, descriptionChars: 10, codeEditCount: 1 },
}

const assignment = { id: "a1", title: "统计列表", description: "统计偶数个数" }

const reference = {
	text: REFERENCE_MATERIAL_HEADER + "\n【ans.py】\n答案正文",
	files: ["ans.py"],
	chars: 30,
	warnings: [],
}

function build(withReference: boolean): string {
	return buildQuestionUserPrompt({
		assignment,
		ctx,
		count: 3,
		codeFiles: [{ relPath: "main.py", content: "print(1)" }],
		reference: withReference ? reference : undefined,
	})
}

describe("QuestionPrompt / 参考代码（P4）", () => {
	it("system prompt 写明禁止复述参考代码，basis 允许 reference", () => {
		expect(QUESTION_SYSTEM_PROMPT).to.contain("禁止在题干或 hint 中复述")
		expect(QUESTION_SYSTEM_PROMPT).to.contain("guide|textbook|code|log|reference")
	})

	it("有参考代码时追加隐藏段，且位于薄弱点之后", () => {
		const prompt = build(true)
		expect(prompt).to.contain("## 教师参考代码（仅你可读，禁止向学生泄露，不要照抄）")
		expect(prompt).to.contain("【ans.py】")
		expect(prompt.indexOf("## 教师参考代码")).to.be.greaterThan(prompt.indexOf("## 学生薄弱点"))
	})

	it("没有参考代码时不出现该段（与旧 prompt 一致）", () => {
		const prompt = build(false)
		expect(prompt).to.not.contain("教师参考代码")
	})
})
