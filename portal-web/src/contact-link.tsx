import { useI18n } from "../../shared/i18n";
import { useSite } from "../../shared/site";

/** Writes to the administrator, next to a text that says so; nothing while the site has no contact set (Console → Sites). */
export function ContactLink({ className = "ghost small" }: { className?: string }) {
  const { t } = useI18n();
  const url = useSite()?.contactUrl;
  if (!url) return null;
  return <a className={className} href={url} {...(url.startsWith("https:") ? { target: "_blank", rel: "noreferrer" } : {})}>{t("联系管理员")}</a>;
}
