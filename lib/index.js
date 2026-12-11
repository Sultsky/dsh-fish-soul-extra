/**
 * dsh-fish-extra —— 给 dsh-fish-soul 挂的三件"外挂"，可整体卸载：
 *   1) 追问判定（judge）：比"每条回复都追"更克制，按人设/收尾/用户习惯决定要不要再开口
 *   2) 主动节奏（pacer）：随机 50%~150% 间隔 + 概率门 + 自适应权重，取代固定 tick
 *   3) 分层记忆（store）：情绪标签 + 意义标签 + 重要度分层 + 相关事件合并
 *
 * 与 fish-soul 的耦合只有一处：它调用 HTTP 拿判定结果；拿不到就退回自己原来的行为。
 * 所以本插件随时可以停用/卸载，fish-soul 不会因此坏掉。
 */
import fs from 'node:fs';
import { SoulDb, defaultDbPath } from './soul-db.js';
import { decideFollowUp, STYLE_PROFILES } from './judge.js';
import { planNextWake } from './pacer.js';
import { Store } from './store.js';
import { createToolGate } from './toolgate.js';
import { createKb } from './kb.js';
import { ensureFfmpegPath } from './ffmpeg.js';

export const name = 'fish-extra';
// 数组形式是宿主认的那一种（对象形式 required/optional 在这个版本不被识别 → 整条插件不激活）
export const inject = ['webServer', 'tools'];

const API = '/api/plugins/fish-extra';

function json(res, status, body) {
	res.statusCode = status;
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.end(JSON.stringify(body));
}

function readBody(req, limit = 64 * 1024) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on('data', (c) => {
			size += c.length;
			if (size > limit) {
				reject(new Error('body too large'));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('end', () => {
			if (!chunks.length) return resolve({});
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch (error) {
				reject(error);
			}
		});
		req.on('error', reject);
	});
}

