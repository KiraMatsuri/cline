import { expect } from "chai"

import { detectReferenceLeak, normalizeCodeLines } from "../referenceLeakGuard"

/**
 * P3 · 参考代码泄露检测（A 方案：仅检测，不阻断）
 *
 * 关键边界：注释不算、学生自己代码豁免、6 行/200 字符两档阈值。
 */
describe("referenceLeakGuard — 参考代码泄露检测", () => {
	const referenceCode = [
		"def summarize(nums):",
		"    total = 0",
		"    for n in nums:",
		"        if n % 2 == 0:",
		"            total += n",
		"    result = total * 2",
		"    seen = set()",
		"    for n in nums:",
		"        seen.add(n)",
		"    return total, result, seen",
	].join("\n")

	it("连续 6 行非注释代码相同 → 命中并给出证据", () => {
		const assistantLines = referenceCode.split("\n").slice(1, 7)
		const assistant = `可以这样改：\n\`\`\`python\n${assistantLines.join("\n")}\n\`\`\``
		const result = detectReferenceLeak(assistant, referenceCode)

		expect(result.leaked).to.equal(true)
		expect(result.evidence).to.be.a("string")
		expect(result.evidence).to.include("total = 0")
	})

	it("连续 5 行相同 → 不命中（行数不够、字符也不够长）", () => {
		const assistant = referenceCode.split("\n").slice(1, 6).join("\n")
		expect(assistant.length).to.be.lessThan(200)
		expect(detectReferenceLeak(assistant, referenceCode).leaked).to.equal(false)
	})

	it("注释行不计入：整段注释即使一样也不算泄露", () => {
		const commentReference = ["# 要求：统计偶数", "# 要求：去重", "# 要求：排序", "# 要求：输出", "# 要求：不修改函数签名", "# 要求：保持复杂度"].join("\n")
		const result = detectReferenceLeak(`${commentReference}\n\n${commentReference}`, commentReference)
		expect(result.leaked).to.equal(false)
	})

	it("学生自己代码里本来就有的内容豁免", () => {
		const assistantLines = referenceCode.split("\n").slice(1, 8)
		const studentCode = referenceCode
		const result = detectReferenceLeak(assistantLines.join("\n"), referenceCode, { studentCode })
		expect(result.leaked).to.equal(false)
	})

	it("连续 200 字符片段相同 → 命中", () => {
		const reference = `x = "${"a".repeat(260)}"`
		const assistant = `参考里的 ${"a".repeat(260)} 这一段`
		const result = detectReferenceLeak(assistant, reference)
		expect(result.leaked).to.equal(true)
		expect((result.evidence ?? "").length).to.be.at.most(301)
	})

	it("自定义字符阈值生效（短片段不误报，长片段命中）", () => {
		const reference = "abcdefghij".repeat(5)
		const assistant = "abcdefghij".repeat(5)
		expect(detectReferenceLeak(assistant, reference, { minConsecutiveChars: 40 }).leaked).to.equal(true)
		expect(detectReferenceLeak("abcdefghij".repeat(3), reference, { minConsecutiveChars: 40 }).leaked).to.equal(false)
	})

	it("空输入/纯空白 → 不命中", () => {
		expect(detectReferenceLeak("", "print(1)").leaked).to.equal(false)
		expect(detectReferenceLeak("print(1)", "").leaked).to.equal(false)
		expect(detectReferenceLeak("   \n  ", "print(1)").leaked).to.equal(false)
	})

	it("普通讲解文字（无代码片段）不命中", () => {
		const assistant = "你的思路基本正确，可以先把循环里的条件判断抽成一个函数，然后再检查边界情况；注意空列表时应该返回 0。"
		expect(detectReferenceLeak(assistant, referenceCode).leaked).to.equal(false)
	})

	it("normalizeCodeLines 去掉注释与空行、统一换行", () => {
		expect(normalizeCodeLines("a = 1\r\n# 注释\n\n  b = 2  \n// x\n* y\n")).to.deep.equal(["a = 1", "b = 2"])
	})
})
