// api/_stock.js — Stock register and purchase requests (not an endpoint).
// Mirrors the "IT Stock" and "IT Purchase Request" sheets:
//   • Stock: category, item, brand/model, quantity, minimum level, status, notes.
//     Status rule (same as the sheet): qty ≤ 0 → Out of Stock; qty ≤ minimum → Low Stock; else In Stock.
//     Every quantity change is logged in stock_movements (who, how many, why).
//   • Purchase requests: numbered lines (item, product link, quantity, unit price EGP, total), grand total,
//     Submitted by / Approved by with dates. Workflow: draft → submitted → approved/rejected → ordered → received.
//     Receiving adds the quantities of lines linked to stock items.
const { supabase } = require("./_db");
const IT = require("./_core");
const { sendEmail, SEP } = require("./_email");
const { check, str, isIT, isLead, itRoleOf } = IT;

const nowIso = () => new Date().toISOString();
const ms = ts => (ts ? new Date(ts).getTime() : null);
const bad = (error, status = 400) => ({ status, body: { error } });
const int = v => (typeof v === "number" ? v : parseFloat(String(v == null ? "" : v).trim()));
const stockStatus = (q, min) => (q <= 0 ? "out" : min != null && q <= min ? "low" : "in");
const money = n => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function shapeItem(r, serials) {
  const min = r.min_level == null ? null : Number(r.min_level);
  return { id: r.id, category: r.category, name: r.name, model: r.model || "", quantity: Number(r.quantity), min,
    serials: (serials || []).filter(x => x.item_id === r.id).sort((a, b) => new Date(a.added_at) - new Date(b.added_at)).map(x => ({ id: x.id, serial: x.serial })),
    notes: r.notes || "", status: stockStatus(Number(r.quantity), min), created: ms(r.created_at), updated: ms(r.updated_at) };
}
// ── Stock ↔ devices (schema.sql section 34) ───────────────────
// A part taken out for a device is written into the device's history (section 33) and, with a ticket, the ticket's history.
async function deviceHistory(row) { const r = await supabase.from("asset_history").insert(row); if (r.error) console.error("asset history:", r.error.message); }
async function ticketNote(ticketId, actorId, en, ar) {
  await supabase.from("ticket_events").insert({ ticket_id: ticketId, actor_id: actorId, type: "part", detail: JSON.stringify({ en: str(en, 400), ar: str(ar, 400) }) });
}
// How many of an "out" movement are still in the device (taken out minus returned).
async function outstanding(mv) {
  const back = check(await supabase.from("stock_movements").select("change, serials").eq("return_of", mv.id)) || [];
  const n = -mv.change - back.reduce((s, b) => s + b.change, 0);
  const gone = new Set(back.flatMap(b => b.serials || []).map(x => String(x).toLowerCase()));
  return { n, serials: (mv.serials || []).filter(x => !gone.has(String(x).toLowerCase())) };
}

async function listStock() {
  const [rows, serials] = await Promise.all([supabase.from("stock_items").select("*").order("name").then(check), inStockSerials()]);
  return (rows || []).map(r => shapeItem(r, serials));
}
// ── Serial numbers per unit ───────────────────────────────────
async function inStockSerials() { return check(await supabase.from("stock_serials").select("*").eq("in_stock", true)) || []; }
// "SN1, SN2" / one per line → clean list; refuses duplicates in the list or serials already in stock anywhere.
async function takeSerials(list) {
  const raw = (Array.isArray(list) ? list : String(list || "").split(/[\n,;]+/)).map(x => str(x, 80).trim()).filter(Boolean);
  if (raw.length > 500) return { error: "Too many serial numbers at once (500 max)." };
  const seen = new Set();
  for (const x of raw) { if (seen.has(x.toLowerCase())) return { error: `Serial number ${x} is in the list twice.` }; seen.add(x.toLowerCase()); }
  if (raw.length) {
    const taken = (await inStockSerials()).find(x => seen.has(x.serial.toLowerCase()));
    if (taken) { const it = check(await supabase.from("stock_items").select("name").eq("id", taken.item_id).maybeSingle()) || {};
      return { error: `Serial number ${taken.serial} is already in stock (${it.name || "another item"}).` }; }
  }
  return { list: raw };
}
const snTxt = l => l && l.length ? ` (SN: ${l.join(", ")})` : "";
// A draft is private to the person who created it: nobody else (not even the IT manager or an admin) sees it until it's submitted.
const hiddenDraft = (p, viewerId) => p && p.status === "draft" && p.created_by !== viewerId;
async function listPRs(viewerId) {
  const prs = (check(await supabase.from("purchase_requests").select("*").order("created_at", { ascending: false })) || []).filter(p => !hiddenDraft(p, viewerId));
  const lines = prs.length ? check(await supabase.from("purchase_request_lines").select("*").in("pr_id", prs.map(p => p.id))) || [] : [];
  return prs.map(p => {
    const ls = lines.filter(l => l.pr_id === p.id).sort((a, b) => a.line_no - b.line_no).map(l => ({
      name: l.item_name, link: l.product_link || "", qty: Number(l.quantity), price: Number(l.unit_price),
      total: Math.round(Number(l.quantity) * Number(l.unit_price) * 100) / 100, stock: l.stock_item_id || null,
      lineId: l.id, got: l.received_qty == null ? (p.status === "received" ? Number(l.quantity) : 0) : Number(l.received_qty) }));
    return { id: p.id, status: p.status, notes: p.notes || "", createdBy: p.created_by, created: ms(p.created_at),
      submittedBy: p.submitted_by, submitted: ms(p.submitted_at), decidedBy: p.decided_by, decided: ms(p.decided_at),
      decisionNote: p.decision_note || "", ordered: ms(p.ordered_at), receivedBy: p.received_by, received: ms(p.received_at),
      cancelledBy: p.cancelled_by || null, cancelled: ms(p.cancelled_at), cancelNote: p.cancel_note || "", shortNote: p.short_note || "",
      lines: ls, total: Math.round(ls.reduce((s, l) => s + l.total, 0) * 100) / 100 };
  });
}
async function getPR(id) { return check(await supabase.from("purchase_requests").select("*").eq("id", str(id, 40)).maybeSingle()); }

