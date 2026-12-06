#!/usr/bin/env node
// 受理服务启动入口：
//   node server/server.mjs                 连接外部台架（默认 127.0.0.1:7320-7323）
//   node server/server.mjs --spawn         进程内启动四份合成台架（一键演示）
//   node server/server.mjs --report         只打印交班资料的对账/调度报告后退出
//   node server/server.mjs --config data/site.alt.json --spawn --port 8080
import { parseArgs } from 'node:util'
import { LaundryService, startInProcessBenches, DEFAULT_SITE, DEFAULT_SHIFT } from './service.mjs'
import { createHttpServer } from './http.mjs'
import { renderTextReport } from './report.mjs'
import { readFile } from 'node:fs/promises'

function parsePortMap(value) {
  const map = {}
  if (!value) return map
  for (const pair of value.split(',')) {
    const [id, port] = pair.split('=')
    if (id && port) map[id.trim()] = { host: '127.0.0.1', port: Number(port.trim()) }
  }
  return map
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: process.env.PORT ?? '8080' },
      host: { type: 'string', default: '127.0.0.1' },
      config: { type: 'string', default: DEFAULT_SITE },
      shift: { type: 'string', default: DEFAULT_SHIFT },
      'profile-id': { type: 'string' },
      'device-ports': { type: 'string' },
      ledger: { type: 'string' },
      spawn: { type: 'boolean', default: false },
      report: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  if (values.help) {
    process.stdout.write(`公共洗衣间合成设备受理服务

用法:
  npm start                      进程内台架 + HTTP 服务 (默认 :8080)
  npm run serve                  连接已在 7320-7323 启动的外部台架
  npm run report                 打印 data/shift.json 的对账与调度报告
  node server/server.mjs --report --config data/site.alt.json
  node server/server.mjs --spawn --port 9000 --device-ports west=7320,east=7321

选项:
  --port <n>           HTTP 端口（默认 $PORT 或 8080；0 为随机）
  --host <host>        HTTP 监听地址（默认 127.0.0.1）
  --config <path>      排水槽/设备配置（默认 data/site.json；可换 data/site.alt.json）
  --shift <path>       交班观察与来件（默认 data/shift.json）
  --device-ports <m>   外部台架端点 west=port,east=port,sump=port,spare=port
  --ledger <path>      JSONL 台账持久化路径（默认内存）
  --spawn              在本进程内启动四份台架（真实 TCP 回环）
  --report             输出文本报告后退出（--json 输出看板 JSON）
  --json               与 --report 配合输出 JSON
`)
    return
  }

  const profileRaw = JSON.parse(await readFile(values.config, 'utf8'))
  const shift = JSON.parse(await readFile(values.shift, 'utf8'))
  const endpoints = parsePortMap(values['device-ports'])

  const service = new LaundryService({
    profile: profileRaw,
    shift,
    ledger: await (async () => {
      const { Ledger } = await import('./ledger.mjs')
      return Ledger.open({ file: values.ledger ?? null })
    })(),
    endpoints: Object.keys(endpoints).length ? endpoints : undefined,
    profileId: values['profile-id'] ?? (values.config.includes('alt') ? 'site-alt' : 'site'),
  })
  if (service.ledger.list('batch').length === 0 && service.ledger.list('observation').length === 0) {
    await service.seedShift(shift)
  }

  let benchHandles = null
  if (values.spawn) {
    benchHandles = await startInProcessBenches(service.profile)
    service.endpoints = benchHandles.endpoints
    process.stdout.write(`[benches] 进程内台架已启动: ${Object.entries(benchHandles.endpoints).map(([id, e]) => `${id}:${e.port}`).join(' ')}\n`)
  }

  if (values.report) {
    const board = service.getBoard()
    if (values.json) process.stdout.write(JSON.stringify({ ok: true, board }, null, 2) + '\n')
    else process.stdout.write(renderTextReport(board, { profilePath: values.config }) + '\n')
    if (benchHandles) for (const server of benchHandles.servers) await new Promise(resolve => server.close(resolve))
    return
  }

  const httpServer = await createHttpServer(service, { port: Number(values.port), host: values.host })
  const address = httpServer.address()
  process.stdout.write(`[laundry-service] 受理服务已启动 http://${address.address}:${address.port}\n`)
  process.stdout.write(`[laundry-service] 配置=${service.profileId} 时钟=${service.now()}s 台账事件=${service.ledger.events.length}\n`)
  process.stdout.write('[laundry-service] API: /api/state /api/board /api/availability /api/devices /api/ledger /api/certificates\n')

  const shutdown = async signal => {
    process.stdout.write(`\n[laundry-service] 收到 ${signal}，关闭中…\n`)
    httpServer.close()
    if (benchHandles) for (const server of benchHandles.servers) await new Promise(resolve => server.close(resolve))
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch(error => {
  console.error('启动失败:', error.stack ?? error.message)
  process.exitCode = 1
})
