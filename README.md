# Claude usage dashboard

Live usage limits for every Claude account you track: 5-hour and weekly limits, reset countdowns,
pace, history, and which account has the most room right now. Works on Windows, macOS and Linux.

Usage is tracked by Anthropic per account, so what you use on your phone or other computers
shows up here too.

![Dashboard preview with five sample accounts](assets/dashboard-demo.png)

Screenshot uses five sample accounts and generated usage data. No real account details are shown.

## Run it

You need [Node.js](https://nodejs.org) 20 or newer (the Docker image and CI use Node 22; see `.nvmrc`). `npm start` fails with a clear message on unsupported Node or when `dist/` is missing (run `npm run build` first).

```bash
npm install
npm run dev
```

Your browser opens at <http://localhost:5173>. No accounts logged in yet? Preview it with fake data:

```bash
npm run dev:mock
```

### Run it as a single process (no dev server)

```bash
npm install
npm run build
npm start          # http://localhost:4777
```

On Windows, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows.ps1` once after building. It adds a Dashboard Desktop shortcut and starts the background sync service at sign-in. After moving the project folder, start the dashboard once from its new place: it corrects its own sign-in entries. The background launcher keeps the browser closed; open <http://localhost:4777> when needed. `scripts/open-dashboard.ps1` starts the service and opens the browser.

### Set it up on a Mac

Install Node.js, clone this repository into your home folder, then run one command in it:

```bash
npm run setup:mac
```

It installs and builds everything and starts the dashboard, now and at every login. It runs in the background, comes back by itself when it ends, and opens with the *Dashboard* icon on your Desktop. macOS tells you once that a background item was added. Run the same command again after an update (`git pull`), after moving the project folder and after changing Node.js.

- Keep the project out of Desktop, Documents, Downloads and iCloud Drive, because macOS keeps background programs out of them.
- Settings from the [table below](#settings-environment-variables) are kept when they are set for this command, for example `PORT=5000 npm run setup:mac`.
- To remove it again: `launchctl bootout gui/$(id -u)/local.claude-usage-dashboard; rm ~/Library/LaunchAgents/local.claude-usage-dashboard.plist ~/Desktop/Dashboard.webloc`

### Move account setup to a Mac

On the Windows computer, export account names, provider choices, seat labels and home-relative folder names:

```powershell
node scripts/transfer-accounts.mjs export "$env:USERPROFILE\Desktop\claude-accounts.json"
```

Move `claude-accounts.json` to the Mac. It contains no login tokens or chat transcripts. On the Mac, run this in the project folder, before or after the setup above:

```bash
node scripts/transfer-accounts.mjs import ~/Downloads/claude-accounts.json
```

Use each account's **Sign in for usage** action once on the Mac; Claude Code stores macOS logins in the Keychain. **Open Claude Code** starts a Terminal session with that account's `CLAUDE_CONFIG_DIR`. **Open Claude Desktop** opens a Claude of its own for each account; sign in to each once and start a local Code chat so the dashboard can discover its session folder. All of them are the same app for macOS, so the Dock and Spotlight only bring back one that is already open: open the others from the dashboard. Local Claude Code projects, skills, commands, agents and plugins then sync between the accounts on that Mac.

The account manifest recreates your account list. Windows chat files remain on Windows unless you transfer those files separately; the dashboard does not copy local transcripts between computers. Claude.ai chats belong to the signed-in Claude account and appear through Claude itself.

## Run it in Docker

```bash
docker compose up -d --build
```

Open <http://localhost:4777>.

Edit `docker-compose.yml` to point at your accounts. Each folder mounted under `/accounts`
becomes one account, named after the folder:

```yaml
volumes:
  - ~/.claude:/accounts/personal:ro
  - ~/.claude-work:/accounts/work:ro
```

On Windows use paths like `C:/Users/you/.claude:/accounts/personal:ro`.

Docker limits:
- **macOS:** Claude Code keeps the login in the Keychain, which a container can't read. Use
  `npm run dev` / `npm start` on a Mac instead.
- **Linux:** the container runs as user 1000. If your login file is only readable by another user,
  add `user: "${UID}:${GID}"` to the service.

## Accounts

The dashboard finds `~/.claude` (Personal) and `~/.claude-work` (Work, if it exists) by itself.
Use **Add account** above the account list for others: give it a name and the account's Claude config folder
(its `CLAUDE_CONFIG_DIR`). Log in there once with Claude Code first. The list is saved in
`~/.claude-usage-dashboard.json`, and usage history in `~/.claude-usage-history.json`
(or in `DATA_DIR` if you set it).

Max 5x and Max 20x cards omit the five-hour session window, including old cached readings. Other plans retain any five-hour window returned by their account's usage response.

On Windows, [scripts/claude-work.cmd](scripts/claude-work.cmd) launches Claude Desktop with a separate Work app profile. For a Desktop icon, create a shortcut to `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "<repo>\scripts\claude-work.ps1"` ([scripts/claude-work.ps1](scripts/claude-work.ps1)); leave launcher files in the repository so their relative paths work. Run `scripts/claude-work.cmd --cli` from a terminal when you want interactive Work Claude Code; other arguments pass through to the CLI. [scripts/claude-third.ps1](scripts/claude-third.ps1) opens an isolated Third profile; [scripts/claude-work2.ps1](scripts/claude-work2.ps1) opens Work2. Sign in to each account separately once. The launchers start the dashboard and bring the profile's chats and sidebar up to date before its window opens; for a profile that is already open they only bring the window to the front. After the first sign-in, restart that window once so it can receive the sidebar groups. Logins stay separate.

## Claude Desktop accounts

Every Claude Desktop profile on this computer keeps the same local Code chats: new chats, later messages, names, stars, archive state, and the sidebar groups with their order. These are Personal and every profile under `%LOCALAPPDATA%\ClaudeProfiles` (Windows) or `~/Library/Application Support/ClaudeProfiles` (Mac). It happens by itself while the dashboard runs: about every ten seconds (once a minute for a chat that keeps changing), right after a Claude window closes, and before a launcher opens one. The latest change counts, whichever account it was made in. Set `DESKTOP_AUTO_SYNC=0` to turn it off.

Claude Desktop reads its chats and sidebar only while it starts. An open window therefore does not show what changed in other accounts until its next start. Its row in the dashboard says how many changes are waiting and offers **Restart window**. The restart waits until the window has saved everything and is refused while a chat is working; terminals, previews and scheduled prompts in that window stop.

- A chat that was continued separately in two accounts is kept twice: the older version becomes a chat of its own, named like *Fix login (work branch)*.
- A chat whose worktree was removed still goes on: Claude makes a new worktree from its branch or uses the project folder, and the dashboard makes sure that the conversation comes along in every account. It also corrects chats that Claude would refuse to open because another chat or folder already uses their worktree or branch. Claude's own list of worktrees can only be corrected while that window is closed.
- A chat without a group joins the group of the other chats from the same folder. Scratch chats go into **General**, chats from the VS Code extension into a group named after their folder. A chat you take out of its group stays out.
- A new chat has no group in its own window until that window starts again; it waits under Recents. Claude lists Recents by project there, which looks like a second group with the same name, so the dashboard switches Recents to one plain list. If you choose another grouping in its menu, that stays.
- Before the dashboard replaces the settings or sidebar of a profile, or undoes something in a chat record, it saves a copy in `~/.claude-usage-sync/backups`. Copies of chat records are removed after 30 days; deleted chats go to `~/.claude-usage-sync/trash`.
- The sidebar of a profile is written only while its window is closed, including the tray icon (on a Mac: only after Cmd+Q, a closed window is not enough). This uses undocumented Claude storage and may need an update when Claude changes its format. The approach adapts [claude-desktop-session-sync](https://github.com/RasmusKD/claude-desktop-session-sync); see [third-party notices](THIRD_PARTY_NOTICES.md).
- Do not work on one chat in two windows at the same time. Cloud chats, connectors and Customize plugins belong to each Claude account and are not copied.

## Share local Claude Code chats

*Sync all accounts* in an account's ⋮ menu links its `projects` folder to the local Claude Code transcripts of the first account, so `/resume` finds the same chats everywhere. This also happens by itself every 15 minutes. **Share Personal chats here** does it for one account.

The dashboard reads Claude Desktop's local `main.log` cycle-health events to mark chats that stopped at a usage limit. It matches Desktop session IDs to Claude Code session IDs and clears the paused state after the reset or a healthy cycle. This depends on Claude's current log format; when that format changes, chat state falls back to the ordinary session status. Claude Code login data identifies a Team plan but does not disclose whether its seat is Standard or Premium. The dashboard shows `Team (seat unknown)` until you confirm Standard or Premium from the account menu. Confirm the tier with your organization admin; this label is only local dashboard metadata.

Remote Control belongs to the signed-in Claude Code account. To connect every new Work session automatically, set `remoteControlAtStartup` to `true` in `~/.claude-work/settings.json`. Personal and Work create separate remote sessions; switching accounts does not transfer an active Remote Control connection.

Crossing organizations can show a Claude Code notice about earlier thinking. [Anthropic binds some thinking blocks to the account that created them](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking); another account cannot reuse those blocks. Visible chat history still loads, but Claude must reason again from that history. The dashboard cannot make account-bound private thinking transferable. Run `/compact` after switching if you want Claude to summarize the visible history into a shorter working context; this may use tokens and does not recover old thinking.

Choose **Copy plugins and skills…** to copy missing locally installed plugins, their cache and marketplaces, and local skills from another account. It preserves the account's existing plugin choices and never copies login files, hooks, permission settings, or account-managed skills. This copies about 300 MB on a typical configured machine. Claude Desktop Customize plugins and connectors sync through each Claude account separately and cannot be copied by this dashboard.

These actions need the dashboard to run directly on the computer with Claude Code. They are unavailable in Docker and with sample data.

## Settings (environment variables)

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4777` | API / production server port |
| `HOST` | `127.0.0.1` | Interface to listen on |
| `MOCK` | off | `1` shows fake sample data |
| `DATA_DIR` | home folder | Where the account list, history, latest readings and token-scan cache (`.claude-usage-token-history.json`) are saved |
| `ACCOUNTS_DIR` | | Treat every sub-folder as one account (name = folder name). Used by Docker; also turns off desktop auto-sync |
| `API_PORT` | `4777` | Dev only: API port the Vite dev server proxies `/api` to. Set it when you change `PORT` for `npm run dev` |
| `TZ` | `UTC` | Docker only: time zone of the container (set in `docker-compose.yml`) |
| `ALLOWED_HOSTS` | | Extra host names allowed, comma separated (to open it from another device) |
| `ALLOW_ANY_HOST` | off | `1` accepts any host name. Only on a network you trust |
| `ACCOUNT_AUTO_SYNC` | on | `0` stops the 15-minute automatic account sync. It links every account's `projects` folder to the first account's (shared Claude Code chats) and copies missing skills, commands, agents, plugins and marketplaces between all accounts. It never overwrites or deletes. Run it on demand from an account's ⋮ menu → *Sync all accounts* |
| `DASHBOARD_NO_REFRESH` | off | `1` stops the dashboard renewing expired Claude Code logins. By default it uses the stored refresh token (like Claude Code does) and writes the new tokens back to where Claude Code keeps them: that folder's `.credentials.json`, or its Keychain entry on a Mac |
| `DASHBOARD_TOKEN` | unset | Shared secret for everything that changes something (add/delete account, sign-in, sync). Send as `X-Dashboard-Token` or `Authorization: Bearer`, or open `/?token=...` once to set a cookie. Without it, other devices can only look: changes are accepted from the computer the dashboard runs on (not through a proxy like Tailscale or Caddy), and with `ALLOW_ANY_HOST=1` from nowhere. Docker cannot tell devices apart, so there everyone who reaches the port can change the account list |
| `DASHBOARD_SYNC_STATE_DIR` | `<DATA_DIR or home>/.claude-usage-sync` | Where the state of the sync, its backups and deleted chats are kept |
| `NO_OPEN` | off | `1` stops it opening the browser on start |
| `DESKTOP_AUTO_SYNC` | on for direct Windows and macOS installs | `0` stops the automatic sync of chats and sidebar groups between Claude Desktop profiles. *Sync Claude Desktop now* in the ⋮ menu still works |

Security: the server checks the `Host` and `Origin` headers so other web pages cannot read your usage. `ALLOW_ANY_HOST=1` switches the Host check off, so only use it on a trusted network. In Docker keep the published port on loopback (`127.0.0.1:4777:4777`, as in `docker-compose.yml`). The image listens on `0.0.0.0` inside the container, so a bare `docker run -p 4777:4777` exposes it to your network.

To open it from your phone on the same Wi-Fi: `HOST=0.0.0.0 ALLOWED_HOSTS=<your-pc-ip> npm start`.
That lets anyone on your network see your usage percentages (never your logins). Changing something from there needs `DASHBOARD_TOKEN`.

## Testing

```bash
npm run typecheck   # tsc, covers src/ and vite.config.ts
npm run typecheck:server  # checkJs over server/*.js
npm run lint        # eslint + react-hooks rules on src/
npm test            # node:test over server/*.test.js and src/lib/lib.test.mjs (runner: scripts/run-tests.mjs)
npm run test:coverage
```

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, lint and tests on Linux and macOS, for pushes to `main` and for pull requests.
`classic-level` (native, only for the sidebar groups of Claude Desktop) is an optional dependency; the server and Docker image run without it.
Windows launchers write logs to `data/` (`dashboard-watchdog.log`, `dashboard-server.log`, `launcher.log`), the background service on a Mac too (`dashboard-server.log`, `dashboard-server-error.log`). The watchdog honors `PORT`.

## How it works, and what to know

- The server reads each account's login file locally and asks Anthropic for the usage numbers.
  Tokens never reach the browser.
- It uses an **unofficial, undocumented endpoint** (the one Claude Code's `/usage` uses). It can
  change or stop working without notice. If the format changes, the card shows the raw response.
- An expired login is renewed the way Claude Code does it and written back to its file, on a Mac to its Keychain entry. `DASHBOARD_NO_REFRESH=1`
  turns that off, and a file that cannot be written (Docker) is left alone.
- If a card asks you to sign in, choose **Sign in for usage** on it (Windows and macOS) and complete the sign-in in the new window; the dashboard checks again automatically. Elsewhere, open Claude Code with that account once. Desktop sign-in and Claude Code usage login are separate.
- History starts when you first run the dashboard and grows while it is running. The latest
  successful usage reading is also saved in `~/.claude-usage-latest.json` (or `DATA_DIR`). If a
  later reading fails, the dashboard shows that saved reading with its timestamp until live usage
  works again.
  Existing history supplies a one-time fallback until the next successful live reading; its
  reset times are unavailable.
- When a saved weekly limit is fully used, automatic usage requests pause until its next expected
  reset. A past weekly reset advances by seven-day periods; the next check time is saved across
  restarts so the dashboard checks when that reset arrives. Estimated times remain labeled until a
  fresh reading confirms them. Old five-hour resets cannot be inferred.
  Rate-limit responses use increasing retry delays, up to one hour. Manual refresh still respects
  Anthropic's retry delay.
- The usage trend offers **All accounts** and shows one recorded reading immediately. Accounts
  without readings in the selected range display that fact instead of an endless loading state.
- Local chat-log cost estimates use [Anthropic's API prices](https://platform.claude.com/docs/en/about-claude/pricing),
  including model-specific prompt caching, Haiku 5.5 long prompts, and recorded fast mode,
  US inference, batch, and web search usage. The tokens of every day are saved, the prices are not, so a corrected
  price table also corrects the past. Messages copied into a forked chat count once. Estimates are not subscription
  charges.
- The trend charts, rings and counters are animated. Animations switch off automatically if your
  system asks for reduced motion.

API: `GET /api/health` returns `{ok, uptime, mock}` without contacting Anthropic (used by the Docker healthcheck and the watchdog). `ALLOWED_HOSTS` is case-insensitive and ignores ports. New accounts need an existing config folder.

Account menu (⋮): *Open Claude Code as …* starts a terminal with `CLAUDE_CONFIG_DIR` set to that account, and without an `ANTHROPIC_API_KEY` of this computer, which Claude Code would use instead of the account's subscription; *Open Claude Desktop as …* starts the matching Desktop profile (`~/.claude` is the normal app, `~/.claude-<name>` is the separate profile `<Name>`).

Codex (ChatGPT plan): add an account with the *Codex* service and a Codex folder (`~/.codex`, or `~/.codex-work` etc. for a second login: tick *create the folder*, then use the card's *Sign in* button, which runs `codex login` with that `CODEX_HOME`). Claude Code and Codex accounts can sit side by side; each card and sidebar entry carries an icon for its service. The dashboard reads the login Codex stores in `auth.json` and shows the 5-hour and weekly windows from ChatGPT's (undocumented) usage endpoint. Like Claude logins, an expired Codex access token is renewed from its refresh token (same call the Codex CLI makes) and written back to `auth.json`; `DASHBOARD_NO_REFRESH=1` turns that off for both. The card's *Chats* panel lists Codex threads active in the last 30 minutes (names from `session_index.jsonl`, state from the end of each rollout file; only the head and tail of those files are read). Codex accounts are left out of the chat, skill and plugin sync.

Grok Build (xAI): add an account with the *Grok Build* service and the Grok folder (`~/.grok`, `GROK_HOME`; sign in once with `grok login`). The dashboard sends the subscription login in `auth.json` to the billing endpoint the Grok CLI uses and shows the weekly or monthly credit period (undocumented endpoint, so it can change; API-key logins are not read). Endpoint and file layout follow what [t3code](https://github.com/pingdotgg/t3code) documents. Cursor: add an account with the *Cursor* service (the folder is only a label) and start the dashboard server with `CURSOR_API_KEY` set (or `CURSOR_API_KEY_<ACCOUNT_ID>` for each extra account). The key is traded for an access token and the current billing period's total, auto and API percentages are shown. Antigravity is the other provider t3code reads, but it uses a sign-in cache kept inside t3code's own profile, so it is not added.

OpenCode Go: add an account with the *OpenCode Go* service and OpenCode's data folder (`~/.local/share/opencode`). The key OpenCode stores (its database or `auth.json`, or `OPENCODE_API_KEY`) is sent to OpenCode's usage endpoint and the session, weekly and monthly limits are shown. A key without a Go subscription reports that instead of numbers. Providers t3code lists beyond these (Muse, Pi, Kiro, fx, ACP agents) have no subscription limits to read: Muse goes through its own SDK, the others only expose token history.

The *Limits* section pools each limit across the accounts of a provider: one bar per limit, one segment per account, solid part = what is left, hatched = used, the white tick = even pacing, the chip = time to that account's reset, and a pooled "+N% in X" shows what comes back at the next reset. On each account row the bar is split at midnight checkpoints (hourly for the 5-hour window): earlier days are dark blocks, what was used since the last checkpoint is orange, and the hatched stretch is the projection to the reset. Pace is projected from the recent spending rate blended with the window average, with a per-day budget to arrive exactly at the reset.
