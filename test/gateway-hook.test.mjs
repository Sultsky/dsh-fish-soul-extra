/**
 * 真机联调：拿「装好的 dsh-fish-soul」（含追问链补丁）当被测对象，
 * 确认它到点追问前确实来问本插件，且插件说"别追"时它真的不发。
 * 找不到 fish-soul 就跳过（本文件只做证据，不让 CI 挂）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from '../lib/index.js';

const FS_DIR = process.env.FISH_SOUL_DIR
	|| path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-fish-soul');
const HAS_FS = fs.existsSync(path.join(FS_DIR, 'lib', 'gateway.js'));
const skip = HAS_FS ? false : `未找到 dsh-fish-soul（${FS_DIR}）`;

function bootPlugin(style) {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-extra-gw-'));
	const disposers = [];
	apply({
		webServer: { register: () => () => {} },
		effect(fn) {
			const d = fn();
			if (typeof d === 'function') disposers.push(d);
		}
	}, { dataDir, style, apiToken: '' });
	return () => disposers.splice(0).forEach((fn) => fn());
}

async function loadGateway() {
	const mod = await import(pathToFileURL(path.join(FS_DIR, 'lib', 'gateway.js')).href);
	return mod.ChatGateway;
}

function fakeGateway(ChatGateway, { onFire }) {
	const g = Object.create(ChatGateway.prototype);
	Object.assign(g, {
		stopped: false,
		followTimers: new Map(),
		followState: new Map(),
		random: () => 0,
		isPaused: () => false,
		followUpCfg: () => ({ enabled: true, minSeconds: 0, maxSeconds: 0, maxChain: 3 }),
		triggerProactive: async (ch, reason) => onFire(ch, reason),
		note: (kind, payload) => g.notes.push({ kind, payload }),
		log: () => {},
		notes: []
	});
	return g;
}

const NOW = Date.now();
const state = (replyText) => ({ lastIn: NOW - 600_000, lastOut: NOW - 300_000, chain: 0, lastReplyText: replyText });

test('高冷档位 + 自己刚说完收尾话 → 补丁来问插件，插件说不追，就真的不发', { skip }, async (t) => {
	const dispose = bootPlugin('cold');
	t.after(dispose);
	const ChatGateway = await loadGateway();
	const fired = [];
	const g = fakeGateway(ChatGateway, { onFire: (ch, reason) => fired.push(reason) });
	g.followState.set('private:1001', state('行 那先这样 晚安'));

	await g.fireFollowUp('private:1001');

	assert.deepEqual(fired, [], '高冷档位不该追');
	assert.equal(g.notes.length, 1);
	assert.match(g.notes[0].payload.reason, /扩展插件判定不追/);
	assert.equal(g.followState.get('private:1001').chain, 0, '被拦下时不该消耗追问次数');
});

test('同一个开头改了档位就放行：证明判定真的读插件配置', { skip }, async (t) => {
	const dispose = bootPlugin('clingy');
	t.after(dispose);
	const ChatGateway = await loadGateway();
	const fired = [];
	const g = fakeGateway(ChatGateway, { onFire: (ch, reason) => fired.push(reason) });
	g.followState.set('private:1002', state('你明天几点起？'));

	await g.fireFollowUp('private:1002');

	assert.equal(fired.length, 1, '黏人档位 + 问句应该追');
	assert.match(fired[0], /追一句/);
	assert.equal(g.followState.get('private:1002').chain, 1, '放行后要记账');
});

test('插件没装（没有全局钩子）→ fish-soul 回到自己的老行为，不会哑火', { skip }, async (t) => {
	delete globalThis.__fishExtra;
	const ChatGateway = await loadGateway();
	const fired = [];
	const g = fakeGateway(ChatGateway, { onFire: (ch, reason) => fired.push(reason) });
	g.followState.set('private:1003', state('行 那先这样 晚安'));

	await g.fireFollowUp('private:1003');

	assert.equal(fired.length, 1, '没有插件时必须照旧追问');
	assert.equal(g.notes.length, 1);
	assert.match(g.notes[0].payload.reason, /追问链/);
});
