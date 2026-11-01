import "should"
import { describe, it } from "mocha"

import type { GuideTask } from "../guideTaskPlanner"
import {
	assembleQuestionMaterials,
	buildDialogueMaterial,
	buildTextbookQueries,
	buildWeaknessMaterial,
	GUIDE_MAX_CHARS,
	GUIDE_MIN_DESCRIPTION_CHARS,
	loadGuideText,
	toDetailAttachments,
} from "../questionMaterials"

/**
 * 指导书装配（P1）
 *
 * 这一层最容易出错的地方不是「取到正文」，而是各种取不到时的降级：
 * 附件解析失败、网络抛错、description 只有空白、附件全是压缩包……都必须安静地降级，
 * 因为出题失败会阻断学生提交，而指导书只是锦上添花。
 */

const LONG_DESCRIPTION = "实验目标：掌握 Python 的数据类型与类型转换。".repeat(20) // ≥ 200 字

const MD_ATTACHMENT = { id: 7, original_name: "实验02-指导书.md", file_size: 4096, mime_type: "text/markdown" }

interface FetchCall {
	assignmentId: string
	attachmentId: string | number
}

type FetchResult = { ok: boolean; text?: string; error?: string; unsupported?: boolean }

function fetcher(impl: (assignmentId: string, attachmentId: string | number) => Promise<FetchResult>): {
	calls: FetchCall[]
	fetch: (a: string, f: string | number) => Promise<FetchResult>
} {
	const calls: FetchCall[] = []
	return {
		calls,
		fetch: async (assignmentId: string, attachmentId: string | number) => {
			calls.push({ assignmentId, attachmentId })
			return impl(assignmentId, attachmentId)
		},
	}
}

