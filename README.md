<p align="center">
  <img src="docs/icon.png" alt="Inkback logo: an orange quill on a cream background." width="144" height="144">
</p>

# Inkback for Obsidian

An AI agent writes you a page. Halfway down it, you find a sentence that looks a little fishy. You want to draw a ring round it and write one small word beside it: **Why?**

That is what Inkback is for.

You read an ordinary Obsidian note, mark it with your Pencil, and send your questions to an agent. Its answers go into the same note, near the text you marked. Then you can read, think, and mark again.

It works for reviewing a plan, learning a difficult subject, or picking apart an explanation. You can also use it simply to write and draw on your notes.

<p align="center">
  <img src="docs/light.png" alt="An Obsidian note with highlights, handwritten questions, an underline, and a sketch in a drawing space." width="720">
</p>

## A small example

Suppose the agent writes:

> We should keep a queue of messages on disk.

You underline “on disk” and write:

> Why? What happens if I close the iPad?

Tap **Send**. The agent gets the note and your marks together. When **Reply ready** appears, tap it to put the answer into the note.

The answer becomes ordinary Markdown. Equations, lists, tables, and code use Obsidian's own rendering. Inkback adds no reply boxes or summary cards.

Your handwriting stays on the page. You can make earlier rounds faint, hide them, or show them all.

Once you send a round, Inkback leaves room beneath its handwriting. Answers and other text start below that space instead of running through your marks. The space adjusts to the screen and disappears when you hide the earlier ink.

## The two halves

| Part | Its job |
| --- | --- |
| **Obsidian plugin** | Gives you the drawing tools, saves your marks, sends a round, and puts the finished answer into the note. Runs on iPad and desktop. |
| **[Companion bridge](bridge/README.md)** | Runs on your Mac. Picks up submitted rounds, prepares the context, talks to the agent, and saves its answer. |

The plugin works by itself for handwriting. For AI answers, you also need the bridge and a working agent connection.

