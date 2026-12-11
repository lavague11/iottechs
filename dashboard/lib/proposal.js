// Proposal domain model — pure module, safe to import from server (page.jsx, actions)
// and client (builder components). No DB, no React.
//
// Ported from the legacy calculator (public/proposal-v3.html CATALOG/optTotals) with
// the per-camera labor bundle priced per the owner: Cat6 Drop $150, Cat6 Termination $20,
// Camera Mounting $20, Camera Programming $20, Camera Waterproofing $20.
import { normalizeConditions, inferPresetConditions, lineConditions } from "./proposal-terms.js";

export const OPTION_LETTERS = ["A", "B", "C"];
export const OPTION_NAMES = ["Premium Security", "Alternative Option", "Premium"];

// "Recommended" was the old auto-default for Option B; Option A now carries the Recommended badge, so
// it's retired as a name. Normalize on DISPLAY (customer view, PDF, breakdown headers) so existing
// proposals show "Alternative Option" without a data migration. Staff edit fields keep the raw value.
export function displayOptionName(name) {
  return name === "Recommended" ? "Alternative Option" : name;
}

export const PROPOSAL_SERVICES = [
  { key: "camera", label: "Security Cameras" },
  { key: "sound",  label: "Sound System" },
  { key: "toast",  label: "Toast POS" },
  { key: "alarm",  label: "Alarm System" },
  { key: "access", label: "Access Control" },
  { key: "wiring", label: "Wiring / Low-Voltage" },
  { key: "custom", label: "Custom" },
];
export const serviceLabel = (k) => PROPOSAL_SERVICES.find((s) => s.key === k)?.label || k;

// Per-service color coding — matches the site survey tool's own group colors
// (public/widgets/site-survey.html GROUPS) so a service reads the same everywhere.
export const SERVICE_COLORS = {
  camera: "#C9A96E", // gold — cctv group
  sound:  "#B084E0", // purple — sound group
  toast:  "#E8743B", // orange — toast group
  alarm:  "#5FB8DB", // blue — alarm group
  access: "#6FBF73", // green — not a survey group; distinct color for access control
  wiring: "#9AA1AC",
  custom: "#9AA1AC",
};
export const serviceColor = (key) => SERVICE_COLORS[key] || SERVICE_COLORS.camera;

// Catalog defaults — always editable in the builder. cost is staff-only (0 = not entered).
// P1 (pricing-fulfillment-architecture): every canonical catalog item now carries `type` — the
// Equipment vs Labor CLASSIFICATION of the actual component (NOT a payout rule; equipment still gets
// installed by a tech). A stable `id` ("<service>:<slug>") is assigned deterministically below via
// withCatalogIds(); the `name` is the fixed identity ANCHOR in code (the price book only overrides the
// DISPLAY name/price — never this const), so the id survives display renames/price edits. Containers/
// bundles (Camera Install Complete, NVR·N-Channel) are NOT catalog rows — their children carry the type.
// Every canonical catalog item declares an EXPLICIT, permanent `id` (P1 hardening). The id is authored,
// never generated — a rename/refactor of `name`/`baseName`, a price/cost change, or a reorder must NEVER
// change identity. (These literal values match the ids P1 first shipped, so existing proposal provenance
// stays valid — zero migration.) `type` is the Equipment vs Labor CLASSIFICATION of the actual component
// (NOT a payout rule). Containers/bundles (Camera Install Complete, NVR·N-Channel) are NOT catalog rows.
const RAW_PROPOSAL_CATALOG = {
  camera: [
    { id: "camera:camera",               name: "Camera",               price: 70,   cost: 0, type: "equipment" },
    { id: "camera:4k_bullet_camera",     name: "4K Bullet Camera",     price: 185,  cost: 0, type: "equipment" },
    { id: "camera:4k_dome_camera",       name: "4K Dome Camera",       price: 175,  cost: 0, type: "equipment" },
    { id: "camera:4k_turret_camera",     name: "4K Turret Camera",     price: 175,  cost: 0, type: "equipment" },
    { id: "camera:cat6_drop",            name: "Cat6 Drop",            price: 150,  cost: 0, type: "labor" },
    { id: "camera:cat6_termination",     name: "Cat6 Termination",     price: 20,   cost: 0, type: "labor" },
    { id: "camera:camera_mounting",      name: "Camera Mounting",      price: 20,   cost: 0, type: "labor" },
    { id: "camera:camera_programming",   name: "Camera Programming",   price: 20,   cost: 0, type: "labor" },
    { id: "camera:camera_waterproofing", name: "Camera Waterproofing", price: 20,   cost: 0, type: "labor" },
    // Monitor add-ons for viewing the NVR feed directly — optional, not auto-bundled.
    // Customer Provided / Monitor + Mount / Monitor + Mount + Custom are the 3 picks in
    // each Display Slot (system bar) — the latter two are bundled, one line, one price.
    { id: "camera:customer_provided",        name: "Customer Provided",        price: 0,   cost: 0, type: "equipment" },   // a (customer's) display
    { id: "camera:monitor_mount",            name: "Monitor + Mount",          price: 200, cost: 0, type: "equipment" },   // display product (mount bundled)
    { id: "camera:monitor_mount_custom",     name: "Monitor + Mount + Custom", price: 0,   cost: 0, type: "equipment" },
    { id: "camera:hdmi",                     name: "HDMI",                     price: 0,   cost: 0, type: "equipment" },
    { id: "camera:second_display",           name: "Second Display",           price: 0,   cost: 0, type: "equipment" },
    { id: "camera:nvr_8_channel",                name: "NVR (8-Channel)",                price: 150, cost: 0, type: "equipment" },
    { id: "camera:nvr_16_channel",               name: "NVR (16-Channel)",               price: 300, cost: 0, type: "equipment" },
    { id: "camera:nvr_32_channel",               name: "NVR (32-Channel)",               price: 500, cost: 0, type: "equipment" },
    { id: "camera:nvr_32_channel_16_port_poe",   name: "NVR (32-Channel + 16-Port PoE)", price: 600, cost: 0, type: "equipment" },
    { id: "camera:2tb_storage_drive",            name: "2TB Storage Drive",              price: 90,  cost: 0, type: "equipment" },
    { id: "camera:4tb_storage_drive",            name: "4TB Storage Drive",              price: 180, cost: 0, type: "equipment" },
    { id: "camera:6tb_storage_drive",            name: "6TB Storage Drive",              price: 270, cost: 0, type: "equipment" },
    { id: "camera:8tb_storage_drive",            name: "8TB Storage Drive",              price: 360, cost: 0, type: "equipment" },
    // NVR Setup — the LABOR to seat/format/verify drives, initialize storage, configure + confirm recording.
    // Auto-added once per NVR (after the drives) via ensureNvrSetup(); the tech payout is rate R.nvr_setup.
    { id: "camera:nvr_setup",                    name: "NVR Setup",                      price: 100, cost: 0, type: "labor" },
  ],
  // Commercial Audio (owner's rate sheet 2026-09-27). A ceiling speaker install is the "Ceiling Speaker"
  // preset block: speaker $75 + wire run $150 + drill/mount/tune $75 = $300 per speaker. The amplifier
  // is the system's head end (the sound service's NVR) with Rack & Mount as its add-on (its Display).
  sound: [
    { id: "sound:ceiling_speaker",    name: "Ceiling Speaker",    price: 75,  cost: 0, type: "equipment" },
    { id: "sound:surface_speaker",    name: "Surface Speaker",    price: 135, cost: 0, type: "equipment" },
    { id: "sound:speaker_wire_run",   name: "Speaker Wire Run",   price: 150, cost: 0, type: "labor" },
    { id: "sound:drill_mount_tune",   name: "Drill Mount Tune",   price: 75,  cost: 0, type: "labor" },
    { id: "sound:amplifier_4_zone",   name: "Amplifier (4-Zone)", price: 350, cost: 0, type: "equipment" },
    { id: "sound:rack_mount",         name: "Rack & Mount",       price: 150, cost: 0, type: "labor" },   // AMBIGUOUS: mounting labor + rack hardware → classed labor (install)
    { id: "sound:volume_control",     name: "Volume Control",     price: 75,  cost: 0, type: "equipment" },
    { id: "sound:tuning_setup",       name: "Tuning & Setup",     price: 120, cost: 0, type: "labor" },
  ],
  // Toast POS — aligned to the Toast Equipment Cable Guide (docs/toast). Network core auto-seeds
  // (ISP + Pronto/Meraki + PoE switch); each WIRED device carries a Line Drop labor line (a new
  // Cat6 run $150, or $50 via the "Existing" toggle to test & map a cable already there); wall/
  // ceiling items (Access Points, displays) also carry a $50 Device Mounting line.
  toast: [
    // Network core (baseline) — hardware is Toast/customer-provided, so every device is $0; we bill
    // the labor (Line Drop + Mounting) below, never the equipment.
    { id: "toast:isp_router",            name: "ISP Router",            price: 0,   cost: 0, type: "equipment" },
    { id: "toast:pronto_meraki",         name: "Pronto / Meraki",       price: 0,   cost: 0, type: "equipment" },
    { id: "toast:24_port_switch",        name: "24-Port Switch",        price: 0,   cost: 0, type: "equipment" },
    // Wired devices — each needs a Line Drop (equipment itself is provided → $0)
    { id: "toast:access_point",          name: "Access Point",          price: 0,   cost: 0, type: "equipment" },
    { id: "toast:pos_terminal",          name: "POS Terminal",          price: 0,   cost: 0, type: "equipment" },
    { id: "toast:kitchen_printer",       name: "Kitchen Printer",       price: 0,   cost: 0, type: "equipment" },
    { id: "toast:kitchen_display_kds",   name: "Kitchen Display (KDS)", price: 0,   cost: 0, type: "equipment" },
    { id: "toast:self_service_kiosk",    name: "Self-Service Kiosk",    price: 0,   cost: 0, type: "equipment" },
    // Peripherals — connect THROUGH the POS terminal (no drop of their own)
    { id: "toast:handheld_pos",          name: "Handheld POS",          price: 0,   cost: 0, type: "equipment" },
    { id: "toast:cash_drawer",           name: "Cash Drawer",           price: 0,   cost: 0, type: "equipment" },
    { id: "toast:customer_display",      name: "Customer Display",      price: 0,   cost: 0, type: "equipment" },
    { id: "toast:receipt_printer",       name: "Receipt Printer",       price: 0,   cost: 0, type: "equipment" },
    { id: "toast:barcode_scanner",       name: "Barcode Scanner",       price: 0,   cost: 0, type: "equipment" },
    // Labor — Line Drop toggles between a new run ($150) and an existing cable ($50, test & map);
    // Device Mounting is the $50 premium mount (displays / APs); Keystone is a $50 jack termination.
    { id: "toast:line_drop",             name: "Line Drop",             price: 150, cost: 0, type: "labor" },
    { id: "toast:line_drop_existing",    name: "Line Drop — Existing",  price: 50,  cost: 0, type: "labor" },
    { id: "toast:device_mounting",       name: "Device Mounting",       price: 50,  cost: 0, type: "labor" },
    { id: "toast:keystone",              name: "Keystone",              price: 50,  cost: 0, type: "labor" },
  ],
  alarm: [
    { id: "alarm:control_panel",       name: "Control Panel",       price: 320, cost: 0, type: "equipment" },
    { id: "alarm:door_window_sensor",  name: "Door/Window Sensor",  price: 45,  cost: 0, type: "equipment" },
    { id: "alarm:motion_sensor",       name: "Motion Sensor",       price: 65,  cost: 0, type: "equipment" },
    { id: "alarm:glass_break_sensor",  name: "Glass-Break Sensor",  price: 70,  cost: 0, type: "equipment" },
    { id: "alarm:keypad",              name: "Keypad",              price: 110, cost: 0, type: "equipment" },
    { id: "alarm:smoke_co_detector",   name: "Smoke / CO Detector", price: 85,  cost: 0, type: "equipment" },
  ],
  access: [
    { id: "access:card_reader",      name: "Card Reader",       price: 260, cost: 0, type: "equipment" },
    { id: "access:electric_strike",  name: "Electric Strike",   price: 180, cost: 0, type: "equipment" },
    { id: "access:door_controller",  name: "Door Controller",   price: 340, cost: 0, type: "equipment" },
    { id: "access:rex_exit_button",  name: "REX / Exit Button", price: 60,  cost: 0, type: "equipment" },
    { id: "access:maglock",          name: "Maglock",           price: 210, cost: 0, type: "equipment" },
  ],
  wiring: [
    { id: "wiring:cat6_drop",           name: "Cat6 Drop",            price: 150, cost: 0, type: "labor" },
    { id: "wiring:conduit_run_per_ft",  name: "Conduit Run (per ft)", price: 8,   cost: 0, type: "labor" },
    { id: "wiring:patch_panel",         name: "Patch Panel",          price: 160, cost: 0, type: "equipment" },
    { id: "wiring:rack_dress",          name: "Rack & Dress",         price: 240, cost: 0, type: "labor" },
  ],
  custom: [],
};

// A slug helper for incidental UI use only (keys, anchors). NEVER used to mint canonical catalog identity —
// catalog ids are authored literals above. (Kept exported for tests/UI; not part of the identity path.)
export function catalogSlug(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}
// Pass-through that ENFORCES the explicit-id + unique-id invariants. No id is generated here; a catalog
// item without an authored `id` is a build-time error. `type` defaults to equipment only as a safety net.
export function withCatalogIds(raw) {
  const out = {}; const seen = new Set();
  for (const [svc, list] of Object.entries(raw)) {
    out[svc] = (list || []).map((c) => {
      if (!c.id) throw new Error(`catalog item ${svc}/${c.name} is missing an explicit id`);
      if (seen.has(c.id)) throw new Error(`duplicate catalog id: ${c.id}`);
      seen.add(c.id);
      return { type: "equipment", ...c };
    });
  }
  return out;
}
export const PROPOSAL_CATALOG = withCatalogIds(RAW_PROPOSAL_CATALOG);

