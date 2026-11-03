/**
 * 出题材料装配层（P2：指导书 + 教材片段 + 对话摘要 + 薄弱点）
 *
 * 为什么要有这一层：出题链路原先直接读 assignment.description，而教师真正的实验指导书
 * 往往是**附件**（md/docx/pdf），description 只是一句简介。结果模型只能贴着学生代码出题。
 * 这里把「去哪里拿指导书、拿不到怎么降级、超长怎么截」收成一个纯函数，注入 fetch，
 * 再把日志/运行痕迹里能安全脱敏的对话与薄弱点信号一并装配成 QuestionMaterials，
 * 既不依赖 AssignmentManager（避免循环依赖），也能单测。
 *
 * 约束：任何失败都只能降级为「空正文 + warnings」，**绝不抛出**——出题失败会阻断提交，
 * 而指导书只是提升题目质量，不是提交的必要条件。
 */
import { type DetailAttachmentInput, pickGuideAttachment } from "../assignmentDetail"
import type { BundleRunTrace } from "./bundleTypes"
import type { GuideTask } from "./guideTaskPlanner"
import { redactSecrets } from "./secrets"
import type { QuestionSignals } from "./thinkingQuestions"

/** 发给模型的指导书上限：再长也会被 prompt 预算挤掉，且拖慢出题 */
export const GUIDE_MAX_CHARS = 12000

/** description 达到这个字数就认为它本身即是指导书正文，不再去解析附件（省一次可能超时的 IO） */
export const GUIDE_MIN_DESCRIPTION_CHARS = 200

/** 对话摘要上限：只作为「学生最近在问什么」的提示，多了会挤掉指导书预算 */
export const DIALOGUE_MAX_CHARS = 1500
/** 取最近几轮学生提问 */
export const DIALOGUE_USER_TURNS = 3
/** 助手回答只取最后一条的纯文本摘要 */
export const DIALOGUE_ASSISTANT_MAX_CHARS = 400

/** 薄弱点每条上限与条数上限（prompt 里只当作选题线索，不做证据） */
export const WEAKNESS_ITEM_MAX_CHARS = 120
export const WEAKNESS_MAX_ITEMS = 6

/** 教材片段总预算（每段 800 字由语料侧截断，这里再兜一层总量） */
export const TEXTBOOK_MAX_CHARS = 6000

/**
 * 教师参考代码进出题 prompt 的总上限。
 * 比答疑侧（1500）宽：出题要能看出标答思路，才能判断「学生实现和标答差在哪」；
 * 但仍远小于常见答案文件，超出只截断（warnings 里留痕），绝不阻断出题。
 */
export const REFERENCE_MAX_CHARS = 4000
/** 参考代码段标题：明确「仅模型可见」，防止模型把内容抄进题干 */
export const REFERENCE_MATERIAL_HEADER = "教师参考代码（仅模型可见，不得在题干或提示中引用、复述或照抄）"

export type GuideSource = "description" | "attachment" | "mixed" | "none"

/** 指导书正文（P2 会把教材/对话/薄弱点挂到 QuestionMaterials 上，这里先定好形状） */
export interface GuideMaterial {
	text: string
	source: GuideSource
	/** 正文来自哪个附件（面板/日志里能说清「来自 xxx.md」） */
	attachmentName?: string
	truncated: boolean
	/** 降级原因，用于排障；不发给模型 */
	warnings: string[]
}

/** 附件的最小形状：既接受后端的 Attachment（original_name/file_size/mime_type），也接受详情面板的输入 */
export interface AttachmentLike {
	id: number
	original_name?: string
	name?: string
	file_size?: number
	size?: number
	mime_type?: string
	mimeType?: string
}

export interface QuestionCodeFile {
	relPath: string
	content: string
}

export type QuestionRunTrace = BundleRunTrace

/** 材料装配的输入（P1 只用 assignment，其余字段为 P2 预留） */
export interface QuestionMaterialsInput {
	assignment: {
		id: string
		title: string
		description?: string
		template_code?: string
		attachments?: AttachmentLike[]
	}
	workspaceRoot: string
	codeFiles: QuestionCodeFile[]
	runTraces: QuestionRunTrace[]
	logBuffer: Buffer | null
	signals: QuestionSignals
}

/** 教材片段（来自教师已发布的 wiki_chunks，取的是 chunk 全文而不是 200 字 snippet） */
export interface TextbookMaterial {
	title: string
	text: string
	sourceChunkId: string
}

