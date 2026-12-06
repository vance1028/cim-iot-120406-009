// 只增台账（event ledger）。放水确认、洗程开始、衣物交付、处置与改期
// 各自是独立的事件类别，可分别查询；等待中的请求只是 batch，不会产生资源释放。
// 可选 JSONL 持久化；不传文件路径时为内存台账（测试与一次性分析使用）。
import { appendFile, readFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

export const EVENT_KINDS = [
  'observation', // 设备原始采样（含中继重放标记）
  'batch', // 现场来件 / 新批衣物
  'reservation', // 预约（某批次在某机位的计划/记录开始时间）
  'start', // 洗程开始确认（权威承诺，计入各段出水）
  'drain', // 放水确认 / 单次排水事实（新机起止或人工确认）
  'delivery', // 衣物交付
  'certificate', // 完成凭证
  'action', // 值班员处置（延期/短洗/挪机/对账）
  'reschedule', // 处置导致的预约改期
  'profile', // 排水槽配置载入
  'clock', // 逻辑时钟推进
]

export class Ledger {
  constructor({ file = null, actor = 'duty-officer' } = {}) {
    this.file = file
    this.defaultActor = actor
    this.events = []
    this.byKind = new Map(EVENT_KINDS.map(kind => [kind, []]))
    this._seq = 0
  }

  static async open(options) {
    const ledger = new Ledger(options)
    if (ledger.file) {
      try {
        const text = await readFile(ledger.file, 'utf8')
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const event = JSON.parse(trimmed)
          ledger._index(event, { persist: false })
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        await mkdir(dirname(ledger.file), { recursive: true })
      }
    }
    return ledger
  }

  _index(event, { persist = true } = {}) {
    this.events.push(event)
    if (!this.byKind.has(event.kind)) this.byKind.set(event.kind, [])
    this.byKind.get(event.kind).push(event)
    if (persist && this.file) {
      // 追加失败不应破坏内存服务；由调用方决定是否感知。
      return appendFile(this.file, JSON.stringify(event) + '\n', 'utf8').catch(() => {})
    }
    return Promise.resolve()
  }

  /** 追加一个事件；自动补 id/seq。返回落账事件。 */
  async append(kind, payload = {}, options = {}) {
    if (!EVENT_KINDS.includes(kind)) throw new Error(`未知台账类别: ${kind}`)
    this._seq += 1
    const event = {
      id: payload.id ?? `${kind}-${Date.now().toString(36)}-${this._seq}-${randomUUID().slice(0, 8)}`,
      seq: this._seq,
      kind,
      at: options.at ?? payload.at ?? null,
      actor: options.actor ?? payload.actor ?? this.defaultActor,
      recordedAt: new Date().toISOString(),
      ...payload,
    }
    // kind/at 以显式参数为准，防止 payload 覆盖类别
    event.kind = kind
    event.at = options.at ?? payload.at ?? null
    await this._index(event)
    return event
  }

  list(kind) {
    return this.byKind.get(kind) ?? []
  }

  all() {
    return [...this.events]
  }

  get(id) {
    return this.events.find(event => event.id === id) ?? null
  }

  query(filter = {}) {
    let rows = this.events
    if (filter.kind) rows = rows.filter(event => event.kind === filter.kind)
    if (filter.device) rows = rows.filter(event => event.device === filter.device)
    if (filter.batchId) rows = rows.filter(event => event.batchId === filter.batchId)
    if (filter.slot) rows = rows.filter(event => event.slot === filter.slot)
    if (filter.since !== undefined) rows = rows.filter(event => (event.at ?? -Infinity) >= filter.since)
    if (filter.until !== undefined) rows = rows.filter(event => (event.at ?? Infinity) <= filter.until)
    if (filter.includeSeed === false) rows = rows.filter(event => !event.seed)
    return rows
  }

  /** 三类关键凭证的独立视图。 */
  confirmations() {
    return {
      starts: this.list('start'),
      drains: this.list('drain'),
      deliveries: this.list('delivery'),
      certificates: this.list('certificate'),
      reschedules: this.list('reschedule'),
      actions: this.list('action'),
    }
  }
}
