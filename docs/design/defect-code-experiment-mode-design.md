# 缺陷代码 / 参考代码实验模式 —— 修改设计方案

> 状态：**设计稿（未实施）**。基于 2026-11-02 的现状复审（思考题 v2 + 自拟思考题已提交并实测通过）与用户新需求编写。
> 范围：cline 插件端 + `web-dashboard` 教学服务端/教师端。
> 约束：本文件只描述方案，不改动代码。

---

## 0. 结论摘要

### 0.1 复审结论（思考题 v2 实施）

结论：**实现与设计一致，自动化闸门全绿，可以在此基础上继续扩展。**

| 复审项 | 结果 |
| --- | --- |
| cline `npx tsc --noEmit` | exit 0 |
| webview-ui `npx tsc --noEmit` | exit 0 |
| webview `npm run build` | exit 0 |
| `node esbuild.mjs` | exit 0 |
| cline 全量 mocha | **1665 passing / 111 pending / 0 failing**（v2 前 1568，+97） |
| teaching-server `npx tsc --noEmit` | 11 条既有基线错误（与 v2 前一致，无新增） |
| `check-metrics-spec` | 196 / 0 |
| `contract-check` | **88 / 88**（v2 前 78，+10） |
| `check-submission-migration` | **108 / 0**（v2 前 87，+21） |
| `check-teaching-flow` E2E | **331 / 331**（v2 前 299，+32） |

设计落地核对：指导书附件 + prompt v2（`aba21dfe`）、任务解析 + 教材召回 + 题数计划（`ca551b93`）、自拟思考题前后端（`70f01160` + web `4b6f35b`）、文档（`c0220d20` / web `04bf68c`）。四类材料中，「实验指导书 / 教材 / 对话 / 代码与运行日志」已全部进入出题链路（材料缺省时逐级降级，不阻断提交）。

复审发现的小问题（不阻塞设计）：

1. `docs/design/thinking-questions-v2-design.md`、`...-implementation-prompt.md` 仍是 **untracked**，建议补一次 docs commit。
2. 复审时补跑了 webview build 与 esbuild（均通过）；后续 CI/闸门清单应把这两步固定写回。
3. `.gitignore` 有一处未提交的清理改动（删除重复条目），来源不明，本设计不动它。

### 0.2 新功能判定

用户提出的「只上传缺陷代码 / 额外上传参考代码」模式，**当前设计不满足**，差距 6 项：

| # | 差距 | 现在为什么不满足 |
| --- | --- | --- |
| 1 | 附件没有「学生可见 / 仅模型」角色 | `attachments` 表只按任务关联，`GET /api/v1/assignments` 把全部附件返回学生端，详情面板可看可下载 |
| 2 | 开始实验不读附件、不生成起始文件 | `startExperiment` 只用 `template_code` 写单个模板文件；附件只读不卖，从不复制 |
| 3 | GUIDE 不参考缺陷代码 | `buildExperimentGuide` 的输入只有标题/描述/教师指导书/模板/教材片段，没有缺陷代码 |
| 4 | 没有「仅 LLM 可见」参考代码的注入位 | 教学上下文只有 guide/attachments/template/recall；出题材料也没有参考代码 |
| 5 | 教师端只有一个上传区，且 accept 不含 `.py` | `AssignmentPublish.tsx` 单区上传；文件选择器过滤掉了代码文件 |
| 6 | 服务端附件正文端点不支持代码文件 | `/attachments/:fileId/text` 白名单是 md/txt/pdf/doc(x)/ppt(x)，`.py` 返回 415 |

方案按四段落地（P1 服务端/教师端 → P2 插件起实验 → P3 仅模型上下文 → P4 出题对比 → P5 文档/闸门）。

---

## 1. 需求与验收标准

### 1.1 用户需求（原文要点）

1. 某些实验教师不上传实验指导书，而是上传**有缺陷的代码文件**，实验要求写在代码注释里；学生阅读代码与注释，修复缺陷代码完成实验。
2. 当教师只上传缺陷代码作为附件、模板代码与实验指导书输入框均为空时，系统需完成：
   - (1) 分析缺陷代码，阅读其中的代码与注释；
   - (2) 学生开始实验时，把附件中的缺陷代码生成为完成实验的 `main.py`；若有多个代码附件，同样生成多个文件（如 `main1.py`、`main2.py`），提交时需提交全部代码文件；
   - (3) 依据缺陷代码为学生编写简单的实验指引 `GUIDE.md`；
   - (4) 教师可能同时上传两份代码：缺陷代码（给学生修复，可见）与修复后的标准代码（**不提供给学生，仅供 LLM 参考**），后者需要有独立的附件上传区。
3. 参考代码的用途：学生答疑对话的上下文；学生提交时作为对比基线，用于设计思考题。

### 1.2 验收标准

- A1：教师只上传 1 个缺陷代码、描述/模板留空 → 开始实验后实验目录出现与缺陷代码内容一致的 `main.py`（保留注释），且 `GUIDE.md` 非占位、内容围绕该缺陷代码。
- A2：上传 3 个缺陷代码 → 生成 `main1.py/main2.py/main3.py`；提交包内包含全部 3 个文件。
- A3：上传参考代码后：学生端任务列表/详情面板/下载/报告均**看不到**参考代码；插件内部答疑上下文与出题材料可读到它。
- A4：教师端有独立「参考代码（仅模型可见）」上传区，`accept` 允许 `.py` 等代码文件。
- A5：无缺陷代码、无参考代码的旧任务行为不变（回归零差异）。
- A6：所有新增 IO 失败都只降级 + warning，不阻断开始实验/提交。

