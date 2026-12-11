import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../lib/index.js';

const API = '/api/plugins/fish-extra';
const TOKEN = 'test-token';

/** 造一个只有 memory 表的最小 soul.db（列结构与真实库一致） */
function makeSoulDb(rows = []) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-int-'));
	const file = path.join(dir, 'soul.db');
	const db = new DatabaseSync(file);
	db.exec(`CREATE TABLE memory (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		character_id TEXT NOT NULL DEFAULT 'feiyu',
		owner_id TEXT NOT NULL,
		channel TEXT NOT NULL,
		channel_id TEXT NOT NULL DEFAULT '',
		kind TEXT NOT NULL,
		content TEXT NOT NULL,
		keywords TEXT NOT NULL DEFAULT '',
		importance INTEGER NOT NULL DEFAULT 1,
		emotion INTEGER NOT NULL DEFAULT 0,
		source_session TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		valid_to INTEGER,
		superseded_by INTEGER,
		status TEXT NOT NULL DEFAULT 'active',
		evidence TEXT NOT NULL DEFAULT '',
		visibility TEXT NOT NULL DEFAULT 'normal',
		about TEXT,
		recall_count INTEGER NOT NULL DEFAULT 0,
		last_recalled_at INTEGER,
		importance_locked INTEGER NOT NULL DEFAULT 0,
		importance_auto_recalled INTEGER NOT NULL DEFAULT 0,
		sort_date TEXT,
		invalid_kind TEXT
	)`);
	const ins = db.prepare('insert into memory (owner_id, channel, kind, content, importance, created_at, updated_at) values (?,?,?,?,?,?,?)');
	for (const r of rows) ins.run('user:master', 'qq', r.kind ?? 'fact', r.content, r.importance ?? 3, r.createdAt ?? Date.now(), r.createdAt ?? Date.now());
	db.close();
	return file;
}

/** 假的 ctx：只实现插件真正用到的 webServer.register 与 effect */
function boot({ soulFile }) {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-cfg-'));
	const specs = [];
	const disposers = [];
	const ctx = {
		webServer: {
			register(spec) {
				specs.push(spec);
				return () => {
					const i = specs.indexOf(spec);
					if (i >= 0) specs.splice(i, 1);
				};
			}
		},
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === 'function') disposers.push(dispose);
			return dispose;
		}
	};
	apply(ctx, { dataDir, apiToken: TOKEN, soulDbPath: soulFile, style: 'normal' });

	async function call(method, route, body, { token = TOKEN } = {}) {
		const spec = specs[0];
		assert.ok(spec, '插件应注册了 HTTP 路由');
		const chunk = body === undefined ? null : Buffer.from(JSON.stringify(body));
		const req = Readable.from(chunk ? [chunk] : []);
		req.method = method;
		req.url = spec.path + route;
		req.headers = token ? { authorization: `Bearer ${token}` } : {};
		const res = {
			statusCode: 0,
			headers: {},
			setHeader(k, v) {
				this.headers[k.toLowerCase()] = v;
			},
			end(text) {
				this.raw = text;
			}
		};
		await spec.handler(req, res);
		return { status: res.statusCode, body: JSON.parse(res.raw || 'null') };
	}

	return { dataDir, specs, disposers, call, disposeAll: () => disposers.splice(0).forEach((fn) => fn()) };
}

test('健康检查：无 token 401，有 token 返回档位与目录', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());

	const bad = await h.call('GET', '/health', undefined, { token: '' });
	assert.equal(bad.status, 401);

	const ok = await h.call('GET', '/health');
	assert.equal(ok.status, 200);
	assert.equal(ok.body.ok, true);
	assert.equal(ok.body.style, 'normal');
	assert.equal(ok.body.dataDir, h.dataDir);
});

test('配置读写：改档位与侧栏开关会落盘，非法档位回落', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());

	const saved = await h.call('POST', '/config', { style: 'cold', sidebar: false, proactive: { avgIntervalMinutes: 45 } });
	assert.equal(saved.status, 200);
	assert.equal(saved.body.config.style, 'cold');
	assert.equal(saved.body.config.sidebar, false);
	assert.equal(saved.body.config.proactive.avgIntervalMinutes, 45);

	const again = await h.call('GET', '/config');
	assert.equal(again.body.config.style, 'cold');
	const onDisk = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'config.json'), 'utf8'));
	assert.equal(onDisk.style, 'cold');
	assert.equal(onDisk.sidebar, false);

	const fallback = await h.call('POST', '/config', { style: 'whatever' });
	assert.equal(fallback.body.config.style, 'cold', '非法档位不该覆盖当前档位');
});

