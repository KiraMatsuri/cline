import { expect } from "chai"
import { beforeEach, describe, it } from "mocha"

import {
	clearGuidePlanCache,
	DEFAULT_GUIDE_PLAN_CACHE_TTL_MS,
	GUIDE_TASK_SYSTEM_PROMPT,
	MAX_GUIDE_TASKS,
	planGuideTasks,
	TASK_REQUIREMENT_MAX_CHARS,
	type PlanGuideTasksDeps,
} from "../guideTaskPlanner"

/**
 * 指导书任务解析（P2 / G-1 ~ G-17）
 *
 * 两条路径都要测：LLM 结构化解析（含围栏、裸数组、脏字段、超时、抛错）与正则兜底
 * （标题行、阅读材料、概念词典）。核心契约是**永不抛错**：解析失败只降级 + 给一句
 * 人类可读的 reason，绝不把堆栈或异常抛给调用方。
 */

const EMPTY_GUIDE = "   "

const REGEX_GUIDE = [
	"实验任务一：准备采购清单",
	"请用 list 保存采购项，并用 append 追加，最后 print 输出。",
	"阅读材料：3.1.1 Numbers、5.5 Dictionaries",
	"",
	"实验任务 2：统计数据",
	"用 type() 与 isinstance() 判断类型，再用 for 循环累加。",
	"",
	"任务三：生成报表",
	"使用 f-string 格式化输出。",
	"",
	"第三部分：函数与循环",
	"编写函数封装上面的逻辑。",
].join("\n")

/** 记录调用的假模型：可以固定返回、抛错或永不返回 */
function fakeLLM(handler: (system: string, user: string) => Promise<string> | string) {
	const calls: Array<{ system: string; user: string }> = []
	const callLLM = async (system: string, user: string): Promise<string> => {
		calls.push({ system, user })
		return handler(system, user)
	}
	const deps: PlanGuideTasksDeps = { callLLM }
	return { calls, deps }
}

function llmTasks(tasks: unknown[]): string {
	return JSON.stringify({ tasks })
}

