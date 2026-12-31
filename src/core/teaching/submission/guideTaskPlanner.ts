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

// ============================================================================
//  缺陷代码模式：从起始代码的注释反推任务（P4 / 设计 §8.2）
// ============================================================================
//
// 缺陷代码实验通常没有指导书：实验要求在代码注释里（docstring 的编号条目、
// 「要求/注意/请/实现/修改」开头的注释、函数上方的说明）。这里与 planGuideTasks
// 同样的两层策略——模型优先、正则兜底——但读的是代码而不是指导书。
// 关键边界：只读起始代码（学生可见）；教师参考代码不参与任务解析（见 §8.1），
// 否则模型会把标答里的实现写成「任务」泄露给学生。

export type CodeGuidePlanSource = "code-llm" | "code-regex" | "none"

export interface CodeGuidePlan {
	tasks: GuideTask[]
	source: CodeGuidePlanSource
	reason?: string
}

export interface PlanGuideTasksFromCodeInput {
	/** 起始代码（学生可见）：name 只用于提示里区分文件，不进任务标题 */
	codeFiles: Array<{ name: string; content: string }>
	callLLM?: (system: string, user: string) => Promise<string>
	/** 任务数上限，默认 8 */
	maxTasks?: number
	/** LLM 超时，默认 20000ms */
	timeoutMs?: number
}

/** 起始代码进任务解析 prompt 的总上限：注释通常在文件头，没必要整份塞进去 */
export const CODE_TEXT_MAX_CHARS = 12000
/** 单个起始文件进 prompt 的上限 */
export const CODE_FILE_MAX_CHARS = 6000
export const CODE_REQUIREMENT_MAX_CHARS = 600
export const CODE_TASK_TITLE_MAX_CHARS = 60
/** 从注释反推的任务上限：与指导书解析保持一致 */
export const MAX_CODE_TASKS = MAX_GUIDE_TASKS

export const CODE_TASK_SYSTEM_PROMPT =
	"你是实验教学助理。下面是一份「缺陷代码」实验的起始代码：学生要完成什么写在代码注释或 docstring 里，而当前实现是错的。" +
	"请从注释中解析出学生需要完成的任务，只输出 JSON，不要 Markdown 代码围栏、不要任何解释：" +
	'{"tasks":[{"title":"任务标题","requirement":"任务要求原文","concepts":["涉及的概念或 API"],"difficulty":"easy|medium|hard"}]}' +
	"。要求：只依据注释与代码结构，不要臆造注释里没有的要求；不要给出修复后的代码或改法；" +
	"title 简短可读；requirement 尽量保留注释原文；concepts 用教材里的术语或 API 名；difficulty 只能是 easy/medium/hard。"

/** 注释里「要求」开头的行：缺陷代码的常见写法（# 要求：... / // 注意：...） */
const CODE_COMMENT_REQUIREMENT = /^(?:要求|注意|请|实现|修改|修复)\s*[:：]?\s*(.+)$/
/** 注释/docstring 里的编号条目：1. / 1) / （1） / 一、 */
const CODE_NUMBERED_ITEM = /^(?:\d+\s*[.、)）]|[（(]\s*\d+\s*[)）]|[一二三四五六七八九十]+\s*[、.])\s*(.+)$/
/** 代码里能直接看出的考点（set/dict/copy/queue 等），与指导书词典互补 */
const CODE_CONCEPT_HINTS: Array<{ name: string; pattern: RegExp }> = [
	{ name: "set", pattern: /\bset\b/i },
	{ name: "dict", pattern: /\bdict\b/i },
	{ name: "list", pattern: /\blist\b/i },
	{ name: "tuple", pattern: /\btuple\b/i },
	{ name: "copy", pattern: /\bcopy\b|深拷贝|浅拷贝/i },
	{ name: "queue", pattern: /\bqueue\b|deque|队列/i },
	{ name: "OrderedDict", pattern: /OrderedDict/i },
	{ name: "sort", pattern: /\bsort(?:ed)?\b/i },
	{ name: "说明", pattern: /说明|解释/ },
]

