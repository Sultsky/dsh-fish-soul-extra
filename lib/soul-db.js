/**
 * 直接扩 fish-soul 自己的 soul.db，而不是另建一套记忆。
 * 只做三件它没做的事：① 加 feeling/meaning 文本标签；② 让三星以上也能降级；③ 定期重排 + core 配额。
 * 规矩：只碰 status='active' 且 importance_locked=0 的行；改前先备份；迁移幂等。
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultDbPath() {
	const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
	return path.join(home, 'fish-soul', 'soul.db');
}

const COLUMNS = [
	['feeling', "TEXT NOT NULL DEFAULT ''"],
	['meaning', "TEXT NOT NULL DEFAULT ''"],
	['base_importance', 'INTEGER'],
	['ranked_at', 'INTEGER']
];

const FEELING_CUES = [
	[/怕|担心|紧张|不安|不敢/, '不安'],
	[/生气|烦|讨厌|恶心|受不了/, '不爽'],
	[/难过|哭|失落|委屈|冷清/, '难过'],
	[/开心|高兴|笑死|哈哈|喜欢/, '开心']
];

const MEANING_CUES = [
	[/生日|纪念日|周年/, '重要日子'],
	[/约定|答应|说好|约好|下次一起/, '约定'],
	[/喜欢|爱吃|讨厌|不吃|忌口|过敏/, '偏好'],
	[/第一次|头一回/, '第一次']
];

function deriveFeeling(row) {
	const emo = Number(row.emotion ?? 0);
	if (emo <= -2) return '难受';
	if (emo === -1) return '有点低落';
	if (emo >= 2) return '很开心';
	if (emo === 1) return '挺开心';
	for (const [re, label] of FEELING_CUES) if (re.test(String(row.content ?? ''))) return label;
	return '';
}

function deriveMeaning(row) {
	for (const [re, label] of MEANING_CUES) if (re.test(String(row.content ?? ''))) return label;
	if (String(row.kind ?? '') === 'episode') return '那天的事';
	if (Number(row.importance ?? 0) >= 4) return '她记很牢的事';
	return '';
}

export class SoulDb {
	constructor(file = defaultDbPath(), log = () => {}) {
		this.file = file;
		this.log = log;
		this.db = null;
	}

	open({ readOnly = false } = {}) {
		if (!fs.existsSync(this.file)) throw new Error(`找不到 soul.db：${this.file}`);
		this.db = new DatabaseSync(this.file, { readOnly });
		return this;
	}

	close() {
		try { this.db?.close(); } catch { /* 已关闭 */ }
		this.db = null;
	}

	tableExists(name = 'memory') {
		return Boolean(this.db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name));
	}

	backup() {
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const target = `${this.file}.bak-${stamp}`;
		fs.copyFileSync(this.file, target);
		return target;
	}

	/** 幂等迁移：补齐 feeling/meaning/base_importance/ranked_at。 */
	migrate() {
		if (!this.tableExists()) throw new Error('soul.db 里没有 memory 表，可能不是 fish-soul 的库');
		const have = new Set(this.db.prepare('pragma table_info(memory)').all().map((c) => c.name));
		const missing = COLUMNS.filter(([name]) => !have.has(name));
		if (!missing.length) return { migrated: false, added: [] };
		const backupPath = this.backup();
		for (const [name, type] of missing) {
			this.db.exec(`alter table memory add column ${name} ${type}`);
		}
		this.db.exec('update memory set base_importance = importance where base_importance is null');
		this.log('info', `[fish-extra] soul.db 迁移完成：+${missing.map(([n]) => n).join(',')}（备份 ${path.basename(backupPath)}）`);
		return { migrated: true, added: missing.map(([n]) => n), backupPath };
	}

	stats() {
		const row = this.db.prepare("select count(*) total, sum(case when importance>=4 then 1 else 0 end) core, sum(case when status='active' then 1 else 0 end) active from memory").get();
		return { total: row.total ?? 0, core: row.core ?? 0, active: row.active ?? 0 };
	}

	/**
	 * 给还没标签的记忆补上情绪/意义标签（只补空列，不覆盖手写的）。
	 * 宿主自己记的 emotion（-2~+2）和 kind 是现成语义，先用它们，再看正文里的词。
	 */
	autoTag() {
		const rows = this.db.prepare(`
			select id, kind, content, emotion, importance, feeling, meaning
			from memory where status = 'active'
		`).all();
		const update = this.db.prepare('update memory set feeling = ?, meaning = ? where id = ?');
		let tagged = 0;
		this.db.exec('begin');
		try {
			for (const r of rows) {
				const feeling = String(r.feeling ?? '').trim() === '' ? deriveFeeling(r) : '';
				const meaning = String(r.meaning ?? '').trim() === '' ? deriveMeaning(r) : '';
				if (feeling === '' && meaning === '') continue;
				update.run(feeling || r.feeling, meaning || r.meaning, r.id);
				tagged++;
			}
			this.db.exec('commit');
		} catch (error) {
			this.db.exec('rollback');
			throw error;
		}
		return { tagged };
	}

	/**
	 * 重排：当前重要性 = 基准 + 召回加成 − 长期没被碰过的衰减，下限 1。
	 * 锁定的行（importance_locked=1）不动。core（>=4）超配额时按分数降回 3。
	 */
	rerank({ now = Date.now(), halfLifeDays = 30, maxCore = 24 } = {}) {
		// 扩展之后新建的行不会有基准值，先补齐，否则基准永远是空的
		this.db.exec('update memory set base_importance = importance where base_importance is null');
		this.autoTag();
		const rows = this.db.prepare(`
			select id, importance, base_importance, recall_count, last_recalled_at, created_at, updated_at,
			       feeling, meaning, importance_locked
			from memory where status = 'active'
		`).all();
		const update = this.db.prepare('update memory set importance = ?, base_importance = ?, ranked_at = ? where id = ?');
		const changes = [];
		const scored = [];
		this.db.exec('begin');
		try {
			for (const r of rows) {
				const base = Number(r.base_importance ?? r.importance ?? 1);
				if (r.importance_locked === 1) {
					scored.push({ id: r.id, score: base, locked: true });
					continue;
				}
				const lastTouch = Math.max(Number(r.last_recalled_at ?? 0), Number(r.updated_at ?? 0), Number(r.created_at ?? 0));
				const idleDays = Math.max(0, (now - lastTouch) / 86_400_000);
				const staleness = Math.floor(idleDays / Math.max(1, halfLifeDays));
				const recallBoost = Math.min(1, Number(r.recall_count ?? 0) / 3);
				const next = Math.max(1, Math.min(5, Math.round(base + recallBoost - staleness)));
				if (next !== r.importance) {
					update.run(next, base, now, r.id);
					changes.push({ id: r.id, from: r.importance, to: next, why: `基准 ${base}，召回 +${recallBoost.toFixed(1)}，${Math.round(idleDays)} 天没碰 -${staleness}` });
				} else {
					update.run(r.importance, base, now, r.id);
				}
				scored.push({ id: r.id, score: next, locked: false });
			}
			const core = scored.filter((s) => s.score >= 4 && !s.locked).sort((a, b) => b.score - a.score);
			for (const s of core.slice(Math.max(0, maxCore))) {
				const cur = this.db.prepare('select importance from memory where id = ?').get(s.id);
				if (cur && cur.importance >= 4) {
					this.db.prepare('update memory set importance = 3 where id = ?').run(s.id);
					changes.push({ id: s.id, from: cur.importance, to: 3, why: `core 超过 ${maxCore}，按分数降级` });
				}
			}
			this.db.exec('commit');
		} catch (error) {
			this.db.exec('rollback');
			throw error;
		}
		return { changed: changes.length, changes, scanned: rows.length };
	}

	findRelevant(text, limit = 20) {
		const terms = String(text ?? '').split(/[\s,，。；;]+/u).filter(Boolean).slice(0, 6);
		if (!terms.length) return [];
		const like = terms.map(() => 'content like ?').join(' or ');
		return this.db.prepare(`select id, content, importance, feeling, meaning, updated_at from memory where status='active' and (${like}) order by importance desc, updated_at desc limit ?`).all(...terms.map((t) => `%${t}%`), limit);
	}

	tag(id, { feeling = '', meaning = '' }) {
		const row = this.db.prepare('select id from memory where id = ?').get(id);
		if (!row) return null;
		this.db.prepare('update memory set feeling = ?, meaning = ?, ranked_at = ? where id = ?').run(String(feeling).slice(0, 24), String(meaning).slice(0, 120), Date.now(), id);
		return this.db.prepare('select id, feeling, meaning from memory where id = ?').get(id);
	}

	list({ limit = 30, minImportance = 1 } = {}) {
		return this.db.prepare('select id, content, importance, feeling, meaning, recall_count, updated_at from memory where status=\'active\' and importance >= ? order by importance desc, updated_at desc limit ?').all(minImportance, limit);
	}
}