---

## 2. 现状与差距（证据）

### 2.1 关键代码位置（复审实测）

| 能力 | 现状 | 证据 |
| --- | --- | --- |
| 附件上传 | 单字段 `upload.array("attachments")`，10 文件 / 50MB，无类型过滤 | `teaching-server/src/server.ts:587-668`、`:308-317` |
| 学生端任务列表 | 返回该任务**全部** attachments | `server.ts:686-719` |
| 附件正文 | 仅 md/txt/pdf/doc/docx/ppt/pptx；`.py` → 415 | `server.ts:847-929` |
| 附件下载 | 按 fileId 直下，无角色过滤 | `server.ts:939+` |
| 数据库 | `attachments(id, assignment_id, original_name, stored_path, file_size, mime_type, uploaded_at)`，无角色列 | `server.ts:377-390` |
| 教师端发布表单 | 描述/模板可空；单上传区；accept 无 `.py` | `frontend/src/components/AssignmentPublish.tsx` |
| 开始实验 | 只读 `template_code` + 生成 GUIDE，不读附件 | `AssignmentManager.ts:926-989`（startExperiment）、`:884-920`（buildExperimentGuide） |
| 实验目录初始化 | 单模板文件 + GUIDE + attachments/ + `.cline-logs/` + `.teaching/task.json` | `ExperimentWorkspace.ts:ensureExperimentWorkspace` |
| 提交收集 | 递归收集实验目录代码文件（多文件天然支持） | `SubmissionPackager.ts:collectCodeFiles` |
| 教学上下文 | 实验目录 `attachments/` + guide + template + recall，总预算 6000 | `task/index.ts:1182-1208`、`TeachingContext.ts` |
| 出题材料 | description/附件指导书、教材召回、对话摘要、薄弱点、代码、运行痕迹 | `questionMaterials.ts` |
| 无指导书时 | 任务解析为空 → 退回 `decideQuestionCount` 3/4/5 通用题 | `guideTaskPlanner.ts`、`questionPlan.ts` |
| 面板/报告 | 系统题 + 自拟题两子区（v2 已完成） | `ThinkingQuestionsForm.tsx`、`StudentReport.tsx` |

### 2.2 差距说明（逐条对应 §0.2）

1. **角色缺失**：附件只有「属于哪个任务」，没有「给谁看」。参考代码一旦上传，任何调用 `GET /api/v1/assignments` 的组件/人都能拿到元数据，下载端点也能直接取文件。
2. **起始文件不是附件**：起始文件是 `assignments.template_code` 字符串（单文件、单语言），附件目录只用于学生手动下载。
3. **GUIDE 输入缺代码**：`GuideRequest` 只有 title/description/teacherGuide/template/snippets，无法「阅读注释里的要求」。
4. **无隐藏上下文通道**：`TeachingContextInput` 的段是固定的 guide/attachments/template/recall/index，没有「仅模型可见」段；`questionMaterials` 同理。
5. **上传 UI/白名单**：教师端与文本端点都不认识代码文件。
6. **无参考代码对比**：出题 prompt 只有「学生的代码」，没有「标准答案」，无法做差异对比。

---

## 3. 总体设计

### 3.1 三个概念

- **material（普通附件）**：教师上传的资料（docx/md/pdf/图片/压缩包…），学生可见、可下载。
- **starter（起始代码 / 缺陷代码）**：学生可见的代码附件；开始实验时被复制进实验目录（`main.py` / `main1.py…`），是学生的改写对象。
- **reference（参考代码 / 标准答案）**：**仅模型可见**。不进入学生端任务列表/详情/下载/报告/工作区；只进入扩展的隐藏缓存、答疑上下文与出题材料。

### 3.2 一句话架构

> 服务端给附件加 `role` 并在学生端过滤 `reference`；教师端新增独立参考代码上传区；插件开始实验时把 `starter` 写成多文件起始代码、用缺陷代码生成 GUIDE、把 `reference` 拉进 globalStorage 隐藏缓存；答疑/出题按需读取隐藏缓存，prompt 明确禁止泄露参考代码。

### 3.3 关键不变量

- I1：`reference` 文件内容**永不**写入学生工作区（包括 `.teaching/`、`.cline-logs/`）。
- I2：`reference` 元数据不进学生端 UI（任务列表、详情面板、报告页）。
- I3：任何新 IO（下载、文本解析、缓存读写）失败都降级 + warning，不改变「可开始/可提交」。
- I4：旧任务/旧客户端/旧提交行为不变。

---

## 4. 服务端与数据库改造（P1）

### 4.1 数据库迁移

```sql
ALTER TABLE attachments ADD COLUMN role TEXT NOT NULL DEFAULT 'material';
CREATE INDEX IF NOT EXISTS idx_attach_role ON attachments(assignment_id, role);
```

- 实现方式：新增 `teaching-server/src/db/attachmentMigration.ts`，导出 `runAttachmentMigrations(db): Promise<{applied: string[]}>`；先 `PRAGMA table_info(attachments)` 判断列是否存在，再 ALTER（幂等，重复执行 `applied: []`）。
- 不占用 `PRAGMA user_version`（该值已由 submission 迁移 v4 使用）；附件库与提交库共库但版本语义分开。
- 迁移脚本测试：`teaching-server/scripts/check-attachment-roles.ts`（新建，≥18 断言：新库建列、旧库补列、重复执行幂等、默认值 material、索引存在、删除任务级联行为不变…）。

