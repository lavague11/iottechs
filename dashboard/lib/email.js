// Outbound email — transactional customer notifications.
//
// Transport is Resend's REST API (no SDK/dependency — just fetch), chosen for a near-zero
// setup and generous free tier. The whole module is a SAFE NO-OP until RESEND_API_KEY is set:
// with no key it logs and returns {skipped:true}, so local dev and the initial deploy keep
// working with nothing to configure. Nothing here ever throws into a caller — email is a
// side effect, never a blocker for the action that triggered it.
//
// Env:
//   RESEND_API_KEY   secret — enables real sending. Unset = no-op.
//   EMAIL_FROM       "IOT TECHS <notify@yourdomain.com>" (default uses Resend's shared sender).
//   APP_URL          absolute base for links in emails, e.g. https://yourdomain.com

import { secretValue } from "./db.js";
import { makeApptToken } from "./auth.js";
import { reminderCopy, techRow } from "./appt-reminder-model.js";
import { SUPPORT_PHONE, SUPPORT_TEL } from "./nap.js";
import { addendumTotals, fmtPlanDate } from "./proposal.js";

const ENDPOINT = "https://api.resend.com/emails";

// Read config through the vault (app_secrets, Development ▸ API Keys) first, then env — same as
// the other integrations (tracking / sms). Putting RESEND_API_KEY in the vault now enables email.
function resendKey() {
  return secretValue("RESEND_API_KEY");
}

export function emailEnabled() {
  // Hard kill-switch for demo seeds and test runs: EMAIL_DISABLED=1 (set in the demo .env) or the
  // test runner force email OFF regardless of whether a Resend key is present in the vault/env.
  if (process.env.EMAIL_DISABLED === "1" || process.env.NODE_ENV === "test") return false;
  return !!resendKey();
}

// Sender. Defaults to the IOT TECHS sending subdomain (send.iot-techs.com) so email works the moment
// that domain verifies in Resend — no vault step needed. A vault EMAIL_FROM still overrides if set.
// NOTE: Resend rejects a domain until it shows "Verified"; before then, sends fail (see Resend → Logs).
function fromAddress() {
  return secretValue("EMAIL_FROM") || "IOT TECHS <notify@send.iot-techs.com>";
}

function fromEmailOnly() {
  const f = fromAddress();
  const m = f.match(/<([^>]+)>/);
  return (m ? m[1] : f).trim();
}

function appUrl() {
  // Fall back to the live domain so email links (project №, confirm, reschedule, open project)
  // never render dead or as plain text when the APP_URL vault value is momentarily unset.
  return (secretValue("APP_URL") || "https://iot-techs.com").replace(/\/+$/, "");
}

// Low-level send. Returns {ok,id} | {skipped,...} | {ok:false,error}. Never throws.
// `bcc` (string | string[]) blind-copies the office on customer mail; `attachments` is Resend's
// [{ filename, content:<base64>, content_type }]. When email is OFF (local/demo/test) the send is a
// no-op that logs — and echoes the recipients + attachment names so a flow can be verified on localhost.
export async function sendEmail({ to, subject, html, text, replyTo, attachments, bcc }) {
  const recipient = String(to || "").trim();
  if (!recipient || !recipient.includes("@")) return { ok: false, error: "no-recipient" };
  const bccList = [...new Set((Array.isArray(bcc) ? bcc : bcc ? [bcc] : [])
    .map((e) => String(e || "").trim()).filter((e) => e.includes("@") && e.toLowerCase() !== recipient.toLowerCase()))];
  const attNames = (attachments || []).map((a) => a?.filename).filter(Boolean);
  if (!emailEnabled()) {
    console.log(`[email:skipped] no send — "${subject}" → ${recipient}${bccList.length ? ` · bcc ${bccList.join(", ")}` : ""}${attNames.length ? ` · 📎 ${attNames.join(", ")}` : ""}`);
    return { skipped: true, to: recipient, bcc: bccList, subject, attachments: attNames };
  }
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: [recipient],
        subject: String(subject || "").trim() || "Update from IOT TECHS",
        html,
        text: text || undefined,
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(bccList.length ? { bcc: bccList } : {}),
        ...(attachments?.length ? { attachments } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(`[email:error] ${res.status} sending to ${recipient}: ${body.slice(0, 300)}`);
      return { ok: false, error: `http_${res.status}` };
    }
    const data = await res.json().catch(() => ({}));
    return { ok: true, id: data?.id || null };
  } catch (e) {
    console.error(`[email:error] ${e?.message || e}`);
    return { ok: false, error: "network" };
  }
}

// ---- Branded template -------------------------------------------------------
// Email clients render dark backgrounds unreliably, so the shell is light with IOT's gold
// accent — table-based, all styles inline, no external assets (max deliverability).
function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

