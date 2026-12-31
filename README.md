# VoidShift

Tools that help you run your own box: a VPS, a Docker environment, or your own
Mac or Linux machine. They set up automations there that just keep running.

It is general automation first. AI agents are one tool, and a plain scheduled
script with no AI is just as much a first class job. You install only what you
need: a small core, with every tool opt in. It is built for solo developers and
small teams with a box of their own.

```sh
npm i -g @voidlabs.gg/voidshift
vsf setup      # pick the tools you want, with good defaults you can change
vsf serve      # the web page: see what is happening, and act on it
```

`vsf` is short for `voidshift`. The web page (`vsf serve`) is the main way to see
and act on things. The CLI is the source of truth, for scripts and for agents:
every button on the page runs one CLI command, and shows it.

> Early release. macOS and Linux today (awake is macOS only); Windows is next.

## Tools

Every tool is opt in. `vsf setup` asks which you want, `vsf add <tool>` and
`vsf remove <tool>` change that later.

| Tool | What it does |
|---|---|
| `agents` | Workflows that run in the background on your box, from a cron schedule or a label on a Linear or VoidTrack card. A step is a shell command or an AI agent (Claude Code or Codex), in any mix |
| `memory` | A markdown vault of notes, recalled into Claude Code and Codex before every prompt, and synced between machines through git |
| `awake` | Keeps a Mac running on battery with the lid closed, for a Mac that is your box. macOS only |

### A plain scheduled script, no AI

A workflow whose only step is a command is a cron job with a log, a history and a
place on the web page. It needs `agents` added and a project, which is a git
repository the script runs in. Nothing here calls an AI engine, and nothing
needs a tracker key or a Claude login.

```sh
vsf add agents
vsf agents project add backups --path ~/work/backups   # a git repository
mkdir -p ~/.config/voidshift/agents/defs/nightly-backup
cat > ~/.config/voidshift/agents/defs/nightly-backup/agent.json <<'EOF'
{
  "triggers": [{ "source": "cron", "schedule": "0 3 * * *", "task": "Nightly backup" }],
  "steps": [{ "id": "backup", "run": "sh scripts/backup.sh", "output": "none" }],
  "maxRounds": 1,
  "project": "backups"
}
EOF
vsf agents validate
vsf agents start                                       # the runner checks every minute
vsf agents run --workflow nightly-backup               # or fire it now
```

The schedule is in the box's time zone. Exit 0 is done and anything else fails the
run; the last line the command prints is the run's summary. A failed job shows up
under Needs you on the web page and in `vsf agents status`, and
`vsf agents runs --jobs` lists every run.

## Web page

`vsf serve` opens a local web page for your box. Home shows only what needs
you, with Retry, Dismiss and Open PR. Work lists runs and each run's steps and
logs. Automations draws every workflow as a flowchart, with the loops a
"changes needed" verdict takes. Schedule, Health, Tools and Settings are there
too.

It shows and does what the CLI already does and nothing more: every button runs
one existing command, and the command is shown on hover and in each message.

```sh
vsf serve                  # http://127.0.0.1:4790
vsf serve --port 5000
```

It listens on `127.0.0.1` only. Requests whose `Host` or `Origin` is not this
server are refused, and actions need a custom header, so another website in
your browser cannot drive it.

### Reaching it from your phone or laptop

On a box that is not in front of you, the easy private way is Tailscale. Let it
proxy the page, then tell `vsf serve` the name you will use so that `Host` is
accepted:

```sh
tailscale serve --bg 4790
vsf serve --host-name my-box.my-tailnet.ts.net
```

`--host-name` can be repeated or comma separated. Tailscale keeps the page
private to your tailnet; VoidShift adds no login of its own, so do not expose
the port any other way. Without Tailscale, forward the same port on both ends,
since the page only answers to `127.0.0.1:4790`:
`ssh -L 4790:127.0.0.1:4790 you@the-box`.

Adding and removing a tool from the page works for tools that ask nothing; one
that needs a question (a key, a password) tells you to run the command in a
terminal. Times on the Schedule page are shown in the box's time zone when it is
not your device's, because that is the zone cron fires in.

