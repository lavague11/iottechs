import crypto from "node:crypto";
import { cookies } from "next/headers";
import { parseAccessToken, parseSvcToken } from "../../../lib/auth";
import { getSessionUser } from "../../../lib/session";
import { insertMedia, customerOwnsProjectAccount, getTicketById, getTicketsForCustomer, getUserById, addTicketAttachment } from "../../../lib/db";
import { processImage } from "../../../lib/media-process";
import { can } from "../../../lib/roles";
import { validateTicketGrant } from "../../../lib/ticket-access";
import { allowedTicketFile, fileRefusal } from "../../../lib/ticket-files";

// HEIC-safe photo upload. iPhones shoot HEIC (HEVC), which most browsers can't decode, so we optimize
// uploads to a resized JPEG server-side (lib/media-process) and hand back a plain /api/media/:id URL the
// tools store instead of a multi-MB base64 data-URL. The optimizer (sharp) is OPTIONAL: when the host's
// native binary is missing or chokes, a web-safe image (PNG/JPEG/GIF/WebP — e.g. a bug screenshot) is
// stored as-is rather than 422ing; only HEIC truly needs conversion, done with pure-JS heic-convert.
export const runtime = "nodejs";

const MAX_BYTES = 30 * 1024 * 1024;   // 30MB raw upload cap (a HEIC is ~2–3MB; leaves headroom)

// Uploads are staff-only (surveyors/office). Customers view but never upload.
// Returns { name, role, accessId } — accessId is set for a project-PIN grant (the upload is then
// scoped to that project); role "applicant" is a hiring candidate (never a project upload).
async function principal() {
  const user = await getSessionUser();
  if (user?.id) return { name: user.name || user.role || "staff", role: user.role, accessId: null, userId: user.id, email: user.email };
  const jar = await cookies();
  const acc = jar.get("iot_access")?.value;
  const at = acc ? await parseAccessToken(acc) : null;
  if (at?.role && at.role !== "customer") return { name: at.role, role: at.role, accessId: at.accessId };   // tech/staff via PIN
  if (at?.accessId) return { name: "customer", role: "customer", accessId: at.accessId };                   // customer via project PIN — restricted uploads only (check photos)
  const appTok = jar.get("iot_app")?.value;                 // a hiring candidate uploading their own compliance docs
  const ap = appTok ? await parseSvcToken(appTok) : null;
  if (ap?.svcId) return { name: `applicant:${ap.svcId}`, role: "applicant", accessId: null, appId: ap.svcId };
  return null;
}
async function principalName() { return (await principal())?.name || null; }
// Media kinds that count toward something (install photos gate a lifecycle step) must be declared.
const PROJECT_KINDS = new Set(["install", "install-issue", "survey-view", "survey", "survey-bg", "camera", "device", "mockup", "bug", "note", "site"]);
const UPLOAD_ROLES = new Set(["admin", "manager", "sales", "tech"]);

// Ticket attachments (docs/ticketing.md §8). A ticket is not a project, so it gets its own scope and
// its own authorization — three principals and nobody else:
//   • staff who may write to the thread (`ticket.reply`);
//   • a signed-in customer, on THEIR OWN ticket, by the same resolver their list uses;
//   • a public requester holding that ticket's grant (§9), which is the only credential they have.
// Returns the ticket, or null. What may be uploaded is lib/ticket-files.js — ONE list, shared with
// the file picker, so the client cannot offer what the server would refuse.
async function ticketUploadTarget(p, ticketId, token) {
  // A grant decides WHICH ticket by itself — the form does not get a vote. That is not only tidier:
  // the customer-facing view is a whitelist with no numeric id in it (lib/ticket-status.js
  // customerTicketView), so a requester reading their thread through a link has no id to send, and
  // an id they COULD send would be one more thing to have to distrust.
  if (token) {
    const v = validateTicketGrant(token);
    return v.ok ? getTicketById(v.ticketId) : null;
  }
  const ticket = ticketId ? getTicketById(ticketId) : null;
  if (!ticket) return null;
  if (p.role && p.role !== "customer" && p.role !== "applicant" && can(p.role, "ticket.reply")) return ticket;
  if (p.role === "customer" && p.userId) {
    const u = getUserById(p.userId);
    const mine = u && getTicketsForCustomer({ userId: u.id, email: u.email, phone: u.phone }).some((t) => Number(t.id) === Number(ticket.id));
    if (mine) return ticket;
  }
  return null;
}

