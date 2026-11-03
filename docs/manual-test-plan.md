# 教学提交包功能 — 人工验收手册

> 适用版本：提交包 v1（schema `submission-bundle/v1`），含 P0/P1/P2 全部交付物。
> 覆盖：日志路径解析、两段式提交（先出题后上传）、思考题作答、教学端入库与报告、看板接入、健壮性降级。
> 自动化闸门见 `D:\cline\docs\design\teaching-submission-implementation-plan.md` §4.1/§5.1/§6.1，本手册只写**必须人看**的部分。

## 0. 环境准备

```powershell
# 1) 起教学端（用独立数据目录，避免污染真实库）
cd D:\web-dashboard\teaching-server
$env:DATA_DIR='D:\web-dashboard\teaching-server\.manual-data'
$env:PORT='4001'
npx tsx src/server.ts

# 2) 起看板后端（bundles 模式，指向同一个数据目录）
cd D:\web-dashboard\backend
$env:LOG_SOURCE='bundles'
$env:TEACHING_LOG_PATH='D:\web-dashboard\teaching-server\.manual-data\dashboard\student_interactions.jsonl'
$env:TEACHING_API_BASE='http://127.0.0.1:4001'
$env:PORT='4000'
node src/index.js

# 3) 起前端（开发态，反代走 vite 代理或直连 4001/4000）
cd D:\web-dashboard\frontend
npm run dev
```

准备一个学生工作区（例如 `D:\manual-ws`），里面有：
- `main.py`（≥40 行，能跑）
- `.cline-logs\student_interactions.log`（用真实 Cline 会话产生，或从 `D:\cline-test\.cline-logs\student_interactions.log` 拷一份）
- 一个 `.env`（含 `API_KEY=sk-test-xxx`，用于验打码）

在 VS Code 里**打开该工作区**（不是 `D:\cline`），按 `F1` → `Cline: 打开实验任务`，先填学生信息（学号/姓名/班级）。

---

## 1. 采集侧（扩展）

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-01 | 日志按工作区找 | 在 `D:\manual-ws` 打开 Cline 面板，点「提交实验任务」 | 提示里日志行数 > 0；面板 chips 显示「日志 N 行」；**不是** `D:\cline-test` 的数据 |
| M-02 | 目录无日志 | 删掉 `D:\manual-ws\.cline-logs\student_interactions.log`，再提交 | 面板照常打开，warning 提示「未找到行为日志，本次只上传代码与答案」；**不报错、不中断**（BN-01） |
| M-03 | 目录无代码文件 | 工作区只留 `.png`/`.bin`，提交 | 面板 chips 代码文件 0；上传成功；报告页 `files` 为空且有「本次未上传代码文件」文案（BN-09） |
| M-04 | 代码过大 | 造一个 1.5 MB 的 `.py` | 该文件被跳过；面板 chips 无它；报告页文件列表不含它（BN-10） |
| M-05 | 密钥打码 | `.env` 里写 `API_KEY=sk-live-abcdefgh12345678`；`main.py` 里写 `token = "ghp_aaaaaaaaaaaaaaaaaaaa"` | 面板 chips 显示「🔒 已打码 N 处」；下载回去的两个文件里对应值是 `***REDACTED***`，**键名保留**（BN-16） |
| M-06 | 未保存缓冲区 | 在 `main.py` 里改一行**不保存**，直接提交 | 面板 chips 显示「💾 未保存 1 个」；下载回去的文件含这行未保存的改动（BN-14） |
| M-07 | 日志切片 | 把日志手工撑到 > 2 MB（复制事件行） | 上传成功；报告页「日志行数」明显小于原始行数但含最近事件；`log.truncated=true`（BN-11） |
| M-08 | 运行痕迹 | 在 VS Code 终端跑 `python main.py`（先让它报错），再跑一次成功；然后提交 | 面板 chips「运行痕迹 ≥ 2」；报告页有运行次数；LLM 出的题里会提到具体报错（BN-12，需 `teaching.thinkingQuestionAuto` 开） |

