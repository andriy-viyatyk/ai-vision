import type { CallAction, IApprovalOptions, IApprovalRequest, IPlannedEffect } from "./approval.js";
import { errMessage, PathError } from "./errors.js";
import type { CallErrorReason } from "./errors.js";
import { formatPath } from "./path-parser.js";
import { carryOut, hasValue, planRequest } from "./request.js";
import type { ICallRequest } from "./resolver.js";
import { Walk } from "./walk.js";
import type { Step } from "./walk.js";

/** What a request would do, as far as it can be known before it runs. */
export interface ICallClass {
    /**
     * The most that the request can do. `read`: it calls and assigns nothing. When a part of the path cannot be
     * seen, or the request would fail as things are, the way it is written decides, so a call is never a `read`. (One that
     * can never run, with an invalid path or contradicting arguments, is a `read`.)
     */
    readonly action: CallAction;
    /** True when an approval hook would be asked; its first question is then `first`. */
    readonly asks: boolean;
    /** The first thing on the path that an approval hook is asked about, as the hook gets it. When there is none, the
     *  read at the end. Absent when the path ends in something else (`$help`, a method that is only named), and on an error. */
    readonly first?: IApprovalRequest;
    /** The rest of the path behind `first`. **What is there is not known:** it depends on what `first` returns. */
    readonly unseen?: string;
    /** The request would fail with this message. */
    readonly error?: string;
    readonly reason?: CallErrorReason;
}

/**
 * Says what `resolveCall` would do with a request: only read, call a method, or assign, and with which member. Nothing is
 * called or assigned, and no member with a `caution` is read. Only the plain properties and items on the way are, not the value
 * at the end. It is a forecast: the app may change before the call. To decide about the call itself, use `approve` of `resolveCall`.
 */
export async function classifyCall(root: unknown, request: ICallRequest, options: Pick<IApprovalOptions, "approveReads"> = {}): Promise<ICallClass> {
    const plan = planRequest(request);
    if ("error" in plan) return { action: "read", asks: false, ...plan };

    const stop = new PathError("Stopped in front of it.", "denied");
    let first: IApprovalRequest | undefined;
    let asks = false;
    const meet = (effect: IPlannedEffect): boolean => {
        first = effect.describe();
        asks = effect.sensitive || !!options.approveReads;
        // A child that is only listed may be a method. With `args`, its value has to be looked at.
        const mayBeMethod = !!request.args && !first.member;
        if (asks || (effect.last && !mayBeMethod)) throw stop;
        return false;
    };
    const walk = new Walk(root, { guard: { meet } });
    try {
        await carryOut(walk, plan);
    } catch (error) {
        if (error !== stop) {
            return {
                action: actionOf(plan.steps, request),
                asks: false,
                error: errMessage(error),
                ...(error instanceof PathError ? { reason: error.reason } : {}),
            };
        }
        const rest = asks ? plan.steps.slice(walk.path.length + 1) : [];
        return {
            action: rest.length ? strongest(first!.action, actionOf(rest, request)) : first!.action,
            asks,
            ...(plan.about && !asks ? {} : { first }),
            ...(rest.length ? { unseen: formatPath(rest) } : {}),
        };
    }
    return { action: "read", asks: false, ...(first && !plan.about && !walk.method ? { first } : {}) };
}

const STRENGTH: readonly CallAction[] = ["read", "call", "write"];

function strongest(a: CallAction, b: CallAction): CallAction {
    return STRENGTH.indexOf(a) > STRENGTH.indexOf(b) ? a : b;
}

/** What these steps do as they are written, when nothing is known about the members. */
function actionOf(steps: readonly Step[], request: ICallRequest): CallAction {
    if (hasValue(request)) return "write";
    const last = steps.at(-1);
    return steps.some(step => step.type === "call") || (request.args && last?.type === "member") ? "call" : "read";
}
