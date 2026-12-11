"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { parseToken } from "../../lib/auth";
import { toggleDevTask, addDevTask, archiveAndDelete, setSecret, deleteSecret, dismissKey, restoreKey, backfillCustomerLocations, listProposalsForAudit } from "../../lib/db";
import { auditProposals } from "../../lib/proposal-audit";

async function requireAdmin() {
  const jar   = await cookies();
  const token = jar.get("iot_session")?.value;
  const actor = token ? await parseToken(token) : null;
  return actor?.role === "admin" ? actor : null;
}

// One-time (idempotent, re-runnable) Customer Locations backfill — builds customer_locations from the
// existing projects + service calls and links them. Run once after deploying the feature. Admin only.
export async function runLocationsBackfillAction() {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  try { const report = backfillCustomerLocations(); revalidatePath("/customers"); return { ok: true, report }; }
  catch (e) { return { error: e?.message || "Backfill failed." }; }
}

// READ-ONLY proposal audit. Reports which stored proposals carry a duplicate recorder, a package header
// priced on top of its own components, a $0 placeholder row or an unnamed row — and what the duplicates
// cost. It writes NOTHING: a sent or signed proposal keeps exactly what the customer received, and which
// ones to correct is a per-job decision for a human, taken in the builder.
export async function runProposalAuditAction() {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  try { return { ok: true, report: auditProposals(listProposalsForAudit()) }; }
  catch (e) { return { error: e?.message || "Audit failed." }; }
}

export async function toggleDevTaskAction(id, done) {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  toggleDevTask(id, done);
  revalidatePath("/dev");
  return { ok: true };
}

export async function addDevTaskAction(fields) {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  if (!String(fields?.title || "").trim()) return { error: "Title is required." };
  const { id } = addDevTask(fields);
  revalidatePath("/dev");
  return { ok: true, id };
}

export async function deleteDevTaskAction(id) {
  const actor = await requireAdmin();
  if (!actor) return { error: "Unauthorized." };
  const r = archiveAndDelete("dev_task", id, actor);
  if (!r.ok) return { error: r.error };
  revalidatePath("/dev");
  return { ok: true };
}

// ---- API key vault ----
export async function saveSecretAction(key, value) {
  const actor = await requireAdmin();
  if (!actor) return { error: "Unauthorized." };
  const r = setSecret(key, value, actor.name || actor.email || "admin");
  if (!r.ok) return { error: r.error };
  revalidatePath("/dev");
  return { ok: true };
}

export async function clearSecretAction(key) {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  deleteSecret(key);
  revalidatePath("/dev");
  return { ok: true };
}

// Hide a key from the vault list (also drops any stored value). Restorable — registry keys are
// declared in code, so "delete" here means hide, not a permanent removal.
export async function dismissSecretAction(key) {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  dismissKey(key);
  revalidatePath("/dev");
  return { ok: true };
}

export async function restoreSecretAction(key) {
  if (!(await requireAdmin())) return { error: "Unauthorized." };
  restoreKey(key);
  revalidatePath("/dev");
  return { ok: true };
}
