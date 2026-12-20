import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ticketPointers } from "../project/planning.ts";
import { producedNothing, unfinishedStep } from "./job.ts";
import { openChecks } from "./open-checks.ts";
import { claimSlots, deliveryExists } from "./wake-delivery.ts";

function text(path: string): string {
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		return "";
	}
}
/**
 * How the job ended: stop reason, bounded commits, the final message, and undelivered steers. The final message is
 * whole unless `resultChars` bounds it (the coordinator wake under LIMEN_WAKE_RESULT_CHARS): then it is cut at a line
 * end before that many characters, each commit subject at 160, and the wake names the path to the whole message. A part
 * whose file is absent is omitted; that absence is information.
 */
export function jobEnding(job: string, resultChars?: number): string {
	const sections: string[] = [];
	const stop = text(join(job, "stop-reason"));
	if (stop) {
		sections.push(`Stop reason: ${stop}`);
	}
	const state = text(join(job, "state"));
	const reason = state === "failed" || state === "stopped" ? text(join(job, "end-reason")) : "";
	if (reason && reason !== stop) {
		sections.push(`End reason: ${reason}`);
	}
	const commits = existsSync(join(job, "commits")) ? text(join(job, "commits")) : undefined;
	if (commits !== undefined) {
		const lines = commits.split("\n").filter(Boolean);
		sections.push(
			lines.length
				? `Commits:\n${lines
						.slice(0, 10)
						.map((line) => (resultChars && line.length > 160 ? `${line.slice(0, 159)}…` : line))
						.join("\n")}${lines.length > 10 ? `\n… ${lines.length - 10} more` : ""}`
				: "Commits: none",
		);
	}
	const result = text(join(job, "result"));
	if (result) {
		sections.push(`Final message:\n${bounded(result, resultChars, join(job, "result"))}`);
	}
	try {
		const unseen = readdirSync(join(job, "steer", "inbox")).length;
		if (unseen) {
			sections.push(`${unseen} steer(s) never delivered`);
		}
	} catch {
		// Inbox may be absent; that is not an undelivered steer.
	}
	return sections.join("\n\n");
}
/** `result` whole, or cut at the last line end within `chars` with the count left and the file that holds it all. */
function bounded(result: string, chars: number | undefined, path: string): string {
	if (!chars || result.length <= chars) {
		return result;
	}
	const cut = result.lastIndexOf("\n", chars);
	const kept = result.slice(0, cut > chars / 2 ? cut : chars).trimEnd();
	return `${kept}\n… ${result.length - kept.length} more characters, the whole message in ${path}`;
}
/** The coordinator wake's bound on the final message, from LIMEN_WAKE_RESULT_CHARS; undefined keeps it whole. */
function wakeResultChars(): number | undefined {
	const chars = Number(process.env.LIMEN_WAKE_RESULT_CHARS);
	return Number.isInteger(chars) && chars > 0 ? chars : undefined;
}
/**
 * How a completion wake travels. `instruction`: a route's own landing words (the Herdr prompt to an OMP coordinator).
 * `session`: the Pi session that receives the wake.
 */
