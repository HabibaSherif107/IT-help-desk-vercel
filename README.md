# IT Help Desk: Dar El Salam

A standalone ticketing system for **IT problems and IT requests only**. Employees raise tickets, the IT team works them, managers approve purchases and joiner/leaver requests, and an admin controls everything from an Admin Console. It is fully bilingual (English / Arabic, right-to-left).

This system is **completely independent of Taskflow**:
- its own code (this repository)
- its own database
- its own website address
- its own sign-in
- its own users and departments
- its own email mailbox

Nothing is shared, so changes in one can never affect the other.

> Going live? Follow **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**: Supabase, Zoho Mail, Zoho sign-in, Vercel and your domain, step by step.

---

## PART 1: For everyone (plain language)

### Who uses it
| Role | Sees | Can do |
|---|---|---|
| 👤 **Employee** | Help Center, My Requests, Knowledge Base | Search quick fixes, raise tickets, chat with IT, close a resolved ticket, or escalate it if it's still not fixed |
| 🛠️ **IT Agent** | Ticket Queue, Assets, Stock, Purchase Requests, My Requests, Knowledge Base | Take tickets, reply, write private notes, change status/priority, resolve, **escalate to the IT manager**, add and update devices, update stock, raise purchase requests |
| 👑 **IT Manager** | Everything an agent sees, plus Dashboard, Approvals, Auto-assignment | Approve or reject requests and purchase requests, delete stock items |
| 🛡️ **Admin** | Admin Console, plus everything above | Everything an IT manager can do (approvals, escalations, purchase approvals, auto-assignment), plus manage people, departments, categories, questions, priorities, statuses, replies, articles, dropdown lists and settings |
| *Any manager* | Approvals (when someone they manage asks for something) | Approve or reject that person's requests |

### Clickable cards
Every summary card is clickable, and the card numbers follow the filters on the page:
- **Assets:** see below.
- **Stock:** *Items* / *Units in stock* show everything; *Low stock* / *Out of stock* show only those items (click again for all). The counts follow the search, category and date filters.
- **Purchase Requests:** *Waiting approval* (and its total) opens that tab; *Approved / Ordered* shows requests still to be received (click again for All). The counts follow the search, "created by" and date filters.
- **Dashboard:** each card opens the Ticket Queue on the matching tab (Open, Urgent, Resolved in the last 7 days, Closed, Waiting approval, Waiting on employee, Escalated).

