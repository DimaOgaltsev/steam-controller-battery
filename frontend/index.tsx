import { definePlugin, ToggleField } from 'millennium';
import { useEffect, useState } from 'react';

/*
 * Controller Battery — wireless gamepad battery badges in the Steam desktop header.
 *
 * Data sources:
 * - Steam's own controller list, window.ControllerStore.m_controllerList (ucBatteryLevel 0..100,
 *   bCharging, bBluetooth/bWireless), updated on SteamInputManager.NotifyControllerBatteryState.
 * - For PlayStation pads, the plugin backend reads the battery straight from HID (backend/padhid.lua).
 *   Over Bluetooth these pads start in a report mode without battery data, and Steam then just
 *   shows a placeholder 100%. The backend can switch them to the full mode (setting "wake").
 *
 * Where we draw: the main Steam window ("SP Desktop_*") is a separate popup, found via
 * g_PopupManager. In its header we find the announcements button (the component whose
 * tooltip is #ViewAnnouncements) by walking the React tree and insert our block before it.
 * If it's missing, we fall back to the notifications bell.
 */

const POLL_MS = 1500;
const HID_POLL_MS = 5000;
const HID_STALE_MS = 30000;
const WAKE_KEY = 'cbh-wake';
const ROOT_ID = 'cbh-root';
const STYLE_ID = 'cbh-style';

// Thresholds and colours
const LOW = 20; // < 20% — red
const MID = 50; // < 50% — yellow
const CRITICAL = 10; // <= 10% and not charging — blinks
const COLOR_OK = '#5ba32b';
const COLOR_MID = '#e5b80b';
const COLOR_LOW = '#e2463c';
const COLOR_CHARGE = '#4fb3ff';
const COLOR_UNKNOWN = '#8b929a';

// Same exclusions as Steam's own Big Picture indicator:
// 4 — Steam Deck, 43 and 100/101/102/120/130 — built-in handheld PC controllers,
// 31/32/46 — internal/virtual types.
const HIDDEN_TYPES = new Set([4, 31, 32, 43, 46, 100, 101, 102, 120, 130]);

// Localization keys used to recognise header buttons (order = priority).
const ANCHOR_TOKENS = ['#ViewAnnouncements', '#ViewNotifications'];

// Gamepad icon colours, one per controller by serial number: picked automatically on first
// sight and kept, or set by hand in the plugin's settings.
// The automatic ones avoid green, yellow and red: those belong to the battery level.
const PAD_PALETTE = ['#c58cff', '#ff7eb6', '#3dd6e6', '#ff9a4d', '#f2f2f2', '#8c9eff'];
// What the settings page offers to pick from.
const PICK_COLORS = [
	...PAD_PALETTE,
	'#4a7dff',
	'#00bfa5',
	'#3ddc5a',
	'#f5d547',
	'#ff4646',
	'#b08968',
];
const COLORS_KEY = 'cbh-pad-colors-v2';
const NAMES_KEY = 'cbh-pad-names'; // serial -> last seen name, for the settings page

type Ctrl = {
	key: string;
	idx: number;
	name: string;
	serial: string;
	level: number;
	charging: boolean;
	known: boolean; // false: the pad doesn't report its battery yet
	source: 'steam' | 'hid';
	tint: string;
};

const w = window as any;

// ---------- data ----------

function hashStr(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
	return h >>> 0;
}

// serial -> colour, persisted in Steam's localStorage so it survives reconnects and restarts
let savedColors: Record<string, string> | null = null;

function loadColors(): Record<string, string> {
	if (savedColors) return savedColors;
	savedColors = {};
	try {
		const v = JSON.parse(w.localStorage?.getItem(COLORS_KEY) ?? '{}');
		if (v && typeof v === 'object') for (const k in v) if (typeof v[k] === 'string') savedColors[k] = v[k];
	} catch {
		/* start with an empty map */
	}
	return savedColors;
}

function saveColors() {
	try {
		w.localStorage?.setItem(COLORS_KEY, JSON.stringify(loadColors()));
	} catch {
		/* keep it for this session at least */
	}
}

/** Set a controller's colour by hand (from the settings page). */
function setPadColor(serial: string, color: string) {
	loadColors()[serial] = color;
	saveColors();
}

let savedNames: Record<string, string> | null = null;

function loadNames(): Record<string, string> {
	if (savedNames) return savedNames;
	savedNames = {};
	try {
		const v = JSON.parse(w.localStorage?.getItem(NAMES_KEY) ?? '{}');
		if (v && typeof v === 'object') for (const k in v) if (typeof v[k] === 'string') savedNames[k] = v[k];
	} catch {
		/* start with an empty map */
	}
	return savedNames;
}

function rememberName(serial: string, name: string) {
	const names = loadNames();
	if (!serial || names[serial] === name) return;
	names[serial] = name;
	try {
		w.localStorage?.setItem(NAMES_KEY, JSON.stringify(names));
	} catch {
		/* not saved */
	}
}

function padColor(key: string, hasSerial: boolean): string {
	const start = hashStr(key) % PAD_PALETTE.length;
	const map = loadColors();
	if (map[key]) return map[key];
	if (!hasSerial) return PAD_PALETTE[start]; // no stable id to remember an automatic colour by
	// a colour no other known controller has, starting from the serial's hash
	const taken = new Set(Object.values(map));
	let p = start;
	for (let n = 0; n < PAD_PALETTE.length && taken.has(PAD_PALETTE[p]); n++) p = (p + 1) % PAD_PALETTE.length;
	map[key] = PAD_PALETTE[p];
	saveColors();
	return map[key];
}

