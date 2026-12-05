import { describe, expect, test } from 'claude-code/testing'

import type { Run } from '../types'
import { applyReport, bar, clock, describeCall, dueForPing, etaLeft, progress, prune, finishTurn, revive, reconcile, isLive, glyph, doing, compact, shortModel, goalSuffix, kidsOf, slotOf, blockHeight, attention, timeline, segments, labelGaps, currentIndex, rowHeight, stats, tree, parsePlanLine, todoMarks, pingFor, nudgeDue, nudgeFor } from './model'

const run = (over: Partial<Run> = {}): Run => ({
  id: 'a1',
  agentId: 'a1',
  type: 'Explore',
  description: 'find things',
  model: 'haiku',
  status: 'running',
  startedAt: 0,
  toolCalls: 0,
  todos: [],
  ...over,
})

describe('applyReport', () => {
  test('replaces todos in order, sanitises status, sets eta and report time', async () => {
    const r = applyReport(
      run(),
      {
        todos: [
          { text: ' read code ', status: 'done' },
          { text: 'write fix', status: 'in_progress' },
          { text: 'test', status: 'bogus' },
          { text: '   ', status: 'done' },
        ],
        eta_seconds: 30,
      },
      10_000,
    )
    expect(r.todos).toEqual([
      { text: 'read code', status: 'done' },
      { text: 'write fix', status: 'in_progress' },
      { text: 'test', status: 'pending' },
    ])
    expect(r.etaAt).toBe(40_000)
    expect(r.lastReportAt).toBe(10_000)
  })

  test('fields left out keep their value', async () => {
    const before = run({ todos: [{ text: 'x', status: 'pending' }], etaAt: 5_000 })
    const r = applyReport(before, { note: 'busy' }, 1_000)
    expect(r.todos).toEqual(before.todos)
    expect(r.etaAt).toBe(5_000)
    expect(r.note).toBe('busy')
  })
})

describe('eta', () => {
  test('uses the reported eta first', async () => {
    expect(etaLeft(run({ etaAt: 70_000 }), 10_000)).toBe(60_000)
  })
  test('extrapolates from finished todos otherwise', async () => {
    const r = run({
      todos: [
        { text: 'a', status: 'done' },
        { text: 'b', status: 'pending' },
        { text: 'c', status: 'pending' },
      ],
    })
    expect(etaLeft(r, 20_000)).toBe(40_000)
  })
  test('unknown without reports, and none once finished', async () => {
    expect(etaLeft(run(), 5_000)).toBe(undefined)
    expect(etaLeft(run({ status: 'done', etaAt: 9_000 }), 1_000)).toBe(undefined)
  })
})

describe('tree', () => {
  test('nests children under their parent in start order; orphans go to the root', async () => {
    const rows = tree([
      run({ id: 'c', agentId: 'c', parentId: 'p', startedAt: 3 }),
      run({ id: 'p', agentId: 'p', startedAt: 1 }),
      run({ id: 'b', agentId: 'b', parentId: 'p', startedAt: 2 }),
      run({ id: 'o', agentId: 'o', parentId: 'gone', startedAt: 0 }),
    ])
    expect(rows.map(r => `${r.depth}:${r.run.id}`)).toEqual(['0:o', '0:p', '1:b', '1:c'])
  })
  test('siblings sort by elapsed, longest first, finished or not', async () => {
    const rows = tree(
      [
        run({ id: 'young', agentId: 'young', startedAt: 8_000, etaAt: 90_000 }),
        run({ id: 'done', agentId: 'done', status: 'done', startedAt: 0, endedAt: 5_000 }),
        run({ id: 'old', agentId: 'old', startedAt: 1_000 }),
        run({ id: 'mid', agentId: 'mid', startedAt: 4_000 }),
        run({ id: 'kid2', agentId: 'kid2', parentId: 'old', startedAt: 9_000 }),
        run({ id: 'kid1', agentId: 'kid1', parentId: 'old', startedAt: 3_000 }),
      ],
      10_000,
    )
    // elapsed at 10 s: old 9, kid1 7, kid2 1, mid 6, done 5, young 2
    expect(rows.map(r => `${r.depth}:${r.run.id}`)).toEqual(['0:old', '1:kid1', '1:kid2', '0:mid', '0:done', '0:young'])
  })
})

