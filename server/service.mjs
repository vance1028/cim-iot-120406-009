// 合成设备受理服务：台账 + 领域引擎 + 台架 TCP 客户端 + 多套排水槽配置。
// 不直接依赖 HTTP，便于测试与复用；HTTP 层在 server/http.mjs。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { Ledger } from './ledger.mjs'
import {
  normalizeProfile, computeBoard, analyzeAction, assessDelivery,
} from './domain.mjs'
import { sendDeviceCommand, pollDevices } from './device-client.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..')
export const DEFAULT_SITE = resolve(REPO_ROOT, 'data/site.json')
export const DEFAULT_SHIFT = resolve(REPO_ROOT, 'data/shift.json')

export const DEFAULT_ENDPOINTS = {
  west: { host: '127.0.0.1', port: 7320 },
  east: { host: '127.0.0.1', port: 7321 },
  sump: { host: '127.0.0.1', port: 7322 },
  spare: { host: '127.0.0.1', port: 7323 },
}

export class DeliveryEvidenceError extends Error {
  constructor(assessment) {
    super('交付证据不足')
    this.assessment = assessment
    this.code = 'DELIVERY_EVIDENCE_INSUFFICIENT'
  }
}

export class LaundryService {
  constructor({ profile, shift = null, ledger, endpoints = DEFAULT_ENDPOINTS, now = null, profileId = 'site' } = {}) {
    if (!profile) throw new Error('缺少场地配置 profile')
    this.profiles = new Map()
    this.profileId = profileId
    this.profile = normalizeProfile(profile)
    this.profiles.set(profileId, this.profile)
    this.shift = shift
    this.ledger = ledger ?? new Ledger()
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...endpoints }
    // 逻辑钟：默认取交班资料最后登记秒，保证场景可确定性复盘；
    // 值班员可推进时钟或在单次查询用 now 覆盖。
    const horizon = shift
      ? Math.max(
        ...shift.observations.flatMap(row => [row.referenceAt ?? 0, row.receivedAt ?? 0]),
        0,
      )
      : 0
    this._clockNow = now ?? horizon
    this._commandId = 2000
  }

  now() {
    return this._clockNow
  }

  setClock(now) {
    this._clockNow = Number(now)
    return this._clockNow
  }

  /** 从文件构造服务并播种交班资料。 */
  static async create(options = {}) {
    const profilePath = options.profilePath ?? DEFAULT_SITE
    const shiftPath = options.shiftPath ?? DEFAULT_SHIFT
    const profileRaw = JSON.parse(await readFile(profilePath, 'utf8'))
    const shift = options.seedShift === false
      ? null
      : JSON.parse(await readFile(shiftPath, 'utf8'))
    const ledger = options.ledger ?? await Ledger.open({ file: options.ledgerFile ?? null })
    const service = new LaundryService({
      profile: profileRaw,
      shift,
      ledger,
      endpoints: options.endpoints,
      now: options.now,
      profileId: options.profileId ?? 'site',
    })
    if (shift && ledger.list('batch').length === 0 && ledger.list('observation').length === 0) {
      await service.seedShift(shift)
    }
    return service
  }

  /** 把交班原始观测与来件写入台账（历史证据，seed 标记）。 */
  async seedShift(shift = this.shift) {
    if (!shift) return
    for (const observation of shift.observations) {
      await this.ledger.append('observation', { ...observation, source: 'shift' }, { at: observation.referenceAt, seed: true })
    }
    for (const request of shift.requests) {
      await this.ledger.append('batch', { ...request, source: 'shift-intake' }, { at: request.at, seed: true })
      if (request.slot && request.actualStart != null) {
        const reservationId = `res-${request.id}-${request.slot}`
        await this.ledger.append('reservation', {
          reservationId, batchId: request.id, slot: request.slot, at: request.actualStart,
          status: 'confirmed', kind: 'actual', source: 'shift',
        }, { at: request.actualStart, seed: true })
        await this.ledger.append('start', {
          startId: `start-${request.id}`, batchId: request.id, slot: request.slot,
          at: request.actualStart, origin: 'actualStart',
          note: '交班资料记载的实际开始确认；机器“准备好”不代表未开洗，此确认计入各段出水',
        }, { at: request.actualStart, seed: true })
      }
      const slots = request.slots ?? (request.slot ? [request.slot] : [])
      const starts = request.start ?? (request.actualStart != null ? [request.actualStart] : [])
      for (let index = 0; index < slots.length; index++) {
        const slot = slots[index]
        if (request.slot && request.actualStart != null) continue
        const at = Number(starts[index] ?? request.at)
        const reservationId = `res-${request.id}-${slot}`
        await this.ledger.append('reservation', {
          reservationId, batchId: request.id, slot, at,
          status: 'booked', kind: index === 0 ? 'primary' : 'alternative', source: 'shift-request',
        }, { at, seed: true })
      }
    }
  }

  /** 从台账构造调度视图所需的 book。 */
  buildBook() {
    const batches = this.ledger.list('batch').map(event => ({ ...event }))
    const batchById = new Map(batches.map(batch => [batch.id, batch]))
    const reservationMap = new Map()
    for (const event of this.ledger.list('reservation')) {
      reservationMap.set(event.reservationId, { ...event })
    }
    const reservations = [...reservationMap.values()]
    const starts = this.ledger.list('start').map(event => ({ ...event }))
    return { batches, batchById, reservations, starts }
  }

  /** 计算当前（或指定 now）的完整看板。 */
  getBoard(now = this.now()) {
    const observations = this.ledger.list('observation').map(event => {
      const { seq, recordedAt, actor, ...row } = event
      return row
    })
    const book = this.buildBook()
    return computeBoard({ profile: this.profile, observations, book, now: Number(now) })
  }

  // ---------- 现场录入 ----------

  /** 录入新批衣物；可同时给出候选机位与期望开始时间（形成预约）。 */
  async intakeBatch(input, actor = 'duty-officer') {
    if (!input?.id) throw new Error('新批衣物需要 id')
    if (this.ledger.list('batch').some(batch => batch.id === input.id)) {
      throw new Error(`批次 ${input.id} 已存在`)
    }
    const at = Number(input.at ?? this.now())
    const batch = {
      ...input,
      at,
      source: input.source ?? 'field-intake',
      rinseOnly: Boolean(input.rinseOnly),
    }
    const batchEvent = await this.ledger.append('batch', batch, { at, actor })
    const reservations = []
    const slots = input.slots ?? (input.slot ? [input.slot] : [])
    const starts = input.start ?? (input.startAt != null ? [input.startAt] : [])
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]
      if (!this.profile.deviceById.has(slot)) throw new Error(`未知机位/设备 ${slot}`)
      const reservationAt = Number(starts[index] ?? input.startAt ?? at)
      const reservationId = input.reservationId ?? `res-${input.id}-${slot}`
      const event = await this.ledger.append('reservation', {
        reservationId, batchId: input.id, slot, at: reservationAt,
        status: 'booked', kind: index === 0 ? 'primary' : 'alternative', source: 'field-intake',
      }, { at: reservationAt, actor })
      reservations.push(event)
    }
    return { batch: batchEvent, reservations, board: this.getBoard() }
  }

  /** 录入现场观测（不经过 TCP；台架注入用 commandDevice 的 observe）。 */
  async ingestObservations(rows, { source = 'field', actor = 'duty-officer' } = {}) {
    const events = []
    for (const row of rows) {
      const event = await this.ledger.append('observation', { ...row, source }, { at: row.referenceAt ?? this.now(), actor })
      events.push(event)
    }
    return events
  }

  // ---------- 真实台架指令 ----------

  nextCommandId() {
    this._commandId = (this._commandId + 1) & 0xffff
    return this._commandId
  }

  /**
   * 把真实指令通过 TCP 交给合成机器（旧款二进制帧/新款 JSON 行），
   * 并把回包寄存器作为一条 live 观测入账，驱动看板更新。
   */
  async commandDevice(deviceId, command, { record = true, actor = 'duty-officer' } = {}) {
    const device = this.profile.deviceById.get(deviceId)
    if (!device) throw new Error(`设备表中没有 ${deviceId}`)
    const endpoint = this.endpoints[deviceId]
    if (!endpoint) throw new Error(`设备 ${deviceId} 未配置端点`)
    if ((command.operation === 'write') && !device.writable) {
      const error = new Error(`设备 ${deviceId} 为只读台架，不能写入`)
      error.code = 'DEVICE_READONLY'
      throw error
    }
    const payload = {
      id: Number.isInteger(command.id) ? command.id : this.nextCommandId(),
      operation: command.operation,
      tick: command.tick ?? 0,
      values: command.values ?? [0, 0, 0, 0],
    }
    const reply = await sendDeviceCommand(endpoint, device, payload)
    let observation = null
    if (record) {
      const at = command.at ?? this.now()
      observation = await this.ledger.append('observation', {
        device: deviceId,
        sequence: reply.sequence ?? 0,
        boot: reply.boot ?? 1,
        tick: reply.tick ?? payload.tick,
        channel: device.channel,
        values: reply.values,
        referenceAt: at,
        receivedAt: at,
        source: `live-${payload.operation}`,
        commandOperation: payload.operation,
        commandOk: Boolean(reply.ok),
      }, { at, actor })
    }
    return { reply, observation }
  }

  /** 轮询全部（或指定）设备当前寄存器并入账。 */
  async pollDevices(ids = null) {
    const devices = (this.profile.devices ?? []).filter(device => !ids || ids.includes(device.id))
    const results = await pollDevices(this.endpoints, devices)
    const observations = []
    for (const [deviceId, result] of Object.entries(results)) {
      if (!result.ok || result.error) continue
      const device = this.profile.deviceById.get(deviceId)
      const at = this.now()
      observations.push(await this.ledger.append('observation', {
        device: deviceId, sequence: result.sequence ?? 0, boot: result.boot ?? 1,
        tick: result.tick ?? 0, channel: device.channel, values: result.values,
        referenceAt: at, receivedAt: at, source: 'live-poll',
      }, { at }))
    }
    return { results, observations }
  }

  // ---------- 洗程开始 / 放水确认 / 交付 ----------

  /** 发出洗程开始确认：权威承诺，立即计入各段出水与机位占用。 */
  async issueStart({ batchId, slot, at = null, origin = 'officer-confirmation', dispatch = false, tick = null, values = null, actor = 'duty-officer' }) {
    const batch = this.ledger.list('batch').find(item => item.id === batchId)
    if (!batch) throw new Error(`未知批次 ${batchId}`)
    if (!this.profile.deviceById.has(slot)) throw new Error(`未知机位 ${slot}`)
    const startAt = Number(at ?? this.now())
    const startId = `start-${batchId}-${slot}-${startAt}`
    const startEvent = await this.ledger.append('start', {
      startId, batchId, slot, at: startAt, origin,
      note: '开始确认已发出：该洗程各段出水必须计入，不能只按队列长度分机位',
    }, { at: startAt, actor })
    await this.ledger.append('reservation', {
      reservationId: `res-${batchId}-${slot}`, batchId, slot, at: startAt,
      status: 'confirmed', kind: 'start-confirmation',
    }, { at: startAt, actor })
    let deviceReply = null
    if (dispatch) {
      const device = this.profile.deviceById.get(slot)
      const defaultValues = device.channel === 'drain'
        ? [1, 1, this.profile.scheduleModel.shortWashDrainLiters ?? 9, 0]
        : [1, 0, 1, 0]
      const result = await this.commandDevice(slot, {
        operation: 'write',
        tick: tick ?? ((device.clockOffset ?? 0) + startAt) & 0xffff,
        values: values ?? defaultValues,
        at: startAt,
      }, { actor })
      deviceReply = result.reply
    }
    return { start: startEvent, deviceReply, board: this.getBoard(startAt) }
  }

  /**
   * 放水确认：登记单次排水事实；edge=0 可闭合此前 start-only 的排水号。
   * dispatch=true 时同时把观测注入对应合成机器台架。
   */
  async confirmDrain({ device: deviceId, drainNo, stage = 2, edge = 0, liters, at = null, dispatch = false, tick = null, actor = 'duty-officer' }) {
    const device = this.profile.deviceById.get(deviceId)
    if (!device) throw new Error(`未知设备 ${deviceId}`)
    const atTime = Number(at ?? this.now())
    const volume = Number(liters)
    if (!Number.isFinite(volume) || volume <= 0) throw new Error('放水确认需要有效升数')
    const drainEvent = await this.ledger.append('drain', {
      drainId: `drain-confirm-${deviceId}-${drainNo}-${atTime}`,
      device: deviceId, drainNo: Number(drainNo), stageCode: stage,
      stage: ['idle', 'wash', 'rinse', 'spin'][stage] ?? 'unknown',
      edge, liters: volume, at: atTime, confirmedBy: actor,
    }, { at: atTime, actor })
    const observation = await this.ledger.append('observation', {
      device: deviceId, sequence: null, boot: 1, tick: tick ?? 0,
      channel: device.channel, values: [stage, edge, volume, Number(drainNo)],
      referenceAt: atTime, receivedAt: atTime, source: 'drain-confirmation',
    }, { at: atTime, actor })
    let deviceReply = null
    if (dispatch) {
      const result = await this.commandDevice(deviceId, {
        operation: 'observe', tick: tick ?? 0,
        values: [stage, edge, volume, Number(drainNo)], at: atTime,
      }, { record: false, actor })
      deviceReply = result.reply
    }
    return { drain: drainEvent, observation, deviceReply, board: this.getBoard(atTime) }
  }

  /** 评估某批次当前交付资格（不写账）。 */
  deliveryAssessment(batchId, scope = 'full', now = this.now()) {
    const batch = this.ledger.list('batch').find(item => item.id === batchId)
    if (!batch) throw new Error(`未知批次 ${batchId}`)
    const board = this.getBoard(now)
    return assessDelivery({ batch, board, scope })
  }

  /** 交付衣物并出具完成凭证；证据不足默认拒绝（force 仅用于值班员核验担责）。 */
  async deliver({ batchId, scope = 'full', items = [], force = false, at = null, actor = 'duty-officer', note = null }) {
    const atTime = Number(at ?? this.now())
    const assessment = this.deliveryAssessment(batchId, scope, atTime)
    if (!assessment.deliverable && !force) throw new DeliveryEvidenceError(assessment)
    const batch = this.ledger.list('batch').find(item => item.id === batchId)
    const deliveryId = `DEL-${batchId}-${atTime}-${this.ledger.list('delivery').length + 1}`
    const delivery = await this.ledger.append('delivery', {
      deliveryId, batchId, scope, items, assessment, forced: Boolean(force), note,
    }, { at: atTime, actor })
    const certificateId = `CERT-${batchId}-${String(this.ledger.list('certificate').length + 1).padStart(3, '0')}`
    const certificate = await this.ledger.append('certificate', {
      certificateId, batchId, deliveryId, scope, issuedAt: atTime,
      checks: assessment.evidenceSatisfied,
      statement: scope === 'partial'
        ? '部分已完成衣物证据充分，先行交付；未服务住户可按可接受时限办理下一程'
        : '洗程开始、各段放水与机位清空证据齐备，准予交付',
      issuer: actor,
    }, { at: atTime, actor })
    return { delivery, certificate, assessment }
  }

  // ---------- 处置与改期影响 ----------

  analyzeAction(action, now = this.now()) {
    const board = this.getBoard(now)
    const book = this.buildBook()
    return analyzeAction(action, { profile: this.profile, board, book, now })
  }

  /** 应用处置：落 action，并把实际发生的预约变动写成 reservation 更新 + reschedule。 */
  async applyAction(action, { actor = 'duty-officer', cascade = [], at = null } = {}) {
    const atTime = Number(at ?? action.at ?? this.now())
    const analysis = this.analyzeAction(action, atTime)
    const actionEvent = await this.ledger.append('action', {
      action: { ...action, at: atTime },
      impact: {
        affected: analysis.affected,
        proposed: analysis.proposed,
        tradeoff: analysis.tradeoff ?? null,
      },
      cascading: analysis.cascading ?? [],
    }, { at: atTime, actor })

    const rescheduleEvents = []
    if (action.type === 'delay') {
      for (const item of analysis.affected) {
        await this._upsertReservation({
          reservationId: item.reservationId, batchId: item.batchId, slot: item.slot,
          at: item.toAt, status: 'booked', kind: 'rescheduled-delay', actionId: actionEvent.id,
        }, item.toAt, actor)
        rescheduleEvents.push(await this.ledger.append('reschedule', {
          actionId: actionEvent.id, reservationId: item.reservationId, batchId: item.batchId,
          slot: item.slot, fromAt: item.fromAt, toAt: item.toAt, reason: 'resident-accepted-delay',
        }, { at: atTime, actor }))
      }
    } else if (action.type === 'move') {
      const moveProposal = analysis.proposed.find(p => p.kind === 'move-batch')
      const moveAt = Number(moveProposal?.at ?? action.at ?? this.now())
      const batch = this.ledger.list('batch').find(b => b.id === action.batchId)
      const current = this.buildBook().reservations
        .filter(r => r.batchId === action.batchId && !['cancelled', 'rescheduled'].includes(r.status))
        .sort((a, b) => (a.kind === 'primary' ? -1 : 1))[0]
      if (current && moveProposal) {
        await this._upsertReservation({
          reservationId: current.reservationId, batchId: action.batchId, slot: action.toSlot,
          at: moveAt, status: 'booked', kind: 'moved', actionId: actionEvent.id,
        }, moveAt, actor)
        rescheduleEvents.push(await this.ledger.append('reschedule', {
          actionId: actionEvent.id, reservationId: current.reservationId, batchId: action.batchId,
          slot: action.toSlot, fromSlot: current.slot, fromAt: current.at,
          toSlot: action.toSlot, toAt: moveAt, reason: 'move-to-independent-or-target-slot',
        }, { at: atTime, actor }))
      }
      // 值班员可携带 cascade 明确改期被挤预约（例如被牺牲回冲机会的续洗家庭）
      for (const item of cascade) {
        await this._upsertReservation({
          reservationId: item.reservationId, batchId: item.batchId, slot: item.slot,
          at: Number(item.at), status: 'booked', kind: 'rescheduled-cascade', actionId: actionEvent.id,
        }, Number(item.at), actor)
        rescheduleEvents.push(await this.ledger.append('reschedule', {
          actionId: actionEvent.id, reservationId: item.reservationId, batchId: item.batchId,
          slot: item.slot, toSlot: item.slot, toAt: Number(item.at),
          reason: item.reason ?? 'cascade-from-move',
        }, { at: atTime, actor }))
      }
    } else if (action.type === 'shortwash') {
      const shortProposal = analysis.proposed.find(p => p.kind === 'shortwash')
      const returnProposal = analysis.proposed.find(p => p.kind === 'return-rinse')
      for (const item of analysis.affected) {
        await this._upsertReservation({
          reservationId: item.reservationId, batchId: item.batchId, slot: item.slot,
          at: item.fromAt, status: 'rescheduled', kind: 'superseded-by-shortwash', actionId: actionEvent.id,
        }, item.fromAt ?? atTime, actor)
        rescheduleEvents.push(await this.ledger.append('reschedule', {
          actionId: actionEvent.id, reservationId: item.reservationId, batchId: item.batchId,
          slot: item.slot, reason: 'shortwash-first-then-return',
        }, { at: atTime, actor }))
      }
      if (shortProposal) {
        await this.ledger.append('start', {
          startId: `start-short-${action.batchId}-${shortProposal.slot}-${atTime}`,
          batchId: action.batchId, slot: shortProposal.slot, at: shortProposal.at ?? atTime,
          origin: 'disposition-shortwash', program: 'shortwash',
        }, { at: shortProposal.at ?? atTime, actor })
      }
      if (returnProposal) {
        await this.ledger.append('reservation', {
          reservationId: `res-${action.batchId}-${returnProposal.slot}-return`,
          batchId: action.batchId, slot: returnProposal.slot, at: returnProposal.at,
          status: 'booked', kind: 'return-rinse', actionId: actionEvent.id,
          requiresBackflush: returnProposal.requiresBackflush,
        }, { at: returnProposal.at, actor })
        rescheduleEvents.push(await this.ledger.append('reschedule', {
          actionId: actionEvent.id, reservationId: `res-${action.batchId}-${returnProposal.slot}-return`,
          batchId: action.batchId, slot: returnProposal.slot, toAt: returnProposal.at,
          reason: 'shortwash-return-rinse', requiresBackflush: returnProposal.requiresBackflush,
        }, { at: returnProposal.at, actor }))
      }
    }
    return { action: actionEvent, analysis, reschedules: rescheduleEvents, board: this.getBoard(atTime) }
  }

  async _upsertReservation(record, at, actor) {
    return this.ledger.append('reservation', record, { at, actor })
  }

  // ---------- 排水槽配置 ----------

  async loadProfile({ id, config = null, path = null, actor = 'duty-officer' } = {}) {
    let raw = config
    let sourcePath = null
    if (path) {
      sourcePath = resolve(REPO_ROOT, path)
      raw = JSON.parse(await readFile(sourcePath, 'utf8'))
    }
    if (!raw) throw new Error('loadProfile 需要 config 或 path')
    const profileId = id ?? raw.id ?? `profile-${this.profiles.size + 1}`
    const normalized = normalizeProfile(raw)
    normalized.id = profileId
    this.profiles.set(profileId, normalized)
    this.profileId = profileId
    this.profile = normalized
    const event = await this.ledger.append('profile', {
      profileId, sourcePath,
      summary: {
        buffers: raw.buffers, links: raw.links,
        rinseHoldSeconds: raw.rinseHoldSeconds,
        outflowLitersPer10Seconds: raw.outflowLitersPer10Seconds,
        isolatedSpareReturn: raw.isolatedSpareReturn,
      },
    }, { at: this.now(), actor })
    return { profileId, profile: summarizeProfile(normalized), event }
  }

  listProfiles() {
    return [...this.profiles.values()].map(profile => summarizeProfile(profile))
  }

  /** 完成凭证查询。 */
  certificates(batchId = null) {
    return this.ledger.list('certificate').filter(cert => !batchId || cert.batchId === batchId)
  }
}