test('追问判定：问句放行、收尾语闭嘴、追问到上限就停', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());
	await h.call('POST', '/config', { style: 'normal' });

	const ask = await h.call('POST', '/followup/decide', {
		channelId: 'private:1',
		replyText: '你明天几点起？',
		now: Date.parse('2026-12-11T15:00:00+08:00')
	});
	assert.equal(ask.body.decision.action, 'followup');
	assert.ok(ask.body.decision.delayMs > 0);

	const bye = await h.call('POST', '/followup/decide', {
		channelId: 'private:2',
		replyText: '行 那就这样 晚安',
		now: Date.parse('2026-12-11T15:00:00+08:00')
	});
	assert.equal(bye.body.decision.action, 'none');
	assert.ok(bye.body.decision.reasons.some((r) => r.includes('收尾')));

	// 同一轮沉默里连追两次后，第三次一定停（normal 上限 2）
	await h.call('POST', '/followup/decide', { channelId: 'private:3', replyText: '你明天几点起？', now: 1_800_000_000_000 });
	await h.call('POST', '/followup/decide', { channelId: 'private:3', replyText: '你明天几点起？', now: 1_800_000_000_000 });
	const third = await h.call('POST', '/followup/decide', { channelId: 'private:3', replyText: '你明天几点起？', now: 1_800_000_000_000 });
	assert.equal(third.body.decision.action, 'none');
});

test('高冷档位比普通档位更少追：同一句话不同结论', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());
	const now = Date.parse('2026-12-11T15:00:00+08:00');
	const line = '那你先忙吧';

	await h.call('POST', '/config', { style: 'normal' });
	const normal = await h.call('POST', '/followup/decide', { channelId: 'private:a', replyText: line, now });
	await h.call('POST', '/config', { style: 'cold' });
	const cold = await h.call('POST', '/followup/decide', { channelId: 'private:b', replyText: line, now });

	assert.equal(cold.body.decision.action, 'none');
	assert.ok(cold.body.decision.score <= normal.body.decision.score);
});

test('投递未确认：先续说（resume），不再追问', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());
	const now = Date.parse('2026-12-11T15:00:00+08:00');

	await h.call('POST', '/followup/decide', {
		channelId: 'private:9',
		sentences: ['那我不等你了'],
		delivered: false,
		now
	});
	const next = await h.call('POST', '/followup/decide', { channelId: 'private:9', replyText: '你还在吗？', now: now + 60_000 });
	assert.equal(next.body.decision.action, 'resume');

	const ack = await h.call('POST', '/delivery/ack', { channelId: 'private:9', index: 0, at: now + 90_000, close: true });
	assert.equal(ack.body.ok, true);
	const state = await h.call('GET', '/state?channelId=private:9');
	assert.equal(state.body.state.delivery?.closed, true);
});

test('主动节奏：间隔落在平均值的 50%~150%，概率为 0 时不醒', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());
	await h.call('POST', '/config', { proactive: { avgIntervalMinutes: 30, probability: 1, mode: 'fixed', sleep: [] } });

	let wakes = 0;
	for (let i = 0; i < 20; i += 1) {
		const r = await h.call('POST', '/proactive/plan', { channelId: 'private:plan', now: 1_800_000_000_000 + i * 1000 });
		assert.equal(r.body.plan.action, 'wake');
		wakes += 1;
		assert.ok(r.body.plan.delayMs >= 15 * 60_000 - 1, '不应小于 50%');
		assert.ok(r.body.plan.delayMs <= 45 * 60_000 + 1, '不应大于 150%');
	}
	assert.equal(wakes, 20);

	await h.call('POST', '/config', { proactive: { probability: 0 } });
	const never = await h.call('POST', '/proactive/plan', { channelId: 'private:plan', now: 1_800_000_000_000 });
	assert.equal(never.body.plan.action, 'skip');
});

test('soul.db 端点：迁移后可打标签、可重排、可列出', async (t) => {
	const soulFile = makeSoulDb([
		{ content: '他说过不喜欢被追问', importance: 3 },
		{ content: '一起看了烟花', importance: 2 }
	]);
	const h = boot({ soulFile });
	t.after(() => h.disposeAll());

	const stats = await h.call('GET', '/soul/stats');
	assert.equal(stats.status, 200);
	assert.equal(stats.body.total, 2);

	const list = await h.call('POST', '/soul/list', { limit: 10 });
	const first = list.body.memories[0];
	const tagged = await h.call('POST', '/soul/tag', { id: first.id, feeling: '当时有点委屈', meaning: '边界：别连环追问' });
	assert.equal(tagged.status, 200);
	assert.equal(tagged.body.memory.feeling, '当时有点委屈');

	const rerank = await h.call('POST', '/soul/rerank', {});
	assert.equal(rerank.status, 200);
	assert.ok(rerank.body.stats.total >= 2);

	const missing = await h.call('POST', '/soul/tag', { id: 9999, feeling: 'x' });
	assert.equal(missing.status, 404);
});

test('卸载后钩子消失，fish-soul 自动回到自己的逻辑', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());

	assert.equal(typeof globalThis.__fishExtra?.decideFollowUp, 'function');
	const decision = globalThis.__fishExtra.decideFollowUp({ replyText: '你明天几点起？', now: Date.parse('2026-12-11T15:00:00+08:00') });
	assert.equal(typeof decision.action, 'string');

	h.disposeAll();
	assert.equal(globalThis.__fishExtra, undefined);
});

test('路由前缀走 /api/plugins/fish-extra，卸载会注销', async (t) => {
	const h = boot({ soulFile: makeSoulDb() });
	t.after(() => h.disposeAll());
	assert.equal(h.specs.length, 1);
	assert.equal(h.specs[0].path, API);
	assert.equal(h.specs[0].kind, 'prefix');

	h.disposeAll();
	assert.equal(h.specs.length, 0);
});
