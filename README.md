# Nova: the AI receptionist for small trades businesses

A one-person deck builder can't answer the phone with a saw in their hand. Every missed call is a job that goes to the next contractor on Google.

**Nova picks up instead.** She answers by name, talks like a person (you can cut her off mid-sentence), answers questions about the business, books a callback or free estimate, texts the caller a confirmation they can cancel by replying C, remembers people who called before, and texts the owner a summary the moment the call ends. If a caller says something urgent ("my deck collapsed", "the basement is flooding"), she puts them straight through to the owner's cell.

Built for the Twilio Voice AI Hackathon (Track 1: Voice AI Agent) on **Twilio ConversationRelay**.

**Watch a real call:** https://youtu.be/OFAoH1kxnJE  
**Call her yourself:** +1 587-847-5430

Built from scratch for this hackathon, starting December 9, 2026. Only Nova's name and personality come from an earlier voice assistant.

## What Nova does on a call

| Feature | How it works |
|---|---|
| Natural, interruptible voice | ConversationRelay handles speech-to-text and text-to-speech. The AI reply is streamed token by token, so Nova starts talking before the AI has finished thinking. When the caller cuts in, the AI request is cancelled at once and Nova's memory is trimmed to what the caller actually heard. |
| Knows the business | Services, prices, area, hours and facts come from [`business.json`](business.json). Edit it for any business; no code changes. |
| Books appointments (real tool call) | `find_open_times` and `book_appointment` check opening hours and existing bookings, refuse taken or past times, suggest alternatives and save to `data/bookings.json`. The read-back is enforced in code, not just asked for: the booking only saves after Nova has read that exact time back and the caller has answered. Callers who change their minds get the new time booked and the old one cancelled (`cancel_appointment`). |
| Texts the caller | Right after booking, the caller gets an SMS: "Hi Sam, you're booked with Dolen Decks & Fences: estimate on Monday at 10:00 AM. Reply C to cancel." Replying C (`POST /sms`) cancels it and texts the owner; any other reply is passed on to the owner. |
| Texts the owner | When the call ends, the AI writes a two-line summary and Twilio SMS sends it to the owner: who called, what they want, what got booked, and whether it was urgent. |
| Remembers returning callers | Callers are stored by caller ID in `data/callers.json`. Next time: "Hi Sam, it's Nova. Welcome back! Is this about the fence repair quote?" |
| Urgent? Live transfer | Urgent words from `business.json` (or the caller asking for a person, or pressing 0) make Nova hand off. She ends the ConversationRelay session with `handoffData`, and the `<Connect action>` webhook returns `<Dial>` to the owner's phone. If they don't pick up, the caller hears a polite message. |
| Graceful recovery | Nova checks what she misheard ("Sorry, did you say Tuesday at two?"), nudges after 10 seconds of silence and then says goodbye, and only hangs up after the caller does. If a tool fails she apologises, promises a callback and flags it in the owner's text. If Groq hits its limit she switches to Cerebras (the same gpt-oss-120b model), then OpenRouter, mid-call. |
| Weather-smart booking | Before an outdoor estimate, Nova checks the free Open-Meteo forecast for the business's location (`lat`/`lon` in `business.json`). Snow, rain or extreme cold that day? "Heads up, snow's forecast Saturday. Want Monday instead?" Phone callbacks skip it. If the forecast can't load, she just books as usual. |
| Speaks the caller's language | ConversationRelay runs with Deepgram in `multi` mode, so it detects what the caller speaks, and ElevenLabs speaks whatever Nova answers in. She can answer in languages like French and Spanish, and switch mid-call when the caller does. Which languages work by voice depends on what Deepgram's `multi` mode recognises. Set `MULTILINGUAL=off` for English only. |
| Off-topic callers | Asked about something outside the business, she gives one short, general tip, says she can't look things up, and steers back. She never invents store names, streets or numbers. |

## Architecture

