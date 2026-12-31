# 教学干预 P8 修复方案：写盘归属竞态与「学生动手」清零（裁定 3 = B）

> 输入：2026-10-18 第二轮 F5 实测（`d:\test-work\new_test.txt` + `student_interactions.log`，taskId `1792317246405` / `1792317643316`）。
> 结论：4 次写盘真实发生，但 `ai_coding_rounds` 峰值只到 **2**，阈值 3 ⇒ 阻断永不触发。
> 基线：`change-by-mat` HEAD = `b32582b0`，全量 **1159 passing / 111 pending / 0 failing**，`tsc` 0。
> 本次裁定：**3 = B**（`code_edit(editor≠ai)` 清零前，要求同一学生请求内该文件没有任何 AI 写盘事件）。
> 必修 1、2 与次修 4、5 按上一轮建议默认执行（见 §7「默认执行项」）。
>
> **落地状态（2026-10-18）**：T1 ✅ `869eb9d8` / T2 ✅ `eca440d5` / T3 ✅ `3daf55a5` / T4 ✅ `1789d5a0` /
> T6 ✅ `531b55c5` / T5 ✅（G8 门禁 + 判据修订）。
> 测试：**1159 → 1186 passing / 111 pending / 0 failing**；`tsc` 0；`biome` 0 error。
> 新增用例：`codeEditAttribution` +5 / `writeAttributionTiming` 3 / `studentEditSettlement` 8 / `hintLifetime` 6 /
> `inabilityDetect` +2 / `priorityGate.p8` G8 5。
> ⚠️ `docs/design/**` 的改动按惯例留在工作区，等用户批准后单独提交。

---

## 1. 实测事实（证据链）

| 写盘 | `write_to_file` | 第一个 `code_edit` | `file_save` | 第二个 `code_edit` | `ai_coding_rounds` |
|---|---|---|---|---|---|
| `bubble_sort.py` | 09:55:24 | 09:55:27 **editor=user**(348) | 09:55:29 **ai** | 09:55:33 **ai**(0) | 清零 → **1** |
| `selection_sort.py` | 09:56:52 | 09:56:54 **editor=user**(411) | 09:56:55 **ai** | 09:56:58 **ai**(0) | 清零 → **1** |
| `quick_sort.py` | 09:57:55 | 09:57:57 **editor=user**(371) | 09:57:58 **ai** | 09:58:01 **ai**(0) | 清零 → **1** |
| `insertion_sort.py` | 09:58:53 | —（没有） | 09:58:55 **ai** | 09:58:59 **ai**(394) | 1 → **2** |

### 1.1 两个必须同时成立才解释得通的观察

1. **`editor="user"` 的那条 `code_edit` 比任何 AI 归属事件都早**（#1–#3）。所以「同一请求内已见过 AI 写盘就不清零」这种**只看过去**的判定救不了它们 —— 归属必须在**源头**修正。
2. **`file_save` 与第二条 `code_edit` 都判成了 `ai`**，说明 tracker 存在、窗口（10s）够长、`canonicalPathKey` 的分隔符/大小写归一也生效。差异只可能出在**路径形态**或**调用时序**上：
   - 时序：`markFileAsEditedByCline()` 在 `WriteToFileToolHandler.ts:295`，位于 `saveChanges()` **之前**；而变更事件的防抖 flush（2s）在这 4 次里有的落在 mark 之前、有的落在之后。
   - 路径：mark 用的是模型给的**原始路径**（本轮是 `/bubble_sort.py`，带前导斜杠），查询侧用 `asRelativePath()` 得到 `bubble_sort.py`；`canonicalPathKey()` 只归一化分隔符与大小写，**不抹前导斜杠** ⇒ 键不等 ⇒ 判成 `user`。

两条都指向同一类修复：**归属判定必须用同一个绝对路径**，并且 mark 必须早于任何变更事件。

### 1.2 放大效应

清零是**全量**的（`delete escalationCounter.ai_coding_rounds`），不是回退一格。一次误判就把之前所有真实写盘洗掉，所以 4 次写盘只沉淀出 2。

