import { projectNotesText } from "./project-knowledge";
import { isDataQuestion } from "../data-query";
import { statesRule } from "./user-rules";
import {
  researchRoute,
  researchChat,
  type ResearchChatOptions,
} from "./research-chat";
import { capHistory, CONTEXT_LIMITS } from "./context-diet";
import { parseRoadmapReply } from "./roadmap";
import type { UsageLimits } from "./usage-limits";
import type { Team } from "../../shared/types";
import type { TeamStore } from "./team-store";
import type { AgentAdapter } from "./adapters";
import type {
  TeamAgentId,
  TeamChatMessage,
  TeamRun,
  UserAnswer,
  SessionBrief,
} from "./types";
import { planText, userDecisionsText } from "./prompts";
import { sessionBriefText } from "./session-brief";
import { collectDigestInput, shortDigest } from "./digest";
import { openBacklogItems } from "./autopilot";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { findSameWork, triageMessage, type MessageKind, type TriageModel, type WorkCandidate } from "./triage";
import { AnswerCache, asksAboutStatus, matchWork, routeMessage } from "./chat-router";
import type { RequestKind, RequestStatus } from "./work-ledger";
import {
  offlineReply,
  projectMemorySmart,
  type Embedder,
  type ProjectMemory,
} from "./project-memory";

/** Planned, running or finished work Cobble can match a message against. */
export interface TrackedWork extends WorkCandidate {
  /** Where it stands now. */
  status: RequestStatus;
  /** One plain sentence on where it stands. */
  detail: string;
  /** The plan item text it belongs to (a task's run item, or the item itself). */
  itemText?: string;
}

