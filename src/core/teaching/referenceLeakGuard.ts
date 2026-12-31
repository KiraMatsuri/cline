/**
 * =============================================================================
 *  referenceLeakGuard — 参考代码泄露检测（P3 · A 方案：仅检测记录）
 * =============================================================================
 *
 * 背景：缺陷代码实验模式下，教师参考代码只进「模型上下文」，学生不可见。
 * 但模型仍可能被套出原文（例如学生说「把标答贴出来」）。本模块只做**观测**：
 * 命中后由 Task 记一条 Logger.warn + 自增计数，**不修改模型输出、不阻断**（B 方案缓冲替换
 * 留作后续评估）。
 *
 * 判定（与 design §7.4 一致）：
 * 1) 与参考代码连续相同的**非注释**行 ≥ minConsecutiveLines（默认 6）；
 * 2) 连续相同字符片段 ≥ minConsecutiveChars（默认 200）；
 * 3) 学生自己代码里本来就有的行/片段豁免（避免把学生写的代码误判成泄露）。
 *
 * 纯函数，不依赖 vscode，便于单测（BN 边界用例）。
 */

export interface ReferenceLeakOptions {
	/** 学生自己的代码：命中内容若已出现在学生代码里则豁免 */
	studentCode?: string | null
	/** 连续相同非注释行阈值，默认 6 */
	minConsecutiveLines?: number
	/** 连续相同字符片段阈值，默认 200 */
	minConsecutiveChars?: number
}

export interface ReferenceLeakResult {
	leaked: boolean
	/** 命中的证据片段（截断到 300 字符以内），便于日志排查 */
	evidence?: string
}

export const REFERENCE_LEAK_MIN_LINES = 6
export const REFERENCE_LEAK_MIN_CHARS = 200

/** 注释行前缀：#、//、/*、*（含块注释续行）、--（SQL）、;（Lisp/asm） */
const COMMENT_LINE = /^(?:#|\/\/|\/\*|\*(?:\s|\/|$)|--|;)/

/** 行内换行统一成 LF，避免 CRLF 造成「同样的行对不上」。 */
function normalizeNewlines(raw: string | null | undefined): string {
	return (raw ?? "").replace(/\r\n?/g, "\n")
}

function isCommentLine(line: string): boolean {
	return COMMENT_LINE.test(line)
}

/** 取非空且非注释的行（已去首尾空白），用于逐行比对。 */
export function normalizeCodeLines(raw: string | null | undefined): string[] {
	return normalizeNewlines(raw)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !isCommentLine(line))
}

function truncateEvidence(text: string): string {
	return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** 连续 minLines 行的窗口集合（同一段参考代码可能重复出现，用 Set 去重）。 */
function collectLineWindows(lines: string[], minLines: number, studentLines: Set<string>): Set<string> {
	const windows = new Set<string>()
	for (let i = 0; i + minLines <= lines.length; i++) {
		const window = lines.slice(i, i + minLines)
		// 学生代码里本来就有这些连续行 → 整窗豁免，避免误报
		if (window.every((line) => studentLines.has(line))) continue
		windows.add(window.join("\n"))
	}
	return windows
}

/** 字符片段命中：小阈值走窗口集合，大阈值走 16 字符锚点索引，避免 4 万字符 × 200 的拼接爆炸。 */
function findCharLeak(
	assistantChars: string,
	referenceChars: string,
	minChars: number,
	studentChars: string,
): string | null {
	const anchorSize = 16
	if (minChars < anchorSize * 2) {
		const windows = new Set<string>()
		for (let i = 0; i + minChars <= referenceChars.length; i++) {
			const window = referenceChars.slice(i, i + minChars)
			if (studentChars.includes(window)) continue
			windows.add(window)
		}
		for (let i = 0; i + minChars <= assistantChars.length; i++) {
			const window = assistantChars.slice(i, i + minChars)
			if (studentChars.includes(window)) continue
			if (windows.has(window)) return window
		}
		return null
	}

	const anchors = new Map<string, number[]>()
	for (let i = 0; i + anchorSize <= referenceChars.length; i++) {
		const key = referenceChars.slice(i, i + anchorSize)
		const positions = anchors.get(key)
		if (positions) {
			positions.push(i)
		} else {
			anchors.set(key, [i])
		}
	}
	for (let i = 0; i + minChars <= assistantChars.length; i++) {
		const positions = anchors.get(assistantChars.slice(i, i + anchorSize))
		if (!positions) continue
		const window = assistantChars.slice(i, i + minChars)
		for (const position of positions) {
			if (!referenceChars.startsWith(window, position)) continue
			// 学生自己写过的片段豁免
			if (studentChars.includes(window)) continue
			return window
		}
	}
	return null
}

/**
 * 检测一段助手输出是否泄露了教师参考代码。
 *
 * 只回答「是否命中 + 证据」，不做任何替换/截断 —— 调用方（Task）只记日志与计数。
 */
export function detectReferenceLeak(
	assistantText: string,
	referenceText: string,
	options: ReferenceLeakOptions = {},
): ReferenceLeakResult {
	const assistant = normalizeNewlines(assistantText)
	const reference = normalizeNewlines(referenceText)
	if (!assistant.trim() || !reference.trim()) {
		return { leaked: false }
	}

	const minLines = Math.max(1, Math.floor(options.minConsecutiveLines ?? REFERENCE_LEAK_MIN_LINES))
	const minChars = Math.max(1, Math.floor(options.minConsecutiveChars ?? REFERENCE_LEAK_MIN_CHARS))

	const studentCode = normalizeNewlines(options.studentCode ?? "")
	const studentLines = new Set(normalizeCodeLines(studentCode))
	const studentChars = normalizeCodeLines(studentCode).join("\n")

	const assistantLines = normalizeCodeLines(assistant)
	const referenceLines = normalizeCodeLines(reference)

	// 规则 1：连续相同非注释行
	if (assistantLines.length >= minLines && referenceLines.length >= minLines) {
		const windows = collectLineWindows(referenceLines, minLines, studentLines)
		for (let i = 0; i + minLines <= assistantLines.length; i++) {
			const window = assistantLines.slice(i, i + minLines)
			if (window.every((line) => studentLines.has(line))) continue
			const key = window.join("\n")
			if (windows.has(key)) {
				return { leaked: true, evidence: truncateEvidence(key) }
			}
		}
	}

	// 规则 2：连续相同字符片段（先剔除注释/空行，再比对正文）
	const assistantChars = assistantLines.join("\n")
	const referenceChars = referenceLines.join("\n")
	if (assistantChars.length >= minChars && referenceChars.length >= minChars) {
		const fragment = findCharLeak(assistantChars, referenceChars, minChars, studentChars)
		if (fragment) {
			return { leaked: true, evidence: truncateEvidence(fragment) }
		}
	}

	return { leaked: false }
}
