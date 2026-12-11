/**
 * 让宿主里的 ffmpeg 找得到。
 *
 * 为什么需要这一层：dsh-fish-soul 的抽帧（lib/video-frames.js resolveFfmpeg）只查
 * 环境变量 / PATH / winget / 剪映的 `<root>/<版本>/ffmpeg.exe` 四种，而剪映新版把
 * 二进制放在 `<root>/Apps/<版本>/ffmpeg.exe`（多一层 Apps），于是"机器上明明有 ffmpeg，
 * 抽帧还是失败"。这里做的是**只读探测 + 设一个环境变量**，不动宿主任何文件。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const EXE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const MAX_SCAN_DEPTH = 3;

function isFile(p) {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

function listDir(dir) {
	try {
		return readdirSync(dir).sort().reverse();
	} catch {
		return [];
	}
}

/** 在 root 下最多 depth 层找 EXE，返回命中路径（深优先，版本号大优先）。 */
function scan(root, depth, out) {
	if (depth < 0) return out;
	const direct = join(root, EXE);
	if (isFile(direct)) out.push(direct);
	for (const name of listDir(root)) {
		const child = join(root, name);
		try {
			if (!statSync(child).isDirectory()) continue;
		} catch {
			continue;
		}
		scan(child, depth - 1, out);
	}
	return out;
}

function fromPath() {
	const sep = process.platform === 'win32' ? ';' : ':';
	const dirs = String(process.env.PATH ?? '').split(sep).filter(Boolean);
	return dirs.map((d) => join(d, EXE)).filter(isFile);
}

function fromWinget() {
	const base = join(process.env.LOCALAPPDATA ?? homedir(), 'Microsoft', 'WinGet', 'Packages');
	const out = [];
	for (const dir of listDir(base)) {
		if (!/ffmpeg/i.test(dir)) continue;
		scan(join(base, dir), 2, out);
	}
	return out;
}

/** 剪辑软件自带的 ffmpeg：剪映新旧两种布局都扫。 */
function fromBundled() {
	const roots = [
		join('D:', 'App', 'JianyingPro'),
		join('C:', 'Program Files', 'JianyingPro'),
		join('C:', 'Program Files (x86)', 'JianyingPro'),
		join(process.env.LOCALAPPDATA ?? homedir(), 'JianyingPro'),
		join('D:', 'JianyingPro'),
		join(process.env.ProgramFiles ?? 'C:\\Program Files', 'CapCut'),
		join(process.env.LOCALAPPDATA ?? homedir(), 'CapCut')
	];
	const out = [];
	for (const root of roots) scan(root, 2, out);
	return out;
}

function fromWhere() {
	if (process.platform !== 'win32') return [];
	try {
		const text = execFileSync('where', [EXE], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
		return String(text).split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== '' && isFile(s));
	} catch {
		return [];
	}
}

/** 真的能跑吗（-version 退出码 0）。避免挑到 0 字节的占位文件。 */
export function verify(exe, timeout = 8000) {
	if (!exe || !isFile(exe)) return false;
	try {
		execFileSync(exe, ['-hide_banner', '-version'], { timeout, stdio: 'ignore' });
		return true;
	} catch {
		return false;
	}
}

export function candidates({ configured = [], extraRoots = [] } = {}) {
	const list = [];
	const push = (p) => {
		const v = String(p ?? '').trim();
		if (v !== '' && !list.includes(v)) list.push(v);
	};
	push(configured);
	push(process.env.FFMPEG_PATH);
	for (const p of fromPath()) push(p);
	for (const p of fromWinget()) push(p);
	for (const p of fromWhere()) push(p);
	for (const p of fromBundled()) push(p);
	for (const root of extraRoots) for (const p of scan(String(root), MAX_SCAN_DEPTH, [])) push(p);
	return list;
}

/**
 * 找到可用的 ffmpeg 就写进 process.env.FFMPEG_PATH（宿主的 resolveFfmpeg 最先读它）。
 * 已经能用的值不会被覆盖。返回 { path, source, tried }。
 */
export function ensureFfmpegPath({ configured = [], extraRoots = [], log } = {}) {
	const current = String(process.env.FFMPEG_PATH ?? '').trim();
	if (current !== '' && verify(current)) return { path: current, source: 'env', tried: 0 };
	const list = candidates({ configured, extraRoots });
	for (let i = 0; i < list.length; i++) {
		const exe = list[i];
		if (!verify(exe)) continue;
		process.env.FFMPEG_PATH = exe;
		log?.('info', `[fish-extra] ffmpeg 已定位：${exe}`);
		return { path: exe, source: 'probe', tried: i + 1 };
	}
	log?.('warn', '[fish-extra] 没找到可用的 ffmpeg：B站/抖音抽帧会失败（可在扩展设置里填 ffmpegPath）');
	return { path: '', source: 'none', tried: list.length };
}