// Lookups by stable id and by canonical anchor name (name → item, used ONCE during legacy normalization
// and whenever we must resolve an item that predates ids). Never used to MINT identity from a live name.
const CATALOG_BY_ID = new Map();
const CATALOG_BY_NAME = new Map();   // "<svc>|<name>" → item, plus a loose "<name>" fallback
Object.entries(PROPOSAL_CATALOG).forEach(([svc, list]) => (list || []).forEach((c) => {
  CATALOG_BY_ID.set(c.id, { ...c, service: svc });
  CATALOG_BY_NAME.set(`${svc}|${c.name}`, { ...c, service: svc });
  if (!CATALOG_BY_NAME.has(c.name)) CATALOG_BY_NAME.set(c.name, { ...c, service: svc });
}));
export const catalogItemById = (id) => (id ? CATALOG_BY_ID.get(id) || null : null);
export const catalogItemByName = (name, service) =>
  (service && CATALOG_BY_NAME.get(`${service}|${name}`)) || CATALOG_BY_NAME.get(name) || null;
// The stable catalog id for a canonical name (service-scoped when known); null if not a catalog item.
export const catalogIdForName = (name, service) => (catalogItemByName(name, service)?.id) || null;
// INVARIANT E resolver — the Equipment/Labor type for a line WITHOUT mutating it: its own stored snapshot
// first, then its catalog provenance (id), then a name match, else null (legacy/unknown/custom).
export function itemTypeOf(line, service) {
  if (line && (line.itemType === "equipment" || line.itemType === "labor")) return line.itemType;
  const byId = line?.catalogItemId ? catalogItemById(line.catalogItemId) : null;
  if (byId) return byId.type;
  const byName = catalogItemByName(line?.baseName || line?.name, service);
  return byName ? byName.type : null;
}
// Snapshot the canonical provenance + classification onto a NEW line built from `name` (service-scoped).
// Returns the fields to spread onto the line; empty when the name isn't a catalog item (custom line).
export function catalogStampFor(name, service) {
  const c = catalogItemByName(name, service);
  return c ? { catalogItemId: c.id, itemType: c.type } : {};
}

// Idempotent, ADDITIVE legacy normalization (sections 12–13). Returns a NEW payload with catalogItemId +
// itemType stamped onto any line/sub that lacks them, resolved by its canonical (base)name. NEVER changes
// price / qty / conditions / waiver / name / totals, and NEVER overwrites an existing stamp. Ambiguous or
// custom lines are left unresolved (they still classify at read time via itemTypeOf → null for containers).
// Running it twice yields the same result. Safe to apply going-forward on save; not auto-applied to history.
export function normalizeProposalProvenance(payload) {
  if (!payload || !Array.isArray(payload.options)) return payload;
  const stampSub = (x, svc) => {
    if (x.catalogItemId || x.itemType) return x;
    const s = catalogStampFor(x.baseName || x.name, svc);
    return s.catalogItemId ? { ...x, ...s } : x;
  };
  const stampLine = (it, svc) => {
    let next = it;
    if (!it.catalogItemId && !it.itemType) {
      const s = catalogStampFor(it.baseName || it.name, svc);
      if (s.catalogItemId) next = { ...it, ...s };
    }
    if (Array.isArray(next.sub)) { const sub = next.sub.map((x) => stampSub(x, svc)); if (sub.some((x, i) => x !== next.sub[i])) next = { ...next, sub }; }
    return next;
  };
  return {
    ...payload,
    options: payload.options.map((o) => ({
      ...o,
      services: (o.services || []).map((s) => ({ ...s, items: (s.items || []).map((it) => stampLine(it, s.key)) })),
    })),
  };
}

// Per-camera labor bundle: every camera imported from the survey brings these along (qty = camera count).
export const CAMERA_BUNDLE = [
  { name: "Cat6 Drop",            price: 150 },
  { name: "Cat6 Termination",     price: 20 },
  { name: "Camera Mounting",      price: 20 },
  { name: "Camera Programming",   price: 20 },
  { name: "Camera Waterproofing", price: 20 },
];

// ---- Preset bundles (company-wide) -----------------------------------------
// A preset is a named group of catalog items that drops as ONE line block (header +
// sub-items), e.g. "Full Camera Install" = Camera + Cat6 drop + termination + mounting +
// programming + waterproofing. Admins add/edit them; they show as one-click buttons at the
// top of the builder's add bar. Stored on the price book (book.presets); these are the seed
// defaults, always present unless an admin overrides one by id.
export const DEFAULT_PRESETS = [
  {
    id: "full-camera", name: "Full Camera Install", service: "camera",
    items: [
      { name: "Camera", qty: 1 },
      { name: "Cat6 Drop", qty: 1 },
      { name: "Cat6 Termination", qty: 1 },
      { name: "Camera Mounting", qty: 1 },
      { name: "Camera Programming", qty: 1 },
      { name: "Camera Waterproofing", qty: 1 },
    ],
  },
  // Ceiling speaker install — one block per speaker, like a camera: the speaker + its wire run + the
  // drill / mount / tune labor ($300 at the seed prices). The amplifier is NOT in the block — it is
  // the system head end, picked once in the audio system bar (with Rack & Mount as its add-on).
  { id: "ceiling-speaker", name: "Ceiling Speaker", service: "sound", items: [{ name: "Ceiling Speaker", qty: 1 }, { name: "Speaker Wire Run", qty: 1 }, { name: "Drill Mount Tune", qty: 1 }] },
  // Toast device blocks (per the Cable Guide). The DEVICE hardware is Toast/customer-provided, so we
  // bill LABOR only — each block header names the device and the sub-items are its Line Drop (+ a $50
  // Device Mounting for wall/ceiling items: Access Point, KDS). The Line Drop toggles to "Existing"
  // ($50) in the builder when the cable is already run.
  { id: "toast-ap",     name: "Access Point",         service: "toast", items: [{ name: "Line Drop", qty: 1 }, { name: "Device Mounting", qty: 1 }] },
  { id: "toast-pos",    name: "POS Terminal",         service: "toast", items: [{ name: "Line Drop", qty: 1 }] },
  { id: "toast-kprint", name: "Kitchen Printer",      service: "toast", items: [{ name: "Line Drop", qty: 1 }] },
  { id: "toast-kds",    name: "Kitchen Display (KDS)",service: "toast", items: [{ name: "Line Drop", qty: 1 }, { name: "Device Mounting", qty: 1 }] },
  { id: "toast-kiosk",  name: "Self-Service Kiosk",   service: "toast", items: [{ name: "Line Drop", qty: 1 }] },
];

// Once an admin has saved presets, that list is authoritative (edits/deletes stick). The seed
// defaults only fill in when presets were never configured. Clearing every preset re-seeds.
export function loadPresets(book) {
  const b = book || loadPriceBook();
  return (Array.isArray(b.presets) && b.presets.length) ? b.presets : DEFAULT_PRESETS;
}
export const presetsForService = (serviceKey, book) => loadPresets(book).filter((p) => p.service === serviceKey);

// Build a line block from a preset: header = preset name (rename to the location), sub-items =
// the preset's items priced from the book. Same shape as a camera block / survey import.
export function makePresetBlock(preset, book) {
  const b = book || loadPriceBook();
  const px = (name) => priceOf(name, b);
  const dn = (name) => displayNameOf(name, b);
  // A preset can carry its conditions explicitly; otherwise infer them from its name so owner-named
  // bundles ("CX Provided …", "Existing Cable …") drop with the matching condition pre-set.
  const conditions = normalizeConditions(preset.conditions?.length ? preset.conditions : inferPresetConditions(preset.name));
  return {
    id: newItemId(), name: preset.name || "Bundle", qty: 1, price: 0, cost: 0,
    ...(conditions.length ? { conditions } : {}),
    sub: (preset.items || []).map((x) => ({ id: newItemId(), name: dn(x.name), baseName: x.name, qty: +x.qty || 1, price: px(x.name), cost: 0, ...catalogStampFor(x.name, preset.service) })),
  };
}

// Build one "full camera" line block on demand. Kept as the survey-import / default path;
// equivalent to makePresetBlock(the "full-camera" preset) but with a plain "Camera" header.
export function makeCameraBundle(book, label = "Camera") {
  const b = book || loadPriceBook();
  const px = (name) => priceOf(name, b);
  const dn = (name) => displayNameOf(name, b);
  return {
    id: newItemId(), name: label, qty: 1, price: 0, cost: 0,
    sub: [
      { id: newItemId(), name: dn("Camera"), baseName: "Camera", qty: 1, price: px("Camera"), cost: 0, ...catalogStampFor("Camera", "camera") },
      ...CAMERA_BUNDLE.map((x) => ({ id: newItemId(), name: dn(x.name), baseName: x.name, qty: 1, price: px(x.name), cost: 0, ...catalogStampFor(x.name, "camera") })),
    ],
  };
}

// Baseline recording system seeded the moment Security Cameras is added: an 8-Channel NVR,
// a 4 TB drive in HDD Slot 1, and Display 1 pre-set to "Customer Provided" — the office's
// most common starting point, editable/removable in the sysbar.
export function cameraBaselineItems(book) {
  const b = book || loadPriceBook();
  const px = (name) => priceOf(name, b);
  const dn = (name) => displayNameOf(name, b);
  return [
    { id: newItemId(), name: "NVR (8-Channel)", qty: 1, price: px("NVR (8-Channel)"), cost: 0, ...catalogStampFor("NVR (8-Channel)", "camera") },
    { id: newItemId(), name: "4TB Storage Drive", qty: 1, price: px("4TB Storage Drive"), cost: 0, slot: 1, ...catalogStampFor("4TB Storage Drive", "camera") },
    nvrSetupLine(b),   // P2: one NVR Setup labor line per NVR, right after the drive
    { id: newItemId(), name: dn("Customer Provided"), baseName: "Customer Provided", qty: 1, price: px("Customer Provided"), cost: 0, displaySlot: 1, ...catalogStampFor("Customer Provided", "camera") },
  ];
}

// P2 — NVR Setup. One canonical LABOR line (seat/format/verify drives, init storage, configure + confirm
// recording), auto-added once per NVR. Carries the catalog snapshot (catalogItemId/itemType) + `nvrSetup`
// marker; its tech payout flows through the EXISTING rate (R.nvr_setup) via defaultTechPayout — no separate
// tech-pricing system.
export function nvrSetupLine(book) {
  const b = book || loadPriceBook();
  return { id: newItemId(), name: displayNameOf("NVR Setup", b), baseName: "NVR Setup", qty: 1, price: priceOf("NVR Setup", b), cost: 0, nvrSetup: true, ...catalogStampFor("NVR Setup", "camera") };
}
// ---- Which row is the recorder, and which rows a grouped system bar owns -------------------------------
// ONE definition of "this line is the recording hardware": an NVR/DVR product line, never the "NVR Setup"
// LABOR line (which also starts with "NVR") and never a package header. Every caller reads it from here —
// the builder used to keep its own looser copy (/^NVR/ on the name alone), which picked up the labor line
// as the recorder whenever that line happened to come first.
export const isRecorderLine = (it) => !it?.sub && !it?.nvrSetup && /^NVR/i.test(it?.name || "") && !/nvr setup/i.test(it?.name || "");
export const recorderItem = (svc) => (svc?.items || []).find(isRecorderLine) || null;
const channelsOf = (it) => +(String(it?.name || "").match(/(\d+)\s*-?\s*Channel/i)?.[1] || 0);

// The rows a GROUPED system bar renders (camera: recorder + slotted drives + slotted displays · sound:
// amplifier + its rack add-on) and the rows the flat list renders. These are a PARTITION of svc.items:
// together they are every row, and they never overlap — so the rows you can SEE always add up to the
// service subtotal.
//
// That invariant is what was broken. The builder filtered ANY line whose name started with "NVR" out of
// the flat list, but its NVR group row only ever rendered the FIRST one. A second recorder was therefore
// billed into the subtotal and printed in the PDF while having no row anywhere on screen — the reported
// "2 NVRs for 16-channel, two $300 charges". Drives with no recorder picked yet, and displays on a service
// with no recorder, disappeared the same way.
export function serviceRowPartition(svc) {
  const items = svc?.items || [];
  const grouped = new Set();
  if (svc?.key === "camera") {
    const rec = recorderItem(svc);
    if (rec) grouped.add(rec);
    items.forEach((it) => { if (it.slot != null || it.displaySlot != null) grouped.add(it); });
  } else if (svc?.key === "sound") {
    items.forEach((it) => { if (it.ampSlot === 1 || it.ampSlot === 2) grouped.add(it); });
  }
  return { grouped, visible: items.filter((it) => !grouped.has(it)) };
}

// Enforce EXACTLY ONE recorder in a camera service's items. Two NVR lines is never a real quote — a
// 16-channel recorder does not become two — and the grouped NVR row renders only one of them, so the
// extra was invisible money. The recorder KEPT is the one with the most channels: it is the only one that
// could hold the cameras, so dropping the smaller never leaves the job short. Same contract as
// ensureNvrSetup: returns the SAME array ref when there is nothing to merge, and it runs as items are
// ASSEMBLED (survey import, survey sync, manual merge) — never against a historical or signed snapshot.
export function ensureOneRecorder(items) {
  const list = Array.isArray(items) ? items : [];
  const recs = list.filter(isRecorderLine);
  if (recs.length < 2) return list;
  const keep = recs.reduce((best, it) => (channelsOf(it) > channelsOf(best) ? it : best), recs[0]);
  return list.filter((it) => it === keep || !isRecorderLine(it));
}

// Enforce EXACTLY ONE NVR Setup line in a camera service's items when (and only when) it has an NVR, placed
// right after the NVR + its drives. No NVR → no setup. Dedup-safe + idempotent. Returns a NEW items array
// (or the same ref when nothing changes). NEVER touches other lines' price/qty — additive only. NOT applied
// to historical proposals (snapshot rule); it runs as new camera services / NVRs are built.
export function ensureNvrSetup(items, book) {
  const list = Array.isArray(items) ? items : [];
  const hasNvr = list.some(isRecorderLine);
  const setups = list.filter((it) => it.nvrSetup);
  if (!hasNvr) return setups.length ? list.filter((it) => !it.nvrSetup) : list;   // NVR removed → drop setup
  if (setups.length === 1) return list;                                            // already exactly one
  if (setups.length > 1) { let kept = false; return list.filter((it) => !it.nvrSetup || (kept ? false : (kept = true))); }
  // none yet → insert after the NVR and its last slotted drive
  const idxNvr = list.findIndex(isRecorderLine);
  let insertAt = idxNvr + 1;
  list.forEach((it, i) => { if (it.slot != null) insertAt = Math.max(insertAt, i + 1); });
  const next = [...list];
  next.splice(insertAt, 0, nvrSetupLine(book));
  return next;
}

