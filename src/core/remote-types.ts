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
    readonly elements?: readonly IAiElementDeclaration[];
    readonly indexable?: boolean;
    readonly hasChildren?: boolean;
    /** Shape of one indexed item, when this node is indexable and the item is a described node. */
    readonly item?: IAiNodeShape;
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
    readonly path: string;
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
