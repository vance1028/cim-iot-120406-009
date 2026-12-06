// 零依赖 HTTP 受理服务：JSON API + 值班员看板静态页。
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { renderTextReport } from './report.mjs'
import { DeliveryEvidenceError } from './service.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PUBLIC_INDEX = resolve(HERE, 'public/index.html')
const MAX_BODY = 1024 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function nowFromQuery(url, service) {
  const raw = url.searchParams.get('now')
  return raw != null && raw !== '' ? Number(raw) : service.now()
}

export function createHttpServer(service, options = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://laundry.local')
    const pathname = url.pathname
    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await readFile(PUBLIC_INDEX, 'utf8')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      if (!pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: '未找到路径', path: pathname })
        return
      }

      const segments = pathname.split('/').filter(Boolean) // ['api', ...]
      const resource = segments[1]
      const sub = segments[2]
      const param = segments[3]
      const now = nowFromQuery(url, service)

      // ---------- 基础 ----------
      if (req.method === 'GET' && resource === 'health') {
        sendJson(res, 200, { ok: true, now: service.now(), profileId: service.profileId, profiles: service.listProfiles().map(p => p.id) })
        return
      }

      if (req.method === 'POST' && resource === 'clock') {
        const body = await readBody(req)
        const value = service.setClock(body.now)
        await service.ledger.append('clock', { now: value }, { at: value })
        sendJson(res, 200, { ok: true, now: value })
        return
      }

      if (req.method === 'GET' && resource === 'state') {
        sendJson(res, 200, { ok: true, now, profileId: service.profileId, board: service.getBoard(now), endpoints: service.endpoints })
        return
      }

      if (req.method === 'GET' && (resource === 'board' || resource === 'analysis')) {
        sendJson(res, 200, { ok: true, now, board: service.getBoard(now) })
        return
      }

      if (req.method === 'GET' && resource === 'report') {
        const board = service.getBoard(now)
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(renderTextReport(board, { profilePath: service.profileId }))
        return
      }

      if (req.method === 'GET' && resource === 'availability') {
        const board = service.getBoard(now)
        sendJson(res, 200, {
          ok: true, now,
          nextBucket: board.nextBucket,
          slots: Object.fromEntries(Object.entries(board.slots).map(([id, slot]) => [id, {
            state: slot.state, nextBucketAt: slot.nextBucketAt, reasons: slot.reasons,
          }])),
          batches: board.batches.map(({ batch, earliestFeasible, options }) => ({
            id: batch.id, at: batch.at, rinseOnly: batch.rinseOnly,
            earliestFeasible, options: options.map(o => ({ slot: o.slot, at: o.at, recordedFeasible: o.recordedFeasible, recommendationAt: o.recommendationAt, requiresBackflush: o.requiresBackflush, holdMargin: o.holdMargin, findings: o.findings })),
          })),
        })
        return
      }

      // ---------- 设备 ----------
      if (req.method === 'GET' && resource === 'devices') {
        const board = service.getBoard(now)
        sendJson(res, 200, {
          ok: true,
          endpoints: service.endpoints,
          devices: service.profile.devices.map(device => ({
            ...device,
            endpoint: service.endpoints[device.id] ?? null,
            board: board.slots[device.id] ?? (board.water && Object.values(board.water).find(w => w.sensor?.device === device.id) ? {
              channel: device.channel, sensor: Object.values(board.water).map(w => w.storedInTank).find(Boolean),
            } : null),
          })),
        })
        return
      }

      if (req.method === 'POST' && resource === 'devices' && sub === 'poll') {
        const body = await readBody(req).catch(() => ({}))
        const result = await service.pollDevices(body.ids ?? null)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (req.method === 'POST' && resource === 'devices' && sub && param === 'command') {
        const body = await readBody(req)
        const result = await service.commandDevice(sub, body)
        sendJson(res, result.reply.ok === false ? 422 : 200, { ok: result.reply.ok !== false, ...result })
        return
      }

      // ---------- 来件 / 观测 ----------
      if (req.method === 'POST' && (resource === 'batches' || resource === 'intake')) {
        const body = await readBody(req)
        const result = await service.intakeBatch(body)
        sendJson(res, 201, { ok: true, ...result })
        return
      }

      if (req.method === 'POST' && resource === 'observations') {
        const body = await readBody(req)
        const rows = Array.isArray(body.observations) ? body.observations : [body]
        const events = await service.ingestObservations(rows, { source: body.source ?? 'field' })
        sendJson(res, 201, { ok: true, count: events.length, events })
        return
      }

      // ---------- 三类确认 / 交付 / 凭证 ----------
      if (req.method === 'POST' && resource === 'cycles' && sub === 'start') {
        const body = await readBody(req)
        const result = await service.issueStart(body)
        sendJson(res, 201, { ok: true, ...result })
        return
      }

      if (req.method === 'POST' && resource === 'drains' && sub === 'confirm') {
        const body = await readBody(req)
        const result = await service.confirmDrain(body)
        sendJson(res, 201, { ok: true, ...result })
        return
      }

      if (req.method === 'POST' && resource === 'deliveries') {
        const body = await readBody(req)
        try {
          const result = await service.deliver(body)
          sendJson(res, 201, { ok: true, ...result })
        } catch (error) {
          if (error instanceof DeliveryEvidenceError) {
            sendJson(res, 409, { ok: false, code: error.code, assessment: error.assessment })
          } else throw error
        }
        return
      }

      if (req.method === 'GET' && resource === 'certificates' && !sub) {
        const batchId = url.searchParams.get('batchId') ?? undefined
        sendJson(res, 200, { ok: true, certificates: service.certificates(batchId) })
        return
      }

      if (req.method === 'GET' && resource === 'certificates' && sub) {
        const certificate = service.ledger.get(sub) ?? service.certificates().find(cert => cert.certificateId === sub)
        if (!certificate) return sendJson(res, 404, { ok: false, error: '凭证不存在' })
        return sendJson(res, 200, { ok: true, certificate })
      }

      if (req.method === 'GET' && resource === 'ledger') {
        const kind = url.searchParams.get('kind') ?? undefined
        const batchId = url.searchParams.get('batchId') ?? undefined
        const device = url.searchParams.get('device') ?? undefined
        sendJson(res, 200, { ok: true, events: service.ledger.query({ kind, batchId, device }) })
        return
      }

      // ---------- 处置 ----------
      if (req.method === 'POST' && resource === 'actions' && sub === 'analyze') {
        const body = await readBody(req)
        if (!body.action) return sendJson(res, 400, { ok: false, error: '需要 {action:{...}}' })
        const analysis = service.analyzeAction(body.action, body.now ?? now)
        sendJson(res, 200, { ok: true, analysis })
        return
      }

      if (req.method === 'POST' && resource === 'actions' && sub === 'apply') {
        const body = await readBody(req)
        if (!body.action) return sendJson(res, 400, { ok: false, error: '需要 {action:{...}}' })
        const result = await service.applyAction(body.action, { cascade: body.cascade ?? [], actor: body.actor })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      // ---------- 配置 ----------
      if (req.method === 'GET' && resource === 'profiles') {
        sendJson(res, 200, { ok: true, current: service.profileId, profiles: service.listProfiles() })
        return
      }

      if (req.method === 'POST' && resource === 'profiles' && sub === 'load') {
        const body = await readBody(req)
        const result = await service.loadProfile(body)
        sendJson(res, 200, { ok: true, ...result, board: service.getBoard() })
        return
      }

      sendJson(res, 404, { ok: false, error: '未知 API 路径', path: pathname })
    } catch (error) {
      const status = error?.code === 'DEVICE_READONLY' ? 403
        : error?.code === 'ECONNREFUSED' || error?.code === 'ETIMEDOUT' || /超时|ECONNREFUSED|没有返回完整记录/.test(error.message) ? 502
          : /JSON|请求体/.test(error.message) ? 400
            : /未知|缺少|需要|无效|没有|不能|端点|有效/.test(error.message) ? 400 : 500
      if (!res.headersSent) sendJson(res, status, { ok: false, error: error.message, code: error.code ?? null })
      else res.destroy()
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolve(server))
  })
}
