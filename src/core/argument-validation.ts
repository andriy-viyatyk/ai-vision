/**
 * Shared validation for positional AiVision call arguments.
 *
 * This module is deliberately process-neutral: call resolvers in any process can use
 * the same error contract without importing application code.
 */

export type ArgumentType = "string" | "number" | "boolean" | "object" | "array" | "function";

/** Longest text of one value in a message; the rest is given as a length. */
const MAX_VALUE_TEXT = 120;
/** Longest list of valid values in a message; the rest is counted. */
const MAX_CHOICES_TEXT = 1_500;

type ChoiceProvider = readonly unknown[] | (() => readonly unknown[]);

export interface ArgumentRule<T = unknown> {
    /** Type-only marker used to preserve the validated tuple's result types. */
    readonly valueType?: T;
    readonly name: string;
    readonly usage: string;
    readonly required?: boolean;
    /** Treat `null` like an argument that was not given: JSON has no other way to skip one. Default: only when the
     *  argument is optional. A `null` among `choices` is a value. */
    readonly nullIsMissing?: boolean;
    readonly type?: ArgumentType;
    readonly minimum?: number;
    readonly elementType?: ArgumentType;
    /** The values that are accepted. When the list is empty, none is. */
    readonly choices?: ChoiceProvider;
    readonly expectedType?: ArgumentType;
    readonly validValuesPath?: string;
    readonly valueLabel?: string;
}

export interface ArgumentValidationOptions {
    readonly maxArgs?: number;
}

export class ArgumentValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ArgumentValidationError";
    }
}

type ValidatedArguments<Rules extends readonly ArgumentRule<unknown>[]> = {
    [Index in keyof Rules]: Rules[Index] extends ArgumentRule<infer Value> ? Value : never;
};

interface RuleOptions {
    /** Default `true`. An optional argument is `undefined` when it is not given or `null`. */
    readonly required?: boolean;
}

/** The type of an argument under these options: `undefined` is part of it unless the argument is required. */
type Given<T, Options extends RuleOptions> = Options extends { readonly required: true }
    ? T
    : "required" extends keyof Options ? T | undefined : T;

interface ChoiceRuleOptions extends RuleOptions {
    readonly expectedType?: ArgumentType;
    readonly validValuesPath?: string;
}

export function stringRule<const Options extends RuleOptions = { required: true }>(
    name: string,
    usage: string,
    options?: Options,
): ArgumentRule<Given<string, Options>> {
    return {
        name,
        usage,
        type: "string",
        required: options?.required ?? true,
        nullIsMissing: true,
    };
}

export function numberRule<const Options extends RuleOptions & { readonly minimum?: number } = { required: true }>(
    name: string,
    usage: string,
    options?: Options,
): ArgumentRule<Given<number, Options>> {
    return {
        name,
        usage,
        type: "number",
        required: options?.required ?? true,
        ...(options?.minimum !== undefined ? { minimum: options.minimum } : {}),
    };
}

export function valueRule(
    name = "value",
    usage = "method(value)",
): ArgumentRule<unknown> {
    return { name, usage, required: true, nullIsMissing: false };
}

export function choiceRule<T, const Options extends ChoiceRuleOptions = { required: true }>(
    name: string,
    choices: readonly T[] | (() => readonly T[]),
    usage: string,
    options?: Options,
): ArgumentRule<Given<T, Options>> {
    return {
        name,
        usage,
        required: options?.required ?? true,
        choices,
        ...(options?.expectedType !== undefined ? { expectedType: options.expectedType } : {}),
        ...(options?.validValuesPath !== undefined ? { validValuesPath: options.validValuesPath } : {}),
    };
}

export function arrayOfChoicesRule<T, const Options extends ChoiceRuleOptions = { required: true }>(
    name: string,
    choices: readonly T[] | (() => readonly T[]),
    usage: string,
    options?: Options,
): ArgumentRule<Given<T[], Options>> {
    return {
        name,
        usage,
        required: options?.required ?? true,
        type: "array",
        elementType: options?.expectedType ?? "string",
        choices,
        ...(options?.validValuesPath !== undefined ? { validValuesPath: options.validValuesPath } : {}),
    };
}