function readControllers(): Ctrl[] {
	if (w.__cbhDemo) {
		const demo = (idx: number, name: string, level: number, charging: boolean, tint: string): Ctrl => ({
			key: `DEMO00${idx}a${idx}7c`,
			idx,
			name,
			serial: `DEMO00${idx}a${idx}7c`,
			level,
			charging,
			known: true,
			source: 'steam',
			tint: loadColors()[`DEMO00${idx}a${idx}7c`] ?? tint,
		});
		return [
			demo(0, 'Demo DualSense', 82, false, '#7aa2ff'),
			demo(1, 'Demo Xbox', 35, false, '#ff7eb6'),
			demo(2, 'Demo 8BitDo', 8, false, '#ff9a4d'),
			demo(3, 'Demo Steam Controller', 15, true, '#c58cff'),
		];
	}
	const list: any[] = w.ControllerStore?.m_controllerList ?? [];
	const out: Ctrl[] = [];
	for (const c of list) {
		if (!c) continue;
		if (HIDDEN_TYPES.has(c.eControllerType)) continue;
		// Wired pads are hidden like in Big Picture, unless they have a battery we can read
		// (a wireless pad put on a cable to charge): those stay, with the charging bolt.
		const wired = !c.bBluetooth && !c.bWireless;
		const level = Number(c.ucBatteryLevel);
		if (!Number.isFinite(level) || level < 0 || level > 100) continue;
		const idx = Number(c.nControllerIndex);
		const serial = String(c.strSerialNumber || '');
		const ctrl: Ctrl = {
			key: serial || `idx${idx}`,
			idx,
			name: String(c.strName || 'Gamepad'),
			serial,
			level: Math.round(level),
			charging: !!c.bCharging,
			known: true,
			source: 'steam',
			tint: padColor(serial || `idx${idx}`, !!serial),
		};
		// PlayStation pad seen over HID: its own report beats Steam's (possibly placeholder) value
		const h = hidFor(serial);
		if (h) {
			if (h.level != null) {
				ctrl.level = h.level;
				ctrl.charging = !!h.charging || (!!h.plugged && !h.full);
				ctrl.source = 'hid';
			} else if (h.mode === 'simple') ctrl.known = false;
		}
		if (wired && ctrl.source !== 'hid' && !c.bCharging) continue;
		if (serial) rememberName(serial, ctrl.name);
		out.push(ctrl);
	}
	return out;
}

// ---------- backend ----------

// `backend.*` calls are checked and wired to the Lua @ffi functions by the Starlight compiler.
declare const backend: {
	cbh_log: (line: string) => Promise<boolean>;
	cbh_hid: (wake: boolean) => Promise<unknown>; // JSON string or the parsed object
};

// ---------- PlayStation pads over HID ----------

type HidPad = {
	serial: string; // Bluetooth MAC as hex, lower case
	family: 'ds5' | 'ds4';
	bt: boolean;
	mode: 'full' | 'simple' | 'none';
	level?: number;
	charging?: boolean;
	full?: boolean;
	plugged?: boolean; // on external power (may still report "discharging" while drained)
	raw?: string; // raw status byte(s), for the journal
	woke?: boolean;
};

let hidPads: HidPad[] = [];
let hidAt = 0; // when hidPads was read
let hidBusy = false;
let hidLastPoll = 0;
let hidNote = ''; // last "not available" reason, logged once

function wakeEnabled(): boolean {
	try {
		return w.localStorage?.getItem(WAKE_KEY) !== '0';
	} catch {
		return true;
	}
}

function hidFor(steamSerial: string): HidPad | null {
	if (!steamSerial || Date.now() - hidAt > HID_STALE_MS) return null;
	const s = steamSerial.toLowerCase();
	// Steam's serial for a DualSense is "DS" + the Bluetooth MAC, which is what HID reports.
	// A pad on a cable may show up twice (USB and Bluetooth): prefer the one with battery data,
	// then the one that says it's charging.
	const rank = (p: HidPad) => (p.level != null ? 2 : 0) + (p.charging || p.plugged ? 1 : 0);
	let best: HidPad | null = null;
	for (const p of hidPads) {
		if (p.serial.length < 6 || !s.includes(p.serial)) continue;
		if (!best || rank(p) > rank(best)) best = p;
	}
	return best;
}

function pollHid(force = false) {
	const now = Date.now();
	if (w.__cbhDemo || hidBusy || (!force && now - hidLastPoll < HID_POLL_MS)) return;
	hidBusy = true;
	hidLastPoll = now;
	Promise.resolve()
		.then(() => backend.cbh_hid(wakeEnabled()))
		.then((res: any) => {
			// Millennium may hand the JSON string over already parsed
			const r = typeof res === 'string' ? JSON.parse(res) : res;
			if (!r || typeof r !== 'object') throw new Error(`unexpected reply: ${String(res)}`);
			if (!r.available) {
				if (r.reason !== hidNote) journal(`HID reader not available: ${r.reason}`);
				hidNote = String(r.reason);
				hidPads = [];
				return;
			}
			hidPads = Array.isArray(r.pads) ? r.pads : [];
			hidAt = Date.now();
			journalHid();
		})
		.catch((e) => {
			const msg = `HID read failed: ${e?.message ?? e}`;
			if (msg !== hidNote) journal(msg);
			hidNote = msg;
		})
		.finally(() => {
			hidBusy = false;
		});
}

// ---------- battery journal (Steam/logs/controller_battery.txt) ----------

const journalState = new Map<string, { obj: any; state: string }>();
let journalStarted = false;

function stamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function journal(line: string) {
	try {
		Promise.resolve(backend.cbh_log(`[${stamp()}] ${line}`)).catch(() => {});
	} catch {
		/* the journal is best effort */
	}
}

const hidJournal = new Map<string, string>();

function journalHid() {
	for (const p of hidPads) {
		const state =
			p.level != null
				? `${p.level}%${p.full ? ' full' : p.charging ? ' charging' : p.plugged ? ' plugged in' : ''} [${p.raw ?? '?'}]`
				: p.mode === 'simple'
					? 'no battery data (simple report mode)'
					: 'no report';
		const key = `${p.serial}/${p.bt ? 'bt' : 'usb'}`;
		if (p.woke) journal(`hid ${key}: switched to the full report mode`);
		if (hidJournal.get(key) !== state) journal(`hid ${key} ${p.family}: ${hidJournal.get(key) ?? '-'} -> ${state}`);
		hidJournal.set(key, state);
	}
}

/**
 * Logs every change of Steam's raw controller data (all controllers, nothing filtered),
 * noting whether the value came with a fresh controller list ("list re-read") or as an
 * update of the same object (a battery event).
 */
