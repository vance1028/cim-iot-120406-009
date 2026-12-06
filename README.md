# 公共洗衣间的排水脉冲和分段续洗

公用洗衣间合成机位。用水和存量为升，槽位刻度给出升数下上界。阶段编码 0 空闲、1 洗涤、2 漂洗、3 脱水。
设备、场地和交班资料均为合成数据。

用 Node.js 22.14.0。**仅使用 Node.js 内置库**（无第三方依赖）。

## 1. 合成设备台架（原有）

`bench/device.mjs` 是四个独立 TCP 回环设备进程，帧协议见《协议》。

```text
npm run device -- west 7320
npm run device -- east 7321
npm run device -- sump 7322
npm run device -- spare 7323
npm test
```

第二个参数为本地端口，传 0 时会报告系统分配的端口。第三个参数可指定另一份设备表。设备间独立启动和重启。帧格式见《协议》。

| 设备 | 接线 | 数据项 | 现场值顺序 | 可写 |
| --- | --- | --- | --- | --- |
| `west` | legacy | `stage` | 阶段、累计排水升数、重启号、暂停状态 | 是 |
| `east` | modern | `drain` | 阶段、起止位、本次排水升数、排水号 | 是 |
| `sump` | modern | `volume` | 水位换算的存量下上界、泵位、阀向 | 否 |
| `spare` | modern | `drain` | 阶段、起止位、本次排水升数、排水号 | 是 |

`data/site.json` 记录场地、仪表和当前参数（槽容、管路延迟、立管流量区间、许可等待时限、回冲水量、分段排水体积窗与调度时序模型）。
`data/site.alt.json` 是**另一套排水槽配置**（二期改接：`spare` 槽出水并入共用立管、共用槽收紧到 28L、等待时限 30s），用于在同一批台架上对照受理新增洗程。
`data/shift.json` 保存来自现场班次的原始观察和各使用方的来件，时间是班始后的秒数。台架启动时使用设备表的静态读数。班次文件可用于对照原始证据，设备进程接受独立的新读数。

## 2. 受理服务（本次新增）

`server/` 是物业值班员使用的 **Node.js 合成设备受理服务**：把台架证据、交班来件、排水槽水文与预约调度统一成一个只增台账和实时看板。

### 启动方式

```bash
# 一键演示：服务在同进程内启动四份真实 TCP 台架（端口由系统分配），HTTP 默认 :8080
npm start

# 连接你按上面命令在 7320–7323 分别启动的外部台架
npm run serve

# 只打印 data/shift.json 的确定性对账与调度报告（不需要台架/端口）
npm run report
npm run report:alt

# 全部测试（台架协议测试 + 受理服务端到端测试）
npm test
```

常用参数（`node server/server.mjs --help`）：

- `--port <n>` HTTP 端口（默认 `$PORT` 或 8080；`0` 随机）
- `--spawn` 进程内启动四份台架
- `--config data/site.alt.json` 切换另一套排水槽配置
- `--device-ports west=7320,east=7321,sump=7322,spare=7323` 指定外部台架端点
- `--ledger var/ledger.jsonl` 启用 JSONL 台账持久化（默认内存）
- `--report [--json]` 输出文本/JSON 报告后退出

启动后打开 `http://127.0.0.1:8080/` 即值班员看板（无外部前端依赖）。

也可以作为库使用：

```js
import { LaundryService, createHttpServer, computeBoard } from './index.mjs'
const service = await LaundryService.create()        // 载入 data/site.json + data/shift.json 并播种
const board = service.getBoard(83)                   // 任意决策时钟（班始后秒）
const server = await createHttpServer(service, { port: 0 })
```

## 3. 领域规则（已在引擎中实现并被测试锁定）

