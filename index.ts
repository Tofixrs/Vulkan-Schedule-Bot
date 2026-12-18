import { parse, type HTMLElement } from "node-html-parser";
import {
	DEFAULT_DAY_NAMES,
	DEFAULT_HOURS,
	MIN_LESSONS,
	REQUEST_TIMEOUT_MS,
} from "./constants.js";
import { renderPlainSchedule, renderSchedule } from "./renderer.js";
import { LessonType } from "./types.js";
import type {
	Difference,
	Group,
	GroupDifference,
	Lesson,
	LessonDiff,
	ScheduleMeta,
} from "./types.js";

interface ClassState {
	hash: number | null;
	schedule: Lesson[][];
}

type State = Record<string, ClassState>;

interface ClassConfig {
	name: string;
	webhooks: string[];
}

const LOG_URL = Bun.env.LOG_URL ?? Bun.env.LOG_WEBHOOK;
const LOG_PING_ID = Bun.env.LOG_PING_ID ?? "";
const WEBHOOKS = (Bun.env.WEBHOOKS ?? Bun.env.ANNOUNCE_URL ?? "")
	.split(/[\n,]/)
	.map((value) => value.trim())
	.filter(Boolean);

let state: State = {};

const rawState: unknown = await Bun.file("./state.json")
	.json()
	.catch(() => null);
if (rawState && typeof rawState === "object" && !Array.isArray(rawState)) {
	state = rawState as State;
}

const listCache: { etag: string | null; links: Map<string, string> } = {
	etag: null,
	links: new Map(),
};
const scheduleEtags = new Map<string, string | null>();

function requiredEnv(name: string): string {
	const value = Bun.env[name];
	if (!value) throw new Error(`Missing required environment variable: ${name}`);
	return value;
}

function parseClassConfig(): ClassConfig[] {
	const raw = (Bun.env.CLASS_WEBHOOKS ?? "").trim();
	if (!raw) {
		const name = requiredEnv("CLASS").trim();
		return [{ name, webhooks: WEBHOOKS }];
	}

	const classes = new Map<string, string[]>();
	for (const entry of raw.replace(/\\n/g, "\n").split(/[\n;]/)) {
		const line = entry.trim();
		if (!line || line.startsWith("#")) continue;

		const separator = line.indexOf("=");
		if (separator === -1) {
			throw new Error(
				`Invalid CLASS_WEBHOOKS entry (expected CLASS=webhook): ${line}`,
			);
		}

		const name = line.slice(0, separator).trim();
		const webhooks = line
			.slice(separator + 1)
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);

		if (!name || webhooks.length === 0) {
			throw new Error(
				`Invalid CLASS_WEBHOOKS entry (expected CLASS=webhook): ${line}`,
			);
		}

		const existing = classes.get(name) ?? [];
		classes.set(name, [...new Set([...existing, ...webhooks])]);
	}

	if (classes.size === 0) {
		throw new Error("CLASS_WEBHOOKS is set but contains no classes");
	}

	return [...classes].map(([name, webhooks]) => ({ name, webhooks }));
}

async function saveState() {
	await Bun.write("./state.json", JSON.stringify(state));
}

function requestError(context: string, error: unknown): Error {
	const timedOut =
		error instanceof Error &&
		(error.name === "TimeoutError" || error.name === "AbortError");
	const reason = timedOut
		? `timed out after ${REQUEST_TIMEOUT_MS}ms`
		: error instanceof Error
			? error.message
			: String(error);
	return new Error(`${context}: ${reason}`, { cause: error });
}

async function schoolFetch(url: string, headers?: Record<string, string>) {
	try {
		return await fetch(url, {
			tls: { rejectUnauthorized: false },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers,
		});
	} catch (error) {
		throw requestError(`Request to ${url} failed`, error);
	}
}

function conditionalHeaders(etag: string | null): Record<string, string> {
	return etag ? { "If-None-Match": etag } : {};
}

