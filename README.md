# clinic-whatsapp-assistant

A WhatsApp receptionist for a physiotherapy and pilates clinic. A patient writes in plain Portuguese ("queria marcar pilates amanhã"), and the assistant checks the calendar, offers only times that are really free, books the one the patient picks, and hands the chat to a person whenever it shouldn't answer on its own: pain, injuries, cancellations, complaints, or a simple "quero falar com alguém".

It runs on the official WhatsApp Cloud API (Meta) and on Claude, Anthropic's model, using tool calls. **It also runs with no keys at all**: a mock mode swaps in a fake model, a fake calendar and a local chat page, so you can try the whole flow in a minute.

![The simulator: the patient's chat on the left, every step the assistant took on the right](docs/simulator.png)

The clinic, the patients and the phone numbers are fictional.

## Try it (no keys needed)

```bash
npm install
npm start
# open http://localhost:3000/simulator
```

Requires Node 24 (it runs the TypeScript directly, no build step). Send "Oi! Queria marcar pilates amanhã", then pick a time, then try "estou com dor no joelho" to watch the handoff.

```bash
npm test          # 20 tests, about 4 seconds, no network
npm run typecheck
```

## What happens when a patient writes

```mermaid
flowchart TD
    A[Patient sends a WhatsApp message] --> B[Meta calls POST /webhook]
    B --> C{Signature matches<br/>the app secret?}
    C -- no --> X[401, nothing runs]
    C -- yes --> D[Answer 200 right away]
    D --> E[Queue the message<br/>behind earlier ones from<br/>the same patient]
    E --> F{Seen this message id<br/>before?}
    F -- yes --> Y[Skip: Meta was retrying]
    F -- no --> G{Is a person from the<br/>team handling this chat?}
    G -- yes --> Z[Log it, stay quiet]
    G -- no --> H[Ask Claude, with the<br/>conversation so far]
    H --> I{Claude wants a tool?}
    I -- list_free_slots --> J[Read the calendar]
    I -- book_appointment --> K[Book, safe to repeat]
    I -- handoff_to_human --> L[Pause the assistant<br/>for this patient]
    J & K & L --> H
    I -- no, it wrote a reply --> M{Within 24 h of the<br/>patient's last message?}
    M -- yes --> N[Send the reply on WhatsApp]
    M -- no --> W[Don't send: WhatsApp only<br/>allows templates then]
```

## A booking, step by step

```mermaid
sequenceDiagram
    participant P as Patient
    participant W as WhatsApp (Meta)
    participant A as This app
    participant C as Claude
    participant S as Calendar

    P->>W: "Queria marcar pilates amanhã"
    W->>A: webhook (signed)
    A-->>W: 200 OK
    A->>C: history + new message
    C->>A: tool: list_free_slots(pilates, 2026-12-17)
    A->>S: free times?
    S-->>A: 8h, 9h, 10h, 11h
    A->>C: tool result
    C->>A: "Para quinta tenho 8h, 9h, 10h, 11h. Qual fica melhor?"
    A->>W: send text
    W->>P: message
    P->>W: "10h"
    W->>A: webhook
    A->>C: history + "10h"
    C->>A: tool: book_appointment(pilates, 10:00, "Ana Souza")
    A->>S: book (idempotency key)
    S-->>A: booked
    A->>C: tool result
    C->>A: "Pronto, está marcado..."
    A->>W: send text
```

## Decisions worth explaining

**Check the signature on the raw bytes, first.** Meta signs every delivery with an HMAC of the body. The check runs on the exact bytes received, before any JSON parsing, and compares in constant time. An unsigned request never reaches the model, so nobody can spend your Claude budget or book appointments by posting to the URL.

**Answer 200 immediately, work afterwards.** Meta retries deliveries that are slow or fail. Calling Claude inside the request would trigger those retries. The webhook acknowledges at once and hands the message to an in-process queue.

**One queue per patient.** A patient's second message must read the history the first one wrote, so messages from the same number run in order. Different patients run in parallel.

**Every message id is handled once.** Retries still happen (a network blip, a restart). A `seen_messages` table with the WhatsApp message id as primary key turns "did I already answer this?" into one atomic insert.

**The 24-hour rule is checked before sending.** WhatsApp lets a business send free text only within 24 hours of the patient's last message; after that, only pre-approved templates. Checking locally gives a clear log line instead of an error from Meta.

**The model never chooses whose appointment it is.** `book_appointment` has no phone field. The phone comes from the conversation, so a message like "book it for 5511..." can't make the assistant book for someone else.

**Booking twice is harmless.** The booking key is a hash of patient, service and time. If the model repeats the call, or the process restarts mid-loop, the calendar returns the same booking. In live mode the calendar is [tenant-booking-api](https://github.com/nathannfs/tenant-booking-api), which also blocks double booking at the database level.

**Tool inputs are checked twice.** `strict: true` makes the API guarantee the arguments match the schema. A Zod check still runs, because a schema can't say "this date is real". A bad input goes back to the model as an error result, and the model corrects itself, instead of the request crashing.

**A person can always take over.** The `handoff_to_human` tool pauses the assistant for that patient until someone from the team releases the chat (`POST /admin/conversations/:phone/release`). The same pause happens when the model declines to answer, when something fails, or when the tool loop runs more than 6 steps.

**The prompt is built to be cached.** Tools and system prompt are created once at startup and never change, so Claude caches them and every later request reads them at a tenth of the price. Anything that varies, like the current time and the patient's name, goes in the patient's turn. A test checks that two requests send byte-identical prompts. (Caching kicks in once the prefix passes the model's minimum length; a real clinic's prompt with prices and policies gets there.)

**A new day, a new conversation.** If a patient comes back after more than 24 hours, the old history is set aside instead of edited. Requests stay append-only within a conversation, which keeps the cache warm and the model's earlier reasoning valid.

**Model settings.** `claude-opus-5-5` at `low` effort: receptionist replies are short and routine, and low effort keeps them fast and cheap. Server-side fallback is on (`fallbacks: "default"`): if a safety classifier declines a message, the API retries on another model in the same call. Change the model or effort in `.env`.

**Mock mode is the real app with three parts swapped.** The mock model is a handful of keyword rules, not a language model, but it speaks the same protocol: it asks for tools, reads their results and ends with text. So the webhook, the loop, the tools, the handoff and the 24-hour check all run for real in the simulator and in the tests.

## Going live

1. In [Meta for Developers](https://developers.facebook.com/), create an app with the WhatsApp product and note the phone number id, a permanent access token and the app secret.
2. Copy `.env.example` to `.env` and fill the WhatsApp variables, plus a `WHATSAPP_VERIFY_TOKEN` of your choice.
3. For Claude, sign in once with `ant auth login` and set `USE_CLAUDE=1`, or set `ANTHROPIC_API_KEY` (on a server, the key goes in the host's secret store).
4. Optional: point `BOOKING_API_URL` and `BOOKING_SLUG` at a running tenant-booking-api. Without it, the calendar stays in memory.
5. Deploy (a `Dockerfile` is included; the SQLite file lives in `data/`), then register `https://your-host/webhook` in the Meta dashboard with the same verify token and subscribe to `messages`.

Each part switches to live on its own: real Claude with the mock calendar, real WhatsApp with mock Claude, and so on. `GET /health` shows which mode each part is in.

## Project layout

```
src/
  main.ts                 wiring: picks real or mock parts from the environment
  server.ts               webhook, admin release, simulator routes (Hono)
  queue.ts                one ordered queue per patient
  store.ts                SQLite (node:sqlite): seen ids, conversations, log
  whatsapp/
    signature.ts          X-Hub-Signature-256 check
    inbound.ts            reads messages out of Meta's payload
    sender.ts             Cloud API sender, 24-hour guard, mock sender
  assistant/
    assistant.ts          the tool-use loop, handoff, errors
    model.ts              Claude through the official SDK
    mock-model.ts         the keyword stand-in
    prompt.ts             system prompt (stable, cacheable)
    tools.ts              tool schemas, input checks, idempotency key
  scheduling/
    mock-schedule.ts      fictional clinic, in memory
    booking-api.ts        client for tenant-booking-api
public/simulator.html     the chat page
test/                     node:test, no network
```

## Limits

- The queue lives in memory, so run one instance. More instances need a shared queue (Redis, a database table) and a shared store.
- Outside the 24-hour window the assistant stays silent. Sending reminders would need approved message templates, which this project doesn't include.
- Only text messages are understood. Audio, images and stickers arrive as a placeholder like `[audio message]`, and the assistant asks the patient to type.

## License

[MIT](LICENSE).
