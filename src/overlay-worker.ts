import { parentPort, workerData } from 'node:worker_threads'
import { OverlayApplier } from './overlay-applier'
import { documentWork } from './utils/documentWork'

try {
  const result = new OverlayApplier().apply(
    workerData.target,
    workerData.overlay,
    workerData.workLimit,
  )
  // Bound the expanded result in the worker before cloning it back to the server.
  documentWork(result, workerData.workLimit, 'OpenAPI overlay result')
  parentPort!.postMessage({ result })
} catch (error) {
  parentPort!.postMessage({
    error: error instanceof Error ? error.message.slice(0, 512) : 'Overlay failed',
  })
}
