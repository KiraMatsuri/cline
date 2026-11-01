/**
 * =============================================================================
 *  panelPayload — 答题面板载荷组装
 *  基于 Cline 的编程学习行为分析与教学辅助系统
 * =============================================================================
 *
 * 【为什么从这里组装】
 *   载荷有二十来个字段，其中一半是可选的「有就展示」材料（指导书来源、教材片段数、
 *   自拟题建议…）。如果这些可选字段被写成 `undefined`，面板判断「有没有」时会出现
 *   「有但为空」的歧义；集中在这里显式省略，规则只有一处，面板侧也好写。
 *
 * 设计文档：docs/design/thinking-questions-v2-design.md §9
 * =============================================================================
 */

import type { BundleQuestion, QuestionSource, ThinkingQuestionsPayload } from "./bundleTypes"

/** 组装载荷的输入：把 AssignmentManager 里收集到的东西原样交过来 */
export interface ThinkingPayloadSource {
	assignmentId: string
	assignmentTitle: string
	assignmentDescription?: string
	questions: BundleQuestion[]
	codeFiles: { relPath: string; sizeBytes: number }[]
	logPath: string | null
	logLineCount: number
	runTraceCount: number
	generatedBy: QuestionSource | "mixed"
	questionWarning?: string
	questionCountReason?: string
	guideSource?: string
	guideChars?: number
	guideTaskCount?: number
	textbookCount?: number
	customQuestionHint?: string
	submittedAt: string
	redactionHits?: number
	unsavedFiles?: string[]
	llmProvider?: string
	llmModel?: string
}

export function buildThinkingQuestionsPayload(source: ThinkingPayloadSource): ThinkingQuestionsPayload {
	const payload: ThinkingQuestionsPayload = {
		assignmentId: source.assignmentId,
		assignmentTitle: source.assignmentTitle,
		questions: Array.isArray(source.questions) ? source.questions : [],
		codeFiles: Array.isArray(source.codeFiles) ? source.codeFiles : [],
		logPath: source.logPath ?? null,
		logLineCount: source.logLineCount ?? 0,
		runTraceCount: source.runTraceCount ?? 0,
		generatedBy: source.generatedBy,
		submittedAt: source.submittedAt,
	}
	// 可选字段逐个判断：0 也是有效值（例如教材片段数 0 要显示「未取到」），
	// 所以只能用 undefined 判断，不能用真值判断。
	if (source.assignmentDescription !== undefined) payload.assignmentDescription = source.assignmentDescription
	if (source.questionWarning !== undefined) payload.questionWarning = source.questionWarning
	if (source.questionCountReason !== undefined) payload.questionCountReason = source.questionCountReason
	if (source.guideSource !== undefined) payload.guideSource = source.guideSource
	if (source.guideChars !== undefined) payload.guideChars = source.guideChars
	if (source.guideTaskCount !== undefined) payload.guideTaskCount = source.guideTaskCount
	if (source.textbookCount !== undefined) payload.textbookCount = source.textbookCount
	if (source.customQuestionHint !== undefined) payload.customQuestionHint = source.customQuestionHint
	if (source.redactionHits !== undefined) payload.redactionHits = source.redactionHits
	if (source.unsavedFiles !== undefined && source.unsavedFiles.length > 0) payload.unsavedFiles = source.unsavedFiles
	if (source.llmProvider !== undefined) payload.llmProvider = source.llmProvider
	if (source.llmModel !== undefined) payload.llmModel = source.llmModel
	return payload
}
