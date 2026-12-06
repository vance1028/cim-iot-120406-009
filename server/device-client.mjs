// 合成设备 TCP 客户端：同时支持旧款 20 字节二进制帧与新款 JSON 行协议。
// 每次命令使用一条短连接（台架按帧/按行即时回包），避免粘包与状态串扰；
// 断线重连由调用方在需要时重新发起命令即可，台架侧“连接关闭后再接不会复位”。
import { connect } from 'node:net'
import { once } from 'node:events'
import { encodeLegacyRequest, decodeLegacyFrame, FRAME_SIZE } from './legacy.mjs'

const DEFAULT_TIMEOUT_MS = 3000

function connectSocket(host, port, timeoutMs) {
  const socket = connect({ host, port })
  socket.setTimeout(timeoutMs)
  return new Promise((resolve, reject) => {
    const onConnect = () => {
      socket.removeListener('error', onError)
      resolve(socket)
    }
    const onError = error => {
      socket.destroy()
      reject(error)
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.once('timeout', () => {
      socket.destroy()
      reject(new Error(`设备连接超时 ${host}:${port}`))
    })
  })
}

function collectBytes(socket, expectedBytes, { newlineCount = 0, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let response = Buffer.alloc(0)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('设备没有返回完整记录'))
    }, timeoutMs)
    socket.on('data', chunk => {
      response = Buffer.concat([response, chunk])
      if (newlineCount) {
        if (response.toString('utf8').split('\n').length > newlineCount) {
          clearTimeout(timer)
          resolve(response)
        }
      } else if (response.length >= expectedBytes) {
        clearTimeout(timer)
        resolve(response.subarray(0, expectedBytes))
      }
    })
    socket.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    socket.once('close', () => {
      clearTimeout(timer)
      // 对端关闭时若已收到足够数据，data 分支通常已 resolve；这里兜底。
      if (response.length) resolve(response)
    })
  })
}

/**
 * 向一台台架设备发送一条命令并返回归一化回包。
 * endpoint: { host, port }；device: site.json 中的设备表项（决定 wire）。
 * command: { operation:'read'|'write'|'observe'|'restart', id, tick?, values? }
 */
export async function sendDeviceCommand(endpoint, device, command, options = {}) {
  const host = endpoint.host ?? '127.0.0.1'
  const port = Number(endpoint.port)
  if (!Number.isInteger(port) || port <= 0) throw new Error('设备端点缺少有效端口')
  const socket = await connectSocket(host, port, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    if (device.wire === 'legacy') {
      const request = encodeLegacyRequest({
        operation: command.operation,
        id: command.id ?? 0,
        tick: command.tick ?? 0,
        values: command.values ?? [0, 0, 0, 0],
      })
      socket.write(request)
      const raw = await collectBytes(socket, FRAME_SIZE, options)
      const reply = decodeLegacyFrame(raw)
      if (!reply) throw new Error('旧款设备回包校验失败')
      return {
        wire: 'legacy',
        ok: reply.ok,
        rejected: reply.rejected,
        id: reply.id,
        device: device.id,
        boot: reply.boot,
        sequence: reply.sequence,
        tick: reply.tick,
        values: reply.values,
        raw: raw.toString('hex'),
      }
    }
    const payload = { id: command.id ?? 0, operation: command.operation }
    if (command.operation === 'write' || command.operation === 'observe') {
      payload.tick = Number.isInteger(command.tick) ? command.tick : 0
      payload.values = command.values ?? [0, 0, 0, 0]
    }
    socket.write(JSON.stringify(payload) + '\n')
    const raw = await collectBytes(socket, 0, { newlineCount: 1, ...options })
    const line = raw.toString('utf8').split('\n').find(line => line.trim().length > 0)
    const reply = JSON.parse(line)
    return { wire: 'modern', ...reply }
  } finally {
    socket.destroy()
  }
}

let nextCommandId = 1000

/** 便捷读取当前台架寄存器。 */
export function readDevice(endpoint, device, options) {
  nextCommandId = (nextCommandId + 1) & 0xffff
  return sendDeviceCommand(endpoint, device, { operation: 'read', id: nextCommandId }, options)
}

/** 轮询全部设备；单个设备失败不影响其它设备，返回每台的结果或错误。 */
export async function pollDevices(endpoints, devices, options = {}) {
  const results = {}
  await Promise.all(devices.map(async device => {
    const endpoint = endpoints[device.id]
    if (!endpoint) {
      results[device.id] = { ok: false, error: '未配置设备端点' }
      return
    }
    try {
      results[device.id] = await readDevice(endpoint, device, options)
    } catch (error) {
      results[device.id] = { ok: false, error: error.message }
    }
  }))
  return results
}

export { once }
