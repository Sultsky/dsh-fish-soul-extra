/**
 * 可选知识库（RAG）：把一个目录里的 md/txt 切块建索引，鱼需要时按关键词+向量检索。
 *
 * 刻意做小：不引第三方依赖、不建服务、索引就是一个 JSON 文件。
 * 向量是"有就用、没有也能跑"——没配 embedding 时纯 BM25，检索质量差一点但不会坏。
 */
import fs from 'node:fs';
import path from 'node:path';
import { TEXT_OUTPUT } from './tool-output.js';

const CHUNK = 600;
const OVERLAP = 80;
const MAX_FILES = 2000;

export function tokenize(text) {
	const out = [];
	const lowered = String(text ?? '').toLowerCase();
	for (const m of lowered.matchAll(/[a-z0-9_]+/g)) out.push(m[0]);
	for (const m of lowered.matchAll(/[\u4e00-\u9fff]+/g)) {
		const s = m[0];
		if (s.length === 1) out.push(s);
		for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
	}
	return out;
}

export function chunkText(text, size = CHUNK, overlap = OVERLAP) {
	const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
	if (clean === '') return [];
	const chunks = [];
	let i = 0;
	while (i < clean.length) {
		const end = Math.min(clean.length, i + size);
		chunks.push(clean.slice(i, end));
		if (end >= clean.length) break;
		i = end - overlap;
	}
	return chunks;
}

function walkFiles(dir, acc = []) {
	if (acc.length >= MAX_FILES) return acc;
	let entries = [];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return acc;
	}
	for (const e of entries) {
		if (e.name.startsWith('.') || e.name === 'node_modules') continue;
		const full = path.join(dir, e.name);
		if (e.isDirectory()) walkFiles(full, acc);
		else if (/\.(md|txt|markdown)$/i.test(e.name)) acc.push(full);
		if (acc.length >= MAX_FILES) break;
	}
	return acc;
}