### 4.2 发布接口

`POST /api/v1/teacher/assignments`：

- 由 `upload.array("attachments")` 改为：

```ts
upload.fields([
  { name: "attachments", maxCount: 10 },          // 学生可见资料/缺陷代码
  { name: "reference_attachments", maxCount: 10 } // 仅模型可见参考代码
])
```

- 角色判定（P1 采用自动规则，见 §12 Q1）：
  - `attachments` 区：扩展名属于代码集合（`.py .java .c .cpp .h .js .ts .go .rs`）→ `starter`；其他 → `material`。
  - `reference_attachments` 区：一律 `reference`。
- 校验：`attachments` 与 `reference_attachments` 合计 ≤10；单文件 ≤50MB；`description`/`template_code` 可空；若有 `starter` 但没有任何可读代码内容 → warning 不拒绝（服务端不做内容解析）。
- 响应：`data.attachments` 增加 `role`；另返回 `starter_count`、`reference_count`。

### 4.3 查询/下载/正文接口

- `GET /api/v1/assignments`（学生端口）：附件只返回 `role IN ('material','starter')`，字段增加 `role`；新增 `reference_attachment_count`（仅数量，不暴露文件名/id）。
- 新增 `GET /api/v1/assignments/:id/reference-attachments`：返回 `id/original_name/file_size/mime_type` 列表（供插件拉取；无参考代码返回 `[]`）。
- 新增 `GET /api/v1/teacher/assignments/:id/attachments`（教师端管理用，可选；与学生端区分）。
- `GET /api/v1/assignments/:id/attachments/:fileId/text`：白名单增加代码扩展名 `.py .java .c .cpp .h .js .ts .go .rs .sql .sh .json .yaml .yml .html .css`，代码文件按 UTF-8 读取（去掉 BOM，非法字节替换 `�` 而不是报错）；统一换行，遵循 `maxChars`（默认 200000，上限 1M）。
- 下载端点保持不变（教师端仍可用；学生端只拿得到非 reference 的元数据）。

### 4.4 契约与测试

- `contract-check.mjs` 新增第 14 组（≥8 断言）：附件 role 枚举三值、学生端过滤 reference、`reference_attachments` 字段、text 端点代码扩展名白名单、发布响应计数、旧任务默认 material。
- `check-attachment-text.ts` 增加代码文件用例（`.py`/`.md`/含 BOM/超长截断/非 UTF-8）。
- `check-teaching-flow.mjs` 增加：
  - E2E-11：发布「缺陷代码 2 个 + 参考代码 1 个」任务 → `GET /assignments` 学生视图看不到参考代码、`reference_attachment_count=1` → starter 文本端点可取。
  - E2E-12：旧任务（无 role）回归：学生端仍看到全部附件（默认 material）。
- 冒烟：`npx tsc --noEmit`（11 条基线不变）、`node scripts/contract-check.mjs`（88→96+）。

---

## 5. 教师端 UI 改造（P1）

`frontend/src/components/AssignmentPublish.tsx`：

1. 现有「附件材料」区：
   - `accept` 追加代码扩展名；提示「代码文件会作为学生的起始代码（缺陷代码模式），开始实验时生成 main.py / main1.py…」；
   - 列表项根据扩展名显示「起始代码 / 资料」标签。
2. 新增「参考代码 / 标准答案（仅模型可见）」区：
   - `accept` = 代码 + `.txt/.md`；`multiple`；独立预览列表；
   - 提示条（黄色）：「该区文件不会展示给学生，也不进入学生工作区；仅用于 AI 答疑与思考题设计。」
   - 上传字段名 `reference_attachments`。
3. 表单提示：`描述`/`模板代码` 均可留空；若两者都空且无代码附件 → 警告「将生成占位模板与通用指导书」。
4. 发布成功提示增加「起始代码 N 个 / 参考代码 M 个」。

`frontend` 无 TS 类型检查，靠 lint + build；新增 UI 文案与前端约定一致（中文、VS Code 无依赖）。

---

## 6. 插件：开始实验链路（P2）

### 6.1 新增模块

`src/core/teaching/referenceCodeCache.ts`（纯函数，可单测）：

```ts
export interface ReferenceCodeFile { name: string; content: string; bytes: number }
export interface ReferenceCodeCache { assignmentId: string; fetchedAt: string; files: ReferenceCodeFile[] }

export function referenceCacheDir(storageRoot: string): string; // <storageRoot>/teaching/references
export function referenceCachePath(storageRoot: string, assignmentId: string): string;
export function writeReferenceCache(input: { storageRoot: string; assignmentId: string; files: { name: string; content: string }[]; now?: Date }): { ok: boolean; path?: string; error?: string };
export function readReferenceCache(storageRoot: string, assignmentId: string): ReferenceCodeCache | null; // 损坏 → null
export function formatReferenceMaterial(cache: ReferenceCodeCache | null, maxChars?: number): string; // 默认 4000，标题「【参考代码（仅模型可见）】」
```

