import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, after } from 'node:test'
import {
  LaundryService, Ledger, startInProcessBenches,
  computeBoard, normalizeProfile, groupEvidence,
  analyzeAction, evaluateProposal, analyzeRiserCapacity,
  sendDeviceCommand,
} from '../index.mjs'
import { createHttpServer } from '../server/http.mjs'

const readJson = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))
const site = await readJson('site.json')
const altSite = await readJson('site.alt.json')
const shift = await readJson('shift.json')

/** 构造一个已播种交班资料的内存服务（不启动台架）。 */
async function seededService(profile = site) {
  const ledger = new Ledger()
  const service = new LaundryService({ profile, shift, ledger, now: 83, profileId: profile === altSite ? 'site-alt' : 'site' })
  await service.seedShift(shift)
  return service
}

async function startHttp(service) {
  const server = await createHttpServer(service, { port: 0, host: '127.0.0.1' })
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  return { server, base, fetch: (path, options) => fetch(base + path, options) }
}

test('交班证据：中继重放去重、两代设备纪元分开、三类水量可对账', async () => {
  const service = await seededService()
  const board = service.getBoard(83)

  // 3 组排水（east 203/206、spare 411），relay 行 east/1/1 被识别为重放且不重复入账
  assert.equal(board.evidence.drainCount, 3)
  assert.equal(board.evidence.replayCount, 1)
  assert.deepEqual(board.evidence.replayKeys, ['east/1/1'])

  const east203 = board.slots.east.drains.find(d => d.drainNo === 203)
  assert.equal(east203.status, 'ended')
  assert.equal(east203.startAt, 9)
  assert.equal(east203.endAt, 20)
  assert.equal(east203.liters, 15)

  // 旧机两个重启纪元：boot1 累计到 26（含 +16 增量），boot2 新纪元 3；绝不跨 boot 连算
  const west = board.slots.west
  assert.equal(west.legacyEpochs.length, 2)
  const boot1 = west.legacyEpochs.find(e => e.boot === 1)
  const boot2 = west.legacyEpochs.find(e => e.boot === 2)
  assert.equal(boot1.lastCumulative, 26)
  assert.deepEqual(boot1.increments.map(i => i.liters), [16])
  assert.equal(boot2.lastCumulative, 3)
  assert.equal(boot2.increments.length, 0)
  assert.equal(west.reconcileRequired, true)

  // 共用槽：表计已计量 26(west boot1) + 3(west boot2) + 15(east203) = 44L；
  // east206 的 8L 起报未闭合计入 activeReported
  const shared = board.water.shared
  assert.equal(shared.machineDischarged.metered, 44)
  assert.equal(shared.machineDischarged.activeReported, 8)
  assert.equal(shared.machineDischarged.total, 52)
  // spare 独立槽：只有 411 的 9L 起报
  assert.equal(board.water.standalone.machineDischarged.activeReported, 9)
  assert.equal(board.water.standalone.capacity, 18)
  // 液位证据来自 sump 第三次读数（@57 [17,22] 阀向 1 有效）
  assert.equal(shared.storedInTank.at, 57)
  assert.deepEqual([shared.storedInTank.low, shared.storedInTank.high], [17, 22])
})

