import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { translate } from "../i18n";
import { createEventParser, type EventParser } from "../lib/aiParsers";
import { conversationReplay } from "../lib/conversationReplay";
import { processNames } from "../lib/processNames";
import { type Focus, type HandedIndex } from "../lib/knowledge";
import { memoryTurnFor, type MemoryTurn } from "../lib/knowledgeStore";
import { type PreviousTurn } from "../lib/workNotes";
import {
  activityAfter,
  appendText,
  withToolCall,
  withToolResult,
  nextToHandOver,
  withToolStarted,
  withQueuedRead,
  withToolSubject,
} from "../lib/liveTurn";
import { formatProviderError } from "../lib/providerErrors";
import { expectationKey, observe, type ObservedRun, type RanOn } from "../lib/ranOn";
import { effortsOf, type DiscoveredModel } from "../lib/providers";
import { notify } from "../lib/flows/notify";
import { asksToSignInAgain } from "../lib/signInAsked";
import { Typewriter } from "../lib/typewriter";
import { useComposer } from "./composer";
import { told } from "./notices";
import { useWorkspace } from "./workspace";
import {
  addUsage,
  EMPTY_USAGE,
  PERMISSION_ORDER,
  type ApiRetry,
  type BackgroundTask,
  type ChatMessage,
  type Checkpoint,
  type Permission,
  type TokenUsage,
  type TurnActivity,
  type UiAiEvent,
} from "../lib/types";

interface StreamPayload {
  run_id: string;
  event: unknown;
}

interface ExitPayload {
  run_id: string;
  code: number | null;
}

/** A process a finished turn left running (`providers/left_running.rs`). */
export interface LeftProcess {
  pid: number;
  name: string;
}

interface LeftRunningPayload {
  run_id: string;
  /** Empty once the last of them has ended. */
  processes: LeftProcess[];
}

/**
 * What the last turn of a session left running when its CLI exited - a test
 * suite the AI started in the background and said it would report on. Aime
 * follows it, and once the last of it ends, tells the AI in that session.
 */
export interface LeftRunning {
  runId: string;
  /** The session the turn belongs to; the news goes there and nowhere else. */
  localId: string;
  processes: LeftProcess[];
}

/** Mirror of the Rust `ProviderSummary` (providers/mod.rs). */
export interface ProviderSummary {
  id: string;
  displayName: string;
  builtIn: boolean;
  installCommand: string;
  parser: string;
  textField: string;
  /** For jsonl: the field carrying the CLI's session id; "" when it reports none. */
  sessionField: string;
  /** A message written during a turn reaches the AI in that turn, not only as the next. */
  steers: boolean;
  /** A message handed over that way can be taken back until the AI reads it. */
  withdraws: boolean;
  /** How this CLI takes an API key; null = it takes none, so no key field. */
  apiKeyRoute: ApiKeyRoute | null;
}

/**
 * The two doors a CLI opens for an API key (Rust `ApiKeyRoute`).
 *
 * `env`: Aime keeps the key and passes it to its own runs — the CLI's own login
 * is untouched. `cliLogin`: the CLI stores the key itself, so Aime hands it over
 * once and keeps nothing — and that **replaces** whatever that CLI was signed in
 * with, which is why the UI warns first.
 */
export type ApiKeyRoute = { kind: "env"; variable: string } | { kind: "cliLogin"; args: string[] };

/** What Aime could confirm about a key it just accepted (Rust `ApiKeyOutcome`). */
export interface ApiKeyOutcome {
  /** null = this CLI reports nothing about keys, so nothing is claimed. */
  cliConfirmed: boolean | null;
}

/** Mirror of the Rust `ProviderHealth` (providers/mod.rs). */
interface ProviderHealth {
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  loginCommand: string;
  signInStamp: string | null;
  /** An API key is configured in Aime for this provider, and in use. */
  apiKey: boolean;
  /** A key is stored but paused: the CLI runs on its own sign-in. */
  apiKeyPaused: boolean;
}

/** What the key's own service said about it (Rust `KeyVerdict`). */
export type KeyVerdict = "valid" | "rejected" | "unknown";

/** One chat session, persisted per project (schema is owned here, Rust just stores JSON). */
/** The plan's usage limit as the CLI reported it: when it frees up (epoch ms; null when not said), and whether it has. */
export interface UsageLimit {
  resetsAt: number | null;
  reset: boolean;
}

export interface StoredSession {
  /** App-side identity — exists before the CLI assigns its own session id. */
  localId: string;
  /** Provider session id; lets the CLI resume its full context across app restarts. */
  sessionId: string | null;
  /** Taken from the first message; what the list shows until the user names the session. */
  title: string;
  /** The name the user gave the session, which the list shows instead of its title. */
  name?: string;
  createdAt: number;
  updatedAt: number;
  totalCostUsd: number;
  messages: ChatMessage[];
  /** AI CLI that owns `sessionId` — resume ids are not portable across CLIs. */
  providerId?: string;
  /** Provider overrides chosen for this session ("" = provider default). */
  model?: string;
  effort?: string;
  usage?: TokenUsage;
  /** What the CLI's session holds of the project's memory index; absent when it holds none. */
  memoryHanded?: HandedIndex;
}

/**
 * What travels with a turn besides the prompt, none of it shown as the
 * user's words: what the editor is showing (`lib/viewContext`), and the files
 * in view, which decide what a large project memory opens on.
 */
export interface TurnContext {
  view?: string | null;
  focus?: Focus;
  /** The conversation so far, for a new session of a CLI that lost the old one. */
  replay?: string;
}

/**
 * A message written while a turn ran. With a CLI that reads messages as it
 * works it is handed over as soon as the AI has read the one before it, and
 * `sent` is the exact text handed in; the CLI names it by `id` when the AI
 * takes it up, which is when it joins the conversation. Until then, or with
 * any other CLI, it waits for the turn to end and goes out as the next one. A
 * waiting message can be taken back at any time; a handed one, until the AI
 * reads it, from a CLI that gives it back. Taken back to be edited, its text
 * returns to the composer.
 */
export interface QueuedPrompt {
  id: string;
  text: string;
  context: TurnContext;
  sent: string | null;
  /** Being taken back - asked of the CLI, whose answer has not come yet - and what for; null otherwise. */
  withdrawing: Withdrawal | null;
}

/** Why a queued message is taken back: to drop it, or to rewrite it in the composer. */
export type Withdrawal = "discard" | "edit";

interface SessionFile {
  version: 1;
  sessions: StoredSession[];
}

const MAX_SESSIONS_PER_PROJECT = 20;
const TITLE_MAX_CHARS = 60;
const PERMISSION_KEY = "aime.permission";
/** Key of the boolean this setting replaced; read once, to keep the old choice. */
const LEGACY_AUTO_APPROVE_KEY = "aime.autoApprove";
const PROVIDER_KEY = "aime.provider";
const OBSERVED_RUNS_KEY = "aime.observedRuns";
const DEFAULT_PROVIDER = "claude";

/** The CLI the user last picked. Their choice outlives any one conversation. */
function preferredProvider(): string {
  return localStorage.getItem(PROVIDER_KEY) ?? DEFAULT_PROVIDER;
}

/**
 * The conversation to reopen when a project is opened, if any.
 *
 * A conversation cannot change CLI half way - the resume id belongs to the
 * one that made it - so only the newest conversation of the chosen provider
 * is continued. Picking Claude and finding Codex selected on the next launch
 * was this, before: the user's pick was only stored, never allowed to win.
 * The other conversations stay in the history list, and opening one from
 * there switches the provider back with it.
 */