describe('pings', () => {
  test('only running agents quiet for the whole interval', async () => {
    const list = [
      run({ id: 'quiet', agentId: 'quiet', startedAt: 0 }),
      run({ id: 'fresh', agentId: 'fresh', startedAt: 0, lastReportAt: 80_000 }),
      run({ id: 'pinged', agentId: 'pinged', startedAt: 0, lastPingAt: 50_000 }),
      run({ id: 'done', agentId: 'done', status: 'done' }),
    ]
    expect(dueForPing(list, 100_000, 90_000).map(r => r.id)).toEqual(['quiet'])
    expect(dueForPing(list, 100_000, 0)).toEqual([])
  })
})

describe('labels', () => {
  test('clock, bar, call labels', async () => {
    expect(clock(65_000)).toBe('1:05')
    expect(clock(3_725_000)).toBe('1:02:05')
    const half = run({ todos: [{ text: 'a', status: 'done' }, { text: 'b', status: 'pending' }] })
    expect(bar(half, 0, 4)).toBe('▰▰▱▱')
    expect(progress(half)).toEqual({ done: 1, total: 2 })
    expect(describeCall('Bash', { command: 'cargo   test' })).toBe('Bash: cargo test')
    expect(describeCall('mcp__srv__do', {})).toBe('srv:do')
    expect(describeCall('Bash', { command: 'RUST_LOG=debug FOO="a b" cargo test' })).toBe('Bash: cargo test')
  })
})

describe('prune', () => {
  test('finished runs leave after keepMs; running and 0 keep', async () => {
    const list = [
      run({ id: 'r', agentId: 'r' }),
      run({ id: 'old', agentId: 'old', status: 'done', endedAt: 0 }),
      run({ id: 'new', agentId: 'new', status: 'stopped', endedAt: 5_000 }),
    ]
    expect(prune(list, 11_000, 10_000).map(r => r.id)).toEqual(['r', 'new'])
    expect(prune(list, 11_000, 0).length).toBe(3)
  })
})

describe('stats', () => {
  test('elapsed and ETA on one line, no todo count', async () => {
    const r = run({ todos: [{ text: 'a', status: 'done' }, { text: 'b', status: 'pending' }], etaAt: 75_000 })
    expect(stats(r, 15_000)).toEqual({ text: '0:15', eta: 'ETA 1:00', tokens: undefined })
    expect(stats({ ...r, tokens: 38_568 }, 15_000).tokens).toBe('39k')
    expect([compact(950), compact(4_250), compact(38_568), compact(1_234_567)]).toEqual(['950', '4.3k', '39k', '1.2M'])
  })
})

describe('todo list', () => {
  const todo = (text: string, status: 'pending' | 'in_progress' | 'done') => ({ text, status })
  test('every todo is a line; current is the one in progress', async () => {
    const r = run({ todos: [todo('a', 'done'), todo('b', 'done'), todo('c', 'in_progress'), todo('d', 'pending')] })
    expect(currentIndex(r)).toBe(2)
    expect(rowHeight(r)).toBe(7)
  })
  test('between todos the next pending one is current; finished agents have none', async () => {
    expect(currentIndex(run({ todos: [todo('a', 'done'), todo('b', 'pending')] }))).toBe(1)
    expect(currentIndex(run({ status: 'done', todos: [todo('a', 'done')] }))).toBe(-1)
  })
  test('no todos: one activity line', async () => {
    expect(rowHeight(run())).toBe(4)
  })
})

