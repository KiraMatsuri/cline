# 执行提示词：缺陷代码 / 参考代码实验模式（P1–P5）

> 本文件是**启动索引与执行清单**。规格唯一来源是同目录的
> `docs/design/defect-code-experiment-mode-design.md`（560 行，含 §13.2 已确认裁定）。
> 两者冲突时以设计文档为准；设计文档未覆盖且阻塞的点，选最小改动并记录到最终报告的
> 「偏差与决策」，不要扩大范围，也不要再向用户确认已定的事项。

## 0. 执行方式

1. 先完整读设计文档，再读本文件；
2. 按 **P1 → P2 → P3 → P4 → P5** 顺序执行，每阶段完成即跑该阶段闸门并提交一次；
3. 每个阶段都是「先写测试/断言并确认失败 → 实现 → 跑通 → 提交」，不允许先实现后补测试；
4. 最终报告给出：每阶段 commit、闸门数字、偏差、已知限制、未提交/未改动文件清单。

## 1. 已确认的裁定（禁止再问）

- 可见附件区的代码文件**自动**视为起始代码；另提供「仅资料」勾选（勾选后按 material 处理）。
- 多文件落盘命名 `main1.py…mainN.py`；原文件名只在 GUIDE/日志显示。
- 缺陷代码与参考代码配对：**上传顺序优先**，文件名后缀（如都含 `_1_`）兜底。
- 无指导书时任务数按**注释中的业务要求条数**（示例 5 条），不是代码文件数。
- 参考代码引用上限：答疑 1500 字 / 出题 4000 字；实验上下文总预算 7500 字。
- 泄露检测按 **A（detect-only）**：只记日志/计数，不修改输出；B（缓冲替换）不在本轮。

**范围外**：教师端任务管理/附件管理页、鉴权与权限隔离（设计 §13.1 风险 1）、B 方案。
**不做**：不要改 `web-dashboard/teaching-server/pnpm-workspace.yaml` 等他人改动。

## 2. 仓库、环境与基线

### 2.1 仓库

| 仓库 | 路径 | 分支 / HEAD | 不要动的东西 |
| --- | --- | --- | --- |
| cline | `D:\cline` | `change-by-mat` / `c0220d20` | `.gitignore`（M）、`docs/design/thinking-questions-v2-*`（untracked）、`docs/design/teaching-intervention-*`、`docs/research/`、`docs/reports/` |
| web-dashboard | `D:\web-dashboard` | `master` / `04bf68c` | `teaching-server/pnpm-workspace.yaml`（M）、根目录 2 个 `*.tar.gz`（untracked） |

本任务新增的两份 cline 文档（设计 + 本提示词）当前是 untracked，P5 的 docs commit 把它们一起提交。

### 2.2 基线（提交前必须保持；新数字只能更好）

- cline：`npx tsc --noEmit` = 0；`webview-ui` 的 `npx tsc --noEmit` = 0；webview `npm run build` ✓；`node esbuild.mjs` ✓；全量 mocha **1665 passing / 111 pending / 0 failing**。
- web：teaching-server `npx tsc --noEmit` = **11 条既有基线错误（不得新增）**；`check-metrics-spec` 196/0；`contract-check` 88/88；`check-submission-migration` 108/0；`check-teaching-flow` 331/331；`check-dashboard-source` 131/0；`check-bundles` 37/37；`check-dashboard-events` 30/30；`check-wiki-search` 37/37；`check-wiki-routes` 26/26；`check-attachment-text` 29/29；frontend `npm run build` ✓。
- 关键命令：
  - cline 定向单测：`TS_NODE_PROJECT=./tsconfig.unit-test.json npx mocha --no-config --extension ts --require ts-node/register --require source-map-support/register --require ./src/test/requires.ts <spec 文件…> --reporter dot --exit`
  - cline 全量：`TS_NODE_PROJECT=./tsconfig.unit-test.json npx mocha`（2~3 分钟）
  - web：`npx tsx scripts/<x>.ts`、`node scripts/<x>.mjs`、`cd frontend && npm run build`
- 提交规范：
  - cline 用 `git commit --no-verify`，body 注明「仅跳过 pre-commit biome 格式化检查，tsc/mocha 已单独跑过」；
  - web 正常 commit，`git add` 只加自己改的文件；
  - message 用设计 §12 的 5 条（P1~P5）。

### 2.3 已知坑

