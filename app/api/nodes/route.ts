import { NextResponse } from "next/server";
import { dbQuery, addAudit, findRegion, findRegionByLabel, insertNode, listNodes, NodeIdentityConflictError, publicNode } from "../../../server/db";
import { currentUser } from "../../../server/auth";
import { encryptSecret } from "../../../server/crypto";
import { cleanText, isValidIp, isValidPort, jsonError, readJson } from "../../../server/http";
import { queueNodeBootstrap } from "../../../server/bootstrap";
import { createJoinCommand } from "../../../server/node-join";
import { initializeVpnServices, type DeploymentTemplate } from "../../../server/vpn-services";
import { STANDARD_POLICY_VERSION } from "../../../server/deployment-policy";
import { currentMonthTrafficByNode } from "../../../server/node-traffic";
import { credentialType as resolveCredentialType, discoverRemoteNode, privilegeMode, validateSshCredential } from "../../../server/remote-ssh";

export const runtime = "nodejs";

export async function GET() {
  const user = await currentUser();
  if (!user) return jsonError("Authentication required", 401);
  const [nodes, monthlyTraffic, services] = await Promise.all([
    listNodes(), currentMonthTrafficByNode(),
    dbQuery<{ node_id: string; healthy: number }>(`SELECT node_id, count(*) FILTER (WHERE status = 'healthy')::int AS healthy
      FROM vpn_services WHERE enabled = 1 GROUP BY node_id`),
  ]);
  const healthy = new Map(services.map(row => [row.node_id, row.healthy]));
  return NextResponse.json({ nodes: nodes.map((node) => ({ ...publicNode(node), healthyServices: healthy.get(node.id) ?? 0, monthlyTraffic: monthlyTraffic.get(node.id) || null })) });
}

export async function POST(request: Request) {
  const user = await currentUser();
  if (!user) return jsonError("Authentication required", 401);
  try {
    const body = await readJson(request);
    const name = cleanText(body.name, 120);
    const ip = cleanText(body.ip, 64);
    const requestedPlace = cleanText(body.place || body.region, 120);
    const region = (cleanText(body.regionId, 80) && await findRegion(cleanText(body.regionId, 80))) || (requestedPlace && await findRegionByLabel(requestedPlace));
    const place = region ? `${region.name} · ${region.country}` : requestedPlace || "Unassigned";
    const sshUser = cleanText(body.sshUser || body.user, 64) || "root";
    const rawSecret = typeof body.secret === "string" ? body.secret : "";
    const credentialType = resolveCredentialType(body.credentialType, rawSecret);
    const sshPrivilegeMode = privilegeMode(body.sshPrivilegeMode, sshUser);
    const hostFingerprint = cleanText(body.hostFingerprint, 256) || null;
    const deploymentTemplate = cleanText(body.deploymentTemplate, 32) as DeploymentTemplate || "standard";
    if (!["standard", "wireguard", "openvpn", "agent-only"].includes(deploymentTemplate)) return jsonError("Invalid deployment template");
    if (!name) return jsonError("Node name is required");
    if (!isValidIp(ip)) return jsonError("Public IP must be a valid IPv4 address, for example 203.0.113.10");
    const policy = { deployment_policy: (deploymentTemplate === "standard" ? "standard" : deploymentTemplate === "agent-only" ? "agent-only" : "custom") as "standard" | "agent-only" | "custom", policy_version: deploymentTemplate === "standard" ? STANDARD_POLICY_VERSION : 0 };
    if (body.method === "command") {
      // No SSH: the node installs itself with a one-time command (server/node-join.ts).
      if (!region) return jsonError("A valid region is required");
      const node = await insertNode({
        name, place, region_id: region.id, ip, ssh_user: "root", ssh_port: 22, ssh_privilege_mode: "root",
        status: "provisioning", latency: "checking", users: 0, traffic: "—", version: "waiting for install command", last_seen: "just added",
        credential_type: "none", credential_ciphertext: "", credential_iv: "", credential_tag: "",
        host_fingerprint: null, host_fingerprint_source: null, node_identity: null, identity_verified_at: null, agent_token_hash: null, ...policy,
      });
      await addAudit({ actorUserId: user.id, action: "node.created", targetType: "node", targetId: node.id, metadata: { method: "command" } });
      await initializeVpnServices(node.id, deploymentTemplate);
      return NextResponse.json({ node: publicNode(node), install: await createJoinCommand(node.id) }, { status: 201 });
    }
    if (!rawSecret) return jsonError("SSH password or private key is required");
    if (!region) return jsonError("A valid region is required");
    const secret = validateSshCredential(credentialType, rawSecret);
    const sshPort = isValidPort(body.sshPort);
    const discovery = await discoverRemoteNode({
      ip,
      ssh_port: sshPort,
      ssh_user: sshUser,
      ssh_privilege_mode: sshPrivilegeMode,
      credential_type: credentialType,
      host_fingerprint: hostFingerprint,
    }, secret);
    const encrypted = encryptSecret(secret);
    const node = await insertNode({
      name,
      place,
      region_id: region.id,
      ip,
      ssh_user: sshUser,
      ssh_port: sshPort,
      ssh_privilege_mode: sshPrivilegeMode,
      status: "provisioning",
      latency: "checking",
      users: 0,
      traffic: "—",
      version: "bootstrap queued",
      last_seen: "just added",
      credential_type: credentialType,
      credential_ciphertext: encrypted.ciphertext,
      credential_iv: encrypted.iv,
      credential_tag: encrypted.tag,
      host_fingerprint: discovery.fingerprint,
      host_fingerprint_source: hostFingerprint ? "operator" : "ssh_tofu",
      node_identity: discovery.nodeIdentity,
      identity_verified_at: new Date().toISOString(),
      agent_token_hash: null,
      ...policy,
    });
    await addAudit({ actorUserId: user.id, action: "node.created", targetType: "node", targetId: node.id, metadata: { credentialType, sshPrivilegeMode, nodeIdentity: discovery.nodeIdentity, hostFingerprint: discovery.fingerprint, fingerprintSource: hostFingerprint ? "operator" : "ssh_tofu" } });
    await initializeVpnServices(node.id, deploymentTemplate);
    // On by default: once the Agent runs it upgrades itself, so the password or key is not needed any more.
    const actionId = await queueNodeBootstrap(node.id, user.id, { forgetCredential: body.forgetCredential !== false });
    return NextResponse.json({ node: publicNode(node), actionId }, { status: 201 });
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to create node", error instanceof NodeIdentityConflictError ? 409 : 400);
  }
}
