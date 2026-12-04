import { expect, it } from "vitest";
import { mistSignalingConfig } from "./mistSignaling";

it("prefers a local Nostr relay before falling back to public relays", () => {
  expect(mistSignalingConfig().signaling.mode).toBe("nostr_auto");
});
