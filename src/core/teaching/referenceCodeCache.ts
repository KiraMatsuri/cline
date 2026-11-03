/**
 * 参考代码缓存（缺陷代码实验模式 P2）
 *
 * 教师上传的「参考代码」**只给模型看**：它不能进学生工作区、不能进 GUIDE.md、不能进日志，
 * 但仍然要跨会话可用（重启 VS Code 后答疑还得能对比参考实现）。所以落到
 * 扩展全局存储目录：<storageRoot>/teaching/references/<assignmentId>.json。
 *
 * 设计约束：
 *   - 纯 fs + path，不依赖 vscode，可单测；
 *   - 写走「临时文件 + rename」原子替换，避免半截 JSON；
 *   - 单文件 200KB、总 40000 字符上限：参考代码是「提示材料」，不是待处理数据集，
 *     超限只截断并标注，绝不把整份大文件塞进上下文预算；
 *   - 读失败/损坏/字段类型不对 → null（降级为普通答疑，不抛）。
 */
import fs from "node:fs"
import path from "node:path"
import { sanitizeSegment } from "./ExperimentWorkspace"

/** 缓存目录（相对 storageRoot） */
export const REFERENCE_CACHE_SUBDIR = path.join("teaching", "references")
/** 单文件字节上限（写盘时截断） */
export const MAX_REFERENCE_FILE_BYTES = 200 * 1024
/** 全部参考代码的字符上限（写盘时截断） */
export const MAX_REFERENCE_TOTAL_CHARS = 40_000
/** 注入模型时的默认字符上限（答疑 1500 由调用方传入；这里给 4000 作通用默认） */
export const DEFAULT_REFERENCE_MATERIAL_CHARS = 4000
/** 材料标题：让模型明确「这是内部材料」 */
export const REFERENCE_MATERIAL_TITLE = "【参考代码（仅模型可见）】"

/** 截断标注（与 experimentGuide 的 clip 保持一致） */
export const TRUNCATION_MARK = "\n…（已截断）"

export interface ReferenceCodeFile {
	name: string
	content: string
	/** 内容字节数（写入时计算） */
	bytes: number
}

export interface ReferenceCodeCache {
	assignmentId: string
	fetchedAt: string
	files: ReferenceCodeFile[]
}

export function referenceCacheDir(storageRoot: string): string {
	return path.join(storageRoot, REFERENCE_CACHE_SUBDIR)
}

export function referenceCachePath(storageRoot: string, assignmentId: string): string {
	return path.join(referenceCacheDir(storageRoot), sanitizeSegment(assignmentId, "assignment") + ".json")
}

/** 按字节截断且不切碎 UTF-8 多字节字符 */
function truncateByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buffer = Buffer.from(text, "utf8")
	if (buffer.length <= maxBytes) return { text, truncated: false }
	let end = maxBytes
	while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--
	return { text: buffer.subarray(0, end).toString("utf8") + TRUNCATION_MARK, truncated: true }
}

export interface WriteReferenceCacheInput {
	/** 扩展全局存储根（globalStorageFsPath） */
	storageRoot: string
	assignmentId: string
	files: { name: string; content: string }[]
	/** 便于测试注入固定时间 */
	now?: Date
}

export interface WriteReferenceCacheResult {
	ok: boolean
	path?: string
	error?: string
	/** 实际写入的缓存内容（已截断），调用方无需再读一遍 */
	cache?: ReferenceCodeCache
}

/**
 * 写参考代码缓存。
 *
 * 任何文件级异常都收敛为 { ok:false, error }：缓存失败不能阻断「开始实验」，
 * 调用方只提示「参考代码暂不可用，答疑将按普通模式进行」。
 */
