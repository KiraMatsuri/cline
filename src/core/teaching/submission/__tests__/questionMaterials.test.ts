import "should"
import { describe, it } from "mocha"

import { loadGuideText, GUIDE_MAX_CHARS, GUIDE_MIN_DESCRIPTION_CHARS, toDetailAttachments } from "../questionMaterials"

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
