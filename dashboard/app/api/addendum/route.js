import { cookies } from "next/headers";
import { getToolData, customerOwnsProjectAccount } from "../../../lib/db";
import { can } from "../../../lib/roles";
import { addendumBaseBlocker } from "../../../lib/esign/addendum-doc";

// Stable JSON endpoint for the job-site ADDENDUM flow — READ the add-on list and the customer's SIGN
// approval. This lives on /api/addendum instead of the per-page server actions (getToolDataAction /
// signAddendumAction) because server-action POSTs go to /project/<id> and are keyed by build-specific
// action ids. On the deploy host those intermittently return 404 — deploy skew (a page open across a
// redeploy holds a stale action id) and the CDN/LiteSpeed mishandling of server-action POSTs — which left
// the customer unable to SEE the add-on (its read 404'd → the panel rendered nothing) OR approve it
// (BUG #50). A plain API route is a fixed path the host/CDN route like any other request. The access
// control and per-role money stripping below mirror the server actions exactly; nothing is weakened.
export const runtime = "nodejs";

async function caller() {
  const jar = await cookies();
  const { parseToken, parseAccessToken } = await import("../../../lib/auth");
  const raw = jar.get("iot_session")?.value;
  if (raw) { const tok = await parseToken(raw); if (tok?.role) return tok; }
  const acc = jar.get("iot_access")?.value;                                   // PIN-scoped customer/tech grant
  if (acc) { const at = await parseAccessToken(acc); if (at?.role) return { role: at.role, accessId: at.accessId, viaPin: true }; }
  return null;
}
function ownsProject(tok, accessId) {
  if (!tok) return false;
  if (tok.viaPin) return String(tok.accessId).toUpperCase() === String(accessId).toUpperCase();
  return customerOwnsProjectAccount(accessId, { userId: tok.id, email: tok.email });
}
// Same read gate as proposal-actions.canReadProject: staff anywhere; customer/tech only their own project.
function canRead(tok, accessId) {
  if (!tok) return false;
  if (["admin", "manager", "sales"].includes(tok.role)) return true;
  if (tok.viaPin) return String(tok.accessId).toUpperCase() === String(accessId).toUpperCase();
  if (tok.role === "customer") return ownsProject(tok, accessId);
  return tok.role === "tech";
}
function listOf(accessId) {
  try { const d = JSON.parse(getToolData(accessId, "addendum")?.data || "{}"); return Array.isArray(d.addendums) ? d : { addendums: [] }; }
  catch { return { addendums: [] }; }
}
// Per-role money stripping — mirrors sanitizeToolRead("addendum"): customer/sales never see tech payout,
// tech never sees retail price/discount. Server-side, so the wire itself is clean (CLAUDE.md rule #4).
function sanitize(list, role) {
  const seePayout = can(role, "addendum.payout.view"), seeRetail = can(role, "addendum.retail.view");
  return (list || []).map((a) => {
    const out = { ...a, items: (a.items || []).map((it) => { const c = { ...it }; if (!seePayout) delete c.techPay; if (!seeRetail) delete c.price; return c; }) };
    if (!seeRetail) { delete out.discount; delete out.taxRate; }   // tax is retail money, like the discount
    return out;
  });
}

// GET /api/addendum?project=ASC0049 → { ok, addendums, signBlock } for the caller (sanitized by role).
// signBlock is why no add-on on this project can be signed right now (an unsigned contract underneath) or
// null. It rides with the list because the panel already reads this route, and the alternative was a new
// prop threaded through six call sites to carry one server fact.
export async function GET(req) {
  const tok = await caller();
  if (!tok) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const accessId = new URL(req.url).searchParams.get("project");
  if (!accessId) return Response.json({ ok: false, error: "no project" }, { status: 400 });
  if (!canRead(tok, accessId)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
  return Response.json({ ok: true, addendums: sanitize(listOf(accessId).addendums, tok.role), signBlock: addendumBaseBlocker(accessId) });
}

// POST /api/addendum is RETIRED. It typed a name into the add-on record and called that a signature:
// no document, no certificate, no audit trail, and nothing binding the name to the pages the customer
// actually read. A change order is now signed the way the contract was, on the document itself, as a
// page appended to the proposal (lib/esign/addendum-session.js). Nothing in the UI calls this; the
// GET above is still the add-on list that install-addendum.jsx reads.
//
// 410 and not a deletion, because this route exists precisely for the case where a customer has a page
// open from before a deploy (see the note at the top). Those pages posted here to sign. They get a
// reason and something to do, instead of a 404 that looks like the site is broken.
export async function POST() {
  return Response.json({
    ok: false,
    error: "Change orders are now signed on the document. Reopen the project to sign.",
  }, { status: 410 });
}
