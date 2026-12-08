-- ─────────────────────────────────────────────────────────────
-- IT Help Desk — database schema (run once in the Supabase SQL Editor
-- of the IT Help Desk's OWN Supabase project). Safe to run again.
--
-- Categories, canned replies and help articles are filled with defaults
-- automatically the first time someone opens the app.
-- ─────────────────────────────────────────────────────────────
create extension if not exists pgcrypto;

-- 1. Departments (managed in the Admin Console; names in English and Arabic)
create table if not exists departments (
  id    text primary key,
  name  jsonb not null,                 -- {"en": "...", "ar": "..."}
  icon  text not null default '🏢',
  sort  int not null default 0
);

-- 2. Users. Anyone on an allowed email domain is added automatically on first
--    sign-in as an employee; admins set departments, managers and roles.
create table if not exists users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  name          text not null,
  dept_id       text references departments(id) on delete set null,
  manager_id    uuid references users(id) on delete set null,   -- approves this person's requests
  role          text not null default 'requester' check (role in ('requester','agent','manager','admin')),
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  last_login_at timestamptz
);
create unique index if not exists users_email_unique on users (lower(email));

-- 3. Sign-in sessions (cookie "ithd_session")
create table if not exists sessions (
  token      text primary key,
  user_id    uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists sessions_expires on sessions (expires_at);

-- 4. Settings edited in the Admin Console (key → JSON value)
create table if not exists settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz default now()
);

-- 5. Help categories and their form questions
create table if not exists categories (
  id             text primary key,
  icon           text,
  name           jsonb not null,
  description    jsonb,
  type           text not null default 'incident' check (type in ('incident','request')),
  owner_id       uuid references users(id) on delete set null,   -- auto-assign target
  needs_approval boolean not null default false,
  fields         jsonb not null default '[]',
  sort           int not null default 0,
  active         boolean not null default true
);

-- 6. Canned replies and help articles
create table if not exists canned_replies (
  id    uuid primary key default gen_random_uuid(),
  title jsonb not null,
  body  jsonb not null,
  sort  int not null default 0
);
create table if not exists kb_articles (
  id          text primary key,
  category_id text references categories(id) on delete set null,
  title       jsonb not null,
  steps       jsonb not null default '{"en":[],"ar":[]}',
  views       int not null default 0,
  updated_at  timestamptz default now()
);

-- 7. Tickets: IT-1001, IT-1002 …
create sequence if not exists ticket_seq start 1001;
create or replace function next_ticket_id() returns text
  language sql volatile as $$ select 'IT-' || nextval('ticket_seq')::text $$;

create table if not exists tickets (
  id                  text primary key,
  category_id         text not null references categories(id),
  title               text not null,
  description         text not null,
  requester_id        uuid not null references users(id),
  dept_id             text references departments(id) on delete set null,
  impact              int not null default 1 check (impact between 1 and 3),
  urgency             int not null default 2 check (urgency between 1 and 3),
  priority            text not null default 'P3' check (priority in ('P1','P2','P3','P4')),
  status              text not null default 'New' check (status in
                        ('New','Pending Approval','Assigned','In Progress','Waiting on User','Resolved','Closed','Rejected')),
  assignee_id         uuid references users(id),
  fields              jsonb not null default '{}',
  attachment_url      text,
  is_major            boolean not null default false,
  csat                int check (csat between 1 and 5),
  approval_state      text check (approval_state in ('pending','approved','rejected')),
  approver_id         uuid references users(id),
  approval_reason     text,
  approval_decided_at timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  resolved_at         timestamptz,
  closed_at           timestamptz
);

create table if not exists ticket_messages (
  id         uuid primary key default gen_random_uuid(),
  ticket_id  text not null references tickets(id) on delete cascade,
  author_id  uuid references users(id),
  body       text not null,
  internal   boolean not null default false,   -- internal notes are never shown to employees
  created_at timestamptz not null default now()
);

create table if not exists ticket_events (
  id         uuid primary key default gen_random_uuid(),
  ticket_id  text not null references tickets(id) on delete cascade,
  actor_id   uuid references users(id),
  type       text not null,
  detail     text,
  created_at timestamptz not null default now()
);

