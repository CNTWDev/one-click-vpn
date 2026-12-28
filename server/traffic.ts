import { dbQuery, withTransaction } from "./db";
import { X509Certificate } from "node:crypto";
import { credentialSyncStatus } from "./credential-access";
import { EXPIRY_WARNING_DAYS } from "./credential-validity";
import { chargeTraffic } from "./entitlements";
import { markAccessChanged } from "./reconcile-schedule";
import { writeOperationalLog } from "./operational-logs";

export type UsageSnapshot = {
  // stealth = the apps' Hysteria2 / XHTTP fallback, counted per device by Agent 2.14+.
  protocol: "wireguard" | "openvpn" | "vless" | "stealth";
  identityKey: string;
  sessionKey?: string;
  rxBytes: number;
  txBytes: number;
  lastHandshakeAt?: string | null;
  counterEpoch?: string;
};

function now(): string { return new Date().toISOString(); }

function validBytes(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Agents before the wg dump column fix reported byte counts as handshake seconds (dates around 1970-1971).
const MIN_PLAUSIBLE_HANDSHAKE_MS = Date.UTC(2020, 0, 1);

function validHandshake(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time >= MIN_PLAUSIBLE_HANDSHAKE_MS ? value : null;
}

function dayOf(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? now().slice(0, 10) : parsed.toISOString().slice(0, 10);
}

type Owner = { device_id: string; credential_id: string | null; user_id: string };
type PreviousCounter = {
  counter_epoch: string; observed_rx_bytes: string; observed_tx_bytes: string; observed_at: string; last_traffic_at: string | null;
  last_handshake_at: string | null; connected: number; device_id: string | null; credential_id: string | null;
};

// An idle counter row is rewritten at most this often, so "last reported" stays meaningful without a write per heartbeat.
const IDLE_REFRESH_MS = 5 * 60_000;
// Last-seen times on credentials and devices only need minute precision.
const LAST_SEEN_REFRESH_MS = 2 * 60_000;

const MAX_SNAPSHOTS = 10000;

/** Agents before 2.22 end the key with the client's address ("<since>:<client id>:<address>"); it is not kept. */
const openvpnSession = (key: string) => key.trim().replace(/^(\d+:\d+):.*$/, "$1").slice(0, 512);

function counterKey(protocol: string, identityKey: string, sessionKey: string): string {
  return `${protocol}\u0000${identityKey}\u0000${sessionKey}`;
}

export async function recordTrafficSnapshots(nodeId: string, snapshots: UsageSnapshot[]): Promise<void> {
  const observedAt = now();
  const valid = snapshots.slice(0, MAX_SNAPSHOTS).flatMap((snapshot) => {
    const identityKey = typeof snapshot.identityKey === "string" ? snapshot.identityKey.trim().slice(0, 512) : "";
    if (!identityKey || !["wireguard", "openvpn", "vless", "stealth"].includes(snapshot.protocol)) return [];
    const sessionKey = snapshot.protocol === "openvpn" && typeof snapshot.sessionKey === "string" ? openvpnSession(snapshot.sessionKey) : "";
    return [{ snapshot, identityKey, sessionKey }];
  });

  // Load previous counters and owners in three queries instead of several per snapshot.
  const previousRows = await dbQuery<PreviousCounter & { protocol: string; identity_key: string; session_key: string }>(
    `SELECT protocol, identity_key, session_key, counter_epoch, observed_rx_bytes, observed_tx_bytes, observed_at, last_traffic_at,
       last_handshake_at, connected, device_id, credential_id
     FROM traffic_counters WHERE node_id = $1`, [nodeId],
  );
  const previousByKey = new Map<string, PreviousCounter>(previousRows.map((row) => [counterKey(row.protocol, row.identity_key, row.session_key), row]));
  const wireguardKeys = [...new Set(valid.filter((item) => item.snapshot.protocol !== "openvpn").map((item) => item.identityKey))];
  const openvpnSubjects = [...new Set(valid.filter((item) => item.snapshot.protocol === "openvpn").map((item) => `CN=${item.identityKey}`))];
  const wireguardOwners = new Map<string, Owner>();
  if (wireguardKeys.length) {
    const rows = await dbQuery<Owner & { identity_key: string }>(
      `SELECT DISTINCT ON (c.identity_key) c.identity_key, c.device_id, c.id AS credential_id, c.user_id FROM access_credentials c
       WHERE c.protocol IN ('wireguard', 'vless') AND c.identity_key = ANY($1::text[]) AND c.status = 'active'
       ORDER BY c.identity_key, c.created_at DESC`, [wireguardKeys],
    );
    for (const row of rows) wireguardOwners.set(row.identity_key, row);
    const native = await dbQuery<Owner & {identity_key:string}>(`SELECT l.public_key AS identity_key,l.device_id,NULL AS credential_id,e.user_id
      FROM native_leases l JOIN native_enrollments e ON e.id=l.enrollment_id WHERE l.node_id=$1 AND l.public_key=ANY($2::text[])`,[nodeId,wireguardKeys]);
    for (const row of native) wireguardOwners.set(row.identity_key,row);
    // App devices on VLESS and stealth report their enrollment UUID (see native-users.ts); the device is the lease on this node.
    const nativeVless = await dbQuery<Owner & {identity_key:string}>(`SELECT DISTINCT ON (e.id) substring(e.id from 5) AS identity_key,l.device_id,NULL AS credential_id,e.user_id
      FROM native_enrollments e JOIN native_leases l ON l.enrollment_id=e.id AND l.node_id=$1 WHERE substring(e.id from 5)=ANY($2::text[]) ORDER BY e.id`,[nodeId,wireguardKeys]);
    for (const row of nativeVless) if (!wireguardOwners.has(row.identity_key)) wireguardOwners.set(row.identity_key,row);
  }
  const openvpnOwners = new Map<string, Owner>();
  if (openvpnSubjects.length) {
    const rows = await dbQuery<Owner & { subject: string }>(
      `SELECT DISTINCT ON (c.subject) c.subject, ac.device_id, ac.id AS credential_id, ac.user_id FROM certificate_issuances c
       INNER JOIN access_credentials ac ON ac.id = c.credential_id
       WHERE c.subject = ANY($1::text[]) AND c.purpose = 'client' AND c.status = 'active' AND ac.status = 'active'
       ORDER BY c.subject, c.created_at DESC`, [openvpnSubjects],
    );
    for (const row of rows) openvpnOwners.set(row.subject, row);
  }

  const seenCredentials = new Set<string>();
  const seenDevices = new Set<string>();
  // Every counted byte also comes off the account's grants (entitlements.ts).
  const bytesByUser = new Map<string, number>();
  const counters: Array<[string, string, string, string | null, string | null, string, string, string | null, string | null, number, string]> = [];
  const daily = new Map<string, { userId: string; deviceId: string; credentialId: string | null; protocol: string; upload: number; download: number }>();
  const openvpnSessions: Array<[string, string]> = [];
  const observedTime = new Date(observedAt).getTime();
  for (const { snapshot, identityKey, sessionKey } of valid) {
    const rxBytes = validBytes(snapshot.rxBytes);
    const txBytes = validBytes(snapshot.txBytes);
    const epoch = (snapshot.counterEpoch || "").trim().slice(0, 128);
    const key = counterKey(snapshot.protocol, identityKey, sessionKey);
    const previous = previousByKey.get(key);
    if (previous && new Date(previous.observed_at).getTime() >= observedTime) continue;
    const sameCounter = previous && previous.counter_epoch === epoch;
    const uploadDelta = sameCounter ? Math.max(0, rxBytes - Number(previous.observed_rx_bytes)) : rxBytes;
    const downloadDelta = sameCounter ? Math.max(0, txBytes - Number(previous.observed_tx_bytes)) : txBytes;
    const owner = snapshot.protocol !== "openvpn" ? wireguardOwners.get(identityKey) : openvpnOwners.get(`CN=${identityKey}`);
    const hasTraffic = uploadDelta > 0 || downloadDelta > 0;
    const lastHandshakeAt = validHandshake(snapshot.lastHandshakeAt);
    const handshakeTime = lastHandshakeAt ? new Date(lastHandshakeAt).getTime() : 0;
    const connected = snapshot.protocol === "openvpn" || (Number.isFinite(handshakeTime) && handshakeTime >= Date.now() - 180_000);
    const lastTrafficAt = hasTraffic ? observedAt : previous?.last_traffic_at || null;
    if (snapshot.protocol === "openvpn") openvpnSessions.push([identityKey, sessionKey]);
    // Most peers are idle most of the time; their row stays as it is until something moves or it gets old.
    const idle = previous && sameCounter && !hasTraffic && snapshot.protocol !== "openvpn"
      && (previous.last_handshake_at || null) === lastHandshakeAt && Number(previous.connected) === (connected ? 1 : 0)
      && (previous.device_id || null) === (owner?.device_id || null) && (previous.credential_id || null) === (owner?.credential_id || null)
      && observedTime - new Date(previous.observed_at).getTime() < IDLE_REFRESH_MS;
    if (!idle) {
      counters.push([snapshot.protocol, identityKey, sessionKey, owner?.device_id || null, owner?.credential_id || null,
        String(rxBytes), String(txBytes), lastHandshakeAt, lastTrafficAt, connected ? 1 : 0, epoch]);
    }
    // Guard against duplicate snapshots for the same key within one heartbeat.
    previousByKey.set(key, {
      counter_epoch: epoch, observed_rx_bytes: String(rxBytes), observed_tx_bytes: String(txBytes), observed_at: observedAt, last_traffic_at: lastTrafficAt,
      last_handshake_at: lastHandshakeAt, connected: connected ? 1 : 0, device_id: owner?.device_id || null, credential_id: owner?.credential_id || null,
    });
    if (owner && (connected || hasTraffic)) {
      if (owner.credential_id) seenCredentials.add(owner.credential_id);
      seenDevices.add(owner.device_id);
    }
    if (!owner || !hasTraffic) continue;
    bytesByUser.set(owner.user_id, (bytesByUser.get(owner.user_id) || 0) + uploadDelta + downloadDelta);
    // traffic_daily is keyed per device, node and protocol; several sessions of one device add up first.
    const dailyKey = `${owner.device_id}\u0000${snapshot.protocol}`;
    const row = daily.get(dailyKey) || { userId: owner.user_id, deviceId: owner.device_id, credentialId: owner.credential_id, protocol: snapshot.protocol, upload: 0, download: 0 };
    row.upload += uploadDelta; row.download += downloadDelta; row.credentialId = owner.credential_id;
    daily.set(dailyKey, row);
  }
  const column = <T,>(index: number) => counters.map((row) => row[index] as T);
  const lastSeenBefore = new Date(observedTime - LAST_SEEN_REFRESH_MS).toISOString();
  await withTransaction(async (exec) => {
    await exec(`UPDATE traffic_counters SET connected = 0 WHERE node_id = $1 AND protocol = 'openvpn' AND connected = 1
      AND (identity_key, session_key) NOT IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
    [nodeId, openvpnSessions.map((item) => item[0]), openvpnSessions.map((item) => item[1])]);
    if (counters.length) {
      await exec(`INSERT INTO traffic_counters
        (node_id, protocol, identity_key, session_key, device_id, credential_id, observed_rx_bytes, observed_tx_bytes, last_handshake_at, last_traffic_at, connected, counter_epoch, observed_at)
        SELECT $1, c.*, $13 FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[], $9::text[], $10::text[], $11::int[], $12::text[]) AS c
        ON CONFLICT(node_id, protocol, identity_key, session_key) DO UPDATE SET
          device_id = excluded.device_id, credential_id = excluded.credential_id, observed_rx_bytes = excluded.observed_rx_bytes,
          observed_tx_bytes = excluded.observed_tx_bytes, last_handshake_at = excluded.last_handshake_at,
          last_traffic_at = excluded.last_traffic_at, connected = excluded.connected,
          counter_epoch = excluded.counter_epoch, observed_at = excluded.observed_at`, [
        nodeId, column(0), column(1), column(2), column(3), column(4), column(5), column(6), column(7), column(8), column(9), column(10), observedAt,
      ]);
    }
    if (daily.size) {
      const rows = [...daily.values()];
      await exec(`INSERT INTO traffic_daily
        (day, user_id, device_id, credential_id, node_id, protocol, upload_bytes, download_bytes, first_seen_at, last_seen_at)
        SELECT $1, d.user_id, d.device_id, d.credential_id, $2, d.protocol, d.upload, d.download, $9, $9
        FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[]) AS d(user_id, device_id, credential_id, protocol, upload, download)
        ON CONFLICT(day, device_id, node_id, protocol) DO UPDATE SET
          credential_id = excluded.credential_id,
          upload_bytes = traffic_daily.upload_bytes + excluded.upload_bytes,
          download_bytes = traffic_daily.download_bytes + excluded.download_bytes,
          last_seen_at = excluded.last_seen_at`, [
        dayOf(observedAt), nodeId, rows.map((row) => row.userId), rows.map((row) => row.deviceId), rows.map((row) => row.credentialId),
        rows.map((row) => row.protocol), rows.map((row) => String(row.upload)), rows.map((row) => String(row.download)), observedAt,
      ]);
    }
    if (seenCredentials.size) {
      await exec(`UPDATE access_credentials SET last_seen_at = $1, updated_at = GREATEST(updated_at, $1)
        WHERE id = ANY($2::text[]) AND (last_seen_at IS NULL OR last_seen_at < $3)`, [observedAt, [...seenCredentials], lastSeenBefore]);
    }
    if (seenDevices.size) {
      await exec("UPDATE devices SET last_seen_at = $1 WHERE id = ANY($2::text[]) AND (last_seen_at IS NULL OR last_seen_at < $3)", [observedAt, [...seenDevices], lastSeenBefore]);
    }
  });
  // Accounts that just ran out leave every node on its next heartbeat.
  const ended = await chargeTraffic(bytesByUser);
  if (ended.length) markAccessChanged();
  for (const userId of ended) {
    await writeOperationalLog({ component: "controller", level: "info", message: "account.quota_exhausted", action: "account.quota_exhausted", target: { type: "user", id: userId } }).catch(() => undefined);
  }
}

function range(input: { from?: string; to?: string }): { from: string; to: string } {
  const today = new Date();
  const to = input.to && /^\d{4}-\d{2}-\d{2}$/.test(input.to) ? input.to : today.toISOString().slice(0, 10);
  const fallback = new Date(today.getTime() - 29 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const from = input.from && /^\d{4}-\d{2}-\d{2}$/.test(input.from) ? input.from : fallback;
  return from <= to ? { from, to } : { from: to, to: from };
}

/** The window the Console account list sums traffic over (the last 30 days, as day strings). */
export const recentUsageWindow = () => range({});

function numbers(row: { upload_bytes: string | number; download_bytes: string | number }) {
  const uploadBytes = Number(row.upload_bytes || 0);
  const downloadBytes = Number(row.download_bytes || 0);
  return { uploadBytes, downloadBytes, totalBytes: uploadBytes + downloadBytes };
}

export async function usageSummary(userId: string, input: { from?: string; to?: string }) {
  const { from, to } = range(input);
  const totals = (await dbQuery<{ upload_bytes: string; download_bytes: string }>(
    "SELECT COALESCE(SUM(upload_bytes), 0)::text AS upload_bytes, COALESCE(SUM(download_bytes), 0)::text AS download_bytes FROM traffic_daily WHERE user_id = $1 AND day BETWEEN $2 AND $3", [userId, from, to],
  ))[0] || { upload_bytes: "0", download_bytes: "0" };
  const daily = await dbQuery<{ day: string; upload_bytes: string; download_bytes: string }>(
    "SELECT day, COALESCE(SUM(upload_bytes), 0)::text AS upload_bytes, COALESCE(SUM(download_bytes), 0)::text AS download_bytes FROM traffic_daily WHERE user_id = $1 AND day BETWEEN $2 AND $3 GROUP BY day ORDER BY day", [userId, from, to],
  );
  return { from, to, updatedAt: now(), totals: numbers(totals), daily: daily.map((row) => ({ day: row.day, ...numbers(row) })) };
}

export async function usageByDevices(userId: string, input: { from?: string; to?: string }) {
  const { from, to } = range(input);
  const rows = await dbQuery<{ device_id: string; display_name: string; platform: string; upload_bytes: string; download_bytes: string }>(
    `SELECT t.device_id, d.display_name, d.platform, COALESCE(SUM(t.upload_bytes), 0)::text AS upload_bytes,
      COALESCE(SUM(t.download_bytes), 0)::text AS download_bytes FROM traffic_daily t
      INNER JOIN devices d ON d.id = t.device_id WHERE t.user_id = $1 AND t.day BETWEEN $2 AND $3
      GROUP BY t.device_id, d.display_name, d.platform ORDER BY SUM(t.upload_bytes + t.download_bytes) DESC`, [userId, from, to],
  );
  return { from, to, devices: rows.map((row) => ({ deviceId: row.device_id, displayName: row.display_name, platform: row.platform, ...numbers(row) })) };
}

/**
 * The Portal's usage card: totals for a range plus where the traffic went, by node and by device (top six each).
 * A device that carries the account's subscription is marked so the Portal can name it; app sign-ins keep their platform.
 */
export async function usageBreakdown(userId: string, input: { from?: string; to?: string }) {
  const { from, to } = range(input);
  const totals = (await dbQuery<{ upload_bytes: string; download_bytes: string }>(
    "SELECT COALESCE(SUM(upload_bytes), 0)::text AS upload_bytes, COALESCE(SUM(download_bytes), 0)::text AS download_bytes FROM traffic_daily WHERE user_id = $1 AND day BETWEEN $2 AND $3", [userId, from, to],
  ))[0] || { upload_bytes: "0", download_bytes: "0" };
  const nodes = await dbQuery<{ node_id: string; name: string | null; code: string | null; upload_bytes: string; download_bytes: string }>(
    `SELECT t.node_id, n.name, r.code, COALESCE(SUM(t.upload_bytes), 0)::text AS upload_bytes, COALESCE(SUM(t.download_bytes), 0)::text AS download_bytes
      FROM traffic_daily t LEFT JOIN nodes n ON n.id = t.node_id LEFT JOIN regions r ON r.id = n.region_id
      WHERE t.user_id = $1 AND t.day BETWEEN $2 AND $3 GROUP BY t.node_id, n.name, r.code
      ORDER BY SUM(t.upload_bytes + t.download_bytes) DESC LIMIT 6`, [userId, from, to],
  );
  const devices = await dbQuery<{ device_id: string; name: string | null; platform: string | null; subscription: boolean; upload_bytes: string; download_bytes: string }>(
    `SELECT t.device_id, d.display_name AS name, d.platform,
      bool_or(EXISTS (SELECT 1 FROM subscriptions s WHERE s.credential_id = t.credential_id)) AS subscription,
      COALESCE(SUM(t.upload_bytes), 0)::text AS upload_bytes, COALESCE(SUM(t.download_bytes), 0)::text AS download_bytes
      FROM traffic_daily t LEFT JOIN devices d ON d.id = t.device_id
      WHERE t.user_id = $1 AND t.day BETWEEN $2 AND $3 GROUP BY t.device_id, d.display_name, d.platform
      ORDER BY SUM(t.upload_bytes + t.download_bytes) DESC LIMIT 6`, [userId, from, to],
  );
  return {
    from, to, totals: numbers(totals),
    nodes: nodes.map((row) => ({ nodeId: row.node_id, name: row.name || "", countryCode: row.code ? row.code.toUpperCase() : null, ...numbers(row) })),
    devices: devices.map((row) => ({ deviceId: row.device_id, name: row.name || "", platform: row.platform || "", subscription: !!row.subscription, ...numbers(row) })),
  };
}

export async function credentialAccessOverview(userId: string, input: { from?: string; to?: string } = {}) {
  const subscriptions = await dbQuery<{ id: string; credential_id: string }>("SELECT s.id,s.credential_id FROM subscriptions s JOIN access_credentials c ON c.id=s.credential_id WHERE c.user_id=$1", [userId]);
  const { from, to } = range(input);
  const currentTime = now();
  const onlineCutoff = new Date(Date.now() - 90_000).toISOString();
  const wireGuardCutoff = new Date(Date.now() - 180_000).toISOString();
  const rows = await dbQuery<{
    id: string; display_name: string; protocol: string; identity_key: string; credential_status: string;
    user_disabled: boolean; admin_disabled: boolean; account_status: string;
    expires_at: string | null; revoked_at: string | null; created_at: string; updated_at: string;
    certificate_id: string | null; serial: string | null; subject: string | null; certificate_pem: string | null;
    certificate_not_before: string | null; certificate_not_after: string | null;
    upload_bytes: string; download_bytes: string; profile_count: string; active_profile_count: string;
    fresh_node_count: string; connection_count: string; last_activity_at: string | null; last_observed_at: string | null;
  }>(`SELECT c.id, c.display_name, c.protocol, c.identity_key,
      CASE WHEN c.status = 'active' AND c.expires_at IS NOT NULL AND c.expires_at <= $6 THEN 'expired' ELSE c.status END AS credential_status,
      c.expires_at, c.revoked_at, c.created_at, c.updated_at, c.user_disabled, c.admin_disabled, u.status AS account_status,
      cert.id AS certificate_id, cert.serial, cert.subject, cert.certificate_pem,
      cert.not_before AS certificate_not_before, cert.not_after AS certificate_not_after,
      COALESCE(usage.upload_bytes, 0)::text AS upload_bytes, COALESCE(usage.download_bytes, 0)::text AS download_bytes,
      COALESCE(profiles.profile_count, 0)::text AS profile_count, COALESCE(profiles.active_profile_count, 0)::text AS active_profile_count,
      COALESCE(profiles.fresh_node_count, 0)::text AS fresh_node_count,
      COALESCE(presence.connection_count, 0)::text AS connection_count,
      presence.last_activity_at, presence.last_observed_at
    FROM access_credentials c
    INNER JOIN users u ON u.id = c.user_id
    LEFT JOIN LATERAL (
      SELECT ci.id, ci.serial, ci.subject, ci.certificate_pem, ci.not_before, ci.not_after
      FROM certificate_issuances ci WHERE ci.credential_id = c.id AND ci.purpose = 'client'
      ORDER BY (ci.status = 'active') DESC, ci.created_at DESC LIMIT 1
    ) cert ON true
    LEFT JOIN LATERAL (
      SELECT SUM(t.upload_bytes) AS upload_bytes, SUM(t.download_bytes) AS download_bytes
      FROM traffic_daily t WHERE t.credential_id = c.id AND t.day BETWEEN $2 AND $3
    ) usage ON true
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS profile_count,
        COUNT(*) FILTER (WHERE p.status IN ('issued', 'active') AND p.expires_at > $6) AS active_profile_count,
        COUNT(DISTINCT p.node_id) FILTER (WHERE p.status IN ('issued', 'active') AND p.expires_at > $6 AND n.last_heartbeat_at > $4) AS fresh_node_count
      FROM connection_profiles p INNER JOIN nodes n ON n.id = p.node_id WHERE p.credential_id = c.id
    ) profiles ON true
    LEFT JOIN LATERAL (
      SELECT COUNT(*) FILTER (WHERE n.last_heartbeat_at > $4 AND (
          (tc.protocol = 'openvpn' AND tc.connected = 1 AND tc.observed_at > $4) OR
          (tc.protocol = 'wireguard' AND (tc.last_handshake_at > $5 OR tc.last_traffic_at > $4)) OR
          (tc.protocol = 'vless' AND tc.last_traffic_at > $4)
        )) AS connection_count,
        MAX(NULLIF(GREATEST(COALESCE(tc.last_handshake_at, ''), COALESCE(tc.last_traffic_at, '')), '')) AS last_activity_at,
        MAX(tc.observed_at) AS last_observed_at
      FROM traffic_counters tc INNER JOIN nodes n ON n.id = tc.node_id WHERE tc.credential_id = c.id
    ) presence ON true
    WHERE c.user_id = $1 AND c.deleted_at IS NULL ORDER BY c.created_at DESC`, [userId, from, to, onlineCutoff, wireGuardCutoff, currentTime]);
  return {
    from, to, updatedAt: currentTime,
    credentials: await Promise.all(rows.map(async (row) => {
      const connectionCount = Number(row.connection_count || 0);
      const activeProfileCount = Number(row.active_profile_count || 0);
      const lastActivityAt = row.last_activity_at || null;
      const state = row.credential_status !== "active" ? row.credential_status
        : row.account_status !== "active" ? "account-disabled"
        : row.admin_disabled ? "admin-disabled" : row.user_disabled ? "disabled"
        : connectionCount > 0 ? "online"
          : activeProfileCount > 0 && Number(row.fresh_node_count || 0) === 0 ? "telemetry-delayed"
            : lastActivityAt ? "offline" : "never-connected";
      return {
        id: row.id, name: row.display_name, protocol: row.protocol, status: row.credential_status,
        subscriptionId: subscriptions.find((s) => s.credential_id === row.id)?.id || null,
        expiringSoon: row.credential_status === "active" && Boolean(row.expires_at) && new Date(row.expires_at!).getTime() - Date.now() <= EXPIRY_WARNING_DAYS * 86_400_000,
        daysRemaining: row.expires_at ? Math.max(0, Math.ceil((new Date(row.expires_at).getTime() - Date.now()) / 86_400_000)) : null,
        userDisabled: row.user_disabled, adminDisabled: row.admin_disabled, accountStatus: row.account_status,
        syncStatus: await credentialSyncStatus(row.id, row.protocol),
        identitySuffix: row.identity_key.replaceAll(":", "").slice(-10), expiresAt: row.expires_at,
        revokedAt: row.revoked_at, createdAt: row.created_at, updatedAt: row.updated_at,
        online: connectionCount > 0, state, connectionCount, lastActivityAt, lastObservedAt: row.last_observed_at,
        profileCount: Number(row.profile_count || 0), activeProfileCount,
        certificate: row.certificate_id ? {
          id: row.certificate_id, serial: row.serial, subject: row.subject, pem: row.certificate_pem,
          notBefore: row.certificate_not_before, notAfter: row.certificate_not_after,
          fingerprint: row.certificate_pem ? certificateFingerprint(row.certificate_pem) : "",
        } : null,
        ...numbers(row),
      };
    })),
  };
}

export async function usageByCredentials(userId: string, input: { from?: string; to?: string }) {
  const { from, to } = range(input);
  const rows = await dbQuery<{
    profile_id: string; device_id: string; credential_id: string | null; display_name: string; platform: string; profile_status: string;
    protocol: string; node_id: string; region_name: string | null; region_code: string | null;
    issued_at: string; credential_identity: string | null; upload_bytes: string; download_bytes: string;
    first_seen_at: string | null; last_seen_at: string | null; last_activity_at: string | null; observed_at: string | null;
  }>(`SELECT p.id AS profile_id, d.id AS device_id, p.credential_id, COALESCE(ac.display_name, d.display_name) AS display_name, d.platform, p.status AS profile_status,
      p.protocol, p.node_id, r.name AS region_name, r.code AS region_code, p.issued_at,
      CASE WHEN p.protocol = 'openvpn' THEN cert.serial ELSE d.public_key END AS credential_identity,
      COALESCE(usage.upload_bytes, 0)::text AS upload_bytes,
      COALESCE(usage.download_bytes, 0)::text AS download_bytes,
      usage.first_seen_at, usage.last_seen_at, counters.last_activity_at, counters.observed_at
    FROM connection_profiles p
    INNER JOIN devices d ON d.id = p.device_id
    LEFT JOIN access_credentials ac ON ac.id = p.credential_id
    INNER JOIN nodes n ON n.id = p.node_id
    LEFT JOIN regions r ON r.id = n.region_id
    LEFT JOIN LATERAL (
      SELECT SUM(t.upload_bytes) AS upload_bytes, SUM(t.download_bytes) AS download_bytes,
        MIN(t.first_seen_at) AS first_seen_at, MAX(t.last_seen_at) AS last_seen_at
      FROM traffic_daily t WHERE t.device_id = p.device_id AND (p.protocol = 'openvpn' OR t.node_id = p.node_id)
        AND t.protocol = p.protocol AND t.day BETWEEN $2 AND $3
    ) usage ON true
    LEFT JOIN LATERAL (
      SELECT MAX(c.last_handshake_at) AS last_activity_at, MAX(c.observed_at) AS observed_at
      FROM traffic_counters c WHERE c.device_id = p.device_id AND (p.protocol = 'openvpn' OR c.node_id = p.node_id) AND c.protocol = p.protocol
    ) counters ON true
    LEFT JOIN LATERAL (
      SELECT c.serial FROM certificate_issuances c WHERE c.device_id = p.device_id
        AND c.purpose = 'client' ORDER BY (c.status = 'active') DESC, c.created_at DESC LIMIT 1
    ) cert ON p.protocol = 'openvpn'
    WHERE d.user_id = $1 AND p.status IN ('issued', 'active')
    ORDER BY p.updated_at DESC`, [userId, from, to]);
  const openVpnCutoff = Date.now() - 90_000;
  const wireGuardCutoff = Date.now() - 180_000;
  return {
    from, to, updatedAt: now(),
    credentials: rows.map((row) => {
      const activityTime = row.last_activity_at ? new Date(row.last_activity_at).getTime() : 0;
      const identity = row.credential_identity || "";
      return {
        profileId: row.profile_id, deviceId: row.device_id, credentialId: row.credential_id || row.device_id, displayName: row.display_name, platform: row.platform,
        profileStatus: row.profile_status, protocol: row.protocol, nodeId: row.node_id,
        regionName: row.region_name || "Unknown", regionCode: row.region_code || "",
        issuedAt: row.issued_at, credentialSuffix: identity ? identity.replaceAll(":", "").slice(-8) : "",
        online: activityTime >= (row.protocol === "openvpn" ? openVpnCutoff : wireGuardCutoff), lastActivityAt: row.last_activity_at,
        observedAt: row.observed_at, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at,
        ...numbers(row),
      };
    }),
  };
}

function certificateFingerprint(pem: string): string {
  try { return new X509Certificate(pem).fingerprint256; } catch { return ""; }
}

/** Per-account usage for the Console's user list; pass ids to summarize only the accounts being shown. */
export async function adminUserAccessSummaries(userIds?: string[]) {
  const { from, to } = range({});
  const rows = await dbQuery<{
    user_id: string; device_count: string; active_device_count: string; credential_count: string; active_credential_count: string; profile_count: string; active_profile_count: string;
    certificate_count: string; active_certificate_count: string; upload_bytes: string; download_bytes: string; last_activity_at: string | null;
  }>(`SELECT u.id AS user_id,
      (SELECT COUNT(*)::text FROM devices d WHERE d.user_id = u.id) AS device_count,
      (SELECT COUNT(*)::text FROM devices d WHERE d.user_id = u.id AND d.status = 'active') AS active_device_count,
      (SELECT COUNT(*)::text FROM access_credentials c WHERE c.user_id = u.id AND c.deleted_at IS NULL) AS credential_count,
      (SELECT COUNT(*)::text FROM access_credentials c WHERE c.user_id = u.id AND c.deleted_at IS NULL AND NOT c.user_disabled AND NOT c.admin_disabled AND u.status = 'active' AND c.status = 'active' AND (c.expires_at IS NULL OR c.expires_at > $3)) AS active_credential_count,
      (SELECT COUNT(*)::text FROM connection_profiles p INNER JOIN devices d ON d.id = p.device_id WHERE d.user_id = u.id) AS profile_count,
      (SELECT COUNT(*)::text FROM connection_profiles p INNER JOIN devices d ON d.id = p.device_id
        WHERE d.user_id = u.id AND p.status IN ('issued', 'active') AND p.expires_at > $3) AS active_profile_count,
      (SELECT COUNT(*)::text FROM certificate_issuances c INNER JOIN devices d ON d.id = c.device_id
        WHERE d.user_id = u.id AND c.purpose = 'client') AS certificate_count,
      (SELECT COUNT(*)::text FROM certificate_issuances c INNER JOIN devices d ON d.id = c.device_id
        WHERE d.user_id = u.id AND c.purpose = 'client' AND c.status = 'active' AND c.not_after > $3) AS active_certificate_count,
      (SELECT COALESCE(SUM(t.upload_bytes), 0)::text FROM traffic_daily t WHERE t.user_id = u.id AND t.day BETWEEN $1 AND $2) AS upload_bytes,
      (SELECT COALESCE(SUM(t.download_bytes), 0)::text FROM traffic_daily t WHERE t.user_id = u.id AND t.day BETWEEN $1 AND $2) AS download_bytes,
      (SELECT MAX(c.last_handshake_at) FROM traffic_counters c INNER JOIN devices d ON d.id = c.device_id WHERE d.user_id = u.id) AS last_activity_at
    FROM users u${userIds ? " WHERE u.id = ANY($4)" : ""}`, userIds ? [from, to, now(), userIds] : [from, to, now()]);
  return new Map(rows.map((row) => [row.user_id, {
    deviceCount: Number(row.device_count || 0), activeDeviceCount: Number(row.active_device_count || 0),
    credentialCount: Number(row.credential_count || 0), activeCredentialCount: Number(row.active_credential_count || 0),
    profileCount: Number(row.profile_count || 0), activeProfileCount: Number(row.active_profile_count || 0),
    certificateCount: Number(row.certificate_count || 0), activeCertificateCount: Number(row.active_certificate_count || 0),
    lastActivityAt: row.last_activity_at, ...numbers(row),
  }]));
}

export async function adminUserAccessOverview(userId: string, input: { from?: string; to?: string }) {
  const { from, to } = range(input);
  const currentTime = now();
  const credentialOverview = await credentialAccessOverview(userId, input);
  const devices = await dbQuery<{
    id: string; display_name: string; platform: string; app_version: string; public_key: string; status: string;
    created_at: string; updated_at: string; last_seen_at: string | null; upload_bytes: string; download_bytes: string; last_activity_at: string | null;
  }>(`SELECT d.id, d.display_name, d.platform, d.app_version, d.public_key, d.status, d.created_at, d.updated_at, d.last_seen_at,
      COALESCE(usage.upload_bytes, 0)::text AS upload_bytes, COALESCE(usage.download_bytes, 0)::text AS download_bytes,
      counters.last_activity_at
    FROM devices d
    LEFT JOIN LATERAL (
      SELECT SUM(t.upload_bytes) AS upload_bytes, SUM(t.download_bytes) AS download_bytes
      FROM traffic_daily t WHERE t.device_id = d.id AND t.day BETWEEN $2 AND $3
    ) usage ON true
    LEFT JOIN LATERAL (
      SELECT MAX(c.last_handshake_at) AS last_activity_at FROM traffic_counters c WHERE c.device_id = d.id
    ) counters ON true
    WHERE d.user_id = $1 ORDER BY d.created_at DESC`, [userId, from, to]);

  const profiles = await dbQuery<{
    id: string; device_id: string; credential_id: string | null; protocol: string; node_id: string; node_name: string; region_name: string | null; region_code: string | null;
    transport: string; revision: number; profile_status: string; client_address: string | null; issued_at: string; expires_at: string; updated_at: string;
    credential_identity: string | null; upload_bytes: string; download_bytes: string; last_activity_at: string | null;
  }>(`SELECT p.id, p.device_id, p.credential_id, p.protocol, p.node_id, n.name AS node_name, r.name AS region_name, r.code AS region_code,
      p.transport, p.revision, CASE WHEN p.status IN ('issued', 'active') AND p.expires_at <= $4 THEN 'expired' ELSE p.status END AS profile_status,
      p.client_address, p.issued_at, p.expires_at, p.updated_at,
      CASE WHEN p.protocol = 'openvpn' THEN cert.serial ELSE d.public_key END AS credential_identity,
      COALESCE(usage.upload_bytes, 0)::text AS upload_bytes, COALESCE(usage.download_bytes, 0)::text AS download_bytes,
      counters.last_activity_at
    FROM connection_profiles p
    INNER JOIN devices d ON d.id = p.device_id
    INNER JOIN nodes n ON n.id = p.node_id
    LEFT JOIN regions r ON r.id = n.region_id
    LEFT JOIN LATERAL (
      SELECT c.serial FROM certificate_issuances c WHERE c.device_id = p.device_id AND c.purpose = 'client'
        AND c.not_before <= p.issued_at AND c.not_after >= p.issued_at
        AND (c.revoked_at IS NULL OR c.revoked_at >= p.issued_at)
        ORDER BY c.created_at DESC LIMIT 1
    ) cert ON p.protocol = 'openvpn'
    LEFT JOIN LATERAL (
      SELECT SUM(t.upload_bytes) AS upload_bytes, SUM(t.download_bytes) AS download_bytes
      FROM traffic_daily t WHERE t.device_id = p.device_id AND t.protocol = p.protocol
        AND t.day BETWEEN GREATEST($2, LEFT(p.issued_at, 10)) AND LEAST($3, LEFT(p.expires_at, 10))
        AND (t.node_id = p.node_id OR (p.protocol = 'openvpn' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(p.protocol_payload_json::jsonb->'regionalEndpoints', '[]'::jsonb)) AS endpoint(value)
          WHERE endpoint.value->>'nodeId' = t.node_id)))
    ) usage ON true
    LEFT JOIN LATERAL (
      SELECT MAX(c.last_handshake_at) AS last_activity_at FROM traffic_counters c
      WHERE c.device_id = p.device_id AND c.protocol = p.protocol
        AND (c.node_id = p.node_id OR (p.protocol = 'openvpn' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(p.protocol_payload_json::jsonb->'regionalEndpoints', '[]'::jsonb)) AS endpoint(value)
          WHERE endpoint.value->>'nodeId' = c.node_id)))
    ) counters ON true
    WHERE d.user_id = $1 ORDER BY p.updated_at DESC`, [userId, from, to, currentTime]);

  const certificates = await dbQuery<{
    id: string; authority_id: string; device_id: string; credential_id: string | null; serial: string; subject: string; certificate_pem: string;
    certificate_status: string; not_before: string; not_after: string; revoked_at: string | null; created_at: string; updated_at: string;
    authority_realm: string; authority_status: string; upload_bytes: string; download_bytes: string; last_activity_at: string | null;
  }>(`SELECT c.id, c.authority_id, c.device_id, c.credential_id, c.serial, c.subject, c.certificate_pem,
      CASE WHEN c.status = 'active' AND c.not_after <= $4 THEN 'expired' ELSE c.status END AS certificate_status,
      c.not_before, c.not_after, c.revoked_at, c.created_at, c.updated_at,
      a.realm AS authority_realm, a.status AS authority_status,
      COALESCE(usage.upload_bytes, 0)::text AS upload_bytes, COALESCE(usage.download_bytes, 0)::text AS download_bytes,
      CASE WHEN c.status = 'active' AND c.not_after > $4 THEN counters.last_activity_at ELSE NULL END AS last_activity_at
    FROM certificate_issuances c
    INNER JOIN credential_authorities a ON a.id = c.authority_id
    INNER JOIN devices d ON d.id = c.device_id
    LEFT JOIN LATERAL (
      SELECT SUM(t.upload_bytes) AS upload_bytes, SUM(t.download_bytes) AS download_bytes
      FROM traffic_daily t WHERE t.device_id = c.device_id AND t.protocol = 'openvpn'
        AND t.day BETWEEN GREATEST($2, LEFT(c.not_before, 10)) AND LEAST($3, LEFT(COALESCE(c.revoked_at, c.not_after), 10))
    ) usage ON true
    LEFT JOIN LATERAL (
      SELECT MAX(tc.last_handshake_at) AS last_activity_at FROM traffic_counters tc
      WHERE tc.device_id = c.device_id AND tc.protocol = 'openvpn' AND tc.identity_key = REPLACE(c.subject, 'CN=', '')
    ) counters ON true
    WHERE d.user_id = $1 AND c.purpose = 'client' ORDER BY c.created_at DESC`, [userId, from, to, currentTime]);

  const totals = (await dbQuery<{ upload_bytes: string; download_bytes: string }>(
    `SELECT COALESCE(SUM(upload_bytes), 0)::text AS upload_bytes, COALESCE(SUM(download_bytes), 0)::text AS download_bytes
     FROM traffic_daily WHERE user_id = $1 AND day BETWEEN $2 AND $3`, [userId, from, to],
  ))[0] || { upload_bytes: "0", download_bytes: "0" };

  const mappedDevices = devices.map((row) => ({
    deviceId: row.id, displayName: row.display_name, platform: row.platform, appVersion: row.app_version,
    publicKey: row.public_key, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
    lastSeenAt: row.last_seen_at, lastActivityAt: row.last_activity_at, ...numbers(row),
  }));
  const mappedProfiles = profiles.map((row) => ({
    profileId: row.id, deviceId: row.device_id, credentialId: row.credential_id, protocol: row.protocol, nodeId: row.node_id, nodeName: row.node_name,
    regionName: row.region_name || "Unknown", regionCode: row.region_code || "", transport: row.transport,
    revision: row.revision, status: row.profile_status, clientAddress: row.client_address, issuedAt: row.issued_at,
    expiresAt: row.expires_at, updatedAt: row.updated_at, credentialIdentity: row.credential_identity || "",
    lastActivityAt: row.last_activity_at, trafficAttribution: "profile-validity-window", ...numbers(row),
  }));
  const mappedCertificates = certificates.map((row) => ({
    certificateId: row.id, authorityId: row.authority_id, deviceId: row.device_id, credentialId: row.credential_id, serial: row.serial, subject: row.subject,
    certificatePem: row.certificate_pem, fingerprint: certificateFingerprint(row.certificate_pem), status: row.certificate_status,
    notBefore: row.not_before, notAfter: row.not_after, revokedAt: row.revoked_at, createdAt: row.created_at,
    updatedAt: row.updated_at, authorityRealm: row.authority_realm, authorityStatus: row.authority_status,
    lastActivityAt: row.last_activity_at, trafficAttribution: "certificate-validity-window", ...numbers(row),
  }));
  return {
    from, to, updatedAt: currentTime, totals: numbers(totals),
    summary: {
      deviceCount: mappedDevices.length, activeDeviceCount: mappedDevices.filter((item) => item.status === "active").length,
      credentialCount: credentialOverview.credentials.length,
      activeCredentialCount: credentialOverview.credentials.filter((item) => item.status === "active" && !item.userDisabled && !item.adminDisabled && item.accountStatus === "active").length,
      profileCount: mappedProfiles.length, activeProfileCount: mappedProfiles.filter((item) => ["issued", "active"].includes(item.status)).length,
      certificateCount: mappedCertificates.length, activeCertificateCount: mappedCertificates.filter((item) => item.status === "active").length,
    },
    credentials: credentialOverview.credentials, devices: mappedDevices, profiles: mappedProfiles, certificates: mappedCertificates,
  };
}

export async function usageByRegions(userId: string, input: { from?: string; to?: string }) {
  const { from, to } = range(input);
  const rows = await dbQuery<{ region_id: string | null; name: string | null; country: string | null; upload_bytes: string; download_bytes: string }>(
    `SELECT n.region_id, r.name, r.country, COALESCE(SUM(t.upload_bytes), 0)::text AS upload_bytes,
      COALESCE(SUM(t.download_bytes), 0)::text AS download_bytes FROM traffic_daily t
      INNER JOIN nodes n ON n.id = t.node_id LEFT JOIN regions r ON r.id = n.region_id
      WHERE t.user_id = $1 AND t.day BETWEEN $2 AND $3 GROUP BY n.region_id, r.name, r.country
      ORDER BY SUM(t.upload_bytes + t.download_bytes) DESC`, [userId, from, to],
  );
  return { from, to, regions: rows.map((row) => ({ regionId: row.region_id, name: row.name || "Unknown", country: row.country || "", ...numbers(row) })) };
}