describe('footer', () => {
  const todo = (text: string, status: 'pending' | 'in_progress' | 'done') => ({ text, status })
  test('timeline: done includes archived; current and next only from running agents', async () => {
    const list = [
      run({ id: 'r', todos: [todo('a', 'done'), todo('b', 'in_progress'), todo('c', 'pending'), todo('d', 'pending')] }),
      run({ id: 'w', todos: [todo('a', 'done'), todo('b', 'pending')] }),
      run({ id: 'f', status: 'failed', todos: [todo('a', 'done'), todo('b', 'pending')] }),
    ]
    expect(timeline(list, 10)).toEqual({ done: 13, current: 2, upcoming: 2 })
  })
  test('segments fill the width exactly and never hide a non-zero part', async () => {
    expect(segments({ done: 50, current: 1, upcoming: 49 }, 20)).toEqual([10, 1, 9])
    expect(segments({ done: 1, current: 1, upcoming: 1 }, 10).reduce((a, b) => a + b, 0)).toBe(10)
    expect(segments({ done: 0, current: 0, upcoming: 0 }, 10)).toEqual([0, 0, 0])
  })
  test('labels: "now" sits over the current segment, clamped between its neighbours', async () => {
    expect(labelGaps(9, 7, 8, 20, 40)).toEqual([11, 5])
    expect(labelGaps(9, 7, 8, 0, 40)).toEqual([1, 15])
    expect(labelGaps(9, 7, 8, 39, 40)).toEqual([15, 1])
    expect(labelGaps(20, 10, 9, 5, 40)).toBe(undefined)
  })
  test('attention: failed first, then running agents quiet past the threshold, quietest first', async () => {
    const list = [
      run({ id: 'ok', agentId: 'ok', description: 'busy', startedAt: 0, lastActivityAt: 95_000 }),
      run({ id: 'q1', agentId: 'q1', description: 'scan', startedAt: 0, lastActivityAt: 5_000, currentTool: 'Bash: cargo test' }),
      run({ id: 'q2', agentId: 'q2', description: 'map', startedAt: 0, lastReportAt: 1_000 }),
      run({ id: 'f', agentId: 'f', description: 'audit', status: 'failed', failReason: 'error' }),
    ]
    expect(attention(list, 100_000, 90_000)).toEqual([
      { key: 'f', kind: 'failed', name: 'audit', detail: 'failed · error' },
      { key: 'q2', kind: 'quiet', name: 'map', detail: 'quiet 1:39' },
      { key: 'q1', kind: 'quiet', name: 'scan', detail: 'quiet 1:35 · Bash: cargo test' },
    ])
  })
  test('failed rows stay until cleared; a failed turn records why', async () => {
    const f = run({ id: 'f', status: 'failed', endedAt: 0 })
    expect(prune([f], 60_000, 10_000).length).toBe(1)
    expect(finishTurn(run(), 'error', 5, []).failReason).toBe('error')
    expect(revive({ ...f, failReason: 'error' }).failReason).toBe(undefined)
  })
})

describe('goalSuffix', () => {
  test('fits, truncates, or stays out of the way', async () => {
    expect(goalSuffix('mr-monitor-agent', 'deploy midas-backend MR !123', 80)).toBe(' (deploy midas-backend MR !123)')
    expect(goalSuffix('mr-monitor-agent', 'deploy midas-backend MR !123', 16)).toBe(' (deploy midas…)')
    expect([...goalSuffix('x', 'deploy midas-backend MR !123', 16)].length).toBeLessThanOrEqual(16)
    expect(goalSuffix('Explore', '  scan\n  repo ', 80)).toBe(' (scan repo)')
    expect(goalSuffix('Explore', undefined, 80)).toBe('')
    expect(goalSuffix('Explore', 'explore', 80)).toBe('')
    expect(goalSuffix('Explore', 'scan the whole repo', 6)).toBe('')
  })
})

describe('shortModel', () => {
  test('family and version, ids and aliases', async () => {
    expect(shortModel('claude-haiku-5-5')).toBe('haiku 5.5')
    expect(shortModel('claude-opus-4-1-20250805')).toBe('opus 4.1')
    expect(shortModel('claude-sonnet-5')).toBe('sonnet 5')
    expect(shortModel('haiku')).toBe('haiku')
  })
})

describe('nesting', () => {
  const todo = (text: string, status: 'pending' | 'in_progress' | 'done') => ({ text, status })
  const parent = run({ id: 'p', agentId: 'p', todos: [todo('plan', 'done'), todo('delegate', 'in_progress'), todo('apply', 'pending')] })
  test('a child sits under the todo it was spawned from, else the current one', async () => {
    expect(slotOf(parent, run({ id: 'k', parentId: 'p', parentTodo: 'plan' }))).toBe(0)
    expect(slotOf(parent, run({ id: 'k', parentId: 'p' }))).toBe(1)
    expect(slotOf(run({ id: 'q' }), run({ id: 'k', parentId: 'q' }))).toBe(-1)
  })
  test('block height counts nested children; unknown parents are roots', async () => {
    const kid = run({ id: 'k', agentId: 'k', parentId: 'p', todos: [todo('scan', 'in_progress')] })
    const orphan = run({ id: 'o', agentId: 'o', parentId: 'gone' })
    const kids = kidsOf([parent, kid, orphan], 0)
    expect((kids.get(undefined) ?? []).map(r => r.id).sort()).toEqual(['o', 'p'])
    expect(blockHeight(parent, kids)).toBe(6 + 4)
  })
})