This repository includes both halves. Codex is the setup example below. The bridge also has T3 Code and Claude Code adapters; their current limits are explained in the [bridge guide](bridge/README.md#agent-connections). There is no Antigravity adapter yet.

## Install the plugin

You need Obsidian **1.8.7 or later**.

With **[BRAT](https://github.com/TfTHacker/obsidian42-brat)**, run **BRAT: Add a beta plugin for testing** and enter:

```text
fivetwentythree/obsidian-inkback
```

For a manual install, download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/fivetwentythree/obsidian-inkback/releases/latest). Put them in your vault's `.obsidian/plugins/inkback/` folder. Enable **Inkback** in **Settings → Community plugins**.

Install it on each device where you want to use it. Restart Obsidian after updating the files.

### Let the files travel

Your iPad and Mac must have copies of the same vault, kept in sync. The note **and its ink folder** must reach both devices.

With Obsidian Sync, turn on **All other file types** so the JSON files can travel too. With another sync service, make sure it includes `Attachments/Ink` and everything inside it.

## Connect an agent

On your Mac, you need **Node.js 26**, a working **Codex CLI** installation, and **Google Chrome or Chromium** for pictures of the handwritten marks. The bridge uses the agent's existing sign-in. There is no API-key box in the plugin.

Clone this repository and build the bridge:

```sh
git clone https://github.com/fivetwentythree/obsidian-inkback.git
cd obsidian-inkback/bridge
npm ci
npm run build
```

Then start it. Replace the two example paths with your vault and the project the agent should work in:

```sh
node dist/cli.js watch \
  --vault "/path/to/your/vault" \
  --adapter codex \
  --cwd "/path/to/your/project"
```

Leave that terminal running, and run one bridge for the vault. The Mac must be awake and connected for new rounds to be processed. You can keep reading and drawing on the iPad while the Mac is away; delivery waits until it is available again.

Chrome is used in the background to make the pictures. If it is installed somewhere unusual, set `CHROME_PATH` as shown in the [bridge setup guide](bridge/README.md#setup). Without it, the agent gets text and mark descriptions, but no picture of your handwriting.

## Work through a note

1. **Open a Markdown note in editing view.** Write a question, paste an explanation, or begin with a proposal from your agent.
2. **Make your marks.** Underline a word, circle a claim, draw an arrow, or type a longer question. Use **Add space** if you need room for a sketch.
3. **Tap Send.** The first send connects the note to an Inkback conversation. You can also run **Start or bind agent session** from the command palette first.
4. **Keep thinking.** Send saves a fixed copy of this round. Anything you add afterwards belongs to the next round.
5. **Tap Reply ready when it appears.** The completed answer is inserted into the note. You choose when it arrives on the page.
6. **Ask the next question.** Send new ink, new typed text, or both. Earlier answers remain in the note for context.

For learning, the question might be “Why does this step work?” or “Give me one small exercise.” You can draw your attempt and send that next. The agent is asked to seek clarification when it cannot read a mark or tell where an arrow points.

### What the agent receives

Each round includes the submitted note text, the typed changes, and the saved ink. The bridge groups nearby marks and adds quoted text, word anchors, and pictures when Chrome is available. It also includes open decisions from earlier replies.

Earlier answers that you have applied are already part of the note. The Codex adapter starts a fresh process for each round and builds its context from these records. The T3 adapter can use a continuing thread.

Other notes in your vault are not automatically gathered. Put needed context into the submitted note. The bridge sends the note and available pictures to your chosen agent, which uses its configured model provider.

### Asking and doing are separate

**Send** asks for discussion.

When you want the agent to carry out work, tap **Authorize**. Write the exact task, such as “Implement this approach and run the relevant checks,” then confirm it. The authorization belongs to that version of the note. A handwritten tick is still just a mark on the page.

The agent's own permissions still apply. You may need to open its application to answer a question or approve a tool action. Its result can return with the checks it ran and links to its work.

## What the status means

| Status | What has happened |
| --- | --- |
| **Ready** | No submitted round is waiting for an answer. |
| **Saved on iPad** | There is a local draft. This label is also used on desktop. It does not mean the agent has it. |
| **Waiting to send** | The round is saved locally. No receipt has come back from the Mac bridge yet. |
| **Received by agent** | The Mac bridge has stored the submission and sent a receipt. The model may not have started yet. |
| **Working** | The bridge has started an agent run and is waiting for its result. |
| **Needs approval in T3** | Open T3 Code to handle the pending request. |
| **Reply ready** | A finished reply has arrived. Tap the status to put it into the note. |
| **Send failed** | The round failed. Tapping the status retries when allowed, or shows the error details. |

If **Waiting to send** stays put, check vault sync and the Mac bridge. If **Working** stays put, check the bridge terminal and the agent for errors or pending requests. The bridge's default wait limit is ten minutes.

## The drawing tools

| Tool | What it does |
| --- | --- |
| **Text** | Lets you edit the note normally. |
| **Pen** | Draws pressure-sensitive ink. |
| **Highlighter** | Puts colour beneath the text so the letters stay clear. |
| **Eraser** | Removes whole strokes it touches. |
| **Add space** | Opens a blank drawing band below a line. Drag its lower handle to resize it. |
| **Undo / Redo** | Undoes or restores ink. Text keeps its own undo history. |
| **Dim / Hide / All** | Changes how ink from earlier rounds is shown. |

On iPad, the Pencil draws and your fingers scroll. Turn on **Draw with finger** in Inkback's settings if you want finger drawing. On desktop, use a mouse or trackpad. Colours have names beside their swatches.

The command palette has the same actions. For notes made with older versions, **Remove reply boxes and summaries** converts generated boxed replies to ordinary note text.

## Where your work lives

The note stays a normal Markdown file. Ink goes into a separate JSON file, called a *sidecar*. For example:

```text
Plans/Week 3.md
Attachments/Ink/Plans/Week 3.md.json
```

Conversation records live under `Attachments/Ink/_inkback/`. The bridge keeps a local record of received rounds so repeated sync deliveries can be recognised. See [the bridge guide](bridge/README.md#how-the-two-halves-talk) for the details.

Back up the note and its ink folder together. Keep the ink folder visible: Obsidian skips folders whose names begin with a dot. The [ink format guide](docs/sidecar-format.md) explains the file format and compatibility with Pencil Layer.

## A few limits

- Draw in **editing view**. Reading view shows ink; ordinary paragraph ink is placed by line rather than by word.
- Word anchors help ink follow text when it wraps differently on another device. A long mark keeps its original shape, so it can still reach beyond a narrow column.
- Table circles follow the enclosed words in editing and reading views. Connected arrows and handwritten labels move with the same target while keeping their shape. To upgrade older table ink, including cell anchors saved by earlier builds, show the table on the device where it still lines up and run **Inkback: Anchor visible table ink to this layout**, then let the sidecar sync.
- The bridge's pictures use a basic Markdown renderer. They may differ from your Obsidian theme, especially for complex formatting.
- Saved locally is different from delivered. Before closing the iPad, let **Send** finish. **Received by agent** confirms that the Mac has the round.

## Build and check

To build the Obsidian plugin from source, run these commands from the repository root:

```sh
npm ci
npm run build
npm run check
```

Copy the three plugin files into your vault as described above, or run `scripts/install-local.sh "/path/to/your/vault"`.

The bridge has its own [build and checks](bridge/README.md#development). It is not bundled into the iPad plugin. If you also have the original inkback Python source, `INKBACK_SRC=/path/to/inkback/src npm test` runs the optional parser compatibility test.

## Credits and license

Built from [Abhay Mettu's Obsidian plugin](https://github.com/abhaymettu/obsidian-inkback) and the [inkback review loop](https://github.com/abhaymettu/inkback). Ink colours use the Okabe–Ito palette.

[MIT license](LICENSE).
