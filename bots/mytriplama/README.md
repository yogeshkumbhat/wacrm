# MyTripLama WhatsApp bot (+91 63608 48348)

The auto-reply for the **Mytriplama** workspace of wacrm. One number serves
two kinds of people, so the bot's first job is to work out, politely, who
it is talking to:

- **Customers** (travellers): greet, collect destination, month/dates,
  travellers, starting city, budget; then hand off to a travel expert.
- **Vendors** (hotels, cabs, ticketing, DMCs): thank them, ask business
  name, what they offer and where; then hand off. Never agrees rates.

A bare "hi" gets *"Hi, welcome to MyTripLama! 😊 How can I help you today?"*.
The bot tags each person **Customer** or **Vendor**; anyone who arrives
from a click-to-WhatsApp ad is tagged **Ad lead** by the webhook.
Tone: humble, polite, to the point, gently salesy.

## Files

| file | what |
|---|---|
| `system-prompt.txt` | **the bot's instructions.** The one file to tune. |
| `cases.json` | sample chats with what we expect, the regression set |
| `simulate.ts` | runs every case through the live code path, sends nothing |
| `apply-prompt.sh` | pushes `system-prompt.txt` to production (prompt only) |
| `pricing.md` | how the per-style price ranges were worked out from the rate sheet |
| `proposal/render.py` | makes the designed proposal PDF (any style, dates, guests, price) |
| `proposal/sri-lanka-8n9d.template.html` | the design it fills in (images embedded) |

## Tuning loop (do this, not edits in the CRM settings page)

```bash
# 1. edit system-prompt.txt (and add a case to cases.json for the new situation)
ANTHROPIC_API_KEY=... npx tsx bots/mytriplama/simulate.ts       # all cases (GEMINI_API_KEY for Gemini)
ANTHROPIC_API_KEY=... npx tsx bots/mytriplama/simulate.ts vendor # cases matching "vendor"
# 2. read every reply against its "expect"; repeat until all pass, twice
bash bots/mytriplama/apply-prompt.sh --yes    # live on the next message, no deploy
# 3. commit system-prompt.txt + cases.json together
```

The repo file is the source of truth: if someone edits the prompt in the
CRM's AI settings page, copy it back here, or the next `apply-prompt.sh`
overwrites it. The AI key is not in git; ask the owner for it.

## /itinerary: PDFs for the team, on WhatsApp

A contact tagged **`Team`** (add or remove the tag by hand in the CRM, no deploy) can type:

```
/itinerary Rahul, Sri Lanka 5N, from 12 Feb, 2 adults, 85000 pp     a saved trip
/itinerary Neha, Bali ... Day 1: ... Day 2: ...                     everything typed
make day 3 Ella instead                                             change the last PDF (within an hour)
/trips                                                              the saved trips
```

- **From where.** A Team member's own phone to the business number, or the business phone itself
  in its chat with a Team contact. Not the number's own "message yourself" chat: Meta refuses a
  number sending to itself (131021). Not groups. In any other chat the command does nothing.
- **It asks first** when the plan, date, travellers or price is missing or contradictory, all in
  one message. "skip" goes ahead without them; whatever is left out is named under the PDF.
- **Nothing is invented.** The model only sorts words into fields. A price is printed only if that
  amount was typed; saved hotels are dropped once the route changes.
- **A change is a second, narrow model call** that sees the whole plan and may only edit, add,
  remove or swap named days. The first design had it return the full day list, and it once left
  day 6 out. The "Changed:" line is worked out by comparing the two requests, never taken from
  the model, which had claimed changes it did not make.
- What the last PDF held is kept in memory (`sentBodies`). After a CRM restart a change is read
  from the chat alone, which still works but is less exact.
- Saved trips are the website's packages (published and draft) with a day plan: edit them in
  mytriplama.com/admin. Code: `src/lib/ai/itinerary.ts` here, `/api/bot/itinerary` on the site,
  same env as the payment link (`PAYLINK_*`; `ITINERARY_API_URL` overrides the address).
- `bash bots/mytriplama/simulate-itinerary-on-box.sh [filter]` plays the chats in
  `itinerary-cases.json` with the live AI key (paid) and the staging site: 22 chats, 51 turns,
  about 70 model calls. The filter takes a list: `"17 ,20 ,17 "`. 2026-12-27: 50/51, then the
  miss ("keep 8N") fixed and its chat passed three times.

## Proposal PDFs

```bash
# a personalised one, to send by hand from the CRM
python3 bots/mytriplama/proposal/render.py --style comfort \
  --dates "25 Dec 2026 to 2 Jan 2027" --adults 2 --infants 1 \
  --price-pp 90000 --name "Customer name" --out ~/Desktop/proposal.pdf
```

The bot links one generic PDF per style (8N/9D, no price page), hosted in the
public `flow-media` bucket under `mytriplama/`, URLs in the prompt's PROPOSAL PDFS.
After changing the design or itinerary, re-render those three with
`--dates "Nov 2026 to Apr 2027"` and re-upload (same file names, upsert).
The bot can only send text today, so it links them; sending a personalised PDF
as a WhatsApp attachment by itself needs server-side rendering in code.

