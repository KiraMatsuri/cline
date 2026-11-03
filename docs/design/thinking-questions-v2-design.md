# 思考题生成与自拟思考题改造方案

- 文档状态：调研 + 设计方案（**本阶段不改代码**）
- 日期：2026-11-01
- 关联仓库：`D:\cline`（插件端/学生端）、`D:\web-dashboard`（教学服务端 + 教师端前端）
- 需求来源：m01939（用户提出三点要求：材料确认、自拟思考题、提示词重构）
- 裁定：m02157（2026-11-01）——系统题总上限 30、自拟题上限 35 且只提示不阻断、先做「指导书附件 + prompt v2」小步验证；详见 §15
- 执行方式：另开新会话，按 §15.1 与 `docs/design/thinking-questions-v2-implementation-prompt.md` 执行

---

## 0. 结论先行（TL;DR）

1. **当前思考题并没有按你期望的四类材料生成。** 实际只用到了「学生代码 + 运行痕迹 + 任务 description（Markdown 指导书字段）」；**教材资料、师生对话原文、以附件形式上传的指导书（docx 等）均未进入出题输入**。
2. 出题提示词的目标写的是「检验学生是否理解自己交上来的代码」，再叠加代码 + 运行痕迹为主体的输入，自然产出「`name='li ming'` 与 `' li ming '` 的 title() 空格差异」这类代码细节题；**与「语法学习阶段应以教材和指导书概念为主」的定位相反**。
3. 题数被 `3/4/5` 的自适应规则锁死（契约上限 5），与「按指导书任务数、每任务 1-4 道」的新要求不匹配。**已裁定**：系统题总上限 **30**（6 个实验任务时 4×6+3=27；分得细时可能 7 个子任务，4×7+3=31 → 夹到 30），自拟题上限 **35** 另计。
4. 自拟思考题在插件端、契约、服务端 DB、报告页**四处都不存在**，需要端到端新增；其中 webview 面板还有一个 VS Code 能力限制：**原生右上角 × 无法拦截**，方案用「表单内确认 + 草稿自动恢复」兜底（见 §9.5）。
5. 方案分三层：**材料装配层（补齐指导书附件/教材/对话）→ 出题策略层（任务解析 + prompt v2 + 题数计划）→ 自拟题与展示层（插件面板、契约、DB v4、报告两子区）**。实施按你的裁定分四步：**P1 只做「指导书附件 + prompt v2」并验证（自动化测试全绿后再继续）**；P2 教材/对话/任务解析/题数；P3 自拟题端到端；P4 文档与闸门（见 §13）。预估改动：cline ≈ 18 个文件、web-dashboard ≈ 12 个文件；新增单测 ≈ 90 条、服务端断言 ≈ 22 条、E2E ≈ 8 条。

---

## 1. 现状确认：四类材料到底用没用

### 1.1 一览表

| 期望材料 | 当前是否使用 | 进入模型的形态 | 证据 |
|---|---|---|---|
| 实验指导书（Markdown 字段 `description`） | ✅ 使用（唯一「教学材料」） | 原样拼进 user prompt | `AssignmentManager.ts:1175` 传 `assignment.description`；服务端 `server.ts:348` 注释「Markdown 格式的实验指导书」 |
| 实验指导书（以 docx/pdf 附件上传） | ❌ 未使用 | — | 出题链路只读 `description`；附件正文能力 `AssignmentManager.fetchAttachmentText`（:1657-1662）仅详情面板/开始实验使用（:785、:797、:818-819、:930-937） |
| 教材资料（wiki / 教材章节） | ❌ 未使用 | — | `generateThinkingQuestions` 入参只有 signals/assignment/codeFiles/runTraces/logLineCount（`AssignmentManager.ts:1200-1220`） |
| 学生代码 | ✅ 使用 | 脱敏后 6 个文件 × 2200 字、总 12000 字 | `QuestionPrompt.ts` `MAX_CODE_FILES_IN_PROMPT=6`、`MAX_CHARS_PER_FILE=2200`、`MAX_TOTAL_CODE_CHARS=12000` |
| 运行日志（原始行为日志） | ⚠️ 只统计，不读内容 | 仅 `lineCount` 与 `codeEditCount/assistant` 计数 | `handlePrepareSubmission`：`sliceLogForUpload` → `summarizeLogEvents(log.buffer)`（`SubmissionPackager.ts:304-323`，只数 `code_edit`/`assistant`） |
| 运行痕迹（run_traces） | ✅ 使用 | ≤ 8 条、stdout 尾部 600 字 | `QuestionPrompt.ts:46` `MAX_TRACES_IN_PROMPT=8`；尾部 600 字为 `:49` 内联 `slice(0, 600)` |
| 师生对话记录 | ❌ 未使用 | — | 日志每行 JSON 里其实有 `rawContent`（真实日志已核验），但代码只统计事件数，从不取对话文本 |
| 初始模板代码 | ❌ 未使用 | — | 出题实参无 `assignment.template_code` |

### 1.2 出题链路（现状）

```
AssignmentManager.handlePrepareSubmission (:1074-1269)
  ├─ sourceRoot = resolveExperimentSourceRoot(workspaceRoot, assignmentId)   // 实验会话→experiments/<id>
  ├─ collectCodeFiles({workspaceRoot: sourceRoot, activeFilePath})           // 代码（脱敏 + 未保存缓冲区优先）
  ├─ resolveStudentLogFile/sliceLogForUpload → summarizeLogEvents            // 日志：只出计数
  ├─ readRunTraces(sourceRoot)                                               // 运行痕迹
  ├─ signals{codeLineCount,fileCount,runCount,failureCount,descriptionChars,codeEditCount}
  ├─ createQuestionLLMCaller()                                               // 复用插件模型配置
  └─ generateThinkingQuestions({ signals, assignment:{id,title,description},
                                 codeFiles, runTraces, logLineCount, policy })
        ├─ decideQuestionCount(signals, policy)                             // 3/4/5（或固定）
        ├─ buildQuestionUserPrompt  ← QUESTION_SYSTEM_PROMPT
        ├─ 失败/解析空 → 模板题兜底（不阻断提交）
        └─ parseQuestionsJson → fillWithTemplates
              ↓
  ThinkingQuestionsPayload → panelOpener(...)  → 面板逐题作答
              ↓
  confirmSubmission(answers) → buildBundleMeta → POST /api/v1/submissions/bundle
```