-- 8. Email log (audit: e.g. proof that support received every new ticket)
create table if not exists email_log (
  id        uuid primary key default gen_random_uuid(),
  recipient text not null,
  kind      text not null,
  ticket_id text,
  subject   text,
  ok        boolean not null default true,
  sent_at   timestamptz not null default now()
);

-- 9. Indexes
create index if not exists tickets_requester on tickets (requester_id);
create index if not exists tickets_assignee  on tickets (assignee_id);
create index if not exists tickets_approver  on tickets (approver_id);
create index if not exists tickets_status    on tickets (status);
create index if not exists messages_ticket   on ticket_messages (ticket_id);
create index if not exists events_ticket     on ticket_events (ticket_id);
create index if not exists email_log_ticket  on email_log (ticket_id);

-- 10. Row Level Security: the browser never talks to the database. All access goes
--     through the server with the service key, which bypasses RLS. With RLS on and
--     no policies, the public "anon" key can read or write nothing.
do $$ declare tbl text; begin
  foreach tbl in array array['departments','users','sessions','settings','categories','canned_replies',
                             'kb_articles','tickets','ticket_messages','ticket_events','email_log'] loop
    execute format('alter table %I enable row level security', tbl);
  end loop;
end $$;

-- 11. Starter departments (rename or add more in the Admin Console)
insert into departments (id, name, icon, sort) values
  ('it',    '{"en":"IT","ar":"تقنية المعلومات"}',          '🖥️', 0),
  ('fin',   '{"en":"Finance","ar":"المالية"}',             '💰', 1),
  ('hr',    '{"en":"HR","ar":"الموارد البشرية"}',          '🧑‍🤝‍🧑', 2),
  ('sales', '{"en":"Sales","ar":"المبيعات"}',              '📈', 3),
  ('ops',   '{"en":"Operations","ar":"العمليات"}',         '🏭', 4),
  ('maint', '{"en":"Maintenance","ar":"الصيانة"}',          '🔧', 5)
on conflict (id) do nothing;

-- 12. Upgrades — safe to re-run on a database created by an earlier version of this file
--     Per-category choice: email the support mailbox for new tickets in this category?
alter table categories add column if not exists notify_support boolean not null default true;
--     Escalation: a technician hands a ticket to the IT manager, with a reason.
alter table tickets add column if not exists escalated_at      timestamptz;
alter table tickets add column if not exists escalated_by      uuid references users(id);
alter table tickets add column if not exists escalated_from    uuid references users(id);
alter table tickets add column if not exists escalation_reason text;