describe('turn end', () => {
  const todo = (text: string, status: 'pending' | 'in_progress' | 'done') => ({ text, status })
  test('a parent waiting on a running child keeps running; todos are never faked', async () => {
    const parent = run({ id: 'p', agentId: 'p', todos: [todo('a', 'done'), todo('b', 'in_progress'), todo('c', 'pending')] })
    const child = run({ id: 'k', agentId: 'k', parentId: 'p' })
    expect(finishTurn(parent, 'answer', 9, [parent, child]).status).toBe('running')
    const ended = finishTurn(parent, 'answer', 9, [parent])
    expect(ended.status).toBe('idle')
    expect(ended.endedAt).toBeUndefined()
    expect(ended.todos).toEqual(parent.todos)
    expect(finishTurn(parent, 'error', 9, [parent]).status).toBe('failed')
  })
  test('activity revives idle/done/failed with the same clock, never stopped', async () => {
    expect(revive(run({ status: 'done', endedAt: 5 })).status).toBe('running')
    expect(revive(run({ status: 'idle', startedAt: 3 }))).toMatchObject({ status: 'running', startedAt: 3 })
    expect(revive(run({ status: 'stopped', endedAt: 5 })).status).toBe('stopped')
  })
})

describe('idle agents', () => {
  const todo = (text: string, status: 'pending' | 'in_progress' | 'done') => ({ text, status })
  const live = (id: string, status: string, over: Record<string, unknown> = {}) => ({ id, status, type: 'general-purpose', description: id, ...over })

  test('idle is live: never pruned, keeps its current todo, counts in the timeline', async () => {
    const r = run({ id: 'i', agentId: 'i', status: 'idle', todos: [todo('a', 'done'), todo('b', 'pending')] })
    expect(isLive(r)).toBe(true)
    expect(prune([r], 1e9, 10)).toEqual([r])
    expect(currentIndex(r)).toBe(1)
    expect(todoMarks(r)).toEqual(['done', 'current'])
    expect(timeline([r], 0)).toEqual({ done: 1, current: 1, upcoming: 0 })
    expect(glyph(r, 0)).toBe('◌')
    expect(doing(r)).toBe('waiting')
    expect(doing({ ...r, note: 'polling CI' })).toBe('waiting · polling CI')
  })

  test('reconcile follows the engine: waiting/idle make a running row idle, ended statuses finish it', async () => {
    const rows = [
      run({ id: 'a', agentId: 'a' }),
      run({ id: 'b', agentId: 'b' }),
      run({ id: 'c', agentId: 'c', status: 'idle' }),
      run({ id: 'd', agentId: 'd', status: 'idle' }),
      run({ id: 'e', agentId: 'e' }),
      run({ id: 'f', agentId: 'f', status: 'done', endedAt: 1 }),
    ]
    const out = reconcile(rows, [live('a', 'waiting'), live('b', 'running'), live('c', 'completed'), live('e', 'killed'), live('f', 'idle')], 50)
    expect(out.map(r => r.status)).toEqual(['idle', 'running', 'done', 'done', 'stopped', 'done'])
    expect(out[2]?.endedAt).toBe(50)
    // An idle row the engine no longer lists is done; a running one is left to its turn end.
    expect(reconcile([run({ id: 'x', agentId: 'x' })], [], 50)[0]?.status).toBe('running')
  })

  test('reconcile gives a row back to a live agent that lost it, never to an ended one', async () => {
    const out = reconcile([run({ id: 'a', agentId: 'a' })], [live('a', 'running'), live('n', 'idle', { parentId: 'a' }), live('z', 'completed')], 70)
    expect(out.map(r => r.agentId)).toEqual(['a', 'n'])
    expect(out[1]).toMatchObject({ status: 'idle', parentId: 'a', startedAt: 70, type: 'general-purpose', todos: [] })
  })
})