export function renderEmail({ heading, intro, lines = [], ctaLabel, ctaUrl, footNote }) {
  const bodyLines = lines.filter(Boolean).map(
    (l) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#2a2f3a;">${esc(l)}</p>`
  ).join("");
  const cta = ctaLabel && ctaUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 8px;">
         <tr><td style="border-radius:8px;background:#0B0F1A;">
           <a href="${esc(ctaUrl)}" style="display:inline-block;padding:13px 28px;font-size:15px;font-weight:600;color:#C9A96E;text-decoration:none;border-radius:8px;">${esc(ctaLabel)}</a>
         </td></tr>
       </table>`
    : "";
  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f5f7;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 12px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e6e8ec;">
          <tr><td style="background:#0B0F1A;padding:20px 28px;">
            <span style="font-size:16px;font-weight:700;letter-spacing:.14em;color:#C9A96E;"><a href="https://iot-techs.com/go" style="color:inherit;text-decoration:none;">IOT&nbsp;TECHS</a></span>
          </td></tr>
          <tr><td style="padding:28px 28px 24px;">
            <h1 style="margin:0 0 14px;font-size:20px;line-height:1.3;color:#0B0F1A;">${esc(heading)}</h1>
            ${intro ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#2a2f3a;">${esc(intro)}</p>` : ""}
            ${bodyLines}
            ${cta}
            ${footNote ? `<p style="margin:20px 0 0;font-size:13px;line-height:1.5;color:#8a909c;">${esc(footNote)}</p>` : ""}
          </td></tr>
          <tr><td style="padding:16px 28px;background:#fafbfc;border-top:1px solid #eef0f3;">
            <p style="margin:0;font-size:12px;color:#9aa0ac;">IOT TECHS · Make tomorrow safer today.</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body></html>`;
}

// A link for an email: an app-relative path becomes absolute against APP_URL, an absolute URL is
// left alone. Exported because senders that live in their own module (lib/ticket-emails.js) build
// their own CTA and must not re-derive the base.
export function absoluteUrl(path) {
  const p = String(path || "");
  if (!p) return null;
  return /^https?:\/\//i.test(p) ? p : `${appUrl()}${p.startsWith("/") ? "" : "/"}${p}`;
}

function plainText({ heading, intro, lines = [], ctaLabel, ctaUrl }) {
  return [heading, "", intro, ...lines, ctaUrl ? `\n${ctaLabel}: ${ctaUrl}` : ""]
    .filter((s) => s !== undefined && s !== null)
    .join("\n");
}

// Same renderer, for a sender in its own module: every email keeps one plain-text alternative.
export const renderEmailText = plainText;

// ---- Customer-facing helper -------------------------------------------------
// Resolve the project's customer contact and send. Import getJobByAccessId lazily so this
// module stays usable from the edge and doesn't pull the sync DB into unrelated bundles.
async function customerContact(accessId) {
  const { getJobByAccessId } = await import("./db.js");
  const p = getJobByAccessId(accessId);
  if (!p) return null;
  return {
    email: p.contact_email || null,
    name: p.contact_name || p.customer || "there",
    project: p,
  };
}

// `open` deep-links the CTA straight to a tool (e.g. "proposal" → opens the proposal document); `sign`
// additionally auto-opens the proposal signer on that option on arrival. The project page consumes
// ?open=/?sign= on first load then strips them, so the link never sticks on refresh.
function projectLink(accessId, open, sign) {
  const base = appUrl();
  if (!base) return null;
  const qs = new URLSearchParams();
  if (open) qs.set("open", String(open));
  if (sign != null && sign !== "") qs.set("sign", String(sign));
  const q = qs.toString();
  return `${base}/project/${accessId}${q ? `?${q}` : ""}`;
}

// ---- Office copies + PDF attachments ----------------------------------------
// Every customer email is blind-copied to the office: the configured admin (ADMIN_NOTIFY_EMAIL, else
// the active admin accounts) plus Maya. Document emails also carry the live PDF, generated at SEND time
// so a scheduled email always attaches the current version. Demo/test projects never send.
const MAYA_EMAIL = "maya@iot-techs.com";

// A seeded demo/journey-test address. The standing rule for this project is that a test run can never
// reach a real inbox, and this is how a test run is recognised — so it is a predicate with a name
// rather than a regex each sender remembers to repeat.
const DEMO_ADDR = /@journey-test\.local$/i;
export const isDemoAddress = (e) => DEMO_ADDR.test(String(e || "").trim());

export function isDemoProject(p) {
  return !!p && (p.source === "journey-test" || isDemoAddress(p.contact_email));
}

async function adminNotifyRecipients() {
  try {
    const { getAdminRecipients } = await import("./db.js");
    const override = secretValue("ADMIN_NOTIFY_EMAIL");
    const list = override ? String(override).split(/[,;]/).map((s) => s.trim()) : (getAdminRecipients() || []).map((u) => u.email);
    // Never notify a demo/test address (e.g. the local demo-admin@journey-test.local).
    return [...new Set(list.filter((e) => e && e.includes("@") && !isDemoAddress(e)))];
  } catch { return []; }
}

// The BCC applied to every customer email: admin(s) + Maya, minus the customer themselves.
export async function customerCopyBcc(toEmail) {
  const admins = await adminNotifyRecipients();
  const seen = new Set(), out = [];
  for (const e of [...admins, MAYA_EMAIL]) {
    const k = String(e || "").toLowerCase().trim();
    if (!k || !k.includes("@") || k === String(toEmail || "").toLowerCase().trim() || seen.has(k)) continue;
    seen.add(k); out.push(e);
  }
  return out;
}

// The customer-facing attachment filename, e.g. "IOT TECHS Proposal - Jamie Tester - PROP-0056-v2.pdf".
// Email attachments carry the brand on purpose (the in-app downloads still use lib/doc-filename.js).
function customerLabelOf(p) { return String(p?.business_name || p?.contact_name || p?.customer || "").trim(); }
function attachmentName(kind, { customer, docNo } = {}) {
  const tail = [customer, docNo].filter(Boolean).join(" - ");
  return `IOT TECHS ${kind}${tail ? ` - ${tail}` : ""}.pdf`.replace(/\s+/g, " ").trim();
}
function proposalDocNo(row) { return `PROP-${String(row.id).padStart(4, "0")}-v${row.version || 1}`; }

// The customer-sanitized proposal PDF (no cost/payout), rendered server-side at send time for the one
// option being signed/sent. Returns a Resend attachment or null. Never throws into the caller.
async function proposalPdfAttachment(accessId, optKey) {
  try {
    const { getPublishedProposal, getJobByAccessId } = await import("./db.js");
    const row = getPublishedProposal(accessId);
    if (!row) return null;
    let payload; try { payload = JSON.parse(row.payload || "{}"); } catch { payload = {}; }
    let opt = (optKey != null && optKey !== "") ? optKey : (row.selected_option ?? payload.options?.[0]?.id);
    if (opt == null) return null;
    const { buildProposalUnsigned } = await import("./esign/proposal-source.js");
    const built = buildProposalUnsigned(accessId, opt, row, null);
    return { filename: attachmentName("Proposal", { customer: customerLabelOf(getJobByAccessId(accessId)), docNo: proposalDocNo(row) }),
      content: Buffer.from(built.bytes).toString("base64"), content_type: "application/pdf" };
  } catch (e) { console.error(`[email:proposal-pdf] ${e?.message || e}`); return null; }
}

// The payment RECEIPT PDF for the "payment received" email. Figures come from the live financial state so
// the receipt matches the balance the customer sees. Never throws into the caller.
async function receiptPdfAttachment(accessId, { amount, kind, method, paidAt } = {}) {
  try {
    if (!(Number(amount) > 0)) return null;
    const { getJobByAccessId, getProjectFinancialState } = await import("./db.js");
    const { buildReceiptPdfBytes } = await import("./receipt-pdf.js");
    const p = getJobByAccessId(accessId);
    const fin = getProjectFinancialState(accessId);
    const bytes = buildReceiptPdfBytes(
      { customerName: customerLabelOf(p), projectId: accessId },
      { amount, kind, method, paidAt, balanceAfter: fin ? +fin.balance || 0 : null, total: fin ? +fin.total || null : null },
    );
    return { filename: attachmentName("Receipt", { customer: customerLabelOf(p), docNo: accessId }),
      content: Buffer.from(bytes).toString("base64"), content_type: "application/pdf" };
  } catch (e) { console.error(`[email:receipt-pdf] ${e?.message || e}`); return null; }
}

// The add-on (change-order) PDF for the add-on approval email — customer prices only, no tech payout.
async function addendumPdfAttachment(accessId, addendumId, { newBalance } = {}) {
  try {
    const { getJobByAccessId, getToolData } = await import("./db.js");
    // Stage 2 item 2 — the change order is rendered through the PROPOSAL's renderer so the two documents
    // share one design. lib/addendum-pdf.js (the old standalone change-order layout) is kept for rollback.
    const { buildAddendumProposalPdf } = await import("./addendum-source.js");
    const { addendumLabel } = await import("./addendum-display.js");
    let add = null, addIdx = -1;
    try {
      const list = JSON.parse(getToolData(accessId, "addendum")?.data || "{}").addendums || [];
      addIdx = list.findIndex((a) => a && a.id === addendumId);
      add = addIdx >= 0 ? list[addIdx] : null;
    } catch { /* no add-on */ }
    if (!add) return null;
    const p = getJobByAccessId(accessId);
    const { bytes } = buildAddendumProposalPdf(add, { customerName: customerLabelOf(p), projectId: accessId, project: p });
    // The A-number is part of the name (B4): without it a second change order on the same project
    // arrives with a filename identical to the first, and the customer's download folder silently
    // renames or overwrites it. It also matches the "A2" they see in the portal.
    return { filename: attachmentName("Change Order", { customer: customerLabelOf(p), docNo: `${accessId} - ${addendumLabel(addIdx)}` }),
      content: Buffer.from(bytes).toString("base64"), content_type: "application/pdf" };
  } catch (e) { console.error(`[email:addendum-pdf] ${e?.message || e}`); return null; }
}

// The INVOICE PDF for the customer invoice email — rendered server-side from the published proposal +
// the live financial state, with the due date stamped. Null when there's nothing to bill.
async function invoicePdfAttachment(accessId, dueDate, invoiceNo) {
  try {
    const { buildInvoicePdfBytes } = await import("./invoice-model.js");
    const bytes = buildInvoicePdfBytes(accessId, { dueDate });
    if (!bytes) return null;
    const { getJobByAccessId } = await import("./db.js");
    return { filename: attachmentName("Invoice", { customer: customerLabelOf(getJobByAccessId(accessId)), docNo: invoiceNo }),
      content: Buffer.from(bytes).toString("base64"), content_type: "application/pdf" };
  } catch (e) { console.error(`[email:invoice-pdf] ${e?.message || e}`); return null; }
}

// The stored SIGNED proposal PDF (flattened + certified) for the signed-contract notification. Null if
// nothing is signed yet.
export async function signedPdfAttachment(accessId) {
  try {
    const { getPublishedProposal, getActiveProposal, getJobByAccessId } = await import("./db.js");
    const row = getPublishedProposal(accessId) || getActiveProposal(accessId);
    if (!row?.signed_doc_id) return null;
    const { getDocument } = await import("./esign/store.js");
    const d = getDocument(row.signed_doc_id);
    // A voided document stays in the audit trail but is no longer the contract. Serving it is already
    // office-only (lib/esign/serve.js); attaching it to an email would hand it to the customer as if it
    // still stood. Reached only through stale data now that voidDocument clears the pointer with it.
    if (!d?.bytes || d.voided) return null;
    return { filename: attachmentName("Signed Proposal", { customer: customerLabelOf(getJobByAccessId(accessId)), docNo: proposalDocNo(row) }),
      content: Buffer.from(d.bytes).toString("base64"), content_type: "application/pdf" };
  } catch (e) { console.error(`[email:signed-pdf] ${e?.message || e}`); return null; }
}

// Send a customer email for a project. content = {heading, intro, lines, ctaLabel, attachments?}.
// Auto-BCCs the office (admin + Maya) and skips demo/test projects. Fire-and-forget friendly.
export async function sendCustomerEmail(accessId, content) {
  const c = await customerContact(accessId);
  if (!c || !c.email) return { ok: false, error: "no-customer-email" };
  if (isDemoProject(c.project)) return { skipped: "demo-project" };
  // `content.ctaUrl` wins when a send needs to point somewhere that is not a project view — the Phone
  // Setup guide, for instance, which `?open=` has no name for (see viewFromParams in lib/customer-portal).
  const ctaUrl = content.ctaUrl
    ? (/^https?:\/\//i.test(content.ctaUrl) ? content.ctaUrl : `${appUrl()}${content.ctaUrl}`)
    : projectLink(accessId, content.open, content.sign);
  const payload = {
    heading: content.heading,
    intro: content.intro,
    lines: content.lines || [],
    ctaLabel: ctaUrl ? (content.ctaLabel || "Open Project") : null,
    ctaUrl,
    footNote: content.footNote || "Reply to this email if you have any questions.",
  };
  return sendEmail({
    to: c.email,
    subject: content.subject || content.heading,
    html: renderEmail(payload),
    text: plainText(payload),
    bcc: await customerCopyBcc(c.email),
    attachments: content.attachments,
  });
}

// Password-reset link — emailed ONLY to the account holder (never BCC'd to the office). Mints a signed,
// single-use, 30-minute token (lib/auth) bound to the account's current password fingerprint, and links to
// /reset?t=…. No-op (and never throws) when email is off / there's no address / it's a demo account.
export async function emailPasswordReset({ userId, email, name } = {}) {
  if (!emailEnabled()) return { skipped: "email-disabled" };
  const to = String(email || "").trim();
  if (!to.includes("@")) return { skipped: "no-email" };
  if (/@journey-test\.local$/i.test(to)) return { skipped: "demo-project" };
  try {
    const { passwordResetFingerprint } = await import("./db.js");
    const { makePasswordResetToken } = await import("./auth.js");
    const token = await makePasswordResetToken(userId, passwordResetFingerprint(userId));
    const ctaUrl = `${appUrl()}/reset?t=${encodeURIComponent(token)}`;
    const first = String(name || "there").trim().split(/\s+/)[0] || "there";
    const payload = {
      heading: "Reset your password",
      intro: `Hi ${first} — we received a request to reset your IOT TECHS password.`,
      lines: [
        "Tap below to set a new password. This link expires in 30 minutes and can be used once.",
        "If you didn't request this, you can safely ignore this email — your password won't change.",
      ],
      ctaLabel: "Set a New Password", ctaUrl,
      footNote: "For your security this link is single-use and time-limited. Never share it.",
    };
    return await sendEmail({ to, subject: "Reset your IOT TECHS password", html: renderEmail(payload), text: plainText(payload) });
  } catch (e) { console.error(`[email:pwreset] ${e?.message || e}`); return { ok: false, error: "exception" }; }
}

// ---- Stage 5: once, and only once -----------------------------------------------------------------
// docs/customer-flow-v2.md Stage 5 opens with one rule for every customer email in it: fire on the EVENT,
// never on a stage drag, and dedupe through a persisted per-project, per-email flag so it can never send
// twice. `onceForProject` is that rule, in one place, so no individual sender can forget it.
//
// The claim is taken BEFORE the send and only given back when the send genuinely FAILED. A skip is not a
// failure — an email suppressed because the project is a demo, or because email is switched off, has had
// its one chance and must not fire later when the switch flips, or every live project would receive its
// whole backlog the moment a key is configured.
export async function onceForProject(accessId, key, send) {
  const { claimCustomerEmail, releaseCustomerEmail, noteCustomerEmail } = await import("./db.js");
  if (!claimCustomerEmail(accessId, key)) return { skipped: "already-sent", key };
  let r;
  try { r = await send(); }
  catch (e) {
    releaseCustomerEmail(accessId, key);
    console.error(`[email:once:${key}] ${e?.message || e}`);
    return { ok: false, error: "exception", key };
  }
  const ok = !!(r && (r.ok || r.id));
  const skipped = !!(r && r.skipped);
  if (!ok && !skipped) { releaseCustomerEmail(accessId, key); return { ...(r || {}), key, retryable: true }; }
  noteCustomerEmail(accessId, key, ok ? "sent" : (r.skipped === true ? "not-configured" : String(r.skipped || "skipped")));
  return { ...(r || {}), key };
}

// ---- Event copy -------------------------------------------------------------
// Customer-facing stages only — internal churn (qc, install scheduling, payout) never emails
// the customer. Keyed by the master stage key from lib/spec.js.
export const STAGE_EMAIL = {
  // Stage 5 item 2 merged these two into emailProposalReadyToSign: a customer whose survey and proposal
  // landed together used to get two emails about one moment. They are kept here, unused by the stage
  // sender below (which no longer fires for either key), so the copy is not lost if the merge is undone.
  _site_survey_retired: {
    subject: "Your site survey is ready to review",
    heading: "Your site survey is ready",
    intro: "We’ve completed the walkthrough of your property.",
    lines: ["Take a look at the proposed camera placements and let us know they look right — one click to approve."],
    ctaLabel: "Review Survey",
    open: "survey",
  },
  _proposal_retired: {
    subject: "Your proposal is ready",
    heading: "Your proposal is ready to review",
    intro: "We’ve put together your system and pricing.",
    lines: ["Review the equipment and total, then approve when you’re ready to move forward."],
    ctaLabel: "Review Proposal",
    open: "proposal",
  },
  approval_deposit: {
    subject: "Approve & secure your install date",
    heading: "One step to lock in your install",
    intro: "Your proposal is approved — the last step is signing and your deposit.",
    lines: ["Sign your agreement and submit the deposit to reserve your installation slot."],
    ctaLabel: "Sign & Pay Deposit",
    open: "deposit",
  },
  payment: {
    subject: "Final balance is ready",
    heading: "Your install is complete — final balance",
    intro: "The work is done and your system is live.",
    lines: ["Your final balance is ready to settle whenever you are."],
    ctaLabel: "View Balance",
    open: "payment",
  },
  completion: {
    subject: "You’re all set — welcome to IOT TECHS",
    heading: "Everything’s wrapped up",
    intro: "Your project is complete.",
    lines: ["Your completion certificate and full record are available any time on your project page."],
    ctaLabel: "View Project",
  },
};

// Fire an email for a stage advance if that stage is customer-facing. No-op otherwise.
// Safe to call unconditionally after a stage move; never throws.
export async function emailStageAdvance(accessId, stageKey) {
  try {
    const copy = STAGE_EMAIL[stageKey];
    if (!copy) return { ok: false, error: "not-customer-facing" };
    return await sendCustomerEmail(accessId, copy);
  } catch (e) {
    console.error(`[email:stage] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// ---- Stage 5 items 2, 7 and 10 --------------------------------------------------------------------

