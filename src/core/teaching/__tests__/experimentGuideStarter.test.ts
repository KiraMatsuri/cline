import { expect } from "chai"
import { buildFallbackGuide, buildGuidePrompt, MAX_STARTER_CODE_CHARS } from "../experimentGuide"

/**
 * 缺陷代码模式（P2）· 起始代码参与指导书生成
 *
 * 缺陷代码模式里，实验要求写在代码注释里：指导书必须据此组织目标与步骤，
 * 但仍不许给出修复后的代码。模型不可用时降级模板也要能用注释提取。
 */
describe("experimentGuide — 缺陷代码模式的起始代码", () => {
	it("★ prompt 带起始代码段，并要求不得给修复代码", () => {
		const { user } = buildGuidePrompt({
			assignmentTitle: "统计列表",
			starterCodeFiles: [{ name: "bug.py", code: "# 1. 统计偶数个数\ndef count(items):\n    return len(items)\n" }],
		})
		expect(user).to.include("## 学生的起始代码（缺陷代码：代码注释里写了实验要求）")
		expect(user).to.include("bug.py")
		expect(user).to.include("统计偶数个数")
		expect(user).to.include("绝对不要给出修复后的代码")
	})

	it("★ 起始代码最多 4 个文件，单文件超长被截断", () => {
		const files = Array.from({ length: 5 }, (_, i) => ({
			name: "f" + (i + 1) + ".py",
			code: "# 1. 要求 " + (i + 1) + "\n" + "# 填充".repeat(10) + "\n",
		}))
		const { user } = buildGuidePrompt({ assignmentTitle: "t", starterCodeFiles: files })
		expect(user).to.include("f1.py")
		expect(user).to.include("f4.py")
		expect(user.includes("f5.py")).to.equal(false)

		const { user: truncated } = buildGuidePrompt({
			assignmentTitle: "t",
			starterCodeFiles: [{ name: "big.py", code: "x".repeat(MAX_STARTER_CODE_CHARS + 200) }],
		})
		expect(truncated).to.include("（已截断）")
	})

	it("★ 降级模板从注释确定性提取步骤/检查点/知识点（无模型也能用）", () => {
		const g = buildFallbackGuide({
			assignmentTitle: "统计列表",
			assignmentDescription: "数偶数",
			starterCodeFiles: [
				{
					name: "bug.py",
					code: [
						"# 1. 统计偶数个数并返回",
						"# 2. 用 set 去重后再统计",
						"# 要求：不要修改函数签名",
						"def count(items):",
						"    return len(items)",
					].join("\n"),
				},
			],
		})
		expect(g).to.include("1. 统计偶数个数并返回")
		expect(g).to.include("2. 用 set 去重后再统计")
		expect(g).to.include("集合（set）")
		expect(g).to.include("起始代码共 1 个文件")
		expect(g).to.include("- [ ] 要求：不要修改函数签名")
		expect(g.includes("def count")).to.equal(false)
	})
})