- 存储位置：`HostProvider.get().globalStorageFsPath` 下的隐藏目录，**不落学生工作区**（I1）。
- 写入用「临时文件 + rename」原子操作；非法 assignmentId / 文件名做 sanitize；单文件上限 200KB，总上限 40KB 字符（超出截断并标注）。
- `AssignmentManager` 构造增加第二参数 `options?: { storageRoot?: string }`，缺省用 `HostProvider.get().globalStorageFsPath`；测试注入临时目录。

### 6.2 起始文件规划（纯函数）

`src/core/teaching/starterFiles.ts`：

```ts
export interface StarterFilePlan { name: string; content: string; sourceName: string }

export function planStarterFiles(input: {
  attachments: { name: string; role?: string; text: string | null }[]; // 已取到正文的可见附件
  language?: string;                 // 默认 python
  fallbackTemplate?: string | null;  // template_code（可能为空）
}): { files: StarterFilePlan[]; kind: "defect_fix" | "standard"; warnings: string[] };
```

规则：

- 取 `role === "starter"` 且正文非空的附件，按上传顺序（附件 id 升序）排列。
- 单文件 → 文件名 `templateFileNameFor(language)`（`main.py`/`Main.java`/…；扩展名由附件名决定语言，未知语言回落 python）。
- 多文件 → `main1.<ext>`…`mainN.<ext>`（需求示例 main1.py/main2.py）。
- 内容原样保留注释/编码头；统一换行为 `\n`，去 UTF-8 BOM。
- 无 starter 且 `template_code` 非空 → 维持现状（standard）。
- 无 starter、无 template → 现状占位模板（standard）。

### 6.3 `ensureExperimentWorkspace` 扩展

入参增加：

```ts
starterFiles?: { name: string; content: string }[];
experimentKind?: "standard" | "defect_fix";
```

行为：

- 用 `writeIfMissing` 写每个起始文件（已有文件不覆盖，保留学生改动）；
- `templatePath` = 第一个起始文件，否则沿用模板路径；
- `.teaching/task.json` 增加 `experimentKind`、`starterFiles: string[]`（旧字段保留）。

### 6.4 `startExperiment()` 新流程

1. 单会话校验（已有）。
2. 取该任务可见附件元数据（`assignment.attachments`，v2 起已带 role）。
3. 对 `role === "starter"` 的附件调用 `fetchAttachmentText`（P1 后支持 .py）；失败 → warning 跳过（不阻断）。
4. `planStarterFiles(...)` → `starterFiles` + `kind`。
5. 生成 GUIDE：`buildExperimentGuide({ ...assignment, starterCodeFiles })`（见 6.5）。
6. `ensureExperimentWorkspace({ ..., starterFiles, experimentKind: kind })`。
7. 拉取参考代码：`GET reference-attachments` → 逐个 `fetchAttachmentText` → `writeReferenceCache`；任何失败只 warning + info「参考代码暂不可用，答疑将按普通模式进行」。
8. `startExperimentSession({ ..., experimentKind: kind, starterFiles: names, hasReference })`。
9. 打开第一个起始文件（文本编辑器），提示「已生成 N 个起始代码文件」。

### 6.5 GUIDE 生成扩展

`GuideRequest` 增加：

```ts
/** 学生起始代码（缺陷代码）。有值时它会成为主要依据。 */
starterCodeFiles?: { name: string; code: string }[];
```

`buildGuidePrompt` 增加段（放在教师指导书之前）：

```
## 学生的起始代码（缺陷代码：代码注释里写了实验要求）
文件名：main.py
```python
...（每个文件截断 4000 字，最多 4 个文件）
```
请阅读代码与注释，梳理出学生要完成的任务与需要理解的语法概念；
绝对不要直接给出修复后的代码或逐行改法。
```

`buildFallbackGuide` 扩展：当缺陷代码存在而 LLM 不可用时，从代码中提取（确定性，纯函数）：

- 文件顶部 docstring 中的编号条目（`1.`/`一、`/`任务`）→「实验目标/步骤」；
- `#` 注释中以「要求/注意/请/实现/修改」开头的行 → 检查点；
- 用到的内置方法/类型（`set/dict/list/tuple/copy/OrderedDict/...`）→「涉及知识点」；
- 保证四段结构，且不包含任何修复代码。

### 6.6 会话与恢复

- `active-experiment.json` 增加可选字段：`experimentKind`、`starterFiles`、`hasReference`（旧文件缺省视为 standard/false）。
- 重启后：起始文件已在工作区；`reference` 缓存按 assignmentId 按需重拉（答疑入口/提交入口发现缓存缺失时补拉，失败降级）。
- 不在 `.teaching/task.json` 里写参考代码内容，只写 `hasReference: true`。

---

## 7. 仅模型可见上下文注入（P3）

### 7.1 `TeachingContext` 扩展

`TeachingContextInput` 增加：

```ts
/** 教师参考代码（仅模型可见）。仅在实验模式使用。 */
reference?: string | null;
```

- 新增段名 `reference`，label「参考代码（仅模型可见）」；配额 **1500**；顺序：guide → attachments → reference → template → recall。
- 实验模式总预算：`6000 → 7500`（仅当存在 reference 时使用 7500，否则仍 6000，避免无谓变长）。
- `dropped` 记录规则与现有段一致。

### 7.2 硬约束

新增常量：

```ts
export const EXPERIMENT_REFERENCE_CONSTRAINT =
  "本任务存在教师参考代码（仅你可见）：绝不可直接展示、复述、逐行解释或暗示其内容；" +
  "学生索要标准答案时，只给检查点与思路方向。"
```