test('调度看板：三类机位冲突、同分钟冲顶与 spare 取舍都被检出，下一桶时刻符合证据', async () => {
  const service = await seededService()
  const board = service.getBoard(83)
  const codes = board.conflicts.map(c => c.code)

  // 三个机位的朴素计划都存在同机位重叠（不允许只按队列长度分机）
  const doubleBooks = board.conflicts.filter(c => c.code === 'slot-double-book')
  const slots = doubleBooks.map(c => c.slot).sort()
  assert.deepEqual(slots, ['east', 'spare', 'west'])

  // 共用立管同分钟冲顶硬冲突（family-east/family-new/family-wait 聚集 60–110s）
  const peak = board.conflicts.find(c => c.code === 'same-minute-riser-peak' && c.severity === 'hard' && c.riserId === 'shared')
  assert.ok(peak, '应检出共用立管分钟容量超限')
  assert.ok(peak.batchIds.includes('family-east'))
  assert.ok(peak.batchIds.includes('family-new'))
  assert.ok(peak.batchIds.includes('family-wait'))
  assert.ok(peak.loadLiters > peak.minuteCapacity[1])

  // 把候机衣物挪到 spare 会牺牲续洗家庭的最后回冲机会
  const tradeoff = board.conflicts.find(c => c.code === 'spare-backflush-tradeoff')
  assert.ok(tradeoff)
  assert.deepEqual(tradeoff.protectedBatchIds, ['family-wait'])
  assert.ok(tradeoff.competingBatchIds.includes('family-new'))
  assert.equal(tradeoff.isolated, true)

  // 下一桶：west 待对账不给时间；east 待 D206 闭合估计后约 90s；spare 约 90s
  assert.equal(board.nextBucket.west, null)
  assert.equal(board.nextBucket.east, 90)
  assert.equal(board.nextBucket.spare, 90)
  assert.equal(board.slots.west.nextBucket.blockers[0].code, 'reconciliation-required')

  // 批次级建议：family-east/family-new 最早 east@90；family-wait 转建议时已过 38s 时限 → 需回冲
  const byId = new Map(board.batches.map(b => [b.batch.id, b]))
  assert.deepEqual(byId.get('family-east').earliestFeasible, { slot: 'east', at: 90 })
  assert.deepEqual(byId.get('family-new').earliestFeasible, { slot: 'east', at: 90 })
  const waitOption = byId.get('family-wait').options.find(o => o.slot === 'spare')
  assert.equal(waitOption.recommendationAt, 90)
  assert.equal(waitOption.recommendationBackflush, true)
  // 记录中的 west@72 距 at36+38=74 仅余 2s，给出临界提示
  const waitWest = byId.get('family-wait').options.find(o => o.slot === 'west')
  assert.equal(waitWest.holdMargin, 2)
  // family-old 只有 west 且机位待对账 → 无未来建议
  assert.equal(byId.get('family-old').earliestFeasible, null)
})

test('许可等待段规则：超时续洗必须带清水回冲段，且容量桶不重复占用', () => {
  const profile = normalizeProfile(site)
  const batch = { id: 'rinse-x', at: 10, rinseOnly: true }
  const late = evaluateProposal({ batch, slotId: 'spare', startAt: 60, now: 60, profile })
  assert.equal(late.requiresBackflush, true)
  assert.ok(late.segments.some(s => s.special && s.label === '清水回冲段'))
  // 未超时则不需要回冲
  const early = evaluateProposal({ batch, slotId: 'spare', startAt: 40, now: 40, profile })
  assert.equal(early.requiresBackflush, false)
  assert.ok(!early.segments.some(s => s.label === '清水回冲段'))

  // 两个不同洗程的排水段在同一 10 秒桶叠加 → 立管容量分析报硬冲突
  const segments = [
    { id: 'a-wash', batchId: 'A', slot: 'east', stage: 'wash', nominalLiters: 15, drainWindow: [100, 111] },
    { id: 'b-rinse', batchId: 'B', slot: 'west', stage: 'rinse', nominalLiters: 15, drainWindow: [102, 113] },
  ]
  const analysis = analyzeRiserCapacity(profile, segments)
  assert.ok(analysis.conflicts.some(c => c.code === 'riser-bucket-overload' && c.severity === 'hard'))
})

test('处置影响分析：move 精确列出被挤的续洗回冲预约；delay/shortwash 给出改期方案', async () => {
  const service = await seededService()
  const book = service.buildBook()
  const board = service.getBoard(83)

  const move = analyzeAction({ type: 'move', batchId: 'family-new', toSlot: 'spare', at: 96 }, { profile: service.profile, board, book, now: 83 })
  const displaced = move.affected.find(a => a.protected)
  assert.equal(displaced.batchId, 'family-wait')
  assert.equal(displaced.reservationId, 'res-family-wait-spare')
  assert.ok(move.proposed.some(p => p.kind === 'reschedule-protected' && p.batchId === 'family-wait'))

  const delay = analyzeAction({ type: 'delay', batchId: 'family-east', until: 130 }, { profile: service.profile, board, book, now: 83 })
  assert.ok(delay.affected.every(a => a.toAt === 130))
  assert.ok(delay.proposed.some(p => p.reservationId === 'res-family-east-east'))

  const short = analyzeAction({ type: 'shortwash', batchId: 'family-wait', slot: 'spare', at: 90 }, { profile: service.profile, board, book, now: 83 })
  assert.ok(short.proposed.some(p => p.kind === 'shortwash' && p.slot === 'spare'))
  const ret = short.proposed.find(p => p.kind === 'return-rinse')
  assert.ok(ret.at > 90)
  assert.equal(ret.requiresBackflush, true) // 90 已超出 36+38
})

