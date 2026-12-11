import test from 'node:test';
import assert from 'node:assert/strict';
import { decideFollowUp } from '../lib/judge.js';
import { planNextWake, inSleepWindow } from '../lib/pacer.js';

const T0 = new Date('2026-12-10T21:00:00+08:00').getTime();

test('收尾语不再追问', () => {
	const d = decideFollowUp({ style: 'normal', replyText: '行，那今天先这样，我去忙了。晚安', now: T0, lastInboundAt: T0 - 10 * 60_000, lastInboundText: '好' });
	assert.equal(d.action, 'none');
});

test('用户最后一句是终结词时不追问', () => {
	const d = decideFollowUp({ style: 'clingy', replyText: '那你早点睡', now: T0, lastInboundAt: T0 - 30 * 60_000, lastInboundText: '嗯' });
	assert.equal(d.action, 'none');
});

test('问句结尾 + 普通档位会追问，且延迟在区间内', () => {
	const d = decideFollowUp({ style: 'normal', replyText: '你明天几点到？', now: T0, lastInboundAt: T0 - 8 * 60_000, lastInboundText: '刚下高铁', medianLatencyMs: 3 * 60_000, hour: 21 });
	assert.equal(d.action, 'followup');
	assert.ok(d.delayMs >= 90_000 && d.delayMs <= 20 * 60_000);
});

test('高冷人设阈值更高：同样的话不追', () => {
	const base = { replyText: '你明天几点到？', now: T0, lastInboundAt: T0 - 8 * 60_000, lastInboundText: '刚下高铁', hour: 21 };
	assert.equal(decideFollowUp({ ...base, style: 'normal' }).action, 'followup');
	assert.equal(decideFollowUp({ ...base, style: 'cold' }).action, 'none');
});

test('沉默还没到用户平时回复间隔时先别追', () => {
	const d = decideFollowUp({ style: 'normal', replyText: '在干嘛呢', now: T0, lastInboundAt: T0 - 60_000, lastInboundText: '等我一下', medianLatencyMs: 5 * 60_000, hour: 15 });
	assert.equal(d.action, 'none');
	assert.match(d.reasons.join(' '), /沉默还没到/);
});

test('追问次数按人设封顶', () => {
	const d = decideFollowUp({ style: 'cold', replyText: '你明天几点到？', now: T0, lastInboundAt: T0 - 40 * 60_000, lastInboundText: '刚下高铁', followUpsInSilence: 1, hour: 15 });
	assert.equal(d.action, 'none');
});

test('有句子没确认送达 → 续说优先于追问', () => {
	const d = decideFollowUp({ style: 'normal', replyText: '你明天几点到？', now: T0, lastInboundAt: T0 - 40 * 60_000, lastInboundText: '刚下高铁', deliveryUnacked: true, hour: 15 });
	assert.equal(d.action, 'resume');
});

test('深夜降权', () => {
	const day = decideFollowUp({ style: 'normal', replyText: '你明天几点到？', now: T0, lastInboundAt: T0 - 40 * 60_000, lastInboundText: '刚下高铁', hour: 15 });
	const night = decideFollowUp({ style: 'normal', replyText: '你明天几点到？', now: T0, lastInboundAt: T0 - 40 * 60_000, lastInboundText: '刚下高铁', hour: 2 });
	assert.ok(night.score < day.score);
});

test('随机间隔落在平均值的 50%~150%', () => {
	for (const r of [0, 0.25, 0.5, 0.99]) {
		const p = planNextWake({ now: T0, lastInteractionAt: T0, avgIntervalMinutes: 30, probability: 1, mode: 'fixed', rand: () => r });
		assert.ok(p.delayMs >= 15 * 60_000 && p.delayMs <= 45 * 60_000);
	}
});

test('概率门：没过门只记检查不打扰', () => {
	let calls = 0;
	const rand = () => (calls++ === 0 ? 0.5 : 0.99);
	const p = planNextWake({ now: T0, lastInteractionAt: T0 - 3600_000, avgIntervalMinutes: 30, probability: 0.2, mode: 'fixed', rand });
	assert.equal(p.action, 'skip');
});

test('自适应：刚聊过降权，冷很久升权', () => {
	const recent = planNextWake({ now: T0, lastInteractionAt: T0 - 5 * 60_000, avgIntervalMinutes: 30, probability: 0.2, mode: 'adaptive', rand: () => 0 });
	const distant = planNextWake({ now: T0, lastInteractionAt: T0 - 600 * 60_000, avgIntervalMinutes: 30, probability: 0.2, mode: 'adaptive', rand: () => 0 });
	assert.ok(recent.probability < 0.2);
	assert.ok(distant.probability > 0.2);
});

test('睡眠时段跨零点判断正确', () => {
	assert.equal(inSleepWindow(2, [{ from: 23, to: 8 }]), true);
	assert.equal(inSleepWindow(9, [{ from: 23, to: 8 }]), false);
});
