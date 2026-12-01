/**
 * 单个 /stream 订阅的丢帧门控。
 *
 * 慢客户端会把 record 堆在 socket 里；这里只允许丢 delta，关键帧和
 * SPS/PPS 始终保留。丢掉 delta 后等下一个 IDR；如果迟迟等不到，就
 * 让宿主重启一次会话逼出关键帧（scrcpy 1.25 没有 RESET_VIDEO）。
 */
export function createStreamGate({
  maxBacklogBytes = 4 * 1024 * 1024,
  backlog = () => 0,
  write,
  requestKeyFrame,
  now = () => Date.now(),
} = {}) {
  if (typeof write !== 'function') throw new TypeError('write is required')
  let needsKey = true
  let needsSince = 0
  let lastResetAt = Number.NEGATIVE_INFINITY

  return function accept(record) {
    const type = record[0]
    if (type === 0x68) {
      write(record)
      const at = now()
      if (needsKey && needsSince > 0 && at - needsSince > 2500 && at - lastResetAt > 6000) {
        lastResetAt = at
        needsSince = at
        requestKeyFrame?.()
      }
      return 'heartbeat'
    }
    if (needsKey && type !== 0x6b) {
      if (needsSince === 0) needsSince = now()
      return 'dropped'
    }
    if (backlog() > maxBacklogBytes && type !== 0x6b) {
      needsKey = true
      if (needsSince === 0) needsSince = now()
      return 'dropped'
    }
    write(record)
    if (type === 0x6b) {
      needsKey = false
      needsSince = 0
      return 'key'
    }
    return 'delta'
  }
}