export function sessionToResume<T extends { providerId?: string }>(
  stored: readonly T[],
  preferred: string,
): T | undefined {
  return stored.find((session) => (session.providerId ?? DEFAULT_PROVIDER) === preferred);
}
/** Sign-in happens in a terminal/browser, so the state is polled back in. */
const SIGN_IN_POLL_MS = 2_500;
const SIGN_IN_POLL_TIMEOUT_MS = 5 * 60_000;

/** What each provider's last turn ran on, as remembered from earlier sessions. */
function storedObservedRuns(): Record<string, ObservedRun> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(OBSERVED_RUNS_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, ObservedRun>) : {};
  } catch (error: unknown) {
    console.warn("the remembered models could not be read:", error);
    return {};
  }
}

/** Reads the saved level, adopting the choice made under the old boolean setting. */
function storedPermission(): Permission {
  const stored = localStorage.getItem(PERMISSION_KEY);
  if (stored && PERMISSION_ORDER.includes(stored as Permission)) return stored as Permission;
  return localStorage.getItem(LEGACY_AUTO_APPROVE_KEY) === "false" ? "edits" : "full";
}

function freshSessionIdentity() {
  return {
    localId: crypto.randomUUID(),
    sessionId: null,
    totalCostUsd: 0,
    messages: [],
    sessionUsage: EMPTY_USAGE,
    interrupted: false,
    usageLimit: null,
    memoryHanded: null,
    // What was queued was written for the conversation being left.
    queued: [],
  };
}

/** A session saved while its last turn was still running was closed in the middle of it. */
function endedMidTurn(messages: ChatMessage[]): boolean {
  return messages.at(-1)?.unfinished === true;
}

/**
 * What was said in each message, its tool calls left out: what a CLI that
 * deleted its own record of the session is given back (`ai_restore_session`).
 */
function spokenMessages(messages: ChatMessage[]): { role: ChatMessage["role"]; text: string }[] {
  return messages.map((message) => ({
    role: message.role,
    text: message.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])).join("\n\n"),
  }));
}

function titleOf(messages: ChatMessage[]): string {
  const firstUserText = messages.find((m) => m.role === "user")?.parts.find((p) => p.kind === "text");
  const title = firstUserText?.kind === "text" ? firstUserText.text.trim() : "";
  return title.length > TITLE_MAX_CHARS ? `${title.slice(0, TITLE_MAX_CHARS)}…` : title || "—";
}

/** What the session list calls a session: the user's name for it, else its first message. */
export function sessionLabel(session: Pick<StoredSession, "title" | "name">): string {
  return session.name ?? session.title;
}

/** `session` under a new name; a blank one hands the label back to the session's title. */
export function renamed(session: StoredSession, name: string): StoredSession {
  const trimmed = name.trim();
  if (trimmed !== "") return { ...session, name: trimmed };
  const unnamed = { ...session };
  delete unnamed.name;
  return unnamed;
}

function isSessionFile(value: unknown): value is SessionFile {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { version?: unknown; sessions?: unknown };
  return candidate.version === 1 && Array.isArray(candidate.sessions);
}

interface AiState {
  providerId: string;
  messages: ChatMessage[];
  running: boolean;
  runId: string | null;
  /** Provider session id of the live session (drives `--resume`). */
  sessionId: string | null;
  localId: string;
  createdAt: number;
  totalCostUsd: number;
  /**
   * What this session's CLI holds of the project's memory index, or null when
   * it holds none. The index travels whole once, then only the lines that
   * changed (`handOff` in `lib/knowledge`), and whole again after the CLI
   * compacted what it had.
   */
  memoryHanded: HandedIndex | null;
  /**
   * What the CLI is still running in the background for the live turn. While
   * this is not empty the turn has not ended even if the AI has stopped
   * talking, and this is what the panel shows instead of looking frozen.
   */
  backgroundTasks: BackgroundTask[];
  /** The CLI cannot reach the AI service and is retrying on its own; null otherwise. */
  retrying: ApiRetry | null;
  /** What the last finished turn left running and Aime is following; null when nothing is. */
  leftRunning: LeftRunning | null;
  /** What the live turn is doing right now; null when no turn runs. */
  activity: TurnActivity | null;
  /**
   * Messages written while a turn ran, in the order they were written. They
   * go out together as the next turn once this one ends well; a turn that is
   * stopped or fails hands them back to the composer instead - nothing is
   * sent into a turn the user has just taken control of.
   */
  queued: QueuedPrompt[];
  /**
   * The last turn stopped before it finished - the CLI or the AI service
   * failed, or the app was closed while it ran - so the panel offers to pick
   * it up. A turn the user stopped is not one: that was a decision.
   */
  interrupted: boolean;
  /**
   * The plan's usage limit refused the last turn. Set from the moment the CLI
   * says so until the next message goes out; `reset` once the limit has freed
   * up, which is the moment the person is told and asked to continue.
   */
  usageLimit: UsageLimit | null;
  lastError: string | null;
  /** Provider overrides for this session; "" = let the CLI decide. */
  model: string;
  effort: string;
  /** How much the agent may do on its own. */
  permission: Permission;
  /**
   * What each provider's last turn ran on, by provider id - what "Auto" picked,
   * read from the CLI itself (`providers/ran_on.rs`). Kept across sessions:
   * Auto picks the same again until the CLI's own settings change.
   */
  observedRuns: Record<string, ObservedRun>;
  /**
   * What each CLI said it would run a choice on before any turn
   * (`providers/next_run.rs`), by `expectationKey`. Asked once per model and
   * folder in each run of Aime, since the CLI's settings may change in between.
   */
  expectedRuns: Record<string, RanOn>;
  /** Asks the current CLI what the current choice would run on, unless it already said. */
  expectNextRun: () => Promise<void>;
  /** Every provider Aime can talk to, including ones from providers.json. */
  providers: ProviderSummary[];
  /** Loads the provider list; called once when the AI panel mounts. */
  loadProviders: () => Promise<void>;
  /** Result of the startup CLI probe; "missing" shows an install banner. */
  providerHealth: "unknown" | "ok" | "missing";
  /**
   * What each installed CLI said it offers (`providers/catalog.rs`), by
   * provider id; a provider not yet asked, or one that keeps no list, is
   * absent and the picker falls back to its table (`lib/providers.ts`).
   */
  modelCatalog: Record<string, DiscoveredModel[]>;
  /** null = the CLI offers no sign-in probe, so nothing may be claimed. */
  signedIn: boolean | null;
  /**
   * What changes when a sign-in is done: the CLI's sign-in files being
   * rewritten, and what its status dates a login by; null when there is
   * neither to look at. The signed-in flag above cannot tell a sign-in that
   * expired from one that holds, so a sign-in just done is told by this moving.
   */
  signInStamp: string | null;
  /** Command that signs the user in, run in a terminal on request. */
  loginCommand: string;
  /** Whether an API key is stored in Aime for the current provider, and in use. */
  apiKeyConfigured: boolean;
  /** Whether a key is stored but paused, so the CLI uses its own sign-in. */
  apiKeyPaused: boolean;
  /** What the key's service last said about it; null until asked, or with no key. */
  apiKeyVerdict: KeyVerdict | null;
  /** Stores an API key for the current provider; "" clears it. Write-only. */
  setApiKey: (key: string) => Promise<ApiKeyOutcome>;
  /** Pauses the stored key, or puts it back in use; the next turn starts with the choice. */
  pauseApiKey: (paused: boolean) => Promise<void>;
  /** Asks the key's service whether it still accepts the stored key. */
  checkApiKey: () => Promise<void>;
  checkHealth: () => Promise<void>;
  /** Asks the installed CLI which models it offers right now. */
  loadModels: (providerId: string) => Promise<void>;
  /** Re-probes until the sign-in the user just started lands (or times out). */
  watchSignIn: () => void;
  /** Token totals across the live session's turns. */
  sessionUsage: TokenUsage;
  /** Saved sessions of the current project, most recent first (includes the live one). */
  history: StoredSession[];
  /** Workspace the store is currently bound to (persistence key). */
  projectRoot: string | null;

