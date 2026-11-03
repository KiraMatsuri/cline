import { setTimeout as setTimeoutPromise } from "node:timers/promises"
import { ApiHandler, ApiProviderInfo, buildApiHandler } from "@core/api"
import { ApiStream } from "@core/api/transform/stream"
import { AssistantMessageContent, parseAssistantMessageV2, ToolUse } from "@core/assistant-message"
import { normalizeAssistantDialect } from "@core/assistant-message/dialectNormalize"
import { ContextManager } from "@core/context/context-management/ContextManager"
import { checkContextWindowExceededError } from "@core/context/context-management/context-error-handling"
import { getContextWindowInfo } from "@core/context/context-management/context-window-utils"
import { EnvironmentContextTracker } from "@core/context/context-tracking/EnvironmentContextTracker"
import { FileContextTracker } from "@core/context/context-tracking/FileContextTracker"
import { ModelContextTracker } from "@core/context/context-tracking/ModelContextTracker"
import {
	getGlobalClineRules,
	getLocalClineRules,
	refreshClineRulesToggles,
} from "@core/context/instructions/user-instructions/cline-rules"
import {
	getLocalAgentsRules,
	getLocalCursorRules,
	getLocalWindsurfRules,
	refreshExternalRulesToggles,
} from "@core/context/instructions/user-instructions/external-rules"
import { sendPartialMessageEvent } from "@core/controller/ui/subscribeToPartialMessage"
import { getHooksEnabledSafe } from "@core/hooks/hooks-utils"
import { executePreCompactHookWithCleanup, HookCancellationError, HookExecution } from "@core/hooks/precompact-executor"
import { ClineIgnoreController } from "@core/ignore/ClineIgnoreController"
import { parseMentions } from "@core/mentions"
import { CommandPermissionController } from "@core/permissions"
import { summarizeTask } from "@core/prompts/contextManagement"
import { formatResponse } from "@core/prompts/responses"
import { parseSlashCommands } from "@core/slash-commands"
import {
	ensureRulesDirectoryExists,
	ensureTaskDirectoryExists,
	GlobalFileNames,
	getSavedApiConversationHistory,
	getSavedClineMessages,
} from "@core/storage/disk"
import { releaseTaskLock } from "@core/task/TaskLockUtils"
import { isMultiRootEnabled } from "@core/workspace/multi-root-utils"
import { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import { buildCheckpointManager, shouldUseMultiRoot } from "@integrations/checkpoints/factory"
import { ensureCheckpointInitialized } from "@integrations/checkpoints/initializer"
import { ICheckpointManager } from "@integrations/checkpoints/types"
import { DiffViewProvider } from "@integrations/editor/DiffViewProvider"
import { formatContentBlockToMarkdown } from "@integrations/misc/export-markdown"
import { processFilesIntoText } from "@integrations/misc/extract-text"
import { showSystemNotification } from "@integrations/notifications"
import { ITerminalManager } from "@integrations/terminal/types"
import { BrowserSession } from "@services/browser/BrowserSession"
import { UrlContentFetcher } from "@services/browser/UrlContentFetcher"
import { featureFlagsService } from "@services/feature-flags"
import { listFiles } from "@services/glob/list-files"
import { McpHub } from "@services/mcp/McpHub"
import { ApiConfiguration } from "@shared/api"
import { findLast, findLastIndex } from "@shared/array"
import { combineApiRequests } from "@shared/combineApiRequests"
import { combineCommandSequences } from "@shared/combineCommandSequences"
import { ClineApiReqCancelReason, ClineApiReqInfo, ClineAsk, ClineMessage, ClineSay } from "@shared/ExtensionMessage"
import { HistoryItem } from "@shared/HistoryItem"
import { DEFAULT_LANGUAGE_SETTINGS, getLanguageKey, LanguageDisplay } from "@shared/Languages"
import { USER_CONTENT_TAGS } from "@shared/messages/constants"
import { convertClineMessageToProto } from "@shared/proto-conversions/cline-message"
import { ClineDefaultTool, READ_ONLY_TOOLS } from "@shared/tools"
import { ClineAskResponse } from "@shared/WebviewMessage"
import { isClaude4PlusModelFamily, isGPT5ModelFamily, isLocalModel, isNextGenModelFamily } from "@utils/model-utils"
import { arePathsEqual, getDesktopDir } from "@utils/path"
import { filterExistingFiles } from "@utils/tabFiltering"
import cloneDeep from "clone-deep"
import Mutex from "p-mutex"
import pWaitFor from "p-wait-for"
import * as fs from "fs"
import * as path from "path"
import { ulid } from "ulid"
import type { SystemPromptContext } from "@/core/prompts/system-prompt"
import { getSystemPrompt } from "@/core/prompts/system-prompt"
import { appendEphemeralIntervention } from "@/core/task/student-analytics/ephemeralIntervention"
import { nextHasDeliveredKeyCode } from "@/core/task/student-analytics/keyCodeDelivery"
import { refineStudentCategory } from "@/core/task/student-analytics/RequestIntentRefiner"
import {
	buildConceptModeConstraint,
	buildDemandComplianceConstraint,
	buildDemandRefusalConstraint,
	DEMAND_COMPLIANCE_ASK_TEXT,
	detectConceptModeViolation,
} from "@/core/teaching/conceptModeConstraint"
import { LLMWikiService } from "@/core/teaching/LLMWikiService"
import { isWikiServerConnected } from "@/core/teaching/WikiMcpRegistrar"
import { buildWikiSystemPrompt } from "@/core/teaching/wikiPrompt"
import { logPersistEnabled, resolveSessionContext } from "@/core/teaching/TeachingSessionMode"
import { readExperimentAttachments, readExperimentGuide, readExperimentTemplate } from "@/core/teaching/ExperimentWorkspace"
import { activeExperimentPath } from "@/core/teaching/ExperimentSession"
import {
	assembleTeachingContext,
	experimentPseudoCodePromptSection,
	experimentReferenceConstraintSection,
	freeModeReleasePromptSection,
	type TeachingContextResult,
} from "@/core/teaching/TeachingContext"
import { detectReferenceLeak } from "@/core/teaching/referenceLeakGuard"
import { formatReferenceMaterial, readReferenceCache } from "@/core/teaching/referenceCodeCache"
import { classifyAssistantTurn, classifyStudentMessage } from "@/core/teaching/behavior/behaviorClassify"
import {
	attachDemandCount,
	bumpDemandCounter,
	loadDemandCounter,
	saveDemandCounter,
	shouldOfferPseudo,
	shouldReleaseFullCode,
	shouldRunIntervention,
	type SessionContext,
} from "@/core/teaching/TeachingSessionMode"
import { HostProvider } from "@/hosts/host-provider"
import { FileEditProvider } from "@/integrations/editor/FileEditProvider"
import {
	CommandExecutor,
	CommandExecutorCallbacks,
	FullCommandExecutorConfig,
	StandaloneTerminalManager,
} from "@/integrations/terminal"
import { ClineError, ClineErrorType, ErrorService } from "@/services/error"
import { telemetryService } from "@/services/telemetry"
import { dropUnclosedInterventionCopy, extractInterventionCopy } from "@/shared/markdown/interventionCopy"
import { stripLeakedToolCallMarkup } from "@/shared/markdown/toolCallMarkup"
import {
	ClineAssistantContent,
	ClineContent,
	ClineImageContentBlock,
	ClineMessageModelInfo,
	ClineStorageMessage,
	ClineTextContentBlock,
	ClineToolResponseContent,
	ClineUserContent,
} from "@/shared/messages"
import { ApiFormat } from "@/shared/proto/cline/models"
import { ShowMessageType } from "@/shared/proto/index.host"
import { Logger } from "@/shared/services/Logger"
import { isClineCliInstalled, isCliSubagentContext } from "@/utils/cli-detector"
import { RuleContextBuilder } from "../context/instructions/user-instructions/RuleContextBuilder"
import { ensureLocalClineDirExists } from "../context/instructions/user-instructions/rule-helpers"
import { discoverSkills, getAvailableSkills } from "../context/instructions/user-instructions/skills"
import { refreshWorkflowToggles } from "../context/instructions/user-instructions/workflows"
import { Controller } from "../controller"
import { executeHook } from "../hooks/hook-executor"
import { StateManager } from "../storage/StateManager"
import { FocusChainManager } from "./focus-chain"
import { MessageStateHandler } from "./message-state"
import { StreamResponseHandler } from "./StreamResponseHandler"
import {
	AdoptionTracker,
	BehaviorMonitor,
	type BehaviorRuleId,
	CodeEditTracker,
	contentAnalyzer,
	type InterventionSeverity,
	type InterventionStyle,
	type StudentInteractionLog,
	StudentLogPersister,
	type SuggestionType,
	TeachingInterventionManager,
	taskClassifier,
} from "./student-analytics"
import { isAffirmation } from "./student-analytics/inabilityDetect"
import { buildInterventionAccountKey } from "./student-analytics/interventionAccounting"
import {
	type InterventionCopyEvent,
	resolveInterventionCopyForDisplay,
} from "./student-analytics/interventionDisplay"
import { decideHintLifetime } from "./student-analytics/interventionHintLifetime"
import { planInterventionTurn } from "./student-analytics/interventionTurnPlan"
import { dependencyWeightForQueryType, toQueryType } from "./student-analytics/queryType"
import type { InterventionDecision } from "./student-analytics/TeachingInterventionManager"
import { TaskState } from "./TaskState"
import { ToolExecutor } from "./ToolExecutor"
import { detectAvailableCliTools, extractProviderDomainFromUrl, updateApiReqMsg } from "./utils"
import { buildUserFeedbackContent } from "./utils/buildUserFeedbackContent"

export type ToolResponse = ClineToolResponseContent

/** 【P5/T19】一次干预注入最多顺延重投 2 次（送达或超限即清空）—— 见回合入口的送达保护 */
const INTERVENTION_REDELIVERY_LIMIT = 2

type TaskParams = {
	controller: Controller
	mcpHub: McpHub
	updateTaskHistory: (historyItem: HistoryItem) => Promise<HistoryItem[]>
	postStateToWebview: () => Promise<void>
	reinitExistingTaskFromId: (taskId: string) => Promise<void>
	cancelTask: () => Promise<void>
	shellIntegrationTimeout: number
	terminalReuseEnabled: boolean
	terminalOutputLineLimit: number
	subagentTerminalOutputLineLimit: number
	defaultTerminalProfile: string
	vscodeTerminalExecutionMode: "vscodeTerminal" | "backgroundExec"
	cwd: string
	stateManager: StateManager
	workspaceManager?: WorkspaceRootManager
	task?: string
	images?: string[]
	files?: string[]
	historyItem?: HistoryItem
	taskId: string
	taskLockAcquired: boolean
}

export class Task {
	// Core task variables
	readonly taskId: string
	readonly ulid: string
	private taskIsFavorited?: boolean
	private cwd: string
	private taskInitializationStartTime: number

	taskState: TaskState

	// ONE mutex for ALL state modifications to prevent race conditions
	private stateMutex = new Mutex()

	/**
	 * Execute function with exclusive lock on all task state
	 * Use this for ANY state modification to prevent races
	 */
	private async withStateLock<T>(fn: () => T | Promise<T>): Promise<T> {
		return await this.stateMutex.withLock(fn)
	}

	/**
	 * Atomically set active hook execution with mutex protection
	 * Prevents TOCTOU races when setting hook execution state
	 * PUBLIC: Exposed for ToolExecutor to use
	 */
	public async setActiveHookExecution(hookExecution: NonNullable<typeof this.taskState.activeHookExecution>): Promise<void> {
		await this.withStateLock(() => {
			this.taskState.activeHookExecution = hookExecution
		})
	}

	/**
	 * Atomically clear active hook execution with mutex protection
	 * Prevents TOCTOU races when clearing hook execution state
	 * PUBLIC: Exposed for ToolExecutor to use
	 */
	public async clearActiveHookExecution(): Promise<void> {
		await this.withStateLock(() => {
			this.taskState.activeHookExecution = undefined
		})
	}

	/**
	 * Atomically read active hook execution state with mutex protection
	 * Returns a snapshot of the current state to prevent TOCTOU races
	 * PUBLIC: Exposed for ToolExecutor to use
	 */
	public async getActiveHookExecution(): Promise<typeof this.taskState.activeHookExecution> {
		return await this.withStateLock(() => {
			return this.taskState.activeHookExecution
		})
	}

	// Core dependencies
	private controller: Controller
	private mcpHub: McpHub

	// Service handlers
	api: ApiHandler
	terminalManager: ITerminalManager
	private urlContentFetcher: UrlContentFetcher
	browserSession: BrowserSession
	contextManager: ContextManager
	private diffViewProvider: DiffViewProvider
	public checkpointManager?: ICheckpointManager
	private initialCheckpointCommitPromise?: Promise<string | undefined>
	private clineIgnoreController: ClineIgnoreController
	private commandPermissionController: CommandPermissionController
	private toolExecutor: ToolExecutor
	/**
	 * Whether the task is using native tool calls.
	 * This is used to determine how we would format response.
	 * Example: We don't add noToolsUsed response when native tool call is used
	 * because of the expected format from the tool calls is different.
	 */
	private useNativeToolCalls: boolean = false
	private streamHandler: StreamResponseHandler

	private terminalExecutionMode: "vscodeTerminal" | "backgroundExec"

	// Metadata tracking
	private fileContextTracker: FileContextTracker
	private modelContextTracker: ModelContextTracker
	private environmentContextTracker: EnvironmentContextTracker

	// Focus Chain
	private FocusChainManager?: FocusChainManager

	// Callbacks
	private updateTaskHistory: (historyItem: HistoryItem) => Promise<HistoryItem[]>
	private postStateToWebview: () => Promise<void>
	private reinitExistingTaskFromId: (taskId: string) => Promise<void>
	private cancelTask: () => Promise<void>

	// Cache service
	private stateManager: StateManager

	// Message and conversation state
	messageStateHandler: MessageStateHandler

	// Workspace manager
	workspaceManager?: WorkspaceRootManager

	// Task Locking (Sqlite)
	private taskLockAcquired: boolean

	// Command executor for running shell commands (extracted from executeCommandTool)
	private commandExecutor!: CommandExecutor

	constructor(params: TaskParams) {
		const {
			controller,
			mcpHub,
			updateTaskHistory,
			postStateToWebview,
			reinitExistingTaskFromId,
			cancelTask,
			shellIntegrationTimeout,
			terminalReuseEnabled,
			terminalOutputLineLimit,
			subagentTerminalOutputLineLimit,
			defaultTerminalProfile,
			vscodeTerminalExecutionMode,
			cwd,
			stateManager,
			workspaceManager,
			task,
			images,
			files,
			historyItem,
			taskId,
			taskLockAcquired,
		} = params

		this.taskInitializationStartTime = performance.now()
		this.taskState = new TaskState()
		this.controller = controller
		this.mcpHub = mcpHub
		this.updateTaskHistory = updateTaskHistory
		this.postStateToWebview = postStateToWebview
		this.reinitExistingTaskFromId = reinitExistingTaskFromId
		this.cancelTask = cancelTask
		this.clineIgnoreController = new ClineIgnoreController(cwd)
		this.commandPermissionController = new CommandPermissionController()
		this.taskLockAcquired = taskLockAcquired
		// Determine terminal execution mode and create appropriate terminal manager
		this.terminalExecutionMode = vscodeTerminalExecutionMode || "vscodeTerminal"

		// When backgroundExec mode is selected, use StandaloneTerminalManager for hidden execution
		// Otherwise, use the HostProvider's terminal manager (VSCode terminal in VSCode, standalone in CLI)
		if (this.terminalExecutionMode === "backgroundExec") {
			// Import StandaloneTerminalManager for background execution
			this.terminalManager = new StandaloneTerminalManager()
			Logger.info(`[Task ${taskId}] Using StandaloneTerminalManager for backgroundExec mode`)
		} else {
			// Use the host-provided terminal manager (VSCode terminal in VSCode environment)
			this.terminalManager = HostProvider.get().createTerminalManager()
			Logger.info(`[Task ${taskId}] Using HostProvider terminal manager for vscodeTerminal mode`)
		}
		this.terminalManager.setShellIntegrationTimeout(shellIntegrationTimeout)
		this.terminalManager.setTerminalReuseEnabled(terminalReuseEnabled ?? true)
		this.terminalManager.setTerminalOutputLineLimit(terminalOutputLineLimit)
		this.terminalManager.setSubagentTerminalOutputLineLimit(subagentTerminalOutputLineLimit)
		this.terminalManager.setDefaultTerminalProfile(defaultTerminalProfile)

		this.urlContentFetcher = new UrlContentFetcher(controller.context)
		this.browserSession = new BrowserSession(stateManager)
		this.contextManager = new ContextManager()
		this.streamHandler = new StreamResponseHandler()
		this.cwd = cwd
		this.stateManager = stateManager
		this.workspaceManager = workspaceManager

		// DiffViewProvider opens Diff Editor during edits while FileEditProvider performs
		// edits in the background without stealing user's editor's focus.
		const backgroundEditEnabled = this.stateManager.getGlobalSettingsKey("backgroundEditEnabled")
		this.diffViewProvider = backgroundEditEnabled ? new FileEditProvider() : HostProvider.get().createDiffViewProvider()

		// Set up MCP notification callback for real-time notifications
		this.mcpHub.setNotificationCallback(async (serverName: string, _level: string, message: string) => {
			// Display notification in chat immediately
			await this.say("mcp_notification", `[${serverName}] ${message}`)
		})

		this.taskId = taskId

		// Initialize taskId first
		if (historyItem) {
			this.ulid = historyItem.ulid ?? ulid()
			this.taskIsFavorited = historyItem.isFavorited
			this.taskState.conversationHistoryDeletedRange = historyItem.conversationHistoryDeletedRange
			if (historyItem.checkpointManagerErrorMessage) {
				this.taskState.checkpointManagerErrorMessage = historyItem.checkpointManagerErrorMessage
			}
		} else if (task || images || files) {
			this.ulid = ulid()
		} else {
			throw new Error("Either historyItem or task/images must be provided")
		}

		this.messageStateHandler = new MessageStateHandler({
			taskId: this.taskId,
			ulid: this.ulid,
			taskState: this.taskState,
			taskIsFavorited: this.taskIsFavorited,
			updateTaskHistory: this.updateTaskHistory,
		})

		// Initialize context trackers
		this.fileContextTracker = new FileContextTracker(controller, this.taskId)
		this.modelContextTracker = new ModelContextTracker(this.taskId)
		this.environmentContextTracker = new EnvironmentContextTracker(this.taskId)

		// Initialize focus chain manager only if enabled
		// 【教学 v2.13】学生端强制关闭（含 task_progress 清单、838 字符/轮的提醒）——
		// 只改默认值兜不住历史状态里存过的 enabled:true，故就地强制覆盖。
		const focusChainSettings = {
			...this.stateManager.getGlobalSettingsKey("focusChainSettings"),
			enabled: false,
		}
		if (focusChainSettings.enabled) {
			this.FocusChainManager = new FocusChainManager({
				taskId: this.taskId,
				taskState: this.taskState,
				mode: this.stateManager.getGlobalSettingsKey("mode"),
				stateManager: this.stateManager,
				postStateToWebview: this.postStateToWebview,
				say: this.say.bind(this),
				focusChainSettings: focusChainSettings,
			})
		}

		// Check for multiroot workspace and warn about checkpoints
		const isMultiRootWorkspace = this.workspaceManager && this.workspaceManager.getRoots().length > 1
		const checkpointsEnabled = this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting")

		if (isMultiRootWorkspace && checkpointsEnabled) {
			// Set checkpoint manager error message to display warning in TaskHeader
			this.taskState.checkpointManagerErrorMessage = "Checkpoints are not currently supported in multi-root workspaces."
		}

		// Initialize checkpoint manager based on workspace configuration
		if (!isMultiRootWorkspace) {
			try {
				this.checkpointManager = buildCheckpointManager({
					taskId: this.taskId,
					messageStateHandler: this.messageStateHandler,
					fileContextTracker: this.fileContextTracker,
					diffViewProvider: this.diffViewProvider,
					taskState: this.taskState,
					workspaceManager: this.workspaceManager,
					updateTaskHistory: this.updateTaskHistory,
					say: this.say.bind(this),
					cancelTask: this.cancelTask,
					postStateToWebview: this.postStateToWebview,
					initialConversationHistoryDeletedRange: this.taskState.conversationHistoryDeletedRange,
					initialCheckpointManagerErrorMessage: this.taskState.checkpointManagerErrorMessage,
					stateManager: this.stateManager,
				})

				// If multi-root, kick off non-blocking initialization
				// Unreachable for now, leaving in for future multi-root checkpoint support
				if (
					shouldUseMultiRoot({
						workspaceManager: this.workspaceManager,
						enableCheckpoints: this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting"),
						stateManager: this.stateManager,
					})
				) {
					this.checkpointManager.initialize?.().catch((error: Error) => {
						Logger.error("Failed to initialize multi-root checkpoint manager:", error)
						this.taskState.checkpointManagerErrorMessage = error?.message || String(error)
					})
				}
			} catch (error) {
				Logger.error("Failed to initialize checkpoint manager:", error)
				if (this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting")) {
					const errorMessage = error instanceof Error ? error.message : "Unknown error"
					HostProvider.window.showMessage({
						type: ShowMessageType.ERROR,
						message: `Failed to initialize checkpoint manager: ${errorMessage}`,
					})
				}
			}
		}

		// Prepare effective API configuration
		const apiConfiguration = this.stateManager.getApiConfiguration()
		const effectiveApiConfiguration: ApiConfiguration = {
			...apiConfiguration,
			ulid: this.ulid,
			onRetryAttempt: async (attempt: number, maxRetries: number, delay: number, error: any) => {
				const clineMessages = this.messageStateHandler.getClineMessages()
				const lastApiReqStartedIndex = findLastIndex(clineMessages, (m) => m.say === "api_req_started")
				if (lastApiReqStartedIndex !== -1) {
					try {
						const currentApiReqInfo: ClineApiReqInfo = JSON.parse(clineMessages[lastApiReqStartedIndex].text || "{}")
						currentApiReqInfo.retryStatus = {
							attempt: attempt, // attempt is already 1-indexed from retry.ts
							maxAttempts: maxRetries, // total attempts
							delaySec: Math.round(delay / 1000),
							errorSnippet: error?.message ? `${String(error.message).substring(0, 50)}...` : undefined,
						}
						// Clear previous cancelReason and streamingFailedMessage if we are retrying
						delete currentApiReqInfo.cancelReason
						delete currentApiReqInfo.streamingFailedMessage
						await this.messageStateHandler.updateClineMessage(lastApiReqStartedIndex, {
							text: JSON.stringify(currentApiReqInfo),
						})

						// Post the updated state to the webview so the UI reflects the retry attempt
						await this.postStateToWebview().catch((e) =>
							Logger.error("Error posting state to webview in onRetryAttempt:", e),
						)
					} catch (e) {
						Logger.error(`[Task ${this.taskId}] Error updating api_req_started with retryStatus:`, e)
					}
				}
			},
		}
		const mode = this.stateManager.getGlobalSettingsKey("mode")
		const currentProvider = mode === "plan" ? apiConfiguration.planModeApiProvider : apiConfiguration.actModeApiProvider

		const openaiReasoningEffort = this.stateManager.getGlobalSettingsKey("openaiReasoningEffort")
		if (currentProvider === "openai" || currentProvider === "openai-native" || currentProvider === "sapaicore") {
			if (mode === "plan") {
				effectiveApiConfiguration.planModeReasoningEffort = openaiReasoningEffort
			} else {
				effectiveApiConfiguration.actModeReasoningEffort = openaiReasoningEffort
			}
		}

		// Now that ulid is initialized, we can build the API handler
		this.api = buildApiHandler(effectiveApiConfiguration, mode)

		// Set ulid on browserSession for telemetry tracking
		this.browserSession.setUlid(this.ulid)

		// Note: Task initialization (startTask/resumeTaskFromHistory) is now called
		// from Controller.initTask() AFTER the task instance is fully assigned.
		// This prevents race conditions where hooks run before controller.task is ready.

		// Set up focus chain file watcher (async, runs in background) only if focus chain is enabled
		if (this.FocusChainManager) {
			this.FocusChainManager.setupFocusChainFileWatcher().catch((error) => {
				Logger.error(`[Task ${this.taskId}] Failed to setup focus chain file watcher:`, error)
			})
		}

		// initialize telemetry

		// Extract domain of the provider endpoint if using OpenAI Compatible provider
		let openAiCompatibleDomain: string | undefined
		if (currentProvider === "openai" && apiConfiguration.openAiBaseUrl) {
			openAiCompatibleDomain = extractProviderDomainFromUrl(apiConfiguration.openAiBaseUrl)
		}

		if (historyItem) {
			// Open task from history
			telemetryService.captureTaskRestarted(this.ulid, currentProvider, openAiCompatibleDomain)
		} else {
			// New task started
			telemetryService.captureTaskCreated(this.ulid, currentProvider, openAiCompatibleDomain)
		}

		// Initialize command executor with config and callbacks
		const commandExecutorConfig: FullCommandExecutorConfig = {
			cwd: this.cwd,
			terminalExecutionMode: this.terminalExecutionMode,
			terminalManager: this.terminalManager,
			taskId: this.taskId,
			ulid: this.ulid,
		}

		const commandExecutorCallbacks: CommandExecutorCallbacks = {
			say: this.say.bind(this) as CommandExecutorCallbacks["say"],
			ask: async (type: string, text?: string, partial?: boolean) => {
				const result = await this.ask(type as ClineAsk, text, partial)
				return {
					response: result.response,
					text: result.text,
					images: result.images,
					files: result.files,
				}
			},
			updateBackgroundCommandState: (isRunning: boolean) =>
				this.controller.updateBackgroundCommandState(isRunning, this.taskId),
			updateClineMessage: async (index: number, updates: { commandCompleted?: boolean; text?: string }) => {
				await this.messageStateHandler.updateClineMessage(index, updates)
			},
			getClineMessages: () => this.messageStateHandler.getClineMessages() as Array<{ ask?: string; say?: string }>,
			addToUserMessageContent: (content: { type: string; text: string }) => {
				// Cast to ClineTextContentBlock which is compatible with ClineContent
				this.taskState.userMessageContent.push({ type: "text", text: content.text } as ClineTextContentBlock)
			},
		}

		this.commandExecutor = new CommandExecutor(commandExecutorConfig, commandExecutorCallbacks)

		this.toolExecutor = new ToolExecutor(
			this.controller.context,
			this.taskState,
			this.messageStateHandler,
			this.api,
			this.urlContentFetcher,
			this.browserSession,
			this.diffViewProvider,
			this.mcpHub,
			this.fileContextTracker,
			this.clineIgnoreController,
			this.commandPermissionController,
			this.contextManager,
			this.stateManager,
			cwd,
			this.taskId,
			this.ulid,
			this.terminalExecutionMode,
			this.workspaceManager,
			isMultiRootEnabled(this.stateManager),
			this.say.bind(this),
			this.ask.bind(this),
			this.saveCheckpointCallback.bind(this),
			this.sayAndCreateMissingParamError.bind(this),
			this.removeLastPartialMessageIfExistsWithType.bind(this),
			this.executeCommandTool.bind(this),
			() => this.checkpointManager?.doesLatestTaskCompletionHaveNewChanges() ?? Promise.resolve(false),
			this.FocusChainManager?.updateFCListFromToolResponse.bind(this.FocusChainManager) || (async () => {}),
			this.switchToActModeCallback.bind(this),
			this.cancelTask,
			// Atomic hook state helpers for ToolExecutor
			this.setActiveHookExecution.bind(this),
			this.clearActiveHookExecution.bind(this),
			this.getActiveHookExecution.bind(this),
			this.runUserPromptSubmitHook.bind(this),
			// 【P6/T4】工具层展示路径的干预处理钩子（剥离 + 模板兜底 + 记账），实现仍在 Task 上（状态都在这里）。
			// 箭头函数保住 `this`（`ToolExecutor` 只持有这个函数引用，不关心它来自哪个实例，见 F5）。
			(text: string) => this.applyInterventionDisplay(text),
		)
	}

	// Communicate with webview

	// partial has three valid states true (partial message), false (completion of partial message), undefined (individual complete message)
	async ask(
		type: ClineAsk,
		text?: string,
		partial?: boolean,
	): Promise<{
		response: ClineAskResponse
		text?: string
		images?: string[]
		files?: string[]
		askTs?: number
	}> {
		// Allow resume asks even when aborted to enable resume button after cancellation
		if (this.taskState.abort && type !== "resume_task" && type !== "resume_completed_task") {
			throw new Error("Cline instance aborted")
		}
		let askTs: number
		if (partial !== undefined) {
			const clineMessages = this.messageStateHandler.getClineMessages()
			const lastMessage = clineMessages.at(-1)
			const lastMessageIndex = clineMessages.length - 1

			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "ask" && lastMessage.ask === type
			if (partial) {
				if (isUpdatingPreviousPartial) {
					// existing partial message, so update it
					await this.messageStateHandler.updateClineMessage(lastMessageIndex, {
						text,
						partial,
					})
					// todo be more efficient about saving and posting only new data or one whole message at a time so ignore partial for saves, and only post parts of partial message instead of whole array in new listener
					// await this.saveClineMessagesAndUpdateHistory()
					// await this.postStateToWebview()
					const protoMessage = convertClineMessageToProto(lastMessage)
					await sendPartialMessageEvent(protoMessage)
					throw new Error("Current ask promise was ignored 1")
				} else {
					// this is a new partial message, so add it with partial state
					// this.askResponse = undefined
					// this.askResponseText = undefined
					// this.askResponseImages = undefined
					askTs = Date.now()
					this.taskState.lastMessageTs = askTs
					await this.messageStateHandler.addToClineMessages({
						ts: askTs,
						type: "ask",
						ask: type,
						text,
						partial,
					})
					await this.postStateToWebview()
					throw new Error("Current ask promise was ignored 2")
				}
			} else {
				// partial=false means its a complete version of a previously partial message
				if (isUpdatingPreviousPartial) {
					// this is the complete version of a previously partial message, so replace the partial with the complete version
					this.taskState.askResponse = undefined
					this.taskState.askResponseText = undefined
					this.taskState.askResponseImages = undefined
					this.taskState.askResponseFiles = undefined

					/*
					Bug for the history books:
					In the webview we use the ts as the chatrow key for the virtuoso list. Since we would update this ts right at the end of streaming, it would cause the view to flicker. The key prop has to be stable otherwise react has trouble reconciling items between renders, causing unmounting and remounting of components (flickering).
					The lesson here is if you see flickering when rendering lists, it's likely because the key prop is not stable.
					So in this case we must make sure that the message ts is never altered after first setting it.
					*/
					askTs = lastMessage.ts
					this.taskState.lastMessageTs = askTs
					// lastMessage.ts = askTs
					await this.messageStateHandler.updateClineMessage(lastMessageIndex, {
						text,
						partial: false,
					})
					// await this.postStateToWebview()
					const protoMessage = convertClineMessageToProto(lastMessage)
					await sendPartialMessageEvent(protoMessage)
				} else {
					// this is a new partial=false message, so add it like normal
					this.taskState.askResponse = undefined
					this.taskState.askResponseText = undefined
					this.taskState.askResponseImages = undefined
					this.taskState.askResponseFiles = undefined
					askTs = Date.now()
					this.taskState.lastMessageTs = askTs
					await this.messageStateHandler.addToClineMessages({
						ts: askTs,
						type: "ask",
						ask: type,
						text,
					})
					await this.postStateToWebview()
				}
			}
		} else {
			// this is a new non-partial message, so add it like normal
			// const lastMessage = this.clineMessages.at(-1)
			this.taskState.askResponse = undefined
			this.taskState.askResponseText = undefined
			this.taskState.askResponseImages = undefined
			this.taskState.askResponseFiles = undefined
			askTs = Date.now()
			this.taskState.lastMessageTs = askTs
			await this.messageStateHandler.addToClineMessages({
				ts: askTs,
				type: "ask",
				ask: type,
				text,
			})
			await this.postStateToWebview()
		}

		await pWaitFor(() => this.taskState.askResponse !== undefined || this.taskState.lastMessageTs !== askTs, {
			interval: 100,
		})
		if (this.taskState.lastMessageTs !== askTs) {
			throw new Error("Current ask promise was ignored") // could happen if we send multiple asks in a row i.e. with command_output. It's important that when we know an ask could fail, it is handled gracefully
		}
		const result = {
			response: this.taskState.askResponse!,
			text: this.taskState.askResponseText,
			images: this.taskState.askResponseImages,
			files: this.taskState.askResponseFiles,
		}
		this.taskState.askResponse = undefined
		this.taskState.askResponseText = undefined
		this.taskState.askResponseImages = undefined
		this.taskState.askResponseFiles = undefined
		return result
	}

	async handleWebviewAskResponse(askResponse: ClineAskResponse, text?: string, images?: string[], files?: string[]) {
		this.taskState.askResponse = askResponse
		this.taskState.askResponseText = text
		this.taskState.askResponseImages = images
		this.taskState.askResponseFiles = files
	}

	async say(
		type: ClineSay,
		text?: string,
		images?: string[],
		files?: string[],
		partial?: boolean,
	): Promise<number | undefined> {
		// Allow hook messages even when aborted to enable proper cleanup
		if (this.taskState.abort && type !== "hook_status" && type !== "hook_output_stream") {
			throw new Error("Cline instance aborted")
		}

		// 记录 turn-level 日志：当用户发送反馈消息时（非 partial 更新）
		if (type === "user_feedback" && partial !== true) {
			// 使用 void 确保日志记录是异步的，不阻塞主流程
			void this.persistTurnLevelLog(text, images, files)
			// 通知采纳追踪器：用户发送了新消息
			const currentCategory = taskClassifier.classify(text)
			const isSameTopic = AdoptionTracker.isSameTopicHeuristic(this.lastAssistantCategory, currentCategory)
			const adoptionStatus = this.adoptionTracker.onUserMessage(this.taskId, isSameTopic)
			if (adoptionStatus !== "unknown") {
				Logger.info(`[AdoptionInfer] taskId=${this.taskId}, status=${adoptionStatus}`)
				// 持久化采纳推断结果到 JSONL
				void this.persistAdoptionInferLog(adoptionStatus)
			}
		}

		const providerInfo = this.getCurrentProviderInfo()
		const modelInfo: ClineMessageModelInfo = {
			providerId: providerInfo.providerId,
			modelId: providerInfo.model.id,
			mode: providerInfo.mode,
		}

		if (partial !== undefined) {
			const lastMessage = this.messageStateHandler.getClineMessages().at(-1)
			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "say" && lastMessage.say === type
			if (partial) {
				if (isUpdatingPreviousPartial) {
					// existing partial message, so update it
					lastMessage.text = text
					lastMessage.images = images
					lastMessage.files = files
					lastMessage.partial = partial
					const protoMessage = convertClineMessageToProto(lastMessage)
					await sendPartialMessageEvent(protoMessage)
					return undefined
				} else {
					// this is a new partial message, so add it with partial state
					const sayTs = Date.now()
					this.taskState.lastMessageTs = sayTs
					await this.messageStateHandler.addToClineMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						files,
						partial,
						modelInfo,
					})
					await this.postStateToWebview()
					return sayTs
				}
			} else {
				// partial=false means its a complete version of a previously partial message
				if (isUpdatingPreviousPartial) {
					// this is the complete version of a previously partial message, so replace the partial with the complete version
					this.taskState.lastMessageTs = lastMessage.ts
					// lastMessage.ts = sayTs
					lastMessage.text = text
					lastMessage.images = images
					lastMessage.files = files // Ensure files is updated
					lastMessage.partial = false

					// instead of streaming partialMessage events, we do a save and post like normal to persist to disk
					await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
					// await this.postStateToWebview()
					const protoMessage = convertClineMessageToProto(lastMessage)
					await sendPartialMessageEvent(protoMessage) // more performant than an entire postStateToWebview
					return undefined
				} else {
					// this is a new partial=false message, so add it like normal
					const sayTs = Date.now()
					this.taskState.lastMessageTs = sayTs
					await this.messageStateHandler.addToClineMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						files,
						modelInfo,
					})
					await this.postStateToWebview()
					return sayTs
				}
			}
		} else {
			// this is a new non-partial message, so add it like normal
			const sayTs = Date.now()
			this.taskState.lastMessageTs = sayTs
			await this.messageStateHandler.addToClineMessages({
				ts: sayTs,
				type: "say",
				say: type,
				text,
				images,
				files,
				modelInfo,
			})
			await this.postStateToWebview()
			return sayTs
		}
	}

	async sayAndCreateMissingParamError(toolName: ClineDefaultTool, paramName: string, relPath?: string) {
		await this.say(
			"error",
			`Cline tried to use ${toolName}${
				relPath ? ` for '${relPath.toPosix()}'` : ""
			} without value for required parameter '${paramName}'. Retrying...`,
		)
		return formatResponse.toolError(formatResponse.missingToolParameterError(paramName))
	}

	async removeLastPartialMessageIfExistsWithType(type: "ask" | "say", askOrSay: ClineAsk | ClineSay) {
		const clineMessages = this.messageStateHandler.getClineMessages()
		const lastMessage = clineMessages.at(-1)
		if (lastMessage?.partial && lastMessage.type === type && (lastMessage.ask === askOrSay || lastMessage.say === askOrSay)) {
			this.messageStateHandler.setClineMessages(clineMessages.slice(0, -1))
			await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
		}
	}

	private async saveCheckpointCallback(isAttemptCompletionMessage?: boolean, completionMessageTs?: number): Promise<void> {
		return this.checkpointManager?.saveCheckpoint(isAttemptCompletionMessage, completionMessageTs) ?? Promise.resolve()
	}

	/**
	 * Check if parallel tool calling is enabled.
	 * Parallel tool calling is enabled if:
	 * 1. User has enabled it in settings, OR
	 * 2. The current model is GPT-5 (which handles parallel tools well)
	 */
	private isParallelToolCallingEnabled(): boolean {
		const modelId = this.api.getModel().id
		return this.stateManager.getGlobalSettingsKey("enableParallelToolCalling") || isGPT5ModelFamily(modelId)
	}

	private async switchToActModeCallback(): Promise<boolean> {
		return await this.controller.toggleActModeForYoloMode()
	}

	// 学生日志持久化器实例
	private studentLogPersister: StudentLogPersister | undefined
	// AI 建议采纳推断器
	private adoptionTracker: AdoptionTracker = new AdoptionTracker()
	// 代码编辑追踪器（全局单例，由 extension.ts 注入）
	private static codeEditTracker: CodeEditTracker | undefined
	// 实时行为监测器（任务级）
	private behaviorMonitor: BehaviorMonitor | undefined
	/** 【方案 C-3】本任务内助手是否已经给过关键实现（fenced 代码块） */
	private hasDeliveredKeyCode = false
	// 教学干预管理器（任务级）
	private interventionManager: TeachingInterventionManager | undefined
	// 上一条 assistant turn 的分类信息（用于同主题判断）
	private lastAssistantCategory: string | undefined
	/** 【F6】本轮待注入的干预文本：只进 system prompt，绝不写进 apiConversationHistory */
	private pendingInterventionText: string | undefined
	/**
	 * 【F13】本轮的模板文案：模型未按契约产出回执块、或被校验拒绝时用它兜底（干预一次都不丢）。
	 * 与 `pendingInterventionText` **同生命周期**（回合入口重置）—— 展示点**不得**提前清空：
	 * 注入点在 `attemptApiRequest`、展示点在 `presentAssistantMessage`，且一回合可能有多个 text 块，
	 * 在展示点清空会让同回合的第二个块拿不到兜底文案（误记为「缺块」）。
	 */
	private lastInjectionTemplate: string | undefined
	/** 【F13】本轮决策的规则/力度/风格，随 `intervention_decision` / `intervention_copy` 事件落库 */
	private lastInjectionMeta: { ruleId: BehaviorRuleId; severity: InterventionSeverity; style: InterventionStyle } | undefined
	/** 【F13】最近 K=5 条**已展示**的干预文案，回传给任务书要求「换一种说法」（M13'） */
	private recentInterventionCopies: string[] = []
	/**
	 * 【F13】本回合是否已经交付过一条干预文案（与 `lastInjectionTemplate` 同步重置）。
	 * 一次决策只投递一条文案 —— 一个 assistant 消息可能有**多个 text 块**，若每个块都走分支 ③，
	 * 兜底模板会被重复投递并把 `T` 多记一次 ⇒ M9' ② `D ≥ C + T` 按构造失败（P3 复审 C1）。
	 */
	private interventionCopyDeliveredThisTurn = false
	/**
	 * 【P8/T6】该待投递提示是哪个**学生请求**下的决策（用于「同请求内一直有效」的判定）。
	 * 实测（2026-10-18）：一条决策后模型连续 4 个工具轮才出正文，旧的「最多顺延 2 轮」
	 * 把提示丢在正文到达之前 ⇒ 学生没看到、日志也没 `intervention_copy`。
	 */
	private interventionDecisionRequest: number | undefined
	/** 【F13】最近 2 轮学生输入（主题锚定启发式用；只写 advisory，绝不影响是否展示/是否干预） */
	private recentStudentTexts: string[] = []
	/** 【P5/T19】未送达的干预可顺延重投的剩余次数（见回合入口的送达保护） */
	private interventionRedeliveryLeft = INTERVENTION_REDELIVERY_LIMIT
	/** 【P5/T17】记账去重：上一次已记账的键（同一轮 + 同一学生请求只记一次） */
	private lastDecisionAccountKey: string | undefined
	private lastCopyAccountKey: string | undefined
	/**
	 * 【P6/T9 fix F1】服从流程记账去重：键 = 学生请求 + `asked`/`granted`/`denied`（见 `interventionAccountKey`）。
	 * 为何也要带 `decision` 而不仅是学生请求序号：见该方法的 JSDoc。
	 */
	private lastComplianceAccountKey: string | undefined

	// 【P1-5/P1-6】教学会话上下文缓存（按根会话文件签名增量刷新：开始/结束实验无需重建任务）
	private teachingBaseContext: SessionContext | undefined
	/** 【Task3】根会话文件（`.cline-logs/active-experiment.json`）的 mtime:size 签名，用于发现模式切换 */
	private teachingSessionSignature: string | undefined
	/** 【P1-6】「明确索要完整实现」的连续次数（内存镜像；落盘见 persistTeachingDemand） */
	private teachingDemandCount = 0
	/** 【P1-6】是否已从任务目录读回计数（恢复会话不重置） */
	private teachingDemandLoaded = false
	/** 【P3】参考代码泄露命中次数（A 方案：仅本地计数与日志，不修改模型输出） */
	private referenceLeakCount = 0

	/**
	 * 设置全局代码编辑追踪器（由 extension.ts 在激活时调用）
	 */
	public static setCodeEditTracker(tracker: CodeEditTracker): void {
		Task.codeEditTracker = tracker
	}

	/**
	 * 获取全局代码编辑追踪器
	 */
	public static getCodeEditTracker(): CodeEditTracker | undefined {
		return Task.codeEditTracker
	}

	/**
	 * 【P5/T15】按 taskId 缓存的行为监测器 / 干预管理器（**跨 Task 实例**复用）。
	 *
	 * 为什么必须缓存：恢复一个已结束的会话会**新建 Task 实例**（实测日志里同一 taskId 的
	 * `turnIndex` 多次从 0 重启）。干预状态（streak、升级计数、概念护栅粘性、冷却）若只挂在实例上，
	 * 就会在每次"继续对话"时被清空 ⇒ 学生只要分几次追问，护栅就永远不生效（实测 M6'）。
	 *
	 * 淘汰：LRU（上限 20 个任务）+ 空闲过期（30 分钟视为新的学习段，
	 * 避免学生隔天回来被上一段累计的违规直接阻断）。
	 */
	private static monitorCache = new Map<string, { value: BehaviorMonitor; touchedAt: number }>()
	private static managerCache = new Map<string, { value: TeachingInterventionManager; touchedAt: number }>()
	private static readonly TASK_STATE_LIMIT = 20
	private static readonly TASK_STATE_TTL_MS = 30 * 60 * 1000

	/** 【P5/T15】取缓存的 Task 级状态（过期即丢弃，命中则刷新 LRU 顺序） */
	private static takeCachedState<T>(cache: Map<string, { value: T; touchedAt: number }>, taskId: string): T | undefined {
		const hit = cache.get(taskId)
		if (!hit) {
			return undefined
		}
		cache.delete(taskId)
		if (Date.now() - hit.touchedAt > Task.TASK_STATE_TTL_MS) {
			return undefined
		}
		cache.set(taskId, hit)
		return hit.value
	}

	/** 【P5/T15】写入 Task 级状态缓存（LRU 上限） */
	private static putCachedState<T>(cache: Map<string, { value: T; touchedAt: number }>, taskId: string, value: T): void {
		cache.delete(taskId)
		cache.set(taskId, { value, touchedAt: Date.now() })
		while (cache.size > Task.TASK_STATE_LIMIT) {
			const oldest = cache.keys().next().value
			if (oldest === undefined) {
				break
			}
			cache.delete(oldest)
		}
	}

	/**
	 * 【F13】记住最近 2 轮学生输入，供干预文案的「主题锚定」启发式使用。
	 * 只影响一条 advisory（`topic_unanchored`），**绝不**影响是否干预、是否展示。
	 */
	private rememberStudentText(text: string | undefined): void {
		const trimmed = (text ?? "").trim()
		if (!trimmed) {
			return
		}
		this.recentStudentTexts = [...this.recentStudentTexts, trimmed].slice(-2)
	}

	/**
	 * 【P1-5/P1-6】解析当前教学会话上下文（懒加载 + 计数镜像）。
	 *
	 * 为什么用文件签名而不是只解析一次：`startExperiment`/`endExperiment` 只写根会话文件，
	 * 不重建任务；若只缓存一次，同一任务内切换实验/自由模式将永远读不到新状态。
	 * 签名（mtime:size）只做一次 stat，代价远小于每轮重建整个上下文。
	 */
	private getTeachingSessionContext(): SessionContext {
		return attachDemandCount(this.refreshTeachingSession(), this.teachingDemandCount)
	}

	/**
	 * 【Task3】按根会话文件签名刷新教学会话上下文。
	 *
	 * 变化时同步写给日志持久化器（启用开关 / mode / logRoot），并在「实验 → 非实验」时
	 * 清零索要计数：阶梯属于一次实验会话，结束后不应沿用。
	 */
	private refreshTeachingSession(): SessionContext {
		let signature = "none"
		try {
			const stat = fs.statSync(activeExperimentPath(this.cwd))
			signature = `${stat.mtimeMs}:${stat.size}`
		} catch {
			// 文件不存在或不可读：视为无会话，与 readActiveExperiment 的降级一致
		}
		if (this.teachingSessionSignature === signature && this.teachingBaseContext) {
			return this.teachingBaseContext
		}
		this.teachingSessionSignature = signature
		const previous = this.teachingBaseContext
		const next = resolveSessionContext({ cwd: this.cwd })
		this.teachingBaseContext = next
		if (
			previous &&
			(previous.mode !== next.mode || previous.experimentId !== next.experimentId || previous.logRoot !== next.logRoot)
		) {
			const persister = this.studentLogPersister
			if (persister) {
				persister.setEnabled(logPersistEnabled(next))
				persister.setContext({ mode: next.mode, experimentId: next.experimentId })
				persister.setLogRoot(next.logRoot)
			}
			if (previous.mode === "experiment" && next.mode !== "experiment") {
				this.teachingDemandCount = 0
				void this.persistTeachingDemand()
			}
			Logger.info(`[TeachingSession][${this.taskId}] ${previous.mode} -> ${next.mode} (logRoot=${next.logRoot})`)
		}
		return next
	}

	/**
	 * 【P1-6】恢复会话时读回索要次数，避免「恢复后从 0 开始」导致阶梯被重置。
	 *
	 * 为什么不用 workspaceState：设计要求按 taskId 清零，而 workspaceState 的 key 注册表
	 * 在共享类型文件里（本任务写入作用域外）；任务目录内的 JSON 以 taskId 天然隔离，
	 * 正好同时满足「恢复不重置」和「新任务清零」。读失败按 0，不阻断任务。
	 */
	private async ensureTeachingDemandLoaded(): Promise<void> {
		if (this.teachingDemandLoaded) {
			return
		}
		// 先置位：并发调用（startTask/resume/attemptApiRequest）只读一次；失败也按 0 继续
		this.teachingDemandLoaded = true
		try {
			const ctx = this.getTeachingSessionContext()
			const taskDir = await ensureTaskDirectoryExists(this.taskId)
			this.teachingDemandCount = loadDemandCounter(taskDir, ctx.mode)
		} catch (error) {
			Logger.warn("[TeachingDemand] 读取索要计数失败，按 0 开始:", error)
		}
	}

	/**
	 * 【P1-6】把一条学生消息喂给阶梯（同步）。
	 *
	 * 为什么必须是同步的：say("user_feedback") 里 `void persistTurnLevelLog(...)` 是
	 * fire-and-forget；而 attemptApiRequest 要在拼 system prompt 前读到最新次数，
	 * 所以计数更新放在 persistTurnLevelLog 最前面（第一个 await 之前）同步执行。
	 */
	private bumpTeachingDemand(text?: string): void {
		const ctx = this.getTeachingSessionContext()
		const result = bumpDemandCounter(ctx, text)
		this.teachingDemandCount = result.count
		if (result.action === "none") {
			return
		}
		Logger.info(`[TeachingDemand][${this.taskId}] ${result.action} (mode=${ctx.mode}) → count=${result.count}`)
		void this.persistTeachingDemand()
	}

	/** 【P1-6】把当前计数落盘到任务目录（失败仅告警：计数是优化项，不能阻断对话） */
	private async persistTeachingDemand(): Promise<void> {
		try {
			const ctx = this.getTeachingSessionContext()
			const taskDir = await ensureTaskDirectoryExists(this.taskId)
			saveDemandCounter(taskDir, ctx.mode, this.teachingDemandCount)
		} catch (error) {
			Logger.warn("[TeachingDemand] 保存索要计数失败:", error)
		}
	}

	/**
	 * 【P1-5】按会话模式装配本轮教学上下文。
	 *
	 * - 自由模式：教材索引（含认知边界约束，来自 buildWikiSystemPrompt）+ 预召回片段；
	 * - 实验模式：实验目录产物（GUIDE.md / attachments/ / 模板）+ 预召回片段。
	 *   实验任务已有明确实验指导，不注入全量索引，避免挤占 6000 字预算。
	 * 实验目录取 `ctx.logRoot`（Task3）：会话可由根 `.cline-logs/active-experiment.json` 激活，
	 * 此时任务 cwd 仍是工作区根，不能再用 `this.cwd` 当实验目录。
	 */
	private async buildTeachingContext(indexContext: string, recall: string | null): Promise<TeachingContextResult> {
		await this.ensureTeachingDemandLoaded()
		const ctx = this.getTeachingSessionContext()
		if (ctx.mode === "experiment") {
			const experimentDir = ctx.logRoot
			const attachments = readExperimentAttachments(experimentDir).map((item) => `【${item.file}】\n${item.text}`)
			// 【P3】教师参考代码只进模型上下文：从全局存储缓存读取，缺失/损坏/读取失败一律静默降级
			// （参考代码是增强项，不是实验开始的前置条件，不能因此让答疑报错）。
			let referenceText: string | null = null
			if (ctx.experimentId) {
				try {
					const cache = readReferenceCache(HostProvider.get().globalStorageFsPath, ctx.experimentId)
					referenceText = cache ? formatReferenceMaterial(cache) : null
				} catch (error) {
					Logger.warn("[TeachingReference] 读取参考代码缓存失败，按普通模式答疑:", error)
				}
			}
			const result = assembleTeachingContext({
				mode: "experiment",
				guide: readExperimentGuide(experimentDir),
				attachments,
				reference: referenceText,
				template: readExperimentTemplate(experimentDir),
				recall,
			})
			Logger.log(
				`[Task] 实验教学上下文已装配 (id=${ctx.experimentId ?? "未知"}, sections=${result.sections
					.map((section) => `${section.name}:${section.chars}`)
					.join(",") || "无"}, dropped=${result.dropped.join("|") || "无"}, totalChars=${result.totalChars})`,
			)
			return result
		}
		const result = assembleTeachingContext({ mode: "free", index: indexContext, recall })
		Logger.log(
			`[Task] 自由模式教学上下文已装配 (sections=${result.sections
				.map((section) => `${section.name}:${section.chars}`)
				.join(",") || "无"}, totalChars=${result.totalChars})`,
		)
		return result
	}

	/**
	 * 获取学生日志持久化器（懒加载）
	 *
	 * 【P1-1】在这里统一判定会话模式并注入门控：自由模式**不落盘**，
	 * 实验模式的每条记录带 `mode` / `experimentId`。判定只做一次（cwd 不变），
	 * 因此不会出现"同一会话前半段有日志、后半段没有"的错账。
	 */
	private getStudentLogPersister(): StudentLogPersister {
		if (!this.studentLogPersister) {
			// 【Task3】日志根取会话上下文：实验会话写 experiments/<id>/.cline-logs，自由模式仍是 cwd
			const ctx = this.getTeachingSessionContext()
			this.studentLogPersister = new StudentLogPersister(this.cwd, ctx.logRoot)
			this.studentLogPersister.setEnabled(logPersistEnabled(ctx))
			this.studentLogPersister.setContext({ mode: ctx.mode, experimentId: ctx.experimentId })
		}
		return this.studentLogPersister
	}

	/**
	 * 【F13】落一条干预结构事件（`intervention_decision` / `intervention_copy`）。
	 *
	 * 与 `persistStudentInteractionLog()` 共用**同一个** `StudentLogPersister`（同一份 JSONL），
	 * 但**不**喂 `BehaviorMonitor` —— 这两类事件只用于审计与 M9' 对账，不参与行为规则判定。
	 *
	 * ⚠️ `turnIndex` 会消耗持久化器的计数器（JSONL 里因此可能跳过索引）：这是**有意**的，
	 * 每条落库记录都应拿到唯一且递增的索引；行为规则不读 `turnIndex`（自行维护计数器）。
	 */
	private async persistInterventionEvent(
		fields: Pick<
			StudentInteractionLog,
			| "eventType"
			| "interventionRuleId"
			| "interventionSeverity"
			| "interventionStyle"
			| "copyVoice"
			| "copyDecision"
			| "copyReasons"
			| "copyAdvisories"
			// 【P6/T9】服从流程的痕迹（与 `copyDecision` 同一处置方式：同一落库通道，不喂 BehaviorMonitor）
			| "demandCompliance"
		>,
		rawContent: string,
	): Promise<void> {
		try {
			const persister = this.getStudentLogPersister()
			const text = rawContent ?? ""
			const log: StudentInteractionLog = {
				ts: new Date().toISOString(),
				taskId: this.taskId,
				role: "assistant",
				category: taskClassifier.classify(text),
				contentLength: text.length,
				hasCode: false,
				languageHint: "unknown",
				imageCount: 0,
				fileCount: 0,
				turnIndex: persister.getNextTurnIndex(this.taskId),
				rawContent: text.length <= 2000 ? text : text.slice(0, 2000),
				...fields,
			}
			await persister.persist(log)
		} catch (error) {
			// 记账失败绝不得影响对话流
			Logger.error("Failed to persist intervention event", error as Error)
		}
	}

	/** 【F13】落一条 `intervention_decision`（M9' 的 `D`） */
	private persistInterventionDecisionEvent(decision: InterventionDecision): void {
		if (!this.interventionAccountKey("decision")) {
			return // 【P5/T17】同轮重复记账：跳过
		}
		void this.persistInterventionEvent(
			{
				eventType: "intervention_decision",
				interventionRuleId: decision.ruleId,
				interventionSeverity: decision.severity,
				interventionStyle: decision.style,
			},
			decision.templateText,
		)
	}

	/** 【F13】落一条 `intervention_copy`（M9' 的 `C` / `T` / `N`） */
	private persistInterventionCopyEvent(event: InterventionCopyEvent, shownText: string | undefined): void {
		if (!this.interventionAccountKey("copy")) {
			return // 【P5/T17】同轮重复记账：跳过
		}
		void this.persistInterventionEvent(event, shownText ?? "")
	}

	/**
	 * 【P6/T9】落一条 `demand_compliance`（**不**计入 M9' 的 D，单独作为 D′ 统计）。
	 *
	 * 【P6/T9 fix F1】记账同样要过 `interventionAccountKey`：`attemptApiRequest` 在同一学生请求内
	 * 会被工具轮与首 chunk 重试**多次进入**，不去重时重入产生的 `asked`/`denied` 会成对重复落库。
	 * 键里必须带上 `decision`（见 `interventionAccountKey` 的 JSDoc）—— 否则 `asked` 与其后的
	 * `granted`/`denied` 同属一个学生请求，后者的记录会被前者的去重一并吞掉。
	 */
	private persistDemandComplianceEvent(decision: "asked" | "granted" | "denied"): void {
		if (!this.interventionAccountKey("compliance", decision)) {
			return // 【P5/T17】同轮 + 同决策的重复记账：跳过
		}
		void this.persistInterventionEvent({ eventType: "demand_compliance", demandCompliance: decision }, decision)
	}

	/**
	 * 【P6/T4】展示前的干预处理（DRY：文本块路径与 `attempt_completion` 路径共用）。
	 *
	 * 1) 剥离回执块（`‹teaching_intervention_copy›`）；
	 * 2) 需要时**追加兜底模板**（模型没按契约写回执块时，干预一次都不丢）；
	 * 3) 落 `intervention_copy` 记账（M9' 的 C/T/N）；
	 * 4) 置位"本回合已交付"（顺延重投据此判断送达）。
	 *
	 * ⚠️ `attempt_completion` 的展示同样走这里 —— 实测表明模型常用它独占整轮，
	 * 若只挂在文本块路径，学生将完全看不到 gentle 干预。
	 * ⚠️ 调用方**必须**只在 `!block.partial` 时调用：本方法会记账，而流式期间每个 chunk 都会调一次。
	 */
	private async applyInterventionDisplay(rawContent: string): Promise<string> {
		const { found, rest } = extractInterventionCopy(rawContent)
		const shown = resolveInterventionCopyForDisplay({
			found,
			body: rest,
			lastInjectionTemplate: this.lastInjectionTemplate,
			// 【M9' ②】一次决策只投递一条文案：同回合的第 2、3 个展示块只剥离
			copyAlreadyDelivered: this.interventionCopyDeliveredThisTurn,
			recentTexts: this.recentStudentTexts.join("\n"),
			interventionRuleId: this.lastInjectionMeta?.ruleId,
			interventionSeverity: this.lastInjectionMeta?.severity,
			interventionStyle: this.lastInjectionMeta?.style,
		})
		let next = rest
		if (shown.text) {
			next = rest ? `${shown.text}\n\n---\n\n${rest}` : shown.text
			this.interventionCopyDeliveredThisTurn = true
			// 【M13'】记住已展示的文案，下一轮任务书据此要求「换一种说法」
			this.recentInterventionCopies = [...this.recentInterventionCopies, shown.text].slice(-5)
		}
		if (shown.event) {
			this.persistInterventionCopyEvent(shown.event, shown.text)
		}
		return next
	}

	/**
	 * 【P5/T17 → P6/T1】记账去重（键的构造在 `buildInterventionAccountKey`，那里解释了为何不得含 apiRequestCount）。
	 *
	 * 【P6/T9 fix F1】`kind = "compliance"` 时键额外带 `decision`：`asked` 与其后的 `granted`/`denied`
	 * 属于**同一个**学生请求，共用一把键会把后者的记录一并吞掉（T9 规格要求三态各记一次），
	 * 带上后语义回到「同 `studentRequests` 下的**重复** `asked`（或重复 `denied`）只记一次」。
	 */
	private interventionAccountKey(
		kind: "decision" | "copy" | "compliance",
		decision?: "asked" | "granted" | "denied",
	): string | undefined {
		const studentRequests = this.getBehaviorMonitor()?.getStudentRequestCount() ?? 0
		const baseKey = buildInterventionAccountKey(this.taskId, studentRequests, kind)
		const key = decision === undefined ? baseKey : `${baseKey}:${decision}`
		let last: string | undefined
		if (kind === "decision") {
			last = this.lastDecisionAccountKey
		} else if (kind === "copy") {
			last = this.lastCopyAccountKey
		} else {
			last = this.lastComplianceAccountKey
		}
		if (last === key) {
			Logger.info(`[TeachingIntervention][${this.taskId}] skip duplicate ${kind} accounting (key=${key})`)
			return undefined
		}
		if (kind === "decision") {
			this.lastDecisionAccountKey = key
		} else if (kind === "copy") {
			this.lastCopyAccountKey = key
		} else {
			this.lastComplianceAccountKey = key
		}
		return key
	}

	/**
	 * 获取实时行为监测器（懒加载）
	 */
	private getBehaviorMonitor(): BehaviorMonitor | undefined {
		const enabled = this.stateManager.getGlobalSettingsKey("behaviorMonitorEnabled")
		if (!enabled) {
			Logger.info(`[BehaviorMonitor] disabled by setting, behaviorMonitorEnabled=${enabled}`)
			return undefined
		}

		if (!this.behaviorMonitor) {
			// 【P5/T15】优先复用同一 taskId 的历史状态（恢复会话会重建 Task 实例）
			const cached = Task.takeCachedState(Task.monitorCache, this.taskId)
			this.behaviorMonitor = cached ?? new BehaviorMonitor(this.taskId)
			Task.putCachedState(Task.monitorCache, this.taskId, this.behaviorMonitor)
			Logger.info(`[BehaviorMonitor] ${cached ? "reused" : "created"} for taskId=${this.taskId}`)
		}

		return this.behaviorMonitor
	}

	/**
	 * 获取教学干预管理器（懒加载）
	 * 跟随 BehaviorMonitor 的启用状态，只有在行为监测开启时才会创建
	 */
	private getInterventionManager(): TeachingInterventionManager | undefined {
		// 【P1-6】自由问答模式不做任何干预（设计 §4.2）：连管理器都不创建，
		// 后续所有干预注入/追问路径都因取不到管理器而自然跳过。
		if (!shouldRunIntervention(this.getTeachingSessionContext())) {
			return undefined
		}

		// 干预机制依赖于行为监测器
		if (!this.getBehaviorMonitor()) {
			return undefined
		}

		if (!this.interventionManager) {
			// 【P5/T15】同 BehaviorMonitor：按 taskId 跨实例复用（升级计数/冷却/历史都在它体内）
			const cached = Task.takeCachedState(Task.managerCache, this.taskId)
			this.interventionManager = cached ?? new TeachingInterventionManager(this.taskId)
			Task.putCachedState(Task.managerCache, this.taskId, this.interventionManager)
			Logger.info(`[TeachingIntervention] ${cached ? "reused" : "created"} for taskId=${this.taskId}`)
		}

		return this.interventionManager
	}

	/**
	 * 旁路上报行为事件（不阻塞主流程）
	 */
	private monitorBehavior(log: StudentInteractionLog): void {
		try {
			const monitor = this.getBehaviorMonitor()
			if (!monitor) {
				Logger.info(`[BehaviorMonitor] monitorBehavior skipped: no monitor instance`)
				return
			}
			monitor.ingest(log)
		} catch (error) {
			Logger.warn("Behavior monitor ingest failed", error)
		}
	}

	/**
	 * 构建并持久化学生交互日志（任务开始时调用）
	 * 重构后的方法：只负责组装 StudentInteractionLog 对象并调用持久化服务
	 */
	private async persistStudentInteractionLog(task?: string, images?: string[], files?: string[]): Promise<void> {
		try {
			const persister = this.getStudentLogPersister()

			// 使用 TaskClassifier 进行任务分类
			const category = taskClassifier.classify(task)

			// 使用 ContentAnalyzer 进行内容分析
			const analysis = contentAnalyzer.analyze(task)

			// 【P2-1】学生消息六类分类（规则为主；behaviorSignals 供三端审计与回退解析）
			const behavior = classifyStudentMessage({
				text: task,
				hasCode: analysis.hasCode,
				mode: this.getTeachingSessionContext().mode,
				demandCount: this.teachingDemandCount,
			})

			// 【F13】记住最近 2 轮学生输入（供干预文案的「主题锚定」启发式使用：只写 advisory）
			this.rememberStudentText(task)

			// 获取当前任务的轮次索引
			const turnIndex = persister.getNextTurnIndex(this.taskId)

			// 组装规范化的日志对象
			const log: StudentInteractionLog = {
				ts: new Date().toISOString(),
				taskId: this.taskId,
				eventType: "task_start",
				role: "user",
				category,
				// 【P6/T8】询问类型与其依赖度权重（外部契约新增字段；教师端按加权和复算依赖度）
				queryType: toQueryType(category),
				dependencyWeight: dependencyWeightForQueryType(toQueryType(category)),
				contentLength: analysis.contentLength,
				hasCode: analysis.hasCode,
				languageHint: analysis.languageHint,
				imageCount: images?.length ?? 0,
				fileCount: files?.length ?? 0,
				// 【P2-1】六类行为字段：外部分析优先读 behaviorType，缺失才按 queryType 回退
				behaviorType: behavior.type,
				behaviorWeight: behavior.weight,
				behaviorSource: "rule",
				behaviorSignals: behavior.signals,
				turnIndex,
				// 可选：保存原始内容用于离线分析（如果内容不太长）
				rawContent: task && task.length <= 2000 ? task : undefined,
			}

			// 持久化日志
			await persister.persist(log)
			this.monitorBehavior(log)
		} catch (error) {
			Logger.error("Failed to persist student interaction log", error as Error)
		}
	}

	/**
	 * 持久化 turn-level 日志（用户在同一任务内发送后续消息时调用）
	 * @param text 用户输入的文本内容
	 * @param images 附带的图片数组
	 * @param files 附带的文件数组
	 */
	private async persistTurnLevelLog(text?: string, images?: string[], files?: string[]): Promise<void> {
		try {
			const persister = this.getStudentLogPersister()

			// 使用 TaskClassifier 进行任务分类
			// 【方案 C-3】概念问答里"拿到关键实现后仍索要完整代码"的提问，按 code_generation 对待。
			// 【P1-6】在第一个 await 之前同步更新索要阶梯：attemptApiRequest 本轮就要读到最新次数
			this.bumpTeachingDemand(text)

			const rawCategory = taskClassifier.classify(text)
			const category = refineStudentCategory(text ?? "", rawCategory, this.hasDeliveredKeyCode)
			if (category !== rawCategory) {
				Logger.info(`[StudentTurnLog] 意图翻转: ${rawCategory} → ${category} (已给出关键实现)`)
			}

			// 使用 ContentAnalyzer 进行内容分析
			const analysis = contentAnalyzer.analyze(text)

			// 【P2-1】六类分类（P1-6 已在上面同步计入本次索要，demandCount 含本次）
			const behavior = classifyStudentMessage({
				text,
				hasCode: analysis.hasCode,
				mode: this.getTeachingSessionContext().mode,
				demandCount: this.teachingDemandCount,
			})

			// 【F13】记住最近 2 轮学生输入（供干预文案的「主题锚定」启发式使用：只写 advisory）
			this.rememberStudentText(text)

			// 获取当前任务的轮次索引（自增）
			const turnIndex = persister.getNextTurnIndex(this.taskId)

			// 组装规范化的日志对象
			const log: StudentInteractionLog = {
				ts: new Date().toISOString(),
				taskId: this.taskId,
				eventType: "turn_message",
				role: "user",
				category,
				// 【P6/T8】询问类型与其依赖度权重（外部契约新增字段；教师端按加权和复算依赖度）
				queryType: toQueryType(category),
				dependencyWeight: dependencyWeightForQueryType(toQueryType(category)),
				contentLength: analysis.contentLength,
				hasCode: analysis.hasCode,
				languageHint: analysis.languageHint,
				imageCount: images?.length ?? 0,
				fileCount: files?.length ?? 0,
				// 【P2-1】六类行为字段：外部分析优先读 behaviorType，缺失才按 queryType 回退
				behaviorType: behavior.type,
				behaviorWeight: behavior.weight,
				behaviorSource: "rule",
				behaviorSignals: behavior.signals,
				turnIndex,
				// 可选：保存原始内容用于离线分析（如果内容不太长）
				rawContent: text && text.length <= 2000 ? text : undefined,
			}

			// 持久化日志
			// 【P5/T15】★ 先算后写：`monitorBehavior()` 必须在**系统提示词组装之前**同步完成。
			// 本函数由 `say("user_feedback")` 以 `void` 方式触发（fire-and-forget），
			// 而调用点是 `await persister.persist(...)` 之后 —— 实测 M6' 表明这会让本回合的学生意图、
			// 概念护栏状态、"是否在索要完整实现"全部来不及生效（提示词读到的是上一轮的旧状态）。
			// 改为：同步 ingest（内存镜像）→ 再异步落盘（写失败不影响已计入的行为）。
			this.monitorBehavior(log)
			await persister.persist(log)
			Logger.info(`[StudentTurnLog] taskId=${this.taskId}, turnIndex=${turnIndex}, content=${text?.substring(0, 100)}`)
		} catch (error) {
			// 日志写入失败时只记录错误，不影响原有功能
			Logger.error("Failed to persist turn-level log", error as Error)
		}
	}

	/**
	 * 持久化 AI assistant turn 日志（AI 回复流完成后调用）
	 * @param assistantText AI 回复的纯文本内容
	 * @param assistantMessageContent AI 回复的完整内容块（含工具调用）
	 */
	private async persistAssistantTurnLog(
		assistantText: string,
		assistantMessageContent: Array<{ type: string; name?: string; partial?: boolean }>,
	): Promise<void> {
		try {
			const persister = this.getStudentLogPersister()

			// 分析 AI 回复内容
			const analysis = contentAnalyzer.analyze(assistantText)

			// 提取使用的工具列表（【F10】需先于下面的 hasDeliveredKeyCode 判定计算）
			const toolsUsed = assistantMessageContent
				.filter((block) => block.type === "tool_use" && block.name)
				.map((block) => block.name as string)

			// 【F10】方案 C-3 的武装条件从"仅正文 fenced 块"扩展为"正文块 **或** 写文件工具"：
			// AI 真实工作流是用工具落盘（代码在工具参数里、不在正文），只认正文会让方案 C-3 永不武装。
			// 【F10】单任务内单调，不回落（与改造前一致）。
			this.hasDeliveredKeyCode = nextHasDeliveredKeyCode(this.hasDeliveredKeyCode, analysis.hasCodeBlock, toolsUsed)

			const category = taskClassifier.classify(assistantText)

			// 【P2-1】助手回合分类：完整实现/完整伪代码 → ai_code(1.2)；方向性伪代码/片段/讲解 → design(0.75)
			const assistantBehavior = classifyAssistantTurn({
				text: assistantText,
				hasFullImpl: analysis.hasFullImpl,
				toolsUsed,
			})

			// 推断建议类型
			const suggestionType = this.inferSuggestionType(toolsUsed, assistantText)

			// 获取轮次索引
			const turnIndex = persister.getNextTurnIndex(this.taskId)

			// 【方案 C-2】概念问答模式下若给出疑似完整实现，只记录告警（不拦截、不改内容）。
			// 目的是让"提示词没拦住"这件事在日志里可见 —— 与项目其它地方"失败可见"的原则一致。
			// ★【F3】可见化门控必须与注入点同一口径：跟随**粘性**护栏（getConceptModeState().active），
			// 而不是"单轮分类"。粘性护栏可以在单轮分类已不再是概念类的后续回合里继续保持激活；
			// 若这里仍按单轮分类判定，恰恰在"学生反复索要完整代码 ⇒ 该轮被重分类为 code_generation"
			// 这个最需要暴露违规的场景下，违规日志会被整段跳过（护栏在、可见化没了）。
			try {
				const conceptState = this.getBehaviorMonitor()?.getConceptModeState()
				if (conceptState?.active) {
					const violation = detectConceptModeViolation(assistantText)
					if (violation.violated) {
						Logger.warn(
							`[Task][概念问答违规] 助手给出了疑似完整实现: ${violation.reason} (taskId=${this.taskId}, turn=${turnIndex})`,
						)
					}
				}
			} catch {
				// 可见化失败不影响主流程
			}

			// 【P3 · A 方案 detect-only】参考代码泄露检测：命中只记日志与本地计数，
			// **不修改模型输出、不阻断本轮回复**（B 方案缓冲替换留待后续评估）。
			// 检测失败同样只告警：它只是审计项，绝不能影响正常答疑。
			try {
				const leakContext = this.getTeachingSessionContext()
				if (leakContext.mode === "experiment" && leakContext.experimentId) {
					const cache = readReferenceCache(HostProvider.get().globalStorageFsPath, leakContext.experimentId)
					if (cache && cache.files.length > 0) {
						const referenceText = cache.files.map((file) => file.content).join("\n")
						const studentCode = readExperimentTemplate(leakContext.logRoot) ?? ""
						const leak = detectReferenceLeak(assistantText, referenceText, { studentCode })
						if (leak.leaked) {
							this.referenceLeakCount += 1
							Logger.warn(
								`[ReferenceLeak] 助手输出疑似泄露教师参考代码 (taskId=${this.taskId}, hits=${this.referenceLeakCount}, evidence=${leak.evidence ?? ""})`,
							)
						}
					}
				}
			} catch (error) {
				Logger.warn("[ReferenceLeak] 泄露检测失败（已忽略）:", error)
			}

			// 组装日志对象
			const log: StudentInteractionLog = {
				ts: new Date().toISOString(),
				taskId: this.taskId,
				eventType: "turn_message",
				role: "assistant",
				category,
				contentLength: analysis.contentLength,
				hasCode: analysis.hasCode,
				// 【v2.13 方案 A】新增字段（不改旧字段语义）：streak 与离线统计都改用它
				hasCodeBlock: analysis.hasCodeBlock,
				// 【P7/T3】新增可选字段（外部契约只增不改）：是否给出了可直接运行的完整实现
				hasFullImpl: analysis.hasFullImpl,
				languageHint: analysis.languageHint,
				imageCount: 0,
				fileCount: 0,
				turnIndex,
				rawContent: assistantText && assistantText.length <= 2000 ? assistantText : undefined,
				suggestionType,
				toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
				// 【P2-1】助手回合的行为分类与代码形态（full/pseudo_complete 记 ai_code）
				behaviorType: assistantBehavior.type,
				behaviorWeight: assistantBehavior.weight,
				behaviorSource: "rule",
				behaviorSignals: assistantBehavior.signals,
				codeKind: assistantBehavior.codeKind,
			}

			// 持久化日志
			await persister.persist(log)
			this.monitorBehavior(log)

			// 保存当前分类用于后续同主题判断
			this.lastAssistantCategory = category

			// 注册到采纳追踪器
			this.adoptionTracker.registerAssistantTurn(this.taskId, turnIndex, suggestionType, analysis.hasCode, log.ts)

			Logger.info(
				`[StudentAssistantLog] taskId=${this.taskId}, turnIndex=${turnIndex}, suggestion=${suggestionType}, tools=[${toolsUsed.join(",")}]`,
			)
		} catch (error) {
			Logger.error("Failed to persist assistant turn log", error as Error)
		}
	}

	/**
	 * 根据 AI 使用的工具推断建议类型
	 */
	private inferSuggestionType(toolsUsed: string[], assistantText: string): SuggestionType {
		if (toolsUsed.length === 0) {
			// 没有使用工具：判断文本内容
			// 【方案 A】先剔除工具标记再判定，否则纯工具调用回合会被标成 code_generation
			// —— 这正是最初报告的现象（"调用 wiki 工具进行检索时被记录为请求代码生成"）。
			if (contentAnalyzer.detectCode(stripLeakedToolCallMarkup(assistantText))) {
				return "code_generation"
			}
			return "explanation"
		}

		// 单一工具
		if (toolsUsed.length === 1) {
			const tool = toolsUsed[0]
			switch (tool) {
				case "write_to_file":
					return "code_generation"
				case "replace_in_file":
				case "apply_patch":
					return "code_edit"
				case "attempt_completion":
					return "completion"
				case "ask_followup_question":
					return "question"
				case "execute_command":
					return "command"
				default:
					return "other"
			}
		}

		// 多工具情况：判断是否有代码修改类工具
		const hasCodeTool = toolsUsed.some((t) => t === "write_to_file" || t === "replace_in_file" || t === "apply_patch")
		const hasCompletion = toolsUsed.includes("attempt_completion")

		if (hasCompletion) {
			return "completion"
		}
		if (hasCodeTool) {
			return "mixed"
		}

		return "mixed"
	}

	/**
	 * 持久化 AI 建议采纳推断结果
	 * 写入一条 adoption_infer 事件到 JSONL，供离线分析脚本读取
	 */
	private async persistAdoptionInferLog(adoptionStatus: import("./student-analytics").AdoptionStatus): Promise<void> {
		try {
			const persister = this.getStudentLogPersister()
			const log: StudentInteractionLog = {
				ts: new Date().toISOString(),
				taskId: this.taskId,
				eventType: "adoption_infer",
				role: "assistant",
				category: (this.lastAssistantCategory as any) || "other",
				contentLength: 0,
				hasCode: false,
				languageHint: "unknown",
				imageCount: 0,
				fileCount: 0,
				turnIndex: -1,
				adoptionStatus,
			}
			await persister.persist(log)
			this.monitorBehavior(log)
		} catch (error) {
			Logger.error("Failed to persist adoption infer log", error as Error)
		}
	}

	/**
	 * Unified cancellation handler for hook-requested cancellations.
	 * Ensures state is always saved before aborting, regardless of whether
	 * the user clicked cancel or the hook returned {cancel: true}.
	 *
	 * @param hookName The name of the hook for logging
	 * @param wasCancelled Whether user clicked cancel (vs hook returning cancel: true)
	 */
	private async handleHookCancellation(hookName: string, wasCancelled: boolean): Promise<void> {
		// ALWAYS save state, regardless of cancellation source
		this.taskState.didFinishAbortingStream = true

		// Save conversation state to disk
		await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
		await this.messageStateHandler.overwriteApiConversationHistory(this.messageStateHandler.getApiConversationHistory())

		// Update UI
		await this.postStateToWebview()

		// Log for debugging/telemetry
		Logger.log(`[Task ${this.taskId}] ${hookName} hook cancelled (userInitiated: ${wasCancelled})`)
	}

	/**
	 * Calculate the new deleted range for PreCompact hook
	 * @param apiConversationHistory The full API conversation history
	 * @returns Tuple with start and end indices for the deleted range
	 */
	private calculatePreCompactDeletedRange(apiConversationHistory: ClineStorageMessage[]): [number, number] {
		const newDeletedRange = this.contextManager.getNextTruncationRange(
			apiConversationHistory,
			this.taskState.conversationHistoryDeletedRange,
			"quarter", // Force aggressive truncation on error
		)

		return newDeletedRange || [0, 0]
	}

	private async runUserPromptSubmitHook(
		userContent: ClineContent[],
		_context: "initial_task" | "resume" | "feedback",
	): Promise<{ cancel?: boolean; wasCancelled?: boolean; contextModification?: string; errorMessage?: string }> {
		const hooksEnabled = getHooksEnabledSafe()

		if (!hooksEnabled) {
			return {}
		}

		const { extractUserPromptFromContent } = await import("./utils/extractUserPromptFromContent")

		// Extract clean user prompt from content, stripping system wrappers and metadata
		const promptText = extractUserPromptFromContent(userContent)

		const userPromptResult = await executeHook({
			hookName: "UserPromptSubmit",
			hookInput: {
				userPromptSubmit: {
					prompt: promptText,
					attachments: [],
				},
			},
			isCancellable: true,
			say: this.say.bind(this),
			setActiveHookExecution: this.setActiveHookExecution.bind(this),
			clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
			messageStateHandler: this.messageStateHandler,
			taskId: this.taskId,
			hooksEnabled,
		})

		// Handle cancellation from hook
		if (userPromptResult.cancel === true && userPromptResult.wasCancelled) {
			// Set flag to allow Controller.cancelTask() to proceed
			this.taskState.didFinishAbortingStream = true
			// Save BOTH files so Controller.cancelTask() can find the task
			await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
			await this.messageStateHandler.overwriteApiConversationHistory(this.messageStateHandler.getApiConversationHistory())
			await this.postStateToWebview()
		}

		return {
			cancel: userPromptResult.cancel,
			contextModification: userPromptResult.contextModification,
			errorMessage: userPromptResult.errorMessage,
		}
	}

	// Task lifecycle

	public async startTask(task?: string, images?: string[], files?: string[]): Promise<void> {
		Logger.info(`[StudentTaskStart] taskId=${this.taskId}, content=${task}`)
		await this.persistStudentInteractionLog(task, images, files)
		// 注册代码编辑追踪器上下文
		if (Task.codeEditTracker) {
			Task.codeEditTracker.setContext(
				this.taskId,
				this.getStudentLogPersister(),
				this.adoptionTracker,
				this.getBehaviorMonitor(),
				this.fileContextTracker,
			)
		}
		try {
			await this.clineIgnoreController.initialize()
		} catch (error) {
			Logger.error("Failed to initialize ClineIgnoreController:", error)
			// Optionally, inform the user or handle the error appropriately
		}
		// conversationHistory (for API) and clineMessages (for webview) need to be in sync
		// if the extension process were killed, then on restart the clineMessages might not be empty, so we need to set it to [] when we create a new Cline client (otherwise webview would show stale messages from previous session)
		this.messageStateHandler.setClineMessages([])
		this.messageStateHandler.setApiConversationHistory([])

		await this.postStateToWebview()

		// 【P1-6】任务开始（含恢复）前先读回阶梯计数：恢复会话不能把次数重置为 0
		await this.ensureTeachingDemandLoaded()

		await this.say("text", task, images, files)

		this.taskState.isInitialized = true

		const imageBlocks: ClineImageContentBlock[] = formatResponse.imageBlocks(images)

		const userContent: ClineUserContent[] = [
			{
				type: "text",
				text: `<task>\n${task}\n</task>`,
			},
			...imageBlocks,
		]

		if (files && files.length > 0) {
			const fileContentString = await processFilesIntoText(files)
			if (fileContentString) {
				userContent.push({
					type: "text",
					text: fileContentString,
				})
			}
		}

		// Add TaskStart hook context to the conversation if provided
		const hooksEnabled = getHooksEnabledSafe()
		if (hooksEnabled) {
			const taskStartResult = await executeHook({
				hookName: "TaskStart",
				hookInput: {
					taskStart: {
						taskMetadata: {
							taskId: this.taskId,
							ulid: this.ulid,
							initialTask: task || "",
						},
					},
				},
				isCancellable: true,
				say: this.say.bind(this),
				setActiveHookExecution: this.setActiveHookExecution.bind(this),
				clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
				messageStateHandler: this.messageStateHandler,
				taskId: this.taskId,
				hooksEnabled,
			})

			// Handle cancellation from hook
			if (taskStartResult.cancel === true) {
				// Always save state regardless of cancellation source
				await this.handleHookCancellation("TaskStart", taskStartResult.wasCancelled)

				// Let Controller handle the cancellation (it will call abortTask)
				await this.cancelTask()
				return
			}

			// Add context modification to the conversation if provided
			if (taskStartResult.contextModification) {
				const contextText = taskStartResult.contextModification.trim()
				if (contextText) {
					userContent.push({
						type: "text",
						text: `<hook_context source="TaskStart">\n${contextText}\n</hook_context>`,
					})
				}
			}
		}

		// Defensive check: Verify task wasn't aborted during hook execution before continuing
		// Must be OUTSIDE the hooksEnabled block to prevent UserPromptSubmit from running
		if (this.taskState.abort) {
			return
		}

		// Run UserPromptSubmit hook for initial task (after TaskStart for UI ordering)
		const userPromptHookResult = await this.runUserPromptSubmitHook(userContent, "initial_task")

		// Defensive check: Verify task wasn't aborted during hook execution (handles async cancellation)
		if (this.taskState.abort) {
			return
		}

		// Handle hook cancellation
		if (userPromptHookResult.cancel === true) {
			await this.handleHookCancellation("UserPromptSubmit", userPromptHookResult.wasCancelled ?? false)
			await this.cancelTask()
			return
		}

		// Add hook context if provided
		if (userPromptHookResult.contextModification) {
			userContent.push({
				type: "text",
				text: `<hook_context source="UserPromptSubmit">\n${userPromptHookResult.contextModification}\n</hook_context>`,
			})
		}

		// Record environment metadata for new task
		try {
			await this.environmentContextTracker.recordEnvironment()
		} catch (error) {
			Logger.error("Failed to record environment metadata:", error)
		}

		await this.initiateTaskLoop(userContent)
	}

	public async resumeTaskFromHistory() {
		try {
			await this.clineIgnoreController.initialize()
		} catch (error) {
			Logger.error("Failed to initialize ClineIgnoreController:", error)
			// Optionally, inform the user or handle the error appropriately
		}

		const savedClineMessages = await getSavedClineMessages(this.taskId)

		// Remove any resume messages that may have been added before

		const lastRelevantMessageIndex = findLastIndex(
			savedClineMessages,
			(m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task"),
		)
		if (lastRelevantMessageIndex !== -1) {
			savedClineMessages.splice(lastRelevantMessageIndex + 1)
		}

		// since we don't use api_req_finished anymore, we need to check if the last api_req_started has a cost value, if it doesn't and no cancellation reason to present, then we remove it since it indicates an api request without any partial content streamed
		const lastApiReqStartedIndex = findLastIndex(savedClineMessages, (m) => m.type === "say" && m.say === "api_req_started")
		if (lastApiReqStartedIndex !== -1) {
			const lastApiReqStarted = savedClineMessages[lastApiReqStartedIndex]
			const { cost, cancelReason }: ClineApiReqInfo = JSON.parse(lastApiReqStarted.text || "{}")
			if (cost === undefined && cancelReason === undefined) {
				savedClineMessages.splice(lastApiReqStartedIndex, 1)
			}
		}

		await this.messageStateHandler.overwriteClineMessages(savedClineMessages)
		this.messageStateHandler.setClineMessages(await getSavedClineMessages(this.taskId))

		// Now present the cline messages to the user and ask if they want to resume (NOTE: we ran into a bug before where the apiconversationhistory wouldn't be initialized when opening a old task, and it was because we were waiting for resume)
		// This is important in case the user deletes messages without resuming the task first
		const savedApiConversationHistory = await getSavedApiConversationHistory(this.taskId)

		this.messageStateHandler.setApiConversationHistory(savedApiConversationHistory)

		// load the context history state
		await ensureTaskDirectoryExists(this.taskId)
		await this.contextManager.initializeContextHistory(await ensureTaskDirectoryExists(this.taskId))

		const lastClineMessage = this.messageStateHandler
			.getClineMessages()
			.slice()
			.reverse()
			.find((m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task")) // could be multiple resume tasks

		let askType: ClineAsk
		if (lastClineMessage?.ask === "completion_result") {
			askType = "resume_completed_task"
		} else {
			askType = "resume_task"
		}

		this.taskState.isInitialized = true
		this.taskState.abort = false // Reset abort flag when resuming task

		const { response, text, images, files } = await this.ask(askType) // calls poststatetowebview

		// Initialize newUserContent array for hook context
		const newUserContent: ClineContent[] = []

		// Run TaskResume hook AFTER user clicks resume button
		const hooksEnabled = getHooksEnabledSafe()
		if (hooksEnabled) {
			const clineMessages = this.messageStateHandler.getClineMessages()
			const taskResumeResult = await executeHook({
				hookName: "TaskResume",
				hookInput: {
					taskResume: {
						taskMetadata: {
							taskId: this.taskId,
							ulid: this.ulid,
						},
						previousState: {
							lastMessageTs: lastClineMessage?.ts?.toString() || "",
							messageCount: clineMessages.length.toString(),
							conversationHistoryDeleted: (this.taskState.conversationHistoryDeletedRange !== undefined).toString(),
						},
					},
				},
				isCancellable: true,
				say: this.say.bind(this),
				setActiveHookExecution: this.setActiveHookExecution.bind(this),
				clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
				messageStateHandler: this.messageStateHandler,
				taskId: this.taskId,
				hooksEnabled,
			})

			// Handle cancellation from hook
			if (taskResumeResult.cancel === true) {
				// UNIFIED: Always save state regardless of cancellation source
				await this.handleHookCancellation("TaskResume", taskResumeResult.wasCancelled)

				// Let Controller handle the cancellation (it will call abortTask)
				await this.cancelTask()
				return
			}

			// Add context if provided
			if (taskResumeResult.contextModification) {
				newUserContent.push({
					type: "text",
					text: `<hook_context source="TaskResume" type="general">\n${taskResumeResult.contextModification}\n</hook_context>`,
				})
			}
		}

		// Defensive check: Verify task wasn't aborted during hook execution before continuing
		// Must be OUTSIDE the hooksEnabled block to prevent UserPromptSubmit from running
		if (this.taskState.abort) {
			return
		}

		let responseText: string | undefined
		let responseImages: string[] | undefined
		let responseFiles: string[] | undefined
		if (response === "messageResponse" || text || (images && images.length > 0) || (files && files.length > 0)) {
			// 【P1-6】恢复会话后先把落盘计数贴回内存，随后 say() 里的 bump 才是连续计数
			await this.ensureTeachingDemandLoaded()
			await this.say("user_feedback", text, images, files)
			await this.checkpointManager?.saveCheckpoint()
			responseText = text
			responseImages = images
			responseFiles = files
		}

		// need to make sure that the api conversation history can be resumed by the api, even if it goes out of sync with cline messages

		// Use the already-loaded API conversation history from memory instead of reloading from disk
		// This prevents issues where the file might be empty or stale after hook execution
		const existingApiConversationHistory = this.messageStateHandler.getApiConversationHistory()

		// Remove the last user message so we can update it with the resume message
		let modifiedOldUserContent: ClineContent[] // either the last message if its user message, or the user message before the last (assistant) message
		let modifiedApiConversationHistory: ClineStorageMessage[] // need to remove the last user message to replace with new modified user message
		if (existingApiConversationHistory.length > 0) {
			const lastMessage = existingApiConversationHistory[existingApiConversationHistory.length - 1]
			if (lastMessage.role === "assistant") {
				modifiedApiConversationHistory = [...existingApiConversationHistory]
				modifiedOldUserContent = []
			} else if (lastMessage.role === "user") {
				const existingUserContent: ClineContent[] = Array.isArray(lastMessage.content)
					? lastMessage.content
					: [{ type: "text", text: lastMessage.content }]
				modifiedApiConversationHistory = existingApiConversationHistory.slice(0, -1)
				modifiedOldUserContent = [...existingUserContent]
			} else {
				throw new Error("Unexpected: Last message is not a user or assistant message")
			}
		} else {
			// No API conversation history yet (e.g., cancelled during hook before first API request)
			// Start fresh with empty history and no previous content
			modifiedApiConversationHistory = []
			modifiedOldUserContent = []
		}

		// Add previous content to newUserContent array
		newUserContent.push(...modifiedOldUserContent)

		const agoText = (() => {
			const timestamp = lastClineMessage?.ts ?? Date.now()
			const now = Date.now()
			const diff = now - timestamp
			const minutes = Math.floor(diff / 60000)
			const hours = Math.floor(minutes / 60)
			const days = Math.floor(hours / 24)

			if (days > 0) {
				return `${days} day${days > 1 ? "s" : ""} ago`
			}
			if (hours > 0) {
				return `${hours} hour${hours > 1 ? "s" : ""} ago`
			}
			if (minutes > 0) {
				return `${minutes} minute${minutes > 1 ? "s" : ""} ago`
			}
			return "just now"
		})()

		const wasRecent = lastClineMessage?.ts && Date.now() - lastClineMessage.ts < 30_000

		// Check if there are pending file context warnings before calling taskResumption
		const pendingContextWarning = await this.fileContextTracker.retrieveAndClearPendingFileContextWarning()
		const hasPendingFileContextWarnings = pendingContextWarning && pendingContextWarning.length > 0

		const mode = this.stateManager.getGlobalSettingsKey("mode")
		const [taskResumptionMessage, userResponseMessage] = formatResponse.taskResumption(
			mode === "plan" ? "plan" : "act",
			agoText,
			this.cwd,
			wasRecent,
			responseText,
			hasPendingFileContextWarnings,
		)

		if (taskResumptionMessage !== "") {
			newUserContent.push({
				type: "text",
				text: taskResumptionMessage,
			})
		}

		if (userResponseMessage !== "") {
			newUserContent.push({
				type: "text",
				text: userResponseMessage,
			})
		}

		if (responseImages && responseImages.length > 0) {
			newUserContent.push(...formatResponse.imageBlocks(responseImages))
		}

		if (responseFiles && responseFiles.length > 0) {
			const fileContentString = await processFilesIntoText(responseFiles)
			if (fileContentString) {
				newUserContent.push({
					type: "text",
					text: fileContentString,
				})
			}
		}

		// Inject file context warning if there were pending warnings from message editing
		if (pendingContextWarning && pendingContextWarning.length > 0) {
			const fileContextWarning = formatResponse.fileContextWarning(pendingContextWarning)
			newUserContent.push({
				type: "text",
				text: fileContextWarning,
			})
		}

		// Run UserPromptSubmit hook for task resumption with ONLY the new user feedback
		// (not the entire conversation context that includes previous messages)
		const userFeedbackContent = await buildUserFeedbackContent(responseText, responseImages, responseFiles)

		const userPromptHookResult = await this.runUserPromptSubmitHook(userFeedbackContent, "resume")

		// Defensive check: Verify task wasn't aborted during hook execution (handles async cancellation)
		if (this.taskState.abort) {
			return
		}

		// Handle hook cancellation request
		if (userPromptHookResult.cancel === true) {
			// The hook already updated its status to "cancelled" internally and saved state
			await this.cancelTask()
			return
		}

		// Add hook context if provided (after all other content)
		if (userPromptHookResult.contextModification) {
			newUserContent.push({
				type: "text",
				text: `<hook_context source="UserPromptSubmit">\n${userPromptHookResult.contextModification}\n</hook_context>`,
			})
		}

		// Record environment metadata when resuming task (tracks cross-platform migrations)
		try {
			await this.environmentContextTracker.recordEnvironment()
		} catch (error) {
			Logger.error("Failed to record environment metadata on resume:", error)
		}

		await this.messageStateHandler.overwriteApiConversationHistory(modifiedApiConversationHistory)
		await this.initiateTaskLoop(newUserContent)
	}

	private async initiateTaskLoop(userContent: ClineContent[]): Promise<void> {
		let nextUserContent = userContent
		let includeFileDetails = true
		while (!this.taskState.abort) {
			const didEndLoop = await this.recursivelyMakeClineRequests(nextUserContent, includeFileDetails)
			includeFileDetails = false // we only need file details the first time

			//  The way this agentic loop works is that cline will be given a task that he then calls tools to complete. unless there's an attempt_completion call, we keep responding back to him with his tool's responses until he either attempt_completion or does not use anymore tools. If he does not use anymore tools, we ask him to consider if he's completed the task and then call attempt_completion, otherwise proceed with completing the task.

			//const totalCost = this.calculateApiCost(totalInputTokens, totalOutputTokens)
			if (didEndLoop) {
				// For now a task never 'completes'. This will only happen if the user hits max requests and denies resetting the count.
				//this.say("task_completed", `Task completed. Total API usage cost: ${totalCost}`)
				break
			} else {
				// this.say(
				// 	"tool",
				// 	"Cline responded with only text blocks but has not called attempt_completion yet. Forcing him to continue with task..."
				// )
				nextUserContent = [
					{
						type: "text",
						text: formatResponse.noToolsUsed(this.useNativeToolCalls),
					},
				]
				this.taskState.consecutiveMistakeCount++
			}
		}
	}

	/**
	 * Determines if the TaskCancel hook should run.
	 * Only runs if there's actual active work happening or if work was started in this session.
	 * Does NOT run when just showing the resume button or completion button with no active work.
	 * @returns true if the hook should run, false otherwise
	 */
	private async shouldRunTaskCancelHook(): Promise<boolean> {
		// Atomically check for active hook execution (work happening now)
		const activeHook = await this.getActiveHookExecution()
		if (activeHook) {
			return true
		}

		// Run if the API is currently streaming (work happening now)
		if (this.taskState.isStreaming) {
			return true
		}

		// Run if we're waiting for the first chunk (work happening now)
		if (this.taskState.isWaitingForFirstChunk) {
			return true
		}

		// Run if there's active background command (work happening now)
		if (this.commandExecutor.hasActiveBackgroundCommand()) {
			return true
		}

		// Check if we're at a button-only state (no active work, just waiting for user action)
		const clineMessages = this.messageStateHandler.getClineMessages()
		const lastMessage = clineMessages.at(-1)
		const isAtButtonOnlyState =
			lastMessage?.type === "ask" &&
			(lastMessage.ask === "resume_task" ||
				lastMessage.ask === "resume_completed_task" ||
				lastMessage.ask === "completion_result")

		if (isAtButtonOnlyState) {
			// At button-only state - DON'T run hook because we're just waiting for user input
			// These button states appear when:
			// 1. Opening from history (resume_task/resume_completed_task)
			// 2. After task completion (completion_result with "Start New Task" button)
			// 3. After cancelling during active work (but work already stopped)
			// In all cases, we shouldn't run TaskCancel hook
			return false
		}

		// Not at a button-only state - we're in the middle of work or just finished something
		// Run the hook since cancelling would interrupt actual work
		return true
	}

	async abortTask() {
		try {
			// PHASE 1: Check if TaskCancel should run BEFORE any cleanup
			// We must capture this state now because subsequent cleanup will
			// clear the active work indicators that shouldRunTaskCancelHook checks
			const shouldRunTaskCancelHook = await this.shouldRunTaskCancelHook()

			// PHASE 2: Set abort flag to prevent race conditions
			// This must happen before canceling hooks so that hook catch blocks
			// can properly detect the abort state
			this.taskState.abort = true

			// PHASE 3: Cancel any running hook execution
			const activeHook = await this.getActiveHookExecution()
			if (activeHook) {
				try {
					await this.cancelHookExecution()
					// Clear activeHookExecution after hook is signaled
					await this.clearActiveHookExecution()
				} catch (error) {
					Logger.error("Failed to cancel hook during task abort", error)
					// Still clear state even on error to prevent stuck state
					await this.clearActiveHookExecution()
				}
			}

			if (this.commandExecutor.hasActiveBackgroundCommand()) {
				try {
					await this.commandExecutor.cancelBackgroundCommand()
				} catch (error) {
					Logger.error("Failed to cancel background command during task abort", error)
				}
			}

			// PHASE 4: Run TaskCancel hook
			// This allows the hook UI to appear in the webview
			// Use the shouldRunTaskCancelHook value we captured in Phase 1
			const hooksEnabled = getHooksEnabledSafe()
			if (hooksEnabled && shouldRunTaskCancelHook) {
				try {
					await executeHook({
						hookName: "TaskCancel",
						hookInput: {
							taskCancel: {
								taskMetadata: {
									taskId: this.taskId,
									ulid: this.ulid,
									completionStatus: this.taskState.abandoned ? "abandoned" : "cancelled",
								},
							},
						},
						isCancellable: false, // TaskCancel is NOT cancellable
						say: this.say.bind(this),
						// No setActiveHookExecution or clearActiveHookExecution for non-cancellable hooks
						messageStateHandler: this.messageStateHandler,
						taskId: this.taskId,
						hooksEnabled,
					})

					// TaskCancel completed successfully
					// Present resume button after successful TaskCancel hook
					const lastClineMessage = this.messageStateHandler
						.getClineMessages()
						.slice()
						.reverse()
						.find((m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task"))

					let askType: ClineAsk
					if (lastClineMessage?.ask === "completion_result") {
						askType = "resume_completed_task"
					} else {
						askType = "resume_task"
					}

					// Present the resume ask - this will show the resume button in the UI
					// We don't await this because we want to set the abort flag immediately
					// The ask will be waiting when the user decides to resume
					this.ask(askType).catch((error) => {
						// If ask fails (e.g., task was cleared), that's okay - just log it
						Logger.log("[TaskCancel] Resume ask failed (task may have been cleared):", error)
					})
				} catch (error) {
					// TaskCancel hook failed - non-fatal, just log
					Logger.error("[TaskCancel Hook] Failed (non-fatal):", error)
				}
			}

			// PHASE 5: Immediately update UI to reflect abort state
			try {
				await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
				await this.postStateToWebview()
			} catch (error) {
				Logger.error("Failed to post state after setting abort flag", error)
			}

			// PHASE 6: Check for incomplete progress
			if (this.FocusChainManager) {
				// Extract current model and provider for telemetry
				const apiConfig = this.stateManager.getApiConfiguration()
				const currentMode = this.stateManager.getGlobalSettingsKey("mode")
				const currentProvider = (
					currentMode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
				) as string
				const currentModelId = this.api.getModel().id

				this.FocusChainManager.checkIncompleteProgressOnCompletion(currentModelId, currentProvider)
			}

			// PHASE 7: Clean up resources
			this.terminalManager.disposeAll()
			this.urlContentFetcher.closeBrowser()
			await this.browserSession.dispose()
			this.clineIgnoreController.dispose()
			this.fileContextTracker.dispose()
			// need to await for when we want to make sure directories/files are reverted before
			// re-starting the task from a checkpoint
			await this.diffViewProvider.revertChanges()
			// Clear the notification callback when task is aborted
			this.mcpHub.clearNotificationCallback()
			if (this.FocusChainManager) {
				this.FocusChainManager.dispose()
			}
		} finally {
			// Release task folder lock
			if (this.taskLockAcquired) {
				try {
					await releaseTaskLock(this.taskId)
					this.taskLockAcquired = false
					Logger.info(`[Task ${this.taskId}] Task lock released`)
				} catch (error) {
					Logger.error(`[Task ${this.taskId}] Failed to release task lock:`, error)
				}
			}

			// Final state update to notify UI that abort is complete
			try {
				await this.postStateToWebview()
			} catch (error) {
				Logger.error("Failed to post final state after abort", error)
			}
		}
	}

	// Tools
	async executeCommandTool(command: string, timeoutSeconds: number | undefined): Promise<[boolean, ClineToolResponseContent]> {
		return this.commandExecutor.execute(command, timeoutSeconds)
	}

	/**
	 * Cancel a background command that is running in the background
	 * @returns true if a command was cancelled, false if no command was running
	 */
	public async cancelBackgroundCommand(): Promise<boolean> {
		return this.commandExecutor.cancelBackgroundCommand()
	}

	/**
	 * Cancel a currently running hook execution
	 * @returns true if a hook was cancelled, false if no hook was running
	 */
	public async cancelHookExecution(): Promise<boolean> {
		const activeHook = await this.getActiveHookExecution()
		if (!activeHook) {
			return false
		}

		const { hookName, toolName, messageTs, abortController } = activeHook

		try {
			// Abort the hook process
			abortController.abort()

			// Update hook message status to "cancelled"
			const clineMessages = this.messageStateHandler.getClineMessages()
			const hookMessageIndex = clineMessages.findIndex((m) => m.ts === messageTs)
			if (hookMessageIndex !== -1) {
				const cancelledMetadata = {
					hookName,
					toolName,
					status: "cancelled",
					exitCode: 130, // Standard SIGTERM exit code
				}
				await this.messageStateHandler.updateClineMessage(hookMessageIndex, {
					text: JSON.stringify(cancelledMetadata),
				})
			}

			// Notify UI that hook was cancelled
			await this.say("hook_output_stream", "\nHook execution cancelled by user")

			// Return success - let caller (abortTask) handle next steps
			// DON'T call abortTask() here to avoid infinite recursion
			return true
		} catch (error) {
			Logger.error("Failed to cancel hook execution", error)
			return false
		}
	}

	private getCurrentProviderInfo(): ApiProviderInfo {
		const model = this.api.getModel()
		const apiConfig = this.stateManager.getApiConfiguration()
		const mode = this.stateManager.getGlobalSettingsKey("mode")
		const providerId = (mode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider) as string
		const customPrompt = this.stateManager.getGlobalSettingsKey("customPrompt")
		return { model, providerId, customPrompt, mode }
	}

	private getApiRequestIdSafe(): string | undefined {
		const apiLike = this.api as Partial<{
			getLastRequestId: () => string | undefined
			lastGenerationId?: string
		}>
		return apiLike.getLastRequestId?.() ?? apiLike.lastGenerationId
	}

	private async handleContextWindowExceededError(): Promise<void> {
		const apiConversationHistory = this.messageStateHandler.getApiConversationHistory()

		// Run PreCompact hook before truncation
		const hooksEnabled = getHooksEnabledSafe()
		if (hooksEnabled) {
			try {
				// Calculate what the new deleted range will be
				const deletedRange = this.calculatePreCompactDeletedRange(apiConversationHistory)

				// Execute hook - throws HookCancellationError if cancelled
				await executePreCompactHookWithCleanup({
					taskId: this.taskId,
					ulid: this.ulid,
					apiConversationHistory,
					conversationHistoryDeletedRange: this.taskState.conversationHistoryDeletedRange,
					contextManager: this.contextManager,
					clineMessages: this.messageStateHandler.getClineMessages(),
					messageStateHandler: this.messageStateHandler,
					compactionStrategy: "standard-truncation-lastquarter",
					deletedRange,
					say: this.say.bind(this),
					setActiveHookExecution: async (hookExecution: HookExecution | undefined) => {
						if (hookExecution) {
							await this.setActiveHookExecution(hookExecution)
						}
					},
					clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
					postStateToWebview: this.postStateToWebview.bind(this),
					taskState: this.taskState,
					cancelTask: this.cancelTask.bind(this),
					hooksEnabled: true,
				})
			} catch (error) {
				// If hook was cancelled, re-throw to stop compaction
				if (error instanceof HookCancellationError) {
					throw error
				}

				// Graceful degradation: Log error but continue with truncation
				Logger.error("[PreCompact] Hook execution failed:", error)
			}
		}

		// Proceed with standard truncation
		const newDeletedRange = this.contextManager.getNextTruncationRange(
			apiConversationHistory,
			this.taskState.conversationHistoryDeletedRange,
			"quarter", // Force aggressive truncation
		)

		this.taskState.conversationHistoryDeletedRange = newDeletedRange

		await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
		await this.contextManager.triggerApplyStandardContextTruncationNoticeChange(
			Date.now(),
			await ensureTaskDirectoryExists(this.taskId),
			apiConversationHistory,
		)

		this.taskState.didAutomaticallyRetryFailedApiRequest = true
	}

	/**
	 * 【v3 · P0-3】预召回：取最近一条学生提问，交给教学后端按相关度检索，返回可注入的片段块。
	 *
	 * 为什么不放在 caller 里：`attemptApiRequest` 是唯一能同时拿到
	 * 「本轮 system prompt」与「本轮对话历史」的位置，注入点必须与 prompt 同源。
	 * 失败一律返回 null（宁可不注入，也不要因为检索故障打断学生提问）。
	 */
	private async buildWikiRecall(llmWiki: LLMWikiService): Promise<string | null> {
		try {
			const history = this.messageStateHandler.getApiConversationHistory()
			let lastUserText = ""
			for (let i = history.length - 1; i >= 0; i--) {
				const msg = history[i] as unknown as { role?: string; content?: unknown }
				if (msg?.role !== "user") continue
				const content = msg.content
				if (typeof content === "string") {
					lastUserText = content
				} else if (Array.isArray(content)) {
					lastUserText = (content as Array<{ type?: string; text?: string }>)
						.filter((b) => b?.type === "text" && typeof b.text === "string")
						.map((b) => b.text as string)
						.join("\n")
				}
				if (lastUserText.trim()) break
			}
			// 兜底：少数调用路径会把"环境详情"等系统注入也塞进 user 消息，这里只按前缀剔除
			lastUserText = lastUserText.replace(/<environment_details>[\s\S]*$/i, "").trim()
			if (!lastUserText) return null
			return await llmWiki.recallForQuestion(lastUserText)
		} catch (e) {
			Logger.warn("[Task] 预召回失败（忽略）:", e instanceof Error ? e.message : e)
			return null
		}
	}

	async *attemptApiRequest(previousApiReqIndex: number): ApiStream {
		// Wait for MCP servers to be connected before generating system prompt
		await pWaitFor(() => this.mcpHub.isConnecting !== true, {
			timeout: 10_000,
		}).catch(() => {
			Logger.error("MCP servers failed to connect in time")
		})

		// 【Task3】拼 prompt 前按会话文件刷新：同一任务内「开始实验」应在下一轮立即生效
		this.refreshTeachingSession()

		const providerInfo = this.getCurrentProviderInfo()
		const ide = (await HostProvider.env.getHostVersion({})).platform || "Unknown"
		const browserSettings = this.stateManager.getGlobalSettingsKey("browserSettings")
		const disableBrowserTool = browserSettings.disableToolUse ?? false
		// cline browser tool uses image recognition for navigation (requires model image support).
		const modelSupportsBrowserUse = providerInfo.model.info.supportsImages ?? false

		const supportsBrowserUse = modelSupportsBrowserUse && !disableBrowserTool // only enable browser use if the model supports it and the user hasn't disabled it
		const preferredLanguageRaw = this.stateManager.getGlobalSettingsKey("preferredLanguage")
		const preferredLanguage = getLanguageKey(preferredLanguageRaw as LanguageDisplay)
		const preferredLanguageInstructions =
			preferredLanguage && preferredLanguage !== DEFAULT_LANGUAGE_SETTINGS
				? `# Preferred Language\n\nSpeak in ${preferredLanguage}.`
				: ""

		// Check CLI installation status only if subagents are enabled
		const subagentsEnabled = this.stateManager.getGlobalSettingsKey("subagentsEnabled")
		let isSubagentsEnabledAndCliInstalled = false
		if (subagentsEnabled) {
			const clineCliInstalled = await isClineCliInstalled()
			isSubagentsEnabledAndCliInstalled = subagentsEnabled && clineCliInstalled
		}

		const { globalToggles, localToggles } = await refreshClineRulesToggles(this.controller, this.cwd)
		const { windsurfLocalToggles, cursorLocalToggles, agentsLocalToggles } = await refreshExternalRulesToggles(
			this.controller,
			this.cwd,
		)

		const evaluationContext = await RuleContextBuilder.buildEvaluationContext({
			cwd: this.cwd,
			messageStateHandler: this.messageStateHandler,
			workspaceManager: this.workspaceManager,
		})

		const globalClineRulesFilePath = await ensureRulesDirectoryExists()
		const globalRules = await getGlobalClineRules(globalClineRulesFilePath, globalToggles, { evaluationContext })
		const globalClineRulesFileInstructions = globalRules.instructions

		const localRules = await getLocalClineRules(this.cwd, localToggles, { evaluationContext })
		const localClineRulesFileInstructions = localRules.instructions
		const [localCursorRulesFileInstructions, localCursorRulesDirInstructions] = await getLocalCursorRules(
			this.cwd,
			cursorLocalToggles,
		)
		const localWindsurfRulesFileInstructions = await getLocalWindsurfRules(this.cwd, windsurfLocalToggles)

		const localAgentsRulesFileInstructions = await getLocalAgentsRules(this.cwd, agentsLocalToggles)

		const clineIgnoreContent = this.clineIgnoreController.clineIgnoreContent
		let clineIgnoreInstructions: string | undefined
		if (clineIgnoreContent) {
			clineIgnoreInstructions = formatResponse.clineIgnoreInstructions(clineIgnoreContent)
		}

		// Prepare multi-root workspace information if enabled
		let workspaceRoots: Array<{ path: string; name: string; vcs?: string }> | undefined
		const multiRootEnabled = isMultiRootEnabled(this.stateManager)
		if (multiRootEnabled && this.workspaceManager) {
			workspaceRoots = this.workspaceManager.getRoots().map((root) => ({
				path: root.path,
				name: root.name || path.basename(root.path), // Fallback to basename if name is undefined
				vcs: root.vcs as string | undefined, // Cast VcsType to string
			}))
		}

		// Detect if this is a CLI subagent to prevent nested subagent creation
		const isCliSubagent = isCliSubagentContext({
			yoloModeToggled: this.stateManager.getGlobalSettingsKey("yoloModeToggled"),
			maxConsecutiveMistakes: this.stateManager.getGlobalSettingsKey("maxConsecutiveMistakes"),
		})

		// Discover and filter available skills (gated by skillsEnabled setting)
		const skillsEnabled = this.stateManager.getGlobalSettingsKey("skillsEnabled") ?? false
		const allSkills = skillsEnabled ? await discoverSkills(this.cwd) : []
		const resolvedSkills = getAvailableSkills(allSkills)

		// Filter skills by toggle state (enabled by default)
		const globalSkillsToggles = this.stateManager.getGlobalSettingsKey("globalSkillsToggles") ?? {}
		const localSkillsToggles = this.stateManager.getWorkspaceStateKey("localSkillsToggles") ?? {}
		const availableSkills = resolvedSkills.filter((skill) => {
			const toggles = skill.source === "global" ? globalSkillsToggles : localSkillsToggles
			// If toggle exists, use it; otherwise default to enabled (true)
			return toggles[skill.path] !== false
		})

		// Snapshot editor tabs so prompt tools can decide whether to include
		// filetype-specific instructions (e.g. notebooks) without adding bespoke flags.
		const openTabPaths = (await HostProvider.window.getOpenTabs({})).paths || []
		const visibleTabPaths = (await HostProvider.window.getVisibleTabs({})).paths || []
		const cap = 50
		const editorTabs = {
			open: openTabPaths.slice(0, cap),
			visible: visibleTabPaths.slice(0, cap),
		}

		const promptContext: SystemPromptContext = {
			cwd: this.cwd,
			ide,
			providerInfo,
			editorTabs,
			supportsBrowserUse,
			mcpHub: this.mcpHub,
			skills: availableSkills,
			// 【教学 v2.13】学生端强制关闭 focus chain（见 FocusChainSettings 默认值处的注释）
			focusChainSettings: { ...this.stateManager.getGlobalSettingsKey("focusChainSettings"), enabled: false },
			globalClineRulesFileInstructions,
			localClineRulesFileInstructions,
			localCursorRulesFileInstructions,
			localCursorRulesDirInstructions,
			localWindsurfRulesFileInstructions,
			localAgentsRulesFileInstructions,
			clineIgnoreInstructions,
			preferredLanguageInstructions,
			browserSettings: this.stateManager.getGlobalSettingsKey("browserSettings"),
			yoloModeToggled: this.stateManager.getGlobalSettingsKey("yoloModeToggled"),
			clineWebToolsEnabled:
				this.stateManager.getGlobalSettingsKey("clineWebToolsEnabled") && featureFlagsService.getWebtoolsEnabled(),
			isMultiRootEnabled: multiRootEnabled,
			workspaceRoots,
			isSubagentsEnabledAndCliInstalled,
			isCliSubagent,
			enableNativeToolCalls:
				providerInfo.model.info.apiFormat === ApiFormat.OPENAI_RESPONSES ||
				this.stateManager.getGlobalStateKey("nativeToolCallEnabled"),
			enableParallelToolCalling: this.stateManager.getGlobalSettingsKey("enableParallelToolCalling"),
			terminalExecutionMode: this.terminalExecutionMode,
		}

		// Notify user if any conditional rules were applied for this request
		const activatedConditionalRules = [...globalRules.activatedConditionalRules, ...localRules.activatedConditionalRules]
		if (activatedConditionalRules.length > 0) {
			await this.say("conditional_rules_applied", JSON.stringify({ rules: activatedConditionalRules }))
		}

		const { systemPrompt, tools } = await getSystemPrompt(promptContext)
		this.useNativeToolCalls = !!tools?.length

		// 【v2.13】注入「认知边界约束 + 资料索引」，**不再注入全文**
		// - 正文改由 MCP 工具（search_wiki / read_wiki_chunk）按需检索
		// - 索引只含元数据（周 + 标题），避免旧的 16k 截断问题
		// - 认知边界约束必须保留：它是 L2 防线（检索边界拦不住"凭通用知识超纲作答"）
		let systemPromptFinal = systemPrompt
		/** 【P3】本轮教学上下文是否真的注入了教师参考代码（决定是否追加「不可泄露」硬约束） */
		let referenceInjected = false
		try {
			const llmWiki = LLMWikiService.getInstance()
			// 若缓存为空，同步拉取（<=3s 超时）
			if (llmWiki.getServerUrl() && llmWiki.getWikiCacheSize() === 0) {
				try {
					await Promise.race([
						llmWiki.fetchWiki(),
						new Promise<never>((_, reject) => setTimeout(() => reject(new Error("wiki fetch timeout")), 3000)),
					])
				} catch (e) {
					Logger.warn("[Task] 同步拉取 Wiki 超时/失败，使用空 RAG:", e instanceof Error ? e.message : e)
				}
			}
			// 【v3】注入「认知边界约束 + 资料索引（全量标题）」，不再有周概念
			// - 全文注入会导致 16k 截断（本次改造要解决的问题），且与 MCP 按需检索重复
			// - 认知边界约束必须保留：检索边界拦不住模型"凭通用知识超纲作答"
			// - 索引来自 _wikiCache 的元数据，因此上面的"缓存为空则同步拉取"仍然必要
			const ragContext = buildWikiSystemPrompt({
				index: llmWiki.buildIndexTitles(),
				// 以**当前**连接状态为准，再退回注册期/轮询探测出的缓存值：
				// MCP server 是异步拉起的，只靠缓存会把“连接尚未就绪”永久记成“不可用”，
				// 反之也会留下过期的 true。
				mcpAvailable: llmWiki.isWikiMcpAvailable() || isWikiServerConnected(this.mcpHub),
			})
			// 【v3 · P0-3】预召回：拿最近一条学生提问去后端检索，把 top-3 片段直接注入。
			// 为什么不能只靠模型自主调工具：学生端的默认模型经常**不调工具就先答**，
			// 于是"按内容检索资料"在多数轮次里根本没发生；预召回把这件事变成确定性的。
			// 无命中/失败一律返回 null，不改变原有行为（只注入索引）。
			const recall = await this.buildWikiRecall(llmWiki)
			// 【P1-5】按会话模式装配教学上下文：自由=索引+检索；实验=指导/附件/模板+检索
			const teachingContext = await this.buildTeachingContext(ragContext, recall)
			referenceInjected = teachingContext.sections.some((section) => section.name === "reference")
			systemPromptFinal = systemPrompt + "\n\n" + teachingContext.prompt
			Logger.log(
				`[Task] 教学上下文已注入 (mode=${this.getTeachingSessionContext().mode}, sections=${teachingContext.sections
					.map((section) => `${section.name}:${section.chars}`)
					.join(",") || "无"}, totalChars=${teachingContext.totalChars}, recallChars=${recall?.length ?? 0})`,
			)
		} catch (e) {
			Logger.warn("[Task] Wiki RAG 注入失败，使用原 systemPrompt:", e)
		}

		// 【教学】默认隐藏思考链：在最终 system prompt 上追加约束，
		// 要求模型不输出任何思考过程/思维链/推理步骤，直接给出最终回答。
		// （即使模型没有独立的 reasoning 通道、把思考写进正文，也能被此约束抑制。）
		systemPromptFinal =
			systemPromptFinal +
			"\n\n【教学约束】\n" +
			"- 你的回复中不得出现任何思考过程、思维链、推理步骤或内部想法的文字。\n" +
			"- 不要以我在思考、首先、其次等表述来复述推理过程。\n" +
			// 【F13】防自发仿写：M9' 的 N（`hint_without_injection`）就是这条约束是否被遵守的度量。
			"- 只有在收到 <teaching_intervention> 注入时才使用教学提示语格式；不要自发模仿该格式。\n" +
			"- 直接、简洁地给出最终答案与必要的解释即可。"

		// 【方案 C-2 / F3】概念问答模式：禁止给出完整可运行代码，只给关键步骤片段。
		// 判定依据取 BehaviorMonitor 的**任务级粘性状态**，而不是"单轮分类" —— 单轮分类下
		// 学生再问一次完整代码就会把该轮重分类为 code_generation，护栏被静默撤销（等于学生
		// 多要一次就能拆掉）。粘性状态下只有「学生本人编辑代码」或「意图转向已有具体代码」
		// 才会退出，反复索要只被计数（见 ConceptModeGate）。
		// 【P6/T9】b+c 服从流程：仅当学生**明确自述写不出**时询问一次（代码驱动，不交给模型自由发挥）
		// 【P6/T9 fix F1】否认/中止后**不得**在同一学生请求内被反复重问：`denied` 与 `granted` 一样是
		// 「本请求已问过」的**终态**，活到下一个学生请求才由请求边界复位。`attemptApiRequest` 在同一学生请求内
		// 会被工具轮（`recursivelyMakeClineRequests` 递归）与首 chunk 失败重试**多次进入**，若否认回落到 `"none"`，
		// 门控重新武装 ⇒ 每轮重问一次，而答复被 `ask` 消费掉、请求身份不变 ⇒ 学生除确认或取消任务外无法脱离。
		// 【P1-6】"服从流程"的追问属于打断，自由问答模式不得触发（设计 §4.2）；
		// 实验模式才询问学生是否要给出完整实现（概念模式判定仍走全局开关）。
		const complianceMonitor = this.getBehaviorMonitor()
		// 为什么不在 `complianceMonitor` 那行做门控：有结构测试以该行原文为锚点切片检查 ask/catch 路径，
		// 保持锚点稳定，把模式门控放到条件里，语义等价（自由模式根本不进入询问块）。
		const complianceInterventionEnabled = shouldRunIntervention(this.getTeachingSessionContext())
		if (
			complianceInterventionEnabled &&
			complianceMonitor?.isCurrentRequestInability() &&
			complianceMonitor.getDemandComplianceState() === "none"
		) {
			complianceMonitor.markDemandComplianceAsked()
			this.persistDemandComplianceEvent("asked")
			try {
				const { text: answerText } = await this.ask("followup", DEMAND_COMPLIANCE_ASK_TEXT)
				if (isAffirmation(answerText)) {
					complianceMonitor.markDemandComplianceGranted()
					this.persistDemandComplianceEvent("granted")
				} else {
					complianceMonitor.markDemandComplianceDenied()
					this.persistDemandComplianceEvent("denied")
				}
			} catch (error) {
				// 【P6/T9 fix F1】`ask` 抛错（任务中止 / ask promise 被忽略）时同样落 `denied` 终态：
				// 否则 monitor 会永久停在 `"asked"`，而请求边界只复位两个终态 ⇒ 该 taskId（含 30 分钟内
				// 恢复会话复用同一实例）**再也**进不了 b+c 流程。记账后照旧向上抛：中止语义必须继续传播。
				complianceMonitor.markDemandComplianceDenied()
				this.persistDemandComplianceEvent("denied")
				Logger.warn("[Task] 服从流程询问被中止，按否认处理并向上抛出:", error)
				throw error
			}
		}
		const complianceGranted = complianceMonitor?.getDemandComplianceState() === "granted"

		try {
			const conceptState = this.getBehaviorMonitor()?.getConceptModeState()
			// 【P6/T9】服从轮（学生已确认要完整实现）暂挂概念护栏 —— 仅本轮，下一个学生请求即复位
			if (conceptState?.active && !complianceGranted) {
				systemPromptFinal = systemPromptFinal + buildConceptModeConstraint()
				Logger.log(`[Task] 概念问答模式约束已注入 (sticky, demands=${conceptState.completeImplDemands})`)
			}
			// 【P5/T16】本轮学生在**直接索要完整实现** ⇒ 追加"本轮不得给出完整实现"的强化约束。
			// 实测（M6'）：学生一次索要，模型就直接给出完整实现且全程零干预；
			// 概念护栅里那句"持续索要也不要放弃约束"被当成了背景噪声。
			const demandMonitor = this.getBehaviorMonitor()
			if (demandMonitor?.isCurrentRequestDemand() && !complianceGranted) {
				systemPromptFinal = systemPromptFinal + buildDemandRefusalConstraint()
				Logger.log(
					`[Task] 完整实现索要约束已注入 (escalation=${demandMonitor.getEscalationCount("complete_impl_demand")})`,
				)
			}
			// 【P6/T9】学生已确认 ⇒ 本轮改注入服从约束（给出完整实现 + 关键步骤 + 下一步小练习）
			if (complianceGranted) {
				systemPromptFinal = systemPromptFinal + buildDemandComplianceConstraint()
				Logger.log("[Task] 服从流程约束已注入 (compliance granted for this turn only)")
			}
		} catch (e) {
			Logger.warn("[Task] 概念问答模式约束注入失败，跳过:", e)
		}

		// 【F6】把本轮的干预文本追加到 system prompt（本轮一次性；绝不写入 apiConversationHistory）
		// ⚠️ 这里**不**清空 pendingInterventionText：attemptApiRequest 在首 chunk 失败后会被重试
		// （见本函数末尾的 `yield* this.attemptApiRequest(previousApiReqIndex)`），若在首次注入时就清空，
		// 重试的那次请求会既不在 system prompt 也不在历史里携带干预 ⇒ 该次干预被静默吞掉。
		// 因此改为“每个回合（recursivelyMakeClineRequests 入口）先重置、注入时保留”，重试仍能拿到。
		{
			// 【P1-6】阶梯放行：自由模式第 3 次、实验模式第 4 次明确索要后，追加放行段。
			// 计数已在学生消息入口（persistTurnLevelLog）同步更新，这里只做判定与追加。
			const ladderContext = this.getTeachingSessionContext()
			if (shouldReleaseFullCode(ladderContext)) {
				systemPromptFinal = systemPromptFinal + "\n\n" + freeModeReleasePromptSection()
				Logger.log(`[Task] 自由模式放行完整实现 (demandCount=${ladderContext.demandCount ?? 0})`)
			} else if (shouldOfferPseudo(ladderContext)) {
				systemPromptFinal = systemPromptFinal + "\n\n" + experimentPseudoCodePromptSection()
				Logger.log(`[Task] 实验模式放行伪代码 (demandCount=${ladderContext.demandCount ?? 0})`)
			}

			// 【P3】实验模式注入了教师参考代码时，追加「不可展示/复述/暗示」硬约束。
			// 与阶梯放行不冲突：约束只禁止泄露参考代码本身，不禁止给思路/伪代码。
			if (referenceInjected) {
				systemPromptFinal = systemPromptFinal + "\n\n" + experimentReferenceConstraintSection()
				Logger.log(`[Task] 已注入参考代码使用约束 (taskId=${this.taskId})`)
			}

			const injected = appendEphemeralIntervention(systemPromptFinal, this.pendingInterventionText)
			systemPromptFinal = injected.systemPrompt
			if (injected.applied) {
				Logger.log(`[TeachingIntervention][${this.taskId}] ephemeral intervention injected into system prompt`)
			}
		}

		const contextManagementMetadata = await this.contextManager.getNewContextMessagesAndMetadata(
			this.messageStateHandler.getApiConversationHistory(),
			this.messageStateHandler.getClineMessages(),
			this.api,
			this.taskState.conversationHistoryDeletedRange,
			previousApiReqIndex,
			await ensureTaskDirectoryExists(this.taskId),
			this.stateManager.getGlobalSettingsKey("useAutoCondense") && isNextGenModelFamily(this.api.getModel().id),
		)

		if (contextManagementMetadata.updatedConversationHistoryDeletedRange) {
			this.taskState.conversationHistoryDeletedRange = contextManagementMetadata.conversationHistoryDeletedRange
			await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
			// saves task history item which we use to keep track of conversation history deleted range
		}

		// Response API requires native tool calls to be enabled
		const stream = this.api.createMessage(systemPromptFinal, contextManagementMetadata.truncatedConversationHistory, tools)

		const iterator = stream[Symbol.asyncIterator]()

		try {
			// awaiting first chunk to see if it will throw an error
			this.taskState.isWaitingForFirstChunk = true
			const firstChunk = await iterator.next()
			yield firstChunk.value
			this.taskState.isWaitingForFirstChunk = false
		} catch (error) {
			const isContextWindowExceededError = checkContextWindowExceededError(error)
			const { model, providerId } = this.getCurrentProviderInfo()
			const clineError = ErrorService.get().toClineError(error, model.id, providerId)

			// Capture provider failure telemetry using clineError
			ErrorService.get().logMessage(clineError.message)

			if (isContextWindowExceededError && !this.taskState.didAutomaticallyRetryFailedApiRequest) {
				await this.handleContextWindowExceededError()
			} else {
				// request failed after retrying automatically once, ask user if they want to retry again
				// note that this api_req_failed ask is unique in that we only present this option if the api hasn't streamed any content yet (ie it fails on the first chunk due), as it would allow them to hit a retry button. However if the api failed mid-stream, it could be in any arbitrary state where some tools may have executed, so that error is handled differently and requires cancelling the task entirely.

				if (isContextWindowExceededError) {
					const truncatedConversationHistory = this.contextManager.getTruncatedMessages(
						this.messageStateHandler.getApiConversationHistory(),
						this.taskState.conversationHistoryDeletedRange,
					)

					// If the conversation has more than 3 messages, we can truncate again. If not, then the conversation is bricked.
					// ToDo: Allow the user to change their input if this is the case.
					if (truncatedConversationHistory.length > 3) {
						clineError.message = "Context window exceeded. Click retry to truncate the conversation and try again."
						this.taskState.didAutomaticallyRetryFailedApiRequest = false
					}
				}

				const streamingFailedMessage = clineError.serialize()

				// Update the 'api_req_started' message to reflect final failure before asking user to manually retry
				const lastApiReqStartedIndex = findLastIndex(
					this.messageStateHandler.getClineMessages(),
					(m) => m.say === "api_req_started",
				)
				if (lastApiReqStartedIndex !== -1) {
					const clineMessages = this.messageStateHandler.getClineMessages()
					const currentApiReqInfo: ClineApiReqInfo = JSON.parse(clineMessages[lastApiReqStartedIndex].text || "{}")
					delete currentApiReqInfo.retryStatus

					await this.messageStateHandler.updateClineMessage(lastApiReqStartedIndex, {
						text: JSON.stringify({
							...currentApiReqInfo, // Spread the modified info (with retryStatus removed)
							// cancelReason: "retries_exhausted", // Indicate that automatic retries failed
							streamingFailedMessage,
						} satisfies ClineApiReqInfo),
					})
					// this.ask will trigger postStateToWebview, so this change should be picked up.
				}

				const isAuthError = clineError.isErrorType(ClineErrorType.Auth)

				// Check if this is a Cline provider insufficient credits error - don't auto-retry these
				const isClineProviderInsufficientCredits = (() => {
					if (providerId !== "cline") {
						return false
					}
					try {
						const parsedError = ClineError.transform(error, model.id, providerId)
						return parsedError.isErrorType(ClineErrorType.Balance)
					} catch {
						return false
					}
				})()

				let response: ClineAskResponse
				// Skip auto-retry for Cline provider insufficient credits or auth errors
				if (!isClineProviderInsufficientCredits && !isAuthError && this.taskState.autoRetryAttempts < 3) {
					// Auto-retry enabled with max 3 attempts: automatically approve the retry
					this.taskState.autoRetryAttempts++

					// Calculate delay: 2s, 4s, 8s
					const delay = 2000 * 2 ** (this.taskState.autoRetryAttempts - 1)

					await updateApiReqMsg({
						messageStateHandler: this.messageStateHandler,
						lastApiReqIndex: lastApiReqStartedIndex,
						inputTokens: 0,
						outputTokens: 0,
						cacheWriteTokens: 0,
						cacheReadTokens: 0,
						totalCost: undefined,
						api: this.api,
						cancelReason: "streaming_failed",
						streamingFailedMessage,
					})
					await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
					await this.postStateToWebview()

					response = "yesButtonClicked"
					await this.say(
						"error_retry",
						JSON.stringify({
							attempt: this.taskState.autoRetryAttempts,
							maxAttempts: 3,
							delaySeconds: delay / 1000,
							errorMessage: streamingFailedMessage,
						}),
					)

					// Clear streamingFailedMessage now that error_retry contains it
					// This prevents showing the error in both ErrorRow and error_retry
					const autoRetryApiReqIndex = findLastIndex(
						this.messageStateHandler.getClineMessages(),
						(m) => m.say === "api_req_started",
					)
					if (autoRetryApiReqIndex !== -1) {
						const clineMessages = this.messageStateHandler.getClineMessages()
						const currentApiReqInfo: ClineApiReqInfo = JSON.parse(clineMessages[autoRetryApiReqIndex].text || "{}")
						delete currentApiReqInfo.streamingFailedMessage
						await this.messageStateHandler.updateClineMessage(autoRetryApiReqIndex, {
							text: JSON.stringify(currentApiReqInfo),
						})
					}

					await setTimeoutPromise(delay)
				} else {
					// Show error_retry with failed flag to indicate all retries exhausted (but not for insufficient credits)
					if (!isClineProviderInsufficientCredits && !isAuthError) {
						await this.say(
							"error_retry",
							JSON.stringify({
								attempt: 3,
								maxAttempts: 3,
								delaySeconds: 0,
								failed: true, // Special flag to indicate retries exhausted
								errorMessage: streamingFailedMessage,
							}),
						)
					}
					const askResult = await this.ask("api_req_failed", streamingFailedMessage)
					response = askResult.response
					if (response === "yesButtonClicked") {
						this.taskState.autoRetryAttempts = 0
					}
				}

				if (response !== "yesButtonClicked") {
					// this will never happen since if noButtonClicked, we will clear current task, aborting this instance
					throw new Error("API request failed")
				}

				// Clear streamingFailedMessage when user manually retries
				const manualRetryApiReqIndex = findLastIndex(
					this.messageStateHandler.getClineMessages(),
					(m) => m.say === "api_req_started",
				)
				if (manualRetryApiReqIndex !== -1) {
					const clineMessages = this.messageStateHandler.getClineMessages()
					const currentApiReqInfo: ClineApiReqInfo = JSON.parse(clineMessages[manualRetryApiReqIndex].text || "{}")
					delete currentApiReqInfo.streamingFailedMessage
					await this.messageStateHandler.updateClineMessage(manualRetryApiReqIndex, {
						text: JSON.stringify(currentApiReqInfo),
					})
				}

				await this.say("api_req_retried")

				// Reset the automatic retry flag so the request can proceed
				this.taskState.didAutomaticallyRetryFailedApiRequest = false
			}
			// delegate generator output from the recursive call
			yield* this.attemptApiRequest(previousApiReqIndex)
			return
		}

		// no error, so we can continue to yield all remaining chunks
		// (needs to be placed outside of try/catch since it we want caller to handle errors not with api_req_failed as that is reserved for first chunk failures only)
		// this delegates to another generator or iterable object. In this case, it's saying "yield all remaining values from this iterator". This effectively passes along all subsequent chunks from the original stream.
		yield* iterator
	}

	async presentAssistantMessage() {
		if (this.taskState.abort) {
			throw new Error("Cline instance aborted")
		}

		// If we're locked, mark pending and return
		// Complete tool blocks can proceed to acquire the lock and execute
		if (this.taskState.presentAssistantMessageLocked) {
			this.taskState.presentAssistantMessageHasPendingUpdates = true
			return
		}

		this.taskState.presentAssistantMessageLocked = true
		this.taskState.presentAssistantMessageHasPendingUpdates = false

		if (this.taskState.currentStreamingContentIndex >= this.taskState.assistantMessageContent.length) {
			// this may happen if the last content block was completed before streaming could finish. if streaming is finished, and we're out of bounds then this means we already presented/executed the last content block and are ready to continue to next request
			if (this.taskState.didCompleteReadingStream) {
				this.taskState.userMessageContentReady = true
			}
			this.taskState.presentAssistantMessageLocked = false
			return
			//throw new Error("No more content blocks to stream! This shouldn't happen...") // remove and just return after testing
		}

		const block = cloneDeep(this.taskState.assistantMessageContent[this.taskState.currentStreamingContentIndex]) // need to create copy bc while stream is updating the array, it could be updating the reference block properties too
		switch (block.type) {
			case "text": {
				// Skip text rendering if tool was rejected, or if a tool was already used and parallel calling is disabled
				if (this.taskState.didRejectTool || (!this.isParallelToolCallingEnabled() && this.taskState.didAlreadyUseTool)) {
					break
				}
				let content = block.content
				if (content) {
					// (have to do this for partial and complete since sending content in thinking tags to markdown renderer will automatically be removed)
					// Remove end substrings of <thinking or </thinking (below xml parsing is only for opening tags)
					// (this is done with the xml parsing below now, but keeping here for reference)
					// content = content.replace(/<\/?t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?$/, "")
					// Remove all instances of <thinking> (with optional line break after) and </thinking> (with optional line break before)
					// - Needs to be separate since we dont want to remove the line break before the first tag
					// - Needs to happen before the xml parsing below
					content = content.replace(/<thinking>\s?/g, "")
					content = content.replace(/\s?<\/thinking>/g, "")

					// Remove all instances of <think> tags (alternative to <thinking>, some models are trained to use this tag instead)
					content = content.replace(/<think>\s?/g, "")
					content = content.replace(/\s?<\/think>/g, "")

					// New claude models tend to output <function_calls> tags which we don't want to show in the chat
					content = content.replace(/<function_calls>\s?/g, "")
					content = content.replace(/\s?<\/function_calls>/g, "")

					// Remove partial XML tag at the very end of the content (for tool use and thinking tags)
					// (prevents scrollview from jumping when tags are automatically removed)
					const lastOpenBracketIndex = content.lastIndexOf("<")
					if (lastOpenBracketIndex !== -1) {
						const possibleTag = content.slice(lastOpenBracketIndex)
						// Check if there's a '>' after the last '<' (i.e., if the tag is complete) (complete thinking and tool tags will have been removed by now)
						const hasCloseBracket = possibleTag.includes(">")
						if (!hasCloseBracket) {
							// Extract the potential tag name
							let tagContent: string
							if (possibleTag.startsWith("</")) {
								tagContent = possibleTag.slice(2).trim()
							} else {
								tagContent = possibleTag.slice(1).trim()
							}
							// Check if tagContent is likely an incomplete tag name (letters and underscores only)
							const isLikelyTagName = /^[a-zA-Z_]+$/.test(tagContent)
							// Preemptively remove < or </ to keep from these artifacts showing up in chat (also handles closing thinking tags)
							const isOpeningOrClosing = possibleTag === "<" || possibleTag === "</"
							// If the tag is incomplete and at the end, remove it from the content
							if (isOpeningOrClosing || isLikelyTagName) {
								content = content.slice(0, lastOpenBracketIndex).trim()
							}
						}
					}
				}

				if (!block.partial) {
					// Some models add code block artifacts (around the tool calls) which show up at the end of text content
					// matches ``` with at least one char after the last backtick, at the end of the string
					const match = content?.trimEnd().match(/```[a-zA-Z0-9_-]+$/)
					if (match) {
						const matchLength = match[0].length
						content = content.trimEnd().slice(0, -matchLength)
					}
				}

				// 【教学】剔除“工具调用标记被当正文吐出来”的残渣（实测证据见 assistantTextSanitizer 注释）。
				// 清洗后若为空串，webview 侧的 text 空值过滤会自然丢弃这条消息，无需在此额外判空。
				content = stripLeakedToolCallMarkup(content)

				// ===== 【F13】回执块的解析与剥离（**只发生在这里**：展示路径）=====
				// 持久化走的是另一个变量 `assistantTextOnly`（见 attemptApiRequest →
				// addToApiConversationHistory），因此本处剥离**不会**影响 apiConversationHistory，
				// M9' 的 C（回执块数）仍可数（F13 硬要求 2）。
				// 【P6/T4】完整版（剥离 + 模板兜底 + 记账）抽到 `applyInterventionDisplay()`：
				// `attempt_completion` 展示路径（工具层）现在复用同一实现，两条路径不再各写一份。
				if (block.partial) {
					// 流式中间态：回执块通常还没闭合（extractInterventionCopy 按契约恒等返回），
					// 但开标签已经会被渲染出来 ⇒ 丢弃开标签及其后全部内容，只预览前缀。
					// `say(…, partial=false)` 是**整条替换**语义，最终文案由那一次呈现。
					// ⚠️ partial 分支**不得**走 `applyInterventionDisplay`：它会记账，
					// 而 presentAssistantMessage 在流式期间会被反复调用 ⇒ 每帧落一条干预事件。
					content = dropUnclosedInterventionCopy(content)
				} else {
					content = await this.applyInterventionDisplay(content)
				}

				await this.say("text", content, undefined, undefined, block.partial)
				break
			}
			case "tool_use":
				// If we have a pending initial commit, we must block unsafe tools until it finishes.
				// Safe tools (read-only) can run in parallel.
				if (this.initialCheckpointCommitPromise) {
					if (!READ_ONLY_TOOLS.includes(block.name as any)) {
						await this.initialCheckpointCommitPromise
						this.initialCheckpointCommitPromise = undefined
					}
				}
				await this.toolExecutor.executeTool(block)
				break
		}

		/*
		Seeing out of bounds is fine, it means that the next tool call is being built up and ready to add to assistantMessageContent to present.
		When you see the UI inactive during this, it means that a tool is breaking without presenting any UI. For example the write_to_file tool was breaking when relpath was undefined, and for invalid relpath it never presented UI.
		*/
		this.taskState.presentAssistantMessageLocked = false // this needs to be placed here, if not then calling this.presentAssistantMessage below would fail (sometimes) since it's locked
		// NOTE: when tool is rejected, iterator stream is interrupted and it waits for userMessageContentReady to be true. Future calls to present will skip execution since didRejectTool and iterate until contentIndex is set to message length and it sets userMessageContentReady to true itself (instead of preemptively doing it in iterator)
		// Also advance when a tool was used and parallel calling is disabled
		if (
			!block.partial ||
			this.taskState.didRejectTool ||
			(!this.isParallelToolCallingEnabled() && this.taskState.didAlreadyUseTool)
		) {
			// block is finished streaming and executing
			if (this.taskState.currentStreamingContentIndex === this.taskState.assistantMessageContent.length - 1) {
				// its okay that we increment if !didCompleteReadingStream, it'll just return bc out of bounds and as streaming continues it will call presentAssistantMessage if a new block is ready. if streaming is finished then we set userMessageContentReady to true when out of bounds. This gracefully allows the stream to continue on and all potential content blocks be presented.
				// last block is complete and it is finished executing
				this.taskState.userMessageContentReady = true // will allow pwaitfor to continue
			}

			// call next block if it exists (if not then read stream will call it when its ready)
			this.taskState.currentStreamingContentIndex++ // need to increment regardless, so when read stream calls this function again it will be streaming the next block

			if (this.taskState.currentStreamingContentIndex < this.taskState.assistantMessageContent.length) {
				// there are already more content blocks to stream, so we'll call this function ourselves
				await this.presentAssistantMessage()
				return
			}
		}
		// block is partial, but the read stream may have finished
		if (this.taskState.presentAssistantMessageHasPendingUpdates) {
			await this.presentAssistantMessage()
		}
	}

	async recursivelyMakeClineRequests(userContent: ClineContent[], includeFileDetails: boolean = false): Promise<boolean> {
		// Check abort flag at the very start to prevent any execution after cancellation
		if (this.taskState.abort) {
			throw new Error("Task instance aborted")
		}

		// Increment API request counter for focus chain list management
		this.taskState.apiRequestCount++
		this.taskState.apiRequestsSinceLastTodoUpdate++

		// Used to know what models were used in the task if user wants to export metadata for error reporting purposes
		const { model, providerId, customPrompt, mode } = this.getCurrentProviderInfo()
		if (providerId && model.id) {
			try {
				await this.modelContextTracker.recordModelUsage(providerId, model.id, mode)
			} catch {}
		}

		const modelInfo: ClineMessageModelInfo = {
			modelId: model.id,
			providerId: providerId,
			mode: mode,
		}

		if (this.taskState.consecutiveMistakeCount >= this.stateManager.getGlobalSettingsKey("maxConsecutiveMistakes")) {
			// In yolo mode, don't wait for user input - fail the task
			if (this.stateManager.getGlobalSettingsKey("yoloModeToggled")) {
				const errorMessage =
					`[YOLO MODE] Task failed: Too many consecutive mistakes (${this.taskState.consecutiveMistakeCount}). ` +
					`The model may not be capable enough for this task. Consider using a more capable model.`
				await this.say("error", errorMessage)
				// End the task loop with failure
				return true // didEndLoop = true, signals task completion/failure
			}

			const autoApprovalSettings = this.stateManager.getGlobalSettingsKey("autoApprovalSettings")
			if (autoApprovalSettings.enableNotifications) {
				showSystemNotification({
					subtitle: "Error",
					message: "Cline is having trouble. Would you like to continue the task?",
				})
			}
			// 【教学 v2.13】学生端改写"连续错误"提示。
			// 原文案（非 claude 分支）会告诉学生"可能是模型能力不足，建议改用 Claude 4 Sonnet"，
			// 对教学产品有两个问题：
			//   1) 实测本处的根因是模型**吐出了非标准的工具调用方言**（Cline 解析不出 tool_use），
			//      而不是"模型弱" —— 同一会话里模型下一轮自己换成正确格式后就一次成功了；
			//   2) 它把学生引向"换模型 / 换工具"，而不是引导他们改进提问方式。
			// 现改为教学化表述：只讲"怎么把问题问好"，不提模型能力，也不提任何替代产品。
			// 次数用实际计数动态插值，避免把可配置的 maxConsecutiveMistakes 写死。
			const { response, text, images, files } = await this.ask(
				"mistake_limit_reached",
				`AI 连续 ${this.taskState.consecutiveMistakeCount} 次没能正确调用工具，这次回答中断了。\n\n` +
					"常见原因是问题太大、或要求不够明确。可以试试：\n" +
					"1. **拆小**：一次只问一个知识点，例如「我想弄懂列表的索引」；\n" +
					"2. **说清目标**：你要的是概念解释、示例代码，还是帮你检查已经写好的代码？\n" +
					"3. **贴上下文**：把相关代码片段或报错信息贴上来，我能给出更准确的帮助。\n\n" +
					"直接在下面回复即可，我会接着帮你。",
			)
			if (response === "messageResponse") {
				// Display the user's message in the chat UI
				await this.say("user_feedback", text, images, files)

				// This userContent is for the *next* API call.
				const feedbackUserContent: ClineUserContent[] = []
				feedbackUserContent.push({
					type: "text",
					text: formatResponse.tooManyMistakes(text),
				})
				if (images && images.length > 0) {
					feedbackUserContent.push(...formatResponse.imageBlocks(images))
				}

				let fileContentString = ""
				if (files && files.length > 0) {
					fileContentString = await processFilesIntoText(files)
				}

				if (fileContentString) {
					feedbackUserContent.push({
						type: "text",
						text: fileContentString,
					})
				}

				userContent = feedbackUserContent
			}
			this.taskState.consecutiveMistakeCount = 0
			this.taskState.autoRetryAttempts = 0 // need to reset this if the user chooses to manually retry after the mistake limit is reached
		}

		// get previous api req's index to check token usage and determine if we need to truncate conversation history
		const previousApiReqIndex = findLastIndex(this.messageStateHandler.getClineMessages(), (m) => m.say === "api_req_started")

		// Save checkpoint if this is the first API request
		const isFirstRequest = this.messageStateHandler.getClineMessages().filter((m) => m.say === "api_req_started").length === 0

		// Initialize checkpointManager first if enabled and it's the first request
		if (
			isFirstRequest &&
			this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting") &&
			this.checkpointManager && // TODO REVIEW: may be able to implement a replacement for the 15s timer
			!this.taskState.checkpointManagerErrorMessage
		) {
			try {
				await ensureCheckpointInitialized({ checkpointManager: this.checkpointManager })
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error"
				Logger.error("Failed to initialize checkpoint manager:", errorMessage)
				this.taskState.checkpointManagerErrorMessage = errorMessage // will be displayed right away since we saveClineMessages next which posts state to webview
				HostProvider.window.showMessage({
					type: ShowMessageType.ERROR,
					message: `Checkpoint initialization timed out: ${errorMessage}`,
				})
			}
		}

		// Now, if it's the first request AND checkpoints are enabled AND tracker was successfully initialized,
		// then say "checkpoint_created" and perform the commit.
		if (
			isFirstRequest &&
			this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting") &&
			this.checkpointManager &&
			!this.taskState.checkpointManagerErrorMessage
		) {
			await this.say("checkpoint_created") // Now this is conditional
			const lastCheckpointMessageIndex = findLastIndex(
				this.messageStateHandler.getClineMessages(),
				(m) => m.say === "checkpoint_created",
			)
			if (lastCheckpointMessageIndex !== -1) {
				const commitPromise = this.checkpointManager?.commit()
				this.initialCheckpointCommitPromise = commitPromise
				commitPromise
					?.then(async (commitHash) => {
						if (commitHash) {
							await this.messageStateHandler.updateClineMessage(lastCheckpointMessageIndex, {
								lastCheckpointHash: commitHash,
							})
							// saveClineMessagesAndUpdateHistory will be called later after API response,
							// so no need to call it here unless this is the only modification to this message.
							// For now, assuming it's handled later.
						}
					})
					.catch((error) => {
						Logger.error(`[TaskCheckpointManager] Failed to create checkpoint commit for task ${this.taskId}:`, error)
					})
			}
		} else if (
			isFirstRequest &&
			this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting") &&
			!this.checkpointManager &&
			this.taskState.checkpointManagerErrorMessage
		) {
			// Checkpoints are enabled, but tracker failed to initialize.
			// checkpointManagerErrorMessage is already set and will be part of the state.
			// No explicit UI message here, error message will be in ExtensionState.
		}

		// Determine if we should compact context window
		// Note: We delay context loading until we know if we're compacting (performance optimization)
		const useCompactPrompt = customPrompt === "compact" && isLocalModel(this.getCurrentProviderInfo())
		let shouldCompact = false
		const useAutoCondense = this.stateManager.getGlobalSettingsKey("useAutoCondense")

		if (useAutoCondense && isNextGenModelFamily(this.api.getModel().id)) {
			// When we initially trigger context cleanup, we increase the context window size, so we need state `currentlySummarizing`
			// to track if we've already started the context summarization flow. After summarizing, we increment
			// conversationHistoryDeletedRange to mask out the summarization-trigger user & assistant response messages
			if (this.taskState.currentlySummarizing) {
				this.taskState.currentlySummarizing = false

				if (this.taskState.conversationHistoryDeletedRange) {
					const [start, end] = this.taskState.conversationHistoryDeletedRange
					const apiHistory = this.messageStateHandler.getApiConversationHistory()

					// we want to increment the deleted range to remove the pre-summarization tool call output, with additional safety check
					const safeEnd = Math.min(end + 2, apiHistory.length - 1)
					if (end + 2 <= safeEnd) {
						this.taskState.conversationHistoryDeletedRange = [start, end + 2]
						await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
					}
				}
			} else {
				const autoCondenseThreshold = this.stateManager.getGlobalSettingsKey("autoCondenseThreshold") as
					| number
					| undefined
				shouldCompact = this.contextManager.shouldCompactContextWindow(
					this.messageStateHandler.getClineMessages(),
					this.api,
					previousApiReqIndex,
					autoCondenseThreshold,
				)

				// Edge case: summarize_task tool call completes but user cancels next request before it finishes.
				// This results in currentlySummarizing being false, and we fail to update the context window token estimate.
				// Check active message count to avoid summarizing a summary (bad UX but doesn't break logic).
				if (shouldCompact && this.taskState.conversationHistoryDeletedRange) {
					const apiHistory = this.messageStateHandler.getApiConversationHistory()
					const activeMessageCount = apiHistory.length - this.taskState.conversationHistoryDeletedRange[1] - 1

					// IMPORTANT: We haven't appended the next user message yet, so the last message is an assistant message.
					// That's why we compare to even numbers (0, 2) rather than odd (1, 3).
					if (activeMessageCount <= 2) {
						shouldCompact = false
					}
				}

				// Determine whether we can save enough tokens from context rewriting to skip auto-compact
				if (shouldCompact) {
					shouldCompact = await this.contextManager.attemptFileReadOptimization(
						this.messageStateHandler.getApiConversationHistory(),
						this.taskState.conversationHistoryDeletedRange,
						this.messageStateHandler.getClineMessages(),
						previousApiReqIndex,
						await ensureTaskDirectoryExists(this.taskId),
					)
				}
			}
		}

		// NOW load context based on compaction decision
		// This optimization avoids expensive context loading when using summarize_task
		let parsedUserContent: ClineContent[]
		let environmentDetails: string
		let clinerulesError: boolean

		if (shouldCompact) {
			// When compacting, skip full context loading (use summarize_task instead)
			parsedUserContent = userContent
			environmentDetails = ""
			clinerulesError = false
			this.taskState.lastAutoCompactTriggerIndex = previousApiReqIndex
		} else {
			// When NOT compacting, load full context with mentions parsing and slash commands
			;[parsedUserContent, environmentDetails, clinerulesError] = await this.loadContext(
				userContent,
				includeFileDetails,
				useCompactPrompt,
			)
		}

		// error handling if the user uses the /newrule command & their .clinerules is a file, for file read operations didnt work properly
		if (clinerulesError === true) {
			await this.say(
				"error",
				"Issue with processing the /newrule command. Double check that, if '.clinerules' already exists, it's a directory and not a file. Otherwise there was an issue referencing this file/directory.",
			)
		}

		// Replace userContent with parsed content that includes file details and command instructions.
		userContent = parsedUserContent

		// add environment details as its own text block, separate from tool results
		// do not add environment details to the message which we are compacting the context window
		if (environmentDetails) {
			userContent.push({ type: "text", text: environmentDetails })
		}

		if (shouldCompact) {
			userContent.push({
				type: "text",
				text: summarizeTask(
					this.stateManager.getGlobalSettingsKey("focusChainSettings"),
					this.cwd,
					isMultiRootEnabled(this.stateManager),
				),
			})
		}

		// ========== 教学干预检查 ==========
		// 在构建 API 请求之前，检查 BehaviorMonitor 是否触发了风险警报
		// 【P2-2】软提示干预：永不跳过 API 请求、永不阻止后续输入；只在**本回合** system prompt 追加提示。
		try {
			// 【F6】每回合入口先重置：干预只在“本回合”有效（注入点是 attemptApiRequest，
			// 而重试会重新进入该生成器 ⇒ 那时仍需拿到值，所以不能在注入时就清）。
			// 放在 try 内、check 之前，是为了连“上一回合抛错留下残留值”这种情况也一并清掉。
			//
			// 【P5/T19】送达保护：上一轮的注入若**整轮没有被任何 text 块展示**（模型只调工具、没有正文），
			// 那条提示就被一次性消费掉了 —— 学生什么都没看到，而记账里已经算过一次干预。
			// 实测（M1/M4）：模型连续 10+ 个回合只做工具调用 ⇒ 两条提示全部没送达，M9' ③ 因此不成立。
			// 处理：把同一条干预**顺延到本轮重投**（最多 INTERVENTION_REDELIVERY_LIMIT 次），
			// 且顺延回合**不**重新决策 —— 否则同一件事会被记成两次 `intervention_decision`。
			// 【P8/T6】生命周期判定抽成纯函数（`interventionHintLifetime.ts`）：同一学生请求内永远保留
			// （工具轮再多也不丢 —— 本轮实测 4 个工具轮就把提示丢在正文到达之前），跨请求才受顺延上限约束。
			const hintLifetime = decideHintLifetime({
				hasPending: this.pendingInterventionText !== undefined,
				delivered: this.interventionCopyDeliveredThisTurn,
				decisionRequest: this.interventionDecisionRequest,
				currentRequest: this.getBehaviorMonitor()?.getStudentRequestCount() ?? 0,
				redeliveryLeft: this.interventionRedeliveryLeft,
			})
			const carryOverHint = hintLifetime.carryOver
			this.interventionCopyDeliveredThisTurn = false
			if (carryOverHint) {
				if (hintLifetime.consumeRedelivery) {
					this.interventionRedeliveryLeft--
				}
				Logger.info(
					`[TeachingIntervention][${this.taskId}] re-delivering undelivered hint (remaining=${this.interventionRedeliveryLeft})`,
				)
			} else {
				// 【P8/T6】诊断：真正被丢弃的未投递提示必须可见（本轮实测它就是静默消失的）
				if (this.pendingInterventionText !== undefined) {
					Logger.warn(
						`[TeachingIntervention][${this.taskId}] dropping undelivered hint (request=${this.interventionDecisionRequest}→${this.getBehaviorMonitor()?.getStudentRequestCount() ?? 0}, redeliveryLeft=${this.interventionRedeliveryLeft})`,
					)
				}
				this.pendingInterventionText = undefined
				this.lastInjectionTemplate = undefined
				this.lastInjectionMeta = undefined
				this.interventionDecisionRequest = undefined
				this.interventionRedeliveryLeft = INTERVENTION_REDELIVERY_LIMIT
			}
			const interventionManager = this.getInterventionManager()
			if (interventionManager) {
				const monitor = this.getBehaviorMonitor()
				// 【F13】改用结构化决策入口：除注入文本外还要拿到模板文案与规则/力度/风格，
				// 否则 `intervention_decision` 事件无从落库（F13 硬要求 1），M9' 的 D/T/N 全部不可数。
				// 【P6/T1】★ 决策**始终**执行：`carryOverHint` 只决定"是否用新一轮文案覆盖顺延的文案"，
				// 绝不能跳过决策与记账 —— 否则计数已达阈值也不会触发软提示（实测 4 次）。
				const decision = interventionManager.checkAndGenerateInterventionDecision(
					monitor,
					this.taskState.apiRequestCount,
					this.recentInterventionCopies,
				)
				// 【P2-2】★ 回合级编排抽成纯函数（行为矩阵可运行时单测，不再只靠"读源码字符串"断言）：
				// 携带重投 / 是否覆盖待投递文案 两条规则一次算清（P2-2 删除阻断后不再有阻断例外）。
				// ⚠️ 它取代 Task 1 遗留的内联 `appliesDecision`；普通分支以 `overwritePending` 门控覆盖。
				const plan = planInterventionTurn({
					carryOverHint,
					hasDecision: decision !== null,
				})

				// 普通干预：【F6】只作为**本轮** system prompt 后缀，不进对话历史
				// （写进 userContent 会被 addToApiConversationHistory 持久化，而模型上下文只来自该历史，
				//   于是"干预靠模型转述"这一机制会导致模型持续仿写 —— 见 spec §7.2 的 0 次命中证据）
				// 【P6/T2】顺延回合（`overwritePending: false`）**不得**覆盖待投递文案/兜底模板/元数据：
				// 否则会出现"记的是新决策、学生看到的是旧文案"（Task 1 初审 Minor）。
				if (decision && plan.overwritePending) {
					this.pendingInterventionText = decision.injectionText
					// 【P8/T6】记下这条提示属于哪个学生请求：同请求内一直有效（工具轮多也不丢）
					this.interventionDecisionRequest = monitor?.getStudentRequestCount()
					// 【F13】模型没按契约产出回执块（或被校验拒绝）时用它兜底：字段与 pendingInterventionText
					// 同生命周期，只在回合入口重置（展示点提前清空会让同回合后续 text 块误记为「缺块」）。
					this.lastInjectionTemplate = decision.templateText
					this.lastInjectionMeta = {
						ruleId: decision.ruleId,
						severity: decision.severity,
						style: decision.style,
					}
					// 【F13 硬要求 1】每次「判定要干预」都必须落一条可分析记录：F6 之后干预文本不再进
					// apiConversationHistory，这是「干预发生了几次」（M9' 的 D）的**唯一**持久痕迹。
					this.persistInterventionDecisionEvent(decision)
					Logger.info(
						`[TeachingIntervention][${this.taskId}] hint intervention queued for system prompt (not persisted) at apiRequestCount=${this.taskState.apiRequestCount}`,
					)
				}
			}
		} catch (error) {
			// 干预机制出错不应影响正常对话流
			Logger.warn("[TeachingIntervention] intervention check failed, continuing normally", error)
		}

		// getting verbose details is an expensive operation, it uses globby to top-down build file structure of project which for large projects can take a few seconds
		// for the best UX we show a placeholder api_req_started message with a loading spinner as this happens
		await this.say(
			"api_req_started",
			JSON.stringify({
				request: userContent.map((block) => formatContentBlockToMarkdown(block)).join("\n\n") + "\n\nLoading...",
			}),
		)

		await this.messageStateHandler.addToApiConversationHistory({
			role: "user",
			content: userContent,
		})

		telemetryService.captureConversationTurnEvent(this.ulid, providerId, model.id, "user", modelInfo.mode)

		// Capture task initialization timing telemetry for the first API request
		if (isFirstRequest) {
			const durationMs = Math.round(performance.now() - this.taskInitializationStartTime)
			telemetryService.captureTaskInitialization(
				this.ulid,
				this.taskId,
				durationMs,
				this.stateManager.getGlobalSettingsKey("enableCheckpointsSetting"),
			)
		}

		// since we sent off a placeholder api_req_started message to update the webview while waiting to actually start the API request (to load potential details for example), we need to update the text of that message
		const lastApiReqIndex = findLastIndex(this.messageStateHandler.getClineMessages(), (m) => m.say === "api_req_started")
		await this.messageStateHandler.updateClineMessage(lastApiReqIndex, {
			text: JSON.stringify({
				request: userContent.map((block) => formatContentBlockToMarkdown(block)).join("\n\n"),
			} satisfies ClineApiReqInfo),
		})
		await this.postStateToWebview()

		try {
			const taskMetrics: {
				cacheWriteTokens: number
				cacheReadTokens: number
				inputTokens: number
				outputTokens: number
				totalCost: number | undefined
			} = { cacheWriteTokens: 0, cacheReadTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: undefined }

			const abortStream = async (cancelReason: ClineApiReqCancelReason, streamingFailedMessage?: string) => {
				if (this.diffViewProvider.isEditing) {
					await this.diffViewProvider.revertChanges() // closes diff view
				}

				// if last message is a partial we need to update and save it
				const lastMessage = this.messageStateHandler.getClineMessages().at(-1)
				if (lastMessage && lastMessage.partial) {
					// lastMessage.ts = Date.now() DO NOT update ts since it is used as a key for virtuoso list
					lastMessage.partial = false
					// instead of streaming partialMessage events, we do a save and post like normal to persist to disk
					Logger.log("updating partial message", lastMessage)
					// await this.saveClineMessagesAndUpdateHistory()
				}
				// update api_req_started to have cancelled and cost, so that we can display the cost of the partial stream
				await updateApiReqMsg({
					messageStateHandler: this.messageStateHandler,
					lastApiReqIndex,
					inputTokens: taskMetrics.inputTokens,
					outputTokens: taskMetrics.outputTokens,
					cacheWriteTokens: taskMetrics.cacheWriteTokens,
					cacheReadTokens: taskMetrics.cacheReadTokens,
					totalCost: taskMetrics.totalCost,
					api: this.api,
					cancelReason,
					streamingFailedMessage,
				})
				await this.messageStateHandler.saveClineMessagesAndUpdateHistory()

				// Let assistant know their response was interrupted for when task is resumed
				await this.messageStateHandler.addToApiConversationHistory({
					role: "assistant",
					content: [
						{
							type: "text",
							text:
								assistantMessage +
								`\n\n[${
									cancelReason === "streaming_failed"
										? "Response interrupted by API Error"
										: "Response interrupted by user"
								}]`,
						},
					],
					modelInfo,
					metrics: {
						tokens: {
							prompt: taskMetrics.inputTokens,
							completion: taskMetrics.outputTokens,
							cached: (taskMetrics.cacheWriteTokens ?? 0) + (taskMetrics.cacheReadTokens ?? 0),
						},
						cost: taskMetrics.totalCost,
					},
				})

				telemetryService.captureConversationTurnEvent(
					this.ulid,
					providerId,
					modelInfo.modelId,
					"assistant",
					modelInfo.mode,
					{
						tokensIn: taskMetrics.inputTokens,
						tokensOut: taskMetrics.outputTokens,
						cacheWriteTokens: taskMetrics.cacheWriteTokens,
						cacheReadTokens: taskMetrics.cacheReadTokens,
						totalCost: taskMetrics.totalCost,
					},
					this.useNativeToolCalls, // For assistant turn only.
				)

				// signals to provider that it can retrieve the saved messages from disk, as abortTask can not be awaited on in nature
				this.taskState.didFinishAbortingStream = true
			}

			// reset streaming state
			this.taskState.currentStreamingContentIndex = 0
			this.taskState.assistantMessageContent = []
			this.taskState.didCompleteReadingStream = false
			this.taskState.userMessageContent = []
			this.taskState.userMessageContentReady = false
			this.taskState.didRejectTool = false
			this.taskState.didAlreadyUseTool = false
			this.taskState.presentAssistantMessageLocked = false
			this.taskState.presentAssistantMessageHasPendingUpdates = false
			this.taskState.didAutomaticallyRetryFailedApiRequest = false
			await this.diffViewProvider.reset()
			this.streamHandler.reset()
			this.taskState.toolUseIdMap.clear()

			const { toolUseHandler, reasonsHandler } = this.streamHandler.getHandlers()
			const stream = this.attemptApiRequest(previousApiReqIndex) // yields only if the first chunk is successful, otherwise will allow the user to retry the request (most likely due to rate limit error, which gets thrown on the first chunk)

			let assistantMessageId = ""
			let assistantMessage = "" // For UI display (includes XML)
			let assistantTextOnly = "" // For API history (text only, no tool XML)
			let assistantTextSignature: string | undefined

			this.taskState.isStreaming = true
			let didReceiveUsageChunk = false

			try {
				for await (const chunk of stream) {
					switch (chunk.type) {
						case "usage":
							this.streamHandler.setRequestId(chunk.id)
							didReceiveUsageChunk = true
							taskMetrics.inputTokens += chunk.inputTokens
							taskMetrics.outputTokens += chunk.outputTokens
							taskMetrics.cacheWriteTokens += chunk.cacheWriteTokens ?? 0
							taskMetrics.cacheReadTokens += chunk.cacheReadTokens ?? 0
							taskMetrics.totalCost = chunk.totalCost ?? taskMetrics.totalCost
							break
						case "reasoning": {
							// Process the reasoning delta through the handler
							// Ensure details is always an array
							const details = chunk.details ? (Array.isArray(chunk.details) ? chunk.details : [chunk.details]) : []
							reasonsHandler.processReasoningDelta({
								id: chunk.id,
								reasoning: chunk.reasoning,
								signature: chunk.signature,
								details,
								redacted_data: chunk.redacted_data,
							})

							// 【教学】默认隐藏思考链：不再通过 say("reasoning", ...) 把模型的
							// 推理过程推送给 webview 显示。reasonsHandler 内部状态仍正常维护，
							// 推理内容照常进入 API 请求上下文，只是学生端 UI 不再展示。
							break
						}
						case "tool_calls": {
							// Accumulate tool use blocks in proper Anthropic format
							toolUseHandler.processToolUseDelta(
								{
									id: chunk.tool_call.function?.id,
									type: "tool_use",
									name: chunk.tool_call.function?.name,
									input: chunk.tool_call.function?.arguments,
									signature: chunk?.signature,
								},
								chunk.tool_call.call_id,
							)
							// Extract and store tool_use_id for creating proper ToolResultBlockParam
							// Use call_id as key to support multiple calls to the same tool
							if (chunk.tool_call.function?.id && chunk.tool_call.call_id) {
								this.taskState.toolUseIdMap.set(chunk.tool_call.call_id, chunk.tool_call.function.id)
							}

							this.processNativeToolCalls(assistantTextOnly, toolUseHandler.getPartialToolUsesAsContent())
							await this.presentAssistantMessage()
							break
						}
						case "text": {
							// 【教学】默认隐藏思考链：禁用"完成 reasoning 消息"逻辑，
							// 不再推送模型的推理内容到 UI（reasonsHandler 状态不受影响）。
							if (chunk.signature) {
								assistantTextSignature = chunk.signature
							}
							if (chunk.id) {
								assistantMessageId = chunk.id
							}
							assistantMessage += chunk.text
							assistantTextOnly += chunk.text // Accumulate text separately
							// parse raw assistant message into content blocks
							const prevLength = this.taskState.assistantMessageContent.length

							// 【F12】解析前先把 DSML 方言归一化为规范 XML（不含方言时为恒等变换，热路径几乎零成本）。
							// ⚠️ 只改**解析输入**：`assistantTextOnly`（写进 apiConversationHistory 的那份）不经此函数，
							// 因此历史里保留的仍是模型原文（与 F13 “回执块必须留在历史”同一原则）。
							this.taskState.assistantMessageContent = parseAssistantMessageV2(
								normalizeAssistantDialect(assistantMessage),
							)

							if (this.taskState.assistantMessageContent.length > prevLength) {
								this.taskState.userMessageContentReady = false // new content we need to present, reset to false in case previous content set this to true
							}
							// Process the new text content as it streams in without awaiting for full message
							this.presentAssistantMessage()
							break
						}
					}

					// present content to user - we don't want the stream to break if present fails, so we catch errors here
					await this.presentAssistantMessage().catch((error) =>
						Logger.debug("[Task] Failed to present message: " + error),
					)

					if (this.taskState.abort) {
						this.api.abort?.()
						if (!this.taskState.abandoned) {
							// only need to gracefully abort if this instance isn't abandoned (sometimes openrouter stream hangs, in which case this would affect future instances of cline)
							await abortStream("user_cancelled")
						}
						break // aborts the stream
					}

					if (this.taskState.didRejectTool) {
						// userContent has a tool rejection, so interrupt the assistant's response to present the user's feedback
						assistantMessage += "\n\n[Response interrupted by user feedback]"
						// this.userMessageContentReady = true // instead of setting this preemptively, we allow the present iterator to finish and set userMessageContentReady when its ready
						break
					}

					// Interrupt stream if a tool was used and parallel calling is disabled
					// PREV: we need to let the request finish for openrouter to get generation details
					// UPDATE: it's better UX to interrupt the request at the cost of the api cost not being retrieved
					if (!this.isParallelToolCallingEnabled() && this.taskState.didAlreadyUseTool) {
						assistantMessage +=
							"\n\n[Response interrupted by a tool use result. Only one tool may be used at a time and should be placed at the end of the message.]"
						break
					}
				}
			} catch (error) {
				// abandoned happens when extension is no longer waiting for the cline instance to finish aborting (error is thrown here when any function in the for loop throws due to this.abort)
				if (!this.taskState.abandoned) {
					const clineError = ErrorService.get().toClineError(error, this.api.getModel().id)
					const errorMessage = clineError.serialize()
					// Auto-retry for streaming failures (always enabled)
					if (this.taskState.autoRetryAttempts < 3) {
						this.taskState.autoRetryAttempts++

						// Calculate exponential backoff for streaming failures: 2s, 4s, 8s
						const delay = 2000 * 2 ** (this.taskState.autoRetryAttempts - 1)

						// API Request component is updated to show error message, we then display retry information underneath that...
						await this.say(
							"error_retry",
							JSON.stringify({
								attempt: this.taskState.autoRetryAttempts,
								maxAttempts: 3,
								delaySeconds: delay / 1000,
								errorMessage,
							}),
						)

						// Wait with exponential backoff before auto-resuming
						setTimeoutPromise(delay).then(async () => {
							// Programmatically click the resume button on the new task instance
							if (this.controller.task) {
								// Pass retry state to the new task instance
								this.controller.task.taskState.autoRetryAttempts = this.taskState.autoRetryAttempts
								await this.controller.task.handleWebviewAskResponse("yesButtonClicked", "", [])
							}
						})
					} else if (this.taskState.autoRetryAttempts >= 3) {
						// Show error_retry with failed flag to indicate all retries exhausted
						await this.say(
							"error_retry",
							JSON.stringify({
								attempt: 3,
								maxAttempts: 3,
								delaySeconds: 0,
								failed: true, // Special flag to indicate retries exhausted
								errorMessage,
							}),
						)
					}

					// needs to happen after the say, otherwise the say would fail
					this.abortTask() // if the stream failed, there's various states the task could be in (i.e. could have streamed some tools the user may have executed), so we just resort to replicating a cancel task

					await abortStream("streaming_failed", errorMessage)
					await this.reinitExistingTaskFromId(this.taskId)
				}
			} finally {
				this.taskState.isStreaming = false
			}

			// Finalize any remaining tool calls at the end of the stream

			// OpenRouter/Cline may not return token usage as part of the stream (since it may abort early), so we fetch after the stream is finished
			// (updateApiReq below will update the api_req_started message with the usage details. we do this async so it updates the api_req_started message in the background)
			if (!didReceiveUsageChunk) {
				this.api.getApiStreamUsage?.().then(async (apiStreamUsage) => {
					if (apiStreamUsage) {
						taskMetrics.inputTokens += apiStreamUsage.inputTokens
						taskMetrics.outputTokens += apiStreamUsage.outputTokens
						taskMetrics.cacheWriteTokens += apiStreamUsage.cacheWriteTokens ?? 0
						taskMetrics.cacheReadTokens += apiStreamUsage.cacheReadTokens ?? 0
						taskMetrics.totalCost = apiStreamUsage.totalCost ?? taskMetrics.totalCost
					}
				})
			}

			// Update the api_req_started message with final usage and cost details
			await updateApiReqMsg({
				messageStateHandler: this.messageStateHandler,
				lastApiReqIndex,
				inputTokens: taskMetrics.inputTokens,
				outputTokens: taskMetrics.outputTokens,
				cacheWriteTokens: taskMetrics.cacheWriteTokens,
				cacheReadTokens: taskMetrics.cacheReadTokens,
				api: this.api,
				totalCost: taskMetrics.totalCost,
			})
			await this.messageStateHandler.saveClineMessagesAndUpdateHistory()
			await this.postStateToWebview()

			// need to call here in case the stream was aborted
			if (this.taskState.abort) {
				throw new Error("Cline instance aborted")
			}

			// Stored the assistant API response immediately after the stream finishes in the same turn
			const assistantHasContent = assistantMessage.length > 0 || this.useNativeToolCalls
			if (assistantHasContent) {
				telemetryService.captureConversationTurnEvent(
					this.ulid,
					providerId,
					model.id,
					"assistant",
					modelInfo.mode,
					{
						tokensIn: taskMetrics.inputTokens,
						tokensOut: taskMetrics.outputTokens,
						cacheWriteTokens: taskMetrics.cacheWriteTokens,
						cacheReadTokens: taskMetrics.cacheReadTokens,
						totalCost: taskMetrics.totalCost,
					},
					this.useNativeToolCalls,
				)

				const { reasonsHandler } = this.streamHandler.getHandlers()
				const redactedThinkingContent = reasonsHandler.getRedactedThinking()

				const requestId = this.streamHandler.requestId

				// Build content array with thinking blocks, text (if any), and tool use blocks
				const assistantContent: Array<ClineAssistantContent> = [
					// This is critical for maintaining the model's reasoning flow and conversation integrity.
					// "When providing thinking blocks, the entire sequence of consecutive thinking blocks must match the outputs generated by the model during the original request; you cannot rearrange or modify the sequence of these blocks." The signature_delta is used to verify that the thinking was generated by Claude, and the thinking blocks will be ignored if it's incorrect or missing.
					// https://docs.claude.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
					...redactedThinkingContent,
				]
				// Add thinking block from the reasoning handler if available
				const thinkingBlock = reasonsHandler.getCurrentReasoning()
				if (thinkingBlock) {
					assistantContent.push({ ...thinkingBlock })
				}

				// Only add text block if there's actual text (not just tool XML)
				const hasAssistantText = assistantTextOnly.trim().length > 0
				if (hasAssistantText) {
					assistantContent.push({
						type: "text",
						text: assistantTextOnly,
						// reasoning_details only exists for cline/openrouter providers
						reasoning_details: thinkingBlock?.summary as any[],
						signature: assistantTextSignature,
						call_id: assistantMessageId,
					})
				}

				// Get finalized tool use blocks from the handler
				const toolUseBlocks = toolUseHandler.getAllFinalizedToolUses(
					// NOTE: If there is no assistant text but there is a thinking block, we attach the summary to the tool use blocks
					// for providers that required reasoning traces included with assistant content.
					hasAssistantText ? undefined : thinkingBlock?.summary,
				)
				// Append tool use blocks if any exist
				if (toolUseBlocks.length > 0) {
					assistantContent.push(...toolUseBlocks)
				}

				// Append the assistant's content to the API conversation history only if there's content
				if (assistantContent.length > 0) {
					await this.messageStateHandler.addToApiConversationHistory({
						role: "assistant",
						content: assistantContent,
						modelInfo,
						id: requestId,
						metrics: {
							tokens: {
								prompt: taskMetrics.inputTokens,
								completion: taskMetrics.outputTokens,
								cached: (taskMetrics.cacheWriteTokens ?? 0) + (taskMetrics.cacheReadTokens ?? 0),
							},
							cost: taskMetrics.totalCost,
						},
					})
				}
			}

			this.taskState.didCompleteReadingStream = true

			// 📊 记录 AI assistant turn 日志（流式响应完成后）
			if (assistantMessage.length > 0) {
				void this.persistAssistantTurnLog(
					assistantTextOnly,
					this.taskState.assistantMessageContent as Array<{ type: string; name?: string; partial?: boolean }>,
				)
			}

			// set any blocks to be complete to allow presentAssistantMessage to finish and set userMessageContentReady to true
			// (could be a text block that had no subsequent tool uses, or a text block at the very end, or an invalid tool use, etc. whatever the case, presentAssistantMessage relies on these blocks either to be completed or the user to reject a block in order to proceed and eventually set userMessageContentReady to true)
			const partialBlocks = this.taskState.assistantMessageContent.filter((block) => block.partial)
			partialBlocks.forEach((block) => {
				block.partial = false
			})
			// in case there are native tool calls pending
			const partialToolBlocks = toolUseHandler.getPartialToolUsesAsContent()?.map((block) => ({ ...block, partial: false }))
			this.processNativeToolCalls(assistantTextOnly, partialToolBlocks)

			if (partialBlocks.length > 0) {
				await this.presentAssistantMessage() // if there is content to update then it will complete and update this.userMessageContentReady to true, which we pwaitfor before making the next request. all this is really doing is presenting the last partial message that we just set to complete
			}

			// now add to apiconversationhistory
			// need to save assistant responses to file before proceeding to tool use since user can exit at any moment and we wouldn't be able to save the assistant's response
			let didEndLoop = false
			if (assistantHasContent) {
				// NOTE: this comment is here for future reference - this was a workaround for userMessageContent not getting set to true. It was due to it not recursively calling for partial blocks when didRejectTool, so it would get stuck waiting for a partial block to complete before it could continue.
				// in case the content blocks finished
				// it may be the api stream finished after the last parsed content block was executed, so  we are able to detect out of bounds and set userMessageContentReady to true (note you should not call presentAssistantMessage since if the last block is completed it will be presented again)
				// const completeBlocks = this.assistantMessageContent.filter((block) => !block.partial) // if there are any partial blocks after the stream ended we can consider them invalid
				// if (this.currentStreamingContentIndex >= completeBlocks.length) {
				// 	this.userMessageContentReady = true
				// }

				await pWaitFor(() => this.taskState.userMessageContentReady)

				// Save checkpoint after all tools in this response have finished executing
				await this.checkpointManager?.saveCheckpoint()

				// if the model did not tool use, then we need to tell it to either use a tool or attempt_completion
				const didToolUse = this.taskState.assistantMessageContent.some((block) => block.type === "tool_use")

				if (!didToolUse) {
					// normal request where tool use is required
					this.taskState.userMessageContent.push({
						type: "text",
						text: formatResponse.noToolsUsed(this.useNativeToolCalls),
					})
					this.taskState.consecutiveMistakeCount++
				}

				// Reset auto-retry counter for each new API request
				this.taskState.autoRetryAttempts = 0

				const recDidEndLoop = await this.recursivelyMakeClineRequests(this.taskState.userMessageContent)
				didEndLoop = recDidEndLoop
			} else {
				// if there's no assistant_responses, that means we got no text or tool_use content blocks from API which we should assume is an error
				const { model, providerId } = this.getCurrentProviderInfo()
				const reqId = this.getApiRequestIdSafe()

				// Minimal diagnostics: structured log and telemetry
				telemetryService.captureProviderApiError({
					ulid: this.ulid,
					model: model.id,
					provider: providerId,
					errorMessage: "empty_assistant_message",
					requestId: reqId,
					isNativeToolCall: this.useNativeToolCalls,
				})

				const baseErrorMessage =
					"Invalid API Response: The provider returned an empty or unparsable response. This is a provider-side issue where the model failed to generate valid output or returned tool calls that Cline cannot process. Retrying the request may help resolve this issue."
				const errorText = reqId ? `${baseErrorMessage} (Request ID: ${reqId})` : baseErrorMessage

				await this.say("error", errorText)
				await this.messageStateHandler.addToApiConversationHistory({
					role: "assistant",
					content: [
						{
							type: "text",
							text: "Failure: I did not provide a response.",
						},
					],
					modelInfo,
					id: this.streamHandler.requestId,
					metrics: {
						tokens: {
							prompt: taskMetrics.inputTokens,
							completion: taskMetrics.outputTokens,
							cached: (taskMetrics.cacheWriteTokens ?? 0) + (taskMetrics.cacheReadTokens ?? 0),
						},
						cost: taskMetrics.totalCost,
					},
				})

				let response: ClineAskResponse

				const noResponseErrorMessage = "No assistant message was received. Would you like to retry the request?"

				if (this.taskState.autoRetryAttempts < 3) {
					// Auto-retry enabled with max 3 attempts: automatically approve the retry
					this.taskState.autoRetryAttempts++

					// Calculate delay: 2s, 4s, 8s
					const delay = 2000 * 2 ** (this.taskState.autoRetryAttempts - 1)
					response = "yesButtonClicked"
					await this.say(
						"error_retry",
						JSON.stringify({
							attempt: this.taskState.autoRetryAttempts,
							maxAttempts: 3,
							delaySeconds: delay / 1000,
							errorMessage: noResponseErrorMessage,
						}),
					)
					await setTimeoutPromise(delay)
				} else {
					// Max retries exhausted (>= 3 attempts), ask user
					await this.say(
						"error_retry",
						JSON.stringify({
							attempt: 3,
							maxAttempts: 3,
							delaySeconds: 0,
							failed: true, // Special flag to indicate retries exhausted
							errorMessage: noResponseErrorMessage,
						}),
					)
					const askResult = await this.ask("api_req_failed", noResponseErrorMessage)
					response = askResult.response
					// Reset retry counter if user chooses to manually retry
					if (response === "yesButtonClicked") {
						this.taskState.autoRetryAttempts = 0
					}
				}

				if (response === "yesButtonClicked") {
					// Signal the loop to continue (i.e., do not end), so it will attempt again
					return false
				}

				// Returns early to avoid retry since user dismissed
				return true
			}

			return didEndLoop // will always be false for now
		} catch (_error) {
			// this should never happen since the only thing that can throw an error is the attemptApiRequest, which is wrapped in a try catch that sends an ask where if noButtonClicked, will clear current task and destroy this instance. However to avoid unhandled promise rejection, we will end this loop which will end execution of this instance (see startTask)
			return true // needs to be true so parent loop knows to end task
		}
	}

	async loadContext(
		userContent: ClineContent[],
		includeFileDetails: boolean = false,
		useCompactPrompt = false,
	): Promise<[ClineContent[], string, boolean]> {
		let needsClinerulesFileCheck = false

		// Pre-fetch necessary data to avoid redundant calls within loops
		const ulid = this.ulid
		const focusChainSettings = this.stateManager.getGlobalSettingsKey("focusChainSettings")
		const useNativeToolCalls = this.stateManager.getGlobalStateKey("nativeToolCallEnabled")
		const providerInfo = this.getCurrentProviderInfo()
		const cwd = this.cwd
		const { localWorkflowToggles, globalWorkflowToggles } = await refreshWorkflowToggles(this.controller, cwd)

		const hasUserContentTag = (text: string): boolean => {
			return USER_CONTENT_TAGS.some((tag) => text.includes(tag))
		}

		const parseTextBlock = async (text: string): Promise<string> => {
			const parsedText = await parseMentions(
				text,
				cwd,
				this.urlContentFetcher,
				this.fileContextTracker,
				this.workspaceManager,
			)

			const { processedText, needsClinerulesFileCheck: needsCheck } = await parseSlashCommands(
				parsedText,
				localWorkflowToggles,
				globalWorkflowToggles,
				ulid,
				focusChainSettings,
				useNativeToolCalls,
				providerInfo,
			)

			if (needsCheck) {
				needsClinerulesFileCheck = true
			}

			return processedText
		}

		const processTextContent = async (block: ClineTextContentBlock): Promise<ClineTextContentBlock> => {
			if (block.type !== "text" || !hasUserContentTag(block.text)) {
				return block
			}

			const processedText = await parseTextBlock(block.text)
			return { ...block, text: processedText }
		}

		const processContentBlock = async (block: ClineContent): Promise<ClineContent> => {
			if (block.type === "text") {
				return processTextContent(block)
			}

			if (block.type === "tool_result") {
				if (!block.content) {
					return block
				}

				// Handle string content
				if (typeof block.content === "string") {
					const processed = await processTextContent({ type: "text", text: block.content })
					// Creates NEW object and turns the string content as array
					return { ...block, content: [processed] }
				}

				// Handle array content
				if (Array.isArray(block.content)) {
					const processedContent = await Promise.all(
						block.content.map(async (contentBlock) => {
							return contentBlock.type === "text" ? processTextContent(contentBlock) : contentBlock
						}),
					)

					return { ...block, content: processedContent }
				}
			}

			return block
		}

		// Process all content and environment details in parallel
		// NOTE: (Ara) This is a temporary solution to dynamically load context mentions from tool results. It checks for the presence of tags that indicate that the tool was rejected and feedback was provided (see formatToolDeniedFeedback, attemptCompletion, executeCommand, and consecutiveMistakeCount >= 3) or "<answer>" (see askFollowupQuestion), we place all user generated content in these tags so they can effectively be used as markers for when we should parse mentions). However if we allow multiple tools responses in the future, we will need to parse mentions specifically within the user content tags.
		// (Note: this caused the @/ import alias bug where file contents were being parsed as well, since v2 converted tool results to text blocks)
		const [processedUserContent, environmentDetails] = await Promise.all([
			Promise.all(userContent.map(processContentBlock)),
			this.getEnvironmentDetails(includeFileDetails),
		])

		// Check clinerulesData if needed
		const clinerulesError = needsClinerulesFileCheck
			? await ensureLocalClineDirExists(this.cwd, GlobalFileNames.clineRules)
			: false

		// Add focus chain instructions if needed
		if (!useCompactPrompt && this.FocusChainManager?.shouldIncludeFocusChainInstructions()) {
			const focusChainInstructions = this.FocusChainManager.generateFocusChainInstructions()
			if (focusChainInstructions.trim()) {
				processedUserContent.push({
					type: "text",
					text: focusChainInstructions,
				})

				this.taskState.apiRequestsSinceLastTodoUpdate = 0
				this.taskState.todoListWasUpdatedByUser = false
			}
		}

		return [processedUserContent, environmentDetails, clinerulesError]
	}

	processNativeToolCalls(assistantTextOnly: string, toolBlocks: ToolUse[]) {
		if (!toolBlocks?.length) {
			return
		}
		// For native tool calls, mark all pending tool uses as complete
		const prevLength = this.taskState.assistantMessageContent.length

		// Get finalized tool uses and mark them as complete
		const textContent = assistantTextOnly.trim()
		const textBlocks: AssistantMessageContent[] = textContent ? [{ type: "text", content: textContent, partial: false }] : []

		this.taskState.assistantMessageContent = [...textBlocks, ...toolBlocks]

		// Reset index to the first tool block position so they can be executed
		// This fixes the issue where tools remain unexecuted because the index
		// advanced past them or was out of bounds during streaming
		if (toolBlocks.length > 0) {
			this.taskState.currentStreamingContentIndex = textBlocks.length
			this.taskState.userMessageContentReady = false
		} else if (this.taskState.assistantMessageContent.length > prevLength) {
			this.taskState.userMessageContentReady = false
		}
	}

	/**
	 * Format workspace roots section for multi-root workspaces
	 */
	private formatWorkspaceRootsSection(): string {
		const multiRootEnabled = isMultiRootEnabled(this.stateManager)
		const hasWorkspaceManager = !!this.workspaceManager
		const roots = hasWorkspaceManager ? this.workspaceManager!.getRoots() : []

		// Only show workspace roots if multi-root is enabled and there are multiple roots
		if (!multiRootEnabled || roots.length <= 1) {
			return ""
		}

		let section = "\n\n# Workspace Roots"

		// Format each root with its name, path, and VCS info
		for (const root of roots) {
			const name = root.name || path.basename(root.path)
			const vcs = root.vcs ? ` (${String(root.vcs)})` : ""
			section += `\n- ${name}: ${root.path}${vcs}`
		}

		// Add primary workspace information
		const primary = this.workspaceManager!.getPrimaryRoot()
		const primaryName = this.getPrimaryWorkspaceName(primary)
		section += `\n\nPrimary workspace: ${primaryName}`

		return section
	}

	/**
	 * Get the display name for the primary workspace
	 */
	private getPrimaryWorkspaceName(primary?: ReturnType<WorkspaceRootManager["getRoots"]>[0]): string {
		if (primary?.name) {
			return primary.name
		}
		if (primary?.path) {
			return path.basename(primary.path)
		}
		return path.basename(this.cwd)
	}

	/**
	 * Format the file details header based on workspace configuration
	 */
	private formatFileDetailsHeader(): string {
		const multiRootEnabled = isMultiRootEnabled(this.stateManager)
		const roots = this.workspaceManager?.getRoots() || []

		if (multiRootEnabled && roots.length > 1) {
			const primary = this.workspaceManager?.getPrimaryRoot()
			const primaryName = this.getPrimaryWorkspaceName(primary)
			return `\n\n# Current Working Directory (Primary: ${primaryName}) Files\n`
		} else {
			return `\n\n# Current Working Directory (${this.cwd.toPosix()}) Files\n`
		}
	}

	async getEnvironmentDetails(includeFileDetails: boolean = false) {
		const host = await HostProvider.env.getHostVersion({})
		let details = ""

		// Workspace roots (multi-root)
		details += this.formatWorkspaceRootsSection()

		// It could be useful for cline to know if the user went from one or no file to another between messages, so we always include this context
		details += `\n\n# ${host.platform} Visible Files`
		const rawVisiblePaths = (await HostProvider.window.getVisibleTabs({})).paths
		const filteredVisiblePaths = await filterExistingFiles(rawVisiblePaths)
		const visibleFilePaths = filteredVisiblePaths.map((absolutePath) => path.relative(this.cwd, absolutePath))

		// Filter paths through clineIgnoreController
		const allowedVisibleFiles = this.clineIgnoreController
			.filterPaths(visibleFilePaths)
			.map((p) => p.toPosix())
			.join("\n")

		if (allowedVisibleFiles) {
			details += `\n${allowedVisibleFiles}`
		} else {
			details += "\n(No visible files)"
		}

		details += `\n\n# ${host.platform} Open Tabs`
		const rawOpenTabPaths = (await HostProvider.window.getOpenTabs({})).paths
		const filteredOpenTabPaths = await filterExistingFiles(rawOpenTabPaths)
		const openTabPaths = filteredOpenTabPaths.map((absolutePath) => path.relative(this.cwd, absolutePath))

		// Filter paths through clineIgnoreController
		const allowedOpenTabs = this.clineIgnoreController
			.filterPaths(openTabPaths)
			.map((p) => p.toPosix())
			.join("\n")

		if (allowedOpenTabs) {
			details += `\n${allowedOpenTabs}`
		} else {
			details += "\n(No open tabs)"
		}

		const busyTerminals = this.terminalManager.getTerminals(true)
		const inactiveTerminals = this.terminalManager.getTerminals(false)
		// const allTerminals = [...busyTerminals, ...inactiveTerminals]

		if (busyTerminals.length > 0 && this.taskState.didEditFile) {
			//  || this.didEditFile
			await setTimeoutPromise(300) // delay after saving file to let terminals catch up
		}
		// let terminalWasBusy = false
		if (busyTerminals.length > 0) {
			// wait for terminals to cool down
			// terminalWasBusy = allTerminals.some((t) => this.terminalManager.isProcessHot(t.id))
			await pWaitFor(() => busyTerminals.every((t) => !this.terminalManager.isProcessHot(t.id)), {
				interval: 100,
				timeout: 15_000,
			}).catch(() => {})
		}

		this.taskState.didEditFile = false // reset, this lets us know when to wait for saved files to update terminals

		// waiting for updated diagnostics lets terminal output be the most up-to-date possible
		let terminalDetails = ""
		if (busyTerminals.length > 0) {
			// terminals are cool, let's retrieve their output
			terminalDetails += "\n\n# Actively Running Terminals"
			for (const busyTerminal of busyTerminals) {
				terminalDetails += `\n## Original command: \`${busyTerminal.lastCommand}\``
				const newOutput = this.terminalManager.getUnretrievedOutput(busyTerminal.id)
				if (newOutput) {
					terminalDetails += `\n### New Output\n${newOutput}`
				} else {
					// details += `\n(Still running, no new output)` // don't want to show this right after running the command
				}
			}
		}
		// only show inactive terminals if there's output to show
		if (inactiveTerminals.length > 0) {
			const inactiveTerminalOutputs = new Map<number, string>()
			for (const inactiveTerminal of inactiveTerminals) {
				const newOutput = this.terminalManager.getUnretrievedOutput(inactiveTerminal.id)
				if (newOutput) {
					inactiveTerminalOutputs.set(inactiveTerminal.id, newOutput)
				}
			}
			if (inactiveTerminalOutputs.size > 0) {
				terminalDetails += "\n\n# Inactive Terminals"
				for (const [terminalId, newOutput] of inactiveTerminalOutputs) {
					const inactiveTerminal = inactiveTerminals.find((t) => t.id === terminalId)
					if (inactiveTerminal) {
						terminalDetails += `\n## ${inactiveTerminal.lastCommand}`
						terminalDetails += `\n### New Output\n${newOutput}`
					}
				}
			}
		}

		if (terminalDetails) {
			details += terminalDetails
		}

		// Add recently modified files section
		const recentlyModifiedFiles = this.fileContextTracker.getAndClearRecentlyModifiedFiles()
		if (recentlyModifiedFiles.length > 0) {
			details +=
				"\n\n# Recently Modified Files\nThese files have been modified since you last accessed them (file was just edited so you may need to re-read it before editing):"
			for (const filePath of recentlyModifiedFiles) {
				details += `\n${filePath}`
			}
		}

		// Add current time information with timezone
		const now = new Date()
		const formatter = new Intl.DateTimeFormat(undefined, {
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
			hour12: true,
		})
		const timeZone = formatter.resolvedOptions().timeZone
		const timeZoneOffset = -now.getTimezoneOffset() / 60 // Convert to hours and invert sign to match conventional notation
		const timeZoneOffsetStr = `${timeZoneOffset >= 0 ? "+" : ""}${timeZoneOffset}:00`
		details += `\n\n# Current Time\n${formatter.format(now)} (${timeZone}, UTC${timeZoneOffsetStr})`

		if (includeFileDetails) {
			details += this.formatFileDetailsHeader()
			const isDesktop = arePathsEqual(this.cwd, getDesktopDir())
			if (isDesktop) {
				// don't want to immediately access desktop since it would show permission popup
				details += "(Desktop files not shown automatically. Use list_files to explore if needed.)"
			} else {
				const [files, didHitLimit] = await listFiles(this.cwd, true, 200)
				const result = formatResponse.formatFilesList(this.cwd, files, didHitLimit, this.clineIgnoreController)
				details += result
			}

			// Add workspace information in JSON format
			if (this.workspaceManager) {
				const workspacesJson = await this.workspaceManager.buildWorkspacesJson()
				if (workspacesJson) {
					details += `\n\n# Workspace Configuration\n${workspacesJson}`
				}
			}

			// Add detected CLI tools
			const availableCliTools = await detectAvailableCliTools()
			if (availableCliTools.length > 0) {
				details += `\n\n# Detected CLI Tools\nThese are some of the tools on the user's machine, and may be useful if needed to accomplish the task: ${availableCliTools.join(", ")}. This list is not exhaustive, and other tools may be available.`
			}
		}

		// Add context window usage information (conditionally for some models)
		const { contextWindow } = getContextWindowInfo(this.api)

		// Get the token count from the most recent API request to accurately reflect context management
		const getTotalTokensFromApiReqMessage = (msg: ClineMessage) => {
			if (!msg.text) {
				return 0
			}
			try {
				const { tokensIn, tokensOut, cacheWrites, cacheReads } = JSON.parse(msg.text)
				return (tokensIn || 0) + (tokensOut || 0) + (cacheWrites || 0) + (cacheReads || 0)
			} catch (_e) {
				return 0
			}
		}

		const clineMessages = this.messageStateHandler.getClineMessages()
		const modifiedMessages = combineApiRequests(combineCommandSequences(clineMessages.slice(1)))
		const lastApiReqMessage = findLast(modifiedMessages, (msg) => {
			if (msg.say !== "api_req_started") {
				return false
			}
			return getTotalTokensFromApiReqMessage(msg) > 0
		})

		const lastApiReqTotalTokens = lastApiReqMessage ? getTotalTokensFromApiReqMessage(lastApiReqMessage) : 0
		const usagePercentage = Math.round((lastApiReqTotalTokens / contextWindow) * 100)

		// Determine if context window info should be displayed
		const currentModelId = this.api.getModel().id
		const isNextGenModel = isClaude4PlusModelFamily(currentModelId) || isGPT5ModelFamily(currentModelId)

		let shouldShowContextWindow = true
		// For next-gen models, only show context window usage if it exceeds a certain threshold
		if (isNextGenModel) {
			const autoCondenseThreshold =
				(this.stateManager.getGlobalSettingsKey("autoCondenseThreshold") as number | undefined) ?? 0.75
			const displayThreshold = autoCondenseThreshold - 0.15
			const currentUsageRatio = lastApiReqTotalTokens / contextWindow
			shouldShowContextWindow = currentUsageRatio >= displayThreshold
		}

		if (shouldShowContextWindow) {
			details += "\n\n# Context Window Usage"
			details += `\n${lastApiReqTotalTokens.toLocaleString()} / ${(contextWindow / 1000).toLocaleString()}K tokens used (${usagePercentage}%)`
		}

		details += "\n\n# Current Mode"
		const mode = this.stateManager.getGlobalSettingsKey("mode")
		if (mode === "plan") {
			details += "\nPLAN MODE\n" + formatResponse.planModeInstructions()
		} else {
			details += "\nACT MODE"
		}

		return `<environment_details>\n${details.trim()}\n</environment_details>`
	}
}
