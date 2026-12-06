// 洗衣间排水窗口领域引擎（纯函数，不依赖网络/台账）。
// 规则来源：用户任务书 + 协议.md + data/site.json 参数。
// 所有水量/时间在证据不足时以区间 [lo, hi] 表达，绝不把跨重启累计值摊入停机窗口。
//
// 水文分层（与现场拓扑一致）：
//   机器排水脉冲(现代起止/旧机累计纪元) --管路延迟--> 排水槽(液位上下界, 泵/阀)
//   --> 共用/独立立管(每 10 秒流量区间) --> 外界。
// 槽负责削峰（容量上限），立管容量按 10 秒桶/分钟桶预约，同一立管容量不得重复用。

export const STAGE_NAMES = { 0: 'idle', 1: 'wash', 2: 'rinse', 3: 'spin' }
export const STAGE_CODES = { idle: 0, wash: 1, rinse: 2, spin: 3 }

export const DEFAULT_SCHEDULE_MODEL = {
  stageOrder: ['wash', 'rinse', 'spin'],
  // 各段排水脉冲相对洗程开始的名义启动秒数；取值保证同程相邻段脉冲基本不重叠，
  // 并与交班锚点相容（family-east@east@44 的 spin 排水证据在 76s ≈ 44+34-2）。
  drainLeadSeconds: { wash: 4, rinse: 20, spin: 34, backflush: 44, shortwash: 6 },
  drainRateLitersPerSecond: [1.1, 1.6],
  shortWashDrainLiters: 9,
  cycleDurationSeconds: { wash: 26, rinse: 24, spin: 14, rinseOnly: 30, shortwash: 24, full: 64 },
  minuteBucketSeconds: 60,
  capacityBucketSeconds: 10,
}

const round1 = value => Math.round(value * 10) / 10
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value))
const intervalMid = range => (Array.isArray(range) ? (range[0] + range[1]) / 2 : Number(range))

/** 规范化场地配置：补齐槽体/立管拓扑与调度模型默认值。 */
export function normalizeProfile(site) {
  const profile = { ...site }
  profile.scheduleModel = {
    ...DEFAULT_SCHEDULE_MODEL,
    ...(site.scheduleModel ?? {}),
    drainLeadSeconds: { ...DEFAULT_SCHEDULE_MODEL.drainLeadSeconds, ...(site.scheduleModel?.drainLeadSeconds ?? {}) },
    cycleDurationSeconds: { ...DEFAULT_SCHEDULE_MODEL.cycleDurationSeconds, ...(site.scheduleModel?.cycleDurationSeconds ?? {}) },
  }
  const tanks = {}
  for (const [id, capacity] of Object.entries(site.buffers ?? {})) {
    tanks[id] = { id, capacity: Number(capacity), machines: [], links: {} }
  }
  for (const [machineId, link] of Object.entries(site.links ?? {})) {
    const sinkId = link.sink
    if (!tanks[sinkId]) tanks[sinkId] = { id: sinkId, capacity: null, machines: [], links: {} }
    if (!tanks[sinkId].machines.includes(machineId)) tanks[sinkId].machines.push(machineId)
    tanks[sinkId].links[machineId] = link
  }
  const sumpDevice = (site.devices ?? []).find(device => device.channel === 'volume')?.id ?? 'sump'
  const sumpTank = site.sumpTank ?? 'shared'
  if (tanks[sumpTank]) tanks[sumpTank].sumpDevice = sumpDevice
  const risers = {}
  for (const [id, cfg] of Object.entries(site.risers ?? {})) risers[id] = { ...cfg }
  for (const tank of Object.values(tanks)) {
    const riserId = site.tankRisers?.[tank.id] ?? tank.id
    tank.riserId = riserId
    if (!risers[riserId]) {
      risers[riserId] = {
        outflowLitersPer10Seconds: site.outflowLitersPer10Seconds ?? [8, 13],
        backflowMaxLiters: site.backflowMaxLiters ?? 0,
        effectiveDirectionValue: 1,
        backupDirectionValue: 2,
      }
    }
  }
  profile.tanks = tanks
  profile.risers = risers
  profile.deviceById = new Map((site.devices ?? []).map(device => [device.id, device]))
  return profile
}

export function stageName(code) {
  return STAGE_NAMES[code] ?? `stage-${code}`
}

/** 由排水体积与机型泵速区间估计排水脉冲持续秒数区间。 */
export function estimateDrainDuration(liters, model = DEFAULT_SCHEDULE_MODEL) {
  const [rateLo, rateHi] = model.drainRateLitersPerSecond
  const v = intervalMid(liters)
  return [round1(v / rateHi), round1(v / rateLo)]
}

/**
 * 把原始观测分组为可对账的证据：
 * - 新款 drain 按 (设备, 排水号) 配对起止；
 * - 旧款 stage 按 (设备, 重启号) 分累计量纪元，跨 boot 绝不连算；
 * - sump volume 保留液位上下界/泵位/阀向序列；
 * - 同 (device,boot,sequence) 的 relay 重放（同报文同值）只登记不重复应用；
 *   新进程计数复用但报文不同时作为新采样保留。
 */
export function groupEvidence(observations) {
  const samples = [...observations].sort((a, b) =>
    (a.referenceAt ?? 0) - (b.referenceAt ?? 0) ||
    (a.receivedAt ?? 0) - (b.receivedAt ?? 0))
  const drains = new Map()
  const epochs = new Map()
  const levels = []
  const replays = []
  const appliedKeys = new Set()
  const keySignatures = new Map()

  for (const row of samples) {
    const key = `${row.device}/${row.boot}/${row.sequence}`
    const signature = JSON.stringify([row.tick, row.values])
    const priorSignature = keySignatures.get(key)
    if (appliedKeys.has(key) && (row.relay || priorSignature === signature)) {
      replays.push({ ...row, dedupKey: key })
      continue
    }
    appliedKeys.add(key)
    keySignatures.set(key, signature)

    if (row.channel === 'drain') {
      const [stageCode, edge, liters, drainNo] = row.values
      const dkey = `${row.device}#${drainNo}`
      let drain = drains.get(dkey)
      if (!drain) {
        drain = {
          key: dkey, device: row.device, drainNo,
          stageCode, stage: stageName(stageCode),
          liters: Number(liters), startAt: null, endAt: null,
          startTick: null, endTick: null, relay: false, samples: [],
        }
        drains.set(dkey, drain)
      }
      drain.samples.push(row)
      if (edge === 1) {
        drain.startAt = row.referenceAt
        drain.startTick = row.tick
        drain.stageCode = stageCode
        drain.stage = stageName(stageCode)
        drain.liters = Number(liters)
      } else if (edge === 0) {
        drain.endAt = row.referenceAt
        drain.endTick = row.tick
        drain.liters = Number(liters)
      }
      if (row.relay) drain.relay = true
    } else if (row.channel === 'stage') {
      const [stageCode, cumulative, bootEcho, paused] = row.values
      const ekey = `${row.device}#boot${row.boot}`
      if (!epochs.has(ekey)) epochs.set(ekey, { device: row.device, boot: row.boot, samples: [] })
      epochs.get(ekey).samples.push({
        at: row.referenceAt, receivedAt: row.receivedAt, tick: row.tick,
        stageCode, stage: stageName(stageCode),
        cumulative: Number(cumulative), bootEcho: Number(bootEcho),
        paused: Number(paused), sequence: row.sequence, relay: Boolean(row.relay),
      })
    } else if (row.channel === 'volume') {
      const [low, high, pump, valve] = row.values
      levels.push({
        device: row.device, at: row.referenceAt, receivedAt: row.receivedAt, tick: row.tick,
        low: Number(low), high: Number(high), pump: Number(pump), valve: Number(valve),
        relay: Boolean(row.relay),
      })
    }
  }

  const legacy = []
  for (const epoch of epochs.values()) {
    const ordered = [...epoch.samples].sort((a, b) => a.at - b.at)
    const increments = []
    for (let i = 1; i < ordered.length; i++) {
      const previous = ordered[i - 1]
      const current = ordered[i]
      const delta = current.cumulative - previous.cumulative
      if (delta >= 0) {
        increments.push({
          fromAt: previous.at, toAt: current.at,
          fromCumulative: previous.cumulative, toCumulative: current.cumulative,
          liters: delta,
        })
      }
    }
    legacy.push({
      device: epoch.device, boot: epoch.boot, samples: ordered, increments,
      firstCumulative: ordered[0]?.cumulative ?? 0,
      lastCumulative: ordered.at(-1)?.cumulative ?? 0,
      lastAt: ordered.at(-1)?.at ?? null,
      paused: ordered.at(-1)?.paused ?? 0,
      stage: ordered.at(-1)?.stage,
      sampleCount: ordered.length,
    })
  }

  return { drains: [...drains.values()], legacy, levels, replays, appliedKeys: [...appliedKeys] }
}

