/**
 * 追问判定：纯函数，无 IO。
 * 输入一次刚发出去的回复与当前会话状态，输出"要不要再开口、多久后、最多几次"。
 * 所有扣分/加分都进 reasons，面板和日志里能逐条解释，不做黑箱。
 */

export const STYLE_PROFILES = {
	cold: { label: '高冷少话', threshold: 0.62, maxChain: 1, delayScale: 2.0, minDelayMs: 5 * 60_000 },
	normal: { label: '普通', threshold: 0.5, maxChain: 2, delayScale: 1.0, minDelayMs: 90_000 },
	clingy: { label: '黏人', threshold: 0.4, maxChain: 3, delayScale: 0.8, minDelayMs: 60_000 }
};

const QUESTION_TAIL = /([?？]\s*$)|(吗|呢|要不要|行不行|好不好|对不对|在不在)[\s。！～~]*$/u;
const OPEN_LOOP = /(回头|等下|等会|晚点|明天|待会|一会|记得|说好|别忘了|我等你)/u;
const CLOSING = /(【收尾】|晚安|先这样|不打扰|我去忙|去睡|睡吧|明天聊|挂了|拜拜)/u;
const USER_TERMINAL = /^(嗯+|哦+|噢+|好|好的|行|可以|收到|ok|OK|哈+|呵+|睡了|晚安|拜拜|去了|忙吧)[。！!～~]*$/u;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function isTerminalShorthand(text) {
	const t = String(text ?? '').trim();
	return t.length > 0 && t.length <= 6 && USER_TERMINAL.test(t);
}

/**
 * @param {object} input
 * @param {'cold'|'normal'|'clingy'} [input.style]
 * @param {string} input.replyText        刚发出的那条回复
 * @param {number} input.now
 * @param {number|null} input.lastInboundAt   用户最后一条消息时间
 * @param {string} [input.lastInboundText]
 * @param {number|null} input.medianLatencyMs 该用户常态回复间隔（中位数）
 * @param {number} [input.followUpsInSilence] 本次沉默内已追问次数
 * @param {boolean} [input.deliveryUnacked]   上一条还有句子没确认送达
 * @param {number} [input.hour]               本地小时，缺省从 now 推导
 * @returns {{action:'none'|'resume'|'followup', delayMs:number, maxChain:number, score:number, reasons:string[]}}
 */
export function decideFollowUp(input) {
	const style = STYLE_PROFILES[input.style] ? input.style : 'normal';
	const profile = STYLE_PROFILES[style];
	const now = Number(input.now ?? Date.now());
	const hour = Number.isFinite(input.hour) ? input.hour : new Date(now).getHours();
	const reply = String(input.replyText ?? '');
	const inboundText = String(input.lastInboundText ?? '');
	const latencies = Number(input.medianLatencyMs);
	const median = Number.isFinite(latencies) && latencies > 0 ? latencies : 0;
	const followUps = Math.max(0, Number(input.followUpsInSilence ?? 0));

	const reasons = [];
	let score = style === 'cold' ? 0.3 : style === 'clingy' ? 0.55 : 0.42;

	const lastSentence = reply.split(/[\n。！？!?]/u).filter(Boolean).pop() ?? reply;
	if (QUESTION_TAIL.test(lastSentence)) {
		score += 0.18;
		reasons.push('+0.18 结尾是问句，等回答合理');
	}
	if (OPEN_LOOP.test(reply)) {
		score += 0.12;
		reasons.push('+0.12 回复里留了话头（回头/等下/明天）');
	}
	if (CLOSING.test(reply)) {
		score -= 0.45;
		reasons.push('-0.45 这条本身就是收尾语');
	}
	if (isTerminalShorthand(inboundText)) {
		score -= 0.3;
		reasons.push('-0.30 用户最后一句是终结词（嗯/好/睡了）');
	}
	if (hour >= 23 || hour < 7) {
		score -= 0.15;
		reasons.push('-0.15 深夜时段');
	}
	if (followUps > 0) {
		score -= 0.35 * followUps;
		reasons.push(`-${(0.35 * followUps).toFixed(2)} 本轮沉默已追问 ${followUps} 次`);
	}

	const silentFor = Number.isFinite(input.lastInboundAt) && input.lastInboundAt > 0 ? now - input.lastInboundAt : Infinity;
	if (median > 0 && silentFor < median * 1.5) {
		score -= 0.25;
		reasons.push('-0.25 沉默还没到他平时的回复间隔');
	}
	if (median > 0 && silentFor > median * 6) {
		score += 0.1;
		reasons.push('+0.10 沉默已远超平时间隔');
	}

	if (input.deliveryUnacked === true) {
		reasons.push('上一条还有句子没确认送达：先续说，别再追问');
		return { action: 'resume', delayMs: 0, maxChain: 0, score: clamp(score, 0, 1), reasons };
	}

	if (followUps >= profile.maxChain) {
		reasons.push(`已达该人设上限（${profile.maxChain} 次）`);
		return { action: 'none', delayMs: 0, maxChain: profile.maxChain, score: clamp(score, 0, 1), reasons };
	}

	score = clamp(score, 0, 1);
	if (score < profile.threshold) {
		reasons.push(`总分 ${score.toFixed(2)} < 阈值 ${profile.threshold}（${profile.label}）`);
		return { action: 'none', delayMs: 0, maxChain: profile.maxChain, score, reasons };
	}

	const base = median > 0 ? median * 1.6 : 120_000;
	const delay = clamp(base * profile.delayScale, profile.minDelayMs, 20 * 60_000);
	reasons.push(`总分 ${score.toFixed(2)} ≥ 阈值 ${profile.threshold}（${profile.label}），${Math.round(delay / 1000)}s 后再看`);
	return { action: 'followup', delayMs: Math.round(delay), maxChain: profile.maxChain, score, reasons };
}