// Every request gets its own running number: PR-00001, PR-00002 … (database sequence, never reused).
// Total of a request (for the Weekly report lines).
async function prTotal(id) {
  const ls = check(await supabase.from("purchase_request_lines").select("quantity, unit_price").eq("pr_id", id)) || [];
  return money(ls.reduce((s, l) => s + Number(l.quantity) * Number(l.unit_price), 0));
}
const prLog = async (viewer, action, id, en, ar) => IT.logActivity(viewer.id, "purchases", action, id, `${id}: ${en} · ${await prTotal(id)} EGP`, `${id}: ${ar} · ${await prTotal(id)} جنيه`);

async function nextRef() {
  return check(await supabase.rpc("next_pr_id"));
}

async function cleanLines(lines) {
  if (!Array.isArray(lines)) return { error: "Add at least one item." };
  const items = (check(await supabase.from("stock_items").select("id")) || []).map(r => r.id);
  const out = [];
  for (const l of lines.slice(0, 50)) {
    const name = str(l && l.name, 150).trim();
    if (!name && !(l && (l.link || l.qty || l.price))) continue;           // skip completely empty rows
    if (!name) return { error: "Every line needs an item name." };
    const link = str(l.link, 500).trim();
    if (link && !/^https?:\/\//i.test(link)) return { error: `Line ${out.length + 1}: the product link must start with http:// or https://` };
    const qty = int(l.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) return { error: `Line ${out.length + 1}: quantity must be a whole number of at least 1.` };
    const price = l.price === "" || l.price == null ? 0 : int(l.price);   // blank = price not known yet
    if (!isFinite(price) || price < 0 || price > 1e9) return { error: `Line ${out.length + 1}: enter a valid unit price.` };
    out.push({ line_no: out.length + 1, item_name: name, product_link: link || null, quantity: qty, unit_price: Math.round(price * 100) / 100,
      stock_item_id: l.stock && items.includes(l.stock) ? l.stock : null });
  }
  if (!out.length) return { error: "Add at least one item." };
  return { lines: out };
}

// ── Emails ────────────────────────────────────────────────────
function prBody(pr, lines, lang) {
  const total = lines.reduce((s, l) => s + l.quantity * Number(l.unit_price), 0);
  const rows = lines.map(l => `${l.line_no}. ${l.item_name} × ${l.quantity} @ ${money(l.unit_price)} = ${money(l.quantity * Number(l.unit_price))} EGP${l.product_link ? `\n   [[link:${l.line_no - 1}:${lang}]]` : ""}`).join("\n");
  return (lang === "ar" ? `طلب الشراء: ${pr.id}\n\n${rows}\n\nالإجمالي: ${money(total)} جنيه` : `Purchase request: ${pr.id}\n\n${rows}\n\nGrand total: ${money(total)} EGP`)
    + (pr.notes ? (lang === "ar" ? `\nملاحظات: ${pr.notes}` : `\nNotes: ${pr.notes}`) : "");
}
async function emailPR(kind, pr, to, extra = {}) {
  const lines = check(await supabase.from("purchase_request_lines").select("*").eq("pr_id", pr.id).order("line_no")) || [];
  const T = {
    submitted: ["طلب شراء بحاجة لموافقتك", "Purchase request needs your approval", `أرسل ${extra.by} طلب الشراء التالي ويحتاج موافقتك. افتح مكتب الدعم ← طلبات الشراء.`, `${extra.by} submitted this purchase request for your approval. Open the Help Desk → Purchase Requests.`],
    approved: ["تمت الموافقة على طلب الشراء", "Purchase request approved", `وافق ${extra.by} على طلب الشراء.`, `${extra.by} approved the purchase request.`],
    rejected: ["تم رفض طلب الشراء", "Purchase request rejected", `رفض ${extra.by} طلب الشراء.${extra.note ? "\nالسبب: " + extra.note : ""}`, `${extra.by} rejected the purchase request.${extra.note ? "\nReason: " + extra.note : ""}`],
    cancelled: ["تم إلغاء طلب الشراء", "Purchase request cancelled", `ألغى ${extra.by} طلب الشراء.${extra.note ? "\nالسبب: " + extra.note : ""}`, `${extra.by} cancelled the purchase request.${extra.note ? "\nReason: " + extra.note : ""}`],
  }[kind];
  const body = `${T[2]}\n\n${prBody(pr, lines, "ar")}` + SEP + `${T[3]}\n\n${prBody(pr, lines, "en")}`;
  const recipients = [...new Set((Array.isArray(to) ? to : [to]).filter(Boolean).map(x => x.toLowerCase()))];
  await Promise.allSettled(recipients.map(r => sendEmail({
    to: r, subject: `[${pr.id}] ${T[1]} / ${T[0]}`, headline: `🧾 ${T[1]} · ${T[0]}`, body,
    link: (process.env.APP_URL || "").replace(/\/+$/, "") + "/", linkLabel: "Open / فتح", kind: "pr_" + kind, ticketId: pr.id,
    links: lines.reduce((a, l) => { a[l.line_no - 1] = l.product_link || ""; return a; }, []),   // index = line_no - 1 (see prBody)
  })));
}

// Returns null when the action isn't a stock / purchase-request action.
async function handle(action, { body, viewer, role, me }) {
  const ACTIONS = ["list-stock", "stock-history", "save-stock-item", "adjust-stock", "add-serials", "remove-serial", "delete-stock-item",
    "asset-parts", "return-part", "link-movement", "list-prs", "save-pr", "submit-pr", "decide-pr", "order-pr", "receive-pr", "close-pr-short", "delete-pr", "cancel-pr"];
  if (!ACTIONS.includes(action)) return null;
  if (!isIT(role)) return bad("Only the IT team can use stock and purchase requests.", 403);

  // ── Stock ──────────────────────────────────────────────────
  if (action === "list-stock") return { body: await listStock() };

  if (action === "stock-history") {
    const rows = check(await supabase.from("stock_movements").select("*").eq("item_id", str(body.id, 40))) || [];
    return { body: rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map(m => ({ id: m.id, change: m.change, after: m.quantity_after, reason: m.reason || "", by: m.actor_id, pr: m.pr_id, ts: ms(m.created_at), serials: m.serials || [],
        asset: m.asset_id || null, ticket: m.ticket_id || null, returnOf: m.return_of || null })) };
  }

  if (action === "save-stock-item") {
    const it = body.item || {};
    const name = str(it.name, 120).trim();
    if (!name) return bad("Enter the item name.");
    if (!IT.inList(await IT.loadSettings(), "stockCategories", it.category)) return bad("Choose a category.");
    let min = null;
    if (it.min !== "" && it.min != null) { min = int(it.min); if (!Number.isInteger(min) || min < 0 || min > 100000) return bad("The minimum level must be a whole number (0 or more)."); }
    const row = { name, category: it.category, model: str(it.model, 120).trim() || null, min_level: min, notes: str(it.notes, 500).trim() || null, updated_at: nowIso() };
    if (body.isNew) {
      const sn = await takeSerials(it.serials != null ? it.serials : it.serial);   // optional: one serial number per unit
      if (sn.error) return bad(sn.error);
      let q = it.quantity === "" || it.quantity == null ? 0 : int(it.quantity);
      if (!Number.isInteger(q) || q < 0 || q > 1000000) return bad("The quantity must be a whole number (0 or more).");
      if (q === 0 && sn.list.length) q = sn.list.length;
      if (sn.list.length > q) return bad(`You entered ${sn.list.length} serial numbers but the quantity is ${q}.`);
      const ins = check(await supabase.from("stock_items").insert({ ...row, quantity: q }).select("id").single());
      if (sn.list.length) check(await supabase.from("stock_serials").insert(sn.list.map(x => ({ item_id: ins.id, serial: x, added_by: viewer.id }))));
      await IT.logActivity(viewer.id, "stock", "added", name, `Added stock item ${name} (quantity ${q})${snTxt(sn.list)}`, `أضاف صنف المخزون ${name} (الكمية ${q})${snTxt(sn.list)}`);
      if (q > 0) await supabase.from("stock_movements").insert({ item_id: ins.id, change: q, quantity_after: q, reason: "Opening stock", actor_id: viewer.id, ...(sn.list.length ? { serials: sn.list } : {}) });
    } else {
      const ex = check(await supabase.from("stock_items").select("id").eq("id", str(it.id, 40)).maybeSingle());
      if (!ex) return bad("Item not found.", 404);
      check(await supabase.from("stock_items").update(row).eq("id", ex.id));   // quantity only changes through "Adjust"
      await IT.logActivity(viewer.id, "stock", "edited", name, `Edited stock item ${name}`, `عدّل صنف المخزون ${name}`);
    }
    return { body: await listStock() };
  }

  if (action === "adjust-stock") {
    const item = check(await supabase.from("stock_items").select("*").eq("id", str(body.id, 40)).maybeSingle());
    if (!item) return bad("Item not found.", 404);
    const change = int(body.change), reason = str(body.reason, 200).trim();
    if (!Number.isInteger(change) || change === 0 || Math.abs(change) > 100000) return bad("Enter how many to add or remove.");
    if (!reason) return bad("Say why (e.g. “Given to Sara”, “Received from supplier”).");
    const after = Number(item.quantity) + change;
    if (after < 0) return bad(`Only ${item.quantity} in stock.`);
    const mine = (await inStockSerials()).filter(x => x.item_id === item.id);
    let moved = [];
    // Optional: the device the items go into / with, and the ticket they're for (taking out only).
    let dev = null, tk = null;
    if (change < 0 && (body.assetId || body.ticketId)) {
      if (body.ticketId) {
        tk = check(await supabase.from("tickets").select("id, title, asset_id").eq("id", str(body.ticketId, 40)).maybeSingle());
        if (!tk) return bad("That ticket doesn't exist.");
      }
      const devId = body.assetId ? str(body.assetId, 40) : (tk && tk.asset_id) || null;
      if (tk && tk.asset_id && devId && tk.asset_id !== devId) return bad("That ticket is about a different device.");
      if (devId) {
        dev = check(await supabase.from("assets").select("id, model, serial").eq("id", devId).maybeSingle());
        if (!dev) return bad("That device doesn't exist (it may have been deleted).");
      }
    }
    if (change > 0) {   // adding: optionally the serial numbers of the new units
      const sn = await takeSerials(body.serials);
      if (sn.error) return bad(sn.error);
      if (sn.list.length > change) return bad(`You entered ${sn.list.length} serial numbers but are adding ${change}.`);
      if (sn.list.length) check(await supabase.from("stock_serials").insert(sn.list.map(x => ({ item_id: item.id, serial: x, added_by: viewer.id }))));
      moved = sn.list;
    } else {            // taking out: which serial numbers are leaving
      const ids = Array.isArray(body.serialIds) ? body.serialIds.map(x => str(x, 40)) : [];
      const pick = mine.filter(x => ids.includes(x.id));
      if (pick.length !== ids.length) return bad("Some of the chosen serial numbers aren't in stock for this item.");
      if (pick.length > -change) return bad(`You chose ${pick.length} serial numbers but are taking out ${-change}.`);
      if (mine.length - pick.length > after) return bad(`${mine.length} units have serial numbers: choose which ${mine.length - after} ${mine.length - after === 1 ? "is" : "are"} leaving.`);
      for (const x of pick) check(await supabase.from("stock_serials").update({ in_stock: false, out_at: nowIso(), out_by: viewer.id, out_reason: reason, ...(dev ? { asset_id: dev.id } : {}) }).eq("id", x.id));
      moved = pick.map(x => x.serial);
    }
    check(await supabase.from("stock_items").update({ quantity: after, updated_at: nowIso() }).eq("id", item.id));
    check(await supabase.from("stock_movements").insert({ item_id: item.id, change, quantity_after: after, reason, actor_id: viewer.id, ...(moved.length ? { serials: moved } : {}),
      ...(dev ? { asset_id: dev.id } : {}), ...(tk ? { ticket_id: tk.id } : {}) }));
    const what = `${item.name} × ${-change}${moved.length ? " (SN " + moved.join(", ") + ")" : ""}`;
    if (dev) await deviceHistory({ asset_id: dev.id, asset_label: dev.model + (dev.serial ? " · SN " + dev.serial : ""), kind: "part_out", note: reason, actor_id: viewer.id, actor_name: viewer.name,
      changes: [{ f: "part", from: null, to: { id: item.id, name: item.name, qty: -change, serials: moved, ticket: tk ? tk.id : null } }] });
    if (tk) await ticketNote(tk.id, viewer.id, `Part used: ${what} (from stock)`, `قطعة مستخدمة: ${what} (من المخزون)`);
    return { body: await listStock() };
  }

  // Link an older "taken out" movement to the device it went into, afterwards (IT only).
  if (action === "link-movement") {
    const mv = check(await supabase.from("stock_movements").select("*").eq("id", str(body.movementId, 40)).maybeSingle());
    if (!mv || mv.change >= 0 || mv.return_of) return bad("Only items taken out of stock can be linked to a device.");
    if (mv.asset_id) return bad("This movement is already linked to a device.");
    const dev = check(await supabase.from("assets").select("id, model, serial").eq("id", str(body.assetId, 40)).maybeSingle());
    if (!dev) return bad("That device doesn't exist (it may have been deleted).");
    const item = check(await supabase.from("stock_items").select("id, name").eq("id", mv.item_id).maybeSingle()) || { id: mv.item_id, name: "(deleted item)" };
    check(await supabase.from("stock_movements").update({ asset_id: dev.id }).eq("id", mv.id));
    if ((mv.serials || []).length) {
      const units = check(await supabase.from("stock_serials").select("id, serial").eq("item_id", mv.item_id).eq("in_stock", false)) || [];
      const want = new Set(mv.serials.map(x => String(x).toLowerCase()));
      for (const u of units) if (want.has(String(u.serial).toLowerCase())) check(await supabase.from("stock_serials").update({ asset_id: dev.id }).eq("id", u.id));
    }
    // Placed in the device's history at the date it was taken out; the note says who linked it.
    await deviceHistory({ asset_id: dev.id, asset_label: dev.model + (dev.serial ? " · SN " + dev.serial : ""), kind: "part_out", actor_id: mv.actor_id, created_at: mv.created_at,
      note: `${mv.reason || ""} (linked to this device afterwards by ${viewer.name})`.trim(), note_ar: `${mv.reason || ""} (رُبط بهذا الجهاز لاحقًا بواسطة ${viewer.name})`.trim(),
      changes: [{ f: "part", from: null, to: { id: item.id, name: item.name, qty: -mv.change, serials: mv.serials || [], ticket: mv.ticket_id || null } }] });
    return { body: { ok: true } };
  }

  // Everything taken out of Stock for one device, with how many are still in it (IT only, like the rest of Stock).
  if (action === "asset-parts") {
    const id = str(body.id, 40);
    const r = await supabase.from("stock_movements").select("*").eq("asset_id", id);
    if (r.error) return { body: [] };                                   // section 34 not run yet
    const outs = (r.data || []).filter(m => m.change < 0), items = check(await supabase.from("stock_items").select("id, name")) || [];
    const list = [];
    for (const m of outs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))) {
      const left = await outstanding(m);
      list.push({ id: m.id, item: m.item_id, name: (items.find(i => i.id === m.item_id) || {}).name || "(deleted item)", qty: -m.change, left: left.n,
        serials: m.serials || [], serialsLeft: left.serials, reason: m.reason || "", ticket: m.ticket_id || null, by: m.actor_id, ts: ms(m.created_at) });
    }
    return { body: list };
  }

  // Return a part from a device to Stock (e.g. an old SSD that still works). Needs a reason.
  if (action === "return-part") {
    const mv = check(await supabase.from("stock_movements").select("*").eq("id", str(body.movementId, 40)).maybeSingle());
    if (!mv || mv.change >= 0 || !mv.asset_id) return bad("That part wasn't taken out for a device.", 404);
    const item = check(await supabase.from("stock_items").select("*").eq("id", mv.item_id).maybeSingle());
    if (!item) return bad("That stock item no longer exists.");
    const reason = str(body.reason, 200).trim(), n = int(body.qty);
    if (!reason) return bad("Say why it's being returned.");
    const left = await outstanding(mv);
    if (!Number.isInteger(n) || n < 1) return bad("Enter how many to return.");
    if (n > left.n) return bad(`Only ${left.n} of this part ${left.n === 1 ? "is" : "are"} still in the device.`);
    const want = Array.isArray(body.serials) ? body.serials.map(x => str(x, 80)) : [];
    if (want.some(x => !left.serials.includes(x))) return bad("Some of the chosen serial numbers aren't in the device.");
    if (want.length > n) return bad(`You chose ${want.length} serial numbers but are returning ${n}.`);
    if (left.serials.length - want.length > left.n - n) return bad(`Choose which serial number${n === 1 ? " is" : "s are"} coming back.`);
    const outUnits = want.length ? (check(await supabase.from("stock_serials").select("id, serial").eq("item_id", item.id).eq("in_stock", false)) || []) : [];
    for (const sn of want) {
      const u = outUnits.filter(x => String(x.serial).toLowerCase() === sn.toLowerCase());
      if (u[0]) check(await supabase.from("stock_serials").update({ in_stock: true, out_at: null, out_by: null, out_reason: null, asset_id: null }).eq("id", u[0].id));
      else check(await supabase.from("stock_serials").insert({ item_id: item.id, serial: sn, added_by: viewer.id }));
    }
    const after = Number(item.quantity) + n;
    check(await supabase.from("stock_items").update({ quantity: after, updated_at: nowIso() }).eq("id", item.id));
    check(await supabase.from("stock_movements").insert({ item_id: item.id, change: n, quantity_after: after, reason, actor_id: viewer.id, asset_id: mv.asset_id, return_of: mv.id, ...(want.length ? { serials: want } : {}) }));
    const dev = check(await supabase.from("assets").select("id, model, serial").eq("id", mv.asset_id).maybeSingle());
    await deviceHistory({ asset_id: mv.asset_id, asset_label: dev ? dev.model + (dev.serial ? " · SN " + dev.serial : "") : null, kind: "part_back", note: reason, actor_id: viewer.id, actor_name: viewer.name,
      changes: [{ f: "part", from: null, to: { id: item.id, name: item.name, qty: n, serials: want, ticket: null } }] });
    return { body: await listStock() };
  }

  // Add serial numbers to units already in stock that don't have one yet (e.g. received from a purchase request).
  if (action === "add-serials") {
    const item = check(await supabase.from("stock_items").select("*").eq("id", str(body.id, 40)).maybeSingle());
    if (!item) return bad("Item not found.", 404);
    const sn = await takeSerials(body.serials);
    if (sn.error) return bad(sn.error);
    if (!sn.list.length) return bad("Type at least one serial number.");
    const have = (await inStockSerials()).filter(x => x.item_id === item.id).length;
    if (have + sn.list.length > Number(item.quantity)) return bad(`Only ${Number(item.quantity) - have} of the ${item.quantity} units in stock have no serial number yet.`);
    check(await supabase.from("stock_serials").insert(sn.list.map(x => ({ item_id: item.id, serial: x, added_by: viewer.id }))));
    await IT.logActivity(viewer.id, "stock", "edited", item.name, `Added serial numbers to ${item.name}${snTxt(sn.list)}`, `أضاف أرقامًا تسلسلية إلى ${item.name}${snTxt(sn.list)}`);
    return { body: await listStock() };
  }

  // Remove a serial number typed by mistake (the unit stays in stock, just without a serial).
  if (action === "remove-serial") {
    const x = check(await supabase.from("stock_serials").select("*").eq("id", str(body.serialId, 40)).maybeSingle());
    if (!x || !x.in_stock) return bad("Serial number not found.", 404);
    const item = check(await supabase.from("stock_items").select("name").eq("id", x.item_id).maybeSingle()) || {};
    check(await supabase.from("stock_serials").delete().eq("id", x.id));
    await IT.logActivity(viewer.id, "stock", "edited", item.name, `Removed serial number ${x.serial} from ${item.name} (correction)`, `أزال الرقم التسلسلي ${x.serial} من ${item.name} (تصحيح)`);
    return { body: await listStock() };
  }

  if (action === "delete-stock-item") {
    if (!isLead(role)) return bad("Only the IT manager or an admin can delete stock items.", 403);
    const goneItem = check(await supabase.from("stock_items").select("name, quantity").eq("id", str(body.id, 40)).maybeSingle());
    check(await supabase.from("stock_items").delete().eq("id", str(body.id, 40)));
    if (goneItem) await IT.logActivity(viewer.id, "stock", "deleted", goneItem.name, `Deleted stock item ${goneItem.name} (had ${goneItem.quantity})`, `حذف صنف المخزون ${goneItem.name} (كان ${goneItem.quantity})`);
    return { body: await listStock() };
  }

  // ── Purchase requests ──────────────────────────────────────
  if (action === "list-prs") return { body: await listPRs(viewer.id) };

  if (action === "save-pr") {
    const p = body.pr || {};
    const cl = await cleanLines(p.lines);
    if (cl.error) return bad(cl.error);
    let notes = str(p.notes, 1000).trim() || null;
    // "Edit & resubmit" on a cancelled request: a NEW request starting from its items. The cancelled one stays as it was.
    let from = null;
    if (!p.id && p.copyOf) {
      from = await getPR(p.copyOf);
      if (!from || hiddenDraft(from, viewer.id)) return bad("Purchase request not found.", 404);
      if (from.status !== "cancelled") return bad("Only a cancelled request can be re-submitted as a new one.");
      if (!isLead(role) && ![from.created_by, from.submitted_by].includes(viewer.id)) return bad("Only the person who made it, the IT manager or an admin can re-submit it.", 403);
      const tag = `↻ Re-submission of cancelled ${from.id} / إعادة تقديم للطلب الملغى ${from.id}`;
      if (!(notes || "").includes(from.id)) notes = str(tag + (notes ? "\n" + notes : ""), 1000);
    }
    let id;
    if (p.id) {
      const pr = await getPR(p.id);
      if (!pr || hiddenDraft(pr, viewer.id)) return bad("Purchase request not found.", 404);
      if (!["draft", "rejected"].includes(pr.status)) return bad("Only drafts or rejected requests can be edited.");
      if (pr.created_by !== viewer.id && !isLead(role)) return bad("Only the person who created it or the IT manager can edit it.", 403);
      id = pr.id;
      check(await supabase.from("purchase_requests").update({ notes, status: "draft", decided_by: null, decided_at: null, decision_note: null, updated_at: nowIso() }).eq("id", id));
      check(await supabase.from("purchase_request_lines").delete().eq("pr_id", id));
    } else {
      id = await nextRef();
      check(await supabase.from("purchase_requests").insert({ id, notes, status: "draft", created_by: viewer.id }));
    }
    check(await supabase.from("purchase_request_lines").insert(cl.lines.map(l => ({ ...l, pr_id: id }))));
    await prLog(viewer, p.id ? "edited" : "added", id, p.id ? "edited" : from ? `created from cancelled ${from.id}` : "created", p.id ? "عُدّل" : from ? `أُنشئ من الطلب الملغى ${from.id}` : "أُنشئ");
    if (from) await prLog(viewer, "resubmitted", from.id, `re-submitted as ${id}`, `أُعيد تقديمه بالرقم ${id}`);
    return { body: { id, prs: await listPRs(viewer.id) } };
  }

  const pr = await getPR(body.id);
  if (!pr || hiddenDraft(pr, viewer.id)) return bad("Purchase request not found.", 404);

  if (action === "submit-pr") {
    if (!["draft", "rejected"].includes(pr.status)) return bad("This request has already been submitted.");
    const n = (check(await supabase.from("purchase_request_lines").select("id").eq("pr_id", pr.id)) || []).length;
    if (!n) return bad("Add at least one item.");
    check(await supabase.from("purchase_requests").update({ status: "submitted", submitted_by: viewer.id, submitted_at: nowIso(),
      decided_by: null, decided_at: null, decision_note: null, updated_at: nowIso() }).eq("id", pr.id));
    const users = await IT.loadUsers();
    const approvers = users.filter(u => u.active !== false && isLead(itRoleOf(u)) && u.id !== viewer.id).map(u => u.email);
    await prLog(viewer, "submitted", pr.id, "submitted for approval", "أُرسل للموافقة");
    await emailPR("submitted", { ...pr, id: pr.id }, approvers, { by: me.name });
    return { body: await listPRs(viewer.id) };
  }

  if (action === "decide-pr") {
    if (!isLead(role)) return bad("Only the IT manager or an admin can approve purchase requests.", 403);
    if (pr.status !== "submitted") return bad("This request isn't waiting for approval.");
    if (pr.submitted_by === viewer.id && role !== "admin") return bad("Another manager or an admin must approve a request you submitted.", 403);
    const approve = !!body.approve, note = str(body.note, 500).trim();
    if (!approve && !note) return bad("Give a reason for rejecting.");
    await prLog(viewer, approve ? "approved" : "rejected", pr.id, approve ? "approved" : "rejected" + (note ? ` (${note})` : ""), approve ? "تمت الموافقة" : "رُفض" + (note ? ` (${note})` : ""));
    check(await supabase.from("purchase_requests").update({ status: approve ? "approved" : "rejected", decided_by: viewer.id, decided_at: nowIso(),
      decision_note: note || null, updated_at: nowIso() }).eq("id", pr.id));
    const users = await IT.loadUsers();
    const to = [pr.submitted_by, pr.created_by].map(id => (users.find(u => u.id === id) || {}).email);
    await emailPR(approve ? "approved" : "rejected", pr, to, { by: me.name, note });
    return { body: await listPRs(viewer.id) };
  }

  // An IT manager / admin can cancel a request that is no longer needed or was approved by mistake —
  // any time before it's received (receiving puts the items in stock). The request keeps its number and history.
  if (action === "cancel-pr") {
    if (!isLead(role)) return bad("Only the IT manager or an admin can cancel purchase requests.", 403);
    if (!["submitted", "approved", "ordered"].includes(pr.status))
      return bad(pr.status === "received" ? "This request was already received into stock, so it can't be cancelled." : pr.status === "cancelled" ? "This request is already cancelled." : "Only submitted, approved or ordered requests can be cancelled (drafts and rejected requests can simply be deleted).");
    const note = str(body.note, 500).trim();
    if (!note) return bad("Give a reason for cancelling.");
    const r = await supabase.from("purchase_requests").update({ status: "cancelled", cancelled_by: viewer.id, cancelled_at: nowIso(), cancel_note: note, updated_at: nowIso() }).eq("id", pr.id);
    if (r.error) return bad("Cancelling needs the latest database update: run schema.sql (section 31) in Supabase, then try again.", 503);
    await prLog(viewer, "cancelled", pr.id, `cancelled (${note})`, `أُلغي (${note})`);
    const users = await IT.loadUsers();
    const to = [pr.submitted_by, pr.created_by].filter(id => id && id !== viewer.id).map(id => (users.find(u => u.id === id) || {}).email);
    await emailPR("cancelled", pr, to, { by: me.name, note });
    return { body: await listPRs(viewer.id) };
  }

  if (action === "order-pr") {
    // An IT manager / admin doesn't need approval: their draft goes straight to "ordered" (Draft → Ordered → Received).
    const direct = isLead(role) && ["draft", "rejected"].includes(pr.status);
    if (!direct && pr.status !== "approved") return bad("Only approved requests can be marked as ordered.");
    if (direct) {
      if (pr.created_by !== viewer.id && !isLead(role)) return bad("Only the person who created it or the IT manager can order it.", 403);
      const n = (check(await supabase.from("purchase_request_lines").select("id").eq("pr_id", pr.id)) || []).length;
      if (!n) return bad("Add at least one item.");
      check(await supabase.from("purchase_requests").update({ status: "ordered", ordered_at: nowIso(), submitted_by: viewer.id, submitted_at: nowIso(),
        decided_by: viewer.id, decided_at: nowIso(), decision_note: "No approval needed (IT manager / admin)", updated_at: nowIso() }).eq("id", pr.id));
      await prLog(viewer, "ordered", pr.id, "ordered from the supplier (no approval needed)", "طُلب من المورد (لا يحتاج موافقة)");
      return { body: await listPRs(viewer.id) };
    }
    check(await supabase.from("purchase_requests").update({ status: "ordered", ordered_at: nowIso(), updated_at: nowIso() }).eq("id", pr.id));
    await prLog(viewer, "ordered", pr.id, "ordered from the supplier", "طُلب من المورد");
    return { body: await listPRs(viewer.id) };
  }

  if (action === "receive-pr") {
    // What arrived goes into stock:
    //  • a line linked to a stock item adds to that item;
    //  • otherwise it's added to the stock item with the same name (if there is one),
    //    or a new stock item is created ("Added from purchase request PR-…", in English and Arabic).
    // With section 35, body.lines = [{ id, qty, serials }] says how many of each line arrived now (a partial
    // delivery leaves the request "Partly received" until the rest arrives); without it, everything left arrives.
    // Each change is logged in the item's quantity history with the request number.
    if (!(await IT.canReceivePR(viewer, role))) return bad("You don't have permission to receive purchase requests. Ask an admin.", 403);
    const partialOk = !(await supabase.from("purchase_request_lines").select("received_qty").limit(1)).error;
    if (!["approved", "ordered", ...(partialOk ? ["partial"] : [])].includes(pr.status)) return bad("Only approved or ordered requests can be received.");
    const lines = (check(await supabase.from("purchase_request_lines").select("*").eq("pr_id", pr.id)) || []).sort((a, b) => a.line_no - b.line_no);
    const left = l => Number(l.quantity) - (partialOk ? Number(l.received_qty || 0) : 0);
    let plan;
    if (partialOk && Array.isArray(body.lines)) {
      plan = [];
      for (const l of lines) {
        const g = body.lines.find(x => x && x.id === l.id) || {};
        const q = g.qty === "" || g.qty == null ? 0 : int(g.qty);
        if (!Number.isInteger(q) || q < 0) return bad(`“${l.item_name}”: the quantity received must be a whole number (0 or more).`);
        if (q > left(l)) return bad(`“${l.item_name}”: only ${left(l)} still to receive.`);
        const sn = (Array.isArray(g.serials) ? g.serials : String(g.serials || "").split(/[\n,;]+/)).map(x => str(x, 80).trim()).filter(Boolean);
        if (sn.length > q) return bad(`“${l.item_name}”: ${sn.length} serial numbers for ${q} unit(s) received.`);
        plan.push({ l, q, sn });
      }
      if (!plan.some(x => x.q > 0)) return bad("Enter how many of at least one item arrived.");
      const all = await takeSerials(plan.flatMap(x => x.sn));   // no repeats, none already in stock
      if (all.error) return bad(all.error);
    } else plan = lines.map(l => ({ l, q: left(l), sn: [] }));
    const settings = await IT.loadSettings();
    const cats = (settings.lists.stockCategories || []).map(c => c.id);
    const newCat = cats.includes("others") ? "others" : cats[cats.length - 1];
    const got = [];
    for (const { l, q, sn } of plan) {
      if (q <= 0) continue;
      let item = l.stock_item_id ? check(await supabase.from("stock_items").select("*").eq("id", l.stock_item_id).maybeSingle()) : null;
      if (!item) {
        const all = check(await supabase.from("stock_items").select("*")) || [];
        item = all.find(x => x.name.trim().toLowerCase() === l.item_name.trim().toLowerCase()) || null;
      }
      if (!item) {
        item = check(await supabase.from("stock_items").insert({ name: l.item_name, category: newCat, quantity: 0, min_level: null,
          notes: `Added from purchase request ${pr.id} / أُضيف من طلب الشراء ${pr.id}`, updated_at: nowIso() }).select("*").single());
      }
      const after = Number(item.quantity) + q;
      check(await supabase.from("stock_items").update({ quantity: after, updated_at: nowIso() }).eq("id", item.id));
      await supabase.from("stock_movements").insert({ item_id: item.id, change: q, quantity_after: after, reason: "Received from " + pr.id, actor_id: viewer.id, pr_id: pr.id, ...(sn.length ? { serials: sn } : {}) });
      if (sn.length) check(await supabase.from("stock_serials").insert(sn.map(x => ({ item_id: item.id, serial: x, added_by: viewer.id }))));
      const upd = { ...(l.stock_item_id ? {} : { stock_item_id: item.id }), ...(partialOk ? { received_qty: Number(l.received_qty || 0) + q } : {}) };   // remember where it went
      if (Object.keys(upd).length) check(await supabase.from("purchase_request_lines").update(upd).eq("id", l.id));
      got.push({ name: l.item_name, q, rest: left(l) - q });
    }
    const done = plan.every(x => left(x.l) - x.q <= 0);
    const what = got.map(x => `${x.name} × ${x.q}`).join(", ");
    if (done) {
      check(await supabase.from("purchase_requests").update({ status: "received", received_by: viewer.id, received_at: nowIso(), updated_at: nowIso() }).eq("id", pr.id));
      await prLog(viewer, "received", pr.id, pr.status === "partial" ? `rest received (${what}); all items now in stock` : "received; items added to stock",
        pr.status === "partial" ? `استُلم الباقي (${what})؛ كل الأصناف في المخزون الآن` : "تم الاستلام وأُضيفت الأصناف للمخزون");
    } else {
      check(await supabase.from("purchase_requests").update({ status: "partial", updated_at: nowIso() }).eq("id", pr.id));
      const rest = plan.filter(x => left(x.l) - x.q > 0).map(x => `${x.l.item_name} × ${left(x.l) - x.q}`).join(", ");
      await prLog(viewer, "received", pr.id, `partly received (${what}); still waiting for ${rest}`, `استلام جزئي (${what})؛ ما زال ينتظر ${rest}`);
    }
    return { body: { prs: await listPRs(viewer.id), items: await listStock() } };
  }

  if (action === "close-pr-short") {
    // A part-delivered request whose remaining items will never arrive: close it with a reason (what arrived stays in stock).
    if (!isLead(role)) return bad("Only the IT manager or an admin can close a partly received request.", 403);
    if (pr.status !== "partial") return bad("Only partly received requests can be closed this way.");
    const note = str(body.note, 500).trim();
    if (!note) return bad("Write why the rest won't arrive.");
    check(await supabase.from("purchase_requests").update({ status: "received", short_note: note, received_by: viewer.id, received_at: nowIso(), updated_at: nowIso() }).eq("id", pr.id));
    await prLog(viewer, "received", pr.id, `closed — the rest won't arrive: ${note}`, `أُغلق — الباقي لن يصل: ${note}`);
    return { body: await listPRs(viewer.id) };
  }

  if (action === "delete-pr") {
    if (!["draft", "rejected"].includes(pr.status)) return bad("Only drafts or rejected requests can be deleted.");
    if (pr.created_by !== viewer.id && !isLead(role)) return bad("Only the person who created it or the IT manager can delete it.", 403);
    const delTotal = await prTotal(pr.id);
    check(await supabase.from("purchase_requests").delete().eq("id", pr.id));
    await IT.logActivity(viewer.id, "purchases", "deleted", pr.id, `${pr.id}: deleted (${pr.status}) · ${delTotal} EGP`, `${pr.id}: حُذف (${pr.status}) · ${delTotal} جنيه`);
    return { body: await listPRs(viewer.id) };
  }
  return null;
}

module.exports = { hiddenDraft, handle, stockStatus };