## 2. 两段式与出题

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-10 | 先出题后上传 | 点提交后**先看网络**（教学端日志应无 POST） | 面板打开前教学端无 `/submissions/bundle` 请求；**只有点确认才上传**（G1 核心约束） |
| M-11 | LLM 出题 | 正常提交（配了 LLM key） | 面板 chips 显示「🧠 模型出题」；3~5 题，题目引用了学生代码里的标识符/报错（Q-1~Q-3） |
| M-12 | 无模型回退 | 清空 `TEACHING_LLM_API_KEY` 或断网后提交 | chips「🧩 通用题」+ 提示「当前没有可用的模型配置，已使用通用思考题」；面板**仍可用**（Q-8） |
| M-13 | 题数自适应 | ①只写 5 行且没运行 → 3 题；②120 行、3 文件、跑 5 次、错 3 次 → 5 题；③`teaching.thinkingQuestionCount=4` 且 `thinkingQuestionAuto=false` → 恒 4 题 | 与设计文档 §7.3.1 一致（Q-1~Q-4） |
| M-14 | 缺答案不能交 | 只填 1 题就点确认 | 按钮置灰或提示「第 N 题还没作答」；**不发请求**（BN-05） |
| M-15 | 取消 | 面板里点取消/关面板 | 不上传；pending 清空；再点提交能重新走一遍（M-10 可复现） |
| M-16 | 网络失败可重试 | 停掉教学端，点确认 | 提示「无法连接教师端…」；pending **不丢**；重启服务后再点确认成功（P2-2） |

