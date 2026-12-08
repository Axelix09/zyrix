// Dimensiones reales de una imagen, sin dependencias externas.
// WhatsApp espera width y height en ImageMessage: Baileys las obtiene con sharp/jimp y las
// setea cuando el llamador no las pasa. Sin ellas muchos clientes recortan la vista previa
// o directamente no descargan la imagen.

const hasBytes = (buffer, size) => Buffer.isBuffer(buffer) && buffer.length >= size

const jpegSize = (buffer) => {
  if (!hasBytes(buffer, 4) || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) { offset++; continue }
    const marker = buffer[offset + 1]
    // Relleno (0xFF), reinicio de imagen (0xD8), TEM (0x01) y RSTn no llevan longitud.
    if (marker === 0xff) { offset++; continue }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
    // EOI o inicio del escaneo antes de un SOF: la cabecera no trae dimensiones.
    if (marker === 0xd9 || marker === 0xda) return null
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) return null
    // SOF0..SOF15 salvo DHT (0xC4), JPG (0xC8) y DAC (0xCC): largo(2) precisión(1) alto(2) ancho(2).
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (offset + 9 > buffer.length) return null
      return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
    }
    offset += 2 + length
  }
  return null
}

const pngSize = (buffer) => {
  if (!hasBytes(buffer, 24)) return null
  if (buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(4) !== 0x0d0a1a0a) return null
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

const gifSize = (buffer) => {
  if (!hasBytes(buffer, 10) || buffer.toString('ascii', 0, 4) !== 'GIF8') return null
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
}

const webpSize = (buffer) => {
  if (!hasBytes(buffer, 20) || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null
  const chunk = buffer.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    if (!hasBytes(buffer, 30)) return null
    return {
      width: 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)),
      height: 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16))
    }
  }
  if (chunk === 'VP8L') {
    if (!hasBytes(buffer, 25) || buffer[20] !== 0x2f) return null
    const bits = buffer.readUInt32LE(21)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
  }
  if (chunk === 'VP8 ') {
    if (!hasBytes(buffer, 30) || buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
  }
  return null
}

const bmpSize = (buffer) => {
  if (!hasBytes(buffer, 26) || buffer[0] !== 0x42 || buffer[1] !== 0x4d) return null
  const width = buffer.readInt32LE(18)
  const height = buffer.readInt32LE(22)
  return height === 0 ? null : { width, height: Math.abs(height) }
}

// Devuelve { width, height } o null si el formato no se reconoce o la cabecera está incompleta.
const imageSize = (buffer) => {
  if (!hasBytes(buffer, 4)) return null
  const size = jpegSize(buffer) || pngSize(buffer) || gifSize(buffer) || webpSize(buffer) || bmpSize(buffer)
  if (!size || !(size.width > 0) || !(size.height > 0)) return null
  return size
}

export { imageSize }
