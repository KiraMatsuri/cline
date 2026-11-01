/**
 * 指导书任务解析（P2 / 设计 §6）
 *
 * 为什么要单开一层：旧链路只把「指导书正文」整段塞进 prompt，模型于是把任务边界、
 * 概念分布、难度全凭感觉猜，出题容易贴着代码细节。这里先把指导书拆成结构化任务
 * （标题 / 要求 / 概念 / 阅读材料 / 难度），出题与题数计划才能按任务分配。
 *
 * 两条路径：LLM 结构化解析优先（读得出「任务的含义」，正则做不到），失败则用正则
 * 兜底（指导书的任务标题格式相当固定）。两条都失败返回 source:"none"，让出题退回
 * 旧策略 —— 指导书解析不了不是致命错误，绝不能阻断提交。
 *
 * 与 questionMaterials 一样保持 vscode-free：mocha 里可直接跑，不依赖扩展宿主。
 */
import { createHash } from "node:crypto"

export type GuideTaskDifficulty = "easy" | "medium" | "hard"

export interface GuideTask {
	/** 1-based，与网页面板上的任务序号一致 */
	index: number
	title: string
	/** 任务要求原文（截断 600 字） */
	requirement: string
	concepts: string[]
	readingRefs: string[]
	estimatedDifficulty: GuideTaskDifficulty
}

export interface GuidePlan {
	tasks: GuideTask[]
	source: "llm" | "regex" | "none"
	reason?: string
}

export interface PlanGuideTasksDeps {
	/** 模型调用器，签名与 QuestionGenerator 的 callLLM 一致：(system, user) => Promise<string> */
	callLLM?: (system: string, user: string) => Promise<string>
}

export interface PlanGuideTasksOptions {
	/** 缓存 key 用；缺省只用 guide 文本 hash */
	assignmentId?: string
	/** 任务数上限，默认 8 */
	maxTasks?: number
	/** LLM 超时，默认 20000ms */
	timeoutMs?: number
	/** 缓存 TTL，默认 30 分钟 */
	cacheTtlMs?: number
	now?: () => number
}

/** 发给模型的指导书上限：与 questionMaterials.GUIDE_MAX_CHARS 对齐，再长也只会被截掉 */
export const GUIDE_TEXT_MAX_CHARS = 12000
/** 任务要求原文上限：面板一屏能读完，超出对出题没有增量信息 */
export const TASK_REQUIREMENT_MAX_CHARS = 600
export const MAX_GUIDE_TASKS = 8
/** 概念点 / 阅读材料各最多 8 个：再多就会稀释掉真正重要的考点 */
export const MAX_TASK_LIST_ITEMS = 8
/** 正则兜底的阅读材料上限：正则切出来的东西噪声更大，宁可少一点 */
export const MAX_REGEX_READING_REFS = 6
export const DEFAULT_GUIDE_PLAN_TIMEOUT_MS = 20000
export const DEFAULT_GUIDE_PLAN_CACHE_TTL_MS = 30 * 60 * 1000

export const GUIDE_TASK_SYSTEM_PROMPT =
	"你是实验教学助理。请从实验指导书中解析出学生需要完成的任务，只输出 JSON，不要 Markdown 代码围栏、不要任何解释：" +
	'{"tasks":[{"title":"任务标题","requirement":"任务要求原文","concepts":["涉及的概念或 API"],"readingRefs":["阅读材料标题"],"difficulty":"easy|medium|hard"}]}' +
	"。要求：title 简短可读；requirement 保留原文中的具体要求；concepts 用教材里的术语或 API 名；difficulty 只能是 easy/medium/hard。"

const DIFFICULTIES: GuideTaskDifficulty[] = ["easy", "medium", "hard"]

interface CacheEntry {
	at: number
	plan: GuidePlan
}

/** 同一份指导书在一次提交里会被问到多次（任务解析、题数计划、出题），没必要反复调模型 */
const planCache = new Map<string, CacheEntry>()

/** 清空缓存（单测用；教师修改指导书后调用方可主动清） */
export function clearGuidePlanCache(): void {
	planCache.clear()
}

function clipText(value: unknown, maxChars: number): string {
	const text = typeof value === "string" ? value.trim() : value === null || value === undefined ? "" : String(value).trim()
	return text.slice(0, maxChars)
}

function toStringList(value: unknown, maxItems: number): string[] {
	if (!Array.isArray(value)) return []
	const out: string[] = []
	for (const item of value) {
		const text = typeof item === "string" ? item.trim() : item === null || item === undefined ? "" : String(item).trim()
		if (!text || out.includes(text)) continue
		out.push(text)
		if (out.length >= maxItems) break
	}
	return out
}

