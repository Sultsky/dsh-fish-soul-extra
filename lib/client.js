/**
 * dsh-fish-extra — 前端页（并入同一个工作台，侧栏多一个「鱼·扩展」入口）
 * 宿主契约：window.__ModuleLoader__.load({ id, factory })，exports.apply / inject
 * 只做两件事：读 /fish-extra/* 的状态、改参数；所有请求 fail-open，不把错误抛给宿主。
 */
window.__ModuleLoader__.load({
	id: 'dsh-fish-soul-extra',
	factory: (require) => {
		const module = { exports: {} };
		const exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
		const react = require('react');
		const h = react.createElement;
		const PLUGIN_ID = 'dsh-fish-soul-extra';
		const API = '/api/plugins/fish-extra';

		async function api(method, path, body) {
			try {
				const res = await fetch(API + path, {
					method,
					headers: { 'content-type': 'application/json' },
					...(body !== undefined ? { body: JSON.stringify(body) } : {})
				});
				const data = await res.json().catch(() => null);
				return data ?? { ok: false, error: `HTTP ${res.status}` };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error) };
			}
		}

		const section = (title, children) => h('section', { className: 'fe-sec' },
			h('h3', { className: 'fe-sec-title' }, title),
			children);

		const row = (label, control, hint) => h('div', { className: 'fe-row' },
			h('div', { className: 'fe-row-main' },
				h('span', { className: 'fe-label' }, label),
				hint ? h('span', { className: 'fe-hint' }, hint) : null),
			h('div', { className: 'fe-row-ctl' }, control));

		const num = (value, onChange, opts = {}) => h('input', {
			className: 'fe-input',
			type: 'number',
			value: Number(value ?? 0),
			min: opts.min,
			max: opts.max,
			step: opts.step ?? 1,
			onChange: (e) => onChange(Number(e.target.value))
		});

		function ExtraPage() {
			const [cfg, setCfg] = react.useState(null);
			const [stats, setStats] = react.useState(null);
			const [note, setNote] = react.useState('');
			const [busy, setBusy] = react.useState(false);

			const load = react.useCallback(async () => {
				const [c, s, soul] = await Promise.all([
					api('GET', '/config'),
					api('GET', '/health'),
					api('GET', '/soul/stats')
				]);
				if (c.ok) setCfg(c.config);
				if (s.ok) setStats({ ...s, soul: soul.ok ? soul : null });
			}, []);

			react.useEffect(() => { void load(); }, [load]);

			const patch = async (body, msg) => {
				setBusy(true);
				const r = await api('POST', '/config', body);
				setBusy(false);
				if (r.ok) { setCfg(r.config); setNote(msg ?? '已保存'); } else setNote(`保存失败：${r.error}`);
			};

			if (!cfg) return h('div', { className: 'fe-page' }, h('p', { className: 'fe-dim' }, '读取中…'));

			const proactive = cfg.proactive ?? {};
			const ranking = cfg.ranking ?? {};
			const followup = cfg.followup ?? {};

			return h('div', { className: 'fe-page' },
				h('header', { className: 'fe-head' },
					h('h2', null, '鱼 · 扩展'),
					h('span', { className: 'fe-dim' }, note || '三个模块可单独开关；关掉就退回 fish-soul 原来的行为')),

				section('显示位置',
					row('在侧栏也放一个入口',
						h('input', {
							type: 'checkbox',
							checked: cfg.sidebar === true,
							onChange: (e) => { void patch({ sidebar: e.target.checked }, e.target.checked ? '侧栏入口已打开，刷新页面后出现' : '侧栏入口已关闭，刷新页面后消失'); }
						}),
						'关掉后只能在「设置」里进这一页；两边功能完全一样')),

				section('追问判定',
					row('启用', h('input', {
						type: 'checkbox',
						checked: followup.enabled !== false,
						onChange: (e) => { void patch({ followup: { enabled: e.target.checked } }, e.target.checked ? '追问判定已开' : '追问判定已关'); }
					}), '关掉＝回复后不再排追问链'),
					row('人设档位', h('select', {
						value: cfg.style ?? 'normal',
						onChange: (e) => { void patch({ style: e.target.value }, '档位已改'); }
					},
						h('option', { value: 'cold' }, '高冷少话（阈值 0.62，最多 1 次）'),
						h('option', { value: 'normal' }, '普通（阈值 0.50，最多 2 次）'),
						h('option', { value: 'clingy' }, '黏人（阈值 0.40，最多 3 次）')))),

				section('主动节奏',
					row('启用', h('input', {
						type: 'checkbox',
						checked: proactive.enabled !== false,
						onChange: (e) => { void patch({ proactive: { enabled: e.target.checked } }); }
					})),
					row('模式', h('select', {
						value: proactive.mode ?? 'adaptive',
						onChange: (e) => { void patch({ proactive: { mode: e.target.value } }); }
					}, h('option', { value: 'adaptive' }, '自适应'), h('option', { value: 'fixed' }, '固定概率'))),
					row('平均检查间隔（分钟）', num(proactive.avgIntervalMinutes ?? 30, (v) => patch({ proactive: { avgIntervalMinutes: v } }), { min: 5, max: 240 }), '实际每次在 50%~150% 之间随机'),
					row('基础唤醒概率（%）', num(Math.round((proactive.probability ?? 0.2) * 100), (v) => patch({ proactive: { probability: v / 100 } }), { min: 1, max: 100 }), '到点后仍可能只记一次检查'),
					row('刚聊过降权（分钟）', num(proactive.recentMinutes ?? 20, (v) => patch({ proactive: { recentMinutes: v } }), { min: 1, max: 240 })),
					row('冷很久升权（分钟）', num(proactive.distantMinutes ?? 360, (v) => patch({ proactive: { distantMinutes: v } }), { min: 60, max: 1440 }))),

				section('记忆分层与重排',
					row('启用', h('input', {
						type: 'checkbox',
						checked: (cfg.memory ?? {}).enabled !== false,
						onChange: (e) => { void patch({ memory: { enabled: e.target.checked } }); }
					})),
					row('半衰期（天）', num(ranking.halfLifeDays ?? 14, (v) => patch({ ranking: { halfLifeDays: v } }), { min: 1, max: 120 }), '多久没被碰到就降一级'),
					row('core 名额上限', num(ranking.maxCore ?? 12, (v) => patch({ ranking: { maxCore: v } }), { min: 1, max: 200 }), '超出按分数降回 normal'),
					row('重排周期（小时）', num(ranking.everyHours ?? 6, (v) => patch({ ranking: { everyHours: v } }), { min: 1, max: 72 })),
					row('立即重排', h('button', {
						className: 'fe-btn',
						disabled: busy,
						onClick: async () => {
							setBusy(true);
							const r = await api('POST', '/memory/rerank', {});
							setBusy(false);
							setNote(r.ok ? `重排完成：${r.changed} 条调整` : `重排失败：${r.error}`);
							void load();
						}
					}, '执行'))),

				stats ? section('当前状态',
					row('记忆条数（鱼的真库）', h('span', { className: 'fe-mono' }, stats.soul ? `${stats.soul.active ?? 0} 条生效 / 共 ${stats.soul.total ?? 0} 条` : '读不到 soul.db')),
					row('分层', h('span', { className: 'fe-mono' }, stats.soul
						? `核心 ${stats.soul.core ?? 0} · 其余 ${Math.max(0, (stats.soul.active ?? 0) - (stats.soul.core ?? 0))}`
						: `core ${stats.byTier?.core ?? 0} · normal ${stats.byTier?.normal ?? 0} · episodic ${stats.byTier?.episodic ?? 0}`)),
					row('会话数', h('span', { className: 'fe-mono' }, String(stats.channels ?? 0)))) : null);
		}

		const CSS = `
.fe-page{padding:28px 32px 48px;max-width:920px;margin:0 auto;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--dsh-text,#1f2328)}
.fe-head{display:flex;flex-direction:column;gap:6px;margin-bottom:22px}
.fe-head h2{font-size:20px;margin:0}
.fe-dim{color:var(--dsh-text-secondary,#6b7280);font-size:13px}
.fe-sec{border:1px solid var(--dsh-border,#e5e7eb);border-radius:12px;padding:6px 18px;margin-bottom:14px;background:var(--dsh-surface,#fff)}
.fe-sec-title{font-size:13px;letter-spacing:.04em;text-transform:none;color:var(--dsh-text-secondary,#6b7280);margin:14px 0 6px}
.fe-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 0;border-top:1px solid var(--dsh-border-weak,#f1f2f4)}
.fe-row:first-of-type{border-top:none}
.fe-row-main{display:flex;flex-direction:column;gap:2px}
.fe-label{font-size:14px}
.fe-hint{font-size:12px;color:var(--dsh-text-secondary,#6b7280)}
.fe-row-ctl{flex:0 0 auto}
.fe-input{width:96px;padding:5px 8px;border:1px solid var(--dsh-border,#e5e7eb);border-radius:7px;background:transparent;color:inherit}
.fe-btn{padding:6px 14px;border-radius:8px;border:1px solid var(--dsh-border,#e5e7eb);background:transparent;color:inherit;cursor:pointer}
.fe-btn:hover{background:var(--dsh-surface-hover,#f5f6f7)}
.fe-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
`;
		const styleId = `${PLUGIN_ID}-style`;
		const ensureStyle = () => {
			if (typeof document === 'undefined' || document.getElementById(styleId)) return;
			const el = document.createElement('style');
			el.id = styleId;
			el.textContent = CSS;
			document.head.appendChild(el);
		};

		function ExtraIcon({ size = 16 } = {}) {
			return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
				h('path', { d: 'M4 13c2.5-4 7-5.5 11-2.6l3-2.2v9.6l-3-2.2C11 18.5 6.5 17 4 13Z' }),
				h('circle', { cx: '8', cy: '12', r: '.9', fill: 'currentColor' }));
		}

		function apply(ctx, config) {
			ensureStyle();
			ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
				name: 'settings.section.icon',
				id: PLUGIN_ID,
				order: 62,
				label: () => '鱼·扩展'
			}, ({ size }) => ExtraIcon({ size: size ?? 16 }))), `${PLUGIN_ID}: settings icon`);

			ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
				name: 'settings.section',
				id: PLUGIN_ID,
				order: 62,
				label: () => '鱼·扩展'
			}, ExtraPage)), `${PLUGIN_ID}: settings section`);

			// 入口装不装由宿主传入的插件配置同步决定，开关改了要刷新 GUI 才生效。
			if (config?.sidebar !== false) {
				ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PLUGIN_ID }, ExtraPage)), `${PLUGIN_ID}: page`);
				ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
					name: 'sidebar.panellist',
					id: PLUGIN_ID,
					order: 3,
					label: () => '鱼·扩展'
				}, ({ size }) => ExtraIcon({ size: size ?? 16 }))), `${PLUGIN_ID}: sidebar entry`);
			}

			ctx.effect(() => () => {
				const el = typeof document !== 'undefined' ? document.getElementById(styleId) : null;
				el?.remove();
			}, `${PLUGIN_ID}: style`);
		}

		exports.apply = apply;
		exports.inject = ['slots'];
		return module.exports;
	}
});
