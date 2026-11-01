import { expect } from "chai"
import { describe, it } from "mocha"

import { buildBundleMeta } from "../SubmissionPackager"
import { normalizeCustomQuestions } from "../customQuestions"
import { BUNDLE_LIMITS, BUNDLE_SCHEMA, type BundleCustomQuestion } from "../bundleTypes"

/**
 * 自拟思考题清洗（P3 / CQ-1 ~ CQ-12）
 *
 * 规格是设计 §9.2/§9.3：问题 1~500 字、作答 ≤2000 字（可空）、最多 35 道，
 * 非法项丢弃但绝不抛错 —— 面板与上传链路都靠它兜底，抛错会让学生丢草稿。
 */

function custom(question: string, answer = ""): BundleCustomQuestion {
	return { question, answer }
}

describe("自拟思考题归一化（P3 / CQ-1~CQ-7）", () => {
	it("CQ-1 合法题目 trim 后按顺序补 seq", () => {
		const result = normalizeCustomQuestions([custom("  type() 和 isinstance 有什么区别？  ", " 一个是查值一个是查类型 "), custom("为什么列表可以原地修改？")])
		expect(result.error).to.equal(undefined)
		expect(result.warnings).to.deep.equal([])
		expect(result.items).to.deep.equal([
			{ seq: 1, question: "type() 和 isinstance 有什么区别？", answer: "一个是查值一个是查类型" },
			{ seq: 2, question: "为什么列表可以原地修改？", answer: "" },
		])
	})

	it("CQ-2 作答可以留空（学生允许只出题不作答）", () => {
		const result = normalizeCustomQuestions([{ question: "字符串为什么不可变？", answer: "" }])
		expect(result.items).to.have.length(1)
		expect(result.items[0].answer).to.equal("")
	})

	it("CQ-3 非对象/数组项被丢弃并记 warning", () => {
		const result = normalizeCustomQuestions([null, "题目", 42, custom("有效的问题")])
		expect(result.items).to.have.length(1)
		expect(result.items[0].question).to.equal("有效的问题")
		expect(result.warnings.length).to.equal(3)
	})

	it("CQ-4 空白问题被丢弃（不能只靠空格占位）", () => {
		const result = normalizeCustomQuestions([custom("   "), custom("\n\t "), custom("真正的问题")])
		expect(result.items).to.have.length(1)
		expect(result.warnings).to.deep.equal(["第 1 道自拟题的问题为空，已忽略", "第 2 道自拟题的问题为空，已忽略"])
	})

	it("CQ-5 问题超 500 字被截断并记 warning", () => {
		const result = normalizeCustomQuestions([custom("问".repeat(620))])
		expect(result.items[0].question.length).to.equal(BUNDLE_LIMITS.maxCustomQuestionChars)
		expect(result.warnings[0]).to.contain("超过 500 字")
	})

	it("CQ-6 作答超 2000 字被截断并记 warning", () => {
		const result = normalizeCustomQuestions([custom("问题", "答".repeat(2100))])
		expect(result.items[0].answer.length).to.equal(BUNDLE_LIMITS.maxCustomAnswerChars)
		expect(result.warnings[0]).to.contain("作答超过 2000 字")
	})

	it("CQ-7 忽略调用方传的 seq，重排成 1..N（删掉中间项后不留空号）", () => {
		const result = normalizeCustomQuestions([
			{ seq: 9, question: "第一题", answer: "" },
			{ seq: 3, question: "第二题", answer: "" },
		])
		expect(result.items.map((item) => item.seq)).to.deep.equal([1, 2])
	})
})

describe("自拟思考题上限与容错（P3 / CQ-8~CQ-12）", () => {
	it("CQ-8 超过 35 道是硬错误（不能静默截断让学生以为全交了）", () => {
		const many = Array.from({ length: 36 }, (_, index) => custom(`第 ${index + 1} 题`))
		const result = normalizeCustomQuestions(many)
		expect(result.items).to.deep.equal([])
		expect(result.error).to.equal("自拟思考题最多 35 道，请删减后再提交")
	})

	it("CQ-9 刚好 35 道全部保留", () => {
		const many = Array.from({ length: 35 }, (_, index) => custom(`第 ${index + 1} 题`))
		const result = normalizeCustomQuestions(many)
		expect(result.error).to.equal(undefined)
		expect(result.items).to.have.length(35)
	})

	it("CQ-10 非数组/undefined 视为没有自拟题，不报错", () => {
		expect(normalizeCustomQuestions(undefined)).to.deep.equal({ items: [], warnings: [] })
		expect(normalizeCustomQuestions("不是数组")).to.deep.equal({
			items: [],
			warnings: ["自拟思考题数据格式不正确，已忽略"],
		})
	})

	it("CQ-11 上限可注入（测试与服务端收紧共用一套实现）", () => {
		const result = normalizeCustomQuestions([custom("一"), custom("二"), custom("三")], { maxQuestions: 2 })
		expect(result.error).to.equal("自拟思考题最多 2 道，请删减后再提交")
	})

	it("CQ-12 buildBundleMeta 仅在非空时写入 custom_questions", () => {
		const base = { assignmentId: "a1", studentId: "s1", studentName: "张三", classId: "c1" }
		const empty = buildBundleMeta({ ...base, customQuestions: [] })
		expect(empty.schema).to.equal(BUNDLE_SCHEMA)
		expect("custom_questions" in empty).to.equal(false)

		const filled = buildBundleMeta({
			...base,
			customQuestions: [{ seq: 1, question: "什么是动态类型？", answer: "" }],
		})
		expect(filled.custom_questions).to.deep.equal([{ seq: 1, question: "什么是动态类型？", answer: "" }])
	})
})
