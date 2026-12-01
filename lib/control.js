/**
 * 输入归属锁：手机只有一块屏、一套输入，agent 和真人不能同时点。
 *
 * 规则：
 *   - 默认 owner = 'human'（真人随时能点）。
 *   - agent 想动手必须先 `arm`，拿到一个有 TTL 的租约；TTL 到点自动回落 human，
 *     避免 agent 崩了以后把手机永久锁死。
 *   - agent 在租约内可以续期（再次 arm）；显式 disarm 立刻交还。
 *   - 真人永远可以抢回（面板上的「接管」按钮 → disarm），因为人在设备旁边。
 */

export const DEFAULT_TTL_MS = 120_000
export const MAX_TTL_MS = 30 * 60_000

export class ControlLockedError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'ControlLockedError'
    this.code = 'CONTROL_NOT_ARMED'
    this.details = details ?? {}
  }
}

export function createControlStore({ now = () => Date.now() } = {}) {
  /** @type {Map<string, {owner:'human'|'agent', since:number, expiresAt:number|null, note:string|null, armedBy:string|null}>} */
  const bySerial = new Map()

  const fresh = (serial) => {
    const entry = { owner: 'human', since: now(), expiresAt: null, note: null, armedBy: null, locked: false, serial }
    bySerial.set(serial, entry)
    return entry
  }

  /** 读当前归属，顺手把过期租约收回 human。 */
  const status = (serial) => {
    const entry = bySerial.get(serial) ?? fresh(serial)
    if (entry.owner === 'agent' && entry.expiresAt !== null && entry.expiresAt <= now()) {
      entry.owner = 'human'
      entry.since = now()
      entry.expiresAt = null
      entry.note = null
      entry.armedBy = null
      entry.releasedBy = 'ttl'
    }
    return { ...entry, ttlRemainingMs: entry.expiresAt === null ? 0 : Math.max(0, entry.expiresAt - now()) }
  }

  const arm = (serial, { ttlMs = DEFAULT_TTL_MS, note = null, armedBy = null } = {}) => {
    const current = status(serial)
    if (current.locked) {
      const error = new ControlLockedError('真人在面板上锁住了这台手机，agent 现在不能借操作权。', { serial, locked: true })
      error.code = 'CONTROL_LOCKED'
      throw error
    }
    const ttl = Math.min(Math.max(Number(ttlMs) || DEFAULT_TTL_MS, 5_000), MAX_TTL_MS)
    const entry = { owner: 'agent', since: now(), expiresAt: now() + ttl, note, armedBy, locked: false, serial }
    bySerial.set(serial, entry)
    return { ...entry, ttlRemainingMs: ttl }
  }

  const disarm = (serial, { reason = 'manual' } = {}) => {
    const entry = bySerial.get(serial) ?? fresh(serial)
    const previous = entry.owner
    entry.owner = 'human'
    entry.since = now()
    entry.expiresAt = null
    entry.note = null
    entry.armedBy = null
    entry.releasedBy = reason
    return { ...entry, previousOwner: previous, ttlRemainingMs: 0 }
  }

  /** agent 的写操作前必须过这一关。 */
  const assertAgent = (serial) => {
    const entry = status(serial)
    if (entry.owner !== 'agent') {
      throw new ControlLockedError(
        `手机 ${serial} 当前的输入归属是 human，agent 不能直接操作。先调用 phone_arm 拿租约。`,
        { serial, owner: entry.owner },
      )
    }
    return entry
  }

  const assertHuman = (serial) => {
    const entry = status(serial)
    if (entry.owner !== 'human') {
      const error = new Error(`agent 正持有手机 ${serial} 的输入租约（剩余 ${Math.ceil(entry.ttlRemainingMs / 1000)}s），真人点击已暂停。`)
      error.code = 'CONTROL_AGENT_OWNED'
      error.details = { serial, owner: entry.owner, ttlRemainingMs: entry.ttlRemainingMs }
      throw error
    }
    return entry
  }

  /** 真人的硬开关：锁上之后 agent 连借都借不到，直到手动解锁。 */
  const setLocked = (serial, locked) => {
    const entry = bySerial.get(serial) ?? fresh(serial)
    entry.locked = locked === true
    if (entry.locked && entry.owner === 'agent') {
      entry.owner = 'human'
      entry.expiresAt = null
      entry.note = null
      entry.armedBy = null
      entry.releasedBy = 'locked'
    }
    return status(serial)
  }

  const all = () => [...bySerial.keys()].map((serial) => status(serial))

  return { status, arm, disarm, setLocked, assertAgent, assertHuman, all }
}