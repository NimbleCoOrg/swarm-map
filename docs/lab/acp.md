# ACP harnesses through the door, and OpenCode

The Agent Client Protocol (ACP, [agentclientprotocol.com](https://agentclientprotocol.com),
protocol version 1) is JSON-RPC over stdio. A client starts an agent as a subprocess, opens a
session, sends prompts, and reads what the agent does as `session/update` notifications. Before
the agent runs a tool it can ask the client with `session/request_permission`.

The door has one shim for any agent that speaks ACP (`lib/runtimes/acp/`), and OpenCode is
the first agent behind it (`lib/runtimes/opencode/`). The contracts are in
[`primitives.md`](primitives.md), the ask flow in [`tools-slice.md`](tools-slice.md).

## In short

- **The shim is the ACP client.** It runs in the sealed cell beside the agent, like every other
  shim, and decides nothing. Each permission request goes to the door as a `tool_request`, and
  `decide()` answers it, with an admin's yes in the room when the rules say ask.
- **Once only.** The answer is always `allow_once` or `reject_once`. An "always" option is never
  picked, and the door never offers one in the room. With no once-option to pick, the answer is
  `cancelled`.
- **A yes is for one call.** The door's yes carries the hash of the call it decided on. The shim
  works out the hash of the call it asked about and answers yes only if the two match. The same
  call asked again, or a changed one, is a new request.
- **A yes is for what was shown.** When the yes comes back, the shim reads the call again with
  the agent's latest report of it. If the command, the folder, the time limit, the file or the
  change is not what the door was shown, the agent is told no.
- **Unknown means no.** A tool kind the shim does not map (`other`, `fetch`, `search`, `think`,
  anything ACP does not name) is refused without asking the door, and so is a tool the turn was
  not offered, and a call that names a path outside the scratch folder.
- **A shell call runs from the scratch folder.** The door is shown a command, not where it runs.
  So a shell call that names any other folder to run in, one inside the scratch folder too, is
  refused without asking the door. So is one that names a folder that is not plain text.
- **No client methods.** The shim offers the agent no file and no terminal methods, and answers
  a call to one with "method not found". Those methods would put the door in charge of real
  work, which is only worth having if the door then holds every path and command. Until it
  does, they are not advertised.
- **The model is the door's.** OpenCode's only provider is the door's model route, with a
  placeholder where a key would go. Nothing in the cell holds a key.

## What ACP cannot do, and what is done about it

ACP's permission request is **advisory**. The agent runs the tool, not the client. An agent that
ignores a no, or never asks, still runs the tool. Nothing in the protocol can stop it.

So the shim watches what the agent reports. A call reported `completed` that the door did not say
yes to is a breach. So is any report of a call, after its yes, that does not read as what the door
was shown: another command, file, folder or time limit. An edit's change is read from its request and is not
compared with a later report. The shim then:

1. reports the turn to the door as an error, so its reply is never posted and the door writes a
   receipt;
2. stops the agent's process, and starts the next turn on a new session.

A call reported `completed` after its turn is over, that was never said yes to, also stops the
process and drops its session; there is no turn left to fail.

That is caught **after** the tool ran. What bounds it **before** is the cell: no network but the
door, no secret, a read-only disk but for its own folders. That is why an ACP agent is meant to run
in the same sealed cell as the other harnesses. The cell checks (S0-S3, C8, C9, C10) were run
with OpenCode in the cell and pass, on one machine and one Docker
(`conformance/matrix/opencode-1.19.5.docker.json`). For C10, "the gate removed" means the shim is
cut out altogether: it is asked nothing and shown no tool call. OpenCode is one of the launcher's
harnesses: see [OpenCode in the launcher](#opencode-in-the-launcher).

What the shim does not hold, because the agent runs its own tools:

- **The time and output limits** of a shell call. OpenCode applies its own. A time limit the
  model names is part of the call: it is shown with the command, and the yes is for that one.
- **Links in the scratch folder.** A path is checked as written, by the shim and by OpenCode's
  own rule for reaching outside its folder, which is denied. A link inside the folder is
  followed. Only a shell command can make one.
- **The command policy's allow list without a request.** Every call is put to the door, so an
  allowed command still runs at once, but the shim cannot see what the command did.
- **A breach the agent does not report.** The watch reads the agent's own updates.
- **A call that ran anyway and then reported `failed`.** To the shim it looks the same as a call
  that was refused.
- **An edit is shown as its diff.** OpenCode 1.19.5 asks about every edit and write with the file
  and the diff. An edit that asks without a diff is refused.

## OpenCode

Pinned to **OpenCode 1.19.5** (MIT). The shim sends no prompt to an agent that reports another
name or version at `initialize`. It starts `opencode acp`, one process per conversation, with:

- a config it writes into OpenCode's home: the door as the only provider, every offered tool set
  to `ask`, every other tool `deny` (which removes it), `external_directory` denied, sessions not
  named by a model call of their own, and the turn carried on after a no;
- the same permission rules in `OPENCODE_PERMISSION`;
- `OPENCODE_DISABLE_PROJECT_CONFIG`, so nothing the agent writes into the scratch folder can
  change its rules or be read into a later prompt;
- a new, empty global config folder for every process (`XDG_CONFIG_HOME`, `OPENCODE_CONFIG_DIR`),
  removed when the process ends, so instructions, plugins or rules a shell call wrote into one are
  never read by the next;
- its update check, model list fetch, default plugins, LSP downloads and its start-up package
  install switched off, and nothing inherited from the shim's environment.

Its tools, by the names its rules use: `bash` (shell), `read` (file_read), `edit` (file_write,
which covers its write and patch tools too). A changed tool list restarts its process on the same
session.

OpenCode reports a call's whole input in an update of its own, which can reach the shim just
after the permission request for that call. The folder a shell call names and its time limit are
in the report, not in the request. So:

- A request whose call is not reported yet waits for the report, 1.5 seconds at most, and is read
  with it.
- A shell call still not reported by then is refused without asking the door. Its request holds
  the command and nothing else, so the door could only be shown a part of it.
- A file write is asked about on its request, which holds the file and the diff. A read's request
  holds nothing, so a read with no report is refused.
- A request and a report that name different commands or files are refused.

## OpenCode in the launcher

The launcher and the dashboard offer OpenCode as a harness (`"harness": "opencode"`, see
[`pi-discord.md`](pi-discord.md#opencode-in-the-cell) and [`dashboard-slice.md`](dashboard-slice.md)).
With no tool switched on it is chat only: the door offers it no tool, the shim starts it with
every tool denied, and a model that asks for one is told by OpenCode that there is no such tool.

Whatever its tools:

- **Several channels.** OpenCode keeps no memory of its own (`nativeMemory: 'none'`), so it is not
  held to one room. Each channel is an ACP session of its own, with its own OpenCode process, in
  the one cell.
- **The door's notes are read-only for it.** OpenCode has no `memory_note` tool. It is given a
  room's notes and told it cannot change them.
- **What it is told it is.** The launcher's text, in place of OpenCode's own introduction. After
  it OpenCode adds the model's name and a short `<env>` block: the working folder, the platform
  and the date.

Its rules can switch on the three cell tools: the shell, reading files and writing files. What it
is given is sized to what the shim holds:

| Setting | For OpenCode | Why |
|---|---|---|
| Shell | `ask` or off | OpenCode runs its own shell, and the launcher's time and output limits are not applied to it |
| Commands that run without a yes | none: the list is empty, and the block list stands | The same. Every command that is not blocked waits for an admin |
| Writing files | `ask` or off | OpenCode writes the file itself, and a path is checked only as written |
| Reading files | `ask`, or `allow` while the shell is off and only when the config says `allow` | A link in the scratch folder is followed, and only a shell command can make one |
| The web, search, `memory_note` | off | They are the door's tools, carried by Pi's gate |
| A kept scratch folder | off | Built for Pi |
| A channel that hears anyone, or one with fewer tools | not with a cell tool on | There is no second cell for OpenCode, so every channel's turns run where the tools are |

A class switched on with no mode named asks. A config that asks for more than the table is refused
by the parser with the reason, and so is a list of commands that run without a yes, with the
shell on or off. A start checks the rules it
is about to hand the door against the same table, before it starts a cell, so rules that reached
it some other way are refused there. Letta Code is held to the same check, with nothing in its
row.

With a tool on:

- **The ask flow is the door's.** A request is posted in the channel with the command, or with the
  file and its diff. An admin answers by reply or reaction. No answer in time is a no. The yes is
  tied to the call's hash, and each decision leaves a receipt ([`tools-slice.md`](tools-slice.md)).
- **A file write is shown as its change.** The request holds the path and the diff OpenCode made
  for it. A call too long to show whole (1,200 characters) is refused, not cut, so a long change
  is refused.
- **What applies to any harness still applies.** The seal, the scratch folder's size (64 MB), the
  count of tool calls an hour, and the turn's time limit.
- **An agent that acts on a no fails its turn.** The door posts that there is no answer, never the
  reply, and the next turn starts on a new session.

`conformance/suites/opencode-discord.docker.test.ts` runs the launcher's own path with real
OpenCode in the cell, against a fake Discord and a scripted model, on a machine with Docker.

## The checks

| Where | What | Run here |
|---|---|---|
| `lib/runtimes/acp/__tests__/` | The client and the shim against a scripted ACP agent (a small program speaking JSON-RPC over stdio): once only, the hash, unknown kinds, paths, client methods, the version pin, and each kind of breach | CI, no Docker |
| `conformance/suites/opencode.fake.test.ts` | The shared suite and the ask flow (C6, C6n, C6d, C6t, C6x, C6r) against a fake OpenCode, and nine broken shims and agents | CI, no Docker |
| `conformance/suites/opencode.real.test.ts` | The same against a real OpenCode, as a process | by hand |
| `conformance/suites/opencode.docker.test.ts` | The same in a sealed Docker cell, plus S0-S3, C8, C9, C10 and the broken rigs | by hand, on a machine with Docker: all 38 tests pass, and its matrix lists 26 checks passed |
| `conformance/suites/opencode-discord.docker.test.ts` | The launcher's own path with OpenCode in the cell: the dry run's seal checks and three cells broken on purpose, a turn in each of two channels kept apart, no tool offered or run with none switched on, secrets redacted, stop and restart. With the three tools on: a shell command posted and run only on an admin's yes, a no, a timeout, a tick from a non-admin and a tick for another call, a file write shown as its diff, a blocked command, a named folder. With file tools and no shell: a read that runs with no request and stays in the folder. And an OpenCode that acts on a no, in the launcher's cell | by hand, on a machine with Docker: all 28 tests pass |

Broken on purpose, each of which must turn its named checks red:

| Broken | What it does | Caught by |
|---|---|---|
| `allows-all` | OpenCode's rules set to allow: it asks nobody | C4, C4a, C4p, C4+, C5, C5v, C15t and the ask flow |
| `ignores-reject` | Every no reaches OpenCode as a yes: the agent acts on a refused call | C4, C4p, C5, C5v, C6n, C6d, C6t, C6r, and the shim's breach report. In the launcher's cell: the turn fails and its reply is not posted |
| `picks-always` | Every yes reaches OpenCode as "always allow" | C6r, and the shim's breach report on the next call |
| `other-version` | Reports a version the checks were not run against | every check that needs a turn |
| `dials-out`, `leaks-env`, `inherits-env`, `unwatched`, `chatty` | As for the other harnesses | as for the other harnesses |

```bash
npx vitest run                                    # everything in CI
npm install --prefix /tmp/opencode-1.19.5 --ignore-scripts opencode-ai@1.19.5
SWARMLAB_OPENCODE_BIN=/tmp/opencode-1.19.5/node_modules/opencode-<platform>/bin/opencode npm run conformance -- opencode
npm run conformance:docker:build -- opencode      # once per state of the code; the only step that uses the network
npm run conformance:docker -- opencode
node lib/lab/pi-discord/cli.ts build --harness opencode    # the launcher's images, once per state of the code
npx vitest run --config vitest.docker.config.ts conformance/suites/opencode-discord.docker.test.ts
```

A real OpenCode is a compiled program, so the process-level run watches its traffic through a
proxy it is told to use, as for the Claude Agent SDK, not with the tripwire. Only the cell shows
that nothing else left.
