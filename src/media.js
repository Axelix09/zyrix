import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { getChild, getChildren } from './binary.js'
import { encryptMedia, encryptMediaFileFromHandle, decryptMedia, decryptMediaToFile } from './mediacrypto.js'
import { postFile } from './upload.js'
import { S_WHATSAPP_NET as S } from './util.js'
import { buildMessage, stickerPack, unwrapMessage } from './content.js'
import { normalizeJid } from './jid.js'
import { toBuffer, genId, sniffMimeType, sleep } from './util.js'
import { imageSize } from './image.js'
import { ZyrixError, ErrorKind } from './errors.js'

const PATH = { image: '/mms/image', video: '/mms/video', audio: '/mms/audio', document: '/mms/document', sticker: '/mms/image', 'sticker-pack': '/mms/sticker-pack' }
const TYPES = ['image', 'video', 'audio', 'document', 'sticker']
const MIME = { image: 'image/jpeg', video: 'video/mp4', audio: 'audio/mpeg', document: 'application/octet-stream', sticker: 'image/webp' }
const ALLOWED_MEDIA_HOSTS = new Set(['mmg.whatsapp.net'])
const isAllowedUploadHost = (host) => typeof host === 'string' && (/^mmg\d+\.whatsapp\.net$/i.test(host) || host.toLowerCase() === 'mmg.whatsapp.net')

const localMediaPath = (input) => {
  if (typeof input === 'string') return /^(https?:\/\/|data:)/i.test(input) ? null : input
  if (!input || typeof input !== 'object' || Buffer.isBuffer(input) || input instanceof Uint8Array) return null
  const candidate = [input.file, input.path, input.url].find((value) => typeof value === 'string')
  return candidate && !/^(https?:\/\/|data:)/i.test(candidate) ? candidate : null
}

