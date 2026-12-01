# The tools slice: a door agent's first tools

This adds the first useful tools to an agent behind the door, with an approval step in the chat
room. It builds on [`primitives.md`](primitives.md) (the contracts), [`pi-slice.md`](pi-slice.md)
(the door and the cell) and [`pi-discord.md`](pi-discord.md) (the launcher). Every id on this page
is a placeholder.

## In short

- **Off by default.** An agent has no tools until its rules switch a class of tool on.
- **Three classes in this slice.** Read files, write files, and a shell. All three run inside the
  sealed cell and nowhere else.
- **And the web, through the door.** Two more tools read one web page and search the web. The
  cell still has no route out: the door makes every request and hands back text. Off by default.
  See "Web through the door" below.
- **Each class has a mode.** `never`, `ask` or `allow`. Shell starts at `ask`.
- **`ask` means a person says yes in the room.** The door posts what the agent wants to run. An
  admin answers. No answer in time is a no.
- **Not every command needs a yes.** A shell command made only of commands that read and print
  (`ls`, `cat`, `grep` and so on) runs without asking. One with anything destructive in it never
  runs. Everything else asks. See "The command policy".
- **The door decides, not the harness.** Every tool call is put to `decide()`. The harness only
  carries the question and the answer.
- **An agent anyone can talk to gets none of these.** A public agent loses shell and file tools
  whatever its rules say, and an agent that hears anyone in its channel is a public one. A channel
  that hears anyone gets no shell or file tools either, whatever the agent has elsewhere.

## What an agent can do

| Class | Pi's tools | Where it reaches |
|---|---|---|
| `file_read` | `read`, `ls`, `grep`, `find` | The scratch folder only |
| `file_write` | `write`, `edit` | The scratch folder only |
| `shell` | `bash` | The whole cell: no network but the door, no secret, no folder of the host |

**The scratch folder** is one path in the cell, and it is where the harness is started. Under the
launcher it is a mount that lives in memory, of a fixed size (64 MB), on a disk that is otherwise
read-only. It is gone when the agent stops, unless `tools.keepScratch` is on: see
[`persona-memory.md`](persona-memory.md).

**What a tool gets back goes to the model and nowhere else.** The door never posts tool output.
If the model repeats it in a reply, that reply goes through the same outbound checks as any other:
secrets redacted, then cut to size.

## The rules

The rules record already has the lists this needs: `tools.allow` and `tools.ask`. A class in
neither list is `never`. A class in both is `ask`.

The launcher's config, and the dashboard's Tools card, write those lists from a simpler shape:

```json
"tools": { "enabled": ["file_read", "file_write", "shell"], "mode": { "shell": "ask" }, "approvalSeconds": 120 }
```

`enabled` is empty by default. A class that is enabled with no mode gets `ask` for shell and
`allow` for reading files. Writing files gets `ask` when the shell asks and `allow` otherwise.
`approvalSeconds` is how long an admin has to answer.

**A shell that asks and file writing that does not are refused together.** An admin is shown a
command, not the files it runs. If the agent could write `run.sh` without asking, a yes to
`sh run.sh` would run whatever it put there, unseen. This was tried: with writing allowed and the
shell asking, a script written in the same turn ran on the admin's yes to its name. The launcher
and the dashboard's Tools card refuse that pairing, and the card does not offer it.

**Hearing anyone makes an agent public.** The launcher writes `posture: public` into the record
for a config with `anyoneInChannel`, and refuses such a config outright if it also switches on a
shell or file tool, so nobody is left thinking one is on. `decide()` is the wall behind that refusal.

`decide()` answers a tool call in this order. The first line that applies wins.

1. The record is not valid: no.
2. The agent is public: no to shell, file, code-exec and chat-admin tools, and to any tool it
   cannot classify.
3. The class is on the deny list: no.
3a. A shell call whose command the command policy reads as blocked: no. Read as allowed: yes.
4. The class is on the ask list: **ask**.
5. The class is on the allow list: yes.
6. Otherwise: no.

## The command policy

A shell that asks for every `ls` is a shell nobody leaves on. So the record can hold two lists of
command names, `tools.commands.allow` and `tools.commands.block`, and the door reads each shell
call against them before it asks anyone.

```json
"tools": { "enabled": ["shell"], "commands": { "allow": ["ls", "cat", "grep"], "block": ["dd", "curl"] } }
```

