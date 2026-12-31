import { expect } from "chai"
import { describe, it } from "mocha"

import {
	assembleQuestionMaterials,
	buildReferenceMaterial,
	REFERENCE_MAX_CHARS,
	REFERENCE_MATERIAL_HEADER,
} from "../questionMaterials"

/**
 * 教师参考代码装配（P4 / 设计 §8.1）
 *
 * 参考代码只给模型看：既要进 prompt（出题对比学生实现），又绝不能出现在题干/学生侧。
 * 这一层负责格式、截断与降级；泄露由 questionPrompt 的段标题 + system prompt 双保险。
 */

const emptyGuide = { text: "", source: "none" as const, truncated: false, warnings: [] }

function assemble(referenceFiles?: Array<{ name: string; content: string }>) {
	return assembleQuestionMaterials({
		guide: emptyGuide,
		logBuffer: Buffer.from("", "utf8"),
		referenceFiles,
	})
}

describe("questionMaterials / 参考代码（P4）", () => {
	it("没有参考代码时返回空材料，sources 不含 reference", () => {
		const material = buildReferenceMaterial(undefined)
		expect(material.text).to.equal("")
		expect(material.files).to.deep.equal([])
		expect(material.chars).to.equal(0)

		const assembled = assemble(undefined)
		expect(assembled.reference.text).to.equal("")
		expect(assembled.meta.referenceChars).to.equal(0)
		expect(assembled.meta.sources.some((source) => source.startsWith("reference:"))).to.equal(false)
	})

	it("单个文件：带标题与文件名围栏，正文原样保留", () => {
		const material = buildReferenceMaterial([{ name: "ans.py", content: "def count_even(nums):\n    return len([n for n in nums if n % 2 == 0])" }])
		expect(material.text.startsWith(REFERENCE_MATERIAL_HEADER)).to.equal(true)
		expect(material.text).to.contain("【ans.py】")
		expect(material.text).to.contain("def count_even(nums):")
		expect(material.files).to.deep.equal(["ans.py"])
		expect(material.chars).to.equal(material.text.length)
		expect(material.warnings).to.deep.equal([])
	})

	it("空正文文件跳过并记 warning；全部为空时不出段", () => {
		const material = buildReferenceMaterial([
			{ name: "blank.py", content: "   " },
			{ name: "empty.py", content: "" },
		])
		expect(material.text).to.equal("")
		expect(material.files).to.deep.equal([])
		expect(material.warnings).to.have.length(2)
		expect(material.warnings[0]).to.contain("已跳过")
	})

	it("超过 4000 字截断并记 warning", () => {
		const material = buildReferenceMaterial([{ name: "huge.py", content: "x".repeat(REFERENCE_MAX_CHARS + 500) }])
		expect(material.text).to.contain("（已截断）")
		expect(material.text.length).to.be.lessThan(REFERENCE_MAX_CHARS + 100)
		expect(material.warnings.some((warning) => warning.includes("已截断"))).to.equal(true)
	})

	it("多文件装配：sources 记 reference:2，referenceChars 有值", () => {
		const assembled = assemble([
			{ name: "a.py", content: "print(1)" },
			{ name: "b.py", content: "print(2)" },
		])
		expect(assembled.reference.files).to.deep.equal(["a.py", "b.py"])
		expect(assembled.reference.text).to.contain("【b.py】")
		expect(assembled.meta.sources).to.include("reference:2")
		expect(assembled.meta.referenceChars).to.be.greaterThan(0)
	})
})
