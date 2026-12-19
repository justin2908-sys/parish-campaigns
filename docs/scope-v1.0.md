# Parish Campaigns Platform — Scope Document
**v1.0** — living document, source of truth for the generalized rebuild

---

## 1. Objective

Generalize the BBQ ticketing system (live, tested, working at St. Vincent De Paul
Church, Osterley) into a single reusable platform that can run **any** unit-based
campaign — BBQ tickets, Christmas dinner places, raffle entries, or anything
else sold in discrete units with a name and a price — while carrying forward
every UX and reconciliation lesson learned building the BBQ version, not
rebuilding from scratch.

Built going forward in **Claude Code**, on a proper GitHub repo, so the project
is never again dependent on a single chat session's memory or an uploaded zip.

---

## 2. Non-negotiable: what we already learned, and must not lose

These are hard-won, tested in a live event, not theoretical. The rebuild must
preserve every one of these, not "improve" them away:

1. **Near-zero typing for sellers.** Enter counts + one starting number; the
   rest of the ticket numbers fill in automatically, editable if the physical
   batch isn't consecutive.
2. **A unit handed over is handed over.** Once a card sale is initiated, it
   never silently auto-releases (no timeout-based release). Only a deliberate
   Admin action (Void) frees it back up. This matches physical reality — the
   buyer already has the ticket in hand.
3. **Cash needs a deliberate reconciliation step**, not just a running total —
   oldest-first lump-sum matching against what a seller actually hands over,
   correctly distinguishing a genuine shortfall (money doesn't even cover the
   oldest pending sale) from a genuine surplus (everything's matched, there's
   extra) — these are NOT the same thing and must never be conflated in the UI.
4. **SumUp's API will fail sometimes** (auth/scope issues are real and have
   already happened). The manual "log it yourself" path (cash-register-style:
   payment taken elsewhere, seller logs ticket + buyer name in the app) is a
   **first-class, permanent path**, not a temporary fallback — even once SumUp
   API integration works.
