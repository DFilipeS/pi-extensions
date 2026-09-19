# pi-extensions

My personal collection of [Pi Coding Agent](https://pi.dev) extensions, shared as a pi package (see `packages` in `~/.pi/agent/settings.json`). They most likely are janky and incomplete, but they work well enough for me.

## Install

```sh
pi install git:github.com/DFilipeS/pi-extensions
```

## Development

```sh
npm test        # node --test, no pi runtime needed
npx tsc --noEmit
```

Changes are picked up by `/reload` in a running pi (the package is loaded from this path).

## Extensions

### mcp

MCP client: reads `.mcp.json` from the project root, connects to each stdio MCP server at session start, and registers that server's tools as pi tools named `mcp__<server>__<tool>`.

### bash-jobs

Shows agent (and `!`) bash that is still running — including leftovers from `cmd &` — in a widget above the editor. `/jobs` or `Ctrl+Shift+J` to pick one and kill it; `/jobs kill` kills all. Clean quit also kills them.

Does not see processes that daemonize (`setsid`, double-fork).

### session-renamer

Gives sessions meaningful names via a small model call, so `/resume` shows "fix flaky auth test" instead of skill-invocation text.

- **Auto-name** after the first user ↔ assistant exchange (only if the session is still unnamed).
- `/renamer-settings` — toggle auto-naming, pick the naming model (fuzzy-searchable), or regenerate the name now. Config persists in `~/.pi/agent/session-renamer.json`; the model defaults to the session model.
- Manual naming stays with pi's built-in `/name`.