- **开始确认即承诺**：`start` 事件（洗程开始确认）一旦发出，该洗程 wash/rinse/spin 各段排水立即计入机位占用与立管容量；机器寄存器报“空闲/准备好”不能证明未开洗。等待中的 `batch`/规划中的排水**不释放任何资源**。
- **旧机纪元隔离**：`west` 的累计排水升数按 `(设备, 重启号 boot)` 分纪元；boot1 末次 26L 与 boot2 恢复后 3L 不做跨重启连算，boot2 的 3L 不按到达时间摊入断线等待窗口；纪元内单调增量（10→26 的 +16L）作为可信表计保留。
- **中继/重放去重**：同一 `(device,boot,sequence)` 且报文/值相同的 `relay` 行只登记为重放凭证，不重复应用；新设备进程复用序号但报文不同时按新采样保留。`referenceAt`（对照标记）与 `receivedAt`（登记时刻）始终分开。
- **三段水量查清**：每个槽体给出 `machineDischarged`（机位已实际排出，表计证据）、`linkInTransit`（管路延迟区间在途）、`storedInTank`（液位上下界 + 区间质量平衡推演）、`riserDischarged`（首末液位质量平衡反推）与 `aboutToEnterRiser`（槽内+在途，结合泵位/有效阀向/回流上限）。阀向为备用值时不计有效向立管，并叠加 `backflowMaxLiters` 回流不确定性。
- **同批来件缩窄约束**：通用 `cycleDrainWindows` 体积区间（wash 15–27、rinse 10–18、spin 1–8 L）在批次申报 `drainLiters` 后缩为定值（如 family-east 15L、family-new 11L）。
- **许可等待段**：`rinseOnly` 批次（第一轮漂洗已过）在 `rinseHoldSeconds=38`s 内可续洗；超过时限的安排自动追加 `preRinseWater=9`L 清水回冲段。记录中 family-wait 的 west@72 距截止 74s 仅余 2s。
- **立管容量不重复用**：全部在账排水段按 10 秒桶分摊并按立管聚合，超过 `outflowLitersPer10Seconds=[8,13]` 判硬冲突；同时按分钟汇总识别“两个洗程同一分钟冲顶”。朴素排班在 60–110s 的 shared 立管上聚集了 family-east/family-new/family-wait 多段排水，分钟需求约 124L > 上限 78L，被检出。
- **槽位上限**：排水段经 `links.*.delay` 延迟进入槽，按 10 秒桶做槽体平衡（进水—额定泵出），最高存量超过 `buffers`/`spillLimitLiters` 报 `tank-overflow`。
- **spare 取舍**：`spare` 经独立 `standalone` 槽/立管（`isolatedSpareReturn=true`），把候机衣物（family-new@spare@96）挪过去会与等续洗的 family-wait 保留的最后回冲预约（res-family-wait-spare@41）冲突；alt 配置下 spare 改并入共用立管，冲突叠加。
- **断线机位区分**：west 恢复后处于 `reconcile-recovered/paused`，看板不给出“下一桶”时间，必须先交付对账或应用处置；east 的 D206（8L spin 起报未闭合）与 spare 的 D411（9L）按泵速区间估计闭合 + `minimumHandoffSeconds=4` 后给出最早可安排时刻（主配置 now=83 时 east/spare ≈ 90s）。
- **证据闸门交付**：`POST /api/deliveries` 先评估证据（开始确认、排水结束/旧机累计表、机位清空）；部分交付在证据足够时出具 `CERT-...`，整批交付要求机位状态清空，否则 409（可由值班员 `force` 核验担责）。
- **处置与改期影响**：`delay`（延期到指定时间）、`shortwash`（先行短洗再返机，生成短洗开始与返机漂洗预约，超时自动带回冲）、`move`（挪机并列出被挤预约，`cascade` 可显式改期被挤的续洗家庭）。dry-run `/api/actions/analyze` 不改账；`/api/actions/apply` 落 `action` + 预约 upsert + `reschedule` 事件。

## 4. HTTP API 摘要

所有响应为 JSON（看板页与 `/api/report` 除外）。查询可用 `?now=<班始秒>` 覆盖决策时钟。