function delayBand(link) {
  return Array.isArray(link?.delay) ? link.delay : [0, 0]
}

/** 把证据转成沿“机位→管路→槽”路径的水量 parcel。 */
export function buildParcels(profile, evidence) {
  const parcels = []
  for (const drain of evidence.drains) {
    const link = profile.links[drain.device]
    if (!link) continue
    const tank = profile.tanks[link.sink]
    const [dLo, dHi] = delayBand(link)
    const duration = estimateDrainDuration(drain.liters, profile.scheduleModel)
    const exitLo = drain.startAt ?? null
    const exitHi = drain.endAt ?? (drain.startAt == null ? null : drain.startAt + duration[1])
    parcels.push({
      id: `parcel-${drain.key}`,
      tankId: link.sink, riserId: tank?.riserId ?? link.sink,
      device: drain.device, source: 'modern-drain', drainNo: drain.drainNo, stage: drain.stage,
      volume: drain.liters, evidence: drain.endAt != null ? 'drain-ended' : 'drain-started',
      ended: drain.endAt != null,
      exitLo, exitHi,
      arrLo: exitLo == null ? null : exitLo + dLo,
      arrHi: exitHi == null ? null : exitHi + dHi,
      delay: [dLo, dHi], durationRange: duration,
    })
  }
  for (const epoch of evidence.legacy) {
    const link = profile.links[epoch.device]
    if (!link) continue
    const [dLo, dHi] = delayBand(link)
    const tank = profile.tanks[link.sink]
    const recoveredSingle = epoch.samples.length === 1 && epoch.boot > 1
    const first = epoch.samples[0]
    // 普通纪元：首条累计读数本身是已排出量，其后只加纪元内增量。
    // 重启后单点新纪元只生成一条“恢复纪元”parcel，避免同一累计升数双计。
    if (first && !recoveredSingle) {
      parcels.push({
        id: `parcel-legacy-${epoch.device}-boot${epoch.boot}-first`,
        tankId: link.sink, riserId: tank?.riserId ?? link.sink,
        device: epoch.device, source: 'legacy-cumulative-first', boot: epoch.boot,
        stage: first.stage, volume: epoch.firstCumulative, evidence: 'legacy-meter', ended: true,
        exitLo: null, exitHi: first.at, arrLo: null, arrHi: first.at + dHi, delay: [dLo, dHi],
      })
    }
    for (const increment of epoch.increments) {
      parcels.push({
        id: `parcel-legacy-${epoch.device}-boot${epoch.boot}-${increment.fromAt}-${increment.toAt}`,
        tankId: link.sink, riserId: tank?.riserId ?? link.sink,
        device: epoch.device, source: 'legacy-cumulative-delta', boot: epoch.boot,
        volume: increment.liters, evidence: 'legacy-meter', ended: true,
        exitLo: increment.fromAt, exitHi: increment.toAt,
        arrLo: increment.fromAt + dLo, arrHi: increment.toAt + dHi, delay: [dLo, dHi],
      })
    }
    if (recoveredSingle) {
      const only = epoch.samples[0]
      const err = profile.deviceById.get(epoch.device)?.clockErrorSeconds ?? 2
      const restartEstimateLo = Math.max(0, only.at - only.tick - err)
      const restartEstimateHi = Math.max(0, only.at - only.tick + err)
      parcels.push({
        id: `parcel-legacy-${epoch.device}-boot${epoch.boot}-recovered`,
        tankId: link.sink, riserId: tank?.riserId ?? link.sink,
        device: epoch.device, source: 'legacy-recovered-epoch', boot: epoch.boot,
        volume: epoch.lastCumulative, evidence: 'legacy-meter-epoch', ended: true,
        exitLo: restartEstimateLo, exitHi: only.at,
        arrLo: restartEstimateLo + dLo, arrHi: only.at + dHi, delay: [dLo, dHi],
        note: '重启后累计计数器属于新运行纪元；不按到达时间摊入断线等待窗口',
      })
    }
  }
  return parcels
}

export function arrivedEnvelope(parcels, t) {
  let lo = 0
  let hi = 0
  const uncertain = []
  for (const parcel of parcels) {
    const v = parcel.volume
    if (parcel.arrHi != null && t >= parcel.arrHi) { lo += v; hi += v }
    else if (parcel.arrLo != null && t < parcel.arrLo) { /* 未到达 */ }
    else { hi += v; uncertain.push(parcel.id) }
  }
  return { lo: round1(lo), hi: round1(hi), uncertain }
}

function intervalDiff(a, b) {
  return [round1(Math.max(0, a[0] - b[1])), round1(Math.max(0, a[1] - b[0]))]
}

