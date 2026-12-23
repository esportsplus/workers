// Visited containers are kept in an array and searched linearly up to this many, then moved to a Set: most
// payloads hold a handful of containers, where allocating and hashing into a Set costs more than the walk.
const VISITED_ARRAY_LIMIT = 16;


let arrayProto = Array.prototype as object,
    objectProto = Object.prototype as object;


function hasOnlyPrimitiveValues(obj: Record<string, unknown>): boolean {
    for (let key in obj) {
        let v = obj[key];

        if (typeof v === 'object' && v && !ArrayBuffer.isView(v)) {
            return false;
        }
    }

    return true;
}

function isAllPrimitive(arr: unknown[]): boolean {
    for (let i = 0, n = arr.length; i < n; i++) {
        let v = arr[i];

        if (typeof v === 'object' && v && !ArrayBuffer.isView(v)) {
            return false;
        }
    }

    return true;
}

function isTransferable(v: object): boolean {
    return v instanceof ArrayBuffer ||
        v instanceof MessagePort ||
        (typeof AudioData !== 'undefined' && v instanceof AudioData) ||
        (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) ||
        (typeof MediaSourceHandle !== 'undefined' && v instanceof MediaSourceHandle) ||
        (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas) ||
        (typeof RTCDataChannel !== 'undefined' && v instanceof RTCDataChannel) ||
        (typeof ReadableStream !== 'undefined' && v instanceof ReadableStream) ||
        (typeof TransformStream !== 'undefined' && v instanceof TransformStream) ||
        (typeof VideoFrame !== 'undefined' && v instanceof VideoFrame) ||
        (typeof WritableStream !== 'undefined' && v instanceof WritableStream);
}

function dedupe(values: Transferable[]): Transferable[] {
    if (values.length > VISITED_ARRAY_LIMIT) {
        return Array.from(new Set(values));
    }

    return values.filter((value, i) => values.indexOf(value) === i);
}

// Files `child` under `result` or `stack`. `known` is the prototype of the last container that was not
// transferable: with the array/plain-object check it spares runs of same-typed objects (class instances) the
// instanceof chain. The caller keeps it per walk only, since transferable globals can be defined later.
function visit(child: object, known: object | null, result: Transferable[], stack: object[]): object | null {
    let proto = Object.getPrototypeOf(child) as object | null;

    if (proto !== objectProto && proto !== arrayProto && proto !== known) {
        if (isTransferable(child)) {
            result.push(child as Transferable);
            return known;
        }

        known = proto;
    }

    stack.push(child);

    return known;
}

function collectTransferables(value: unknown): Transferable[] {
    // Primitives (null, undefined, boolean, number, string, bigint, symbol) hold nothing. Typed arrays /
    // DataView / Node Buffer are structured-cloned as leaves (their backing buffer is NOT auto-transferred —
    // callers may hold other views on it), so treat them as leaves and never enumerate their indices.
    if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) {
        return [];
    }

    // Fast-path: shallow primitive-only arrays and plain objects (most arguments, results and events)
    if (Array.isArray(value)) {
        if (isAllPrimitive(value)) {
            return [];
        }
    }
    else {
        let proto = Object.getPrototypeOf(value) as object | null;

        if (proto === objectProto || proto === null) {
            if (hasOnlyPrimitiveValues(value as Record<string, unknown>)) {
                return [];
            }
        }
        else if (isTransferable(value)) {
            return [value as Transferable];
        }
    }

    let known: object | null = null,
        result: Transferable[] = [],
        seen: object[] = [],
        seenSet: Set<object> | null = null,
        stack: object[] = [value];

    while (stack.length > 0) {
        let current = stack.pop() as object;

        if (seenSet !== null) {
            let size = seenSet.size;

            if (seenSet.add(current).size === size) {
                continue;
            }
        }
        else if (seen.includes(current)) {
            continue;
        }
        else if (seen.push(current) === VISITED_ARRAY_LIMIT) {
            seenSet = new Set(seen);
        }

        if (Array.isArray(current)) {
            for (let i = 0, n = current.length; i < n; i++) {
                let child = current[i];

                if (typeof child === 'object' && child && !ArrayBuffer.isView(child)) {
                    known = visit(child, known, result, stack);
                }
            }
        }
        else {
            for (let key in current) {
                let child = (current as Record<string, unknown>)[key];

                if (typeof child === 'object' && child && !ArrayBuffer.isView(child)) {
                    known = visit(child, known, result, stack);
                }
            }
        }
    }

    return result.length > 1 ? dedupe(result) : result;
}


export { collectTransferables };