function journalTick() {
	if (w.__cbhDemo) return;
	const list: any[] = w.ControllerStore?.m_controllerList ?? [];
	if (!journalStarted) {
		journalStarted = true;
		journal(`plugin started, ${list.length} controller(s) in Steam's list`);
	}
	const seen = new Set<string>();
	for (const c of list) {
		if (!c) continue;
		const key = String(c.strSerialNumber || `idx${c.nControllerIndex}`);
		seen.add(key);
		const conn = c.bBluetooth ? 'bt' : c.bWireless ? 'dongle' : 'usb';
		const state = `${c.ucBatteryLevel}%${c.bCharging ? ' charging' : ''} ${conn}`;
		const prev = journalState.get(key);
		if (!prev) {
			journal(
				`${key} "${c.strName}" idx=${c.nControllerIndex} type=${c.eControllerType} connected: ${state}` +
					` led=${c.nLEDColorR},${c.nLEDColorG},${c.nLEDColorB} sat=${c.flLEDSaturation}`,
			);
		} else if (prev.state !== state) {
			journal(`${key} idx=${c.nControllerIndex}: ${prev.state} -> ${state}${prev.obj !== c ? ' (list re-read)' : ''}`);
		}
		journalState.set(key, { obj: c, state });
	}
	for (const key of [...journalState.keys()]) {
		if (!seen.has(key)) {
			journal(`${key} gone from the list (was ${journalState.get(key)!.state})`);
			journalState.delete(key);
		}
	}
}

function colorFor(c: Ctrl): string {
	if (c.level < LOW) return COLOR_LOW;
	if (c.level < MID) return COLOR_MID;
	return COLOR_OK;
}

// ---------- finding the main window and the spot in its header ----------

function getDesktopWindow(): Window | null {
	const pm = w.g_PopupManager;
	if (!pm?.GetPopups) return null;
	for (const p of pm.GetPopups()) {
		const name: string = p?.GetName?.() ?? p?.m_strName ?? '';
		const win: Window | undefined = p?.window;
		if (name.startsWith('SP Desktop_') && win && !win.closed && win.document?.body) return win;
	}
	return null;
}

function getFiber(el: Element): any {
	for (const k in el) if (k.startsWith('__reactFiber$')) return (el as any)[k];
	return null;
}

const tokenCache = new Map<string, WeakMap<Function, boolean>>();
function typeHasToken(type: any, token: string): boolean {
	const fn: any = typeof type === 'function' ? type : type?.type ?? type?.render;
	if (typeof fn !== 'function') return false;
	let cache = tokenCache.get(token);
	if (!cache) tokenCache.set(token, (cache = new WeakMap()));
	let hit = cache.get(fn);
	if (hit === undefined) {
		try {
			hit = Function.prototype.toString.call(fn).includes(token);
		} catch {
			hit = false;
		}
		cache.set(fn, hit);
	}
	return hit;
}

function firstHostElement(fiber: any, doc: Document): HTMLElement | null {
	const stack = [fiber.child];
	while (stack.length) {
		const f = stack.pop();
		if (!f) continue;
		const node = f.stateNode;
		if (node && node.nodeType === 1 && node.ownerDocument === doc) return node as HTMLElement;
		stack.push(f.sibling, f.child); // child is processed first
	}
	return null;
}

const HOST_ROOT = 3; // React fiber tags
const HOST_PORTAL = 4;

type Anchor = { el: HTMLElement; primary: boolean };

function findAnchor(doc: Document): Anchor | null {
	// Any React-owned DOM node of the window is our entry point into the tree.
	let start: any = null;
	const all = doc.body.getElementsByTagName('*');
	for (let i = 0; i < all.length && i < 500 && !start; i++) start = getFiber(all[i]);
	if (!start) return null;
	let root = start;
	while (root.return) root = root.return;
	// __reactFiber$ may point at a stale (alternate) copy — switch to the live tree.
	if (root.tag === HOST_ROOT && root.stateNode?.current) root = root.stateNode.current;

	const found: (HTMLElement | null)[] = ANCHOR_TOKENS.map((): HTMLElement | null => null);
	const stack = [root];
	let visited = 0;
	while (stack.length && visited < 300000) {
		const f = stack.pop();
		if (!f) continue;
		visited++;
		stack.push(f.sibling);
		// All Steam windows are portals of one React tree. Only descend into our window's portal.
		if (f.tag === HOST_PORTAL && f.stateNode?.containerInfo?.ownerDocument !== doc) continue;
		for (let t = 0; t < ANCHOR_TOKENS.length; t++) {
			if (!found[t] && f.type && typeHasToken(f.type, ANCHOR_TOKENS[t])) {
				const el = firstHostElement(f, doc);
				if (el && el.isConnected && el.parentElement) found[t] = el;
			}
		}
		if (found[0]) break;
		stack.push(f.child);
	}
	for (let t = 0; t < found.length; t++) {
		const el = found[t];
		if (el) return { el, primary: t === 0 };
	}
	return null;
}

// ---------- rendering ----------

const CSS = `
#${ROOT_ID}{display:flex;align-items:stretch;gap:4px;margin-right:6px;box-sizing:border-box;
  user-select:none;-webkit-app-region:no-drag}
#${ROOT_ID} .cbh-chip{display:flex;align-items:center;padding:0 6px;border-radius:2px;cursor:pointer;
  background:rgba(61,68,80,.75);color:#dcdedf}
#${ROOT_ID} .cbh-chip:hover{background:rgba(103,112,123,.6)}
#${ROOT_ID} .cbh-chip svg{display:block;flex:none}
#${ROOT_ID} .cbh-crit .cbh-bat{animation:cbh-blink 1s ease-in-out infinite}
@keyframes cbh-blink{50%{opacity:.35}}
`;

function ensureStyle(doc: Document) {
	if (doc.getElementById(STYLE_ID)) return;
	const s = doc.createElement('style');
	s.id = STYLE_ID;
	s.textContent = CSS;
	(doc.head ?? doc.documentElement).appendChild(s);
}

const PAD_PATH =
	'M6.5 1h11C21 1 23.5 4.2 23.9 9.5c.3 4.3-.6 7.5-2.9 7.5-1.7 0-2.6-1.4-3.6-3H6.6c-1 1.6-1.9 3-3.6 3C.7 17-.2 13.8.1 9.5.5 4.2 3 1 6.5 1Zm-1 4v2h-2v2h2v2h2V9h2V7h-2V5h-2Zm12 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Zm-2.5 2.6a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z';