/** 每个槽体的三段水量对账。 */
export function reconcileTank(profile, evidence, parcels, tankId, now) {
  const tank = profile.tanks[tankId]
  const riser = profile.risers[tank.riserId] ?? {}
  const tankParcels = parcels.filter(p => p.tankId === tankId)
  const sensor = evidence.levels
    .filter(row => row.device === tank.sumpDevice)
    .filter(row => row.at <= now)
    .sort((a, b) => a.at - b.at)
    .at(-1) ?? null

  const metered = tankParcels
    .filter(p => p.evidence.startsWith('legacy') || p.evidence === 'drain-ended')
    .reduce((sum, p) => sum + p.volume, 0)
  const activeReported = tankParcels
    .filter(p => p.evidence === 'drain-started')
    .reduce((sum, p) => sum + p.volume, 0)

  const arrivalNow = arrivedEnvelope(tankParcels, now)
  const inTransit = tankParcels.filter(p => {
    if (p.arrHi == null) return true
    return now < p.arrHi && (p.arrLo == null || now >= p.arrLo)
  })
  const inTransitVolume = {
    liters: [
      round1(inTransit.filter(p => p.arrLo != null && now >= p.arrLo).reduce((s, p) => s + p.volume, 0)),
      round1(inTransit.reduce((s, p) => s + p.volume, 0)),
    ],
    parcelIds: inTransit.map(p => p.id),
  }

  let stored = null
  let riserDischarged = null
  if (sensor) {
    const arrivalAtSensor = arrivedEnvelope(tankParcels, sensor.at)
    const deltaArrival = intervalDiff([arrivalNow.lo, arrivalNow.hi], [arrivalAtSensor.lo, arrivalAtSensor.hi])
    const dt = Math.max(0, now - sensor.at)
    const [qLo, qHi] = riser.outflowLitersPer10Seconds ?? profile.outflowLitersPer10Seconds ?? [8, 13]
    const qRateHi = qHi / 10
    const effectiveDir = riser.effectiveDirectionValue ?? 1
    const backupDir = riser.backupDirectionValue ?? 2
    const valveEffective = sensor.valve === effectiveDir
    const backflowPossible = sensor.valve === backupDir
    const backflowMax = riser.backflowMaxLiters ?? profile.backflowMaxLiters ?? 0
    const outCapHi = valveEffective ? round1(qRateHi * dt) : 0
    const backflowBand = backflowPossible ? [0, backflowMax] : [0, 0]
    const cap = tank.capacity ?? profile.spillLimitLiters ?? null
    const storedLo = Math.max(0, sensor.low + deltaArrival[0] + backflowBand[0] - outCapHi)
    const storedHi = Math.min(cap ?? Infinity, sensor.high + deltaArrival[1] + backflowBand[1])
    stored = {
      at: sensor.at, low: sensor.low, high: sensor.high,
      pump: sensor.pump, valve: sensor.valve,
      valveEffective, backflowPossible,
      envelopeNow: [round1(storedLo), round1(storedHi)],
      deltaArrival, outflowCapacitySinceSensor: [0, outCapHi],
      basis: 'sump-level-bounds+interval-balance',
    }
    const sensors = evidence.levels.filter(row => row.device === sensor.device).sort((a, b) => a.at - b.at)
    if (sensors.length >= 2) {
      const first = sensors[0]
      const last = sensors.filter(row => row.at <= now).at(-1) ?? first
      const aFirst = arrivedEnvelope(tankParcels, first.at)
      const aLast = arrivedEnvelope(tankParcels, last.at)
      const span = Math.max(1, last.at - first.at)
      const bf = sensors.some(row => row.valve === backupDir) ? (riser.backflowMaxLiters ?? 0) : 0
      const oLo = first.low + aLast.lo - aFirst.hi - last.high
      const oHi = first.high + aLast.hi - aFirst.lo + bf - last.low
      riserDischarged = {
        window: [first.at, last.at],
        liters: [round1(Math.max(0, oLo)), round1(Math.min((qHi / 10) * span, Math.max(0, oHi)))],
        basis: 'level-mass-balance',
      }
    }
  } else {
    stored = { at: null, low: null, high: null, envelopeNow: [0, arrivalNow.hi], basis: 'no-level-sensor-balance-only' }
  }

  const storedBand = stored.envelopeNow ?? [stored.low ?? 0, stored.high ?? 0]
  const aboutLo = round1((storedBand[0] ?? 0) + inTransitVolume.liters[0])
  const aboutHi = round1((storedBand[1] ?? 0) + inTransitVolume.liters[1])

  return {
    tankId, riserId: tank.riserId, capacity: tank.capacity, machines: tank.machines, sensor,
    machineDischarged: {
      metered: round1(metered), activeReported: round1(activeReported), total: round1(metered + activeReported),
      note: '旧机按 boot 纪元内累计增量；跨重启不连算；中继重放不重复计数',
    },
    linkInTransit: inTransitVolume,
    storedInTank: stored,
    riserDischarged,
    aboutToEnterRiser: { liters: [aboutLo, aboutHi], rationale: '槽内水量叠加管路在途；泵运行且阀向有效时具备进入立管条件，阀向备用时叠加回流不确定性' },
    arrivalByNow: arrivalNow, parcels,
  }
}

/** 生成一个洗程在某机位上的各排水段时间/水量窗口。 */
export function programSegments(batch, slotId, startAt, profile, options = {}) {
  const model = profile.scheduleModel
  const lead = model.drainLeadSeconds
  const segments = []
  const pushSegment = seg => {
    const volume = seg.declaredLiters != null ? seg.declaredLiters : (seg.volumeRange ?? seg.volume ?? [0, 0])
    const volumeBand = Array.isArray(volume) ? volume : [volume, volume]
    const duration = seg.durationRange ?? estimateDrainDuration(volumeBand, model)
    const nominalDuration = (duration[0] + duration[1]) / 2
    const start = startAt + (seg.leadSeconds ?? lead.rinse)
    segments.push({
      id: seg.id, stage: seg.stage, label: seg.label ?? stageName(STAGE_CODES[seg.stage] ?? 2),
      slot: slotId, batchId: batch.id, startAt,
      drainWindow: [round1(start), round1(start + nominalDuration)],
      durationRange: duration,
      volumeBand: [round1(volumeBand[0]), round1(volumeBand[1])],
      nominalLiters: round1(intervalMid(volumeBand)),
      special: Boolean(seg.special), requiresBackflush: Boolean(seg.requiresBackflush),
      source: seg.source ?? 'model',
    })
  }

  if (options.shortwashFirst || batch.shortwashFirst) {
    const v = profile.scheduleModel.shortWashDrainLiters ?? 9
    pushSegment({ id: `${batch.id}:${slotId}:shortwash`, stage: 'wash', label: '先行短洗', leadSeconds: lead.shortwash, volume: v, declaredLiters: v, special: true, source: 'disposition-shortwash' })
  }

  const holdAnchor = batch.holdAnchorAt ?? batch.at ?? startAt
  const holdExpired = Boolean(batch.rinseOnly) && (startAt - holdAnchor) > profile.rinseHoldSeconds
  if (batch.rinseOnly) {
    pushSegment({
      id: `${batch.id}:${slotId}:rinse`, stage: 'rinse', label: '续洗漂洗',
      leadSeconds: lead.rinse, volumeRange: profile.cycleDrainWindows.rinse,
      declaredLiters: batch.drainLiters ?? null, source: 'rinse-only',
    })
    if (holdExpired || options.forceBackflush) {
      const v = profile.preRinseWater ?? 9
      pushSegment({
        id: `${batch.id}:${slotId}:backflush`, stage: 'rinse', label: '清水回冲段',
        leadSeconds: lead.backflush ?? (lead.rinse + (model.cycleDurationSeconds.rinse ?? 24)),
        volume: v, declaredLiters: v, special: true, requiresBackflush: true, source: 'rinse-hold-expired',
      })
    }
  } else {
    for (const stage of model.stageOrder) {
      pushSegment({
        id: `${batch.id}:${slotId}:${stage}`, stage, label: stageName(STAGE_CODES[stage]),
        leadSeconds: lead[stage] ?? lead.rinse,
        volumeRange: profile.cycleDrainWindows[stage] ?? [0, 0],
        declaredLiters: stage === 'rinse' ? (batch.drainLiters ?? null) : null,
        source: 'full-cycle',
      })
    }
  }
  // 同程各段排水在物理上顺序发生：若名义窗口（泵速区间中值）出现轻微重叠，
  // 把后段顺延到前段结束之后（保留名义启动锚点，仅在冲突时链化）。
  const ordered = [...segments].sort((a, b) => a.drainWindow[0] - b.drainWindow[0])
  let previousEnd = -Infinity
  for (const seg of ordered) {
    const earliestStart = previousEnd + 1
    if (seg.drainWindow[0] < earliestStart) {
      const shift = round1(earliestStart - seg.drainWindow[0])
      seg.drainWindow = [round1(seg.drainWindow[0] + shift), round1(seg.drainWindow[1] + shift)]
    }
    previousEnd = seg.drainWindow[1]
  }
  return { segments, holdExpired, holdAnchor, holdDeadline: holdAnchor + profile.rinseHoldSeconds, holdMargin: profile.rinseHoldSeconds - (startAt - holdAnchor) }
}

/** 程序在机位上的占用区间（含交接余量）。 */
export function occupancyInterval(batch, slotId, startAt, profile, options = {}) {
  const { segments } = programSegments(batch, slotId, startAt, profile, options)
  const model = profile.scheduleModel
  const kind = batch.rinseOnly ? 'rinseOnly' : (options.shortwashFirst || batch.shortwashFirst ? 'shortwash' : 'full')
  const phaseSeconds = model.cycleDurationSeconds[kind] ?? 64
  const lastDrainEnd = Math.max(...segments.map(s => s.drainWindow[1]), startAt + phaseSeconds)
  const end = Math.max(startAt + phaseSeconds, lastDrainEnd) + (profile.minimumHandoffSeconds ?? 4)
  return { start: startAt, end: round1(end), segments }
}

