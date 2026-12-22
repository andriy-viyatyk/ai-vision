import { errMessage, getAiVision, REMOTE_LIMITS } from "../core/index.js";
import { isSensitive } from "../core/approval.js";
import { isCollection, readItem, readMember } from "../core/node-access.js";
import type {
    IAiElementDeclaration,
    IAiMember,
    IAiMemberShape,
    IAiNodeShape,
    IAiVisionDescriptor,
} from "../core/index.js";

/**
 * Writes the shape of a node: what its descriptor declares, and the same for the nodes that its members hold.
 *
 * A model can be larger than any shape, or endless: a wrapper that is made anew for each access is never the same
 * object, so `node.parent.child.parent…` does not look like a cycle. The nodes nearest to the start are therefore written
 * first, and at a limit the rest is left out. A host asks for a node that is not in the shape when a path gets there
 * (`IAiRemoteRequest.nodes`).
 */

export interface IShapeLimits {
    /** Levels of nested nodes. */
    readonly depth: number;
    readonly nodes: number;
}

/** The whole model, at `describe()`. A host accepts no more levels, and `REMOTE_LIMITS.entries`. */
export const MODEL_LIMITS: IShapeLimits = { depth: REMOTE_LIMITS.depth, nodes: 500 };
/** One node, while a host waits for it: enough for its first hint and the steps after it. */
export const NODE_LIMITS: IShapeLimits = { depth: 3, nodes: 30 };

type Warn = (message: string) => void;
type Writable<T> = { -readonly [Key in keyof T]: T[Key] };

/** The nodes around the one that is written. A member that leads back to one of them is not written again. */
interface Above {
    readonly node: unknown;
    readonly identity?: string;
    readonly above?: Above;
}

interface Task {
    readonly node: unknown;
    readonly descriptor: IAiVisionDescriptor;
    readonly above?: Above;
    readonly depth: number;
    /** For a warning. */
    readonly path: string;
    readonly put: (shape: IAiNodeShape) => void;
}

/**
 * @param passed the nodes that led here, when the shape is not that of the root.
 * @param onLimit gets the path of the first node that is left out.
 */
export function writeShape(
    node: unknown,
    descriptor: IAiVisionDescriptor,
    limits: IShapeLimits,
    onWarning: Warn,
    { passed = [], onLimit }: { readonly passed?: readonly unknown[]; readonly onLimit?: (path: string) => void } = {},
): IAiNodeShape {
    let root: IAiNodeShape | undefined;
    let above: Above | undefined;
    for (const value of passed) {
        const passedBy = value === node ? undefined : getAiVision(value);
        if (passedBy) above = { node: value, ...identityOf(passedBy), above };
    }
    const tasks: Task[] = [{ node, descriptor, above, depth: 1, path: "", put: shape => { root = shape; } }];
    let entries = 0;
    let nodes = 0;
    for (let at = 0; at < tasks.length; at++) {
        const task = tasks[at];
        try {
            const size = 1 + task.descriptor.members.length + (task.descriptor.elements?.length ?? 0);
            const fits = task.depth <= limits.depth && nodes < limits.nodes && entries + size <= REMOTE_LIMITS.entries;
            if (at > 0 && !fits) {
                onLimit?.(task.path);
                onLimit = undefined;
                continue;
            }
            nodes++;
            entries += size;
            task.put(writeNode(task, next => tasks.push(next), onWarning));
        } catch (error) {
            if (at === 0) throw error;
            onWarning(`Skipping AiVision node "${task.path}": ${errMessage(error)}`);
        }
    }
    return root!; // the first task has put it
}