### Assets (device inventory)
IT keeps a list of company devices: type (Laptop, Desktop, PC, Monitor, Printer / Scanner, Mobile phone, Network device, Accessory, Other), make/model, serial number, who has it, status (*In use, In stock, Needs repair, Retired*), purchase date and warranty. Tick **Under warranty** to enter the warranty end date. Devices are numbered automatically, so there's no tag to type in.
- The **Assets** page shows totals, devices in repair, and warranties ending within 90 days or already expired. **Each card at the top is clickable** (a sixth card, **Retired**, lists retired devices; a seventh, **Deleted**, lists deleted devices with who deleted them, when and why — open one to see its full kept history): it filters the list to those devices (click it again to show everything). Below the cards are these filters: **type**, **model** (every model with how many devices of it match, e.g. *Dell Latitude 5420 (6)*; spaces and capital letters are ignored, so the same model typed two ways counts together), **department**, **sector**, **location**, **recommendation** (Keep / Replace within a year / Retire / Not decided yet), and **filter by name or serial number**: type a holder's name or a serial number and press Enter (or comma) to add it, and add as many as you like; the list shows devices that match any of them (names in English or Arabic). *Clear filters* resets them. **The numbers on the cards follow these filters** — pick a type, model or department and every card shows the count for just those devices; card and filters combine.
- **Filter by department and company sector:** the list can be filtered by the department and/or the company sector (Shell, Chipsy, Jammy) of the person holding the device, or by *No department* / *No sector*. Each holder's department and sector are shown under their name.
- **Employee priority** (High / Medium / Low by default, editable) appears once the device is assigned to someone, also in *Allocate to…*. It is cleared when the device returns to IT, and the list can be filtered by it.
- **Location** is picked from a list (editable in the Admin Console): *Abis, Khorshid, Kafr El Sheikh, Beheira / Damanhour*. The list can be filtered by location.
- **Received by holder on** sits next to the purchase date. Like every date, it stays empty unless you enter it. It can't be before the purchase date and is cleared when the device comes back to IT.
- **⇄ Allocate to…** (on a device's page) moves the device to another person or back to IT stock, with an optional received date, location and note. If the new person already has a device, you can **swap**: their device goes to the previous holder in the same step. Every move is kept in the device's **Allocation history** (from → to, date, who did it).
- **Laptops and PCs have a Specs section** (their **Make & model** box sits at the top of it): processor, RAM, storage, Windows 11 compatibility (Compatible / Not compatible / Not checked yet), expected lifetime and a recommendation chosen from a fixed list (*Keep and upgrade SSD/RAM if needed*, *Replace within 1 year*, *Retire immediately*). It only appears when the type is *Laptop* or *PC*. The main specs and a Win 11 ✓/✕ show under the device in the list, and you can search by them.
- **Handheld IMEI 1 / IMEI 2** (optional, next to the serial number): 15 digits each; spaces are removed; the two can't be the same and an IMEI can't already be on another device. They show in the device window, are included in the name / serial filter and the device search, and changes are recorded in the device history.
- **🛠️ Maintenance contacts** (IT team, needs `schema.sql` section 36): a page listing the repair / maintenance people the IT team deals with. Each has a name (workshop, company or person) and **contact people**: one or more name + number rows, each with an optional **role** (e.g. Owner, Technician — shown beside the name), with **+ Add contact name & number** for more (needs section 37). It also has a written location, a **location link** (`https://…`, shown as *Open location*; without a link, *Map* searches the written location), what they repair and notes. Tap a number to call it from a phone or iPad. Search covers every field. Every IT team member can add, edit and delete contacts.
- **Device history** (IT only, in each device's window): one timeline per device whoever holds it — *Added*, *Handed over* / *Returned to IT stock* (system users and typed handheld holders, names as they were then), every changed field as before → after (status, location, serial, warranty, specs, recommendation…), *Retired* and *Deleted*. Old hand-overs and old logged changes are copied in once when schema.sql section 33 is run.
- **Stock ↔ devices** (IT, needs schema.sql section 34): when taking items out of Stock you can pick the **device** they go into / with (search by model, serial or holder) and a **ticket** — both optional. The part then shows in the device's history (*Part from stock*), in the device window's **Parts & accessories from stock** list, in the stock item's history (clickable device), in the ticket's history (*Part used*) and in the weekly report. **Return to stock** (with a reason) puts a part back: quantity and serial number return to Stock and both histories record it. **Specs reminder:** after a *Spare Parts* item goes into a laptop, PC or handheld, the app offers to update its RAM / Storage — nothing changes unless you save. **Link to device afterwards:** an older take-out that wasn't linked has a *Link to device* button in the stock item's history; linking it adds it to the device's parts and history ("linked to this device afterwards by …", with the original date and person). In the **weekly report**, a stock line that went into a device also has an *Open device* link. Before section 34 is run, Stock works as before and the device box is hidden.
- **Deleting a device:** admins only, and a reason is required. Devices with tickets can't be deleted (retire them instead). The history is kept and ends with who deleted it and why; the weekly report shows the reason.
- **Handhelds** (type *Handheld* — the built-in one, or any type whose name in Admin Console → Lists says "Handheld"): the holder usually has no system account, so **Assigned to** is typed: the full name in **English** and in **Arabic**, at least 3 names each (e.g. *Ahmed Mohamed Hany* / *أحمد محمد هاني*), no email, plus their **Company sector** (from Admin Console → Lists → Sectors; it shows in the list and works with the "All sectors" filter). Leave both names empty when it's in IT stock. *Received by holder on* opens once a name is typed. Specs: processor, RAM, storage, **battery**, **current Android version** and **upgradeable to**, expected lifetime and a Recommendation: **Keep**, **Replace within a year** or **Retire** (laptops and PCs keep their longer wording). Handhelds are handed over by editing the holder's name (the *Allocate* button isn't used for them). Needs schema.sql section 32.
- Clicking a device shows its details and **every ticket about it**.
- When raising a ticket, employees can pick **their own device**. IT can link or change the device on any ticket, and the device appears in the ticket emails.
- IT agents and managers can add and edit devices. Only the IT manager or an admin can delete one, and a device with tickets can only be *Retired*, so its history is kept.

### Stock (replaces the "IT Stock" sheet)
Same columns as the sheet: **Category · Item name · Brand / Model · Quantity in stock · Minimum level · Status · Notes**, with the same categories (Hardware, Handhelds, Laptops, Cables & Adapters, Networking, Accessories, Spare Parts, Others).
- **Status works like the sheet's formula.** Quantity 0 shows *Out of Stock*. At or below the minimum level it shows *Low Stock*. Otherwise it shows *In Stock*. The top of the page counts items, units, low stock and out of stock.
- **Quantities only change through "Adjust quantity"** (add or take out, plus a required reason such as "Given to Sara" — if the number or the reason is missing, pressing Save says what to fill in). Every change is saved in the item's **Quantity history** with who made it and when.
- **Request more** opens a new purchase request with that item already filled in.
- **🧾 Restock low items** (top of the Stock page) opens one purchase request with every *Low* / *Out of Stock* item already filled in: name and model, a suggested quantity (back to twice the minimum level), and the link to the stock item so receiving it adds to stock. Add prices and submit as usual.
- **Serial numbers per unit:** one item (e.g. *Dell P2422H monitor*, quantity 2) can hold a different serial number for each unit. Type them one per line when adding the item or adding units; when taking units out, tick **which** serials are leaving. The item window lists the serials in stock ("2 of 2 units have a serial number"), lets you add serials later to units that arrived without one (e.g. from a purchase request) and remove one typed by mistake. Serials are optional, never more than the units in stock, and the same serial can't be in stock twice. The stock list can be searched by serial; the quantity history and the Weekly report show which serials went in or out.

### Purchase Requests (replaces the "IT Purchase Request" sheet)
Same layout as the sheet: **# · Item name · Product link · Quantity · Unit price (EGP) · Total price (EGP)**, with the **Grand total** worked out automatically. Each request gets its own running number that is never reused: `PR-001` … `PR-999`, then `PR-1000`, `PR-1001` …. Requests made with earlier formats are converted once when `schema.sql` is run (`PR-00001` → `PR-001`; month-based ones such as `PR-1126` get the next running numbers).
- The paper signatures are now steps in the app: **Draft → Submit for approval → Approved / Rejected → Ordered → Received.** The *Submitted by* and *Approved by* boxes fill in automatically with names and dates.
- **Who receives purchase requests** (needs `schema.sql` section 36): receiving (recording what arrived and what didn't, which updates stock) is done only by people an admin allows, plus admins. In **Admin Console → Users & roles**, edit a technician or IT manager and switch on **Can receive purchase requests**; people who have it show "📥 Receives PRs" in the list. Only IT team members can be given it. Creating a request doesn't make you its receiver. On the **Purchase Requests** page a note at the top tells each person the rule. People who can receive see "You can receive purchase requests…" and a **To receive** tab (approved, ordered and partly received requests). Everyone else sees who does the receiving, and inside a request "Waiting to be received by: …". Everyone has a **My requests** tab for the requests they created. An admin using *View as* (technician / IT manager) keeps the right to receive, and *My requests* shows the admin's own requests. In the receive window, type 0 for an item that didn't arrive (the *Everything arrived* / *Clear* buttons at the top fill in all items at once). If section 35 hasn't been run, the request window says so ("Receive items" then adds everything). The server refuses a receive from anyone without the permission. Before section 36 is run, every IT team member can receive, as before.
- **Partial deliveries** (needs `schema.sql` section 35): **Receive items** opens a table laid out like the request: item name, product link, quantity ordered, **quantity received** (typed by the person receiving) and an optional **serial numbers** box (1 per line). Enter how many arrived (it starts at everything still due; *Everything arrived* / *Clear* fill it in) and, optionally, their **serial numbers** (one per line). Only what arrived goes into stock. Under each quantity box, "N still to receive" updates as you type (ordered − already received − what you entered; green at 0, red if the number is too high). Every partly received or received request shows a **Received x/y** note beside each item (also on Print / PDF). If anything is still missing, the request shows **Partly received**, and **Receive more** takes the next delivery (as many times as needed). When the last item arrives it becomes **Received**. If the rest will never come, an IT manager / admin presses **Close — rest won't arrive** with a reason. What arrived stays in stock and the reason is shown on the request. A partly received request can't be cancelled. Each delivery is its own line in the item's quantity history and in the Weekly report (what arrived and what's still missing). Before section 35 is run, *Receive items* takes everything in at once, as before.
- **Cancel request (IT managers and admins):** a request that is waiting for approval, approved or ordered — but not yet received — can be cancelled with a required reason (e.g. approved by mistake, no longer needed, supplier out of stock). It keeps its number and history, shows **Cancelled** with who cancelled it, when and why, adds nothing to stock, and can't be reopened, ordered, received or deleted. The submitter is emailed and it appears in the Weekly report. Needs `schema.sql` section 31.
- **✎ Edit & resubmit (cancelled requests):** opens a new request with the cancelled one's items, quantities, prices and notes already filled in. Change what you need and send it: it gets a **new number**, its notes say which cancelled request it replaces, and the cancelled one stays cancelled. A technician's goes for approval; an IT manager's or admin's goes straight to Ordered. Available to the person who made or submitted it, IT managers and admins.
- **Download PDF** (one button, on every request's row and in its window, for every status): the app makes the PDF itself, so it works the same on a computer, iPad or iPhone. The page looks exactly as on screen (Arabic included), **text can be selected, copied and searched**, and every **Open link** is clickable (full address inside, shop name under it). The sheet shows where the request stands: a *DRAFT* or *CANCELLED* banner, the order date, who received it, and who rejected / cancelled it and why. Cancelled requests also have **Edit & resubmit** on their row. Next to it, **Print** opens the same sheet and goes straight to the printer — nothing is saved on the device (links on paper can't be clicked; use Download PDF for clickable links). Uses free libraries and the DejaVu Sans font kept in `vendor/` (see `vendor/LICENSES.txt`), loaded only when someone downloads a PDF. The purchase-request **emails** show links the same way ("Open link · amazon.eg"); their plain-text copy keeps the full address.
- **Drafts are private:** a draft is seen only by the person who wrote it — not the IT manager or admins — until it's submitted. (A rejected request that the technician edits becomes a draft again, so it is private again until re-submitted.) Others' drafts don't appear in the Weekly report either.
- **IT managers and admins skip approval:** their own requests go **Draft → Ordered → Received** ("🛒 Mark as ordered (no approval needed)"); they are recorded as both submitter and approver. Technicians still submit for approval.
- When a request is submitted, the IT managers and admins get a bilingual email listing the items and the total. The person who submitted it is emailed the decision; a rejection includes the reason. A manager can't approve their own request.
- A rejected request can be fixed and submitted again. Drafts and rejected requests can be deleted.
- When a request is marked **Received**, **every line goes into stock as listed**: a line linked to a stock item adds to it; any other line adds to the stock item with the same name, or becomes a new stock item (noted *Added from purchase request PR-… / أُضيف من طلب الشراء PR-…*). Each item's quantity history shows *Received from purchase request PR-…* in English or Arabic.
- **Print** gives a printable page with the same look as the sheet, including signature lines.

### Priorities, questions and statuses (Admin Console)
- **Priority & questions:** add (up to 8), remove, rename, recolour and reorder priority levels. The top level is the most urgent: the top two count as *Urgent* in the queue and dashboard. Add or remove answers to *Who is affected?* and *How urgent is it?* (2–5 each). The priority matrix grows or shrinks to match, and new cells start at the least urgent level. A priority level that tickets use can't be deleted.
- **Statuses:** the 8 built-in statuses (🔒) drive the ticket workflow, so they can be renamed and recoloured but not deleted. You can add up to 10 of your own (for example *On hold – waiting for parts*). They count as open, and IT can set them on a ticket. A status that tickets are in can't be deleted.

### "View as" (admins only)
At the bottom of the left menu, admins have a **👁 View as** switch: *Admin (me)*, *Employee*, *IT Agent* or *IT Manager*. While previewing, the whole help desk (menus, pages, what you can see and do) behaves exactly as it would for that role. The server enforces it, not just the screen. A yellow banner shows you're in preview, with **Back to Admin**.
- You act as yourself: anything you do (raise a ticket, approve, adjust stock) is real and recorded under your name.
- The preview lasts for that browser tab until you switch back or close the tab.
- Only real admins can use it, and it can only lower access, never raise it.

### Dropdown lists (Admin Console → Dropdown lists)
Admins can add, rename, reorder and delete the options of these dropdowns, in English and Arabic: **Device types, Locations, Company sectors, Employee priority, Stock categories**. Press **Save changes** when done.
- Renaming updates everywhere at once (devices and people keep pointing at the same option).
- An option that is still in use can't be deleted. The message says how many items use it; change those first.
- A list can't be emptied, and the same name can't appear twice.
- Departments, ticket categories, priorities and statuses have their own tabs. Device status (In use / In stock / Needs repair / Retired), Windows 11 compatibility and the specs Recommendation stay fixed, because the app relies on them.

### People: department and company sector
In **Admin Console → Users & roles** you can search people and filter **Signed in** / **Not signed in yet** (with the last sign-in time). Each person has a **Department** and, next to it, a **Company sector** chosen from a fixed list: *Shell, Chipsy, Jammy*. The sector also shows as a column in the people table.

### Weekly report (admins only)
**📈 Weekly report** in the menu shows everything that changed in one week (Sunday → Saturday; ← / → to move between weeks, or pick any dates):
- **Summary:** tickets opened / resolved / escalated and approvals decided; purchase requests submitted / approved / received; stock units in and out and items added; devices added, handed over, returned and retired / deleted; people added; settings changes. Click a box to show only that area.
- **One log of every change**, newest first, with when, the area, what changed and who did it: ticket history, purchase-request steps (with totals), stock quantity changes (with the reason), stock items added / edited / deleted, devices added / edited / deleted / handed over / returned, people added or edited, and every Admin Console change. Filter by area, person or text.
- **Click any line to open exactly that item:** the ticket, device, stock item or purchase request opens in its own window; a person opens Admin Console → Users already searched for them; a settings change opens the matching Admin Console tab. Something deleted since then can't be opened (a message says so).
- Technicians and IT managers don't see the report (not in their menu, and the server refuses it).
- **🖨 Print** gives a one-page report; **⬇ Download (Excel)** saves the log as a CSV that opens in Excel (Arabic included).
Changes made before this feature existed only appear where they were already recorded (tickets, device hand-overs, stock quantities).

### Attachments in replies
In a ticket, **📎** next to *Send* attaches up to **5 files per reply** (3 MB each; photos are shrunk automatically). Employees and IT can attach; IT can also attach to internal notes. Files are stored in a **private** Supabase Storage bucket (`ticket-files`, created by `schema.sql`) and opened through short-lived links only by people who can see that message (internal notes: IT only). Photos and PDFs open in a new tab; other files download. Emails list the file names and point to the ticket. Program files (.exe, .bat, .js …) are refused.

### Ticket window size
Next to ✕ in a ticket: **⛶ Maximize** (full screen; ❐ to go back), and **– Minimize**, which shrinks the ticket to a bar at the bottom (number and title) so the rest of the help desk stays usable; click the bar to bring it back. Maximized or normal is remembered for the next ticket.

### Mixed English / Arabic text
Every text box takes its writing direction from what is typed: start in Arabic and it runs right-to-left, start in English and it runs left-to-right; in multi-line boxes each line decides for itself. Text people wrote (ticket titles, descriptions, messages, notes, device models, stock items, purchase-request items) is shown the same way, and the emails too. Email, phone, link and serial-number boxes always stay left-to-right. The page layout itself still follows the chosen language.

### Filters and counts
- **Whose tickets:** IT sees every ticket. In the Ticket Queue, admins and IT managers also get an **Assigned to** filter (any technician, or *Unassigned*), and a **My team** tab with the open tickets of their direct team: the people whose *Manager* is set to them in Users & roles (marked 👥 in the filter).
- **Technicians only see their own work:** unassigned tickets (to pick up), tickets assigned to them, tickets they escalated (to follow them) and their own requests. A ticket assigned to another person — by the admin, by auto-assignment or by escalation — is hidden from other technicians. IT managers and admins see every ticket.
- **A colleague's ticket is watch-only:** any IT member (technician, IT manager or admin) can see a ticket assigned to someone else but can only add **internal notes** and attachments for the person handling it. They can change, resolve, reassign or escalate a ticket only when it is assigned or escalated to them (unassigned tickets can still be picked up). Approving requests is not affected. **Exception — technician away:** the technician's own manager (the *Manager* set in Users) sees a **Reassign** box on that technician's open tickets and can hand the ticket to another technician. Nothing else can be changed that way, it can't be left unassigned, and other managers and admins can't do it. The new technician is emailed and History records who reassigned it.
- **Order:** every list of tickets, approvals and purchase requests is *newest first* (FILO): the latest is on top and the oldest at the bottom. Use the Urgent tab or the priority filter to focus on priority.
- **Date filters everywhere there are dates:** Ticket Queue, My Requests, Approvals, Assets, Stock, Purchase Requests and Users & roles each have a 📅 filter: *Any date*, *On a day* or *Between dates*. Where a list has several dates you choose which one (e.g. a device's purchase date, received date or warranty end; a purchase request's created, submitted, approved/rejected or received date; a person's added or last sign-in date).
- Other filters: users by department, company sector and role; purchase requests by text (number, item, notes) and by who created them; My Requests by text.
- **Menu counts:** Ticket Queue shows the number of open tickets, Approvals the number waiting, My Requests your open requests, and Purchase Requests the ones still open (waiting approval, approved or ordered). Hover a count for details.

### New Joiner / Leaver form
The employee first chooses **Joiner** or **Leaver**; only the matching questions then appear, and all of them are required:
- **Joiner:** full name, job position, mobile number (checked to look like a phone number), start date.
- **Leaver:** email (checked to be a valid address), job position, device, last working day. When the email is typed, **Device** fills in automatically with every device assigned to that person in Assets (type · model · serial; retired devices left out). It can still be edited, and it never overwrites something typed by hand. If the person has no devices, or the email isn't registered, a note asks to type the device.

Joiner / Leaver tickets always get the **highest priority level**, so the form doesn't ask *How urgent is it?*. Any category can be set this way in **Categories & forms → Priority**: *Ask the employee*, *Always the highest priority*, or *Always* a specific level.

The two built-in questions, **Short title** and **What's happening?**, can be renamed (English / Arabic), given different example text, or removed per category under **Built-in questions**. When *Short title* is removed, the ticket title is made from the category and the first answers (e.g. *New Joiner / Leaver – Leaver – omar@…*).

Admins can build the same kind of form for any category in **Categories & forms**: each question can be *Text, Dropdown, Date, Phone number or Email address*, and can be set to **Show only when** an earlier dropdown has a certain answer.

### Help categories
Request Hardware · Internet & Connectivity · Email & Accounts · New Software / License Purchase *(needs approval)* · New Joiner / Leaver *(needs approval)* · Something Else.
Admins can rename, reorder, hide, add or remove categories and change their questions.

### How a ticket moves
1. The employee searches first. Matching how-to articles appear and may solve it right away.
2. The employee picks a category and answers its short questions, plus *"Who is affected?"* and *"How urgent is it?"*. These set the priority (P1–P4).
3. The ticket goes automatically to the person who owns that category. That can be a technician (e.g. Hardware → Karim) or the IT manager (e.g. Email & Accounts → the manager). Only that person is emailed.
4. Software and joiner/leaver requests first wait for the **employee's manager** to approve.
5. IT replies (or writes private notes), then marks the ticket resolved with a note on the fix.
6. The employee closes it. If it's still not fixed, they press **⬆ Not fixed – escalate** and say what's wrong: the ticket reopens and goes to the person the admin chose under **General → "When an employee says a resolved ticket is still not fixed, escalate to"** (by default the normal escalation contact). That person is emailed the message, and the previous technician is told.

**Escalation:** if a technician can't finish a ticket, they press **⬆ Escalate to manager / admin**, choose which IT manager or admin (the default is the one set under *General → Escalations go to*) and write why. The ticket moves to that person, who gets an email with the reason. The reason stays private to IT, and the employee isn't notified. The manager can solve it or hand it back. Admins choose who receives escalations (**Admin Console → General**).

**Assigning back:** on an escalated ticket, the person it was escalated to (or any IT manager / admin) presses **↩ Assign to a technician**, picks the technician (the one who escalated it is pre-selected) and can add a note. The ticket moves to them, is no longer marked escalated, and they get an email with the note (the employee isn't notified). Handing an escalated ticket to a technician with the normal *Assignee* dropdown also clears the escalation.

### Emails
| When | Who gets an email |
|---|---|
| **Any new ticket** | The employee (confirmation) and the category's owner, or the approver. If **nobody is assigned**, the IT manager (escalation contact). An optional shared support inbox (`IT_SUPPORT_EMAIL`) can also get copies; by default there is none. |
| **Assigned**: automatically by category, by a colleague, taken by the technician, or after approval | **The assigned person, every time.** The email says how it was assigned. |
| Escalated | The IT manager receiving escalations, with the reason |
| IT replies | The employee |
| The employee replies | The assigned IT person (or the IT manager if nobody is assigned) |
| Assigned / approved / rejected / resolved / escalated by the employee | The people involved |

Every email is in Arabic and English and is recorded in a log (`email_log`). IT staff also see a **History** on each ticket (created, assigned, status changes, escalations, approvals, resolution), so every step is documented both in the app and by email.

### Signing in
- People sign in with their **Zoho work account**.
- Anyone with a company email address is added automatically the first time they sign in, as an Employee.
- The admin then sets their department, manager and role.
- Turning someone off in the Admin Console signs them out immediately.

---

## PART 2: For developers

### Architecture
| Part | What it is |
|---|---|
| `index.html` | The whole interface (sidebar name and browser tab title follow the language: “IT Help Desk · Dar El Salam” / “قسم الدعم الفني · دار السلام”). React 18 (UMD from cdnjs), `React.createElement`, no build step. English/Arabic through an `S` dictionary and `t()`; RTL via `dir="rtl"` and logical CSS properties. Language is remembered in `localStorage.ithd_lang`. |
| `api/app.js` | The API: `POST /api/app { action, … }`. Identity always comes from the session cookie. |
| `api/auth-login.js` → `api/auth-callback.js` | Zoho OAuth sign-in with a `state` check. Creates or updates the user and starts a session. |
| `api/auth-logout.js` | Ends the session. |
| `api/_core.js` | Defaults (categories, priorities, statuses…), permissions, config loading/seeding, ticket shaping, bilingual email texts |
| `api/_session.js` | Sessions: random 64-hex token in the HttpOnly `ithd_session` cookie, 7 days from sign-in (everyone signs in once a week) |
| `api/_email.js` | SMTP sending via nodemailer, HTML-escaped bilingual template, writes `email_log` |
| `api/_db.js` | Supabase client using the service key, server-side only |
| `brand/` | Company logo: `logo-dark.png` (transparent with a white outline, the same file as Taskflow) in the sidebar and on the sign-in page, which matches Taskflow's; `logo.png` (white background) on Print / PDF sheets; and icons made from the DE mark (`logo-dark.png` is also the browser tab icon (same as Taskflow); `apple-touch-icon.png` iPad / iPhone home screen, `icon-512.png`). Replace a file with the same name to change it. |
| `schema.sql` | All tables. RLS is on with no policies, so only the server (service key) can read or write. |
| `tests/run.js` | End-to-end tests (see below) |

Files starting with `_` are helpers, not endpoints. The app uses **4 serverless functions**.

### API actions
- **Read:** `bootstrap`, `list-tickets`, `kb-view`
- **Assets:** `list-assets`, `save-asset`, `delete-asset` (`update-ticket` also accepts `asset`)
- **Stock:** `list-stock`, `stock-history`, `save-stock-item`, `adjust-stock`, `delete-stock-item` (in `api/_stock.js`)
- **Purchase requests:** `list-prs`, `save-pr`, `submit-pr`, `decide-pr`, `order-pr`, `receive-pr`, `delete-pr` (in `api/_stock.js`)
- **Tickets:** `create-ticket`, `reply`, `update-ticket` (assignee / status / priority / major), `escalate`, `resolve`, `confirm`, `reopen`, `approve`, `reject`
- **Admin:** `admin-save-user`, `admin-save-dept`, `admin-delete-dept`, `admin-save-settings`, `admin-save-category`, `admin-toggle-category`, `admin-reorder-categories`, `admin-delete-category`, `admin-save-canned`, `admin-delete-canned`, `admin-save-kb`, `admin-delete-kb`

### Rules enforced on the server
- **Employees** see only their own tickets, plus tickets waiting for their approval. IT sees all tickets. **Internal notes are removed** before anything is sent to a non-IT user.
- Only IT can change status, assignee or priority.
- Only the approver, the IT manager or an admin can approve or reject, and never their own request.
- Tickets can be assigned only to active IT staff.
- An admin can't remove their own admin role or turn themselves off.
- Every input is validated and length-limited. Attachment links must be `http(s)`.

### Data model
`departments`, `users`, `sessions`, `settings`, `categories`, `canned_replies`, `kb_articles`, `tickets`, `ticket_messages`, `ticket_events`, `email_log`, `assets`, `stock_items`, `stock_movements`, `purchase_requests`, `purchase_request_lines`. Ticket numbers come from the `ticket_seq` sequence: `IT-1001`, `IT-1002`, …

Bilingual texts are stored as JSON: `{"en": "…", "ar": "…"}`.

### Environment variables
See `.env.example`. **Never commit real values.**

| Group | Variables |
|---|---|
| Database | `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` |
| Sign-in | `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_ACCOUNTS_URL` |
| Site | `APP_URL` |
| Email | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM_NAME`, `MAIL_FROM_ADDRESS` (optional "send as" address) |
| Help desk rules | `IT_SUPPORT_EMAIL` (optional; empty = no support inbox), `BOOTSTRAP_ADMIN_EMAILS`, `ALLOWED_EMAIL_DOMAINS` |

### Tests
```bash
npm install
PGHOST=/var/run/postgresql PGUSER=postgres npm test        # needs a local PostgreSQL 14+
PGHOST=/var/run/postgresql PGUSER=postgres node tests/run.js --serve   # then open http://localhost:4321/api/auth-login?as=hany@dar.test
```
The tests create a throwaway database and run `schema.sql` twice, to prove it is safe to re-run. They then run the real API code with Zoho sign-in faked and emails captured. The checks cover:
- sign-in rules
- permissions and visibility
- internal notes never reaching employees
- the optional support inbox receiving exactly one email per ticket, and nothing at all when it's removed
- approvals, resolve/confirm/reopen
- admin validation
- signing out turned-off users
- stock status rules and the quantity log
- the purchase-request flow (totals, numbering, approval emails, receiving into stock)

The `?as=` sign-in shortcut exists **only** inside the test server, never in the deployed app.
