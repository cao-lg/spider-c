# 考试系统正式化提升计划（2026-12）

## 1. 调研对象与结论

参考站点：`https://market-data-analysis-75189.app.workbuddy.host/?sharecode=OAOAUKLHIB`（考试中心 `exam.html`）。
调研方式：进入学生端考试中心 → 正式考试场次列表 → 规则页 → 教师设置入口；并结合页面内联脚本核对字段名与上报逻辑。

参考站把「考试」做成正式制度，靠的是八件事：

| # | 机制 | 参考站做法 |
|---|---|---|
| 1 | 身份归属 | 微信扫码认证（教师端标「已认证」）或学号+姓名+PIN（标「未认证」）；考试记录必须带身份 |
| 2 | 双轨入口 | 单元测试：不限时、可重做、交卷给解析；正式考试：按场次、限时、限次、成绩上报 |
| 3 | 场次配置 | 每场独立配置：开放/截止、题量、时长、及格线、最多次数、A/B/C 卷或单卷、模块题量分布、防作弊参数 |
| 4 | 规则确认 | 进入答题前有规则页，明示时长/题量/及格线/次数/解析公布时机；未开始或次数用完的场次按钮禁用 |
| 5 | 防作弊 | 题目与选项每场随机重排；切屏记录、复制拦截；15 秒心跳上报进度与切屏数；计时结束自动交卷 |
| 6 | 监考尺度 | 教师面板实时看心跳；切屏 ≥3 次或 >60 秒无心跳仅标黄色「需留意」，**明确不作为违规认定**；切到后台答题读不到心跳属正常 |
| 7 | 试卷管理 | 教师可预览/编辑固定卷：增删题、调题序与分值、保存到云端、恢复系统默认；期末卷与纸质卷一致 |
| 8 | 成绩交付 | 场次独立成绩；CSV 含学号/姓名/班级/考试/场次ID/得分/得分点/总分点/及格/卷别/切屏次数/自动交卷/用时/提交时间；另有重考授权 |

参考站具体数字：题库 819 题、七种题型；综合考试示例 100 题/90 分钟/60 分及格/最多 10 次；期末考试示例 49 题/120 分钟/60 分及格/最多 3 次；心跳 15 秒；监考注视阈值切屏 ≥3 次或 60 秒无心跳。

## 2. 本项目现状（已有能力，不必重做）

| 能力 | 现状 | 位置 |
|---|---|---|
| 服务端判分 | 答案与规则只在 `exam_keys`，前端不判分；四种 mode | `docs/exam-ratio-scoring.sql` 等 |
| ABC 平行卷 | 按 uid 稳定分卷，难度构成 25/50/25，回传等值诊断 | `docs/exam-build-variants-v3.sql` |
| 服务器权威计时 | `exam_start` 用服务器时间，本地改钟无效 | `docs/exam-formal-upgrade.sql` |
| 心跳与切屏 | 8 秒心跳上报作答与切屏，达阈值服务端强交 | `docs/exam-proctoring-rpc.sql` |
| 教师处置 | 实时监考、强交、允许重做、+5 分钟、广播、结束考试 | `src/components/exam-admin-client.ts` |
| 成绩导出 | 成绩册 CSV + 完整逐题答卷 CSV（对错由教师可读规则还原） | `exam-admin-client.ts:555-684` |
| 逐题回看 | 只返回对错与得分，绝不返回正确答案 | `docs/exam-feedback-rpc.sql` |
| 答案脱敏 | 学生端 `exams.paper` 不含答案；开考按 uid 下发卷 | `docs/exam-start-strip-answers.sql` |
| 组卷抗 WAF | 题库与组卷全在数据库，浏览器只发配额 | `docs/exam-build-variants-v3.sql` |

**定位**：本项目在「判分安全、ABC 等值、教师处置」上已经不弱于参考站；缺口集中在**制度层**（场次配置、次数、及格、答案发布时机、试卷编辑、成绩口径）和**连续性**（刷新续答、监考标注、事件留痕）。因此计划是「补正式化外壳」，不是重写考试内核。

## 3. 差距清单（按优先级）