/** 剥掉行首注释符号，保留注释内容；整行不是注释返回 null */
function commentContentOf(line: string): string | null {
	const match = line.match(/^\s*(?:#|\/\/|\/\*|\*|--|;)\s?(.*)$/)
	return match ? match[1] : null
}

/**
 * 抽出代码里的注释文本（含 docstring）。
 *
 * 不用 AST：起始代码语言不固定（py/java/c/js），而且注释就是实验要求，
 * 用「行首注释符 + 三引号块」足够覆盖真实作业；宁可少抓，也不要从代码正文里
 * 猜要求（把实现当要求会直接泄露答案）。
 */
function extractCommentText(content: string): string[] {
	const lines = String(content ?? "").split(/\r?\n/)
	const out: string[] = []
	let docQuote = ""
	for (const raw of lines) {
		const trimmed = raw.trim()
		if (docQuote) {
			if (trimmed.includes(docQuote)) {
				const head = trimmed.slice(0, trimmed.indexOf(docQuote)).trim()
				if (head) out.push(head)
				docQuote = ""
			} else if (trimmed) {
				out.push(trimmed)
			}
			continue
		}
		const docStart = trimmed.match(/^("""|''')/)
		if (docStart) {
			const quote = docStart[1]
			const rest = trimmed.slice(quote.length)
			const closes = rest.split(quote).length > 1
			const body = closes ? rest.split(quote)[0].trim() : rest.trim()
			if (body) out.push(body)
			if (!closes) docQuote = quote
			continue
		}
		const comment = commentContentOf(raw)
		if (comment !== null) out.push(comment.trim())
	}
	return out.filter((line) => line.length > 0)
}

function codeConcepts(text: string): string[] {
	const found: string[] = []
	for (const entry of CODE_CONCEPT_HINTS) {
		if (found.includes(entry.name)) continue
		if (entry.pattern.test(text)) found.push(entry.name)
	}
	for (const concept of extractConcepts(text)) {
		if (found.length >= MAX_TASK_LIST_ITEMS) break
		if (!found.includes(concept)) found.push(concept)
	}
	return found.slice(0, MAX_TASK_LIST_ITEMS)
}

/** 从注释行里挑出「任务要点」：编号条目优先，其次「要求/注意/请/实现/修改/修复」开头 */
function pickCodeRequirements(comments: string[]): string[] {
	const requirements: string[] = []
	for (const raw of comments) {
		const line = raw.trim()
		if (!line) continue
		const numbered = line.match(CODE_NUMBERED_ITEM)
		const hinted = line.match(CODE_COMMENT_REQUIREMENT)
		const text = (numbered?.[1] ?? hinted?.[1] ?? "").trim()
		// 编号条目可能带「要求：」前缀，再剥一层，避免任务标题里出现「要求：」
		const cleaned = text.replace(/^(?:要求|注意|请|实现|修改|修复)\s*[:：]?\s*/, "").trim()
		if (!cleaned) continue
		if (requirements.includes(cleaned)) continue
		requirements.push(cleaned)
	}
	return requirements
}

function parseCodeTasksByRegex(codeFiles: Array<{ name: string; content: string }>): GuideTask[] {
	const requirements: string[] = []
	for (const file of codeFiles) {
		if (!file || typeof file.content !== "string") continue
		requirements.push(...pickCodeRequirements(extractCommentText(file.content)))
	}
	const tasks: GuideTask[] = []
	requirements.slice(0, MAX_CODE_TASKS).forEach((requirement, position) => {
		const index = position + 1
		const clipped = requirement.slice(0, CODE_REQUIREMENT_MAX_CHARS)
		tasks.push({
			index,
			title: clipText(clipped, CODE_TASK_TITLE_MAX_CHARS),
			requirement: clipped,
			concepts: codeConcepts(clipped),
			readingRefs: [],
			estimatedDifficulty: guessDifficulty(index, clipped),
		})
	})
	return tasks
}

/** 注释里没有任何可读要求时，按文件数给出「实现该文件里的业务要求」的粗任务，仍比没有任务好 */
function parseTasksByFiles(codeFiles: Array<{ name: string; content: string }>): GuideTask[] {
	const usable = codeFiles.filter((file) => file && typeof file.content === "string" && file.content.trim().length > 0)
	const tasks: GuideTask[] = []
	usable.slice(0, MAX_CODE_TASKS).forEach((file, position) => {
		const index = position + 1
		const comments = extractCommentText(file.content).join("\n").slice(0, CODE_REQUIREMENT_MAX_CHARS)
		const name = clipText(file.name, 60) || `文件${index}`
		tasks.push({
			index,
			title: clipText(`完成 ${name} 中的业务要求`, CODE_TASK_TITLE_MAX_CHARS + 20),
			requirement: comments,
			concepts: codeConcepts(file.content),
			readingRefs: [],
			estimatedDifficulty: guessDifficulty(index, comments),
		})
	})
	return tasks
}

function buildCodeUserPrompt(codeFiles: Array<{ name: string; content: string }>): string {
	const parts: string[] = []
	let used = 0
	for (const file of codeFiles) {
		if (used >= CODE_TEXT_MAX_CHARS) break
		const body = String(file.content ?? "").slice(0, Math.min(CODE_FILE_MAX_CHARS, CODE_TEXT_MAX_CHARS - used))
		used += body.length
		parts.push(`### ${file.name}\n\`\`\`\n${body}\n\`\`\``)
	}
	return "请解析下面这份起始代码里的实验要求，只输出 JSON：\n\n" + parts.join("\n\n")
}

/**
 * 从起始代码反推实验任务（缺陷代码模式，设计 §8.2）。
 *
 * 模型优先；模型不可用/解析为空时用注释正则兜底；两者都拿不到要求就按文件数
 * 各给一个粗任务。**本函数不抛错**：拿不到任务时返回 source:"none"，出题链路
 * 据此退回旧策略，绝不阻断提交。
 */
export async function planGuideTasksFromCode(input: PlanGuideTasksFromCodeInput): Promise<CodeGuidePlan> {
	const files = (input?.codeFiles ?? []).filter(
		(file) => file && typeof file.content === "string" && file.content.trim().length > 0,
	)
	if (files.length === 0) return { tasks: [], source: "none", reason: "没有可读的起始代码" }

	const maxTasks = Math.max(1, input.maxTasks ?? MAX_CODE_TASKS)
	const timeoutMs = Math.max(1, input.timeoutMs ?? DEFAULT_GUIDE_PLAN_TIMEOUT_MS)

	let llmFailure = ""
	if (typeof input.callLLM === "function") {
		try {
			const raw = await withTimeout(input.callLLM(CODE_TASK_SYSTEM_PROMPT, buildCodeUserPrompt(files)), timeoutMs)
			const tasks = parseLlmTasks(raw, maxTasks)
			if (tasks.length > 0) return { tasks, source: "code-llm" }
			llmFailure = "模型未返回可解析的任务列表"
		} catch (error) {
			llmFailure = errorMessage(error)
		}
	}

	const fromComments = parseCodeTasksByRegex(files).slice(0, maxTasks)
	if (fromComments.length > 0) {
		const reason = llmFailure ? "LLM 解析失败（" + llmFailure + "），已改用注释正则解析" : undefined
		return { tasks: fromComments, source: "code-regex", reason }
	}

	const byFiles = parseTasksByFiles(files).slice(0, maxTasks)
	if (byFiles.length > 0) {
		const reason = llmFailure
			? "LLM 解析失败（" + llmFailure + "），注释里没有可读要求，已按文件数分组"
			: "注释里没有可读要求，已按文件数分组"
		return { tasks: byFiles, source: "code-regex", reason }
	}

	return {
		tasks: [],
		source: "none",
		reason: llmFailure ? "LLM 解析失败（" + llmFailure + "），且起始代码里没有可读要求" : "起始代码里没有可读要求",
	}
}