const PAD_SVG = `<svg width="16" height="12" viewBox="0 0 24 18" fill="currentColor"><path d="${PAD_PATH}"/></svg>`;

/**
 * Compact badge like Big Picture's: left half of a gamepad + a vertical battery on the right.
 * viewBox 20×18: gamepad 18×13.5 clipped at x=9.5, battery x 12.2–18.3, y 0.8–16.3.
 * The gamepad half is tinted per controller; the exact percentage is in the hover tooltip.
 */
function chipSvg(c: Ctrl, color: string): string {
	const innerTop = 3.8;
	const innerH = 11.9; // height of the battery's inner area
	const fh = !c.known ? 0 : c.level > 0 ? Math.max(1, (innerH * c.level) / 100) : 0;
	const clipId = `cbh-clip-${c.idx}`;
	const bolt = !c.known
		? `<text x="15.25" y="13.6" text-anchor="middle" font-size="9" font-weight="700" font-family="Arial,sans-serif" fill="${color}">?</text>`
		: c.charging
			? `<path d="M16.2 5.2 13.4 10h1.9l-.9 4.2 3-5.1h-1.9l.7-3.9Z" fill="#fff" stroke="#1b2838" stroke-width=".5"/>`
			: '';
	return (
		`<svg width="20" height="18" viewBox="0 0 20 18">` +
		`<defs><clipPath id="${clipId}"><rect x="0" y="0" width="9.5" height="18"/></clipPath></defs>` +
		`<g clip-path="url(#${clipId})"><path transform="translate(0 2.5) scale(.75)" d="${PAD_PATH}" fill="${c.tint || 'currentColor'}"/></g>` +
		`<g class="cbh-bat">` +
		`<rect x="13.75" y=".8" width="3" height="1.8" rx=".5" fill="${color}"/>` +
		`<rect x="12.2" y="3.2" width="6.1" height="13.1" rx="1.4" fill="none" stroke="${color}" stroke-width="1.2"/>` +
		`<rect x="12.8" y="${(innerTop + innerH - fh).toFixed(2)}" width="4.9" height="${fh.toFixed(2)}" rx=".7" fill="${color}"/>` +
		bolt +
		`</g></svg>`
	);
}

function render(root: HTMLElement, ctrls: Ctrl[]) {
	const doc = root.ownerDocument;
	root.textContent = '';
	for (const c of ctrls) {
		const color = !c.known ? COLOR_UNKNOWN : c.charging ? COLOR_CHARGE : colorFor(c);
		const chip = doc.createElement('div');
		chip.className = 'cbh-chip';
		chip.dataset.key = c.key;
		if (c.known && !c.charging && c.level <= CRITICAL) chip.classList.add('cbh-crit');
		const id = c.serial ? ` (…${c.serial.slice(-4)})` : '';
		chip.title = c.known
			? `${c.name}${id}: ${c.level}%${c.charging ? ' — charging' : ''}`
			: `${c.name}${id}: battery level unknown — the pad doesn't report it in its current mode`;
		chip.innerHTML = chipSvg(c, color);
		root.appendChild(chip);
	}
	root.style.display = ctrls.length ? 'flex' : 'none';
}

// ---------- right-click menu ----------

const MENU_ID = 'cbh-menu';
let lastCtrls: Ctrl[] = [];
let menuKey = ''; // controller the open menu is about
let menuSig = '';

function battText(c: Ctrl | undefined): string {
	if (!c) return 'not connected';
	if (!c.known) return 'battery unknown';
	return `${c.level}%${c.charging ? ', charging' : ''}`;
}

// The menu is its own small Steam popup window, like Steam's own context menus: the store /
// library area is a separate browser view drawn over the main window, so anything placed in
// the main window's DOM below the header would be hidden behind it.
const MENU_NAME = 'ControllerBatteryMenu';
const MENU_W = 168;
// Steam popup creation flags: Hidden | NoTaskbarIcon | AlwaysOnTop | NoMinimize. (PopUpMenuHint
// makes window.open fail from a plugin.) It's created hidden, moved under the cursor, then shown:
// window.open can't place a window on a monitor left of / above the primary one.
// + Composited (transparent until the menu is drawn at its size, no flash) + IgnoreSavedSize
const MENU_FLAGS = 2 | 8 | 8192 | 32768 | 131072;
const MENU_CSS = `
html,body{margin:0;background:#3d4450;overflow:hidden}
#cbh-menu{padding:6px 0 4px;color:#dcdedf;font:12px "Motiva Sans",Arial,Helvetica,sans-serif;user-select:none;
  background:#3d4450;border:1px solid rgba(0,0,0,.35);box-sizing:border-box}
#cbh-menu .cbh-m-head{padding:0 8px 5px}
#cbh-menu .cbh-m-title{font-weight:700;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#cbh-menu .cbh-m-sub{font-size:11px;opacity:.75;margin-top:1px}
#cbh-menu .cbh-m-swatches{display:flex;flex-wrap:wrap;gap:4px;padding:2px 8px 6px;align-items:center}
#cbh-menu .cbh-m-swatch{width:13px;height:13px;border-radius:3px;cursor:pointer;box-sizing:border-box;
  border:2px solid transparent;box-shadow:0 0 0 1px rgba(0,0,0,.45)}
#cbh-menu .cbh-m-swatch.cbh-on{border-color:#fff}
#cbh-menu .cbh-m-custom{width:18px;height:15px;padding:0;border:none;background:none;cursor:pointer}
#cbh-menu .cbh-m-item{display:flex;align-items:center;gap:6px;padding:4px 8px;cursor:pointer}
#cbh-menu .cbh-m-item:hover{background:#4f5866;color:#fff}
#cbh-menu .cbh-m-item input{margin:0;width:12px;height:12px;cursor:pointer}
#cbh-menu .cbh-m-sep{height:1px;background:rgba(255,255,255,.08);margin:3px 0}
`;

let menuWin: Window | null = null;
let menuH = 120; // last fitted height: the next menu opens at it right away
let pickerOpen = false; // the native colour picker takes focus; don't close the menu for it
let menuClosed = { key: '', at: 0 }; // so a click on the same badge closes the menu, not reopens it

