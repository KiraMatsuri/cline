# 执行提示词：思考题生成 v2 + 自拟思考题（给新会话）

/你是本仓库的资深工程师，接手上一个会话已经完成调研与设计、但**尚未写任何代码**的任务。请严格按本提示词与设计文档执行。

## 0. 唯一规格来源（先读）

1. `D:\cline\docs\design\thinking-questions-v2-design.md`（683 行，**唯一规格**，含现状证据、prompt 草案、题数规则、自拟题 UI/契约/DB/报告方案、测试与闸门、分期计划、已确认裁定 §15）
2. 本文件（执行约束、环境、命令、验收门禁、已知坑位）

**读完两份文档再动代码。** 若文档之间冲突，以设计文档 §15 的「已确认裁定」为准，并在最终报告里指出冲突点。

## 1. 背景一句话

当前思考题只用了「代码 + 运行痕迹 + `description` 字段」生成，没用到指导书附件、教材、对话；且题数固定 3/4/5、无自拟思考题。目标是按设计文档改造成「以指导书任务与教材概念为主、代码/日志为辅」的出题，并端到端支持学生自拟思考题。

## 2. 已确认裁定（用户 2026-11-01，禁止再问）

1. **系统题总上限 30**：每任务 1-4 道 + 代码/日志 1-3 道，总量夹到 30（6 任务典型 27；7 子任务理论 31→30）。
2. **自拟题上限 35**，与系统题分开计数；指导书要求「每任务不少于 N 道」时**只提示、不阻断提交**。
3. 教材只召回 `wiki_chunks`（教师已发布资料）；wiki 为空 → 只用指导书。
4. 微观细节题默认禁止；仅当直接暴露概念误解时保留 1 道，且必须标 `basis=code`。
5. 对话摘要 = 最近 3 轮 user 提问 + 1 轮 assistant 纯文本（脱敏、截断），随包提交。
6. **必须先完成 P1「指导书附件 + prompt v2」并让自动化测试全绿**，然后才能继续 P2/P3/P4。

## 3. 环境与仓库

- 工作目录：`D:\cline`（cline 插件/学生端，分支 `change-by-mat`）
- 教学端仓库：`D:\web-dashboard`（分支 `master`；P1/P2 不需要动，P3/P4 才动）
- 当前未提交状态（**不要误提交**）：
  - cline：`M .gitignore`（非本任务）、`?? .tmp/`、`?? docs/design/*.dsh-ops-update-*.lock`（临时，收尾删）、`?? docs/design/teaching-intervention-p5..p8*.md`（既有他人文档）、`?? docs/design/thinking-questions-v2-design.md`、`?? docs/reports/`
  - web：`M teaching-server/pnpm-workspace.yaml`（他人改动，**不要提交**）、`?? web-dashboard-changes-since-2026-09-29.tar.gz*`
- 提交规范：cline 用 `git commit --no-verify`（HEAD 既有 biome 违规），message body 注明「仅跳过 pre-commit biome 格式化检查，tsc/mocha 已单独跑过」；一次提交只含本任务文件；每阶段结束更新 `CHANGELOG.md`。
- 代码风格：中文注释解释「为什么」；mocha + chai；测试在 `__tests__/`；临时目录用 `fs.mkdtempSync(path.join(os.tmpdir(), ...))` 并在 `afterEach` 清理。**不新增依赖。**

## 4. 测试与闸门命令

### cline
```bash
cd /d/cline
npx tsc --noEmit                       # 必须 exit 0
cd webview-ui && npx tsc --noEmit      # 必须 exit 0
cd /d/cline && $env:TS_NODE_PROJECT='./tsconfig.unit-test.json'; npx mocha   # 全量（用后台/长超时；当前基线 1568 passing / 111 pending / 0 failing）
node esbuild.mjs                       # 必须成功
cd webview-ui && npm run build         # 必须成功
```
定向单测（`.mocharc` 会加载全量 spec，定向时必须 `--no-config`）：
```bash
cd /d/cline && TS_NODE_PROJECT=./tsconfig.unit-test.json npx mocha --no-config --extension ts \
  --require ts-node/register --require source-map-support/register --require ./src/test/requires.ts \
  <测试文件...> --reporter dot --exit
```

