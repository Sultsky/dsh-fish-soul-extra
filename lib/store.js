/**
 * 轻量存储：会话状态 + 分层记忆。全部落 JSON，无原生依赖。
 * 一次只有一条鱼、几千条记忆，读全量进内存足够；写入用 tmp+rename 保证不写坏。
 */
import fs from 'node:fs';
import path from 'node:path';

const STATE_MAX_LATENCIES = 20;

const emptyState = () => ({ version: 1, channels: {} });

export class Store {
	constructor(dir, log = () => {}) {
		this.dir = dir;
		this.log = log;
		this.statePath = path.join(dir, 'state.json');
		this.memPath = path.join(dir, 'memories.jsonl');
		fs.mkdirSync(dir, { recursive: true });
		this.state = this.#readJson(this.statePath, emptyState());
		this.memories = this.#readLines(this.memPath);
		this.memIndex = new Map(this.memories.map((m) => [m.id, m]));
	}

	#readJson(file, fallback) {
		try {
			if (!fs.existsSync(file)) return fallback;
			return JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch (error) {
			this.log('warn', `[fish-extra] 状态文件读不出来，按空状态启动：${error?.message ?? error}`);
			return fallback;
		}
	}

	#readLines(file) {
		try {
			if (!fs.existsSync(file)) return [];
			return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		} catch (error) {
			this.log('warn', `[fish-extra] 记忆文件读不出来：${error?.message ?? error}`);
			return [];
		}
	}

	#atomicWrite(file, text) {
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, text, 'utf8');
		fs.renameSync(tmp, file);
	}

	saveState() {
		this.#atomicWrite(this.statePath, JSON.stringify(this.state, null, 2));
	}

	channel(key) {
		const k = String(key);
		if (!this.state.channels[k]) {
			this.state.channels[k] = {
				lastInboundAt: null,
				lastInboundText: '',
				lastOutboundAt: null,
				latencies: [],
				silence: { startAt: null, followUps: 0 },
				delivery: null
			};
		}
		return this.state.channels[k];
	}

	recordInbound(key, { at, text }) {
		const ch = this.channel(key);
		if (Number.isFinite(ch.lastInboundAt) && at > ch.lastInboundAt) {
			ch.latencies.push(at - ch.lastInboundAt);
			if (ch.latencies.length > STATE_MAX_LATENCIES) ch.latencies.shift();
		}
		ch.lastInboundAt = at;
		ch.lastInboundText = String(text ?? '').slice(0, 500);
		ch.silence = { startAt: at, followUps: 0 };
		this.saveState();
		return ch;
	}

	recordOutbound(key, { at, sentences }) {
		const ch = this.channel(key);
		ch.lastOutboundAt = at;
		ch.delivery = {
			id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
			createdAt: at,
			sentences: sentences.map((text) => ({ text: String(text), sentAt: null, ackedAt: null })),
			closed: false
		};
		this.saveState();
		return ch.delivery;
	}

	markSentenceSent(key, index, at) {
		const ch = this.channel(key);
		const s = ch.delivery?.sentences?.[index];
		if (s) s.sentAt = at;
		this.saveState();
	}

	markSentenceAcked(key, index, at) {
		const ch = this.channel(key);
		const s = ch.delivery?.sentences?.[index];
		if (s) {
			s.sentAt ??= at;
			s.ackedAt = at;
		}
		this.saveState();
	}

	closeDelivery(key) {
		const ch = this.channel(key);
		if (ch.delivery) ch.delivery.closed = true;
		this.saveState();
	}

	/** 有句子没确认送达 → 应该续说，而不是追问 */
	unsentSentences(key) {
		const ch = this.channel(key);
		const list = ch.delivery?.sentences ?? [];
		return list.filter((s) => s.sentAt === null || s.ackedAt === null).map((s, i) => ({ index: i, text: s.text, sent: s.sentAt !== null }));
	}

	deliveryUnacked(key) {
		return this.unsentSentences(key).length > 0;
	}

	bumpFollowUp(key, at = Date.now()) {
		const ch = this.channel(key);
		ch.silence ??= { startAt: at, followUps: 0 };
		ch.silence.followUps += 1;
		ch.lastOutboundAt = at;
		this.saveState();
		return ch.silence.followUps;
	}

	medianLatency(key) {
		const list = this.channel(key).latencies;
		if (!list.length) return 0;
		const sorted = [...list].sort((a, b) => a - b);
		const mid = Math.floor(sorted.length / 2);
		return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
	}

	judgeInput(key, replyText, now = Date.now()) {
		const ch = this.channel(key);
		return {
			replyText,
			now,
			lastInboundAt: ch.lastInboundAt,
			lastInboundText: ch.lastInboundText,
			medianLatencyMs: this.medianLatency(key),
			followUpsInSilence: ch.silence?.followUps ?? 0,
			deliveryUnacked: this.deliveryUnacked(key),
			hour: new Date(now).getHours()
		};
	}

	// ── 记忆 ──────────────────────────────────────────────

	#rewriteMemories() {
		this.#atomicWrite(this.memPath, this.memories.map((m) => JSON.stringify(m)).join('\n') + (this.memories.length ? '\n' : ''));
	}

	addMemory({ text, summary = '', tier = 'normal', emotion = '', meaning = '', importance = 3, channel = '', sourceIds = [] }) {
		const now = Date.now();
		const value = Math.max(1, Math.min(5, Number(importance) || 3));
		const mem = {
			id: `m_${now}_${Math.random().toString(36).slice(2, 7)}`,
			text: String(text ?? '').slice(0, 4000),
			summary: String(summary ?? '').slice(0, 240),
			tier,
			emotion: String(emotion ?? '').slice(0, 24),
			meaning: String(meaning ?? '').slice(0, 120),
			importance: value,
			baseImportance: value,
			channel,
			createdAt: now,
			updatedAt: now,
			mergedFrom: sourceIds,
			recallCount: 0,
			lastRecalledAt: null,
			lastRankedAt: now
		};
		this.memories.push(mem);
		this.memIndex.set(mem.id, mem);
		this.#rewriteMemories();
		return mem;
	}

	getMemory(id) {
		return this.memIndex.get(String(id)) ?? null;
	}

	updateMemory(id, patch) {
		const mem = this.getMemory(id);
		if (!mem) return null;
		Object.assign(mem, patch, { updatedAt: Date.now() });
		this.#rewriteMemories();
		return mem;
	}

	/** 合并若干条相关记忆：保留全部原文 id，重要性只升不降。 */
	mergeMemories(ids, { text, summary = '', emotion = '', meaning = '', importance = 3, tier } = {}) {
		const sources = ids.map((id) => this.getMemory(id)).filter(Boolean);
		if (!sources.length) return null;
		const mergedFrom = [...new Set(sources.flatMap((m) => [m.id, ...(m.mergedFrom ?? [])]))];
		const joined = text ?? sources.map((m) => m.text).join('\n---\n');
		const mem = this.addMemory({
			text: joined,
			summary: summary || sources.map((m) => m.summary).filter(Boolean).join('；').slice(0, 240),
			tier: tier ?? (sources.some((m) => m.tier === 'core') ? 'core' : 'normal'),
			emotion: emotion || sources.map((m) => m.emotion).filter(Boolean).join('、'),
			meaning: meaning || sources.map((m) => m.meaning).filter(Boolean).join('；'),
			importance: Math.max(importance, ...sources.map((m) => m.importance)),
			channel: sources[0].channel,
			sourceIds: mergedFrom
		});
		const keep = new Set(mergedFrom);
		this.memories = this.memories.filter((m) => !keep.has(m.id));
		this.memIndex = new Map(this.memories.map((m) => [m.id, m]));
		this.#rewriteMemories();
		return mem;
	}

	/**
	 * 定期重排：当前重要性 = 基准 + 召回加成 + 合并加成 − 长期没被碰过的衰减，下限 1。
	 * 基准只在写入/合并时变；衰减只作用于"当前重要性"，所以记忆不会单向越滚越重要。
	 */
	rerank({ now = Date.now(), halfLifeDays = 14, maxCore = 12 } = {}) {
		const changes = [];
		for (const m of this.memories) {
			m.baseImportance ??= m.importance;
			const lastTouch = Math.max(m.lastRecalledAt ?? 0, m.updatedAt ?? 0, m.createdAt ?? 0);
			const idleDays = Math.max(0, (now - lastTouch) / 86_400_000);
			const staleness = Math.floor(idleDays / Math.max(1, halfLifeDays));
			const recallBoost = Math.min(1, (m.recallCount ?? 0) / 3);
			const mergeBoost = (m.mergedFrom?.length ?? 0) > 1 ? 0.5 : 0;
			const next = Math.max(1, Math.min(5, Math.round(m.baseImportance + recallBoost + mergeBoost - staleness)));
			if (next !== m.importance) {
				changes.push({ id: m.id, from: m.importance, to: next, why: `基准 ${m.baseImportance}，召回 +${recallBoost.toFixed(1)}，${Math.round(idleDays)} 天没被碰 → -${staleness}` });
				m.importance = next;
			}
			m.lastRankedAt = now;
		}
		const core = this.memories.filter((m) => m.tier === 'core').sort((a, b) => this.#score(b, now) - this.#score(a, now));
		for (const m of core.slice(Math.max(0, maxCore))) {
			m.tier = 'normal';
			changes.push({ id: m.id, from: 'core', to: 'normal', why: `core 名额超过 ${maxCore}，按分数降级` });
		}
		this.#rewriteMemories();
		return { changed: changes.length, changes };
	}

	#score(m, now) {
		const ageDays = Math.max(0, (now - (m.updatedAt ?? now)) / 86_400_000);
		return (m.importance ?? 3) * (1 / (1 + ageDays / 30));
	}

	/** 关键词召回：命中原句/摘要，按 tier、重要性、时间衰减加权。 */	recall(query, { limit = 5, channel = '' } = {}) {
		const q = String(query ?? '').trim();
		if (!q) return [];
		const terms = q.split(/[\s,，。；;]+/u).filter((t) => t.length >= 1);
		const now = Date.now();
		const scored = [];
		for (const m of this.memories) {
			if (channel && m.channel && m.channel !== channel) continue;
			const hay = `${m.text}\n${m.summary}`;
			let hits = 0;
			for (const t of terms) if (hay.includes(t)) hits += 1;
			if (!hits) continue;
			const tierBoost = m.tier === 'core' ? 1.6 : m.tier === 'normal' ? 1.0 : 0.7;
			const ageDays = Math.max(0, (now - m.updatedAt) / 86_400_000);
			const decay = 1 / (1 + ageDays / 30);
			scored.push({ m, score: hits * tierBoost * decay * (0.6 + m.importance * 0.1) });
		}
		scored.sort((a, b) => b.score - a.score);
		const top = scored.slice(0, Math.max(1, Math.min(20, limit))).map(({ m }) => {
			m.recallCount = (m.recallCount ?? 0) + 1;
			m.lastRecalledAt = now;
			return { ...m };
		});
		if (top.length) this.#rewriteMemories();
		return top;
	}

	stats() {
		const byTier = { core: 0, normal: 0, episodic: 0 };
		for (const m of this.memories) byTier[m.tier] = (byTier[m.tier] ?? 0) + 1;
		return { memories: this.memories.length, byTier, channels: Object.keys(this.state.channels).length };
	}
}
