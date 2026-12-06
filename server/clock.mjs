// 设备时钟与班始参考钟的校对。设备时钟每秒一格、uint16 回绕，
// 且具有设备表所列误差；shift 资料里的 referenceAt 是独立对照标记所在秒。
// 这里只做可解释的回绕展开与偏差估计，不把设备 tick 当成权威事件时间。

export const TICK_MOD = 65536

/** 把可能回绕的 tick 序列展开为单调递增的设备秒数。 */
export function unwrapTicks(ticks, mod = TICK_MOD) {
  const out = []
  let base = 0
  let previous = null
  for (const tick of ticks) {
    let value = Number(tick)
    if (previous !== null) {
      // 选择与上一个展开值最接近的回绕象限
      const delta = value - (previous % mod)
      if (delta > mod / 2) value -= mod
      else if (delta < -mod / 2) value += mod
      value += base
      // base 记录累计回绕量
      if (value < previous - mod / 2) base += mod
      out.push(value)
      previous = value
    } else {
      out.push(value)
      previous = value
    }
  }
  return out
}

/**
 * 用同一运行周期(boot)内的 (referenceAt, tick) 对照标记估计时钟偏移。
 * 返回 { offset, errorBounds, pairs }；offset 满足 tick ≡ referenceAt + offset (mod 65536)。
 * 单点时使用设备表 clockOffset 与 clockErrorSeconds 给出不确定区间。
 */
export function calibrateClock(samples, device) {
  const marks = samples
    .filter(row => Number.isFinite(row.referenceAt) && Number.isFinite(row.tick))
    .sort((a, b) => a.referenceAt - b.referenceAt)
  const error = device?.clockErrorSeconds ?? 0
  if (marks.length === 0) {
    return { offset: device?.clockOffset ?? 0, errorSeconds: error, marks: [], reliable: false }
  }
  // 展开 tick：以第一个标记为锚，按 referenceAt 斜率 1 对齐回绕。
  const unwrapped = []
  let wrap = 0
  let lastUnwrapped = marks[0].tick
  unwrapped.push(lastUnwrapped)
  for (let i = 1; i < marks.length; i++) {
    const expected = marks[i - 1].tick + (marks[i].referenceAt - marks[i - 1].referenceAt)
    let tick = marks[i].tick
    while (tick + wrap < expected - 0) wrap += TICK_MOD
    // 选最接近 expected 的回绕值
    let candidate = tick + wrap
    if (Math.abs(candidate - expected) > TICK_MOD / 2) candidate -= TICK_MOD
    unwrapped.push(candidate)
    lastUnwrapped = candidate
  }
  const offsets = marks.map((mark, i) => (unwrapped[i] - mark.referenceAt))
  const offset = Math.round(offsets.reduce((a, b) => a + b, 0) / offsets.length)
  const spread = Math.max(...offsets.map(o => Math.abs(o - offset)))
  return {
    offset: ((offset % TICK_MOD) + TICK_MOD) % TICK_MOD,
    rawOffset: offset,
    errorSeconds: Math.max(error, spread),
    marks: marks.map((mark, i) => ({
      referenceAt: mark.referenceAt,
      tick: mark.tick,
      unwrappedTick: unwrapped[i],
      residual: unwrapped[i] - mark.referenceAt - offset,
    })),
    reliable: marks.length >= 2,
  }
}

/** 由参考时间估计设备 tick（含误差区间）。 */
export function referenceToTick(referenceAt, calibration) {
  const nominal = (referenceAt + (calibration?.offset ?? 0)) % TICK_MOD
  const err = calibration?.errorSeconds ?? 0
  return {
    nominal: Math.round(nominal) & 0xffff,
    range: [
      (Math.round(nominal - err) % TICK_MOD + TICK_MOD) % TICK_MOD,
      (Math.round(nominal + err) % TICK_MOD + TICK_MOD) % TICK_MOD,
    ],
  }
}
