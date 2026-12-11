import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SoulDb } from '../lib/soul-db.js';

const DAY = 86_400_000;

/** 用真实 soul.db 的 memory 表结构造一个最小库 */
function makeDb(rows = []) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-soul-'));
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
	const ins = db.prepare("insert into memory (owner_id, channel, kind, content, importance, created_at, updated_at, recall_count, last_recalled_at, importance_locked) values (?,?,?,?,?,?,?,?,?,?)");
	for (const r of rows) {
		ins.run(r.ownerId ?? 'user:master', 'qq', r.kind ?? 'fact', r.content, r.importance ?? 3, r.createdAt ?? 0, r.updatedAt ?? r.createdAt ?? 0, r.recallCount ?? 0, r.lastRecalledAt ?? null, r.locked ?? 0);
	}
	db.close();
	return { dir, file };
}

test('迁移是幂等的，并回填 base_importance', () => {
	const { dir, file } = makeDb([{ content: '他喜欢下雨天', importance: 4, createdAt: 1000, updatedAt: 1000 }]);
	const s = new SoulDb(file).open();
	const first = s.migrate();
	assert.equal(first.migrated, true);
	assert.deepEqual(new Set(first.added), new Set(['feeling', 'meaning', 'base_importance', 'ranked_at']));
	const second = s.migrate();
	assert.equal(second.migrated, false);
	const row = s.db.prepare('select base_importance, feeling, meaning from memory where id = 1').get();
	assert.equal(row.base_importance, 4);
	assert.equal(row.feeling, '');
	s.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

test('三星以上也会随时间降级', () => {
	const now = 100 * DAY;
	const { dir, file } = makeDb([{ content: '他答应过会回来', importance: 3, createdAt: 0, updatedAt: 0 }]);
	const s = new SoulDb(file).open();
	s.migrate();
	// 90 天后：基准 3，无召回，未碰 90 天 → 降到 1
	s.rerank({ now, halfLifeDays: 30 });
	assert.equal(s.db.prepare('select importance from memory where id=1').get().importance, 1);
	s.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

test('被反复召回的不会掉', () => {
	const now = 30 * DAY;
	const { dir, file } = makeDb([
		{ content: '常被想起的事', importance: 3, createdAt: 0, updatedAt: 0, recallCount: 5 },
		{ content: '没人提的事', importance: 3, createdAt: 0, updatedAt: 0 }
	]);
	const s = new SoulDb(file).open();
	s.migrate();
	s.rerank({ now, halfLifeDays: 30 });
	const a = s.db.prepare('select importance from memory where id=1').get().importance;
	const b = s.db.prepare('select importance from memory where id=2').get().importance;
	assert.ok(a >= b, `常被想起的应不低于无人提及的：${a} vs ${b}`);
	s.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

test('锁定的记忆不动', () => {
	const { dir, file } = makeDb([{ content: '我锁住的', importance: 5, createdAt: 0, updatedAt: 0, locked: 1 }]);
	const s = new SoulDb(file).open();
	s.migrate();
	s.rerank({ now: 3650 * DAY, halfLifeDays: 30 });
	assert.equal(s.db.prepare('select importance from memory where id=1').get().importance, 5);
	s.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

test('core 超过配额按分数降级', () => {
	const { dir, file } = makeDb([
		{ content: 'A', importance: 5, createdAt: 0, updatedAt: 0, recallCount: 5 },
		{ content: 'B', importance: 5, createdAt: 0, updatedAt: 0 },
		{ content: 'C', importance: 4, createdAt: 0, updatedAt: 0 }
	]);
	const s = new SoulDb(file).open();
	s.migrate();
	s.rerank({ now: DAY, halfLifeDays: 30, maxCore: 1 });
	const core = s.db.prepare('select count(*) c from memory where importance>=4').get().c;
	assert.equal(core, 1);
	s.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

test('打情绪/意义标签', () => {
	const { dir, file } = makeDb([{ content: '他受伤了', importance: 4, createdAt: 0, updatedAt: 0 }]);
	const s = new SoulDb(file).open();
	s.migrate();
	const out = s.tag(1, { feeling: '后怕', meaning: '这件事我要记很久' });
	assert.equal(out.feeling, '后怕');
	assert.equal(s.list()[0].meaning, '这件事我要记很久');
	s.close();
	fs.rmSync(dir, { recursive: true, force: true });
});