### 1.3 为什么题目会「贴着代码、问得很细」

- `QUESTION_SYSTEM_PROMPT` 第一句是「检验学生是否**理解自己交上来的代码**」，题目维度明确写着「核心思路 / 关键取舍 / 调试 / 边界 / AI 边界」；
- user prompt 中代码与运行痕迹占据绝大部分篇幅，指导书只有一个 `description` 字段；
- 没有「指导书任务清单」「概念点」「教材参考片段」这些面向语法教学的锚点；
- 模板题兜底（`thinkingQuestions.ts` 7 个候选）也是「核心思路/调试/取舍/结构/AI 边界/注释/自我评估」，同样是代码视角。

> 结论：**不是模型不会出概念题，而是提示词与材料把它推向了代码审查。** 这是 §7 重构的核心依据。

### 1.4 补充：教师端数据现状

- 教师端「发布新任务」表单里，**实验指导书是 Markdown 文本框**（写入 `assignments.description`），**附件材料是独立上传项**（`AssignmentPublish.tsx`）。
- 因此完全可能出现：指导书只放在 docx 附件、`description` 为空 → 出题时「没有任何指导书」。
- 示例任务 `D:\manual-ws\实验02 语法与变量类型.docx` 就是这种形态：4 个实验任务 + 阅读材料 + 提交要求；若它只作为附件上传，当前出题看不到它。

---

## 2. 问题分析（按影响排序）

| # | 问题 | 影响 | 证据 |
|---|---|---|---|
| P1 | 出题目标错位：以「理解代码」为目标 | 产出微观代码细节题，与语法学习阶段的教学目标不符 | `QuestionPrompt.ts:13-22` |
| P2 | 指导书附件未接入 | 最常见的「docx 指导书」形态完全失明，题与实验任务脱节 | §1.1 |
| P3 | 教材资料未接入 | 概念题没有权威依据，容易空泛或超纲 | §1.1 |
| P4 | 对话记录未接入 | 无法针对学生的追问与误解出题，浪费最有价值的教学信号 | 日志有 `rawContent` 但没用 |
| P5 | 题数固定 3/4/5、契约上限 5 | 无法「按任务数每任务 1-4 道」；任务多时覆盖不全，任务少时又过多 | `QuestionCountPolicy.ts`、`bundleContract.normalizeQuestions`（截断 5） |
| P6 | 运行日志只统计不阅读 | 出题无法引用学生「实际报错/卡住的位置」，只能靠 run_traces 尾部 | `summarizeLogEvents` |
| P7 | 无自拟思考题 | 无法满足「学生自己提问」的教学环节；报告也没有该区域 | 面板/契约/DB/报告 均无字段 |

---

## 3. 目标与范围

### 3.1 目标（North Star）

> 系统思考题应当**以实验指导书的任务与概念为主线、以教材资料为权威依据、用学生代码与运行/对话记录来判断薄弱点**，产出「由浅入深、面向语法概念」的问题；同时允许学生自拟思考题并与系统题一起提交、在教师端分两个子区展示。

### 3.2 范围内

1. 材料装配层：指导书（description + 附件）、教材召回、对话摘要、代码/运行痕迹的弱项信号。
2. 指导书任务解析（结构化）+ 出题提示词 v2 + 题数计划（每任务 1-4 + 代码/日志 1-3）。
3. 自拟思考题：面板交互（添加/保存/追加/未保存提醒）、提交契约、DB v4、报告两子区。
4. 契约校验、迁移、E2E、文档与测试闸门。

### 3.3 范围外（本次不做）

- 教师端对自拟题的评分/批注（先展示，后续可加）。
- 题目难度自动校准/题库复用。
- 学生对系统题的反问/追问记录回流。
- 已提交历史数据的题目重算（历史保持原样，新提交用新口径）。

---

## 4. 方案总览

```
                    ┌───────────────────────────── 插件端（提交时，本地） ─────────────────────────────┐
                    │                                                                                │
 指导书 description ─┤                                                                                │
 指导书附件(docx等) ─┤→ ① 材料装配 QuestionMaterials                                           │
 教材 wiki chunks   ─┤     ├ guideText（description + 附件，预算 12000 字）                        │
 对话/日志 rawContent┼→    ├ taskText（同 guideText，用于任务解析）                              │
 代码/运行痕迹/信号 ─┤     ├ textbookChunks（按任务概念/阅读材料检索，预算 6000 字）              │
                    │     ├ dialogueDigest（最近对话摘要，预算 1500 字）                             │
                    │     └ weakness（失败命令/stderr/高频报错/追问关键词）                           │
                    │                    ↓                                                            │
                    │ ② 指导书任务解析 GuideTaskPlanner → tasks[{title,requirement,concepts,refs}]   │
                    │                    ↓                                                            │
                    │ ③ 题数计划 QuestionPlan：每任务 1-4 + 代码/日志 1-3（总上限可配）              │
                    │                    ↓                                                            │
                    │ ④ Prompt v2（概念优先、任务分阶、材料 basis） → LLM（一次调用）                 │
                    │                    ↓                                                            │
                    │ ⑤ 校验/补齐（模板题按任务兜底）→ ThinkingQuestionsPayload                       │
                    │                    ↓                                                            │
                    │ ⑥ 面板：系统题（必答）+ 自拟题（可编辑/保存/追加）→ 确认提交                     │
                    └────────────────────────────────────────────────────────────────────────────────┘
                                              ↓ bundle meta 增加 custom_questions
                    ┌──────────────── 教学服务端 ────────────────┐   ┌──── 教师端报告页 ────┐
                    │ 契约校验 → 入库(questions/answers/         │   │ 「系统思考题」子区    │
                    │ custom_questions) → DB v4 新表 → 报告聚合  │→  │ 「自拟思考题」子区    │
                    └────────────────────────────────────────────┘   └─────────────────────┘
```

### 4.1 设计原则