describe('PLAN line (agents without the report tool)', () => {
  test('reads marks, todos and eta from the last PLAN line', () => {
    const text = 'Looking at the store.\nPLAN: [x] old | [ ] stale\nthen\nPLAN: [x] read schema | [>] patch outbox | [ ] run tests | eta 180\nNow patching.'
    expect(parsePlanLine(text)).toEqual({
      todos: [
        { text: 'read schema', status: 'done' },
        { text: 'patch outbox', status: 'in_progress' },
        { text: 'run tests', status: 'pending' },
      ],
      eta_seconds: 180,
    })
  })
  test('tolerates markdown, symbol marks and eta units', () => {
    expect(parsePlanLine('**PLAN:** ✓ a | ▸ b | ○ c | ETA: 2m30s')).toEqual({
      todos: [
        { text: 'a', status: 'done' },
        { text: 'b', status: 'in_progress' },
        { text: 'c', status: 'pending' },
      ],
      eta_seconds: 150,
    })
    expect(parsePlanLine('PLAN: [X] a | [~] b | c')?.todos?.map(t => t.status)).toEqual(['done', 'in_progress', 'pending'])
  })
  test('no PLAN line, or an empty one, is no report', () => {
    expect(parsePlanLine('the plan: do it')).toBeUndefined()
    expect(parsePlanLine('')).toBeUndefined()
    expect(parsePlanLine('PLAN:   ')).toBeUndefined()
  })
  test('an eta-only line keeps the todos and moves the eta', () => {
    expect(parsePlanLine('PLAN: eta 45')).toEqual({ eta_seconds: 45 })
  })
})

describe('stale plans', () => {
  const base: Run = {
    id: 'a', agentId: 'a', type: 't', model: 'm', description: 'd', status: 'running', startedAt: 0, toolCalls: 0,
    todos: [
      { text: 'one', status: 'done' },
      { text: 'two', status: 'in_progress' },
      { text: 'three', status: 'pending' },
    ],
  }
  test('a running agent has a current todo; a finished one leaves its open todos unclosed, never done', () => {
    expect(todoMarks(base)).toEqual(['done', 'current', 'pending'])
    expect(todoMarks({ ...base, status: 'done' })).toEqual(['done', 'unclosed', 'unclosed'])
    expect(todoMarks({ ...base, status: 'failed' })).toEqual(['done', 'unclosed', 'unclosed'])
  })
  test('the ping matches how the agent reports', () => {
    expect(pingFor({ ...base, reportVia: 'line' })).toContain('PLAN: line is out of date')
    expect(pingFor({ ...base, reportVia: 'tool' })).toContain('call `mcp__subagents-panel__report`')
    expect(pingFor(base)).toContain('if you have it')
  })
})

describe('stale-plan reminder', () => {
  const run: Run = {
    id: 'a', agentId: 'a', type: 't', model: 'm', description: 'd', status: 'running', startedAt: 0,
    toolCalls: 9, steps: 6, stepsAtReport: 2, todos: [{ text: 'x', status: 'in_progress' }],
  }
  test('armed after 4 steps since the last report, once, at most every 30 s, only while running', () => {
    expect(nudgeDue(run, 100_000)).toBe(true)
    expect(nudgeDue({ ...run, steps: 5 }, 100_000)).toBe(false)
    expect(nudgeDue({ ...run, nudgeArmed: true }, 100_000)).toBe(false)
    expect(nudgeDue({ ...run, lastNudgeAt: 80_000 }, 100_000)).toBe(false)
    expect(nudgeDue({ ...run, lastNudgeAt: 60_000 }, 100_000)).toBe(true)
    expect(nudgeDue({ ...run, status: 'done' }, 100_000)).toBe(false)
  })
  test('a report resets the count', () => {
    expect(applyReport(run, { eta_seconds: 10 }, 0).stepsAtReport).toBe(6)
  })
  test("speaks the agent's route", () => {
    expect(nudgeFor({ ...run, reportVia: 'line' })).toMatch(/^\[subagents-panel\] 4 steps since your last PLAN: line/)
    expect(nudgeFor({ ...run, reportVia: 'tool' })).toContain('call `mcp__subagents-panel__report`')
    expect(nudgeFor(run)).toContain('not reported your plan yet')
  })
})

/** Single-cell glyphs the panel may draw (see CLAUDE.md "Glyphs").. */
const SINGLE_CELL = new Set([...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠿◌✓✗▮▸◦▰▱▾◬‹·…─━└'])
const offCell = (text: string) => [...text].filter(ch => ch.charCodeAt(0) > 127 && !SINGLE_CELL.has(ch))

describe('glyphs', () => {
  test('every status glyph, spinner frame and bar cell is single cell', () => {
    const statuses = ['running', 'idle', 'done', 'failed', 'stopped'] as const
    const drawn = statuses.flatMap(status => [
      ...Array.from({ length: 10 }, (_, t) => glyph(run({ status }), t * 100)),
      bar(run({ status }), 0, 12),
      doing(run({ status })),
    ])
    expect(offCell(drawn.join(''))).toEqual([])
  })
})