/** A short prompt for small talk: no project context, a fraction of the cost. */
export function projectChatLightPrompt(history: TeamChatMessage[], live: string, message: string): string {
  return [
    "You are Cobble, the user's friendly assistant for their software project. Reply to this small-talk message in one or two short, warm sentences. Plain text, no lists, no code blocks.",
    live ? `Right now: ${live.slice(0, 400)}` : "",
    "Recent conversation",
    ...history.slice(-6).map((m) => `${m.author}: ${m.text.slice(0, 300)}`),
    `User message:\n${message.slice(0, 500)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const PROJECT_CHAT_LIMITS = {
  history: 20,
  runs: 5,
  backlogItems: 15,
  prompt: 30_000,
  goal: 4_000,
};
export interface ProjectChatState {
  team: Team;
  answers: UserAnswer[];
  sessionBrief: SessionBrief | null;
  runs: TeamRun[];
  digest: string;
  backlog: string[];
  history: TeamChatMessage[];
  /** Plain status and usage limits right now. */
  live?: string;
  /** What has been done and what matches the question. */
  memory?: ProjectMemory;
  /** The build plan: working on now, next, needs attention, done count. */
  plan?: string;
  /** Tasks of current and recent runs: state, agent, title. */
  work?: string;
  /** What Cobble found about this message: its kind and the work it is about. */
  about?: string;
  /** Your standing rules, numbered. */
  rules?: string;
  /** Short web results with links, when the question needs current information. */
  web?: string;
}
export function projectChatPrompt(
  state: ProjectChatState,
  message: string,
): string {
  const instruction = [
    "You are Cobble, the user's assistant for this software project. You speak for the whole AI team (planner and workers) in one friendly voice.",
    "Reply like a natural chat: short, warm and direct. Greet back when greeted and offer something useful (for example the current status). Answer questions about the project from the project state and project memory below; say plainly when you do not know.",
    "General questions (coding, tools, writing, how-tos, anything else) are welcome too: answer them from your own knowledge like a normal assistant.",
    "The user controls Cobble by typing these in this chat (they run without you): status; limits; stop; continue; start autopilot; pilot until YYYY-MM-DD; priority: <what to build next>; make <claude|codex|gemini|ollama> the <planner|coder|reviewer|...>; push the code to <repo link> [on branch <name>]; review always|risky|never; helpers on|off; @coder1 <message> for one agent. When the user asks for one of these in other words, tell them the exact words to type; never claim you did it yourself.",
    "Never mention internal names like \"project memory\", \"digest\" or \"backlog markers\"; just say what you know.",
    "When a fact comes from the numbered sources below, cite it right after the fact like [S2]. Never invent sources, files, numbers or names; if the sources do not answer the question, say so (general knowledge needs no citation).",
    'End every reply with a ```cobble-meta block containing JSON like {"confidence":0.8,"sources":["S2"]}: confidence from 0 to 1 for how sure you are, and the sources you used.',
    "ONE read-only turn: no tools, no edits, never start a run.",
    "Answer exactly what the user asked, first. Do not open with whether Autopilot or Pilot is on; mention automation only when the user asks about it or it changes the answer. When asked about the plan, features or what comes next, answer from the build plan below.",
    "Before proposing work, check the build plan, the team's work and the open backlog items below. If what the user asks for is already there, say where it stands (done, being built by whom, or queued and its place) and do not propose it again.",
    'Only if the user asks for new work that is not already planned, end with a ```cobble-roadmap block of at most 5 "- [ ] X — done when: Y" lines.',
    "When the user reports a bug or asks you to fix something, that block's first line is exactly `priority: now`: Cobble then puts the fix at the front of the plan by itself, so say it is added and comes next (never ask the user to press a button for it).",
    "Only if the user asks the running team to change or do something now, end with a ```cobble-forward block containing one short instruction for the planner.",
  ].join(" ");
  const context = [
    instruction,
    "Team plan",
    planText(state.team),
    "Project notes",
    projectNotesText(state.team.workspace),
    "Project decisions",
    userDecisionsText(state.answers),
    "Session brief",
    sessionBriefText(state.sessionBrief),
    "Build plan",
    state.plan ?? "",
    "Right now",
    state.live ?? "",
    "The team's work (each task: state, who, what)",
    state.work ?? "",
    "Your rules (always follow them)",
    state.rules ?? "",
    ...(state.web ? ["From the web (free sources, looked up for this question)", state.web] : []),
    "About this message",
    state.about ?? "",
    "Recent runs",
    ...state.runs
      .slice(0, 5)
      .map((r) => `${r.state}: ${r.goal.split(/\r?\n/)[0]} (${r.updatedAt})`),
    "Digest",
    state.digest,
    "Open backlog items",
    ...state.backlog.slice(0, 15),
    "Project memory: finished work (oldest to newest)",
    ...(state.memory?.done ?? []),
    "Numbered sources (most relevant to this message)",
    ...(state.memory?.relevant ?? []).map((r, i) => `[S${i + 1}] ${r}`),
    "Recent conversation",
    capHistory(
      state.history.map((m) => `${m.author}: ${m.text}`),
      {
        maxItems: CONTEXT_LIMITS.chatMessages,
        eachChars: CONTEXT_LIMITS.chatMessageChars,
        maxChars: CONTEXT_LIMITS.chatChars,
      },
    ),
  ].join("\n\n");
  const last = `\n\nUser message:\n${message}`;
  return (
    context.slice(0, Math.max(0, PROJECT_CHAT_LIMITS.prompt - last.length)) +
    last.slice(0, PROJECT_CHAT_LIMITS.prompt)
  );
}
export function parseProjectChatReply(text: string): {
  prose: string;
  proposal?: { goal: string; items?: string[]; priority?: boolean };
  forward?: string;
  confidence?: number;
  cited?: string[];
} {
  let confidence: number | undefined;
  let cited: string[] | undefined;
  const metaMatch = /```cobble-meta\s*\n([\s\S]*?)```/i.exec(text);
  if (metaMatch)
    try {
      const meta = JSON.parse(metaMatch[1]!) as { confidence?: unknown; sources?: unknown };
      if (typeof meta.confidence === "number" && Number.isFinite(meta.confidence))
        confidence = Math.max(0, Math.min(1, meta.confidence));
      if (Array.isArray(meta.sources))
        cited = meta.sources.filter((s): s is string => typeof s === "string" && /^S\d{1,2}$/.test(s));
    } catch {
      /* A broken meta block is ignored. */
    }
  const forwardMatch = /```cobble-forward\s*\n([\s\S]*?)```/i.exec(text);
  const forward = forwardMatch?.[1]?.trim().slice(0, 2000) || undefined;
  let proposal: { goal: string; items?: string[]; priority?: boolean } | undefined;
  const items = text.includes("```cobble-roadmap")
    ? parseRoadmapReply(text, 5).items
    : [];
  const urgent = /```cobble-roadmap\s*\n\s*priority:\s*now\b/i.test(text);
  if (items.length)
    proposal = { goal: items.join("\n"), items, ...(urgent ? { priority: true } : {}) };
  const prose = text
    .replace(
      /```cobble-(proposal|actions|roadmap|forward|meta)\s*\n([\s\S]*?)```/gi,
      (_, kind: string, body: string) => {
        if (kind.toLowerCase() === "proposal" && !proposal) {
          try {
            const value = JSON.parse(body);
            const goal =
              typeof value?.goal === "string" ? value.goal.trim() : "";
            if (goal && goal.length <= 4000) proposal = { goal };
          } catch {
            /* Ignore malformed proposals. */
          }
        }
        return "";
      },
    )
    .trim()
    .slice(0, 4000);
  // Sources cited inline ([S2]) count too.
  const inline = [...prose.matchAll(/\[(S\d{1,2})\]/g)].map((m) => m[1]!);
  const allCited = [...new Set([...(cited ?? []), ...inline])];
  return {
    prose,
    ...(proposal ? { proposal } : {}),
    ...(forward ? { forward } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(allCited.length ? { cited: allCited } : {}),
  };
}
export interface ProjectChatDeps {
  research?: ResearchChatOptions;
  teamStore: TeamStore;
  team(teamId: string): Team | null;
  plannerAdapter(
    teamId: string,
  ): { agent: TeamAgentId; adapter: AgentAdapter } | undefined;
  /**
   * Other models that may answer when the planner's model is at its usage
   * limit or fails, best first. The chat always tries to give a real reply.
   */
  chatFallbacks?(teamId: string): { agent: TeamAgentId; adapter: AgentAdapter }[];
  /** Plain status and limits for the assistant's context. */
  liveStatus?(teamId: string): Promise<string>;
  /** The team's tasks as plain lines: state, who and what. */
  teamWork?(teamId: string): string;
  /** Adds a priority proposal to the front of the plan; returns a short note. */
  addPriority?(teamId: string, messageId: string): Promise<string>;
  /** Brings the project's documents in the search index up to date. */
  refreshDocs?(teamId: string): Promise<unknown>;
  /** The build plan as plain text (working on now, next, needs attention, done). */
  buildPlan?(teamId: string): Promise<string>;
  /** Optional local embedding model for matching project history by meaning. */
  embed?: Embedder;
  /** Cobble's reply so far while it is being written; "" when finished. */
  onPartial?(teamId: string, text: string): void;
  /** Passes an instruction from the chat to a running team's planner (that run, if given). */
  forward?(teamId: string, instruction: string, message: string, runId?: string): void;
  /** The planned, running and recently finished work, with where each stands. */
  trackedWork?(teamId: string): Promise<TrackedWork[]>;
  /** The work record: what you asked for and what it became. */
  ledger?: {
    create(teamId: string, messageId: string, kind: RequestKind, text: string): string;
    link(
      requestId: string,
      link: { itemText?: string; teamId?: string; cardMessageId?: string; priority?: boolean; note?: string },
    ): void;
  };
  /** An optional small local model that sorts messages when rules cannot tell. */
  triageModel?: TriageModel;
  /** Answers a question about the team's own records with one safe query. */
  dataQuestion?(teamId: string, text: string): Promise<{ text: string; sql?: string } | null>;
  /** Your answer to "is it working?" about a fix; a reply when handled. */
  fixFeedback?(teamId: string, text: string): Promise<string | null>;
  /** Your standing rules as numbered lines. */
  rules?(teamId: string): string;
  /** Web results for a question that needs current information ("" when none or off). */
  webContext?(teamId: string, text: string): Promise<string>;
  backlog(teamId: string): Promise<string>;
  promotions?(teamId: string): import("./digest").DigestInput["promotions"];
  limits?: UsageLimits;
  now?: () => number;
  onChange?(teamId: string): void;
}
export class ProjectChat {
  private readonly pending = new Set<string>();
  private readonly cache = new AnswerCache();
  constructor(private readonly deps: ProjectChatDeps) {}
  messages(teamId: string): TeamChatMessage[] {
    return this.deps.teamStore.projectChatMessages(teamId);
  }
  busy(teamId: string): boolean {
    return this.pending.has(teamId);
  }
  async ask(
    teamId: string,
    text: string,
  ): Promise<{
    reply: TeamChatMessage;
    proposal?: TeamChatMessage;
    forwarded?: string;
  }> {
    if (this.busy(teamId)) throw new Error("Cobble is still answering");
    const team = this.deps.team(teamId);
    if (!team) throw new Error("Choose a project first");
    // Research needs a workspace; ordinary chat never does.
    const route =
      team.workspace && researchRoute(text, this.deps.teamStore.members(teamId));
    const planner = route ? undefined : this.deps.plannerAdapter(teamId);
    text = text.trim();
    if (!text) throw new Error("Type a message first");
    this.pending.add(teamId);
    const store = this.deps.teamStore;
    const save = (
      message: Omit<TeamChatMessage, "id" | "runId" | "createdAt">,
    ) => {
      const saved = store.projectChat(teamId, message);
      this.deps.onChange?.(teamId);
      return saved;
    };
    try {
      const history = this.messages(teamId);
      const asked = save({ author: "user", kind: "message", text });
      // An answer to "is it working?" is handled without the AI.
      const feedback = await this.deps.fixFeedback?.(teamId, text).catch(() => null);
      if (feedback) return { reply: save({ author: "cobble", kind: "message", text: feedback }) };
      // A lasting preference ("from now on...", "always...") becomes a rule.
      const learnedRule = statesRule(text) ? store.addRule(teamId, text, asked.id) : null;
      if (learnedRule)
        save({ author: "cobble", kind: "message", text: `Saved as a standing rule: \u201c${learnedRule.text}\u201d. Say \u201crules\u201d to see them all.` });
      if (route)
        return {
          reply: save(
            await researchChat(
              store,
              teamId,
              team.workspace!,
              text,
              planText(team),
              this.deps.research,
            ),
          ),
        };
      // Sort the message and find the work it is about (2), so a repeat is
      // never planned twice and a fix you asked for goes first.
      const triage = await triageMessage(text, this.deps.triageModel);
      const tracked = (await this.deps.trackedWork?.(teamId).catch(() => [])) ?? [];
      const matches = matchWork(text, tracked) as (TrackedWork & { score: number })[];
      const finishedOnes = new Set(["merged", "in_app"]);
      const stillBroken = triage.kind === "bug" ? matches.filter((m) => finishedOnes.has(m.status)) : [];
      const active = matches.filter((m) => !finishedOnes.has(m.status) && m.status !== "dismissed");
      const kind: MessageKind = triage.kind;
      const ledger = this.deps.ledger;
      const requestId =
        ledger && (kind === "bug" || kind === "feature" || (kind === "change" && active.length))
          ? ledger.create(teamId, asked.id, kind === "change" ? "change" : kind, text)
          : undefined;
      // A repeat follows the work already planned for it (1).
      if (requestId && active[0]?.itemText && !stillBroken.length)
        ledger!.link(requestId, { teamId, itemText: active[0].itemText, note: "same as work already in the plan" });
      // Notes reach the work in progress (3).
      const notes: string[] = [];
      if (kind !== "question" && !asksAboutStatus(text))
        for (const m of active)
          if (m.runId && m.status === "building" && this.deps.forward) {
            this.deps.forward(teamId, `The user's note on this work (“${m.text.slice(0, 120)}”): ${text.slice(0, 1_000)}`, text, m.runId);
            notes.push(`Sent your note to the team building “${(m.itemText ?? m.text).split(/ — done when:|: /)[0]!.slice(0, 80)}”; its planner reads it at its next turn.`);
          }
      // The cheapest route that answers well (9).
      const chatRoute = routeMessage(text, kind, matches);
      // Counts, lists and totals from the team's own records: one safe query.
      if (kind === "question" && isDataQuestion(text) && this.deps.dataQuestion) {
        const answer = await this.deps.dataQuestion(teamId, text).catch(() => null);
        if (answer && answer.sql && !/^I could not|^The query did not run/.test(answer.text))
          return {
            reply: save({
              author: "cobble",
              kind: "message",
              text: `${answer.text}\n\nFrom the records: \`${answer.sql.replace(/\s+/g, " ").slice(0, 400)}\``,
            }),
          };
      }
      if (chatRoute === "status") {
        const reply = save({ author: "cobble", kind: "message", text: active.map((m) => m.detail).join("\n") || matches.map((m) => m.detail).join("\n") });
        return { reply };
      }
      const live0 = chatRoute === "light" ? ((await this.deps.liveStatus?.(teamId).catch(() => "")) ?? "") : "";
      const about = [
        `Kind: ${kind}${triage.by === "local model" ? " (sorted by the local model)" : ""}.`,
        ...active.map((m) => `Already in the work — do not propose it again; tell the user where it stands: ${m.detail}`),
        ...stillBroken.map((m) => `This was finished: ${m.detail} If the user is asking when it comes, tell them it is done (and to restart to update if it is not in their app yet). If they say it is still a problem, treat it as a new bug (priority: now) and mention the earlier fix.`),
        ...(kind === "bug" && !active.length ? ["This is a bug report: if you propose a fix, mark it priority: now."] : []),
        ...(notes.length ? ["Cobble already passed the user's note on to the team building it; say so briefly."] : []),
      ].join("\n");
      const backlogText = await this.deps.backlog(teamId).catch(() => "");
      const found = await projectMemorySmart(
        backlogText,
        store.runs(teamId, 20),
        text,
        this.deps.embed,
      );
      // The search index over chats, decisions, tasks and runs adds what
      // was said or decided before (not this message itself).
      const labels: Record<string, string> = { "your chat": "Said in Your chat", "team chat": "Said in Team chat", decision: "Decided", task: "Task", run: "Run" };
      await this.deps.refreshDocs?.(teamId).catch(() => undefined);
      if (this.deps.embed) await store.embedSearchRows(teamId, this.deps.embed).catch(() => 0);
      const said = (this.deps.embed ? await store.searchHybrid(teamId, text, 10, this.deps.embed).catch(() => store.search(teamId, text, 10)) : store.search(teamId, text, 10))
        .filter((h) => !(h.kind === "your chat" && h.text.trim() === text))
        .slice(0, 6)
        .map((h) =>
          h.kind === "doc" || h.kind === "code" || h.kind === "dataset"
            ? `From ${h.ref}: ${h.text}`
            : `${labels[h.kind] ?? h.kind}${h.createdAt ? ` (${h.createdAt.slice(0, 10)})` : ""}: ${h.text}`,
        );
      const memory = {
        ...found,
        relevant: [...new Set([...found.relevant, ...said])].slice(0, 8),
      };
      const live = chatRoute === "light" ? live0 : ((await this.deps.liveStatus?.(teamId).catch(() => "")) ?? "");
      const plan = chatRoute === "light" ? "" : await this.deps.buildPlan?.(teamId).catch(() => "");
      const work = chatRoute === "light" ? "" : (this.deps.teamWork?.(teamId) ?? "");
      // A question asked again with nothing changed gets the same answer.
      const cacheKey =
        chatRoute === "full" && kind === "question" && !matches.length
          ? AnswerCache.key(text, createHash("sha1").update([plan, work, backlogText].join("\n")).digest("hex"))
          : undefined;
      const cached = cacheKey ? this.cache.get(cacheKey) : undefined;
      if (cached)
        return { reply: save({ author: "cobble", kind: "message", text: cached }) };
      const fullPrompt = projectChatPrompt(
        {
          team,
          history,
          answers: store.decisionsFromUser(teamId),
          sessionBrief: store.sessionBrief(teamId),
          runs: store.runs(teamId, 5),
          digest: shortDigest(
            collectDigestInput(
              store,
              team,
              (this.deps.now ?? Date.now)(),
              24,
              this.deps.promotions?.(teamId),
              this.deps.limits,
            ),
          ),
          backlog: openBacklogItems(backlogText)
            .slice(0, 15)
            .map((i) => i.text),
          live,
          memory,
          plan,
          work,
          about,
          rules: this.deps.rules?.(teamId) ?? "",
          web: chatRoute === "full" && kind === "question" ? ((await this.deps.webContext?.(teamId, text).catch(() => "")) ?? "") : "",
        },
        text,
      );
      const prompt = chatRoute === "light" ? projectChatLightPrompt(history, live, text) : fullPrompt;
      // The planner's model first; when it is at its usage limit or fails,
      // the next available model answers, so the chat never goes quiet.
      // With no planner, any installed model answers.
      const stopped = (agent: TeamAgentId) =>
        !!this.deps.limits?.status(agent).stopped;
      const others = (this.deps.chatFallbacks?.(teamId) ?? []).filter(
        (c) => c.agent !== planner?.agent && !stopped(c.agent),
      );
      const candidates = planner
        ? stopped(planner.agent) && others.length
          ? others
          : [planner, ...others]
        : others;
      const reasons: string[] = [];
      if (!planner) reasons.push("no planner is set");
      for (const agent of new Set(
        [planner?.agent, ...(this.deps.chatFallbacks?.(teamId) ?? []).map((c) => c.agent)].filter(
          (a): a is TeamAgentId => !!a && stopped(a),
        ),
      ))
        reasons.push(`${agent} is at its usage limit`);
      let result: Awaited<ReturnType<AgentAdapter["run"]>> | undefined;
      let answeredBy = candidates[0];
      // Show the reply as it is written, at most every 150 ms, without the
      // machine-readable blocks at its end.
      let lastSent = 0;
      let pendingText = "";
      let flush: ReturnType<typeof setTimeout> | undefined;
      const send = () => {
        flush = undefined;
        lastSent = Date.now();
        this.deps.onPartial?.(teamId, pendingText);
      };
      const partial = (soFar: string) => {
        const shown = soFar.split("```cobble-")[0]!.trimEnd();
        if (!shown || shown === pendingText) return;
        pendingText = shown.slice(0, 4000);
        if (flush) return;
        const wait = 150 - (Date.now() - lastSent);
        if (wait <= 0) send();
        else flush = setTimeout(send, wait);
      };
      const endStream = () => {
        if (flush) clearTimeout(flush);
        flush = undefined;
        if (pendingText) this.deps.onPartial?.(teamId, "");
        pendingText = "";
      };
      for (const candidate of candidates) {
        answeredBy = candidate;
        result = await candidate.adapter
          .run({
            onText: (soFar) => partial(soFar),
            cwd: team.workspace || homedir(),
            prompt,
            readOnly: true,
            network: false,
            timeoutMs: 300_000,
          })
          .catch((error: unknown) => ({
            exitCode: 1,
            durationMs: 0,
            finalText: error instanceof Error ? error.message : String(error),
          }));
        if (!result.rateLimited && result.exitCode === 0 && !result.authRequired)
          break;
        endStream();
        reasons.push(
          result.authRequired
            ? `${candidate.agent} needs sign-in (${result.authRequired.hint})`
            : result.rateLimited
              ? `${candidate.agent} hit its usage limit`
              : `${candidate.agent} failed`,
        );
        result = undefined;
      }
      endStream();
      // Every model is down: Cobble still answers from what it knows.
      if (!result || !answeredBy)
        return {
          reply: save({
            author: "cobble",
            kind: "message",
            text: offlineReply({ reasons, live, memory }),
          }),
        };
      const parsed = parseProjectChatReply(result.finalText);
      // Never propose work that is already planned or being built; a bug
      // report's fix goes first.
      if (parsed.proposal?.items?.length) {
        const activeWork = tracked.filter((t) => !finishedOnes.has(t.status) && t.status !== "dismissed");
        const fresh = parsed.proposal.items.filter((item) => !findSameWork(item, activeWork, 0.6));
        if (!fresh.length) delete parsed.proposal;
        else {
          parsed.proposal = { ...parsed.proposal, items: fresh, goal: fresh.join("\n") };
          if (kind === "bug") parsed.proposal.priority = true;
        }
      }
      if (!parsed.prose && !parsed.proposal)
        return {
          reply: save({
            author: "cobble",
            kind: "message",
            text: "The planner sent no answer.",
          }),
        };
      const author = {
        author: "agent" as const,
        role: "planner" as const,
        agent: answeredBy.agent,
      };
      if (parsed.forward && !notes.length) this.deps.forward?.(teamId, parsed.forward, text);
      // The numbered sources the answer used, so the user can check them.
      const sources = (parsed.cited ?? [])
        .map((id) => ({ id, text: memory.relevant[Number(id.slice(1)) - 1] }))
        .filter((s): s is { id: string; text: string } => !!s.text)
        .map((s) => ({ id: s.id, text: s.text.slice(0, 300) }));
      const reply = save({
        ...author,
        kind: "message",
        text: parsed.prose || "Here is a proposed run:",
        ...(sources.length ? { sources } : {}),
        ...(parsed.confidence !== undefined ? { confidence: parsed.confidence } : {}),
      });
      let proposal = parsed.proposal
        ? save({
            ...author,
            kind: "proposal",
            text: parsed.proposal.goal,
            proposal: { ...parsed.proposal, status: "open" },
          })
        : undefined;
      if (proposal && requestId)
        ledger!.link(requestId, {
          cardMessageId: proposal.id,
          ...(parsed.proposal?.priority ? { priority: true } : {}),
          note: "suggested as new work",
        });
      for (const note of notes) save({ author: "cobble", kind: "message", text: note });
      if (cacheKey && !proposal && !parsed.forward && parsed.prose) this.cache.set(cacheKey, reply.text);
      // A fix the user asked for goes to the front of the plan at once.
      if (proposal && parsed.proposal?.priority && this.deps.addPriority) {
        try {
          const note = await this.deps.addPriority(teamId, proposal.id);
          proposal = store.projectChatMessages(teamId).find((m) => m.id === proposal!.id) ?? proposal;
          save({ author: "cobble", kind: "message", text: note });
        } catch (error) {
          save({
            author: "cobble",
            kind: "message",
            text: `I could not add that fix by myself (${error instanceof Error ? error.message : String(error)}); press Add to backlog on the card.`,
          });
        }
      }
      return {
        reply,
        proposal,
        ...(parsed.forward ? { forwarded: parsed.forward } : {}),
      };
    } finally {
      this.pending.delete(teamId);
    }
  }
  async startProposal(
    teamId: string,
    messageId: string,
    goal: string | undefined,
    start: (goal: string) => Promise<TeamRun>,
  ): Promise<TeamRun> {
    const message = this.messages(teamId).find((m) => m.id === messageId);
    if (message?.kind !== "proposal" || !message.proposal)
      throw new Error("Unknown proposal");
    if (message.proposal.status === "started")
      throw new Error("This proposal already started a run");
    const selected = (goal ?? message.proposal.goal).trim();
    if (!selected || selected.length > 4000)
      throw new Error("Describe the goal in 1-4,000 characters");
    const run = await start(selected);
    this.deps.teamStore.updateProjectChatProposal(teamId, messageId, {
      goal: selected,
      status: "started",
      runId: run.id,
    });
    this.deps.onChange?.(teamId);
    return run;
  }
}