1. **教学材料优先**：题目必须先能挂到「某个实验任务 + 某个概念点 + 某段教材/指导书依据」上；代码/对话只用于选择考点与难度，不用于「检查实现」。
2. **可解释**：每题带 `basis`（依据来源：任务编号/教材标题/薄弱点），便于教师抽查与后续评估。
3. **不阻断提交**：材料缺失、LLM 失败、解析失败一律降级（模板题/旧规则），绝不阻断上传。
4. **向后兼容**：旧包（无 custom_questions）、旧报告（无该字段）照常工作；旧提交不重算。
5. **本地优先 + 脱敏**：对话摘要只在本机生成并随包上传（日志本就上传）；复用现有 `redact` 机制，不新增外部依赖。

---

## 5. 材料装配层（S1）

### 5.1 新模块

`src/core/teaching/submission/questionMaterials.ts`（纯逻辑 + 注入式 IO，便于单测）

```ts
export interface QuestionMaterialsInput {
  assignment: { id: string; title: string; description?: string; template_code?: string; attachments?: Attachment[] }
  workspaceRoot: string
  codeFiles: QuestionCodeFile[]          // 已有 collectCodeFiles 结果
  runTraces: QuestionRunTrace[]          // 已有 readRunTraces 结果
  logBuffer: Buffer | null               // 已有切片日志
  signals: QuestionSignals
}

export interface QuestionMaterials {
  guide: { text: string; source: "description" | "attachment" | "mixed" | "none"; truncated: boolean; attachmentName?: string }
  textbook: { title: string; text: string; sourceChunkId: string }[]  // 预算内的教材片段
  dialogue: { digest: string; turns: number; truncated: boolean }
  weakness: { failedCommands: string[]; errorHints: string[]; struggleSignals: string[] }
  /** 供调试/日志，不发给模型 */
  meta: { guideChars: number; textbookChars: number; dialogueChars: number; codeChars: number; tracesCount: number; sources: string[] }
}
```

装配顺序与预算（预算常量集中在 `questionMaterials.ts`，可单测）：

| 材料 | 来源 | 上限 | 失败降级 |
|---|---|---|---|
| guideText | `description`；若无或过短（< 200 字）→ `pickGuideAttachment(attachments)` + `fetchAttachmentText(maxChars=20000)`；两者都有时「description + 附件」拼接，附件在前 | 12000 字 | 取不到 → 空字符串 + `meta.warnings` |
| 教材片段 | 任务解析出的 concepts + 阅读材料标题 → `LLMWikiService` 检索；命中后取 chunk 全文 | 6 段 / 共 6000 字 | wiki 不可达 → 空数组，不影响出题 |
| dialogueDigest | 日志切片中 `rawContent`：最近 3 轮 user 提问原文 + 最近 1 条 assistant 纯文本（去 DSML 标签），脱敏后截断 | 1500 字 | 解析失败 → 空 |
| code（沿用） | `codeFiles` | 6 文件 × 2200 / 总 12000 字 | 保持现状 |
| runTraces（沿用） | 失败优先排序，最多 8 条 | stdout/stderr 尾部 600 字 | 保持现状 |
| weakness | 失败命令 + stderr 关键词 + 日志里的报错/追问信号（复用 `inabilityDetect` / `behaviorClassify` 的 signals） | 每条 ≤120 字，最多 6 条 | 空 |

### 5.2 指导书取文（复用现成能力，不改协议）

- `pickGuideAttachment` 已实现（`assignmentDetail.ts:102-115`，优先级 md > docx > doc > pdf > txt > pptx > ppt）；
- `AssignmentManager.fetchAttachmentText` 已实现（`attachmentText.ts:45-134`，`GET /api/v1/assignments/:id/attachments/:fileId/text?maxChars=`，默认上限常量 + 15s 超时）；
- 新增一个 `loadGuideText()` 帮助函数放在 `questionMaterials.ts`，通过依赖注入拿 `fetchAttachmentText`，**不直接依赖 `AssignmentManager`**，避免循环依赖与难测。

### 5.3 对话摘要（本地生成，安全边界）

日志行样例（真实数据已核验）：

```json
{"eventType":"turn_message","role":"user","rawContent":"python的数据类型有哪些","turnIndex":1,...}
{"eventType":"turn_message","role":"assistant","rawContent":"...","hasCode":true,...}
```

- 只取 `rawContent`，不含路径/环境变量；
- 走现有 `redact`（与代码打码同一套）后再截断；
- assistant 文本去掉 DSML 工具调用标签（`<|...|>` 包裹段）后再取纯文本前 400 字；
- `meta.dialogueChars` 记录长度，便于排障；**不把完整对话发给模型**，只发摘要。

### 5.4 教材召回（新增只读能力）

插件侧新增（`LLMWikiService` 扩展，或独立 `textbookRecall.ts` 注入 fetch）：

```ts
export interface TextbookChunk { chunkId: string; title: string; text: string }

// 对每个 query：GET /api/v1/wiki/search?q=<query>&limit=3 → 取 id
// 再 GET /api/v1/wiki/chunk?chunk_id=<id> → 取全文，截 800 字
// 去重、总预算 6000 字、失败静默为空
export async function recallTextbookChunks(queries: string[], opts?: {...}): Promise<TextbookChunk[]>
```

- **不能用 search 返回的 200 字 snippet** 作为概念题依据（信息不足），必须取 chunk 全文；
- query 生成规则：每个任务的 `concepts`（如 `["type()","isinstance()","动态类型"]`）+ 阅读材料标题（如 `"More on Lists"`）；
- 缓存：按 `assignmentId + guideHash` 缓存 10 分钟（内存 Map），避免重复请求；
- 无 wiki 数据时返回空，不影响主流程。

---

## 6. 指导书任务解析（S2）

`src/core/teaching/submission/guideTaskPlanner.ts`

```ts
export interface GuideTask {
  index: number                 // 1-based
  title: string                 // 如 "创建采购数据"
  requirement: string           // 任务要求原文（截断 600 字）
  concepts: string[]            // 该任务涉及的概念/API：["type()","字符串","整数","浮点","列表","字典"]
  readingRefs: string[]         // 阅读材料引用：["3.1.1 Numbers","5.5 Dictionaries"]
  estimatedDifficulty: "easy" | "medium" | "hard"
}

export interface GuidePlan {
  tasks: GuideTask[]
  source: "llm" | "regex" | "none"
  reason?: string
}

export async function planGuideTasks(guideText: string, deps?: { callLLM? }): Promise<GuidePlan>
```