test('HTTP 服务：录入新批、真实 TCP 指令、三类台账、交付凭证、处置落账、alt 配置', async () => {
  // 进程内启动四份真实台架并接入服务
  const benches = await startInProcessBenches(normalizeProfile(site))
  const ledger = new Ledger()
  const service = new LaundryService({ profile: site, shift, ledger, endpoints: benches.endpoints, now: 83 })
  await service.seedShift(shift)
  const http = await startHttp(service)
  try {
    const health = await http.fetch('/api/health').then(r => r.json())
    assert.equal(health.ok, true)
    assert.equal(health.now, 83)

    // 看板页
    const page = await http.fetch('/').then(r => r.text())
    assert.ok(page.includes('排水窗口受理台'))

    // 录入新批衣物（含候选机位与申报水量，用于缩窄排水范围）
    const intake = await http.fetch('/api/batches', {
      method: 'POST',
      body: JSON.stringify({ id: 'batch-e2e-1', at: 100, slots: ['east', 'spare'], start: [100, 140], drainLiters: 12 }),
    }).then(r => r.json())
    assert.equal(intake.ok, true)
    assert.equal(intake.reservations.length, 2)

    // 发出开始确认并把真实 write 指令交给 east 台架（现代 JSON 行协议）
    const start = await http.fetch('/api/cycles/start', {
      method: 'POST',
      body: JSON.stringify({ batchId: 'batch-e2e-1', slot: 'east', at: 100, dispatch: true, tick: 100, values: [1, 1, 12, 901] }),
    }).then(r => r.json())
    assert.equal(start.ok, true)
    assert.equal(start.deviceReply.ok, true)
    // 用独立 TCP 客户端直连台架读回，证明指令确实到达合成机器且寄存器已变
    const device = service.profile.deviceById.get('east')
    const rawRead = await sendDeviceCommand(benches.endpoints.east, device, { operation: 'read', id: 99 })
    assert.deepEqual(rawRead.values, [1, 1, 12, 901])

    // 放水确认（结束位）闭合排水号 901
    const drain = await http.fetch('/api/drains/confirm', {
      method: 'POST',
      body: JSON.stringify({ device: 'east', drainNo: 901, stage: 2, edge: 0, liters: 12, at: 104 }),
    }).then(r => r.json())
    assert.equal(drain.ok, true)
    const boardAfterDrain = service.getBoard(105)
    const d901 = boardAfterDrain.slots.east.drains.find(d => d.drainNo === 901)
    assert.equal(d901.status, 'ended')
    assert.equal(d901.endAt, 104)

    // 三类记录各自可查
    const starts = await http.fetch('/api/ledger?kind=start').then(r => r.json())
    assert.ok(starts.events.some(e => e.batchId === 'batch-e2e-1'))
    const drainsLedger = await http.fetch('/api/ledger?kind=drain').then(r => r.json())
    assert.ok(drainsLedger.events.some(e => e.drainNo === 901 && e.kind === 'drain'))
    const deliveriesBefore = await http.fetch('/api/ledger?kind=delivery').then(r => r.json())
    assert.equal(deliveriesBefore.events.length, 0)

    // 证据闸门：family-old 部分交付成功并出凭证；整批交付被 409 拒绝
    const partial = await http.fetch('/api/deliveries', {
      method: 'POST', body: JSON.stringify({ batchId: 'family-old', scope: 'partial' }),
    }).then(r => r.json())
    assert.equal(partial.ok, true)
    assert.match(partial.certificate.certificateId, /^CERT-family-old-/)
    const certs = await http.fetch('/api/certificates').then(r => r.json())
    assert.ok(certs.certificates.some(c => c.certificateId === partial.certificate.certificateId))
    const certDetail = await http.fetch('/api/certificates/' + partial.certificate.certificateId).then(r => r.json())
    assert.equal(certDetail.ok, true)
    assert.equal(certDetail.certificate.certificateId, partial.certificate.certificateId)
    const fullStatus = await http.fetch('/api/deliveries', {
      method: 'POST', body: JSON.stringify({ batchId: 'family-old', scope: 'full' }),
    }).then(r => r.status)
    assert.equal(fullStatus, 409)
    const deliveriesAfter = await http.fetch('/api/ledger?kind=delivery').then(r => r.json())
    assert.ok(deliveriesAfter.events.length >= 1)

    // 处置落账：把 family-new 延期到 200s，产生 action 与 reschedule 记录
    const applied = await http.fetch('/api/actions/apply', {
      method: 'POST',
      body: JSON.stringify({ action: { type: 'delay', batchId: 'family-new', until: 200 } }),
    }).then(r => r.json())
    assert.equal(applied.ok, true)
    assert.ok(applied.reschedules.length >= 2) // east 与 spare 两条预约都改期
    const reschedules = await http.fetch('/api/ledger?kind=reschedule').then(r => r.json())
    assert.ok(reschedules.events.some(e => e.batchId === 'family-new' && e.toAt === 200))
    const boardAfterAction = service.getBoard(201)
    const newEast = boardAfterAction.batches.find(b => b.batch.id === 'family-new').options.find(o => o.slot === 'east')
    assert.equal(newEast.at, 200)

    // 载入另一套排水槽配置（alt：spare 并入共用立管、容量收紧）并按其受理
    const loaded = await http.fetch('/api/profiles/load', {
      method: 'POST', body: JSON.stringify({ path: 'data/site.alt.json', id: 'site-alt' }),
    }).then(r => r.json())
    assert.equal(loaded.ok, true)
    assert.equal(service.profileId, 'site-alt')
    assert.equal(service.profile.tanks.spare.riserId, 'shared')
    assert.equal(service.profile.tanks.shared.capacity, 28)
    const profiles = await http.fetch('/api/profiles').then(r => r.json())
    assert.deepEqual(profiles.profiles.map(p => p.id).sort(), ['site', 'site-alt'])
    // alt 配置下新批可受理，且取舍冲突文案反映“已并入共用立管”
    const altBoard = service.getBoard(83)
    const tradeoffAlt = altBoard.conflicts.find(c => c.code === 'spare-backflush-tradeoff')
    assert.equal(tradeoffAlt.isolated, false)
    assert.match(tradeoffAlt.message, /并入共用立管/)
    const altIntake = await http.fetch('/api/batches', {
      method: 'POST',
      body: JSON.stringify({ id: 'batch-alt-1', at: 110, slots: ['spare'], start: [110], drainLiters: 8 }),
    }).then(r => r.json())
    assert.equal(altIntake.ok, true)
    assert.equal(altIntake.reservations[0].slot, 'spare')
    const altBoard2 = service.getBoard(110)
    assert.equal(altBoard2.water.spare.capacity, 16)
    assert.equal(altBoard2.batches.some(b => b.batch.id === 'batch-alt-1'), true)

    // 设备指令 API：对只读 sump 的 write 必须被拒（403）
    const readonly = await http.fetch('/api/devices/sump/command', {
      method: 'POST', body: JSON.stringify({ operation: 'write', tick: 1, values: [1, 2, 1, 1] }),
    })
    assert.equal(readonly.status, 403)
  } finally {
    await http.server.close()
    await new Promise(resolve => http.server.once('close', resolve))
    for (const server of benches.servers) {
      await new Promise(resolve => server.close(resolve))
    }
  }
})