export function validateCallArguments<const Rules extends readonly ArgumentRule<unknown>[]>(
    callName: string,
    args: readonly unknown[],
    rules: Rules,
    options: ArgumentValidationOptions = {},
): ValidatedArguments<Rules> {
    if (options.maxArgs !== undefined && args.length > options.maxArgs) {
        const exampleRule = rules[Math.min(options.maxArgs, rules.length) - 1];
        const example = exampleRule?.usage ?? `${callName}()`;
        throw new ArgumentValidationError(
            `Invalid call to ${callName}: received ${args.length} arguments ${formatValue(args)} `
            + `(array; types: ${args.map(runtimeType).join(", ") || "none"}). `
            + `Expected at most ${options.maxArgs} arguments. Example: ${example}`,
        );
    }

    const given: unknown[] = [];
    for (let index = 0; index < rules.length; index++) {
        const rule = rules[index];
        const value = args[index];
        const isMissing = value === undefined || (value === null && isNullMissing(rule));
        given.push(isMissing ? undefined : value);
        if (isMissing) {
            if (rule.required !== false) {
                throw new ArgumentValidationError(
                    `Argument "${rule.name}" for ${callName} is required; received `
                    + `${formatValue(value)} (${runtimeType(value)}). Example: ${rule.usage}`,
                );
            }
            continue;
        }

        const actualType = runtimeType(value);
        const expectedType = rule.expectedType ?? rule.type;
        if (expectedType && actualType !== expectedType) {
            throw invalidArgument(
                callName,
                rule,
                value,
                `expected ${expectedTypeDescription(rule)}${formatChoiceSuffix(rule)}`,
            );
        }

        if (rule.elementType && Array.isArray(value)) {
            for (let elementIndex = 0; elementIndex < value.length; elementIndex++) {
                const element = value[elementIndex];
                if (runtimeType(element) !== rule.elementType) {
                    throw invalidArgument(
                        callName,
                        { ...rule, name: `${rule.name}[${elementIndex}]` },
                        element,
                        `expected ${rule.elementType}${formatChoiceSuffix(rule)}`,
                    );
                }
            }
        }

        if (rule.minimum !== undefined && typeof value === "number" && value < rule.minimum) {
            throw invalidArgument(
                callName,
                rule,
                value,
                `expected a number at least ${rule.minimum}`,
            );
        }

        const choices = rule.choices ? getChoices(rule.choices) : undefined;
        const choiceValues = choices && Array.isArray(value) && rule.elementType ? value : [value];
        const invalidChoiceIndex = choices
            ? choiceValues.findIndex(choiceValue => !choices.some(choice => choice === choiceValue))
            : -1;
        if (choices && invalidChoiceIndex !== -1) {
            const invalidValue = choiceValues[invalidChoiceIndex];
            const invalidRule = Array.isArray(value) && rule.elementType
                ? { ...rule, name: `${rule.name}[${invalidChoiceIndex}]` }
                : rule;
            throw invalidArgument(
                callName,
                invalidRule,
                invalidValue,
                choices.length === 0
                    ? `the list of valid ${rule.valueLabel ?? rule.name} values is empty now`
                    : `expected one of the current ${rule.valueLabel ?? rule.name} values; valid values: ${formatChoices(choices, rule.validValuesPath)}`,
            );
        }
    }

    return given as ValidatedArguments<Rules>;
}

function isNullMissing(rule: ArgumentRule<unknown>): boolean {
    return (rule.nullIsMissing ?? rule.required === false)
        && !(rule.choices && getChoices(rule.choices).includes(null));
}

/** Format a non-fatal warning for supplying arguments to a property read. */
export function noArgumentsWarning(
    propertyName: string,
    args: readonly unknown[],
    usage = propertyName,
): string {
    return `Property "${propertyName}" takes no arguments; received ${formatValue(args)} `
        + `(${runtimeType(args)}). Read it without arguments. Example: ${usage}`;
}

export function runtimeType(value: unknown): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

function invalidArgument(
    callName: string,
    rule: ArgumentRule<unknown>,
    value: unknown,
    reason: string,
): ArgumentValidationError {
    return new ArgumentValidationError(
        `Invalid argument "${rule.name}" for ${callName}: received ${formatValue(value)} `
        + `(${runtimeType(value)}); ${reason}. Example: ${rule.usage}`,
    );
}

function expectedTypeDescription(rule: ArgumentRule<unknown>): string {
    return rule.elementType && rule.type === "array"
        ? `array of ${rule.elementType}s`
        : rule.expectedType ?? rule.type ?? "the expected type";
}

function formatChoiceSuffix(rule: ArgumentRule<unknown>): string {
    if (!rule.choices) return "";
    return `; valid values: ${formatChoices(getChoices(rule.choices), rule.validValuesPath)}`;
}

function getChoices(provider: ChoiceProvider): readonly unknown[] {
    return typeof provider === "function" ? provider() : provider;
}

function formatChoices(choices: readonly unknown[], validValuesPath: string | undefined): string {
    if (choices.length === 0) return "(none)";
    if (choices.length > 12 && validValuesPath) return `read ${validValuesPath}`;
    let text = "";
    for (let index = 0; index < choices.length; index++) {
        const choice = formatValue(choices[index]);
        if (index > 0 && text.length + choice.length > MAX_CHOICES_TEXT) {
            return `${text}, … +${choices.length - index} more`;
        }
        text += index > 0 ? `, ${choice}` : choice;
    }
    return text;
}

/** A value as it appears in a message: enough to recognize it, never the whole of a long one. */
function formatValue(value: unknown): string {
    const text = serializeValue(value);
    return text.length > MAX_VALUE_TEXT
        ? `${text.slice(0, MAX_VALUE_TEXT)}… [${text.length} characters]`
        : text;
}

function serializeValue(value: unknown): string {
    if (value === undefined) return "undefined";
    if (typeof value === "string") return JSON.stringify(value);
    try {
        const serialized = JSON.stringify(value);
        if (serialized !== undefined) return serialized;
    } catch {
        // Fall through to String for circular or otherwise non-serializable values.
    }
    try {
        return String(value);
    } catch {
        return "<unformattable value>";
    }
}