| 等级 | 缺口 | 现状证据 | 参考做法 |
|---|---|---|---|
| P0 | `max_attempts` 存入 `exams` 但服务端不执行，教师端也无入口 | `exam-admin-client.ts:474` 写死 1；`exam_start` 无次数校验 | 每场最多 N 次，教师可授权补考 |
| P0 | 及格线不存在 | 全库无 `pass_pct`；成绩册无「及格」列 | 每场及格线，CSV 逐生标注 |
| P0 | 答案公布时机不可配 | `exam_feedback` 交卷后总可看逐题对错 | `after_submit / scheduled / never` 三档 |
| P0 | 刷新/关闭页面后答卷不回填 | 心跳把答案写进 `exam_sessions.answers`，但 `exam_start` 只回传 paper，不回传 answers | 中途关闭按已作答判分；重进应看到原答案 |
| P1 | 没有「单元测试 / 正式考试」双轨 | 考试中心只有正式考试；课程内 quiz 是本地判分 | 单元测试不限时可重做给解析，正式考试按场次 |
| P1 | 场次类型与卷别不可配置 | `kind` 只写 `'exam'`；无单卷/ABC 选项 | 综合考/期末考，单卷或 ABC |
| P1 | 教师不能编辑已发布卷 | 只有从题库组卷 + 只读预览 | 增删题、调题序分值、保存、恢复默认 |
| P1 | 监考只看在线/切屏数，没有「需留意」标注与事件留痕 | `exam_monitor` 只有 `online`/`focusLoss` | 切屏≥3 或>60s 无心跳黄标，且明确不作违规认定 |
| P2 | 成绩册列不足 | 无及格/卷别/自动交卷/场次ID/得分点 | 14 列完整交付格式 |
| P2 | 身份无认证标识 | 微信登录后绑定档案即可，成绩册不区分认证方式 | 已认证/未认证标识 |
| P2 | 考试结果未进入补救闭环 | 自适应补救只读本地概念题作答 | 正式考试错题也应反馈到补救推荐 |

## 4. 分批执行计划

> 原则：每一批都单独可验证、可发布；全部采用**加列/加函数**的兼容迁移，不改既有判分口径，不删除任何数据。

### 阶段 0 · 数据模型扩展（`docs/exam-formality-schema.sql`）

新增/兼容字段（全部 `ADD COLUMN IF NOT EXISTS`）：

- `exams`：`pass_pct smallint DEFAULT 60`、`exam_kind text DEFAULT 'comp'`（comp/final）、`reveal_mode text DEFAULT 'after_submit'`、`reveal_at timestamptz`、`anti_cheat jsonb DEFAULT '{}'`、`paper_mode text DEFAULT 'ABC'`（单卷/ABC）、`sections jsonb`（模块题量分布）。已有 `max_attempts`、`opens_at/closes_at`、`max_focus_loss` 保留并启用。
- `exam_sessions`：`tab_switches integer DEFAULT 0`（与 blur 区分）、`auto_submitted boolean DEFAULT false`、`variant text`、`variant_index int`、`attempt_granted_by text`（教师补考授权人）。
- `exam_submissions`：`pass boolean`、`variant text`、`auto_submitted boolean`、`retake_authorized_by text`。
- 新表 `exam_proctor_events`：`exam_id / owner_id / kind / detail / actor / created_at`，记录切屏、强交、延时、广播、重考授权，仅教师可读。

验收：迁移可重复执行；旧场次回填默认 `pass_pct=60 / max_attempts=1 / reveal_mode=after_submit / paper_mode=ABC`，既有成绩不受影响。

### 阶段 1 · 场次制度与学生端（`exam-formality-rpc.sql` + `exam-client.ts`）

1. `exam_start` 增加服务端校验：已用次数 ≥ `max_attempts` 时拒绝（教师授权补考次数另计）；`exam_kind`、`paper_mode` 决定分卷逻辑。
2. 学生端考试中心改为两栏：
   - 单元测试：选单元 → 不限时、可重做、提交即看解析，成绩不写正式成绩册、不占次数；
   - 正式考试：场次卡片显示「题量 · 时长 · 及格线 · 最多 N 次（已用 M） · 卷别 · 开放/截止与倒计时」，未开始/次数用完/已结束按钮禁用。