export async function POST(req) {
  // The form is read FIRST because one principal has no session at all: a public ticket requester,
  // whose only credential is the grant token they were emailed, which arrives in the form.
  let form;
  try { form = await req.formData(); }
  catch { return Response.json({ ok: false, error: "expected multipart form-data" }, { status: 400 }); }

  const file = form.get("file");
  const projectAccessId = form.get("project") || null;
  const kind = form.get("kind") || null;
  const ticketId = form.get("ticket") || null;
  const grantToken = form.get("t") || null;

  const p = (await principal()) || (String(kind) === "ticket" && grantToken ? { name: "requester", role: "requester", accessId: null } : null);
  const who = p?.name || null;
  if (!who) return Response.json({ ok: false, error: "unauthorized" }, { status: 403 });

  // ---- Ticket attachment (docs/ticketing.md §8) -------------------------------------------------
  // Its own branch, and it RETURNS: a ticket is not a project, so none of the project scoping below
  // applies to it, and nothing about a ticket upload should fall through into that logic.
  if (String(kind) === "ticket") {
    const ticket = await ticketUploadTarget(p, ticketId, grantToken);
    if (!ticket) return Response.json({ ok: false, error: "unauthorized" }, { status: 403 });
    if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") return Response.json({ ok: false, error: "no file" }, { status: 400 });
    const mime = String(file.type || "").toLowerCase();
    // Video is refused (§8, §13) — with the way forward, not a shrug.
    if (!allowedTicketFile(mime)) return Response.json({ ok: false, error: fileRefusal(mime) }, { status: 422 });
    const raw = Buffer.from(await file.arrayBuffer());
    if (!raw.length) return Response.json({ ok: false, error: "empty file" }, { status: 400 });
    if (raw.length > MAX_BYTES) return Response.json({ ok: false, error: "file too large" }, { status: 413 });

    let bytes = raw, outMime = mime, w = null, h = null;
    if (mime !== "application/pdf") {
      // Images keep the HEIC/resize path, so a phone photo arrives viewable. A PDF is stored as-is.
      try { const img = await processImage(raw, file.name, file.type); bytes = img.bytes; outMime = img.mime; w = img.w; h = img.h; }
      catch (e) { return Response.json({ ok: false, error: "could not read that image: " + (e?.message || e) }, { status: 422 }); }
    }
    const mediaId = crypto.randomBytes(16).toString("hex");
    try {
      insertMedia({ id: mediaId, projectAccessId: null, kind: "ticket", mime: outMime, bytes, w, h, createdBy: who });
      const id = addTicketAttachment({
        ticket_id: ticket.id, media_id: mediaId, filename: file.name, mime: outMime, bytes: bytes.length,
        uploaded_by_id: p.userId || null, uploaded_by_name: p.role === "requester" ? (ticket.requester_name || "Customer") : who,
        uploaded_by_role: p.role === "requester" ? "customer" : p.role,
      });
      // The URL is the GATED route, never /api/media/<id>: that one serves by link alone.
      return Response.json({ ok: true, id, url: `/api/ticket-file/${id}`, name: file.name || "Attachment", mime: outMime, bytes: bytes.length });
    } catch (e) {
      return Response.json({ ok: false, error: "store failed: " + (e?.message || e) }, { status: 500 });
    }
  }
  // A customer may upload ONE thing only: a payment check photo, scoped to THEIR OWN project (kind
  // "check-photo"). Everything else from a customer is refused — /api/media is not a general image host.
  if (p.role === "customer") {
    if (!projectAccessId || String(kind) !== "check-photo") return Response.json({ ok: false, error: "unauthorized" }, { status: 403 });
    const owns = p.accessId
      ? String(p.accessId).toUpperCase() === String(projectAccessId).toUpperCase()
      : customerOwnsProjectAccount(projectAccessId, { userId: p.userId, email: p.email });
    if (!owns) return Response.json({ ok: false, error: "not your project" }, { status: 403 });
  } else if (projectAccessId) {
    // Project scoping: an applicant never uploads to a project; a PIN grant only to ITS project; a
    // declared kind only (kind "install" feeds a lifecycle fact). Readonly/vendor never upload.
    if (p.role === "applicant") {
      // A candidate's compliance docs are keyed by THEIR application id and a compliance:* kind only.
      if (String(projectAccessId) !== String(p.appId) || !/^compliance:/.test(String(kind || ""))) return Response.json({ ok: false, error: "unauthorized" }, { status: 403 });
    } else {
      if (!UPLOAD_ROLES.has(p.role)) return Response.json({ ok: false, error: "unauthorized" }, { status: 403 });
      if (p.accessId && String(p.accessId).toUpperCase() !== String(projectAccessId).toUpperCase()) return Response.json({ ok: false, error: "not your project" }, { status: 403 });
      if (kind && !PROJECT_KINDS.has(String(kind))) return Response.json({ ok: false, error: "unknown kind" }, { status: 400 });
    }
  }
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
    return Response.json({ ok: false, error: "no file" }, { status: 400 });
  }

  const buf = Buffer.from(await file.arrayBuffer());
  if (!buf.length) return Response.json({ ok: false, error: "empty file" }, { status: 400 });
  if (buf.length > MAX_BYTES) return Response.json({ ok: false, error: "file too large" }, { status: 413 });

  // Video: a SOP step can hold a short clip (played, never AI-enhanced). Stored raw (no image pipeline).
  // Only for a signed-in staff upload with no project scope (the SOP Builder path) — project/customer/
  // applicant uploads stay image-only. Capped tighter than images since BLOBs live in the DB.
  const isVideo = typeof file.type === "string" && file.type.startsWith("video/");
  if (isVideo) {
    const allowVideo = !projectAccessId && ["admin", "manager", "sales", "tech"].includes(p.role);
    if (!allowVideo) return Response.json({ ok: false, error: "videos not allowed here" }, { status: 422 });
    if (buf.length > 25 * 1024 * 1024) return Response.json({ ok: false, error: "video too large (25MB max)" }, { status: 413 });
    const id = crypto.randomBytes(16).toString("hex");
    try { insertMedia({ id, projectAccessId: null, kind: "sop-video", mime: file.type, bytes: buf, w: null, h: null, createdBy: who }); }
    catch (e) { return Response.json({ ok: false, error: "store failed: " + (e?.message || e) }, { status: 500 }); }
    return Response.json({ ok: true, id, url: `/api/media/${id}`, video: true });
  }

  let img;
  try { img = await processImage(buf, file.name, file.type); }
  catch (e) { console.error("[media] could not process image:", e?.message || e); return Response.json({ ok: false, error: "could not decode image: " + (e?.message || e) }, { status: 422 }); }

  const id = crypto.randomBytes(16).toString("hex");
  try {
    insertMedia({ id, projectAccessId, kind, mime: img.mime, bytes: img.bytes, w: img.w, h: img.h, createdBy: who });
  } catch (e) {
    return Response.json({ ok: false, error: "store failed: " + (e?.message || e) }, { status: 500 });
  }
  return Response.json({ ok: true, id, url: `/api/media/${id}`, w: img.w, h: img.h });
}