## Platform support

- **macOS and Linux** are supported today. `awake` is macOS only, and `vsf tools`
  says so on Linux.
- **Windows** is next.
- The background runner is a launchd agent on macOS and a systemd user timer on
  Linux. On a server, run `sudo loginctl enable-linger $USER` so it keeps going
  after you log out and after a reboot.
- On Linux, agents run with permissions skipped (`--dangerously-skip-permissions`
  for Claude, `--dangerously-bypass-approvals-and-sandbox` for Codex), so no step
  ever waits on a prompt and the runner's user account is the boundary. Run it as
  a dedicated user with no sudo that holds only the keys it needs, never as root,
  and enable lingering for it from an admin account
  (`sudo loginctl enable-linger <user>`). `vsf doctor` warns when the runner user
  has sudo.

## Reference

### agents

Five agents, installed into Claude Code (and Codex if you use it):

| Agent | What it does |
|---|---|
| Plan | plans a card against the code |
| Plan review | checks a plan before it is published |
| Publish | posts the plan to the card and hands it over |
| Dev | implements the plan and opens a draft PR |
| QA | CI, then code review, then a usability check in a headless browser |

Use them yourself (`/vs-plan ENG-123` in Claude Code), or let a **workflow**
run them. A workflow starts when one of your Linear or VoidTrack cards gets a
label, or on a schedule, runs its steps in order in a project (a git repository
on your box), and sends work back to the step that made it when a check fails:

```
when ENG + vs-plan:  Dev → QA  in tether-relay
```

Triggers, as `--trigger` takes them:

```
ENG:vs-plan                           # a Linear card in ENG assigned to you gets vs-plan
voidtrack:ORG:vs-plan                 # the same for VoidTrack (vsf agents key --voidtrack)
"cron:0 5 * * 1:Update dependencies"  # every Monday 05:00, no card, on its own branch
```

A schedule fires once when due (a missed one is made up within a day) and
`vsf agents run --workflow NAME` fires it now. The runner checks every minute,
works in its own copy of the repo so your checkout is never touched, and keeps two
labels on the card as it goes: the stage (`vs-planning`, `vs-plan-review`,
`vs-dev`, `vs-qa`, `vs-<id>` for a step of your own, then `vs-qa-verified` or
`vs-parked`) and the round (`vs-v1`, `vs-v2`). On the card it posts the plan, one
comment per step of your own, and one final comment.

```sh
vsf agents status [--json]         # what needs you first, then the runner and the card each workspace is on
vsf agents dismiss ENG-1 | --older 7d  # hide what needs you until it fails again
vsf agents run ENG-123 [--from qa] # run one card now, in this terminal
vsf agents start | stop | restart  # the background runner (stop cancels its cards)
vsf agents pause | resume          # pick up no new cards for a while
vsf agents cancel | retry ENG-123  # stop a card, or queue a parked one again
vsf agents runs | show ENG-123     # what happened, step by step
vsf agents logs [ENG-123] [-f]     # the runner log, or a card's step logs
vsf agents workflows               # workflows in the order they match
vsf agents workflow add|edit|show|rename|move|rm
vsf agents projects | project add|edit|show|rename|rm
vsf agents workspace add|list|rm   # folders of repos, each with its own queue
vsf agents homes | link DIR        # where the agents are installed
vsf agents clean [--nightly]       # old worktrees and run logs; the runner also runs --nightly after 03:00 daily (merged or closed PRs, worktrees idle 14d, runs over 30d)
vsf agents validate [DIR]          # check the config and agent folders
```

Each workspace has one queue: cards in different workspaces run side by side,
two cards in one workspace one after the other. Projects are in the `default`
workspace until you move them:

```sh
vsf agents workspace add solvia --root ~/work/solvia   # steps carry ~/work/solvia/CONTEXT.md
vsf agents project edit erp --workspace solvia --match DS06
```