// Item 2 — ONE email where there were two. The survey being ready and the proposal being ready to sign
// were separate sends (STAGE_EMAIL.site_survey and .proposal), which meant a customer whose survey and
// proposal landed together got two mails about one moment. This replaces both, and prints the ACTUAL
// price-lock date from priceLockWindow rather than a vague "soon" or a hard-coded seven days.
export async function emailProposalReadyToSign(accessId) {
  return onceForProject(accessId, "ready_to_sign", async () => {
    const { getPublishedProposal, getJobByAccessId } = await import("./db.js");
    const { priceLockWindow } = await import("./proposal.js");
    const row = getPublishedProposal(accessId);
    if (!row) return { skipped: "no-proposal" };
    const project = getJobByAccessId(accessId);
    const win = priceLockWindow(row, project, {});
    const until = win.validUntil ? fmtPlanDate(win.validUntil.slice(0, 10)) : null;
    const { getToolData } = await import("./db.js");
    const hasSurvey = (() => { try { return !!getToolData(accessId, "survey2")?.data; } catch { return false; } })();
    const att = await proposalPdfAttachment(accessId, row.selected_option);
    return sendCustomerEmail(accessId, {
      subject: "Your proposal is ready to sign",
      heading: "Your system is designed — here's your proposal",
      intro: hasSurvey
        ? "We've finished the walkthrough of your property and put together your system and pricing."
        : "We've put together your system and pricing.",
      lines: [
        "Everything we plan to install is in the proposal, with the placements we surveyed.",
        until ? `This pricing is held until ${until}.` : null,
        "Review it and sign whenever you're ready — it takes a minute.",
      ].filter(Boolean),
      ctaLabel: "Review & sign", open: "proposal", sign: row.selected_option ?? "",
      attachments: att ? [att] : undefined,
    });
  });
}

// Item 7 — install booked: the date and the time, and nothing else. The full invite (with the .ics and
// the team) still goes out through sendAppointmentEmails; this is the plain confirmation the spec asks
// for. Keyed by the event so a rebooking is a different email, not a suppressed one.
export async function emailInstallBooked(accessId, event = {}) {
  const when = appointmentWhen(event);
  if (!when) return { skipped: "no-event" };
  return onceForProject(accessId, `install_booked:${event.date || ""}:${event.time || ""}`, async () => {
    return sendCustomerEmail(accessId, {
      subject: "Your installation is booked",
      heading: "Your installation is booked",
      intro: when,
      lines: [],
      ctaLabel: "View project",
    });
  });
}

// Item 10 — paid in full: ONE email carrying the receipt and the completion report, with the review ask
// built into it. This replaces the standalone review-request email, which asked the same thing twice.
export async function emailPaidInFull(accessId, payment = {}) {
  return onceForProject(accessId, "paid_in_full", async () => {
    const { getProjectFinancialState, getJobByAccessId } = await import("./db.js");
    const fin = getProjectFinancialState(accessId);
    if (!fin || fin.financialState !== "collected") return { skipped: "balance-due" };
    const project = getJobByAccessId(accessId);
    const first = String(project?.contact_name || project?.customer || "there").trim().split(/\s+/)[0];
    const attachments = [];
    const rcpt = await receiptPdfAttachment(accessId, payment);
    if (rcpt) attachments.push(rcpt);
    const reviewUrl = secretValue("REVIEW_URL") || "https://maps.google.com/?cid=15380872044622826314";
    return sendCustomerEmail(accessId, {
      subject: "Paid in full — thank you",
      heading: `Thank you, ${first}!`,
      intro: "Your balance is settled and your project is complete. Your receipt is attached.",
      lines: [
        "Your completion certificate and the full record of the work are on your project page any time.",
        "If everything went well, a quick review would mean the world to us — it's the #1 way other local businesses find a team they can trust.",
      ],
      ctaLabel: "Leave us a review",
      ctaUrl: reviewUrl,                       // absolute — the review page, not a project view
      attachments: attachments.length ? attachments : undefined,
      footNote: "Not happy with something? Just reply to this email and we'll make it right — no review needed.",
    });
  });
}

// ---- Hiring / candidate-facing emails --------------------------------------
// Automated messages a candidate receives as they move through the hiring flow (Apply → Assessment →
// Review → Phone screen → In-person). Email-only, fired automatically on stage entry. EDIT THE COPY
// HERE — one place, each template is {subject, heading, intro, lines[], cta?{label,path}}. `{first}` is
// replaced with the candidate's first name. A key with no template simply doesn't send (internal-only
// stages stay silent). Safe no-op until RESEND_API_KEY is set; never fires for demo/test applications.
const HIRING_EMAIL = {
  applied: {
    subject: "We got your application — here's your next step",
    heading: "Thanks for applying, {first}.",
    intro: "Your application to IOT TECHS is in. The next step is a short assessment — it takes about 25 minutes and you can do it right now from your application page.",
    lines: ["Finish the assessment and our team reviews everything together."],
    cta: { label: "Open my application", path: "/application/" },
  },
  assessment_review: {
    subject: "Assessment received — what happens next",
    heading: "Got it, {first} — thank you.",
    intro: "We've received your assessment. Ahmed reviews each candidate personally, so you'll hear back from us within 3–5 business days.",
    lines: ["No action needed right now — we'll reach out with the next step.", "You can check your status any time from your application page."],
    cta: { label: "Check my status", path: "/application/" },
  },
  phone: {
    subject: "You're moving forward — let's set up a quick call",
    heading: "Good news, {first}.",
    intro: "We'd like to move you forward to a short phone screen (about 15 minutes). We'll be in touch to find a time that works.",
    lines: ["If you have a preferred window, just reply to this email and let us know."],
    cta: { label: "View my application", path: "/application/" },
  },
  in_person: {
    subject: "Interview invitation — IOT TECHS",
    heading: "Let's meet, {first}.",
    intro: "You've passed the phone screen — we'd like to invite you to an in-person interview. We'll follow up shortly with the details and timing.",
    lines: ["Bring any certifications or questions you have for us."],
    cta: { label: "View my application", path: "/application/" },
  },
  declined: {
    subject: "Update on your IOT TECHS application",
    heading: "Thank you for your interest, {first}.",
    intro: "After careful review, we won't be moving forward with your application at this time. This was a genuinely tough decision and it isn't a reflection of your abilities.",
    lines: ["We'd welcome you to apply again for future openings. Thank you for the time you put in."],
  },
  hired: {
    subject: "Welcome to the IOT TECHS team!",
    heading: "Welcome aboard, {first}!",
    intro: "We're excited to have you join IOT TECHS. Our office will reach out with your onboarding steps, paperwork, and your start details.",
    lines: ["Keep an eye on your inbox — your next steps are on the way."],
    cta: { label: "Open my portal", path: "/application/" },
  },
};
// Which P1 pipeline status, on entry, sends which template (the advance path uses this).
const HIRING_STATUS_EMAIL = { phone: "phone", in_person: "in_person", declined: "declined", documents_pending: "hired" };

// Send one candidate-facing hiring email. `app` is an application row ({ app_id, name, email }). Never
// throws; silently no-ops when email is off, the address is missing, or it's a demo/test application.
export async function emailHiringStage(app, key) {
  try {
    const tpl = HIRING_EMAIL[key];
    if (!tpl || !app) return { ok: false, error: "no-template" };
    const to = String(app.email || "").trim();
    if (!to.includes("@")) return { ok: false, error: "no-email" };
    if (/@journey-test\.local$/i.test(to) || app.source === "journey-test") return { ok: false, error: "demo" };
    const first = String(app.name || "").trim().split(/\s+/)[0] || "there";
    const fill = (s) => String(s || "").replace(/\{first\}/g, first);
    const base = appUrl();
    const ctaUrl = tpl.cta && base ? `${base}${tpl.cta.path}${encodeURIComponent(app.app_id)}` : null;
    const payload = {
      heading: fill(tpl.heading),
      intro: fill(tpl.intro),
      lines: (tpl.lines || []).map(fill),
      ctaLabel: ctaUrl ? tpl.cta.label : null,
      ctaUrl,
      footNote: "You're receiving this because you applied to IOT TECHS.",
    };
    const html = renderEmail(payload);
    const text = plainText(payload);
    return await sendEmail({ to, subject: fill(tpl.subject), html, text });
  } catch (e) { console.error(`[email:hiring] ${e?.message || e}`); return { ok: false, error: "exception" }; }
}

// Fire the right template for a pipeline STATUS transition (used by the advance / stage-move actions).
// Returns quietly when the status has no candidate-facing message.
export async function emailHiringForStatus(app, status) {
  const key = HIRING_STATUS_EMAIL[status];
  if (!key) return { ok: false, error: "not-candidate-facing" };
  return emailHiringStage(app, key);
}

// Email the office (admin/manager) about a customer action — e.g. an appointment confirmation or a
// reschedule/cancel request. Best-effort; never throws. Uses the branded template.
export async function sendOfficeEmail({ subject, heading, intro = "", lines = [], accessId, ctaUrl: ctaPath = null, ctaLabel = null, footNote = null } = {}) {
  try {
    const { getUserEmailsByRoles } = await import("./db.js");
    // Every other list in this module drops demo addresses; this one read the users table raw, so a
    // seeded demo-admin@journey-test.local received every office send — and on a configured host that
    // is a hard bounce against our own sending domain on every ticket, appointment and reschedule.
    const recips = getUserEmailsByRoles(["admin", "manager"])
      .filter((u) => u.email && u.email.includes("@") && !isDemoAddress(u.email));
    if (!recips.length) return { ok: false, error: "no-office" };
    // `ctaUrl` is for office mail about something that is not a project — a ticket, for instance,
    // which may have no project at all. A project still gets its own link for free.
    const ctaUrl = ctaPath ? absoluteUrl(ctaPath) : (accessId ? projectLink(accessId) : null);
    const payload = { heading, intro, lines: (lines || []).filter(Boolean), ctaLabel: ctaUrl ? (ctaLabel || "Open Project") : null, ctaUrl, footNote: footNote || "You're receiving this as an IOT TECHS admin/manager." };
    const html = renderEmail(payload);
    const text = plainText(payload);
    let sent = 0, i = 0;
    const seen = new Set();
    for (const u of recips) {
      const e = u.email.toLowerCase();
      if (seen.has(e)) continue; seen.add(e);
      if (i++ > 0) await new Promise((res) => setTimeout(res, 600));  // Resend rate limit
      const r = await sendEmail({ to: u.email, subject, html, text });
      if (r?.ok || r?.skipped) sent++;
    }
    return { ok: true, sent };
  } catch (e) { console.error(`[email:office] ${e?.message || e}`); return { ok: false, error: "exception" }; }
}

