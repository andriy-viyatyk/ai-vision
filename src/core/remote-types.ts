import type { IAiElementDeclaration, IAiMember, IAiMemberGroup } from "./types.js";

export interface IAiVisionShape {
    readonly schemaVersion: number;
    readonly root: IAiNodeShape;
    /** The remote answers `IAiRemoteRequest.nodes`. A host that leaves this out gets no `node` in an answer. Added in 2.0. */
    readonly nodes?: boolean;
}

export interface IAiNodeShape {
    readonly kind: string;
    readonly summary: string;
    readonly overview?: string;
    readonly help?: string;
    readonly members: readonly IAiMemberShape[];
    /** Titles of shared member groups (`IAiVisionDescriptor.groups`). Optional; added in 1.6. */
    readonly groups?: readonly IAiMemberGroup[];
    /** `IAiVisionDescriptor.childrenLimit`; `Infinity` does not survive JSON, so send `null` for "list all". Added in 1.6. */
    readonly childrenLimit?: number | null;
    /** `IAiVisionDescriptor.childrenMore`. Added in 1.6. */
    readonly childrenMore?: string;
    readonly elements?: readonly IAiElementShape[];
    readonly indexable?: boolean;
    readonly hasChildren?: boolean;
    /** Shape of the first indexed item, when it is a described node. The others may differ (`IAiVisionShape.nodes`). */
    readonly item?: IAiNodeShape;
}

export interface IAiElementShape extends IAiElementDeclaration {
    /** The view of the remote that shows the element, for a host whose remotes have several. */
    readonly view?: string;
}

export interface IAiMemberShape extends Omit<IAiMember, "node"> {
    readonly node?: IAiNodeShape;
    /** As `IAiNodeShape.item`, when this member is indexable and has no `node`. */
    readonly item?: IAiNodeShape;
}

export type AiRemoteAction =
    | "ai:get"
    | "ai:set"
    | "ai:invoke"
    | "ai:children"
    | "ai:elements"
    | "ai:highlight";

export interface IAiRemoteRequest {
    readonly action: AiRemoteAction;
    /** The member the request is about. Every member a request reads, writes or calls is named here. */
    readonly path: string;
    /**
     * `ai:get` and `ai:invoke`: keys to follow inside the value that `path` gives, e.g. `[2500, "title"]`.
     * They only read what a read of that value shows. Added in 1.7; an older remote ignores them and
     * answers with the whole value.
     */
    readonly into?: readonly (string | number)[];
    /**
     * `ai:get`: the host can go on from a node. When the value, or one on the way along `into`, is a described node, the
     * answer is its shape (`node`) and not what a read of it shows. Added in 2.0.
     */
    readonly nodes?: boolean;
    readonly args?: readonly unknown[];
    readonly value?: unknown;
    /** Without it, as from a host of 1.x, a cut list in the answer has a mark at its end. */
    readonly maxLength?: number;
    readonly timeoutMs?: number;
    readonly view?: string;
    readonly name?: string;
    readonly message?: string;
}

export type IAiRemoteResponse =
    | {
        readonly ok: true;
        readonly result?: unknown;
        /**
         * How many keys of the request's `into` were followed; `result` is what is there. Fewer than
         * asked: the next key does not exist, and `missing` says why. Absent: `into` was not looked
         * at, and `result` is the whole value of `path`.
         */
        readonly into?: number;
        /** In place of `result`, when a key of `into` does not exist: what is there instead. Added in 2.0. */
        readonly missing?: string;
        /**
         * Answers `nodes`. A shape, in place of `result`: the value of `path`, after the first `into` keys, is this node.
         * `null`: there is no node, and the rest of the answer is as without `nodes`. Added in 2.0.
         */
        readonly node?: IAiNodeShape | null;
        readonly truncated?: boolean;
        readonly totalLength?: number;
        readonly shown?: number;
        readonly total?: number;
    }
    | {
        readonly ok: false;
        readonly error: string;
        /** The thrown error's own string `code`, when it had one. */
        readonly code?: string;
    };