// NVR models and storage drives are structurally load-bearing — their exact names are
// pattern-matched elsewhere (channel/bay counts, quick-pick lists in proposal-items-editor.jsx).
// They stay LOCKED in the catalog editor: price is editable, name and removal are not.
export const LOCKED_CATALOG_NAMES = new Set([
  "NVR (8-Channel)", "NVR (16-Channel)", "NVR (32-Channel)", "NVR (32-Channel + 16-Port PoE)",
  "2TB Storage Drive", "4TB Storage Drive", "6TB Storage Drive", "8TB Storage Drive",
]);

// ---- Editable default price book (the gear icon in the builder) --------------
// Baseline defaults derived from the catalog; the admin can override price, rename,
// hide, or add brand-new catalog entries. Company-wide (DB-backed, see proposal-actions.js
// getPriceBookAction/savePriceBookAction); localStorage is a client-side cache.
export const DEFAULT_PRICES = { Camera: 70 };
// Every service's catalog, not just camera's — effectiveCatalog() routes ALL services'
// default prices through this map, so Toast/Sound/Alarm/Access/Wiring need entries too.
Object.values(PROPOSAL_CATALOG).forEach((list) => (list || []).forEach((c) => { DEFAULT_PRICES[c.name] = c.price; }));
CAMERA_BUNDLE.forEach((b) => { DEFAULT_PRICES[b.name] = b.price; });

// Rows shown in the pricing modal's "Camera & labor" / "Recorder" / "Storage" sub-groups
// (the rest of PROPOSAL_CATALOG.camera — 4K Bullet/Dome/Turret — shows as regular catalog rows).
export const PRICE_FIELDS = [
  { group: "Camera & labor", names: ["Camera", "Cat6 Drop", "Cat6 Termination", "Camera Mounting", "Camera Programming", "Camera Waterproofing"] },
  { group: "Recorder (NVR)", names: ["NVR (8-Channel)", "NVR (16-Channel)", "NVR (32-Channel)", "NVR (32-Channel + 16-Port PoE)"] },
  { group: "Storage", names: ["2TB Storage Drive", "4TB Storage Drive", "6TB Storage Drive", "8TB Storage Drive"] },
];
const PRICE_FIELD_NAMES = new Set(PRICE_FIELDS.flatMap((g) => g.names));

const emptyBook = () => ({ prices: {}, names: {}, hidden: {}, custom: {}, presets: [], conditions: [] });

// Client-side cache of the company price book (localStorage). Shape: { prices, names,
// hidden, custom } — see lib/db.js getPriceBook/setPriceBook for the DB-backed source of truth.
const PRICE_KEY = "iot_price_defaults";
export function loadPriceBook() {
  try {
    if (typeof localStorage === "undefined") return emptyBook();
    const d = JSON.parse(localStorage.getItem(PRICE_KEY) || "{}") || {};
    return { prices: d.prices || {}, names: d.names || {}, hidden: d.hidden || {}, custom: d.custom || {}, presets: Array.isArray(d.presets) ? d.presets : [], conditions: Array.isArray(d.conditions) ? d.conditions : [] };
  } catch { return emptyBook(); }
}
export function savePriceBookCache(book) {
  try { if (typeof localStorage !== "undefined") localStorage.setItem(PRICE_KEY, JSON.stringify(book || emptyBook())); } catch {}
}
// Back-compat aliases used by a couple of older call sites.
export const loadPriceOverrides = () => loadPriceBook().prices;
export const savePriceOverrides = (prices) => savePriceBookCache({ ...loadPriceBook(), prices });

// Effective price for a named item: admin override → catalog default → 0.
export function priceOf(name, book) {
  const b = book || loadPriceBook();
  const prices = b.prices || b; // tolerate being passed a flat prices map too
  const v = prices?.[name];
  return v != null && v !== "" ? +v : (DEFAULT_PRICES[name] ?? 0);
}
// Effective display name: admin rename → catalog default. Locked (NVR/drive) names never change.
export function displayNameOf(name, book) {
  if (LOCKED_CATALOG_NAMES.has(name)) return name;
  const b = book || loadPriceBook();
  return b.names?.[name] || name;
}
// The full editable catalog for one service: defaults (renamed/priced/minus hidden) + custom
// entries the admin added. Each row carries `baseName` (the stable key for locked items;
// custom items just use their own name) so the UI knows what's renamable/removable.
export function effectiveCatalog(serviceKey, book) {
  const b = book || loadPriceBook();
  const hidden = new Set(b.hidden?.[serviceKey] || []);
  const base = (PROPOSAL_CATALOG[serviceKey] || [])
    .filter((c) => LOCKED_CATALOG_NAMES.has(c.name) || !hidden.has(c.name))
    .map((c) => ({
      baseName: c.name,
      name: displayNameOf(c.name, b),
      price: priceOf(c.name, b),
      locked: LOCKED_CATALOG_NAMES.has(c.name),
      custom: false,
    }));
  const custom = (b.custom?.[serviceKey] || []).map((c) => ({ baseName: c.name, name: c.name, price: +c.price || 0, locked: false, custom: true }));
  return [...base, ...custom];
}

// Every service's catalog in one flat list, each row tagged with its `service` key — feeds
// the item-name autocomplete (search across all services, prioritize the one being edited).
export function allCatalogEntries(book) {
  const b = book || loadPriceBook();
  return PROPOSAL_SERVICES.flatMap((s) => effectiveCatalog(s.key, b).map((c) => ({ ...c, service: s.key })));
}

// Survey marker kind → proposal line item. Kinds from public/widgets/site-survey.html GROUPS.
const SURVEY_KIND_MAP = {
  // Flags that decide what a marker BECOMES, so the import stops inventing lines:
  //   derived    — the quote computes this one itself (the recorder, from the camera count). The marker
  //                says "there is a rack here", not "add another recorder".
  //   infoOnly   — real scope, no charge and no labor. A $0 row in the customer's cost table is a
  //                placeholder, so it is recorded as a staff-side scope note instead.
  //   toastCore  — always rendered as its proper core block (device + waived $150 Line Drop) by
  //                toastBaselineItems; a bare count row used to REPLACE that block and lose the drop.
  //   slotKey    — belongs INSIDE a grouped system bar (a display bay, the amp bay), not beside it.
  cam:    { service: "camera", name: "Camera",               price: 70,  bundle: true, locate: true },
  nvr:    { service: "camera", name: "NVR (16-Channel)",     price: 300, derived: true },
  isp:    { service: "camera", name: "ISP",                  price: 0,   infoOnly: true },
  poe:    { service: "camera", name: "PoE Switch",           price: 140 },
  disp:   { service: "camera", name: "Display / Monitor",    price: 0,   slotKey: "displaySlot" },
  spk:    { service: "sound",  name: "Speaker",              price: 120, locate: true },
  amp:    { service: "sound",  name: "Amplifier (4-Zone)",   price: 350, slotKey: "ampSlot" },
  aux:    { service: "sound",  name: "Audio Input",          price: 0,   infoOnly: true },
  // Per the Toast Equipment Cable Guide: Pronto/Meraki and ISP are Toast-managed / customer-
  // provided (no cable charge); every other Toast device is hardwired and gets a Cat6 Drop
  // line ($150) plus its own numbered block, same as camera.
  pronto: { service: "toast",  name: "Pronto / Meraki",      price: 0, toastCore: true },
  tap:    { service: "toast",  name: "Access Point",         price: 140, locate: true, needsLine: true, mount: true },
  tpoe:   { service: "toast",  name: "24-Port Switch",   price: 140, locate: true, needsLine: true },
  pos:    { service: "toast",  name: "POS Terminal",         price: 0, locate: true, needsLine: true },
  kprint: { service: "toast",  name: "Kitchen Printer",      price: 0, locate: true, needsLine: true },
  kds:    { service: "toast",  name: "Kitchen Display (KDS)",price: 0, locate: true, needsLine: true, mount: true },
  ssk:    { service: "toast",  name: "Self-Service Kiosk",   price: 0, locate: true, needsLine: true },
  tisp:   { service: "toast",  name: "ISP Router",           price: 0, toastCore: true },
  door:   { service: "alarm",  name: "Door/Window Sensor",   price: 45,  locate: true },
  motion: { service: "alarm",  name: "Motion Sensor",        price: 65,  locate: true },
  glass:  { service: "alarm",  name: "Glass-Break Sensor",   price: 70,  locate: true },
  keypad: { service: "alarm",  name: "Keypad",               price: 110, locate: true },
  fire:   { service: "alarm",  name: "Smoke / CO Detector",  price: 85,  locate: true },
  aisp:   { service: "alarm",  name: "ISP",                  price: 0,   infoOnly: true },
};
// Misc-group markers are notes on the plan, not equipment: they never carry a price. They used to be
// dropped silently, so an outlet the surveyor flagged never reached the office at all. They now land in
// the service note as scope — the information survives without a $0 line in the customer's cost table.
const ANNOTATION_LABELS = {
  outlet:    ["outlet", "outlets"],
  hazard:    ["hazard", "hazards"],
  important: ["flagged note", "flagged notes"],
};

let _iid = 1;
export const newItemId = () => "li" + Date.now().toString(36) + (_iid++).toString(36) + Math.random().toString(36).slice(2, 6);

export function blankOption(i) {
  return { id: OPTION_LETTERS[i], name: OPTION_NAMES[i] || "Option " + OPTION_LETTERS[i], services: [], note: "", includeMockup: false, includeSurvey: false };
}
export function blankPayload() {
  return { options: [blankOption(0)], discount: { type: "", value: 0 }, pcp_credit: { type: "flat", value: 0 }, payment_plan: "50_50" };
}
// A blank proposal already scoped to the project's service line — so a new proposal opens ON the
// service the customer inquired about (Toast job → Toast POS tab), not an empty/camera default.
// Items stay empty (the builder / survey import fills them); this just pre-selects the right service.
export function blankPayloadForService(serviceKey) {
  const p = blankPayload();
  const key = PROPOSAL_SERVICES.some((s) => s.key === serviceKey) ? serviceKey : null;
  if (key) p.options[0].services = [{ key, label: serviceLabel(key), items: [], note: "" }];
  return p;
}

// Deposit / payment schedules the office picks as presets. `terms` prints on the proposal.
export const PAYMENT_PLANS = {
  "100":      { label: "100",          depositPct: 100, terms: "Paid in full before we begin." },
  "100_end":  { label: "100 at end",   depositPct: 0,   terms: "Paid in full upon completion." },
  "50_50":    { label: "50 / 50",      depositPct: 50, terms: "50% due before we begin · 50% upon completion." },
  "50_30_20": { label: "50 / 30 / 20", depositPct: 50, terms: "50% to begin · 30% at project midpoint · 20% upon completion (or Net 30)." },
  "custom":   { label: "Custom",       depositPct: null, terms: "" },
};

// Milestone breakdown for the preset plans — [pct, when] pairs used to render a compact schedule.
// A 100% plan is ONE milestone (not Deposit + 0% Final): "before we begin" (prepaid) or "upon completion" (postpaid).
const PLAN_MILESTONES = {
  "100":      [[100, "before we begin"]],
  "100_end":  [[100, "upon completion"]],
  "50_50":    [[50, "to begin"], [50, "upon completion"]],
  "50_30_20": [[50, "to begin"], [30, "at midpoint"], [20, "upon completion"]],
};

// Format a percentage for display — 2-decimal cap, trailing zeros stripped. Kills float garbage:
// 12.959999999999994 → "12.96", 50 → "50", 37.04 → "37.04". Never exposes raw floating-point.
export const fmtPct = (n) => String(Math.round((+n || 0) * 100) / 100);
const fmtDueShort = (iso) => {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return "";
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} '${String(m[1]).slice(2)}`;
};
// Structured custom-schedule rows for a compact, scannable display. Percentages are cleanly rounded,
// zero-value installments are dropped, and amounts derive from the CURRENT contract total (so the
// schedule reflects an approved addendum). Any rounding residual lands on the last shown installment
// so the shown percentages total exactly 100%.
// When a custom installment comes due. A row with no `when` is legacy (date-only), and is read as
// "date" so every stored plan keeps rendering exactly as it did. `begin` is what the deposit gate counts.
export const CUSTOM_WHEN = {
  begin:      { label: "Before we begin", short: "before we begin" },
  halfway:    { label: "Halfway through", short: "halfway through" },
  completion: { label: "Upon completion", short: "upon completion" },
  date:       { label: "Pick a date",     short: "" },
};
export const customWhenOf = (r) => (CUSTOM_WHEN[r?.when] ? r.when : "date");

// Spread `total` across `pcts` so the parts sum EXACTLY to it. Rounding each share on its own leaves a
// residual — 50/50 of $2,649.55 is $1,324.78 twice, a cent over — so the last non-zero share absorbs the
// difference. This is the only place installment money is turned into dollars.
export function splitAmounts(pcts, total) {
  const g = Math.max(0, +total || 0);
  if (!g) return pcts.map(() => null);
  const out = pcts.map((p) => r2(g * (+p || 0) / 100));
  const sum = r2(out.reduce((a, b) => a + b, 0));
  if (sum !== g) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i] != null) { out[i] = r2(out[i] + (g - sum)); break; }
    }
  }
  return out;
}

