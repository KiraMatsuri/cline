/**
 * =============================================================================
 *  customQuestions — 自拟思考题的清洗规则与指导书条数提示
 *  基于 Cline 的编程学习行为分析与教学辅助系统
 * =============================================================================
 *
 * 【为什么单独一个文件】
 *   1. 清洗规则有两个调用方：面板 provider（学生点「确认提交」时）和
 *      AssignmentManager（真正拼 meta 时）。规则写两遍迟早会漂移 ——
 *      出现「面板说合法、上传被截断」这种学生看不见的数据丢失。
 *   2. 这里不 import vscode，可以直接用 mocha 单测；面板 provider 依赖 vscode
 *      运行时，在测试里不好构造。
 *
 * 【为什么答案可以为空】
 *   自拟题是学生「自己觉得该问什么」，允许只出题、暂不作答（教师端显示「未作答」）。
 *   系统题则必须全部作答（那是教师出题，要求学生给出理解）。
 *
 * 设计文档：docs/design/thinking-questions-v2-design.md §9.2 / §9.3
 * =============================================================================
 */

import { BUNDLE_LIMITS, type BundleCustomQuestion } from "./bundleTypes"

/** 清洗时可注入的上限（默认取契约常量，测试里可以喂更小的值） */
export interface CustomQuestionLimits {
	maxQuestions: number
	maxQuestionChars: number
	maxAnswerChars: number
}

const DEFAULT_LIMITS: CustomQuestionLimits = {
	maxQuestions: BUNDLE_LIMITS.maxCustomQuestions,
	maxQuestionChars: BUNDLE_LIMITS.maxCustomQuestionChars,
	maxAnswerChars: BUNDLE_LIMITS.maxCustomAnswerChars,
}

export interface NormalizeCustomQuestionsResult {
	items: BundleCustomQuestion[]
	warnings: string[]
	/**
	 * 硬错误：面板拿到它要**保留草稿**并提示，而不是关掉面板。
	 * 只有「绕过前端限制」这类无法安全截断的情况才会产生（如条数超上限）。
	 */
	error?: string
}

const CN_DIGITS: Record<string, number> = {
	一: 1,
	二: 2,
	两: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
	十: 10,
}

/**
 * 解析「不少于 N 道」里的 N。
 * 支持阿拉伯数字与指导书里常见的中文数字（三、五、十五、二十）。
 */
function parseRequiredCount(raw: string): number | null {
	const text = raw.trim()
	if (/^\d+$/.test(text)) {
		const n = Number(text)
		return Number.isFinite(n) && n > 0 ? n : null
	}
	if (text.length === 1 && CN_DIGITS[text] !== undefined) return CN_DIGITS[text]
	// 十一 ~ 九十九：够覆盖指导书的写法了，再复杂的写法宁可忽略也不猜
	const tenMatch = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(text)
	if (tenMatch) {
		const tens = tenMatch[1] ? CN_DIGITS[tenMatch[1]] : 1
		const ones = tenMatch[2] ? CN_DIGITS[tenMatch[2]] : 0
		return tens * 10 + ones
	}
	return null
}

/**
 * 从指导书正文提取「自拟思考题不少于 N 道」的要求，转成一句**非阻断**提示。
 *
 * 为什么要做这个转换：指导书正文不进面板（面板只拿结构化载荷），
 * 但设计 §9.2 要求在面板顶部给出「本次实验建议至少 N 道」的提示；
 * 在扩展侧解析好再传字符串，面板就不用懂指导书的排版。
 *
 * @param taskCount 指导书解析出的任务数；「每个任务点不少于 N 道」要乘以它
 */
export function parseCustomQuestionHint(guideText: string | undefined, taskCount = 0): string | undefined {
	if (!guideText) return undefined
	const text = guideText.replace(/\s+/g, " ")
	// 先匹配「每个任务点…不少于 N 道」：它比总数要求更具体，也包含总数要求的关键词，
	// 所以顺序不能反，否则会被当成总数。
	const perTask = /每个?(?:实验)?任务(?:点)?[^。；\n]{0,16}?自拟(?:思考)?题?[^。；\n]{0,16}?不少于\s*([0-9一二两三四五六七八九十]+)\s*道/.exec(
		text,
	)
	const total = /自拟(?:思考)?题[^。；\n]{0,16}?不少于\s*([0-9一二两三四五六七八九十]+)\s*道/.exec(text)
	const matched = perTask ?? total
	if (!matched) return undefined
	const per = parseRequiredCount(matched[1])
	if (!per) return undefined
	const tasks = Math.max(taskCount, 1)
	const count = perTask ? per * tasks : per
	if (count <= 0) return undefined
	const capped = Math.min(count, BUNDLE_LIMITS.maxCustomQuestions)
	return `指导书建议本次实验至少自拟 ${capped} 道思考题（不满足也可以提交）`
}

/**
 * 清洗自拟思考题：丢弃非法项、截断超长文本、重排 seq。
 * 永不抛错 —— 面板与上传链路都靠它兜底，异常会让学生丢草稿。
 */
export function normalizeCustomQuestions(
	raw: unknown,
	limits: Partial<CustomQuestionLimits> = {},
): NormalizeCustomQuestionsResult {
	const maxQuestions = limits.maxQuestions ?? DEFAULT_LIMITS.maxQuestions
	const maxQuestionChars = limits.maxQuestionChars ?? DEFAULT_LIMITS.maxQuestionChars
	const maxAnswerChars = limits.maxAnswerChars ?? DEFAULT_LIMITS.maxAnswerChars
	const warnings: string[] = []

	if (raw === undefined || raw === null) return { items: [], warnings }
	if (!Array.isArray(raw)) {
		return { items: [], warnings: ["自拟思考题数据格式不正确，已忽略"] }
	}
	if (raw.length > maxQuestions) {
		// 硬错误而不是截断：面板本来就会在上限处禁用「+」，走到这里说明前端限制被绕过；
		// 静默截断会让学生以为全部提交成功。
		return { items: [], warnings, error: `自拟思考题最多 ${maxQuestions} 道，请删减后再提交` }
	}

	const items: BundleCustomQuestion[] = []
	raw.forEach((entry, index) => {
		const no = index + 1
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			warnings.push(`第 ${no} 道自拟题格式不正确，已忽略`)
			return
		}
		const record = entry as Record<string, unknown>
		const questionText = typeof record.question === "string" ? record.question.trim() : ""
		if (!questionText) {
			warnings.push(`第 ${no} 道自拟题的问题为空，已忽略`)
			return
		}
		let question = questionText
		if (question.length > maxQuestionChars) {
			question = question.slice(0, maxQuestionChars)
			warnings.push(`第 ${no} 道自拟题的问题超过 ${maxQuestionChars} 字，已截断`)
		}
		const answerText = typeof record.answer === "string" ? record.answer.trim() : ""
		let answer = answerText
		if (answer.length > maxAnswerChars) {
			answer = answer.slice(0, maxAnswerChars)
			warnings.push(`第 ${no} 道自拟题的作答超过 ${maxAnswerChars} 字，已截断`)
		}
		items.push({ seq: items.length + 1, question, answer })
	})
	return { items, warnings }
}
