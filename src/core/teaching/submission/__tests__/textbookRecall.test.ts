import { expect } from "chai"
import { beforeEach, describe, it } from "mocha"

import {
	clearTextbookCache,
	DEFAULT_CACHE_TTL_MS,
	DEFAULT_MAX_TOTAL_CHARS,
	DEFAULT_PER_CHUNK_CHARS,
	recallTextbookChunks,
} from "../textbookRecall"

/**
 * 教材召回（P2 / R-1 ~ R-12）
 *
 * 这一层的契约是「**永不抛错、绝不联网**」：lib/wiki 是只读的锦上添花能力，
 * 没有教材、服务端没起、请求超时，都必须安静地返回空数组，让出题流程继续。
 * 因此这里全部注入假 fetchImpl，同时验证「取全文而不是 snippet」这个关键点。
 */

interface RecordedRequest {
	url: string
	init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }
}

type Handler = (url: string, init?: RecordedRequest["init"]) => Response | Promise<Response>

function jsonResponse(body: unknown, ok = true, status = 200): Response {
	return { ok, status, json: async () => body } as unknown as Response
}

function mockFetch(handler: Handler): { calls: RecordedRequest[]; fetchImpl: typeof fetch } {
	const calls: RecordedRequest[] = []
	const fetchImpl = (async (input: unknown, init?: RecordedRequest["init"]) => {
		const url = String(input)
		calls.push({ url, init })
		return handler(url, init)
	}) as unknown as typeof fetch
	return { calls, fetchImpl }
}

/** 标准的 wiki 后端：search 返回 id，chunk 返回全文 */
function wikiBackend(chunks: Record<string, { title: string; text: string }>, searchLimitHits = 1) {
	return mockFetch((url) => {
		if (url.includes("/api/v1/wiki/search")) {
			const keys = Object.keys(chunks).slice(0, searchLimitHits)
			return jsonResponse({ hits: keys.map((id) => ({ id, title: chunks[id].title, snippet: "搜到的 200 字摘要" })) })
		}
		const chunkId = new URL(url).searchParams.get("chunk_id") ?? ""
		const hit = chunks[chunkId]
		if (!hit) return jsonResponse({ message: "not found" }, false, 404)
		return jsonResponse({ text: hit.text, title: hit.title })
	})
}

