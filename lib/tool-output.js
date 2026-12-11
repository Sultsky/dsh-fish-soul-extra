/**
 * 工具返回值契约。
 *
 * 宿主的 `ctx.tools.register` 要求每个工具声明 `output { schema, render }`，
 * 缺了它整条插件在挂载期就失败（fiber phase = failed），路由与页面全都不会出现。
 * 我们的工具都只回一段文字，所以共用这一份。
 */
export const TEXT_OUTPUT = {
	schema: { type: 'string' },
	render: (_args, value) => [{ type: 'text', text: String(value ?? '') }]
};
