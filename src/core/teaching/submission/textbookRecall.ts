/**
 * 教材召回（P2 / 设计 §5.4）
 *
 * 为什么单独成模块：出题链路要「按任务概念去教材里找依据」，但教材只是锦上添花——
 * 没有建立 wiki 索引、服务端没启动、请求超时，都应该安静地返回空数组，绝不阻断出题。
 * 因此这里不 import LLMWikiService（它 import vscode，无法在 mocha 里直接跑），
 * 而是把 fetch 与超时做成可注入参数，同时沿用那边的 URL / 请求头写法。
 *
 * 为什么必须再取一次 chunk 全文：search 返回的 snippet 只有 200 字，而概念题要引用
 * 定义、区别与结论，snippet 往往正好截在关键处 —— 用它出题只能问出很浅的东西。
 */

/** 每个 chunk 正文上限：一段定义/结论通常在这个长度内，再长会挤占 prompt 预算 */
export const DEFAULT_PER_CHUNK_CHARS = 800
/** 所有片段总字数上限：教材引用是补充材料，不能把代码与指导书挤出去 */
export const DEFAULT_MAX_TOTAL_CHARS = 6000
export const DEFAULT_MAX_QUERIES = 8
export const DEFAULT_TIMEOUT_MS = 8000
export const DEFAULT_SEARCH_LIMIT = 3
export const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000

export interface TextbookChunk {
	chunkId: string
	title: string
	text: string
}

export interface TextbookRecallOptions {
	apiBase: string
	fetchImpl?: typeof fetch
	/** 每个 chunk 正文上限，默认 800 字 */
	perChunkChars?: number
	/** 所有片段总字数上限，默认 6000 字 */
	maxTotalChars?: number
	/** 最多检索的 query 数，默认 8 */
	maxQueries?: number
	/** 单次 HTTP 超时，默认 8000ms */
	timeoutMs?: number
	/** 每个 query 的 search limit，默认 3 */
	searchLimit?: number
	/** 内存缓存 TTL，默认 10 分钟 */
	cacheTtlMs?: number
	/** 测试注入时钟，默认 Date.now */
	now?: () => number
}

interface CacheEntry {
	at: number
	chunks: TextbookChunk[]
}

/** key 到片段的内存缓存：同一份材料在一次出题流程里会被反复问到，重复请求纯属浪费 */
const recallCache = new Map<string, CacheEntry>()

/** 清空缓存（单测用；教师修改教材后调用方也可以调一次） */
export function clearTextbookCache(): void {
	recallCache.clear()
}

function toRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function firstString(record: Record<string, unknown>, keys: string[]): string | null {
	for (const key of keys) {
		const value = record[key]
		if (typeof value === "string" && value.trim().length > 0) return value.trim()
		if (typeof value === "number") return String(value)
	}
	return null
}

/**
 * 从 search 响应里取命中项。后端不同版本包在不同字段里（hits/results/data，或 data.hits），
 * 这里逐层容错；拿不到就当作没有命中，让上层静默跳过。
 */
function pickHits(body: unknown, depth = 0): Array<Record<string, unknown>> {
	if (Array.isArray(body)) {
		return body.map(toRecord).filter((item): item is Record<string, unknown> => item !== null)
	}
	const record = toRecord(body)
	if (!record || depth > 2) return []
	for (const key of ["hits", "results", "data", "items"]) {
		const value = record[key]
		if (Array.isArray(value)) return pickHits(value, depth + 1)
		const nested = pickHits(value, depth + 1)
		if (nested.length > 0) return nested
	}
	return []
}

/** chunk 全文响应：正文可能在 text/content/chunk_text，标题可能在 title/name/source/file_name */
function readChunkBody(body: unknown): { text: string; title: string } | null {
	const candidates: Array<Record<string, unknown>> = []
	const root = toRecord(body)
	if (!root) return null
	candidates.push(root)
	for (const key of ["data", "chunk", "item", "result"]) {
		const nested = toRecord(root[key])
		if (nested) candidates.push(nested)
	}
	for (const item of candidates) {
		const text = firstString(item, ["text", "content", "chunk_text"])
		if (!text) continue
		const title = firstString(item, ["title", "name", "source", "file_name"]) ?? ""
		return { text, title }
	}
	return null
}