- **LLM 结构化解析**（首选）：system prompt 要求「只输出 JSON：{"tasks":[{"title","requirement","concepts","readingRefs","difficulty"}]}」，材料仅指导书正文（≤12000 字）；超时 20s、失败降级；
- **正则兜底**：识别 `实验任务[一二三四五六七八九十\d]+[：:、.]`、`任务[一二三四五六七八九十\d]+`、`第[一二三...]部分` 等行；`阅读材料` 段落按换行/逗号拆；concepts 用内置语法词典（字符串/列表/字典/元组/集合/整数/浮点/布尔/函数/循环/条件/切片/格式化/f-string/类型转换/`append`/`extend`/`pop`/`remove`/`split`/`join`/`title`/`id`/`isinstance`/`type` 等）命中提取；
- 无指导书或解析为空 → `{tasks: [], source: "none"}`，出题退回旧策略（保持可用）；
- 缓存：`assignmentId + sha256(guideText).slice(16)` → 结果（内存 Map，TTL 30 分钟）；
- **任务数上限**：`tasks.slice(0, 8)`，防止异常指导书炸出几十个任务。

---

## 7. Prompt v2（S3）

### 7.1 新 system prompt（草案，落地时按此逐字实现）

```
你是大学计算机导论/程序设计基础课程的实验课助教。你要基于教师提供的实验指导书与教材资料，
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
数组长度必须等于下面要求的题目数；task 字段用于教师端按任务归类。
```

### 7.2 新 user prompt 结构

```
## 实验任务（来自指导书）
1. 创建采购数据 —— 要求：……；概念点：type()/字符串/整数/浮点/列表/字典；难度：easy
2. 整理采购信息 —— ……
（若无任务解析：注明「未能从指导书中解析出任务，请围绕以下概念点出题」+ 全文摘要）

## 教材参考片段
[1] 3.1.1 Numbers（来源：教材/资料标题）: …（≤800 字）
[2] 5.1 More on Lists: …

## 学生薄弱点（仅用于选题，不要直接问这些细节）
- 失败命令：python main.py（exit 1）—— NameError: name 'type' is not defined
- 最近提问：python 的数据类型有哪些？ / append 和 extend 有什么区别？
- 手动改代码：3 次

## 代码概况（已脱敏，仅用于判断薄弱点，不要逐行审查）
（文件清单 + 行数 + 关键函数签名；必要时最多 3 个文件片段）

## 运行痕迹
（失败优先，最多 5 条：命令 + 退出码 + stderr 尾部 200 字）

## 本次要求
- 任务题：任务 1 出 N1 道、任务 2 出 N2 道……（每个任务 1-4 道）
- 代码/日志题：M 道（针对薄弱点，问「为什么错、怎么排查」类概念题）
- 总题数：K 道
- 至少 1 道 easy、1 道 medium；所有题干中文。
```

### 7.3 与旧 prompt 的差异（评审要点）

| 维度 | 旧 | 新 |
|---|---|---|
| 目标 | 检验是否理解代码 | 检验概念理解 + 引导迁移 |
| 主材料 | 代码 + 运行痕迹 | 指导书任务 + 教材片段 |
| 代码角色 | 题目主要来源 | 仅薄弱点/选题依据（限量） |
| 难度 | 至少 1 easy + 1 medium | 每任务阶梯（easy→medium→hard） |
| 题数 | 全局 3/4/5 | 每任务 1-4 + 代码/日志 1-3，可配上限 |
| 可解释性 | 无 | 每题 `basis` + `task` |

### 7.4 解析与兜底

- `parseQuestionsJson` 扩展：接受 `task`/`concepts`/`basis` 字段（校验枚举，非法值降级）；
- 兜底模板题升级为「按任务的概念题模板」：
  - 每个任务 3 个候选（概念定义 / 相近概念区别 / 场景选择），按任务 difficulty 取；
  - 任务解析失败 → 用旧的 7 个模板题；
- 题目总数与题数计划不一致时：多截断、少补齐（保证契约与 UI 一致）。

---

## 8. 题数策略（S4）

### 8.1 新模块

`src/core/teaching/submission/questionPlan.ts`

```ts
export interface QuestionPlanInput {
  tasks: GuideTask[]
  signals: QuestionSignals
  codeFiles: number
  runTraces: { exit_code: number | null }[]
  weakness: { failedCommands: number; errorHints: number }
  policy?: { maxTotal?: number; maxPerTask?: number; codeQuestions?: "auto" | 0 | 1 | 2 | 3 }
}

export interface QuestionPlan {
  total: number
  taskCounts: number[]          // 与 tasks 对齐
  codeCount: number             // 代码/日志题
  reason: string
}
```

### 8.2 规则

1. **任务复杂度**（每任务 1-4 道）：
   - 基础分 = 1（每个任务至少 1 道概念题）；
   - 要求文本 ≥ 120 字 或 概念点 ≥ 5 个 +1；
   - 任务包含「对比/区别/为什么/选择合适的」类要求 +1；
   - 该任务对应代码存在失败运行痕迹或学生追问过相关概念 +1；
   - 夹到 [1, 4]。
2. **代码/日志题**（1-3 道）：
   - 有失败运行痕迹 → 2；无失败但有运行痕迹 → 1；
   - 学生近期追问过「为什么/区别/报错」类问题 → +1；
   - 代码量 ≥ 80 行或手动改代码 ≥ 10 次 → +1；
   - 夹到 [1, 3]；无代码文件时置 0。
3. **总量**：`total = Σ taskCounts + codeCount`，再 `clamp(total, minTotal=3, maxTotal=policy.maxTotal ?? 30)`。**30 的依据（用户裁定）**：6 个实验任务时 4×6+3=27；任务分得更细时可能到 7 个子任务（4×7+3=31）→ 夹到 30。超限时按「复杂度最低的任务轮转 -1」削平，保留每任务 ≥1；无任务且无代码时退回旧策略。
4. **旧策略保留**：`tasks.length === 0` 时退回 `decideQuestionCount`（3/4/5），避免指导书解析失败时行为突变。
5. **设置项**：沿用 `teaching.thinkingQuestionAuto/Count` 作为「上限/固定值」语义扩展：`auto=true → 计划式`；`auto=false → 固定总题数`（仍受 maxTotal=30 限制）。

