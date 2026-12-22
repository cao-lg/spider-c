// 考试正式化规则测试：次数上限 / 及格线 / 公布时机 / 监考关注。
// 对应服务端 exam_start / submit_exam / exam_feedback / exam_monitor 的前端同口径镜像。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canStartAttempt, passLine, isPass, canRevealItems, canRevealExplanation, revealText, needsAttention } from '../../src/lib/exam-formality.ts';

test('次数上限：attempts <= maxAttempts + grantedExtra', () => {
  assert.equal(canStartAttempt(1, 1), true, '首次开考应允许');
  assert.equal(canStartAttempt(2, 1), false, '超过上限应拒绝');
  assert.equal(canStartAttempt(2, 1, 1), true, '教师授权 +1 后应允许');
  assert.equal(canStartAttempt(2, 2, 0), true, '上限 2 的第 2 次仍允许');
  assert.equal(canStartAttempt(3, 2, 0), false, '上限 2 的第 3 次应拒绝');
  assert.equal(canStartAttempt(3, 2, 1), true, '上限 2 + 授权 1 = 3,第 3 次允许');
  assert.equal(canStartAttempt(4, 2, 1), false, '第 4 次应拒绝');
});

test('及格线：四舍五入且受限 0-100', () => {
  assert.equal(passLine(100, 60), 60);
  assert.equal(passLine(49, 60), 29, '49*0.6=29.4 应四舍五入为 29');
  assert.equal(passLine(100, 0), 0);
  assert.equal(passLine(100, 150), 100, '超范围应钳制到 100');
});

test('及格判定：边界值等于及格线算及格', () => {
  assert.equal(isPass(60, 100, 60), true);
  assert.equal(isPass(59.99, 100, 60), false);
  assert.equal(isPass(29, 49, 60), true);
});

test('公布时机：after_submit 可见、never 永不、scheduled 到点才可见', () => {
  const now = new Date('2026-12-17T12:00:00Z').getTime();
  const future = '2026-12-18T00:00:00Z';
  const past = '2026-12-01T00:00:00Z';
  assert.equal(canRevealItems('after_submit', null, now), true);
  assert.equal(canRevealItems('never', past, now), false);
  assert.equal(canRevealItems('scheduled', future, now), false, '未到点不可见');
  assert.equal(canRevealItems('scheduled', past, now), true, '到点后可见');
  assert.equal(canRevealItems('scheduled', null, now), false, '未设时间不可见');
  assert.equal(canRevealItems('after_explain', null, now), true, '交卷后可看对错');
});

test('解析公布：仅 after_explain 或到点的 scheduled 才显示答案与解析', () => {
  const now = new Date('2026-12-17T12:00:00Z').getTime();
  const future = '2026-12-18T00:00:00Z';
  const past = '2026-12-01T00:00:00Z';
  assert.equal(canRevealExplanation('after_explain', null, now), true);
  assert.equal(canRevealExplanation('after_submit', null, now), false, '只给对错时不显示解析');
  assert.equal(canRevealExplanation('never', null, now), false);
  assert.equal(canRevealExplanation('scheduled', future, now), false, '未到点不显示解析');
  assert.equal(canRevealExplanation('scheduled', past, now), true, '到点后显示解析');
  assert.equal(canRevealExplanation('scheduled', null, now), false, '未设时间不显示解析');
  assert.match(revealText('after_explain'), /解析/);
  assert.match(revealText('after_submit'), /对错/);
});

test('公布文案三档稳定', () => {
  assert.match(revealText('never'), /暂不公布/);
  assert.match(revealText('scheduled'), /公布/);
  assert.match(revealText('after_submit'), /交卷后/);
});

test('监考关注：切屏>=3 或 >60s 无心跳，仅作答中', () => {
  const nowMs = new Date('2026-12-17T12:01:00Z').getTime();
  const fresh = '2026-12-17T12:00:50Z';
  const stale = '2026-12-17T11:59:00Z'; // 120 秒前
  assert.equal(needsAttention({ status: 'in_progress', tabSwitches: 3, focusLoss: 0, lastSeenAt: fresh, nowMs }), true);
  assert.equal(needsAttention({ status: 'in_progress', tabSwitches: 0, focusLoss: 3, lastSeenAt: fresh, nowMs }), true);
  assert.equal(needsAttention({ status: 'in_progress', tabSwitches: 1, focusLoss: 1, lastSeenAt: stale, nowMs }), true, '超时心跳标黄');
  assert.equal(needsAttention({ status: 'in_progress', tabSwitches: 1, focusLoss: 1, lastSeenAt: fresh, nowMs }), false);
  assert.equal(needsAttention({ status: 'submitted', tabSwitches: 5, focusLoss: 5, lastSeenAt: stale, nowMs }), false, '已交卷不标黄');
});
