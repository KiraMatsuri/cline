import type { BundleQuestion, BundleRunTrace, QuestionBasis, QuestionDifficulty } from "./bundleTypes"
import { BUNDLE_LIMITS } from "./bundleTypes"
import type { GuideTask } from "./guideTaskPlanner"
import type { QuestionPlan } from "./questionPlan"
import { decideQuestionCount, type QuestionCountDecision, type QuestionCountPolicy } from "./QuestionCountPolicy"
import { buildQuestionUserPrompt, QUESTION_SYSTEM_PROMPT } from "./QuestionPrompt"
import type { DialogueMaterial, ReferenceMaterial, TextbookMaterial, WeaknessMaterial } from "./questionMaterials"
import {
	buildTaskTemplateQuestions,
	buildTemplateQuestions,
	type QuestionSignals,
	type TemplateQuestionContext,
} from "./thinkingQuestions"

/**
 * 思考题生成（P1-1）
 *
 * 分层：
 *   decideQuestionCount  → 纯规则（QuestionCountPolicy）
 *   parseQuestionsJson   → 纯解析（容错：围栏/前后缀/对象包数组）
 *   fillWithTemplates    → 纯补齐（LLM 给少了就用模板补，并标 source）
 *   generateThinkingQuestions → 唯一碰 IO 的入口，callLLM 可注入（单测不联网）
 *
 * 「LLM 不可用不能让提交失败」是硬要求：任何异常都退化成模板题 + warning。
 */

export interface QuestionGeneratorInput {
	signals: QuestionSignals
	assignment: { id: string; title: string; description?: string }
	codeFiles: Array<{ relPath: string; content: string }>
	runTraces?: BundleRunTrace[]
	logLineCount?: number
	policy?: QuestionCountPolicy
	/**
	 * 指导书正文（P1：由 questionMaterials.loadGuideText 装配）。
	 * 缺省时 prompt 回退 assignment.description，保证老调用方行为不变。
	 */
	guideText?: string
	/** 指导书解析出的任务（P2：planGuideTasks 结果；空 = 解析失败，退回旧策略） */
	tasks?: GuideTask[]
	/** 教材召回片段（P2） */
	textbook?: TextbookMaterial[]
	/** 对话摘要（P2） */
	dialogue?: DialogueMaterial
	/** 薄弱点（P2） */
	weakness?: WeaknessMaterial
	/** 教师参考代码（P4：仅模型可见，用于对比学生实现与标答差距；text 为空时 prompt 省略该段） */
	reference?: ReferenceMaterial
	/** 题数计划（P2）：给了就按它分配每任务题数与代码题数 */
	plan?: QuestionPlan
}

/** 模板兜底时按任务分组所需的上下文（缺省则回退旧的 7 题模板） */
export interface TemplateGrouping {
	tasks: GuideTask[]
	taskCounts: number[]
	codeCount: number
}

export interface QuestionGeneratorDeps {
	/** 注入点：返回模型原始文本。缺省表示「没有可用模型」，直接走模板题 */
	callLLM?: (systemPrompt: string, userPrompt: string) => Promise<string>
}

export interface QuestionGeneratorOutcome {
	questions: BundleQuestion[]
	count: number
	generatedBy: "llm" | "template" | "mixed"
	score: number
	decision: QuestionCountDecision
	/** 给面板顶部显示的一句话（降级、补齐等） */
	warning?: string
}

const DIFFICULTIES: QuestionDifficulty[] = ["easy", "medium", "hard"]

function normalizeDifficulty(raw: unknown): QuestionDifficulty {
	const value = String(raw ?? "").toLowerCase()
	if (value === "easy" || value === "简单" || value === "基础") return "easy"
	if (value === "hard" || value === "困难" || value === "拓展") return "hard"
	return "medium"
}

/** 把模型返回的文本剥成 JSON 里那个数组（容忍围栏与前后解释文字） */
function extractJsonPayload(text: string): unknown {
	const trimmed = text.trim()
	const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
	const body = fence ? fence[1].trim() : trimmed

	const candidates = [body]
	const firstBracket = body.indexOf("[")
	const lastBracket = body.lastIndexOf("]")
	if (firstBracket >= 0 && lastBracket > firstBracket) candidates.push(body.slice(firstBracket, lastBracket + 1))
	const firstBrace = body.indexOf("{")
	const lastBrace = body.lastIndexOf("}")
	if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(body.slice(firstBrace, lastBrace + 1))

	for (const candidate of candidates) {
		try {
			return JSON.parse(candidate)
		} catch {
			// 试下一个候选
		}
	}
	return null
}

