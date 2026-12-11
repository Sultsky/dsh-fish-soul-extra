/**
 * 清单自检：插件包一旦被 DSH 拒载，整个 profile 都起不来（2026-12-12 就是这么崩的）。
 * 所以把"会导致启动失败"的几条不变量写成测试，改完包立刻能发现问题。
 *
 * 这条事故的具体原因：package.json 里声明了 `dsh.client`，但 `exports` 里没有 `./client`，
 * 宿主判定 "declares dsh.client but exports no './client' bundle" → 1 required plugin did not activate → 启动失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'package.json');
const raw = fs.readFileSync(manifestPath);
const pkg = JSON.parse(raw.toString('utf8'));

test('package.json 不能有 BOM（有 BOM 会让宿主 JSON.parse 直接失败）', () => {
	assert.notDeepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

test('name/version/main 齐全，且 main 指向真实文件', () => {
	assert.equal(typeof pkg.name, 'string');
	assert.match(pkg.version, /^\d+\.\d+\.\d+/);
	assert.ok(fs.existsSync(path.join(root, pkg.main)), `main 不存在: ${pkg.main}`);
});

test('声明了 dsh.client 就必须导出 ./client，且文件存在', () => {
	if (!pkg.dsh?.client) return;
	const target = pkg.exports?.['./client'];
	assert.ok(target, 'dsh.client 已声明，但 exports 缺 ./client');
	assert.ok(fs.existsSync(path.join(root, target)), `./client 指向的文件不存在: ${target}`);
	assert.equal(pkg.dsh.client.platform, 'web');
});

test('声明了 dsh.bundle 就必须有补丁文件', () => {
	if (!pkg.dsh?.bundle) return;
	const patch = pkg.dsh.bundle.patch;
	assert.ok(patch, 'dsh.bundle 缺 patch 字段');
	assert.ok(fs.existsSync(path.join(root, patch)), `补丁文件不存在: ${patch}`);
});

test('exports 里的每个目标文件都存在', () => {
	for (const [key, target] of Object.entries(pkg.exports ?? {})) {
		if (typeof target !== 'string') continue;
		assert.ok(fs.existsSync(path.join(root, target)), `exports["${key}"] 指向不存在的文件: ${target}`);
	}
});
