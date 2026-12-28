import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { Pool } from "pg";

const connectionString = process.env.VEILBIRD_DATABASE_URL;
if (!connectionString) throw new Error("VEILBIRD_DATABASE_URL is required");

const pool = new Pool({ connectionString });

function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt:${salt.toString("base64url")}:${derived.toString("base64url")}`;
}

const schema = `
CREATE TABLE IF NOT EXISTS reality_defaults (
  id TEXT PRIMARY KEY CHECK (id = 'primary'), server_name TEXT NOT NULL,
  checked_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'owner',
  status TEXT NOT NULL DEFAULT 'active', approved_at TEXT, approved_by TEXT,
  rejection_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_at TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS native_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS native_device_limit INTEGER CHECK (native_device_limit BETWEEN 1 AND 100);
ALTER TABLE users ADD COLUMN IF NOT EXISTS membership_expires_at TEXT;
CREATE TABLE IF NOT EXISTS native_sessions (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id),
  identity_jwk TEXT NOT NULL, identity_thumbprint TEXT NOT NULL, device_name TEXT NOT NULL,
  platform TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS native_sessions_expiry ON native_sessions(expires_at);
CREATE TABLE IF NOT EXISTS native_challenges (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
  action TEXT NOT NULL, request_hash TEXT NOT NULL, payload TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, consumed BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS native_challenges_expiry ON native_challenges(expires_at);
CREATE TABLE IF NOT EXISTS native_enrollments (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), identity_thumbprint TEXT NOT NULL,
  device_name TEXT NOT NULL, platform TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','revoking','revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  release_after TIMESTAMPTZ, UNIQUE(user_id,identity_thumbprint)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TEXT;
UPDATE users SET updated_at = COALESCE(updated_at, created_at);
UPDATE users SET status = 'active' WHERE role IN ('owner', 'admin') AND status = 'pending';
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);
-- Sessions created before kinds existed cannot be attributed safely; they stop validating and users sign in again.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'legacy';
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, place TEXT NOT NULL, region_id TEXT,
  ip TEXT NOT NULL, ssh_user TEXT NOT NULL, ssh_port INTEGER NOT NULL DEFAULT 22,
  ssh_privilege_mode TEXT NOT NULL DEFAULT 'auto',
  status TEXT NOT NULL DEFAULT 'provisioning', latency TEXT NOT NULL DEFAULT 'checking',
  users INTEGER NOT NULL DEFAULT 0, traffic TEXT NOT NULL DEFAULT '—',
  version TEXT NOT NULL DEFAULT 'bootstrap pending', last_seen TEXT NOT NULL DEFAULT 'never',
  last_heartbeat_at TEXT, credential_type TEXT NOT NULL, credential_ciphertext TEXT NOT NULL,
  credential_iv TEXT NOT NULL, credential_tag TEXT NOT NULL, host_fingerprint TEXT,
  host_fingerprint_source TEXT NOT NULL DEFAULT 'legacy', node_identity TEXT, identity_verified_at TEXT,
  agent_token_hash TEXT, provider TEXT NOT NULL DEFAULT 'unknown', region TEXT NOT NULL DEFAULT '',
  public_endpoint TEXT, server_public_key TEXT, agent_capabilities_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT, deployment_policy TEXT NOT NULL DEFAULT 'standard', policy_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS metrics_json TEXT;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS ssh_privilege_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS deployment_policy TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS policy_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS host_fingerprint_source TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS node_identity TEXT;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS identity_verified_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS nodes_node_identity_unique_idx ON nodes(node_identity) WHERE node_identity IS NOT NULL;
CREATE INDEX IF NOT EXISTS nodes_region_idx ON nodes(region_id);
CREATE TABLE IF NOT EXISTS regions (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL, code TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (name, country)
);
-- code identifies the country, not an individual city/region. Upgrade existing installations too.
ALTER TABLE regions DROP CONSTRAINT IF EXISTS regions_code_key;
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY, actor_user_id TEXT, action TEXT NOT NULL, target_type TEXT,
  target_id TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_created_idx ON audit_logs(created_at);
CREATE TABLE IF NOT EXISTS controller_settings (
  id TEXT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT 'TrackNothing Controller',
  location_label TEXT NOT NULL DEFAULT '', latitude DOUBLE PRECISION, longitude DOUBLE PRECISION,
  location_source TEXT NOT NULL DEFAULT 'unset', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, portal_domain TEXT NOT NULL, console_domain TEXT NOT NULL DEFAULT '',
  api_domain TEXT NOT NULL, logo_svg TEXT NOT NULL DEFAULT '', mail_from_name TEXT NOT NULL DEFAULT '',
  is_default BOOLEAN NOT NULL DEFAULT FALSE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sites_one_default_idx ON sites (is_default) WHERE is_default;
CREATE TABLE IF NOT EXISTS mail_settings (
  id TEXT PRIMARY KEY CHECK (id = 'primary'), provider TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
  username TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', password_ciphertext TEXT NOT NULL,
  password_iv TEXT NOT NULL, password_tag TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_actions (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  action TEXT NOT NULL, status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  current_phase TEXT NOT NULL DEFAULT 'queued', progress INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE node_actions ADD COLUMN IF NOT EXISTS started_at TEXT;
ALTER TABLE node_actions ADD COLUMN IF NOT EXISTS current_phase TEXT NOT NULL DEFAULT 'queued';
ALTER TABLE node_actions ADD COLUMN IF NOT EXISTS progress INTEGER NOT NULL DEFAULT 0;
ALTER TABLE node_actions ADD COLUMN IF NOT EXISTS lease_updated_at TEXT;
-- Do not interrupt another live Controller worker during a rolling deployment.
-- Only expired leases may be closed; runtime access performs the same recovery.
UPDATE node_actions SET status = 'failed', current_phase = 'failed', finished_at = COALESCE(finished_at, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  error = CASE WHEN error = '' THEN 'Interrupted by a Controller restart' ELSE error END
  WHERE status IN ('queued', 'running') AND COALESCE(lease_updated_at, started_at, created_at)::timestamptz < now() - interval '5 minutes';
CREATE UNIQUE INDEX IF NOT EXISTS node_actions_one_active_idx ON node_actions(node_id) WHERE status IN ('queued', 'running');
CREATE TABLE IF NOT EXISTS node_action_events (
  id TEXT PRIMARY KEY, action_id TEXT NOT NULL REFERENCES node_actions(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL, level TEXT NOT NULL DEFAULT 'info', phase TEXT NOT NULL DEFAULT 'execution',
  message TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(action_id, sequence)
);
CREATE INDEX IF NOT EXISTS node_action_events_action_idx ON node_action_events(action_id, sequence);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL, platform TEXT NOT NULL, app_version TEXT NOT NULL,
  public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
  last_seen_at TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_user_idx ON devices(user_id, created_at);
CREATE INDEX IF NOT EXISTS devices_public_key_idx ON devices(public_key);
CREATE TABLE IF NOT EXISTS access_credentials (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL, protocol TEXT NOT NULL, identity_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', expires_at TEXT, revoked_at TEXT,
  last_seen_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (device_id, protocol)
);
CREATE INDEX IF NOT EXISTS access_credentials_user_idx ON access_credentials(user_id, created_at);
CREATE INDEX IF NOT EXISTS access_credentials_identity_idx ON access_credentials(protocol, identity_key, status);
CREATE TABLE IF NOT EXISTS node_protocols (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, protocol TEXT NOT NULL,
  transports_json TEXT NOT NULL DEFAULT '[]', platforms_json TEXT NOT NULL DEFAULT '[]',
  routing_json TEXT NOT NULL DEFAULT '[]', ipv6 INTEGER NOT NULL DEFAULT 0,
  min_client_version TEXT, config_schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'enabled', updated_at TEXT NOT NULL,
  PRIMARY KEY (node_id, protocol)
);
CREATE TABLE IF NOT EXISTS vpn_services (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  transport TEXT NOT NULL DEFAULT 'udp', listen_port INTEGER NOT NULL,
  subnet TEXT NOT NULL, dns_json TEXT NOT NULL DEFAULT '["1.1.1.1"]',
  status TEXT NOT NULL DEFAULT 'pending', last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (node_id, protocol)
);
CREATE INDEX IF NOT EXISTS vpn_services_status_idx ON vpn_services(enabled, status, protocol);
CREATE TABLE IF NOT EXISTS policy_rollouts (
  id TEXT PRIMARY KEY, from_version INTEGER NOT NULL, to_version INTEGER NOT NULL,
  mode TEXT NOT NULL, status TEXT NOT NULL, protocols_json TEXT NOT NULL DEFAULT '[]',
  total_targets INTEGER NOT NULL DEFAULT 0, queued_targets INTEGER NOT NULL DEFAULT 0,
  succeeded_targets INTEGER NOT NULL DEFAULT 0, blocked_targets INTEGER NOT NULL DEFAULT 0,
  failed_targets INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);
ALTER TABLE policy_rollouts ADD COLUMN IF NOT EXISTS succeeded_targets INTEGER NOT NULL DEFAULT 0;
ALTER TABLE policy_rollouts ADD COLUMN IF NOT EXISTS blocked_targets INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS policy_rollout_targets (
  rollout_id TEXT NOT NULL REFERENCES policy_rollouts(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
  PRIMARY KEY (rollout_id, node_id)
);
CREATE TABLE IF NOT EXISTS protocol_credentials (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL, public_key TEXT, certificate_serial TEXT,
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, expires_at TEXT,
  revoked_at TEXT, metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS protocol_credentials_device_idx ON protocol_credentials(device_id, protocol);
CREATE TABLE IF NOT EXISTS secret_materials (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL,
  fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS secret_materials_node_idx ON secret_materials(owner_node_id, kind);
CREATE TABLE IF NOT EXISTS credential_authorities (
  id TEXT PRIMARY KEY, realm TEXT NOT NULL, protocol TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', certificate_pem TEXT NOT NULL,
  private_key_secret_id TEXT NOT NULL REFERENCES secret_materials(id),
  tls_crypt_secret_id TEXT REFERENCES secret_materials(id),
  not_before TEXT NOT NULL, not_after TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
ALTER TABLE credential_authorities DROP CONSTRAINT IF EXISTS credential_authorities_realm_protocol_status_key;
CREATE UNIQUE INDEX IF NOT EXISTS credential_authorities_one_active_idx
  ON credential_authorities(realm, protocol) WHERE status = 'active';
CREATE TABLE IF NOT EXISTS certificate_issuances (
  id TEXT PRIMARY KEY, authority_id TEXT NOT NULL REFERENCES credential_authorities(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES nodes(id) ON DELETE CASCADE, device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
  credential_id TEXT REFERENCES access_credentials(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL, serial TEXT NOT NULL, subject TEXT NOT NULL,
  certificate_pem TEXT NOT NULL, private_key_secret_id TEXT REFERENCES secret_materials(id),
  status TEXT NOT NULL DEFAULT 'active', not_before TEXT NOT NULL, not_after TEXT NOT NULL,
  revoked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (authority_id, serial)
);
CREATE INDEX IF NOT EXISTS certificate_issuances_node_idx ON certificate_issuances(node_id, purpose, status);
CREATE INDEX IF NOT EXISTS certificate_issuances_device_idx ON certificate_issuances(device_id, purpose, status);
ALTER TABLE certificate_issuances ADD COLUMN IF NOT EXISTS credential_id TEXT REFERENCES access_credentials(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS certificate_issuances_credential_idx ON certificate_issuances(credential_id, purpose, status);
CREATE TABLE IF NOT EXISTS reality_settings (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  server_name TEXT NOT NULL, public_key TEXT NOT NULL, short_id TEXT NOT NULL,
  secret_id TEXT NOT NULL REFERENCES secret_materials(id)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE REFERENCES access_credentials(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, private_key_secret_id TEXT REFERENCES secret_materials(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_fetched_at TEXT
);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS token_secret_id TEXT REFERENCES secret_materials(id);
CREATE TABLE IF NOT EXISTS native_leases (
  id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES native_enrollments(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL, address TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE(enrollment_id,node_id), UNIQUE(node_id,public_key)
);
ALTER TABLE native_leases ADD COLUMN IF NOT EXISTS required_revision INTEGER;
CREATE TABLE IF NOT EXISTS ip_leases (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  address TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
  released_at TEXT, UNIQUE (node_id, protocol, address), UNIQUE (node_id, protocol, device_id)
);
CREATE TABLE IF NOT EXISTS connection_profiles (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  credential_id TEXT REFERENCES access_credentials(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, protocol TEXT NOT NULL,
  transport TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'issued',
  endpoint_json TEXT NOT NULL, client_address TEXT, dns_json TEXT NOT NULL DEFAULT '[]',
  allowed_ips_json TEXT NOT NULL DEFAULT '[]', protocol_payload_json TEXT NOT NULL DEFAULT '{}',
  issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_device_idx ON connection_profiles(device_id, updated_at);
ALTER TABLE connection_profiles ADD COLUMN IF NOT EXISTS credential_id TEXT REFERENCES access_credentials(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS profiles_credential_idx ON connection_profiles(credential_id, updated_at);
CREATE INDEX IF NOT EXISTS profiles_node_idx ON connection_profiles(node_id, protocol, revision);
CREATE TABLE IF NOT EXISTS desired_configs (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL, revision INTEGER NOT NULL, config_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, UNIQUE (node_id, protocol)
);
CREATE TABLE IF NOT EXISTS observed_configs (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, protocol TEXT NOT NULL,
  applied_revision INTEGER NOT NULL DEFAULT 0, observed_hash TEXT, status TEXT NOT NULL DEFAULT 'unknown',
  last_handshake_at TEXT, last_error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
  PRIMARY KEY (node_id, protocol)
);
CREATE TABLE IF NOT EXISTS reconcile_tasks (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL, task_type TEXT NOT NULL, desired_revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS reconcile_tasks_node_idx ON reconcile_tasks(node_id, status, created_at);
CREATE TABLE IF NOT EXISTS agent_certificates (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  serial TEXT NOT NULL, fingerprint TEXT, status TEXT NOT NULL DEFAULT 'active',
  not_before TEXT NOT NULL, not_after TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_token_hash TEXT NOT NULL UNIQUE, refresh_token_hash TEXT NOT NULL UNIQUE,
  access_expires_at TEXT NOT NULL, refresh_expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS device_sessions_access_idx ON device_sessions(access_token_hash, revoked_at);
CREATE INDEX IF NOT EXISTS device_sessions_refresh_idx ON device_sessions(refresh_token_hash, revoked_at);
CREATE TABLE IF NOT EXISTS traffic_counters (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL,
  identity_key TEXT NOT NULL,
  session_key TEXT NOT NULL DEFAULT '',
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  credential_id TEXT REFERENCES access_credentials(id) ON DELETE SET NULL,
  observed_rx_bytes BIGINT NOT NULL DEFAULT 0,
  observed_tx_bytes BIGINT NOT NULL DEFAULT 0,
  last_handshake_at TEXT,
  last_traffic_at TEXT,
  connected INTEGER NOT NULL DEFAULT 0,
  counter_epoch TEXT NOT NULL DEFAULT '',
  observed_at TEXT NOT NULL,
  PRIMARY KEY (node_id, protocol, identity_key, session_key)
);
ALTER TABLE traffic_counters ADD COLUMN IF NOT EXISTS session_key TEXT NOT NULL DEFAULT '';
ALTER TABLE traffic_counters ADD COLUMN IF NOT EXISTS credential_id TEXT REFERENCES access_credentials(id) ON DELETE SET NULL;
ALTER TABLE traffic_counters ADD COLUMN IF NOT EXISTS last_traffic_at TEXT;
ALTER TABLE traffic_counters ADD COLUMN IF NOT EXISTS connected INTEGER NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'traffic_counters'::regclass AND contype = 'p'
      AND pg_get_constraintdef(oid) = 'PRIMARY KEY (node_id, protocol, identity_key, session_key)'
  ) THEN
    ALTER TABLE traffic_counters DROP CONSTRAINT IF EXISTS traffic_counters_pkey;
    ALTER TABLE traffic_counters ADD PRIMARY KEY (node_id, protocol, identity_key, session_key);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS traffic_counters_device_idx ON traffic_counters(device_id, observed_at);
CREATE INDEX IF NOT EXISTS traffic_counters_credential_idx ON traffic_counters(credential_id, observed_at);
CREATE TABLE IF NOT EXISTS traffic_daily (
  day TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  credential_id TEXT REFERENCES access_credentials(id) ON DELETE SET NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  protocol TEXT NOT NULL,
  upload_bytes BIGINT NOT NULL DEFAULT 0,
  download_bytes BIGINT NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (day, device_id, node_id, protocol)
);
ALTER TABLE traffic_daily ADD COLUMN IF NOT EXISTS credential_id TEXT REFERENCES access_credentials(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS traffic_daily_user_idx ON traffic_daily(user_id, day);
CREATE INDEX IF NOT EXISTS traffic_daily_credential_idx ON traffic_daily(credential_id, day);

ALTER TABLE access_credentials ADD COLUMN IF NOT EXISTS user_disabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE access_credentials ADD COLUMN IF NOT EXISTS admin_disabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE access_credentials ADD COLUMN IF NOT EXISTS deleted_at TEXT;
ALTER TABLE vpn_services ADD COLUMN IF NOT EXISTS access_sync_error TEXT NOT NULL DEFAULT '';

INSERT INTO access_credentials
  (id, user_id, device_id, display_name, protocol, identity_key, status, expires_at, revoked_at, last_seen_at, created_at, updated_at)
SELECT 'cred_' || md5(d.id || ':' || protocols.protocol), d.user_id, d.id, d.display_name, protocols.protocol,
  CASE WHEN protocols.protocol = 'openvpn' THEN COALESCE(REPLACE(cert.subject, 'CN=', ''), 'northstar-' || d.id) ELSE d.public_key END,
  CASE WHEN d.status = 'revoked' THEN 'revoked' ELSE 'active' END,
  cert.not_after, cert.revoked_at, d.last_seen_at, d.created_at, d.updated_at
FROM devices d
INNER JOIN (
  SELECT DISTINCT device_id, protocol FROM connection_profiles
  UNION
  SELECT id AS device_id, CASE WHEN public_key LIKE 'openvpn-managed%' THEN 'openvpn' ELSE 'wireguard' END AS protocol
  FROM devices WHERE app_version <> 'native-1' AND NOT EXISTS (SELECT 1 FROM connection_profiles p WHERE p.device_id = devices.id)
) protocols ON protocols.device_id = d.id
LEFT JOIN LATERAL (
  SELECT subject, not_after, revoked_at FROM certificate_issuances c
  WHERE c.device_id = d.id AND c.purpose = 'client' ORDER BY c.created_at DESC LIMIT 1
) cert ON protocols.protocol = 'openvpn'
ON CONFLICT (device_id, protocol) DO NOTHING;

UPDATE connection_profiles p SET credential_id = c.id
FROM access_credentials c WHERE p.credential_id IS NULL AND c.device_id = p.device_id AND c.protocol = p.protocol;
UPDATE certificate_issuances cert SET credential_id = c.id
FROM access_credentials c WHERE cert.credential_id IS NULL AND cert.device_id = c.device_id AND c.protocol = 'openvpn' AND cert.purpose = 'client';
UPDATE traffic_counters t SET credential_id = c.id
FROM access_credentials c WHERE t.credential_id IS NULL AND t.device_id = c.device_id AND t.protocol = c.protocol;
UPDATE traffic_daily t SET credential_id = c.id
FROM access_credentials c WHERE t.credential_id IS NULL AND t.device_id = c.device_id AND t.protocol = c.protocol;

-- Existing signed certificates retain their original cryptographic expiry. Never rewrite PEM dates.
UPDATE access_credentials c SET expires_at = COALESCE(
  (SELECT ci.not_after FROM certificate_issuances ci WHERE ci.credential_id = c.id AND ci.purpose = 'client'
    AND ci.status = 'active' ORDER BY ci.created_at DESC LIMIT 1),
  to_char((c.created_at::timestamptz + interval '365 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
WHERE c.expires_at IS NULL;

-- Correct only still-valid legacy 24-hour profiles. Do not resurrect expired/revoked/disabled access.
UPDATE connection_profiles p SET expires_at = c.expires_at
FROM access_credentials c, users u, devices d
WHERE p.credential_id = c.id AND u.id = c.user_id AND d.id = c.device_id
  AND p.status IN ('issued', 'active') AND p.expires_at::timestamptz > CURRENT_TIMESTAMP
  AND c.status = 'active' AND u.status = 'active' AND d.status = 'active'
  AND NOT c.user_disabled AND NOT c.admin_disabled AND c.deleted_at IS NULL
  AND c.expires_at::timestamptz > p.expires_at::timestamptz
  AND EXTRACT(EPOCH FROM (p.expires_at::timestamptz - p.issued_at::timestamptz)) BETWEEN 86399 AND 86401;

-- Native client releases: one immutable artifact per platform/architecture/build; the channel is promoted in place.
CREATE TABLE IF NOT EXISTS client_releases (
  id TEXT PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('android','ios','macos','windows')),
  arch TEXT NOT NULL CHECK (arch IN ('arm64','x64','universal')), channel TEXT NOT NULL CHECK (channel IN ('stable','beta')),
  version TEXT NOT NULL, build INTEGER NOT NULL CHECK (build > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','withdrawn')),
  distribution TEXT NOT NULL CHECK (distribution IN ('direct','app-store','testflight')),
  url TEXT NOT NULL, sha256 TEXT, size_bytes BIGINT, min_os TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', storage_key TEXT,
  verified_at TIMESTAMPTZ, published_at TIMESTAMPTZ, created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(platform, arch, build)
);
CREATE INDEX IF NOT EXISTS client_releases_public ON client_releases(platform, status, build DESC);
CREATE TABLE IF NOT EXISTS client_policies (
  platform TEXT PRIMARY KEY CHECK (platform IN ('android','ios','macos','windows')),
  min_build INTEGER NOT NULL DEFAULT 0 CHECK (min_build >= 0), updated_by TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE native_sessions ADD COLUMN IF NOT EXISTS client_version TEXT;
ALTER TABLE native_sessions ADD COLUMN IF NOT EXISTS client_build INTEGER;
ALTER TABLE native_enrollments ADD COLUMN IF NOT EXISTS client_version TEXT;
ALTER TABLE native_enrollments ADD COLUMN IF NOT EXISTS client_build INTEGER;
ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS rollout_percent INTEGER NOT NULL DEFAULT 100 CHECK (rollout_percent BETWEEN 1 AND 100);
ALTER TABLE client_policies ADD COLUMN IF NOT EXISTS announcement TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS native_diagnostics (
  id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, platform TEXT NOT NULL, client_version TEXT, client_build INTEGER,
  code TEXT NOT NULL, node_id TEXT, occurred_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS native_diagnostics_recent ON native_diagnostics(created_at DESC);
CREATE TABLE IF NOT EXISTS node_network_counters (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, interface TEXT NOT NULL, counter_epoch TEXT NOT NULL,
  rx_bytes BIGINT NOT NULL, tx_bytes BIGINT NOT NULL, observed_at TIMESTAMPTZ NOT NULL
);
-- Account entitlements: what an account may use (time window, total traffic, devices) comes only from its grants.
-- users.access_* caches the result of server/entitlements.ts so every enforcement point checks one row.
CREATE TABLE IF NOT EXISTS access_plans (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, duration_days INTEGER CHECK (duration_days BETWEEN 1 AND 3650),
  quota_bytes BIGINT CHECK (quota_bytes > 0), device_limit INTEGER CHECK (device_limit BETWEEN 1 AND 100),
  is_welcome BOOLEAN NOT NULL DEFAULT FALSE, enabled BOOLEAN NOT NULL DEFAULT TRUE, sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS access_plans_one_welcome ON access_plans (is_welcome) WHERE is_welcome;
CREATE TABLE IF NOT EXISTS access_grants (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('admin','gift','welcome','order','migration')),
  plan_id TEXT REFERENCES access_plans(id) ON DELETE SET NULL, plan_name TEXT NOT NULL DEFAULT '',
  starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ, quota_bytes BIGINT CHECK (quota_bytes > 0),
  used_bytes BIGINT NOT NULL DEFAULT 0, device_limit INTEGER CHECK (device_limit BETWEEN 1 AND 100),
  reference TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  note TEXT NOT NULL DEFAULT '', created_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS access_grants_user ON access_grants(user_id, status);
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_ok BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_until TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_device_limit INTEGER;
-- Last reminder mailed for the current period (soon / low / ended + its end or quota), so each goes out once.
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_notice TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS node_traffic_monthly (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, month TEXT NOT NULL,
  rx_bytes BIGINT NOT NULL DEFAULT 0, tx_bytes BIGINT NOT NULL DEFAULT 0,
  tracked_since TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (node_id, month)
);
`;

/**
 * Everything up to the October 2026 schema, written to be re-runnable. Deployments that predate
 * schema_migrations run it once more and record it; from then on only newer migrations run.
 */
async function baseline(pool) {
  // Grants arrive with this release; accounts that exist before it keep working: permanent and unlimited.
  const firstEntitlements = !(await pool.query("SELECT to_regclass('access_grants') AS t")).rows[0].t;
  await pool.query(schema);
  await pool.query(`CREATE OR REPLACE FUNCTION reject_native_legacy_profile() RETURNS trigger AS $$
    DECLARE managed BOOLEAN;
    BEGIN
      SELECT u.native_only INTO managed FROM users u JOIN devices d ON d.user_id=u.id WHERE d.id=NEW.device_id FOR UPDATE OF u;
      IF managed THEN RAISE EXCEPTION 'Please connect using the TrackNothing app'; END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS native_legacy_profile_guard ON connection_profiles;
    CREATE TRIGGER native_legacy_profile_guard BEFORE INSERT ON connection_profiles FOR EACH ROW EXECUTE FUNCTION reject_native_legacy_profile();`);
  await pool.query("ALTER TABLE secret_materials ADD COLUMN IF NOT EXISTS source_fingerprint TEXT");
  // Rows written before target modes existed were operator-chosen custom targets.
  await pool.query("ALTER TABLE reality_defaults ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'custom'");
  await pool.query("ALTER TABLE reality_settings ADD COLUMN IF NOT EXISTS previous_server_names TEXT NOT NULL DEFAULT '[]'");
  // First desired revision that contained this profile; subscriptions wait only for that, not for later revisions.
  await pool.query("ALTER TABLE connection_profiles ADD COLUMN IF NOT EXISTS included_revision INTEGER");
  await pool.query("UPDATE vpn_services SET subnet='10.70.0.0/20' WHERE protocol='wireguard' AND subnet='10.70.0.0/24'");
  // Product renamed Veilbird -> TrackNothing; only untouched defaults follow, names an operator typed stay.
  await pool.query("ALTER TABLE controller_settings ALTER COLUMN display_name SET DEFAULT 'TrackNothing Controller'");
  await pool.query("UPDATE controller_settings SET display_name='TrackNothing Controller' WHERE display_name='Veilbird Controller'");
  await pool.query("UPDATE mail_settings SET from_name='TrackNothing' WHERE from_name='Veilbird'");
  // Agent domain set in Console → 站点; empty means VEILBIRD_AGENT_ORIGIN from .env.
  await pool.query("ALTER TABLE controller_settings ADD COLUMN IF NOT EXISTS agent_domain TEXT NOT NULL DEFAULT ''");
  const timestamp = new Date().toISOString();
  await pool.query(`UPDATE nodes SET region_id = regions.id
    FROM regions WHERE nodes.region_id IS NULL AND nodes.place = regions.name || ' · ' || regions.country`);
  await pool.query(`INSERT INTO vpn_services
    (node_id, protocol, enabled, transport, listen_port, subnet, dns_json, status, created_at, updated_at)
    SELECT id, 'wireguard', 1, 'udp', 51820, '10.70.0.0/20', '["1.1.1.1"]', 'pending', $1, $1 FROM nodes
    ON CONFLICT (node_id, protocol) DO NOTHING`, [timestamp]);
  await pool.query(`INSERT INTO vpn_services
    (node_id, protocol, enabled, transport, listen_port, subnet, dns_json, status, created_at, updated_at)
    SELECT id, 'openvpn', 1, 'udp', 1194, '10.71.0.0/24', '["1.1.1.1"]', 'pending', $1, $1 FROM nodes
    ON CONFLICT (node_id, protocol) DO NOTHING`, [timestamp]);
  if (firstEntitlements) {
    await pool.query(`INSERT INTO access_grants (id, user_id, source, plan_name, starts_at, note)
      SELECT 'grant_' || md5(random()::text || id), id, 'migration', '', now(), 'Existing account' FROM users`);
    await pool.query("UPDATE users SET access_ok = TRUE, access_until = NULL, access_device_limit = NULL");
    // Starter plans, created once; operators rename, change or switch them off in Console → 套餐.
    await pool.query(`INSERT INTO access_plans (id, name, duration_days, quota_bytes, is_welcome, sort_order) VALUES
      ('welcome', '新用户赠送', NULL, 10737418240, TRUE, 0), ('day', '1 天体验', 1, NULL, FALSE, 1),
      ('week', '周卡', 7, NULL, FALSE, 2), ('month', '月卡', 30, NULL, FALSE, 3), ('year', '年卡', 365, NULL, FALSE, 4)
      ON CONFLICT (id) DO NOTHING`);
  }
}

/** One-time changes after the baseline, applied in order inside a transaction each. Never edit a released one. */
const migrations = [
  ["001-baseline", baseline],
  ["002-maintenance-indexes", async (db) => db.query(`
    -- Profiles that can still expire: the minute job marks them expired, reads filter on expires_at.
    CREATE INDEX IF NOT EXISTS profiles_live_expiry_idx ON connection_profiles(expires_at) WHERE status IN ('issued', 'active');
    -- Retries, stale-task recovery and the daily cleanup look tasks up by state and age.
    CREATE INDEX IF NOT EXISTS reconcile_tasks_status_idx ON reconcile_tasks(status, finished_at);
    CREATE INDEX IF NOT EXISTS access_credentials_expiry_idx ON access_credentials(expires_at) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS traffic_counters_observed_idx ON traffic_counters(observed_at);
    CREATE INDEX IF NOT EXISTS audit_created_idx ON audit_logs(created_at);
  `)],
  ["003-node-transport-reach", async (db) => db.query(`
    -- Which app transports answered on a node, per network (a one-way hash from the app): tells a closed
    -- UDP port in a cloud security group from a network that blocks UDP. Rows older than 7 days are dropped.
    CREATE TABLE IF NOT EXISTS node_transport_reach (
      node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, transport TEXT NOT NULL, network TEXT NOT NULL,
      ok_at TIMESTAMPTZ, failed_at TIMESTAMPTZ, PRIMARY KEY (node_id, transport, network)
    );
  `)],
  ["004-device-limits", async (db) => {
    // An empty device limit now means unlimited, like an empty period or quota. Everything keeps what empty
    // meant before (the system default), except accounts from before grants (unlimited) and the welcome plan (1 device).
    const n = Number(process.env.VEILBIRD_NATIVE_DEVICE_LIMIT || 3), fallback = Number.isInteger(n) && n >= 1 && n <= 100 ? n : 3;
    await db.query("UPDATE access_plans SET device_limit = CASE WHEN is_welcome THEN 1 ELSE $1 END WHERE device_limit IS NULL", [fallback]);
    await db.query("UPDATE access_grants SET device_limit = $1 WHERE device_limit IS NULL AND source <> 'migration'", [fallback]);
    await db.query(`UPDATE users u SET access_device_limit = (SELECT CASE WHEN bool_or(g.device_limit IS NULL) THEN NULL ELSE max(g.device_limit) END
      FROM access_grants g WHERE g.user_id = u.id AND g.status = 'active' AND g.starts_at <= now() AND (g.ends_at IS NULL OR g.ends_at > now())
        AND (g.quota_bytes IS NULL OR g.used_bytes < g.quota_bytes))`);
    // Everything that takes a device: app sign-ins, subscriptions and node configs, oldest first wins past the limit.
    await db.query(`CREATE OR REPLACE VIEW account_slots AS
      SELECT user_id, id, created_at FROM native_enrollments WHERE status <> 'revoked'
      UNION ALL
      SELECT user_id, id, created_at::timestamptz FROM access_credentials
      WHERE deleted_at IS NULL AND status <> 'revoked' AND (expires_at IS NULL OR expires_at::timestamptz > now())`);
  }],
  ["005-legacy-plan", async (db) => {
    // Accounts from before plans get a real plan (no end, no traffic or device limit), so every account shows one.
    await db.query(`INSERT INTO access_plans (id, name, duration_days, quota_bytes, device_limit, is_welcome, enabled, sort_order)
      VALUES ('legacy', '老用户', NULL, NULL, NULL, FALSE, TRUE, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM access_plans)) ON CONFLICT (id) DO NOTHING`);
    await db.query("UPDATE access_grants SET plan_id = 'legacy', plan_name = (SELECT name FROM access_plans WHERE id = 'legacy') WHERE source = 'migration' AND plan_id IS NULL");
    // The per-account device limit is gone: an account's plan alone sets it.
    await db.query("UPDATE users SET native_device_limit = NULL WHERE native_device_limit IS NOT NULL");
  }],
  ["006-join-alerts-origins", async (db) => db.query(`
    -- One-time install commands (server/node-join.ts): only the hash is kept, a token works once within an hour.
    CREATE TABLE IF NOT EXISTS node_join_tokens (
      token_hash TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Alert rules (server/alerts.ts) that are firing, so a restart neither repeats nor forgets an alert.
    CREATE TABLE IF NOT EXISTS alert_states (
      key TEXT PRIMARY KEY, firing_since TIMESTAMPTZ NOT NULL, notified_at TIMESTAMPTZ, detail TEXT NOT NULL DEFAULT ''
    );
    ALTER TABLE controller_settings ADD COLUMN IF NOT EXISTS alert_emails TEXT NOT NULL DEFAULT '';
    -- Extra API domains the apps try when the site domains are blocked (server/api-origins.ts).
    ALTER TABLE controller_settings ADD COLUMN IF NOT EXISTS backup_api_domains TEXT NOT NULL DEFAULT '';
  `)],
  ["007-release-mirror", async (db) => db.query(`
    -- Copy of a locally stored installer on the download mirror (OSS/R2 + CDN), see syncReleaseMirrors.
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS mirror_url TEXT;
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS mirror_error TEXT NOT NULL DEFAULT '';
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS mirror_attempts INTEGER NOT NULL DEFAULT 0;
  `)],
  ["008-node-pause", async (db) => db.query(`
    -- A paused node keeps running and serving existing configs, but apps, subscriptions and new configs no longer offer it.
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS paused_at TEXT;
  `)],
  ["009-account-subscription", async (db) => {
    // Every account has one subscription with every node, imported into as many apps as the owner likes; it no
    // longer takes a device. Devices are app sign-ins and single-node configs; how many places use the
    // subscription at once is counted from the nodes instead (server/online-clients.ts).
    await db.query(`CREATE OR REPLACE VIEW account_slots AS
      SELECT user_id, id, created_at FROM native_enrollments WHERE status <> 'revoked'
      UNION ALL
      SELECT c.user_id, c.id, c.created_at::timestamptz FROM access_credentials c
      WHERE c.deleted_at IS NULL AND c.status <> 'revoked' AND (c.expires_at IS NULL OR c.expires_at::timestamptz > now())
        AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.credential_id = c.id)`);
    // The app that last refreshed the subscription ("Shadowrocket"), shown to its owner.
    await db.query("ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_fetch_client TEXT NOT NULL DEFAULT ''");
    // New accounts get 2 devices instead of 1, including the welcome grants already handed out.
    await db.query("UPDATE access_plans SET device_limit = 2 WHERE is_welcome AND device_limit = 1");
    await db.query("UPDATE access_grants SET device_limit = 2 WHERE source = 'welcome' AND device_limit = 1");
    await db.query(`UPDATE users u SET access_device_limit = (SELECT CASE WHEN bool_or(g.device_limit IS NULL) THEN NULL ELSE max(g.device_limit) END
      FROM access_grants g WHERE g.user_id = u.id AND g.status = 'active' AND g.starts_at <= now() AND (g.ends_at IS NULL OR g.ends_at > now())
        AND (g.quota_bytes IS NULL OR g.used_bytes < g.quota_bytes))
      WHERE EXISTS (SELECT 1 FROM access_grants g WHERE g.user_id = u.id AND g.source = 'welcome')`);
  }],
  ["010-telegram", async (db) => db.query(`
    -- Telegram notifications and approvals (server/telegram.ts). The bot token is encrypted with the master key.
    CREATE TABLE IF NOT EXISTS telegram_settings (
      id TEXT PRIMARY KEY CHECK (id = 'primary'), token_ciphertext TEXT NOT NULL, token_iv TEXT NOT NULL, token_tag TEXT NOT NULL,
      bot_id TEXT NOT NULL, bot_username TEXT NOT NULL, bot_name TEXT NOT NULL DEFAULT '', update_offset BIGINT NOT NULL DEFAULT 0,
      approvers JSONB NOT NULL DEFAULT '[]', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Chats the bot posts to, each with the events it receives.
    CREATE TABLE IF NOT EXISTS telegram_chats (
      chat_id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, events TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Chats and people that recently wrote to the bot, so the Console can offer them without typing ids.
    CREATE TABLE IF NOT EXISTS telegram_seen (
      chat_id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, kind TEXT NOT NULL,
      user_name TEXT NOT NULL DEFAULT '', seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (chat_id, user_id)
    );
    -- One approval per kind + target (a user to approve, a version to promote) and the messages that carry its buttons.
    CREATE TABLE IF NOT EXISTS telegram_approvals (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, event TEXT NOT NULL, message JSONB NOT NULL,
      sent JSONB NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT, decided_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL, UNIQUE (kind, target)
    );
  `)],
  ["011-node-speed-tests", async (db) => db.query(`
    -- A node's own connection speed, measured by its Agent (server/speed-test.ts); the last 30 per node are kept.
    CREATE TABLE IF NOT EXISTS node_speed_tests (
      id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, kind TEXT NOT NULL,
      down_mbps REAL, up_mbps REAL, latency_ms REAL, congestion TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS node_speed_tests_node_idx ON node_speed_tests(node_id, created_at DESC);
  `)],
  ["012-node-path-stats", async (db) => db.query(`
    -- How each node's transports do per country and network (ASN) per UTC day, from app probe reports;
    -- no addresses. Rows older than 14 days are dropped (server/path-stats.ts).
    CREATE TABLE IF NOT EXISTS node_path_stats (
      node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, transport TEXT NOT NULL, country TEXT NOT NULL, asn INTEGER NOT NULL,
      day DATE NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0,
      delay_sum_ms BIGINT NOT NULL DEFAULT 0, delay_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (node_id, transport, country, asn, day)
    );
    CREATE INDEX IF NOT EXISTS node_path_stats_cohort_idx ON node_path_stats(country, asn, day);
  `)],
  ["013-node-drain", async (db) => db.query(`
    -- Automatic removal of nodes nobody can reach (server/node-health.ts): like a pause, set and cleared by the Controller.
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS drained_at TEXT;
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS drain_reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS drain_history TEXT NOT NULL DEFAULT '';
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS drain_locked INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE nodes ADD COLUMN IF NOT EXISTS auto_drain INTEGER NOT NULL DEFAULT 1;
  `)],
  ["014-rollout-control", async (db) => db.query(`
    -- Staged rollout steps by itself (server/rollout-control.ts): when the current share started, and a freeze.
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS rollout_since TIMESTAMPTZ;
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS rollout_frozen_at TIMESTAMPTZ;
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS rollout_freeze_reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS rollout_override INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE client_releases ADD COLUMN IF NOT EXISTS rollout_asked_at TIMESTAMPTZ;
    UPDATE client_releases SET rollout_since = COALESCE(published_at::timestamptz, updated_at) WHERE rollout_since IS NULL AND rollout_percent < 100;
  `)],
  ["015-qr-logins", async (db) => db.query(`
    -- Signing in a computer with the phone (server/qr-login.ts): hashes only, two minutes, used once.
    CREATE TABLE IF NOT EXISTS qr_logins (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, secret_hash TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', platform TEXT NOT NULL, device_name TEXT NOT NULL DEFAULT '',
      identity_jwk TEXT, identity_thumbprint TEXT, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, approved_by_session TEXT,
      country TEXT, created_address_hash TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS qr_logins_expiry ON qr_logins(expires_at);
    CREATE INDEX IF NOT EXISTS qr_logins_address ON qr_logins(created_address_hash, created_at);
  `)],
  ["016-openvpn-session-address", async (db) => db.query(`
    -- OpenVPN session keys ended with the client's address ("<since>:<client id>:<address>", server/traffic.ts).
    -- A client that changed networks left one row per address: keep the newest, so its traffic goes on from there.
    DELETE FROM traffic_counters WHERE ctid IN (SELECT id FROM (SELECT ctid AS id, row_number() OVER (
        PARTITION BY node_id, identity_key, substring(session_key from '^[0-9]+:[0-9]+') ORDER BY observed_at DESC) AS place
      FROM traffic_counters WHERE protocol = 'openvpn' AND session_key ~ '^[0-9]+:[0-9]+(:|$)') sessions WHERE place > 1);
    UPDATE traffic_counters SET session_key = substring(session_key from '^[0-9]+:[0-9]+')
      WHERE protocol = 'openvpn' AND session_key ~ '^[0-9]+:[0-9]+:';
  `)],
];

const client = await pool.connect();
try {
  // Two controller containers starting together must not migrate at the same time.
  await client.query("SELECT pg_advisory_lock(hashtext('veilbird:migrate'))");
  await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  const applied = new Set((await client.query("SELECT id FROM schema_migrations")).rows.map((row) => row.id));
  for (const [id, run] of migrations) {
    if (applied.has(id)) continue;
    if (id === "001-baseline") await run(client);
    else {
      await client.query("BEGIN");
      try { await run(client); } catch (error) { await client.query("ROLLBACK"); throw error; }
      await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
      await client.query("COMMIT");
      console.log(`Applied migration ${id}`);
      continue;
    }
    await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
    console.log(`Applied migration ${id}`);
  }
  // Settings that follow .env on every start: the first site, the starter regions and the owner account.
  await seed(client);
  console.log("TrackNothing PostgreSQL database ready");
} finally {
  await client.query("SELECT pg_advisory_unlock(hashtext('veilbird:migrate'))").catch(() => undefined);
  client.release();
  await pool.end();
}

async function seed(pool) {
  // The first site is the deployment's own three hostnames; more sites are added in Console → 站点.
  const host = (value) => { try { return value ? new URL(value).hostname : ""; } catch { return ""; } };
  const portalDomain = process.env.VEILBIRD_PORTAL_DOMAIN?.trim() || host(process.env.VEILBIRD_PUBLIC_ORIGIN?.trim());
  const apiDomain = process.env.VEILBIRD_API_DOMAIN?.trim() || host(process.env.VEILBIRD_API_ORIGIN?.trim());
  if (portalDomain && apiDomain) {
    await pool.query(`INSERT INTO sites (id, name, portal_domain, console_domain, api_domain, is_default, created_at, updated_at)
      SELECT 'default', 'TrackNothing', $1, $2, $3, TRUE, $4, $4 WHERE NOT EXISTS (SELECT 1 FROM sites)`,
    [portalDomain.toLowerCase(), (process.env.VEILBIRD_ADMIN_DOMAIN?.trim() || "").toLowerCase(), apiDomain.toLowerCase(), new Date().toISOString()]);
  }
  const timestamp = new Date().toISOString();
  const regions = [
    ["tokyo-jp", "Tokyo", "Japan", "JP"],
    ["singapore-sg", "Singapore", "Singapore", "SG"],
    ["frankfurt-de", "Frankfurt", "Germany", "DE"],
    ["los-angeles-us", "Los Angeles", "USA", "US"],
  ];
  for (const [id, name, country, code] of regions) {
    await pool.query(
      "INSERT INTO regions (id, name, country, code, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT (id) DO NOTHING",
      [id, name, country, code, timestamp],
    );
  }
  const email = process.env.VEILBIRD_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.VEILBIRD_ADMIN_PASSWORD;
  if (email && password) {
    const owner = await pool.query(
      `INSERT INTO users (id, email, display_name, password_hash, role, status, approved_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'owner', 'active', $5, $5, $5) ON CONFLICT (email) DO NOTHING RETURNING id`,
      [randomUUID(), email, process.env.VEILBIRD_ADMIN_NAME?.trim() || "Owner", hashPassword(password), timestamp],
    );
    // A new owner is permanent and unlimited.
    if (owner.rowCount) await pool.query(`INSERT INTO access_grants (id, user_id, source, plan_id, plan_name, starts_at, note)
      SELECT $1, $2, 'migration', p.id, COALESCE(p.name, ''), now(), 'Owner' FROM (SELECT 1) one LEFT JOIN access_plans p ON p.id = 'legacy'`, [`grant_${randomUUID()}`, owner.rows[0].id]);
  }
}