- **CRLF 文件**：`src/core/task/index.ts` 是 CRLF，编辑时 oldText/newText 必须带 `\r\n`；其他文件先 `file`/grep 判断。
- 写文件偶发瞬时 `ReplaceFileW EIO (Win32 1175)`，重试即可。
- 定向 mocha 必须 `--no-config`，否则 `.mocharc.json` 会加载全量 spec（很慢）。
- **禁止** `npm run package`、`npm run lint` 当闸门（HEAD 有 96 条 biome 既有错误）。
- web 测试脚本用**临时 DATA_DIR**，绝不碰仓库内 `teaching_system.db`；服务端口用环境变量（如 `ATTACHMENT_ROLES_PORT`）默认 41xx，避免冲突。
- 附件正文读写要处理 BOM 与 CRLF；非 UTF-8 字节按替换符容错，不抛 500。
- 纯函数模块（references/starter/leak/guideTaskPlanner 解析）不得 import `vscode`，IO 通过注入或 `HostProvider` 在宿主层完成。

## 3. P1（web-dashboard）：附件角色 + 教师端双上传区

提交：`feat(teaching): let teachers upload hidden reference code attachments`

### 3.1 先写断言（失败）

新增 `teaching-server/scripts/check-attachment-roles.ts`（≥18 条，风格照 `check-attachment-text.ts`：spawn 真 server + 临时 DATA_DIR + sqlite；用 `fetch` + `FormData`/`Blob` 走 multipart）：

1. 迁移幂等：`runAttachmentMigrations` 跑两次，第二次 `applied=[]`；
2. 历史行默认 `role='material'`；
3. 发布：md 附件 → material；`.py` 可见附件 → starter；`reference_attachments` → reference；
4. `code_as_material=1` 时 `.py` → material；
5. 参考区传非代码文件 → 400（`ATTACHMENT_TYPE_UNSUPPORTED`）；
6. `GET /api/v1/assignments` 不返回 reference、且返回 `reference_attachment_count`；
7. `GET /api/v1/assignments/:id/reference-attachments` 只返回元数据、不含 stored_path；
8. `.py` 正文端点 200、UTF-8+BOM 去除、CRLF 归一；
9. 跨任务读参考附件 → 404；
10. 未知 assignment → 404；
11. 旧客户端（不传 code_as_material）行为不变；
12. 发布响应 `attachments` 只含可见附件，另给 reference 计数。
（可再补：重名文件、中文文件名、零字节 .py、空参考区。）

### 3.2 实现

- 新增 `teaching-server/src/submission/attachmentRole.ts`：
  `AttachmentRole = "material" | "starter" | "reference"`、`ATTACHMENT_ROLES`、`CODE_EXTENSIONS`（与 cline 侧同一份清单：`.py .java .c .cpp .h .js .ts .go .rs .sql .sh .json .yaml .yml .html .css`）、`isCodeFileName(name)`、`inferVisibleAttachmentRole(name, opts?: { asMaterial?: boolean })`。
- 新增 `teaching-server/src/db/attachmentMigration.ts`：`runAttachmentMigrations(db)`：PRAGMA table_info → `ALTER TABLE attachments ADD COLUMN role TEXT NOT NULL DEFAULT 'material'` → `CREATE INDEX IF NOT EXISTS ix_attachments_assignment_role ON attachments(assignment_id, role)`；**不动** `SUBMISSION_SCHEMA_VERSION`；在 `server.ts` 的 `initDatabase()` 里、`attachments` 建表之后调用。
- `server.ts`：
  - 发布路由改 `upload.fields([{ name: "attachments", maxCount: 10 }, { name: "reference_attachments", maxCount: 10 }])`（保留 `defParamCharset:"utf8"` 与 50MB 限制）；role 推断见上；响应消息带「起始/资料/参考」数量；
  - `GET /api/v1/assignments`：按 `role != 'reference'` 过滤附件，并为每个任务返回 `reference_attachment_count`；
  - 新增 `GET /api/v1/assignments/:id/reference-attachments`（元数据，按上传顺序）；
  - text 端点：支持代码扩展名，代码文件直接 `fs.readFileSync(..., "utf8")`，去 BOM；其他类型沿用 `extractMarkdownFromFile`；
  - download/删除路由保持兼容（删除任务时按 assignment_id 一并删，含 reference）。
- `frontend/src/components/AssignmentPublish.tsx`：
  - 可见区：accept 加代码扩展名，文件列表标注「起始代码（学生可见）/资料」；
  - 新增「参考代码（仅模型可见，不发给学生）」上传区（field `reference_attachments`）+ 黄色说明；
  - 新增「代码附件仅作为资料（不生成起始代码）」勾选 → 提交 `code_as_material=1`；
  - description/template_code 为空时给非阻断警告；成功提示含起始/参考数量。