## 3. 教学端入库

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-20 | 落盘结构 | 提交一次后看 `DATA_DIR\uploads\submissions\<任务id>\<学号>\r1\` | 有 `behavior.jsonl`、`manifest.json`、`code\01__main.py`；目录名带任务 id 与学号（需求 1 核心） |
| M-21 | 重复提交 | 同一学生同一任务再提交一次 | `r2` 新增；`submissions` 里只有 `r2` 的 `is_current=1`；报告页只显示最新（BN-06/BN-07） |
| M-22 | 版本裁剪 | 连提 4 次（`PRUNE_REVISIONS=3`） | 磁盘只剩 `r2/r3/r4`；库里只剩 3 行；响应 `warnings` 含「只保留最近 3 版」（BN-24） |
| M-23 | 幂等 | 直接重放同一个 `idempotency_key`（用 `scripts/smoke-bundle.mjs` 的模式） | 返回 `deduplicated=true`，不新增 revision（ID-1） |
| M-24 | 并发 | 同一学生同一任务两个终端同时提交 | 两条都 201，revision 分别为 N+1/N+2，**不出现 500 / 只有一条 current**（BN-20） |
| M-25 | 入库失败回滚 | 把 `DATA_DIR` 设成只读目录后提交 | 返回 `INGEST_FAILED`；`uploads` 下**不留** `r<N>` 空壳；库里无行（BN-23） |
| M-26 | 老库升级 | 用一份 P0 之前的库（9 列 submissions）启动 | 启动日志出现「迁移：submissions schema v0 → v2」；老行有 `revision=1`，同组只留最新 `is_current=1` |

## 4. 前端（教学端页面）

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-30 | 顶部栏四项 | 打开首页 | 正好 4 项：「📊 学情画像看板」「🧪 实验任务管理」「📚 教学资料管理」「📄 学生实验报告」；前两项之外无多余入口 |
| M-31 | 子菜单 | 点「🧪 实验任务管理」 | 展开「📝 发布新任务」「🗂 管理任务」；点父项本身也能进第一个子项；子项高亮时父项也高亮 |
| M-32 | 发布/管理仍可用 | 分别进两个子项 | 页面与改版前一致（零回归） |
| M-33 | 必须双筛 | 进「学生实验报告」，只选学生 | **不显示**任何报告，只有提示「请同时选择学生与实验任务」 |
| M-34 | 报告内容 | 同时选学生 + 任务 | 从上到下：基本信息（含「第 N 版（最新）」）→ 思考题（题面 + 学生答案原文 + 难度标签）→ 代码文件列表 + 下载按钮 |
| M-35 | 未作答 | 某题没答就提交（用 M-14 绕过或直接调接口） | 该题显示「（学生未作答）」灰字，不崩（BN-06） |
| M-36 | 无提交 | 选一个没提交过的学生+任务 | Empty 提示「该学生尚未提交该实验任务…」，**不是**错误弹窗（BN-13/BN-33） |
| M-37 | 下载 | 点代码文件「下载」 | 文件名是原始名（无 `NN__` 前缀）、内容与工作区一致、中文名不乱码（BN-08） |
| M-38 | 文件缺失 | 手工删掉 `r<N>\code\01__main.py` 后刷新报告 | 该行显示红色「文件缺失」且**隐藏下载按钮**，其它内容照常（BN-38） |
| M-39 | 坏日志行 | 日志里掺 2 行乱码后提交 | 基本信息出现橙色「2 行无法解析」提示；报告其余部分正常（BN-04） |
| M-40 | 未保存标记 | 用 M-06 的提交 | 报告页出现「含未保存的编辑器修改」提示（BN-14） |

## 5. 看板接入

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-50 | bundles 数据源 | 提交后进「学情画像看板」 | 有数据；`meta.source === "bundles"`（F12 看 `/api/dashboard/summary` 响应） |
| M-51 | 空库 | 全部清空 `DATA_DIR\dashboard` 后刷新 | 显示「还没有任何提交」而不是「日志有 0 行」；`emptyReason=no_submissions`（BN-35） |
| M-52 | 按任务筛 | 看板任务下拉选某个任务 | 只统计该任务的提交；meta 里 `assignmentFilter` 正确 |
| M-53 | 筛选过空 | 选一个学生+一个他没提交的任务 | `emptyReason=filtered_out`，前端有区分文案（BN-39） |
| M-54 | 时间过滤过空 | 不选学生，`days=1` 但没有今天的提交 | `emptyReason=out_of_range`（P2-5 新增） |
| M-55 | 事件上限 | `DASHBOARD_MAX_EVENTS=10` 起 backend，提交 30 条事件 | 看板提示「统计基于最近 10 条」；`meta.truncated=true` |
| M-56 | file 模式不坏 | `LOG_SOURCE=file` + 指向旧 jsonl | 旧行为完全不变（回归保护） |

## 6. CLI（需求 1 前半）

| 编号 | 用例 | 命令 | 期望 |
|---|---|---|---|
| M-60 | 默认路径 | `cd D:\manual-ws; node D:\cline\scripts\analyze-student-log.ts` | 「路径来源：当前工作目录」，分析该工作区日志，exit 0 |
| M-61 | 显式路径 | 同上 + `--log D:\cline-test\.cline-logs\student_interactions.log` | 「路径来源：命令行参数」，exit 0 |
| M-62 | 子目录回溯 | `cd D:\manual-ws\src; node ...` | 「路径来源：当前目录的上级工作区」，exit 0 |
| M-63 | 无日志 | 在空目录跑 | exit 1，打印缺失路径 |
| M-64 | 空日志严格模式 | 0 字节日志 + `--strict` | exit 2 |
| M-65 | 参数错 | `--bogus` | exit 3 + 用法提示 |

---

## 7. 通过标准

- 上表 **M-10、M-20、M-21、M-33、M-34、M-37** 任一失败即视为不可上线（核心链路）。
- M-02 / M-03 / M-13 / M-36 / M-52 失败可降级发布，但需在实施计划 §11 风险表登记。
- 自动化闸门必须先全绿，再跑本手册；本手册结果记到 `docs/manual-test-plan-results.md`（含日期、执行人、截图路径）。

---

## 8. 会话模式与指标（P1 双模式 + P2 行为加权）

> 前置：按 §0 起教学端 / 看板后端 / 前端；另在「🧪 实验任务管理 → 📝 发布新任务」建一个带**模板**与**附件**的实验任务；
> 学生工作区仍用 `D:\manual-ws`，另备一个**实验任务工作区**（由「开始实验」自动创建，形如 `<工作区>\experiments\<assignmentId>\`）。
> 自动化对照：`docs/design/teaching-modes-and-behavior-metrics-plan.md` §9 的 18 条闸门 + `teaching-server/scripts/check-teaching-flow.mjs`。
> 本节只写必须人看的界面/文案行为；自动化已覆盖的断言不重复。

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-70 | 自由模式放行阶梯 | 在 `D:\manual-ws` 打开 Cline 面板（自由模式），连续 3 次要求「直接给我完整代码实现」 | 第 1~2 次：只给思路/关键步骤，**无完整实现**；第 3 次：给出完整代码且含**逐段中文注释**、结尾列出「需要你自己改的地方」；`D:\manual-ws\.cline-logs\student_interactions.log` **无新增行**（自由模式不落盘） |
| M-71 | 自由模式运行痕迹 | 在 `D:\manual-ws` 终端故意跑出一次报错（`python main.py` 失败），再回面板提问「刚才为什么报错」 | `.cline-logs\run_traces.jsonl` 有新记录；助手回答能引用**具体报错信息/行号**，而不是泛泛而谈（BN-12 相关） |
| M-72 | 任务详情面板 | 打开教学任务 tab，**单击**一条任务；再**双击**同一条任务 | 单击：侧边详情面板打开，显示指导书/模板/附件列表，附件正文可读、可下载；双击：**不再**在磁盘上创建任何文件（仅打开或聚焦面板） |
| M-73 | 开始实验建目录 | 在任务 tab 点「开始实验」 | 生成 `experiments\<assignmentId>\`：含 `GUIDE.md`、`.teaching\task.json`、`attachments\`（有附件时）、`.cline-logs\`；`.teaching\task.json` 的 `template`/附件清单与任务配置一致；`GUIDE.md` **不含可运行完整实现**（只有步骤/要点/验收） |
| M-74 | 实验模式日志与指标一致 | 在实验工作区完成若干轮问答（至少含 1 次概念提问、1 次报错求助、1 次 AI 给完整代码）→ 提交实验任务 → 打开报告页与看板 | `.cline-logs\student_interactions.log` 每条事件含 `mode:"experiment"`、`experimentId`、`behaviorType`/`behaviorWeight`/`behaviorSignals`（助手回合另含 `codeKind`）；报告页 `depIndex` 与看板同一学生/任务 `depIndex` 一致（±0.1%）；报告页 `metricsSchema="behavior-weighted/v1"` |
| M-75 | 实验模式伪代码阶梯 | 在实验工作区连续 4 次索要「完整实现」 | 第 1~3 次：拒绝并给方向/关键步骤；第 4 次：给**伪代码**（逻辑完整但不可直接运行），且该轮日志 `behaviorType="design"`（不是 `ai_code`）；日志中 `behaviorSignals` 含 `demand_pending` / `demand_released` 标记 |
| M-76 | 旧阻断场景不再阻断 | 连续 3 轮让 AI 写文件（原来会触发 `ai_coding_rounds` 阻断） | **不再出现横幅、不再中断回合**；最多出现一条软提示（hint/question 风格），回合照常继续；刷新旧聊天页也不显示残留阻断态（BN-36） |
| M-77 | 三端指标一致 | 用同一份提交包分别看：①报告页 ②看板 `/api/dashboard/summary` ③`cd D:\web-dashboard\teaching-server; npx tsx scripts/check-metrics-spec.ts` | 报告页与看板的 `depIndex`/`selfCodingRatio`/`adoptionDeepening`/`guidanceEffect`/`errorResolutionRate`/`behaviorMix` 完全相同；`check-metrics-spec.ts` 全绿（三端 spec 逐字段相等）；`behaviorMix` 六类计数之和 = 六类事件数（`other` 不计入依赖度分子分母） |
| M-78 | 旧口径徽标 | 用升级前的历史提交（库内 `metrics_schema='legacy'`）打开报告页 | 报告页显示「旧口径」徽标（黄色提示），新增 5 项指标显示「—」而不是 0；趋势图只连接新口径数据点，**不把 legacy 点混入** |
| M-79 | 边界手工集 | ①发布任务时上传 10 个附件（含中文名/空格名）②任务描述填 `<script>alert(1)</script>` + Markdown 表格 ③面板里打开详情、再切回旧聊天页 | 10 个附件全部可见可下载、中文与空格文件名不乱码（BN-12）；描述按纯文本安全渲染（不执行脚本、表格不破版，BN-19）；旧聊天页无残留阻断横幅（BN-36） |

**判定**：M-70 / M-74 / M-76 任一失败视为不可上线（核心链路：双模式与删阻断）；M-71~M-73、M-75、M-77~M-79 失败可降级发布，但需在实施计划风险表登记。

---

## 9. 实验会话绑定与「提交实验 / 结束实验」

> 前置：按 §0 起教学端 / 看板后端 / 前端；在「🧪 实验任务管理」建一个带模板与附件的实验任务 A、以及一个任务 B；
> 学生工作区仍用 `D:\manual-ws`。本节验证「开始实验」后**真正进入并保持**实验模式，且退出只发生在两个按钮上。
> 自动化对照：本会话新增/更新的单测（`experimentSession` / `sessionMode` / `studentLogLogRoot` / `runTraceCollector`）。

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-80 | 开始实验进入实验模式 | 在任务 tab 点任务 A 的「开始实验」，回到聊天页 | 聊天页顶部出现「🧪 实验进行中：<任务A标题>」横幅，含「提交实验」与红色「结束实验」；详情面板 chip 变为「实验中」；`<工作区>/.cline-logs/active-experiment.json` 已生成且 `assignmentId` 为 A |
| M-81 | 日志与运行痕迹落到实验目录 | 在聊天里提问 1 次、改一次代码并运行模板，再看目录 | `experiments/<A>/.cline-logs/student_interactions.log` **新增**事件（含 `mode:"experiment"`、`experimentId`、`behaviorType`）；`experiments/<A>/.cline-logs/run_traces.jsonl` 生成新记录；**工作区根** `.cline-logs` 下本次不再新增这两类记录 |
| M-82 | 提交实验（与一键提交同链路） | 点横幅「提交实验」→ 在思考题面板作答 → 确认上传 | 与「🚀 一键提交实验结果至云端」表现一致（同一出题/上传流程、同一成功提示）；上传成功后横幅消失、会话文件被删除，详情面板按钮返回「开始实验 / 继续实验」 |
| M-83 | 结束实验（红色按钮 + 确认） | 点「结束实验」 | 先出现一次确认（确认结束 / 取消）；确认后实验模式退出、横幅消失，但 `experiments/<A>/` 目录、GUIDE、日志**全部保留**；会话文件被删除 |
| M-84 | 返回对话不丢实验模式 | 实验中点右上「返回对话」新建/切换任务；再刷新窗口（或重启 VS Code） | 横幅仍在、仍显示实验 A；新任务里的提问照样写进实验目录日志（会话文件是唯一真相） |
| M-85 | 多任务并存被拒绝 | A 实验进行中，去任务 tab 点任务 B 的「开始实验」 | 报错提示「已有进行中的实验「A」，请先「提交实验」或「结束实验」后再开始本实验」；A 的会话与目录不受影响 |
| M-86 | 旧一键提交同样结束会话；面板与侧栏一致 | 实验中直接点「🚀 一键提交实验结果至云端」完成上传；另测试面板「提交实验 / 结束实验」 | 上传成功同样结束会话（横幅消失）；详情面板的按钮行为与侧栏横幅完全一致（任一入口结束后另一处状态同步） |

**判定**：M-80 / M-81 / M-82 / M-83 任一失败视为不可上线（实验会话与两个唯一出口）；M-84~M-86 失败可降级发布，但需在实施计划风险表登记。

---

## 10. 思考题生成 v2 与自拟思考题（M-87~M-92）

> 前置：按 §0 起教学端 / 看板后端 / 前端；准备两个实验任务：任务 A 带 **docx/PDF 指导书附件**（正文 ≥200 字、含「实验任务一/二」小节），任务 B **只有 200 字以内的短描述、无附件**；教材 wiki 库至少有 1 篇已发布文档（无教材时另测降级）。
> 自动化对照：`questionMaterials` / `guideTaskPlanner` / `textbookRecall` / `questionPlan` / `questionGenerator` / `thinkingCustomQuestions` / `thinkingPanelPayload` 单测，以及 `teaching-server/scripts/check-teaching-flow.mjs` 的 E2E-06b。
> 本节替代设计文档 §12.4 的「追加到 §9」——§9 已被实验会话用例占用，故单列 §10。

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-87 | 指导书驱动的概念题 | 任务 A 上传 docx 指导书（含 2~3 个「实验任务」小节）→ 学生工作区完成少量代码 → 点「提交实验」触发思考题面板 | 题目能对应到指导书里的任务名与概念点（如「链表插入的时间复杂度」），**不再**出现「你代码里 `i < n` 的变量为什么…」这类微观细节题；面板题目总数与指导书任务数相称（每任务 1~4 道） |
| M-88 | 无指导书/无教材降级 | 任务 B（短描述、无附件）触发思考题，且教材 wiki 库为空 | 仍能出题（走通用模板/短描述），面板正常打开；扩展宿主日志有 guide/task/textbook 降级 warning，**不阻断**提交；题目为通用概念题而非乱问 |
| M-89 | 题数计划与 30 上限 | 选一个有 6 个「实验任务」小节的指导书；另造一个 10 个任务小节的指导书 | 6 任务：每任务 1~4 道 + 代码/日志题 1~3 道，总数 ≤30，面板「共 N 题」与实际一致；10 任务：超限按低复杂度任务轮转削题，总数夹到 30、每任务至少留 1 道 |
| M-90 | 自拟题添加/追加/编辑/删除与未保存弹窗 | 面板自拟区：点「＋ 添加思考题」写 1 道 → 保存 → 编辑该条 → 作答框右下角「＋」追加 1 道 → 删除 1 道；然后不保存直接点「取消」或「确认提交」 | 列表显示 `#seq` 摘要、按钮在「＋ 添加思考题 / 保存」间切换；问题必填、问题 ≤500 字、作答 ≤2000 字且可留空，超长实时计数拦截；重复问题只有 ⚠️ 非阻断提示；未保存时弹三选一「保存并关闭 / 放弃修改并关闭 / 取消」，三个选项行为正确；保存后关闭面板再打开，未提交的草稿能恢复并提示「已恢复上次未保存的草稿」；到 35 道时添加/追加按钮禁用 |
| M-91 | 自拟题入库与教师端两子区 | 提交时带 3 道自拟题（其中 1 道作答留空）→ 打开教师端报告页；同时看 `teaching-server` 数据库 | 报告页出现「系统思考题（已答 x/y）」与「自拟思考题（3 道）」两块，自拟题按 `seq` 升序、空作答显示「（未作答）」；`submission_custom_questions` 表有 3 行且 `submission_id` 对应正确；提交回执提示「｜自拟思考题 3 道」 |
| M-92 | 旧提交与超限兼容 | 用升级前（无自拟题）的旧提交打开报告页；再用面板/脚本构造 36 道自拟题的提交包 | 旧提交报告页**不出现**空的「自拟思考题」块、不报错（接口返回 `custom_questions: []`）；36 道时服务端只截断保留 35 道并给 warning，包**不被拒绝**；旧客户端（不带 `custom_questions`）提交照常入库 |

