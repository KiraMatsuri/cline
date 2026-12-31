/**
 * =============================================================================
 *  ThinkingQuestionsForm — 提交前思考题答题页（v2.14 增量：系统题 + 自拟思考题）
 *  基于 Cline 的编程学习行为分析与教学辅助系统
 * =============================================================================
 *
 * 【位置】渲染在编辑器区 WebviewPanel（ThinkingQuestionsPanelProvider 创建），
 * 与 FeedbackForm 同一范式：高度充足、全页铺开、答案框多行不局促。
 *
 * 【数据流】
 *   点击上传 → 扩展本地收集代码/日志/运行痕迹 → 生成 3~5 道思考题
 *     → 打开本面板（此时**还没有上传任何东西**）
 *   学生答完 → postMessage({command:"confirmAnswers", answers, customQuestions})
 *     → Provider 校验 → AssignmentManager.confirmSubmission → 一次 multipart 上传
 *   成功 → 成功态 → 1.5s 后自动关面板；失败 → 红字提示，答案保留可重试
 *
 * 【v2.14 自拟思考题】（设计：docs/design/thinking-questions-v2-design.md §9）
 *   系统题之后追加「自拟思考题」区：view(只读列表) ↔ editing(草稿)。
 *   未保存时点取消/提交先弹自定义 Modal（保存/放弃/取消）；草稿每次编辑
 *   debounce 300ms 写入 vscode.setState；原生 × 拦不住，只能下次打开恢复草稿。
 *
 * 设计文档：docs/design/teaching-submission-bundle-design.md §7
 * =============================================================================
 */

import type { FC } from "react"
import { useEffect, useMemo, useRef, useState } from "react"
import { getVsCodeApiInstance } from "@/config/platform.config"
import ResponsiveModal from "../common/ResponsiveModal"

// ============================================================================
//  类型与常量
// ============================================================================

interface VsCodeApi {
	postMessage(message: Record<string, unknown>): void
	/** 读取上次 setState 保存的 webview 状态（草稿恢复用） */
	getState?(): unknown
	/** 持久化 webview 状态：面板重新加载/隐藏后恢复未提交草稿 */
	setState?(state: unknown): void
}

/** 与扩展侧 bundleTypes.ts 的 BundleQuestion 对齐（只取本页要用的字段） */
interface QuestionView {
	seq: number
	question: string
	intent?: string
	difficulty?: "easy" | "medium" | "hard"
	hint?: string
}

/** 自拟思考题：编辑中的草稿（id 只是 React key，不提交） */
interface CustomQuestionDraft {
	id: string
	question: string
	answer: string
}

/** 自拟思考题：已保存条目（seq 从 1 递增，提交时按 seq 顺序） */
interface CustomQuestionSaved {
	seq: number
	question: string
	answer: string
}

/** vscode.setState 里属于本面板的状态（沿用扁平结构，不覆盖其它字段） */
interface ThinkingQuestionsState {
	customDrafts?: CustomQuestionDraft[]
}

/** 扩展 → 本页的载荷（对应 ThinkingQuestionsPayload） */
interface QuestionsPayload {
	assignmentId: string
	assignmentTitle: string
	assignmentDescription?: string
	questions: QuestionView[]
	codeFiles: { relPath: string; sizeBytes: number }[]
	logPath: string | null
	logLineCount: number
	runTraceCount: number
	generatedBy: "llm" | "template" | "mixed"
	questionWarning?: string
	questionCountReason?: string
	/** 指导书建议（如「自拟题不少于 N 道」）由扩展侧可选传入；不存在就不显示 */
	customQuestionHint?: string
	submittedAt: string
	/** 已打码的敏感信息处数（BN-11） */
	redactionHits?: number
	/** 内容取自编辑器缓冲区、磁盘未保存的文件（BN-16） */
	unsavedFiles?: string[]
	/** 出题实际使用的 provider / 模型（来自 Cline 自带设置；缺省表示本次是通用题） */
	llmProvider?: string
	llmModel?: string
}

interface PanelResponse {
	command?: string
	success?: boolean
	data?: unknown
	error?: string
	uploading?: boolean
}

const MAX_ANSWER_LENGTH = 2000
/** 自拟思考题的问题长度上限（设计 §9.2） */
const MAX_CUSTOM_QUESTION_LENGTH = 500
/** 自拟思考题数量上限（用户裁定 35 道；扩展侧也会再兜底一次） */
const MAX_CUSTOM_QUESTIONS = 35
/** 草稿落盘防抖：太短会频繁写 webview state，太长会丢字（设计 §9.4 要求 300ms） */
const DRAFT_PERSIST_DEBOUNCE_MS = 300

const DIFFICULTY_LABEL: Record<"easy" | "medium" | "hard", string> = {
	easy: "基础",
	medium: "进阶",
	hard: "拓展",
}