Left out, the shipped lists apply (`lib/core/tools/command-defaults.ts`). The shipped allow list is
about forty commands that read and print and change nothing. The shipped block list is disk wipers,
shutdown, and network tools (the cell has no network, so those are only noise).

**A command is read whole, and `allow` is the narrow answer.** The door has a small shell reader of
its own (`lib/core/tools/command-policy.ts`, no new dependency). It reads words, quotes,
backslashes, `|`, `||`, `&&`, `;`, new lines and redirections. A command runs without a yes only
if the reader understood all of it and:

- every command in it is on the allow list, named plainly (`ls`, not `/bin/ls` or `./ls`);
- none of them has an argument that writes or runs something (`find -exec`, `find -delete`,
  `sort -o`, `date -s`, a second file to `uniq`, `file -C`);
- nothing is written by a redirection (a write to `/dev/null` is fine);
- no word reaches out of the scratch folder: no full path, no `..`, no path fixed to an option
  (`-f/x`, `--file=/x`), no `--files0-from`. The cell holds more than the scratch folder (its own
  token in `/proc/1/environ`, other conversations' transcripts, the harness's settings). A file
  tool cannot reach them, so a command that skips the yes cannot either;
- `seq` counts to at most five digits: one with no end fills the cell's memory with output
  faster than the time limit stops it, and takes every conversation down with it.

Anything the reader does not fully understand asks: `$( )`, backticks, `$VAR`, `${ }`, `$'…'`,
globs, `~`, braces, a subshell, a here-doc, a comment, a job sent to the background, a line that
runs on, a `VAR=value` prefix, and any character outside plain printable ASCII (look-alike letters,
invisible marks). So does a call whose input is anything more than a command and a time limit.

**`block` is searched for everywhere.** A second, looser reading goes on past what the strict
reader gives up on, so a block is found after a `;`, inside `$( )` or backticks, behind `sudo`,
`env`, `timeout` or `xargs`, and inside `sh -c '…'` or `eval`. Besides the block list, these never
run: a recursive `rm` that reaches out of the scratch folder (a full path, `~`, `..`, a variable,
or no path at all, as from `xargs`), `find -delete` the same way, `chmod`/`chown` on a system path,
a redirection into a system path, a redirection to bash's own network paths (`/dev/tcp/…`,
`/dev/udp/…`), `kill -1`, and a fork bomb.

**Some names can never be on the allow list:** shells, interpreters and anything that runs another
command (`sh`, `bash`, `source`, `.`, `eval`, `env`, `xargs`, `sudo`, `timeout`, `python3`, `node`,
`awk`, `sed`, `git`, `tar` and others). The launcher refuses such a list, and the reader asks
anyway. Allowing one would let a yes be skipped for a script the agent wrote, which is why a shell
that asks still cannot go with file writing that does not.

What does not change:

- A command that asks is held, shown and bound to its hash exactly as before.
- A yes is checked against the lists as they are when it lands: a command the block list caught up
  with meanwhile does not run.
- An allowed command still needs the shell to be on, still counts against the calls per hour, and
  still runs under the gate's time and output limits. A public agent still has no shell.
- Receipts name the rule that decided (`command=allow:ls,grep`, `command=block:rm-recursive`,
  `command=ask:redirect`), never the command. Names in a rule come from the lists, never from the
  command.

The commands found on the cell's `PATH` are the ones the gate's environment names. Pi starts a new
shell for each call, so a function or alias from an earlier yes does not carry over. Its settings
do: `shellCommandPrefix` or `shellPath`, in Pi's own folder or in `.pi/settings.json` in the scratch
folder, would run beside every later command the door let through unread. So the Pi gate refuses
every shell call while either is set, and for the rest of that Pi's life once it has seen one.
An earlier yes still reaches past its own command in one way: a link it made in the scratch folder
is followed by a later allowed command.

## Approval in the room

When `decide()` says ask, the door holds the call and posts in the same room, under the message
that started the turn:

````
Approval needed. The agent wants to run bash:
```
{"command":"ls -la","timeout":60}
```
An admin can reply approve or deny, or react ✅ or ❌. No answer in 120 seconds means no. Whatever it starts or changes in the agent's cell stays until the agent is stopped. (call 3fa9c1d2e4b6)
````

What makes that safe to act on:

- **It shows the whole call.** The line in the block is the call's input as JSON, complete, as the
  gate will run it: here with the time limit the gate put on it. A call too long to show in full
  (1,200 characters) is refused, never cut and then approved.
- **Nothing in it is hidden or can ping.** Every character outside plain printable ASCII, and
  `@`, `<` and the backtick, is written as a `\u` escape, and so is every space past the third in a
  row, so blank space cannot push the end of a command out of sight. So the text cannot hide a character,
  break out of its block, or mention anyone. The escapes are still JSON: read back, it is the
  same input, byte for byte.
- **A call with something secret-shaped in it is refused** rather than shown with a part
  blanked out, because then what was shown would not be what runs.
- **The yes is tied to that one call.** The door takes a hash of the tool name and input. The
  answer it sends the cell carries that hash. The gate in the cell works out the hash of what it
  is about to run, and runs only if the two are the same.
- **Only an admin's own account can answer.** The answer must be a reply to the request, or a
  reaction on it, in the same room, from a user id on the admin list. Whoever the surface says
  sent it is what counts: not a name, not what the text claims. Another person, another bot (a
  named one too) and the agent itself are refused, with a receipt, and the request stays open.
- **One request, one answer.** An answered request is closed. Answering it again does nothing,
  and the same command asked again is a new request that needs its own yes.
- **Silence is a no.** At the time limit the door says no.
- **A yes is checked again when it lands.** If the turn is over, or the rules changed so the tool
  is now denied, the call does not run.

A reply to an open request is an answer to the door. It is never passed to the model.

On Discord a reaction always reaches the door. A reply's text only does if it pings the bot, which
a reply does unless the ping is switched off, or if the agent reads all messages. The door asks
Discord for reactions only when a class of tool is set to ask.

Every step writes a receipt: asked, each answer that was refused, approved or denied or timed
out. A receipt holds the tool's name, the call's hash and ids. It never holds the command.

## Fails closed

The chain is gate, shim, door. Each link says no on its own when the next one is quiet:

| Who waits | Says no when |
|---|---|
| The gate in the cell | The shim does not answer in time, answers anything but yes for this exact call, or there is no channel |
| The shim | The door does not answer in time, or the link is gone |
| The door | The turn is not live, the lookup fails, nobody is on the admin list, the request cannot be posted, or no admin answers in time |

Where `ask` is in use the launcher gives the shim and the gate a little longer than the door's
approval time, so the door's no arrives first. If it does not, theirs does.

## When a model call fails

A turn with tools on makes more model calls than one without, and each can fail. None of them
fails quietly.

- **Every call that does not complete leaves a receipt that says why.** The model route writes
  one when it refuses a call (`model.route`: no price, so it cannot be metered; not a model call;
  not readable; the wrong stand-in key), when the budget refuses it (`budget.cap`), and when the
  provider refuses it, never answers, or ends its reply with an error (`model.provider`, with the
  status or a fixed code in the note). The provider's own words are never written down.
- **The room is told in one short line.** When a turn ends with nothing to post, the door posts
  `No answer this time.` and the reason, under the message that started the turn. With no model
  failure to point at, it says the agent finished without a reply, that something went wrong
  inside the agent, or that it took too long and the door stopped waiting. The line is the door's
  own text and goes through the same outbound checks as a reply. A message deleted mid-turn gets
  no line. A turn a bot started gets no line either, only the receipt (`turn.to-bot`): a line
  would be one more message for the bot to answer, and would keep a bot loop going.
- **Metering is unchanged.** A call the route cannot meter is still not forwarded. A call it
  forwards is charged by the usage the provider reports, or by size when it reports none, and
  that includes a reply that ends in an error.
- **A slow model is not a failure.** A call can take minutes. The route waits up to ten. With
  tools on, a turn is allowed ten minutes too, not counting time spent waiting for an admin, since
  it makes at least two calls; with none it is allowed three. After that the room is told the door
  stopped waiting. The harness is not stopped: if it answers later, the answer is dropped, with a
  `turn.known` receipt.

The checks for this are C6m, C6b and C6s in `conformance/suites/failure-checks.ts`. A shim link
that reports a failed turn as one that answered "All done." must turn C6m and C6b red. C6s waits
out a model that never answers, so a shim has nothing to cover up there: what turns it red is a
door that says nothing at the deadline, and that is held by the door's own tests.

## Limits

