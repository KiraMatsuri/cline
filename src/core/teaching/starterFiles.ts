/**
 * 起始代码规划（缺陷代码实验模式 P2）
 *
 * 教师在上传「可见附件」时，代码文件会被服务端推断为 role=starter：学生开始实验时
 * 拿到的就是这份**带缺陷的代码**（要求写在注释里）。这里负责把附件正文规划成实验目录里
 * 的起始文件：
 *
 *   - 单文件 → 按扩展名决定语言的模板名（main.py / Main.java / main.cpp …）；
 *   - 多文件 → main1.py / main2.py …（原文件名只写进 GUIDE 与日志，避免中文/重名/路径问题）；
 *   - 无起始代码 → kind=standard，保持旧的模板逻辑；
 *   - 文本归一化：去 BOM、CRLF→LF、补齐结尾换行，**保留注释**（缺陷要求就写在注释里）。
 *
 * 纯函数、纯字符串处理，不依赖 vscode/fs，可单测。
 */
import * as path from "node:path"
import { templateFileNameFor } from "./ExperimentWorkspace"

export type StarterFilesKind = "defect_fix" | "standard"

export interface StarterAttachmentInput {
	name: string
	role?: string | null
	/** 附件正文；下载失败时为 null/空串 */
	text?: string | null
}

export interface PlannedStarterFile {
	/** 落盘文件名（main.py / main1.py …） */
	name: string
	content: string
	/** 教师上传时的原始文件名（写 GUIDE / 日志用） */
	sourceName: string
}

export interface StarterFilesPlan {
	files: PlannedStarterFile[]
	kind: StarterFilesKind
	warnings: string[]
}

/** 扩展名 → 语言（与 ExperimentWorkspace.TEMPLATE_NAME 的键对齐） */
const EXT_LANGUAGE: Record<string, string> = {
	".py": "python",
	".java": "java",
	".cpp": "cpp",
	".cc": "cpp",
	".cxx": "cpp",
	".c": "c",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".ts": "typescript",
}

/** 从文件名推断语言；未知扩展名返回 undefined（由调用方回落 language） */
export function languageForStarterFile(name: string): string | undefined {
	const ext = path.extname((name ?? "").trim()).toLowerCase()
	return EXT_LANGUAGE[ext]
}

/** 起始代码归一化：去 BOM、CRLF→LF、保证以换行结尾；注释与缩进原样保留 */
export function normalizeStarterCode(content: string): string {
	let text = (content ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
	if (!text.trim()) return ""
	if (!text.endsWith("\n")) text += "\n"
	return text
}

function starterExtension(name: string, language?: string): string {
	const ext = path.extname((name ?? "").trim()).toLowerCase()
	if (EXT_LANGUAGE[ext]) return ext
	// 未知扩展名：退回按 language 选模板名，再取其扩展名
	return path.extname(templateFileNameFor(language))
}

export interface PlanStarterFilesInput {
	attachments: StarterAttachmentInput[]
	/** 任务语言（python/java/…）；起始代码扩展名优先 */
	language?: string
	/** 任务自带的 template_code，用于判断「有没有旧模板可退」 */
	fallbackTemplate?: string
}

/**
 * 把附件规划成实验起始文件。
 *
 * 顺序 = 上传顺序（裁定 Q3：配对上传顺序优先），只取 role==="starter" 且正文非空的附件。
 */
export function planStarterFiles(input: PlanStarterFilesInput): StarterFilesPlan {
	const warnings: string[] = []
	const starters: { name: string; content: string }[] = []
	for (const attachment of input.attachments ?? []) {
		if (attachment?.role !== "starter") continue
		const sourceName = (attachment.name ?? "").trim() || "starter.txt"
		const content = normalizeStarterCode(attachment.text ?? "")
		if (!content) {
			warnings.push("起始代码「" + sourceName + "」内容为空或读取失败，已跳过")
			continue
		}
		starters.push({ name: sourceName, content })
	}

	if (starters.length === 0) {
		if (!input.fallbackTemplate?.trim()) {
			warnings.push("没有起始代码，也没有模板")
		}
		return { files: [], kind: "standard", warnings }
	}

	const files: PlannedStarterFile[] = []
	if (starters.length === 1) {
		const starter = starters[0]
		const language = languageForStarterFile(starter.name) ?? input.language
		const targetName = templateFileNameFor(language)
		files.push({ name: targetName, content: starter.content, sourceName: starter.name })
		warnings.push("起始文件「" + starter.name + "」已保存为 " + targetName)
	} else {
		starters.forEach((starter, index) => {
			const ext = starterExtension(starter.name, input.language)
			const targetName = "main" + (index + 1) + ext
			files.push({ name: targetName, content: starter.content, sourceName: starter.name })
			warnings.push("起始文件「" + starter.name + "」已保存为 " + targetName)
		})
	}

	return { files, kind: "defect_fix", warnings }
}