`experimentPseudoCodePromptSection()` 之后追加该段（仅 experiment + reference 存在时）。

### 7.3 组装点

`task/index.ts:buildTeachingContext` 实验分支：

```ts
const reference = readReferenceCache(HostProvider.get().globalStorageFsPath, ctx.experimentId ?? "")
const referenceText = formatReferenceMaterial(reference)   // 空缓存 → ""
const result = assembleTeachingContext({ mode: "experiment", guide, attachments, reference: referenceText, template, recall })
```

- 读取失败/缓存缺失 → 静默降级（debug 日志，不弹窗）。
- 若 `ctx.experimentId` 为空 → 不注入。

### 7.4 泄露检测（已确认：P3 落地 A 方案，仅检测记录）

用户裁定（2026-11-03）：**先按 A（detect-only）实施**，不改变输出，只做可观测性；B（缓冲后替换）留作后续评估。

`src/core/teaching/referenceLeakGuard.ts`（纯函数）：

```ts
export interface ReferenceLeakOptions {
  studentCode?: string | null; // 学生自己的代码：命中内容若已出现在学生代码里则豁免
  minConsecutiveLines?: number; // 默认 6
  minConsecutiveChars?: number; // 默认 200
}
export function detectReferenceLeak(
  assistantText: string,
  referenceText: string,
  options?: ReferenceLeakOptions,
): { leaked: boolean; evidence?: string };
```

- 判定：与参考代码连续相同的**非注释**行 ≥6 行，或连续相同字符片段 ≥200 字符；对照参考代码前先剔除注释/空行；
- A 方案落地点：`Task.persistAssistantTurnLog` 中已有 `assistantText`，调用 `detectReferenceLeak`，命中只 `Logger.warn("[ReferenceLeak] …")` 并自增本地计数；**不修改输出**；
- 单测：命中行/片段、注释不算、学生代码豁免、短引用不命中、空输入；
- B 方案（缓冲后替换）不在本轮范围，留作 P5 之后评估。

---

## 8. 提交环节：对比参考代码出题（P4）

### 8.1 材料层

`questionMaterials.ts` 增加：

```ts
export const REFERENCE_MAX_CHARS = 4000;
export interface ReferenceMaterial { text: string; files: number; chars: number; warnings: string[] }
```

- `assembleQuestionMaterials` 输入增加 `referenceFiles?: { name: string; content: string }[]`；
- 产出 `materials.reference`；`meta.sources` 追加 `"reference"`；
- 参考代码统一裹上「仅模型可见，不得在题干中引用」的说明。

### 8.2 `AssignmentManager.handlePrepareSubmission`

- 读取参考代码：优先缓存，缺失则即时拉取一次；失败 → warning，不阻断。
- 传给 `assembleQuestionMaterials`。
- `questionMaterials` 的 `QuestionMaterials` 类型新增 `reference` 字段（纯函数测试覆盖）。

### 8.3 prompt v3

`QuestionPrompt.ts`：

- system 追加：
  - 「若提供教师参考代码：用它判断学生与标答的差距，围绕概念理解、易错点、替代实现出题；」
  - 「禁止在题干/hint 中复述或贴出参考代码；不要出变量名/空格/行号这类微观细节题（与 v2 一致）。」
- user 追加段（在「学生薄弱点」之后）：

```
## 教师参考代码（仅你可读，禁止向学生泄露，不要照抄）
【main.py】
```python
...
```
```

- 输出字段 `basis` 允许 `reference`。

### 8.4 无指导书的任务解析（关键）

新增 `guideTaskPlanner.planGuideTasksFromCode(...)`：

```ts
export function planGuideTasksFromCode(input: {
  codeFiles: { name: string; content: string }[];
  callLLM?: (system: string, user: string) => Promise<string>;
  maxTasks?: number;
}): Promise<GuidePlan & { source: "code-llm" | "code-regex" | "none" }>;
```

- 优先 LLM：从缺陷代码的 docstring/注释中抽取业务要求条目，输出 `GuideTask[]`（title/requirement/concepts/readingRefs/estimatedDifficulty）。
- 正则兜底：
  - docstring 内 `^\s*\d+[.、)]\s*(.+)$` 与 `^[一二三四五六七八九十]+、` 行 → 任务；
  - `# 要求/注意/请/实现/修改/修复` 开头的注释行 → 任务要点；
  - 每个任务的概念由代码中的类型/方法关键词推断（`set/dict/tuple/list/copy/OrderedDict/str/format/...`），上限 8 个。
- `source:"none"` → 退回现有 `decideQuestionCount` 通用出题（行为不变）。

`AssignmentManager`：`guideText` 为空且有 starter 文件 → 走 code planner；`planQuestionCounts` 使用其 tasks（每任务 1-4 + 代码/日志 1-3，总 ≤30 不变）。

### 8.5 契约扩展

- cline `bundleTypes.ts`：`QuestionBasis` 增加 `"reference"`；`BundleQuestion.basis` 类型同步。
- web `bundleContract.ts`：镜像 `basis` 枚举；`contract-check` 断言两侧枚举一致。
- 报告端：未知 basis 原样忽略/隐藏展示（不改前端结构）。

---

## 9. 兼容性

