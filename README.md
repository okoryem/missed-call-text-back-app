# Missed-Call Text-Back

When a plumber misses a call, this texts the caller back, uses AI to collect the job details, and sends the owner a ready-to-call lead.

**[Try the live demo](https://missed-call-demo.okoryem.workers.dev)**: play the customer and watch the lead fill in. The AI is real. The calls and texts are pretend.

## The problem

A plumber under a sink can't answer the phone, and a caller who reaches voicemail may just try the next plumber. This replies right away, asks what's wrong, and gives the owner what they need to call back prepared.

## How it works

```mermaid
flowchart LR
  A[Customer calls] --> B{Owner presses 1?}
  B -- Yes --> C[Call connects]
  B -- No --> D[Customer gets a text]
  D --> E[AI asks for one detail at a time]
  E --> F[(Lead saved after every reply)]
  F --> G[Owner gets a summary]
  F --> H[Private leads page]
  E -- Burst pipe --> I[Owner alerted now]
  E -- Gas or fire --> J[Fixed safety message and owner alerted]
```

Built with TypeScript, Cloudflare Workers, D1, Durable Objects, Claude Haiku 5.5 and the Twilio API.

## Design choices

- **The AI doesn't get the last word on safety.** Code checks for STOP and common danger words before the AI is asked. Gas, smoke and fire get a fixed message, not an AI-written one.
- **No made-up promises.** The AI is told never to give a price or arrival time, and code replaces a reply that does. This catches common wording, not every possible phrasing.
- **Voicemail doesn't count as answering.** A forwarded call can be picked up by the owner's voicemail, so only pressing 1 counts.
- **Nothing is lost if something fails.** Details are saved after every reply. If the AI is down, the customer gets a backup reply and the owner gets the original message.
- **Owners can keep their number.** Their phone company can forward unanswered calls here. The app never rings them back, which would start a loop.
- **Repeats are harmless.** Twilio can deliver the same event twice, so each one is handled once.
- **Quiet nights.** Ordinary summaries wait until 7am. Emergencies don't.
- **The demo is the real code.** It runs the same conversation logic, AI instructions and leads page as the app. Each visitor gets a private database that is deleted within a day, and daily limits cap the AI cost.

## Testing

- `npm test` runs 124 automated tests with a pretend AI. They cover 29 edge cases, Twilio request signatures, sign-in security, and the demo's privacy and limits.
- `npm run check-ai` asks the real AI to handle 27 situations several times each, such as a gas smell described in Spanish or someone pushing for a price. It costs about a cent.

## Run it locally

You need a recent Node.js (built with version 26) and an API key from OpenRouter or the Claude Console.

```bash
cd app
npm install
cp .dev.vars.example .dev.vars   # then add your key to .dev.vars
npm run sim                      # opens on http://localhost:8787
```

To use a Claude key instead of OpenRouter, set `AI_PROVIDER` to `claude` in `wrangler.demo.jsonc` for the demo, or in `wrangler.jsonc` for the app and `check-ai`.

## Known limits

- **No real calls or texts yet.** The Twilio connection is built and tested with simulated, signed requests, but hasn't been used with a live number.
- **One business and one trade.** It's set up for a plumber. The trade-specific parts are in one file, `app/src/trades/plumber.ts`.
- **The AI can still misread a text.** The checks above lower the risk but don't remove it.

All names, numbers and businesses in this project are made up.
