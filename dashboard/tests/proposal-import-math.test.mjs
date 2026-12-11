// THE ROWS YOU CAN SEE ADD UP TO WHAT THE CUSTOMER IS CHARGED.
//
// Found on a live job (Food Street): the PDF listed TWO "NVR (16-Channel)" lines and charged $300 twice,
// while the builder showed one recorder. Three separate faults, all in the survey → proposal import and
// the builder's grouped rows:
//
//   1. The recorder was quoted twice. surveyToImport derives ONE recorder from the camera count, and the
//      `nvr` marker was meant to be skipped — but the guard sat in the devices pass, and `nvr` carries no
//      `locate`, so the marker fell through to the aggregated-counts pass instead and pushed a hardcoded
//      "NVR (16-Channel)" at $300 on top. Two rack pins made it qty 2 → $600.
//   2. The builder could HIDE money it never rendered. `inSysbar` filtered every line whose name began
//      with "NVR" out of the flat list, but the NVR group row rendered only the first. The duplicate was
//      in the subtotal and in the PDF with no row anywhere on screen. Same for drives with no recorder
//      picked yet and displays on a service with no recorder.
//   3. $0 placeholder rows. An "ISP"/"Audio Input" marker became a $0 line in the customer's cost table,
//      an invented "Display / Monitor" row sat beside an empty Displays group, a Toast ISP marker REPLACED
//      the proper core block (device + waived $150 Line Drop) with a bare $0 row, and Misc annotations
//      (outlet / hazard / important) were dropped entirely so an outlet never reached the office at all.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  surveyToImport, svcSubtotal, itemTotal, isRecorderLine, recorderItem, serviceRowPartition,
  ensureOneRecorder, ensureNvrSetup, cameraBaselineItems, lineRole,
} from "../lib/proposal.js";

const marker = (kind, extra = {}) => ({ kind, name: null, mode: "in", ...extra });
const plan = (...markers) => ({ floors: [{ markers }] });
const cams = (n) => Array.from({ length: n }, (_, i) => marker("cam", { name: `Cam ${i + 1}` }));
const camSvc = (groups) => groups.find((g) => g.key === "camera");
const recorders = (svc) => (svc.items || []).filter(isRecorderLine);

// ---- 1. exactly one recorder, whatever the plan says ------------------------------------------------

test("an NVR marker beside cameras never adds a second recorder (the Food Street charge)", () => {
  const svc = camSvc(surveyToImport(plan(...cams(4), marker("nvr", { name: "Office Rack" }))));
  assert.equal(recorders(svc).length, 1, "one recorder, not the derived one PLUS the marker's");
  assert.equal(recorders(svc)[0].name, "NVR (8-Channel)", "sized to 4 cameras, not hardcoded 16-Channel");
  // 4 camera blocks at $300 + the $150 recorder + its $180 drive + $100 NVR Setup. The $300 line that
  // used to sit on top of this is what the customer was charged twice over.
  assert.equal(svcSubtotal(svc), 4 * 300 + 150 + 180 + 100);
  assert.ok(!(svc.items || []).some((it) => it.name === "NVR (16-Channel)"));
});

test("two rack pins is still one recorder, never qty 2", () => {
  const svc = camSvc(surveyToImport(plan(...cams(2), marker("nvr"), marker("nvr"))));
  const recs = recorders(svc);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].qty, 1, "qty 2 on a recorder line was $600 of NVR for one box");
});

test("the recorder is sized to the camera count at every boundary", () => {
  for (const [n, name] of [[1, "NVR (8-Channel)"], [8, "NVR (8-Channel)"], [9, "NVR (16-Channel)"],
                           [16, "NVR (16-Channel)"], [17, "NVR (32-Channel)"]]) {
    const svc = camSvc(surveyToImport(plan(...cams(n), marker("nvr"))));
    assert.equal(recorders(svc)[0].name, name, `${n} cameras`);
  }
});

test("a recorder-only plan still quotes a recorder — the marker is the fallback, not a duplicate", () => {
  const svc = camSvc(surveyToImport(plan(marker("nvr"))));
  assert.equal(recorders(svc).length, 1, "nothing to size one from, so the marker's own line stands");
  assert.equal(recorders(svc)[0].qty, 1);
});