const readHead = async (filePath, length = 4096) => {
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

const assertMediaSize = (buffer, limit) => {
  if (!buffer || typeof buffer.length !== 'number') throw new TypeError('media must be a Buffer or Uint8Array')
  if (buffer.length > limit) throw new RangeError(`media exceeds the ${limit}-byte limit`)
}

const readResponse = async (res, limit) => {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new RangeError(`download exceeds the ${limit}-byte limit`)
  const chunks = []
  let total = 0
  if (!res.body) return Buffer.alloc(0)
  for await (const chunk of res.body) {
    total += chunk.length
    if (total > limit) throw new RangeError(`download exceeds the ${limit}-byte limit`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks, total)
}

const mediaUrl = (message) => {
  if (message.directPath) {
    if (typeof message.directPath !== 'string' || !message.directPath.startsWith('/')) throw new TypeError('invalid media directPath')
    return `https://mmg.whatsapp.net${message.directPath}`
  }
  const url = new URL(message.url)
  if (url.protocol !== 'https:' || !ALLOWED_MEDIA_HOSTS.has(url.hostname)) throw new ZyrixError('media host not allowed', { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_HOST_NOT_ALLOWED' })
  return url.href
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
// auth/token se codifican con URLSearchParams: '+', '&', '=', '#', '%' y '?' dejan de tener
// significado especial en la query y no pueden romper ni inyectar parámetros.
const uploadTarget = (host, pathname, auth, token) => {
  const url = new URL(`https://${host}${pathname}`)
  url.searchParams.set('auth', auth)
  url.searchParams.set('token', token)
  return url
}
const readUploadJson = async (res) => JSON.parse((await readResponse(res, 64 * 1024)).toString('utf8'))

const stageMediaStream = async (input, limit) => {
  const source = input?.stream
  if (!source || typeof source[Symbol.asyncIterator] !== 'function') throw new TypeError('stream must be an AsyncIterable of bytes')
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'zyrix-media-'))
  await fs.promises.chmod(dir, 0o700)
  const filePath = path.join(dir, 'input.bin')
  let size = 0
  const bounded = async function* () {
    for await (const chunk of source) {
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw new TypeError('the media stream may only yield bytes')
      const buffer = Buffer.from(chunk)
      size += buffer.length
      if (size > limit) throw new RangeError(`media exceeds the ${limit}-byte limit`)
      yield buffer
    }
  }
  try {
    await pipeline(Readable.from(bounded()), fs.createWriteStream(filePath, { flags: 'wx', mode: 0o600 }))
    return { dir, filePath, size }
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

// Resuelve cualquier MediaInput (Buffer, ruta, URL o stream) y lo sube, limpiando el
// temporal del stream aunque la subida falle.
const uploadSource = async (sock, source, type) => {
  const localFile = localMediaPath(source)
  if (localFile) return { data: await readHead(localFile), up: await sock.uploadMediaFile(localFile, type) }
  if (source && typeof source === 'object' && source.stream) {
    const staged = await stageMediaStream(source, sock.maxFileBytes)
    try {
      return { data: await readHead(staged.filePath), up: await sock.uploadMediaFile(staged.filePath, type) }
    } finally {
      await fs.promises.rm(staged.dir, { recursive: true, force: true }).catch(() => {})
    }
  }
  const data = await toBuffer(source, sock.maxMediaBytes)
  return { data, up: await sock.uploadMedia(data, type) }
}

// StickerMessage.audioMessage (campo 26 del proto): el sticker suena al abrirlo.
// WhatsApp espera Opus dentro de OGG, igual que una nota de voz.
const stickerAudioBody = async (sock, opts) => {
  const { data, up } = await uploadSource(sock, opts.audio, 'audio')
  const body = {
    url: up.url,
    directPath: up.directPath,
    mediaKey: up.mediaKey,
    mimetype: opts.audioMimetype || sniffMimeType(data, 'audio/ogg; codecs=opus') || 'audio/ogg; codecs=opus',
    fileEncSha256: up.fileEncSha256,
    fileSha256: up.fileSha256,
    fileLength: up.fileLength,
    mediaKeyTimestamp: Math.floor(Date.now() / 1000)
  }
  const seconds = opts.audioSeconds ?? opts.seconds
  if (Number.isInteger(seconds)) body.seconds = seconds
  if (opts.audioWaveform) body.waveform = Buffer.from(opts.audioWaveform)
  return body
}

export default {
  sendImage(to, image, options = {}) { return this.sendMedia(to, { ...options, image }) },
  sendVideo(to, video, options = {}) { return this.sendMedia(to, { ...options, video }) },
  sendAudio(to, audio, options = {}) { return this.sendMedia(to, { ...options, audio }) },
  sendDocument(to, document, options = {}) { return this.sendMedia(to, { ...options, document }) },
  sendSticker(to, sticker, options = {}) { return this.sendMedia(to, { ...options, sticker }) },

  async sendAudioSticker(to, options = {}) {
    if (!options || options.sticker === undefined) throw new TypeError('sendAudioSticker requires sticker')
    if (options.audio === undefined) throw new TypeError('sendAudioSticker requires audio')
    return this.sendMedia(to, options)
  },

  async sendAlbum(to, items, options = {}) {
    if (!Array.isArray(items) || items.length < 2 || items.length > 30) throw new RangeError('album requires between 2 and 30 items')
    if (items.some((item) => !item || (!item.image && !item.video) || (item.image && item.video))) throw new TypeError('every album item must have image or video')
    const chat = normalizeJid(to, S)
    const counts = items.reduce((acc, item) => { acc[item.image ? 'image' : 'video']++; return acc }, { image: 0, video: 0 })
    const caption = options.caption || options.text || ''

    const parentKey = { remoteJid: chat, fromMe: true, id: options.messageId || genId() }
    const parentMessage = buildMessage(
      { albumMessage: { expectedImageCount: counts.image, expectedVideoCount: counts.video } },
      { ...options, quoted: options.quoted }
    )
    const parent = await this.deliver(chat, parentMessage, { id: parentKey.id, waitAck: options.waitAck })

    const sent = [parent]
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      sent.push(await this.sendMedia(chat, {
        ...options,
        ...item,
        quoted: item.quoted || options.quoted,
        caption: item.caption ?? (i === 0 ? caption : undefined),
        messageContextInfo: {
          ...(item.messageContextInfo || {}),
          messageAssociation: { associationType: 1, parentMessageKey: parentKey, messageIndex: i }
        }
      }))
    }
    return { messages: sent, key: { ...parentKey }, expectedImageCount: counts.image, expectedVideoCount: counts.video }
  },

  async sendStickerPack(to, options = {}) {
    const source = options.pack || options.file || options.archive
    if (!source) throw new TypeError('sendStickerPack requires pack/file/archive')
    const pack = await toBuffer(source, this.maxMediaBytes)
    const metadata = stickerPack(options).stickerPackMessage
    const up = await this.uploadMedia(pack, 'sticker')
    const body = {
      ...metadata,
      fileLength: up.fileLength,
      fileSha256: up.fileSha256,
      fileEncSha256: up.fileEncSha256,
      mediaKey: up.mediaKey,
      directPath: up.directPath,
      mediaKeyTimestamp: Math.floor(Date.now() / 1000),
      stickerPackSize: up.fileLength
    }
    const message = buildMessage({ stickerPackMessage: body }, options)
    return this.deliver(normalizeJid(to, S), message, { mediaType: 'sticker' })
  },

  async mediaConn() {
    if (this.mediaConnCache && Date.now() < this.mediaConnCache.expires) return this.mediaConnCache
    const res = await this.query({ tag: 'iq', attrs: { type: 'set', xmlns: 'w:m', to: S }, content: [{ tag: 'media_conn', attrs: {} }] })
    const mc = getChild(res, 'media_conn')
    this.mediaConnCache = {
      auth: mc.attrs.auth,
      hosts: getChildren(mc, 'host').map((h) => h.attrs.hostname),
      expires: Date.now() + (+mc.attrs.ttl || 300) * 1000 - 5000
    }
    return this.mediaConnCache
  },

  async uploadMedia(buffer, type) {
    assertMediaSize(buffer, this.maxMediaBytes)
    const enc = encryptMedia(buffer, type)
    const token = b64url(enc.fileEncSha256)
    let lastError
    for (let ronda = 0; ronda < 3; ronda++) {
      if (ronda > 0) {
        this.mediaConnCache = null
        await sleep(1000 * ronda)
      }
      const conn = await this.mediaConn()
      for (const host of conn.hosts) {
        if (!isAllowedUploadHost(host)) continue
        try {
          const res = await fetch(uploadTarget(host, `${PATH[type]}/${token}`, conn.auth, token).href, {
            method: 'POST',
            body: enc.body,
            headers: { 'Content-Type': 'application/octet-stream', Origin: 'https://web.whatsapp.com' },
            signal: AbortSignal.timeout(30_000)
          })
          if (!res.ok) {
            if (res.status === 401 || res.status === 403) this.mediaConnCache = null
            lastError = new ZyrixError(`host ${host} responded ${res.status}`, { kind: ErrorKind.MEDIA, errorCode: 'UPLOAD_HOST_ERROR' })
            continue
          }
          const json = await readUploadJson(res)
          if (json.url) return { ...enc, url: json.url, directPath: json.direct_path }
        } catch (e) {
          lastError = e
        }
      }
    }
    throw new ZyrixError(`media upload failed${lastError ? `: ${lastError.message}` : ''}`, { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_UPLOAD_FAILED', cause: lastError })
  },

  async uploadMediaFile(filePath, type) {
    // Un solo open: el descriptor identifica el archivo que se valida y se cifra. O_NOFOLLOW
    // impide que un symlink plantado entre la validación y la lectura redirija el contenido.
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    const handle = await fs.promises.open(filePath, flags)
    const encPath = path.join(os.tmpdir(), `zyrix-${randomUUID()}.enc`)
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new ZyrixError('media path must be a regular file', { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_NOT_A_FILE' })
      if (info.size > this.maxFileBytes) throw new RangeError(`file exceeds the ${this.maxFileBytes}-byte limit`)
      const enc = await encryptMediaFileFromHandle(handle, encPath, type, { maxBytes: this.maxFileBytes })
      const { size: encSize } = await fs.promises.stat(encPath)
      const conn = await this.mediaConn()
      const token = b64url(enc.fileEncSha256)
      let lastError
      for (const host of conn.hosts) {
        if (!isAllowedUploadHost(host)) continue
        try {
          const target = uploadTarget(host, `${PATH[type]}/${token}`, conn.auth, token)
          const res = await postFile(host, `${target.pathname}${target.search}`, encPath, encSize)
          if (res.status < 200 || res.status >= 300) {
            if (res.status === 401 || res.status === 403) this.mediaConnCache = null
            lastError = new ZyrixError(`host ${host} responded ${res.status}`, { kind: ErrorKind.MEDIA, errorCode: 'UPLOAD_HOST_ERROR' })
            continue
          }
          const json = JSON.parse(res.body)
          if (json.url) return { ...enc, url: json.url, directPath: json.direct_path }
        } catch (e) {
          lastError = e
        }
      }
      throw new ZyrixError(`media upload failed${lastError ? `: ${lastError.message}` : ''}`, { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_UPLOAD_FAILED', cause: lastError })
    } finally {
      await handle.close().catch(() => {})
      await fs.promises.rm(encPath, { force: true }).catch(() => {})
    }
  },

  async uploadEncryptedMedia(input, { fileEncSha256B64, mediaType } = {}) {
    if (typeof fileEncSha256B64 !== 'string' || !fileEncSha256B64) throw new TypeError('fileEncSha256B64 is required')
    if (!PATH[mediaType]) throw new TypeError(`unsupported mediaType: ${String(mediaType)}`)
    const body = await toBuffer(input, this.maxMediaBytes + 64)
    const conn = await this.mediaConn()
    const token = b64url(Buffer.from(fileEncSha256B64, 'base64'))
    let lastError
    for (const host of conn.hosts) {
      if (!isAllowedUploadHost(host)) continue
      try {
        const res = await fetch(uploadTarget(host, `${PATH[mediaType]}/${token}`, conn.auth, token).href, {
          method: 'POST',
          body,
          headers: { 'Content-Type': 'application/octet-stream', Origin: 'https://web.whatsapp.com' },
          signal: AbortSignal.timeout(30_000)
        })
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) this.mediaConnCache = null
          lastError = new ZyrixError(`host ${host} responded ${res.status}`, { kind: ErrorKind.MEDIA, errorCode: 'UPLOAD_HOST_ERROR' })
          continue
        }
        const json = await readUploadJson(res)
        if (json.url || json.direct_path) return { url: json.url, directPath: json.direct_path }
      } catch (e) {
        lastError = e
      }
    }
    throw new ZyrixError(`encrypted media upload failed${lastError ? `: ${lastError.message}` : ''}`, { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_UPLOAD_FAILED', cause: lastError })
  },

  async sendMedia(to, opts) {
    // Con sticker + audio, `audio` deja de ser el mensaje y pasa a ser el sonido del sticker.
    const withAudio = opts.sticker !== undefined && opts.audio !== undefined
    const type = withAudio ? 'sticker' : TYPES.find((t) => opts[t])
    if (!type) throw new ZyrixError('missing image, video, audio, document or sticker', { kind: ErrorKind.INVALID, errorCode: 'MEDIA_CONTENT_MISSING' })
    const { data, up } = await uploadSource(this, opts[type], type)
    const defaultMime = type === 'audio' && opts.ptt ? 'audio/ogg; codecs=opus' : MIME[type]
    const body = {
      url: up.url,
      directPath: up.directPath,
      mediaKey: up.mediaKey,
      mimetype: opts.mimetype || sniffMimeType(data, defaultMime) || defaultMime,
      fileEncSha256: up.fileEncSha256,
      fileSha256: up.fileSha256,
      fileLength: up.fileLength,
      mediaKeyTimestamp: Math.floor(Date.now() / 1000)
    }
    if (opts.caption && (type === 'image' || type === 'video' || type === 'document')) body.caption = opts.caption
    if (opts.thumbnail && type !== 'audio') body.jpegThumbnail = Buffer.from(opts.thumbnail)
    if (Number.isInteger(opts.width)) body.width = opts.width
    if (Number.isInteger(opts.height)) body.height = opts.height
    // Igual que Baileys: si no se pasaron dimensiones, se leen de la cabecera de la imagen.
    // Sin width/height WhatsApp recorta la vista previa o no descarga la imagen.
    if (type === 'image' && !(body.width > 0 && body.height > 0)) {
      const size = imageSize(data)
      if (size) {
        body.width = size.width
        body.height = size.height
      }
    }
    if (Number.isInteger(opts.seconds) && (type === 'audio' || type === 'video')) body.seconds = opts.seconds
    if (type === 'audio' && opts.waveform) body.waveform = Buffer.from(opts.waveform)
    if (type === 'video' && (opts.gif || opts.gifPlayback)) body.gifPlayback = true
    if (type === 'audio' && opts.ptt) body.ptt = true
    if (type === 'document') body.fileName = opts.fileName || 'archivo'
    if (withAudio) body.audioMessage = await stickerAudioBody(this, opts)
    const mediaType = type === 'video' && (opts.gif || opts.gifPlayback) ? 'gif' : type === 'audio' && opts.ptt ? 'ptt' : type
    const chat = normalizeJid(to, S)
    const message = buildMessage({ [`${type}Message`]: body }, opts)
    return await this.deliver(chat, message, { mediaType, id: opts.messageId, waitAck: opts.waitAck })
  },

  async downloadMedia(input, mediaType) {
    const message = unwrapMessage(input && input.message ? input.message : input) || {}
    const type = message.stickerPackMessage
      ? 'sticker'
      : TYPES.find((t) => message[`${t}Message`]) || (mediaType && TYPES.includes(mediaType) && (message.mediaKey || message.directPath || message.url) ? mediaType : undefined)
    if (!type) throw new ZyrixError('the message has no media', { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_NOT_FOUND' })
    const m = message.stickerPackMessage || message[`${type}Message`] || message
    const url = mediaUrl(m)
    const res = await fetch(url, { headers: { Origin: 'https://web.whatsapp.com' }, signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new ZyrixError('download failed ' + res.status, { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_DOWNLOAD_FAILED' })
    return decryptMedia(await readResponse(res, this.maxMediaBytes + 26), m.mediaKey, type)
  },

  async downloadMediaToFile(input, outputPath, options = {}) {
    const message = unwrapMessage(input && input.message ? input.message : input) || {}
    const type = message.stickerPackMessage
      ? 'sticker'
      : TYPES.find((t) => message[`${t}Message`]) || (options.mediaType && TYPES.includes(options.mediaType) && (message.mediaKey || message.directPath || message.url) ? options.mediaType : undefined)
    if (!type) throw new ZyrixError('the message has no media', { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_NOT_FOUND' })
    const m = message.stickerPackMessage || message[`${type}Message`] || message
    const url = mediaUrl(m)
    const maxBytes = options.maxBytes ?? this.maxFileBytes
    const timeout = options.timeout ?? 120_000
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > this.maxFileBytes) throw new RangeError(`maxBytes must be between 1 and maxFileBytes (${this.maxFileBytes})`)
    if (!Number.isSafeInteger(timeout) || timeout < 1) throw new RangeError('timeout must be a positive integer of milliseconds')
    const res = await fetch(url, { headers: { Origin: 'https://web.whatsapp.com' }, signal: AbortSignal.timeout(timeout) })
    if (!res.ok) throw new ZyrixError('download failed ' + res.status, { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_DOWNLOAD_FAILED' })
    if (!res.body) throw new ZyrixError('the response has no media body', { kind: ErrorKind.MEDIA, errorCode: 'MEDIA_DOWNLOAD_FAILED' })
    const declared = Number(res.headers.get('content-length'))
    const encryptedLimit = Math.ceil(maxBytes / 16) * 16 + 26
    if (Number.isFinite(declared) && declared > encryptedLimit) {
      await res.body.cancel()
      throw new RangeError(`media exceeds the ${maxBytes}-byte limit`)
    }
    return decryptMediaToFile(res.body, outputPath, m.mediaKey, type, { maxBytes })
  }
}