/** 教师参考代码（仅模型可见）：出题时用于对比学生实现与标答的差距 */
export interface ReferenceMaterial {
	/** 已格式化的正文（含标题与文件名围栏）；无参考代码时为空串 */
	text: string
	/** 参与装配的文件名（仅日志/面板排障用，不进题干） */
	files: string[]
	chars: number
	warnings: string[]
}

/**
 * 装配参考代码正文（纯函数）。
 *
 * 设计 §8.1：总字数上限 REFERENCE_MAX_CHARS，超出截断并记 warning；
 * 空正文文件跳过（后端已按代码扩展名过滤，这里是最后一道保险）。
 */
export function buildReferenceMaterial(
	files: Array<{ name: string; content: string }> | undefined,
): ReferenceMaterial {
	const warnings: string[] = []
	const names: string[] = []
	const parts: string[] = [REFERENCE_MATERIAL_HEADER]
	for (const file of files ?? []) {
		if (!file) continue
		const name = typeof file.name === "string" ? file.name.trim() : ""
		const content = typeof file.content === "string" ? file.content.trim() : ""
		if (!content) {
			warnings.push(`参考代码「${name || "未命名"}」内容为空，已跳过`)
			continue
		}
		names.push(name || `参考代码${names.length + 1}`)
		parts.push(`【${name || `参考代码${names.length}`}】\n\`\`\`\n${content}\n\`\`\``)
	}
	if (names.length === 0) {
		return { text: "", files: [], chars: 0, warnings }
	}

	let text = parts.join("\n\n")
	if (text.length > REFERENCE_MAX_CHARS) {
		text = `${text.slice(0, REFERENCE_MAX_CHARS)}\n…（已截断）`
		warnings.push(`参考代码超过 ${REFERENCE_MAX_CHARS} 字，已截断`)
	}
	return { text, files: names, chars: text.length, warnings }
}

/** 对话摘要：只保留「学生问了什么、助手最后说了什么」，不含路径与环境变量 */
export interface DialogueMaterial {
	digest: string
	/** 实际收进摘要的学生轮次（最多 3） */
	turns: number
	truncated: boolean
	/** 学生提问里「为什么/区别/报错」类问题的条数，供题数策略判断是否多出代码题 */
	questionHints: number
}

/** 薄弱点：失败命令 + 报错线索 + 追问信号，仅用于选题 */
export interface WeaknessMaterial {
	failedCommands: string[]
	errorHints: string[]
	struggleSignals: string[]
}

/** 装配结果；meta 只用于日志/排障，不发给模型 */
export interface QuestionMaterials {
	guide: GuideMaterial
	textbook: TextbookMaterial[]
	/** 教师参考代码（仅模型可见；P4 出题对比用） */
	reference: ReferenceMaterial
	dialogue: DialogueMaterial
	weakness: WeaknessMaterial
	meta: {
		guideChars: number
		textbookChars: number
		referenceChars: number
		dialogueChars: number
		codeChars: number
		tracesCount: number
		sources: string[]
		warnings: string[]
	}
}

export interface LoadGuideTextInput {
	assignment: { id: string; description?: string; attachments?: AttachmentLike[] }
	/** 注入点：返回附件解析出的正文；由调用方接到 AssignmentManager.fetchAttachmentText */
	fetchAttachmentText: (
		assignmentId: string,
		attachmentId: string | number,
	) => Promise<{ ok: boolean; text?: string; error?: string; unsupported?: boolean }>
}

/** 后端 Attachment（original_name/...）→ 详情面板的输入形状（name/size/mimeType） */
export function toDetailAttachments(attachments: AttachmentLike[] | undefined): DetailAttachmentInput[] {
	if (!attachments || attachments.length === 0) return []
	return attachments
		.filter((a) => a && typeof a.id === "number")
		.map((a) => ({
			id: a.id,
			name: a.name ?? a.original_name ?? "",
			size: a.size ?? a.file_size,
			mimeType: a.mimeType ?? a.mime_type,
		}))
}

function clipGuide(text: string): { text: string; truncated: boolean } {
	if (text.length <= GUIDE_MAX_CHARS) return { text, truncated: false }
	return { text: text.slice(0, GUIDE_MAX_CHARS), truncated: true }
}

/**
 * 装配指导书正文。
 *
 * 规则（设计 §5.1）：
 *   - description ≥ 200 字 → 以 description 为主，不再请求附件（避免每次提交都等一次解析）；
 *   - 否则说明 description 只是简介 → pickGuideAttachment 选最像指导书的一个附件取正文；
 *   - 两者都有 → 附件在前、description 追加（附件才是完整指导书，description 补一句任务说明）；
 *   - 全都拿不到 → 空字符串 + warnings + source=none。
 */
