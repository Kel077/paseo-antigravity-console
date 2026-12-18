<p align="center">
  <img src="assets/icon.png" alt="Antigravity Console logo" width="88" />
</p>

# Antigravity Console for Paseo

![Antigravity Console for Paseo](assets/hero.png)

Multi-account management with smart auto-routing, model-aware fallback and proactive low-quota switching, quick sidebar quota popover, API cost & per-conversation analytics, artifacts browser & attachments, subagent inspection, interactive question and task cards, terminal Orchestrator settings, and built-in console themes for [Paseo](https://paseo.sh)'s built-in Antigravity provider.

Works across Paseo desktop, web, and mobile (iOS & Android), with English and Simplified Chinese (`zh-CN`) localization.

![Usage dashboard in the default Follow Paseo theme](assets/console.png)

![Accounts and settings, with Console theme set to Follow Paseo](assets/accounts.png)

![System sign-in card flagged as the same email as an added account, with one-click Hide card](assets/system-duplicate.png)

![The five console themes: Follow Paseo (default), Obsidian, Midnight Slate, Graphite Teal, and Daylight Slate](assets/themes.png)

![Artifacts browser panel](assets/artifacts.png)

![Subagents panel](assets/subagents.png)

| Interactive `ask_question` cards | Subagents in the timeline |
| --- | --- |
| ![Interactive question cards](assets/questions.png) | ![Subagent cards](assets/timeline.png) |

## Features

- **Multiple Google accounts, notes, & agent migration**
  - **Account-aware native model picker (experimental).** Drafts and live Antigravity sessions use the selected account’s cached `agy models` catalog, with reasoning levels grouped under each model. The integration wraps private Metro exports from the Paseo 0.21.5 desktop build in memory. Other builds may have different module IDs. If the export checks fail, the host list remains in use. Existing tabs refresh in place when the plugin reloads or the confirmed account changes. When switching from another provider, the Antigravity section can show the default profile before the switch. An unbound session uses workspace or global defaults on open and ignores the previous provider’s model. An implicit workspace override or ambiguous Auto choice can also fall back to the host list. Listing a model does not guarantee remaining quota.
  - On iOS and Android, an experimental adapter projects the active sheet's account into the native model sheet using the shared React Query observer, preserving the focused catalog across retained background tabs and drawer sub-pages while keeping the raw cache pristine. Ambiguous drafts or uncached accounts fall back to the host list. No extra control is displayed.
  - Add Google accounts alongside `agy`'s system sign-in using a guided browser OAuth code / redirect-URL flow.
  - Add short **notes/tags** (e.g. `Main`, `Claude only`, `Backup Ultra`) to any account, reorder account priority, choose a fixed default, **Auto (pick by strategy)**, or **Workspace default accounts**, rename accounts, sign in again, sign out (with confirmation), or remove accounts (with pre-removal active-agent & saved-file preview).
  - Switch an active agent's account mid-conversation (**immediately** or **on next session open** without interrupting a running turn, with one-click cancel for queued switches) from the composer toolbar's account item or `/account`, with inline **5H/7D remaining quota** for the active model's pool, cooldown warnings, and **model compatibility indicators**.
  - Inspect all active agents running on an account (**Agents on this account…**), jump straight to any agent, or bulk-migrate agents to another signed-in account (`Switch on next session open`, `Closed agents only`, or `Switch immediately`).
  - Inspect and recover files saved inside a profile account's isolated `HOME` (**Saved home files…**) to `~/Antigravity Console/<account>` at any time without removing the account.
  - **Hide the System sign-in card** when you manage everything through added accounts (for example, when it is signed in to the same email as one of them; the card then shows a *Same email as …* notice with a one-click **Hide card**). Hiding never signs out `agy`'s own keychain login, so the terminal `agy` CLI keeps working; agents still on it can be migrated first, and the card comes back automatically if no signed-in added account is left. Restore it anytime with **Settings → Show system sign-in card**.

- **Smart auto-routing, model-aware fallback, & proactive low-quota switching**
  - **Auto default mode** automatically selects the best eligible account for each new agent based on your chosen strategy and the model's quota pool (`Gemini`, `Argon`, or `Claude / GPT`).
  - **Proactive low-quota switching** (configurable `5%`–`20%` threshold) switches to a healthier account automatically when creating a new agent or interactively opening a session whose active pool is at or below the threshold, without interrupting a live turn.
  - Classifies failed turns into `quota` (verified rate limits), `auth` (credential/sign-in failures), `transient` (`5xx`, transient `429` capacity bursts, timeouts, network, unexpected exit), and general errors.
  - Retries temporary failures on the current account (`0–3` configurable retries), then switches to the next eligible account and sends `"Continue."` to resume automatically.
  - Three selection strategies: **Priority order**, **Most remaining quota**, or **Soonest quota reset** (spend quota that resets earliest first), plus a **Routing decision preview** in Settings and expandable decision details on timeline switch rows.
  - Exclude individual accounts from automatic switching (**Manual only**), receive gentle toast notifications when an exhausted quota pool recovers, view active per-pool cooldown countdowns on each account card, and clear cooldowns with one click (**Resume now**). Idle disconnects outside an active turn never auto-resume (quota or auth errors only record a cooldown), and non-quota/non-auth errors probe at most one backup account before releasing the first account's tentative cooldown if the backup also fails. Every retry and switch is recorded inline in the agent timeline.

- **Quick sidebar quota popover, configurable background refresh, & Paseo Usage integration**
  - Displays each account's Google AI plan (such as `Google AI Pro` or `Google AI Ultra` via `agy acp`) and remaining `5h`, `weekly`, `daily`, or `monthly` quota meters with reset countdowns. A pace marker on each meter shows where a uniform pace through the window would be, so you can see when usage runs ahead of it (hover or tap ⓘ for the explanation).
  - Configure **Background quota refresh** in Settings (`All accounts (every 15 min)`, `Active default only`, or `Manual and on-demand only`) to avoid scheduled background polling on idle backup accounts while still probing on demand during fallback or manual refresh.
  - Adds a compact **Sidebar Footer** bar showing the active default account's `5H` and `7D` remaining quota; clicking it opens a clean, **sidebar-aligned quick popover** with every account's quota, reset timers, one-click default switch, multi-account auto-routing toggle, async refresh, and a link to the full Console. On compact and mobile layouts the same overview opens in Paseo's expandable modal sheet.
  - Prefer Paseo's own usage bar? Turn off **Settings → Show sidebar usage row**. The composer toolbar items have their own switches too: **Show account**, **Show context**, **Show generation speed**, and **Show context even when Paseo displays it** (the plugin's context item steps aside by default when Paseo already shows its own context meter).
  - Registers all added profile accounts as a Paseo usage source so they appear alongside the system sign-in in Paseo's built-in **Usage** view. On Paseo `0.19+` the source refreshes only when you select **Refresh** there, like Paseo's own Antigravity card, instead of running `agy -p /usage` on Paseo's timer.