-- 13. Assets (device inventory) — safe to re-run
create table if not exists assets (
  id           text primary key,                 -- asset tag, e.g. LT-0142
  type         text not null default 'laptop',
  model        text not null default '',
  serial       text,
  owner_id     uuid references users(id) on delete set null,   -- who has it
  location     text,                             -- where it is, if not with a person
  status       text not null default 'in_stock' check (status in ('in_use','in_stock','repair','retired')),
  purchased_on date,
  warranty_end date,
  notes        text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
alter table assets enable row level security;
create index if not exists assets_owner on assets (owner_id);
--     A ticket can be linked to the device it is about.
alter table tickets add column if not exists asset_id text references assets(id) on delete set null;
create index if not exists tickets_asset on tickets (asset_id);

-- 14. Assets v2 — safe to re-run
--     Devices are numbered automatically (no asset tag to type in).
create sequence if not exists asset_seq start 1001;
create or replace function next_asset_id() returns text
  language sql volatile as $$ select 'AS-' || nextval('asset_seq')::text $$;
--     "Under warranty" checkbox; the end date only applies when it's ticked.
alter table assets add column if not exists has_warranty boolean not null default false;
update assets set has_warranty = true where warranty_end is not null and has_warranty = false;

-- 15. Stock register and purchase requests — safe to re-run
create table if not exists stock_items (
  id         uuid primary key default gen_random_uuid(),
  category   text not null default 'others',
  name       text not null,
  model      text,
  quantity   int  not null default 0 check (quantity >= 0),
  min_level  int  check (min_level >= 0),          -- at or below this = "Low Stock"
  notes      text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists stock_movements (       -- every change to a quantity, with who and why
  id             uuid primary key default gen_random_uuid(),
  item_id        uuid not null references stock_items(id) on delete cascade,
  change         int  not null,
  quantity_after int  not null,
  reason         text,
  actor_id       uuid references users(id),
  pr_id          text,
  created_at     timestamptz not null default now()
);
create table if not exists purchase_requests (
  id            text primary key,                  -- e.g. PR-1126 (month + year), PR-1126-2 …
  status        text not null default 'draft' check (status in ('draft','submitted','approved','rejected','ordered','partial','received','cancelled')),
  notes         text,
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  submitted_by  uuid references users(id),
  submitted_at  timestamptz,
  decided_by    uuid references users(id),
  decided_at    timestamptz,
  decision_note text,
  ordered_at    timestamptz,
  received_by   uuid references users(id),
  received_at   timestamptz
);
create table if not exists purchase_request_lines (
  id            uuid primary key default gen_random_uuid(),
  pr_id         text not null references purchase_requests(id) on delete cascade,
  line_no       int  not null,
  item_name     text not null,
  product_link  text,
  quantity      int  not null check (quantity > 0),
  unit_price    numeric(12,2) not null default 0 check (unit_price >= 0),
  stock_item_id uuid references stock_items(id) on delete set null   -- received quantities are added to this item
);
alter table stock_items            enable row level security;
alter table stock_movements        enable row level security;
alter table purchase_requests      enable row level security;
alter table purchase_request_lines enable row level security;
create index if not exists stock_movements_item on stock_movements (item_id);
create index if not exists pr_lines_pr on purchase_request_lines (pr_id);
create index if not exists pr_status on purchase_requests (status);

-- ════════════════════════════════════════════════════════════
-- 16. Laptop specs (upgrade-safe). Only filled in for devices of type "laptop":
--     { cpu, ram, storage, win11: "yes" | "no" | "", lifetime, recommendation }
-- ════════════════════════════════════════════════════════════
alter table assets add column if not exists specs jsonb;

-- ════════════════════════════════════════════════════════════
-- 17. Device location (fixed list of sites) and the date the holder received it (upgrade-safe).
--     assets.location now holds a site key: abis | khorshid | kafr_el_sheikh | beheira.
--     Old free-text values (from before the field was removed) are cleared.
-- ════════════════════════════════════════════════════════════
update assets set location = null where location is not null and location not in ('abis','khorshid','kafr_el_sheikh','beheira');
alter table assets add column if not exists received_on date;

-- ════════════════════════════════════════════════════════════
-- 18. Device allocation history (upgrade-safe): every time a device moves between
--     people (or back to IT), who had it, who got it, when, and who did it.
-- ════════════════════════════════════════════════════════════
create table if not exists asset_events (
  id          uuid primary key default gen_random_uuid(),
  asset_id    text not null references assets(id) on delete cascade,
  from_id     uuid references users(id) on delete set null,
  to_id       uuid references users(id) on delete set null,
  received_on date,
  note        text,
  actor_id    uuid references users(id) on delete set null,
  created_at  timestamptz not null default now()
);
alter table asset_events enable row level security;
create index if not exists asset_events_asset on asset_events (asset_id);

-- ════════════════════════════════════════════════════════════
-- 19. Company sector for each person (upgrade-safe): shell | chipsy | jammy (or empty).
-- ════════════════════════════════════════════════════════════
alter table users add column if not exists sector text;

-- ════════════════════════════════════════════════════════════
-- 20. Employee priority on an assigned device (upgrade-safe). The options themselves
--     (and device types, locations, company sectors, stock categories) are editable
--     lists kept in settings under the key "lists".
-- ════════════════════════════════════════════════════════════
alter table assets add column if not exists emp_priority text;

-- ════════════════════════════════════════════════════════════
-- 21. Editable priority levels, impact / urgency answers and custom statuses (upgrade-safe).
--     The allowed values now come from the Admin Console (settings), so the fixed lists
--     in the tickets table are relaxed. The app checks every value before saving.
-- ════════════════════════════════════════════════════════════
alter table tickets drop constraint if exists tickets_priority_check;
alter table tickets drop constraint if exists tickets_status_check;
alter table tickets drop constraint if exists tickets_impact_check;
alter table tickets drop constraint if exists tickets_urgency_check;
alter table tickets add constraint tickets_impact_check check (impact between 1 and 10);
alter table tickets add constraint tickets_urgency_check check (urgency between 1 and 10);

-- ════════════════════════════════════════════════════════════
-- 22. Purchase request numbers: one running number per request.
--     PR-001 … PR-999 (3 digits), then PR-1000, PR-1001 … (as many digits as needed).
--     Older formats are converted once: PR-00001 (previous version) keeps its number → PR-001;
--     month-based ids (PR-1126, PR-1126-2) get the next running numbers, oldest first.
--     Lines follow (ON UPDATE CASCADE); stock history and the email log are updated. Safe to re-run.
-- ════════════════════════════════════════════════════════════
create sequence if not exists pr_seq start 1;
create or replace function pr_fmt(n bigint) returns text language sql immutable as $$
  select 'PR-' || case when n < 1000 then lpad(n::text, 3, '0') else n::text end   -- lpad would cut 1000 to "100"
$$;
create or replace function next_pr_id() returns text language sql as $$
  select pr_fmt(nextval('pr_seq'))
$$;
alter table purchase_request_lines drop constraint if exists purchase_request_lines_pr_id_fkey;
alter table purchase_request_lines add constraint purchase_request_lines_pr_id_fkey
  foreign key (pr_id) references purchase_requests(id) on delete cascade on update cascade;
do $$
declare r record; nid text; last_n bigint;
begin
  -- 1) PR-00001 style (5 digits, from the previous version): same number, new format.
  for r in select id from purchase_requests where id ~ '^PR-0[0-9]{4}$' order by id loop
    nid := pr_fmt(substring(r.id from 4)::bigint);
    if not exists (select 1 from purchase_requests where id = nid) then
      update purchase_requests set id = nid where id = r.id;
      update stock_movements set pr_id = nid where pr_id = r.id;
      update email_log set ticket_id = nid where ticket_id = r.id;
    end if;
  end loop;
  -- 2) Anything that isn't a number the sequence has handed out (e.g. month-based PR-1126): next numbers.
  select case when is_called then last_value else 0 end into last_n from pr_seq;
  for r in select id from purchase_requests
           where not (id ~ '^PR-[0-9]{3,}$' and pr_fmt(substring(id from 4)::bigint) = id and substring(id from 4)::bigint <= last_n)
           order by created_at, id loop
    nid := next_pr_id();
    update purchase_requests set id = nid where id = r.id;
    update stock_movements set pr_id = nid where pr_id = r.id;
    update email_log set ticket_id = nid where ticket_id = r.id;
  end loop;