export function apply(ctx, config = {}) {
	const log = (level, msg) => {
		const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
		fn(msg);
	};
	const dataDir = config.dataDir || resolveDefaultDir();
	const settingsPath = `${dataDir}/config.json`;
	const readSettings = () => {
		try {
			return fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
		} catch {
			return {};
		}
	};
	let settings = { ...config, ...readSettings() };
	const saveSettings = (patch) => {
		settings = { ...settings, ...patch };
		fs.writeFileSync(`${settingsPath}.tmp`, JSON.stringify(settings, null, 2), 'utf8');
		fs.renameSync(`${settingsPath}.tmp`, settingsPath);
		return settings;
	};
	const styleOf = (override) => (STYLE_PROFILES[override] ? override : STYLE_PROFILES[settings.style] ? settings.style : 'normal');
	const proactiveOf = () => settings.proactive ?? {};
	const rankingOf = () => settings.ranking ?? {};
	const style = styleOf();
	const store = new Store(dataDir, log);
	const soulDb = () => new SoulDb(settings.soulDbPath || defaultDbPath(), log).open();
	const gate = createToolGate({ initial: settings.gate ?? {}, log });
	const kb = createKb({
		dir: settings.kb?.dir ?? '',
		indexPath: settings.kb?.indexPath || `${dataDir}/kb-index.json`,
		embed: { enabled: true, ...(settings.kb?.embedding ?? {}) },
		log
	});
	kb.load();

	// 宿主的抽帧只查环境变量/PATH/winget/剪映旧布局，剪映新版多一层 Apps 就找不到。
	// 这里只读探测并把命中的路径写进进程环境，宿主下一次 resolveFfmpeg() 就能用上。
	const ffmpeg = ensureFfmpegPath({
		configured: [settings.ffmpegPath, ...(Array.isArray(settings.ffmpegCandidates) ? settings.ffmpegCandidates : [])].filter(Boolean),
		extraRoots: Array.isArray(settings.ffmpegSearchRoots) ? settings.ffmpegSearchRoots : [],
		log
	});

	// fish-soul 每次要判断"追不追"都会经过 globalThis 钩子，把调用记下来便于实测核对。
	const hookLog = [];
	const noteHook = (entry) => {
		hookLog.push({ at: Date.now(), ...entry });
		if (hookLog.length > 50) hookLog.splice(0, hookLog.length - 50);
	};

	function resolveDefaultDir() {
		const home = process.env.DSH_HOME || process.env.USERPROFILE || process.env.HOME || '.';
		return `${home}/.dsh/fish-extra`;
	}

	const guard = (req) => {
		if (!config.apiToken) return true;
		const auth = req.headers?.authorization ?? '';
		return auth === `Bearer ${config.apiToken}`;
	};

	// fish-soul 的追问链会先问这里一句：装了我、我就接管判定；没装就没人读这个全局量。
	globalThis.__fishExtra = {
		version: '0.3.0',
		decideFollowUp: (input) => {
			const verdict = decideFollowUp({ style: settings.style ?? 'normal', hour: new Date(input?.now ?? Date.now()).getHours(), ...input });
			noteHook({ kind: 'followup', action: verdict?.action ?? '', score: verdict?.score ?? null, reasons: verdict?.reasons ?? [] });
			return verdict;
		},
		planNextWake: (input) => planNextWake({ ...input, style: settings.style ?? 'normal' }),
		// 工具门控：fish-soul 每收到一条私聊就扫一遍关键词，用完一轮再收回
		scanTools: (text) => gate.scan(text),
		settleTools: () => gate.settle(),
		isToolOn: (group) => gate.isOn(group)
	};
	ctx.effect(() => () => {
		if (globalThis.__fishExtra?.version === '0.2.0') delete globalThis.__fishExtra;
	}, 'dsh-fish-soul-extra: hook');

	// 门控工具本身：一直可用（否则关着就再也打不开了）
	if (ctx.tools?.register) {
		ctx.effect(() => ctx.tools.register(gate.toolDefinition()), 'dsh-fish-soul-extra: fish_tools');
		ctx.effect(() => ctx.tools.register(kb.toolDefinition(), { when: () => gate.isOn('kb') }), 'dsh-fish-soul-extra: kb_search');
	}

	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: API,
		handler: async (req, res) => {
			const url = new URL(req.url ?? '/', 'http://127.0.0.1');
			const route = url.pathname.slice(API.length) || '/';
			try {
				if (!guard(req)) return json(res, 401, { ok: false, error: 'bad token' });

				if (req.method === 'GET' && route === '/health') {
					return json(res, 200, { ok: true, style, dataDir, ffmpeg: ffmpeg.path, ffmpegSource: ffmpeg.source, hookCalls: hookLog.length, ...store.stats() });
				}

				if (req.method === 'GET' && route === '/hook/log') {
					return json(res, 200, { ok: true, entries: hookLog.slice(-20).reverse(), ffmpeg: ffmpeg.path });
				}

				if (req.method === 'POST' && route === '/followup/decide') {
					const body = await readBody(req);
					const key = String(body.channelId ?? '');
					if (!key) return json(res, 400, { ok: false, error: 'channelId required' });
					const now = Number(body.now ?? Date.now());
					if (body.inbound === true) store.recordInbound(key, { at: now, text: body.text ?? '' });
					if (Array.isArray(body.sentences) && body.sentences.length) {
						store.recordOutbound(key, { at: now, sentences: body.sentences });
						// 调用方默认这些句子已经发成功；投递失败的走 /delivery/fail 再标回未送达
						if (body.delivered !== false) {
							body.sentences.forEach((_, i) => store.markSentenceAcked(key, i, now));
						}
					}
					const input = {
						...store.judgeInput(key, body.replyText ?? '', now),
						style: styleOf(body.style)
					};
					const off = (settings.followup ?? {}).enabled === false;
					const decision = off
						? { action: 'none', delayMs: 0, maxChain: 0, score: 0, reasons: ['追问判定已在设置里关闭'] }
						: decideFollowUp(input);
					if (decision.action === 'followup') store.bumpFollowUp(key, now);
					return json(res, 200, { ok: true, decision, input });
				}

				if (req.method === 'POST' && route === '/delivery/ack') {
					const body = await readBody(req);
					const key = String(body.channelId ?? '');
					store.markSentenceAcked(key, Number(body.index ?? 0), Number(body.at ?? Date.now()));
					if (body.close === true) store.closeDelivery(key);
					return json(res, 200, { ok: true });
				}

				if (req.method === 'POST' && route === '/proactive/plan') {
					const body = await readBody(req);
					const key = String(body.channelId ?? '');
					const ch = store.channel(key);
					const last = Math.max(ch.lastInboundAt ?? 0, ch.lastOutboundAt ?? 0) || null;
					const plan = planNextWake({
						now: Number(body.now ?? Date.now()),
						lastInteractionAt: last,
						avgIntervalMinutes: proactiveOf().avgIntervalMinutes ?? 30,
						mode: proactiveOf().mode ?? 'adaptive',
						probability: proactiveOf().probability ?? 0.2,
						recentMinutes: proactiveOf().recentMinutes,
						recentMultiplier: proactiveOf().recentMultiplier,
						distantMinutes: proactiveOf().distantMinutes,
						distantMultiplier: proactiveOf().distantMultiplier,
						sleep: proactiveOf().sleep,
						allowDuringSleep: proactiveOf().allowDuringSleep
					});
					return json(res, 200, { ok: true, plan });
				}

				if (req.method === 'POST' && route === '/memory/add') {
					const body = await readBody(req);
					const mem = store.addMemory(body);
					return json(res, 200, { ok: true, memory: mem });
				}

				if (req.method === 'POST' && route === '/memory/recall') {
					const body = await readBody(req);
					const list = (settings.memory ?? {}).enabled === false
						? []
						: store.recall(body.query ?? '', { limit: body.limit ?? 5, channel: body.channelId ?? '' });
					return json(res, 200, { ok: true, memories: list });
				}

				if (req.method === 'POST' && route === '/memory/merge') {
					const body = await readBody(req);
					const mem = store.mergeMemories(body.ids ?? [], body);
					return json(res, mem ? 200 : 404, mem ? { ok: true, memory: mem } : { ok: false, error: 'no such memory' });
				}

				if (req.method === 'POST' && route === '/memory/rerank') {
					const body = await readBody(req);
					const result = store.rerank({
						now: Number(body.now ?? Date.now()),
						halfLifeDays: Number(body.halfLifeDays ?? rankingOf().halfLifeDays ?? 14),
						maxCore: Number(body.maxCore ?? rankingOf().maxCore ?? 12)
					});
					return json(res, 200, { ok: true, ...result });
				}

				if (req.method === 'GET' && route === '/config') {
					return json(res, 200, { ok: true, config: settings });
				}

				if (req.method === 'POST' && route === '/config') {
					const body = await readBody(req);
					const patch = {};
					if (body.style !== undefined) patch.style = styleOf(body.style);
					if (body.sidebar !== undefined) patch.sidebar = body.sidebar === true;
					if (body.enabled !== undefined) patch.enabled = body.enabled === true;
					if (body.proactive && typeof body.proactive === 'object') {
						patch.proactive = { ...proactiveOf() };
						for (const key of ['avgIntervalMinutes', 'probability', 'recentMinutes', 'recentMultiplier', 'distantMinutes', 'distantMultiplier']) {
							if (body.proactive[key] !== undefined) patch.proactive[key] = Number(body.proactive[key]);
						}
						if (body.proactive.mode === 'fixed' || body.proactive.mode === 'adaptive') patch.proactive.mode = body.proactive.mode;
						if (body.proactive.sleep !== undefined) patch.proactive.sleep = body.proactive.sleep;
						if (body.proactive.allowDuringSleep !== undefined) patch.proactive.allowDuringSleep = body.proactive.allowDuringSleep === true;
					}
					if (body.ranking && typeof body.ranking === 'object') {
						patch.ranking = { ...rankingOf() };
						for (const key of ['halfLifeDays', 'maxCore', 'everyHours']) {
							if (body.ranking[key] !== undefined) patch.ranking[key] = Number(body.ranking[key]);
						}
					}
					if (body.gate && typeof body.gate === 'object') {
						patch.gate = { ...(settings.gate ?? {}) };
						if (body.gate.autoRelease !== undefined) {
							patch.gate.autoRelease = body.gate.autoRelease === true;
							gate.state.autoRelease = patch.gate.autoRelease;
						}
						if (Array.isArray(body.gate.keywords)) {
							patch.gate.keywords = body.gate.keywords;
							gate.state.keywords = { ...gate.DEFAULT_KEYWORDS, ...Object.fromEntries(body.gate.keywords.map((k) => [k.group, k.words])) };
						}
					}
					if (body.kb && typeof body.kb === 'object') {
						patch.kb = { ...(settings.kb ?? {}), ...body.kb };
					}
					return json(res, 200, { ok: true, config: saveSettings(patch) });
				}

				if (req.method === 'GET' && route === '/soul/stats') {
					const s = soulDb();
					s.migrate();
					const out = s.stats();
					s.close();
					return json(res, 200, { ok: true, ...out, db: s.file });
				}

				if (req.method === 'POST' && route === '/soul/rerank') {
					const body = await readBody(req);
					const s = soulDb();
					s.migrate();
					const result = s.rerank({
						now: Number(body.now ?? Date.now()),
						halfLifeDays: Number(body.halfLifeDays ?? rankingOf().halfLifeDays ?? 30),
						maxCore: Number(body.maxCore ?? rankingOf().maxCore ?? 24)
					});
					const stats = s.stats();
					s.close();
					return json(res, 200, { ok: true, ...result, stats });
				}

				if (req.method === 'POST' && route === '/soul/list') {
					const body = await readBody(req);
					const s = soulDb();
					s.migrate();
					const rows = s.list({ limit: Number(body.limit ?? 30), minImportance: Number(body.minImportance ?? 1) });
					s.close();
					return json(res, 200, { ok: true, memories: rows });
				}

				if (req.method === 'POST' && route === '/soul/tag') {
					const body = await readBody(req);
					if (!body.id) return json(res, 400, { ok: false, error: 'id required' });
					const s = soulDb();
					s.migrate();
					const out = s.tag(Number(body.id), { feeling: body.feeling ?? '', meaning: body.meaning ?? '' });
					s.close();
					return json(res, out ? 200 : 404, out ? { ok: true, memory: out } : { ok: false, error: 'no such memory' });
				}

				if (req.method === 'GET' && route === '/tools/state') {
					return json(res, 200, { ok: true, gate: gate.describe() });
				}

				if (req.method === 'POST' && route === '/tools/set') {
					const body = await readBody(req);
					const on = body.enabled === true;
					const group = String(body.group ?? '').trim();
					try {
						const next = group ? gate.setGroup(group, on, 'http') : gate.setEnabled(on, 'http');
						saveSettings({ gate: { ...(settings.gate ?? {}), enabled: next.enabled, groups: next.groups } });
						return json(res, 200, { ok: true, gate: next });
					} catch (error) {
						return json(res, 400, { ok: false, error: String(error?.message ?? error) });
					}
				}

				if (req.method === 'GET' && route === '/kb/stats') {
					return json(res, 200, { ok: true, ...kb.stats(), config: settings.kb ?? {} });
				}

				if (req.method === 'POST' && route === '/kb/index') {
					const body = await readBody(req);
					if (body.dir !== undefined) saveSettings({ kb: { ...(settings.kb ?? {}), dir: String(body.dir) } });
					if (body.embedding && typeof body.embedding === 'object') {
						saveSettings({ kb: { ...(settings.kb ?? {}), embedding: { ...(settings.kb?.embedding ?? {}), ...body.embedding } } });
					}
					const stats = await kb.index();
					return json(res, 200, { ok: true, ...stats });
				}

				if (req.method === 'POST' && route === '/kb/search') {
					const body = await readBody(req);
					const rows = await kb.search(String(body.query ?? ''), { limit: Number(body.limit ?? 4) });
					return json(res, 200, { ok: true, rows });
				}

				if (req.method === 'GET' && route === '/state') {
					const key = url.searchParams.get('channelId') ?? '';
					return json(res, 200, { ok: true, state: store.channel(key), stats: store.stats() });
				}

				return json(res, 404, { ok: false, error: 'not found' });
			} catch (error) {
				return json(res, 500, { ok: false, error: String(error?.message ?? error) });
			}
		}
	}), 'dsh-fish-soul-extra: api');

	log('info', `[fish-extra] 已挂 ${API}（style=${style}，dataDir=${dataDir}）`);

	// 定期重排：让"当前重要性"能降下来，避免 core 越攒越多
	const everyHours = Math.max(1, Number(rankingOf().everyHours ?? 6));
	store.rerank({ halfLifeDays: Number(rankingOf().halfLifeDays ?? 14), maxCore: Number(rankingOf().maxCore ?? 12) });
	const timer = setInterval(() => {
		try {
			const result = store.rerank({
				halfLifeDays: Number(rankingOf().halfLifeDays ?? 14),
				maxCore: Number(rankingOf().maxCore ?? 12)
			});
			if (result.changed) log('info', `[fish-extra] 记忆重排：${result.changed} 条调整`);
		} catch (error) {
			log('warn', `[fish-extra] 记忆重排失败：${String(error?.message ?? error)}`);
		}
	}, everyHours * 3600_000);
	timer.unref?.();
	ctx.effect(() => () => clearInterval(timer), 'dsh-fish-soul-extra: rerank timer');
}

export { decideFollowUp, planNextWake, STYLE_PROFILES };
export { Store } from './store.js';
