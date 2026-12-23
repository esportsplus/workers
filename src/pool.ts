import { cores, isLastAbortListener, spawn } from './platform/node';
import { PriorityQueue } from './schedule';
import { TaskPromise } from './task';
import { collectTransferables } from './transfer';
import { AbortGroup, Comparator, InferWithEvents, PendingStore, PoolOptions, PoolStats, PriorityScheduler, ProxyTarget, ScheduleOptions, Task, WorkerSlot } from './types';
import queue from '@esportsplus/queue';


const DEFAULT_SHUTDOWN_TIMEOUT = 5000;

const MAX_CONCURRENCY = (cores() - 1) || 1;


// Returned, not assigned, so the function stays anonymous when a task proxy is inspected.
const callable = (): unknown => () => {};


function numeric(name: string, value: number, min: number, integer: boolean): number {
    let ok = integer ? Number.isInteger(value) : Number.isFinite(value);

    if (!ok || value < min) {
        throw new Error(`@esportsplus/workers: ${name} must be ${integer ? 'an integer' : 'a finite number'} >= ${min}`);
    }

    return value;
}


class Pool {
    private abortGroups = new Map<AbortSignal, AbortGroup>();
    private available: WorkerSlot[] = [];
    private busy = 0;
    private cleanup: (() => void) | null = null;
    private completed = 0;
    private defaultMaxRetryDelay: number;
    private defaultRetries: number;
    private defaultRetryDelay: number;
    private dispatched = 0;
    private failed = 0;
    private heartbeatInterval: number;
    private heartbeatTimeout: number;
    private idleTimeout: number;
    private limit: number;
    private maxTasksPerWorker: number;
    private priorityQueue: PriorityQueue | null = null;
    private queue: PendingStore;
    private retried = 0;
    private retryTimers = new Map<Task, ReturnType<typeof setTimeout>>();
    private sequence = 0;
    private shutdownPromise: Promise<void> | null = null;
    private shutdownTimeout: number;
    private slots = new Set<WorkerSlot>();
    private timedOut = 0;
    private totalRunTime = 0;
    private totalWaitTime = 0;
    private url: string;


    constructor(url: string, options?: PoolOptions) {
        this.defaultMaxRetryDelay = options?.maxRetryDelay ?? 30000;
        this.defaultRetries = options?.retries ?? 0;
        this.defaultRetryDelay = options?.retryDelay ?? 1000;
        this.heartbeatInterval = options?.heartbeatInterval ?? 0;
        this.heartbeatTimeout = options?.heartbeatTimeout ?? 0;
        this.idleTimeout = options?.idleTimeout ?? 0;
        this.limit = options?.limit ?? MAX_CONCURRENCY;

        if (!Number.isInteger(this.limit) || this.limit <= 0) {
            throw new Error('@esportsplus/workers: limit must be a positive integer');
        }

        this.maxTasksPerWorker = options?.maxTasksPerWorker ?? 0;
        this.shutdownTimeout = options?.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT;
        this.url = url;

        numeric('heartbeatInterval', this.heartbeatInterval, 0, false);
        numeric('heartbeatTimeout', this.heartbeatTimeout, 0, false);
        numeric('idleTimeout', this.idleTimeout, 0, false);
        numeric('maxTasksPerWorker', this.maxTasksPerWorker, 0, true);
        numeric('retries', this.defaultRetries, 0, true);
        numeric('shutdownTimeout', this.shutdownTimeout, 0, false);

        if (!Number.isFinite(this.defaultRetryDelay) || this.defaultRetryDelay <= 0) {
            throw new Error('@esportsplus/workers: retryDelay must be a finite number > 0');
        }

        if (!Number.isFinite(this.defaultMaxRetryDelay) || this.defaultMaxRetryDelay <= 0) {
            throw new Error('@esportsplus/workers: maxRetryDelay must be a finite number > 0');
        }

        // The worker side clamps the interval to a 50ms floor, so the deadline must clear both.
        if (this.heartbeatInterval > 0 && this.heartbeatTimeout > 0 && this.heartbeatTimeout <= Math.max(this.heartbeatInterval, 50)) {
            throw new Error('@esportsplus/workers: heartbeatTimeout must exceed heartbeatInterval');
        }

        let schedule: PriorityScheduler | undefined = options?.schedule;

        if (schedule) {
            this.priorityQueue = new PriorityQueue(
                schedule.compare as Comparator<unknown, unknown>,
                schedule.context
            );
            this.queue = this.priorityQueue;
        }
        else {
            this.queue = queue<Task>(64);
        }

        // Only pre-warm workers if idle timeout is disabled
        if (!this.idleTimeout) {
            while (this.slots.size < this.limit) {
                this.available.push(this.createWorker());
            }
        }
    }


