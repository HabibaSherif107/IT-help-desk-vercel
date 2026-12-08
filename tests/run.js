// tests/run.js — end-to-end tests for the IT Help Desk API.
//
// Runs the real api/*.js code against a throwaway local PostgreSQL database
// (through a small adapter that mimics the supabase-js calls the app uses),
// fakes Zoho sign-in, and captures emails instead of sending them.
//
//   Needs: PostgreSQL 14+ you can create databases on, and `npm install`.
//   Run:   PGHOST=/var/run/postgresql PGUSER=postgres npm test
//          (standard PG* environment variables pick the server)
//   Add --serve to keep the app running on http://localhost:4321 afterwards
//   (sign in as anyone with: http://localhost:4321/api/auth-login?as=email).
const http = require("http"), fs = require("fs"), path = require("path"), Module = require("module"), { URL } = require("url");
const { Client, Pool, types } = require("pg");
types.setTypeParser(1082, v => v); // return DATE columns as "YYYY-MM-DD" text, like Supabase does
const ROOT = path.join(__dirname, "..");
const DB = "ithd_test_" + process.pid;
const SERVE = process.argv.includes("--serve");
const PORT = 4321;

process.env.APP_URL = `http://localhost:${PORT}`;
process.env.IT_SUPPORT_EMAIL = "support@company.com";
process.env.BOOTSTRAP_ADMIN_EMAILS = "hany@dar.test";
process.env.ALLOWED_EMAIL_DOMAINS = "dar.test";
process.env.ZOHO_ACCOUNTS_URL = "https://zoho.fake";

let pool;
const mails = [];

// ── supabase-js adapter (only what the app uses) ──────────────
const JSONB = { settings: ["value"], departments: ["name"], categories: ["name", "description", "fields"], canned_replies: ["title", "body"], kb_articles: ["title", "steps"], tickets: ["fields"] };
// Like Supabase (PostgREST), a JSON null becomes SQL NULL, also for jsonb columns.
const val = (t, c, v) => v === null || v === undefined ? null : ((JSONB[t] || []).includes(c) || (typeof v === "object" && !(v instanceof Date))) ? JSON.stringify(v) : v;
class Q {
  constructor(t) { this.t = t; this.op = null; this.f = []; this.o = []; this.lim = null; this.one = null; }
  select(cols) { if (!this.op) { this.op = "select"; this.cols = cols || "*"; } else this.ret = cols || "*"; return this; }
  insert(v) { this.op = "insert"; this.rows = [].concat(v); return this; }
  upsert(v, o) { this.op = "upsert"; this.rows = [].concat(v); this.conf = (o && o.onConflict) || "id"; return this; }
  update(v) { this.op = "update"; this.vals = v; return this; }
  delete() { this.op = "delete"; return this; }
  eq(c, v) { this.f.push([c, "=", v]); return this; }
  neq(c, v) { this.f.push([c, "<>", v]); return this; }
  lt(c, v) { this.f.push([c, "<", v]); return this; }
  gte(c, v) { this.f.push([c, ">=", v]); return this; }
  in(c, v) { this.f.push([c, "in", v]); return this; }
  order(c, o) { this.o.push(`"${c}" ${o && o.ascending === false ? "desc" : "asc"}`); return this; }
  limit(n) { this.lim = n; return this; }
  single() { this.one = "single"; return this; }
  maybeSingle() { this.one = "maybe"; return this; }
  where(p) {
    if (!this.f.length) return "";
    return " where " + this.f.map(([c, op, v]) => {
      if (op === "in") { p.push(v); return `"${c}" = any($${p.length})`; }
      p.push(val(this.t, c, v)); return `"${c}" ${op} $${p.length}`;
    }).join(" and ");
  }
  async run() {
    const p = []; let sql;
    if (this.op === "select") {
      const cols = this.cols === "*" ? "*" : this.cols.split(",").map(s => `"${s.trim()}"`).join(", ");
      sql = `select ${cols} from ${this.t}` + this.where(p) + (this.o.length ? " order by " + this.o.join(", ") : "") + (this.lim ? " limit " + this.lim : "");
    } else if (this.op === "insert" || this.op === "upsert") {
      const cols = [...new Set(this.rows.flatMap(r => Object.keys(r)))];
      const vals = this.rows.map(r => "(" + cols.map(c => { p.push(c in r ? val(this.t, c, r[c]) : null); return `$${p.length}`; }).join(", ") + ")");
      sql = `insert into ${this.t} (${cols.map(c => `"${c}"`).join(", ")}) values ${vals.join(", ")}`;
      if (this.op === "upsert") sql += ` on conflict ("${this.conf}") do update set ` + cols.filter(c => c !== this.conf).map(c => `"${c}" = excluded."${c}"`).join(", ");
      if (this.ret) sql += " returning " + (this.ret === "*" ? "*" : this.ret.split(",").map(s => `"${s.trim()}"`).join(", "));
    } else if (this.op === "update") {
      const sets = Object.entries(this.vals).map(([c, v]) => { p.push(val(this.t, c, v)); return `"${c}" = $${p.length}`; });
      if (!sets.length) return { data: null, error: null };
      sql = `update ${this.t} set ${sets.join(", ")}` + this.where(p);
    } else sql = `delete from ${this.t}` + this.where(p);
    try {
      const r = await pool.query(sql, p);
      let data = this.op === "select" || this.ret ? r.rows : null;
      if (this.one) {
        if (data.length > 1 || (this.one === "single" && !data.length)) return { data: null, error: { message: "JSON object requested, multiple (or no) rows returned" } };
        data = data[0] || null;
      }
      return { data, error: null };
    } catch (e) { return { data: null, error: { message: e.message } }; }
  }
  then(a, b) { return this.run().then(a, b); }
}
// Supabase Storage stand-in: files kept in memory, "signed" links served by the test server at /__file.
const storedFiles = new Map();
const fakeStorage = { from: bucket => ({
  upload: async (path, buf, o) => { if (bucket !== "ticket-files") return { data: null, error: { message: "Bucket not found" } };
    if (storedFiles.has(path)) return { data: null, error: { message: "The resource already exists" } };
    storedFiles.set(path, { buf, type: (o && o.contentType) || "application/octet-stream" }); return { data: { path }, error: null }; },
  createSignedUrl: async (path, secs, o) => storedFiles.has(path) ? { data: { signedUrl: `${BASE}/__file?path=${encodeURIComponent(path)}&dl=${encodeURIComponent((o && o.download) || "")}` }, error: null } : { data: null, error: { message: "Object not found" } },
}) };
const fakeSupabase = {
  storage: fakeStorage,
  from: t => new Q(t),
  rpc: async n => { try { return { data: (await pool.query(`select ${n}() as r`)).rows[0].r, error: null }; } catch (e) { return { data: null, error: { message: e.message } }; } },
};
const origLoad = Module._load;
Module._load = function (req) {
  if (req === "@supabase/supabase-js") return { createClient: () => fakeSupabase };
  if (req === "nodemailer") return { createTransport: () => ({ sendMail: async m => { mails.push(m); return {}; } }) };
  return origLoad.apply(this, arguments);
};
// Fake Zoho: the authorization "code" is the email address that signs in.
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).startsWith("https://zoho.fake/oauth/v2/token")) return { json: async () => ({ access_token: "tok:" + new URLSearchParams(opts.body.toString()).get("code") }) };
  if (String(url).startsWith("https://zoho.fake/oauth/user/info")) { const email = opts.headers.Authorization.split("tok:")[1]; return { json: async () => ({ Email: email, Display_Name: email.split("@")[0] }) }; }
  return realFetch(url, opts);
};

// ── Tiny Vercel-like server ───────────────────────────────────
const handlers = { app: require(ROOT + "/api/app.js"), "auth-login": require(ROOT + "/api/auth-login.js"), "auth-callback": require(ROOT + "/api/auth-callback.js"), "auth-logout": require(ROOT + "/api/auth-logout.js") };
function serve() {
  return http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const name = u.pathname.startsWith("/api/") ? u.pathname.slice(5) : null;
    // Test-only shortcut (never in the real app): /api/auth-login?as=email starts a real sign-in for that email.
    if (name === "auth-login" && u.searchParams.get("as")) {
      res.writeHead(302, { "Set-Cookie": "ithd_oauth_state=s; Path=/", Location: `/api/auth-callback?code=${encodeURIComponent(u.searchParams.get("as"))}&state=s` }); return res.end();
    }
    if (handlers[name]) {
      let raw = ""; for await (const c of req) raw += c;
      req.query = Object.fromEntries(u.searchParams); req.body = raw ? JSON.parse(raw) : {};
      res.status = function (c) { this.statusCode = c; return this; };
      res.json = function (o) { this.setHeader("Content-Type", "application/json"); this.end(JSON.stringify(o)); };
      try { await handlers[name](req, res); } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); }
      return;
    }
    if (u.pathname === "/__file") { const f = storedFiles.get(u.searchParams.get("path")); if (!f) { res.statusCode = 404; return res.end("not found"); }
      res.setHeader("Content-Type", f.type); if (u.searchParams.get("dl")) res.setHeader("Content-Disposition", `attachment; filename="${u.searchParams.get("dl")}"`); return res.end(f.buf); }
    if (u.pathname === "/__mails") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(mails.map(m => ({ to: m.to, subject: m.subject, text: m.text, html: m.html })))); }
    // Static files, like Vercel: /vendor/*.js and *.ttf are served as is (only that folder).
    if (/^\/brand\/[\w.-]+\.png$/.test(u.pathname) && fs.existsSync(ROOT + u.pathname)) { res.setHeader("Content-Type", "image/png"); return res.end(fs.readFileSync(ROOT + u.pathname)); }
    if (/^\/vendor\/[\w.-]+\.(js|ttf)$/.test(u.pathname) && fs.existsSync(ROOT + u.pathname)) { res.setHeader("Content-Type", u.pathname.endsWith(".ttf") ? "font/ttf" : "application/javascript"); return res.end(fs.readFileSync(ROOT + u.pathname)); }
    res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(fs.readFileSync(ROOT + "/index.html"));
  }).listen(PORT);
}

