# OpenCode Subagent Statusline

Track running subagents, spot failures, and open any child session from the **OpenCode V2** terminal sidebar. The panel shows elapsed time, token usage, and cost for each subagent, including nested ones.

| Detailed view | [Compact view](#customize-the-sidebar) |
| --- | --- |
| ![Subagents sidebar showing elapsed time, usage, a retry countdown, a documentation error, and a nested session](docs/images/subagents.png) | ![The same subagents in compact mode, with one line per session and a live retry countdown](docs/images/subagents-compact.png) |

Both screenshots use the same example data: six subagents, four visible and two collapsed. Select **+2 more** to see the rest.

## Quick start

Requires OpenCode `>=2.0.23 <3`. Choose **one** [configuration file](https://opencode.ai/docs/config):

| Scope | File |
| --- | --- |
| Current project | `opencode.jsonc` in the project root |
| All projects | `~/.config/opencode/opencode.json` |

Add the [npm package](https://www.npmjs.com/package/kodradev-opencode-subagent-statusline) to `plugins`. If the array already exists, append the package name and keep your other entries.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["kodradev-opencode-subagent-statusline"]
}
```

Open the sidebar in a session that has used subagents. **Subagents** appears at the top. Click a title to open that session or select **Browse** to search all descendants.

> The plugin monitors existing sessions. It doesn't launch subagents or add tools to the model. OpenCode loads the terminal component automatically, so you don't need a second entry in `cli.json`.

## Navigate the panel

With the sidebar visible, press **Ctrl+P** to open the command palette.

| Action | Mouse | Keyboard |
| --- | --- | --- |
| Find a subagent | Click **Browse** | Choose **Browse subagents** and type a title |
| Open a session | Click its title | Press **Enter** in the picker |
| Read the full title, parent, or error | Click `…` | Press **F3** in the picker |
| Show all rows or collapse the list | Click **+N more** or **Show fewer** | Choose **Expand subagent list** or **Collapse subagent list** |

To assign your own shortcuts, use `subagent-statusline.browse`, `subagent-statusline.toggle`, `subagent-statusline.compact`, or `subagent-statusline.retry` under [`keybinds` in `cli.json`](https://opencode.ai/docs/cli/keybinds).

## Read the numbers

**Total** includes every descendant, even when the list is collapsed. Each row counts only that subagent's own usage. In the screenshots, the four visible rows account for 38k tokens. The two hidden rows add 5.5k, bringing the total to 43.5k.

- **Status:** Rows appear in priority order: `●` running, `×` error, `○` pending, `‖` interrupted, `✓` done. A failure reason or live retry countdown takes the model's place when available.
- **Nesting:** `↳` marks a nested subagent. `↳2` means two levels below a direct child. Rows are sorted by status, so use `…` to identify the parent.
- **Time:** `◷` adds up active runs and excludes pauses between them. `~` marks an estimate from partial history. `--:--` means timing is unavailable or still loading.
- **Tokens:** Counts include input, output, reasoning, cache reads, and cache writes.
- **Cost:** `$0.00` indicates a known free model. `—` means cost is unknown. `≥$0.12` means the known costs add up to $0.12 and some subagents have no price yet.

## Customize the sidebar

**Compact mode** changes how much space each subagent takes. Switch at any time by clicking **Compact** or **Detailed** in the panel header, or by choosing **Show compact subagent view** or **Show detailed subagent view** in the command palette. OpenCode remembers your choice across restarts, and it takes precedence over the `compact` option below. The **Expand** and **Collapse** commands only change how many subagents appear.

To start in compact mode on a new install, replace the package name in `plugins` with the object below. Keep any other plugin entries.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "kodradev-opencode-subagent-statusline",
      "options": {
        "compact": true,
        "maxItems": 4
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `compact` | `false` | Default view: one line per subagent. A choice made in the panel overrides it. |
| `maxItems` | `3` | Number of subagents in the collapsed list (1–50). All running subagents are included, even above this limit. |
| `maxHeight` | `12` | Maximum height of the list in terminal lines (1–50). Scroll to see rows beyond this height. |
| `showTokens` | `true` | Show token counts in the summary, rows, and details. |

## Troubleshooting

**The panel is missing.** Check that the sidebar is visible and the current session has child sessions. Run `opencode plugin list` from the project directory to verify that the plugin is active.

**The panel says “Could not load subagents”.** Click the retry message or choose **Retry loading subagents** in the command palette.

**A duration is approximate after reopening OpenCode.** The plugin uses the latest available run while it retrieves execution history. OpenCode shares up to 200 cached timing records across terminals. Older installations' `timings.json` is read only as a fallback.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, development, and pull request guidelines.

## License

[MIT](LICENSE).