export function customPlanRows(rows, currentTotal = 0) {
  if (!Array.isArray(rows)) return [];
  const shown = rows
    .map((r) => ({ pct: r2(+r.pct || 0), due: r.due, when: customWhenOf(r) }))
    .filter((r) => r.pct > 0.005);              // omit 0% installments
  if (!shown.length) return [];
  const sum = r2(shown.reduce((s, r) => s + r.pct, 0));
  if (sum !== 100) shown[shown.length - 1].pct = r2(Math.max(0, shown[shown.length - 1].pct + (100 - sum)));  // residual → last row, total = 100
  const amounts = splitAmounts(shown.map((r) => r.pct), currentTotal);
  return shown.map((r, i) => ({
    pct: r.pct, pctLabel: `${fmtPct(r.pct)}%`,
    amount: amounts[i],
    when: r.when,
    // A dated row reads as its date; a milestone row reads as the milestone.
    due: r.due, dueLabel: r.when === "date" ? fmtDueShort(r.due) : CUSTOM_WHEN[r.when].short,
  }));
}
// One-line human-readable terms (fallback / PDF). Same clean formatting, zero-installments dropped.
export function customPlanTerms(rows, currentTotal = 0) {
  return customPlanRows(rows, currentTotal).map((r) => `${r.pctLabel}${r.dueLabel ? ` ${r.dueLabel}` : ""}`).join(" · ");
}
// Unified compact schedule for ANY plan → [{ pctLabel, amount, when }]. Preset plans use their
// milestone labels ("to begin"), custom uses formatted due dates. Amounts derive from the CURRENT
// contract total so an approved addendum is reflected. Zero installments never appear.
// Short date for the pay-in-full "by <date>" option. Accepts "YYYY-MM-DD" (or any Date-parseable string).
export function fmtPlanDate(d) {
  if (!d) return "";
  const dt = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? String(d) + "T00:00" : String(d));
  return isNaN(dt) ? "" : dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
export function planScheduleRows(plan, custRows, currentTotal = 0, fullDate = null) {
  if (plan === "custom") {
    return customPlanRows(custRows, currentTotal).map((r) => ({ pctLabel: r.pctLabel, amount: r.amount, when: r.dueLabel }));
  }
  const ms = PLAN_MILESTONES[plan];
  if (!ms) return [];
  // A pay-in-full plan (100 / 100_end) with a chosen date shows "by <date>" instead of before/upon.
  const byDate = (plan === "100" || plan === "100_end") && fullDate ? ("by " + fmtPlanDate(fullDate)) : null;
  const live = ms.filter(([p]) => p > 0);
  // splitAmounts, not a per-milestone round: 50/50 of $2,649.55 used to print $1,324.78 twice.
  const amounts = splitAmounts(live.map(([p]) => p), currentTotal);
  return live.map(([p, when], i) => ({ pctLabel: `${fmtPct(p)}%`, amount: amounts[i], when: byDate || when }));
}
// ---- ONE presentation of a payment schedule -------------------------------------------------------
// Every surface that shows the schedule reads it from here: the downloaded PDF, the customer's proposal
// and the staff workspace. The PDF and the customer view each used to carry their own copy of this
// mapping, and they had drifted in the worst possible direction — the PDF turned "to begin" into a hard
// CALENDAR DATE (sent_at + 0 days) and "at midpoint" into sent_at + 14 days, so the customer signed a
// document committing them to dates that appeared nowhere on the proposal they had approved, and the
// midpoint date was invented outright. (The customer view's copy was dead code: it computed the same
// labels and rendered none of them.)
//
// The rule now: a milestone states the TRIGGER the proposal actually agreed — "Before we begin", "At
// project midpoint", "Upon completion" — and shows a calendar date ONLY where the office set one (a
// pay-in-full date, or a dated row in a custom plan). Nothing is derived from the send date.
export function paymentTrigger(when) {
  const w = String(when || "").toLowerCase();
  if (w.startsWith("by ")) return String(when).slice(3);   // a date the office CHOSE — pass it through
  if (w.includes("before") || w.includes("begin")) return "Before we begin";
  if (w.includes("midpoint")) return "At project midpoint";
  if (w.includes("completion")) return "Upon completion";
  return String(when || "Before we begin");                 // a custom dated row reads as its own date
}
// The phase word a document gives a milestone. One milestone is just "Payment"; otherwise the last is
// Final, a midpoint is Progress, the first is the Deposit.
export function paymentPhaseLabel(when, i, n) {
  if (n === 1) return "Payment";
  const w = String(when || "").toLowerCase();
  if (w.includes("midpoint")) return "Progress";
  if (w.includes("completion") || i === n - 1) return "Final";
  if (i === 0) return "Deposit";
  return "Progress";
}
// planScheduleRows + the phase word + the stated trigger: the rows every surface renders.
export function paymentScheduleView(plan, customRows, currentTotal = 0, fullDate = null) {
  const rows = planScheduleRows(plan, customRows, currentTotal, fullDate);
  return rows.map((r, i) => ({ ...r, phase: paymentPhaseLabel(r.when, i, rows.length), trigger: paymentTrigger(r.when) }));
}

// Live milestone progress — allocate the confirmed PAID total across the plan's milestones IN ORDER
// (money fills the first milestone, then the next), and derive each one's state. Pure/presentational:
// it reuses the canonical paid total (never a second ledger) and the canonical schedule rows, so the
// payment plan can show WHAT PORTION of the obligation is satisfied. Status per milestone:
//   paid    — fully funded
//   partial — some money applied, not the full amount
//   due     — unpaid and its trigger is met (the deposit once SIGNED; a later milestone once installDone)
//   pending — the deposit, unpaid, BEFORE signature (money isn't contractually "due" until signed)
//   future  — unpaid and its trigger isn't met yet
// Money and lifecycle stay separate: an early-funded deposit reads "paid" here, but whether the project
// has advanced past Awaiting Deposit is the status resolver's call (signed), not this view's.
export function milestoneProgress(rows = [], paidTotal = 0, { signed = false, installDone = false } = {}) {
  let remaining = Math.max(0, +paidTotal || 0);
  let activeAssigned = false;   // the first not-fully-paid milestone is the "active" one (money goes in order)
  return (rows || []).map((r, i) => {
    const required = Math.max(0, +r.amount || 0);
    const applied = r2(Math.min(remaining, required));
    remaining = r2(remaining - applied);
    const rem = r2(Math.max(0, required - applied));
    const isBegin = i === 0 || /begin|deposit|to begin/i.test(r.when || "");
    let status;
    if (required > 0 && rem <= 0.005) {
      status = "paid";
    } else {
      const isActive = !activeAssigned;   // this is the first milestone that isn't fully funded
      activeAssigned = true;
      if (applied > 0.005) status = "partial";                 // the active, partially-funded milestone
      else if (!isActive) status = "future";                   // a later one — the earlier obligation comes first
      else if (isBegin) status = signed ? "due" : "pending";   // the deposit: due once signed, pending before
      else status = installDone ? "due" : "future";            // a completion milestone: due once installed
    }
    return { pctLabel: r.pctLabel, when: r.when, required, applied, remaining: rem, status };
  });
}
// THE canonical "deposit due up front" percentage — the single source of truth every stage must use for
// "deposit due" (Record-a-Payment, Approval, the customer summary, gates), so the app can never show two
// different deposits for one proposal. It is derived from the PAYMENT PLAN, never the legacy deposit_pct
// field (which can drift from the plan — e.g. a proposal switched to 100%-on-completion but still carrying
// deposit_pct:50). Up-front = milestones due "before we begin" / "to begin"; a pay-on-completion plan is 0;
// prepaid is 100; custom = its first installment %. Only with NO recognizable plan does it fall back to the
// stored deposit_pct, so legacy proposals without a plan are unchanged.
export function planDepositPct(payload, fallbackPct = 50) {
  const plan = payload && payload.payment_plan;
  const ms = plan && PLAN_MILESTONES[plan];
  if (ms) return r2(ms.filter(([, when]) => /begin/i.test(when)).reduce((s, [p]) => s + (+p || 0), 0));
  if (plan === "custom") {
    const raw = (payload.custom_plan && payload.custom_plan.rows) || [];
    const rows = customPlanRows(raw, 100);
    if (!rows.length) return 0;
    // Once installments carry a `when`, "due up front" is every row marked Before we begin — not just the
    // first one, which could now be a Halfway or Upon-completion payment. A plan whose rows carry NO
    // explicit `when` is legacy (date-only), where the first installment WAS the deposit: keep that
    // reading exactly, so no stored or signed proposal changes meaning.
    const tagged = raw.some((r) => CUSTOM_WHEN[r?.when]);
    if (!tagged) return r2(+rows[0].pct || 0);
    return r2(rows.filter((r) => r.when === "begin").reduce((s, r) => s + (+r.pct || 0), 0));
  }
  return r2(+fallbackPct || 0);
}
// Normalize a discount/pcp value ({type:'flat'|'pct', value} or a legacy plain number) to dollars.
function amountOf(v, base) {
  if (v && typeof v === "object") return v.type === "pct" ? base * (+v.value || 0) / 100 : Math.max(0, +v.value || 0);
  return Math.max(0, +v || 0);
}

// ---- The price-lock window ------------------------------------------------------------------------
// A sent, unsigned, unpaid proposal is honored for PRICE_LOCK_DAYS from the window start — the later of
// its sent date and any auto-reopen. This used to be computed inline in gateway-client.jsx and again in
// proposal-actions.js, which was fine while the only consumer was a hero banner. Stage 5 of
// docs/customer-flow-v2.md needs it on the SERVER too (item 2 prints the date in the email; item 3 fires
// a reminder two days before it and a notice when it passes), and three copies of a date the customer is
// held to would eventually disagree. One function, pure, injectable clock.
export const PRICE_LOCK_DAYS = 7;
const _tOf = (s) => { const t = s ? new Date(s).getTime() : NaN; return Number.isNaN(t) ? 0 : t; };
// `proposal` = the published row; `project` carries price_reopened_at / reopen_requested_at.
// `paid` = money received (any confirmed payment locks the price in, as does a signature).
export function priceLockWindow(proposal, project, { paid = 0, now = Date.now() } = {}) {
  const locked = !!proposal?.signed_name || (+paid || 0) > 0;
  const active = !locked && ["sent", "changes_requested", "accepted"].includes(proposal?.status);
  const start = Math.max(_tOf(proposal?.sent_at), _tOf(project?.price_reopened_at));
  const until = active && start ? start + PRICE_LOCK_DAYS * 864e5 : null;
  const expired = until != null && now > until;
  // A staff reopen is pending only when the customer asked AFTER the window started — an auto-reopen
  // inside the grace period moves price_reopened_at forward and so clears any earlier request.
  const reopenPending = (() => {
    const req = project?.reopen_requested_at;
    if (!req || locked) return false;
    return start <= _tOf(req);
  })();
  return {
    locked, active, start: start || null, until, expired,
    reopenPending,
    // What the customer is shown / emailed, and what the sweep acts on.
    validUntil: (active && !expired && !reopenPending && until) ? new Date(until).toISOString() : null,
    priceExpired: active && expired && !reopenPending,
    msLeft: until == null ? null : until - now,
    daysLeft: until == null ? null : Math.ceil((until - now) / 864e5),
  };
}

// ---- Survey import ---------------------------------------------------------
// Takes the parsed survey save (localStorage iottechs_sitesurvey_v2_<PID>) and returns
// service groups ready to merge into an option. Every individually-PLACED device
// (camera, speaker, access point, POS terminal, alarm sensor…) becomes its own named,
// numbered block (from its survey location name) — for cameras the labor bundle is
// indented sub-items; for everything else the single sub-item is the device itself:
//   Front Door Camera  $300          Front Door Access Point  $140
//     └ Camera, Cat6 Drop, …            └ Access Point $140
// Devices with no individual location (aggregated counts, e.g. PoE switches, printers)
// stay as flat count-based line items. Capitalize the first letter of each word,
// leaving the rest as-is so acronyms (NVR, Cat6, KDS, POS) and mixed-case survive.
export const titleCase = (s) => String(s || "").replace(/\b\w/g, (c) => c.toUpperCase());

// Format a signature/acceptance timestamp for display. Values are stored as localtime
// "YYYY-MM-DD HH:MM:SS" (SQLite datetime('now','localtime')), so format the parts directly —
// no timezone conversion. → "Jul 7, 2026 · 12:10 AM".
export function fmtSignStamp(s) {
  if (!s) return "";
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return String(s);
  const [, Y, Mo, D, H, Mi] = m;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  let h = parseInt(H, 10); const ap = h < 12 ? "AM" : "PM"; h = h % 12; if (h === 0) h = 12;
  // Signatures are stamped in Eastern time (the server is pinned to America/New_York) no matter where
  // the signer is — label it "ET" so it's unambiguous on the record.
  return `${months[parseInt(Mo, 10) - 1]} ${parseInt(D, 10)}, ${Y} · ${h}:${Mi} ${ap} ET`;
}
// Compact floor label — always the floor's position in the list ("FP1", "FP2", …),
// regardless of its actual survey name. Deliberately ignores any digit already in the
// name (e.g. a custom "Basement" next to a "Floor 2" would otherwise both resolve to "FP2").
function floorShort(index) {
  return `FP${index + 1}`;
}
// Floor plans with the count of importable devices on each (for the per-floor import picker).
export function surveyFloorSummary(survey) {
  return (survey?.floors || []).map((f, index) => ({
    index,
    name: floorShort(index),
    count: (f.markers || []).filter((m) => SURVEY_KIND_MAP[m.kind]).length,
  })).filter((f) => f.count > 0);
}

// A block's location name, avoiding a doubled suffix ("Access Point Access Point")
// when the survey pin was already named after the device itself.
function blockLabel(name, deviceLabel, fallbackNum) {
  if (!name) return `${deviceLabel} ${fallbackNum}`;
  return new RegExp(`\\b${deviceLabel}$`, "i").test(name.trim()) ? name : `${name} ${deviceLabel}`;
}

// "Back Door Camera" + floor "FP1" + io "O" -> "Back Door Camera — FP1 (O)". `io` is
// only passed for camera/Toast items (the owner's indoor/outdoor labeling convention).
function withLocSuffix(base, floor, io) {
  return [base, floor ? `— ${floor}` : null, io ? `(${io})` : null].filter(Boolean).join(" ");
}

