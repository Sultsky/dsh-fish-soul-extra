import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-'));

test('会话状态：入站重置沉默计数，出站建投递单', () => {
	const dir = tmp();
	const s = new Store(dir);
	s.recordInbound('private:1', { at: 1000, text: '在吗' });
	s.bumpFollowUp('private:1', 2000);
	s.recordInbound('private:1', { at: 3000, text: '刚回来' });
	assert.equal(s.channel('private:1').silence.followUps, 0);
	const d = s.recordOutbound('private:1', { at: 4000, sentences: ['a', 'b'] });
	assert.equal(d.sentences.length, 2);
	assert.equal(s.deliveryUnacked('private:1'), true);
	s.markSentenceAcked('private:1', 0, 4500);
	s.markSentenceAcked('private:1', 1, 4600);
	assert.equal(s.deliveryUnacked('private:1'), false);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('回复间隔取中位数', () => {
	const dir = tmp();
	const s = new Store(dir);
	for (const t of [1000, 2000, 5000, 9000, 20000]) s.recordInbound('g', { at: t, text: 'x' });
	// 间隔依次 1000/3000/4000/11000，偶数个取中间两个的平均
	assert.equal(s.medianLatency('g'), 3500);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('记忆：情绪/意义标签落盘并可召回', () => {
	const dir = tmp();
	const s = new Store(dir);
	s.addMemory({ text: '主人说要去深圳出差三天', summary: '深圳出差', emotion: '惦记', meaning: '第一次分开这么久', importance: 4, channel: 'private:1' });
	s.addMemory({ text: '今天在楼下买了烤红薯', emotion: '开心', importance: 2, channel: 'private:1' });
	const hit = s.recall('深圳 出差', { channel: 'private:1' });
	assert.equal(hit.length, 1);
	assert.equal(hit[0].emotion, '惦记');
	assert.equal(hit[0].meaning, '第一次分开这么久');
	const reopened = new Store(dir);
	assert.equal(reopened.stats().memories, 2);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('记忆合并：保留来源、重要性只升不降', () => {
	const dir = tmp();
	const s = new Store(dir);
	const a = s.addMemory({ text: '昨天去深圳出差', importance: 3, channel: 'c' });
	const b = s.addMemory({ text: '今天回来了', importance: 2, channel: 'c' });
	const c = s.addMemory({ text: '回来路上摔了一跤', importance: 3, channel: 'c' });
	const merged = s.mergeMemories([a.id, b.id, c.id], { text: '深圳出差三天，回来路上摔了一跤', importance: 5, tier: 'core', emotion: '后怕', meaning: '他受伤这件事我要记很久' });
	assert.equal(merged.importance, 5);
	assert.equal(merged.tier, 'core');
	assert.equal(merged.mergedFrom.length, 3);
	assert.equal(s.stats().memories, 1);
	assert.equal(s.getMemory(a.id), null);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('记忆按人设分档：core 优先', () => {
	const dir = tmp();
	const s = new Store(dir);
	s.addMemory({ text: '他答应周末陪我聊天', tier: 'core', importance: 4, channel: 'c' });
	s.addMemory({ text: '他随口说周末可能聊天', tier: 'episodic', importance: 4, channel: 'c' });
	const hit = s.recall('周末 聊天', { channel: 'c' });
	assert.equal(hit[0].tier, 'core');
	fs.rmSync(dir, { recursive: true, force: true });
});
