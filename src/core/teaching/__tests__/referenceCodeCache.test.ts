import { expect } from "chai"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
	formatReferenceMaterial,
	MAX_REFERENCE_TOTAL_CHARS,
	REFERENCE_MATERIAL_TITLE,
	readReferenceCache,
	referenceCachePath,
	writeReferenceCache,
} from "../referenceCodeCache"

/**
 * P2 · 参考代码缓存
 *
 * 守两条边界：① 参考代码只进扩展全局存储，不进学生工作区；② 读失败/损坏必须降级为
 * null（普通答疑），绝不抛。
 */
describe("referenceCodeCache — 参考代码缓存", () => {
	let root = ""

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "ref-cache-"))
	})

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true })
	})

	it("★ 写入后能读回，路径在 storageRoot/teaching/references 下", () => {
		const res = writeReferenceCache({
			storageRoot: root,
			assignmentId: "task_week5",
			files: [{ name: "main.py", content: "def f():\n    return 1\n" }],
			now: new Date("2026-01-02T03:04:05.000Z"),
		})
		expect(res.ok).to.equal(true)
		expect(res.path).to.equal(referenceCachePath(root, "task_week5"))
		expect((res.path ?? "").startsWith(path.join(root, "teaching", "references"))).to.equal(true)
		const cache = readReferenceCache(root, "task_week5")
		expect(cache?.assignmentId).to.equal("task_week5")
		expect(cache?.fetchedAt).to.equal("2026-01-02T03:04:05.000Z")
		expect(cache?.files.length).to.equal(1)
		expect(cache?.files[0].name).to.equal("main.py")
		expect(cache?.files[0].bytes).to.be.greaterThan(0)
	})

	it("★ assignmentId 被 sanitize，路径不能越界", () => {
		const res = writeReferenceCache({ storageRoot: root, assignmentId: "../evil/id", files: [{ name: "a.py", content: "x = 1" }] })
		expect(res.ok).to.equal(true)
		expect((res.path ?? "").includes("..")).to.equal(false)
		expect(res.path?.startsWith(root)).to.equal(true)
		// 写进去的内容一样能读回（同一 sanitize 规则）
		expect(readReferenceCache(root, "../evil/id")?.files[0].content).to.equal("x = 1")
	})

	it("★ 单文件超过 200KB 字节被截断并标注", () => {
		const res = writeReferenceCache({
			storageRoot: root,
			assignmentId: "big",
			files: [{ name: "big.py", content: "a".repeat(250_000) }],
		})
		expect(res.ok).to.equal(true)
		const cache = readReferenceCache(root, "big")
		expect(cache?.files[0].content).to.include("（已截断）")
		expect(cache?.files[0].bytes).to.be.lessThan(250_000)
	})

	it("★ 总字符数超过上限时后续文件被截断（总量受控）", () => {
		const res = writeReferenceCache({
			storageRoot: root,
			assignmentId: "many",
			files: [
				{ name: "a.py", content: "a".repeat(30_000) },
				{ name: "b.py", content: "b".repeat(30_000) },
			],
		})
		expect(res.ok).to.equal(true)
		const total = (res.cache?.files ?? []).reduce((sum, f) => sum + f.content.length, 0)
		expect(total).to.be.lessThan(MAX_REFERENCE_TOTAL_CHARS + 200)
		expect(res.cache?.files[1].content).to.include("（已截断）")
	})

	it("★ 空正文文件被跳过；全空也不报错", () => {
		const res = writeReferenceCache({ storageRoot: root, assignmentId: "empty", files: [{ name: "a.py", content: "   " }] })
		expect(res.ok).to.equal(true)
		expect(res.cache?.files.length).to.equal(0)
	})

	it("★ 读不存在 / 损坏的缓存 → null（降级普通答疑，不抛）", () => {
		expect(readReferenceCache(root, "none")).to.equal(null)
		const file = referenceCachePath(root, "broken")
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, "{not-json", "utf8")
		expect(readReferenceCache(root, "broken")).to.equal(null)
		fs.writeFileSync(file, JSON.stringify({ fetchedAt: "x", files: [{ name: 1 }] }), "utf8")
		expect(readReferenceCache(root, "broken")).to.equal(null)
	})

	it("★ formatReferenceMaterial：带标题、文件名、正文与「仅模型可见」声明", () => {
		const cache = {
			assignmentId: "a",
			fetchedAt: "2026-01-01T00:00:00.000Z",
			files: [{ name: "main.py", content: "def solve():\n    pass\n", bytes: 20 }],
		}
		const text = formatReferenceMaterial(cache)
		expect(text).to.include(REFERENCE_MATERIAL_TITLE)
		expect(text).to.include("仅模型可见")
		expect(text).to.include("main.py")
		expect(text).to.include("def solve()")
		expect(text.includes("不得原样输出")).to.equal(true)
	})

	it("★ formatReferenceMaterial：null/空缓存 → 空串；maxChars 截断", () => {
		expect(formatReferenceMaterial(null)).to.equal("")
		expect(formatReferenceMaterial({ assignmentId: "a", fetchedAt: "t", files: [] })).to.equal("")
		const cache = {
			assignmentId: "a",
			fetchedAt: "t",
			files: [{ name: "main.py", content: "x".repeat(5000), bytes: 5000 }],
		}
		const clipped = formatReferenceMaterial(cache, 1000)
		expect(clipped.length).to.be.lessThan(1100)
		expect(clipped).to.include("（已截断）")
	})
})
