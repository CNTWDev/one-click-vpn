import type { NodeRecord } from "./types";

export type TrafficSample = { at: number; tx: number; rx: number; count: number };

// Keep only in-memory observations from this session. Don't join across long gaps.
export function recordTraffic(history: TrafficSample[], nodes: NodeRecord[], at: number): TrafficSample[] {
  const sample = { at, tx: 0, rx: 0, count: 0 };
  for (const node of nodes) {
    const network = node.metrics?.network;
    if (node.status !== "online" || network?.wanTxBytesPerSecond === undefined) continue;
    sample.tx += network.wanTxBytesPerSecond;
    sample.rx += network.wanRxBytesPerSecond ?? 0;
    sample.count++;
  }
  if (!sample.count) return [];
  const previous = history.at(-1);
  if (!previous || at < previous.at || at - previous.at > 90_000) return [sample];
  const recent = at - previous.at < 1000 ? history.slice(0, -1) : history.slice(-119);
  return [...recent, sample];
}