/** 模型可能把任务序号写成 "2"/2 或 "code"/"代码"：统一成契约里的 number | "code" */
function normalizeTask(raw: unknown): number | "code" | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) return Math.floor(raw)
	if (typeof raw === "string") {
		const trimmed = raw.trim()
		if (/^(code|代码|日志|code\/log)$/i.test(trimmed)) return "code"
		const parsed = Number(trimmed)
		if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed)
	}
	return undefined
}

/** 概念点最多 6 个、每个 40 字：多了会挤掉 prompt 预算，也说明模型在堆词 */
function normalizeConcepts(raw: unknown): string[] | undefined {
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[、,，/|]/) : []
	const concepts = list
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim().slice(0, 40))
		.filter((item) => item.length > 0)
		.slice(0, 6)
	return concepts.length > 0 ? concepts : undefined
}

/** basis 非法值一律丢弃（契约里是枚举，随便塞字符串会让教师端分组出错） */
function normalizeBasis(raw: unknown): QuestionBasis | undefined {
	const value = String(raw ?? "").trim().toLowerCase()
	if (value === "guide" || value === "指导书" || value === "任务") return "guide"
	if (value === "textbook" || value === "教材") return "textbook"
	if (value === "code" || value === "代码") return "code"
	if (value === "log" || value === "日志" || value === "运行") return "log"
	return undefined
}

function toQuestion(raw: unknown): BundleQuestion | null {
	if (typeof raw === "string") {
		const text = raw.trim()
		return text.length >= 4 ? { seq: 0, question: text, source: "llm" } : null
	}
	if (!raw || typeof raw !== "object") return null
	const record = raw as Record<string, unknown>
	const text = [record.question, record.content, record.text, record["题目"], record["问题"]].find(
		(v) => typeof v === "string" && v.trim().length >= 4,
	) as string | undefined
	if (!text) return null
	const hint = [record.hint, record["提示"]].find((v) => typeof v === "string" && v.trim()) as string | undefined
	const intent = [record.intent, record["考察点"]].find((v) => typeof v === "string" && v.trim()) as string | undefined
	const task = normalizeTask(record.task ?? record["任务"])
	const concepts = normalizeConcepts(record.concepts ?? record["概念"] ?? record["概念点"])
	const basis = normalizeBasis(record.basis ?? record["依据"])
	return {
		seq: 0,
		question: text.trim().slice(0, 400),
		intent: intent?.trim().slice(0, 200),
		difficulty: normalizeDifficulty(record.difficulty ?? record["难度"]),
		hint: hint?.trim().slice(0, 200),
		source: "llm",
		...(task !== undefined ? { task } : {}),
		...(concepts ? { concepts } : {}),
		...(basis ? { basis } : {}),
	}
}

/** 容错解析：任何失败都返回空数组，由调用方决定补模板 */
export function parseQuestionsJson(text: string, limit: number): BundleQuestion[] {
	if (!text || !text.trim()) return []
	const payload = extractJsonPayload(text)
	if (!payload) return []

	const list = Array.isArray(payload)
		? payload
		: Array.isArray((payload as Record<string, unknown>)?.questions)
			? ((payload as Record<string, unknown>).questions as unknown[])
			: []

	const parsed: BundleQuestion[] = []
	for (const item of list) {
		const q = toQuestion(item)
		if (!q) continue
		parsed.push(q)
		if (parsed.length >= limit) break // Q-6：模型给多了直接截断
	}
	return parsed.map((q, i) => ({ ...q, seq: i + 1 }))
}

/**
 * 选兜底模板：指导书解析出任务时按任务出概念题（v2 §7.4），
 * 否则退回旧的 7 题模板（兼容未解析出任务的旧作业）。
 */