function writeNode(task: Task, add: (next: Task) => void, onWarning: Warn): IAiNodeShape {
    const { node, descriptor, path } = task;
    const inside: Above = { node, ...identityOf(descriptor), above: task.above };
    /** Adds the node `value` below this one, unless it is around it. */
    const nest = (value: unknown, at: string, put: Task["put"]): boolean => {
        const found = getAiVision(value);
        if (!found) {
            // An async getter or index(): nobody waits here, and its failure must not stop the process.
            if (value instanceof Promise) value.catch(() => undefined);
            return false;
        }
        if (isAbove(value, found, inside)) {
            onWarning(`Skipping cyclic AiVision node "${at}".`);
            return false;
        }
        add({ node: value, descriptor: found, above: inside, depth: task.depth + 1, path: at, put });
        return true;
    };
    const nestItem = (list: unknown, of: IAiVisionDescriptor, at: string, put: Task["put"]): void => {
        // This probe is why descriptor.index() must be a cheap, side-effect-free lookup.
        try {
            nest(readItem(list, of, 0), `${at}[0]`, put);
        } catch (error) {
            onWarning(`Could not probe an indexed AiVision item for ${of.kind}: ${errMessage(error)}`);
        }
    };

    const members: IAiMemberShape[] = [];
    for (const member of descriptor.members) {
        const at = path ? `${path}.${member.name}` : member.name;
        try {
            const shape: Writable<IAiMemberShape> = memberShape(member);
            // Nobody was asked about reading a member with a caution, and for a host its value is data.
            if ((member.node === true || member.indexable === true) && !isSensitive("read", member)) {
                const value = readMember(node, descriptor, member.name);
                const isNested = member.node === true && nest(value, at, nested => { shape.node = nested; });
                // The shape of a node has the shape of its items.
                const list = member.indexable === true && !isNested ? getAiVision(value) : undefined;
                if (list && hasItems(value, list)) nestItem(value, list, at, item => { shape.item = item; });
            }
            members.push(shape);
        } catch (error) {
            onWarning(`Skipping AiVision member "${member.name}" while describing it: ${errMessage(error)}`);
        }
    }

    const help = resolveHelp(descriptor, onWarning);
    const indexable = hasItems(node, descriptor);
    const { childrenLimit, groups, elements } = descriptor;
    const shape: Writable<IAiNodeShape> = {
        kind: descriptor.kind,
        summary: descriptor.summary,
        ...(descriptor.overview !== undefined ? { overview: descriptor.overview } : {}),
        ...(help !== undefined ? { help } : {}),
        members,
        ...(groups?.length ? { groups: groups.map(({ key, title }) => ({ key, title })) } : {}),
        ...(childrenLimit === Infinity ? { childrenLimit: null } : Number.isFinite(childrenLimit) ? { childrenLimit } : {}),
        ...(descriptor.childrenMore !== undefined ? { childrenMore: descriptor.childrenMore } : {}),
        ...(elements ? { elements: elements.map(copyElement) } : {}),
        ...(indexable ? { indexable: true } : {}),
        ...(descriptor.children ? { hasChildren: true } : {}),
    };
    if (indexable) nestItem(node, descriptor, path, item => { shape.item = item; });
    return shape;
}

function hasItems(node: unknown, descriptor: IAiVisionDescriptor): boolean {
    return descriptor.index !== undefined || isCollection(node);
}

function identityOf(descriptor: IAiVisionDescriptor): { readonly identity?: string } {
    try {
        const identity = descriptor.identity?.();
        return identity === undefined ? {} : { identity: `${descriptor.kind} ${identity}` };
    } catch {
        return {};
    }
}

function isAbove(value: unknown, descriptor: IAiVisionDescriptor, start: Above): boolean {
    const { identity } = identityOf(descriptor);
    for (let around: Above | undefined = start; around; around = around.above) {
        if (around.node === value || (identity !== undefined && around.identity === identity)) return true;
    }
    return false;
}

function memberShape(member: IAiMember): IAiMemberShape {
    return {
        name: member.name,
        kind: member.kind,
        summary: member.summary,
        ...(member.signature !== undefined ? { signature: member.signature } : {}),
        ...(member.caution !== undefined ? { caution: member.caution } : {}),
        ...(member.writable !== undefined ? { writable: member.writable } : {}),
        ...(member.hidden === true ? { hidden: true } : {}),
        ...(typeof member.help === "string" && member.help ? { help: member.help } : {}),
        ...(typeof member.group === "string" && member.group ? { group: member.group } : {}),
        ...(member.indexable !== undefined ? { indexable: member.indexable } : {}),
        ...(member.timeoutMs !== undefined ? { timeoutMs: member.timeoutMs } : {}),
    };
}

function copyElement(element: IAiElementDeclaration): IAiElementDeclaration {
    return {
        name: element.name,
        purpose: element.purpose,
        ...(element.where !== undefined ? { where: element.where } : {}),
        ...(element.selector !== undefined ? { selector: element.selector } : {}),
        ...(element.reveal !== undefined ? { reveal: { ...element.reveal } } : {}),
    };
}

function resolveHelp(descriptor: IAiVisionDescriptor, onWarning: Warn): string | undefined {
    try {
        return typeof descriptor.help === "function" ? descriptor.help() : descriptor.help;
    } catch (error) {
        onWarning(`Could not resolve AiVision help for ${descriptor.kind}: ${errMessage(error)}`);
        return undefined;
    }
}