### web-dashboard（P3/P4）
```bash
cd /d/web-dashboard/teaching-server
npx tsc --noEmit                                   # 只允许既有 11 条基线错误，不许新增
npx tsx scripts/check-metrics-spec.ts              # 基线 196/0
npx tsx scripts/check-submission-migration.ts      # 基线 87/0
node scripts/contract-check.mjs                    # 基线 78/78
npx tsx scripts/check-dashboard-events.ts          # 30/30
node scripts/check-wiki-search.ts 2>/dev/null || npx tsx scripts/check-wiki-search.ts
node scripts/check-wiki-routes.mjs && npx tsx scripts/check-attachment-text.ts
node scripts/check-teaching-flow.mjs               # E2E 基线 `总计 299 项断言：通过 299，失败 0`
node /d/web-dashboard/backend/scripts/check-dashboard-source.mjs   # 131/131
node /d/web-dashboard/backend/scripts/check-bundles.mjs            # 37/37
cd /d/web-dashboard/frontend && npm run build
```

## 5. 分期执行（严格顺序）

### P1（先做，小步验证）——只动 cline

**新增** `src/core/teaching/submission/questionMaterials.ts`：
- 常量：`GUIDE_MAX_CHARS = 12000`、`GUIDE_MIN_DESCRIPTION_CHARS = 200`；
- 类型：`GuideMaterial { text: string; source: "description" | "attachment" | "mixed" | "none"; attachmentName?: string; truncated: boolean; warnings: string[] }`、`QuestionMaterialsInput`、`QuestionMaterials`（P1 只填 `guide`，其余字段留空/TODO P2，接口一次性定好，P2 再补实现）；
- `export async function loadGuideText(input: { assignment: { id: string; description?: string; attachments?: AttachmentLike[] }; fetchAttachmentText: (assignmentId: string, attachmentId: string | number) => Promise<{ ok: boolean; text?: string; error?: string }> }): Promise<GuideMaterial>`
  - 规则：`description` trim 后 ≥ 200 字 → 以 `description` 为主；否则尝试 `pickGuideAttachment(attachments)`（复用 `src/core/teaching/assignmentDetail.ts` 现成函数，先转成它的输入类型）并 `fetchAttachmentText` 取正文；
  - 两者都有 → 按设计 §5.1「附件在前 + description 追加」，总长 `slice(0, GUIDE_MAX_CHARS)`；
  - 取不到/异常 → 空字符串 + warnings，**绝不抛出**；
- 单测 `src/core/teaching/submission/__tests__/questionMaterials.test.ts` ≥ 10 条（description only、附件兜底、两者拼接顺序、附件失败降级、都为空、12000 截断、空白 description、无 attachments、fetch 抛错、source 标记）。

**修改** `src/core/teaching/submission/QuestionPrompt.ts`：
- 按设计 §7.1 重写 `QUESTION_SYSTEM_PROMPT`（概念优先、以指导书任务/概念为主线、禁止变量值/空格/命名等微观细节、代码与运行痕迹只用于判断薄弱点、输出 JSON 数组含 `task?/question/intent/difficulty/hint/concepts?/basis?`）；
- `QuestionPromptInput` 增可选 `guideText?: string`；`buildQuestionUserPrompt` 增「实验指导书」段（优先 `guideText`，回退 `assignment.description`，≤12000 字），代码/运行痕迹段保留但注明「仅用于判断薄弱点，不要逐行审查」；
- **P1 不改题数与决策逻辑**（仍走 `decideQuestionCount` 3/4/5），新增输出字段只在解析时容错保留、不消费；
- 更新/新增 prompt 测试：断言包含概念优先、禁止微观细节、指导书段、输出 JSON 约束；旧断言按新文案更新。

**修改** `src/core/teaching/submission/QuestionGenerator.ts`：
- `QuestionGeneratorInput` 增可选 `guideText?: string`，传入 `buildQuestionUserPrompt`；其余逻辑不动；
- 模板题兜底保持原样（P2 再按任务分组）。

**修改** `src/core/teaching/AssignmentManager.ts`（`handlePrepareSubmission`，约 :1074-1269）：
- 在 `generateThinkingQuestions` 之前：`const guide = await loadGuideText({ assignment, fetchAttachmentText: (a, f) => this.fetchAttachmentText(a, f) })`（`this.fetchAttachmentText` 已是 public，:1657 附近）；
- 把 `guide.text` 传入 `generateThinkingQuestions({..., guideText: guide.text})`；
- 失败静默（try/catch + Logger.warn），不得阻断提交；日志里记录 `guideSource/guideChars` 便于排障。