function closeMenu() {
	if (menuKey) menuClosed = { key: menuKey, at: Date.now() };
	const win = menuWin;
	menuWin = null;
	menuKey = '';
	menuSig = '';
	pickerOpen = false;
	if (win && !win.closed) {
		try {
			win.close();
		} catch {
			/* already gone */
		}
	}
}

function menuElement(): HTMLElement | null {
	return menuWin && !menuWin.closed ? menuWin.document.getElementById(MENU_ID) : null;
}

function fitMenu() {
	const el = menuElement();
	if (!el || !menuWin) return;
	const h = Math.ceil(el.offsetHeight);
	if (h > 20) menuH = h;
	try {
		(menuWin as any).SteamClient?.Window?.ResizeTo?.(MENU_W, h, true);
	} catch {
		menuWin.resizeTo(MENU_W, h);
	}
}

/** (Re)draw the menu; returns false when nothing changed. */
function renderMenu(menu: HTMLElement): boolean {
	const doc = menu.ownerDocument;
	const c = lastCtrls.find((x) => x.key === menuKey);
	const name = c?.name ?? loadNames()[menuKey] ?? 'Gamepad';
	const current = c?.tint ?? loadColors()[menuKey] ?? '#dcdedf';
	const sig = JSON.stringify([c ?? null, current, overlaySerials().includes(menuKey)]);
	if (sig === menuSig) return false;
	menuSig = sig;
	menu.textContent = '';

	const el = (tag: string, cls: string, text?: string) => {
		const e = doc.createElement(tag);
		e.className = cls;
		if (text != null) e.textContent = text;
		return e;
	};
	const head = el('div', 'cbh-m-head');
	const title = el('div', 'cbh-m-title', name.replace(/ Wireless Controller$/, ''));
	title.title = `${name} …${menuKey.slice(-4)}`;
	head.appendChild(title);
	head.appendChild(el('div', 'cbh-m-sub', battText(c)));
	menu.appendChild(head);

	const sw = el('div', 'cbh-m-swatches');
	for (const color of PICK_COLORS) {
		const s = el('div', 'cbh-m-swatch' + (color.toLowerCase() === current.toLowerCase() ? ' cbh-on' : ''));
		s.style.background = color;
		s.title = color;
		s.addEventListener('click', () => pickColor(color));
		sw.appendChild(s);
	}
	const custom = doc.createElement('input');
	custom.type = 'color';
	custom.className = 'cbh-m-custom';
	custom.title = 'Any colour';
	custom.value = /^#[0-9a-f]{6}$/i.test(current) ? current : '#dcdedf';
	// 'change' fires once the picker closes; re-rendering on every 'input' would detach the picker
	custom.addEventListener('click', () => {
		pickerOpen = true;
	});
	custom.addEventListener('change', () => {
		pickerOpen = false;
		pickColor(custom.value);
	});
	sw.appendChild(custom);
	menu.appendChild(sw);

	const on = overlaySerials().includes(menuKey);
	const item = el('label', 'cbh-m-item');
	const box = doc.createElement('input');
	box.type = 'checkbox';
	box.checked = on;
	box.addEventListener('change', () => {
		setOverlay(menuKey, box.checked);
		menuSig = '';
		tick();
	});
	item.appendChild(box);
	item.appendChild(doc.createTextNode('Window on top'));
	menu.appendChild(item);

	menu.appendChild(el('div', 'cbh-m-sep'));
	const settings = el('div', 'cbh-m-item cbh-m-link', 'Controller settings…');
	settings.addEventListener('click', () => {
		closeMenu();
		openControllerSettings();
	});
	menu.appendChild(settings);
	return true;
}

function pickColor(color: string) {
	if (!menuKey) return;
	setPadColor(menuKey, color);
	lastSig = '';
	menuSig = '';
	tick();
}

/**
 * Open the menu at a screen position (as MouseEvent.screenX/Y). `bounds` is the screen area of
 * the window the click came from, to keep the menu inside it.
 */
function openMenu(sx: number, sy: number, key: string, bounds?: { left: number; right: number }) {
	closeMenu();
	menuKey = key;
	let left = Math.round(sx);
	if (bounds) left = Math.max(bounds.left, Math.min(left, Math.round(bounds.right - MENU_W - 4)));
	const top = Math.round(sy);
	const win: Window | null = w.open(
		`about:blank?createflags=${MENU_FLAGS}`,
		MENU_NAME,
		`width=${MENU_W},height=${menuH},left=40,top=40,resizeable,status=0,toolbar=0,menubar=0,location=0`,
	);
	if (!win) {
		console.warn('[ControllerBattery] could not open the menu window');
		return;
	}
	win.document.write(
		`<!DOCTYPE html><html><head><title>Controller Battery menu</title><style>${MENU_CSS}</style></head>` +
			`<body><div id="${MENU_ID}"></div></body></html>`,
	);
	win.document.close();
	menuWin = win;
	renderMenu(win.document.getElementById(MENU_ID)!);
	fitMenu();
	const sw = (win as any).SteamClient?.Window;
	try {
		sw?.MoveTo?.(left, top, win.devicePixelRatio || 1);
	} catch (e) {
		console.warn('[ControllerBattery] could not place the menu', e);
	}
	// It was created hidden: show it only once the resize and the move have reached the native
	// window, or the default-size window flashes first.
	setTimeout(() => {
		if (menuWin !== win) return;
		fitMenu();
		// (setTimeout, not requestAnimationFrame: a hidden window draws no frames)
		setTimeout(() => {
			if (menuWin !== win) return;
			try {
				sw?.ShowWindow?.();
			} catch {
				/* shown by default on some builds */
			}
			try {
				win.focus();
			} catch {
				/* not focusable */
			}
		}, 30);
	}, 50);
	// Clicking anywhere else takes the focus away: that closes it, like any menu. Escape too.
	// ignore the focus shuffle right after opening
	const openedAt = Date.now() + 100;
	win.addEventListener('blur', () => {
		if (!pickerOpen && menuWin === win && Date.now() - openedAt > 400) closeMenu();
	});
	win.addEventListener('focus', () => {
		pickerOpen = false;
	});
	win.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') closeMenu();
	});
	win.addEventListener('contextmenu', (e) => e.preventDefault());
}