test("ensureOneRecorder keeps the recorder that can actually hold the cameras", () => {
  const items = [
    { id: "a", name: "NVR (8-Channel)", qty: 1, price: 150 },
    { id: "b", name: "4TB Storage Drive", qty: 1, price: 120, slot: 1 },
    { id: "c", name: "NVR (16-Channel)", qty: 1, price: 300 },
  ];
  const kept = ensureOneRecorder(items);
  assert.deepEqual(kept.map((it) => it.id), ["b", "c"], "the 16-channel survives, the 8 is dropped");
  // Idempotent, and the array is handed straight back when there is nothing to merge.
  assert.equal(ensureOneRecorder(kept), kept, "same ref when already correct");
  const single = items.slice(0, 2);
  assert.equal(ensureOneRecorder(single), single, "one recorder: untouched, same ref");
  assert.equal(ensureOneRecorder([]).length, 0);
});

test("the NVR SETUP labor line is never mistaken for the recorder", () => {
  // Both start with "NVR". The builder's old predicate (/^NVR/ on the name) took whichever came first,
  // so a service whose setup line sorted above the hardware read its channel count as 0.
  const setup = { id: "s", name: "NVR Setup", qty: 1, price: 85, nvrSetup: true };
  const hw = { id: "h", name: "NVR (16-Channel)", qty: 1, price: 300 };
  assert.equal(isRecorderLine(setup), false);
  assert.equal(isRecorderLine(hw), true);
  assert.equal(recorderItem({ key: "camera", items: [setup, hw] }).id, "h");
  // ensureOneRecorder must not treat two setup lines as two recorders.
  assert.equal(ensureOneRecorder([setup, { ...setup, id: "s2" }]).length, 2);
  // A package header that happens to be named after an NVR is not the recorder either.
  assert.equal(isRecorderLine({ name: "NVR Rack Build", sub: [{ name: "Labor", qty: 1, price: 50 }] }), false);
});

// ---- 2. the partition: nothing is hidden without being rendered --------------------------------------

// The group rows render exactly `grouped`; the flat list renders exactly `visible`. If the two sets are a
// true partition, the rows on screen always total svcSubtotal — there is no third place for money to sit.
const assertPartition = (svc) => {
  const { grouped, visible } = serviceRowPartition(svc);
  const items = svc.items || [];
  assert.equal(grouped.size + visible.length, items.length, "every row is in exactly one set");
  visible.forEach((it) => assert.ok(!grouped.has(it), "no row is in both"));
  items.forEach((it) => assert.ok(grouped.has(it) || visible.includes(it), "no row is in neither"));
  const shown = [...grouped].reduce((s, it) => s + itemTotal(it), 0) + visible.reduce((s, it) => s + itemTotal(it), 0);
  assert.equal(shown, svcSubtotal(svc), "the rows on screen total the service subtotal");
};

test("a duplicate recorder can no longer be hidden: it stays in the flat list", () => {
  // A payload that already carries two (an older proposal, or a hand-edited one) must still SHOW both.
  const svc = { key: "camera", items: [
    { id: "n1", name: "NVR (8-Channel)", qty: 1, price: 150 },
    { id: "n2", name: "NVR (16-Channel)", qty: 1, price: 300 },
    { id: "d1", name: "4TB Storage Drive", qty: 1, price: 120, slot: 1 },
  ] };
  const { grouped, visible } = serviceRowPartition(svc);
  assert.equal(grouped.size, 2, "the group owns the FIRST recorder and the drive");
  assert.deepEqual(visible.map((it) => it.id), ["n2"], "the extra recorder is a visible row, not a ghost");
  assertPartition(svc);
});

test("drives and displays belong to the group even with no recorder picked", () => {
  const svc = { key: "camera", items: [
    { id: "d1", name: "8TB Storage Drive", qty: 1, price: 220, slot: 1 },
    { id: "p1", name: "Monitor + Mount", qty: 1, price: 200, displaySlot: 1 },
  ] };
  assert.equal(recorderItem(svc), null);
  assert.equal(serviceRowPartition(svc).grouped.size, 2, "both are group rows the group must render");
  assertPartition(svc);
});

test("the sound group owns the amp and its rack add-on, nothing else", () => {
  const svc = { key: "sound", items: [
    { id: "a", name: "Amplifier (4-Zone)", qty: 1, price: 350, ampSlot: 1 },
    { id: "r", name: "Rack & Mount", qty: 1, price: 150, ampSlot: 2 },
    { id: "s", name: "Ceiling Speaker", qty: 6, price: 120 },
  ] };
  assert.equal(serviceRowPartition(svc).grouped.size, 2);
  assertPartition(svc);
});