## How it is wired (code)

- `src/lib/ai/auto-reply.ts` runs the bot; `src/lib/ai/defaults.ts` adds a
  fixed scaffold (safety + the `[[HANDOFF]]` marker) before this prompt.
- `src/lib/ai/contact-tags.ts`: the `[[TAG name]]` marker. The model may
  only use the account's existing tags, never `Personal` / `AI lead`.
- `src/lib/ai/audience.ts`: on this coexistence number the bot answers
  **only people who first message after the bot was switched on
  (2026-12-07 12:18 UTC)**, plus anyone tagged `AI lead`. Phone contacts and
  past chats are tagged `Personal` and always left to a human. To let the
  bot answer an older contact, tag them `AI lead`.
- Config row: `ai_configs` for account `cf50fac1-32b4-4e81-803a-e722328a12ce`,
  **Claude `claude-haiku-5-5`**, falling back to `claude-sonnet-5-5` on the same key if Haiku
  errors (switched from Sonnet on 2026-12-08 for cost: about Rs 0.07 a reply instead of Rs 1.10;
  before that Gemini `gemini-flash-latest`, which ran out of free daily quota), max 12 bot replies per chat, handoff to the shared queue.
  Switch provider/key with `AI_KEY=... bash bots/mytriplama/set-ai-key.sh anthropic <model> --yes`;
  it encrypts on the box with the wacrm-fotolama key and saves the old row in
  `backup_ai_configs_mytriplama`. Undo: `bash bots/mytriplama/set-ai-key.sh --restore --yes`.
  Reply wait: `AI_REPLY_DEBOUNCE_MS=3000` in `/var/www/wacrm-fotolama/.env` (default 8s), so a
  reply lands ~10s after the customer's message. A deploy copies `.env` into `.next/standalone/`.
  Cost: the business prompt is prompt-cached (providers/anthropic.ts), and every simulator run
  ends with its own cost line; the simulator uses the live key and defaults to Haiku.
  On Haiku the suite scored 109/112 (2026-12-08), the 3 misses then fixed (greeting, voice note,
  a test regex). On Sonnet it scored 102/105 (2026-12-08); the 3 misses were over-cautious
  (asked to confirm style before the paylink, one extra handoff, vendor asked for a name first).

## 🔴 Which app runs the bot, and which key

WhatsApp webhooks for **both** numbers go to Meta app `fotolama-wp-automation`,
whose callback is **crm.fotolama.com**, served by pm2 **`wacrm-fotolama`**
(`/var/www/wacrm-fotolama`, port 3201). That app is what reads messages, runs
this bot and sends replies, not `wacrm-web` (crm.mytriplama.com). The two apps
share one Supabase but have **different `ENCRYPTION_KEY`s**. Every secret in
the DB (WhatsApp tokens, AI keys) must be encrypted with the **wacrm-fotolama**
key. On 2026-12-07 the Mytriplama token and Gemini key were encrypted with the
other key: every inbound failed with "unable to authenticate data" and was
dropped. Code deploys for the bot go to `wacrm-fotolama` too.

## Lessons from tuning (2026-12-07)

- Shouted headings like "HAND OFF STRAIGHT AWAY" once got echoed, with the
  model's reasoning, into the reply. The prompt now says everything written
  is sent as-is.
- Hinglish was answered in English until a Hinglish example was added.
- The model forgot to hand off until the prompt said "use the handoff
  marker in that same message".

## Payment links and plan changes (2026-12-07, live in production)

- **Changes like an agent.** The prompt's CHANGING THE PLAN section holds the Sri Lanka loop,
  drive times and the reprice rules (same nights = same price; each night added or removed
  is Rs 8,000 / 11,000 / 19,000 per person by style). Cases for day swaps, adding Sigiriya,
  dropping Yala and the train to Ella are in `cases.json`.
- **Booking.** When the customer agrees, the bot asks for name and email, then emits
  `[[PAYLINK {...,"plan":"..."}]]`. wacrm-fotolama (`src/lib/ai/payment-link.ts`) posts it to
  `https://mytriplama.com/api/bot/payment-link`, which **prices the trip itself**
  (`apps/web/src/lib/bot-booking.ts`, the model's total is ignored), opens a booking flagged
  `[WhatsApp bot]` with the agreed plan in its notes, and returns a 7-day Razorpay link for a
  25% advance (`BOT_ADVANCE_PERCENT`). Same phone and start date within 48h reuses the link.
- **Config.** `/var/www/wacrm-fotolama/.env`: `PAYLINK_ACCOUNT_ID`, `PAYLINK_API_URL`,
  `PAYLINK_API_SECRET`. The site's `apps/web/.env` (not the repo root `.env`) holds the same
  value as `BOT_API_SECRET`; staging has its own secret. Point `PAYLINK_API_URL` at
  `https://stagetrois.mytriplama.com/...` to test with Razorpay test keys.
- **Changing prices** means editing both `pricing.md`/the prompt's PRICES and
  `SRI_LANKA_PRICING` in the site, or the bot and the payment link will disagree.
