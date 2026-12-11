import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

function boot(config = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-api-'));
	let handler = null;
	const ctx = {
		effect: (fn) => fn(),
		webServer: { register: ({ handler: h }) => { handler = h; return () => {}; } }
	};
	apply(ctx, { dataDir: dir, ...config });
	return { dir, call: (method, route, body, headers = {}) => new Promise((resolve) => {
		const req = { method, url: `/api/plugins/fish-extra${route}`, headers, on: (ev, cb) => { if (ev === 'data') cb(Buffer.from(JSON.stringify(body ?? {}))); if (ev === 'end') cb(); } };
		const chunks = [];
		const res = {
			statusCode: 200,
			setHeader() {},
			end(text) { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
		};
		void chunks;
		handler(req, res);
	}) };
}

test('health 能报出档位与存储统计', async () => {
	const { dir, call } = boot();
	const r = await call('GET', '/health');
	assert.equal(r.status, 200);
	assert.equal(r.body.ok, true);
	assert.equal(r.body.style, 'normal');
	fs.rmSync(dir, { recursive: true, force: true });
});

test('followup/decide 走完整链路：入站→出站→判定', async () => {
	const { dir, call } = boot({ style: 'normal' });
	const now = new Date('2026-12-10T15:00:00+08:00').getTime();
	await call('POST', '/followup/decide', { channelId: 'private:1', inbound: true, text: '刚下高铁', now: now - 8 * 60_000 });
	const r = await call('POST', '/followup/decide', {
		channelId: 'private:1',
		replyText: '你明天几点到？',
		sentences: ['你明天几点到？'],
		now
	});
	assert.equal(r.status, 200);
	assert.equal(r.body.decision.action, 'followup');
	assert.ok(r.body.decision.reasons.length > 0);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('缺 channelId 报 400；token 不对报 401', async () => {
	const { dir, call } = boot({ apiToken: 't' });
	const bad = await call('POST', '/followup/decide', { replyText: 'x' }, { authorization: 'Bearer t' });
	assert.equal(bad.status, 400);
	const denied = await call('GET', '/health');
	assert.equal(denied.status, 401);
	const ok = await call('GET', '/health', undefined, { authorization: 'Bearer t' });
	assert.equal(ok.status, 200);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('记忆写入后能被召回，且带情绪/意义标签', async () => {
	const { dir, call } = boot();
	await call('POST', '/memory/add', { text: '他说明天到深圳', emotion: '期待', meaning: '第一次远行', importance: 4, channel: 'private:1' });
	const r = await call('POST', '/memory/recall', { query: '深圳', channelId: 'private:1' });
	assert.equal(r.body.memories.length, 1);
	assert.equal(r.body.memories[0].emotion, '期待');
	assert.equal(r.body.memories[0].meaning, '第一次远行');
	fs.rmSync(dir, { recursive: true, force: true });
});
