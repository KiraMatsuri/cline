import { expect } from "chai"

import {
	EXPERIMENT_REFERENCE_CONSTRAINT,
	TEACHING_CONTEXT_BUDGET,
	TEACHING_CONTEXT_QUOTAS,
	TEACHING_CONTEXT_REFERENCE_BUDGET,
	assembleTeachingContext,
	experimentReferenceConstraintSection,
} from "../TeachingContext"

/**
 * P3 · 仅模型可见上下文注入（reference 段）
 *
 * 这里锁定三件契约：段顺序 guide→attachments→reference→template→recall、
 * 参考代码配额 1500 且只在有参考代码时才把预算抬到 7500、参考代码绝不进自由模式。
 */
describe("teachingContext — reference 段（P3 仅模型可见参考代码）", () => {
	const fill = (unit: string, total: number): string => Array.from(unit.repeat(total)).slice(0, total).join("")

	it("★ 参考代码排在 attachments 之后、template 之前，配额 1500", () => {
		const result = assembleTeachingContext({
			mode: "experiment",
			guide: "# 指导",
			attachments: ["附件要点"],
			reference: fill("参", 5000),
			template: "print(1)",
		})

		expect(result.sections.map((section) => section.name)).to.deep.equal([
			"guide",
			"attachments",
			"reference",
			"template",
		])
		const reference = result.sections.find((section) => section.name === "reference")
		expect(reference?.label).to.equal("参考代码（仅模型可见）")
		expect(reference?.chars).to.equal(TEACHING_CONTEXT_QUOTAS.reference)
		expect(reference?.truncated).to.equal(true)
		expect(result.dropped).to.include("reference")
		expect(result.prompt).to.include("## 参考代码（仅模型可见）")
	})

	it("★ 有参考代码时预算抬到 7500，没有时仍是 6000", () => {
		const withReference = assembleTeachingContext({
			mode: "experiment",
			guide: fill("指", 4000),
			attachments: [fill("附", 2000)],
			reference: fill("参", 2000),
			template: fill("模", 1000),
			recall: fill("检", 1000),
		})
		expect(withReference.budget).to.equal(TEACHING_CONTEXT_REFERENCE_BUDGET)
		expect(withReference.budget).to.equal(7500)
		expect(withReference.totalChars).to.equal(7500)

		const withoutReference = assembleTeachingContext({
			mode: "experiment",
			guide: fill("指", 4000),
			attachments: [fill("附", 2000)],
			template: fill("模", 1000),
			recall: fill("检", 1000),
		})
		expect(withoutReference.budget).to.equal(TEACHING_CONTEXT_BUDGET)
		expect(withoutReference.totalChars).to.equal(TEACHING_CONTEXT_BUDGET)
	})

	it("★ 参考代码为空：不产出该段、记 dropped、预算回落 6000", () => {
		const result = assembleTeachingContext({ mode: "experiment", guide: "# 指导", reference: "   " })

		expect(result.sections.some((section) => section.name === "reference")).to.equal(false)
		expect(result.dropped).to.include("reference")
		expect(result.budget).to.equal(TEACHING_CONTEXT_BUDGET)
	})

	it("★ 自由模式即使误传参考代码也不注入", () => {
		const result = assembleTeachingContext({
			mode: "free",
			index: "## 教材索引",
			recall: "片段",
			reference: "SECRET_REFERENCE_CODE",
		})

		expect(result.sections.map((section) => section.name)).to.deep.equal(["index", "recall"])
		expect(result.prompt).to.not.include("SECRET_REFERENCE_CODE")
		expect(result.budget).to.equal(TEACHING_CONTEXT_BUDGET)
	})

	it("★ 显式 budget 优先于参考代码默认预算", () => {
		const result = assembleTeachingContext({ mode: "experiment", reference: "参考", budget: 3000 })
		expect(result.budget).to.equal(3000)
	})

	it("★ 硬约束文本：禁止展示/复述/暗示参考代码，只给检查点", () => {
		expect(EXPERIMENT_REFERENCE_CONSTRAINT).to.include("绝不可直接展示")
		expect(EXPERIMENT_REFERENCE_CONSTRAINT).to.include("复述")
		expect(EXPERIMENT_REFERENCE_CONSTRAINT).to.include("检查点")

		const section = experimentReferenceConstraintSection()
		expect(section).to.include("## 参考代码使用约束")
		expect(section).to.include(EXPERIMENT_REFERENCE_CONSTRAINT)
	})
})
