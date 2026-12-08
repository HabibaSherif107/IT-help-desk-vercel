// api/app.js — the IT Help Desk API. Everything goes through
// POST /api/app { action, ... }. Identity always comes from the session
// cookie (see _session.js), never from the request body.
//
// Emails go to the people involved. An optional shared support mailbox
// (IT_SUPPORT_EMAIL) can also get copies; when it isn't set, nothing is sent to
// "support" and notices that had no owner go to the escalation contact instead.
const { getUser } = require("./_session");
const IT = require("./_core");
const STOCK = require("./_stock");
const { supabase, check, str, bi, isColor, itRoleOf, isIT, isLead, SetupRequired } = IT;

const nowIso = () => new Date().toISOString();
const fail = (res, code, msg) => res.status(code).json({ error: msg });

// ── Helpers ───────────────────────────────────────────────────
async function getTicketRow(id) {
  const r = await supabase.from("tickets").select("*").eq("id", String(id || "")).maybeSingle();
  return check(r);
}
async function getMessages(ids) {
  if (!ids.length) return [];
  return check(await supabase.from("ticket_messages").select("*").in("ticket_id", ids)) || [];
}
// History entry; `detail` is {en, ar} so the history reads correctly in both languages.
async function addEvent(ticketId, actorId, type, detail) {
  const d = detail && typeof detail === "object" ? JSON.stringify({ en: str(detail.en, 400), ar: str(detail.ar, 400) }) : str(detail, 500);
  await supabase.from("ticket_events").insert({ ticket_id: ticketId, actor_id: actorId, type, detail: d });
}
const ev = (en, ar) => ({ en, ar });

// ── Device history (schema.sql section 33) ────────────────────
// One timeline per device, whoever holds it. Each row: kind + the fields that changed (before → after).
// Writing never blocks a save: until section 33 is run the insert fails quietly and is skipped.
async function logAssetHistory(rows) {
  if (!rows.length) return;
  const r = await supabase.from("asset_history").insert(rows);
  if (r.error) console.error("asset history:", r.error.message);
}
// Who holds the device, as names at that moment (so the history still reads right after renames).
function holderSnap(row, members) {
  if (!row) return null;
  if (row.owner_id) { const m = members.find(x => x.id === row.owner_id); return { en: m ? m.name : "?", ar: m ? (m.name_ar || "") : "" }; }
  if (row.holder_name || row.holder_name_ar) return { en: row.holder_name || "", ar: row.holder_name_ar || "" };
  return null;
}
const sameHolder = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
const dval = v => v == null || v === "" ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
// Field-by-field differences between two device rows (holder handled separately).
function assetDiff(a, b) {
  const out = [], add = (f, x, y) => { x = x == null || x === "" ? null : x; y = y == null || y === "" ? null : y; if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ f, from: x, to: y }); };
  add("type", a.type, b.type); add("model", a.model, b.model); add("serial", a.serial, b.serial); add("status", a.status, b.status);
  add("location", a.location, b.location); add("purchased", dval(a.purchased_on), dval(b.purchased_on));
  add("warranty", a.has_warranty ? dval(a.warranty_end) || "none" : "none", b.has_warranty ? dval(b.warranty_end) || "none" : "none");
  add("emp_priority", a.emp_priority, b.emp_priority); add("sector", a.holder_sector, b.holder_sector); add("notes", a.notes, b.notes);
  const sa = a.specs || {}, sb = b.specs || {};
  for (const k of [...new Set([...Object.keys(sa), ...Object.keys(sb)])]) add("spec." + k, sa[k], sb[k]);
  return out;
}
const nameOf = (members, id) => (members.find(m => m.id === id) || {}).name || "—";
const short = s => (s.length > 160 ? s.slice(0, 157) + "…" : s);
async function getEvents(ids) {
  if (!ids.length) return [];
  return check(await supabase.from("ticket_events").select("*").in("ticket_id", ids)) || [];
}
async function addMessage(ticketId, authorId, body, internal, attachments) {
  check(await supabase.from("ticket_messages").insert({ ticket_id: ticketId, author_id: authorId, body: str(body, 5000), internal: !!internal,
    ...(attachments && attachments.length ? { attachments } : {}) }));
}
// ── Attachments (private Supabase Storage bucket) ─────────────
const FILES_BUCKET = "ticket-files";
const MAX_FILE = 3 * 1024 * 1024;   // per file, after the browser shrinks photos (the request itself must stay under ~4.5 MB)
const MAX_FILES = 5;
const BLOCKED_EXT = /\.(exe|bat|cmd|com|msi|scr|js|vbs|ps1|sh|jar|apk|dll|html?|svg)$/i;
const storageErr = e => { const m = (e && e.message) || ""; return /bucket/i.test(m) && /not.*found/i.test(m) ? "File storage isn't set up yet: run the latest schema.sql in Supabase." : "The file couldn't be stored: " + m; };
async function patchTicket(id, patch) {
  check(await supabase.from("tickets").update({ ...patch, updated_at: nowIso() }).eq("id", id));
}
// Who may see a ticket, and whether they see internal notes.
// IT managers / admins see every ticket. A technician sees unassigned tickets, tickets assigned to them,
// ones they escalated away (to follow them) and their own requests — not tickets assigned to a colleague.
function access(viewer, role, t) {
  if (isLead(role)) return { see: true, internal: true };
  if (isIT(role)) {
    const me = viewer.id;
    if (!t.assignee_id || t.assignee_id === me || t.escalated_from === me || t.escalated_by === me || t.requester_id === me || t.approver_id === me)
      return { see: true, internal: true };
    return { see: false, internal: false };
  }
  if (t.requester_id === viewer.id) return { see: true, internal: false };
  if (t.approver_id === viewer.id) return { see: true, internal: false };
  return { see: false, internal: false };
}
async function shapedOne(viewer, role, id) {
  const t = await getTicketRow(id);
  const a = access(viewer, role, t);
  return IT.shapeTicket(t, await getMessages([t.id]), a.internal, a.internal ? await getEvents([t.id]) : []);
}
// Context for emails: category, people, department, settings.
async function emailCtx(t) {
  const [settings, members, catRow, deptRow, assetRow] = await Promise.all([
    IT.loadSettings(), IT.loadUsers(),
    supabase.from("categories").select("*").eq("id", t.category_id).maybeSingle().then(check),
    supabase.from("departments").select("id, name").eq("id", t.dept_id || "-").maybeSingle().then(r => r.data),
    t.asset_id ? supabase.from("assets").select("*").eq("id", t.asset_id).maybeSingle().then(r => r.data) : null,
  ]);
  const byId = id => members.find(m => m.id === id);
  return {
    settings, members, byId, cat: catRow,
    requester: byId(t.requester_id), assignee: byId(t.assignee_id), approver: byId(t.approver_id),
    dept: deptRow ? deptRow.name : null, asset: assetRow || null,
    supportCc: settings.supportCcUpdates && IT.SUPPORT_EMAIL() ? IT.SUPPORT_EMAIL() : null,
    // Who hears about a ticket when nobody is assigned: the support mailbox if there is one,
    // otherwise the escalation contact (normally the IT manager).
    fallback: IT.SUPPORT_EMAIL() || ((members.find(m => m.id === IT.pickEscalationTarget(settings, members)) || {}).email || null),
  };
}

// Pick the approver for a request: the requester's manager (default) or a fixed person,
// falling back to the configured approver, then the first IT manager.
function pickApprover(settings, members, requester) {
  const valid = id => id && members.some(m => m.id === id && m.active !== false) && id !== requester.id;
  if (settings.approvalMode !== "fixed" && valid(requester.manager_id)) return requester.manager_id;
  if (valid(settings.approverId)) return settings.approverId;
  const mgr = members.find(m => itRoleOf(m) === "manager" && m.active !== false && m.id !== requester.id);
  return mgr ? mgr.id : null;
}

// ── Settings validation (admin) ───────────────────────────────
function cleanSetting(key, v, members) {
  switch (key) {
    case "autoAssign": case "kbSuggest": case "supportCcUpdates": return !!v;
    case "approvalMode": return v === "fixed" ? "fixed" : "direct_manager";
    case "approverId": return v && members.some(m => m.id === v && m.active !== false) ? v : null;
    case "escalateTo": case "employeeEscalateTo": return v && members.some(m => m.id === v && m.active !== false && isLead(itRoleOf(m))) ? v : null;
    case "greeting": case "heroSub": return bi(v, 300);
    case "prio": {
      // Ordered: the first level is the most urgent. Ids look like P1, P2 … (new ones get the next number).
      const keys = Object.keys(v && typeof v === "object" ? v : {});
      if (keys.length < 2 || keys.length > 8) throw new Error("There must be between 2 and 8 priority levels.");
      const o = {};
      for (const p of keys) {
        if (!/^P\d{1,2}$/.test(p)) throw new Error("Unknown priority id: " + p);
        const x = v[p] || {}, n = bi(x.n, 40);
        if (!n.en && !n.ar) throw new Error("Every priority level needs a name.");
        o[p] = { n, c: isColor(x.c) ? x.c : "#64748B", o: Object.keys(o).length };   // "o" keeps the order (the database doesn't)
      }
      return o;
    }
    case "statuses": {
      const o = {}, src = v && typeof v === "object" ? v : {};
      for (const s of IT.STATUSES) {   // built-in statuses are always kept; an empty name falls back to the standard one
        const x = src[s] || {}, d = IT.DEFAULT_SETTINGS.statuses[s], n = bi(x.n, 40);
        o[s] = { n: { en: n.en || d.n.en, ar: n.ar || d.n.ar }, c: isColor(x.c) ? x.c : d.c };
      }
      const custom = Object.keys(src).filter(k => !IT.STATUSES.includes(k));
      if (custom.length > 10) throw new Error("There can be at most 10 custom statuses.");
      for (const k of custom) {
        if (!/^cs_[a-z0-9_]{1,30}$/.test(k)) throw new Error("Unknown status id: " + k);
        const x = src[k] || {}, n = bi(x.n, 40);
        if (!n.en && !n.ar) throw new Error("Every status needs a name.");
        o[k] = { n, c: isColor(x.c) ? x.c : "#64748B", custom: true, o: Object.keys(o).length };
      }
      return o;
    }
    case "impacts": case "urgencies": {
      if (!Array.isArray(v) || v.length < 2 || v.length > 5) throw new Error("Between 2 and 5 answers are needed.");
      const out = v.map(x => bi(x, 80));
      if (out.some(x => !x.en && !x.ar)) throw new Error("Every answer needs a text.");
      return out;
    }
    case "matrix": {
      if (!Array.isArray(v) || !v.length || v.some(r => !Array.isArray(r) || !r.length || r.some(p => typeof p !== "string")))
        throw new Error("The priority matrix must be filled in completely.");
      return v.map(r => r.slice());
    }
    default: throw new Error("Unknown setting: " + key);
  }
}
function cleanCategory(c, members) {
  const id = String(c.id || "").trim();
  const owner = c.owner && members.some(m => m.id === c.owner && m.active !== false && isIT(itRoleOf(m))) ? c.owner : null;
  const fields = (Array.isArray(c.fields) ? c.fields : []).slice(0, 15).map((f, i) => {
    const kind = ["text", "select", "date", "tel", "email"].includes(f.kind) ? f.kind : "text";
    const out = { k: /^[A-Za-z0-9_]{1,40}$/.test(f.k || "") ? f.k : "f" + i + "_" + Date.now().toString(36), kind, label: bi(f.label, 120) };
    if (kind === "select") out.opts = (Array.isArray(f.opts) ? f.opts : []).slice(0, 30).map(o => bi(o, 80)).filter(o => o.en || o.ar);
    if (f.ph) out.ph = bi(f.ph, 120);
    if (!out.label.en && !out.label.ar) throw new Error("Every question needs a label.");
    if (kind === "select" && !out.opts.length) throw new Error("Every dropdown needs at least one option.");
    if (f.when && typeof f.when.k === "string" && Number.isInteger(Number(f.when.v))) out.when = { k: f.when.k, v: Number(f.when.v) };   // "show only when …"
    if (kind === "text" && f.fill === "devices") out.fill = "devices";   // filled with the devices of the email asked above
    return out;
  });
  // A "show only when" rule must point at an earlier dropdown question and one of its options.
  fields.forEach((f, i) => { if (f.when) { const src = fields.slice(0, i).find(x => x.k === f.when.k && x.kind === "select"); if (!src || f.when.v < 0 || f.when.v >= src.opts.length) delete f.when; } });
  const name = bi(c.n, 80);
  if (!name.en && !name.ar) throw new Error("The category needs a name.");
  return {
    id, icon: str(c.icon || "❔", 8), name, description: bi(c.d, 200),
    type: c.type === "request" ? "request" : "incident", owner_id: owner,
    needs_approval: !!c.approval, notify_support: c.notifySupport !== false, fields, active: c.active !== false,
    basics: Object.fromEntries(["title", "desc"].map(k => { const b = (c.basics || {})[k] || {}; return [k, { show: b.show !== false, label: bi(b.label, 80), ph: bi(b.ph, 160) }]; })),
    fixed_prio: c.fixedPrio === "top" || /^P\d{1,2}$/.test(c.fixedPrio || "") ? c.fixedPrio : "ask",
  };
}