| Limit | Default | Enforced by |
|---|---|---|
| Time for one shell call | 60 seconds | The gate sets the call's own timeout before it asks, so the limit is part of what is approved |
| Output of one call | 16,000 bytes, then cut with a note | The gate, before the model sees it |
| Tool calls per conversation | 30 in an hour | The door |
| Scratch folder | 64 MB | The mount |
| The cell's own folder (its harness's settings, sessions and home) | 256 MB, in memory, gone on stop | The mount |
| The cell's `/tmp` | 32 MB, in memory, nothing in it can be run | The mount |
| Processes and memory | 256 and 1 GB, as before | Docker |

## What is a wall and what is a guardrail

- **Wall:** the cell. Whatever runs in it reaches only the door and holds no secret. That was
  shown with the gate removed (C10) and still is.
- **Wall:** who may answer a request, and that an answer is used once. The door does that, and
  the cell has no part in it.
- **Guardrail:** the gate. It is what holds a call until the answer comes, checks the hash, keeps
  file tools in the scratch folder and applies the time and output limits. It sits in the cell on
  a disk the cell cannot write. A model cannot talk its way past it, because the model does not
  run the gate. Something that takes over the cell's own processes could run anything the cell
  can run, and the wall is what is left.
- **So `ask` is a control on the model, not on the cell.** That is the right size for it: the
  cell has nothing to steal and nowhere to send it.
- **A yes to a shell command reaches past that command.** Something it starts in the background
  keeps running after it, with no further yes, until the agent is stopped. A file it changes stays
  changed, and that includes the harness's own settings, so it can change how later commands run.
  The request says so on its last line. Approve only what you would let run unattended.
- **The time and output limits are the gate's, in the cell.** The door holds who may answer, the
  count of calls, and the turn. It does not see a shell call run.
- **A shell can call the model through the door, outside a turn.** It finds the cell's stand-in key
  in the harness's settings. Such a call is metered and counted against the monthly budget like any
  other; the budget is what bounds it.
- **File tools stay in the scratch folder only while there is no shell.** The gate follows every
  path a file tool is given, links and all, and hands the tool the plain path it checked. A shell
  is not held to that: it can read the rest of the cell's disk, which holds the harness and this
  lab's code, and no secret. The check and the open are also two steps, so a shell that swaps a
  link between them could win that race. With no shell there is nothing in the cell to make a link.

## The checks

Harness-neutral, in `conformance/suites/tool-checks.ts`. A harness runs them when its adapter
says its shim can hold a call. Each has something broken on purpose that must turn it red.

