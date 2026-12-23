import { cores, spawn } from './platform/node';
import { PriorityQueue } from './schedule';
import { TaskPromise } from './task';
import { collectTransferables } from './transfer';
import { Comparator, InferWithEvents, PendingStore, PoolOptions, PoolStats, PriorityScheduler, ProxyTarget, ScheduleOptions, Task, WorkerLike } from './types';
import queue from '@esportsplus/queue';


const DEFAULT_SHUTDOWN_TIMEOUT = 5000;

const MAX_CONCURRENCY = (cores() - 1) || 1;


function numeric(name: string, value: number, min: number, integer: boolean): number {
    let ok = integer ? Number.isInteger(value) : Number.isFinite(value);

    if (!ok || value < min) {
        throw new Error(`@esportsplus/workers: ${name} must be ${integer ? 'an integer' : 'a finite number'} >= ${min}`);
    }

    return value;
}


class Pool {
    private available: WorkerLike[] = [];
    private cleanup: (() => void) | null = null;
    private completed = 0;
    private defaultMaxRetryDelay: number;
    private defaultRetries: number;
    private defaultRetryDelay: number;
    private dispatched = 0;
    private failed = 0;
    private heartbeatInterval: number;
    private heartbeatTimeout: number;
    private heartbeatTimers = new Map<WorkerLike, ReturnType<typeof setTimeout>>();
    private idleTimeout: number;
    private idleTimers = new Map<WorkerLike, ReturnType<typeof setTimeout>>();
    private limit: number;
    private maxTasksPerWorker: number;
    private pending = new Map<WorkerLike, Task>();
    private priorityQueue: PriorityQueue | null = null;
    private queue: PendingStore;
    private retried = 0;
    private retryTimers = new Map<Task, ReturnType<typeof setTimeout>>();
    private sequence = 0;
    private shutdownPromise: Promise<void> | null = null;
    private shutdownTimeout: number;
    private tasks = new Map<number, Task>();
    private tasksPerWorker = new Map<WorkerLike, number>();
    private timedOut = 0;
    private totalRunTime = 0;
    private totalWaitTime = 0;
    private url: string;
    private workers: WorkerLike[] = [];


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
            while (this.workers.length < this.limit) {
                this.available.push(this.createWorker());
            }
        }
    }


    private acquire(): WorkerLike | undefined {
        let worker = this.available.pop();

        if (worker) {
            this.clearIdleTimer(worker);
        }
        else if (this.workers.length < this.limit) {
            worker = this.createWorker();
        }

        return worker;
    }

    private clearAbort(task: Task) {
        task.clearAbort?.();
        task.clearAbort = undefined;
    }

    private clearHeartbeatTimer(worker: WorkerLike) {
        clearTimeout(this.heartbeatTimers.get(worker));
        this.heartbeatTimers.delete(worker);
    }

    private clearIdleTimer(worker: WorkerLike) {
        clearTimeout(this.idleTimers.get(worker));
        this.idleTimers.delete(worker);
    }

    private clearTaskTimeout(task: Task) {
        clearTimeout(task.timeoutId);
        task.timeoutId = undefined;
    }

    private createWorker(): WorkerLike {
        let worker = spawn(this.url);

        worker.onerror = (e) => {
            let task = this.pending.get(worker);

            this.replaceWorker(worker);

            if (task) {
                this.settle(worker, task);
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

            // Heartbeat response from worker — reset deadline timer only while a task is pending; a
            // heartbeat arriving after completion must not arm a timer that keeps the loop alive.
            if (data.heartbeat) {
                if (this.pending.has(worker)) {
                    this.startHeartbeatTimer(worker);
                }

                return;
            }

            let task = this.tasks.get(data.uuid as number);

            if (!task) {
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
                if (task.retained) {
                    return;
                }

                this.clearTaskTimeout(task);

                // Heartbeat tracks worker liveness (orthogonal to task duration), so it must
                // outlive retention; restart the deadline so a hung retained worker is still detected.
                if (this.heartbeatInterval > 0 && this.heartbeatTimeout > 0) {
                    this.startHeartbeatTimer(worker);
                }
                else {
                    this.clearHeartbeatTimer(worker);
                }

                task.retained = true;
                void task.promise.on('release', () => {
                    if (task.releasing) {
                        return;
                    }

                    task.releasing = true;
                    worker.postMessage({ release: true, uuid: data.uuid });
                });
                return;
            }

            // Task completion
            this.clearHeartbeatTimer(worker);
            this.clearTaskTimeout(task);
            this.pending.delete(worker);
            this.tasks.delete(data.uuid as number);

            if (task.startedAt) {
                this.totalRunTime += performance.now() - task.startedAt;
            }

            if (data.error) {
                if (!task.releasing && !this.cleanup && task.attempts < task.maxRetries) {
                    this.retry(task);
                }
                else {
                    let err = data.error as Record<string, unknown> | string;

                    this.clearAbort(task);
                    this.completed++;
                    this.failed++;
                    task.reject(typeof err === 'object'
                        ? Object.assign(new Error(err.message as string), { name: err.name ?? 'Error', stack: err.stack })
                        : new Error(String(err)));
                }
            }
            else {
                this.clearAbort(task);
                this.completed++;
                task.resolve(data.result);
            }

            if (this.maxTasksPerWorker > 0) {
                let count = (this.tasksPerWorker.get(worker) ?? 0) + 1;

                if (count >= this.maxTasksPerWorker) {
                    this.replaceWorker(worker);

                    if (!this.cleanup) {
                        this.markAvailable(this.createWorker());
                    }
                }
                else {
                    this.tasksPerWorker.set(worker, count);
                    this.markAvailable(worker);
                }
            }
            else {
                this.markAvailable(worker);
            }

            if (this.cleanup && this.pending.size === 0) {
                this.cleanup();
            }

            this.processQueue();
        };

        if (this.maxTasksPerWorker > 0) {
            this.tasksPerWorker.set(worker, 0);
        }

        this.workers.push(worker);

        return worker;
    }

    private dispatch(worker: WorkerLike, task: Task) {
        if (task.aborted) {
            this.markAvailable(worker);
            this.processQueue();
            return;
        }

        let now = performance.now();

        this.clearIdleTimer(worker);
        this.dispatched++;
        this.pending.set(worker, task);
        this.tasks.set(task.uuid, task);
        this.totalWaitTime += now - task.queuedAt;
        task.startedAt = now;

        if (task.timeout && task.timeout > 0) {
            task.timeoutId = setTimeout(
                () => {
                    if (!this.pending.has(worker)) {
                        return;
                    }

                    this.recycleWorker(worker, task, true);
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
            this.startHeartbeatTimer(worker);
        }

        try {
            worker.postMessage(payload, collectTransferables(task.values));
        }
        catch (error) {
            this.settle(worker, task);
            this.markAvailable(worker);
            task.reject(error);
        }
    }

    private processQueue() {
        if (this.cleanup || this.queue.length === 0) {
            return;
        }

        // Mirrors the create-on-demand in schedule()/retry(): a crash can drop the pool to
        // zero available workers with queued work, so self-heal rather than strand the task.
        let worker = this.acquire();

        if (!worker) {
            return;
        }

        let task = this.queue.next();

        while (task && task.aborted) {
            task = this.queue.next();
        }

        if (!task) {
            this.markAvailable(worker);
            return;
        }

        this.dispatch(worker, task);
    }

    private markAvailable(worker: WorkerLike) {
        this.available.push(worker);

        if (!this.idleTimeout) {
            return;
        }

        this.idleTimers.set(
            worker,
            setTimeout(() => {
                this.idleTimers.delete(worker);
                this.replaceWorker(worker);
            }, this.idleTimeout)
        );
    }

    private recycleWorker(worker: WorkerLike, task: Task, countTimeout: boolean) {
        if (countTimeout) {
            this.timedOut++;
        }

        this.replaceWorker(worker);
        this.settle(worker, task);
    }

    private replaceWorker(worker: WorkerLike) {
        this.clearHeartbeatTimer(worker);
        this.clearIdleTimer(worker);
        this.tasksPerWorker.delete(worker);

        let index = this.workers.indexOf(worker);

        if (index !== -1) {
            this.workers.splice(index, 1);
        }

        index = this.available.indexOf(worker);

        if (index !== -1) {
            this.available.splice(index, 1);
        }

        worker.terminate();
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

            let worker = this.acquire();

            if (worker) {
                this.dispatch(worker, task);
            }
            else {
                this.queue.add(task);
            }
        }, delay));
    }

    private settle(worker: WorkerLike, task: Task) {
        this.clearHeartbeatTimer(worker);
        this.clearTaskTimeout(task);
        this.clearAbort(task);
        this.pending.delete(worker);
        this.tasks.delete(task.uuid);

        if (this.cleanup && this.pending.size === 0) {
            this.cleanup();
        }
    }

    private startHeartbeatTimer(worker: WorkerLike) {
        clearTimeout(this.heartbeatTimers.get(worker));

        this.heartbeatTimers.set(
            worker,
            setTimeout(() => {
                let task = this.pending.get(worker);

                this.heartbeatTimers.delete(worker);

                if (!task) {
                    return;
                }

                this.recycleWorker(worker, task, true);
                task.reject(new Error(`@esportsplus/workers: worker heartbeat timeout after ${this.heartbeatTimeout}ms`));
                this.processQueue();
            }, this.heartbeatTimeout)
        );
    }

    private teardownWorkers() {
        for (let timer of this.heartbeatTimers.values()) {
            clearTimeout(timer);
        }

        this.heartbeatTimers.clear();

        for (let timer of this.idleTimers.values()) {
            clearTimeout(timer);
        }

        this.idleTimers.clear();

        for (let timer of this.retryTimers.values()) {
            clearTimeout(timer);
        }

        this.retryTimers.clear();

        for (let i = 0, n = this.workers.length; i < n; i++) {
            this.workers[i].terminate();
        }

        this.available.length = 0;
        this.tasksPerWorker.clear();
        this.workers.length = 0;
        this.tasks.clear();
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
                maxRetries: options?.retries ?? this.defaultRetries,
                maxRetryDelay: options?.maxRetryDelay ?? this.defaultMaxRetryDelay,
                meta: options?.meta,
                path,
                promise: promise as TaskPromise<unknown, Record<string, unknown>>,
                queuedAt: performance.now(),
                reject: reject! as (reason: unknown) => void,
                releasing: false,
                resolve: resolve! as (value: unknown) => void,
                retained: false,
                retryDelay: options?.retryDelay ?? this.defaultRetryDelay,
                signal: options?.signal,
                timeout: options?.timeout,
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

            task.onAbort = () => {
                task.aborted = true;

                let retryTimer = this.retryTimers.get(task);

                if (retryTimer !== undefined) {
                    clearTimeout(retryTimer);
                    this.retryTimers.delete(task);
                }

                // If task is pending (running), terminate worker and replace
                for (let [worker, pendingTask] of this.pending) {
                    if (pendingTask === task) {
                        this.recycleWorker(worker, task, false);
                        break;
                    }
                }

                this.clearAbort(task);
                task.reject(new Error('@esportsplus/workers: task aborted'));

                // Eagerly drain aborted tasks from queue head when a worker is idle
                this.processQueue();
            };

            let signal = task.signal,
                onAbort = task.onAbort;

            signal.addEventListener('abort', onAbort, { once: true });
            task.clearAbort = () => {
                signal.removeEventListener('abort', onAbort);
                task.onAbort = undefined;
            };
        }

        let worker = this.acquire();

        if (worker) {
            this.dispatch(worker, task);
        }
        else {
            this.queue.add(task);
        }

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

        for (let [worker, task] of this.pending) {
            if (task.retained && !task.releasing) {
                task.releasing = true;
                worker.postMessage({ release: true, uuid: task.uuid });
            }
        }

        if (this.pending.size === 0) {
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

                for (let [worker, task] of this.pending) {
                    this.clearHeartbeatTimer(worker);
                    this.clearTaskTimeout(task);
                    this.clearAbort(task);
                    this.tasks.delete(task.uuid);
                    task.reject(new Error(`@esportsplus/workers: shutdown forced after ${this.shutdownTimeout}ms timeout`));
                }

                this.pending.clear();
                this.teardownWorkers();
                resolve();
            }, this.shutdownTimeout);
        });
    }

    stats(): PoolStats {
        return {
            avgRunTime: this.completed > 0 ? this.totalRunTime / this.completed : 0,
            avgWaitTime: this.dispatched > 0 ? this.totalWaitTime / this.dispatched : 0,
            busy: this.pending.size,
            completed: this.completed,
            failed: this.failed,
            idle: this.available.length,
            queued: this.queue.length,
            retried: this.retried,
            timedOut: this.timedOut,
            workers: this.workers.length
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
        proxy = (options?: ScheduleOptions): InferWithEvents<T, E> => new Proxy(
            Object.assign(() => {}, { options, path: '' }) as ProxyTarget<T>,
            handler
        ) as unknown as InferWithEvents<T, E>;

    return Object.assign(proxy, {
        // Update the priority scheduler's shared context and re-rank every queued task against it. No-op
        // when the pool is FIFO. `ctx` is `unknown` here — the typed shape is pinned by `priority(...)`'s
        // `compare`; narrow as needed at the call site.
        context: (ctx: unknown) => pool.context(ctx),
        shutdown: () => pool.shutdown(),
        stats: () => pool.stats()
    });
};