---

## 2. 改动总览

| # | 文件 | 改动 | 对应 |
|---|---|---|---|
| 1 | `src/core/task/student-analytics/CodeEditTracker.ts` | 归属查询改用**绝对路径**（不再用 `asRelativePath` 的结果） | 必修 1 |
| 2 | `src/core/task/tools/handlers/WriteToFileToolHandler.ts` | `markFileAsEditedByCline(absolutePath)` + 在 `diffViewProvider.open()` 后**先 mark 一次** | 必修 1+2 |
| 3 | `src/core/task/tools/handlers/ApplyPatchHandler.ts` | 同上（绝对路径 + 提前 mark） | 必修 1+2 |
| 4 | `src/core/context/context-tracking/FileContextTracker.ts` | 归属判定加 debug 日志（miss 时打印 mark/query 两个键） | 必修 1 |
| 5 | `src/core/task/student-analytics/BehaviorMonitor.ts` | **裁定 3-B**：学生编辑的「清零」改为**请求边界结算**；新增两张 per-request 文件集合 | 裁定 3=B |
| 6 | `src/core/task/student-analytics/inabilityDetect.ts` | 补 `我(还是\|仍然\|始终)写不出来` | 次修 4 |
| 7 | `src/core/task/index.ts`（诊断） | 干预投递缺失时的诊断日志（T19 覆盖不到的情形） | 次修 5 |
| 8 | `docs/design/teaching-intervention-acceptance-and-revisions.md` | 判据修订（§6） | 全部 |

**不变式（必须继续成立）**：

- `student_interactions.log` 只新增字段；`editor` / `role` 的既有语义不变（AI 落盘 → `ai` / `assistant`）。
- `ai_coding_rounds` 仍是唯一可阻断规则，**每个学生请求最多 +1**，阈值 3。
- M9' 三条守恒式不变；`demand_compliance` 仍不计入 `D`。

---

## 3. 必修 1：归属判定统一到绝对路径

### 3.1 现状

```ts
// CodeEditTracker.flushEdit / onDocumentSave
const relativePath = await asRelativePath(filePath)          // 日志字段用（外部契约，保持相对路径）
const editor = resolveEditEditor(relativePath, this.fileContextTracker)   // ← 归属查询也用了相对路径

// WriteToFileToolHandler.execute
config.services.fileContextTracker.markFileAsEditedByCline(relPath)       // ← 模型给的原始路径（可能带前导 /）
```

两侧路径形态不同 ⇒ Map 精确比较必然 miss。

### 3.2 改法

```ts
// CodeEditTracker.ts —— 日志仍写相对路径，归属查询改用绝对路径（与 mark 同源）
const relativePath = await asRelativePath(filePath)
const editor = resolveEditEditor(filePath, this.fileContextTracker)   // filePath 是事件里的绝对 fsPath
```

```ts
// WriteToFileToolHandler.ts
config.services.fileContextTracker.markFileAsEditedByCline(absolutePath)   // 不再用 relPath
```

`ApplyPatchHandler` 同理：`markFileAsEditedByCline(pathToTrack)` → 传该次 patch 的**绝对路径**（若现有的 `pathToTrack` 已是绝对路径，则只需补注释与测试）。

`FileContextTracker.markFileAsEditedByCline()` 保持「一次性标志仍用原始键、归属窗口用归一化键」的既有分工，只在 `wasRecentlyWrittenByCline()` 未命中时于 `debug` 级别打印待查键：

```ts
Logger.info(`[FileContextTracker] attribution miss: query=${key}, known=${[...this.recentlyWrittenByClineAt.keys()].join(",")}`)
```

> 该日志是**排查手段**，不是判定逻辑的一部分；它让「以后又判错」这件事一眼可见。

---

## 4. 必修 2：mark 必须早于变更事件

`diffViewProvider` 可能在 `saveChanges()` 之前就把内容落到真实文件（本轮 #1–#3 的 flush 早于 mark 即为证据）。因此：