function openControllerSettings() {
	try {
		w.SteamClient?.URL?.ExecuteSteamURL?.('steam://settings/controller');
	} catch (e) {
		console.warn('[ControllerBattery] open settings failed', e);
	}
}

// ---------- small always-on-top window ----------

const OVERLAY_KEY = 'cbh-overlay'; // serials shown in the window
const OVERLAY_POS_KEY = 'cbh-overlay-pos'; // Steam's window restore details
const OVERLAY_NAME = 'ControllerBatteryOverlay';
const OVERLAY_W = 124;
// Steam popup creation flags: NoTaskbarIcon | Composited (transparent background) |
// AlwaysOnTop | NoWindowShadow | NoMinimize
const OVERLAY_FLAGS = 8 | 256 | 8192 | 16384 | 32768;

let overlayWin: Window | null = null;
let overlaySig = '';
let overlayPosAt = 0;

function overlaySerials(): string[] {
	try {
		const v = JSON.parse(w.localStorage?.getItem(OVERLAY_KEY) ?? '[]');
		return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
	} catch {
		return [];
	}
}

function setOverlay(key: string, on: boolean) {
	const list = overlaySerials().filter((k) => k !== key);
	if (on) list.push(key);
	try {
		w.localStorage?.setItem(OVERLAY_KEY, JSON.stringify(list));
	} catch {
		/* not saved */
	}
}

// The page background is transparent (the window is created Composited); the panel fades
// when the mouse isn't over it. No -webkit-app-region:drag: a drag region gets no mouse events,
// so :hover would never fire there. The window is dragged from JS instead.
const OVERLAY_CSS = `
html,body{margin:0;overflow:hidden;background:transparent;color:#dcdedf;
  font:12px "Motiva Sans",Arial,Helvetica,sans-serif;user-select:none;cursor:move}
#box{position:relative;padding:5px 20px 5px 8px;display:flex;flex-direction:column;gap:3px;box-sizing:border-box;
  background:rgba(23,26,33,.94);border:1px solid #2a3039;border-radius:4px;
  opacity:.45;transition:opacity .2s}
body:hover #box{opacity:1}
.row{display:flex;align-items:center;gap:7px;height:20px}
.row.off{opacity:.45}
.row svg{flex:none;display:block}
.pct{font-weight:700;min-width:32px;text-align:right}
.x{position:absolute;top:3px;right:5px;font-size:11px;line-height:1;opacity:0;cursor:pointer}
body:hover .x{opacity:.6}
.x:hover{opacity:1!important}
.crit .bar{animation:b 1s ease-in-out infinite}
@keyframes b{50%{opacity:.35}}
`;

/** Horizontal battery for the window: outline, fill and an optional bolt. */
function barSvg(c: Ctrl | undefined, color: string): string {
	const level = c && c.known ? c.level : 0;
	const fw = level > 0 ? Math.max(1, (24 * level) / 100) : 0;
	const bolt = c?.charging
		? `<path d="M15 2.2 11.6 7.2h2.3l-1.1 4.6 3.6-5.6h-2.3l.9-4Z" fill="#fff" stroke="#171a21" stroke-width=".5"/>`
		: '';
	return (
		`<svg class="bar" width="30" height="14" viewBox="0 0 30 14">` +
		`<rect x=".6" y=".6" width="26" height="12.8" rx="2" fill="none" stroke="${color}" stroke-width="1.2"/>` +
		`<rect x="27.2" y="4.2" width="2.2" height="5.6" rx=".6" fill="${color}"/>` +
		`<rect x="1.6" y="1.6" width="${fw.toFixed(2)}" height="10.8" rx="1" fill="${color}"/>` +
		bolt +
		`</svg>`
	);
}

/** Rows for the pads that are turned on; '' when none of them is. */
function overlayHtml(keys: string[]): string {
	const names = loadNames();
	const on = keys.filter((k) => lastCtrls.some((x) => x.key === k));
	if (!on.length) return '';
	const rows = on.map((k) => {
		const c = lastCtrls.find((x) => x.key === k);
		const name = (c?.name ?? names[k] ?? 'Gamepad').replace(/ Wireless Controller$/, '');
		const tint = c?.tint ?? loadColors()[k] ?? '#dcdedf';
		const color = !c || !c.known ? COLOR_UNKNOWN : c.charging ? COLOR_CHARGE : colorFor(c);
		const pct = !c ? 'off' : c.known ? `${c.level}%` : '?';
		const crit = c && c.known && !c.charging && c.level <= CRITICAL;
		const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
		return (
			`<div class="row${c ? '' : ' off'}${crit ? ' crit' : ''}" title="${esc(`${name} …${k.slice(-4)}`)}">` +
			`<svg width="18" height="14" viewBox="0 0 24 18"><path d="${PAD_PATH}" fill="${tint}"/></svg>` +
			barSvg(c, color) +
			`<span class="pct" style="color:${color}">${pct}</span>` +
			`</div>`
		);
	});
	return `<div id="box"><div class="x" id="x" title="Close">✕</div>${rows.join('')}</div>`;
}

function closeOverlay() {
	const win = overlayWin;
	overlayWin = null;
	overlaySig = '';
	if (win && !win.closed) {
		saveOverlayPos(win, true);
		try {
			win.close();
		} catch {
			/* already gone */
		}
	}
}

function saveOverlayPos(win: Window, now = false) {
	if (!now && Date.now() - overlayPosAt < 5000) return;
	overlayPosAt = Date.now();
	try {
		(win as any).SteamClient?.Window?.GetWindowRestoreDetails?.().then((d: string) => {
			if (d) w.localStorage?.setItem(OVERLAY_POS_KEY, d);
		});
	} catch {
		/* position just isn't remembered */
	}
}

