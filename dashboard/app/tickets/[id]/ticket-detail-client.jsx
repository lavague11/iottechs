"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AdminShell from "../../components/admin-shell";
import ConfirmDialog from "../../components/confirm-dialog";
import { can } from "../../../lib/roles";
import { TICKET_STATUSES, ticketStatusKey, ticketStatusLabel, ticketIsOpen, ticketOwes, ticketDaysSince, ticketCloseReasonLabel } from "../../../lib/ticket-status";
import { TICKET_CATEGORIES, ticketCategoryKey } from "../../../lib/ticket-intake";
import { postMessageAction, updateTicketAction, deleteTicketAction, voidTicketAttachmentAction, convertToServiceCallAction } from "../actions";
import { SVC_CATEGORIES, DEFAULT_SVC_CATEGORY, canConvert, convertBlocker } from "../../../lib/ticket-convert";
import { AttachButton, PendingFiles, MessageFiles, useTicketUpload, TICKET_ATTACH_CSS } from "../../components/ticket-attach";

const PRIORITIES = [["urgent", "Urgent"], ["medium", "Medium"], ["low", "Low"]];
const AUDIENCE   = [["admin", "Admin"], ["manager", "Manager"], ["sales", "Sales"], ["tech", "Tech"], ["customer", "Customer"]];
// What Send does. One control, three one-word modes — the only way to write an internal note, so
// a note is always a deliberate act and a reply is always the default (docs/ticketing.md §7).
const MODES = [["reply", "Reply"], ["ask", "Ask"], ["note", "Note"]];

function fmt(ts) {
  if (!ts) return "";
  return new Date((ts.includes("T") ? ts : ts.replace(" ", "T")) + "Z").toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
}
const initials = (n) => (n || "?").split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase();
const ROLE_BG = { admin: "#faf4e8", manager: "#eef1ff", sales: "#f3eeff", tech: "#e7f6ec", customer: "#f0f2f7" };

