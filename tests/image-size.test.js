import test from 'node:test'
import assert from 'node:assert/strict'
import mediaMixin from '../src/media.js'
import { imageSize } from '../src/image.js'
import { makeState } from './helpers/state.js'

const jpeg = (width, height) => {
  const sof = Buffer.alloc(19)
  sof.writeUInt16BE(0xffc0, 0)
  sof.writeUInt16BE(17, 2)
  sof[4] = 8
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  sof[9] = 3
  const app0 = Buffer.alloc(4)
  app0.writeUInt16BE(0xffe0, 0)
  app0.writeUInt16BE(2, 2)
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])])
}

const png = (width, height) => {
  const buffer = Buffer.alloc(33)
  buffer.writeUInt32BE(0x89504e47, 0)
  buffer.writeUInt32BE(0x0d0a1a0a, 4)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

const gif = (width, height) => {
  const buffer = Buffer.alloc(13)
  buffer.write('GIF89a', 0, 'ascii')
  buffer.writeUInt16LE(width, 6)
  buffer.writeUInt16LE(height, 8)
  return buffer
}

const webp = (width, height) => {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(22, 4)
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8X', 12, 'ascii')
  buffer.writeUInt32LE(10, 16)
  const w = width - 1
  const h = height - 1
  buffer[24] = w & 0xff
  buffer[25] = (w >> 8) & 0xff
  buffer[26] = (w >> 16) & 0xff
  buffer[27] = h & 0xff
  buffer[28] = (h >> 8) & 0xff
  buffer[29] = (h >> 16) & 0xff
  return buffer
}

test('image: detecta dimensiones de JPEG, PNG, GIF y WebP', () => {
  assert.deepEqual(imageSize(jpeg(1280, 720)), { width: 1280, height: 720 })
  assert.deepEqual(imageSize(png(1920, 1080)), { width: 1920, height: 1080 })
  assert.deepEqual(imageSize(gif(320, 240)), { width: 320, height: 240 })
  assert.deepEqual(imageSize(webp(800, 600)), { width: 800, height: 600 })
})

test('image: devuelve null con cabeceras incompletas o formatos desconocidos', () => {
  assert.equal(imageSize(null), null)
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff])), null)
  assert.equal(imageSize(Buffer.from('no soy una imagen')), null)
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02])), null)
})

const make = (extra = {}) => Object.assign({}, mediaMixin, {
  auth: { state: makeState(), save() {} },
  maxMediaBytes: 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024,
  mediaConnCache: null,
  deliver: async (...args) => ({ key: { id: 'x' }, message: args[1] }),
  uploadMedia: async () => ({ url: 'u', directPath: 'd', mediaKey: Buffer.alloc(32), fileEncSha256: Buffer.alloc(32), fileSha256: Buffer.alloc(32), fileLength: 4 }),
  ...extra
})

test('media: sendMedia completa width/height de la imagen cuando no se los pasan', async () => {
  const sock = make()
  const result = await sock.sendMedia('5491100000002', { image: png(640, 480) })
  assert.equal(result.message.imageMessage.width, 640)
  assert.equal(result.message.imageMessage.height, 480)

  const explicit = await sock.sendMedia('5491100000002', { image: png(640, 480), width: 12, height: 34 })
  assert.equal(explicit.message.imageMessage.width, 12)
  assert.equal(explicit.message.imageMessage.height, 34)

  const unknown = await sock.sendMedia('5491100000002', { image: Buffer.from('sin cabecera') })
  assert.equal(unknown.message.imageMessage.width, undefined)
  assert.equal(unknown.message.imageMessage.height, undefined)
})