test("the partition holds across every service a survey can produce", () => {
  const groups = surveyToImport(plan(
    ...cams(10), marker("nvr"), marker("poe"), marker("disp"),
    marker("spk"), marker("spk"), marker("amp"),
    marker("door"), marker("motion"),
    marker("tap", { name: "Bar AP" }), marker("pos"), marker("tisp"),
  ));
  assert.ok(groups.length >= 4);
  groups.forEach(assertPartition);
});

test("the builder reads the partition from lib — it keeps no second copy of the rule", () => {
  const editor = readFileSync(new URL("../app/project/[accessId]/proposal-items-editor.jsx", import.meta.url), "utf8");
  assert.match(editor, /const groupedRows = customer \? new Set\(\) : serviceRowPartition\(svc\)\.grouped;/);
  assert.match(editor, /const inSysbar = \(it\) => groupedRows\.has\(it\);/);
  // The customer's proposal ITEMISES, like the PDF: no group rows, so every row is a flat row and the
  // document and the screen read the same list. The grouping is an editing affordance for staff.
  assert.match(editor, /const camMode = svc\.key === "camera" && !customer;/);
  assert.match(editor, /const soundMode = svc\.key === "sound" && !customer;/);
  assert.match(editor, /const nvrItem = recorderItem\(svc\);/);
  assert.ok(!/\/\^NVR\/\.test\(it\.name/.test(editor), "the local name-prefix predicate is gone");
  // The group must render every drive it owns, and displays must not be gated on the recorder.
  assert.match(editor, /const driveChildren = driveItems\.map/);
  assert.match(editor, /if \(nvrItem \|\| displayItems\.length\) leadRows\.push\(\{ key: "disp"/);
});

test("a row in a system bay never takes a camera's number", () => {
  // Endpoint numbers mean "this is camera #N". A display bay holding "Customer Provided" matches no
  // infrastructure keyword, so it used to take the next number — in the PDF and on screen alike — and
  // every camera after it read one too high.
  assert.equal(lineRole({ name: "Customer Provided", baseName: "Customer Provided", displaySlot: 2 }), "infrastructure");
  assert.equal(lineRole({ name: "4TB Storage Drive", slot: 1 }), "infrastructure");
  assert.equal(lineRole({ name: "Rack & Mount", ampSlot: 2 }), "infrastructure");
  assert.equal(lineRole({ name: "NVR (16-Channel)" }), "infrastructure");
  // A camera block is still an endpoint, and so is a plain speaker.
  assert.equal(lineRole({ name: "Front Door Camera", sub: [{ name: "Camera" }] }), "endpoint");
  assert.equal(lineRole({ name: "Ceiling Speaker" }), "endpoint");
  // Imported cameras number 1..N with the recorder and the display bay skipped.
  const svc = camSvc(surveyToImport(plan(...cams(3), marker("nvr"), marker("disp"))));
  const nums = (svc.items || []).filter((it) => lineRole(it) === "endpoint");
  assert.equal(nums.length, 3, "three cameras, and nothing else numbered");
});

test("a manual import on top of the service baseline leaves one recorder", () => {
  const builder = readFileSync(new URL("../app/project/[accessId]/proposal-builder.jsx", import.meta.url), "utf8");
  assert.match(builder, /ensureOneRecorder\(\[\.\.\.ex\.items, \.\.\.fresh\]\)/,
    "name-dedup alone let 8-Channel + 16-Channel both through");
  // The real pairing: the baseline's 8-Channel plus a 10-camera import's derived 16-Channel.
  const base = cameraBaselineItems();
  const fresh = (camSvc(surveyToImport(plan(...cams(10)))).items || []);
  const merged = ensureOneRecorder([...base, ...fresh.filter((it) => !base.some((b) => b.name === it.name))]);
  const recs = merged.filter(isRecorderLine);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, "NVR (16-Channel)", "the one that holds 10 cameras");
  // And the setup line still survives the merge rules it has always had.
  assert.equal(ensureNvrSetup(merged).filter((it) => it.nvrSetup).length, 1);
});

// ---- 3. no placeholder rows; nothing placed just disappears ------------------------------------------

test("a $0 info-only marker is scope on the service note, not a row in the cost table", () => {
  const groups = surveyToImport(plan(...cams(2), marker("isp"), marker("aux"), marker("spk")));
  const all = groups.flatMap((g) => g.items || []);
  assert.ok(!all.some((it) => /^ISP$/i.test(it.name)), "no $0 ISP row");
  assert.ok(!all.some((it) => /audio input/i.test(it.name)), "no $0 Audio Input row");
  const notes = groups.map((g) => g.note || "").join("\n");
  assert.match(notes, /Noted on the plan:/);
  assert.match(notes, /1 ISP/);
  assert.match(notes, /1 Audio Input/);
});

test("an outlet marked on the plan reaches the office instead of vanishing", () => {
  const groups = surveyToImport(plan(
    ...cams(2), marker("outlet"), marker("outlet"), marker("hazard"), marker("important"),
  ));
  const all = groups.flatMap((g) => g.items || []);
  // Annotations are never equipment: no line, no price, no change to the total (2 cameras + the
  // recorder, its drive and the setup labour).
  assert.equal(svcSubtotal(camSvc(groups)), 2 * 300 + 150 + 180 + 100);
  assert.ok(!all.some((it) => /outlet|hazard|important/i.test(it.name)));
  const note = groups[0].note || "";
  assert.match(note, /2 outlets/);
  assert.match(note, /1 hazard/);
  assert.match(note, /1 flagged note/);
});

test("a display marker fills a display BAY instead of a floating invented row", () => {
  const svc = camSvc(surveyToImport(plan(...cams(2), marker("disp"), marker("disp"))));
  const bays = (svc.items || []).filter((it) => it.displaySlot != null);
  assert.deepEqual(bays.map((it) => it.displaySlot), [1, 2], "one bay each, numbered");
  assert.ok(bays.every((it) => it.name === "Customer Provided" && itemTotal(it) === 0),
    "money unchanged: the invented 'Display / Monitor' row was $0 too");
  assert.ok(!(svc.items || []).some((it) => /display \/ monitor/i.test(it.name)), "the invented name is gone");
  // Four bays is the cap the Displays group renders.
  const many = camSvc(surveyToImport(plan(...cams(2), ...Array.from({ length: 6 }, () => marker("disp")))));
  assert.equal((many.items || []).filter((it) => it.displaySlot != null).length, 4);
  assertPartition(many);
});

test("an amp marker fills the amp bay, so the Amp group is never an empty placeholder", () => {
  const svc = surveyToImport(plan(marker("spk"), marker("amp"))).find((g) => g.key === "sound");
  const amp = (svc.items || []).find((it) => /amplifier/i.test(it.name));
  assert.equal(amp.ampSlot, 1, "in the bay the group renders");
  assert.equal(itemTotal(amp), 350, "price unchanged");
  assertPartition(svc);
});

test("marking Toast's network core on the plan keeps its block — it no longer downgrades to a $0 row", () => {
  const withMarkers = surveyToImport(plan(marker("tisp"), marker("pronto"), marker("pos"))).find((g) => g.key === "toast");
  const bare = surveyToImport(plan(marker("pos"))).find((g) => g.key === "toast");
  for (const label of [/isp router/i, /pronto/i]) {
    const marked = (withMarkers.items || []).find((it) => label.test(it.name));
    const unmarked = (bare.items || []).find((it) => label.test(it.name));
    assert.ok(marked, `${label} present when marked`);
    assert.equal(marked.sub?.length, 1, "carries its Line Drop, like the unmarked baseline");
    assert.equal(marked.waived, true, "and is waived, so it bills $0 while showing the value");
    assert.equal(itemTotal(marked), itemTotal(unmarked), "marking it on the plan changes nothing");
  }
  // Exactly one of each — the baseline must not stack on top of a marker.
  assert.equal((withMarkers.items || []).filter((it) => /isp router/i.test(it.name)).length, 1);
  assert.equal((withMarkers.items || []).filter((it) => /pronto/i.test(it.name)).length, 1);
});

test("the import never emits a $0 equipment row with nothing under it", () => {
  // A row with no price and no components is a placeholder: it tells the customer nothing and the
  // technician nothing. Blocks that bill labour ($150 Line Drop) are real and must survive.
  const groups = surveyToImport(plan(
    ...cams(3), marker("nvr"), marker("isp"), marker("poe"), marker("disp"),
    marker("spk"), marker("amp"), marker("aux"),
    marker("aisp"), marker("door"),
    marker("pos"), marker("kprint"), marker("ssk"), marker("tisp"), marker("pronto"), marker("tpoe"),
  ));
  groups.flatMap((g) => g.items || []).forEach((it) => {
    if (it.displaySlot != null) return;                     // a display BAY is a real slot in a group
    const bare = !(it.sub || []).length;
    if (bare) assert.ok(+it.price > 0, `placeholder row: ${it.name} at $${it.price}`);
  });
});

// ---- a recorder is not a recording system -----------------------------------------------------------
// Adding Security Cameras BY HAND seeds a 4TB drive in bay 1 and the NVR Setup labour
// (cameraBaselineItems). An import seeded neither, so a surveyed job quoted a recorder with no disk in it
// and nobody was paid to seat, format and commission it. Same two lines, same builders.

test("an imported camera service gets the drive and the setup labour, like the manual one", () => {
  const svc = camSvc(surveyToImport(plan(...cams(5))));
  const drive = (svc.items || []).find((it) => it.slot != null);
  assert.ok(drive, "a disk in the recorder");
  assert.equal(drive.name, "4TB Storage Drive");
  assert.equal(drive.slot, 1, "bay 1");
  assert.equal(itemTotal(drive), 180, "the catalog price, not a literal");
  assert.ok(drive.catalogItemId, "carries the catalog stamp, like every other seeded line");

  const setup = (svc.items || []).filter((it) => it.nvrSetup);
  assert.equal(setup.length, 1, "exactly one NVR Setup line");
  assert.equal(itemTotal(setup[0]), 100);
  assert.equal(isRecorderLine(setup[0]), false, "and it is still not the recorder");

  // The RECORDING SYSTEM an import produces now matches the one the manual path builds, line for line.
  const recBand = (items) => items.filter((it) => isRecorderLine(it) || it.slot != null || it.nvrSetup).map((it) => it.name);
  assert.deepEqual(recBand(svc.items), recBand(ensureNvrSetup(cameraBaselineItems())));
  // The DISPLAY bay deliberately still differs: adding the service by hand pre-sets one to "Customer
  // Provided", but an import must not invent a monitor the surveyor never placed on the plan. A `disp`
  // marker is what creates a bay (tests above), and this survey had none.
  assert.ok(cameraBaselineItems().some((it) => it.displaySlot != null), "the manual baseline seeds a bay");
  assert.ok(!(svc.items || []).some((it) => it.displaySlot != null), "the import does not");
});

test("no recorder means no drive and no setup line", () => {
  // A sound-only or alarm-only survey has no camera service at all; a camera service with no recorder
  // (not reachable from the import today, but the invariant is the point) gets neither line.
  const sound = surveyToImport(plan(marker("spk"), marker("spk")));
  assert.equal(camSvc(sound), undefined);
  assert.deepEqual(ensureNvrSetup([{ id: "c", name: "Front Camera", sub: [{ name: "Camera", qty: 1, price: 70 }] }])
    .filter((it) => it.nvrSetup), [], "no NVR, no setup");
});

test("a recorder-only plan is equipped too, and a multi-floor import still gets exactly one of each", () => {
  const only = camSvc(surveyToImport(plan(marker("nvr"))));
  assert.ok((only.items || []).find((it) => it.slot != null), "the fallback recorder gets a disk as well");
  assert.equal((only.items || []).filter((it) => it.nvrSetup).length, 1);

  const multi = camSvc(surveyToImport({ floors: [
    { markers: [...cams(4), marker("nvr")] },
    { markers: [...cams(6), marker("nvr")] },
  ] }));
  assert.equal(recorders(multi).length, 1, "one recorder across both floors");
  assert.equal((multi.items || []).filter((it) => it.slot != null).length, 1, "one drive");
  assert.equal((multi.items || []).filter((it) => it.nvrSetup).length, 1, "one setup line");
  assert.equal(recorders(multi)[0].name, "NVR (16-Channel)", "sized to all 10 cameras");
});

test("re-importing does not stack a second drive or a second setup line", () => {
  // The builder's manual merge dedupes by name and then re-sorts; the drive and the setup line are
  // name-identical to the ones already there, so neither can double up.
  const first = camSvc(surveyToImport(plan(...cams(3)))).items;
  const again = camSvc(surveyToImport(plan(...cams(3)))).items;
  const have = new Set(first.map((it) => it.name));
  const fresh = again.filter((it) => !have.has(it.name));
  assert.deepEqual(fresh.filter((it) => it.slot != null || it.nvrSetup), [], "nothing new to add");
});
