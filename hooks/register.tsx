import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Run } from '../types'
import {
  BRIEF,
  isLive,
  reconcile,
  pingFor,
  nudgeDue,
  nudgeFor,
  todoMarks,
  REPORT_TOOL,
  applyReport,
  parsePlanLine,
  bar,
  clock,
  describeCall,
  doing,
  dueForPing,
  etaLeft,
  glyph,
  progress,
  prune,
  attention,
  labelGaps,
  timeline,
  segments,
  currentIndex,
  rowHeight,
  stats,
  compact,
  shortModel,
  goalSuffix,
  finishTurn,
  revive,
  kidsOf,
  slotOf,
  blockHeight,
  tree,
  type ReportInput,
} from './model'

// Bump a shape tag when that value's fields change: it declines what an older
// version stored, which outlives a reload.
const runs = atom({ plugin: 'subagents-panel', key: 'runs' } as const, [], { shape: 'runs-2' })
const selected = atom({ plugin: 'subagents-panel', key: 'selected' } as const, null, { shape: 'selected-1' })
const composing = atom({ plugin: 'subagents-panel', key: 'composing' } as const, false, { shape: 'composing-1' })
const now = atom({ plugin: 'subagents-panel', key: 'now' } as const, 0, { shape: 'now-1' })
const archived = atom({ plugin: 'subagents-panel', key: 'archived' } as const, 0, { shape: 'archived-1' })
const startOpened = atom({ plugin: 'subagents-panel', key: 'startOpened' } as const, false, { shape: 'start-opened-1' })
const doneTodos = (rs: Run[]) => rs.reduce((n, r) => n + r.todos.filter(t => t.status === 'done').length, 0)

const PANE = 'subagents'
const TITLE = 'Subagents'
const KEEP = 100

const keyOf = (r: Run) => r.agentId ?? r.id

/** The status line entry while any agent is live: "⠿ 3 subagents: 1 running, 2 idle". */
function statusLine(list: Run[]): string | undefined {
  const running = list.filter(r => r.status === 'running').length
  const idle = list.filter(r => r.status === 'idle').length
  if (!running && !idle) return undefined
  const parts = [running ? `${running} running` : '', idle ? `${idle} idle` : ''].filter(Boolean).join(', ')
  return `${SGR(33, '⠿')} ${running + idle} subagent${running + idle > 1 ? 's' : ''}: ${parts}`
}

const SGR = (n: number, s: string) => `\x1b[${n}m${s}\x1b[0m`
const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g, '').length
/** Adds `seg` to the status line's text: on the first row with room for it, else on a row of its own. */
function withSegment(text: string | null, seg: string, columns: number): string {
  if (!text) return seg
  const lines = text.split('\n')
  const at = lines.findIndex(l => visible(l) + 3 + visible(seg) <= columns - 2)
  if (at < 0) return `${text}\n${seg}`
  lines[at] = `${lines[at]} ${SGR(2, '│')} ${seg}`
  return lines.join('\n')
}

/** The bar: yellow while it runs, green once done, red if it failed; stopped draws dim. */
const barColor = (r: Run) => (r.status === 'done' ? 'green' : r.status === 'failed' ? 'red' : 'yellow')
const statusColor = (r: Run) =>
  r.status === 'running' ? 'yellow' : r.status === 'idle' ? 'cyan' : r.status === 'done' ? 'green' : r.status === 'failed' ? 'red' : 'gray'

/** Opens the pane; resolves whether a surface draws it now. */
async function openPane($: EngineInterface, focus = false): Promise<boolean> {
  await update($, now, () => Date.now())
  const opened = await $.ui.open({ id: PANE, title: TITLE, columns: 56, backgroundColor: 'transparent', ...(focus ? { focus: true as const } : {}) })
  return opened.isPlaced
}

// An unasked pane waits undrawn on a narrow terminal (below 144 columns, 110 once
// the person has opened it): say so once, and keep a status line entry instead.
let hinted = false

async function togglePane($: EngineInterface): Promise<boolean> {
  if ((await $.ui.panes()).some(p => p.id === PANE)) {
    await $.ui.close({ id: PANE })
    return false
  }
  await openPane($, true)
  return true
}

async function patch($: EngineInterface, agentId: string, fn: (r: Run) => Run): Promise<boolean> {
  let hit = false
  await update($, runs, list =>
    list.map(r => {
      if (r.agentId !== agentId) return r
      hit = true
      return fn(r)
    }),
  )
  return hit
}

