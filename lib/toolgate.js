/**
 * 工具门控：把"要不要把工具描述塞进上下文"变成一个可切换的状态。
 *
 * DSH 的 `ctx.tools.register(def, { when })` 会在每个拟议步骤前问一次 when 的结果，
 * 返回 false 的工具既不出现在声明里也不能被调用；所以只要让 when 读这里的开关，
 * 关掉时描述就不进上下文，打开时下一步就出现。
 *
 * 触发方式有三种：手动（鱼或主人让她开）、关键词自动放行、以及"用完即收"。
 */
import { TEXT_OUTPUT } from './tool-output.js';

const DEFAULT_KEYWORDS = {
	kb: ['知识库', '资料', '文档里', '查一下文件', '手册', '笔记里', '我记得写过'],
	tools: ['打开文件', '读一下这个文件', '跑个命令', '写个脚本', '查一下网页', '搜一下']
};

export function createToolGate({ initial = {}, log = () => {} } = {}) {
	const state = {
		enabled: initial.enabled === true,
		groups: { kb: false, tools: false, ...(initial.groups ?? {}) },
		autoRelease: initial.autoRelease !== false,
		keywords: { ...DEFAULT_KEYWORDS, ...(initial.keywords ?? {}) },
		lastReason: '',
		lastAt: 0
	};
	const openedBy = {};

	const isOn = (group) => {
		if (!state.enabled) return false;
		if (group === undefined) return true;
		return state.groups[group] === true;
	};

	const describe = () => ({
		enabled: state.enabled,
		groups: { ...state.groups },
		autoRelease: state.autoRelease,
		lastReason: state.lastReason,
		lastAt: state.lastAt
	});

	function setEnabled(enabled, reason = 'manual') {
		state.enabled = enabled === true;
		state.lastReason = reason;
		state.lastAt = Date.now();
		if (!state.enabled) for (const k of Object.keys(state.groups)) state.groups[k] = false;
		log(`toolgate: ${state.enabled ? 'on' : 'off'} (${reason})`);
		return describe();
	}

	function setGroup(group, on, reason = 'manual') {
		if (!(group in state.groups)) throw new Error(`unknown group: ${group}`);
		state.groups[group] = on === true;
		if (on === true) {
			state.enabled = true;
			openedBy[group] = reason;
		} else {
			delete openedBy[group];
		}
		state.lastReason = reason;
		state.lastAt = Date.now();
		return describe();
	}

	/** 扫一段用户原文，命中哪组就开哪组；返回被打开的组。 */
	function scan(text) {
		if (!state.autoRelease || typeof text !== 'string' || text === '') return [];
		const opened = [];
		for (const [group, words] of Object.entries(state.keywords)) {
			if (!(group in state.groups) || state.groups[group]) continue;
			if (words.some((w) => w && text.includes(w))) {
				setGroup(group, true, `auto:${group}`);
				opened.push(group);
			}
		}
		return opened;
	}

	/** 一轮结束：自动打开的那几组收回，人工打开的保留。 */
	function settle() {
		const closed = [];
		for (const [group, reason] of Object.entries(openedBy)) {
			if (reason === `auto:${group}`) {
				state.groups[group] = false;
				delete openedBy[group];
				closed.push(group);
			}
		}
		if (!Object.values(state.groups).some(Boolean)) state.enabled = false;
		return closed;
	}

	const toolDefinition = () => ({
		name: 'fish_tools',
		description: '按需开通额外的工具能力（知识库检索 / 通用工具）。关着的时候这些工具的描述不占上下文。',
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', description: 'status 看状态 / enable 开通 / disable 关闭' },
				group: { type: 'string', description: 'kb（知识库）或 tools（通用工具），不填=全部' }
			},
			required: ['action']
		},
		output: TEXT_OUTPUT,
		async execute(args) {
			const action = String(args?.action ?? '').trim();
			const group = String(args?.group ?? '').trim() || undefined;
			if (action === 'status') return JSON.stringify(describe());
			if (action === 'enable' || action === 'disable') {
				const on = action === 'enable';
				const next = group === undefined ? setEnabled(on, 'tool') : setGroup(group, on, 'tool');
				return JSON.stringify(next);
			}
			return 'action 只能是 status / enable / disable。';
		}
	});

	return { state, isOn, describe, setEnabled, setGroup, scan, settle, toolDefinition, DEFAULT_KEYWORDS };
}