/** 按 10 秒桶把排水段体积按时间重叠分摊。 */
export function bucketLoads(segments, bucketSeconds = 10) {
  const buckets = new Map()
  for (const seg of segments) {
    const [wLo, wHi] = seg.drainWindow
    const volume = seg.nominalLiters
    const duration = Math.max(0.001, wHi - wLo)
    const rate = volume / duration
    const first = Math.floor(wLo / bucketSeconds) * bucketSeconds
    const last = Math.floor((wHi - 0.001) / bucketSeconds) * bucketSeconds
    for (let bucketStart = first; bucketStart <= last; bucketStart += bucketSeconds) {
      const overlapLo = Math.max(wLo, bucketStart)
      const overlapHi = Math.min(wHi, bucketStart + bucketSeconds)
      const overlap = Math.max(0, overlapHi - overlapLo)
      const load = rate * overlap
      const entry = buckets.get(bucketStart) ?? { bucketStart, liters: 0, segments: new Map() }
      entry.liters = round1(entry.liters + load)
      const segKey = seg.id
      entry.segments.set(segKey, { id: seg.id, batchId: seg.batchId, stage: seg.stage, liters: round1(load), riserId: seg.riserId })
      buckets.set(bucketStart, entry)
    }
  }
  return [...buckets.values()].map(b => ({ ...b, segments: [...b.segments.values()] })).sort((a, b) => a.bucketStart - b.bucketStart)
}

/**
 * 立管容量分析：按立管聚合 10 秒桶负载，并把桶归入分钟给出同峰判定。
 * 容量区间来自 riser.outflowLitersPer10Seconds。
 */
export function analyzeRiserCapacity(profile, segments) {
  const withRiser = segments.map(s => ({
    ...s,
    riserId: s.riserId ?? (profile.links[s.slot] ? profile.tanks[profile.links[s.slot].sink]?.riserId : null) ?? s.slot,
  }))
  const byRiser = new Map()
  for (const seg of withRiser) {
    if (!byRiser.has(seg.riserId)) byRiser.set(seg.riserId, [])
    byRiser.get(seg.riserId).push(seg)
  }
  const result = {}
  const conflicts = []
  for (const [riserId, segs] of byRiser) {
    const riser = profile.risers[riserId] ?? {}
    const [capLo, capHi] = riser.outflowLitersPer10Seconds ?? profile.outflowLitersPer10Seconds ?? [8, 13]
    const buckets = bucketLoads(segs, profile.scheduleModel.capacityBucketSeconds ?? 10)
    const overBuckets = buckets.filter(b => b.liters > capHi)
    const tightBuckets = buckets.filter(b => b.liters > capLo && b.liters <= capHi)
    // 分钟级同峰：把 10 秒桶负载按分钟汇总
    const minuteMap = new Map()
    for (const bucket of buckets) {
      const minute = Math.floor(bucket.bucketStart / 60) * 60
      const entry = minuteMap.get(minute) ?? { minuteAt: minute, liters: 0, batches: new Set(), segmentIds: new Set() }
      entry.liters = round1(entry.liters + bucket.liters)
      for (const part of bucket.segments) {
        if (part.batchId && !String(part.batchId).startsWith('device:')) entry.batches.add(part.batchId)
        entry.segmentIds.add(part.id)
      }
      minuteMap.set(minute, entry)
    }
    const minuteLoads = [...minuteMap.values()].map(m => ({
      minuteAt: m.minuteAt,
      liters: m.liters,
      batchIds: [...m.batches],
      segmentIds: [...m.segmentIds],
    })).sort((a, b) => a.minuteAt - b.minuteAt)
    const minuteCapLo = capLo * 6
    const minuteCapHi = capHi * 6
    for (const minute of minuteLoads) {
      const distinctBatches = minute.batchIds.length
      if (minute.liters > minuteCapHi) {
        conflicts.push({
          code: 'same-minute-riser-peak', severity: 'hard', riserId, minuteAt: minute.minuteAt,
          loadLiters: minute.liters, minuteCapacity: [minuteCapLo, minuteCapHi],
          bucketMax: Math.max(...buckets.filter(b => Math.floor(b.bucketStart / 60) * 60 === minute.minuteAt).map(b => b.liters), 0),
          batchIds: minute.batchIds, segmentIds: minute.segmentIds,
          verdict: 'over-capacity',
          message: `立管 ${riserId} 在 ${minute.minuteAt}s 所在分钟需通过 ${minute.liters}L，超过分钟容量上限 ${minuteCapHi}L；${distinctBatches} 个洗程同分钟冲顶，同一立管容量不得重复用`,
        })
      } else if (distinctBatches >= 2 || minute.liters > minuteCapLo) {
        conflicts.push({
          code: 'same-minute-riser-peak', severity: 'warning', riserId, minuteAt: minute.minuteAt,
          loadLiters: minute.liters, minuteCapacity: [minuteCapLo, minuteCapHi],
          bucketMax: Math.max(...buckets.filter(b => Math.floor(b.bucketStart / 60) * 60 === minute.minuteAt).map(b => b.liters), 0),
          batchIds: minute.batchIds, segmentIds: minute.segmentIds,
          verdict: minute.liters > minuteCapLo ? 'tight' : 'same-minute-overlap',
          message: `立管 ${riserId} 在 ${minute.minuteAt}s 分钟有 ${distinctBatches} 个洗程同峰，需水 ${minute.liters}L（分钟容量区间 ${minuteCapLo}–${minuteCapHi}L）`,
        })
      }
    }
    for (const bucket of overBuckets) {
      const batchIds = [...new Set(bucket.segments.map(s => s.batchId).filter(Boolean))]
      conflicts.push({
        code: 'riser-bucket-overload', severity: 'hard', riserId, bucketStart: bucket.bucketStart,
        loadLiters: bucket.liters, capacity: [capLo, capHi], batchIds,
        message: `立管 ${riserId} 第 ${bucket.bucketStart}s 起 10 秒桶负载 ${bucket.liters}L 超过额定上限 ${capHi}L`,
      })
    }
    result[riserId] = { buckets, minuteLoads, capacity: [capLo, capHi], overBuckets, tightBuckets }
  }
  return { byRiser: result, conflicts }
}

function intervalsOverlap(aLo, aHi, bLo, bHi) {
  return aLo < bHi && bLo < aHi
}

/**
 * 槽体前向平衡：候选排水段经管路延迟进入槽，泵按保守额定下限外排，
 * 返回逐桶液位与最高液位（用于槽位上限约束）。
 */
export function simulateTankLevel({ segments, profile, slotId, startLevel = 0, now = 0, fromTime = null }) {
  const link = profile.links[slotId]
  if (!link) return { maxLevel: startLevel, buckets: [], violation: false }
  const tank = profile.tanks[link.sink]
  const riser = profile.risers[tank?.riserId] ?? {}
  const [qLo, qHi] = riser.outflowLitersPer10Seconds ?? profile.outflowLitersPer10Seconds ?? [8, 13]
  const qNominal = (qLo + qHi) / 2 // 规划投影用额定中值；保守越限判断见桶容量分析
  const step = profile.scheduleModel.capacityBucketSeconds ?? 10
  const delayMid = (link.delay[0] + link.delay[1]) / 2
  const inflowSegments = segments.map(seg => ({
    ...seg,
    drainWindow: [seg.drainWindow[0] + delayMid, seg.drainWindow[1] + delayMid],
  }))
  const loads = bucketLoads(inflowSegments, step)
  const loadByBucket = new Map(loads.map(b => [b.bucketStart, b.liters]))
  const simStart = Math.floor((fromTime ?? now) / step) * step
  const last = loads.length ? Math.max(...loads.map(b => b.bucketStart)) : simStart
  let level = Math.max(0, startLevel)
  const rows = []
  let maxLevel = level
  let peakGross = level
  for (let b = simStart; b <= last; b += step) {
    const inflow = loadByBucket.get(b) ?? 0
    // 10 秒桶内进水与泵出 concurrent：先加桶内分摊进水，再按额定流量外排，
    // 以桶末存量作为越限判定（桶内瞬时峰值另记 peakGross 供参考）。
    const gross = level + inflow
    peakGross = Math.max(peakGross, gross)
    const outflow = Math.min(gross, qNominal)
    level = Math.max(0, gross - outflow)
    maxLevel = Math.max(maxLevel, level)
    rows.push({ bucketStart: b, inflow: round1(inflow), outflow: round1(outflow), level: round1(level), gross: round1(gross) })
  }
  const capacity = tank?.capacity ?? profile.spillLimitLiters ?? Infinity
  return { maxLevel: round1(maxLevel), peakGross: round1(peakGross), buckets: rows, capacity, violation: maxLevel > capacity }
}

