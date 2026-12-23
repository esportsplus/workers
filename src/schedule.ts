import { Comparator, PriorityScheduler, Task } from './types';


// Opt a pool into priority scheduling. QUEUED tasks (those waiting for a free worker) dispatch in ascending
// `compare(meta, context)` order — lowest first — instead of FIFO; a task dispatched immediately to an idle
// worker is unaffected (no contention, no ordering needed). `compare` reads the per-task `meta` passed via
// ScheduleOptions against a shared `context`; `pool.context(next)` re-evaluates every queued task against an
// updated context (the streaming case: re-rank pending work as the camera/viewport moves). Meta and Ctx are
// inferred, so `compare` and `meta` are type-checked at the call site. No scheduler => the pool stays FIFO.
const priority = <Meta, Ctx>(
    config: { compare: Comparator<Meta, Ctx>; context: Ctx }
): PriorityScheduler<Meta, Ctx> => {
    return { compare: config.compare, context: config.context, kind: 'priority' };
};


// Binary MIN-heap of queued tasks keyed by a cached priority number (lower dispatches first). `add`/`next`
// are O(log n); `reprioritize` recomputes every key against a new context and rebuilds bottom-up in O(n). It
// exposes the same `add` / `next` / `length` surface as the FIFO queue so the pool consumes either shape
// through one field. The pool skips aborted tasks at the dequeue site, so `next` returns the raw min.
//
// Keys live in their own array, parallel to `heap`, so sifting compares neighbouring numbers instead of
// loading a task object per comparison. `orders` holds each task's position in the sequence of adds: a heap
// is not stable by itself, and it makes equal keys pop first-in first-out.
class PriorityQueue {
    private compare: Comparator<unknown, unknown>;
    private context: unknown;
    private heap: Task[] = [];
    private keys: number[] = [];
    private orders: number[] = [];
    private sequence = 0;


    constructor(compare: Comparator<unknown, unknown>, context: unknown) {
        this.compare = compare;
        this.context = context;
    }


    get length(): number {
        return this.heap.length;
    }


    private priorityOf(meta: unknown): number {
        let key = this.compare(meta, this.context);

        if (key !== key) {
            throw new Error('@esportsplus/workers: PriorityQueue: compare returned NaN');
        }

        return key;
    }

    private siftDown(start: number, key: number, order: number, task: Task): void {
        let heap = this.heap,
            i = start,
            keys = this.keys,
            n = heap.length,
            orders = this.orders,
            parents = n >> 1;

        while (i < parents) {
            let child = (i << 1) + 1,
                childKey = keys[child],
                right = child + 1;

            if (right < n) {
                let rightKey = keys[right];

                if (rightKey < childKey || (rightKey === childKey && orders[right] < orders[child])) {
                    child = right;
                    childKey = rightKey;
                }
            }

            if (childKey > key || (childKey === key && orders[child] > order)) {
                break;
            }

            heap[i] = heap[child];
            keys[i] = childKey;
            orders[i] = orders[child];
            i = child;
        }

        heap[i] = task;
        keys[i] = key;
        orders[i] = order;
    }


    add(task: Task): void {
        let key = this.priorityOf(task.meta),
            heap = this.heap,
            i = heap.length,
            keys = this.keys,
            order = this.sequence++,
            orders = this.orders;

        heap.push(task);
        keys.push(key);
        orders.push(order);

        while (i > 0) {
            let parent = (i - 1) >> 1;

            // An equal parent was added earlier, so it stays ahead
            if (key >= keys[parent]) {
                break;
            }

            heap[i] = heap[parent];
            keys[i] = keys[parent];
            orders[i] = orders[parent];
            i = parent;
        }

        heap[i] = task;
        keys[i] = key;
        orders[i] = order;
    }

    next(): Task | undefined {
        let heap = this.heap;

        if (heap.length === 0) {
            return undefined;
        }

        let key = this.keys.pop() as number,
            last = heap.pop() as Task,
            order = this.orders.pop() as number;

        if (heap.length === 0) {
            return last;
        }

        let root = heap[0];

        this.siftDown(0, key, order, last);

        return root;
    }

    reprioritize(context: unknown): void {
        let heap = this.heap,
            keys = this.keys,
            n = heap.length,
            previous = this.context,
            scratch = new Array<number>(n);

        this.context = context;

        try {
            for (let i = 0; i < n; i++) {
                scratch[i] = this.priorityOf(heap[i].meta);
            }
        }
        catch (error) {
            this.context = previous;
            throw error;
        }

        for (let i = 0; i < n; i++) {
            keys[i] = scratch[i];
        }

        for (let i = (n >> 1) - 1; i >= 0; i--) {
            this.siftDown(i, keys[i], this.orders[i], heap[i]);
        }
    }
}


export { priority, PriorityQueue };