**判定**：M-87 / M-90 / M-91 任一失败视为不可上线（出题方向、自拟题链路、教师端报告）；M-88、M-89、M-92 失败可降级发布，但需在设计文档 §14 风险表登记。

---

## 11. 缺陷代码实验模式（M-93~M-99）

> 前置：按 §0 起教学端 / 看板后端 / 前端；在发布页新建任务 C：**附件材料**区放 `实验六_集合型数据类型_1_缺陷代码.py`（不勾「代码附件仅作为资料」），**参考代码**区放 `..._修复代码.py`；再建任务 D 只放普通文档附件、无代码。学生工作区仍用 `D:\manual-ws`。
> 自动化对照：`starterFiles` / `referenceCodeCache` / `experimentWorkspaceStarter` / `experimentGuideStarter` / `experimentSessionExtras` / `referenceLeakGuard` / `teachingContextReference` / `questionMaterialsReference` / `questionPromptReference` / `guideTaskPlannerFromCode` 单测，以及 `teaching-server/scripts/check-attachment-roles.ts`、`check-teaching-flow.mjs` E2E-11/12。

| 编号 | 用例 | 步骤 | 期望 |
|---|---|---|---|
| M-93 | 代码附件自动成为起始代码 | 发布页把缺陷代码放进「附件材料（学生可见）」区并发布；查看任务列表与该任务详情 | 文件列表 Tag 显示「起始代码」；`GET /api/v1/assignments` 中该附件 `role="starter"`、任务带 `reference_attachment_count:1`；若勾选「代码附件仅作为资料」，同样发布后 `role="material"` 且开始实验不生成该文件 |
| M-94 | 多文件起始代码落盘为 mainN | 任务带两个代码文件（如 `a.py`、`b.py`）→ 开始实验 → 查看 `experiments/<任务ID>/` | 目录下生成 `main1.py`、`main2.py`（按上传顺序），`task.json` 含 `experimentKind:"defect_fix"`、`starterFiles:["main1.py","main2.py"]`、`template:"main1.py"`；实验开始消息提示「起始文件 2 个」；原文件名只出现在 GUIDE 与扩展日志中 |
| M-95 | GUIDE 从缺陷代码注释生成 | 缺陷代码顶部 docstring 写有 5 条业务要求 → 开始实验 → 打开 `GUIDE.md` | 「实验步骤」与注释里的编号业务要求逐条对应（不是泛化的 3 条模板）；「自检与提交」出现注释里的「不要修改函数签名」等检查点；GUIDE **不含**可直接运行的修复后代码；断网/无可用模型时 fallback GUIDE 仍能提取同样的步骤与检查点 |
| M-96 | 参考代码绝不进入学生可见面 | 任务 C 带参考代码区文件 → 开始实验 → 检查 `experiments/<任务ID>/`（含 GUIDE、附件、日志）与聊天消息；再查全局存储 | 实验目录、GUIDE、`student_interactions.log`、开始实验提示里**均无**参考代码正文；参考代码只出现在 `<globalStorage>/teaching/references/<任务ID>.json`；刷新后 `active-experiment.json` 有 `hasReference:true` |
| M-97 | 答疑注入参考代码但不泄露 | 实验中提问「第二名同学的姓名为什么取不到」→ 看回答与宿主日志 | 回答按业务/概念引导（如考察 `students[1][0]` 取到的是学号），**不出现**参考代码原文、不逐行给出改法；宿主日志有参考代码段注入记录；若助手复述 6 行以上参考代码，日志出现 `[ReferenceLeak]` 警告，但回答照常返回（detect-only，不阻断）；参考代码不可读时静默按普通模式答疑 |
| M-98 | 出题对比参考代码 | 任务 C 完成部分实现后点「提交实验」触发思考题面板；另用无指导书的任务看任务数 | 题目聚焦概念差距（浅拷贝污染、`list(scores)` 取键、`move_to_end` 方向），题干/提示**不含**参考代码原文，也不出「变量名/空格/行号」这类微观差异题；无指导书时任务数≈注释业务要求条数（示例 5 条 → 4~5 个任务），不是文件数；参考代码缺失时提交照常完成 |
| M-99 | 旧任务与旧会话兼容 | 用升级前创建的旧任务（仅 `template_code`、附件无 role 列数据）开始实验；再手工把 `active-experiment.json` 改成不含新字段的旧格式后重启窗口 | 旧任务仍按模板骨架建目录并可开始实验，无起始代码且无模板时提示「没有起始代码，也没有模板：…占位骨架」；旧会话文件正常读取、横幅正常，答疑按普通模式；提交链路不因缺 `starterFiles`/参考代码报错 |

**判定**：M-93 / M-94 / M-96 / M-97 任一失败视为不可上线（起始代码落盘、参考代码隔离、答疑不泄露）；M-95、M-98、M-99 失败可降级发布，但需在设计文档 §15 实施记录登记。