// ISP, Pronto/Meraki, and the Network Switch are on every Toast job regardless of what's
// actually marked on the floor plan — per the owner, always present, in this fixed order.
// Skipped per-kind when the survey already placed a real one (so nothing doubles up).
const TOAST_BASELINE_KINDS = ["tisp", "pronto", "tpoe"];
// The network core — ISP Router, Pronto/Meraki, and the 24-Port Switch — each carries a $150 Line
// Drop, but every one is WAIVED by default: these sit in the network closet on short runs (per the
// Cable Guide, router/switch installs are typically waived within ~6 ft of the modem/rack). Waiving
// shows the customer the $150 value struck through while billing $0. Uncheck a drop in "Waive items"
// if a particular run is long enough to charge for.
const toastCoreBlock = (px, dn, device) => ({
  id: newItemId(), name: dn(device), qty: 1, price: 0, cost: 0, waived: true,
  sub: [{ id: newItemId(), name: dn("Line Drop"), baseName: "Line Drop", qty: 1, price: px("Line Drop", 150), cost: 0 }],
});
const TOAST_BASELINE_BUILDERS = {
  tisp:   (px, dn) => toastCoreBlock(px, dn, "ISP Router"),
  pronto: (px, dn) => toastCoreBlock(px, dn, "Pronto / Meraki"),
  tpoe:   (px, dn) => toastCoreBlock(px, dn, "24-Port Switch"),
};
export function toastBaselineItems(book, seenKinds = new Set()) {
  const px = (name, fallback) => priceOf(name, book) || (fallback ?? 0);
  const dn = (name) => displayNameOf(name, book);
  return TOAST_BASELINE_KINDS.filter((k) => !seenKinds.has(k)).map((k) => TOAST_BASELINE_BUILDERS[k](px, dn));
}

// `floorIndex` (optional): a single floor's index, an array of indices (the floor-plan
// checkbox picker), or omit/null for every floor. The FPn suffix always reflects each
// floor's true position in the survey, not its position within a picked subset.
export function surveyToImport(survey, floorIndex) {
  const book = loadPriceBook();
  const px = (name, fallback) => priceOf(name, book) || (fallback ?? 0);
  const dn = (name) => displayNameOf(name, book); // renamed catalog entries flow into new imports
  const all = survey?.floors || [];
  const pick = floorIndex == null ? all.map((f, i) => i) : (Array.isArray(floorIndex) ? floorIndex : [floorIndex]);
  const floors = pick.map((i) => (all[i] ? { f: all[i], i } : null)).filter(Boolean);
  const counts = {};   // kind -> qty (aggregated — no individual location)
  const cameras = [];  // one entry per camera marker (gets the labor bundle)
  const devices = [];  // one entry per other individually-placed marker (its own numbered block)
  const seenKinds = new Set();
  // Placed on the plan, never billed: Misc annotations and the infoOnly kinds. Kept as scope so nothing
  // the surveyor marked just disappears. Keyed by singular label -> { one, many, n }.
  const siteNotes = new Map();
  const addNote = (one, many, n = 1) => {
    const e = siteNotes.get(one) || { one, many, n: 0 };
    e.n += n; siteNotes.set(one, e);
  };
  floors.forEach(({ f, i: fi }) => {
    (f.markers || []).forEach((m) => {
      const map = SURVEY_KIND_MAP[m.kind];
      if (!map) {
        const ann = ANNOTATION_LABELS[m.kind];
        if (ann) addNote(ann[0], ann[1]);
        return;
      }
      seenKinds.add(m.kind);
      // Every marker carries its placement mode from the survey tool ('out'/'in') — shown
      // as an (O)/(I) suffix on camera and Toast line items (per the owner's convention).
      // cid = the survey camera's stable id (stamped on import, persisted in survey2). It rides
      // onto the camera line item as camera_id so "View Placement" can map a proposal camera back
      // to the exact placed camera — never by name (names change; the link must not break).
      const named = { name: m.name ? titleCase(m.name) : null, floor: floors.length > 1 ? floorShort(fi) : null, io: m.mode === "out" ? "O" : "I", cid: m.cid || null };
      if (map.bundle) { cameras.push(named); return; }
      if (map.locate) { devices.push({ ...named, kind: m.kind }); return; }
      counts[m.kind] = (counts[m.kind] || 0) + 1;
    });
  });

  const byService = {};
  const svcFor = (key) =>
    (byService[key] = byService[key] || { key, label: serviceLabel(key), items: [], note: "" });

  // Cameras: the location is a group header (price 0, total = sum of its lines); the
  // camera hardware itself + the labor bundle are line items under it. Prices from the book.
  cameras.forEach((cam, i) => {
    const svc = svcFor("camera");
    const base = blockLabel(cam.name, "Camera", i + 1);
    const label = withLocSuffix(base, cam.floor, cam.io);
    svc.items.push({
      id: newItemId(), name: label, qty: 1, price: 0, cost: 0, outdoor: cam.io === "O",
      camera_id: cam.cid || null,   // → project camera (getProjectCameras id); null for manually-added cameras
      sub: [
        { id: newItemId(), name: dn("Camera"), baseName: "Camera", qty: 1, price: px("Camera"), cost: 0 },
        ...CAMERA_BUNDLE.map((b) => ({ id: newItemId(), name: dn(b.name), baseName: b.name, qty: 1, price: px(b.name), cost: 0 })),
      ],
    });
  });
  // Exactly ONE recorder, sized to the camera count: ≤8 → 8-Ch, ≤16 → 16-Ch, else 32-Ch. Upgrading
  // is a swap, never a second NVR. An "nvr" marker is DERIVED-only (see the kind map): while there are
  // cameras to size the recorder from it adds no line of its own, so placing the rack on the plan can no
  // longer produce a second NVR. It used to: the marker carries no `locate`, so it fell through to the
  // aggregated-counts pass below — where the devices pass's dedup guard never saw it — and the job carried
  // BOTH the derived recorder and a hardcoded "NVR (16-Channel)" at $300: invisible in the builder (the
  // NVR group row renders only one) and printed twice in the PDF.
  if (cameras.length) {
    const nvr = cameras.length <= 8 ? "NVR (8-Channel)" : cameras.length <= 16 ? "NVR (16-Channel)" : "NVR (32-Channel)";
    svcFor("camera").items.push({ id: newItemId(), name: nvr, qty: 1, price: px(nvr), cost: 0 });
  }

  // Other individually-placed devices (speakers, access points, POS terminals, alarm
  // sensors…): one numbered block per unit, same pattern as cameras — header = location
  // name, single sub-item = the device at its catalog/price-book price.
  const perKindNum = {};
  devices.forEach((dev) => {
    const map = SURVEY_KIND_MAP[dev.kind];
    if (map.derived) return;   // the recorder is sized from the camera count above, never placed twice
    const svc = svcFor(map.service);
    perKindNum[dev.kind] = (perKindNum[dev.kind] || 0) + 1;
    const base = blockLabel(dev.name, dn(map.name), perKindNum[dev.kind]);
    // Indoor/outdoor suffix + red-outdoor-border are a Toast + camera convention only —
    // not shown for alarm/sound/access blocks even though they're also individually-placed.
    const isToastOrCam = map.service === "toast";
    const label = withLocSuffix(base, dev.floor, isToastOrCam ? dev.io : null);
    // Toast devices: the hardware is Toast/customer-provided, so the block bills LABOR only — the
    // block header names the device (location), sub-items are its Line Drop ($150 new run; toggle to
    // Existing $50 in the builder) plus a $50 Device Mounting for wall/ceiling items (AP, KDS). Every
    // other service keeps the device line, same block convention as the camera bundle.
    const sub = isToastOrCam ? [] : [{ id: newItemId(), name: dn(map.name), qty: 1, price: px(map.name, map.price), cost: 0 }];
    if (map.needsLine) sub.push({ id: newItemId(), name: dn("Line Drop"), qty: 1, price: px("Line Drop", 150), cost: 0 });
    if (map.mount) sub.push({ id: newItemId(), name: dn("Device Mounting"), qty: 1, price: px("Device Mounting", 50), cost: 0 });
    svc.items.push({
      id: newItemId(), name: label, qty: 1, price: 0, cost: 0, outdoor: isToastOrCam && dev.io === "O",
      sub,
    });
  });

  // Everything else: aggregated counts only (no individual location names available).
  Object.entries(counts).forEach(([kind, qty]) => {
    const map = SURVEY_KIND_MAP[kind];
    // The recorder is derived from the camera count above. A marker only falls through to its own line
    // when there are NO cameras to size one from — so a recorder-only plan still quotes a recorder, and a
    // plan with cameras can never end up with two. qty is pinned to 1: two rack pins is still one recorder.
    if (map.derived) {
      if (cameras.length) return;
      svcFor(map.service).items.push({ id: newItemId(), name: dn(map.name), qty: 1, price: px(map.name, map.price), cost: 0 });
      return;
    }
    // Toast's network core renders through toastBaselineItems below as a real block (the device plus its
    // waived $150 Line Drop). Placing it on the plan used to swap that block for a bare $0 row, so marking
    // the ISP on the floor plan made the quote WORSE than not marking it.
    if (map.toastCore) { seenKinds.delete(kind); return; }
    // Scope with no charge and no labor: a note the office can see, not a $0 placeholder row.
    if (map.infoOnly) {
      const nm = dn(map.name);
      addNote(nm, nm + (/s$/i.test(nm) ? "" : "s"), qty);
      return;
    }
    const svc = svcFor(map.service);
    // A display / an amplifier belongs IN its grouped system bar, in a slot. Placed as a plain row it sat
    // beside an empty "Displays" / "Amp" group showing a placeholder — two rows for one device. Money is
    // unchanged: a display bay starts on the catalog's "Customer Provided" ($0), which is what the old
    // invented "Display / Monitor" row priced at anyway, and the office picks the real option in the group.
    if (map.slotKey === "displaySlot") {
      for (let i = 1; i <= Math.min(qty, 4); i++) {
        svc.items.push({ id: newItemId(), name: dn("Customer Provided"), baseName: "Customer Provided", qty: 1,
          price: px("Customer Provided", 0), cost: 0, displaySlot: i, ...catalogStampFor("Customer Provided", "camera") });
      }
      return;
    }
    if (map.slotKey === "ampSlot") {
      svc.items.push({ id: newItemId(), name: dn(map.name), qty, price: px(map.name, map.price), cost: 0, ampSlot: 1 });
      return;
    }
    svc.items.push({ id: newItemId(), name: dn(map.name), qty, price: px(map.name, map.price), cost: 0 });
  });

  // Whenever Toast is part of this import, guarantee ISP / Pronto-Meraki / Network Switch
  // are present, ahead of whatever was actually placed — skipping any the survey already covers.
  if (byService.toast) {
    byService.toast.items = [...toastBaselineItems(book, seenKinds), ...byService.toast.items];
  }
  // One recorder per camera service, belt and braces: the derived line above is already the only one this
  // function emits, but the invariant is cheap and this is where imported items are assembled.
  if (byService.camera) {
    const cam = byService.camera;
    cam.items = ensureOneRecorder(cam.items);
    // A recorder is not a recording system. Adding Security Cameras BY HAND seeds a 4TB drive in bay 1 and
    // the NVR Setup labour (cameraBaselineItems); an import seeded neither — so a surveyed job quoted a
    // recorder with no disk in it, and nobody was paid to seat, format and commission it. The same two
    // lines, from the same builders, only when there IS a recorder and only when the import did not
    // already produce them. The capacity matches the manual baseline (4TB in bay 1) rather than guessing
    // from the camera count; the office changes it in the NVR group, which is capacity-gated by the
    // recorder's bays.
    if (recorderItem(cam) && !cam.items.some((it) => it.slot != null)) {
      cam.items.push({ id: newItemId(), name: "4TB Storage Drive", qty: 1, price: px("4TB Storage Drive"),
        cost: 0, slot: 1, ...catalogStampFor("4TB Storage Drive", "camera") });
    }
    cam.items = ensureNvrSetup(cam.items, book);   // exactly one, and none at all without a recorder
    // Stored in the canonical order too, not only presented in it — the recorder, drives and displays are
    // appended after the cameras above, which is how the document came to list the base of the system last.
    cam.items = orderServiceItems(cam);
  }

  const out = Object.values(byService);
  // Site notes ride on the FIRST service's note — staff-facing (svc.note is not printed on the customer's
  // proposal), which is exactly right for "marked on the plan, nothing to bill".
  if (siteNotes.size && out.length) {
    const line = "Noted on the plan: " + [...siteNotes.values()].map((e) => `${e.n} ${e.n === 1 ? e.one : e.many}`).join(" · ");
    out[0].note = out[0].note ? `${out[0].note}\n${line}` : line;
  }
  return out;
}

// ---- Totals ----------------------------------------------------------------
const r2 = (n) => Math.round((+n || 0) * 100) / 100;
const lineTotal = (it) => (+it.qty || 0) * (+it.price || 0);

