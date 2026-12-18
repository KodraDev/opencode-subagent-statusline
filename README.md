# Kodradev OpenCode Subagent Statusline

A terminal plugin for **OpenCode V2** that shows subagent status, execution time, and token usage in the sidebar of the current session. It does not create subagents or add tools to the model.

```text
Subagents 2                    Browse
● 1 running  ✓ 1 done
Total 26k tokens · $0.0078

● Review authentication             …
  ◷ 00:30 · 12.2k · $0.0041
  claude-sonnet-4.5
✓ ↳ Review components               …
  ◷ 00:20 · 13.8k · $0.0037
  claude-sonnet-4.5
```

## Installation

Requires **OpenCode >=2.0.23 and <3**.

Add the package to your project's `opencode.jsonc`, keeping any existing plugins:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["kodradev-opencode-subagent-statusline"]
}
```

For all projects, add it to `~/.config/opencode/opencode.json` instead:

```jsonc
{
  "plugins": ["kodradev-opencode-subagent-statusline"]
}
```

Show the sidebar. Configure the package once; OpenCode loads its terminal component automatically.

## How it works

- The **Subagents** panel appears at the top of the sidebar when the current session has child sessions, including nested descendants.
- Running subagents appear first, followed by errors, pending, interrupted and completed sessions. A `↳` marks nested sessions; the number indicates deeper nesting. The list scrolls when it exceeds `maxHeight`.
- The summary includes every descendant, even collapsed rows. Each row counts only its own input, output, reasoning and cache tokens. Cost shows `$0.00` for a confirmed free model and `—` when pricing is unknown. `≥` marks a positive subtotal when some costs are unavailable.
- Execution time excludes pauses. `~` marks a partial estimate, such as the last known run while history loads. `--:--` means no duration is available. OpenCode stores up to 200 timing records across terminal instances. The previous `timings.json` is read only as a fallback.
- The third line shows the model, failure reason or live retry countdown. A loading indicator appears after 300 ms. If discovery fails, select the retry message or **Retry loading subagents** in the command palette.

## Navigation

- Click a title to open the session or `…` to see the full title, parent, usage and failure details. `+N more` expands the list and `Show fewer` collapses it.
- Select **Browse** or use **Browse subagents** in the command palette to search all descendants. Press **Enter** to open a session or **F3** for details.
- With the sidebar visible, use **Expand subagent list** or **Collapse subagent list** in the palette. Custom shortcuts can target `subagent-statusline.browse` and `subagent-statusline.toggle` in `cli.json` under `keybinds`.

## Options

Use the object form in your chosen configuration file:

```jsonc
{
  "plugins": [
    {
      "package": "kodradev-opencode-subagent-statusline",
      "options": {
        "maxItems": 3,
        "maxHeight": 12,
        "compact": false,
        "showTokens": true
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `maxItems` | `3` | Initial row limit, clamped to 1–50. Running subagents are always included. |
| `maxHeight` | `12` | Maximum number of terminal lines for the scrollable list, clamped to 1–50. |
| `compact` | `false` | Show one line per session with its status, title and duration or retry countdown. |
| `showTokens` | `true` | Show token usage next to execution time. |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, development, and pull request guidelines.

## License

[MIT](LICENSE).