  /** Binds the store to a workspace: flushes the previous one, restores the latest session. */
  hydrate: (rootPath: string) => Promise<void>;
  /** Unbinds from the workspace (folder closed): flushes, then resets to a clean slate. */
  closeProject: () => void;
  /**
   * Sends one turn. The context travels with the prompt but is never shown
   * as the user's words; so does the project's memory, which the store adds
   * itself when this session has not been handed the current one yet.
   */
  sendPrompt: (prompt: string, cwd: string, context?: TurnContext) => Promise<void>;
  /** Holds a message written while a turn runs; it is sent when that turn ends well. */
  enqueuePrompt: (text: string, context: TurnContext) => void;
  unqueuePrompt: (id: string) => void;
  /** Takes a queued message back into the composer to be rewritten and sent again. */
  editQueuedPrompt: (id: string) => void;
  /**
   * Stops the turn in flight and sends what is queued as the next turn, for
   * when the AI is busy with something - a long command, a wait - that the
   * user does not want to sit out.
   */
  sendQueuedNow: () => Promise<void>;
  /** Stops following what the last turn left running; the processes run on, the AI is not told. */
  stopFollowing: () => void;
  cancel: () => Promise<void>;
  /**
   * Picks an interrupted turn up again: the CLI's own session carries on from
   * where it stopped, or - when it never got as far as starting one - the
   * question is simply asked again.
   */
  resumeTurn: (cwd: string) => Promise<void>;
  /** Puts the project back to how it was before that turn. */
  undoTurn: (messageIndex: number) => Promise<void>;
  newSession: () => void;
  resumeSession: (localId: string) => void;
  /** Names a saved session; a blank name gives it back its automatic title. */
  renameSession: (localId: string, name: string) => void;
  /** Switching CLI starts a new session — resume ids belong to one provider. */
  setProvider: (providerId: string) => void;
  setModel: (model: string) => void;
  setEffort: (effort: string) => void;
  cyclePermission: () => void;
}

/** Patches the last assistant message (the one currently streaming). */
function patchLastAssistant(
  messages: ChatMessage[],
  patch: (last: ChatMessage) => ChatMessage,
): ChatMessage[] {
  const last = messages.at(-1);
  if (!last || last.role !== "assistant") return messages;
  return [...messages.slice(0, -1), patch(last)];
}

/** The turn has ended, one way or another. */
function withoutUnfinished(message: ChatMessage): ChatMessage {
  const ended = { ...message };
  delete ended.unfinished;
  return ended;
}

/**
 * What this turn carries of the project's memory index, and what the CLI
 * holds once it takes the turn. No block when the CLI already holds the
 * current index, the project remembers nothing, or the memory could not be
 * read - which costs the turn its memory, never the turn.
 */
async function memoryToHand(
  root: string,
  focus: Focus,
  handed: HandedIndex | null,
  previous: PreviousTurn | null,
): Promise<MemoryTurn> {
  try {
    return await memoryTurnFor(root, focus, handed, previous);
  } catch (error: unknown) {
    console.warn("the project's memory could not be read:", error);
    return { block: null, handed, workSignature: "" };
  }
}

/** What the last turn of this conversation changed and where it left the work notes; null before the first turn. */
function previousTurnOf(localId: string, earlier: readonly ChatMessage[]): PreviousTurn | null {
  const last = earlier.at(-1);
  if (workNotesAtLastTurn?.localId !== localId || last?.role !== "assistant") return null;
  return { signature: workNotesAtLastTurn.signature, changedFiles: last.changedFiles ?? [] };
}

/**
 * The project as it is before a turn, so an unwanted turn is always
 * reversible. Costs nothing when the AI changes nothing, covers every
 * repository the workspace holds, and is null where it holds none - the UI
 * then offers no undo rather than a lie.
 */
async function checkpointBefore(root: string): Promise<Checkpoint | null> {
  try {
    return await invoke<Checkpoint | null>("checkpoint_create", { root });
  } catch (error: unknown) {
    console.warn("no checkpoint for this turn:", error);
    return null;
  }
}

let listenersReady = false;
/** Most recent stderr line of the running turn — appended to exit errors. */
let lastStderrLine = "";
/** Parser of the turn in flight; parsers carry per-run state, so it is rebuilt each turn. */
let activeParser: EventParser = () => [];
/** When the turn in flight was sent; its duration is the wait the user actually had. */
let turnStartedAt = 0;
/**
 * Which turn may still start a CLI. A turn is on screen the moment it is sent
 * and reaches the CLI a moment later; Stop in between bumps this, and the turn
 * that wakes up to a different number knows it was called off.
 */
let turnGeneration = 0;
/** The session's cost before the turn in flight; the CLI only ever reports the running total. */
let costBeforeTurn = 0;
/** What was picked in Aime for the turn in flight; what the CLI ran on is filed under it. */
let choiceThisTurn = { model: "", effort: "" };
/** Waits for the moment a refused turn's usage limit frees up. */
let limitTimer: ReturnType<typeof setTimeout> | null = null;
/** What the CLI will hold of the memory index once it confirms it took the live turn. */
let memoryHandedThisTurn: HandedIndex | null = null;
/** How the work notes stood when the last turn began, and in which conversation. */
let workNotesAtLastTurn: { localId: string; signature: string } | null = null;
/** The editor's view the AI was last handed in the turn in flight; a message under the same view goes without it. */
let viewHandedThisTurn: string | null = null;
/**
 * The run stopped so that the queue could go out at once. Its exit is the
 * moment to send: the CLI and everything it started are gone by then, so the
 * next turn never resumes the session beside a process still writing to it.
 */
let runStoppedForQueue: string | null = null;
/** The turn that ended last here, and its session; only its leftovers are followed by this store. */
let lastEnded: { runId: string; localId: string } | null = null;
/**
 * A turn that resumed a session and has had no word from the AI yet. A CLI
 * that no longer holds the session fails such a turn at once - Codex 0.146
 * exits 1 with "no rollout found for thread id" and nothing on stdout - so it
 * is sent once more, in a new session told the conversation so far.
 */
let unansweredResume: {
  prompt: string;
  cwd: string;
  context: TurnContext;
  sessionId: string;
  earlier: ChatMessage[];
} | null = null;
/** The session a replayed turn stands in for, put back if the replay fails as well. */
let sessionBeforeReplay: string | null = null;
/** The choices the CLI has been asked about, answered or still answering, by `expectationKey`. */
const askedExpectations = new Set<string>();

/**
 * The turn's own price, from the running total the CLI reports. A session an
 * older Aime saved added that total up turn after turn, so its stored figure
 * can be above what the CLI says; the difference is then no price at all, and
 * none is shown rather than a wrong one - the total itself is corrected.
 */
function turnCost(sessionCostUsd: number | undefined): number | undefined {
  if (sessionCostUsd === undefined) return undefined;
  const cost = sessionCostUsd - costBeforeTurn;
  return cost >= 0 ? cost : undefined;
}

/** Whether the live message's last part is text, which a new answer must not run on from. */
function endsInText(messages: ChatMessage[]): boolean {
  return messages.at(-1)?.parts.at(-1)?.kind === "text";
}

/** What a background task was sent to do, for a subagent whose call this message does not hold. */
function taskLabel(tasks: BackgroundTask[], toolUseId: string): string {
  return tasks.find((task) => task.toolUseId === toolUseId)?.description ?? "";
}
/** Streamed text waiting to be shown, and the frame that will show the next of it. */
const typewriter = new Typewriter();
/**
 * Set when an answer ends while its process lives on - a background task that
 * finishes makes the CLI answer again, into the same message. The next text
 * then starts a paragraph of its own instead of running on from the last word
 * ("WAITINGThe timer finished", measured).
 */