**P1 验收门禁（全绿才提交）**：
1. 新增/修改单测全过；
2. `npx tsc --noEmit`（cline）0；`webview-ui tsc` 0（未改 webview，跑一遍确认）；
3. 全量 mocha 0 failing（基线 1568 + 新增）；
4. `node esbuild.mjs`、`webview-ui npm run build` 成功；
5. 提交：`feat(teaching): ground thinking questions in guide and prompt v2`。

> P1 全绿后**不要停**，继续 P2（用户已授权「通过自动化测试即可加后续」）。若 P1 发现 prompt 方向偏差（模型仍出代码细节题），先迭代 prompt + 补测试，不得跳过。

### P2——教材/对话/任务解析/题数（cline）

按设计 §5.3、§5.4、§6、§8 实现：
- `textbookRecall.ts`：`recallTextbookChunks(queries, opts)` — `GET /api/v1/wiki/search?q=&limit=3` 取 id → `GET /api/v1/wiki/chunk?chunk_id=` 取全文（每段截 800 字、总 6000 字、去重、失败静默）；可注入 fetch 便于单测；
- `guideTaskPlanner.ts`：`planGuideTasks(guideText, deps)` → `{tasks[{index,title,requirement,concepts,readingRefs,estimatedDifficulty}], source:"llm"|"regex"|"none"}`；LLM JSON 优先，正则兜底（`实验任务[一二三...]` 等），任务数上限 8，缓存（assignmentId+guideHash，TTL 30 分钟）、异常降级 `source:"none"`；
- `questionMaterials.ts`：补齐 textbook / dialogue / weakness 三块（dialog 从日志 `rawContent` 提取：最近 3 轮 user + 1 条 assistant 纯文本，走现有 `redact`，去 DSML 标签，≤1500 字）；
- `questionPlan.ts`：按设计 §8.2 实现 `planQuestionCounts(input)`：每任务 1-4 + 代码/日志 1-3，总上限 30，超限按低复杂度轮转 -1；`tasks.length===0` 退回旧 `decideQuestionCount`；
- `bundleTypes.ts`：`BUNDLE_LIMITS.maxQuestions: 5 → 30`（两侧服务端 P3 同步前，cline 先改；服务端旧 normalize 会截 5，P3 一起放宽）；
- `QuestionPrompt.ts`/`QuestionGenerator.ts`：user prompt 增加任务段落、教材片段段、对话/薄弱点段；解析支持 `task/concepts/basis`；模板题按任务分组兜底；
- 测试：`questionPlan.test.ts` ~16、`guideTaskPlanner.test.ts` ~14、`textbookRecall.test.ts` ~8、`questionMaterials` 补 dialogue/weakness ~8、prompt 扩展 ~8；
- 门禁同 P1；提交 `feat(teaching): plan task-based questions with textbook and dialogue`。

### P3——自拟思考题端到端（cline + web-dashboard）

cline：
- `bundleTypes.ts`：`BundleCustomQuestion{seq?,question,answer}`、`BundleMeta.custom_questions?`、`BUNDLE_LIMITS{maxQuestions:30,maxCustomQuestions:35,maxCustomQuestionChars:500,maxCustomAnswerChars:2000}`、`ThinkingQuestionsPayload` 增 `customQuestionHint?`（非阻断提示用，可选）；
- `SubmissionPackager.buildBundleMeta`：`options.customQuestions?` → meta `custom_questions`（清洗长度/数量）；
- `AssignmentManager.confirmSubmission(answers, customQuestions?)`：存 pending、上传带 custom；成功提示加「自拟思考题 N 道」；
- `ThinkingQuestionsPanelProvider`：`confirmAnswers` 消息增 `customQuestions` 并归一化校验（非空、≤500/2000、≤35；失败回 error 不关面板）；
- `webview-ui/src/components/teaching/ThinkingQuestionsForm.tsx`：按设计 §9.1-§9.5 实现（添加→编辑→保存；作答框右下角 + 追加；按钮 添加/保存 切换；未保存时取消/关闭/提交弹三选一；`vscode.setState` 草稿 debounce 恢复；`maxCustomQuestions=35`；指导书要求提示非阻断）；
- 单测：`thinkingCustomQuestions.test.ts` ~12、`thinkingPanelPayload.test.ts` ~6。

