export * from "./types.js";
export * from "./resolver.js";
export * from "./path-parser.js";
export * from "./hint.js";
export * from "./help-search.js";
export * from "./member-suggestion.js";
export { DEFAULT_MAX_LENGTH, shapeResult } from "./result-shaper.js";
export type { IShapedResult } from "./result-shaper.js";
export * from "./argument-validation.js";
export * from "./events.js";
export { errCode, errMessage } from "./errors.js";
export * from "./remote-types.js";
export { createRemoteProxy, STALE_REMOTE_SHAPE_MESSAGE } from "./remote-proxy.js";
export type { IRemoteProxyOptions } from "./remote-proxy.js";
export { parseHostSignal, parseRemoteResponse, parseRemoteShape, REMOTE_LIMITS } from "./remote-intake.js";
export { resolveTimeoutMs } from "./timeout.js";

export const AI_VISION_SCHEMA_VERSION = 1;
export { AI_VISION_VERSION } from "./version.generated.js";