    private abort(task: Task, error: Error) {
        task.aborted = true;

        let retryTimer = this.retryTimers.get(task);

        if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
            this.retryTimers.delete(task);
        }

        // If task is running, terminate its worker
        if (task.slot) {
            this.recycleWorker(task.slot, task, false);
        }

        task.reject(error);

        // Eagerly drain aborted tasks from queue head when a worker is idle
        this.processQueue();
    }

    private acquire(): WorkerSlot | undefined {
        let slot = this.available.pop();

        if (slot) {
            this.clearIdleTimer(slot);
        }
        else if (this.slots.size < this.limit) {
            slot = this.createWorker();
        }

        return slot;
    }

    private clearAbort(task: Task) {
        let group = task.group;

        if (!group) {
            return;
        }

        let next = task.groupNext,
            previous = task.groupPrevious;

        if (next) {
            next.groupPrevious = previous;
        }
        else {
            group.tail = previous;
        }

        if (previous) {
            previous.groupNext = next;
        }
        else {
            group.head = next;
        }

        task.group = undefined;
        task.groupNext = undefined;
        task.groupPrevious = undefined;

        if (!group.head) {
            group.signal.removeEventListener('abort', group.listener);

            if (this.abortGroups.get(group.signal) === group) {
                this.abortGroups.delete(group.signal);
            }
        }
    }

    private clearHeartbeatTimer(slot: WorkerSlot) {
        if (slot.heartbeatId !== undefined) {
            clearTimeout(slot.heartbeatId);
            slot.heartbeatId = undefined;
        }
    }

    private clearIdleTimer(slot: WorkerSlot) {
        if (slot.idleId !== undefined) {
            clearTimeout(slot.idleId);
            slot.idleId = undefined;
        }
    }

    private clearTaskTimeout(task: Task) {
        if (task.timeoutId !== undefined) {
            clearTimeout(task.timeoutId);
            task.timeoutId = undefined;
        }
    }

    private complete(slot: WorkerSlot, task: Task, data: Record<string, unknown>) {
        let now: number | undefined = performance.now();

        this.clearHeartbeatTimer(slot);
        this.clearTaskTimeout(task);
        this.detach(slot, task);

        if (task.startedAt) {
            this.totalRunTime += now - task.startedAt;
        }

        if (data.error) {
            if (!task.releasing && !this.cleanup && task.attempts < task.maxRetries) {
                this.retry(task);
            }
            else {
                let err = data.error as Record<string, unknown>;

                this.clearAbort(task);
                this.completed++;
                this.failed++;
                task.reject(typeof err === 'object'
                    ? Object.assign(new Error(err.message as string), { name: err.name ?? 'Error', stack: err.stack })
                    : new Error(String(data.error)));
            }
        }
        else {
            this.clearAbort(task);
            this.completed++;
            task.resolve(data.result);
        }

        if (this.maxTasksPerWorker > 0 && ++slot.completed >= this.maxTasksPerWorker) {
            this.replaceWorker(slot);

            if (this.cleanup) {
                if (this.busy === 0) {
                    this.cleanup();
                }

                return;
            }

            slot = this.createWorker();

            // Spawning takes long enough to count towards the next task's wait
            now = undefined;
        }

        if (this.cleanup) {
            this.markAvailable(slot);

            if (this.busy === 0) {
                this.cleanup();
            }

            return;
        }

        // Hand the worker straight to the next queued task: going through `available` would arm an idle
        // timer only to clear it again.
        let next = this.dequeue();

        if (!next) {
            this.markAvailable(slot);
        }
        else if (!this.dispatch(slot, next, now)) {
            this.processQueue();
        }
    }

    private createWorker(): WorkerSlot {
        let worker = spawn(this.url),
            slot: WorkerSlot = {
                completed: 0,
                heartbeatId: undefined,
                idleId: undefined,
                task: undefined,
                worker
            };

        worker.onerror = (e) => {
            let task = slot.task;

            this.replaceWorker(slot);

            if (task) {
                this.settle(slot, task);
                task.reject(
                    new Error(e.message ?? '@esportsplus/workers: worker error')
                );
            }

            this.processQueue();
        };

        worker.onmessage = (e: { data: unknown }) => {
            let data = e.data as Record<string, unknown>;

            if (!data || !data.uuid) {
                return;
            }

            let task = slot.task;

            // Heartbeat response from worker — reset deadline timer only while a task is pending; a
            // heartbeat arriving after completion must not arm a timer that keeps the loop alive.
            if (data.heartbeat) {
                if (task) {
                    this.startHeartbeatTimer(slot);
                }

                return;
            }

            // Late message of a task that already settled
            if (!task || task.uuid !== data.uuid) {
                return;
            }

            // Event dispatch from worker
            if (data.event) {
                // 'release' is reserved for the internal main->worker release listener; a worker
                // event named 'release' must not fire it and tear down the retained session.
                if (data.event === 'release') {
                    return;
                }

                task.promise.dispatch(data.event as string, data.data);
                return;
            }

            // Task retained — worker stays bound
            if (data.retained) {
                this.retain(slot, task);
                return;
            }

            this.complete(slot, task, data);
        };

        this.slots.add(slot);

        return slot;
    }

    private dequeue(): Task | undefined {
        let task = this.queue.next();

        while (task) {
            if (!task.aborted) {
                if (!task.signal?.aborted) {
                    return task;
                }

                // The signal is aborting right now and this task's listener has not run yet. Starting the task
                // would only spawn a worker for that listener to kill.
                task.aborted = true;
                this.clearAbort(task);
                task.reject(new Error('@esportsplus/workers: task aborted'));
            }

            task = this.queue.next();
        }

        return undefined;
    }

    private detach(slot: WorkerSlot, task: Task) {
        slot.task = undefined;
        task.slot = undefined;
        this.busy--;
    }

    // False when the task could not be sent: it is rejected and the worker is available again, so the caller
    // has to look for other queued work.
    private dispatch(slot: WorkerSlot, task: Task, now = performance.now()): boolean {
        this.busy++;
        this.totalWaitTime += now - task.queuedAt;
        slot.task = task;
        task.order = this.dispatched++;
        task.slot = slot;
        task.startedAt = now;

        if (task.timeout && task.timeout > 0) {
            task.timeoutId = setTimeout(
                () => {
                    if (!task.slot) {
                        return;
                    }

                    this.recycleWorker(slot, task, true);
                    task.reject(new Error(`@esportsplus/workers: task timed out after ${task.timeout}ms`));
                    this.processQueue();
                },
                task.timeout
            );
        }

        let payload: Record<string, unknown> = { args: task.values, path: task.path, uuid: task.uuid };

        if (this.heartbeatInterval > 0 && this.heartbeatTimeout > 0) {
            payload.heartbeat = true;
            payload.heartbeatInterval = this.heartbeatInterval;
            this.startHeartbeatTimer(slot);
        }

        try {
            slot.worker.postMessage(payload, collectTransferables(task.values));
        }
        catch (error) {
            this.settle(slot, task);
            this.markAvailable(slot);
            task.reject(error);

            return false;
        }

        return true;
    }

    private markAvailable(slot: WorkerSlot) {
        this.available.push(slot);

        if (!this.idleTimeout) {
            return;
        }

        slot.idleId = setTimeout(() => {
            slot.idleId = undefined;
            this.replaceWorker(slot);
        }, this.idleTimeout);
    }

    private processQueue() {
        while (!this.cleanup && this.queue.length > 0) {
            if (this.available.length === 0 && this.slots.size >= this.limit) {
                return;
            }

            // Before acquiring a worker: when only aborted tasks are left there is nothing to spawn one for
            let task = this.dequeue();

            if (!task) {
                return;
            }

            // Mirrors the create-on-demand in schedule()/retry(): a crash can drop the pool to
            // zero available workers with queued work, so self-heal rather than strand the task.
            if (this.start(task)) {
                return;
            }
        }
    }

    private recycleWorker(slot: WorkerSlot, task: Task, countTimeout: boolean) {
        if (countTimeout) {
            this.timedOut++;
        }

        this.replaceWorker(slot);
        this.settle(slot, task);
    }

    private replaceWorker(slot: WorkerSlot) {
        this.clearHeartbeatTimer(slot);
        this.clearIdleTimer(slot);
        this.slots.delete(slot);

        let index = this.available.indexOf(slot);

        if (index !== -1) {
            this.available.splice(index, 1);
        }

        slot.worker.terminate();
    }

    private retain(slot: WorkerSlot, task: Task) {
        if (task.retained) {
            return;
        }

        this.clearTaskTimeout(task);

        // Heartbeat tracks worker liveness (orthogonal to task duration), so it must
        // outlive retention; restart the deadline so a hung retained worker is still detected.
        if (this.heartbeatInterval > 0 && this.heartbeatTimeout > 0) {
            this.startHeartbeatTimer(slot);
        }
        else {
            this.clearHeartbeatTimer(slot);
        }

        let uuid = task.uuid;

        task.retained = true;
        void task.promise.on('release', () => {
            if (task.releasing) {
                return;
            }

            task.releasing = true;
            slot.worker.postMessage({ release: true, uuid });
        });
    }

    private retry(task: Task) {
        task.attempts++;
        this.retried++;

        let delay = Math.min(
            task.retryDelay * Math.pow(2, task.attempts - 1) + Math.random() * task.retryDelay,
            task.maxRetryDelay
        );

        task.startedAt = undefined;
        task.uuid = ++this.sequence;
        task.queuedAt = performance.now();

        this.retryTimers.set(task, setTimeout(() => {
            this.retryTimers.delete(task);

            if (task.aborted) {
                this.clearAbort(task);
                task.reject(new Error('@esportsplus/workers: task aborted'));
                return;
            }

            if (this.cleanup) {
                this.clearAbort(task);
                task.reject(new Error('@esportsplus/workers: pool is shutting down'));
                return;
            }

            try {
                this.submit(task);
            }
            catch (error) {
                // Nobody is calling: the promise is the only place to report to
                task.reject(error);
            }
        }, delay));
    }

    // Running tasks in the order they were dispatched
    private running(): Task[] {
        let tasks: Task[] = [];

        for (let slot of this.slots) {
            if (slot.task) {
                tasks.push(slot.task);
            }
        }

        return tasks.sort((a, b) => a.order - b.order);
    }

    private settle(slot: WorkerSlot, task: Task) {
        this.clearHeartbeatTimer(slot);
        this.clearTaskTimeout(task);
        this.clearAbort(task);
        this.detach(slot, task);

        if (this.cleanup && this.busy === 0) {
            this.cleanup();
        }
    }

    // Runs a task that just left the queue. False when it was rejected instead.
    private start(task: Task): boolean {
        let slot: WorkerSlot | undefined;

        try {
            slot = this.acquire();
        }
        catch (error) {
            this.clearAbort(task);
            task.reject(error);
        }

        return slot !== undefined && this.dispatch(slot, task);
    }

    private startHeartbeatTimer(slot: WorkerSlot) {
        clearTimeout(slot.heartbeatId);

        slot.heartbeatId = setTimeout(() => {
            let task = slot.task;

            slot.heartbeatId = undefined;

            if (!task) {
                return;
            }

            this.recycleWorker(slot, task, true);
            task.reject(new Error(`@esportsplus/workers: worker heartbeat timeout after ${this.heartbeatTimeout}ms`));
            this.processQueue();
        }, this.heartbeatTimeout);
    }

    // Hands a task to a free worker or queues it. Throws when neither works (the worker fails to spawn, the
    // scheduler's `compare` throws); the task is then no longer attached to its signal.
    private submit(task: Task) {
        let slot: WorkerSlot | undefined;

        try {
            slot = this.acquire();

            if (!slot) {
                this.queue.add(task);
                return;
            }
        }
        catch (error) {
            this.clearAbort(task);
            throw error;
        }

        if (!this.dispatch(slot, task)) {
            this.processQueue();
        }
    }

    private teardownWorkers() {
        for (let slot of this.slots) {
            this.clearHeartbeatTimer(slot);
            this.clearIdleTimer(slot);
        }

        for (let timer of this.retryTimers.values()) {
            clearTimeout(timer);
        }

        this.retryTimers.clear();

        for (let slot of this.slots) {
            slot.worker.terminate();
        }

        this.available.length = 0;
        this.slots.clear();
    }

    // Reject `task` when `signal` aborts. Adding or removing a listener walks the signal's whole listener list,
    // so one listener per task makes N tasks on a shared signal cost O(N^2). Tasks therefore join the previous
    // task's listener, but only while that listener is still the signal's last one: with anyone else's
    // listener in between, joining would run this task's abort ahead of it.
    private watch(task: Task, signal: AbortSignal) {
        let group = this.abortGroups.get(signal);

        if (!group || !isLastAbortListener(signal, group.listener)) {
            let created: AbortGroup = {
                head: undefined,
                listener: () => {
                    while (created.head) {
                        let task = created.head;

                        this.clearAbort(task);

                        try {
                            // Built here, one frame up: capturing the stack dominates the cost of an abort
                            this.abort(task, new Error('@esportsplus/workers: task aborted'));
                        }
                        catch (error) {
                            // Report without keeping the remaining tasks from aborting
                            queueMicrotask(() => {
                                throw error;
                            });
                        }
                    }
                },
                signal,
                tail: undefined
            };

            group = created;
            this.abortGroups.set(signal, group);
            signal.addEventListener('abort', group.listener, { once: true });
        }

        task.group = group;
        task.groupPrevious = group.tail;

        if (group.tail) {
            group.tail.groupNext = task;
        }
        else {
            group.head = task;
        }

        group.tail = task;
    }


    context(next: unknown): void {
        if (!this.priorityQueue) {
            return;
        }

        try {
            this.priorityQueue.reprioritize(next);
        }
        catch (error) {
            throw new Error('@esportsplus/workers: pool.context failed to reprioritize queued tasks', { cause: error });
        }
    }

    schedule<T, E extends Record<string, unknown>>(
        path: string,
        values: unknown[],
        options?: ScheduleOptions
    ): TaskPromise<T, E> {
        let resolve: (value: T) => void,
            reject: (reason: unknown) => void,
            promise = new TaskPromise<T, E>((res, rej) => {
                resolve = res;
                reject = rej;
            }),
            task: Task = {
                aborted: false,
                attempts: 0,
                group: undefined,
                groupNext: undefined,
                groupPrevious: undefined,
                maxRetries: options?.retries ?? this.defaultRetries,
                maxRetryDelay: options?.maxRetryDelay ?? this.defaultMaxRetryDelay,
                meta: options?.meta,
                order: 0,
                path,
                promise: promise as TaskPromise<unknown, Record<string, unknown>>,
                queuedAt: performance.now(),
                reject: reject! as (reason: unknown) => void,
                releasing: false,
                resolve: resolve! as (value: unknown) => void,
                retained: false,
                retryDelay: options?.retryDelay ?? this.defaultRetryDelay,
                signal: options?.signal,
                slot: undefined,
                startedAt: undefined,
                timeout: options?.timeout,
                timeoutId: undefined,
                uuid: ++this.sequence,
                values
            };

        if (this.cleanup) {
            task.reject(new Error('@esportsplus/workers: pool is shutting down'));
            return promise;
        }

        if (task.signal) {
            if (task.signal.aborted) {
                task.reject(new Error('@esportsplus/workers: task aborted'));
                return promise;
            }

            this.watch(task, task.signal);
        }

        this.submit(task);

        return promise;
    }

    shutdown(): Promise<void> {
        if (this.shutdownPromise) {
            return this.shutdownPromise;
        }

        for (let [task, timer] of this.retryTimers) {
            clearTimeout(timer);
            this.clearAbort(task);
            task.reject(new Error('@esportsplus/workers: pool is shutting down'));
        }

        this.retryTimers.clear();

        let task = this.queue.next();

        while (task) {
            this.clearAbort(task);
            task.reject(new Error('@esportsplus/workers: pool is shutting down'));
            task = this.queue.next();
        }

        for (let task of this.running()) {
            if (task.retained && !task.releasing) {
                task.releasing = true;
                task.slot!.worker.postMessage({ release: true, uuid: task.uuid });
            }
        }

        if (this.busy === 0) {
            this.cleanup = () => {};
            this.teardownWorkers();

            return this.shutdownPromise = Promise.resolve();
        }

        return this.shutdownPromise = new Promise((resolve) => {
            let graceTimer: ReturnType<typeof setTimeout> | undefined,
                settled = false;

            this.cleanup = () => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(graceTimer);
                this.teardownWorkers();
                resolve();
            };

            graceTimer = setTimeout(() => {
                if (settled) {
                    return;
                }

                settled = true;

                for (let task of this.running()) {
                    this.clearHeartbeatTimer(task.slot!);
                    this.clearTaskTimeout(task);
                    this.clearAbort(task);
                    this.detach(task.slot!, task);
                    task.reject(new Error(`@esportsplus/workers: shutdown forced after ${this.shutdownTimeout}ms timeout`));
                }

                this.teardownWorkers();
                resolve();
            }, this.shutdownTimeout);
        });
    }

    stats(): PoolStats {
        return {
            avgRunTime: this.completed > 0 ? this.totalRunTime / this.completed : 0,
            avgWaitTime: this.dispatched > 0 ? this.totalWaitTime / this.dispatched : 0,
            busy: this.busy,
            completed: this.completed,
            failed: this.failed,
            idle: this.available.length,
            queued: this.queue.length,
            retried: this.retried,
            timedOut: this.timedOut,
            workers: this.slots.size
        };
    }
}


