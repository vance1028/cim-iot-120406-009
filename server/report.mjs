// 把 computeBoard 的结果渲染成值班员可读的中文对账/调度报告（纯字符串）。
const line = '─'.repeat(72)

function fmtRange(range, unit = 'L') {
  if (!range) return '—'
  const [lo, hi] = range
  if (lo == null || hi == null) return '—'
  if (lo === hi) return `${lo}${unit}`
  return `${lo}–${hi}${unit}`
}

function fmtTime(value) {
  if (value == null) return '—'
  return `${Math.round(value)}s`
}

export function renderTextReport(board, { profilePath = 'data/site.json' } = {}) {
  const out = []
  const push = (...lines) => out.push(...lines)
  push('公共洗衣间 · 排水脉冲与分段续洗受理报告')
  push(`配置: ${profilePath} (${board.profileId})   决策时钟 now=${board.now}s（班始后秒）`)
  push(`证据: 排水组 ${board.evidence.drainCount} 组；中继重放 ${board.evidence.replayCount} 条 ${board.evidence.replayKeys.length ? `[${board.evidence.replayKeys.join(', ')}]` : ''}`)
  push(line)

  push('一、水量查清（已实际排出 / 暂存在槽 / 可能正要进入立管）')
  for (const [tankId, water] of Object.entries(board.water)) {
    push(`【槽体 ${tankId}】容量上限 ${water.capacity ?? '—'}L → 立管 ${water.riserId}`)
    push(`  · 机位已实际排出(表计证据): 已计量 ${water.machineDischarged.metered}L + 起报未闭合 ${water.machineDischarged.activeReported}L = ${water.machineDischarged.total}L`)
    for (const machine of water.machines) {
      const epochs = board.slots[machine]?.legacyEpochs ?? []
      for (const epoch of epochs) {
        push(`    - 旧机 ${machine} boot${epoch.boot}: 末次 @${fmtTime(epoch.lastAt)} 累计 ${epoch.lastCumulative}L（阶段 ${epoch.stage}，暂停 ${epoch.paused}）；纪元内增量 ${epoch.increments.map(i => `+${i.liters}L@[${i.fromAt},${i.toAt}]`).join(' ') || '无'}`)
      }
    }
    push(`  · 管路在途(延迟区间): ${fmtRange(water.linkInTransit.liters)} 涉及 ${water.linkInTransit.parcelIds.length} 个水量包`)
    const stored = water.storedInTank
    if (stored?.at != null) {
      push(`  · 暂存在槽: 液位计 @${fmtTime(stored.at)} 上下界 [${stored.low}, ${stored.high}]L，泵位=${stored.pump} 阀向=${stored.valve}（${stored.valveEffective ? '有效向立管' : '备用方向/可能回流'}）；推演至 now 存量区间 ${fmtRange(stored.envelopeNow)}`)
    } else {
      push(`  · 暂存在槽: 无液位计，收支推算区间 ${fmtRange(stored?.envelopeNow)}`)
    }
    if (water.riserDischarged) {
      push(`  · 已反推进入立管(液位质量平衡 ${fmtTime(water.riserDischarged.window[0])}→${fmtTime(water.riserDischarged.window[1])}): ${fmtRange(water.riserDischarged.liters)}`)
    }
    push(`  · 可能正要进入立管: ${fmtRange(water.aboutToEnterRiser.liters)}（槽内+在途，受泵启停滞后/阀向/回流影响）`)
  }
  push(line)

  push('二、机位实时状态与“何时确实可接下一桶”')
  for (const [slotId, slot] of Object.entries(board.slots)) {
    push(`【${slotId} / ${slot.wire} / ${slot.channel}】状态=${slot.state}`)
    for (const reason of slot.reasons) push(`  - ${reason}`)
    if (slot.latestRegister) {
      push(`  - 最近寄存器 @${fmtTime(slot.latestRegister.at)} boot=${slot.latestRegister.boot} seq=${slot.latestRegister.sequence} tick=${slot.latestRegister.tick} values=[${slot.latestRegister.values.join(',')}]${slot.latestRegister.relay ? ' (中继重放)' : ''}`)
    }
    for (const drain of slot.drains) {
      push(`  - 排水 #${drain.drainNo} ${drain.stage} ${drain.liters}L ${drain.status === 'ended' ? `起止 ${fmtTime(drain.startAt)}→${fmtTime(drain.endAt)}` : `开始 @${fmtTime(drain.startAt)} 未结束`}${drain.relay ? '（含中继报文）' : ''}`)
    }
    if (slot.nextBucketAt != null) {
      push(`  → 下一桶最早可安排: ${fmtTime(slot.nextBucketAt)}`)
    } else {
      const blocker = slot.nextBucket?.blockers?.[0]
      push(`  → 下一桶: 暂不能确认（${blocker?.message ?? '窗口内不可行'}）`)
    }
  }
  push(line)

  push('三、来件与候选洗程（含同批缩窄后的排水约束）')
  for (const { batch, options, earliestFeasible } of board.batches) {
    push(`【${batch.id}】来件 @${batch.at}s${batch.rinseOnly ? ' 续洗(第一轮漂洗已过)' : ''}${batch.drainLiters ? ` 申报排水 ${batch.drainLiters}L` : ''}${batch.standbyUntil ? ` 许可等待至 ${batch.standbyUntil}s` : ''}`)
    for (const option of options) {
      const hard = option.findings.filter(f => f.severity === 'hard')
      const soft = option.findings.filter(f => f.severity === 'soft' || f.severity === 'info')
      push(`  · 机位 ${option.slot} 记录计划 @${fmtTime(option.at)}: ${option.recordedFeasible ? '记录可行' : '记录有冲突'} 需水约 ${option.waterDemand}L${option.requiresBackflush ? ' 【超时必须清水回冲】' : (option.holdMargin != null && option.holdMargin <= 5 ? ` 【等待余量仅 ${option.holdMargin}s】` : '')}；面向现在建议 ${option.recommendationAt != null ? fmtTime(option.recommendationAt) : '暂无可行窗口'}`)
      for (const f of hard) push(`      [硬约束] ${f.message}`)
      for (const f of soft) push(`      [提示] ${f.message}`)
    }
    push(`  → 最早可行建议: ${earliestFeasible ? `${earliestFeasible.slot} @${fmtTime(earliestFeasible.at)}` : '无（需值班员处置：延期/短洗/挪机/对账交付）'}`)
  }
  push(line)

  push('四、冲突与处置取舍（同一立管容量不得重复用）')
  if (!board.conflicts.length) push('  未检出冲突。')
  for (const conflict of board.conflicts) {
    push(`  [${conflict.severity}] ${conflict.code}${conflict.riserId ? `/${conflict.riserId}` : ''}: ${conflict.message ?? ''}`)
    if (conflict.minuteAt != null) {
      push(`      分钟桶 @${fmtTime(conflict.minuteAt)} 分钟负载 ${conflict.loadLiters ?? '?'}L / 分钟容量 ${Array.isArray(conflict.minuteCapacity) ? conflict.minuteCapacity.join('–') + 'L' : '?'}；峰值10秒桶 ${conflict.bucketMax ?? '?'}L；涉及批次: ${(conflict.batchIds ?? []).join(', ')}`)
    }
    if (conflict.bucketStart != null) {
      push(`      10 秒桶 @${fmtTime(conflict.bucketStart)} 负载 ${conflict.loadLiters}L / 容量 ${Array.isArray(conflict.capacity) ? conflict.capacity.join('–') + 'L' : '?'}; 涉及: ${(conflict.batchIds ?? []).join(', ')}`)
    }
    if (conflict.reservations) push(`      涉及预约: ${conflict.reservations.join('；')}`)
    if (conflict.affected) push(`      受影响预约: ${conflict.affected.map(a => `${a.reservationId}(${a.batchId}@${Math.round(a.at)})`).join('；')}`)
  }
  push(line)

  push('五、值班员可执行处置（API / 看板）')
  push('  POST /api/actions/analyze  {action:{type:"delay",batchId,until}}')
  push('  POST /api/actions/apply    {action:{type:"shortwash",batchId,slot,at}}')
  push('  POST /api/actions/apply    {action:{type:"move",batchId,toSlot,at}, cascade:[...]}')
  push('  放水确认 /api/drains/confirm；洗程开始 /api/cycles/start；交付 /api/deliveries')
  push('  凭证 GET /api/certificates；三类台账 GET /api/ledger?kind=start|drain|delivery')
  return out.join('\n')
}
