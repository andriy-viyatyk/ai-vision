/** Line breaks of every kind, with the white space around them. */
const LINE_BREAKS = /\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g;

/**
 * Text for one line of a hint, a list or an event. Such a text often comes from data (a title, a
 * remote), and a line break in it would start a line that looks like one of the host's own.
 */
export function oneLine(text: string): string {
    return String(text).replace(LINE_BREAKS, " ").trim();
}

/** `text` with at most `limit` characters; a cut one ends in `...`. */
export function clip(text: string, limit: number): string {
    return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

/** Names in a row, each on one line and at most 60 characters: as many as fit in `room`, then how many more there are. */
export function nameList(names: readonly string[], room: number): string {
    const shown: string[] = [];
    let left = room;
    for (const name of names) {
        const text = clip(oneLine(name), 60);
        left -= text.length + 2;
        if (left < 0 && shown.length > 0) break;
        shown.push(text);
    }
    const rest = names.length - shown.length;
    return shown.join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

/** `text` with a period at its end when it has none. */
export function sentence(text: string): string {
    return /[.!?…]$/.test(text) ? text : `${text}.`;
}

/** ` [written by the page]` for the texts of a node with an `origin`, else nothing. */
export function originMark(origin: string | undefined): string {
    return origin ? ` [written by the ${oneLine(origin)}]` : "";
}