export async function loadGuideText(input: LoadGuideTextInput): Promise<GuideMaterial> {
	const warnings: string[] = []
	const assignment = input.assignment ?? { id: "" }
	const description = (assignment.description ?? "").trim()
	const descriptionIsPrimary = description.length >= GUIDE_MIN_DESCRIPTION_CHARS

	let attachmentText = ""
	let attachmentName: string | undefined
	if (!descriptionIsPrimary) {
		const details = toDetailAttachments(assignment.attachments)
		const picked = details.length > 0 ? pickGuideAttachment(details) : null
		if (picked) {
			try {
				const result = await input.fetchAttachmentText(assignment.id, picked.id)
				if (result && result.ok && typeof result.text === "string" && result.text.trim().length > 0) {
					attachmentText = result.text.trim()
					attachmentName = picked.name
				} else {
					const reason = result?.unsupported ? "格式不支持" : (result?.error ?? "未返回正文")
					warnings.push(`指导书附件「${picked.name}」解析失败：${reason}`)
				}
			} catch (error) {
				// 取附件是「锦上添花」，网络/解析异常只记 warning，让出题退回 description
				const message = error instanceof Error ? error.message : String(error)
				warnings.push(`指导书附件「${picked.name}」读取异常：${message}`)
			}
		} else if (details.length === 0) {
			warnings.push("任务没有 description 也没有可解析的附件")
		} else {
			warnings.push("任务附件中没有可解析成正文的指导书")
		}
	}

	const parts: string[] = []
	if (attachmentText) parts.push(attachmentText)
	if (description) parts.push(description)

	let source: GuideSource = "none"
	if (attachmentText && description) source = "mixed"
	else if (attachmentText) source = "attachment"
	else if (description) source = "description"

	const composed = parts.join("\n\n")
	const clipped = clipGuide(composed)
	if (clipped.truncated) {
		warnings.push(`指导书正文超过 ${GUIDE_MAX_CHARS} 字，已截断`)
	}
	if (!clipped.text) {
		warnings.push("未取到指导书正文，出题将只依据任务标题与代码")
	}

	return {
		text: clipped.text,
		source,
		attachmentName,
		truncated: clipped.truncated,
		warnings,
	}
}

/* ============================================================================
 * P2：对话摘要 / 薄弱点 / 教材查询词 / 装配
 *
 * 为什么这些不放 AssignmentManager：
 * 它们都是「从已有缓冲里摘信息」的纯函数，放在这里可以喂假日志单测；
 * AssignmentManager 只负责按顺序调用（guide → plan → recall → plan counts → generate）。
 * ========================================================================== */

/** 单条日志里能安全取出的文本字段（真实日志只有 rawContent，留兜底兼容旧格式） */
function readEventText(event: Record<string, unknown>): string {
	for (const key of ["rawContent", "content", "text", "say"]) {
		const value = event[key]
		if (typeof value === "string" && value.trim()) return value
	}
	return ""
}

/** 日志行 → 事件对象；坏行跳过（日志写出时可能被硬中断，半行 JSON 很常见） */
function parseLogEvents(buffer: Buffer | null): Record<string, unknown>[] {
	if (!buffer || buffer.length === 0) return []
	const events: Record<string, unknown>[] = []
	for (const line of buffer.toString("utf8").split("\n")) {
		const trimmed = line.trim()
		if (!trimmed) continue
		try {
			const parsed = JSON.parse(trimmed) as unknown
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				events.push(parsed as Record<string, unknown>)
			}
		} catch {
			// 坏行只说明这次日志不完整：出题还能靠代码与运行痕迹，不值得报错
		}
	}
	return events
}

/** 去掉 DSML / 工具调用标签，只留助手真正说过的话 */
export function stripToolTags(text: string): string {
	return text
		.replace(/<\|[\s\S]*?\|>/g, " ") // <|tool_call|>…<|end|> 这类模型标记
		.replace(/<[A-Za-z_][\w:-]*(?:\s[^>]*)?>[\s\S]*?<\/[A-Za-z_][\w:-]*>/g, " ") // <function_calls>…</function_calls>
		// 嵌套标签逐对替换后可能剩单边（例如内层 </invoke> 先被吃掉，外层只剩 </function_calls>）
		.replace(/<\/?(?:function_calls|invoke|parameter|tool_call|tool_use|tool_result|antml|result)[\w:-]*(?:\s[^>]*)?>/gi, " ")
		.replace(/\s+/g, " ")
		.trim()
}