/** 评估一个新提案在指定机位/时间是否可行（局部约束，不把整班在账计划堆入）。 */
export function evaluateProposal({ batch, slotId, startAt, now, profile, hardOccupancies = [], slotReservations = [], initialTankLevel = 0, committedRiserBuckets = new Map(), checkRiser = false }) {
  const findings = []
  const { segments, holdExpired, holdDeadline, holdMargin } = programSegments(batch, slotId, startAt, profile)
  const occupancy = occupancyInterval(batch, slotId, startAt, profile)

  for (const occ of hardOccupancies) {
    if (occ.slot !== slotId) continue
    if (intervalsOverlap(occupancy.start, occupancy.end, occ.start, occ.end)) {
      findings.push({ severity: 'hard', code: 'slot-occupied', message: `机位 ${slotId} 在 ${round1(occ.start)}–${round1(occ.end)}s 已有确认/在执行占用 ${occ.batchId ?? occ.id}`, against: occ.id ?? occ.batchId })
    }
  }
  for (const reservation of slotReservations) {
    if (['cancelled', 'rescheduled'].includes(reservation.status)) continue
    const rEnd = reservation.endAt ?? (reservation.at + (profile.scheduleModel.cycleDurationSeconds.full ?? 64) + (profile.minimumHandoffSeconds ?? 4))
    if (intervalsOverlap(occupancy.start, occupancy.end, reservation.at, rEnd)) {
      findings.push({ severity: 'soft', code: 'reservation-overlap', message: `机位 ${slotId} 已有预约 ${reservation.reservationId ?? reservation.id}（${reservation.batchId} @${reservation.at}）时间窗重叠`, against: reservation.reservationId ?? reservation.id })
    }
  }
  if (batch.rinseOnly && holdExpired) {
    findings.push({ severity: 'info', code: 'rinse-hold-expired', message: `续洗许可等待段已于 ${round1(holdDeadline)}s 到期，${round1(startAt)}s 启动必须包含 ${profile.preRinseWater ?? 9}L 清水回冲段` })
  } else if (batch.rinseOnly && holdMargin != null && holdMargin <= 5) {
    findings.push({ severity: 'soft', code: 'rinse-hold-margin', message: `续洗安排距许可时限仅余 ${round1(holdMargin)}s（截止 ${round1(holdDeadline)}s），任何改期都可能触发清水回冲段` })
  }

  // 槽体容量（含管路延迟与当前槽存起点；从 now 起逐桶平衡，预留提前抽水时间）
  const tankSim = simulateTankLevel({ segments, profile, slotId, startLevel: initialTankLevel, now, fromTime: now })
  if (tankSim.violation) {
    findings.push({ severity: 'hard', code: 'tank-overflow', message: `槽 ${profile.links[slotId]?.sink} 前向模拟最高存量约 ${tankSim.maxLevel}L 超过槽位上限 ${tankSim.capacity}L`, maxLevel: tankSim.maxLevel, capacity: tankSim.capacity })
  }

  // 立管 10 秒桶容量：默认只做槽体缓冲/机位占用判定；跨洗程的立管容量预约由
  // computeBoard 的全局 analyzeRiserCapacity 统一裁决（同一立管容量不得重复用）。
  // checkRiser=true 时把候选段与已承诺硬段桶负载合并做局部复核。
  if (checkRiser) {
    const link0 = profile.links[slotId]
    const riserId0 = profile.tanks[link0?.sink]?.riserId ?? slotId
    const riser0 = profile.risers[riserId0] ?? {}
    const [capLo0, capHi0] = riser0.outflowLitersPer10Seconds ?? profile.outflowLitersPer10Seconds ?? [8, 13]
    const candidateBuckets = bucketLoads(segments.map(s => ({ ...s, riserId: riserId0 })), profile.scheduleModel.capacityBucketSeconds ?? 10)
    const merged = new Map(committedRiserBuckets.get(riserId0) ?? [])
    for (const bucket of candidateBuckets) {
      const existing = merged.get(bucket.bucketStart)
      if (existing) existing.liters = round1(existing.liters + bucket.liters)
      else merged.set(bucket.bucketStart, { bucketStart: bucket.bucketStart, liters: bucket.liters })
    }
    const windowLo = occupancy.start - (profile.scheduleModel.capacityBucketSeconds ?? 10)
    const windowHi = occupancy.end + (profile.minimumHandoffSeconds ?? 4)
    for (const bucket of merged.values()) {
      if (bucket.bucketStart < windowLo || bucket.bucketStart > windowHi) continue
      if (bucket.liters > capHi0) findings.push({ severity: 'hard', code: 'riser-overload', message: `立管 ${riserId0} 在 ${bucket.bucketStart}s 起 10 秒桶负载 ${bucket.liters}L 超过额定上限 ${capHi0}L`, bucket: bucket.bucketStart, load: bucket.liters, capacity: [capLo0, capHi0] })
      else if (bucket.liters > capLo0) findings.push({ severity: 'soft', code: 'riser-tight', message: `立管 ${riserId0} 在 ${bucket.bucketStart}s 桶负载 ${bucket.liters}L 处于额定区间 [${capLo0},${capHi0}] 上沿`, bucket: bucket.bucketStart, load: bucket.liters, capacity: [capLo0, capHi0] })
    }
  }

  const feasible = !findings.some(f => f.severity === 'hard')
  return { feasible, findings, segments, occupancy, requiresBackflush: holdExpired, holdDeadline, holdMargin, tankSim, waterDemand: round1(segments.reduce((sum, s) => sum + s.nominalLiters, 0)) }
}

/** 沿时间向前扫描某机位可接下一桶的最早时刻。 */
export function findNextBucket(slotId, now, profile, context) {
  const { batchForProbe = { id: `probe-${slotId}`, at: now }, hardOccupancies = [], slotReservations = [], initialTankLevel = 0, committedRiserBuckets = new Map(), checkRiser = false } = context
  const step = profile.scheduleModel.capacityBucketSeconds ?? 10
  for (let t = Math.ceil(now / step) * step; t <= now + 900; t += step) {
    const result = evaluateProposal({ batch: batchForProbe, slotId, startAt: t, now, profile, hardOccupancies, slotReservations, initialTankLevel, committedRiserBuckets, checkRiser })
    const hardBlockers = result.findings.filter(f => f.severity === 'hard')
    const occupancyBlock = hardBlockers.find(f => f.code === 'slot-occupied')
    const capacityBlock = hardBlockers.some(f => f.code === 'riser-overload' || f.code === 'tank-overflow')
    if (!occupancyBlock && !capacityBlock) return { at: t, feasible: true, evaluation: result, blockers: [] }
    if (occupancyBlock?.against) {
      const occ = hardOccupancies.find(o => o.id === occupancyBlock.against)
      if (occ && occ.end > t) t = Math.floor(occ.end / step) * step
    }
  }
  return { at: null, feasible: false, blockers: [{ code: 'no-window-in-horizon', message: '900 秒内找不到可行窗口' }] }
}

