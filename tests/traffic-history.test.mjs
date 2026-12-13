import test from "node:test";
import assert from "node:assert/strict";
import { recordTraffic } from "../admin-web/src/traffic-history.ts";

const online = { status: "online", metrics: { network: { wanTxBytesPerSecond: 20, wanRxBytesPerSecond: 10 } } };
test("traffic ignores offline and legacy agents and clears on logout or loss of samples", () => {
  const nodes = [online, online, { ...online, status: "offline" }, { status: "online" }];
  const result = recordTraffic([], nodes, 100);
  assert.deepEqual(result, [{ at: 100, tx: 40, rx: 20, count: 2 }]);
  assert.deepEqual(recordTraffic(result, [], 200), []);
  assert.deepEqual(recordTraffic(result, [online], 100000), [{ at: 100000, tx: 20, rx: 10, count: 1 }]);
});
test("rapid refresh replaces the last point and session history stays bounded", () => {
  let history = [];
  for (let i = 0; i < 150; i++) history = recordTraffic(history, [online], i * 30000);
  assert.equal(history.length, 120);
  const next = recordTraffic(history, [online, online], history.at(-1).at + 500);
  assert.equal(next.length, 120);
  assert.equal(next.at(-1).tx, 40);
  assert.equal(history.at(-1).tx, 20);
});
