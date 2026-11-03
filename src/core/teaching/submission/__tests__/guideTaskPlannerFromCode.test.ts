import { expect } from "chai"
import { describe, it } from "mocha"

import { planGuideTasksFromCode } from "../guideTaskPlanner"

/**
 * 缺陷代码模式的任务反推（P4 / 设计 §8.2）
 *
 * 缺陷代码实验没有指导书：实验要求写在注释/docstring 里。这里守住三条：
 * 1) 编号条目与「要求/注意/请/实现/修改」注释能变成任务；
 * 2) 注释里没有要求时按文件数给粗任务，而不是直接放弃；
 * 3) 模型可用时优先用模型，失败静默退回正则（绝不抛错）。
 */

const DEFECT_PY = [
	"# 要求：不要修改函数签名",
	'"""',
	"1. 统计偶数个数并返回",
	"2. 用 set 去重后再统计",
	'"""',
	"def count_even(nums):",
	"    return 0",
].join("\n")

const PLAIN_PY = ["def f():", "    return 1"].join("\n")

describe("guideTaskPlanner / 起始代码反推（P4）", () => {
	it("docstring 编号条目 + 要求注释 → 任务（code-regex）", async () => {
		const plan = await planGuideTasksFromCode({ codeFiles: [{ name: "main.py", content: DEFECT_PY }] })
		expect(plan.source).to.equal("code-regex")
		expect(plan.tasks).to.have.length(3)
		expect(plan.tasks[0].title).to.contain("不要修改函数签名")
		expect(plan.tasks[1].requirement).to.contain("统计偶数个数")
		expect(plan.tasks[2].requirement).to.contain("set")
		expect(plan.tasks[2].concepts).to.include("set")
		expect(plan.tasks.map((task) => task.index)).to.deep.equal([1, 2, 3])
	})

	it("注释里没有要求时按文件数分组", async () => {
		const plan = await planGuideTasksFromCode({
			codeFiles: [
				{ name: "main1.py", content: PLAIN_PY },
				{ name: "main2.py", content: PLAIN_PY },
			],
		})
		expect(plan.source).to.equal("code-regex")
		expect(plan.tasks).to.have.length(2)
		expect(plan.tasks[0].title).to.contain("main1.py")
		expect(plan.reason).to.contain("按文件数")
	})

	it("没有起始代码 → none", async () => {
		const plan = await planGuideTasksFromCode({ codeFiles: [] })
		expect(plan.source).to.equal("none")
		expect(plan.tasks).to.deep.equal([])
	})

	it("模型可用时优先用模型（code-llm）", async () => {
		const plan = await planGuideTasksFromCode({
			codeFiles: [{ name: "main.py", content: DEFECT_PY }],
			callLLM: async () =>
				JSON.stringify({
					tasks: [{ title: "模型任务", requirement: "来自模型", concepts: ["列表"], difficulty: "easy" }],
				}),
		})
		expect(plan.source).to.equal("code-llm")
		expect(plan.tasks).to.have.length(1)
		expect(plan.tasks[0].title).to.equal("模型任务")
	})

	it("模型抛错时静默退回正则并记录原因", async () => {
		const plan = await planGuideTasksFromCode({
			codeFiles: [{ name: "main.py", content: DEFECT_PY }],
			callLLM: async () => {
				throw new Error("boom")
			},
		})
		expect(plan.source).to.equal("code-regex")
		expect(plan.tasks.length).to.be.greaterThan(0)
		expect(plan.reason).to.contain("LLM 解析失败")
		expect(plan.reason).to.contain("boom")
	})

	it("maxTasks 截断任务数", async () => {
		const plan = await planGuideTasksFromCode({ codeFiles: [{ name: "main.py", content: DEFECT_PY }], maxTasks: 1 })
		expect(plan.tasks).to.have.length(1)
	})
})
