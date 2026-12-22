export { DEFAULT_CHILDREN_LIMIT, getAiVision, registerAiVision, registerAiVisionFor } from "./types.js";
export type {
    IAiChild,
    IAiElement,
    IAiElementDeclaration,
    IAiElementReveal,
    IAiMember,
    IAiMemberGroup,
    IAiVisible,
    IAiVisionDescriptor,
} from "./types.js";
export * from "./resolver.js";
export * from "./path-parser.js";
export { childrenCapOf, formatChildren } from "./hint.js";
export type { IAiDescription, IAiDescriptionChild, IChildrenCap, IHint } from "./hint.js";
export * from "./help-search.js";
export { DEFAULT_MAX_LENGTH, shapeResult } from "./result-shaper.js";
export type { IShapedResult } from "./result-shaper.js";
export {
    ArgumentValidationError,
    arrayOfChoicesRule,
    choiceRule,
    numberRule,
    stringRule,
    validateCallArguments,
    valueRule,
} from "./argument-validation.js";
export type { ArgumentRule, ArgumentType, ArgumentValidationOptions } from "./argument-validation.js";
export * from "./events.js";
export { errCode, errMessage } from "./errors.js";
export type { CallErrorReason } from "./errors.js";
export { APPROVAL_TEXT_LIMIT } from "./approval.js";
export type { ApprovalAnswer, ApprovalHook, CallAction, IApprovalOptions, IApprovalRequest } from "./approval.js";
export { classifyCall } from "./classify-call.js";
export type { ICallClass } from "./classify-call.js";
export * from "./remote-types.js";
export { createRemoteProxy, STALE_REMOTE_SHAPE_MESSAGE } from "./remote-proxy.js";
export type { IRemoteProxyOptions } from "./remote-proxy.js";
export { parseHostSignal, parseRemoteResponse, parseRemoteShape, REMOTE_LIMITS } from "./remote-intake.js";
export { formatCallResult } from "./format-result.js";
export type { CallBlockRole, ICallContent, IFormatOptions, IFormattedCall } from "./format-result.js";
export { resolveTimeout, resolveTimeoutMs } from "./timeout.js";
export type { IResolvedTimeout, TimeoutLevel } from "./timeout.js";

export const AI_VISION_SCHEMA_VERSION = 1;
export { AI_VISION_VERSION } from "./version.generated.js";