function clipItem(text: string, max = WEAKNESS_ITEM_MAX_CHARS): string {
	const oneLine = text.replace(/\s+/g, " ").trim()
	return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

/** 「为什么/区别/报错」类提问：既用于对话摘要命中计数，也用于薄弱点信号 */
const QUESTION_HINT_PATTERN = /为什么|为啥|区别|差异|报错|错误|异常|怎么|如何|不懂|没懂|不理解|什么意思/
/** 真正「卡住了」的措辞：只有这些才会进薄弱点，避免把普通提问当困难 */
const CONFUSION_PATTERN = /不懂|没懂|不理解|什么意思|报错|错误|异常|失败|跑不起来|报错/
/** 常见 Python 报错线索：只取报错的那一行，不搬整段 traceback */
const ERROR_LINE_PATTERN = /(?:[A-Za-z_]*Error|Exception|Traceback)\b/

/** 从日志里取出用户/助手说过的话（已脱敏、已去掉空串） */
function collectTurnTexts(buffer: Buffer | null): { userTexts: string[]; assistantTexts: string[] } {
	const userTexts: string[] = []
	const assistantTexts: string[] = []
	for (const event of parseLogEvents(buffer)) {
		if (event.eventType !== "turn_message") continue
		const raw = readEventText(event)
		if (!raw) continue
		// 与代码打码同一套：日志里的密钥同样不能出现在 prompt 里
		const redacted = redactSecrets(raw).text.trim()
		if (!redacted) continue
		if (event.role === "user") userTexts.push(redacted)
		else if (event.role === "assistant") assistantTexts.push(redacted)
	}
	return { userTexts, assistantTexts }
}

/**
 * 对话摘要（设计 §5.3）。
 *
 * 只发摘要不发完整对话：完整对话有几万字，既超预算也把学生隐私（路径、环境变量）
 * 一并送出去；这里只保留最近 3 轮学生提问 + 最后一条助手回答的纯文本。
 */
export function buildDialogueMaterial(logBuffer: Buffer | null): DialogueMaterial {
	const { userTexts, assistantTexts } = collectTurnTexts(logBuffer)
	const recentUser = userTexts.slice(-DIALOGUE_USER_TURNS)
	const lastAssistant = assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1] : ""

	const parts: string[] = []
	if (recentUser.length > 0) {
		parts.push(`学生最近提问：${recentUser.map((text) => clipItem(text, 200)).join(" / ")}`)
	}
	if (lastAssistant) {
		parts.push(`助手最后回答摘要：${clipItem(stripToolTags(lastAssistant), DIALOGUE_ASSISTANT_MAX_CHARS)}`)
	}

	let digest = parts.join("\n")
	let truncated = false
	if (digest.length > DIALOGUE_MAX_CHARS) {
		digest = `${digest.slice(0, DIALOGUE_MAX_CHARS)}…`
		truncated = true
	}

	return {
		digest,
		turns: recentUser.length,
		truncated,
		questionHints: recentUser.filter((text) => QUESTION_HINT_PATTERN.test(text)).length,
	}
}

/** 从 traceback 里挑一行「真正的报错」，而不是 File/line 噪音 */
function pickErrorLine(text: string): string {
	if (!text) return ""
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed) continue
		if (/^File "|^\s*\^+$|^Traceback/.test(trimmed)) continue
		if (ERROR_LINE_PATTERN.test(trimmed)) return trimmed
	}
	return ""
}

/** 去重（保持出现顺序，便于日志阅读） */
function uniquePush(list: string[], seen: Set<string>, value: string): void {
	if (!value || seen.has(value)) return
	seen.add(value)
	list.push(value)
}

/**
 * 薄弱点（设计 §5.1 末行）。
 *
 * 只收「失败命令 / 报错那一行 / 学生明确表达卡住的追问」三类短文本：
 * prompt 里它们只是选题线索，真正的事实由代码与任务决定，所以宁缺毋滥。
 */
