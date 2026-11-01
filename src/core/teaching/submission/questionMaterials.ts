/**
 * 出题材料装配层（P1：只做「指导书正文」这一块）
 *
 * 为什么要有这一层：出题链路原先直接读 assignment.description，而教师真正的实验指导书
 * 往往是**附件**（md/docx/pdf），description 只是一句简介。结果模型只能贴着学生代码出题。
 * 这里把「去哪里拿指导书、拿不到怎么降级、超长怎么截」收成一个纯函数，注入 fetch，
 * 既不依赖 AssignmentManager（避免循环依赖），也能单测。
 *
 * 约束：任何失败都只能降级为「空正文 + warnings」，**绝不抛出**——出题失败会阻断提交，
 * 而指导书只是提升题目质量，不是提交的必要条件。
 */
import { type DetailAttachmentInput, pickGuideAttachment } from "../assignmentDetail"
import type { BundleRunTrace } from "./bundleTypes"
import type { QuestionSignals } from "./thinkingQuestions"

/** 发给模型的指导书上限：再长也会被 prompt 预算挤掉，且拖慢出题 */
export const GUIDE_MAX_CHARS = 12000

/** description 达到这个字数就认为它本身即是指导书正文，不再去解析附件（省一次可能超时的 IO） */
export const GUIDE_MIN_DESCRIPTION_CHARS = 200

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

/** 教材片段（P2 才装配，P1 始终为空数组） */
export interface TextbookMaterial {
	title: string
	text: string
	sourceChunkId: string
}

/** 装配结果；meta 只用于日志/排障，不发给模型 */
export interface QuestionMaterials {
	guide: GuideMaterial
	textbook: TextbookMaterial[]
	dialogue: { digest: string; turns: number; truncated: boolean }
	weakness: { failedCommands: string[]; errorHints: string[]; struggleSignals: string[] }
	meta: {
		guideChars: number
		textbookChars: number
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
