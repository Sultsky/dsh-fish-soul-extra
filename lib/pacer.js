/**
 * 主动节奏：把"固定每 N 分钟 + 每日上限"换成"随机 50%~150% 间隔 + 概率门 + 自适应权重"。
 * 纯函数，rand 可注入，便于测试。
 */

const MINUTE = 60_000;

export function inSleepWindow(hour, sleep) {
	if (!Array.isArray(sleep) || !sleep.length) return false;
	for (const w of sleep) {
		const from = Number(w?.from);
		const to = Number(w?.to);
		if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
		if (from === to) continue;
		if (from < to ? hour >= from && hour < to : hour >= from || hour < to) return true;
	}
	return false;
}

/**
 * @param {object} input
 * @param {number} input.now
 * @param {number|null} input.lastInteractionAt  最后一次真实往来（收发都算）
 * @param {number} [input.avgIntervalMinutes]    平均检查间隔
 * @param {'fixed'|'adaptive'} [input.mode]
 * @param {number} [input.probability]           基础唤醒概率 0~1
 * @param {Array<{from:number,to:number}>} [input.sleep]
 * @param {boolean} [input.allowDuringSleep]
 * @param {number} [input.recentMinutes]
 * @param {number} [input.recentMultiplier]
 * @param {number} [input.distantMinutes]
 * @param {number} [input.distantMultiplier]
 * @param {() => number} [input.rand]
 */
export function planNextWake(input = {}) {
	const now = Number(input.now ?? Date.now());
	const avg = Math.max(1, Number(input.avgIntervalMinutes ?? 30));
	const rand = typeof input.rand === 'function' ? input.rand : Math.random;
	const reasons = [];

	const delayMs = Math.round(avg * MINUTE * (0.5 + rand()));
	const at = now + delayMs;
	reasons.push(`随机间隔 ${(delayMs / MINUTE).toFixed(1)} 分钟（平均 ${avg} 的 50%~150%）`);

	let probability = Math.max(0, Math.min(1, Number(input.probability ?? 0.2)));
	const idleMinutes = Number.isFinite(input.lastInteractionAt) && input.lastInteractionAt > 0
		? (now - input.lastInteractionAt) / MINUTE
		: Infinity;

	if (input.mode === 'adaptive') {
		const recentMinutes = Number(input.recentMinutes ?? 20);
		const recentMultiplier = Number(input.recentMultiplier ?? 0.15);
		const distantMinutes = Number(input.distantMinutes ?? 360);
		const distantMultiplier = Number(input.distantMultiplier ?? 1.5);
		if (idleMinutes <= recentMinutes) {
			probability *= recentMultiplier;
			reasons.push(`刚聊过（${Math.round(idleMinutes)} 分钟内）：概率 ×${recentMultiplier}`);
		} else if (idleMinutes >= distantMinutes) {
			probability *= distantMultiplier;
			reasons.push(`冷了很久（${Math.round(idleMinutes)} 分钟没动静）：概率 ×${distantMultiplier}`);
		} else {
			reasons.push('处在平常区间：概率不缩放');
		}
	}
	probability = Math.max(0, Math.min(1, probability));
	reasons.push(`本轮唤醒概率 ${(probability * 100).toFixed(0)}%`);

	const hour = new Date(at).getHours();
	const sleeping = inSleepWindow(hour, input.sleep);
	if (sleeping && input.allowDuringSleep !== true) {
		reasons.push('落在睡眠时段：本次不唤醒');
		return { action: 'sleep', at, probability, delayMs, reasons };
	}

	if (rand() >= probability) {
		reasons.push('概率门没过：只记一次检查，不打扰');
		return { action: 'skip', at, probability, delayMs, reasons };
	}

	reasons.push('过门：到点做一次自主判断');
	return { action: 'wake', at, probability, delayMs, reasons };
}