export function summarizeProfile(profile) {
  return {
    id: profile.id ?? 'site',
    buffers: Object.fromEntries(Object.entries(profile.tanks).map(([id, tank]) => [id, tank.capacity])),
    tanks: Object.values(profile.tanks).map(tank => ({
      id: tank.id, capacity: tank.capacity, machines: tank.machines,
      riserId: tank.riserId, sumpDevice: tank.sumpDevice ?? null,
    })),
    risers: Object.fromEntries(Object.entries(profile.risers).map(([id, riser]) => [id, {
      outflowLitersPer10Seconds: riser.outflowLitersPer10Seconds,
      backflowMaxLiters: riser.backflowMaxLiters,
    }])),
    links: profile.links,
    rinseHoldSeconds: profile.rinseHoldSeconds,
    preRinseWater: profile.preRinseWater,
    isolatedSpareReturn: profile.isolatedSpareReturn,
  }
}

/** 在进程内启动四份合成台架（真实 TCP 回环监听），返回端点表与 server 句柄。 */
export async function startInProcessBenches(profile, { portFor = () => 0 } = {}) {
  // 延迟导入，避免纯库使用者加载 net 服务
  const { startDevice } = await import('../bench/device.mjs')
  const servers = []
  const endpoints = {}
  for (const device of profile.devices ?? []) {
    const port = portFor(device.id)
    const server = await startDevice(device, port)
    servers.push(server)
    endpoints[device.id] = { host: '127.0.0.1', port: server.address().port }
  }
  return { servers, endpoints }
}