- **在 `diffViewProvider.open(absolutePath, …)` 之后立刻 mark 一次**（两个分支：自动批准 / 需人工批准）；
- 保留 `saveChanges()` 之前的**第二次 mark**（幂等，只是刷新时间戳，覆盖"用户思考很久"的场景）。

```ts
await config.services.diffViewProvider.open(absolutePath, { displayPath: relPath })
config.services.fileContextTracker.markFileAsEditedByCline(absolutePath)   // 【P8/T2】先于任何变更事件
```

⚠️ 不变量：mark 只影响**归属判定窗口**，不影响「是否允许写盘」；审批流程与忽略规则完全不动。

---

## 5. 裁定 3-B：学生编辑的清零改为「请求边界结算」

### 5.1 为什么不能"只看过去"

§1.1 已证明：误判的 `code_edit` 会在 AI 归属事件**之前**到达。所以「本请求已见 AI 写盘就不清零」这种即时判定对 #1–#3 无效。裁定 3 的语义要求"同一学生请求内该文件没有任何 AI 写盘"，本质是**看整个请求的窗口** ⇒ 必须延迟到边界结算。

### 5.2 设计

`BehaviorMonitor` 新增两张 per-request 集合（学生请求边界清空）：

```ts
/** 【P8/T5】本学生请求内由 AI 写过的文件（`file_save` / `code_edit` 且 editor==="ai"） */
private aiWrittenFilesThisRequest = new Set<string>()
/** 【P8/T5】本学生请求内出现过「人工编辑」的文件（`code_edit` 且 editor!=="ai"） */
private studentEditedFilesThisRequest = new Set<string>()
```

- `ingest()` 的 `isStudentIntent` 分支（请求边界）：先**结算上一请求**，再清空两张集合：

```ts
if (isStudentIntent) {
    this.settleStudentEditReset()   // 【P8/T5】裁定 3-B 的结算点
    this.aiWrittenFilesThisRequest.clear()
    this.studentEditedFilesThisRequest.clear()
    …
}
```

- 事件归档（在 `updateRealtimeStreaks` 头部，与 streak 更新同处）：

```ts
if (event.eventType === "code_edit" || event.eventType === "file_save") {
    const key = event.filePath ? normalizePathKey(event.filePath) : ""
    if (event.editor === "ai") {
        if (key) this.aiWrittenFilesThisRequest.add(key)
    } else if (event.eventType === "code_edit" && key) {
        this.studentEditedFilesThisRequest.add(key)
    }
}
```

- 结算（裁定 3-B 的判定本身，抽成方法便于单测）：

```ts
/**
 * 【P8/T5（裁定 3-B）】把「学生在上一请求内动过手」转换为明确的清零动作。
 *
 * 判定：`学生编辑过的文件` **减去** `本请求内 AI 写过的文件` 仍有剩余 ⇒ 才算真的动手。
 * 为什么延迟到请求边界：写盘归属误判产生的 `code_edit(editor=user)` 往往**早于**任何 AI 归属事件
 * （实测 3/4 次如此），即时判定看不到未来。
 */
private settleStudentEditReset(): void {
    const genuine = [...this.studentEditedFilesThisRequest].filter((f) => !this.aiWrittenFilesThisRequest.has(f))
    if (genuine.length === 0) {
        if (this.studentEditedFilesThisRequest.size > 0) {
            Logger.info(`[BehaviorMonitor][${this.taskId}] student-edit ignored: same files were written by AI this request`)
        }
        return
    }
    delete this.escalationCounter.ai_coding_rounds
    this.recentRequestWeights = []   // 同一误判的连带项（依赖度窗口），见 §7 默认执行项
}
```

- **保留即时清零的部分**：`turnsSinceLastEdit = 0`、`assistantCodeStreak = 0`（这两个是"有人动手"的 streak 信号，误判影响小，且 M8'/M9' 不依赖它们）。

### 5.3 语义影响（必须知情）

