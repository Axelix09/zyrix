import { EventEmitter } from 'events'
import crypto from 'crypto'
import os from 'os'
import path from 'path'
import fsp from 'fs/promises'
import qrcode from 'qrcode-terminal'
import { proto } from './proto.js'
import { Transport } from './transport.js'
import { Noise } from './noise.js'
import { Curve, md5, hmacSha256 } from './crypto.js'
import { encodeNode, decodeNode, getChild, getChildren, jidDecode } from './binary.js'
import { S_WHATSAPP_NET, be, encodeAccount, TTLCache, makeLogger } from './util.js'
import { DisconnectReason, isTerminalReason } from './reasons.js'
import messages from './messages.js'
import media from './media.js'
import business from './business.js'
import appstate from './appstate.js'
import pairing from './pairing.js'
import features from './features.js'
import { socketMethods } from './content.js'
import { socketMixin } from './context.js'
import { defineNamespaces } from './namespaces.js'
import { makeNewslettersApi } from './newsletters.js'
import { makeCommunitiesApi } from './communities.js'
import { ZyrixError, ErrorKind } from './errors.js'

const FALLBACK_VERSION = [2, 3000, 1043857760]
const VERSION_CACHE_TTL = 7 * 24 * 60 * 60 * 1000
const versionCacheOwner = typeof process.getuid === 'function' ? process.getuid() : null
const versionCacheDir = path.join(os.tmpdir(), `zyrix-${versionCacheOwner ?? 'user'}`)
const versionCachePath = path.join(versionCacheDir, 'client-revision.json')

const fetchVersion = async () => {
  try {
    const res = await fetch('https://web.whatsapp.com/sw.js', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) })
    const m = (await res.text()).match(/\\?"client_revision\\?":\s*(\d+)/)
    if (m) {
      const version = [2, 3000, +m[1]]
      writeVersionCache(version)
      return version
    }
  } catch {}
  return FALLBACK_VERSION
}

const writeVersionCache = async (version) => {
  try {
    await fsp.mkdir(versionCacheDir, { recursive: true, mode: 0o700 })
    const info = await fsp.lstat(versionCachePath).catch(() => null)
    if (info && (info.isSymbolicLink() || !info.isFile())) return
    await fsp.writeFile(versionCachePath, JSON.stringify({ version, fetchedAt: Date.now() }), { mode: 0o600, flag: 'w' })
  } catch {}
}

const readVersionCache = async () => {
  try {
    const info = await fsp.lstat(versionCachePath)
    if (!info.isFile() || info.isSymbolicLink()) return null
    if (versionCacheOwner !== null && info.uid !== versionCacheOwner) return null
    const cached = JSON.parse(await fsp.readFile(versionCachePath, 'utf8'))
    if (Array.isArray(cached.version) && cached.version.length === 3 && cached.version.every((n) => Number.isInteger(n) && n > 0) && Number.isFinite(cached.fetchedAt)) {
      return cached
    }
  } catch {}
  return null
}

const resolveVersion = async ({ backgroundRefresh = true } = {}) => {
  const cached = await readVersionCache()
  if (cached) {
    const age = Date.now() - cached.fetchedAt
    if (age < VERSION_CACHE_TTL) {
      if (backgroundRefresh) fetchVersion().catch(() => {})
      return cached.version
    }
    try {
      const fresh = await fetchVersion()
      if (fresh !== FALLBACK_VERSION) return fresh
      writeVersionCache(cached.version)
      return cached.version
    } catch {
      return cached.version
    }
  }
  return fetchVersion()
}

const ackAttrs = (node) => {
  const a = { id: node.attrs.id, to: node.attrs.from, class: node.tag }
  if (node.attrs.type) a.type = node.attrs.type
  if (node.attrs.participant) a.participant = node.attrs.participant
  return a
}