test('旧款帧编解码与时钟校对', async () => {
  const { encodeLegacyRequest, decodeLegacyFrame } = await import('../server/legacy.mjs')
  const { calibrateClock } = await import('../server/clock.mjs')
  const frame = encodeLegacyRequest({ operation: 'write', id: 7, tick: 1234, values: [2, 26, 1, 0] })
  assert.equal(frame[0], 0x54)
  assert.equal(frame.readUInt16LE(2), 7)
  assert.equal(frame.readUInt16LE(4), 1234)
  const decoded = decodeLegacyFrame(frame) // 请求帧不是响应格式，但校验和/字段布局一致
  assert.ok(decoded)
  assert.deepEqual(decoded.values, [2, 26, 1, 0])

  // 损坏校验和 → null
  const bad = Buffer.from(frame); bad[10] ^= 0xff
  assert.equal(decodeLegacyFrame(bad), null)

  // west boot1 对照标记可精确校出 offset=65523（含回绕展开）
  const westDevice = site.devices.find(d => d.id === 'west')
  const marks = shift.observations.filter(o => o.device === 'west' && o.boot === 1)
  const cal = calibrateClock(marks, westDevice)
  assert.equal(cal.offset, 65523)
  assert.equal(cal.reliable, true)
})

// 确保后台没有遗留句柄影响测试进程退出（server 均在测试内关闭）
after(() => {
  // node:test 会在所有测试结束后退出；这里仅占位说明资源由各测试 finally 关闭
})