| 项 | 变化 |
|---|---|
| 触发时机 | 学生编辑的清零从「当场」变为「下一个学生请求开始时」 |
| 同一请求内 | 计数最多 +1（`bumpOncePerRequest`），所以延迟清零**不会**让同一请求内多计 |
| 跨请求 | 若学生真动手，下一请求开始时计数归零 ⇒ 阻断判定立即看到 0 |
| 误判 | 若该文件本请求内也被 AI 写过 ⇒ **不清零**，计数保留 |
| 极端情形 | 学生编辑后**再也不发消息**（直接结束任务）⇒ 清零不会发生；但那时也不会再有 AI 写盘，无实际影响 |

### 5.4 新增工具 `normalizePathKey`

`src/shared/pathKeys.ts`（新文件，纯函数）：

```ts
export function normalizePathKey(p: string): string {
	return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase()
}
```

用于 monitor 侧比较 `filePath`（日志里是相对路径，同源比较无需绝对化）；`FileContextTracker.canonicalPathKey` 保持现状不动（它服务于绝对路径的归属窗口）。

---

## 6. 判据修订（`teaching-intervention-acceptance-and-revisions.md` §10）

| 判据 | 内容 |
|---|---|
| **M4'''**（重写，P8） | 连续 4 次让助手写文件（b+c 确认或直接索要均可）⇒ `ai_coding_rounds` 依次 **1 / 2 / 3 / 4**；**第 3 次写盘后立即阻断**（横幅 `1:00` 倒数）。日志中这 4 次写盘的 `code_edit` 必须记为 `editor="ai"`、`role="assistant"` |
| **M20'**（新增，P8） | 写盘归属：每次 `write_to_file` 之后，日志里**不得**出现 `editor="user"` 的同文件 `code_edit`；若仍出现，`ai_coding_rounds` 也不得清零（裁定 3-B） |
| **M21'**（新增，P8） | 真正的学生动手：在 AI **没有**写过该文件的学生请求里手工编辑一次 ⇒ 下一个学生请求开始时 `ai_coding_rounds` 归零（并由 §5.3 的 debug 日志证明结算发生过） |
| **M22'**（新增，P8） | 「我还是写不出来」必须进入 b+c 询问（次修 4） |
| **M9'** | 不变。但本轮实测暴露 D=5 / C+T+N=4（第一条决策无任何 copy 事件，且学生没看到它）⇒ 见 §8 T7 |

---

## 7. 默认执行项（可随时否决）

| 项 | 内容 | 理由 |
|---|---|---|
| 默认 1 | 清零同时清 `recentRequestWeights`（依赖度窗口） | 同一误判的连带损失；否则「反复写盘的任务」里依赖度永远累不起来 |
| 默认 2 | `FileContextTracker` 归属 miss 时的 debug 日志 | 让"又判错了"可观测，避免第三次踩同一坑 |
| 默认 3 | `settleStudentEditReset()` 抽成独立方法 | 纯逻辑可单测（`Task` 无法在单测实例化） |

---

## 8. 任务拆分（TDD）

| Task | 内容 | 触达文件 | 用例 |
|---|---|---|---|
| **T1** | 归属统一绝对路径（必修 1） | `CodeEditTracker.ts`、`WriteToFileToolHandler.ts`、`ApplyPatchHandler.ts`、`FileContextTracker.ts` | 结构化断言两处 mark/查询都用绝对路径；`resolveEditEditor` 单测补「相对 vs 绝对键不匹配」反例 |
| **T2** | mark 提前到 `open()` 之后（必修 2） | `WriteToFileToolHandler.ts`、`ApplyPatchHandler.ts` | 结构守卫：`open(` 之后 20 行内出现 mark 调用；两次 mark 幂等 |
| **T3** | 请求边界结算（裁定 3-B） | `new shared/pathKeys.ts`、`BehaviorMonitor.ts` | ① AI 写同一文件 + 学生编辑 ⇒ **不清零**；② 学生编辑别的文件 ⇒ 清零；③ 无学生编辑 ⇒ 不动；④ 结算后集合被清空 |
| **T4** | inability 补 `还是写不出来` | `inabilityDetect.ts` | 正例 `我还是写不出来` / `我仍然写不出`；负例 `我不会放弃`、`我还是不懂吗` |
| **T5** | G8 门禁 + 判据 | `__tests__/priorityGate.p8.test.ts`、验收文档 §10 | 4 例：① 4 次写盘 ⇒ 第 3 次阻断；② AI 写盘后的伪学生编辑不清零；③ 真学生编辑下一请求清零；④ `我还是写不出来` 入 b+c |
| **T6** | 干预投递缺失的诊断（次修 5，**先诊断后修**） | `index.ts` | 见 §9 |

**提交粒度**：每 Task 一个 commit；`docs/design/**` 改动留工作区等批准（与前两轮同规）。

---

## 9. 次修 5：第一条决策没有 `intervention_copy`（先诊断）

**事实**：taskId `1792317246405` 中 D=5（09:54:13 / 09:55:14 / 09:56:12 / 09:58:02 / 09:58:50），`intervention_copy` 只有 4 条；缺的是**第一条**，而且学生界面也没看到那条「这是第 1 次直接要完整实现」。

**假设（待验证）**：该请求内模型先做 4 个 MCP 工具轮才出正文；`lastInjectionTemplate` / `pendingInterventionText` 若按"每回合重置"，则正文到达时已无模板可兜底 ⇒ 既不计账也不展示。T19 的顺延重投只覆盖「模型该轮无正文」，没覆盖「跨多个工具轮后正文才来」。

**T6 步骤**：
1. 在 `applyInterventionDisplay()` 增加诊断日志：`found` / `lastInjectionTemplate` 是否有值 / `copyAlreadyDelivered` / 结果 event 类型；
2. 用现有 G6/G7 用例构造「注入 → 3 个工具轮 → 正文」的序列，断言至少产生 **1 条** `intervention_copy`；
3. 若复现：把 `lastInjectionTemplate` / `pendingInterventionText` 的生命周期改为「**直到本学生请求结束或成功投递**」（而不是"每回合重置"），并补回归用例；
4. 若 3 步内无法复现：只保留诊断日志 + 登记已知限制，不在本轮盲改。

---

## 10. 风险与回退

| 风险 | 回退 |
|---|---|
| 绝对路径改造影响既有归属用例 | 回退点 = T1 的 commit；`codeEditAttribution.test.ts` 需同步（属预期改动） |
| 提前 mark 让"AI 写盘"窗口变长（10s）而误把学生手改判成 AI | 窗口仍是 10s，且只在 `open()`~`saveChanges()` 之间；若出现问题，可把窗口缩短到 3s |
| 延迟清零让计数暂时偏高 | 同请求内 `bumpOncePerRequest` 限 +1；真学生动手在下一请求即归零 |
| 结算实现遗漏边界（任务结束不再有学生请求） | §5.3 已分析：无 AI 写盘时不影响判定 |

---

## 11. 本轮实测复核表（存档）

| 判据 | 结果 | 说明 |
|---|---|---|
| M18' 骨架不计代写 | ✅ | 4 份填空骨架 `hasFullImpl=false`，一次未误计 |
| P7 文案口径 | ✅ | 09:55:14 显示「已记录 2 次」 |
| 告警顺延 M19' | ✅ | 任务 2 中依赖度与 `no_edit_streak` 交替展示，无丢失 |
| b+c 询问 | ⚠️ 2/4 | 「我还是看不懂」「我还是不懂」命中；「我还是**写不出来**」漏判（次修 4） |
| M4'' / M7' | ❌ 仍未触发 | 计数被清零（本方案 T1–T3 修这个） |
| M9' | ⚠️ | D=5 / C+T+N=4（T6 先诊断） |
| M14' 方言 | ⚠️ | 任务 2 出现 `parameter name="server_name" string="true"` 变形；有一次截断后重试成功 |

*— 方案结束 —*