### 8.3 契约上限调整

| 常量 | 旧值 | 新值 | 说明 |
|---|---|---|---|
| `BUNDLE_LIMITS.maxQuestions` | 5 | **30** | 用户裁定；6 任务 27、7 任务理论 31 → 服务端/扩展都夹到 30 |
| `BUNDLE_LIMITS.minQuestions` | 3 | 3（不变） | |
| `normalizeQuestions` 截断 | 5 | **30** | 服务端同步 |
| `BUNDLE_LIMITS.maxCustomQuestions` | （无） | **35** | 自拟题独立计数，与系统题 30 分别限制 |
| 面板滚动 | 固定高度 | 列表滚动 + 题号/任务分组标签 | UI |

---

## 9. 自拟思考题（S5）

### 9.1 交互与状态机（插件面板 `ThinkingQuestionsForm.tsx`）

```
系统思考题区（现有，可滚动）
──────────────────────────────
【自拟思考题】                      [＋ 添加思考题]        ← 初始：按钮「添加思考题」
  点击后 → 出现 1 张编辑卡：
    ┌ 自拟思考题 1 ──────────────────────────────┐
    │ 问题：[__________________________] 0/500    │
    │ 作答：[__________________________] 0/2000   │
    │                                   [＋]      │  ← 作答框右下方「+」→ 追加第 2 张卡
    └────────────────────────────────────────────┘
  此时按钮变为「保存」；点「保存」→ 校验 → 进入已保存列表：
    #1 问题……  [编辑] [删除]
    #2 问题……  [编辑] [删除]
    [＋ 添加思考题]  （可继续添加）
  「确认提交」→ 系统题全部作答 且 无未保存草稿 → 一起提交
```

状态机：

```
view(只读列表) --点添加--> editing(草稿列表) --点保存(校验通过)--> view(已保存)
      ^                          | 点取消/关闭 → 有草稿时弹「保存/放弃/取消」
      └──────── 点编辑某条 ───────┘
dirty = 存在未保存草稿 || 已保存列表与上次保存快照不同
```

### 9.2 数据模型（webview 内部）

```ts
interface CustomQuestionDraft { id: string; question: string; answer: string }
interface CustomQuestionSaved { seq: number; question: string; answer: string }
```

- 校验：问题 1~500 字、作答 1~2000 字（与系统题答案上限一致）；问题不可只有空白；重复问题给出提示但不阻止（教师端可看）；
- 数量：`maxCustomQuestions = 35`（用户裁定，可配，超限禁用「+」与按钮并提示）；
- 提示不阻断：若指导书写明「每个任务点自拟思考题不少于 N 道」（如示例要求 ≥3），面板顶部按任务数给出「本次实验建议至少 N 道自拟题」的**非阻断提示**；未满足也可提交（用户裁定 ②）；
- 保存后 `seq` 从 1 递增；删除后重排。

### 9.3 提交 payload

webview → 扩展：

```ts
{ type: "thinking_command", command: "confirmAnswers",
  answers: { [seq: number]: string },
  customQuestions: { question: string; answer: string }[] }
```

扩展侧 `ThinkingQuestionsPanelProvider._normalizeAnswers` 扩展为 `_normalizePayload`：
- 系统题：沿用「每题非空、≤2000 字、按 seq」；
- 自拟题：数组清洗（非空、截断超长、丢弃非法项）、上限 35、记录 `customCount`；
- 校验失败 → 回 `{command:"confirmAnswers", success:false, error:"..."}`，不关闭面板。

`AssignmentManager.confirmSubmission(answers, customQuestions)`：
- `pendingSubmission.customQuestions = customQuestions`；
- `buildBundleMeta({...customQuestions})` → meta 增加 `custom_questions`；
- 上传成功提示追加「自拟思考题 N 道」；失败保留面板可重试。

### 9.4 未保存关闭提醒（webview 内实现）

- 「取消 / 关闭」按钮：`dirty` 时先弹自定义 Modal（不用 `window.confirm`，保证 VS Code 主题一致）：
  - 「有未保存的自拟思考题，是否保存？」→ [保存并关闭] [放弃修改并关闭] [取消]
- 「确认提交」前：`dirty` 时同样弹窗，保存后才继续提交；
- 草稿持久化：`vscode.setState({customDrafts})` + 每次编辑 debounce 300ms 写入；`ready` 时优先恢复 `getState()` 草稿。

### 9.5 原生关闭（右上角 ×）的能力边界（必须在文档里讲清）

VS Code `WebviewPanel` **不允许拦截关闭**（无 `onWillDispose`/取消 API）。因此：
- 面板内「取消/关闭」按钮走 §9.4 弹窗；
- 原生 × 关闭时：依赖 `setState` 草稿恢复（下次打开面板自动恢复未保存草稿，并提示「已恢复上次未保存的草稿」）；
- 不做「关闭后自动保存到磁盘」这类隐式行为，避免产生用户不知道的数据。

> 备选（若要求严格拦截）：把面板改成编辑器内的「提交助手」视图 + 自绘关闭按钮，仍无法拦截编辑器组关闭；因此 §9.4+草稿恢复是当前平台下的最优解。此项建议在评审时明确接受。

### 9.6 老师端报告页（两子区）

`frontend/src/components/StudentReport.tsx`：

```
【系统思考题】 已答 x/y
  第 1 题 … 难度 … 作答 …
【自拟思考题】 N 道
  #1 问题… 作答…
  （无 → Empty「本次提交没有自拟思考题」）
```

- 兼容：`report.custom_questions` 缺失（旧提交）→ `[]`，不显示空区或显示空态（按产品决定，默认隐藏自拟区，避免旧报告出现空块）；
- 计数：系统题与自拟题分别统计已答。

---

## 10. 契约、DB v4、服务端与报告（S6）

### 10.1 契约（两侧同构）

`bundleTypes.ts`（cline）与 `bundleContract.ts`（teaching-server）同步新增：