- **Usage analytics, per-session cost audit, & top conversations**
  - A GitHub-style **Daily activity** calendar covers the last year (fewer weeks on narrow screens), shaded by quartiles of your active days, with total tokens and estimated cost, active days and share, average per active day, peak day, and current and longest streaks. Hover or tap a day for its tokens, requests, and cost.
  - **Current weekly quota** opens by default. Each request is assigned to the account at its start and counted at completion against its model pool's window. The Gemini, Claude/GPT, and Argon pools each start their active cycle seven days before their own reset. Select an earlier login to use the quota snapshot cached for its email. The range shows the reset times when known and falls back to the last 7 days when no weekly window is available.
  - **Weekly quota estimate** appears in the weekly range. It combines the merged, deduplicated usage of Paseo CLI (`~/.gemini/antigravity-cli`) and the Antigravity Desktop App (`~/.gemini/antigravity`) with the quota checkpoints sampled during the cycle, then infers each pool's total value in equivalent API dollars, the remaining value, and the equivalent available tokens. It offsets the rebound after in-flight pre-charges and excludes silent usage from other devices. Early in a cycle it references a recent cycle on the same plan. With **All accounts** selected the estimates are summed and each account opens its own detail, and each account card also shows its estimated remaining and total weekly value.
  - Track total tokens (input, cached, and output), estimated USD cost, requests, output speed (`tok/s`), cache hit rate, and time to first token. Fixed ranges are **24 hours** (hourly), **7 days** (6-hour bins), and **30 days** (calendar days in the daemon's time zone).
  - Filter by **Google account email**, **conversation scope** (`All`, `Main`, `Subagents`), or **model**, including on the annual calendar. With multiple account choices, the picker follows the active login until you choose an email, **All accounts**, or **Unattributed history**. CLI and IDE requests are counted once across both stores. The sign-in timeline can also identify requests made outside Paseo, with optional read-only history from `agy-powertools`. Subagents and `/swarm` workers can inherit their parent's attribution.
  - Click a stat tile to chart that metric; hover a bar to read every metric for that period.
  - agy's automatic context compaction calls are counted in requests, tokens, and cost. Output speed is `output / (time to first token + streaming time)` everywhere in the plugin, so calls that stream for a fraction of a second no longer report inflated speeds.
  - **Model health** lists each model's requests, success rate, retries, average time to first token, average speed, cache hit rate, and a status (`Healthy`, `Too many errors`, `Too many retries`, or `Insufficient sample`) for the selected range and filters.
  - Sort the **By account** and **By model** tables by any column to see each row's share and the total. The account table compares every account in the same time window even when one email is selected. Click another row to switch, or click the selected row again to return to **All accounts**. Click a model row to filter by that model. In the weekly range, **All accounts** uses the active or default account's quota window.
  - **Top conversations** ranks the highest-cost, highest-token, or busiest conversations in the selected window. Each row shows its title, workspace, primary model, and account emails. Open a conversation to audit costs request by request (input, cache, output, speed, time to first token, cost, and flags for errors, retries, cache hit drops, model switches, and compactions), copy the filtered rows as CSV (including `account_email`), or jump directly to its active Paseo agent.
  - Built-in official token pricing for Google AI Studio, Anthropic, and OpenAI models (including scheduled rate changes and `>200K` long-context tiers). Open **API pricing** (or click any model's cost) to customize input/cached/output and `>200K` rates, add custom model keys, or reset to official defaults.

- **Artifacts browser & composer attachment source**
  - Dedicated **Artifacts** agent panel lists Markdown, code, text, and image files produced under `~/.gemini/antigravity-cli/brain` by both the main conversation and its subagents, with owner filtering, search, inline Markdown/code/image preview (images up to 2 MB, text up to 256 KB), copy path/content, **Attach to composer**, and optional text insertion.
  - Registers an **Antigravity artifact** composer attachment source so you can search recent artifacts and subagent reports across conversations and attach them directly to any new prompt.

- **Subagents & `/swarm` workers timeline cards, composer popover, workspace badges, & inspector panel**
  - Replaces raw `invoke_subagent` and `/swarm` (`action: "add"`) tool calls in the timeline with live status cards showing role, type, task preview, current tool or thinking status, step count, elapsed time, output tokens, and server-calculated cost; condenses `manage_subagents` (`list`, `kill`, `kill_all`) and `swarm` (`status`, `kill`, `model`, `title`) into one-line summaries.
  - Clicking the **Subagents** composer pill opens a live **expandable popover** listing every subagent and `/swarm` worker with status, current activity, and step/duration/cost summary, jumping straight to any worker's detail or opening the full panel.
  - Displays a live running-subagent count badge on workspace rows in the sidebar while subagents or `/swarm` workers are active.
  - Dedicated **Subagents** agent panel (split master-detail on desktop, stacked navigation on mobile) with nested hierarchy indentation, search, state filters (`All`, `Running`, `Failed`), token split bar (`Cache`, `New input`, `Output`), expandable task and Markdown report, **Insert into composer** to drop a subagent's report into the parent prompt, **Artifacts** browser with inline Markdown/text/image preview, filterable step-by-step activity log (`All`, `Tools`, `Errors`, search, `Follow` auto-scroll), and full Markdown transcript export.

- **`ask_question` summaries & native Antigravity tool renderers**
  - On Paseo `0.18.2+`, Paseo's own question card collects the answer to Antigravity's `ask_question` (ACP form elicitation). The plugin stays out of the way while it is open and then shows a compact read-only summary of each question and the chosen answer in the timeline.
  - On older Paseo versions, where `agy acp` prints the choices as a plain-text `- [1] ...` list and ends the turn, the plugin renders an interactive choice card instead: single-select radios, multi-select checkboxes, multi-question tabs, `Recommended` badges, custom `Other` free-text input, **Skip**, and **Edit in composer**, with a workspace badge and a Command Center shortcut (`Jump to pending Antigravity question`). It hides the duplicate list and sends the reply as a chat message.
  - Renders each `update_steps` call as a compact expandable progress row (collapsed by default to avoid timeline spam, click to inspect the snapshot) and adds a live **Tasks** composer pill (`done/total`) with the latest confirmed checklist popover.
  - Condenses `schedule`, `run_workflow`, and `send_message` tool calls into compact expandable summary rows.

- **Orchestrator planner & executor for the terminal `agy` CLI**
  - Choose Antigravity Orchestrator's **Planner** and **Executor** models and reasoning effort (saved to `~/.gemini/antigravity-cli/settings.json`) or apply one-click **Quick presets** (`agy default`, `Max quality`, `Balanced`).
  - These roles only apply to the terminal `agy` CLI. Paseo agents run on `agy acp`, which (verified on `agy` 1.5.27) ignores this setting and always uses the chosen Orchestrator model's built-in planner and executor; to change the pair in Paseo, pick **Orchestrator (Neon)**, **(Carbon)**, or **(Argon)** in Paseo's model picker. Fallback quota routing for Orchestrator agents follows those built-in roles as well.

- **Composer toolbar: account, context, and generation speed**
  - Three items sit in the toolbar below each Antigravity agent's composer. Paseo moves them into its overflow sheet when the toolbar is too narrow.
  - **Account** shows the agent's account and the lowest remaining quota of the current model's pool. Its popover switches accounts (with pool quota, cooldowns, and model compatibility).
  - **Context** shows `used / ceiling · %`, where the ceiling is agy's compaction limit for the session (512K on current models). Its popover breaks the context down by category (chat messages, tools, rules, the Paseo-injected system prompt, and so on), warns when the context approaches the compaction limit, notes when a compaction has happened and usage will refresh after the next call, and counts compactions in the conversation.
  - **Generation speed** shows the latest call's `tok/s`. Its popover compares the latest call with the conversation average, draws the last 20 calls as two lines (speed and cache hit rate), shows average, peak, and time to first token, the conversation's calls, tokens, and estimated API cost, and an estimate of whether the prompt cache is still active. **More stats** adds per-model calls, model time versus tool and wait time, tool steps, compactions, and subagent totals. **Conversation bill ›** opens the console straight on that conversation's request-by-request audit.

- **Built-in console themes**
  - The console follows Paseo's own palette by default (**Follow Paseo**). The last row of **Settings** offers five themes: **Follow Paseo** (default, uses Paseo's active palette), **Obsidian** (neutral dark, indigo accent), **Midnight Slate** (blue-gray dark, blue accent), **Graphite Teal** (graphite dark, emerald accent), and **Daylight Slate** (clean light, blue accent).
  - Persisted on the daemon and scoped strictly to Antigravity Console without changing Paseo's global appearance theme.

## Where to Find Everything in Paseo

| Surface | Entry / Action | Purpose |
| --- | --- | --- |
| **Screen & Settings** | **Command Center** → `Antigravity Console`, **Settings → Antigravity Console**, or **Console** inside the **Sidebar Footer** popover | Full console: Usage, Top conversations & API pricing, Accounts grid, Fallback, terminal Orchestrator, and visibility settings |
| **Sidebar Footer** | Click the `5H / 7D` quota row | Quick multi-account quota popover, one-click default switch, and auto-routing toggle |
| **Command Center** | `Refresh Antigravity quotas`, `Open Antigravity artifacts`, `Jump to pending Antigravity question` (`⌘K` / `Ctrl+K`) | Re-check sign-in/quota across accounts, open the current agent's Artifacts panel, or jump to an agent waiting on `ask_question` |
| **Draft Composer** | **Account** selector | Pick `Auto` or a specific Google account (with live 5H/7D quota & notes) for a new agent |
| **Composer Attachments** | **Antigravity artifact** attachment source | Search and attach recent brain artifacts or subagent reports to any prompt |
| **Agent Composer Toolbar** | **Account**, **Context**, **Generation speed** | Switch account (with pool quota & model compatibility), inspect the context breakdown and compaction state, or read call speed, cache state, and session cost (each can be hidden in Settings) |
| **Agent Composer Pills** | **Tasks**, **Subagents** | View the live task checklist or open Subagents |
| **Agent Panels** | **Artifacts**, **Subagents** | Browse main & subagent Markdown/code/image artifacts, or inspect subagent runs |
| **Slash Command** | `/account [name or number]` | List accounts with notes & remaining quota, or switch the current agent |
| **Workspace Sidebar** | Running subagents badge | Shows active subagent count per workspace |
| **Agent Timeline** | Subagent cards, Question cards, Compact task progress rows, Compact tool rows, Fallback notes | Live subagent status, `ask_question` summaries (interactive forms on Paseo before `0.18.2`), collapsible `update_steps` progress, condensed `schedule`/`run_workflow`/`send_message`, and retry/switch audit rows |

## Install

Requires **Paseo daemon `>=0.19.0`** (**Paseo app `>=0.20.0`**) and the **Antigravity CLI** (`agy` `1.5.13` or later; terminal Orchestrator planner/executor settings require `1.5.14`) on the daemon host. Tested on macOS daemon hosts; client UI runs on macOS, web, iOS, and Android.

From the Paseo plugin registry (or **Settings → Plugins** inside Paseo):

```bash
paseo plugin add kel077/antigravity-console
```

Or directly from GitHub:

```bash
paseo plugin add git:Kel077/paseo-antigravity-console
```

Then open **Antigravity Console** from the Command Center (or click the quota meters in the sidebar footer) and choose **Add account**.

## How It Works & Data Access

Paseo launches `agy` for every Antigravity agent. This plugin hooks those launches on the daemon host:

- **Profile isolation**: Each added account gets its own `HOME` under `~/.paseo/plugin-data/antigravity-accounts/profiles/<id>/`. Top-level entries symlink back to your real home folder so agents still see your files and tools, while `agy` stores only that account's file-based sign-in inside the profile instead of the system keychain. Conversation directories link back to `~/.gemini/antigravity-cli`, so all accounts share conversations and agents can switch accounts mid-thread. If credentials ever land outside a profile, the plugin disables that profile to protect the system sign-in.
- **Settings sync**: Before launching on an added account, the plugin atomically copies `~/.gemini/antigravity-cli/settings.json` into the profile. Orchestrator choices write the `orchestrator` field of `~/.gemini/antigravity-cli/settings.json`, which only the terminal `agy` CLI reads.
- **Safe file recovery**: Files an agent creates directly inside a profile `HOME` can be recovered anytime (or automatically during account removal) to `~/Antigravity Console/<account name>`. When the profile and recovery folders are on different filesystem volumes, recovery copies files while preserving the originals in place, and account removal cleans up verified unchanged entries without following symlinks.
- **System sign-in detection** runs when a turn starts and when you refresh usage. The daemon checks the single active Antigravity login item read-only, using macOS Keychain (service `gemini`, account `antigravity`), Linux Secret Service (service `gemini`, username `antigravity`), or the file `~/.gemini/jetski-standalone-oauth-token`. It extracts only the email address, immediately zeroes the credential byte buffers it handles, and caches the email lookup for three seconds. The reader never enumerates keychain entries or retains, logs, or transmits OAuth tokens. If the lookup is unavailable, it falls back to agy's login logs and previously observed account information.
- **Usage history** opens the conversation databases under `~/.gemini/antigravity-cli` and `~/.gemini/antigravity` (IDE) read-only and deduplicates shared requests by conversation and response ID. When present, the reader also consults `account-timeline.json`, `accounts.json`, and `quota-samples.json` under either directory's `plugin_data/agy-powertools/`. These optional files are read-only. Turn records and parent conversations supply explicit account assignments. Other system requests use the email observed at the request time. An unidentified profile uses its own identity until its email is known. With several known emails, earlier requests without reliable evidence appear under **Unattributed history**.
- **Local storage** defaults to `~/.paseo/plugin-data/antigravity-accounts/`. Alongside the account list, status cache, and custom pricing (`pricing.json`), `conversation-accounts.json` records account assignments within conversations. `account-timeline.json` stores observed sign-in changes, caches each email's quota groups, plan, and check time, and records the in-cycle quota checkpoints that support weekly capacity estimates. Both attribution files are written atomically with owner-only permissions (`0600`).
- **CLI operations and network access.** Quota (`agy -p /usage`), plans (`agy acp`), model lists (`agy models`), and sign-in run the local `agy` binary on the daemon host. The plugin makes no external network requests of its own. agy communicates with Google. Context meters, subagent transcripts, and artifact previews read CLI data under `~/.gemini/antigravity-cli`. Artifact previews check for symlinks and limit text to 256 KiB. On Paseo before `0.18.2`, submitting or skipping an interactive question card sends that reply to the agent through Paseo.

> **Notice on Google Terms of Service:** This plugin invokes the local Antigravity CLI (`agy -p /usage`, `agy models`, `agy acp`) and manages multiple `ANTIGRAVITY_HOME` profiles on top of Paseo. Using third-party harnesses or multi-account automation with consumer Google AI plans may violate Google's Terms of Service and could result in account restrictions or suspension; use at your own risk. Independently, you can set **Background quota refresh** to **Active default only** or **Manual and on-demand only** in Settings to control scheduled background CLI checks on idle backup accounts.

See [OVERVIEW.md](OVERVIEW.md) ([简体中文](OVERVIEW.zh-CN.md)) for the full listing summary and known limits.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin install "$PWD" --id antigravity-accounts   # install from local checkout
paseo plugin reload antigravity-accounts                # reload after edits
paseo plugin logs antigravity-accounts                  # inspect daemon-side logs
```

The plugin uses only runtime modules supplied by Paseo (`react`, `react-native`, `@tanstack/react-query`, `zod`, `@getpaseo/plugin`), so it has zero runtime `dependencies` and no build step. Running `npm test` requires Node.js `>=22.15` (for native `module.registerHooks`).

## License

[MIT](LICENSE)

Antigravity is a trademark of Google LLC. This project is independent and is not affiliated with or endorsed by Google or Paseo.