// ── Handler ───────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  if (req.method !== "POST") return fail(res, 405, "Method not allowed");
  const viewer = await getUser(req);
  if (!viewer) return fail(res, 401, "Your session has expired. Please sign in again.");
  const body = req.body || {};
  const action = body.action;

  try {
    // "View as" preview: an admin can see and use the help desk exactly as an employee, IT agent or IT manager would.
    // It only ever lowers access, and only for real admins.
    const realRole = itRoleOf(viewer);
    const role = realRole === "admin" && ["requester", "agent", "manager"].includes(body.viewAs) ? body.viewAs : realRole;
    const me = viewer;

    // Stock register & purchase requests live in _stock.js
    const stockRes = await STOCK.handle(action, { body, viewer, role, me });
    if (stockRes) return res.status(stockRes.status || 200).json(stockRes.body);

    // ── Read ──────────────────────────────────────────────────
    if (action === "bootstrap") return res.status(200).json(await IT.loadConfig(viewer, role));

    if (action === "list-tickets") {
      let rows;
      if (isIT(role)) {
        rows = (check(await supabase.from("tickets").select("*").order("created_at", { ascending: false })) || []).filter(t => access(viewer, role, t).see);
      } else {
        const own = check(await supabase.from("tickets").select("*").eq("requester_id", viewer.id)) || [];
        const toApprove = check(await supabase.from("tickets").select("*").eq("approver_id", viewer.id)) || [];
        const map = new Map(); [...own, ...toApprove].forEach(t => map.set(t.id, t));
        rows = [...map.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      }
      const ids = rows.map(t => t.id);
      const [msgs, evs] = await Promise.all([getMessages(ids), isIT(role) ? getEvents(ids) : []]);
      const by = {}, evBy = {};
      msgs.forEach(m => (by[m.ticket_id] = by[m.ticket_id] || []).push(m));
      evs.forEach(x => (evBy[x.ticket_id] = evBy[x.ticket_id] || []).push(x));
      return res.status(200).json(rows.map(t => IT.shapeTicket(t, by[t.id], access(viewer, role, t).internal, evBy[t.id])));
    }

    // ── Maintenance contacts (IT team: see, add, edit, delete) ─────────────
    if (["list-contacts", "save-contact", "delete-contact"].includes(action)) {
      if (!isIT(role)) return fail(res, 403, "Only the IT team can see maintenance contacts.");
      const peopleOf = c => Array.isArray(c.people) && c.people.length ? c.people
        : [c.phone, c.phone2].filter(Boolean).map(ph => ({ name: "", role: "", phone: ph }));   // saved before section 37
      const shapeC = c => ({ id: c.id, name: c.name, people: peopleOf(c).map(p => ({ name: p.name || "", role: p.role || "", phone: p.phone || "" })), location: c.location || "", locationLink: c.location_link || "", services: c.services || "", notes: c.notes || "",
        by: c.updated_by || c.created_by || null, updated: new Date(c.updated_at || c.created_at).getTime() });
      const listC = async () => (check(await supabase.from("maintenance_contacts").select("*")) || []).map(shapeC).sort((x, y) => x.name.localeCompare(y.name));
      const probe = await supabase.from("maintenance_contacts").select("id").limit(1);
      if (probe.error) return action === "list-contacts" ? res.status(200).json({ ready: false, contacts: [] }) : fail(res, 400, "Maintenance contacts need schema.sql section 36 to be run in Supabase first.");
      const v37 = !(await supabase.from("maintenance_contacts").select("people, location_link").limit(1)).error;
      if (action === "list-contacts") return res.status(200).json({ ready: true, v37, contacts: await listC() });
      if (action === "save-contact") {
        const c = body.contact || {};
        const phoneOk = v => /^[+\d][\d\s\-()/]{4,29}$/.test(v);
        const people = (Array.isArray(c.people) ? c.people : []).slice(0, 20)
          .map(x => ({ name: str(x && x.name, 80).trim(), role: str(x && x.role, 60).trim(), phone: str(x && x.phone, 30).trim() })).filter(x => x.name || x.phone);
        const name = str(c.name, 120).trim();
        if (!name) return fail(res, 400, "Enter the contact's name.");
        if (!people.length) return fail(res, 400, "Enter a phone number.");
        const noPhone = people.find(x => !x.phone);
        if (noPhone) return fail(res, 400, `Enter a phone number for ${noPhone.name}.`);
        if (people.some(x => !phoneOk(x.phone))) return fail(res, 400, "Phone numbers can only have digits, spaces, + - ( ).");
        const link = str(c.locationLink, 500).trim();
        if (link && !/^https:\/\/\S+$/i.test(link)) return fail(res, 400, "The location link must start with https://");
        if (!v37 && (people.length > 2 || people.some(x => x.name || x.role) || link)) return fail(res, 400, "Several contact people and location links need schema.sql section 37 to be run in Supabase first.");
        const row = { name, phone: people[0].phone, phone2: v37 ? null : (people[1] && people[1].phone) || null, location: str(c.location, 200).trim() || null,
          services: str(c.services, 200).trim() || null, notes: str(c.notes, 1000).trim() || null, updated_by: viewer.id, updated_at: nowIso(),
          ...(v37 ? { people, location_link: link || null } : {}) };
        if (c.id) {
          const ex = check(await supabase.from("maintenance_contacts").select("id").eq("id", str(c.id, 40)).maybeSingle());
          if (!ex) return fail(res, 404, "Contact not found.");
          check(await supabase.from("maintenance_contacts").update(row).eq("id", ex.id));
        } else check(await supabase.from("maintenance_contacts").insert({ ...row, created_by: viewer.id }));
        return res.status(200).json({ ready: true, v37, contacts: await listC() });
      }
      const ex = check(await supabase.from("maintenance_contacts").select("id").eq("id", str(body.id, 40)).maybeSingle());
      if (!ex) return fail(res, 404, "Contact not found.");
      check(await supabase.from("maintenance_contacts").delete().eq("id", ex.id));
      return res.status(200).json({ ready: true, v37, contacts: await listC() });
    }

    // ── Assets (device inventory) ────────────────────────────
    if (action === "list-assets") {
      if (!isIT(role)) return fail(res, 403, "Only IT can see the device inventory.");
      const rows = check(await supabase.from("assets").select("*").order("id")) || [];
      return res.status(200).json(rows.map(IT.shapeAsset));
    }
    if (action === "save-asset") {
      if (!isIT(role)) return fail(res, 403, "Only IT can change the device inventory.");
      const a = body.asset || {};
      const st = await IT.loadSettings();
      if (!IT.inList(st, "assetTypes", a.type)) return fail(res, 400, "Choose a device type.");
      if (!IT.ASSET_STATUSES[a.status]) return fail(res, 400, "Choose a status.");
      if (a.location && !IT.inList(st, "locations", a.location)) return fail(res, 400, "Choose a location from the list.");
      if (a.empPriority && !IT.inList(st, "empPriorities", a.empPriority)) return fail(res, 400, "Choose an employee priority from the list.");
      const day = v => { const s = str(v, 10).trim(); if (!s) return null; const d = new Date(s + "T00:00:00Z"); if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(d) || d.toISOString().slice(0, 10) !== s) throw new Error("Dates must be valid (YYYY-MM-DD)."); return s; };
      const members = await IT.loadUsers();
      const kind = IT.specKind(st, a.type), handheld = kind === "handheld";
      // Handhelds: the holder isn't a system user — their full name (at least 3 names) in English and Arabic, no email.
      const words = v => v.split(/\s+/).filter(Boolean).length, hasArabic = v => /[\u0600-\u06FF]/.test(v);
      const hEn = handheld ? str(a.holder && a.holder.en, 120).replace(/\s+/g, " ").trim() : "", hAr = handheld ? str(a.holder && a.holder.ar, 120).replace(/\s+/g, " ").trim() : "";
      if (hEn || hAr) {
        if (!hEn || !hAr) return fail(res, 400, "Enter the holder's name in both English and Arabic.");
        if (words(hEn) < 3 || words(hAr) < 3) return fail(res, 400, "Enter at least 3 names for the holder (e.g. Ahmed Mohamed Hany), in English and in Arabic.");
        if (hasArabic(hEn)) return fail(res, 400, "The English name must be written in English letters.");
        if (!hasArabic(hAr)) return fail(res, 400, "The Arabic name must be written in Arabic letters.");
      }
      const holder = !!hEn;
      const hSector = holder ? str(a.holder && a.holder.sector, 60) : "";
      if (hSector && !IT.inList(st, "sectors", hSector)) return fail(res, 400, "Choose a sector from the list.");
      const owner = !handheld && a.owner ? (members.some(m => m.id === a.owner && m.active !== false) ? a.owner : null) : null;
      if (!handheld && a.owner && !owner) return fail(res, 400, "That person isn't an active user.");
      const hasWarranty = !!a.hasWarranty;
      const row = { type: a.type, model: str(a.model, 120).trim(), serial: str(a.serial, 80).trim() || null, owner_id: owner,
        location: a.location || null, received_on: owner || holder ? day(a.received) : null, emp_priority: owner ? (a.empPriority || null) : null,
        status: a.status, purchased_on: day(a.purchased), has_warranty: hasWarranty, warranty_end: hasWarranty ? day(a.warranty) : null,
        notes: str(a.notes, 500).trim() || null, specs: kind ? IT.cleanSpecs(a.specs, kind) : null, updated_at: nowIso() };
      // The holder-name columns (schema.sql section 32) are only written for handhelds, or to clear them when a
      // device stops being a handheld — so saving other devices keeps working even before section 32 is run.
      const prev = body.isNew ? null : check(await supabase.from("assets").select("*").eq("id", str(a.id, 40)).maybeSingle());
      if (handheld || (prev && (prev.holder_name || prev.holder_name_ar))) Object.assign(row, { holder_name: hEn || null, holder_name_ar: hAr || null, holder_sector: hSector || null });
      if (!row.model) return fail(res, 400, "Enter the make and model.");
      if (handheld) {   // IMEI 1 / IMEI 2 (optional): 15 digits each, not repeated on another device
        for (const k of ["imei1", "imei2"]) {
          const v = (row.specs[k] || "").replace(/[\s-]/g, "");
          if (v && !/^\d{15}$/.test(v)) return fail(res, 400, `${k === "imei1" ? "IMEI 1" : "IMEI 2"} must be 15 digits.`);
          row.specs[k] = v;
        }
        if (row.specs.imei1 && row.specs.imei1 === row.specs.imei2) return fail(res, 400, "IMEI 1 and IMEI 2 can't be the same.");
        const mine = [row.specs.imei1, row.specs.imei2].filter(Boolean);
        if (mine.length) {
          const others = (check(await supabase.from("assets").select("id, specs")) || []).filter(x => x.id !== (prev && prev.id));
          const dup = others.find(x => x.specs && mine.some(m => m === x.specs.imei1 || m === x.specs.imei2));
          if (dup) return fail(res, 400, `That IMEI is already on device ${dup.id}.`);
        }
      }
      if (row.received_on && row.purchased_on && row.received_on < row.purchased_on) return fail(res, 400, "The received date can't be before the purchase date.");
      if (hasWarranty && !row.warranty_end) return fail(res, 400, "Enter when the warranty ends, or untick “Under warranty”.");
      if (body.isNew) {
        const newId = check(await supabase.rpc("next_asset_id"));   // devices are numbered automatically
        check(await supabase.from("assets").insert({ ...row, id: newId }));
        const label = row.model + (row.serial ? " · SN " + row.serial : ""), hs = holderSnap(row, members);
        await logAssetHistory([{ asset_id: newId, asset_label: label, kind: "added", changes: [], actor_id: viewer.id, actor_name: viewer.name },
          ...(hs ? [{ asset_id: newId, asset_label: label, kind: "handover", changes: [{ f: "holder", from: null, to: hs }, ...(row.received_on ? [{ f: "received", from: null, to: row.received_on }] : [])], actor_id: viewer.id, actor_name: viewer.name }] : [])]);
        await IT.logActivity(viewer.id, "assets", "added", newId, `Added device ${newId} · ${row.model}`, `أضاف جهاز ${newId} · ${row.model}`);
        if (owner) await supabase.from("asset_events").insert({ asset_id: newId, from_id: null, to_id: owner, received_on: row.received_on, actor_id: viewer.id });
      } else {
        const existing = prev;
        if (!existing) return fail(res, 404, "Device not found.");
        check(await supabase.from("assets").update(row).eq("id", existing.id));
        {
          const after = { ...existing, ...row }, label = row.model + (row.serial ? " · SN " + row.serial : "");
          const h0 = holderSnap(existing, members), h1 = holderSnap(after, members), moved = !sameHolder(h0, h1);
          const diff = assetDiff(existing, after);
          if (!moved && dval(existing.received_on) !== dval(after.received_on)) diff.push({ f: "received", from: dval(existing.received_on), to: dval(after.received_on) });
          const hist = [];
          if (moved) hist.push({ asset_id: existing.id, asset_label: label, kind: h1 ? "handover" : "returned", actor_id: viewer.id, actor_name: viewer.name,
            changes: [{ f: "holder", from: h0, to: h1 }, ...(h1 && after.received_on ? [{ f: "received", from: null, to: dval(after.received_on) }] : [])] });
          if (diff.length) hist.push({ asset_id: existing.id, asset_label: label, kind: row.status === "retired" && existing.status !== "retired" ? "retired" : "edited", changes: diff, actor_id: viewer.id, actor_name: viewer.name });
          await logAssetHistory(hist);
        }
        const stTxt = existing.status !== row.status ? ` (status: ${existing.status} → ${row.status})` : "";
        const stAr = k => (IT.ASSET_STATUSES[k] || { n: { ar: k } }).n.ar;
        const stTxtAr = existing.status !== row.status ? ` (الحالة: ${stAr(existing.status)} ← ${stAr(row.status)})` : "";
        await IT.logActivity(viewer.id, "assets", row.status === "retired" && existing.status !== "retired" ? "retired" : "edited", existing.id, `Edited device ${existing.id} · ${row.model}${stTxt}`, `عدّل الجهاز ${existing.id} · ${row.model}${stTxtAr}`);
        if ((existing.owner_id || null) !== owner) await supabase.from("asset_events").insert({ asset_id: existing.id, from_id: existing.owner_id || null, to_id: owner, received_on: row.received_on, actor_id: viewer.id });
      }
      const rows = check(await supabase.from("assets").select("*").order("id")) || [];
      return res.status(200).json(rows.map(IT.shapeAsset));
    }

    // Allocate a device to someone (or back to IT). Optional swap: the new holder's device goes to the previous holder.
    if (action === "allocate-asset") {
      if (!isIT(role)) return fail(res, 403, "Only IT can allocate devices.");
      const day = v => { const s = str(v, 10).trim(); if (!s) return null; const d = new Date(s + "T00:00:00Z"); if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(d) || d.toISOString().slice(0, 10) !== s) throw new Error("Dates must be valid (YYYY-MM-DD)."); return s; };
      const dev = check(await supabase.from("assets").select("*").eq("id", str(body.id, 40)).maybeSingle());
      if (!dev) return fail(res, 404, "Device not found.");
      if (dev.status === "retired") return fail(res, 400, "This device is retired. Change its status first.");
      const members = await IT.loadUsers();
      const to = body.to ? str(body.to, 40) : null;
      if (to && !members.some(m => m.id === to && m.active !== false)) return fail(res, 400, "That person isn't an active user.");
      if (to && to === dev.owner_id) return fail(res, 400, "The device is already allocated to this person.");
      if (!to && !dev.owner_id) return fail(res, 400, "The device is already with IT.");
      const st = await IT.loadSettings();
      if (IT.isHandheldType(st, dev.type)) return fail(res, 400, "Handhelds are handed over by editing the device and typing the holder's name.");
      if (body.location && !IT.inList(st, "locations", body.location)) return fail(res, 400, "Choose a location from the list.");
      if (body.empPriority && !IT.inList(st, "empPriorities", body.empPriority)) return fail(res, 400, "Choose an employee priority from the list.");
      const received = to ? day(body.received) : null;                 // left empty unless entered
      if (received && dev.purchased_on && received < IT.dateStr(dev.purchased_on)) return fail(res, 400, "The received date can't be before the purchase date.");
      const note = str(body.note, 300).trim() || null;
      let other = null;
      if (body.swapWith) {
        other = check(await supabase.from("assets").select("*").eq("id", str(body.swapWith, 40)).maybeSingle());
        if (!other || !to || other.owner_id !== to) return fail(res, 400, "Pick one of the new holder's devices to swap.");
        if (!dev.owner_id) return fail(res, 400, "A swap needs the device to be with someone now.");
      }
      const loc = body.location === undefined ? dev.location : (body.location || null);
      check(await supabase.from("assets").update({ owner_id: to, received_on: received, location: loc,
        emp_priority: to ? (body.empPriority !== undefined ? (body.empPriority || null) : (other ? other.emp_priority : null)) : null,
        status: to ? (dev.status === "in_stock" ? "in_use" : dev.status) : (dev.status === "in_use" ? "in_stock" : dev.status), updated_at: nowIso() }).eq("id", dev.id));
      {
        const lbl = x => x.model + (x.serial ? " · SN " + x.serial : ""), locCh = (loc || null) !== (dev.location || null) ? [{ f: "location", from: dev.location || null, to: loc || null }] : [];
        const hTo = to ? holderSnap({ owner_id: to }, members) : null;
        const hist = [{ asset_id: dev.id, asset_label: lbl(dev), kind: to ? "handover" : "returned", note, actor_id: viewer.id, actor_name: viewer.name,
          changes: [{ f: "holder", from: holderSnap(dev, members), to: hTo }, ...(received ? [{ f: "received", from: null, to: received }] : []), ...locCh] }];
        if (other) hist.push({ asset_id: other.id, asset_label: lbl(other), kind: "handover", note: note || "Swap", actor_id: viewer.id, actor_name: viewer.name,
          changes: [{ f: "holder", from: holderSnap(other, members), to: holderSnap(dev, members) }, ...(received ? [{ f: "received", from: null, to: received }] : [])] });
        await logAssetHistory(hist);
      }
      await supabase.from("asset_events").insert({ asset_id: dev.id, from_id: dev.owner_id || null, to_id: to, received_on: received, note, actor_id: viewer.id });
      if (other) {
        // the swapped device goes to the previous holder, at the previous holder's location
        check(await supabase.from("assets").update({ owner_id: dev.owner_id, received_on: received, location: dev.location || other.location, emp_priority: dev.emp_priority || null, updated_at: nowIso() }).eq("id", other.id));
        await supabase.from("asset_events").insert({ asset_id: other.id, from_id: to, to_id: dev.owner_id, received_on: received, note: note || "Swap", actor_id: viewer.id });
      }
      const rows = check(await supabase.from("assets").select("*").order("id")) || [];
      return res.status(200).json(rows.map(IT.shapeAsset));
    }
    // Deleted devices (IT only): from the device history (schema.sql section 33); empty until it's run.
    if (action === "list-deleted-assets") {
      if (!isIT(role)) return fail(res, 403, "Only IT can see deleted devices.");
      const h = await supabase.from("asset_history").select("*").eq("kind", "deleted");
      if (h.error) return res.status(200).json([]);
      const live = new Set((check(await supabase.from("assets").select("id")) || []).map(x => x.id));
      const seen = new Set();
      return res.status(200).json((h.data || []).sort((x, y) => new Date(y.created_at) - new Date(x.created_at))
        .filter(r => !live.has(r.asset_id) && !seen.has(r.asset_id) && seen.add(r.asset_id))
        .map(r => {
          // Rows copied from the old log only have its sentence: "Deleted device AS-1 · Dell P24[ — reason: …]".
          const old = !r.asset_label && /^Deleted device /.test(r.note || "");
          const m = old ? (r.note.match(/^Deleted device \S+ · (.*?)(?: — reason: ([\s\S]*))?$/) || []) : [];
          const mAr = old ? ((r.note_ar || "").match(/ — السبب: ([\s\S]*)$/) || []) : [];
          return { id: r.asset_id, label: old ? (m[1] || "") : (r.asset_label || ""), reason: old ? (m[2] || "") : (r.note || ""), reasonAr: old ? (mAr[1] || "") : (r.note_ar || ""),
            by: r.actor_id, byName: r.actor_name || "", ts: new Date(r.created_at).getTime() };
        }));
    }
    if (action === "asset-history") {
      if (!isIT(role)) return fail(res, 403, "Only IT can see device history.");
      const id = str(body.id, 40);
      const byTime = (x, y) => y.ts - x.ts || (x.kind === "added") - (y.kind === "added");
      const h = await supabase.from("asset_history").select("*").eq("asset_id", id);
      if (!h.error) return res.status(200).json([...(h.data || [])
        .map(r => ({ kind: r.kind, changes: Array.isArray(r.changes) ? r.changes : [], note: r.note || "", noteAr: r.note_ar || "", by: r.actor_id, byName: r.actor_name || "", ts: new Date(r.created_at).getTime() }))].sort(byTime));
      // Before section 33 is run: the old hand-over list, in the same shape.
      const members = await IT.loadUsers(), nm = uid => { const m = uid && members.find(x => x.id === uid); return m ? { en: m.name, ar: m.name_ar || "" } : null; };
      const rows = check(await supabase.from("asset_events").select("*").eq("asset_id", id)) || [];
      return res.status(200).json([...rows
        .map(r => ({ kind: r.to_id ? "handover" : "returned", changes: [{ f: "holder", from: nm(r.from_id), to: nm(r.to_id) }, ...(r.received_on ? [{ f: "received", from: null, to: IT.dateStr(r.received_on) }] : [])],
          note: r.note || "", noteAr: "", by: r.actor_id, byName: "", ts: new Date(r.created_at).getTime() }))].sort(byTime));
    }
    if (action === "delete-asset") {
      if (role !== "admin") return fail(res, 403, "Only an admin can delete devices.");
      const tag = str(body.id, 40), reason = str(body.reason, 300).trim();
      if (reason.length < 3) return fail(res, 400, "Say why the device is being deleted.");
      const used = check(await supabase.from("tickets").select("id").eq("asset_id", tag).limit(1)) || [];
      if (used.length) return fail(res, 400, "This device has tickets. Set its status to Retired instead.");
      const gone = check(await supabase.from("assets").select("id, model, serial").eq("id", tag).maybeSingle());
      if (!gone) return fail(res, 404, "Device not found.");
      // The history is kept after deletion (no link to the deleted row), ending with who deleted it and why.
      await logAssetHistory([{ asset_id: tag, asset_label: gone.model + (gone.serial ? " · SN " + gone.serial : ""), kind: "deleted", note: reason, changes: [], actor_id: viewer.id, actor_name: viewer.name }]);
      check(await supabase.from("assets").delete().eq("id", tag));
      await IT.logActivity(viewer.id, "assets", "deleted", tag, `Deleted device ${tag} · ${gone.model} — reason: ${reason}`, `حذف الجهاز ${tag} · ${gone.model} — السبب: ${reason}`);
      const rows = check(await supabase.from("assets").select("*").order("id")) || [];
      return res.status(200).json(rows.map(IT.shapeAsset));
    }

    // ── Weekly report: everything that changed between two moments, in one list (admins only) ──
    // Each entry carries `go` = { k: ticket | asset | stock | pr | admin, id } so the screen can open exactly that item.
    if (action === "weekly-report") {
      if (role !== "admin") return fail(res, 403, "Only admins can see the weekly report.");
      const from = new Date(body.from), to = new Date(body.to);
      if (isNaN(from) || isNaN(to) || to <= from || to - from > 400 * 86400000) return fail(res, 400, "Choose a valid date range (up to about a year).");
      const F = from.toISOString(), T = to.toISOString();
      const rng = tbl => supabase.from(tbl).select("*").gte("created_at", F).lt("created_at", T);
      const [members, tev, aev, mv, act] = await Promise.all([IT.loadUsers(), rng("ticket_events").then(check), rng("asset_events").then(check), rng("stock_movements").then(check), rng("activity_log").then(check)]);
      const inR = ts => ts && ts >= F && ts < T;
      const nm = id => (members.find(m => m.id === id) || {}).name || "";
      const ids = (rows, k) => [...new Set((rows || []).map(r => r[k]).filter(Boolean))];
      const byId = async (tbl, cols, list) => list.length ? (check(await supabase.from(tbl).select(cols).in("id", list)) || []) : [];
      const [tk, devs, items] = await Promise.all([byId("tickets", "id, title", ids(tev, "ticket_id")), byId("assets", "id, model, type", ids(aev, "asset_id")), byId("stock_items", "id, name", ids(mv, "item_id"))]);
      const out = [];
      const iso = v => "\u2068" + v + "\u2069";   // keeps an English name / number in place inside an Arabic sentence
      const push = (ts, area, actn, by, ref, en, ar, go, go2) => out.push({ ts: new Date(ts).getTime(), area, action: actn, by: by || null, ref: ref || "", en, ar, go: go || null, ...(go2 ? { go2 } : {}) });
      // Stock is logged by name in the change log: find the item it belongs to now. Other people's drafts stay private.
      const [allItems, drafts] = await Promise.all([
        supabase.from("stock_items").select("id, name").then(check),
        supabase.from("purchase_requests").select("id, created_by").eq("status", "draft").then(check)]);
      // Which Admin Console tab a settings change belongs to.
      const adminTab = en => /department/i.test(en) ? "depts" : /categor/i.test(en) ? "cats" : /canned/i.test(en) ? "canned" : /knowledge/i.test(en) ? "kb"
        : /dropdown/i.test(en) ? "lists" : /Priority/.test(en) ? "prio" : /Statuses/i.test(en) ? "status" : "general";
      const itemByName = n => ((allItems || []).find(x => x.name === n) || {}).id;
      const privateDraft = new Set((drafts || []).filter(d => d.created_by !== viewer.id).map(d => d.id));
      // Tickets: their own history
      for (const e of tev || []) {
        let d = e.detail; try { const j = JSON.parse(d); if (j && typeof j === "object") d = j; } catch (_) {}
        const de = typeof d === "object" && d ? d.en : String(d || e.type), da = typeof d === "object" && d ? d.ar : de;
        const title = (tk.find(x => x.id === e.ticket_id) || {}).title || "";
        push(e.created_at, "tickets", e.type, e.actor_id, e.ticket_id, `${e.ticket_id} “${title}”: ${de}`, `${iso(e.ticket_id)} «${iso(title)}»: ${da}`, { k: "ticket", id: e.ticket_id });
      }
      // Devices handed over / returned
      for (const e of aev || []) {
        const dv = devs.find(x => x.id === e.asset_id) || {};
        const f = e.from_id ? nm(e.from_id) : "IT stock", t2 = e.to_id ? nm(e.to_id) : "IT stock";
        const fa = e.from_id ? nm(e.from_id) : "مخزن التقنية", ta = e.to_id ? nm(e.to_id) : "مخزن التقنية";
        push(e.created_at, "assets", e.to_id ? "handed-over" : "returned", e.actor_id, e.asset_id, `${e.asset_id} · ${dv.model || ""}: ${f} → ${t2}${e.note ? " — " + e.note : ""}`, `${iso(e.asset_id + " · " + (dv.model || ""))}: من ${iso(fa)} إلى ${iso(ta)}${e.note ? " — " + iso(e.note) : ""}`, { k: "asset", id: e.asset_id });
      }
      // Stock quantity changes
      const devAll = (mv || []).some(m => m.asset_id) ? (check(await supabase.from("assets").select("id, model")) || []) : [];
      for (const m of mv || []) {
        const it = (items.find(x => x.id === m.item_id) || {}).name || "(deleted item)";
        const sign = m.change > 0 ? "+" + m.change : String(m.change);
        const rAr = m.pr_id ? "تم الاستلام من طلب الشراء " + m.pr_id : m.reason === "Opening stock" ? "رصيد افتتاحي" : (m.reason || "");
        const rEn = m.pr_id ? "Received from purchase request " + m.pr_id : (m.reason || "");
        const sns = (m.serials || []).length ? ` (SN: ${m.serials.join(", ")})` : "";
        const dv = m.asset_id ? (devAll.find(x => x.id === m.asset_id) || { id: m.asset_id, model: "" }) : null;
        const dEn = dv ? ` · ${m.change < 0 ? "for" : "back from"} device ${dv.id}${dv.model ? " (" + dv.model + ")" : ""}${m.ticket_id ? " · " + m.ticket_id : ""}` : "";
        const dAr = dv ? ` · ${m.change < 0 ? "للجهاز" : "مُعاد من الجهاز"} ${iso(dv.id + (dv.model ? " (" + dv.model + ")" : ""))}${m.ticket_id ? " · " + m.ticket_id : ""}` : "";
        push(m.created_at, "stock", m.change > 0 ? "in" : "out", m.actor_id, it, `${it}: ${sign}${sns} (now ${m.quantity_after})${dEn} — ${rEn}`, `${iso(it)}: ${iso(sign + sns)} (الآن ${m.quantity_after})${dAr} — ${rAr}`, { k: "stock", id: m.item_id }, dv && devAll.some(x => x.id === dv.id) ? { k: "asset", id: dv.id } : null);
      }
      // Everything else that was recorded in the change log
      const goOf = a => a.area === "purchases" ? { k: "pr", id: a.ref } : a.area === "assets" ? { k: "asset", id: a.ref }
        : a.area === "stock" ? (itemByName(a.ref) ? { k: "stock", id: itemByName(a.ref) } : null)
        : a.area === "tickets" && a.ref ? { k: "ticket", id: a.ref }
        : a.area === "users" ? { k: "admin", id: "users", q: a.ref || "" }
        : a.area === "settings" ? { k: "admin", id: adminTab(a.en || "") } : null;
      // A draft deleted by its author never left their hands: hide its whole trail too.
      for (const a of act || []) if (a.area === "purchases" && a.action === "deleted" && /\(draft\)/.test(a.en || "") && a.actor_id !== viewer.id) privateDraft.add(a.ref);
      for (const a of act || []) {
        if (a.area === "purchases" && a.actor_id !== viewer.id && privateDraft.has(a.ref)) continue;
        push(a.created_at, a.area, a.action, a.actor_id, a.ref, a.en, a.ar, goOf(a));
      }
      // People added (from their account), unless already in the change log
      for (const u of members.filter(u => inR(u.created_at))) if (!(act || []).some(a => a.area === "users" && a.action === "added" && a.ref === u.email))
        push(u.created_at, "users", "added", null, u.email, `${u.name} (${u.email}) joined the help desk`, `انضم ${u.name} (${u.email}) إلى مكتب الدعم`, { k: "admin", id: "users", q: u.email });
      out.sort((a, b) => b.ts - a.ts);
      const count = (area, acts) => out.filter(x => x.area === area && (!acts || acts.includes(x.action))).length;
      const sumMv = sgn => (mv || []).filter(m => sgn > 0 ? m.change > 0 : m.change < 0).reduce((s2, m) => s2 + Math.abs(m.change), 0);
      const summary = {
        ticketsOpened: count("tickets", ["created"]), ticketsResolved: count("tickets", ["resolved"]), ticketsClosed: count("tickets", ["closed"]),
        ticketsEscalated: count("tickets", ["escalated"]), approvalsDecided: count("tickets", ["approved", "rejected"]),
        prsSubmitted: count("purchases", ["submitted"]), prsApproved: count("purchases", ["approved"]), prsReceived: count("purchases", ["received"]), prsCancelled: count("purchases", ["cancelled"]),
        stockIn: sumMv(1), stockOut: sumMv(-1), stockItemsAdded: count("stock", ["added"]),
        devicesAdded: count("assets", ["added"]), devicesHandedOver: count("assets", ["handed-over"]), devicesReturned: count("assets", ["returned"]), devicesRetired: count("assets", ["retired", "deleted"]),
        peopleAdded: count("users", ["added"]), settingsChanged: count("settings"),
      };
      return res.status(200).json({ from: from.getTime(), to: to.getTime(), summary, entries: out.slice(0, 5000), truncated: out.length > 5000 });
    }

    // Leaver form: the devices currently assigned (in Assets) to the person with this email,
    // so the "Device" answer can be filled in automatically. Only type / model / serial are returned.
    if (action === "devices-for-email") {
      const email = str(body.email, 200).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(200).json({ found: false, devices: [] });
      const u = (await IT.loadUsers()).find(m => (m.email || "").toLowerCase() === email);
      if (!u) return res.status(200).json({ found: false, devices: [] });
      const st = await IT.loadSettings();
      const rows = (check(await supabase.from("assets").select("id, type, model, serial, status").eq("owner_id", u.id)) || []).filter(a => a.status !== "retired");
      return res.status(200).json({ found: true, name: u.name, devices: rows.map(a => ({ id: a.id, type: IT.listLabel(st, "assetTypes", a.type) || { en: a.type, ar: a.type }, model: a.model || "", serial: a.serial || "" })) });
    }

    if (action === "kb-view") {
      const a = check(await supabase.from("kb_articles").select("id, views").eq("id", str(body.id, 40)).maybeSingle());
      if (a) await supabase.from("kb_articles").update({ views: (a.views || 0) + 1 }).eq("id", a.id);
      return res.status(200).json({ ok: true });
    }

    // ── Create a ticket (any signed-in member except read-only viewers) ──
    if (action === "create-ticket") {
      const t = body.ticket || {};
      const cat = check(await supabase.from("categories").select("*").eq("id", str(t.category_id, 60)).maybeSingle());
      if (!cat || cat.active === false) return fail(res, 400, "Please choose a category.");
      // "Short title" and "What's happening?" can be renamed or removed per category (Admin Console).
      const basics = cat.basics || {}, showTitle = !(basics.title && basics.title.show === false), showDesc = !(basics.desc && basics.desc.show === false);
      let title = showTitle ? str(t.title, 200).trim() : "";
      const description = showDesc ? str(t.description, 5000).trim() : "";
      if (showTitle && !title) return fail(res, 400, "Please fill in: " + (((basics.title || {}).label || {}).en || "Short title"));
      if (showDesc && !description) return fail(res, 400, "Please fill in: " + (((basics.desc || {}).label || {}).en || "What's happening?"));
      const fields = {};
      for (const fd of cat.fields || []) {
        if (fd.when && fields[fd.when.k] !== fd.when.v) continue;   // question not shown for this answer (e.g. leaver questions for a joiner)
        let v = (t.fields || {})[fd.k];
        const label = fd.label.en || fd.label.ar;
        if (fd.kind === "select") { v = Number(v); if (!Number.isInteger(v) || v < 0 || v >= (fd.opts || []).length) return fail(res, 400, "Please fill in: " + label); }
        else {
          v = str(v, 300).trim(); if (!v) return fail(res, 400, "Please fill in: " + label);
          if (fd.kind === "tel" && !/^\+?[0-9][0-9 ()-]{6,19}$/.test(v)) return fail(res, 400, "Please enter a valid mobile number for: " + label);
          if (fd.kind === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return fail(res, 400, "Please enter a valid email address for: " + label);
          if (fd.kind === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return fail(res, 400, "Please enter a valid date for: " + label);
        }
        fields[fd.k] = v;
      }
      if (!showTitle) {   // no title asked: make one from the category and the first answers
        const answers = (cat.fields || []).filter(fd => fd.k in fields).slice(0, 2)
          .map(fd => fd.kind === "select" ? (((fd.opts || [])[fields[fd.k]]) || {}).en || "" : String(fields[fd.k]));
        title = [(cat.name || {}).en || (cat.name || {}).ar || cat.id, ...answers.filter(Boolean)].join(" – ").slice(0, 200);
      }
      const [settings, members] = await Promise.all([IT.loadSettings(), IT.loadUsers()]);
      const clamp = (n, max) => Math.min(max, Math.max(1, parseInt(n, 10) || 1));
      // A category can have a fixed priority (e.g. New Joiner / Leaver = always the highest): no urgency question then.
      const pkeys = Object.keys(settings.prio);
      const fixedPrio = cat.fixed_prio === "top" ? pkeys[0] : (cat.fixed_prio && pkeys.includes(cat.fixed_prio) ? cat.fixed_prio : null);
      const impact = fixedPrio ? 1 : cat.type === "incident" ? clamp(t.impact, settings.impacts.length) : 1;
      const urgency = fixedPrio ? settings.urgencies.length : clamp(t.urgency || 2, settings.urgencies.length);
      const link = str(t.link, 500).trim();
      let assetId = null;
      if (t.asset_id) {
        const a = check(await supabase.from("assets").select("id, owner_id").eq("id", str(t.asset_id, 40)).maybeSingle());
        if (!a || (a.owner_id !== viewer.id && !isIT(role))) return fail(res, 400, "Choose one of your own devices.");
        assetId = a.id;
      }
      if (link && !/^https?:\/\//i.test(link)) return fail(res, 400, "The file link must start with http:// or https://");

      const owner = settings.autoAssign && cat.owner_id && members.some(m => m.id === cat.owner_id && m.active !== false) ? cat.owner_id : null;
      const needsApproval = !!cat.needs_approval;
      const approver = needsApproval ? pickApprover(settings, members, me) : null;
      const idRes = await supabase.rpc("next_ticket_id");
      const id = check(idRes);
      if (!id) throw new Error("Could not create a ticket number.");

      const row = {
        id, category_id: cat.id, title, description, requester_id: viewer.id, dept_id: me.dept_id || null,
        impact, urgency, priority: fixedPrio || (settings.matrix[impact - 1] || [])[urgency - 1] || Object.keys(settings.prio).slice(-1)[0],
        status: needsApproval ? "Pending Approval" : owner ? "Assigned" : "New",
        assignee_id: owner, fields, attachment_url: link || null, asset_id: assetId,
        approval_state: needsApproval ? "pending" : null, approver_id: approver,
      };
      check(await supabase.from("tickets").insert(row));
      await addEvent(id, viewer.id, "created", ev("Ticket created", "تم فتح التذكرة"));
      const ownerName = owner ? nameOf(members, owner) : "";
      const catEn = cat.name.en || cat.name.ar, catAr = cat.name.ar || cat.name.en;
      if (owner) await addEvent(id, null, "assigned", needsApproval
        ? ev(`Will go to ${ownerName} (category: ${catEn}) after approval`, `ستُسند إلى ${ownerName} (الفئة: ${catAr}) بعد الموافقة`)
        : ev(`Auto-assigned to ${ownerName} (category: ${catEn})`, `أُسندت تلقائيًا إلى ${ownerName} (الفئة: ${catAr})`));

      // Emails: support mailbox (per category), the employee, and the assignee or approver.
      const created = await getTicketRow(id);
      const ctx = await emailCtx(created);
      await Promise.all([
        // Support mailbox (only if one is configured and the category's copy is on).
        IT.SUPPORT_EMAIL() && cat.notify_support !== false ? IT.notify("created_support", created, ctx, IT.SUPPORT_EMAIL(), {}, "created_support") : null,
        // Nobody assigned and support didn't get it: tell the escalation contact so it isn't missed.
        !needsApproval && !owner && !(IT.SUPPORT_EMAIL() && cat.notify_support !== false) ? IT.notify("unassigned_new", created, ctx, ctx.fallback, {}, "unassigned_new") : null,
        IT.notify("created_requester", created, ctx, me.email),
        needsApproval
          ? IT.notify("approval_request", created, ctx, ctx.approver && ctx.approver.email)
          : IT.notify("assigned", created, ctx, ctx.assignee && ctx.assignee.email, { how: ev(`Assigned automatically (category: ${catEn}).`, `أُسندت تلقائيًا (الفئة: ${catAr}).`) }),
      ]);
      return res.status(201).json({ ticket: await shapedOne(viewer, role, id) });
    }

    // ── Actions on one ticket ─────────────────────────────────
    const TICKET_ACTIONS = ["reply", "update-ticket", "resolve", "confirm", "reopen", "approve", "reject", "escalate", "assign-back", "upload-attachment", "attachment-url"];
    if (TICKET_ACTIONS.includes(action)) {
      const t = await getTicketRow(body.id);
      if (!t) return fail(res, 404, "Ticket not found.");
      const a = access(viewer, role, t);
      if (!a.see) return fail(res, 403, "You can't open this ticket.");
      const mine = t.requester_id === viewer.id;
      // Any IT member (technician, manager, admin) can follow a ticket that is with someone else, but only add internal notes
      // (and decide approvals), until it is assigned / escalated to them. Unassigned tickets can be picked up.
      if (isIT(role) && t.assignee_id && t.assignee_id !== viewer.id && !mine) {
        const noteOnly = action === "reply" ? !!body.internal : action === "upload-attachment" ? true : ["approve", "reject", "attachment-url"].includes(action);
        // Exception: the technician's own manager may hand the ticket to someone else (e.g. the technician is away).
        // Reassigning only — nothing else may change in the same request, and it can't be left unassigned.
        let managerReassign = false;
        if (!noteOnly && action === "update-ticket" && isLead(role) && body.assignee && Object.keys(body).every(k => ["action", "id", "assignee", "viewAs"].includes(k))) {
          const holder = check(await supabase.from("users").select("manager_id").eq("id", t.assignee_id).maybeSingle());
          managerReassign = !!holder && holder.manager_id === viewer.id;
        }
        if (!noteOnly && !managerReassign) {
          const who = (check(await supabase.from("users").select("name").eq("id", t.assignee_id).maybeSingle()) || {}).name || "another technician";
          return fail(res, 403, `This ticket is with ${who}. You can add internal notes; you can change, resolve or escalate it only once it's assigned or escalated to you.`);
        }
      }

      // Upload one file for a reply on this ticket. Returns what the reply should send back.
      if (action === "upload-attachment") {
        if (!isIT(role) && !mine) return fail(res, 403, "Only the employee who raised the ticket and IT can add files.");
        if (["Closed", "Rejected"].includes(t.status)) return fail(res, 400, "This ticket is closed.");
        const name = str(body.name, 120).trim().replace(/[\\/]+/g, "_") || "file";
        if (BLOCKED_EXT.test(name)) return fail(res, 400, "This type of file can't be attached.");
        const buf = Buffer.from(String(body.data || ""), "base64");
        if (!buf.length) return fail(res, 400, "The file is empty.");
        if (buf.length > MAX_FILE) return fail(res, 400, "Each file must be 3 MB or smaller.");
        const type = /^[\w.+-]+\/[\w.+-]+$/.test(body.type || "") ? body.type : "application/octet-stream";
        const safe = name.replace(/[^\w.\-]+/g, "_").slice(-80);
        const path = `${t.id}/${require("crypto").randomBytes(8).toString("hex")}-${safe}`;
        const up = await supabase.storage.from(FILES_BUCKET).upload(path, buf, { contentType: type, upsert: false });
        if (up.error) return fail(res, 400, storageErr(up.error));
        return res.status(200).json({ path, name, size: buf.length, type });
      }
      // A short-lived link to open a file, only for people who can see the message it's on.
      if (action === "attachment-url") {
        const path = str(body.path, 300);
        const msgs = check(await supabase.from("ticket_messages").select("internal, attachments").eq("ticket_id", t.id)) || [];
        const ok = msgs.some(m => (a.internal || !m.internal) && (m.attachments || []).some(f => f.path === path));
        if (!ok) return fail(res, 404, "File not found.");
        const f = msgs.flatMap(m => m.attachments || []).find(x => x.path === path);
        // view: open in the browser (photos, PDFs); otherwise download with the original file name
        const sig = await supabase.storage.from(FILES_BUCKET).createSignedUrl(path, 300, body.view ? undefined : { download: f.name });
        if (sig.error) return fail(res, 400, storageErr(sig.error));
        return res.status(200).json({ url: sig.data.signedUrl });
      }

      if (action === "reply") {
        const text = str(body.text, 5000).trim();
        // Attachments must have been uploaded to this ticket first (upload-attachment).
        const files = (Array.isArray(body.attachments) ? body.attachments : []).slice(0, MAX_FILES)
          .filter(f => f && typeof f.path === "string" && f.path.startsWith(t.id + "/") && !f.path.includes(".."))
          .map(f => ({ path: f.path, name: str(f.name, 120), size: Number(f.size) || 0, type: str(f.type, 100) }));
        if (Array.isArray(body.attachments) && body.attachments.length > MAX_FILES) return fail(res, 400, "Attach at most 5 files per reply.");
        if (!text && !files.length) return fail(res, 400, "Write a message first.");
        if (!isIT(role) && !mine) return fail(res, 403, "Only the employee who raised the ticket and IT can reply.");
        if (["Closed", "Rejected"].includes(t.status)) return fail(res, 400, "This ticket is closed.");
        const internal = isIT(role) && !!body.internal;
        await addMessage(t.id, viewer.id, text, internal, files);
        const patch = {};
        if (isIT(role) && !internal && ["New", "Assigned"].includes(t.status)) patch.status = "In Progress";
        if (isIT(role) && !t.assignee_id && t.status !== "Pending Approval") { patch.assignee_id = viewer.id; if (t.status === "New") patch.status = internal ? "Assigned" : "In Progress"; }
        if (!isIT(role) && t.status === "Waiting on User") patch.status = "In Progress";
        await patchTicket(t.id, patch);
        if (patch.assignee_id) {
          await addEvent(t.id, viewer.id, "assigned", ev(`${me.name} took the ticket by replying`, `استلم ${me.name} التذكرة بالرد`));
          const took = await getTicketRow(t.id), tctx = await emailCtx(took);
          await IT.notify("assigned", took, tctx, me.email, { how: ev("You took this ticket by replying to it.", "استلمت هذه التذكرة بالرد عليها.") });
        }
        if (!internal) {
          const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
          // Files aren't sent by email (they're private): the email lists them and points to the ticket.
          const withFiles = (text || "") + (files.length ? `${text ? "\n\n" : ""}📎 ${files.map(f => f.name).join(", ")}\n(Open the ticket in the Help Desk to view the attachment${files.length > 1 ? "s" : ""} / افتح التذكرة في مكتب الدعم لعرض المرفقات)` : "");
          if (isIT(role)) await IT.notify("reply_to_requester", fresh, ctx, ctx.requester && ctx.requester.email, { text: withFiles });
          else await IT.notify("reply_to_it", fresh, ctx, (ctx.assignee && ctx.assignee.email) || ctx.fallback, { text: withFiles });
        }
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      if (action === "update-ticket") {
        if (!isIT(role)) return fail(res, 403, "Only IT can change tickets.");
        const patch = {}, events = [];
        const [members, settings] = await Promise.all([IT.loadUsers(), IT.loadSettings()]);
        if (!IT.isOpenStatus(settings, t.status)) return fail(res, 400, "This ticket is no longer open.");
        const stAr = v => ((settings.statuses[v] || {}).n || {}).ar || v, stEn = v => ((settings.statuses[v] || {}).n || {}).en || v;
        if ("assignee" in body) {
          const v = body.assignee || null;
          if (v && !members.some(m => m.id === v && m.active !== false && isIT(itRoleOf(m)))) return fail(res, 400, "Tickets can only be assigned to active IT team members.");
          patch.assignee_id = v;
          if (t.status === "New" && v) patch.status = "Assigned";
          // An escalated ticket handed to a technician (not a manager / admin) is no longer escalated.
          const vu = members.find(m => m.id === v);
          if (t.escalated_at && v && v !== t.assignee_id && vu && !isLead(itRoleOf(vu))) Object.assign(patch, { escalated_at: null, escalated_by: null, escalated_from: null, escalation_reason: null });
          if (v !== t.assignee_id) events.push(["assigned", !v ? ev("Unassigned", "أُلغي الإسناد")
            : v === viewer.id ? ev(`${me.name} took the ticket`, `استلم ${me.name} التذكرة`)
            : ev(`Assigned to ${nameOf(members, v)} by ${me.name}`, `أسندها ${me.name} إلى ${nameOf(members, v)}`)]);
        }
        if ("status" in body) {
          const v = body.status;
          if (t.status === "Pending Approval") return fail(res, 400, "Wait for the approval decision first.");
          if (!["New", "Assigned", "In Progress", "Waiting on User", ...IT.customStatuses(settings)].includes(v)) return fail(res, 400, "Use Resolve to close a ticket.");
          patch.status = v; if (v !== t.status) events.push(["status", ev("Status → " + stEn(v), "الحالة ← " + stAr(v))]);
        }
        if ("priority" in body) {
          if (!(body.priority in settings.prio)) return fail(res, 400, "Unknown priority.");
          patch.priority = body.priority; if (body.priority !== t.priority) events.push(["priority", ev("Priority → " + body.priority, "الأولوية ← " + body.priority)]);
        }
        if ("asset" in body) {
          const v = body.asset ? str(body.asset, 40) : null;
          const dev = v ? check(await supabase.from("assets").select("id, model, serial").eq("id", v).maybeSingle()) : null;
          if (v && !dev) return fail(res, 400, "Device not found.");
          patch.asset_id = v;
          const devName = dev ? dev.model + (dev.serial ? " (SN " + dev.serial + ")" : "") : "";
          if (v !== t.asset_id) events.push(["asset", v ? ev("Device → " + devName, "الجهاز ← " + devName) : ev("Device removed", "أُزيل الجهاز")]);
        }
        if ("major" in body) {
          if (!isLead(role)) return fail(res, 403, "Only the IT manager can declare a major incident.");
          patch.is_major = !!body.major; if (patch.is_major) patch.priority = Object.keys(settings.prio)[0];   // the most urgent level
          events.push(["major", patch.is_major ? ev("Declared major incident", "تم إعلان عطل رئيسي") : ev("Major incident cleared", "أُلغي العطل الرئيسي")]);
        }
        await patchTicket(t.id, patch);
        for (const [type, d] of events) await addEvent(t.id, viewer.id, type, d);
        // Every new assignee gets an email, including someone taking a ticket themselves.
        if (patch.assignee_id && patch.assignee_id !== t.assignee_id) {
          const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
          const how = patch.assignee_id === viewer.id ? ev("You took this ticket.", "استلمت هذه التذكرة.") : ev(`Assigned by ${me.name}.`, `أسندها إليك ${me.name}.`);
          await IT.notify("assigned", fresh, ctx, ctx.assignee && ctx.assignee.email, { how });
        }
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      // A technician hands the ticket to the IT manager: reassign + private note + email.
      // The manager / admin a ticket was escalated to sends it (back) to a technician, with an optional note.
      if (action === "assign-back") {
        if (!isIT(role)) return fail(res, 403, "Only IT can assign tickets.");
        if (!t.escalated_at) return fail(res, 400, "This ticket isn't escalated.");
        if (!(t.assignee_id === viewer.id || isLead(role))) return fail(res, 403, "Only the person it was escalated to, or an IT manager / admin, can assign it back.");
        if (!(IT.isOpenStatus(await IT.loadSettings(), t.status) || t.status === "Resolved")) return fail(res, 400, "This ticket is closed.");
        const members = await IT.loadUsers();
        const to = members.find(m => m.id === body.to && m.active !== false && isIT(itRoleOf(m)));
        if (!to) return fail(res, 400, "Choose an active IT team member.");
        if (to.id === t.assignee_id) return fail(res, 400, "The ticket is already with " + to.name + ".");
        const note = str(body.note, 1000).trim();
        if (note) await addMessage(t.id, viewer.id, "↩ " + note, true);
        await patchTicket(t.id, { assignee_id: to.id, escalated_at: null, escalated_by: null, escalated_from: null, escalation_reason: null,
          status: t.status === "New" ? "Assigned" : t.status === "Resolved" ? "In Progress" : t.status, ...(t.status === "Resolved" ? { resolved_at: null } : {}) });
        await addEvent(t.id, viewer.id, "assigned", ev(`Assigned back to ${to.name} by ${me.name}` + (note ? ": " + short(note) : ""), `أعادها ${me.name} إلى ${to.name}` + (note ? ": " + short(note) : "")));
        const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
        await IT.notify("assigned", fresh, ctx, to.email, { how: ev(`${me.name} assigned this escalated ticket back to you.` + (note ? "\nNote: " + note : ""), `أعاد ${me.name} هذه التذكرة المُصعّدة إليك.` + (note ? "\nملاحظة: " + note : "")) });
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      if (action === "escalate") {
        if (!isIT(role)) return fail(res, 403, "Only IT can escalate tickets.");
        // Any ticket that isn't finished can be escalated: open, waiting for approval, or resolved (it reopens).
        if (!(IT.isOpenStatus(await IT.loadSettings(), t.status) || t.status === "Resolved")) return fail(res, 400, "This ticket is closed and can't be escalated.");
        const reason = str(body.reason, 1000).trim();
        if (!reason) return fail(res, 400, "Say why you're escalating.");
        const [settings, members] = await Promise.all([IT.loadSettings(), IT.loadUsers()]);
        // The agent can pick which IT manager / admin to escalate to; otherwise the admin's default escalation contact.
        let target = IT.pickEscalationTarget(settings, members);
        if (body.to) {
          const pick = members.find(m => m.id === body.to && m.active !== false && isLead(itRoleOf(m)));
          if (!pick) return fail(res, 400, "You can only escalate to an active IT manager or admin.");
          target = pick.id;
        }
        if (!target) return fail(res, 400, "Nobody is set up to receive escalations. Ask the admin to choose someone in Admin Console → General.");
        if (target === viewer.id) return fail(res, 400, "You receive escalations yourself. Assign the ticket instead.");
        if (t.assignee_id === target) return fail(res, 400, "This ticket is already with " + (members.find(m => m.id === target) || {}).name + ".");
        await addMessage(t.id, viewer.id, "⬆ " + reason, true);
        await patchTicket(t.id, { assignee_id: target, escalated_at: nowIso(), escalated_by: viewer.id, escalated_from: t.assignee_id || null, escalation_reason: reason,
          status: t.status === "New" ? "Assigned" : t.status === "Resolved" ? "In Progress" : t.status, ...(t.status === "Resolved" ? { resolved_at: null } : {}) });
        await addEvent(t.id, viewer.id, "escalated", ev(`Escalated to ${nameOf(members, target)}: ${short(reason)}`, `صُعّدت إلى ${nameOf(members, target)}: ${short(reason)}`));
        const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
        await IT.notify("escalated", fresh, ctx, [ctx.assignee && ctx.assignee.email, ctx.supportCc], { text: reason, by: me.name }, "escalated");
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      if (action === "resolve") {
        if (!isIT(role)) return fail(res, 403, "Only IT can resolve tickets.");
        if (!IT.isOpenStatus(await IT.loadSettings(), t.status) || t.status === "Pending Approval") return fail(res, 400, "This ticket can't be resolved right now.");
        const note = str(body.note, 3000).trim();
        if (!note) return fail(res, 400, "Describe the fix first.");
        await addMessage(t.id, viewer.id, "✅ " + note, false);
        await patchTicket(t.id, { status: "Resolved", resolved_at: nowIso(), assignee_id: t.assignee_id || viewer.id });
        await addEvent(t.id, viewer.id, "resolved", ev("Resolved: " + short(note), "حُلّت: " + short(note)));
        const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
        await IT.notify("resolved", fresh, ctx, [ctx.requester && ctx.requester.email, ctx.supportCc], { text: note });
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      if (action === "confirm") {
        if (!mine) return fail(res, 403, "Only the employee who raised the ticket can confirm it.");
        if (t.status !== "Resolved") return fail(res, 400, "This ticket isn't waiting for confirmation.");
        await patchTicket(t.id, { status: "Closed", closed_at: nowIso() });
        await addEvent(t.id, viewer.id, "closed", ev("Employee closed the ticket", "أغلق الموظف التذكرة"));
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      // Employee: "it's still not fixed" → the ticket is escalated to the person the admin chose
      // (Admin Console → General). Previous technician is told too.
      if (action === "reopen") {
        if (!mine) return fail(res, 403, "Only the employee who raised the ticket can escalate it.");
        if (t.status !== "Resolved") return fail(res, 400, "Only a resolved ticket can be escalated.");
        const reason = str(body.text, 2000).trim();
        if (!reason) return fail(res, 400, "Please say what is still not working.");
        const [settings, members] = await Promise.all([IT.loadSettings(), IT.loadUsers()]);
        const target = IT.pickEmployeeEscalationTarget(settings, members);
        const prev = t.assignee_id || null;
        await addMessage(t.id, viewer.id, "⬆ " + reason, false);
        const patch = { status: "In Progress", resolved_at: null };
        if (target && target !== prev) Object.assign(patch, { assignee_id: target, escalated_at: nowIso(), escalated_by: viewer.id, escalated_from: prev, escalation_reason: reason });
        await patchTicket(t.id, patch);
        await addEvent(t.id, viewer.id, "escalated", target && target !== prev
          ? ev(`Employee says it's not fixed; escalated to ${nameOf(members, target)}: ${short(reason)}`, `قال الموظف إن المشكلة لم تُحل؛ صُعّدت إلى ${nameOf(members, target)}: ${short(reason)}`)
          : ev(`Employee says it's not fixed: ${short(reason)}`, `قال الموظف إن المشكلة لم تُحل: ${short(reason)}`));
        const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
        if (target && target !== prev) {
          await IT.notify("escalated", fresh, ctx, [ctx.assignee && ctx.assignee.email, ctx.supportCc], { text: reason, by: me.name }, "escalated");
          const pu = members.find(m => m.id === prev);
          if (pu) await IT.notify("reopened", fresh, ctx, pu.email, { text: reason, to: nameOf(members, target) });
        } else {
          await IT.notify("reopened", fresh, ctx, [(ctx.assignee && ctx.assignee.email) || ctx.fallback, ctx.supportCc], { text: reason });
        }
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }

      if (action === "approve" || action === "reject") {
        if (t.approval_state !== "pending") return fail(res, 400, "This request isn't waiting for approval.");
        if (!(t.approver_id === viewer.id || isLead(role))) return fail(res, 403, "Only the approver or the IT manager can decide.");
        if (t.requester_id === viewer.id && !isLead(role)) return fail(res, 403, "You can't approve your own request.");
        const reason = str(body.reason, 1000).trim();
        if (action === "approve") {
          await patchTicket(t.id, { approval_state: "approved", approver_id: viewer.id, approval_decided_at: nowIso(), status: t.assignee_id ? "Assigned" : "New" });
          await addEvent(t.id, viewer.id, "approved", ev(`Approved by ${me.name}`, `وافق ${me.name}`));
        } else {
          await patchTicket(t.id, { approval_state: "rejected", approver_id: viewer.id, approval_reason: reason || null, approval_decided_at: nowIso(), status: "Rejected", closed_at: nowIso() });
          await addEvent(t.id, viewer.id, "rejected", ev(`Rejected by ${me.name}` + (reason ? ": " + short(reason) : ""), `رفض ${me.name}` + (reason ? ": " + short(reason) : "")));
        }
        const fresh = await getTicketRow(t.id), ctx = await emailCtx(fresh);
        if (action === "approve") {
          await IT.notify("approved", fresh, ctx, [ctx.requester && ctx.requester.email, ctx.supportCc]);
          // The category's technician now owns an approved request: tell them it's theirs.
          if (ctx.assignee) await IT.notify("assigned", fresh, ctx, ctx.assignee.email, { how: ev(`Approved by ${me.name}. You can start now.`, `وافق ${me.name}. يمكنك البدء الآن.`) });
        }
        else await IT.notify("rejected", fresh, ctx, [ctx.requester && ctx.requester.email, ctx.supportCc], { text: reason });
        return res.status(200).json({ ticket: await shapedOne(viewer, role, t.id) });
      }
    }

    // ── Admin console ─────────────────────────────────────────
    if (action && action.startsWith("admin-")) {
      if (role !== "admin") return fail(res, 403, "Only admins can change IT Help Desk settings.");
      const members = await IT.loadUsers();

      if (action === "admin-save-settings") {
        const values = body.values || {};
        const rows = Object.entries(values).map(([key, v]) => ({ key, value: cleanSetting(key, v, members), updated_at: nowIso() }));
        const cur = await IT.loadSettings(), next = { ...cur };
        for (const r of rows) next[r.key] = r.value;
        // The matrix must have one row per impact answer and one column per urgency answer, using existing priorities.
        if (["prio", "impacts", "urgencies", "matrix"].some(k => k in values)) {
          const pk = Object.keys(next.prio), m = next.matrix;
          if (!Array.isArray(m) || m.length !== next.impacts.length || m.some(r => r.length !== next.urgencies.length || r.some(p => !pk.includes(p))))
            return fail(res, 400, "The priority matrix must match the impact and urgency answers and use existing priority levels.");
        }
        // Priority levels / custom statuses that tickets still use can't be removed.
        const tickets = check(await supabase.from("tickets").select("id, priority, status")) || [];
        for (const p of Object.keys(cur.prio).filter(p => !(p in next.prio))) {
          const n = tickets.filter(x => x.priority === p).length;
          if (n) return fail(res, 400, `Can't delete priority ${p} (${(cur.prio[p].n || {}).en || p}): ${n} ${n === 1 ? "ticket still uses" : "tickets still use"} it. Change ${n === 1 ? "it" : "them"} first.`);
        }
        for (const st of IT.customStatuses(cur).filter(k => !(k in next.statuses))) {
          const n = tickets.filter(x => x.status === st).length;
          if (n) return fail(res, 400, `Can't delete the status “${(cur.statuses[st].n || {}).en || st}”: ${n} ${n === 1 ? "ticket is" : "tickets are"} in it. Move ${n === 1 ? "it" : "them"} to another status first.`);
        }
        // An empty choice (e.g. "Escalations go to: first IT manager") is stored by removing the row, which means "use the default".
        // (The settings.value column can't hold an empty value.)
        const empty = rows.filter(r => r.value === null).map(r => r.key), filled = rows.filter(r => r.value !== null);
        if (empty.length) check(await supabase.from("settings").delete().in("key", empty));
        if (filled.length) check(await supabase.from("settings").upsert(filled, { onConflict: "key" }));
      } else if (action === "admin-save-lists") {
        // Add / rename / delete options in the editable dropdown lists. An option still in use can't be deleted.
        const st = await IT.loadSettings();
        const next = {};
        for (const key of IT.LIST_KEYS) {
          const incoming = body.lists && Array.isArray(body.lists[key]) ? body.lists[key] : st.lists[key];
          if (incoming.length > 60) return fail(res, 400, "A list can have at most 60 options.");
          // Existing options keep their id (so devices / people using them stay linked); new ones get a fresh id.
          const known = new Set(st.lists[key].map(o => o.id));
          const kept = new Set(incoming.filter(o => o && known.has(o.id)).map(o => o.id));
          const taken = new Set([...known]), seen = new Set(), out = [];
          for (const o of incoming) {
            const n = bi(o && o.n, 80);
            if (!n.en && !n.ar) return fail(res, 400, "Every option needs a name (English or Arabic).");
            let id = o && kept.has(o.id) && !seen.has(o.id) ? o.id : "";
            if (!id) {
              const base = (n.en || "option").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30) || "option";
              id = base; for (let i = 2; taken.has(id) || seen.has(id); i++) id = base + "_" + i;
            }
            const same = out.find(x => (n.en && x.n.en.toLowerCase() === n.en.toLowerCase()) || (n.ar && x.n.ar === n.ar));
            if (same) return fail(res, 400, `“${n.en || n.ar}” is in the list twice.`);
            taken.add(id); seen.add(id); out.push({ id, n });
          }
          if (!out.length) return fail(res, 400, "Every list needs at least one option.");
          const removed = st.lists[key].filter(o => !seen.has(o.id));
          const [table, col] = IT.LIST_USAGE[key];
          for (const r of removed) {
            let used = (check(await supabase.from(table).select("id").eq(col, r.id)) || []).length;
            // A sector can also be used by a handheld's typed holder (schema.sql section 32; skipped if not run yet).
            if (key === "sectors") { const hh = await supabase.from("assets").select("id").eq("holder_sector", r.id); if (!hh.error) used += (hh.data || []).length; }
            if (used) return fail(res, 400, `Can't delete “${r.n.en || r.n.ar}”: ${used} ${used === 1 ? "item still uses" : "items still use"} it. Change ${used === 1 ? "it" : "them"} first.`);
          }
          next[key] = out;
        }
        check(await supabase.from("settings").upsert([{ key: "lists", value: next, updated_at: nowIso() }], { onConflict: "key" }));
      } else if (action === "admin-save-user") {
        const u = body.user || {};
        const email = str(u.email, 200).trim().toLowerCase(), name = str(u.name, 120).trim();
        if (!name) return fail(res, 400, "Please enter a name.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "Please enter a valid email address.");
        if (!IT.IT_ROLES.includes(u.role)) return fail(res, 400, "Unknown role.");
        const depts = check(await supabase.from("departments").select("id")) || [];
        const dept = u.dept && depts.some(d => d.id === u.dept) ? u.dept : null;
        const manager = u.manager && members.some(m => m.id === u.manager) && u.manager !== u.id ? u.manager : null;
        if (u.sector && !IT.inList(await IT.loadSettings(), "sectors", u.sector)) return fail(res, 400, "Choose a company sector from the list.");
        const row = { email, name, dept_id: dept, manager_id: manager, role: u.role, active: u.active !== false };
        if (u.sector !== undefined) row.sector = u.sector || null;   // left unchanged when not sent
        // "Can receive purchase requests" (section 36): IT team only; written only once the column exists.
        if (u.canReceivePr !== undefined && members.some(m => "can_receive_pr" in m)) row.can_receive_pr = isIT(u.role) && !!u.canReceivePr;
        const clash = members.find(m => m.email.toLowerCase() === email && m.id !== u.id);
        if (clash) return fail(res, 400, "Someone already uses that email.");
        if (u.id) {
          if (!members.some(m => m.id === u.id)) return fail(res, 404, "Person not found.");
          if (u.id === viewer.id && (row.role !== "admin" || !row.active)) return fail(res, 400, "You can't remove your own admin access.");
          check(await supabase.from("users").update(row).eq("id", u.id));
          if (!row.active) await supabase.from("sessions").delete().eq("user_id", u.id);
        } else {
          check(await supabase.from("users").insert(row));
        }
      } else if (action === "admin-save-dept") {
        const d = body.dept || {};
        const name = bi(d.n, 80);
        if (!name.en && !name.ar) return fail(res, 400, "The department needs a name.");
        const row = { name, icon: str(d.icon || "🏢", 8) };
        if (d.id) check(await supabase.from("departments").update(row).eq("id", str(d.id, 40)));
        else {
          const all = check(await supabase.from("departments").select("id, sort")) || [];
          check(await supabase.from("departments").insert({ ...row, id: "d" + Date.now().toString(36), sort: all.reduce((m, x) => Math.max(m, x.sort || 0), 0) + 1 }));
        }
      } else if (action === "admin-delete-dept") {
        const id = str(body.id, 40);
        const usedU = check(await supabase.from("users").select("id").eq("dept_id", id).limit(1)) || [];
        const usedT = check(await supabase.from("tickets").select("id").eq("dept_id", id).limit(1)) || [];
        if (usedU.length || usedT.length) return fail(res, 400, "This department still has people or tickets.");
        check(await supabase.from("departments").delete().eq("id", id));
      } else if (action === "admin-save-category") {
        const c = cleanCategory(body.category || {}, members);
        if (c.id) {
          check(await supabase.from("categories").update(c).eq("id", c.id));
        } else {
          const cats = check(await supabase.from("categories").select("id, sort")) || [];
          c.id = "c" + Date.now().toString(36);
          c.sort = cats.reduce((mx, x) => Math.max(mx, x.sort || 0), 0) + 1;
          check(await supabase.from("categories").insert(c));
        }
      } else if (action === "admin-toggle-category") {
        check(await supabase.from("categories").update({ active: !!body.active }).eq("id", str(body.id, 60)));
      } else if (action === "admin-reorder-categories") {
        const ids = Array.isArray(body.ids) ? body.ids : [];
        for (let i = 0; i < ids.length; i++) check(await supabase.from("categories").update({ sort: i }).eq("id", str(ids[i], 60)));
      } else if (action === "admin-delete-category") {
        const used = check(await supabase.from("tickets").select("id").eq("category_id", str(body.id, 60)).limit(1)) || [];
        if (used.length) return fail(res, 400, "This category already has tickets, so it can only be hidden.");
        check(await supabase.from("categories").delete().eq("id", str(body.id, 60)));
      } else if (action === "admin-save-canned") {
        const it = body.item || {};
        const row = { title: bi(it.l, 80), body: bi(it.t, 2000) };
        if (!row.title.en && !row.title.ar) return fail(res, 400, "The reply needs a title.");
        if (it.id) check(await supabase.from("canned_replies").update(row).eq("id", it.id));
        else check(await supabase.from("canned_replies").insert({ ...row, sort: Date.now() % 100000 }));
      } else if (action === "admin-delete-canned") {
        check(await supabase.from("canned_replies").delete().eq("id", str(body.id, 60)));
      } else if (action === "admin-save-kb") {
        const a = body.article || {};
        const lines = x => (Array.isArray(x) ? x : []).map(s => str(s, 500).trim()).filter(Boolean).slice(0, 30);
        const row = { title: bi(a.t, 200), category_id: str(a.cat, 60) || null, steps: { en: lines(a.body && a.body.en), ar: lines(a.body && a.body.ar) }, updated_at: nowIso() };
        if (!row.title.en && !row.title.ar) return fail(res, 400, "The article needs a title.");
        if (a.id) check(await supabase.from("kb_articles").update(row).eq("id", a.id));
        else {
          const all = check(await supabase.from("kb_articles").select("id")) || [];
          const n = all.reduce((mx, x) => Math.max(mx, parseInt(String(x.id).replace(/\D/g, ""), 10) || 0), 0) + 1;
          check(await supabase.from("kb_articles").insert({ ...row, id: "KB-" + String(n).padStart(2, "0"), views: 0 }));
        }
      } else if (action === "admin-delete-kb") {
        check(await supabase.from("kb_articles").delete().eq("id", str(body.id, 40)));
      } else {
        return fail(res, 400, "Unknown action");
      }
      // Weekly report: record what the admin changed.
      try {
        const nm = o => (o && (o.en || o.ar)) || "";
        const SECT = { autoAssign: ["General", "عام"], approvalMode: ["General", "عام"], approverId: ["General", "عام"], escalateTo: ["General", "عام"], employeeEscalateTo: ["General", "عام"],
          kbSuggest: ["General", "عام"], supportCcUpdates: ["General", "عام"], greeting: ["Help Center texts", "نصوص مركز المساعدة"], heroSub: ["Help Center texts", "نصوص مركز المساعدة"],
          prio: ["Priority & questions", "الأولوية والأسئلة"], impacts: ["Priority & questions", "الأولوية والأسئلة"], urgencies: ["Priority & questions", "الأولوية والأسئلة"], matrix: ["Priority & questions", "الأولوية والأسئلة"], statuses: ["Statuses", "الحالات"] };
        const u = body.user || {}, c = body.category || {}, d = body.dept || {};
        const L2 = {
          "admin-save-settings": () => { const ss = [...new Set(Object.keys(body.values || {}).map(k => (SECT[k] || [k, k]).join("|")))].map(x => x.split("|"));
            return ["settings", "edited", null, `Changed settings: ${ss.map(x => x[0]).join(", ")}`, `غيّر الإعدادات: ${ss.map(x => x[1]).join("، ")}`]; },
          "admin-save-lists": () => ["settings", "edited", null, "Changed the dropdown lists", "غيّر القوائم المنسدلة"],
          "admin-save-user": () => u.id ? ["users", "edited", u.email, `Edited person ${u.name} (${u.email}) · role: ${u.role}${u.active === false ? " · turned off" : ""}`, `عدّل بيانات ${u.name} (${u.email}) · الدور: ${u.role}${u.active === false ? " · موقوف" : ""}`]
                                       : ["users", "added", u.email, `Added person ${u.name} (${u.email}) · role: ${u.role}`, `أضاف ${u.name} (${u.email}) · الدور: ${u.role}`],
          "admin-save-dept": () => ["settings", d.id ? "edited" : "added", nm(d.n), `${d.id ? "Edited" : "Added"} department ${nm(d.n)}`, `${d.id ? "عدّل" : "أضاف"} الإدارة ${d.n && d.n.ar || nm(d.n)}`],
          "admin-delete-dept": () => ["settings", "deleted", body.id, `Deleted department ${body.id}`, `حذف الإدارة ${body.id}`],
          "admin-save-category": () => ["settings", "edited", c.id, `Saved category ${nm(c.n)}`, `حفظ الفئة ${c.n && c.n.ar || nm(c.n)}`],
          "admin-toggle-category": () => ["settings", "edited", body.id, `${body.active ? "Showed" : "Hid"} category ${body.id}`, `${body.active ? "أظهر" : "أخفى"} الفئة ${body.id}`],
          "admin-reorder-categories": () => ["settings", "edited", null, "Reordered the categories", "أعاد ترتيب الفئات"],
          "admin-delete-category": () => ["settings", "deleted", body.id, `Deleted category ${body.id}`, `حذف الفئة ${body.id}`],
          "admin-save-canned": () => ["settings", "edited", null, `Saved canned reply ${nm((body.item || {}).l)}`, `حفظ الرد الجاهز ${nm((body.item || {}).l)}`],
          "admin-delete-canned": () => ["settings", "deleted", null, "Deleted a canned reply", "حذف ردًا جاهزًا"],
          "admin-save-kb": () => ["settings", "edited", (body.article || {}).id, `Saved knowledge-base article ${nm((body.article || {}).t)}`, `حفظ مقالة المعرفة ${nm((body.article || {}).t)}`],
          "admin-delete-kb": () => ["settings", "deleted", body.id, `Deleted knowledge-base article ${body.id}`, `حذف مقالة المعرفة ${body.id}`],
        }[action];
        if (L2) { const [area, act, ref, en, ar] = L2(); await IT.logActivity(viewer.id, area, act, ref, en, ar); }
      } catch (e) { console.error("admin log:", e.message); }
      return res.status(200).json(await IT.loadConfig(viewer));
    }

    return fail(res, 400, "Unknown action");
  } catch (err) {
    if (err instanceof SetupRequired) {
      console.error("app.js setup required:", err.message);
      return res.status(503).json({ error: "The database needs updating: run the latest schema.sql in the Supabase SQL Editor. (" + err.message + ")", code: "setup_required" });
    }
    console.error("app.js error:", action, err.message);
    return fail(res, err.message && /needs|must|Exactly|Unknown|Every|There must|There can|Between/.test(err.message) ? 400 : 500, err.message);
  }
};
