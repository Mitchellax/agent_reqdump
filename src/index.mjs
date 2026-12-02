// agent_reqdump public API.

export { zstdDecompressAll, iterZstdFrames, isZstd } from './zstd-frames.mjs';
export { readZip } from './zip.mjs';
export { resolveDshHome, projectKey, listSessionFiles, findSessionFile, readLogHeader, CURRENT_FORMAT_VERSION } from './dsh/locate.mjs';
export { loadLogFile, loadLogBuffer, loadLogZip, parseLogText } from './dsh/log.mjs';
export { extractRequests, scanSession, recordForStep, stepSummary, selectRecords } from './dsh/extract.mjs';
export { searchLog, verdict } from './dsh/search.mjs';
export { SurfaceProjector, normalizeSurfaceNode, streamOutcome } from './dsh/surface.mjs';
export { readProfile, routeFor, parseYamlSubset } from './dsh/profile.mjs';
export { buildWire, endpoint, toAnthropicMessages, toOpenAiChat } from './wire/index.mjs';
export { detectCompat } from './wire/openai-chat.mjs';
export { snippets, replayHeaders } from './wire/replay.mjs';
export { defaultStore, detectKind, importSession, listImports, readManifest, findImported, attachmentResolver, candidatesIn } from './store.mjs';
