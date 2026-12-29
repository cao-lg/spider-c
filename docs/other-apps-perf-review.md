# 其他应用 · 资源点异常排查与优化意见

> 来源：2026-12-30 `crawler-course` 一个班 46 人测试考试当天烧掉 7888/15000 点（数据库占 50.6%），
> 定位出的 4 个放大点（心跳全量回写、`select('*')` 拉大字段、N+1 关联子查询、按评分点串行重启解释器）
> 已在本项目修完（提交 `d747873`）。下面这套判断标准与模板可原样套到其他应用上。

---

## 一、先判断"是不是正常"

| 现象 | 判据 | 结论 |
|---|---|---|
| 数据库占比 > 40% | 数据库点数 ÷ 活跃 DAU ÷ 会期 ≈ 每次操作都带上大字段或高频轮询 | 不正常，八成是写法问题 |
| 服务/函数调用占比 < 5% | 说明压力几乎全在 SQL 读/写上，优先查轮询频率与查询字段 | 优化 DB 侧收益最大 |
| 一次会话的 DB 操作数 = N 人 × 时长 ÷ 心跳间隔 × 每轮语句数 | 每轮语句数 > 3 就要拆 | 心跳类场景必查 |

**拿本项目对账**：46 人 × 20 分钟 ÷ 15s ≈ 3680 轮心跳 × 每轮 6 条 DB 操作 ≈ 22000 次操作，
和当天 ~3990 数据库资源点同量级——所以先算这笔账，能立刻区分"真的用量大"还是"代码放大"。

---

## 二、五个高频放大点（按收益排序）

### P0-1 前端轮询过快
```bash
# 在应用仓库里搜，把所有 setInterval 的毫秒数过一遍
grep -rn "setInterval(" src/ --include=*.ts --include=*.tsx --include=*.js | grep -v test
```
- 判据：间隔 < 10s 且回调里带网络请求 → 必须放宽。
- 参照值：心跳/状态同步 60s 起步；教师端监考名单 10s 够用；聊天/协作类才需要秒级。
- 放宽间隔后，**服务端的"在线/超时"阈值必须同步放大**（本项目 `online` 45s→150s、`attention` 60s→180s），
  否则前端会被误判离线。

### P0-2 每轮把大字段全量回写
典型写法：心跳把整个 `answers` / `draft` / `state` JSONB 每次 UPDATE 一遍。
```ts
// 失败模式：每 15s 就把含源码的完整答案重写一次
await rpc('heartbeat', { p_answers: collectAnswers() });
```
```ts
// 修法：内容没变就不传（服务端 COALESCE(p_answers, answers) 保留旧值）
const serialized = JSON.stringify(answers);
const changed = serialized !== lastSent;
await rpc('heartbeat', { p_answers: changed ? answers : null });
if (changed) lastSent = serialized;
```
服务端配合：
```sql
UPDATE sessions
   SET last_seen_at = now(),
       answers = COALESCE(p_answers, answers)   -- 不传就沿用
 WHERE ...;
```

### P0-3 RPC 里 `SELECT *` 把大字段读出来
```sql
-- 失败模式：每次心跳都读整份 paper / 配置 JSONB
SELECT * INTO v_session FROM sessions WHERE ...;
SELECT * INTO v_exam    FROM exams    WHERE id = p_exam_id;   -- exams.paper 是整份题目快照
```
```sql
-- 修法：只取真正用到的 3~4 列，并且用 RETURNING 把 UPDATE 和查询合并
UPDATE sessions
   SET last_seen_at = now(), ...
 WHERE exam_id = p_exam_id AND owner_id = v_uid
RETURNING started_at, extended_sec, attempts
     INTO v_started, v_extended, v_attempts;
```
- 一条 `UPDATE ... RETURNING` 能替掉"先 UPDATE 再 SELECT"两次往返。
- 只有走到异常分支（如自动交卷）时才去查档案表/答案键，常规路径一次都不查。

### P0-4 列表查询拉整行 / 拉超大列
```ts
// 失败模式
await db.from('exams').select('*')                                   // 含 paper 整份试卷
await db.from('submissions').select('..., answers')                   // 含学生答题原文
```
```ts
// 修法：显式列，去掉列表渲染用不到的大字段
await db.from('exams')
  .select('id, title, duration_min, closes_at, published, created_at')
  .eq('published', true);
```
> 本项目这里没删 `paper`（列表要算题量与满分），但删掉了 `submissions.answers` —— **改前先确认渲染确实不用**，
> 只删没有消费方的大列。