| 方法/路径 | 作用 |
| --- | --- |
| `GET /` | 值班员看板（HTML/JS，零依赖） |
| `GET /api/health` | 健康、逻辑钟、已载配置 |
| `GET /api/state?now=` | 完整看板（水量/机位/批次/冲突）+ 端点 |
| `GET /api/board`、`/api/analysis` | 同看板 |
| `GET /api/report` | 中文文本对账报告 |
| `GET /api/availability?now=` | 各机位下一桶时刻与批次最早建议 |
| `GET /api/devices` | 设备表、端点、最近寄存器 |
| `POST /api/devices/poll` | 轮询全部台架 read 并入账 |
| `POST /api/devices/:id/command` | 真实 TCP 指令 `{operation:read|write|observe|restart,tick,values,id}`，回包入账 |
| `POST /api/batches` | 录入新批衣物 `{id,at,slots,start,drainLiters,rinseOnly}` |
| `POST /api/observations` | 录入现场观测行 |
| `POST /api/cycles/start` | 发出洗程开始确认（`dispatch:true` 同时 write 真实台架） |
| `POST /api/drains/confirm` | 放水确认 `{device,drainNo,stage,edge,liters,at}`，可闭合排水号 |
| `POST /api/deliveries` | 交付 `{batchId,scope:partial|full,force}`，出具完成凭证 |
| `GET /api/certificates[?batchId=]`、`GET /api/certificates/:id` | 完成凭证查询 |
| `GET /api/ledger?kind=observation|batch|reservation|start|drain|delivery|certificate|action|reschedule|profile` | 三类确认与全部事件各自可查 |
| `POST /api/actions/analyze` | 处置影响 dry-run |
| `POST /api/actions/apply` | 执行处置并落改期记录（可带 `cascade`） |
| `GET /api/profiles`、`POST /api/profiles/load` | 多套排水槽配置（`{path:'data/site.alt.json'}` 或内联 `config`） |
| `POST /api/clock` | 推进服务逻辑钟 |

## 5. 代码结构

```text
bench/device.mjs            合成设备 TCP 台架（协议实现，原有）
data/site.json              主场地/水文配置（含 scheduleModel/risers）
data/site.alt.json          另一套排水槽配置
data/shift.json             交班原始观测 + 来件/预约种子
server/legacy.mjs           旧款 20 字节帧编解码/校验
server/device-client.mjs    两代协议 TCP 客户端（短连接命令）
server/clock.mjs            uint16 时钟回绕展开与对照校准
server/ledger.mjs           只增台账（事件类别 + 可选 JSONL 持久化）
server/domain.mjs           证据分组、水量对账、桶容量/槽平衡、调度、冲突、处置影响、交付资格（纯函数）
server/service.mjs          LaundryService 编排：播种、入账、台架指令、开始/放水/交付/处置/配置
server/http.mjs             零依赖 HTTP API
server/report.mjs           中文报告渲染
server/server.mjs           CLI 入口（服务/报告/--spawn/--config）
server/public/index.html    值班员看板
index.mjs                   库入口
test/bench.test.mjs         台架协议测试（原有 5 项）
test/service.test.mjs       领域规则 + HTTP + 真实 TCP 端到端（6 项）
```

### 交班场景的确定性结论（now=83s，主配置）

- 证据去重后：排水组 3（east #203 15L 已闭合 9→20s；east #206 8L spin 自 76s 起未闭合；spare #411 9L 自 45s 起未闭合）；中继 `east/1/1` 重放 1 条。
- 共用槽表计已排出 44L（west boot1 26 + west boot2 3 + east #203 15），另有 #206 的 8L 起报；最近液位 @57s 为 17–22L、阀向有效；@34s 曾出现 25–30L + 阀向备用（回流风险 ≤6L）。
- 机位：west 断线恢复待对账（family-old 可先做**部分交付**并已能出凭证，整批需对账后交付）；east/spare 约 90s 可接下一桶。
- 朴素排班冲突：east 上 family-east@44 与 family-new@65 重叠；west 上 family-east@70 与 family-wait@72 仅隔 2s；spare 上 family-wait@41 与 family-new@96 重叠；shared 立管 60–110s 同分钟冲顶超限；spare 挪机存在牺牲 family-wait 最后回冲的取舍。
- 建议路径由 `/api/actions/*` 与看板给出：对 family-old 先部分交付；对 family-new 优先 east@90 或走 move/delay 并带 cascade 保护 family-wait 的回冲；family-wait 若晚于 74s 续洗必须带 9L 回冲。
