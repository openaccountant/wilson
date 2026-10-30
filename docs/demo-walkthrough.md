# Wilson demo walkthrough

A ten-step tour of the dashboard on a throwaway sandbox. Everything you see is fake: every merchant, account and
amount says **FAKE … (dummy)**, and it all lives in a scratch folder that `bun run demo:down` deletes. Chat runs on a
local model (Granite 4.1 3B through Ollama), so nothing leaves your machine.

**Start it** (from the CLI repo): `bun run demo:up`, or `bun run demo:up --auth` to try step 9. It prints the URL.
**Stop it:** `bun run demo:down`.

The story: one person, three accounts (checking, savings, a rewards card), six months of pay, rent, groceries, dining
and subscriptions, three budgets and an emergency-fund goal. A few charges are not categorized yet, and four
low-confidence guesses are waiting for you in Review. The dates move with today, so "this month" always has data.

1. **Look around.** Open http://localhost:PORT (with `--auth`, sign in as `sandbox-admin`, password
   `sandbox-only-not-a-secret`). **Overview** shows this week, a heatmap of daily spending against your budgets, your
   streak, the budget countdown, the savings rate and a cash forecast. Every figure comes from the rows in
   **Transactions**.
2. **See where the money goes.** Scroll **Overview** to **Spending by category** and click **Dining**. You get the
   merchants behind it, this month against the last twelve, and a link to every Dining charge.
3. **Import a statement.** In **Transactions**, click **Import statement**, drop or pick
   `e2e/fixtures/fake-statement.csv` from the repo, choose **FAKE Everyday Checking (dummy)** as the account and click
   **Import to database**. Three **FAKE E2E** rows arrive (their dates are fixed, so search for `E2E` to find them).
4. **Fix a category.** In **Transactions**, find **FAKE Hardware Hut (dummy)** (it says *Uncategorized*). Pick
   **Home** in its Category menu. It saves straight away and gets a **verified** badge: you checked it, not a model.
5. **Work through Review.** Open **Review**. Wilson guessed a category for four charges but was not sure (the
   percentage is its confidence). Click **Confirm** on *FAKE Noodle House* (Dining). For *FAKE Mystery Vendor 42*, pick
   a better category in **Correct…** and click **Apply**.
6. **Ask Chat a question.** Open **Chat** (click **Not now** if it offers to download an in-browser model) and ask:
   *How much did I spend on dining this month?* Wilson looks it up with a tool and gives the same figure as the Dining
   drill in step 2. The sidebar already holds one chat: that is `demo:up` checking Chat works. If the model went
   idle, the first answer takes about 30 s; after that it takes a few seconds.
7. **Approve a write.** Click **+ New Chat**, then ask: *Set my Dining budget to 300 dollars a month.* Wilson does not
   change anything on its own: a card shows the exact change (`category: Dining, monthlyLimit: 300`). Click
   **Approve**, then see **Budgets vs Actual** on **Overview** say $300. Ask again and click **Deny** to see that
   nothing changes.
8. **Pull the kill switch.** Click **Agent access** (bottom left) or open **Settings → Agent access**, and turn it off
   (it asks you to confirm). Ask Chat anything: it answers that Agent access is off and that nothing was read or
   changed, and no model is called. Turn it back on in **Settings → Agent access**.
9. **Viewer vs admin** (needs `--auth`). In **Settings**, click **Logout**, then sign in as `sandbox-viewer` (same
   password). You can read everything, but categories are plain text, and **Import** and **Add account** are greyed
   out and say they are admin-only. Log out and back in as `sandbox-admin` to change things again.
10. **Phone width.** Make the window about 390 px wide (or use your browser's device toolbar). Swipe the tab bar
    sideways to reach every tab; nothing on the page scrolls sideways, and the Accounts totals stack one per row.

**Good to know:** Chat runs on a 3-billion-parameter model on your laptop. It is fast and private, but it can still
get things wrong. Start a **+ New Chat** for each new task: in a long conversation it may answer from what was said
earlier instead of looking the data up.

**Outside agents:** to show an AI agent using Wilson through WebMCP or an MCP client (with grants, approval cards
and the Activity log), follow [the WebMCP booth demo script](demo-webmcp-script.md).

When you are done: `bun run demo:down`. It stops the dashboard and deletes the sandbox folder.
