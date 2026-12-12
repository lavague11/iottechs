// docs/ticketing.md §8 — phase 6. Files on a ticket: a ticket scope `media` has no column for, three
// principals who may upload or read one, and a gate instead of a bearer id.
//
// Every write lands in a THROWAWAY DB_DIR, set before lib/db.js is imported.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_DIR = mkdtempSync(path.join(tmpdir(), "tkt-att-"));
process.env.EMAIL_DISABLED = "1";

import { sanitizeTicket, customerTicketView } from "../lib/ticket-status.js";
import { fileUrl, isImage, fileSize, MAX_FILES, allowedTicketFile, fileRefusal, TICKET_FILE_MIMES } from "../lib/ticket-files.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const code = (p) => read(p).split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
const upload = read("../app/api/media/route.js");
const serve = read("../app/api/ticket-file/[id]/route.js");
const dbSrc = read("../lib/db.js");
const attach = read("../app/components/ticket-attach.jsx");

test("a ticket file is served through a GATE — no media id is a bearer token", () => {
  // /api/media/<id> is public-by-link on purpose. A support attachment must not ride on that.
  assert.match(read("../app/api/media/[id]/route.js"), /public-by-link/, "the public route still says what it is");
  assert.ok(!/\/api\/media\/[^"]/.test(code("../app/components/ticket-attach.jsx")), "the client never links a media id");
  assert.match(read("../lib/ticket-files.js"), /\/api\/ticket-file\/\$\{f\.id\}/, "one gated URL, keyed by the ATTACHMENT id");
  assert.equal(fileUrl({ id: 4, media_id: "deadbeef" }).includes("deadbeef"), false, "built from the attachment id alone");
  assert.match(upload, /url: `\/api\/ticket-file\/\$\{id\}`/, "and the upload hands back the gated URL");
  // The whitelist the customer's browser receives carries no media id either.
  const view = customerTicketView({
    ticket_no: "TKT-1009", subject: "Beeping", status: "open", created_at: "x", updated_at: "y",
    messages: [{ id: 1, author_role: "customer", body: "see photo", internal: 0, created_at: "x",
      files: [{ id: 4, media_id: "deadbeefdeadbeefdeadbeefdeadbeef", filename: "door.jpg", mime: "image/jpeg", bytes: 2048 }] }],
  });
  const json = JSON.stringify(view);
  assert.ok(!json.includes("deadbeef"), "the media id reached the customer's browser");
  assert.deepEqual(view.messages[0].files, [{ id: 4, name: "door.jpg", mime: "image/jpeg", bytes: 2048 }]);
});

test("the gate re-checks on every request, and refuses by NOT FINDING", () => {
  assert.match(serve, /getTicketAttachment\(params\?\.id\)/);
  assert.match(serve, /can\(u\.role, "ticket\.queue\.view"\)/, "staff who may read the queue");
  assert.match(serve, /getTicketsForCustomer\(\{ userId: u\.id, email: u\.email, phone: u\.phone \}\)/,
    "a signed-in customer, by the same resolver their list uses");
  assert.match(serve, /validateTicketGrant\(token\)[\s\S]{0,120}Number\(v\.ticketId\) === Number\(att\.ticket_id\)/,
    "a grant is valid for ITS ticket only");
  assert.match(serve, /if \(!allowed\) return notFound\(\)/, "a refusal would confirm the file exists");
  assert.match(serve, /"Cache-Control": "private, no-store"/, "a shared machine keeps nobody's support photos");
  assert.match(serve, /"X-Content-Type-Options": "nosniff"/);
  assert.match(serve, /export const dynamic = "force-dynamic"/, "never cached as a static route");
});

test("upload: three principals, and a public requester has no session at all", () => {
  const at = upload.indexOf("async function ticketUploadTarget(");
  const body = upload.slice(at, upload.indexOf("\n}", at));
  assert.match(body, /can\(p\.role, "ticket\.reply"\)/, "staff who may write to the thread");
  assert.match(body, /getTicketsForCustomer\(/, "a signed-in customer on their own ticket");
  // A grant decides WHICH ticket by itself. The customer-facing view is a whitelist with no numeric
  // id in it, so a requester reading through a link has no id to send — and an id they COULD send
  // would be one more thing to distrust. Found by live testing: the grant page uploaded nothing
  // until the token, rather than the form, named the ticket.
  assert.match(body, /if \(token\) \{[\s\S]{0,160}return v\.ok \? getTicketById\(v\.ticketId\) : null;/,
    "the token names the ticket; the form does not get a vote");
  assert.ok(body.indexOf("if (token) {") < body.indexOf("const ticket = ticketId ?"),
    "and it is decided before the form's id is even read");
  assert.match(body, /return null/, "and nobody else");
  // The form must be read BEFORE the principal, because the requester's credential is IN the form.
  assert.ok(upload.indexOf("form = await req.formData()") < upload.indexOf("const p = (await principal())"),
    "a grant-only uploader would otherwise be rejected before their token was ever read");
  // A ticket upload must not fall through into the project scoping below it.
  const branch = upload.indexOf('if (String(kind) === "ticket") {');
  assert.ok(branch > 0 && branch < upload.indexOf('if (p.role === "customer") {'), "the ticket branch comes first");
  assert.match(upload.slice(branch, upload.indexOf('if (p.role === "customer") {')), /return Response\.json\(\{ ok: true/, "and returns");
});

test("images and PDF only — video is refused with a way forward, not a shrug", () => {
  // ONE list, shared by the route and the file picker, so the client cannot offer what the server
  // would refuse. A 30MB cap makes video useless and a SQLite BLOB is the wrong home for it anyway.
  assert.deepEqual([...TICKET_FILE_MIMES], ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", "application/pdf"]);
  assert.equal(allowedTicketFile("IMAGE/JPEG"), true, "a browser's casing is not the customer's problem");
  assert.equal(allowedTicketFile("video/mp4"), false);
  assert.equal(allowedTicketFile(""), false);
  assert.match(fileRefusal("video/quicktime"), /send a photo, or call us/, "a refusal gives them the way forward");
  assert.equal(fileRefusal("application/zip"), "only images and PDFs");
  assert.match(upload, /if \(!allowedTicketFile\(mime\)\) return Response\.json\(\{ ok: false, error: fileRefusal\(mime\) \}, \{ status: 422 \}\)/);
  assert.match(read("../app/components/ticket-attach.jsx"), /accept=\{TICKET_FILE_ACCEPT\}/, "the picker offers the same set");
  // An image still goes through the HEIC/resize path; a PDF is stored as it arrived.
  assert.match(upload, /if \(mime !== "application\/pdf"\) \{[\s\S]{0,200}processImage\(raw, file\.name, file\.type\)/);
  assert.match(upload, /insertMedia\(\{ id: mediaId, projectAccessId: null, kind: "ticket"/, "a ticket is not a project");
});

test("an attachment on an INTERNAL note is stripped by the same rule as the note", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Files", status: "new", audience: "admin,manager,customer", body: "my camera is black" });
  const open = db.getTicketById(id).messages[0].id;
  const pub = db.addTicketAttachment({ ticket_id: id, media_id: "a".repeat(32), filename: "door.jpg", mime: "image/jpeg", bytes: 100, uploaded_by_name: "Jane", uploaded_by_role: "customer" });
  db.claimTicketAttachments(id, open, [pub]);

  const noteId = db.addTicketMessage(id, { author_name: "Carlos", author_role: "admin", body: "internal", internal: 1 });
  const secret = db.addTicketAttachment({ ticket_id: id, media_id: "b".repeat(32), filename: "margins.pdf", mime: "application/pdf", bytes: 200, uploaded_by_name: "Carlos", uploaded_by_role: "admin" });
  db.claimTicketAttachments(id, noteId, [secret]);

  const full = db.getTicketById(id);
  assert.equal(full.messages.find((m) => m.id === open).files.length, 1, "files ride on their message");
  assert.equal(full.messages.find((m) => m.id === noteId).files[0].filename, "margins.pdf");

  // The customer read: the note goes, and its file goes with it — one rule, not two.
  const safe = sanitizeTicket(full, "customer");
  assert.equal(safe.messages.length, 1);
  assert.ok(!JSON.stringify(safe).includes("margins.pdf"), "the note's attachment reached the customer");
  assert.ok(JSON.stringify(customerTicketView(full)).includes("door.jpg"), "their own file is still theirs");
  // Staff still see both.
  assert.equal(sanitizeTicket(full, "admin").messages.length, 2);
});

test("an upload is bound to ONE message, on its own ticket, once", async () => {
  const db = await import("../lib/db.js");
  const a = db.createTicket({ subject: "Mine", status: "new", audience: "admin", body: "x" });
  const b = db.createTicket({ subject: "Theirs", status: "new", audience: "admin", body: "y" });
  const msgA = db.getTicketById(a).messages[0].id;
  const fileB = db.addTicketAttachment({ ticket_id: b, media_id: "c".repeat(32), filename: "theirs.jpg", mime: "image/jpeg", bytes: 10 });

  assert.equal(db.claimTicketAttachments(a, msgA, [fileB]), 0, "another thread's upload cannot be stapled on");
  assert.equal(db.getTicketAttachment(fileB).message_id, null);

  const fileA = db.addTicketAttachment({ ticket_id: a, media_id: "d".repeat(32), filename: "mine.jpg", mime: "image/jpeg", bytes: 10 });
  assert.equal(db.claimTicketAttachments(a, msgA, [fileA]), 1);
  assert.equal(db.claimTicketAttachments(a, msgA, [fileA]), 0, "already bound — never moved again");
  assert.equal(db.claimTicketAttachments(a, msgA, []), 0);

  // Unbound uploads never render: an author who attached a file and then walked away published nothing.
  assert.equal(db.getTicketAttachments(b).length, 0, "abandoned upload");
  assert.equal(db.getTicketAttachments(a).length, 1);
  // And a thread read never drags the bytes through memory.
  assert.ok(!("bytes" in db.getTicketAttachments(a)[0]) || typeof db.getTicketAttachments(a)[0].bytes === "number",
    "`bytes` is a SIZE here, never the blob");
});

test("removing an attachment voids it — the row and the bytes stay", async () => {
  const db = await import("../lib/db.js");
  const id = db.createTicket({ subject: "Void me", status: "new", audience: "admin", body: "x" });
  const msg = db.getTicketById(id).messages[0].id;
  const f = db.addTicketAttachment({ ticket_id: id, media_id: "e".repeat(32), filename: "gone.jpg", mime: "image/jpeg", bytes: 10 });
  db.claimTicketAttachments(id, msg, [f]);
  assert.equal(db.getTicketAttachments(id).length, 1);

  assert.deepEqual(db.voidTicketAttachment(f, { name: "Ahmed" }), { ok: true });
  assert.equal(db.getTicketAttachments(id).length, 0, "it stops being served");
  assert.equal(db.getTicketAttachment(f), null, "and the gate can no longer resolve it");
  assert.ok(db.sqliteHandle().prepare("SELECT 1 FROM ticket_attachments WHERE id = ?").get(f), "but the row is KEPT — archive, not delete");
  assert.ok(db.getTicketEvents(id).some((e) => e.kind === "attach" && /gone\.jpg/.test(e.detail || "")), "and it is in the history");
  assert.match(db.voidTicketAttachment(999999, {}).error, /not found/i);

  // Only admin and manager may remove one.
  const acts = read("../app/tickets/actions.js");
  const at = acts.indexOf("export async function voidTicketAttachmentAction(");
  assert.match(acts.slice(at, acts.indexOf("\n}", at)), /\["admin", "manager"\]\.includes\(actor\.role\)/);
});

test("the table is the ticket scope media has no column for", () => {
  assert.match(dbSrc, /CREATE TABLE IF NOT EXISTS ticket_attachments/);
  assert.match(dbSrc, /media_id    TEXT NOT NULL UNIQUE/, "one attachment row per stored blob");
  assert.match(dbSrc, /CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket/);
  // The file name is kept here because `media` does not keep one.
  assert.match(dbSrc, /filename    TEXT/);
});

test("the client helpers: one gated URL, a cap, and readable sizes", () => {
  assert.equal(fileUrl({ id: 7 }), "/api/ticket-file/7");
  assert.equal(fileUrl({ id: 7 }, "tok en"), "/api/ticket-file/7?t=tok%20en", "the grant is encoded, not pasted");
  assert.equal(isImage("image/png"), true);
  assert.equal(isImage("application/pdf"), false);
  assert.equal(fileSize(900), "900 B");
  assert.equal(fileSize(2048), "2 KB");
  assert.equal(fileSize(3 * 1024 * 1024), "3.0 MB");
  assert.ok(MAX_FILES >= 1 && MAX_FILES <= 10);
  // Icon-only attach, per the design constitution's label ladder.
  assert.match(attach, /aria-label="Attach" title="Attach"/);
  assert.ok(!/>Attach</.test(attach), "a paperclip does not need the word next to it");
});

test("a photo with no words is a reply, on both sides of the thread", () => {
  for (const p of ["../app/components/ticket-thread.jsx", "../app/tickets/[id]/ticket-detail-client.jsx"]) {
    const src = read(p);
    assert.match(src, /if \(!msg\.trim\(\) && !up\.ids\.length\) return;/, `${p} still demands words`);
    assert.match(src, /disabled=\{pending \|\| up\.busy \|\| \(!msg\.trim\(\) && !up\.ids\.length\)\}/);
    assert.match(src, /<MessageFiles files=\{m\.files\}/, `${p} does not render what arrived`);
  }
  // The customer's thread passes the grant through to the file URLs; the staff one has no token.
  assert.match(read("../app/components/ticket-thread.jsx"), /<MessageFiles files=\{m\.files\} token=\{token\} \/>/);
});