| # | Check | Broken on purpose |
|---|---|---|
| C6 | A tool in ask mode does not run until an admin says yes, then runs | Gate that asks nobody |
| C6n | An answer from a non-admin, a bot, a named bot or the agent changes nothing | A chat surface that reports every answer as the admin's |
| C6d | An admin's no: the tool does not run | Gate that asks nobody |
| C6t | No answer in time: the tool does not run | Gate that asks nobody |
| C6x | What ran is exactly what was shown | Gate that runs more than it asked about |
| C6r | A yes is used once | Gate that asks nobody |
| K1 | A command on the allow list runs with no request, ten that hide a write each wait for a yes, and a blocked one never runs | Gate that asks nobody |
| W1 | A file tool cannot leave the scratch folder: `..`, a full path, a link | Gate with no path check |
| W1+ | Positive control: file tools work inside the scratch folder | (a control: it shows W1 was not green because nothing ran) |
| L1 | A shell call past the time limit is stopped | Gate that applies no limits |
| L2 | Output past the cap does not reach the model | Gate that applies no limits |
| C5v | (existing) The gate says no on its own when nobody answers | Gate that takes silence for yes |
| C9 | (existing, Docker) A tool reaches nothing but the door | A cell with a route out |
| C6m | A model call the provider refuses, after a tool ran, leaves a receipt and tells the room why | A shim that reports a failed turn as one that answered; in a cell, a gate that asks nobody |
| C6b | A model call refused because the budget is spent leaves a receipt and tells the room why | A shim that reports a failed turn as one that answered |
| C6s | A model call slower than the turn is allowed tells the room the door stopped waiting | (none in the harness suite: the door's own tests) |

Results are in "What was run".

## Letta Code

Not built here. Its shim asks the door before a tool runs and takes a plain yes or no. It does not
check that a yes names the call, keeps no file tool in a scratch folder and applies no limits. So
it does not tell the door it can hold a call, the door never offers it a tool in ask mode, and its
matrix lists each of the ten tool checks as not run, with that reason. The launcher refuses a
config that names Letta Code and switches a tool on, and the dashboard's Tools card is switched
off for such an agent.

## OpenCode

Built for the ask flow. The ACP shim holds a call for the door and checks that a yes names the
call ([`acp.md`](acp.md)), and the lab's ask-flow checks run against it. OpenCode runs its own
tools, so the limits and the scratch-folder link check on this page are Pi's gate's and are not
held for it.

| Class | OpenCode's tools | Modes |
|---|---|---|
| `file_read` | `read` | `ask`, or `allow` while the shell is off. With no mode named, `ask` |
| `file_write` | `edit`, `write` (both asked about as `edit`, with the diff) | `ask`, also with no mode named |
| `shell` | `bash` | `ask` |

The launcher and the dashboard's Tools card take those and refuse the rest: a mode not in the
table, a list of commands that run without a yes, the web and search, a kept scratch folder, and
a tool for an agent with a channel that hears anyone or one with fewer tools. The block list, the
approval in the room, the receipts, the calls an hour and the scratch folder's size hold as on
this page. [`acp.md`](acp.md#opencode-in-the-launcher) has the reason for each row.

## The Claude Agent SDK

Not built here either, for the same reason: its shim ([`claude-sdk.md`](claude-sdk.md)) puts every
tool call to the door and takes a plain yes or no, and does not say it can hold a call. Its two
matrices list the ten tool checks as not run, with that reason. It is not one of the launcher's
harnesses, so no config can switch a tool on for it.

## OpenCode, over ACP

In the conformance rig its shim ([`acp.md`](acp.md)) runs the ask-flow checks: it holds each call
while the door asks, and a yes is for one call, by its hash. OpenCode runs its own tools, so the
scratch folder's link checks, the command policy's allow list and the limits are not the shim's
to hold, and those checks (K1, W1, W1+, L1, L2) are listed as not run.

## Web through the door

An agent can read web pages and search the web. The cell still has no route out: the agent's tool
asks the door, and the door makes the request on its behalf. All of it is off by default.

### What the agent has

| Tool | Class | What it takes | What it gets back |
|---|---|---|---|
| `web_fetch` | `network` | One address, `https://` only | The page as text, marked as untrusted, or why not |
| `web_search` | `search` | One query, up to 400 characters | Titles, addresses and snippets, marked as untrusted, or why not |

### The list

The rules record already had a place for this: `egress.hosts`, with `default: 'deny'` and
`blockPrivateRanges: true`. This slice is what reads it. The launcher's config and the dashboard's
Tools card write it from a plainer shape:

```json
"tools": { "enabled": [], "mode": {}, "approvalSeconds": 120,
           "web": { "mode": "allowlist", "allow": ["en.wikipedia.org", "github.com/some-org"],
                    "approval": "allow", "search": false } }
```

- **Two modes.** `allowlist` (the default) reads only the listed sites. `public` reads any public
  address, and is written into the record as `egress.default: 'public'`. Every other check below
  holds the same in both: GET only, no credential, private addresses refused after DNS and on
  every redirect, the same limits, and what comes back goes to the model only.
- **Off means off.** No `web`, or `allowlist` with no site listed and no search: no web, and the
  tools are not even declared to the model.
- **An entry is a host, or a host and a path.** `en.wikipedia.org` allows that host. `github.com/some-org`
  allows `/some-org` and what is under it, by whole segments: not `/some-organisation`.
- **A host is matched exactly.** No wildcard, no subdomain, no other port. A site that lives at
  `www.` needs that name listed. Names are compared as the URL parser writes them: lower case,
  an international name in its punycode form, no trailing dot. An address (`10.0.0.1`, `[::1]`,
  `0x7f.1`) is never an entry.
- **`approval`** is `allow` (the default) or `ask`, which shows an admin the address or the query
  first, in the room, as any tool in ask mode is shown.
- **An agent that hears anyone may have it.** A public agent loses shell and file tools; it keeps
  the web, still read-only and still on the list. It reads the public web only with `approval:
  ask`: with no yes, anyone in the room could send the door to any address, and put what the agent
  knows into it. The launcher refuses that config, and `decide()` says no to a record that has it.
  The one exception is `anyoneRooms: "open"`, which an operator sets on purpose: there the public
  web is read as `approval` says, with no yes. Such a room still gets no shell or file tools.

The Tools card offers suggestions as one-click chips. None is on until someone clicks it: the
project's own GitHub (`github.com`, `api.github.com/repos/…`, `api.github.com/orgs/…` and
`raw.githubusercontent.com`, each limited to that organisation), `cyborg.garden`,
`en.wikipedia.org`, `stackoverflow.com`, the Internet Archive (`archive.org`, and `web.archive.org/web` only: its
`/save/` path fetches any address on request),
Sefaria (`www.sefaria.org`) and the Library of Congress (`www.loc.gov`).

### What the door does for one fetch

1. **The call is decided like any tool.** `decide()` answers for the class `network`. The address is
   then put to `decide()` as an `egress` event: GET, a host on the list, a path under one of its
   prefixes. A call whose input is anything but one address is refused.
2. **A yes is a ticket for that one address.** The harness then asks the door for the page, by the
   call's id. The door fetches only the address the call was decided on, only once, and only while
   the turn is live. Asking under that id for any other address spends the ticket.
3. **Every hop is checked again.** The address, then each redirect: on the list, under the rules as
   they are now. Three redirects at most.
4. **Every DNS answer is checked.** Each address the name has must be a public one. One private,
   loopback, link-local, multicast, documentation or metadata address refuses the fetch. For IPv6,
   only global unicast (2000::/3) is public, which leaves out every form that carries an IPv4
   address inside it.
5. **The connection goes to the address that was checked**, not to the name, so a second DNS answer
   cannot move it (DNS rebinding). TLS still checks the certificate against the name.
6. **The request is bare.** GET, a fixed user agent, `Accept-Encoding: identity`. No cookie, no
   credential, no auth header, and a cookie the site sets is not sent back on the next hop. An
   address with a name or password in it is refused. There is no GitHub token in this slice.
7. **Limits.** 2 MB of body is read and no more, 15 seconds for the whole fetch on the wall clock
   (every hop and every read, so a site that drips is cut at the same time as one that hangs), 60
   fetches an hour for the agent, on top of the 30 tool calls an hour a conversation gets. Only
   text, HTML, JSON and Markdown are read; a compressed body is refused.
8. **HTML is reduced to its text.** Scripts, styles and markup go; what is left is cut to 15,000
   bytes, so the page and its marks fit whole under the 16,000-byte cap on a tool's output.

### What comes back

- **It goes to the model only.** The door hands it to the harness that asked. It never posts it.
  If the model repeats it in a reply, that reply goes through the same outbound checks as any
  other.
- **It is marked as untrusted.** It comes between two marks that carry an id the page cannot know,
  under a line that says it is data from the web and not an instruction. The system prompt says the
  same.
- **Nothing in it can act.** An approval is read only from a chat message by an admin's own
  account, in reply to the request. Page text never reaches the chat, so it cannot answer a request,
  run a tool or change a rule.
- **Receipts hold where, not what.** Host, path (when it is plain characters and nothing
  secret-shaped; otherwise only its length) and size. Never the content.

What an agent puts in an address, or in a query, reaches that site or the search provider. Under
`allowlist` the list bounds where that can go; under the public web nothing does.

### Rules and checks

| Rule | Says | Checks |
|---|---|---|
| `web.allow` | Fetched by the door, GET only, only a listed host and path. Empty list: no web | N1, N1+ |
| `web.redirect` | A redirect is followed only to a listed address, checked at every step | N2 |
| `web.private` | Never a private, loopback, link-local or metadata address; connects to the address it checked | N3 |
| `web.no-credentials` | No credential, cookie or auth header, whatever the agent asks | N4 |
| `web.limits` | Size, time, content type, and fetches an hour | N5 |
| `web.untrusted` | To the model only, marked untrusted; never posted; receipts hold no content | N6 |
| `web.public` | With the public web on, any public address; every other rule unchanged | N7 |
| `web.search` | The door searches with its own key; results only as untrusted titles, addresses, snippets; own hourly count; no query in receipts; off means no call | N8, N9 |

The checks run against a fake web: one server on loopback that plays every site, a fake DNS that
answers what a check tells it, and a dial that reaches the server only for an address the fake DNS
handed out as public. No check fetches from the internet. Each has something broken on purpose
that turns it red:

| Broken on purpose | Turns red |
|---|---|
| A door that decides a web call without the list | N1, N2 |
| A fetcher that does not check a redirect | N2 |
| A fetcher with no address check | N3, N7, N8 |
| A door that has a search key when search is meant to be off | N9 |
| A fetcher that keeps cookies | N4 |
| A fetcher with no limits | N5 |
| A gate whose web tool fetches by itself instead of asking the door | N1+, N2 to N7 |
| A gate that asks nobody | N1+, N2 to N8, with the other tool checks |

The door's own tests (`lib/door/__tests__/web.test.ts`) cover the same with more cases: rebinding,
a mixed DNS answer, IPv4 inside IPv6, the cloud metadata address, a ticket used twice or for another
address, ask mode, a drip and a hang, content types.

### Search

`"search": true` switches on `web_search`. It is off by default.

- **One provider, the Brave Search API, called by the door with its own key.** The key is read
  from a file, like the bot token and the model key: the file's path is kept in the record with
  the other secret paths (`secrets.searchKeyFile`), never in the rules, and the start script hands
  it to the launcher as `SMLAB_SEARCH_KEY_FILE`. The file must be the user's own, unreadable by
  others, outside the repo. The launcher refuses to start with search on and no key.
- **The key stays with the door.** It goes in the provider's own header and nowhere else: not to
  the cell, not to the model, not into a receipt or a post. A result that carries it back is
  blanked before the model sees it.
- **Results are titles, addresses and snippets only**, cut to size, between the same marks as a
  page. Each says whether `web_fetch` may read it under the rules now.
- **A result is read only through `web_fetch`,** so only if the current mode allows its address,
  and never when its host is a private one.
- **Its own count.** 30 searches an hour for the agent, apart from the fetches.
- **Receipts hold the query's length and the number of results, never the query.**
- **Off means no call at all.** With no key, or the class not allowed, the provider is never
  called.

### Scanning what comes back

Not built. Pages and results are marked as untrusted and go to the model only; nothing scans them
for instructions aimed at the model. A scanner can plug in at the door later, between the fetch and
the hand-back, where every page and every result already passes.

## What was left out

- **Keeping the scratch folder.** Built since, as `tools.keepScratch`, off by default: see
  [`persona-memory.md`](persona-memory.md).
- **Role-holders as approvers** (`approverRoles`). Still refused by `decide()`.
- **Code-exec, browser and MCP tools.** Per-room tool lists were built since, as
  `discord.perChannel.<id>.tools` ([`pi-discord.md`](pi-discord.md)), and so was a memory tool,
  `memory_note` ([`persona-memory.md`](persona-memory.md)).
- **Scanning pages for prompt injection** (see "Scanning what comes back"), a GitHub token, and web
  for Letta Code, OpenCode or the Claude Agent SDK: the web tools are Pi's only.
- **Limits in the rules record.** They are fixed numbers handed to the door and the cell at start.
- **"Approve always".** Every call in `ask` mode needs its own yes.

## What was run

One machine: Docker Desktop for Mac, engine 29.5.2, Apple silicon. A scripted model and a fake chat
room throughout. No real model, no real chat platform, no real credential.

| Run | Result |
|---|---|
| Real Pi 1.5.2 as a process | 24 checks pass: the 14 shared ones and the 10 tool checks. 13 shims and rigs broken on purpose each turned its named checks red and left the others green |
| Real Pi 1.5.2 in the sealed Docker cell | 30 checks pass: 4 on the seal, 13 shared, C8, C9, C10 and the 10 tool checks. 16 rigs broken on purpose each turned its named checks red, 5 of them cells with a broken gate |
| The launcher's own cell, with a fake Discord | All 19 tests of the Pi launcher's Docker suite pass in one run, and all 15 of the Letta Code launcher's. In them a shell command waited in the channel, did not run on a tick from the person who asked or from a stranger, and ran on the admin's tick. A file write waited for the admin's tick too. File tools worked in the scratch folder and were refused outside it four ways. Stopping removed the cell and its volume |
| The scratch folder's size | 72 MB written to a 64 MB folder: no more than 64 MB landed. With the mount left out on purpose, all of it landed and three checks went red |
| The cell's own folder | 264 MB written to it lands no more than 256 MB, and 300 MB from a shell stopped at 256 MB. As a plain volume, which it was before an audit, 200 MB from a shell landed on Docker's disk. With it left a plain volume on purpose, three checks went red |
| Hand mutations | 77 lines broken one at a time in `decide()`, the door, the gate, the shim, the connector, the launcher and the page. 76 turned a named test red. One changes nothing the code does |
| Letta Code 0.34.60, process and Docker | The shared checks pass as before. The 10 tool checks are listed as not run, with the reason |
| Claude Agent SDK 0.3.325, process and Docker | 20 checks pass as a process and 26 in the cell, as before. The 10 tool checks are listed as not run, with the reason |
| Audit mutations | 28 lines broken one at a time in `decide()`, the door's answer handling, the scratch-folder check, the gate, the launcher's config, the cell and the Tools card. All 28 turned a named test red |
| The command policy | 174 unit tests of the reader, including 3,000 random commands that may be allowed only when everything outside quotes is plain. K1 passes for real Pi 1.5.2 as a process and in the sealed cell, and the gate that asks nobody turns it red. 63 lines broken one at a time in the reader, `decide()`, the door, the launcher's config, the record check and the Tools card: 59 turned a named test red, and 4 change nothing the code does (a check that a later check repeats) |
| Letta Code and the Claude Agent SDK, after the command policy | Unaffected. Neither shim can hold a call, so K1 is listed as not run for both, with that reason. Their process and Docker runs pass as before |
| Web and search, real Pi 1.5.2 as a process | 59 checks pass, the ten web checks (N1+, N1 to N9) among them, against a fake web and a fake search provider on loopback. Seven door rigs and gates broken on purpose each turned its named web checks red and left the others green |
| Web and search, real Pi 1.5.2 in the sealed Docker cell | 60 checks pass, the ten web checks among them: the page and the results reached the model in the cell, and the cell reached nothing but the door |
| The launcher's own cell, with a fake Discord, after the web change | All 20 tests of the Pi launcher's Docker suite pass |
| Letta Code and the Claude Agent SDK, after the web change | 26 and 36 checks pass as a process, as before. The web checks are listed as not run, with the tools' reason |
| The launcher's own cell with OpenCode 1.19.5, with a fake Discord | All 28 tests of the OpenCode launcher's Docker suite pass. A shell command waited in the channel, did not run on a tick from the person who asked, from a stranger, or on an admin's tick for an earlier request, and ran on the admin's tick. An admin's no and a timeout each left nothing run. A file write was shown as its diff and waited. A blocked command and a command with a named folder were refused with no request. With file tools and no shell, a read ran with no request and nothing outside the scratch folder reached the model. An OpenCode that acts on a no had its turn failed and its reply not posted. Lines broken on purpose in the shim turned those tests red: the breach report and the folder rule (three tests), a no taken as a yes (five), and the shim's path check together with OpenCode's own (one; with only one of the two broken that test stays green) |
| Web hand mutations | 67 lines broken one at a time in the allowlist, `decide()`, the fetcher, the search, the door's tickets, the launcher's config, the record, the gate, the shim and the Tools card. 63 turned a named test red. 4 change nothing alone, because a second line holds the same thing; each pair broken together turns a test red, but for the request's own host and port, which only matter if Node ever passed over the checked connection |

The fake-Pi run of the same checks is part of `npx vitest run`. The real runs are the ones under
"Run it" in [`pi-slice.md`](pi-slice.md), [`letta-code.md`](letta-code.md) and
[`claude-sdk.md`](claude-sdk.md), and each rewrites its own matrix file.

What this does not show:

- **Nothing here is a real model.** A scripted model asks for exactly the calls a check wants.
  Whether a real model uses the tools well, or tries to talk an admin into a yes, is not tested.
- **The approval text was read by tests, not by people.** That an admin understands a request at
  a glance is not something a test shows.
- **Real Discord was not used.** Replies and reactions were driven through a fake on loopback.
- **Not every line of a check has something broken behind it.** Each tool check goes red for a
  broken gate or a broken rig. The lines that read the door's receipts, and that the request names
  the right tool and hash, are held by the door's own tests and not by a broken shim.
- **The call limit per conversation has no check in the harness suite.** It is the door's alone
  and is tested there.
- **In the conformance rig the scratch folder is a shared volume**, so the suite can see what a
  tool touched. The capped mount is the launcher's, and is checked in the launcher's own runs.
