import assert from 'node:assert/strict'
import { createStreamGate } from '../lib/stream-gate.js'

const key = Buffer.from([0x6b])
const delta = Buffer.from([0x64])
const beat = Buffer.from([0x68])

let now = 1_000
let backlog = 0
const writes = []
let resets = 0
const gate = createStreamGate({
  maxBacklogBytes: 100,
  backlog: () => backlog,
  write: (record) => writes.push(record),
  requestKeyFrame: () => { resets += 1 },
  now: () => now,
})

assert.equal(gate(delta), 'dropped', 'delta before first key must be dropped')
assert.equal(writes.length, 0)
assert.equal(gate(key), 'key')
assert.equal(gate(delta), 'delta')
backlog = 101
assert.equal(gate(delta), 'dropped', 'delta over backlog must be dropped')
assert.equal(gate(key), 'key', 'key over backlog must pass')
backlog = 0
assert.equal(gate(delta), 'delta')
assert.equal(gate(beat), 'heartbeat')

// 丢帧后一直等不到关键帧：2.5s 后发心跳触发一次重置，6s 内不重复。
backlog = 101
now += 1
assert.equal(gate(delta), 'dropped')
now += 3_000
gate(beat)
assert.equal(resets, 1, 'stale keyframe should request one reset')
now += 1_000
gate(beat)
assert.equal(resets, 1, 'reset must be throttled')

console.log('stream selftest passed: keyframe gating, backlog drop, reset throttle')
