import { DatabaseSync } from "node:sqlite";
import { mkdirSync, copyFileSync, existsSync, rmSync, statSync } from "node:fs";
import { createHash, randomBytes, scryptSync, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";
import path from "node:path";
import { parseUserAgent, deviceFingerprint } from "./device.js";
import { SOP_STEP_REAL_SQL, SOP_STEP_UNTAGGED_SQL, shotKind } from "./sop-model.js";
import { makeAccessId, stageLabel, stagesForType, SERVICE_CODES, serviceCodeFromText, normalizePropertyType, DEFAULT_PROPERTY_TYPE } from "./spec.js";
import { normalizePhone, normalizeEmail, phoneKey, rankCustomers } from "./crm.js";
import { sanitizeDiagnosis, stableJson, devicesFromCameras, emptyDiagnosis, proposalScopeLines } from "./svc-model.js";
import { normalizeCategory as _normalizeExpenseCategory } from "./expense-model.js";
import { SVC_STATUSES, SVC_STATUS_ALIAS, svcStatusLabel, svcAutoAdvance } from "./svc-status.js";
import { TICKET_STATUS_ALIAS, TICKET_DONE_SQL, ticketStatusKey, ticketIsOpen, ticketNext, makeTicketNo, ticketFacesCustomer } from "./ticket-status.js";
import { convertBlocker, svcIntakeFromTicket, svcCategoryKey, svcPriority, ticketCloseForSvcStage } from "./ticket-convert.js";
import { missingReqs, nextStageOf, AUTO_STAGES, MASTER_ORDER } from "./stage-flow.js";
import { isStampableCompletionDate } from "./completion-date.js";
import { toolHasData, toolFingerprint, survey2CameraCount, installAppointmentConfirmed } from "./tool-data.js";
import { claimStatus, isClaimedTool } from "./tool-claim.js";
import { parseSurveyFloors, surveyDevices, legacySurveyToSurvey2 } from "./survey2-model.js";
import { SUPPORT_PHONE } from "./nap.js";
import { installProgress, qcProgress, qcItemStates } from "./install-checklist-model.js";
import { optionTotals, proposalFingerprint, proposalChangeState, addendumSignatureCurrent, addendumAwaitingCustomer, addendumTotals, requiredActionsFromState, planDepositPct } from "./proposal.js";
import { resolveProjectFinancialState, FS } from "./receivables-model.js";
import { clonePayload, summarizeProposalRow } from "./proposal-reuse.js";
import { workOrderPayloadFrom, woLines, woTotal, workOrderFingerprint, workOrderChangeState, workOrderDiff, validateWorkOrderPayload, reseedPayouts } from "./work-order.js";
import { lineStatusGate, stepsAfterStatus, stepCount, creditsForAdvance, normalizeOp, sortQueue, opKey, fieldProgress } from "./work-order-field.js";
import { ensureEsignSchema } from "./esign/schema.js";
import { ensureSeoSchema } from "./seo/schema.js";
import { HIRING_STATUSES, statusLabel, portalOfStatus, legacyStageFromStatus, resolveHiring } from "./hiring.js";
import { SANDBOX_SOURCE, SANDBOX_COPY_TABLES, SANDBOX_CHILD_TABLES, SANDBOX_WO_COPY_TABLES, SANDBOX_WO_CHILD_TABLES, sandboxEmail, tagSandboxName } from "./sandbox.js";

// Passwords use scrypt with a per-user random salt — stored as "scrypt$<salt>$<hash>".
// Legacy accounts were a single unsalted SHA-256; verifyPw still accepts those so existing
// logins keep working, and verifyUserByCredential upgrades them to scrypt on next sign-in.
const LEGACY_SALT = "iot_techs_2026";
const legacyHash = (pw) => createHash("sha256").update(String(pw) + LEGACY_SALT).digest("hex");

function hashPw(pw) {
  const salt = randomBytes(16).toString("hex");
  const dk = scryptSync(String(pw), salt, 64).toString("hex");
  return `scrypt$${salt}$${dk}`;
}

function verifyPw(pw, stored) {
  if (!stored) return false;
  if (stored.startsWith("scrypt$")) {
    const [, salt, hash] = stored.split("$");
    if (!salt || !hash) return false;
    const dk = scryptSync(String(pw), salt, 64);
    const want = Buffer.from(hash, "hex");
    return dk.length === want.length && timingSafeEqual(dk, want);
  }
  // Legacy unsalted SHA-256 — constant-length hex, so a direct compare is fine.
  return legacyHash(pw) === stored;
}

// True when a stored hash is still in the legacy (non-scrypt) format and should be re-hashed.
const isLegacyHash = (stored) => !!stored && !String(stored).startsWith("scrypt$");

const STAFF = [
  { name: "Admin",        username: "admin",   email: "admin@iot-techs.com",   phone: null,             password: "password", role: "admin"   },
  { name: "Manager",      username: "manager", email: "manager@iot-techs.com", phone: null,             password: "password", role: "manager" },
  { name: "Sales Rep",    username: "sales",   email: "sales@iot-techs.com",   phone: null,             password: "password", role: "sales"   },
  { name: "Marco (Tech)", username: "marco",   email: "marco@iot-techs.com",   phone: "(646) 555-0101", password: "password", role: "tech"    },
  { name: "Devon (Tech)", username: "devon",   email: "devon@iot-techs.com",   phone: "(646) 555-0102", password: "password", role: "tech"    },
];

const STAGE_FOR_STATUS = {
  lead: "inquiry", open: "inquiry", survey: "site_survey",
  quoted: "proposal", approved: "approval_deposit",
  awaiting_parts: "schedule", scheduled: "schedule",
  dispatched: "install", installing: "install", onsite: "install",
  closed: "completion",
};

// Contact info from intake form — keyed by customer name.
// Used both in fresh seed and to backfill existing rows.
const CONTACT_INFO = {
  "Riverside Auto Body": { n: "Marco Diaz",       e: "mdiaz@riversideauto.com",   p: "(646) 555-0142", m: "Need 8 cameras for lot and garage entrance. Vandalism concern.", s: "web" },
  "Lakeshore Pharmacy":  { n: "Diana Chen",        e: "d.chen@lakeshorerx.com",    p: "(718) 555-0241", m: "Replacing old analog system. 12 cams for storefront and parking.", s: "referral" },
  "Greenfield Storage":  { n: "Sam Greenfield",    e: "sam@gfstore.com",            p: "(732) 555-0039", m: "Large facility. 24 cameras for aisles and exterior.", s: "web" },
  "Westend Warehouse":   { n: "Bill Tonner",       e: "b.tonner@westendwh.com",    p: "(201) 555-0318", m: "Industrial warehouse. 32 cameras for docks and perimeter.", s: "referral" },
  "Corner Liquor":       { n: "Tony Marino",       e: "tony@cornerliquor.com",     p: "(718) 555-0451", m: "6 cameras, PTZ for counter. After-hours vandalism concern.", s: "web" },
  "Hillview Apartments": { n: "Maria Santos",      e: "m.santos@hillviewapts.com", p: "(646) 555-0733", m: "16 cameras for entrances, parking, lobby.", s: "referral" },
  "Sunrise Daycare":     { n: "Kelly Kim",         e: "k.kim@sunrisedaycare.com",  p: "(646) 555-0812", m: "5 cameras. Need parent remote access for classrooms.", s: "web" },
  "Metro Dental":        { n: "Dr. Carlos Ruiz",   e: "c.ruiz@metrodental.com",    p: "(212) 555-0661", m: "4 cameras for reception and parking area.", s: "web" },
  "Bayview Diner":       { n: "Robert Banks",      e: "r.banks@bayviewdiner.com",  p: "(718) 555-0504", m: null, s: "existing" },
  "Park Plaza Mall":     { n: "Management Office", e: "mgmt@parkplaza.com",        p: "(201) 555-0900", m: null, s: "existing" },
  // Residential
  "Martinez Residence":  { n: "James Martinez",    e: "jmartinez@gmail.com",       p: "(201) 555-0177", m: "4 cameras — front door, driveway, backyard, and side gate. Had a break-in last year.", s: "web" },
  "Thompson Home":       { n: "Linda Thompson",    e: "l.thompson@gmail.com",      p: "(973) 555-0394", m: "Full alarm system for colonial. 3 bed 2 bath, two floors.", s: "web" },
  "Patel Residence":     { n: "Raj Patel",         e: "raj.patel@gmail.com",       p: "(973) 555-0528", m: "New construction — security cameras + alarm system. Want to do it right from the start.", s: "referral" },
  "Sullivan Home":       { n: "Kevin Sullivan",    e: "k.sullivan@gmail.com",      p: "(908) 555-0763", m: "Whole-home audio, 5 zones. Living room, kitchen, master, patio, garage.", s: "referral" },
};

const SEED = [
  // Commercial — active
  { n:1042, svc:"SC", type:"A", category:"open",      customer:"Riverside Auto Body", address:"2503 Jay Pl, Bronx, NY 10462",              cameras:8,  value:6400,  status:"installing",    tech:"Marco", date:"2026-06-24", issue:null },
  { n:1041, svc:"SC", type:"A", category:"open",      customer:"Lakeshore Pharmacy",  address:"118 Lake St, Weehawken, NJ 07086",          cameras:12, value:9800,  status:"scheduled",     tech:"Devon", date:"2026-06-27", issue:null },
  { n:1039, svc:"SC", type:"A", category:"open",      customer:"Greenfield Storage",  address:"44 Industrial Pkwy, Secaucus, NJ 07094",    cameras:24, value:21500, status:"approved",      tech:null,    date:null,         issue:null },
  { n:1031, svc:"AS", type:"A", category:"open",      customer:"Westend Warehouse",   address:"1200 Dock Rd, Newark, NJ 07114",            cameras:32, value:28900, status:"installing",    tech:"Devon", date:"2026-06-23", issue:null },
  // Commercial — pending
  { n:1038, svc:"SC", type:"A", category:"pending",   customer:"Corner Liquor",       address:"900 Main St, Hackensack, NJ 07601",         cameras:6,  value:4100,  status:"quoted",        tech:null,    date:null,         issue:null },
  { n:1036, svc:"SC", type:"A", category:"pending",   customer:"Hillview Apartments", address:"77 Hill Rd, Fort Lee, NJ 07024",            cameras:16, value:13200, status:"quoted",        tech:null,    date:null,         issue:null },
  { n:1035, svc:"SC", type:"A", category:"pending",   customer:"Sunrise Daycare",     address:"210 Elm Ave, Bergenfield, NJ 07621",        cameras:5,  value:3600,  status:"survey",        tech:"Marco", date:"2026-06-25", issue:null },
  { n:1033, svc:"SC", type:"A", category:"pending",   customer:"Metro Dental",        address:"55 Center Blvd, Jersey City, NJ 07306",     cameras:4,  value:2900,  status:"lead",          tech:null,    date:null,         issue:null },
  // Upgrades
  { n:3104, svc:"SC", type:"B", category:"upgrade",   customer:"Bayview Diner",       address:"8 Harbor Way, Bayonne, NJ 07002",           cameras:4,  value:3200,  status:"approved",      tech:null,    date:null,         issue:"Add 4 cams to rear lot" },
  { n:3102, svc:"AC", type:"B", category:"upgrade",   customer:"Park Plaza Mall",     address:"500 Plaza Dr, Paramus, NJ 07652",           cameras:0,  value:5400,  status:"scheduled",     tech:"Devon", date:"2026-06-30", issue:"NVR + storage upgrade" },
  // Service calls
  { n:2207, svc:"SC", type:"C", category:"service",   customer:"Bayview Diner",       address:"8 Harbor Way, Bayonne, NJ 07002",           cameras:7,  value:180,   status:"dispatched",    tech:"Marco", date:"2026-06-24", issue:"Cam 3 offline" },
  { n:2206, svc:"AC", type:"C", category:"service",   customer:"Park Plaza Mall",     address:"500 Plaza Dr, Paramus, NJ 07652",           cameras:40, value:0,     status:"awaiting_parts",tech:"Devon", date:"2026-06-26", issue:"NVR hard drive failure" },
  { n:2204, svc:"SC", type:"C", category:"service",   customer:"Greenfield Storage",  address:"44 Industrial Pkwy, Secaucus, NJ 07094",    cameras:24, value:150,   status:"open",          tech:null,    date:null,         issue:"Night vision blurry, 2 cams" },
  // Completed commercial
  { n:1028, svc:"SC", type:"A", category:"completed", customer:"Bayview Diner",       address:"8 Harbor Way, Bayonne, NJ 07002",           cameras:7,  value:5200,  status:"closed",        tech:"Marco", date:"2026-06-18", issue:null },
  { n:1025, svc:"AC", type:"A", category:"completed", customer:"Park Plaza Mall",     address:"500 Plaza Dr, Paramus, NJ 07652",           cameras:40, value:41000, status:"closed",        tech:"Devon", date:"2026-06-12", issue:null },
  { n:1019, svc:"SC", type:"A", category:"completed", customer:"Lakeshore Pharmacy",  address:"118 Lake St, Weehawken, NJ 07086",          cameras:6,  value:4800,  status:"closed",        tech:"Marco", date:"2026-05-30", issue:null },
  // Residential — new
  { n:1044, svc:"SC", type:"A", category:"open",      customer:"Martinez Residence",  address:"147 Maple Ave, Ridgewood, NJ 07450",        cameras:4,  value:2800,  status:"installing",    tech:"Marco", date:"2026-06-25", issue:null },
  { n:1043, svc:"AS", type:"A", category:"pending",   customer:"Thompson Home",       address:"83 Oak Lane, Montclair, NJ 07042",          cameras:0,  value:3200,  status:"survey",        tech:"Marco", date:"2026-06-26", issue:null },
  { n:1045, svc:"MX", type:"A", category:"pending",   customer:"Patel Residence",     address:"29 Birch St, Livingston, NJ 07039",         cameras:6,  value:5100,  status:"quoted",        tech:null,    date:null,         issue:null },
  { n:1047, svc:"SS", type:"A", category:"completed", customer:"Sullivan Home",       address:"612 Cedar Ave, Summit, NJ 07901",           cameras:0,  value:4400,  status:"closed",        tech:"Devon", date:"2026-06-15", issue:null },
];

// Resolve the directory the SQLite file lives in. DB_DIR wins when set. Otherwise: on Hostinger's
// atomic Git deploys the app runs from `.../<site>/hbuilds/versions/<hash>/…`, and that whole
// versioned folder is REPLACED on every push — a DB written inside it is silently wiped each deploy.
// Detect that layout and anchor the data ABOVE `hbuilds` (the stable domain root) so it persists
// across deploys with no env config. Everywhere else, fall back to ./data next to the app.
export function dbDir() {
  if (process.env.DB_DIR) return process.env.DB_DIR;
  const cwd = process.cwd();
  const marker = cwd.indexOf(`${path.sep}hbuilds${path.sep}`);
  if (marker !== -1) return path.join(cwd.slice(0, marker), "persistent-data");
  return path.join(cwd, "data");
}

function init() {
  // DB lives on disk. Locally that's ./data; in production DB_DIR (or the hbuilds anchor in dbDir())
  // points at a PERSISTENT location so the database survives deploys and restarts.
  const dir = dbDir();
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "dashboard.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL,
      email         TEXT,
      phone         TEXT,
      password_hash TEXT,
      role          TEXT NOT NULL DEFAULT 'customer',
      created_at    TEXT DEFAULT (datetime('now')),
      UNIQUE(email),
      UNIQUE(phone)
    );
  `);

  const uCols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
  if (!uCols.includes("phone"))        db.exec("ALTER TABLE users ADD COLUMN phone TEXT");
  if (!uCols.includes("username"))     db.exec("ALTER TABLE users ADD COLUMN username TEXT");
  if (!uCols.includes("disabled"))     db.exec("ALTER TABLE users ADD COLUMN disabled INTEGER DEFAULT 0");
  // Lead-capture flows (quick-start, demo request) stamp a placeholder password (phone digits,
  // or "customer") on the account so it can be PIN-accessed immediately — that's never a password
  // the customer actually chose. password_set distinguishes "has SOME hash" from "has a password
  // the account owner deliberately set" so userHasPassword() can tell registration it's still safe
  // to write their real chosen password, instead of bouncing them with "you already have an account."
  if (!uCols.includes("password_set")) db.exec("ALTER TABLE users ADD COLUMN password_set INTEGER DEFAULT 0");
  // Per-user PIN override (internal users). Owner rule: an internal user's project PIN is the
  // last 4 of THEIR phone; pin_custom (4 digits) overrides it when set. NULL = follow the phone.
  if (!uCols.includes("pin_custom"))   db.exec("ALTER TABLE users ADD COLUMN pin_custom TEXT");
  // Technician certification, stamped when a candidate becomes an Approved Technician (Portal 3).
  // { active, tier, badges:[], approved_at, from_app } — operations gates work-order eligibility on it.
  if (!uCols.includes("tech_cert"))    db.exec("ALTER TABLE users ADD COLUMN tech_cert TEXT");
  // Session invalidation counter: bumped whenever a user's role or disabled state changes, so their old
  // login tokens (which bake in the role) stop resolving and they re-authenticate with the new role.
  if (!uCols.includes("session_epoch")) db.exec("ALTER TABLE users ADD COLUMN session_epoch INTEGER DEFAULT 0");
  // How this person is paid: per_job (the default and the only one with a per-job budget to show),
  // hourly or salary. A technician sees "my budget for this job, my expenses, what's left" ONLY when
  // they are paid per job — an hourly or salaried tech is not paid out of the job's labor line, so a
  // budget card would be fiction. Defaults to per_job so nobody loses a payout figure they see today.
  // See lib/tech-scope.js techJobBudget().
  if (!uCols.includes("pay_type"))     db.exec("ALTER TABLE users ADD COLUMN pay_type TEXT DEFAULT 'per_job'");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email    ON users(email)    WHERE email    IS NOT NULL");
  // Databases created before phone logins have `email TEXT UNIQUE NOT NULL`, so a phone-only customer
  // (no email) could never get a users row — INSERT OR IGNORE silently dropped them and the project was
  // left without an owner. Rebuild the table once with email nullable (ids, rows and indexes preserved).
  relaxUsersEmailNotNull(db);

  // Seed staff — DO NOTHING if email already exists so admin edits are never overwritten
  const userStmt = db.prepare(
    "INSERT INTO users (name, username, email, phone, password_hash, role, password_set) VALUES (?,?,?,?,?,?,1) ON CONFLICT(email) DO NOTHING"
  );
  for (const u of STAFF) {
    userStmt.run(u.name, u.username, u.email, u.phone || null, hashPw(u.password), u.role);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      access_id     TEXT UNIQUE NOT NULL,
      customer      TEXT NOT NULL,
      address       TEXT,
      service_code  TEXT NOT NULL,
      project_type  TEXT NOT NULL,
      category      TEXT NOT NULL,
      stage         TEXT NOT NULL,
      status        TEXT NOT NULL,
      cameras       INTEGER DEFAULT 0,
      value         INTEGER DEFAULT 0,
      tech          TEXT,
      date          TEXT,
      issue         TEXT,
      created_at    TEXT DEFAULT (datetime('now'))
    );
  `);

  const cols = db.prepare("PRAGMA table_info(projects)").all().map((c) => c.name);
  if (!cols.includes("customer_pin"))    db.exec("ALTER TABLE projects ADD COLUMN customer_pin TEXT");
  // pin_custom = 1 means an admin hand-set the PIN; the last-4-phone normalizer leaves those alone.
  if (!cols.includes("pin_custom"))      db.exec("ALTER TABLE projects ADD COLUMN pin_custom INTEGER DEFAULT 0");
  if (!cols.includes("tech_pin"))        db.exec("ALTER TABLE projects ADD COLUMN tech_pin TEXT");
  // Customer Portal V2 per-project override: "v2" forces the new simple portal, "v1" forces the classic
  // deck, NULL inherits the global CUSTOMER_PORTAL_V2 flag. Presentation-only — never affects project data.
  if (!cols.includes("portal_version"))  db.exec("ALTER TABLE projects ADD COLUMN portal_version TEXT");
  // Staff Project Hub per-project override: "hub" forces the clean customer-style hub for STAFF, "deck"
  // forces the classic stage deck, NULL inherits the global STAFF_PROJECT_HUB flag. Presentation-only.
  if (!cols.includes("staff_view"))      db.exec("ALTER TABLE projects ADD COLUMN staff_view TEXT");
  // Customer Portal V2 — when a customer whose 7-day price lock expired asks to reopen, we stamp this. The
  // customer can't sign again until staff re-send the proposal (a newer sent_at clears it, compared downstream).
  if (!cols.includes("reopen_requested_at")) db.exec("ALTER TABLE projects ADD COLUMN reopen_requested_at TEXT");
  // Auto-reopen within the 7-day grace after expiry: stamping this restarts the 7-day price window (the
  // customer can sign again at the same price) without staff re-sending. Downstream the effective window
  // start is max(proposal sent_at, price_reopened_at).
  if (!cols.includes("price_reopened_at")) db.exec("ALTER TABLE projects ADD COLUMN price_reopened_at TEXT");
  // Field-created project (a tech logged a legacy/on-site job with just name + address). needs_details=1
  // flags it "missing details" for the office to complete later; clears once a phone is on file.
  if (!cols.includes("needs_details"))   db.exec("ALTER TABLE projects ADD COLUMN needs_details INTEGER DEFAULT 0");
  if (!cols.includes("created_by_name")) db.exec("ALTER TABLE projects ADD COLUMN created_by_name TEXT");
  // Timestamp the one-time "leave us a review" email so it never double-sends (fix #1: auto review request).
  if (!cols.includes("review_requested_at")) db.exec("ALTER TABLE projects ADD COLUMN review_requested_at TEXT");
  // Internal / legacy job (no customer sale): the work order skips the customer sign+deposit gate.
  // Set automatically for field-created jobs; also toggleable on any project by admin/manager.
  if (!cols.includes("internal_job"))    db.exec("ALTER TABLE projects ADD COLUMN internal_job INTEGER DEFAULT 0");
  if (!cols.includes("contact_name"))    db.exec("ALTER TABLE projects ADD COLUMN contact_name TEXT");
  if (!cols.includes("contact_email"))   db.exec("ALTER TABLE projects ADD COLUMN contact_email TEXT");
  if (!cols.includes("contact_phone"))   db.exec("ALTER TABLE projects ADD COLUMN contact_phone TEXT");
  if (!cols.includes("contact_message")) db.exec("ALTER TABLE projects ADD COLUMN contact_message TEXT");
  if (!cols.includes("source"))          db.exec("ALTER TABLE projects ADD COLUMN source TEXT DEFAULT 'internal'");
  if (!cols.includes("company_name"))    db.exec("ALTER TABLE projects ADD COLUMN company_name TEXT");
  if (!cols.includes("install_date"))    db.exec("ALTER TABLE projects ADD COLUMN install_date TEXT");
  if (!cols.includes("lost_reason"))       db.exec("ALTER TABLE projects ADD COLUMN lost_reason TEXT");
  if (!cols.includes("lost_at"))           db.exec("ALTER TABLE projects ADD COLUMN lost_at TEXT");
  // Closure audit (extends the existing lost_at/lost_reason "closed" concept — one closed state, reopenable):
  //   lost_at = closedAt · lost_reason = closeReason · lost_by = closedBy · lost_kind = unsigned|manual|declined
  //   lost_prev_stage = the lifecycle stage captured at close · reopened_at/reopened_by = last reopen.
  if (!cols.includes("lost_by"))           db.exec("ALTER TABLE projects ADD COLUMN lost_by TEXT");
  if (!cols.includes("lost_kind"))         db.exec("ALTER TABLE projects ADD COLUMN lost_kind TEXT");          // unsigned (auto) | manual | declined
  if (!cols.includes("lost_prev_stage"))   db.exec("ALTER TABLE projects ADD COLUMN lost_prev_stage TEXT");
  if (!cols.includes("reopened_at"))       db.exec("ALTER TABLE projects ADD COLUMN reopened_at TEXT");
  if (!cols.includes("reopened_by"))       db.exec("ALTER TABLE projects ADD COLUMN reopened_by TEXT");
  if (!cols.includes("needs_attention"))    db.exec("ALTER TABLE projects ADD COLUMN needs_attention INTEGER DEFAULT 0");
  if (!cols.includes("attention_note"))     db.exec("ALTER TABLE projects ADD COLUMN attention_note TEXT");
  if (!cols.includes("commission_rate"))    db.exec("ALTER TABLE projects ADD COLUMN commission_rate REAL DEFAULT 0");
  if (!cols.includes("commission_status"))  db.exec("ALTER TABLE projects ADD COLUMN commission_status TEXT DEFAULT 'pending'");
  if (!cols.includes("sales_rep"))          db.exec("ALTER TABLE projects ADD COLUMN sales_rep TEXT");
  if (!cols.includes("restricted"))         db.exec("ALTER TABLE projects ADD COLUMN restricted INTEGER DEFAULT 0");
  if (!cols.includes("customer_granted"))   db.exec("ALTER TABLE projects ADD COLUMN customer_granted INTEGER DEFAULT 0");
  if (!cols.includes("managers_granted"))   db.exec("ALTER TABLE projects ADD COLUMN managers_granted INTEGER DEFAULT 0");
  if (!cols.includes("completed_at"))       db.exec("ALTER TABLE projects ADD COLUMN completed_at TEXT");
  if (!cols.includes("ar_archived_at"))     db.exec("ALTER TABLE projects ADD COLUMN ar_archived_at TEXT");   // hidden from the receivables portal (written off / parked)
  if (!cols.includes("warranty_months"))    db.exec("ALTER TABLE projects ADD COLUMN warranty_months INTEGER DEFAULT 6");
  if (!cols.includes("system_qr"))          db.exec("ALTER TABLE projects ADD COLUMN system_qr TEXT");
  if (!cols.includes("payout_amount"))      db.exec("ALTER TABLE projects ADD COLUMN payout_amount REAL DEFAULT 0");
  if (!cols.includes("payout_status"))      db.exec("ALTER TABLE projects ADD COLUMN payout_status TEXT DEFAULT 'pending'");
  // Set the first time the customer confirms their contact details (first-login welcome modal).
  if (!cols.includes("info_confirmed_at"))  db.exec("ALTER TABLE projects ADD COLUMN info_confirmed_at TEXT");
  // Set the first time the customer finishes (or skips) the first-time guided tour — so it shows once.
  if (!cols.includes("tour_seen_at"))       db.exec("ALTER TABLE projects ADD COLUMN tour_seen_at TEXT");
  // JSON array of customer-facing "X has been published" pop-ups already shown, so each published
  // item (survey / mockup / proposal vN) celebrates exactly once.
  if (!cols.includes("announced_seen"))     db.exec("ALTER TABLE projects ADD COLUMN announced_seen TEXT");
  // Residential / Commercial — the property ENVIRONMENT (separate from service_code / project_type).
  // ONE canonical value read by every module. New + legacy rows default to 'commercial' (the normal
  // IOT TECHS job); a constant DEFAULT backfills existing rows without a destructive guess.
  if (!cols.includes("property_type"))      db.exec("ALTER TABLE projects ADD COLUMN property_type TEXT DEFAULT 'commercial'");
  // Explicit "no site survey for this job" (monitoring/ADT, phone-quoted service work). Satisfies the
  // survey-appointment + survey-approval requirements so the project doesn't jam in Consulting.
  // Admin/manager only; reversible (NULL = not skipped); who/when kept for the audit trail.
  if (!cols.includes("survey_skipped_at"))  db.exec("ALTER TABLE projects ADD COLUMN survey_skipped_at TEXT");
  if (!cols.includes("survey_skipped_by"))  db.exec("ALTER TABLE projects ADD COLUMN survey_skipped_by TEXT");
  // Camera Views (mockup) optionality — mirrors the survey-skip pattern. mockup_skipped_at = "skipped for
  // now" (temporary, reversible); views_required = this project MUST have approved Camera Views to clear
  // Consulting. Default optional: Views never block the gate unless views_required is set.
  if (!cols.includes("mockup_skipped_at"))  db.exec("ALTER TABLE projects ADD COLUMN mockup_skipped_at TEXT");
  if (!cols.includes("mockup_skipped_by"))  db.exec("ALTER TABLE projects ADD COLUMN mockup_skipped_by TEXT");
  if (!cols.includes("views_required"))     db.exec("ALTER TABLE projects ADD COLUMN views_required INTEGER DEFAULT 0");
  // Canonical customer link (CRM): the `users` row (role customer) this project belongs to. One customer,
  // many projects. Nullable + additive; contact_* stay as the project's historical contact snapshot.
  if (!cols.includes("customer_id"))        db.exec("ALTER TABLE projects ADD COLUMN customer_id INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS idx_projects_customer ON projects(customer_id)");
  // Customer Locations: a project is done AT a location (customer_locations.id). Nullable — the backfill
  // links existing rows; projects.address/company_name stay as the frozen per-job snapshot. See customer_locations below.
  if (!cols.includes("location_id"))        db.exec("ALTER TABLE projects ADD COLUMN location_id INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS idx_projects_location ON projects(location_id)");
  // Sandbox (admin "Demo"): a THROWAWAY copy of another project, holding the source access_id. A sandbox
  // is a real project row — so every tool, signature and payment behaves for real inside it — but it is
  // excluded from every list/report (see sandboxWhere) and can never email anyone (it is also stamped
  // source='journey-test' + a @journey-test.local contact, the two checks lib/email.js isDemoProject reads).
  // NULL on every real project; the column alone is the one test for "is this a sandbox".
  if (!cols.includes("sandbox_of"))         db.exec("ALTER TABLE projects ADD COLUMN sandbox_of TEXT");
  if (!cols.includes("sandbox_at"))         db.exec("ALTER TABLE projects ADD COLUMN sandbox_at TEXT");
  if (!cols.includes("sandbox_by"))         db.exec("ALTER TABLE projects ADD COLUMN sandbox_by TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_projects_sandbox ON projects(sandbox_of)");

  // The technician's COMPLETION SUBMISSION — "I'm done, please review" — not the work order document.
  // Named `work_orders` historically; the document itself lives in `wo` / `wo_versions` below.
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      submitted_by_id INTEGER,
      submitted_by_name TEXT,
      submitted_at TEXT DEFAULT (datetime('now','localtime')),
      notes TEXT,
      status TEXT DEFAULT 'pending',
      reviewed_by_id INTEGER,
      reviewed_by_name TEXT,
      reviewed_at TEXT,
      review_notes TEXT
    )
  `);

  // ---- THE WORK ORDER DOCUMENT (docs/WORK_ORDERS.md) ------------------------------------------
  // One live work order per project, copied from a published proposal option and valued at technician
  // payout. `payload` is the WORKING draft in proposal shape (`options:[one]`, `techPrice` per line) so
  // ProposalItemsEditor renders it unchanged; `wo_versions` keeps every sent version immutably. Editing
  // a work order NEVER writes the proposal row — that independence is the whole point of the table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      source_proposal_id INTEGER,
      source_version    INTEGER,
      source_option     TEXT,
      payload           TEXT NOT NULL DEFAULT '{}',
      notes             TEXT,
      show_payouts      INTEGER NOT NULL DEFAULT 1,
      status            TEXT NOT NULL DEFAULT 'draft',
      version           INTEGER NOT NULL DEFAULT 0,
      created_by        TEXT,
      closed_at         TEXT,
      closed_by         TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime')),
      updated_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_wo_project ON wo(project_access_id)");
  // The customer's sign-off is a REQUEST, not a gate: it is asked for when the work finishes, chased
  // once a day later, and the office can close the job without it. These stamps are what the ask, the
  // chase and the "awaiting" state read from — all three must be idempotent, so each is a timestamp
  // rather than a counter.
  {
    const woCols = db.prepare("PRAGMA table_info(wo)").all().map((c) => c.name);
    if (!woCols.includes("signoff_requested_at")) db.exec("ALTER TABLE wo ADD COLUMN signoff_requested_at TEXT");
    if (!woCols.includes("signoff_requested_by")) db.exec("ALTER TABLE wo ADD COLUMN signoff_requested_by TEXT");
    if (!woCols.includes("signoff_reminded_at"))  db.exec("ALTER TABLE wo ADD COLUMN signoff_reminded_at TEXT");
  }

  // Immutable sent versions. A row here is what a technician signed; nothing ever updates its payload.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_versions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id        INTEGER NOT NULL,
      version      INTEGER NOT NULL,
      payload      TEXT NOT NULL,
      fingerprint  TEXT,
      sent_at      TEXT DEFAULT (datetime('now','localtime')),
      sent_by      TEXT,
      superseded_at TEXT,
      UNIQUE(wo_id, version)
    )
  `);

  // Live per-line FIELD state. Relational, not part of the payload, so one technician's tap is one
  // UPDATE — which is what makes several phones on one job, and an offline replay, safe.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_lines (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id         INTEGER NOT NULL,
      line_key      TEXT NOT NULL,
      parent_key    TEXT,
      status        TEXT NOT NULL DEFAULT 'incomplete',
      status_by_id  INTEGER,
      status_by     TEXT,
      status_at     TEXT,
      owner_id      INTEGER,
      owner_name    TEXT,
      needs_photos  INTEGER NOT NULL DEFAULT 0,
      steps_done    INTEGER NOT NULL DEFAULT 0,
      removed_at    TEXT,
      UNIQUE(wo_id, line_key)
    )
  `);
  // Decision A (owner, 2026-11-19): the three-state line keeps the install checklist's STEP path inside
  // it, so partial work still pays. `steps_done` is how far along a line's path the crew has got;
  // `status` is the three-state the popup sets. Ensure-column for a database created before this.
  {
    const lineCols = db.prepare("PRAGMA table_info(wo_lines)").all().map((c) => c.name);
    if (!lineCols.includes("steps_done")) db.exec("ALTER TABLE wo_lines ADD COLUMN steps_done INTEGER NOT NULL DEFAULT 0");
    // Stage 3 of docs/customer-flow-v2.md: "needs attention" became a FLAG that can sit at any progress
    // level rather than one of three exclusive statuses. Existing rows keep status='attention' and are
    // still read as flagged (lib/work-order-field.js isFlagged), so no history is rewritten.
    if (!lineCols.includes("attention")) db.exec("ALTER TABLE wo_lines ADD COLUMN attention INTEGER NOT NULL DEFAULT 0");
  }

  // Per technician, per version signature — a work order can be accepted by more than one tech, and a
  // sent revision voids them all (requirement 13). Bound to workOrderFingerprint, like a proposal.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_signatures (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id          INTEGER NOT NULL,
      version        INTEGER NOT NULL,
      user_id        INTEGER,
      name           TEXT NOT NULL,
      signature_data TEXT,
      fingerprint    TEXT,
      signed_at      TEXT DEFAULT (datetime('now','localtime')),
      voided_at      TEXT,
      voided_by      TEXT,
      pin_verified_at TEXT,
      device         TEXT,
      ip             TEXT,
      party          TEXT NOT NULL DEFAULT 'tech'
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_wo_sig ON wo_signatures(wo_id, version)");
  // Owner's rule (2026-11-19): a technician re-enters their OWN PIN immediately before signing, and the
  // event records who, on what device, from where and when. The PIN is never stored — only the fact that
  // it was verified, and the moment it was. Ensure-columns so a database created before this still gains them.
  {
    const sigCols = db.prepare("PRAGMA table_info(wo_signatures)").all().map((c) => c.name);
    if (!sigCols.includes("pin_verified_at")) db.exec("ALTER TABLE wo_signatures ADD COLUMN pin_verified_at TEXT");
    if (!sigCols.includes("device"))          db.exec("ALTER TABLE wo_signatures ADD COLUMN device TEXT");
    if (!sigCols.includes("ip"))              db.exec("ALTER TABLE wo_signatures ADD COLUMN ip TEXT");
    // 'tech' accepts the job; 'customer' signs the finished work off (requirement 24). One table, so
    // the two signatures on a work order are read, voided and audited the same way.
    if (!sigCols.includes("party"))           db.exec("ALTER TABLE wo_signatures ADD COLUMN party TEXT NOT NULL DEFAULT 'tech'");
  }

  // On-site check-in. No line may be marked until the acting technician has a check-in for TODAY.
  //
  // `assigned` records whether this person was on the job's crew AT THE MOMENT they arrived — a
  // technician can open a project link, PIN in as themselves and start work without ever having been
  // assigned. That is allowed (the work is real), but it is flagged: their credits are held pending
  // until an admin decides, and `decision` is that decision — NULL while nobody has made one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_checkins (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id    INTEGER NOT NULL,
      user_id  INTEGER,
      name     TEXT NOT NULL,
      day      TEXT NOT NULL,
      in_at    TEXT DEFAULT (datetime('now','localtime')),
      out_at   TEXT,
      lat      REAL,
      lng      REAL,
      assigned INTEGER NOT NULL DEFAULT 1,
      decision TEXT,
      decided_by TEXT,
      decided_at TEXT,
      device   TEXT,
      UNIQUE(wo_id, user_id, day)
    )
  `);
  {
    const ciCols = db.prepare("PRAGMA table_info(wo_checkins)").all().map((c) => c.name);
    if (!ciCols.includes("assigned"))   db.exec("ALTER TABLE wo_checkins ADD COLUMN assigned INTEGER NOT NULL DEFAULT 1");
    if (!ciCols.includes("decision"))   db.exec("ALTER TABLE wo_checkins ADD COLUMN decision TEXT");
    if (!ciCols.includes("decided_by")) db.exec("ALTER TABLE wo_checkins ADD COLUMN decided_by TEXT");
    if (!ciCols.includes("decided_at")) db.exec("ALTER TABLE wo_checkins ADD COLUMN decided_at TEXT");
    if (!ciCols.includes("device"))     db.exec("ALTER TABLE wo_checkins ADD COLUMN device TEXT");
    // The end-of-day nudge is tied to THIS arrival, 12 hours after it, once. Stamping the check-in row
    // is what makes "one reminder per check-in, no repeats" true by construction.
    if (!ciCols.includes("eod_reminded_at")) db.exec("ALTER TABLE wo_checkins ADD COLUMN eod_reminded_at TEXT");
  }

  // Append-only action trail: who did what, to which line, when. `client_at` is the device clock, kept
  // so an offline replay can be de-duplicated and reported in the order it actually happened.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id        INTEGER NOT NULL,
      line_key     TEXT,
      action       TEXT NOT NULL,
      from_status  TEXT,
      to_status    TEXT,
      actor_id     INTEGER,
      actor_name   TEXT,
      note         TEXT,
      meta         TEXT,
      client_at    TEXT,
      at           TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(wo_id, line_key, action, actor_name, client_at)
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_wo_events ON wo_events(wo_id, at)");

  // Before / after / issue photos per line. The image itself goes through /api/media — a data: URL must
  // never reach one of these rows (the same rule the install checklist learned the hard way).
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_line_media (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id     INTEGER NOT NULL,
      line_key  TEXT NOT NULL,
      slot      TEXT NOT NULL,
      media_url TEXT NOT NULL,
      by_name   TEXT,
      at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_wo_media ON wo_line_media(wo_id, line_key)");

  // End of day: a LOCKED daily log per technician. Locking a day does not close the work order —
  // installs run over several days (requirement 22).
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_day_logs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id           INTEGER NOT NULL,
      user_id         INTEGER,
      name            TEXT NOT NULL,
      day             TEXT NOT NULL,
      lines_completed INTEGER NOT NULL DEFAULT 0,
      payout_total    REAL NOT NULL DEFAULT 0,
      note            TEXT,
      locked_at       TEXT DEFAULT (datetime('now','localtime')),
      locked_by       TEXT,
      paid_at         TEXT,
      paid_by         TEXT,
      paid_method     TEXT,
      paid_note       TEXT,
      pay_batch       TEXT,
      UNIQUE(wo_id, user_id, day)
    )
  `);
  // PAID is the second, final lock. A locked day is frozen money; a PAID day is money that has left the
  // business, so nothing may touch it again — not a reassign, not a split, not a second payment.
  // `pay_batch` groups the days paid together so a period can be shown and audited as one act.
  {
    const dlCols = db.prepare("PRAGMA table_info(wo_day_logs)").all().map((c) => c.name);
    for (const [c, t] of [["paid_at", "TEXT"], ["paid_by", "TEXT"], ["paid_method", "TEXT"], ["paid_note", "TEXT"], ["pay_batch", "TEXT"]]) {
      if (!dlCols.includes(c)) db.exec(`ALTER TABLE wo_day_logs ADD COLUMN ${c} ${t}`);
    }
  }

  // Who is paid for a line, and in what share. `share` sums to 1 across a line's credits; `amount` is
  // the dollar figure at lock time, so a later payout edit never silently restates a paid day.
  db.exec(`
    CREATE TABLE IF NOT EXISTS wo_line_credits (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_id      INTEGER NOT NULL,
      line_key   TEXT NOT NULL,
      user_id    INTEGER,
      name       TEXT NOT NULL,
      share      REAL NOT NULL DEFAULT 1,
      amount     REAL NOT NULL DEFAULT 0,
      day_log_id INTEGER,
      set_by     TEXT,
      set_at     TEXT DEFAULT (datetime('now','localtime')),
      pending    INTEGER NOT NULL DEFAULT 0,
      voided_at  TEXT
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_wo_credits ON wo_line_credits(wo_id, line_key)");
  // `pending` = earned by a technician who was not on this job's crew when they did it. Real work, and
  // it stays in the record either way — but it does not reach payroll until an admin assigns them.
  // `voided_at` is the Reject decision: the credit is cancelled, the log keeps every trace of it.
  {
    const crCols = db.prepare("PRAGMA table_info(wo_line_credits)").all().map((c) => c.name);
    if (!crCols.includes("pending"))   db.exec("ALTER TABLE wo_line_credits ADD COLUMN pending INTEGER NOT NULL DEFAULT 0");
    if (!crCols.includes("voided_at")) db.exec("ALTER TABLE wo_line_credits ADD COLUMN voided_at TEXT");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS project_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      user_id INTEGER,
      user_name TEXT,
      user_email TEXT,
      role TEXT NOT NULL,
      granted_by INTEGER,
      granted_at TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  // INSERT OR IGNORE: adds new seed rows, skips existing ones.
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO projects
      (access_id,customer,address,service_code,project_type,category,stage,status,
       cameras,value,tech,date,issue,contact_name,contact_email,contact_phone,contact_message,source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  for (const j of SEED) {
    const ci = CONTACT_INFO[j.customer] || {};
    stmt.run(
      makeAccessId(j.type, j.svc, j.n),
      j.customer, j.address, j.svc, j.type, j.category,
      STAGE_FOR_STATUS[j.status] || "inquiry",
      j.status, j.cameras, j.value, j.tech, j.date, j.issue,
      ci.n || null, ci.e || null, ci.p || null, ci.m || null, ci.s || "internal"
    );
  }
  // Always sync addresses from seed (handles format updates to existing rows).
  const addrStmt = db.prepare("UPDATE projects SET address = ? WHERE access_id = ?");
  for (const j of SEED) {
    addrStmt.run(j.address, makeAccessId(j.type, j.svc, j.n));
  }

  const OLD_TO_NEW = {
    qualified: "inquiry", mockup: "proposal", approval: "approval_deposit",
    deposit: "approval_deposit", procurement: "schedule", dispatch: "install",
    tech_qc: "qc", customer_qc: "qc",
  };
  for (const [oldKey, newKey] of Object.entries(OLD_TO_NEW)) {
    db.prepare("UPDATE projects SET stage = ? WHERE stage = ?").run(newKey, oldKey);
  }

  // Customer PIN is ALWAYS the last 4 of the contact phone (owner rule). Normalize every row so a
  // seeded/legacy/hand-set PIN can't drift from the number; only fall back to a derived PIN when
  // there's no usable phone on file. tech_pin stays derived. Idempotent — only writes on a diff.
  const pinRows = db.prepare("SELECT id, access_id, tech, contact_phone, customer_pin, tech_pin, pin_custom FROM projects").all();
  const setPin = db.prepare("UPDATE projects SET customer_pin = ?, tech_pin = ? WHERE id = ?");
  for (const r of pinRows) {
    const derived = makePins(r.access_id);
    // Admin-set custom PIN wins — only the phone-derived customer PIN is normalized. tech_pin still fills.
    const cust = r.pin_custom ? r.customer_pin : (phonePin(r.contact_phone) || r.customer_pin || derived.customer);
    const tech = r.tech ? (r.tech_pin || derived.tech) : null;
    if (cust !== r.customer_pin || tech !== r.tech_pin) setPin.run(cust, tech, r.id);
  }

  // Backfill contact info for existing rows
  const bfStmt = db.prepare(
    "UPDATE projects SET contact_name=?,contact_email=?,contact_phone=?,contact_message=?,source=? WHERE customer=? AND contact_name IS NULL"
  );
  for (const [cust, ci] of Object.entries(CONTACT_INFO)) {
    bfStmt.run(ci.n, ci.e, ci.p, ci.m, ci.s || "internal", cust);
  }

  // Migrate login_logs if it exists with old schema (no ip_address column)
  const _llCols = (() => {
    try { return db.prepare("PRAGMA table_info(login_logs)").all().map(c => c.name); } catch { return []; }
  })();
  if (_llCols.length > 0 && !_llCols.includes("ip_address")) {
    db.exec("DROP TABLE IF EXISTS login_logs");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS login_logs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER,
      event_type  TEXT NOT NULL DEFAULT 'login',
      login_at    TEXT NOT NULL DEFAULT (datetime('now')),
      logout_at   TEXT,
      ip_address  TEXT,
      user_agent  TEXT,
      project_id  INTEGER,
      notes       TEXT
    )
  `);

  // ---- Inventory ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS inventory (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      name              TEXT NOT NULL,
      category          TEXT,
      sku               TEXT,
      quantity          INTEGER DEFAULT 0,
      unit_cost         INTEGER DEFAULT 0,
      location          TEXT,
      project_access_id TEXT,
      created_at        TEXT DEFAULT (datetime('now'))
    )
  `);
  const invCols = db.prepare("PRAGMA table_info(inventory)").all().map((c) => c.name);
  if (!invCols.includes("qty_for_project")) db.exec("ALTER TABLE inventory ADD COLUMN qty_for_project INTEGER DEFAULT 0");
  if (!invCols.includes("qty_used"))        db.exec("ALTER TABLE inventory ADD COLUMN qty_used INTEGER DEFAULT 0");

  // Serialized units — one row per physical unit scanned in (serial/QR), kept forever.
  db.exec(`
    CREATE TABLE IF NOT EXISTS inventory_units (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id           INTEGER NOT NULL,
      serial            TEXT,
      sku               TEXT,
      tracking          TEXT,
      status            TEXT DEFAULT 'in_stock',   -- in_stock | assigned | installed | removed
      project_access_id TEXT,
      received_at       TEXT DEFAULT (datetime('now')),
      installed_at      TEXT,
      note              TEXT
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_inv_units_item ON inventory_units(item_id)");
  // Permanent movement log — every receive/assign/install/remove, never pruned.
  db.exec(`
    CREATE TABLE IF NOT EXISTS inventory_events (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id           INTEGER NOT NULL,
      unit_id           INTEGER,
      type              TEXT NOT NULL,             -- created | received | assigned | unassigned | installed | adjusted | removed
      qty               INTEGER DEFAULT 1,
      serial            TEXT,
      project_access_id TEXT,
      actor_id          INTEGER,
      actor_name        TEXT,
      note              TEXT,
      at                TEXT DEFAULT (datetime('now'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_inv_events_item ON inventory_events(item_id)");

  const invCount = db.prepare("SELECT COUNT(*) AS n FROM inventory").get().n;
  if (!invCount) {
    const projIds = db.prepare("SELECT access_id FROM projects ORDER BY id LIMIT 3").all().map((r) => r.access_id);
    const INV_SEED = [
      ["Hikvision DS-2CD2143G2 4MP Dome", "Camera",   "HK-2143G2", 24, 95,  "Warehouse A", null],
      ["Hikvision DS-2CD2T87G2 8MP Bullet","Camera",   "HK-2T87G2", 18, 140, "Warehouse A", null],
      ["Dahua 16ch NVR 4K",               "NVR",       "DH-NVR16",  9,  420, "Warehouse A", null],
      ["Dahua 32ch NVR 4K",               "NVR",       "DH-NVR32",  5,  690, "Warehouse A", null],
      ["WD Purple 8TB Surveillance HDD",  "Storage",   "WD-PUR8",   22, 160, "Warehouse B", null],
      ["Cat6 Cable — 1000ft Box",         "Cabling",   "C6-1000",   31, 110, "Warehouse B", null],
      ["PoE Switch 24-Port Gigabit",      "Networking","PoE-24",    7,  280, "Warehouse A", null],
      ["LPR Camera 4MP Varifocal",        "Camera",    "LPR-4MP",   6,  310, "Warehouse A", projIds[0] || null],
      ["Access Control Panel 4-Door",     "Access",    "AC-4D",     4,  240, "Warehouse B", projIds[1] || null],
      ["Commercial Speaker 70V 8in",      "Audio",     "SPK-70V",   28, 65,  "Warehouse B", projIds[2] || null],
    ];
    const insInv = db.prepare("INSERT INTO inventory (name, category, sku, quantity, unit_cost, location, project_access_id) VALUES (?,?,?,?,?,?,?)");
    for (const r of INV_SEED) insInv.run(...r);
  }

  // ---- Tickets + messages ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS tickets (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      access_id      TEXT,
      subject        TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'open',
      priority       TEXT NOT NULL DEFAULT 'medium',
      opened_by_id   INTEGER,
      opened_by_name TEXT,
      opened_by_role TEXT,
      assignee_id    INTEGER,
      assignee_name  TEXT,
      audience       TEXT NOT NULL DEFAULT 'admin,manager,tech,customer',
      created_at     TEXT DEFAULT (datetime('now')),
      updated_at     TEXT DEFAULT (datetime('now'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id   INTEGER NOT NULL,
      author_id   INTEGER,
      author_name TEXT,
      author_role TEXT,
      body        TEXT NOT NULL,
      created_at  TEXT DEFAULT (datetime('now'))
    )
  `);
  // The number a customer quotes, the stamps the status ladder owns, and the Pending clock's two
  // columns (docs/ticketing.md §3–5, §11). All additive; no column dropped, no row rewritten except
  // the one-time status normalization below. The clock's SWEEP is a later phase — these stamps exist
  // from the start so a ticket is never in a state its timestamps contradict.
  {
    const tkCols = db.prepare("PRAGMA table_info(tickets)").all().map((c) => c.name);
    for (const [col, ddl] of [
      ["ticket_no",      "TEXT"],              // "TKT-1001"
      ["category",       "TEXT"],              // the office's axis (lib/ticket-intake.js), separate from priority
      ["source",         "TEXT"],              // staff | portal | public — how the request arrived
      ["requester_name",  "TEXT"],             // a public requester is not a users row, so they are
      ["requester_email", "TEXT"],             // recorded on the ticket itself; a signed-in customer
      ["requester_phone", "TEXT"],             // still gets these filled, from their own account
      ["awaiting_since", "TEXT"],              // stamped on entering `pending`, cleared on leaving it
      ["pending_round",  "INTEGER DEFAULT 0"], // each round of "we asked" gets its own nudge + closure
      ["first_reply_at", "TEXT"],              // first-response time, for the office
      ["solved_at",      "TEXT"],
      ["closed_at",      "TEXT"],
      ["close_reason",   "TEXT"],              // answered | no_response | duplicate | withdrawn
      ["service_call_id", "INTEGER"],          // the other half of service_calls.ticket_id: set ONLY when
                                               // the office converted THIS ticket into a call (§2), which
                                               // is what tells a converted ticket from a call's own
                                               // companion ticket, since every call creates one of those
    ]) if (!tkCols.includes(col)) db.exec(`ALTER TABLE tickets ADD COLUMN ${col} ${ddl}`);
    const tmCols = db.prepare("PRAGMA table_info(ticket_messages)").all().map((c) => c.name);
    // An internal note is staff-only and never emails the customer (docs/ticketing.md §7).
    if (!tmCols.includes("internal")) db.exec("ALTER TABLE ticket_messages ADD COLUMN internal INTEGER NOT NULL DEFAULT 0");

    // One-time normalization: the keys the first release stored → the canonical ladder.
    for (const [from, to] of Object.entries(TICKET_STATUS_ALIAS)) db.prepare("UPDATE tickets SET status = ? WHERE status = ?").run(to, from);
    // Back-fill numbers. Derived from the id, so it is stable, unique and needs no second counter.
    db.exec("UPDATE tickets SET ticket_no = 'TKT-' || (1000 + id) WHERE ticket_no IS NULL OR ticket_no = ''");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_no ON tickets(ticket_no)");
    // Tickets already finished before these stamps existed: take the last touch rather than invent a
    // time. `close_reason` stays NULL — we genuinely do not know why they were closed.
    db.exec("UPDATE tickets SET solved_at = updated_at WHERE status = 'solved' AND solved_at IS NULL");
    db.exec("UPDATE tickets SET closed_at = updated_at WHERE status = 'closed' AND closed_at IS NULL");
    db.exec("UPDATE tickets SET source = 'staff' WHERE source IS NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_tickets_requester ON tickets(requester_email)");
  }
  // The read-back grant for a requester with no login (docs/ticketing.md §9). The token is stored
  // HASHED — the plaintext exists only in the link we send — and grants exactly one ticket's public
  // thread plus the right to reply to it. See lib/ticket-access.js.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_grants (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id  INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      email      TEXT,
      uses       INTEGER NOT NULL DEFAULT 0,
      used_at    TEXT,
      revoked_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_ticket_grants_ticket ON ticket_grants(ticket_id)");
  // Every notable thing that has happened to a ticket, append-only (docs/ticketing.md §5). It is
  // the office's event history AND the send-once ledger: `customer_email_log` is keyed by project
  // and a ticket may have none, so it cannot serve. The UNIQUE index on (ticket_id, key) is what
  // makes an action unrepeatable — the sweep's arithmetic only decides WHEN something is due; the
  // claim decides whether it has already happened.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id  INTEGER NOT NULL,
      key        TEXT NOT NULL,
      kind       TEXT NOT NULL,
      detail     TEXT,
      actor_name TEXT,
      result     TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_events_claim ON ticket_events(ticket_id, key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket ON ticket_events(ticket_id)");
  // Files on a ticket (docs/ticketing.md §8). The BYTES live in `media`, which already does the hard
  // part (HEIC→JPEG, the 30MB cap); this table is the ticket SCOPE `media` has no column for, plus
  // the original filename, which `media` also does not keep. `message_id` is null until the message
  // it arrived with is posted — an upload the author then abandoned is never rendered.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_attachments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id   INTEGER NOT NULL,
      message_id  INTEGER,
      media_id    TEXT NOT NULL UNIQUE,
      filename    TEXT,
      mime        TEXT,
      bytes       INTEGER,
      uploaded_by_id   INTEGER,
      uploaded_by_name TEXT,
      uploaded_by_role TEXT,
      voided_at   TEXT,
      created_at  TEXT DEFAULT (datetime('now'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket ON ticket_attachments(ticket_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_ticket_attachments_msg ON ticket_attachments(message_id)");
  // ---- Service calls (TRACE) ----
  // A service call is its OWN entity, not a project. Own SVC#### id series, own stage flow, its own
  // PIN gate. Add-on cameras still become projects; this is the fault-report / diagnostic / billing
  // track. `diagnostics` holds each guided session (customer or tech); `service_call_events` is the
  // append-only, timestamped timeline the whole record is built from.
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_calls (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      svc_id            TEXT UNIQUE,
      customer          TEXT,
      contact_name      TEXT,
      contact_email     TEXT,
      contact_phone     TEXT,
      address           TEXT,
      project_access_id TEXT,               -- the project whose system this is about (optional)
      issue             TEXT,               -- what the customer reported
      category          TEXT,               -- camera | dropout | nvr | other
      stage             TEXT NOT NULL DEFAULT 'submitted',
      status            TEXT NOT NULL DEFAULT 'open',
      priority          TEXT NOT NULL DEFAULT 'medium',
      outcome_route     TEXT,               -- last diagnostic outcome: solved|service|field|replace|escalate
      customer_pin      TEXT,               -- PIN gate, last 4 of contact phone
      assignee_id       INTEGER,
      assignee_name     TEXT,
      ticket_id         INTEGER,
      created_at        TEXT DEFAULT (datetime('now','localtime')),
      updated_at        TEXT DEFAULT (datetime('now','localtime')),
      resolved_at       TEXT,
      closed_at         TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS diagnostics (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      svc_id      TEXT NOT NULL,
      mode        TEXT NOT NULL,            -- 'customer' | 'tech'
      technician  TEXT,
      issue       TEXT,
      steps       TEXT,                     -- JSON: [{step, question, answer}]
      speed_test  TEXT,                     -- JSON: {down, up, ping, at}
      outcome     TEXT,                     -- JSON: {route, routeLabel, title, action}
      started     TEXT,
      completed   TEXT,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_call_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      svc_id      TEXT NOT NULL,
      at          TEXT DEFAULT (datetime('now','localtime')),
      kind        TEXT NOT NULL,            -- submitted | diagnostic | note | stage | quote | payment | resolved | closed
      actor_role  TEXT,
      actor_name  TEXT,
      detail      TEXT
    )
  `);
  // Existing DBs predate the companion-project link — add the column in place.
  const svcCols = db.prepare("PRAGMA table_info(service_calls)").all().map((c) => c.name);
  if (!svcCols.includes("svc_project_id")) db.exec("ALTER TABLE service_calls ADD COLUMN svc_project_id TEXT");
  // Structured diagnostic (one JSON document — the chain reported → equipment → tests → root cause →
  // work → outcome; see lib/svc-model.js), the visit clock, billing mode, the canonical customer link,
  // follow-up lineage, and the two report signatures bound to a fingerprint of the document + invoice.
  for (const [col, ddl] of [
    ["diagnosis", "TEXT"], ["diagnosis_updated_at", "TEXT"], ["call_type", "TEXT"],
    ["customer_id", "INTEGER"], ["follow_up_of", "TEXT"],
    ["report_fingerprint", "TEXT"], ["tech_signed_name", "TEXT"], ["tech_signed_at", "TEXT"],
    ["customer_signed_name", "TEXT"], ["customer_signed_at", "TEXT"],
    ["location_id", "INTEGER"],   // Customer Locations link (customer_locations.id); address stays on the row as snapshot
  ]) if (!svcCols.includes(col)) db.exec(`ALTER TABLE service_calls ADD COLUMN ${col} ${ddl}`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_svc_customer ON service_calls(customer_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_svc_location ON service_calls(location_id)");
  // One-time normalization: the first TRACE release's stage keys → the canonical status keys.
  for (const [from, to] of Object.entries(SVC_STATUS_ALIAS)) db.prepare("UPDATE service_calls SET stage = ? WHERE stage = ?").run(to, from);

  db.exec(`
    CREATE TABLE IF NOT EXISTS svc_invoices (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      svc_id       TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'draft',   -- draft | sent | void
      items        TEXT,                             -- JSON: [{desc, qty, price}]
      notes        TEXT,
      signed_name  TEXT,
      signed_at    TEXT,
      sent_at      TEXT,
      voided_at    TEXT,
      created_at   TEXT DEFAULT (datetime('now','localtime')),
      updated_at   TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS svc_payments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      svc_id      TEXT NOT NULL,
      amount      REAL NOT NULL DEFAULT 0,
      method      TEXT,
      note        TEXT,
      recorded_by TEXT,
      paid_at     TEXT,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  // Online (Square) service-call payments — same shape as project_payments: a pending→confirmed status,
  // the processor order id (idempotency) and the 5% convenience fee charged on top. Existing rows default
  // to 'confirmed' (staff entries are money-in-hand).
  const svcPayCols = db.prepare("PRAGMA table_info(svc_payments)").all().map((c) => c.name);
  if (!svcPayCols.includes("status"))      db.exec("ALTER TABLE svc_payments ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'");
  if (!svcPayCols.includes("source"))      db.exec("ALTER TABLE svc_payments ADD COLUMN source TEXT NOT NULL DEFAULT 'staff'");
  if (!svcPayCols.includes("external_id")) db.exec("ALTER TABLE svc_payments ADD COLUMN external_id TEXT");
  if (!svcPayCols.includes("fee_amount"))  db.exec("ALTER TABLE svc_payments ADD COLUMN fee_amount REAL NOT NULL DEFAULT 0");
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_svc_payments_external ON svc_payments(external_id) WHERE external_id IS NOT NULL"); } catch { /* older sqlite */ }
  // ---- Hiring / onboarding: a job application behaves like a project — own ID, own PIN gate,
  // a stage bar the applicant can watch, and an event log. Once hired, the onboarding checklist
  // (documents, equipment, training) lives on the same record.
  db.exec(`
    CREATE TABLE IF NOT EXISTS applications (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id        TEXT UNIQUE,
      name          TEXT,
      email         TEXT,
      phone         TEXT,
      address       TEXT,
      position      TEXT,                              -- tech | installer | sales | office | other
      experience    TEXT,                              -- years of experience (free text bucket)
      skills        TEXT,                              -- certs / systems they've worked on
      has_license   INTEGER DEFAULT 0,
      has_vehicle   INTEGER DEFAULT 0,
      has_tools     INTEGER DEFAULT 0,
      availability  TEXT,                              -- full | part | weekends | flexible
      start_date    TEXT,
      about         TEXT,                              -- why they want to work here
      stage         TEXT NOT NULL DEFAULT 'applied',   -- applied|reviewing|interview|offer|hired|declined
      applicant_pin TEXT,
      rating        INTEGER,                           -- office 1-5 gut score
      reviewer_id   INTEGER,
      reviewer_name TEXT,
      interview_at  TEXT,
      decline_reason TEXT,
      onboarding    TEXT,                              -- JSON checklist once hired
      user_id       INTEGER,                           -- the staff account created on hire
      created_at    TEXT DEFAULT (datetime('now','localtime')),
      updated_at    TEXT DEFAULT (datetime('now','localtime')),
      hired_at      TEXT,
      declined_at   TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS application_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id     TEXT NOT NULL,
      at         TEXT DEFAULT (datetime('now','localtime')),
      kind       TEXT NOT NULL,                        -- applied|stage|note|interview|offer|hired|declined|onboarding
      actor_role TEXT,
      actor_name TEXT,
      detail     TEXT
    )
  `);
  // Three-portal hiring engine: `status` is fine-grained (see lib/hiring.js), `portal` (1/2/3) is
  // derived from it. Added alongside the legacy `stage`, which stays coarsely in sync. One-time
  // backfill maps existing rows' stage → status/portal so the pipeline board shows them correctly.
  const hiringCols = db.prepare("PRAGMA table_info(applications)").all().map((c) => c.name);
  if (!hiringCols.includes("portal")) db.exec("ALTER TABLE applications ADD COLUMN portal INTEGER DEFAULT 1");
  if (!hiringCols.includes("status")) {
    db.exec("ALTER TABLE applications ADD COLUMN status TEXT");
    db.exec(`UPDATE applications SET
      status = CASE stage WHEN 'applied' THEN 'applied' WHEN 'reviewing' THEN 'assessment'
                          WHEN 'interview' THEN 'phone' WHEN 'offer' THEN 'documents_pending'
                          WHEN 'hired' THEN 'documents_pending' WHEN 'declined' THEN 'declined' ELSE 'applied' END,
      portal = CASE WHEN stage IN ('offer','hired') THEN 2 ELSE 1 END
      WHERE status IS NULL`);
  }
  if (!hiringCols.includes("assessment")) db.exec("ALTER TABLE applications ADD COLUMN assessment TEXT"); // Portal 1 pre-hire assessment blob (responses + score + flags + profile)
  if (!hiringCols.includes("steps")) db.exec("ALTER TABLE applications ADD COLUMN steps TEXT");           // Portal 1 evaluation scorecards { phone:{...}, in_person:{...}, sop:{...}, ride_along:{...} }
  if (!hiringCols.includes("compliance")) db.exec("ALTER TABLE applications ADD COLUMN compliance TEXT"); // Portal 2 compliance blob { items:{...}, checks:{...} } — sensitive fields stored *_enc
  if (!hiringCols.includes("training")) db.exec("ALTER TABLE applications ADD COLUMN training TEXT");     // Portal 3 training blob { modules:{...}, tier, badges:[] }
  if (!hiringCols.includes("dob")) db.exec("ALTER TABLE applications ADD COLUMN dob TEXT");               // date of birth (YYYY-MM-DD) — collected at apply, 18+ required
  if (!hiringCols.includes("archived")) db.exec("ALTER TABLE applications ADD COLUMN archived INTEGER DEFAULT 0"); // soft-delete: void, never hard-delete (kept for audit)
  if (!hiringCols.includes("archived_at")) db.exec("ALTER TABLE applications ADD COLUMN archived_at TEXT");
  if (!hiringCols.includes("archived_by")) db.exec("ALTER TABLE applications ADD COLUMN archived_by TEXT");
  // Candidate DISPOSITION — an axis orthogonal to the pipeline stage: active | on_hold | withdrawn.
  // (declined / hired / archived stay their own mechanisms.) Lets someone be "Phone Screen · On Hold".
  if (!hiringCols.includes("disposition")) db.exec("ALTER TABLE applications ADD COLUMN disposition TEXT DEFAULT 'active'");
  // OWNER — the recruiter who owns this candidate operationally (distinct from the per-step reviewers
  // recorded on each scorecard). Reframes the old app-level reviewer_* assignment; backfill from it.
  if (!hiringCols.includes("owner_id")) {
    db.exec("ALTER TABLE applications ADD COLUMN owner_id INTEGER");
    db.exec("ALTER TABLE applications ADD COLUMN owner_name TEXT");
    try { db.exec("UPDATE applications SET owner_id = reviewer_id, owner_name = reviewer_name WHERE owner_id IS NULL AND reviewer_id IS NOT NULL"); } catch {}
  }
  // ADT project portal — a lightweight 3-step flow (Apply → Schedule → Complete) separate from the
  // main install lifecycle. `equipment` is the JSON selection {itemId: qty}; `points` is the ADT
  // point total at submit; `stage` walks applied → scheduled → completed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS adt_applications (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      adt_id        TEXT UNIQUE,
      name          TEXT,
      email         TEXT,
      phone         TEXT,
      address       TEXT,
      equipment     TEXT,                              -- JSON { itemId: qty }
      points        REAL DEFAULT 0,
      notes         TEXT,
      stage         TEXT NOT NULL DEFAULT 'applied',   -- applied | scheduled | completed
      schedule_date TEXT,
      schedule_window TEXT,
      access_pin    TEXT,
      created_at    TEXT DEFAULT (datetime('now','localtime')),
      updated_at    TEXT DEFAULT (datetime('now','localtime')),
      scheduled_at  TEXT,
      completed_at  TEXT
    )
  `);
  // Residential vs commercial — the first choice on the ADT intake (added after launch).
  const adtCols = db.prepare("PRAGMA table_info(adt_applications)").all().map((c) => c.name);
  if (!adtCols.includes("property_type")) db.exec("ALTER TABLE adt_applications ADD COLUMN property_type TEXT");   // residential | commercial
  if (!adtCols.includes("tax_id"))        db.exec("ALTER TABLE adt_applications ADD COLUMN tax_id TEXT");          // SSN (residential) / EIN (commercial) — stored AES-256-GCM encrypted (encBlob)
  if (!adtCols.includes("emergency_contacts")) db.exec("ALTER TABLE adt_applications ADD COLUMN emergency_contacts TEXT"); // JSON [{name,phone},…] — who we call if the customer can't be reached
  if (!adtCols.includes("verbal_password"))    db.exec("ALTER TABLE adt_applications ADD COLUMN verbal_password TEXT");    // identity-verify passphrase — encrypted (encBlob)
  if (!adtCols.includes("pref_days"))    db.exec("ALTER TABLE adt_applications ADD COLUMN pref_days TEXT");    // JSON ["Mon",…] — customer's preferred install days
  if (!adtCols.includes("pref_windows")) db.exec("ALTER TABLE adt_applications ADD COLUMN pref_windows TEXT"); // JSON ["Morning",…] — preferred time windows
  if (!adtCols.includes("asap")) db.exec("ALTER TABLE adt_applications ADD COLUMN asap INTEGER DEFAULT 0"); // standalone flag: customer wants the install as soon as possible
  if (!adtCols.includes("contact_name")) db.exec("ALTER TABLE adt_applications ADD COLUMN contact_name TEXT"); // commercial: the person to reach (name field holds the business)
  if (!adtCols.includes("customer_docs")) db.exec("ALTER TABLE adt_applications ADD COLUMN customer_docs TEXT"); // JSON [{name,type,data(dataURL),at},…] docs the customer uploaded for a needs-docs request
  if (!adtCols.includes("deal_json"))    db.exec("ALTER TABLE adt_applications ADD COLUMN deal_json TEXT");    // ADT Tool deal state (cart + tier + credit) — internal pricing engine
  if (!adtCols.includes("deal_shared_at")) db.exec("ALTER TABLE adt_applications ADD COLUMN deal_shared_at TEXT"); // set when staff Share the quote → customer /adt shows a sanitized Cust view
  if (!adtCols.includes("deal_accepted_at")) db.exec("ALTER TABLE adt_applications ADD COLUMN deal_accepted_at TEXT"); // set when the customer accepts ("picks up") their quote
  if (!adtCols.includes("dob")) db.exec("ALTER TABLE adt_applications ADD COLUMN dob TEXT"); // account holder's full date of birth (YYYY-MM-DD) — identity verification
  if (!adtCols.includes("deal_signed_name")) db.exec("ALTER TABLE adt_applications ADD COLUMN deal_signed_name TEXT");       // customer's typed signature name on the quote
  if (!adtCols.includes("deal_signed_at")) db.exec("ALTER TABLE adt_applications ADD COLUMN deal_signed_at TEXT");           // Eastern wall-clock (datetime('now','localtime')) they signed — formatted by fmtSignStamp
  if (!adtCols.includes("deal_signature_data")) db.exec("ALTER TABLE adt_applications ADD COLUMN deal_signature_data TEXT"); // PNG dataURL of the typed signature
  if (!adtCols.includes("archived")) db.exec("ALTER TABLE adt_applications ADD COLUMN archived INTEGER DEFAULT 0"); // soft-delete: hidden from lists, kept for audit
  if (!adtCols.includes("verification_doc")) db.exec("ALTER TABLE adt_applications ADD COLUMN verification_doc TEXT"); // commercial business-verification file: JSON {name,type,data(dataURL)}
  if (!adtCols.includes("docs_note")) db.exec("ALTER TABLE adt_applications ADD COLUMN docs_note TEXT"); // when status=needs_docs, which documents the office needs
  if (!adtCols.includes("deal_quote_emailed_at")) db.exec("ALTER TABLE adt_applications ADD COLUMN deal_quote_emailed_at TEXT"); // set once the "your quote is ready" email goes out, so re-sharing never re-emails
  if (!adtCols.includes("status")) {   // credit/approval lifecycle: submitted → in_review → approved | declined → installed
    db.exec("ALTER TABLE adt_applications ADD COLUMN status TEXT DEFAULT 'submitted'");
    db.exec("UPDATE adt_applications SET status = CASE WHEN stage = 'completed' THEN 'installed' ELSE 'submitted' END WHERE status IS NULL");
  }

  // Résumé upload on job applications (base64 data URL + original filename), added after launch.
  const appCols = db.prepare("PRAGMA table_info(applications)").all().map((c) => c.name);
  if (!appCols.includes("resume_name")) db.exec("ALTER TABLE applications ADD COLUMN resume_name TEXT");
  if (!appCols.includes("resume_data")) db.exec("ALTER TABLE applications ADD COLUMN resume_data TEXT");
  // Quick interest triage on the hiring list (yes | maybe | no | null) — a lightweight recruiter signal,
  // ORTHOGONAL to the pipeline stage and separate from a formal "Not Selected" decline.
  if (!appCols.includes("interest")) db.exec("ALTER TABLE applications ADD COLUMN interest TEXT");
  // Where the candidate came from (indeed | website | referral | sms | …). Captured at apply from the
  // link's ?src= / ?source= tag so Indeed vs website traffic (and the 10 AM text blast) stay tellable apart.
  if (!appCols.includes("source")) db.exec("ALTER TABLE applications ADD COLUMN source TEXT");

  const tCount = db.prepare("SELECT COUNT(*) AS n FROM tickets").get().n;
  if (!tCount) {
    const URGENT = /offline|down|not\s+(working|record)|no\s+signal|dead|fail/i;
    const MED = /static|intermittent|slow|delay|glitch|loose/i;
    const issues = db.prepare("SELECT access_id, customer, issue, stage, tech, contact_name FROM projects WHERE issue IS NOT NULL AND issue != ''").all();
    const insT = db.prepare("INSERT INTO tickets (access_id, subject, status, priority, opened_by_name, opened_by_role, assignee_name, audience) VALUES (?,?,?,?,?,?,?,?)");
    const insM = db.prepare("INSERT INTO ticket_messages (ticket_id, author_name, author_role, body) VALUES (?,?,?,?)");
    for (const r of issues) {
      const priority = URGENT.test(r.issue) ? "urgent" : MED.test(r.issue) ? "medium" : "low";
      const status = ["payment", "completion"].includes(r.stage) ? "closed" : "open";
      const info = insT.run(r.access_id, r.issue, status, priority, r.contact_name || r.customer, "customer", r.tech || null, "admin,manager,tech,customer");
      insM.run(Number(info.lastInsertRowid), r.contact_name || r.customer, "customer", r.issue);
    }
  }

  // ---- Notifications ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL,
      type       TEXT,
      title      TEXT NOT NULL,
      body       TEXT,
      link       TEXT,
      read       INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  const nCount = db.prepare("SELECT COUNT(*) AS n FROM notifications").get().n;
  if (!nCount) {
    const admins = db.prepare("SELECT id FROM users WHERE role IN ('admin','manager')").all();
    const openTickets = db.prepare("SELECT id, subject, access_id FROM tickets WHERE status != 'closed' LIMIT 5").all();
    const insN = db.prepare("INSERT INTO notifications (user_id, type, title, body, link) VALUES (?,?,?,?,?)");
    for (const a of admins) {
      for (const t of openTickets) insN.run(a.id, "ticket", "New ticket", t.subject, `/tickets/${t.id}`);
    }
  }

  // ---- Expenses ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS expenses (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      description TEXT NOT NULL,
      category    TEXT,
      amount      INTEGER NOT NULL DEFAULT 0,
      vendor      TEXT,
      access_id   TEXT,
      spent_on    TEXT,
      created_at  TEXT DEFAULT (datetime('now'))
    )
  `);
  // Migrate expenses to support tech submissions + approval workflow
  const eCols = db.prepare("PRAGMA table_info(expenses)").all().map(c => c.name);
  if (!eCols.includes("submitted_by_id"))   db.exec("ALTER TABLE expenses ADD COLUMN submitted_by_id INTEGER");
  if (!eCols.includes("submitted_by_name")) db.exec("ALTER TABLE expenses ADD COLUMN submitted_by_name TEXT");
  if (!eCols.includes("status"))            db.exec("ALTER TABLE expenses ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'");
  if (!eCols.includes("review_notes"))      db.exec("ALTER TABLE expenses ADD COLUMN review_notes TEXT");
  if (!eCols.includes("reviewed_by_id"))    db.exec("ALTER TABLE expenses ADD COLUMN reviewed_by_id INTEGER");
  if (!eCols.includes("reviewed_by_name"))  db.exec("ALTER TABLE expenses ADD COLUMN reviewed_by_name TEXT");
  if (!eCols.includes("reviewed_at"))       db.exec("ALTER TABLE expenses ADD COLUMN reviewed_at TEXT");
  if (!eCols.includes("payment_date"))      db.exec("ALTER TABLE expenses ADD COLUMN payment_date TEXT");
  if (!eCols.includes("payment_method"))    db.exec("ALTER TABLE expenses ADD COLUMN payment_method TEXT");
  // Expense upgrade (2026-11): reference #, item type, source, and an attached receipt. All nullable —
  // existing expenses keep working with the new fields empty.
  if (!eCols.includes("reference"))         db.exec("ALTER TABLE expenses ADD COLUMN reference TEXT");
  if (!eCols.includes("item_type"))         db.exec("ALTER TABLE expenses ADD COLUMN item_type TEXT");
  if (!eCols.includes("source"))            db.exec("ALTER TABLE expenses ADD COLUMN source TEXT");
  if (!eCols.includes("receipt_media_id"))  db.exec("ALTER TABLE expenses ADD COLUMN receipt_media_id TEXT");
  // Category is now a fixed enum. Migrate any non-null value that isn't already on the list to its mapped
  // equivalent (or "Other") — idempotent, non-destructive (nothing is deleted; nulls are left alone).
  try {
    const seen = db.prepare("SELECT DISTINCT category FROM expenses WHERE category IS NOT NULL").all();
    const upd = db.prepare("UPDATE expenses SET category=? WHERE category IS ?");
    for (const { category } of seen) { const norm = _normalizeExpenseCategory(category); if (norm !== category) upd.run(norm, category); }
  } catch { /* table may be empty on first boot */ }

  // ---- Requests (equipment / tool / material requests from techs) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS requests (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT,
      request_type      TEXT NOT NULL DEFAULT 'equipment',
      description       TEXT NOT NULL,
      notes             TEXT,
      submitted_by_id   INTEGER,
      submitted_by_name TEXT,
      status            TEXT NOT NULL DEFAULT 'pending',
      review_notes      TEXT,
      reviewed_by_id    INTEGER,
      reviewed_by_name  TEXT,
      reviewed_at       TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  const eCount = db.prepare("SELECT COUNT(*) AS n FROM expenses").get().n;
  if (!eCount) {
    const EXP_SEED = [
      ["Camera stock — bulk order", "Equipment", 4800, "Hikvision Distributor", "2026-06-02"],
      ["Van fuel & tolls — June",   "Vehicle",   620,  "Shell / EZ-Pass",       "2026-06-20"],
      ["Cat6 + conduit restock",    "Materials", 1340, "Graybar",               "2026-06-10"],
      ["Software licenses (NVR)",   "Software",  390,  "Dahua",                 "2026-06-01"],
      ["Tech tools — drill set",    "Tools",     280,  "Home Depot",            "2026-06-15"],
      ["Liability insurance — June","Insurance", 950,  "The Hartford",          "2026-06-05"],
      ["Office rent — June",        "Overhead",  2200, "La Vague Holdings",     "2026-06-01"],
    ];
    const insE = db.prepare("INSERT INTO expenses (description, category, amount, vendor, spent_on) VALUES (?,?,?,?,?)");
    for (const r of EXP_SEED) insE.run(...r);
  }

  // ---- Dev Roadmap (internal build tracker for the platform itself) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_tasks (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      category     TEXT NOT NULL,
      title        TEXT NOT NULL,
      detail       TEXT,
      route        TEXT,
      route_status TEXT NOT NULL DEFAULT 'na',
      priority     INTEGER NOT NULL DEFAULT 100,
      done         INTEGER NOT NULL DEFAULT 0,
      done_at      TEXT,
      is_custom    INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bug_reports (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      url          TEXT,
      path         TEXT,
      description  TEXT NOT NULL,
      image_url    TEXT,
      reporter     TEXT,
      role         TEXT,
      user_agent   TEXT,
      status       TEXT NOT NULL DEFAULT 'open',
      created_at   TEXT DEFAULT (datetime('now','localtime')),
      resolved_at  TEXT,
      resolved_by  TEXT
    )
  `);
  // One autosaved bug draft per owner (user/session) so a half-written report survives refresh/close.
  // Screenshots live in it as uploaded media URLs + vector annotations, never as raw image blobs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bug_drafts (
      owner_key   TEXT PRIMARY KEY,
      description TEXT,
      shots       TEXT,
      updated_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  const bugCols = db.prepare("PRAGMA table_info(bug_reports)").all().map((c) => c.name);
  if (!bugCols.includes("fix_prompt")) db.exec("ALTER TABLE bug_reports ADD COLUMN fix_prompt TEXT");
  // Multiple screenshots per report — a JSON array of media URLs. image_url stays the first one so
  // any older reader keeps working.
  if (!bugCols.includes("image_urls")) db.exec("ALTER TABLE bug_reports ADD COLUMN image_urls TEXT");
  // Sanitized technical context (route trail, viewport, recent runtime/network errors) captured on staff pages.
  if (!bugCols.includes("context")) db.exec("ALTER TABLE bug_reports ADD COLUMN context TEXT");
  // Vision UI review — a coding-agent prompt generated from the screenshot (issues + upgrades).
  if (!bugCols.includes("ui_prompt")) db.exec("ALTER TABLE bug_reports ADD COLUMN ui_prompt TEXT");
  // Triage fields: severity (how bad) + area (which part of the app). Severity is a fixed enum; area is
  // a short label auto-derived from the route on creation and editable by staff.
  if (!bugCols.includes("severity")) db.exec("ALTER TABLE bug_reports ADD COLUMN severity TEXT NOT NULL DEFAULT 'medium'");
  if (!bugCols.includes("area")) {
    db.exec("ALTER TABLE bug_reports ADD COLUMN area TEXT");
    // Backfill area for existing reports from their route so the new filter works on current data.
    try { const up = db.prepare("UPDATE bug_reports SET area=? WHERE id=?"); for (const r of db.prepare("SELECT id, path FROM bug_reports").all()) up.run(areaFromPath(r.path), r.id); } catch { /* non-fatal */ }
  }
  // ---- Bug QUEUE lane (Phase 1) — the /bugs portal doubles as a Claude Code task queue. -------------
  // Additive and ORTHOGONAL to `status` (open/resolved): queue_status drives the sequential automation
  // ("Claude finished coding" ≠ "the bug is resolved"), and the human still clicks Resolve. A local
  // runner claims one bug at a time, fixes it in an isolated git worktree, and writes the result back.
  // Per-attempt history lives in bug_runs so a retry never overwrites earlier debugging.
  if (!bugCols.includes("queue_status"))   db.exec("ALTER TABLE bug_reports ADD COLUMN queue_status TEXT");                         // null | queued | running | review | failed
  if (!bugCols.includes("queue_position")) db.exec("ALTER TABLE bug_reports ADD COLUMN queue_position INTEGER");                     // order within the queue (lower runs first)
  if (!bugCols.includes("queue_lease"))    db.exec("ALTER TABLE bug_reports ADD COLUMN queue_lease TEXT");                           // ISO heartbeat while running; stale ⇒ stuck
  if (!bugCols.includes("attempt_count"))  db.exec("ALTER TABLE bug_reports ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS bug_runs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      bug_id        INTEGER NOT NULL,
      attempt       INTEGER NOT NULL,
      state         TEXT NOT NULL,               -- running | review | failed
      started_at    TEXT DEFAULT (datetime('now','localtime')),
      finished_at   TEXT,
      summary       TEXT,                         -- what Claude concluded
      files_changed TEXT,                         -- JSON array of paths
      branch        TEXT,
      commit_sha    TEXT,
      validation    TEXT,                         -- JSON { targeted, test, build }
      error         TEXT
    )
  `);
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_bug_runs_bug ON bug_runs(bug_id)"); } catch { /* non-fatal */ }
  const dCount = db.prepare("SELECT COUNT(*) AS n FROM dev_tasks").get().n;
  if (!dCount) {
    // [category, title, detail, route, route_status, priority, done]
    // route_status: exists | partial | missing | na
    const DEV_SEED = [
      // ---- Security (Sprint 0) ----
      ["Security", "Gate dev-only master PINs", "0000/8965-style global PINs auto-disable in production (NODE_ENV check).", "/project/:sample", "exists", 10, 1],
      ["Security", "Route /portal & /projects through getVisibleJobs", "These pages still call getAllJobs(), leaking restricted projects to any role by URL.", "/portal", "partial", 11, 0],
      ["Security", "Central role-guard for unguarded pages", "/customers, /dashboard, /projects, /portal, /notifications have no role check — techs/sales can reach by URL.", null, "missing", 12, 0],
      ["Security", "Gate /api/config + rotate Maps key", "Live Google Maps key is in config.json and served unauthenticated. Restrict by referrer + auth the endpoint.", null, "missing", 13, 0],
      ["Security", "Fix pin-check null-PIN bypass", "A project with no customer_pin is accessible with any PIN (api/pin-check).", null, "missing", 14, 0],
      ["Security", "Session token expiry + stronger password hashing", "Tokens carry no expiry; passwords are unsalted SHA-256. Move to expiring tokens + bcrypt/argon.", null, "missing", 15, 0],

      // ---- Core Spine ----
      ["Core Spine", "Action Center", "Role + stage pending-tasks list pinned to top of every project. The command-center centerpiece.", "/project/:sample", "missing", 20, 0],
      ["Core Spine", "Blocker + Project Health engine", "Show one primary blocker + health (Healthy/Waiting/Behind/At Risk); gate stage advancement on cleared blockers.", "/project/:sample", "missing", 21, 0],
      ["Core Spine", "Required Actions engine", "Each stage blocks advance until its required actions are complete (server-validated).", "/project/:sample", "missing", 22, 0],
      ["Core Spine", "Real Activity Log / Audit Trail", "Replace the hardcoded ACTIVITY feed with real per-project events (user, IP, old→new value, immutable).", "/project/:sample", "partial", 23, 0],

      // ---- AI Command Center ----
      ["AI Command Center", "Voice/text command bar (built into existing features)", "Natural-language commands on the tools we already have (NOT a 2nd app), flag-gated (AI_COMMANDS), staff-only. SHIPPED: Phase 1 (add items, discount, note, open project) + Phase 2 slice 1 (reusable command surface + edit existing line items: price/qty/name/move-section with an item resolver + disambiguation). Zero-token deterministic router → Haiku fallback (claude-haiku-4-5, ~0.13¢/cmd); the AI only emits a validated intent, the backend enforces roles + preview-and-confirm, every write is audited to the Job Log (kind 'ai'); authz is one tested gate (lib/ai-authz.js). NEXT: slice 2 (reorganize sections, rewrite descriptions, contextual navigation ?stage/?open); then mount the reusable CommandSurface in scheduling / inventory / payments / expenses / customer support; add the AI knowledge + unanswered-question training loop; needs a Node background-job runner for reminders & proposal follow-ups. Code: lib/ai-command.js, lib/ai-authz.js, app/project/[accessId]/command-surface|ai-command-bar|ai-actions.", "/project/:sample", "partial", 26, 0],

      // ---- Stage Model ----
      ["Stage Model", "Split Approval and Schedule stages", "Spec forbids merging. Approval = signature only; deposit/procurement/work-order live in Schedule. (Needs Removal Suggestion — current key is approval_deposit.)", null, "missing", 30, 0],
      ["Stage Model", "Sales final stage label = 'Completed'", "Sales timeline must end in 'Completed', never 'Closed'.", "/sales", "partial", 31, 0],
      ["Stage Model", "Tech payout as widget inside Completed", "Tech 4-step ends at Completed; payout is a widget there, not its own progress step.", "/project/:sample", "partial", 32, 0],

      // ---- Operational Centers ----
      ["Operational Centers", "Appointment Center", "First-class survey/install appointments with customer + technician confirmation states.", "/project/:sample", "missing", 40, 0],
      ["Operational Centers", "Document Center", "Proposal, signed proposal, invoices, receipts, certificate, warranty, manuals + version history.", "/project/:sample", "missing", 41, 0],
      ["Operational Centers", "Photo Center", "Categorized photos (Survey/Install/QC/Completion/Warranty) with uploader, date, GPS, permission-gated.", "/project/:sample", "missing", 42, 0],
      ["Operational Centers", "Equipment Center", "Per-device registry: model, serial, MAC, IP, firmware, location, warranty expiration, QR.", "/project/:sample", "missing", 43, 0],
      ["Operational Centers", "Inventory + Procurement blocking", "Link inventory/procurement to Schedule; block install if required items are unavailable.", "/inventory", "partial", 44, 0],

      // ---- Notifications ----
      ["Notifications", "Notification Manager", "Rule-driven triggers: templates, channels (SMS/email/push/internal), delay, reminders, escalation, retry.", null, "missing", 50, 0],
      ["Notifications", "Replace hardcoded notifications feed", "Gateway NOTIFS array is fake & identical on every project — wire to real project events.", "/project/:sample", "partial", 51, 0],

      // ---- Financial ----
      ["Financial", "Payments — deposit + balance", "Deposit at Schedule, final balance at Payment. Needs a payment integration (Stripe).", "/project/:sample", "missing", 60, 0],
      ["Financial", "Commission rollup report", "getCommissionsByRep exists but nothing reads it — build a sales commission/earnings view.", "/sales", "partial", 61, 0],
      ["Financial", "Real payroll / technician payout module", "Replace the 10%-of-value placeholder on admin dashboard & finances with a real payout subsystem.", "/finances", "partial", 62, 0],

      // ---- Customer Experience ----
      ["Customer Experience", "E-signature + proposal builder", "Customer signs proposal; sales builds it. (Deferred — owner will add later.)", "/project/:sample", "missing", 70, 0],
      ["Customer Experience", "Customer action flows", "Make the customer buttons real: sign, pay deposit/balance, confirm appointment, walkthrough, download docs.", "/project/:sample", "missing", 71, 0],

      // ---- Cleanup & Polish ----
      ["Cleanup & Polish", "Replace pv-grid 'What you see / do'", "Temporary placeholder card — replace with the advanced per-stage role tool.", "/project/:sample", "partial", 80, 0],
      ["Cleanup & Polish", "Remove 2503 Jay Pl test-address fallback", "Projects with no address render a Bronx test address as if real; also stop boot-time address resync overwriting edits.", "/project/:sample", "partial", 81, 0],
      ["Cleanup & Polish", "Persist tech checklists & certifications", "Tools/Vehicle checklists & Training certs are local-only and reset on reload — save to DB per tech.", "/tech", "partial", 82, 0],
      ["Cleanup & Polish", "Real Manager dashboard", "/manager currently just redirects to /tickets — build a real manager home (approvals, workload, QC).", "/manager", "missing", 83, 0],
      ["Cleanup & Polish", "Wire dead buttons", "Claim (tech jobs), + Log Call (Service Calls), + Add (certs) render but do nothing.", "/tech", "partial", 84, 0],

      // ---- Shipped (done — sink to bottom) ----
      ["Roles & Access", "Role-based nav filtering", "Tech sees Tech/Tickets/Expenses; Sales sees Sales/Customers/Tickets; correct order.", "/dashboard", "exists", 90, 1],
      ["Roles & Access", "Restricted project visibility toggle", "Team & Access 'All Staff / Restricted' toggle; getVisibleJobs hides restricted projects from unassigned staff.", "/project/:sample", "exists", 91, 1],
      ["Roles & Access", "Sales dashboard + commission panel", "Sales-only dashboard; per-project commission setter (rate/status/rep).", "/sales", "exists", 92, 1],
      ["Roles & Access", "Tech dashboard + Tech Action Bar", "Tech accepts job (Schedule→Install) and completes install (Install→QC); tickets filtered to the tech.", "/tech", "exists", 93, 1],
      ["Roles & Access", "Expenses & Requests workflow", "Techs submit expenses/requests; admin/manager pay/decline/approve with status lifecycle.", "/expenses", "exists", 94, 1],
      ["Security", "User duplicate prevention", "Block duplicate username/email/phone on create & edit; seed no longer overwrites admin edits.", "/users", "exists", 95, 1],
    ];
    const insD = db.prepare("INSERT INTO dev_tasks (category, title, detail, route, route_status, priority, done, done_at) VALUES (?,?,?,?,?,?,?,?)");
    for (const t of DEV_SEED) insD.run(t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[6] ? new Date().toISOString().slice(0,19).replace("T"," ") : null);
  }

  // ---- API key vault (Development ▸ API Keys) ----
  // One row per integration key. The raw value lives here on the persistent disk, never in git.
  // Readers prefer this store, then fall back to process.env. Admin-only surface.
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_secrets (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now','localtime')),
      updated_by TEXT
    )
  `);

  // One-time reset (2026-08-13): the aerial enhance prompt override was saved byte-identical to
  // the old "light cleanup" default. The default is now the declutter version, so drop that stale
  // override to fall through to it. Hash-guarded — a genuinely customized prompt is never touched.
  // Safe to delete this block once production has restarted.
  try {
    const LEGACY_AERIAL_SHA = "6d0501a218bbab93753b9781fee63cb830d42cbd5406b1d2dcd9ed594ecb68f7";
    const row = db.prepare("SELECT value FROM app_secrets WHERE key='SURVEY_PROMPT_AERIAL'").get();
    if (row && createHash("sha256").update(String(row.value).trim()).digest("hex") === LEGACY_AERIAL_SHA) {
      db.prepare("DELETE FROM app_secrets WHERE key='SURVEY_PROMPT_AERIAL'").run();
    }
  } catch { /* non-fatal */ }

  // ---- Global floor-plan library ----
  // Finished survey backgrounds (aerial / uploaded plan / drawing) saved for reuse on any project's
  // floor. `thumb` is a small preview for the picker grid; `image` is the full plan (fetched on pick).
  db.exec(`
    CREATE TABLE IF NOT EXISTS floorplan_library (
      id             INTEGER PRIMARY KEY,
      name           TEXT,
      image          TEXT NOT NULL,
      thumb          TEXT,
      hash           TEXT UNIQUE,
      source_project TEXT,
      kind           TEXT DEFAULT 'aerial',
      created_at     TEXT DEFAULT (datetime('now','localtime')),
      created_by     TEXT
    )
  `);

  // ---- Document library (Tools ▸ readers) ----
  // One row per captured document (registration / insurance / business licence / …). `fields`
  // is the full JSON the reader produced; subject_name + doc_number are denormalized for search.
  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_type      TEXT NOT NULL,
      subject_name  TEXT,
      doc_number    TEXT,
      fields        TEXT,
      score         INTEGER DEFAULT 0,
      access_id     TEXT,
      captured_by   TEXT,
      captured_at   TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(doc_type)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_documents_access ON documents(access_id)");

  // ---- Identity / biometrics (Face ID + Driver's Licence library) ----
  // One row per user who enrols. Photos (id_image, face_image) are AES-256-GCM
  // encrypted at rest (see encBlob/decBlob). Embeddings are ArcFace vectors kept
  // as plain JSON so the 1:N login matcher can cosine-compare fast — a vector is
  // not reversible into a face image. status: unverified|pending|verified|rejected.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_identity (
      user_id         INTEGER PRIMARY KEY,
      status          TEXT DEFAULT 'unverified',
      id_type         TEXT,
      id_image        TEXT,
      id_embedding    TEXT,
      id_fields       TEXT,
      id_verdict      TEXT,
      face_image      TEXT,
      face_embedding  TEXT,
      enroll_score    REAL,
      consent_at      TEXT,
      consent_version TEXT,
      enrolled_at     TEXT,
      updated_at      TEXT DEFAULT (datetime('now','localtime')),
      updated_by      TEXT
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_identity_status ON user_identity(status)");

  // Every consent, enrolment, login match/miss, and admin action — an audit trail
  // for a system that holds government IDs and biometrics.
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER,
      kind       TEXT,
      detail     TEXT,
      score      REAL,
      actor_role TEXT,
      actor_name TEXT,
      at         TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_identity_events_user ON identity_events(user_id)");

  // Unauthorized captures — a face-login MISS parks the live frame here (AES-encrypted),
  // with the closest-match guess, so an admin can identify the person and attach the face
  // to their account (multi-face). Auto-purged after 30 days unless claimed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS unauthorized_faces (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      image           TEXT,
      embedding       TEXT,
      ip              TEXT,
      best_user_id    INTEGER,
      best_name       TEXT,
      best_score      REAL,
      status          TEXT DEFAULT 'pending',
      claimed_user_id INTEGER,
      claimed_at      TEXT,
      captured_at     TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_unauth_status ON unauthorized_faces(status)");

  // Additional enrolled faces per user (glasses / hat / mask / a claimed capture). The 1:N
  // login matcher unions these with user_identity.face_embedding so ANY of a user's faces can
  // match. Images encrypted like the primary; a vector alone isn't reversible into a face.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_faces (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER NOT NULL,
      embedding   TEXT,
      image       TEXT,
      source      TEXT,
      added_by    TEXT,
      added_at    TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_user_faces_user ON user_faces(user_id)");

  // One-time enrolment invites — an admin mints a tokenized link a user opens to
  // enrol WITHOUT logging in first (new hires, controlled onboarding).
  db.exec(`
    CREATE TABLE IF NOT EXISTS enroll_invites (
      token       TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      created_by  TEXT,
      created_at  TEXT DEFAULT (datetime('now','localtime')),
      expires_at  TEXT,
      used_at     TEXT
    )
  `);

  // ---- Archive (soft-delete store — deleted records land here, restorable or purgeable) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type      TEXT NOT NULL,
      source_table     TEXT NOT NULL,
      entity_id        INTEGER,
      label            TEXT,
      detail           TEXT,
      payload          TEXT NOT NULL,
      archived_by_id   INTEGER,
      archived_by_name TEXT,
      archived_at      TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  // ---- Proposal views (who opened the proposal bucket, when, from where) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS proposal_views (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      viewer_role       TEXT,
      viewer_name       TEXT,
      ip                TEXT,
      viewed_at         TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  // Approximate viewer location (IP-based, like Wix/GA), resolved lazily when staff open the views.
  const pvCols = db.prepare("PRAGMA table_info(proposal_views)").all().map((c) => c.name);
  if (!pvCols.includes("geo")) db.exec("ALTER TABLE proposal_views ADD COLUMN geo TEXT");
  // IP → location cache, so each distinct IP hits the geolocation API only once, ever.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ip_geo (
      ip           TEXT PRIMARY KEY,
      label        TEXT,
      resolved_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  // ---- Proposals (versioned business record: options A/B/C, line items, pricing) ----
  // Sent versions are immutable; revisions clone to version+1 and mark the old row superseded.
  // cost lives only inside payload JSON and is stripped server-side for non-admin/manager (lib/proposal.js).
  db.exec(`
    CREATE TABLE IF NOT EXISTS proposals (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      version           INTEGER NOT NULL DEFAULT 1,
      status            TEXT NOT NULL DEFAULT 'draft',
      payload           TEXT NOT NULL,
      tax_rate          REAL NOT NULL DEFAULT 0,
      deposit_pct       REAL NOT NULL DEFAULT 50,
      selected_option   TEXT,
      selected_at       TEXT,
      sent_at           TEXT,
      sent_by_name      TEXT,
      change_note       TEXT,
      created_by_name   TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime')),
      updated_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_proposals_project ON proposals(project_access_id)`);
  const propCols = db.prepare("PRAGMA table_info(proposals)").all().map((c) => c.name);
  if (!propCols.includes("customer_flags")) db.exec("ALTER TABLE proposals ADD COLUMN customer_flags TEXT");
  if (!propCols.includes("signed_name"))    db.exec("ALTER TABLE proposals ADD COLUMN signed_name TEXT");
  if (!propCols.includes("signed_at"))      db.exec("ALTER TABLE proposals ADD COLUMN signed_at TEXT");
  if (!propCols.includes("signature_data")) db.exec("ALTER TABLE proposals ADD COLUMN signature_data TEXT");
  if (!propCols.includes("accepted_options")) db.exec("ALTER TABLE proposals ADD COLUMN accepted_options TEXT");
  if (!propCols.includes("declined_reason"))  db.exec("ALTER TABLE proposals ADD COLUMN declined_reason TEXT");
  if (!propCols.includes("declined_at"))      db.exec("ALTER TABLE proposals ADD COLUMN declined_at TEXT");
  if (!propCols.includes("declined_options")) db.exec("ALTER TABLE proposals ADD COLUMN declined_options TEXT"); // { optId: reason } — per-option declines, independent of accepted_options
  if (!propCols.includes("tech_signed_name"))    db.exec("ALTER TABLE proposals ADD COLUMN tech_signed_name TEXT");    // technician who accepted the work order
  if (!propCols.includes("tech_signed_at"))      db.exec("ALTER TABLE proposals ADD COLUMN tech_signed_at TEXT");
  if (!propCols.includes("tech_signature_data")) db.exec("ALTER TABLE proposals ADD COLUMN tech_signature_data TEXT");
  // Provenance for "reuse previous proposal" (2026-09-25): where a draft was copied / imported from.
  // Internal only — never shown to the customer. Nullable; no backfill.
  if (!propCols.includes("copied_from_proposal_id")) db.exec("ALTER TABLE proposals ADD COLUMN copied_from_proposal_id INTEGER");
  if (!propCols.includes("copied_from_project_id"))  db.exec("ALTER TABLE proposals ADD COLUMN copied_from_project_id TEXT");
  if (!propCols.includes("copied_at"))               db.exec("ALTER TABLE proposals ADD COLUMN copied_at TEXT");
  if (!propCols.includes("copied_by"))               db.exec("ALTER TABLE proposals ADD COLUMN copied_by TEXT");
  if (!propCols.includes("import_source_media_id"))  db.exec("ALTER TABLE proposals ADD COLUMN import_source_media_id TEXT");
  if (!propCols.includes("imported_at"))             db.exec("ALTER TABLE proposals ADD COLUMN imported_at TEXT");
  // Provenance for a project MERGE: the access_id this proposal row was carried in from (its versions are
  // renumbered onto the survivor and kept as history). Internal only; nullable; no backfill.
  if (!propCols.includes("merged_from_project_id"))  db.exec("ALTER TABLE proposals ADD COLUMN merged_from_project_id TEXT");
  // Signature binding: the content fingerprint captured at sign time + a frozen JSON snapshot of the
  // exact payload that was signed. `proposal_signed` is only satisfied while signed_fingerprint still
  // matches the live payload; a signed version's PDF renders from signed_payload (the exact artifact).
  if (!propCols.includes("signed_fingerprint"))  db.exec("ALTER TABLE proposals ADD COLUMN signed_fingerprint TEXT");
  // Voiding a signature nulls every signed_* field, which leaves the row indistinguishable from one that
  // was never signed — and "never signed" and "signed, then repudiated" are not the same contract. This
  // keeps the fact the void itself used to throw away (lib/esign/addendum-doc.js addendumBaseBlocker).
  if (!propCols.includes("signature_voided_at")) db.exec("ALTER TABLE proposals ADD COLUMN signature_voided_at TEXT");
  if (!propCols.includes("signed_payload"))      db.exec("ALTER TABLE proposals ADD COLUMN signed_payload TEXT");
  if (!propCols.includes("signed_acks"))         db.exec("ALTER TABLE proposals ADD COLUMN signed_acks TEXT");   // { ackKey: bool } — the Section 83 initials the customer checked at signing
  // Internal admin review of a SIGNED contract — separate from the customer's acceptance. The customer's
  // contract is complete the moment they sign; this is just an internal "a human looked at it" acknowledgment.
  if (!propCols.includes("admin_reviewed_at"))   db.exec("ALTER TABLE proposals ADD COLUMN admin_reviewed_at TEXT");
  if (!propCols.includes("admin_reviewed_by"))   db.exec("ALTER TABLE proposals ADD COLUMN admin_reviewed_by TEXT");
  // Work order: the office finalizes the auto-created work order (payout reviewed) before a tech
  // can accept it. Null until finalized; stamped with the finalizer's name + timestamp.
  if (!propCols.includes("wo_finalized_at"))     db.exec("ALTER TABLE proposals ADD COLUMN wo_finalized_at TEXT");
  if (!propCols.includes("wo_finalized_by"))     db.exec("ALTER TABLE proposals ADD COLUMN wo_finalized_by TEXT");
  // Performance Credit Program (PCP): a pending, discretionary labor-subtotal credit that the
  // customer acknowledges (agreement) and admin finalizes at payment. See lib/proposal PCP.
  if (!propCols.includes("pcp_status"))       db.exec("ALTER TABLE proposals ADD COLUMN pcp_status TEXT");        // null | pending | approved
  if (!propCols.includes("pcp_agreed_at"))    db.exec("ALTER TABLE proposals ADD COLUMN pcp_agreed_at TEXT");    // customer acknowledged the agreement
  if (!propCols.includes("pcp_agreed_sig"))   db.exec("ALTER TABLE proposals ADD COLUMN pcp_agreed_sig TEXT");
  if (!propCols.includes("pcp_agreement_no")) db.exec("ALTER TABLE proposals ADD COLUMN pcp_agreement_no TEXT");
  if (!propCols.includes("pcp_grant_source")) db.exec("ALTER TABLE proposals ADD COLUMN pcp_grant_source TEXT");  // performance | donor | community | company
  if (!propCols.includes("pcp_approved_at"))  db.exec("ALTER TABLE proposals ADD COLUMN pcp_approved_at TEXT");   // admin finalized
  // Signature clock: when a proposal is accepted, an agreement must be signed within 30 days or the daily
  // job auto-closes the project "Closed — Unsigned". Stored explicitly (set at acceptance / reset on reopen)
  // so the finance resolver + sweep read one value instead of recomputing loosely. See lib/receivables-model.js.
  if (!propCols.includes("signature_deadline")) db.exec("ALTER TABLE proposals ADD COLUMN signature_deadline TEXT");
  ensureEsignSchema(db);   // PDF e-sign: sign_documents / sign_sessions / sign_events + proposals.unsigned_doc_id/signed_doc_id/sign_status (lib/esign/)
  ensureSeoSchema(db);     // SEO engine: seo_pages / seo_facts / seo_case_studies / seo_links / seo_revisions / seo_backlinks (lib/seo/)

  // ---- Payments / deposits recorded against a project (approval & deposit stage) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_payments (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      amount            REAL NOT NULL DEFAULT 0,
      method            TEXT,
      kind              TEXT NOT NULL DEFAULT 'deposit',
      source            TEXT NOT NULL DEFAULT 'staff',
      note              TEXT,
      recorded_by       TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_project ON project_payments(project_access_id)`);
  // Customer-submitted payments start 'pending' until staff confirm receipt; staff entries are
  // 'confirmed' at creation. Only confirmed money counts toward the balance.
  const payCols = db.prepare("PRAGMA table_info(project_payments)").all().map((c) => c.name);
  if (!payCols.includes("status")) db.exec("ALTER TABLE project_payments ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'");
  // The actual date the money changed hands (staff-set), separate from created_at (when it was logged).
  if (!payCols.includes("paid_at")) db.exec("ALTER TABLE project_payments ADD COLUMN paid_at TEXT");
  // Online (Square) payments: the processor's order/payment id (idempotency — a re-delivered webhook never
  // double-credits) and the 5% convenience fee charged ON TOP (stored here, never added to the balance).
  if (!payCols.includes("external_id")) db.exec("ALTER TABLE project_payments ADD COLUMN external_id TEXT");
  if (!payCols.includes("fee_amount"))  db.exec("ALTER TABLE project_payments ADD COLUMN fee_amount REAL NOT NULL DEFAULT 0");
  // Optional proof images attached to a payment (JSON array of /api/media/<id> URLs) — e.g. a customer
  // paying by check snaps the front + back. Staff see them when verifying the pending payment.
  if (!payCols.includes("photos")) db.exec("ALTER TABLE project_payments ADD COLUMN photos TEXT");
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external ON project_payments(external_id) WHERE external_id IS NOT NULL"); } catch { /* older sqlite without partial-index support */ }

  // ---- Inquiry-stage extras: appointment point-of-contact + a lightweight notes thread ----
  if (!cols.includes("poc_name"))  db.exec("ALTER TABLE projects ADD COLUMN poc_name TEXT");
  if (!cols.includes("poc_phone")) db.exec("ALTER TABLE projects ADD COLUMN poc_phone TEXT");
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_notes (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      author_role       TEXT,
      author_name       TEXT,
      body              TEXT NOT NULL,
      created_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_notes_project ON project_notes(project_access_id)`);
  // scope tags a note to a surface (survey / mockup / general) so a customer's "change this"
  // comment on the site survey shows under the survey, not mixed into general project notes.
  const noteCols = db.prepare("PRAGMA table_info(project_notes)").all().map((c) => c.name);
  if (!noteCols.includes("scope")) db.exec("ALTER TABLE project_notes ADD COLUMN scope TEXT DEFAULT 'general'");
  // `public` = is this note visible to the customer. Staff notes default internal (0) and can be
  // toggled public; a customer's own note is always public (1). The Job Log reads this flag.
  if (!noteCols.includes("public")) db.exec("ALTER TABLE project_notes ADD COLUMN public INTEGER DEFAULT 0");
  // A tech/sales rep can't publish directly — they REQUEST it (pending_public=1) and an admin or
  // manager approves. Admin/manager set public straight away.
  if (!noteCols.includes("pending_public")) db.exec("ALTER TABLE project_notes ADD COLUMN pending_public INTEGER DEFAULT 0");
  // `anchor` tags a comment to the specific ITEM the customer tapped (e.g. "Camera 3", "Front Door")
  // within a scope, so tap-to-comment threads read against the thing they're about.
  if (!noteCols.includes("anchor")) db.exec("ALTER TABLE project_notes ADD COLUMN anchor TEXT");
  // Phase 3.2 — structured feedback capture. A note with scope='feedback' carries a taxonomy kind
  // ("objection:price"…), a review lifecycle status (open→reviewed→resolved) and, when the concern is about
  // a specific survey device, its STABLE device id + a display label. Ordinary notes leave these NULL.
  if (!noteCols.includes("feedback_kind"))         db.exec("ALTER TABLE project_notes ADD COLUMN feedback_kind TEXT");
  if (!noteCols.includes("feedback_status"))       db.exec("ALTER TABLE project_notes ADD COLUMN feedback_status TEXT");
  if (!noteCols.includes("feedback_device_id"))    db.exec("ALTER TABLE project_notes ADD COLUMN feedback_device_id TEXT");
  if (!noteCols.includes("feedback_device_label")) db.exec("ALTER TABLE project_notes ADD COLUMN feedback_device_label TEXT");

  // ---- Job Log events ----  append-only activity beyond stage acceptances (calls placed, etc.).
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_events (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      kind              TEXT NOT NULL,
      label             TEXT,
      actor             TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_project ON project_events(project_access_id)`);
  // Structured money marker: events whose label carries a dollar figure are flagged at the call site, and the
  // activity feed filters on THIS (never on a regex over display text) for roles without customer-money access.
  try { const ec = db.prepare("PRAGMA table_info(project_events)").all().map((c) => c.name); if (!ec.includes("money")) { db.exec("ALTER TABLE project_events ADD COLUMN money INTEGER DEFAULT 0"); db.exec("UPDATE project_events SET money=1 WHERE label LIKE '%$%'"); /* one-time backfill of history: conservatively flag every legacy label carrying a $ */ } } catch { /* already there */ }

  // Customer-level log — the CRM activity note a rep adds against the whole client ("called, left VM"),
  // not tied to one project. The customer hub merges these with the per-project Job Log and service-call
  // events into one timeline. customer_id → users row (role customer).
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_notes (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id  INTEGER NOT NULL,
      body         TEXT NOT NULL,
      author_name  TEXT,
      author_role  TEXT,
      created_at   TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_customer_notes_cust ON customer_notes(customer_id)`);

  // Customer Locations — one customer, many places work happens (a customer with several businesses).
  // The LIVING record of a place; a project/service_call attaches via location_id, while that job's
  // address/company_name stay frozen on the row as the historical snapshot. (node:sqlite, not Postgres:
  // INTEGER pk, TEXT timestamps, server-side access control — no RLS.) `norm` = normalized address key
  // used for dedup across projects + service calls.
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_locations (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id   INTEGER NOT NULL,
      name          TEXT,
      address       TEXT NOT NULL,
      norm          TEXT NOT NULL,
      place_id      TEXT,
      lat           REAL,
      lng           REAL,
      property_type TEXT,
      email         TEXT,
      phone         TEXT,
      contact_name  TEXT,
      notes         TEXT,
      is_primary    INTEGER DEFAULT 0,
      archived_at   TEXT,
      created_at    TEXT DEFAULT (datetime('now','localtime')),
      updated_at    TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cust_loc_customer ON customer_locations(customer_id)`);
  // One location per real place per customer. Partial-unique on the normalized address (active rows),
  // and on place_id when Google gave us one — so the backfill and manual adds can't duplicate a place.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cust_loc_norm ON customer_locations(customer_id, norm) WHERE archived_at IS NULL`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cust_loc_place ON customer_locations(customer_id, place_id) WHERE place_id IS NOT NULL AND archived_at IS NULL`);

  // Per-user "recently opened" projects — powers the dashboard launchpad. One row per (user, project),
  // bumped on every open, so the six most-recent DISTINCT projects a user touched are a cheap query.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_views (
      user_id           INTEGER NOT NULL,
      project_access_id TEXT NOT NULL,
      last_viewed_at    TEXT DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (user_id, project_access_id)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pviews_user ON project_views(user_id, last_viewed_at)`);

  // ---- Server copy of the browser tools' working data (survey / mockup / schedule) ----
  // These tools draft in localStorage for speed; this table is the authoritative backup so a
  // cleared cache or a different device never loses a site survey. One row per project+tool.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_tool_data (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      tool              TEXT NOT NULL,
      data              TEXT NOT NULL,
      updated_by        TEXT,
      updated_at        TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(project_access_id, tool)
    )
  `);
  // One row per appointment we've already sent a 24h reminder for — so the hourly sweep fires
  // each reminder exactly once (see lib/appointment-reminders.js).
  db.exec(`
    CREATE TABLE IF NOT EXISTS appt_reminders (
      event_key TEXT PRIMARY KEY,
      sent_at   TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  // ---- Stage 5 of docs/customer-flow-v2.md: the customer email ledger -------------------------------
  // "Every email fires on the event itself, not on a manual stage drag, deduped with a persisted
  // per-project, per-email flag so it can never send twice."
  //
  // The claim is the PRIMARY KEY, taken BEFORE the send, which is what makes it safe under a retry, a
  // double-click, two server instances or a replayed sweep. A send that fails releases its claim so the
  // next sweep can try again; a send that succeeded, or that was deliberately skipped (demo project,
  // email switched off), keeps it. `key` is the email's own name plus whatever makes one instance of it
  // distinct — "quote_expiring", "milestone_due:2", "payment_receipt:17".
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_email_log (
      project_access_id TEXT NOT NULL,
      key               TEXT NOT NULL,
      sent_at           TEXT DEFAULT (datetime('now','localtime')),
      result            TEXT,
      PRIMARY KEY (project_access_id, key)
    )
  `);

  // ---- Uploaded photos (HEIC-safe): the /api/media route converts every upload to JPEG
  // server-side (iPhone HEIC → JPEG, since browsers/desktops can't decode HEVC) and stores the
  // bytes here. Tools save the returned /api/media/:id URL instead of multi-MB base64 data-URLs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS media (
      id                TEXT PRIMARY KEY,
      project_access_id TEXT,
      kind              TEXT,
      mime              TEXT NOT NULL DEFAULT 'image/jpeg',
      bytes             BLOB NOT NULL,
      w                 INTEGER,
      h                 INTEGER,
      created_by        TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime')),
      voided            INTEGER DEFAULT 0
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_media_project ON media(project_access_id)`);

  // ---- Public CCTV quote-builder leads: the full quote snapshot (JSON) + plain-text quote that the
  // public /build calculator produced, linked to the lead project it created. The snapshot carries the
  // internal flags / sizing math (never shown to the customer) so the office can act on the lead. ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS cctv_quote_leads (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      quote_id           TEXT,
      access_id          TEXT,
      total              INTEGER,
      snapshot           TEXT,
      quote_text         TEXT,
      floorplan_media_id TEXT,
      created_at         TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cctv_quote_leads_access ON cctv_quote_leads(access_id)`);

  // ---- SOP Builder: standard-operating-procedure guides (photos + spoken steps → a clean how-to), and
  // the Support Library they publish to. `business` is free text (SOPs are internal procedures, not tied to
  // a customer row). Step images are /api/media URLs (draft) or data URLs; the ORIGINAL is always kept and
  // `enhanced_path`/`use_enhanced` hold the optional AI-cleaned version. Publishing writes an immutable
  // sop_versions snapshot and stamps status/slug — editing later mints the next version (old ones stay). ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS sops (
      id            TEXT PRIMARY KEY,
      slug          TEXT,
      title         TEXT NOT NULL DEFAULT 'New SOP',
      business      TEXT,
      category      TEXT,
      transcript    TEXT,
      status        TEXT NOT NULL DEFAULT 'draft',        -- draft | published | archived
      visibility    TEXT NOT NULL DEFAULT 'internal',     -- internal | public
      version       INTEGER NOT NULL DEFAULT 0,           -- bumped on each publish
      created_by    TEXT,
      created_by_id INTEGER,
      created_at    TEXT DEFAULT (datetime('now','localtime')),
      updated_at    TEXT DEFAULT (datetime('now','localtime')),
      published_at  TEXT,
      archived_at   TEXT
    )
  `);
  // ---- One editor at a time (lib/tool-claim.js) ----
  // A short lease on a tool row, held by one EDITOR (one browser tab), renewed by a heartbeat.
  // While it is live, nobody else may write that row. It is the companion to the no-claim refusal
  // in toolWriteNeedsClaim: together they are why a stale tab can no longer overwrite a survey.
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_claims (
      project_access_id TEXT NOT NULL,
      tool              TEXT NOT NULL,
      editor_id         TEXT NOT NULL,
      editor_name       TEXT,
      acquired_at       TEXT DEFAULT (datetime('now','localtime')),
      renewed_at        TEXT DEFAULT (datetime('now','localtime')),
      PRIMARY KEY (project_access_id, tool)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sops_status ON sops(status, updated_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sops_owner ON sops(created_by_id)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sops_slug ON sops(slug) WHERE slug IS NOT NULL`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sop_steps (
      id            TEXT PRIMARY KEY,
      sop_id        TEXT NOT NULL,
      position      INTEGER NOT NULL DEFAULT 0,
      title         TEXT,
      instruction   TEXT,
      target        TEXT,
      where_hint    TEXT,                                 -- model field "where" (WHERE is SQL-reserved)
      image_path    TEXT,                                 -- photo, or a poster frame for a video step
      enhanced_path TEXT,
      use_enhanced  INTEGER DEFAULT 0,
      video_path    TEXT,                                 -- a short clip (played, never AI-enhanced); image_path is its poster
      tags          TEXT                                  -- comma-separated search tags (e.g. "camera,nvr,reset") for the step library
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_steps_sop ON sop_steps(sop_id, position)`);
  { const c = db.prepare("PRAGMA table_info(sop_steps)").all().map((x) => x.name);
    if (!c.includes("video_path")) db.exec("ALTER TABLE sop_steps ADD COLUMN video_path TEXT");
    if (!c.includes("tags")) db.exec("ALTER TABLE sop_steps ADD COLUMN tags TEXT");
    // What the photo IS, which decides how "Enhance" treats it: a product shot gets isolated onto a
    // clean backdrop, a screen gets de-glared and squared up, a scene is only cleaned in place.
    // NULL = auto (inferred from the step text). See SHOT_KINDS in lib/sop-model.js.
    if (!c.includes("shot_kind")) db.exec("ALTER TABLE sop_steps ADD COLUMN shot_kind TEXT"); }
  db.exec(`
    CREATE TABLE IF NOT EXISTS sop_versions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      sop_id       TEXT NOT NULL,
      version      INTEGER NOT NULL,
      snapshot     TEXT NOT NULL,                         -- JSON { title, business, category, visibility, steps:[...] }
      visibility   TEXT,
      published_at TEXT DEFAULT (datetime('now','localtime')),
      published_by TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sop_versions_sop ON sop_versions(sop_id, version)`);

  // ---- Per-stage customer acceptances (site survey / mockup gating) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS stage_acceptances (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      stage             TEXT NOT NULL,
      accepted_by       TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(project_access_id, stage)
    )
  `);
  // Data fingerprint captured at approval time — if the survey/mockup changes later, the stored
  // fingerprint no longer matches and the approval is treated as void (customer must re-approve).
  const saCols = db.prepare("PRAGMA table_info(stage_acceptances)").all().map(c => c.name);
  if (!saCols.includes("fingerprint")) db.exec("ALTER TABLE stage_acceptances ADD COLUMN fingerprint TEXT");

  // ---- Refused writes against a SIGNED survey (append-only) ----
  // ASC0055 was signed off and still got overwritten, twice. Once a survey is accepted it is a
  // record, not a working copy: only an admin may change it, and every refusal is kept with its
  // reason so a silent "my change didn't save" has somewhere to be looked up.
  db.exec(`
    CREATE TABLE IF NOT EXISTS survey_write_refusals (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      tool              TEXT NOT NULL,
      actor             TEXT,
      role              TEXT,
      reason            TEXT NOT NULL,
      bytes             INTEGER,
      created_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_swr_project ON survey_write_refusals(project_access_id, created_at)`);
  // "refused" or "allowed" — an edit to a job with a signed proposal is recorded too, not just a refusal.
  const swrCols = db.prepare("PRAGMA table_info(survey_write_refusals)").all().map(c => c.name);
  if (!swrCols.includes("outcome")) db.exec("ALTER TABLE survey_write_refusals ADD COLUMN outcome TEXT DEFAULT 'refused'");

  // ---- Stage transition log — one row each time a project enters a stage, so we can report
  // "days in current stage" (real per-stage aging) instead of guessing off last activity. ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS stage_transitions (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      stage             TEXT NOT NULL,
      entered_at        TEXT DEFAULT (datetime('now','localtime')),
      by_name           TEXT
    )
  `);
  // Install issue flags (Phase 1, 2026-09-23): a flag raised against the work order, one line item or
  // one of its steps. Overlays the technician's completion claim (which stays in the install blob's
  // stepLog) — it never erases it. Server-owned so the state machine and who-may-do-what are enforced
  // here, not in the browser. States: NEEDS_REVIEW → NEEDS_REWORK → RESOLVED | DISMISSED (reopen → NEEDS_REVIEW).
  db.exec(`
    CREATE TABLE IF NOT EXISTS install_issues (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      project_access_id TEXT NOT NULL,
      target_kind       TEXT NOT NULL,                -- order | item | step
      target_id         TEXT,                         -- line-item id (item/step); NULL for the whole order
      step_idx          INTEGER,                      -- step index within the item (step only)
      target_label      TEXT,                         -- human name captured at report time (items can be renamed/removed)
      reason            TEXT NOT NULL,
      note              TEXT,
      media_id          TEXT,                         -- optional photo (media table)
      status            TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
      raised_by         TEXT,
      raised_by_id      INTEGER,
      raised_role       TEXT,
      assigned_to       TEXT,                         -- technician name (matches the work order crew)
      assigned_to_id    INTEGER,
      fixed_by          TEXT,
      fixed_at          TEXT,
      closed_by         TEXT,
      closed_at         TEXT,
      created_at        TEXT DEFAULT (datetime('now','localtime')),
      updated_at        TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_install_issues_project ON install_issues(project_access_id, status)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_stage_trans ON stage_transitions(project_access_id, id)");
  // Backfill: seed a transition for every project's CURRENT stage so aging has a start point on
  // day one. The true historical entry time is unknown, so we estimate with the project's start
  // (created_at); every future move is logged exactly at the moment it happens.
  {
    const need = db.prepare(`
      SELECT p.access_id, p.stage, p.created_at FROM projects p
      WHERE NOT EXISTS (SELECT 1 FROM stage_transitions t WHERE t.project_access_id = p.access_id AND t.stage = p.stage)
    `).all();
    const ins = db.prepare("INSERT INTO stage_transitions (project_access_id, stage, entered_at, by_name) VALUES (?,?,?,'backfill')");
    for (const r of need) ins.run(r.access_id, r.stage, r.created_at || null);
  }

  // ---- Site Intelligence runs (Phase 7) — one row per AI aerial-analysis pass. Suggestion-first:
  // the payload is the VALIDATED suggestion set (boundary / orientation / zones as image-fraction
  // polygons), never applied automatically. Keyed by (access, floor, source_hash) so an identical
  // aerial+context reuses its stored run instead of re-billing OpenAI; a floor edit marks prior
  // runs 'outdated'. New table, nothing migrated — fully backwards-compatible. ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_intel_runs (
      id          TEXT PRIMARY KEY,                 -- runId
      access_id   TEXT NOT NULL,
      floor_id    TEXT,
      source_hash TEXT,                             -- content hash of aerial + grid/transform/structure
      provider    TEXT,                             -- 'openai'
      model       TEXT,
      status      TEXT NOT NULL DEFAULT 'done',     -- done | error | outdated
      usage       TEXT,                             -- JSON token usage, when the model reports it
      payload     TEXT,                             -- JSON validated suggestions
      created_at  TEXT DEFAULT (datetime('now','localtime')),
      created_by  TEXT
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_site_intel_lookup ON site_intel_runs(access_id, floor_id, source_hash)");

  // ---- Company-wide default price book (single row) — the proposal gear "Default pricing" ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS price_book (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      prices      TEXT NOT NULL DEFAULT '{}',
      updated_by  TEXT,
      updated_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  db.exec(`INSERT OR IGNORE INTO price_book (id, prices) VALUES (1, '{}')`);

  // ---- Technician work-order rate library — one row per scope ("default" or "tech:<name>") ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS rate_book (
      scope       TEXT PRIMARY KEY,
      data        TEXT NOT NULL DEFAULT '{}',
      updated_by  TEXT,
      updated_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);

  // Support library — FAQ / knowledge-base articles. Admin/manager author; everyone reads.
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_articles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT NOT NULL,
      body        TEXT NOT NULL DEFAULT '',
      category    TEXT NOT NULL DEFAULT 'General',
      pinned      INTEGER DEFAULT 0,
      author      TEXT,
      created_at  TEXT DEFAULT (datetime('now','localtime')),
      updated_at  TEXT DEFAULT (datetime('now','localtime'))
    )
  `);
  // Seed a small starter library so the page opens with real, editable examples (not an empty shell).
  if (db.prepare("SELECT COUNT(*) AS n FROM support_articles").get().n === 0) {
    const seedArticle = db.prepare("INSERT INTO support_articles (title, body, category, pinned, author) VALUES (?,?,?,?,?)");
    for (const a of SUPPORT_SEED) seedArticle.run(a.title, a.body, a.category, a.pinned ? 1 : 0, "IOT TECHS");
  }
  // `kind` = 'article' (plain FAQ) or 'guide' (interactive animated walkthrough; body holds step JSON).
  const supCols = db.prepare("PRAGMA table_info(support_articles)").all().map((c) => c.name);
  if (!supCols.includes("kind")) db.exec("ALTER TABLE support_articles ADD COLUMN kind TEXT DEFAULT 'article'");
  // `slug` is the public URL of a guide (/guide/<slug>). Guides are many now, not one.
  if (!supCols.includes("slug")) db.exec("ALTER TABLE support_articles ADD COLUMN slug TEXT");
  // `audience` = 'customer' (the public/help library) or 'tech' (the technician support portal).
  if (!supCols.includes("audience")) db.exec("ALTER TABLE support_articles ADD COLUMN audience TEXT DEFAULT 'customer'");
  // Seed the built-in Mobile App Setup guide once (the animated device walkthrough)…
  if (db.prepare("SELECT COUNT(*) AS n FROM support_articles WHERE kind='guide'").get().n === 0) {
    db.prepare("INSERT INTO support_articles (title, body, category, kind, slug, pinned, author) VALUES (?,?,?,?,?,?,?)")
      .run("Mobile App Setup", JSON.stringify(MOBILE_SETUP_GUIDE), "Getting Started", "guide", "mobile-setup", 1, "IOT TECHS");
  }
  // …and keep its body in sync with the code on every boot. It's the built-in, code-defined guide
  // (the code is the source of truth), so edits to MOBILE_SETUP_GUIDE — new steps, store links —
  // actually ship instead of being frozen at the first seed.
  db.prepare("UPDATE support_articles SET body=? WHERE slug='mobile-setup' AND kind='guide'").run(JSON.stringify(MOBILE_SETUP_GUIDE));
  // Backfill: the first guide predates slugs and its URL is already in customers' hands.
  db.prepare("UPDATE support_articles SET slug='mobile-setup' WHERE kind='guide' AND (slug IS NULL OR slug='') AND title LIKE 'Mobile App Setup%'").run();
  for (const g of db.prepare("SELECT id, title FROM support_articles WHERE kind='guide' AND (slug IS NULL OR slug='')").all()) {
    db.prepare("UPDATE support_articles SET slug=? WHERE id=?").run(slugify(g.title, g.id), g.id);
  }
  // Seed the rest of the Welcome Package. Keyed by slug and insert-only, so this adds guides that
  // don't exist yet and never overwrites one the owner has since edited.
  const hasSlug = db.prepare("SELECT 1 FROM support_articles WHERE slug=? LIMIT 1");
  const addGuide = db.prepare("INSERT INTO support_articles (title, body, category, kind, slug, pinned, author) VALUES (?,?,?,'guide',?,0,?)");
  for (const g of GUIDE_SEED) {
    if (hasSlug.get(g.slug)) continue;
    addGuide.run(g.title, JSON.stringify({ surface: g.surface || "mobile", order: g.order ?? 999, ready: g.ready === true, flow: g.flow || {}, steps: g.steps }), g.category, g.slug, "IOT TECHS");
  }

  // Reconcile placement + order onto existing rows so re-orderings ship without a manual migration.
  // Only touches surface/order (structural metadata the owner doesn't edit in-UI); steps preserved.
  const placement = [{ slug: "mobile-setup", surface: "mobile", order: 1, ready: true }, ...GUIDE_SEED.map((g) => ({ slug: g.slug, surface: g.surface, order: g.order, ready: g.ready === true }))];
  for (const p of placement) {
    const row = db.prepare("SELECT id, body FROM support_articles WHERE slug=? AND kind='guide'").get(p.slug);
    if (!row) continue;
    let b; try { b = JSON.parse(row.body); } catch { continue; }
    if (p.surface) b.surface = p.surface;
    if (p.order != null) b.order = p.order;
    b.ready = p.ready === true;
    db.prepare("UPDATE support_articles SET body=? WHERE id=?").run(JSON.stringify(b), row.id);
  }
  // One-time title rename; guarded so an owner edit isn't clobbered.
  db.prepare("UPDATE support_articles SET title='Set the Time' WHERE slug='nvr-time-sync' AND title='Fix the Time'").run();

  // Seed the technician support portal once (audience:'tech'), separate from the customer library.
  if (db.prepare("SELECT COUNT(*) AS n FROM support_articles WHERE audience='tech'").get().n === 0) {
    const seedTech = db.prepare("INSERT INTO support_articles (title, body, category, pinned, author, audience) VALUES (?,?,?,?,?,'tech')");
    for (const a of TECH_SUPPORT_SEED) seedTech.run(a.title, a.body, a.category, a.pinned ? 1 : 0, "IOT TECHS");
  }

  // Link every project to its canonical customer row (idempotent: only rows still unlinked).
  linkProjectsToCustomers(db);

  // One-time backfill: correct timestamps written while the server ran in UTC (see below).
  shiftTimestampsToEastern(db, path.join(dir, "dashboard.db"));

  return db;
}

// One-time schema repair: users.email NOT NULL → nullable. SQLite can't ALTER a constraint, so the
// table is rebuilt in a transaction: same columns (read from PRAGMA), same ids, same rows, then the
// partial unique indexes are recreated. Skipped when the column is already nullable.
function relaxUsersEmailNotNull(db) {
  const cols = db.prepare("PRAGMA table_info(users)").all();
  const email = cols.find((c) => c.name === "email");
  if (!email) return;
  // The inline UNIQUE on email must survive the rebuild: the staff seed's ON CONFLICT(email) targets
  // it, and a partial index (WHERE email IS NOT NULL) does not satisfy that clause.
  const hasInlineUnique = db.prepare("PRAGMA index_list(users)").all()
    .some((ix) => ix.origin === "u" && db.prepare(`PRAGMA index_info(${ix.name})`).all().map((c) => c.name).join() === "email");
  if (!email.notnull && hasInlineUnique) return;
  const def = (c) => {
    let d = `${c.name} ${c.type || "TEXT"}`;
    if (c.pk) d += " PRIMARY KEY AUTOINCREMENT";
    else if (c.name === "email") d += " UNIQUE";                 // nullable: SQLite allows many NULLs under UNIQUE
    else if (c.notnull) d += " NOT NULL";
    if (c.dflt_value != null) d += ` DEFAULT ${/\(/.test(c.dflt_value) ? `(${c.dflt_value})` : c.dflt_value}`;   // expression defaults need parens
    return d;
  };
  const names = cols.map((c) => c.name).join(", ");
  db.exec("BEGIN");
  try {
    db.exec(`CREATE TABLE users_new (${cols.map(def).join(", ")})`);
    db.exec(`INSERT INTO users_new (${names}) SELECT ${names} FROM users`);
    db.exec("DROP TABLE users");
    db.exec("ALTER TABLE users_new RENAME TO users");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email    ON users(email)    WHERE email    IS NOT NULL");
    db.exec("COMMIT");
    console.log("[users] email column is now nullable + UNIQUE (phone-only customers can have an account row)");
  } catch (err) { db.exec("ROLLBACK"); console.warn("[users] email NOT NULL repair failed", err?.message || err); }
}

// Customer link backfill. For each project without customer_id: match a customer user by normalized
// email, then by phone; when the project has neither identifier (legacy imports), one customer row per
// exact `customer` label is created — the same grouping the CRM profile page already uses. Never merges
// on name where a phone/email exists. Runs on every boot but only touches unlinked rows.
function linkProjectsToCustomers(db) {
  const need = db.prepare("SELECT id, customer, contact_name, contact_email, contact_phone FROM projects WHERE customer_id IS NULL ORDER BY id").all();
  if (!need.length) return;
  const users = db.prepare("SELECT id, name, email, phone FROM users WHERE role='customer'").all();
  const byEmail = new Map(), byPhone = new Map(), byLabel = new Map();
  for (const u of users) {
    const e = normalizeEmail(u.email), p = phoneKey(u.phone);
    if (e && !byEmail.has(e)) byEmail.set(e, u.id);
    if (p && !byPhone.has(p)) byPhone.set(p, u.id);
    if (!e && !p && u.name && !byLabel.has(u.name.toLowerCase())) byLabel.set(u.name.toLowerCase(), u.id);
  }
  const ins = db.prepare("INSERT OR IGNORE INTO users (name, email, phone, password_hash, role) VALUES (?,?,?,?,'customer')");
  const link = db.prepare("UPDATE projects SET customer_id=? WHERE id=?");
  db.exec("BEGIN");
  try {
    for (const r of need) {
      const e = normalizeEmail(r.contact_email), p = phoneKey(r.contact_phone);
      let id = (e && byEmail.get(e)) || (p && byPhone.get(p)) || null;
      if (!id) {
        const label = String(r.contact_name || r.customer || "Customer").trim() || "Customer";
        if (!e && !p) id = byLabel.get(label.toLowerCase()) || null;
        if (!id) {
          const pw = hashPw(p.length >= 7 ? p : "customer");
          const info = ins.run(label, e || null, r.contact_phone ? String(r.contact_phone).trim() : null, pw);
          id = info.changes ? Number(info.lastInsertRowid) : null;
          if (!id) {
            // Unique clash on a raw-formatted email/phone the maps didn't catch — resolve by the same key.
            const row = (e && db.prepare("SELECT id FROM users WHERE LOWER(email)=?").get(e)) || null;
            id = row?.id || null;
          }
        }
      }
      if (!id) continue;
      if (e && !byEmail.has(e)) byEmail.set(e, id);
      if (p && !byPhone.has(p)) byPhone.set(p, id);
      if (!e && !p) { const l = String(r.contact_name || r.customer || "").toLowerCase(); if (l && !byLabel.has(l)) byLabel.set(l, id); }
      link.run(id, r.id);
    }
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); console.warn("[crm-link] backfill failed", err?.message || err); }
}

// One-time data repair. Production rows were written while the server OS was UTC, where SQLite's
// datetime('now','localtime') === datetime('now') === UTC. Every stored wall-clock timestamp is
// therefore 4–5h ahead of Eastern. Now that the process runs with TZ=America/New_York,
// datetime(col,'localtime') re-reads each stored value AS UTC and converts it to Eastern —
// DST-aware per row (−4h in EDT, −5h in EST). Runs exactly once, only in production (local dev
// already wrote Eastern), only once the server is actually on Eastern, and takes a file backup first.
function shiftTimestampsToEastern(db, dbPath) {
  try {
    db.exec("CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT)");
    if (db.prepare("SELECT 1 FROM app_meta WHERE k='tz_shift_eastern_v1'").get()) return; // already handled
    if (process.env.NODE_ENV !== "production") {
      // Local dev data is already Eastern — never shift it; mark done so this stays a no-op here.
      db.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('tz_shift_eastern_v1','skipped-nonprod')").run();
      return;
    }
    // Only proceed once TZ is actually Eastern — if localtime still equals UTC the fix hasn't taken
    // effect yet, so bail WITHOUT marking done and retry on the next boot.
    const offH = db.prepare("SELECT CAST(ROUND((julianday(datetime('now')) - julianday(datetime('now','localtime'))) * 24) AS INTEGER) AS h").get().h;
    if (!offH) { console.warn("[tz-shift] localtime still == UTC; deferring backfill until TZ=Eastern is live"); return; }

    try { copyFileSync(dbPath, dbPath + ".pre-tzshift.bak"); } catch (e) { console.error("[tz-shift] backup failed, aborting:", e); return; }

    let total = 0;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    db.exec("BEGIN");
    for (const { name } of tables) {
      if (name === "app_meta") continue;
      for (const c of db.prepare(`PRAGMA table_info("${name}")`).all()) {
        if (!/(^|_)at$/.test(c.name)) continue; // only wall-clock event columns (…_at / at)
        // Shift only values in SQLite's exact "YYYY-MM-DD HH:MM:SS" form (skip nulls, dates, ISO/epoch).
        const r = db.prepare(
          `UPDATE "${name}" SET "${c.name}" = datetime("${c.name}",'localtime') ` +
          `WHERE "${c.name}" LIKE '____-__-__ __:__:__' AND length("${c.name}") = 19`
        ).run();
        total += Number(r.changes || 0);
      }
    }
    db.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('tz_shift_eastern_v1', ?)").run(`${total} rows, offset ${offH}h`);
    db.exec("COMMIT");
    console.log(`[tz-shift] converted ${total} timestamp values UTC→Eastern (backup: ${dbPath}.pre-tzshift.bak)`);
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    console.error("[tz-shift] failed:", e);
  }
}

// The Mobile App Setup walkthrough — a sequence of animated steps rendered by GuideWalkthrough.
// Each step: `art` = which animated illustration to show, plus editable title/text. Ties into the
// System QR card the customer was handed. Kept brand-neutral so the owner can tailor the app name.
const MOBILE_SETUP_GUIDE = {
  intro: "",
  surface: "mobile",
  order: 1,
  ready: true,
  // `flow` turns the setup-specific screens on. Other guides leave these off and are a plain
  // step-through — a troubleshooting guide shouldn't demand a System QR before showing anything.
  flow: { askPlatform: true, needsSystem: true, consent: true, addMore: true },
  steps: [
    // The activation code FIRST. The last step asks them to pick it from their album, so they need
    // it saved before they start — and it is the one thing they came here for. showQr renders the
    // live picker (save / text it) off the system resolved by the intro; with no system resolved it
    // falls back to the animated QR filler, so a public visitor still gets a sane first step.
    { showQr: true, title: "Your activation code", text: "This is your system's code. Save it to your phone now — you'll pick it from your album at the last step." },
    // store:true makes the mockup + a button link to the right listing for their platform.
    { art: "download", image: "/guides/annke/01.png", title: "Get the app",       text: "Install Annke Vision.", store: true },
    { art: "account",  image: "/guides/annke/02.png", title: "Open it",           text: "Tap Register.",                          tap: { x: 18, y: 44, w: 32, h: 5 } },
    { art: "account",  image: "/guides/annke/03.png", title: "Agree",             text: "Tap Agree.",                             tap: { x: 50, y: 60, w: 60, h: 6 } },
    { art: "account",  image: "/guides/annke/04.png", title: "Pick your country", text: "Choose USA." },
    { art: "account",  image: "/guides/annke/05.png", title: "Use your phone",    text: "Tap “Register by Mobile Phone Number.”", tap: { x: 50, y: 94, w: 68, h: 4 } },
    // 06 and 07 are the same screen (before/after typing), so they're one step — splitting them let
    // people submit the form on "06" before the password instruction ever appeared.
    { art: "account",  image: "/guides/annke/07.png", title: "Number and password", text: "Type your mobile number, set the password to {PASSWORD}, then tap Get Security Code.", tap: [{ x: 50, y: 28, w: 82, h: 6 }, { x: 50, y: 40, w: 82, h: 6 }, { x: 50, y: 88, w: 88, h: 6 }], why: "Use this exact password — not a personal one. It’s the shared password we agreed on." },
    { art: "account",  image: "/guides/annke/08.png", title: "Enter the code",    text: "Check your texts. Tap Finish.",          tap: { x: 50, y: 32, w: 82, h: 7 } },
    { art: "device",   image: "/guides/annke/09.png", title: "Add a device",      text: "Tap Add Device.",                        tap: { x: 50, y: 61, w: 58, h: 7 } },
    { art: "qr",       image: "/guides/annke/10.png", title: "Choose Scan QR",    text: "Tap Scan QR Code.",                      tap: { x: 50, y: 78, w: 84, h: 7 } },
    { art: "qr",       image: "/guides/annke/11.png", title: "Upload your QR",    text: "Tap Album, then pick the QR code we gave you.", tap: { x: 21, y: 90, w: 18, h: 9 } },
  ],
};

// The rest of the Welcome Package, as interactive guides. Step text is condensed from the printed
// booklet — short lines, one action each, because these are read on a phone by someone who is not
// technical. Screenshots get attached per step later; until then each step falls back to its `art`
// animation. `flow: {}` means a plain step-through: no platform question, no System QR, no consent.
// NOTE: the booklet's "Password1" is replaced everywhere by {PASSWORD} (Cam + the system ZIP).
const GUIDE_SEED = [
  {
    // The showcase reel — what the system can do, in the app. Steps use `art` filler animations and
    // `video`/`image` slots the owner maps to real captures later. `landscape:true` rotates the
    // phone for the full-screen playback beat.
    slug: "system-demo", title: "System Demo", surface: "demo", order: 1, ready: false, category: "Demo",
    steps: [
      { art: "device",   image: "/guides/annke/09.png", title: "Open your system", text: "Tap your recorder to jump in." },
      { art: "live",     video: "/demo/live.mp4",  videoLandscape: "/demo/live-land.mp4",  title: "Live view",  text: "Every camera, live. Rotate your phone for the wide view." },
      { art: "notify",                                   title: "Get alerts",     text: "Motion alerts arrive the moment they happen." },
      { art: "playback", video: "/demo/playback.mp4", videoLandscape: "/demo/playback-land.mp4", title: "Playback", text: "Scrub back through the whole day." },
      { art: "playback", landscape: true, video: "/demo/playback-land.mp4", title: "Full screen", text: "Rotate your phone for a full-screen view." },
      { art: "zoom",                                     title: "Zoom the timeline", text: "Pinch to find the exact moment." },
      { art: "screenshot",                               title: "Screenshot",     text: "Grab a still and save it to your photos." },
      { art: "clip",                                     title: "Save a clip",    text: "Trim a moment and share it." },
    ],
  },
  {
    slug: "admin-transfer", title: "Add Your System", surface: "nvr", order: 2, ready: false, category: "Getting Started",
    steps: [
      { art: "device", device: "monitor", title: "Wake the recorder",   text: "Right-click anywhere on the recorder’s screen." },
      { art: "device", device: "monitor", title: "Open the menu",       text: "Choose Menu." },
      { art: "device", device: "monitor", title: "Go to Network",       text: "Pick Network on the left." },
      { art: "device", device: "monitor", title: "Platform Access",     text: "Choose the middle option: Platform Access." },
      { art: "device", device: "monitor", title: "Check it says Online", text: "If it doesn’t say Online, call us before going further." },
      { art: "qr",     title: "Open the app",        text: "On your phone, open Annke Vision." },
      { art: "qr",     title: "Tap +",               text: "Tap the + in the top right corner." },
      { art: "qr",     title: "Scan QR Code",        text: "Choose Scan QR Code." },
      { art: "qr",     title: "Scan the recorder",   text: "Point your phone at the QR code on the recorder’s screen. Your system is added." },
    ],
  },
  {
    slug: "share-system", title: "Share With Family", surface: "mobile", order: 2, ready: true, category: "Everyday Use",
    // Mirrors the SHARE_STEPS flow built into mobile-setup (guide-walkthrough.jsx): colour key,
    // whose-phone badges, the built-in QR picker, and the scan/upload + accept steps. Keep in sync.
    steps: [
      { legend: true, title: "Two phones", text: "This part moves between two phones. Green steps are on YOUR phone. Red steps are on their device." },
      { who: "them", image: "/guides/annke/01.png",       title: "They get the app",   text: "Have them install Annke Vision." },
      { who: "you",  showQr: true,                          title: "Share your QR",      text: "Pick which system to share, then hold the QR up for them to scan — or text it to them." },
      { who: "them", image: "/guides/annke/11.png",       title: "Scan or upload",     text: "They point at your QR to scan it — or tap Album (bottom-left) to pick the photo you sent.", tap: { x: 21, y: 90, w: 18, h: 9 } },
      { who: "them", image: "/guides/annke/share-01.png", title: "Apply for Sharing",  text: "They tap Apply for Sharing.",         tap: { x: 50, y: 66, w: 70, h: 6 } },
      { who: "them", image: "/guides/annke/share-02.png", title: "Request sent",       text: "They tap OK.",                        tap: { x: 50, y: 58, w: 40, h: 6 } },
      { who: "you",  image: "/guides/annke/share-03.png", title: "Check your phone",   text: "“You have 1 new sharing” appears at the top. Tap it.", tap: { x: 50, y: 13, w: 97, h: 5 } },
      { who: "you",  image: "/guides/annke/share-04.png", title: "Check the number",   text: "Make sure the number is theirs, then tap the system to choose cameras.",
        tap: [{ x: 50, y: 25, w: 92, h: 5 }, { x: 50, y: 18, w: 92, h: 6 }],
        why: "Only accept a request from a number you recognise. Accepting gives that person live view of your cameras." },
      { who: "you",  image: "/guides/annke/share-05.png", title: "Pick cameras",       text: "Tick the cameras to share, then tap Finish.", tap: [{ x: 50, y: 16, w: 60, h: 4 }, { x: 50, y: 95, w: 92, h: 5 }] },
      { who: "you",  image: "/guides/annke/share-04.png", title: "Accept",             text: "You’re back here. Tap Accept — they’re in.", tap: { x: 75, y: 34, w: 48, h: 5 } },
    ],
  },
  {
    slug: "nvr-time-sync", title: "Set the Time", surface: "nvr", order: 3, ready: false, category: "Troubleshooting",
    steps: [
      { art: "device", title: "Open the app",       text: "Go to the Home screen." },
      { art: "device", title: "Open the menu",      text: "Tap the three dots next to your system." },
      { art: "device", title: "Settings",           text: "Choose Settings." },
      { art: "device", title: "Web Configuration",  text: "Tap Web Configuration." },
      { art: "device", title: "Confirm",            text: "When it asks to Select NVR/DVR, tap OK." },
      { art: "device", title: "System",             text: "Choose System from the left menu." },
      { art: "device", title: "System Settings",    text: "Tap System Settings." },
      { art: "device", title: "Time Settings",      text: "Switch to the Time Settings tab." },
      { art: "device", title: "Manual Time Sync",   text: "Turn on Manual Time Sync." },
      { art: "device", title: "Sync",               text: "Tap Sync with Mobile Time, then Save." },
    ],
  },
  {
    slug: "rename-cameras", title: "Rename Cameras", surface: "nvr", order: 4, ready: false, category: "Everyday Use",
    steps: [
      { art: "device", title: "Open the app",      text: "Open Annke Vision." },
      { art: "device", title: "Open the menu",     text: "Tap the three dots next to your system." },
      { art: "device", title: "Settings",          text: "Choose Settings." },
      { art: "device", title: "Channel Management", text: "Tap Channel Management." },
      { art: "device", title: "Pick a camera",     text: "Choose the camera you want to rename." },
      { art: "name",   title: "Type the new name", text: "Tap Channel Name and type it — “Front Door,” “Driveway.”" },
      { art: "name",   title: "Save",              text: "Tap the check mark in the top right. You’ll see Completed." },
    ],
  },
  {
    slug: "admin-pattern", title: "Admin Pattern", surface: "nvr", order: 1, ready: true, category: "Getting Started",
    steps: [
      // One screen, one gesture — the recorder asks for the pattern and that is the whole task. The
      // reveal draws the G over the real lock screen, then fades to the live cameras.
      { title: "Draw the G",
        text: "When the recorder asks for the pattern, draw the G — start top-right and trace it as shown.",
        reveal: { lockedSrc: "/guides/nvr/pattern-locked.png", cleanSrc: "/guides/nvr/pattern-clean.png", pattern: [3, 2, 1, 4, 7, 8, 9, 6, 5] },
        why: "This is the admin pattern for your system. Keep it private — it unlocks settings that can turn cameras off." },
    ],
  },
  {
    slug: "mic-off", title: "Turn Off the Mic", surface: "nvr", order: 5, ready: false, category: "Everyday Use",
    steps: [
      { art: "device", title: "Open the app",      text: "Tap Home in the bottom left." },
      { art: "device", title: "Open the menu",     text: "Find your system and tap the three dots." },
      { art: "device", title: "Settings",          text: "Choose Settings, then Web Configuration." },
      { art: "device", title: "Confirm",           text: "When it asks to Select NVR/DVR, tap OK." },
      { art: "device", title: "Video and Audio",   text: "Under Configuration, tap Video and Audio — then tap it again for the channel list." },
      { art: "device", title: "Pick a camera",     text: "Choose the camera you want to change." },
      { art: "device", title: "Video Stream Only", text: "Tap Video Type and change it from Video and Audio to Video Stream Only." },
      { art: "device", title: "Save",              text: "Tap OK, then Save. You’ll see Saved.",
        why: "Audio recording laws vary by state. Please check your local laws, or ask an attorney, before recording audio." },
    ],
  },
  {
    slug: "change-passwords", title: "Change Passwords", surface: "nvr", order: 6, ready: false, category: "Getting Started",
    steps: [
      { art: "account", title: "Open More",        text: "In the app, tap More in the bottom right." },
      { art: "account", title: "Tap your account", text: "Tap your name, email, or phone number at the top." },
      { art: "account", title: "Account Manager",  text: "Open Account Manager." },
      { art: "account", title: "Change password",  text: "Choose Change App Account Password." },
      { art: "account", title: "Old, then new",    text: "Enter {PASSWORD}, then your new password. Confirm and save.",
        why: "Write the new password down and keep it somewhere safe. If it’s lost, a reset can cost $100–$300 depending on your system." },
      { art: "device",  title: "Now the recorder", text: "For the recorder itself: Home → three dots → Settings → Web Configuration → NVR/DVR." },
      { art: "device",  title: "User Management",  text: "Tap System, then User Management." },
      { art: "device",  title: "Edit Admin",       text: "Tap Admin, then Edit." },
      { art: "device",  title: "Set the new one",  text: "Enter the current password, then the new one. Confirm and save." },
    ],
  },
  {
    slug: "add-system-user", title: "Add a User", surface: "nvr", order: 7, ready: false, category: "Everyday Use",
    steps: [
      { art: "device", title: "Open User Management", text: "Home → three dots → Settings → Web Configuration → System → User Management." },
      { art: "name",   title: "Tap +",                text: "Tap the + in the top right." },
      { art: "name",   title: "Fill in their details", text: "Enter their name and password." },
      { art: "device", title: "Choose permissions",   text: "Pick what they’re allowed to do." },
      { art: "device", title: "Save",                 text: "Save. Limiting permissions keeps admin-only settings safe.",
        why: "Give family and staff their own limited user instead of the admin login — it stops accidental changes to the system." },
    ],
  },
  {
    slug: "monthly-reset", title: "Monthly Reset", surface: "nvr", order: 8, ready: false, category: "Troubleshooting",
    steps: [
      { art: "device", title: "Why reset",     text: "A monthly restart fixes about 90% of common problems and keeps your system healthy." },
      { art: "device", title: "Power it off",  text: "Unplug the recorder for 1–2 minutes." },
      { art: "device", title: "Power it on",   text: "Plug it back in and give it a few minutes to come up." },
      { art: "device", title: "Still stuck?",  text: `If a camera is still offline, call us at ${SUPPORT_PHONE}. We’re here 24/7.` },
    ],
  },
];

// Starter knowledge-base content — editable/archivable from the Support page. Kept generic (no
// customer data) so it's a useful template the owner can rewrite.
const SUPPORT_SEED = [
  { category: "Getting Started", pinned: 1, title: "How do I access my project portal?",
    body: "Go to the login page and choose the “Project ID” tab. Enter your Project ID — the full ID (e.g. ASC00SK) or just its last 4 digits — then enter the PIN printed on your service agreement. Your PIN is usually the last 4 digits of the phone number on file." },
  { category: "Getting Started", pinned: 0, title: "What do the project stages mean?",
    body: "Every project moves through: Inquiry → Site Survey → Proposal → Approval & Deposit → Schedule → Install → QC → Payment → Completion. Your portal always shows the current stage and the one action needed next." },
  { category: "Billing", pinned: 0, title: "How is my deposit calculated?",
    body: "The deposit is a percentage of the pre-tax project total (typically 50%). It’s shown on your proposal and must be received before the work order is scheduled. The remaining balance is due at completion unless your agreement says otherwise." },
  { category: "Billing", pinned: 0, title: "What is the PCP credit on my invoice?",
    body: "The Performance Credit Program (PCP) is a discretionary labor credit we may apply back to your project. When one is granted, it appears as a credit line on your proposal and you can approve it in one click from your portal." },
  { category: "Technical", pinned: 0, title: "My camera is offline — what should I do?",
    body: "First check the camera has power and the network cable is seated. Power-cycle the NVR (unplug 30 seconds, plug back in). If it’s still offline after a few minutes, open a support ticket from your portal with the camera name and we’ll dispatch a technician." },
  { category: "Warranty", pinned: 0, title: "What does my warranty cover?",
    body: "Standard installs carry a workmanship warranty (6, 12, or 24 months — see your completion record). It covers labor to correct install-related faults. Hardware is covered by the manufacturer’s warranty. Accidental damage and power surges are not covered." },
];

// Technician-facing knowledge base — field diagnostics and service-call procedure. Blunt and
// technical on purpose; this is for staff on a call, not customers. Seeded with audience:'tech'.
const TECH_SUPPORT_SEED = [
  { category: "Service Calls", pinned: 1, title: "Service call — arrival checklist",
    body: "1. Confirm the ticket + system model before leaving. 2. Verify the reported fault yourself; don't trust the description. 3. Check NVR status page (Menu → Maintenance → System Info) and note firmware. 4. Photograph the rack/NVR and any fault before touching anything. 5. Log the fix and parts used on the ticket, with before/after photos." },
  { category: "Cameras", pinned: 0, title: "Camera offline — diagnostic order",
    body: "Work outside-in: 1. PoE — check the switch/NVR port LED; move the camera to a known-good port. 2. Cable — test with a spare patch lead; re-terminate if the run is suspect (TIA-568B both ends). 3. Power budget — sum camera wattage vs switch PoE budget; IR cameras spike at night. 4. IP conflict — ping the camera IP; check for a duplicate. 5. Camera — factory-reset (hold reset 15s), re-add. If still dead after a known-good port + cable + power, RMA the camera." },
  { category: "Cameras", pinned: 0, title: "No image at night / IR not working",
    body: "Daytime fine, night black = IR or exposure. 1. Confirm IR LEDs glow faint red in the dark (phone camera sees them). 2. Check for spider webs / dust on the dome — #1 cause of night glare and false motion. 3. Day/Night mode set to Auto, not Colour. 4. IR cut filter should click at dusk — listen for it. 5. If LEDs are dead, it's a hardware fault → RMA." },
  { category: "Recorder", pinned: 0, title: "NVR not recording",
    body: "1. Storage — Menu → HDD: is the disk Normal, or Uninitialised/Error? Initialise a new disk; a failing disk shows SMART warnings. 2. Recording schedule — confirm Continuous or Motion is actually enabled on the channel, all-day. 3. Overwrite — if the disk is full and overwrite is off, recording stops. Turn on Overwrite. 4. Channel — a camera in a fault state won't record; fix the feed first. Note SMART health on the ticket if the disk is aging." },
  { category: "Network", pinned: 0, title: "Remote view fails but local works",
    body: "Local live view fine, app/remote fails = WAN/P2P. 1. NVR → Network → Platform Access (P2P): status must read Online. 2. Check the NVR has a valid gateway + DNS (DHCP or static that matches the LAN). 3. Router — no double-NAT; P2P needs outbound 443/UDP. 4. Re-add the device in Annke Vision if the P2P register is stale. Avoid manual port-forwarding unless P2P is blocked on-site." },
  { category: "Recorder", pinned: 0, title: "Forgotten admin password / lockout",
    body: "Do NOT hard-reset a live system — it wipes camera bindings and recordings config. 1. Try the shared Cam+ZIP password if within the first-week window. 2. Use the pattern unlock if set. 3. If truly locked, generate a reset code via the recorder's date-based flow and contact the manufacturer with the device serial. Resets on complex systems bill $100–$300; quote before proceeding." },
];

function makePins(accessId) {
  let h = 0;
  for (let i = 0; i < accessId.length; i++) h = (h * 31 + accessId.charCodeAt(i)) >>> 0;
  const customer = String(1000 + (h % 9000));
  const tech = String(100000 + ((h * 7 + 13) % 900000));
  return { customer, tech };
}

// Owner rule: a project's customer PIN is ALWAYS the last 4 digits of the contact phone.
// Returns null when there's no usable phone (caller falls back to a derived PIN).
function phonePin(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  return d.length >= 4 ? d.slice(-4) : null;
}

// Internal-user PIN login (owner rule): every staff member — tech, sales, manager, admin —
// can PIN into a project with the LAST 4 OF THEIR OWN PHONE, or a custom PIN if one is set
// on their account (users.pin_custom). Custom PINs win over phone matches so an admin-set
// PIN can never be shadowed by someone else's phone digits. Returns the matched user or null.
export function findInternalUserByPin(entered) {
  const pin = String(entered || "").replace(/\D/g, "");
  if (pin.length !== 4) return null;
  const staff = db.prepare(
    "SELECT * FROM users WHERE role IN ('tech','sales','manager','admin') AND (disabled IS NULL OR disabled=0)"
  ).all();
  return staff.find((u) => u.pin_custom && String(u.pin_custom).trim() === pin)
      || staff.find((u) => !u.pin_custom && phonePin(u.phone) === pin)
      || null;
}

// An internal user's effective project PIN: their custom PIN if set, else last-4-of-phone.
// CAREFUL: this needs a row that actually CARRIES pin_custom. getUserById / getUserByEmail project a
// safe column list that deliberately leaves the PIN out, so passing one of those rows here silently
// falls through to the phone digits — which would ignore an office-set PIN and accept the phone
// instead. To CHECK someone's PIN, use userPinMatches below; it reads the column itself.
export function userEffectivePin(user) {
  return user?.pin_custom ? String(user.pin_custom).trim() : phonePin(user?.phone);
}
// Does `entered` match this staff member's own effective PIN? The PIN is read, compared and discarded
// here — it is never returned, so no caller can hold it, log it or send it anywhere. A disabled
// account, an account with no PIN at all, or anything that isn't 4 digits is a plain `false`.
export function userPinMatches(userId, entered) {
  const pin = String(entered || "").replace(/\D/g, "");
  if (pin.length !== 4 || userId == null) return false;
  const u = db.prepare("SELECT pin_custom, phone, disabled FROM users WHERE id = ?").get(Number(userId));
  if (!u || u.disabled) return false;
  const expected = userEffectivePin(u);
  return !!expected && String(expected) === pin;
}
// Whether they have one at all — so the UI can say "ask the office to set one" instead of "wrong PIN".
export function userHasPin(userId) {
  if (userId == null) return false;
  const u = db.prepare("SELECT pin_custom, phone FROM users WHERE id = ?").get(Number(userId));
  return !!(u && userEffectivePin(u));
}

// The primary admin account (lowest id) — who the master admin PIN logs in AS, so that override
// gets a real cross-project session (dashboard access + correct attribution), not a synthetic one.
export function getPrimaryAdmin() {
  return db.prepare("SELECT * FROM users WHERE role='admin' AND (disabled IS NULL OR disabled=0) ORDER BY id ASC LIMIT 1").get() || null;
}

// Active admin accounts with a real email — the default recipients for internal "contract signed"
// notifications (a vault ADMIN_NOTIFY_EMAIL override wins in the email layer). Authorized recipients only.
export function getAdminRecipients() {
  return db.prepare("SELECT name, email FROM users WHERE role='admin' AND (disabled IS NULL OR disabled=0) AND email IS NOT NULL AND TRIM(email) != ''").all();
}

// Projects that have a generated System QR — powers the guide's "which system?" picker.
// Pass the caller's own scope (all for admin/manager; a single customer's list in their portal).
export function getProjectsWithSystemQr(rows) {
  const src = rows || db.prepare("SELECT access_id, customer, address, system_qr FROM projects WHERE system_qr IS NOT NULL AND system_qr != ''").all();
  return src
    .filter((p) => p.system_qr)
    .map((p) => ({
      access_id: p.access_id,
      customer: p.customer || p.access_id,
      system_qr: p.system_qr,
      // ZIP drives the app password (Cam<ZIP>) — pulled from the project address.
      zip: (String(p.address || "").match(/\b(\d{5})(?:-\d{4})?\b/) || [])[1] || "",
    }));
}

// Admin System-QR library: every project that has a QR, with the fields you'd search by
// (customer, address, phone, ID). The QR image itself lives in system_qr (a data URL).
// Site-survey library — every project's survey in one searchable place, WITH the finished
// background photo as a thumbnail. Reads the new tool (survey2: floors[].bg + devices[]) first,
// falling back to the legacy engine (survey: floors[].markers + B.rooms) for historical projects.
export function getSurveyLibrary() {
  const THUMB_CAP = 700 * 1024;   // chars — larger first backgrounds ship as a count-only card
  return db.prepare(
    `SELECT p.access_id, p.customer, p.address, p.contact_name, p.created_at,
            t2.data AS s2, t2.updated_by AS ub2, t2.updated_at AS ua2,
            t1.data AS s1, t1.updated_by AS ub1, t1.updated_at AS ua1
       FROM projects p
       LEFT JOIN project_tool_data t2 ON t2.project_access_id = p.access_id AND t2.tool = 'survey2'
       LEFT JOIN project_tool_data t1 ON t1.project_access_id = p.access_id AND t1.tool = 'survey'
      ORDER BY (COALESCE(t2.data,t1.data) IS NOT NULL) DESC, COALESCE(t2.updated_at,t1.updated_at,'') DESC, p.id DESC`
  ).all().map((p) => {
    let floors = 0, devices = 0, rooms = 0, title = "", thumb = null, submitted = false, parsed = false;
    // New tool (survey2): each floor carries a bg image + placed devices — show the first bg as a thumb.
    try {
      const d = JSON.parse(p.s2 || "null");
      if (d && Array.isArray(d.floors)) {
        parsed = true;
        submitted = !!d.submitted;
        const real = d.floors.filter((f) => f && (f.started || f.bg || (f.devices || []).length));
        floors = real.length;
        for (const f of real) devices += (f.devices || []).length;
        const bg = real.map((f) => f && f.bg).find((b) => typeof b === "string" && b.startsWith("data:image"));
        if (bg && bg.length <= THUMB_CAP) thumb = bg;
      }
    } catch { /* bad blob */ }
    // Legacy engine (survey): counts only.
    if (!parsed) {
      try {
        const d = JSON.parse(p.s1 || "null");
        if (d && Array.isArray(d.floors)) {
          title = d.surveyTitle || "";
          floors = d.floors.length;
          for (const f of d.floors) { devices += (f?.markers || []).length; rooms += (f?.B?.rooms || []).length; }
        }
      } catch { /* bad blob */ }
    }
    return {
      access_id: p.access_id,
      customer: p.customer || p.contact_name || p.access_id,
      address: p.address || "",
      has: floors > 0 || devices > 0,
      title, floors, devices, rooms, thumb, submitted,
      updated_by: p.ub2 || p.ub1 || null,
      updated_at: p.ua2 || p.ua1 || null,
    };
  });
}

// ---- Global floor-plan library (reusable finished plans) ----
// Save a finished plan for reuse. Deduped by content hash so re-saving the same image is a no-op.
export function addFloorplan({ image, thumb, name, project, kind, actor } = {}) {
  if (typeof image !== "string" || !image.startsWith("data:image")) return { ok: false, error: "no image" };
  const hash = createHash("sha256").update(image).digest("hex");
  const hit = db.prepare("SELECT id FROM floorplan_library WHERE hash=?").get(hash);
  if (hit) return { ok: true, id: hit.id, dup: true };
  const r = db.prepare(
    "INSERT INTO floorplan_library (name,image,thumb,hash,source_project,kind,created_by) VALUES (?,?,?,?,?,?,?)"
  ).run(name || null, image, thumb || null, hash, project || null, kind || "aerial", actor || null);
  return { ok: true, id: Number(r.lastInsertRowid) };
}
// List for the picker grid — thumbs only (full image fetched on pick), newest first. When `project`
// is given, only that project's own saved plans are returned (the survey library is per-project — you
// reuse plans you made HERE, not every other job's aerials).
export function listFloorplans(limit = 60, project = null) {
  const lim = Math.max(1, Math.min(200, limit));
  if (project) {
    return db.prepare(
      "SELECT id,name,COALESCE(thumb,image) AS thumb,source_project,kind,created_at FROM floorplan_library WHERE source_project=? ORDER BY id DESC LIMIT ?"
    ).all(String(project), lim);
  }
  return db.prepare(
    "SELECT id,name,COALESCE(thumb,image) AS thumb,source_project,kind,created_at FROM floorplan_library ORDER BY id DESC LIMIT ?"
  ).all(lim);
}
// Full plan image by id (fetched when the user actually picks one).
export function getFloorplan(id) {
  return db.prepare("SELECT id,name,image,kind FROM floorplan_library WHERE id=?").get(Number(id) || 0) || null;
}
// Remove a saved plan from the library. Scoped to a project when given, so a survey can only delete
// the plans it owns (never another job's). Returns how many rows went.
export function deleteFloorplan(id, project = null) {
  const nid = Number(id) || 0;
  const r = project
    ? db.prepare("DELETE FROM floorplan_library WHERE id=? AND source_project=?").run(nid, String(project))
    : db.prepare("DELETE FROM floorplan_library WHERE id=?").run(nid);
  return { ok: true, removed: r.changes };
}

// Mockup library — every project's mockup with a first-photo thumbnail. Photos are inline data
// URLs (megabytes per project), so the thumb ships only when reasonably sized; the card always
// carries the count and links into the project's mockup tool.
export function getMockupLibrary() {
  const THUMB_CAP = 400 * 1024;   // chars — bigger first photos ship as count-only cards
  return db.prepare(
    `SELECT p.access_id, p.customer, p.address, p.contact_name, p.created_at,
            t.data AS mockup_data, t.updated_by, t.updated_at
       FROM projects p
       LEFT JOIN project_tool_data t ON t.project_access_id = p.access_id AND t.tool = 'mockup'
      ORDER BY (t.data IS NOT NULL) DESC, COALESCE(t.updated_at,'') DESC, p.id DESC`
  ).all().map((p) => {
    let count = 0, thumb = null;
    try {
      const d = JSON.parse(p.mockup_data || "null");
      const photos = Array.isArray(d?.photos) ? d.photos.filter(Boolean) : [];
      count = photos.length;
      const first = photos.find((x) => typeof x === "string" && x.startsWith("data:image"));
      if (first && first.length <= THUMB_CAP) thumb = first;
    } catch { /* bad blob */ }
    return {
      access_id: p.access_id,
      customer: p.customer || p.contact_name || p.access_id,
      address: p.address || "",
      has: count > 0,
      count, thumb,
      updated_by: p.updated_by || null,
      updated_at: p.updated_at || null,
    };
  });
}

// Proposal library — every project with its active (latest non-superseded) proposal in one place.
// Mirrors the survey/mockup libraries: numbers computed server-side, status + total ship to the
// card. Empties list too (so a project still needing a proposal is findable), but hide by default.
export function getProposalLibrary() {
  return db.prepare(
    `SELECT p.access_id, p.customer, p.address, p.contact_name,
            pr.id AS pid, pr.version, pr.status, pr.payload, pr.tax_rate, pr.deposit_pct,
            pr.accepted_options, pr.signed_name, pr.created_by_name, pr.updated_at, pr.sent_at
       FROM projects p
       LEFT JOIN proposals pr
         ON pr.project_access_id = p.access_id
        AND pr.id = (SELECT x.id FROM proposals x
                      WHERE x.project_access_id = p.access_id AND x.status != 'superseded'
                      ORDER BY x.version DESC, x.id DESC LIMIT 1)
      ORDER BY (pr.id IS NOT NULL) DESC, COALESCE(pr.updated_at, pr.sent_at, '') DESC, p.id DESC`
  ).all().map((r) => {
    let total = 0, items = 0, options = 0;
    const accepted = (() => { try { return JSON.parse(r.accepted_options || "[]"); } catch { return []; } })();
    if (r.payload) {
      try {
        const pl = JSON.parse(r.payload);
        options = (pl.options || []).length;
        const opt = (pl.options || []).find((o) => accepted.includes(o.id)) || (pl.options || [])[0];
        if (opt) {
          total = optionTotals(opt, r.tax_rate, pl.discount, r.deposit_pct, pl.pcp_credit).grand;
          (opt.services || []).forEach((s) => { items += (s.items || []).length; });
        }
      } catch { /* bad payload */ }
    }
    return {
      access_id: r.access_id,
      customer: r.customer || r.contact_name || r.access_id,
      address: r.address || "",
      has: !!r.pid,
      status: r.status || null,          // draft | sent | changes_requested | accepted | declined
      version: r.version || null,
      total, items, options,
      signed: !!r.signed_name,
      accepted_count: accepted.length,
      updated_by: resolvePreparerName(r.created_by_name),
      updated_at: r.updated_at || r.sent_at || null,
    };
  });
}

// Accounts receivable — every BILLED project (proposal sent or beyond), bucketed by how firm the
// money is (owner's rule):
//   • unsigned (sent, not signed)      → "pending"   — a tentative receivable (whole total pending)
//   • signed (agreement signed)        → "signed"    — 50% of the total is due now (the deposit)
//   • completed (job done)             → "completed" — 100% of the total is due
//   • closed/declined & never signed   → "jobs"      — a dead job, NOT a receivable
// `expected` is the amount owed at the current state; balance = expected − confirmed paid. Totals
// use the same option+add-on math the payment stage trusts, so figures agree everywhere.
// Build the canonical financial state from a joined projects+proposals row + its money figures. ONE place
// that maps DB columns → resolver input, so every surface (AR page, project page, dashboard, customer view)
// derives identical state from lib/receivables-model.js.
function financialStateFromRow(r, { total, paid, pendingPay, lastPay }) {
  const declined = r.status === "declined";
  return resolveProjectFinancialState({
    stage: r.stage,
    total,
    depositPct: r.deposit_pct,
    approved: r.status === "accepted",
    approvedAt: r.selected_at,
    signed: !!r.signed_name,
    signedAt: r.signed_at,
    signatureDeadline: r.signature_deadline,
    completed: !!r.completed_at || r.stage === "completion" || r.category === "completed",
    completedAt: r.completed_at,
    closed: !!r.lost_at || declined,
    closedAt: r.lost_at || r.declined_at,
    reopenedAt: r.reopened_at,
    paidConfirmed: paid,
    pendingPayments: pendingPay,
    lastPaymentAt: lastPay,
  });
}

// Accounts Receivable — one row per project that has reached Approved/Accepted OR Signed (or is Closed,
// for history). Every money figure + bucket comes from the ONE canonical resolver (lib/receivables-model.js)
// so the AR page, project page and dashboard can't disagree. Unsigned-approved deals appear (Awaiting
// Signature) but are NEVER counted as money due.
// Does this payment count as money received? Four call sites answer "is it paid?" and all four used
// `status !== "pending"`, which is ALLOW-BY-DEFAULT: any status that is not the single value
// "pending" counted as cash in hand. Only "pending" and "confirmed" are ever written today, so this
// is the same answer on every existing row - but the moment anyone adds failure handling, a
// `status = 'failed'` row would have inflated `paid` and shrunk `balance` on a real invoice
// (docs/blocked.md B9). Name the one status that means paid.
const paymentCounts = (p) => p?.status === "confirmed";

export function getReceivables() {
  const dOnly = (v) => (v ? String(v).slice(0, 10) : null);
  const iso = (d) => (d instanceof Date ? d.toISOString() : (d || null));
  // AR is CONTRACTUAL money → it joins the PUBLISHED version (latest sent), never the staff working
  // draft. LEFT JOIN so a lost deal with no sent proposal still appears via lost_at. (Was: non-
  // superseded resolver, which joined an in-progress draft and dropped a signed/accepted project from
  // AR the moment it was revised, because the draft's status/signature failed the WHERE filter.)
  return db.prepare(
    `SELECT p.access_id, p.customer, p.contact_name, p.address, p.stage, p.category,
            p.contact_phone, p.contact_email, p.completed_at, p.lost_at, p.lost_reason, p.lost_kind,
            p.lost_by, p.lost_prev_stage, p.reopened_at, p.ar_archived_at,
            pr.status, pr.payload, pr.tax_rate, pr.deposit_pct,
            pr.accepted_options, pr.declined_options, pr.selected_option, pr.selected_at, pr.signed_name, pr.signed_at,
            pr.signature_deadline, pr.declined_at, pr.declined_reason, pr.sent_at, pr.updated_at
       FROM projects p
       LEFT JOIN proposals pr
         ON pr.id = (SELECT x.id FROM proposals x
                      WHERE x.project_access_id = p.access_id AND x.sent_at IS NOT NULL
                      ORDER BY x.version DESC, x.id DESC LIMIT 1)
      WHERE p.sandbox_of IS NULL AND (pr.id IS NOT NULL OR p.lost_at IS NOT NULL)
      ORDER BY p.id DESC`
  ).all().map((r) => {
    // A published row a newer draft has superseded reports its real contractual status, not 'superseded'.
    r.status = effectivePublishedStatus(r);
    let grand = 0;
    try {
      const pl = JSON.parse(r.payload);
      const acceptedIds = (() => {
        try { const a = JSON.parse(r.accepted_options || "[]"); return a.length ? a : (r.selected_option ? [r.selected_option] : []); }
        catch { return r.selected_option ? [r.selected_option] : []; }
      })();
      const acceptedOpts = (pl.options || []).filter((o) => acceptedIds.includes(o.id));
      const shown = acceptedOpts.length ? acceptedOpts : [(pl.options || [])[0]].filter(Boolean);
      grand = shown.reduce((s, o) => s + optionTotals(o, r.tax_rate, pl.discount, r.deposit_pct, pl.pcp_credit).grand, 0);
    } catch { /* bad payload */ }
    const addons = getApprovedAddons(r.access_id);
    const total  = grand + (addons?.total || 0);
    const pays = db.prepare("SELECT amount, status, created_at, paid_at FROM project_payments WHERE project_access_id=?").all(r.access_id);
    const paid    = pays.filter(paymentCounts).reduce((s, x) => s + (+x.amount || 0), 0);
    const pendingPay = pays.filter((x) => x.status === "pending").reduce((s, x) => s + (+x.amount || 0), 0);
    const lastPay = pays.map((x) => x.paid_at || x.created_at).filter(Boolean).sort().slice(-1)[0] || null;

    const declined = r.status === "declined";
    const st = financialStateFromRow(r, { total, paid, pendingPay, lastPay });

    return {
      access_id: r.access_id,
      customer: r.customer || r.contact_name || r.access_id,
      address: r.address || "",
      phone: r.contact_phone || null,
      stage: r.stage,
      status: r.status,
      financialState: st.financialState,          // awaiting_signature | awaiting_deposit | due_now | pending | collected | closed | none
      isReceivable: st.isReceivable,
      amountDueNow: st.amountDueNow,               // real obligation currently due (0 for Awaiting Signature)
      pendingAmount: st.pendingAmount,             // scheduled-but-not-yet-due
      paid,                                        // confirmed collected
      pending: pendingPay,                         // customer-submitted, awaiting staff confirm
      balance: st.balance,                         // contract remaining
      total,                                       // full contract value
      agingDays: st.agingDays,
      agingBasis: st.agingBasis,
      signatureDeadline: dOnly(iso(st.signatureDeadline)),
      signatureOverdue: st.signatureOverdue,
      closed: st.financialState === FS.CLOSED,
      closeKind: r.lost_kind || (declined ? "declined" : null),
      closeReason: r.lost_reason || (declined ? (r.declined_reason || "Declined") : null),
      closedAt: dOnly(r.lost_at || r.declined_at),
      archived: !!r.ar_archived_at,                // hidden from the active portal (written off / parked)
      billedAt: dOnly(r.sent_at),                  // when it became a receivable (proposal sent)
      lastActivity: dOnly(lastPay || r.sent_at || r.updated_at),
      lastPay,
      paidInFull: st.financialState === FS.COLLECTED,
    };
  }).filter((r) => (r.isReceivable || r.closed) && r.total > 0);
}

// Single-project financial state — the SAME canonical path as getReceivables, for the project page /
// dashboard / customer view so no surface recomputes money independently (section 28). Returns the resolver
// output plus the raw total/paid, or null when there is no proposal to bill against.
export function getProjectFinancialState(accessId) {
  const proj = db.prepare(
    `SELECT access_id, stage, category, completed_at, lost_at, lost_reason, lost_kind, reopened_at
       FROM projects WHERE access_id = ? COLLATE NOCASE`
  ).get(String(accessId));
  if (!proj) return null;
  // Contractual money reads the PUBLISHED version (what the customer agreed to), never the staff
  // working draft — so an in-progress revision never moves the billed total/deposit/balance. No
  // published version yet (nothing sent) ⇒ no contract to bill.
  const pr = getPublishedProposal(accessId);
  if (!pr) return null;
  const r = { ...proj, status: pr.status, payload: pr.payload, tax_rate: pr.tax_rate, deposit_pct: pr.deposit_pct,
    accepted_options: pr.accepted_options, selected_option: pr.selected_option, selected_at: pr.selected_at,
    signed_name: pr.signed_name, signed_at: pr.signed_at, signature_deadline: pr.signature_deadline, declined_at: pr.declined_at };
  let grand = 0;
  try {
    const pl = JSON.parse(r.payload);
    const acceptedIds = (() => { try { const a = JSON.parse(r.accepted_options || "[]"); return a.length ? a : (r.selected_option ? [r.selected_option] : []); } catch { return r.selected_option ? [r.selected_option] : []; } })();
    const acceptedOpts = (pl.options || []).filter((o) => acceptedIds.includes(o.id));
    const shown = acceptedOpts.length ? acceptedOpts : [(pl.options || [])[0]].filter(Boolean);
    grand = shown.reduce((s, o) => s + optionTotals(o, r.tax_rate, pl.discount, r.deposit_pct, pl.pcp_credit).grand, 0);
  } catch { /* bad payload */ }
  const total = grand + (getApprovedAddons(accessId)?.total || 0);
  const pays = db.prepare("SELECT amount, status, created_at, paid_at FROM project_payments WHERE project_access_id=?").all(accessId);
  const paid = pays.filter(paymentCounts).reduce((s, x) => s + (+x.amount || 0), 0);
  const pendingPay = pays.filter((x) => x.status === "pending").reduce((s, x) => s + (+x.amount || 0), 0);
  const lastPay = pays.map((x) => x.paid_at || x.created_at).filter(Boolean).sort().slice(-1)[0] || null;
  const st = financialStateFromRow(r, { total, paid, pendingPay, lastPay });
  // Pending addendums are shown separately and NOT billed until approved (they're absent from `total`).
  const pendAdd = getPendingAddons(accessId);
  return { ...st, total, paid, pendingPayments: pendingPay, pendingAddons: pendAdd.total, pendingAddonCount: pendAdd.count, closeReason: r.lost_reason || null, closeKind: r.lost_kind || null };
}

// Archive (or restore) a receivable — hides it from the active portal (written off / parked) while
// keeping the project and its money intact. Non-destructive: it's a timestamp, reversible anytime.
export function setReceivableArchived(accessId, on) {
  const val = on ? "datetime('now','localtime')" : "NULL";
  const info = db.prepare(`UPDATE projects SET ar_archived_at = ${val} WHERE access_id = ? COLLATE NOCASE`).run(String(accessId));
  return info.changes > 0;
}

export function getSystemQrLibrary() {
  // Every project is listed, with or without a card. Ones that HAVE a card lead (that's what the
  // library is for), and within each group the newest project comes first.
  return db.prepare(
    `SELECT access_id, customer, address, contact_phone, contact_name, system_qr, created_at
       FROM projects
      ORDER BY (system_qr IS NOT NULL AND system_qr != '') DESC,
               COALESCE(created_at, '') DESC,
               id DESC`
  ).all().map((p) => ({
    access_id: p.access_id,
    customer: p.customer || p.contact_name || p.access_id,
    address: p.address || "",
    phone: p.contact_phone || "",
    system_qr: p.system_qr || null,
  }));
}

// ---- Support library (FAQ / knowledge base) ----
export function getSupportArticles(audience = "customer") {
  return db.prepare(
    "SELECT id, title, body, category, kind, pinned, author, created_at, updated_at FROM support_articles WHERE COALESCE(audience,'customer') = ? ORDER BY pinned DESC, category ASC, updated_at DESC, id DESC"
  ).all(audience).map((r) => ({ ...r, pinned: !!r.pinned, kind: r.kind || "article" }));
}
export function getSupportArticle(id) {
  const r = db.prepare("SELECT * FROM support_articles WHERE id=?").get(Number(id));
  return r ? { ...r, pinned: !!r.pinned } : null;
}
// ---- Guides (interactive walkthroughs; body holds {flow, steps} JSON) ----

// URL-safe slug, unique-ified with the row id so two guides can share a title.
export function slugify(title, id) {
  const base = String(title || "guide").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "guide";
  return id ? `${base}-${id}` : base;
}

function decorateGuide(r) {
  if (!r) return null;
  let parsed = { steps: [] };
  try { parsed = JSON.parse(r.body || "{}"); } catch { /* a malformed body shouldn't 500 the page */ }
  return {
    id: r.id,
    title: r.title,
    slug: r.slug || slugify(r.title, r.id),
    category: r.category || "General",
    pinned: !!r.pinned,
    updated_at: r.updated_at,
    surface: parsed.surface || "mobile",   // "mobile" (their phone) | "nvr" (the recorder)
    order: parsed.order ?? 999,            // display order within a surface section
    ready: parsed.ready === true,          // build status: real screenshots in, vs placeholder fillers
    flow: parsed.flow || {},
    steps: Array.isArray(parsed.steps) ? parsed.steps : [],
  };
}

export function getGuides() {
  return db.prepare("SELECT * FROM support_articles WHERE kind='guide' ORDER BY pinned DESC, title COLLATE NOCASE ASC").all().map(decorateGuide);
}

export function getGuideBySlug(slug) {
  const s = String(slug || "").trim();
  if (!s) return null;
  return decorateGuide(db.prepare("SELECT * FROM support_articles WHERE kind='guide' AND slug=? COLLATE NOCASE").get(s));
}

// The first guide — kept for callers that just want "the" walkthrough.
export function getGuideArticle() {
  return db.prepare("SELECT * FROM support_articles WHERE kind='guide' ORDER BY id ASC").get() || null;
}

export function createGuide({ title, category, flow, steps, author }) {
  const info = db.prepare(
    "INSERT INTO support_articles (title, body, category, kind, pinned, author) VALUES (?,?,?,'guide',0,?)"
  ).run(String(title || "Untitled guide").trim(), JSON.stringify({ flow: flow || {}, steps: steps || [] }), String(category || "Guides").trim(), author || null);
  const id = Number(info.lastInsertRowid);
  db.prepare("UPDATE support_articles SET slug=? WHERE id=?").run(slugify(title, id), id);
  return decorateGuide(db.prepare("SELECT * FROM support_articles WHERE id=?").get(id));
}

export function updateGuide(id, { title, category, flow, steps, pinned }) {
  const cur = db.prepare("SELECT * FROM support_articles WHERE id=? AND kind='guide'").get(Number(id));
  if (!cur) return null;
  const prev = decorateGuide(cur);
  const body = JSON.stringify({
    flow:  flow  != null ? flow  : prev.flow,
    steps: steps != null ? steps : prev.steps,
  });
  db.prepare(
    "UPDATE support_articles SET title=?, body=?, category=?, pinned=?, updated_at=datetime('now','localtime') WHERE id=?"
  ).run(
    title != null ? String(title).trim() : cur.title,
    body,
    category != null ? String(category).trim() : cur.category,
    pinned != null ? (pinned ? 1 : 0) : (cur.pinned ? 1 : 0),
    Number(id)
  );
  return decorateGuide(db.prepare("SELECT * FROM support_articles WHERE id=?").get(Number(id)));
}
export function createSupportArticle({ title, body, category, pinned, author, audience = "customer" }) {
  const info = db.prepare(
    "INSERT INTO support_articles (title, body, category, pinned, author, audience) VALUES (?,?,?,?,?,?)"
  ).run(String(title || "").trim(), String(body || "").trim(), String(category || "General").trim() || "General", pinned ? 1 : 0, author || null, audience === "tech" ? "tech" : "customer");
  return getSupportArticle(info.lastInsertRowid);
}
export function updateSupportArticle(id, { title, body, category, pinned }) {
  const cur = getSupportArticle(id);
  if (!cur) return null;
  db.prepare(
    "UPDATE support_articles SET title=?, body=?, category=?, pinned=?, updated_at=datetime('now','localtime') WHERE id=?"
  ).run(
    title != null ? String(title).trim() : cur.title,
    body != null ? String(body).trim() : cur.body,
    category != null ? (String(category).trim() || "General") : cur.category,
    pinned != null ? (pinned ? 1 : 0) : (cur.pinned ? 1 : 0),
    Number(id)
  );
  return getSupportArticle(id);
}

// Admin/manager: set a staff member's custom project PIN (4 digits), or clear it (NULL) to fall
// back to the last-4-of-phone rule. Returns the fresh user row (for the panel to reflect).
export function setUserPin(userId, pin) {
  const clean = String(pin ?? "").replace(/\D/g, "");
  if (clean.length >= 4) db.prepare("UPDATE users SET pin_custom=? WHERE id=?").run(clean.slice(0, 4), Number(userId));
  else                   db.prepare("UPDATE users SET pin_custom=NULL WHERE id=?").run(Number(userId));
  return db.prepare("SELECT id,name,role,phone,pin_custom FROM users WHERE id=?").get(Number(userId));
}

// Everyone (staff + project customers) whose effective 4-digit PIN equals `pin`, excluding the
// entity that just changed. Used to detect shadowing collisions (resolveAccess resolves a
// project's own customer/tech PIN before internal-user PINs, so a shared PIN hides one login).
export function findPinConflicts(pin, { skipUserId = null, skipAccessId = null } = {}) {
  const p = String(pin || "").replace(/\D/g, "");
  if (p.length !== 4) return [];
  const out = [];
  const staff = db.prepare("SELECT id,name,role,phone,pin_custom FROM users WHERE role IN ('tech','sales','manager','admin') AND (disabled IS NULL OR disabled=0)").all();
  for (const u of staff) {
    if (skipUserId && u.id === Number(skipUserId)) continue;
    if (userEffectivePin(u) === p) out.push({ kind: "user", id: u.id, name: u.name, role: u.role });
  }
  const projs = db.prepare("SELECT access_id, contact_name, customer FROM projects WHERE customer_pin = ?").all(p);
  for (const pr of projs) {
    if (skipAccessId && String(pr.access_id).toUpperCase() === String(skipAccessId).toUpperCase()) continue;
    out.push({ kind: "project", access_id: pr.access_id, name: pr.contact_name || pr.customer || pr.access_id });
  }
  return out;
}

// If setting `pin` for `label` collides with anyone else's PIN, open ONE high-priority service
// ticket (admin+manager) describing the conflict. Returns { ticketId, conflicts } or null.
export function openPinConflictTicketIfAny(pin, label, { skipUserId = null, skipAccessId = null, accessId = null, actor = null } = {}) {
  const conflicts = findPinConflicts(pin, { skipUserId, skipAccessId });
  if (!conflicts.length) return null;
  const lines = conflicts.map((c) => c.kind === "user"
    ? `• ${c.name} (${c.role})`
    : `• Project ${c.access_id} — ${c.name} (customer PIN)`).join("\n");
  const ticketId = createTicket({
    access_id: accessId || conflicts.find((c) => c.kind === "project")?.access_id || null,
    subject: `PIN conflict — ${label} shares a login PIN`,
    priority: "high",
    opened_by_id: actor?.id ?? null, opened_by_name: actor?.name || "System", opened_by_role: actor?.role || "system",
    audience: "admin,manager",
    body: `${label} was just set to a PIN already used by:\n${lines}\n\nA project resolves its own customer/tech PIN before internal-user PINs, so on a shared project one of these logins is shadowed. Set a custom PIN on one of them to resolve.`,
  });
  return { ticketId, conflicts };
}

const DB_VER = "v42";   // v42: project_views table (per-user recently-opened projects for the dashboard launchpad)
const g = globalThis;

// Open (and migrate/seed) the database on first real use — NOT at import time. During
// `next build` the module is imported to collect page data, but the persistent disk (DB_DIR,
// e.g. Render's /data) isn't mounted yet, so opening here would crash the build with
// ENOENT mkdir '/data'. Deferring to the first query means init() only runs at runtime, when
// the disk exists. Cached on globalThis so it survives HMR and is shared across the module graph.
function getDb() {
  if (!g.__iotDb || g.__iotDbVer !== DB_VER) {
    try { if (g.__iotDb) g.__iotDb.close(); } catch (_) {}
    g.__iotDb = init();
    g.__iotDbVer = DB_VER;
  }
  return g.__iotDb;
}

// A lazy proxy so every existing `db.prepare(...)` / `db.exec(...)` call site works unchanged,
// while the underlying connection is created on first property access rather than at import.
const db = new Proxy({}, {
  get(_t, prop) {
    const real = getDb();
    const v = real[prop];
    return typeof v === "function" ? v.bind(real) : v;
  },
});

// Raw handle for self-contained modules (lib/esign/) that own their own tables — same lazy connection.
export const sqliteHandle = () => db;

// Flush the WAL into the main .db file so a file-level copy (backup / migration) is complete.
export function checkpointDb() {
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); return true; } catch { return false; }
}
// Absolute path of the SQLite file — used by the DB export/restore migration routes.
export function dbFilePath() {
  return path.join(dbDir(), "dashboard.db");
}

// Write a clean, transactionally-consistent copy of the ENTIRE database (every table + the media
// blobs) to destPath. VACUUM INTO is atomic and safe to run while the app is live — the copy is a
// complete point-in-time snapshot, never a half-written file. Powers the one-click backup / the
// Render→VPS migration export. destPath must not already exist.
export function backupDatabaseTo(destPath) {
  checkpointDb();   // fold the WAL in first so the snapshot is fully current
  db.exec(`VACUUM INTO '${String(destPath).replace(/'/g, "''")}'`);
  return destPath;
}

// Replace the live database with a snapshot (from backupDatabaseTo / VACUUM INTO). Powers the admin
// Restore page and the Render→VPS migration: download a backup on one host, upload it here, swap it
// in atomically. The current DB is copied aside first (dashboard.db.pre-restore-<ts>.bak) so a bad
// restore is always reversible. srcPath must be a valid SQLite file; we verify it opens and carries
// the `users` table before touching anything. Returns the path of the safety backup we kept.
export function restoreDatabaseFrom(srcPath) {
  if (!existsSync(srcPath)) throw new Error("restore source not found");
  if (statSync(srcPath).size < 4096) throw new Error("restore source too small to be a database");
  // 1) Validate the incoming file really is our database (opens + has the users table with rows/schema).
  let probe;
  try {
    probe = new DatabaseSync(srcPath, { readOnly: true });
    const ok = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
    if (!ok) throw new Error("uploaded file is not an IOT dashboard database (no users table)");
  } finally {
    try { probe && probe.close(); } catch (_) {}
  }

  const live = dbFilePath();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safety = `${live}.pre-restore-${stamp}.bak`;

  // 2) Fold the WAL in, then drop the live handle so the file is no longer held open.
  try { checkpointDb(); } catch (_) {}
  try { if (g.__iotDb) g.__iotDb.close(); } catch (_) {}
  g.__iotDb = null;
  g.__iotDbVer = null;

  // 3) Keep the current DB as a safety backup, clear stale WAL/SHM sidecars, then move the snapshot in.
  try { if (existsSync(live)) copyFileSync(live, safety); } catch (e) { throw new Error("could not back up current DB before restore: " + e.message); }
  for (const side of ["-wal", "-shm"]) { try { rmSync(live + side, { force: true }); } catch (_) {} }
  // copyFileSync, not renameSync: the upload lands in the OS tmpdir which is on a DIFFERENT filesystem
  // from the data dir on most hosts (VPS: /tmp vs /home), so rename() fails with EXDEV. Copy works
  // across devices; then best-effort remove the tmp source.
  copyFileSync(srcPath, live);
  try { rmSync(srcPath, { force: true }); } catch (_) {}

  // 4) Reopen — init() re-runs the CREATE TABLE / ALTER migrations so the restored data is on the
  //    current schema, and getDb() caches the fresh handle for every subsequent query.
  getDb();
  return safety;
}

const decorate = (r) => ({
  ...r,
  stageLabel: stageLabel(r.stage),
  service: SERVICE_CODES[r.service_code] || r.service_code,
  // Canonical Residential/Commercial — normalized so every consumer compares against exactly two
  // values (legacy rows / odd variants collapse to the default 'commercial').
  property_type: normalizePropertyType(r.property_type),
});

// Every real project. Sandboxes ("Demo" copies, sandbox_of set) are excluded HERE, which is what keeps
// them out of the project lists, the dashboard counts AND the scheduled-email sweeps that walk getAllJobs
// looking for mail to send. getJobByAccessId still returns one by id — that is how you open a demo.
export function getAllJobs() {
  return db.prepare("SELECT * FROM projects WHERE sandbox_of IS NULL ORDER BY id DESC").all().map(decorate);
}

// Most-recent activity timestamp across the project's real events — the honest basis for "how
// long has this been sitting" (vs faking it off created_at). Timestamps are local 'YYYY-MM-DD
// HH:MM:SS' strings, which sort lexically = chronologically.
function lastActivityAt(accessId, createdAt) {
  const q = (sql) => { try { return db.prepare(sql).get(String(accessId))?.v || null; } catch { return null; } };
  const stamps = [
    createdAt,
    q("SELECT MAX(updated_at) v FROM proposals WHERE project_access_id=?"),
    q("SELECT MAX(created_at) v FROM project_payments WHERE project_access_id=?"),
    q("SELECT MAX(created_at) v FROM stage_acceptances WHERE project_access_id=?"),
    q("SELECT MAX(created_at) v FROM project_notes WHERE project_access_id=?"),
    q("SELECT MAX(created_at) v FROM requests WHERE project_access_id=?"),
  ].filter(Boolean).map(String).sort();
  return stamps.length ? stamps[stamps.length - 1] : null;
}

// Cross-project throughput view: every active job's current blocker, whose court it's in, and how
// long it's been sitting. A pure projection of the stage-flow matrix (missingReqs) — no new state.
// Sorted oldest-first so the most stalled float to the top.
export function getStalledJobs() {
  const jobs = db.prepare(
    "SELECT * FROM projects WHERE sandbox_of IS NULL AND completed_at IS NULL AND lost_at IS NULL AND stage != 'completion' ORDER BY id DESC"
  ).all();
  const now = Date.now();
  const parseTs = (s) => { const t = new Date(String(s).replace(" ", "T")).getTime(); return Number.isFinite(t) ? t : NaN; };
  const out = [];
  for (const p of jobs) {
    const facts = buildStageFacts(p.access_id);
    if (!facts) continue;
    const missing = missingReqs(facts.stage, facts, getProjectAssignments(p.access_id));
    if (!missing.length) continue;              // nothing blocking — mid auto-advance / ready to move
    const primary = missing[0];                 // the first unmet requirement is the live blocker
    // Age = days in the CURRENT stage (from the transition log); fall back to last activity if a
    // project somehow has no transition row.
    const enteredAt = stageEnteredAt(p.access_id, p.stage) || lastActivityAt(p.access_id, p.created_at);
    const ms        = enteredAt ? parseTs(enteredAt) : NaN;
    const ageDays   = Number.isFinite(ms) ? Math.max(0, Math.floor((now - ms) / 86400000)) : null;
    out.push({
      access_id:     p.access_id,
      customer:      p.company_name || p.customer,
      stage:         p.stage,
      stageLabel:    stageLabel(p.stage),
      blocker:       primary.label,
      who:           primary.who || "internal",   // "customer" | "internal"
      blocker_count: missing.length,
      sales_rep:     p.sales_rep || null,
      tech:          p.tech || null,
      age_days:      ageDays,
      value:         p.value || 0,
    });
  }
  out.sort((a, b) => (b.age_days ?? -1) - (a.age_days ?? -1));
  return out;
}

// For roles that aren't admin/manager: exclude restricted projects unless the user is assigned
export function getVisibleJobs(userId, role) {
  if (role === "admin" || role === "manager") return getAllJobs();
  // Unrestricted projects + restricted projects where this user is assigned
  return db.prepare(`
    SELECT DISTINCT p.* FROM projects p
    LEFT JOIN project_assignments a
      ON a.project_access_id = p.access_id AND a.user_id = ?
    WHERE p.sandbox_of IS NULL AND (p.restricted = 0 OR a.id IS NOT NULL)
    ORDER BY p.id DESC
  `).all(Number(userId) || 0).map(decorate);
}

export function setProjectRestricted(accessId, restricted) {
  db.prepare("UPDATE projects SET restricted = ? WHERE access_id = ? COLLATE NOCASE")
    .run(restricted ? 1 : 0, String(accessId));
}

export function getCustomers() {
  return db.prepare("SELECT DISTINCT customer FROM projects WHERE sandbox_of IS NULL ORDER BY customer").all().map((r) => r.customer);
}

export function getJobsForCustomer(name) {
  return db.prepare("SELECT * FROM projects WHERE customer = ? AND sandbox_of IS NULL ORDER BY id DESC").all(name).map(decorate);
}

export function getJobByAccessId(accessId) {
  const r = db.prepare("SELECT * FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId || "").trim());
  return r ? decorate(r) : null;
}

// Resolve a project the way a person types it at the gate: either the FULL project ID (ASC00SY)
// or just its LAST 4 characters (00SY / 0041). IDs are ASC + a 4-char alphanumeric tail, so the
// short code is matched on characters, not digits. Full match wins; otherwise fall back to the
// tail. Suffix match only resolves when it's UNAMBIGUOUS — if two projects share the same last-4,
// the short code is rejected and the full ID is required (never guess which project was meant).
export function resolveProjectRef(ref) {
  const raw = String(ref || "").trim();
  if (!raw) return null;
  const exact = getJobByAccessId(raw);
  if (exact) return exact;
  const code = raw.replace(/[^a-z0-9]/gi, "");    // keep letters+digits — "00SY", "0041"
  if (code.length < 3 || code.length > 8) return null;
  const rows = db.prepare("SELECT * FROM projects WHERE access_id LIKE ? COLLATE NOCASE").all("%" + code);
  return rows.length === 1 ? decorate(rows[0]) : null;   // exactly one → resolve; 0 or many → no
}

// Log every entry into a stage. This is THE choke point all stage moves flow through
// (setStage, tech advance, maybeAutoAdvance, create-work-order), so nothing changes stage
// without being recorded — no scattered call sites to keep in sync.
function recordStageTransition(accessId, stage, byName) {
  try {
    db.prepare("INSERT INTO stage_transitions (project_access_id, stage, by_name) VALUES (?,?,?)")
      .run(String(accessId), String(stage), byName || null);
  } catch { /* transitions are advisory — a logging failure must never block the move */ }
}

// When the project entered its CURRENT stage — the latest transition INTO it (handles loops like
// proposal → approval → back to proposal, where the newest entry is what "days in stage" means).
export function stageEnteredAt(accessId, stage) {
  const r = db.prepare(
    "SELECT entered_at FROM stage_transitions WHERE project_access_id=? AND stage=? ORDER BY id DESC LIMIT 1"
  ).get(String(accessId), String(stage));
  return r?.entered_at || null;
}

export function updateStage(accessId, stage, byName) {
  const id   = String(accessId || "").trim();
  const prev = db.prepare("SELECT stage FROM projects WHERE access_id = ? COLLATE NOCASE").get(id);
  const info = db.prepare("UPDATE projects SET stage = ? WHERE access_id = ? COLLATE NOCASE").run(String(stage), id);
  if (!info.changes) return null;
  if (!prev || prev.stage !== String(stage)) recordStageTransition(id, stage, byName); // only real moves
  return getJobByAccessId(accessId);
}

// The survey visit is booked in the scheduling TOOL (its own blob), but the `inquiry` stage's
// requirement checks `projects.date`. Mirror the booked date onto the column so inquiry can
// auto-advance to site_survey. Only fills an EMPTY date — never overwrites a set one, so a later
// install booking can't clobber the survey date. Returns true if it wrote.
export function setSurveyDate(accessId, dateStr) {
  if (!dateStr) return false;
  const info = db.prepare("UPDATE projects SET date = ? WHERE access_id = ? COLLATE NOCASE AND (date IS NULL OR date = '')")
    .run(String(dateStr), String(accessId || "").trim());
  return info.changes > 0;
}

// ---- Stage auto-advance ------------------------------------------------------
// Build the fact object lib/stage-flow.js checks run against — same field names the
// page hands the gateway, sourced straight from the DB so server decisions are current.
export function buildStageFacts(accessId) {
  const p = db.prepare("SELECT * FROM projects WHERE access_id=?").get(String(accessId));
  if (!p) return null;
  // Stage facts are CONTRACTUAL — they read the PUBLISHED version, never the staff working draft.
  // So revising a signed/accepted proposal (which mints an unsigned draft) doesn't rewind the gate;
  // the project keeps reflecting what the customer actually received until a revision is Sent.
  const prop = getPublishedProposal(accessId);
  const pays = db.prepare("SELECT amount, status FROM project_payments WHERE project_access_id=?").all(String(accessId));
  const confirmedTotal = pays.filter(paymentCounts).reduce((s, x) => s + (+x.amount || 0), 0);

  // Final balance paid — same math as the payment portal (accepted option(s) total + approved
  // add-ons vs. confirmed payments). Lets `payment` auto-advance once the balance is truly $0,
  // without needing a human to eyeball it.
  // Paid-in-full is a money fact, not an acceptance fact: if confirmed payments cover the published total,
  // the balance is $0 even when the proposal was never formally accepted/signed (e.g. a skipped signature
  // or a paid-up-front job). So compute it for any published proposal, not only accepted ones.
  let finalBalancePaid = false;
  if (prop?.payload) {
    try {
      const payload = typeof prop.payload === "string" ? JSON.parse(prop.payload) : prop.payload;
      const acceptedIds = (() => { try { const a = JSON.parse(prop.accepted_options || "[]"); return a.length ? a : (prop.selected_option ? [prop.selected_option] : []); } catch { return prop.selected_option ? [prop.selected_option] : []; } })();
      const acceptedOpts = (payload.options || []).filter((o) => acceptedIds.includes(o.id));
      const shown = acceptedOpts.length ? acceptedOpts : [payload.options[0]];
      const grand = shown.reduce((s, o) => s + optionTotals(o, prop.tax_rate, payload.discount, prop.deposit_pct, payload.pcp_credit).grand, 0);
      const addons = getApprovedAddons(accessId);
      finalBalancePaid = confirmedTotal >= (grand + addons.total) - 0.01;   // cent-rounding slack
    } catch { finalBalancePaid = false; }
  }

  return {
    stage: p.stage,
    date: p.date,
    sales_rep: p.sales_rep,
    tech: p.tech,
    // Satisfied when every tool WITH data has a current (unvoided) approval; nothing to
    // approve → satisfied (customer can sail straight through).
    survey_accepted: surveyStageSatisfied(accessId),
    survey_skipped: !!p.survey_skipped_at,
    mockup_skipped: !!p.mockup_skipped_at,
    views_required: !!p.views_required,
    // Phase-2 facts: work order fully closed out; QC passed + both sign-offs current.
    // ONE getToolMeta per facts build (it hashes the survey/mockup blobs — never call it twice).
    ...(() => { const m = getToolMeta(accessId); return {
      install_done: m.install.allDone && m.install.openIssues === 0,
      install_photos: m.media.installPhotos > 0,
      install_confirmed: m.schedule.installConfirmed,
      // B13: a priced change order the customer has not signed yet. An obligation of its own — it can
      // outlive the stage it was raised in, so customerTodo checks it independently of `stage`.
      addendum_awaiting_signature: m.addendum.awaitingSignature > 0,
      ...qcSignoffFacts(accessId, m),
    }; })(),
    completion_docs: !!p.completed_at,
    proposal_status: prop?.status || null,
    proposal_version: prop?.version || 1,
    // Signed ONLY while the signature still binds to the current content — a signed proposal that
    // drifted (fingerprint no longer matches) is treated as unsigned, so the gate can't stay green on
    // a document that no longer exists as signed. Legacy signatures (pre-binding, no fingerprint stored)
    // fall back to name-only so they aren't retroactively invalidated.
    proposal_signed: !!prop?.signed_name && (!prop?.signed_fingerprint ||
      prop.signed_fingerprint === proposalFingerprint(prop.payload, prop.tax_rate, prop.deposit_pct)),
    tech_accepted: !!prop?.tech_signed_name,
    // ---- Work order: has one been submitted / accepted, on ANY version? ----
    // Three separate signals exist and a surface that reads only one gets it wrong: the office's Submit
    // freezes the WO (proposals.wo_finalized_at), the technician's acceptance stamps tech_signed_name, and a
    // technician's OWN submission is a row in `work_orders`. These two are deliberately version-agnostic —
    // `tech_accepted` above is contractual (published version only), so a WO frozen or signed against an
    // earlier version left the Staff Hub card reading "Create" after the office had already submitted it.
    work_order_submitted: !!db.prepare("SELECT 1 FROM proposals WHERE project_access_id=? AND wo_finalized_at IS NOT NULL LIMIT 1").get(String(accessId)),
    work_order_accepted: !!db.prepare("SELECT 1 FROM proposals WHERE project_access_id=? AND tech_signed_name IS NOT NULL LIMIT 1").get(String(accessId)),
    // ---- Stage 4 of docs/customer-flow-v2.md: the work order as its own signed document ----
    // Two facts, deliberately separate. `wo_exists` says this project has a work-order DOCUMENT at all;
    // `wo_signed` says a technician has signed it (party 'tech', not voided, on any version).
    //
    // The pair is what lets the schedule gate tighten without retro-locking anything. Until now that gate
    // accepted a mere ASSIGNMENT as "technician accepted the work order", which is the hole: assign a tech
    // (or set the legacy projects.tech text field) and the project walks through schedule → install → qc →
    // payment with no work order in existence. A project that HAS a document is held to its signature; a
    // project that never had one keeps the old rule, so no live job is frozen by this change.
    wo_exists: !!db.prepare("SELECT 1 FROM wo WHERE project_access_id=? LIMIT 1").get(String(accessId)),
    wo_signed: !!db.prepare(`SELECT 1 FROM wo_signatures s JOIN wo w ON w.id = s.wo_id
                              WHERE w.project_access_id=? AND s.party='tech' AND s.voided_at IS NULL LIMIT 1`).get(String(accessId)),
    // How much of the work order is done, for the project card's "<x> of <y> lines complete" state.
    // Counted from the live lines, not from a stored summary, so it cannot drift from the field view.
    ...(() => {
      const r = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN l.status='complete' THEN 1 ELSE 0 END) AS done
                              FROM wo_lines l JOIN wo w ON w.id = l.wo_id
                             WHERE w.project_access_id=? AND l.removed_at IS NULL`).get(String(accessId)) || {};
      return { wo_lines_total: +r.total || 0, wo_lines_done: +r.done || 0 };
    })(),
    deposit_submitted: pays.some((x) => (+x.amount || 0) > 0),
    deposit_recorded: pays.some((x) => (+x.amount || 0) > 0 && x.status === "confirmed"),
    // Stage 5 item 6 — ANY confirmed payment unlocks scheduling, and a plan that owes nothing before
    // work starts unlocks on the signature alone. `deposit_required` comes from the PLAN (planDepositPct
    // is the one source for "due up front"), never from the legacy deposit_pct column, so a 100%-on-
    // completion or Halfway-first schedule is not asked for money it never asked the customer for.
    first_payment_recorded: pays.some((x) => (+x.amount || 0) > 0 && x.status === "confirmed"),
    deposit_required: (() => {
      try { return planDepositPct(prop?.payload ? JSON.parse(prop.payload) : null, +prop?.deposit_pct || 0) > 0; }
      catch { return (+prop?.deposit_pct || 0) > 0; }
    })(),
    final_balance_paid: finalBalancePaid,
  };
}
// When every requirement of the current stage passes (customer's AND ours), move the
// project forward automatically — chains across stages (e.g. proposal → approval →
// schedule in one shot if everything is already satisfied). Only AUTO_STAGES advance
// this way; field-work stages stay manual. Returns the (possibly new) current stage.
export function maybeAutoAdvance(accessId) {
  for (let hop = 0; hop < 4; hop++) {
    const facts = buildStageFacts(accessId);
    if (!facts || !AUTO_STAGES.has(facts.stage)) return facts?.stage || null;
    if (missingReqs(facts.stage, facts, getProjectAssignments(accessId)).length) return facts.stage;
    const next = nextStageOf(facts.stage);
    if (!next) return facts.stage;
    updateStage(accessId, next);
  }
  return buildStageFacts(accessId)?.stage || null;
}

// Forward-only jump to a specific stage: moves the project TO `target` only when target is
// strictly later in MASTER_ORDER than where it sits now — never rewinds a job that's already
// further along. Used when an action is itself proof the earlier stages are done (e.g. sending
// a proposal means we're past inquiry/site_survey regardless of their sign-offs). After the
// jump it runs maybeAutoAdvance so a fully-satisfied stage still chains forward normally.
export function advanceStageForward(accessId, target, byName) {
  const facts = buildStageFacts(accessId);
  if (!facts) return null;
  const cur = MASTER_ORDER.indexOf(facts.stage);
  const to  = MASTER_ORDER.indexOf(target);
  if (to > cur) updateStage(accessId, target, byName);
  return maybeAutoAdvance(accessId);
}

export function getCustomersWithStats() {
  return db.prepare(`
    SELECT customer,
           MAX(address) AS address,
           MAX(contact_name) AS contact_name,
           MAX(contact_email) AS contact_email,
           MAX(contact_phone) AS contact_phone,
           COUNT(*) AS total_projects,
           SUM(CASE WHEN category IN ('open','pending') THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN category = 'completed' THEN 1 ELSE 0 END) AS completed_count,
           SUM(COALESCE(value, 0)) AS total_value
    FROM projects WHERE sandbox_of IS NULL GROUP BY customer ORDER BY MAX(id) DESC
  `).all();
}

export function getCustomerProfile(name) {
  const customer = db.prepare(`
    SELECT customer, MAX(address) AS address,
           MAX(contact_name) AS contact_name, MAX(contact_email) AS contact_email,
           MAX(contact_phone) AS contact_phone, MAX(contact_message) AS contact_message,
           MAX(source) AS source,
           COUNT(*) AS total_projects,
           SUM(CASE WHEN category IN ('open','pending') THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN category = 'completed' THEN 1 ELSE 0 END) AS completed_count,
           SUM(COALESCE(value, 0)) AS total_value
    FROM projects WHERE customer = ? COLLATE NOCASE
  `).get(name);
  if (!customer?.customer) return null;
  const jobs = db.prepare("SELECT * FROM projects WHERE customer = ? ORDER BY id DESC").all(name).map(decorate);
  return { customer, jobs };
}

export function updateCustomerContact(name, { contact_name, contact_email, contact_phone, contact_message, source }) {
  db.prepare(`UPDATE projects SET contact_name=?,contact_email=?,contact_phone=?,contact_message=?,source=? WHERE customer=? COLLATE NOCASE`)
    .run(contact_name || null, contact_email || null, contact_phone || null, contact_message || null, source || "internal", name);
}

export function getAllUsers() {
  return db.prepare("SELECT id, name, username, email, phone, role, disabled, pin_custom, created_at FROM users ORDER BY id").all();
}

export function setUserDisabled(targetId, disabled) {
  // A disabled account is signed out on its next request — withFreshRole() / getSessionUser read `disabled`
  // fresh and treat it as logged out. session_epoch is bumped alongside as the latent "invalidate all" signal.
  db.prepare("UPDATE users SET disabled = ?, session_epoch = COALESCE(session_epoch, 0) + 1 WHERE id = ?").run(disabled ? 1 : 0, Number(targetId));
}

// Auto-derive a username from an email's local-part (before @) — the customer's starting
// handle, editable later via updateUser. Sanitized to lowercase alphanumeric/underscore;
// de-duplicated with a numeric suffix if another account already claimed it.
function usernameFromEmail(email) {
  if (!email) return null;
  const base = String(email).split("@")[0].toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 24);
  if (!base) return null;
  let candidate = base, n = 1;
  while (db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(candidate)) {
    n++;
    candidate = `${base}${n}`;
  }
  return candidate;
}

function checkUserDuplicates(excludeId, { username, email, phone }) {
  if (username) {
    const row = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(String(username).trim());
    if (row && Number(row.id) !== Number(excludeId)) throw new Error("USERNAME_TAKEN");
  }
  if (email) {
    const row = db.prepare("SELECT id FROM users WHERE LOWER(email) = ?").get(String(email).trim().toLowerCase());
    if (row && Number(row.id) !== Number(excludeId)) throw new Error("EMAIL_TAKEN");
  }
  if (phone) {
    const clean = String(phone).trim();
    const row = db.prepare("SELECT id FROM users WHERE phone = ?").get(clean);
    if (row && Number(row.id) !== Number(excludeId)) throw new Error("PHONE_TAKEN");
  }
}

export function createStaffUser({ name, username, email, phone, role, password }) {
  const normalEmail = email ? String(email).trim().toLowerCase() : null;
  checkUserDuplicates(null, { username, email: normalEmail, phone });
  const info = db.prepare(
    "INSERT INTO users (name, username, email, phone, password_hash, role, password_set) VALUES (?,?,?,?,?,?,1)"
  ).run(
    String(name || "").trim() || "New User",
    username ? String(username).trim() : null,
    normalEmail,
    phone ? String(phone).trim() : null,
    hashPw(String(password || "changeme")),
    String(role || "tech")
  );
  return Number(info.lastInsertRowid);
}

export function setUserRole(targetId, newRole) {
  // The new role takes effect on the user's very NEXT request with NO re-login: every gate resolves the role
  // fresh from the DB via withFreshRole() / getSessionUser (the token's baked-in role is ignored). session_epoch
  // is still bumped as a latent "invalidate all sessions" signal (not currently enforced at the gates).
  db.prepare("UPDATE users SET role = ?, session_epoch = COALESCE(session_epoch, 0) + 1 WHERE id = ?").run(String(newRole), Number(targetId));
}

export function deleteUser(targetId) {
  db.prepare("DELETE FROM users WHERE id = ?").run(Number(targetId));
}

export function resetUserPassword(userId, plainPassword) {
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPw(String(plainPassword)), Number(userId));
}

// A short fingerprint of the account's CURRENT password hash (or "none" when unset). A password-reset
// link embeds this; once the password is set/changed the fingerprint changes, so the link is single-use
// and can't be replayed. Never exposes the hash itself.
export function passwordResetFingerprint(userId) {
  const r = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(Number(userId));
  return createHash("sha256").update(String(r?.password_hash || "none")).digest("hex").slice(0, 12);
}

// Given a parsed iot_session token (which carries the role baked in at login), return it with the CURRENT
// role from the DB, so a role change takes effect on the user's very next request — no re-login. Returns
// null when the account is gone or disabled (so the caller treats it as signed out). PIN/access tokens have
// no user id and pass through unchanged. This is why a staff action and the shell view always agree on role.
export function withFreshRole(tok) {
  if (!tok || tok.id == null) return tok;
  const u = db.prepare("SELECT role, disabled FROM users WHERE id = ?").get(Number(tok.id));
  if (!u || u.disabled) return null;
  return tok.role === u.role ? tok : { ...tok, role: u.role };
}

export function getUserById(id) {
  const r = db.prepare("SELECT id, name, username, email, phone, role, disabled, tech_cert, session_epoch, pay_type FROM users WHERE id = ?").get(Number(id));
  return r ? { ...r, tech_cert: safeJson(r.tech_cert, null) } : r;
}

// Technician certification stamped on the user at Approved Technician (Portal 3 hand-off).
export function getTechCert(userId) {
  const r = db.prepare("SELECT tech_cert FROM users WHERE id = ?").get(Number(userId));
  return r ? safeJson(r.tech_cert, null) : null;
}
export function setTechCert(userId, cert) {
  db.prepare("UPDATE users SET tech_cert = ? WHERE id = ?").run(cert ? JSON.stringify(cert) : null, Number(userId));
  return getTechCert(userId);
}
// Does a tech hold every required qualification badge? (operations work-order gate)
export function techEligible(cert, requiredBadges = []) {
  if (!requiredBadges || !requiredBadges.length) return true;
  const have = new Set((cert?.badges) || []);
  return requiredBadges.every((b) => have.has(b));
}

// The customer account that owns a project — matched to the project's contact email, then
// phone. Used to turn a correct project PIN into that customer's real login session (so a PIN
// unlock also identifies them and reaches their dashboard), and to attribute PIN-access events.
export function getCustomerUserForProject(project) {
  if (!project) return null;
  const email = project.contact_email ? String(project.contact_email).trim().toLowerCase() : null;
  if (email) {
    const u = db.prepare("SELECT id, name, username, email, phone, role, disabled, session_epoch FROM users WHERE LOWER(email)=? AND role='customer'").get(email);
    if (u) return u;
  }
  const digits = String(project.contact_phone || "").replace(/\D/g, "");
  if (digits.length >= 7) {
    const u = db.prepare("SELECT id, name, username, email, phone, role, disabled, session_epoch FROM users WHERE REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(phone,''),'(',''),')',''),'-',''),' ','')=? AND role='customer'").get(digits);
    if (u) return u;
  }
  return null;
}

// ---- Canonical customer→project ownership -------------------------------------------------------
// ONE ownership rule, reused by the project-page loader, the proposal actions, and the customer APIs
// so they can never disagree (the "Not your project" banner on a fully-rendered proposal came from two
// checks — page = email OR phone, proposal = email only — reaching opposite verdicts). This schema
// links a customer to a project by CONTACT IDENTITY (there is no user_id FK): the account owns the
// project when its verified email OR its phone matches the project's stored contact. Returns a reason
// code (spec-style) for logging — never surface these raw to the customer.
//   opts: { userId?, email? } — a logged-in account (userId preferred; email as a fallback signal).
export function resolveCustomerOwnership(accessId, { userId = null, email = null } = {}) {
  const proj = getJobByAccessId(accessId);
  if (!proj) return { owner: false, reason: "PROJECT_NOT_FOUND" };
  const row = userId ? getUserById(userId) : null;
  const acctEmail = String(email || row?.email || "").trim().toLowerCase();
  const projEmail = String(proj.contact_email || "").trim().toLowerCase();
  // Normalized (crm.phoneKey: digits, leading US "1" dropped) so "+1 646…", "646.555.0142" and "(646) 555-0142" agree.
  const acctPhone = phoneKey(row?.phone);
  const projPhone = phoneKey(proj.contact_phone);
  if (userId && proj.customer_id != null && Number(proj.customer_id) === Number(userId)) return { owner: true, reason: "OWNER_ID" };
  if (acctEmail && projEmail && acctEmail === projEmail) return { owner: true, reason: "OWNER_EMAIL" };
  if (acctPhone && acctPhone === projPhone)   return { owner: true, reason: "OWNER_PHONE" };
  // Explicit access roster — an admin-shared or inquiry-granted customer (a canonical, PERSISTED link,
  // by user_id once repaired, else by the email it was granted under). Survives a later contact edit.
  try {
    const grants = db.prepare("SELECT user_id, user_email FROM project_assignments WHERE project_access_id=? COLLATE NOCASE AND role='customer'").all(String(accessId));
    for (const g of grants) {
      if (userId && g.user_id != null && Number(g.user_id) === Number(userId)) return { owner: true, reason: "EXPLICIT_ACCESS" };
      if (acctEmail && String(g.user_email || "").trim().toLowerCase() === acctEmail) return { owner: true, reason: "EXPLICIT_ACCESS" };
    }
  } catch { /* roster read failed → fall through to mismatch */ }
  if (!acctEmail && !acctPhone)                            return { owner: false, reason: "NO_CUSTOMER_LINK" };
  return { owner: false, reason: "CUSTOMER_MISMATCH" };
}
// Boolean convenience — the same canonical rule.
export function customerOwnsProjectAccount(accessId, opts) { return resolveCustomerOwnership(accessId, opts).owner; }

// Verified-email repair (spec §5/§15). Once a customer is AUTHORIZED for a project, persist a canonical
// user_id link on the access roster so future authorization is ID-based and survives a later
// contact-email edit. Call ONLY after ownership is confirmed. Safe by construction:
//   • only links the already-authorized account, matched to its OWN verified email;
//   • never overwrites a row already linked to a different account (no account takeover);
//   • never acts when the email is ambiguous (matches multiple roster rows);
//   • idempotent — a no-op once linked, so it can run on every authorized page load.
// Returns { repaired, reason } for logging (BACKFILLED_USER_ID | ADDED_ROSTER_ROW | ALREADY_LINKED |
// AMBIGUOUS | LINKED_TO_OTHER | NO_USER | NO_EMAIL).
export function repairCustomerLink(accessId, { userId = null, email = null, name = null } = {}) {
  if (!userId) return { repaired: false, reason: "NO_USER" };
  const acctEmail = String(email || getUserById(userId)?.email || "").trim().toLowerCase();
  if (!acctEmail) return { repaired: false, reason: "NO_EMAIL" };
  // Already linked by id on this project? nothing to do.
  const byId = db.prepare("SELECT id FROM project_assignments WHERE project_access_id=? COLLATE NOCASE AND user_id=?").get(String(accessId), Number(userId));
  if (byId) return { repaired: false, reason: "ALREADY_LINKED" };
  // Customer roster rows granted under this account's verified email.
  const rows = db.prepare("SELECT id, user_id FROM project_assignments WHERE project_access_id=? COLLATE NOCASE AND role='customer' AND LOWER(TRIM(user_email))=?").all(String(accessId), acctEmail);
  if (rows.length > 1) return { repaired: false, reason: "AMBIGUOUS" };            // never guess
  if (rows.length === 1) {
    const g = rows[0];
    if (g.user_id == null) { db.prepare("UPDATE project_assignments SET user_id=? WHERE id=?").run(Number(userId), g.id); return { repaired: true, reason: "BACKFILLED_USER_ID" }; }
    return { repaired: false, reason: Number(g.user_id) === Number(userId) ? "ALREADY_LINKED" : "LINKED_TO_OTHER" };
  }
  // No roster row under this email yet (e.g. a phone-matched customer who signed up with a different
  // email). Persist a NEW canonical link ONLY when the account genuinely owns by identity (email/phone)
  // — a self-check so a mis-call can never write a non-owner in as the project's customer.
  if (!resolveCustomerOwnership(accessId, { userId: Number(userId), email: acctEmail }).owner) return { repaired: false, reason: "NOT_OWNER" };
  addProjectAssignment(accessId, { userId: Number(userId), userName: name || getUserById(userId)?.name || null, userEmail: acctEmail, role: "customer", grantedBy: null });
  return { repaired: true, reason: "ADDED_ROSTER_ROW" };
}

// True when the account already has a password set — registration must never overwrite it
// (that would let anyone take over an existing account by "registering" with its email).
export function userHasPassword(userId) {
  const r = db.prepare("SELECT password_set FROM users WHERE id = ?").get(Number(userId));
  return !!(r && r.password_set);
}

export function getUserByEmail(email) {
  return db.prepare("SELECT id, name, username, email, phone, role, disabled, session_epoch FROM users WHERE LOWER(email) = ?").get(String(email).trim().toLowerCase());
}

export function getUserByPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  return db.prepare(
    "SELECT id, name, username, email, phone, role, session_epoch FROM users WHERE REPLACE(REPLACE(REPLACE(REPLACE(phone,'(',''),')',''),'-',''),' ','') = ?"
  ).get(digits);
}

export function recordLogin(userId, ip, ua) {
  db.prepare(
    "INSERT INTO login_logs (user_id, event_type, login_at, ip_address, user_agent) VALUES (?, 'login', datetime('now'), ?, ?)"
  ).run(Number(userId), ip || null, ua || null);
}

export function recordLogout(userId) {
  const row = db.prepare(
    "SELECT id FROM login_logs WHERE user_id = ? AND logout_at IS NULL ORDER BY id DESC LIMIT 1"
  ).get(Number(userId));
  if (row) db.prepare("UPDATE login_logs SET logout_at = datetime('now') WHERE id = ?").run(row.id);
}

// Distinct devices a user has signed in from, newest activity first. Grouped by a coarse
// fingerprint (OS family + major version + browser) so a routine browser update doesn't read as a
// new device. Purely observational — nothing here gates access.
export function getUserDevices(userId, limit = 40) {
  const rows = db.prepare(
    `SELECT ip_address, user_agent, login_at
       FROM login_logs
      WHERE user_id = ? AND event_type = 'login' AND user_agent IS NOT NULL
      ORDER BY id DESC LIMIT 500`
  ).all(Number(userId));

  const byFp = new Map();
  for (const r of rows) {
    const fp = deviceFingerprint(r.user_agent);
    let d = byFp.get(fp);
    if (!d) {
      const p = parseUserAgent(r.user_agent);
      d = { fp, label: p.label, kind: p.kind, os: p.os, browser: p.browser,
            logins: 0, last_seen: r.login_at, first_seen: r.login_at, ips: new Set() };
      byFp.set(fp, d);
    }
    d.logins += 1;
    if (r.ip_address) d.ips.add(r.ip_address);
    if (r.login_at < d.first_seen) d.first_seen = r.login_at;   // rows are newest-first
    if (r.login_at > d.last_seen)  d.last_seen  = r.login_at;
  }

  return [...byFp.values()]
    .map((d) => {
      const ip = [...d.ips][0];
      const hit = ip ? db.prepare("SELECT label FROM ip_geo WHERE ip=?").get(String(ip)) : null;
      return { ...d, ips: [...d.ips], geo: hit?.label || "" };   // cache-only; never blocks
    })
    .sort((a, b) => String(b.last_seen).localeCompare(String(a.last_seen)))
    .slice(0, limit);
}

export function recordEvent(eventType, userId, ip, ua, projectId, notes) {
  db.prepare(
    "INSERT INTO login_logs (user_id, event_type, login_at, ip_address, user_agent, project_id, notes) VALUES (?, ?, datetime('now'), ?, ?, ?, ?)"
  ).run(userId ? Number(userId) : null, String(eventType), ip || null, ua || null, projectId ? Number(projectId) : null, notes || null);
}

export function getLoginStatsMap() {
  const rows = db.prepare(`
    SELECT l.user_id,
           MAX(l.login_at) AS last_login,
           (SELECT logout_at FROM login_logs WHERE user_id = l.user_id AND logout_at IS NOT NULL ORDER BY id DESC LIMIT 1) AS last_logout,
           (SELECT ip_address FROM login_logs WHERE user_id = l.user_id ORDER BY id DESC LIMIT 1) AS last_ip,
           (SELECT user_agent FROM login_logs WHERE user_id = l.user_id ORDER BY id DESC LIMIT 1) AS last_ua
    FROM login_logs l WHERE l.user_id IS NOT NULL GROUP BY l.user_id
  `).all();
  const map = {};
  for (const r of rows) {
    const sessionMins = r.last_logout
      ? Math.round((new Date(r.last_logout + "Z") - new Date(r.last_login + "Z")) / 60000)
      : null;
    map[r.user_id] = {
      last_login:   r.last_login,
      last_logout:  r.last_logout,
      session_mins: sessionMins,
      last_ip:      r.last_ip,
      last_ua:      r.last_ua,
    };
  }
  return map;
}

export function getActivityLog(limit = 500) {
  return db.prepare(`
    SELECT l.id, l.event_type, l.login_at, l.logout_at,
           l.ip_address, l.user_agent, l.project_id, l.notes,
           u.name AS user_name, u.username, u.role AS user_role,
           p.customer AS project_customer, p.address AS project_address, p.access_id AS project_access_id
    FROM login_logs l
    LEFT JOIN users u ON u.id = l.user_id
    LEFT JOIN projects p ON p.id = l.project_id
    ORDER BY l.id DESC LIMIT ?
  `).all(Number(limit));
}

export function updateUser(userId, { name, username, email, phone, password }) {
  const normalEmail = email ? email.trim().toLowerCase() : null;
  checkUserDuplicates(userId, {
    username: username || null,
    email:    normalEmail,
    phone:    phone    || null,
  });
  const sets = [], vals = [];
  if (name     !== undefined) { sets.push("name = ?");          vals.push(name || null); }
  if (username !== undefined) { sets.push("username = ?");      vals.push(username || null); }
  if (email    !== undefined) { sets.push("email = ?");         vals.push(normalEmail); }
  if (phone    !== undefined) { sets.push("phone = ?");         vals.push(phone || null); }
  if (password)               { sets.push("password_hash = ?", "password_set = 1"); vals.push(hashPw(String(password))); }
  if (!sets.length) return;
  vals.push(Number(userId));
  db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}

export function getProjectsByContactEmail(email) {
  if (!email) return [];
  return db.prepare("SELECT * FROM projects WHERE LOWER(contact_email) = ? AND sandbox_of IS NULL ORDER BY id DESC")
    .all(String(email).trim().toLowerCase()).map(decorate);
}

// A customer's projects under the CANONICAL ownership rule (email OR phone OR customer_id OR explicit
// roster) — the dashboard used to match contact_email only, so a project created with just a phone
// never appeared. SQL only NARROWS to candidates; customerOwnsProjectAccount is the sole judge, so
// this can never widen ownership beyond what the project page itself allows.
export function getOwnedProjectsForCustomer({ userId = null, email = null, phone = null } = {}) {
  const em = normalizeEmail(email);
  const pk = phoneKey(phone);
  const where = [], args = [];
  if (em) { where.push("LOWER(TRIM(contact_email)) = ?"); args.push(em); }
  if (pk) where.push("COALESCE(contact_phone,'') <> ''");          // narrowed in JS by phoneKey below
  if (userId) {
    where.push("customer_id = ?"); args.push(Number(userId));
    where.push("access_id IN (SELECT project_access_id FROM project_assignments WHERE role='customer' AND user_id = ?)"); args.push(Number(userId));
  }
  if (em) { where.push("access_id IN (SELECT project_access_id FROM project_assignments WHERE role='customer' AND LOWER(TRIM(user_email)) = ?)"); args.push(em); }
  if (!where.length) return [];
  return db.prepare(`SELECT * FROM projects WHERE sandbox_of IS NULL AND (${where.join(" OR ")}) ORDER BY id DESC`).all(...args)
    .filter((r) => customerOwnsProjectAccount(r.access_id, { userId, email: em }))
    .map(decorate);
}

// The e-sign landing path for a customer who still owes a signature, else null. The login flows use it to
// drop a customer straight onto the signer (?sign=1 opens the PDF-first signer) when a proposal they own
// is submitted and awaiting their signature — instead of the projects list. Matched by email; newest
// awaiting-signature project wins (projects come back id DESC). Never throws.
export function customerSignLandingPath(user) {
  if (user?.role !== "customer" || !user?.email) return null;
  let projects = [];
  try { projects = getProjectsByContactEmail(user.email) || []; } catch { return null; }
  for (const p of projects) {
    try {
      const f = buildStageFacts(p.access_id);
      // Awaiting signature = a sent/accepted proposal the customer hasn't signed yet. The signer handles
      // option selection + signing together, so it's the right landing even before an option is picked.
      if (f && !f.proposal_signed && (f.proposal_status === "sent" || f.proposal_status === "accepted"))
        return `/project/${p.access_id}?open=proposal&sign=1`;
    } catch { /* skip a project whose facts can't build */ }
  }
  return null;
}

export function searchProjects(q) {
  const like = `%${q}%`;
  return db
    .prepare("SELECT * FROM projects WHERE sandbox_of IS NULL AND (customer LIKE ? OR access_id LIKE ? OR address LIKE ? OR issue LIKE ?) ORDER BY id DESC")
    .all(like, like, like, like)
    .map(decorate);
}

// Self-service password reset. Identity is proven the same way the app already trusts identity
// everywhere else — the last 4 digits of the phone on file (the customer's login PIN). Match the
// account by username/email/phone, confirm the last-4, then set the new password. Deliberately
// vague errors so it can't be used to enumerate which emails/phones have accounts.
export function resetPasswordByPhoneLast4(identifier, last4, newPassword) {
  const cred = String(identifier || "").trim().toLowerCase();
  if (!cred) return { error: "Enter your email or phone." };
  { const p = String(newPassword || ""); if (p.length < 8 || !/[A-Za-z]/.test(p) || !/\d/.test(p)) return { error: "Password needs at least 8 characters, with a letter and a number." }; }
  const l4 = String(last4 || "").replace(/\D/g, "").slice(-4);
  if (l4.length !== 4) return { error: "Enter the last 4 digits of your phone." };

  const digits = cred.replace(/\D/g, "");
  const where = ["LOWER(COALESCE(username,'')) = ?", "LOWER(COALESCE(email,'')) = ?"];
  const params = [cred, cred];
  if (digits.length >= 7) {
    where.push("REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(phone,''),'(',''),')',''),'-',''),' ',''),'+','') = ?");
    params.push(digits);
  }
  const candidates = db.prepare(`SELECT * FROM users WHERE ${where.join(" OR ")}`).all(...params);
  const user = candidates.find((u) => {
    const pd = String(u.phone || "").replace(/\D/g, "");
    return pd.length >= 4 && pd.slice(-4) === l4;
  });
  if (!user) return { error: "We couldn't verify those details. Check your email/phone and the last 4 digits." };
  if (user.disabled) return { error: "This account is disabled — please contact support." };
  updateUser(user.id, { password: newPassword });
  return { ok: true, name: user.name };
}

export function verifyUser(email, password) {
  const user = db.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").get(String(email || "").trim().toLowerCase());
  if (!user) return null;
  if (!verifyPw(String(password || ""), user.password_hash)) return null;
  if (isLegacyHash(user.password_hash)) upgradeHash(user.id, password);
  return { id: user.id, name: user.name, email: user.email, role: user.role || "customer" };
}

// Re-hash a legacy password to scrypt after a successful login (transparent migration).
function upgradeHash(userId, plainPassword) {
  try { db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPw(String(plainPassword)), Number(userId)); }
  catch { /* best-effort — a failed upgrade just means we try again next login */ }
}

export function verifyUserByCredential(identifier, password) {
  const cred   = String(identifier || "").trim().toLowerCase();
  if (!cred) return null;
  const digits = cred.replace(/\D/g, "");

  // Build the WHERE clause dynamically. Only match on phone when the identifier
  // actually contains enough digits to be a phone number — otherwise an empty/short
  // digit string would match every account with a NULL/blank phone.
  const where = [
    "LOWER(COALESCE(username,'')) = ?",
    "LOWER(COALESCE(email,''))    = ?",
  ];
  const params = [cred, cred];
  if (digits.length >= 7) {
    where.push("REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(phone,''),'(',''),')',''),'-',''),' ',''),'+','') = ?");
    params.push(digits);
  }

  // A phone number can be shared by more than one account (e.g. a staff member who is
  // also a customer), so check the password against EVERY candidate, not just the first.
  const candidates = db.prepare(`SELECT * FROM users WHERE ${where.join(" OR ")}`).all(...params);
  const user = candidates.find((u) => verifyPw(String(password || ""), u.password_hash));
  if (!user) return null;
  if (isLegacyHash(user.password_hash)) upgradeHash(user.id, password);
  if (user.disabled) return { disabled: true };
  return { id: user.id, name: user.name, username: user.username, email: user.email, phone: user.phone, role: user.role || "customer" };
}

export function createCustomerUser(name, email, phone) {
  const normalEmail = email ? String(email).trim().toLowerCase() : null;
  const normalPhone = phone ? String(phone).trim() : null;
  const digits = normalPhone ? normalPhone.replace(/\D/g, "") : null;
  const initialPw = digits && digits.length >= 7 ? digits : "customer";
  // No password_set here either — same placeholder-vs-chosen distinction as createLeadProject.
  try {
    db.prepare(
      "INSERT OR IGNORE INTO users (name, username, email, phone, password_hash, role) VALUES (?,?,?,?,?,?)"
    ).run(name || "Customer", usernameFromEmail(normalEmail), normalEmail, normalPhone, hashPw(initialPw), "customer");
  } catch (_) {}
}

// opts.customerId — an EXISTING customer (users.id) chosen in the New Project form: the project is
// linked to that row and no customer is created or edited (name/email/phone given are the project's
// contact snapshot only). opts.allowDuplicate — an authorized user chose "Create new anyway" after the
// duplicate warning: skip the email/phone reuse and insert a distinct customer row.
export function createLeadProject(name, email, phone, address, service, company, propertyType, opts = {}) {
  const normalEmail = email ? String(email).trim().toLowerCase() : null;
  const normalPhone = phone ? String(phone).trim() : null;
  // Property environment — defaults to commercial (normal IOT TECHS job) when the caller doesn't say.
  const propType = normalizePropertyType(propertyType);

  // Existing customer (CRM pick) wins; otherwise reuse by strong identifier (email, then phone).
  let user = opts.customerId ? db.prepare("SELECT * FROM users WHERE id=? AND role='customer'").get(Number(opts.customerId)) : null;
  if (opts.customerId && !user) throw new Error("Customer not found.");
  if (!user && !opts.allowDuplicate) user = findCustomerByIdentity(normalEmail, normalPhone);
  if (!user) {
    const digits = normalPhone ? normalPhone.replace(/\D/g, "") : null;
    const initialPw = digits && digits.length >= 7 ? digits : "customer";
    // No password_set here — this is a lead-capture placeholder, not the customer's chosen
    // password. userHasPassword() stays false so registration can still write their real one.
    // A deliberate duplicate must not collide with the UNIQUE email/phone: only the identifiers that
    // are free are stored on the new row (the project keeps the full contact snapshot regardless).
    const insEmail = opts.allowDuplicate && normalEmail && db.prepare("SELECT id FROM users WHERE LOWER(email)=?").get(normalEmail) ? null : normalEmail;
    const insPhone = opts.allowDuplicate && normalPhone && getUserByPhone(normalPhone) ? null : normalPhone;
    const info = db.prepare(
      "INSERT OR IGNORE INTO users (name, username, email, phone, password_hash, role) VALUES (?,?,?,?,?,?)"
    ).run(name || "Customer", usernameFromEmail(insEmail), insEmail, insPhone, hashPw(initialPw), "customer");
    user = info.lastInsertRowid
      ? db.prepare("SELECT * FROM users WHERE id = ?").get(Number(info.lastInsertRowid))
      : normalEmail
        ? db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(normalEmail)
        : db.prepare("SELECT * FROM users WHERE name = ? ORDER BY id DESC LIMIT 1").get(name || "Customer");
  }
  // Final safety net so a project can always be created.
  if (!user) user = { id: null };

  // Generate unique access_id (type=A). The 2-letter service code comes from the canonical catalog,
  // which recognizes ANY intake label (Toast → TP, Audio → AU, Storage → ST…) instead of defaulting
  // everything it doesn't know to cameras (the old bug). Blank/unknown → MX (Other), never SC.
  const svc = serviceCodeFromText(service);
  const count = (db.prepare("SELECT COUNT(*) as n FROM projects").get()?.n || 0) + 1;
  let accessId = `A${svc}${String(count).toString(36).toUpperCase().padStart(4, "0")}`;
  // Ensure uniqueness
  while (db.prepare("SELECT id FROM projects WHERE access_id = ?").get(accessId)) {
    accessId = `A${svc}${String(Math.floor(Math.random() * 99999)).toString(36).toUpperCase().padStart(4, "0")}`;
  }

  // Owner rule: the customer PIN is the last 4 digits of the phone number.
  // Fall back to a deterministic generated PIN only when no usable phone is on file.
  const pin = phonePin(normalPhone)
    || String(1000 + (Math.abs(user.id * 7919 + count * 31) % 9000));

  const companyName = company ? String(company).trim() : null;
  const customerLabel = companyName || name || "Customer";
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`
    INSERT INTO projects
      (access_id, customer, address, service_code, project_type, category, stage, status,
       contact_name, contact_email, contact_phone, source, customer_pin, date, company_name, property_type, customer_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    accessId, customerLabel, address || "", svc, "A", "open",
    "inquiry", "New", name || "Customer", normalEmail, normalPhone,
    "external", pin, today, companyName, propType, user.id || null
  );

  return { userId: user.id, accessId, customerPin: pin };
}

// Store the public CCTV quote-builder's snapshot + plain-text quote against the lead project it created.
// Also drops a short human summary onto the project's contact_message so the office sees it at a glance.
export function saveCctvQuoteLead({ quoteId, accessId, total, snapshot, text, floorplanMediaId, summary }) {
  db.prepare(
    `INSERT INTO cctv_quote_leads (quote_id, access_id, total, snapshot, quote_text, floorplan_media_id)
     VALUES (?,?,?,?,?,?)`
  ).run(quoteId || null, accessId || null, Number.isFinite(+total) ? Math.round(+total) : null,
        snapshot ? (typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot)) : null,
        text || null, floorplanMediaId || null);
  if (accessId && summary) {
    try { db.prepare("UPDATE projects SET contact_message=? WHERE access_id=?").run(String(summary).slice(0, 2000), accessId); } catch { /* column optional */ }
  }
  return { ok: true };
}
export function getCctvQuoteLeadByAccess(accessId) {
  return db.prepare("SELECT * FROM cctv_quote_leads WHERE access_id=? ORDER BY id DESC LIMIT 1").get(String(accessId || ""));
}

// ---- CRM: customer identity ---------------------------------------------------------------------
// The canonical customer is a users row (role customer). Identity = normalized email OR phone; a name
// alone never identifies anyone (see lib/crm.js). Everything below is read-only except updateCustomerUser.

// Strong-identifier lookup: email first, then phone (formatting-insensitive, "+1" tolerant).
export function findCustomerByIdentity(email, phone) {
  const e = normalizeEmail(email);
  if (e) { const u = db.prepare("SELECT * FROM users WHERE LOWER(email)=? AND role='customer'").get(e); if (u) return u; }
  const p = phoneKey(phone);
  if (p) {
    const rows = db.prepare("SELECT * FROM users WHERE role='customer' AND phone IS NOT NULL AND phone<>''").all();
    const hit = rows.find((u) => phoneKey(u.phone) === p);
    if (hit) return hit;
  }
  return null;
}

const CUSTOMER_SUMMARY_SQL = `
  SELECT u.id, u.name, u.email, u.phone,
         (SELECT company_name FROM projects p WHERE p.customer_id=u.id AND p.sandbox_of IS NULL AND company_name IS NOT NULL AND company_name<>'' ORDER BY p.id DESC LIMIT 1) AS company,
         (SELECT COUNT(*) FROM projects p WHERE p.customer_id=u.id AND p.sandbox_of IS NULL) AS projects,
         (SELECT service_code FROM projects p WHERE p.customer_id=u.id AND p.sandbox_of IS NULL ORDER BY p.id DESC LIMIT 1) AS last_service,
         (SELECT COALESCE(date, substr(created_at,1,10)) FROM projects p WHERE p.customer_id=u.id AND p.sandbox_of IS NULL ORDER BY p.id DESC LIMIT 1) AS last_project_at
  FROM users u WHERE u.role='customer'`;

// Compact rows for the New Project "Existing client" search — ranked in lib/crm.js. Server-side only;
// returns at most `limit` rows, never the whole table.
export function searchCustomers(q, limit = 8) {
  const term = String(q || "").trim();
  if (term.length < 2) return [];
  const like = `%${term}%`, digits = normalizePhone(term), likeDigits = digits.length >= 3 ? `%${digits}%` : null;
  const rows = db.prepare(CUSTOMER_SUMMARY_SQL + `
    AND (u.name LIKE ? COLLATE NOCASE OR u.email LIKE ? COLLATE NOCASE
         OR EXISTS (SELECT 1 FROM projects p WHERE p.customer_id=u.id AND p.sandbox_of IS NULL AND p.company_name LIKE ? COLLATE NOCASE)
         OR (? IS NOT NULL AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(u.phone,''),'(',''),')',''),'-',''),' ',''),'+','') LIKE ?))
    ORDER BY u.id DESC LIMIT 60`).all(like, like, like, likeDigits, likeDigits || "");
  return rankCustomers(term, rows).slice(0, limit);
}

// One customer with the counts the selected-client card shows, plus their previous job-site addresses.
export function getCustomerSummary(id) {
  const row = db.prepare(CUSTOMER_SUMMARY_SQL + " AND u.id=?").get(Number(id));
  if (!row) return null;
  // Canonical locations (the modal's location picker reads these). `addresses` kept for back-compat.
  const locations = getCustomerLocationsWithCounts(row.id);
  const addresses = db.prepare("SELECT address, MAX(access_id) AS access_id FROM projects WHERE customer_id=? AND address IS NOT NULL AND address<>'' GROUP BY address ORDER BY MAX(id) DESC LIMIT 5").all(row.id);
  return { ...row, locations, addresses };
}

// ============================ CUSTOMER LOCATIONS ============================
// A customer's distinct places of business. Projects/service calls attach via location_id; each job's
// address+company_name stay frozen on the row as the historical snapshot. Backfill builds these from the
// jobs that already exist. See the customer_locations table + the Fix doc. Data layer only (no UI yet).

// Dedup key for an address: lowercase, drop a trailing ", USA", strip punctuation, collapse whitespace.
export function normalizeLocAddress(a) {
  return String(a || "")
    .toLowerCase()
    .replace(/,?\s*usa\s*$/i, "")
    .replace(/[.,#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function getCustomerLocations(customerId, { includeArchived = false } = {}) {
  const where = includeArchived ? "" : " AND archived_at IS NULL";
  return db.prepare(`SELECT * FROM customer_locations WHERE customer_id = ?${where} ORDER BY is_primary DESC, id ASC`).all(Number(customerId));
}

// Idempotent, re-runnable backfill. One customer_locations row per (customer_id, normalized address),
// built from projects + service_calls; links each job to its location; marks each customer's oldest
// location primary. Deterministic — only rows that already carry a customer_id are touched. Returns a
// report with the counts. adt_applications is intentionally excluded (it has no customer_id — would need
// fuzzy identity matching; tracked as a follow-up).
export function backfillCustomerLocations() {
  const report = { locationsCreated: 0, locationsReused: 0, projectsLinked: 0, serviceCallsLinked: 0, unmatchedProjects: 0, unmatchedServiceCalls: 0, customersTouched: 0 };
  const findLoc = db.prepare("SELECT id, name, property_type FROM customer_locations WHERE customer_id = ? AND norm = ? AND archived_at IS NULL");
  const insLoc = db.prepare("INSERT INTO customer_locations (customer_id, name, address, norm, property_type) VALUES (?,?,?,?,?)");
  const fillLoc = db.prepare("UPDATE customer_locations SET name = COALESCE(name, ?), property_type = COALESCE(property_type, ?), updated_at = datetime('now','localtime') WHERE id = ?");
  const touched = new Set();

  function ensureLocation(customerId, address, name, propertyType) {
    const norm = normalizeLocAddress(address);
    if (!customerId || !norm) return null;
    const existing = findLoc.get(customerId, norm);
    if (existing) {
      if ((!existing.name && name) || (!existing.property_type && propertyType)) fillLoc.run(name || null, propertyType || null, existing.id);
      report.locationsReused++; touched.add(customerId); return existing.id;
    }
    const r = insLoc.run(customerId, name || null, String(address).trim(), norm, propertyType || null);
    report.locationsCreated++; touched.add(customerId); return Number(r.lastInsertRowid);
  }

  db.exec("BEGIN");
  try {
    // Projects newest-first, so the most recent non-empty company_name / property_type wins on fill.
    for (const p of db.prepare("SELECT id, customer_id, address, company_name, property_type, location_id FROM projects WHERE customer_id IS NOT NULL AND address IS NOT NULL AND TRIM(address) <> '' ORDER BY id DESC").all()) {
      const loc = ensureLocation(p.customer_id, p.address, p.company_name, p.property_type);
      if (!loc) { report.unmatchedProjects++; continue; }
      if (p.location_id !== loc) { db.prepare("UPDATE projects SET location_id = ? WHERE id = ?").run(loc, p.id); report.projectsLinked++; }
    }
    // Service calls share the same (customer, normalized-address) keyspace, so a call at a project's
    // address reuses that location instead of making a second one.
    for (const c of db.prepare("SELECT id, customer_id, address, location_id FROM service_calls WHERE customer_id IS NOT NULL AND address IS NOT NULL AND TRIM(address) <> '' ORDER BY id DESC").all()) {
      const loc = ensureLocation(c.customer_id, c.address, null, null);
      if (!loc) { report.unmatchedServiceCalls++; continue; }
      if (c.location_id !== loc) { db.prepare("UPDATE service_calls SET location_id = ? WHERE id = ?").run(loc, c.id); report.serviceCallsLinked++; }
    }
    // One primary per customer — the oldest location, only where none is set yet.
    for (const { customer_id } of db.prepare("SELECT DISTINCT customer_id FROM customer_locations WHERE archived_at IS NULL").all()) {
      if (db.prepare("SELECT 1 FROM customer_locations WHERE customer_id = ? AND is_primary = 1 AND archived_at IS NULL").get(customer_id)) continue;
      const oldest = db.prepare("SELECT id FROM customer_locations WHERE customer_id = ? AND archived_at IS NULL ORDER BY id ASC LIMIT 1").get(customer_id);
      if (oldest) db.prepare("UPDATE customer_locations SET is_primary = 1 WHERE id = ?").run(oldest.id);
    }
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }
  report.customersTouched = touched.size;
  return report;
}

// Rollback: unlink every job and delete all locations (the nullable location_id columns remain, harmless).
// Pairs with backfillCustomerLocations for a clean redo.
export function rollbackCustomerLocations() {
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE projects SET location_id = NULL WHERE location_id IS NOT NULL").run();
    db.prepare("UPDATE service_calls SET location_id = NULL WHERE location_id IS NOT NULL").run();
    db.prepare("DELETE FROM customer_locations").run();
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }
  return { ok: true };
}

// Locations for a customer, each with how many projects / service calls sit at it. Primary first.
export function getCustomerLocationsWithCounts(customerId, { includeArchived = false } = {}) {
  const where = includeArchived ? "" : " AND l.archived_at IS NULL";
  return db.prepare(`
    SELECT l.*,
      (SELECT COUNT(*) FROM projects p WHERE p.location_id = l.id) AS project_count,
      (SELECT COUNT(*) FROM service_calls s WHERE s.location_id = l.id) AS service_count
    FROM customer_locations l
    WHERE l.customer_id = ?${where}
    ORDER BY l.is_primary DESC, l.id ASC`).all(Number(customerId));
}

export function getCustomerLocation(id) {
  return db.prepare("SELECT * FROM customer_locations WHERE id = ?").get(Number(id)) || null;
}

// Create a location for a customer — or REUSE the existing one for the same place (dedup guard: match on
// place_id when present, else on the normalized address). Returns { id, reused, row }.
export function createCustomerLocation(customerId, data = {}) {
  const cid = Number(customerId);
  if (!cid) return { error: "Customer required." };
  const address = String(data.address || "").trim();
  if (!address) return { error: "Address is required." };
  const norm = normalizeLocAddress(address);
  const placeId = data.place_id ? String(data.place_id).slice(0, 200) : null;
  // Reuse an active location for the same place rather than making a duplicate.
  let existing = placeId ? db.prepare("SELECT * FROM customer_locations WHERE customer_id=? AND place_id=? AND archived_at IS NULL").get(cid, placeId) : null;
  if (!existing) existing = db.prepare("SELECT * FROM customer_locations WHERE customer_id=? AND norm=? AND archived_at IS NULL").get(cid, norm);
  if (existing) return { id: existing.id, reused: true, row: existing };
  const hasPrimary = db.prepare("SELECT 1 FROM customer_locations WHERE customer_id=? AND is_primary=1 AND archived_at IS NULL").get(cid);
  const info = db.prepare(`
    INSERT INTO customer_locations (customer_id, name, address, norm, place_id, lat, lng, property_type, email, phone, contact_name, notes, is_primary)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    cid, data.name ? String(data.name).slice(0, 200) : null, address, norm, placeId,
    data.lat != null ? Number(data.lat) : null, data.lng != null ? Number(data.lng) : null,
    data.property_type ? normalizePropertyType(data.property_type) : null,
    data.email ? String(data.email).trim().slice(0, 200) : null,
    data.phone ? String(data.phone).trim().slice(0, 40) : null,
    data.contact_name ? String(data.contact_name).slice(0, 120) : null,
    data.notes ? String(data.notes).slice(0, 1000) : null,
    hasPrimary ? 0 : 1);   // first location becomes primary
  return { id: Number(info.lastInsertRowid), reused: false, row: getCustomerLocation(info.lastInsertRowid) };
}

export function updateCustomerLocation(id, patch = {}) {
  const loc = getCustomerLocation(id);
  if (!loc) return { error: "Location not found." };
  const cols = { name: 1, address: 1, place_id: 1, lat: 1, lng: 1, property_type: 1, email: 1, phone: 1, contact_name: 1, notes: 1 };
  const sets = [], vals = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!cols[k]) continue;
    if (k === "address") { if (!String(v || "").trim()) return { error: "Address can't be empty." }; sets.push("address=?", "norm=?"); vals.push(String(v).trim(), normalizeLocAddress(v)); continue; }
    if (k === "property_type") { sets.push("property_type=?"); vals.push(v ? normalizePropertyType(v) : null); continue; }
    sets.push(`${k}=?`); vals.push(v === "" ? null : v);
  }
  if (!sets.length) return { ok: true, row: loc };
  sets.push("updated_at=datetime('now','localtime')");
  db.prepare(`UPDATE customer_locations SET ${sets.join(", ")} WHERE id=?`).run(...vals, Number(id));
  return { ok: true, row: getCustomerLocation(id) };
}

// Archive (soft-delete) a location — refused while live projects still sit at it (lost ones don't count).
export function archiveCustomerLocation(id, on = true) {
  const loc = getCustomerLocation(id);
  if (!loc) return { error: "Location not found." };
  if (on) {
    const active = db.prepare("SELECT COUNT(*) n FROM projects WHERE location_id=? AND lost_at IS NULL").get(Number(id)).n;
    if (active > 0) return { error: `Can't archive — ${active} active project${active === 1 ? "" : "s"} still at this location.` };
  }
  db.prepare("UPDATE customer_locations SET archived_at=?, is_primary=CASE WHEN ? THEN 0 ELSE is_primary END, updated_at=datetime('now','localtime') WHERE id=?")
    .run(on ? new Date().toISOString() : null, on ? 1 : 0, Number(id));
  return { ok: true };
}

export function setPrimaryCustomerLocation(customerId, id) {
  const loc = getCustomerLocation(id);
  if (!loc || loc.customer_id !== Number(customerId)) return { error: "Location not found." };
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE customer_locations SET is_primary=0 WHERE customer_id=?").run(Number(customerId));
    db.prepare("UPDATE customer_locations SET is_primary=1, updated_at=datetime('now','localtime') WHERE id=?").run(Number(id));
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }
  return { ok: true };
}

// Attach a project (by access_id) to a location — an existing one (locationId) or a freshly created one
// (newLocation payload). Used by /api/demo right after the project is created. Returns the location.
export function attachProjectLocation(accessId, customerId, { locationId = null, newLocation = null } = {}) {
  let locId = locationId ? Number(locationId) : null;
  if (!locId && newLocation) {
    const r = createCustomerLocation(customerId, newLocation);
    if (r.error) return r;
    locId = r.id;
  }
  if (!locId) return { error: "No location." };
  // Guard: the location must belong to this customer.
  const loc = getCustomerLocation(locId);
  if (!loc || loc.customer_id !== Number(customerId)) return { error: "Location doesn't belong to this customer." };
  db.prepare("UPDATE projects SET location_id=? WHERE access_id=?").run(locId, String(accessId));
  return { ok: true, locationId: locId, row: loc };
}

// Duplicate check for the "New client" path: the customer that already owns this email or phone.
export function findDuplicateCustomer({ email, phone }) {
  const u = findCustomerByIdentity(email, phone);
  return u ? getCustomerSummary(u.id) : null;
}

// Explicit CRM edit (name / email / phone) — only from the "Update client record" affordance, never as a
// side effect of typing into a project form. Refuses an email/phone another customer already owns.
export function updateCustomerUser(id, { name, email, phone }) {
  const u = db.prepare("SELECT * FROM users WHERE id=? AND role='customer'").get(Number(id));
  if (!u) return { error: "Customer not found." };
  const e = normalizeEmail(email) || null, p = phone ? String(phone).trim() : null;
  const clash = findCustomerByIdentity(e, p);
  if (clash && clash.id !== u.id) return { error: "Another client already has that email or phone." };
  db.prepare("UPDATE users SET name=?, email=?, phone=? WHERE id=?").run(String(name || u.name).trim() || u.name, e, p, u.id);
  return { ok: true };
}

// Every project of one customer, newest first (id-based — the canonical relationship).
export function getProjectsForCustomerId(id) {
  return db.prepare("SELECT * FROM projects WHERE customer_id=? AND sandbox_of IS NULL ORDER BY id DESC").all(Number(id)).map(decorate);
}

// ---- Customer hub (admin-side customer homepage) -----------------------------------------------------
// One id-based aggregator behind /customers/<id>. Pure reads over the canonical tables; it never invents
// money or status — projects come decorated (status/value/category), quotes are the latest proposal row
// per project, service calls and inquiries read their own tables, and the activity feed merges the
// customer log, per-project Job Log and service-call events into one timeline.

// Best-effort name → canonical customer id, for the legacy name-keyed /customers links. Prefers the
// customer user with the most projects when a name is shared; returns null when no users row matches.
export function findCustomerIdByName(name) {
  const n = String(name || "").trim();
  if (!n) return null;
  const row = db.prepare(`
    SELECT u.id, (SELECT COUNT(*) FROM projects p WHERE p.customer_id=u.id AND p.sandbox_of IS NULL) AS projects
    FROM users u WHERE u.role='customer' AND u.name = ? COLLATE NOCASE
    ORDER BY projects DESC, u.id DESC LIMIT 1`).get(n);
  return row ? row.id : null;
}

export function addCustomerNote(customerId, { body, authorName, authorRole }) {
  const text = String(body || "").trim();
  if (!text) return { error: "Empty note." };
  db.prepare("INSERT INTO customer_notes (customer_id, body, author_name, author_role) VALUES (?,?,?,?)")
    .run(Number(customerId), text.slice(0, 1000), authorName || null, authorRole || null);
  return { ok: true, notes: getCustomerNotes(customerId) };
}
export function getCustomerNotes(customerId) {
  return db.prepare("SELECT * FROM customer_notes WHERE customer_id=? ORDER BY id DESC LIMIT 200").all(Number(customerId));
}

// Latest proposal (quote) per project for this customer — version, status, sent date, and the project's
// current contract value. Drafts and sent/signed versions all surface; opening one links into the project.
export function getCustomerQuotes(customerId) {
  const projects = db.prepare("SELECT access_id, customer, value FROM projects WHERE customer_id=? ORDER BY id DESC").all(Number(customerId));
  const out = [];
  for (const p of projects) {
    const q = db.prepare("SELECT id, version, status, sent_at, selected_at, created_at FROM proposals WHERE project_access_id=? ORDER BY id DESC LIMIT 1").get(p.access_id);
    if (q) out.push({ ...q, access_id: p.access_id, value: p.value || 0 });
  }
  return out;
}

// One merged activity timeline for the customer: the customer-level log, the Job Log of every one of
// their projects, and their service-call events — newest first, capped.
export function getCustomerActivity(customerId, limit = 50) {
  const projIds = db.prepare("SELECT access_id FROM projects WHERE customer_id=? AND sandbox_of IS NULL").all(Number(customerId)).map((r) => r.access_id);
  const svcIds = db.prepare("SELECT svc_id FROM service_calls WHERE customer_id=?").all(Number(customerId)).map((r) => r.svc_id);
  const feed = [];
  for (const n of getCustomerNotes(customerId))
    feed.push({ at: n.created_at, kind: "note", label: n.body, actor: n.author_name, source: "customer" });
  if (projIds.length) {
    const ph = projIds.map(() => "?").join(",");
    const evs = db.prepare(`SELECT kind, label, actor, created_at, project_access_id FROM project_events WHERE project_access_id IN (${ph}) ORDER BY id DESC LIMIT ?`).all(...projIds, limit);
    for (const e of evs) feed.push({ at: e.created_at, kind: e.kind, label: e.label, actor: e.actor, source: "project", ref: e.project_access_id });
  }
  if (svcIds.length) {
    const ph = svcIds.map(() => "?").join(",");
    const evs = db.prepare(`SELECT kind, detail, actor_name, at, svc_id FROM service_call_events WHERE svc_id IN (${ph}) ORDER BY id DESC LIMIT ?`).all(...svcIds, limit);
    for (const e of evs) feed.push({ at: e.at, kind: e.kind, label: e.detail || e.kind, actor: e.actor_name, source: "service", ref: e.svc_id });
  }
  feed.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
  return feed.slice(0, limit);
}

// Everything the customer hub renders, in one call. Returns null when the id isn't a customer.
export function getCustomerHub(customerId) {
  const summary = getCustomerSummary(customerId);
  if (!summary) return null;
  const projects = getProjectsForCustomerId(customerId);
  const serviceCalls = listServiceCallsForCustomerId(customerId, { email: summary.email, phone: summary.phone });
  // Inquiries = the earliest-stage leads (projects still at inquiry/site_survey) + any CCTV quote snapshot.
  const inquiries = projects
    .filter((p) => ["inquiry", "site_survey"].includes(p.stage))
    .map((p) => ({ access_id: p.access_id, stage: p.stage, stageLabel: p.stageLabel, source: p.source, address: p.address, created_at: p.created_at, service: p.service_code }));
  return {
    summary,
    projects,
    quotes: getCustomerQuotes(customerId),
    serviceCalls,
    inquiries,
    activity: getCustomerActivity(customerId),
    notes: getCustomerNotes(customerId),
  };
}

// Field capture (tech, on-site): create a project from JUST a name + address for a legacy/pre-software
// job. Reuses createLeadProject, then flags it needs_details so the office knows to fill in the rest.
export function createFieldProject({ name, address, createdByName }) {
  const cleanName = String(name || "").trim();
  const cleanAddr = String(address || "").trim();
  if (!cleanName) return { error: "Customer name is required." };
  const res = createLeadProject(cleanName, null, null, cleanAddr, null, null);
  // Field jobs are internal by default (no customer sale) so the work order can skip the sign+deposit gate.
  db.prepare("UPDATE projects SET needs_details=1, internal_job=1, source='field', created_by_name=? WHERE access_id=? COLLATE NOCASE")
    .run(createdByName || null, res.accessId);
  return { ok: true, accessId: res.accessId };
}

// ---- Legacy / pre-software client backfill --------------------------------------------------------
// Map a free-typed system description ("cctv", "ADT alarm", "cat6", "door access"…) to one of the
// project service labels createLeadProject understands. Defaults to CCTV when nothing matches.
const _SYSTEM_TO_SERVICE = [
  [/access|door|entry|intercom|keypad|\bfob\b/i, "Access Control / Door Entry"],
  [/audio|speaker|sound|sonos/i,                 "Commercial Audio"],
  [/network|cat\s?6|cat\s?5|wi-?fi|ethernet|wiring|\bap\b/i, "Networking & Cat6"],
  [/cctv|camera|\bcam\b|surveil|nvr|dvr|adt|alarm|security|sensor/i, "Security Cameras / CCTV"],
];
function serviceFromSystem(s) {
  const t = String(s || "");
  for (const [re, label] of _SYSTEM_TO_SERVICE) if (re.test(t)) return label;
  return "Security Cameras / CCTV";
}

// Create the customer + a COMPLETED install record for a job done BEFORE the software existed. Reuses
// createLeadProject (upserts the customer/login, PIN = last-4 phone) then stamps the project closed:
//   stage=completion (terminal), internal_job=1 (no sale gate), source='legacy',
//   ar_archived_at set (kept OUT of the receivables portal — these are past, paid jobs),
// so the record shows up in Customers / search / service & warranty history WITHOUT entering the
// active sales pipeline or showing a phantom balance. needs_details flags rows with no phone.
export function createLegacyProject({ name, phone, email, address, system, installDate, value, notes, createdByName } = {}) {
  const cleanName = String(name || "").trim();
  if (!cleanName) return { error: "Name is required." };
  const service = serviceFromSystem(system);
  const res = createLeadProject(cleanName, email || null, phone || null, address || null, service, null);
  if (!res?.accessId) return { error: "Could not create the record." };
  const isoDate = (d) => { const s = String(d || "").trim(); if (!s) return null; const dt = new Date(s); return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10); };
  const instDate = isoDate(installDate);
  const val = Math.max(0, Math.round(Number(String(value ?? "").replace(/[^0-9.]/g, "")) || 0));
  const noDetails = String(phone || "").trim() ? 0 : 1;   // no phone → PIN can't be last-4; flag for follow-up
  db.prepare(`UPDATE projects SET
      stage='completion', status='Complete', source='legacy', internal_job=1,
      install_date=?, completed_at=COALESCE(?, datetime('now','localtime')), value=?,
      contact_message=?, ar_archived_at=datetime('now','localtime'), needs_details=?,
      created_by_name=COALESCE(?, created_by_name)
      WHERE access_id=? COLLATE NOCASE`)
    .run(instDate, instDate ? `${instDate} 12:00:00` : null, val, String(notes || "").trim() || null, noDetails, createdByName || null, res.accessId);
  return { ok: true, accessId: res.accessId, customerPin: res.customerPin, name: cleanName };
}

// Admin/manager correction: change a project's service line after creation (e.g. a job mis-filed as
// cameras when it was Toast). Only the service_code changes — the access_id (URL/PIN identity) is left
// alone so existing links keep working; the icon + proposal derive from service_code, so they update.
export function setProjectService(accessId, code) {
  const c = String(code || "").toUpperCase();
  if (!SERVICE_CODES[c]) return { error: "Unknown service." };
  const proj = db.prepare("SELECT id, service_code FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId));
  if (!proj) return { error: "Project not found." };
  db.prepare("UPDATE projects SET service_code = ? WHERE access_id = ? COLLATE NOCASE").run(c, String(accessId));
  return { ok: true, code: c, from: proj.service_code };
}

// Set a project's canonical Residential/Commercial classification (the ONE source of truth every
// module reads). Value is normalized so we never store an inconsistent variant. Returns the change
// (no-op reported too, so callers can skip a redundant audit event).
export function setProjectPropertyType(accessId, value) {
  const v = normalizePropertyType(value);
  const proj = db.prepare("SELECT id, property_type FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId));
  if (!proj) return { error: "Project not found." };
  const from = normalizePropertyType(proj.property_type);
  if (from === v) return { ok: true, propertyType: v, from, changed: false };
  db.prepare("UPDATE projects SET property_type = ? WHERE access_id = ? COLLATE NOCASE").run(v, String(accessId));
  return { ok: true, propertyType: v, from, changed: true };
}

// Mark / unmark the site survey as deliberately skipped. Returns { ok, skipped, changed }.
export function setSurveySkipped(accessId, skip, byName) {
  const proj = db.prepare("SELECT id, survey_skipped_at FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId));
  if (!proj) return { error: "Project not found." };
  const was = !!proj.survey_skipped_at;
  if (was === !!skip) return { ok: true, skipped: was, changed: false };
  if (skip) {
    db.prepare("UPDATE projects SET survey_skipped_at = datetime('now','localtime'), survey_skipped_by = ? WHERE access_id = ? COLLATE NOCASE")
      .run(String(byName || "").slice(0, 120) || null, String(accessId));
  } else {
    db.prepare("UPDATE projects SET survey_skipped_at = NULL, survey_skipped_by = NULL WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
  }
  return { ok: true, skipped: !!skip, changed: true };
}

// Mark / unmark Camera Views (mockup) as "skipped for now" — temporary + reversible. Returns { ok, skipped, changed }.
export function setMockupSkipped(accessId, skip, byName) {
  const proj = db.prepare("SELECT id, mockup_skipped_at FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId));
  if (!proj) return { error: "Project not found." };
  const was = !!proj.mockup_skipped_at;
  if (was === !!skip) return { ok: true, skipped: was, changed: false };
  if (skip) {
    db.prepare("UPDATE projects SET mockup_skipped_at = datetime('now','localtime'), mockup_skipped_by = ? WHERE access_id = ? COLLATE NOCASE")
      .run(String(byName || "").slice(0, 120) || null, String(accessId));
  } else {
    db.prepare("UPDATE projects SET mockup_skipped_at = NULL, mockup_skipped_by = NULL WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
  }
  return { ok: true, skipped: !!skip, changed: true };
}

// Set whether this project REQUIRES Camera Views to clear Consulting (admin/sales decision). Returns { ok, required }.
export function setViewsRequired(accessId, required) {
  const r = db.prepare("UPDATE projects SET views_required = ? WHERE access_id = ? COLLATE NOCASE").run(required ? 1 : 0, String(accessId));
  return r.changes ? { ok: true, required: !!required } : { error: "Project not found." };
}

// Bulk backfill from a pasted/CSV list. rows: [{name,phone,email,address,system,installDate,value,notes}].
// Returns counts + per-row results so the UI can report imported vs skipped (a row with no name is skipped).
export function importLegacyClients(rows, createdByName) {
  const out = { ok: true, created: 0, skipped: 0, results: [] };
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const res = createLegacyProject({ ...r, createdByName });
    if (res?.ok) { out.created++; out.results.push({ ok: true, name: res.name, accessId: res.accessId }); }
    else { out.skipped++; out.results.push({ ok: false, name: (r && r.name) || "", error: res?.error || "skipped" }); }
  }
  return out;
}

// Admin/manager toggle: mark a project internal (no customer sale) so its work order can be created
// without a customer signature + deposit. Works on any project, not just field-created ones.
export function setInternalJob(accessId, on) {
  db.prepare("UPDATE projects SET internal_job=? WHERE access_id=? COLLATE NOCASE").run(on ? 1 : 0, String(accessId));
  return getJobByAccessId(accessId);
}

// Customer Portal V2 per-project override. version: "v2" | "v1" | null (inherit the global flag).
// Presentation-only — never touches project data. Returns the stored value.
export function setPortalVersion(accessId, version) {
  const v = version === "v2" || version === "v1" ? version : null;
  db.prepare("UPDATE projects SET portal_version=? WHERE access_id=? COLLATE NOCASE").run(v, String(accessId));
  return v;
}

// Staff Project Hub per-project override. value: "hub" | "deck" | null (inherit the global flag).
// Presentation-only — never touches project data. Returns the stored value.
export function setStaffView(accessId, value) {
  const v = value === "hub" || value === "deck" ? value : null;
  db.prepare("UPDATE projects SET staff_view=? WHERE access_id=? COLLATE NOCASE").run(v, String(accessId));
  return v;
}
// Stamp a customer reopen request (expired price lock). Cleared implicitly when staff re-send the proposal
// (its newer sent_at wins downstream). Returns the stamp.
export function setReopenRequested(accessId) {
  const now = db.prepare("SELECT datetime('now','localtime') AS t").get().t;
  db.prepare("UPDATE projects SET reopen_requested_at=? WHERE access_id=? COLLATE NOCASE").run(now, String(accessId));
  return now;
}
// Auto-reopen (within grace): restart the price window now and clear any pending staff-reopen request.
export function setPriceReopened(accessId) {
  const now = db.prepare("SELECT datetime('now','localtime') AS t").get().t;
  db.prepare("UPDATE projects SET price_reopened_at=?, reopen_requested_at=NULL WHERE access_id=? COLLATE NOCASE").run(now, String(accessId));
  return now;
}

export function setCommission(accessId, { rate, status, salesRep }) {
  const sets = [];
  const vals = [];
  if (rate !== undefined) { sets.push("commission_rate=?"); vals.push(Number(rate) || 0); }
  if (status !== undefined) { sets.push("commission_status=?"); vals.push(status || "pending"); }
  if (salesRep !== undefined) { sets.push("sales_rep=?"); vals.push(salesRep || null); }
  if (!sets.length) return;
  vals.push(String(accessId));
  db.prepare(`UPDATE projects SET ${sets.join(",")} WHERE access_id=? COLLATE NOCASE`).run(...vals);
}
// Record / approve the technician payout for a completed job. Amount is clamped to a sane range.
export function setProjectPayout(accessId, { amount, status }) {
  const sets = [], vals = [];
  if (amount !== undefined) { sets.push("payout_amount=?"); vals.push(Math.max(0, Math.min(1_000_000, Number(amount) || 0))); }
  if (status !== undefined) { sets.push("payout_status=?"); vals.push(["pending", "approved", "paid"].includes(status) ? status : "pending"); }
  if (!sets.length) return getJobByAccessId(accessId);
  vals.push(String(accessId));
  db.prepare(`UPDATE projects SET ${sets.join(",")} WHERE access_id=? COLLATE NOCASE`).run(...vals);
  return getJobByAccessId(accessId);
}
// Stamp the project complete (job closed & handed off). Idempotent — keeps the first stamp.
export function markProjectCompleted(accessId, date) {
  // An explicit YYYY-MM-DD sets that completion date; otherwise keep any existing stamp or use now.
  const d = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) + " 00:00:00" : null;
  if (d) db.prepare("UPDATE projects SET completed_at = ? WHERE access_id = ? COLLATE NOCASE").run(d, String(accessId));
  else db.prepare("UPDATE projects SET completed_at = COALESCE(completed_at, datetime('now','localtime')) WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
  return getJobByAccessId(accessId);
}
// Stamp the one-time review-request email (fix #1). Idempotent — keeps the first stamp, so the
// "leave us a review" email is sent at most once per project.
export function markReviewRequested(accessId) {
  db.prepare("UPDATE projects SET review_requested_at = COALESCE(review_requested_at, datetime('now','localtime')) WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
}
// Warranty term in months — 6 / 12 / 24 (default 6). Anything else falls back to 6.
export function setWarrantyMonths(accessId, months) {
  const m = [6, 12, 24].includes(+months) ? +months : 6;
  db.prepare("UPDATE projects SET warranty_months = ? WHERE access_id = ? COLLATE NOCASE").run(m, String(accessId));
  return getJobByAccessId(accessId);
}
// Store the system QR (the verified branded-card data URL / payload) uploaded at install.
export function setSystemQr(accessId, data) {
  db.prepare("UPDATE projects SET system_qr = ? WHERE access_id = ? COLLATE NOCASE").run(data ? String(data) : null, String(accessId));
  return getJobByAccessId(accessId);
}
// ---- Section O: ADMIN manual stage/status override for a legacy project ------------------------
// The escape hatch the migration deliberately needs. The one-time migration recomputes stage from
// evidence and REFUSES to guess when the evidence is missing or contradictory (a drifted signature,
// a finished job with no completion stamp); those projects are reported for a human, and this is how
// the human answers. Admin only — the capability check lives in the server action
// (`legacy.override` in lib/roles.js), never in a component.
//
// It writes only what an admin explicitly chose: the stage, and optionally the completion stamp.
// Both are audited twice over — `updateStage` records a stage_transitions row, and the override
// itself is appended to the project event log with who, what and why — so a hand-set stage is never
// indistinguishable from one the lifecycle earned. Reversible: pass a different stage, or
// completed=false to clear the stamp.
//
// `completedAt` is REQUIRED to mark a legacy job complete, and it is validated. Calling
// markProjectCompleted() with no date takes its `COALESCE(completed_at, datetime('now'))` branch —
// i.e. it stamps TODAY, and since the warranty is completed_at + warranty_months, a job finished
// months ago would ship a warranty starting on the day someone clicked the button. The migration
// refuses to invent that date; so does this. When the caller has none, `completionEvidenceDate()`
// supplies the newest DATED evidence on the row (never "now"), and if there is none we refuse and
// say so, because at that point the only honest answer comes from a human who knows the job.
export function setLegacyStageOverride(accessId, { stage, completed = null, completedAt = null, reason = null, by = null } = {}) {
  const p = getJobByAccessId(accessId);
  if (!p) return { ok: false, error: "Project not found." };
  const allowed = new Set(stagesForType(p.project_type).map((s) => s.key));
  if (!MASTER_ORDER.includes(stage) || !allowed.has(stage)) return { ok: false, error: "That stage does not apply to this project." };

  // Resolve (and validate) the completion date BEFORE touching anything, so a bad date changes nothing.
  let stampDate = null;
  if (completed === true && !p.completed_at) {
    stampDate = completedAt || completionEvidenceDate(accessId).date;
    if (!stampDate) return { ok: false, error: "Marking this complete needs a completion date — the project carries no dated evidence from before today, so it cannot be derived. Enter the date the job finished." };
    if (!isStampableCompletionDate(stampDate)) return { ok: false, error: `"${String(stampDate).slice(0, 40)}" is not a real YYYY-MM-DD date. The completion date starts the warranty, so it is never guessed.` };
  }

  const from = p.stage;
  if (from !== stage) updateStage(accessId, stage, by || "admin override");
  let stampChanged = null;
  if (stampDate) { markProjectCompleted(accessId, stampDate); stampChanged = "set"; }
  if (completed === false && p.completed_at) { reopenProjectCompletion(accessId); stampChanged = "cleared"; }

  if (from === stage && !stampChanged) return { ok: true, changed: false, stage, project: getJobByAccessId(accessId) };
  const bits = [
    from === stage ? null : `stage ${stageLabel(from)} → ${stageLabel(stage)}`,
    stampChanged === "set" ? `marked complete as of ${String(stampDate).slice(0, 10)}` : stampChanged === "cleared" ? "completion stamp cleared" : null,
  ].filter(Boolean);
  logProjectEvent(accessId, {
    kind: "override",
    label: `Admin override (legacy project): ${bits.join(" · ")}${reason ? ` — ${String(reason).slice(0, 160)}` : ""}`,
    actor: by || "admin",
  });
  return { ok: true, changed: true, stage, stampChanged, completedAt: stampDate, project: getJobByAccessId(accessId) };
}

// The newest DATED evidence of when a job actually finished, for the completion stamp. Never "now".
// Order of trust: an existing stamp · the latest human-recorded entry into `completion` (a transition
// written by a backfill/seed/migration pass records when a SCRIPT ran, not when the work finished, so
// those authors are excluded by name) · the last confirmed payment. Shared by the migration script and
// the admin override so both derive the warranty start the same way. Read-only.
//
// TODAY IS NEVER EVIDENCE. A stage move to Completion stamps a transition with today's timestamp, so
// an admin who moves the stage and then marks the job complete would otherwise "derive" today's date
// from the row they just created — the exact fallback this whole path exists to prevent. Candidates
// dated today are skipped; an admin who means today must type it, which is a decision, not a default.
// (An existing `completed_at` is returned regardless: it is the stamp itself, not evidence for a new one.)
export function completionEvidenceDate(accessId) {
  const id = String(accessId);
  const today = new Date().toLocaleDateString("en-CA");   // YYYY-MM-DD in the server's pinned zone
  const past = (v) => (v && String(v).slice(0, 10) !== today ? v : null);
  const p = db.prepare("SELECT completed_at FROM projects WHERE access_id = ? COLLATE NOCASE").get(id);
  if (p?.completed_at) return { date: p.completed_at, source: "projects.completed_at" };
  const t = db.prepare(`
    SELECT entered_at FROM stage_transitions
     WHERE project_access_id = ? AND stage = 'completion'
       AND LOWER(COALESCE(by_name, '')) NOT IN ('backfill', 'seed', 'seed-demo', 'migration', 'legacy migration', 'system')
       AND DATE(entered_at) <> DATE('now', 'localtime')
     ORDER BY id DESC LIMIT 1`).get(id);
  if (past(t?.entered_at)) return { date: t.entered_at, source: "stage_transitions (human-recorded entry into Completion)" };
  const pay = db.prepare(`
    SELECT COALESCE(paid_at, created_at) AS d FROM project_payments
     WHERE project_access_id = ? AND status = 'confirmed' AND COALESCE(paid_at, created_at) IS NOT NULL
       AND DATE(COALESCE(paid_at, created_at)) <> DATE('now', 'localtime')
     ORDER BY d DESC LIMIT 1`).get(id);
  if (past(pay?.d)) return { date: pay.d, source: "the last confirmed payment" };
  return { date: null, source: null };
}

// Re-open a completed project (clears the completion stamp) — admin correction path.
export function reopenProjectCompletion(accessId) {
  db.prepare("UPDATE projects SET completed_at = NULL WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
  return getJobByAccessId(accessId);
}
export function getCommissionsByRep(repName) {
  return db.prepare("SELECT access_id, customer, value, commission_rate, commission_status, sales_rep, stage FROM projects WHERE sales_rep=? COLLATE NOCASE ORDER BY id DESC").all(repName).map(r => ({ ...r }));
}

export function setProjectAttention(accessId, needsAttention, note) {
  db.prepare("UPDATE projects SET needs_attention = ?, attention_note = ? WHERE access_id = ? COLLATE NOCASE")
    .run(needsAttention ? 1 : 0, note ? String(note).trim() : null, String(accessId));
}

// ── Canonical project closure (ONE closed state — manual, auto-unsigned, or declined) ──────────────
// Closing never deletes anything: it stamps lost_at (= closedAt) + the audit fields and logs an event.
// The project stays searchable and reopenable; the finance resolver reads lost_at as "closed".
export function closeProject(accessId, { reason = "", kind = "manual", byName = "System" } = {}) {
  const j = getJobByAccessId(accessId);
  const prevStage = j?.stage || null;
  db.prepare("UPDATE projects SET lost_at = datetime('now','localtime'), lost_reason = ?, lost_by = ?, lost_kind = ?, lost_prev_stage = COALESCE(lost_prev_stage, ?) WHERE access_id = ? COLLATE NOCASE")
    .run(String(reason || ""), String(byName || "System"), String(kind || "manual"), prevStage, String(accessId));
  const kindLabel = kind === "unsigned" ? "Unsigned 30 days" : kind === "declined" ? "Declined" : (reason || "Manual");
  try { logProjectEvent(accessId, { kind: "closure", label: `Closed — ${kindLabel}`, actor: byName }); } catch { /* best-effort */ }
  return getJobByAccessId(accessId);
}
// Reopen a closed project — clears the closed stamp, records who/when, and (for an approved-but-unsigned
// deal) starts a FRESH 30-day signature window from the reopen so the stale original deadline can't
// immediately re-close it. Also closes any open "Reopen request" tickets. Prior close history is preserved
// in the activity log (we never erase the close event).
export function reopenProject(accessId, byName = "System") {
  db.prepare("UPDATE projects SET lost_at = NULL, lost_reason = NULL, lost_kind = NULL, lost_prev_stage = NULL, reopened_at = datetime('now','localtime'), reopened_by = ? WHERE access_id = ? COLLATE NOCASE")
    .run(String(byName || "System"), String(accessId));
  db.prepare(`UPDATE tickets SET status = 'closed', closed_at = datetime('now'), close_reason = 'withdrawn', updated_at = datetime('now')
               WHERE access_id = ? COLLATE NOCASE AND status NOT IN ${TICKET_DONE_SQL} AND subject LIKE 'Reopen request%'`).run(String(accessId));
  const pr = getActiveProposal(accessId);
  if (pr && pr.status === "accepted" && !pr.signed_name) {
    const deadline = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19).replace("T", " ");
    db.prepare("UPDATE proposals SET signature_deadline = ? WHERE id = ?").run(deadline, pr.id);
  }
  try { logProjectEvent(accessId, { kind: "closure", label: "Reopened", actor: byName }); } catch { /* best-effort */ }
  return getJobByAccessId(accessId);
}
// Back-compat wrappers — existing "mark lost" / "reactivate" callers route through the one closure path
// (so they get the audit fields + activity events too).
export function markProjectLost(accessId, reason, byName = "Office") {
  return closeProject(accessId, { reason, kind: "manual", byName });
}
export function reactivateProject(accessId, byName = "Office") {
  return reopenProject(accessId, byName);
}
// Daily sweep: auto-close APPROVED + UNSIGNED + still-open projects whose 30-day signature deadline has
// passed ("Closed — Unsigned"). Idempotent by construction — the query only matches OPEN deals (lost_at
// NULL), so a closed one is never re-closed and no duplicate event is written. Signed/deposit projects
// are excluded (they never auto-close). Runs from instrumentation.js; never relies on a page load.
export function autoCloseExpiredUnsigned() {
  const nowIso = new Date().toISOString().slice(0, 19).replace("T", " ");
  const rows = db.prepare(
    `SELECT p.access_id
       FROM projects p
       JOIN proposals pr
         ON pr.project_access_id = p.access_id
        AND pr.id = (SELECT x.id FROM proposals x
                      WHERE x.project_access_id = p.access_id AND x.status != 'superseded'
                      ORDER BY x.version DESC, x.id DESC LIMIT 1)
      WHERE p.sandbox_of IS NULL
        AND p.lost_at IS NULL
        AND p.completed_at IS NULL
        AND pr.status = 'accepted'
        AND (pr.signed_name IS NULL OR pr.signed_name = '')
        AND pr.signature_deadline IS NOT NULL
        AND pr.signature_deadline <= ?`
  ).all(nowIso);
  let closed = 0;
  for (const r of rows) {
    try { closeProject(r.access_id, { reason: "Unsigned 30 days", kind: "unsigned", byName: "System" }); closed++; } catch { /* keep going */ }
  }
  return { scanned: rows.length, closed };
}

// First-login: the customer confirmed their contact details. Stamps the time (once) so the
// welcome modal never shows again for this project. Idempotent — a second call is a no-op.
export function markInfoConfirmed(accessId) {
  db.prepare("UPDATE projects SET info_confirmed_at = COALESCE(info_confirmed_at, datetime('now','localtime')) WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
  return getJobByAccessId(accessId);
}

// Resolve a signed-in actor to a human display NAME for stamping (recorded_by, created_by_name…).
// Session tokens carry { id, email, role } but no name, and PIN tokens carry only role — so look the
// user up by id/email. Never surface a raw email in the UI: fall back to the email's local part
// (title-cased), then the role. Keep this the single source so payments and proposals stamp alike.
export function actorName(tok) {
  if (!tok) return "Staff";
  if (tok.name) return String(tok.name);
  const u = (tok.id != null && getUserById(tok.id)) || (tok.email && getUserByEmail(tok.email)) || null;
  if (u?.name) return u.name;
  if (tok.email) {
    const local = String(tok.email).split("@")[0].replace(/[._-]+/g, " ").trim();
    if (local) return local.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  const role = String(tok.role || "").trim();
  return role ? role.charAt(0).toUpperCase() + role.slice(1) : "Staff";
}

// Stamp the first-time guided tour as seen (once) so it never auto-opens again.
export function markTourSeen(accessId) {
  db.prepare("UPDATE projects SET tour_seen_at = COALESCE(tour_seen_at, datetime('now','localtime')) WHERE access_id = ? COLLATE NOCASE").run(String(accessId));
  return getJobByAccessId(accessId);
}

// Record that a customer-facing "published" pop-up (survey / mockup / proposal vN) has been shown,
// so it never re-pops. Stored as a JSON array of keys on the project. Idempotent + append-only.
export function markAnnouncementSeen(accessId, key) {
  const k = String(key || "").slice(0, 60);
  if (!k) return getJobByAccessId(accessId);
  const proj = getJobByAccessId(accessId);
  let seen = [];
  try { seen = JSON.parse(proj?.announced_seen || "[]"); } catch { seen = []; }
  if (!Array.isArray(seen)) seen = [];
  if (!seen.includes(k)) {
    seen.push(k);
    db.prepare("UPDATE projects SET announced_seen = ? WHERE access_id = ? COLLATE NOCASE").run(JSON.stringify(seen), String(accessId));
  }
  return getJobByAccessId(accessId);
}

export function setProjectCustomerPin(accessId, pin) {
  db.prepare("UPDATE projects SET customer_pin = ? WHERE access_id = ? COLLATE NOCASE").run(String(pin), String(accessId));
}

// Admin override: hand-set a PIN and flag it custom so the last-4-phone normalizer leaves it alone.
export function setCustomerPinCustom(accessId, pin) {
  db.prepare("UPDATE projects SET customer_pin = ?, pin_custom = 1 WHERE access_id = ? COLLATE NOCASE")
    .run(String(pin), String(accessId));
  return getJobByAccessId(accessId);
}

// Revert to the default rule: clear the custom flag and re-derive the PIN from the phone (if any).
export function resetCustomerPinToPhone(accessId) {
  const p = getJobByAccessId(accessId);
  const pin = phonePin(p?.contact_phone);
  db.prepare("UPDATE projects SET customer_pin = COALESCE(?, customer_pin), pin_custom = 0 WHERE access_id = ? COLLATE NOCASE")
    .run(pin, String(accessId));
  return getJobByAccessId(accessId);
}

export function updateProjectContact(accessId, fields) {
  const COLS = ["company_name","contact_name","contact_phone","contact_email","address","contact_message"];
  const keys = COLS.filter(k => k in fields);
  if (!keys.length) return;
  db.prepare(`UPDATE projects SET ${keys.map(k=>`${k}=?`).join(",")} WHERE access_id=?`)
    .run(...keys.map(k => fields[k]||null), accessId);
  // Owner rule: keep the customer PIN locked to the last 4 of the phone. When the phone changes
  // to a usable number, the PIN follows it — UNLESS an admin set a custom PIN (pin_custom=1).
  if ("contact_phone" in fields) {
    const pin = phonePin(fields.contact_phone);
    const row = db.prepare("SELECT pin_custom FROM projects WHERE access_id=?").get(accessId);
    if (pin && !row?.pin_custom) db.prepare("UPDATE projects SET customer_pin=? WHERE access_id=?").run(pin, accessId);
    // Office filled in the phone → the field-created "missing details" flag clears itself.
    if (pin) db.prepare("UPDATE projects SET needs_details=0 WHERE access_id=?").run(accessId);
  }
}

// ---- Inventory ----
const decorateInv = (r) => ({
  ...r,
  total_value:  (r.quantity || 0) * (r.unit_cost || 0),
  qty_for_project: r.qty_for_project || 0,
  qty_used:        r.qty_used        || 0,
});

export function getInventory() {
  return db.prepare(`
    SELECT i.*, p.customer AS project_customer,
           (SELECT COUNT(*) FROM inventory_units u WHERE u.item_id = i.id) AS serial_count,
           (SELECT GROUP_CONCAT(u.serial, ' ') FROM inventory_units u WHERE u.item_id = i.id AND u.serial IS NOT NULL) AS serials_blob,
           (SELECT MAX(at) FROM inventory_events e WHERE e.item_id = i.id) AS last_activity
    FROM inventory i
    LEFT JOIN projects p ON p.access_id = i.project_access_id COLLATE NOCASE
    ORDER BY i.category, i.name
  `).all().map(decorateInv);
}

export function getInventoryStats() {
  const rows = db.prepare("SELECT quantity, unit_cost, project_access_id FROM inventory").all();
  let units = 0, inStock = 0, deployed = 0, value = 0;
  for (const r of rows) {
    const q = r.quantity || 0;
    units += q;
    value += q * (r.unit_cost || 0);
    if (r.project_access_id) deployed += q; else inStock += q;
  }
  return { units, inStock, deployed, value, skus: rows.length };
}

// Append to the permanent movement log. Never pruned — this is the "forever" history.
function logInvEvent({ item_id, unit_id = null, type, qty = 1, serial = null, project_access_id = null, actor = {}, note = null }) {
  db.prepare(`INSERT INTO inventory_events (item_id, unit_id, type, qty, serial, project_access_id, actor_id, actor_name, note)
              VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(Number(item_id), unit_id, String(type), Number(qty) || 0, serial, project_access_id,
         actor?.id || null, actor?.name || actor?.email || null, note);
}

export function addInventoryItem({ name, category, sku, quantity, unit_cost, location, project_access_id }, actor = {}) {
  const qty = Number(quantity) || 0;
  const info = db.prepare(
    "INSERT INTO inventory (name, category, sku, quantity, unit_cost, location, project_access_id) VALUES (?,?,?,?,?,?,?)"
  ).run(
    String(name || "").trim() || "Item",
    category ? String(category).trim() : null,
    sku ? String(sku).trim() : null,
    qty,
    Number(unit_cost) || 0,
    location ? String(location).trim() : null,
    project_access_id ? String(project_access_id).trim() : null
  );
  const id = Number(info.lastInsertRowid);
  logInvEvent({ item_id: id, type: "created", qty, actor, note: qty ? `Added with ${qty} on hand` : null });
  return id;
}

// Scan a batch of serial/QR codes into an item: one unit per non-blank line. Duplicates
// (already on this item, or repeated in the same batch) are skipped. Stock qty grows by
// the number actually added, and every unit gets a permanent "received" event.
export function batchReceiveSerials(itemId, serials, opts = {}, actor = {}) {
  const id = Number(itemId);
  const item = db.prepare("SELECT * FROM inventory WHERE id = ?").get(id);
  if (!item) return { error: "Item not found." };
  const sku      = opts.sku      != null && String(opts.sku).trim()      ? String(opts.sku).trim()      : null;
  const tracking = opts.tracking != null && String(opts.tracking).trim() ? String(opts.tracking).trim() : null;
  const existing = new Set(
    db.prepare("SELECT serial FROM inventory_units WHERE item_id = ? AND serial IS NOT NULL").all(id)
      .map((r) => String(r.serial).toLowerCase())
  );
  const clean = [];
  const seen = new Set();
  let raw = 0;
  for (const s0 of (serials || [])) {
    const s = String(s0 || "").trim();
    if (!s) continue;
    raw++;
    const key = s.toLowerCase();
    if (existing.has(key) || seen.has(key)) continue;
    seen.add(key);
    clean.push(s);
  }
  const insUnit = db.prepare("INSERT INTO inventory_units (item_id, serial, sku, tracking, status) VALUES (?,?,?,?, 'in_stock')");
  for (const s of clean) {
    const u = insUnit.run(id, s, sku, tracking);
    logInvEvent({ item_id: id, unit_id: Number(u.lastInsertRowid), type: "received", qty: 1, serial: s,
                  actor, note: tracking ? `Tracking ${tracking}` : null });
  }
  if (clean.length) db.prepare("UPDATE inventory SET quantity = quantity + ? WHERE id = ?").run(clean.length, id);
  if (sku && !item.sku) db.prepare("UPDATE inventory SET sku = ? WHERE id = ?").run(sku, id);
  return { ok: true, added: clean.length, skipped: raw - clean.length };
}

// Full, date-filterable history for one item — unit list + event timeline + roll-ups.
export function getItemHistory(itemId, since = null) {
  const id = Number(itemId);
  const item = db.prepare(`
    SELECT i.*, p.customer AS project_customer
    FROM inventory i LEFT JOIN projects p ON p.access_id = i.project_access_id COLLATE NOCASE
    WHERE i.id = ?`).get(id);
  if (!item) return null;
  const args = [id];
  let where = "WHERE item_id = ?";
  if (since) { where += " AND at >= ?"; args.push(String(since)); }
  // node:sqlite rows have a null prototype — spread into plain objects so they can cross
  // the server→client boundary (React refuses to serialize null-prototype objects).
  const events = db.prepare(`
    SELECT e.*, p.customer AS project_customer
    FROM inventory_events e LEFT JOIN projects p ON p.access_id = e.project_access_id COLLATE NOCASE
    ${where} ORDER BY e.at DESC, e.id DESC`).all(...args).map((r) => ({ ...r }));
  const units = db.prepare(`
    SELECT u.*, p.customer AS project_customer
    FROM inventory_units u LEFT JOIN projects p ON p.access_id = u.project_access_id COLLATE NOCASE
    WHERE u.item_id = ? ORDER BY u.received_at DESC, u.id DESC`).all(id).map((r) => ({ ...r }));
  const received  = db.prepare("SELECT COALESCE(SUM(qty),0) AS n FROM inventory_events WHERE item_id = ? AND type='received'").get(id).n;
  const installed = db.prepare("SELECT COUNT(*) AS n FROM inventory_units WHERE item_id = ? AND status='installed'").get(id).n;
  return { item: decorateInv(item), events, units, totals: { received, installed, serials: units.length, used: item.qty_used || 0 } };
}

export function assignInventory(id, projectAccessId, qtyForProject, actor = {}) {
  const pid = projectAccessId ? String(projectAccessId).trim() : null;
  const qty = pid ? (Number(qtyForProject) || 0) : 0;
  db.prepare("UPDATE inventory SET project_access_id = ?, qty_for_project = ? WHERE id = ?")
    .run(pid, qty, Number(id));
  logInvEvent({ item_id: Number(id), type: pid ? "assigned" : "unassigned", qty, project_access_id: pid, actor });
}

export function updateQtyForProject(id, qty) {
  db.prepare("UPDATE inventory SET qty_for_project = ? WHERE id = ?").run(Math.max(0, Number(qty) || 0), Number(id));
}

export function markInventoryUsed(id, qtyUsed, actor = {}) {
  const prev = db.prepare("SELECT qty_used, project_access_id FROM inventory WHERE id = ?").get(Number(id));
  const next = Math.max(0, Number(qtyUsed) || 0);
  db.prepare("UPDATE inventory SET qty_used = ? WHERE id = ?").run(next, Number(id));
  const delta = next - (prev?.qty_used || 0);
  if (delta !== 0) {
    logInvEvent({ item_id: Number(id), type: "installed", qty: delta, project_access_id: prev?.project_access_id || null,
                  actor, note: `Installed count → ${next}` });
  }
}

export function getProjectInventoryShortages() {
  const rows = db.prepare(`
    SELECT i.project_access_id, p.customer,
           COUNT(*) AS item_count,
           SUM(CASE WHEN i.qty_for_project > i.quantity THEN 1 ELSE 0 END) AS over_allocated,
           SUM(CASE WHEN i.qty_for_project > 0 AND i.qty_used < i.qty_for_project THEN 1 ELSE 0 END) AS pending_install
    FROM inventory i
    JOIN projects p ON p.access_id = i.project_access_id COLLATE NOCASE
    WHERE i.project_access_id IS NOT NULL
    GROUP BY i.project_access_id
  `).all();
  return rows;
}

export function deleteInventoryItem(id) {
  db.prepare("DELETE FROM inventory WHERE id = ?").run(Number(id));
}

// ---- Tickets ----
const decorateTicket = (t) => ({ ...t, audienceList: (t.audience || "").split(",").map((s) => s.trim()).filter(Boolean) });

export function getTickets() {
  return db.prepare(`
    SELECT t.*, p.customer AS project_customer,
           (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS message_count
    FROM tickets t
    LEFT JOIN projects p ON p.access_id = t.access_id COLLATE NOCASE
    ORDER BY (t.status IN ('solved','closed','resolved')) ASC, t.updated_at DESC, t.id DESC
  `).all().map(decorateTicket);
}

// True when this project already has an open/unresolved "Reopen request" ticket — so a customer
// tapping Reopen twice doesn't stack duplicates.
export function hasOpenReopenTicket(accessId) {
  const row = db.prepare(
    `SELECT 1 FROM tickets WHERE access_id = ? COLLATE NOCASE AND status NOT IN ${TICKET_DONE_SQL} AND subject LIKE 'Reopen request%' LIMIT 1`
  ).get(String(accessId));
  return !!row;
}

export function getTicketById(id) {
  const t = db.prepare(`
    SELECT t.*, p.customer AS project_customer, p.contact_email AS project_email,
           sc.svc_id AS svc_id, sc.stage AS svc_stage
    FROM tickets t
    LEFT JOIN projects p ON p.access_id = t.access_id COLLATE NOCASE
    LEFT JOIN service_calls sc ON sc.id = t.service_call_id
    WHERE t.id = ?
  `).get(Number(id));
  if (!t) return null;
  if (t.svc_stage) t.svc_stage_label = svcStatusLabel(t.svc_stage);
  // Files ride on the message they arrived with, which is deliberate: `sanitizeTicket` drops internal
  // messages, so an attachment on an internal note is stripped by the SAME rule, with no second one
  // to remember (docs/ticketing.md §7, §8).
  const files = getTicketAttachments(id);
  const messages = db.prepare("SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id ASC").all(Number(id))
    .map((r) => ({ ...r, files: files.filter((f) => Number(f.message_id) === Number(r.id)) }));
  return { ...decorateTicket(t), messages };
}

export function createTicket({ access_id, subject, status, priority, opened_by_id, opened_by_name, opened_by_role, assignee_id, assignee_name, audience, body }) {
  // Staff- and system-opened tickets land in `open`: somebody on this side already knows about it.
  // A customer-opened ticket passes "new" — nobody has answered it yet (docs/ticketing.md §4).
  const info = db.prepare(`
    INSERT INTO tickets (access_id, subject, status, priority, opened_by_id, opened_by_name, opened_by_role, assignee_id, assignee_name, audience)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(
    access_id || null, String(subject || "").trim() || "Ticket", ticketStatusKey(status || "open"), priority || "medium",
    opened_by_id || null, opened_by_name || null, opened_by_role || null,
    assignee_id || null, assignee_name || null,
    audience || "admin,manager,tech,customer"
  );
  const id = Number(info.lastInsertRowid);
  db.prepare("UPDATE tickets SET ticket_no = ? WHERE id = ?").run(makeTicketNo(id), id);
  // The opening body is the request itself, not a reply to it: `opening` keeps it off the ladder
  // and out of first_reply_at.
  if (body && String(body).trim()) addTicketMessage(id, { author_id: opened_by_id, author_name: opened_by_name, author_role: opened_by_role, body, opening: true });
  return id;
}

// A customer's own request, from the portal or the public form (docs/ticketing.md §2, §9). It opens
// in `new` — nobody on this side has answered it yet — and the requester is recorded ON THE TICKET,
// because a public requester may have no users row and may never get one.
//
// A project reference is honoured ONLY when the requester proves they own it: the email or phone
// they gave has to match the project's contact. Without that check anyone who knew a project id
// could staple a stranger's job to their request. An unproven reference is dropped, not rejected —
// the office can link it by hand, and the request still gets through.
export function createCustomerTicket({ name, email, phone, category, subject, message, project, source = "public", user = null }) {
  const digits = (v) => String(v || "").replace(/\D/g, "");
  let job = project ? getJobByAccessId(project) : null;
  if (job) {
    const phoneOwns = digits(phone).length >= 7 && digits(phone) === digits(job.contact_phone);
    const emailOwns = email && job.contact_email && String(email).toLowerCase() === String(job.contact_email).trim().toLowerCase();
    if (!phoneOwns && !emailOwns) job = null;
  }
  const account = user?.id ? getUserById(user.id) : findCustomerByIdentity(email, phone);
  const id = createTicket({
    access_id: job?.access_id || null,
    subject, status: "new", priority: "medium",
    opened_by_id: account?.role === "customer" ? account.id : null,
    opened_by_name: name || account?.name || null,
    opened_by_role: "customer",
    audience: "admin,manager,sales,tech,customer",
    body: message,
  });
  db.prepare("UPDATE tickets SET category = ?, source = ?, requester_name = ?, requester_email = ?, requester_phone = ? WHERE id = ?")
    .run(category || "other", source, name || null, email || null, phone || null, id);
  return getTicketById(id);
}

// A customer's own tickets — matched the way service calls are (intake often captures phone only),
// plus anything opened under their account. Closed ones come back too: a customer looking for "that
// thing I reported" is usually looking for a finished one.
// An INTERNAL ticket is not one of them, however well the identity matches: audience is checked
// FIRST, because identity is what the office cannot change and audience is what it deliberately
// did. This one function is every customer-side read of a ticket — the list, the thread, the
// project page, the upload target and the file gate all resolve ownership through it — so the
// promise is kept in one place instead of five.
export function getTicketsForCustomer({ userId = null, email = null, phone = null } = {}) {
  const d = String(phone || "").replace(/\D/g, "");
  const e = String(email || "").trim().toLowerCase();
  return db.prepare("SELECT * FROM tickets ORDER BY id DESC").all().filter((t) => {
    if (!ticketFacesCustomer(t)) return false;
    if (userId && Number(t.opened_by_id) === Number(userId)) return true;
    if (e && t.requester_email && String(t.requester_email).toLowerCase() === e) return true;
    return d.length >= 7 && String(t.requester_phone || "").replace(/\D/g, "") === d;
  }).map(decorateTicket);
}

// ===========================================================================
// Service calls (TRACE) — Phase 1 data layer
// ===========================================================================

// The status ladder for a service call — the ONE canonical model (lib/svc-status.js), distinct from
// the project lifecycle. `stage` stays the column name; keys are the canonical ones.
export const SVC_STAGES = SVC_STATUSES;
export function svcStageLabel(key) { return svcStatusLabel(key); }

// SVC id from a counter — same base36 scheme as project ids, distinct prefix so it never reads as
// a project. e.g. counter 1 -> "SVC0001", 42 -> "SVC0016".
export function makeSvcId(counter) {
  return `SVC${Number(counter).toString(36).toUpperCase().padStart(4, "0")}`;
}

function decorateSvc(r) {
  if (!r) return null;
  return { ...r, stage_label: svcStageLabel(r.stage) };
}

// Append a line to the call's timeline. Everything the record is built from flows through here, so
// the PDF timeline is just this table in order.
export function logServiceCallEvent(svcId, { kind, detail = null, actor_role = null, actor_name = null }) {
  db.prepare(
    "INSERT INTO service_call_events (svc_id, kind, detail, actor_role, actor_name) VALUES (?,?,?,?,?)"
  ).run(String(svcId), String(kind), detail == null ? null : String(detail), actor_role, actor_name);
}

export function getServiceCallEvents(svcId) {
  return db.prepare(
    "SELECT id, at, kind, actor_role, actor_name, detail FROM service_call_events WHERE svc_id = ? ORDER BY id ASC"
  ).all(String(svcId));
}

// Create a service call from an intake. Assigns the SVC id from the row's own autoincrement id
// (guaranteed unique), sets the PIN to the last 4 of the contact phone (same rule as projects),
// links a ticket, and logs the opening event.
export function createServiceCall({ customer, contact_name, contact_email, contact_phone, address, project_access_id, issue, category, priority, call_type = null, customer_id = null, follow_up_of = null, ticket_id = null, actor_role, actor_name }) {
  // Canonical customer: the one passed in, else the linked project's, else whoever owns this email/phone.
  const proj = project_access_id ? getJobByAccessId(project_access_id) : null;
  const custId = customer_id || proj?.customer_id || findCustomerByIdentity(contact_email, contact_phone)?.id || null;
  const info = db.prepare(`
    INSERT INTO service_calls (customer, contact_name, contact_email, contact_phone, address, project_access_id, issue, category, priority, customer_pin, call_type, customer_id, follow_up_of)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    String(customer || contact_name || "").trim() || null,
    contact_name || null, contact_email || null, contact_phone || null,
    address || null, project_access_id || null,
    String(issue || "").trim() || null, category || "other", priority || "medium",
    phonePin(contact_phone), call_type || null, custId, follow_up_of || null
  );
  const id = Number(info.lastInsertRowid);
  const svcId = makeSvcId(id);
  db.prepare("UPDATE service_calls SET svc_id = ?, stage = 'draft' WHERE id = ?").run(svcId, id);

  // The conversation. A call opened at the door (/report-issue, the office) gets a companion ticket
  // so it flows through the ticket surfaces; a call CONVERTED from a ticket adopts that ticket
  // instead (docs/ticketing.md §2) — minting a second one would split one conversation in two, and
  // the customer would be holding a link to the half nobody reads.
  const ticketId = ticket_id ? Number(ticket_id) : createTicket({
    subject: `Service call — ${issue || category || "issue"}`,
    priority: priority || "medium",
    opened_by_name: actor_name || contact_name, opened_by_role: actor_role || "customer",
    audience: "admin,manager,tech,customer",
  });
  db.prepare("UPDATE service_calls SET ticket_id = ? WHERE id = ?").run(ticketId, id);

  logServiceCallEvent(svcId, { kind: "submitted", detail: issue || category || "Service call opened", actor_role: actor_role || "customer", actor_name: actor_name || contact_name });
  // Companion type-C project — the call's full gateway page. Never let a hiccup here kill the
  // intake (the call row already exists); the detail/tracker pages lazily repair a missing link.
  try { ensureSvcProject(svcId); } catch (e) { console.error("ensureSvcProject failed for", svcId, e); }
  return getServiceCall(svcId);
}

export function getServiceCall(svcId) {
  return decorateSvc(db.prepare("SELECT * FROM service_calls WHERE svc_id = ? COLLATE NOCASE").get(String(svcId || "").trim()));
}

// Forward-only automatic status move (never backwards, never out of a closed state), logged.
function svcAdvance(svcId, target, { actor_role = "system", actor_name = null } = {}) {
  const cur = getServiceCall(svcId);
  const next = cur && svcAutoAdvance(cur.stage, target);
  if (!next || next === cur.stage) return cur;
  db.prepare("UPDATE service_calls SET stage = ?, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE").run(next, String(svcId));
  logServiceCallEvent(svcId, { kind: "stage", detail: `${svcStatusLabel(cur.stage)} → ${svcStatusLabel(next)}`, actor_role, actor_name });
  const moved = getServiceCall(svcId);
  try { syncTicketFromServiceCall(moved); } catch (e) { console.error("[svc] ticket close sync failed:", e?.message || e); }
  return moved;
}

// ---- Structured diagnosis (lib/svc-model.js) ---------------------------------------------------
// Known devices for a call: the linked project's survey cameras (their own tags/names) + the recorder.
// A call with no linked system starts with an empty list; the tech adds devices by name.
export function getSvcDevices(call) {
  if (!call?.project_access_id) return [];
  const { cameras } = getSvcCameras(call.project_access_id);
  return devicesFromCameras(cameras);
}

// The survey plan for the visual device picker: floor backgrounds + camera markers, with the SAME
// device ids getSvcDevices produces (cam:<tag>) so tapping a marker toggles the exact finding device.
export function getSvcSurveyMap(call) {
  if (!call?.project_access_id) return { floors: [], markers: [] };
  const { cameras, floors } = getSvcCameras(call.project_access_id);
  const markers = cameras.map((c, i) => ({ id: `cam:${c.tag || i + 1}`, label: c.label, x: c.x, y: c.y, floor: c.floor || 0 }));
  // Plan background: getSvcCameras only keeps small inline images, so take the real bg (usually an
  // /api/media URL) straight from the survey blob, matched by floor index — the picker needs a plan.
  let bgByFloor = [];
  try { const sv = JSON.parse(getToolData(call.project_access_id, "survey")?.data || "null"); bgByFloor = (sv?.floors || []).map((f) => (typeof f?.B?.img === "string" ? f.B.img : (typeof f?.B?.imgSource === "string" ? f.B.imgSource : null))); } catch { bgByFloor = []; }
  return { floors: floors.map((f, i) => ({ name: f.name, bg: bgByFloor[i] || f.img || null })), markers };
}

export function getSvcDiagnosis(svcId) {
  const r = db.prepare("SELECT diagnosis, diagnosis_updated_at FROM service_calls WHERE svc_id = ? COLLATE NOCASE").get(String(svcId));
  if (!r) return null;
  let doc = null; try { doc = r.diagnosis ? JSON.parse(r.diagnosis) : null; } catch { doc = null; }
  return { doc: doc ? sanitizeDiagnosis(doc) : null, updatedAt: r.diagnosis_updated_at || null };
}

// Autosave target. Sanitized at the boundary; a signed report is frozen (void the signatures to edit).
export function saveSvcDiagnosis(svcId, input, { actor_role, actor_name } = {}) {
  const call = getServiceCall(svcId);
  if (!call) return { error: "Service call not found." };
  if (call.customer_signed_at || call.tech_signed_at) return { error: "Report is signed — unsign to edit." };
  const doc = sanitizeDiagnosis(input);
  const had = !!call.diagnosis;
  db.prepare("UPDATE service_calls SET diagnosis = ?, diagnosis_updated_at = datetime('now','localtime'), call_type = ?, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE")
    .run(JSON.stringify(doc), doc.callType || null, String(call.svc_id));
  if (!had) logServiceCallEvent(call.svc_id, { kind: "diagnostic", detail: "Diagnosis started", actor_role, actor_name });
  // Status follows the facts: a diagnosis in progress → Diagnosing; any finding with an outcome →
  // Findings Ready; a warranty visit with findings → Warranty. Forward-only.
  const ready = doc.findings.some((f) => f.outcome);
  if (doc.billing === "warranty" && ready) svcAdvance(call.svc_id, "warranty", { actor_role, actor_name });
  else svcAdvance(call.svc_id, ready ? "findings_ready" : "diagnosing", { actor_role, actor_name });
  return { ok: true, doc };
}

// What a signature binds to: the diagnosis document + the invoice lines as they are right now.
export function svcReportFingerprint(svcId) {
  const call = getServiceCall(svcId);
  if (!call) return null;
  const inv = getSvcInvoice(call.svc_id);
  const doc = getSvcDiagnosis(call.svc_id)?.doc || emptyDiagnosis();
  const { internalNotes, ...visible } = doc;   // internal notes are not part of what the customer signs
  const prop = getSvcLinkedProposal(call);
  return createHash("sha256").update(stableJson({ svc: call.svc_id, issue: call.issue, doc: visible, items: inv?.items || [], proposal: prop ? { id: prop.id, version: prop.version, fingerprint: prop.fingerprint } : null })).digest("hex").slice(0, 24);
}

// The proposal on the call's companion project (PROP-xxxx-vN) — pricing/acceptance stays there; the
// service call stays the diagnostic record. Returns the compact shape the document model renders.
export function getSvcLinkedProposal(call) {
  if (!call?.svc_project_id) return null;
  const p = getActiveProposal(call.svc_project_id);
  if (!p) return null;
  let payload = null; try { payload = JSON.parse(p.payload || "null"); } catch { payload = null; }
  if (!payload?.options?.length) return null;
  let accepted = null; try { accepted = p.accepted_options ? JSON.parse(p.accepted_options) : null; } catch { accepted = null; }
  const opt = (Array.isArray(accepted) && accepted.length ? payload.options.find((o) => accepted.includes(o.id)) : null) || payload.options[0];
  const t = optionTotals(opt, +p.tax_rate || 0, payload.discount, +p.deposit_pct || 0, payload.pcpCredit);
  return { id: p.id, version: p.version, number: `PROP-${String(p.id).padStart(4, "0")}-v${p.version || 1}`, status: p.status, total: t.grand, scope: proposalScopeLines(payload, accepted), fingerprint: proposalFingerprint(payload, p.tax_rate, p.deposit_pct), signed: !!p.signed_name };
}

// Sign the report as the technician or the customer. Both bind to the current fingerprint; if the
// record changes afterwards the signatures are stale and the UI says so (svcSignaturesCurrent).
export function signSvcReport(svcId, { who, name, actor_role, actor_name }) {
  const call = getServiceCall(svcId);
  if (!call) return { error: "Service call not found." };
  const n = String(name || "").trim();
  if (!n) return { error: "Name required." };
  const fp = svcReportFingerprint(call.svc_id);
  const col = who === "tech" ? "tech" : "customer";
  db.prepare(`UPDATE service_calls SET ${col}_signed_name = ?, ${col}_signed_at = datetime('now','localtime'), report_fingerprint = ?, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE`).run(n, fp, String(call.svc_id));
  logServiceCallEvent(call.svc_id, { kind: "resolved", detail: `Report signed by ${col === "tech" ? "technician" : "customer"} ${n}`, actor_role: actor_role || col, actor_name: actor_name || n });
  if (col === "customer") svcAdvance(call.svc_id, "approved", { actor_role: actor_role || "customer", actor_name: actor_name || n });
  return { ok: true, fingerprint: fp };
}
export function unsignSvcReport(svcId, { actor_role, actor_name } = {}) {
  const call = getServiceCall(svcId);
  if (!call) return { error: "Service call not found." };
  db.prepare("UPDATE service_calls SET tech_signed_name = NULL, tech_signed_at = NULL, customer_signed_name = NULL, customer_signed_at = NULL, report_fingerprint = NULL, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE").run(String(call.svc_id));
  logServiceCallEvent(call.svc_id, { kind: "note", detail: "Report signatures cleared for editing", actor_role, actor_name });
  return { ok: true };
}
export function svcSignaturesCurrent(call) {
  if (!call?.report_fingerprint) return false;
  return svcReportFingerprint(call.svc_id) === call.report_fingerprint;
}

// A follow-up visit: same customer, project, address and system — new call, linked back to this one.
export function createFollowUpServiceCall(svcId, { actor_role, actor_name } = {}) {
  const call = getServiceCall(svcId);
  if (!call) return { error: "Service call not found." };
  const doc = getSvcDiagnosis(call.svc_id)?.doc;
  const open = (doc?.findings || []).filter((f) => ["needs_repair", "needs_replace", "parts", "return"].includes(f.outcome));
  const issue = open.length ? `Follow-up to ${call.svc_id}: ${open.map((f) => f.recommendation || f.finding).filter(Boolean).join("; ") || call.issue}` : `Follow-up to ${call.svc_id}: ${call.issue || ""}`;
  const next = createServiceCall({
    customer: call.customer, contact_name: call.contact_name, contact_email: call.contact_email, contact_phone: call.contact_phone,
    address: call.address, project_access_id: call.project_access_id, issue: issue.slice(0, 500), category: call.category, priority: call.priority,
    call_type: call.call_type, customer_id: call.customer_id, follow_up_of: call.svc_id, actor_role, actor_name,
  });
  logServiceCallEvent(call.svc_id, { kind: "note", detail: `Follow-up ${next.svc_id} created`, actor_role, actor_name });
  svcAdvance(call.svc_id, "follow_up", { actor_role, actor_name });
  return { ok: true, call: next };
}

// Service-call history by the canonical customer id (falls back to contact identity for older rows).
export function listServiceCallsForCustomerId(customerId, { email, phone } = {}) {
  const byId = db.prepare("SELECT * FROM service_calls WHERE customer_id = ? ORDER BY id DESC").all(Number(customerId)).map(decorateSvc);
  if (!email && !phone) return byId;
  const seen = new Set(byId.map((c) => c.svc_id));
  return byId.concat(getServiceCallsForCustomer(email, phone).filter((c) => !seen.has(c.svc_id)));
}

// Every service call gets a COMPANION type-C project so it lives on the full project gateway —
// identical page skeleton to any other job (collapsible tool cards, customer/admin/tech views,
// survey, mockup, expenses, scheduling). The SVC row stays the source of truth for the call's
// own thread (diagnostics, rate-card invoice, event log); the project carries the job tooling.
// Idempotent: returns the existing link when the project is already there. Lazily invoked on
// page loads too, so calls created before this shipped get their project on first open.
export function ensureSvcProject(svcId) {
  const call = getServiceCall(svcId);
  if (!call) return null;
  if (call.svc_project_id) {
    const existing = getJobByAccessId(call.svc_project_id);
    if (existing) return existing;
  }
  // createLeadProject handles the customer-user upsert + unique id + PIN; retype the row to a
  // type-C "Service Requests" project and re-prefix the access id (A… → C…) to match the type.
  const { accessId } = createLeadProject(
    call.contact_name || call.customer, call.contact_email, call.contact_phone,
    call.address || "", "Security Cameras / CCTV", call.customer !== call.contact_name ? call.customer : null
  );
  let cId = "C" + accessId.slice(1);
  while (db.prepare("SELECT id FROM projects WHERE access_id = ?").get(cId)) {
    cId = "C" + accessId.slice(1, 3) + String(Math.floor(Math.random() * 99999)).toString(36).toUpperCase().padStart(4, "0");
  }
  db.prepare("UPDATE projects SET access_id = ?, project_type = 'C', category = 'service', issue = ? WHERE access_id = ?")
    .run(cId, call.issue || null, accessId);
  db.prepare("UPDATE service_calls SET svc_project_id = ?, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE").run(cId, String(call.svc_id));
  logServiceCallEvent(call.svc_id, { kind: "note", detail: `Project ${cId} opened for this call`, actor_role: "system", actor_name: null });

  // The call is on a system WE installed (linked at intake) → import the install's site survey
  // so the tech walks in with the floor plan and camera layout already on the call's project.
  if (call.project_access_id) {
    try {
      const src = getToolData(call.project_access_id, "survey");
      if (src?.data) {
        saveToolData(cId, "survey", src.data, "Imported from " + call.project_access_id);
        logServiceCallEvent(call.svc_id, { kind: "note", detail: `Site survey imported from ${call.project_access_id}`, actor_role: "system", actor_name: null });
      }
    } catch { /* survey blob unreadable — skip, never block call creation */ }
  }
  return getJobByAccessId(cId);
}

// Reverse lookup: the service call living on a companion type-C project (gateway integration).
// ============================ HIRING / ONBOARDING ============================
// An application is a mini-project: APP id, last-4-of-phone PIN, a stage bar the applicant
// watches, and an append-only event log. Same conventions as service calls throughout.

export const APP_STAGES = [
  { key: "applied",   label: "Applied" },
  { key: "reviewing", label: "In review" },
  { key: "interview", label: "Interview" },
  { key: "offer",     label: "Offer" },
  { key: "hired",     label: "Hired" },
  { key: "declined",  label: "Not moving forward" },
];
export const APP_POSITIONS = [
  { key: "tech",      label: "Technician" },
  { key: "installer", label: "Installer / helper" },
  { key: "sales",     label: "Sales" },
  { key: "office",    label: "Office / dispatch" },
  { key: "other",     label: "Something else" },
];
export function appStageLabel(key) { return APP_STAGES.find((s) => s.key === key)?.label || key; }
export function appPositionLabel(key) { return APP_POSITIONS.find((p) => p.key === key)?.label || key || "—"; }
export function makeAppId(counter) { return `APP${Number(counter).toString(36).toUpperCase().padStart(4, "0")}`; }

function decorateApp(r) {
  if (!r) return null;
  const h = resolveHiring(r);   // { status, portal, meta } — derives from legacy stage if columns are unset
  return { ...r, stage_label: appStageLabel(r.stage), position_label: appPositionLabel(r.position),
    onboarding: safeJson(r.onboarding, null), assessment: safeJson(r.assessment, null), steps: safeJson(r.steps, {}), training: safeJson(r.training, { modules: {}, tier: null, badges: [] }),
    portal: r.portal || h.portal, status: h.status, status_label: statusLabel(h.status), status_tone: h.meta?.tone || "neutral",
    source: r.source || null, source_label: applicationSourceLabel(r.source),
    disposition: r.disposition || "active" };
}

// Candidate acquisition source. Canonical keys + their display label; aliases (what a link tag or
// UTM might actually say) fold into a key, and an unknown tag is slugged + kept rather than lost.
export const APPLICATION_SOURCES = {
  website:  "Website",
  indeed:   "Indeed",
  sms:      "Text",
  referral: "Referral",
  social:   "Social",
  flyer:    "Flyer / QR",
  other:    "Other",
};
const SOURCE_ALIASES = {
  web: "website", site: "website", organic: "website", direct: "website",
  indeed: "indeed",
  text: "sms", sms: "sms", blast: "sms",
  referral: "referral", refer: "referral", friend: "referral",
  social: "social", facebook: "social", fb: "social", instagram: "social", ig: "social", tiktok: "social",
  flyer: "flyer", qr: "flyer", poster: "flyer",
  other: "other",
};
export function normalizeApplicationSource(raw) {
  const s = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (!s) return null;                                   // untagged link → unknown, not assumed
  return SOURCE_ALIASES[s] || s.slice(0, 24);
}
export function applicationSourceLabel(key) {
  if (!key) return null;
  return APPLICATION_SOURCES[key] || key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function logApplicationEvent(appId, { kind, detail, actor_role, actor_name } = {}) {
  db.prepare("INSERT INTO application_events (app_id, kind, actor_role, actor_name, detail) VALUES (?,?,?,?,?)")
    .run(String(appId), String(kind || "note"), actor_role || null, actor_name || null, String(detail || "").slice(0, 800) || null);
}
export function getApplicationEvents(appId) {
  return db.prepare("SELECT * FROM application_events WHERE app_id = ? COLLATE NOCASE ORDER BY id ASC").all(String(appId)).map((r) => ({ ...r }));
}
// Board helper: app_id → when it entered its current stage (latest transition/applied event), in ONE
// query so the hiring board can show days-in-stage without an N+1.
export function stageEnteredMap() {
  const rows = db.prepare("SELECT app_id, MAX(at) AS at FROM application_events WHERE kind IN ('stage','applied','declined') GROUP BY app_id COLLATE NOCASE").all();
  const m = {};
  for (const r of rows) if (r.app_id) m[String(r.app_id).toUpperCase()] = r.at;
  return m;
}

export function createApplication({ name, email, phone, address, position, experience, skills, has_license, has_vehicle, has_tools, availability, start_date, about, resume_name, resume_data, dob, source }) {
  const info = db.prepare(`
    INSERT INTO applications (name, email, phone, address, position, experience, skills, has_license, has_vehicle, has_tools, availability, start_date, about, applicant_pin, resume_name, resume_data, dob, source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    String(name || "").trim() || null, String(email || "").trim() || null, String(phone || "").trim() || null,
    String(address || "").trim() || null, position || "other",
    String(experience || "").slice(0, 60) || null, String(skills || "").slice(0, 600) || null,
    has_license ? 1 : 0, has_vehicle ? 1 : 0, has_tools ? 1 : 0,
    availability || null, String(start_date || "").slice(0, 20) || null,
    String(about || "").slice(0, 2000) || null,
    phonePin(phone),
    resume_name ? String(resume_name).slice(0, 200) : null,
    resume_data || null,
    String(dob || "").slice(0, 10) || null,
    normalizeApplicationSource(source)
  );
  const id = Number(info.lastInsertRowid);
  const appId = makeAppId(id);
  db.prepare("UPDATE applications SET app_id = ? WHERE id = ?").run(appId, id);
  logApplicationEvent(appId, { kind: "applied", detail: `Applied for ${appPositionLabel(position)}`, actor_role: "applicant", actor_name: name });
  return getApplication(appId);
}

export function getApplication(appId) {
  return decorateApp(db.prepare("SELECT * FROM applications WHERE app_id = ? COLLATE NOCASE").get(String(appId || "").trim()));
}

// For /apply gating: is this email already one of ours? Staff (existing employee → block the
// application) vs customer (a contact on a project or a customer-role account → let them apply but
// flag it for the office). Returns { kind: 'staff'|'customer', name, role? } or null.
export function lookupEmailOwner(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return null;
  const u = db.prepare("SELECT name, role FROM users WHERE LOWER(email) = ?").get(e);
  if (u) {
    if (["admin", "manager", "sales", "tech"].includes(u.role)) return { kind: "staff", name: u.name || null, role: u.role };
    return { kind: "customer", name: u.name || null };   // role='customer' account
  }
  const p = db.prepare("SELECT customer, contact_name FROM projects WHERE LOWER(contact_email) = ? ORDER BY id DESC LIMIT 1").get(e);
  if (p) return { kind: "customer", name: p.contact_name || p.customer || null };
  return null;
}

// SOFT duplicate detection for the review page: other (non-archived) applications that look like the
// same person — same phone (last 10 digits) or same name + DOB — even with a different email (the
// email path is a hard block at apply). Returns [{app_id, name, match}]; never merges anything.
export function findApplicationDuplicates(app) {
  if (!app?.app_id) return [];
  const selfId = String(app.app_id).toUpperCase();
  const phone10 = String(app.phone || "").replace(/\D/g, "").slice(-10);
  const nameNorm = String(app.name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const dob = String(app.dob || "").slice(0, 10);
  if (phone10.length < 10 && !(nameNorm && dob)) return [];
  const rows = db.prepare("SELECT app_id, name, phone, dob FROM applications WHERE COALESCE(archived,0) = 0").all();
  const out = [];
  for (const r of rows) {
    if (String(r.app_id).toUpperCase() === selfId) continue;
    const rPhone = String(r.phone || "").replace(/\D/g, "").slice(-10);
    const rName = String(r.name || "").trim().toLowerCase().replace(/\s+/g, " ");
    const rDob = String(r.dob || "").slice(0, 10);
    let match = null;
    if (phone10.length === 10 && rPhone === phone10) match = "phone";
    else if (nameNorm && dob && rName === nameNorm && rDob === dob) match = "name+dob";
    if (match) out.push({ app_id: r.app_id, name: r.name, match });
  }
  return out;
}

// Most recent application for an email — used to block duplicate applications from the same person.
export function findApplicationByEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return null;
  // Ignore voided applications — a re-apply after a void should create a fresh row, not recover one.
  return decorateApp(db.prepare("SELECT * FROM applications WHERE lower(trim(email)) = ? AND COALESCE(archived,0) = 0 ORDER BY id DESC LIMIT 1").get(e));
}

// Full APP id or its last 4 (unambiguous only) — mirrors resolveProjectRef/resolveServiceCallRef.
export function resolveApplicationRef(ref) {
  const raw = String(ref || "").trim();
  if (!raw) return null;
  const exact = getApplication(raw);
  if (exact) return exact;
  const code = raw.replace(/[^a-z0-9]/gi, "");
  if (code.length < 3 || code.length > 8) return null;
  const rows = db.prepare("SELECT * FROM applications WHERE app_id LIKE ? COLLATE NOCASE").all("%" + code);
  return rows.length === 1 ? decorateApp(rows[0]) : null;
}

export function listApplications({ stage, includeArchived = false } = {}) {
  // Voided (archived) applications are hidden from the board/roster by default; pass
  // includeArchived to see them (e.g. an admin "Archived" view).
  const where = [];
  if (stage) where.push("stage = ?");
  if (!includeArchived) where.push("COALESCE(archived,0) = 0");
  const sql = "SELECT * FROM applications" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC";
  return (stage ? db.prepare(sql).all(stage) : db.prepare(sql).all()).map(decorateApp);
}

// Void / restore an application. Non-destructive — the row and its events are kept for audit.
export function setApplicationArchived(appId, archived, { actor_role, actor_name } = {}) {
  const app = getApplication(appId);
  if (!app) return null;
  db.prepare("UPDATE applications SET archived = ?, archived_at = " + (archived ? "datetime('now','localtime')" : "NULL") + ", archived_by = ? WHERE app_id = ? COLLATE NOCASE")
    .run(archived ? 1 : 0, archived ? (actor_name || null) : null, app.app_id);
  logApplicationEvent(app.app_id, { kind: "note", detail: archived ? "Application voided (archived)" : "Application restored from archive", actor_role, actor_name });
  return getApplication(app.app_id);
}

// Set the candidate disposition (active | on_hold | withdrawn) — independent of the pipeline stage,
// which is preserved. Logs the change so the timeline shows who paused/withdrew the candidate and why.
export function setApplicationDisposition(appId, disposition, { actor_role, actor_name, reason } = {}) {
  if (!["active", "on_hold", "withdrawn"].includes(disposition)) return null;
  const cur = getApplication(appId);
  if (!cur) return null;
  const from = cur.disposition || "active";
  db.prepare("UPDATE applications SET disposition = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE").run(disposition, cur.app_id);
  const LBL = { active: "Active", on_hold: "On Hold", withdrawn: "Withdrawn" };
  logApplicationEvent(cur.app_id, { kind: "disposition", detail: `${LBL[from] || from} → ${LBL[disposition]}${reason ? ` — ${String(reason).slice(0, 200)}` : ""}`, actor_role, actor_name });
  return getApplication(cur.app_id);
}

// Assign / reassign the operational OWNER of a candidate (a recruiter). Logged so the timeline shows
// hand-offs. Separate from per-step reviewers (scorecard `by`).
export function setApplicationOwner(appId, { owner_id, owner_name }, { actor_role, actor_name } = {}) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const from = cur.owner_name || "Unassigned";
  const to = owner_name || "Unassigned";
  db.prepare("UPDATE applications SET owner_id = ?, owner_name = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(owner_id || null, owner_name || null, cur.app_id);
  if (from !== to) logApplicationEvent(cur.app_id, { kind: "owner", detail: `Owner ${from} → ${to}`, actor_role, actor_name });
  return getApplication(cur.app_id);
}

export function setApplicationStage(appId, stage, { actor_role, actor_name, reason } = {}) {
  if (!APP_STAGES.some((s) => s.key === stage)) return null;
  const cur = getApplication(appId);
  if (!cur) return null;
  const extra = stage === "hired" ? ", hired_at = datetime('now','localtime')"
              : stage === "declined" ? ", declined_at = datetime('now','localtime')" : "";
  db.prepare(`UPDATE applications SET stage = ?, decline_reason = COALESCE(?, decline_reason), updated_at = datetime('now','localtime')${extra} WHERE app_id = ? COLLATE NOCASE`)
    .run(stage, stage === "declined" ? (String(reason || "").slice(0, 400) || null) : null, String(appId));
  logApplicationEvent(cur.app_id, { kind: "stage", detail: `${appStageLabel(cur.stage)} → ${appStageLabel(stage)}`, actor_role, actor_name });
  return getApplication(appId);
}

// Set the fine-grained hiring status. Derives the portal, mirrors a coarse legacy `stage` so older
// screens stay correct, stamps hired_at/declined_at where relevant, and logs the transition.
export function setApplicationStatus(appId, status, { actor_role, actor_name, reason } = {}) {
  if (!HIRING_STATUSES.some((s) => s.key === status)) return null;
  const cur = getApplication(appId);
  if (!cur) return null;
  const portal = portalOfStatus(status);
  const stage = legacyStageFromStatus(status);
  const extra = status === "documents_pending" && cur.stage !== "hired" ? ", hired_at = COALESCE(hired_at, datetime('now','localtime'))"
              : status === "declined" ? ", declined_at = datetime('now','localtime')" : "";
  db.prepare(`UPDATE applications SET status = ?, portal = ?, stage = ?, decline_reason = COALESCE(?, decline_reason), updated_at = datetime('now','localtime')${extra} WHERE app_id = ? COLLATE NOCASE`)
    .run(status, portal, stage, status === "declined" ? (String(reason || "").slice(0, 400) || null) : null, String(appId));
  // Only log a transition when the status actually changed — re-asserting the same status (e.g. on
  // assessment submit while already in Assessment) must not create a redundant "X → X" timeline row.
  if ((cur.status || cur.stage) !== status) {
    logApplicationEvent(cur.app_id, { kind: "stage", detail: `${statusLabel(cur.status || cur.stage)} → ${statusLabel(status)}`, actor_role, actor_name });
  }
  return getApplication(appId);
}

// Portal 1 pre-hire assessment blob: { status, responses, score, tier, cats, flags, profile, ... }.
export function getApplicationAssessment(appId) {
  const r = db.prepare("SELECT assessment FROM applications WHERE app_id = ? COLLATE NOCASE").get(String(appId));
  return r ? safeJson(r.assessment, null) : null;
}
export function saveApplicationAssessment(appId, obj) {
  db.prepare("UPDATE applications SET assessment = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(obj || {}), String(appId));
  return getApplicationAssessment(appId);
}

// ── Portal 3 training ──────────────────────────────────────────────────────
export function getApplicationTraining(appId) {
  const r = db.prepare("SELECT training FROM applications WHERE app_id = ? COLLATE NOCASE").get(String(appId));
  return r ? safeJson(r.training, { modules: {}, tier: null, badges: [] }) : { modules: {}, tier: null, badges: [] };
}
function saveTraining(appId, obj) {
  db.prepare("UPDATE applications SET training = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(obj || { modules: {}, tier: null, badges: [] }), String(appId));
}
export function setTrainingModule(appId, key, patch, { actor_role, actor_name } = {}) {
  const t = getApplicationTraining(appId); t.modules = t.modules || {};
  t.modules[key] = { ...(t.modules[key] || {}), ...patch, at: new Date().toISOString().slice(0, 19).replace("T", " ") };
  saveTraining(appId, t);
  try { logApplicationEvent(appId, { kind: "note", detail: `Training · ${key} → ${patch.status || "updated"}`, actor_role, actor_name }); } catch {}
  return t;
}
export function setTraining(appId, patch, { actor_role, actor_name } = {}) {
  const t = { ...getApplicationTraining(appId), ...patch };
  saveTraining(appId, t);
  try { logApplicationEvent(appId, { kind: "note", detail: `Training updated${patch.tier ? ` · tier ${patch.tier}` : ""}`, actor_role, actor_name }); } catch {}
  return t;
}

// ── Portal 2 compliance ───────────────────────────────────────────────────
export function getApplicationCompliance(appId) {
  const r = db.prepare("SELECT compliance FROM applications WHERE app_id = ? COLLATE NOCASE").get(String(appId));
  return r ? safeJson(r.compliance, { items: {}, checks: {} }) : { items: {}, checks: {} };
}
function saveCompliance(appId, obj) {
  db.prepare("UPDATE applications SET compliance = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(obj || { items: {}, checks: {} }), String(appId));
}
export function setComplianceItem(appId, key, patch, { actor_role, actor_name } = {}) {
  const c = getApplicationCompliance(appId); c.items = c.items || {};
  c.items[key] = { ...(c.items[key] || {}), ...patch, at: new Date().toISOString().slice(0, 19).replace("T", " ") };
  saveCompliance(appId, c);
  try { logApplicationEvent(appId, { kind: "note", detail: `Compliance · ${key} → ${patch.status || "updated"}`, actor_role, actor_name }); } catch {}
  return c;
}
export function setComplianceCheck(appId, key, patch, { actor_role, actor_name } = {}) {
  const c = getApplicationCompliance(appId); c.checks = c.checks || {};
  c.checks[key] = { ...(c.checks[key] || {}), ...patch, at: new Date().toISOString().slice(0, 19).replace("T", " ") };
  saveCompliance(appId, c);
  try { logApplicationEvent(appId, { kind: "note", detail: `Check · ${key} → ${patch.status || "updated"}`, actor_role, actor_name }); } catch {}
  return c;
}
// Strip any *_enc field before compliance data is sent to a browser (office or candidate).
export function sanitizeCompliance(c) {
  const clean = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k,
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([kk]) => !kk.endsWith("_enc"))) : v]));
  return { items: clean(c?.items), checks: clean(c?.checks) };
}

// Portal 1 evaluation scorecards, keyed by step (phone|in_person|sop|ride_along).
export function getApplicationSteps(appId) {
  const r = db.prepare("SELECT steps FROM applications WHERE app_id = ? COLLATE NOCASE").get(String(appId));
  return r ? safeJson(r.steps, {}) : {};
}
export function saveApplicationStep(appId, step, data, { actor_role, actor_name } = {}) {
  const cur = getApplicationSteps(appId);
  cur[step] = { ...data, by: actor_name || null, at: new Date().toISOString().slice(0, 19).replace("T", " ") };
  db.prepare("UPDATE applications SET steps = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(cur), String(appId));
  try { logApplicationEvent(appId, { kind: "note", detail: `Scorecard saved — ${step}${data.score != null ? ` (${data.score}/5)` : ""}`, actor_role, actor_name }); } catch {}
  return cur;
}

export function setApplicationReview(appId, { rating, reviewer_id, reviewer_name, interview_at, interest }, { actor_role, actor_name } = {}) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const sets = [], vals = [];
  if (rating != null)       { sets.push("rating = ?");        vals.push(Math.max(0, Math.min(5, +rating || 0))); }
  if (reviewer_id !== undefined) { sets.push("reviewer_id = ?", "reviewer_name = ?"); vals.push(reviewer_id || null, reviewer_name || null); }
  if (interview_at !== undefined) { sets.push("interview_at = ?"); vals.push(String(interview_at || "").slice(0, 30) || null); }
  // Quick interest triage: yes | maybe | no, or null to clear. Anything else is ignored.
  let interestLogged = null;
  if (interest !== undefined) {
    const v = ["yes", "maybe", "no"].includes(interest) ? interest : null;
    sets.push("interest = ?"); vals.push(v);
    if (v !== (cur.interest || null)) interestLogged = v;
  }
  if (!sets.length) return cur;
  vals.push(String(appId));
  db.prepare(`UPDATE applications SET ${sets.join(", ")}, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE`).run(...vals);
  if (interview_at) logApplicationEvent(cur.app_id, { kind: "interview", detail: `Interview set for ${interview_at}`, actor_role, actor_name });
  if (interestLogged !== null || (interest !== undefined && cur.interest && interest !== cur.interest)) {
    const LBL = { yes: "Interested", maybe: "Maybe", no: "Not interested" };
    logApplicationEvent(cur.app_id, { kind: "note", detail: `Interest · ${LBL[interestLogged] || "Cleared"}`, actor_role, actor_name });
  }
  return getApplication(appId);
}

// Office-side onboarding checklist (post-hire): { w9, license, insurance, background, gear, training }
export function setApplicationOnboarding(appId, patch, { actor_role, actor_name } = {}) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const next = { ...(cur.onboarding || {}), ...(patch || {}) };
  db.prepare("UPDATE applications SET onboarding = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(next), String(appId));
  logApplicationEvent(cur.app_id, { kind: "onboarding", detail: "Onboarding checklist updated", actor_role, actor_name });
  return getApplication(appId);
}

// New-hire onboarding form — the part THEY fill in (profile, emergency contact, licence, gear
// sizes) plus their typed acknowledgements. Stored under onboarding.profile / onboarding.signed.
// Deliberately collects NO bank details: payroll/direct-deposit is handled on paper so account
// numbers never land in this database.
export function saveOnboardingProfile(appId, profile, { actor_name } = {}) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const s = (v, n = 120) => String(v || "").trim().slice(0, n) || null;
  const clean = {
    legal_name:    s(profile?.legal_name),
    dob:           s(profile?.dob, 20),
    address:       s(profile?.address, 200),
    emergency_name:  s(profile?.emergency_name),
    emergency_phone: s(profile?.emergency_phone, 40),
    emergency_rel:   s(profile?.emergency_rel, 60),
    license_no:    s(profile?.license_no, 40),
    license_state: s(profile?.license_state, 20),
    license_exp:   s(profile?.license_exp, 20),
    shirt:  s(profile?.shirt, 12),
    jacket: s(profile?.jacket, 12),
    boot:   s(profile?.boot, 12),
    submitted_at: new Date().toISOString(),
  };
  // An emergency contact is only worth having if someone confirmed it answers. The office
  // verifies by calling; editing the name or number clears that verification so a changed
  // contact can never inherit an old confirmation.
  const prev = (cur.onboarding || {}).profile || {};
  const same = prev.emergency_name === clean.emergency_name && prev.emergency_phone === clean.emergency_phone;
  const next = { ...(cur.onboarding || {}), profile: clean };
  if (same && (cur.onboarding || {}).emergency_verified) next.emergency_verified = cur.onboarding.emergency_verified;
  else delete next.emergency_verified;
  db.prepare("UPDATE applications SET onboarding = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(next), String(cur.app_id));
  logApplicationEvent(cur.app_id, { kind: "onboarding", detail: "New hire submitted their details", actor_role: "applicant", actor_name: actor_name || cur.name });
  return getApplication(appId);
}

// Office confirms the emergency contact actually answers. Cleared automatically if the new hire
// later edits the name or number (see saveOnboardingProfile), so a stale contact can't look verified.
export function verifyEmergencyContact(appId, verified, { actor_role, actor_name, note } = {}) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const prof = (cur.onboarding || {}).profile || {};
  const next = { ...(cur.onboarding || {}) };
  if (verified) {
    next.emergency_verified = { at: new Date().toISOString(), by: actor_name || "Office", note: String(note || "").slice(0, 200) || null };
  } else {
    delete next.emergency_verified;
  }
  db.prepare("UPDATE applications SET onboarding = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(next), String(cur.app_id));
  logApplicationEvent(cur.app_id, {
    kind: "onboarding",
    detail: verified ? `Emergency contact verified — ${prof.emergency_name || "contact"} reached` : "Emergency contact verification cleared",
    actor_role, actor_name,
  });
  return getApplication(appId);
}

// A typed name is the signature, same convention as proposals and service-call invoices.
// Signing is one-way: an already-signed document can't be re-signed or altered.
export function signOnboardingDoc(appId, docKey, typedName) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const KEYS = ["safety", "handbook", "equipment"];
  if (!KEYS.includes(docKey)) return cur;
  const signed = { ...((cur.onboarding || {}).signed || {}) };
  if (signed[docKey]) return cur;   // already signed — immutable
  signed[docKey] = { name: String(typedName || "").trim().slice(0, 120), at: new Date().toISOString() };
  const next = { ...(cur.onboarding || {}), signed };
  db.prepare("UPDATE applications SET onboarding = ?, updated_at = datetime('now','localtime') WHERE app_id = ? COLLATE NOCASE")
    .run(JSON.stringify(next), String(cur.app_id));
  const LABEL = { safety: "Safety policy", handbook: "Employee handbook", equipment: "Tool & equipment agreement" };
  logApplicationEvent(cur.app_id, { kind: "onboarding", detail: `${LABEL[docKey]} signed by ${signed[docKey].name}`, actor_role: "applicant", actor_name: signed[docKey].name });
  return getApplication(appId);
}

// Hire: create the real staff account (password + PIN = last 4 of phone, our standing convention),
// link it to the application, and stamp the stage. Idempotent — re-hiring returns the same user.
// Returns { app, accountError }: the stage always moves, but the CALLER must surface accountError
// so nobody thinks a login exists when it doesn't (users.email is UNIQUE NOT NULL, so an
// application with no email can't become an account until the office adds one).
export function hireApplicant(appId, role, { actor_role, actor_name } = {}) {
  const cur = getApplication(appId);
  if (!cur) return null;
  const wanted = ["tech", "sales", "manager", "admin"].includes(role) ? role : "tech";
  let user = cur.user_id ? getUserById(cur.user_id) : null;
  let accountError = null;

  if (!user) {
    const email = String(cur.email || "").trim();
    if (!email) {
      accountError = "No email on the application — add one before creating their login.";
    } else {
      user = getUserByEmail(email) || (cur.phone ? getUserByPhone(cur.phone) : null);
      if (!user) {
        const digits = String(cur.phone || "").replace(/\D/g, "");
        const initialPw = digits.length >= 7 ? digits : "welcome";
        try {
          const info = db.prepare("INSERT INTO users (name, username, email, phone, password_hash, role) VALUES (?,?,?,?,?,?)")
            .run(cur.name || "Team member", usernameFromEmail(email), email, cur.phone || null, hashPw(initialPw), wanted);
          user = getUserById(Number(info.lastInsertRowid));
        } catch (e) {
          accountError = "Could not create the account — that email or phone may already belong to someone.";
        }
      }
    }
  }

  if (user) db.prepare("UPDATE applications SET user_id = ? WHERE app_id = ? COLLATE NOCASE").run(user.id, String(cur.app_id));
  setApplicationStage(cur.app_id, "hired", { actor_role, actor_name });
  logApplicationEvent(cur.app_id, {
    kind: "hired",
    detail: user ? `Hired as ${wanted} — account ${user.email} created` : `Hired as ${wanted} — account pending (${accountError})`,
    actor_role, actor_name,
  });
  return { app: getApplication(appId), accountError };
}

export function getServiceCallByProject(accessId) {
  const r = db.prepare("SELECT * FROM service_calls WHERE svc_project_id = ? COLLATE NOCASE").get(String(accessId || "").trim());
  return decorateSvc(r);
}

// Full SVC id or its last 4 (unambiguous only) — mirrors resolveProjectRef so the PIN page can
// accept either. Returns null when zero or many match.
export function resolveServiceCallRef(ref) {
  const raw = String(ref || "").trim();
  if (!raw) return null;
  const exact = getServiceCall(raw);
  if (exact) return exact;
  const code = raw.replace(/[^a-z0-9]/gi, "");
  if (code.length < 3 || code.length > 8) return null;
  const rows = db.prepare("SELECT * FROM service_calls WHERE svc_id LIKE ? COLLATE NOCASE").all("%" + code);
  return rows.length === 1 ? decorateSvc(rows[0]) : null;
}

export function listServiceCalls({ stage, assignee_id, project_access_id } = {}) {
  const where = [], args = [];
  if (stage) { where.push("stage = ?"); args.push(stage); }
  if (assignee_id) { where.push("assignee_id = ?"); args.push(Number(assignee_id)); }
  if (project_access_id) { where.push("project_access_id = ?"); args.push(project_access_id); }
  const sql = "SELECT * FROM service_calls" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY id DESC";
  return db.prepare(sql).all(...args).map(decorateSvc);
}

export function getServiceCallsForCustomer(email, phone) {
  // Intake often captures phone-only, so match on either channel (phone compared digits-to-digits).
  const d = String(phone || "").replace(/\D/g, "");
  const rows = db.prepare("SELECT * FROM service_calls ORDER BY id DESC").all().filter((r) => {
    const emailMatch = email && r.contact_email && String(r.contact_email).toLowerCase() === String(email).toLowerCase();
    const phoneMatch = d.length >= 7 && String(r.contact_phone || "").replace(/\D/g, "") === d;
    return emailMatch || phoneMatch;
  });
  return rows.map(decorateSvc);
}

// Cameras from a project's site survey, by the survey's OWN naming AND positions — powers the
// "which camera is the problem?" step of the customer diagnostic, including the tap-on-the-map
// picker. Label priority per marker: survey tag + given name ("IC1 — Front Door"), then name,
// then tag (IC1/OC2…), then a stable number. Returns { cameras, floors }: cameras carry x/y
// (the survey's percent coordinates) + their floor index; floors carry the plan name and a
// background image only when it's a reasonably-sized data URL (big uploads ship as blank plans).
export function getSvcCameras(accessId) {
  const cameras = [], floors = [];
  try {
    const sv = JSON.parse(getToolData(accessId, "survey")?.data || "null");
    let n = 0;
    (sv?.floors || []).forEach((f, fi) => {
      const rawImg = f?.B?.img || f?.B?.imgSource || null;
      floors.push({
        name: String(f?.name || "").slice(0, 60) || (sv.floors.length > 1 ? `Floor ${fi + 1}` : ""),
        img: typeof rawImg === "string" && rawImg.startsWith("data:image") && rawImg.length <= 300000 ? rawImg : null,
      });
      const floorTag = (sv.floors.length > 1 && f?.name) ? ` (${f.name})` : "";
      for (const m of f?.markers || []) {
        if (!/cam/i.test(String(m?.kind || "")) && !/cam/i.test(String(m?.name || ""))) continue;
        n += 1;
        const tag = String(m?._tag || "").trim();
        const name = String(m?.name || "").trim();
        const label = (tag && name ? `${tag} — ${name}` : name || tag || `Camera ${n}`).slice(0, 60) + floorTag;
        if (cameras.length < 32 && !cameras.some((c) => c.label === label)) {
          cameras.push({
            label,
            tag: tag || String(n),
            x: Math.max(0, Math.min(100, +m?.x || 0)),
            y: Math.max(0, Math.min(100, +m?.y || 0)),
            floor: fi,
          });
        }
      }
    });
  } catch { /* no/bad survey */ }
  return { cameras, floors };
}

// Flat list of a project's camera location NAMES, for the "which camera is the problem?" picker in
// the customer service-call flow. Survey-named cameras first (they carry the real on-site labels);
// if there's no survey, fall back to the accepted proposal's camera line items (which are also named,
// e.g. "Back Door Camera — FP1"). Returns [] when the project has no camera data of ours.
export function getProjectCameraLabels(accessId) {
  try {
    const { cameras } = getSvcCameras(accessId);
    if (cameras?.length) return cameras.map((c) => c.label);
  } catch { /* fall through */ }
  try {
    const prop = db.prepare(
      "SELECT payload, selected_option, accepted_options FROM proposals WHERE project_access_id=? AND status != 'superseded' ORDER BY version DESC, id DESC LIMIT 1"
    ).get(String(accessId));
    if (prop?.payload) {
      const pl = JSON.parse(prop.payload);
      const ids = (() => { try { const a = JSON.parse(prop.accepted_options || "[]"); return a.length ? a : (prop.selected_option ? [prop.selected_option] : []); } catch { return prop.selected_option ? [prop.selected_option] : []; } })();
      const opts = ids.length ? (pl.options || []).filter((o) => ids.includes(o.id)) : (pl.options || []).slice(0, 1);
      const out = [];
      for (const opt of opts) for (const s of (opt.services || [])) {
        if (s.key !== "camera") continue;
        for (const it of (s.items || [])) {
          if ((it.sub || []).length > 0 && it.name && !out.includes(it.name)) out.push(String(it.name).slice(0, 60));
        }
      }
      if (out.length) return out;
    }
  } catch { /* no/bad proposal */ }
  return [];
}

// ===== ADT project portal (Apply → Schedule → Complete) =====
function nextAdtId() {
  const row = db.prepare("SELECT adt_id FROM adt_applications WHERE adt_id LIKE 'ADT%' ORDER BY id DESC LIMIT 1").get();
  const n = row ? (parseInt(String(row.adt_id).replace(/\D/g, ""), 10) || 0) + 1 : 1;
  return "ADT" + String(n).padStart(4, "0");
}
export function createAdtApplication({ name, email, phone, address, equipment, points, notes, propertyType, taxId, emergency, verbalPassword, prefDays, prefWindows, asap, contactName, verificationDoc, dob }) {
  const adtId = nextAdtId();
  const dobVal = /^\d{4}-\d{2}-\d{2}$/.test(String(dob || "")) ? String(dob) : null;
  const pin = String(phone || "").replace(/\D/g, "").slice(-4) || null;
  const equip = JSON.stringify(equipment || {});
  const ptype = propertyType === "commercial" ? "commercial" : "residential";
  const taxDigits = String(taxId || "").replace(/\D/g, "").slice(0, 9);   // SSN/EIN are 9 digits
  const taxEnc = taxDigits ? encBlob(taxDigits) : null;                   // encrypted at rest
  const emerg = (Array.isArray(emergency) ? emergency : [])
    .map((c) => ({ name: String(c?.name || "").slice(0, 80).trim(), phone: String(c?.phone || "").slice(0, 24).trim() }))
    .filter((c) => c.name || c.phone).slice(0, 2);
  const emergJson = emerg.length ? JSON.stringify(emerg) : null;
  const vpEnc = String(verbalPassword || "").trim() ? encBlob(String(verbalPassword).trim().slice(0, 60)) : null;  // encrypted at rest
  const pDays = JSON.stringify(Array.isArray(prefDays) ? prefDays.slice(0, 7) : []);      // preferred install days
  const pWins = JSON.stringify(Array.isArray(prefWindows) ? prefWindows.slice(0, 3) : []); // preferred windows
  const vdoc = verificationDoc && verificationDoc.data ? JSON.stringify(verificationDoc) : null;
  const contact = ptype === "commercial" ? (String(contactName || "").slice(0, 80).trim() || null) : null;
  db.prepare(`INSERT INTO adt_applications (adt_id, name, email, phone, address, equipment, points, notes, access_pin, property_type, tax_id, emergency_contacts, verbal_password, pref_days, pref_windows, asap, contact_name, verification_doc, dob)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(adtId, name || null, email || null, phone || null, address || null, equip, +points || 0, notes || null, pin, ptype, taxEnc, emergJson, vpEnc, pDays, pWins, asap ? 1 : 0, contact, vdoc, dobVal);
  return getAdtApplication(adtId);
}
// Admin edit of a submitted application — same field handling as create (re-encrypt SSN/verbal,
// recompute the access PIN from the phone). Stage/status/deal are untouched.
export function updateAdtApplication(adtId, { name, email, phone, address, equipment, points, notes, propertyType, taxId, emergency, verbalPassword, prefDays, prefWindows, asap, contactName, verificationDoc, dob }) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  // undefined = leave DOB as-is; a valid date replaces it.
  const dobVal = dob === undefined ? (cur.dob || null) : (/^\d{4}-\d{2}-\d{2}$/.test(String(dob || "")) ? String(dob) : null);
  const pin = String(phone || "").replace(/\D/g, "").slice(-4) || null;
  const equip = JSON.stringify(equipment || {});
  const ptype = propertyType === "commercial" ? "commercial" : "residential";
  const taxDigits = String(taxId || "").replace(/\D/g, "").slice(0, 9);
  const taxEnc = taxDigits ? encBlob(taxDigits) : null;
  const emerg = (Array.isArray(emergency) ? emergency : [])
    .map((c) => ({ name: String(c?.name || "").slice(0, 80).trim(), phone: String(c?.phone || "").slice(0, 24).trim() }))
    .filter((c) => c.name || c.phone).slice(0, 2);
  const emergJson = emerg.length ? JSON.stringify(emerg) : null;
  const vpEnc = String(verbalPassword || "").trim() ? encBlob(String(verbalPassword).trim().slice(0, 60)) : null;
  const pDays = JSON.stringify(Array.isArray(prefDays) ? prefDays.slice(0, 7) : []);
  const pWins = JSON.stringify(Array.isArray(prefWindows) ? prefWindows.slice(0, 3) : []);
  // undefined = leave the doc as-is; an object with data = replace; null = remove.
  const vdoc = verificationDoc === undefined ? cur.verification_doc && JSON.stringify(cur.verification_doc)
             : (verificationDoc && verificationDoc.data ? JSON.stringify(verificationDoc) : null);
  const contact = ptype === "commercial" ? (String(contactName || "").slice(0, 80).trim() || null) : null;
  db.prepare(`UPDATE adt_applications SET name=?, email=?, phone=?, address=?, equipment=?, points=?, notes=?,
              access_pin=?, property_type=?, tax_id=?, emergency_contacts=?, verbal_password=?, pref_days=?, pref_windows=?, asap=?, contact_name=?, verification_doc=?, dob=?,
              updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE`)
    .run(name || null, email || null, phone || null, address || null, equip, +points || 0, notes || null, pin, ptype, taxEnc, emergJson, vpEnc, pDays, pWins, asap ? 1 : 0, contact, vdoc || null, dobVal, String(adtId));
  return getAdtApplication(adtId);
}
export function getAdtApplication(adtId) {
  const r = db.prepare("SELECT * FROM adt_applications WHERE adt_id = ? COLLATE NOCASE").get(String(adtId || "").trim());
  if (!r) return null;
  try { r.equipment = JSON.parse(r.equipment || "{}"); } catch { r.equipment = {}; }
  try { r.pref_days = JSON.parse(r.pref_days || "[]"); } catch { r.pref_days = []; }
  try { r.pref_windows = JSON.parse(r.pref_windows || "[]"); } catch { r.pref_windows = []; }
  try { r.customer_docs = r.customer_docs ? JSON.parse(r.customer_docs) : []; } catch { r.customer_docs = []; }
  r.asap = !!r.asap;
  try { r.verification_doc = r.verification_doc ? JSON.parse(r.verification_doc) : null; } catch { r.verification_doc = null; }
  return r;
}
export function listAdtApplications({ includeArchived = false } = {}) {
  const where = includeArchived ? "" : "WHERE COALESCE(archived, 0) = 0";
  return db.prepare(`SELECT * FROM adt_applications ${where} ORDER BY id DESC`).all().map((r) => {
    try { r.equipment = JSON.parse(r.equipment || "{}"); } catch { r.equipment = {}; }
    return r;
  });
}
// Soft-delete / restore an ADT application — archived rows drop out of every list but are kept for audit.
export function archiveAdtApplication(adtId, on = true) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  db.prepare("UPDATE adt_applications SET archived = ?, updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE")
    .run(on ? 1 : 0, String(adtId));
  return getAdtApplication(adtId);
}
export function scheduleAdtApplication(adtId, { date, window } = {}) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  db.prepare(`UPDATE adt_applications SET schedule_date = ?, schedule_window = ?, stage = 'scheduled',
              scheduled_at = COALESCE(scheduled_at, datetime('now','localtime')), updated_at = datetime('now','localtime')
              WHERE adt_id = ? COLLATE NOCASE`).run(date || null, window || null, String(adtId));
  return getAdtApplication(adtId);
}
export function completeAdtApplication(adtId) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  db.prepare(`UPDATE adt_applications SET stage = 'completed', status = 'installed', completed_at = datetime('now','localtime'),
              updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE`).run(String(adtId));
  return getAdtApplication(adtId);
}
// Set the credit/approval status. installed is set automatically on completion (above).
export const ADT_STATUSES = ["submitted", "in_review", "needs_docs", "approved", "declined", "installed"];
export function setAdtStatus(adtId, status) {
  const cur = getAdtApplication(adtId);
  if (!cur || !ADT_STATUSES.includes(status)) return null;
  db.prepare("UPDATE adt_applications SET status = ?, updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE")
    .run(status, String(adtId));
  return getAdtApplication(adtId);
}
// Which documents the office still needs (shown to the customer when status = needs_docs).
// Customer-uploaded documents for a needs-docs request. Each is a small dataURL blob (capped list).
export function addAdtCustomerDoc(adtId, doc) {
  const cur = getAdtApplication(adtId);
  if (!cur || !doc || !doc.data) return null;
  const list = Array.isArray(cur.customer_docs) ? cur.customer_docs : [];
  if (list.length >= 12) return cur;   // cap the number kept per application
  list.push({ name: String(doc.name || "document").slice(0, 140), type: String(doc.type || ""), data: String(doc.data), at: new Date().toISOString() });
  db.prepare("UPDATE adt_applications SET customer_docs = ?, updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE")
    .run(JSON.stringify(list), String(adtId));
  return getAdtApplication(adtId);
}
export function removeAdtCustomerDoc(adtId, idx) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  const list = Array.isArray(cur.customer_docs) ? cur.customer_docs : [];
  if (idx >= 0 && idx < list.length) list.splice(idx, 1);
  db.prepare("UPDATE adt_applications SET customer_docs = ?, updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE")
    .run(list.length ? JSON.stringify(list) : null, String(adtId));
  return getAdtApplication(adtId);
}
export function setAdtDocsNote(adtId, note) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  db.prepare("UPDATE adt_applications SET docs_note = ?, updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE")
    .run(String(note || "").slice(0, 400).trim() || null, String(adtId));
  return getAdtApplication(adtId);
}
// Persist the internal ADT Tool deal state (equipment cart, tier, credit, rep). Autosaved from the widget.
export function saveAdtDeal(adtId, dealJson) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  const blob = typeof dealJson === "string" ? dealJson : JSON.stringify(dealJson || {});
  db.prepare(`UPDATE adt_applications SET deal_json = ?, updated_at = datetime('now','localtime')
              WHERE adt_id = ? COLLATE NOCASE`).run(blob, String(adtId));
  return getAdtApplication(adtId);
}
// Share / unshare the quote with the customer. Sharing stamps a time; the customer /adt page only
// renders the (sanitized) Cust-view pricing once this is set. Unsharing also clears acceptance.
export function shareAdtDeal(adtId, on) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  db.prepare(`UPDATE adt_applications SET deal_shared_at = ?, deal_accepted_at = CASE WHEN ? THEN deal_accepted_at ELSE NULL END,
              updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE`)
    .run(on ? new Date().toISOString() : null, on ? 1 : 0, String(adtId));
  return getAdtApplication(adtId);
}
// Stamp that the "your quote is ready" email has been sent, so a later unshare→re-share never
// re-emails the customer (deal_shared_at resets on unshare; this flag is permanent).
export function markAdtQuoteEmailed(adtId) {
  db.prepare("UPDATE adt_applications SET deal_quote_emailed_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE").run(String(adtId));
}
// Lightweight patch of just the contact fields (name/phone/email/address) — the header's inline
// edit. Deliberately touches nothing else, so the encrypted SSN/verbal password and the equipment
// are never disturbed. Recomputes the access PIN from the phone (unless the phone is unchanged).
export function updateAdtContact(adtId, { name, phone, email, address } = {}) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  const newPhone = phone != null ? phone : cur.phone;
  db.prepare(`UPDATE adt_applications SET name = ?, phone = ?, email = ?, address = ?, access_pin = ?,
              updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE`)
    .run(name != null ? name : cur.name, newPhone, email != null ? email : cur.email, address != null ? address : cur.address,
         phonePin(newPhone) || cur.access_pin, String(adtId));
  return getAdtApplication(adtId);
}
// Revise a shared/accepted/signed quote back to an editable draft. Keeps the priced deal_json (so
// staff tweak from where it was) but clears the customer agreement — share, acceptance, AND the
// signature — because the terms are changing and the old signature no longer applies. After this,
// staff edit the ADT Tool and re-share; the customer signs the revised quote.
export function reviseAdtDeal(adtId) {
  const cur = getAdtApplication(adtId);
  if (!cur) return null;
  db.prepare(`UPDATE adt_applications SET deal_shared_at = NULL, deal_accepted_at = NULL,
              deal_signed_name = NULL, deal_signature_data = NULL, deal_signed_at = NULL,
              updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE`).run(String(adtId));
  return getAdtApplication(adtId);
}
// Customer accepts ("picks up") their shared quote — stamps the acceptance time (idempotent).
export function acceptAdtDeal(adtId) {
  const cur = getAdtApplication(adtId);
  if (!cur || !cur.deal_shared_at) return null;   // can only accept a shared quote
  if (!cur.deal_accepted_at) {
    db.prepare(`UPDATE adt_applications SET deal_accepted_at = ?, updated_at = datetime('now','localtime')
                WHERE adt_id = ? COLLATE NOCASE`).run(new Date().toISOString(), String(adtId));
  }
  return getAdtApplication(adtId);
}
// Customer SIGNS their shared quote — stores the typed signature + Eastern timestamp and marks the
// deal accepted in the same step (signing IS accepting). Idempotent: an existing signature is a locked
// record and is never overwritten. Timestamp is Eastern wall-clock so lib/proposal.fmtSignStamp reads it right.
export function signAdtDeal(adtId, { name, data } = {}) {
  const cur = getAdtApplication(adtId);
  if (!cur || !cur.deal_shared_at) return null;   // can only sign a shared quote
  if (cur.deal_signed_at) return cur;             // already signed — locked
  db.prepare(`UPDATE adt_applications SET deal_signed_name = ?, deal_signature_data = ?,
              deal_signed_at = datetime('now','localtime'),
              deal_accepted_at = COALESCE(deal_accepted_at, datetime('now','localtime')),
              updated_at = datetime('now','localtime') WHERE adt_id = ? COLLATE NOCASE`)
    .run(String(name || "").trim(), data || null, String(adtId));
  return getAdtApplication(adtId);
}

export function setServiceCallStage(svcId, stage, { actor_role, actor_name } = {}) {
  if (!SVC_STAGES.some((s) => s.key === stage)) return null;
  const cur = getServiceCall(svcId);
  if (!cur) return null;
  const extra = ["completed", "warranty"].includes(stage) ? ", resolved_at = COALESCE(resolved_at, datetime('now','localtime')), closed_at = datetime('now','localtime')"
              : stage === "canceled" ? ", closed_at = datetime('now','localtime')" : "";
  db.prepare(`UPDATE service_calls SET stage = ?, updated_at = datetime('now','localtime')${extra} WHERE svc_id = ? COLLATE NOCASE`).run(stage, String(svcId));
  logServiceCallEvent(svcId, { kind: "stage", detail: `${cur.stage} → ${stage}`, actor_role, actor_name });
  // The conversation follows the work (docs/ticketing.md §2): a finished or cancelled call closes the
  // ticket it was converted from. A companion ticket is untouched.
  const after = getServiceCall(svcId);
  try { syncTicketFromServiceCall(after); } catch (e) { console.error("[svc] ticket close sync failed:", e?.message || e); }
  return after;
}

// Office links the call to the system it's about AFTER intake (anonymous callers often can't or
// don't). Sets the reference, backfills a missing address, and imports the install's site survey
// onto the companion project when the companion has none — same as a link made at intake.
export function linkServiceCallProject(svcId, accessId, { actor_role, actor_name } = {}) {
  const call = getServiceCall(svcId);
  const proj = getJobByAccessId(accessId);
  if (!call || !proj) return null;
  db.prepare("UPDATE service_calls SET project_access_id = ?, address = COALESCE(NULLIF(address,''), ?), updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE")
    .run(proj.access_id, proj.address || null, String(call.svc_id));
  logServiceCallEvent(call.svc_id, { kind: "note", detail: `Linked to system ${proj.access_id}`, actor_role, actor_name });
  if (call.svc_project_id) {
    try {
      const src = getToolData(proj.access_id, "survey");
      const dst = getToolData(call.svc_project_id, "survey");
      if (src?.data && !dst?.data) {
        saveToolData(call.svc_project_id, "survey", src.data, "Imported from " + proj.access_id);
        logServiceCallEvent(call.svc_id, { kind: "note", detail: `Site survey imported from ${proj.access_id}`, actor_role: "system", actor_name: null });
      }
    } catch { /* unreadable survey — skip */ }
  }
  return getServiceCall(svcId);
}

// Assign (or clear) the technician on a service call, logged to the timeline.
export function assignServiceCallTech(svcId, techId, techName, { actor_role, actor_name } = {}) {
  const cur = getServiceCall(svcId);
  if (!cur) return null;
  db.prepare("UPDATE service_calls SET assignee_id = ?, assignee_name = ?, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE").run(techId || null, techName || null, String(svcId));
  logServiceCallEvent(svcId, { kind: "assign", detail: techName ? `Assigned to ${techName}` : "Unassigned", actor_role, actor_name });
  return getServiceCall(svcId);
}

// Persist a completed diagnostic session (the buildRecord() shape from the handoff), stamp the
// call's outcome route, and log it to the timeline.
export function addDiagnostic(svcId, { mode, technician, issue, steps, speedTest, outcome, started, completed, actor_role, actor_name }) {
  db.prepare(`
    INSERT INTO diagnostics (svc_id, mode, technician, issue, steps, speed_test, outcome, started, completed)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(
    String(svcId), mode === "tech" ? "tech" : "customer", technician || null, issue || null,
    JSON.stringify(steps || []), speedTest ? JSON.stringify(speedTest) : null,
    outcome ? JSON.stringify(outcome) : null, started || null, completed || null
  );
  if (outcome?.route) db.prepare("UPDATE service_calls SET outcome_route = ?, updated_at = datetime('now','localtime') WHERE svc_id = ? COLLATE NOCASE").run(outcome.route, String(svcId));
  logServiceCallEvent(svcId, { kind: "diagnostic", detail: `${mode === "tech" ? "Tech" : "Customer"} diagnostic — ${outcome?.title || outcome?.route || "completed"}`, actor_role: actor_role || (mode === "tech" ? "tech" : "customer"), actor_name });
}

export function getDiagnostics(svcId) {
  return db.prepare("SELECT * FROM diagnostics WHERE svc_id = ? ORDER BY id ASC").all(String(svcId)).map((d) => ({
    ...d,
    steps: safeJson(d.steps, []),
    speed_test: safeJson(d.speed_test, null),
    outcome: safeJson(d.outcome, null),
  }));
}

function safeJson(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }

// ---- Service-call billing: one active invoice per call (drafts are edited in place; voiding
// archives the record and allows a fresh one — never deleted, per the money-trail rule). ----
function decorateSvcInvoice(r) {
  if (!r) return null;
  const items = safeJson(r.items, []);
  const total = items.reduce((s, it) => s + Math.max(0, +it.qty || 0) * Math.max(0, +it.price || 0), 0);
  return { ...r, items, total: Math.round(total * 100) / 100 };
}
export function getSvcInvoice(svcId) {
  // The active invoice = the latest non-void one.
  return decorateSvcInvoice(db.prepare("SELECT * FROM svc_invoices WHERE svc_id = ? COLLATE NOCASE AND status != 'void' ORDER BY id DESC LIMIT 1").get(String(svcId)));
}
export function saveSvcInvoice(svcId, { items, notes }, { actor_role, actor_name } = {}) {
  const clean = (Array.isArray(items) ? items : []).slice(0, 40).map((it) => ({
    desc: String(it.desc || "").slice(0, 200),
    qty: Math.max(0, Math.min(999, +it.qty || 0)),
    price: Math.max(0, Math.min(999999, +it.price || 0)),
  })).filter((it) => it.desc.trim());
  const cur = getSvcInvoice(svcId);
  if (cur) {
    // Once SENT, the invoice is what the customer saw — editing it in place would let them sign
    // an amount different from what was first shown. Sent or signed → locked; void to re-bill.
    if (cur.signed_name || cur.status === "sent") return cur;
    db.prepare("UPDATE svc_invoices SET items=?, notes=?, updated_at=datetime('now','localtime') WHERE id=?")
      .run(JSON.stringify(clean), String(notes || "").slice(0, 500) || null, cur.id);
    if (clean.length) svcAdvance(svcId, "estimate_ready", { actor_role, actor_name });
  } else {
    if (clean.length) svcAdvance(svcId, "estimate_ready", { actor_role, actor_name });
    db.prepare("INSERT INTO svc_invoices (svc_id, items, notes) VALUES (?,?,?)")
      .run(String(svcId), JSON.stringify(clean), String(notes || "").slice(0, 500) || null);
  }
  return getSvcInvoice(svcId);
}
export function sendSvcInvoice(svcId, { actor_role, actor_name } = {}) {
  const cur = getSvcInvoice(svcId);
  if (!cur || !cur.items.length) return null;
  db.prepare("UPDATE svc_invoices SET status='sent', sent_at=COALESCE(sent_at, datetime('now','localtime')), updated_at=datetime('now','localtime') WHERE id=?").run(cur.id);
  logServiceCallEvent(svcId, { kind: "quote", detail: `Invoice sent — $${cur.total.toFixed(2)}`, actor_role, actor_name });
  svcAdvance(svcId, "sent", { actor_role, actor_name });
  return getSvcInvoice(svcId);
}
export function voidSvcInvoice(svcId, { actor_role, actor_name } = {}) {
  const cur = getSvcInvoice(svcId);
  if (!cur) return null;
  db.prepare("UPDATE svc_invoices SET status='void', voided_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?").run(cur.id);
  logServiceCallEvent(svcId, { kind: "note", detail: "Invoice voided", actor_role, actor_name });
  return null;
}
export function signSvcInvoice(svcId, name) {
  const cur = getSvcInvoice(svcId);
  if (!cur || cur.status !== "sent" || cur.signed_name) return cur;
  db.prepare("UPDATE svc_invoices SET signed_name=?, signed_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?")
    .run(String(name || "").slice(0, 120), cur.id);
  logServiceCallEvent(svcId, { kind: "quote", detail: `Invoice approved & signed by ${String(name || "").slice(0, 120)}`, actor_role: "customer", actor_name: String(name || "").slice(0, 120) });
  svcAdvance(svcId, "approved", { actor_role: "customer", actor_name: String(name || "").slice(0, 120) });
  return getSvcInvoice(svcId);
}
export function getSvcPayments(svcId) {
  return db.prepare("SELECT * FROM svc_payments WHERE svc_id = ? COLLATE NOCASE ORDER BY id DESC").all(String(svcId)).map((r) => ({ ...r }));
}
export function addSvcPayment(svcId, { amount, method, note, paidAt }, byName) {
  const paid = /^\d{4}-\d{2}-\d{2}$/.test(String(paidAt || "")) ? String(paidAt) : new Date().toISOString().slice(0, 10);
  // Same sanity bounds as invoice lines — a fat-fingered extra digit shouldn't enter the money
  // trail. And money only lands against an actual invoice (payments have to reconcile to one).
  const amt = Math.max(0, Math.min(999999, +amount || 0));
  if (!amt || !getSvcInvoice(svcId)) return getSvcPayments(svcId);
  db.prepare("INSERT INTO svc_payments (svc_id, amount, method, note, recorded_by, paid_at) VALUES (?,?,?,?,?,?)")
    .run(String(svcId), amt, String(method || "").slice(0, 60) || null, String(note || "").slice(0, 500) || null, byName || null, paid);
  logServiceCallEvent(svcId, { kind: "payment", detail: `Payment received — $${amt.toFixed(2)}${method ? ` (${method})` : ""}`, actor_role: "staff", actor_name: byName });
  return getSvcPayments(svcId);
}

// Ticket field writes, plus the stamps the status ladder owns (docs/ticketing.md §4-5). The ladder
// is SERVER-OWNED: a caller asks for a status, this decides what that means for the clock and the
// closure stamps, so no surface can leave a ticket in a state its own timestamps contradict.
export function updateTicket(id, fields) {
  const cur = db.prepare("SELECT status, pending_round FROM tickets WHERE id = ?").get(Number(id));
  if (!cur) return;
  const sets = [], vals = [];
  const put = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  for (const k of ["subject", "priority", "category", "assignee_id", "assignee_name", "audience"]) {
    if (fields[k] !== undefined) put(k, fields[k]);
  }
  if (fields.status !== undefined) {
    const from = ticketStatusKey(cur.status), to = ticketStatusKey(fields.status);
    put("status", to);
    // Asking again while already pending re-stamps the clock but does NOT open a new round: giving
    // the customer more information gives them fresh time (docs/ticketing.md §5), while the round is
    // what a nudge and a closure are claimed against, so it belongs to the ENTRY, not to every ask.
    // Without this, a ticket we added to on day 4 would still close on day 5.
    if (to === "pending" && from === "pending") put("awaiting_since", "__now__");
    if (to !== from) {
      // Entering `pending` starts a round of its own, so a second request for information gets its
      // own nudge and its own closure. Leaving `pending` cancels the clock outright.
      if (to === "pending") { put("awaiting_since", "__now__"); put("pending_round", Number(cur.pending_round || 0) + 1); }
      else if (from === "pending") put("awaiting_since", null);
      // `close_reason` is why it ENDED, and solved is an ending — a solved ticket may carry one
      // (shared closure records "answered") without having to be closed to say so. Only ever what
      // the caller passed: nothing here invents a reason.
      if (to === "solved") { put("solved_at", "__now__"); put("close_reason", fields.close_reason || null); }
      if (to === "closed") { put("closed_at", "__now__"); put("close_reason", fields.close_reason || null); }
      // Reopened: the finish stamps would now be lying about the state, so they go.
      if (to === "new" || to === "open" || to === "pending") { put("solved_at", null); put("closed_at", null); put("close_reason", null); }
    } else if (fields.close_reason !== undefined && (to === "closed" || to === "solved")) put("close_reason", fields.close_reason || null);
  }
  if (!sets.length) return;
  // "__now__" is a sentinel for the column default's own clock, so every stamp on a ticket comes
  // from SQLite rather than from whichever machine called this.
  const sql = sets.map((sq, i) => (vals[i] === "__now__" ? sq.replace(" = ?", " = datetime('now')") : sq));
  const bind = vals.filter((v) => v !== "__now__");
  sql.push("updated_at = datetime('now')");
  bind.push(Number(id));
  db.prepare(`UPDATE tickets SET ${sql.join(", ")} WHERE id = ?`).run(...bind);
}

// Archive a ticket (with its messages folded into the payload) then remove it. Admin/manager only —
// enforced in the action. Kept recoverable in the archive rather than hard-deleted.
export function deleteTicket(id, actor) {
  const t = db.prepare("SELECT * FROM tickets WHERE id=?").get(Number(id));
  if (!t) return { ok: false, error: "Ticket not found." };
  const msgs = db.prepare("SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY id").all(Number(id));
  db.prepare(`INSERT INTO archive (entity_type, source_table, entity_id, label, detail, payload, archived_by_id, archived_by_name)
              VALUES ('ticket','tickets',?,?,?,?,?,?)`)
    .run(Number(id), t.subject || "Ticket", [t.status, t.priority].filter(Boolean).join(" · ") || null,
         JSON.stringify({ ...t, messages: msgs }), actor?.id ?? null, actor?.name ?? null);
  db.prepare("DELETE FROM ticket_messages WHERE ticket_id=?").run(Number(id));
  db.prepare("DELETE FROM tickets WHERE id=?").run(Number(id));
  return { ok: true };
}

const TICKET_STAFF_ROLES = new Set(["admin", "manager", "sales", "tech"]);

// Post to a ticket thread. `internal` = a staff-only note: it never moves the ladder, never touches
// the Pending clock and never reaches the customer (docs/ticketing.md §7) — that distinction is the
// whole point of the flag. `ask` marks a public staff reply as a request for information, which is
// what puts the ball in the customer's court. `opening` is the request itself, not a reply to it.
export function addTicketMessage(ticketId, { author_id, author_name, author_role, body, internal = 0, ask = false, opening = false }) {
  const t = db.prepare("SELECT status, first_reply_at FROM tickets WHERE id = ?").get(Number(ticketId));
  const note = internal ? 1 : 0;
  const ins = db.prepare("INSERT INTO ticket_messages (ticket_id, author_id, author_name, author_role, body, internal) VALUES (?,?,?,?,?,?)")
    .run(Number(ticketId), author_id || null, author_name || null, author_role || null, String(body || "").trim(), note);
  const messageId = Number(ins.lastInsertRowid);
  if (t && !note && !opening) {
    const staff = TICKET_STAFF_ROLES.has(String(author_role || ""));
    const next = ticketNext(t.status, staff ? (ask ? "staff_ask" : "staff_reply") : "customer_reply");
    if (next) updateTicket(ticketId, { status: next });
    if (staff && !t.first_reply_at) db.prepare("UPDATE tickets SET first_reply_at = datetime('now') WHERE id = ?").run(Number(ticketId));
    // A public staff reply while the ticket stays pending re-stamps the clock: giving the customer
    // more information gives them fresh time to answer it.
    if (staff && !next && ticketStatusKey(t.status) === "pending") db.prepare("UPDATE tickets SET awaiting_since = datetime('now') WHERE id = ?").run(Number(ticketId));
  }
  db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").run(Number(ticketId));
  return messageId;
}

// ---- Ticket events: the history, and the send-once ledger (docs/ticketing.md §5) -----------------
// Append-only. `claimTicketEvent` takes the claim BEFORE the thing happens, which is what makes a
// sweep safe to run twice; `releaseTicketEvent` gives it back only when the attempt genuinely
// FAILED. A skip is not a failure: an email suppressed because email is switched off has had its
// one chance, or every live ticket would get its whole backlog the moment a key is configured.
export function claimTicketEvent(ticketId, key, { kind = "email", detail = null, actor_name = null } = {}) {
  try {
    const r = db.prepare("INSERT OR IGNORE INTO ticket_events (ticket_id, key, kind, detail, actor_name) VALUES (?,?,?,?,?)")
      .run(Number(ticketId), String(key), String(kind), detail == null ? null : String(detail).slice(0, 400), actor_name || null);
    return r.changes > 0;
  } catch { return false; }   // never let a ledger problem send the same email twice
}
export function releaseTicketEvent(ticketId, key) {
  try { db.prepare("DELETE FROM ticket_events WHERE ticket_id = ? AND key = ?").run(Number(ticketId), String(key)); } catch {}
}
export function noteTicketEvent(ticketId, key, result, detail = undefined) {
  try {
    if (detail === undefined) db.prepare("UPDATE ticket_events SET result = ? WHERE ticket_id = ? AND key = ?").run(String(result || "").slice(0, 120), Number(ticketId), String(key));
    else db.prepare("UPDATE ticket_events SET result = ?, detail = ? WHERE ticket_id = ? AND key = ?").run(String(result || "").slice(0, 120), detail == null ? null : String(detail).slice(0, 400), Number(ticketId), String(key));
  } catch {}
}
// One ledger row, for a caller that needs more than "was it claimed" — the sweep needs to know whether
// the nudge SENT, and when, before it may close anything.
export function ticketEvent(ticketId, key) {
  try { const r = db.prepare("SELECT id, key, kind, detail, actor_name, result, created_at FROM ticket_events WHERE ticket_id = ? AND key = ?").get(Number(ticketId), String(key)); return r ? { ...r } : null; }
  catch { return null; }
}
// Every ticket the Pending clock could act on. `awaiting_since IS NOT NULL` is deliberate: a ticket
// that was already pending before the clock existed has no stamp, so the sweep never touches it —
// nothing is retro-closed on the strength of a date the system never recorded.
export function getPendingClockTickets() {
  try {
    return db.prepare("SELECT * FROM tickets WHERE status = 'pending' AND awaiting_since IS NOT NULL ORDER BY id ASC").all().map(decorateTicket);
  } catch { return []; }
}
export function ticketEventClaimed(ticketId, key) {
  try { return !!db.prepare("SELECT 1 FROM ticket_events WHERE ticket_id = ? AND key = ?").get(Number(ticketId), String(key)); }
  catch { return false; }
}
// A history line for something that is not a send and needs no claim — each one its own row, so the
// key carries the moment that makes it unique.
export function logTicketEvent(ticketId, { key, kind, detail = null, actor_name = null, result = null }) {
  try {
    db.prepare("INSERT OR IGNORE INTO ticket_events (ticket_id, key, kind, detail, actor_name, result) VALUES (?,?,?,?,?,?)")
      .run(Number(ticketId), String(key), String(kind), detail == null ? null : String(detail).slice(0, 400), actor_name || null, result);
  } catch {}
}
// ---- Ticket → service call (docs/ticketing.md §2) -----------------------------------------------
// Triage decided there is a field fault. The call is created from what the ticket already knows, and
// ADOPTS this ticket rather than minting a companion: one conversation, two records of it.
export function convertTicketToServiceCall(ticketId, { category, priority, address = null, actor_role = null, actor_name = null } = {}) {
  const ticket = getTicketById(ticketId);
  const blocker = convertBlocker(ticket);
  if (blocker) return { error: blocker };

  const project = ticket.access_id ? getJobByAccessId(ticket.access_id) : null;
  const intake = svcIntakeFromTicket(ticket, project);
  // A call must be reachable: its PIN is the last 4 of the phone, and an estimate has to go
  // somewhere. A ticket opened with neither is a conversation, not yet a job.
  if (!intake.contact_phone && !intake.contact_email) return { error: "No phone or email on this request — add one first." };

  const call = createServiceCall({
    ...intake,
    address: address || intake.address,
    category: svcCategoryKey(category),
    priority: svcPriority(priority || intake.priority),
    customer_id: project?.customer_id || null,
    ticket_id: ticket.id,
    actor_role, actor_name,
  });
  if (!call) return { error: "Could not create the service call." };

  db.prepare("UPDATE tickets SET service_call_id = ?, updated_at = datetime('now') WHERE id = ?").run(call.id, Number(ticket.id));
  // Somebody has now acted on it, so a request still sitting in `new` is open.
  if (ticketStatusKey(ticket.status) === "new") updateTicket(ticket.id, { status: "open" });
  logTicketEvent(ticket.id, { key: `svc:${call.svc_id}`, kind: "link", detail: `converted to ${call.svc_id}`, actor_name });
  return { ok: true, call };
}

// The ticket a call was CONVERTED from, as opposed to the companion ticket every call has. Null for
// a call that was opened at the door.
export function originatingTicket(call) {
  if (!call?.ticket_id) return null;
  const t = db.prepare("SELECT id, ticket_no, subject, status, close_reason FROM tickets WHERE id = ? AND service_call_id = ?").get(Number(call.ticket_id), Number(call.id));
  return t ? { ...t } : null;
}

// Shared closure: the ticket follows the call. Called wherever a call's stage moves, and it only ever
// CLOSES an open ticket — it never reopens one, never relabels a closure a human chose, and never
// touches a ticket that is merely a companion (service_call_id is what proves the conversation
// belongs to this call).
export function syncTicketFromServiceCall(svcIdOrCall) {
  const call = typeof svcIdOrCall === "string" ? getServiceCall(svcIdOrCall) : svcIdOrCall;
  if (!call?.ticket_id) return null;
  const want = ticketCloseForSvcStage(call.stage);
  if (!want) return null;
  const t = db.prepare("SELECT id, status FROM tickets WHERE id = ? AND service_call_id = ?").get(Number(call.ticket_id), Number(call.id));
  if (!t || !ticketIsOpen(t.status)) return null;
  updateTicket(t.id, want);
  logTicketEvent(t.id, { key: `svc_closed:${call.svc_id}:${call.stage}`, kind: "status", detail: `${call.svc_id} ${svcStatusLabel(call.stage)} — request ${want.status}` });
  return { ticketId: t.id, ...want };
}

// ---- Ticket attachments (docs/ticketing.md §8) --------------------------------------------------
export function addTicketAttachment({ ticket_id, media_id, filename, mime, bytes, uploaded_by_id, uploaded_by_name, uploaded_by_role }) {
  const r = db.prepare(`INSERT INTO ticket_attachments (ticket_id, media_id, filename, mime, bytes, uploaded_by_id, uploaded_by_name, uploaded_by_role)
     VALUES (?,?,?,?,?,?,?,?)`)
    .run(Number(ticket_id), String(media_id), filename ? String(filename).slice(0, 200) : null, mime || null,
         Number(bytes) || null, uploaded_by_id || null, uploaded_by_name || null, uploaded_by_role || null);
  return Number(r.lastInsertRowid);
}
// Bind the uploads the author had in hand to the message they arrived with — only ones on THIS ticket
// that are not already bound, so an id from another thread cannot be stapled onto this one.
export function claimTicketAttachments(ticketId, messageId, ids) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Boolean);
  if (!list.length) return 0;
  let n = 0;
  const st = db.prepare("UPDATE ticket_attachments SET message_id = ? WHERE id = ? AND ticket_id = ? AND message_id IS NULL AND voided_at IS NULL");
  for (const id of list) n += st.run(Number(messageId), id, Number(ticketId)).changes;
  return n;
}
// Everything bound to a posted message on this ticket, oldest first. The BYTES are never selected —
// a thread read must not drag every file through memory.
export function getTicketAttachments(ticketId) {
  try {
    return db.prepare(`SELECT id, ticket_id, message_id, media_id, filename, mime, bytes, uploaded_by_name, uploaded_by_role, created_at
       FROM ticket_attachments WHERE ticket_id = ? AND message_id IS NOT NULL AND voided_at IS NULL ORDER BY id ASC`)
      .all(Number(ticketId)).map((r) => ({ ...r }));
  } catch { return []; }
}
export function getTicketAttachment(id) {
  try { const r = db.prepare("SELECT * FROM ticket_attachments WHERE id = ? AND voided_at IS NULL").get(Number(id)); return r ? { ...r } : null; }
  catch { return null; }
}
// Never erased: the row and its bytes are kept and simply stop being served (the project's
// archive-not-delete rule). Admin and manager only, enforced by the caller.
export function voidTicketAttachment(id, actor) {
  const a = getTicketAttachment(id);
  if (!a) return { error: "Attachment not found." };
  db.prepare("UPDATE ticket_attachments SET voided_at = datetime('now') WHERE id = ?").run(Number(id));
  logTicketEvent(a.ticket_id, { key: `attach_void:${id}`, kind: "attach", detail: `removed ${a.filename || a.media_id}`, actor_name: actor?.name || null });
  return { ok: true };
}

export function getTicketEvents(ticketId) {
  try {
    return db.prepare("SELECT id, key, kind, detail, actor_name, result, created_at FROM ticket_events WHERE ticket_id = ? ORDER BY id ASC")
      .all(Number(ticketId)).map((r) => ({ ...r }));
  } catch { return []; }
}

// ---- Notifications ----
export function getNotifications(userId, limit = 100) {
  return db.prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?").all(Number(userId), Number(limit)).map((r) => ({ ...r }));
}
export function getUnreadCount(userId) {
  return db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0").get(Number(userId)).n;
}
export function markAllRead(userId) {
  db.prepare("UPDATE notifications SET read = 1 WHERE user_id = ?").run(Number(userId));
}
export function markNotificationRead(id, userId) {
  db.prepare("UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?").run(Number(id), Number(userId));
}
// A notification is a per-user transient — dismissing it is a true delete (nothing to audit).
export function deleteNotification(id, userId) {
  db.prepare("DELETE FROM notifications WHERE id = ? AND user_id = ?").run(Number(id), Number(userId));
}
export function clearNotifications(userId) {
  db.prepare("DELETE FROM notifications WHERE user_id = ?").run(Number(userId));
}
export function createNotification({ user_id, type, title, body, link }) {
  db.prepare("INSERT INTO notifications (user_id, type, title, body, link) VALUES (?,?,?,?,?)")
    .run(Number(user_id), type || null, String(title || "").trim(), body || null, link || null);
}
export function notifyRoles(roles, { type, title, body, link }, excludeUserId = null) {
  if (!roles.length) return;
  const placeholders = roles.map(() => "?").join(",");
  const users = db.prepare(`SELECT id FROM users WHERE role IN (${placeholders})`).all(...roles);
  for (const u of users) {
    if (excludeUserId && Number(u.id) === Number(excludeUserId)) continue;
    createNotification({ user_id: u.id, type, title, body, link });
  }
}
// Staff emails for a set of roles — used to email the office (admin/manager) on customer actions.
export function getUserEmailsByRoles(roles) {
  if (!roles?.length) return [];
  const placeholders = roles.map(() => "?").join(",");
  return db.prepare(`SELECT name, email, role FROM users WHERE role IN (${placeholders}) AND email IS NOT NULL AND TRIM(email) != ''`).all(...roles).map((r) => ({ ...r }));
}

// Unified notification feed — one place to see every kind of alert. Combines the persistent
// per-user notifications (read/unread, dismissible) with live, click-through events pulled from
// across the system (approvals waiting, tickets, new inquiries, activity). Staff see the aggregate;
// others just get their own persistent notifications.
export function getNotificationFeed(userId, role) {
  const $ = (n) => "$" + Number(n || 0).toLocaleString("en-US");
  const out = [];
  // 1) Persistent per-user notifications.
  for (const n of getNotifications(userId, 200)) {
    const grp = n.type === "ticket" ? "tickets" : n.type === "payment" || n.type === "signature" ? "projects" : "activity";
    out.push({ key: "n" + n.id, source: "notif", id: n.id, group: grp, icon: n.type === "ticket" ? "red" : n.type === "payment" ? "green" : "gold", title: n.title, body: n.body || "", link: n.link || null, at: n.created_at, read: !!n.read });
  }
  if (["admin", "manager"].includes(role)) {
    // 2) Approvals waiting on the office.
    for (const e of getPendingExpenses().slice(0, 40))
      out.push({ key: "e" + e.id, source: "live", group: "action", icon: "amber", title: `Expense awaiting approval — ${$(e.amount)}`, body: [e.description, e.submitted_by_name].filter(Boolean).join(" · "), link: "/expenses", at: e.created_at });
    for (const r of getPendingRequests().slice(0, 40))
      out.push({ key: "r" + r.id, source: "live", group: "action", icon: "purple", title: `Material request — ${r.request_type || "Request"}`, body: [r.description, r.submitted_by_name].filter(Boolean).join(" · "), link: r.project_access_id ? `/project/${r.project_access_id}` : "/operations", at: r.created_at });
    for (const w of getPendingWorkOrders().slice(0, 40))
      out.push({ key: "w" + w.id, source: "live", group: "action", icon: "blue", title: `Work order to review — #${w.project_access_id}`, body: w.submitted_by_name ? `Submitted by ${w.submitted_by_name}` : "", link: `/project/${w.project_access_id}`, at: w.created_at });
    // 3) Open tickets.
    for (const t of getTickets().filter((t) => ticketIsOpen(t.status)).slice(0, 40))
      out.push({ key: "t" + t.id, source: "live", group: "tickets", icon: "red", title: `${t.priority === "urgent" ? "Urgent ticket" : "Ticket"} — ${t.subject}`, body: [t.project_customer, t.assignee_name ? `→ ${t.assignee_name}` : "Unassigned"].filter(Boolean).join(" · "), link: `/tickets/${t.id}`, at: t.updated_at || t.created_at });
    // 4) Recent activity — the ops feed. Sign-in / sign-out / PIN-access are pure audit noise (they
    // flooded the feed and buried real leads), so they are NOT surfaced here; they remain in the audit
    // trail (getActivityLog) for the security view. We keep only actionable activity: new inquiries and
    // substantive notes.
    const NOISE = new Set(["login", "logout", "pin_access"]);
    for (const a of getActivityLog(40)) {
      if (NOISE.has(a.event_type)) continue;
      const proj = a.project_customer || a.project_access_id || null;
      let title, group = "activity", icon = "blue";
      if (a.event_type === "demo") { title = `New inquiry${proj ? ` — ${proj}` : ""}`; group = "projects"; icon = "green"; }
      else { title = a.notes || a.event_type; icon = "gold"; }
      out.push({ key: "a" + a.id, source: "live", group, icon, title, body: a.user_role || "", link: a.project_access_id ? `/project/${a.project_access_id}` : null, at: a.login_at });
    }
  }
  out.sort((x, y) => String(y.at || "").localeCompare(String(x.at || "")));
  return out;
}

// ---- Expenses ----
// A sandbox is a throwaway copy of a real job, so its expenses are not company spend: they must never
// reach this list, these totals or the approval queue. A company expense carries no project at all
// (access_id IS NULL) and always belongs here — hence the explicit NULL arm rather than a plain join
// filter, which would silently drop every unattached expense.
const EXPENSE_NOT_SANDBOX = `(e.access_id IS NULL OR p.sandbox_of IS NULL)`;
export function getExpenses() {
  return db.prepare(`
    SELECT e.*, p.customer AS project_customer
    FROM expenses e LEFT JOIN projects p ON p.access_id = e.access_id COLLATE NOCASE
    WHERE ${EXPENSE_NOT_SANDBOX}
    ORDER BY COALESCE(e.spent_on, e.created_at) DESC, e.id DESC
  `).all().map((r) => ({ ...r }));
}
export function getExpenseStats() {
  const rows = db.prepare(`
    SELECT e.category, e.amount
    FROM expenses e LEFT JOIN projects p ON p.access_id = e.access_id COLLATE NOCASE
    WHERE ${EXPENSE_NOT_SANDBOX}
  `).all();
  let total = 0; const byCat = {};
  for (const r of rows) { total += r.amount || 0; byCat[r.category || "Other"] = (byCat[r.category || "Other"] || 0) + (r.amount || 0); }
  return { total, count: rows.length, byCat };
}
const EXP_COLS = "description, category, amount, vendor, access_id, spent_on, reference, payment_method, item_type, source, receipt_media_id";
const expRow = (e) => [
  String(e.description || "").trim() || "Expense", _normalizeExpenseCategory(e.category), Number(e.amount) || 0,
  e.vendor || null, e.access_id || null, e.spent_on || null, e.reference || null,
  e.payment_method || null, e.item_type || null, e.source || null, e.receipt_media_id || null,
];
export function addExpense(e) {
  const info = db.prepare(`INSERT INTO expenses (${EXP_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...expRow(e));
  return Number(info.lastInsertRowid);
}
// Insert many expenses in one transaction (CSV import). Returns the count written.
export function addExpensesBatch(rows) {
  const ins = db.prepare(`INSERT INTO expenses (${EXP_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  let n = 0;
  db.exec("BEGIN");
  try { for (const e of (rows || [])) { ins.run(...expRow(e)); n++; } db.exec("COMMIT"); }
  catch (err) { try { db.exec("ROLLBACK"); } catch {} throw err; }
  return n;
}
// Duplicate scan for the modal + importer. `hardRef` = an existing expense with the SAME reference #;
// `soft` = existing expenses with the same vendor + amount within ±1 day. Read-only.
export function findExpenseDuplicates({ reference, vendor, amount, spent_on, excludeId } = {}) {
  const out = { hardRef: null, soft: [] };
  const ref = String(reference || "").trim();
  if (ref) {
    out.hardRef = db.prepare(
      "SELECT id, description, amount, vendor, spent_on, reference FROM expenses WHERE reference IS NOT NULL AND LOWER(TRIM(reference))=LOWER(TRIM(?)) AND id != ? LIMIT 1"
    ).get(ref, Number(excludeId) || -1) || null;
  }
  const v = String(vendor || "").trim();
  const amt = Number(amount);
  if (v && isFinite(amt) && spent_on) {
    const rows = db.prepare(
      "SELECT id, description, amount, vendor, spent_on, reference FROM expenses WHERE vendor IS NOT NULL AND LOWER(TRIM(vendor))=LOWER(TRIM(?)) AND ABS(amount - ?) < 0.005 AND id != ?"
    ).all(v, amt, Number(excludeId) || -1);
    const t = Date.parse(spent_on);
    out.soft = rows.filter((r) => { const d = Date.parse(r.spent_on); return !isNaN(d) && !isNaN(t) && Math.abs(d - t) <= 86400000; });
  }
  return out;
}
export function deleteExpense(id) {
  db.prepare("DELETE FROM expenses WHERE id = ?").run(Number(id));
}
export function getProjectExpenses(accessId) {
  return db.prepare("SELECT * FROM expenses WHERE access_id=? COLLATE NOCASE ORDER BY created_at DESC").all(accessId).map(r=>({...r}));
}
export function submitProjectExpense(accessId, {description, category, amount, vendor, submittedById, submittedByName}) {
  const info = db.prepare("INSERT INTO expenses (description, category, amount, vendor, access_id, spent_on, submitted_by_id, submitted_by_name, status) VALUES (?,?,?,?,?,date('now','localtime'),?,?,'pending')")
    .run(String(description||"").trim()||"Expense", category||null, Number(amount)||0, vendor||null, accessId, submittedById??null, submittedByName||null);
  return {id: Number(info.lastInsertRowid)};
}
export function payProjectExpense(id, {reviewedById, reviewedByName, paymentDate, paymentMethod}) {
  db.prepare("UPDATE expenses SET status='paid',reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime'),payment_date=?,payment_method=? WHERE id=?")
    .run(reviewedById??null, reviewedByName||null, paymentDate||null, paymentMethod||null, Number(id));
}
export function declineProjectExpense(id, {reviewedById, reviewedByName, reviewNotes}) {
  db.prepare("UPDATE expenses SET status='declined',reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime'),review_notes=? WHERE id=?")
    .run(reviewedById??null, reviewedByName||null, reviewNotes||null, Number(id));
}
export function updateExpenseStatus(id, {status, paymentDate, paymentMethod, reviewNotes, reviewedById, reviewedByName}) {
  if (status === 'paid') {
    db.prepare("UPDATE expenses SET status='paid',payment_date=?,payment_method=?,reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime'),review_notes=NULL WHERE id=?")
      .run(paymentDate||null, paymentMethod||null, reviewedById??null, reviewedByName||null, Number(id));
  } else if (status === 'declined') {
    db.prepare("UPDATE expenses SET status='declined',review_notes=?,reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime'),payment_date=NULL,payment_method=NULL WHERE id=?")
      .run(reviewNotes||null, reviewedById??null, reviewedByName||null, Number(id));
  } else {
    db.prepare("UPDATE expenses SET status='pending',reviewed_by_id=NULL,reviewed_by_name=NULL,reviewed_at=NULL,review_notes=NULL,payment_date=NULL,payment_method=NULL WHERE id=?")
      .run(Number(id));
  }
}

export function getProjectRequests(accessId) {
  return db.prepare("SELECT * FROM requests WHERE project_access_id=? COLLATE NOCASE ORDER BY created_at DESC").all(accessId).map(r=>({...r}));
}
export function submitRequest(accessId, {requestType, description, notes, submittedById, submittedByName}) {
  const info = db.prepare("INSERT INTO requests (project_access_id,request_type,description,notes,submitted_by_id,submitted_by_name) VALUES (?,?,?,?,?,?)")
    .run(accessId, requestType||"equipment", String(description||"").trim()||"Request", notes||null, submittedById??null, submittedByName||null);
  return {id: Number(info.lastInsertRowid)};
}
export function approveRequest(id, {reviewedById, reviewedByName}) {
  db.prepare("UPDATE requests SET status='approved',reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime') WHERE id=?").run(reviewedById??null, reviewedByName||null, Number(id));
}
export function rejectRequest(id, {reviewedById, reviewedByName, reviewNotes}) {
  db.prepare("UPDATE requests SET status='rejected',reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime'),review_notes=? WHERE id=?").run(reviewedById??null, reviewedByName||null, reviewNotes||null, Number(id));
}

// ---- Proposal audit (READ ONLY) ----
// Every stored proposal payload, for lib/proposal-audit.js. SELECT only: this reader exists so an admin
// can SEE which proposals carry a duplicate recorder or a placeholder row without anything being rewritten
// (the snapshot rule means a sent or signed proposal keeps exactly what it was sent with).
export function listProposalsForAudit() {
  return db.prepare(`
    SELECT p.id, p.project_access_id AS projectAccessId, p.version, p.status, p.sent_at AS sentAt,
           p.signed_at AS signedAt, p.payload,
           COALESCE(NULLIF(j.company_name,''), NULLIF(j.customer,''), p.project_access_id) AS customer
      FROM proposals p
      LEFT JOIN projects j ON j.access_id = p.project_access_id
     ORDER BY p.id DESC
  `).all();
}

// ---- Dev Roadmap tracker ----
export function getDevTasks() {
  // Incomplete first (by priority), completed sink to the bottom (most-recently-done first)
  return db.prepare(`
    SELECT * FROM dev_tasks
    ORDER BY done ASC,
             CASE WHEN done=0 THEN priority END ASC,
             CASE WHEN done=1 THEN done_at END DESC,
             id ASC
  `).all().map(r => ({ ...r }));
}
export function toggleDevTask(id, done) {
  db.prepare("UPDATE dev_tasks SET done=?, done_at=CASE WHEN ?=1 THEN datetime('now','localtime') ELSE NULL END WHERE id=?")
    .run(done ? 1 : 0, done ? 1 : 0, Number(id));
}
export function addDevTask({ category, title, detail, route, routeStatus }) {
  const info = db.prepare(
    "INSERT INTO dev_tasks (category, title, detail, route, route_status, priority, done, is_custom) VALUES (?,?,?,?,?,?,0,1)"
  ).run(
    String(category || "Custom").trim() || "Custom",
    String(title || "").trim() || "Untitled task",
    detail ? String(detail).trim() : null,
    route ? String(route).trim() : null,
    routeStatus || "missing",
    50
  );
  return { id: Number(info.lastInsertRowid) };
}
export function deleteDevTask(id) {
  // Only user-added custom tasks may be removed; seeded roadmap items are protected.
  db.prepare("DELETE FROM dev_tasks WHERE id=? AND is_custom=1").run(Number(id));
}

// ---- API key vault -------------------------------------------------------
// The single place third-party API keys live at runtime. Store wins over env,
// so a key pasted in Development ▸ API Keys overrides any .env value.
export function getSecret(key) {
  const k = String(key || "").trim();
  if (!k) return "";
  try {
    const row = db.prepare("SELECT value FROM app_secrets WHERE key=?").get(k);
    return row ? String(row.value) : "";
  } catch { return ""; }   // table not created yet (pre-restart) — fall back to env
}
// The value an integration should actually use: stored key first, then env.
export function secretValue(key) {
  return getSecret(key) || process.env[String(key || "").trim()] || "";
}
// Just the stored key NAMES (never values) — for safe diagnostics ("is this key saved, and under what
// exact name?") without exposing any secret.
export function listSecretKeys() {
  try { return db.prepare("SELECT key FROM app_secrets").all().map(r => String(r.key)); } catch { return []; }
}
export function setSecret(key, value, actorName) {
  const k = String(key || "").trim();
  const v = String(value ?? "");
  if (!k) return { ok: false, error: "Key name required." };
  if (!/^[A-Z0-9_]+$/.test(k)) return { ok: false, error: "Key name must be UPPER_SNAKE_CASE." };
  if (!v.trim()) return { ok: false, error: "Value required." };
  db.prepare(`
    INSERT INTO app_secrets (key, value, updated_at, updated_by) VALUES (?,?,datetime('now','localtime'),?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by
  `).run(k, v.trim(), actorName ? String(actorName) : null);
  return { ok: true };
}
export function deleteSecret(key) {
  db.prepare("DELETE FROM app_secrets WHERE key=?").run(String(key || "").trim());
  return { ok: true };
}

// Global SMS-2FA kill-switch. Default ON — an admin flips it OFF (stored in the vault) when Twilio is
// having problems, so people fall back to password login without waiting for a text that won't arrive.
export function loginTwoFactorEnabled() {
  const v = String(getSecret("LOGIN_2FA_ENABLED") || "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false");   // unset / anything else → enabled
}
export function setLoginTwoFactor(on, actorName) {
  return setSecret("LOGIN_2FA_ENABLED", on ? "on" : "off", actorName);
}

// ---- Identity / biometrics (Face ID + Driver's Licence library) ----------
// AES-256-GCM at rest for the stored photos. The key lives in the vault
// (BIOMETRIC_ENC_KEY); it's generated once on first use so a fresh deploy is
// self-provisioning. Losing the key makes stored photos unrecoverable — which
// is the point: the DB alone is not enough to see anyone's ID or face.
let _bioKey = null;
function biometricKey() {
  if (_bioKey) return _bioKey;
  let hex = secretValue("BIOMETRIC_ENC_KEY");
  if (!hex || hex.length < 64) {
    hex = randomBytes(32).toString("hex");
    try { setSecret("BIOMETRIC_ENC_KEY", hex, "system"); } catch {}
  }
  _bioKey = Buffer.from(hex.slice(0, 64), "hex");
  return _bioKey;
}
// "v1:<iv>:<tag>:<cipher>", all base64. Returns "" for empty input.
export function encBlob(plain) {
  const s = plain == null ? "" : String(plain);
  if (!s) return "";
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", biometricKey(), iv);
  const enc = Buffer.concat([c.update(s, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}
export function decBlob(blob) {
  const s = String(blob || "");
  if (!s.startsWith("v1:")) return "";
  try {
    const [, ivB, tagB, dataB] = s.split(":");
    const d = createDecipheriv("aes-256-gcm", biometricKey(), Buffer.from(ivB, "base64"));
    d.setAuthTag(Buffer.from(tagB, "base64"));
    return Buffer.concat([d.update(Buffer.from(dataB, "base64")), d.final()]).toString("utf8");
  } catch { return ""; }
}

const _jparse = (v, fb) => { try { return v ? JSON.parse(v) : fb; } catch { return fb; } };

export function logIdentityEvent(userId, { kind, detail, score, actor_role, actor_name } = {}) {
  db.prepare("INSERT INTO identity_events (user_id, kind, detail, score, actor_role, actor_name) VALUES (?,?,?,?,?,?)")
    .run(Number(userId) || null, kind || "event", detail == null ? null : String(detail),
         score == null ? null : Number(score), actor_role || null, actor_name || null);
}
export function getIdentityEvents(userId, limit = 100) {
  return db.prepare("SELECT * FROM identity_events WHERE user_id=? ORDER BY id DESC LIMIT ?")
    .all(Number(userId) || 0, Math.min(500, Math.max(1, limit)));
}

// Full row. Embeddings/fields/verdict come back parsed. Photos are decrypted
// ONLY when withImages is set — list views never pull them.
export function getUserIdentity(userId, { withImages = false } = {}) {
  const row = db.prepare("SELECT * FROM user_identity WHERE user_id=?").get(Number(userId) || 0);
  if (!row) return null;
  const out = {
    ...row,
    id_embedding: _jparse(row.id_embedding, null),
    face_embedding: _jparse(row.face_embedding, null),
    id_fields: _jparse(row.id_fields, null),
    id_verdict: _jparse(row.id_verdict, null),
    hasIdImage: !!row.id_image,
    hasFaceImage: !!row.face_image,
  };
  if (withImages) {
    out.id_image = decBlob(row.id_image);
    out.face_image = decBlob(row.face_image);
  } else {
    delete out.id_image; delete out.face_image;
  }
  return out;
}

// Decrypt a single stored photo on demand (for a gated thumbnail route).
export function getIdentityImage(userId, which) {
  const col = which === "face" ? "face_image" : "id_image";
  const row = db.prepare(`SELECT ${col} AS blob FROM user_identity WHERE user_id=?`).get(Number(userId) || 0);
  return row ? decBlob(row.blob) : "";
}

// Create/patch a user's identity row. Image fields in the patch are encrypted;
// array/object fields are JSON-encoded. Only provided keys are written.
export function upsertUserIdentity(userId, patch = {}, { actor_role, actor_name } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return null;
  db.prepare("INSERT INTO user_identity (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING").run(uid);
  const map = {
    status: (v) => String(v),
    id_type: (v) => String(v),
    id_image: (v) => encBlob(v),
    face_image: (v) => encBlob(v),
    id_embedding: (v) => JSON.stringify(v),
    face_embedding: (v) => JSON.stringify(v),
    id_fields: (v) => JSON.stringify(v),
    id_verdict: (v) => JSON.stringify(v),
    enroll_score: (v) => Number(v),
    consent_at: (v) => String(v),
    consent_version: (v) => String(v),
    enrolled_at: (v) => String(v),
  };
  const sets = [], vals = [];
  for (const k of Object.keys(map)) {
    if (patch[k] === undefined) continue;
    sets.push(`${k}=?`); vals.push(patch[k] === null ? null : map[k](patch[k]));
  }
  if (!sets.length && !patch.touch) return getUserIdentity(uid);
  sets.push("updated_at=datetime('now','localtime')");
  if (actor_name || actor_role) { sets.push("updated_by=?"); vals.push(actor_name || actor_role); }
  vals.push(uid);
  db.prepare(`UPDATE user_identity SET ${sets.join(", ")} WHERE user_id=?`).run(...vals);
  return getUserIdentity(uid);
}

export function setIdentityStatus(userId, status, { actor_role, actor_name } = {}) {
  const ok = ["unverified", "pending", "verified", "rejected"].includes(status);
  if (!ok) return null;
  const r = upsertUserIdentity(userId, { status }, { actor_role, actor_name });
  logIdentityEvent(userId, { kind: "status", detail: status, actor_role, actor_name });
  return r;
}

// Hard purge — biometrics must be deletable on request (admin action).
export function deleteUserIdentity(userId, { actor_role, actor_name } = {}) {
  const uid = Number(userId) || 0;
  db.prepare("DELETE FROM user_identity WHERE user_id=?").run(uid);
  logIdentityEvent(uid, { kind: "delete", detail: "identity purged", actor_role, actor_name });
  return { ok: true };
}

// The library view: one row per user with an identity, joined to the account.
// No photos, no embeddings — just what the admin libraries render.
export function listIdentities() {
  return db.prepare(`
    SELECT ui.user_id, ui.status, ui.id_type, ui.enroll_score, ui.enrolled_at, ui.consent_at,
           ui.updated_at,
           (ui.id_image IS NOT NULL)   AS has_id_image,
           (ui.face_image IS NOT NULL) AS has_face_image,
           ui.id_fields,
           u.name, u.email, u.role
    FROM user_identity ui JOIN users u ON u.id = ui.user_id
    ORDER BY (ui.status='verified') DESC, u.name
  `).all().map((r) => ({ ...r, id_fields: _jparse(r.id_fields, null) }));
}

// For the 1:N face login matcher: every enrolled user's face + ID embeddings.
// Vectors only — the raw photos never leave the DB for this.
export function listEnrolledFaces() {
  const map = (r) => ({
    user_id: r.user_id, status: r.status, name: r.name, role: r.role, email: r.email,
    face_embedding: _jparse(r.face_embedding, null),
    id_embedding: _jparse(r.id_embedding, null),
  });
  // Primary enrolled face (one per user)…
  const primary = db.prepare(`
    SELECT ui.user_id, ui.status, ui.face_embedding, ui.id_embedding, u.name, u.role, u.email
    FROM user_identity ui JOIN users u ON u.id = ui.user_id
    WHERE ui.face_embedding IS NOT NULL AND (u.disabled IS NULL OR u.disabled = 0)
  `).all().map(map);
  // …plus any additional faces (glasses/hat/claimed captures). Same user identity, different vector.
  const extra = db.prepare(`
    SELECT uf.user_id, ui.status, uf.embedding AS face_embedding, ui.id_embedding, u.name, u.role, u.email
    FROM user_faces uf JOIN users u ON u.id = uf.user_id JOIN user_identity ui ON ui.user_id = uf.user_id
    WHERE uf.embedding IS NOT NULL AND (u.disabled IS NULL OR u.disabled = 0)
  `).all().map(map);
  return primary.concat(extra);
}

// ---- multi-face + unauthorized captures ----
function _cosine(a, b) { if (!a || !b || a.length !== b.length) return -1;
  let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb); return d ? s / d : -1; }

// A user's additional faces (beyond the primary enrolment).
export function addUserFace(userId, embedding, image, source, actor) {
  db.prepare("INSERT INTO user_faces (user_id, embedding, image, source, added_by) VALUES (?,?,?,?,?)")
    .run(Number(userId), JSON.stringify(embedding), encBlob(image || ""), String(source || "manual"), String(actor || ""));
}
export function listUserFaces(userId) {
  return db.prepare("SELECT id, source, added_by, added_at, (image IS NOT NULL AND image != '') AS has_image FROM user_faces WHERE user_id=? ORDER BY id DESC")
    .all(Number(userId))
    .map((r) => ({ id: r.id, source: r.source, added_by: r.added_by, added_at: r.added_at, has_image: !!r.has_image }));
}
export function deleteUserFace(id) { db.prepare("DELETE FROM user_faces WHERE id=?").run(Number(id)); }
export function getUserFaceImage(id) { const r = db.prepare("SELECT image FROM user_faces WHERE id=?").get(Number(id)); return r ? decBlob(r.image) : ""; }

// Unauthorized capture parking lot (30-day retention).
function purgeUnauthorizedFaces() {
  db.prepare("DELETE FROM unauthorized_faces WHERE status!='claimed' AND captured_at < datetime('now','localtime','-30 days')").run();
}
export function recordUnauthorizedFace({ image, embedding, ip, bestUserId, bestName, bestScore }) {
  if (!image || !embedding) return;
  purgeUnauthorizedFaces();
  // Dedup a retry burst: skip if a near-identical face was parked in the last 10 minutes.
  const recent = db.prepare("SELECT embedding FROM unauthorized_faces WHERE status='pending' AND captured_at > datetime('now','localtime','-10 minutes')").all();
  for (const r of recent) { const v = _jparse(r.embedding, null); if (v && _cosine(v, embedding) > 0.9) return; }
  db.prepare("INSERT INTO unauthorized_faces (image, embedding, ip, best_user_id, best_name, best_score) VALUES (?,?,?,?,?,?)")
    .run(encBlob(image), JSON.stringify(embedding), String(ip || ""), bestUserId || null, bestName || null, bestScore == null ? null : Number(bestScore));
}
export function listUnauthorizedFaces(limit = 120) {
  purgeUnauthorizedFaces();
  return db.prepare("SELECT id, ip, best_user_id, best_name, best_score, status, captured_at FROM unauthorized_faces WHERE status='pending' ORDER BY id DESC LIMIT ?")
    .all(Number(limit))
    .map((r) => ({ id: r.id, ip: r.ip, best_user_id: r.best_user_id, best_name: r.best_name, best_score: r.best_score, status: r.status, captured_at: r.captured_at }));
}
export function unauthorizedCount() { purgeUnauthorizedFaces(); const r = db.prepare("SELECT COUNT(*) c FROM unauthorized_faces WHERE status='pending'").get(); return r?.c || 0; }
export function getUnauthorizedImage(id) { const r = db.prepare("SELECT image FROM unauthorized_faces WHERE id=?").get(Number(id)); return r ? decBlob(r.image) : ""; }
export function dismissUnauthorizedFace(id) { db.prepare("UPDATE unauthorized_faces SET status='dismissed' WHERE id=?").run(Number(id)); }
export function claimUnauthorizedFace(id, userId, actor) {
  const row = db.prepare("SELECT * FROM unauthorized_faces WHERE id=?").get(Number(id));
  if (!row) return { ok: false, error: "Not found" };
  const emb = _jparse(row.embedding, null); if (!emb) return { ok: false, error: "No embedding on this capture" };
  addUserFace(userId, emb, decBlob(row.image), "claimed", actor);
  db.prepare("UPDATE unauthorized_faces SET status='claimed', claimed_user_id=?, claimed_at=datetime('now','localtime') WHERE id=?").run(Number(userId), Number(id));
  const u = db.prepare("SELECT name FROM users WHERE id=?").get(Number(userId));
  logIdentityEvent(Number(userId), { kind: "face_added", detail: `Face added from an unauthorized capture${row.best_name ? ` (was nearest ${row.best_name})` : ""}`, score: row.best_score || null, actor_name: actor });
  return { ok: true, name: u?.name || null };
}

// ---- One-time enrolment invites ----
export function createEnrollInvite(userId, { createdBy, days = 7 } = {}) {
  const uid = Number(userId) || 0;
  if (!uid) return null;
  const token = randomBytes(18).toString("base64url");
  const expires_at = new Date(Date.now() + days * 86400000).toISOString();
  db.prepare("INSERT INTO enroll_invites (token, user_id, created_by, expires_at) VALUES (?,?,?,?)")
    .run(token, uid, createdBy || null, expires_at);
  return { token, user_id: uid, expires_at };
}
// Returns { user_id, name, valid, reason } — validity checked (unused + unexpired).
export function getEnrollInvite(token) {
  const row = db.prepare("SELECT * FROM enroll_invites WHERE token=?").get(String(token || ""));
  if (!row) return null;
  const u = db.prepare("SELECT name, role FROM users WHERE id=?").get(row.user_id);
  let valid = true, reason = "";
  if (row.used_at) { valid = false; reason = "used"; }
  else if (row.expires_at && new Date(row.expires_at) < new Date()) { valid = false; reason = "expired"; }
  return { user_id: row.user_id, name: u?.name || null, role: u?.role || null, valid, reason, expires_at: row.expires_at };
}
export function useEnrollInvite(token) {
  db.prepare("UPDATE enroll_invites SET used_at=datetime('now','localtime') WHERE token=? AND used_at IS NULL").run(String(token || ""));
}

export function identityStats() {
  const row = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status='verified' THEN 1 ELSE 0 END) AS verified,
      SUM(CASE WHEN status='pending'  THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN face_embedding IS NOT NULL THEN 1 ELSE 0 END) AS enrolled
    FROM user_identity
  `).get();
  return { total: row.total || 0, verified: row.verified || 0, pending: row.pending || 0, enrolled: row.enrolled || 0 };
}

// ---- Document library ----------------------------------------------------
export function createDocument({ doc_type, subject_name, doc_number, fields, score, access_id, captured_by }) {
  const info = db.prepare(
    "INSERT INTO documents (doc_type, subject_name, doc_number, fields, score, access_id, captured_by) VALUES (?,?,?,?,?,?,?)"
  ).run(
    String(doc_type || "").slice(0, 40),
    subject_name ? String(subject_name).slice(0, 200) : null,
    doc_number ? String(doc_number).slice(0, 80) : null,
    fields ? JSON.stringify(fields) : null,
    Number.isFinite(score) ? Math.round(score) : 0,
    access_id ? String(access_id).slice(0, 40) : null,
    captured_by ? String(captured_by).slice(0, 120) : null,
  );
  return { id: Number(info.lastInsertRowid) };
}
function rowToDoc(r) {
  let fields = {};
  try { fields = r.fields ? JSON.parse(r.fields) : {}; } catch { fields = {}; }
  return { ...r, fields };
}
export function listDocuments({ type, accessId, limit = 100 } = {}) {
  const where = [], args = [];
  if (type)     { where.push("doc_type = ?"); args.push(type); }
  if (accessId) { where.push("access_id = ?"); args.push(accessId); }
  const sql = "SELECT * FROM documents" + (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY captured_at DESC, id DESC LIMIT ?";
  return db.prepare(sql).all(...args, Math.min(Number(limit) || 100, 500)).map(rowToDoc);
}
// Free-text search across the denormalized columns + the raw fields JSON.
export function searchDocuments(q, { limit = 50 } = {}) {
  const term = String(q || "").trim();
  if (!term) return [];
  const like = "%" + term.replace(/[%_]/g, (m) => "\\" + m) + "%";
  return db.prepare(`
    SELECT * FROM documents
    WHERE subject_name LIKE ? ESCAPE '\\' OR doc_number LIKE ? ESCAPE '\\'
       OR fields LIKE ? ESCAPE '\\' OR doc_type LIKE ? ESCAPE '\\'
    ORDER BY captured_at DESC, id DESC LIMIT ?
  `).all(like, like, like, like, Math.min(Number(limit) || 50, 200)).map(rowToDoc);
}
export function getDocument(id) {
  const r = db.prepare("SELECT * FROM documents WHERE id=?").get(Number(id));
  return r ? rowToDoc(r) : null;
}
export function deleteDocument(id) {
  db.prepare("DELETE FROM documents WHERE id=?").run(Number(id));
  return { ok: true };
}
// Mask a value for display — never ship raw secrets to the browser.
function maskSecret(v) {
  const s = String(v || "");
  if (!s) return "";
  if (s.length <= 4) return "••••";
  return "••••••••" + s.slice(-4);
}
// Merge the known-integration registry with what's actually stored / in env,
// returning display-safe metadata only (masked value, source, timestamp).
// Keys the owner hid from the API-Keys list ("delete") — a JSON array in a reserved app_secrets row.
// Non-destructive: registry entries are declared in code, so hiding is restorable, not a real delete.
const DISMISSED_KEYS_ROW = "_DISMISSED_KEYS";   // JSON array: which keys are hidden/deleted
const DELETED_SECRETS_ROW = "_DELETED_SECRETS"; // JSON object {key: value}: archived values, so delete is recoverable
const RESERVED_SECRET_ROWS = new Set([DISMISSED_KEYS_ROW, DELETED_SECRETS_ROW]);
function _readJson(rowKey, fallback) {
  try { const r = db.prepare("SELECT value FROM app_secrets WHERE key=?").get(rowKey); return r?.value ? (JSON.parse(r.value) ?? fallback) : fallback; } catch { return fallback; }
}
function _writeJson(rowKey, obj) {
  db.prepare("INSERT INTO app_secrets (key, value, updated_at, updated_by) VALUES (?,?,datetime('now','localtime'),'system') ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .run(rowKey, JSON.stringify(obj));
}
export function getDismissedKeys() { const l = _readJson(DISMISSED_KEYS_ROW, []); return Array.isArray(l) ? l : []; }
function getDeletedSecrets() { const o = _readJson(DELETED_SECRETS_ROW, {}); return (o && typeof o === "object") ? o : {}; }

// "Delete" a key: archive its live value (recoverable) and remove it from the live vault so the app
// stops using it. Registry keys are code-declared, so this is a reversible hide, not a real delete.
export function dismissKey(key) {
  const k = String(key || "").trim();
  if (!k || RESERVED_SECRET_ROWS.has(k)) return { ok: false };
  const cur = db.prepare("SELECT value FROM app_secrets WHERE key=?").get(k);
  if (cur?.value != null) {
    const arch = getDeletedSecrets(); arch[k] = cur.value; _writeJson(DELETED_SECRETS_ROW, arch);
    db.prepare("DELETE FROM app_secrets WHERE key=?").run(k);
  }
  _writeJson(DISMISSED_KEYS_ROW, [...new Set([...getDismissedKeys(), k])]);
  return { ok: true };
}
// Restore a deleted key: re-store its archived value (if any) and un-hide it.
export function restoreKey(key) {
  const k = String(key || "").trim();
  const arch = getDeletedSecrets();
  if (arch[k] != null) {
    db.prepare("INSERT INTO app_secrets (key, value, updated_at, updated_by) VALUES (?,?,datetime('now','localtime'),'system') ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(k, String(arch[k]));
    delete arch[k]; _writeJson(DELETED_SECRETS_ROW, arch);
  }
  _writeJson(DISMISSED_KEYS_ROW, getDismissedKeys().filter(x => x !== k));
  return { ok: true };
}

const _SRC_RANK = { stored: 0, env: 1, none: 2 };
export function listSecretsMeta(registry = []) {
  let stored = [];
  try { stored = db.prepare("SELECT key, value, updated_at, updated_by FROM app_secrets").all(); } catch { stored = []; }
  const storedMap = new Map(stored.map(r => [r.key, r]));
  const dismissed = new Set(getDismissedKeys());
  const seen = new Set();
  const rows = [];
  const push = (key, meta) => {
    if (RESERVED_SECRET_ROWS.has(key)) return;   // internal bookkeeping rows, never user-facing keys
    const s = storedMap.get(key);
    const envVal = process.env[key] || "";
    const source = s ? "stored" : (envVal ? "env" : "none");
    const val = s ? s.value : envVal;
    rows.push({
      key,
      name: meta?.name || key,
      powers: meta?.powers || "",
      docs: meta?.docs || "",
      clientExposed: !!meta?.clientExposed,
      known: !!meta,
      source,
      masked: val ? maskSecret(val) : "",
      updated_at: s?.updated_at || null,
      updated_by: s?.updated_by || null,
      dismissed: dismissed.has(key),
    });
    seen.add(key);
  };
  for (const item of registry) push(item.key, item);
  // Any stored key that isn't in the registry (custom keys the user added)
  for (const r of stored) if (!seen.has(r.key)) push(r.key, null);
  // Deleted keys whose live value is gone still need a row so they show in the hidden section (restorable).
  for (const k of dismissed) if (!seen.has(k) && !RESERVED_SECRET_ROWS.has(k)) push(k, null);
  // Stored first, then env, then missing — each group A→Z by key.
  rows.sort((a, b) => (_SRC_RANK[a.source] - _SRC_RANK[b.source]) || a.key.localeCompare(b.key));
  return rows;
}

// ---- Archive / soft-delete system ----------------------------------------
// Every archivable entity declares its source table + how to summarize a row.
const ARCHIVABLE = {
  expense:   { table: "expenses",   label: (r) => r.description || "Expense", detail: (r) => [r.category, r.amount ? "$" + Number(r.amount).toLocaleString() : null].filter(Boolean).join(" · ") },
  user:      { table: "users",      label: (r) => r.name || r.email || r.username || "User", detail: (r) => r.role || "" },
  inventory: { table: "inventory",  label: (r) => r.name || "Inventory item", detail: (r) => [r.sku, r.quantity != null ? `qty ${r.quantity}` : null].filter(Boolean).join(" · ") },
  dev_task:  { table: "dev_tasks",  label: (r) => r.title || "Task", detail: (r) => r.category || "", guard: (r) => r.is_custom === 1 },
  payment:   { table: "project_payments", label: (r) => "$" + Number(r.amount || 0).toLocaleString() + " " + (r.kind || "payment"), detail: (r) => [r.project_access_id, r.method, r.source].filter(Boolean).join(" · ") },
  project:   { table: "projects",   label: (r) => r.customer || r.access_id || "Project", detail: (r) => [r.access_id, r.stage].filter(Boolean).join(" · ") },
  support:   { table: "support_articles", label: (r) => r.title || "Article", detail: (r) => r.category || "" },
};
const ARCHIVE_TABLES = new Set(Object.values(ARCHIVABLE).map((c) => c.table));

// Move a row into the archive, then remove it from its source table. Returns {ok}.
export function archiveAndDelete(entityType, id, actor) {
  const cfg = ARCHIVABLE[entityType];
  if (!cfg) throw new Error("Unknown archivable type: " + entityType);
  const row = db.prepare(`SELECT * FROM ${cfg.table} WHERE id=?`).get(Number(id));
  if (!row) return { ok: false, error: "Record not found." };
  if (cfg.guard && !cfg.guard(row)) return { ok: false, error: "This item is protected and cannot be deleted." };
  db.prepare(`INSERT INTO archive (entity_type, source_table, entity_id, label, detail, payload, archived_by_id, archived_by_name)
              VALUES (?,?,?,?,?,?,?,?)`)
    .run(entityType, cfg.table, Number(id), cfg.label(row) || "(untitled)", cfg.detail(row) || null,
         JSON.stringify(row), actor?.id ?? null, actor?.name ?? null);
  db.prepare(`DELETE FROM ${cfg.table} WHERE id=?`).run(Number(id));
  return { ok: true };
}

export function getArchives() {
  return db.prepare("SELECT id, entity_type, source_table, entity_id, label, detail, archived_by_name, archived_at FROM archive ORDER BY archived_at DESC, id DESC")
    .all().map((r) => ({ ...r }));
}
export function getArchiveCount() {
  return db.prepare("SELECT COUNT(*) AS n FROM archive").get().n;
}

// Re-insert an archived row back into its source table, then drop the archive entry.
export function restoreArchive(archiveId) {
  const a = db.prepare("SELECT * FROM archive WHERE id=?").get(Number(archiveId));
  if (!a) return { ok: false, error: "Archive entry not found." };
  if (!ARCHIVE_TABLES.has(a.source_table)) return { ok: false, error: "Unknown source table." };
  let payload;
  try { payload = JSON.parse(a.payload); } catch (_) { return { ok: false, error: "Corrupt archive payload." }; }
  const cols = Object.keys(payload);
  if (!cols.length) return { ok: false, error: "Empty archive payload." };
  const colSql = cols.map((c) => `"${c}"`).join(",");
  const ph = cols.map(() => "?").join(",");
  db.prepare(`INSERT OR REPLACE INTO ${a.source_table} (${colSql}) VALUES (${ph})`).run(...cols.map((c) => payload[c]));
  db.prepare("DELETE FROM archive WHERE id=?").run(Number(archiveId));
  return { ok: true, entityType: a.entity_type };
}

export function purgeArchive(archiveId) {
  db.prepare("DELETE FROM archive WHERE id=?").run(Number(archiveId));
  return { ok: true };
}
export function purgeAllArchives() {
  const n = getArchiveCount();
  db.prepare("DELETE FROM archive").run();
  return { ok: true, count: n };
}

// Archive ONE project by its access_id (soft/recoverable → /archives). The per-project counterpart
// to archiveCustomer — lets an admin remove a single job without touching the customer's others.
export function archiveProject(accessId, actor) {
  const row = db.prepare("SELECT id, customer, access_id FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId || "").trim());
  if (!row) return { ok: false, error: "Project not found." };
  const res = archiveAndDelete("project", row.id, actor);
  return res.ok ? { ok: true, customer: row.customer, access_id: row.access_id } : res;
}

// Merge two projects for the same customer/address into one. The SURVIVOR is the older project (lower id)
// — its access_id, stage, survey/mockup and active proposal are kept as-is. The other project's PROPOSALS
// (both parties' versions are preserved — the moved ones are renumbered after the survivor's max and marked
// superseded history, never overriding the survivor's active one), NOTES, FILES (media) and LOG move to the
// survivor; its signed PDFs follow. The merged shell is then archived (recoverable at /archives). Everything
// is one transaction. Returns { ok, survivor, merged, moved:{proposals,notes,files} }.
export function mergeProjects(aAccessId, bAccessId, actor) {
  const a = String(aAccessId || "").trim(), b = String(bAccessId || "").trim();
  if (!a || !b || a.toLowerCase() === b.toLowerCase()) return { ok: false, error: "Pick two different projects." };
  const pa = db.prepare("SELECT id, access_id, customer FROM projects WHERE access_id=? COLLATE NOCASE").get(a);
  const pb = db.prepare("SELECT id, access_id, customer FROM projects WHERE access_id=? COLLATE NOCASE").get(b);
  if (!pa || !pb) return { ok: false, error: "Project not found." };
  // Survivor = older project (lower row id). Keep its access_id.
  const [survivor, merged] = pa.id <= pb.id ? [pa, pb] : [pb, pa];
  const sId = survivor.access_id, mId = merged.access_id;
  let moved;
  try {
    db.exec("BEGIN");
    const maxRow = db.prepare("SELECT MAX(version) AS v FROM proposals WHERE project_access_id=? COLLATE NOCASE").get(sId);
    let nextV = (maxRow?.v || 0);
    const props = db.prepare("SELECT id FROM proposals WHERE project_access_id=? COLLATE NOCASE ORDER BY version ASC, id ASC").all(mId);
    for (const p of props) {
      nextV += 1;
      // Carried proposals are preserved as history — never active — so the survivor's own proposal stays
      // the working/published truth. The full signed/accepted record is kept intact for the audit trail.
      db.prepare("UPDATE proposals SET project_access_id=?, version=?, status='superseded', merged_from_project_id=? WHERE id=?")
        .run(sId, nextV, mId, p.id);
    }
    db.prepare("UPDATE sign_documents SET project_access_id=? WHERE project_access_id=? COLLATE NOCASE").run(sId, mId);
    const notes = db.prepare("UPDATE project_notes SET project_access_id=? WHERE project_access_id=? COLLATE NOCASE").run(sId, mId);
    const files = db.prepare("UPDATE media SET project_access_id=? WHERE project_access_id=? COLLATE NOCASE").run(sId, mId);
    db.prepare("UPDATE project_events SET project_access_id=? WHERE project_access_id=? COLLATE NOCASE").run(sId, mId);
    moved = { proposals: props.length, notes: notes.changes || 0, files: files.changes || 0 };
    db.exec("COMMIT");
    try { logProjectEvent(sId, { kind: "merge", label: `Merged project ${mId}${merged.customer ? ` (${merged.customer})` : ""} — ${moved.proposals} proposal version(s), ${moved.notes} note(s), ${moved.files} file(s)`, actor: actor?.name || "Office" }); } catch { /* log best-effort */ }
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    return { ok: false, error: "Merge failed: " + (e?.message || "unknown error") };
  }
  // Archive the merged shell after the move commits, so the survivor keeps everything even if this fails.
  const arch = archiveProject(mId, actor);
  return { ok: true, survivor: sId, merged: mId, moved, archived: !!arch?.ok };
}

// Duplicate a project for the SAME customer: a fresh project (new access_id, back at inquiry) with the
// source's contact + service + property, and its active proposal cloned in as a new DRAFT. Nothing on the
// source is touched. Returns { ok, access_id, from }.
export function duplicateProject(accessId, actor) {
  const p = getJobByAccessId(accessId);
  if (!p) return { ok: false, error: "Project not found." };
  let created;
  try {
    created = createLeadProject(p.contact_name || p.customer, p.contact_email, p.contact_phone, p.address,
      p.category || p.service_code, p.company_name, p.property_type,
      { customerId: p.customer_id || undefined, allowDuplicate: true });
  } catch (e) { return { ok: false, error: "Could not create the copy: " + (e?.message || "error") }; }
  const newId = created?.accessId;
  if (!newId) return { ok: false, error: "Could not create the copy." };
  // Preserve the exact service so the copy reads as the same job (createLeadProject re-derives the code).
  try { if (p.service_code) db.prepare("UPDATE projects SET service_code=? WHERE access_id=? COLLATE NOCASE").run(p.service_code, newId); } catch { /* keep the derived code */ }
  // cloneProposal's `actor` is a NAME string (stored as created_by_name/copied_by) — not the actor object.
  try { const src = getActiveProposal(accessId); if (src) cloneProposal({ sourceProposalId: src.id, destAccessId: newId, actor: actor?.name || "Office" }); } catch { /* copy without a proposal */ }
  try { logProjectEvent(newId, { kind: "create", label: `Duplicated from ${accessId}`, actor: actor?.name || "Office" }); } catch {}
  return { ok: true, access_id: newId, from: accessId };
}

// Likely-DUPLICATE projects: 2+ active projects for the SAME customer at the SAME address (normalized),
// where they're not all finished — i.e. a job probably entered twice (e.g. two "Fuel Hub Gas Station"
// leads), not legitimate repeat business (which uses a different address / a completed prior job). Used to
// flag merge candidates on the dashboard. Read-only. Returns [{ customer, address, projects:[...] }].
export function findLikelyDuplicateProjects(limit = 8) {
  const rows = db.prepare(
    "SELECT access_id, customer, customer_id, address, stage, service_code, created_at FROM projects " +
    "WHERE sandbox_of IS NULL AND ar_archived_at IS NULL AND (lost_at IS NULL OR lost_at='') ORDER BY id DESC"
  ).all().map(decorate);
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(st|street|ave|avenue|rd|road|blvd|suite|ste|unit|fl|floor)\b/g, "").replace(/\s+/g, " ").trim();
  const groups = new Map();
  for (const r of rows) {
    const addr = norm(r.address);
    if (!addr) continue;                                   // need an address to claim a duplicate
    const who = r.customer_id != null ? `c${r.customer_id}` : norm(r.customer);
    if (!who) continue;
    const key = `${who}|${addr}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ access_id: r.access_id, customer: r.customer, address: r.address, stage: r.stage, stageLabel: r.stageLabel || r.stage, created_at: r.created_at });
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    if (g.every((p) => p.stage === "completion")) continue;   // all finished → legitimate repeat jobs
    out.push({ customer: g[0].customer, address: g[0].address, projects: g });
  }
  return out.slice(0, limit);
}

// A "customer" is every project sharing a customer name — archive them all (soft/recoverable).
export function archiveCustomer(customerName, actor) {
  const rows = db.prepare("SELECT id FROM projects WHERE customer = ?").all(String(customerName));
  if (!rows.length) return { ok: false, error: "No projects for that customer." };
  let count = 0;
  for (const r of rows) if (archiveAndDelete("project", r.id, actor).ok) count++;
  return { ok: true, count };
}
// Wipe every project into the archive (recoverable) — the "start from scratch" action.
export function archiveAllProjects(actor) {
  const rows = db.prepare("SELECT id FROM projects").all();
  let count = 0;
  for (const r of rows) if (archiveAndDelete("project", r.id, actor).ok) count++;
  return { ok: true, count };
}

// ---- Proposal view tracking ----
export function recordProposalView(accessId, { role, name, ip }) {
  if (!accessId || !role) return;
  // Dedupe: don't log the same viewer (role+ip) more than once per 2 minutes.
  const recent = db.prepare(
    `SELECT id FROM proposal_views WHERE project_access_id=? AND viewer_role=?
       AND ifnull(ip,'')=ifnull(?,'') AND viewed_at > datetime('now','localtime','-2 minutes') LIMIT 1`
  ).get(String(accessId), role, ip || null);
  if (recent) return;
  db.prepare("INSERT INTO proposal_views (project_access_id, viewer_role, viewer_name, ip) VALUES (?,?,?,?)")
    .run(String(accessId), role, name || null, ip || null);
}
export function getProposalViews(accessId) {
  return db.prepare(
    "SELECT id, viewer_role, viewer_name, ip, geo, viewed_at FROM proposal_views WHERE project_access_id=? ORDER BY viewed_at DESC, id DESC LIMIT 200"
  ).all(String(accessId)).map((r) => ({ ...r }));
}

// Private / loopback / unroutable IPs never geolocate — don't waste an API call.
function isPrivateIp(ip) {
  const s = String(ip || "").trim();
  if (!s || s === "::1" || s === "127.0.0.1" || s.startsWith("::ffff:127.")) return true;
  if (s.startsWith("10.") || s.startsWith("192.168.") || s.startsWith("169.254.") || s.startsWith("fc") || s.startsWith("fd")) return true;
  const m = s.match(/^172\.(\d+)\./);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  return false;
}

// Resolve an IP to a short "City, Region, Country" label — IP-based (approximate), the same
// approach analytics tools use. Cached in ip_geo so each IP is looked up at most once. Returns
// "" for private IPs or on any failure (never throws, never blocks a page for long).
async function resolveIpGeo(ip) {
  if (isPrivateIp(ip)) return "";
  const cached = db.prepare("SELECT label FROM ip_geo WHERE ip=?").get(String(ip));
  if (cached) return cached.label || "";
  let label = "";
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,region,country,country_code`,
      { signal: AbortSignal.timeout(2500), cache: "no-store" });
    const d = await res.json();
    if (d && d.success) {
      label = [d.city, d.region, d.country_code || d.country].filter(Boolean).join(", ");
    }
  } catch { /* network/timeout — leave blank, we still cache the miss below */ }
  db.prepare("INSERT OR REPLACE INTO ip_geo (ip, label) VALUES (?,?)").run(String(ip), label);
  return label;
}

// Views list with location backfilled — call this from staff view paths only (customers never wait
// on a geo lookup). Resolves any rows missing geo, caches per IP, and writes the label back.
export async function getProposalViewsWithGeo(accessId) {
  const rows = getProposalViews(accessId);
  const need = rows.filter((r) => !r.geo && r.ip && !isPrivateIp(r.ip));
  const uniq = [...new Set(need.map((r) => r.ip))];
  const map = {};
  for (const ip of uniq) map[ip] = await resolveIpGeo(ip);
  for (const r of rows) {
    if (!r.geo && map[r.ip]) {
      r.geo = map[r.ip];
      db.prepare("UPDATE proposal_views SET geo=? WHERE id=?").run(r.geo, r.id);
    }
  }
  return rows;
}

// ---- Proposals (versioned; see table DDL in init) ----
// Active = newest non-superseded row for the project.
// Older proposals stored the preparer as their login email (created_by_name = "admin@…").
// Resolve it to the person's actual name for display — look the user up by email, and fall back
// to a title-cased local-part so a document never shows a raw email as the "Prepared by".
function resolvePreparerName(v) {
  const s = String(v || "").trim();
  if (!s || !s.includes("@")) return s;
  const u = getUserByEmail(s);
  if (u?.name) return u.name;
  const local = s.split("@")[0].replace(/[._-]+/g, " ").trim();
  return local.split(" ").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

// The STAFF WORKING proposal: the latest non-superseded row — the editable draft the moment one
// exists, else the published version. This is the staff editing workspace; it is NOT customer-facing.
export function getActiveProposal(accessId) {
  const r = db.prepare(
    "SELECT * FROM proposals WHERE project_access_id=? AND status != 'superseded' ORDER BY version DESC, id DESC LIMIT 1"
  ).get(String(accessId));
  return r ? { ...r, created_by_name: resolvePreparerName(r.created_by_name) } : null;
}
// Derive a published row's effective CONTRACTUAL status. `reviseProposal` overwrites the old
// published row's `status` to 'superseded' when it mints the next draft, but the acceptance /
// decline / signature fields on that row are preserved — so recover what the customer actually did.
function effectivePublishedStatus(r) {
  if (!r) return null;
  if (r.status !== "superseded") return r.status;
  let acc = []; try { acc = JSON.parse(r.accepted_options || "[]"); } catch { /* bad json */ }
  if (Array.isArray(acc) && acc.length) return "accepted";
  let decN = 0; try { decN = Object.keys(JSON.parse(r.declined_options || "{}")).length; } catch { /* bad json */ }
  if (decN) return "declined";
  return "sent";
}
// The PUBLISHED proposal: the latest version the customer has actually received (`sent_at` set). It
// stays the customer-facing contractual truth even after a newer working DRAFT supersedes it, until
// that draft is itself sent. Customer, portal, stage facts and contractual financials read THIS —
// never the staff working draft. Null when nothing has been sent yet (no contract). `status` is
// normalized back to the effective contractual state (a superseded-but-published row reports what
// the customer did, not 'superseded').
export function getPublishedProposal(accessId) {
  const r = db.prepare(
    "SELECT * FROM proposals WHERE project_access_id=? AND sent_at IS NOT NULL ORDER BY version DESC, id DESC LIMIT 1"
  ).get(String(accessId));
  if (!r) return null;
  return { ...r, status: effectivePublishedStatus(r), created_by_name: resolvePreparerName(r.created_by_name) };
}
// Phase 2: the "unsent changes" state — the staff working draft compared against the published version.
// Thin DB wrapper over the pure proposalChangeState (which reuses proposalFingerprint + proposalDiff).
// Read-only. Returns { hasUnsentChanges, publishedVersion, workingVersion, changeCount, structuredChanges,
// financialDelta }. The future "N unsent changes since Version X" footer reads this; nothing else changes.
export function getProposalChangeState(accessId) {
  return proposalChangeState(getPublishedProposal(accessId), getActiveProposal(accessId));
}
// The current (non-superseded) proposal per project, with its project — for the global search Proposals group.
export function listProposalsForSearch() {
  return db.prepare(`
    SELECT pr.id, pr.project_access_id, pr.status, pr.version, pr.signed_name, p.customer, p.address
    FROM proposals pr JOIN projects p ON p.access_id = pr.project_access_id
    WHERE pr.id = (SELECT x.id FROM proposals x WHERE x.project_access_id = pr.project_access_id
                    AND x.status != 'superseded' ORDER BY x.version DESC, x.id DESC LIMIT 1)
    ORDER BY pr.id DESC
  `).all().map((r) => ({ ...r }));
}
// The most recent version the customer actually SIGNED (frozen snapshot) — what a re-sign is
// compared against. Null when nothing was ever signed.
export function getLatestSignedVersion(accessId) {
  const r = db.prepare(
    "SELECT id, version, status, tax_rate, deposit_pct, signed_name, signed_at, signed_fingerprint, signed_payload, payload FROM proposals WHERE project_access_id=? AND signed_name IS NOT NULL ORDER BY version DESC, id DESC LIMIT 1"
  ).get(String(accessId));
  return r ? { ...r, payload: r.signed_payload || r.payload } : null;
}
// ---- Reuse a previous proposal (clone / import) --------------------------------------------------
export function getProposalById(id) {
  const r = db.prepare("SELECT * FROM proposals WHERE id=?").get(Number(id));
  return r ? { ...r } : null;
}
// Compact rows for the "Previous Project" picker: every project's latest non-superseded proposal,
// same-customer first, filtered by q (customer / project id / address / service / proposal #).
// No payload leaves this function — only counts and totals.
// `hint` = { customer, email, phone } for a project that doesn't exist yet (New Project form), so
// "From this customer" still groups correctly before creation.
export function listReusableProposals({ q = "", forAccessId = null, hint = null, limit = 30 } = {}) {
  const cur = forAccessId ? getJobByAccessId(forAccessId) : (hint && (hint.customerId || hint.customer || hint.email || hint.phone) ? { access_id: null, customer_id: hint.customerId || null, customer: hint.customer, contact_email: hint.email, contact_phone: hint.phone } : null);
  const like = `%${String(q || "").trim()}%`;
  const rows = db.prepare(`
    SELECT p.access_id, p.customer, p.customer_id, p.address, p.contact_email, p.contact_phone, p.service_code, p.property_type,
           pr.id, pr.version, pr.status, pr.payload, pr.tax_rate, pr.deposit_pct, pr.accepted_options, pr.signed_name, pr.signed_at, pr.sent_at, pr.updated_at, pr.created_at
      FROM proposals pr JOIN projects p ON p.access_id = pr.project_access_id
     WHERE pr.status != 'superseded'
       AND pr.id = (SELECT x.id FROM proposals x WHERE x.project_access_id = pr.project_access_id AND x.status != 'superseded' ORDER BY x.version DESC, x.id DESC LIMIT 1)
       AND (? = '' OR p.customer LIKE ? OR p.access_id LIKE ? OR p.address LIKE ? OR p.service_code LIKE ? OR ('PROP-' || printf('%04d', pr.id)) LIKE ?)
     ORDER BY COALESCE(pr.updated_at, pr.sent_at, pr.created_at) DESC LIMIT 200
  `).all(String(q || "").trim(), like, like, like, like, like);
  const norm = (s) => String(s || "").trim().toLowerCase();
  const digits = (s) => String(s || "").replace(/\D/g, "");
  const sameCustomer = (r) => !!cur && r.access_id !== cur.access_id && (
    (cur.customer_id != null && r.customer_id != null && Number(r.customer_id) === Number(cur.customer_id)) ||   // canonical link first
    (norm(r.customer) && norm(r.customer) === norm(cur.customer)) ||
    (norm(r.contact_email) && norm(r.contact_email) === norm(cur.contact_email)) ||
    (digits(r.contact_phone).length >= 7 && digits(r.contact_phone) === digits(cur.contact_phone)));
  const out = rows.filter((r) => r.access_id !== (cur?.access_id || null)).map((r) => {
    const s = summarizeProposalRow(r);
    return { proposalId: r.id, accessId: r.access_id, customer: r.customer, address: r.address || "", service: r.service_code || null, propertyType: r.property_type || null,
      status: s.status, version: s.version, items: s.items, total: s.total, signed: s.signed, date: s.date, sameCustomer: sameCustomer(r) };
  });
  out.sort((a, b) => (b.sameCustomer - a.sameCustomer) || String(b.date || "").localeCompare(String(a.date || "")));
  return out.slice(0, limit);
}
// Preview for one source proposal (options, counts, plan) — still no full payload to the client.
export function previewProposalForClone(proposalId) {
  const row = getProposalById(proposalId);
  if (!row) return null;
  const proj = getJobByAccessId(row.project_access_id);
  const addons = getApprovedAddons(row.project_access_id);
  return { ...summarizeProposalRow(row), accessId: row.project_access_id, customer: proj?.customer || row.project_access_id, service: proj?.service_code || null,
    address: proj?.address || "", addendums: addons.list.map((a) => ({ id: a.id, title: a.title, items: a.items.length, total: a.total })) };
}
// The canonical clone: a NEW draft on the destination project from a structured copy of the source.
// The source row is never touched. Refuses when the destination already has a proposal with content
// (revise that instead) — a clone must never silently replace someone's work.
export function cloneProposal({ sourceProposalId, destAccessId, options = {}, actor, includeInternal = false }) {
  const src = getProposalById(sourceProposalId);
  if (!src) return { error: "Source proposal not found." };
  const dest = getJobByAccessId(destAccessId);
  if (!dest) return { error: "Destination project not found." };
  if (String(src.project_access_id).toUpperCase() === String(destAccessId).toUpperCase()) return { error: "Choose a different project — this is the source." };
  const existing = getActiveProposal(destAccessId);
  if (existing && existing.status !== "draft") return { error: "This project already has a proposal — revise it instead." };
  let addendumItems = [];
  if (Array.isArray(options.addendumIds) && options.addendumIds.length) {
    const addons = getApprovedAddons(src.project_access_id);
    addendumItems = addons.list.filter((a) => options.addendumIds.includes(a.id)).flatMap((a) => a.items.map((it) => ({ name: it.name, qty: it.qty, price: it.price })));
  }
  const payload = clonePayload(src.payload, { ...options, includeInternal, addendumItems });
  const json = JSON.stringify(payload);
  const taxRate = options.includePaymentPlan === false ? 0 : (+src.tax_rate || 0);
  const depositPct = options.includePaymentPlan === false ? 50 : (+src.deposit_pct || 50);
  const stamp = { copied_from_proposal_id: src.id, copied_from_project_id: src.project_access_id, copied_by: actor || null };
  if (existing) {   // an EMPTY draft (no line items) is replaced in place
    let hasItems = false;
    try { hasItems = (JSON.parse(existing.payload).options || []).some((o) => (o.services || []).some((s) => (s.items || []).length)); } catch {}
    if (hasItems) return { error: "This project already has a draft with line items — copy into a blank draft." };
    db.prepare("UPDATE proposals SET payload=?, tax_rate=?, deposit_pct=?, copied_from_proposal_id=?, copied_from_project_id=?, copied_by=?, copied_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?")
      .run(json, taxRate, depositPct, stamp.copied_from_proposal_id, stamp.copied_from_project_id, stamp.copied_by, existing.id);
  } else {
    db.prepare("INSERT INTO proposals (project_access_id, version, payload, tax_rate, deposit_pct, created_by_name, copied_from_proposal_id, copied_from_project_id, copied_by, copied_at) VALUES (?,?,?,?,?,?,?,?,?,datetime('now','localtime'))")
      .run(String(destAccessId), 1, json, taxRate, depositPct, actor || null, stamp.copied_from_proposal_id, stamp.copied_from_project_id, stamp.copied_by);
  }
  logProjectEvent(destAccessId, { kind: "create", label: `Proposal created from ${src.project_access_id} (PROP-${String(src.id).padStart(4, "0")} v${src.version})`, actor: actor || null });
  return { proposal: getActiveProposal(destAccessId), source: { proposalId: src.id, accessId: src.project_access_id, version: src.version } };
}
// ---- Sandbox ("Demo") projects -----------------------------------------------------------------------
// An admin-only throwaway COPY of a project, so the product can be walked through as any role with every
// action behaving for real. See lib/sandbox.js for the full rationale and the table lists. Three rules
// hold this together and must not be loosened:
//   • the copy is a real project row, so no tool, signature or payment needs a "pretend" code path;
//   • it is stamped source='journey-test' + a @journey-test.local contact, the two checks isDemoProject()
//     reads, so no customer email can physically leave for it;
//   • sandbox_of is set, which is what hides it from every list and permits discarding it.
// Nothing here ever writes to the SOURCE project.

// Copy a project row column-for-column. The column list is read from the live schema rather than typed
// out, so a column added to `projects` next month is carried into the demo automatically instead of
// silently reverting to its default in every sandbox.
// Copy the source project's work order into the sandbox, remapping every child row onto the NEW wo id.
// Runs inside the caller's transaction (no BEGIN/COMMIT here) so a failure rolls the whole demo back.
// What travels and what doesn't is decided in lib/sandbox.js — the short version is: the document and its
// line states do, the crew's signatures, time and pay do not.
function copySandboxWorkOrder(sourceAccessId, accessId) {
  const src = db.prepare("SELECT * FROM wo WHERE project_access_id = ? ORDER BY id").all(String(sourceAccessId));
  if (!src.length) return 0;
  const woCols = db.prepare("PRAGMA table_info(wo)").all().map((c) => c.name).filter((c) => c !== "id");
  const insWo = db.prepare(`INSERT INTO wo (${woCols.join(",")}) VALUES (${woCols.map(() => "?").join(",")})`);
  let copied = 0;
  for (const row of src) {
    insWo.run(...woCols.map((c) => (c === "project_access_id" ? accessId : (row[c] ?? null))));
    const newWoId = Number(db.prepare("SELECT last_insert_rowid() AS id").get().id);
    for (const { table, key } of SANDBOX_WO_COPY_TABLES) {
      let cols;
      try { cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).filter((c) => c !== "id"); }
      catch { continue; }                                    // table not in this schema yet
      if (!cols.includes(key)) continue;
      const kids = db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(row.id);
      if (!kids.length) continue;
      const ins = db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
      for (const k of kids) ins.run(...cols.map((c) => (c === key ? newWoId : (k[c] ?? null))));
    }
    copied += 1;
  }
  return copied;
}

export function createSandboxProject(sourceAccessId, actor = null) {
  const src = getJobByAccessId(sourceAccessId);
  if (!src) return { error: "Project not found." };
  if (src.sandbox_of) return { error: "This is already a demo — discard it and start a new one." };

  const cols = db.prepare("PRAGMA table_info(projects)").all().map((c) => c.name);
  // Identity, timestamps and the sandbox stamp itself are set explicitly below, never copied.
  // `portal_version` is NOT carried: a demo exists to show the product as it is now, so it is pinned to
  // the current customer portal rather than inheriting a per-project "v1" override (or a global flag that
  // happens to be off) and quietly demoing the legacy deck. Everything else is copied as-is.
  const skip = new Set(["id", "access_id", "created_at", "customer", "contact_email", "source",
                        "portal_version", "sandbox_of", "sandbox_at", "sandbox_by"]);
  const carry = cols.filter((c) => !skip.has(c));

  // Same id shape as a real project (A + 2-letter service + base36) — downstream code parses that format
  // (document filenames take the last 4), so a "DEMO…" id would break those. The [DEMO] name tag and the
  // sandbox_of column are what mark it, not the id.
  const svc = String(src.service_code || "MX").slice(0, 2).toUpperCase();
  let accessId = "";
  for (let i = 0; i < 40 && !accessId; i++) {
    // .toString(36) on the NUMBER — String(n).toString(36) is a no-op that returns the decimal digits
    // and yields a 6-7 character id, breaking the 4-character tail that document filenames rely on.
    const cand = `A${svc}${Math.floor(Math.random() * 1679615).toString(36).toUpperCase().padStart(4, "0")}`;
    if (!db.prepare("SELECT id FROM projects WHERE access_id = ?").get(cand)) accessId = cand;
  }
  if (!accessId) return { error: "Could not allocate a demo id — try again." };

  // node:sqlite has no db.transaction() wrapper (that is better-sqlite3) — this codebase drives
  // BEGIN/COMMIT/ROLLBACK explicitly, so a half-copied demo can never be left behind.
  db.exec("BEGIN");
  try {
    const names = ["access_id", "customer", "contact_email", "source", "portal_version",
                   "sandbox_of", "sandbox_at", "sandbox_by", ...carry];
    const values = [accessId, tagSandboxName(src.company_name || src.customer), sandboxEmail(accessId),
                    SANDBOX_SOURCE, "v2",
                    String(sourceAccessId), new Date().toISOString(), actor || null,
                    ...carry.map((c) => src[c] ?? null)];
    db.prepare(`INSERT INTO projects (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...values);

    // Per-project content the demo starts WITH (built survey/mockup, the proposal versions, sign-offs).
    // Everything else — payments, events, work orders, issues — starts empty: those are things you go and
    // do inside the demo. Column lists come from the schema for the same reason as above.
    for (const { table, key } of SANDBOX_COPY_TABLES) {
      const tcols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).filter((c) => c !== "id");
      if (!tcols.includes(key)) continue;
      const rows = db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(String(sourceAccessId));
      if (!rows.length) continue;
      const ins = db.prepare(`INSERT INTO ${table} (${tcols.join(",")}) VALUES (${tcols.map(() => "?").join(",")})`);
      for (const r of rows) ins.run(...tcols.map((c) => (c === key ? accessId : (r[c] ?? null))));
    }
    // The work order can't ride that loop: its children hang off `wo.id`, not the project id, so the new
    // parent's id has to be threaded through them.
    copySandboxWorkOrder(sourceAccessId, accessId);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    return { error: `Could not create the demo: ${e?.message || e}` };
  }

  try { logProjectEvent(accessId, { kind: "create", label: `Demo copy of ${sourceAccessId}`, actor: actor || null }); } catch {}
  return { ok: true, accessId, sourceAccessId: String(sourceAccessId) };
}

// Discard a sandbox: the row and every child row keyed to it. Guarded on sandbox_of so this can never be
// pointed at a real project — the one place in this codebase that deletes a project outright, and it is
// only ever reachable for a copy that exists to be thrown away.
export function discardSandboxProject(accessId) {
  const p = getJobByAccessId(accessId);
  if (!p) return { error: "Demo not found." };
  if (!p.sandbox_of) return { error: "Not a demo — refusing to delete a real project." };
  db.exec("BEGIN");
  try {
    // wo children key on wo.id, so resolve those ids BEFORE the parent row goes — otherwise every line,
    // check-in, day log and signature the demo accrued is orphaned in the table for good.
    try {
      const woIds = db.prepare("SELECT id FROM wo WHERE project_access_id = ?").all(String(accessId)).map((r) => r.id);
      for (const woId of woIds) {
        for (const t of SANDBOX_WO_CHILD_TABLES) {
          try { db.prepare(`DELETE FROM ${t} WHERE wo_id = ?`).run(woId); } catch { /* table not in this schema */ }
        }
      }
    } catch { /* no wo table yet */ }
    for (const [table, key] of SANDBOX_CHILD_TABLES) {
      try { db.prepare(`DELETE FROM ${table} WHERE ${key} = ?`).run(String(accessId)); } catch { /* table/column may not exist yet */ }
    }
    db.prepare("DELETE FROM projects WHERE access_id = ? AND sandbox_of IS NOT NULL").run(String(accessId));
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    return { error: `Could not discard the demo: ${e?.message || e}` };
  }
  return { ok: true, sourceAccessId: p.sandbox_of };
}

// Every sandbox an admin has left lying around, newest first — for a "your demos" list / cleanup.
export function listSandboxProjects() {
  return db.prepare("SELECT access_id, customer, sandbox_of, sandbox_at, sandbox_by, stage FROM projects WHERE sandbox_of IS NOT NULL ORDER BY sandbox_at DESC").all();
}

// Path B: a reviewed extraction becomes a fresh draft (same guard as the clone).
export function createProposalFromImport({ destAccessId, payload, taxRate = 0, depositPct = 50, mediaId = null, actor }) {
  const dest = getJobByAccessId(destAccessId);
  if (!dest) return { error: "Project not found." };
  const existing = getActiveProposal(destAccessId);
  if (existing && existing.status !== "draft") return { error: "This project already has a proposal — revise it instead." };
  const json = JSON.stringify(payload);
  if (existing) {
    let hasItems = false;
    try { hasItems = (JSON.parse(existing.payload).options || []).some((o) => (o.services || []).some((s) => (s.items || []).length)); } catch {}
    if (hasItems) return { error: "This project already has a draft with line items." };
    db.prepare("UPDATE proposals SET payload=?, tax_rate=?, deposit_pct=?, import_source_media_id=?, imported_at=datetime('now','localtime'), copied_by=?, updated_at=datetime('now','localtime') WHERE id=?")
      .run(json, +taxRate || 0, +depositPct || 50, mediaId, actor || null, existing.id);
  } else {
    db.prepare("INSERT INTO proposals (project_access_id, version, payload, tax_rate, deposit_pct, created_by_name, import_source_media_id, imported_at, copied_by) VALUES (?,?,?,?,?,?,?,datetime('now','localtime'),?)")
      .run(String(destAccessId), 1, json, +taxRate || 0, +depositPct || 50, actor || null, mediaId, actor || null);
  }
  logProjectEvent(destAccessId, { kind: "create", label: "Proposal created from an imported document", actor: actor || null });
  return { proposal: getActiveProposal(destAccessId) };
}
export function getProposalHistory(accessId) {
  return db.prepare("SELECT id, version, status, sent_at, sent_by_name, selected_option, updated_at, created_by_name, signed_name, signed_at, signed_fingerprint FROM proposals WHERE project_access_id=? ORDER BY version DESC")
    .all(String(accessId)).map((r) => ({ ...r }));
}
// One full version row (payload + signed_payload included) — feeds the read-only version snapshot. Staff
// actions only; callers sanitize through lib/proposal-version-snapshot.js before anything leaves the server.
export function getProposalVersionRow(accessId, version) {
  const r = db.prepare("SELECT * FROM proposals WHERE project_access_id=? AND version=?").get(String(accessId), +version || 0);
  return r ? { ...r } : null;
}

// ---- PCP (Performance Credit Program) ----
// Customer acknowledges the PCP agreement in one click — records their signature + issues
// an agreement number. Leaves the credit itself PENDING until admin finalizes at payment.
export function approvePcpAgreement(accessId, name, signatureData) {
  const cur = getPublishedProposal(accessId);   // customer approves PCP on the published version (Phase 3)
  if (!cur) return null;
  const agrNo = cur.pcp_agreement_no || ("AGR-PCP-" + String(cur.id).padStart(4, "0"));
  db.prepare(`UPDATE proposals SET pcp_agreed_at=datetime('now','localtime'), pcp_agreed_sig=?, pcp_agreement_no=?,
              pcp_status=COALESCE(NULLIF(pcp_status,''),'pending'), updated_at=datetime('now','localtime') WHERE id=?`)
    .run(signatureData || name || null, agrNo, cur.id);
  return getPublishedProposal(accessId);
}
// Admin/manager correction: void the customer's PCP agreement signature so it can be re-approved.
// Record preserved (agreement number kept); only the signature + agreed timestamp are cleared.
export function voidPcpAgreement(accessId) {
  const cur = getPublishedProposal(accessId);   // PCP state lives on the published version (pairs with approvePcpAgreement)
  if (!cur) return null;
  db.prepare("UPDATE proposals SET pcp_agreed_at=NULL, pcp_agreed_sig=NULL, updated_at=datetime('now','localtime') WHERE id=?").run(cur.id);
  return getPublishedProposal(accessId);
}
// Admin finalizes / adjusts the discretionary credit at the payment stage (status + grant source).
export function finalizePcp(accessId, { status, grantSource } = {}) {
  const cur = getPublishedProposal(accessId);   // PCP credit is a fact of the published contract
  if (!cur) return null;
  const st = ["pending", "approved"].includes(status) ? status : (cur.pcp_status || "pending");
  const gs = grantSource != null ? String(grantSource) : cur.pcp_grant_source;
  if (st === "approved") {
    db.prepare("UPDATE proposals SET pcp_status='approved', pcp_grant_source=?, pcp_approved_at=COALESCE(pcp_approved_at, datetime('now','localtime')), updated_at=datetime('now','localtime') WHERE id=?").run(gs, cur.id);
  } else {
    db.prepare("UPDATE proposals SET pcp_status=?, pcp_grant_source=?, updated_at=datetime('now','localtime') WHERE id=?").run(st, gs, cur.id);
  }
  return getPublishedProposal(accessId);
}
// Every active proposal carrying a PCP credit — raw rows for the ledger page (amounts computed there).
export function getPcpLedger() {
  return db.prepare(`
    SELECT pr.id, pr.project_access_id, pr.payload, pr.tax_rate, pr.deposit_pct, pr.selected_option,
           pr.pcp_status, pr.pcp_agreed_at, pr.pcp_agreement_no, pr.pcp_grant_source, pr.pcp_approved_at,
           pr.status AS proposal_status, pr.updated_at,
           p.customer, p.stage
    FROM proposals pr
    LEFT JOIN projects p ON p.access_id = pr.project_access_id COLLATE NOCASE
    WHERE pr.status != 'superseded'
    ORDER BY pr.updated_at DESC
  `).all().map((r) => ({ ...r }));
}
// Insert a fresh draft, or update the payload of the current draft in place.
// Sent rows are immutable — callers must reviseProposal() first.
export function saveProposalDraft(accessId, { payload, taxRate, depositPct, expectedUpdatedAt }, byName) {
  const cur = getActiveProposal(accessId);
  const json = JSON.stringify(payload);
  if (cur && cur.status === "draft") {
    // Optimistic concurrency (Phase 5): if the caller loaded an OLDER copy of the draft than what is
    // stored (two tabs / two users editing), reject instead of silently clobbering the other edit. The
    // caller re-fetches and retries. No expectedUpdatedAt ⇒ no check (back-compat, last-write-wins).
    if (expectedUpdatedAt != null && cur.updated_at != null && String(cur.updated_at) !== String(expectedUpdatedAt)) {
      return { conflict: true, updated_at: cur.updated_at };
    }
    db.prepare("UPDATE proposals SET payload=?, tax_rate=?, deposit_pct=?, updated_at=datetime('now','localtime') WHERE id=?")
      .run(json, +taxRate || 0, +depositPct || 0, cur.id);
    return getActiveProposal(accessId);
  }
  if (cur && cur.status !== "draft") return null; // must revise first
  db.prepare("INSERT INTO proposals (project_access_id, version, payload, tax_rate, deposit_pct, created_by_name) VALUES (?,?,?,?,?,?)")
    .run(String(accessId), 1, json, +taxRate || 0, +depositPct || 0, byName || null);
  return getActiveProposal(accessId);
}
// Update ONLY the technician pricing on the active proposal, in place — no version bump,
// works even on a sent/accepted row. `techMap` is { itemId: techPrice }. Internal admin edit;
// the customer-facing payload (names, qty, customer price) is left untouched.
export function setProposalTechPricing(accessId, techMap) {
  const cur = getActiveProposal(accessId);
  if (!cur) return null;
  let payload;
  try { payload = JSON.parse(cur.payload); } catch { return null; }
  const apply = (it) => {
    if (it.id in techMap) it.techPrice = Math.max(0, Math.min(1000000, +techMap[it.id] || 0));
    (it.sub || []).forEach((x) => { if (x.id in techMap) x.techPrice = Math.max(0, Math.min(1000000, +techMap[x.id] || 0)); });
  };
  (payload.options || []).forEach((o) => (o.services || []).forEach((s) => (s.items || []).forEach(apply)));
  db.prepare("UPDATE proposals SET payload=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(JSON.stringify(payload), cur.id);
  return getActiveProposal(accessId);
}
export function markProposalSent(accessId, byName) {
  const cur = getActiveProposal(accessId);
  if (!cur || cur.status !== "draft") return null;
  db.prepare("UPDATE proposals SET status='sent', sent_at=datetime('now','localtime'), sent_by_name=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(byName || null, cur.id);
  // Phase 3: publishing this version makes it the new published truth, so any open signing session bound
  // to an EARLIER version is now stale — void it (the signer is sent back to review the revision). This is
  // the moment the published content actually changed, not when the draft was first minted (reviseProposal).
  db.prepare("UPDATE sign_sessions SET state='void', void_reason='revised' WHERE project_access_id=? AND proposal_id != ? AND state='open'")
    .run(String(accessId), cur.id);
  return getActiveProposal(accessId);
}
// Office finalizes the auto-created work order (payout reviewed) — this is what lets a tech accept
// it. `on=false` re-opens it for edits (clears the stamp). No-op if there's no proposal.
export function setWorkOrderFinalized(accessId, on, byName) {
  const cur = getPublishedProposal(accessId);   // the WO is finalized against the published version (Phase 5)
  if (!cur) return null;
  if (on) {
    // Freeze the work order to THIS published version. wo_finalized_at IS the freeze marker: a later
    // proposal revision won't move the WO until an admin re-finalizes. Keep exactly one frozen version by
    // clearing the stamp on all others.
    db.prepare("UPDATE proposals SET wo_finalized_at=NULL, wo_finalized_by=NULL WHERE project_access_id=? AND id != ?").run(String(accessId), cur.id);
    db.prepare("UPDATE proposals SET wo_finalized_at=datetime('now','localtime'), wo_finalized_by=?, updated_at=datetime('now','localtime') WHERE id=?").run(byName || null, cur.id);
  } else {
    db.prepare("UPDATE proposals SET wo_finalized_at=NULL, wo_finalized_by=NULL, updated_at=datetime('now','localtime') WHERE id=?").run(cur.id);
  }
  return getPublishedProposal(accessId);
}
// The proposal version the WORK ORDER is built from: the finalized (frozen) version if the office has
// finalized one, else the published version. So once a WO is finalized against a version, a later
// proposal revision never silently changes the technician's scope/payout — the WO stays frozen until an
// admin re-finalizes. (Phase 5: work-order freeze.) Tech reads + the WO PDF + accept/void resolve this.
export function getWorkOrderProposal(accessId) {
  const frozen = db.prepare(
    "SELECT * FROM proposals WHERE project_access_id=? AND wo_finalized_at IS NOT NULL ORDER BY version DESC, id DESC LIMIT 1"
  ).get(String(accessId));
  if (frozen) return { ...frozen, status: effectivePublishedStatus(frozen), created_by_name: resolvePreparerName(frozen.created_by_name) };
  return getPublishedProposal(accessId);
}
// Clone the sent/changes_requested version into a new editable draft; supersede the old row.
// Mint the next version: clone payload → v+1 (a fresh unsigned DRAFT), mark the old row superseded.
// This is the ONE "mint → void → re-lock" primitive — the new draft carries no signature/acceptance,
// so every downstream gate that trusted the old signature re-locks automatically. The signed row stays
// immutable in history. opts.note seeds the new draft's change_note (what the customer/admin wants
// changed); opts.carryFlags carries the customer's per-line request flags forward for the author.
// Returns { proposal, fromVersion, wasSigned } so the caller can log who/when/from-which-version.
export function reviseProposal(accessId, byName, opts = {}) {
  const cur = getActiveProposal(accessId);
  if (!cur || cur.status === "draft") return { proposal: cur, fromVersion: cur?.version || null, wasSigned: false };
  const note  = opts.note != null ? String(opts.note).slice(0, 2000) : (cur.change_note || null);
  const flags = opts.carryFlags ? (cur.customer_flags || null) : null;
  db.prepare("INSERT INTO proposals (project_access_id, version, payload, tax_rate, deposit_pct, created_by_name, change_note, customer_flags) VALUES (?,?,?,?,?,?,?,?)")
    .run(String(accessId), cur.version + 1, cur.payload, cur.tax_rate, cur.deposit_pct, byName || null, note, flags);
  db.prepare("UPDATE proposals SET status='superseded', updated_at=datetime('now','localtime') WHERE id=?").run(cur.id);
  // Phase 3: minting a working DRAFT must NOT cancel a valid signing session on the published version —
  // the customer keeps signing what they received. The session is invalidated only when a revision is
  // actually PUBLISHED (markProposalSent), which moves the published row. (Was: voided here at mint time.)
  return { proposal: getActiveProposal(accessId), fromVersion: cur.version, wasSigned: !!cur.signed_name };
}
// Cancel an in-progress revision: discard the unsent working DRAFT and restore the last published version
// as the active proposal — i.e. roll back to exactly what the customer last received. Only valid when a
// published version exists AND a separate unsent draft sits above it (reviseProposal minted v+1 and marked
// the published row 'superseded'); a brand-new, never-sent draft has nothing to revert to. The published
// row's acceptance/decline fields were preserved, so we restore its effective contractual status. Nothing
// customer-facing changes (the draft was never visible), and no signing session is touched (the published
// version the customer may be signing is untouched).
export function cancelRevision(accessId) {
  const published = getPublishedProposal(accessId);
  if (!published) return { ok: false, error: "Nothing has been sent yet — there's no revision to cancel." };
  const working = getActiveProposal(accessId);
  if (!working || working.id === published.id || working.status !== "draft" || working.version <= published.version) {
    return { ok: false, error: "No unsent revision to cancel." };
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    // Remove every unsent working draft above the published version (normally exactly one).
    db.prepare("DELETE FROM proposals WHERE project_access_id=? AND status='draft' AND version > ?").run(String(accessId), published.version);
    // Un-supersede the published row back to what the customer actually did (sent / accepted / declined).
    db.prepare("UPDATE proposals SET status=?, updated_at=datetime('now','localtime') WHERE id=?").run(published.status || "sent", published.id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, proposal: getPublishedProposal(accessId) };
}
// Accepting and declining are tracked as two INDEPENDENT per-option sets so a customer can
// accept Option A while declining Option B without one undoing the other:
//   accepted_options  = ["A", ...]           (JSON array)
//   declined_options  = { "B": "reason", … } (JSON object → per-option decline reason)
// The proposal-level status is "accepted" when ≥1 option is accepted, else "declined" when
// ≥1 is declined, else "sent". selected_option mirrors the first accepted for back-compat.
function _readOptSets(cur) {
  let acc; try { acc = JSON.parse(cur.accepted_options || "[]"); } catch { acc = []; }
  if (!Array.isArray(acc)) acc = [];
  let dec; try { dec = JSON.parse(cur.declined_options || "{}"); } catch { dec = {}; }
  if (!dec || typeof dec !== "object" || Array.isArray(dec)) dec = {};
  return { acc, dec };
}
function _writeOptSets(cur, acc, dec) {
  const any = acc.length > 0;
  const anyDec = Object.keys(dec).length > 0;
  let status = any ? "accepted" : (anyDec ? "declined" : "sent");
  // If a newer working draft already supersedes this published row, KEEP the supersession marker — the
  // acceptance/decline is still recorded in accepted_options/declined_options, and getPublishedProposal
  // recovers the effective contractual status from them. (Phase 3: never un-supersede on a customer write.)
  if (status !== "superseded" && db.prepare("SELECT 1 FROM proposals WHERE project_access_id=? AND version > ?").get(cur.project_access_id, cur.version)) status = "superseded";
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  const firstReason = anyDec ? String(Object.values(dec)[0] || "") : null;
  // Acceptance starts (or preserves) the 30-day signature clock; un-accepting clears it. A re-toggle while
  // already accepted keeps the original deadline (accepting a 2nd option must not extend the window).
  const deadline = any ? (cur.signature_deadline || new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19).replace("T", " ")) : null;
  db.prepare("UPDATE proposals SET accepted_options=?, declined_options=?, selected_option=?, selected_at=?, status=?, declined_reason=?, declined_at=?, signature_deadline=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(JSON.stringify(acc), JSON.stringify(dec), any ? acc[0] : null, any ? now : null,
      status, firstReason, anyDec ? now : null, deadline, cur.id);
  return getPublishedProposal(accessId_of(cur));
}
function accessId_of(cur) { return cur.project_access_id; }
// Toggle an option in the ACCEPTED set. Accepting also clears any prior decline of that same option.
export function selectProposalOption(accessId, optKey) {
  const cur = getPublishedProposal(accessId);   // the customer accepts the PUBLISHED version they received (Phase 3)
  if (!cur || !["sent", "changes_requested", "accepted", "declined"].includes(cur.status)) return null;
  const { acc, dec } = _readOptSets(cur);
  const k = String(optKey);
  const i = acc.indexOf(k);
  if (i >= 0) acc.splice(i, 1);          // un-accept
  else { acc.push(k); delete dec[k]; }   // accept → drop any decline of the same option
  return _writeOptSets(cur, acc, dec);
}
// Toggle an option in the DECLINED set (per option, with a reason). Declining also removes that
// option from the accepted set, but leaves every OTHER accepted option untouched.
export function declineOption(accessId, optKey, reason) {
  const cur = getPublishedProposal(accessId);   // customer decides on the PUBLISHED version (Phase 3)
  if (!cur || !["sent", "changes_requested", "accepted", "declined"].includes(cur.status)) return null;
  const { acc, dec } = _readOptSets(cur);
  const k = String(optKey);
  if (dec[k] !== undefined) delete dec[k];              // un-decline
  else { dec[k] = String(reason || "").slice(0, 300); const i = acc.indexOf(k); if (i >= 0) acc.splice(i, 1); }
  return _writeOptSets(cur, acc, dec);
}
// Staff resolve one customer change-request flag (Mark done / Discard both clear it).
export function resolveCustomerFlag(accessId, itemId) {
  const cur = getPublishedProposal(accessId);   // the flag lives on the published row the customer saw
  if (!cur) return null;
  let flags;
  try { flags = JSON.parse(cur.customer_flags || "{}"); } catch { flags = {}; }
  delete flags[String(itemId)];
  const remaining = Object.keys(flags).length;
  db.prepare("UPDATE proposals SET customer_flags=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(JSON.stringify(flags), cur.id);
  return getPublishedProposal(accessId);
}
export function requestProposalChanges(accessId, note) {
  const cur = getPublishedProposal(accessId);   // the customer requests changes on what they received
  if (!cur || !["sent", "accepted"].includes(cur.status)) return null;
  // Don't un-supersede: if a working draft already exists, keep the marker and only record the note.
  const superseded = !!db.prepare("SELECT 1 FROM proposals WHERE project_access_id=? AND version > ?").get(String(accessId), cur.version);
  db.prepare("UPDATE proposals SET status=?, change_note=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(superseded ? "superseded" : "changes_requested", String(note || "").slice(0, 2000), cur.id);
  return getPublishedProposal(accessId);
}
// Per-line customer revision flags: { itemId: { type:"remove"|"change", note } }. Stored on
// the active proposal and flips it to changes_requested so staff know to revise. The line
// items themselves are NOT modified — a flag is just a customer request for us to act on.
export function setProposalCustomerFlags(accessId, flags, note) {
  const cur = getPublishedProposal(accessId);   // customer flags items on the published version they saw
  if (!cur || !["sent", "accepted", "changes_requested"].includes(cur.status)) return null;
  const clean = {};
  Object.entries(flags || {}).forEach(([id, f]) => {
    if (!f || !["remove", "change"].includes(f.type)) return;
    clean[String(id)] = { type: f.type, note: String(f.note || "").slice(0, 500) };
  });
  const anyFlags = Object.keys(clean).length > 0;
  const superseded = !!db.prepare("SELECT 1 FROM proposals WHERE project_access_id=? AND version > ?").get(String(accessId), cur.version);
  const nextStatus = superseded ? "superseded" : (anyFlags ? "changes_requested" : cur.status);
  db.prepare("UPDATE proposals SET customer_flags=?, status=?, change_note=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(JSON.stringify(clean), nextStatus, note != null ? String(note).slice(0, 2000) : cur.change_note, cur.id);
  return getPublishedProposal(accessId);
}

// ---- Signature + payments + stage acceptances (Approval & Deposit stage) ----
// Customer signs the accepted proposal (typed name, optional drawn signature data URL).
export function signProposal(accessId, name, signatureData, acks) {
  const cur = getPublishedProposal(accessId);   // the customer signs the PUBLISHED, accepted version (Phase 3)
  if (!cur || cur.status !== "accepted") return null;
  // Bind the signature to EXACTLY what was signed: capture the content fingerprint + freeze a snapshot
  // of the payload. Any later drift of the signed row voids the gate; the PDF renders from the snapshot.
  const fp = proposalFingerprint(cur.payload, cur.tax_rate, cur.deposit_pct);
  // The Section 83 acknowledgments the customer initialed: a small {ackKey: bool} map, stored as JSON.
  let acksJson = null;
  if (acks && typeof acks === "object") {
    const clean = {}; for (const k of Object.keys(acks)) clean[String(k).slice(0, 40)] = !!acks[k];
    acksJson = JSON.stringify(clean).slice(0, 2000);
  }
  db.prepare("UPDATE proposals SET signed_name=?, signed_at=datetime('now','localtime'), signature_data=?, signed_fingerprint=?, signed_payload=?, signed_acks=?, signature_voided_at=NULL, updated_at=datetime('now','localtime') WHERE id=?")
    .run(String(name || "").slice(0, 120), signatureData ? String(signatureData).slice(0, 200000) : null, fp, cur.payload || null, acksJson, cur.id);
  // Stage 4 item 1 of docs/customer-flow-v2.md — the signed proposal auto-DRAFTS the work order. It lives
  // here rather than in each caller so every signing path gets it: the PDF e-sign (lib/esign/complete.js)
  // and both action paths. createWorkOrderDoc is idempotent (an existing one is returned untouched, never
  // re-snapshotted) and creates a DRAFT — status 'draft', version 0 — so nothing can reach a technician
  // from this call. Sending is a separate, deliberate act (sendWorkOrderVersionAction).
  //
  // Wrapped: a signature must never fail because a draft could not be made. A project whose proposal has
  // no priced option simply gets no draft, exactly as before.
  try { createWorkOrderDoc(accessId, { byName: "auto · proposal signed" }); }
  catch (e) { console.error(`[wo:autodraft] ${accessId}: ${e?.message || e}`); }
  return getPublishedProposal(accessId);
}
// Internal admin acknowledgment that a SIGNED contract has been reviewed. Separate from customer
// acceptance — it never changes the signed document or the customer's approval. Idempotent-ish: only a
// signed proposal can be marked, and re-marking just refreshes the reviewer/timestamp. Pass reviewed=false
// to clear it (un-review). Returns the active proposal, or null if there's nothing signed to review.
export function markProposalReviewed(accessId, reviewer, reviewed = true) {
  const cur = getPublishedProposal(accessId);   // admin reviews the signed (published) contract
  if (!cur || !cur.signed_name) return null;
  db.prepare("UPDATE proposals SET admin_reviewed_at=?, admin_reviewed_by=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(reviewed ? new Date().toISOString().replace("T", " ").slice(0, 19) : null, reviewed ? String(reviewer || "").slice(0, 120) : null, cur.id);
  return getPublishedProposal(accessId);
}
// Technician accepts the (customer-accepted) work order: records the tech's signature on the
// proposal AND assigns them to the project (projects.tech = name). Only allowed once the
// customer has accepted — a tech can't accept a work order that isn't live.
export function acceptWorkOrder(accessId, name, signatureData) {
  const cur = getWorkOrderProposal(accessId);   // the tech signs the FROZEN work-order version (Phase 5)
  // The tech can sign as soon as the proposal has been SENT — they don't wait on the customer.
  if (!cur || !cur.sent_at) return null;
  db.prepare("UPDATE proposals SET tech_signed_name=?, tech_signed_at=datetime('now','localtime'), tech_signature_data=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(String(name || "").slice(0, 120), signatureData ? String(signatureData).slice(0, 200000) : null, cur.id);
  db.prepare("UPDATE projects SET tech=? WHERE access_id=?").run(String(name || "").slice(0, 120), String(accessId));
  return getWorkOrderProposal(accessId);
}
export function getProjectPayments(accessId) {
  return db.prepare("SELECT * FROM project_payments WHERE project_access_id=? ORDER BY id DESC").all(String(accessId))
    .map((r) => ({ ...r, photos: (() => { try { return r.photos ? JSON.parse(r.photos) : []; } catch { return []; } })() }));
}
export function addProjectPayment(accessId, { amount, method, kind, source, note, paidAt, photos }, byName) {
  // Customer submissions await staff confirmation of receipt; staff entries are money-in-hand.
  const src = source === "customer" ? "customer" : "staff";
  // paid_at = the date the money changed hands (staff-set, YYYY-MM-DD). Defaults to today.
  const paid = /^\d{4}-\d{2}-\d{2}$/.test(String(paidAt || "")) ? String(paidAt) : new Date().toISOString().slice(0, 10);
  // Optional proof images — only well-formed /api/media URLs, at most 8 (check front/back, Zelle/payment
  // screenshots, etc.).
  const imgs = (Array.isArray(photos) ? photos : []).filter((u) => typeof u === "string" && /^\/api\/media\/[a-f0-9]{8,}$/.test(u)).slice(0, 8);
  const photosJson = imgs.length ? JSON.stringify(imgs) : null;
  db.prepare("INSERT INTO project_payments (project_access_id, amount, method, kind, source, note, recorded_by, status, paid_at, photos) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(String(accessId), Math.max(0, +amount || 0), String(method || "").slice(0, 60) || null,
      ["deposit", "final", "partial", "other"].includes(kind) ? kind : "deposit",
      src, String(note || "").slice(0, 500) || null, byName || null,
      src === "customer" ? "pending" : "confirmed", paid, photosJson);
  return getProjectPayments(accessId);
}

// ---- Online payments (Square) ----------------------------------------------------------------------
// A Square checkout is created, then confirmed out-of-band by Square's webhook / return verification. We
// record a PENDING ledger row at checkout-creation time (keyed on the Square ORDER id) so it's reconcilable
// and idempotent, then flip it to CONFIRMED when Square says the money landed. The BASE amount credits the
// balance; the 5% convenience fee rides on fee_amount and never counts toward what's owed.
export function recordSquarePending({ accessId, orderId, amount, feeAmount, kind, note }) {
  if (!accessId || !orderId) return { ok: false, error: "Missing order." };
  const existing = db.prepare("SELECT id FROM project_payments WHERE external_id=?").get(String(orderId));
  if (existing) return { ok: true, id: existing.id, duplicate: true };
  const k = ["deposit", "final", "partial", "other"].includes(kind) ? kind : "other";
  const info = db.prepare(
    `INSERT INTO project_payments (project_access_id, amount, method, kind, source, note, recorded_by, status, paid_at, external_id, fee_amount)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(String(accessId), Math.max(0, +amount || 0), "Square", k, "square",
    String(note || "").slice(0, 500) || null, null, "pending", new Date().toISOString().slice(0, 10),
    String(orderId), Math.max(0, +feeAmount || 0));
  return { ok: true, id: info.lastInsertRowid };
}
// Confirm a Square payment by its order id (webhook or return verification). Idempotent — confirming an
// already-confirmed order is a no-op. Returns the project it belongs to so the caller can revalidate.
export function confirmSquarePaymentByOrder(orderId) {
  if (!orderId) return { ok: false };
  const row = db.prepare("SELECT id, project_access_id, status FROM project_payments WHERE external_id=?").get(String(orderId));
  if (row) {
    if (row.status !== "confirmed") db.prepare("UPDATE project_payments SET status='confirmed' WHERE id=?").run(row.id);
    return { ok: true, accessId: row.project_access_id, already: row.status === "confirmed" };
  }
  const svc = db.prepare("SELECT id, svc_id, status FROM svc_payments WHERE external_id=?").get(String(orderId));
  if (svc) {
    if (svc.status !== "confirmed") db.prepare("UPDATE svc_payments SET status='confirmed' WHERE id=?").run(svc.id);
    return { ok: true, svcId: svc.svc_id, already: svc.status === "confirmed" };
  }
  return { ok: false, notFound: true };
}
// ---- Service-call invoice online payments (same Square flow; svc_payments ledger) --------------------
export function recordSvcSquarePending({ svcId, orderId, amount, feeAmount }) {
  if (!svcId || !orderId) return { ok: false, error: "Missing order." };
  const existing = db.prepare("SELECT id FROM svc_payments WHERE external_id=?").get(String(orderId));
  if (existing) return { ok: true, id: existing.id, duplicate: true };
  const info = db.prepare(
    `INSERT INTO svc_payments (svc_id, amount, method, note, recorded_by, paid_at, status, external_id, fee_amount, source)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(String(svcId), Math.max(0, +amount || 0), "Square", null, null, new Date().toISOString().slice(0, 10),
    "pending", String(orderId), Math.max(0, +feeAmount || 0), "square");
  return { ok: true, id: info.lastInsertRowid };
}
export function getPendingSvcSquareOrders(svcId) {
  return db.prepare("SELECT external_id FROM svc_payments WHERE svc_id=? AND source='square' AND status='pending' AND external_id IS NOT NULL")
    .all(String(svcId)).map((r) => r.external_id);
}
// What's still owed on a service-call invoice right now (total − confirmed − in-flight).
export function svcAmountDue(svcId) {
  const inv = getSvcInvoice(svcId);
  if (!inv || !(inv.total > 0)) return { ok: false, error: "No invoice to pay yet." };
  const pays = getSvcPayments(svcId);
  const paid = pays.filter(paymentCounts).reduce((s, p) => s + (+p.amount || 0), 0);
  const pending = pays.filter((p) => p.status === "pending").reduce((s, p) => s + (+p.amount || 0), 0);
  return { ok: true, due: Math.round(Math.max(0, inv.total - paid - pending) * 100) / 100, total: inv.total, paid, pending };
}

// Pending Square orders for a project (used by the return handler to verify + credit a just-finished
// payment immediately, without waiting on the webhook).
export function getPendingSquareOrders(accessId) {
  return db.prepare("SELECT external_id FROM project_payments WHERE project_access_id=? AND source='square' AND status='pending' AND external_id IS NOT NULL")
    .all(String(accessId)).map((r) => r.external_id);
}
// What a customer can pay right now for a project: the deposit still owed, and the full remaining balance.
// Reads the canonical financial state (published proposal), so it can never bill a staff working draft.
// B9, OFF BY DEFAULT. A `pending` row is created when a payment LINK is made, not when money moves,
// and nothing ever clears it — so one abandoned Square checkout counts against `applied` for ever and
// the customer is refused by /api/pay/create with "Nothing is due right now." Option 1 of the three in
// docs/blocked.md: stop counting a pending row once it is older than a real checkout could take.
//
// Why this one: it keeps the double-payment guard intact for money genuinely in flight (a checkout
// under the window still blocks), and only releases rows that cannot still be live. The alternatives
// either drop the guard for all Square rows or need a new payment state.
//
// Scope: this moves `due` ONLY — what the customer may pay right now. It does not touch `total`,
// `paid` or `balance`, so no invoice figure is restated whether the flag is on or off.
export const STALE_PENDING_MINUTES = 30;
// ON by default since B9 was approved (2026-11-17). The secret is now a kill switch: set
// PAYMENTS_IGNORE_STALE_PENDING="off" to restore the old arithmetic without a deploy.
export const paymentsIgnoreStalePending = () => String(secretValue("PAYMENTS_IGNORE_STALE_PENDING") || "").toLowerCase() !== "off";
// Pending money that is too old to still be a live checkout. Rows with no timestamp are treated as
// LIVE (never released) — an unknown age must not become a reason to ask for money twice.
export function stalePendingTotal(accessId, nowMs = Date.now()) {
  const cutoff = nowMs - STALE_PENDING_MINUTES * 60 * 1000;
  const rows = db.prepare("SELECT amount, status, created_at FROM project_payments WHERE project_access_id=?").all(String(accessId));
  return Math.round(rows.reduce((s, r) => {
    if (r.status !== "pending") return s;
    // created_at is written by `datetime('now','localtime')` — SERVER-LOCAL time (America/New_York)
    // with no offset. Appending "Z" parsed it as UTC and made every row look 5 hours older than it
    // was (4 in EDT), so with this rule live a link made seconds ago read as stale and the 30-minute
    // guard protected nothing — the customer could be asked to pay while a real checkout was in
    // flight. A date-time with no offset is parsed as local, which is how it was written. A value
    // that DOES carry an offset (or a trailing Z) still parses correctly here.
    const t = Date.parse(String(r.created_at || "").replace(" ", "T"));
    if (!Number.isFinite(t) || t >= cutoff) return s;        // unknown or recent -> still counts
    return s + (+r.amount || 0);
  }, 0) * 100) / 100;
}

export function amountDueForPayment(accessId, kind) {
  const fin = getProjectFinancialState(accessId);
  if (!fin) return { ok: false, error: "No proposal to pay on yet." };
  const pub = getPublishedProposal(accessId);
  const total = +fin.total || 0;
  const paid = +fin.paid || 0;
  const pending = +fin.pendingPayments || 0;
  const depositAmt = Math.round(total * ((+pub?.deposit_pct || 0) / 100) * 100) / 100;
  // Count money already applied OR in flight (pending), so the customer can't double-pay the same bucket.
  const stale = paymentsIgnoreStalePending() ? stalePendingTotal(accessId) : 0;
  const applied = paid + pending - stale;
  const due = kind === "deposit" ? Math.max(0, depositAmt - applied) : Math.max(0, total - applied);
  return { ok: true, due: Math.round(due * 100) / 100, total, paid, pending, stalePending: stale, depositAmt };
}
// Staff confirm a customer-submitted payment once the money is actually received.
export function confirmProjectPayment(accessId, id) {
  db.prepare("UPDATE project_payments SET status='confirmed' WHERE id=? AND project_access_id=?").run(+id, String(accessId));
  return getProjectPayments(accessId);
}
export function deleteProjectPayment(accessId, id, actor) {
  // Archive before removing — a deleted payment stays recoverable for the money trail.
  const row = db.prepare("SELECT * FROM project_payments WHERE id=? AND project_access_id=?").get(+id, String(accessId));
  if (!row) return getProjectPayments(accessId);
  archiveAndDelete("payment", +id, actor);
  return getProjectPayments(accessId);
}

// Void a customer signature on the active proposal (admin/manager correction path). The proposal
// record is preserved; only the signature fields are cleared so it can be re-signed.
export function voidProposalSignature(accessId, { recordVoid = true } = {}) {
  const cur = getPublishedProposal(accessId);   // void the signature on the published/signed version
  if (!cur) return null;
  // recordVoid=false is the ROLLBACK caller (lib/esign/complete.js): a completion that failed never
  // produced a signature, so the row must read as unsigned rather than as repudiated.
  db.prepare(`UPDATE proposals SET signed_name=NULL, signed_at=NULL, signature_data=NULL, signed_fingerprint=NULL, signed_payload=NULL,
      signature_voided_at=${recordVoid ? "datetime('now','localtime')" : "NULL"}, updated_at=datetime('now','localtime') WHERE id=?`).run(cur.id);
  // E-sign: the stored signed PDF + certificate stay in history (voided, never erased) and the proposal
  // stops pointing at them. THE BASE CONTRACT'S ONLY: a change order is signed separately, on its own
  // page, against its own fingerprint, and correcting the signature on the agreement underneath is not a
  // repudiation of that. Add-on documents (and the combined contract an add-on signature produces) carry
  // meta.addendumId; the base contract's carry meta.option instead, which is what tells them apart.
  for (const r of db.prepare("SELECT id, meta FROM sign_documents WHERE proposal_id=? AND kind IN ('signed','certificate') AND voided=0").all(cur.id)) {
    let meta = null; try { meta = r.meta ? JSON.parse(r.meta) : null; } catch { meta = null; }
    if (meta && meta.addendumId) continue;
    db.prepare("UPDATE sign_documents SET voided=1 WHERE id=?").run(r.id);
  }
  db.prepare("UPDATE proposals SET signed_doc_id=NULL, sign_status=NULL WHERE id=?").run(cur.id);
  return getPublishedProposal(accessId);
}
// Admin/manager correction: void the technician's work-order signature (which is also their
// self-assignment) so the work order can be re-accepted/re-assigned. Record preserved, not erased.
export function voidTechSignature(accessId) {
  const cur = getWorkOrderProposal(accessId);   // void the tech signature on the frozen WO version (Phase 5)
  if (!cur) return null;
  db.prepare("UPDATE proposals SET tech_signed_name=NULL, tech_signed_at=NULL, tech_signature_data=NULL, updated_at=datetime('now','localtime') WHERE id=?").run(cur.id);
  return getWorkOrderProposal(accessId);
}
// Canonical: which customer actions remain OUTSTANDING for a project (proposal signature, change-order
// signatures, PCP approval). Reads already-authoritative state and resolves it via the pure core — the
// project knows exactly what the customer still has to do, regardless of which pages they visited.
export function resolveCustomerRequiredActions(accessId) {
  let proposal = null, pcp = null, addendums = [];
  // What the CUSTOMER must still do is contractual truth — read the PUBLISHED version. An unsent staff
  // draft must never suppress (or fabricate) a customer signature/approval requirement on what they received.
  const prop = getPublishedProposal(accessId);
  if (prop) {
    const fp = proposalFingerprint(prop.payload, prop.tax_rate, prop.deposit_pct);
    const signedCurrent = !!prop.signed_name && (!prop.signed_fingerprint || prop.signed_fingerprint === fp);
    const actionable = ["sent", "changes_requested", "accepted"].includes(prop.status);
    proposal = { ref: prop.id, version: prop.version, signedCurrent, actionable };
    const pcpCreditPct = +(prop?.payload?.pcp_credit || prop.pcp_credit || 0);
    pcp = { applies: pcpCreditPct > 0, agreed: !!prop.pcp_agreed_at };
  }
  try {
    const addRow = getToolData(accessId, "addendum");
    addendums = (JSON.parse(addRow?.data || "{}").addendums || []).map((a) => ({
      // B13: `shared` is DERIVED. It was read as a stored field that nothing ever writes, so this
      // branch never fired. An explicit `a.shared === true` still wins if a writer ever sets one.
      id: a?.id, title: a?.title, shared: a?.shared === true || addendumAwaitingCustomer(a),
      needsPricing: !!a?.needsPricing,
      signedCurrent: addendumSignatureCurrent(a),
    }));
  } catch { addendums = []; }
  return requiredActionsFromState({ proposal, pcp, addendums });
}

// Confirmed money only — the number the balance and stage gates trust.
export function confirmedPaymentTotal(accessId, kind) {
  const rows = db.prepare("SELECT amount, kind FROM project_payments WHERE project_access_id=? AND status='confirmed'").all(String(accessId));
  return rows.filter((r) => !kind || r.kind === kind).reduce((s, r) => s + (+r.amount || 0), 0);
}
// ---- Browser-tool data backup (survey / mockup / schedule JSON blobs) ----
// "tracking" = equipment shipment info for the Schedule stage ({number, carrier, note}) —
// staff set it, the customer's scheduling page displays it.
// "walkthrough" is the install checklist (lib/walkthrough.js, docs/install-tool-plan.md). It is a
// DELIBERATELY INERT key: no gate function may read it, because the checklist must never block an
// install. tests/walkthrough-never-gates.test.mjs fails if any of them ever does.
export const TOOL_KEYS = new Set(["survey", "survey2", "mockup", "schedule", "tracking", "install", "addendum", "receiving", "techs", "qc", "walkthrough"]);
// B14 — the version a client must echo to prove it is writing against what it read.
//
// A content hash rather than a column: it needs no migration, it cannot drift from the row it
// describes, and two writes inside the same second (which `updated_at` cannot tell apart) get
// different revs. "0" means there is no row, so a client that read "nothing" can only create.
export function toolRev(data) {
  return data == null ? "0" : createHash("sha256").update(String(data)).digest("hex").slice(0, 16);
}
export function getToolData(accessId, tool) {
  const r = db.prepare("SELECT data, updated_by, updated_at FROM project_tool_data WHERE project_access_id=? AND tool=?")
    .get(String(accessId), String(tool));
  return r ? { data: r.data, updated_by: r.updated_by, updated_at: r.updated_at, rev: toolRev(r.data) } : null;
}
// Is this write made against the version the caller last read? `baseRev` is OPTIONAL: a caller that
// sends none is accepted exactly as before, so no existing client breaks. One that sends a rev and is
// behind is refused rather than silently winning, which is the overwrite in B14.
export function toolWriteIsStale(accessId, tool, baseRev) {
  if (typeof baseRev !== "string" || !baseRev) return false;      // no claim made -> nothing to check
  return baseRev !== toolRev(getToolData(accessId, tool)?.data ?? null);
}
// ---- One editor at a time ----------------------------------------------------------------------
// The lease itself. The RULES are pure and live in lib/tool-claim.js so they can be tested without a
// database; these four functions are only storage.
export function getToolClaim(accessId, tool) {
  return db.prepare("SELECT project_access_id, tool, editor_id, editor_name, acquired_at, renewed_at FROM tool_claims WHERE project_access_id=? COLLATE NOCASE AND tool=?")
    .get(String(accessId), String(tool)) || null;
}
// Acquire or renew. Refuses when somebody else holds a live lease, unless `takeover` is set — which
// only ever comes from a person clicking "Take over", never from a background loop.
export function claimToolEditor(accessId, tool, editorId, editorName = null, { takeover = false } = {}) {
  const row = getToolClaim(accessId, tool);
  const st = claimStatus(row, editorId);
  if (st.state === "held" && !takeover) return { ok: false, claim: row, status: st };
  db.prepare(`
    INSERT INTO tool_claims (project_access_id, tool, editor_id, editor_name, acquired_at, renewed_at)
    VALUES (?,?,?,?,datetime('now','localtime'),datetime('now','localtime'))
    ON CONFLICT(project_access_id, tool)
    DO UPDATE SET editor_id=excluded.editor_id, editor_name=excluded.editor_name,
      acquired_at=CASE WHEN tool_claims.editor_id=excluded.editor_id THEN tool_claims.acquired_at ELSE excluded.acquired_at END,
      renewed_at=excluded.renewed_at
  `).run(String(accessId), String(tool), String(editorId), editorName || null);
  const after = getToolClaim(accessId, tool);
  return { ok: true, claim: after, status: claimStatus(after, editorId) };
}
// Only the holder releases it. A tab closing must never free somebody else's lease.
export function releaseToolClaim(accessId, tool, editorId) {
  db.prepare("DELETE FROM tool_claims WHERE project_access_id=? COLLATE NOCASE AND tool=? AND editor_id=?")
    .run(String(accessId), String(tool), String(editorId));
  return getToolClaim(accessId, tool);
}

// THE OVERWRITE HOLE, closed. toolWriteIsStale only fires when the caller SENDS a baseRev:
// "no claim made -> nothing to check". So a tab that never successfully read the row could push its
// own copy straight over a newer one, and that is how ASC0055 lost six named cameras off Floor 1 in
// a single write. A write to a survey that ALREADY HAS a row must now carry a claim.
//
// Deliberately narrow:
//   · only the survey tools, where the row is the only copy of the work;
//   · only when a row exists — the first write of a new survey has nothing to lose;
//   · an EMPTY stored row counts as nothing to lose either, so a fresh survey still starts cleanly.
// A client that has genuinely read the row always has a baseRev, so this costs an honest writer
// nothing and stops a blind one completely.
export function toolWriteNeedsClaim(accessId, tool, baseRev) {
  if (!isClaimedTool(tool)) return false;
  if (typeof baseRev === "string" && baseRev) return false;      // a claim was made
  const existing = getToolData(accessId, tool);
  return !!(existing?.data && toolHasData(tool, existing.data));
}

export function saveToolData(accessId, tool, data, byName) {
  db.prepare(`
    INSERT INTO project_tool_data (project_access_id, tool, data, updated_by, updated_at)
    VALUES (?,?,?,?,datetime('now','localtime'))
    ON CONFLICT(project_access_id, tool)
    DO UPDATE SET data=excluded.data, updated_by=excluded.updated_by, updated_at=excluded.updated_at
  `).run(String(accessId), String(tool), String(data), byName || null);
  return getToolData(accessId, tool);
}

// ---- Site Intelligence runs (Phase 7) -------------------------------------------------------
// Each run stores its VALIDATED suggestion payload. payload/usage are JSON TEXT on disk and come
// back parsed as objects. Reuse is keyed by source_hash so an identical aerial+context never
// re-bills; markSiteIntelOutdated flags a floor's prior runs when the floor changes.
function siteIntelRow(r) {
  if (!r) return null;
  let payload = null, usage = null;
  try { payload = r.payload ? JSON.parse(r.payload) : null; } catch { payload = null; }
  try { usage = r.usage ? JSON.parse(r.usage) : null; } catch { usage = null; }
  return {
    id: r.id, accessId: r.access_id, floorId: r.floor_id, sourceHash: r.source_hash,
    provider: r.provider, model: r.model, status: r.status,
    usage, payload, createdAt: r.created_at, createdBy: r.created_by,
  };
}
export function saveSiteIntelRun(run) {
  const r = run || {};
  const id = String(r.id || r.runId || "");
  if (!id) throw new Error("saveSiteIntelRun: id required");
  const usage = r.usage == null ? null : (typeof r.usage === "string" ? r.usage : JSON.stringify(r.usage));
  const payload = r.payload == null ? null : (typeof r.payload === "string" ? r.payload : JSON.stringify(r.payload));
  db.prepare(`
    INSERT INTO site_intel_runs (id, access_id, floor_id, source_hash, provider, model, status, usage, payload, created_at, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,datetime('now','localtime'),?)
    ON CONFLICT(id) DO UPDATE SET
      access_id=excluded.access_id, floor_id=excluded.floor_id, source_hash=excluded.source_hash,
      provider=excluded.provider, model=excluded.model, status=excluded.status,
      usage=excluded.usage, payload=excluded.payload, created_by=excluded.created_by
  `).run(
    id, r.accessId != null ? String(r.accessId) : null, r.floorId != null ? String(r.floorId) : null,
    r.sourceHash != null ? String(r.sourceHash) : null, r.provider || null, r.model || null,
    r.status || "done", usage, payload, r.createdBy != null ? String(r.createdBy) : null,
  );
  return getSiteIntelRunById(id);
}
export function getSiteIntelRunById(id) {
  return siteIntelRow(db.prepare("SELECT * FROM site_intel_runs WHERE id=?").get(String(id)));
}
// Latest DONE run for an exact (access, floor, source_hash) — the cost-reuse lookup.
export function getSiteIntelRunByHash(accessId, floorId, sourceHash) {
  return siteIntelRow(db.prepare(
    "SELECT * FROM site_intel_runs WHERE access_id=? AND floor_id IS ? AND source_hash=? AND status='done' ORDER BY created_at DESC, rowid DESC LIMIT 1"
  ).get(String(accessId), floorId != null ? String(floorId) : null, sourceHash != null ? String(sourceHash) : null));
}
// Most recent run for a floor regardless of status/hash — what GET returns as `latest`.
export function getLatestSiteIntelRun(accessId, floorId) {
  return siteIntelRow(db.prepare(
    "SELECT * FROM site_intel_runs WHERE access_id=? AND floor_id IS ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
  ).get(String(accessId), floorId != null ? String(floorId) : null));
}
// Floor changed → prior done runs for it no longer describe the current source. Mark them outdated
// (never delete — audit trail). Returns the count flipped.
export function markSiteIntelOutdated(accessId, floorId) {
  const res = db.prepare(
    "UPDATE site_intel_runs SET status='outdated' WHERE access_id=? AND floor_id IS ? AND status='done'"
  ).run(String(accessId), floorId != null ? String(floorId) : null);
  return Number(res?.changes || 0);
}

// ---- Appointment reminders (24h) ------------------------------------------------------------
// Every project's booked appointments (the scheduling widget's `schedule` blob) — the reminder
// sweep reads these to find visits happening within the next 24h.
export function allScheduleBlobs() {
  return db.prepare("SELECT project_access_id, data FROM project_tool_data WHERE tool='schedule'").all();
}
// Atomically claim a reminder: returns true only the FIRST time this event_key is seen, so the
// 30-min sweep sends each reminder (day-before / same-day) exactly once even if instances/sweeps overlap.
export function claimAppointmentReminder(eventKey) {
  const r = db.prepare("INSERT OR IGNORE INTO appt_reminders (event_key) VALUES (?)").run(String(eventKey));
  return r.changes > 0;
}
// Give a claim back when the send failed outright, so the next sweep (every 30 min) retries it.
export function releaseAppointmentReminder(eventKey) {
  db.prepare("DELETE FROM appt_reminders WHERE event_key = ?").run(String(eventKey));
}
export function appointmentReminderClaimed(eventKey) {
  return !!db.prepare("SELECT 1 FROM appt_reminders WHERE event_key = ?").get(String(eventKey));
}

// ---- Uploaded media (HEIC-safe photos). Bytes are already-converted JPEG from /api/media. ----
export function insertMedia({ id, projectAccessId, kind, mime, bytes, w, h, createdBy }) {
  db.prepare(
    `INSERT INTO media (id, project_access_id, kind, mime, bytes, w, h, created_by)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(String(id), projectAccessId ? String(projectAccessId) : null, kind || null,
        mime || "image/jpeg", bytes, w || null, h || null, createdBy || null);
  return id;
}
export function getMedia(id) {
  return db.prepare("SELECT id, project_access_id, kind, mime, bytes, voided FROM media WHERE id=?").get(String(id)) || null;
}
export function voidMedia(id) {
  db.prepare("UPDATE media SET voided=1 WHERE id=?").run(String(id));
}

// ---- SOP Builder + Support Library -------------------------------------------------------------------
// A step as stored, mapped back to the model's field names (where_hint → where, use_enhanced → useEnh).
// Normalize a tags value (array or comma string) → a clean comma string of short lowercase tags.
function normTags(tags) {
  const arr = Array.isArray(tags) ? tags : String(tags || "").split(",");
  return [...new Set(arr.map((t) => String(t || "").toLowerCase().trim().replace(/\s+/g, " ")).filter(Boolean))].slice(0, 12).join(",").slice(0, 300);
}
function sopStepOut(r) {
  return { id: r.id, title: r.title || "", instruction: r.instruction || "", target: r.target || "",
    where: r.where_hint || "", img: r.image_path || null, enh: r.enhanced_path || null, useEnh: !!r.use_enhanced,
    video: r.video_path || null, kind: r.shot_kind || "",
    tags: r.tags ? r.tags.split(",").map((t) => t.trim()).filter(Boolean) : [] };
}
// The id behind a published guide's public slug — so "Edit" on a guide card can open that guide in the
// builder without the public slug list ever having to carry internal ids.
export function sopIdBySlug(slug) {
  const r = db.prepare("SELECT id FROM sops WHERE slug=?").get(String(slug || ""));
  return r?.id || null;
}
// One SOP with its ordered steps (null if missing).
export function getSop(id) {
  const s = db.prepare("SELECT * FROM sops WHERE id=?").get(String(id));
  if (!s) return null;
  const steps = db.prepare("SELECT * FROM sop_steps WHERE sop_id=? ORDER BY position ASC").all(String(id)).map(sopStepOut);
  return { ...s, steps };
}
// My SOPs list (builder landing). Scoped to the signed-in author by default; admin/manager may pass
// all:true to see every non-archived SOP. Lightweight (no step bodies) + a thumbnail image path.
// `archived:true` returns the archived ones INSTEAD (the restore list), under the same owner scope.
export function listSops({ ownerId = null, all = false, archived = false } = {}) {
  const test = archived ? "status='archived'" : "status!='archived'";
  const order = archived ? "archived_at DESC" : "updated_at DESC";
  const rows = all
    ? db.prepare(`SELECT * FROM sops WHERE ${test} ORDER BY ${order}`).all()
    : db.prepare(`SELECT * FROM sops WHERE ${test} AND created_by_id=? ORDER BY ${order}`).all(ownerId);
  return rows.map((s) => {
    const thumb = db.prepare("SELECT image_path, enhanced_path, use_enhanced FROM sop_steps WHERE sop_id=? AND image_path IS NOT NULL ORDER BY position ASC LIMIT 1").get(s.id);
    const count = db.prepare("SELECT COUNT(*) n FROM sop_steps WHERE sop_id=?").get(s.id).n;
    return { id: s.id, title: s.title, business: s.business, category: s.category, status: s.status, visibility: s.visibility,
      slug: s.slug, updated_at: s.updated_at, published_at: s.published_at, archived_at: s.archived_at,
      // A published guide whose draft moved on since: /guides still serves the frozen snapshot until
      // it is published again, so the library has to say so rather than look identical to a clean one.
      dirty: s.status === "published" && !!s.published_at && String(s.updated_at || "") > String(s.published_at),
      steps: count,
      thumb: thumb ? ((thumb.use_enhanced && thumb.enhanced_path) ? thumb.enhanced_path : thumb.image_path) : null };
  });
}
// Create or replace a draft: upsert the sop row + fully rewrite its steps (the widget owns order/content).
// Never touches status/slug/version/published_at — publishing does that. Returns the sop id.
export function saveSopDraft({ id, title, business = null, category = null, transcript = "", steps = [], createdBy = null, createdById = null }) {
  const sid = String(id || ("sop" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)));
  const existing = db.prepare("SELECT id FROM sops WHERE id=?").get(sid);
  db.exec("BEGIN");
  try {
    if (existing) {
      db.prepare("UPDATE sops SET title=?, business=?, category=?, transcript=?, updated_at=datetime('now','localtime') WHERE id=?")
        .run(String(title || "New SOP").slice(0, 120), business, category, String(transcript || ""), sid);
    } else {
      db.prepare("INSERT INTO sops (id, title, business, category, transcript, created_by, created_by_id) VALUES (?,?,?,?,?,?,?)")
        .run(sid, String(title || "New SOP").slice(0, 120), business, category, String(transcript || ""), createdBy, createdById);
    }
    db.prepare("DELETE FROM sop_steps WHERE sop_id=?").run(sid);
    const ins = db.prepare("INSERT INTO sop_steps (id, sop_id, position, title, instruction, target, where_hint, image_path, enhanced_path, use_enhanced, video_path, tags, shot_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    (Array.isArray(steps) ? steps : []).forEach((st, i) => {
      ins.run(String(st.id || ("st" + i + Date.now().toString(36) + Math.random().toString(36).slice(2, 5))), sid, i,
        String(st.title || "").slice(0, 120), String(st.instruction || "").slice(0, 1000),
        String(st.target || "").slice(0, 200), String(st.where || "").slice(0, 80),
        st.img || null, st.enh || null, st.useEnh ? 1 : 0, st.video || null, normTags(st.tags), shotKind(st.kind) || null);
    });
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return sid;
}
// A guide is NEVER hard-deleted. Archiving flips the status; the row, its steps and every published
// version snapshot stay for the record. An archived guide drops out of /guides (listPublishedSops),
// out of its public slug URL (getPublishedSopBySlug requires status='published'), out of the builder
// library and out of the step library (SOP_STEP_REAL_SQL) — so it behaves like a delete to everyone
// but is recoverable. Returns false when there is no such guide.
export function archiveSop(id) {
  return db.prepare("UPDATE sops SET status='archived', archived_at=datetime('now','localtime') WHERE id=? AND status!='archived'")
    .run(String(id)).changes > 0;
}
// Undo an archive: back to published when a version snapshot exists (the public URL works again at the
// version it was archived with), otherwise back to draft. updated_at is deliberately untouched by both
// so the "published, with unpublished edits" signal (updated_at > published_at) stays honest.
export function restoreSop(id) {
  const s = db.prepare("SELECT version FROM sops WHERE id=? AND status='archived'").get(String(id));
  if (!s) return false;
  db.prepare("UPDATE sops SET status=?, archived_at=NULL WHERE id=?").run((s.version || 0) > 0 ? "published" : "draft", String(id));
  return true;
}
// Author of a guide, for the write gate in the server actions. null = no author recorded;
// undefined = no such guide (so a first save can create it).
export function sopOwnerId(id) {
  const r = db.prepare("SELECT created_by_id FROM sops WHERE id=?").get(String(id));
  return r ? (r.created_by_id ?? null) : undefined;
}
// True hard delete — row, steps AND published snapshots. NOTHING calls this, and nothing should: the
// product's delete is archiveSop() above. Kept only so a purge has one audited place to live if the
// owner ever asks for one; do not wire it to a button.
export function deleteSop(id) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM sop_steps WHERE sop_id=?").run(String(id));
    db.prepare("DELETE FROM sop_versions WHERE sop_id=?").run(String(id));
    db.prepare("DELETE FROM sops WHERE id=?").run(String(id));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
// Publish: freeze an immutable snapshot into sop_versions, bump version, set status/visibility/slug. The
// caller passes a unique slug (dedupe handled here with a numeric suffix on collision).
export function publishSop(id, { visibility = "internal", publishedBy = null, slug = null } = {}) {
  const sop = getSop(id);
  if (!sop) throw new Error("SOP not found");
  if (sop.status === "archived") throw new Error("That guide is archived — restore it first.");
  const vis = visibility === "public" ? "public" : "internal";
  const version = (sop.version || 0) + 1;
  // Unique slug: reuse the sop's existing slug, else the caller's suggestion, deduped against other sops.
  let finalSlug = sop.slug || slug || ("sop-" + String(id).slice(-6));
  if (!sop.slug) {
    let base = finalSlug, n = 2;
    while (db.prepare("SELECT id FROM sops WHERE slug=? AND id!=?").get(finalSlug, String(id))) finalSlug = `${base}-${n++}`;
  }
  const snapshot = JSON.stringify({ title: sop.title, business: sop.business, category: sop.category, visibility: vis,
    steps: sop.steps.map((s) => ({ title: s.title, instruction: s.instruction, target: s.target, where: s.where,
      img: (s.useEnh && s.enh) ? s.enh : s.img, original: s.img, enhanced: s.enh, useEnh: s.useEnh, video: s.video || null, tags: s.tags || [] })) });
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO sop_versions (sop_id, version, snapshot, visibility, published_by) VALUES (?,?,?,?,?)")
      .run(String(id), version, snapshot, vis, publishedBy);
    db.prepare("UPDATE sops SET status='published', visibility=?, slug=?, version=?, published_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?")
      .run(vis, finalSlug, version, String(id));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { slug: finalSlug, version };
}
// Support Library listing. Public SOPs always; internal ones only when includeInternal (signed-in staff).
export function listPublishedSops({ includeInternal = false } = {}) {
  const rows = includeInternal
    ? db.prepare("SELECT * FROM sops WHERE status='published' ORDER BY published_at DESC").all()
    : db.prepare("SELECT * FROM sops WHERE status='published' AND visibility='public' ORDER BY published_at DESC").all();
  // A card must describe what the LINK opens. /guides/<slug> renders the frozen snapshot, so the card
  // reads the snapshot too — otherwise an edited-but-not-republished guide advertises a title, photo
  // or step count the reader will not find when they tap it. The live rows are only the fallback for
  // a guide published before snapshots, or one whose snapshot won't parse.
  return rows.map((s) => {
    const v = db.prepare("SELECT snapshot FROM sop_versions WHERE sop_id=? ORDER BY version DESC LIMIT 1").get(s.id);
    let snap = null; try { snap = v ? JSON.parse(v.snapshot) : null; } catch { snap = null; }
    const pub = Array.isArray(snap?.steps) ? snap.steps : null;
    const shot = pub ? pub.find((x) => x.img) : db.prepare("SELECT image_path, enhanced_path, use_enhanced FROM sop_steps WHERE sop_id=? AND image_path IS NOT NULL ORDER BY position ASC LIMIT 1").get(s.id);
    return { slug: s.slug, title: snap?.title || s.title, business: snap?.business ?? s.business, category: snap?.category ?? s.category,
      visibility: s.visibility,
      // Author, so the page can decide who gets Edit/Delete on the card. The page strips it before it
      // reaches the browser — a public visitor has no business knowing who wrote what.
      ownerId: s.created_by_id ?? null,
      published_at: s.published_at,
      steps: pub ? pub.length : db.prepare("SELECT COUNT(*) n FROM sop_steps WHERE sop_id=?").get(s.id).n,
      // A snapshot step already stores the chosen image in `img`; a live row has to pick.
      thumb: !shot ? null : pub ? shot.img : ((shot.use_enhanced && shot.enhanced_path) ? shot.enhanced_path : shot.image_path) };
  });
}
// Step library: search every guide's steps (with their photo) so a step can be reused in another guide.
// Internal staff tool — spans all non-archived guides (shared knowledge), newest guides first, titled steps
// only (skips blank/divider rows). `q` matches the step title/instruction or the guide title.
export function searchSopSteps({ q = "", limit = 80 } = {}) {
  const t = String(q || "").trim().toLowerCase();
  const like = `%${t}%`;
  const where = SOP_STEP_REAL_SQL +
    (t ? ` AND (lower(st.title) LIKE ? OR lower(st.instruction) LIKE ? OR lower(st.tags) LIKE ? OR lower(s.title) LIKE ?)` : ``);
  const args = t ? [like, like, like, like, limit] : [limit];
  const rows = db.prepare(
    `SELECT st.id, st.title, st.instruction, st.target, st.where_hint, st.image_path, st.enhanced_path, st.use_enhanced, st.video_path, st.tags,
            s.title AS guide_title, s.slug AS guide_slug, s.updated_at
     FROM sop_steps st JOIN sops s ON s.id = st.sop_id
     WHERE ${where}
     ORDER BY s.updated_at DESC, st.position ASC
     LIMIT ?`
  ).all(...args);
  return rows.map((r) => ({
    title: r.title || "", instruction: r.instruction || "", target: r.target || "", where: r.where_hint || "",
    img: r.image_path || null, enh: r.enhanced_path || null, useEnh: !!r.use_enhanced, video: r.video_path || null,
    tags: r.tags ? r.tags.split(",").map((x) => x.trim()).filter(Boolean) : [],
    guideTitle: r.guide_title || "", guideSlug: r.guide_slug || null,
    thumb: (r.use_enhanced && r.enhanced_path) ? r.enhanced_path : (r.image_path || null),
  }));
}

// Auto-tagging: steps created before tagging existed have empty tags. ONE shared predicate
// (SOP_STEP_UNTAGGED_SQL in sop-model.js) so the list and the count can't disagree.
export function listUntaggedSopSteps(limit = 40) {
  const n = Math.max(1, Math.min(200, Number(limit) || 40));
  return db.prepare(
    `SELECT st.id, st.title, st.instruction, s.title AS guide_title
     FROM sop_steps st JOIN sops s ON s.id = st.sop_id
     WHERE ${SOP_STEP_UNTAGGED_SQL}
     ORDER BY s.updated_at DESC, st.sop_id ASC, st.position ASC, st.id ASC
     LIMIT ?`
  ).all(n).map((r) => ({ id: r.id, title: r.title || "", instruction: r.instruction || "", guide: r.guide_title || "" }));
}
export function countUntaggedSopSteps() {
  return db.prepare(`SELECT COUNT(*) n FROM sop_steps st JOIN sops s ON s.id = st.sop_id WHERE ${SOP_STEP_UNTAGGED_SQL}`).get().n;
}
// Writes ONLY sop_steps.tags (published snapshots in sop_versions stay immutable). Returns the stored tag ARRAY,
// or null when nothing was written (empty after normTags, or no row changed).
export function setSopStepTags(id, tags) {
  const t = normTags(tags);
  if (!t) return null;
  if (db.prepare("UPDATE sop_steps SET tags=? WHERE id=?").run(t, id).changes <= 0) return null;
  return t.split(",").filter(Boolean);
}

// The player reads the latest published SNAPSHOT (immutable) — never the live draft rows.
export function getPublishedSopBySlug(slug) {
  const s = db.prepare("SELECT * FROM sops WHERE slug=? AND status='published'").get(String(slug));
  if (!s) return null;
  const v = db.prepare("SELECT * FROM sop_versions WHERE sop_id=? ORDER BY version DESC LIMIT 1").get(s.id);
  let snap = {}; try { snap = JSON.parse(v?.snapshot || "{}"); } catch { snap = {}; }
  return { slug: s.slug, title: snap.title || s.title, business: snap.business || s.business, category: snap.category || s.category,
    visibility: s.visibility, version: v?.version || s.version, published_at: s.published_at, steps: Array.isArray(snap.steps) ? snap.steps : [] };
}

// The project's canonical camera list, derived from the Site Survey (tool "survey2"): every placed
// camera device (k==="cam") across all floors, with its name/tag and view photo. This is the single
// source of truth the CCTV mockup grid — and later the proposal/PDF — reflect, so cameras are entered
// ONCE, in the survey, and everything downstream builds from them.
// The survey blob to RENDER for a project: the current `survey2` row, or — for a project whose survey
// predates that tool — the legacy `survey` row run through the read-time adapter (B11). Read-only: the
// adapted blob carries `__legacyAdapted` and the outbound sync gate refuses to post it back, so no
// amount of reading converts a legacy project. Every server-side renderer/derivation goes through here.
// True when a project's survey exists ONLY in the legacy `survey` store. Its cameras reach the roster
// through the read-time adapter, but every writer reads the raw `survey2` row — correctly, so an
// adapted blob can never round-trip through a write — and there isn't one, so a rename or a photo
// cannot land. Callers use this to say WHY rather than blame a concurrent edit (B15).
export function surveyIsLegacyOnly(accessId) {
  if (toolHasData("survey2", getToolData(accessId, "survey2")?.data)) return false;
  return !!legacySurveyToSurvey2(getToolData(accessId, "survey")?.data || null);
}

export function getSurveyBlobForRender(accessId) {
  const row = getToolData(accessId, "survey2");
  if (toolHasData("survey2", row?.data)) return row?.data || null;
  const legacy = getToolData(accessId, "survey")?.data;
  const adapted = legacy ? legacySurveyToSurvey2(legacy) : null;
  return adapted ? JSON.stringify(adapted) : (row?.data || null);
}

export function getProjectCameras(accessId) {
  const row = { data: getSurveyBlobForRender(accessId) };
  const out = [];
  try {
    const d = JSON.parse(row?.data || "{}");
    const floors = Array.isArray(d.floors) ? d.floors : [];
    floors.forEach((f, fi) => {
      (Array.isArray(f?.devices) ? f.devices : []).forEach((dev, di) => {
        if (dev && dev.k === "cam") {
          out.push({
            id: dev.cid || null,            // stable camera id (stamped on proposal import) — the target of proposal_line_item.camera_id
            name: dev.name || null,          // permanent identity (e.g. "Camera 5")
            locName: dev.locName || null,    // geometry-derived location name (e.g. "Dining 1") — the preferred display label
            placementType: dev.placementType || null,   // "inside" | "outside"
            tag: dev.tag || null,
            photo: dev.photo || null,       // /api/media/:id (or a legacy/fallback data-URL)
            photoName: dev.photoName || null,
            aim: Number.isFinite(dev.aim) ? dev.aim : null,   // heading in degrees (0–359); the survey tool already stores this
            floor: fi,
            floorName: f?.name || `Floor ${fi + 1}`,
            x: Number.isFinite(dev.x) ? dev.x : null,         // placement on the floor plan (percent) — for View Placement
            y: Number.isFinite(dev.y) ? dev.y : null,
            di,                              // index in floors[fi].devices — the locator for setSurveyCameraPhoto
          });
        }
      });
    });
  } catch { /* bad blob → no cameras */ }
  return out;
}

// ALL placed survey devices across floors, normalized through the ONE device model (survey2-model
// surveyDevices) — stable id + deterministic code (C3) + kindName + identity/label/loc + x/y percent.
// Never a second device model; the AI device resolver and any device-aware feature read THIS.
export function getProjectDevices(accessId) {
  try { return surveyDevices(parseSurveyFloors(getSurveyBlobForRender(accessId))); }
  catch { return []; }
}

// Attach / replace / clear a survey camera's view photo, targeting one device by (floor, di) — the
// locator getProjectCameras hands out. This is the server-side twin the page-level camera list writes
// through, so a photo edited there lands in the same survey2 blob the survey tool and mockup read.
// (photo=null clears it.) Returns the refreshed camera list, or null if the target no longer matches.
export function setSurveyCameraPhoto(accessId, floor, di, photo, photoName) {
  const row = getToolData(accessId, "survey2");
  let d;
  try { d = JSON.parse(row?.data || "{}"); } catch { return null; }
  const dev = d?.floors?.[floor]?.devices?.[di];
  if (!dev || dev.k !== "cam") return null;         // moved/removed since read → refuse rather than clobber
  dev.photo = photo || null;
  dev.photoName = photo ? (photoName || dev.photoName || dev.name || null) : null;
  saveToolData(accessId, "survey2", JSON.stringify(d), "camera-list");
  return getProjectCameras(accessId);
}

// Rename one survey camera, targeting it by its stable cid (the id getProjectCameras hands out). The
// name lives ONCE in the survey2 blob, so this is the single write every surface (survey, mockup,
// proposal) routes a rename through — a rename anywhere shows everywhere. Returns the refreshed camera
// list, or null if no camera has that cid. (Name is part of the tool fingerprint, so a rename after
// approval re-opens it — same as renaming in the survey tool.)
export function setSurveyCameraName(accessId, cid, name) {
  if (!cid) return null;
  const row = getToolData(accessId, "survey2");
  let d;
  try { d = JSON.parse(row?.data || "{}"); } catch { return null; }
  const floors = Array.isArray(d.floors) ? d.floors : [];
  let hit = null;
  for (const f of floors) {
    const dev = (Array.isArray(f?.devices) ? f.devices : []).find((x) => x && x.k === "cam" && x.cid === cid);
    if (dev) { hit = dev; break; }
  }
  if (!hit) return null;                              // cid no longer exists → refuse rather than clobber
  const clean = String(name || "").trim().slice(0, 60);
  hit.name = clean || hit.name || null;
  saveToolData(accessId, "survey2", JSON.stringify(d), "camera-list");
  return getProjectCameras(accessId);
}

// ---- Bug reports — the site-wide "Report a bug" button files here; the /bugs portal resolves them ----
export const BUG_SEVERITIES = ["low", "medium", "high", "critical"];
const cleanSeverity = (s) => (BUG_SEVERITIES.includes(String(s || "").toLowerCase()) ? String(s).toLowerCase() : "medium");
// A short human area label derived from the route, so bugs are groupable/filterable without asking the
// reporter. Staff can override it later via setBugMeta.
export function areaFromPath(path) {
  const p = String(path || "").toLowerCase();
  const m = [
    [/^\/project\b/, "Project"], [/^\/adt/, "ADT"], [/^\/assessment\b/, "Assessment"],
    [/^\/application\b/, "Application"], [/^\/apply\b/, "Hiring"], [/^\/tech\b/, "Tech"],
    [/^\/dashboard\b/, "Dashboard"], [/^\/expenses\b/, "Finance"], [/^\/bugs\b/, "Bugs"],
    [/^\/dev\b/, "Developer"], [/^\/id-scan|^\/face-verify|^\/biometr/, "Identity"],
    [/^\/login|^\/go\b/, "Login"], [/^\/service/, "Service"],
  ].find(([re]) => re.test(p));
  if (m) return m[1];
  const seg = p.split("/").filter(Boolean)[0];
  return seg ? seg.charAt(0).toUpperCase() + seg.slice(1) : "Other";
}
export function createBugReport({ url, path, description, imageUrl, imageUrls, context, reporter, role, userAgent, severity, area }) {
  const desc = String(description || "").trim().slice(0, 4000);
  if (!desc) return { error: "Describe the bug first." };
  // Accept an array (multi-screenshot) or a single URL. Cap at 10, keep the first in image_url.
  let urls = Array.isArray(imageUrls) ? imageUrls : (imageUrl ? [imageUrl] : []);
  urls = urls.filter((u) => typeof u === "string" && u).map((u) => u.slice(0, 500)).slice(0, 10);
  const first = urls[0] || null;
  let ctx = null;
  if (context && typeof context === "object") { try { ctx = JSON.stringify(context).slice(0, 8000); } catch { ctx = null; } }
  const sev = cleanSeverity(severity);
  const ar = (area && String(area).trim()) ? String(area).trim().slice(0, 40) : areaFromPath(path);
  const info = db.prepare(
    `INSERT INTO bug_reports (url, path, description, image_url, image_urls, context, reporter, role, user_agent, severity, area)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(String(url || "").slice(0, 500), String(path || "").slice(0, 300), desc,
        first, urls.length ? JSON.stringify(urls) : null, ctx,
        reporter ? String(reporter).slice(0, 120) : null,
        role ? String(role).slice(0, 40) : null,
        userAgent ? String(userAgent).slice(0, 400) : null,
        sev, ar);
  return { ok: true, id: info.lastInsertRowid };
}
// Staff triage edit — set severity and/or area on an existing report.
export function setBugMeta(id, { severity, area } = {}) {
  const sets = [], vals = [];
  if (severity !== undefined) { sets.push("severity=?"); vals.push(cleanSeverity(severity)); }
  if (area !== undefined) { sets.push("area=?"); vals.push(area ? String(area).trim().slice(0, 40) : null); }
  if (!sets.length) return { ok: false };
  const r = db.prepare(`UPDATE bug_reports SET ${sets.join(", ")} WHERE id=?`).run(...vals, +id);
  return { ok: r.changes > 0 };
}
export function listBugReports(status) {
  const where = status === "open" ? "WHERE status='open'" : status === "resolved" ? "WHERE status='resolved'" : "";
  return db.prepare(`SELECT * FROM bug_reports ${where} ORDER BY (status='open') DESC, id DESC LIMIT 500`).all();
}
export function resolveBugReport(id, on, by) {
  const r = db.prepare(
    `UPDATE bug_reports SET status=?, resolved_at=?, resolved_by=? WHERE id=?`
  ).run(on ? "resolved" : "open", on ? new Date().toISOString() : null, on ? (by || null) : null, +id);
  return { ok: r.changes > 0 };
}
export function setBugFixPrompt(id, prompt) {
  const r = db.prepare(`UPDATE bug_reports SET fix_prompt=? WHERE id=?`).run(String(prompt || "").slice(0, 4000), +id);
  return { ok: r.changes > 0 };
}
export function setBugUiPrompt(id, prompt) {
  const r = db.prepare(`UPDATE bug_reports SET ui_prompt=? WHERE id=?`).run(String(prompt || "").slice(0, 6000), +id);
  return { ok: r.changes > 0 };
}

// Autosaved bug draft (one per owner). `shots` is a bounded JSON array of { url, cleanUrl, shapes }.
export function getBugDraft(owner) {
  if (!owner) return null;
  return db.prepare("SELECT description, shots, updated_at FROM bug_drafts WHERE owner_key=?").get(String(owner)) || null;
}
export function saveBugDraft(owner, { description, shots } = {}) {
  if (!owner) return { ok: false };
  const s = Array.isArray(shots) && shots.length ? JSON.stringify(shots).slice(0, 300000) : null;
  db.prepare(
    `INSERT INTO bug_drafts (owner_key, description, shots, updated_at)
     VALUES (?, ?, ?, datetime('now','localtime'))
     ON CONFLICT(owner_key) DO UPDATE SET description=excluded.description, shots=excluded.shots, updated_at=excluded.updated_at`
  ).run(String(owner), String(description || "").slice(0, 4000), s);
  return { ok: true };
}
export function deleteBugDraft(owner) {
  if (!owner) return { ok: false };
  db.prepare("DELETE FROM bug_drafts WHERE owner_key=?").run(String(owner));
  return { ok: true };
}

// ===================================================================================================
// Bug QUEUE (Phase 1): the /bugs portal doubles as a sequential Claude Code task queue.
// One bug runs at a time. Order = queue_position ASC; severity only SEEDS the default order + breaks ties.
// Global mode lives in app_secrets.BUG_QUEUE_MODE: "running" (claim freely) | "stop_after_current" (finish
// the running bug, claim no more). A `failed` result FORCES stop_after_current so a shaky fix never stacks
// under the next bug. Human clicks Resolve separately — queue_status never sets `status`.
// ===================================================================================================
const QUEUE_SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const QUEUE_STALE_MS = 20 * 60 * 1000;   // a Running bug with no heartbeat this long is surfaced as "stuck"

export function getBugQueueMode() {
  return getSecret("BUG_QUEUE_MODE") === "stop_after_current" ? "stop_after_current" : "running";
}
export function setBugQueueMode(mode) {
  const m = mode === "stop_after_current" ? "stop_after_current" : "running";
  db.prepare(`INSERT INTO app_secrets (key, value, updated_at) VALUES ('BUG_QUEUE_MODE', ?, datetime('now','localtime'))
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(m);
  return { ok: true, mode: m };
}

// Enqueue bugs. Either `ids` (explicit selection, kept IN ORDER) or `allOpen` (every open, not-yet-queued
// bug, ordered by severity then recency as the default). Idempotent: only open + not-already-queued rows
// are touched; positions append after the current tail, so re-queueing never reorders what's ahead.
export function enqueueBugs({ ids, allOpen } = {}) {
  let rows;
  if (allOpen) {
    rows = db.prepare("SELECT id, severity FROM bug_reports WHERE status='open' AND queue_status IS NULL").all();
    rows.sort((a, b) => (QUEUE_SEV_RANK[b.severity] || 2) - (QUEUE_SEV_RANK[a.severity] || 2) || b.id - a.id);
  } else {
    const seen = new Set(); rows = [];
    for (const n of (Array.isArray(ids) ? ids : [])) {
      const id = +n; if (!id || seen.has(id)) continue; seen.add(id);
      const r = db.prepare("SELECT id FROM bug_reports WHERE id=? AND status='open' AND queue_status IS NULL").get(id);
      if (r) rows.push(r);
    }
  }
  if (!rows.length) return { ok: true, queued: [] };
  const up = db.prepare("UPDATE bug_reports SET queue_status='queued', queue_position=? WHERE id=? AND status='open' AND queue_status IS NULL");
  const queued = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    let pos = db.prepare("SELECT COALESCE(MAX(queue_position),0) AS m FROM bug_reports WHERE queue_status IN ('queued','running')").get().m || 0;
    for (const r of rows) { pos += 1; if (up.run(pos, r.id).changes) queued.push(r.id); }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, queued };
}

// Atomically claim the next queued bug for the runner. Returns the FULL bug row, or null when mode is
// stop_after_current, a bug is already running, or the queue is empty. The guarded UPDATE + the IMMEDIATE
// write lock make it impossible for two runners/workers to both win — the only lock authority (not the UI).
export function claimNextBug() {
  if (getBugQueueMode() === "stop_after_current") return null;
  const now = new Date().toISOString();
  let claimed = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db.prepare(`
      UPDATE bug_reports SET queue_status='running', queue_lease=?, attempt_count=attempt_count+1
      WHERE id = (SELECT id FROM bug_reports WHERE queue_status='queued' ORDER BY queue_position ASC, id ASC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM bug_reports WHERE queue_status='running')
    `).run(now);
    if (res.changes === 1) {
      claimed = db.prepare("SELECT * FROM bug_reports WHERE queue_status='running' LIMIT 1").get();
      db.prepare("INSERT INTO bug_runs (bug_id, attempt, state) VALUES (?,?, 'running')").run(claimed.id, claimed.attempt_count);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return claimed;
}

// Runner liveness — refresh the lease of the running bug so it isn't flagged stuck.
export function heartbeatBug(id) {
  const r = db.prepare("UPDATE bug_reports SET queue_lease=? WHERE id=? AND queue_status='running'").run(new Date().toISOString(), +id);
  return { ok: r.changes > 0 };
}

// Record the outcome of a run. outcome 'review' (Ready for Review) or 'failed'. A failure also flips the
// queue to stop_after_current. Closes the open bug_runs row (or inserts one if the claim's was lost).
export function finishBugRun(id, { outcome, summary, filesChanged, branch, commitSha, validation, error, repoUrl } = {}) {
  const out = outcome === "review" ? "review" : "failed";
  const bug = db.prepare("SELECT id, attempt_count FROM bug_reports WHERE id=?").get(+id);
  if (!bug) return { ok: false, error: "No such bug." };
  // Self-configure the repo web URL (for View Branch / View Commit) from the runner's own remote — the
  // project's remote, never hardcoded. Stored once in the vault; accepts only an https github-style URL.
  if (typeof repoUrl === "string" && /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repoUrl.replace(/\.git$/, ""))) {
    try { db.prepare(`INSERT INTO app_secrets (key, value, updated_at) VALUES ('GITHUB_REPO_URL', ?, datetime('now','localtime'))
                      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(repoUrl.replace(/\.git$/, "")); } catch { /* non-fatal */ }
  }
  const fc  = Array.isArray(filesChanged) ? JSON.stringify(filesChanged).slice(0, 20000) : null;
  const val = validation ? JSON.stringify(validation).slice(0, 20000) : null;
  const sum = summary ? String(summary).slice(0, 8000) : null;
  const err = error ? String(error).slice(0, 4000) : null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const run = db.prepare("SELECT id FROM bug_runs WHERE bug_id=? AND state='running' ORDER BY id DESC LIMIT 1").get(+id);
    if (run) {
      db.prepare(`UPDATE bug_runs SET state=?, finished_at=datetime('now','localtime'), summary=?, files_changed=?, branch=?, commit_sha=?, validation=?, error=? WHERE id=?`)
        .run(out, sum, fc, branch || null, commitSha || null, val, err, run.id);
    } else {
      db.prepare(`INSERT INTO bug_runs (bug_id, attempt, state, finished_at, summary, files_changed, branch, commit_sha, validation, error)
                  VALUES (?,?,?,datetime('now','localtime'),?,?,?,?,?,?)`)
        .run(+id, bug.attempt_count, out, sum, fc, branch || null, commitSha || null, val, err);
    }
    db.prepare("UPDATE bug_reports SET queue_status=?, queue_lease=NULL WHERE id=?").run(out, +id);
    if (out === "failed") {
      db.prepare(`INSERT INTO app_secrets (key, value, updated_at) VALUES ('BUG_QUEUE_MODE','stop_after_current',datetime('now','localtime'))
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run();
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, outcome: out };
}

// Re-queue a failed or in-review bug (manual, never automatic). Appends at the tail.
export function retryBug(id) {
  const b = db.prepare("SELECT queue_status FROM bug_reports WHERE id=?").get(+id);
  if (!b || !["failed", "review"].includes(b.queue_status || "")) return { ok: false, error: "Only a failed or in-review bug can be re-queued." };
  const pos = (db.prepare("SELECT COALESCE(MAX(queue_position),0) AS m FROM bug_reports WHERE queue_status IN ('queued','running')").get().m || 0) + 1;
  db.prepare("UPDATE bug_reports SET queue_status='queued', queue_position=?, queue_lease=NULL WHERE id=?").run(pos, +id);
  return { ok: true };
}

// Pull a bug out of the queue (not one that's running).
export function dequeueBug(id) {
  const r = db.prepare("UPDATE bug_reports SET queue_status=NULL, queue_position=NULL WHERE id=? AND queue_status IN ('queued','review','failed')").run(+id);
  return { ok: r.changes > 0 };
}

// Reorder the QUEUED bugs (drag-and-drop). `orderedIds` is the desired front-to-back order; only ids that
// are currently queued count, and any queued id the caller omitted keeps its slot at the end (so nothing is
// lost). The RUNNING bug is never touched — reordering future work can't disturb what Claude is doing now.
export function reorderQueue(orderedIds) {
  const queued = db.prepare("SELECT id FROM bug_reports WHERE queue_status='queued' ORDER BY queue_position ASC, id ASC").all().map((r) => r.id);
  const want = (Array.isArray(orderedIds) ? orderedIds : []).map((n) => +n).filter((id) => queued.includes(id));
  const seen = new Set(want);
  const final = [...want, ...queued.filter((id) => !seen.has(id))];   // omitted queued ids keep their order at the tail
  db.exec("BEGIN IMMEDIATE");
  try {
    const up = db.prepare("UPDATE bug_reports SET queue_position=? WHERE id=? AND queue_status='queued'");
    let pos = 0;
    for (const id of final) { pos += 1; up.run(pos, id); }   // dense 1..N; claim reads MIN among queued, so only order matters
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { ok: true, order: final };
}

// Compact queue snapshot for the /bugs bar: mode, the running bug, the next few, counts, stuck flag.
export function getBugQueueState() {
  const mode = getBugQueueMode();
  const running = db.prepare("SELECT id, description, queue_lease FROM bug_reports WHERE queue_status='running' LIMIT 1").get() || null;
  const next = db.prepare("SELECT id, description FROM bug_reports WHERE queue_status='queued' ORDER BY queue_position ASC, id ASC LIMIT 20").all();
  const counts = {};
  for (const r of db.prepare("SELECT queue_status qs, COUNT(*) n FROM bug_reports WHERE queue_status IS NOT NULL GROUP BY queue_status").all()) counts[r.qs] = r.n;
  let stuck = false;
  if (running?.queue_lease) { const t = Date.parse(running.queue_lease); if (t && Date.now() - t > QUEUE_STALE_MS) stuck = true; }
  return {
    mode,
    running: running ? { id: running.id, description: running.description } : null,
    next: next.map((b) => ({ id: b.id, description: b.description })),
    counts, stuck,
  };
}

// Recent runs for one bug (latest first) — the Fix section shows the newest.
export function getBugRuns(id, limit = 5) {
  return db.prepare("SELECT * FROM bug_runs WHERE bug_id=? ORDER BY id DESC LIMIT ?").all(+id, Math.max(1, Math.min(50, +limit || 5)));
}

// Approved job-site add-ons (addendums) — customer totals fold into the amount owed.
// ---- The customer email ledger (Stage 5) ---------------------------------------------------------
// claimCustomerEmail: take the claim, or return false because this email already went. The INSERT is the
// lock — checking first and inserting after would leave a window two senders can both pass through.
export function claimCustomerEmail(accessId, key) {
  try {
    const r = db.prepare("INSERT OR IGNORE INTO customer_email_log (project_access_id, key) VALUES (?,?)")
      .run(String(accessId), String(key));
    return r.changes > 0;
  } catch { return false; }   // never let a ledger problem send an email twice
}
// Release a claim whose send FAILED, so a later attempt may try again. A skip is not a failure: an email
// suppressed because the project is a demo, or because email is switched off, has had its one chance.
export function releaseCustomerEmail(accessId, key) {
  try { db.prepare("DELETE FROM customer_email_log WHERE project_access_id=? AND key=?").run(String(accessId), String(key)); } catch {}
}
export function customerEmailSent(accessId, key) {
  try { return !!db.prepare("SELECT 1 FROM customer_email_log WHERE project_access_id=? AND key=?").get(String(accessId), String(key)); }
  catch { return false; }
}
// Record the outcome against a claim already taken — for the Job Log and for debugging a quiet inbox.
export function noteCustomerEmail(accessId, key, result) {
  try { db.prepare("UPDATE customer_email_log SET result=? WHERE project_access_id=? AND key=?").run(String(result || "").slice(0, 120), String(accessId), String(key)); } catch {}
}
// Every email this project has been sent, newest first — the office's answer to "did they get it?".
export function customerEmailsFor(accessId) {
  try { return db.prepare("SELECT key, sent_at, result FROM customer_email_log WHERE project_access_id=? ORDER BY sent_at DESC").all(String(accessId)); }
  catch { return []; }
}

export function getApprovedAddons(accessId) {
  const rec = getToolData(accessId, "addendum");
  let list = [];
  // Approved AND still matching the signed content (fingerprint) — an edited add-on drops out until re-signed.
  try { list = (JSON.parse(rec?.data || "{}").addendums || []).filter((a) => a && addendumSignatureCurrent(a)); } catch { list = []; }
  const each = list.map((a) => {
    const { discount, total } = addendumTotals(a);
    return {
      id: a.id, title: a.title || "Job-site add-on", signedName: a.signedName || null, signedAt: a.signedAt || null,
      discount, total, // customer owes the discounted total
      // B6: a missing quantity is NOT a quantity of one. addendumTotals (the money formula, and the
      // thing a signature is bound to) counts it as 0, and this array is copied straight into a clone
      // by cloneProposal — so `|| 1` here meant an add-on that billed $0 came back as a charge in the
      // new draft. Both ends now read 0, which is also the house rule: never manufacture a number.
      items: (a.items || []).map((it) => ({ name: it.name, qty: +it.qty || 0, price: +it.price || 0 })),
    };
  });
  return { total: each.reduce((s, a) => s + a.total, 0), list: each };
}

// Pending job-site add-ons — customer-visible, PRICED, awaiting approval. Surfaced as a separate
// "pending" line on the balance; NOT added to the amount due until the customer approves (then they
// fold into getApprovedAddons). Excludes voided / declined / needs-pricing / already-approved.
export function getPendingAddons(accessId) {
  const rec = getToolData(accessId, "addendum");
  let list = [];
  try { list = (JSON.parse(rec?.data || "{}").addendums || []).filter(addendumAwaitingCustomer); } catch { list = []; }
  const each = list.map((a) => {
    return { id: a.id, title: a.title || "Job-site add-on", total: addendumTotals(a).total };
  });
  return { total: each.reduce((s, a) => s + a.total, 0), list: each, count: each.length };
}

// ---- Inquiry notes + appointment point-of-contact ----
export function getProjectNotes(accessId) {
  return db.prepare("SELECT * FROM project_notes WHERE project_access_id=? ORDER BY id DESC LIMIT 100").all(String(accessId)).map((r) => ({ ...r }));
}
// Notes for one surface (e.g. 'survey'). Legacy rows have scope NULL → treated as 'general'.
export function getScopedNotes(accessId, scope) {
  return db.prepare("SELECT * FROM project_notes WHERE project_access_id=? AND COALESCE(scope,'general')=? ORDER BY id DESC LIMIT 100")
    .all(String(accessId), String(scope)).map((r) => ({ ...r }));
}
export function addProjectNote(accessId, { role, name, body, scope, anchor, isPublic }) {
  // A customer's note is always public; staff choose (default internal).
  const pub = role === "customer" ? 1 : (isPublic ? 1 : 0);
  db.prepare("INSERT INTO project_notes (project_access_id, author_role, author_name, body, scope, anchor, public) VALUES (?,?,?,?,?,?,?)")
    .run(String(accessId), String(role || "").slice(0, 30) || null, String(name || "").slice(0, 120) || null, String(body || "").slice(0, 2000), String(scope || "general").slice(0, 20), anchor ? String(anchor).slice(0, 80) : null, pub);
  return scope ? getScopedNotes(accessId, scope) : getProjectNotes(accessId);
}

// ---- Phase 3.2 structured feedback capture (scope='feedback' notes) ----
// Record a categorized feedback/objection item, optionally bound to a specific survey device. Starts
// 'open'. Reuses project_notes (so it rides the existing visibility machinery); the feedback_* columns
// carry the taxonomy + review status + device link. Returns the refreshed feedback list.
export function addFeedbackNote(accessId, { role, name, body, kind, deviceId, deviceLabel }) {
  const pub = role === "customer" ? 1 : 0;   // staff-captured feedback is internal by default
  db.prepare(`INSERT INTO project_notes
    (project_access_id, author_role, author_name, body, scope, public, feedback_kind, feedback_status, feedback_device_id, feedback_device_label)
    VALUES (?,?,?,?,'feedback',?,?,'open',?,?)`)
    .run(String(accessId), String(role || "").slice(0, 30) || null, String(name || "").slice(0, 120) || null,
      String(body || "").slice(0, 2000), pub, String(kind || "feedback:other").slice(0, 40),
      deviceId != null ? String(deviceId).slice(0, 80) : null, deviceLabel ? String(deviceLabel).slice(0, 120) : null);
  return listFeedback(accessId);
}
export function listFeedback(accessId) {
  return db.prepare("SELECT * FROM project_notes WHERE project_access_id=? AND scope='feedback' ORDER BY id DESC LIMIT 200")
    .all(String(accessId)).map((r) => ({ ...r }));
}
// Advance a feedback item's review status (open → reviewed → resolved). Caller enforces the role.
export function setFeedbackStatus(accessId, id, status) {
  const ok = ["open", "reviewed", "resolved"].includes(String(status));
  if (!ok) return null;
  const row = db.prepare("SELECT * FROM project_notes WHERE id=? AND project_access_id=? AND scope='feedback'").get(Number(id), String(accessId));
  if (!row) return null;
  db.prepare("UPDATE project_notes SET feedback_status=? WHERE id=?").run(String(status), Number(id));
  return listFeedback(accessId);
}

// Set a note public/internal outright (admin/manager). Always clears any pending request.
export function setNotePublic(accessId, id, isPublic) {
  db.prepare("UPDATE project_notes SET public=?, pending_public=0 WHERE id=? AND project_access_id=?")
    .run(isPublic ? 1 : 0, Number(id), String(accessId));
  return getProjectNotes(accessId);
}
// A tech/sales rep requests public — flags it pending for an admin/manager to approve.
export function requestNotePublic(accessId, id) {
  db.prepare("UPDATE project_notes SET pending_public=1 WHERE id=? AND project_access_id=? AND public=0")
    .run(Number(id), String(accessId));
  return getProjectNotes(accessId);
}
// Job Log events — append-only activity (calls, etc.), newest first.
export function getProjectEvents(accessId) {
  return db.prepare("SELECT * FROM project_events WHERE project_access_id=? ORDER BY id DESC LIMIT 200").all(String(accessId)).map((r) => ({ ...r }));
}
// Dashboard launchpad: per-user recently-opened projects + the cross-project business feed.
export function recordProjectView(userId, accessId) {
  if (!userId || !accessId) return;
  try {
    db.prepare(`INSERT INTO project_views (user_id, project_access_id, last_viewed_at)
                VALUES (?, ?, datetime('now','localtime'))
                ON CONFLICT(user_id, project_access_id) DO UPDATE SET last_viewed_at = datetime('now','localtime')`)
      .run(Number(userId), String(accessId));
  } catch { /* view tracking is best-effort — never block the project page */ }
}
export function getRecentProjectIdsForUser(userId, limit = 6) {
  if (!userId) return [];
  try {
    return db.prepare("SELECT project_access_id FROM project_views WHERE user_id=? ORDER BY last_viewed_at DESC LIMIT ?")
      .all(Number(userId), Number(limit)).map((r) => r.project_access_id);
  } catch { return []; }
}
// Recent BUSINESS events (the Job Log), cross-project — never the login/PIN audit noise (that's login_logs).
export function getRecentBusinessEvents(limit = 6) {
  return db.prepare(`
    SELECT e.id, e.kind, e.label, e.actor, e.created_at, e.project_access_id, p.customer AS project_customer
    FROM project_events e LEFT JOIN projects p ON p.access_id = e.project_access_id
    ORDER BY e.id DESC LIMIT ?
  `).all(Number(limit)).map((r) => ({ ...r }));
}
export function logProjectEvent(accessId, { kind, label, actor, money = false }) {
  db.prepare("INSERT INTO project_events (project_access_id, kind, label, actor, money) VALUES (?,?,?,?,?)")
    .run(String(accessId), String(kind || "note").slice(0, 30), String(label || "").slice(0, 300) || null, String(actor || "").slice(0, 120) || null, money ? 1 : 0);
  return getProjectEvents(accessId);
}
export function setProjectPoc(accessId, { name, phone }) {
  db.prepare("UPDATE projects SET poc_name=?, poc_phone=? WHERE access_id=?")
    .run(String(name || "").slice(0, 120) || null, String(phone || "").slice(0, 40) || null, String(accessId));
  return getJobByAccessId(accessId);
}

export function getStageAcceptances(accessId) {
  const rows = db.prepare("SELECT stage, accepted_by, created_at, fingerprint FROM stage_acceptances WHERE project_access_id=?").all(String(accessId));
  const out = {};
  rows.forEach((r) => { out[r.stage] = { by: r.accepted_by, at: r.created_at, fingerprint: r.fingerprint || null }; });
  return out;
}
// A SIGNED survey is a record, not a working copy. ASC0055 was signed off and was still overwritten
// twice by a stale device copy, so the signature has to mean something at the write path: once the
// site survey is accepted, only an admin may change it. Scoped to the survey tools — the mockup and
// the schedule keep their own rules.
// WHY a survey is locked, or null. Two rules, because the first one alone did not cover ASC0055:
//   "site_survey_acceptance" — the customer signed off the survey itself.
//   "signed_proposal"        — the customer signed a proposal for this project. The survey is what
//                              that proposal was priced and drawn from, so changing it afterwards
//                              edits the thing under a signature. ASC0055 is covered by THIS rule.
export function surveyLockReason(accessId) {
  const id = String(accessId);
  if (db.prepare("SELECT 1 FROM stage_acceptances WHERE project_access_id=? AND stage='site_survey'").get(id)) return "site_survey_acceptance";
  if (db.prepare("SELECT 1 FROM proposals WHERE project_access_id=? AND signed_name IS NOT NULL LIMIT 1").get(id)) return "signed_proposal";
  return null;
}
export function surveyIsSigned(accessId) {
  return !!surveyLockReason(accessId);
}
// Who may write a signed survey, and why a write was turned away. Returns null when the write may
// proceed, or a reason string, which the caller both returns to the client and records.
// Only a survey the CUSTOMER signed is admin-only. A signed PROPOSAL does not lock the survey: the
// proposal is the signed document, the survey is the working drawing behind it, and techs on live
// jobs need it. The overwrite that wiped ASC0055 is stopped by the claim + lease + reconcile gates,
// which apply to every survey regardless — a lock on staff was never what stood between it and the
// loss. Every edit to a job with a signed proposal is still recorded (see signedJobEditNote).
export function signedSurveyRefusal(accessId, tool, role) {
  if (tool !== "survey" && tool !== "survey2") return null;
  if (surveyLockReason(accessId) !== "site_survey_acceptance") return null;
  if (role === "admin") return null;
  return "This survey is signed off — only an admin can change it.";
}
// Not a refusal — a note. Returned when the write is going ahead on a job whose proposal is signed,
// so the caller records who changed the drawing behind a signed document.
export function signedJobEditNote(accessId, tool) {
  if (tool !== "survey" && tool !== "survey2") return null;
  return surveyLockReason(accessId) === "signed_proposal" ? "Edit saved to a job with a signed proposal." : null;
}
export function logSurveyWriteRefusal(accessId, tool, actor, role, reason, bytes, outcome = "refused") {
  db.prepare("INSERT INTO survey_write_refusals (project_access_id, tool, actor, role, reason, bytes, outcome) VALUES (?,?,?,?,?,?,?)")
    .run(String(accessId), String(tool), actor || null, role || null, String(reason), Number.isFinite(+bytes) ? +bytes : null, String(outcome));
}
export function getSurveyWriteRefusals(accessId, limit = 50) {
  return db.prepare("SELECT tool, actor, role, reason, bytes, outcome, created_at FROM survey_write_refusals WHERE project_access_id=? ORDER BY id DESC LIMIT ?")
    .all(String(accessId), Math.max(1, Math.min(500, +limit || 50)));
}

// Re-approving with a new fingerprint UPDATES the record (INSERT OR IGNORE would keep the stale
// one), so a fresh approval after a change captures the current data's fingerprint.
export function acceptStage(accessId, stage, byName, fingerprint) {
  db.prepare(`
    INSERT INTO stage_acceptances (project_access_id, stage, accepted_by, fingerprint, created_at)
    VALUES (?,?,?,?,datetime('now','localtime'))
    ON CONFLICT(project_access_id, stage)
    DO UPDATE SET accepted_by=excluded.accepted_by, fingerprint=excluded.fingerprint, created_at=excluded.created_at
  `).run(String(accessId), String(stage), byName || null, fingerprint || null);
  return getStageAcceptances(accessId);
}
// Server-authoritative per-tool meta: does the tool have data, and its current fingerprint.
// Uses the project_tool_data backup + lib/tool-data.js so the gate agrees with what the customer sees.
export function getToolMeta(accessId) {
  // The redesigned survey tool writes "survey2"; prefer it, fall back to the legacy "survey"
  // store for older projects so their approvals keep working.
  const s2Row = getToolData(accessId, "survey2");
  const surveyTool = toolHasData("survey2", s2Row?.data) ? "survey2" : "survey";
  const surveyRow = surveyTool === "survey2" ? s2Row : getToolData(accessId, "survey");
  const mockupRow = getToolData(accessId, "mockup");
  // Shipment tracking: count + all-delivered, so the office-only "shipping" step can stay hidden
  // until a tracking # exists and auto-complete once every package is delivered.
  const trackRow = getToolData(accessId, "tracking");
  let trkCount = 0, trkDelivered = false;
  try {
    const t = JSON.parse(trackRow?.data || "{}");
    const list = Array.isArray(t.shipments) ? t.shipments : (t.number ? [t] : []);
    const ships = list.filter((s) => s && s.number);
    trkCount = ships.length;
    trkDelivered = ships.length > 0 && ships.every((s) => (typeof s.stage === "number" ? s.stage : 0) === 4);
  } catch { /* bad blob */ }
  // Job-site add-ons count, so the "Add-ons" step stays hidden for the customer until one is submitted.
  // Exclude tech-submitted ones still awaiting office pricing (needsPricing) — the customer shouldn't
  // see an add-on before the office has set its price.
  const addRow = getToolData(accessId, "addendum");
  let addCount = 0, addAwaiting = 0;
  try {
    const addList = JSON.parse(addRow?.data || "{}").addendums || [];
    addCount = addList.filter((a) => !a?.needsPricing).length;
    // B13: priced add-ons still waiting on the customer's signature — the fact behind their "Sign" CTA.
    addAwaiting = addList.filter(addendumAwaitingCustomer).length;
  } catch { /* bad blob */ }
  // Scheduled visits (survey + install share this store): drives "Scheduling" step green/open state
  // and keeps the scheduler hidden from the customer until a real booking exists.
  const schedRow = getToolData(accessId, "schedule");
  let schedCount = 0;
  try { const s = JSON.parse(schedRow?.data || "{}"); schedCount = (Array.isArray(s.events) ? s.events : []).length; } catch { /* bad blob */ }
  // Install work order + QC checklist, derived server-side from their blobs against the active
  // proposal (same pure model the components use) — these are the Phase-2 gate facts.
  const prop = getActiveProposal(accessId);
  const installRow = getToolData(accessId, "install");
  const qcRow = getToolData(accessId, "qc");
  const inst = installProgress(prop, installRow?.data, addRow?.data);
  const issuesOpen = openInstallIssues(accessId);
  const qc = qcProgress(prop, qcRow?.data, installRow?.data, issuesOpen, addRow?.data);
  // Per-item QC states (Phase 3): each carries its own fingerprint so a per-device acceptance binds
  // to exactly that device's identity/install state/checks — editing one device voids only its acceptance.
  const qcItems = qcItemStates(prop, qcRow?.data, installRow?.data, issuesOpen, addRow?.data).map(({ meaning, ...it }) => ({ ...it, fingerprint: toolFingerprint("qc_item", meaning) }));
  return {
    survey: { has: toolHasData(surveyTool, surveyRow?.data), fingerprint: toolFingerprint(surveyTool, surveyRow?.data),
      cameras: surveyTool === "survey2" ? survey2CameraCount(surveyRow?.data) : 0 },   // gates the customer "Visualize" step (render only when cameras are placed)
    mockup: { has: toolHasData("mockup", mockupRow?.data), fingerprint: toolFingerprint("mockup", mockupRow?.data) },
    tracking: { count: trkCount, delivered: trkDelivered },
    addendum: { count: addCount, awaitingSignature: addAwaiting },
    schedule: { count: schedCount, installConfirmed: installAppointmentConfirmed(schedRow?.data) },
    // Install photos = media rows tagged kind "install" (issue photos / survey shots don't count).
    media: { installPhotos: countProjectMedia(accessId, "install") },
    // Open issue flags overlay the claim: any unresolved flag blocks final install completion
    // (there is no blocking/informational distinction in the schema — every flag counts).
    install: { has: !!installRow, ...inst, openIssues: issuesOpen.length },
    // fingerprint = the QC checklist's content, so a sign-off is void the moment a check is changed.
    qc: { has: !!qcRow, ...qc, fingerprint: qcRow ? toolFingerprint("qc", qcRow.data) : null, list: qcItems },
  };
}
// ---- Project media by kind (install photos etc.) ----
export function countProjectMedia(accessId, kind) {
  return db.prepare("SELECT COUNT(*) AS n FROM media WHERE project_access_id=? AND kind=? AND (voided IS NULL OR voided=0)").get(String(accessId), String(kind)).n;
}
export function listProjectMedia(accessId, kind) {
  return db.prepare("SELECT id, kind, w, h, created_by, created_at FROM media WHERE project_access_id=? AND kind=? AND (voided IS NULL OR voided=0) ORDER BY created_at DESC")
    .all(String(accessId), String(kind)).map((r) => ({ ...r }));
}
// Archive, never delete — a voided photo stays on disk for audit but stops counting.
export function voidProjectMedia(id, accessId) {
  return db.prepare("UPDATE media SET voided=1 WHERE id=? AND project_access_id=?").run(String(id), String(accessId)).changes > 0;
}

// ---- Install issue flags ----
export const INSTALL_ISSUE_OPEN = new Set(["NEEDS_REVIEW", "NEEDS_REWORK"]);
export function listInstallIssues(accessId) {
  return db.prepare("SELECT * FROM install_issues WHERE project_access_id=? ORDER BY id DESC").all(String(accessId)).map((r) => ({ ...r }));
}
export function getInstallIssue(id) {
  const r = db.prepare("SELECT * FROM install_issues WHERE id=?").get(Number(id));
  return r ? { ...r } : null;
}
export function openInstallIssues(accessId) {
  return db.prepare("SELECT * FROM install_issues WHERE project_access_id=? AND status IN ('NEEDS_REVIEW','NEEDS_REWORK') ORDER BY id DESC").all(String(accessId)).map((r) => ({ ...r }));
}
export function createInstallIssue(accessId, { targetKind, targetId, stepIdx, targetLabel, reason, note, mediaId, by, byId, role }) {
  const info = db.prepare(`
    INSERT INTO install_issues (project_access_id, target_kind, target_id, step_idx, target_label, reason, note, media_id, raised_by, raised_by_id, raised_role)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(String(accessId), String(targetKind), targetId != null ? String(targetId) : null, stepIdx != null ? Number(stepIdx) : null,
    String(targetLabel || "").slice(0, 160) || null, String(reason || "Other").slice(0, 40), String(note || "").slice(0, 1000) || null,
    mediaId ? String(mediaId) : null, by || null, byId != null ? Number(byId) : null, role || null);
  return getInstallIssue(info.lastInsertRowid);
}
// Patch an issue's mutable fields (status / assignment / fixed / closed). Callers enforce the matrix.
export function updateInstallIssue(id, patch) {
  const allowed = ["status", "assigned_to", "assigned_to_id", "fixed_by", "fixed_at", "closed_by", "closed_at", "note"];
  const keys = Object.keys(patch || {}).filter((k) => allowed.includes(k));
  if (!keys.length) return getInstallIssue(id);
  db.prepare(`UPDATE install_issues SET ${keys.map((k) => `${k}=?`).join(", ")}, updated_at=datetime('now','localtime') WHERE id=?`)
    .run(...keys.map((k) => patch[k] ?? null), Number(id));
  return getInstallIssue(id);
}
// Technician user by display name (the work order stores crew by name) — for targeted notifications.
export function findTechUserByName(name) {
  const n = String(name || "").trim().toLowerCase();
  if (!n) return null;
  const r = db.prepare("SELECT id, name, email, role FROM users WHERE role='tech' AND LOWER(TRIM(name))=? AND (disabled IS NULL OR disabled != 1)").get(n);
  return r ? { ...r } : null;
}

// Tolerant tech resolver for the AI assign flow: exact full name → prefix → first name → contains. Returns
// { user } for a single confident match, { candidates } (<=5) when more than one plausibly matches (so the
// caller can ask which one), or { none:true }. Fails closed — never guesses between same-named/ambiguous techs.
export function resolveTechByName(name) {
  const n = String(name || "").trim().toLowerCase();
  if (!n) return { none: true };
  const techs = db.prepare("SELECT id, name, email FROM users WHERE role='tech' AND (disabled IS NULL OR disabled != 1)").all().map((r) => ({ ...r }));
  const nm = (t) => String(t.name || "").trim().toLowerCase();
  const pick = (pool) => (pool.length === 1 ? { user: pool[0] } : pool.length > 1 ? { candidates: pool.slice(0, 5) } : null);
  const exact = pick(techs.filter((t) => nm(t) === n)); if (exact) return exact;
  const prefix = pick(techs.filter((t) => nm(t).startsWith(n))); if (prefix) return prefix;
  const first = pick(techs.filter((t) => nm(t).split(/\s+/)[0] === n)); if (first) return first;
  const contains = pick(techs.filter((t) => nm(t).includes(n))); if (contains) return contains;
  return { none: true };
}

// QC sign-offs: both must be current (fingerprint matches the checklist as it stands) AND every
// device must pass — an approval recorded on a checklist that later regressed doesn't count.
export function qcSignoffFacts(accessId, meta = getToolMeta(accessId), acc = getStageAcceptances(accessId)) {
  const cur = (key) => !!(meta.qc.allPass && acc[key] && acc[key].fingerprint === meta.qc.fingerprint);
  return { qc_passed: meta.qc.allPass, qc_manager_approved: cur("qc_manager"), qc_customer_signed: cur("qc_customer") };
}
// The survey stage is satisfied when every tool that HAS data has a current (fingerprint-matching)
// approval. No data on either tool → nothing to approve → satisfied.
export function surveyStageSatisfied(accessId) {
  const meta = getToolMeta(accessId);
  const acc = getStageAcceptances(accessId);
  const ok = (metaTool, accKey) => !metaTool.has || !!(acc[accKey] && acc[accKey].fingerprint === metaTool.fingerprint);
  const p = db.prepare("SELECT mockup_skipped_at, views_required FROM projects WHERE access_id = ? COLLATE NOCASE").get(String(accessId)) || {};
  // Camera Views optionality: when views_required is set, the mockup must be approved (current fingerprint).
  // Otherwise Views never blocks — an explicit "skip for now" (mockup_skipped_at) or simply no data both pass.
  // Starting Views does NOT make it required; flipping views_required recalculates here on the next facts build.
  const mockupOk = p.views_required ? (meta.mockup.has && ok(meta.mockup, "mockup")) : (!!p.mockup_skipped_at || ok(meta.mockup, "mockup"));
  return ok(meta.survey, "site_survey") && mockupOk;
}
export function unacceptStage(accessId, stage) {
  db.prepare("DELETE FROM stage_acceptances WHERE project_access_id=? AND stage=?").run(String(accessId), String(stage));
  return getStageAcceptances(accessId);
}

// ---- Company-wide default price book (single row) ----
// Shape: { prices: {name:price}, names: {name:renamedTo}, hidden: {service:[name,...]},
// custom: {service:[{name,price},...]} }. Stored in the same `prices` column (legacy name);
// old rows that are just a flat {name:price} map still parse fine (falls back to prices only).
export function getPriceBook() {
  const r = db.prepare("SELECT prices FROM price_book WHERE id=1").get();
  try {
    const d = JSON.parse(r?.prices || "{}") || {};
    const looksStructured = d && (d.prices || d.names || d.hidden || d.custom || d.presets || d.conditions);
    return looksStructured
      ? { prices: d.prices || {}, names: d.names || {}, hidden: d.hidden || {}, custom: d.custom || {}, presets: Array.isArray(d.presets) ? d.presets : [], conditions: Array.isArray(d.conditions) ? d.conditions : [] }
      : { prices: d || {}, names: {}, hidden: {}, custom: {}, presets: [], conditions: [] }; // legacy flat map
  } catch { return { prices: {}, names: {}, hidden: {}, custom: {}, presets: [], conditions: [] }; }
}
export function setPriceBook(book, byName) {
  const cleanPrices = {};
  Object.entries(book?.prices || {}).forEach(([k, v]) => { if (v != null && v !== "" && +v >= 0) cleanPrices[String(k)] = +v; });
  const cleanNames = {};
  Object.entries(book?.names || {}).forEach(([k, v]) => { if (v) cleanNames[String(k)] = String(v).slice(0, 120); });
  const cleanHidden = {};
  Object.entries(book?.hidden || {}).forEach(([svc, arr]) => { if (Array.isArray(arr) && arr.length) cleanHidden[svc] = arr.map(String); });
  const cleanCustom = {};
  Object.entries(book?.custom || {}).forEach(([svc, arr]) => {
    if (!Array.isArray(arr)) return;
    const items = arr.filter((c) => c?.name).map((c) => ({ name: String(c.name).slice(0, 120), price: +c.price >= 0 ? +c.price : 0 }));
    if (items.length) cleanCustom[svc] = items;
  });
  // Preset bundles: { id, name, service, items:[{name, qty}] } — one-click line bundles.
  const cleanPresets = (Array.isArray(book?.presets) ? book.presets : [])
    .filter((p) => p && p.name && p.service)
    .slice(0, 60)
    .map((p) => ({
      id: String(p.id || "").slice(0, 40) || ("p" + Math.random().toString(36).slice(2, 9)),
      name: String(p.name).slice(0, 60),
      service: String(p.service).slice(0, 20),
      items: (Array.isArray(p.items) ? p.items : [])
        .filter((x) => x && x.name)
        .slice(0, 30)
        .map((x) => ({ name: String(x.name).slice(0, 120), qty: (+x.qty > 0 && +x.qty <= 999) ? +x.qty : 1 })),
    }))
    .filter((p) => p.items.length);
  // Condition DISPLAY overrides: { key, badge?, label?, note?, tone? }. Key + the legal ack are never
  // stored here (the ack stays canonical in proposal-terms.js); loadConditions ignores unknown keys.
  const cleanConditions = (Array.isArray(book?.conditions) ? book.conditions : [])
    .filter((c) => c && c.key)
    .slice(0, 20)
    .map((c) => ({
      key: String(c.key).slice(0, 40),
      ...(c.badge != null ? { badge: String(c.badge).slice(0, 40) } : {}),
      ...(c.label != null ? { label: String(c.label).slice(0, 80) } : {}),
      ...(c.note != null ? { note: String(c.note).slice(0, 120) } : {}),
      ...(c.tone != null ? { tone: String(c.tone).slice(0, 16) } : {}),
      ...(typeof c.waivePrice === "boolean" ? { waivePrice: c.waivePrice } : {}),
    }));
  const clean = { prices: cleanPrices, names: cleanNames, hidden: cleanHidden, custom: cleanCustom, presets: cleanPresets, conditions: cleanConditions };
  db.prepare("UPDATE price_book SET prices=?, updated_by=?, updated_at=datetime('now','localtime') WHERE id=1")
    .run(JSON.stringify(clean), byName || null);
  return clean;
}

// ---- Technician work-order rate library ----
// Valid rate keys — per-step labor payouts for the install work order.
export const RATE_KEYS = ["cam_drop", "cam_mgmt", "cam_term", "cam_mount", "cam_program", "cam_waterproof", "pos_drop", "pos_mgmt", "pos_term", "pos_install", "nvr_setup", "hdd_install", "monitor_mount"];
// Company defaults (used when a scope hasn't set a key). Owner-set 2026-08: camera bundle = drop
// $10 + cable mgmt $18 + termination $12 + mounting $10 + programming $8 + waterproofing $0 =
// $58/camera; NVR setup $15; HDD/storage drive install $10; monitor + mount $10.
export const DEFAULT_RATES = { cam_drop: 10, cam_mgmt: 18, cam_term: 12, cam_mount: 10, cam_program: 8, cam_waterproof: 0, pos_drop: 10, pos_mgmt: 18, pos_term: 12, pos_install: 12, nvr_setup: 10, hdd_install: 10, monitor_mount: 10 };
function cleanRates(data) {
  const out = {};
  RATE_KEYS.forEach((k) => { const v = data?.[k]; if (v != null && v !== "" && +v >= 0) out[k] = Math.round(+v * 100) / 100; });
  return out;
}
// Full library: { default:{...}, techs:{ "Devon Carter":{...} } } — raw stored overrides only.
export function getRateBook() {
  const rows = db.prepare("SELECT scope, data FROM rate_book").all();
  const book = { default: {}, techs: {} };
  rows.forEach((r) => {
    let d = {}; try { d = JSON.parse(r.data || "{}") || {}; } catch { d = {}; }
    if (r.scope === "default") book.default = cleanRates(d);
    else if (r.scope.startsWith("tech:")) book.techs[r.scope.slice(5)] = cleanRates(d);
  });
  return book;
}
export function saveRateScope(scope, data, byName) {
  const sc = String(scope || "").slice(0, 130);
  if (sc !== "default" && !sc.startsWith("tech:")) return false;
  db.prepare("INSERT INTO rate_book (scope, data, updated_by, updated_at) VALUES (?,?,?,datetime('now','localtime')) ON CONFLICT(scope) DO UPDATE SET data=excluded.data, updated_by=excluded.updated_by, updated_at=excluded.updated_at")
    .run(sc, JSON.stringify(cleanRates(data)), byName || null);
  return true;
}
// Effective rates for a technician: company defaults ← default-scope overrides ← this tech's overrides.
export function getEffectiveRates(techName) {
  const book = getRateBook();
  const tech = techName && book.techs[techName] ? book.techs[techName] : {};
  return { ...DEFAULT_RATES, ...book.default, ...tech };
}

// ---- Action Center: cross-project pending items needing a decision ----
export function getPendingExpenses() {
  // Sandbox expenses are not real spend — they must never land in the approval queue (see getExpenses).
  return db.prepare(`
    SELECT e.* FROM expenses e LEFT JOIN projects p ON p.access_id = e.access_id COLLATE NOCASE
     WHERE e.status='pending' AND ${EXPENSE_NOT_SANDBOX}
     ORDER BY e.created_at DESC`).all().map(r => ({ ...r }));
}
export function getPendingRequests() {
  return db.prepare(`
    SELECT r.* FROM requests r LEFT JOIN projects p ON p.access_id = r.project_access_id COLLATE NOCASE
     WHERE r.status='pending' AND p.sandbox_of IS NULL
     ORDER BY r.created_at DESC`).all().map(r => ({ ...r }));
}
export function getPendingWorkOrders() {
  return db.prepare("SELECT * FROM work_orders WHERE status='pending' ORDER BY submitted_at DESC").all().map(r => ({ ...r }));
}

export function getWorkOrdersByProject(accessId) {
  return db.prepare("SELECT * FROM work_orders WHERE project_access_id=? ORDER BY submitted_at DESC").all(accessId).map(r=>({...r}));
}
export function createWorkOrder(accessId, {submittedById, submittedByName, notes}) {
  const r = db.prepare("INSERT INTO work_orders (project_access_id,submitted_by_id,submitted_by_name,notes) VALUES (?,?,?,?)").run(accessId, submittedById??null, submittedByName??null, notes??null);
  return {id: r.lastInsertRowid};
}
export function updateWorkOrderNotes(id, notes) {
  db.prepare("UPDATE work_orders SET notes=? WHERE id=?").run(notes??null, id);
}
export function approveWorkOrder(id, {reviewedById, reviewedByName}) {
  db.prepare("UPDATE work_orders SET status='approved',reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime') WHERE id=?").run(reviewedById??null, reviewedByName??null, id);
}
export function rejectWorkOrder(id, {reviewedById, reviewedByName, reviewNotes}) {
  db.prepare("UPDATE work_orders SET status='rejected',reviewed_by_id=?,reviewed_by_name=?,reviewed_at=datetime('now','localtime'),review_notes=? WHERE id=?").run(reviewedById??null, reviewedByName??null, reviewNotes??null, id);
}

// ---- THE WORK ORDER DOCUMENT (docs/WORK_ORDERS.md) -------------------------------------------
// A copy of ONE published proposal option, valued at technician payout, with its own versions. Every
// function here reads and writes `wo*` tables ONLY — none of them touches `proposals`, which is what
// makes requirement 9 ("editing the work order never changes the signed proposal") structural rather
// than a promise. The scope is copied from the PUBLISHED proposal, because that is what the customer
// actually received; an unsent draft is not a job anyone can be dispatched to.

// Keep wo_lines in step with the payload: insert a row for each new line (so a tap has something to
// update), and tombstone rows whose line left the draft. A line that comes BACK keeps its old status —
// that is the whole reason for the tombstone instead of a delete.
function woSyncLines(woId, payload) {
  const lines = woLines(payload);
  const keys = new Set(lines.map((l) => l.key));
  const ins = db.prepare("INSERT INTO wo_lines (wo_id, line_key, parent_key, needs_photos) VALUES (?,?,?,?) ON CONFLICT(wo_id, line_key) DO UPDATE SET parent_key=excluded.parent_key, needs_photos=excluded.needs_photos, removed_at=NULL");
  for (const l of lines) ins.run(woId, l.key, l.parentKey, l.needsPhotos ? 1 : 0);
  for (const r of db.prepare("SELECT line_key FROM wo_lines WHERE wo_id=? AND removed_at IS NULL").all(woId)) {
    if (!keys.has(String(r.line_key))) db.prepare("UPDATE wo_lines SET removed_at=datetime('now','localtime') WHERE wo_id=? AND line_key=?").run(woId, r.line_key);
  }
}

export function woRow(accessId) {
  const r = db.prepare("SELECT * FROM wo WHERE project_access_id=?").get(String(accessId));
  return r ? { ...r } : null;
}
export function woLatestSentVersion(woId) {
  const r = db.prepare("SELECT * FROM wo_versions WHERE wo_id=? ORDER BY version DESC LIMIT 1").get(woId);
  return r ? { ...r, payload: JSON.parse(r.payload) } : null;
}
export function woVersionList(woId) {
  return db.prepare("SELECT id, version, fingerprint, sent_at, sent_by, superseded_at FROM wo_versions WHERE wo_id=? ORDER BY version DESC").all(woId).map((r) => ({ ...r }));
}

// The one read every work-order surface uses. Returns null when there is nothing to show yet (no sent
// proposal, or no work order created), so a caller renders an empty state instead of a $0 sheet.
export function getWorkOrderDoc(accessId, { actorId = null, actorName = null } = {}) {
  const row = woRow(accessId);
  if (!row) return null;
  let payload = {};
  try { payload = JSON.parse(row.payload || "{}"); } catch { payload = {}; }
  const sent = woLatestSentVersion(row.id);
  const state = db.prepare("SELECT * FROM wo_lines WHERE wo_id=? AND removed_at IS NULL").all(row.id).map((r) => ({ ...r }));
  const lineState = {};
  for (const s of state) lineState[s.line_key] = s;
  // Field data (Stage 3). Photos are grouped per line so the popup can tell before from after without
  // a second round trip, and `checkedInToday` is the gate the popup greys its buttons on.
  const media = woLineMediaFor(row.id);
  const photos = {};
  for (const m of media) (photos[m.line_key] ||= []).push({ id: m.id, slot: m.slot, url: m.media_url, by: m.by_name, at: m.at });
  // BUG #102 — a camera's sub-bundle is NOT separate work. "Camera 1" opens its own checklist (Cable
  // Dropped → Cable Managed → Wires Terminated → Camera Mounted → Camera Online), which already IS the
  // mounting, the programming and the waterproofing; listing those sub-lines again as their own steps
  // made a 224-step work order out of eight cameras, and none of them was ever tickable, so the order
  // could not reach done. The money says the same thing: techItemTotal is techLine(parent) + every
  // sub, so the parent's total already contains them — the flat list was showing one payout twice.
  //
  // Filtered HERE, where the technician's live list is built — never in woLines(), which feeds
  // workOrderFingerprint: changing that would void every signed work order. Payout is unaffected
  // either way (woTotal reads the option tree, not this array), and a sub whose parent has no
  // checklist of its own is kept, because then it is the only place that work appears.
  const parentSteps = new Map(woLines(payload).map((l) => [l.key, stepCount(l.kind)]));
  const coveredByParent = (l) => l.parentKey && (parentSteps.get(l.parentKey) || 0) > 1;
  const liveLines = woLines(payload).filter((l) => !coveredByParent(l))
    .map((l) => ({ ...l, state: lineState[l.key] || null, photos: photos[l.key] || [], steps: stepCount(l.kind) }));
  return {
    id: row.id, accessId: row.project_access_id,
    sourceProposalId: row.source_proposal_id, sourceVersion: row.source_version, sourceOption: row.source_option,
    payload, notes: row.notes || "", showPayouts: !!row.show_payouts,
    status: row.status, version: row.version,
    closedAt: row.closed_at, closedBy: row.closed_by, updatedAt: row.updated_at,
    total: woTotal(payload),
    lines: liveLines,
    lineState,
    progress: fieldProgress(liveLines),
    checkedInToday: woCheckedInToday(row.id, actorId, actorName),
    // Requirement 4 of the unassigned-check-in addendum: who is on site right now, assigned or not,
    // with the time they arrived. The office sees the whole list; it is also what drives the prompt.
    checkins: woCheckinsFor(row.id, localDay()),
    // This caller's own arrival, so the technician's banner can say they are not on the crew yet.
    myCheckin: woCheckinsFor(row.id, localDay()).find((c) =>
      (actorId != null && String(c.user_id) === String(actorId)) ||
      (!!actorName && String(c.name || "").toLowerCase() === String(actorName).toLowerCase())) || null,
    // Undecided arrivals by people who were not on the crew — the admin prompt's queue.
    pendingCheckins: woCheckinsFor(row.id).filter((c) => !c.assigned && !c.decision),
    // Stage 4. `dayLogs` is the locked record; `unlocked` is what today's work has earned but not yet
    // banked; `myDayOpen` is whether THIS person still owes an End of day.
    dayLogs: woDayLogsFor(row.id),
    unlocked: woUnlockedTotals(row.id),
    // What THIS person has earned today and not yet banked. The whole job's figure would tell a
    // technician they are owed their crewmate's money too.
    myUnlocked: actorName ? woUnlockedTotals(row.id, actorName) : { payable: 0, pending: 0 },
    myDayOpen: (() => {
      if (!actorName) return false;
      const d = localDay();
      const inToday = woCheckedInToday(row.id, actorId, actorName, d);
      if (!inToday) return false;
      return !db.prepare("SELECT 1 FROM wo_day_logs WHERE wo_id=? AND name=? COLLATE NOCASE AND day=?").get(row.id, actorName, d);
    })(),
    // Spread, always: a node:sqlite row has a NULL PROTOTYPE, and React refuses to pass one from a
    // server component to a client one ("Classes or null prototypes are not supported"). Every other
    // read here does `{ ...r }` for the same reason.
    // The sign-off ask: when it went out, when it was chased. Drives "Awaiting customer sign-off"
    // and the office's Resend.
    signoffRequestedAt: row.signoff_requested_at || null,
    signoffRequestedBy: row.signoff_requested_by || null,
    signoffRemindedAt: row.signoff_reminded_at || null,
    customerSignature: (() => {
      const s = db.prepare("SELECT * FROM wo_signatures WHERE wo_id=? AND party='customer' AND voided_at IS NULL ORDER BY signed_at DESC LIMIT 1").get(row.id);
      return s ? { ...s } : null;
    })(),
    versions: woVersionList(row.id),
    changeState: workOrderChangeState(sent, { payload }),
    fingerprint: workOrderFingerprint(payload),
    // Signatures on the CURRENT version only — an earlier version's are voided the moment a revision is
    // sent, and are history, not consent.
    signatures: row.version ? woSignaturesFor(row.id, row.version).filter((s) => !s.voided_at && s.party !== "customer") : [],
    // Requirement 14's trigger: the customer has signed a proposal revision, or an add-on was approved,
    // since this work order was copied. It is a flag for the office to pull the change in — never an
    // automatic rewrite of a document a technician may already have signed.
    proposalDrift: woProposalDrift(accessId, row),
  };
}
// The approved add-ons as RAW records — getApprovedAddons returns the customer money view, which drops
// the item id and the technician payout (`techPay`). The work order needs both: the id gives a line a
// stable key across revisions, and techPay is what the office already decided this work pays.
// `addendumSignatureCurrent` is the same filter, so an edited add-on drops out until it is re-signed.
function approvedAddonRecords(accessId) {
  const rec = getToolData(accessId, "addendum");
  try { return (JSON.parse(rec?.data || "{}").addendums || []).filter((a) => a && addendumSignatureCurrent(a)); }
  catch { return []; }
}
// True when the published proposal has moved past the version this work order was copied from, or an
// approved add-on isn't on it yet. Cheap: ids and keys, no payload comparison.
function woProposalDrift(accessId, row) {
  const pub = getPublishedProposal(accessId);
  if (!pub) return false;
  if (Number(pub.id) !== Number(row.source_proposal_id)) return true;
  let live = {};
  try { live = JSON.parse(row.payload || "{}"); } catch { return false; }
  const have = new Set(woLines(live).map((l) => l.key));
  for (const a of approvedAddonRecords(accessId)) {
    for (const it of (a.items || [])) if (it?.id && !have.has(`addon:${a.id}:${it.id}:0`)) return true;
  }
  return false;
}

// Create the work order from the published proposal. Idempotent: if one exists it is returned as-is,
// never re-snapshotted, because a re-snapshot would silently discard the office's payout edits.
export function createWorkOrderDoc(accessId, { byName = null, optionId = null } = {}) {
  const existing = woRow(accessId);
  if (existing) return { ok: true, id: existing.id, existed: true };
  const pub = getPublishedProposal(accessId);
  if (!pub) return { error: "Send the proposal first — the work order is copied from the version the customer received." };
  const rates = getEffectiveRates(null);
  const payload = workOrderPayloadFrom(pub, { optionId: optionId ?? pub.selected_option, rates });
  if (!payload) return { error: "That proposal has no priced option to copy." };
  const r = db.prepare("INSERT INTO wo (project_access_id, source_proposal_id, source_version, source_option, payload, created_by) VALUES (?,?,?,?,?,?)")
    .run(String(accessId), pub.id, pub.version ?? null, String(payload.options[0].id), JSON.stringify(payload), byName || null);
  const id = Number(r.lastInsertRowid);
  woSyncLines(id, payload);
  return { ok: true, id, existed: false };
}

// Save the working draft. Validated at this boundary; a bad payload is never written.
export function saveWorkOrderDraft(accessId, payload, byName = null) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  if (row.status === "closed") return { error: "This work order is closed." };
  const err = validateWorkOrderPayload(payload);
  if (err) return { error: err };
  const json = JSON.stringify(typeof payload === "string" ? JSON.parse(payload) : payload);
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE wo SET payload=?, updated_at=datetime('now','localtime') WHERE id=?").run(json, row.id);
    woSyncLines(row.id, JSON.parse(json));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not save the work order." }; }
  return { ok: true };
}

export function setWorkOrderNotesDoc(accessId, notes) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  db.prepare("UPDATE wo SET notes=?, updated_at=datetime('now','localtime') WHERE id=?").run(String(notes ?? "").slice(0, 8000), row.id);
  return { ok: true };
}
// Requirement 7: payouts hidden from the technician. Payroll still tracks them — this flag is a
// display rule on the tech's copy, never a change to what is owed.
export function setWorkOrderShowPayouts(accessId, on) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  db.prepare("UPDATE wo SET show_payouts=?, updated_at=datetime('now','localtime') WHERE id=?").run(on ? 1 : 0, row.id);
  return { ok: true };
}
// Re-pull the standard rates onto every line of the draft (the office can then tweak and save).
export function reseedWorkOrderPayouts(accessId, techName = null) {
  const doc = getWorkOrderDoc(accessId);
  if (!doc) return { error: "No work order yet." };
  return saveWorkOrderDraft(accessId, reseedPayouts(doc.payload, getEffectiveRates(techName)));
}

// ---- Versions, revisions and signatures (Stage 2) --------------------------------------------
// The work order versions exactly like the proposal: a sent version is an immutable row, the live
// `wo.payload` is the working draft over it, and workOrderChangeState() compares the two. Nothing here
// re-derives that comparison — it is the same pure function the editor's footer renders from.

// Send the working draft as the next version. Every signature on an EARLIER version is voided, because
// a technician agreed to a scope and a payout that no longer exist (requirement 13). Field state is
// untouched: a completed line stays completed across a revision.
export function sendWorkOrderVersion(accessId, byName = null) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  if (row.status === "closed") return { error: "This work order is closed." };
  let payload = {};
  try { payload = JSON.parse(row.payload || "{}"); } catch { return { error: "The draft could not be read." }; }
  if (validateWorkOrderPayload(payload)) return { error: validateWorkOrderPayload(payload) };
  if (!woLines(payload).length) return { error: "Add at least one line before sending it." };
  const next = (row.version || 0) + 1;
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE wo_versions SET superseded_at=datetime('now','localtime') WHERE wo_id=? AND superseded_at IS NULL").run(row.id);
    db.prepare("INSERT INTO wo_versions (wo_id, version, payload, fingerprint, sent_by) VALUES (?,?,?,?,?)")
      .run(row.id, next, JSON.stringify(payload), workOrderFingerprint(payload), byName || null);
    db.prepare("UPDATE wo_signatures SET voided_at=datetime('now','localtime'), voided_by=? WHERE wo_id=? AND version<? AND voided_at IS NULL")
      .run(byName || "Revision", row.id, next);
    db.prepare("UPDATE wo SET version=?, status='sent', updated_at=datetime('now','localtime') WHERE id=?").run(next, row.id);
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, client_at) VALUES (?,?,?,?,?)")
      .run(row.id, "sent", byName || null, `v${next}`, new Date().toISOString());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not send the work order." }; }
  return { ok: true, version: next };
}

// Cancel Revision — discard the unsent draft and restore the version the technician last received.
export function cancelWorkOrderRevision(accessId) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  const sent = woLatestSentVersion(row.id);
  if (!sent) return { error: "Nothing has been sent yet — there is no version to go back to." };
  const payload = JSON.stringify(sent.payload);
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE wo SET payload=?, updated_at=datetime('now','localtime') WHERE id=?").run(payload, row.id);
    woSyncLines(row.id, sent.payload);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not cancel the revision." }; }
  return { ok: true };
}

export function woSignaturesFor(woId, version = null) {
  const sql = version == null
    ? "SELECT * FROM wo_signatures WHERE wo_id=? ORDER BY signed_at DESC"
    : "SELECT * FROM wo_signatures WHERE wo_id=? AND version=? ORDER BY signed_at DESC";
  return (version == null ? db.prepare(sql).all(woId) : db.prepare(sql).all(woId, version)).map((r) => ({ ...r }));
}

// A technician accepts the CURRENT sent version. Bound to that version's fingerprint, so if the scope or
// a payout moved since, the signature is refused rather than silently attached to different work.
// `pinVerified` is asserted by the action (it checked the signer's own PIN); the PIN never reaches here.
export function signWorkOrder(accessId, { userId = null, name, signatureData = null, device = null, ip = null, pinVerified = false }) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  if (!row.version) return { error: "This work order hasn't been sent for signature yet." };
  if (row.status === "closed") return { error: "This work order is closed." };
  if (!pinVerified) return { error: "Confirm your PIN to sign." };
  const sent = woLatestSentVersion(row.id);
  let live = {};
  try { live = JSON.parse(row.payload || "{}"); } catch { live = {}; }
  const fp = workOrderFingerprint(sent.payload);
  if (fp !== workOrderFingerprint(live)) return { error: "This work order changed — ask the office to send the revision, then sign." };
  const who = String(name || "").trim();
  if (!who) return { error: "A name is required." };
  const dup = db.prepare("SELECT 1 FROM wo_signatures WHERE wo_id=? AND version=? AND name=? COLLATE NOCASE AND voided_at IS NULL").get(row.id, row.version, who);
  if (dup) return { error: "You've already signed this version." };
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO wo_signatures (wo_id, version, user_id, name, signature_data, fingerprint, pin_verified_at, device, ip) VALUES (?,?,?,?,?,?,datetime('now','localtime'),?,?)")
      .run(row.id, row.version, userId, who, signatureData || null, fp, device || null, ip || null);
    db.prepare("UPDATE wo SET status='signed', updated_at=datetime('now','localtime') WHERE id=?").run(row.id);
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_id, actor_name, note, client_at) VALUES (?,?,?,?,?,?)")
      .run(row.id, "signed", userId, who, `v${row.version}`, new Date().toISOString());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not record the signature." }; }
  return { ok: true };
}

// Admin correction: void one signature so it can be re-signed. The row is kept (voided_at), never deleted.
export function voidWorkOrderSignature(accessId, sigId, byName = null) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  const r = db.prepare("UPDATE wo_signatures SET voided_at=datetime('now','localtime'), voided_by=? WHERE id=? AND wo_id=? AND voided_at IS NULL").run(byName || null, sigId, row.id);
  if (!r.changes) return { error: "That signature is already void." };
  const left = db.prepare("SELECT COUNT(*) n FROM wo_signatures WHERE wo_id=? AND version=? AND voided_at IS NULL").get(row.id, row.version).n;
  if (!left) db.prepare("UPDATE wo SET status='sent', updated_at=datetime('now','localtime') WHERE id=?").run(row.id);
  db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, client_at) VALUES (?,?,?,?,?)")
    .run(row.id, "signature_voided", byName || null, String(sigId), new Date().toISOString());
  return { ok: true };
}

// Requirement 14: a signed proposal revision or addendum lands in the work order as an UNSENT revision
// for the office to price and send — it never reaches a technician on its own. Lines are matched by the
// proposal line id, so an existing line keeps its payout and its field state; only genuinely new lines
// arrive, seeded from the rate book at 0 where the book has no answer.
export function syncWorkOrderFromProposal(accessId) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  const pub = getPublishedProposal(accessId);
  if (!pub) return { error: "No published proposal to sync from." };
  let live = {};
  try { live = JSON.parse(row.payload || "{}"); } catch { return { error: "The draft could not be read." }; }
  const fresh = workOrderPayloadFrom(pub, { optionId: row.source_option, rates: getEffectiveRates(null) });
  if (!fresh) return { error: "That proposal has no priced option." };
  // Approved addendums are work too — the same expansion the install checklist does: one line per unit,
  // carrying the office-set payout from the addendum (`techPay`). They land in their own service block
  // so the crew can see at a glance what was added after the original scope.
  const addonLines = [];
  for (const a of approvedAddonRecords(accessId)) {
    for (const it of (a.items || [])) {
      if (!it?.id) continue;                       // an add-on item with no id has no stable line key
      const qty = Math.max(1, +it.qty || 1);
      for (let n = 0; n < qty; n++) {
        addonLines.push({ id: `addon:${a.id}:${it.id}:${n}`, name: qty > 1 ? `${it.name} #${n + 1}` : it.name, qty: 1, techPrice: Math.round((+it.techPay || 0) * 100) / 100 });
      }
    }
  }
  if (addonLines.length) fresh.options[0].services.push({ key: "addon", label: "Approved Add-ons", items: addonLines });
  // Carry every payout the office already set; anything new keeps its seed.
  const paid = new Map(woLines(live).map((l) => [l.key, l.payout]));
  const carry = (it) => {
    if (paid.has(String(it.id))) it.techPrice = paid.get(String(it.id));
    (it.sub || []).forEach(carry);
  };
  (fresh.options[0].services || []).forEach((s) => (s.items || []).forEach(carry));
  const diff = workOrderDiff(live, fresh);
  if (!diff.any) return { ok: true, changed: 0 };
  const saved = saveWorkOrderDraft(accessId, fresh);
  if (saved.error) return saved;
  db.prepare("UPDATE wo SET source_proposal_id=?, source_version=? WHERE id=?").run(pub.id, pub.version ?? null, row.id);
  return { ok: true, changed: diff.added.length + diff.removed.length + diff.changed.length, diff };
}

// ---- Stage 3: the field (check-in, line status, photos, the log, offline replay) --------------
// Every write here is idempotent on (wo_id, line_key, action, actor, client_at) via the UNIQUE index on
// wo_events, which is what makes an offline replay safe: the same tap arriving twice is one act, and a
// retry can never double-pay. The DEVICE clock is the key, because it is the only value stable across
// a retry — the server clock moves between them.

export const localDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

// Is this person on the job's crew? Admin and manager always are — they run it. A technician is only
// on it if someone put them there (project_assignments), which is exactly the fact the unassigned
// check-in flow turns on.
export function woIsAssigned(accessId, { userId = null, name = null, role = null } = {}) {
  if (["admin", "manager"].includes(role)) return true;
  if (userId == null && !name) return false;
  const rows = getProjectAssignments(accessId);
  return rows.some((a) => a.role === "tech" && (
    (userId != null && String(a.user_id) === String(userId)) ||
    (!!name && String(a.user_name || "").toLowerCase() === String(name).toLowerCase())
  ));
}
// Whether this person's work TODAY counts toward payroll yet. Assigned → yes. Unassigned → only once
// an admin has pressed Assign; "Not now" and an undecided check-in both leave it pending.
export function woWorkIsPending(woId, { userId = null, name = null, day = null } = {}) {
  const d = day || localDay();
  const c = userId != null
    ? db.prepare("SELECT assigned, decision FROM wo_checkins WHERE wo_id=? AND user_id=? AND day=?").get(woId, userId, d)
    : db.prepare("SELECT assigned, decision FROM wo_checkins WHERE wo_id=? AND name=? COLLATE NOCASE AND day=?").get(woId, String(name || ""), d);
  if (!c) return false;                                  // no check-in → the gate refuses anyway
  return !c.assigned && c.decision !== "assigned";
}

// Requirement 16 — "I'm on site". One row per technician per day; a second tap is not an error, it is
// the same arrival. A technician who is NOT on the crew may still check in — the work is real and we
// want it recorded — but the row is flagged `assigned = 0` and waits for an admin decision.
export function woCheckIn(accessId, { userId = null, name, lat = null, lng = null, day = null, assigned = true, device = null } = {}) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  const d = day || localDay();
  const who = String(name || "").trim();
  if (!who) return { error: "Who is checking in?" };
  const existing = userId != null
    ? db.prepare("SELECT * FROM wo_checkins WHERE wo_id=? AND user_id=? AND day=?").get(row.id, userId, d)
    : db.prepare("SELECT * FROM wo_checkins WHERE wo_id=? AND name=? COLLATE NOCASE AND day=?").get(row.id, who, d);
  if (existing) return { ok: true, day: d, first: false, assigned: !!existing.assigned, decision: existing.decision || null };
  db.prepare("INSERT INTO wo_checkins (wo_id, user_id, name, day, lat, lng, assigned, device) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(wo_id, user_id, day) DO NOTHING")
    .run(row.id, userId, who, d, lat, lng, assigned ? 1 : 0, device);
  // Requirement 5 of the addendum: the log says who, when, on what device, and whether they were on
  // the crew — so a later payroll question can be answered from the record alone.
  db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_id, actor_name, note, meta, client_at) VALUES (?,?,?,?,?,?,?)")
    .run(row.id, "checkin", userId, who, d, JSON.stringify({ assigned: !!assigned, device: device || null }), new Date().toISOString());
  return { ok: true, day: d, first: true, assigned: !!assigned, decision: null };
}

// The admin's answer to "<Tech> just checked in — assign them?".
//   assign    → they join the crew (and so the installation event, which invites from assignments),
//               and everything they have already done stops being pending.
//   reject    → their credits are voided. The work stays in the log; the money does not count.
//   not_now   → nothing changes; the prompt stays on the work order.
export function woDecideCheckin(accessId, checkinId, decision, byName = null) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  if (!["assign", "reject", "not_now"].includes(decision)) return { error: "Unknown decision." };
  const c = db.prepare("SELECT * FROM wo_checkins WHERE id=? AND wo_id=?").get(checkinId, row.id);
  if (!c) return { error: "That check-in is gone." };
  if (decision === "not_now") {
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, meta, client_at) VALUES (?,?,?,?,?,?)")
      .run(row.id, "checkin_decision", byName, c.name, JSON.stringify({ decision: "not_now", checkinId }), new Date().toISOString());
    return { ok: true, decision: "not_now" };
  }
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE wo_checkins SET decision=?, decided_by=?, decided_at=datetime('now','localtime') WHERE id=?")
      .run(decision === "assign" ? "assigned" : "rejected", byName, c.id);
    if (decision === "assign") {
      db.prepare("UPDATE wo_line_credits SET pending=0 WHERE wo_id=? AND name=? COLLATE NOCASE AND pending=1 AND voided_at IS NULL").run(row.id, c.name);
    } else {
      db.prepare("UPDATE wo_line_credits SET voided_at=datetime('now','localtime') WHERE wo_id=? AND name=? COLLATE NOCASE AND voided_at IS NULL AND day_log_id IS NULL").run(row.id, c.name);
    }
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, meta, client_at) VALUES (?,?,?,?,?,?)")
      .run(row.id, "checkin_decision", byName, c.name, JSON.stringify({ decision, checkinId: c.id }), new Date().toISOString());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not record that decision." }; }
  return { ok: true, decision, techName: c.name, techId: c.user_id ?? null };
}
export function woCheckedInToday(woId, userId, name, day = null) {
  const d = day || localDay();
  const r = userId != null
    ? db.prepare("SELECT 1 FROM wo_checkins WHERE wo_id=? AND user_id=? AND day=?").get(woId, userId, d)
    : db.prepare("SELECT 1 FROM wo_checkins WHERE wo_id=? AND name=? COLLATE NOCASE AND day=?").get(woId, String(name || ""), d);
  return !!r;
}
export function woCheckinsFor(woId, day = null) {
  const sql = day ? "SELECT * FROM wo_checkins WHERE wo_id=? AND day=? ORDER BY in_at" : "SELECT * FROM wo_checkins WHERE wo_id=? ORDER BY day DESC, in_at";
  return (day ? db.prepare(sql).all(woId, day) : db.prepare(sql).all(woId)).map((r) => ({ ...r }));
}

export function woLineMediaFor(woId, lineKey = null) {
  const sql = lineKey ? "SELECT * FROM wo_line_media WHERE wo_id=? AND line_key=? ORDER BY at" : "SELECT * FROM wo_line_media WHERE wo_id=? ORDER BY at";
  return (lineKey ? db.prepare(sql).all(woId, lineKey) : db.prepare(sql).all(woId)).map((r) => ({ ...r }));
}
// A photo arrives as a /api/media URL. A data: URL must never land in a row — that lesson is already
// written into the install checklist, and the rule is the same here.
export function addWoLineMedia(accessId, { lineKey, slot, mediaUrl, byName = null }) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  if (!["before", "after", "issue"].includes(String(slot))) return { error: "Unknown photo slot." };
  const url = String(mediaUrl || "");
  if (!url || /^data:/i.test(url)) return { error: "Upload the photo first." };
  db.prepare("INSERT INTO wo_line_media (wo_id, line_key, slot, media_url, by_name) VALUES (?,?,?,?,?)").run(row.id, String(lineKey), String(slot), url, byName);
  db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, line_key, action, actor_name, note, client_at) VALUES (?,?,?,?,?,?)")
    .run(row.id, String(lineKey), "photo", byName, String(slot), new Date().toISOString());
  return { ok: true };
}
export function removeWoLineMedia(accessId, id) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  const r = db.prepare("DELETE FROM wo_line_media WHERE id=? AND wo_id=?").run(id, row.id);
  return r.changes ? { ok: true } : { error: "That photo is already gone." };
}

// Requirements 17–20. The three-state line, with the step path inside it (decision A) and the step
// credits that follow (decision B). Refuses rather than half-applies: the gate runs first, and the
// write is one transaction.
export function setWoLineStatus(accessId, { lineKey, status, pickStep = null, note = "", attention = null, actorId = null, actorName = null, clientAt = null }) {
  const doc = getWorkOrderDoc(accessId);
  if (!doc) return { error: "No work order yet." };
  if (doc.status === "closed") return { error: "This work order is closed." };
  const line = doc.lines.find((l) => l.key === String(lineKey));
  if (!line) return { error: "That line isn't on this work order." };
  const who = String(actorName || "").trim();
  if (!who) return { error: "Who is marking it?" };
  const day = localDay();
  const photos = woLineMediaFor(doc.id, line.key);
  // `attention` is the Stage 3 flag. null means "leave it as it is" (an older client that does not send
  // one must not silently clear a flag the office is acting on).
  const flag = attention == null ? !!(line.state?.attention || line.state?.status === "attention") : !!attention;
  const gate = lineStatusGate({ status, checkedInToday: woCheckedInToday(doc.id, actorId, who, day), line, photos, note, attention: flag });
  if (gate) return { error: gate };

  const prev = line.state || {};
  const wasFlagged = !!(prev.attention || prev.status === "attention");
  const from = Math.min(+prev.steps_done || 0, stepCount(line.kind));
  const to = stepsAfterStatus(line.kind, status, { stepsDone: from, pickStep });
  const stamp = clientAt || new Date().toISOString();
  // Idempotence: this exact tap, from this person, at this device clock reading, already landed.
  const seen = db.prepare("SELECT 1 FROM wo_events WHERE wo_id=? AND line_key=? AND action='status' AND actor_name=? AND client_at=?").get(doc.id, line.key, who, stamp);
  if (seen) return { ok: true, replayed: true };

  const rates = getEffectiveRates(who);
  // Unassigned work is still work: it is saved, logged and shown, but its money waits for an admin.
  const pending = woWorkIsPending(doc.id, { userId: actorId, name: who, day });
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE wo_lines SET status=?, steps_done=?, attention=?, status_by_id=?, status_by=?, status_at=datetime('now','localtime'), owner_id=COALESCE(owner_id,?), owner_name=COALESCE(owner_name,?) WHERE wo_id=? AND line_key=?")
      .run(status, to, flag ? 1 : 0, actorId, who, actorId, who, doc.id, line.key);
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, line_key, action, from_status, to_status, actor_id, actor_name, note, meta, client_at) VALUES (?,?,'status',?,?,?,?,?,?,?)")
      .run(doc.id, line.key, prev.status || "incomplete", status, actorId, who, String(note || "").slice(0, 2000) || null, JSON.stringify({ assigned: !pending }), stamp);
    // Decision B — each NEWLY crossed step credits the person who crossed it. Rewinding a line removes
    // the credits for the steps that were undone, so pay never outruns the work.
    if (to > from) {
      const ins = db.prepare("INSERT INTO wo_line_credits (wo_id, line_key, user_id, name, share, amount, set_by, pending) VALUES (?,?,?,?,?,?,?,?)");
      // `line.total` (qty × payout), NOT `line.payout` (the per-unit figure). A six-camera line pays
      // its whole total across its steps; crediting the unit figure would pay a sixth of the work.
      // `pending` holds the money when the person doing the work is not on this job's crew.
      for (const c of creditsForAdvance(line.kind, from, to, line.total, rates)) {
        ins.run(doc.id, line.key, actorId, who, 0, c.amount, who, pending ? 1 : 0);
      }
    } else if (to < from) {
      db.prepare("DELETE FROM wo_line_credits WHERE wo_id=? AND line_key=? AND day_log_id IS NULL").run(doc.id, line.key);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not save that." }; }
  return { ok: true, status, stepsDone: to, attention: flag, wasFlagged };
}

// Requirement 21 — replay a device's queue, oldest first, each op idempotent. One op failing does not
// abandon the rest: the result says what landed and what didn't, so the phone can keep what it must
// retry and drop what it must not.
export function applyWoFieldQueue(accessId, ops, { actorId = null, actorName = null } = {}) {
  const out = [];
  for (const raw of sortQueue(ops || []).slice(0, 500)) {
    const { op, error } = normalizeOp(raw);
    if (error) { out.push({ key: opKey(raw), error }); continue; }
    const r = op.action === "checkin"
      ? woCheckIn(accessId, { userId: actorId, name: actorName })
      : setWoLineStatus(accessId, { lineKey: op.lineKey, status: op.status, pickStep: op.pickStep, note: op.note, attention: op.attention, actorId, actorName, clientAt: op.clientAt });
    out.push({ key: opKey(op), ...(r.error ? { error: r.error } : { ok: true, replayed: !!r.replayed }) });
  }
  return { ok: true, results: out };
}

export function woEventsFor(woId, limit = 300) {
  return db.prepare("SELECT * FROM wo_events WHERE wo_id=? ORDER BY at DESC, id DESC LIMIT ?").all(woId, limit).map((r) => ({ ...r }));
}
export function woCreditsFor(woId, { lineKey = null, unlockedOnly = false } = {}) {
  let sql = "SELECT * FROM wo_line_credits WHERE wo_id=?";
  const args = [woId];
  if (lineKey) { sql += " AND line_key=?"; args.push(lineKey); }
  if (unlockedOnly) sql += " AND day_log_id IS NULL";
  return db.prepare(sql + " ORDER BY set_at").all(...args).map((r) => ({ ...r }));
}

// ---- Stage 4: end of day, close-out, payroll -------------------------------------------------

// Requirement 22 — End of day. It LOCKS the day: every credit this person earned today that is not
// already locked, not pending an admin decision and not voided is attached to a wo_day_logs row and
// becomes payroll. It does NOT close the work order — installs run over several days.
//
// A locked credit is never recomputed. If the office changes a payout tomorrow, yesterday's pay is
// what it was; that is the whole point of locking it rather than deriving payroll on the fly.
export function closeWoDay(accessId, { userId = null, name, day = null, byName = null, note = null } = {}) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  const who = String(name || "").trim();
  if (!who) return { error: "Whose day is this?" };
  const d = day || localDay();
  if (db.prepare("SELECT 1 FROM wo_day_logs WHERE wo_id=? AND user_id IS ? AND day=?").get(row.id, userId, d)) {
    return { error: "That day is already closed." };
  }
  const credits = db.prepare(
    "SELECT id, line_key, amount FROM wo_line_credits WHERE wo_id=? AND name=? COLLATE NOCASE AND day_log_id IS NULL AND pending=0 AND voided_at IS NULL AND date(set_at)=?"
  ).all(row.id, who, d);
  const total = Math.round(credits.reduce((s, c) => s + (+c.amount || 0), 0) * 100) / 100;
  const lines = new Set(credits.map((c) => c.line_key)).size;
  db.exec("BEGIN");
  try {
    const r = db.prepare("INSERT INTO wo_day_logs (wo_id, user_id, name, day, lines_completed, payout_total, note, locked_by) VALUES (?,?,?,?,?,?,?,?)")
      .run(row.id, userId, who, d, lines, total, note || null, byName || who);
    const logId = Number(r.lastInsertRowid);
    const lock = db.prepare("UPDATE wo_line_credits SET day_log_id=? WHERE id=?");
    for (const c of credits) lock.run(logId, c.id);
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_id, actor_name, note, meta, client_at) VALUES (?,?,?,?,?,?,?)")
      .run(row.id, "day_closed", userId, byName || who, d, JSON.stringify({ for: who, lines, total }), new Date().toISOString());
    db.exec("COMMIT");
    return { ok: true, day: d, lines, total, id: logId };
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not close the day." }; }
}
export function woDayLogsFor(woId) {
  return db.prepare("SELECT * FROM wo_day_logs WHERE wo_id=? ORDER BY day DESC, name").all(woId).map((r) => ({ ...r }));
}

// Everyone who checked in on `day` and has not closed it. Used by the office's "hasn't ended their
// day" prompt on the work order.
export function woUnclosedDays(day = null) {
  const d = day || localDay();
  return db.prepare(`
    SELECT c.wo_id, c.user_id, c.name, c.day, w.project_access_id
    FROM wo_checkins c
    JOIN wo w ON w.id = c.wo_id
    WHERE c.day = ?
      AND NOT EXISTS (SELECT 1 FROM wo_day_logs l WHERE l.wo_id = c.wo_id AND l.user_id IS c.user_id AND l.day = c.day)
  `).all(d).map((r) => ({ ...r }));
}

// The end-of-day nudge is tied to the ARRIVAL, not to a clock: a check-in older than `hours` whose day
// is still open and which has not already been reminded. A crew starting at 7am is nudged at 7pm; one
// starting at 2pm at 2am — which is why the office is told too, and can close it for them.
export function woCheckinsNeedingEodReminder(hours = 12, now = new Date()) {
  const cutoff = new Date(now.getTime() - hours * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
  return db.prepare(`
    SELECT c.id, c.wo_id, c.user_id, c.name, c.day, c.in_at,
           w.project_access_id, p.company_name, p.customer, u.phone
    FROM wo_checkins c
    JOIN wo w ON w.id = c.wo_id
    LEFT JOIN projects p ON p.access_id = w.project_access_id
    LEFT JOIN users u ON u.id = c.user_id
    WHERE c.eod_reminded_at IS NULL
      AND c.in_at <= ?
      AND w.status != 'closed'
      AND NOT EXISTS (SELECT 1 FROM wo_day_logs l WHERE l.wo_id = c.wo_id AND l.user_id IS c.user_id AND l.day = c.day)
  `).all(cutoff).map((r) => ({ ...r }));
}
// Claim-once per check-in. The stamp is taken BEFORE the send, inside a conditional UPDATE, so two
// overlapping sweeps cannot both win: whichever updates the row first is the only one that sends.
export function stampWoCheckinReminded(checkinId) {
  return db.prepare("UPDATE wo_checkins SET eod_reminded_at=datetime('now','localtime') WHERE id=? AND eod_reminded_at IS NULL").run(checkinId).changes > 0;
}

// The customer was asked to sign off more than `hours` ago, hasn't, hasn't been chased, and the job is
// still open. One chase per work order.
export function woNeedingSignoffReminder(hours = 24, now = new Date()) {
  const cutoff = new Date(now.getTime() - hours * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
  return db.prepare(`
    SELECT w.id, w.project_access_id
    FROM wo w
    WHERE w.signoff_requested_at IS NOT NULL
      AND w.signoff_requested_at <= ?
      AND w.signoff_reminded_at IS NULL
      AND w.status != 'closed'
      AND NOT EXISTS (SELECT 1 FROM wo_signatures s WHERE s.wo_id = w.id AND s.party='customer' AND s.voided_at IS NULL)
  `).all(cutoff).map((r) => ({ ...r }));
}
export function stampWoSignoffReminded(woId) {
  return db.prepare("UPDATE wo SET signoff_reminded_at=datetime('now','localtime') WHERE id=? AND signoff_reminded_at IS NULL").run(woId).changes > 0;
}
// Record that the ask went out. `again` is the office pressing Resend, which clears the chase stamp so
// the 24-hour clock starts over rather than the customer being chased twice for one ask.
export function markWoSignoffRequested(accessId, byName = null, { again = false } = {}) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  db.prepare("UPDATE wo SET signoff_requested_at=datetime('now','localtime'), signoff_requested_by=?, signoff_reminded_at=NULL WHERE id=?")
    .run(byName || null, row.id);
  db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, client_at) VALUES (?,?,?,?,?)")
    .run(row.id, again ? "signoff_resent" : "signoff_requested", byName, null, new Date().toISOString());
  return { ok: true, first: !row.signoff_requested_at };
}

// Requirement 26 — the admin's override on top of the step credits: give a line to someone else, or
// split it. The splits replace every UNLOCKED credit on that line; anything already locked into a paid
// day is untouchable. Shares must add up, so a split can never invent or lose money.
export function reassignWoLineCredit(accessId, lineKey, splits, byName = null) {
  const doc = getWorkOrderDoc(accessId);
  if (!doc) return { error: "No work order yet." };
  const line = doc.lines.find((l) => l.key === String(lineKey));
  if (!line) return { error: "That line isn't on this work order." };
  // Paid money is gone. Even the unlocked remainder of a line is left alone once any of it has been
  // paid out, because re-cutting the shares would no longer add up to what was actually handed over.
  if (woLinePaid(doc.id, line.key)) return { error: "This line has already been paid — it can't be reassigned." };
  const list = (splits || []).filter((s) => s && String(s.name || "").trim());
  if (!list.length) return { error: "Name at least one person." };
  const sum = list.reduce((s, x) => s + (+x.share || 0), 0);
  if (Math.abs(sum - 1) > 0.001) return { error: "The shares have to add up to 100%." };
  const locked = db.prepare("SELECT ROUND(SUM(amount),2) s FROM wo_line_credits WHERE wo_id=? AND line_key=? AND day_log_id IS NOT NULL").get(doc.id, line.key).s || 0;
  const earned = Math.round((line.total - locked) * 100) / 100;
  if (earned <= 0) return { error: "Everything on this line is already in a closed day." };
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM wo_line_credits WHERE wo_id=? AND line_key=? AND day_log_id IS NULL").run(doc.id, line.key);
    const ins = db.prepare("INSERT INTO wo_line_credits (wo_id, line_key, user_id, name, share, amount, set_by) VALUES (?,?,?,?,?,?,?)");
    // The last share absorbs the rounding, so the parts always sum to the money exactly.
    let left = earned;
    list.forEach((s, i) => {
      const amt = i === list.length - 1 ? Math.round(left * 100) / 100 : Math.round(earned * (+s.share || 0) * 100) / 100;
      left = Math.round((left - amt) * 100) / 100;
      ins.run(doc.id, line.key, s.userId ?? null, String(s.name).trim(), +s.share || 0, amt, byName);
    });
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, line_key, action, actor_name, note, meta, client_at) VALUES (?,?,?,?,?,?,?)")
      .run(doc.id, line.key, "credit_reassigned", byName, list.map((s) => s.name).join(" / "), JSON.stringify({ splits: list, earned }), new Date().toISOString());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not reassign that line." }; }
  return { ok: true };
}

// Requirement 24 — the customer signs the finished work off. Same machinery as every other customer
// acceptance: a row in stage_acceptances bound to a content fingerprint (here the work order's), so
// a later revision makes the old sign-off visibly stale exactly as it does elsewhere. The drawn mark
// is kept beside the technician's, in wo_signatures, as party 'customer'.
export function signWorkOrderCustomer(accessId, { name, signatureData = null, device = null, ip = null } = {}) {
  const doc = getWorkOrderDoc(accessId);
  if (!doc) return { error: "No work order yet." };
  if (!doc.progress?.allDone) return { error: "Every line has to be complete before sign-off." };
  const who = String(name || "").trim();
  if (!who) return { error: "A name is required." };
  if (db.prepare("SELECT 1 FROM wo_signatures WHERE wo_id=? AND party='customer' AND voided_at IS NULL").get(doc.id)) {
    return { error: "This work order is already signed off." };
  }
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO wo_signatures (wo_id, version, name, signature_data, fingerprint, device, ip, party) VALUES (?,?,?,?,?,?,?, 'customer')")
      .run(doc.id, doc.version || 0, who, signatureData || null, doc.fingerprint, device, ip);
    acceptStage(accessId, "wo_customer", who, doc.fingerprint);
    db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, client_at) VALUES (?,?,?,?,?)")
      .run(doc.id, "customer_signoff", who, `v${doc.version || 0}`, new Date().toISOString());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not record the sign-off." }; }
  // Requirement 25 — every line complete AND the customer signed closes it, with no further click.
  return { ...closeWorkOrder(accessId, "System", { auto: true }), signed: true };
}

// Requirement 25. Auto-close needs every line complete and the customer's sign-off; an admin can close
// it by hand at any point (a job can end without a signature — the office decides).
// `doc.signatures` is the TECHNICIANS' acceptance of the current version — the customer's sign-off is
// deliberately not in that list (it binds to the work, not to a version), so this reads the one field
// that holds it. Reading `signatures` here meant auto-close could never fire; caught live 2026-11-19.
export function woCanAutoClose(doc) {
  return !!doc && doc.status !== "closed" && !!doc.progress?.allDone && !!doc.customerSignature;
}
// Closing WITHOUT the customer's signature is allowed — sign-off is a request, not a gate — but the
// evidence has to be there instead. Every line that demands photos must have its AFTER shot: that is
// the proof the work was finished, and it is what stands in for the signature if one never comes.
// Returns the names of the lines that are missing one.
export function woMissingAfterPhotos(doc) {
  if (!doc) return [];
  return doc.lines
    .filter((l) => l.needsPhotos && !(l.photos || []).some((p) => p.slot === "after"))
    .map((l) => l.name);
}
export function closeWorkOrder(accessId, byName = null, { auto = false } = {}) {
  const doc = getWorkOrderDoc(accessId);
  if (!doc) return { error: "No work order yet." };
  if (doc.status === "closed") return { ok: true, closed: true, already: true };
  if (auto && !woCanAutoClose(doc)) return { ok: true, closed: false };
  const signed = !!doc.customerSignature;
  if (!auto && !signed) {
    const missing = woMissingAfterPhotos(doc);
    if (missing.length) {
      return { error: `No customer signature, so every line needs its after photo. Missing: ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? `, +${missing.length - 4} more` : ""}.` };
    }
  }
  // The log says exactly how this job ended, because "closed" alone cannot be audited later.
  const how = auto ? "auto · customer signed" : signed ? `Closed by ${byName || "office"} — customer signed` : `Closed by ${byName || "office"} — no customer signature`;
  db.prepare("UPDATE wo SET status='closed', closed_at=datetime('now','localtime'), closed_by=?, updated_at=datetime('now','localtime') WHERE id=?").run(byName, doc.id);
  db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, note, meta, client_at) VALUES (?,?,?,?,?,?)")
    .run(doc.id, "closed", byName, how, JSON.stringify({ auto, signed }), new Date().toISOString());
  try { logProjectEvent(accessId, { kind: auto ? "done" : "override", label: how.slice(0, 300), actor: byName || "System" }); } catch { /* the work order log already has it */ }
  return { ok: true, closed: true, signed };
}
export function reopenWorkOrder(accessId, byName = null) {
  const row = woRow(accessId);
  if (!row) return { error: "No work order yet." };
  if (row.status !== "closed") return { ok: true };
  db.prepare("UPDATE wo SET status=?, closed_at=NULL, closed_by=NULL, updated_at=datetime('now','localtime') WHERE id=?")
    .run(row.version ? "sent" : "draft", row.id);
  db.prepare("INSERT OR IGNORE INTO wo_events (wo_id, action, actor_name, client_at) VALUES (?,?,?,?)")
    .run(row.id, "reopened", byName, new Date().toISOString());
  return { ok: true };
}

// Requirement 27 — payroll. A read over the LOCKED day logs, grouped by technician across every job in
// the period. Nothing is recomputed here: a day log holds the figure that was true when it was locked,
// which is why a payout edited later cannot restate a week somebody has already been paid for.
export function payrollForPeriod({ from, to } = {}) {
  const a = String(from || "0000-01-01"), b = String(to || "9999-12-31");
  const rows = db.prepare(`
    SELECT l.id, l.day, l.name, l.user_id, l.lines_completed, l.payout_total, l.locked_at, l.locked_by, l.note,
           l.paid_at, l.paid_by, l.paid_method, l.paid_note, l.pay_batch,
           w.project_access_id, p.company_name, p.customer
    FROM wo_day_logs l
    JOIN wo w ON w.id = l.wo_id
    LEFT JOIN projects p ON p.access_id = w.project_access_id
    WHERE l.day BETWEEN ? AND ?
    ORDER BY l.name, l.day
  `).all(a, b).map((r) => ({ ...r, project: r.company_name || r.customer || r.project_access_id }));
  const byTech = new Map();
  for (const r of rows) {
    const k = r.user_id != null ? `u${r.user_id}` : `n${String(r.name).toLowerCase()}`;
    const t = byTech.get(k) || { userId: r.user_id ?? null, name: r.name, days: 0, lines: 0, total: 0, paid: 0, unpaid: 0, batches: new Set(), logs: [] };
    t.days += 1; t.lines += r.lines_completed || 0;
    const amt = +r.payout_total || 0;
    t.total = Math.round((t.total + amt) * 100) / 100;
    if (r.paid_at) { t.paid = Math.round((t.paid + amt) * 100) / 100; if (r.pay_batch) t.batches.add(r.pay_batch); }
    else t.unpaid = Math.round((t.unpaid + amt) * 100) / 100;
    t.logs.push(r);
    byTech.set(k, t);
  }
  // `state` is what the period reads as for this person: every day paid, none, or a mix (a day closed
  // after the last payment run). Sets don't serialize to a client component, so batches go out as an array.
  const techs = [...byTech.values()].map((t) => ({
    ...t,
    batches: [...t.batches],
    state: t.unpaid <= 0.004 ? "paid" : t.paid > 0.004 ? "part" : "unpaid",
  })).sort((x, y) => y.total - x.total);
  return {
    from: a, to: b, techs, logs: rows,
    total: Math.round(techs.reduce((s, t) => s + t.total, 0) * 100) / 100,
    unpaid: Math.round(techs.reduce((s, t) => s + t.unpaid, 0) * 100) / 100,
  };
}
// ---- Mark as paid -----------------------------------------------------------------------------
// The second and final lock. A LOCKED day is frozen money; a PAID day is money that has left the
// business. Nothing may touch it again — not a reassign, not a split, not a second payment — and the
// payment itself is one auditable act with a date, a method and a batch id.
export function payrollMarkPaid({ userId = null, name, from, to, method = null, note = null, byName = null } = {}) {
  const who = String(name || "").trim();
  if (!who) return { error: "Whose pay is this?" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to || ""))) return { error: "Bad period." };
  const where = userId != null ? "l.user_id = ?" : "l.name = ? COLLATE NOCASE";
  const arg = userId != null ? userId : who;
  const rows = db.prepare(`SELECT l.id, l.payout_total, l.paid_at FROM wo_day_logs l WHERE ${where} AND l.day BETWEEN ? AND ?`).all(arg, from, to);
  if (!rows.length) return { error: "No closed days in that period." };
  const unpaid = rows.filter((r) => !r.paid_at);
  if (!unpaid.length) return { error: "That period is already paid." };
  const batch = `pay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const total = Math.round(unpaid.reduce((s, r) => s + (+r.payout_total || 0), 0) * 100) / 100;
  db.exec("BEGIN");
  try {
    // `paid_at IS NULL` in the UPDATE is the guard: a day already paid can never be paid a second time,
    // even if two people press the button at once.
    const mark = db.prepare("UPDATE wo_day_logs SET paid_at=datetime('now','localtime'), paid_by=?, paid_method=?, paid_note=?, pay_batch=? WHERE id=? AND paid_at IS NULL");
    let n = 0;
    for (const r of unpaid) n += mark.run(byName || null, method || null, note || null, batch, r.id).changes;
    db.exec("COMMIT");
    return { ok: true, batch, days: n, total };
  } catch (e) { db.exec("ROLLBACK"); return { error: "Could not record that payment." }; }
}
// Undo a payment batch — a mistake, not a refund. Only the whole batch, and only while it is the
// batch that was made: a day paid in a different batch is untouched.
export function payrollUnmarkPaid(batch, byName = null) {
  const b = String(batch || "");
  if (!b) return { error: "Which payment?" };
  const r = db.prepare("UPDATE wo_day_logs SET paid_at=NULL, paid_by=NULL, paid_method=NULL, paid_note=NULL, pay_batch=NULL WHERE pay_batch=?").run(b);
  return r.changes ? { ok: true, days: r.changes } : { error: "That payment is already undone." };
}
// Is any of this line's money already paid out? Used to refuse a reassign or a split.
export function woLinePaid(woId, lineKey) {
  return !!db.prepare(`
    SELECT 1 FROM wo_line_credits c JOIN wo_day_logs l ON l.id = c.day_log_id
    WHERE c.wo_id=? AND c.line_key=? AND l.paid_at IS NOT NULL
  `).get(woId, String(lineKey));
}

// Money earned but NOT yet in payroll, so the office can see what is still open: unlocked credits,
// split into payable and the pending ones waiting on an unassigned-technician decision.
export function woUnlockedTotals(woId, name = null) {
  const where = name ? " AND name=? COLLATE NOCASE" : "";
  const sql = `
    SELECT ROUND(SUM(CASE WHEN pending=0 THEN amount ELSE 0 END),2) payable,
           ROUND(SUM(CASE WHEN pending=1 THEN amount ELSE 0 END),2) pending
    FROM wo_line_credits WHERE wo_id=? AND day_log_id IS NULL AND voided_at IS NULL${where}`;
  const r = name ? db.prepare(sql).get(woId, String(name)) : db.prepare(sql).get(woId);
  return { payable: r?.payable || 0, pending: r?.pending || 0 };
}

// A technician must never receive a payout figure when the office has hidden them (requirement 7), and
// must never receive a retail figure at all. The payload carries no retail by construction, so this
// strips payout only — belt and braces at the serialization boundary, like sanitizeProposal.
export function sanitizeWorkOrderDoc(doc, role) {
  if (!doc) return null;
  const office = role === "admin" || role === "manager" || role === "readonly";
  if (office || doc.showPayouts) return doc;
  const blank = (it) => { const { techPrice, ...rest } = it; return { ...rest, ...(it.sub ? { sub: it.sub.map(blank) } : null) }; };
  const payload = { options: (doc.payload.options || []).map((o) => ({ ...o, services: (o.services || []).map((s) => ({ ...s, items: (s.items || []).map(blank) })) })) };
  return {
    ...doc, payload, total: null,
    lines: doc.lines.map(({ payout, total, ...l }) => l),
    changeState: doc.changeState?.hasUnsentChanges ? { ...doc.changeState, payoutDelta: null } : doc.changeState,
  };
}

export function getProjectAssignments(accessId) {
  return db.prepare("SELECT * FROM project_assignments WHERE project_access_id=? ORDER BY granted_at ASC").all(accessId).map(r=>({...r}));
}
// Auto-grant base access to a project (once each). All current managers and the inquiry customer
// are added as removable assignments; the *_granted flags ensure we never re-add someone the team
// has removed. (Admins are NOT stored — they always have access, enforced live in the UI.)
export function ensureBaseAccess(accessId) {
  const p = db.prepare("SELECT id, contact_email, contact_name, customer, customer_granted, managers_granted FROM projects WHERE access_id=? COLLATE NOCASE").get(String(accessId));
  if (!p) return;
  const ins = db.prepare("INSERT INTO project_assignments (project_access_id, user_id, user_name, user_email, role, granted_by) VALUES (?,?,?,?,?,?)");

  // Managers — auto-add every current manager once (removable thereafter)
  if (!p.managers_granted) {
    const managers = db.prepare("SELECT id, name, email FROM users WHERE role='manager' AND (disabled IS NULL OR disabled=0)").all();
    for (const m of managers) {
      const dup = db.prepare("SELECT id FROM project_assignments WHERE project_access_id=? AND user_id=?").get(String(accessId), m.id);
      if (!dup) ins.run(String(accessId), m.id, m.name || null, m.email || null, "manager", null);
    }
    db.prepare("UPDATE projects SET managers_granted=1 WHERE id=?").run(p.id);
  }

  // Customer — auto-add the inquiry contact once, when a contact email exists (removable thereafter)
  if (!p.customer_granted) {
    const email = p.contact_email ? String(p.contact_email).trim() : null;
    if (email) {
      const dup = db.prepare("SELECT id FROM project_assignments WHERE project_access_id=? AND LOWER(user_email)=LOWER(?)").get(String(accessId), email);
      if (!dup) ins.run(String(accessId), null, p.contact_name || p.customer || "Customer", email, "customer", null);
      db.prepare("UPDATE projects SET customer_granted=1 WHERE id=?").run(p.id);
    }
  }
}

export function addProjectAssignment(accessId, {userId, userName, userEmail, role, grantedBy}) {
  const dup = db.prepare("SELECT id FROM project_assignments WHERE project_access_id=? AND ((user_id IS NOT NULL AND user_id=?) OR (user_email IS NOT NULL AND user_email=?))").get(accessId, userId??null, userEmail??null);
  if (dup) return {id: dup.id, existed: true};
  const r = db.prepare("INSERT INTO project_assignments (project_access_id,user_id,user_name,user_email,role,granted_by) VALUES (?,?,?,?,?,?)").run(accessId, userId??null, userName??null, userEmail??null, role, grantedBy??null);
  return {id: r.lastInsertRowid};
}
export function removeProjectAssignment(id) {
  db.prepare("DELETE FROM project_assignments WHERE id=?").run(id);
}
export function getStaffUsers() {
  // Returns all active users (staff + customers) so the project add-member search can find anyone.
  return db.prepare("SELECT id, name, email, role, phone, username, tech_cert, session_epoch FROM users WHERE (disabled IS NULL OR disabled != 1) ORDER BY role, name").all().map(r=>({...r, tech_cert: safeJson(r.tech_cert, null)}));
}

export function getProjectsForUser(userId) {
  return db.prepare(`
    SELECT p.access_id, p.customer, p.address, p.stage, p.service_code, p.project_type, p.value,
           pa.role AS assignment_role
    FROM projects p
    JOIN project_assignments pa ON pa.project_access_id = p.access_id
    WHERE pa.user_id = ?
    ORDER BY p.id DESC
  `).all(Number(userId)).map(r => ({ ...r, service: SERVICE_CODES[r.service_code] || r.service_code || "General" }));
}

// Projects a customer OWNS (projects.customer_id → users row). A customer has no project_assignments
// row, so getProjectsForUser misses these; the user-profile page merges both so a customer's profile
// shows the projects that are actually theirs. assignment_role is reported as "customer".
export function getProjectsForCustomer(customerId) {
  return db.prepare(`
    SELECT p.access_id, p.customer, p.address, p.stage, p.service_code, p.project_type, p.value,
           'customer' AS assignment_role
    FROM projects p
    WHERE p.customer_id = ?
    ORDER BY p.id DESC
  `).all(Number(customerId)).map(r => ({ ...r, service: SERVICE_CODES[r.service_code] || r.service_code || "General" }));
}