const nonNegative = (value, name) => {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be a non-negative number`)
}

class Socket extends EventEmitter {
  constructor({
    auth,
    version,
    browser = ['Mac OS', 'Chrome', '4.0.0'],
    printQR = true,
    phoneNumber,
    maxMediaBytes = 100 * 1024 * 1024,
    maxFileBytes = 2 * 1024 * 1024 * 1024,
    logger,
    getMessage,
    autoRejectCalls = false,
    markOnlineOnConnect = true,
    syncFullHistory = false,
    minSendIntervalMs = 0,
    keepAliveIntervalMs = 25000,
    trustPolicy = 'update',
    reconnect = true,
    maxReconnectAttempts = Infinity,
    sentCacheSize = 500,
    groupCacheSize = 500,
    queryTimeoutMs = 60000
  } = {}) {
    super({ captureRejections: true })
    if (!auth || !auth.state || !auth.state.creds || !auth.state.keys || typeof auth.save !== 'function') {
      throw new TypeError('auth must include state.creds, state.keys and a save() function')
    }
    if (version && (!Array.isArray(version) || version.length !== 3 || version.some((n) => !Number.isInteger(n) || n < 0))) {
      throw new TypeError('version must be an array of three non-negative integers')
    }
    if (!Number.isSafeInteger(maxMediaBytes) || maxMediaBytes < 1) throw new TypeError('maxMediaBytes must be a positive integer')
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) throw new TypeError('maxFileBytes must be a positive integer')
    if (!Array.isArray(browser) || browser.length < 2) throw new TypeError('browser must be [os, browser, version]')
    if (getMessage !== undefined && typeof getMessage !== 'function') throw new TypeError('getMessage must be a function')
    if (!['update', 'tofu'].includes(trustPolicy) && typeof trustPolicy !== 'function') throw new TypeError("trustPolicy must be 'update', 'tofu' or a function")
    nonNegative(minSendIntervalMs, 'minSendIntervalMs')
    // 0 desactiva el keep-alive. Cualquier otro valor debe ser un entero positivo razonable:
    // setInterval(..., 0) dispara en bucle y NaN/Infinity no tienen semántica útil.
    if (!Number.isFinite(keepAliveIntervalMs) || keepAliveIntervalMs < 0) throw new TypeError('keepAliveIntervalMs must be a finite, non-negative number (0 disables keep-alive)')
    if (keepAliveIntervalMs > 0 && (!Number.isInteger(keepAliveIntervalMs) || keepAliveIntervalMs > 24 * 60 * 60 * 1000)) {
      throw new RangeError('keepAliveIntervalMs must be a positive integer of at most 24 hours, or 0 to disable keep-alive')
    }
    nonNegative(queryTimeoutMs, 'queryTimeoutMs')
    if (!Number.isFinite(queryTimeoutMs) || queryTimeoutMs <= 0) throw new TypeError('queryTimeoutMs must be a positive number')
    this.auth = auth
    this.version = version
    this.browser = browser
    this.printQR = printQR
    this.phoneNumber = phoneNumber
    this.maxMediaBytes = maxMediaBytes
    this.maxFileBytes = maxFileBytes
    this.logger = makeLogger(logger)
    this.getMessage = getMessage
    this.autoRejectCalls = autoRejectCalls
    this.markOnlineOnConnect = markOnlineOnConnect
    this.syncFullHistory = syncFullHistory
    this.minSendIntervalMs = minSendIntervalMs
    this.keepAliveIntervalMs = keepAliveIntervalMs
    this.reconnectEnabled = reconnect
    this.maxReconnectAttempts = maxReconnectAttempts
    this.queryTimeoutMs = queryTimeoutMs
    this.identityWarnings = new TTLCache({ max: 200, ttl: 60000 })
    this.signalHooks = {
      trustPolicy,
      onIdentityChange: (info) => {
        this.emit('identity.changed', info)
        // Bajo la política por defecto (`update`) el reemplazo es automático: si nadie escucha
        // el evento, al menos queda un aviso explícito y el registro en identityHistory.
        if (info?.accepted && this.listenerCount('identity.changed') === 0 && !this.identityWarnings.has(info.id)) {
          this.identityWarnings.set(info.id, true)
          this.logger.warn?.({ identity: info }, 'the Signal identity key changed and was accepted by trustPolicy=update')
        }
      }
    }
    this.pending = new Map()
    this.pingInFlight = false
    this.closing = false
    this.pairingMode = false
    this.pairingReady = false
    this.queue = Promise.resolve()
    this.rqueue = Promise.resolve()
    this.counter = 0
    this.prefix = crypto.randomBytes(3).toString('hex')
    this.deviceCache = new TTLCache({ max: 5000, ttl: 3600000 })
    this.groupCache = new TTLCache({ max: groupCacheSize, ttl: 300000 })
    this.sentCache = new TTLCache({ max: sentCacheSize, ttl: 3600000 })
    this.retries = new TTLCache({ max: 1000, ttl: 600000 })
    this.seen = new TTLCache({ max: 5000, ttl: 600000 })
    this.reconnectAttempt = 0
    this.reconnectTimer = null
    this.started = false
    this.lastSendAt = 0
    this.lastRecv = Date.now()
    this.pingFailures = 0
    this.pendingReason = undefined
    this.fastReconnect = false
    this.connectionState = { connection: 'close' }
    if (typeof auth.flush === 'function' && !auth.onSaveError) auth.onSaveError = (e) => this.emit('error', e)
    this.loggerConfigured = Boolean(logger)
    this.reportedErrors = new TTLCache({ max: 200, ttl: 60000 })
    // Sin un listener propio, EventEmitter tiraría el proceso en cada 'error'. Este listener
    // evita eso pero ya no descarta el error: lo manda al logger, o a process.emitWarning
    // (una vez por minuto por mensaje) si no hay logger configurado.
    this.on('error', (err) => {
      if (this.listenerCount('error') > 1) return
      if (this.loggerConfigured) return this.logger.error({ err }, err?.message || String(err))
      const key = String(err?.code || err?.message || err)
      if (this.reportedErrors.has(key)) return
      this.reportedErrors.set(key, true)
      process.emitWarning(err?.message || String(err), { type: 'ZyrixWarning', code: typeof err?.code === 'string' ? err.code : undefined, detail: 'Register sock.on(\'error\', ...) or pass the logger option to handle these errors.' })
    })
    this.on('messages.upsert', (event) => this.emitDerived(event))
    // Canales y comunidades se anuncian en README y tipos; deben existir de verdad.
    Object.defineProperty(this, 'newsletters', { value: makeNewslettersApi(this), enumerable: false, configurable: true })
    Object.defineProperty(this, 'communities', { value: makeCommunitiesApi(this), enumerable: false, configurable: true })
  }

  // Rechaza exactamente una vez todas las queries pendientes. Es idempotente: llamarla dos
  // veces (p. ej. terminate() y luego el 'close' del transporte) no deja Promises colgadas
  // ni rechaza dos veces la misma entrada.
  rejectPending(error = new ZyrixError('the connection was closed', { kind: ErrorKind.CLOSED, errorCode: 'CONNECTION_CLOSING' })) {
    if (!this.pending.size) return
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  get isOpen() {
    return this.connectionState.connection === 'open'
  }

  // API de eventos y usuario de Zyrix.
  get ev() {
    return this
  }

  get user() {
    return this.auth.state.creds.me
  }

  get authState() {
    return this.auth
  }

  setConnection(patch) {
    Object.assign(this.connectionState, patch)
    this.emit('connection.update', patch)
  }

  flushAuth() {
    return Promise.resolve(typeof this.auth.flush === 'function' ? this.auth.flush() : undefined).catch((e) => this.emit('error', e))
  }

  async start() {
    if (this.started) return this
    this.started = true
    if (!this.version) this.version = await resolveVersion()
    if (this.closing) return this
    this.connect()
    return this
  }

  waitForOpen(timeout = 60000) {
    if (this.isOpen) return Promise.resolve(this)
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        this.off('open', onOpen)
        this.off('close', onClose)
      }
      const onOpen = () => {
        cleanup()
        resolve(this)
      }
      const onClose = (info) => {
        if (info && info.reconnecting === false) {
          cleanup()
          reject(new ZyrixError('the connection closed with no way to reconnect', { kind: ErrorKind.CLOSED }))
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new ZyrixError('timed out waiting for the connection', { kind: ErrorKind.TIMEOUT }))
      }, timeout)
      this.on('open', onOpen)
      this.on('close', onClose)
    })
  }

  run(fn) {
    const p = this.queue.then(fn)
    this.queue = p.catch(() => {})
    return p
  }

  enqueue(fn) {
    const p = this.rqueue.then(fn)
    this.rqueue = p.catch(() => {})
    p.catch((e) => this.emit('error', e))
  }

  connect() {
    if (this.closing) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    clearInterval(this.keepAlive)
    this.handshakeDone = false
    this.restartingAfterPair = false
    this.noise = new Noise(Curve.generateKeyPair())
    const t = new Transport()
    this.transport = t
    this.setConnection({ connection: 'connecting' })
    t.on('open', () => t === this.transport && this.sendHello())
    t.on('frame', (f) => t === this.transport && this.onFrame(f))
    t.on('close', (code) => t === this.transport && this.onClose(code))
    t.on('error', (e) => t === this.transport && this.emit('error', e))
    t.connect()
  }

  sendHello() {
    const msg = proto.HandshakeMessage.encode({ clientHello: { ephemeral: this.noise.ephemeral.public } }).finish()
    this.transport.send(Buffer.from(msg))
  }

  sendUnifiedSession() {
    if (!this.handshakeDone) return
    const id = String((Date.now() + 3 * 86400000) % (7 * 86400000))
    this.sendNode({
      tag: 'ib',
      attrs: {},
      content: [{ tag: 'unified_session', attrs: { id } }]
    })
  }

  buildPayload() {
    const { creds } = this.auth.state
    const v = this.version
    const CP = proto.ClientPayload
    const navegador = String(this.browser[1]).toLowerCase()
    const smb = navegador.includes('smb')
    const android = navegador.includes('android')
    const base = {
      connectType: CP.ConnectType.WIFI_UNKNOWN,
      connectReason: CP.ConnectReason.USER_ACTIVATED,
      userAgent: {
        appVersion: { primary: v[0], secondary: v[1], tertiary: v[2] },
        platform: smb ? CP.UserAgent.Platform.SMB_ANDROID : android ? CP.UserAgent.Platform.ANDROID : CP.UserAgent.Platform.WEB,
        releaseChannel: CP.UserAgent.ReleaseChannel.RELEASE,
        osVersion: '0.1',
        device: 'Desktop',
        osBuildNumber: '0.1',
        localeLanguageIso6391: 'en',
        mnc: '000',
        mcc: '000',
        localeCountryIso31661Alpha2: 'US'
      },
      ...(smb || !android ? { webInfo: { webSubPlatform: CP.WebInfo.WebSubPlatform.WEB_BROWSER } } : {})
    }
    if (creds.me && creds.registered) {
      const { user, device } = jidDecode(creds.me.id)
      return { ...base, username: +user, device: device || 0, passive: true, pull: true, lidDbMigrated: false }
    }
    const deviceProps = proto.DeviceProps.encode({
      os: this.browser[0],
      platformType: String(this.browser[1]).toUpperCase().includes('ANDROID') ? proto.DeviceProps.PlatformType.ANDROID_PHONE : proto.DeviceProps.PlatformType.CHROME,
      requireFullSync: this.syncFullHistory,
      historySyncConfig: {
        storageQuotaMb: 10240,
        inlineInitialPayloadInE2EeMsg: true,
        supportCallLogHistorySync: false,
        supportBotUserAgentChatHistory: true,
        supportCagReactionsAndPolls: true,
        supportBizHostedMsg: true,
        supportRecentSyncChunkMessageCountTuning: true,
        supportHostedGroupMsg: true,
        supportFbidBotChatHistory: true,
        supportMessageAssociation: true,
        supportGroupHistory: false
      },
      version: { primary: 10, secondary: 15, tertiary: 7 }
    }).finish()
    return {
      ...base,
      passive: false,
      pull: false,
      devicePairingData: {
        buildHash: md5(v.join('.')),
        deviceProps: Buffer.from(deviceProps),
        eRegid: be(creds.registrationId, 4),
        eKeytype: Buffer.from([5]),
        eIdent: creds.signedIdentityKey.public,
        eSkeyId: be(creds.signedPreKey.keyId, 3),
        eSkeyVal: creds.signedPreKey.keyPair.public,
        eSkeySig: creds.signedPreKey.signature
      }
    }
  }

  async finishHandshake(frame) {
    const hs = proto.HandshakeMessage.decode(frame)
    const keyEnc = this.noise.processServerHello(hs.serverHello, this.auth.state.creds.noiseKey)
    const payload = this.noise.encrypt(Buffer.from(proto.ClientPayload.encode(this.buildPayload()).finish()))
    const msg = proto.HandshakeMessage.encode({ clientFinish: { static: keyEnc, payload } }).finish()
    this.transport.send(Buffer.from(msg))
    await this.noise.finish()
    this.handshakeDone = true
    this.emit('handshake')
  }

  onFrame(frame) {
    this.lastRecv = Date.now()
    let node
    try {
      if (!this.handshakeDone) {
        this.finishHandshake(frame).catch((e) => {
          this.emit('error', e)
          this.transport?.close()
        })
        return
      }
      node = decodeNode(this.noise.decrypt(frame))
    } catch (e) {
      this.emit('error', e)
      this.transport?.close()
      return
    }
    try {
      this.emit('node', node)
      this.onNode(node)
    } catch (e) {
      this.logger.error({ err: e, tag: node.tag }, 'error processing node')
      this.emit('error', e)
    }
  }

  sendNode(node) {
    if (!this.handshakeDone) throw new ZyrixError('the Zyrix session is not ready yet', { kind: ErrorKind.NOT_READY })
    this.transport.send(this.noise.encrypt(encodeNode(node)))
  }

  query(node, timeout = this.queryTimeoutMs) {
    if (!Number.isFinite(timeout) || timeout <= 0) return Promise.reject(new TypeError('timeout must be a positive number'))
    node.attrs = node.attrs || {}
    node.attrs.id = node.attrs.id || `${this.prefix}-${++this.counter}`
    const id = node.attrs.id
    if (this.pending.has(id)) {
      return Promise.reject(new ZyrixError(`a query with id ${String(id)} is already pending`, { kind: ErrorKind.INVALID, errorCode: 'QUERY_DUPLICATE_ID' }))
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null }
      // El timer solo puede borrar su propia entrada: una respuesta tardía o un id reutilizado
      // no debe eliminar una query nueva con el mismo id.
      entry.timer = setTimeout(() => {
        if (this.pending.get(id) !== entry) return
        this.pending.delete(id)
        reject(new ZyrixError('query timed out', { kind: ErrorKind.TIMEOUT }))
      }, timeout)
      this.pending.set(id, entry)
      try {
        this.sendNode(node)
      } catch (e) {
        if (this.pending.get(id) === entry) this.pending.delete(id)
        clearTimeout(entry.timer)
        reject(e)
      }
    })
  }

  onNode(node) {
    const { id, from, type } = node.attrs
    const waiting = id ? this.pending.get(id) : undefined
    if (waiting && node.tag !== 'message' && (!waiting.tags || waiting.tags.has(node.tag))) {
      this.pending.delete(id)
      clearTimeout(waiting.timer)
      if (type === 'error' && node.tag !== 'ack') {
        const err = getChild(node, 'error')
        const code = err ? err.attrs.code : ''
        waiting.reject(new ZyrixError('query error ' + code, { kind: ErrorKind.REJECTED, code: Number(code) || undefined }))
      } else waiting.resolve(node)
      if (node.tag === 'iq' && getChild(node, 'pair-success')) this.enqueue(() => this.onPairSuccess(node))
      return
    }
    switch (node.tag) {
      case 'iq':
        return this.onIq(node)
      case 'success':
        return this.enqueue(() => this.onSuccess(node))
      case 'failure':
        return this.onFailure(node)
      case 'stream:error':
        return this.onStreamError(node)
      case 'message':
        return this.enqueue(() => this.onMessage(node))
      case 'receipt':
        this.sendNode({ tag: 'ack', attrs: ackAttrs(node) })
        this.emit('receipt', { id, from, participant: node.attrs.participant, type: type || 'delivery' })
        if (type === 'retry') this.enqueue(() => this.onRetryReceipt(node))
        return
      case 'notification':
        return this.onNotification(node)
      case 'call':
        this.sendNode({ tag: 'ack', attrs: ackAttrs(node) })
        return this.onCall(node)
      case 'ib':
        return this.onIb(node)
      case 'presence':
        return this.onPresenceNode(node)
      case 'chatstate':
        return this.onChatState(node)
    }
  }

  onNotification(node) {
    this.sendNode({ tag: 'ack', attrs: ackAttrs(node) })
    const { type } = node.attrs
    if (getChild(node, 'link_code_companion_reg')) return this.enqueue(() => this.onLinkCode(node))
    switch (type) {
      case 'server_sync': {
        const names = getChildren(node, 'collection').map((c) => c.attrs.name)
        this.syncAppState(names.length ? names : undefined).catch((e) => this.emit('error', e))
        return
      }
      case 'w:gp2':
        return this.onGroupNotification(node)
      case 'devices':
        return this.onDevicesNotification(node)
      case 'encrypt':
        return this.onEncryptNotification(node)
      case 'companion_reg_refresh':
        return this.onCompanionRegRefresh(node)
    }
  }

  onIq(node) {
    if (getChild(node, 'pair-device')) return this.onPairDevice(node)
    if (getChild(node, 'pair-success')) {
      try {
        return this.onPairSuccess(node)
      } catch (e) {
        return this.emit('error', e)
      }
    }
    if (node.attrs.xmlns === 'urn:xmpp:ping') {
      return this.sendNode({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'result', id: node.attrs.id } })
    }
  }

  onPairDevice(node) {
    this.sendNode({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'result', id: node.attrs.id } })
    this.pairingReady = true
    const { creds } = this.auth.state
    if (this.phoneNumber && !creds.registered) {
      this.requestPairingCode(this.phoneNumber)
        .then((code) => this.emit('pairing-code', code))
        .catch((e) => this.emit('error', e))
      return
    }
    if (this.pairingMode) return
    const refs = getChildren(getChild(node, 'pair-device'), 'ref').map((r) => r.content.toString())
    this.runQR(refs, true)
  }

  runQR(refs, first) {
    const ref = refs.shift()
    if (!ref) {
      this.closing = true
      this.emit('close', { reason: 'qr-timeout', reconnecting: false })
      this.setConnection({ connection: 'close', lastDisconnect: { reason: 'qr-timeout', date: new Date() } })
      return this.transport.close()
    }
    this.qrRef = ref
    const qr = this.qrFromRef(ref)
    this.emit('qr', qr)
    this.setConnection({ qr })
    if (this.printQR) qrcode.generate(qr, { small: true })
    this.qrTimer = setTimeout(() => this.runQR(refs, false), first ? 60000 : 20000)
    this.qrTimer.unref?.()
  }

  qrFromRef(ref) {
    const { creds } = this.auth.state
    return [ref, creds.noiseKey.public.toString('base64'), creds.signedIdentityKey.public.toString('base64'), creds.advSecretKey].join(',')
  }

  onCompanionRegRefresh(node) {
    if (!getChild(node, 'companion_reg_refresh') && !getChild(node, 'pair-device-rotate-qr')) return
    const { creds } = this.auth.state
    if (creds.registered) return
    creds.advSecretKey = crypto.randomBytes(32).toString('base64')
    this.auth.save()
    if (!this.qrRef) return
    const qr = this.qrFromRef(this.qrRef)
    this.emit('qr', qr)
    this.setConnection({ qr })
    if (this.printQR) qrcode.generate(qr, { small: true })
  }

  onPairSuccess(node) {
    clearTimeout(this.qrTimer)
    delete this.qrRef
    const ps = getChild(node, 'pair-success')
    const identityNode = getChild(ps, 'device-identity')
    const deviceNode = getChild(ps, 'device')
    const bizNode = getChild(ps, 'biz')
    const { creds } = this.auth.state
    const hmac = proto.ADVSignedDeviceIdentityHMAC.decode(identityNode.content)
    const expected = hmacSha256(Buffer.from(hmac.details), Buffer.from(creds.advSecretKey, 'base64'))
    if (!expected.equals(Buffer.from(hmac.hmac))) throw new ZyrixError('invalid pairing HMAC', { kind: ErrorKind.AUTH, errorCode: 'PAIRING_HMAC_INVALID' })
    const account = proto.ADVSignedDeviceIdentity.decode(hmac.details)
    const details = Buffer.from(account.details)
    const accountKey = Buffer.from(account.accountSignatureKey)
    const accountMsg = Buffer.concat([Buffer.from([6, 0]), details, creds.signedIdentityKey.public])
    if (!Curve.verify(accountKey, accountMsg, account.accountSignature)) throw new ZyrixError('invalid account signature', { kind: ErrorKind.AUTH, errorCode: 'PAIRING_SIGNATURE_INVALID' })
    const deviceMsg = Buffer.concat([Buffer.from([6, 1]), details, creds.signedIdentityKey.public, accountKey])
    account.deviceSignature = Curve.sign(creds.signedIdentityKey.private, deviceMsg)
    const deviceIdentity = proto.ADVDeviceIdentity.decode(details)
    creds.me = { id: deviceNode.attrs.jid, name: bizNode ? bizNode.attrs.name : undefined }
    creds.account = account
    creds.registered = true
    delete creds.pairingCode
    this.auth.save()
    this.flushAuth()
    this.setConnection({ isNewLogin: true })
    this.sendNode({
      tag: 'iq',
      attrs: { to: S_WHATSAPP_NET, type: 'result', id: node.attrs.id },
      content: [
        {
          tag: 'pair-device-sign',
          attrs: {},
          content: [{ tag: 'device-identity', attrs: { 'key-index': String(deviceIdentity.keyIndex) }, content: encodeAccount(account, false) }]
        }
      ]
    })
    this.sendUnifiedSession()
    const pairingTransport = this.transport
    this.restartingAfterPair = true
    setTimeout(() => {
      if (this.closing || this.transport !== pairingTransport) return
      this.fastReconnect = true
      pairingTransport?.close()
    }, 5000)
  }

  async uploadPreKeys(count) {
    const { creds, keys } = this.auth.state
    const list = []
    for (let i = 0; i < count; i++) {
      const id = creds.nextPreKeyId++
      const kp = Curve.generateKeyPair()
      keys.preKeys[id] = kp
      list.push({
        tag: 'key',
        attrs: {},
        content: [
          { tag: 'id', attrs: {}, content: be(id, 3) },
          { tag: 'value', attrs: {}, content: kp.public }
        ]
      })
    }
    this.auth.save()
    await this.query({
      tag: 'iq',
      attrs: { xmlns: 'encrypt', type: 'set', to: S_WHATSAPP_NET },
      content: [
        { tag: 'registration', attrs: {}, content: be(creds.registrationId, 4) },
        { tag: 'type', attrs: {}, content: Buffer.from([5]) },
        { tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
        { tag: 'list', attrs: {}, content: list },
        {
          tag: 'skey',
          attrs: {},
          content: [
            { tag: 'id', attrs: {}, content: be(creds.signedPreKey.keyId, 3) },
            { tag: 'value', attrs: {}, content: creds.signedPreKey.keyPair.public },
            { tag: 'signature', attrs: {}, content: creds.signedPreKey.signature }
          ]
        }
      ]
    })
  }

  ensurePreKeys() {
    if (this.preKeyJob) return this.preKeyJob
    this.preKeyJob = (async () => {
      const res = await this.query({ tag: 'iq', attrs: { xmlns: 'encrypt', type: 'get', to: S_WHATSAPP_NET }, content: [{ tag: 'count', attrs: {} }] })
      const count = +getChild(res, 'count').attrs.value
      if (count < 5) await this.uploadPreKeys(30)
    })().finally(() => {
      this.preKeyJob = null
    })
    return this.preKeyJob
  }

  startKeepAlive() {
    clearInterval(this.keepAlive)
    this.keepAlive = null
    this.pingFailures = 0
    this.pingInFlight = false
    this.lastRecv = Date.now()
    const interval = this.keepAliveIntervalMs
    if (!interval) return
    this.keepAlive = setInterval(() => {
      // Nunca se solapan pings: si el anterior sigue pendiente, se espera al siguiente tick.
      if (this.pingInFlight) return
      if (Date.now() - this.lastRecv > interval * 3 + 5000) {
        this.emit('error', new ZyrixError('connection idle: restarting', { kind: ErrorKind.CLOSED, errorCode: 'CONNECTION_IDLE' }))
        this.transport?.close()
        return
      }
      this.pingInFlight = true
      this.query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }, 20000)
        .then(() => {
          this.pingFailures = 0
        })
        .catch(() => {
          if (++this.pingFailures >= 2) {
            this.emit('error', new ZyrixError('keepalive failed: restarting the connection', { kind: ErrorKind.CLOSED, errorCode: 'KEEPALIVE_FAILED' }))
            this.transport?.close()
          }
        })
        .finally(() => {
          this.pingInFlight = false
        })
    }, interval)
    this.keepAlive.unref?.()
  }

  async onSuccess(node) {
    this.reconnectAttempt = 0
    const { creds } = this.auth.state
    if (node.attrs.lid && creds.me) creds.me.lid = node.attrs.lid
    this.auth.save()
    try {
      await this.ensurePreKeys()
    } catch (e) {
      this.emit('error', e)
    }
    this.sendNode({
      tag: 'iq',
      attrs: { to: S_WHATSAPP_NET, xmlns: 'passive', type: 'set', id: `${this.prefix}-${++this.counter}` },
      content: [{ tag: 'active', attrs: {} }]
    })
    if (this.markOnlineOnConnect) this.sendNode({ tag: 'presence', attrs: { name: (creds.me && creds.me.name) || 'zyrix', type: 'available' } })
    this.startKeepAlive()
    this.emit('open')
    this.setConnection({ connection: 'open', qr: undefined })
    this.sendUnifiedSession()
    this.syncAppState().catch((e) => this.emit('error', e))
  }

  terminate(reason, extra = {}) {
    this.closing = true
    clearInterval(this.keepAlive)
    clearTimeout(this.qrTimer)
    this.rejectPending(new ZyrixError('the connection was closed', { kind: ErrorKind.CLOSED, errorCode: 'CONNECTION_CLOSING', code: reason }))
    this.emit('close', { reason, loggedOut: reason === DisconnectReason.loggedOut, reconnecting: false, ...extra })
    this.setConnection({ connection: 'close', lastDisconnect: { reason, date: new Date() } })
    this.transport?.close()
    this.flushAuth()
  }

  onFailure(node) {
    const reason = +node.attrs.reason
    if (this.restartingAfterPair && (reason === DisconnectReason.badSession || reason === DisconnectReason.unavailableService)) {
      this.pendingReason = DisconnectReason.restartRequired
      this.fastReconnect = true
      this.transport.close()
      return
    }
    if (isTerminalReason(reason)) return this.terminate(reason)
    this.pendingReason = reason
    this.emit('error', new ZyrixError(`WhatsApp rejected the connection (${node.attrs.reason})`, { kind: ErrorKind.REJECTED, errorCode: 'CONNECTION_REJECTED', code: Number(node.attrs.reason) || undefined }))
    this.transport.close()
  }

  onStreamError(node) {
    const attrs = node.attrs || {}
    let code = +attrs.code
    const conflict = getChild(node, 'conflict')
    if (conflict) code = conflict.attrs?.type === 'device_removed' ? DisconnectReason.loggedOut : DisconnectReason.connectionReplaced
    if (this.restartingAfterPair && (code === DisconnectReason.badSession || code === DisconnectReason.unavailableService)) {
      this.pendingReason = DisconnectReason.restartRequired
      this.fastReconnect = true
      this.transport.close()
      return
    }
    if (code === DisconnectReason.restartRequired) {
      this.pendingReason = code
      this.fastReconnect = true
      return this.transport.close()
    }
    if (isTerminalReason(code)) return this.terminate(code)
    this.pendingReason = code || undefined
    this.emit('error', new ZyrixError(`WhatsApp stream error: ${JSON.stringify(attrs)}`, { kind: ErrorKind.CLOSED, errorCode: 'STREAM_ERROR', code: code || undefined }))
    this.transport.close()
  }

  onClose(code) {
    clearInterval(this.keepAlive)
    clearTimeout(this.qrTimer)
    this.rejectPending(new ZyrixError('connection closed', { kind: ErrorKind.CLOSED, errorCode: 'CONNECTION_CLOSING', code }))
    this.pairingMode = false
    this.pairingReady = false
    if (this.closing) return
    const reason = this.pendingReason ?? code
    this.pendingReason = undefined
    const reconnecting = this.reconnectEnabled && this.reconnectAttempt < this.maxReconnectAttempts
    this.emit('close', { code, reason, reconnecting })
    this.setConnection({ connection: 'close', lastDisconnect: { reason, code, date: new Date() } })
    if (!reconnecting) {
      this.closing = true
      this.flushAuth()
      return
    }
    let delay
    if (this.fastReconnect) {
      this.fastReconnect = false
      delay = 250
    } else {
      const base = Math.min(30000, 1000 * 2 ** Math.min(this.reconnectAttempt++, 5))
      delay = base + Math.floor(Math.random() * Math.min(1000, base / 4))
    }
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }

  sendPresence(to, state) {
    if (state !== 'composing' && state !== 'paused' && state !== 'recording') throw new TypeError('state must be composing, recording or paused')
    return this.sendPresenceUpdate(state, to)
  }

  async logout() {
    const me = this.auth.state.creds.me
    try {
      if (me && this.handshakeDone) {
        await this.query({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'md' }, content: [{ tag: 'remove-companion-device', attrs: { jid: me.id, reason: 'user_initiated' } }] }, 10000)
      }
    } catch {}
    this.terminate(DisconnectReason.loggedOut)
    await this.flushAuth()
  }

  end() {
    this.closing = true
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    clearInterval(this.keepAlive)
    clearTimeout(this.qrTimer)
    this.transport?.close()
    this.rejectPending(new ZyrixError('the socket was ended', { kind: ErrorKind.CLOSED, errorCode: 'CONNECTION_CLOSING' }))
    return this.flushAuth()
  }
}

Object.assign(Socket.prototype, messages, media, business, appstate, pairing, features, socketMethods, socketMixin)
defineNamespaces(Socket.prototype)

export { Socket, fetchVersion, resolveVersion }