function openOverlay(): Window | null {
	const win: Window | null = w.open(
		`about:blank?createflags=${OVERLAY_FLAGS}`,
		OVERLAY_NAME,
		`width=${OVERLAY_W},height=40,left=40,top=40,resizeable,status=0,toolbar=0,menubar=0,location=0`,
	);
	if (!win) {
		console.warn('[ControllerBattery] could not open the overlay window');
		return null;
	}
	win.document.write(
		`<!DOCTYPE html><html><head><title>Controller Battery</title><style>${OVERLAY_CSS}</style></head><body></body></html>`,
	);
	win.document.close();
	try {
		const pos = w.localStorage?.getItem(OVERLAY_POS_KEY);
		if (pos) (win as any).SteamClient?.Window?.RestoreWindowSizeAndPosition?.(pos);
	} catch {
		/* default position */
	}
	// Drag the window by any spot of it (see OVERLAY_CSS for why not -webkit-app-region).
	const doc = win.document;
	let drag: { dx: number; dy: number; id: number } | null = null;
	doc.addEventListener('pointerdown', (e) => {
		if (e.button !== 0 || (e.target as Element)?.id === 'x') return;
		drag = { dx: e.screenX - win.screenX, dy: e.screenY - win.screenY, id: e.pointerId };
		try {
			doc.documentElement.setPointerCapture(e.pointerId);
		} catch {
			/* moves still work while the cursor stays inside */
		}
	});
	doc.addEventListener('pointermove', (e) => {
		if (!drag || e.pointerId !== drag.id) return;
		const x = Math.round(e.screenX - drag.dx),
			y = Math.round(e.screenY - drag.dy);
		try {
			(win as any).SteamClient?.Window?.MoveTo?.(x, y, win.devicePixelRatio || 1);
		} catch {
			win.moveTo(x, y);
		}
	});
	const endDrag = (e: PointerEvent) => {
		if (!drag || e.pointerId !== drag.id) return;
		drag = null;
		saveOverlayPos(win, true);
	};
	doc.addEventListener('pointerup', endDrag);
	doc.addEventListener('pointercancel', endDrag);
	// closing it (✕) turns the window off for every pad in it
	win.document.addEventListener('click', (e) => {
		if ((e.target as Element)?.id === 'x') {
			try {
				w.localStorage?.setItem(OVERLAY_KEY, '[]');
			} catch {
				/* ignore */
			}
			closeOverlay();
		}
	});
	return win;
}

function updateOverlay() {
	const keys = overlaySerials();
	if (!keys.length) {
		if (overlayWin) closeOverlay();
		return;
	}
	if ((!overlayWin || overlayWin.closed) && overlayHtml(keys)) {
		overlayWin = openOverlay();
		overlaySig = '';
		if (!overlayWin) return;
	}
	if (!overlayWin || overlayWin.closed) return;
	const html = overlayHtml(keys);
	if (!html) {
		// none of its pads is on: hide it until one comes back (the setting stays)
		if (overlayWin) closeOverlay();
		return;
	}
	if (html !== overlaySig) {
		overlaySig = html;
		overlayWin.document.body.innerHTML = html;
		const h = Math.ceil((overlayWin.document.getElementById('box') as HTMLElement | null)?.offsetHeight ?? 40);
		try {
			(overlayWin as any).SteamClient?.Window?.ResizeTo?.(OVERLAY_W, h, true);
		} catch {
			overlayWin.resizeTo(OVERLAY_W, h);
		}
	}
	saveOverlayPos(overlayWin);
}

// ---------- loop ----------

let anchor: HTMLElement | null = null;
let anchorPrimary = false; // true — announcements button, false — fallback (notifications bell)
let lastSig = '';
let lastSearch = 0;

function matchHeight(root: HTMLElement, a: HTMLElement) {
	const win = a.ownerDocument.defaultView;
	if (!win) return;
	// the button may be wrapped in a tooltip — use the first visible block with a height
	let el: HTMLElement | null = a;
	for (let i = 0; i < 3 && el; i++, el = el.firstElementChild as HTMLElement | null) {
		const h = el.getBoundingClientRect().height;
		if (h > 8) {
			root.style.height = `${Math.round(h)}px`;
			return;
		}
	}
}

function tick() {
	try {
		journalTick();
		pollHid();
		const ctrls = readControllers();
		lastCtrls = ctrls;
		updateOverlay();
		const menu = menuElement();
		if (menu && renderMenu(menu)) fitMenu();
		const win = getDesktopWindow();
		if (!win) return;
		const doc = win.document;
		let root = doc.getElementById(ROOT_ID) as HTMLElement | null;

		// Look for our spot in the header if we have none, or only the fallback (bell).
		// No spot — search every 3 s; fallback in use — every 15 s.
		const anchorOk = !!anchor && anchor.isConnected && anchor.ownerDocument === doc;
		const now = Date.now();
		if ((!anchorOk || !anchorPrimary) && now - lastSearch >= (anchorOk ? 15000 : 3000)) {
			lastSearch = now;
			const a = findAnchor(doc);
			if (a) {
				anchor = a.el;
				anchorPrimary = a.primary;
			} else if (!anchorOk) anchor = null;
		}
		if (!anchor || !anchor.isConnected || anchor.ownerDocument !== doc || !anchor.parentElement) return;

		if (!root) {
			root = doc.createElement('div');
			root.id = ROOT_ID;
			// Click (left or right) on a badge opens its menu under the badge; a second click closes it.
			const onChip = (e: MouseEvent) => {
				const chip = (e.target as Element)?.closest?.('.cbh-chip') as HTMLElement | null;
				const key = chip?.dataset.key;
				if (!chip || !key) return;
				e.preventDefault();
				e.stopPropagation();
				if (menuKey === key && menuWin && !menuWin.closed) return closeMenu();
				// the press already took focus from the menu and closed it: that was a "close" click
				if (menuClosed.key === key && Date.now() - menuClosed.at < 400) return;
				const dw = chip.ownerDocument.defaultView;
				if (!dw) return;
				const r = chip.getBoundingClientRect();
				openMenu(dw.screenX + r.left, dw.screenY + r.bottom + 2, key, {
					left: dw.screenX,
					right: dw.screenX + dw.outerWidth,
				});
			};
			root.addEventListener('click', onChip);
			root.addEventListener('contextmenu', onChip);
		}
		if (root.nextElementSibling !== anchor) {
			ensureStyle(doc);
			anchor.parentElement.insertBefore(root, anchor);
			lastSig = '';
		}

		const sig = JSON.stringify(ctrls);
		if (sig !== lastSig) {
			lastSig = sig;
			render(root, ctrls);
			matchHeight(root, anchor);
		}
	} catch (e) {
		console.error('[ControllerBattery] tick failed', e);
	}
}

