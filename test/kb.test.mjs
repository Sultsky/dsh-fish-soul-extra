import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKb, chunkText, tokenize } from '../lib/kb.js';

function tempDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'fish-kb-'));
}

test('中文按二元切词，英文按词切', () => {
	const t = tokenize('鱼鱼 DeepSeek 记得');
	assert.ok(t.includes('deepseek'));
	assert.ok(t.includes('鱼鱼'.slice(0, 2)));
	assert.ok(t.includes('记得'));
});

test('长文本按块切开且相邻块有重叠', () => {
	const text = 'a'.repeat(1500);
	const chunks = chunkText(text, 600, 80);
	assert.equal(chunks.length, 3);
	assert.equal(chunks[0].length, 600);
	assert.ok(chunks[1].startsWith('a'.repeat(80)));
});

test('建索引后能按关键词命中，返回文件与正文', async () => {
	const dir = tempDir();
	fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'note.md'), '# 菜谱\n今天想做红烧鱼，记得买葱姜蒜。', 'utf8');
	fs.writeFileSync(path.join(dir, 'sub', 'other.txt'), 'B站直播时间是每周三晚上八点。', 'utf8');
	const kb = createKb({ dir, indexPath: path.join(dir, 'index.json') });
	const stats = await kb.index();
	assert.equal(stats.files, 2);
	assert.ok(stats.chunks >= 2);
	const rows = await kb.search('红烧鱼 葱姜蒜');
	assert.ok(rows.length >= 1);
	assert.equal(rows[0].file, 'note.md');
	assert.match(rows[0].text, /红烧鱼/);
});

test('索引落盘后可重新加载', async () => {
	const dir = tempDir();
	fs.writeFileSync(path.join(dir, 'a.md'), '她喜欢在晚上刷B站。', 'utf8');
	const indexPath = path.join(dir, 'index.json');
	await createKb({ dir, indexPath }).index();
	const again = createKb({ dir, indexPath });
	again.load();
	assert.equal(again.stats().files, 1);
	assert.ok((await again.search('B站')).length === 1);
});

test('查不到时返回空数组，空查询不报错', async () => {
	const dir = tempDir();
	fs.writeFileSync(path.join(dir, 'a.md'), '无关内容', 'utf8');
	const kb = createKb({ dir, indexPath: path.join(dir, 'index.json') });
	await kb.index();
	assert.deepEqual(await kb.search('量子计算'), []);
	assert.deepEqual(await kb.search('   '), []);
});

test('目录不存在时报错而不是静默成功', async () => {
	const kb = createKb({ dir: path.join(tempDir(), 'nope'), indexPath: path.join(tempDir(), 'i.json') });
	await assert.rejects(() => kb.index(), /知识库目录不存在/);
});

test('kb_search 工具在没结果和没索引时都不抛', async () => {
	const kb = createKb({ dir: tempDir(), indexPath: path.join(os.tmpdir(), `fish-kb-empty-${Date.now()}.json`) });
	const tool = kb.toolDefinition();
	assert.equal(tool.name, 'kb_search');
	assert.equal(await tool.execute({ query: '任意' }), '资料库里没找到相关的内容。');
});