describe("指导书装配 loadGuideText（P1 / M-1~M-12）", () => {
	it("description 足够长 → 直接用 description，不请求附件", async () => {
		const f = fetcher(async () => ({ ok: true, text: "附件正文" }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", description: LONG_DESCRIPTION, attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("description")
		guide.text.should.equal(LONG_DESCRIPTION.trim())
		guide.truncated.should.be.false()
		f.calls.length.should.equal(0)
	})

	it("description 过短 + 附件成功 → 附件在前、description 追加，source=mixed", async () => {
		const f = fetcher(async () => ({ ok: true, text: "附件里的完整指导书正文" }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", description: "一句话简介", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("mixed")
		guide.text.indexOf("附件里的完整指导书正文").should.equal(0) // 附件必须在最前面
		guide.text.should.containEql("一句话简介")
		guide.text.indexOf("一句话简介").should.be.above(guide.text.indexOf("附件里的完整指导书正文"))
		guide.attachmentName!.should.equal(MD_ATTACHMENT.original_name)
		f.calls[0].attachmentId.should.equal(7)
	})

	it("没有 description，附件成功 → source=attachment", async () => {
		const f = fetcher(async () => ({ ok: true, text: "只有附件" }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("attachment")
		guide.text.should.equal("只有附件")
	})

	it("附件解析失败 → 降级到 description 并记 warning，不抛错", async () => {
		const f = fetcher(async () => ({ ok: false, error: "unexpected end of file", unsupported: false }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", description: "短简介", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("description")
		guide.text.should.equal("短简介")
		guide.warnings.join("|").should.containEql("解析失败")
	})

	it("附件 fetch 抛错 → 不抛出，仍然返回 description", async () => {
		const f = fetcher(async () => {
			throw new Error("fetch failed")
		})
		const guide = await loadGuideText({
			assignment: { id: "hw-1", description: "短简介", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("description")
		guide.warnings.join("|").should.containEql("读取异常")
	})

	it("既无 description 也无 attachments → 空正文 + source=none + warnings", async () => {
		const f = fetcher(async () => ({ ok: true, text: "不该被调用" }))
		const guide = await loadGuideText({ assignment: { id: "hw-1" }, fetchAttachmentText: f.fetch })
		guide.text.should.equal("")
		guide.source.should.equal("none")
		guide.warnings.length.should.be.above(0)
		f.calls.length.should.equal(0)
	})

	it("附件都不可预览（.zip）→ 不请求解析，空正文", async () => {
		const f = fetcher(async () => ({ ok: true, text: "不该被调用" }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", attachments: [{ id: 3, original_name: "源码.zip", mime_type: "application/zip" }] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("none")
		guide.truncated.should.be.false()
		f.calls.length.should.equal(0)
		guide.warnings.join("|").should.containEql("没有可解析")
	})

	it("超过 12000 字 → 截断且 truncated=true", async () => {
		const huge = "概".repeat(GUIDE_MAX_CHARS + 500)
		const f = fetcher(async () => ({ ok: true, text: huge }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.text.length.should.equal(GUIDE_MAX_CHARS)
		guide.truncated.should.be.true()
		guide.warnings.join("|").should.containEql("已截断")
	})

	it("空白 description 视为没有 description → 走附件，source=attachment", async () => {
		const f = fetcher(async () => ({ ok: true, text: "附件正文" }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", description: "    ", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("attachment")
		guide.text.should.equal("附件正文")
	})

	it("多个附件 → 优先 md 指导书（复用 pickGuideAttachment 的优先级）", async () => {
		const f = fetcher(async () => ({ ok: true, text: "md 正文" }))
		await loadGuideText({
			assignment: {
				id: "hw-1",
				attachments: [
					{ id: 11, original_name: "截图.png", mime_type: "image/png" },
					{ id: 12, original_name: "说明.txt", mime_type: "text/plain" },
					{ id: 13, original_name: "实验指导书.md", mime_type: "text/markdown" },
				],
			},
			fetchAttachmentText: f.fetch,
		})
		f.calls.length.should.equal(1)
		f.calls[0].attachmentId.should.equal(13)
	})

	it("附件返回空正文 → 视为取不到并记 warning", async () => {
		const f = fetcher(async () => ({ ok: true, text: "   " }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("none")
		guide.warnings.join("|").should.containEql("解析失败")
	})

	it("description 恰好在阈值上（200 字）→ 视为正文，不再取附件", async () => {
		const exact = "字".repeat(GUIDE_MIN_DESCRIPTION_CHARS)
		const f = fetcher(async () => ({ ok: true, text: "附件正文" }))
		const guide = await loadGuideText({
			assignment: { id: "hw-1", description: exact, attachments: [MD_ATTACHMENT] },
			fetchAttachmentText: f.fetch,
		})
		guide.source.should.equal("description")
		f.calls.length.should.equal(0)
	})

	it("toDetailAttachments 把后端字段名映射成面板输入形状", () => {
		const mapped = toDetailAttachments([MD_ATTACHMENT])
		mapped.length.should.equal(1)
		mapped[0].should.eql({ id: 7, name: "实验02-指导书.md", size: 4096, mimeType: "text/markdown" })
	})
})

/** 日志行事件：字段与 StudentLogPersister 写出的一致（eventType/role/rawContent） */
function logLines(events: Array<Record<string, unknown>>): Buffer {
	return Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8")
}

function turn(role: "user" | "assistant", rawContent: string, turnIndex = 1): Record<string, unknown> {
	return { eventType: "turn_message", role, rawContent, turnIndex, ts: "2026-11-01T10:00:00.000Z" }
}

function task(index: number, title: string, concepts: string[], readingRefs: string[] = []): GuideTask {
	return { index, title, requirement: "完成本任务", concepts, readingRefs, estimatedDifficulty: "medium" }
}

describe("出题材料装配（P2 / M-13~M-20）", () => {
	it("M-13 对话摘要只取最近 3 轮学生提问 + 最后一条助手回答", () => {
		const buffer = logLines([
			turn("user", "第一轮问题"),
			turn("assistant", "第一轮回答"),
			turn("user", "第二轮问题"),
			turn("user", "第三轮问题"),
			turn("user", "第四轮问题"),
			turn("assistant", "最后一条回答"),
		])
		const dialogue = buildDialogueMaterial(buffer)
		dialogue.turns.should.equal(3)
		dialogue.digest.should.containEql("最后一条回答")
		dialogue.digest.should.not.containEql("第一轮问题") // 更早的轮次不进摘要
		dialogue.digest.should.not.containEql("第一轮回答")
		dialogue.digest.indexOf("第四轮问题").should.be.greaterThan(dialogue.digest.indexOf("第二轮问题"))
	})

	it("M-14 助手回答里的 DSML/工具标签被剥离，只留纯文本", () => {
		const buffer = logLines([
			turn("user", "这是什么意思"),
			turn("assistant", '<|tool_call|>{"path":"a.py"}<|end|> 这段代码用了字典做缓存 <function_calls><invoke name="x"></invoke></function_calls>'),
		])
		const dialogue = buildDialogueMaterial(buffer)
		dialogue.digest.should.not.containEql("tool_call")
		dialogue.digest.should.not.containEql("function_calls")
		dialogue.digest.should.containEql("字典做缓存")
	})

	it("M-15 对话摘要中的密钥被脱敏（与提交包打码同一套）", () => {
		const buffer = logLines([turn("user", '我的 api_key = "sk-1234567890abcdef" 是不是配错了？')])
		const dialogue = buildDialogueMaterial(buffer)
		dialogue.digest.should.not.containEql("sk-1234567890abcdef")
	})

	it("M-16 questionHints 统计「为什么/区别/报错」类追问，最多看最近 3 轮", () => {
		const buffer = logLines([
			turn("user", "为什么这里要用字典？"),
			turn("user", "这两者有什么区别"),
			turn("user", "今天天气不错"),
			turn("user", "为什么报错了"),
		])
		buildDialogueMaterial(buffer).questionHints.should.equal(2)
		buildDialogueMaterial(logLines([])).questionHints.should.equal(0)
	})

	it("M-17 薄弱点：失败命令 + 报错行（跳过 traceback 噪音）+ 学生卡住的追问", () => {
		const weakness = buildWeaknessMaterial({
			runTraces: [
				{
					command: "python lru.py",
					exit_code: 1,
					stderr_tail: 'Traceback (most recent call last):\n  File "lru.py", line 3, in <module>\nValueError: invalid literal for int()',
				},
				{ command: "python ok.py", exit_code: 0, stdout_tail: "all pass" },
			],
			logBuffer: logLines([turn("user", "这个报错我不理解")]),
		})
		weakness.failedCommands.join("|").should.containEql("python lru.py（exit 1）")
		weakness.failedCommands.join("|").should.not.containEql("python ok.py")
		weakness.errorHints.length.should.equal(1)
		weakness.errorHints[0].should.containEql("ValueError")
		weakness.errorHints[0].should.not.containEql("Traceback")
		weakness.struggleSignals.join("|").should.containEql("学生追问")
	})

	it("M-18 教材检索 query：任务概念优先、去重、上限 8 条", () => {
		const tasks = [
			task(1, "数据类型", ["整数", "浮点数"], ["第 2 章 变量"]),
			task(2, "类型转换", ["整数", "type 函数"], []),
		]
		const queries = buildTextbookQueries(tasks)
		queries.should.eql(["整数", "浮点数", "type 函数", "第 2 章 变量"])
		buildTextbookQueries([]).length.should.equal(0)
		const many = buildTextbookQueries([task(1, "t", Array.from({ length: 12 }, (_, i) => `概念${i}`))])
		many.length.should.equal(8)
	})

	it("M-19 assembleQuestionMaterials：教材总预算 6000 字，超预算的片段整段跳过", () => {
		const guide = { text: "指导书正文".repeat(10), source: "description" as const, truncated: false, warnings: [] }
		const materials = assembleQuestionMaterials({
			guide,
			textbook: [
				{ title: "片段1", text: "甲".repeat(3000), sourceChunkId: "c1" },
				{ title: "片段2", text: "乙".repeat(3000), sourceChunkId: "c2" },
				{ title: "片段3", text: "丙".repeat(2000), sourceChunkId: "c3" },
			],
			logBuffer: logLines([turn("user", "为什么报错")]),
			runTraces: [{ command: "python a.py", exit_code: 2, stderr_tail: "IndexError: list index out of range" }],
			codeFiles: [{ relPath: "a.py", content: "print(1)" }],
		})
		materials.textbook.length.should.equal(2)
		materials.textbook.map((item) => item.sourceChunkId).should.eql(["c1", "c2"])
		materials.meta.textbookChars.should.equal(6000)
	})

	it("M-20 assembleQuestionMaterials：meta 记录来源与各材料字数，warnings 透传", () => {
		const guide = { text: "任务一：实现整数加法", source: "attachment" as const, truncated: false, warnings: ["附件解析告警"] }
		const materials = assembleQuestionMaterials({
			guide,
			textbook: [{ title: "片段", text: "整数是 Python 的基本类型", sourceChunkId: "c1" }],
			logBuffer: logLines([turn("user", "这里为什么报错")]),
			codeFiles: [{ relPath: "a.py", content: "print(1)" }],
		})
		materials.meta.guideChars.should.equal(guide.text.length)
		materials.meta.dialogueChars.should.be.greaterThan(0)
		const sources = materials.meta.sources.join("|")
		sources.should.containEql("guide:attachment")
		sources.should.containEql("textbook:1")
		sources.should.containEql("dialogue")
		sources.should.containEql("weakness")
		sources.should.containEql("code:1")
		materials.meta.warnings.should.containEql("附件解析告警")
	})
})

