// 库入口：便于测试与外部脚本直接复用受理服务的核心能力。
export { LaundryService, DeliveryEvidenceError, startInProcessBenches, DEFAULT_SITE, DEFAULT_SHIFT, DEFAULT_ENDPOINTS } from './server/service.mjs'
export { Ledger } from './server/ledger.mjs'
export {
  normalizeProfile,
  groupEvidence,
  buildParcels,
  reconcileTank,
  computeBoard,
  evaluateProposal,
  findNextBucket,
  analyzeAction,
  assessDelivery,
  programSegments,
  bucketLoads,
  analyzeRiserCapacity,
  simulateTankLevel,
  detectSpareTradeoff,
  estimateDrainDuration,
  STAGE_NAMES,
} from './server/domain.mjs'
export { sendDeviceCommand, readDevice, pollDevices } from './server/device-client.mjs'
export { encodeLegacyRequest, decodeLegacyFrame, FRAME_SIZE } from './server/legacy.mjs'
export { createHttpServer } from './server/http.mjs'
export { renderTextReport } from './server/report.mjs'