/** spare 独立机位与“等续洗家庭保留的最后回冲机会”的取舍。 */
export function detectSpareTradeoff(profile, book) {
  const spareLink = profile.links.spare
  if (!spareLink) return null
  const targetReservations = book.reservations.filter(r => r.slot === 'spare' && !['cancelled', 'rescheduled'].includes(r.status))
  const protectedReservations = targetReservations.filter(r => book.batchById.get(r.batchId)?.rinseOnly)
  const otherReservations = targetReservations.filter(r => !book.batchById.get(r.batchId)?.rinseOnly)
  if (!protectedReservations.length || !otherReservations.length) return null
  return {
    code: 'spare-backflush-tradeoff', severity: 'warning', slot: 'spare', isolated: Boolean(profile.isolatedSpareReturn),
    protectedReservationIds: protectedReservations.map(r => r.reservationId ?? r.id),
    protectedBatchIds: [...new Set(protectedReservations.map(r => r.batchId))],
    competingReservationIds: otherReservations.map(r => r.reservationId ?? r.id),
    competingBatchIds: [...new Set(otherReservations.map(r => r.batchId))],
    message: profile.isolatedSpareReturn
      ? 'spare 是可单独排的机位；把候机衣物挪到 spare 会占用正在等续洗家庭保留的最后一段清水回冲机会，可能迫使该家庭改期或超时加冲'
      : 'alt 配置下 spare 已并入共用立管，挪机不仅牺牲续洗回冲，还会与共用立管容量叠加',
    affected: [...protectedReservations, ...otherReservations].map(r => ({ reservationId: r.reservationId ?? r.id, batchId: r.batchId, slot: r.slot, at: r.at })),
  }
}