type CompletionRoute = { readonly instruction?: string; readonly session?: string };
export function completionWake(
	job: string,
	label: string,
	state: string,
	id: string,
	branch: string,
	repo: string,
	route: CompletionRoute = {},
): string {
	const { instruction: routeInstruction } = route;
	const location = repo ? ` in repository ${repo}` : "";
	const task = firstSentence(text(join(job, "task.md")));
	// A done job whose ticket check left items open is not a plain done; the lead says so and lists them.
	const open = state === "done" ? openChecks(job) : [];
	// A failed job that ended without `finish` is no crash: its work may be complete (`unfinished`).
	const unfinished = state === "failed" ? text(join(job, "unfinished")) : "";
	const shown = open.length ? "done with open checks" : unfinished ? `failed (${unfinished})` : state;
	const said = task
		? `Limen job ${JSON.stringify(label)}: ${task}\nis ${shown} (${id}) on branch ${branch}${location}.`
		: `Limen job ${JSON.stringify(label)} is ${shown} (${id}) on branch ${branch}${location}.`;
	const waited = missedStartNotice(job, route.session);
	// A start notice the session never got is its own paragraph after the lead, word for word.
	const lead = [said, waited, open.length ? `Open checks:\n${open.join("\n")}` : ""].filter(Boolean).join("\n\n");
	const empty = jobProducedNothing(job);
	const scout = state === "done" && !empty && text(join(job, "role")) === "scout";
	const facts = empty ? "It produced nothing (0 tool calls, no commits)." : "";
	let handoff = "";
	if (unfinished) {
		handoff = `${unfinishedStep(unfinished, id)} Land refuses it until it is done.`;
	}
	if (state === "done") {
		handoff = scout
			? "Scout done. Nothing to land: the final message is its evidence packet, leads and not facts."
			: "Done is not review approval.";
	}
	if (open.length && !scout) {
		handoff = "Decide each open check before landing.";
	}
	let instruction = "Inspect the failure and saved work before deciding whether to resume.";
	if (state === "done") {
		instruction = routeInstruction ?? `Review the diff and checks before landing. ${keeperHint(job, id)}`;
	}
	if (unfinished) {
		instruction = "Read the final message and branch diff before resuming.";
	}
	if (scout) {
		instruction = "Verify the packet's top finding at its cited source before using it.";
	}
	if (empty) {
		instruction = "Inspect the record and log/session before resuming focused work.";
	}
	const handoffPath = join(job, "handoff.md");
	const pointer = existsSync(handoffPath) ? `Handoff: ${handoffPath}` : `Record: ${job}`;
	return joinWake(
		lead,
		jobEnding(job, wakeResultChars()),
		[facts, handoff, pointer].filter(Boolean).join("\n\n"),
		instruction,
	);
}
/**
 * The first line of the job's start notice, when the job waited in the start queue and `session` never got that
 * notice: the job ended before the Pi hook delivered it. A start notice is news only while the job runs, so the
 * completion wake carries this line instead. A notice in flight (claimed) may have reached the session; it counts.
 */
function missedStartNotice(job: string, session: string | undefined): string {
	const slot = `_start.${session}`;
	if (!session || deliveryExists(job, slot) || claimSlots(job).includes(slot)) {
		return "";
	}
	return text(join(job, "start-notice")).split("\n", 1)[0] ?? "";
}
/** The done-wake sentence that sends spec work to the keeper; the ticket comes from the job task's first `Ticket:` pointer (keeper follows a moved one). */
export function keeperHint(job: string, id: string): string {
	// A keeper always changes a ticket; sending it to another keeper would loop.
	if (text(join(job, "role")) === "keeper") {
		return "Land this keeper, or the original job if the keeper made no commit.";
	}
	const ticket = ticketPointers(text(join(job, "task.md")))[0]?.path;
	return ticket
		? `Ticket changes: run limen keeper ${ticket} --job ${id} --engine <engine> --provider <provider> --model <model> --thinking <level> and land that job.`
		: "Ticket changes need `limen keeper` before landing.";
}
export function advisoryWake(
	job: string,
	label: string,
	id: string,
	branch: string,
	repo: string,
	advisory: string,
): string {
	const location = repo ? ` in repository ${repo}` : "";
	const task = firstSentence(text(join(job, "task.md")));
	const lead = task
		? `Limen job ${JSON.stringify(label)}: ${task}\nis still running (${id}) on branch ${branch}${location}: ${advisory}.`
		: `Limen job ${JSON.stringify(label)} is still running (${id}) on branch ${branch}${location}: ${advisory}.`;
	const instruction =
		"Inspect the job record and continue the loop; steer; or open the tab and exit if you mean the session to end.";
	return joinWake(lead, jobEnding(job), "", instruction);
}
function joinWake(lead: string, ending: string, facts: string, instruction: string): string {
	const parts = [lead];
	if (ending) {
		parts.push(ending);
	}
	if (facts) {
		parts.push(facts);
	}
	parts.push(instruction);
	return parts.join("\n\n");
}
function firstSentence(body: string): string {
	const paragraph = body.trim().split(/\n\n/, 1)[0]?.replaceAll("\n", " ").trim() ?? "";
	if (!paragraph) {
		return "";
	}
	const cut = paragraph.search(/[.!?](?:\s|$)/);
	const sentence = (cut === -1 ? paragraph : paragraph.slice(0, cut + 1)).trim();
	return sentence.length > 240 ? `${sentence.slice(0, 239)}…` : sentence;
}
function jobProducedNothing(job: string): boolean {
	const commits = existsSync(join(job, "commits")) ? text(join(job, "commits")) : undefined;
	return producedNothing(recordedToolCalls(job), commits);
}
function recordedToolCalls(job: string): number | undefined {
	const value = text(join(job, "tool-calls"));
	if (!value) {
		return undefined;
	}
	const count = Number(value);
	return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}