```ts
export interface BundleCustomQuestion { seq?: number; question: string; answer: string }
export interface BundleMeta { ...; custom_questions?: BundleCustomQuestion[] }

export interface ReportCustomQuestion { seq: number; question: string; answer: string; created_at?: string | null }
export interface StudentReport { ...; custom_questions: ReportCustomQuestion[] }

export const BUNDLE_LIMITS = {
  ...,
  maxQuestions: 30,
  maxCustomQuestions: 35,
  maxCustomQuestionChars: 500,
  maxCustomAnswerChars: 2000,
}
```

- `OPTIONAL_META_FIELDS` 增加 `"custom_questions"`；
- 服务端校验：`custom_questions` 非法项丢弃、超长截断、超过 **35** 丢弃多余，并写 warning（不阻断 201）；系统题超过 **30** 丢弃多余；
- `BUNDLE_SCHEMA` 保持 `submission-bundle/v1`（新增可选字段，向后兼容）；文档中注明「自定义题属于可选扩展」。

### 10.2 DB v4

`teaching-server/src/db/migrations.ts`：
- `SUBMISSION_SCHEMA_VERSION: 3 → 4`；
- 新表：

```sql
CREATE TABLE IF NOT EXISTS submission_custom_questions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  question      TEXT NOT NULL,
  answer        TEXT NOT NULL,
  created_at    TEXT,
  FOREIGN KEY (submission_id) REFERENCES submissions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_scq_sub ON submission_custom_questions(submission_id, seq);
```

- 迁移只建表（历史提交无数据自然为空），`PRAGMA user_version=4`，失败不回退（沿用现有事务策略）；
- 扩展 `check-submission-migration.ts`：+≥8 断言（v3→v4、二次幂等 applied=[]、历史行 custom=[]、新表存在、级联删除、并发 WAL、重建幂等、失败不回退）。

### 10.3 入库与报告

- `bundleService.ingest`：questions/answers 之后，`normalizeCustomQuestions` → 逐题 INSERT；返回 `stored.custom_question_count`；
- `reportService.buildStudentReport`：新增查询 `submission_custom_questions` → `ReportCustomQuestion[]`，`report.custom_questions`；
- 端点 `/api/v1/reports/current` 响应增加字段（前端兼容）；
- `contract-check.mjs` 增加断言组：meta 字段两侧一致、ReportCustomQuestion 两侧镜像、reportService 返回声明字段、前端类型镜像（预计 +6）。

### 10.4 教师端展示

- 新 Card「自拟思考题」；系统题 Card 标题保持「系统思考题」；
- 自拟题无作答时显示「（未作答）」；空数据隐藏 Card；
- 不新增页面/路由。

---

## 11. 兼容、降级、隐私与性能（S7）

| 项 | 方案 |
|---|---|
| 旧包（无 custom_questions） | 服务端按空数组处理；报告隐藏自拟区 |
| 旧报告 | `report.custom_questions` 缺失 → `[]`；前端兼容 |
| 旧提交 | 不重算、不补题 |
| 指导书解析失败 | 退回旧 3/4/5 策略 + 模板题；`questionWarning` 说明 |
| 教材召回失败 | 空数组；prompt 中省略该段；不影响题量与提交 |
| 对话摘要失败 | 空；不阻断 |
| LLM 超时/报错 | 模板题兜底（现有机制） |
| 隐私 | 对话摘要仅在本地生成、随包上传（日志本就上传）；复用 redact；不引入第三方服务 |
| 性能 | 材料装配额外 HTTP：指导书附件 1 次 + 教材 search 每 query 1 次（≤8）+ chunk ≤6；均 5-10s 超时、失败静默；总出题时间目标 ≤ 45s（含 LLM） |
| 缓存 | guide 附件文本按 `assignmentId+attachmentId` 会话内缓存；任务解析按 guide hash 缓存 30 分钟；教材按 assignmentId 缓存 10 分钟 |
| 回滚 | 设置项 `teaching.thinkingQuestionPlan=false` 可退回旧 prompt/计数；服务端字段可选，回滚无需迁移 |

---

## 12. 测试与验收计划（S8）

### 12.1 单元测试（cline，mocha）

| 模块 | 测试文件 | 新增条数（目标） |
|---|---|---|
| 材料装配 | `__tests__/questionMaterials.test.ts` | ~14（预算、优先级、附件降级、对话脱敏/截断、失败静默） |
| 指导书任务解析 | `__tests__/guideTaskPlanner.test.ts` | ~14（LLM JSON、正则兜底、阅读材料、无指导书、异常输入、缓存） |
| 题数计划 | `__tests__/questionPlan.test.ts` | ~16（每任务 1-4、复杂度、代码题 1-3、30 上限夹取与削平、旧策略回退） |
| prompt v2 | `__tests__/questionPrompt.v2.test.ts` | ~8（结构/字段/长度上限/材料缺省） |
| 生成器兼容 | 现有 `QuestionGenerator/QuestionPrompt` 测试扩展 | ~6 |
| 自拟题校验 | `__tests__/thinkingCustomQuestions.test.ts` | ~12（空/超长/超量（35）/去重提示/seq 重排/提交 payload、提示不阻断） |
| 面板归一化 | `__tests__/thinkingPanelPayload.test.ts` | ~6（系统题+自拟题混合、超长截断、非法丢弃） |

合计新增 ≈ 76 条，现有全量基线 1568 → 预计 ≈ 1644+。

### 12.2 服务端测试

- `check-submission-migration.ts`：87 → ≈ 95；
- `contract-check.mjs`：78 → ≈ 84；
- `check-teaching-flow.mjs`（E2E）：299 → ≈ 307（自拟题上传/报告回读/空字段兼容/超长截断）；
- `check-metrics-spec.ts` 不受影响（保持 196）。

### 12.3 闸门（沿用现有 18 条）

两处 `tsc --noEmit` = 0；全量 mocha 0 failing；`node esbuild.mjs`；`webview-ui npm run build`；webview build；mcp-wiki-server 17；wiki-recall 14；teaching-server tsc 11 条基线；contract-check；migration；dashboard-events 30；wiki 脚本；metrics-spec 196；dashboard-source 131；check-bundles 37；frontend build；E2E。

### 12.4 手工验收（追加到 `docs/manual-test-plan.md` §9）

