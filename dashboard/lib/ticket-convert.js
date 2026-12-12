// Ticket → service call (docs/ticketing.md §2, §7 of the build order). Pure: what may be converted,
// what the new call inherits, and what the ticket does afterwards. The writing half is db.js
// (`convertTicketToServiceCall`), the surfaces are the staff ticket page and the call's own page.
//
// The direction matters. A customer should not have to classify their own problem before they can
// reach us, so a request opens a TICKET; a service call is what the office CREATES from one when
// triage says there is a field fault. The ticket is the conversation, the call is the work, and the
// ticket then follows the call — it closes when the call closes, never the other way round, because
// the work outliving the conversation is normal and the reverse is not.
import { ticketStatusKey, ticketIsOpen } from "./ticket-status.js";

// The fault axis belongs to the service call and is NOT derivable from the ticket's category. A
// ticket's category says what KIND OF REQUEST came in (service · billing · scheduling …); a call's
// says WHICH FAULT (camera · dropout · nvr · other). Guessing one from the other — or worse, from the
// customer's prose — is the same mistake as inferring a service from item names. So the office picks
// it, starting from "other", and the only thing carried over automatically is what we actually know.
export const SVC_CATEGORIES = Object.freeze([
  { key: "camera", label: "Camera offline" },
  { key: "dropout", label: "Cutting out" },
  { key: "nvr", label: "Recorder / NVR" },
  { key: "other", label: "Something else" },
]);
export const DEFAULT_SVC_CATEGORY = "other";
export const svcCategoryKey = (k) => (SVC_CATEGORIES.some((c) => c.key === k) ? k : DEFAULT_SVC_CATEGORY);
export const svcCategoryLabel = (k) => SVC_CATEGORIES.find((c) => c.key === svcCategoryKey(k))?.label || "Something else";

// Ticket priority and call priority are the same three words, so this one DOES carry over.
const PRIORITIES = new Set(["urgent", "high", "medium", "low"]);
export const svcPriority = (p) => (PRIORITIES.has(String(p)) ? String(p) : "medium");

// Can this ticket become a call? → null, or a reason it cannot. A reason is shown to staff, so it
// says what to do about it.
export function convertBlocker(ticket) {
  if (!ticket) return "Ticket not found.";
  if (ticket.service_call_id) return "Already a service call.";
  if (!ticketIsOpen(ticket.status)) return `Reopen this first — a ${ticketStatusKey(ticket.status)} request isn't work.`;
  return null;
}
export const canConvert = (ticket) => !convertBlocker(ticket);

// What the call inherits. The requester's own words win over the project's record: they are what the
// person actually typed, and a project contact may be a different human in the same building.
export function svcIntakeFromTicket(ticket, project = null) {
  if (!ticket) return null;
  const pick = (...v) => v.map((x) => (x == null ? "" : String(x).trim())).find(Boolean) || null;
  return {
    // The subject is already derived from the customer's first message (§3), so it is the issue.
    issue: pick(ticket.subject, "Service call"),
    contact_name: pick(ticket.requester_name, project?.contact_name, ticket.opened_by_name),
    contact_email: pick(ticket.requester_email, project?.contact_email),
    contact_phone: pick(ticket.requester_phone, project?.contact_phone),
    customer: pick(project?.business_name, project?.customer, ticket.requester_name),
    address: pick(project?.address),
    project_access_id: ticket.access_id || null,
    priority: svcPriority(ticket.priority),
  };
}

// What the ticket's status becomes when its call reaches a closed stage. The ticket follows the call:
// work that finished answered the request; work that was called off did not.
//   completed | warranty → solved (answered)
//   canceled            → closed (withdrawn)
// Anything else → null: an open call leaves the conversation open.
export function ticketCloseForSvcStage(stage) {
  if (stage === "completed" || stage === "warranty") return { status: "solved", close_reason: "answered" };
  if (stage === "canceled") return { status: "closed", close_reason: "withdrawn" };
  return null;
}
