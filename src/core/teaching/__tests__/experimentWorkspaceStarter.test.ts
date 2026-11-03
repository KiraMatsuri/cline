import { expect } from "chai"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
	ensureExperimentWorkspace,
	experimentDirFor,
	readExperimentTaskFile,
} from "../ExperimentWorkspace"

/**
 * 缺陷代码模式（P2）· 起始代码落盘
 *
 * 不变量：起始代码只在**缺失时**写入；学生改过之后再次进入实验不能被重置。
 */
describe("experimentWorkspace — 缺陷代码模式的起始代码", () => {
	let ws = ""

	beforeEach(() => {
		ws = fs.mkdtempSync(path.join(os.tmpdir(), "exp-starter-"))
	})

	afterEach(() => {
		fs.rmSync(ws, { recursive: true, force: true })
	})

	it("★ 多份起始代码按顺序落盘，task.json 记录类型/文件名/参考标记", () => {
		const res = ensureExperimentWorkspace({
			workspaceRoot: ws,
			assignmentId: "t_starter",
			starterFiles: [
				{ name: "main1.py", content: "# 1. 统计偶数\n" },
				{ name: "main2.py", content: "# 1. 统计奇数\n" },
			],
			experimentKind: "defect_fix",
			hasReference: true,
		})
		expect(res.ok).to.equal(true)
		expect(res.created).to.equal(true)
		expect(fs.readFileSync(path.join(res.dir, "main1.py"), "utf8")).to.equal("# 1. 统计偶数\n")
		expect(fs.readFileSync(path.join(res.dir, "main2.py"), "utf8")).to.equal("# 1. 统计奇数\n")
		expect(path.basename(res.templatePath ?? "")).to.equal("main1.py")

		const task = readExperimentTaskFile(res.dir)
		expect(task?.experimentKind).to.equal("defect_fix")
		expect(task?.starterFiles).to.deep.equal(["main1.py", "main2.py"])
		expect(task?.hasReference).to.equal(true)
	})

	it("★ 二次进入：学生改过的起始代码不被覆盖", () => {
		const res = ensureExperimentWorkspace({
			workspaceRoot: ws,
			assignmentId: "t_keep",
			starterFiles: [{ name: "main.py", content: "# 1. 原始缺陷代码\n" }],
			experimentKind: "defect_fix",
		})
		const target = path.join(res.dir, "main.py")
		fs.writeFileSync(target, "# 学生已修改\n", "utf8")

		const again = ensureExperimentWorkspace({
			workspaceRoot: ws,
			assignmentId: "t_keep",
			starterFiles: [{ name: "main.py", content: "# 1. 原始缺陷代码\n" }],
			experimentKind: "defect_fix",
		})
		expect(again.ok).to.equal(true)
		expect(again.created).to.equal(false)
		expect(fs.readFileSync(target, "utf8")).to.equal("# 学生已修改\n")
	})

	it("★ 旧调用（无起始代码）保持 standard，task.json 兼容", () => {
		const res = ensureExperimentWorkspace({ workspaceRoot: ws, assignmentId: "t_old" })
		const task = readExperimentTaskFile(res.dir)
		expect(task?.experimentKind).to.equal("standard")
		expect(task?.starterFiles).to.deep.equal([])
		expect(task?.hasReference).to.equal(false)
		expect(fs.existsSync(experimentDirFor(ws, "t_old"))).to.equal(true)
	})
})
