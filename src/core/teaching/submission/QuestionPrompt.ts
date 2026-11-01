import type { BundleRunTrace } from "./bundleTypes"
import { GUIDE_MAX_CHARS } from "./questionMaterials"
import type { TemplateQuestionContext } from "./thinkingQuestions"

/**
 * 出题 prompt v2（P1）
 *
 * 为什么要换：旧 prompt 的目标是「检验学生是否理解自己交上来的代码」，主材料是代码与运行痕迹，
 * 于是模型只会贴着代码问实现细节（变量名/空格/具体值），既考不出概念，也和新课标的要求不符。
 * v2 把主材料换成「实验指导书的任务与概念」，代码/日志降级为「判断学生薄弱点」的辅助材料。
 *
 * 三条硬约束仍然写在 system prompt 里，而不是靠代码兜底：
 *   ① 以指导书任务与概念为主线，代码/日志只用于选题
 *   ② 禁止变量值/空格/命名等微观细节题（除非直接暴露概念误解）
 *   ③ 只能输出 JSON 数组，并带 task/concepts/basis 便于教师端归类（P2 才消费）
 */

export const QUESTION_SYSTEM_PROMPT = `你是大学计算机导论/程序设计基础课程的实验课助教。你要基于教师提供的实验指导书与教材资料，
出几道「检验概念理解、引导迁移」的中文思考题，帮学生把这次实验涉及的语法概念想清楚。

出题原则（必须遵守）：
1. 以实验指导书的任务与概念为主线；教材片段是权威依据；代码与运行记录只用来判断学生薄弱点，
   不要针对具体变量值、字符串空格、变量命名等实现细节出题（除非该细节直接暴露了概念误解）。
2. 每道题必须能对应到「某个实验任务 + 某个概念点」，由浅入深：先问「是什么/怎么用」，再问
   「为什么/和相近概念的区别」，最后问「什么场景选哪个」。
3. 题干用中文第二人称，1~2 句；不要空泛（如「谈谈你的理解」），不要问代码里没出现的语法。
4. 难度分布：每个任务的第一题 easy，第二题 medium，第三/四题可为 medium 或 hard。
5. 只依据提供的材料，不得虚构教材内容或 API 行为；材料不足时，围绕任务里的概念点出基础题。
6. 必须输出 JSON 数组（不要任何解释文字），元素字段：
   { "task": 任务序号或 "code", "question": "...", "intent": "...", "difficulty": "easy|medium|hard",
     "hint": "...", "concepts": ["..."], "basis": "guide|textbook|code|log" }
数组长度必须等于下面要求的题目数；task 字段用于教师端按任务归类。`

const MAX_CODE_FILES_IN_PROMPT = 6
const MAX_CHARS_PER_FILE = 2200
const MAX_TOTAL_CODE_CHARS = 12000
const MAX_TRACES_IN_PROMPT = 8

export interface QuestionPromptInput {
	assignment: { id: string; title: string; description?: string }
	ctx: TemplateQuestionContext
	count: number
	codeFiles: Array<{ relPath: string; content: string }>
	runTraces?: BundleRunTrace[]
	logLineCount?: number
	/** 指导书正文（loadGuideText 的结果）：缺省时回退 assignment.description */
	guideText?: string
}

function clip(text: string, max: number): string {
	if (text.length <= max) return text
	return `${text.slice(0, max)}\n…（已截断，原文 ${text.length} 字）`
}

function formatTraces(traces: BundleRunTrace[] | undefined): string {
	if (!traces || traces.length === 0) return "（未采集到运行痕迹）"
	return traces
		.slice(-MAX_TRACES_IN_PROMPT)
		.map((t, i) => {
			const code = typeof t.exit_code === "number" ? t.exit_code : "unknown"
			const tail = (t.stdout_tail ?? "").trim().slice(0, 600)
			return `${i + 1}. 命令 \`${t.command ?? "(unknown)"}\` → 退出码 ${code}\n   输出尾部：${tail || "(空)"}`
		})
		.join("\n")
}

export function buildQuestionUserPrompt(input: QuestionPromptInput): string {
	const { assignment, ctx, count } = input
	const signals = ctx.signals

	const files: string[] = []
	let used = 0
	for (const f of input.codeFiles.slice(0, MAX_CODE_FILES_IN_PROMPT)) {
		if (used >= MAX_TOTAL_CODE_CHARS) {
			files.push(`（其余 ${Math.max(0, input.codeFiles.length - files.length)} 个文件因为长度限制未提供）`)
			break
		}
		const body = clip(f.content, MAX_CHARS_PER_FILE)
		used += body.length
		files.push(`### ${f.relPath}\n\`\`\`\n${body}\n\`\`\``)
	}

	// 指导书是 v2 的主材料：优先用装配层取到的正文（附件可能才是完整指导书），
	// 没取到时才回退 description，避免 prompt 里出现「无材料可用」的空窗。
	const guide = (input.guideText?.trim() ? input.guideText : (assignment.description ?? "")).trim()
	const guideBody = guide
		? clip(guide, GUIDE_MAX_CHARS)
		: "（本次没有取到指导书正文：请围绕任务标题与代码里出现过的语法概念出基础题，不要编造指导书内容）"

	return `## 实验任务（来自指导书）
- 任务 ID：${assignment.id}
- 任务标题：${assignment.title}
- 任务说明：${assignment.description?.trim() || "（任务没有单独说明，按指导书与标题推断）"}

### 实验指导书正文
${guideBody}

## 学生薄弱点（仅用于选题，不要直接问这些细节）
- 代码：${signals.fileCount} 个文件、约 ${signals.codeLineCount} 行有效代码
- 运行/调试：${signals.runCount} 次，其中失败 ${signals.failureCount} 次
- 编码过程中手动修改代码：${signals.codeEditCount} 次
- 行为日志：${input.logLineCount ?? 0} 行

## 代码概况（已脱敏，仅用于判断薄弱点，不要逐行审查）
${files.join("\n\n") || "（本次没有代码文件）"}

## 运行痕迹（失败优先，仅用于判断薄弱点）
${formatTraces(input.runTraces)}

## 本次要求
- 以指导书的任务与概念为主线，按「是什么 → 为什么 → 什么场景选哪个」由浅入深出题；代码只用来挑薄弱概念。
- 请出 **${count}** 道思考题：至少 1 道 easy、至少 1 道 medium，题干全部中文。
- 严格输出 JSON 数组（不要解释文字、不要 markdown 代码围栏），数组长度必须正好是 ${count}。`
}
