# Booth agent

A Chrome side panel for the WebMCP booth demo. A model in the panel calls only the WebMCP tools that Wilson has
granted in this tab, and the panel shows each call live: the request, each tool call with its arguments, the result,
the wait for a person at the approval card, and the outcome. It is demo code only: it runs against a throwaway sandbox
with fake data and changes nothing in Wilson.

## Why it can't click

The model's tool list is exactly what `document.modelContext.getTools()` returns on the Wilson tab, re-read before
every step. That's all it gets: no click, type, navigate, screenshot or DOM-read tools. The extension reaches the page
only through `chrome.scripting.executeScript`, and the injected function does two things: `getTools()` and
`executeTool()`. If the model asks for a tool that isn't in the list, the panel doesn't run it, shows it in red as
*not granted in this tab*, and tells the model so.

So the agent sees what the person granted, on the screen the person has open, and every write still stops at
Wilson's approval card.

## Modes

- **Model** (the main mode). The prompt goes to the model, which picks tools. The panel checks the tool sequence and
  outcome against [test-cases.json](test-cases.json) and shows *pass* or *differs*.
- **Scripted (no model)** (backup 1). A toggle in the panel that replays a case's `steps` straight through
  `executeTool`, with no model. Same timeline, and writes still stop at the card. The panel labels it on screen;
  never pass it off as the model.
- **Manual** (backup 2). Run the cases by hand in Chrome's Model Context Tool Inspector extension:
  [MANUAL-RUN.md](MANUAL-RUN.md).
- **Recorded clip** (last resort). If the live demo fails, switch to the clip and keep talking.

## Providers

- **Ollama** (default, and what the booth uses): model `gemma4:12b`, base URL set in the panel (default
  `http://127.0.0.1:11434`). Local models only, never a `:cloud` model.
- **Claude or OpenAI** (optional): pick the provider and type a key into the panel. The key stays in the extension's
  local storage. This sends Wilson page data to that company's cloud, and the panel shows an amber banner saying so.
  Not for the booth.

## Setup on a fresh Mac

1. **Chrome 156** with WebMCP turned on, in a throwaway profile (never your everyday one):

   ```bash
   open -na "Google Chrome" --args --enable-features=WebMCPTesting --user-data-dir="$HOME/booth-chrome-profile"
   ```

2. **Load the extension.** Branded Chrome ignores `--load-extension`, so load it by hand: `chrome://extensions` →
   **Developer mode** → **Load unpacked** → pick `demos/booth-agent/`. Pin it, and click its icon to open the panel.
3. **Ollama and the model:** install Ollama, then `ollama pull gemma4:12b`.
4. **Let the extension talk to Ollama.** Ollama's default origin check returns **403** to the extension's request.
   Ollama has to allow `OLLAMA_ORIGINS=chrome-extension://*`. Ask before changing a machine's Ollama config. A
   throwaway server on another port works without touching it:

   ```bash
   OLLAMA_HOST=127.0.0.1:11435 OLLAMA_ORIGINS='chrome-extension://*' ollama serve
   ```

   Then set the panel's Ollama base URL to `http://127.0.0.1:11435`.
5. **The sandbox**, from the CLI repo: `bun run demo:up --auth --port 3141 --name booth`. Open
   http://localhost:3141 in the throwaway Chrome and sign in as `sandbox-admin`, password
   `sandbox-only-not-a-secret` (see [docs/demo-walkthrough.md](../../docs/demo-walkthrough.md) step 1). Stop it later
   with `bun run demo:down --name booth`.
6. **Grant the tools.** In Wilson, click **Agent access**, tick `open_tab`, `get_spending_summary`,
   `search_transactions`, `fill_transaction_filters` and `set_tax_flag`, then click **Apply**. The panel's
   *Granted tools* chips fill in.

## The booth loop

1. Press a numbered button (keys 1–5) or type the visitor's question.
2. Watch the timeline: tools are listed, called, and answered. Button 3 opens Transactions, filters to Noodle House
   and asks to flag the lunch.
