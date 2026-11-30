# Inkback bridge

This is the Mac half of [Inkback for Obsidian](../README.md). It watches for rounds sent from a note, gives them to an agent, and saves the finished replies for Obsidian to collect.

You need it for AI answers. You do not need it just to draw on a note.

## Setup

Use Node.js 26 and a synced local copy of your vault. Install and sign in to the agent you intend to use before starting the bridge.

From this `bridge` directory:

```sh
npm ci
npm run build
node dist/cli.js watch \
  --vault "/path/to/your/vault" \
  --adapter codex \
  --cwd "/path/to/your/project"
```

Leave the terminal running. Use one bridge process per vault. Stop it with Control-C. Your Mac must be awake to process rounds.

For handwritten marks, install Google Chrome or Chromium. The bridge looks in their usual macOS application folders and uses the browser in headless mode to make PNG pictures. For a different installation, give its executable path:

```sh
CHROME_PATH="/path/to/chrome" node dist/cli.js watch \
  --vault "/path/to/your/vault" \
  --adapter codex \
  --cwd "/path/to/your/project"
```

If Chrome is missing or picture generation fails, the bridge keeps the HTML files and continues without PNG attachments. Text alone may not be enough to understand handwriting.

If you changed Inkback's ink folder, pass the same vault-relative folder with `--ink-folder "Attachments/My ink"`.

## Agent connections

| Adapter | Current behaviour |
| --- | --- |
| **Codex CLI** | Runs `codex exec` for each round. Attaches available PNG pictures, requests structured output, and uses a read-only sandbox for discussion or a workspace-write sandbox for authorized work. Context is rebuilt from the submitted note, new marks, typed changes, and earlier open decisions. |
| **T3 Code** | Uses a configured MCP endpoint or command. Can bind an existing thread, attach pictures, submit a turn, and check its status. The automated tests use a simulated endpoint; check it against your installed T3 version before relying on it. |
| **Claude Code CLI** | Runs `claude -p` with the round's text prompt. This adapter currently does not attach the PNG pictures or resume a persistent CLI session. |
| **Mock** | Produces test answers without calling a model. Useful for checking the file exchange. |

There is no Antigravity adapter in this repository.

For T3, supply the MCP URL provided by your T3 setup:

```sh
node dist/cli.js watch \
  --vault "/path/to/your/vault" \
  --adapter t3 \
  --t3-url "http://127.0.0.1:PORT/mcp" \
  --project-id "YOUR_PROJECT_ID"
```

Replace `PORT` and `YOUR_PROJECT_ID` with your own values. `--t3-cmd` accepts an MCP executable path instead of a URL. `T3_MCP_URL` and `T3_MCP_CMD` are the equivalent environment variables.

To create a note, or bind one to an existing T3 thread, run this before starting that note's conversation:

```sh
node dist/cli.js bind-note \
  --vault "/path/to/your/vault" \
  --note "Plans/Sync.md" \
  --thread "YOUR_THREAD_ID"
```

Then open the note in Obsidian, make your marks, and tap **Send**. An optional `--title` sets the note's title when creating it. Binding updates the note's `inkback_session` property and writes its session metadata.

## How the two halves talk

They exchange JSON files inside the synced vault. Neither device has to connect directly to the other.

```text
Attachments/Ink/_inkback/<sessionId>/
  meta.json
  sub-<round>-<submissionId>.json
  ack-<round>-<submissionId>.json
  reply-<round>-<submissionId>.json
  rename-<timestamp>.json
```

The Obsidian plugin creates the session metadata, submissions, and rename records. The `bind-note` setup command can create the initial metadata too. During a conversation, the bridge writes receipts and replies; it does not insert answers into the Markdown note. Obsidian does that when you choose **Reply ready**.

Each submission contains the note and ink as they stood when you tapped **Send**. The bridge checks the note's digest, records the submission in a local SQLite database, and acknowledges receipt. It then groups nearby marks, creates pictures, and asks the agent to respond. The prompt asks for a focused clarification when a mark is unclear.

**Send** carries a discussion request. **Authorize** carries a scope description and the digest of the note you approved. The bridge rejects an authorization whose digest does not match the submitted note. The agent runtime's own permissions remain in force.

The database recognises repeated submissions by ID and content digest. It also stores run IDs for recovery after a restart. A local CLI run that cannot be recovered is reported as failed instead of being silently sent again. This is not a guarantee that every external tool action can be recovered or undone.

### Local files

- The database defaults to `~/.local/share/inkback-bridge/ledger.sqlite`. Use `--ledger "/path/to/ledger.sqlite"` to choose another file. Keep the same database when restarting a bridge.
- HTML and PNG pictures go into the system temporary directory under `inkback-bridge-crops`.
- The Codex adapter also writes temporary output-schema and reply files there.
- Submitted note text and pictures are sent to your chosen agent and its configured model provider.

If **Waiting to send** persists, check that the submission files reached the Mac and that the bridge is running. If **Working** persists, inspect the terminal and the agent. The default response timeout is ten minutes; the bridge attempts to cancel a timed-out run and writes a failure receipt.

## Development

The bridge has its own dependencies and tests. From this directory:

```sh
npm ci
npm run build
npm run check
```

The checks cover duplicate delivery, recovery, timeouts, authorization digests, CLI argument handling, and spatial grouping. When Chrome is available, they also check real PNG rendering. Agent tests use test doubles; running them does not contact a model provider.

The plugin and bridge keep separate copies of their shared protocol types. Changes to a protocol field need matching updates on both sides. See [the ink file format](../docs/sidecar-format.md) for stroke coordinates and anchors.