// Payment received — a confirmation that the customer's payment was recorded toward their balance.
// Fired only when money is actually IN HAND (a staff entry, or a staff-confirmed customer submission),
// never on an unconfirmed customer submission. Amount + kind/method/date; the live balance stays on the
// portal (we don't recompute it here to avoid drifting from the payment page's math). Never throws.
const PAY_KIND_LABEL = { deposit: "deposit", final: "final balance", partial: "partial payment", other: "payment" };
// Stage 5 item 5 — the FIRST payment is a different moment from the ones after it: it is what unlocks
// scheduling (item 6), so the customer is told that, and handed the Phone Setup link while they wait.
// Later payments get the plain receipt below. "First" is decided by the ledger, not by counting rows:
// onceForProject's claim is what makes exactly one payment the first, whatever order the webhooks land in.
export async function emailFirstPaymentReceived(accessId, payment = {}) {
  const r = await onceForProject(accessId, "first_payment", async () => {
    const amt = Number(payment.amount || 0);
    if (!(amt > 0)) return { skipped: "no-amount" };
    const money = "$" + amt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const att = await receiptPdfAttachment(accessId, payment);
    return sendCustomerEmail(accessId, {
      subject: "Payment received — we'll schedule you",
      heading: "Thank you — payment received",
      intro: `We've recorded ${money}. Your receipt is attached.`,
      lines: [
        "That's everything we need to book your installation — we'll be in touch with a date.",
        "You can set up the mobile app now so it's ready on the day.",
      ],
      ctaLabel: "Set up my phone",
      ctaUrl: `/guide/mobile-setup?project=${encodeURIComponent(accessId)}`,
      attachments: att ? [att] : undefined,
    });
  });
  // Already claimed → this is a LATER payment, which gets the plain receipt.
  if (r?.skipped === "already-sent") return emailPaymentReceived(accessId, payment);
  return r;
}