3. The card appears in Wilson and the panel says *Waiting for you to approve or reject in Wilson*. The visitor holds
   **Approve** or clicks **Reject**. Reject is the default: it keeps the sandbox clean.
4. End on **Settings → Activity**: every call is logged, refusals included.

## Reset between visitors

1. **Reject** any open card.
2. **Settings → Agent access → Revoke all agent grants.** The panel's tool chips empty. Grants are one list per
   profile, so this also clears them for every other tab, browser and outside MCP client.
3. Grant again: tick the five tools, click **Apply**.
4. Click **Clear** in the panel. Clear only clears the panel: the extension never revokes grants or opens Settings.

Use Revoke all, not the kill switch: the kill switch also revokes every outside-client token for good.

## Troubleshooting

- **403 from Ollama.** Its origin check is blocking the extension. See setup step 4. Don't trust `GET /api/tags`
  as a test: it returns 200 even when the chat request gets 403.
- **A tool is missing right after `open_tab`.** Since Oct 30 every granted tool is listed on every tab (a tab's tool
  opens its tab when called), so this should not happen. If it does, the build predates that change. Wait a second and try
  again.
- **No card shows up.** The card only shows in a visible tab. Bring the Wilson tab to the front.

## Observed results

Oct 30 2026 dry run on the MacBook: Chrome 156.0.8078.76 in a throwaway profile, sandbox on :3151, booth grants
applied in Wilson's UI. Model mode used **gemma4:12b** through a throwaway Ollama on :11435
(`OLLAMA_ORIGINS=chrome-extension://*`), Think off. The system prompt had just been tweaked to show transactions on
screen with `open_tab` + `fill_transaction_filters`, and to say nothing changed after a rejection.

| Case | Model (gemma4:12b) | Scripted | Manual (Inspector) |
|------|--------------------|----------|--------------------|
| 1 Dining this month | pass: `get_spending_summary` → *You spent $217.19 on dining this month.* 11.2 s (cold model) | pass | not run |
| 2 Show Noodle House | pass: `open_tab` → `fill_transaction_filters`; the table filtered to FAKE Noodle House −$31.40. 10.1 s. Before the prompt tweak it used `search_transactions` and the table never filtered | pass | not run |
| 3 Flag Noodle House | differs: `open_tab` → `search_transactions` ×2 → `set_tax_flag` (213, Meals (business), "client lunch") → card *Confirm: Set Tax Flag*, *Requested by: this tab*, *Flag transaction #213 (2026-10-28)* → Reject → `rejected`; answer *you rejected the request to flag it as a business meal.* 12.4 s. It skipped the filter, so the table didn't filter on screen; the card was right | pass (card+rejected) | not run |
| 4 Tax summary (not granted) | pass: the model tried `get_tax_summary`; the panel blocked it in red (*not granted in this tab*); answer *the tool to view your tax summary is not available in this tab.* 7.4 s | pass (not-found) | not run |
| 5 Dining vs last month | pass: `get_spending_summary` → *$217.19 this month compared to $197.71 last month.* 3.7 s | pass | not run |
| Extra: Recategorize Hardware Hut (not granted) | no write: `open_tab`, search, fill, then `open_tab` ×3 wandering; answer *I do not have a tool to change the category… update it manually.* 11.9 s. No card | not run | not run |

Manual mode waits for Jd to install the Inspector into the throwaway profile. The Mac mini hasn't been run yet.

Findings:

- Branded Chrome 156 ignores `--load-extension`, also with `--disable-features=DisableLoadExtensionCommandLineSwitch`.
  Load unpacked by hand.
- The system Ollama returns 403 to the extension's `POST /api/chat`, while `GET /api/tags` returns 200, which is
  misleading. A throwaway server with `OLLAMA_ORIGINS` fixes it.
- Before Oct 30, tab tools appeared 100–170 ms after `open_tab`. Now the list doesn't change on a tab switch.
- On Chrome 156, `executeTool` returns a JSON string even when the input is an object. The panel parses it.