/** Demo pads (window.__cbhDemo) must not leave their colours or window entries behind. */
function forgetDemoPads() {
	if (w.__cbhDemo) return;
	const isDemo = (k: string) => k.startsWith('DEMO00');
	const list = overlaySerials();
	if (list.some(isDemo)) {
		try {
			w.localStorage?.setItem(OVERLAY_KEY, JSON.stringify(list.filter((k) => !isDemo(k))));
		} catch {
			/* ignore */
		}
	}
	const colors = loadColors();
	if (Object.keys(colors).some(isDemo)) {
		for (const k of Object.keys(colors)) if (isDemo(k)) delete colors[k];
		saveColors();
	}
}

function start() {
	forgetDemoPads();
	if (w.__cbhTimer) clearInterval(w.__cbhTimer);
	w.__cbhTimer = setInterval(tick, POLL_MS);
	tick();
	console.log('[ControllerBattery] started');
}

function stop() {
	if (w.__cbhTimer) clearInterval(w.__cbhTimer);
	w.__cbhTimer = undefined;
	closeMenu();
	closeOverlay();
	const doc = getDesktopWindow()?.document;
	doc?.getElementById(ROOT_ID)?.remove();
	doc?.getElementById(STYLE_ID)?.remove();
	anchor = null;
	anchorPrimary = false;
	lastSig = '';
	journalState.clear();
	journalStarted = false;
	console.log('[ControllerBattery] stopped');
}

// ---------- settings page in Millennium ----------

/** One row per controller: its badge colour, with swatches and a free colour picker. */
const PadColors = () => {
	const [, setRev] = useState(0);
	const refresh = () => setRev((r) => r + 1);
	useEffect(() => {
		const t = setInterval(refresh, 2000); // pads come and go
		return () => clearInterval(t);
	}, []);

	const live = w.__cbhDemo ? [] : readControllers().filter((c) => c.serial);
	const colors = loadColors();
	const rows: { serial: string; name: string; status: string }[] = live.map((c) => ({
		serial: c.serial,
		name: c.name,
		status: c.known ? `${c.level}%${c.charging ? ', charging' : ''}` : 'battery unknown',
	}));
	if (!rows.length) return <p>No gamepads on. Turn one on to pick its colour.</p>;

	const pick = (serial: string, color: string) => {
		setPadColor(serial, color);
		refresh();
	};
	const swatch = (serial: string, color: string, current: string) => (
		<div
			key={color}
			title={color}
			onClick={() => pick(serial, color)}
			style={{
				width: 18,
				height: 18,
				borderRadius: 4,
				background: color,
				cursor: 'pointer',
				boxSizing: 'border-box',
				border: color.toLowerCase() === current.toLowerCase() ? '2px solid #fff' : '2px solid transparent',
				boxShadow: '0 0 0 1px rgba(0,0,0,.5)',
			}}
		/>
	);

	return (
		<div style={{ display: 'flex', flexDirection: 'column', gap: 10, margin: '8px 0 16px' }}>
			{rows.map((r) => {
				const current = colors[r.serial] ?? '#dcdedf';
				return (
					<div key={r.serial} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
						<span
							style={{ display: 'flex', color: current }}
							dangerouslySetInnerHTML={{ __html: PAD_SVG.replace('width="16" height="12"', 'width="24" height="18"') }}
						/>
						<div style={{ minWidth: 220 }}>
							<div>
								{r.name} <span style={{ opacity: 0.6 }}>…{r.serial.slice(-4)}</span>
							</div>
							<div style={{ fontSize: 12, opacity: 0.6 }}>{r.status}</div>
						</div>
						<div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
							{PICK_COLORS.map((c) => swatch(r.serial, c, current))}
							<input
								type="color"
								title="Any colour"
								value={/^#[0-9a-f]{6}$/i.test(current) ? current : '#dcdedf'}
								onChange={(e: any) => pick(r.serial, String(e.target.value))}
								style={{ width: 26, height: 20, padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
							/>
						</div>
					</div>
				);
			})}
		</div>
	);
};

const Settings = () => {
	const [wake, setWake] = useState(wakeEnabled());
	return (
		<div style={{ lineHeight: 1.5 }}>
			<p>Wireless gamepad battery levels are shown in the Steam top bar, left of the announcements button.</p>
			<p>
				Green — {MID}% and above, yellow — {LOW}–{MID - 1}%, red — below {LOW}%, blue with a bolt — charging. At{' '}
				{CRITICAL}% and below the battery blinks. A grey battery with a question mark means the pad doesn't report its
				level yet.
			</p>
			<p>
				Each gamepad's icon has its own colour, tied to its serial number: picked automatically the first time the pad
				is seen and kept across reconnects and Steam restarts. Pick your own below. Hover a badge to see the gamepad's
				name, serial ending and exact percentage. Click a badge for its menu: colour, a small always-on-top window
				with its charge, and Steam's controller settings.
			</p>
			<PadColors />
			<ToggleField
				label="Wake up battery reporting on PlayStation pads"
				description={
					'Over Bluetooth a DualSense or DualShock 4 starts in a mode without battery data, so Steam shows a ' +
					'placeholder 100%. With this on, the plugin switches the pad to its full mode, as Steam and most games ' +
					'do. Games that read the pad through DirectInput without Steam Input may stop seeing it until the pad ' +
					'is turned off and on again.'
				}
				checked={wake}
				onChange={(v: boolean) => {
					setWake(v);
					try {
						w.localStorage?.setItem(WAKE_KEY, v ? '1' : '0');
					} catch {
						/* not saved */
					}
					pollHid(true);
				}}
			/>
			<p>Battery changes are logged to Steam/logs/controller_battery.txt.</p>
		</div>
	);
};

export default definePlugin(() => {
	start();
	return {
		title: 'Controller Battery',
		icon: <span style={{ display: 'flex', marginRight: 5 }} dangerouslySetInnerHTML={{ __html: PAD_SVG }} />,
		content: <Settings />,
		onDismount: stop,
	};
});
