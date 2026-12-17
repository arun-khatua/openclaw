import { describe, expect, it } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import type { SessionMessageEntry } from "../sessions/session-manager-types.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { limitCliForkReplayTurns } from "./session-history-resume.js";

type Turn = { entry: SessionMessageEntry; message: { role: string; content: string } };

function turn(id: string, role: "user" | "assistant", rendered: "user" | "assistant" = role): Turn {
  const entry: SessionMessageEntry = {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-17T00:00:00.000Z",
    message:
      role === "user"
        ? makeUserMessage(id, 1)
        : buildAssistantMessage({
            model: { api: "openclaw-transcript", provider: "openclaw", id: "delivery-mirror" },
            content: [{ type: "text", text: id }],
            stopReason: "stop",
            usage: buildUsageWithNoCost({}),
          }),
  };
  return { entry, message: { role: rendered, content: id } };
}

const ids = (turns: Turn[]) => turns.map(({ entry }) => entry.id);

describe("limitCliForkReplayTurns", () => {
  it("keeps a quoted scheduler notice with the opener it precedes", () => {
    const steering = Array.from({ length: 7 }, (_, index) => turn(`steer-${index}`, "user"));
    const turns = [turn("notice", "assistant", "user"), turn("fix-it", "user"), ...steering];
    expect(ids(limitCliForkReplayTurns(turns, "fix-it", 8))).toEqual([
      "notice",
      "fix-it",
      ...ids(steering.slice(1)),
    ]);
  });

  it("keeps or drops a notice together with the later input it precedes", () => {
    const older = Array.from({ length: 6 }, (_, index) => turn(`older-${index}`, "user"));
    const turns = [
      turn("opener", "user"),
      ...older,
      turn("notice", "assistant", "user"),
      turn("fix-it", "user"),
    ];
    const kept = ids(limitCliForkReplayTurns(turns, "opener", 8));
    expect(kept).toHaveLength(8);
    expect(kept.slice(-2)).toEqual(["notice", "fix-it"]);
    expect(ids(limitCliForkReplayTurns(turns, "opener", 2))).toEqual(["opener", "older-5"]);
  });
});
