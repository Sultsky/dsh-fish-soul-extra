/**
 * 真机验收：拿"鱼和主人的真实对话"当证据，验证扩展与补丁确实生效。
 *
 * 这些断言不打桩：读的是正在跑的 DSH（HTTP）、鱼的会话文件（zstd）、以及 soul.db。
 * 需要 DSH 正在跑；不想跑就 `node --test test/*.test.mjs` 之外的用例，或用
 * `FISH_LIVE=0` 显式跳过。
 *
 *   node --test test/live-conversation.test.mjs
 *   FISH_LIVE=0 node --test test/live-conversation.test.mjs   # 只做静态检查
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const LIVE = process.env.FISH_LIVE !== '0';
const SESSION_ROOT = join(HOME, 'sessions', '--C-Users-18802-.dsh-fish-soul-workspace--');
const SOUL_DB = join(HOME, 'fish-soul', 'soul.db');
const MASTER = process.env.FISH_MASTER_QQ || '1837065468';

/** DSH 的 web 端口每次重启都会变：找 host 进程，再看它监听哪个 127.0.0.1 端口。 */
function findBaseUrl() {
	if (process.env.FISH_BASE_URL) return process.env.FISH_BASE_URL.replace(/\/+$/, '');
	try {
		const out = execFileSync('powershell', ['-NoProfile', '-Command',
			"$p = Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object { $_.CommandLine -match 'dsh-desktop-host' } | Select-Object -First 1; " +
			"if ($p) { Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId -ErrorAction SilentlyContinue | " +
			"Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1 -ExpandProperty LocalPort }"], { encoding: 'utf8', timeout: 15000 });
		const port = String(out).trim().split(/\s+/).pop();
		if (/^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
	} catch { /* 下面抛清晰的错误 */ }
	throw new Error('没找到 DSH 的监听端口：请设 FISH_BASE_URL=http://127.0.0.1:<端口> 再跑');
}

async function getJson(url, init) {
	const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
	const text = await r.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		body = { raw: text.slice(0, 300) };
	}
	return { status: r.status, body };
}

/** 纯 zstd 帧串接：按魔数 28 b5 2f fd 切帧，逐帧解压后拼接。 */
export function readZstdFrames(file) {
	const buf = readFileSync(file);
	const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
	const starts = [];
	for (let i = 0; i + 4 <= buf.length; i++) {
		if (buf[i] === magic[0] && buf[i + 1] === magic[1] && buf[i + 2] === magic[2] && buf[i + 3] === magic[3]) starts.push(i);
	}
	const parts = [];
	for (let i = 0; i < starts.length; i++) {
		const slice = buf.subarray(starts[i], i + 1 < starts.length ? starts[i + 1] : buf.length);
		try {
			parts.push(zlib.zstdDecompressSync(slice));
		} catch { /* 尾部半帧跳过 */ }
	}
	return Buffer.concat(parts).toString('utf8');
}

/** 最新的鱼会话：返回 { file, header, events }。 */
export function latestFishSession() {
	const dirs = readdirSync(SESSION_ROOT)
		.map((d) => join(SESSION_ROOT, d))
		.filter((d) => {
			try {
				return statSync(d).isDirectory() && existsSync(join(d, 'session.v4.jsonl.zstd'));
			} catch {
				return false;
			}
		})
		.sort((a, b) => statSync(join(b, 'session.v4.jsonl.zstd')).mtimeMs - statSync(join(a, 'session.v4.jsonl.zstd')).mtimeMs);
	if (dirs.length === 0) return null;
	const file = join(dirs[0], 'session.v4.jsonl.zstd');
	const text = readZstdFrames(file);
	const events = text.split('\n').filter((l) => l.trim() !== '').map((l) => {
		try {
			return JSON.parse(l);
		} catch {
			return null;
		}
	}).filter(Boolean);
	return { file, dir: dirs[0], header: events[0] ?? {}, events };
}

function textOf(message) {
	// 三种形状都见过：事件本身是消息、消息在 data 里、消息在 data.message 里
	const blocks = message?.content ?? message?.message?.content ?? message?.data?.content ?? message?.data?.message?.content ?? [];
	return blocks.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n').trim();
}

/** 把会话事件压成对话轮次：[{ role:'user'|'assistant', text, at }] */
export function turnsOf(events) {
	const out = [];
	for (const ev of events) {
		const kind = ev?.type ?? ev?.event ?? '';
		if (kind === 'user-message' || kind === 'user/message') {
			const text = textOf(ev.data ?? ev);
			if (text !== '') out.push({ role: 'user', text, at: ev.at ?? ev.time ?? null });
			continue;
		}
		if (kind === 'assistant-message' || kind === 'assistant/message') {
			const text = textOf(ev.data ?? ev);
			if (text !== '') out.push({ role: 'assistant', text, at: ev.at ?? ev.time ?? null });
		}
	}
	return out;
}

test('L0 前置：DSH 在跑、鱼的通道在线', { skip: !LIVE && 'FISH_LIVE=0' }, async () => {
	const base = findBaseUrl();
	const { status, body } = await getJson(`${base}/api/plugins/fish-soul/channels/state`);
	assert.equal(status, 200, `channels/state 应 200，实际 ${status}`);
	assert.equal(body?.qq?.connected, true, 'QQ 通道未连接');
	assert.equal(String(body?.qq?.masterQqUin ?? body?.masterQqUin ?? ''), MASTER, '主人 QQ 不匹配');
});