/** 单次 GET + JSON 解析；任何失败（非 2xx / 解析失败 / 超时 / 网络抛错）一律返回 null，不抛 */
async function getJson(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown | null> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const resp = await fetchImpl(url, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: controller.signal,
		})
		if (!resp || !resp.ok) return null
		return (await resp.json()) as unknown
	} catch {
		return null
	} finally {
		clearTimeout(timer)
	}
}

/**
 * 召回与 queries 相关的教材片段。
 *
 * 顺序：先 search 拿 chunk id（每个 query 一条 search 请求），再逐个 chunk 取全文；
 * 按 chunkId 去重、按出现顺序累积，总字数达到 maxTotalChars 后不再取后续片段。
 * 全程不抛错：最终一个片段都没有也返回空数组。
 */
export async function recallTextbookChunks(
	queries: string[],
	options: TextbookRecallOptions,
): Promise<TextbookChunk[]> {
	const opts = options ?? ({} as TextbookRecallOptions)
	const base = (opts.apiBase ?? "").trim().replace(/\/+$/, "")
	if (!base) return []

	const perChunkChars = Math.max(1, opts.perChunkChars ?? DEFAULT_PER_CHUNK_CHARS)
	const maxTotalChars = Math.max(0, opts.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS)
	const maxQueries = Math.max(0, opts.maxQueries ?? DEFAULT_MAX_QUERIES)
	const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
	const searchLimit = Math.max(1, opts.searchLimit ?? DEFAULT_SEARCH_LIMIT)
	const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
	const now = opts.now ?? Date.now

	// 清洗 query：空白、重复的 query 只会白白多打两次请求
	const cleaned: string[] = []
	const seenQueries = new Set<string>()
	for (const raw of Array.isArray(queries) ? queries : []) {
		const query = String(raw ?? "").trim()
		if (!query || seenQueries.has(query)) continue
		seenQueries.add(query)
		cleaned.push(query)
		if (cleaned.length >= maxQueries) break
	}
	if (cleaned.length === 0 || maxTotalChars <= 0) return []

	const cacheKey = [
		base,
		[...cleaned].sort().join("\u0001"),
		perChunkChars,
		maxTotalChars,
		maxQueries,
		searchLimit,
	].join("|")
	const cached = recallCache.get(cacheKey)
	if (cached && now() - cached.at < cacheTtlMs) return cached.chunks.map((chunk) => ({ ...chunk }))

	const fetchImpl = opts.fetchImpl ?? fetch
	const result: TextbookChunk[] = []
	const seenChunks = new Set<string>()
	let usedChars = 0

	for (const query of cleaned) {
		if (usedChars >= maxTotalChars) break
		const searchUrl = base + "/api/v1/wiki/search?q=" + encodeURIComponent(query) + "&limit=" + searchLimit
		const searchBody = await getJson(searchUrl, fetchImpl, timeoutMs)
		const hits = pickHits(searchBody)
		if (hits.length === 0) continue

		for (const hit of hits) {
			if (usedChars >= maxTotalChars) break
			const chunkId = firstString(hit, ["id", "chunk_id", "chunkId"])
			if (!chunkId || seenChunks.has(chunkId)) continue
			seenChunks.add(chunkId)

			// search 里的 snippet 太短不能用于出题，必须换 chunk 全文
			const chunkUrl = base + "/api/v1/wiki/chunk?chunk_id=" + encodeURIComponent(chunkId)
			const chunkBody = await getJson(chunkUrl, fetchImpl, timeoutMs)
			const chunk = readChunkBody(chunkBody)
			if (!chunk) continue

			const text = chunk.text.slice(0, perChunkChars)
			if (!text) continue
			// 预算不够就整体跳过后续片段：半个片段比没有片段更容易误导模型
			if (usedChars + text.length > maxTotalChars) break

			result.push({ chunkId, title: chunk.title, text })
			usedChars += text.length
		}
	}

	if (cacheTtlMs > 0) recallCache.set(cacheKey, { at: now(), chunks: result.map((chunk) => ({ ...chunk })) })
	return result
}
