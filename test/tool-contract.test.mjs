import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../lib/index.js';

/**
 * 宿主的真实约束（`dsh-tools/lib/types/index.js` 的 ToolsService.register）：
 * 没有 output { schema, render } 就直接抛错，整条插件挂载失败、路由与页面全都不出现。
 * 假的 ctx 以前没实现 tools，所以这条约束在测试里从没被触发过 —— 它就是线上那次
 * "fiber phase = failed / tool fish_tools must declare output" 的原因。
 */
function assertHostRule(def) {
	const output = def.output;
	assert.ok(output !== undefined && typeof output === 'object', `tool "${def.name}" 必须声明 output`);
	assert.equal(typeof output.render, 'function', `tool "${def.name}" 的 output.render 必须是函数`);
	assert.equal(typeof output.schema, 'object', `tool "${def.name}" 的 output.schema 必须是对象`);
	assert.ok(!def.output.presentationMeta || typeof def.output.presentationMeta === 'function');
	assert.ok(!def.parameters || typeof def.parameters === 'object');
}

function boot() {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-tools-'));
	const dbFile = path.join(dataDir, 'soul.db');
	const db = new DatabaseSync(dbFile);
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
	db.close();

	const tools = [];
	const disposers = [];
	const ctx = {
		webServer: { register: () => () => {} },
		tools: {
			register(def, options = {}) {
				assertHostRule(def);
				assert.ok(!tools.some((t) => t.name === def.name), `重复注册 ${def.name}`);
				tools.push({ ...def, when: options.when });
				return () => {};
			}
		},
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === 'function') disposers.push(dispose);
			return dispose;
		}
	};
	apply(ctx, { dataDir, apiToken: 'x', soulDbPath: dbFile, style: 'normal' });
	return { tools, disposeAll: () => disposers.splice(0).forEach((f) => f()) };
}

test('注册的工具全部满足宿主的 output 契约', (t) => {
	const h = boot();
	t.after(() => h.disposeAll());
	assert.equal(h.tools.length, 2, '应注册 fish_tools 与 kb_search');
	assert.deepEqual(h.tools.map((x) => x.name).sort(), ['fish_tools', 'kb_search']);
});

test('fish_tools 常驻、kb_search 按门控放行', (t) => {
	const h = boot();
	t.after(() => h.disposeAll());
	const fishTools = h.tools.find((x) => x.name === 'fish_tools');
	const kbSearch = h.tools.find((x) => x.name === 'kb_search');
	assert.equal(fishTools.when, undefined, 'fish_tools 不能挂 when，否则鱼连开关都调不到');
	assert.equal(typeof kbSearch.when, 'function', 'kb_search 必须按 when 收放');
	assert.equal(kbSearch.when(), false, '默认关着，描述不进上下文');
});

test('render 产出宿主认的 text 片段', (t) => {
	const h = boot();
	t.after(() => h.disposeAll());
	for (const def of h.tools) {
		const parts = def.output.render({}, '结果');
		assert.ok(Array.isArray(parts) && parts.length === 1);
		assert.equal(parts[0].type, 'text');
		assert.equal(parts[0].text, '结果');
		assert.equal(def.output.render({}, undefined)[0].text, '');
	}
});

test('fish_tools 的 status 动作可执行', async (t) => {
	const h = boot();
	t.after(() => h.disposeAll());
	const def = h.tools.find((x) => x.name === 'fish_tools');
	const out = await def.execute({ action: 'status' });
	const state = JSON.parse(out);
	assert.equal(state.groups.kb, false);
	assert.equal(state.groups.tools, false);
	const opened = JSON.parse(await def.execute({ action: 'enable', group: 'kb' }));
	assert.equal(opened.groups.kb, true);
	assert.equal(h.tools.find((x) => x.name === 'kb_search').when(), true);
});
