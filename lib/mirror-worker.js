/**
 * /mirror 的 H.264 解码 worker。
 *
 * 取流、拆 DSPM1、配置 VideoDecoder、把 VideoFrame 转成 ImageBitmap 都在这里做；
 * 页面只负责把 bitmap 画到 canvas。这样解码不会占 DSH/主线程，PNG 兜底和
 * 坐标映射仍留在页面里，行为不变。
 *
 * 消息：
 *   in  { type: 'start', url, runId }
 *   in  { type: 'stop' }
 *   in  { type: 'visibility', visible, focused }
 *   out { type: 'ready', caps }
 *   out { type: 'status', text, tone, runId }
 *   out { type: 'frame', bitmap | frame, runId }
 *   out { type: 'stats', stats, runId }
 *   out { type: 'end', reason, runId }
 *   out { type: 'error', reason, message, runId }
 *   out { type: 'fallback', reason, runId }
 *   out { type: 'stopped' }
 */
'use strict'

const STREAM_MAGIC = 'DSPM1\n'
const RECORD_HEADER_BYTES = 13
const STALL_MS = 4000

const caps = {
  videoDecoder: typeof VideoDecoder === 'function',
  imageBitmap: typeof createImageBitmap === 'function',
  fetch: typeof fetch === 'function',
}

let runId = 0
let currentRun = 0
let stopping = false
let abort = null
let decoder = null
let heartbeatSeen = false
let lastReadAt = 0
let visible = true
let focused = true
let timer = null
let firstFrame = false

const stats = {
  reads: 0,
  bytes: 0,
  records: 0,
  keys: 0,
  deltas: 0,
  outputs: 0,
  heartbeats: 0,
  droppedFrames: 0,
  decodeErrors: 0,
  queue: 0,
  lastError: null,
  codec: null,
  lastOutputAt: 0,
}

const frames = []
let draining = false

function post(message, transfer) {
  self.postMessage(message, transfer || [])
}

function setStatus(text, tone) {
  post({ type: 'status', text, tone, runId: currentRun })
}

function resetStats() {
  for (const key of Object.keys(stats)) {
    if (key === 'lastError' || key === 'codec') stats[key] = null
    else stats[key] = 0
  }
}

function readU32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function codecStringFromKeyChunk(bytes) {
  for (let i = 0; i + 8 < bytes.length; i += 1) {
    const isStart = bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && bytes[i + 3] === 1))
    if (!isStart) continue
    const skip = bytes[i + 2] === 1 ? 3 : 4
    if ((bytes[i + skip] & 0x1f) !== 7) continue
    const hex = (value) => (value ?? 0).toString(16).padStart(2, '0')
    return 'avc1.' + hex(bytes[i + skip + 1]) + hex(bytes[i + skip + 2]) + hex(bytes[i + skip + 3])
  }
  return null
}

/** 顺序输出帧；createImageBitmap 比 postMessage(VideoFrame) 兼容性更稳。 */
async function drain() {
  if (draining) return
  draining = true
  while (frames.length > 0) {
    const item = frames.shift()
    const frame = item.frame
    if (item.runId !== currentRun) {
      frame.close?.()
      continue
    }
    try {
      const bitmap = await createImageBitmap(frame)
      if (item.runId === currentRun) post({ type: 'frame', bitmap, runId: item.runId }, [bitmap])
      else bitmap.close()
      stats.lastOutputAt = Date.now()
    } catch (error) {
      // 极少数 WebKit 版本不支持把 VideoFrame 转 bitmap；直接转移 VideoFrame，
      // 主线程同样可以 drawImage。
      try {
        if (item.runId === currentRun) post({ type: 'frame', frame, runId: item.runId }, [frame])
        else frame.close()
        stats.lastOutputAt = Date.now()
      } catch (transferError) {
        stats.decodeErrors += 1
        stats.lastError = String((transferError && transferError.message) || transferError)
        frame.close()
      }
    } finally {
      if (frame && typeof frame.close === 'function') {
        try { frame.close() } catch { /* already transferred/closed */ }
      }
    }
  }
  draining = false
}

function enqueue(frame) {
  stats.outputs += 1
  if (!firstFrame) {
    firstFrame = true
    setStatus('已连接 · H.264', 'ok')
  }
  frames.push({ frame, runId: currentRun })
  // 解码比传输快时只保留最近的几帧，避免 worker 内存无限增长。
  if (frames.length > 4) {
    const dropped = frames.shift()
    dropped.frame.close?.()
    stats.droppedFrames += 1
  }
  void drain()
}

function halt() {
  stopping = true
  runId += 1
  currentRun = runId
  if (abort !== null) {
    abort.abort()
    abort = null
  }
  if (decoder !== null) {
    try { decoder.close() } catch { /* noop */ }
    decoder = null
  }
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  while (frames.length > 0) frames.shift().frame.close?.()
}

