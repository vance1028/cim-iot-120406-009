// 旧款设备固定 20 字节帧的编解码（协议见 协议.md）。仅使用 Node 内置库。
export const FRAME_SIZE = 20
export const MAGIC = 0x54

// 请求码：1 读取、2 写入、3 注入观测、4 模拟重启
export const REQUEST_CODES = { read: 1, write: 2, observe: 3, restart: 4 }
export const RESPONSE_OK = 0x81
export const RESPONSE_REJECT = 0xff

export function checksum(frame) {
  let total = 0
  for (const byte of frame.subarray(0, FRAME_SIZE - 2)) total = (total + byte) & 0xffff
  return total
}

/**
 * 构造一个旧款请求帧。请求中的重启号(偏移6)与设备序号(偏移16)留零，
 * 与台架自测和协议约定一致。
 */
export function encodeLegacyRequest({ operation, id = 0, tick = 0, values = [0, 0, 0, 0] }) {
  const code = REQUEST_CODES[operation]
  if (!code) throw new Error(`未知旧款操作: ${operation}`)
  const frame = Buffer.alloc(FRAME_SIZE)
  frame[0] = MAGIC
  frame[1] = code
  frame.writeUInt16LE(id & 0xffff, 2)
  frame.writeUInt16LE(tick & 0xffff, 4)
  // 偏移 6 重启号 = 0（请求留零）
  for (let index = 0; index < 4; index++) {
    const value = values[index] ?? 0
    frame.writeInt16LE(value, 8 + index * 2)
  }
  // 偏移 16 设备序号在请求中留零
  frame.writeUInt16LE(checksum(frame), 18)
  return frame
}

/** 解码一帧响应；校验失败或魔数错误返回 null。 */
export function decodeLegacyFrame(frame) {
  if (!frame || frame.length < FRAME_SIZE) return null
  if (frame[0] !== MAGIC) return null
  if (frame.readUInt16LE(18) !== checksum(frame)) return null
  const code = frame[1]
  return {
    ok: code === RESPONSE_OK,
    rejected: code === RESPONSE_REJECT,
    code,
    id: frame.readUInt16LE(2),
    tick: frame.readUInt16LE(4),
    boot: frame.readUInt16LE(6),
    values: Array.from({ length: 4 }, (_, index) => frame.readInt16LE(8 + index * 2)),
    sequence: frame.readUInt16LE(16),
    checksum: frame.readUInt16LE(18),
  }
}

/** 把可能粘包/分包的字节流切成 20 字节帧（返回完整帧数组与剩余字节）。 */
export function splitLegacyFrames(buffer) {
  const frames = []
  let rest = Buffer.from(buffer)
  while (rest.length >= FRAME_SIZE) {
    frames.push(rest.subarray(0, FRAME_SIZE))
    rest = rest.subarray(FRAME_SIZE)
  }
  return { frames, rest }
}