web-dashboard：
- `teaching-server/src/submission/bundleContract.ts`：`BundleCustomQuestion`、`BundleMeta.custom_questions`、`OPTIONAL_META_FIELDS` 增 `"custom_questions"`、`ReportCustomQuestion`、`StudentReport.custom_questions`、`BUNDLE_LIMITS` 类常量（如已有则扩展）；
- `bundleService.ts`：`normalizeCustomQuestions`（清洗、≤35、长度截断、warning）+ 逐题入库；返回计数；
- `db/migrations.ts`：`SUBMISSION_SCHEMA_VERSION 3 → 4`，新表 `submission_custom_questions(id, submission_id, seq, question, answer, created_at)` + 索引；失败不回退 `user_version`；
- `reportService.ts`：查询 custom 表 → `ReportCustomQuestion[]`；
- 脚本：`check-submission-migration.ts` 87 → ≥95（v3→v4、幂等、历史空、级联、失败不回退、WAL）；`contract-check.mjs` 78 → ≥84（meta 镜像、ReportCustomQuestion 镜像、reportService 字段）；`check-teaching-flow.mjs` 299 → ≥307（自拟题上传/回读、空字段兼容、超长截断、上限）；
- `frontend/src/components/StudentReport.tsx`：两子区「系统思考题（已答 x/y）」「自拟思考题（N 道）」，旧数据无 custom 时隐藏该区；`npm run build`；
- 迁移前把 `teaching-server/teaching_system.db` 复制一份 `.pre-v4.bak`（不要提交备份）；
- 提交（两仓库各一次）：cline `feat(teaching): let students add custom thinking questions`；web `feat(teaching): store and show custom thinking questions`。

### P4——文档与收口

- 两仓库 `CHANGELOG.md` 追加 `## [Unreleased] — 2026-11-0x`（Added/Changed/Fixed）按设计实施结果；
- `docs/manual-test-plan.md` 新增 §9「思考题生成 v2 与自拟题」M-87~M-92（按设计 §12.4）；
- 设计文档 §13 增加「实施记录」表（阶段/日期/commit/闸门数字）；
- 清理：`.tmp/`、`.dsh-ops-update-*.lock`、`docs/reports/` 如非本任务则不动、临时脚本；
- 全量 18 条闸门逐条跑一遍（设计 §12.3），两仓库 `git status --short` 确认只剩既有他人改动；
- 最后向用户报告：每阶段 commit、测试数字、闸门结果、遗留风险（原生 × 关闭限制、wiki 无数据降级等）。

## 6. 已知坑位（务必遵守）

1. `src/core/task/index.ts`、`src/core/teaching/AssignmentManager.ts`、`webview-ui` 部分文件是 **CRLF**：编辑工具的 oldText/newText 必须带 `\r\n`；用精确小补丁，**不要整文件重写**（否则 diff 噪声巨大）。
2. 偶发 `ReplaceFileW EIO (Win32 1175)` 瞬时错误：重试同一编辑即可，不要改用 shell 覆盖。
3. 全量 mocha 会加载全部 spec（`.mocharc` spec 全量）：定向测试必须 `--no-config`，否则很慢。
4. **不要运行 `npm run package` / `vsce package`**（`npm run lint` 有 HEAD 既有 96 条 biome 错误）；如确需打包，按上游做法临时置空 `vscode:prepublish` 后 `npx vsce package --no-dependencies` 并恢复。
5. 不要动 `D:\web-dashboard\teaching-server\pnpm-workspace.yaml`、`D:\cline\.gitignore`、`docs/design/teaching-intervention-*`、`docs/research/` 等既有他人改动。
6. 服务端 `teaching-server` tsc 有 **11 条既有基线错误**，判断标准是「条数不变、无新增」。
7. 教材召回必须取 `/api/v1/wiki/chunk` 全文（200 字 snippet 不够），并做总预算与失败静默。
8. 出题链路任何新增 IO 都必须可失败降级，**绝不阻断提交**。

## 7. 与用户确认的边界（本轮不要再问）

- 上限 30/35、只提示不阻断、教材范围、微观题规则、对话摘要范围均已定（§2）；
- P1 通过自动化门禁即可继续 P2-P4；不需要中途等用户点头；
- 若某阶段连续 2 次无法让闸门全绿，停下来把「现象/命令/报错/已排查」写进报告再问，不要硬改。

## 8. 最终报告格式

按阶段各写一段：`阶段 | commit hash | 新增/修改文件 | 测试数字 | 闸门结果`；最后附：两仓库 `git log --oneline -10` 片段、遗留风险与建议复验的手工用例（M-87~M-92）。