export default function TicketDetailClient({ user, alerts, ticket, staff }) {
  const router = useRouter();
  const [pending, startTx] = useTransition();
  const [msg, setMsg]       = useState("");
  const [mode, setMode]     = useState("reply");
  const [status, setStatus] = useState(ticketStatusKey(ticket.status));
  // The ladder moves SERVER-side: an Ask sends the ticket to Pending without this component asking
  // for it. Re-sync the select from the row whenever the refreshed row disagrees, so the sidebar
  // never shows a status the database has already left behind.
  const [seenStatus, setSeenStatus] = useState(ticket.status);
  if (seenStatus !== ticket.status) { setSeenStatus(ticket.status); setStatus(ticketStatusKey(ticket.status)); }
  const [priority, setPriority] = useState(ticket.priority);
  const [category, setCategory] = useState(ticketCategoryKey(ticket.category));
  const [assignee, setAssignee] = useState(ticket.assignee_id ? String(ticket.assignee_id) : "");
  const [audience, setAudience] = useState(new Set(ticket.audienceList));
  const [err, setErr] = useState("");
  const [savedFlash, setSavedFlash] = useState("");
  const [confirmSolve, setConfirmSolve] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const canManage = ["admin", "manager", "sales", "tech"].includes(user.role);
  const canAudience = ["admin", "manager"].includes(user.role);
  const canDelete = ["admin", "manager"].includes(user.role);
  const canNote = can(user.role, "ticket.internal.write");
  const canRemoveFile = ["admin", "manager"].includes(user.role);
  // Triage decides there is a job; a tech does the work (docs/ticketing.md §2).
  const canConvertIt = ["admin", "manager", "sales"].includes(user.role);
  const [svcOpen, setSvcOpen] = useState(false);
  const [svcCat, setSvcCat] = useState(DEFAULT_SVC_CATEGORY);
  const up = useTicketUpload({ ticketId: ticket.id });

  // `new` is the intake state — nobody sets it by hand, so it only appears while it is the truth.
  const statusOptions = TICKET_STATUSES.filter((s) => s.key !== "new" || status === "new");

  function doDelete() {
    setErr("");
    startTx(async () => {
      const res = await deleteTicketAction(ticket.id);
      if (res.error) { setErr(res.error); setConfirmDelete(false); }
      else router.push("/tickets");
    });
  }

  function flash(t) { setSavedFlash(t); setTimeout(() => setSavedFlash(""), 1800); }

  function send(e) {
    e.preventDefault();
    // A photo on its own is a reply; a note with only a file attached is a note.
    if (!msg.trim() && !up.ids.length) return;
    setErr("");
    startTx(async () => {
      const res = await postMessageAction(ticket.id, msg, { internal: mode === "note", ask: mode === "ask", attachments: up.ids });
      if (res.error) setErr(res.error);
      else { setMsg(""); setMode("reply"); up.reset(); router.refresh(); }
    });
  }
  function openServiceCall() {
    setErr("");
    startTx(async () => {
      const res = await convertToServiceCallAction(ticket.id, { category: svcCat, priority: ticket.priority });
      if (res.error) { setErr(res.error); setSvcOpen(false); }
      else router.push(`/service-calls/${res.svcId}`);
    });
  }
  function removeFile(id) {
    setErr("");
    startTx(async () => {
      const res = await voidTicketAttachmentAction(ticket.id, id);
      if (res.error) setErr(res.error);
      else router.refresh();
    });
  }
  function saveField(fields, label) {
    setErr("");
    startTx(async () => {
      const res = await updateTicketAction(ticket.id, fields);
      if (res.error) setErr(res.error);
      else { flash(label); router.refresh(); }
    });
  }
  function onStatus(v, reason) { setStatus(v); saveField({ status: v, ...(reason ? { close_reason: reason } : {}) }, "Status updated"); }
  function onPriority(v) { setPriority(v); saveField({ priority: v }, "Priority updated"); }
  function onCategory(v) { setCategory(v); saveField({ category: v }, "Category updated"); }
  function onAssignee(v) {
    setAssignee(v);
    const s = staff.find((x) => String(x.id) === v);
    saveField({ assignee_id: v ? Number(v) : null, assignee_name: s ? s.name : null }, "Assignee updated");
  }
  function toggleAud(role) {
    const next = new Set(audience);
    if (next.has(role)) next.delete(role); else next.add(role);
    setAudience(next);
    saveField({ audience: [...next].join(",") }, "Visibility updated");
  }

  const done = !ticketIsOpen(status);
  const owes = ticketOwes(status);
  const waiting = status === "pending" ? ticketDaysSince(ticket.awaiting_since) : null;

  return (
    <AdminShell user={user} alerts={alerts} active="tickets">
      <div className="apx-wrap">
        <Link href="/tickets" className="more" style={{ display: "inline-block", margin: "18px 0 6px" }}>← All tickets</Link>

        <div className="page-head" style={{ paddingTop: 4 }}>
          <h1>{ticket.subject}</h1>
          <div className="ph-sub">
            {ticket.ticket_no && <><b className="tk-no">{ticket.ticket_no}</b>{" · "}</>}
            {ticket.requester_name || ticket.project_customer || ticket.opened_by_name}
            {ticket.requester_phone && <> · <a href={`tel:${ticket.requester_phone}`} className="idlink">{ticket.requester_phone}</a></>}
            {ticket.requester_email && <> · <a href={`mailto:${ticket.requester_email}`} className="idlink">{ticket.requester_email}</a></>}
            {ticket.access_id && <> · <Link href={`/project/${ticket.access_id}`} className="idlink">{ticket.access_id} →</Link></>}
            {!ticket.requester_name && <>{" · "}opened by <b style={{ textTransform: "capitalize" }}>{ticket.opened_by_name} ({ticket.opened_by_role})</b></>}
          </div>
        </div>

        <div className="tk-grid">
          {/* Conversation */}
          <div className="panel">
            <div className="panel-head"><h3>Conversation</h3><span className="chip">{ticket.messages.length} message{ticket.messages.length === 1 ? "" : "s"}</span></div>
            <div className="tk-thread">
              {ticket.messages.length === 0 && <div className="empty">No messages yet.</div>}
              {ticket.messages.map((m) => {
                const mine = m.author_id === user.id;
                return (
                  <div key={m.id} className={`tk-msg${mine ? " mine" : ""}${m.internal ? " note" : ""}`}>
                    <div className="tk-av" style={{ background: ROLE_BG[m.author_role] || "var(--bg-tint)" }}>{initials(m.author_name)}</div>
                    <div className="tk-bubble">
                      <div className="tk-meta"><b>{m.author_name || "—"}</b> <span className="tk-role">{m.author_role}</span> · {fmt(m.created_at)}{m.internal ? <span className="tk-tag">Note</span> : null}</div>
                      <div className="tk-body">{m.body}</div>
                      {/* Removing an attachment is admin/manager only, and voids rather than erases. */}
                      <MessageFiles files={m.files} onVoid={canRemoveFile ? removeFile : null} />
                    </div>
                  </div>
                );
              })}
            </div>
            <form className={`tk-compose${mode === "note" ? " noting" : ""}`} onSubmit={send}>
              {canNote && (
                <div className="tk-modes">
                  {MODES.map(([k, lbl]) => (
                    <button key={k} type="button" className={mode === k ? "on" : ""} onClick={() => setMode(k)} disabled={pending}>{lbl}</button>
                  ))}
                </div>
              )}
              <div className="tk-row">
                <textarea className="apx-input" rows={2} value={msg} onChange={(e) => setMsg(e.target.value)}
                  placeholder={mode === "note" ? "Staff only" : mode === "ask" ? "What do you need from them?" : done ? "Reopen to reply, or just add a note…" : "Write a reply…"} />
                <AttachButton onPick={up.add} disabled={pending || up.busy} />
                <button className="btn btn-gold" type="submit" disabled={pending || up.busy || (!msg.trim() && !up.ids.length)}>
                  {pending ? "Sending…" : up.busy ? "Uploading…" : "Send"}
                </button>
              </div>
              <PendingFiles up={up} />
            </form>
            {(err || up.err) && <div style={{ padding: "0 18px 14px", color: "var(--red)", fontSize: ".85rem" }}>{err || up.err}</div>}
          </div>

          {/* Management sidebar */}
          <div className="panel" style={{ alignSelf: "start" }}>
            <div className="panel-head"><h3>Manage</h3>{savedFlash && <span className="save-flash">{savedFlash}</span>}</div>
            <div className="tk-manage">
              <label className="tk-f"><span>Status</span>
                <select className="usel" value={status} onChange={(e) => onStatus(e.target.value, e.target.value === "closed" ? "answered" : undefined)} disabled={!canManage || pending}>
                  {statusOptions.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                </select>
              </label>
              {/* Who owes the next move — the one fact the ladder exists to carry. */}
              <div className="tk-owes">
                {owes === "us" ? "Waiting on us" : owes === "customer" ? `Waiting on the customer${waiting > 0 ? ` · ${waiting}d` : ""}` : ticketStatusLabel(status)}
                {done && ticket.close_reason ? ` · ${ticketCloseReasonLabel(ticket.close_reason)}` : ""}
              </div>
              <label className="tk-f"><span>Category</span>
                <select className="usel" value={category} onChange={(e) => onCategory(e.target.value)} disabled={!canManage || pending}>
                  {TICKET_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
              </label>
              <label className="tk-f"><span>Priority</span>
                <select className="usel" value={priority} onChange={(e) => onPriority(e.target.value)} disabled={!canManage || pending}>
                  {PRIORITIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </label>
              <label className="tk-f"><span>Assignee</span>
                <select className="usel" value={assignee} onChange={(e) => onAssignee(e.target.value)} disabled={!canManage || pending}>
                  <option value="">Unassigned</option>
                  {staff.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}
                </select>
              </label>

              <div className="tk-f" style={{ borderTop: "1px solid var(--line)", paddingTop: 14, marginTop: 4 }}>
                <span style={{ marginBottom: 4 }}>Who can see this ticket</span>
                {!canAudience && <div style={{ fontSize: ".74rem", color: "var(--muted)", marginBottom: 6 }}>Only an admin or manager can change visibility.</div>}
                <div className="tk-aud">
                  {AUDIENCE.map(([role, lbl]) => (
                    <label key={role} className={`tk-chk${audience.has(role) ? " on" : ""}`}>
                      <input type="checkbox" checked={audience.has(role)} disabled={!canAudience || pending || role === "admin"} onChange={() => toggleAud(role)} />
                      {lbl}
                    </label>
                  ))}
                </div>
                <div style={{ fontSize: ".74rem", color: "var(--muted)", marginTop: 6 }}>
                  {audience.has("customer") ? "Customer-visible — the customer can see and reply." : "Internal — hidden from the customer."}
                </div>
              </div>

              {/* The work. Rendered only when there is something true to say: the call once there is
                  one, the way to open one when it can be opened, and nothing at all otherwise. */}
              {ticket.service_call_id && ticket.svc_id ? (
                <div className="tk-f" style={{ borderTop: "1px solid var(--line)", paddingTop: 14, marginTop: 4 }}>
                  <span>Service call</span>
                  <Link href={`/service-calls/${ticket.svc_id}`} className="tk-svc">
                    <b>{ticket.svc_id}</b><span>{ticket.svc_stage_label || ""}</span>
                  </Link>
                </div>
              ) : canConvertIt && canConvert(ticket) ? (
                <div className="tk-f" style={{ borderTop: "1px solid var(--line)", paddingTop: 14, marginTop: 4 }}>
                  <span>Service call</span>
                  {svcOpen ? (
                    <>
                      <select className="usel" value={svcCat} onChange={(e) => setSvcCat(e.target.value)} disabled={pending}>
                        {SVC_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                      </select>
                      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                        <button className="btn btn-sm btn-ghost" style={{ flex: 1, justifyContent: "center" }} onClick={() => setSvcOpen(false)} disabled={pending}>Cancel</button>
                        <button className="btn btn-sm btn-gold" style={{ flex: 1, justifyContent: "center" }} onClick={openServiceCall} disabled={pending}>Create</button>
                      </div>
                    </>
                  ) : (
                    <button className="btn btn-sm btn-ghost" style={{ width: "100%", justifyContent: "center" }} onClick={() => setSvcOpen(true)} disabled={pending}>+ Service call</button>
                  )}
                </div>
              ) : canConvertIt && ticket.service_call_id ? null : canConvertIt ? (
                <div className="tk-svc-no">{convertBlocker(ticket)}</div>
              ) : null}

              {canManage && (
                <button className={`btn btn-sm ${done ? "btn-gold" : "btn-ghost"}`} style={{ width: "100%", justifyContent: "center", marginTop: 6 }}
                  onClick={() => (done ? onStatus("open") : setConfirmSolve(true))} disabled={pending}>
                  {done ? "Reopen" : "Solve"}
                </button>
              )}
              {canDelete && (
                <button className="btn btn-sm btn-ghost" style={{ width: "100%", justifyContent: "center", marginTop: 8, color: "var(--red)", borderColor: "var(--red)" }}
                  onClick={() => setConfirmDelete(true)} disabled={pending}>
                  Delete
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog open={confirmSolve} title="Mark solved?" confirmLabel="Solve"
        message="The customer can still reply and reopen it." busy={pending}
        onCancel={() => setConfirmSolve(false)}
        onConfirm={() => { setConfirmSolve(false); onStatus("solved"); }} />
      <ConfirmDialog open={confirmDelete} title="Delete this ticket?" confirmLabel="Delete"
        message="The ticket and its messages are archived — you can restore them from Archives." busy={pending}
        onCancel={() => setConfirmDelete(false)} onConfirm={doDelete} />

      <style>{`
        .apx .tk-grid{display:grid;grid-template-columns:1.6fr 1fr;gap:18px;margin-bottom:40px}
        .apx .tk-no{font-variant-numeric:tabular-nums;letter-spacing:.02em}
        .apx .tk-thread{padding:14px 18px;display:flex;flex-direction:column;gap:14px;max-height:520px;overflow-y:auto}
        .apx .tk-msg{display:flex;gap:11px;align-items:flex-start}
        .apx .tk-msg.mine{flex-direction:row-reverse}
        .apx .tk-av{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:.78rem;font-family:'Bricolage Grotesque',sans-serif;flex-shrink:0;border:1px solid var(--line)}
        .apx .tk-bubble{background:var(--bg-soft);border:1px solid var(--line);border-radius:12px;padding:9px 13px;max-width:80%}
        .apx .tk-msg.mine .tk-bubble{background:#faf4e8;border-color:rgba(201,169,110,.4)}
        .apx .tk-msg.note .tk-bubble{background:repeating-linear-gradient(135deg,var(--bg-tint),var(--bg-tint) 9px,rgba(0,0,0,.015) 9px,rgba(0,0,0,.015) 18px);border-style:dashed;border-color:var(--line)}
        .apx .tk-tag{margin-left:7px;font-size:.66rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;border:1px solid var(--line);border-radius:5px;padding:1px 5px;color:var(--muted)}
        .apx .tk-meta{font-size:.74rem;color:var(--muted);margin-bottom:3px}
        .apx .tk-role{text-transform:capitalize}
        .apx .tk-body{font-size:.9rem;line-height:1.5;white-space:pre-wrap}
        .apx .tk-compose{padding:14px 18px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:9px}
        .apx .tk-compose.noting{background:var(--bg-tint)}
        .apx .tk-row{display:flex;gap:10px;align-items:flex-end}
        .apx .tk-row textarea{resize:vertical;min-height:42px}
        .apx .tk-modes{display:flex;gap:5px}
        .apx .tk-modes button{font-size:.76rem;font-weight:600;border:1px solid var(--line);background:#fff;border-radius:7px;padding:4px 11px;cursor:pointer;color:var(--muted)}
        .apx .tk-modes button.on{border-color:var(--gold);background:#faf4e8;color:var(--gold-deep)}
        .apx .tk-svc{display:flex;align-items:center;justify-content:space-between;gap:8px;text-decoration:none;color:inherit;border:1px solid var(--line);border-radius:9px;padding:9px 12px;font-size:.84rem}
        .apx .tk-svc:hover{border-color:var(--gold)}
        .apx .tk-svc span{color:var(--muted);font-size:.78rem}
        .apx .tk-svc-no{border-top:1px solid var(--line);padding-top:14px;margin-top:4px;font-size:.76rem;color:var(--muted)}
        ${TICKET_ATTACH_CSS}
        .apx .tk-manage{padding:16px 18px;display:flex;flex-direction:column;gap:13px}
        .apx .tk-f{display:flex;flex-direction:column;gap:5px;font-size:.8rem;font-weight:600;color:var(--ink)}
        .apx .tk-f .usel{width:100%}
        .apx .tk-owes{font-size:.78rem;color:var(--muted);margin-top:-6px}
        .apx .tk-aud{display:flex;flex-wrap:wrap;gap:6px}
        .apx .tk-chk{display:inline-flex;align-items:center;gap:6px;font-size:.8rem;font-weight:600;border:1px solid var(--line);border-radius:8px;padding:5px 10px;cursor:pointer;background:#fff}
        .apx .tk-chk.on{border-color:var(--gold);background:#faf4e8;color:var(--gold-deep)}
        .apx .tk-chk input{accent-color:var(--gold-deep)}
        @media(max-width:900px){.apx .tk-grid{grid-template-columns:1fr}}
      `}</style>
    </AdminShell>
  );
}