async function main() {
	const baseUrl = requiredEnv("BASE_URL").replace(/\/+$/, "");
	const classes = parseClassConfig();
	const listUrl = `${baseUrl}/lista.html`;
	const runOnce = Bun.env.RUN_ONCE === "1";
	const interval = Number(Bun.env.CHECK_INTERVAL_MS ?? 1000 * 60);

	if (!LOG_URL) {
		console.warn(
			`${timestamp()} LOG_URL is not set; logs will only go to the console`,
		);
	}
	if (classes.reduce((sum, cls) => sum + cls.webhooks.length, 0) === 0) {
		console.warn(
			`${timestamp()} No webhooks configured; rendered plans will not be posted`,
		);
	}

	await log(
		"MAIN",
		`Starting bot for ${classes.map((cls) => cls.name).join(", ")}`,
	);

	for (;;) {
		if (!runOnce) await wait(interval);
		try {
			await checkOnce(baseUrl, classes, listUrl);
		} catch (error) {
			await log("MAIN", `Check failed: ${formatError(error)}`, "error");
		}
		if (runOnce) break;
	}
}

async function checkOnce(
	baseUrl: string,
	classes: ClassConfig[],
	listUrl: string,
) {
	const listRes = await schoolFetch(listUrl, conditionalHeaders(listCache.etag));
	if (listRes.status !== 304) {
		if (!listRes.ok) {
			await log(
				"LIST",
				`Fetch error: ${listRes.statusText} (${listRes.status})`,
				"error",
			);
			return;
		}

		const listText = await listRes.text();
		const listDOM = parse(listText);
		const links = new Map<string, string>();
		for (const cls of classes) {
			const href = listDOM
				.querySelectorAll("a")
				.find((value) => value.textContent.trim() === cls.name)
				?.attributes["href"];
			if (href) links.set(cls.name, href);
		}
		listCache.etag = listRes.headers.get("etag");
		listCache.links = links;
	}

	for (const cls of classes) {
		const classLink = listCache.links.get(cls.name);
		if (!classLink) {
			await log("LIST", `${cls.name}: Class not found`, "error");
			continue;
		}

		try {
			await checkClass(baseUrl, cls, classLink);
		} catch (error) {
			await log(
				"SCHEDULE",
				`${cls.name}: Check failed: ${formatError(error)}`,
				"error",
			);
		}
	}
}

async function checkClass(
	baseUrl: string,
	cls: ClassConfig,
	classLink: string,
) {
	const scheduleUrl = new URL(classLink, `${baseUrl}/`).href;
	const scheduleRes = await schoolFetch(
		scheduleUrl,
		conditionalHeaders(scheduleEtags.get(scheduleUrl) ?? null),
	);
	if (scheduleRes.status === 304) return;
	if (!scheduleRes.ok) {
		await log(
			"SCHEDULE",
			`${cls.name}: Fetch error: ${scheduleRes.statusText} (${scheduleRes.status})`,
			"error",
		);
		return;
	}

	const scheduleText = await scheduleRes.text();
	scheduleEtags.set(scheduleUrl, scheduleRes.headers.get("etag"));
	const scheduleDom = parse(scheduleText);
	const meta = parseMeta(scheduleDom);
	const scheduleNew: Lesson[][] = [];
	for (let i = 0; i < meta.dayNames.length; i++) {
		scheduleNew.push(parseDay(i, scheduleDom));
	}

	const previous = state[cls.name] ?? { hash: null, schedule: [] };

	if (previous.hash == null) {
		await log("SCHEDULE", `${cls.name}: No hash present skipping...`);
		await setState(cls.name, scheduleText, scheduleNew);
		return;
	}
	if (previous.hash == hashString(scheduleText)) return;

	const days = buildDiffDays(previous.schedule, scheduleNew);
	if (!hasScheduleChanges(days)) {
		await log(
			"SCHEDULE",
			`${cls.name}: Hash changed but the schedule diff is empty; skipping...`,
		);
		await setState(cls.name, scheduleText, scheduleNew);
		return;
	}

	if (new Date().getMonth() == 7) {
		const image = renderPlainSchedule(scheduleNew, meta);

		if (!(await postImage(cls, image))) {
			await log(
				"SCHEDULE",
				`${cls.name}: Plan was not posted; keeping previous state`,
				"error",
			);
			return;
		}
		await setState(cls.name, scheduleText, scheduleNew);
		return;
	}

	const image = renderSchedule(days, meta);

	if (!(await postImage(cls, image))) {
		await log(
			"SCHEDULE",
			`${cls.name}: Plan was not posted; keeping previous state`,
			"error",
		);
		return;
	}
	await setState(cls.name, scheduleText, scheduleNew);
}