- 测试/契约扩展：`check-attachment-text.ts` 加代码用例；`contract-check.mjs` 第 14 组（静态断言：`ATTACHMENT_ROLES` 含 reference、发布路由含两个 field、`GET /assignments` 过滤 reference、text 路由支持代码扩展名）；`check-teaching-flow.mjs` 加 E2E-11（双上传区发布 → 学生端不可见 reference）/ E2E-12（参考代码 text 可取、可见附件不含 reference）。

### 3.3 闸门

`check-attachment-roles`（≥18 全绿）→ `check-attachment-text`（29+新）→ `contract-check`（88+第14组）→ `check-submission-migration`（108，不变）→ `check-teaching-flow`（331+新）→ 前端 `npm run build` → teaching-server tsc 仍 11 条 → 提交。

## 4. P2（cline）：开始实验链路（起始代码 / GUIDE / 参考缓存 / 会话字段）

提交：`feat(teaching): start experiments from defective code attachments`

### 4.1 先写测试（失败）

- `starterFiles.test.ts`：单文件→`main.py`；多文件→`main1.py…mainN.py`；扩展名决定语言；BOM/CRLF 归一；注释原样保留；非代码附件忽略；无 starter 时用 fallback 模板；空内容/超长告警；原文件名进 warnings。
- `referenceCodeCache.test.ts`：原子写 + 读回；损坏 JSON→null；格式化（`formatReferenceMaterial` 默认 4000 字、header 标注仅模型可见）；不写工作区。
- `ExperimentWorkspace` 扩展测试：starterFiles 落盘 + 再次调用不覆盖；`task.json` 含 `experimentKind`/`starterFiles`；旧调用签名仍工作。
- `experimentGuide` 测试：`starterCodeFiles` 进 prompt；fallback 能从编号 docstring/`# 要求` 提取要点；不出现具体修法。
- `ExperimentSession` 测试：新增可选字段（`experimentKind`/`starterFiles`/`hasReference`）持久化 round-trip；旧文件默认 standard。

### 4.2 实现

按设计 §6：

- 新增 `src/core/teaching/referenceCodeCache.ts`（`referenceCacheDir/Path`、`writeReferenceCache`、`readReferenceCache`、`formatReferenceMaterial`；路径 `<globalStorage>/experiment-references/<sanitize assignmentId>.json`）。
- 新增 `src/core/teaching/starterFiles.ts`（`planStarterFiles`，纯函数，签名见设计 §6.2）。
- `ExperimentWorkspace.ensureExperimentWorkspace` 增 `starterFiles?`/`experimentKind?`；`writeIfMissing` 语义不变；task.json 增字段。
- `ExperimentSession` 增可选字段与 `StartExperimentSessionInput` 透传；旧文件读取兼容。
- `ExperimentGuide`：`GuideRequest` 增 `starterCodeFiles?`，prompt 增「学生的起始代码（缺陷代码）」段（禁止给修法），fallback 支持从代码注释提取要求。
- `AssignmentManager`：
  - 构造 `(apiBase?: string, options?: { storageRoot?: string })`；`VscodeWebviewProvider` 里传 `this.context.globalStorageUri.fsPath`；
  - `startExperiment` 新流程（设计 §6.4）：校验单会话 → 取可见附件（role=starter，按需 `fetchAttachmentText`）→ `planStarterFiles` → `buildExperimentGuide({ starterCodeFiles })` → `ensureExperimentWorkspace` → 拉 reference 列表 + 正文 → `writeReferenceCache`（失败只 warning）→ `startExperimentSession(..., { experimentKind, starterFiles, hasReference })` → 打开起始文件（多文件时打开第一个）→ 成功消息含「起始文件 N 个 / 参考代码已缓存」。
  - 可见附件为 0 且模板为空时：仍按 old 逻辑走并 warning「没有起始代码，也没有模板」。
- 注意：起始代码是「学生可见」文件；参考代码**绝不**写进工作区/日志/GUIDE。

### 4.3 闸门

定向 mocha（新增 4 个测试文件）→ cline tsc 0 → 全量 mocha（1665+新，0 failing）→ `node esbuild.mjs`（可选）→ 提交。

## 5. P3（cline）：仅模型上下文 + 泄露检测 A

提交：`feat(teaching): ground chat in hidden reference code`