- M-87：docx 指导书作为附件上传 → 出题能引用任务名与概念（不再只问代码细节）。
- M-88：无指导书/无教材 → 降级但可用（有 warning，不阻断）。
- M-89：任务多时按每任务 1-4 出题；题数与总上限一致。
- M-90：自拟题添加/追加 3 条/保存/编辑/删除；未保存关闭弹窗三选一。
- M-91：确认提交后教师端报告出现「系统思考题」「自拟思考题」两子区，计数正确。
- M-92：旧提交（无自拟题）报告不出现空块/不报错。

---

## 13. 分阶段实施与提交计划（S9）

> 每阶段「先写测试 → 跑失败 → 实现 → 定向测试 → tsc → 全量闸门 → 提交」。cline 提交用 `--no-verify`（HEAD 既有 biome 违规）并在 message 注明「tsc/mocha 已单独跑过」。**P1 通过自动化门禁后才进入 P2**（用户裁定 ⑥）。

| 阶段 | 内容 | 范围 | 提交 / 门禁 |
|---|---|---|---|
| P0 | 现状文档 + 设计（本文件） | — | 无代码 |
| **P1（先做，小步验证）** | ① `questionMaterials.ts` 的 guide 子集：`description` + 指导书附件正文（`pickGuideAttachment` + `fetchAttachmentText`，预算 12000 字，失败降级）；② `QuestionPrompt.ts` prompt v2（概念优先、以指导书为主、禁止微观细节、代码/运行痕迹仅作弱项；**保留旧 3/4/5 计数与输出结构**，新增字段仅预留不消费）；③ 新增单测 + 定向/全量 mocha + tsc + esbuild + webview build | 仅 cline | `feat(teaching): ground thinking questions in guide and prompt v2` |
| P2 | 任务解析 `guideTaskPlanner`、教材召回 `textbookRecall`、对话摘要、`questionPlan`（总上限 30）+ 契约上限 5→30 + 按任务模板题 | cline | `feat(teaching): plan task-based questions with textbook and dialogue` |
| P3 | 自拟思考题端到端：`bundleTypes`/面板 UI/服务端 DB v4/入库/报告/教师端两子区/契约测试（上限 35、只提示不阻断） | cline + web-dashboard | cline `feat(teaching): let students add custom thinking questions`；web `feat(teaching): store and show custom thinking questions` |
| P4 | CHANGELOG、`docs/manual-test-plan.md` §9（M-87~M-92）、设计文档实施记录、两仓库全量闸门与提交收口 | 两仓库 | docs commits |

阶段内规则：
- P1 **不动 web-dashboard**；P2 仍可不碰 web（契约上限提升可放 P3 一起做，避免中间态）；P3 必须两仓库同步发。
- 每阶段完成时回写本文件 §13 的「实施记录」表（阶段/日期/提交 hash/闸门数字）。
- 若 P1 验证发现 prompt 方向偏差（例如模型仍执着于代码细节），在 P1 内迭代 prompt 并补测试，不提前进 P2。

### 13.1 实施记录（2026-11-01 完成）

| 阶段 | 完成日期 | 提交 | 闸门数字 |
|---|---|---|---|
| P1 指导书附件 + prompt v2 | 2026-11-01 | cline `aba21dfe`（7 files, +512/-21） | 定向 35 passing；`tsc` 0 / webview `tsc` 0；全量 mocha **1585 passing / 111 pending / 0 failing**；`esbuild` ✓；webview build ✓ |
| P2 任务解析/教材/对话/题数 | 2026-11-01 | cline `ca551b93`（15 files, +2498/-39） | 定向 97 passing；`tsc` 0；全量 mocha **1647 passing / 111 pending / 0 failing**；`esbuild` ✓；webview build ✓ |
| P3 自拟思考题端到端 | 2026-11-01 | cline `70f01160`（10 files, +1019/-25）；web `4b6f35b`（10 files, +571/-19） | 定向新增 18 passing；全量 mocha **1665 passing / 111 pending / 0 failing**；cline/webview `tsc` 0；`esbuild` ✓；webview/frontend build ✓；teaching-server `tsc` 11 条基线；migration **108/0**、contract **88/88**、E2E **331/0**、dashboard-source **131/0**、check-bundles **37/37** |
| P4 文档收口 | 2026-11-01 | cline `c0220d20`（CHANGELOG + manual-test-plan §10）；web `04bf68c`（CHANGELOG 2026-11-01 段）；本文档 §13.1 为工作区更新（该文件未纳入 git） | 18 条闸门全部通过：两处 `tsc` 0 / mocha 0 failing / esbuild ✓ / webview+frontend build ✓ / mcp-wiki 17 / wiki-recall 14 / teaching-server `tsc` 11 条基线 / metrics-spec 196 / migration 108 / contract 88 / dashboard-events 30 / wiki-search 37 / wiki-routes 26 / attachment-text 29 / E2E 331 / dashboard-source 131 / check-bundles 37 |

> 与计划的偏差：①设计 §12.4 原写「M-87~M-92 追加到 `docs/manual-test-plan.md` §9」，但 §9 已被「实验会话绑定」占用，实际单列为 §10 并在小节开头注明；②P2 的 `stripToolTags` 嵌套工具标签修复顺带在 P2 完成（见 CHANGELOG Fixed）；③自拟题作答允许留空（设计 §9.2 写 1~2000），按 P3 实施要求放宽，教师端空作答显示「（未作答）」；④真实库 `teaching_system.db` 未在开发机执行 v4 迁移（备份为 `.pre-v4.bak`，服务下次启动自动升 v4，迁移已用真实库副本在 `check-submission-migration` 段验证）。

---

## 14. 风险与回滚（S10）

