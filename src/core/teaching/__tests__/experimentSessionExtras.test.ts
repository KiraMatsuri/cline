import { expect } from "chai"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
	activeExperimentPath,
	readActiveExperiment,
	startExperimentSession,
	toExperimentSessionView,
} from "../ExperimentSession"

/**
 * 缺陷代码模式（P2）· 会话字段
 *
 * 要求：新字段可选。改造前写入的 active-experiment.json 必须照常读出来（旧会话不能坏）。
 */
describe("experimentSession — 缺陷代码模式的会话字段", () => {
	let ws = ""

	beforeEach(() => {
		ws = fs.mkdtempSync(path.join(os.tmpdir(), "exp-session-ext-"))
	})

	afterEach(() => {
		fs.rmSync(ws, { recursive: true, force: true })
	})

	it("★ 新字段 roundtrip：experimentKind / starterFiles / hasReference", () => {
		startExperimentSession({
			workspaceRoot: ws,
			assignmentId: "t_defect",
			assignmentTitle: "统计偶数",
			experimentKind: "defect_fix",
			starterFiles: ["main1.py", "main2.py"],
			hasReference: true,
			now: new Date("2026-01-01T00:00:00.000Z"),
		})
		const session = readActiveExperiment(ws)
		expect(session?.experimentKind).to.equal("defect_fix")
		expect(session?.starterFiles).to.deep.equal(["main1.py", "main2.py"])
		expect(session?.hasReference).to.equal(true)

		const view = toExperimentSessionView(ws, session)
		expect(view.experimentKind).to.equal("defect_fix")
		expect(view.starterFiles).to.deep.equal(["main1.py", "main2.py"])
		expect(view.hasReference).to.equal(true)
	})

	it("★ 旧会话文件（无新字段）照常可读，字段为 undefined", () => {
		const file = activeExperimentPath(ws)
		expect(file).to.be.a("string")
		fs.mkdirSync(path.dirname(file as string), { recursive: true })
		fs.writeFileSync(
			file as string,
			JSON.stringify({
				assignmentId: "t_legacy",
				language: "python",
				template: "main.py",
				startedAt: "2025-01-01T00:00:00.000Z",
				status: "active",
			}),
			"utf8",
		)
		const session = readActiveExperiment(ws)
		expect(session?.assignmentId).to.equal("t_legacy")
		expect(session?.experimentKind).to.equal(undefined)
		expect(session?.starterFiles).to.equal(undefined)
		expect(session?.hasReference).to.equal(undefined)
	})

	it("★ 非法 experimentKind 被忽略（不污染会话）", () => {
		const file = activeExperimentPath(ws) as string
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(
			file,
			JSON.stringify({
				assignmentId: "t_bad",
				startedAt: "2025-01-01T00:00:00.000Z",
				status: "active",
				experimentKind: "whatever",
				starterFiles: ["main.py", 42, "  "],
				hasReference: "yes",
			}),
			"utf8",
		)
		const session = readActiveExperiment(ws)
		expect(session?.experimentKind).to.equal(undefined)
		expect(session?.starterFiles).to.deep.equal(["main.py"])
		expect(session?.hasReference).to.equal(undefined)
	})
})
