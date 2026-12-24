/*
 * 在线考试 · 删除考试 RPC（2026-12）
 * 应用 wbapp_pIWtA1s824YYLh2DRPG7Ck；每条语句单独执行，mode=migrate。
 *
 * 背景:
 * - exams 表只有 INSERT/SELECT/UPDATE 的 RLS 策略，没有 DELETE 策略；
 * - exam_submissions.exam_id 外键为 NO ACTION，直接用 REST DELETE 会被拒绝；
 * - exam_keys / exam_sessions / exam_proctor_events 外键为 ON DELETE CASCADE。
 *
 * 因此用 SECURITY DEFINER 函数完成「校验教师身份 → 活跃作答护栏 →
 * 显式删成绩 → 删考试(自动级联) → 重建题目统计」，并返回清理明细。
 * p_force=true 仅用于强制清理仍有学生作答的异常考试，前端默认不勾选。
 */

CREATE OR REPLACE FUNCTION exam_delete(p_exam_id bigint, p_force boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_exam exams%ROWTYPE;
  v_active int;
  v_subs int;
  v_sessions int;
  v_keys int;
  v_events int;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可删除考试';
  END IF;

  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '考试不存在或已被删除';
  END IF;

  -- 近 30 分钟内有心跳的进行中会话，视为「学生正在作答」，避免误删导致作答中断
  SELECT count(*) INTO v_active
    FROM exam_sessions
   WHERE exam_id = p_exam_id
     AND status = 'in_progress'
     AND last_seen_at > now() - interval '30 minutes';
  IF v_active > 0 AND NOT COALESCE(p_force, false) THEN
    RAISE EXCEPTION '本场考试仍有 % 名学生正在作答，请先在「监考」页结束考试或等待超时后再删除', v_active;
  END IF;

  SELECT count(*) INTO v_subs FROM exam_submissions WHERE exam_id = p_exam_id;
  SELECT count(*) INTO v_sessions FROM exam_sessions WHERE exam_id = p_exam_id;
  SELECT count(*) INTO v_keys FROM exam_keys WHERE exam_id = p_exam_id;
  SELECT count(*) INTO v_events FROM exam_proctor_events WHERE exam_id = p_exam_id;

  -- exam_submissions 为 NO ACTION，须显式先删；其余三表由外键 CASCADE 清理
  DELETE FROM exam_submissions WHERE exam_id = p_exam_id;
  DELETE FROM exams WHERE id = p_exam_id;

  -- 题目难度/得分统计是基于 exam_submissions 聚合的，删卷后重建以免残留旧计数
  PERFORM exam_item_stats_refresh();

  RETURN jsonb_build_object(
    'ok', true,
    'examId', p_exam_id,
    'title', v_exam.title,
    'code', v_exam.code,
    'deletedSubmissions', v_subs,
    'deletedSessions', v_sessions,
    'deletedKeys', v_keys,
    'deletedEvents', v_events,
    'forced', v_active > 0,
    'message', CASE WHEN v_subs > 0 THEN '考试及全部成绩记录已删除（不可恢复）' ELSE '考试已删除' END
  );
END $$;

REVOKE EXECUTE ON FUNCTION exam_delete(bigint, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exam_delete(bigint, boolean) TO anon, authenticated, service_role;