function errorMessage(error: unknown): string {
	// 只留一句人话原因：堆栈对面板/日志都没有意义，还会把内部路径暴露出去
	if (error instanceof Error) return error.message || error.name
	return String(error)
}

function hashGuideText(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16)
}

function clonePlan(plan: GuidePlan): GuidePlan {
	return {
		tasks: plan.tasks.map((task) => ({
			...task,
			concepts: [...task.concepts],
			readingRefs: [...task.readingRefs],
		})),
		source: plan.source,
		reason: plan.reason,
	}
}

/** LLM 超时：模型偶尔会卡住，没有超时整条出题链路都会被拖死 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("LLM 超时")), Math.max(1, timeoutMs))
	})
	return Promise.race([promise, timeout]).finally(() => {
		if (timer) clearTimeout(timer)
	})
}

/** 模型可能把 JSON 包在代码围栏里，或前后带一段解释；两种都要能取出来 */
function extractJsonValue(raw: string): unknown {
	const text = String(raw === null || raw === undefined ? "" : raw).trim()
	if (!text) return null
	const fenced = text.match(/```(?:json|JSON)?\s*([\s\S]*?)```/)
	const body = fenced ? fenced[1].trim() : text
	try {
		return JSON.parse(body)
	} catch {
		// 前后带解释文字：截取第一个 { 或 [ 到最后一个 } 或 ]
	}
	const start = body.search(/[{[]/)
	if (start < 0) return null
	const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"))
	if (end <= start) return null
	try {
		return JSON.parse(body.slice(start, end + 1))
	} catch {
		return null
	}
}

function normalizeDifficulty(value: unknown, index: number): GuideTaskDifficulty {
	const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
	if (DIFFICULTIES.includes(raw as GuideTaskDifficulty)) return raw as GuideTaskDifficulty
	// 模型给了非法难度：按任务序号猜（第一个最容易，其余默认中等），不去编造 hard
	return index === 1 ? "easy" : "medium"
}

function sanitizeTasks(rawTasks: unknown[], maxTasks: number): GuideTask[] {
	const tasks: GuideTask[] = []
	for (const raw of rawTasks) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
		const record = raw as Record<string, unknown>
		const title = clipText(record.title, 120)
		// 没有标题的条目没法在面板上分组，直接丢掉而不是编一个「任务 N」
		if (!title) continue
		const index = tasks.length + 1
		const requirement = clipText(record.requirement, TASK_REQUIREMENT_MAX_CHARS)
		tasks.push({
			index,
			title,
			requirement,
			concepts: toStringList(record.concepts, MAX_TASK_LIST_ITEMS),
			readingRefs: toStringList(record.readingRefs, MAX_TASK_LIST_ITEMS),
			estimatedDifficulty: normalizeDifficulty(record.difficulty, index),
		})
		if (tasks.length >= maxTasks) break
	}
	return tasks
}

function parseLlmTasks(raw: string, maxTasks: number): GuideTask[] {
	const parsed = extractJsonValue(raw)
	if (!parsed) return []
	const list = Array.isArray(parsed)
		? parsed
		: Array.isArray((parsed as { tasks?: unknown }).tasks)
			? ((parsed as { tasks: unknown[] }).tasks)
			: null
	if (!list) return []
	return sanitizeTasks(list, maxTasks)
}

// ============================================================================
//  正则兜底
// ============================================================================

/** 指导书里常见的任务标题：实验任务一：/任务 2、/第三部分 /实验一： */
const TASK_HEADING_PATTERNS: RegExp[] = [
	/^\s*(?:实验)?任务\s*([一二三四五六七八九十百\d]+)\s*[：:、.．\-—]?\s*(.*)$/,
	/^\s*第\s*([一二三四五六七八九十百\d]+)\s*部分\s*[：:、.．\-—]?\s*(.*)$/,
	/^\s*实验\s*([一二三四五六七八九十百\d]+)\s*[：:、.．]\s*(.*)$/,
]

/** 阅读材料小节：从这里开始直到块末尾（或下一个明显的小节标题）都是阅读引用 */
const READING_MARKER = /^\s*(?:阅读材料|参考资料|参考阅读|预习材料|阅读)\s*[：:]?\s*(.*)$/
const SECTION_HEADING = /^\s*(?:实验目的|实验要求|任务要求|实验步骤|实验内容|操作步骤|注意事项|提交要求|实验环境)\s*[：:]?/

interface GuideBlock {
	title: string
	body: string
}

function matchTaskHeading(line: string): { title: string } | null {
	for (const pattern of TASK_HEADING_PATTERNS) {
		const match = line.match(pattern)
		if (!match) continue
		const ordinal = (match[1] ?? "").trim()
		const rest = (match[2] ?? "").trim().replace(/^[#*\s]+/, "").replace(/[#*\s]+$/, "")
		return { title: rest || "任务 " + ordinal }
	}
	return null
}

function cleanupRef(raw: string): string {
	return raw
		// 只剥「列表符号 / 1、 / 1) / (1) / 1. 」（点号后必须有空白），否则会把 3.1.1 这样的章节号削成 1.1
		.replace(/^\s*(?:[-•·*]|\d+\s*[、)]|\d+\.\s+|[（(]\s*\d+\s*[)）])\s*/, "")
		.replace(/^#+\s*/, "")
		.trim()
}

/** 把任务块拆成「要求正文」与「阅读材料引用」：阅读材料不是要求，混进去会污染出题 */
function splitRequirementAndRefs(body: string): { requirement: string; readingRefs: string[] } {
	const lines = body.split(/\r?\n/)
	let markerIndex = -1
	let markerRest = ""
	for (let i = 0; i < lines.length; i++) {
		const match = lines[i].match(READING_MARKER)
		if (match) {
			markerIndex = i
			markerRest = (match[1] ?? "").trim()
			break
		}
	}

	const requirementLines = markerIndex >= 0 ? lines.slice(0, markerIndex) : lines
	const requirement = requirementLines.join("\n").trim()
	if (markerIndex < 0) return { requirement, readingRefs: [] }

	const refLines: string[] = [markerRest]
	for (let i = markerIndex + 1; i < lines.length; i++) {
		if (SECTION_HEADING.test(lines[i])) break
		refLines.push(lines[i])
	}
	const refs: string[] = []
	for (const part of refLines.join("\n").split(/[\n、，,;；]/)) {
		const ref = cleanupRef(part)
		if (!ref || refs.includes(ref)) continue
		refs.push(ref)
		if (refs.length >= MAX_REGEX_READING_REFS) break
	}
	return { requirement, readingRefs: refs }
}

/**
 * 内置语法词典：设计 §6 指定的考点词表。
 * 中文词只匹配中文、API 名只匹配代码 token（\b 边界），避免「list 列表」被算成两个概念。
 */
const CONCEPT_DICTIONARY: Array<{ name: string; pattern: RegExp }> = [
	{ name: "字符串", pattern: /字符串/ },
	{ name: "列表", pattern: /列表/ },
	{ name: "字典", pattern: /字典/ },
	{ name: "元组", pattern: /元组/ },
	{ name: "集合", pattern: /集合/ },
	{ name: "整数", pattern: /整数|整型/ },
	{ name: "浮点", pattern: /浮点|小数/ },
	{ name: "布尔", pattern: /布尔/ },
	{ name: "函数", pattern: /函数/ },
	{ name: "循环", pattern: /循环|遍历/ },
	{ name: "条件", pattern: /条件|判断|分支/ },
	{ name: "切片", pattern: /切片/ },
	{ name: "格式化", pattern: /格式化/ },
	{ name: "类型转换", pattern: /类型转换|转换类型|转换为/ },
	{ name: "变量", pattern: /变量/ },
	{ name: "输入输出", pattern: /输入输出|键盘输入|输出结果/ },
	{ name: "append", pattern: /\bappend\b/i },
	{ name: "extend", pattern: /\bextend\b/i },
	{ name: "pop", pattern: /\bpop\b/i },
	{ name: "remove", pattern: /\bremove\b/i },
	{ name: "split", pattern: /\bsplit\b/i },
	{ name: "join", pattern: /\bjoin\b/i },
	{ name: "title", pattern: /\btitle\b/i },
	{ name: "id", pattern: /\bid\b/i },
	{ name: "isinstance", pattern: /\bisinstance\b/i },
	{ name: "type", pattern: /\btype\b/i },
	{ name: "print", pattern: /\bprint\b/i },
	{ name: "input", pattern: /\binput\b/i },
	{ name: "f-string", pattern: /f-?string|\bf["']/i },
	{ name: "format", pattern: /\bformat\b/i },
	{ name: "len", pattern: /\blen\b/i },
	{ name: "range", pattern: /\brange\b/i },
	{ name: "enumerate", pattern: /\benumerate\b/i },
	{ name: "dict", pattern: /\bdict\b/i },
	{ name: "list", pattern: /\blist\b/i },
	{ name: "tuple", pattern: /\btuple\b/i },
	{ name: "set", pattern: /\bset\b/i },
	{ name: "sorted", pattern: /\bsorted\b/i },
	{ name: "strip", pattern: /\bstrip\b/i },
	{ name: "replace", pattern: /\breplace\b/i },
]

function extractConcepts(text: string): string[] {
	const found: string[] = []
	for (const entry of CONCEPT_DICTIONARY) {
		if (found.includes(entry.name)) continue
		if (entry.pattern.test(text)) found.push(entry.name)
	}
	return found
}

function guessDifficulty(index: number, requirement: string): GuideTaskDifficulty {
	// 简单规则：第一个任务通常最基础；其余给 medium（不靠字数硬猜 hard，避免误导题数计划）
	if (index === 1) return "easy"
	void requirement
	return "medium"
}

function parseTasksByRegex(text: string): GuideTask[] {
	const lines = text.split(/\r?\n/)
	const blocks: GuideBlock[] = []
	let current: { title: string; body: string[] } | null = null
	for (const line of lines) {
		const heading = matchTaskHeading(line)
		if (heading) {
			if (current) blocks.push({ title: current.title, body: current.body.join("\n") })
			current = { title: heading.title, body: [] }
			continue
		}
		if (current) current.body.push(line)
	}
	if (current) blocks.push({ title: current.title, body: current.body.join("\n") })

	const tasks: GuideTask[] = []
	for (const block of blocks) {
		const { requirement, readingRefs } = splitRequirementAndRefs(block.body)
		const index = tasks.length + 1
		const clippedRequirement = requirement.slice(0, TASK_REQUIREMENT_MAX_CHARS)
		tasks.push({
			index,
			title: block.title,
			requirement: clippedRequirement,
			// 标题里的「字符串/列表」也是考点提示，正文里则可能提到大量细节，两边都扫
			concepts: extractConcepts(block.title + "\n" + clippedRequirement),
			readingRefs,
			estimatedDifficulty: guessDifficulty(index, clippedRequirement),
		})
	}
	return tasks
}

// ============================================================================
//  入口
// ============================================================================

function buildUserPrompt(text: string): string {
	return "请解析下面这份实验指导书，只输出 JSON：\n\n" + text.slice(0, GUIDE_TEXT_MAX_CHARS)
}

async function planWithSources(
	guideText: string,
	deps: PlanGuideTasksDeps,
	maxTasks: number,
	timeoutMs: number,
): Promise<GuidePlan> {
	let llmFailure = ""
	if (typeof deps.callLLM === "function") {
		try {
			const raw = await withTimeout(deps.callLLM(GUIDE_TASK_SYSTEM_PROMPT, buildUserPrompt(guideText)), timeoutMs)
			const tasks = parseLlmTasks(raw, maxTasks)
			if (tasks.length > 0) return { tasks, source: "llm" }
			llmFailure = "模型未返回可解析的任务列表"
		} catch (error) {
			llmFailure = errorMessage(error)
		}
	}

	const fallback = parseTasksByRegex(guideText).slice(0, maxTasks)
	if (fallback.length > 0) {
		const reason = llmFailure ? "LLM 解析失败（" + llmFailure + "），已改用正则解析" : undefined
		return { tasks: fallback, source: "regex", reason }
	}
	return {
		tasks: [],
		source: "none",
		reason: llmFailure ? "LLM 解析失败（" + llmFailure + "），且未能从指导书中解析出任务" : "未能从指导书中解析出任务",
	}
}

/**
 * 解析指导书里的实验任务。
 *
 * 空指导书直接返回 none；有模型则先试结构化解析，失败/超时/解析为空改走正则；
 * 两条路都失败返回 none，调用方据此退回旧的题数策略。本函数**不抛错**。
 */
export async function planGuideTasks(
	guideText: string,
	deps: PlanGuideTasksDeps = {},
	options: PlanGuideTasksOptions = {},
): Promise<GuidePlan> {
	const text = typeof guideText === "string" ? guideText : String(guideText === null || guideText === undefined ? "" : guideText)
	if (text.trim().length === 0) return { tasks: [], source: "none", reason: "指导书为空" }

	const opts = options ?? {}
	const maxTasks = Math.max(1, opts.maxTasks ?? MAX_GUIDE_TASKS)
	const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_GUIDE_PLAN_TIMEOUT_MS)
	const cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_GUIDE_PLAN_CACHE_TTL_MS
	const now = opts.now ?? Date.now
	const cacheKey = (opts.assignmentId ?? "") + ":" + hashGuideText(text) + ":llm:" + (deps && deps.callLLM ? 1 : 0)
	const cached = planCache.get(cacheKey)
	if (cached && now() - cached.at < cacheTtlMs) return clonePlan(cached.plan)

	let plan: GuidePlan
	try {
		plan = await planWithSources(text, deps ?? {}, maxTasks, timeoutMs)
	} catch (error) {
		// 兜底：解析层理论上不抛，但注入的 callLLM 适配层可能有意想不到的行为，绝不能让出题链路挂掉
		plan = { tasks: [], source: "none", reason: "指导书解析异常：" + errorMessage(error) }
	}

	if (cacheTtlMs > 0) planCache.set(cacheKey, { at: now(), plan: clonePlan(plan) })
	return plan
}