// ============================================================================
//  组件
// ============================================================================

const ThinkingQuestionsForm: FC = () => {
	const [payload, setPayload] = useState<QuestionsPayload | null>(null)
	const [answers, setAnswers] = useState<Record<number, string>>({})
	const [submitting, setSubmitting] = useState<boolean>(false)
	const [uploading, setUploading] = useState<boolean>(false)
	const [error, setError] = useState<string>("")
	const [done, setDone] = useState<boolean>(false)
	const [resultText, setResultText] = useState<string>("")
	// ----- 自拟思考题：状态机 view(只读列表) ↔ editing(草稿) -----
	// drafts 为空 = 只读列表；非空 = 编辑态。保存成功后清空 drafts 回到列表。
	const [customDrafts, setCustomDrafts] = useState<CustomQuestionDraft[]>([])
	const [customSaved, setCustomSaved] = useState<CustomQuestionSaved[]>([])
	// 上次「保存」时的列表快照：dirty = 有草稿 或 列表与快照不同；只有点保存才更新，
	// 因此「删除已保存条目」也会被识别为未保存修改（设计 §9.4）
	const [customSavedSnapshot, setCustomSavedSnapshot] = useState<CustomQuestionSaved[]>([])
	// 编辑已有条目时记住原位置，保存时原位放回，避免编辑一条就跑到列表末尾
	const [customEditingIndex, setCustomEditingIndex] = useState<number | null>(null)
	const [customEditingSource, setCustomEditingSource] = useState<CustomQuestionSaved | null>(null)
	const [customError, setCustomError] = useState<string>("")
	const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, string>>({})
	// ready 时从 getState() 恢复了草稿 → 非阻断提示
	const [restoredDraftNotice, setRestoredDraftNotice] = useState<boolean>(false)
	// 未保存弹窗：close = 取消/关闭流程，submit = 确认提交流程
	const [closeDialogMode, setCloseDialogMode] = useState<"close" | "submit" | null>(null)
	// 草稿 id 自增序号：只作 React key 与错误定位，不引入 uuid 依赖
	const draftIdRef = useRef<number>(0)
	// 恢复草稿前不允许回写 state，避免挂载瞬间用空数组覆盖上次草稿
	const restoredRef = useRef<boolean>(false)
	// 草稿持久化防抖定时器（设计 §9.4：每次编辑 debounce 300ms）
	const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

	const getVsCodeApi = (): VsCodeApi | null => {
		const api = getVsCodeApiInstance()
		if (!api) {
			console.warn("[ThinkingQuestionsForm] VS Code API 不可用")
			return null
		}
		return api as VsCodeApi
	}

	// 立即写入草稿 state（不走 300ms 防抖）：保存/放弃后草稿已清空，
	// 若等防抖期间面板被关闭，旧草稿会留在 state 里，下次打开会误提示「已恢复」
	const persistDraftsNow = (drafts: CustomQuestionDraft[]) => {
		const api = getVsCodeApi()
		const writeState = api?.setState
		if (!writeState) return
		const readState = api?.getState
		const prev = readState ? (readState.call(api) as Record<string, unknown> | undefined) : undefined
		writeState.call(api, { ...(prev ?? {}), customDrafts: drafts })
	}

	// ----- 挂载：先恢复草稿，再握手（§9.5：原生 × 拦不住，setState 是唯一兜底） -----
	useEffect(() => {
		const api = getVsCodeApi()
		const readState = api?.getState
		if (readState) {
			const state = readState.call(api) as ThinkingQuestionsState | undefined
			const drafts = state?.customDrafts
			if (Array.isArray(drafts) && drafts.length > 0) {
				const normalized = drafts
					.filter((draft) => draft && typeof draft.question === "string" && typeof draft.answer === "string")
					.slice(0, MAX_CUSTOM_QUESTIONS)
					.map((draft) => ({
						id: "restored-" + (draftIdRef.current += 1),
						question: draft.question.slice(0, MAX_CUSTOM_QUESTION_LENGTH),
						answer: draft.answer.slice(0, MAX_ANSWER_LENGTH),
					}))
				if (normalized.length > 0) {
					setCustomDrafts(normalized)
					// 恢复出来的内容一定是「上次没保存」的修改，因此只提示、不写回快照
					setRestoredDraftNotice(true)
				}
			}
		}
		// 恢复尝试完成后才允许草稿落盘，避免挂载瞬间把空数组写回去覆盖旧草稿
		restoredRef.current = true
		api?.postMessage({ type: "thinking_command", command: "ready" })
	}, [])

	// ----- 监听扩展回推 -----
	useEffect(() => {
		const handler = (event: MessageEvent) => {
			const msg = event.data as PanelResponse
			if (!msg || typeof msg.command !== "string") return

			if (msg.command === "loadQuestions") {
				if (msg.success && msg.data) {
					setPayload(msg.data as QuestionsPayload)
					setAnswers({})
					setError("")
				} else {
					setError(msg.error ?? "无法加载思考题，请回到任务列表重新点击上传")
				}
				return
			}

			if (msg.command === "confirmAnswers") {
				// 扩展收到确认后先回一条 uploading 占位，避免学生误以为没反应
				if (msg.uploading) {
					setUploading(true)
					return
				}
				setSubmitting(false)
				setUploading(false)
				if (msg.success) {
					const data = msg.data as { revision?: number; metrics?: { ai_dependency?: number } } | undefined
					const revision = typeof data?.revision === "number" ? `（第 ${data.revision} 版）` : ""
					const aiDep =
						typeof data?.metrics?.ai_dependency === "number"
							? `｜AI 依赖度 ${Math.round(data.metrics.ai_dependency * 100)}%`
							: ""
					setResultText(`代码、日志与思考题答案已上传${revision}${aiDep}`)
					setDone(true)
					setTimeout(() => {
						getVsCodeApi()?.postMessage({ type: "thinking_command", command: "cancelThinkingQuestions" })
					}, 1500)
				} else {
					setError(msg.error || "上传失败，请稍后重试")
				}
			}
		}
		window.addEventListener("message", handler)
		return () => window.removeEventListener("message", handler)
	}, [])

	// ----- 草稿持久化：每次编辑 debounce 300ms 写 vscode.setState -----
	// 只写 customDrafts 并合并 getState() 里的其它字段，避免覆盖本面板别的状态；
	// 已保存列表不在持久化范围内（指令只要求草稿），原生 × 后需重新添加，属 §9.5 已接受边界。
	useEffect(() => {
		if (!restoredRef.current) return
		if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
		persistTimerRef.current = setTimeout(() => {
			const api = getVsCodeApi()
			const writeState = api?.setState
			if (!writeState) return
			const readState = api?.getState
			const prev = readState ? (readState.call(api) as Record<string, unknown> | undefined) : undefined
			writeState.call(api, { ...(prev ?? {}), customDrafts })
		}, DRAFT_PERSIST_DEBOUNCE_MS)
		return () => {
			if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
		}
	}, [customDrafts])

	// ----- 是否全部作答 -----
	const allAnswered = useMemo(() => {
		if (!payload) return false
		return payload.questions.every((q) => (answers[q.seq] ?? "").trim().length > 0)
	}, [payload, answers])

	const answeredCount = useMemo(() => {
		if (!payload) return 0
		return payload.questions.filter((q) => (answers[q.seq] ?? "").trim().length > 0).length
	}, [payload, answers])

	// ----- 自拟思考题：dirty 判定（设计 §9.4） -----
	// 有草稿 或 已保存列表与上次「保存」快照不同 → 关闭/提交前必须先问用户
	const customDirty = useMemo(() => {
		if (customDrafts.length > 0) return true
		if (customSaved.length !== customSavedSnapshot.length) return true
		return customSaved.some((item, index) => {
			const snapshot = customSavedSnapshot[index]
			return !snapshot || snapshot.seq !== item.seq || snapshot.question !== item.question || snapshot.answer !== item.answer
		})
	}, [customDrafts, customSaved, customSavedSnapshot])

	const customTotal = customSaved.length + customDrafts.length
	const customLimitReached = customTotal >= MAX_CUSTOM_QUESTIONS

	// 重复问题只提示不阻断（设计 §9.2）：与已保存自拟题、其它草稿、系统题都算重复
	const duplicateDraftIds = useMemo(() => {
		const normalize = (text: string) => text.trim().toLowerCase()
		const others = [...customSaved.map((item) => item.question), ...(payload?.questions.map((q) => q.question) ?? [])]
		const duplicated: Record<string, boolean> = {}
		customDrafts.forEach((draft) => {
			const normalized = normalize(draft.question)
			if (!normalized) return
			const sameAsOthers = others.some((text) => normalize(text) === normalized)
			const sameAsDraft = customDrafts.some((other) => other.id !== draft.id && normalize(other.question) === normalized)
			if (sameAsOthers || sameAsDraft) duplicated[draft.id] = true
		})
		return duplicated
	}, [customDrafts, customSaved, payload])

	const nextDraftId = () => "draft-" + Date.now() + "-" + (draftIdRef.current += 1)

	// 只读列表 → 编辑态：先放一张空卡（按钮同时从「＋ 添加思考题」变成「保存」）
	const startAdding = () => {
		if (customLimitReached) return
		setCustomEditingIndex(null)
		setCustomEditingSource(null)
		setCustomDrafts([{ id: nextDraftId(), question: "", answer: "" }])
		setCustomError("")
		setCustomFieldErrors({})
	}

	// 作答框右下角「＋」：原地追加下一张草稿卡
	const addDraft = () => {
		if (customLimitReached) return
		setCustomDrafts((prev) => [...prev, { id: nextDraftId(), question: "", answer: "" }])
	}

	const updateDraft = (index: number, patch: Partial<CustomQuestionDraft>) => {
		setCustomDrafts((prev) => prev.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)))
		// 用户一改就清掉上一次的校验错误，避免红字一直挂着
		setCustomError("")
	}

	// 放弃本次编辑：编辑已有条目时把它原位放回列表，新增时直接清空草稿
	const cancelEditing = () => {
		if (customEditingSource && customEditingIndex !== null) {
			const source = customEditingSource
			const insertAt = Math.min(customEditingIndex, customSaved.length)
			setCustomSaved((prev) => {
				const next = [...prev.slice(0, insertAt), source, ...prev.slice(insertAt)]
				return next.map((item, i) => ({ ...item, seq: i + 1 }))
			})
		}
		setCustomDrafts([])
		setCustomEditingIndex(null)
		setCustomEditingSource(null)
		setCustomError("")
		setCustomFieldErrors({})
		setRestoredDraftNotice(false)
		persistDraftsNow([])
	}

	const editSaved = (index: number) => {
		const target = customSaved[index]
		if (!target) return
		// 先把条目从只读列表挪进草稿，保存时再按原位置放回（避免编辑一条就跑到末尾）
		setCustomEditingIndex(index)
		setCustomEditingSource(target)
		setCustomSaved((prev) => prev.filter((_, i) => i !== index).map((item, i) => ({ ...item, seq: i + 1 })))
		setCustomDrafts([{ id: nextDraftId(), question: target.question, answer: target.answer }])
		setCustomError("")
		setCustomFieldErrors({})
	}

	const removeSaved = (index: number) => {
		// 删除后重排 seq（设计 §9.2）；snapshot 不跟着变，所以删除会被 dirty 识别
		setCustomSaved((prev) => prev.filter((_, i) => i !== index).map((item, i) => ({ ...item, seq: i + 1 })))
	}

	// 校验 + 保存：通过返回新列表（供弹窗「保存后继续」使用），不通过返回 null
	const saveCustom = (): CustomQuestionSaved[] | null => {
		const errors: Record<string, string> = {}
		customDrafts.forEach((draft) => {
			const question = draft.question.trim()
			if (!question) {
				errors[draft.id] = "问题不能为空"
			} else if (question.length > MAX_CUSTOM_QUESTION_LENGTH) {
				errors[draft.id] = "问题最多 " + MAX_CUSTOM_QUESTION_LENGTH + " 字"
			} else if (draft.answer.trim().length > MAX_ANSWER_LENGTH) {
				errors[draft.id] = "作答最多 " + MAX_ANSWER_LENGTH + " 字"
			}
		})
		setCustomFieldErrors(errors)
		if (Object.keys(errors).length > 0) {
			setCustomError(
				"自拟思考题校验未通过：问题必填且不超过 " + MAX_CUSTOM_QUESTION_LENGTH + " 字，作答不超过 " + MAX_ANSWER_LENGTH + " 字"
			)
			return null
		}
		const savedDrafts = customDrafts.map((draft) => ({ question: draft.question.trim(), answer: draft.answer.trim() }))
		// 编辑已有条目时原位置回插，新增则追加到末尾，最后统一重排 seq
		const insertAt = customEditingIndex === null ? customSaved.length : Math.min(customEditingIndex, customSaved.length)
		const merged = [
			...customSaved.slice(0, insertAt),
			...savedDrafts.map((draft) => ({ seq: 0, ...draft })),
			...customSaved.slice(insertAt),
		]
		const next = merged.map((item, index) => ({ seq: index + 1, question: item.question, answer: item.answer }))
		setCustomSaved(next)
		// 保存成功即与「上次保存快照」同步，dirty 归零
		setCustomSavedSnapshot(next)
		setCustomDrafts([])
		setCustomEditingIndex(null)
		setCustomEditingSource(null)
		setCustomFieldErrors({})
		setCustomError("")
		setRestoredDraftNotice(false)
		persistDraftsNow([])
		return next
	}

	const submitAnswers = (saved: CustomQuestionSaved[]) => {
		const api = getVsCodeApi()
		if (!api || !payload) return
		setSubmitting(true)
		setError("")
		api.postMessage({
			type: "thinking_command",
			command: "confirmAnswers",
			answers: payload.questions.map((q) => ({ seq: q.seq, answer: (answers[q.seq] ?? "").trim() })),
			// 自拟题按 seq 升序提交；编辑中的草稿不进入 payload（还没保存）
			customQuestions: saved
				.slice()
				.sort((a, b) => a.seq - b.seq)
				.map((item) => ({ question: item.question, answer: item.answer })),
		})
	}

	const closePanel = () => {
		getVsCodeApi()?.postMessage({ type: "thinking_command", command: "cancelThinkingQuestions" })
	}

	// 点编辑态的「保存」：校验通过回只读列表，不通过停在编辑态显示错误
	const onSaveCustom = () => {
		saveCustom()
	}

	const onConfirm = () => {
		if (!payload) return
		if (!allAnswered) {
			setError("请把每道题都答完再提交")
			return
		}
		if (!getVsCodeApi()) {
			setError("VS Code API 不可用")
			return
		}
		// 自拟题有未保存修改 → 先走同一个三选一弹窗，保存后再提交（设计 §9.4）
		if (customDirty) {
			setCloseDialogMode("submit")
			return
		}
		submitAnswers(customSaved)
	}

	const onCancel = () => {
		// 取消 = 关闭面板；有未保存修改时先确认（不用 window.confirm，用 VS Code 主题一致的 Modal）
		if (customDirty) {
			setCloseDialogMode("close")
			return
		}
		closePanel()
	}

	const handleDialogSave = () => {
		const saved = saveCustom()
		if (!saved) {
			// 校验没通过：关掉弹窗停在编辑态，让用户直接看到标红的字段
			setCloseDialogMode(null)
			return
		}
		const mode = closeDialogMode
		setCloseDialogMode(null)
		if (mode === "submit") submitAnswers(saved)
		else closePanel()
	}

	const handleDialogDiscard = () => {
		const mode = closeDialogMode
		// 放弃修改 = 丢弃草稿 + 已保存列表回滚到上次保存快照
		setCustomDrafts([])
		setCustomEditingIndex(null)
		setCustomEditingSource(null)
		setCustomFieldErrors({})
		setCustomError("")
		setRestoredDraftNotice(false)
		persistDraftsNow([])
		const restored = customSavedSnapshot.map((item) => ({ ...item }))
		setCustomSaved(restored)
		setCloseDialogMode(null)
		if (mode === "submit") submitAnswers(restored)
		else closePanel()
	}

	// ----- 成功态 -----
	if (done) {
		return (
			<div style={styles.container}>
				<div style={styles.doneCard}>
					<div style={styles.doneIcon}>✅</div>
					<h2 style={styles.doneTitle}>提交完成</h2>
					<p style={styles.doneText}>{resultText || "已提交至教学服务器"}，窗口即将自动关闭…</p>
				</div>
			</div>
		)
	}

	// ----- 载荷未到 -----
	if (!payload) {
		return (
			<div style={styles.container}>
				<h2 style={styles.title}>💭 提交前思考题</h2>
				<p style={styles.subtitle}>{error ? `❌ ${error}` : "正在准备题目与提交材料…"}</p>
			</div>
		)
	}

	// ----- 答题态 -----
	return (
		<div style={styles.container}>
			<h2 style={styles.title}>💭 提交前思考题</h2>
			<p style={styles.subtitle}>
				实验任务：<strong>{payload.assignmentTitle}</strong>（{payload.assignmentId}）
				<br />
				请先回答下面 {payload.questions.length}{" "}
				道题。点「确认提交」后，你的代码文件、行为日志与这些答案才会一并上传到教学服务器。
			</p>

			<div style={styles.chipRow}>
				<span style={styles.chip}>📄 代码文件 {payload.codeFiles.length} 个</span>
				<span style={styles.chip}>🧾 日志 {payload.logLineCount} 行</span>
				<span style={styles.chip}>▶️ 运行痕迹 {payload.runTraceCount} 条</span>
				<span style={styles.chip}>
					{payload.generatedBy === "llm"
						? "🧠 模型出题"
						: payload.generatedBy === "mixed"
							? "🧠+🧩 混合出题"
							: "🧩 通用题"}
				</span>
				{payload.llmProvider ? (
					<span style={styles.chip} title="出题使用的模型与 API Key 直接取自 Cline 设置，无需另外填写">
						🤖 {payload.llmProvider}
						{payload.llmModel ? ` · ${payload.llmModel}` : ""}
					</span>
				) : null}
				<span style={styles.chip}>
					已答 {answeredCount}/{payload.questions.length}
				</span>
				{payload.redactionHits ? <span style={styles.chip}>🔒 已打码 {payload.redactionHits} 处</span> : null}
				{payload.unsavedFiles && payload.unsavedFiles.length > 0 ? (
					<span style={styles.chip}>💾 未保存 {payload.unsavedFiles.length} 个（取编辑器内容）</span>
				) : null}
			</div>

			{payload.questionCountReason && <p style={styles.reasonLine}>题数说明：{payload.questionCountReason}</p>}

			{payload.questionWarning && <p style={styles.warnNotice}>⚠️ {payload.questionWarning}</p>}

			{payload.logPath === null && (
				<p style={styles.warnNotice}>⚠️ 没有找到行为日志文件，本次将只上传代码与答案（不影响提交）。</p>
			)}

			{payload.redactionHits ? (
				<p style={styles.reasonLine}>
					🔒 检测到 {payload.redactionHits} 处疑似密钥/口令，已在本地替换为 ***REDACTED***
					后再上传（原文不会离开你的电脑）。
				</p>
			) : null}

			{payload.unsavedFiles && payload.unsavedFiles.length > 0 ? (
				<p style={styles.reasonLine}>
					💾 以下文件还没保存到磁盘，本次提交使用编辑器里的当前内容：
					{payload.unsavedFiles.map((file) => ` ${file}`).join("、")}
				</p>
			) : null}

			{payload.questions.map((question) => {
				const value = answers[question.seq] ?? ""
				return (
					<div key={question.seq} style={styles.questionCard}>
						<div style={styles.questionHeader}>
							<span style={styles.seqBadge}>{question.seq}</span>
							<span style={styles.questionText}>{question.question}</span>
							{question.difficulty && (
								<span style={styles.difficultyBadge}>{DIFFICULTY_LABEL[question.difficulty]}</span>
							)}
						</div>
						{question.hint && <p style={styles.hint}>💡 {question.hint}</p>}
						<textarea
							maxLength={MAX_ANSWER_LENGTH}
							onChange={(e) => setAnswers((prev) => ({ ...prev, [question.seq]: e.target.value }))}
							placeholder="写下你的思路、遇到的问题和判断依据…"
							rows={4}
							style={styles.textarea}
							value={value}
						/>
						<div style={styles.charCount}>
							{value.length}/{MAX_ANSWER_LENGTH}
						</div>
					</div>
				)
			})}

			{/* ----- 自拟思考题区（设计 §9.1：放在系统题之后、同一滚动容器内） ----- */}
			<div style={styles.customSection}>
				<div style={styles.customHeader}>
					<div>
						<div style={styles.customTitle}>✍️ 自拟思考题</div>
						<div style={styles.customSubtitle}>可补充想弄懂的问题（选做），提交时与系统题答案一起上传。</div>
					</div>
					{customDrafts.length > 0 ? (
						<button onClick={onSaveCustom} style={{ ...styles.button, ...styles.primaryButton, ...styles.smallButton }}>
							保存
						</button>
					) : (
						<button
							disabled={customLimitReached}
							onClick={startAdding}
							style={{
								...styles.button,
								...styles.secondaryButton,
								...styles.smallButton,
								...(customLimitReached ? styles.disabledButton : {}),
							}}>
							＋ 添加思考题
						</button>
					)}
				</div>

				{payload.customQuestionHint ? <p style={styles.infoNotice}>💡 {payload.customQuestionHint}</p> : null}

				{restoredDraftNotice ? (
					<p style={styles.infoNotice}>🔄 已恢复上次未保存的草稿，确认无误后点「保存」。</p>
				) : null}

				{customLimitReached ? (
					<p style={styles.warnNotice}>⚠️ 已达到自拟思考题上限 {MAX_CUSTOM_QUESTIONS} 道，不能再添加或追加。</p>
				) : null}

				{customError ? <div style={styles.errorNotice}>❌ {customError}</div> : null}

				{/* 只读列表（view 态）：#seq 问题摘要 + [编辑] [删除] */}
				{customDrafts.length === 0 && customSaved.length > 0
					? customSaved.map((item, index) => (
							<div key={"saved-" + item.seq} style={styles.customRow}>
								<span style={styles.seqBadge}>{item.seq}</span>
								<span style={styles.customRowText} title={item.question}>
									{item.question}
								</span>
								<button onClick={() => editSaved(index)} style={styles.linkButton}>
									编辑
								</button>
								<button onClick={() => removeSaved(index)} style={styles.linkButton}>
									删除
								</button>
							</div>
						))
					: null}

				{customDrafts.length === 0 && customSaved.length === 0 ? (
					<p style={styles.reasonLine}>还没有自拟思考题。点右上角「＋ 添加思考题」补充，或直接提交。</p>
				) : null}

				{/* 编辑态（editing）：每张草稿卡是一个待保存条目 */}
				{customDrafts.map((draft, index) => (
					<div key={draft.id} style={styles.customDraftCard}>
						<div style={styles.customDraftHeader}>
							<span style={styles.customDraftTitle}>自拟思考题 {index + 1}</span>
							<button onClick={cancelEditing} style={styles.linkButton}>
								取消编辑
							</button>
						</div>
						<textarea
							maxLength={MAX_CUSTOM_QUESTION_LENGTH}
							onChange={(e) => updateDraft(index, { question: e.target.value })}
							placeholder="写下你想弄懂的问题（必填）…"
							rows={2}
							style={styles.textarea}
							value={draft.question}
						/>
						<div style={styles.charCount}>
							{draft.question.length}/{MAX_CUSTOM_QUESTION_LENGTH}
						</div>
						{duplicateDraftIds[draft.id] ? (
							<p style={styles.hint}>⚠️ 与已有思考题内容重复，建议改写（重复不阻断保存）。</p>
						) : null}
						{customFieldErrors[draft.id] ? <p style={styles.fieldError}>❌ {customFieldErrors[draft.id]}</p> : null}
						<div style={styles.customAnswerBox}>
							<textarea
								maxLength={MAX_ANSWER_LENGTH}
								onChange={(e) => updateDraft(index, { answer: e.target.value })}
								placeholder="你的作答（可留空，教师端会显示「（未作答）」）"
								rows={4}
								style={styles.textarea}
								value={draft.answer}
							/>
							<div style={styles.customAnswerFooter}>
								<span style={styles.charCount}>
									{draft.answer.length}/{MAX_ANSWER_LENGTH}
								</span>
								<button
									disabled={customLimitReached}
									onClick={addDraft}
									style={{
										...styles.button,
										...styles.secondaryButton,
										...styles.smallButton,
										...(customLimitReached ? styles.disabledButton : {}),
									}}
									title={customLimitReached ? "最多 " + MAX_CUSTOM_QUESTIONS + " 道自拟题" : "追加一道自拟题"}>
									＋
								</button>
							</div>
						</div>
					</div>
				))}
			</div>

			{error && <div style={styles.errorNotice}>❌ {error}</div>}

			{/* 未保存提醒（设计 §9.4）：自定义 Modal，不用 window.confirm；复用 ResponsiveModal 保证 VS Code 主题一致 */}
			<ResponsiveModal maxWidth={420} onClose={() => setCloseDialogMode(null)} visible={closeDialogMode !== null}>
				<div style={styles.dialogTitle}>有未保存的自拟思考题</div>
				<p style={styles.dialogText}>
					{closeDialogMode === "submit"
						? "自拟思考题还有未保存的修改。保存后会继续提交，放弃修改则直接提交。"
						: "自拟思考题还有未保存的修改。关闭面板前要先保存吗？"}
				</p>
				<div style={styles.dialogActions}>
					<button onClick={handleDialogSave} style={{ ...styles.button, ...styles.primaryButton, width: "100%" }}>
						保存并关闭
					</button>
					<button onClick={handleDialogDiscard} style={{ ...styles.button, ...styles.secondaryButton, width: "100%" }}>
						放弃修改并关闭
					</button>
					<button
						onClick={() => setCloseDialogMode(null)}
						style={{ ...styles.button, ...styles.secondaryButton, width: "100%" }}>
						取消
					</button>
				</div>
			</ResponsiveModal>

			<div style={styles.buttonRow}>
				<button disabled={submitting} onClick={onCancel} style={{ ...styles.button, ...styles.secondaryButton }}>
					取消
				</button>
				<button
					disabled={submitting || !allAnswered}
					onClick={onConfirm}
					style={{
						...styles.button,
						...styles.primaryButton,
						...(submitting || !allAnswered ? styles.disabledButton : {}),
					}}>
					{submitting ? (uploading ? "上传中..." : "提交中...") : "确认提交"}
				</button>
			</div>
		</div>
	)
}