function pickTemplates(ctx: TemplateQuestionContext, grouping?: TemplateGrouping): BundleQuestion[] {
	if (grouping && grouping.tasks.length > 0) {
		return buildTaskTemplateQuestions(grouping.tasks, grouping.taskCounts, ctx.signals, grouping.codeCount)
	}
	return buildTemplateQuestions(ctx)
}

/** 用模板题把缺口补齐；返回最终题目与「是否混用了模板」 */
export function fillWithTemplates(
	llmQuestions: BundleQuestion[],
	ctx: TemplateQuestionContext,
	count: number,
	grouping?: TemplateGrouping,
): { questions: BundleQuestion[]; mixed: boolean } {
	const questions = llmQuestions.slice(0, count).map((q, i) => ({ ...q, seq: i + 1 }))
	if (questions.length >= count) return { questions, mixed: false }

	const seen = new Set(questions.map((q) => q.question.replace(/\s+/g, "")))
	const templates = pickTemplates(ctx, grouping)
	for (const t of templates) {
		if (questions.length >= count) break
		const key = t.question.replace(/\s+/g, "")
		if (seen.has(key)) continue
		seen.add(key)
		questions.push({ ...t, seq: questions.length + 1, source: "template" })
	}
	return { questions: questions.slice(0, count), mixed: true }
}

export async function generateThinkingQuestions(
	input: QuestionGeneratorInput,
	deps: QuestionGeneratorDeps = {},
): Promise<QuestionGeneratorOutcome> {
	const legacy = decideQuestionCount(input.signals, input.policy)
	// 有任务计划就以它为准（P2 §8.2）；没有任务时仍是旧的计分策略
	const planned = input.plan && input.plan.total > 0 ? input.plan : undefined
	const count = Math.min(planned ? planned.total : legacy.count, BUNDLE_LIMITS.maxQuestions)
	const decision: QuestionCountDecision = planned
		? { count, score: legacy.score, mode: legacy.mode, reason: planned.reason }
		: { ...legacy, count }
	const ctx: TemplateQuestionContext = {
		assignmentTitle: input.assignment.title,
		assignmentId: input.assignment.id,
		description: input.assignment.description,
		signals: input.signals,
	}
	const grouping: TemplateGrouping | undefined = planned
		? { tasks: input.tasks ?? [], taskCounts: planned.taskCounts, codeCount: planned.codeCount }
		: undefined
	const templateOutcome = (warning: string): QuestionGeneratorOutcome => ({
		questions: pickTemplates(ctx, grouping)
			.slice(0, count)
			.map((q, i) => ({ ...q, seq: i + 1, source: "template" })),
		count,
		generatedBy: "template",
		score: decision.score,
		decision,
		warning,
	})

	if (!deps.callLLM) {
		// 出题直接复用 Cline 自带的模型配置（提供商 + API Key + 模型），
		// 因此这里的「没有模型」意味着学生连聊天都还没配置好，提示要指向设置项。
		return templateOutcome("尚未在 Cline 中启用可用模型（设置 → API 配置），已使用通用思考题")
	}

	const userPrompt = buildQuestionUserPrompt({
		assignment: input.assignment,
		ctx,
		count,
		codeFiles: input.codeFiles,
		runTraces: input.runTraces,
		logLineCount: input.logLineCount,
		guideText: input.guideText,
		tasks: input.tasks,
		textbook: input.textbook,
		dialogue: input.dialogue,
		weakness: input.weakness,
		reference: input.reference,
		plan: input.plan,
	})

	let raw = ""
	try {
		raw = await deps.callLLM(QUESTION_SYSTEM_PROMPT, userPrompt)
	} catch (e) {
		return templateOutcome(`模型调用失败（${(e as Error).message || "未知错误"}），已使用通用思考题`)
	}

	const llmQuestions = parseQuestionsJson(raw, count)
	if (llmQuestions.length === 0) {
		return templateOutcome("模型没有返回可用的思考题，已使用通用思考题")
	}

	const filled = fillWithTemplates(llmQuestions, ctx, count, grouping)
	return {
		questions: filled.questions,
		count: filled.questions.length,
		generatedBy: filled.mixed ? "mixed" : "llm",
		score: decision.score,
		decision,
		warning: filled.mixed ? `模型只出了 ${llmQuestions.length} 题，已用通用题补齐到 ${count} 题` : undefined,
	}
}
