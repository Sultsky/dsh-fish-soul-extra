import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.js';

const DAY = 86_400_000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-rank-'));

test('长期没被碰过的记忆会降权，基准不变', () => {
	const dir = tmp();
	const s = new Store(dir);
	const m = s.addMemory({ text: '他随口说过喜欢下雨天', importance: 4, channel: 'c' });
	const later = m.createdAt + 45 * DAY;
	s.rerank({ now: later, halfLifeDays: 14 });
	const after = s.getMemory(m.id);
	assert.ok(after.importance < 4, `应下降，实际 ${after.importance}`);
	assert.equal(after.baseImportance, 4);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('被召回过的记忆不掉那么快', () => {
	const dir = tmp();
	const s = new Store(dir);
	const cold = s.addMemory({ text: '买过烤红薯', importance: 4, channel: 'c' });
	const hot = s.addMemory({ text: '他说下周回来', importance: 4, channel: 'c' });
	for (let i = 0; i < 3; i += 1) s.recall('下周 回来', { channel: 'c' });
	s.rerank({ now: cold.createdAt + 30 * DAY, halfLifeDays: 14 });
	assert.ok(s.getMemory(hot.id).importance > s.getMemory(cold.id).importance);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('真实重要性下限是 1，不会掉到 0 以下', () => {
	const dir = tmp();
	const s = new Store(dir);
	const m = s.addMemory({ text: '琐事', importance: 1, channel: 'c' });
	s.rerank({ now: m.createdAt + 3650 * DAY, halfLifeDays: 14 });
	assert.equal(s.getMemory(m.id).importance, 1);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('core 名额满了会把最低分的降回 normal', () => {
	const dir = tmp();
	const s = new Store(dir);
	const ids = [];
	for (let i = 0; i < 4; i += 1) ids.push(s.addMemory({ text: `核心 ${i}`, tier: 'core', importance: 5 - i, channel: 'c' }).id);
	const r = s.rerank({ now: Date.now(), maxCore: 2 });
	assert.equal(r.changed >= 2, true);
	const cores = ['core'].length && ids.map((id) => s.getMemory(id)).filter((m) => m.tier === 'core');
	assert.equal(cores.length, 2);
	// 留下的应该是最重要的两条
	assert.deepEqual(cores.map((m) => m.importance).sort().reverse(), [5, 4]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('重排结果落盘，重开进程还在', () => {
	const dir = tmp();
	const s = new Store(dir);
	const m = s.addMemory({ text: '旧事', importance: 5, channel: 'c' });
	s.rerank({ now: m.createdAt + 60 * DAY, halfLifeDays: 14 });
	const reopened = new Store(dir);
	assert.ok(reopened.getMemory(m.id).importance < 5);
	fs.rmSync(dir, { recursive: true, force: true });
});