export default <T extends Record<string, unknown>, E extends Record<string, Record<string, unknown>> = Record<string, Record<string, unknown>>>(url: string, options?: PoolOptions) => {
    let pool = new Pool(url, options),
        handler: ProxyHandler<ProxyTarget<T>> = {
            apply: (target: ProxyTarget<T>, _: unknown, values: unknown[]) => {
                let opts = target.options,
                    path = target.path;

                target.options = undefined;
                target.path = '';

                return pool.schedule(path, values, opts);
            },
            deleteProperty: () => true,
            get: (target: ProxyTarget<T>, key: string | symbol, receiver: unknown) => {
                // Symbols (Symbol.toPrimitive, inspection hooks) and `then` (thenable detection) must not
                // become path segments: they are hit by String()/util.inspect()/await, not user calls.
                if (typeof key === 'symbol' || key === 'then') {
                    return undefined;
                }

                target.path = target.path ? `${target.path}.${key}` : key;

                return receiver;
            },
            set: () => true
        },
        proxy = (options?: ScheduleOptions): InferWithEvents<T, E> => {
            let target = callable() as ProxyTarget<T>;

            target.options = options;
            target.path = '';

            return new Proxy(target, handler) as unknown as InferWithEvents<T, E>;
        };

    return Object.assign(proxy, {
        // Update the priority scheduler's shared context and re-rank every queued task against it. No-op
        // when the pool is FIFO. `ctx` is `unknown` here — the typed shape is pinned by `priority(...)`'s
        // `compare`; narrow as needed at the call site.
        context: (ctx: unknown) => pool.context(ctx),
        shutdown: () => pool.shutdown(),
        stats: () => pool.stats()
    });
};