3. 新增规则确认页：展示场次全部规则与防作弊提示，确认后才进入答题；与参考站规则页同口径。
4. `exam_start` 回传 `answers`，`renderQuestions` 支持回填，刷新/重进看到自己已作答内容；心跳继续以服务端答案为准。

验收：第 N+1 次开考被拒且提示明确；刷新后答案不丢；关闭页面后服务端按心跳答案判分；单元测试成绩不出现在正式成绩册。

### 阶段 2 · 答案发布与交卷（`exam_feedback` 升级）

1. `exam_feedback` 按场次 `reveal_mode` 返回：
   - `after_submit`：维持现状（对错+得分）；
   - `scheduled`：未到 `reveal_at` 只返回总分与学习诊断，不返回逐题对错；
   - `never`：永不返回对错，只显示得分与「解析暂不公布」。
2. 交卷前二次确认文案按场次显示「是否公布解析」；教师规则页同步显示。
3. 单元测试走独立解析通道，交卷后给出完整解析（可复用课程题库的 `explanation`）。

验收：三种模式分别用同一场考试验证；`never/scheduled` 下前端与 RPC 都不出现正确答案或逐题对错。

### 阶段 3 · 监考尺度与事件留痕

1. 心跳频率 8 秒 → 15 秒（与参考站一致，也降低请求量）；`tab_switches` 独立计数，不再与 blur 混用。
2. `exam_monitor` 返回 `tabSwitches`、`lastSeenAt`、`autoSubmitted`、`variant`，并计算 `attention`：切屏 ≥3 或 >60 秒无心跳。
3. 教师监考面板对 `attention` 行标黄色「需留意」，在页面显著位置写明「仅作提示，不作为违规认定；切到后台答题会暂时读不到心跳」。
4. 教师处置（强交/延时/广播/重考授权）全部写 `exam_proctor_events`；重考授权改为「增加授权次数」而不是仅清旧答卷，避免与阶段 1 的次数限制冲突。

验收：合成 3 次切屏与 61 秒无心跳分别触发黄标；黄标不写任何违规字段；四类处置均在事件表可查。

### 阶段 4 · 试卷管理与期末固定卷

1. 教师端「试卷管理」：选场次 → 预览当前卷（ABC 可切换）→ 按题号/关键词/题型搜索题库 → 增删题、拖题序、改分值 → 保存到 `exams.paper / variants`；提供「恢复系统默认」。
2. 保存前做校验：总分、题量、题型配额、objectiveId 覆盖、ABC 难度构成；不通过则阻止保存并说明原因。
3. 期末固定卷：锁定后不可由组卷覆盖；与纸质卷一致（题号、选项顺序对应），需要充值则先解锁并记录操作人。
4. 学生端始终以服务端下发卷为准，教师编辑后无需重新发布学生即可看到新卷。

验收：教师把某题从 A 卷移到 B 卷并改分值后，学生端按 uid 拿到的卷面顺序与分值一致；难度构成与等值诊断仍输出；恢复默认后与自动组卷结果一致。

### 阶段 5 · 成绩册与补救闭环

1. 成绩表与 CSV 补齐列：场次ID、考试类型、卷别、得分点、总分点、及格（按场次 `pass_pct`）、切屏次数、自动交卷、用时、提交时间；保留现有逐题答卷 CSV。
2. 成绩页增加分布视图：及格率、分数段、目标覆盖率、高频误区（由教师可读规则 + 学生答案还原，不公开答案）。
3. 与自适应补救打通：学生查看逐题回看时，把错题按 objectiveId 写入本地补救数据；`/remediation/` 的优先级计算纳入正式考试错题，但**不把正式考试分数写进课程掌握度**（沿用现有口径）。

验收：CSV 列与参考站口径一致且及格判定按场次配置；正式考试错题出现在补救清单且不污染掌握度雷达。

### 阶段 6 · 回归与上线

