// What a customer request has to contain before it becomes a ticket — the pure half of phase 3
// (docs/ticketing.md §9–10). The route does the throttling and the writing; everything that can be
// decided from the payload alone is decided here, so it is testable without a database.
//
// Shared by the public form, the portal form and `POST /api/ticket`: one validator, so the browser
// and the server never disagree about what a valid request is.

// The office's own axis, separate from priority. `/report-issue`'s four stay the SERVICE-CALL axis.
export const TICKET_CATEGORIES = [
  { key: "service",    label: "Service" },
  { key: "billing",    label: "Billing" },
  { key: "account",    label: "Account" },
  { key: "scheduling", label: "Scheduling" },
  { key: "equipment",  label: "Equipment" },
  { key: "question",   label: "Question" },
  { key: "other",      label: "Other" },
];
export const ticketCategoryKey = (k) => (TICKET_CATEGORIES.some((c) => c.key === k) ? k : "other");
export const ticketCategoryLabel = (k) => TICKET_CATEGORIES.find((c) => c.key === ticketCategoryKey(k))?.label || "Other";

export const MESSAGE_MIN = 5;
export const MESSAGE_MAX = 5000;
const SUBJECT_MAX = 70;

const digits = (s) => String(s || "").replace(/\D/g, "");
export const validEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || "").trim());
export const validPhone = (s) => digits(s).length >= 10;
export const titleCase = (s) =>
  String(s || "").trim().split(/\s+/).map((w) => (w[0] ? w[0].toUpperCase() + w.slice(1).toLowerCase() : "")).join(" ");

// The subject is DERIVED, not asked for: a customer writing in should not have to title their own
// problem. First line of what they wrote, trimmed to something a list can show; the category label
// stands in when the message opens with nothing usable.
export function subjectFrom(message, category) {
  const first = String(message || "").trim().split(/\r?\n/).find((l) => l.trim()) || "";
  let s = first.trim().replace(/\s+/g, " ");
  if (s.length > SUBJECT_MAX) {
    const cut = s.slice(0, SUBJECT_MAX);
    const brk = cut.lastIndexOf(" ");
    s = (brk > 40 ? cut.slice(0, brk) : cut).replace(/[\s.,;:!-]+$/, "") + "…";
  }
  s = s.replace(/[.\s]+$/, "");
  return s.length >= 3 ? s : ticketCategoryLabel(category);
}

// One validator for every intake surface. Returns { error } or { fields } ready for the writer.
// `trap` is the honeypot: a field no human ever sees, so anything in it came from a script.
export function validateIntake(body = {}) {
  if (String(body.company || "").trim()) return { error: "Something went wrong. Please call us instead." };
  const name    = titleCase(body.name);
  const email   = String(body.email || "").trim();
  const phone   = String(body.phone || "").trim();
  const message = String(body.message || "").trim();

  if (!name) return { error: "Tell us your name so we can reach you." };
  if (email && !validEmail(email)) return { error: "Enter a valid email address." };
  if (phone && !validPhone(phone)) return { error: "Enter a valid phone number (at least 10 digits)." };
  // A reachable contact method is required: without one the ticket can never be answered, and the
  // Pending clock would eventually close a request we were never able to reply to.
  if (!validEmail(email) && !validPhone(phone)) return { error: "Add a valid email or phone so we can reach you." };
  if (message.length < MESSAGE_MIN) return { error: "Tell us what you need so we can help." };

  const category = ticketCategoryKey(body.category);
  return {
    fields: {
      name, email, phone, category,
      message: message.slice(0, MESSAGE_MAX),
      subject: subjectFrom(message, category),
      project: String(body.project || "").trim() || null,
    },
  };
}