describe("教材召回 recallTextbookChunks（P2 / R-1~R-12）", () => {
	beforeEach(() => {
		clearTextbookCache()
	})

	it("R-1 先 search 拿 id 再取 chunk 全文，URL 拼接与请求头正确", async () => {
		const mock = wikiBackend({ c1: { title: "3.1 Numbers", text: "int 是整数类型，float 是浮点类型。" } })
		const chunks = await recallTextbookChunks(["整数 类型"], { apiBase: "http://x:4001/", fetchImpl: mock.fetchImpl })

		expect(chunks).to.have.length(1)
		expect(chunks[0].chunkId).to.equal("c1")
		expect(chunks[0].title).to.equal("3.1 Numbers")
		expect(chunks[0].text).to.equal("int 是整数类型，float 是浮点类型。")
		expect(mock.calls[0].url).to.equal(
			"http://x:4001/api/v1/wiki/search?q=" + encodeURIComponent("整数 类型") + "&limit=3",
		)
		expect(mock.calls[1].url).to.equal("http://x:4001/api/v1/wiki/chunk?chunk_id=c1")
		expect(mock.calls[0].init?.method).to.equal("GET")
		expect(mock.calls[0].init?.headers?.Accept).to.equal("application/json")
	})

	it("R-2 必须用 chunk 全文，而不是 search 返回的 snippet", async () => {
		const fullText = "长".repeat(1000)
		const mock = wikiBackend({ c1: { title: "全文", text: fullText } })
		const chunks = await recallTextbookChunks(["列表"], { apiBase: "http://x:4001", fetchImpl: mock.fetchImpl })

		expect(chunks[0].text).to.equal("长".repeat(DEFAULT_PER_CHUNK_CHARS))
		expect(chunks[0].text).to.not.contain("搜到的 200 字摘要")
		expect(mock.calls.some((call) => call.url.includes("/api/v1/wiki/chunk"))).to.equal(true)
	})

	it("R-3 正文按 perChunkChars 截断（自定义值优先）", async () => {
		const mock = wikiBackend({ c1: { title: "短", text: "0123456789abcdef" } })
		const chunks = await recallTextbookChunks(["x"], {
			apiBase: "http://x:4001",
			fetchImpl: mock.fetchImpl,
			perChunkChars: 5,
		})
		expect(chunks[0].text).to.equal("01234")
	})

	it("R-4 总字数超过 maxTotalChars 后跳过后续片段", async () => {
		const mock = wikiBackend(
			{
				c1: { title: "一", text: "甲".repeat(400) },
				c2: { title: "二", text: "乙".repeat(400) },
			},
			2,
		)
		const chunks = await recallTextbookChunks(["查询"], {
			apiBase: "http://x:4001",
			fetchImpl: mock.fetchImpl,
			maxTotalChars: 500,
		})
		expect(chunks).to.have.length(1)
		expect(chunks[0].chunkId).to.equal("c1")
	})

	it("R-5 多个 query 命中同一 chunk 时按 chunkId 去重（chunk 只请求一次）", async () => {
		const mock = wikiBackend({ c9: { title: "同一条", text: "正文" } })
		const chunks = await recallTextbookChunks(["列表", "列表操作"], {
			apiBase: "http://x:4001",
			fetchImpl: mock.fetchImpl,
		})
		expect(chunks).to.have.length(1)
		const chunkCalls = mock.calls.filter((call) => call.url.includes("/api/v1/wiki/chunk"))
		expect(chunkCalls).to.have.length(1)
	})

	it("R-6 query 会 trim、去空、去重，并受 maxQueries 限制", async () => {
		const mock = wikiBackend({})
		await recallTextbookChunks([" a ", "a", "", "   ", "b"], {
			apiBase: "http://x:4001",
			fetchImpl: mock.fetchImpl,
			maxQueries: 2,
		})
		const searchCalls = mock.calls.filter((call) => call.url.includes("/api/v1/wiki/search"))
		expect(searchCalls).to.have.length(2)
		expect(searchCalls[0].url).to.contain("q=a")
		expect(searchCalls[1].url).to.contain("q=b")
	})

	it("R-7 search 非 2xx → 静默返回空数组，不请求 chunk", async () => {
		const mock = mockFetch(() => jsonResponse({ message: "boom" }, false, 500))
		const chunks = await recallTextbookChunks(["x"], { apiBase: "http://x:4001", fetchImpl: mock.fetchImpl })
		expect(chunks).to.deep.equal([])
		expect(mock.calls.filter((call) => call.url.includes("/api/v1/wiki/chunk"))).to.have.length(0)
	})

	it("R-8 单个 chunk 取全文失败 → 跳过它、继续后面的 chunk", async () => {
		const mock = mockFetch((url) => {
			if (url.includes("/api/v1/wiki/search")) {
				return jsonResponse({ hits: [{ id: "bad" }, { id: "good" }] })
			}
			if (url.includes("chunk_id=bad")) return jsonResponse({}, false, 404)
			return jsonResponse({ content: "好正文", title: "好片段" })
		})
		const chunks = await recallTextbookChunks(["x"], { apiBase: "http://x:4001", fetchImpl: mock.fetchImpl })
		expect(chunks).to.have.length(1)
		expect(chunks[0].chunkId).to.equal("good")
		expect(chunks[0].title).to.equal("好片段")
	})

	it("R-9 JSON 解析失败 / 网络抛错 / 空 apiBase 都不抛错", async () => {
		const brokenJson = mockFetch(
			() => ({ ok: true, status: 200, json: async () => Promise.reject(new Error("bad json")) }) as unknown as Response,
		)
		const throwing = mockFetch(() => Promise.reject(new Error("fetch failed")))
		const emptyBase = mockFetch(() => jsonResponse({ hits: [] }))

		expect(await recallTextbookChunks(["x"], { apiBase: "http://x:4001", fetchImpl: brokenJson.fetchImpl })).to.deep.equal([])
		expect(await recallTextbookChunks(["x"], { apiBase: "http://x:4001", fetchImpl: throwing.fetchImpl })).to.deep.equal([])
		expect(await recallTextbookChunks(["x"], { apiBase: "  ", fetchImpl: emptyBase.fetchImpl })).to.deep.equal([])
		expect(emptyBase.calls).to.have.length(0)
	})

	it("R-10 超时（AbortController）→ 静默返回空数组", async () => {
		const mock = mockFetch(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
				}),
		)
		const chunks = await recallTextbookChunks(["x"], { apiBase: "http://x:4001", fetchImpl: mock.fetchImpl, timeoutMs: 20 })
		expect(chunks).to.deep.equal([])
		expect(mock.calls).to.have.length(1)
	})

	it("R-11 兼容 hits/results/data/数组 与 id/chunk_id/chunkId、正文/标题字段别名", async () => {
		const mock = mockFetch((url) => {
			if (url.includes("/api/v1/wiki/search")) {
				if (url.includes("q=a1")) return jsonResponse({ results: [{ chunk_id: "c1" }] })
				if (url.includes("q=a2")) return jsonResponse([{ chunkId: "c2" }])
				return jsonResponse({ data: [{ id: "c3" }] })
			}
			const chunkId = new URL(url).searchParams.get("chunk_id")
			return jsonResponse({ data: { chunk_text: "正文-" + chunkId, file_name: "篇-" + chunkId } })
		})
		const chunks = await recallTextbookChunks(["a1", "a2", "a3"], {
			apiBase: "http://x:4001",
			fetchImpl: mock.fetchImpl,
		})
		expect(chunks.map((chunk) => chunk.chunkId)).to.deep.equal(["c1", "c2", "c3"])
		expect(chunks.map((chunk) => chunk.title)).to.deep.equal(["篇-c1", "篇-c2", "篇-c3"])
	})

	it("R-12 同参数命中缓存不重复请求；TTL 过期或 clear 后重新请求", async () => {
		const mock = wikiBackend({ c1: { title: "缓存", text: "正文" } })
		let clock = 1_000_000
		const now = () => clock
		const options = { apiBase: "http://x:4001", fetchImpl: mock.fetchImpl, now }

		await recallTextbookChunks(["q"], options)
		const afterFirst = mock.calls.length
		await recallTextbookChunks(["q"], options)
		expect(mock.calls.length).to.equal(afterFirst) // 命中缓存

		clock += DEFAULT_CACHE_TTL_MS + 1
		await recallTextbookChunks(["q"], options)
		expect(mock.calls.length).to.be.above(afterFirst) // TTL 过期后重新请求

		const beforeClear = mock.calls.length
		clearTextbookCache()
		await recallTextbookChunks(["q"], { ...options, now: () => clock })
		expect(mock.calls.length).to.be.above(beforeClear)
	})

	it("R-13 缓存按 apiBase 隔离，不会串到另一台服务器", async () => {
		const mock = wikiBackend({ c1: { title: "缓存", text: "正文" } })
		await recallTextbookChunks(["q"], { apiBase: "http://a:4001", fetchImpl: mock.fetchImpl })
		const afterFirst = mock.calls.length
		await recallTextbookChunks(["q"], { apiBase: "http://b:4001", fetchImpl: mock.fetchImpl })
		expect(mock.calls.length).to.be.above(afterFirst)
	})

	it("R-14 没有命中时返回空数组且不抛错", async () => {
		const mock = wikiBackend({})
		const chunks = await recallTextbookChunks(["没有对应章节"], {
			apiBase: "http://x:4001",
			fetchImpl: mock.fetchImpl,
		})
		expect(chunks).to.deep.equal([])
	})
})