describe("指导书任务解析 planGuideTasks（P2 / G-1~G-17）", () => {
	beforeEach(() => {
		clearGuidePlanCache()
	})

	it("G-1 空指导书 → source none、reason 指导书为空、不调模型", async () => {
		const llm = fakeLLM(() => llmTasks([{ title: "不该被调用" }]))
		const plan = await planGuideTasks(EMPTY_GUIDE, llm.deps)
		expect(plan.source).to.equal("none")
		expect(plan.tasks).to.deep.equal([])
		expect(plan.reason).to.equal("指导书为空")
		expect(llm.calls).to.have.length(0)
	})

	it("G-2 LLM 返回标准 JSON → source llm，字段与序号正确", async () => {
		const llm = fakeLLM(() =>
			llmTasks([
				{ title: "准备数据", requirement: "读取 CSV", concepts: ["字典", "split"], readingRefs: ["5.5 Dictionaries"], difficulty: "easy" },
				{ title: "统计金额", requirement: "累加金额", concepts: ["循环"], readingRefs: [], difficulty: "hard" },
			]),
		)
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(plan.source).to.equal("llm")
		expect(plan.tasks).to.have.length(2)
		expect(plan.tasks[0].index).to.equal(1)
		expect(plan.tasks[0].title).to.equal("准备数据")
		expect(plan.tasks[0].concepts).to.deep.equal(["字典", "split"])
		expect(plan.tasks[0].estimatedDifficulty).to.equal("easy")
		expect(plan.tasks[1].index).to.equal(2)
		expect(plan.tasks[1].estimatedDifficulty).to.equal("hard")
		// prompt 契约：system 要求只输出 JSON，user 带上指导书正文
		expect(llm.calls[0].system).to.equal(GUIDE_TASK_SYSTEM_PROMPT)
		expect(llm.calls[0].system).to.contain("只输出 JSON")
		expect(llm.calls[0].user).to.contain("实验任务一：准备采购清单")
	})

	it("G-3 围栏包裹也能解析", async () => {
		const llm = fakeLLM(
			() => '好的，结果如下：\n```json\n{"tasks":[{"title":"围栏任务","requirement":"做点事","concepts":[],"readingRefs":[]}]}\n```',
		)
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(plan.source).to.equal("llm")
		expect(plan.tasks).to.have.length(1)
		expect(plan.tasks[0].title).to.equal("围栏任务")
	})

	it("G-4 模型直接返回数组也能解析", async () => {
		const llm = fakeLLM(() => JSON.stringify([{ title: "数组任务", requirement: "要求", concepts: ["列表"] }]))
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(plan.source).to.equal("llm")
		expect(plan.tasks[0].title).to.equal("数组任务")
		expect(plan.tasks[0].concepts).to.deep.equal(["列表"])
	})

	it("G-5 脏字段清洗：丢无标题、requirement 截 600、概念/引用去空去重、序号重排", async () => {
		const llm = fakeLLM(() =>
			llmTasks([
				{ title: "   ", requirement: "没有标题应被丢弃" },
				{ title: "长要求任务", requirement: "甲".repeat(700), concepts: ["列表", " 列表 ", "", "字典"], readingRefs: ["3.1", "3.1", "5.5"] },
			]),
		)
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(plan.source).to.equal("llm")
		expect(plan.tasks).to.have.length(1)
		expect(plan.tasks[0].index).to.equal(1)
		expect(plan.tasks[0].requirement).to.have.length(TASK_REQUIREMENT_MAX_CHARS)
		expect(plan.tasks[0].concepts).to.deep.equal(["列表", "字典"])
		expect(plan.tasks[0].readingRefs).to.deep.equal(["3.1", "5.5"])
	})

	it("G-6 最多 maxTasks 个任务（默认 8，可自定义）", async () => {
		const tenTasks = Array.from({ length: 10 }, (_item, index) => ({ title: "任务 " + (index + 1), requirement: "要求" }))
		const llm = fakeLLM(() => llmTasks(tenTasks))
		const defaultPlan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(defaultPlan.tasks).to.have.length(MAX_GUIDE_TASKS)
		clearGuidePlanCache()
		const limited = await planGuideTasks(REGEX_GUIDE, llm.deps, { maxTasks: 2 })
		expect(limited.tasks).to.have.length(2)
	})

	it("G-7 非法 difficulty 按序号估计（首个 easy，其余 medium），合法值保留", async () => {
		const llm = fakeLLM(() =>
			llmTasks([
				{ title: "A", requirement: "要求", difficulty: "very hard" },
				{ title: "B", requirement: "要求", difficulty: "HARD" },
				{ title: "C", requirement: "要求" },
			]),
		)
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(plan.tasks.map((task) => task.estimatedDifficulty)).to.deep.equal(["easy", "hard", "medium"])
	})

	it("G-8 模型抛错 → 正则兜底，reason 含原因但不含堆栈", async () => {
		const llm = fakeLLM(() => {
			throw new Error("模型返回了非法内容")
		})
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps)
		expect(plan.source).to.equal("regex")
		expect(plan.tasks.length).to.be.above(0)
		expect(plan.reason).to.contain("模型返回了非法内容")
		expect(plan.reason).to.not.contain("    at ")
	})

	it("G-9 模型超时 → 正则兜底，reason 提到超时", async () => {
		const llm = fakeLLM(() => new Promise<string>(() => undefined))
		const plan = await planGuideTasks(REGEX_GUIDE, llm.deps, { timeoutMs: 20 })
		expect(plan.source).to.equal("regex")
		expect(plan.tasks.length).to.be.above(0)
		expect(plan.reason).to.contain("超时")
	})

	it("G-10 模型返回 {} 或空任务数组 → 正则兜底", async () => {
		const emptyObject = fakeLLM(() => "{}")
		const planA = await planGuideTasks(REGEX_GUIDE, emptyObject.deps)
		expect(planA.source).to.equal("regex")

		clearGuidePlanCache()
		const emptyTasks = fakeLLM(() => llmTasks([]))
		const planB = await planGuideTasks(REGEX_GUIDE, emptyTasks.deps)
		expect(planB.source).to.equal("regex")
	})

	it("G-11 正则识别 实验任务一/实验任务 2/任务三/第三部分 四种标题", async () => {
		const plan = await planGuideTasks(REGEX_GUIDE)
		expect(plan.source).to.equal("regex")
		expect(plan.tasks.map((task) => task.title)).to.deep.equal(["准备采购清单", "统计数据", "生成报表", "函数与循环"])
		expect(plan.tasks.map((task) => task.index)).to.deep.equal([1, 2, 3, 4])
	})

	it("G-12 正则任务块的要求取块内正文，阅读材料段落被剔除并拆成 readingRefs", async () => {
		const plan = await planGuideTasks(REGEX_GUIDE)
		const first = plan.tasks[0]
		expect(first.requirement).to.contain("append")
		expect(first.requirement).to.not.contain("阅读材料")
		expect(first.readingRefs).to.deep.equal(["3.1.1 Numbers", "5.5 Dictionaries"])
	})

	it("G-13 正则阅读材料最多 6 条", async () => {
		const guide = [
			"实验任务一：阅读很多材料",
			"按要求完成实验。",
			"阅读材料：第一章 Numbers、第二章 Variables、第三章 Strings、第四章 Lists、第五章 Dictionaries、第六章 Tuples、第七章 Sets",
		].join("\n")
		const plan = await planGuideTasks(guide)
		expect(plan.source).to.equal("regex")
		expect(plan.tasks[0].readingRefs).to.have.length(6)
		expect(plan.tasks[0].readingRefs[0]).to.equal("第一章 Numbers")
	})

	it("G-14 正则要求正文截 600 字", async () => {
		const guide = ["实验任务一：超长要求", "乙".repeat(900)].join("\n")
		const plan = await planGuideTasks(guide)
		expect(plan.tasks[0].requirement).to.have.length(TASK_REQUIREMENT_MAX_CHARS)
	})

	it("G-15 概念词典命中中英文考点（标题与正文都扫）", async () => {
		const guide = [
			"实验任务一：字符串与列表",
			"使用 append、split、join，配合 for 循环和 f-string 输出，并用 isinstance 判断类型。",
		].join("\n")
		const plan = await planGuideTasks(guide)
		const concepts = plan.tasks[0].concepts
		for (const expected of ["字符串", "列表", "append", "split", "join", "循环", "f-string", "isinstance"]) {
			expect(concepts).to.include(expected)
		}
	})

	it("G-16 无任务标题且模型也失败 → source none、不抛错", async () => {
		const llm = fakeLLM(() => Promise.reject(new Error("网络错误")))
		const plan = await planGuideTasks("这是一份没有任务标题的普通说明文字。", llm.deps)
		expect(plan.source).to.equal("none")
		expect(plan.tasks).to.deep.equal([])
		expect(plan.reason).to.contain("未能从指导书中解析出任务")
	})

	it("G-17 缓存：同参数命中不重复调模型；TTL 过期 / clear / 不同 assignmentId 会重新解析", async () => {
		const llm = fakeLLM(() => llmTasks([{ title: "缓存任务", requirement: "要求" }]))
		let clock = 1_000_000
		const now = () => clock

		const first = await planGuideTasks(REGEX_GUIDE, llm.deps, { assignmentId: "a1", now })
		expect(first.source).to.equal("llm")
		await planGuideTasks(REGEX_GUIDE, llm.deps, { assignmentId: "a1", now })
		expect(llm.calls).to.have.length(1) // 命中缓存

		clock += DEFAULT_GUIDE_PLAN_CACHE_TTL_MS + 1
		await planGuideTasks(REGEX_GUIDE, llm.deps, { assignmentId: "a1", now })
		expect(llm.calls).to.have.length(2) // TTL 过期

		clearGuidePlanCache()
		await planGuideTasks(REGEX_GUIDE, llm.deps, { assignmentId: "a1", now })
		expect(llm.calls).to.have.length(3) // 手动清空

		await planGuideTasks(REGEX_GUIDE, llm.deps, { assignmentId: "a2", now })
		expect(llm.calls).to.have.length(4) // 不同作业不共享缓存
	})
})