export function buildWeaknessMaterial(input: { runTraces?: QuestionRunTrace[]; logBuffer?: Buffer | null }): WeaknessMaterial {
	const failedCommands: string[] = []
	const errorHints: string[] = []
	const struggleSignals: string[] = []
	const seenFailed = new Set<string>()
	const seenErrors = new Set<string>()
	const seenSignals = new Set<string>()

	for (const trace of input.runTraces ?? []) {
		const exitCode = typeof trace.exit_code === "number" ? trace.exit_code : null
		const command = (trace.command ?? "").trim()
		if (exitCode !== null && exitCode !== 0) {
			uniquePush(
				failedCommands,
				seenFailed,
				clipItem(command ? `${command}（exit ${exitCode}）` : `命令执行失败（exit ${exitCode}）`),
			)
		}
		const errorLine = pickErrorLine(`${trace.stderr_tail ?? ""}\n${trace.stdout_tail ?? ""}`)
		if (errorLine) uniquePush(errorHints, seenErrors, clipItem(errorLine))
	}

	const { userTexts } = collectTurnTexts(input.logBuffer ?? null)
	for (const text of userTexts.slice(-DIALOGUE_USER_TURNS)) {
		if (!CONFUSION_PATTERN.test(text)) continue
		uniquePush(struggleSignals, seenSignals, `学生追问：${clipItem(text, 100)}`)
	}

	return {
		failedCommands: failedCommands.slice(0, WEAKNESS_MAX_ITEMS),
		errorHints: errorHints.slice(0, WEAKNESS_MAX_ITEMS),
		struggleSignals: struggleSignals.slice(0, WEAKNESS_MAX_ITEMS),
	}
}

/**
 * 教材检索 query（设计 §5.4）：每个任务的 concepts 优先，其次阅读材料标题。
 *
 * 去重 + 上限 8 条：每个 query 是一次 search 请求，任务多时全发会拖慢出题。
 */
export function buildTextbookQueries(tasks: GuideTask[], maxQueries = 8): string[] {
	const queries: string[] = []
	const push = (value: string) => {
		const trimmed = value.trim()
		if (!trimmed || queries.length >= maxQueries) return
		if (queries.includes(trimmed)) return
		queries.push(trimmed)
	}
	for (const task of tasks ?? []) {
		for (const concept of task.concepts ?? []) push(concept)
	}
	for (const task of tasks ?? []) {
		for (const ref of task.readingRefs ?? []) push(ref)
	}
	return queries
}

export interface AssembleQuestionMaterialsInput {
	guide: GuideMaterial
	/** 教材召回结果（wiki 不可达时传空数组） */
	textbook?: TextbookMaterial[]
	logBuffer: Buffer | null
	runTraces?: QuestionRunTrace[]
	codeFiles?: QuestionCodeFile[]
	/** 教师参考代码（仅模型可见）：由 AssignmentManager 从缓存或接口取正文后传入 */
	referenceFiles?: Array<{ name: string; content: string }>
}

/**
 * 把四类材料装配成 QuestionMaterials（纯函数，便于单测与排障日志）。
 *
 * 教材预算在这里再兜一层：召回模块已按段截断，但任务多时总预算仍可能超；
 * 预算满就停止收后续片段，而不是把某一段切一半——半截教材句最容易让模型编内容。
 */
export function assembleQuestionMaterials(input: AssembleQuestionMaterialsInput): QuestionMaterials {
	const codeFiles = input.codeFiles ?? []
	const runTraces = input.runTraces ?? []
	const dialogue = buildDialogueMaterial(input.logBuffer)
	const weakness = buildWeaknessMaterial({ runTraces, logBuffer: input.logBuffer })
	const reference = buildReferenceMaterial(input.referenceFiles)

	const textbook: TextbookMaterial[] = []
	let textbookChars = 0
	for (const chunk of input.textbook ?? []) {
		const text = (chunk?.text ?? "").trim()
		if (!text) continue
		if (textbookChars + text.length > TEXTBOOK_MAX_CHARS) continue
		textbook.push({ title: chunk.title, text, sourceChunkId: chunk.sourceChunkId })
		textbookChars += text.length
	}

	const codeChars = codeFiles.reduce((sum, file) => sum + (file.content?.length ?? 0), 0)
	const sources: string[] = []
	if (input.guide.text) sources.push(`guide:${input.guide.source}`)
	if (textbook.length > 0) sources.push(`textbook:${textbook.length}`)
	if (reference.text) sources.push(`reference:${reference.files.length}`)
	if (dialogue.digest) sources.push("dialogue")
	if (weakness.failedCommands.length + weakness.errorHints.length + weakness.struggleSignals.length > 0) {
		sources.push("weakness")
	}
	if (codeFiles.length > 0) sources.push(`code:${codeFiles.length}`)
	if (runTraces.length > 0) sources.push(`traces:${runTraces.length}`)

	return {
		guide: input.guide,
		textbook,
		reference,
		dialogue,
		weakness,
		meta: {
			guideChars: input.guide.text.length,
			textbookChars,
			referenceChars: reference.chars,
			dialogueChars: dialogue.digest.length,
			codeChars,
			tracesCount: runTraces.length,
			sources,
			warnings: [...input.guide.warnings, ...reference.warnings],
		},
	}
}

