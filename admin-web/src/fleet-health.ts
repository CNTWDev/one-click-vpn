type NodeHealth = { status: string; paused_at?: string | null; drained_at?: string | null; deployment_policy?: string; healthyServices?: number };

// An older controller does not report service counts. Never infer health from a heartbeat alone.
export function serving(node: NodeHealth) {
  return node.status === "online" && !node.paused_at && !node.drained_at && (node.healthyServices ?? 0) > 0;
}

export function needsAttention(node: NodeHealth) {
  return node.status !== "online" || Boolean(node.drained_at) || (!node.paused_at && node.deployment_policy !== "agent-only" && node.healthyServices === 0);
}