// Presentation classification for a proposal line item. A number badge means "this is camera / speaker #N" — a
// countable ENDPOINT. Supporting hardware (NVR, amplifier, display, PoE switch, controller, panel) is
// INFRASTRUCTURE and gets an icon badge, not a number — so "8 cameras" reads as badges 1–8 with no
// counting-and-subtracting. Classified from canonical metadata (a camera install block carries sub-items;
// everything else by its baseName, falling back to the display name), never a row index. Pure.
export const INFRA_RE = /\b(nvr|dvr|recorder|poe|switch|amplifier|amp|controller|head[\s-]?end|hub|gateway|router|modem|bridge|rack|patch\s*panel|control\s*panel|monitor|display|screen|tv|storage|drive|hdd)\b/i;
export function lineRole(it) {
  if (it?.sub && it.sub.length) return "endpoint";           // a camera install block = a camera endpoint
  // A row that lives in a system BAY (a drive slot, a display bay, the amp bay) is infrastructure by
  // construction, whatever it is called. Without this, a display bay holding "Customer Provided" matches
  // no infrastructure keyword and takes the next ENDPOINT number — so the customer's list and the PDF
  // both read it as camera #5.
  if (it?.slot != null || it?.displaySlot != null || it?.ampSlot != null) return "infrastructure";
  const n = (it?.baseName && it.baseName !== "__custom__") ? it.baseName : (it?.name || "");
  return INFRA_RE.test(n) ? "infrastructure" : "endpoint";
}
// Which infrastructure glyph to show — by a leadRow key ("nvr"/"disp"/"amp") or an item's name.
export function infraKindOf(src) {
  const s = String(src || "").toLowerCase();
  if (/nvr|dvr|recorder|storage|drive|hdd/.test(s)) return "nvr";
  if (/amp/.test(s)) return "amp";
  if (/display|monitor|screen|tv|disp/.test(s)) return "display";
  if (/poe|switch|hub|gateway|router|modem|bridge|network/.test(s)) return "switch";
  if (/panel|controller/.test(s)) return "panel";
  return "generic";
}
// An item's full total includes its sub-items (a camera block = camera + drop + labor).
// A waived item is comped off the invoice — it still appears, but contributes $0. A waived SUB-item is
// comped the same way (itemTotal(x) is 0 when x.waived), so a single component can be waived off a block.
export const itemTotal = (it) => it.waived ? 0 : lineTotal(it) + (it.sub || []).reduce((s, x) => s + itemTotal(x), 0);
export const svcSubtotal = (svc) => (svc.items || []).reduce((s, it) => s + itemTotal(it), 0);

// ---- Canonical row order: the head end first -------------------------------------------------------
// The recording system IS the base of a camera quote — the recorder, its drives, the setup labour, the
// displays — and every surface should read it that way. The builder always did: its grouped NVR and
// Displays rows render ABOVE the item list. The customer's proposal and the PDF did not, because
// surveyToImport appends the recorder AFTER the camera locations and the displays after that, so the
// document put the base of the system at the BOTTOM, underneath every camera.
//
// Bands, in the order cameraBaselineItems builds them: recorder → drives by bay → NVR Setup → displays by
// bay → everything else. The sort is STABLE within a band, so staff drag still decides how the camera
// locations read and nothing else shifts. Camera numbering is untouched: every base row is infrastructure
// (lineRole), so it takes no endpoint number however high it sits.
export function baseRowBand(it) {
  if (isRecorderLine(it)) return 0;
  if (it?.slot != null) return 1;
  if (it?.nvrSetup) return 2;
  if (it?.displaySlot != null) return 3;
  return 4;
}
export function orderServiceItems(svc) {
  const items = svc?.items || [];
  if (svc?.key !== "camera") return items;
  const bayOf = (it, band) => (band === 1 ? +it.slot || 0 : band === 3 ? +it.displaySlot || 0 : 0);
  return items
    .map((it, i) => ({ it, i, b: baseRowBand(it) }))
    .sort((a, b) => (a.b - b.b) || (bayOf(a.it, a.b) - bayOf(b.it, b.b)) || (a.i - b.i))
    .map((x) => x.it);
}

// ---- What a CUSTOMER document shows ----------------------------------------------------------------
// A row with no name, no components and no money is not information — it is a leftover (two exist in the
// stored proposals; one of them was charging $50 with no description, which is why the amount is part of
// the test). It is never printed on a customer document: not the PDF, not the customer's proposal. Staff
// still see it in the builder so they can delete it, and lib/proposal-audit.js reports it. Dropping it
// cannot move a total, because it is only dropped when it is worth nothing.
export const isEmptyRow = (it) =>
  !String(it?.name || "").trim() && !(it?.sub || []).length && !(itemTotal({ ...it, waived: false }) > 0);
export const customerItems = (svc) => orderServiceItems(svc).filter((it) => !isEmptyRow(it));

// ---- Waiver causes (P3) -----------------------------------------------------
// A line can be comped for more than one INDEPENDENT reason, and removing one reason must never disturb
// another. Two causes exist today: "manual" (a staff ••• Waive) and "customer_provided_equipment" (the CPE
// condition — the customer is supplying this device). The AUTHORITATIVE effective flag stays `it.waived`
// (so itemTotal / PDF / fingerprint / diff are all unchanged); `it.waiverCauses` is the bookkeeping that
// records WHY, so a toggle recomputes `waived` without clobbering an unrelated cause. Hard invariants:
//   • a waive NEVER mutates the line's snapshot price (the value stays on the line, struck);
//   • un-waiving NEVER restores a price from the catalog — the original price was always preserved;
//   • CPE ⇒ waived is ONE-WAY: a manual waive, a $0 price, or any other condition NEVER implies CPE.
export const WAIVER_CAUSES = { MANUAL: "manual", CPE: "customer_provided_equipment" };
// The causes currently on a line. A legacy line carrying only the bare `waived:true` (no recorded causes)
// reads as a single "manual" cause, so old proposals behave identically and are never reinterpreted as CPE.
export function waiverCausesOf(it) {
  if (Array.isArray(it?.waiverCauses)) return it.waiverCauses.filter((c) => typeof c === "string");
  return it?.waived ? [WAIVER_CAUSES.MANUAL] : [];
}
export const isWaived = (it) => waiverCausesOf(it).length > 0;
export const hasWaiverCause = (it, cause) => waiverCausesOf(it).includes(cause);
// Pure patch that adds/removes ONE cause and re-syncs the effective `waived` flag — never touches price.
// Applying it to a line is the ONLY sanctioned way to change waiver state, so manual and CPE stay isolated.
export function withWaiverCause(it, cause, on) {
  const cur = waiverCausesOf(it);
  const next = on ? (cur.includes(cause) ? cur : [...cur, cause]) : cur.filter((c) => c !== cause);
  return { waiverCauses: next, waived: next.length > 0 };
}
export function optionTotals(opt, taxRate = 0, discount = { type: "flat", value: 0 }, depositPct = 50, pcpCredit = 0) {
  const sub = (opt.services || []).reduce((s, svc) => s + svcSubtotal(svc), 0);
  const disc = discount?.type === "pct" ? sub * (+discount.value || 0) / 100 : (+discount?.value || 0);
  const credit = amountOf(pcpCredit, sub);
  // Discount and PCP credit both reduce the taxable base (tax is charged on the net).
  const taxable = Math.max(0, sub - disc - credit);
  const tax = taxable * (+taxRate || 0) / 100;
  const grand = taxable + tax;
  return { sub: r2(sub), discount: r2(disc), pcpCredit: r2(credit), tax: r2(tax), grand: r2(grand), deposit: r2(grand * (+depositPct || 0) / 100) };
}

// ---- Collapsed-group scan summaries -----------------------------------------------------------
// A closed infrastructure group (NVR / Displays) should tell you what's inside without opening it:
// CLOSED = a human-readable scan line · OPEN = the exact child rows. Built ONLY from the canonical
// grouped child items — never inferred from the parent name, keyword, label or total — and falling
// back to "" when the children can't produce one. Presentation-derived; changes no data.
const _grpTokens = (toks) => { const order = [], cnt = {}; toks.filter(Boolean).forEach((t) => { if (!(t in cnt)) order.push(t); cnt[t] = (cnt[t] || 0) + 1; }); return { order, cnt }; };
// NVR: "16CH + 8TB + 4TB" (and "32CH + 2×8TB" when a capacity repeats). Channels from the recorder,
// capacity from each drive; a drive with no TB/GB keeps its de-suffixed name rather than vanishing.
export function nvrSummary(nvrItem, driveItems) {
  const chM = String(nvrItem?.name || "").match(/(\d+)\s*-?\s*Channel/i);
  const ch = chM ? `${chM[1]}CH` : null;
  const capOf = (nm) => { const m = String(nm || "").match(/(\d+)\s*(TB|GB)\b/i); return m ? `${m[1]}${m[2].toUpperCase()}` : (String(nm || "").replace(/\s*storage drive\s*/i, "").trim() || null); };
  const { order, cnt } = _grpTokens((driveItems || []).map((d) => capOf(d.name)));
  const drives = order.map((c) => (cnt[c] > 1 ? `${cnt[c]}×${c}` : c));
  return [ch, ...drives].filter(Boolean).join(" + ");
}
// Displays: "1 CX Provided + 1 Monitor + Mount" (counts when 2+ displays; a bare label for a single one).
const dispLabel = (d) => { const nm = String(d?.name || "").trim(); if (!nm || /customer provided|cx provided/i.test(nm)) return "CX Provided"; return nm; };
export function dispSummary(displayItems) {
  const list = displayItems || [];
  const { order, cnt } = _grpTokens(list.map(dispLabel));
  return order.map((l) => (list.length === 1 ? l : `${cnt[l]} ${l}`)).join(" + ");
}

// ---- Signature binding: content fingerprint of a proposal --------------------------------------
// A signature must bind to EXACTLY what was signed. We hash a "meaning" projection of the proposal —
// the customer-visible scope + money terms (option/service/item names, quantities, prices, waived
// flags, discount, PCP credit, tax %, deposit %) — and store it with the signature. If the signed
// row ever drifts, the recomputed hash no longer matches and the gate treats the signature as void.
// This mirrors the survey/mockup fingerprint (lib/tool-data.js) exactly.
// INTERNAL-ONLY fields (cost, techPrice) are deliberately EXCLUDED, so an internal pricing tweak can
// never invalidate a customer's signature — only a change to what the customer actually agreed to.
function _fpStable(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(_fpStable).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + _fpStable(v[k])).join(",") + "}";
}
function _fpHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) { h = ((h << 5) + h) ^ str.charCodeAt(i); h |= 0; }
  return (h >>> 0).toString(36);
}
// The two fingerprint primitives, exported so a SECOND document type (the work order) can bind its own
// signature with the same stable-key + hash rules instead of inventing a parallel hash. They are pure
// and carry no proposal meaning; everything proposal-specific stays in proposalFingerprint below.
export const stableKey = _fpStable;
export const stableHash = _fpHash;
const _fpItem = (it) => {
  const base = { n: it?.name || "", q: +it?.qty || 0, p: +it?.price || 0, w: !!it?.waived,
    s: (it?.sub || []).map((x) => {
      // A sub-item's waived flag and conditions are customer-visible meaning too (a waived component is
      // comped off the price; a sub condition drives a signed ack), so hash them — but ONLY when present,
      // so proposals without waived/tagged components hash exactly as before.
      const sb = { n: x?.name || "", q: +x?.qty || 0, p: +x?.price || 0 };
      const sc = lineConditions(x);
      const extra = { ...(x?.waived ? { w: true } : null), ...(sc.length ? { c: [...sc].sort() } : null) };
      return Object.keys(extra).length ? { ...sb, ...extra } : sb;
    }) };
  // Conditions are part of what the customer agreed to (they drive a signed acknowledgment), so a change
  // voids the signature. Added only when present, so items without conditions hash exactly as before.
  const c = lineConditions(it);
  return c.length ? { ...base, c: [...c].sort() } : base;
};
const _fpSvc = (s) => ({ n: s?.name || "", items: (s?.items || []).map(_fpItem) });
const _fpOpt = (o) => ({ n: o?.name || "", disc: o?.discount ?? null, pcp: o?.pcpCredit ?? 0, svc: (o?.services || []).map(_fpSvc) });
export function proposalFingerprint(payload, taxRate = 0, depositPct = 0) {
  let pl; try { pl = typeof payload === "string" ? JSON.parse(payload || "{}") : (payload || {}); } catch { pl = {}; }
  const meaning = { opts: (pl.options || []).map(_fpOpt), tax: +taxRate || 0, dep: +depositPct || 0, terms: pl.terms ?? pl.paymentPlan ?? null };
  return _fpHash(_fpStable(meaning));
}

// ---- Structured diff between a signed version and the current one (ledger P4) -----------------
// Compares the customer-visible MEANING (same fields the fingerprint hashes) — never rendered HTML.
// Items match by id, else by service + name. Output is what the customer reads before re-signing:
// per option Added / Changed / Removed, plus the money terms that moved.
function _diffItems(o) {
  const m = new Map();
  (o?.services || []).forEach((s) => (s.items || []).forEach((it) => {
    const key = it?.id || `${s?.name || ""}|${it?.name || ""}`;
    const subSum = (it?.sub || []).reduce((a, x) => a + (x?.waived ? 0 : (+x?.qty || 0) * (+x?.price || 0)), 0);
    m.set(key, { id: it?.id || null, name: it?.name || "", svc: s?.name || "", qty: +it?.qty || 0, price: +it?.price || 0, waived: !!it?.waived, subSum });
  }));
  return m;
}
export function proposalDiff(prev, cur) {
  const parse = (p) => { try { return typeof p === "string" ? JSON.parse(p || "{}") : (p || {}); } catch { return {}; } };
  const pp = parse(prev?.payload), cp = parse(cur?.payload);
  const ids = [...new Set([...(pp.options || []).map((o) => o.id), ...(cp.options || []).map((o) => o.id)])];
  const options = [];
  let any = false;
  for (const id of ids) {
    const po = (pp.options || []).find((o) => o.id === id), co = (cp.options || []).find((o) => o.id === id);
    if (!po || !co) { any = true; options.push({ id, name: (co || po)?.name || `Option ${id}`, optionAdded: !po, optionRemoved: !co, added: [], removed: [], changed: [] }); continue; }
    const a = _diffItems(po), b = _diffItems(co);
    const added = [], removed = [], changed = [];
    for (const [k, v] of b) if (!a.has(k)) added.push({ id: v.id, name: v.name, svc: v.svc, qty: v.qty, price: v.price });
    for (const [k, v] of a) if (!b.has(k)) removed.push({ id: v.id, name: v.name, svc: v.svc, qty: v.qty, price: v.price });
    for (const [k, v] of a) { const w = b.get(k); if (!w) continue;
      if (v.qty !== w.qty || v.price !== w.price || v.waived !== w.waived || v.subSum !== w.subSum)
        changed.push({ id: w.id, name: w.name, svc: w.svc, from: { qty: v.qty, price: v.price, waived: v.waived }, to: { qty: w.qty, price: w.price, waived: w.waived } }); }
    const discFrom = po.discount ?? null, discTo = co.discount ?? null;
    const disc = JSON.stringify(discFrom) !== JSON.stringify(discTo) ? { from: discFrom, to: discTo } : null;
    const pcp = (+po.pcpCredit || 0) !== (+co.pcpCredit || 0) ? { from: +po.pcpCredit || 0, to: +co.pcpCredit || 0 } : null;
    if (added.length || removed.length || changed.length || disc || pcp) any = true;
    const tf = optionTotals(po, prev?.tax_rate, pp.discount, prev?.deposit_pct, pp.pcp_credit).grand;
    const tt = optionTotals(co, cur?.tax_rate, cp.discount, cur?.deposit_pct, cp.pcp_credit).grand;
    options.push({ id, name: co.name || `Option ${id}`, added, removed, changed, discount: disc, pcp, total: { from: r2(tf), to: r2(tt) } });
  }
  const tax = (+prev?.tax_rate || 0) !== (+cur?.tax_rate || 0) ? { from: +prev?.tax_rate || 0, to: +cur?.tax_rate || 0 } : null;
  const deposit = (+prev?.deposit_pct || 0) !== (+cur?.deposit_pct || 0) ? { from: +prev?.deposit_pct || 0, to: +cur?.deposit_pct || 0 } : null;
  // Discount + PCP credit are PAYLOAD-level modifiers (pl.discount / pl.pcp_credit), not per-option, so
  // compare them here as document-level changes. They move the total, so they must register as a change
  // even when no line item changed. (They are intentionally NOT in proposalFingerprint, which binds the
  // signature — change-detection is broader than signature-drift.)
  const discount = JSON.stringify(pp.discount ?? null) !== JSON.stringify(cp.discount ?? null) ? { from: pp.discount ?? null, to: cp.discount ?? null } : null;
  const pcp = JSON.stringify(pp.pcp_credit ?? null) !== JSON.stringify(cp.pcp_credit ?? null) ? { from: pp.pcp_credit ?? null, to: cp.pcp_credit ?? null } : null;
  if (tax || deposit || discount || pcp) any = true;
  return { any, options, tax, deposit, discount, pcp };
}