async function postImage(cls: ClassConfig, image: Buffer): Promise<boolean> {
	if (cls.webhooks.length === 0) return true;

	const results = await Promise.allSettled(
		cls.webhooks.map(async (url) => {
			const body = new FormData();
			body.append("file", new Blob([new Uint8Array(image)]), "plan.png");

			let res: Response;
			try {
				res = await fetch(url, {
					method: "POST",
					body,
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
			} catch (error) {
				throw requestError(
					`Plan webhook post for ${cls.name} failed`,
					error,
				);
			}
			if (!res.ok) {
				throw new Error(
					`Webhook post failed: ${res.status} ${res.statusText}`,
				);
			}
			return res.status;
		}),
	);

	let posted = 0;
	for (const result of results) {
		if (result.status === "fulfilled") posted++;
		else
			console.error(
				`${timestamp()} Webhook post failed for ${cls.name}: ${formatError(result.reason)}`,
			);
	}
	console.log(
		`${timestamp()} Posted ${cls.name} plan to ${posted}/${cls.webhooks.length} webhook(s)`,
	);
	return posted > 0;
}

function emptyLesson(nr: number): Lesson {
	return { type: LessonType.Empty, nr };
}

function diffGroup(oldGroup: Group, nextGroup: Group): GroupDifference {
	return {
		subject: oldGroup.subject !== nextGroup.subject,
		room: oldGroup.room !== nextGroup.room,
		teacher: oldGroup.teacher !== nextGroup.teacher,
	};
}

function diffLessons(oldLesson: Lesson, nextLesson: Lesson): Difference {
	if (oldLesson.type !== nextLesson.type) return { kind: "type" };

	switch (oldLesson.type) {
		case LessonType.All:
			if (nextLesson.type !== LessonType.All) return { kind: "type" };
			return {
				kind: "all",
				all: diffGroup(oldLesson.all, nextLesson.all),
			};
		case LessonType.Separate:
			if (nextLesson.type !== LessonType.Separate) {
				return { kind: "type" };
			}
			return {
				kind: "separate",
				gr1: diffGroup(oldLesson.gr1, nextLesson.gr1),
				gr2: diffGroup(oldLesson.gr2, nextLesson.gr2),
			};
		case LessonType.Empty:
			return { kind: "none" };
	}

	return { kind: "none" };
}

function isGroupChanged(group: GroupDifference): boolean {
	return group.subject || group.room || group.teacher;
}

function isDifferenceEmpty(diff: Difference): boolean {
	switch (diff.kind) {
		case "none":
			return true;
		case "all":
			return !isGroupChanged(diff.all);
		case "separate":
			return !isGroupChanged(diff.gr1) && !isGroupChanged(diff.gr2);
		case "type":
			return false;
	}
}

function hasScheduleChanges(days: LessonDiff[][]): boolean {
	return days.some((day) =>
		day.some(({ diff }) => !isDifferenceEmpty(diff)),
	);
}

function buildDiffDays(
	previousSchedule: Lesson[][],
	currentSchedule: Lesson[][],
): LessonDiff[][] {
	const rows = currentSchedule.reduce(
		(max, currentDay, day) =>
			Math.max(max, currentDay.length, previousSchedule[day]?.length ?? 0),
		0,
	);

	return currentSchedule.map((currentDay, day) => {
		const previousDay = previousSchedule[day] ?? [];
		const dayData: LessonDiff[] = [];

		for (let row = 0; row < rows; row++) {
			const oldLesson = previousDay[row] ?? emptyLesson(row + 1);
			const nextLesson = currentDay[row] ?? emptyLesson(row + 1);
			dayData.push({
				old: oldLesson,
				next: nextLesson,
				diff: diffLessons(oldLesson, nextLesson),
			});
		}

		return dayData;
	});
}

export function parseMeta(node: HTMLElement): ScheduleMeta {
	const table = node.querySelector(".tabela");
	const headerCells =
		table?.querySelectorAll("tr")[0]?.querySelectorAll("th") ?? [];
	const dayNames = headerCells
		.slice(2)
		.map((cell) => cell.textContent.trim())
		.filter(Boolean);

	const hoursByNumber = new Map<number, string>();
	for (const cell of table?.querySelectorAll("td.g") ?? []) {
		const nrText = cell.parentNode?.querySelector(".nr")?.textContent ?? "";
		const nr = Number.parseInt(nrText, 10);
		if (!Number.isFinite(nr)) continue;

		const label = cell.textContent.trim().replace(/\s*-\s*/g, "-");
		if (label) hoursByNumber.set(nr, label);
	}

	const lessonCount = Math.max(MIN_LESSONS, ...hoursByNumber.keys());
	return {
		dayNames: dayNames.length > 0 ? dayNames : DEFAULT_DAY_NAMES,
		hours: Array.from(
			{ length: lessonCount },
			(_, index) =>
				hoursByNumber.get(index + 1) ?? DEFAULT_HOURS[index] ?? "",
		),
	};
}

export function parseDay(dayNr: number, node: HTMLElement): Lesson[] {
	const byNumber = new Map<number, Lesson>();

	for (const cell of node.querySelectorAll(
		`.tabela tr td:nth-child(${dayNr + 3})`,
	)) {
		const nrText = cell.parentNode?.querySelector(".nr")?.textContent ?? "";
		const nr = Number.parseInt(nrText, 10);
		if (!Number.isFinite(nr)) continue;

		const subjects = cell.querySelectorAll(".p");
		if (subjects.length === 0) {
			byNumber.set(nr, emptyLesson(nr));
			continue;
		}

		const teacherNodes = subjects.map((subject) =>
			subject.querySelector("+.n"),
		);
		const teachers = teacherNodes.map(
			(teacher) => teacher?.textContent.trim() ?? "",
		);
		const rooms = teacherNodes.map(
			(teacher) => teacher?.querySelector("+.s")?.textContent.trim() ?? "",
		);

		if (subjects.length > 1) {
			byNumber.set(nr, {
				type: LessonType.Separate,
				nr,
				gr1: {
					teacher: teachers[0] ?? "",
					subject: subjects[0].textContent.trim(),
					room: rooms[0] ?? "",
				},
				gr2: {
					teacher: teachers[1] ?? "",
					subject: subjects[1].textContent.trim(),
					room: rooms[1] ?? "",
				},
			});
		} else {
			byNumber.set(nr, {
				type: LessonType.All,
				nr,
				all: {
					teacher: teachers[0] ?? "",
					subject: subjects[0].textContent.trim(),
					room: rooms[0] ?? "",
				},
			});
		}
	}

	const lessonCount = Math.max(MIN_LESSONS, ...byNumber.keys());
	return Array.from(
		{ length: lessonCount },
		(_, index) => byNumber.get(index + 1) ?? emptyLesson(index + 1),
	);
}

function hashString(s: string) {
	let hash = 0,
		i,
		chr;
	if (s.length === 0) return hash;
	for (i = 0; i < s.length; i++) {
		chr = s.charCodeAt(i);
		hash = (hash << 5) - hash + chr;
		hash |= 0; // Convert to 32bit integer
	}
	return hash;
}

async function setState(
	className: string,
	text: string,
	scheduleNew: Lesson[][],
) {
	state[className] = { hash: hashString(text), schedule: scheduleNew };
	await saveState();
}

type LogLevel = "info" | "error";

function timestamp(date = new Date()): string {
	return `[${date.toISOString()}]`;
}

function formatError(error: unknown): string {
	if (error instanceof Error) {
		return error.stack ?? `${error.name}: ${error.message}`;
	}
	return String(error);
}

const DISCORD_MAX_CONTENT_LENGTH = 2000;

function clampDiscordContent(message: string): string {
	if (message.length <= DISCORD_MAX_CONTENT_LENGTH) return message;
	return `${message.slice(0, DISCORD_MAX_CONTENT_LENGTH - 1)}…`;
}

async function log(
	header: string,
	text: string,
	level: LogLevel = "info",
) {
	const message = `${timestamp()} [${header}]: ${text}`;

	console.log(message);

	if (level === "info" || !LOG_URL) {
		return;
	}

	try {
		await fetch(LOG_URL, {
			method: "POST",
			headers: {
				"content-type": "application/json",
			},
			body: JSON.stringify({ content: clampDiscordContent(message) }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		console.error(
			`${timestamp()} ${formatError(requestError("Log webhook request failed", error))}`,
		);
	}
}

function wait(time: number) {
	return new Promise((res, _rej) => setTimeout(res, time));
}

(async () => {
	try {
		await main();
	} catch (error) {
		const ping = LOG_PING_ID ? `<@${LOG_PING_ID}> ` : "";
		await log("MAIN", ping + formatError(error), "error");
		throw error;
	}
})();