// ── Test helpers ──────────────────────────────────────────────
const BASE = `http://localhost:${PORT}`;
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  ✓", name); } else { fail++; console.log("  ✗", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 300)); } };
const jar = {};
async function signIn(email, state = "s1", sendState = "s1") {
  const r = await realFetch(`${BASE}/api/auth-callback?code=${encodeURIComponent(email)}&state=${state}`, { headers: { Cookie: `ithd_oauth_state=${sendState}` }, redirect: "manual" });
  const m = /ithd_session=([^;]+)/.exec((r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie")]).join(";"));
  if (m && m[1]) jar[email] = m[1];
  return r.headers.get("location");
}
async function call(email, action, data) {
  const r = await realFetch(BASE + "/api/app", { method: "POST", headers: { "Content-Type": "application/json", ...(email && jar[email] ? { Cookie: "ithd_session=" + jar[email] } : {}) }, body: JSON.stringify({ action, ...(data || {}) }) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const SUPPORT = "support@company.com";
const supportTicketMails = () => mails.filter(m => m.to === SUPPORT && /New IT ticket/.test(m.subject));

async function tests() {
  console.log("Sign-in");
  let loc = await signIn("hany@dar.test");
  ok(loc === BASE + "/" && jar["hany@dar.test"], "bootstrap admin can sign in");
  ok((await call("hany@dar.test", "bootstrap")).body.me.role === "admin", "…and is an admin");
  ok((await signIn("stranger@gmail.com")) === BASE + "/?error=not_registered", "email outside allowed domains is refused");
  ok((await signIn("habiba@dar.test", "s1", "other")) === BASE + "/?error=expired", "forged/expired sign-in (state mismatch) is refused");
  await signIn("habiba@dar.test"); await signIn("karim@dar.test"); await signIn("omar@dar.test"); await signIn("mona@dar.test");
  let r = await call("habiba@dar.test", "bootstrap");
  ok(r.status === 200 && r.body.me.role === "requester", "company-domain user is created as an employee on first sign-in");
  ok(r.body.cats.map(c => c.n.en).join("|") === "Request Hardware|Internet & Connectivity|Email & Accounts|New Software / License Purchase|New Joiner / Leaver|Something Else", "the six categories are seeded in order");
  ok(r.body.people.every(p => p.email === undefined) && r.body.supportEmail === undefined && r.body.canned.length === 0, "employees don't receive emails of others, support address or canned replies");
  ok((await call(null, "bootstrap")).status === 401, "not signed in → 401");

  console.log("Admin: people & departments");
  const people = async () => Object.fromEntries((await call("hany@dar.test", "bootstrap")).body.people.map(p => [p.email, p]));
  let P = await people();
  const save = (email, patch) => call("hany@dar.test", "admin-save-user", { user: { ...P[email], dept: P[email].dept, manager: P[email].manager, ...patch } });
  ok((await call("habiba@dar.test", "admin-save-user", { user: { ...P["habiba@dar.test"], role: "admin" } })).status === 403, "employee can't use admin actions");
  ok((await save("karim@dar.test", { role: "agent", dept: "it" })).status === 200, "Karim → IT agent");
  ok((await save("omar@dar.test", { role: "manager", dept: "it" })).status === 200, "Omar → IT manager");
  ok((await save("habiba@dar.test", { dept: "fin", manager: P["mona@dar.test"].id })).status === 200, "Habiba → Finance, manager Mona");
  ok((await save("hany@dar.test", { role: "requester" })).status === 400, "admin can't remove their own admin access");
  r = await call("hany@dar.test", "admin-save-user", { user: { name: "Sara Mostafa", email: "Sara@Dar.test", role: "requester", dept: "hr", active: true } });
  ok(r.status === 200 && r.body.people.some(p => p.email === "sara@dar.test"), "admin adds a person (email stored lowercase)");
  ok((await call("hany@dar.test", "admin-save-user", { user: { name: "Dup", email: "sara@dar.test", role: "requester" } })).status === 400, "duplicate email refused");
  r = await call("hany@dar.test", "admin-save-dept", { dept: { icon: "🧭", n: { en: "Product", ar: "المنتج" } } });
  const prod = Object.entries(r.body.depts).find(([, d]) => d.n.en === "Product");
  ok(prod && prod[1].n.ar === "المنتج", "admin adds a bilingual department");
  ok((await call("hany@dar.test", "admin-delete-dept", { id: "fin" })).status === 400, "department in use can't be deleted");
  ok((await call("hany@dar.test", "admin-delete-dept", { id: prod[0] })).status === 200, "unused department deleted");
  P = await people();

  console.log("Admin: categories & settings");
  r = await call("hany@dar.test", "bootstrap");
  const hw = r.body.cats.find(c => c.id === "hardware");
  r = await call("hany@dar.test", "admin-save-category", { category: { ...hw, owner: P["karim@dar.test"].id } });
  ok(r.body.cats.find(c => c.id === "hardware").owner === P["karim@dar.test"].id, "hardware auto-assigns to Karim");
  r = await call("hany@dar.test", "admin-save-category", { category: { ...hw, owner: P["habiba@dar.test"].id } });
  ok(r.body.cats.find(c => c.id === "hardware").owner === null, "non-IT person can't own a category");
  await call("hany@dar.test", "admin-save-category", { category: { ...hw, owner: P["karim@dar.test"].id } });
  ok((await call("hany@dar.test", "admin-save-settings", { values: { matrix: [["P1"]] } })).status === 400, "invalid priority matrix refused");
  r = await call("hany@dar.test", "admin-save-settings", { values: { greeting: { en: "Hello {name}", ar: "أهلًا {name}" } } });
  ok(r.status === 200 && r.body.greeting.en === "Hello {name}", "settings saved");

  console.log("Tickets — every new ticket emails the support mailbox");
  r = await call("habiba@dar.test", "create-ticket", { ticket: { category_id: "hardware", title: "Laptop screen flickering", description: "Flickers <b>every</b> minute", fields: { device: 0, reason: 2 }, urgency: 2 } });
  const t1 = r.body.ticket;
  ok(r.status === 201 && t1.id === "IT-1001" && t1.status === "Assigned" && t1.assignee === P["karim@dar.test"].id, "IT-1001 created and auto-assigned", r.body);
  ok(mails.some(m => m.to === SUPPORT && m.subject.includes("IT-1001")), "support@company.com received IT-1001");
  ok(mails.some(m => m.to === "habiba@dar.test" && /We received/.test(m.subject)), "employee got a confirmation");
  ok(mails.some(m => m.to === "karim@dar.test" && /assigned/.test(m.subject)), "assignee was notified");
  const sm = mails.find(m => m.to === SUPPORT);
  ok(sm.html.includes("&lt;b&gt;every&lt;/b&gt;") && sm.text.includes("طلب أجهزة") && sm.text.includes("Finance"), "email is escaped, bilingual and shows the department");
  r = await call("habiba@dar.test", "create-ticket", { ticket: { category_id: "newsoft", title: "Acrobat licence", description: "Sign contracts", fields: { app: "Acrobat", why: "Contracts" } } });
  const t2 = r.body.ticket;
  ok(t2.status === "Pending Approval" && t2.approval.by === P["mona@dar.test"].id, "approval goes to the employee's manager (Mona)");
  ok(mails.some(m => m.to === "mona@dar.test" && /approval/.test(m.subject)), "manager got the approval email");
  ok((await call("habiba@dar.test", "create-ticket", { ticket: { category_id: "hardware", title: "x", description: "y", fields: { device: 0 } } })).status === 400, "missing form answer refused");
  ok((await call("habiba@dar.test", "create-ticket", { ticket: { category_id: "other", title: "x", description: "y", link: "javascript:alert(1)" } })).status === 400, "unsafe link refused");
  r = await call("mona@dar.test", "create-ticket", { ticket: { category_id: "network", title: "VPN down", description: "Nobody can connect", fields: { where: 0 }, impact: 3, urgency: 3 } });
  ok(r.body.ticket.priority === "P1" && r.body.ticket.status === "New", "whole company + can't work → P1, unassigned");
  ok(supportTicketMails().length === 3, "support received exactly one email per ticket (3/3)");

  console.log("Visibility & work");
  ok((await call("habiba@dar.test", "list-tickets")).body.length === 2, "employee sees only own tickets");
  ok((await call("mona@dar.test", "list-tickets")).body.length === 2, "manager sees own ticket + the one to approve");
  ok((await call("karim@dar.test", "list-tickets")).body.length === 3, "IT agent sees all tickets");
  ok((await call("mona@dar.test", "reply", { id: t1.id, text: "hi" })).status === 403, "others can't open someone's ticket");
  ok((await call("habiba@dar.test", "update-ticket", { id: t1.id, status: "In Progress" })).status === 403, "employee can't change status");
  await call("karim@dar.test", "reply", { id: t1.id, text: "SECRET note", internal: true });
  ok(!(await call("habiba@dar.test", "list-tickets")).body.find(x => x.id === t1.id).thread.some(m => m.text.includes("SECRET")), "internal notes never reach the employee");
  r = await call("karim@dar.test", "reply", { id: t1.id, text: "Bring it at 10am" });
  ok(r.body.ticket.status === "In Progress" && mails.some(m => m.to === "habiba@dar.test" && /New reply from IT/.test(m.subject)), "public reply → In Progress, employee emailed");
  ok((await call("karim@dar.test", "resolve", { id: t1.id, note: "" })).status === 400, "resolve needs a fix note");
  await call("karim@dar.test", "resolve", { id: t1.id, note: "Replaced cable" });
  ok((await call("habiba@dar.test", "reopen", { id: t1.id })).status === 400, "escalating a resolved ticket needs a message from the employee");
  const nEsc = mails.length;
  r = await call("habiba@dar.test", "reopen", { id: t1.id, text: "Still no network after an hour" });
  ok(r.body.ticket.status === "In Progress" && r.body.ticket.assignee === P["omar@dar.test"].id && r.body.ticket.escalated, "not fixed → employee escalates; the ticket goes to the escalation contact (IT manager)");
  ok(mails.slice(nEsc).some(m => m.to === "omar@dar.test" && /escalated/i.test(m.subject) && m.text.includes("Still no network")) && mails.slice(nEsc).some(m => m.to === "karim@dar.test" && /reopened/.test(m.subject)), "…who is emailed the employee's message; the previous technician is told too");
  await call("omar@dar.test", "resolve", { id: t1.id, note: "Replaced cable again" });
  r = await call("habiba@dar.test", "confirm", { id: t1.id, csat: 5 });
  ok(r.body.ticket.status === "Closed" && !("csat" in r.body.ticket) && (await call("omar@dar.test", "list-tickets")).body.find(x => x.id === t1.id).history.some(h => h.d.en === "Employee closed the ticket"), "employee closes the ticket (no rating step)");

  console.log("Approvals");
  ok((await call("habiba@dar.test", "approve", { id: t2.id })).status === 403, "can't approve own request");
  ok((await call("karim@dar.test", "approve", { id: t2.id })).status === 403, "agent can't approve");
  r = await call("mona@dar.test", "approve", { id: t2.id });
  ok(r.body.ticket.approval.state === "approved" && r.body.ticket.status === "New", "manager approves");
  r = await call("habiba@dar.test", "create-ticket", { ticket: { category_id: "onboard", title: "Leaver", description: "Collect laptop", fields: { kind: 1, l_email: "k.m@dar.test", l_job: "Driver", l_device: "Laptop", l_last: "2026-12-01" } } });
  r = await call("omar@dar.test", "reject", { id: r.body.ticket.id, reason: "Duplicate" });
  ok(r.body.ticket.status === "Rejected", "IT manager can reject with a reason");

  console.log("Turning someone off");
  await save("habiba@dar.test", { active: false, dept: "fin", manager: P["mona@dar.test"].id });
  ok((await call("habiba@dar.test", "bootstrap")).status === 401, "turned-off person is signed out immediately");
  ok((await signIn("habiba@dar.test")) === BASE + "/?error=disabled", "…and can't sign in again");

  console.log("Totals");
  ok(supportTicketMails().length === (await call("karim@dar.test", "list-tickets")).body.length, "support received one email for every ticket");
  const log = (await pool.query("select count(*)::int n from email_log where kind='created_support' and recipient=$1", [SUPPORT])).rows[0].n;
  ok(log === supportTicketMails().length, "every support email is recorded in email_log");

  console.log("Routing by category (technician vs. IT manager)");
  await signIn("sara@dar.test");
  P = await people();
  let cfg = (await call("hany@dar.test", "bootstrap")).body;
  const acc = cfg.cats.find(c => c.id === "account"), hw2 = cfg.cats.find(c => c.id === "hardware");
  await call("hany@dar.test", "admin-save-category", { category: { ...acc, owner: P["omar@dar.test"].id } });
  r = await call("hany@dar.test", "admin-save-category", { category: { ...hw2, notifySupport: false } });
  ok(r.body.cats.find(c => c.id === "hardware").notifySupport === false, "admin turns off the support copy for Hardware");
  let n0 = mails.length;
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "account", title: "Locked out", description: "Too many attempts", fields: { system: 0 } } });
  ok(r.body.ticket.assignee === P["omar@dar.test"].id, "Email & Accounts ticket goes to the IT manager");
  ok(mails.slice(n0).some(m => m.to === "omar@dar.test" && /assigned/.test(m.subject)) && !mails.slice(n0).some(m => m.to === "karim@dar.test"), "…manager is emailed, technician is not");
  n0 = mails.length;
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "hardware", title: "Mouse broken", description: "Left click dead", fields: { device: 3, reason: 2 } } });
  const t5 = r.body.ticket;
  const newMails = mails.slice(n0);
  ok(t5.assignee === P["karim@dar.test"].id && newMails.some(m => m.to === "karim@dar.test"), "Hardware ticket goes to the technician");
  ok(!newMails.some(m => m.to === SUPPORT) && !newMails.some(m => m.to === "omar@dar.test"), "…and neither the support mailbox nor the manager is emailed");

  console.log("Escalation (technician → IT manager)");
  r = await call("hany@dar.test", "admin-save-settings", { values: { escalateTo: P["karim@dar.test"].id } });
  ok(r.body.escalateTo === null && r.body.escalateTarget === P["omar@dar.test"].id, "only a manager/admin can receive escalations; default is the first IT manager");
  ok((await call("sara@dar.test", "escalate", { id: t5.id, reason: "please" })).status === 403, "employee can't escalate");
  ok((await call("karim@dar.test", "escalate", { id: t5.id, reason: " " })).status === 400, "escalating needs a reason");
  n0 = mails.length;
  r = await call("karim@dar.test", "escalate", { id: t5.id, reason: "Needs a purchase approval" });
  ok(r.status === 200 && r.body.ticket.assignee === P["omar@dar.test"].id && r.body.ticket.escalated.reason === "Needs a purchase approval" && r.body.ticket.escalated.from === P["karim@dar.test"].id, "escalated ticket moves to the IT manager with reason and who it came from");
  const esc = mails.slice(n0);
  ok(esc.some(m => m.to === "omar@dar.test" && /escalated to you/.test(m.subject) && m.text.includes("Needs a purchase approval")), "IT manager is emailed with the reason");
  ok(!esc.some(m => m.to === "sara@dar.test"), "employee is not emailed about the escalation");
  ok(!(await call("sara@dar.test", "list-tickets")).body.find(x => x.id === t5.id).thread.some(m => m.text.includes("purchase approval")), "escalation reason stays internal");
  ok((await call("karim@dar.test", "escalate", { id: t5.id, reason: "again" })).status === 403, "once escalated, the technician can't escalate it again (it's with the manager now)");
  // Technicians are watch-only on a colleague's ticket too: internal notes and files only.
  ok((await call("karim@dar.test", "update-ticket", { id: t5.id, priority: "low" })).status === 403, "technician can't change a ticket that's with someone else");
  ok((await call("karim@dar.test", "resolve", { id: t5.id, note: "x" })).status === 403, "technician can't resolve a colleague's ticket");
  ok((await call("karim@dar.test", "update-ticket", { id: t5.id, assignee: P["karim@dar.test"].id })).status === 403, "technician can't take a colleague's ticket for themselves");
  ok((await call("karim@dar.test", "reply", { id: t5.id, text: "Hi Sara" })).status === 403, "technician can't send a public reply on a colleague's ticket");
  r = await call("karim@dar.test", "reply", { id: t5.id, text: "FYI: same issue last month", internal: true });
  ok(r.status === 200, "technician can add an internal note on a colleague's ticket");
  // A ticket the admin assigns straight to someone else is hidden from other technicians.
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Private to Omar", description: "x" } });
  const hid = r.body.ticket.id;
  ok((await call("karim@dar.test", "list-tickets")).body.some(x => x.id === hid), "technicians see unassigned tickets (so they can pick them up)");
  ok((await call("hany@dar.test", "update-ticket", { id: hid, assignee: P["omar@dar.test"].id })).status === 200, "(admin assigns it to someone else)");
  ok(!(await call("karim@dar.test", "list-tickets")).body.some(x => x.id === hid), "a ticket assigned to someone else is not in a technician's list");
  ok((await call("karim@dar.test", "reply", { id: hid, text: "note", internal: true })).status === 403, "…and the technician can't open or act on it directly");
  ok((await call("omar@dar.test", "list-tickets")).body.some(x => x.id === hid) && (await call("hany@dar.test", "list-tickets")).body.some(x => x.id === hid), "IT managers and admins still see it");
  ok((await call("karim@dar.test", "list-tickets")).body.some(x => x.id === t5.id), "a technician still sees a ticket they escalated, to follow it");
  r = await call("omar@dar.test", "update-ticket", { id: hid, assignee: P["karim@dar.test"].id });
  ok((await call("karim@dar.test", "list-tickets")).body.some(x => x.id === hid), "once it's assigned to the technician, they see it");
  r = await call("omar@dar.test", "update-ticket", { id: t5.id, assignee: P["karim@dar.test"].id });
  ok(r.body.ticket.assignee === P["karim@dar.test"].id && mails.some(m => m.to === "karim@dar.test" && m.subject.includes(t5.id) && /assigned/.test(m.subject)), "manager can hand it back; technician is emailed");
  ok((await call("omar@dar.test", "escalate", { id: t5.id, reason: "x" })).status === 403, "once it's back with the technician, the manager can only follow it (no escalating)");

  console.log("Every assignment is emailed and recorded");
  const karimMails = id => mails.filter(m => m.to === "karim@dar.test" && m.subject.includes(id) && /assigned to you/.test(m.subject));
  ok(karimMails(t1.id).length >= 1 && karimMails(t1.id)[0].text.includes("Assigned automatically (category: Request Hardware)"), "auto-assignment email says it was automatic, and why");
  r = await call("karim@dar.test", "create-ticket", { ticket: { category_id: "hardware", title: "My own headset", description: "Mic broken", fields: { device: 4, reason: 2 } } });
  ok(r.body.ticket.assignee === P["karim@dar.test"].id && karimMails(r.body.ticket.id).length === 1, "technician raising a ticket in their own category still gets the assignment email");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Teams camera", description: "Not detected" } });
  const u1 = r.body.ticket;
  r = await call("karim@dar.test", "update-ticket", { id: u1.id, assignee: P["karim@dar.test"].id });
  ok(r.body.ticket.assignee === P["karim@dar.test"].id && karimMails(u1.id).length === 1 && karimMails(u1.id)[0].text.includes("You took this ticket"), "taking a ticket ('Take it') sends the assignment email");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Printer offline", description: "2nd floor" } });
  const u2 = r.body.ticket;
  r = await call("karim@dar.test", "reply", { id: u2.id, text: "Looking at it now" });
  ok(r.body.ticket.assignee === P["karim@dar.test"].id && karimMails(u2.id).length === 1, "replying to an unassigned ticket takes it and sends the assignment email");
  cfg = (await call("hany@dar.test", "bootstrap")).body;
  await call("hany@dar.test", "admin-save-category", { category: { ...cfg.cats.find(c => c.id === "newsoft"), owner: P["karim@dar.test"].id } });
  await call("hany@dar.test", "admin-save-user", { user: { ...P["sara@dar.test"], manager: P["mona@dar.test"].id } });
  await call("hany@dar.test", "admin-save-settings", { values: { approvalMode: "direct_manager" } });
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "newsoft", title: "Visio licence", description: "Org charts", fields: { app: "Visio", why: "HR org charts" } } });
  const ap = r.body.ticket;
  ok(ap.status === "Pending Approval" && karimMails(ap.id).length === 0, "approval request: technician isn't emailed before approval");
  await call("mona@dar.test", "approve", { id: ap.id });
  ok(karimMails(ap.id).length === 1 && karimMails(ap.id)[0].text.includes("Approved by mona"), "after approval the technician gets 'assigned to you'");
  const hist = (await call("karim@dar.test", "list-tickets")).body.find(x => x.id === t1.id).history;
  ok(hist && hist.some(h => h.type === "assigned" && h.d.en.includes("Auto-assigned to karim") && h.d.ar.includes("أُسندت تلقائيًا")), "ticket history records the automatic assignment in both languages");
  ok(hist.some(h => h.type === "resolved") && hist.some(h => h.type === "closed"), "history records resolve and confirm");
  ok((await call("sara@dar.test", "list-tickets")).body.every(x => x.history === undefined), "employees don't receive the internal history");
  const logged = (await pool.query("select count(*)::int n from email_log where kind='assigned' and recipient='karim@dar.test'")).rows[0].n;
  ok(logged === mails.filter(m => m.to === "karim@dar.test" && /assigned to you/.test(m.subject)).length, "every assignment email is recorded in email_log");

  console.log("Running with no support mailbox (IT_SUPPORT_EMAIL empty)");
  process.env.IT_SUPPORT_EMAIL = "";
  await call("hany@dar.test", "admin-save-settings", { values: { supportCcUpdates: true } });
  cfg = (await call("hany@dar.test", "bootstrap")).body;
  ok(cfg.supportEnabled === false && cfg.supportEmail === null, "app reports that there is no support mailbox");
  const noSupport0 = mails.length;
  n0 = mails.length;
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Strange beeping", description: "From the server room" } });
  const un = r.body.ticket;
  ok(un.status === "New" && !un.assignee, "ticket with no category owner stays unassigned");
  ok(mails.slice(n0).some(m => m.to === "omar@dar.test" && /waiting to be assigned/.test(m.subject)), "…and the escalation contact (IT manager) is emailed instead of support");
  n0 = mails.length;
  await call("sara@dar.test", "reply", { id: un.id, text: "It's getting louder" });
  ok(mails.slice(n0).some(m => m.to === "omar@dar.test" && /New reply from the employee/.test(m.subject)), "employee reply on an unassigned ticket goes to the IT manager");
  n0 = mails.length;
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "hardware", title: "Monitor dead", description: "No power", fields: { device: 2, reason: 2 } } });
  const hwT = r.body.ticket;
  ok(mails.slice(n0).some(m => m.to === "karim@dar.test" && /assigned to you/.test(m.subject)) && !mails.slice(n0).some(m => m.to === "omar@dar.test"), "owned category: only the technician is emailed (manager not disturbed)");
  await call("karim@dar.test", "resolve", { id: hwT.id, note: "Replaced power cable" });
  await call("sara@dar.test", "reopen", { id: hwT.id, text: "Screen still black" });
  ok(mails.slice(n0).some(m => m.to === "karim@dar.test" && /reopened/.test(m.subject)), "reopen goes to the assigned technician");
  const after = mails.slice(noSupport0);
  ok(after.length > 0 && !after.some(m => /support@|company\.com/i.test(m.to)), "nothing is sent to any support / company.com address once it's removed");
  process.env.MAIL_FROM_ADDRESS = "it-support@dar.test";
  n0 = mails.length;
  await call("omar@dar.test", "reply", { id: hwT.id, text: "Checking again" });
  ok(mails.slice(n0).length && mails.slice(n0).every(m => /it-support@dar\.test/.test(m.from)), "optional MAIL_FROM_ADDRESS is used as the sender address");
  delete process.env.MAIL_FROM_ADDRESS;

  console.log("Assets (device inventory)");
  ok((await call("sara@dar.test", "list-assets")).status === 403, "employees can't see the inventory");
  ok((await call("sara@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "X", status: "in_stock" } })).status === 403, "employees can't add devices");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Dell Latitude 5440", serial: "SN123", owner: P["sara@dar.test"].id, status: "in_use", purchased: "2024-03-14", hasWarranty: true, warranty: "2025-03-14", notes: "Charger replaced" } });
  const dell = r.body && r.body.find(a => a.model === "Dell Latitude 5440");
  ok(r.status === 200 && dell && /^AS-\d+$/.test(dell.id) && dell.owner === P["sara@dar.test"].id && dell.hasWarranty && dell.warranty === "2025-03-14", "IT agent adds a device; it's numbered automatically (no tag to type)", r.body);
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "monitor", model: "Dell P24", status: "in_stock", hasWarranty: true } });
  ok(r.status === 400 && /warranty/i.test(r.body.error), "'Under warranty' ticked without an end date is refused");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "monitor", model: "Dell P24", status: "in_stock", hasWarranty: false, warranty: "2030-01-01" } });
  const mon = r.body.find(a => a.model === "Dell P24");
  ok(r.status === 200 && mon.hasWarranty === false && mon.warranty === null, "no warranty: any end date is ignored");
  ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "monitor", model: "Bad date", status: "in_stock", hasWarranty: true, warranty: "2026-02-30" } })).status === 400, "impossible date refused");
  ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "spaceship", model: "x", status: "in_stock" } })).status === 400, "unknown device type refused");
  // Handhelds: holder typed by name (English + Arabic, at least 3 names each), no system user; Android specs.
  const hhBase = { type: "handheld", model: "Zebra TC21", serial: "HH-1", status: "in_stock", purchased: "2024-01-10", hasWarranty: true, warranty: "2027-01-10" };
  ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...hhBase, holder: { en: "Ahmed Mohamed", ar: "أحمد محمد هاني" } } })).status === 400, "handheld holder needs at least 3 names");
  ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...hhBase, holder: { en: "Ahmed Mohamed Hany", ar: "" } } })).status === 400, "handheld holder needs the Arabic name too");
  ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...hhBase, holder: { en: "أحمد محمد هاني", ar: "أحمد محمد هاني" } } })).status === 400, "English holder name must be in English letters");
  ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...hhBase, holder: { en: "Ahmed Mohamed Hany", ar: "Ahmed Mohamed Hany" } } })).status === 400, "Arabic holder name must be in Arabic letters");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...hhBase, status: "in_use", owner: P["sara@dar.test"].id, received: "2024-02-01",
    holder: { en: "  Ahmed   Mohamed Hany ", ar: "أحمد محمد هاني", sector: "chipsy" },
    specs: { cpu: "Snapdragon 660", ram: "4 GB", storage: "32 GB", battery: "3735 mAh", androidNow: "Android 10", androidUp: "Android 11", lifetime: "2 years", recommendation: "replace_1y", win11: "yes" } } });
  const hh = r.status === 200 && r.body.find(a => a.model === "Zebra TC21");
  ok(hh && hh.holder.en === "Ahmed Mohamed Hany" && hh.holder.ar === "أحمد محمد هاني" && hh.owner === null && hh.received === "2024-02-01", "handheld saved with typed holder names (no system user), received date kept");
  ok(hh && hh.holder.sector === "chipsy", "handheld holder's sector is saved");
  ok((await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hh, holder: { ...hh.holder, sector: "mars" } } })).status === 400, "unknown handheld sector refused");
  {
    const lists = (await call("hany@dar.test", "bootstrap")).body.lists;
    const rr = await call("hany@dar.test", "admin-save-lists", { lists: { ...lists, sectors: lists.sectors.filter(o => o.id !== "chipsy") } });
    ok(rr.status === 400 && /still use/.test(rr.body.error), "a sector used by a handheld holder can't be deleted from Lists");
  }
  ok(hh && hh.specs.battery === "3735 mAh" && hh.specs.androidNow === "Android 10" && hh.specs.androidUp === "Android 11" && hh.specs.recommendation === "replace_1y" && !hh.specs.win11, "handheld specs: battery + current / upgradeable Android, no Windows 11 field");
  ok((await call("karim@dar.test", "allocate-asset", { id: hh.id, to: P["sara@dar.test"].id })).status === 400, "handhelds aren't handed over through Allocate");
  {
    await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hh, holder: { en: "Mahmoud Ali Hassan", ar: "محمود علي حسن", sector: "chipsy" }, specs: { ...hh.specs, ram: "6 GB" } } });
    const hx = (await call("karim@dar.test", "asset-history", { id: hh.id })).body;
    const ho = hx.find(h => h.kind === "handover" && h.changes[0].from), edx = hx.find(h => h.kind === "edited");
    ok(ho && ho.changes[0].from.ar === "أحمد محمد هاني" && ho.changes[0].to.en === "Mahmoud Ali Hassan", "handheld history: typed holder → new typed holder, names kept in both languages");
    ok(edx && edx.changes.some(c => c.f === "spec.ram" && c.from === "4 GB" && c.to === "6 GB"), "handheld history: spec change RAM 4 GB → 6 GB");
    ok(hx[hx.length - 1].kind === "added", "history starts with Added");
  }
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hh, holder: null, status: "in_stock" } });
  const hh2 = r.body.find(a => a.id === hh.id);
  ok(hh2.holder === null && hh2.received === null, "clearing the holder returns the handheld to stock without a received date");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hh, type: "monitor" } });
  const hh3 = r.body.find(a => a.id === hh.id);
  ok(hh3.holder === null && hh3.specs === null, "changing a handheld to another type clears its holder name and handheld specs");
  await call("hany@dar.test", "delete-asset", { id: hh.id, reason: "test cleanup" });
  ok(dell.location === "" && dell.received === null, "a new device starts with no location and no received date");
  await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Spare ThinkPad", status: "in_stock" } });
  const spare = (await call("karim@dar.test", "list-assets")).body.find(a => a.model === "Spare ThinkPad");
  cfg = (await call("sara@dar.test", "bootstrap")).body;
  ok(cfg.myAssets.length === 1 && cfg.myAssets[0].id === dell.id && cfg.assetTypes.laptop.ar === "لابتوب", "employee sees only their own device (for the ticket form)");
  n0 = mails.length;
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "hardware", title: "Laptop overheating", description: "Fan loud", fields: { device: 0, reason: 2 }, asset_id: dell.id } });
  const at = r.body.ticket;
  ok(r.status === 201 && at.asset === dell.id, "employee links a ticket to their own device");
  ok(mails.slice(n0).some(m => m.to === "karim@dar.test" && m.text.includes("Device: Laptop · Dell Latitude 5440 · SN SN123") && m.text.includes("الجهاز: لابتوب")), "assignment email names the device (type, model, serial) in both languages");
  ok((await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "x", description: "y", asset_id: spare.id } })).status === 400, "employee can't link a device that isn't theirs");
  r = await call("karim@dar.test", "update-ticket", { id: at.id, asset: spare.id });
  ok(r.body.ticket.asset === spare.id && r.body.ticket.history.some(h => h.type === "asset" && h.d.en === "Device → Spare ThinkPad"), "IT can change the ticket's device; History names the model");
  ok((await call("karim@dar.test", "update-ticket", { id: at.id, asset: "NOPE-1" })).status === 400, "unknown device refused");
  await call("karim@dar.test", "update-ticket", { id: at.id, asset: dell.id });
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...dell, owner: null, status: "repair", hasWarranty: false } });
  const dell2 = r.body.find(a => a.id === dell.id);
  ok(dell2.status === "repair" && dell2.owner === null && dell2.hasWarranty === false && dell2.warranty === null, "IT edits a device (taken in for repair, warranty unticked)");
  ok((await call("karim@dar.test", "delete-asset", { id: spare.id })).status === 403, "agents can't delete devices");
  ok((await call("omar@dar.test", "delete-asset", { id: mon.id, reason: "Added by mistake" })).status === 403, "IT managers can't delete devices (admins only)");
  ok((await call("hany@dar.test", "delete-asset", { id: mon.id, reason: "Added by mistake", viewAs: "manager" })).status === 403, "…nor an admin previewing as IT manager");
  ok((await call("hany@dar.test", "delete-asset", { id: mon.id })).status === 400 && (await call("hany@dar.test", "delete-asset", { id: mon.id, reason: "  x " })).status === 400, "deleting needs a reason");
  ok((await call("hany@dar.test", "delete-asset", { id: dell.id, reason: "Old" })).status === 400, "a device with tickets can't be deleted (retire it instead)");
  r = await call("hany@dar.test", "delete-asset", { id: mon.id, reason: "Added by mistake" });
  ok(r.status === 200 && !r.body.some(a => a.id === mon.id), "admin deletes an unused device with a reason");
  {
    const mh = (await call("hany@dar.test", "asset-history", { id: mon.id })).body;
    ok(mh[0].kind === "deleted" && mh[0].note === "Added by mistake" && mh[0].byName === "hany" && mh.some(h => h.kind === "added"), "a deleted device's history is kept, ending with who deleted it and why");
    ok((await call("sara@dar.test", "asset-history", { id: dell.id })).status === 403, "only IT can see device history");
    const dl = (await call("karim@dar.test", "list-deleted-assets")).body;
    ok(dl.some(d => d.id === mon.id && d.reason === "Added by mistake" && d.byName === "hany" && /Dell P24/.test(d.label)), "Deleted card: the deleted device is listed with who deleted it and why");
    ok((await call("sara@dar.test", "list-deleted-assets")).status === 403, "only IT can list deleted devices");
    const dh = (await call("karim@dar.test", "asset-history", { id: dell.id })).body;
    const ed = dh.find(h => h.kind === "edited"), ret = dh.find(h => h.kind === "returned");
    ok(ed && ed.changes.some(c => c.f === "status" && c.from === "in_use" && c.to === "repair") && ed.changes.some(c => c.f === "warranty" && c.from === "2025-03-14" && c.to === "none"), "history: an edit lists each changed field, before → after");
    ok(ret && ret.changes[0].f === "holder" && ret.changes[0].from.en === "Sara Mostafa" && ret.changes[0].to === null, "history: taking the device back from Sara is recorded with her name");
  }

  // ── Location & received date ─────────────────────────────────
  ok(cfg.assetLocations.kafr_el_sheikh.en === "Kafr El Sheikh" && cfg.assetLocations.beheira.ar === "البحيرة / دمنهور" && Object.keys(cfg.assetLocations).length === 4, "the four sites come with the app config (English & Arabic)");
  const dl = (await call("karim@dar.test", "list-assets")).body.find(a => a.id === dell.id);
  ok((await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...dl, location: "Cairo" } })).status === 400, "only listed locations are accepted");
  ok((await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...dl, owner: P["sara@dar.test"].id, purchased: "2025-03-01", received: "2025-02-01" } })).status === 400, "received date can't be before the purchase date");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...dl, owner: P["sara@dar.test"].id, location: "khorshid", purchased: "2025-03-01", received: "2025-03-10" } });
  let dl2 = r.body.find(a => a.id === dell.id);
  ok(dl2.location === "khorshid" && dl2.received === "2025-03-10" && dl2.purchased === "2025-03-01", "location and received date saved alongside the purchase date");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...dl2, owner: null, status: "in_stock" } });
  dl2 = r.body.find(a => a.id === dell.id);
  ok(dl2.received === null && dl2.location === "khorshid", "returning the device to IT clears the received date (location stays)");

  // ── Company sector ───────────────────────────────────────────
  let PP = await people();
  ok((await call("hany@dar.test", "admin-save-user", { user: { ...PP["sara@dar.test"], sector: "pepsi" } })).status === 400, "only listed company sectors are accepted");
  r = await call("hany@dar.test", "admin-save-user", { user: { ...PP["sara@dar.test"], sector: "chipsy" } });
  PP = await people();
  ok(r.status === 200 && PP["sara@dar.test"].sector === "chipsy", "admin sets Sara's company sector to Chipsy");
  await call("hany@dar.test", "admin-save-user", { user: { id: PP["sara@dar.test"].id, name: PP["sara@dar.test"].name, email: PP["sara@dar.test"].email, dept: PP["sara@dar.test"].dept, role: "requester" } });
  ok((await people())["sara@dar.test"].sector === "chipsy", "saving a person without the sector field keeps their sector");
  cfg = (await call("karim@dar.test", "bootstrap")).body;
  ok(cfg.sectors.shell.en === "Shell" && cfg.sectors.jammy.ar === "جامي" && Object.keys(cfg.sectors).length === 3 && cfg.people.find(p => p.id === PP["sara@dar.test"].id).sector === "chipsy", "sectors (Shell, Chipsy, Jammy) and each person's sector reach the app");

  // ── Allocate / swap ──────────────────────────────────────────
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Lenovo A", status: "in_stock", purchased: "2024-01-01" } });
  const lenA = r.body.find(a => a.model === "Lenovo A");
  ok(lenA.received === null && lenA.owner === null, "nothing is filled in automatically: no holder, no received date");
  r = await call("karim@dar.test", "allocate-asset", { id: lenA.id, to: P["sara@dar.test"].id, location: "abis" });
  let la = r.body.find(a => a.id === lenA.id);
  ok(la.owner === P["sara@dar.test"].id && la.status === "in_use" && la.location === "abis" && la.received === null, "allocate to Sara: received date stays empty when not entered");
  ok((await call("karim@dar.test", "allocate-asset", { id: lenA.id, to: P["sara@dar.test"].id })).status === 400, "can't allocate to the person who already has it");
  ok((await call("sara@dar.test", "allocate-asset", { id: lenA.id, to: null })).status === 403, "employees can't allocate devices");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Lenovo B", owner: P["mona@dar.test"].id, location: "beheira", status: "in_use" } });
  const lenB = r.body.find(a => a.model === "Lenovo B");
  ok((await call("karim@dar.test", "allocate-asset", { id: lenA.id, to: P["mona@dar.test"].id, swapWith: dell.id })).status === 400, "swap only with one of the new holder's own devices");
  r = await call("karim@dar.test", "allocate-asset", { id: lenA.id, to: P["mona@dar.test"].id, swapWith: lenB.id, received: "2026-11-01", location: "beheira", note: "Faulty keyboard" });
  la = r.body.find(a => a.id === lenA.id); const lb = r.body.find(a => a.id === lenB.id);
  ok(la.owner === P["mona@dar.test"].id && la.location === "beheira" && la.received === "2026-11-01", "swap: Lenovo A goes to Mona (Beheira) with the entered date");
  ok(lb.owner === P["sara@dar.test"].id && lb.location === "abis", "swap: Mona's Lenovo B goes to Sara, at Sara's location (Abis)");
  r = await call("karim@dar.test", "asset-history", { id: lenA.id });
  {
    const moves = r.body.filter(h => h.kind === "handover" || h.kind === "returned"), c0 = moves[0].changes.find(c => c.f === "holder");
    ok(moves.length === 2 && c0.from.en === "Sara Mostafa" && c0.to.en === "mona" && moves[0].note === "Faulty keyboard" && moves[1].changes.find(c => c.f === "holder").from === null
      && moves[0].changes.some(c => c.f === "location" && c.to === "beheira"), "device history: IT stock → Sara → Mona, with the note and the new location");
  }
  ok((await call("karim@dar.test", "asset-history", { id: lenB.id })).body[0].note === "Faulty keyboard", "the swapped device's history records the swap too");
  r = await call("karim@dar.test", "allocate-asset", { id: lenA.id, to: null });
  la = r.body.find(a => a.id === lenA.id);
  ok(la.owner === null && la.status === "in_stock" && la.received === null, "return to IT stock: back in stock, received date cleared");

  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "pc", model: "HP ProDesk 400", status: "in_stock" } });
  ok(r.status === 200 && r.body.find(a => a.model === "HP ProDesk 400").type === "pc" && cfg.assetTypes.pc.en === "PC", "PC is a device type");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "pc", model: "Dell OptiPlex 7010", status: "in_stock", specs: { cpu: "Intel Core i5-3470", ram: "4 GB", storage: "500 GB HDD", win11: "no", lifetime: "6 months", recommendation: "retire" } } });
  const opt = r.body.find(a => a.model === "Dell OptiPlex 7010");
  ok(opt.specs && opt.specs.cpu === "Intel Core i5-3470" && opt.specs.win11 === "no" && opt.specs.recommendation === "retire", "PCs have the same specs as laptops");

  // ── Editable dropdown lists & employee priority ─────────────
  let ac = (await call("hany@dar.test", "bootstrap")).body;
  ok(ac.lists && ac.lists.locations.length === 4 && ac.lists.empPriorities.map(o => o.id).join() === "high,medium,low", "admins get the editable lists (starting values)");
  ok((await call("karim@dar.test", "bootstrap")).body.lists === undefined, "only admins get the raw lists");
  ok((await call("omar@dar.test", "admin-save-lists", { lists: ac.lists })).status === 403, "only admins can edit lists");
  let L2 = JSON.parse(JSON.stringify(ac.lists));
  L2.locations.push({ id: "", n: { en: "Alexandria HQ", ar: "الإسكندرية" } });
  L2.locations.find(o => o.id === "abis").n.en = "Abis Factory";
  L2.sectors.find(o => o.id === "shell").n = { en: "Shell Egypt", ar: "شل مصر" };
  L2.sectors.push({ id: "", n: { en: "Shell", ar: "" } });            // its id would clash with the renamed one
  r = await call("hany@dar.test", "admin-save-lists", { lists: L2 });
  const alex = r.body.lists.locations.find(o => o.n.en === "Alexandria HQ");
  ok(r.status === 200 && alex && alex.id === "alexandria_hq" && r.body.assetLocations.abis.en === "Abis Factory", "add an option and rename one (existing id kept, so devices stay linked)");
  ok(r.body.lists.sectors.find(o => o.id === "shell").n.en === "Shell Egypt" && r.body.lists.sectors.find(o => o.n.en === "Shell").id === "shell_2", "a new option never takes an existing option's id");
  ok((await call("hany@dar.test", "admin-save-lists", { lists: { ...r.body.lists, locations: [...r.body.lists.locations, { id: "", n: { en: "khorshid", ar: "" } }] } })).status === 400, "the same name can't be in a list twice");
  L2 = JSON.parse(JSON.stringify(r.body.lists));
  L2.locations = L2.locations.filter(o => o.id !== "abis");
  r = await call("hany@dar.test", "admin-save-lists", { lists: L2 });
  ok(r.status === 400 && /Abis Factory/.test(r.body.error) && /still use/.test(r.body.error), "can't delete a location that devices still use (message says how many)");
  L2 = JSON.parse(JSON.stringify((await call("hany@dar.test", "bootstrap")).body.lists));
  L2.sectors = L2.sectors.filter(o => o.id !== "shell_2"); L2.sectors.find(o => o.id === "shell").n = { en: "Shell", ar: "شل" }; L2.locations = L2.locations.filter(o => o.id !== "alexandria_hq");
  r = await call("hany@dar.test", "admin-save-lists", { lists: L2 });
  ok(r.status === 200 && !r.body.sectors.shell_2 && !r.body.assetLocations.alexandria_hq, "unused options can be deleted");
  ok((await call("hany@dar.test", "admin-save-lists", { lists: { ...L2, empPriorities: [] } })).status === 400, "a list can't be emptied");
  ok((await call("hany@dar.test", "admin-save-lists", { lists: { ...L2, empPriorities: [{ id: "", n: { en: "", ar: "" } }] } })).status === 400, "options need a name");
  L2.assetTypes.push({ id: "", n: { en: "Tablet", ar: "تابلت" } });
  r = await call("hany@dar.test", "admin-save-lists", { lists: L2 });
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "tablet", model: "iPad 10", status: "in_stock" } });
  ok(r.status === 200 && r.body.some(a => a.type === "tablet"), "a newly added device type can be used straight away");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Prio test", status: "in_stock", empPriority: "high" } });
  const pt = r.body.find(a => a.model === "Prio test");
  ok(pt.empPriority === "", "employee priority only applies when the device is assigned to someone");
  ok((await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...pt, owner: P["sara@dar.test"].id, empPriority: "urgent" } })).status === 400, "only listed priorities are accepted");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...pt, owner: P["sara@dar.test"].id, empPriority: "high" } });
  ok(r.body.find(a => a.id === pt.id).empPriority === "high", "employee priority saved for an assigned device");
  r = await call("karim@dar.test", "allocate-asset", { id: pt.id, to: P["mona@dar.test"].id, empPriority: "low" });
  ok(r.body.find(a => a.id === pt.id).empPriority === "low", "allocating sets the new holder's priority");
  r = await call("karim@dar.test", "allocate-asset", { id: pt.id, to: null });
  ok(r.body.find(a => a.id === pt.id).empPriority === "", "returning to IT clears the priority");
  L2 = JSON.parse(JSON.stringify((await call("hany@dar.test", "bootstrap")).body.lists));
  await call("karim@dar.test", "allocate-asset", { id: pt.id, to: P["sara@dar.test"].id, empPriority: "medium" });
  r = await call("hany@dar.test", "admin-save-lists", { lists: { ...L2, empPriorities: L2.empPriorities.filter(o => o.id !== "medium") } });
  ok(r.status === 400 && /1 item still uses/.test(r.body.error), "a priority in use can't be deleted");

  // ── Admin Console saves (General with empty choices, Priority, Statuses, Canned replies) ──
  let gc = (await call("hany@dar.test", "bootstrap")).body;
  r = await call("hany@dar.test", "admin-save-settings", { values: { supportCcUpdates: false, autoAssign: true, approvalMode: "direct_manager", approverId: null, escalateTo: null, kbSuggest: true } });
  ok(r.status === 200 && r.body.autoAssign === true, "General tab saves when Approver / Escalations are left empty (no setup_required error)");
  r = await call("hany@dar.test", "admin-save-settings", { values: { escalateTo: PP["omar@dar.test"].id } });
  ok(r.status === 200 && r.body.escalateTo === PP["omar@dar.test"].id, "…and a chosen escalation contact is saved");
  r = await call("hany@dar.test", "admin-save-settings", { values: { escalateTo: null } });
  ok(r.status === 200 && !r.body.escalateTo, "…and can be cleared again");
  r = await call("hany@dar.test", "admin-save-settings", { values: { prio: { ...gc.prio, P1: { n: { en: "Emergency", ar: "طارئة" }, c: "#FF0000" } }, impacts: gc.impacts, urgencies: gc.urgencies, matrix: gc.matrix } });
  ok(r.status === 200 && r.body.prio.P1.n.en === "Emergency", "Priority & questions tab saves");
  r = await call("hany@dar.test", "admin-save-settings", { values: { statuses: { ...gc.statuses, New: { n: { en: "Just opened", ar: "جديدة" }, c: "#38BDF8" } } } });
  ok(r.status === 200 && r.body.statuses.New.n.en === "Just opened", "Statuses tab saves");
  r = await call("hany@dar.test", "admin-save-canned", { item: { l: { en: "Restart first", ar: "أعد التشغيل" }, t: { en: "Please restart and tell us.", ar: "أعد التشغيل وأخبرنا." } } });
  ok(r.status === 200 && r.body.canned.some(c => c.l.en === "Restart first"), "Canned replies tab saves");

  // ── Admin "View as" preview ──────────────────────────────────
  r = await call("hany@dar.test", "bootstrap", { viewAs: "requester" });
  ok(r.body.me.role === "requester" && r.body.me.realRole === "admin" && r.body.me.viewAs === "requester" && r.body.lists === undefined, "admin can preview as an employee (config is the employee's)");
  ok((await call("hany@dar.test", "list-stock", { viewAs: "requester" })).status === 403, "…and really gets employee access (no stock)");
  const allT = (await call("hany@dar.test", "list-tickets")).body.length, empT = (await call("hany@dar.test", "list-tickets", { viewAs: "requester" })).body;
  ok(empT.length < allT && empT.every(x => x.requester === PP["hany@dar.test"].id || (x.approval && x.approval.by === PP["hany@dar.test"].id)), "…and only sees their own tickets, like an employee");
  ok((await call("hany@dar.test", "list-stock", { viewAs: "agent" })).status === 200 && (await call("hany@dar.test", "admin-save-lists", { viewAs: "agent", lists: {} })).status === 403, "preview as IT agent: stock yes, Admin Console no");
  ok((await call("hany@dar.test", "bootstrap", { viewAs: "manager" })).body.me.role === "manager", "preview as IT manager");
  ok((await call("hany@dar.test", "bootstrap", { viewAs: "superuser" })).body.me.role === "admin", "unknown preview roles are ignored");
  r = await call("karim@dar.test", "bootstrap", { viewAs: "manager" });
  ok(r.body.me.role === "agent" && !r.body.me.viewAs, "non-admins can't use View as to raise their access");
  ok((await call("sara@dar.test", "list-stock", { viewAs: "agent" })).status === 403, "an employee can't preview as IT");

  // ── Laptop specs ─────────────────────────────────────────────
  const specs = { cpu: "Intel Core i5-1135G7", ram: "8 GB", storage: "256 GB SSD", win11: "yes", lifetime: "until 2028", recommendation: "replace_1y", junk: "x" };
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "HP ProBook 450", status: "in_stock", specs } });
  const hp = r.body.find(a => a.model === "HP ProBook 450");
  ok(hp.specs.cpu === "Intel Core i5-1135G7" && hp.specs.ram === "8 GB" && hp.specs.storage === "256 GB SSD" && hp.specs.win11 === "yes" && hp.specs.lifetime === "until 2028" && hp.specs.recommendation === "replace_1y" && !("junk" in hp.specs), "laptop specs saved (processor, RAM, storage, Windows 11, lifetime, recommendation)");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hp, specs: { ...hp.specs, win11: "maybe" } } });
  ok(r.body.find(a => a.id === hp.id).specs.win11 === "", "Windows 11 must be yes / no / not checked");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hp, specs: { ...hp.specs, recommendation: "Buy a Mac" } } });
  ok(r.body.find(a => a.id === hp.id).specs.recommendation === "", "recommendation must be one of: keep / replace within 1 year / retire immediately");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hp, specs: { ...hp.specs, recommendation: "retire" } } });
  ok(r.body.find(a => a.id === hp.id).specs.recommendation === "retire", "“Retire immediately” saved");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "printer", model: "HP LaserJet", status: "in_use", specs } });
  ok(r.body.find(a => a.model === "HP LaserJet").specs === null, "specs are only kept for laptops and PCs");
  r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...hp, type: "desktop" } });
  ok(r.body.find(a => a.id === hp.id).specs === null, "changing a laptop to another type drops its specs");

  // ── Stock register ───────────────────────────────────────────
  ok((await call("sara@dar.test", "list-stock")).status === 403, "employees can't see stock");
  cfg = (await call("karim@dar.test", "bootstrap")).body;
  ok(cfg.stockCategories.cables.en === "Cables & Adapters" && cfg.stockCategories.handhelds.ar === "أجهزة محمولة باليد" && cfg.prStatuses.submitted, "stock categories (from the sheet) and request statuses come with the app config");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "", category: "cables" } })).status === 400, "item name required");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "X", category: "nope" } })).status === 400, "unknown category refused");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "X", category: "cables", quantity: -2 } })).status === 400, "negative quantity refused");
  r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "HDMI cable 2m", category: "cables", model: "Ugreen", quantity: 10, min: 3, notes: "Store room" } });
  let hdmi = r.body.find(i => i.name === "HDMI cable 2m");
  ok(r.status === 200 && hdmi.quantity === 10 && hdmi.min === 3 && hdmi.status === "in", "add a stock item → In Stock");
  await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Toner 85A", category: "spare_parts", quantity: 0 } });
  await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Mouse", category: "accessories", quantity: 2, min: 2 } });
  let list = (await call("karim@dar.test", "list-stock")).body;
  ok(list.find(i => i.name === "Toner 85A").status === "out" && list.find(i => i.name === "Mouse").status === "low", "status rule matches the sheet: 0 → Out of Stock, at/below minimum → Low Stock");
  ok((await call("karim@dar.test", "adjust-stock", { id: hdmi.id, change: -3, reason: "" })).status === 400, "a reason is required for a quantity change");
  ok((await call("karim@dar.test", "adjust-stock", { id: hdmi.id, change: -11, reason: "x" })).status === 400, "can't take out more than is in stock");
  r = await call("karim@dar.test", "adjust-stock", { id: hdmi.id, change: -7, reason: "Given to Sara (Finance)" });
  hdmi = r.body.find(i => i.id === hdmi.id);
  ok(hdmi.quantity === 3 && hdmi.status === "low", "taking 7 out leaves 3 → Low Stock");
  r = await call("karim@dar.test", "save-stock-item", { isNew: false, item: { ...hdmi, quantity: 999, notes: "Shelf B" } });
  ok(r.body.find(i => i.id === hdmi.id).quantity === 3 && r.body.find(i => i.id === hdmi.id).notes === "Shelf B", "editing details never changes the quantity (only Adjust does)");
  r = await call("karim@dar.test", "stock-history", { id: hdmi.id });
  ok(r.body.length === 2 && r.body[0].change === -7 && r.body[0].after === 3 && r.body[0].reason === "Given to Sara (Finance)" && r.body[1].reason === "Opening stock", "every quantity change is logged with who, how many and why");
  const toner = list.find(i => i.name === "Toner 85A");
  ok((await call("karim@dar.test", "delete-stock-item", { id: toner.id })).status === 403, "agents can't delete stock items");

  // ── Stock ↔ devices (Phase 2) ────────────────────────────────
  {
    ok((await call("karim@dar.test", "bootstrap")).body.stockLinks === true && (await call("sara@dar.test", "bootstrap")).body.stockLinks === false, "stock ↔ devices is on for IT once section 34 exists");
    r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "RAM 8GB DDR4", category: "spare_parts", quantity: 3, serials: "R-1, R-2" } });
    const ram = r.body.find(i => i.name === "RAM 8GB DDR4");
    const devs = (await call("karim@dar.test", "list-assets")).body, lap = devs.find(a => a.id === dell.id);
    ok((await call("karim@dar.test", "adjust-stock", { id: ram.id, change: -1, reason: "upgrade", assetId: "AS-NOPE" })).status === 400, "taking out for a device that doesn't exist is refused");
    const other = devs.find(a => a.id !== dell.id && a.status !== "retired");
    ok((await call("karim@dar.test", "adjust-stock", { id: ram.id, change: -1, reason: "upgrade", assetId: other.id, ticketId: at.id })).status === 400, "a ticket about a different device is refused");
    ok((await call("karim@dar.test", "adjust-stock", { id: ram.id, change: -1, reason: "upgrade", ticketId: "IT-NOPE" })).status === 400, "unknown ticket refused");
    const r1 = ram.serials.find(x => x.serial === "R-1");
    r = await call("karim@dar.test", "adjust-stock", { id: ram.id, change: -2, reason: "RAM upgrade", serialIds: [r1.id], ticketId: at.id });
    ok(r.status === 200 && r.body.find(i => i.id === ram.id).quantity === 1, "taking 2 out for a ticket (device comes from the ticket)");
    let parts = (await call("karim@dar.test", "asset-parts", { id: dell.id })).body;
    ok(parts.length === 1 && parts[0].qty === 2 && parts[0].left === 2 && parts[0].serials[0] === "R-1" && parts[0].ticket === at.id && parts[0].name === "RAM 8GB DDR4", "the device's parts list shows it (2, SN R-1, for the ticket)");
    let dh = (await call("karim@dar.test", "asset-history", { id: dell.id })).body;
    ok(dh[0].kind === "part_out" && dh[0].changes[0].to.qty === 2 && dh[0].changes[0].to.ticket === at.id && dh[0].note === "RAM upgrade", "device history: Part from stock");
    const tkh = (await call("karim@dar.test", "list-tickets")).body.find(x => x.id === at.id);
    ok(JSON.stringify(tkh).includes("Part used: RAM 8GB DDR4 × 2 (SN R-1) (from stock)"), "the ticket's history says which part was used");
    const sh = (await call("karim@dar.test", "stock-history", { id: ram.id })).body;
    ok(sh[0].asset === dell.id && sh[0].ticket === at.id, "the stock item's history names the device and ticket");
    ok((await pool.query("select asset_id from stock_serials where serial = 'R-1'")).rows[0].asset_id === dell.id, "the serial-numbered unit remembers which device it's in");
    // Return to stock
    ok((await call("karim@dar.test", "return-part", { movementId: parts[0].id, qty: 1, serials: ["R-1"], reason: "" })).status === 400, "returning needs a reason");
    ok((await call("karim@dar.test", "return-part", { movementId: parts[0].id, qty: 3, reason: "x" })).status === 400, "can't return more than is in the device");
    ok((await call("karim@dar.test", "return-part", { movementId: parts[0].id, qty: 1, serials: ["R-9"], reason: "x" })).status === 400, "can't return a serial that isn't in the device");
    ok((await call("sara@dar.test", "return-part", { movementId: parts[0].id, qty: 1, reason: "x" })).status === 403 && (await call("sara@dar.test", "asset-parts", { id: dell.id })).status === 403, "only IT can see or return parts");
    r = await call("karim@dar.test", "return-part", { movementId: parts[0].id, qty: 1, serials: ["R-1"], reason: "Old module still works" });
    const ram2 = r.body.find(i => i.id === ram.id);
    ok(r.status === 200 && ram2.quantity === 2 && ram2.serials.some(x => x.serial === "R-1"), "returning puts it back in stock, with its serial number");
    parts = (await call("karim@dar.test", "asset-parts", { id: dell.id })).body;
    ok(parts[0].left === 1 && parts[0].serialsLeft.length === 0, "the parts list shows 1 of 2 still in the device");
    dh = (await call("karim@dar.test", "asset-history", { id: dell.id })).body;
    ok(dh[0].kind === "part_back" && dh[0].note === "Old module still works", "device history: Part returned to stock");
    ok((await call("karim@dar.test", "return-part", { movementId: parts[0].id, qty: 1, reason: "spare" })).status === 200 && (await call("karim@dar.test", "asset-parts", { id: dell.id })).body[0].left === 0, "the rest can be returned too (then nothing is left)");
    ok((await call("karim@dar.test", "adjust-stock", { id: ram.id, change: -1, reason: "lost" })).status === 200, "taking out without a device still works (optional)");
    // Link an older take-out to a device afterwards
    let sh2 = (await call("karim@dar.test", "stock-history", { id: ram.id })).body;
    const lost = sh2.find(m => m.change < 0 && !m.asset), linked = sh2.find(m => m.change < 0 && m.asset), back = sh2.find(m => m.change > 0 && m.returnOf);
    ok(lost && lost.id && linked && back, "stock history gives each line its id (so it can be linked)");
    ok((await call("sara@dar.test", "link-movement", { movementId: lost.id, assetId: dell.id })).status === 403, "only IT can link a take-out to a device");
    ok((await call("karim@dar.test", "link-movement", { movementId: lost.id, assetId: "AS-NOPE" })).status === 400, "linking to a device that doesn't exist is refused");
    ok((await call("karim@dar.test", "link-movement", { movementId: linked.id, assetId: dell.id })).status === 400, "a line already linked to a device can't be linked again");
    ok((await call("karim@dar.test", "link-movement", { movementId: back.id, assetId: dell.id })).status === 400, "a return / add line can't be linked");
    r = await call("karim@dar.test", "link-movement", { movementId: lost.id, assetId: dell.id });
    ok(r.status === 200, "IT links an older take-out to a device");
    sh2 = (await call("karim@dar.test", "stock-history", { id: ram.id })).body;
    ok(sh2.find(m => m.id === lost.id).asset === dell.id, "…the stock history now names the device");
    ok((await call("karim@dar.test", "asset-parts", { id: dell.id })).body.some(p => p.id === lost.id && p.left === 1), "…it shows in the device's parts (and can be returned)");
    dh = (await call("karim@dar.test", "asset-history", { id: dell.id })).body;
    ok(dh.some(h => h.kind === "part_out" && /linked to this device afterwards by karim/.test(h.note) && /karim/.test(h.noteAr || h.note_ar || "")), "…and the device history records it, saying it was linked afterwards and by whom");
    ok((await call("karim@dar.test", "link-movement", { movementId: lost.id, assetId: dell.id })).status === 400, "…only once");
    ok(!dh.some(h => h.kind === "ticket"), "ticket updates stay in the ticket's own history, not the device history");
    // Weekly report: a stock line that went to a device can open the device
    const wr = (await call("hany@dar.test", "weekly-report", { from: new Date(Date.now() - 86400000).toISOString(), to: new Date(Date.now() + 86400000).toISOString() })).body;
    ok(wr.entries.some(x => x.area === "stock" && x.go2 && x.go2.k === "asset" && x.go2.id === dell.id), "weekly report: a stock line that went to a device also opens the device");
  }

  // ── Purchase requests ────────────────────────────────────────
  ok((await call("karim@dar.test", "save-pr", { pr: { lines: [] } })).status === 400, "a request needs at least one item");
  ok((await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Cable", qty: 0, price: 5 }] } })).status === 400, "quantity must be at least 1");
  ok((await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Cable", qty: 1, price: 5, link: "javascript:alert(1)" }] } })).status === 400, "product links must be web links");
  r = await call("karim@dar.test", "save-pr", { pr: { notes: "Running low", lines: [
    { name: "HDMI cable 2m", link: "https://example.com/hdmi", qty: 10, price: "150.5", stock: hdmi.id },
    { name: "", link: "", qty: "", price: "" },
    { name: "Toner 85A", qty: 4, price: 1200, stock: toner.id },
    { name: "Laptop stand", qty: 1, price: 0 } ] } });
  const prId = r.body.id;
  let pr = r.body.prs.find(p => p.id === prId);
  ok(prId === "PR-001" && pr.status === "draft", "the first request gets its own running number: PR-001");
  ok(pr.lines.length === 3 && pr.lines[0].total === 1505 && pr.total === 6305, "empty rows skipped; line totals and grand total computed (10×150.50 + 4×1,200 + 0 = 6,305)");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Spare keyboard", qty: 2, price: 300 }] } });
  ok(r.body.id === "PR-002", "the next request gets the next number: PR-002 (never reused)");
  const pr2 = r.body.id;
  ok((await call("mona@dar.test", "save-pr", { pr: { id: prId, lines: [{ name: "x", qty: 1, price: 1 }] } })).status === 403, "non-IT can't touch requests");
  ok((await call("karim@dar.test", "decide-pr", { id: prId, approve: true })).status === 403, "an agent can't approve");
  ok(!(await call("omar@dar.test", "list-prs")).body.some(p => p.id === prId) && !(await call("hany@dar.test", "list-prs")).body.some(p => p.id === prId), "a technician's draft is private: the IT manager and admins don't see it");
  ok((await call("karim@dar.test", "list-prs")).body.some(p => p.id === prId), "…the technician who wrote it does");
  ok((await call("omar@dar.test", "decide-pr", { id: prId, approve: true })).status === 404 && (await call("hany@dar.test", "order-pr", { id: prId })).status === 404
    && (await call("hany@dar.test", "save-pr", { pr: { id: prId, lines: [{ name: "x", qty: 1, price: 1 }] } })).status === 404 && (await call("hany@dar.test", "delete-pr", { id: prId })).status === 404,
    "nobody else can approve, order, edit or delete someone's draft");
  n0 = mails.length;
  r = await call("karim@dar.test", "submit-pr", { id: prId });
  pr = r.body.find(p => p.id === prId);
  const prMails = mails.slice(n0);
  ok(pr.status === "submitted" && pr.submittedBy && pr.submitted, "submitted: records who and when (the sheet's “Submitted By / Date”)");
  ok(prMails.some(m => m.to === "omar@dar.test" && m.subject.includes(prId) && m.text.includes("Grand total: 6,305.00 EGP") && m.text.includes("الإجمالي: 6,305.00 جنيه")) && !prMails.some(m => m.to === "karim@dar.test"), "the IT manager(s) get a bilingual approval email with the items and total");
  ok((await call("karim@dar.test", "save-pr", { pr: { id: prId, lines: [{ name: "x", qty: 1, price: 1 }] } })).status === 400, "a submitted request is locked for editing");
  ok((await call("omar@dar.test", "decide-pr", { id: prId, approve: false })).status === 400, "rejecting needs a reason");
  n0 = mails.length;
  r = await call("omar@dar.test", "decide-pr", { id: prId, approve: true, note: "OK, buy from the usual supplier" });
  pr = r.body.find(p => p.id === prId);
  ok(pr.status === "approved" && pr.decidedBy && pr.decided && pr.decisionNote.startsWith("OK"), "approved: records who and when (the sheet's “Approved By / Date”)");
  ok(mails.slice(n0).some(m => m.to === "karim@dar.test" && m.subject.includes("approved")), "the submitter is emailed the decision");
  ok((await call("karim@dar.test", "delete-pr", { id: prId })).status === 400, "an approved request can't be deleted");
  r = await call("karim@dar.test", "order-pr", { id: prId });
  ok(r.body.find(p => p.id === prId).status === "ordered", "marked as ordered");
  // ── Who may receive (schema.sql section 36): ticked IT people + admins ──
  {
    const bk = (await call("karim@dar.test", "bootstrap")).body, bh = (await call("hany@dar.test", "bootstrap")).body;
    ok(bk.prReceivers === true && bk.me.canReceivePr === false && bh.me.canReceivePr === true, "receiving needs permission: a technician can't by default, an admin always can");
    ok((await call("karim@dar.test", "receive-pr", { id: prId })).status === 403 && (await call("omar@dar.test", "receive-pr", { id: prId })).status === 403, "…so the technician who created it (or the IT manager) can't receive it without the tick");
    const P2 = (await call("hany@dar.test", "bootstrap")).body.people, pk = P2.find(x => x.email === "karim@dar.test"), pm = P2.find(x => x.email === "mona@dar.test"), po = P2.find(x => x.email === "omar@dar.test");
    ok((await call("karim@dar.test", "admin-save-user", { user: { ...pk, canReceivePr: true } })).status === 403, "only an admin can give the permission");
    await call("hany@dar.test", "admin-save-user", { user: { ...pm, canReceivePr: true } });
    ok((await pool.query("select can_receive_pr from users where email = 'mona@dar.test'")).rows[0].can_receive_pr === false, "non-IT people can't be given it");
    await call("hany@dar.test", "admin-save-user", { user: { ...pk, canReceivePr: true } });
    await call("hany@dar.test", "admin-save-user", { user: { ...po, canReceivePr: true } });
    const bk2 = (await call("karim@dar.test", "bootstrap")).body;
    ok(bk2.me.canReceivePr === true && bk2.people.find(x => x.id === PP["karim@dar.test"].id).recvPr === true && bk2.people.find(x => x.id === PP["hany@dar.test"].id).recvPr === true && !bk2.people.find(x => x.id === PP["sara@dar.test"].id).recvPr,
      "after the admin ticks him, the technician can receive; the IT team sees who can receive");
    ok((await call("hany@dar.test", "admin-save-user", { user: { ...pk, canReceivePr: true, name: "karim" } })).status === 200 && (await call("karim@dar.test", "bootstrap")).body.me.canReceivePr === true, "editing the person keeps the tick");
  }
  r = await call("karim@dar.test", "receive-pr", { id: prId });
  ok(r.body.prs.find(p => p.id === prId).status === "received", "marked as received");
  ok(r.body.items.find(i => i.id === hdmi.id).quantity === 13 && r.body.items.find(i => i.id === toner.id).quantity === 4 && r.body.items.find(i => i.id === toner.id).status === "in", "receiving adds linked lines to stock (HDMI 3+10, toner 0+4)");
  const stand = r.body.items.find(i => i.name === "Laptop stand");
  ok(stand && stand.quantity === 1 && stand.category === "others" && stand.notes.includes("Added from purchase request " + prId) && stand.notes.includes("أُضيف من طلب الشراء " + prId), "a line not linked to stock becomes a new stock item, noted in English and Arabic");
  ok((await call("karim@dar.test", "list-prs")).body.find(p => p.id === prId).lines[2].stock === stand.id, "…and the request line now points to that stock item");
  // a later request for an item with the same name adds to it (no duplicate)
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "laptop stand", qty: 2, price: 100 }] } });
  const pr3 = r.body.id;
  await call("karim@dar.test", "submit-pr", { id: pr3 }); await call("omar@dar.test", "decide-pr", { id: pr3, approve: true });
  r = await call("karim@dar.test", "receive-pr", { id: pr3 });
  ok(r.body.items.filter(i => i.name.toLowerCase() === "laptop stand").length === 1 && r.body.items.find(i => i.id === stand.id).quantity === 3, "an unlinked line with the same name as a stock item adds to it (1 + 2 = 3)");
  r = await call("karim@dar.test", "stock-history", { id: stand.id });
  ok(r.body.length === 2 && r.body.every(m => m.pr) && r.body[0].pr === pr3, "each receipt is in the item's history with its request number");
  r = await call("karim@dar.test", "stock-history", { id: hdmi.id });
  ok(r.body[0].change === 10 && r.body[0].reason === "Received from " + prId && r.body[0].pr === prId, "the stock history says which request it came from");
  ok((await call("karim@dar.test", "receive-pr", { id: prId })).status === 400, "can't receive twice");
  ok((await call("omar@dar.test", "submit-pr", { id: pr2 })).status === 404, "a manager can't submit a technician's draft for them");
  await call("karim@dar.test", "submit-pr", { id: pr2 });
  ok((await call("omar@dar.test", "list-prs")).body.some(p => p.id === pr2), "once submitted, the IT manager sees it");
  await pool.query("update purchase_requests set submitted_by = $1 where id = $2", [PP["omar@dar.test"].id, pr2]);   // as if the manager had submitted it
  ok((await call("omar@dar.test", "decide-pr", { id: pr2, approve: true })).status === 403, "a manager can't approve a request they submitted");
  n0 = mails.length;
  r = await call("hany@dar.test", "decide-pr", { id: pr2, approve: false, note: "Too expensive" });
  ok(r.body.find(p => p.id === pr2).status === "rejected" && mails.slice(n0).some(m => m.to === "omar@dar.test" && m.text.includes("Reason: Too expensive")), "admin rejects with a reason; the submitter is emailed it");
  r = await call("karim@dar.test", "save-pr", { pr: { id: pr2, lines: [{ name: "Spare keyboard", qty: 1, price: 250 }] } });
  ok(r.status === 200 && r.body.prs.find(p => p.id === pr2).status === "draft" && r.body.prs.find(p => p.id === pr2).total === 250, "a rejected request can be fixed and goes back to draft");
  r = await call("karim@dar.test", "delete-pr", { id: pr2 });
  ok(r.status === 200 && !r.body.some(p => p.id === pr2), "drafts can be deleted");
  r = await call("omar@dar.test", "delete-stock-item", { id: toner.id });
  ok(r.status === 200 && !r.body.some(i => i.id === toner.id), "IT manager deletes a stock item");
  ok((await call("karim@dar.test", "list-prs")).body.find(p => p.id === prId).lines[1].stock === null, "a deleted stock item is simply unlinked from old requests");

  // ── Editable priorities, impact / urgency answers, custom statuses ──
  let sc = (await call("hany@dar.test", "bootstrap")).body;
  const P5 = { ...sc.prio, P5: { n: { en: "Whenever", ar: "في أي وقت" }, c: "#999999" } };
  ok((await call("hany@dar.test", "admin-save-settings", { values: { prio: P5, impacts: sc.impacts, urgencies: sc.urgencies, matrix: sc.matrix.map(r => r.map(() => "P9")) } })).status === 400, "the matrix can only use existing priority levels");
  r = await call("hany@dar.test", "admin-save-settings", { values: { prio: P5, impacts: sc.impacts, urgencies: sc.urgencies, matrix: [["P5", "P4", "P3"], sc.matrix[1], sc.matrix[2]] } });
  ok(r.status === 200 && Object.keys(r.body.prio).join() === "P1,P2,P3,P4,P5" && r.body.matrix[0][0] === "P5", "add a 5th priority level and use it in the matrix");
  const imp4 = [...sc.impacts, { en: "Customers are affected", ar: "العملاء متأثرون" }];
  ok((await call("hany@dar.test", "admin-save-settings", { values: { impacts: imp4 } })).status === 400, "adding an impact answer needs a matching matrix row");
  r = await call("hany@dar.test", "admin-save-settings", { values: { impacts: imp4, matrix: [...r.body.matrix, ["P2", "P1", "P1"]] } });
  ok(r.status === 200 && r.body.impacts.length === 4 && r.body.matrix.length === 4, "add a 4th impact answer (matrix grows to 4 rows)");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Customers can't reach site", description: "x", impact: 4, urgency: 3 } });
  ok(r.status === 201 && r.body.ticket.priority === "P1", "a ticket with the new impact answer gets its priority from the new matrix row");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Tiny thing", description: "x", impact: 1, urgency: 1 } });
  const tinyId = r.body.ticket.id;
  ok(r.body.ticket.priority === "P5", "…and the new priority level is used too");
  sc = (await call("hany@dar.test", "bootstrap")).body;
  const noP5 = { ...sc.prio }; delete noP5.P5;
  r = await call("hany@dar.test", "admin-save-settings", { values: { prio: noP5, matrix: sc.matrix.map(rw => rw.map(x => x === "P5" ? "P4" : x)) } });
  ok(r.status === 400 && /Can't delete priority P5/.test(r.body.error) && /1 ticket still uses/.test(r.body.error), "a priority level that a ticket uses can't be deleted");
  r = await call("hany@dar.test", "admin-save-settings", { values: { prio: { P2: sc.prio.P2, P1: sc.prio.P1, P3: sc.prio.P3, P4: sc.prio.P4, P5: sc.prio.P5 } } });
  ok(r.status === 200 && Object.keys(r.body.prio)[0] === "P2", "priority levels can be reordered (top = most urgent)");
  ok((await call("hany@dar.test", "admin-save-settings", { values: { prio: { P1: sc.prio.P1 } , matrix: sc.matrix.map(rw => rw.map(() => "P1")) } })).status === 400, "at least 2 priority levels");
  // custom statuses
  ok((await call("hany@dar.test", "admin-save-settings", { values: { statuses: { ...sc.statuses, "On hold": { n: { en: "On hold", ar: "" }, c: "#999999" } } } })).status === 400, "custom status ids are checked");
  r = await call("hany@dar.test", "admin-save-settings", { values: { statuses: { ...sc.statuses, cs_hold: { n: { en: "On hold – waiting for parts", ar: "معلّقة – بانتظار قطع غيار" }, c: "#999999", custom: true } } } });
  ok(r.status === 200 && r.body.statuses.cs_hold.custom === true && r.body.statuses.New, "add a custom status (built-in ones are kept)");
  r = await call("hany@dar.test", "admin-save-settings", { values: { statuses: { cs_hold: r.body.statuses.cs_hold } } });
  ok(r.status === 200 && Object.keys(r.body.statuses).filter(k => !k.startsWith("cs_")).length === 8 && r.body.statuses.Resolved.n.en === "Resolved" && r.body.statuses.Resolved.n.ar === "محلولة", "built-in statuses can't be deleted (they're always kept, with their names)");
  r = await call("karim@dar.test", "update-ticket", { id: tinyId, status: "cs_hold" });
  ok(r.status === 200 && r.body.ticket.status === "cs_hold" && r.body.ticket.history.some(h => h.d.en === "Status → On hold – waiting for parts"), "IT can set a ticket to the custom status (History shows its name)");
  r = await call("karim@dar.test", "update-ticket", { id: tinyId, priority: "P3" });
  ok(r.status === 200 && r.body.ticket.priority === "P3", "a ticket in a custom status is still open and can be worked on");
  sc = (await call("hany@dar.test", "bootstrap")).body;
  const noHold = { ...sc.statuses }; delete noHold.cs_hold;
  r = await call("hany@dar.test", "admin-save-settings", { values: { statuses: noHold } });
  ok(r.status === 400 && /1 ticket is in it/.test(r.body.error), "a custom status that tickets are in can't be deleted");
  await call("karim@dar.test", "update-ticket", { id: tinyId, status: "In Progress" });
  ok((await call("hany@dar.test", "admin-save-settings", { values: { statuses: noHold } })).status === 200, "…once empty, it can be deleted");
  r = await call("omar@dar.test", "update-ticket", { id: tinyId, major: true });
  ok(r.body.ticket.priority === "P2", "a major incident takes the top priority level (P2 after reordering)");

  // ── Escalation choices ───────────────────────────────────────
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Esc pick test", description: "x" } });
  const ep = r.body.ticket.id;
  await call("karim@dar.test", "update-ticket", { id: ep, assignee: PP["karim@dar.test"].id });
  ok((await call("karim@dar.test", "escalate", { id: ep, reason: "x", to: PP["sara@dar.test"].id })).status === 400, "agents can only escalate to an IT manager or admin");
  n0 = mails.length;
  r = await call("karim@dar.test", "escalate", { id: ep, reason: "Needs admin rights", to: PP["hany@dar.test"].id });
  ok(r.status === 200 && r.body.ticket.assignee === PP["hany@dar.test"].id && mails.slice(n0).some(m => m.to === "hany@dar.test" && /escalated/i.test(m.subject)), "the agent can choose which manager / admin to escalate to (here: the admin)");
  r = await call("hany@dar.test", "admin-save-settings", { values: { employeeEscalateTo: PP["hany@dar.test"].id } });
  ok(r.status === 200 && r.body.employeeEscalateTarget === PP["hany@dar.test"].id && r.body.escalateTarget !== PP["hany@dar.test"].id, "admin chooses who gets employee escalations (separate from IT escalations)");
  ok((await call("hany@dar.test", "admin-save-settings", { values: { employeeEscalateTo: PP["sara@dar.test"].id } })).body.employeeEscalateTo === null, "…only an IT manager or admin can be chosen");
  await call("hany@dar.test", "admin-save-settings", { values: { employeeEscalateTo: PP["hany@dar.test"].id } });
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Emp esc test", description: "x" } });
  const ee = r.body.ticket.id;
  await call("karim@dar.test", "update-ticket", { id: ee, assignee: PP["karim@dar.test"].id });
  await call("karim@dar.test", "resolve", { id: ee, note: "Done" });
  r = await call("sara@dar.test", "reopen", { id: ee, text: "Not working" });
  ok(r.body.ticket.assignee === PP["hany@dar.test"].id && r.body.ticket.status === "In Progress", "employee escalation goes to the person the admin chose");
  ok((await call("karim@dar.test", "reopen", { id: ee, text: "x" })).status === 403, "only the employee who raised it can escalate a resolved ticket");

  // ── Escalate is available on every unfinished ticket ─────────
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Resolved esc", description: "x" } });
  const re1 = r.body.ticket.id;
  await call("karim@dar.test", "update-ticket", { id: re1, assignee: PP["karim@dar.test"].id });
  await call("karim@dar.test", "resolve", { id: re1, note: "done" });
  r = await call("karim@dar.test", "escalate", { id: re1, reason: "Came back, need help", to: PP["omar@dar.test"].id });
  ok(r.status === 200 && r.body.ticket.status === "In Progress" && r.body.ticket.assignee === PP["omar@dar.test"].id, "a resolved ticket can be escalated (it reopens with the manager)");
  r = await call("mona@dar.test", "create-ticket", { ticket: { category_id: "newsoft", title: "Need Visio", description: "x", fields: { app: "Visio", why: "Diagrams" } } });
  ok(r.status === 201 && r.body.ticket.status === "Pending Approval", "(a request that needs approval)");
  r = await call("karim@dar.test", "escalate", { id: r.body.ticket.id, reason: "Approver is away", to: PP["hany@dar.test"].id });
  ok(r.status === 200 && r.body.ticket.status === "Pending Approval" && r.body.ticket.assignee === PP["hany@dar.test"].id, "a ticket waiting for approval can be escalated (it stays waiting for approval)");
  await call("omar@dar.test", "resolve", { id: re1, note: "fixed" });
  await call("sara@dar.test", "confirm", { id: re1 });
  ok((await call("omar@dar.test", "escalate", { id: re1, reason: "x", to: PP["hany@dar.test"].id })).status === 400, "a closed ticket can't be escalated");

  // ── Sign-in status in Users & roles ──────────────────────────
  await call("hany@dar.test", "admin-save-user", { user: { name: "New Starter", email: "new.starter@dar.test", role: "requester", active: true } });
  let ppl = (await call("hany@dar.test", "bootstrap")).body.people;
  ok(ppl.find(p => p.email === "new.starter@dar.test").lastLogin === null && typeof ppl.find(p => p.email === "sara@dar.test").lastLogin === "number", "admins see who has signed in (with the last time) and who hasn't yet");
  ok((await call("karim@dar.test", "bootstrap")).body.people.every(p => p.lastLogin === undefined), "sign-in times are only shown to admins");
  await signIn("new.starter@dar.test");
  ppl = (await call("hany@dar.test", "bootstrap")).body.people;
  ok(typeof ppl.find(p => p.email === "new.starter@dar.test").lastLogin === "number", "after their first sign-in they show as signed in");

  // ── Old month-based purchase request numbers are renumbered by schema.sql ──
  await pool.query("insert into purchase_requests (id, status, created_by, created_at) values ('PR-1126', 'draft', $1, now() - interval '30 days')", [PP["karim@dar.test"].id]);
  await pool.query("insert into purchase_request_lines (pr_id, line_no, item_name, quantity, unit_price) values ('PR-1126', 1, 'Old cable', 2, 10)");
  await pool.query("insert into stock_movements (item_id, change, quantity_after, reason, pr_id) select id, 0, quantity, 'old', 'PR-1126' from stock_items limit 1");
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  const prsNow = (await call("karim@dar.test", "list-prs")).body;
  const moved = prsNow.find(p => p.lines.some(l => l.name === "Old cable"));
  ok(moved && /^PR-\d{3}$/.test(moved.id) && !prsNow.some(p => p.id === "PR-1126"), "an old month-based number (PR-1126) is renumbered to the running format, with its lines");
  ok((await pool.query("select count(*)::int n from stock_movements where pr_id = $1", [moved.id])).rows[0].n === 1, "…and its stock history follows the new number");
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  ok((await call("karim@dar.test", "list-prs")).body.find(p => p.lines.some(l => l.name === "Old cable")).id === moved.id, "running schema.sql again doesn't renumber anything");
  // a request numbered by the previous version (PR-00009 style) keeps its number in the 3-digit format
  await pool.query("select setval('pr_seq', greatest((select last_value from pr_seq), 9))");
  await pool.query("insert into purchase_requests (id, status, created_by) values ('PR-00009', 'draft', $1)", [PP["karim@dar.test"].id]);
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  ok((await call("karim@dar.test", "list-prs")).body.some(p => p.id === "PR-009") && !(await call("karim@dar.test", "list-prs")).body.some(p => p.id === "PR-00009"), "PR-00009 (previous format) becomes PR-009");
  // 3 digits up to 999, then 4 digits
  await pool.query("select setval('pr_seq', 998)");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "A", qty: 1, price: 1 }] } });
  ok(r.body.id === "PR-999", "request #999 is PR-999");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "B", qty: 1, price: 1 }] } });
  ok(r.body.id === "PR-1000", "request #1000 is PR-1000 (4 digits, nothing cut off)");

  // ── Cancelling a purchase request (IT manager / admin, before it's received) ──
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Cancel me", qty: 3, price: 40 }] } });
  const cpr = r.body.id;
  await call("karim@dar.test", "submit-pr", { id: cpr });
  await call("hany@dar.test", "decide-pr", { id: cpr, approve: true });
  ok((await call("karim@dar.test", "cancel-pr", { id: cpr, note: "x" })).status === 403, "a technician can't cancel a request");
  ok((await call("omar@dar.test", "cancel-pr", { id: cpr, note: "  " })).status === 400, "cancelling needs a reason");
  n0 = mails.length;
  r = await call("omar@dar.test", "cancel-pr", { id: cpr, note: "Approved by mistake" });
  const cx = r.status === 200 && r.body.find(p => p.id === cpr);
  ok(cx && cx.status === "cancelled" && cx.cancelNote === "Approved by mistake" && cx.cancelledBy === PP["omar@dar.test"].id && cx.decidedBy === PP["hany@dar.test"].id, "an IT manager cancels an approved request; who, when and why are kept (and who approved it)");
  ok(mails.slice(n0).some(m => m.to === "karim@dar.test" && /cancelled/.test(m.subject) && m.text.includes("Approved by mistake")), "the person who submitted it is emailed the reason");
  ok((await call("omar@dar.test", "cancel-pr", { id: cpr, note: "again" })).status === 400 && (await call("karim@dar.test", "receive-pr", { id: cpr })).status === 400
    && (await call("karim@dar.test", "order-pr", { id: cpr })).status === 400 && (await call("karim@dar.test", "delete-pr", { id: cpr })).status === 400, "a cancelled request can't be cancelled again, ordered, received or deleted");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Ordered then cancelled", qty: 1, price: 10 }] } });
  const cpr2 = r.body.id; await call("karim@dar.test", "submit-pr", { id: cpr2 }); await call("omar@dar.test", "decide-pr", { id: cpr2, approve: true }); await call("karim@dar.test", "order-pr", { id: cpr2 });
  ok((await call("hany@dar.test", "cancel-pr", { id: cpr2, note: "Supplier out of stock" })).status === 200, "an admin can cancel an ordered request");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Waiting then cancelled", qty: 1, price: 10 }] } });
  const cpr3 = r.body.id; await call("karim@dar.test", "submit-pr", { id: cpr3 });
  ok((await call("omar@dar.test", "cancel-pr", { id: cpr3, note: "Not needed any more" })).status === 200, "a request waiting for approval can be cancelled");
  ok((await call("omar@dar.test", "cancel-pr", { id: prId, note: "x" })).status === 400, "a received request can't be cancelled (it's already in stock)");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Draft", qty: 1, price: 1 }] } });
  ok((await call("karim@dar.test", "cancel-pr", { id: r.body.id, note: "x" })).status === 403 && (await call("omar@dar.test", "cancel-pr", { id: r.body.id, note: "x" })).status === 404, "drafts aren't cancelled (their author just deletes them)");
  const crep = (await call("hany@dar.test", "weekly-report", { from: new Date(Date.now() - 86400000).toISOString(), to: new Date(Date.now() + 86400000).toISOString() })).body;
  ok(crep.entries.some(x => x.area === "purchases" && x.action === "cancelled" && x.ref === cpr && /Approved by mistake/.test(x.en) && x.go && x.go.id === cpr) && crep.summary.prsCancelled >= 3, "cancellations are in the Weekly report (clickable) and counted");
  // ── Partial deliveries (schema.sql section 35) ──
  {
    ok((await call("karim@dar.test", "bootstrap")).body.prPartial === true && (await call("sara@dar.test", "bootstrap")).body.prPartial === false, "partial deliveries are on for IT once section 35 exists");
    r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Partial Mouse", qty: 5, price: 10 }, { name: "Partial Keyboard", qty: 2, price: 20 }] } });
    const ppr = r.body.id;
    await call("karim@dar.test", "submit-pr", { id: ppr }); await call("omar@dar.test", "decide-pr", { id: ppr, approve: true }); await call("karim@dar.test", "order-pr", { id: ppr });
    let pl = (await call("karim@dar.test", "list-prs")).body.find(p => p.id === ppr).lines;
    const [lm, lk] = pl;
    ok(lm.lineId && lm.got === 0, "each line has its id and how many arrived (0 so far)");
    ok((await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 0 }, { id: lk.lineId, qty: 0 }] })).status === 400, "receiving nothing is refused");
    ok((await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 6 }] })).status === 400, "can't receive more than was ordered");
    ok((await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 1, serials: ["PM-1", "PM-2"] }] })).status === 400, "can't give more serial numbers than units received");
    ok((await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 2, serials: ["PM-1", "PM-1"] }] })).status === 400, "repeated serial numbers are refused");
    r = await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 3, serials: ["PM-1", "PM-2"] }, { id: lk.lineId, qty: 0 }] });
    let pp = r.body.prs.find(p => p.id === ppr), mouse = r.body.items.find(i => i.name === "Partial Mouse");
    ok(r.status === 200 && pp.status === "partial" && pp.lines[0].got === 3 && pp.lines[1].got === 0, "a partial delivery leaves the request “Partly received”, remembering what arrived");
    ok(mouse && mouse.quantity === 3 && mouse.serials.length === 2 && !r.body.items.some(i => i.name === "Partial Keyboard"), "…only what arrived goes into stock (with its serial numbers)");
    ok((await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 3 }] })).status === 400, "can't receive more than is still to come");
    ok((await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 1, serials: ["PM-1"] }] })).status === 400, "a serial number already in stock is refused");
    ok((await call("omar@dar.test", "cancel-pr", { id: ppr, note: "x" })).status === 400, "a partly received request can't be cancelled (part is already in stock)");
    // the rest arrives
    r = await call("karim@dar.test", "receive-pr", { id: ppr, lines: [{ id: lm.lineId, qty: 2 }, { id: lk.lineId, qty: 2 }] });
    pp = r.body.prs.find(p => p.id === ppr);
    ok(r.status === 200 && pp.status === "received" && pp.receivedBy === PP["karim@dar.test"].id && r.body.items.find(i => i.name === "Partial Mouse").quantity === 5 && r.body.items.find(i => i.name === "Partial Keyboard").quantity === 2, "receiving the rest completes the request and the stock");
    const mh = (await call("karim@dar.test", "stock-history", { id: mouse.id })).body;
    ok(mh.filter(m => m.pr === ppr).length === 2, "each delivery is its own line in the item's quantity history");
    // closing short
    r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Short Cable", qty: 4, price: 5 }] } });
    const spr = r.body.id;
    await call("karim@dar.test", "submit-pr", { id: spr }); await call("omar@dar.test", "decide-pr", { id: spr, approve: true });
    const sl = (await call("karim@dar.test", "list-prs")).body.find(p => p.id === spr).lines[0];
    await call("karim@dar.test", "receive-pr", { id: spr, lines: [{ id: sl.lineId, qty: 1 }] });
    ok((await call("karim@dar.test", "close-pr-short", { id: spr, note: "Discontinued" })).status === 403, "a technician can't close a partly received request");
    ok((await call("omar@dar.test", "close-pr-short", { id: spr, note: " " })).status === 400, "closing it needs a reason");
    ok((await call("omar@dar.test", "close-pr-short", { id: ppr, note: "x" })).status === 400, "only partly received requests can be closed this way");
    r = await call("omar@dar.test", "close-pr-short", { id: spr, note: "Discontinued by supplier" });
    pp = r.body.find(p => p.id === spr);
    ok(r.status === 200 && pp.status === "received" && pp.shortNote === "Discontinued by supplier" && pp.lines[0].got === 1, "the IT manager closes it with a reason; what arrived stays recorded");
    ok((await call("karim@dar.test", "list-stock")).body.find(i => i.name === "Short Cable").quantity === 1, "…and stock has only what arrived");
    ok((await call("karim@dar.test", "receive-pr", { id: spr, lines: [{ id: sl.lineId, qty: 1 }] })).status === 400, "a closed request can't be received again");
    const prep = (await call("hany@dar.test", "weekly-report", { from: new Date(Date.now() - 86400000).toISOString(), to: new Date(Date.now() + 86400000).toISOString() })).body;
    ok(prep.entries.some(x => x.area === "purchases" && x.ref === ppr && /partly received \(Partial Mouse × 3\); still waiting for Partial Mouse × 2, Partial Keyboard × 2/.test(x.en))
      && prep.entries.some(x => x.ref === spr && /rest won't arrive: Discontinued by supplier/.test(x.en)), "the weekly report says what arrived, what's still missing, and why a request was closed short");
    // old full receive (no lines sent) still receives everything left
    r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Full Hub", qty: 2, price: 5 }] } });
    const fpr = r.body.id; await call("karim@dar.test", "submit-pr", { id: fpr }); await call("omar@dar.test", "decide-pr", { id: fpr, approve: true });
    r = await call("karim@dar.test", "receive-pr", { id: fpr });
    ok(r.status === 200 && r.body.prs.find(p => p.id === fpr).status === "received" && r.body.prs.find(p => p.id === fpr).lines[0].got === 2, "receiving without quantities still takes everything in");
  }
  // ── Maintenance contacts (IT team) ──
  {
    ok((await call("sara@dar.test", "list-contacts")).status === 403, "employees can't see maintenance contacts");
    const lc = (await call("karim@dar.test", "list-contacts")).body;
    ok(lc.ready === true && lc.v37 === true && lc.contacts.length === 0, "the list starts empty");
    ok((await call("karim@dar.test", "save-contact", { contact: { name: "", people: [{ name: "", phone: "0100123" }] } })).status === 400, "a contact needs a name");
    ok((await call("karim@dar.test", "save-contact", { contact: { name: "Fix Co", people: [] } })).status === 400, "…and at least one phone number");
    ok((await call("karim@dar.test", "save-contact", { contact: { name: "Fix Co", people: [{ name: "Ali", phone: "" }] } })).status === 400, "every contact person needs a number");
    ok((await call("karim@dar.test", "save-contact", { contact: { name: "Fix Co", people: [{ name: "", phone: "call me" }] } })).status === 400, "phone numbers must look like numbers");
    ok((await call("karim@dar.test", "save-contact", { contact: { name: "Fix Co", people: [{ name: "", phone: "0100123" }], locationLink: "javascript:alert(1)" } })).status === 400, "the location link must be an https:// link");
    r = await call("karim@dar.test", "save-contact", { contact: { name: "Fix Co — ورشة", people: [{ name: "Mohamed", role: "Owner", phone: "+20 100 123 4567" }, { name: "أحمد", phone: "02-2345678" }, { name: "", phone: "01112223334" }],
      location: "Shoubra, Cairo", locationLink: "https://maps.app.goo.gl/abc123", services: "Laptops, printers", notes: "Ask for Ahmed" } });
    const fc = r.body.contacts[0];
    ok(r.status === 200 && fc.name === "Fix Co — ورشة" && fc.people.length === 3 && fc.people[1].name === "أحمد" && fc.people[1].phone === "02-2345678" && fc.location === "Shoubra, Cairo" && fc.locationLink === "https://maps.app.goo.gl/abc123" && fc.by === PP["karim@dar.test"].id,
      "a technician adds a contact with several names & numbers, a written location and a location link");
    ok(fc.people[0].role === "Owner" && fc.people[1].role === "", "a contact person can have an optional role");
    r = await call("omar@dar.test", "save-contact", { contact: { ...fc, people: fc.people.slice(0, 1), locationLink: "" } });
    ok(r.body.contacts[0].people.length === 1 && r.body.contacts[0].locationLink === "" && r.body.contacts.length === 1, "any IT member can edit it (remove people, clear the link)");
    // contacts saved before section 37 (only phone / phone2) still show their numbers
    await pool.query("insert into maintenance_contacts (name, phone, phone2) values ('Old Shop', '0100000001', '0100000002')");
    const old = (await call("karim@dar.test", "list-contacts")).body.contacts.find(c => c.name === "Old Shop");
    ok(old && old.people.length === 2 && old.people[1].phone === "0100000002", "older contacts (one or two numbers) still show their numbers");
    ok((await call("sara@dar.test", "delete-contact", { id: fc.id })).status === 403, "employees can't delete");
    r = await call("karim@dar.test", "delete-contact", { id: fc.id });
    ok(r.status === 200 && !r.body.contacts.some(c => c.id === fc.id), "IT can delete a contact");
  }
  // ── An admin previewing as technician keeps the right to receive ──
  ok((await call("hany@dar.test", "bootstrap", { viewAs: "agent" })).body.me.canReceivePr === true, "an admin previewing as a technician still sees the receiving tools");
  // ── Handheld IMEI 1 / IMEI 2 ──
  {
    const base = { isNew: true, asset: { type: "handheld", model: "Zebra TC21", serial: "Z-1", status: "in_stock", specs: { imei1: "35 209900 176148 1", imei2: "352099001761499" } } };
    r = await call("karim@dar.test", "save-asset", base);
    const z = r.body.find(a => a.model === "Zebra TC21");
    ok(r.status === 200 && z.specs.imei1 === "352099001761481" && z.specs.imei2 === "352099001761499", "a handheld saves IMEI 1 and IMEI 2 (spaces removed)");
    ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...base.asset, serial: "Z-2", specs: { imei1: "12345" } } })).status === 400, "an IMEI must be 15 digits");
    ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...base.asset, serial: "Z-2", specs: { imei1: "111111111111111", imei2: "111111111111111" } } })).status === 400, "IMEI 1 and IMEI 2 can't be the same");
    ok((await call("karim@dar.test", "save-asset", { isNew: true, asset: { ...base.asset, serial: "Z-2", specs: { imei1: "352099001761499" } } })).status === 400, "an IMEI already on another device is refused");
    r = await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...z, specs: { ...z.specs, imei2: "" } } });
    ok(r.status === 200 && r.body.find(a => a.id === z.id).specs.imei2 === "", "editing the same device keeps its own IMEI (not a clash) and can clear IMEI 2");
    const zh = (await call("karim@dar.test", "asset-history", { id: z.id })).body;
    ok(zh.some(h => h.kind === "edited" && h.changes.some(c => c.f === "spec.imei2" && c.from === "352099001761499" && c.to === null)), "IMEI changes are in the device history");
  }
  // ── Edit & resubmit a cancelled request: a new request starting from its items ──
  ok((await call("mona@dar.test", "save-pr", { pr: { copyOf: cpr, lines: [{ name: "x", qty: 1, price: 1 }] } })).status === 403, "(non-IT can't)");
  ok((await call("karim@dar.test", "save-pr", { pr: { copyOf: prId, lines: [{ name: "x", qty: 1, price: 1 }] } })).status === 400, "only a cancelled request can be re-submitted this way");
  r = await call("karim@dar.test", "save-pr", { pr: { copyOf: cpr, notes: "Cheaper model", lines: [{ name: "Cancel me", qty: 2, price: 35 }] } });
  const npr = r.body.id, nprRow = r.body.prs.find(p => p.id === npr);
  ok(r.status === 200 && npr !== cpr && nprRow.status === "draft" && nprRow.total === 70 && nprRow.createdBy === PP["karim@dar.test"].id, "the technician re-submits with edited items: a new draft with a new number");
  ok(nprRow.notes.includes(cpr) && nprRow.notes.includes("Cheaper model"), "the new request's notes say which cancelled request it replaces");
  ok(r.body.prs.find(p => p.id === cpr).status === "cancelled", "the cancelled request stays cancelled, unchanged");
  ok((await call("karim@dar.test", "submit-pr", { id: npr })).status === 200, "…and it can be submitted for approval as usual");
  r = await call("omar@dar.test", "save-pr", { pr: { copyOf: cpr2, notes: "", lines: [{ name: "Ordered then cancelled", qty: 1, price: 12 }] } });
  ok(r.status === 200 && (await call("omar@dar.test", "order-pr", { id: r.body.id })).body.find(p => p.id === r.body.id).status === "ordered", "an IT manager re-submits a cancelled request and orders it directly (no approval)");
  const rrep = (await call("hany@dar.test", "weekly-report", { from: new Date(Date.now() - 86400000).toISOString(), to: new Date(Date.now() + 86400000).toISOString() })).body;
  ok(rrep.entries.some(x => x.ref === cpr && new RegExp("re-submitted as " + npr).test(x.en)) && rrep.entries.some(x => x.ref === npr && new RegExp("created from cancelled " + cpr).test(x.en)), "the Weekly report links the two requests both ways");
  // ── Product links in purchase-request emails: short "Open link" in the formatted email ──
  const longUrl = "https://www.amazon.eg/-/en/Samsung-990-PRO/dp/B0BHJJ9Y77/ref=sr_1_3?crid=2X1&keywords=samsung+990+pro&qid=1733&sr=8-3";
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "SSD", link: longUrl, qty: 1, price: 6500 }, { name: "No link", qty: 1, price: 5 }, { name: "Mouse", link: "https://www.noon.com/egypt-ar/ماوس/N1/p/?o=a", qty: 1, price: 300 }] } });
  n0 = mails.length;
  await call("karim@dar.test", "submit-pr", { id: r.body.id });
  const lm = mails.slice(n0).find(m => /needs your approval/.test(m.subject));
  ok(lm && (lm.html.match(/>Open link</g) || []).length === 2 && (lm.html.match(/>فتح الرابط</g) || []).length === 2, "the email shows each product link as a short “Open link” (Arabic and English parts)");
  ok(lm.html.includes('href="' + longUrl.replace(/&/g, "&amp;") + '"') && !lm.html.includes(">" + longUrl) && lm.html.includes("amazon.eg") && lm.html.includes("noon.com"), "…linking to the full address, with the shop's name next to it (the long address isn't printed)");
  ok(lm.html.includes("%D9%85%D8%A7%D9%88%D8%B3") && !/\[\[link/.test(lm.html + lm.text), "addresses with Arabic letters are encoded so they open; no placeholders left over");
  ok(lm.text.includes(longUrl), "the plain-text version keeps the full address, so it still works in mail programs that can't show formatting");
  ok((await call("karim@dar.test", "bootstrap")).body.prStatuses.cancelled.n.ar === "ملغى", "\"Cancelled\" has an English and Arabic name");
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  const after1000 = (await call("karim@dar.test", "list-prs")).body.map(p => p.id);
  ok(after1000.includes("PR-999") && after1000.includes("PR-1000"), "running schema.sql again leaves PR-999 and PR-1000 alone");

  // ── Editing a stock item's minimum level ─────────────────────
  let st = (await call("karim@dar.test", "list-stock")).body.find(i => i.name === "HDMI cable 2m");
  r = await call("karim@dar.test", "save-stock-item", { isNew: false, item: { ...st, min: "20" } });
  ok(r.status === 200 && r.body.find(i => i.id === st.id).min === 20 && r.body.find(i => i.id === st.id).status === "low", "editing the minimum level saves (and the status follows it)");
  r = await call("karim@dar.test", "save-stock-item", { isNew: false, item: { ...st, min: "" } });
  ok(r.status === 200 && r.body.find(i => i.id === st.id).min === null, "the minimum level can be cleared");
  r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "USB headset", category: "accessories", quantity: 3, serials: "  " } });
  ok(r.body.find(i => i.name === "USB headset").serials.length === 0, "a stock item's serial numbers stay empty when not filled in");
  const hs = r.body.find(i => i.name === "USB headset");

  // ── Serial numbers per unit ──────────────────────────────────
  r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Dell P2422H monitor", category: "hardware", quantity: 2, serials: "MON-A\nMON-B" } });
  let mon2 = r.body.find(i => i.name === "Dell P2422H monitor");
  ok(mon2.quantity === 2 && mon2.serials.map(x => x.serial).join() === "MON-A,MON-B", "one item, two units, each with its own serial number");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Too many", category: "hardware", quantity: 1, serials: ["X1", "X2"] } })).status === 400, "can't enter more serial numbers than units");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Dup", category: "hardware", quantity: 2, serials: ["mon-a"] } })).status === 400, "the same serial number can't be in stock twice (any letter case)");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Dup2", category: "hardware", quantity: 2, serials: ["Z1", "z1"] } })).status === 400, "…or typed twice in the list");
  r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Only serials", category: "hardware", serials: ["S-1", "S-2", "S-3"] } });
  ok(r.body.find(i => i.name === "Only serials").quantity === 3, "typing serial numbers without a quantity counts them");
  r = await call("karim@dar.test", "adjust-stock", { id: mon2.id, change: 1, reason: "Bought one more", serials: ["MON-C"] });
  mon2 = r.body.find(i => i.id === mon2.id);
  ok(mon2.quantity === 3 && mon2.serials.length === 3, "adding units with their serial numbers");
  ok((await call("karim@dar.test", "adjust-stock", { id: mon2.id, change: -1, reason: "Given to Sara" })).status === 400, "taking out a serial-numbered unit needs to say which one");
  const monB = mon2.serials.find(x => x.serial === "MON-B");
  r = await call("karim@dar.test", "adjust-stock", { id: mon2.id, change: -1, reason: "Given to Sara", serialIds: [monB.id] });
  mon2 = r.body.find(i => i.id === mon2.id);
  ok(mon2.quantity === 2 && mon2.serials.map(x => x.serial).join() === "MON-A,MON-C", "take out the unit with serial MON-B");
  r = await call("karim@dar.test", "stock-history", { id: mon2.id });
  ok(r.body[0].change === -1 && r.body[0].serials.join() === "MON-B" && r.body[0].reason === "Given to Sara", "the history says which serial number left, and why");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Reuse", category: "hardware", quantity: 1, serials: ["MON-B"] } })).status === 200, "a serial number that left stock can come back in");
  r = await call("karim@dar.test", "adjust-stock", { id: mon2.id, change: 2, reason: "Received without serials" });
  mon2 = r.body.find(i => i.id === mon2.id);
  ok(mon2.quantity === 4 && mon2.serials.length === 2, "units can be added without serial numbers");
  ok((await call("karim@dar.test", "add-serials", { id: mon2.id, serials: ["MON-D", "MON-E", "MON-F"] })).status === 400, "can't add more serial numbers than units without one");
  r = await call("karim@dar.test", "add-serials", { id: mon2.id, serials: ["MON-D", "MON-E"] });
  mon2 = r.body.find(i => i.id === mon2.id);
  ok(mon2.serials.length === 4, "serial numbers added later to units that didn't have one");
  r = await call("karim@dar.test", "remove-serial", { serialId: mon2.serials.find(x => x.serial === "MON-E").id });
  ok(r.body.find(i => i.id === mon2.id).serials.length === 3 && r.body.find(i => i.id === mon2.id).quantity === 4, "removing a mistyped serial keeps the unit");
  ok((await call("sara@dar.test", "add-serials", { id: mon2.id, serials: ["Q"] })).status === 403, "only IT can manage serial numbers");
  await pool.query("insert into stock_items (name, category, quantity, serial) values ('Legacy scanner', 'others', 1, 'LEG-1')");
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  const leg = (await call("karim@dar.test", "list-stock")).body.find(i => i.name === "Legacy scanner");
  ok(leg.serials.map(x => x.serial).join() === "LEG-1", "a serial typed in the old single box moves into the new list (once)");
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "monitor", model: "No-serial monitor", status: "in_stock", serial: "" } });
  ok(r.body.find(a => a.model === "No-serial monitor").serial === "", "a device's serial number stays empty when not filled in");

  // ── Sessions renew while in use; an expired one gives a clear message ──
  await signIn("karim@dar.test");
  const tok = jar["karim@dar.test"];
  const days = (await pool.query("select extract(epoch from expires_at - now())/86400 d from sessions where token = $1", [tok])).rows[0].d;
  ok(days > 6.99 && days <= 7, "a sign-in lasts one week");
  await pool.query("update sessions set expires_at = now() + interval '30 minutes' where token = $1", [tok]);
  r = await call("karim@dar.test", "list-stock");
  const left = (await pool.query("select extract(epoch from expires_at - now())/3600 h from sessions where token = $1", [tok])).rows[0].h;
  ok(r.status === 200 && left < 1, "…counted from sign-in: using the help desk doesn't extend it");
  await pool.query("update sessions set expires_at = now() - interval '1 minute' where token = $1", [tok]);
  r = await call("karim@dar.test", "save-stock-item", { isNew: false, item: { ...st, min: "5" } });
  ok(r.status === 401 && /session has expired/.test(r.body.error), "after the week the session ends with a clear “please sign in again” message");
  await signIn("karim@dar.test");
  ok((await call("karim@dar.test", "save-stock-item", { isNew: false, item: { ...st, min: "5" } })).status === 200, "…and after signing in again saving works");

  // ── IT manager's direct team ─────────────────────────────────
  let pk = (await call("hany@dar.test", "bootstrap")).body.people.find(p => p.email === "karim@dar.test");
  await call("hany@dar.test", "admin-save-user", { user: { ...pk, manager: PP["omar@dar.test"].id } });
  ok((await call("omar@dar.test", "bootstrap")).body.myTeam.includes(PP["karim@dar.test"].id), "an IT manager's direct team = people whose Manager is them (Karim → Omar)");
  ok((await call("karim@dar.test", "bootstrap")).body.myTeam.length === 0, "agents don't get a team list");
  const omarSees = (await call("omar@dar.test", "list-tickets")).body;
  ok(omarSees.some(x => x.assignee === PP["karim@dar.test"].id) && omarSees.some(x => x.assignee === PP["hany@dar.test"].id), "managers and admins see tickets assigned to every technician");

  // ── Escalated ticket assigned back to a technician ───────────
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "network", title: "Back test", description: "x", fields: { where: 0 } } });
  const bk = r.body.ticket.id;
  await call("karim@dar.test", "update-ticket", { id: bk, assignee: PP["karim@dar.test"].id });
  await call("karim@dar.test", "escalate", { id: bk, reason: "Need admin rights", to: PP["omar@dar.test"].id });
  ok((await call("karim@dar.test", "assign-back", { id: bk, to: PP["karim@dar.test"].id })).status === 403, "an agent can't assign back a ticket escalated to someone else");
  ok((await call("omar@dar.test", "assign-back", { id: bk, to: PP["sara@dar.test"].id })).status === 400, "it can only go to an active IT team member");
  n0 = mails.length;
  r = await call("omar@dar.test", "assign-back", { id: bk, to: PP["karim@dar.test"].id, note: "Approved, replace the cable" });
  ok(r.status === 200 && r.body.ticket.assignee === PP["karim@dar.test"].id && !r.body.ticket.escalated, "the manager it was escalated to assigns it back to the technician; no longer escalated");
  ok(mails.slice(n0).some(m => m.to === "karim@dar.test" && m.text.includes("assigned this escalated ticket back to you") && m.text.includes("Approved, replace the cable")) && !mails.slice(n0).some(m => m.to === "sara@dar.test"), "the technician is emailed with the note; the employee isn't");
  ok(r.body.ticket.history.some(h => h.d.en === "Assigned back to karim by omar: Approved, replace the cable") && r.body.ticket.thread.some(m => m.internal && m.text.includes("Approved")), "History records it and the note is kept as an internal note");
  ok((await call("omar@dar.test", "assign-back", { id: bk, to: PP["karim@dar.test"].id })).status === 403, "once it's with the technician, the manager can't reassign it");
  await call("karim@dar.test", "escalate", { id: bk, reason: "Again", to: PP["omar@dar.test"].id });
  r = await call("omar@dar.test", "update-ticket", { id: bk, assignee: PP["karim@dar.test"].id });
  ok(r.status === 200 && !r.body.ticket.escalated, "handing an escalated ticket to a technician with the normal Assignee dropdown also clears the escalation");
  // ── A technician is away: only their own manager may hand the ticket to someone else ──
  ok((await call("hany@dar.test", "update-ticket", { id: bk, assignee: PP["hany@dar.test"].id })).status === 403, "an admin who isn't the technician's manager can't reassign their ticket");
  ok((await call("omar@dar.test", "update-ticket", { id: bk, assignee: PP["hany@dar.test"].id, priority: "P4" })).status === 403, "the manager can't change anything else while reassigning");
  ok((await call("omar@dar.test", "update-ticket", { id: bk, assignee: null })).status === 403, "the manager can't leave it unassigned");
  ok((await call("omar@dar.test", "resolve", { id: bk, note: "x" })).status === 403, "the manager still can't resolve a team member's ticket");
  n0 = mails.length;
  r = await call("omar@dar.test", "update-ticket", { id: bk, assignee: PP["hany@dar.test"].id });
  ok(r.status === 200 && r.body.ticket.assignee === PP["hany@dar.test"].id, "the technician's manager can reassign their ticket to another technician");
  ok(mails.slice(n0).some(m => m.to === "hany@dar.test" && /assigned/.test(m.subject)) && r.body.ticket.history.some(h => /Assigned to hany by omar/.test(h.d.en)), "the new technician is emailed and History records who reassigned it");

  // ── Attachments on replies ───────────────────────────────────
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Files test", description: "x" } });
  const ft = r.body.ticket.id;
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
  r = await call("sara@dar.test", "upload-attachment", { id: ft, name: "screen shot.png", type: "image/png", data: png });
  const up1 = r.body;
  ok(r.status === 200 && up1.path.startsWith(ft + "/") && up1.name === "screen shot.png" && up1.size === 16, "the employee uploads a file to their ticket");
  ok((await call("sara@dar.test", "upload-attachment", { id: ft, name: "virus.exe", type: "application/octet-stream", data: png })).status === 400, "program files can't be attached");
  ok((await call("sara@dar.test", "upload-attachment", { id: ft, name: "big.pdf", type: "application/pdf", data: Buffer.alloc(3 * 1024 * 1024 + 1).toString("base64") })).status === 400, "files over 3 MB are refused");
  ok((await call("mona@dar.test", "upload-attachment", { id: ft, name: "x.png", type: "image/png", data: png })).status === 403, "someone who can't see the ticket can't upload to it");
  n0 = mails.length;
  r = await call("sara@dar.test", "reply", { id: ft, text: "", attachments: [up1] });
  ok(r.status === 200 && r.body.ticket.thread.slice(-1)[0].files[0].name === "screen shot.png", "a reply can be just an attachment");
  ok(mails.slice(n0).some(m => m.text.includes("📎 screen shot.png")), "the email says a file was attached (the file itself stays private)");
  ok((await call("sara@dar.test", "reply", { id: ft, text: "hi", attachments: [{ path: "IT-9999/x-evil.png", name: "evil.png" }] })).body.ticket.thread.slice(-1)[0].files.length === 0, "files from another ticket can't be slipped into a reply");
  r = await call("sara@dar.test", "attachment-url", { id: ft, path: up1.path });
  const fileRes = await realFetch(r.body.url);
  ok(r.status === 200 && fileRes.status === 200 && Buffer.from(await fileRes.arrayBuffer()).toString("base64") === png, "the employee opens the file through a short-lived private link");
  ok((await call("mona@dar.test", "attachment-url", { id: ft, path: up1.path })).status === 403, "others can't get a link");
  // internal note attachments: IT only
  const up2 = (await call("karim@dar.test", "upload-attachment", { id: ft, name: "log.txt", type: "text/plain", data: Buffer.from("secret log").toString("base64") })).body;
  r = await call("karim@dar.test", "reply", { id: ft, text: "Server log", internal: true, attachments: [up2] });
  ok(r.body.ticket.thread.slice(-1)[0].files[0].name === "log.txt", "IT can attach files to internal notes");
  ok((await call("sara@dar.test", "attachment-url", { id: ft, path: up2.path })).status === 404 && !(await call("sara@dar.test", "list-tickets")).body.find(x => x.id === ft).thread.some(m => (m.files || []).some(f => f.name === "log.txt")), "employees can't see or open files on internal notes");
  ok((await call("karim@dar.test", "attachment-url", { id: ft, path: up2.path })).status === 200, "…IT can");
  ok((await call("karim@dar.test", "reply", { id: ft, text: "x", attachments: [up1, up1, up1, up1, up1, up1] })).status === 400, "at most 5 files per reply");

  // ── Weekly report ────────────────────────────────────────────
  const wkFrom = new Date(Date.now() - 6 * 86400000).toISOString(), wkTo = new Date(Date.now() + 60000).toISOString();
  await call("hany@dar.test", "admin-save-user", { user: { name: "Report Person", email: "report.person@dar.test", role: "requester", active: true } });
  r = await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Report Laptop", status: "in_stock" } });
  const rl = r.body.find(a => a.model === "Report Laptop");
  await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...rl, status: "repair" } });
  await call("hany@dar.test", "delete-asset", { id: rl.id, reason: "Report test" });
  r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "Report Mouse", category: "accessories", quantity: 4 } });
  const rmouse = r.body.find(i => i.name === "Report Mouse");
  await call("karim@dar.test", "adjust-stock", { id: rmouse.id, change: -1, reason: "Given to Sara" });
  await call("hany@dar.test", "admin-save-settings", { values: { kbSuggest: true } });
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Report cable", qty: 2, price: 50 }] } });
  const rpr = r.body.id; await call("karim@dar.test", "submit-pr", { id: rpr }); await call("omar@dar.test", "decide-pr", { id: rpr, approve: true });
  ok((await call("karim@dar.test", "weekly-report", { from: wkFrom, to: wkTo })).status === 403 && (await call("omar@dar.test", "weekly-report", { from: wkFrom, to: wkTo })).status === 403, "only admins can see the weekly report (not technicians or IT managers)");
  ok((await call("hany@dar.test", "weekly-report", { from: wkFrom, to: wkTo, viewAs: "manager" })).status === 403, "…not even an admin previewing as IT manager");
  ok((await call("hany@dar.test", "weekly-report", { from: wkTo, to: wkFrom })).status === 400, "the date range is checked");
  const secret = (await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Secret draft item", qty: 1, price: 5 }] } })).body.id;
  r = await call("hany@dar.test", "weekly-report", { from: wkFrom, to: wkTo });
  const rep = r.body, has = (area, re) => rep.entries.some(x => x.area === area && re.test(x.en));
  ok(r.status === 200 && rep.entries.length > 20, "the report gathers this week's changes into one list");
  ok(has("tickets", /IT-\d+ “.+”: Ticket created/) && has("tickets", /Escalated/), "tickets: created, escalated, … (from ticket history, with the title)");
  ok(has("assets", new RegExp("Added device " + rl.id)) && has("assets", new RegExp("Edited device " + rl.id + ".*repair")) && has("assets", new RegExp("Deleted device " + rl.id)), "devices: added, edited (status change) and deleted");
  {
    // Device history: running schema.sql section 33 on a live system copies the old hand-overs and logged changes in, once.
    const lenA = (await pool.query("select id from assets where model = 'Lenovo A'")).rows[0].id;
    const before = (await pool.query("select count(*)::int n from asset_history")).rows[0].n;
    await pool.query("delete from asset_history");                       // as if section 33 had never been run
    await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
    const copied = (await pool.query("select count(*)::int n from asset_history")).rows[0].n;
    await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
    const again = (await pool.query("select count(*)::int n from asset_history")).rows[0].n;
    const lh = (await call("karim@dar.test", "asset-history", { id: lenA })).body;
    ok(before > 0 && copied > 0 && copied === again, "old device changes are copied into the history once (re-running schema.sql adds nothing)");
    ok(lh.some(h => h.kind === "handover" && h.changes[0].to && h.changes[0].to.en === "mona") && lh.some(h => h.kind === "added" && /Added device/.test(h.note)), "copied history: old hand-overs (with names) and old log lines");
    const od = (await call("hany@dar.test", "list-deleted-assets")).body.find(d => d.id === rl.id);
    ok(od && od.label === "Report Laptop" && od.reason === "Report test", "a device deleted before the history existed shows its model and reason (read from the old log line)");
    await call("karim@dar.test", "save-asset", { isNew: false, asset: { ...(await call("karim@dar.test", "list-assets")).body.find(a => a.id === lenA), notes: "after copy" } });
    await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
    ok((await pool.query("select count(*)::int n from asset_history")).rows[0].n === again + 1, "once new history exists, later log lines aren't copied again");
  }
  ok(has("assets", /→/), "devices handed over / returned (from the hand-over history)");
  ok(has("stock", /Added stock item Report Mouse/) && has("stock", /Report Mouse: -1 \(now 3\) — Given to Sara/), "stock: item added and quantity changes with the reason");
  ok(has("purchases", new RegExp(rpr + ": submitted for approval · 100.00 EGP")) && has("purchases", new RegExp(rpr + ": approved")), "purchase requests: created, submitted, approved (with the total)");
  ok(has("users", /Added person Report Person/) && has("settings", /Changed settings: General/), "people added and settings changes");
  ok(rep.entries.every(x => x.ar && x.en) && rep.entries.some(x => /أضاف جهاز/.test(x.ar)), "every line is in English and Arabic");
  ok(rep.summary.ticketsOpened > 0 && rep.summary.devicesAdded >= 1 && rep.summary.stockOut >= 1 && rep.summary.prsSubmitted >= 1 && rep.summary.peopleAdded >= 1 && rep.summary.settingsChanged >= 1, "the summary counts this week's changes");
  ok(rep.entries.every((x, i, a) => i === 0 || a[i - 1].ts >= x.ts), "newest change first");
  ok(!rep.entries.some(x => x.ref === secret), "a technician's draft purchase request doesn't appear in the admin's report");
  // Every line says where it leads, so it can be clicked to open exactly that item.
  const g = re => (rep.entries.find(x => re.test(x.en)) || {}).go || {};
  const mouse = (await call("hany@dar.test", "list-stock")).body.find(i => i.name === "Report Mouse");
  ok(g(/IT-\d+ “.+”: Ticket created/).k === "ticket" && /^IT-\d+$/.test(g(/IT-\d+ “.+”: Ticket created/).id), "a ticket line opens that ticket");
  ok(g(/Report Mouse: -1/).k === "stock" && g(/Report Mouse: -1/).id === mouse.id && g(/Added stock item Report Mouse/).id === mouse.id, "a stock line opens that exact stock item");
  ok(g(new RegExp(rpr + ": submitted")).k === "pr" && g(new RegExp(rpr + ": submitted")).id === rpr, "a purchase-request line opens that request");
  ok(g(new RegExp("Added device " + rl.id)).k === "asset" && g(new RegExp("Added device " + rl.id)).id === rl.id, "a device line opens that device");
  ok(g(/Added person Report Person/).k === "admin" && g(/Added person Report Person/).id === "users" && /@/.test(g(/Added person Report Person/).q), "a people line opens Admin → Users, searched for that person");
  ok(g(/Changed settings: General/).k === "admin" && g(/Changed settings: General/).id === "general", "a settings line opens the matching Admin Console tab");
  await call("karim@dar.test", "delete-pr", { id: secret });
  ok(!(await call("hany@dar.test", "weekly-report", { from: wkFrom, to: wkTo })).body.entries.some(x => x.ref === secret), "…nor does deleting it");
  const old = (await call("hany@dar.test", "weekly-report", { from: "2020-01-01T00:00:00Z", to: "2020-01-08T00:00:00Z" })).body;
  ok(old.entries.length === 0 && old.summary.ticketsOpened === 0, "a week with no activity is empty");

  // ── Managers / admins only follow tickets that are with someone else ──
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "network", title: "Watch test", description: "x", fields: { where: 0 } } });
  const wt = r.body.ticket.id;
  ok((await call("omar@dar.test", "update-ticket", { id: wt, assignee: PP["omar@dar.test"].id })).status === 200, "an unassigned ticket can still be picked up by the manager");
  await call("omar@dar.test", "update-ticket", { id: wt, assignee: PP["karim@dar.test"].id });
  ok((await call("omar@dar.test", "update-ticket", { id: wt, status: "In Progress" })).status === 403, "with the technician: the manager can't change it…");
  ok((await call("omar@dar.test", "resolve", { id: wt, note: "x" })).status === 403, "…can't resolve it…");
  ok((await call("hany@dar.test", "escalate", { id: wt, reason: "x", to: PP["omar@dar.test"].id })).status === 403, "…the admin can't escalate it…");
  ok((await call("omar@dar.test", "reply", { id: wt, text: "Hello Sara" })).status === 403, "…and can't reply to the employee");
  r = await call("omar@dar.test", "reply", { id: wt, text: "Karim, check the switch on floor 2", internal: true });
  ok(r.status === 200 && (await call("karim@dar.test", "list-tickets")).body.find(x => x.id === wt).thread.some(m => m.internal && m.text.includes("check the switch")), "the manager can add an internal note for the technician");
  ok(!(await call("sara@dar.test", "list-tickets")).body.find(x => x.id === wt).thread.some(m => m.text.includes("check the switch")), "…which the employee doesn't see");
  ok((await call("omar@dar.test", "upload-attachment", { id: wt, name: "diagram.png", type: "image/png", data: png })).status === 200, "…and attach a file to the note");
  await call("karim@dar.test", "escalate", { id: wt, reason: "Needs the manager", to: PP["omar@dar.test"].id });
  ok((await call("omar@dar.test", "resolve", { id: wt, note: "Replaced the switch" })).status === 200, "once escalated to the manager, they can act on it");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "network", title: "Watch test 2", description: "x", fields: { where: 0 } } });
  await call("karim@dar.test", "update-ticket", { id: r.body.ticket.id, assignee: PP["karim@dar.test"].id });
  await call("karim@dar.test", "escalate", { id: r.body.ticket.id, reason: "x", to: PP["omar@dar.test"].id });
  ok((await call("hany@dar.test", "resolve", { id: r.body.ticket.id, note: "x" })).status === 403, "a ticket escalated to the IT manager is follow-only for the admin too");
  r = await call("mona@dar.test", "create-ticket", { ticket: { category_id: "newsoft", title: "Need Project", description: "x", fields: { app: "Project", why: "Plans" } } });
  await call("karim@dar.test", "update-ticket", { id: r.body.ticket.id, assignee: PP["karim@dar.test"].id });
  ok((await call("omar@dar.test", "approve", { id: r.body.ticket.id })).status === 200, "managers can still approve requests that are with a technician");

  // ── Purchase requests by an IT manager / admin: no approval needed ──
  r = await call("omar@dar.test", "save-pr", { pr: { lines: [{ name: "Spare SSD", qty: 2, price: 900 }] } });
  const mpr = r.body.id;
  r = await call("omar@dar.test", "order-pr", { id: mpr });
  const mp = r.body.find(p => p.id === mpr);
  ok(r.status === 200 && mp.status === "ordered" && mp.submittedBy === PP["omar@dar.test"].id && mp.decidedBy === PP["omar@dar.test"].id, "an IT manager's draft goes straight to Ordered (no approval)");
  r = await call("omar@dar.test", "receive-pr", { id: mpr });
  ok(r.body.prs.find(p => p.id === mpr).status === "received" && r.body.items.some(i => i.name === "Spare SSD" && i.quantity === 2), "…then Received, and the items go into stock");
  r = await call("karim@dar.test", "save-pr", { pr: { lines: [{ name: "Agent item", qty: 1, price: 10 }] } });
  ok((await call("karim@dar.test", "order-pr", { id: r.body.id })).status === 400, "a technician's request still needs approval first");
  // stock: adding with a serial number to an item that went to 0 (the reported case)
  r = await call("karim@dar.test", "save-stock-item", { isNew: true, item: { name: "120 ssd", category: "spare_parts", model: "Hikvision", quantity: 1 } });
  const ssd = r.body.find(i => i.name === "120 ssd");
  await call("karim@dar.test", "adjust-stock", { id: ssd.id, change: -1, reason: "Installed for Mahmoud" });
  r = await call("karim@dar.test", "adjust-stock", { id: ssd.id, change: 1, reason: "Received from supplier", serials: ["12345"] });
  ok(r.status === 200 && r.body.find(i => i.id === ssd.id).quantity === 1 && r.body.find(i => i.id === ssd.id).serials[0].serial === "12345", "adding 1 unit with serial 12345 to an item at 0 works");

  // ── New Joiner / Leaver form ─────────────────────────────────
  const ob = (fields) => call("sara@dar.test", "create-ticket", { ticket: { category_id: "onboard", title: "People change", description: "x", fields } });
  ok((await ob({})).status === 400, "joiner / leaver must be chosen");
  r = await ob({ kind: 0, j_name: "Nour Ali", j_job: "Accountant", j_start: "2026-12-01" });
  ok(r.status === 400 && /Mobile number/.test(r.body.error), "joiner: every joiner question is required (mobile missing)");
  ok((await ob({ kind: 0, j_name: "Nour Ali", j_job: "Accountant", j_mobile: "call me", j_start: "2026-12-01" })).status === 400, "joiner: the mobile number must look like a phone number");
  r = await ob({ kind: 0, j_name: "Nour Ali", j_job: "Accountant", j_mobile: "+20 101 234 5678", j_start: "2026-12-01", l_email: "ignored@x.y" });
  ok(r.status === 201 && Object.keys(r.body.ticket.fields).sort().join() === "j_job,j_mobile,j_name,j_start,kind", "joiner ticket saves only the joiner answers (leaver questions are ignored)");
  r = await ob({ kind: 1, l_email: "not-an-email", l_job: "Driver", l_device: "Dell 5440", l_last: "2026-11-30" });
  ok(r.status === 400 && /valid email/.test(r.body.error), "leaver: the email must be a valid address");
  ok((await ob({ kind: 1, l_email: "omar.x@dar-elsalam.org", l_job: "Driver", l_last: "2026-11-30" })).status === 400, "leaver: the device is required");
  r = await ob({ kind: 1, l_email: "omar.x@dar-elsalam.org", l_job: "Driver", l_device: "Dell 5440 SN 99", l_last: "2026-11-30" });
  ok(r.status === 201 && r.body.ticket.fields.l_device === "Dell 5440 SN 99" && !("j_name" in r.body.ticket.fields), "leaver ticket saves the leaver answers");
  // the leaver's devices are looked up by email (from Assets)
  await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "laptop", model: "Leaver Laptop", serial: "LV-1", owner: PP["mona@dar.test"].id, status: "in_use" } });
  await call("karim@dar.test", "save-asset", { isNew: true, asset: { type: "monitor", model: "Old Screen", owner: PP["mona@dar.test"].id, status: "retired" } });
  const devLook = await call("sara@dar.test", "devices-for-email", { email: "MONA@dar.test" });
  const monaDevs = devLook.body.devices.map(d => d.model);
  ok(devLook.status === 200 && devLook.body.found && monaDevs.includes("Leaver Laptop") && !monaDevs.includes("Old Screen") && devLook.body.devices.find(d => d.model === "Leaver Laptop").serial === "LV-1" && devLook.body.devices[0].type.en, "typing the leaver's email finds their devices in Assets (retired ones left out)");
  ok(!("owner" in devLook.body.devices[0]) && !("notes" in devLook.body.devices[0]), "…only type, model and serial are shared");
  ok((await call("sara@dar.test", "devices-for-email", { email: "nobody@dar.test" })).body.found === false, "an unknown email finds nothing");
  ok((await call(null, "devices-for-email", { email: "mona@dar.test" })).status === 401, "only signed-in people can look devices up");
  ok((await call("sara@dar.test", "bootstrap")).body.cats.find(c => c.id === "onboard").fields.find(f => f.k === "l_device").fill === "devices", "the leaver Device question is marked to be filled automatically");
  const topP = Object.keys((await call("sara@dar.test", "bootstrap")).body.prio)[0];
  ok(r.body.ticket.priority === topP, "joiner / leaver tickets always get the highest priority level (" + topP + ")");
  ok((await call("sara@dar.test", "bootstrap")).body.cats.find(c => c.id === "onboard").fixedPrio === "top", "…so the form doesn't ask how urgent it is");
  // schema.sql upgrades an old Joiner/Leaver form once
  await pool.query(`update categories set fields = '[{"k":"emp","kind":"text","label":{"en":"Employee name","ar":"اسم الموظف"}}]' where id = 'onboard'`);
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  ok((await call("sara@dar.test", "bootstrap")).body.cats.find(c => c.id === "onboard").fields.filter(f => f.when).length === 8, "running schema.sql replaces an old Joiner/Leaver form with the new one");
  ok((await call("sara@dar.test", "bootstrap")).body.cats.find(c => c.id === "onboard").fields.find(f => f.k === "l_device").fill === "devices", "…including the automatic device filling");
  // the editor keeps "show only when" rules, and drops ones that point nowhere
  cfg = (await call("hany@dar.test", "bootstrap")).body;
  const obc = cfg.cats.find(c => c.id === "onboard");
  r = await call("hany@dar.test", "admin-save-category", { category: { ...obc, fields: [...obc.fields, { k: "x1", kind: "text", label: { en: "Bad rule", ar: "" }, when: { k: "nope", v: 0 } }] } });
  const saved = r.body.cats.find(c => c.id === "onboard").fields;
  // built-in questions: rename or remove per category
  const oc = cfg.cats.find(c => c.id === "onboard");
  r = await call("hany@dar.test", "admin-save-category", { category: { ...oc, basics: { title: { show: false }, desc: { show: true, label: { en: "Anything else IT should know?", ar: "أي معلومات أخرى؟" }, ph: { en: "Optional details", ar: "" } } } } });
  const ob2 = r.body.cats.find(c => c.id === "onboard").basics;
  ok(r.status === 200 && ob2.title.show === false && ob2.desc.label.en === "Anything else IT should know?" && ob2.desc.ph.en === "Optional details", "admins can remove “Short title” and rename “What's happening?” per category");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "onboard", description: "", fields: { kind: 1, l_email: "omar.x@dar-elsalam.org", l_job: "Driver", l_device: "Dell", l_last: "2026-11-30" } } });
  ok(r.status === 400 && /Anything else IT should know/.test(r.body.error), "a renamed question is still required, and the message uses its new name");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "onboard", title: "ignored", description: "Keys at reception", fields: { kind: 1, l_email: "omar.x@dar-elsalam.org", l_job: "Driver", l_device: "Dell", l_last: "2026-11-30" } } });
  ok(r.status === 201 && r.body.ticket.title === "New Joiner / Leaver – Leaver – omar.x@dar-elsalam.org", "with no title question the title is made from the category and the first answers");
  r = await call("hany@dar.test", "admin-save-category", { category: { ...oc, basics: { title: { show: false }, desc: { show: false } } } });
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "onboard", fields: { kind: 0, j_name: "Nour Ali", j_job: "Accountant", j_mobile: "01012345678", j_start: "2026-12-01" } } });
  ok(r.status === 201 && r.body.ticket.desc === "" && r.body.ticket.title === "New Joiner / Leaver – Joiner – Nour Ali", "both built-in questions can be removed");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "", description: "x" } });
  ok(r.status === 400, "other categories still ask for a short title");
  await call("hany@dar.test", "admin-save-category", { category: { ...oc, basics: {} } });
  // fixed priority per category: an admin's choice sticks, even after running schema.sql again
  r = await call("hany@dar.test", "admin-save-category", { category: { ...cfg.cats.find(c => c.id === "other"), fixedPrio: "P3" } });
  ok(r.body.cats.find(c => c.id === "other").fixedPrio === "P3", "admins can give any category a fixed priority");
  r = await call("sara@dar.test", "create-ticket", { ticket: { category_id: "other", title: "Fixed prio", description: "x", impact: 4, urgency: 3 } });
  ok(r.body.ticket.priority === "P3", "…and its tickets get it, whatever is answered");
  await call("hany@dar.test", "admin-save-category", { category: { ...cfg.cats.find(c => c.id === "onboard"), fixedPrio: "ask" } });
  await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
  ok((await call("hany@dar.test", "bootstrap")).body.cats.find(c => c.id === "onboard").fixedPrio === "ask", "switching Joiner / Leaver back to “ask” isn't undone by running schema.sql");
  r = await call("hany@dar.test", "admin-save-category", { category: { ...obc, fields: [...obc.fields, { k: "x1", kind: "text", label: { en: "Bad rule", ar: "" }, when: { k: "nope", v: 0 } }] } });
  ok(r.status === 200 && r.body.cats.find(c => c.id === "onboard").fields.find(f => f.k === "j_mobile").when.v === 0 && saved.find(f => f.k === "j_mobile").kind === "tel" && !saved.find(f => f.k === "x1").when, "admins can edit the form; valid rules are kept, broken ones removed");
}

(async () => {
  const admin = new Client({ database: "postgres" });
  await admin.connect();
  await admin.query(`create database ${DB}`);
  pool = new Pool({ database: DB });
  let server;
  try {
    await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8"));
    await pool.query(fs.readFileSync(ROOT + "/schema.sql", "utf8")); // must be safe to re-run
    server = serve();
    await tests();
    console.log(`\n${pass} passed, ${fail} failed`);
    if (SERVE) { console.log(`\nServing on ${BASE}  — sign in with ${BASE}/api/auth-login?as=hany@dar.test  (Ctrl+C to stop)`); return; }
  } catch (e) { console.error(e); fail++; }
  server && server.close(); await pool.end(); await admin.query(`drop database if exists ${DB}`); await admin.end();
  process.exit(fail ? 1 : 0);
})();