// ============================================================================
//  样式（与 FeedbackForm 保持一致：内联 + VS Code 主题变量）
// ============================================================================

const styles: Record<string, React.CSSProperties> = {
	container: {
		padding: "28px 32px",
		maxWidth: 860,
		margin: "0 auto",
		color: "var(--vscode-foreground)",
		fontSize: 13,
	},
	title: { margin: "0 0 8px 0", fontSize: 20, fontWeight: 700 },
	subtitle: {
		margin: "0 0 16px 0",
		fontSize: 12,
		color: "var(--vscode-descriptionForeground)",
		lineHeight: 1.7,
	},
	chipRow: { display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 18 },
	reasonLine: {
		margin: "0 0 12px 0",
		fontSize: 11,
		color: "var(--vscode-descriptionForeground)",
	},
	chip: {
		padding: "3px 10px",
		borderRadius: 12,
		fontSize: 11,
		background: "var(--vscode-badge-background)",
		color: "var(--vscode-badge-foreground)",
	},
	questionCard: {
		border: "1px solid var(--vscode-panel-border)",
		borderRadius: 6,
		padding: "14px 16px",
		marginBottom: 14,
		background: "var(--vscode-editorWidget-background)",
	},
	questionHeader: { display: "flex", alignItems: "flex-start", gap: 10, marginBottom: 8 },
	seqBadge: {
		flexShrink: 0,
		width: 22,
		height: 22,
		borderRadius: 11,
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		fontSize: 12,
		fontWeight: 700,
		background: "var(--vscode-button-background)",
		color: "var(--vscode-button-foreground)",
	},
	questionText: { flex: 1, fontWeight: 600, lineHeight: 1.7 },
	difficultyBadge: {
		flexShrink: 0,
		padding: "1px 8px",
		borderRadius: 10,
		fontSize: 11,
		border: "1px solid var(--vscode-panel-border)",
		color: "var(--vscode-descriptionForeground)",
	},
	hint: { margin: "0 0 8px 32px", fontSize: 11, color: "var(--vscode-descriptionForeground)" },
	textarea: {
		width: "100%",
		padding: "10px 12px",
		borderRadius: 4,
		border: "1px solid var(--vscode-input-border, transparent)",
		background: "var(--vscode-input-background)",
		color: "var(--vscode-input-foreground)",
		fontSize: 13,
		fontFamily: "inherit",
		lineHeight: 1.6,
		resize: "vertical",
		boxSizing: "border-box",
	},
	charCount: {
		marginTop: 4,
		textAlign: "right",
		fontSize: 11,
		color: "var(--vscode-descriptionForeground)",
	},
	warnNotice: {
		margin: "0 0 14px 0",
		padding: "8px 12px",
		borderRadius: 4,
		fontSize: 12,
		background: "var(--vscode-inputValidation-warningBackground)",
		border: "1px solid var(--vscode-inputValidation-warningBorder)",
	},
	errorNotice: {
		margin: "10px 0",
		padding: "8px 12px",
		borderRadius: 4,
		fontSize: 12,
		background: "var(--vscode-inputValidation-errorBackground)",
		border: "1px solid var(--vscode-inputValidation-errorBorder)",
	},
	buttonRow: { display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 20 },
	button: {
		padding: "8px 18px",
		border: "none",
		borderRadius: 4,
		fontSize: 13,
		fontWeight: 600,
		cursor: "pointer",
	},
	primaryButton: {
		background: "var(--vscode-button-background)",
		color: "var(--vscode-button-foreground)",
	},
	secondaryButton: {
		background: "var(--vscode-button-secondaryBackground)",
		color: "var(--vscode-button-secondaryForeground)",
	},
	disabledButton: { opacity: 0.5, cursor: "not-allowed" },
	customSection: { marginTop: 8, paddingTop: 16, borderTop: "1px solid var(--vscode-panel-border)" },
	customHeader: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, marginBottom: 12 },
	customTitle: { fontSize: 15, fontWeight: 700, marginBottom: 4 },
	customSubtitle: { fontSize: 11, color: "var(--vscode-descriptionForeground)", lineHeight: 1.7 },
	smallButton: { padding: "6px 12px", fontSize: 12 },
	customRow: {
		display: "flex",
		alignItems: "center",
		gap: 10,
		padding: "8px 10px",
		marginBottom: 8,
		borderRadius: 4,
		border: "1px solid var(--vscode-panel-border)",
		background: "var(--vscode-editorWidget-background)",
	},
	customRowText: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.7 },
	linkButton: {
		flexShrink: 0,
		padding: "2px 4px",
		border: "none",
		background: "transparent",
		color: "var(--vscode-textLink-foreground)",
		cursor: "pointer",
		fontSize: 12,
	},
	customDraftCard: {
		marginBottom: 14,
		padding: "14px 16px",
		borderRadius: 6,
		border: "1px solid var(--vscode-focusBorder, var(--vscode-panel-border))",
		background: "var(--vscode-editorWidget-background)",
	},
	customDraftHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 },
	customDraftTitle: { fontWeight: 600 },
	customAnswerBox: { marginTop: 10 },
	customAnswerFooter: { display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 4 },
	infoNotice: {
		margin: "0 0 12px 0",
		padding: "8px 12px",
		borderRadius: 4,
		fontSize: 12,
		background: "var(--vscode-editorInfo-background, var(--vscode-textBlockQuote-background))",
		border: "1px solid var(--vscode-editorInfo-border, transparent)",
	},
	fieldError: { margin: "6px 0 0 0", fontSize: 11, color: "var(--vscode-errorForeground)" },
	dialogTitle: { fontSize: 14, fontWeight: 700, marginBottom: 8 },
	dialogText: { margin: "0 0 14px 0", fontSize: 12, color: "var(--vscode-descriptionForeground)", lineHeight: 1.7 },
	dialogActions: { display: "flex", flexDirection: "column", gap: 8 },

	doneCard: {
		maxWidth: 560,
		margin: "60px auto",
		padding: "32px",
		borderRadius: 8,
		textAlign: "center",
		border: "1px solid var(--vscode-panel-border)",
		background: "var(--vscode-editorWidget-background)",
	},
	doneIcon: { fontSize: 44, marginBottom: 12 },
	doneTitle: { margin: "0 0 10px 0", fontSize: 18, fontWeight: 700 },
	doneText: { margin: 0, fontSize: 13, color: "var(--vscode-descriptionForeground)", lineHeight: 1.7 },
}

export default ThinkingQuestionsForm
