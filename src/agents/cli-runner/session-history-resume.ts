import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  readCliTranscriptRunMetadata,
  resolveCliTranscriptResumeStart,
} from "../../config/sessions/cli-session-binding.js";
import type { CliSessionBinding } from "../../config/sessions/types.js";
import {
  normalizeInputProvenance,
  shouldPreserveUserFacingSessionStateForInputProvenance,
} from "../../sessions/input-provenance.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import type { TranscriptModelRow } from "../../shared/transcript-only-openclaw-assistant.js";
import type { SessionEntry, SessionMessageEntry } from "../sessions/session-manager.js";

type CliTurnKind = "ordinary" | "preserved" | "background";
export type CliReply = {
  index: number;
  kind: CliTurnKind;
};

export function classifyCliReplies(entries: SessionEntry[], provider: string | undefined) {
  const replies: CliReply[] = [];
  let kind: CliTurnKind = "ordinary";
  entries.forEach((entry, index) => {
    if (entry.type !== "message") {
      return;
    }
    const { message } = entry;
    if (message.role === "user") {
      const provenance = normalizeInputProvenance(
        "provenance" in message ? message.provenance : undefined,
      );
      kind = !shouldPreserveUserFacingSessionStateForInputProvenance(provenance)
        ? "ordinary"
        : provenance?.kind === "inter_session"
          ? "preserved"
          : "background";
    } else if (message.role === "assistant" && message.provider === provider) {
      const runId = readCliTranscriptRunMetadata(message)?.runId;
      const announced = typeof runId === "string" && runId.startsWith("announce:");
      replies.push({
        index,
        kind: announced ? "preserved" : kind,
      });
    }
  });
  return replies;
}

export function resolveResetWindowStart(entries: SessionEntry[]): number {
  const boundaryIndex = entries.findLastIndex((entry) => entry.type === "reset");
  const boundary = entries[boundaryIndex];
  if (boundary?.type !== "reset") {
    return 0;
  }
  const keptIndex = entries.findIndex((entry) => entry.id === boundary.firstKeptEntryId);
  return keptIndex >= 0 && keptIndex < boundaryIndex ? keptIndex : boundaryIndex + 1;
}

function stoppedPromptKey(message: object): string | undefined {
  const abort = asOptionalRecord(asOptionalRecord(message)?.openclawAbort);
  return abort?.aborted === true && typeof abort.runId === "string"
    ? buildRunUserTurnIdempotencyKey(abort.runId)
    : undefined;
}

function steeredPromptKey(message: object): string | undefined {
  const runId = readCliTranscriptRunMetadata(message)?.steerTargetRunId;
  return typeof runId === "string" ? buildRunUserTurnIdempotencyKey(runId) : undefined;
}

export function limitCliForkReplayTurns<
  T extends { entry: SessionMessageEntry; message: { role: string } },
>(turns: T[], openerId: string | undefined, limit: number): T[] {
  // A quoted scheduler notice renders as user context from a mirror row; it stays with the input
  // that follows it.
  const noticeFor = new Map<T, T>();
  turns.forEach((turn, index) => {
    const next = turns[index + 1];
    if (next && turn.entry.message.role === "assistant" && turn.message.role === "user") {
      noticeFor.set(next, turn);
    }
  });
  const notices = new Set(noticeFor.values());
  const opener = turns.find(({ entry }) => entry.id === openerId);
  const openerNotice = opener && noticeFor.get(opener);
  const kept = new Set([...(opener ? [opener] : []), ...(openerNotice ? [openerNotice] : [])]);
  const exchanges = new Map<string | SessionMessageEntry, T[]>();
  for (const turn of turns.toReversed()) {
    if (turn === opener || notices.has(turn)) {
      continue;
    }
    const { message } = turn.entry;
    const steeringKey = steeredPromptKey(message);
    const inputKey =
      message.role === "assistant"
        ? stoppedPromptKey(message)
        : steeringKey && exchanges.has(steeringKey)
          ? steeringKey
          : asOptionalRecord(message)?.idempotencyKey;
    const key = typeof inputKey === "string" ? inputKey : turn.entry;
    const notice = noticeFor.get(turn);
    const grouped = notice ? [turn, notice] : [turn];
    const exchange = exchanges.get(key);
    if (exchange) {
      exchange.push(...grouped);
    } else {
      exchanges.set(key, grouped);
    }
  }
  for (const exchange of exchanges.values()) {
    if (kept.size + exchange.length <= limit) {
      for (const turn of exchange) {
        kept.add(turn);
      }
    }
  }
  return turns.filter((turn) => kept.has(turn));
}

export function selectCliResumeEntries(
  entries: SessionEntry[],
  binding: CliSessionBinding | undefined,
  localSessionId: string | undefined,
  lastOrdinaryReply: number | undefined,
  eligible: ReadonlySet<SessionEntry>,
  isRequesterInput: (entry: SessionMessageEntry) => boolean,
  modelRow: (entry: SessionEntry) => TranscriptModelRow | undefined,
): SessionEntry[] {
  const start = resolveCliTranscriptResumeStart({
    entries,
    binding,
    localSessionId,
    lastOrdinaryReply,
    windowStart: resolveResetWindowStart(entries),
  });
  if (start === undefined) {
    return [];
  }
  if (!binding?.forkNextResume) {
    return entries.slice(start);
  }

  const stoppedInputs = new Set<string>();
  const turns: SessionEntry[] = [];
  let followingInputSelected = false;
  for (let i = entries.length - 1; i >= start; i--) {
    const entry = entries[i]!;
    if (entry.type !== "message" || !eligible.has(entry)) {
      continue;
    }
    const message = entry.message;
    const row = modelRow(entry);
    if (typeof row === "object") {
      // Quoted scheduler context travels with the selected input it precedes.
      if (followingInputSelected) {
        turns.push(entry);
      }
      followingInputSelected = false;
    } else if (message.role === "assistant" && row === "replay") {
      followingInputSelected = false;
      const key = stoppedPromptKey(message);
      if (key !== undefined) {
        stoppedInputs.add(key);
        turns.push(entry);
      }
    } else if (message.role === "user") {
      const key = steeredPromptKey(message) ?? asOptionalRecord(message)?.idempotencyKey;
      followingInputSelected =
        isRequesterInput(entry) || (typeof key === "string" && stoppedInputs.has(key));
      if (followingInputSelected) {
        turns.push(entry);
      }
    } else if (message.role === "toolResult") {
      followingInputSelected = false;
    }
  }
  return turns.toReversed();
}