export function createKb({ dir = '', indexPath = '', embed = {}, log = () => {} } = {}) {
	const embedCfg = { enabled: false, baseURL: '', apiKey: '', model: '', timeoutMs: 1500, ...embed };
	let data = { builtAt: 0, dir: '', model: '', chunks: [] };

	const load = () => {
		if (!indexPath || !fs.existsSync(indexPath)) return data;
		try {
			const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
			if (parsed && Array.isArray(parsed.chunks)) data = parsed;
		} catch (error) {
			log(`kb: 索引读取失败 ${String(error)}`);
		}
		return data;
	};

	const save = () => {
		if (!indexPath) return;
		fs.mkdirSync(path.dirname(indexPath), { recursive: true });
		fs.writeFileSync(`${indexPath}.tmp`, JSON.stringify(data), 'utf8');
		fs.renameSync(`${indexPath}.tmp`, indexPath);
	};

	async function embedBatch(texts) {
		if (!embedCfg.enabled || !embedCfg.baseURL || texts.length === 0) return null;
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), embedCfg.timeoutMs);
		try {
			const res = await fetch(`${embedCfg.baseURL.replace(/\/$/, '')}/embeddings`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${embedCfg.apiKey || 'local'}` },
				body: JSON.stringify({ model: embedCfg.model || 'bge-small-zh-v1.5', input: texts }),
				signal: ctrl.signal
			});
			if (!res.ok) throw new Error(`http ${res.status}`);
			const body = await res.json();
			const rows = Array.isArray(body?.data) ? body.data : [];
			if (rows.length !== texts.length) throw new Error('embedding 数量不匹配');
			return rows.map((r) => r.embedding);
		} catch (error) {
			log(`kb: embedding 失败 ${String(error)}`);
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	async function index() {
		const root = dir || data.dir;
		if (!root || !fs.existsSync(root)) throw new Error(`知识库目录不存在: ${root}`);
		const files = walkFiles(root);
		const chunks = [];
		for (const file of files) {
			let text = '';
			try {
				text = fs.readFileSync(file, 'utf8');
			} catch {
				continue;
			}
			for (const [i, piece] of chunkText(text).entries()) {
				chunks.push({
					id: `${path.relative(root, file).replace(/\\/g, '/')}#${i}`,
					file: path.relative(root, file).replace(/\\/g, '/'),
					text: piece,
					tokens: tokenize(piece),
					vector: null
				});
			}
		}
		const vectors = await embedBatch(chunks.map((c) => c.text));
		if (vectors) chunks.forEach((c, i) => { c.vector = vectors[i]; });
		data = { builtAt: Date.now(), dir: root, model: vectors ? embedCfg.model : '', chunks };
		save();
		log(`kb: 索引 ${files.length} 个文件 / ${chunks.length} 块${vectors ? '（含向量）' : '（纯 BM25）'}`);
		return stats();
	}

	function stats() {
		return {
			builtAt: data.builtAt,
			dir: data.dir,
			files: new Set(data.chunks.map((c) => c.file)).size,
			chunks: data.chunks.length,
			vectors: data.chunks.filter((c) => Array.isArray(c.vector)).length
		};
	}

	function cosine(a, b) {
		let dot = 0;
		let na = 0;
		let nb = 0;
		for (let i = 0; i < a.length; i++) {
			dot += a[i] * b[i];
			na += a[i] * a[i];
			nb += b[i] * b[i];
		}
		return na && nb ? dot / Math.sqrt(na * nb) : 0;
	}

	async function search(query, { limit = 4 } = {}) {
		const qTokens = tokenize(query);
		const q = String(query ?? '').trim();
		if (q === '' || data.chunks.length === 0) return [];
		const df = new Map();
		for (const c of data.chunks) for (const t of new Set(c.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
		const N = data.chunks.length;
		const avgLen = data.chunks.reduce((s, c) => s + c.tokens.length, 0) / N || 1;
		const k1 = 1.5;
		const b = 0.75;
		const scored = data.chunks.map((c) => {
			const tf = new Map();
			for (const t of c.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
			let bm25 = 0;
			for (const t of qTokens) {
				const f = tf.get(t) ?? 0;
				if (!f) continue;
				const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
				bm25 += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * c.tokens.length) / avgLen)));
			}
			return { chunk: c, bm25 };
		}).filter((r) => r.bm25 > 0);

		const withVec = data.chunks.filter((c) => Array.isArray(c.vector));
		if (withVec.length > 0) {
			const [qv] = (await embedBatch([q])) ?? [];
			if (qv) {
				const byId = new Map(scored.map((r) => [r.chunk.id, r]));
				for (const c of withVec) {
					const sim = cosine(qv, c.vector);
					if (sim <= 0.2) continue;
					const row = byId.get(c.id);
					if (row) row.vec = sim;
					else {
						scored.push({ chunk: c, bm25: 0, vec: sim });
						byId.set(c.id, scored[scored.length - 1]);
					}
				}
			}
		}

		const maxBm25 = Math.max(1, ...scored.map((r) => r.bm25));
		return scored
			.map((r) => ({ ...r, score: r.bm25 / maxBm25 + (r.vec ?? 0) * 0.8 }))
			.sort((a, b2) => b2.score - a.score)
			.slice(0, Math.max(1, Math.min(10, limit)))
			.map((r) => ({ id: r.chunk.id, file: r.chunk.file, text: r.chunk.text, score: Number(r.score.toFixed(3)) }));
	}

	const toolDefinition = () => ({
		name: 'kb_search',
		description: '在她自己的资料库里查东西（本地文档，按关键词+向量混合检索）。',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: '要找的内容' },
				limit: { type: 'number', description: '最多几条（默认 4）' }
			},
			required: ['query']
		},
		output: TEXT_OUTPUT,
		async execute(args) {
			const rows = await search(String(args?.query ?? ''), { limit: Number(args?.limit) || 4 });
			if (rows.length === 0) return '资料库里没找到相关的内容。';
			return rows.map((r, i) => `[${i + 1}] ${r.file}\n${r.text.slice(0, 400)}`).join('\n\n');
		}
	});

	return { load, save, index, stats, search, toolDefinition, get data() { return data; } };
}