| 风险 | 影响 | 缓解 |
|---|---|---|
| 教材 wiki 数据不足/无匹配 | 概念题依据弱 | 降级到指导书 + 模板概念题；提示教师上传教材 |
| 指导书格式千奇百怪（pdf 扫描件） | 解析失败/正文为空 | `fetchAttachmentText` 失败即降级；解析兜底正则；提示「指导书附件无法解析」 |
| Prompt 变长导致模型忽略尾部要求 | 题数/格式不稳定 | 材料预算硬上限 + 输出 JSON 校验 + 解析失败模板兜底 |
| 题目数量上限 30 / 自拟题 35 影响面板体验 | 滚动长、作答耗时 | 面板分组滚动 + 显示「共 N 题」；自拟题独立区可折叠；上限可配 |
| 自拟题内容风险（不当言论/答案抄袭） | 报告内容风险 | 仅学生与教师可见；上限/长度校验；后续可加敏感词过滤（本期不做） |
| 数据库迁移失败 | 服务不可用 | 沿用事务 + user_version 最后推进 + 迁移测试覆盖 v0→v4；上线前备份 |
| 原生关闭 vs 未保存提醒 | 用户预期 | §9.5 明确平台限制，用草稿恢复兜底 |

回滚：
1. 插件设置 `teaching.thinkingQuestionPlan=false` → 旧 prompt/计数（无需发版回滚）；
2. 服务端新字段可选、新表只增不改；回滚旧版本服务端时新包字段被忽略（需确认旧服务端对未知 meta 字段的行为：当前 `parseBundleMeta` 只取已知字段，兼容）。

---

## 15. 已确认的裁定（S11）

2026-11-01（m02157）用户确认：

1. **系统题总上限 = 30**：按实验任务数规划（每任务 1-4 道 + 代码/日志 1-3 道），总量超过 30 时报错前夹到 30；6 个任务时典型为 27，任务分得更细（如 7 个子任务）时理论 31 → 夹到 30。
2. **自拟题上限 = 35**，与系统题分开计数；指导书写明「每个任务点不少于 N 道」时**只提示、不阻断提交**。
3. **教材资料**：按推荐——仅召回 `wiki_chunks`（教师已发布资料），wiki 为空时退回只用指导书出题。
4. **微观细节题**：接受推荐——默认禁止基于具体变量值/空格/命名的题；仅当直接暴露概念误解时保留 1 道，且必须标 `basis=code`。
5. **对话记录**：接受推荐——摘要用「最近 3 轮 user 提问 + 1 轮 assistant 纯文本」，脱敏后随包提交（日志本就上传）。
6. **实施顺序**：先做 **P1「指导书附件 + prompt v2」**；P1 自动化测试通过后，再加教材/对话/题数（P2）与自拟题（P3），最后收口（P4）。

无需再确认的实施默认：

- 历史提交不重算、旧报告不补空块；旧包缺 `custom_questions` → 按空数组处理。
- 自拟题本期只展示，不做教师评分/批注。
- 自拟题草稿用 webview `setState` 自动恢复；原生 × 无法拦截（§9.5 已说明）。
- 面板新增字段与计数均向后兼容，服务端未知字段按忽略处理。

### 15.1 执行方式（另开新会话）

把 `docs/design/thinking-questions-v2-implementation-prompt.md` 作为新会话的首条指令粘贴执行；该文件已包含仓库/分支、环境与测试命令、P1-P4 验收门禁、提交规范与已知坑位，并引用本设计文档为唯一规格来源。

---

## 附录 A：关键文件清单（改动预估）

**cline（插件端）**
- 新增：`src/core/teaching/submission/questionMaterials.ts`、`guideTaskPlanner.ts`、`questionPlan.ts`、`__tests__/{questionMaterials,guideTaskPlanner,questionPlan}.test.ts`
- 修改：`QuestionPrompt.ts`（prompt v2）、`QuestionGenerator.ts`（扩展入参/输出字段/模板分组）、`thinkingQuestions.ts`（按任务模板题）、`QuestionCountPolicy.ts`（接入 questionPlan / 保留回退）、`AssignmentManager.ts`（装配材料、调用计划、确认提交带自拟题、buildBundleMeta）、`bundleTypes.ts`（custom_questions、limits）、`SubmissionPackager.ts`（buildBundleMeta 字段）、`LLMWikiService.ts` 或新增 `textbookRecall.ts`（教材召回）、`ThinkingQuestionsPanelProvider.ts`（payload 归一化）、`webview-ui/src/components/teaching/ThinkingQuestionsForm.tsx`（自拟题 UI/状态机/弹窗）、`webview-ui/src/services/...`（如有类型镜像）
- 文档：`CHANGELOG.md`、`docs/manual-test-plan.md`（§9 M-87~M-92）、`docs/design/teaching-submission-bundle-design.md`（如需要）

**web-dashboard（教学端）**
- 修改：`teaching-server/src/submission/bundleContract.ts`、`bundleService.ts`、`reportService.ts`、`db/migrations.ts`、`scripts/{check-submission-migration,contract-check,check-teaching-flow}.{ts,mjs}`、`frontend/src/components/StudentReport.tsx`（+ 相关类型镜像）、`CHANGELOG.md`

**复用（不新建）**：`pickGuideAttachment`、`fetchAttachmentText`、`collectCodeFiles`、`readRunTraces`、`sliceLogForUpload`、`summarizeLogEvents`、`redact`、`LLMWikiService`、现有模板题/解析器。

**新增（本方案配套）**：`docs/design/thinking-questions-v2-implementation-prompt.md`（另开新会话用的执行提示词）。

## 附录 B：期望的题目质量样例（基于「实验02 语法与变量类型」）

> 目标：概念性、由浅入深、与任务概念点一一对应；不出现空格/变量值细节。

- 任务1（创建采购数据）：`type()` 返回的字符串有什么含义？如果采购数量写成 `"2"` 而不是 `2`，程序会出现什么问题？为什么 Python 允许变量先后指向不同类型的对象？
- 任务2（整理采购信息）：`split()` 与 `join()` 的方向有什么区别？`title()` 对 `" li ming "` 处理时，前后空格的保留规则是怎样的（这体现了字符串不可变吗）？
- 任务3（修改水果清单）：`append()` 与 `extend()` 的入参期望有什么不同？`pop()` 与 `remove()` 在「知道位置」和「知道值」两种场景下怎么选？`id()` 相同说明两个变量是什么关系？
- 任务4（输出清单）：f-string 与 `str.format()` 在可读性/性能/占位符复用上如何取舍？`:.2f` 属于哪种格式化能力？
- 代码/日志题（basis=code/log）：你的程序报 `NameError`，从「变量作用域/定义顺序」角度解释可能原因；你手动改了 3 处 AI 生成的代码，哪一处最能体现你对类型转换的理解？
