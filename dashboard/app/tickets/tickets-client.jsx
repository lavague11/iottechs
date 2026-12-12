"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AdminShell from "../components/admin-shell";
import { ticketStatusLabel, ticketIsOpen, ticketStatusKey, ticketDaysSince, TICKET_CLOCK } from "../../lib/ticket-status";

function relTime(ts) {
  if (!ts) return "";
  const then = new Date(ts.includes("T") ? ts : ts.replace(" ", "T") + "Z").getTime();
  if (isNaN(then)) return ts;
  const m = Math.round((Date.now() - then) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "Yesterday" : `${d}d ago`;
}

export default function TicketsClient({ user, alerts, tickets }) {
  const [filter, setFilter] = useState("open");
  const [query, setQuery]   = useState("");
  const router = useRouter();
  const q = query.trim().toLowerCase();

  const live = tickets.filter((t) => ticketIsOpen(t.status));
  const visible = tickets
    .filter((t) =>
      filter === "all" ? true :
      filter === "open" ? ticketIsOpen(t.status) :
      filter === "closed" ? !ticketIsOpen(t.status) :
      filter === "new" || filter === "pending" ? ticketStatusKey(t.status) === filter :
      t.priority === filter && ticketIsOpen(t.status))
    .filter((t) => !q || t.subject.toLowerCase().includes(q) || (t.customer || "").toLowerCase().includes(q)
      || (t.ticket_no || "").toLowerCase().includes(q));

  const KPI = [
    { cls: "c-red",    label: "Open",    val: live.length },
    { cls: "c-amber",  label: "Urgent",  val: live.filter((t) => t.priority === "urgent").length },
    { cls: "c-purple", label: "Pending", val: tickets.filter((t) => ticketStatusKey(t.status) === "pending").length },
    { cls: "c-green",  label: "Closed",  val: tickets.filter((t) => !ticketIsOpen(t.status)).length },
  ];

  return (
    <AdminShell user={user} alerts={alerts} active="tickets">
      <div className="apx-wrap">
        <div className="page-head"><h1>Tickets</h1><div className="ph-sub">Service issues &amp; requests</div></div>

        <div className="kpi-row k4">
          {KPI.map((k) => <div key={k.label} className={`kpi ${k.cls}`}><div className="k-label">{k.label}</div><div className="k-val">{k.val}</div></div>)}
        </div>

        <div className="sec-head">
          <div className="filters">
            {[["open", "Open"], ["new", "New"], ["pending", "Pending"], ["urgent", "Urgent"], ["closed", "Closed"], ["all", "All"]].map(([k, lbl]) => (
              <button key={k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>{lbl}</button>
            ))}
          </div>
          <input className="apx-input" style={{ maxWidth: 300 }} placeholder="Search tickets…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>

        <div className="panel mb">
          {visible.length === 0 ? <div className="empty">No tickets in this view.</div> : (
            <table className="dtable">
              <thead><tr><th>Subject</th><th>Customer</th><th>Opened by</th><th>Assignee</th><th>Priority</th><th>Status</th><th>Updated</th></tr></thead>
              <tbody>
                {visible.map((t) => {
                  const key = ticketStatusKey(t.status);
                  const done = !ticketIsOpen(t.status);
                  // Days only matter where the customer owes us a reply — that is the one state a
                  // clock runs in, and the one place an age is a call to act rather than trivia.
                  const waiting = key === "pending" ? ticketDaysSince(t.awaiting_since) : null;
                  return (
                    <tr key={t.id} style={{ cursor: "pointer", ...(done ? { opacity: .6 } : {}) }} onClick={() => router.push(`/tickets/${t.id}`)}>
                      <td>
                        <div className="name-cell">{t.subject}</div>
                        <div className="tk-sub">
                          {t.ticket_no && <span className="tk-no">{t.ticket_no}</span>}
                          {t.message_count > 0 && <span className="tk-mc"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>{t.message_count}</span>}
                        </div>
                      </td>
                      <td style={{ color: "var(--muted)" }}>{t.customer}</td>
                      <td style={{ color: "var(--muted)", textTransform: "capitalize" }}>{t.opened_by_name || "—"}<div style={{ fontSize: ".72rem" }}>{t.opened_by_role}</div></td>
                      <td style={{ color: "var(--muted)" }}>{t.assignee_name || "Unassigned"}</td>
                      <td><span className={`tbadge ${t.priority}`} style={{ marginLeft: 0 }}>{t.priority[0].toUpperCase() + t.priority.slice(1)}</span></td>
                      <td>
                        <span className={`chip ${done ? "done" : key === "pending" ? "active" : ""}`}>{ticketStatusLabel(t.status)}</span>
                        {/* Past the auto-close threshold and still pending means the clock could not
                            act — the nudge never sent — so it is a person's job now (§5). */}
                        {waiting > 0 && <span className={`tk-wait${waiting >= TICKET_CLOCK.autoclose ? " over" : ""}`}>{waiting}d</span>}
                      </td>
                      <td style={{ color: "var(--muted)", fontSize: ".82rem" }}>{relTime(t.updated_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <style>{`
        .apx .tk-sub{display:flex;align-items:center;gap:8px;font-size:.74rem;color:var(--muted)}
        .apx .tk-no{font-variant-numeric:tabular-nums;letter-spacing:.02em}
        .apx .tk-mc{display:inline-flex;align-items:center;gap:4px}
        .apx .tk-wait{margin-left:6px;font-size:.72rem;color:var(--muted);font-variant-numeric:tabular-nums}
        .apx .tk-wait.over{color:#b4231f;font-weight:700}
      `}</style>
    </AdminShell>
  );
}