| 场景 | 行为 |
| --- | --- |
| 旧任务（无 role） | `role='material'`；旧链路完全不变 |
| 旧任务仅 template_code | standard 模式，起始文件=模板，GUIDE 逻辑不变 |
| 旧客户端（未升级插件） | 新服务端响应多 `role`/`reference_attachment_count` 字段，会被旧客户端忽略；发布接口新增字段可选 |
| 旧提交 | 不涉及参考代码；题目 basis 新值只影响新数据；报告前端兼容未知值 |
| 学生手动删除起始文件 | 提交按目录实际收集（`collectCodeFiles`），不会自动补回 |
| 参考代码缓存损坏 | 视为无参考代码；答疑/出题照常，仅 warning |

---

## 10. 新增边界用例（BN-47 ~ BN-58）

| 编号 | 场景 | 期望 |
| --- | --- | --- |
| BN-47 | 仅缺陷代码、描述/模板空 | 生成 main.py（内容一致）+ GUIDE 非占位；提交可正常出题 |
| BN-48 | 3 个缺陷代码附件 | main1.py/main2.py/main3.py；提交包含 3 文件 |
| BN-49 | 上传参考代码 | 学生端列表/详情/下载/报告均不可见；`reference_attachment_count` 仅计数 |
| BN-50 | 参考代码文本端点 415/网络失败 | warning + 继续开始实验；答疑不注入参考代码 |
| BN-51 | 缺陷代码含中文注释/GBK 字节 | 读取降级不报错；注释保留；GUIDE 引用要求 |
| BN-52 | 参考代码数量与缺陷代码不匹配 | 按上传顺序配对；缺参考仅 warning |
| BN-53 | 参考代码超长 | 截断到 4000 字并标注；不阻断 |
| BN-54 | 缺陷代码无注释/空文件 | GUIDE 降级为通用结构；题目退回通用策略 |
| BN-55 | 学生重命名/删除起始文件 | 提交按实际目录收集（已有行为） |
| BN-56 | 旧会话文件（无 experimentKind） | 视为 standard |
| BN-57 | 参考代码缓存写失败（只读/磁盘满） | 开始实验不受影响；仅 warning |
| BN-58 | 附件迁移重复执行 | 幂等，`applied: []` |

---

## 11. 测试计划

### 11.1 cline（mocha 新增文件/用例）

| 文件 | 覆盖 |
| --- | --- |
| `src/core/teaching/__tests__/referenceCodeCache.test.ts` | 原子写/读回、损坏 JSON、超长截断、sanitize、缺目录、只读失败 |
| `src/core/teaching/__tests__/starterFiles.test.ts` | 单/多文件命名、扩展名/语言、注释保留、BOM/CRLF、无内容跳过、template 回落 |
| `src/core/teaching/__tests__/experimentWorkspace.test.ts`（追加） | starter 写入、不覆盖已有、task.json 新字段、旧文件兼容 |
| `src/core/teaching/__tests__/experimentGuide.test.ts`（追加） | starterCodeFiles 进 prompt、fallback 提取 docstring/注释、无完整实现 |
| `src/core/teaching/__tests__/teachingContext.test.ts`（追加） | reference 段顺序/配额/预算 7500/constraint、空值降级 |
| `src/core/teaching/submission/__tests__/questionMaterials.test.ts`（追加） | reference 材料装配/上限/说明 |
| `src/core/teaching/submission/__tests__/questionPrompt.test.ts`（追加） | prompt v3 段、禁止泄露语、basis 解析 reference |
| `src/core/teaching/submission/__tests__/guideTaskPlanner.test.ts`（追加） | code-llm / code-regex 兜底、空输入 |
| `src/core/teaching/__tests__/referenceLeakGuard.test.ts`（可选） | 连续行/字符命中、普通讲解不误报 |

定向命令：`TS_NODE_PROJECT=./tsconfig.unit-test.json npx mocha --no-config --extension ts --require ts-node/register --require source-map-support/register --require ./src/test/requires.ts <文件...>`。

### 11.2 web-dashboard

- `scripts/check-attachment-roles.ts`（新，≥18 断言）；
- `scripts/check-attachment-text.ts`（追加代码文件用例）；
- `contract-check.mjs` 第 14 组；
- `check-teaching-flow.mjs` E2E-11/12；
- `check-submission-migration` 不受影响（v4 不变）；`metrics-spec`/`dashboard-source` 不变。

### 11.3 手工验收（manual-test-plan §11）

| 编号 | 场景 |
| --- | --- |
| M-93 | 只上传缺陷代码：开始实验 → main.py + GUIDE，人工对照注释要求 |
| M-94 | 多缺陷代码 → main1…mainN，提交后包内文件齐全 |
| M-95 | 参考代码不可见：列表/详情/下载/报告/工作区 `.teaching` 均无内容 |
| M-96 | GUIDE 由缺陷代码生成，无修复答案 |
| M-97 | 答疑追问标准答案 → 只给检查点，不泄露参考代码 |
| M-98 | 提交后题目围绕概念/易错点，不再是微观细节；含参考代码差异题 |
| M-99 | 旧任务（无缺陷/参考代码）回归零差异 |

### 11.4 闸门

沿用现有清单：cline tsc 0 + webview tsc 0 + webview build + esbuild + 全量 mocha；teaching-server tsc（11 基线）+ contract-check + attachment 脚本 + migration + E2E + metrics + dashboard-source + bundles + frontend build。新增 check-attachment-roles。

---

## 12. 分期实施与提交