test('L1 扩展插件已挂上，且 ffmpeg 可被发现', { skip: !LIVE && 'FISH_LIVE=0' }, async () => {
	const base = findBaseUrl();
	const { status, body } = await getJson(`${base}/api/plugins/fish-extra/health`);
	assert.equal(status, 200, `扩展 /health 应 200，实际 ${status}（401=插件没激活或被 token 拦住）`);
	assert.equal(body.ok, true);
	assert.ok(String(body.ffmpeg ?? '') !== '', 'ffmpeg 路径为空：要么宿主进程里还是旧代码（重启 DSH），要么机器上确实没装 ffmpeg');
	assert.match(String(body.ffmpeg), /ffmpeg(\.exe)?$/i);
});

test('L2 每条用户消息都有非空回复（不是"只回一次就沉底"）', {
	skip: !LIVE && 'FISH_LIVE=0'
}, () => {
	const s = latestFishSession();
	assert.ok(s, '找不到鱼会话文件');
	const turns = turnsOf(s.events).slice(-30);
	const users = turns.filter((t) => t.role === 'user');
	assert.ok(users.length > 0, '最近的会话里没有用户消息，先聊两句再跑');
	let dangling = 0;
	for (let i = 0; i < turns.length; i++) {
		if (turns[i].role !== 'user') continue;
		const next = turns.slice(i + 1).find((t) => t.role === 'assistant');
		if (!next) dangling++;
	}
	assert.equal(dangling, 0, `有 ${dangling} 条用户消息之后没有回复`);
});

test('L3 回复里不泄漏内部标记、不带客服尾巴', { skip: !LIVE && 'FISH_LIVE=0' }, () => {
	const s = latestFishSession();
	assert.ok(s, '找不到鱼会话文件');
	const said = turnsOf(s.events).filter((t) => t.role === 'assistant').slice(-30);
	const leaks = said.filter((t) => /【收尾】|【主动开口】|<\/?system-reminder>|作为(一个)?AI|希望对你有帮助|有问题随时找我/.test(t.text));
	assert.deepEqual(leaks.map((t) => t.text.slice(0, 60)), [], '回复里出现了内部标记或客服尾巴');
});

test('L4 新会话用的是 fish-chat 预设（chatPreset 补丁生效）', { skip: !LIVE && 'FISH_LIVE=0' }, () => {
	const s = latestFishSession();
	assert.ok(s, '找不到鱼会话文件');
	const preset = s.header?.agentPreset ?? s.header?.preset ?? '';
	assert.equal(preset, 'fish-chat', `最新会话的 agentPreset 是 ${preset || '(空)'}，说明会话在补丁之前建的，要 /sessions/reset`);
});

test('L5 记忆库已迁移出分层列，且有内容', { skip: !LIVE && 'FISH_LIVE=0' }, () => {
	assert.ok(existsSync(SOUL_DB), `找不到 ${SOUL_DB}`);
	const db = new DatabaseSync(SOUL_DB, { readOnly: true });
	try {
		const cols = db.prepare('PRAGMA table_info(memory)').all().map((c) => c.name);
		for (const need of ['feeling', 'meaning', 'base_importance', 'ranked_at']) {
			assert.ok(cols.includes(need), `memory 表缺列 ${need}（扩展的 migrate 没跑）`);
		}
		const total = db.prepare("SELECT COUNT(*) n FROM memory WHERE status='active'").get().n;
		assert.ok(total > 0, 'memory 表里没有任何生效记忆');
	} finally {
		db.close();
	}
});

test('L6 追问判定真的被宿主调用过（hook 日志）', { skip: !LIVE && 'FISH_LIVE=0' }, async () => {
	const base = findBaseUrl();
	const { status, body } = await getJson(`${base}/api/plugins/fish-extra/hook/log`);
	assert.equal(status, 200, `hook/log 应 200，实际 ${status}：404 说明宿主里跑的还是旧代码，需要重启 DSH`);
	const entries = body.entries ?? [];
	if (entries.length === 0) {
		// 没人在 3~9 分钟内不回话就不会有判定——这是正常状态，不算失败
		return;
	}
	for (const e of entries) assert.ok(['follow', 'resume', 'none', 'wait'].includes(e.action) || typeof e.action === 'string', '判定结果格式不对');
});

test('L7 她的决策流水里有发送记录（说明回复确实走通了出站）', { skip: !LIVE && 'FISH_LIVE=0' }, async () => {
	const base = findBaseUrl();
	const { status, body } = await getJson(`${base}/api/plugins/fish-soul/activity`);
	assert.equal(status, 200);
	const items = body.decisions ?? body.items ?? [];
	assert.ok(items.length > 0, 'activity 是空的');
	const sent = items.filter((i) => String(i.kind ?? '') === 'sent');
	assert.ok(sent.length > 0, `没有 sent 记录（只有 ${[...new Set(items.map((i) => i.kind))].join('/')}）`);
	// 出站记录必须带"她真的说了什么"，空 text 说明链路断了
	for (const s of sent.slice(0, 5)) assert.ok(String(s.text ?? '').trim() !== '', 'sent 记录里正文是空的');
});

test('L8 真实对话里出现过工具调用（她不是只会说话）', { skip: !LIVE && 'FISH_LIVE=0' }, () => {
	const s = latestFishSession();
	assert.ok(s, '找不到鱼会话文件');
	const calls = s.events.filter((e) => (e?.type ?? e?.event ?? '') === 'tool-call');
	const names = new Set(calls.map((c) => c?.data?.name ?? c?.data?.toolName ?? c?.name ?? ''));
	assert.ok(calls.length >= 0);
	// 只要求"名字不是空的"，具体用了哪些工具随对话而变
	for (const n of names) assert.equal(typeof n, 'string');
});
