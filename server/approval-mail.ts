import { accountMail, mailConfigured, sendMail } from "./mail";
import { writeOperationalLog } from "./operational-logs";
import { PRODUCT_NAME } from "../shared/brand-name";

const body = [
  "你的账号已通过审核。用注册时的邮箱和密码登录，就能下载 App 或把节点导入其他客户端。",
  "Your account is approved. Sign in with the email and password you registered with to get the app or import the servers into another client.",
  "Ваш аккаунт одобрен. Войдите с почтой и паролем, указанными при регистрации, чтобы скачать приложение или добавить серверы в другой клиент.",
];

/**
 * Tells an applicant that the account is approved, in every language: the server does not know theirs. The mail goes
 * out in the background; false when no mail is set up, so that the administrator knows to tell them.
 */
export async function mailApproval(user: { id: string; email: string }): Promise<boolean> {
  if (!(await mailConfigured())) return false;
  void accountMail(body)
    .then((text) => sendMail({ to: user.email, subject: `${PRODUCT_NAME}：账号已通过审核 · Your account is approved`, text }))
    .catch((error) => writeOperationalLog({ component: "controller", level: "warning", message: "account.approval_mail_failed", action: "account.approval_mail_failed",
      target: { type: "user", id: user.id }, fields: { error: error instanceof Error ? error.message : String(error) } }))
    .catch(() => undefined);
  return true;
}
