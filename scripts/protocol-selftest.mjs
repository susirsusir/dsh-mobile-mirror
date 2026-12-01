import assert from 'node:assert/strict'
import {
  touchControlMessage,
  keyControlMessage,
  scrollControlMessage,
  textControlMessage,
  clipboardControlMessage,
  emptyControlMessage,
  screenPowerControlMessage,
} from '../lib/video.js'

const touch = touchControlMessage(0, 540, 1200, 1080, 2400)
assert.equal(touch.length, 28)
assert.equal(touch[0], 2)
assert.equal(touch[1], 0)
assert.equal(touch.readUInt32BE(10), 540)
assert.equal(touch.readUInt32BE(14), 1200)
assert.equal(touch.readUInt16BE(18), 1080)
assert.equal(touch.readUInt16BE(20), 2400)
assert.equal(touch.readUInt16BE(22), 0xffff)

const key = keyControlMessage(0, 3)
assert.equal(key.length, 14)
assert.equal(key[0], 0)
assert.equal(key.readInt32BE(2), 3)

const scroll = scrollControlMessage(540, 1200, 1080, 2400, 2048, -2048)
assert.equal(scroll.length, 21)
assert.equal(scroll[0], 3)
assert.equal(scroll.readInt16BE(13), 2048)
assert.equal(scroll.readInt16BE(15), -2048)

const text = textControlMessage('hi')
assert.equal(text.length, 7)
assert.equal(text[0], 1)
assert.equal(text.readUInt32BE(1), 2)
assert.equal(text.subarray(5).toString('utf8'), 'hi')

const clip = clipboardControlMessage(7, '你好', true)
assert.equal(clip[0], 9)
assert.equal(clip.readBigUInt64BE(1), 7n)
assert.equal(clip[9], 1)
assert.equal(clip.readUInt32BE(10), 6)
assert.equal(clip.subarray(14).toString('utf8'), '你好')

assert.deepEqual([...emptyControlMessage(11)], [11])
assert.deepEqual([...screenPowerControlMessage(0)], [10, 0])

console.log('protocol selftest passed: touch/key/scroll/text/clipboard/power')
