# AI Coding Assistant

A lightweight Windows desktop app that lets you describe coding work in plain
English and have it done — powered by **[OpenCode](https://opencode.ai)** as the
coding engine and **Hugging Face Inference Providers** for the AI models.

You pick a model, pick a project folder, describe what you want. The app drives
OpenCode for you — **no terminal required**, and **no AI runs on your computer**
(models run remotely on Hugging Face, so no GPU is needed).

![Onboarding: token → model → project, then describe the work](https://img.shields.io/badge/Windows-10%2F11-2563eb) ![Python](https://img.shields.io/badge/Python-3.10%2B-3776ab) ![OpenCode](https://img.shields.io/badge/engine-OpenCode-111827) ![Models](https://img.shields.io/badge/models-Hugging_Face_inference-ff9d00)

## Quick start (Windows)

1. Install **Node.js LTS** from [nodejs.org](https://nodejs.org/) (if not already installed).
2. Download or clone this repository.
3. Double-click **`run.bat`**.
   On first run it installs dependencies and builds automatically, starts the local server, and opens your browser at `http://localhost:3000`. Close the console window anytime to stop it.

### Then, in the app

The main screen is your workspace: project files on the left, code/preview in
the middle, coding chat on the right — settings are tucked away in the drawer
(top right). You can start coding straight away: **Auto (FREE) mode** is on by
default and picks an available free model for each task, no key needed.

1. **Choose a project folder** (top bar). The file explorer fills in on the left.
2. Describe the work in the chat and press **Send**. Watch the Activity strip
   (bottom) to see every file OpenCode reads or edits and every command it runs.
3. Click **▶ Preview** to run your app — its dev server, or the static site —
   in the Preview tab while you work.

Optional, in the **⚙ Settings** drawer:

- **Hugging Face token** — only needed for Hugging Face models. Create a free
  token at
  [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained)
  with the **“Make calls to Inference Providers”** permission, paste it in,
  and click **Save & verify**.
- **OpenRouter key** — unlocks OpenRouter `:free` models (free key, no card).
- If the app says OpenCode isn’t found, use **Install OpenCode via npm**, or
  download OpenCode from [opencode.ai](https://opencode.ai) and click **Detect**.

## What you get

| Feature | Where |
| --- | --- |
| Coding chat — describe the task, get the work done | Right-hand chat panel |
| Project file explorer — browse files, click to view code | Left panel |
| Live preview — run your app (dev server or static site) while you work | **Preview** tab (top) |
| Model dropdown (switch anytime, no restart) | Top bar + **Models** drawer |
| **Auto (FREE) mode — default** | App picks an available free coding model per task and auto-switches to the next free model if one is busy/rate-limited/retired |
| FREE models clearly badged, with pricing/provider status | **Models** drawer |
| Test 1–3 models side by side (speed, cost, answer) | **Compare** drawer |
| Project folder picker | Top bar |
| Coding via OpenCode (read/edit files, run commands, install deps, fix errors) | **Build** agent |
| Read-only advice mode | **Plan** agent |
| Live Activity feed of everything the agent does | Collapsible strip at the bottom |
| Encrypted token saving (Windows DPAPI) | **Settings** drawer |

## How it works

```
┌──────────────────────────── Local machine ───────────────────────┐
│  AI Coding Assistant (Express + TypeScript on 127.0.0.1:3000)    │
│    Chat UI ──► AppService ──────► OpenCode (opencode run)        │
│                                   │  cwd = your project folder   │
│                                   │  reads/edits files, runs     │
│◄── Activity/chat ◄────────────────┘  commands, streams events   │
└───────────────────────────────────┬──────────────────────────────┘
                                    │ HTTPS, provider token
                                    ▼
              Hugging Face Inference Providers / OpenRouter
```

- **OpenCode is the engine.** The app runs `opencode run --model <provider>/<model> …`
  inside your project folder and streams its JSON events into the Activity panel
  and chat. It handles reading files, editing code, running terminal commands,
  installing dependencies, testing, and fixing errors.
- **Hugging Face & OpenRouter model hosts.** The app loads live catalogues from
  `https://router.huggingface.co/v1/models` and `https://openrouter.ai/api/v1/models`
  and ranks **free-capable, tool-using, cheap** models first.
- **Test & Compare** calls `/v1/chat/completions` directly (plain chat — no
  file access, no OpenCode), so you can judge speed/cost/quality safely before
  handing a model real work.
- **Session continuity:** follow-up messages continue the same OpenCode session
  (until you change project or model, which starts a fresh one).

## Free models, credits & pricing — the honest version

- A green **FREE** badge means at least one *live* provider currently charges
  **$0** for that model (promotions end without notice — always glance at the
  price on the model card before a big job).
- Paid models are billed at the **provider’s own price** through your Hugging
  Face account; Hugging Face adds no markup. Prices in the app are USD per
  **1M tokens** (input / output), taken live from the router catalogue.
- **OpenCode’s built-in FREE models** are listed first in the app (badged
  `opencode`). They run inside OpenCode with **no Hugging Face token or credits
  needed**, free for a limited time. Some free models may log prompts to improve
  the model — check each model’s terms in OpenCode and don’t send secrets to them.
- **OpenRouter `:free` models** are genuinely $0 (no credit purchase) with
  a free OpenRouter key — no payment card needed, capped at 50 requests/day on
  free accounts.
- Errors you may see, decoded: **402** = no credit available · **429** = rate
  limited · **503** = model busy (try another model or wait) · **401/403** =
  token problem (check the *Make calls to Inference Providers* permission).

## Your token stays private

- On Windows, saved tokens are encrypted with **Windows DPAPI**
  (`ProtectedData`, tied to your Windows login) and stored as base64 ciphertext
  in `%APPDATA%\AICodingAssistant\`. Existing plaintext token files are
  migrated automatically on first load. On macOS/Linux, tokens are stored in an
  owner-only (`0600`) file under `$XDG_CONFIG_HOME/ai-coding-assistant/` (the
  Settings UI states clearly when encryption is not active).
- The app validates tokens server-side, then **never shows them again** — the
  API only reports whether a token is saved. Token-shaped strings (`hf_…`,
  `sk-or-…`) are scrubbed from chat text, activity logs, and errors.
- The server binds to `127.0.0.1` by default (configurable via `HOST`) and
  protects all `/api/*` routes with a fresh per-launch random `X-AA-Key` handed
  only to the served `/app.js`.

## Safety tips

- OpenCode **Build** mode edits files and runs commands in the folder you pick.
  Use it on projects under version control (Git) or a test folder first.
- **Plan** mode is read-only — good for “explain this codebase / draft a plan”.
- *Settings → Auto-approve* controls OpenCode permission prompts during runs.

## Requirements

| Needed | When |
| --- | --- |
| Node.js 22+ (LTS) | Always |
| Internet access | For live model catalogues and remote model calls |
| HF credits or a FREE model | For model calls |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| “Node.js was not found” | Install Node.js LTS from [nodejs.org](https://nodejs.org/) and double-click `run.bat` again. |
| “OpenCode not found” | Settings → **Install OpenCode via npm**, or install from `opencode.ai` and click **Detect**. |
| 402 error on a paid model | That model/provider isn’t free and your account has no credit. Pick a **FREE** model, or add credits at huggingface.co → Settings → Billing. |
| 401/403 on saving the token | Recreate a fine-grained token with **Make calls to Inference Providers** ticked. |
| 429 / 503 errors | Rate limit or busy provider. Wait, or switch to another model (Auto FREE switches automatically). |
| Folder picker does nothing | Type/paste the full folder path into the Project box instead, or click **Browse…** to open the sandbox workspace. |
| Model list says “offline list” | No internet (or Hugging Face unreachable). Reconnect and click **↻ Refresh list** for live prices. |

## For developers

```bash
npm install
npm run lint       # TypeScript typecheck (tsc --noEmit)
npm test           # Run automated test suite (node:test via tsx)
npm run dev        # Run in dev mode on 127.0.0.1:3000
npm run build      # Compile to dist/
npm start          # Run compiled server (dist/server.js)
```

### Layout

```
server.ts                HTTP entrypoint (binds 127.0.0.1:3000 by default)
run.bat                  One-click Windows launcher
src/
  httpApp.ts             Express router, X-AA-Key auth, /preview proxy
  service.ts             AppService facade: chat, models, activity, tests
  hfClient.ts            Hugging Face Inference Providers client
  openrouterClient.ts    OpenRouter :free models client
  fallbackModels.ts      Curated offline & built-in free model lists
  opencodeRunner.ts      OpenCode detection, auth/config wiring, streaming runs
  previewRunner.ts       Static & npm dev-server preview runner
  secretStore.ts         Windows DPAPI encryption + 0600 file fallback
  settings.ts            Non-secret settings persistence
  redact.ts              Token scrubbing for user-visible strings
public/                  index.html · app.css · app.js
tests/                   Automated offline test suite (node:test)
```

## Links

- OpenCode — <https://opencode.ai/docs> · Hugging Face provider setup — <https://huggingface.co/docs/inference-providers/integrations/opencode>
- Hugging Face Inference Providers — <https://huggingface.co/docs/inference-providers> · pricing — <https://huggingface.co/docs/inference-providers/pricing>
- Create a token — <https://huggingface.co/settings/tokens>

License: MIT (see `LICENSE`).