### P0-5 SQL 里按行做关联子查询（N+1）
```sql
-- 失败模式：每行 2 个相关子查询
'online', last_seen_at > now() - interval '45 seconds',
'submitted', EXISTS(SELECT 1 FROM submissions x WHERE x.exam_id = s.exam_id AND x.owner_id = s.owner_id),
'score',     (SELECT x.score FROM submissions x WHERE ...)
```
```sql
-- 修法：LEFT JOIN 一次带回
FROM sessions s
LEFT JOIN submissions x ON x.exam_id = s.exam_id AND x.owner_id = s.owner_id
-- 取用：'submitted', (x.exam_id IS NOT NULL), 'score', x.score
```

### P1 客户端把"多次网络/重计算"串成循环
本项目是代码判题：把每个 `assert` 拆成一个评分点，循环调用 2~3 次解释器，
每次重跑学生代码 → 等待时间 ×2~3。
```python
# 修法：一次执行跑完所有评分点，各自独立 try/except，最后只打印一行汇总
__cks__ = [...断言列表...]
__g0__ = dict(globals())
for i, src in enumerate(__cks__):
    try:
        exec(compile(src, f'<check{i}>', 'exec'), dict(__g0__))
        passed += 1
    except BaseException as e:
        print('__CHECK_FAIL__' + f'评分点{i}: {type(e).__name__}: {e}')
print(f'__CHECK_RESULT__{passed}/{len(__cks__)}')
```
同理适用于：批量校验、批量图片压缩、逐个字段的远程调用 → **合并成一次**。

---

## 三、逐应用自查表（每个应用各填一份）

| 检查项 | 处理方式 | 结论 |
|---|---|---|
| 列出所有 `setInterval` / `setTimeout` 轮询及其频率 | `grep -rn "setInterval("` | 间隔 ≥10s，且同比放宽服务端超时阈值 |
| 所有 `.select('*')` | `grep -rn "select('\*')"` + `grep -rn "\.select(\"\*\")"` | 换成显式列 |
| `.select('...')` 里出现 jsonb / answers / 大文本列 | 逐个看渲染是否用到 | 列表页删掉 |
| 服务端 RPC 里 `SELECT * INTO` | `grep -rn "SELECT \* INTO" ` (sql 文件) | 只取用到的列，或合并成 RETURNING |
| SQL 里的相关子查询 | 搜 `EXISTS(SELECT`、`(SELECT ... FROM` 出现在 select 列表内 | 改 LEFT JOIN |
| 每次写操作是否整块重写 JSONB | 看 UPDATE 语句 | 内容未变就 COALESCE |
| 前端 for 循环里有 `await` 请求 | 搜循环体内的 await | 能合并的合并 |
| 列表接口返回体大小 | 浏览器 Network 面板看响应体积 | 单次列表 < 200KB 为宜 |

---

## 四、优化前后的验收口径

改完别只看"感觉快了"，用这三条量：

1. **每活跃用户 DB 点数**：`数据库点数 ÷ 当天活跃人数`。目标是比优化前下降 ≥ 60%。
2. **单次心跳/轮询的语句数**：在 SQL 函数里数 `SELECT/UPDATE/INSERT` 条数（含 RPC 内部），
   本项目从 6 条降到 3 条。
3. **列表接口响应时间**（浏览器 DevTools 里 `fetch` 的 TTFB），以及列表返回体字节数。

---

## 五、上线顺序（避免改一半出事故）

1. 先改客户端轮询频率（不改契约，随时可回滚）。
2. 再发 SQL 函数替换（`CREATE OR REPLACE` 幂等，无需迁数据）——**注意前后兼容**：
   新函数要能接受旧前端传的参数（本项目 `p_tab_switches` 给了默认值、`p_answers` 为 NULL 时沿用旧值）。
3. 最后做接口瘦身（字段裁剪 / 合并执行），这类改动要跑一遍对应流程的回归。

---

## 六、可复制的 SQL 修复模板（本项目已落地，见 `docs/exam-performance-fix.sql`）

```sql
-- 单条可执行、幂等；不需要重建表，也不会动历史数据
CREATE OR REPLACE FUNCTION 你的心跳函数(...)
... $$
  -- 1. 取会话(用 RETURNING 合并 UPDATE + 读取)
  UPDATE sessions SET last_seen_at = now(), data = COALESCE(p_payload, data)
   WHERE ... RETURNING ... INTO ...;
  -- 2. 只取必要列
  SELECT closes_at, duration_min INTO ... FROM configs WHERE id = p_id;
  -- 3. 常规路径到此结束；异常分支才额外读
END $$;
```

---

## 七、待确认

- 需要我直接改哪个应用？请给出：应用名 / 仓库路径 / 复现问题的操作。
  我可以按上面五项逐一扫一遍，出同样的"改动点 + 前后对账"。
- 若某应用是纯前端静态页（不接数据库），资源点异常基本只会在
  ①静态资源 CDN 流量或 ②内嵌的云函数调用上，排查重点同样先看轮询与响应体积。