// ---- Phase 2: canonical "unsent changes" state (PURE) -----------------------------------------
// Compares a staff WORKING draft against the PUBLISHED version it revises. This is the single source
// for the future "N unsent changes since Version X" footer state — it reuses proposalFingerprint (the
// dirty signal) and proposalDiff (the structured change list); it invents no second diff/version system.
// Read-only: it never mutates, signs, sends, or sources a PDF. "Unsent changes" exist ONLY when a
// working draft is a DISTINCT row from the published version AND its customer-facing meaning differs —
// so the very first (never-sent) draft and a draft edited back to match both report zero.
//
// Net $ delta across matched options (to − from). Null = "not safely derivable": no diff, or the option
// STRUCTURE changed (an option added/removed), where a single number would misrepresent the change.
function financialDeltaOf(diff) {
  const opts = diff?.options || [];
  if (opts.some((o) => o.optionAdded || o.optionRemoved)) return null;
  let delta = 0, sawTotal = false;
  for (const o of opts) { if (!o.total) continue; sawTotal = true; delta += (+o.total.to || 0) - (+o.total.from || 0); }
  return sawTotal ? r2(delta) : null;
}
export function proposalChangeState(published, working) {
  const publishedVersion = published?.version ?? null;
  const workingVersion = working?.version ?? null;
  const none = { hasUnsentChanges: false, publishedVersion, workingVersion, changeCount: 0, structuredChanges: null, financialDelta: null };
  // A separate working draft over a published version is the only shape that can carry "unsent changes".
  if (!published || !working || working.id === published.id) return none;
  // proposalDiff now captures everything customer-facing — items, options, tax, deposit AND the
  // payload-level discount/PCP (so anything that moves the total registers). The fingerprint is a
  // backstop; it covers item/tax/deposit/terms but NOT discount/PCP, so diff.any is the primary signal.
  const diff = proposalDiff(published, working);
  const fpPub  = proposalFingerprint(published.payload, published.tax_rate, published.deposit_pct);
  const fpWork = proposalFingerprint(working.payload,  working.tax_rate,  working.deposit_pct);
  if (!diff.any && fpPub === fpWork) return none;   // a draft exists, but nothing customer-facing changed
  // Meaningful change count: line add/remove/change + option add/remove + money edits (discount, PCP,
  // tax, deposit). An option's total MOVE is a consequence of those, so it is not counted again.
  let changeCount = 0;
  (diff.options || []).forEach((o) => {
    changeCount += (o.added?.length || 0) + (o.removed?.length || 0) + (o.changed?.length || 0);
    if (o.optionAdded || o.optionRemoved) changeCount += 1;
    if (o.discount) changeCount += 1;
    if (o.pcp) changeCount += 1;
  });
  if (diff.discount) changeCount += 1;
  if (diff.pcp) changeCount += 1;
  if (diff.tax) changeCount += 1;
  if (diff.deposit) changeCount += 1;
  if (changeCount === 0) changeCount = 1;   // a change exists (fingerprint/total) but wasn't itemized — show 1
  return { hasUnsentChanges: true, publishedVersion, workingVersion, changeCount, structuredChanges: diff, financialDelta: financialDeltaOf(diff) };
}

// ---- Addendum fingerprint (ledger P4): what the customer agreed to on a change order ------------
// Title, the customer-visible line items (name/qty/price), the discount and the tax rate. techPay is
// internal and excluded — a payout tweak never voids the customer's acceptance; a price/qty/tax change
// does, because each moves what the customer owes.
//
// The tax term is included ONLY when a rate is actually set. That is deliberate, not tidiness: an
// add-on with no tax must hash exactly as it did before tax existed, or every already-signed add-on
// would stop matching its stored signedFingerprint, drop out of getApprovedAddons and silently
// subtract itself from a live balance. Keys are sorted in _fpStable, so adding one changes nothing else.
export function addendumFingerprint(a) {
  const rate = +a?.taxRate || 0;
  // The PCP term follows the SAME rule as tax, and for the same reason: an add-on with no credit must hash
  // exactly as it did before add-ons could carry one, or every already-signed add-on would stop matching
  // its stored signedFingerprint and silently subtract itself from a live balance.
  const credit = addendumPcpAmount(a);
  const meaning = { t: a?.title || "", d: +a?.discount || 0, ...(rate ? { x: rate } : {}), ...(credit ? { c: credit } : {}),
    items: (a?.items || []).map((it) => ({ n: it?.name || "", q: +it?.qty || 0, p: +it?.price || 0 })) };
  return _fpHash(_fpStable(meaning));
}
// The add-on's OWN PCP credit in dollars, or 0 when it carries none. Like tax, it exists only when someone
// set it on THIS add-on — it is never inherited from the proposal, whose credit was already taken off the
// proposal total. `pcpCredit` takes the proposal's {type:'pct'|'flat', value} shape; a bare number is flat.
//
// A percentage applies to the SUBTOTAL, which is what optionTotals does (`amountOf(pcpCredit, sub)`) — not
// to the discounted net. The two have to agree exactly: optionTotals is what the change-order PDF prints
// and this is what the app charges, so a different base would put a different number on the document the
// customer signs. Caught by tests/addendum-source.test.mjs, which holds the two formulas together.
export function addendumPcpAmount(a) {
  const v = a?.pcpCredit;
  if (v == null || v === "") return 0;
  const sub = r2((a?.items || []).reduce((s, it) => s + (+it?.qty || 0) * (+it?.price || 0), 0));
  if (v && typeof v === "object") return r2(v.type === "pct" ? sub * (+v.value || 0) / 100 : Math.max(0, +v.value || 0));
  return r2(Math.max(0, +v || 0));
}
// THE add-on money formula (one definition: db.getApprovedAddons / getPendingAddons, the add-on card and the
// version snapshot all call it). Rounded to cents like every other money figure; a missing/non-numeric qty or
// price counts as 0; the total never goes below 0 (a discount larger than the subtotal floors at 0).
//
// Tax (B1) is the add-on's OWN rate — `taxRate`, which exists only when someone clicked it, exactly like
// the proposal's NJ/NY control. It is never inherited from the proposal: most proposals carry no tax at
// all, so inheriting would invent tax on add-ons nobody taxed, and would restate add-ons already signed.
// With no rate the arithmetic is the untaxed formula untouched. Tax is charged on the discounted net,
// mirroring optionTotals. PCP is NOT applied here: the credit is a proposal-level figure already
// subtracted from the proposal total, so applying it again on an add-on would credit it twice.
export function addendumTotals(a) {
  const sub = r2((a?.items || []).reduce((s, it) => s + (+it?.qty || 0) * (+it?.price || 0), 0));
  const discount = r2(+a?.discount || 0);
  const taxRate = +a?.taxRate || 0;
  // An add-on may now carry its OWN PCP credit (Stage 2). It is zero unless someone set it on this add-on,
  // so an add-on without one computes byte-for-byte as it always did. Taken off the net before tax, which
  // is how the proposal applies its own credit (optionTotals).
  const pcpCredit = addendumPcpAmount(a);
  const taxable = Math.max(0, r2(sub - discount - pcpCredit));
  const tax = r2(taxable * taxRate / 100);
  return { sub, discount, pcpCredit, taxRate, tax, total: r2(taxable + tax) };
}
// An approved addendum counts only while its content still matches what was signed.
export const addendumSignatureCurrent = (a) => a?.status === "approved" && (!a.signedFingerprint || a.signedFingerprint === addendumFingerprint(a));

// B13 — THE definition of "this add-on is in front of the customer, waiting on them". One predicate,
// so the money line (getPendingAddons), the required-actions banner and the project card's Sign CTA
// cannot disagree about whether an add-on is an outstanding ask.
//
// It is derived state, not a field. `requiredActionsFromState` used to read `a.shared`, which NOTHING
// has ever written — so the change_order branch could not fire at any point in the record's life, and
// B13's "0 projects are in that state" was an unreachable predicate rather than an empty set.
//
// Priced (the office has set a price) + pending (not yet approved) is exactly the set the customer
// already sees in the portal, and it is also where an approved add-on lands when it is edited
// afterwards (reconcileAddendumWrite drops it to pending + resignRequired), so re-signing is covered
// by the same rule. Voided and declined ones are not asks.
export const addendumAwaitingCustomer = (a) =>
  !!a && a.status === "pending" && !a.needsPricing && !a.voidedAt;

// ---- Canonical customer required-action resolver (PURE) ---------------------------------------
// Given already-authoritative state, return the outstanding customer actions for a project — the single
// answer to "whatever needs signing must get signed". The DB wrapper (db.resolveCustomerRequiredActions)
// gathers the state and calls this; the portal's action center / banner render from it. Order = priority:
// blocking signatures first (proposal, then change orders), then discretionary approvals (PCP). Each
// document type declares its own requirement (signature vs approval) — nothing is inferred from UI.
export function requiredActionsFromState(state = {}) {
  const out = [];
  const prop = state.proposal;
  // Proposal: a sent/actionable version whose CURRENT fingerprint isn't signed yet → signature required.
  if (prop && prop.actionable && !prop.signedCurrent) {
    out.push({ documentType: "proposal", title: "Proposal", action: "signature", status: "required", version: prop.version || 1, ref: prop.ref ?? null });
  }
  // Change orders / addendums shared with the customer, priced, and not yet signed-current.
  (state.addendums || []).forEach((a) => {
    if (a && a.shared && !a.needsPricing && !a.signedCurrent) {
      out.push({ documentType: "change_order", title: a.title || "Change Order", action: "signature", status: "required", ref: a.id ?? null });
    }
  });
  // PCP: a credit applies but the customer hasn't agreed → approval required (discretionary, lowest priority).
  if (state.pcp && state.pcp.applies && !state.pcp.agreed) {
    out.push({ documentType: "pcp", title: "Performance Credit", action: "approval", status: "required", ref: prop?.ref ?? null });
  }
  return out;
}

// ---- Canonical project financial summary (ONE source of truth) --------------------------------
// Every stage (Proposal, Approval/Deposit, Record-a-Payment, Closeout, invoices) must derive its
// money from THIS so a project can never show two different totals. An addendum is an AMENDMENT, so
// the base proposal total is preserved untouched; the CURRENT contract total = base + approved
// add-ons. The scheduled deposit stays anchored to the ORIGINAL base (a signed 50% deposit isn't
// retroactively rewritten by a later add-on); the add-on folds into the remaining/final balance.
//   baseGrand    — accepted-option grand from optionTotals(...).grand
//   addonsTotal  — getApprovedAddons(accessId).total (approved add-ons only; voided/pending excluded)
//   paid         — confirmed (non-pending) payments received
//   depositPct   — the plan's first-installment %
export function projectFinancials(baseGrand, addonsTotal = 0, paid = 0, depositPct = 50) {
  const base    = r2(Math.max(0, +baseGrand || 0));           // ORIGINAL proposal (history preserved)
  const addons  = r2(Math.max(0, +addonsTotal || 0));         // approved add-ons only
  const current = r2(base + addons);                          // CURRENT contract total
  const paidN   = r2(Math.max(0, +paid || 0));                // payments received
  const depositTarget = r2(base * (+depositPct || 0) / 100);  // deposit % of the ORIGINAL base
  return {
    base, addons, current,
    hasAddons: addons > 0.005,
    depositTarget,
    depositDue: r2(Math.max(0, depositTarget - paidN)),       // deposit still owed
    paid: paidN,
    balance: r2(Math.max(0, current - paidN)),                // CURRENT balance due (add-on inclusive)
    paidInFull: current > 0 ? (current - paidN) <= 0.01 : true,
  };
}
const itemCost = (it) => (+it.qty || 0) * (+it.cost || 0) + (it.sub || []).reduce((s, x) => s + (+x.qty || 0) * (+x.cost || 0), 0);
export const optionCost = (opt) =>
  r2((opt.services || []).reduce((s, svc) => s + (svc.items || []).reduce((a, it) => a + itemCost(it), 0), 0));

