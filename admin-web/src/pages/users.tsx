import { t, useConsoleLanguage } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { accessSummary } from "./account-access";
import { UserAccessDialog } from "./user-access";
import { api } from "../api";
import { useConfirm } from "../confirm-dialog";
import { Icon } from "../icons";
import { useQueryParam } from "../router";
import { useToast } from "../toast";
import type { AdminUser, UserListCounts } from "../types";
import { BatchBar, Empty, formatBytes, InlineNotice, Menu, type MenuItem, Modal, type Notice, PageHeader, Pagination, Pill, TableToolbar, Time, useCursorPages } from "./shared";

const PAGE_SIZE = 50;
type UserPage = { users: AdminUser[]; total: number; counts: UserListCounts };

/**
 * Accounts: review, status, password reset and the access detail. The Controller filters, searches, sorts and pages
 * the list (50 at a time), so it stays quick with any number of accounts. onChanged refreshes the navigation badge.
 */
export function UsersPage({ onChanged }: { onChanged: () => void }) {
  useConsoleLanguage();
  const [loaded, setLoaded] = useState<UserPage | null>(null);
  const users = loaded?.users || [];
  const counts = loaded?.counts;
  const [filter, setFilter] = useQueryParam("filter", "all");
  const [search, setSearch] = useQueryParam("q");
  const [sort, setSort] = useQueryParam("sort", "created");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [accessUser, setAccessUser] = useState<AdminUser | null>(null);
  const [resetLink, setResetLink] = useState<{ user: AdminUser; url: string } | null>(null);
  const pages = useCursorPages(JSON.stringify([filter, search.trim(), sort]));
  const offset = Number(pages.cursor || 0);
  const visible = users;
  const selectablePending = visible.filter((user) => user.status === "pending");
  const selectedPending = selectablePending.filter((user) => selected.has(user.id));
  const confirm = useConfirm();
  const toast = useToast();
  const panel = useRef<HTMLElement>(null);
  // Bumped to load the same page again after a change.
  const [version, setVersion] = useState(0);
  const loadedOnce = loaded !== null;
  useEffect(() => {
    let current = true;
    // Filters apply on their own; typing in the search box waits for a pause.
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ filter, sort, offset: String(offset), limit: String(PAGE_SIZE) });
        if (search.trim()) params.set("q", search.trim());
        const result = await api<UserPage>(`/api/v1/admin/users?${params}`);
        if (current) setLoaded({ users: result.users || [], total: result.total || 0, counts: result.counts });
      } catch (error) {
        if (!current) return;
        setLoaded((previous) => previous || { users: [], total: 0, counts: { all: 0, pending: 0, active: 0, suspended: 0, rejected: 0, ending: 0, ended: 0 } });
        setNotice({ tone: "error", message: (error as Error).message });
      }
    }, loadedOnce ? 250 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [filter, search, sort, offset, version]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new page starts at its first row, not wherever the previous page was scrolled to.
  const firstPage = useRef(true);
  useEffect(() => {
    if (firstPage.current) { firstPage.current = false; return; }
    panel.current?.scrollIntoView({ block: "start" });
  }, [pages.page]);
  function reload() { setVersion((value) => value + 1); onChanged(); }

  async function update(user: AdminUser, status: "active" | "rejected" | "suspended") {
    let reason = "";
    if (status === "rejected") {
      const input = await confirm({
        title: t("拒绝账号申请"),
        message: t("拒绝 {0} 的原因（可留空）", [user.email]),
        confirmLabel: t("拒绝申请"),
        danger: true,
        input: { label: t("拒绝原因"), placeholder: t("可留空") },
      });
      if (input === null) return;
      reason = input;
    }
    if (status === "suspended" && !await confirm({
      title: t("停用账号"),
      message: t("确定停用 {0} 吗？登录会话将退出，全部凭据暂停连接；恢复账号不会解除单独停用或撤销的凭据。", [user.email]),
      confirmLabel: t("停用账号"),
      danger: true,
    })) return;
    setBusy(user.id); setNotice(null);
    try {
      const { mailed } = await api<{ mailed?: boolean }>(`/api/v1/admin/users/${user.id}/status`, { method: "POST", body: JSON.stringify({ status, reason }) });
      toast(status === "active" ? [t("{0} 已启用。", [user.email]), approvalNote(mailed)].join(" ").trim() : status === "rejected" ? t("已拒绝 {0} 的申请。", [user.email]) : t("{0} 已停用。", [user.email]));
      setSelected((current) => { const next = new Set(current); next.delete(user.id); return next; });
      reload();
    } catch (error) { setNotice({ tone: "error", message: (error as Error).message }); }
    finally { setBusy(""); }
  }

  /** After an approval: whether the applicant gets a mail, or has to hear it from the administrator. */
  const approvalNote = (mailed?: boolean) => mailed === undefined ? "" : mailed ? t("正在发邮件通知对方。") : t("还没有设置邮件发送，请自己告诉对方。");

  // Batch approve / reject loops over the existing per-account status endpoint.
  async function batchReview(status: "active" | "rejected") {
    const targets = selectedPending;
    if (!targets.length) return;
    let reason = "";
    if (status === "rejected") {
      const input = await confirm({ title: t("拒绝 {0} 个账号申请", [targets.length]), message: t("将拒绝：{0}。原因会对所有选中账号生效（可留空）。", [targets.map((user) => user.email).join("、")]), confirmLabel: t("批量拒绝"), danger: true, input: { label: t("拒绝原因"), placeholder: t("可留空") } });
      if (input === null) return;
      reason = input;
    } else if (!await confirm({ title: t("通过 {0} 个账号申请", [targets.length]), message: t("将启用：{0}。", [targets.map((user) => user.email).join("、")]), confirmLabel: t("批量通过") })) return;
    setBusy("batch"); setNotice(null);
    const failures: string[] = [];
    let mailed: boolean | undefined;
    for (const user of targets) {
      try { ({ mailed } = await api<{ mailed?: boolean }>(`/api/v1/admin/users/${user.id}/status`, { method: "POST", body: JSON.stringify({ status, reason }) })); }
      catch (error) { failures.push(`${user.email}：${(error as Error).message}`); }
    }
    if (failures.length) setNotice({ tone: "error", message: t("{0} 个账号处理失败：{1}", [failures.length, failures.join("；")]) });
    if (targets.length > failures.length) toast([t("已{0} {1} 个账号申请。", [status === "active" ? t("通过") : t("拒绝"), targets.length - failures.length]), approvalNote(mailed)].join(" ").trim());
    setSelected(new Set()); setBusy(""); reload();
  }

  // The administrator only hands over a one-time link; the user picks the new password themselves.
  async function createResetLink(user: AdminUser) {
    setBusy(user.id); setNotice(null);
    try {
      const result = await api<{ url: string }>(`/api/v1/admin/users/${user.id}/password-reset`, { method: "POST" });
      setResetLink({ user, url: result.url });
    } catch (error) { setNotice({ tone: "error", message: (error as Error).message }); }
    finally { setBusy(""); }
  }

  async function copyResetLink() {
    if (!resetLink) return;
    try { await navigator.clipboard.writeText(resetLink.url); toast(t("重置链接已复制。")); }
    catch { setNotice({ tone: "error", message: t("浏览器无法访问剪贴板，请手动复制链接。") }); }
  }

  const statusLabels: Record<string, string> = { active: t("已启用"), pending: t("待审核"), suspended: t("已停用"), rejected: t("已拒绝") };
  const chips = [["all", t("全部")], ["pending", t("待审核")], ["active", t("已启用")], ["suspended", t("已停用")], ["rejected", t("已拒绝")], ["ending", t("即将到期")], ["ended", t("已失效")]]
    .map(([value, label]) => ({ value, label, count: counts?.[value as keyof UserListCounts] }))
    .filter((chip) => (chip.count ?? 0) > 0 || !["ending", "ended"].includes(chip.value) || chip.value === filter);
  const allPendingSelected = selectablePending.length > 0 && selectablePending.every((user) => selected.has(user.id));
  function rowActions(user: AdminUser) {
    const items: MenuItem[] = [];
    let primary = <button className="button ghost small" onClick={() => setAccessUser(user)}>{t("访问详情")}</button>;
    if (user.status === "pending") {
      primary = <button className="button primary small" disabled={busy === user.id} onClick={() => void update(user, "active")}>{t("通过")}</button>;
      items.push({ label: t("访问详情"), onSelect: () => setAccessUser(user) }, "divider", { label: t("拒绝申请"), danger: true, disabled: busy === user.id, onSelect: () => void update(user, "rejected") });
    } else if (user.status === "suspended") {
      primary = <button className="button ghost small" disabled={busy === user.id} onClick={() => void update(user, "active")}>{t("恢复")}</button>;
      items.push({ label: t("访问详情"), onSelect: () => setAccessUser(user) });
    } else if (user.role !== "owner" && user.status === "active") {
      items.push({ label: t("重置密码链接"), disabled: busy === user.id, onSelect: () => void createResetLink(user) }, "divider", { label: t("停用账号"), danger: true, disabled: busy === user.id, onSelect: () => void update(user, "suspended") });
    }
    return <div className="row-actions">{primary}{items.length > 0 ? <Menu label={t("{0} 的更多操作", [user.email])} items={items} /> : <span className="menu-spacer" />}</div>;
  }

  return <>
    <PageHeader title={t("账号管理")} description={t("账号能否连接由权益决定：有效期和流量按全部节点合计。停用账号或撤销凭据会立即终止使用。")} actions={<button className="button ghost" onClick={() => reload()}><Icon name="refresh" size={16} />{t("刷新")}</button>} />
    <InlineNotice notice={notice} />
    {(counts?.pending ?? 0) > 0 && filter !== "pending" && <div className="inline-notice warning"><span><b>{t("{0} 个账号等待审核。", [counts!.pending])}</b> {t("可勾选后批量通过或拒绝。")}</span><button className="button ghost small" onClick={() => setFilter("pending")}>{t("查看待审核")}</button></div>}
    <section ref={panel} className="panel flush table-panel">
      <TableToolbar search={search} onSearch={setSearch} placeholder={t("搜索名称或邮箱")} chips={chips} chip={filter} onChip={setFilter} sort={sort} onSort={setSort} sortOptions={[["created", t("注册时间（最新）")], ["name", t("名称")], ["until", t("到期时间（最近）")], ["traffic", t("近 30 天流量")], ["activity", t("最近活动")]]} />
      <BatchBar count={selectedPending.length} unit={t("个待审核账号")} onClear={() => setSelected(new Set())}>
        <button className="button primary small" disabled={Boolean(busy)} onClick={() => void batchReview("active")}>{t("批量通过")}</button>
        <button className="button danger small" disabled={Boolean(busy)} onClick={() => void batchReview("rejected")}>{t("批量拒绝")}</button>
      </BatchBar>
      <div className="table-wrap"><table className="data-table cards user-table"><thead><tr><th className="check"><input type="checkbox" aria-label={t("选择全部待审核账号")} title={t("仅待审核账号可批量处理")} disabled={!selectablePending.length} checked={allPendingSelected} onChange={(event) => setSelected(event.target.checked ? new Set(selectablePending.map((user) => user.id)) : new Set())} /></th><th>{t("用户")}</th><th>{t("权益")}</th><th>{t("近 30 天流量")}</th><th>{t("状态")}</th><th>{t("注册时间")}</th><th className="align-right">{t("操作")}</th></tr></thead><tbody>{visible.map((user) => <tr key={user.id} className={selected.has(user.id) ? "selected" : ""}>
        <td className="check">{user.status === "pending" ? <input type="checkbox" aria-label={t("选择 {0}", [user.email])} checked={selected.has(user.id)} onChange={(event) => setSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(user.id); else next.delete(user.id); return next; })} /> : null}</td>
        <td className="cell-main"><div className="user-cell"><span className="avatar">{user.displayName.slice(0, 1).toUpperCase()}</span><span><b>{user.displayName}{user.role === "owner" && <em className="role-tag">{t("所有者")}</em>}</b><small>{user.email}</small></span></div></td>
        <td className="m-hide access-cell">{(() => { const summary = accessSummary(user.access); return <><b className={summary.tone === "neutral" || user.status !== "active" ? "" : `tone-text ${summary.tone}`}>{summary.title}</b><small>{summary.detail}</small></>; })()}</td>
        <td className="m-hide"><b>{formatBytes(user.accessSummary?.totalBytes)}</b><small>{t("最后活动")} <Time value={user.accessSummary?.lastActivityAt} /></small></td>
        <td className="cell-status"><Pill value={user.status} label={statusLabels[user.status]} tone={user.status === "pending" ? "warning" : undefined} />{user.rejectionReason && <small>{user.rejectionReason}</small>}</td>
        <td className="m-hide"><Time value={user.createdAt} /></td>
        <td className="align-right cell-actions">{rowActions(user)}</td>
      </tr>)}</tbody></table></div>
      {!visible.length && (loaded === null ? <div className="skeleton-block" role="status" aria-label={t("正在加载账号")}><i /><i /><i /></div> : <Empty action={search || filter !== "all" ? <button className="button ghost" onClick={() => { setSearch(""); setFilter("all"); }}>{t("清除筛选")}</button> : undefined}>{counts?.all ? t("没有符合条件的账号。") : t("还没有账号。")}</Empty>)}
      <Pagination {...pages.pagination(visible.length, loaded && offset + visible.length < loaded.total ? String(offset + visible.length) : undefined, loaded?.total)} />
    </section>
    {resetLink && <Modal title={t("重置密码链接")} description={t("发给 {0}，对方打开后自己设置新密码。24 小时内有效，只能使用一次。", [resetLink.user.email])} onClose={() => setResetLink(null)} footer={<div className="form-actions"><button className="button primary" onClick={() => void copyResetLink()}>{t("复制链接")}</button></div>}>
      <input readOnly value={resetLink.url} aria-label={t("重置密码链接")} onFocus={(event) => event.currentTarget.select()} />
    </Modal>}
    {accessUser && <UserAccessDialog user={accessUser} onClose={() => setAccessUser(null)} onChanged={() => reload()} />}
  </>;
}