let answerEnded = false;
let revealHandle: number | null = null;
/** What a sign-in is told apart from: the sign-in state before it, and after. */
interface SignInState {
  signedIn: boolean | null;
  stamp: string | null;
}

/**
 * Whether a sign-in happened between two probes: the CLI went from signed out
 * to signed in, or rewrote its sign-in files - the only sign there is of a
 * sign-in that had expired, which the CLI keeps reporting as holding.
 */
function signInDone(before: SignInState, now: SignInState): boolean {
  const cameIn = now.signedIn === true && before.signedIn !== true;
  const rewritten = now.stamp !== null && now.stamp !== before.stamp;
  return cameIn || rewritten;
}

/** Interval id of the sign-in watcher; at most one runs at a time. */
let signInPollId: number | null = null;
/** Whether the `providers.json` listener is up; it is registered once. */
let providersWatched = false;
/** The timer that asks again, while the app stays open, whether the stored key is still accepted. */
let apiKeyWatchId: number | null = null;
/**
 * How often a stored key is checked while the app stays open. Keys expire on
 * a date, not mid-turn, so a few times a day finds one before it fails a turn.
 */
const API_KEY_CHECK_MS = 4 * 60 * 60 * 1000;

function stopSignInWatch(): void {
  if (signInPollId !== null) {
    window.clearInterval(signInPollId);
    signInPollId = null;
  }
}

/** Starts the timer that keeps asking whether the stored key is still accepted; one is enough. */
function watchApiKey(): void {
  if (apiKeyWatchId !== null) return;
  apiKeyWatchId = window.setInterval(() => {
    const { apiKeyConfigured, apiKeyPaused, checkApiKey } = useAi.getState();
    if (apiKeyConfigured || apiKeyPaused) void checkApiKey();
  }, API_KEY_CHECK_MS);
}