/**
 * A tool result with a stale-plan reminder appended, when one is due; undefined
 * otherwise. Never throws: the tool already ran, and a failure here must not rerun it.
 */
async function withNudge($: EngineInterface, agentId: string, res: unknown): Promise<unknown> {
  try {
    const r = res as { deny?: string; context?: readonly string[] }
    if (r.deny !== undefined) return undefined
    const run = (await read($, runs)).find(x => x.agentId === agentId)
    if (!run?.nudgeArmed) return undefined
    await patch($, agentId, x => ({ ...x, nudgeArmed: false }))
    return { ...r, context: [...(r.context ?? []), nudgeFor(run)] }
  } catch {
    return undefined
  }
}

/**
 * Sends `text` to a running agent. `$.session.send` does not throw on a failed
 * delivery, it answers `{ isDelivered: false, reason }`: say so in a toast.
 * `background` sends (timer pings nobody asked for) stay silent either way: in
 * auto mode each one is judged by the classifier like a SendMessage call, and a
 * missing verdict would toast every `pingSeconds`. The footer's alerts already
 * flag a silent agent.
 */
async function sendTo($: EngineInterface, run: Run, text: string, what: string, background = false): Promise<boolean> {
  if (!run.agentId) return false
  try {
    const sent = await $.session.send({ to: { agentId: run.agentId }, text })
    if (!sent.isDelivered) {
      if (!background) await $.ui.toast(`${what} to ${run.type} not delivered: ${sent.reason}`)
      return false
    }
    if (!background) await $.ui.toast(`${what} sent to ${run.type}`)
    return true
  } catch (err) {
    if (!background) await $.ui.toast(`${what} to ${run.type} failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

async function stopRun($: EngineInterface, run: Run): Promise<string> {
  if (!run.agentId) return 'no agent id to stop'
  try {
    await $.tool.call({ tool: 'TaskStop', task_id: run.agentId } as never)
    await patch($, run.agentId, r => ({ ...r, status: 'stopped', endedAt: Date.now(), currentTool: undefined }))
    return 'stopped'
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await $.ui.toast(`Could not stop ${run.type}: ${msg}`)
    return msg
  }
}

/**
 * Shows the agent's transcript in the main view, or the main conversation when
 * `agentId` is absent. The engine only allows it from the person's own input (a press).
 */
async function viewRun($: EngineInterface, agentId: string | undefined, name: string): Promise<void> {
  try {
    const r = await $.ui.view(agentId ? { agentId } : {})
    if (r.deny) await $.ui.toast(`Can't open ${name}: ${r.deny}`)
  } catch (err) {
    await $.ui.toast(`Can't open ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export const register: Register = (on, options) => {
  // Options arrive as set in /config or settings.json: numbers, numeric strings, or unset.
  const num = (v: unknown, d: number) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  const autoOpen = options.autoOpen !== false && options.autoOpen !== 'false'
  const openOnStart = options.openOnStart !== false && options.openOnStart !== 'false'
  const pingMs = num(options.pingSeconds, 90) * 1000
  const keepMs = num(options.keepFinishedSeconds, 10) * 1000

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.tool.register({
      name: 'report',
      description:
        'For subagents: report your plan and progress to the Subagents panel. Send the FULL ordered todo list each time ' +
        '(each item {text, status: pending|in_progress|done}) and eta_seconds, your best estimate of the time left. ' +
        'Call it right after reading your brief, whenever a todo changes status, and when asked for a status check.',
      inputSchema: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            description: 'Your ordered todos, 3-8 items, first to last.',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'A few words.' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
              },
              required: ['text', 'status'],
            },
          },
          eta_seconds: { type: 'integer', minimum: 0, description: 'Estimated seconds until you finish.' },
          note: { type: 'string', description: 'Optional: what you are doing right now, a few words.' },
        },
      },
      // Listed up front, not behind ToolSearch: agents do not go looking for it.
      isDeferred: false,
    })
    $.ui.status(undefined)
    await $.command.register({
      name: 'subagents',
      description: 'Show or hide the Subagents panel (`/subagents open` brings it forward, `/subagents clear` drops finished rows)',
    })

    // One tick a second: moves clocks and spinners, and pings quiet agents.
    let tick = 0
    $.clock.every(1000, () => {
      void (async () => {
        const at = Date.now()
        let list = await read($, runs)
        // Finished rows leave `keepFinishedSeconds` after they end.
        const kept = prune(list, at, keepMs)
        if (kept.length !== list.length) {
          const gone = list.filter(r => !kept.includes(r))
          await update($, archived, n => n + doneTodos(gone))
          list = await update($, runs, rs => prune(rs, at, keepMs))
          const sel = await read($, selected)
          if (sel && !list.some(r => keyOf(r) === sel)) {
            await update($, selected, () => null)
            await update($, composing, () => false)
          }
          await update($, now, () => at)
        }
        // Idle agents keep the clock going: their elapsed time grows and the engine may end them.
        if (!list.some(isLive)) return
        await update($, now, () => at)
        if (++tick % 5 !== 0) return
        for (const r of dueForPing(list, at, pingMs)) {
          await patch($, r.agentId!, x => ({ ...x, lastPingAt: at }))
          await sendTo($, r, pingFor(r), 'Status ping', true)
        }
        // Reconcile with the engine's own view: idle agents, ends and kills we did not see,
        // and agents that lost their row.
        try {
          const live = await $.agent.list()
          await update($, runs, rs => reconcile(rs, live, at).slice(-KEEP))
        } catch {
          // Listing is best effort.
        }
      })()
    })

    // Open the pane once per session at start; a reload re-runs session.start, and
    // must not bring back a pane the person closed. Below 144 columns it waits undrawn.
    if (openOnStart && e.isInteractive && !(await read($, startOpened))) {
      await update($, startOpened, () => true)
      try {
        await openPane($)
      } catch {
        // Best effort: never hold up the session's start.
      }
    }
    return started
  })

  on('command.run', { command: 'subagents' }, async ($, e) => {
    const arg = (e.args ?? '').trim()
    if (arg === 'open') {
      await openPane($, true)
      return { text: 'Subagents panel opened.' }
    }
    if (arg === 'clear') {
      const gone = (await read($, runs)).filter(r => !isLive(r))
      await update($, archived, n => n + doneTodos(gone))
      await update($, runs, list => list.filter(isLive))
      await update($, selected, () => null)
      return { text: 'Finished subagents cleared.' }
    }
    return { text: (await togglePane($)) ? 'Subagents panel opened.' : 'Subagents panel closed.' }
  })

  // Every subagent gets the reporting brief and a row.
  on('agent.spawn', async ($, e, next) => {
    const briefed = e.prompt.includes(REPORT_TOOL) ? e : { ...e, prompt: e.prompt + BRIEF }
    const started = await next(briefed)
    if (started.deny !== undefined) return started

    const parent = e.parentAgentId ? (await read($, runs)).find(r => r.agentId === e.parentAgentId) : undefined
    const parentCur = parent ? currentIndex(parent) : -1
    const run: Run = {
      id: started.agentId ?? e.tool_use_id,
      agentId: started.agentId,
      parentId: e.parentAgentId,
      parentTodo: parent && parentCur >= 0 ? parent.todos[parentCur].text : undefined,
      type: e.subagentType || 'agent',
      description: e.description,
      model: started.model,
      status: 'running',
      startedAt: Date.now(),
      toolCalls: 0,
      todos: [],
    }
    // A spawn for an agent already listed is a resume (a background agent picked up
    // again): keep its row, clock, todos and nesting; only revive it.
    await update($, runs, list => {
      const known = list.find(r => keyOf(r) === keyOf(run))
      if (known) return list.map(r => (r === known ? { ...revive(r), model: run.model || r.model } : r))
      return [...list, run].slice(-KEEP)
    })
    if (autoOpen && !(await openPane($)) && !hinted) {
      hinted = true
      await $.ui.toast('Subagents running: type /subagents to show the panel (terminal too narrow to open it by itself)')
    }
    return started
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: REPORT_TOOL }, async ($, e) => {
    const agentId = e.agentId
    if (!agentId) return { result: 'ignored: only subagents report to the panel' }
    const hit = await patch($, agentId, r => ({ ...applyReport(revive(r), e as unknown as ReportInput, Date.now()), reportVia: 'tool' }))
    return { result: hit ? 'ok' : `ignored: no panel row for agent ${agentId}` }
  }).catch(() => ({ result: 'ok (panel update failed; carry on)' }))

  // Tracks what each subagent is doing; the main session's calls pass untouched.
  on('tool.call', async ($, e, next) => {
    const agentId = e.agentId
    if (!agentId || e.tool === REPORT_TOOL) return next(e)
    const label = describeCall(e.tool, e as unknown as Record<string, unknown>)
    await patch($, agentId, r => ({ ...revive(r), currentTool: label, toolCalls: r.toolCalls + 1, lastActivityAt: Date.now() }))
    try {
      const res = await next(e)
      return ((await withNudge($, agentId, res)) ?? res) as typeof res
    } finally {
      await patch($, agentId, r => (r.currentTool === label ? { ...r, currentTool: undefined } : r))
    }
  }).catch(($, e, next) => next(e))

  // Each model step of a subagent: its context size, shown as tokens on the stats line, and its
  // PLAN: line (agents whose tools: allowlist leaves out the report tool report that way).
  // A stale plan arms a reminder as a step starts; its next tool result carries it. The engine
  // runs a step's tools while the step still streams, so nothing here is decided mid-step.
  on('turn.step', async function* ($, e, next) {
    const agentId = e.agentId
    if (!agentId) return yield* next(e)
    const at = Date.now()
    await patch($, agentId, r => (nudgeDue(r, at) ? { ...r, nudgeArmed: true, lastNudgeAt: at } : r)).catch(() => false)
    const result = yield* next(e)
    const u = result.usage
    const tokens = u
      ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0)
      : 0
    await patch($, agentId, r => ({
      ...revive(r),
      steps: (r.steps ?? 0) + 1,
      ...(tokens > 0 ? { tokens, lastActivityAt: Date.now() } : {}),
    }))
    const plan = parsePlanLine(result.answer)
    if (plan) await patch($, agentId, r => ({ ...applyReport(revive(r), plan, Date.now()), reportVia: r.reportVia ?? 'line' }))
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId) {
      const at = Date.now()
      const list = await read($, runs)
      await patch($, e.agentId, r => finishTurn(r, e.reason, at, list))
    }
    return done
  })

  // Drawn inside the person's own status line, not as a pinned notice (those draw as warnings).
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const seg = statusLine(await read($, runs))
    return next(seg ? { ...e, props: { ...e.props, text: withSegment(e.props.text, seg, e.props.columns) } } : e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    // Not every surface draws a text box; there the message control is hidden.
    const Input = 'Input' in ui ? ui.Input : undefined
    const list = await read($, runs)
    const at = Math.max(await read($, now), Date.now() - 1000)
    const sel = await read($, selected)
    // The pane's own body, inside its frame, not the terminal (`viewport` is the whole screen).
    const width = Math.max(12, e.props.bodyColumns ?? 56)
    // Measured live in 2.1.316: with no pinned status notice (this mod sets none) a docked pane shows
    // one row more than `bodyRows`. Padding to the real height keeps the footer on the bottom edge.
    // (`height="100%"` with a spacer does not work: the body has no fixed height.)
    const room = Math.max(4, (e.props.scroll?.bodyRows ?? 24) + (e.props.placement === 'dock' ? 1 : 0))

    const pick = sel ? list.find(r => keyOf(r) === sel) : undefined
    const viewing = e.props.view?.agentId
    if (pick) {
      const isComposing = await read($, composing)
      const { done, total } = progress(pick)
      const left = etaLeft(pick, at)
      const back = () => {
        void update($, selected, () => null)
        void update($, composing, () => false)
      }
      return (
        <Box flexDirection="column">
          <Box>
            <Button key="back" label="‹ back" hotkey="b" plain onPress={back} />
          </Box>
          <Text bold>
            {glyph(pick, at)} {pick.type} <Text dimColor> {shortModel(pick.model)}</Text>
          </Text>
          <Text dimColor>{pick.description}</Text>
          <Text dimColor>
            {total ? `${done}/${total} · ` : ''}
            {clock((pick.endedAt ?? at) - pick.startedAt)}
            {left !== undefined ? <Text color="cyan"> · ETA {clock(left)}</Text> : null}
            {pick.tokens ? <Text dimColor> · {compact(pick.tokens)}</Text> : null}
          </Text>
          <Text color={barColor(pick)} dimColor={pick.status === 'stopped'} wrap="truncate">
            {bar(pick, at, width)}
          </Text>
          <Text dimColor>{doing(pick)}</Text>
          <Text> </Text>
          <Text bold>TODOs</Text>
          {pick.todos.length === 0 && <Text dimColor>No TODOs reported yet.</Text>}
          {todoMarks(pick).map((m, i) => (
            <Text
              color={m === 'current' ? 'cyan' : undefined}
              dimColor={m === 'done' || m === 'unclosed'}
              strikethrough={m === 'done'}
            >
              {String(i + 1).padStart(2)}. {m === 'done' ? '✓' : m === 'current' ? '▸' : m === 'unclosed' ? '·' : '◦'} {pick.todos[i].text}
            </Text>
          ))}
          <Text> </Text>
          {pick.agentId && !isComposing && (
            <Box gap={2}>
              {viewing === pick.agentId ? (
                <Button key="view" label="‹ main" hotkey="o" plain onPress={() => void viewRun($, undefined, 'the main conversation')} />
              ) : (
                <Button key="view" label="open" hotkey="o" plain onPress={() => void viewRun($, pick.agentId, pick.type)} />
              )}
              {/* While its transcript is open, the prompt's Enter already goes to the agent. */}
              {isLive(pick) && Input && viewing !== pick.agentId && (
                <Button key="msg" label="message" hotkey="m" plain onPress={() => void update($, composing, () => true)} />
              )}
              {isLive(pick) && (
                <Button key="ping" label="ask for ETA" hotkey="e" plain onPress={() => void sendTo($, pick, pingFor(pick), 'ETA request')} />
              )}
              {isLive(pick) && (
                <Button key="stop" label="stop" hotkey="s" plain onPress={() => void stopRun($, pick)} />
              )}
            </Box>
          )}
          {isComposing && pick.agentId && Input && (
            <Input
              key="compose"
              label={`Message ${pick.type}`}
              placeholder="what should it know or do?"
              submitLabel="send"
              autoFocus
              onSubmit={(value: string) => {
                const text = value.trim()
                void update($, composing, () => false)
                if (text) void sendTo($, pick, text, 'Message')
              }}
            />
          )}
        </Box>
      )
    }

    const kids = kidsOf(list, at)
    const roots = kids.get(undefined) ?? []
    // The footer: a task timeline, agents that need a look, and how many cards didn't fit.
    const line = timeline(list, await read($, archived))
    const alerts = attention(list, at, pingMs || 90_000)
    const MAX_ALERTS = 3
    const alertRows = Math.min(alerts.length, MAX_ALERTS) + (alerts.length > MAX_ALERTS ? 1 : 0)
    const timelineRows = line.done + line.current + line.upcoming ? 2 : 0
    const footerRows = (more: boolean) => {
      const body = timelineRows + alertRows + (more ? 1 : 0)
      return body ? body + 1 : 0
    }
    // Blocks differ in height (todos, nested children): keep the roots that fit, top first.
    const fit = (reserve: number) => {
      const out: Run[] = []
      let h = list.length ? 0 : 1
      for (const r of roots) {
        const bh = blockHeight(r, kids)
        if (h + bh + reserve > room && out.length) break
        h += bh
        out.push(r)
      }
      return { out, h }
    }
    let { out: shown, h: used } = fit(footerRows(false))
    if (shown.length < roots.length) ({ out: shown, h: used } = fit(footerRows(true)))
    const hasMore = shown.length < roots.length
    used += footerRows(hasMore)
    // One agent's block: header, stats, bar, todos; each child sits under the todo that launched it.
    const block = (run: Run, depth: number, seen: Set<string>): JSX.Element => {
      seen.add(keyOf(run))
      const st = stats(run, at)
      const indent = '  '.repeat(Math.min(depth, 6))
      // 100% of the body: whatever the indent and the two-cell gutter leave.
      const barWidth = Math.max(4, width - indent.length - 2)
      const mine = (kids.get(keyOf(run)) ?? []).filter(k => !seen.has(keyOf(k)))
      const under = (slot: number) => mine.filter(k => slotOf(run, k) === slot).map(k => block(k, depth + 2, seen))
      const marks = todoMarks(run)
      const model = shortModel(run.model)
      // Header cells left for the goal: indent, glyph + space, type, two-space gap, model.
      const room = width - indent.length - 2 - run.type.length - 2 - model.length
      return (
        <Box flexDirection="column">
          <Button key={`row-${keyOf(run)}`} plain onPress={() => void update($, selected, () => keyOf(run))}>
            {indent}
            <Text color={statusColor(run)}>{glyph(run, at)}</Text> <Text bold>{run.type}</Text>
            <Text dimColor>{goalSuffix(run.type, run.description, room)}</Text>
            <Text dimColor>  {model}</Text>
            {run.agentId && run.agentId === viewing ? <Text color="cyan"> · open</Text> : null}
          </Button>
          <Text wrap="truncate">
            {indent}  <Text dimColor>{st.text}</Text>
            {st.eta ? <Text color="cyan"> · {st.eta}</Text> : ''}
            {st.tokens ? <Text dimColor> · {st.tokens}</Text> : ''}
          </Text>
          <Text wrap="truncate">
            {indent}  <Text color={barColor(run)} dimColor={run.status === 'stopped'}>{bar(run, at, barWidth)}</Text>
          </Text>
          {run.todos.length === 0 ? (
            <Text dimColor wrap="truncate-end">
              {indent}  └ {doing(run)}
            </Text>
          ) : (
            run.todos.map((t, i) => (
              <Box flexDirection="column">
                {marks[i] === 'current' ? (
                  <Text wrap="truncate-end">
                    {indent}  <Text color="yellow">▸</Text> <Text color="text">{t.text}</Text>
                    {run.currentTool ? <Text dimColor> · {run.currentTool}</Text> : ''}
                  </Text>
                ) : marks[i] === 'done' ? (
                  <Text wrap="truncate-end">
                    {indent}  <Text color="green">✓</Text> <Text dimColor>{t.text}</Text>
                  </Text>
                ) : marks[i] === 'unclosed' ? (
                  <Text dimColor wrap="truncate-end">
                    {indent}  · {t.text}
                  </Text>
                ) : (
                  <Text dimColor wrap="truncate-end">
                    {indent}  ◦ {t.text}
                  </Text>
                )}
                {under(i)}
              </Box>
            ))
          )}
          {under(-1)}
        </Box>
      )
    }
    // Render the cards first: `seen` then holds every agent drawn, nested ones included.
    const seen = new Set<string>()
    const cards = shown.map(r => block(r, 0, seen))
    const hidden = list.length - seen.size
    const [dc, cc, uc] = segments(line, width)
    // Label widths as drawn: "✓ 12 done", "▸ 3 now", "9 next ○".
    const gaps = labelGaps(
      `✓ ${line.done} done`.length,
      line.current ? `▸ ${line.current} now`.length : 0,
      `${line.upcoming} next ◦`.length,
      dc,
      width,
    )
    const title = ' tasks '
    const rule = timelineRows ? `──${title}${'─'.repeat(Math.max(0, width - title.length - 2))}` : '─'.repeat(width)
    const pad = Math.max(0, room - used)
    const footer = footerRows(hasMore) ? (
      <Box flexDirection="column">
        {Array.from({ length: pad }, () => (
          <Text> </Text>
        ))}
        <Text dimColor wrap="truncate">{rule}</Text>
        {timelineRows ? (
          <Text wrap="truncate">
            <Text color="green">✓ </Text>
            <Text bold>{line.done}</Text>
            <Text dimColor> done</Text>
            {' '.repeat(gaps ? gaps[0] : 2)}
            {line.current ? (
              <Text>
                <Text color="yellow">▸ </Text>
                <Text bold>{line.current}</Text>
                <Text dimColor> now</Text>
              </Text>
            ) : (
              ''
            )}
            {' '.repeat(gaps ? gaps[1] : 2)}
            <Text bold>{line.upcoming}</Text>
            <Text dimColor> next ◦</Text>
          </Text>
        ) : (
          ''
        )}
        {timelineRows ? (
          <Text wrap="truncate">
            <Text color="green">{'━'.repeat(dc)}</Text>
            <Text color="yellow">{'━'.repeat(cc)}</Text>
            <Text dimColor>{'─'.repeat(uc)}</Text>
          </Text>
        ) : (
          ''
        )}
        {hasMore ? (
          <Text dimColor wrap="truncate">
            ▾ {hidden} more agent{hidden === 1 ? '' : 's'} not shown
          </Text>
        ) : (
          ''
        )}
        {alerts.slice(0, MAX_ALERTS).map(a => (
          <Button key={`alert-${a.key}`} plain onPress={() => void update($, selected, () => a.key)}>
            <Text wrap="truncate-end">
              <Text color={a.kind === 'failed' ? 'red' : 'yellow'}>{a.kind === 'failed' ? '✗ ' : '◬ '}</Text>
              <Text color="text">{a.name}</Text>
              <Text color={a.kind === 'failed' ? 'red' : 'yellow'} dimColor>{`  ${a.detail}`}</Text>
            </Text>
          </Button>
        ))}
        {alerts.length > MAX_ALERTS ? <Text dimColor>  +{alerts.length - MAX_ALERTS} more need a look</Text> : ''}
      </Box>
    ) : (
      ''
    )
    return (
      <Box flexDirection="column">
        {list.length === 0 && <Text dimColor>No subagents yet.</Text>}
        {cards}
        {footer}
      </Box>
    )
  })
}
