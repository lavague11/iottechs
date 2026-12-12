import { getSessionUser } from "../../../../lib/session";
import { secretValue } from "../../../../lib/db";
import { sweepTickets } from "../../../../lib/ticket-sweep";

// The Pending clock (docs/ticketing.md §5) — the nudge at 3 days and the auto-close at 5. The boot
// scheduler runs this hourly; the route exists so an external cron can drive it, and so it can be
// triggered by hand while testing. Safe to hit repeatedly: every nudge and every closure is claimed
// in ticket_events before it happens, so a second run does nothing.
// Admin session, or a request carrying the matching CRON_KEY.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const user = await getSessionUser().catch(() => null);
  const key = secretValue("CRON_KEY");
  const provided = request.headers.get("x-cron-key") || new URL(request.url).searchParams.get("key") || "";
  const ok = user?.role === "admin" || (key && provided && provided === key);
  if (!ok) return new Response("Forbidden", { status: 403 });
  const r = await sweepTickets();
  return Response.json(r);
}