1. 新增单测：次数限制、及格线、三种公布模式、刷新续答、attention 黄标、CSV 列。
2. E2E：教师建场次 → 学生开考 → 心跳/切屏 → 交卷 → 教师成绩册/监考 → 补考授权 → 再考；单元测试与正式考试互不干扰。
3. 安全回归：RLS 未授权读答案仍被拒；WAF 大请求不回归；答案脱敏与既有判分用例全过。
4. 按项目固定流程发布：`npm run verify` → 清空重建 `crawler-course-publish` → `diff -qr` 零差异 → 自动发布 → 线上核对。

## 5. 明确不做（边界）

- 不把切屏/失焦计数直接判为作弊，只作提示与留痕；不做摄像头、人脸识别或强制全屏锁定。
- 不在学生端出现正确答案、解析或误区标签；`reveal_mode` 只控制教师授权的公布范围。
- 不改服务端判分口径与 ABC 等值算法；不删除旧答卷、旧场次。
- 不让正式考试成绩直接改课程掌握度（现有口径：掌握度只由课内可归属活动得出）。
- 不在本计划中引入新的登录体系；身份仍沿用 WorkBuddy 登录 + 学生档案，仅增加「认证方式」展示字段。

## 6. 建议执行顺序

阶段 0 → 1 → 2 → 3 为第一批（把「正式」制度立起来）；阶段 4 → 5 为第二批（把教师与教学决策闭环补齐）；阶段 6 穿插在每批末尾。每批完成后单独验证与发布，不等全部做完。

---

## 7. 执行状态（第一批已上线 · 2026-12-17）

第一批 **阶段 0→1→2→3** 已完成并通过 `npm run verify` 后发布上线。

| 阶段 | 落地内容 | 交付物 |
|---|---|---|
| 0 数据模型 | exams 加 pass_pct/exam_kind/reveal_mode/reveal_at/anti_cheat/paper_mode/sections；sessions 加 tab_switches/auto_submitted/variant/variant_index/attempt_granted_by/granted_extra；submissions 加 pass/variant/auto_submitted/retake_authorized_by；新表 exam_proctor_events(RLS 开启、server-only) | `docs/exam-formality-schema.sql` |
| 1 场次制度 | `exam_start` 服务端次数校验(attempts ≤ max_attempts+granted_extra)、续答回填 answers、paper_mode 分卷、回传制度字段；`submit_exam` 写 pass/variant/授权人；教师"允许重做"超限时自动记一次授权；学生端场次卡片显示题量·时长·及格线·卷别·次数·窗口，新增规则确认页 | `docs/exam-formality-rpc.sql` + `exam-client.ts` + `exam.astro` |
| 2 答案发布 | `exam_feedback` 按 reveal_mode 三档：after_submit 全量、scheduled 未到 reveal_at 只给总分、never 永不给对错；交卷二次确认按场次提示公布时机 | `docs/exam-feedback-reveal.sql` |
| 3 监考留痕 | 心跳 15 秒、tab_switches 独立计数、自动交卷标记与事件；`exam_monitor` 增 tabSwitches/lastSeenAt/autoSubmitted/variant 与 attention(切屏≥3 或>60s 无心跳，**仅提示非违规**)；强交/延时/广播/重做/补考授权/结束全写事件表；教师面板黄标"需留意"+免责说明+授权补考按钮+事件日志 | `docs/exam-proctor-formality.sql` + 客户端 |
| 6 回归 | 新增 `src/lib/exam-formality.ts` 规则镜像 + `tests/unit/exam-formality.test.ts`(6 项)；规则口径与服务端同构 | 单测全过、构建通过 |

**次数模型**：`attempts`(已考次数，首次=1，重做+1) ≤ `max_attempts` + `granted_extra`(教师授权加考)。首次开考默认 1 次；教师点"允许重做"在超限(+1 后 > 上限)时自动 `granted_extra+1` 并记 `attempt_granted_by`，保证重做始终有效且留痕；另有独立"授权补考+1"按钮，增加机会但不清空当前答卷。

**仍属第二批（阶段 4→5，未做）**：教师端试卷管理(增删题/调题序分值/恢复默认)、期末固定卷锁定、成绩册 14 列完整交付格式与分布视图、正式考试错题回流补救清单。沿用边界：不把切屏判为作弊、不在学生端露出答案、不改判分口径、不以正式考分污染掌握度。
