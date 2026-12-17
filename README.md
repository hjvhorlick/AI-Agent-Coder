# AI Coding Assistant

A lightweight Windows desktop app that lets you describe coding work in plain
English and have it done — powered by **[OpenCode](https://opencode.ai)** as the
coding engine and **Hugging Face Inference Providers** for the AI models.

You pick a model, pick a project folder, describe what you want. The app drives
OpenCode for you — **no terminal required**, and **no AI runs on your computer**
(models run remotely on Hugging Face, so no GPU is needed).

![Onboarding: token → model → project, then describe the work](https://img.shields.io/badge/Windows-10%2F11-2563eb) ![Node.js](https://img.shields.io/badge/Node.js-LTS-339933) ![OpenCode](https://img.shields.io/badge/engine-OpenCode-111827) ![Models](https://img.shields.io/badge/models-Hugging_Face_inference-ff9d00)

## Quick start (Windows)

### Just double-click `run.bat`

1. Install **Node.js LTS** from [nodejs.org](https://nodejs.org/en/download) if you
   haven't already (`run.bat` opens that page for you if it's missing).
2. Double-click **`run.bat`** in the app folder. First run downloads the app's
   components and builds it (one moment); then your browser opens automatically.
   Keep the black window open while you use the app — close it to stop.
   **No terminal commands to type, ever.**

### The workflow (the in-app guide walks you through it)

1. **Choose your project folder** — click **📁 Choose folder…** (top left) and pick
   it in the Windows dialog.
2. **Install the AI engine** — if Step 2 of the guide (above the chat) is unticked,
   click **Install for me**. One click; progress shows in “What the AI is doing”.
   Not sure something works? Click **🧪 Check that everything works** in the guide
   or in Settings for a plain-English health check.
3. **Tell the AI what you want** in the big chat box and press **Send** — or tap a
   suggestion chip like “Test my app & fix problems”. The AI edits files, runs
   commands and tests your app itself. **Auto (FREE) mode** is on by default, so a
   free model is picked for you — no key needed to start.
4. **Check the result** — click **▶ Run my app** to see it live in the Preview tab,
   and browse your files on the left.

Optional, in the **⚙ Settings** drawer (top right):

- **OpenRouter key** — a free key (no card) that unlocks more FREE models behind
  Auto mode.
- **Hugging Face token** — only needed if you pick a specific HF model in
  **Models**. Create a free token at
  [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained)
  with the **“Make calls to Inference Providers”** permission, paste it in, and
  click **Save & test**. Tokens are encrypted with Windows DPAPI and never shown
  again.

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
| “What the AI is doing” feed — every file/action in plain English | Collapsible strip at the bottom |
| Secure token saving (Windows DPAPI) | **Settings** drawer |

## How it works

```
┌──────────────────────────── Windows ────────────────────────────┐
│  AI Coding Assistant (this app)                                 │
│    Chat UI ──► local service ──► OpenCode (opencode run)        │
│                                   │  cwd = your project folder   │
│                                   │  reads/edits files, runs     │
│◄── Activity/chat ◄────────────────┘  commands, streams events   │
└───────────────────────────────────┬─────────────────────────────┘
                                    │ HTTPS, HF token
                                    ▼
              Hugging Face Inference Providers (router...)
                                    │
                    providers (Together, Groq, Novita, …)
```

- **OpenCode is the engine.** The app runs `opencode run --model huggingface/<model> …`
  inside your project folder and streams its JSON events into the Activity panel
  and chat. It handles reading files, editing code, running terminal commands,
  installing dependencies, testing, and fixing errors — the app adds no rival
  engine of its own.
- **Hugging Face is the model host.** OpenCode natively supports Hugging Face
  Inference Providers. The app loads the live catalogue from
  `GET https://router.huggingface.co/v1/models` (provider status, per-token
  pricing, tool support, context length, throughput) and ranks **free-capable,
  tool-using, cheap** models first.
- **Test & Compare** calls `POST /v1/chat/completions` directly (plain chat — no
  file access, no OpenCode), so you can judge speed/cost/quality safely before
  handing a model real work. Approximate cost is calculated from the token usage
  returned by the API and the model’s cheapest live prices.
- **Session continuity:** follow-up messages continue the same OpenCode session
  (until you change project or model, which starts a fresh one).
- Works with OpenCode v1 (`opencode-ai`) and v2 (`@opencode/cli`): the app probes
  `opencode run --help` and only passes flags (`--format`, `--session`, `--auto`,
  `--standalone`, …) the installed binary actually supports.

## Free models, credits & pricing — the honest version

- A green **FREE** badge means at least one *live* provider currently charges
  **$0** for that model (Hugging Face flags these with `is_free`, or both prices
  are $0). Promotions end without notice — always glance at the price on the
  model card before a big job.
- Paid models are billed at the **provider’s own price** through your Hugging
  Face account; Hugging Face adds no markup. Prices in the app are USD per
  **1M tokens** (input / output), taken live from the router catalogue.
- **OpenCode’s built-in FREE models** are listed first in the app (badged
  `opencode`). They run inside OpenCode with **no Hugging Face token or credits
  needed**, free for a limited time. Some free models may log prompts to improve
  the model — check each model’s terms in OpenCode and don’t send secrets to them.
- **OpenRouter `:free` models** are next: genuinely $0 (no credit purchase) with
  a free OpenRouter key — no payment card needed, capped at 50 requests/day on
  free accounts. Add the key under *Settings → OpenRouter free models*; OpenCode
  then drives them like any other model. The live free list is fetched from
  OpenRouter’s catalogue (only `:free` text models are included).
- **Free Hugging Face accounts no longer include monthly inference credits**
  (changed October 2026). Paid models need purchased credits
  (*huggingface.co → Settings → Billing*), or **PRO** ($9/month, includes
  $2/month of compute credit). FREE-badged models need no credit while the
  promotion lasts.
- Errors you may see, decoded: **402** = no credit available · **429** = rate
  limited · **503** = model busy (try another model or wait) · **401/403** =
  token problem (check the *Make calls to Inference Providers* permission).

## Your token stays private

- On Windows the token is encrypted with **DPAPI** (`CryptProtectData`), tied to
  your Windows login, and stored in `%APPDATA%\AICodingAssistant\`.
- The app validates it against `huggingface.co/api/whoami-v2`, then **never
  shows it again** — the API only ever reports “token saved / not saved”.
  Token-shaped strings are scrubbed from chat text, activity, and errors.
- To let OpenCode work, the token is handed to OpenCode the same way
  `opencode auth login` would: via the `HF_TOKEN` environment variable for the
  OpenCode process, and merged into OpenCode’s own `auth.json`. **Remove token**
  in Settings deletes it from both places.
- The local UI server binds to `127.0.0.1` only, on a random port, and its API
  requires a fresh per-launch random key (handed only to the page it serves).
  Nothing is exposed to your network.

## Safety tips

- OpenCode **Build** mode edits files and runs commands in the folder you pick.
  Use it on projects under version control (Git) or a test folder first.
- **Plan** mode is read-only — good for “explain this codebase / draft a plan”.
- *Settings → Auto-approve* controls OpenCode permission prompts during runs.
  Turn it off if you’d rather OpenCode be more cautious (non-interactive runs
  may then stop at questions — switch back to Build defaults to proceed).
- The app only ever works inside the project folder you select.

## Requirements

| Needed | When |
| --- | --- |
| Windows 10/11 (WebView2 is preinstalled) | Always |
| Python 3.10+ | Only to *build* the exe or run from source (the built exe is standalone) |
| Node.js LTS | Only if you use the app’s “Install OpenCode via npm” button or install OpenCode that way yourself |
| Internet + Hugging Face account | Always (models are remote) |
| HF credits or a FREE model | For model calls (see pricing above) |

No local GPU, no subscriptions beyond what you choose on Hugging Face, no extra
services.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| “OpenCode not found” | Settings → **Install OpenCode via npm** (needs Node.js), or install from opencode.ai, then **Detect**. If you installed it yourself, paste its full path (e.g. `%USERPROFILE%\.opencode\bin\opencode.exe`) in Settings. |
| `opencode` still not found after npm install | Reopen the app (PATH may be stale), or set the path manually: usually `%APPDATA%\npm\opencode.cmd`. |
| 402 error on a paid model | That model/provider isn’t free and your account has no credit. Pick a **FREE** model, or add credits / upgrade to PRO at huggingface.co → Settings → Billing. |
| 401/403 on saving the token | Recreate a fine-grained token with **Make calls to Inference Providers** ticked. |
| 429 / 503 errors | Rate limit or busy provider. Wait, or switch to another model (the Models view shows which providers are live). |
| Task stops asking questions | Auto-approve is off in Settings, or the model needs clarification. Re-enable auto-approve, or give a more specific instruction. |
| Folder picker does nothing | Type/paste the full folder path into the Project box instead (e.g. `C:\Users\you\Documents\my-project`). |
| Model list says “offline list” | No internet (or Hugging Face unreachable). Reconnect and click **↻ Refresh list** for live prices. |

## For developers

Run from source (Windows, macOS, Linux):

```powershell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt   # macOS/Linux: bin/activate instead
.venv\Scripts\python -m app                    # desktop window if available, else browser
.venv\Scripts\python -m app --no-browser       # serve UI only (URL printed)
```

Tests (offline, stdlib only — fake HF API + fake OpenCode process):

```powershell
python -m unittest discover -s tests -v
```

CI (`.github/workflows/build-windows.yml`) runs the tests and builds the exe on
`windows-latest` — including a Windows DPAPI round-trip test of token storage.
Trigger it manually from the Actions tab, or push a `v*` tag.

### Layout

```
app/
  __main__.py            entry point (--desktop / --browser / --no-browser)
  desktop.py             PyWebView window (Edge WebView2) with browser fallback
  server.py              loopback HTTP server + JSON API (per-launch key)
  core/
    hf_client.py         HF router client: model catalogue, chat, token check
    opencode_runner.py   OpenCode detection, auth/config wiring, streaming runs
    service.py           app state: chat, models, activity, tests, install
    secret_store.py      DPAPI (Windows) / keychain / dev fallback storage
    settings.py          non-secret settings (%APPDATA%\AICodingAssistant)
    redact.py            token scrubbing for everything user-visible
  ui/                    index.html · app.css · app.js (no build step)
launcher.py              PyInstaller entry point
packaging/               PyInstaller spec
build_windows.bat        double-click Windows build + shortcuts
run.bat                  double-click run-from-source
tests/                   offline unit tests + fixtures
```

### Design notes

- **Why PyWebView + local server?** Edge WebView2 ships with Windows 10/11, so
  the window costs almost nothing (unlike bundling Chromium). Serving the UI
  from a loopback-only server with a per-launch key means one code path for the
  desktop window, a fallback browser, and headless testing.
- **Why stdlib-only core?** The backend (HF client, OpenCode runner, DPAPI,
  settings) needs nothing beyond Python’s standard library, keeping the exe
  small and the code easy to audit. PyWebView is the only runtime dependency.

## Links

- OpenCode — <https://opencode.ai/docs> · Hugging Face provider setup — <https://huggingface.co/docs/inference-providers/integrations/opencode>
- Hugging Face Inference Providers — <https://huggingface.co/docs/inference-providers> · pricing — <https://huggingface.co/docs/inference-providers/pricing>
- Create a token — <https://huggingface.co/settings/tokens>

License: MIT (see `LICENSE`).