end $$;

-- ════════════════════════════════════════════════════════════
-- 23. Optional serial number on stock items (upgrade-safe). Empty unless filled in.
-- ════════════════════════════════════════════════════════════
alter table stock_items add column if not exists serial text;

-- ════════════════════════════════════════════════════════════
-- 24. New Joiner / Leaver form: choose Joiner or Leaver, then the matching required questions
--     (joiner: name, job position, mobile, start date; leaver: email, job position, device, last day).
--     Applied once (only if the form doesn't have these questions yet); admins can still edit it after.
-- ════════════════════════════════════════════════════════════
update categories set fields = '[{"k": "kind", "kind": "select", "label": {"en": "Joiner or leaver?", "ar": "انضمام أم مغادرة؟"}, "opts": [{"en": "Joiner", "ar": "موظف جديد (انضمام)"}, {"en": "Leaver", "ar": "موظف مغادر"}]}, {"k": "j_name", "kind": "text", "label": {"en": "Full name", "ar": "الاسم الكامل"}, "ph": {"en": "New employee''s full name", "ar": "الاسم الكامل للموظف الجديد"}, "when": {"k": "kind", "v": 0}}, {"k": "j_job", "kind": "text", "label": {"en": "Job position", "ar": "المسمى الوظيفي"}, "when": {"k": "kind", "v": 0}}, {"k": "j_mobile", "kind": "tel", "label": {"en": "Mobile number", "ar": "رقم الموبايل"}, "ph": {"en": "e.g. 01012345678", "ar": "مثال: 01012345678"}, "when": {"k": "kind", "v": 0}}, {"k": "j_start", "kind": "date", "label": {"en": "Start date", "ar": "تاريخ البدء"}, "when": {"k": "kind", "v": 0}}, {"k": "l_email", "kind": "email", "label": {"en": "Email", "ar": "البريد الإلكتروني"}, "ph": {"en": "name@dar-elsalam.org", "ar": "name@dar-elsalam.org"}, "when": {"k": "kind", "v": 1}}, {"k": "l_job", "kind": "text", "label": {"en": "Job position", "ar": "المسمى الوظيفي"}, "when": {"k": "kind", "v": 1}}, {"k": "l_device", "kind": "text", "label": {"en": "Device", "ar": "الجهاز"}, "ph": {"en": "e.g. Dell Latitude 5440, SN 123…", "ar": "مثال: Dell Latitude 5440، الرقم التسلسلي…"}, "when": {"k": "kind", "v": 1}}, {"k": "l_last", "kind": "date", "label": {"en": "Last working day", "ar": "آخر يوم عمل"}, "when": {"k": "kind", "v": 1}}]'::jsonb
 where id = 'onboard' and fields::text not like '%j_mobile%';

-- ════════════════════════════════════════════════════════════
-- 25. Fixed priority per category (upgrade-safe). 'ask' = the employee answers "how urgent?";
--     'top' = always the highest priority level; or a priority id (e.g. 'P2').
--     New Joiner / Leaver is set to 'top' once (a later choice in the Admin Console is kept).
-- ════════════════════════════════════════════════════════════
alter table categories add column if not exists fixed_prio text;
update categories set fixed_prio = 'top' where id = 'onboard' and fixed_prio is null;

-- ════════════════════════════════════════════════════════════
-- 26. Leaver form: the "Device" answer is filled automatically with the devices assigned
--     (in Assets) to the email entered above. Applied once; still editable in the Admin Console.
-- ════════════════════════════════════════════════════════════
update categories
   set fields = (select jsonb_agg(case when f->>'k' = 'l_device' then f || '{"fill":"devices"}'::jsonb else f end order by n)
                   from jsonb_array_elements(fields) with ordinality as x(f, n))
 where id = 'onboard' and fields::text like '%"l_device"%' and fields::text not like '%"fill"%';

-- ════════════════════════════════════════════════════════════
-- 27. Per-category wording / removal of the two built-in questions (upgrade-safe):
--     { "title": { "show", "label", "ph" }, "desc": { … } }. Empty = shown with the standard wording.
-- ════════════════════════════════════════════════════════════
alter table categories add column if not exists basics jsonb;

-- ════════════════════════════════════════════════════════════
-- 28. Attachments on ticket replies (upgrade-safe).
--     Files are kept in a PRIVATE Supabase Storage bucket "ticket-files"; the app hands out
--     short-lived links only to people allowed to see the ticket (internal notes: IT only).
-- ════════════════════════════════════════════════════════════
alter table ticket_messages add column if not exists attachments jsonb;
do $$
begin
  if exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    insert into storage.buckets (id, name, public) values ('ticket-files', 'ticket-files', false)
    on conflict (id) do nothing;
  end if;
end $$;

-- ════════════════════════════════════════════════════════════
-- 29. Change log for the Weekly report (upgrade-safe): one row per change that isn't already
--     recorded elsewhere (devices, stock items, purchase requests, people, settings …).
--     Ticket history, device hand-overs and stock quantity changes come from their own tables.
-- ════════════════════════════════════════════════════════════
create table if not exists activity_log (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  actor_id   uuid references users(id) on delete set null,
  area       text not null,          -- assets | stock | purchases | users | settings
  action     text not null,          -- added | edited | deleted | submitted | approved | …
  ref        text,                   -- device / item / request number, person, …
  en         text not null,
  ar         text not null
);
alter table activity_log enable row level security;
create index if not exists activity_log_time on activity_log (created_at);

-- ════════════════════════════════════════════════════════════
-- 30. Serial numbers per stock unit (upgrade-safe). One row per unit; a unit taken out of
--     stock keeps its row (in_stock = false) with when / who / why. The same serial can't be
--     in stock twice. Serials typed in the old single "Serial number" box move here once.
-- ════════════════════════════════════════════════════════════
create table if not exists stock_serials (
  id         uuid primary key default gen_random_uuid(),
  item_id    uuid not null references stock_items(id) on delete cascade,
  serial     text not null,
  in_stock   boolean not null default true,
  added_at   timestamptz not null default now(),
  added_by   uuid references users(id) on delete set null,
  out_at     timestamptz,
  out_by     uuid references users(id) on delete set null,
  out_reason text
);
alter table stock_serials enable row level security;
create index if not exists stock_serials_item on stock_serials (item_id);
create unique index if not exists stock_serials_unique_in_stock on stock_serials (lower(serial)) where in_stock;
alter table stock_movements add column if not exists serials jsonb;
insert into stock_serials (item_id, serial)
  select s.id, trim(s.serial) from stock_items s
   where coalesce(trim(s.serial), '') <> '' and s.quantity > 0
     and not exists (select 1 from stock_serials x where x.item_id = s.id and lower(x.serial) = lower(trim(s.serial)))
on conflict do nothing;
update stock_items set serial = null where serial is not null;

-- ════════════════════════════════════════════════════════════
-- 31. Cancelling a purchase request (upgrade-safe). An IT manager / admin can cancel a request
--     that is submitted, approved or ordered (not yet received), with a reason. It keeps its number.
-- ════════════════════════════════════════════════════════════
alter table purchase_requests drop constraint if exists purchase_requests_status_check;
alter table purchase_requests add constraint purchase_requests_status_check
  check (status in ('draft','submitted','approved','rejected','ordered','partial','received','cancelled'));
alter table purchase_requests add column if not exists cancelled_by uuid references users(id);
alter table purchase_requests add column if not exists cancelled_at timestamptz;
alter table purchase_requests add column if not exists cancel_note  text;

-- ════════════════════════════════════════════════════════════
-- 32. Handheld holders (upgrade-safe). Handhelds are held by people who aren't system users,
--     so the holder is a typed full name (at least 3 names) in English and in Arabic — no email.
--     Handheld specs (battery, current Android version, upgradeable to) live in the existing specs column.
-- ════════════════════════════════════════════════════════════
alter table assets add column if not exists holder_name    text;
alter table assets add column if not exists holder_name_ar text;
alter table assets add column if not exists holder_sector  text;   -- company sector of the typed holder (Lists → Sectors)

-- ════════════════════════════════════════════════════════════
-- 33. Device history (upgrade-safe). One timeline per device, whoever holds it: added, handed over
--     (system users and typed handheld holders), returned to IT, every field changed (before → after),
--     retired, deleted (with the admin's reason). Rows have no link to assets(id), so a deleted
--     device's history is kept. Old hand-overs and old logged device changes are copied in once.
-- ════════════════════════════════════════════════════════════
create table if not exists asset_history (
  id          uuid primary key default gen_random_uuid(),
  asset_id    text not null,
  asset_label text,                                   -- model · serial at that time
  kind        text not null,                          -- added | handover | returned | edited | retired | deleted | legacy
  changes     jsonb not null default '[]'::jsonb,     -- [{ "f": "spec.ram", "from": "8 GB", "to": "16 GB" }, …]
  note        text,
  note_ar     text,
  actor_id    uuid references users(id) on delete set null,
  actor_name  text,
  legacy_ref  text unique,                            -- set on rows copied from the old logs (so copying runs once)
  created_at  timestamptz not null default now()
);
alter table asset_history enable row level security;
create index if not exists asset_history_asset on asset_history (asset_id, created_at);

-- Copy old hand-overs (only those from before the new history started).
insert into asset_history (asset_id, asset_label, kind, changes, note, actor_id, actor_name, legacy_ref, created_at)
select e.asset_id,
       a.model || coalesce(' · SN ' || a.serial, ''),
       case when e.to_id is null then 'returned' else 'handover' end,
       jsonb_build_array(jsonb_build_object('f', 'holder',
         'from', case when fu.id is null then null else jsonb_build_object('en', fu.name, 'ar', '') end,
         'to',   case when tu.id is null then null else jsonb_build_object('en', tu.name, 'ar', '') end))
       || case when e.received_on is null then '[]'::jsonb
               else jsonb_build_array(jsonb_build_object('f', 'received', 'from', null, 'to', to_char(e.received_on, 'YYYY-MM-DD'))) end,
       e.note, e.actor_id, au.name, 'ev:' || e.id, e.created_at
  from asset_events e
  left join assets a  on a.id  = e.asset_id
  left join users  fu on fu.id = e.from_id
  left join users  tu on tu.id = e.to_id
  left join users  au on au.id = e.actor_id
 where e.created_at < coalesce((select min(created_at) from asset_history where legacy_ref is null), now() + interval '1 day')
on conflict (legacy_ref) do nothing;

-- Copy old logged device changes (added / edited / retired / deleted). They only say what the log said then.
insert into asset_history (asset_id, kind, changes, note, note_ar, actor_id, actor_name, legacy_ref, created_at)
select l.ref,
       case when l.action in ('added', 'retired', 'deleted') then l.action else 'legacy' end,
       '[]'::jsonb, l.en, l.ar, l.actor_id, au.name, 'log:' || l.id, l.created_at
  from activity_log l
  left join users au on au.id = l.actor_id
 where l.area = 'assets' and l.ref is not null and l.action in ('added', 'edited', 'retired', 'deleted')
   and l.created_at < coalesce((select min(created_at) from asset_history where legacy_ref is null), now() + interval '1 day')
on conflict (legacy_ref) do nothing;

-- ════════════════════════════════════════════════════════════
-- 34. Stock ↔ devices (upgrade-safe). Taking items out of Stock can name the device they go into /
--     with (optional) and a ticket (optional); a part can be returned to Stock from the device.
--     Until this is run, Stock works as before and the device box stays hidden.
-- ════════════════════════════════════════════════════════════
alter table stock_movements add column if not exists asset_id  text;   -- device it went into / came back from
alter table stock_movements add column if not exists ticket_id text;   -- optional ticket it was used for
alter table stock_movements add column if not exists return_of uuid;   -- a return: the "out" movement it gives back
alter table stock_serials   add column if not exists asset_id  text;   -- device a serial-numbered unit is in
create index if not exists stock_movements_asset on stock_movements (asset_id);

-- ════════════════════════════════════════════════════════════
-- 35. Partial deliveries for purchase requests (upgrade-safe). Receiving can record how many of
--     each item arrived (plus optional serial numbers); the request stays "Partly received" until
--     the rest arrives, or an IT manager / admin closes it with a reason ("the rest won't arrive").
--     Until this is run, "Mark as received" works as before (everything at once).
-- ════════════════════════════════════════════════════════════
alter table purchase_requests drop constraint if exists purchase_requests_status_check;
alter table purchase_requests add constraint purchase_requests_status_check
  check (status in ('draft','submitted','approved','rejected','ordered','partial','received','cancelled'));
alter table purchase_request_lines add column if not exists received_qty int not null default 0;
alter table purchase_requests      add column if not exists short_note text;   -- why a part-delivered request was closed
-- requests received before this section existed: everything on them arrived
update purchase_request_lines l set received_qty = l.quantity
  from purchase_requests p where p.id = l.pr_id and p.status = 'received' and l.received_qty = 0;

-- ════════════════════════════════════════════════════════════
-- 36. Maintenance contacts + who may receive purchase requests (upgrade-safe).
--     • maintenance_contacts: the repair / maintenance people IT deals with (name, numbers, location).
--       Every IT team member can see, add, edit and delete them.
--     • users.can_receive_pr: people (IT team only) an admin allows to receive ANY purchase request —
--       state what arrived and what didn't; what arrived is added to stock. Admins can always receive.
--       Until this is run, every IT team member can receive (as before) and the contacts page asks for this section.
-- ════════════════════════════════════════════════════════════
create table if not exists maintenance_contacts (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  phone      text not null,
  phone2     text,
  location   text,
  services   text,             -- what they repair / service
  notes      text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_by uuid references users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table maintenance_contacts enable row level security;
alter table users add column if not exists can_receive_pr boolean not null default false;

-- ════════════════════════════════════════════════════════════
-- 37. Maintenance contacts: several contact people + location link (upgrade-safe).
--     people = [{ "name": "...", "phone": "..." }, …] (one row per contact person, added with “+”);
--     location_link = a map link (https://…); location stays as the written address / description.
-- ════════════════════════════════════════════════════════════
alter table maintenance_contacts add column if not exists people jsonb not null default '[]'::jsonb;
alter table maintenance_contacts add column if not exists location_link text;
alter table maintenance_contacts alter column phone drop not null;
-- contacts saved before this section: their one or two numbers become contact rows
update maintenance_contacts
   set people = jsonb_build_array(jsonb_build_object('name', '', 'phone', phone))
             || case when coalesce(phone2, '') <> '' then jsonb_build_array(jsonb_build_object('name', '', 'phone', phone2)) else '[]'::jsonb end
 where people = '[]'::jsonb and coalesce(phone, '') <> '';
