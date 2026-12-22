import type { IAiElementDeclaration, IAiMember, IAiMemberGroup } from "./types.js";

export interface IAiVisionShape {
    readonly schemaVersion: number;
    readonly root: IAiNodeShape;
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
    /** Shape of one indexed item, when this node is indexable and the item is a described node. */
    readonly item?: IAiNodeShape;
}

export interface IAiElementShape extends IAiElementDeclaration {
    /** The view of the remote that shows the element, for a host whose remotes have several. */
    readonly view?: string;
}

export interface IAiMemberShape extends Pick<IAiMember, "name" | "kind" | "summary" | "signature" | "caution" | "writable" | "hidden" | "help" | "group"> {
    readonly indexable?: boolean;
    readonly timeoutMs?: number;
    readonly node?: IAiNodeShape;
    /** Shape of one indexed item, when this member is indexable and the item is a described node. */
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
    readonly args?: readonly unknown[];
    readonly value?: unknown;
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
