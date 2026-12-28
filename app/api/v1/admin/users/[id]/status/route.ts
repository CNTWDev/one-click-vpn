import { NextResponse } from "next/server";
import { addAudit, dbExec, deleteSessionsForUser, findUserById, updateUserStatus, type DbUser } from "../../../../../../../server/db";
import { revokeApiSessionsForUser } from "../../../../../../../server/control-db";
import { reconcileUserAccess } from "../../../../../../../server/credential-access";
import { publicUser } from "../../../../../../../server/device-auth";
import { mailApproval } from "../../../../../../../server/approval-mail";
import { requestAdmin } from "../../../../../../../server/request-auth";
import { settleSignup } from "../../../../../../../server/telegram-actions";
import { cleanText, jsonError, readJson } from "../../../../../../../server/http";

export const runtime = "nodejs";

const statuses = new Set<DbUser["status"]>(["active", "rejected", "suspended"]);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const admin = await requestAdmin(request);
  if (!admin) return jsonError("Administrator authentication required", 403);
  const { id } = await context.params;
  const target = await findUserById(id);
  if (!target) return jsonError("User not found", 404);
  try {
    const body = await readJson(request);
    const status = cleanText(body.status, 20) as DbUser["status"];
    const reason = cleanText(body.reason, 500);
    if (!statuses.has(status)) return jsonError("Invalid user status");
    if (target.role === "owner" && status !== "active") return jsonError("The owner account cannot be disabled");
    const user = await updateUserStatus(id, status, admin.id, reason);
    if (!user) return jsonError("User not found", 404);
    if (status !== "active") {
      await Promise.all([deleteSessionsForUser(id), revokeApiSessionsForUser(id), dbExec("DELETE FROM native_sessions WHERE user_id=$1",[id])]);
    }
    const sync = await reconcileUserAccess(id);
    if (target.status === "pending") void settleSignup(id, status);
    // Approved: whether the applicant gets a mail about it, or the administrator has to tell them.
    const mailed = target.status === "pending" && status === "active" ? await mailApproval(user) : undefined;
    await addAudit({ actorUserId: admin.id, action: `user.${status}`, targetType: "user", targetId: id, metadata: reason ? { reason } : {} });
    return NextResponse.json({ user: publicUser(user), sync, mailed });
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Unable to update user");
  }
}
