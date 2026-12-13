import type { TrafficSample } from "../traffic-history";
import { needsAttention, serving } from "../fleet-health";
import { t, useConsoleLanguage } from "../i18n";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Icon } from "../icons";
import { href } from "../router";
import type { AdminUser, NodeRecord, OverviewStats } from "../types";
import { Empty, formatBytes, formatRate, PageHeader, Pill, StateDot, Time } from "./shared";


/** pendingUsers is the newest few; pendingCount counts them all. */
export function OverviewPage({ traffic, pendingUsers: pending, pendingCount, activeUsers, nodes, onRefresh }: {
  traffic: TrafficSample[]; pendingUsers: AdminUser[]; pendingCount: number; activeUsers: number; nodes: NodeRecord[]; onRefresh: () => Promise<void>;
}) {
  useConsoleLanguage();
  const attention = nodes.filter(needsAttention);
  const online = nodes.filter(node => node.status === "online").length;
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const loadStats = (fresh = false) => api<OverviewStats>(`/api/v1/admin/overview-stats${fresh ? "?fresh=1" : ""}`).then(setStats).catch(() => undefined);
  useEffect(() => { void loadStats(); }, []);
  // Month totals and live speed come from the node list (Agent 2.11+); older agents simply do not count.
  const tracked = nodes.filter((node) => node.monthlyTraffic);
  const monthTx = tracked.reduce((sum, node) => sum + node.monthlyTraffic!.txBytes, 0);
  const monthRx = tracked.reduce((sum, node) => sum + node.monthlyTraffic!.rxBytes, 0);
  const latest = traffic.at(-1);
  const byTraffic = [...nodes].sort((left, right) => (right.monthlyTraffic?.txBytes ?? -1) - (left.monthlyTraffic?.txBytes ?? -1)).slice(0, 8);
  const topTx = byTraffic[0]?.monthlyTraffic?.txBytes || 0;
  const expiring = stats?.expiring ?? [];
  const nearQuota = stats?.nearQuota ?? [];
  const todo = Math.max(pendingCount, pending.length) + attention.length + expiring.length + nearQuota.length;
  return <>
    <PageHeader title={t("运维总览")} actions={<button className="button ghost" onClick={() => { void onRefresh(); void loadStats(true); }}><Icon name="refresh" size={16} />{t("刷新")}</button>} />
    <section className="metric-grid">
      <a href={href("nodes", { filter: attention.length ? "attention" : "online" })} ><small>{t("心跳在线")}</small><b>{online}<em> / {nodes.length}</em></b><small>{t("有健康服务且未暂停或摘除：{0}", [nodes.filter(serving).length])}</small><span className={attention.length ? "danger" : ""}>{attention.length ? t("{0} 个需关注 →", [attention.length]) : t("查看节点 →")}</span></a>
      <a href={href("users", { filter: "active" })}><small>{t("当前在线")}</small><b>{stats ? stats.online.users : "—"}</b><span>{stats ? t("{0} 台设备 · 共 {1} 个账号", [stats.online.devices, activeUsers]) : t("共 {0} 个账号", [activeUsers])}</span></a>
      <a href={href("nodes", { sort: "traffic" })} title={t("公网网卡出站流量，按 UTC 自然月累计")}><small>{t("本月流量")}</small><b>{tracked.length ? formatBytes(monthTx) : "—"}</b><span>{t("入 {0}", [formatBytes(monthRx)])}{stats?.lastMonth ? ` · ${t("上月 {0}", [formatBytes(stats.lastMonth.txBytes)])}` : ""}</span></a>
      <a href={href("nodes", { sort: "rate" })}><small>{t("当前速率")}</small><b>{latest ? formatRate(latest.tx) : "—"}</b><span>{t("入 {0} · {1} 个节点", [formatRate(latest?.rx), latest?.count ?? 0])}</span></a>
    </section>
    {traffic.length >= 2 && <TrafficTrend samples={traffic} />}
    <div className="two-column">
      <section className="panel">
        <div className="panel-head"><h2>{t("需要处理")}</h2>{todo > 0 && <span className="count-badge">{todo}</span>}</div>
        {!todo ? <Empty>{t("当前没有待处理事项。")}</Empty> : <div className="attention-list">
          {pending.slice(0, 5).map((user) => <a key={user.id} href={href("users", { filter: "pending", q: user.email })}><span className="attention-icon warning"><Icon name="user" size={16} /></span><span><b>{t("{0} · 等待账号审核", [user.displayName])}</b><small>{user.email} · <Time value={user.createdAt} /></small></span><em>{t("审核 →")}</em></a>)}
          {attention.slice(0, 6).map((node) => <a key={node.id} href={href("nodes", { focus: node.id })}><span className={`attention-icon ${node.status === "provisioning" ? "progress" : "danger"}`}><Icon name="nodes" size={16} /></span><span><b>{node.name}</b><small>{node.ip} · {node.last_seen}</small></span>{node.drained_at ? <Pill value="drained" tone="danger" label={t("已摘除")} /> : <Pill value={node.status === "online" ? "attention" : node.status} />}<em>{t("诊断 →")}</em></a>)}
          {expiring.slice(0, 5).map((account) => <a key={`e-${account.userId}`} href={href("users", { q: account.email })}><span className="attention-icon warning"><Icon name="plans" size={16} /></span><span><b>{t("{0} · 即将到期", [account.displayName])}</b><small>{account.email} · <Time value={account.expiresAt} /></small></span><em>{t("续期 →")}</em></a>)}
          {nearQuota.slice(0, 5).map((account) => <a key={`q-${account.userId}`} href={href("users", { q: account.email })}><span className="attention-icon warning"><Icon name="plans" size={16} /></span><span><b>{t("{0} · 流量已用 {1}%", [account.displayName, Math.floor(account.usedBytes / account.quotaBytes * 100)])}</b><small>{account.email} · {formatBytes(account.usedBytes)} / {formatBytes(account.quotaBytes)}</small></span><em>{t("调整 →")}</em></a>)}
        </div>}
      </section>
      <section className="panel">
        <div className="panel-head"><h2>{t("节点本月流量")}</h2><a className="text-button" href={href("nodes", { sort: "traffic" })}>{t("全部节点 →")}</a></div>
        {nodes.length ? <div className="compact-list traffic-rank">{byTraffic.map((node) => <a key={node.id} href={href("nodes", { focus: node.id })}><StateDot value={node.status} /><b>{node.name}</b><em>{node.monthlyTraffic ? formatBytes(node.monthlyTraffic.txBytes) : "—"}</em><i className="rank-bar"><b style={{ width: `${topTx && node.monthlyTraffic ? Math.max(2, node.monthlyTraffic.txBytes / topTx * 100) : 0}%` }} /></i></a>)}</div> : <Empty action={<a className="button primary" href={href("nodes")}>{t("添加节点")}</a>}>{t("尚未部署节点。")}</Empty>}
      </section>
    </div>
  </>;
}

function TrafficTrend({ samples }: { samples: TrafficSample[] }) {
  const { tx, rx } = samples[samples.length - 1];
  const first = samples[0].at, last = samples[samples.length - 1].at;
  const peak = Math.max(1, ...samples.map(s => Math.max(s.tx, s.rx)));
  const points = (key: "tx" | "rx") => samples.map(s =>
    `${(s.at - first) * 800 / (last - first)},${92 - 86 * s[key] / peak}`
  ).join(" ");
  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour12: false });
  return <section className="panel rate-trend">
    <div className="panel-head">
      <h2>{t("速率趋势")}</h2>
      <div><span>{t("出站 {0}", [formatRate(tx)])}</span><span>{t("入站 {0}", [formatRate(rx)])}</span></div>
    </div>
    <svg viewBox="0 0 800 96" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 6H800 M0 49H800 M0 92H800" stroke="var(--border)" />
      <polyline points={points("tx")} stroke="var(--accent)" />
      <polyline points={points("rx")} stroke="var(--warning)" />
    </svg>
    <footer><time>{time(first)}</time><time>{time(last)}</time></footer>
  </section>;
}