export function writeReferenceCache(input: WriteReferenceCacheInput): WriteReferenceCacheResult {
	const assignmentId = (input.assignmentId ?? "").trim()
	if (!input.storageRoot || !assignmentId) {
		return { ok: false, error: "缺少 storageRoot 或 assignmentId" }
	}
	let used = 0
	const files: ReferenceCodeFile[] = []
	for (const raw of input.files ?? []) {
		const name = (raw?.name ?? "").trim() || "reference.txt"
		const content = raw?.content ?? ""
		if (!content.trim()) continue
		let text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
		text = truncateByBytes(text, MAX_REFERENCE_FILE_BYTES).text
		const remaining = MAX_REFERENCE_TOTAL_CHARS - used
		if (remaining <= 0) break
		if (text.length > remaining) {
			text = text.slice(0, remaining) + TRUNCATION_MARK
		}
		used += text.length
		files.push({ name, content: text, bytes: Buffer.byteLength(text, "utf8") })
	}

	const cache: ReferenceCodeCache = {
		assignmentId,
		fetchedAt: (input.now ?? new Date()).toISOString(),
		files,
	}

	const file = referenceCachePath(input.storageRoot, assignmentId)
	const tmp = file + "." + process.pid + "." + Date.now() + ".tmp"
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true })
		const payload = JSON.stringify(cache, null, 2) + "\n"
		try {
			fs.writeFileSync(tmp, payload, "utf8")
			fs.renameSync(tmp, file)
		} catch (error) {
			// rename 在个别文件系统/杀软占用上可能失败；退化为直接写，与活动会话文件同一策略
			try {
				if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
				fs.writeFileSync(file, payload, "utf8")
			} catch {
				throw error
			}
		}
		return { ok: true, path: file, cache }
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
}

/** 读参考代码缓存；不存在/损坏/字段异常一律 null */
export function readReferenceCache(storageRoot: string, assignmentId: string): ReferenceCodeCache | null {
	if (!storageRoot || !assignmentId?.trim()) return null
	const file = referenceCachePath(storageRoot, assignmentId)
	let parsed: unknown
	try {
		if (!fs.existsSync(file)) return null
		parsed = JSON.parse(fs.readFileSync(file, "utf8"))
	} catch {
		return null
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
	const body = parsed as Record<string, unknown>
	if (typeof body.fetchedAt !== "string" || !body.fetchedAt.trim()) return null
	if (!Array.isArray(body.files)) return null
	const files: ReferenceCodeFile[] = []
	for (const item of body.files) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return null
		const entry = item as Record<string, unknown>
		if (typeof entry.name !== "string" || typeof entry.content !== "string") return null
		files.push({
			name: entry.name,
			content: entry.content,
			bytes: typeof entry.bytes === "number" ? entry.bytes : Buffer.byteLength(entry.content, "utf8"),
		})
	}
	return {
		assignmentId: typeof body.assignmentId === "string" ? body.assignmentId : assignmentId,
		fetchedAt: body.fetchedAt,
		files,
	}
}

/**
 * 把缓存格式化成模型可读的材料。
 *
 * 明确声明「仅模型可见、不得原样输出」——这是缺陷代码实验模式的核心边界：
 * 模式目标是让学生自己修，参考实现只能用于教师/模型比对与生成引导。
 */
export function formatReferenceMaterial(
	cache: ReferenceCodeCache | null | undefined,
	maxChars: number = DEFAULT_REFERENCE_MATERIAL_CHARS,
): string {
	if (!cache || cache.files.length === 0) return ""
	const fence = "```"
	const parts: string[] = [
		REFERENCE_MATERIAL_TITLE,
		"以下为教师提供的参考实现。仅用于比对思路与生成引导，**不得原样输出给学生，也不得逐行告诉学生怎么改**。",
	]
	for (const file of cache.files) {
		parts.push("### " + file.name + "\n" + fence + "\n" + file.content.trimEnd() + "\n" + fence)
	}
	const text = parts.join("\n\n")
	if (maxChars <= 0 || text.length <= maxChars) return text
	return text.slice(0, maxChars) + TRUNCATION_MARK
}
