import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolGate } from '../lib/toolgate.js';

test('默认关着：任何组都不放行', () => {
	const g = createToolGate({});
	assert.equal(g.isOn(), false);
	assert.equal(g.isOn('kb'), false);
});

test('手动开 kb 组：只放行 kb', () => {
	const g = createToolGate({});
	g.setGroup('kb', true, 'tool');
	assert.equal(g.isOn('kb'), true);
	assert.equal(g.isOn('tools'), false);
	assert.equal(g.isOn(), true);
});

test('整体关闭会连带关掉所有组', () => {
	const g = createToolGate({});
	g.setGroup('kb', true);
	g.setEnabled(false);
	assert.equal(g.isOn(), false);
	assert.equal(g.isOn('kb'), false);
});

test('关键词自动放行命中对应组', () => {
	const g = createToolGate({});
	const opened = g.scan('你翻翻资料里有没有写过这个');
	assert.deepEqual(opened, ['kb']);
	assert.equal(g.isOn('kb'), true);
});

test('自动放行的组在一轮结束后收回，手动开的保留', () => {
	const g = createToolGate({});
	g.setGroup('tools', true, 'tool');
	g.scan('帮我在知识库里查一下');
	assert.equal(g.isOn('kb'), true);
	const closed = g.settle();
	assert.deepEqual(closed, ['kb']);
	assert.equal(g.isOn('kb'), false);
	assert.equal(g.isOn('tools'), true);
});

test('关掉 autoRelease 后扫关键词不生效', () => {
	const g = createToolGate({ initial: { autoRelease: false } });
	assert.deepEqual(g.scan('资料里查一下'), []);
	assert.equal(g.isOn('kb'), false);
});

test('未知组报错', () => {
	const g = createToolGate({});
	assert.throws(() => g.setGroup('nope', true), /unknown group/);
});

test('fish_tools 工具的 enable/status/disable 走同一份状态', async () => {
	const g = createToolGate({});
	const tool = g.toolDefinition();
	assert.equal(tool.name, 'fish_tools');
	assert.deepEqual(await tool.execute({ action: 'enable', group: 'kb' }).then(JSON.parse).then((r) => r.groups), { kb: true, tools: false });
	const status = JSON.parse(await tool.execute({ action: 'status' }));
	assert.equal(status.enabled, true);
	const off = JSON.parse(await tool.execute({ action: 'disable' }));
	assert.equal(off.enabled, false);
	assert.equal(await tool.execute({ action: 'zap' }), 'action 只能是 status / enable / disable。');
});