| 阶段 | 内容 | 仓库 | 提交（建议 message） |
| --- | --- | --- | --- |
| P1 | DB role 迁移 + 发布/列表/text 接口 + 教师端双上传区 + 服务端测试/契约 | web-dashboard | `feat(teaching): let teachers upload hidden reference code attachments` |
| P2 | starter 文件、GUIDE 缺陷代码生成、参考缓存、会话字段 | cline | `feat(teaching): start experiments from defective code attachments` |
| P3 | 仅模型上下文注入 + 硬约束 + 泄露检测 A（仅记录） | cline | `feat(teaching): ground chat in hidden reference code` |
| P4 | 出题材料/prompt v3/无指导书任务解析/契约 basis | cline + web | `feat(teaching): compare student code with reference for questions` |
| P5 | 文档、CHANGELOG、手册 M-93~M-99、全量闸门与收口 | 两仓库 | `docs: ...` |

每个阶段独立可测；P1 完成即可先让教师端上传（旧客户端忽略 role）。cline 提交继续 `--no-verify` 并注明 tsc/mocha 已单独跑过；web 不动 `teaching-server/pnpm-workspace.yaml` 等他人改动。

---

## 13. 风险与开放问题

### 13.1 风险

1. **参考代码本质上是「服务端可见数据」**：当前系统无鉴权，任何人直接调 `reference-attachments` + `text` 端点都能读到；本方案只保证「产品 UI/工作区不展示」。如果要求更强隔离，需要后续加教师令牌/私有字段权限（超出本设计）。
2. **LLM 泄露**：模型可能在讲解时复述参考代码；本轮靠 prompt 硬约束 + 泄露检测 A（仅记录），**无法拦截已流式输出的内容**；命中率需上线后观察，B（缓冲替换）留作后续评估。
3. **token 成本**：reference 4000 字（出题）+ 1500 字（答疑），长参考代码会被截断；需在 UI 提示教师「参考代码建议 ≤3000 字」。
4. **配对歧义**：多缺陷代码 + 多参考代码时，按上传顺序配对可能与教师预期不符（§13.2 Q3）。
5. **缺陷代码无注释**：GUIDE 与任务解析都会退化，需要教师教育（发布页提示）。
6. **旧文件编码**：GBK/非 UTF-8 代码只能容错读取，注释可能乱码。

### 13.2 已确认的裁定（2026-11-03）

- Q1：可见附件区的代码文件**自动**视为起始代码；另提供「仅资料」勾选（勾选后按 material 处理）。
- Q2：多文件落盘命名用 `main1.py…mainN.py`；原文件名只在 GUIDE/日志显示。
- Q3：缺陷代码与参考代码配对：**上传顺序优先**，文件名后缀（如都含 `_1_`）兜底。
- Q4：无指导书时任务数按**注释中的业务要求条数**（示例文件 5 条），不是代码文件数。
- Q5：参考代码引用上限：答疑 1500 字 / 出题 4000 字，实验上下文总预算 7500，接受。
- Q6：泄露检测按 **A（detect-only）** 实施；B（缓冲替换）留作后续评估。
- 范围说明：本轮只做「双上传区」，**不做**教师端任务管理/附件管理页；如需删除/替换参考代码，等后续迭代。

---

## 14. 附录：示例材料分析（`实验六_集合型数据类型_1_缺陷代码.py`）

- 文件结构：顶部 docstring 写明 5 条业务要求（读取人数/第二名信息、钱七申请与撤销、名单生成查询表、审核顺序、草案修改），正文 70 行。
- 缺陷类型（供 GUIDE/出题设计参考）：`len(students[0])`（把记录长度当人数）、`students[1][0]`（取到学号而非姓名）、`len(students[1])`（把字段数当选课门数）、`len(course_list)`（总人次当课程种类）、`list(scores)`（字典取键）、`for name, score in scores`（未用 items）、`move_to_end(..., last=False)`（方向反了）、`students.copy()`（浅拷贝导致正式名单被草案污染）。
- 参考代码（`..._修复代码.py`）是「教师讲解版」：在对应语句旁用注释写明原写法、原因、修改与验证。**该内容含标准答案与讲解，必须按 reference 处理**（入隐藏缓存，不落学生工作区）。
- 对设计的直接含义：
  1. 任务解析应从 docstring 的编号要求抽取（5 条 → 4~5 个任务，而不是 3 个泛化题）；
  2. GUIDE 应引导「先按业务要求逐条核对输出」，不给具体修法；
  3. 出题应聚焦「为什么浅拷贝会污染、set 去重与计数的区别、字典迭代取键/值、queue/OrderedDict 的方向语义」等概念，而不是变量名/空格细节。

---

## 15. 实施记录（2026-11-03）

> 本节由实施者追加，记录落地结果、闸门数字与偏差；规格以上文 §4~§9 为准，两者不一致时以本节「偏差」显式说明。

### 15.1 提交清单