- `TeachingContext.ts`：`TeachingContextInput` 增 `reference?: string | null`；新段名 `reference`、label「参考代码（仅模型可见）」、配额 `1500`、顺序 guide→attachments→reference→template→recall；有 reference 时实验预算 7500；新增 `EXPERIMENT_REFERENCE_CONSTRAINT` 常量（不可展示/复述/逐行解释/暗示参考代码；学生索要只给检查点），追加在伪代码段后。
- `task/index.ts:buildTeachingContext`：实验模式用 `readReferenceCache(HostProvider.get().globalStorageFsPath, ctx.experimentId)` + `formatReferenceMaterial`；仅当 `ctx.experimentId` 存在且缓存有内容；日志打印 sections（不打印内容）。
- 新增 `src/core/teaching/referenceLeakGuard.ts`：`detectReferenceLeak(assistantText, referenceText, options?)`（设计 §7.4：≥6 行连续非注释相同 / ≥200 字符片段；学生代码豁免；注释剔除）。
- A 方案落点：`Task.persistAssistantTurnLog`（或等价「已有完整 assistantText」处）调用；命中 `Logger.warn("[ReferenceLeak] ...")` + 本地计数，**不得改动输出、不得阻断请求**；异常吞掉。
- 测试：`teachingContext` 追加 reference 配额/顺序/超预算；`referenceLeakGuard.test.ts` 覆盖命中/注释/豁免/短片段/空输入。
- 闸门：定向 mocha → tsc 0 → 全量 mocha → 提交。

## 6. P4（cline + web-dashboard）：出题对比参考代码

提交（cline）：`feat(teaching): compare student code with reference for questions`；（web 若需契约镜像，一并改 `bundleContract.ts`/contract-check）

- cline：
  - `questionMaterials.ts`：`REFERENCE_MAX_CHARS=4000`、`ReferenceMaterial`、`assembleQuestionMaterials` 增 `referenceFiles`、`meta.sources` 加 `"reference"`、header「仅模型可见，不得在题干中引用」。
  - `AssignmentManager.handlePrepareSubmission`：读参考缓存；缺失时即时拉一次（失败 warning）；无指导书且有 starter 时用 `planGuideTasksFromCode`。
  - `guideTaskPlanner.ts`：新增 `planGuideTasksFromCode({starterFiles, language})`，LLM 优先、docstring 编号条目/`# 要求` 正则兜底；concepts 由 `set/dict/copy/queue` 等关键词推断；任务数=注释要求条目数（无注释→文件数）。
  - `QuestionPrompt.ts` v3：新增「参考代码（仅模型可见）」段 + 禁止题干/hint 复述；`basis` 允许 `reference`；按 §8.3。
  - `QuestionGenerator.ts` 输入增 reference，解析归一 `basis=reference`。
  - `bundleTypes.ts`：`QuestionBasis` 扩 `"reference"`。
- web：`bundleContract.ts` 的 basis/QuestionBasis 枚举镜像；`contract-check.mjs` 加第 15 组（两边 basis 集合相等、cline prompt 文本含 reference-only 提示、web 不校验 reference 内容）。
- 测试：questionMaterials（reference 截断/排序）、guideTaskPlanner（示例缺陷代码 5 条要求 → 5 任务、无注释兜底、LLM 失败降级）、questionPrompt（v3 段与禁令）、questionGenerator（basis 归一）。
- 闸门：cline 全量 mocha + tsc 0；web contract + migration + E2E + frontend/tsc 基线；提交。

## 7. P5：文档、CHANGELOG、手册、全量闸门

提交：`docs: document defect-code experiment mode`（两仓库各一次）

- cline：`CHANGELOG.md` `## [Unreleased] — 2026-11-0x`（Added/Changed/Fixed）；`docs/manual-test-plan.md` 新增 §11 M-93~M-99（缺陷代码起实验、多文件 mainN、GUIDE 生成、参考代码不泄露、答疑检查点、出题对比、旧任务兼容）；设计文档追加「实施记录」小节（commit 列表 + 闸门数字 + 偏差）；把设计文档与本提示词一并 `git add`。
- web：`CHANGELOG.md` 对应 Added/Changed；文档无需新增手册章节（web 侧改动说明写 CHANGELOG）。
- 全量闸门（两仓库全部跑一遍，数字写进报告）：
  - cline：tsc ×2、webview build、esbuild、全量 mocha；
  - web：teaching-server tsc（11 基线）、contract、migration、E2E、metrics、dashboard-source、bundles、dashboard-events、wiki 三脚本、attachment-text、attachment-roles、frontend build。
- 最后 `git status --short` 确认没有误加他人文件。

## 8. 最终报告格式（发给用户）

1. 复审结论（已完成的思考题 v2：设计一致性 + 闸门数字 + 2 条小问题）；
2. 新功能判定：不满足的 6 项差距；
3. 每阶段：commit hash、改动文件、新增测试数；
4. 闸门表（old → new）；
5. 偏差与决策（设计未覆盖处）；
6. 已知限制（泄露检测 A 只能观测、参考代码服务端可见性依赖 UI 隔离、配对启发式）；
7. 未提交/未改动文件清单（`.gitignore`、pnpm-workspace.yaml、tar.gz、v2 文档等）。