async function pump(url, id) {
  const controller = new AbortController()
  abort = controller
  let timestamp = 0
  let pending = new Uint8Array(0)
  let magicSeen = false

  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store' })
    if (!response.ok || response.body === null) throw new Error('HTTP ' + response.status)
    const reader = response.body.getReader()
    setStatus('连接中…', 'idle')

    for (;;) {
      const { value, done } = await reader.read()
      if (id !== currentRun || stopping) return
      if (done) break
      if (value === undefined || value.length === 0) continue
      stats.reads += 1
      stats.bytes += value.length
      lastReadAt = Date.now()
      pending = pending.length === 0 ? value : concatBytes(pending, value)

      if (!magicSeen) {
        if (pending.length < STREAM_MAGIC.length) continue
        const head = String.fromCharCode.apply(null, pending.subarray(0, STREAM_MAGIC.length))
        if (head !== STREAM_MAGIC) throw new Error('unexpected stream magic ' + head)
        pending = pending.subarray(STREAM_MAGIC.length)
        magicSeen = true
      }

      let offset = 0
      while (pending.length - offset >= RECORD_HEADER_BYTES) {
        const type = pending[offset]
        const length = readU32(pending, offset + 1)
        if (pending.length - offset - RECORD_HEADER_BYTES < length) break
        const payload = pending.subarray(offset + RECORD_HEADER_BYTES, offset + RECORD_HEADER_BYTES + length)
        offset += RECORD_HEADER_BYTES + length
        stats.records += 1

        if (type === 0x6b) {
          stats.keys += 1
          if (decoder === null) {
            const codec = codecStringFromKeyChunk(payload)
            if (codec === null) continue
            try {
              decoder = new VideoDecoder({
                output: enqueue,
                error: (error) => {
                  stats.decodeErrors += 1
                  stats.lastError = String((error && error.message) || error)
                  post({ type: 'error', reason: 'decode', message: stats.lastError, runId: currentRun })
                  controller.abort()
                },
              })
              decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
              stats.codec = codec
            } catch (error) {
              // configure 抛 NotSupportedError：页面的 PNG 兜底比反复重连更稳。
              post({ type: 'fallback', reason: 'codec', message: String((error && error.message) || error), runId: currentRun })
              controller.abort()
              return
            }
          }
          timestamp += 1
          decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp, data: payload }))
        } else if (type === 0x68) {
          stats.heartbeats += 1
          heartbeatSeen = true
        } else if (type === 0x64 && decoder !== null && decoder.state === 'configured') {
          stats.deltas += 1
          timestamp += 1
          decoder.decode(new EncodedVideoChunk({ type: 'delta', timestamp, data: payload }))
        }

        if (decoder !== null && decoder.decodeQueueSize > 8) {
          const deadline = Date.now() + 2000
          while (decoder.decodeQueueSize > 4 && decoder.state === 'configured' && Date.now() < deadline) {
            stats.queue = decoder.decodeQueueSize
            await new Promise((resolve) => setTimeout(resolve, 8))
          }
          if (decoder.state !== 'configured') throw new Error('decoder ' + decoder.state)
        }
        if (decoder !== null) stats.queue = decoder.decodeQueueSize
      }
      pending = pending.subarray(offset)
    }

    if (id === currentRun && !stopping) post({ type: 'end', reason: 'closed', runId: currentRun })
  } catch (error) {
    if (id !== currentRun || stopping) return
    if (error && error.name === 'AbortError') {
      // 看门狗主动中断；页面会重连。
      return
    }
    post({ type: 'error', reason: 'stream', message: String((error && error.message) || error), runId: currentRun })
    if (id === currentRun && !stopping) post({ type: 'end', reason: 'error', runId: currentRun })
  } finally {
    if (id === currentRun && decoder !== null) {
      try { decoder.close() } catch { /* noop */ }
      decoder = null
    }
  }
}

function start(url, id) {
  halt()
  stopping = false
  currentRun = id
  resetStats()
  firstFrame = false
  heartbeatSeen = false
  lastReadAt = Date.now()
  if (timer !== null) clearInterval(timer)
  post({ type: 'stats', stats: { ...stats, lastReadAt }, runId: currentRun })
  setStatus('连接中…', 'idle')
  timer = setInterval(() => {
    if (stopping || currentRun !== id) return
    if (!heartbeatSeen || !visible || !focused) return
    if (Date.now() - lastReadAt < STALL_MS) return
    setStatus('画面停滞，恢复中…', 'warn')
    abort?.abort()
  }, 1000)
  void pump(url, id)
}

self.onmessage = (event) => {
  const message = event.data || {}
  if (message.type === 'start') {
    const id = Number(message.runId)
    if (!Number.isFinite(id) || typeof message.url !== 'string' || message.url === '') return
    start(message.url, id)
    return
  }
  if (message.type === 'stop') {
    halt()
    post({ type: 'stopped' })
    return
  }
  if (message.type === 'visibility') {
    visible = message.visible !== false
    focused = message.focused !== false
  }
}

// 每秒回报一次统计；页面用 lastReadAt 判断是否要 resume。
setInterval(() => {
  if (currentRun === 0) return
  post({
    type: 'stats',
    stats: { ...stats, lastReadAt, lastReadAgeMs: lastReadAt === 0 ? -1 : Date.now() - lastReadAt },
    runId: currentRun,
  })
}, 1000)

post({ type: 'ready', caps })