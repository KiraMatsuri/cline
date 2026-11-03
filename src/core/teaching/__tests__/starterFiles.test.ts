import { expect } from "chai"
import { languageForStarterFile, normalizeStarterCode, planStarterFiles } from "../starterFiles"

/**
 * P2 · 起始代码规划
 *
 * 裁定 Q2：单文件用语言模板名，多文件 main1..mainN；原文件名只进 GUIDE/日志。
 */
describe("starterFiles — 起始代码规划", () => {
	it("★ 单个 Python 起始文件 → main.py，kind=defect_fix，原文件名进 warnings", () => {
		const plan = planStarterFiles({
			attachments: [{ name: "统计列表.py", role: "starter", text: "# 要求：统计偶数\ndef f():\n    pass" }],
		})
		expect(plan.kind).to.equal("defect_fix")
		expect(plan.files.length).to.equal(1)
		expect(plan.files[0].name).to.equal("main.py")
		expect(plan.files[0].sourceName).to.equal("统计列表.py")
		expect(plan.files[0].content).to.include("# 要求：统计偶数")
		expect(plan.warnings.join("\n")).to.include("统计列表.py")
	})

	it("★ 扩展名决定语言：Java 单文件 → Main.java（语言参数不生效）", () => {
		const plan = planStarterFiles({
			attachments: [{ name: "Task.java", role: "starter", text: "public class Task {}" }],
			language: "python",
		})
		expect(plan.files[0].name).to.equal("Main.java")
	})

	it("★ 多文件按上传顺序 → main1.py / main2.java", () => {
		const plan = planStarterFiles({
			attachments: [
				{ name: "a.py", role: "starter", text: "a = 1" },
				{ name: "B.java", role: "starter", text: "class B {}" },
			],
			language: "python",
		})
		expect(plan.kind).to.equal("defect_fix")
		expect(plan.files.map((f) => f.name)).to.deep.equal(["main1.py", "main2.java"])
		expect(plan.files.map((f) => f.sourceName)).to.deep.equal(["a.py", "B.java"])
	})

	it("★ 只取 role=starter；material 与非代码附件被忽略", () => {
		const plan = planStarterFiles({
			attachments: [
				{ name: "说明.md", role: "material", text: "# 资料" },
				{ name: "a.py", role: "starter", text: "a = 1" },
			]
		})
		expect(plan.files.length).to.equal(1)
		expect(plan.files[0].sourceName).to.equal("a.py")
	})

	it("★ 空正文的起始附件被跳过并 warning；全空 → standard", () => {
		const plan = planStarterFiles({
			attachments: [{ name: "empty.py", role: "starter", text: "  \n" }],
			fallbackTemplate: "template code",
		})
		expect(plan.kind).to.equal("standard")
		expect(plan.files.length).to.equal(0)
		expect(plan.warnings.join("\n")).to.include("empty.py")
	})

	it("★ 无起始代码 + 无模板 → standard 并提示「没有起始代码，也没有模板」", () => {
		const plan = planStarterFiles({ attachments: [] })
		expect(plan.kind).to.equal("standard")
		expect(plan.files).to.deep.equal([])
		expect(plan.warnings.join("\n")).to.include("没有起始代码，也没有模板")
	})

	it("★ 无起始代码但有模板 → standard 且不产生该提示", () => {
		const plan = planStarterFiles({ attachments: [], fallbackTemplate: "x = 1" })
		expect(plan.kind).to.equal("standard")
		expect(plan.warnings.join("\n")).to.not.include("没有起始代码")
	})

	it("★ 归一化：去 BOM、CRLF→LF、补结尾换行，注释保留", () => {
		const norm = normalizeStarterCode("\uFEFF# 要求：修 bug\r\nprint(1)")
		expect(norm.startsWith("# 要求：修 bug\n")).to.equal(true)
		expect(norm.includes("\r")).to.equal(false)
		expect(norm.endsWith("\n")).to.equal(true)
		expect(normalizeStarterCode("   ")).to.equal("")
	})

	it("★ 未知扩展名单文件：按 language 回落模板名", () => {
		const plan = planStarterFiles({
			attachments: [{ name: "task.txt", role: "starter", text: "code" }],
			language: "cpp",
		})
		expect(plan.files[0].name).to.equal("main.cpp")
	})

	it("languageForStarterFile 认常见代码扩展名", () => {
		expect(languageForStarterFile("a.py")).to.equal("python")
		expect(languageForStarterFile("A.java")).to.equal("java")
		expect(languageForStarterFile("a.cpp")).to.equal("cpp")
		expect(languageForStarterFile("a.unknown")).to.equal(undefined)
	})
})