/** 汇总整班看板。book 由 service 从台账构造。 */
export function computeBoard({ profile, observations, book, now }) {
  const evidence = groupEvidence(observations)
  const parcels = buildParcels(profile, evidence)
  const water = {}
  for (const tankId of Object.keys(profile.tanks)) water[tankId] = reconcileTank(profile, evidence, parcels, tankId, now)

  const annotateRiser = seg => ({ ...seg, riserId: seg.riserId ?? (profile.links[seg.slot] ? profile.tanks[profile.links[seg.slot].sink]?.riserId : null) ?? seg.slot })

  const allSegments = []
  const hardOccupancies = []
  const hardSegments = []
  const startedKeys = new Set(book.starts.map(start => `${start.batchId}@${start.slot}`))
  for (const start of book.starts) {
    const batch = book.batchById.get(start.batchId) ?? { id: start.batchId, at: start.at }
    const { segments } = programSegments(batch, start.slot, start.at, profile)
    const occ = occupancyInterval(batch, start.slot, start.at, profile)
    const occupancy = { id: start.startId ?? start.id, batchId: start.batchId, slot: start.slot, start: occ.start, end: occ.end, kind: 'start-confirmation' }
    hardOccupancies.push(occupancy)
    allSegments.push(...segments.map(s => annotateRiser({ ...s, authority: 'confirmed-start' })))
    hardSegments.push(...segments.map(s => annotateRiser({ ...s, authority: 'confirmed-start' })))
  }
  for (const reservation of book.reservations) {
    if (['cancelled', 'rescheduled'].includes(reservation.status)) continue
    // 已有对应开始确认的预约由 start 权威表达，避免同一洗程段水量双计
    if (startedKeys.has(`${reservation.batchId}@${reservation.slot}`) && reservation.kind !== 'return-rinse') continue
    const batch = book.batchById.get(reservation.batchId) ?? { id: reservation.batchId, at: reservation.at }
    const { segments } = programSegments(batch, reservation.slot, reservation.at, profile)
    const occ = occupancyInterval(batch, reservation.slot, reservation.at, profile)
    reservation._occupancy = occ
    allSegments.push(...segments.map(s => annotateRiser({ ...s, authority: 'reservation', reservationId: reservation.reservationId ?? reservation.id })))
  }
  // 设备证据中已实际发生的排水段
  for (const drain of evidence.drains) {
    const link = profile.links[drain.device]
    if (!link) continue
    const duration = drain.endAt != null && drain.endAt > drain.startAt
      ? [drain.endAt - drain.startAt, drain.endAt - drain.startAt]
      : estimateDrainDuration(drain.liters, profile.scheduleModel)
    const nominalDuration = (duration[0] + duration[1]) / 2
    const seg = annotateRiser({
      id: `evidence-${drain.key}`, batchId: `device:${drain.device}`, slot: drain.device,
      stage: drain.stage, drainNo: drain.drainNo, nominalLiters: drain.liters,
      volumeBand: [drain.liters, drain.liters],
      drainWindow: [drain.startAt ?? now, drain.endAt ?? (drain.startAt ?? now) + nominalDuration],
      durationRange: duration, authority: 'device-evidence', special: false,
    })
    allSegments.push(seg)
    hardSegments.push(seg)
    if (drain.endAt == null && drain.startAt != null) {
      // 起报未闭合的排水构成当前硬占用，结束时间按体积/泵速上界估计并加交接余量
      const estimatedEnd = drain.startAt + duration[1] + (profile.minimumHandoffSeconds ?? 4)
      hardOccupancies.push({ id: `evidence-occ-${drain.key}`, batchId: `device:${drain.device}`, slot: drain.device, start: drain.startAt, end: round1(estimatedEnd), kind: 'active-drain-evidence' })
    }
  }

  const riserAnalysis = analyzeRiserCapacity(profile, allSegments)
  const committedRiserBuckets = new Map()
  for (const [riserId, analysis] of Object.entries(analyzeRiserCapacity(profile, hardSegments).byRiser)) {
    committedRiserBuckets.set(riserId, analysis.buckets.map(b => [b.bucketStart, { bucketStart: b.bucketStart, liters: b.liters }]))
  }
  // 规划起点槽存：有液位计时取最近读数中值 + 其后确定到达量；无液位计取收支下界
  const initialTankLevel = {}
  for (const [tankId, w] of Object.entries(water)) {
    const sensor = w.sensor
    if (sensor) {
      const certainAfter = w.parcels
        .filter(p => p.arrHi != null && p.arrHi > sensor.at && p.arrHi <= now)
        .reduce((sum, p) => sum + p.volume, 0)
      const mid = (sensor.low + sensor.high) / 2
      initialTankLevel[tankId] = round1(clamp(mid + certainAfter, 0, w.capacity ?? Infinity))
    } else {
      initialTankLevel[tankId] = w.storedInTank.envelopeNow?.[0] ?? 0
    }
  }

  const slotBoards = {}
  for (const device of profile.devices ?? []) {
    if (device.channel !== 'drain' && device.channel !== 'stage') continue
    const slotId = device.id
    const slotObservations = observations.filter(row => row.device === slotId)
    const latest = [...slotObservations].sort((a, b) => (b.referenceAt ?? 0) - (a.referenceAt ?? 0))[0] ?? null
    const slotDrains = evidence.drains.filter(d => d.device === slotId)
    const activeDrains = slotDrains.filter(d => d.endAt == null)
    const slotLegacy = evidence.legacy.filter(e => e.device === slotId)
    const slotReservations = book.reservations.filter(r => r.slot === slotId && !['cancelled', 'rescheduled'].includes(r.status))
    const slotStarts = book.starts.filter(s => s.slot === slotId)

    let state = 'free'
    const reasons = []
    if (activeDrains.length) {
      state = 'busy-evidenced'
      for (const d of activeDrains) reasons.push(`排水号 ${d.drainNo}（${d.stage}，${d.liters}L）自 ${d.startAt}s 开始，尚无结束报告`)
    }
    for (const start of slotStarts) {
      const occ = hardOccupancies.find(o => o.id === start.startId ?? o.id)
      if (occ && occ.end >= now && occ.start <= now + 1) {
        if (state === 'free') state = 'busy-confirmed'
        reasons.push(`已确认洗程 ${start.batchId} 自 ${start.at}s 开始（${start.origin ?? 'confirmation'}）`)
      }
    }
    let reconcileRequired = false
    for (const epoch of slotLegacy) {
      if (epoch.boot > 1) {
        reconcileRequired = true
        if (state === 'free') state = 'reconcile-recovered'
        reasons.push(`断线恢复：boot${epoch.boot} 新累计纪元末次读数 @${epoch.lastAt}s 累计 ${epoch.lastCumulative}L，暂停=${epoch.paused}；实际执行与可重排部分需分开对账，跨重启累计不可连算`)
      } else if (epoch.paused === 1) {
        reconcileRequired = true
        if (state === 'free') state = 'paused'
        reasons.push(`旧机 @${epoch.lastAt}s 报告暂停状态=1，阶段 ${epoch.stage}，累计 ${epoch.lastCumulative}L`)
      }
    }
    if (state === 'free' && slotReservations.some(r => r.at > now)) state = 'booked'

    const tankId = profile.links[slotId]?.sink
    let nextBucket = null
    if (reconcileRequired) {
      nextBucket = { at: null, feasible: false, blockers: [{ code: 'reconciliation-required', message: '机位断线/暂停状态需值班员对账（交付或处置）后才能确认下一桶' }] }
    } else {
      nextBucket = findNextBucket(slotId, now, profile, {
        batchForProbe: { id: `next-${slotId}`, at: now },
        hardOccupancies, slotReservations,
        initialTankLevel: initialTankLevel[tankId] ?? 0,
        committedRiserBuckets,
      })
    }

    slotBoards[slotId] = {
      slot: slotId, wire: device.wire, channel: device.channel, writable: Boolean(device.writable),
      state, reasons, reconcileRequired,
      latestRegister: latest ? { at: latest.referenceAt, receivedAt: latest.receivedAt, boot: latest.boot, sequence: latest.sequence, tick: latest.tick, values: latest.values, channel: latest.channel, relay: Boolean(latest.relay) } : null,
      drains: slotDrains.map(d => ({ drainNo: d.drainNo, stage: d.stage, liters: d.liters, startAt: d.startAt, endAt: d.endAt, status: d.endAt != null ? 'ended' : 'started', relay: d.relay })),
      legacyEpochs: slotLegacy.map(e => ({ boot: e.boot, lastAt: e.lastAt, lastCumulative: e.lastCumulative, paused: e.paused, stage: e.stage, sampleCount: e.sampleCount, increments: e.increments })),
      reservations: slotReservations.map(r => ({ id: r.reservationId ?? r.id, reservationId: r.reservationId ?? r.id, batchId: r.batchId, at: r.at, status: r.status, kind: r.kind })),
      starts: slotStarts.map(s => ({ id: s.startId ?? s.id, batchId: s.batchId, at: s.at, origin: s.origin })),
      link: profile.links[slotId] ?? null, tankId: tankId ?? null,
      nextBucketAt: nextBucket.at, nextBucket,
    }
  }

  // 批次选项：记录计划的冲突标注 + 面向未来的最早可行建议
  const conflictByReservation = new Map()
  const conflictByBatch = new Map()
  for (const conflict of riserAnalysis.conflicts.concat(collectSlotConflicts(book))) {
    for (const id of conflict.reservations ?? []) {
      if (!conflictByReservation.has(id)) conflictByReservation.set(id, [])
      conflictByReservation.get(id).push(conflict)
    }
    for (const batchId of conflict.batchIds ?? []) {
      if (!conflictByBatch.has(batchId)) conflictByBatch.set(batchId, [])
      conflictByBatch.get(batchId).push(conflict)
    }
  }
  const batchBoards = book.batches.map(batch => {
    const candidateSlots = batch.slots ?? (batch.slot ? [batch.slot] : [])
    const options = candidateSlots.map(slotId => {
      const recorded = book.reservations.find(r => r.batchId === batch.id && r.slot === slotId && !['cancelled', 'rescheduled'].includes(r.status))
      const at = Number(recorded?.at ?? batch.at ?? now)
      // 记录计划本身的规则判定（许可等待段/回冲）；物理冲突由全局冲突分析统一给出，
      // 避免把同一计划重复堆入容量桶。
      const planned = programSegments(batch, slotId, at, profile)
      const ruleFindings = []
      if (batch.rinseOnly && planned.holdExpired) {
        ruleFindings.push({ severity: 'hard', code: 'rinse-hold-expired', message: `安排 @${at}s 超出许可等待截止 ${round1(planned.holdDeadline)}s，必须含清水回冲段` })
      } else if (batch.rinseOnly && planned.holdMargin != null && planned.holdMargin <= 5) {
        ruleFindings.push({ severity: 'soft', code: 'rinse-hold-margin', message: `距许可时限仅余 ${round1(planned.holdMargin)}s（截止 ${round1(planned.holdDeadline)}s）` })
      }
      const reservationConflicts = recorded ? (conflictByReservation.get(recorded.reservationId ?? recorded.id) ?? []) : []
      const batchConflicts = conflictByBatch.get(batch.id) ?? []
      const linkedConflicts = [...reservationConflicts, ...batchConflicts]
        .filter((c, index, arr) => arr.findIndex(x => x.code === c.code && x.message === c.message) === index)
      const recordedHard = ruleFindings.some(f => f.severity === 'hard') || linkedConflicts.some(c => c.severity === 'hard')
      // 面向“现在”的最早可行建议时间（新安排，只与硬承诺/在执行证据竞争）；
      // 断线/暂停待对账机位不给出新桶时间，必须先完成对账或处置。
      const reconcileBlocked = Boolean(slotBoards[slotId]?.reconcileRequired)
      const recommendation = reconcileBlocked
        ? { at: null, feasible: false, blockers: [{ code: 'reconciliation-required', message: '机位断线恢复/暂停状态待值班员对账' }] }
        : findNextBucket(slotId, now, profile, {
          batchForProbe: batch, hardOccupancies,
          slotReservations: book.reservations.filter(r => r.slot === slotId),
          initialTankLevel: initialTankLevel[profile.links[slotId]?.sink] ?? 0,
          committedRiserBuckets,
        })
      return {
        slot: slotId, at, recordedReservationId: recorded?.reservationId ?? recorded?.id ?? null,
        recordedFeasible: !recordedHard,
        requiresBackflush: planned.holdExpired, holdDeadline: planned.holdDeadline, holdMargin: batch.rinseOnly ? planned.holdMargin : null,
        recommendationAt: recommendation.at,
        recommendationBackflush: recommendation.evaluation?.requiresBackflush ?? false,
        recommendationBlockers: recommendation.blockers,
        waterDemand: round1(planned.segments.reduce((sum, s) => sum + s.nominalLiters, 0)),
        findings: [...ruleFindings, ...linkedConflicts.map(c => ({ severity: c.severity, code: c.code, message: c.message }))],
        linkedConflicts: linkedConflicts.map(c => ({ code: c.code, severity: c.severity, message: c.message })),
        recommendationAt: recommendation.at,
        recommendationBlockers: recommendation.blockers,
        segments: planned.segments.map(s => ({ id: s.id, stage: s.stage, label: s.label, drainWindow: s.drainWindow, volumeBand: s.volumeBand, nominalLiters: s.nominalLiters, special: s.special })),
      }
    })
    const earliest = options
      .filter(o => o.recommendationAt != null)
      .sort((a, b) => a.recommendationAt - b.recommendationAt)[0] ?? null
    return { batch, options, earliestFeasible: earliest ? { slot: earliest.slot, at: earliest.recommendationAt } : null }
  })

  const conflicts = [...riserAnalysis.conflicts, ...collectSlotConflicts(book)]
  const tradeoff = detectSpareTradeoff(profile, book)
  if (tradeoff) conflicts.push(tradeoff)
  for (const batch of book.batches) {
    if (batch.rinseOnly) {
      const anchor = batch.holdAnchorAt ?? batch.at
      const latestStart = Math.max(batch.at ?? 0, ...book.reservations.filter(r => r.batchId === batch.id).map(r => r.at))
      if (latestStart - anchor > profile.rinseHoldSeconds) {
        conflicts.push({ code: 'rinse-hold-expired', severity: 'warning', batchId: batch.id, message: `${batch.id} 第一轮漂洗已过，许可等待段 ${profile.rinseHoldSeconds}s 已超出（锚点 ${anchor}，最晚安排 ${latestStart}），续洗需清水回冲 ${profile.preRinseWater ?? 9}L`, holdDeadline: anchor + profile.rinseHoldSeconds })
      }
    }
  }

  return {
    now, profileId: profile.id ?? 'site', generatedAt: new Date().toISOString(),
    evidence: { drainCount: evidence.drains.length, replayCount: evidence.replays.length, replayKeys: evidence.replays.map(r => `${r.device}/${r.boot}/${r.sequence}`), legacyEpochs: evidence.legacy.map(e => ({ device: e.device, boot: e.boot, samples: e.sampleCount })) },
    water, slots: slotBoards, batches: batchBoards, conflicts,
    riserAnalysis: Object.fromEntries(Object.entries(riserAnalysis.byRiser).map(([id, a]) => [id, { minuteLoads: a.minuteLoads, capacity: a.capacity }])),
    nextBucket: Object.fromEntries(Object.entries(slotBoards).map(([id, board]) => [id, board.nextBucketAt])),
  }
}