export const useAi = create<AiState>((set, get) => {
  /** Writes the project's session file as `history` now has it. */
  const writeHistoryOnce = async () => {
    const { projectRoot, history } = get();
    if (!projectRoot) return;
    const file: SessionFile = { version: 1, sessions: history };
    try {
      await invoke("save_ai_sessions", { rootPath: projectRoot, sessions: file });
    } catch (err: unknown) {
      console.error("failed to save AI sessions:", err);
    }
  };

  /**
   * One write at a time. A turn saves several times, and a long history takes
   * a while to write: calls made while a write is on its way fold into one
   * write after it, of the history as it is by then - so writes never race,
   * and the file always ends as the newest history.
   */
  let writing: Promise<void> | null = null;
  let writeAgain = false;
  const takeWriteAgain = () => {
    const was = writeAgain;
    writeAgain = false;
    return was;
  };
  const writeHistory = async () => {
    if (writing !== null) {
      writeAgain = true;
      return writing;
    }
    writing = (async () => {
      do {
        await writeHistoryOnce();
      } while (takeWriteAgain());
    })();
    try {
      await writing;
    } finally {
      writing = null;
    }
  };

  /** Upserts the live session into history and writes the project's session file. */
  const persist = async () => {
    const { projectRoot, messages, localId, sessionId, createdAt, totalCostUsd, history } = get();
    const { providerId, model, effort, sessionUsage, memoryHanded } = get();
    if (!projectRoot || messages.length === 0) return;
    const live: StoredSession = {
      localId,
      sessionId,
      title: titleOf(messages),
      // The name lives on the saved entry: the live session never holds a copy to go stale.
      name: history.find((s) => s.localId === localId)?.name,
      createdAt,
      updatedAt: Date.now(),
      totalCostUsd,
      messages,
      providerId,
      model,
      effort,
      usage: sessionUsage,
      memoryHanded: memoryHanded ?? undefined,
    };
    const merged = [live, ...history.filter((s) => s.localId !== localId)]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS_PER_PROJECT);
    set({ history: merged });
    await writeHistory();
  };

  /**
   * After a turn, records which files it touched. This is what turns "the AI
   * did something" into a sentence a person can act on - and it is measured
   * from the project itself, not from what the AI claims to have done.
   */
  const recordChangedFiles = async () => {
    const { projectRoot, messages } = get();
    const last = messages.at(-1);
    if (!projectRoot || last?.role !== "assistant" || !last.checkpoint) return;
    try {
      const changedFiles = await invoke<string[]>("checkpoint_diff", {
        root: projectRoot,
        checkpoint: last.checkpoint,
      });
      set((s) => ({ messages: patchLastAssistant(s.messages, (m) => ({ ...m, changedFiles })) }));
      void persist();
    } catch (err: unknown) {
      console.warn("could not tell what the turn changed:", err);
    }
  };

  const showText = (text: string) => {
    if (text === "") return;
    set((s) => ({ messages: patchLastAssistant(s.messages, (m) => appendText(m, text)) }));
  };

  /**
   * Text streams in chunks (see `lib/typewriter`); one frame at a time it is
   * moved onto the screen at the pace it arrives. Anything that is not text -
   * a tool chip, the end of the turn - first shows every character still
   * waiting, so the transcript keeps the CLI's own order.
   */
  const revealFrame = () => {
    revealHandle = null;
    showText(typewriter.take(performance.now()));
    if (typewriter.pending) scheduleReveal();
  };
  const scheduleReveal = () => {
    revealHandle ??= requestAnimationFrame(revealFrame);
  };
  const revealEverything = () => {
    if (revealHandle !== null) cancelAnimationFrame(revealHandle);
    revealHandle = null;
    showText(typewriter.flush());
  };

  /**
   * Files what a turn ran on under its provider, and remembers it for the next session.
   *
   * @param chose what was picked in Aime when that turn ran.
   */
  const noteRanOn = (providerId: string, ranOn: RanOn, chose = choiceThisTurn) => {
    const previous = get().observedRuns[providerId];
    const observedRuns = { ...get().observedRuns, [providerId]: observe(previous, { ranOn, chose }) };
    set({ observedRuns });
    try {
      localStorage.setItem(OBSERVED_RUNS_KEY, JSON.stringify(observedRuns));
    } catch (error: unknown) {
      console.warn("the models a turn ran on could not be remembered:", error);
    }
  };

  /**
   * Reads what the session's last turn ran on out of the CLI's record of it -
   * after a turn, and as soon as a conversation is reopened, so the pickers
   * say what Auto picks before anything is sent - otherwise a fresh window
   * shows a bare "Auto" until a turn has run in it.
   */
  const readRanOn = async (chose = choiceThisTurn) => {
    const { providerId, sessionId } = get();
    if (sessionId === null) return;
    try {
      const ranOn = await invoke<RanOn | null>("provider_ran_on", { providerId, sessionId });
      if (ranOn !== null) noteRanOn(providerId, ranOn, chose);
    } catch (error: unknown) {
      console.warn("what the turn ran on could not be read:", error);
    }
  };

  /** Patches the turn being written. */
  const patchLive = (patch: (message: ChatMessage) => ChatMessage) => {
    set((s) => ({ messages: patchLastAssistant(s.messages, patch) }));
  };

  /**
   * The AI service refused a turn on the plan's usage limit. A limit that runs
   * out mid-task is the one failure that mends itself, so when it frees up the
   * person is told and the panel offers to carry on - nothing is sent without
   * them.
   */
  const expectLimitReset = (resetsAt: number | null) => {
    // One refusal is told twice - by the report with the reset time, and by the
    // line that carries no time: the second must not forget the first's.
    if (resetsAt === null && get().usageLimit?.reset === false) return;
    if (limitTimer !== null) clearTimeout(limitTimer);
    limitTimer = null;
    set({ usageLimit: { resetsAt, reset: false } });
    if (resetsAt === null) return;
    const localId = get().localId;
    limitTimer = setTimeout(
      () => {
        limitTimer = null;
        // Another message went out, or another conversation is on screen: this limit is no longer the story.
        if (get().localId !== localId || get().usageLimit === null) return;
        set({ usageLimit: { resetsAt, reset: true } });
        notify(translate("ai.limitResetTitle"), translate("ai.limitResetBody")).catch((error: unknown) => {
          console.warn("the limit reset could not be announced:", error);
        });
      },
      Math.max(0, resetsAt - Date.now()),
    );
  };

  const applyUiEvent = (ev: UiAiEvent) => {
    // Progress on a call's input is not part of the transcript, so the text
    // already waiting need not be hurried out for it.
    if (ev.kind !== "message-delta" && ev.kind !== "tool-input") revealEverything();
    // Anything the AI says or does means the connection is back.
    if (ev.kind !== "retrying" && ev.kind !== "background" && get().retrying) set({ retrying: null });
    if (ev.kind === "message-delta" || ev.kind === "tool-start" || ev.kind === "tool-call") {
      unansweredResume = null;
    }
    const activity = get().activity;
    if (activity !== null) {
      const next = activityAfter(activity, ev, Date.now());
      if (next !== activity) set({ activity: next });
    }
    switch (ev.kind) {
      case "session-info":
        // The CLI took the turn, memory included: from here the session holds it.
        set({ sessionId: ev.sessionId, memoryHanded: memoryHandedThisTurn });
        if (ev.model !== undefined) noteRanOn(get().providerId, { model: ev.model });
        // Saved now, while the turn is still marked unfinished: if the app is
        // closed before the turn ends, this id is what lets it be continued.
        void persist();
        break;
      case "ran-on":
        noteRanOn(get().providerId, { model: ev.model });
        break;
      case "withdrawal":
        // Not taken back means the AI has it: the message joins the
        // conversation, if its echo has not already put it there.
        if (ev.withdrawn) dropFromQueue(ev.id);
        else moveReadIntoConversation({ id: ev.id });
        handOverNext();
        break;
      case "user-read":
        answerEnded = false;
        moveReadIntoConversation(ev);
        handOverNext();
        break;
      case "limit":
        expectLimitReset(ev.resetsAt ?? null);
        break;
      case "compacted":
        // What the CLI summarised may or may not still hold the index; the
        // next turn hands it over again rather than trusting the summary.
        set({ memoryHanded: null });
        break;
      case "retrying":
        set({ retrying: { attempt: ev.attempt, maxAttempts: ev.maxAttempts } });
        break;
      case "message-delta":
        typewriter.push(
          answerEnded && endsInText(get().messages) ? `\n\n${ev.text}` : ev.text,
          performance.now(),
        );
        answerEnded = false;
        scheduleReveal();
        break;
      case "tool-start":
        patchLive((m) => withToolStarted(m, ev.id, ev.name));
        break;
      case "tool-input": {
        const { detail } = ev;
        if (detail !== undefined) patchLive((m) => withToolSubject(m, ev.id, detail));
        break;
      }
      case "tool-call": {
        const label = ev.parentId === undefined ? "" : taskLabel(get().backgroundTasks, ev.parentId);
        patchLive((m) => withToolCall(m, ev, label));
        break;
      }
      case "tool-result":
        patchLive((m) => withToolResult(m, ev.id, ev.failed));
        break;
      case "background":
        set({ backgroundTasks: ev.tasks });
        break;
      case "done":
        answerEnded = true;
        // One process can end several answers (a background task finishing
        // starts another), and every one of them reports the running total.
        set((s) => ({
          messages: patchLastAssistant(s.messages, (m) => ({
            ...m,
            costUsd: turnCost(ev.sessionCostUsd) ?? m.costUsd,
            usage: ev.usage ? addUsage(m.usage ?? EMPTY_USAGE, ev.usage) : m.usage,
          })),
          totalCostUsd: ev.sessionCostUsd ?? s.totalCostUsd,
          sessionUsage: ev.usage ? addUsage(s.sessionUsage, ev.usage) : s.sessionUsage,
          sessionId: ev.sessionId ?? s.sessionId,
        }));
        break;
      case "error":
        set({ lastError: ev.message });
        break;
    }
  };

  /** Whatever ended the turn - the CLI exiting or the user stopping it - it ends the same way. */
  const endTurn = () => {
    revealEverything();
    const durationMs = Date.now() - turnStartedAt;
    set((s) => ({
      running: false,
      runId: null,
      backgroundTasks: [],
      retrying: null,
      activity: null,
      messages: patchLastAssistant(s.messages, (m) => ({ ...withoutUnfinished(m), durationMs })),
    }));
  };

  /**
   * Sends the turn again in a new session, told what was said before. The
   * failed attempt leaves the conversation: the prompt is asked again.
   */
  const replayInNewSession = (lost: NonNullable<typeof unansweredResume>) => {
    sessionBeforeReplay = lost.sessionId;
    set((s) => ({ sessionId: null, memoryHanded: null, lastError: null, messages: s.messages.slice(0, -2) }));
    const replay = conversationReplay(spokenMessages(lost.earlier));
    void get().sendPrompt(lost.prompt, lost.cwd, { ...lost.context, replay });
  };

  /**
   * Ends what a replay stood in for: a new session that worked holds the
   * conversation now, and one that failed too gives the old one back, so a
   * passing outage does not cost the chat its session.
   */
  const endReplay = (failed: boolean) => {
    if (sessionBeforeReplay === null) return;
    if (failed) set({ sessionId: sessionBeforeReplay });
    sessionBeforeReplay = null;
  };

  /**
   * Takes a message out of the queue for good. One taken back to be edited
   * goes back to the composer, ahead of whatever is being written there.
   */
  const dropFromQueue = (id: string) => {
    const item = get().queued.find((queued) => queued.id === id);
    if (item === undefined) return;
    set((s) => ({ queued: s.queued.filter((queued) => queued.id !== id) }));
    if (item.withdrawing === "edit") useComposer.getState().prepend(item.text);
  };

  /**
   * Settles the queue once a turn has ended and returns what is still in it.
   * A message being taken back then was never read - had it been, the CLI's
   * echo would have moved it into the conversation - so it goes, as asked:
   * dropped, or back to the composer to be edited.
   */
  const settleQueue = () => {
    get()
      .queued.filter((item) => item.withdrawing !== null)
      .forEach((item) => {
        dropFromQueue(item.id);
      });
    return get().queued;
  };

  /** Sends what was queued during the turn that just ended well, as one turn. */
  const sendQueued = () => {
    const queued = settleQueue();
    const { projectRoot } = get();
    const last = queued.at(-1);
    if (last === undefined || projectRoot === null) return;
    set({ queued: [] });
    // The editor's view as it was when the last of them was written.
    void get().sendPrompt(queued.map((item) => item.text).join("\n\n"), projectRoot, last.context);
  };

  /** A handed message the AI has read leaves the queue for its place in the conversation. */
  const moveReadIntoConversation = (echoed: { id?: string; text?: string }) => {
    const read = withQueuedRead(get().messages, get().queued, echoed);
    if (read !== null) set(read);
  };

  /** Hands the turn the next queued message, once it has read the one before. */
  const handOverNext = () => {
    const next = nextToHandOver(get().queued);
    if (next !== undefined) void handOver(next);
  };

  /**
   * Hands a queued message to the turn in flight, when its CLI reads messages
   * as it works. Marked handed over before the call so it cannot be taken back
   * in the meantime; a turn that ended first (`INPUT_CLOSED`) hands it back to
   * the queue, and it goes out as the next turn, as from any other CLI. The
   * editor's view goes with it only when it changed since the AI last saw it.
   */
  const handOver = async (item: QueuedPrompt) => {
    const { runId, providerId, providers } = get();
    if (runId === null || !providers.some((p) => p.id === providerId && p.steers)) return;
    const view = item.context.view ?? null;
    const changedView = view === viewHandedThisTurn ? null : view;
    if (view !== null) viewHandedThisTurn = view;
    const sent = [changedView, item.text].filter(Boolean).join("\n\n");
    const mark = (value: string | null) => {
      set((s) => ({ queued: s.queued.map((q) => (q.id === item.id ? { ...q, sent: value } : q)) }));
    };
    mark(sent);
    try {
      await invoke("ai_steer", { runId, text: sent, id: item.id });
    } catch (error: unknown) {
      if (!String(error).includes("INPUT_CLOSED")) {
        console.error("could not hand the message to the turn:", error);
      }
      mark(null);
    }
  };

  /** The effort the CLI would give `model` in a new turn, or null when it cannot say. */
  const autoEffortOf = async (model: string): Promise<string | null> => {
    await get().expectNextRun();
    const { providerId, projectRoot, expectedRuns } = get();
    if (projectRoot === null) return null;
    const key = expectationKey(providerId, projectRoot, model);
    return key in expectedRuns ? (expectedRuns[key].effort ?? null) : null;
  };

  /**
   * Puts the running CLI on the model and effort now picked. A CLI that takes
   * message after message in one process keeps that process for as long as
   * the AI has work in the background - often an hour - so a choice made
   * meanwhile goes to it at once instead of waiting for the next process.
   * Auto's effort is sent as the effort the CLI names for a new turn: cleared
   * in a live process, Claude Code 2.1.327 falls back to the model's built-in
   * effort and skips the one in the user's settings.
   */
  const switchRunningChoice = async () => {
    const { runId, providerId, providers, model, effort } = get();
    if (runId === null || !providers.some((p) => p.id === providerId && p.steers)) return;
    if (model === choiceThisTurn.model && effort === choiceThisTurn.effort) return;
    choiceThisTurn = { model, effort };
    const effortToRun = effort === "" ? await autoEffortOf(model) : effort;
    const superseded = choiceThisTurn.model !== model || choiceThisTurn.effort !== effort;
    if (superseded || get().runId !== runId) return;
    try {
      await invoke("ai_switch_model", { runId, model: model || null, effort: effortToRun });
    } catch (error: unknown) {
      // A turn that ended meanwhile is no loss: the next one starts on the choice.
      if (!String(error).includes("INPUT_CLOSED")) console.error("could not switch the running turn:", error);
    }
  };

  /**
   * Takes back a message already handed over, from a CLI that gives one back.
   * It leaves the queue only when the CLI says the AI never read it
   * (`withdrawal`); one read in the meantime joins the conversation as it
   * would have anyway, so the chat never shows a message gone that the AI has.
   */
  const withdraw = async (item: QueuedPrompt, purpose: Withdrawal) => {
    const { runId, providerId, providers } = get();
    if (runId === null || !providers.some((p) => p.id === providerId && p.withdraws)) return;
    const mark = (withdrawing: Withdrawal | null) => {
      set((s) => ({ queued: s.queued.map((q) => (q.id === item.id ? { ...q, withdrawing } : q)) }));
    };
    mark(purpose);
    try {
      await invoke("ai_withdraw", { runId, id: item.id });
    } catch (error: unknown) {
      if (!String(error).includes("INPUT_CLOSED")) {
        console.error("could not take the message back:", error);
      }
      mark(null);
    }
  };

  /** Takes a queued message back: at once while it waits, through the CLI once handed over. */
  const takeBack = (id: string, purpose: Withdrawal) => {
    const item = get().queued.find((queued) => queued.id === id);
    if (item === undefined || item.withdrawing !== null) return;
    if (item.sent !== null) {
      void withdraw(item, purpose);
      return;
    }
    set((s) => ({ queued: s.queued.map((q) => (q.id === id ? { ...q, withdrawing: purpose } : q)) }));
    dropFromQueue(id);
  };

  /** Puts what was queued back where it was written, for a turn that will not carry on by itself. */
  const returnQueued = () => {
    const queued = settleQueue();
    if (queued.length === 0) return;
    set({ queued: [] });
    useComposer.getState().prepend(queued.map((item) => item.text).join("\n\n"));
  };

  /** The turn being written, when it is the run `runId`. */
  const liveTurn = (runId: string) => (get().runId === runId ? { runId, localId: get().localId } : null);

  /**
   * Takes in news of what a finished turn left running. Running processes
   * are shown; once the last one ends, the AI is told in the turn's session -
   * as the next turn, or queued behind the one running now.
   */
  const followLeftRunning = ({ run_id: runId, processes }: LeftRunningPayload) => {
    const followed = get().leftRunning;
    if (processes.length > 0) {
      // A turn whose CLI stays up for a background task is followed while it runs.
      const turn = lastEnded?.runId === runId ? lastEnded : liveTurn(runId);
      if (followed?.runId === runId) {
        set({ leftRunning: { ...followed, processes } });
      } else if (turn !== null) {
        if (followed !== null) void invoke("ai_unfollow", { runId: followed.runId });
        set({ leftRunning: { ...turn, processes } });
      }
      return;
    }
    if (followed?.runId !== runId) return;
    set({ leftRunning: null });
    const { localId, projectRoot, running } = get();
    if (followed.localId !== localId || projectRoot === null) return;
    const ended = translate("ai.leftRunningEnded", { processes: processNames(followed.processes) });
    if (running) get().enqueuePrompt(ended, {});
    else void get().sendPrompt(ended, projectRoot);
  };

  /**
   * A sign-in the person did on request is finished: they are told, and the
   * turn the expired sign-in cut off carries on - they asked for that work,
   * and the sign-in was all that stood in its way.
   */
  const completeSignIn = () => {
    const { lastError, interrupted, running, projectRoot } = get();
    const waitedOnIt = lastError !== null && asksToSignInAgain(lastError);
    const resumeIn = waitedOnIt && interrupted && !running ? projectRoot : null;
    told(
      translate("ai.signedInTitle"),
      translate(resumeIn === null ? "ai.signedInReady" : "ai.signedInResuming"),
    );
    if (!waitedOnIt) return;
    set({ lastError: null });
    if (resumeIn !== null) void get().resumeTurn(resumeIn);
  };

  const ensureListeners = async () => {
    if (listenersReady) return;
    listenersReady = true;
    await listen<StreamPayload>("ai:stream", ({ payload }) => {
      if (payload.run_id !== get().runId) return;
      activeParser(payload.event).forEach(applyUiEvent);
    });
    await listen<ExitPayload>("ai:exit", ({ payload }) => {
      if (payload.run_id !== get().runId) return;
      lastEnded = { runId: payload.run_id, localId: get().localId };
      endTurn();
      void recordChangedFiles();
      void readRanOn();
      if (payload.run_id === runStoppedForQueue) {
        runStoppedForQueue = null;
        void persist();
        sendQueued();
        return;
      }
      // Stop ends a turn without an exit code and is not listened for here,
      // so anything but 0 is the CLI or the AI service giving up.
      const failed = payload.code !== 0;
      const lost = failed ? unansweredResume : null;
      unansweredResume = null;
      endReplay(failed);
      if (lost !== null) {
        replayInNewSession(lost);
        return;
      }
      // What the CLI said about it ("API Error: Connection refused …") beats
      // its stderr, which beats a bare exit code.
      if (failed && get().lastError === null) {
        const detail = lastStderrLine ? `\n${lastStderrLine}` : "";
        set({ lastError: translate("ai.exitWithCode", { code: String(payload.code) }) + detail });
      }
      set({ interrupted: failed });
      void persist();
      if (failed) returnQueued();
      else sendQueued();
    });
    await listen<LeftRunningPayload>("ai:left-running", ({ payload }) => {
      followLeftRunning(payload);
    });
    await listen<StreamPayload>("ai:stderr", ({ payload }) => {
      if (typeof payload.event === "string" && payload.event.trim()) {
        lastStderrLine = payload.event.trim();
      }
      console.warn("[ai stderr]", payload.event);
    });
  };

  return {
    providerId: preferredProvider(),
    messages: [],
    running: false,
    runId: null,
    sessionId: null,
    localId: crypto.randomUUID(),
    createdAt: Date.now(),
    totalCostUsd: 0,
    memoryHanded: null,
    backgroundTasks: [],
    retrying: null,
    leftRunning: null,
    activity: null,
    queued: [],
    interrupted: false,
    usageLimit: null,
    lastError: null,
    model: "",
    effort: "",
    permission: storedPermission(),
    observedRuns: storedObservedRuns(),
    expectedRuns: {},
    providers: [],
    providerHealth: "unknown",
    modelCatalog: {},
    signedIn: null,
    signInStamp: null,
    loginCommand: "",
    apiKeyConfigured: false,
    apiKeyPaused: false,
    apiKeyVerdict: null,
    sessionUsage: EMPTY_USAGE,
    history: [],
    projectRoot: null,

    hydrate: async (rootPath) => {
      if (get().projectRoot === rootPath) return;
      await persist(); // flush the previous project's live session
      let stored: StoredSession[] = [];
      try {
        const value = await invoke<unknown>("load_ai_sessions", { rootPath });
        if (isSessionFile(value)) stored = value.sessions;
      } catch (err: unknown) {
        console.error("failed to load AI sessions:", err);
      }
      const providerId = preferredProvider();
      const latest = sessionToResume(stored, providerId);
      set({
        projectRoot: rootPath,
        history: stored,
        lastError: null,
        running: false,
        runId: null,
        backgroundTasks: [],
        activity: null,
        queued: [],
        // Continue where the project left off, or start clean.
        ...(latest
          ? {
              localId: latest.localId,
              sessionId: latest.sessionId,
              createdAt: latest.createdAt,
              totalCostUsd: latest.totalCostUsd,
              messages: latest.messages,
              interrupted: endedMidTurn(latest.messages),
              providerId,
              model: latest.model ?? "",
              effort: latest.effort ?? "",
              sessionUsage: latest.usage ?? EMPTY_USAGE,
              memoryHanded: latest.memoryHanded ?? null,
            }
          : { ...freshSessionIdentity(), createdAt: Date.now(), providerId, model: "", effort: "" }),
      });
      void readRanOn({ model: get().model, effort: get().effort });
    },

    loadProviders: async () => {
      try {
        set({ providers: await invoke<ProviderSummary[]>("list_providers") });
      } catch (err: unknown) {
        console.error("failed to list providers:", err);
      }
      // Rust re-reads providers.json whenever it changes and says so; picking
      // that up here is what lets a newly configured CLI appear in the picker
      // without a restart. Registered on the first load and kept for the
      // session - there is exactly one provider list to keep fresh.
      if (providersWatched) return;
      providersWatched = true;
      await listen("providers:changed", () => {
        void get().loadProviders();
      });
    },

    checkHealth: async () => {
      const probed = get().providerId;
      try {
        const health = await invoke<ProviderHealth>("provider_health", { providerId: probed });
        // The user may have switched provider while the probe was in flight.
        if (get().providerId !== probed) return;
        set({
          providerHealth: health.installed ? "ok" : "missing",
          signedIn: health.signedIn,
          signInStamp: health.signInStamp,
          loginCommand: health.loginCommand,
          apiKeyConfigured: health.apiKey,
          apiKeyPaused: health.apiKeyPaused,
        });
        if (health.apiKey || health.apiKeyPaused) void get().checkApiKey();
        else set({ apiKeyVerdict: null });
        watchApiKey();
        // The CLI is there: it is the one source of what it can run today.
        if (health.installed) void get().loadModels(probed);
      } catch (err: unknown) {
        console.error("provider health check failed:", err);
      }
    },

    expectNextRun: async () => {
      const { providerId, projectRoot, model } = get();
      if (projectRoot === null) return;
      const key = expectationKey(providerId, projectRoot, model);
      if (askedExpectations.has(key)) return;
      askedExpectations.add(key);
      try {
        const ranOn = await invoke<RanOn | null>("provider_next_run", {
          providerId,
          model,
          cwd: projectRoot,
        });
        if (ranOn !== null) set((s) => ({ expectedRuns: { ...s.expectedRuns, [key]: ranOn } }));
      } catch (error: unknown) {
        // Not asked, then: the next time this choice comes round asks again.
        askedExpectations.delete(key);
        console.warn(`${providerId} could not say what it would run on:`, error);
      }
    },

    loadModels: async (providerId) => {
      try {
        const models = await invoke<DiscoveredModel[]>("provider_models", { providerId });
        set((s) => ({ modelCatalog: { ...s.modelCatalog, [providerId]: models } }));
      } catch (err: unknown) {
        // The picker keeps its fallback table; the log says why the CLI could not be read.
        console.warn(`the models of ${providerId} could not be read:`, err);
      }
    },

    watchSignIn: () => {
      stopSignInWatch();
      void (async () => {
        // What the sign-in is told apart from is read now, not taken from an
        // earlier probe: a turn since then may have refreshed the credentials.
        await get().checkHealth();
        const before = { signedIn: get().signedIn, stamp: get().signInStamp };
        const startedAt = Date.now();
        stopSignInWatch();
        signInPollId = window.setInterval(() => {
          // Give up quietly if the user abandoned the sign-in — the probe is
          // cheap, but nothing should poll forever in the background.
          if (Date.now() - startedAt > SIGN_IN_POLL_TIMEOUT_MS) {
            stopSignInWatch();
            return;
          }
          void get()
            .checkHealth()
            .then(() => {
              // Ended - by Stop, a timeout or a newer watch - while the probe ran.
              if (signInPollId === null) return;
              const now = get();
              if (!signInDone(before, { signedIn: now.signedIn, stamp: now.signInStamp })) return;
              stopSignInWatch();
              completeSignIn();
            });
        }, SIGN_IN_POLL_MS);
      })();
    },

    closeProject: () => {
      void persist();
      set({
        ...freshSessionIdentity(),
        createdAt: Date.now(),
        projectRoot: null,
        history: [],
        lastError: null,
        running: false,
        runId: null,
        backgroundTasks: [],
        activity: null,
      });
    },

    sendPrompt: async (prompt, cwd, context = {}) => {
      if (get().running) return;
      const generation = ++turnGeneration;
      answerEnded = false;
      lastStderrLine = "";
      turnStartedAt = Date.now();
      costBeforeTurn = get().totalCostUsd;
      choiceThisTurn = { model: get().model, effort: get().effort };
      const earlierMessages = get().messages;
      // On screen before anything is awaited: the checkpoint and the memory
      // below take a moment on a large project, and a message that appears
      // that moment after Enter reads as a slow app.
      set((s) => ({
        lastError: null,
        running: true,
        backgroundTasks: [],
        interrupted: false,
        usageLimit: null,
        activity: { kind: "waiting", since: turnStartedAt },
        messages: [
          ...s.messages,
          { role: "user", parts: [{ kind: "text", text: prompt }] },
          { role: "assistant", parts: [], unfinished: true },
        ],
      }));
      await ensureListeners();
      const localId = get().localId;
      const [memory, checkpoint] = await Promise.all([
        memoryToHand(cwd, context.focus ?? [], get().memoryHanded, previousTurnOf(localId, earlierMessages)),
        checkpointBefore(cwd),
      ]);
      if (generation !== turnGeneration) return;
      memoryHandedThisTurn = memory.handed;
      workNotesAtLastTurn = { localId, signature: memory.workSignature };
      viewHandedThisTurn = context.view ?? null;
      if (checkpoint !== null) patchLive((m) => ({ ...m, checkpoint }));

      const provider = get().providers.find((candidate) => candidate.id === get().providerId);
      activeParser = createEventParser({
        id: get().providerId,
        parser: provider?.parser,
        textField: provider?.textField,
        sessionField: provider?.sessionField,
      });
      try {
        const sessionId = get().sessionId;
        unansweredResume =
          sessionId === null ? null : { prompt, cwd, context, sessionId, earlier: earlierMessages };
        if (sessionId !== null) {
          await invoke<boolean>("ai_restore_session", {
            providerId: get().providerId,
            sessionId,
            cwd,
            messages: spokenMessages(earlierMessages),
          });
        }
        const runId = await invoke<string>("ai_send_prompt", {
          providerId: get().providerId,
          prompt: [context.replay, context.view, memory.block, prompt].filter(Boolean).join("\n\n"),
          cwd,
          sessionId,
          options: {
            model: get().model || null,
            effort: get().effort || null,
            permission: get().permission,
          },
        });
        // Stopped while the CLI was starting: there was no run to stop yet.
        if (generation !== turnGeneration) await invoke("ai_cancel", { runId });
        else {
          set({ runId });
          // Written while the CLI was still starting: handed over now that it runs.
          handOverNext();
        }
      } catch (e) {
        unansweredResume = null;
        endReplay(true);
        if (generation !== turnGeneration) return;
        set((s) => ({
          running: false,
          activity: null,
          lastError: formatProviderError(e),
          messages: patchLastAssistant(s.messages, withoutUnfinished),
        }));
        returnQueued();
        void persist();
      }
    },

    enqueuePrompt: (text, context) => {
      const item: QueuedPrompt = { id: crypto.randomUUID(), text, context, sent: null, withdrawing: null };
      set((s) => ({ queued: [...s.queued, item] }));
      handOverNext();
    },

    unqueuePrompt: (id) => {
      takeBack(id, "discard");
    },

    editQueuedPrompt: (id) => {
      takeBack(id, "edit");
    },

    sendQueuedNow: async () => {
      const { runId, queued } = get();
      if (runId === null || queued.length === 0) return;
      runStoppedForQueue = runId;
      await invoke("ai_cancel", { runId });
    },

    stopFollowing: () => {
      const followed = get().leftRunning;
      if (followed === null) return;
      set({ leftRunning: null });
      void invoke("ai_unfollow", { runId: followed.runId });
    },

    resumeTurn: async (cwd) => {
      const { sessionId, messages, running, usageLimit } = get();
      if (running) {
        // A CLI kept up for a background task was refused and still runs: it
        // takes the message that carries it on, once the limit has freed up.
        if (usageLimit === null) return;
        set({ usageLimit: null });
        get().enqueuePrompt(translate("ai.continuePrompt"), {});
        return;
      }
      if (sessionId !== null) {
        // The cut-off turn is being dealt with; it must not offer itself again.
        set({ messages: patchLastAssistant(messages, withoutUnfinished) });
        await get().sendPrompt(translate("ai.continuePrompt"), cwd);
        return;
      }
      // No session means nothing reached the CLI's memory: the failed turn is
      // replaced by the same question, asked again.
      const questionAt = messages.map((m) => m.role).lastIndexOf("user");
      const question = messages.at(questionAt)?.parts.find((part) => part.kind === "text");
      if (questionAt === -1 || question?.kind !== "text") return;
      set({ messages: messages.slice(0, questionAt) });
      await get().sendPrompt(question.text, cwd);
    },

    cancel: async () => {
      const { runId } = get();
      turnGeneration++;
      endTurn();
      returnQueued();
      void persist();
      if (runId) await invoke("ai_cancel", { runId });
    },

    undoTurn: async (messageIndex) => {
      const { projectRoot, messages } = get();
      const target = messages[messageIndex];
      if (!projectRoot || !target.checkpoint) return;
      set({ lastError: null });
      try {
        await invoke<number>("checkpoint_restore", {
          root: projectRoot,
          checkpoint: target.checkpoint,
        });
        set((s) => ({
          messages: s.messages.map((message, index) =>
            index === messageIndex ? { ...message, undone: true } : message,
          ),
        }));
        // The tree, the editor and the Git panel all read from disk.
        useWorkspace.getState().refreshTree();
        void persist();
      } catch (err: unknown) {
        set({ lastError: String(err) });
      }
    },

    newSession: () => {
      returnQueued();
      void persist();
      set({ ...freshSessionIdentity(), createdAt: Date.now(), lastError: null });
    },

    resumeSession: (localId) => {
      const { running, history } = get();
      if (running) return;
      const target = history.find((s) => s.localId === localId);
      if (!target) return;
      void persist();
      set({
        localId: target.localId,
        sessionId: target.sessionId,
        createdAt: target.createdAt,
        totalCostUsd: target.totalCostUsd,
        messages: target.messages,
        interrupted: endedMidTurn(target.messages),
        providerId: target.providerId ?? DEFAULT_PROVIDER,
        model: target.model ?? "",
        effort: target.effort ?? "",
        sessionUsage: target.usage ?? EMPTY_USAGE,
        memoryHanded: target.memoryHanded ?? null,
        lastError: null,
      });
      void readRanOn({ model: get().model, effort: get().effort });
    },

    renameSession: (localId, name) => {
      set((s) => ({
        history: s.history.map((session) => (session.localId === localId ? renamed(session, name) : session)),
      }));
      void writeHistory();
    },

    setProvider: (providerId) => {
      if (get().providerId === providerId || get().running) return;
      localStorage.setItem(PROVIDER_KEY, providerId);
      stopSignInWatch(); // the watcher belonged to the previous CLI
      void persist();
      // Model/effort names and the resume id belong to the previous CLI.
      set({
        ...freshSessionIdentity(),
        createdAt: Date.now(),
        providerId,
        model: "",
        effort: "",
        lastError: null,
        providerHealth: "unknown",
        signedIn: null,
        signInStamp: null,
        apiKeyConfigured: false,
        apiKeyPaused: false,
        apiKeyVerdict: null,
      });
    },

    setApiKey: async (key) => {
      const providerId = get().providerId;
      // The key goes straight to Rust and never into this store: the health
      // re-probe is what tells the UI a key now exists (or no longer does).
      const outcome = await invoke<ApiKeyOutcome>("provider_set_api_key", { providerId, key });
      await get().checkHealth();
      return outcome;
    },

    pauseApiKey: async (paused) => {
      await invoke("provider_pause_api_key", { providerId: get().providerId, paused });
      await get().checkHealth();
    },

    checkApiKey: async () => {
      const asked = get().providerId;
      try {
        const verdict = await invoke<KeyVerdict>("provider_check_api_key", { providerId: asked });
        if (get().providerId === asked) set({ apiKeyVerdict: verdict });
      } catch (err: unknown) {
        console.warn(`the API key of ${asked} could not be checked:`, err);
      }
    },

    setModel: (model) => {
      // Effort levels are per model — drop one the new model cannot accept.
      const supported = effortsOf(get().providerId, model);
      const effort = supported.some((o) => o.value === get().effort) ? get().effort : "";
      set({ model, effort });
      void switchRunningChoice();
    },

    setEffort: (effort) => {
      set({ effort });
      void switchRunningChoice();
    },

    cyclePermission: () => {
      const next =
        PERMISSION_ORDER[(PERMISSION_ORDER.indexOf(get().permission) + 1) % PERMISSION_ORDER.length];
      localStorage.setItem(PERMISSION_KEY, next);
      set({ permission: next });
    },
  };
});
