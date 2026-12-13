import { getDb } from "../../../server/db";

export const dynamic = "force-dynamic";

// Coalesce probes while a pool connection is pending, including after an HTTP timeout.
let pending: Promise<boolean> | undefined;

export async function GET() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const probe = { text: "SELECT 1 FROM schema_migrations LIMIT 1", query_timeout: 2000 };
    pending ??= getDb().query(probe)
      .then(result => result.rowCount === 1, () => false)
      .finally(() => { pending = undefined; });
    const ready = await Promise.race([pending, new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), 2500);
    })]);
    if (ready) return Response.json({ status: "ready" });
  } catch {
    // Public probe: never expose configuration or driver errors.
  } finally {
    clearTimeout(timer);
  }
  return Response.json({ status: "unavailable" }, { status: 503 });
}