function collectSlotConflicts(book) {
  const conflicts = []
  const active = book.reservations.filter(r => !['cancelled', 'rescheduled'].includes(r.status))
  const occOf = r => ({ start: r.at, end: r.at + 64 + 4 })
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]; const b = active[j]
      if (a.slot !== b.slot) continue
      const oa = occOf(a); const ob = occOf(b)
      if (intervalsOverlap(oa.start, oa.end, ob.start, ob.end)) {
        conflicts.push({
          code: 'slot-double-book', severity: 'hard', slot: a.slot,
          message: `机位 ${a.slot} 上 ${a.batchId}@${a.at} 与 ${b.batchId}@${b.at} 的洗程占用重叠（仅按队列排机会导致重复分机）`,
          reservations: [a.reservationId ?? a.id, b.reservationId ?? b.id],
          batchIds: [a.batchId, b.batchId],
        })
      }
    }
  }
  return conflicts
}

/** 处置影响 dry-run。 */
export function analyzeAction(action, { profile, board, book, now }) {
  const affected = []
  const proposed = []
  if (action.type === 'delay') {
    const batch = book.batchById.get(action.batchId)
    if (!batch) throw new Error(`未知批次 ${action.batchId}`)
    const until = Number(action.until ?? action.at)
    for (const reservation of book.reservations.filter(r => r.batchId === batch.id && !['cancelled', 'rescheduled'].includes(r.status))) {
      const evaluation = evaluateProposal({ batch, slotId: reservation.slot, startAt: until, now, profile, slotReservations: book.reservations.filter(r => r.slot === reservation.slot) })
      affected.push({ reservationId: reservation.reservationId ?? reservation.id, batchId: batch.id, slot: reservation.slot, fromAt: reservation.at, toAt: until, feasible: evaluation.feasible, findings: evaluation.findings })
      proposed.push({ reservationId: reservation.reservationId ?? reservation.id, slot: reservation.slot, at: until })
    }
    return { action, affected, proposed, cascading: delayCascade(batch, until, book) }
  }
  if (action.type === 'shortwash') {
    const batch = book.batchById.get(action.batchId)
    if (!batch) throw new Error(`未知批次 ${action.batchId}`)
    const slotId = action.slot ?? batch.slots?.[0] ?? batch.slot
    const at = Number(action.at ?? now)
    const shortBatch = { ...batch, shortwashFirst: true }
    const evaluation = evaluateProposal({ batch: shortBatch, slotId, startAt: at, now, profile, slotReservations: book.reservations.filter(r => r.slot === slotId) })
    const returnAt = at + (profile.scheduleModel.cycleDurationSeconds.shortwash ?? 24) + (profile.minimumHandoffSeconds ?? 4)
    affected.push(...book.reservations.filter(r => r.batchId === batch.id && !['cancelled', 'rescheduled'].includes(r.status)).map(r => ({ reservationId: r.reservationId ?? r.id, batchId: batch.id, slot: r.slot, fromAt: r.at, toAt: null, change: 'superseded-by-shortwash', reason: '先行短洗后返机续洗' })))
    proposed.push({ kind: 'shortwash', batchId: batch.id, slot: slotId, at, feasible: evaluation.feasible, findings: evaluation.findings })
    proposed.push({ kind: 'return-rinse', batchId: batch.id, slot: slotId, at: returnAt, requiresBackflush: (returnAt - (batch.at ?? at)) > profile.rinseHoldSeconds })
    return { action, affected, proposed, evaluation, cascading: [] }
  }
  if (action.type === 'move') {
    const batch = book.batchById.get(action.batchId)
    if (!batch) throw new Error(`未知批次 ${action.batchId}`)
    const toSlot = action.toSlot
    const at = Number(action.at ?? now)
    const evaluation = evaluateProposal({ batch, slotId: toSlot, startAt: at, now, profile, slotReservations: book.reservations.filter(r => r.slot === toSlot) })
    const targetExisting = book.reservations.filter(r => r.slot === toSlot && !['cancelled', 'rescheduled'].includes(r.status))
    for (const reservation of targetExisting) {
      const otherBatch = book.batchById.get(reservation.batchId)
      affected.push({
        reservationId: reservation.reservationId ?? reservation.id, batchId: reservation.batchId, slot: toSlot, fromAt: reservation.at, toAt: null,
        change: otherBatch?.rinseOnly ? 'displaced-protected-continuation' : 'slot-contention',
        protected: Boolean(otherBatch?.rinseOnly),
        reason: otherBatch?.rinseOnly ? '目标机位保留着续洗家庭的最后一段回冲机会' : '目标机位已有预约',
      })
    }
    for (const item of affected.filter(a => a.protected)) {
      const displaced = book.batchById.get(item.batchId)
      proposed.push({ kind: 'reschedule-protected', batchId: item.batchId, options: (displaced?.slots ?? []).filter(s => s !== toSlot).map(slot => ({ slot, suggestionAt: at + 60 })), acceptDelayUntil: at + profile.rinseHoldSeconds })
    }
    proposed.push({ kind: 'move-batch', batchId: batch.id, slot: toSlot, at, feasible: evaluation.feasible, findings: evaluation.findings })
    return { action, affected, proposed, evaluation, tradeoff: detectSpareTradeoff(profile, book) }
  }
  throw new Error(`未知处置类型: ${action.type}`)
}

function delayCascade(batch, until, book) {
  const freedSlots = batch.slots ?? (batch.slot ? [batch.slot] : [])
  return book.batches.filter(b => b.id !== batch.id && (b.slots ?? [b.slot]).some(s => freedSlots.includes(s))).map(b => ({ batchId: b.id, slots: b.slots ?? [b.slot], note: '该批次使用同一机位，延期后可重新评估提前窗口' }))
}

/** 交付资格评估：证据足够才可交付（部分交付要求对应段有证据）。 */
export function assessDelivery({ batch, board, scope = 'full' }) {
  const slotIds = batch.slots ?? (batch.slot ? [batch.slot] : [])
  const evidenceSatisfied = []
  const missing = []
  for (const slotId of slotIds) {
    const slot = board.slots[slotId]
    if (!slot) continue
    if (slot.starts.length) evidenceSatisfied.push({ slot: slotId, kind: 'start-confirmation' })
    if (slot.drains.some(d => d.status === 'ended')) evidenceSatisfied.push({ slot: slotId, kind: 'drain-ended', detail: slot.drains.filter(d => d.status === 'ended').map(d => d.drainNo) })
    if (slot.legacyEpochs.some(e => e.lastCumulative > 0 || (e.increments?.length ?? 0) > 0)) evidenceSatisfied.push({ slot: slotId, kind: 'legacy-meter' })
    if (slot.state === 'free' || slot.state === 'booked') evidenceSatisfied.push({ slot: slotId, kind: 'slot-clear' })
    else missing.push({ slot: slotId, state: slot.state, reasons: slot.reasons })
  }
  const deliverable = scope === 'partial' ? evidenceSatisfied.length > 0 : missing.length === 0
  return {
    batchId: batch.id, scope, deliverable, evidenceSatisfied, missing, certificateReady: deliverable,
    note: deliverable ? (scope === 'partial' ? '实际证据已足以先交付部分已完成衣物' : '开始、放水与机位清空证据齐备，可出具完成凭证') : '证据不足，不能把规划中的排水当作完成；需补齐放水确认或值班员核验',
  }
}