// ---- Tech work-order totals (parallel to the customer totals, but on techPrice) ----
// The technician's work order values every line at its `techPrice` (what the tech is paid
// for that line) instead of the customer `price`. Admin sets these at the install stage.
const techLine = (it) => (+it.qty || 0) * (+it.techPrice || 0);
export const techItemTotal = (it) => techLine(it) + (it.sub || []).reduce((s, x) => s + techLine(x), 0);
export const techSvcSubtotal = (svc) => (svc.items || []).reduce((s, it) => s + techItemTotal(it), 0);
export const techOptionTotal = (opt) => r2((opt.services || []).reduce((s, svc) => s + techSvcSubtotal(svc), 0));

// ---- Standard payout: map a catalog line to its default technician pay-per-unit --------------
// Uses the company rate book (getEffectiveRates → { cam_drop, cam_mgmt, ... }). The per-camera
// bundle maps step→key; a single "Cat6 Drop" line covers BOTH the drop and its cable management.
// Anything without a standard rate returns 0, so the office prices it by hand. This is what seeds
// the work order the moment a proposal is sent (admin can still override any line afterward).
export function defaultTechPayout(name, serviceKey, rates) {
  const R = rates || {};
  const n = String(name || "").toLowerCase().replace(/\s*·\s*slot\s*\d+$/i, "").replace(/\s*\(o\)\s*$/i, "").trim();
  const pos = serviceKey === "toast";
  const num = (v) => (+v || 0);
  if (/(cat6 drop|cable drop)/.test(n)) return num(pos ? R.pos_drop : R.cam_drop) + num(pos ? R.pos_mgmt : R.cam_mgmt);
  if (/termination/.test(n)) return num(pos ? R.pos_term : R.cam_term);
  if (/mounting/.test(n)) return num(R.cam_mount);
  if (/programming/.test(n)) return num(R.cam_program);
  if (/waterproof/.test(n)) return num(R.cam_waterproof);
  if (/\bnvr\b/.test(n)) return num(R.nvr_setup);
  if (/(storage drive|\bhdd\b)/.test(n)) return num(R.hdd_install);
  if (/monitor/.test(n)) return num(R.monitor_mount);
  if (pos && /install/.test(n)) return num(R.pos_install);
  return 0;
}
// Build a { itemId: techPrice } seed map for a whole proposal payload from the standard rates,
// only for lines that don't already carry a positive techPrice (never clobbers an admin override).
export function seedTechPricingMap(payload, rates) {
  const map = {};
  (payload?.options || []).forEach((o) => (o.services || []).forEach((s) => {
    const items = s.items || [];
    // P2: when the service has a dedicated NVR Setup labor line, the NVR HARDWARE line carries NO setup
    // payout (it's equipment — the labor is the NVR Setup line). Prevents double-counting. Legacy services
    // WITHOUT an NVR Setup line are unaffected (the NVR line still seeds the setup rate as before).
    const hasNvrSetup = items.some((x) => x?.nvrSetup || /nvr setup/i.test(x?.name || ""));
    const apply = (x) => {
      if (!x || !x.id || +x.techPrice > 0) return;     // already priced — leave it
      if (hasNvrSetup && /\bnvr\b/i.test(x.name || "") && !/nvr setup/i.test(x.name || "")) return;
      const d = defaultTechPayout(x.name, s.key, rates);
      if (d > 0) map[x.id] = d;
    };
    items.forEach((it) => { apply(it); (it.sub || []).forEach(apply); });
  }));
  return map;
}

// ---- Sanitize (server-side choke point — cost/margin never leave for non-staff) ----
const COST_ROLES = new Set(["admin", "manager"]);
const CUSTOMER_VISIBLE_STATUS = new Set(["sent", "changes_requested", "accepted", "declined"]);

// Technician work order: an internal labor/equipment doc. Every line is re-valued at its
// `techPrice` (defaults to 0 until admin fills it in); the customer `price`, internal `cost`,
// tax, and any customer discount are stripped entirely — a tech never sees what the customer pays.
function techWorkOrder(payload) {
  const toTech = ({ price, cost, techPrice, sub, ...it }) => ({
    ...it,
    techPrice: +techPrice || 0,
    ...(sub ? { sub: sub.map(({ price: p, cost: c, techPrice: tp, ...x }) => ({ ...x, techPrice: +tp || 0 })) } : {}),
  });
  return {
    options: (payload.options || []).map((o) => ({
      ...o,
      services: (o.services || []).map((s) => ({ ...s, items: (s.items || []).map(toTech) })),
    })),
    discount: { type: "flat", value: 0 },
  };
}

// The camera's location name lives ONCE in the survey (survey2, keyed by cid) — the single source of
// truth. This maps a proposal's camera line items → the name to DISPLAY, resolved from the survey
// roster by the stable camera_id (cid). Only camera_id-LINKED items resolve — never by position/guess,
// so a customer-facing line is never mislabeled. Returns Map(item.id → name); callers fall back to the
// item's own stored name when there's no override. `roster` = getProjectCameras.
// `byPosition` opts into a best-effort position match (Nth camera block ↔ Nth surveyed camera) for
// staff-only, editable surfaces where a wrong guess is visible and correctable — never for customers.
export function cameraNameOverrides(services, roster, { byPosition = false } = {}) {
  const list = Array.isArray(roster) ? roster : [];
  // Prefer the geometry-derived location name ("Dining 1"); fall back to the camera's identity name.
  const dispName = (c) => (c && c.locName && String(c.locName).trim()) || (c && c.name) || "";
  const byCid = new Map(list.filter((c) => c && c.id).map((c) => [c.id, dispName(c)]));
  const out = new Map();
  (services || []).forEach((s) => {
    if (s.key !== "camera") return;
    let pos = 0;
    (s.items || []).forEach((it) => {
      if (!((it.sub || []).length > 0)) return;         // camera blocks carry the labor sub-items; NVR/drive don't
      const linked = it.camera_id && byCid.has(it.camera_id) ? byCid.get(it.camera_id) : null;
      const byPos = byPosition && list[pos] ? dispName(list[pos]) : null;
      const nm = (linked || byPos || "").trim();
      if (nm) out.set(it.id, nm);
      pos++;
    });
  });
  return out;
}

export function sanitizeProposal(row, role) {
  if (!row) return null;
  // A corrupt / empty payload column must never throw here — this runs in the project page's server
  // render, so a throw 500s the whole page ("This page couldn't load"). Parse safely and normalize to the
  // shape every renderer already treats as "not ready yet": an object with an (array) options list.
  let payload;
  try { payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload; } catch { payload = null; }
  if (!payload || typeof payload !== "object") payload = { options: [] };
  else if (!Array.isArray(payload.options)) payload = { ...payload, options: [] };
  // Frozen snapshot of exactly what was signed (null until signed). Sanitized per role like `payload`,
  // and used by the PDF so a signed version downloads as the exact signed artifact, not a re-render.
  const signedPayloadRaw = row.signed_payload ? (() => { try { return typeof row.signed_payload === "string" ? JSON.parse(row.signed_payload) : row.signed_payload; } catch { return null; } })() : null;
  let customerFlags = {};
  try { customerFlags = row.customer_flags ? JSON.parse(row.customer_flags) : {}; } catch { customerFlags = {}; }
  const base = {
    id: row.id, version: row.version, status: row.status,
    tax_rate: row.tax_rate, deposit_pct: row.deposit_pct,
    selected_option: row.selected_option, selected_at: row.selected_at,
    sent_at: row.sent_at, sent_by_name: row.sent_by_name, created_by_name: row.created_by_name,
    change_note: row.change_note, updated_at: row.updated_at, customerFlags,
    signed_name: row.signed_name, signed_at: row.signed_at, signature_data: row.signature_data,
    pcp_status: row.pcp_status, pcp_agreed_at: row.pcp_agreed_at, pcp_agreement_no: row.pcp_agreement_no,
    pcp_grant_source: row.pcp_grant_source, pcp_approved_at: row.pcp_approved_at,
    tech_signed_name: row.tech_signed_name, tech_signed_at: row.tech_signed_at,
    wo_finalized_at: row.wo_finalized_at, wo_finalized_by: row.wo_finalized_by,
    accepted_options: (() => { try { return JSON.parse(row.accepted_options || "[]"); } catch { return []; } })(),
    declined_options: (() => { try { return JSON.parse(row.declined_options || "{}"); } catch { return {}; } })(),
    declined_reason: row.declined_reason,
    signed_fingerprint: row.signed_fingerprint || null,
    signed_doc_id: row.signed_doc_id || null, sign_status: row.sign_status || null,   // e-sign: the stored signed PDF (served by /api/proposal-doc/<id>, read-gated)
    admin_reviewed_at: row.admin_reviewed_at || null, admin_reviewed_by: row.admin_reviewed_by || null,   // internal review (staff-only; stripped for the customer below)
  };
  if (COST_ROLES.has(role)) return { ...base, payload, signedPayload: signedPayloadRaw };
  // Technician: the work order builds out as soon as the office SENDS the proposal to the customer
  // — the tech can see the full proposed scope and accept it, without waiting on the customer. Once
  // the customer accepts an option, the WO narrows to just the accepted option(s). Drafts (never
  // sent) stay hidden. Tech prices only; customer price/cost are never included.
  if (role === "tech") {
    const isSent = !!row.sent_at || (row.status && row.status !== "draft");
    if (!isSent) return { status: "draft", version: row.version };
    let accepted = [];
    try { accepted = JSON.parse(row.accepted_options || "[]"); } catch { accepted = []; }
    const wo = techWorkOrder(payload);
    const opts = wo.options || [];
    // Before acceptance nothing is selected yet → show the whole scope; after, filter to accepted.
    const options = accepted.length ? opts.filter((o) => accepted.includes(o.id)) : opts;
    return {
      id: row.id, version: row.version, status: row.status,
      selected_option: row.selected_option, accepted_options: accepted,
      sent_at: row.sent_at, updated_at: row.updated_at,
      tech_signed_name: row.tech_signed_name, tech_signed_at: row.tech_signed_at, tech_signature_data: row.tech_signature_data,
      wo_finalized_at: row.wo_finalized_at, wo_finalized_by: row.wo_finalized_by,
      workOrder: true, payload: { ...wo, options },
    };
  }
  // Strip internal money — wholesale cost AND tech payout — from every line + sub-line. Sales and
  // customer must never receive techPrice/techPay on the wire (no UI shows it, but exports/breakdowns would).
  const stripItem = ({ cost, techPrice, techPay, ...it }) =>
    (it.sub ? { ...it, sub: it.sub.map(({ cost: c, techPrice: tp, techPay: tpay, ...x }) => x) } : it);
  const stripCost = (p) => ({
    ...p,
    options: (p.options || []).map((o) => ({
      ...o,
      services: (o.services || []).map((s) => ({
        ...s,
        items: (s.items || []).map(stripItem),
      })),
    })),
  });
  if (role === "sales") return { ...base, payload: stripCost(payload), signedPayload: signedPayloadRaw ? stripCost(signedPayloadRaw) : null };
  // Vendor sees ONLY shipment tracking + the job-site address (roles.js) — never the proposal. Without this
  // branch a vendor falls through to the customer/retail path below and would receive the full retail proposal.
  if (role === "vendor") return null;
  // customer / everyone else: drafts are invisible beyond their existence
  if (!CUSTOMER_VISIBLE_STATUS.has(row.status)) return { status: "draft", version: row.version };
  // Internal admin-review status is staff-only — never surface it to the customer.
  const { admin_reviewed_at: _arAt, admin_reviewed_by: _arBy, ...custBase } = base;
  return { ...custBase, payload: stripCost(payload), signedPayload: signedPayloadRaw ? stripCost(signedPayloadRaw) : null };
}

// ---- Validation (system boundary for writes) --------------------------------
export function validatePayload(payload) {
  if (!payload || !Array.isArray(payload.options)) return "Malformed proposal.";
  if (payload.options.length < 1 || payload.options.length > 3) return "Proposals need 1–3 options.";
  const seen = new Set();
  for (const o of payload.options) {
    if (!OPTION_LETTERS.includes(o.id) || seen.has(o.id)) return "Bad option id.";
    seen.add(o.id);
    if (String(o.name || "").length > 60) return "Option name too long.";
    for (const s of o.services || []) {
      if (String(s.label || "").length > 80) return "Service label too long.";
      for (const it of s.items || []) {
        const rows = [it, ...(it.sub || [])];
        if ((it.sub || []).length > 20) return "Too many sub-items.";
        if (it.conditions != null && (!Array.isArray(it.conditions) || it.conditions.length > 8 || it.conditions.some((k) => typeof k !== "string" || k.length > 40))) return "Bad conditions.";
        for (const x of rows) {
          if (String(x.name || "").length > 120) return "Item name too long.";
          if (x.desc != null && String(x.desc).length > 600) return "Description too long.";   // optional customer-facing blurb, separate from the product name
          if (!(+x.qty >= 0 && +x.qty <= 9999)) return "Bad quantity.";
          if (!(+x.price >= -1000000 && +x.price <= 1000000)) return "Bad price.";   // negative price allowed → a line item can be a customer CREDIT (e.g. "Wiring Credit" −$150)
          if (x.cost != null && !(+x.cost >= 0 && +x.cost <= 1000000)) return "Bad cost.";
          if (x.techPrice != null && !(+x.techPrice >= 0 && +x.techPrice <= 1000000)) return "Bad tech price.";
          if (x.waiverCauses != null && (!Array.isArray(x.waiverCauses) || x.waiverCauses.length > 4 || x.waiverCauses.some((c) => typeof c !== "string" || c.length > 40))) return "Bad waiver causes.";
        }
      }
    }
  }
  const d = payload.discount;
  // A cleared discount (empty/absent type) means "no discount" — valid. Only a non-empty type must be well-formed.
  if (d && d.type && !(["flat", "pct"].includes(d.type) && +d.value >= 0)) return "Bad discount.";
  const pc = payload.pcp_credit;
  if (pc != null) {
    const pv = (pc && typeof pc === "object") ? pc.value : pc;
    if (!(+pv >= 0 && +pv <= 1000000)) return "Bad PCP credit.";
  }
  if (payload.payment_plan && !["100", "100_end", "50_50", "50_30_20", "custom"].includes(payload.payment_plan)) return "Bad payment plan.";
  return null;
}
