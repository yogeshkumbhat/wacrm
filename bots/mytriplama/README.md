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
GEMINI_API_KEY=... npx tsx bots/mytriplama/simulate.ts          # all cases
GEMINI_API_KEY=... npx tsx bots/mytriplama/simulate.ts vendor   # cases matching "vendor"
# 2. read every reply against its "expect"; repeat until all pass, twice
bash bots/mytriplama/apply-prompt.sh --yes    # live on the next message, no deploy
# 3. commit system-prompt.txt + cases.json together
```

The repo file is the source of truth: if someone edits the prompt in the
CRM's AI settings page, copy it back here, or the next `apply-prompt.sh`
overwrites it. The Gemini key is not in git; ask the owner for it.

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
  Gemini `gemini-flash-latest` (falls back to Flash-Lite when busy),
  max 12 bot replies per chat, handoff to the shared queue.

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