5. **A single reusable/dynamic SumUp Payment Link QR works fine** and needs no
   per-sale API call — shown to the buyer, they pay, seller logs it the same
   way as a reader payment. **Extended 2026-09-13:** the same link can also be
   sent directly by SMS, WhatsApp, or Email instead of only shown as a QR on
   the seller's screen — the buyer pays in their own time, and the seller
   moves straight on to the next sale without waiting. The sale is still
   logged the same way, once the seller sees the payment come through.
   **Corrected 2026-09-21:** the payment link (and its QR) belongs to each
   **campaign**, not to the parish as a whole — every campaign has its own.
   **Superseded 2026-09-21 by §9:** each sale now gets its own SumUp link (with the
   sale's id as its reference) instead of one fixed campaign link.
6. ~~Optional, non-blocking photo evidence for manually-logged payments.~~
   **Retired 2026-09-25 by §28** — never used at the BBQ; a machine payment is trust-based
   (the seller has seen the tap on the reader).
7. **Specific, accurate error messages.** "This ticket doesn't exist in this
   campaign" and "this ticket is already sold" are different problems and must
   never share one misleading message.
8. **Displayed data must match physical reality** — no invented letter
   prefixes or labels that don't appear on what the buyer is actually holding.
9. **Role must never hide a real transactor.** Anyone who can sell (Seller,
   Admin, SuperAdmin) must appear in every reconciliation screen — Cash Recon
   included. This bug already happened once and cost real confusion.
10. **GDPR-safe retention that respects real accounting needs** — personal
    identifiers (names) get anonymized after a policy window; financial
    totals/ticket numbers are retained, since churches need those for
    accounting/Charity Commission purposes regardless of GDPR minimization.
11. **Live, session-scoped conveniences**: a seller's last-used campaign is
    remembered for the length of their login session; sessions auto-expire
    (2 hours) both server- and client-side.
12. **Never lose in-progress seller entry.** Switching campaigns, viewing a QR,
    or any other in-screen action must never blow away a half-completed sale
    form — panels toggle visibility, they don't rebuild and reset state.

---

## 3. Open UX issue carried into this rebuild — needs a decision

**The cash/card mis-tap problem.** Sellers have hit "Cash" when they meant
"Card" (and vice versa) in real live use. Current fix is Void + re-enter,
which works but is heavier than it should be for a simple mis-tap.

**Proposed fix**: a short, no-questions-asked **"Undo"** affordance immediately
after logging a sale (a few seconds' window, single tap, no reason required)
for genuine slip-of-the-thumb corrections — with the existing Void-with-reason
flow remaining the audit-trail mechanism for anything after that window closes
or for a sale that's already been acted on (e.g. cash already reconciled).

**Decided (2026-09-12): confirmed as proposed.** Timed Undo for the first few
seconds after logging a sale; Void-with-reason remains the mechanism once that
window closes or the sale has been touched by reconciliation.

---

## 4. Data model — the generalization

### 4.1 New top layer: Organization

Even though only one parish exists today, the data model must assume a second
one is coming, because retrofitting this later (once real data exists) is far
more painful than designing for it now.

- **Organization** (e.g. "St. Vincent De Paul Church, Osterley") — the tenant.
  Every Campaign, User, and downstream record belongs to exactly one
  Organization. SuperAdmins are scoped to their Organization, not global,
  from day one — even with only one Organization actually in use.

**Decided (2026-09-12): build the Organization layer now**, before any second
parish exists, per the reasoning above.

**Decided (2026-09-13): a global Platform Owner role sits above per-Organization
SuperAdmin.** Clarifying the role hierarchy raised while reviewing the
prototype:

- **Platform Owner** — global, not scoped to any Organization. Creates new
  Organizations (onboarding a second parish) and that Organization's first
  Admin/SuperAdmin. This is Justin's own role as the platform's operator, not
  a per-parish role.
- **SuperAdmin** — scoped to one Organization (unchanged from §4.1's original
  decision). Top of that parish's own hierarchy; creates Admins and Sellers
  within it.
- **Admin** and **Seller** — scoped to one Organization, structurally
  unchanged from the live BBQ build.

This supersedes the live app's current "First-time SuperAdmin Setup" flow
(self-service, works once, only before any users exist at all) — that model
doesn't extend to "onboard parish #2" without a Platform Owner explicitly
creating it, so that bootstrap flow needs redesigning as part of the build,
not carried over as-is.

### 4.2 Generalized Campaign

Replaces the BBQ-specific model. A Campaign now defines:
- Name, active/inactive/binned state (unchanged from today)
- **A flexible list of price tiers** — any number, each with its own name and
  price (e.g. `Adult £12 / Child £5` for BBQ, `Ticket £3` for a single-tier
  raffle, `Adult £15 / Child £8 / Vegetarian £15` for a Christmas dinner).
  This replaces the hardcoded two-tier Adult/Child model entirely.
- One or more **ticket number blocks** (already decided: disjoint blocks
  supported, e.g. a top-up batch added later under the same campaign)
- The word **"Ticket"** stays as the universal term throughout the UI,
  regardless of what's actually being sold (confirmed — no per-campaign
  relabeling of the unit itself)

**Decided (2026-09-12) on tier generality**: the core principle is a ticket may
carry **variables that affect price** (e.g. Adult vs Child), not a fixed set of
named categories. So a tier is really "a named variant with its own price" —
already what section 4.2 describes — and that's confirmed general enough to
cover BBQ, Christmas dinner, raffle, and future campaigns without further
special-casing. No structural change needed; this confirms the existing tier
design rather than extending it.

### 4.3 Tickets, Payments, Users

Structurally unchanged from the BBQ build — ticket claiming, payment records,
buyer name, seller attribution, cash recon, void/audit trail all carry over
as-is. The only change is that a ticket's "tier" is now a foreign key into a
campaign's own tier list, instead of a hardcoded `A`/`C` enum.

### 4.4 SumUp integration, fully generalized

Once the API key/scope issue is resolved:
- Automated checkout creation ties a SumUp transaction directly to the
  specific ticket(s)/tier(s) sold, same reconciliation depth as originally
  designed for BBQ (transaction code capture, resend-on-failure, Needs
  Attention queue) — but now working for any campaign's tiers, not just
  Adult/Child.
- Manual logging (Cash, Card-on-reader/link) remains fully supported
  alongside it, permanently (see Learning #4).

**Decided (2026-09-12): build proceeds now on manual-only** (Cash, Card-manual)
without waiting for the SumUp API auth/scope issue to be resolved. Automated
SumUp checkout creation (this section) is wired in later as a drop-in once
API access is sorted — it does not gate the rest of the build.

---

## 5. Build phases (per our standard method)

1. **Scope** — this document; review and mark up before anything is built
2. **Prototype-first** — a clickable, design-led prototype of the generalized
   Sell screen (flexible tiers instead of Adult/Child) and campaign
   configuration screen, validated before any backend work
3. **Consolidate** — fold prototype feedback back into this document as the
   single source of truth
4. **Build in phases**: data/foundation (Organization + generalized schema) →
   subsystems (tiers, SumUp integration, recon) → wire validated front-ends →
   end-to-end dry-run across every user type and edge case → handover
5. **Migration**: the live BBQ data (Organization = Osterley, BBQ26 as a
   Campaign with an Adult/Child tier pair) migrates into the new model as the
   first real Organization/Campaign — nothing about the live event data is
   lost or re-entered

---

## 6. Claude Code transition

1. Create the GitHub repo (not yet done) and push the current working BBQ
   codebase as the starting commit — this becomes real, persistent history
2. Move active development into Claude Code, working directly against that
   repo — no more zip-file handoffs, no more sandbox-reset risk
3. Client ownership from day one carries forward unchanged: Justin's own
   repo, own Supabase project, own Netlify site, own SumUp account — nothing
   here becomes a dependency on any one tool session

---

## 7. Open questions for Justin — resolved 2026-09-12

- [x] Cash/card mis-tap fix: **timed Undo**, Void-with-reason remains the
      fallback after the window closes or reconciliation has touched the sale
      (Section 3)
- [x] Organization layer: **build it now**, before a second parish exists
      (Section 4.1)
- [x] Other unit types: tier model is confirmed general enough as designed —
      a tier is a named price variable (e.g. Adult/Child), not a fixed
      category list (Section 4.2)
- [x] SumUp timeline: **proceed with Cash/Card-manual now**; automated SumUp
      checkout is a later drop-in once the API access issue is resolved
      (Section 4.4)

---

## 8. Physical, digital, or hybrid ticketing — resolved 2026-09-13

**Digital tickets, no physical stock.** Raised by Justin against the prototype's
Sell screen: some campaigns may have no printed ticket book at all — a fully
digital ticket, shared straight from the seller's phone via its native share
sheet (Messages/WhatsApp/Mail/etc., whichever the seller picks — there is no
way to auto-target one specific channel or contact) instead of handed over as
paper.

This is not just a UI addition. Today's model assumes every campaign has a
pre-printed, numbered physical ticket block — that assumption underpins
Non-negotiable #1 (near-zero typing against a known range) and Non-negotiable
#8 (displayed data must match physical reality). A fully digital campaign
wouldn't need a pre-printed number range at all; the ticket number could be
generated at the moment of sale instead. Physical and digital ticketing could
plausibly coexist per-campaign, but that's a data-model fork, not a button
added to the existing Sell screen.

**Decided (2026-09-13): it's a per-campaign choice, made at the ticket-block
level, and hybrid is explicitly supported.** A campaign's existing "one or
more ticket blocks" (§4.2) now each carry a type, Physical or Digital:

- A **physical** block behaves exactly as today — a pre-declared numbered
  range, near-zero-typing entry, live "doesn't exist" / "already sold"
  checks.
- A **digital** block has no pre-declared range — its ticket numbers are
  assigned automatically at the moment of sale, so there's nothing to type
  and nothing to check.
- A campaign can have **only physical blocks, only a digital block, or
  both** (a genuine hybrid — e.g. a printed ticket book alongside an online
  sales channel for the same campaign). There is no separate "hybrid" setting
  to pick — a campaign is hybrid simply by having more than one block with
  different types, same as it already supports multiple physical blocks
  (e.g. a top-up) today.

This reframes Non-negotiable #8 (displayed data must match physical reality)
for the digital case: the ticket identifier shown to the seller and the one
sent to the buyer must always match exactly — there's no "physical" to check
against, so that consistency is the digital equivalent of the same rule.

**Refined 2026-09-13, from prototype review:**

- **A digital block is entirely self-generating.** Creating one takes no
  manual entry at all beyond choosing "Digital" — no label, no numbers. It
  names and numbers itself (e.g. "Online", "Online 2" for a second one in the
  same campaign). This is deliberately different from a physical block, which
  still requires a start/end range to be entered — that range is what makes
  the live "doesn't exist" / "already sold" checks possible.
- **Share applies to any sold ticket, not just digital ones.** Every
  finalized sale — physical or digital, cash or card — gets a "Share ticket"
  action, e.g. a seller who forgot to hand over a receipt, or wants to send
  a digital copy alongside a physical ticket. Rather than only the OS's
  generic share sheet, it presents an explicit choice of **SMS / WhatsApp /
  Email**, each opening the seller's own default app for that channel
  (`sms:`, `wa.me`, `mailto:` handoff — still no way to auto-target one
  specific contact; the seller picks who). The message includes: campaign
  name, ticket count and tier breakdown (e.g. "2 x Adult, 1 x Child"), the
  ticket number(s), the amount, and the date/time of sale.

---

## 9. Payment modes and Pay by Link — decided 2026-09-21

**Physical tickets are paid three ways:**

1. **Cash** — logged by the seller, reconciled oldest-first as before.
2. **Pay at Machine** — the buyer taps on the POS machine outside the church; the seller
   logs it (trust-based: the seller has seen the payment; no photo — see §28).
3. **Pay by Link** — a SumUp payment link is generated **for that sale** (not a shared
   campaign link) and sent to the buyer from the seller's own SMS / WhatsApp / Email.

**Pay by Link must let us pinpoint who has a physical ticket and whether they've paid.**
For every link sale we record: the ticket numbers handed over, the buyer's name, the
**mobile or email the link was addressed to**, the **channel it was sent by** and **when**,
and SumUp's reference. The SumUp `checkout_reference` is the sale's own id, so every payment
SumUp reports maps back to exactly those tickets and that buyer. SumUp notifies the app
(`/api/sumup_webhook`) when a checkout changes status; the app never trusts the notification
itself — it re-fetches the checkout from SumUp with its own key. The physical ticket stays
"held" (never resellable) until paid; unpaid links surface in **Needs Attention** with the
buyer's contact so they can be chased, or a fresh link issued.

Notes: the link's contact is personal data and is anonymized with the buyer's name after
the retention window. A link sale can't be self-Undone (the link already exists) — an Admin
Voids it; if such a sale is later paid anyway, the void is flagged loudly for a refund.
The reference is per sale (one payment can cover several tickets); each ticket row points
to its sale, so every ticket is traceable to its SumUp reference.

**Online-only campaigns** (e.g. an online raffle): tickets are digital, generated online, and
**can only be paid by Pay by Link** (enforced server-side). An unpaid online ticket is
removed when its link expires — nothing exists until it's paid.

*Open, to decide before building the buyer-facing side:* who starts an online purchase (a
seller sending a link, or the buyer on a public page), and how the buyer receives the ticket
after paying.

**Refined 2026-09-22:** the SumUp `checkout_reference` shown on each payment link is
cosmetic, not the mechanism — reconciliation always matches on SumUp's own internal
checkout id, never on this string. So it's formatted purely to be readable to Justin on
SumUp's own dashboard/exports: `<CAMPAIGN-SLUG>-<SHORT-ID>`, e.g. `RAFFLE2026-A1B2C3D4`,
letting a scan of SumUp's own transaction list show at a glance which campaign a payment
belongs to.

---

## 10. Online ticket series, lucky numbers, and seller vs. buyer-direct — decided 2026-09-22

**Online tickets now come from a real, declared series, exactly like physical.** Raised by
Justin: a defined range (e.g. "O15001 to O20000"), not an open-ended counter, so a specific
number can be checked and picked — a "lucky number" — the same way a physical ticket already
works. This replaced the original digital-block design (an auto-incrementing counter minting
numbers on the fly, nothing to check against): physical and digital blocks are now
structurally identical, both pre-populating every number in their declared range as
'unsold'. The only remaining differences are (a) an online block can only be paid by Pay by
Link — there's no cash or machine payment for something with no physical form — and (b) an
online block can carry an optional display prefix (e.g. "O"), shown before the raw number to
buyers. This is not an invented physical-reality mismatch (non-negotiable #8): for a ticket
with no separate physical object, whatever number the buyer is told IS what they're holding.

For an online series, a seller (or eventually a buyer) chooses between **"Pick a number"**
(a specific lucky number, live-checked) and **"Any available"** (the lowest-numbered unsold
tickets, claimed atomically — two simultaneous "any available" purchases can never collide).

**A paid ticket now sends the buyer an actual ticket, not just a payment link.** Once a Pay
by Link sale shows Paid, a "Share ticket" action appears (the same mechanism already built
for Cash/Machine sales), pre-filled with the buyer's own contact — campaign, tier breakdown,
ticket number(s), amount, and sale date/time. Justin is separately supplying the physical
ticket's exact layout so the message can mirror it.

**Both a seller-initiated sale and a buyer-direct purchase (no seller involved) need to be
supported.** The backend now supports either: a purchase always has a `seller_id`, but
whether that's a real staff member acting for someone, versus a future buyer-initiated flow,
is a distinction the data model needs to represent cleanly rather than forcing every online
sale through a person. This is not yet built — see the open item below.

**Decided (2026-09-22): ticket delivery is a confirmation page on the site itself** — after
paying, the buyer lands on a page showing their ticket, which they can screenshot or
bookmark. No SMS/email service, no new third-party account, no ongoing per-message cost.
`payments.seller_id` will become nullable to represent "no seller involved" cleanly. Until
the public buyer-facing purchase page itself is built, only the seller-initiated Sell screen
supports online tickets today.

---

## 11. Buyer confirmation experience — open, deferred by Justin on 2026-09-22

**Reminder: buyer-direct online purchases (§10's open item) are still not built.** Deferred
again this session — pick up next time.

**New requirement, recorded for when this is built:** the confirmation page — showing the
buyer their actual assigned ticket, with a Save button to keep the image on their phone —
must appear **after** payment succeeds, not before. Before payment, both flows only ever
promise an *assignment subject to payment*:

- **Seller-initiated:** the message sent already says (in effect) "Online Raffle number
  O15001, O15002 has been assigned to you, subject to payment" with the SumUp link — this
  part already works. What's missing: once that link is paid, the buyer should land on a
  confirmation page (their actual ticket, Save button) — not on raw API output.
- **Buyer-direct (not yet built):** the same shape — "Ticket O12345 has been assigned to you,
  subject to payment" with a link — buyer pays, then returns to see the same kind of
  confirmation page.

**Concrete bug found while recording this:** `createSumupCheckout`'s `return_url` currently
points straight at `/api/sumup_webhook`, which returns JSON — if that's genuinely what SumUp
redirects the buyer's own browser to after paying (rather than only a server-to-server
notification address), a real buyer would land on raw API output instead of a page. This
needs a dedicated user-facing confirmation page as its target, separate from the
server-to-server notification handling — to be fixed together with the confirmation page
itself, not before.

**Alternative/fallback Justin raised, worth keeping regardless of the above:** a
trust-based hold — assign the ticket immediately, with a stated deadline ("subject to
payment within 24 hours of assignment, after which it's released to anyone else"), showing
the actual date/time by which payment is due. Note this would need its own hold window for
online tickets specifically: today's `STALE_MINUTES = 35` (a SumUp hosted-checkout-validity
figure, not a considered buyer-facing grace period) applies uniformly to every link sale,
physical or online, and an online ticket is currently released as soon as SumUp reports the
link failed/expired — not held for a fixed communicated window. These two ideas (a proper
post-payment confirmation page, and a longer stated grace window before release) aren't
mutually exclusive and can both be built.

---

## 12. Cash/Machine allowed for online tickets too — decided 2026-09-22

**Reconsiders part of §10:** online tickets are no longer restricted to Pay by Link only.
The real distinction isn't "online vs. physical," it's **whether a seller is physically
present vouching for the sale, versus an unattended remote purchase**. When a seller is
standing with a buyer taking cash or a card tap on the machine, the trust model is identical
whether the ticket comes from the physical stack or the online series — there's no paper
ticket to hand over for an online one, but the seller can send the existing "Share ticket"
confirmation on the spot instead. Forcing Pay by Link in that moment (buyer's cash already
out, now wait for a text and a link) added friction without adding trust.

Pay-by-Link-only remains the right rule specifically for an **unattended** sale — a buyer on
a future public page, or paying in their own time from a link sent earlier — since nobody is
there in person to vouch for them. `record_sale` is only ever reachable by an authenticated
seller/admin/superadmin today, so this restriction was removed from it entirely; it belongs
on the future public buyer-direct endpoint instead, not on this one.

**Decided against:** flagging which online entries were electronically verified (via Link)
vs. seller-vouched (Cash/Machine) in reporting, for raffle-draw optics. Justin: seller
accountability (the buyer name required on every sale) is enough.

---

## 13. Three refinements to online tickets — decided 2026-09-22

1. **Picking a specific "lucky number" is reserved for the public buyer page.** A
   seller-initiated online sale (today's only working path) always gets the next available
   number(s) — same as a physical seller working through their stack in order — rather than
   choosing a specific one. Enforced server-side in `record_sale`, not just hidden in the UI:
   the manual/exact-number path now rejects any ticket number that resolves to a digital
   block. When the public buyer page is eventually built, lucky-number picking belongs there.
2. **An online series' display prefix (e.g. "O") is genuinely optional, confirmed.** Leaving
   it blank at campaign creation gives a plain numeric series — nothing forces a prefix; this
   was already how it worked, just confirming it here.
3. **No 24-hour hold window for online tickets — sticking with SumUp's native 30-minute
   session, superseding §11's speculative 24-hour idea.** An unpaid online ticket is released
   back to the pool once SumUp reports the link expired (the existing `STALE_MINUTES = 35`
   sweep already does exactly this — no code change needed). This removes the need for the
   "keep one link alive across a longer window" intermediary-page idea from §11 — but that
   section's *other* point stands on its own regardless: a proper post-payment confirmation
   page (with a Save button) is still wanted, and SumUp's redirect still shouldn't land a
   buyer on raw API output. That remains open, alongside the rest of the buyer-direct flow.

---

## 14. Online ticket replica: parish address + free-text campaign details — decided 2026-09-22

Justin supplied the actual physical ticket design (Christmas Raffle 2026) to base the online
"Share ticket" replica on. Two pieces of content on it weren't stored anywhere: the parish's
address, and the raffle-specific content (prize structure, draw date, tagline, footer note,
winner-notification policy).

**Decided:** rather than rigid fields (`prizes`, `draw_date`, ...) that wouldn't generalize
to other campaign types (a dinner has neither), added:
- `organizations.address` — set once by a SuperAdmin, shown on every ticket message from
  every campaign that Organization runs.
- `campaigns.details_text` — free text, written once per campaign by a SuperAdmin, reused
  verbatim in every ticket confirmation for that campaign. Deliberately unstructured so it
  fits whatever a given campaign actually needs.

The "Share ticket" message (shown once a sale — physical or online, any payment method —
is confirmed) now includes: parish name and address, the campaign's own details_text (if
any), the tier breakdown, ticket number(s) with their display prefix, price, buyer name, and
sale date/time — matching the physical ticket's own content structure.

---

## 15. Post-payment confirmation page — built 2026-09-22

Fixes the gap identified in §11 and refined by Justin: SumUp was redirecting a buyer's own
browser to the JSON webhook endpoint after paying, not a real page. The content also needed
to differ by ticket type, which Justin correctly identified as the key distinction: a
**physical** ticket was already handed over at the point of sale, so payment confirming is
just an acknowledgment ("thank you, payment received") — nothing to show or save, since the
buyer already holds the real thing. An **online** ticket has no physical form, so its
confirmation page IS effectively the ticket, and needs the full replica plus a way to keep it.

**Built:**
- `return_url` now points to `/ticket.html?payment_id=<id>` — a real, standalone page, not
  the API endpoint. `/ticket.html` is public (no login), works entirely off that one
  unguessable id, and calls a new public backend action for its content.
- `public_payment_status` (no session required) — deliberately narrow: identified only by
  the payment's own id, discloses nothing sensitive (no seller identity, no other buyers),
  and its status always comes from a fresh `syncCheckout` call to SumUp, never trusted from
  the request. Fetches the sale's ticket rows *before* calling `syncCheckout`, since an
  expired online sale has those rows released (cleared) as a side effect of that call —
  fetching after would wrongly show no tickets and default to "physical".
- Four states on `/ticket.html`: **paid + physical** (thank-you only), **paid + online**
  (full replica: parish name/address, campaign details, ticket number(s), tier breakdown,
  price, buyer, date — plus a Save button), **pending** (auto-rechecks every 6s), **failed/
  expired** (physical: ticket's still with you, pay another way; online: number's likely
  gone to someone else, ask for a fresh link).
- The "Save" experience is a client-side-generated PNG (HTML canvas, no server-side image
  generation or library) — both a long-press-to-save `<img>` (for iOS) and a direct download
  link (for Android/desktop).

This also directly serves the future buyer-direct purchase flow (§10's open item): once that
public purchase page exists, it will land the buyer on this same `/ticket.html` confirmation
after paying, unchanged.

---

## 16. Buyer-direct public purchase page — built 2026-09-22

Closes §10's remaining open item. A buyer can now purchase an online ticket with no seller
involved, sharing every principle already decided:

- **Reachable only via a campaign-specific link** (`/buy.html?campaign_id=<id>`), copied from
  the Campaigns tab ("Copy public link", shown only for a campaign with an online block) —
  not a general marketplace browsing every campaign across the platform.
- **Online tickets only.** A physical ticket needs an in-person handover that doesn't exist
  here, so the public actions only ever touch digital blocks of an active, non-binned
  campaign.
- **Always Pay by Link.** No seller to vouch for cash or a machine tap.
- **Lucky-number picking IS allowed here** — this is specifically the flow §13 reserved it
  for. "Any available" (the same atomic lowest-numbered claim as the seller flow) is the
  other option.
- **Lands on the same `/ticket.html` confirmation page** built in §15, unchanged — the buyer
  pays, SumUp redirects them there, they see their ticket and can save it.

**Three new public (no-session) actions**, all narrowly scoped and never trusting the
caller: `public_campaign_info` (what to show before paying), `public_check_ticket` (live
lucky-number availability), `public_purchase` (creates the sale — capped at 20 tickets per
transaction as a sanity limit, not a business rule). `payments.seller_id` is now nullable to
represent "no seller involved" as a real case; every place a seller name is shown now reads
"Online (self-service)" for a null seller_id rather than "Unknown", via a shared
`sellerLabel()` helper.

---

## 17. Platform Owner account recovery — deliberately narrow — built 2026-09-23

Question: what happens if a parish's only SuperAdmin is locked out (lost/changed phone,
forgot password)? Two shapes were considered:

- **Broad**: let the Platform Owner "enter" any parish as if they were its SuperAdmin —
  full visibility into that parish's campaigns, sales, and users.
- **Narrow (chosen)**: the Platform Owner can only *find* a SuperAdmin (by mobile number,
  the one identifier they have) and *reset their password* or *enable/disable* their
  account. No visibility into that parish's campaigns, sales, or other users at all.

Narrow was chosen because the Platform Owner's job is running the platform, not seeing
inside any one parish's affairs — the same boundary that already keeps `platform_owner`
separate from `superadmin`/`admin`/`seller` elsewhere in the role model. Recovering a
locked-out Admin or Seller stays the job of their own parish's SuperAdmin; this tool exists
only for the case where the SuperAdmin themself is the one locked out.

**Three new actions**, all `requireRole(['platform_owner'])`:
- `platform_find_user` — looks up by mobile number, filtered to `role = 'superadmin'`;
  returns just enough to confirm identity (name, parish name, active status) — nothing else
  about that parish.
- `platform_reset_superadmin_password` — sets a new password (same 8+ character strength
  check as everywhere else). The new password is relayed to the SuperAdmin directly by the
  Platform Owner, out of band — never emailed or texted by the system.
- `platform_set_superadmin_active` — enable/disable toggle, for a departed or suspended
  SuperAdmin, separate from resetting their password.

Frontend: a fourth card on the Platform Owner's screen ("Recover a locked-out SuperAdmin"),
alongside the existing Organizations / Add parish / Add first Admin cards.

---

## 18. Add a series to an existing campaign — built 2026-09-25

The BBQ parent site let a campaign gain extra series after creation; the rebuild only
allowed blocks at creation time. Now a SuperAdmin can add a physical top-up or a second
online series to any existing (non-binned) campaign (`add_block_to_campaign`, "Add a series
to an existing campaign" card on the Campaigns tab).

- The new range may not overlap **any** ticket number already in that campaign (physical
  sales resolve tickets by campaign + number, so a shared number would be ambiguous). The
  error names the clashing numbers.
- Series names must be unique within a campaign; if left blank they default to "Series N"
  (physical) or "Online N".
- Shares block/ticket creation with `create_campaign`; a failed insert removes the
  half-built series. Sanity cap of 50,000 tickets per series (not a business rule).

---

## 19. Weak-signal resilience & safe link resend — built 2026-09-25

Sellers stand in places in the church with poor reception. The pages were already tiny
(index ~17 KB over the wire, no external libraries); the real risk was a **lost reply**:
the sale saves, the confirmation never arrives, the seller taps again, and a second sale is
made. Changes:

- **Retry-safe sales.** Each sale attempt carries a random `client_ref` (unique index on
  `payments.client_ref`). A retry with the same reference returns the ORIGINAL sale
  (`replaySale`) — including under three simultaneous identical requests — instead of
  creating another. Same for the public buy page. Changing anything about the sale starts a
  fresh reference; a server-side failure ends the attempt so the next tap is a new one.
- **Timeouts and plain messages.** Requests give up after 20s (60s for admin bulk actions)
  with "signal may be weak" wording; buttons lock while a sale is recording.
- **One round trip for the Sell screen** (`sell_screen`: campaigns + parish + stats, was
  three sequential calls). A failure shows a Try-again card and loses nothing typed.
- **App page cached on the phone** (`sw.js`, network-first with a 4s wait) so it opens with no
  signal. Sales themselves always need the network — offline sale queueing was rejected
  (two sellers could claim the same number while disconnected).
- **QR code removed.** Payment links go by WhatsApp/SMS/email; every message now states the
  30-minute validity (wording differs: physical = ask for a fresh link, online = number is
  released).
- **Seller resend.** A seller may issue a fresh link for their OWN sale of PHYSICAL tickets,
  only once the old link is dead (expired/failed per SumUp). A still-live link is simply
  re-shared. An Admin replacing a live link, and Void, now CANCEL the old SumUp checkout first
  (SumUp refuses if it was just paid), so two payable links can never exist for one sale.
- Rejected/not possible: choosing the Netlify function region is Pro-plan only.

---

## 20. No-scroll Sell screen — built 2026-09-25

Goal: a whole sale on one phone screen with no scrolling (sellers stand in the church, one
hand). The old screen was ~1,100px tall (five-line dashboard, labelled fields, full-width
buttons). Now ~470px typical, ~580px worst case (two campaigns, two tiers, two series):

- **Stats** collapse to one line ("12 sold · cash £24 · card £10 · ⏳ £6"); tap for the detail.
- **Quantity** is a − / + stepper per tier (still typeable) instead of a labelled keypad field.
- **Campaign / series pickers** appear only when there is more than one; otherwise just a title.
- **Ticket numbers** show as chips with live availability (a long run collapses to
  "10001 … 10020 (20)"); "Edit numbers" opens the per-ticket editor for non-sequential tickets;
  a problem number is called out in red directly under the chips.
- **Buyer name + contact** side by side, placeholders instead of labels.
- **Total + Cash | Machine | Link** in one row (Undo still lives on the button just used).
- **Send-the-link** buttons pop up as a bottom sheet after a Link sale (and after a resend), so
  there's no scrolling to find them; "Recent sales" is one slim bar that expands, and flags
  awaiting/expired links.
- Admin/SuperAdmin get a small "← Admin" button in the header instead of a full-width one.
- **Checks wait for a complete number.** The availability lookup used to fire on every keystroke
  of the first ticket number, for every ticket in the run. Now nothing is looked up until the
  number has all its digits (taken from the series itself — 10001–15000 means 5 — not
  hard-coded), with a "Type all 5 digits…" hint meanwhile; Record refuses an incomplete
  number. Measured: typing 1, 10, 100, 1000 fires 0 checks; the 5th digit fires one per ticket.
- **One request for the whole run.** `check_tickets` checks every number in a sale in a single
  call (max 200), returning one result per number in order, with the same wording as the
  single `check_ticket` (which stays, for editing one number). Both are now scoped to the
  caller's own parish — the single check previously didn't verify the campaign was theirs.

---

## 21. Public buy page rebuilt — built 2026-09-25

One page, no steps, a little festive (it's the parish's public face), mobile-first, with a sticky
Pay bar whose label always names the next thing needed ("Pick 3 more numbers", "Add your name",
then "Pay £20.00 securely").

- **How many:** − / + stepper (typeable) plus quick picks 1 · 5 · 10 · 20; capped at 20 per
  purchase (the existing server cap).
- **Two ways to get numbers**, one tap apart:
  - **✨ Assign for me** — the system assigns N numbers the moment the buyer pays (the existing
    lowest-available claim).
  - **🎲 Pick my numbers** — a basket of N ticket-shaped slots. **Shuffle** fills the empty slots
    with random available numbers (a brief tumble animation), **↻** re-rolls one, **✕** empties
    one, **↻ All** re-shuffles the lot, and a lucky-number box adds a typed number (checked when
    Add is tapped — nothing is looked up per keystroke). Adding a lucky number with no free slot
    bumps the quantity (single-price campaigns).
- **Shuffles are suggestions, not reservations.** Nothing is held until the buyer pays; the
  purchase's all-or-nothing claim is what guarantees the numbers. If someone snaps one up first,
  the page marks exactly which numbers went and offers a one-tap "Swap" for fresh ones.
- **New actions:** `public_random_numbers` (backed by the `random_unsold_numbers` DB function —
  online numbers only, unsold only, never the ones already in the basket, max 20) and
  `public_check_tickets` (batch, online only, max 20). Buyer-facing messages show the prefixed
  number and never internal status words.
- Same weak-signal protections as the Sell screen: request timeout, retry-safe `client_ref`.
- Respects `prefers-reduced-motion` (no tumble/confetti).
- **The buy page states which numbers exist** (e.g. "Online numbers run from 15001 to 20000 —
  numbers outside that aren't part of this draw"), in the number picker, the "Assign for me"
  note, and the lucky-number box's placeholder. With several online series it reads "A to B,
  or C to D". A typed number outside every online series is refused instantly with that same
  sentence, before any request is made.

---

## 22. Security hardening — built 2026-09-25

Audit first (what was already sound: every non-Platform-Owner role tied to one parish by a DB
constraint; bcrypt passwords; signed 2-hour tokens; every seller action parish-scoped; webhook
and confirmation page trust nothing they're sent; all user text escaped on display), then closed
the gaps found:

**Public buy page**
- **No unpaid-hold flooding.** Per visitor address: at most 200 tickets held unpaid at once, 60
  purchases an hour; per mobile/email: at most 5 unpaid payments open. Ceilings are generous so a
  whole congregation on the church wifi is fine; they only bite on a flood. Plus 1,500 public
  requests per 5 minutes per address (scraping/floods). The address is Netlify's
  `x-nf-client-connection-ip` (not client-settable) and is stored on public payments.
- **Abandoned holds free themselves.** The public page now triggers the stale-hold sweep (at most
  once a minute, whoever triggers it) instead of waiting for a seller/admin to open the app.
- **Input caps and cleaning.** Names 80 chars, contact 254, `client_ref` `[A-Za-z0-9_-]{8,64}`;
  control characters/line breaks flattened. Applied to sales, purchases and user creation.
- **CSV formula guard.** A leading `= + - @` in a text cell is prefixed with `'` (phone numbers
  and amounts left alone), so a hostile buyer name can't execute when the report opens in Excel.

**Sign-in (seller/admin app — the public page has no login)**
- **Lockout:** 5 wrong passwords per mobile number typed (or 30 per address) in 15 minutes locks
  further attempts for the rest of the window — even with the right password. Counted per number
  *typed*, existing or not, so lockouts reveal nothing. A good login clears the count.
- **One message** for unknown number / wrong password / disabled account; unknown numbers cost the
  same time as real ones (dummy bcrypt); token signature compared in constant time.
- **Sessions end at once** when an account is disabled or its password reset: every authenticated
  request re-checks the account is active and that the password fingerprint (`pf`) in the token
  still matches. The app returns to the login screen on that response. (Re-enabling an account
  without a password change lets its old token work again until its 2h expiry.)
- Everyone's existing session ended once at deploy (old tokens have no fingerprint).

**Browser protections** (netlify.toml): Content-Security-Policy (own site only — no outside
scripts, no requests elsewhere, no framing), X-Frame-Options DENY, nosniff, Referrer-Policy
strict-origin-when-cross-origin, Permissions-Policy (no camera/mic/location/payment).

Tables/functions: `rate_limits`, `rate_hit/peek/reset/prune` (server-only), `payments.client_ip`.
Not done / accepted: no CAPTCHA (a determined attacker with many addresses can still hold numbers
30 minutes at a time — the caps make that expensive rather than impossible); no SumUp webhook
rate limit (needs an unguessable checkout id to do anything).
Recovery: a locked-out mobile clears itself in 15 minutes, or `delete from rate_limits where key like 'login:%'`.

---

## 23. One number, one series — enforced at creation — 2026-09-25

Rule: every ticket number in a campaign belongs to exactly ONE series (physical or online).
"Add a series to an existing campaign" already enforced this; **Create Campaign did not** — the
database only forbade a repeat within a single series, so Physical 10001–15000 + Online
10001–15000 would have been accepted, leaving every number twice.

- `create_campaign` now checks all series against each other BEFORE creating anything (any order,
  any mix of physical/online, contained or partial overlaps, even a single shared number) and
  names both series and the clashing numbers. Same guards as add-series: whole numbers from 1 up,
  last ≥ first, at most 50,000 per series. A refusal leaves nothing half-built.
- The database now enforces it too: unique (campaign_id, ticket_number) on `tickets`, so no code
  path — present or future — can create a duplicate.

---

## 24. Church wording + thank-you message everywhere — built 2026-09-25

- **"Parish" is gone from everything a person sees** (and from the code). The church's record was
  actually named "St.Vincent De Paul Parish, Osterley", which is what the public page and every
  ticket message printed; it is now "St.Vincent De Paul Church, Osterley", and its address holds
  just the street ("2 Witham Road, Osterley, TW7 4AJ") so the name isn't printed twice. Headings,
  page titles, admin labels ("Church details", "Add a new church") and the SumUp test description
  follow suit. The page header reads "⛪ St.Vincent De Paul Church" (a single default, since there
  is one church today; the confirmation page and buy page show the church's own name).
- **A saved thank-you message per church** (`organizations.thank_you_text`, edited by the SuperAdmin
  in Campaigns → Church details, max 400 characters). Current text: "Thank you for supporting
  St.Vincent De Paul Church, Osterley. All funds collected go towards the Church building fund."
  It appears: on the public buy page (header banner and again above the payment note), on the
  post-payment confirmation page (both physical and online) and in the saved ticket image, and at
  the end of every payment-link message (physical and online), payment reminder, and ticket share
  message (SMS / WhatsApp / email). Messages now also open "Hello from <church name> — …". If the
  text is ever blanked, a plain "Thank you for supporting <church name>." is used, so the message
  is never missing.
- SumUp's payment page description now ends "· <church name>".

---

## 25. Deploying without burning credits — 2026-09-25

Netlify's credit plan charges **15 credits per production deploy**; deploy previews and branch
deploys are free (bandwidth/requests/compute are billed separately and are tiny here). Linking
GitHub to production had made every `git push origin main` a paid deploy (22 in two days).

- **Guard:** `netlify.toml` → `[context.production] ignore` — production builds only when the
  commit message contains `PUBLISH-NOW`; any other push to `main` is skipped.
- **Drafts:** all work happens on the `dev` branch. A pull request from `dev` to `main` gets a free
  deploy-preview site (own address, same database and SumUp account) — live tests run against
  that address, not production.
- **Publishing:** merge the PR with a message ending `PUBLISH-NOW` — one production deploy, only when
  Justin has said to publish.

---

## 26. Getting buyers back from SumUp and keeping their ticket — built 2026-09-25 (on dev; preview only)

**The bug.** SumUp has two different address fields: `redirect_url` (where the buyer's *browser* goes
back to — the hosted success page shows a button to it) and `return_url` (a *backend* callback
SumUp POSTs to when a payment changes). We had put the ticket page in `return_url` and never set
`redirect_url`, so buyers finished on SumUp's page with nowhere to go, and SumUp's notifications
were being sent to a static page that cannot receive them (status was only ever caught by polling).
Fixed: `redirect_url` = the ticket page, `return_url` = the webhook. SumUp echoes the redirect
back when read (verified via the SumUp connection test, which now checks this). The webhook now
accepts the checkout id under any of SumUp's shapes (top-level `id`, `checkout_id`, or under
`payload`). The return address is the site the buyer is on, so previews return to the preview.
SumUp's success page shows a *button* back (not an automatic redirect) — we can't change that,
so the buy page, the payment-link message and the overlay all tell buyers to tap it.

**Keeping the ticket** (ticket page): one big "💾 Save or share my ticket" — on a phone the native
share sheet (Save Image, Messages, WhatsApp, Mail, Files…), on a computer a download — plus
"✉️ Email it to me", "💬 Text it to me" (each opens the buyer's own app pre-filled with the ticket
numbers and a permanent link) and "🔗 Copy link". The page itself is the permanent ticket (the
link never expires). Physical-ticket buyers get the same tools for a digital **receipt** ("keep your
physical ticket — it is your entry"). We send nothing ourselves: automatic SMS/email would need a
paid messaging service; this needs none and no sign-up.
- Seller-attended sales (cash/machine) now have a ticket page too (an online ticket bought in
  person is otherwise only a message); a voided one shows "Cancelled".
- Ticket messages sent by sellers now include a permanent ticket/receipt link.

**Find my ticket** (buy page: "Already paid? Find your ticket"): a buyer who closed SumUp's page can
get their ticket back by typing the name + mobile/email they bought with. BOTH must match, one
campaign only, paid link purchases only, forgiving of case/spacing/phone formatting, and limited
to 10 searches an hour per visitor and per contact.

**Found by Justin's first real public purchase (£1, ticket 10):** SumUp had the money but our
Sales tab still said "Pending" (with a Void button). Cause: the live site still had the old return
path, so SumUp's "paid" notification never reached us, and nothing else asked. Fix, beyond the
return-path repair above: **Sales, Needs Attention and the dashboard now ask SumUp about any
still-pending link payment (newest 15) before building their lists/totals**, so paid money can't
keep showing as Pending; status wording is clearer ("awaiting payment", "cash to reconcile",
"link expired"). Void stays safe: it re-checks SumUp and refuses a payment that has arrived
("refund it directly in SumUp"). Verified on the preview with Justin's real paid checkout.

---

## 27. One look across the whole app — built 2026-09-25 (on dev; preview only)

Justin liked the Hall Booking site's palette and type and asked for it everywhere, with bigger text.
- **Palette** (from Hall Booking): deep pine `#2E4739` / `#22352A`, pale sage paper `#E4E7DE`,
  surface `#FBFBF8`, brass `#A9822F`, ink `#1E241F`. Success / warning / error keep their own greens,
  oranges and reds so they never read as "brand". Brass is used only for small caps lettering and accents
  (too faint on sage for body text).
- **Fonts**: Marcellus (small-caps lettering, header), Spectral (headings and numbers — totals,
  steppers, ticket numbers), Hanken Grotesk (body). **Self-hosted** in `public/fonts` (≈117 KB,
  Latin subset) rather than Google's servers, so they load fast on a weak signal, work offline
  (service worker cache v2), and fit the site's own-origin-only security policy. Cached for a year.
- **One shared file**, `public/theme.css`, defines the palette, font faces and base type; the old
  variable names each page already used are mapped onto it, so retheming later is a one-file change.
- **Bigger**: base text 17px (was 15–16), buttons/inputs 16.5–18px, larger stepper, chips, tables and
  totals. Applied to the seller/admin app (deep-green header with the church name in brass lettering),
  the public buy page (pine hero, brass shuffle button) and the ticket page (and the saved ticket picture,
  which waits for the fonts before it draws).

**Single-view check (Justin asked to confirm no scrolling on Sell and the public page) — 2026-09-25.**
Measured after the new look: the Sell screen was fine for a typical sale (~480px) but the public buy
page was 950–1,560px tall — not a single view. Fixed:
- **Buy page rebuilt as one screen** (`100dvh` shell): slim brand header with the thank-you always
  visible, ticket card (quantity, Assign/Pick, number list), name + contact, one line of small print,
  and a pay bar fixed at the bottom. **Only the number list scrolls, inside its own box**, when many
  numbers are picked; nothing else moves. "Prizes & details" and "Find your ticket" are pop-up sheets.
  The list has a zero flex basis + minimum height, so it takes only spare room and can never be
  squeezed so far that cards overlap. Compaction kicks in at ≤700px and ≤600px screen heights.
- **Sell screen compacted** for shorter phones (≤700px / ≤600px) and the stats bar is one line
  ("12 sold · £24 cash · £10 card · ⏳ £6").
- Result (measured in-page): fits with no page scrolling down to ~560px-tall screens in both modes
  (an iPhone in Safari is ~664px). Sell: typical sale ends ~480px; worst case (two campaigns, two
  ticket types, five tickets, an error showing) ends ~620px. Below ~560px, or with a Sell screen showing
  its worst case plus the Recent-sales bar, a small scroll can appear.

---

## 28. Photo evidence for machine payments — dropped — 2026-09-25

At the BBQ nobody used the "photo of the payment" option on card-machine sales, and a Pay at
Machine sale is trust-based anyway: the seller vouches that they saw the payment. Removed entirely:
the "📷 Add photo" button on the Sell screen, the "Photo" button on the Sales tab, the two backend
actions (`upload_payment_photo`, `get_payment_photo_url`) and the "Has Photo Evidence" column in
the campaign CSV report. This retires non-negotiable #6 (§2). Left in place, unused: the
`payments.photo_path` column and the private `payment-evidence` storage bucket (holding only two
tiny test images from our own testing) — harmless, and removable later if wanted. The camera
permission was never requested by the app (the photo input used the phone's own camera picker).

---

## 29. Unpaid links now expire in our records — found 2026-09-25

Justin noticed a raffle payment unpaid for over 30 minutes still showing "awaiting payment".
Cause: **SumUp never reports an unpaid hosted checkout as expired through its API** — checked directly:
88 minutes on it still said `PENDING`, with no transactions and no expiry field. (The payment *page*
stops accepting payment after ~30 minutes; the record just never says so.) Our sync only acted on
`FAILED`/`EXPIRED`, so it waited for a word that never comes.

Fix (`syncCheckout`): an unpaid checkout (status PENDING, no transactions) older than
`STALE_MINUTES` (35, measured from SumUp's own checkout date, so a resent link gets a fresh window)
is treated as expired — and first **cancelled at SumUp**, so it can never be paid afterwards. If
SumUp refuses to cancel (it may have been paid a moment ago) we re-read the checkout before deciding.
It then follows the existing expiry path: an online ticket's number is released; a physical ticket
stays "held" (it is in someone's hand — only an Admin can free it) and Needs Attention offers a fresh
link. The sync runs whenever Sales / Needs Attention / the dashboard / the public page load (a
sweep at most once a minute for the public page).

## 30. Tab highlight and Raffle/Online speed — fixed 2026-09-25 (on dev; preview only)

**Wrong tab highlighted.** Each admin tab loads its data from the server; a slow answer to an earlier
click could arrive after a newer click and overwrite the page, leaving the old tab highlighted. Now the
highlight moves the instant a tab is clicked (with a "Loading…" placeholder), and every tab load is
numbered so a late answer to an earlier click is discarded.

**Raffle ↔ Online delay.** Switching series used to re-ask the server for everything. Now it redraws
from data already on the screen (no server call, instant). Switching campaign also redraws instantly and
refreshes only that seller's totals in the background. The server call behind the Sell screen also runs
its queries in parallel (median 1.47 s → about 1.1 s on the preview).

## 31. Payment links can be corrected and re-sent any time — built 2026-09-26 (on dev; preview only)

**Share ticket** after a sale is now only for ONLINE tickets (they exist only on the buyer's phone). A physical
ticket is handed over on paper, so nothing is shared after the sale; the only thing sent for a physical sale is
the payment link, and only when Link was the way to pay.

**Wrong mobile/email** — on a sale in the feed, in the send sheet, in "Payment links I've sent" and on the
Admin Needs Attention tab there is a "Wrong number or email? Change it" control. It corrects the contact
(server validates it; a seller can only change their own sale; never on a paid/voided sale) and the send
buttons then point at the right person. The link itself does not change while it is still live.

**Buyer comes back later** — the header has **🔗 Links** (sellers, and admins on the Sell screen): every unpaid link
this person has sent, however old. A physical ticket stays held for its buyer, so an expired link just needs
**Create a fresh link** (valid a further 30 minutes) and then SMS / WhatsApp / Email. Online tickets whose link
expired have been released to the pool and are not listed (a new sale is needed).
Not built: finding another seller's unpaid link by ticket number (admins can use Needs Attention).

**Found while testing at real size (also fixed):** the database returns at most 1,000 rows per request, silently.
With a 10,000-ticket campaign this would have made the Admin dashboard totals, campaign report, Sales /
Needs Attention ticket numbers and a seller's totals wrong. Totals now come from a database roll-up
(`ticket_rollup`), other lists page through or look up only the tickets they need.

## 32. Who must be named on a sale — 2026-09-26 (on dev; preview only)

| Sale | Name | Mobile / email |
|---|---|---|
| Physical, Cash or Machine | optional | optional |
| Physical, Link | required | required (the link goes there) |
| Online ticket sold by a seller — Cash, Machine or Link | required | required (the ticket lives on the buyer's phone) |
| Public buy page (online) | required | required |

Enforced on the server, not just the screen. The Sell screen's boxes say "(optional)" for physical sales and
"*" for online ones. A nameless physical sale is stored and listed normally (name shown as "—").

## 33. Public page: check your details, and remember to save the ticket — 2026-09-26 (on dev; preview only)

Tapping **Pay** on the public page no longer goes straight to SumUp. A "Check your details" sheet reads back the
name and the mobile/email in large type (with the ticket count and total) and asks "Yes, that's right — pay £X"
or "Change my details". It warns — without blocking — about a likely typo: a misspelt email domain (gmial.com,
gmail.con, hotmial.com…, with the suggested spelling) or a UK mobile with the wrong number of digits. The same
sheet carries the reminder to come back to the page after paying (tap the button on SumUp's page) and save the
raffle ticket to the phone; the "Taking you to SumUp" screen repeats it.

## 34. A sale never forgets its own ticket number — 2026-09-27 (on dev; preview only)

Voiding a sale (or an automatic void, e.g. two attempts racing for the same number) deliberately frees the
ticket and unlinks it from that payment — otherwise the ticket could never go back on sale. Until now that
also erased the only record of which number the sale had been for, so a voided or auto-voided row on Sales /
Needs Attention showed no ticket number at all.

Every sale now records its own ticket number(s) permanently on the payment itself, at the moment they're
claimed (or, if a specific number was requested and the claim then lost a race, at the moment it fails) — this
is separate from the live link to the `tickets` table, so it survives a later void. Sales / Needs Attention /
the campaign report now always show the number(s) a sale was for. The one case that's still correctly blank:
an "any available number" auto-assigned sale that failed because too few tickets were left — no specific
number was ever chosen, so there's genuinely nothing to show.

The campaign report also no longer drops a voided sale from the CSV entirely (it used to vanish once its
ticket row was freed) — it's now appended at the end against the number it was for.

Not retroactive: a sale already voided before this shipped has no snapshot to fall back on, so it stays blank.

## 35. A self-service, public-only campaign; and not every campaign is a raffle — 2026-09-27 (on dev; preview only)

**Public only.** A new checkbox on Add Campaign, "Public site only — don't show this campaign to Sellers", and
a toggle on any existing campaign ("Hide from Sellers" / "Show to Sellers" in Admin → Campaigns). A public-only
campaign never appears in a Seller's campaign list — it's for a purely self-service purchase (a picnic
registration, say), with no seller involvement. Admins/SuperAdmins are unaffected and can still see, edit and
report on it, and can still sell it from the Sell screen themselves if ever needed. A campaign like this needs
no physical series at all — one online series is enough, since names/mobile/email are already mandatory on
every online sale.

**Age-restricted.** A second checkbox, "This is a raffle or lottery — buyers must confirm they're 18 or over",
checked by default (so the existing Raffle2026 is unaffected). The public buy page's 18+ confirmation, and the
generic "ticket" wording on that page and its loading screen, now come from this setting rather than assuming
every campaign is a raffle — a paid, non-gambling event (a dinner, a picnic) can turn it off. A picnic campaign
would tick "Public only" and untick "This is a raffle or lottery".

**Priority when two campaigns run together.** A Seller's Sell screen remembers whichever campaign they last
used; failing that, the oldest active one they can see comes first. A public-only campaign is never in that
list at all, so it can never compete with the campaign a Seller actually sells in person.

## 36. Overview tab restored — 2026-09-27 (on dev; preview only)

The Admin/SuperAdmin summary from the BBQ site — how a campaign (or all of them) is doing, and each seller's
own totals — has its own tab again, "Overview", between Campaigns and Sales. Same "Viewing: All Campaigns / a
specific one" selector as Sales and Needs Attention. Shows: tickets sold-or-reserved vs. still available (and
physical tickets currently awaiting a card payment); money collected (card & machine, cash reconciled vs. not
yet, payment links still awaiting payment); a by-tier breakdown; and a seller activity table (card & machine,
cash confirmed, cash pending, total, sorted busiest first). The server-side data (`dashboard_state`) already
existed from the original build but had no screen wired up to it — this only adds the missing tab, no backend
change. Visible to Admin and SuperAdmin, same as Sales/Cash Recon/Needs Attention.

## 37. Find your ticket: mobile/email alone — 2026-09-28 (on dev; preview only)

Used to ask for the buyer's name AND mobile/email, requiring both to match. Now asks only for the mobile
number or email, exactly as entered while buying — the name field is gone. Every paid purchase under that
contact is returned (a shared phone or email can cover more than one purchase), each one labelled with whose
name it was booked under whenever there is more than one result, so nothing is ambiguous. The confirm sheet's
wording was also corrected: it no longer implies a ticket is emailed or texted — it says plainly that these
details are how the buyer finds it again.

## 38. The public page only looks like a raffle when it is one — 2026-09-28 (on dev; preview only)

The "Assign for me" / "Pick my numbers" choice, the shuffle and lucky-number tools, the "Online numbers run
from X to Y" callout, the "🎁 Prizes" button and the 18+ confirmation are all raffle/lottery ideas — they now
only appear when a campaign has "This is a raffle or lottery" ticked (§35). A campaign without it (a picnic, a
dinner) shows just the tier steppers, name and contact, and pays — the buyer never sees or picks a ticket
number, it's simply assigned to whichever ticket is next in the series. The details button/sheet becomes
"ℹ️ Details" / "Event details" instead of "Prizes". Nothing about a raffle campaign changed.

## 39. Seller consent — 18+ and their own phone for sending links — 2026-09-28 (on dev; preview only)

The first time (and only the first time) a Seller logs in, before they can do anything else, they must
confirm two things in plain language: that they are 18 or older, and that sending a payment link by text,
WhatsApp or email sends it from their own phone — their own number or email, not the church's — and that only
the fact a link was sent (and when) is recorded, never the message itself. "I don't agree" logs them straight
out; nothing is recorded for a decline, and they can try again whenever they're ready. Recorded on the account
as `consent_version` + `consented_at`, checked fresh on every request (a disabled account or a password reset
already worked this way — this uses the same mechanism). If the wording is ever changed, raising
`CURRENT_CONSENT_VERSION` in the code makes every Seller accept again next time they log in, even mid-session.
Admins, SuperAdmins and the Platform Owner are not asked — they're set up directly by a SuperAdmin/Justin, not
self-registering volunteers.

## 40. New Campaign is a wizard; a third audience — Sellers only, with online tickets — 2026-09-28 (on dev; preview only)

Add Campaign is now six short steps instead of one long form: **1. Basics** (name, raffle-or-not) →
**2. Tickets** (Physical / Online / Both) → **3. Audience** (Public site / Sellers / Both — narrowed to
"Sellers" automatically when Tickets is Physical-only, since there's no public page without an online series)
→ **4. Tiers** → **5. Ticket blocks** (pre-filtered to the type(s) chosen in step 2) → **6. Details & review**,
with an Edit link on every line of the summary that jumps straight back to that step — nothing already typed
is lost going back and forth. "Cancel" abandons the wizard.

**New capability this required:** a campaign can now have online tickets that Sellers sell in person, with the
public buy page switched off entirely (not just hidden from Sellers) — `campaigns.public_page_enabled`, set at
creation or toggled after ("Turn off/on public page" next to "Hide/Show from Sellers" in the campaigns table).
Every public-facing action (browsing, checking a number, buying) now also requires this; turning it on is
refused if the campaign has no online series at all.

## 41. Edit series — cut a series back or stretch it — 2026-10-05 (on dev; preview only)

Campaigns tab → **Edit series** (SuperAdmin): for each series of a campaign it shows how many tickets are sold
or reserved and the highest number among them, with a "Last number" box.
- **Cut back** (e.g. 1–100 → 1–50): only unsold, unreserved tickets can go. If any ticket in the part being
  removed is sold, paid, held by an unpaid payment link or awaiting cash reconciliation, it is refused, naming
  the lowest number the series can end at (the highest number in use). Done in a single database step
  (`shrink_block`), so a sale landing at the same moment can't leave a half-trimmed series — it rolls back.
  A confirmation asks first, since the removed numbers can't then be sold.
- **Stretch** (1–100 → 1–150): adds the extra numbers as unsold, unless they would run into a number already used
  by another series in the campaign (same rule as adding a series).
- Public page, shuffle and number checks follow automatically (they read the tickets themselves).
Not changed here: the first number and the display prefix — changing those would alter tickets already issued.

## 42. Payment options per campaign, and a Settings screen per campaign — 2026-10-10 (on dev; preview only)

**Why:** Sellers report Pay by link is almost never used for physical tickets (people pay on the spot, cash or
machine); it does make sense for online tickets.

**Payment options.** Each campaign has two lists — which of Cash / Machine / Pay by link a Seller gets for its
PHYSICAL tickets, and which for its ONLINE tickets (`physical_payment_methods`, `online_payment_methods`).
Sell screen shows only the enabled buttons for the series being sold from (switching Physical ↔ Online redraws
them). Enforced on the server too (a hidden button is not the control): a sale by a method that isn't switched
on is refused, saying what to use instead. At least one must stay on. Not affected: the public buy page (always
pays by link), links already issued (they still work and can be re-sent). Existing campaigns keep all three until
an Admin changes them; the wizard defaults new campaigns to Cash + Machine for physical and all three for online.

**Settings screen.** Campaigns tab → ⚙ Settings opens one screen per campaign instead of a row of small
buttons: Status & visibility (active, shown to Sellers, public page + copy link), Payment options (physical /
online, each saved separately), Series (+ Edit series), Details (edit in place), and More (report, recycle bin).
The table keeps only Settings, Activate/Deactivate and Report. "Add a series to an existing campaign" is still
its own card further down the Campaigns tab. Not yet in Settings (future): rename, raffle/event type, tiers.

## 43. Sell screen never scrolls; a proper "Sell tickets" button in Admin — 2026-10-10 (on dev; preview only)

**No-scroll Sell screen.** The sale form itself already fit a phone screen; the page only scrolled when something
long opened *inline* underneath it. Those now open over the form instead, with their own scrolling:
- **Recent sales** (tap "N sales this session") opens as a sheet over the bottom of the screen — measured: the page
  used to overflow by 318px with four sales listed; now 0.
- **Edit numbers** (the per-ticket editor) opens as a sheet, not ten rows pushed into the page.
- **Stats detail** floats over the form instead of pushing it down.
Plus tighter spacing on short screens (≤600px usable height: single-line header, smaller fields and error box) so
even ten typed tickets + a recent-sales bar + an error message fit on a small phone (was 53px over; now fits).
Test method: headless browser at phone sizes, page `scrollHeight` against `innerHeight`.

**Admin "Sell tickets" button** is now a gold, raised, full-width button with an arrow (it was a pale box that
looked like a label). Gold rather than the dark green so it can't be mistaken for the selected tab.

## 44. Starting ticket quantity per campaign — 2026-10-10 (on dev; preview only)

A raffle is sold in fives, so the Sell screen can now start every sale with the ticket count already filled in.
`campaigns.default_ticket_qty` (whole number 0–50; 0 = start empty, the old behaviour, which is what every
existing campaign has until changed). Set in ⚙ Settings → **Sell screen** → "Tickets pre-selected for each sale".
- Applies to the Seller Sell screen, on both the physical and the online series, and **after each sale it goes
  back to that number** for the next one. The Seller can still change it.
- Single price tier only. With several tiers (Adult/Child) there's no sensible "5 of which", so those start at 0
  and Settings says so.
- The wizard sets 5 for a campaign marked as a raffle, 0 otherwise (shown on the review step).
- (Superseded by §49: the public buy page now starts at this number too.)
Side fix: an online series now builds its ticket rows as soon as a count is present, so a count carried across a
series switch is immediately sellable instead of showing "5" with nothing behind it.

## 45. Campaign kinds, dates, automatic deletion, draft & preview, privacy notice — 2026-10-11 (on dev; preview only)

Phase 1 of the data-protection / registrations design. Nothing here is live until Justin says publish.
- **Kind**: every campaign is a `raffle`, a ticketed `event` or (later phases) a `registration`. The New campaign
  wizard now starts by asking which, and the questions that follow depend on it. Templates ("Raffle", "Ticketed
  event", …) pre-fill the answers, and **Copy an earlier campaign** starts from a past one (name, series, tiers,
  payment options) with the dates left blank.
- **Three dates** (UK calendar days): *Opens on*, *Closes on*, **Keep until** (required). Before it opens the
  public page and Sell show "Opens on…"; after it closes they show "Closed on…" (people who already paid can still
  find their ticket). Dates can be changed in ⚙ Settings → Dates. Setting a Keep-until that is already more than
  90 days past asks for confirmation, because the data would be removed that night.
- **Automatic deletion**: 90 days after *Keep until* a nightly job (pg_cron `retention-daily`, 03:30) anonymises
  names, contact details, buyer IP and attendee names on that campaign's sales (`retention_run`). Amounts, ticket
  numbers and totals stay so reports still reconcile. A banner warns Admins about campaigns with no Keep-until.
- **Draft & preview**: a campaign can be saved as a **draft** (invisible to the public and sellers). Admins get a
  private *Preview* link (signed, valid 24 h) showing the public page exactly as buyers will see it; buying is
  never possible from a preview. **Open campaign** makes a draft live.
- **Privacy notice**: Church details gains *Privacy notice link* (St Vincent's: the Diocese of Westminster notice)
  and *Parish contact email*. The public buy page and the ticket page show a short statement plus both.
- API: `set_campaign_dates`, `open_campaign`, `campaign_preview_link`, `set_org_privacy`; `create_campaign` takes
  `kind`, dates, `is_draft`; `public_campaign_info` returns `state`, dates and org privacy fields.

## 46. Every sale needs a name and contact; recording a manual refund — 2026-10-11 (on dev; preview only)

- **Name and mobile/email are required on every sale** — printed or online, cash, machine or link (before, they were
  optional for printed tickets paid in cash or by machine). Enforced by the server (`record_sale`) as well as the Sell
  screen, which now shows both boxes as required. Reason: a raffle winner has to be reachable. These details are
  removed automatically 90 days after the campaign's "keep until" date (§45).
- **Record a refund** (Admin and SuperAdmin, Admin → Sales): refunds are still made BY HAND, in SumUp or in cash.
  The button only writes it down — how much (up to the sale amount, default all of it) and a required short note.
  It does not move money and does not release the tickets. Recording again replaces the earlier entry. Not offered
  for voided, expired or unpaid-link sales. The Sales list shows a "Refunded £x" tag with the note; the campaign CSV
  has Refund Amount / Refund Note / Refunded At. Totals and dashboards are unchanged (gross takings).
  New `payments` columns: `refund_amount`, `refund_note`, `refunded_at`, `refunded_by`. The refund note and the void
  reason (free text that may hold a name) are cleared by the automatic deletion along with names and contacts.

## 47. Lottery registration shown on raffles — 2026-10-12 (on dev; preview only)

St Vincent's is registered with the London Borough of Hounslow to run society lotteries (certificate no. LBH137701,
valid 4 March – 31 December 2026, renewal fee due each 1 January). Church details now holds **Lottery registration
number**, **Registered with** (the council) and **Registration runs until** (optional); St Vincent's is already filled in.
- Every **raffle** (not ticket events) shows "Registered society lottery — London Borough of Hounslow, no. LBH137701" on
  its public buy page (and the closed/not-yet-open page) and on the buyer's ticket page. The server only sends it for a raffle.
- A **warning, never a block**: the wizard's review step and the campaign's Dates card say "Check your lottery
  registration…" if a raffle closes after the "runs until" date (or has no closing date and the date has passed).
  The certificate says the registration continues until revoked, so renewal is the organiser's call.
- API: `set_org_lottery` (SuperAdmin); `public_campaign_info` / `public_payment_status` return the registration for raffles.

## 48. Phase 3: Finance and Priest roles, scrambled IPs, Data & privacy, confidentiality statement — 2026-10-12 (on dev; preview only)

- **Two new roles** (SuperAdmin creates them in Users): **Finance** and **Priest**. Neither can sell; they live in the Admin
  area. Finance sees Campaigns (view), Overview, Sales (including Void and Record refund), Cash Recon, Needs Attention and
  Registrations — the same screens as an Admin, plus Registrations. Priest sees only Registrations. Users, Recycle Bin and
  Data & privacy stay SuperAdmin-only. The server enforces every one of these, not just the menu. (Creating registration
  forms and "own forms" arrive with the registration engine.)
- **Registrations tab** (SuperAdmin, Finance, Priest only; never Admin or Sellers): the door the registration engine will
  use. Today it says there are no forms yet.
- **Confidentiality statement**: before first seeing registrations or Data & privacy, SuperAdmin/Finance/Priest accept a
  short statement once (recorded with the time; changing its version asks everyone again). Wording is in
  `CONFIDENTIALITY_POINTS` in index.html — Father may wish to adjust it.
- **No readable IP addresses**: the address is scrambled with a secret key (HMAC) the moment a request arrives; the
  scramble is what is counted for limits and stored on purchases. The old readable addresses on past purchases were removed.
- **Data & privacy** (SuperAdmin): type a mobile number or email; see every sale held for it (name, contact, tickets, notes,
  when it will be removed); **download** it as a file; or **erase** it (name, contact, notes and the scrambled address go;
  amounts and ticket numbers stay). Phone numbers are matched however they were typed (07…, +44…, 44…). Each look-up,
  download and erasure is logged with the person's number/email masked (and a one-way fingerprint), never in full.
  Erasing a raffle buyer's details warns that they can no longer be reached if they win.
- API: `confidentiality_status`, `accept_confidentiality`, `registration_responses`, `privacy_search`, `privacy_export`,
  `privacy_erase`, `privacy_log`. New table `privacy_requests`; `users.confidentiality_version/at`.

## 49. Public buy page stays on one screen; starts at the default quantity; bundles from 5 — 2026-10-13 (on dev; preview only)

- The small print no longer takes up the screen. The page now has two short lines under the name boxes: "🔒 Secure payment
  by SumUp · Already paid? Find your ticket" and "Registered society lottery **no. LBH137701** · Privacy & your data". Tapping the
  number opens a sheet with the full lottery details (who runs it, the council, the number, 18+, ticket price); tapping Privacy
  opens a sheet with how details are used, SumUp, the 90-day removal, the privacy notice link and the parish email. A ticket
  event shows only the privacy link. The "after paying, tap the button on SumUp's page" instruction now appears only on the
  "Check your details" sheet, right before paying. The confirm sheet's privacy text is one line plus the same link.
- **Starting quantity** (§44) now also applies to the public page (single price only): Raffle2026 opens at 5 tickets, and a
  buyer can still step down to 1 with −. `public_campaign_info` returns `default_qty`.
- **Quick-pick bundles** (shown when the quantity is 0) are the starting quantity and its multiples — 5, 10, 20 for a raffle
  that starts at 5 — so a single ticket is only available from the stepper. Campaigns with no starting quantity keep 1, 5, 10, 20.
- Checked at a 360×660 phone viewport: no page scroll and no scrolling inside the ticket panel.

## 50. Quick-pick buttons always visible; stale Sell screens told to refresh — 2026-10-13 (on dev; preview only)

- **Public buy page:** the 5 / 10 / 20 quick-pick buttons now always show (single-price campaigns), with the one that matches
  the quantity highlighted; the page still starts at the default (5). On shorter phone screens (under ~640px) the
  "Buying several?" heading is hidden, and under ~540px the explanatory sentence too, so nothing scrolls.
- **A Sell screen left open across an update:** a seller's phone can keep running the old screen for hours. The old
  screen did not send the buyer's contact for printed cash/machine sales, which the server has required since §46, so those sales
  were refused with "Enter the buyer's mobile number or email." The Sell screen now sends its build date (`APP_BUILD`) with
  every sale; if it is older than `MIN_SELL_BUILD` the server answers "The app has been updated. Please refresh this page…
  Nothing has been recorded yet." (409). A retry of a sale that already went through is still answered normally.
  Raise both dates whenever a sale needs something new from the screen.

## 51. Public buy page: the page scrolls, nothing scrolls inside a box; floating bottom bar — 2026-10-18 (on dev; preview only)

Replaces the "everything on one screen" rule of §49/§50, which hid a scrolling list in the middle of the screen (e.g. under
Pick my numbers) that buyers did not notice. Now:
- **No scrolling inside any box.** The whole page scrolls like an ordinary page.
- **A floating bar stays at the bottom of the screen** the whole time (it was already the pay bar): it shows the summary
  ("5 tickets · your numbers", the total) and the next step as the button — "Choose your tickets", "Pick 3 more numbers",
  "Add your name", "Add your mobile or email", then the payment button. Tapping it scrolls to whatever is missing.
- **Pick my numbers:** the Shuffle buttons are now the first thing under the range line, with the numbers filling in below,
  so the shuffle is never out of sight.
- The short-screen squeezing from §50 (hiding the "Buying several?" heading and the explanation line) was removed; the
  church name is hidden on very short screens as before.

## 52. The Sell / Admin screen updates itself (weekly) — 2026-10-19 (on dev; preview only)

A phone can keep the app open for hours after a new version is published and keep running the old one (this is what made a
seller's sales fail after §46). Now the page checks for a newer version and reloads itself:
- **How often:** **once every 7 days** (the date of the last answer is remembered on the phone, so closing and reopening the app
  doesn't ask again). It is considered whenever the app opens, when the screen comes back, when the phone reconnects, and every 6
  hours for an app left open — each of which does nothing unless 7 days have passed. The one exception: if the **server refuses a
  sale because the screen is out of date** (§50), the screen asks at once and shows the Update now bar. If a check fails for lack of
  signal it tries again at the next trigger, never more than once a minute.
- **What it asks:** a tiny conditional request for `index.html` ("has it changed since the copy I am running?"). The answer is
  almost always an empty "no change" (≈ 0 bytes), so it costs next to nothing. The version of the running copy is the saved
  page's ETag in the service-worker cache; no build step or version number to maintain.
- **When it reloads:** only when nothing is in progress — no buyer name/contact or first-number typed, no sale being sent, no
  sheet, panel, wizard or settings open, nothing being typed, and **no sale in the last 10 minutes** (the seller may still want to
  share that ticket). It shows "Updating to the latest version…" for a moment, then reloads (login is kept).
- **If it can't reload yet:** a bar at the top says "A new version is ready. It will load when you finish — or tap Update now",
  and it reloads by itself as soon as the screen is idle. **Update now** reloads at once (clearing the saved copy).
- **No loops:** if it has just reloaded (last 3 minutes) and still sees the old copy (a weak signal served the saved page), it
  asks for a tap on Update now instead of reloading again.
- Applies to the app screens (Sell, Admin, Platform Owner). The public buy and ticket pages load fresh on every visit.

## 53. Every action says "done" — 2026-10-19 (on dev; preview only)

Design rule (Justin): **a button that does something must tell the person it worked, in words, where they are looking** —
"Done"/"Updated"/"Saved" — never only by the screen quietly redrawing. Added a shared green confirmation (`toast()`, bottom of the
screen, ~4½ seconds) to every Admin, Platform Owner and Sell-screen action that changes something and did not already announce
it: Edit series (e.g. "✓ Done — 26 tickets added. The series now ends at 77."), Add series, open / activate / deactivate / hide /
public page on-off, Recycle Bin / restore, Settings saves (payment options, starting quantity, dates, details, address,
thank-you, contact email & privacy link, lottery registration), report download, record refund, void, cash reconciliation,
update contact, new payment link, undo sale, user create / enable / disable / password reset, church and SuperAdmin creation.
Errors keep their existing red message or alert. New actions must do the same.

**§53 follow-up (full audit, 2026-10-19).** Every button on the Admin, Sell, Platform Owner, public buy and ticket pages was checked for
(1) a visible success message, (2) a visible error, (3) an in-progress signal. Gaps found and fixed: the Settings switches
(Campaign active / shown to Sellers / public page — they redrew silently), creating a campaign in the wizard, copying the public
link and opening a preview (a pop-up alert / nothing), removing old details and password resets (alerts), agreeing to the Seller terms
and the confidentiality statement, a new payment link from a Seller's recent-sales list, first-time Platform Owner setup, and a failed
"link shared" note (was swallowed silently — now says so). **In progress:** every request that takes more than ~0.4 s now shows a small
"⏳ Working…" pill at the top until it finishes (background checks such as link polling stay quiet), so a slow signal never looks like
"nothing happened". The public buy and ticket pages already had these (Looking…, the paying veil, "✓ Saved to your Downloads", "✓ Link copied").

## 54. Phase 2: waiting list for ticket events — 2026-10-20 (on dev; preview only)

For a **ticket event** (never a raffle) sold on the public page. Email only, nothing to pay, no automatic emails.
- **Asked when you create the campaign** (wizard, step "Prices and numbers", only for a Ticket event that is sold on the public
  page with online tickets): "When every place is taken — Stop selling / Waiting list". Default is Stop selling; the Pilgrimage
  template starts on Waiting list. Also switchable later in ⚙ Settings → **Waiting list** (Turn on / Turn off).
- **Public page:** when every online place is taken the page says "All places are taken" and offers **Join the waiting list**
  (email address only; it says what is kept and why). Without a waiting list it says "This is fully booked" (this now applies to
  every campaign, raffles included, instead of an error at checkout). "Already bought? Find your ticket" is on both.
- **Nobody jumps the queue:** while *anyone* is on the list the public page stays on the waiting-list page and the server refuses
  new bookings (409), even if a cancellation or an expired hold has freed places. Places that free up are announced to the list
  first. If the list is empty, freed places are simply open (first come, first served).
- **Organiser (SuperAdmin) in Settings:** sees how many are waiting and how many places are free now. Step 1: **Email everyone in
  Gmail** (a compose window with everyone in Bcc and the message "N places now open — <campaign>, book here: <link>, places go to
  whoever books first"), or **Open in my email app**, or **Copy addresses** for a long list. Step 2: **I've sent it — clear the list**
  (asks to confirm; deletes the addresses; the places open to everyone). If no places are free yet it says so. The list can't be
  turned off while people are waiting. The addresses are only handed to the browser to build that one email; there is no
  screen listing people one by one.
- **Privacy:** only an email is kept (no IP, no name); a duplicate address is ignored; at most 10 joins an hour per connection and
  1,000 per list; the nightly retention job deletes a campaign's list with its other personal details; Data & privacy finds a
  person's waiting-list entries by email, exports and erases them.
- API: `public_join_waiting_list`, `waiting_list_get`, `set_waiting_list`, `waiting_list_clear`; `create_campaign` takes
  `waiting_list`; `public_campaign_info` returns `sold_out`, `waiting_list`, `queue_open`. New `campaigns.waiting_list`, table `waiting_list`.

## 55. Phase 4: Registrations — forms people fill in (2026-10-20, on dev; preview only)

A third kind of campaign, for sacrament applications, free events (a children's film night, a seniors' evening) and anything
where **the person gives their details first**. Replaces Jotform (the person and their payment are one record, with one report).
- **Making one** (SuperAdmin, **Finance** or **Priest** — the last two can make and manage their own forms): New campaign →
  Registration, or ＋ New form on the Registrations tab. Steps: Start (templates: *Sacrament application* — built from the parish's
  Jotform; *Free event sign-up*; blank; or copy an earlier form) · About it (name, details) · Dates (opens / closes / **keep until**,
  required — 90-day deletion applies) · **Places** (a limit, or none; waiting list when full) · **Questions** · **Agreements and
  money** · Review (Save as draft / Open now).
- **The form builder:** questions of ten kinds — short answer, long answer, number, date, dropdown, yes/no, phone, email, UK address,
  file/photo — each Required and/or 🔒 Sensitive, with a hint; reorder; ready-made groups (Child's details, Second parent, Address,
  Baptism details, Anything else). Everyone is first asked for name and a mobile number **or** email (or **both**, a per-form choice).
  Questions can't be changed once anyone has registered; to change an unused form, make a copy.
- **Agreements:** any number; each is *Must be ticked* or *Optional (starts unticked)*. The **exact wording agreed is stored with every
  registration.** The Sacrament template carries the parish's original wording (the consent, the optional newsletter consent for the
  child's name, the catechetical-classes agreement) and a purpose paragraph shown at the top and under "Privacy & your data".
- **Payment (optional):** no price list — the form sets a **minimum** (at least £1) and a **maximum** (default £500, up to £5,000);
  the person chooses an amount in that range and pays by card (SumUp) as part of submitting. Their place is held while they pay; if they
  don't finish (or an Admin voids the payment) the registration is cancelled and the place goes back. Refunds stay manual (Sales →
  Record refund); declining a paid registration reminds the organiser.
- **Approval (optional):** each application is Accepted or Declined with a private note; people see the result (not the note) on their
  page. Declined and cancelled registrations give their place back; numbers are never reused.
- **Places & waiting list:** one registration = one place; same waiting-list rules as events (§54).
- **People's pages:** `register.html?campaign_id=…` (the form — one scrolling page with a bar at the bottom, the spam trap hidden, photos
  shrunk before sending, PDFs/photos under 3 MB) and `registration.html?id=…` (their number **R17**, status, and "Complete my payment"
  if one is pending). "Already registered? Find your registration" works by mobile or email.
- **Who sees the answers:** SuperAdmin, Finance and Priest only, after the confidentiality statement; never Admin or Sellers. The
  Registrations tab lists forms (counts, status, who made them) → responses (filters, search, one registration in full with 🔒 answers,
  agreements, uploaded files, payment, decision) → **Download all answers (CSV)**. A form's ⚙ settings: open/close, preview, dates,
  places, waiting list.
- **Data protection:** answers, contact details and files are deleted/anonymised 90 days after "keep until" (the number, status, dates and
  the agreed wording stay); Data & privacy finds, exports and erases a person's registrations by email or phone; files are stored in the
  database so deletion removes them. Uploaded files are validated by type, size and signature.
- API: `create_campaign` (kind registration), `public_registration_info`, `public_register`, `public_registration_status`,
  `public_find_registrations`, `registration_forms`, `registration_list`, `registration_get`, `registration_file`,
  `registration_decide`, `registrations_export`, `set_registration_form`, `set_registration_places`. Tables `registrations`,
  `registration_files`; function `register_claim` (takes the number and a place atomically); `campaigns.form_def`, `campaigns.places`.

## 56. Parish Gateway, Phase 1: one public page per organisation — 2026-10-23 (on dev; preview only; OFF until switched on)

Specification: `docs/parish-gateway-spec-v1.1.md`; reference design `docs/prototype/parish-gateway-v1.9.html`.

- **What it is.** `/go/<address>`: three permanent links (large buttons), **Get Involved** and **Registrations** (live lists filled from
  Campaigns plus items added by hand, three cards then "See all (n)"), and a **Notices bar** for one timed notice. Same site, same login.
- **Off by default, additive only.** `organizations.gateway_enabled` is false for everyone and `campaigns.listed_on_gateway` is false for
  every campaign until someone switches them on. Migration `20261023000000_gateway.sql` only adds (6 columns on `organizations`/`campaigns`,
  4 tables: `gateway_links`, `gateway_announcements`, `gateway_items`, `gateway_order`) and is safe to run twice. No personal data is held,
  so the nightly retention job ignores these tables. St. Vincent De Paul is given the address `svp-osterley`; its page stays off and its
  three links are typed in by the admin.
- **What is listed.** Only a campaign with a working public page: a registration form, or tickets sold online (a raffle with an online
  page counts; a campaign whose tickets are only sold in person never does). It must be switched on, active, not draft, not in the Recycle
  Bin and between its opening and closing days **in the organisation's time zone** (`organizations.timezone`, default Europe/London;
  the gateway has its own date helper, `ukToday()` and `campaignOpenState()` are untouched). A raffle never shows tickets sold, or left.
  A full registration or event shows "Full"; with a waiting list it shows "Join waiting list" (and stays that way while anyone is queuing).
- **Who may do what.** SuperAdmin, Admin, Finance and Priest change the page's content (links, notice, office phone and hours, what is on
  the page and in what order, and switching a campaign on or off the page). Only the SuperAdmin changes the page address (confirmation
  needed when an address is already in use) or the name shown on it, or switches the page on or off.
- **Order.** Automatic = closing soonest. Drag or Up/Down puts one section into Custom order (never moves an item to the other section);
  "Back to automatic" clears it; a new manual item lands at the top of a custom order; expired items drop out by themselves.
- **Notice.** One message (200 characters), optional https link, start and end in the organisation's time zone, urgent flag. It appears
  and ends by itself, and the newest wins. A notice with no end warns. Urgent shows its message in the bar.
- **Checks on what is typed** (server-side): web addresses must be https with a real host; control characters are stripped; lengths are
  enforced; manual items need an end date; the page address is 3 to 40 lowercase letters, digits, hyphens, and not `api`, `admin`, `go`,
  `assets` or `fonts`. The page shows every piece of text as text, never as HTML.
- **Offline.** `public/go/sw.js` (scope `/go/` only; `public/sw.js` is untouched) keeps the last good page and the last good answer, and
  says plainly that it is showing a saved copy.
- **Left for later phases:** branding and logos, the vertical setting, the daily "today" line, link icons, a Next Mass line (the times
  live in the Hall Booking build), custom domains, an Office role, a platform-owner onboarding screen.
- **API.** Public: `public_gateway` (takes only the address). Admin: `gateway_get`, `gateway_save_links`, `gateway_save_announcement`,
  `gateway_clear_announcement`, `gateway_item_save`, `gateway_item_delete`, `gateway_item_set_listed`, `gateway_set_order`,
  `campaign_set_listed`, `gateway_set_details`, `gateway_set_address`, `gateway_set_enabled`.
- **Tests.** `node --test "test/gateway/*.test.js"` (server checks against an in-memory stand-in database, no installs) and
  `node test/gateway/ui-check.js` (real browser checks and screenshots, needs Edge or Chrome).

## 57. A payment link that is paid after it looked dead — found 2026-10-25 (Walsingham W10/W11); on dev; preview only

**What happened.** Two people paid real money (SumUp TAAA6RM3KPB £44 at 06:54 and TAAA6RRECK6 £32 at 12:28 on 5 Oct) for the same tickets W10
and W11. The first link was made at 06:49. A declined or abandoned first card attempt made SumUp report the checkout as FAILED; we took
that as final, marked the payment failed and released the tickets — but the same link can still be paid by a retry, and was, at 06:54.
Our code then turned the failed payment into "paid" without checking that its tickets still existed, and the second buyer was sold the
same numbers. A £2 raffle payment (ticket 15186, 11 Oct) went the same way; it was put right by hand. A sweep of all payments found only these two.

**The fixes (`syncCheckout`).**
1. A FAILED report no longer ends a link that is still inside its 35 minutes: the tickets stay held and the buyer can retry. After 35
   minutes the link is cancelled at SumUp first (so it can never be paid afterwards) and only then written off. EXPIRED still releases at once.
2. If a payment turns out to be paid after its tickets were released, the same numbers are put back if still unsold. If somebody else now
   holds any of them the payment stays "paid" (the money is real), the other buyer is not disturbed, and the payment is flagged.
3. **Needs Attention** has a red card at the top, "Paid, but the tickets are gone", with the buyer, amount, SumUp code and the numbers
   wanted. An Admin refunds it in SumUp (then records it under Sales) or gives the buyer new numbers, then presses **Sorted**.
   Stored in `payments.attention_note` (migration `20261025000000_payment_attention_note.sql`: one nullable column). API:
   `list_incomplete_payments` now also returns `paid_without_tickets`; new action `payment_attention_done`.

**Seen on screen while a link is waiting:** a seller whose buyer's card is declined now sees "awaiting payment" for up to 35 minutes rather
than "expired" straight away, because the buyer may still retry.

Tests: `test/gateway/payment-sync.test.js` replays the W10/W11 sequence against stood-in SumUp replies.

## 58. Closing the leaks found in the Walsingham audit — 2026-10-26 (on dev; preview only)

After the W10/W11 double sale (§57) the payment code, the database and the live data were audited against the rules that must always
be true. The data was clean apart from W10/W11; the code had these gaps, now closed:

1. **The books check is real.** The old "integrity check" only confirmed that unsold + paid + held equals the total (always true), so
   it stayed green while two payments held the same tickets. Overview now shows **✓ The books add up**, or a red **The books need a
   look** listing: a paid payment that does not hold its tickets; a ticket paid for by two payments; a ticket and its payment
   disagreeing (paid vs not, sold with no payment, unsold but still pointing at a payment); a card payment with no SumUp code; a link
   waiting more than 2 hours; an amount that does not match the ticket prices. API `ledger_check` (Admin, SuperAdmin, Finance).
   "I've dealt with this" marks a payment as reviewed (`attention_done_at/by`, migration `20261026000000_attention_done.sql`); the note
   stays as the record, and a reviewed payment is not reported again.
2. **A sale voided and then paid** now raises the same red Needs Attention card (it was only a text note in the void reason).
3. **A registration whose payment was written off, then paid** gets its place back if one is free; if not, the payment is flagged.
4. **Resending a link** always closes the old link at SumUp first, even one we had already written off, so a buyer can never be
   charged twice. If the old one turns out to have been paid, no new link is made.
5. **A sale is never left half-saved.** What a sale is for is written down before the SumUp link exists, and every write after it is
   checked. If one fails the link is closed, the tickets freed and the sale voided (nothing is charged), and the person is told to
   try again. Same for cash and machine sales.
6. **Check against SumUp** (Overview): open SumUp's transaction export (CSV); every SumUp transaction code in it is compared with ours.
   It lists SumUp takings we have not recorded, payments we have recorded as failed/void/pending that SumUp took, and paid card
   payments of ours that the file does not show. Read in the browser and sent once; nothing from the file is kept. API `sumup_reconcile`.

**Known limits.** Refunds and chargebacks made inside SumUp are not seen by us (refunds are recorded by hand; the SumUp check shows a
payment that SumUp no longer lists). A late payment is only noticed when someone opens a screen that re-checks pending links, or by
the SumUp check; a scheduled sweep was not added because every run costs Netlify credits.
Tests: `test/gateway/books.test.js` and the browser script (`ui-check.js`).

## 59. Registrations 2: the must-haves from the four Jotforms — 2026-11-06 (on dev; preview only)

Built from `docs/registrations-fit-review-v1.md` (gaps 1–7 and the editor). Additive: forms already live behave exactly as before.

1. **Choose several (tick boxes)**, with an optional "up to N". Answers are stored as a list; the CSV joins them with "; ".
2. **Headings and notes** between questions: text to read, no answer, not a CSV column.
3. **"Other, please type"** on a dropdown or tick-box question. What the person typed is stored as "Other: …".
4. **Show a question only for some answers** (any-of / none-of, on a dropdown, tick-box or Yes/No question that comes earlier). A hidden
   question is never required and nothing typed into it is stored, on the page *and* on the server; a question that depends on a hidden
   question is hidden too.
5. **Several places in one registration**: the form can ask "How many places?" (2–10 at most). Places, the waiting list and the
   limit all count places, not registrations (database: `registrations.party_size`, `registration_used()`, `register_claim` v2 with a
   "only N left" refusal). A form without the question takes one place, as before.
6. **Counts and a printable list** (`registration_table`): for each choice question, people and places per answer; the list excludes
   cancelled and declined; private (🔒) answers are left out unless ticked, so a printed list does not carry children's details.
7. **Edit the questions** (`set_registration_form`, new screen under Form settings). Before anyone registers anything can change.
   Afterwards only safe changes: reword, add choices, add notes/headings/optional questions, change the introduction. Removing,
   re-ordering or re-typing an answered question, taking a choice away, or changing agreements, payment, the places question,
   approval or the contact rule is refused in plain words. Questions keep their ids, so earlier answers always match.

Security and privacy unchanged: the new action is SuperAdmin / Finance / Priest only, after the confidentiality statement, and
organisation-scoped (tested). The migration also removed the public roles' right to run the two ticket-claiming functions.
Baseline re-verified against the live database (sections 1–7 identical).
Tests: `test/gateway/registrations.test.js` (29), `test/gateway/ui-registrations.js` (browser).
Not yet: payment with suggested amounts / "Other" amount (next), the four forms rebuilt as templates, a "new" count on the tab, and a
per-form viewer for volunteers.

### 59b. Paying on the form: fixed price, suggested amounts + Other, or a range — 2026-11-06 (on dev; preview only)

A registration form can take payment in one of three ways, all collected on the form itself by card (SumUp hosted checkout), so no one
in the office has to arrange or chase anything: **a fixed price** (optionally multiplied by the number of places chosen), **suggested
amounts** (two to six, tapped like buttons) **with an optional "Other"** the person types within limits you set, or **an amount they
choose** between a minimum and a maximum (the original way, unchanged and stored exactly as before).
The server works out what is owed from the form's own setting; a price sent by the page is never trusted (a fixed price ignores it; a
suggested form accepts only a suggested amount, or an Other inside the limits). A total over £5,000 is refused before anything is created.
A person is registered once they have paid; if they do not finish, the place goes back by itself (unchanged). Refunds are still recorded
by hand as before. Once people have registered, the payment setting cannot be changed.
Tests: 9 more server tests (38 in `registrations.test.js`) and browser checks in `ui-registrations.js`.

## 60. Parish page: WhatsApp channel and "Today in the Church" — 2026-11-09 (on dev; preview only)

Two additions to the public page `/go/<address>`, both switched by the parish itself (Admin → Parish page) and both additive.
Migration `20261109000000_gateway_whatsapp_daily.sql` (two new columns on organizations: `gateway_whatsapp`, `gateway_daily`; applied to the
live database, baseline re-verified).

- **WhatsApp channel.** A WhatsApp icon (a round picture button, no words; the words are kept for screen readers and the tooltip) at the very top of the page, next to an envelope icon for the parish email (it replaced the old "Email us" chip). Owner rule (2026-11-09): permanent shortcuts are pictures, not words; only campaigns and daily content use text. The admin pastes the channel link; only a real
  `https://whatsapp.com/channel/<code>` address is accepted (anything else is refused with a plain explanation) and tracking parts are removed.
  Empty = no icon. The page draws it only for such an address.
- **Today in the Church.** A card under it, new every day with nothing to maintain: today's date, the name of the celebration (feast, memorial,
  solemnity, Sunday or the weekday) with its season and liturgical colour, and two picture buttons: an open book (opens the day's Mass readings on
  **Universalis** (as read at Mass in England and Wales, Westminster diocese). "About today" opens **Vatican News'** Saint of the Day for the date.
  The readings text is copyrighted, so it is linked, never copied.
- **Where the day's name comes from:** the open General Roman Calendar data at calapi.inadiutorium.cz (plain http, a community service),
  asked once per date and kept for 12 hours; a failure is remembered for 2 minutes. If it is down, the card still shows the two links, without
  the name; the page never fails because of it.
- **Known limit:** that data is the *General* Roman Calendar, not the England and Wales calendar, so a day that is special only in England and
  Wales (for example a national patron) shows the general day's name. The Universalis page the button opens shows the England and Wales one.
  A later improvement is an England and Wales overlay, checked against the bishops' calendar.
- The card is shown only for the date it was made for (the parish's own time zone), so a page saved on a phone never shows yesterday's feast.
- "Notification" here means the card on the page each day. A phone push notification ("remind me daily") was offered and not chosen.
Tests: `test/gateway/daily.test.js` (18 tests; the calendar is replaced by a stand-in, the network is off in tests).

## 61. The Repository (parish shop) online — 2026-11-09 (on dev; preview only)

Father sells devotional items from the parish repository using the SumUp item library. This puts the repository online on the parish page:
a parishioner chooses items, chooses which weekend Mass to collect at, and pays by card on our page; the office sees a list of orders; the
volunteer makes each order up under its reference and name and hands it out at the church door.

- **SumUp cannot send its item list to us** (checked 2026-11-09: SumUp's developer API has no items, catalogue or inventory section; its payment
  notification is only about payments, which we already use). SumUp's help centre does describe a CSV export (Catalog → Items → Export). So the items
  are brought across once from that file, then kept here; doing it again refreshes names and prices and keeps stock counts and on/off.
  The importer finds the name, price, category, code, description and variation columns by their headings, shows what it found, and saves only when told.
  (The real SumUp export has not been seen yet: the headings it recognises are the likely ones; anything else gets a plain message listing the columns found.)
- **Public:** `/shop/<address>` (the page address is the parish page's own). Items by category with a stepper; "Sold out" at zero, "Only n left" at 5 or fewer;
  collection choice; name and a mobile or email; one big "Pay by card £x" bar. The price is always worked out on the server from the item list.
  After paying, SumUp returns the buyer to `/shop.html?order=<id>`: the reference (REP-001…), where to collect, and the items; it updates itself while waiting.
  A shopping-bag picture button on the parish page opens it (only while the repository is open). Up to £500 and 20 of an item per order.
- **Collection:** the parish sets its Mass times (Saturday evening, Sunday Masses) and the weekly order cut-off (default Wednesday midnight, in the parish's own
  time zone). An order made before the cut-off is for the coming weekend, after it for the following one; the next two weekends are offered.
- **Stock:** optional per item. Taking an order takes the stock in one locked step (two people cannot both take the last one); a payment that does not
  complete cancels the order and puts the stock back (the existing 30-minute sweep and SumUp's notification do this); a payment that arrives after
  that takes the stock back if it is still there, otherwise the payment is put in Needs Attention with a plain note.
- **Money:** exactly the existing card payment. Each order's payment is a normal row in `payments` (refunds, the SumUp check, the books check, Needs
  Attention all work). Each collection weekend has one hidden campaign (`form_def.shop`) to hold those payments; it is never listed as a campaign, a form
  or a parish-page choice. Its "keep until" is a month after the weekend, so the nightly retention job clears names and contacts as for any campaign.
  Names and contacts are kept on the payment only, never on the order tables.
- **Office:** Admin → Repository (Superadmin, Admin, Finance, Priest). *Orders* by weekend and Mass: reference, name, items, paid or not; tick Prepared and
  Collected (and undo); cancel with a reason and, if refunded in SumUp, record the refund on the payment; print the list for the volunteer (all the items to
  get out, then each Mass with tick boxes). *Items*: import, add, change, remove, switch on/off, stock. *Mass times & cut-off*, welcome line, open/closed.
- **Database:** migration `20261109010000_repository_shop.sql` (five tables, three functions, explicit grants; applied to the live database and the
  functions tested there inside a rolled-back transaction). Appended to the baseline as section 9.
- Tests: `test/gateway/shop.test.js` (42 server tests), `test/gateway/ui-shop.js` (browser checks of the shop, the order page and the office screens).
- **Not built (by decision or for later):** item photos; a separate login for the repository volunteer (the office prints the list instead); a phone alert
  to the volunteer; refunds sent to SumUp from our screen (recorded only, as for tickets); holiday weekends closed in advance.

### 61b. Repository: the real SumUp export, the weekly sync, small pictures, what shows first, search — 2026-11-09

Built after reading the real export (`Downloads/2026-11-09_..._items-export_*.csv`, 250 lines): 214 repository items ("R-" categories, 10 of them), 29 lines
for other campaigns (BBQ, Tambola, Food Fair…) which are not brought across, 208 distinct pictures, 22 items at zero stock, 2 lines with no price (Donation, Sale).
- **Reading the file:** an item with options is a parent line (no price) followed by one line per option; each option becomes its own item, "Name (Option)", with its own
  stock and price. SumUp's permanent ids (variant id, item id) and the barcode are kept, so next week's file updates the same item. Names are tidied (stray tabs), "R-" is
  dropped from categories, a minus stock becomes 0, items SumUp does not track have no count. (`netlify/functions/api.js`: `shopReadSumup`.)
- **Weekly sync (the "Weekly stock update from SumUp" card):** export from SumUp, open the file, check it (a preview: what is new, stock and price changes, what is no longer in
  SumUp), press Update. SumUp is the truth for name, price and stock; what the office decided here (on/off, "our pick") stays. Stock = SumUp's count minus what is promised in orders not
  yet made up (awaiting payment or paid; made-up and collected orders have already left the shelf). Items no longer in SumUp are taken off sale, never deleted (a tick lets the office keep
  them on). Items made by hand are never switched off by a sync, and a hand-made item with the same name or barcode is adopted, not copied. The header says when the stock was last updated and warns
  after 7 days. (There is no API, so this is a weekly file, by design; it could be a 2-minute job on Tuesday or Wednesday.)
- **Pictures:** SumUp's are about 650 KB each and cannot be resized by SumUp. The office's browser makes a small copy of each distinct picture (240 px, WebP, a few KB; JPEG if the browser
  cannot make WebP) and sends it to the server, which checks and stores it in the public `repository` storage bucket under a content-based name (kept a year by browsers). The shop loads
  only those, lazily, at fixed sizes (no jumping), and shows a plain icon if one is missing. It carries on where it stopped if the page is closed; a changed picture in SumUp is redone
  on the next sync. No outside image service is used (no per-image cost).
- **What shows first:** shelves you swipe along, then every category (season first). "Our picks" (the office stars items), "In season" (Christmas from mid-October to 6 January, Easter
  mid-Feb to April, First Communion March to mid-July, Confirmation March to June: guesses at the usual parish year, easy to change in `SHOP_SEASONS`), "Popular right now" (units sold in
  paid orders over 120 days; appears once there are sales), "New in" (arrived in a later sync, for two weeks; the first import is not "new"). Sold-out items go last in their category and never on a
  shelf. Nothing is hidden: every item is in its category and in search.
- **Search:** instant, in the phone, over name, category and description. Handles plurals, a short list of synonyms (beads/rosary, necklace/pendant…), small typos ("rosry"), several words that must
  all match, and "did you mean". Category chips filter. Each category shows its first 8 with "Show all".
- **Speed:** the shop window for the real file is about 38 KB (about 10 KB compressed), cached for 30 seconds; pictures are not part of it (each is fetched only as it comes into view).
- Migration `20261109020000_repository_sync_images.sql` (applied to the live database; additive).
- Tests: `test/gateway/shop-sync.test.js` (27), `test/gateway/fixtures/sumup-items-export-sample.csv` (a trimmed real export), and the browser checks in `ui-shop.js`.
- **Not done:** a seed of "popular" from SumUp's own sales report (not in the item export; an Items-sold report could be loaded later); item photos beyond the first; grouping options of one item
  under a single card (each option is its own item for now).

## 62. Listings: the parish classifieds — 2026-11-10 (on dev; preview only)

An exchange of goods and services between parishioners (furniture, bulk food, cakes, free clothes, plumbing, electrical, gardening…), as an engagement and a small
income for the parish. Decisions (Justin): the page is open to anyone with the link (not advertised, kept out of search engines: no access code), and the office approves
every listing before it appears.
- **Public page `/listings/<address>`:** a permanent "Between parishioners" notice at the top of every screen (and in the form and in each listing's sheet): the church does
  not check, recommend or guarantee any listing, takes no payment from and has no part in any deal, and is not responsible for the goods or services; check things yourself with the
  person who listed them. Search (plurals, synonyms like plumbing/plumber, typos, "did you mean"), group chips (For sale / Free to a good home / Service offered, and six categories),
  shelves (picked by the office, just added, most viewed, most asked about), and the full list. A listing opens in a sheet with its pictures and description.
- **Email only, never shown.** The lister gives an email (no mobile number is accepted, and phone numbers, email addresses and web links are refused in the title, description,
  price and name, with a plain message). A visitor presses "Copy email address" (or "Write an email"); only then does the server hand the address over, to one visitor at a time (40 an hour),
  and the press is counted. The address is in no page data. "Copy" works in the same press on phones; if a phone refuses, the address is shown in a box to copy by hand.
- **Making a listing:** kind (for sale, free, service), group, title, description, optional price, up to 4 pictures, 1 week / 2 weeks / 3 weeks / 1 month, email (+ optional first name),
  a tick that they understand the church does not check or guarantee listings (the version and time are stored). Pictures are made small in the phone before anything is sent (a thumbnail of about
  8 KB and a viewing size of about 50 KB, from a photo of several MB). The days start when the office approves.
- **The suggested fee:** worked out by the server from the length and the number of pictures (default £3 for a week, £1.50 for each extra week, £0.50 for each picture, in half pounds), shown as two
  amounts ("Suggested" and "With thanks", about 50% more) plus "Other", where **£0 is allowed**. The office sets the three numbers (Admin → Listings → Settings). What is paid never affects where a
  listing appears. A fee is an ordinary SumUp card payment (a row in `payments`; refunds, the SumUp check and Needs Attention all work), held in one hidden campaign per month that is never listed
  anywhere; its names and contacts are cleared by the normal retention job.
- **The office (Admin → Listings; Superadmin, Admin, Finance, Priest):** *Waiting* (read each one with its pictures and the lister's email; Approve, or "Not suitable" with a reason the lister sees, and a
  paid fee can be noted as refunded: refunds themselves are made in SumUp, and only Admin, Superadmin and Finance may record one); *Live* (views, "asked for the email", reports with their reasons, ★ Pick, take down
  with a reason); *Ended*; *Settings* (open/closed, welcome line, the three numbers, and a table of what a lister is shown).
- **The lister's own page** (a private link, shown after they send it): where it stands (waiting for payment, waiting for approval, live until a date, not accepted with the reason, ended), how many have looked and
  asked for the email, and "Take it down". There is no account and nothing is emailed (Campaigns sends no email), so they are told to keep the link.
- **What shows first:** a score from how new it is (strongest in the first 3 days), the office's picks, and views and email requests per day it has been up (so a new listing is not buried by an old one); counted
  once per visitor per day (the visitor is a scrambled value, never an IP). Not influenced by payment.
- **Ending and privacy:** a listing ends by itself when its days are up. Two weeks after it ends (or is refused, withdrawn or taken down) its email address, name, text and pictures are cleared and the files
  removed; only the title and the counts stay for the office's history. Views and contacts markers older than 90 days are deleted. Limits: 3 open listings per email, 8 new listings a day per connection,
  a hidden spam-trap field.
- Migration `20261110000000_listings.sql` (applied to the live database; additive; the counting function tested there in a rolled-back transaction). Baseline section 11.
- Tests: `test/gateway/listings.test.js` (36) and the browser checks in `test/gateway/ui-listings.js`.
- **Not built:** email verification (nothing is emailed), an access code (declined), the lister editing a listing after sending it (they take it down and list again), saving a half-made form, a swap/wanted kind,
  a listing renewal button, and the Priest/Admin getting an alert when something waits (the tab shows a count and a banner).

### 62b. Listings: the email typed twice, and an invitation to list — 2026-11-10
- **Email twice:** the form asks for the email address and then "Type your email address again", showing at once whether the two match ("✓ They match" / "These two do not match yet"). The server checks again and
  refuses a missing or different second copy (capitals and spaces do not matter; the address is stored once, in lower case), so a slip can never send a lister's messages to a stranger.
- **Invitation:** because Listings is new and only as good as what is on it, the first time someone opens the page (and again after 3 days on that device) a friendly sheet appears: a catchy line that changes by day
  ("One person's spare is another's blessing." / "Skilled with a spade, a spanner or a sponge cake?" / "Got something to give away? Someone nearby is hoping for it."), or "Be among the first on our parish
  noticeboard." while there are fewer than 4 listings; how many are listed already; "The more of us list, the better this gets for everyone"; that it takes about two minutes, that £0 is a perfectly good price and that
  the office checks every listing. Buttons: "Add a listing" (straight to the form) and "Just looking" (remembered on that phone). It never appears over the form.

## 63. Cash Recon shows exactly what a seller is holding — 2026-11-10 (on dev; preview only)

Before this, the Cash Recon tab asked the Admin to pick a campaign and a seller and type an amount, with no way to see what that seller should hand over. Now:
- **Who holds what:** the tab opens on every seller with their unreconciled cash (total, number of sales, number of campaigns), biggest first; a seller with nothing says so, and a deactivated
  seller who still holds cash is not lost. Money is summed in pence, so there is no rounding drift.
- **A seller's detail:** a big "Mary should hand over £25.50", per campaign (the one with the oldest sale first), and every sale oldest first with what it was for (tickets), the time and a **running total**,
  so a part-payment can be seen to cover the first few sales. Only cash still pending counts: not already reconciled, voided, card, online, binned campaigns or another parish.
- **Live check as the Admin types the counted cash:** "Exactly right" (all sales reconciled), "£X short" (what it would cover, what stays pending and what the next sale needs), or "£X more" (a surplus). A
  mismatch needs a tick, "I have checked this difference with Mary", before the button (labelled "Reconcile £14.00 anyway") turns on.
- **Safe against a moving figure:** the screen sends the total it showed. If it has changed by the time the button is pressed (another sale, a void) the server refuses (409) and says what it is now, and the
  screen refreshes. The amount handed over must be a real amount above £0. A seller's recent reconciliations (when, which campaign, how much, by whom, surplus or shortfall) are listed to avoid counting the same cash twice.
- Server: `cash_pending` (new), `cash_recon` (checks the amount and the expected figure). Admin, Superadmin and Finance only, own parish only. Tests: `test/gateway/cash.test.js` (12) and `test/gateway/ui-cash.js`.

## 64. Light a Candle and the Thursday email — 2026-11-11 (on dev; preview only)

Parishioners can ask for a candle to be lit for them at one of the church's candle stands (by default the Altar of Our Lady and the Altar of St Anthony of Padua), on a chosen day, and give an offering by card on the page. A reminder email goes to the parish office every Thursday.

**The public page** (`/candles/<parish>`, reached by a picture-only candle button on the parish page, shown only while Light a Candle is open):
- Five short steps: where (the candle stand), which day (the coming weeks, Monday to Sunday; the week closes on Wednesday midnight in the parish's own time, so the Thursday list is complete), how many candles (1 to 10), the offering for each candle (£1.50, £2, £3, £5 or Other, between £1.50 and £5.00), and the person's details (name, and a mobile number or an email; an optional "who is it for").
- The pay bar always shows the total (candles × offering). Mistakes are explained in words before anything is sent. Payment is the normal SumUp hosted card page; the person comes back to their own request page (`/candles.html?request=...`), which shows the reference (CAN-001, CAN-002 ...), the stand, the day, the candles and the offering, has a button to copy the reference, and updates itself until the payment is confirmed.
- The "who is it for" note is stored on the request only, is seen only in the Admin screen, is never put in any email, and is cleared a month after the day. Name and contact stay on the payment and follow the normal retention rules.

**The Admin "Candles" tab** (Superadmin, Admin, Finance, Priest):
- *Requests*: pick the week (last, this, next, the week after); paid requests are grouped by day then by candle stand, with name, candles, offering and contact; "✓ Lit" ticks a request (and can be undone); "Cancel…" needs a reason and can record that a refund was made in SumUp (the books agree through the normal refund record). Unpaid and cancelled requests are listed apart under "Not on the list". "Print the list for the volunteer" gives day, stand, name, candles and a tick box; "who it is for" is left off the print unless the office ticks it.
- *Settings*: open/closed switch (needs the parish page address and at least one active stand), the candle stands (up to four; rename, hide, add, remove), the closing day and time, a welcome line.
- *Thursday email*: on/off, who it goes to (empty means the parish contact address), "Send it now", "See what it would say", and how the last attempt went. If email sending is not set up, the screen says so and lists the steps.

**The Thursday email** covers next week's candle requests (by day and stand: names and counts) and the weekend's paid Repository orders (by collection Mass: reference, name, items, and a total of everything to get out). No phone numbers, no email addresses and no intentions are ever in it. It is a reminder: the full lists are in the Admin screen.
- Sent from a parish Gmail account through an app password: environment variables `MAIL_USER` and `MAIL_APP_PASSWORD` (and optionally `MAIL_FROM_NAME`) set once in Netlify. The password is never stored in the database or shown on screen.
- A scheduled function (`thursday-digest`) runs at 07:00, 08:00 and 09:00 UTC on Thursdays; it sends only when the parish's local time is Thursday 08:00 or later, only if the email is switched on, and only once per week (a failed attempt is tried again an hour later). Scheduled functions run only on the published site, not on a preview; "Send it now" works on a preview once the two variables exist.

**Server:** public `public_candles`, `public_candle_request`, `public_candle_status`; office `candles_get`, `candles_week`, `candles_mark`, `candles_cancel`, `candles_set_settings`, `digest_set`, `digest_send_now`, `digest_preview`. Each request makes one pending payment in a hidden per-month campaign (so it stays out of ticket lists and the books check), is held as "awaiting payment" until SumUp confirms, and is cancelled if the payment fails. Safeguards: an invisible trap field, the usual purchase rate limits, a repeat press of Pay returns the same request (no double charge), and every office action is limited to the person's own parish. Migration `20261111000000_candles_digest.sql` (additive: four tables, one function, explicit grants, row security on). Tests: `test/gateway/candles.test.js` (30) and the browser run `test/gateway/ui-candles.js`.

## 65. Functional elegance: a cleaner admin and a lighter parish page — 2026-11-11 (on dev; preview only)

**Parish page:** the "Today in the Church" card is gone from the page. A bell picture (the first shortcut) opens a small panel for today, with two links: "Readings for the day" (Universalis, England & Wales) and "Today in the Church" (the day's feast with its rank and season, linking to Vatican News). The shortcuts now sit in one evenly spaced row (up to six: bell, candle, shop, listings, WhatsApp, email), so the services come straight after them. Mass now has a chalice picture, so it no longer looks like the candle. The bell only appears for the day it was made for, and only when the daily readings are switched on.

**Admin navigation:** thirteen wrapping tabs became four sections, each with a short row of tabs, in the order people use them: **Campaigns** (Campaigns, Registrations, Overview, Sales), **Money** (Cash Recon, Needs Attention), **Parish page** (Page, Repository, Listings, Candles), **Manage** (Users, Recycle Bin, Data & privacy). A role only sees what it is allowed (Admin has no Manage; a Priest sees Registrations and Parish page); a section with one tab is named after that tab and has no second row. Going back to a section returns to the tab last used in it.

**One header for every parish-page service:** Repository, Listings and Candles share a compact header: name, an Open/Closed switch, one line about it, Copy link and View the page, and an (i) button that unfolds the long explanation. Their screens (Orders/Items/Mass times, Waiting/Live/Ended/Settings, Requests/Settings/Thursday email) are a single-row segmented control. **Campaigns tab:** the campaigns list and "+ New Campaign" come first; Church details, SumUp connection and Add a series are folded away below.

Tests: `test/gateway/ui-admin-nav.js` (new: every role, 390 and 360 px, one-row tabs, 44 px targets), plus the updated `ui-check.js` bell checks.

## 66. Hearts on Listings and the Repository — 2026-11-12 (on dev; preview only)

**Why:** a way for visitors to say what they like, which also gives the ordering a small, honest signal. Positive-only (a heart, not stars or reviews): nothing public can embarrass a parishioner, nothing needs moderating, and a handful of votes cannot mislead.

**What visitors see:** every Repository item has a small heart beside its price; in Listings the heart is on the listing's detail sheet ("Heart this" / "Hearted · 3") and each card shows the count. One tap hearts, another tap takes it back, and a message says so. This phone remembers what it has hearted. No sign-in.

**Counting:** one heart per visitor per thing, using the same scrambled visitor marker as view counts (never a readable address). People on one wifi share a heart; that is the price of needing no sign-in. A flood from one connection is stopped (120 an hour). The who-hearted-what records are cleared after 180 days; the count stays.

**Ordering:** hearts are a capped nudge (at most 4 points). An office "Pick" is worth 6, being brand new 5, and for the Repository a real sale counts for more than hearts. A fee never buys position. A "Loved by the parish" shelf (Listings) and "Parish favourites" shelf (Repository) appear once something has 3 hearts and there are at least two such things.

**Office:** the heart count shows on each Listings row and as a chip on each Repository item.

**Server:** public `public_heart` (kind `listing` or `item`, `on` true/false); migration `20261112000000_hearts.sql` (additive: a `hearts` count on `listings` and `repository_items`, one table, one function, explicit grants, row security on). Tests: `test/gateway/hearts.test.js` (15) plus heart checks in `ui-shop.js` and `ui-listings.js`.

## 67. The Priest can do everything a SuperAdmin can — 2026-11-12 (on dev; preview only)

**Why:** Justin's instruction ("Priests should be able to create everything that the SuperAdmin can do"). Until now a Priest could only make registration forms and saw only Registrations and Parish page; ticketed events (raffles) were SuperAdmin-only.

**What changed:** wherever the server allows a SuperAdmin, it now allows a Priest too (one rule in `requireRole`, so nothing is missed), and the Priest sees all four sections: Campaigns (+ New Campaign, Registrations, Overview, Sales), Money (Cash Recon, Needs Attention), Parish page, Manage (Users, Recycle Bin, Data & privacy). That includes ticketed events, refunds, church settings and managing people. A Priest still never sells (no Sell screen), and still has to accept the confidentiality statement before seeing private records, as before. A Priest stays inside their own parish.

**The one safeguard:** only a SuperAdmin can create, disable or reset the password of a **SuperAdmin** account, so the church's owner login cannot be taken over or locked out through a Priest login. (Easy to lift if wanted.) The Users screen hides those buttons and the "SuperAdmin" role choice from a Priest.

**Tests:** `test/gateway/priest.test.js` (new, 6), four older tests that expected the old limits updated (refunds, page address), and `ui-admin-nav.js` now checks the Priest sees what a SuperAdmin sees.

## 68. Ticket events no longer talk about lucky numbers — 2026-11-14 (on dev; preview only)

The "ticket numbers" step of the new-campaign wizard told every online ticket buyer they could pick a "lucky number". That is a raffle idea. For a **Ticket event** it now says the numbers only set how many tickets can be sold, and that each buyer is simply given the next ticket available (which is what the public page already did). Raffles keep the lucky-number wording. Check added to `ui-admin-nav.js`.

## 69. An optional tagline under a campaign's name — 2026-11-14 (on dev; preview only)

**Why:** an event such as the Christmas Dinner benefits from a short line under its name on the public page, e.g. "Buffet Dinner & Family Entertainment".

**What:** an optional **Tagline** (not required, 50 characters at most, one line, no line breaks) for raffles and ticket events. The office sets it in the new-campaign wizard (name step, with a live character count) and can add, change or clear it later in the campaign's settings ("Tagline" card, saved on its own so it never disturbs the Details). On the public page it sits under the headline in a smaller font (14px against 24px), on one line; the closed and fully-booked pages show it too. Registration forms don't have one.

**Server:** `campaigns.tagline` (migration `20261114000000_campaign_tagline.sql`, additive, already applied); `create_campaign` and `set_campaign_details` take `tagline` (blank clears it; leaving it out leaves it alone); `public_campaign_info` returns it. `set_campaign_details` no longer wipes the details when only a tagline is sent.

**Tests:** `test/gateway/tagline.test.js` (6) and the browser run `test/gateway/ui-tagline.js` (public page at 390, 360 and 320 px; the wizard field).

## 70. A campaign can no longer be made twice — 2026-11-15 (on dev; preview only)

**What happened:** on 15 November two identical "Sunday Cafe Fundraiser" events appeared, created 0.37 seconds apart by the same person: a double tap on the wizard's Create button. Nothing stopped the second tap, and the server made a second campaign with its own 100 tickets.

**Three layers of protection now:**
1. **The button:** while a campaign is being created the Create buttons are switched off and say "Creating…", so a second tap does nothing.
2. **The server:** each wizard sitting carries a reference (`campaigns.client_ref`, unique per parish; migration `20261115000000_campaign_client_ref.sql`). If the same reference arrives again, even at the same instant, the server hands back the campaign it already made, so a double tap, a retry on a weak signal, or pressing both "Save as draft" and "Open it now" cannot make two.
3. **The name:** a church cannot have two live campaigns with the same name (ignoring capitals and extra spaces) in the same family (a raffle or ticket event; a registration form is its own family). The reason is given in plain words. A campaign in the Recycle Bin does not count.

**Tests:** `test/gateway/campaign-duplicates.test.js` (11, including two requests at the same instant) and two browser checks in `ui-tagline.js` (two quick taps make one; a reused name is refused and the button returns).

## 71. Tidier lists, deleting a draft, and a Parish page editor that shows only what is live — 2026-11-15 (on dev; preview only)

**Lists with filter chips.** The Campaigns list and the Registrations list now show only what is **Active** by default (open today: not a draft, switched on, between its dates). A row of chips along the top brings up the rest, each with a count: **Upcoming** (not open yet), **Draft**, **Ended or inactive**, and **All**. A chip with nothing behind it is not shown (Active and All always are), and a chip that empties falls back to Active. A new draft takes you straight to the Draft chip so you see it; opening it moves you to Active. Deactivating a campaign says where to find it ("Ended or inactive").

**Deleting a draft.** A draft (started, never opened) can be deleted for good: a **Delete** button on its row in both lists, and "Delete this draft" in its settings. It asks first in plain words. Server `delete_draft_campaign`: only while it is a draft, and only if nothing has ever happened on it (no payment, sale, registration or waiting-list entry); it removes the campaign with its prices, series and tickets. Anything that has been opened is moved to the Recycle Bin as before, never deleted. SuperAdmin and Priest (Finance only for a registration form they made); the Repository, Listings and Candles hidden campaigns are refused.

**The Parish page editor.** The public parish page already showed only campaigns that are open on today's date (not a draft, not paused, not ended), and this was checked against the live site. What cluttered was the office's "What's on the page" editor, which listed everything. It now lists only what is open or opening soon; one button, "Show ended, paused and draft (N)", brings the rest back. Re-ordering still works with some hidden (the hidden ones keep their places).

**Tests:** `test/gateway/draft-delete.test.js` (7) and the browser run `test/gateway/ui-lists.js` (17: chips and counts, each filter, no sideways scroll at 390 px, delete with a confirm and a cancel, the Registrations list, the Parish page editor, and the public page).

## 72. "Follow us on WhatsApp" as words, not a picture — 2026-11-15 (on dev; preview only)

The WhatsApp picture in the parish page's icon row was not clear to visitors. It is replaced by a plain, underlined line under the icon row, **"Follow us on WhatsApp"** (with the small WhatsApp mark beside it), which opens the channel in a new tab. It is 44 px tall, wraps on very narrow screens, and tells screen readers it opens a new tab. It still only appears when a WhatsApp channel address is set (Admin, Parish page), and only a real WhatsApp channel address is ever linked. The icon row is now: notifications bell, candle, listings, repository, email.

Tests: `ui-check.js` updated (the line, its place under the icons, underlined, 44 px, new tab; absent when no channel is set). Also fixed: the `ui-candles.js` Thursday-email check depended on the day of the week it was run (from Thursday to Sunday the first bookable week is the one after the week "Send it now" mails); it now passes on any day.

## 73. Three quick-pick bundles stay three — 2026-11-16 (on dev; preview only)

On the public buy page the quick-pick buttons were the campaign's starting quantity and its doubles (5 gives 5, 10, 20). A starting quantity of 10 gave 10, 20, 40, and 40 is over the 20-tickets-in-one-purchase limit, so it vanished and only two buttons were left. When doubling runs out of room the three buttons are now spread evenly from the starting number up to 20: **10 gives 10, 15, 20**; 12 gives 12, 16, 20; 7 gives 7, 14, 20. Unchanged: 5 gives 5, 10, 20; 4 gives 4, 8, 16; no starting quantity gives 1, 5, 10, 20. (Only a start of 19 or more can leave fewer than three buttons, as there is no room above it.) The Starting quantity help text in the campaign settings explains the rule. Tests: five checks in `ui-tagline.js`.

## 74. Up to 50 tickets in one online purchase — 2026-11-16 (on dev; preview only)

The limit on tickets in one public online purchase was 20: a safety guard (the code said "not a business rule") against one automated request grabbing a whole series of numbers. Justin asked why it was there, and it overlaps with the other safeguards (at most 200 unpaid tickets held per connection, 60 purchases an hour, 5 open payments per phone number or email), so it is now **50**. Buy page: the stepper, the typed box and the bundle buttons go up to 50; the server refuses 51 with "You can buy at most 50 tickets in one purchase". The three quick-pick bundles double (5 gives 5, 10, 20; 10 gives 10, 20, 40) and, only if doubling would pass 50, spread evenly up to 50 (15 gives 15, 33, 50). The Repository's separate limit (20 of one item) is unchanged. Tests: `test/gateway/purchase-limit.test.js` (3, including the 200-unpaid safeguard) and the bundle checks in `ui-tagline.js`.

## 75. Registrations for Admin; no report downloads for Finance; the Volunteer — 2026-11-16 (on dev; preview only)

**Admin and Registrations.** Registration forms and their responses were for SuperAdmin, Finance and Priest only ("never Admin"). Justin opened them to Admin: an Admin now sees the Registrations tab, can create forms, and reads responses after accepting the confidentiality statement, exactly as Finance does (and manages only the forms they made themselves).

**Finance and report downloads.** Downloading a campaign's sales report is now SuperAdmin and Priest only. Finance no longer can (the buttons were already hidden from Finance in the screens; the server now refuses it as well).

**The Volunteer** (a new kind of user). Helps with the parish page, Repository orders, Listings approval and Light a Candle. Decided with Justin:
- **Can:** see the ongoing campaigns (look only: no drafts, no registration forms, nothing switched off); edit the parish page content; see Repository orders and mark them prepared or collected; see Listings and approve or decline waiting ones; see the week's candle requests and tick each as lit.
- **Cannot:** create, change, bin or delete campaigns or forms; any money screen (Overview, Sales, Cash, Needs attention), refunds, voiding, payment settings; Repository items, import, settings or cancelling an order; Listings settings, take-down, picks or refunds; candle settings, cancelling or the Thursday email; the parish page address and on/off switch; Users, Recycle Bin, Privacy, Registrations. In the Repository orders list they are not shown refunds, SumUp codes or the week's total taken. The on/off switches and settings screens are not shown to them.
- **Also sells tickets:** a tickbox on a Volunteer (when the SuperAdmin or Priest adds them, or later in the Users list) gives them the Seller selling screen as well, with the same rules as a Seller (only their own sales; the 18+ and own-phone terms must be accepted first). It takes effect on their very next tap. One login, one role; no new money rights.
- Only a SuperAdmin or Priest can add a Volunteer or tick the box.

Not built: "assigning a candle to someone". Light a Candle only has "lit / not lit yet" per request; a named person per request would be a small addition if wanted.

Migration `20261116000000_volunteer_role` (applied live): the allowed-roles list gains `volunteer`; `users.also_sells boolean not null default false`. Additive only.

Tests: `volunteer.test.js` (19: what they can do, what is refused with 403, listing refund cannot ride along, the tickbox and its effect at once, consent for a seller-volunteer), `report-export.test.js`, `registrations.test.js` updated (Admin allowed, Seller refused), `ui-admin-nav.js` updated (Admin has Registrations) and extended with Volunteer checks (sections, no switches or settings, add-user form, tickbox). Server tests 379 pass.

## 76. Refund cap, online-only campaigns, and how long details are kept — 2026-11-18

- **Refunds** can never exceed what was paid, and only money actually received can be refunded (the app refuses it; a database trigger `payments_refund_cap` refuses it too, and stops the sale amount being lowered below a refund). Migration `20261116010000_refund_cap`.
- **Online-only campaigns** are never sold in person: removed from every Sell screen (Seller, Admin, SuperAdmin) and `record_sale` refuses them.
- **Removal of names and contact details** is now chosen per campaign: **30 to 90 days after "keep the details until"**, **30 suggested** for new campaigns (enough to reconcile the accounts). Replaces the fixed 90 days of §45. Every campaign that existed before stays on **90**, because that is what its buyers were told. The Repository, Listings and Candles internal campaigns also stay on 90 (the column default).
  - A "days later" box sits under "Keep the details until" in the new-campaign wizard (all kinds), in the campaign's Dates settings, and in a registration form's Dates. A live note shows the exact removal day. Anything outside 30 to 90, or not a whole number, is refused in plain words (screen and server).
  - The public buy page's Privacy sheet says the campaign's own number of days.
  - The nightly job (`retention-daily`, 03:30) and the "still waiting to be removed" count use each campaign's own number. Moving "keep until" so the removal day has already passed still asks for confirmation, using that campaign's days.
  - Migration `20261118000000_retention_days` (applied live): `campaigns.retention_days integer not null default 90 check (30..90)`; `retention_run` and `retention_pending` replaced (same names and results; `p_days` kept but ignored).
  - Tests: `retention-days.test.js` (7), browser check `ui-retention.js`.

## 77. Make a Donation; parish page banner and WhatsApp line — 2026-11-19 (on dev; preview only)

**Make a Donation.** A new page `/donate/<address>` where a parishioner gives any amount from £1.00 to £5,000.00 by card (SumUp). £10 is filled in and suggested; quick buttons for £10, £20, £50 and £100; any other amount can be typed. A name and an email or mobile number are both optional (nothing is needed to give). The page opens on a "Thank you" page with a reference (DON-001, DON-002…) once paid, and says plainly if it was not completed. Amounts outside the range, an empty amount and a bad contact are refused in words, and nothing is created.
- **On the parish page:** "Make a Donation / Give any amount, by card" is the first of the big buttons, with a heart picture, shown only while donations are open.
- **Admin:** Money → Donations (SuperAdmin, Admin, Finance, Priest; not Volunteers). The Open switch, a welcome line (optional), this month's total after refunds, and the latest 200 gifts with status, name and contact if given.
- **Money and privacy:** each gift is an ordinary card payment held in one hidden "Donations, <month>" campaign (so the books check, refunds and the nightly clearing of names and contacts all work as for everything else). The new `donations` table holds only reference, amount and status. The hidden month is never listed publicly. A second tap with the same reference gives once; a hidden spam-trap box and a per-connection limit guard the page.
- **Database (applied live 2026-11-19, nothing uses it until published):** migration `20261119000000_donations.sql`: `donation_settings`, `donations`, `donation_months`, `donation_next_ref()`.
- **Not built (decide later):** Gift Aid (needs name and home address and a declaration), emailed receipts, regular/monthly giving, a larger-gift limit setting.

**Parish page layout.** The email envelope moved up into the top banner (right of the parish name, 44 px, still copies the address). "Follow us on WhatsApp" is still words, but now sits with the parish details at the foot instead of taking a line under the shortcut row.

Tests: `test/gateway/donations.test.js` (12 server tests) and `test/gateway/ui-donate.js` (browser); `ui-check.js` and `ui-admin-nav.js` updated for the new layout and the Money tab row.

**Position is configurable (2026-11-19).** Money → Donations → Settings has "Where it goes on the parish page": at the top (default), or after any of the other big buttons (named, e.g. After "Book the Parish Hall"). Column `donation_settings.door_position` (migration `20261119010000_donation_door_position.sql`, applied live; default 1 so nothing moved). A position past the last button puts it at the end. Tests added to `donations.test.js` and `ui-donate.js`.

**Position moved to the Parish page tab (2026-11-19).** The position box was taken out of Money → Donations → Settings. Admin → Parish page now has a "Make a Donation button" card under the permanent links: the big buttons are listed in their order with the donation button highlighted and Up / Down buttons; each press saves at once and says so. It shows only to roles that can see Donations (not Volunteers). Same stored setting (`donation_settings.door_position`), so nothing moved. Wording of the WhatsApp and permanent-links boxes brought up to date.

## 78. Donation purpose; data notice wherever details are collected — 2026-11-20 (on dev; preview only)

**Donation purpose (optional).** The donation page asks "What is your gift for? (optional)". The office lists up to 8 suggested purposes (Money → Donations → Settings, e.g. Altar Flowers, Church Building Fund, St Vincent de Paul Society; none are set until the office adds them); they appear as tap-to-fill buttons, and the giver can write their own (100 characters, with a reminder not to put anyone's personal details). The purpose is kept with the donation (it is a fund name, not personal data, so it is not cleared by the nightly job), appears in SumUp's description, on the Thank-you page, on each gift in the office list, and "This month by purpose" totals gifts (after refunds; same words in any capitals count together; gifts with no purpose are shown as "No purpose given"). Migration `20261120000000_donation_purpose.sql` (applied live): `donation_settings.purposes`, `donations.purpose`.

**Data notice.** Every public page that asks for a name, mobile or email now says, just before the person goes on: "By continuing, you confirm you are happy to share the details you enter here with <church>, and you understand they are stored by the church", followed by a full-size link "How we use your details, and your rights: Privacy Notice" (the link set under Church details; the St Vincent's one is set). Waiting lists say "By joining, you confirm you are happy for <church> to keep your email for this waiting list…". Pages: ticket buying (and the confirm step and waiting list), registration forms (and waiting list), Repository orders, Listings (Add a listing), Light a Candle, Make a Donation. The in-person Sell screen shows sellers "Please tell the buyer: by giving their name and contact details they are happy to share them with <church>, and they understand they are stored by the church" with the link. If a church has no Privacy Notice link set, the sentence still shows and the link is simply left out.
- This is a notice (the person is told before going on), not a tick-box. Whether a tick-box (explicit consent) is needed rather than notice depends on the lawful basis the diocese relies on; that is for the diocese's data-protection lead to confirm.
- Not changed: the staff sign-in and user screens (not parishioners' details), "Find my ticket" (a lookup).
Tests: `donations.test.js` (2 new), and privacy-note checks added to `ui-donate.js`, `ui-candles.js`, `ui-shop.js`, `ui-listings.js`, `ui-registrations.js`, `ui-tagline.js` (ticket page). The test database now supplies the church's details to public pages like the real one.

## 79. Money statement (Money > Statement), 2026-11-27
- One screen for the books: every payment received and every refund recorded, across **all campaigns** (tickets, registrations, Repository, Listings, Light a Candle, Donations), for any dates. Open to Admin, Finance, SuperAdmin and Priest; not volunteers or sellers.
- **Dates:** quick buttons (Today, Yesterday, This week, Last week, This month, Last month, Last 30 days, This year, Last year) or own From and To (up to 13 months at a time). Days are the parish's own days (organisation time zone), weeks run Monday to Sunday.
- **What a line is:** *Money in* = a payment that has been received, dated when it was received. *Refund* = a refund the office recorded, dated when it was recorded. Cash still held by sellers is not money received until it is handed in and reconciled, so it is not on the statement. Unpaid, failed and voided sales are not on it.
- **Each line shows:** date and time, amount, campaign and what for, **booking reference** (ticket numbers such as A5-A7, registration R7, REP-/CAN-/DON- numbers, or the listing's title), **payment reference** (the SumUp transaction code, else the checkout reference, "Cash" for cash), payment method, who took the sale (or "Online"), who confirmed cash, and for a refund **who recorded it** plus the note and how much of the payment it was. No buyer names or contact details appear.
- **Filters:** by campaign, and Everything / Money in / Refunds. Totals (Money in, Refunds, Net) and the by-campaign breakdown follow the filters. **Download (CSV for Excel)** and **Print** both follow whatever is on screen; the CSV has refunds as negative amounts and totals at the foot.
- Database: `payments.paid_at` (migration `20261127000000_payment_paid_at.sql`, applied live), set by a trigger the first time a payment becomes paid, so a pay link made on Monday and paid on Friday is dated Friday. Existing paid payments were filled in from their best known date.
- Limits: a payment holds one refund record (recording again replaces the earlier one, as before), so the statement shows the latest refund recorded against each payment. Up to 5,000 lines per statement; the screen shows the first 400, the download has all.
- Screen note: the Money tabs are now Cash, Attention, Donations, Statement (the first two shortened from Cash Recon and Needs Attention so four tabs fit one row on a phone).
- Tests: `statement.test.js` (10), `ui-statement.js` (browser, 390px and 320px).
- **Search (added 2026-11-27):** a Search box above the lines finds any word on any line: the SumUp transaction code or checkout reference, a booking reference (DON012 finds DON-012), a ticket number, campaign, staff name, refund note, gift purpose, payment method, amount (with or without £) or date. Every word typed must be found. Totals, Download and Print follow the search. It searches the dates chosen; the **All dates** button searches everything ever recorded (shows the real first and last dates, up to the latest 5,000 lines), and when nothing is found on the chosen dates the screen offers "Search all dates". With a great many payments the booking references are read in bulk (ticket numbers then come from each payment's own record).

## 80. Parish page speed, round two (2026-11-27)
- The parish page's data is now remembered by the server for **30 seconds** (`GATEWAY_CACHE_SECONDS`, 0 switches it off), so most visitors skip the database. Anything changed through the app (an announcement, link order, a donation switch, a ticket sale, a registration...) empties the memory at once, so the office sees its own changes straight away. Another running copy of the server can be up to 30 seconds behind, so "places left" can be up to 30 seconds out of date on the parish page; the ticket and registration pages themselves are always exact.
- The wait on the outside "Today in the Church" calendar lookup was cut from 4 seconds to 2.
- Tests: `gateway-cache.test.js` (4). The test harness switches the memory off so other tests see what they just changed.

## 81. SumUp shows ticket numbers as a range — 2026-12-01 (on dev; preview only)
- The description SumUp keeps on each ticket payment ("Raffle — tickets ... · church") listed every number separated by commas, which was very long for a big purchase. A run of three or more numbers in a row is now one range: **O10001 - O10010**. Numbers not in a row stay separate (O10001, O10003, O10005 - O10008); one or two numbers are written as they are; more than six separate groups are cut short with the count. The words before the numbers ("— ticket(s)") and the church's name after them are unchanged, so the SumUp file check (Needs Attention > SumUp reconcile) still recognises these payments.
- Applies to every new ticket payment (online, pay link, resent link). Payments already made keep the description SumUp has; SumUp cannot be told to change an old one.
- Tests: `sumup-description.test.js` (4).

## 82. "Find your ticket" also finds online tickets sold in person — 2026-12-10 (on dev; preview only)
Reported: a buyer who paid a seller in cash typed their mobile into "Find your ticket" and was told there was no ticket. Only online (pay-by-link) purchases were searched.
- It now also finds **online** tickets a seller sold for **cash** or on the **card machine**, matched on the mobile or email the seller entered. Cash counts as soon as the sale is recorded, before the treasurer has counted it in.
- Printed tickets sold in person are not listed (the buyer is holding them). Cancelled sales are not listed. Same limits as before: this campaign only, rate-limited per visitor and per contact.
- Page wording changed to "the mobile number or email you gave when you bought".
- Tests: `find-tickets.test.js` (6).

## 83. The raffle prize draw — 2026-12-13 (on dev; preview only)
The parish wanted to run the draw online, in a way a cross-section of parishioners can see, rehearse and check for themselves.

**Who is in it:** tickets that have been paid for (money received). Uncounted cash, unfinished online payments and fully refunded sales are left out. One ticket can win once; a person with several tickets can win more than once.

**How it works**
1. *Lock the list* (SuperAdmin or Priest, from the raffle under Campaigns, "Prize draw"): ticket sales close, unpaid online purchases are closed at SumUp, the paid ticket numbers are frozen and fingerprinted (SHA-256).
2. *One press per prize*, smallest first: the press names a round of the drand public randomness beacon (quicknet) that will not exist for another 3 to 6 seconds.
3. *Winner* = SHA-256(fingerprint | number | prize number), without bias, among the tickets not yet drawn (`public/draw-core.js`, used by the server, the practice draw and the checker alike).
4. A result cannot be changed, repeated or removed (database triggers). The list can be unlocked only before the first prize, with a reason that the public history shows.

**Public page** `/draw/<parish>` (off until the office switches it on; also offered on the parish page): live draw, ticket checker, "Check the result yourself" (fetches the public numbers directly from drand), full list of ticket numbers, big-screen mode. Ticket numbers only, never names.
**Practice draw:** not open to the general public (a cropped picture of a practice "winner" could circulate as real). The office screen copies a private committee link that has the practice button; it stops working once the list is locked. The practice runs on the visitor's own phone and changes nothing.
**Office screen:** counts, prizes, lock, draw, winners with names and numbers hidden until asked for.
**Also:** `netlify.toml` lets the pages reach drand. Migration `20261213000000_raffle_draw.sql`.
**Tests:** `draw.test.js` (16), `ui-draw.js` (browser).

The buying page of a raffle also links to the draw page (only while that page is switched on): "Already have a ticket? Check it is in the draw", and once sales have closed "Check your ticket and see the winners". Locking the list now also shows the buying page as closed.

**Consolation prizes (goods), 2026-12-18.** A raffle can also have consolation prizes: the office screen just asks how many (for example 8); they are called "consolation prizes" and carry no other name (the server can still hold a name for each, which the pages show if there is one). They are drawn after all the cash prizes, with ONE press for all of them together (one public number; prize numbers continue after the last cash prize, each worked out in turn), from the same locked list; a ticket that has already won is not drawn again. They use the same numbering (k continues after the last cash prize, stored with amount 0), so the public page lists them under "Consolation prizes", the ticket checker says "has won a consolation prize: Hamper", and "Check the result" works them out again like the others. The database guard also protects the new `extras` column once a prize has been drawn. Migration `20261218000000_raffle_draw_consolation.sql`; tests added in `draw.test.js` and `ui-draw.js`.

**Celebrations, 2026-12-19.** On the public draw page the reveal of the 3rd, 2nd and 1st prize is celebrated, the 1st by far the most. 3rd: a bronze "Third prize!" badge, the stage glows, light confetti. 2nd: a silver badge, heavier confetti and two firework bursts. 1st: the whole screen becomes a gold celebration (trophy, turning rays of light, fireworks and confetti, the amount and the winning number in large digits) for about 11 seconds or until "Continue" is tapped. The practice draw does the same, but the 1st-prize screen says PRACTICE so a screenshot cannot pass for the real result. Plain canvas, no library; with "reduce motion" switched on the same screens show with nothing moving. Only the cash prizes celebrate; the consolation prizes appear together as before. No database change.

**Winners download, 2026-12-19.** Once prizes have been drawn, the office screen (SuperAdmin or Priest only) has "Download the winners with all their details (CSV)": one row per winner (1st prize first, consolation prizes last) with the prize and amount, ticket number, winner name, mobile or email, who sold the ticket (or Bought online), how it was paid (cash, card machine, online link), the amount and number of tickets in that purchase, when it was booked and paid, the payment reference (SumUp code or Cash), who counted the cash in, any refund, when the prize was drawn and the public number used; then the raffle, when the list was locked, the number of tickets, the list code and a warning that the file holds personal details. Mobile numbers are written with a space (07700 900321) so Excel keeps the leading 0. The public page never carries any of this.