export async function emailPaymentReceived(accessId, { amount, kind, method, paidAt } = {}) {
  try {
    const amt = Number(amount || 0);
    if (!(amt > 0)) return { ok: false, error: "no-amount" };
    const money = "$" + amt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const kindLabel = PAY_KIND_LABEL[kind] || "payment";
    const when = /^\d{4}-\d{2}-\d{2}$/.test(String(paidAt || ""))
      ? new Date(`${paidAt}T00:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
      : null;
    const att = await receiptPdfAttachment(accessId, { amount: amt, kind, method, paidAt });
    return await sendCustomerEmail(accessId, {
      subject: `Payment received — ${money}`,
      heading: "We’ve recorded your payment",
      intro: `Thanks! Your ${kindLabel} of ${money} has been received and applied toward your balance.`,
      lines: [
        `Amount: ${money}`,
        method ? `Method: ${method}` : null,
        when ? `Date: ${when}` : null,
        "Your receipt is attached. You can see your up-to-date balance any time on your project page.",
      ].filter(Boolean),
      ctaLabel: "View Balance",
      open: "payment",
      footNote: "This is a confirmation that your payment was recorded. Reply to this email with any questions.",
      attachments: att ? [att] : undefined,
    });
  } catch (e) {
    console.error(`[email:payment] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// Collections reminder (#1) — a friendly nudge that a deposit or final balance is outstanding. Grounded in
// the real amount due; no invented payment gateway (Zelle preferred, consistent with the invoice). No-op
// without RESEND_API_KEY, like every send. kind = "deposit" | "balance".
export async function emailPaymentReminder(accessId, { kind, amount } = {}) {
  try {
    const amt = Number(amount || 0);
    if (!(amt > 0)) return { ok: false, error: "no-amount" };
    const money = "$" + amt.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const isDeposit = kind === "deposit";
    const what = isDeposit ? "deposit" : "balance";
    return await sendCustomerEmail(accessId, {
      subject: `A reminder about your ${what} — ${money}`,
      heading: `Your ${what} is due`,
      intro: `A friendly reminder that your ${what} of ${money} is outstanding${isDeposit ? " so we can get your install scheduled" : ""}.`,
      lines: [
        `Amount due: ${money}`,
        "Zelle is preferred — or reply to this email and we'll arrange payment.",
        "You can see your up-to-date balance any time on your project page.",
      ],
      ctaLabel: "View Balance",
      open: "payment",
      footNote: "If you've already paid, thank you — please disregard this reminder.",
    });
  } catch (e) {
    console.error(`[email:payment-reminder] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// Customer invoice email — the invoice PDF + a Pay button. `reminder` = null (the invoice itself),
// "pre" (3 days before due) or "due" (due today). Goes through sendCustomerEmail, so it auto-BCCs the
// office (admin + Maya) and skips demo/test projects. The invoice + due date are generated at SEND time.
const invDay = (d) => { try { return new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) ? `${d}T00:00:00` : d).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }); } catch { return String(d || ""); } };
export async function emailInvoice(accessId, { dueDate = null, reminder = null } = {}) {
  try {
    const { buildInvoiceFigures } = await import("./invoice-model.js");
    const f = buildInvoiceFigures(accessId);
    if (!f) return { ok: false, error: "no-invoice" };
    const bal = +f.balance || 0;
    const money = "$" + bal.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const att = await invoicePdfAttachment(accessId, dueDate, f.invoiceNo);
    const copy = reminder === "due"
      ? { subject: `Your invoice is due today — ${money}`, heading: "Your invoice is due today", intro: `A friendly reminder that your balance of ${money} is due today.` }
      : reminder === "pre"
      ? { subject: `Invoice due soon — ${money}`, heading: "Your invoice is due soon", intro: `A friendly reminder that your balance of ${money} is due${dueDate ? ` on ${invDay(dueDate)}` : " in a few days"}.` }
      : { subject: `Your invoice — ${money}`, heading: "Your invoice is ready", intro: `Here's your invoice for ${money}.` };
    return await sendCustomerEmail(accessId, {
      ...copy,
      lines: [
        `Invoice: ${f.invoiceNo}`,
        dueDate ? `Due by: ${invDay(dueDate)}` : null,
        `Amount due: ${money}`,
        "Your invoice is attached. Tap below to pay — Zelle, card, or Apple / Google Pay.",
      ].filter(Boolean),
      ctaLabel: "Pay Invoice",
      open: "payment",
      footNote: "Reply to this email with any questions about your invoice.",
      attachments: att ? [att] : undefined,
    });
  } catch (e) { console.error(`[email:invoice] ${e?.message || e}`); return { ok: false, error: "exception" }; }
}

// Admin notification — a customer finished signing a proposal. Sent to the configured admin recipients
// (ADMIN_NOTIFY_EMAIL vault override, else active admin accounts). The CTA opens the signed proposal in
// the AUTHENTICATED admin project interface — never a public document link. Best-effort: a failed email
// must never reverse a completed signature, so callers fire-and-forget.
export async function emailContractSigned(accessId, { signerName = null, customerName = null, version = null, docType = "Security System Proposal", signedAt = null, projectName = null } = {}) {
  try {
    const { getJobByAccessId } = await import("./db.js");
    const project = getJobByAccessId(accessId);
    if (!project) return { ok: false, error: "no-project" };
    const who = customerName || signerName || project.contact_name || project.customer || "A customer";
    const pname = projectName || project.business_name || project.customer || accessId;
    const base = appUrl();
    const ctaUrl = base ? `${base}/project/${encodeURIComponent(accessId)}?open=proposal` : null;
    const recipients = [...new Set([...(await adminNotifyRecipients()), MAYA_EMAIL].filter((e) => e && e.includes("@")))];
    if (!recipients.length) return { ok: false, error: "no-admin-recipient" };
    let when = null;
    try { when = signedAt ? new Date(String(signedAt).replace(" ", "T")).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : null; } catch { when = signedAt; }
    // The signed amount (the contract total) + the signed PDF — generated now, never scheduled.
    let money = "";
    try { const { getProjectFinancialState } = await import("./db.js"); const fin = getProjectFinancialState(accessId); const t = Number(fin?.total || 0); if (t > 0) money = "$" + t.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); } catch { /* amount is best-effort */ }
    const att = await signedPdfAttachment(accessId);
    const attachments = att ? [att] : undefined;
    // This one goes to the OFFICE, not the customer, and "a contract was signed" is worth knowing with or
    // without the PDF — a signature captured outside the PDF path never has one. So it still sends; what it
    // must not do is claim an attachment that isn't there (see the footnote).
    if (!att) console.warn(`[email:contract-signed] ${accessId}: no signed PDF to attach`);
    const payload = {
      heading: "Contract Signed Successfully",
      intro: `${who} has signed and completed their IOT TECHS proposal${money ? ` — ${money}` : ""}.`,
      lines: [
        `Project: ${pname} (${accessId})`,
        `Document: ${docType}${version ? ` · v${version}` : ""}`,
        money ? `Amount: ${money}` : null,
        "Status: Signed — Pending Admin Review",
        when ? `Completed: ${when}` : null,
      ].filter(Boolean),
      ctaLabel: "Review Signed Contract",
      ctaUrl,
      footNote: `${att ? "The signed document is attached and saved to the project." : "No signed document was available to attach — open the project to review it."} IOT TECHS — Automated Notification.`,
    };
    const subject = `${who} signed proposal${money ? ` — ${money}` : ""}`;
    const results = [];
    for (const to of recipients) results.push(await sendEmail({ to, subject, html: renderEmail(payload), text: plainText(payload), attachments }));
    const sent = results.some((r) => r && (r.ok || r.id || r.skipped));
    return { ok: true, sent, recipients, results };
  } catch (e) {
    console.error(`[email:contract-signed] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// A signed CHANGE ORDER, to the admins + Maya, with the signed document attached — the same alert a
// signed proposal raises (emailContractSigned), because an add-on is a contractual amendment and the
// office needs the same paper trail. Customer-facing copy is NOT sent here: the customer already has the
// change order from the approval email. Never throws into the caller; silent for demo/test projects.
export async function emailAddendumSigned(accessId, addendumId) {
  if (!emailEnabled()) return { skipped: "email-disabled" };
  try {
    const { getJobByAccessId, getToolData, getProjectFinancialState } = await import("./db.js");
    const { addendumTotals } = await import("./proposal.js");
    const { addendumLabel } = await import("./addendum-display.js");
    const { buildAddendumProposalPdf } = await import("./addendum-source.js");
    const project = getJobByAccessId(accessId);
    if (!project) return { skipped: "no-project" };
    if (isDemoProject(project)) return { skipped: "demo-project" };
    let list = [];
    try { list = JSON.parse(getToolData(accessId, "addendum")?.data || "{}").addendums || []; } catch { list = []; }
    const idx = list.findIndex((a) => a && a.id === addendumId);
    const add = idx >= 0 ? list[idx] : null;
    if (!add) return { skipped: "no-addendum" };
    const recipients = [...new Set([...(await adminNotifyRecipients()), MAYA_EMAIL].filter((e) => e && e.includes("@")))];
    if (!recipients.length) return { ok: false, error: "no-admin-recipient" };
    const money = "$" + (+addendumTotals(add).total || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pname = project.business_name || project.customer || accessId;
    let balance = null;
    try { const fin = getProjectFinancialState(accessId); if (fin && fin.balance != null) balance = "$" + (+fin.balance).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); } catch { /* best-effort */ }
    let when = null;
    try { when = add.signedAt ? new Date(String(add.signedAt).replace(" ", "T")).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : null; } catch { when = add.signedAt || null; }
    let attachments;
    try {
      const { bytes } = buildAddendumProposalPdf(add, { customerName: customerLabelOf(project), projectId: accessId, project });
      attachments = [{ filename: attachmentName("Change Order", { customer: customerLabelOf(project), docNo: `${accessId} - ${addendumLabel(idx)}` }),
        content: Buffer.from(bytes).toString("base64"), content_type: "application/pdf" }];
    } catch (e) { console.error(`[email:addendum-signed-pdf] ${e?.message || e}`); }
    const base = appUrl();
    const payload = {
      heading: "Change Order Signed",
      intro: `${add.signedName || "The customer"} has signed a change order on ${pname} — ${money}.`,
      lines: [
        `Project: ${pname} (${accessId})`,
        `Document: ${add.title || "Job-site add-on"} · ${addendumLabel(idx)}`,
        `Amount: ${money}`,
        balance ? `Balance after this change order: ${balance}` : null,
        when ? `Signed: ${when}` : null,
      ].filter(Boolean),
      ctaLabel: base ? "Open Project" : null,
      ctaUrl: base ? `${base}/project/${encodeURIComponent(accessId)}` : null,
      footNote: "The signed change order is attached and saved to the project. IOT TECHS — Automated Notification.",
    };
    const subject = `${add.signedName || "Customer"} signed a change order — ${money}`;
    const results = [];
    for (const to of recipients) results.push(await sendEmail({ to, subject, html: renderEmail(payload), text: plainText(payload), attachments }));
    return { ok: true, sent: results.some((r) => r && (r.ok || r.id || r.skipped)), recipients };
  } catch (e) {
    console.error(`[email:addendum-signed] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// ---- Work order: the technician's own document (Stage 4 of docs/customer-flow-v2.md) ----------------
// A technician is told the job is theirs and sent straight to the document to sign. Internal mail: no
// customer BCC, and — per spec item 5 — the customer's phone and email never appear. The job address and
// the scope do, because that is what a technician needs to decide and to drive to.
export async function emailWorkOrderAssigned(accessId, { to, name } = {}) {
  if (!emailEnabled()) return { skipped: "email-disabled" };
  try {
    const addr = String(to || "").trim();
    if (!addr.includes("@")) return { skipped: "no-email" };
    if (/@journey-test\.local$/i.test(addr)) return { skipped: "demo-project" };
    const { getJobByAccessId, getWorkOrderDoc } = await import("./db.js");
    const project = getJobByAccessId(accessId);
    if (!project) return { skipped: "no-project" };
    if (isDemoProject(project)) return { skipped: "demo-project" };
    const doc = getWorkOrderDoc(accessId);
    const scope = (doc?.lines || []).filter((l) => !l.parentKey).slice(0, 12)
      .map((l) => `• ${l.name}`);
    const more = Math.max(0, (doc?.lines || []).filter((l) => !l.parentKey).length - scope.length);
    const base = appUrl();
    const first = String(name || "").trim().split(/\s+/)[0] || "there";
    const payload = {
      heading: "You've been assigned to a project",
      intro: `Hi ${first} — a work order is waiting for your signature.`,
      lines: [
        project.address ? `Job site: ${project.address}` : null,
        project.poc_name ? `On-site contact: ${project.poc_name}` : null,
        scope.length ? "Scope:" : null,
        ...scope,
        more ? `…and ${more} more line${more === 1 ? "" : "s"}.` : null,
        "Open the work order to read it in full and sign.",
      ].filter(Boolean),
      ctaLabel: base ? "Open & sign the work order" : null,
      ctaUrl: base ? `${base}/project/${encodeURIComponent(accessId)}?view=workorder` : null,
      footNote: "Questions about the job go through the office.",
    };
    return await sendEmail({ to: addr, subject: "You've been assigned to a project", html: renderEmail(payload), text: plainText(payload) });
  } catch (e) { console.error(`[email:wo-assigned] ${e?.message || e}`); return { ok: false, error: "exception" }; }
}

// The other half of a reassignment: short, and it says nothing about who replaced them.
export async function emailWorkOrderRemoved(accessId, { to, name } = {}) {
  if (!emailEnabled()) return { skipped: "email-disabled" };
  try {
    const addr = String(to || "").trim();
    if (!addr.includes("@")) return { skipped: "no-email" };
    if (/@journey-test\.local$/i.test(addr)) return { skipped: "demo-project" };
    const { getJobByAccessId } = await import("./db.js");
    const project = getJobByAccessId(accessId);
    if (!project) return { skipped: "no-project" };
    if (isDemoProject(project)) return { skipped: "demo-project" };
    const first = String(name || "").trim().split(/\s+/)[0] || "there";
    const payload = {
      heading: "You've been removed from this project",
      intro: `Hi ${first} — you're no longer assigned to ${project.address || "this job"}.`,
      lines: ["Any work you already logged is kept and still counts. The office can tell you more."],
      footNote: "IOT TECHS — Automated Notification.",
    };
    return await sendEmail({ to: addr, subject: "You've been removed from a project", html: renderEmail(payload), text: plainText(payload) });
  } catch (e) { console.error(`[email:wo-removed] ${e?.message || e}`); return { ok: false, error: "exception" }; }
}

// What is owed BEFORE work starts, taken from the PLAN.
//
// Both getProjectFinancialState().amountDueNow and amountDueForPayment() compute this from the legacy
// `proposals.deposit_pct` column, which drifts from the plan — CLAUDE.md says so, and a Stage 6 fixture
// proved it: a custom plan whose installments are "Halfway through" and a date still carries
// deposit_pct 50, so the customer was chased for $800 they had never been asked for. planDepositPct is
// the canonical answer to "due up front" and the Stage 5 emails use it.
//
// Those two existing functions are deliberately NOT changed here: they are money paths on live records,
// and correcting them is a decision with a blast radius, not a side effect of adding an email.
// The fallback is 0 — a proposal with no recognisable plan claims nothing up front, because chasing
// someone for a figure we are not sure about is the worse failure.
export async function upFrontDue(accessId) {
  try {
    const { getPublishedProposal, getProjectFinancialState } = await import("./db.js");
    const { planDepositPct } = await import("./proposal.js");
    const row = getPublishedProposal(accessId);
    const fin = getProjectFinancialState(accessId);
    if (!row || !fin) return { pct: 0, due: 0, total: 0, paid: 0 };
    let payload = {}; try { payload = JSON.parse(row.payload || "{}"); } catch { payload = {}; }
    const pct = planDepositPct(payload, 0);
    const total = +fin.total || 0, paid = +fin.paid || 0;
    return { pct, total, paid, due: Math.max(0, Math.round((total * pct / 100 - paid) * 100) / 100) };
  } catch { return { pct: 0, due: 0, total: 0, paid: 0 }; }
}

export const upFrontDueFor = upFrontDue;

// ---- Stage 5 item 4: the customer's own email when they sign --------------------------------------
// Until now, signing told the OFFICE (emailContractSigned) and said nothing to the person who just
// signed. Two branches, decided by the canonical money — never by the stage:
//   something due before work starts → "signed, payment due", with the amount and how to pay
//   nothing due up front            → "signed, we'll schedule you", with the Phone Setup link
// Both carry the signed PDF. Deduped per project through onceForProject, so a re-save, a retry or a
// replayed sweep cannot send it twice; the two branches share one key for the same reason.
export async function emailProposalSigned(accessId) {
  return onceForProject(accessId, "proposal_signed", async () => {
    const { due } = await upFrontDue(accessId);
    const att = await signedPdfAttachment(accessId);
    // The document IS this email: both versions of the copy below tell the customer their agreement is
    // attached. No attachment (voided, or a signature captured outside the PDF path) means no send — being
    // told your signed agreement is attached when nothing is is worse than hearing nothing. Returning
    // neither ok nor skipped makes onceForProject RELEASE the claim, so it can still go out if the
    // document appears later, instead of being marked sent forever.
    if (!att) {
      console.warn(`[email:proposal-signed] ${accessId}: no signed PDF to attach — not sending`);
      return { ok: false, error: "no-signed-pdf" };
    }
    const attachments = [att];
    const moneyText = "$" + due.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (due > 0.005) {
      return sendCustomerEmail(accessId, {
        subject: "Your proposal is signed — payment due",
        heading: "Your proposal is signed",
        intro: `Thank you. Your agreement is signed and attached. To get started we need ${moneyText}.`,
        lines: [
          `Amount due before we begin: ${moneyText}`,
          "You can pay online from your project page, or in cash to the office or to your technician on the day.",
          "We'll schedule your installation as soon as the first payment is in.",
        ],
        ctaLabel: "Pay now", open: "payment", attachments,
      });
    }
    return sendCustomerEmail(accessId, {
      subject: "Your proposal is signed — we'll schedule you",
      heading: "Your proposal is signed",
      intro: "Thank you. Your agreement is signed and attached — nothing is due before we begin.",
      lines: [
        "We'll be in touch to book your installation date.",
        "In the meantime you can set up the mobile app so it's ready on the day.",
      ],
      ctaLabel: "Set up my phone", ctaUrl: `/guide/mobile-setup?project=${encodeURIComponent(accessId)}`, attachments,
    });
  });
}

// Proposal explicitly sent to the customer (distinct from the stage moving to "proposal").
export async function emailProposalReady(accessId) {
  try {
    const att = await proposalPdfAttachment(accessId);
    return await sendCustomerEmail(accessId, { ...STAGE_EMAIL.proposal, attachments: att ? [att] : undefined });
  } catch (e) {
    console.error(`[email:proposal] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// A direct "please sign" request (the admin "Request Signature" action, and the auto-send on Submit).
// The CTA deep-links to the proposal with ?sign=<optKey> so the signer opens on arrival — after the
// usual PIN gate at the door; nothing secret rides in the URL. `optKey` selects which option to sign.
export async function emailSignatureRequest(accessId, optKey) {
  try {
    const att = await proposalPdfAttachment(accessId, optKey);
    return await sendCustomerEmail(accessId, {
      subject: "Your signature is requested",
      heading: "Review & sign your proposal",
      intro: "Your proposal is ready for your signature.",
      lines: ["Open it, review the equipment and total, then sign — it only takes a minute.", "Your proposal is attached as a PDF for your records."],
      ctaLabel: "Review & Sign Your Proposal",
      open: "proposal",
      sign: optKey == null ? "" : optKey,
      footNote: "This link opens your proposal and signing page; you’ll confirm it’s you at the door. Reply with any questions.",
      attachments: att ? [att] : undefined,
    });
  } catch (e) {
    console.error(`[email:sigrequest] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// Fix #1 — the one-time "leave us a review" ask, sent when a job is COMPLETE and PAID IN FULL.
// Self-guarding so it's safe to call from any completion/payment path:
//   • respects email gating (emailEnabled → Resend key + EMAIL_DISABLED/test kill-switch)
//   • NEVER sends for demo/test projects (@journey-test.local recipients or source='journey-test')
//   • sends at most once (projects.review_requested_at), and only once the balance is collected
// The CTA is an EXTERNAL review link (secret REVIEW_URL), so it's built directly, not via projectLink.
export async function emailReviewRequest(accessId) {
  if (!emailEnabled()) return { skipped: "email-disabled" };
  try {
    const { getJobByAccessId, getProjectFinancialState, markReviewRequested } = await import("./db.js");
    const p = getJobByAccessId(accessId);
    if (!p) return { skipped: "no-project" };
    const to = p.contact_email;
    if (!to) return { skipped: "no-email" };
    if (/@journey-test\.local$/i.test(to) || p.source === "journey-test") return { skipped: "demo-project" };
    if (p.review_requested_at) return { skipped: "already-sent" };
    if (!p.completed_at) return { skipped: "not-complete" };            // job must actually be done
    const fin = getProjectFinancialState(accessId);
    if (!fin || fin.financialState !== "collected") return { skipped: "balance-due" };  // and paid in full

    const first = String(p.contact_name || p.customer || "there").trim().split(/\s+/)[0];
    // REVIEW_URL (Development ▸ API Keys) should hold the GBP "ask for reviews" short link (g.page/r/…),
    // which opens the review box directly. The fallback is the real listing — a customer can still leave a
    // review from there. It used to be `placeid=ChIJ-IOT-TECHS`, a placeholder that opened a dead page, so
    // every review request sent while REVIEW_URL was unset asked for a review and then lost the customer.
    const reviewUrl = secretValue("REVIEW_URL") || "https://maps.google.com/?cid=15380872044622826314";
    const payload = {
      heading: `Thank you, ${first}!`,
      intro: "Your system is installed and your project is complete.",
      lines: [
        "If everything went well, a quick review would mean the world to us — it's the #1 way other local businesses find a team they can trust.",
        "It takes less than a minute.",
      ],
      ctaLabel: "Leave a Review",
      ctaUrl: reviewUrl,
      footNote: "Not happy with something? Just reply to this email and we'll make it right — no review needed.",
    };
    const r = await sendEmail({ to, subject: "How did we do?", html: renderEmail(payload), text: plainText(payload), bcc: await customerCopyBcc(to) });
    if (r && (r.ok || r.id)) markReviewRequested(accessId);
    return r;
  } catch (e) {
    console.error(`[email:review] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// Addendum approval request — emailed to the customer for a specific pending job-site add-on. Shows the
// add-on details + the NEW balance if approved + an "Approve" magic link (no PIN — see /api/addendum-approve).
// Self-guarding: respects emailEnabled() and NEVER sends for demo/test projects. Only sends a pending,
// priced add-on (not approved/voided/needs-pricing).
export async function emailAddendumApproval(accessId, addendumId) {
  if (!emailEnabled()) return { skipped: "email-disabled" };
  try {
    const { getJobByAccessId, getToolData, getProjectFinancialState } = await import("./db.js");
    const { makeAddendumToken } = await import("./auth.js");
    const p = getJobByAccessId(accessId);
    if (!p) return { skipped: "no-project" };
    const to = p.contact_email;
    if (!to) return { skipped: "no-email" };
    if (/@journey-test\.local$/i.test(to) || p.source === "journey-test") return { skipped: "demo-project" };
    let add = null;
    try { add = (JSON.parse(getToolData(accessId, "addendum")?.data || "{}").addendums || []).find((a) => a && a.id === addendumId); } catch {}
    if (!add) return { skipped: "no-addendum" };
    if (add.status !== "pending" || add.needsPricing) return { skipped: "not-pending" };
    // Don't invite a signature the signer would refuse — the same base gate the document build applies.
    // Deliberately not in addendum-emails.js's PERMANENT_SKIP: a scheduled send waits instead of being
    // dropped, because signing the current revision unblocks it.
    const { addendumBaseBlocker } = await import("./esign/addendum-doc.js");
    if (addendumBaseBlocker(accessId)) return { skipped: "base-unsigned" };

    const m = (n) => "$" + (Math.round((+n || 0) * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const addTot = addendumTotals(add);
    const addTotal = addTot.total;
    const fin = getProjectFinancialState(accessId);
    const newBalance = (fin ? +fin.balance || 0 : 0) + addTotal;
    const first = String(p.contact_name || p.customer || "there").trim().split(/\s+/)[0];
    const token = await makeAddendumToken(accessId, addendumId);
    const approveUrl = `${appUrl()}/api/addendum-approve?t=${encodeURIComponent(token)}`;
    const itemLines = (add.items || []).map((it) => `• ${it.name}${(+it.qty || 1) > 1 ? ` ×${it.qty}` : ""} — ${m((+it.qty || 0) * (+it.price || 0))}`);
    const payload = {
      heading: `A quick approval, ${first}`,
      intro: `We'd like to add this to your project — "${add.title || "Job-site add-on"}":`,
      // A tax line only when this add-on is taxed, so an untaxed approval email reads as it always did.
      lines: [...itemLines, ...(addTot.tax > 0 ? [`Tax · ${addTot.taxRate}%: ${m(addTot.tax)}`] : []),
        `Add-on total: ${m(addTotal)}`, `Your new balance if approved: ${m(newBalance)}`, "Tap below to review and approve — no PIN needed."],
      ctaLabel: "Approve Add-on",
      ctaUrl: approveUrl,
      footNote: "This secure link opens your add-on to approve and sign. Questions? Just reply to this email.",
    };
    const att = await addendumPdfAttachment(accessId, addendumId, { newBalance });
    return await sendEmail({ to, subject: "Approve an add-on to your project", html: renderEmail(payload), text: plainText(payload), bcc: await customerCopyBcc(to), attachments: att ? [att] : undefined });
  } catch (e) {
    console.error(`[email:addendum] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// ---- Appointment invitations ------------------------------------------------
// A booked survey/install visit emails the customer + assigned team a branded note AND a real
// calendar (.ics) attachment so it lands in Gmail/Apple Mail as an accept/decline invite. A
// cancellation re-sends the same event with METHOD:CANCEL so calendars drop it automatically.
const pad2 = (n) => String(n).padStart(2, "0");
function icsStamp(dateStr, timeStr) {
  const [h, m] = String(timeStr || "09:00").split(":").map(Number);
  const [y, mo, d] = String(dateStr || "2026-01-01").split("-").map(Number);
  return `${y}${pad2(mo)}${pad2(d)}T${pad2(h || 0)}${pad2(m || 0)}00`;
}
const icsEsc = (s) => String(s || "").replace(/([,;\\])/g, "\\$1").replace(/\r?\n/g, "\\n");

// Floating local time (no TZID) — the event shows at the hour it was booked in the reader's calendar,
// matching how the in-app "Add to calendar" .ics behaves.
export function buildAppointmentIcs(ev, { method = "REQUEST", organizerEmail, attendees = [], sequence = 0, accessId = "" } = {}) {
  const start = icsStamp(ev.date, ev.time);
  const [h, m] = String(ev.time || "09:00").split(":").map(Number);
  const [y, mo, d] = String(ev.date || "2026-01-01").split("-").map(Number);
  const endD = new Date(y, mo - 1, d, h || 0, (m || 0) + (Number(ev.duration) || 60));
  const end = `${endD.getFullYear()}${pad2(endD.getMonth() + 1)}${pad2(endD.getDate())}T${pad2(endD.getHours())}${pad2(endD.getMinutes())}00`;
  const cancel = method === "CANCEL";
  // ATTENDEE lines with RSVP=TRUE are what make Gmail/Apple treat this as an INVITE (auto-add +
  // Yes/Maybe/No buttons) rather than a plain "add to calendar" attachment.
  const attLines = (attendees || []).filter((a) => a?.email).map((a) =>
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE${a.name ? `;CN=${icsEsc(a.name)}` : ""}:mailto:${a.email}`);
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//IOT TECHS//Scheduling//EN", "CALSCALE:GREGORIAN",
    `METHOD:${method}`,
    "BEGIN:VEVENT",
    `UID:${accessId ? `${accessId}-` : ""}${ev.id || `${ev.date}${ev.time}`}@iottechs`,
    `SEQUENCE:${sequence}`,
    organizerEmail ? `ORGANIZER;CN=IOT TECHS:mailto:${organizerEmail}` : null,
    ...attLines,
    `DTSTART:${start}`, `DTEND:${end}`,
    `SUMMARY:${icsEsc(ev.title || "IOT TECHS Visit")}`,
    ev.location ? `LOCATION:${icsEsc(ev.location)}` : null,
    ev.notes ? `DESCRIPTION:${icsEsc(ev.notes)}` : null,
    `STATUS:${cancel ? "CANCELLED" : "CONFIRMED"}`,
    "END:VEVENT", "END:VCALENDAR",
  ].filter(Boolean).join("\r\n");
}

function appointmentWhen(ev) {
  if (!ev?.date) return "";
  try {
    const day = new Date(`${ev.date}T00:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric" });
    const [h, m] = String(ev.time || "").split(":").map(Number);
    if (Number.isNaN(h)) return day;
    const t = new Date(2000, 0, 1, h, m || 0).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return `${day} · ${t}`;
  } catch { return ev.date; }
}

function apptDateParts(dateStr) {
  try {
    const dt = new Date(`${dateStr}T00:00:00`);
    return {
      mon: dt.toLocaleDateString("en-US", { month: "short" }).toUpperCase(),
      day: dt.getDate(),
      weekday: dt.toLocaleDateString("en-US", { weekday: "long" }),
    };
  } catch { return { mon: "", day: "", weekday: "" }; }
}
function apptTimeRange(time, duration) {
  try {
    const [h, m] = String(time || "09:00").split(":").map(Number);
    const start = new Date(2000, 0, 1, h, m || 0);
    const end = new Date(start.getTime() + (Number(duration) || 60) * 60000);
    const f = (d) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return `${f(start)} – ${f(end)}`;
  } catch { return time || ""; }
}
function mapsUrl(address) {
  return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(address || "");
}
// Server-side Google Calendar "add" link (UTC times; server TZ is Eastern so the conversion is right).
function gcalUrl(ev) {
  try {
    const [h, m] = String(ev.time || "09:00").split(":").map(Number);
    const [y, mo, d] = String(ev.date || "2026-01-01").split("-").map(Number);
    const start = new Date(y, mo - 1, d, h || 0, m || 0);
    const end = new Date(start.getTime() + (Number(ev.duration) || 60) * 60000);
    const fmt = (dt) => dt.toISOString().replace(/[-:.]/g, "").slice(0, 15) + "Z";
    const params = new URLSearchParams({ action: "TEMPLATE", text: ev.title || "IOT TECHS Visit", dates: `${fmt(start)}/${fmt(end)}`, location: ev.location || "", details: ev.notes || "" });
    return "https://calendar.google.com/calendar/render?" + params.toString();
  } catch { return ""; }
}

// Chic editorial appointment email (Playfair serif, warm cream, gold hairline). Table-based + MSO
// conditionals for Outlook; dynamic date/time/service/location(→maps)/technician + Confirm (calendar),
// Reschedule (request page) buttons. One template for scheduled / rescheduled / reminder / canceled.
// contact details come from lib/nap.js — see the note there about the Zelle token
export function renderAppointmentEmail({ verb, event, noun, projectNo, tech, ctaUrl, changeUrl, internal = false, customerName = "", recipientName = "", now = new Date() }) {
  const cancel = verb === "canceled", reminder = verb === "reminder", updated = verb === "updated";
  const cap = (s) => String(s || "").replace(/\b\w/g, (c) => c.toUpperCase());
  const service = (event.title && event.title.includes("—")) ? event.title.split("—").pop().trim() : cap(noun || "Appointment");
  const eyebrow = internal
    ? (cancel ? `Assignment Canceled` : reminder ? `Assignment Reminder` : updated ? `Assignment Rescheduled` : `You're Assigned`)
    : (cancel ? `Your ${service} Was Canceled` : reminder ? `Appointment Reminder` : updated ? `Your ${service} Was Rescheduled` : `Your ${service} Is Scheduled`);
  const _d = new Date(`${event.date}T00:00:00`);
  const bigDate = Number.isNaN(_d.getTime()) ? String(event.date || "") : _d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  const range = apptTimeRange(event.time, event.duration);
  const gcal = cancel ? "" : gcalUrl(event);
  // CONFIRM records the customer's RSVP (they'll attend) via the /appt page; falls back to the
  // calendar link if there's no token URL.
  const confirmUrl = changeUrl ? `${changeUrl}?do=confirm` : (gcal || ctaUrl);
  const loc = String(event.location || "");
  const ci = loc.indexOf(",");
  const street = ci > 0 ? loc.slice(0, ci).trim() : loc;
  const cityLine = ci > 0 ? loc.slice(ci + 1).replace(/,?\s*USA\s*$/i, "").trim() : "";
  const maps = loc ? mapsUrl(loc) : "";
  const tr = techRow(tech);          // no tech → PROJECT MANAGER · Ahmed; customers never see a placeholder
  const copy = reminder ? reminderCopy({ event, noun, accessId: projectNo, now }) : null;   // day word computed from the calendar, never hardcoded
  // Personal greeting — each recipient is addressed by their own first name, with a role-appropriate
  // one-liner (customer: "your appointment is confirmed"; internal: "you're assigned / confirmed on it").
  const firstName = String(recipientName || "").trim().split(/\s+/)[0] || "";
  const greetLine = cancel
    ? (internal ? "This assignment has been canceled." : "Your appointment has been canceled — we'll be in touch to rebook.")
    : reminder ? (internal ? copy.greetStaff : copy.greetCustomer)
    : updated ? (internal ? "Your assignment was rescheduled — the new details are below." : "Your appointment was rescheduled — the new details are below.")
    : (internal ? "You're assigned to this appointment — details below." : "Your appointment is confirmed. Here are the details.");
  const detail = (label, valueHtml) => valueHtml
    ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
         <tr><td style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:10px; font-weight:bold; letter-spacing:3px; color:#B4945C; text-transform:uppercase; padding-bottom:6px;">${esc(label)}</td></tr>
         <tr><td class="serif" style="font-size:17px; color:#161821; line-height:1.5; padding-bottom:20px;">${valueHtml}</td></tr>
       </table>
       <div style="height:1px; background-color:#EAE4D8; font-size:0; line-height:0; margin-bottom:20px;">&nbsp;</div>`
    : "";
  const locHtml = street
    ? (maps ? `<a href="${esc(maps)}" style="color:#161821; text-decoration:none;">${esc(street)}${cityLine ? `<br><span style="font-size:15px; color:#161821;">${esc(cityLine)}</span>` : ""}</a>`
            : `${esc(street)}${cityLine ? `<br><span style="font-size:15px; color:#161821;">${esc(cityLine)}</span>` : ""}`)
    : "";
  const button = (href, label, primary) => `<td align="center" valign="middle" style="padding:0 7px;">
      <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${esc(href)}" style="height:52px;v-text-anchor:middle;width:${primary ? 190 : 168}px;" arcsize="0%" strokecolor="${primary ? "#161821" : "#C9BFA8"}" fillcolor="${primary ? "#161821" : "#FBFAF6"}"><w:anchorlock/><center style="color:${primary ? "#F0E7D4" : "#4A4636"};font-family:Georgia,serif;font-size:11px;letter-spacing:4px;">${esc(label.toUpperCase())}</center></v:roundrect><![endif]-->
      <!--[if !mso]><!--><a href="${esc(href)}" style="display:inline-block; background-color:${primary ? "#161821" : "#FBFAF6"}; color:${primary ? "#F0E7D4" : "#4A4636"}; font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:11px; font-weight:normal; letter-spacing:4px; text-decoration:none; padding:17px ${primary ? 42 : 30}px; text-transform:uppercase; border:1px solid ${primary ? "#161821" : "#C9BFA8"};">${esc(label)}</a><!--<![endif]-->
    </td>`;
  const confirmLabel = internal ? "Available" : "Confirm";
  const ctaCells = cancel ? "" : [confirmUrl ? button(confirmUrl, confirmLabel, true) : "", changeUrl ? button(changeUrl, "Reschedule", false) : ""].join("");
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
  <title>${esc(eyebrow)}</title>
  <!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
  <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@500;600;700&family=Instrument+Sans:wght@400;500;600&display=swap" rel="stylesheet">
  <style>
    body,table,td,a{ -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
    table,td{ mso-table-lspace:0pt; mso-table-rspace:0pt; } table{ border-collapse:collapse !important; }
    body{ margin:0 !important; padding:0 !important; width:100% !important; }
    a[x-apple-data-detectors]{ color:inherit !important; text-decoration:none !important; }
    .serif{ font-family:'Bricolage Grotesque','Instrument Sans',Helvetica,Arial,sans-serif; }
    @media screen and (max-width:600px){ .container{ width:100% !important; } .px{ padding-left:30px !important; padding-right:30px !important; } .date-serif{ font-size:30px !important; } }
  </style>
</head>
<body style="margin:0; padding:0; background-color:#EDE8DE;">
  <div style="display:none; font-size:1px; color:#EDE8DE; line-height:1px; max-height:0; max-width:0; opacity:0; overflow:hidden; mso-hide:all;">${esc(bigDate)}${range ? ` at ${esc(range)}` : ""}${street ? ` — ${esc(street)}` : ""}</div>
  <center style="width:100%; background-color:#EDE8DE;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#EDE8DE;"><tr><td align="center" style="padding:44px 14px;">
      <table role="presentation" class="container" cellpadding="0" cellspacing="0" width="600" style="width:600px; max-width:600px; background-color:#FBFAF6; border:1px solid #E3DDD0;">
        <tr><td align="center" style="padding:38px 50px 30px 50px;" class="px">
          <div class="serif" style="font-size:23px; font-weight:600; letter-spacing:8px; color:#161821;"><a href="https://iot-techs.com/go" style="color:inherit;text-decoration:none;">IOT&nbsp;TECHS</a></div>
          <div style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:10px; letter-spacing:4px; color:#A79A80; margin-top:10px; text-transform:uppercase;">Security &amp; Automation</div>
          <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin-top:22px;"><tr><td style="width:70px; height:1px; font-size:0; line-height:0; background-color:#B4945C;">&nbsp;</td></tr></table>
        </td></tr>
        <tr><td align="center" style="padding:6px 50px 4px 50px;" class="px"><div style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:11px; font-weight:bold; letter-spacing:4px; color:#B4945C; text-transform:uppercase;">${esc(eyebrow)}</div></td></tr>
        <tr><td align="center" style="padding:14px 50px 4px 50px;" class="px">
          <div class="serif date-serif" style="font-size:34px; font-weight:500; color:#161821; line-height:1.25;">${esc(bigDate)}</div>
          ${range ? `<div class="serif" style="font-size:19px; font-weight:400; font-style:italic; color:#161821; margin-top:8px;">${esc(range)}</div>` : ""}
        </td></tr>
        ${firstName ? `<tr><td align="center" style="padding:26px 62px 0 62px;" class="px">
          <div class="serif" style="font-size:20px; font-weight:500; color:#161821;">Hi ${esc(firstName)},</div>
          <div style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:14px; color:#8A8069; line-height:1.6; margin-top:8px;">${esc(greetLine)}</div>
        </td></tr>` : ""}
        <tr><td style="padding:34px 62px 6px 62px;" class="px">
          ${detail("Project", ctaUrl ? `<a href="${esc(ctaUrl)}" style="color:#161821; text-decoration:none; border-bottom:1px solid #D8CFBB;">&#8470;&nbsp;${esc(projectNo || "")}</a>` : `&#8470;&nbsp;${esc(projectNo || "")}`)}
          ${internal && customerName ? detail("Customer", esc(customerName)) : ""}
          ${detail("Service", esc(service))}
          ${detail("Location", locHtml)}
          ${event.notes ? detail("Notes", esc(event.notes)) : ""}
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
            <tr><td style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:10px; font-weight:bold; letter-spacing:3px; color:#B4945C; text-transform:uppercase; padding-bottom:6px;">${esc(tr.label)}</td></tr>
            <tr><td class="serif" style="font-size:17px; color:#161821; padding-bottom:4px;">${esc(tr.value)}</td></tr>
          </table>
        </td></tr>
        ${ctaCells ? `<tr><td align="center" style="padding:34px 50px 8px 50px;" class="px"><table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>${ctaCells}</tr></table></td></tr>` : ""}
        ${gcal ? `<tr><td align="center" style="padding:12px 50px 6px 50px;" class="px"><div style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:12px; letter-spacing:1px; color:#A79A80;"><a href="${esc(gcal)}" style="color:#8A8069; text-decoration:none; border-bottom:1px solid #D8CFBB; padding-bottom:2px;">Add to calendar</a></div></td></tr>` : ""}
        <tr><td align="center" style="padding:30px 62px 40px 62px;" class="px"><div style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:13px; color:#8A8069; line-height:1.7;">${internal
            ? (cancel ? "This assignment was canceled." : "You're assigned to this job — tap <b>Available</b> to confirm you'll be there.<br>Can't make it? Tap Reschedule or reply to this note.")
            : (cancel ? "This appointment has been canceled.<br>Reply to this note or call" : "To reschedule or with any questions, simply reply to this note<br>or call")}${internal ? "" : ` <a href="tel:${SUPPORT_TEL}" style="color:#161821; text-decoration:none; border-bottom:1px solid #D8CFBB;">${SUPPORT_PHONE}</a>.`}</div></td></tr>
        <tr><td align="center" style="background-color:#161821; padding:30px 50px;" class="px">
          <div class="serif" style="font-size:14px; font-weight:500; letter-spacing:5px; color:#FBFAF6;"><a href="https://iot-techs.com/go" style="color:inherit;text-decoration:none;">IOT&nbsp;TECHS</a></div>
          <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:14px auto 12px auto;"><tr><td style="width:40px; height:1px; background-color:#B4945C; font-size:0; line-height:0;">&nbsp;</td></tr></table>
          <div style="font-family:'Instrument Sans','Helvetica Neue',Helvetica,Arial,sans-serif; font-size:10px; letter-spacing:2px; color:#8A8B95; line-height:1.9; text-transform:uppercase;">Cameras &middot; AV &middot; Networking &middot; Low-Voltage<br>Authorized through ADT &amp; SafeStreets</div>
        </td></tr>
      </table>
    </td></tr></table>
  </center>
</body>
</html>`;
}

// Send the invite/cancellation. Recipients are resolved SERVER-SIDE (the project's customer + its
// assigned staff) — client-supplied emails are never trusted. Best-effort; never throws.
export async function sendAppointmentEmails(accessId, { verb, event, extraEmails = [], now = new Date() } = {}) {
  try {
    if (!event?.date) return { ok: false, error: "no-event" };
    const { getJobByAccessId, getProjectAssignments, getUserByEmail } = await import("./db.js");
    const p = getJobByAccessId(accessId);
    if (!p) return { ok: false, error: "no-project" };
    if (isDemoProject(p)) return { ok: true, skipped: "demo-project", sent: 0 };
    const set = new Map();
    const add = (email, name, role) => {
      const e = String(email || "").trim();
      if (!e || !e.includes("@")) return;
      const key = e.toLowerCase();
      if (set.has(key)) return;
      // A guest with no name we recognize → resolve their real identity from the users table so
      // their confirm link greets/records THEM, not the customer (empty name used to fall back to
      // the customer's name on the confirm page).
      if ((!name || !role || role === "guest")) {
        try { const u = getUserByEmail(e); if (u) { name = name || u.name || u.username || ""; role = (role && role !== "guest") ? role : (u.role || "team"); } } catch {}
      }
      set.set(key, { email: e, name: name || "", role: role || "" });
    };
    add(p.contact_email, p.contact_name || p.customer, "customer");                        // the customer
    try { getProjectAssignments(accessId).forEach((a) => add(a.user_email, a.user_name, a.role || "team")); } catch {}  // assigned team/tech
    (Array.isArray(extraEmails) ? extraEmails : []).forEach((e) => add(e, "", "guest"));    // staff booker + typed guest invitees
    const recipients = [...set.values()];
    if (!recipients.length) return { ok: false, error: "no-recipients" };

    const cancel = verb === "canceled";
    const reminder = verb === "reminder";
    const updated = verb === "updated";
    const noun = (event.kind === "install" || /install/i.test(event.title || "")) ? "installation" : "site survey";
    const whenLine = appointmentWhen(event);
    const method = cancel ? "CANCEL" : "REQUEST";
    // Inbound RSVP scraping (opt-in): when RSVP_INBOUND_DOMAIN is set in the vault, address the
    // calendar ORGANIZER to a plus-tagged, signed rsvp+<token>@<domain>. Invitees' Yes/No/Maybe
    // replies land there, where /api/rsvp-inbound decodes the token → the event. Dormant (falls back
    // to the plain from-address) until the domain is configured, so existing invites are unaffected.
    let organizerEmail = fromEmailOnly(), icsAccessId = "";
    try {
      const rsvpDomain = secretValue("RSVP_INBOUND_DOMAIN");
      if (rsvpDomain && event.id != null) {
        const { makeRsvpToken } = await import("./auth.js");
        organizerEmail = `rsvp+${await makeRsvpToken(accessId, event.id)}@${rsvpDomain}`;
        icsAccessId = accessId;   // project-scope the UID so the reply we receive maps back to this event
      }
    } catch {}
    // Bump SEQUENCE on a reschedule/cancel so calendar apps treat it as an UPDATE to the same event
    // (same UID) rather than a duplicate.
    const ics = buildAppointmentIcs(event, { method, organizerEmail, attendees: recipients, sequence: (cancel || updated) ? 1 : 0, accessId: icsAccessId });
    // content_type carries the METHOD so Gmail/Apple render it as an accept/decline invite.
    const attachments = [{ filename: `invite.ics`, content: Buffer.from(ics, "utf8").toString("base64"), content_type: `text/calendar; method=${method}; charset=utf-8` }];
    const ctaUrl = projectLink(accessId);
    const custSubject = cancel ? `Appointment canceled — ${event.title || "IOT TECHS"}`
      : reminder ? reminderCopy({ event, noun, accessId, now }).customerSubject
      : updated ? `Updated: your ${noun} was rescheduled`
      : `Your ${noun} is scheduled`;
    const staffSubject = cancel ? `Assignment canceled — ${event.title || accessId}`
      : reminder ? reminderCopy({ event, noun, accessId, now }).staffSubject
      : updated ? `Assignment rescheduled — ${noun} (${accessId})`
      : `You're assigned — ${noun} (${accessId})`;
    const heading = cancel ? "Your appointment was canceled" : reminder ? reminderCopy({ event, noun, accessId, now }).heading : updated ? `Your ${noun} was rescheduled` : `Your ${noun} is scheduled`;
    const intro = cancel ? "This appointment has been canceled. We'll be in touch to reschedule."
      : reminder ? "A quick reminder about your upcoming appointment — see you then."
      : updated ? "The date or time of your appointment changed — here are the new details. Your calendar will update automatically from the attached invite."
      : "Here are the details below. A calendar invite is attached so you can add it in one tap.";
    const tech = p.tech || p.assigned_tech || "";
    const text = [heading, "", intro, "",
      event.title ? `What:  ${event.title}` : null,
      whenLine ? `When:  ${whenLine}` : null,
      event.location ? `Where: ${event.location}  (${mapsUrl(event.location)})` : null,
      event.notes ? `Notes: ${event.notes}` : null,
      ctaUrl ? `\nOpen project: ${ctaUrl}` : null,
    ].filter((s) => s != null).join("\n");
    // Persist the invited roster on the event so the project can show "who's going" (X of Y) and
    // flag who hasn't confirmed yet. Best-effort; never blocks the send.
    if (!cancel) {
      try {
        const { getToolData, saveToolData } = await import("./db.js");
        const raw = getToolData(accessId, "schedule")?.data;
        const d = raw ? JSON.parse(raw) : null;
        const ev = d && Array.isArray(d.events) ? d.events.find((e) => String(e.id) === String(event.id)) : null;
        if (ev) {
          ev.invited = recipients.map((r) => ({ email: r.email, name: r.name || "", role: r.role || "" }));
          saveToolData(accessId, "schedule", JSON.stringify(d), "appt-invite");
        }
      } catch {}
    }
    const custName = p.contact_name || p.customer || "";
    let sent = 0, i = 0;
    for (const r of recipients) {
      if (i++ > 0) await new Promise((res) => setTimeout(res, 600));  // stay under Resend's ~2/sec rate limit so no recipient gets dropped
      const isStaff = r.role && r.role !== "customer";
      // Each recipient gets THEIR OWN confirm/reschedule token, so their Confirm records THEIR status.
      let changeUrl = "";
      try { if (!cancel && event.id != null && appUrl()) changeUrl = `${appUrl()}/appt/${await makeApptToken(accessId, event.id, r)}`; } catch {}
      const html = renderAppointmentEmail({ verb, event, noun, projectNo: accessId, tech, ctaUrl, changeUrl, internal: isStaff, customerName: custName, recipientName: r.name, now });
      const res = await sendEmail({ to: r.email, subject: isStaff ? staffSubject : custSubject, html, text, attachments, bcc: isStaff ? undefined : await customerCopyBcc(r.email) });
      if (res?.ok || res?.skipped) sent++;
    }
    return { ok: true, sent, recipients: recipients.length };
  } catch (e) {
    console.error(`[email:appointment] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}

// ADT install confirmation → a real calendar INVITE (RSVP) to the customer, reusing the shared
// appointment template + .ics builder. Standalone from the project scheduler (ADT has no project row).
const ADT_WINDOWS = {
  "Morning (8am–12pm)":   { time: "08:00", duration: 240 },
  "Afternoon (12pm–4pm)": { time: "12:00", duration: 240 },
  "Evening (4pm–7pm)":    { time: "16:00", duration: 180 },
};
// ADT quote shared with the customer → a "your quote is ready" email that deep-links straight to the
// Quote stage of their ADT portal (parity with the project-side proposal-ready email). Gated on
// RESEND_API_KEY like every other send.
export async function emailAdtQuoteReady(app) {
  try {
    if (!emailEnabled()) return { ok: false, error: "email-off" };
    if (!app?.email || !app?.adt_id) return { ok: false, error: "no-target" };
    const ctaUrl = `${appUrl()}/adt?id=${encodeURIComponent(app.adt_id)}&open=quote`;
    const payload = {
      heading: "Your ADT quote is ready to review",
      intro: "We’ve put together your monitoring plan and equipment pricing.",
      lines: ["Review your quote, then sign to approve it and we’ll schedule your installation."],
      ctaLabel: "Review Quote",
      ctaUrl,
      footNote: "Reply to this email if you have any questions.",
    };
    return await sendEmail({ to: app.email, subject: "Your ADT quote is ready", html: renderEmail(payload), text: plainText(payload), bcc: await customerCopyBcc(app.email) });
  } catch (e) { return { ok: false, error: e?.message || String(e) }; }
}

export async function sendAdtAppointmentEmail(app, { rescheduling = false, inviteeEmails = [] } = {}) {
  try {
    if (!emailEnabled()) return { ok: false, error: "email-off" };
    if (!app?.email || !app?.schedule_date) return { ok: false, error: "no-target" };
    const { getUserByEmail } = await import("./db.js");
    const w = ADT_WINDOWS[app.schedule_window] || { time: "09:00", duration: 180 };
    const event = {
      id: app.adt_id, date: app.schedule_date, time: w.time, duration: w.duration, kind: "install",
      title: "ADT Security Installation", location: app.address || "",
      notes: `Your ADT security system installation with IOT TECHS.${app.schedule_window ? ` Arrival window: ${app.schedule_window}.` : ""}`,
    };
    // Recipients: the customer (always) + every invited internal member / guest. Each gets THEIR OWN
    // copy — the customer a customer-facing "your appointment is confirmed", internal staff/techs the
    // "you're assigned" version — addressed to them by name. Roles are resolved server-side by email.
    const set = new Map();
    const add = (email, name, role) => {
      const key = String(email || "").trim().toLowerCase();
      if (!key || !key.includes("@") || set.has(key)) return;
      if (!name || !role) { try { const u = getUserByEmail(key); if (u) { name = name || u.name || u.username || ""; role = role || u.role || ""; } } catch {} }
      set.set(key, { email: String(email).trim(), name: name || "", role: role || "" });
    };
    add(app.email, app.name, "customer");
    (Array.isArray(inviteeEmails) ? inviteeEmails : []).forEach((e) => add(e));
    const recipients = [...set.values()];

    const method = "REQUEST";
    // Opt-in RSVP scraping (dormant unless RSVP_INBOUND_DOMAIN is set): route the organizer to a
    // signed rsvp+<token>@domain so a Yes/No/Maybe reply maps back to this ADT install.
    let organizerEmail = fromEmailOnly(), icsScope = "";
    try {
      const rsvpDomain = secretValue("RSVP_INBOUND_DOMAIN");
      if (rsvpDomain && app.adt_id) {
        const { makeRsvpToken } = await import("./auth.js");
        organizerEmail = `rsvp+${await makeRsvpToken(`adt:${app.adt_id}`, app.adt_id)}@${rsvpDomain}`;
        icsScope = `adt-${app.adt_id}`;
      }
    } catch {}
    const ics = buildAppointmentIcs(event, { method, organizerEmail, attendees: recipients.map((r) => ({ email: r.email, name: r.name })), sequence: rescheduling ? 1 : 0, accessId: icsScope });
    const attachments = [{ filename: "invite.ics", content: Buffer.from(ics, "utf8").toString("base64"), content_type: `text/calendar; method=${method}; charset=utf-8` }];
    const ctaUrl = `${appUrl()}/adt?id=${encodeURIComponent(app.adt_id)}`;

    let customerEmailed = false, sent = 0, i = 0;
    for (const r of recipients) {
      if (i++ > 0) await new Promise((res) => setTimeout(res, 600));   // stay under Resend's ~2/sec rate limit
      const isStaff = !!(r.role && r.role !== "customer");
      const html = renderAppointmentEmail({
        verb: rescheduling ? "updated" : "scheduled", event, noun: "installation",
        projectNo: app.adt_id, tech: "", ctaUrl, changeUrl: null,
        internal: isStaff, customerName: app.name || "", recipientName: r.name || "",
      });
      const subject = isStaff
        ? (rescheduling ? `Assignment rescheduled — ADT install (${app.adt_id})` : `You're assigned — ADT install (${app.adt_id})`)
        : (rescheduling ? "Updated: your ADT installation was rescheduled" : "Your ADT installation is confirmed");
      const res = await sendEmail({ to: r.email, subject, html, attachments });
      if (res?.ok || res?.skipped) sent++;
      if (r.role === "customer") customerEmailed = !!res?.ok;
    }
    // `emailed` reflects the CUSTOMER's send specifically (that's what the "emailed to the customer" note means).
    return { ok: sent > 0, emailed: customerEmailed, sent };
  } catch (e) {
    console.error(`[email:adt-appt] ${e?.message || e}`);
    return { ok: false, error: "exception" };
  }
}