`--match` names a tracker project (or its first word, so `DS06` matches "DS06
Atleurope ERP"). A card of that project runs in the matching project, in any
workspace, before the workflow's own project is considered.

Two settings keep runs inside your Claude subscription. `vsf config set
agents.maxRuns 2` caps how many cards run at once over every workspace (0, the
default, is no cap). Every 5 minutes the runner reads your 5 hour window with
Claude Code's login, read only, and once it reaches `agents.pauseAt` percent
(90 by default, 0 turns it off) no new run starts until the window resets;
running cards finish. `vsf agents status` shows the window, and each run's
`run.json` keeps the tokens and estimated cost of every step. Naming a card,
`vsf agents run CARD`, starts it anyway.

A workflow can also be a folder you write by hand,
`~/.config/voidshift/agents/defs/NAME/agent.json`, with its prompt files next to
it. Steps are the built-in ids above or your own:

```json
{
  "triggers": [{ "source": "cron", "schedule": "0 7 * * 1-5", "task": "Morning brief" }],
  "steps": [{ "id": "brief", "prompt": "brief.md", "output": "none", "model": "haiku", "timeoutMinutes": 10 }],
  "maxRounds": 1,
  "project": "tether-relay",
  "writeBack": { "labels": true, "state": null, "comment": true, "steps": true }
}
```

A step's `output` is `plan`, `verdict`, `commits`, `publish` or `none`; a failed
`verdict` sends the work back to the nearest `plan` or `commits` step. `engine`,
`model` and `timeoutMinutes` fall back to the config, and `write` to true only
for `commits`. A `commits` step pushes its round and opens a draft PR each time
it runs; with `"push": false` it keeps its commits local, and a later `publish`
step pushes once and opens the draft PR, so review and check rounds before it cost
no CI. A `publish` step takes no prompt; the others take one `prompt`
file or `skill`, which must ask for a `RESULT:` line (`plan`, `commits`) or a
`VERDICT:` line (`verdict`). `writeBack` applies to card runs: `state` moves a
verified card there (`null` never moves it), `labels: false` only takes the
trigger label off, `comment: false` skips the closing comment, and `steps: false`
skips the comment each of your own steps posts when it ends (its outcome, time,
tokens and cost, then the agent's answer or the last 40 lines a command printed,
cut at 4,000 characters). While one of your steps runs the card carries
`vs-<id>`, for example `vs-editor`, so its id must not make a trigger label. Edit
the file, then `vsf agents validate`.

A step can run a shell command instead of an agent: `"run": "node sweep.mjs"`
with `output: "none"`. Exit 0 is done, anything else fails the run, and the last
line it prints is the step's summary. A run made only of command steps works in
the project folder, with no worktree or branch. A step with
`"handoff": "WORKFLOW"` hands cards on: every `HANDOFF: ENG-12` line in its
output queues that card for the named workflow, which runs it as a run of its
own, label or not. The card leaves the queue once its run has started.

Scheduled runs are jobs: the Runs list keeps to card runs (`vsf agents runs
--jobs` lists the scheduled ones), and a scheduled run that opened no pull
request removes its worktree and branch.

`vsf agents status` leads with what needs you: a card whose latest run is
parked ("stuck") or failed, a scheduled job whose last run failed, and problems
on the box that stop work: the engine login failing or ending within a week, a
tracker that refuses its API key (401 or 403, not a timeout), a runner that was
started and is not running, and the 5 hour window held. Each item says what
happened in plain words; `vsf agents dismiss` hides a card or job until it fails
again. A run cut off by a restart, an update or a killed step is recorded as
interrupted, not failed, and queued again once on the runner's next pass; one cut
off twice is failed. `vsf agents stop` and `cancel` cancel instead. When an agent
ends without a `RESULT:` line it is asked for one in the same session (Claude)
before the run parks. Workflows whose projects share one repo folder take a lock
in its git dir around fetch and worktree changes. A box that runs only command
steps is never asked about an engine login.

### memory

A folder of markdown notes, one topic per note, with an `INDEX.md` holding one
keyword line per note. Before every prompt, the words you type are matched
against the index and the best notes are handed to Claude Code or Codex. A
`memory` skill tells them how to read the vault and when to write a note:
decisions and their why, dead ends, things that are not obvious from the code.
Background agents read it for each card and save what they learn.

```sh
vsf memory status          # the vault and where recall is on
vsf memory search WORDS    # notes recall would bring up
vsf memory try "a prompt"  # exactly what recall would add to that prompt
vsf memory check           # notes missing from INDEX.md, broken links
vsf memory sync            # pull and push the vault through its git remote
vsf memory on | off        # turn recall on or off
```

To share the vault between machines, make it a git repository with a remote
named `origin` (any host; a private repository). `vsf memory sync` commits new
notes, rebases onto the remote and pushes. It also runs in the background from
the recall hook when the last sync is over ten minutes old, and the agents
runner syncs before and after every run. When a note changed on both sides,
the remote's version stays and this machine's copy is saved beside it as
`note.conflict-<machine>-<time>.md`, so nothing is lost.

Setup creates a vault at `~/memory` or uses one you already have. Codex asks you
to trust the recall hook once: run `/hooks` in Codex.

### awake

macOS only. For a Mac you use as your box.

```sh
vsf awake on [--until 7am | --for 6h] [--battery 20]
vsf awake status
vsf awake logs [-f]     # what the watchdog decided
vsf awake off
```

Setup asks for your Mac password once to add a rule that allows only
`pmset -a disablesleep 0|1`. A small watchdog checks every minute and turns
sleep back on when the battery runs low, the Mac gets hot, a timer ends or it
restarts. Keep a closed Mac out of a bag: with no airflow it runs hot.

### Your profile

Every agent run carries your profile, on any machine, without touching your
Claude or Codex folder. `vsf agents profile init` creates
`~/.config/voidshift/agents/profile/`:

- `RULES.md` is added to every step's prompt (style, commit rules, tone).
- `claude-settings.json` is passed to Claude runs with `--settings`, so hooks
  come along. `{{profile}}` stands for the folder, so hook scripts can live in it.

Setup also asks what the runner does to agent commits before it pushes them:
remove AI co-author lines, and add `Signed-off-by` for repos that ask for a
DCO. Only the new commits of that step are rewritten, never pushed ones.

## What to know

- **Your own logins.** Agents run the official `claude` and `codex` CLIs you
  already use, signed in with your own account. VoidShift never reads or
  stores those credentials. Tracker API keys (Linear, VoidTrack) live in your
  macOS Keychain, or on Linux in `~/.config/voidshift/agents/secrets.json`
  (mode 0600).
- **Trust.** The Dev agent can run shell commands inside its copy of the repo
  so it can install and test. Review its pull requests like any other.
- **Your config** lives in `~/.config/voidshift`.
- **A setup you stop with Ctrl+C** is not lost: run `vsf setup` or
  `vsf add <tool>` again and it says it is finishing the last one.

```sh
vsf doctor                     # check everything is set up, and whether an update is out
vsf config [tool]              # every saved setting
vsf config set KEY VALUE       # e.g. vsf config set agents.models.dev opus
vsf config edit [tool]         # edit settings in $EDITOR, checked before saving
vsf update                     # update VoidShift and every tool you added
vsf tools                      # list tools
vsf serve                      # a local web page for your box
```

Read commands take `--json`. Workflow and project names can be shortened to
any unique start, e.g. `tether` for `tether-relay-build`.

## Development

```sh
pnpm install
pnpm test
node packages/cli/src/main.ts
```

Node 22.18 or newer runs the TypeScript sources directly. Each package
releases on its own: bump its `package.json` and push `agents-v0.5.0` (or
`cli-v`, `memory-v`, `awake-v`), and CI publishes only that package. A plain
`v*` tag publishes all four at one version. Tools declare the CLI contract
they were built for; a CLI that is too old refuses to load them and says to
run `vsf update`.

## License

Apache-2.0. See [LICENSE](LICENSE).