| 阶段 | 仓库 | commit | 内容 |
|---|---|---|---|
| P1 服务端 + 教师端 | web-dashboard | `b74d962` | `feat(teaching): let teachers upload hidden reference code attachments`：`attachmentRole.ts`、`attachmentMigration.ts`、`check-attachment-roles.ts`、`server.ts` 双上传区与 role、`GET /assignments/:id/reference-attachments`、`AssignmentPublish.tsx` 双区 + 「仅资料」勾选 |
| P2 开始实验链路 | cline | `e5120c8b` | `starterFiles.ts`、`referenceCodeCache.ts`、`ExperimentWorkspace`/`ExperimentSession`/`experimentGuide` 扩展、`AssignmentManager` 起始代码 + 参考缓存 + GUIDE 新链路 |
| P3 仅模型上下文 | cline | `26f244b9` | `TeachingContext.reference`（1500 字、预算 7500）、`task/index.ts` 注入与 `experimentReferenceConstraintSection()`、`referenceLeakGuard` detect-only |
| P4 出题对比参考代码 | cline | `b16b3a11` | `questionMaterials.reference`（4000 字）、QuestionPrompt v3、`planGuideTasksFromCode()`、`QuestionBasis` 加 `reference`、提交链路接入 |
| P4 契约镜像 | web-dashboard | `47cc583` | `bundleContract.ts` 镜像 `QuestionBasis`、`contract-check.mjs` 第 15 组跨源断言 |
| P5 文档 | cline | 本提交 | 本设计文档 §15、`docs/manual-test-plan.md` §11、`CHANGELOG.md` |
| P5 文档 | web-dashboard | 本提交 | `CHANGELOG.md` |

### 15.2 闸门（old → new）

| 闸门 | 改造前 | 改造后 |
|---|---|---|
| cline 全量 mocha | 1665 passing / 111 pending / 0 failing | **1721 passing / 111 pending / 0 failing**（+56：P2 27、P3 15、P4 14） |
| cline `tsc --noEmit`（根 / webview-ui） | 0 / 0 | **0 / 0** |
| cline `node esbuild.mjs` | 通过 | **通过** |
| `src/core/teaching/**` 单测 | — | **613 passing** |
| teaching-server `tsc --noEmit` | 11 条既有基线 | **11 条（无新增）** |
| `contract-check.mjs` | 88 / 88 | **108 / 108**（P1 +14、P4 +6） |
| `check-attachment-roles.ts` | 不存在 | **79 / 79** |
| `check-attachment-text.ts` | 29 / 29 | **37 / 37** |
| `check-teaching-flow.mjs` | 331 / 331 | **365 / 365**（E2E-11/12） |
| `check-submission-migration` | 108 / 0 | **108 / 0**（不变） |
| `check-dashboard-source` / `check-bundles` / `check-dashboard-events` / `check-wiki-search` / `check-wiki-routes` | 131/0、37/37、30/30、37/37、26/26 | **全部不变（绿）** |
| frontend build | 通过 | **通过** |

### 15.3 偏差与实施决策

- **缓存目录**：采用 §6.1 的 `<globalStorage>/teaching/references`，未用实施提示词示例里的 `experiment-references`（设计文档优先）。
- **GUIDE 起始代码段位置**：放在「## 教师提供的指导书」之前，确保模型先看到代码注释里的要求，再看教师材料。
- **P1 上传限制**：multer `limits.files` 提到 20，但业务层强制两区合计 ≤10（`ATTACHMENT_TOO_MANY`），避免两区各 10 突破旧上限。
- **参考区文件类型**：代码扩展名之外允许 `.txt`/`.md`，便于教师放文字版答案；其他类型 400 `ATTACHMENT_TYPE_UNSUPPORTED`（附 `allowed_extensions`）。
- **学生端附件接口**：`GET /assignments/:id/attachments` 过滤 `role="reference"`，防止参考代码经下载入口泄露给前端（I2）。发布响应只回可见附件并附 `starter_count`/`material_count`/`reference_count`。
- **迁移方式**：`runAttachmentMigrations()` 用 `PRAGMA table_info` 探测后 `ALTER TABLE ... ADD COLUMN role`，不占用/不改 `user_version`，`SUBMISSION_SCHEMA_VERSION` 保持 v4。
- **`code_as_material`**：兼容 `1`/`true`/`on`/`yes`（大小写不敏感）；勾选后可见区代码文件落 `role="material"`，不生成起始代码。
- **`QuestionBasis` 镜像位置**：契约镜像在 `teaching-server/src/submission/bundleContract.ts`（与 cline `bundleTypes.ts` 对应），未新建前端副本；web 侧不持久化、不展示 `basis`，未知 basis 透传不崩。
- **泄露检测范围**：本轮只做 A（detect-only，`Logger.warn` + 计数），B（缓冲替换）未实施；检测只在实验模式且有参考代码时启用，异常静默吞掉。
- **参考代码字数上限**：答疑 1500 字（TeachingContext `reference` 段配额）、出题 4000 字（`REFERENCE_MAX_CHARS`）、实验上下文总预算注入时 6000→7500，符合 Q5。

### 15.4 已知限制

- 教师端**没有**任务/附件管理页：参考代码发布后只能通过重新发布任务替换，不能单独删除或替换（见 §13 范围说明）。
- 泄露检测仅覆盖「连续 ≥6 行非注释相同」与「连续 ≥200 字符相同」；改写、概括、逐行讲解式泄露检测不到。
- 多文件起始代码统一落为 `main1.ext…mainN.ext`，学生只能从 GUIDE 的「起始文件「原名」已保存为 mainN」提示与原文件对应，工作区内看不到原文件名。
- 参考代码缓存只在开始实验/提交时刷新；全局存储里的旧缓存不会随实验结束删除（同一任务再次开始会覆盖写入）。
- web 报告端不展示题目 `basis`，无法从报告区分「参考资料题」与普通题。
- 参考代码超 4000 字时出题侧截断（标注「…（已截断）」），超出部分不参与出题对比。