```mermaid
flowchart LR
    Caller((Caller)) -- phone call --> Twilio[Twilio Voice number]
    Twilio -- "POST /voice" --> Server[nova-phone server.js]
    Server -- "TwiML: Connect + ConversationRelay" --> Twilio
    Twilio <-- "WebSocket /relay: caller text in, Nova's words out, interrupts" --> Server
    Server <-- "streamed chat + tool calls" --> AI["gpt-oss-120b on Groq (Cerebras, then OpenRouter as backups)"]
    Server --- Data[("business.json, bookings.json, callers.json")]
    Server -- "SMS summary (REST API)" --> Owner((Owner's cell))
    Server -- "booking confirmation SMS" --> Caller
    Caller -- "reply C: POST /sms" --> Twilio
    Twilio -- "POST /after-call (handoffData)" --> Server
    Server -- "TwiML: Dial owner" --> Twilio
    Twilio -. "live transfer" .-> Owner
```

A call, step by step:
1. Someone calls the Twilio number. Twilio asks `POST /voice` what to do.
2. The server answers with TwiML: connect the call to ConversationRelay at `wss://…/relay`, with a greeting (a personal one for returning callers).
3. ConversationRelay turns the caller's speech into text (`prompt` messages). The server sends it to the AI with the business facts and tools, and streams the reply back as `text` tokens, which Twilio speaks.
4. If the caller talks over Nova, Twilio sends `interrupt`. The server cancels the AI request and records what was actually heard.
5. The AI can call tools: find open times, book, cancel, transfer or hang up. A booking texts the caller a confirmation.
6. When the call ends, the server summarises it, saves the caller to memory and texts the owner.

## Setup

You need Node 22 or newer, a Twilio account that is **upgraded** (ConversationRelay does not run on a trial), a Twilio phone number, and a [Groq](https://console.groq.com) API key (free tier works). A [Cerebras](https://cloud.cerebras.ai) or [OpenRouter](https://openrouter.ai) key is an optional backup.

```bash
git clone https://github.com/Sinbad420/nova-phone.git
cd nova-phone
npm install
cp .env.example .env      # then fill in .env
npm test                  # simulated call, no keys or money needed
npm start                 # listens on http://localhost:8080
```

Give the server a public https address. A free Cloudflare quick tunnel works for testing:

```bash
cloudflared tunnel --url http://localhost:8080
```

Copy the `https://….trycloudflare.com` address it prints into `PUBLIC_URL` in `.env` and restart the server. (A quick tunnel's address changes each time you start it.)

In the Twilio Console, open **Phone Numbers > Manage > Active numbers**, pick your number, and under **Voice > A call comes in** set **Webhook** to `https://<your tunnel>/voice` (HTTP POST). Under **Messaging > A message comes in**, set it to `https://<your tunnel>/sms`. Save, then call the number.

Tip for Canada: a Canadian number texts Canadian phones without the US A2P 10DLC registration that US numbers need.

Make it yours: edit `business.json` (name, owner, services, prices, hours, urgent words). Restart the server after editing.

### Costs
Twilio bills per minute: about USD 0.07/min for ConversationRelay plus about USD 0.0085/min for the incoming call, so a 3-minute call is roughly USD 0.24. Add a few cents per SMS and USD 1.15/month for a local number. Check Twilio's pricing pages for current rates. The AI costs about USD 0.01 per call on paid plans; Groq has a free tier and Cerebras gives trial credit.

## Tests

`npm test` runs a full simulated call without any real keys. It starts the server, plays the part of Twilio ConversationRelay over a WebSocket and fakes the AI and SMS APIs. It checks:
- webhook and WebSocket signature checking (unsigned requests are refused)
- the greeting TwiML
- streamed replies
- a mid-answer cut-in that really cancels the AI
- booking only after read-back and a yes
- the caller's confirmation text, and cancelling by replying C
- an urgent transfer and the `<Dial>` handoff
- the owner SMS
- the "welcome back" greeting
- switching to the backup AI when the main one hits its limit
- the snow heads-up during a booking read-back, and the any-language TwiML

`npm run chat` lets you talk to Nova by typing, with the real AI.

## Files

- `server.js`: the whole app (webhooks, WebSocket, AI, tools, SMS)
- `business.json`: the business Nova works for
- `test.js`: the simulated-call test
- `chat.js`: talk to Nova by typing
- `data/`: bookings and caller memory, created at runtime and git-ignored

## Known limits

- Nova waits a few seconds, guessed from the length of her last sentence, before ending a call. That gives her time to finish talking.
- Storage is simple JSON files, which is fine for one small business.

## License

MIT. See [LICENSE](LICENSE).
