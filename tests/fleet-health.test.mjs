import test from "node:test";
import assert from "node:assert/strict";
import { serving, needsAttention } from "../admin-web/src/fleet-health.ts";

test("an online heartbeat alone cannot establish service readiness", () => {
  const online = { status: "online", healthyServices: 1 };
  assert.ok(serving(online));
  assert.equal(serving({ status: "online" }), false);
  for (const [change, alert] of [
    [{ drained_at: "now" }, true], [{ paused_at: "now" }, false],
    [{ status: "offline" }, true], [{ healthyServices: 0 }, true],
    [{ healthyServices: 0, deployment_policy: "agent-only" }, false],
  ]) {
    const node = { ...online, ...change };
    assert.equal(serving(node), false);
    assert.equal(needsAttention(node), alert);
  }
});
