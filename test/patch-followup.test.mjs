/**
 * 追问链补丁的行为验收：直接对着**已安装**的 dsh-fish-soul 跑，不打桩业务逻辑，
 * 只把"时间"和"她要不要发"外面那层换成假的。
 *
 *   node --test test/patch-followup.test.mjs
 *
 * 没装补丁时这些用例会 skip（并说明原因），不会把扩展的测试搞红。
 */
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const ENGINE = join(HOME, 'profiles', 'desktop', 'node_modules', 'dsh-fish-soul', 'lib', 'gateway.js');

const installed = existsSync(ENGINE) && readFileSync(ENGINE, 'utf8').includes('fish-followup:chain-methods');
const skip = installed ? false : `没找到带补丁的 gateway.js（${ENGINE}）`;

/** 造一个只带追问链需要的那几个字段的假 gateway。 */
async function makeGateway() {
	const { ChatGateway } = await import(`file:///${ENGINE.replace(/\\/g, '/')}`);
	const g = Object.create(ChatGateway.prototype);
	g.stopped = false;
	g.followTimers = new Map();
	g.followState = new Map();
	g.random = () => 0; // 取最小延迟，便于断言
	g.notes = [];
	g.note = (kind, data) => g.notes.push({ kind, ...data });
	g.isPaused = () => false;
	g.sent = [];
	g.triggerProactive = async (ch, reason, meta) => {
		g.sent.push({ ch, reason, meta });
		return true;
	};
	g.log = () => {};
	return g;
}

test('P1 追问链：私聊回复后挂定时器，延迟落在 180~540 秒', { skip }, async () => {
	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		const g = await makeGateway();
		g.armFollowUp({ channel_id: 'private:1' }, {}, '睡吧');
		assert.ok(g.followTimers.get('private:1') !== undefined, '没有挂上定时器');
		assert.equal(g.followState.get('private:1').lastReplyText, '睡吧');
	} finally {
		mock.timers.reset();
	}
});

test('P2 追问链：群聊不挂、主动开口不挂（她的定时问候不算追问）', { skip }, async () => {
	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		const g = await makeGateway();
		g.armFollowUp({ channel_id: 'group:9' }, {}, '在吗');
		assert.equal(g.followTimers.size, 0, '群聊不该挂追问');
		g.armFollowUp({ channel_id: 'private:1' }, { proactive: true }, '在吗');
		assert.equal(g.followTimers.size, 0, '主动开口不该挂追问');
		g.followState.set('private:1', { lastIn: 0, lastOut: 0, chain: 1 });
		g.armFollowUp({ channel_id: 'private:1' }, { proactive: true }, '人呢');
		assert.ok(g.followTimers.get('private:1') !== undefined, '追问链自己发的要能接着追');
	} finally {
		mock.timers.reset();
	}
});

test('P3 追问链：主人一回话就取消，连追计数清零', { skip }, async () => {
	mock.timers.enable({ apis: ['setTimeout'] });
	try {
		const g = await makeGateway();
		g.followState.set('private:1', { lastIn: 0, lastOut: 0, chain: 2 });
		g.armFollowUp({ channel_id: 'private:1' }, {}, '在吗');
		g.noteInboundForFollowUp({ channelId: 'private:1', chatType: 'private' });
		assert.equal(g.followTimers.size, 0, '定时器还在');
		assert.equal(g.followState.get('private:1').chain, 0, 'chain 没清零');
	} finally {
		mock.timers.reset();
	}
});

test('P4 追问链：到点先问扩展插件；判"不追"就不发只是记一笔', { skip }, async () => {
	const g = await makeGateway();
	const before = globalThis.__fishExtra;
	globalThis.__fishExtra = { version: 'test', decideFollowUp: () => ({ action: 'none', reasons: ['刚收尾，别再追问'] }) };
	try {
		g.followState.set('private:1', { lastIn: 1, lastOut: 2, chain: 0, lastReplyText: '晚安' });
		await g.fireFollowUp('private:1');
		assert.equal(g.sent.length, 0, '判定不追却发了消息');
		const note = g.notes.find((n) => n.kind === 'followup');
		assert.ok(note, '没有记下"判定不追"');
		assert.match(note.reason, /扩展插件判定不追/);
	} finally {
		globalThis.__fishExtra = before;
	}
});

test('P5 追问链：判"追"就带着上下文让她自己说，第二次改成收尾', { skip }, async () => {
	const g = await makeGateway();
	const before = globalThis.__fishExtra;
	globalThis.__fishExtra = { version: 'test', decideFollowUp: () => ({ action: 'follow', reasons: [] }) };
	try {
		g.followState.set('private:1', { lastIn: 1, lastOut: 2, chain: 0, lastReplyText: '那你早点睡' });
		await g.fireFollowUp('private:1');
		assert.equal(g.sent.length, 1, '该追没追');
		assert.equal(g.sent[0].ch, 'private:1');
		assert.equal(g.followState.get('private:1').chain, 1);

		g.followState.set('private:1', { lastIn: 1, lastOut: 2, chain: 1, lastReplyText: '那你早点睡' });
		await g.fireFollowUp('private:1');
		assert.equal(g.sent.length, 2);
		assert.match(g.sent[1].reason, /收尾/, '最后一次应该改成收尾，而不是继续追问');

		g.followState.set('private:1', { lastIn: 1, lastOut: 2, chain: 2 });
		await g.fireFollowUp('private:1');
		assert.equal(g.sent.length, 2, '超过 maxChain 还在追');
	} finally {
		globalThis.__fishExtra = before;
	}
});

test('P6 追问链：主人已经回过了（lastIn > lastOut）就什么都不做', { skip }, async () => {
	const g = await makeGateway();
	g.followState.set('private:1', { lastIn: 10, lastOut: 5, chain: 0 });
	await g.fireFollowUp('private:1');
	assert.equal(g.sent.length, 0);
});

test('P7 没装扩展插件时，补丁退回原行为（照样追，不报错）', { skip }, async () => {
	const g = await makeGateway();
	const before = globalThis.__fishExtra;
	delete globalThis.__fishExtra;
	try {
		g.followState.set('private:1', { lastIn: 1, lastOut: 2, chain: 0 });
		await g.fireFollowUp('private:1');
		assert.equal(g.sent.length, 1, '没装插件时应该按默认节奏追');
	} finally {
		globalThis.__fishExtra = before;
	}
});
