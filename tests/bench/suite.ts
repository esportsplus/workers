/**
 * Full benchmark suite. Runs against build output, so build first:
 *
 *   pnpm build && node tests/bench/suite.ts
 *
 * Compare two builds (each measured in its own process, rounds interleaved, medians reported):
 *
 *   node tests/bench/suite.ts --old <dir>/build/ [--new <dir>/build/] [--only transfer,pool] [--rounds 5]
 *
 * Groups: transfer, queue, pool, cancel, worker (all in-process, fake workers) and real (worker threads).
 */

import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';


type Any = any;

type Results = Record<string, number>;


const GROUPS = ['transfer', 'queue', 'pool', 'cancel', 'worker', 'real'];

const SAMPLE_MS = 25;

const SAMPLES = 5;


function arg(name: string): string | undefined {
    let index = process.argv.indexOf(`--${name}`);

    return index === -1 ? undefined : process.argv[index + 1];
}

function median(values: number[]): number {
    let sorted = [...values].sort((a, b) => a - b);

    return sorted[sorted.length >> 1];
}

function directory(path: string): string {
    let url = path.startsWith('file:') ? path : pathToFileURL(path).href;

    return url.endsWith('/') ? url : `${url}/`;
}


// Median ns per operation; `fn` performs `ops` operations per call.
function sync(results: Results, name: string, ops: number, fn: () => void): void {
    let calls = 0,
        start = performance.now();

    while (performance.now() - start < SAMPLE_MS * 2) {
        fn();
        calls++;
    }

    let samples: number[] = [];

    calls = Math.max(1, calls >> 1);

    for (let i = 0; i < SAMPLES; i++) {
        start = performance.now();

        for (let j = 0; j < calls; j++) {
            fn();
        }

        samples.push(((performance.now() - start) * 1e6) / (calls * ops));
    }

    results[name] = median(samples);
}

async function timed(results: Results, name: string, ops: number, fn: () => Promise<number>, samples = SAMPLES): Promise<void> {
    let durations: number[] = [];

    await fn();

    for (let i = 0; i < samples; i++) {
        durations.push(((await fn()) * 1e6) / ops);
    }

    results[name] = median(durations);
}


// ─── collectTransferables ──────────────────────────────────────────

async function transfer(build: string, results: Results): Promise<void> {
    let { collectTransferables } = await import(`${build}transfer.js`) as Any;

    class Point {
        x = 1;
        y = 2;
    }

    let list = (n: number, make: (i: number) => unknown) => Array.from({ length: n }, (_, i) => make(i)),
        cases: Record<string, unknown> = {
            'primitive args': [1, 'two', true],
            'small flat object': [{ id: 1, name: 'a', ok: true }],
            'small nested object': [{ data: { x: 1, y: 2 }, id: 1, tags: ['a', 'b'] }],
            'one buffer': [new ArrayBuffer(8)],
            'nested buffers (8)': [{ layers: list(8, (i) => ({ data: new ArrayBuffer(8), id: i })) }],
            'typed array 1MB': [new Uint8Array(1024 * 1024)],
            '100 objects': [list(100, (i) => ({ id: i, name: `n${i}`, value: i / 2 }))],
            '10000 objects': [list(10000, (i) => ({ id: i, name: `n${i}`, value: i / 2 }))],
            '10000 nested objects': [list(10000, (i) => ({ id: i, position: { x: i, y: i } }))],
            '10000 class instances': [list(10000, () => new Point())],
            '1000 rows of 10 numbers': [list(1000, (i) => list(10, (j) => i * j))],
            '1000000 numbers': [list(1000000, (i) => i)]
        };

    // Warm with every shape first, so no case benefits from monomorphic inline caches.
    for (let i = 0; i < 20; i++) {
        for (let key in cases) {
            collectTransferables(cases[key]);
        }
    }

    for (let key in cases) {
        sync(results, `transfer: ${key}`, 1, () => {
            collectTransferables(cases[key]);
        });
    }
}


// ─── PriorityQueue ─────────────────────────────────────────────────

async function queue(build: string, results: Results): Promise<void> {
    let { PriorityQueue } = await import(`${build}schedule.js`) as Any;

    for (let size of [100, 10000, 100000]) {
        let seed = 1,
            tasks = Array.from({ length: size }, () => {
                seed = (seed * 48271) % 2147483647;

                return { aborted: false, meta: { weight: seed }, priority: undefined, uuid: 1 };
            });

        let compare = (meta: Any, context: Any) => meta.weight * context.sign,
            pushes: number[] = [],
            pops: number[] = [],
            ranks: number[] = [],
            rounds = size === 100 ? 2000 : size === 10000 ? 40 : 8;

        for (let i = 0; i < rounds; i++) {
            let q = new PriorityQueue(compare, { sign: 1 }),
                start = performance.now();

            for (let j = 0; j < size; j++) {
                q.add(tasks[j]);
            }

            let pushed = performance.now();

            q.reprioritize({ sign: -1 });

            let ranked = performance.now();

            while (q.next()) {}

            pops.push(((performance.now() - ranked) * 1e6) / size);
            pushes.push(((pushed - start) * 1e6) / size);
            ranks.push(((ranked - pushed) * 1e6) / size);
        }

        results[`queue: push (${size})`] = median(pushes);
        results[`queue: reprioritize per item (${size})`] = median(ranks);
        results[`queue: pop (${size})`] = median(pops);
    }
}


// ─── Pool with fake workers ────────────────────────────────────────

let inbox: { uuid: number; worker: FakeWorker }[] = [];

class FakeWorker {
    message: (data: unknown) => void = () => {};


    on(event: string, handler: (data: unknown) => void) {
        if (event === 'message') {
            this.message = handler;
        }
    }

    postMessage(data: { uuid: number }) {
        inbox.push({ uuid: data.uuid, worker: this });
    }

    terminate() {}
}

// Answer everything posted so far, including tasks dispatched while answering.
function answer(): void {
    for (let i = 0; i < inbox.length; i++) {
        inbox[i].worker.message({ result: 1, uuid: inbox[i].uuid });
    }

    inbox.length = 0;
}

async function fakePool(build: string): Promise<Any> {
    (globalThis as Any).__FakeWorker = FakeWorker;

    registerHooks({
        resolve: (specifier, context, next) => {
            if (specifier === 'node:worker_threads' && context.parentURL?.startsWith(build)) {
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,export let Worker = globalThis.__FakeWorker, parentPort = null;'
                };
            }

            return next(specifier, context);
        }
    });

    return (await import(`${build}pool.js`) as Any).default;
}

async function pool(build: string, results: Results): Promise<void> {
    let create = await fakePool(build);

    async function round(name: string, options: Any, count: number, task: () => Any, burst = true) {
        let workers = create('fake.js', options),
            calls = Math.max(1, Math.round(20000 / count));

        await timed(results, `pool: ${name}`, count * calls, async () => {
            let elapsed = 0;

            for (let c = 0; c < calls; c++) {
                let last: unknown,
                    opts = task(),
                    start = performance.now();

                for (let i = 0; i < count; i++) {
                    last = opts ? workers(typeof opts === 'function' ? opts() : opts).math.add(i, 2) : workers().math.add(i, 2);

                    if (!burst) {
                        answer();
                    }
                }

                answer();
                await last;
                elapsed += performance.now() - start;
            }

            return elapsed;
        });

        await workers.shutdown();
    }

    await round('idle worker, one at a time', { limit: 4 }, 1000, () => undefined, false);
    await round('burst of 1000, 8 workers', { limit: 8 }, 1000, () => undefined);
    await round('burst of 10000, 8 workers', { limit: 8 }, 10000, () => undefined);
    await round('burst, idleTimeout', { idleTimeout: 60000, limit: 8 }, 1000, () => undefined);
    await round('burst, heartbeat', { heartbeatInterval: 1000, heartbeatTimeout: 5000, limit: 8 }, 1000, () => undefined);
    await round('burst, maxTasksPerWorker', { limit: 8, maxTasksPerWorker: 100 }, 1000, () => undefined);
    await round('burst, timeout option', { limit: 8 }, 1000, () => ({ timeout: 60000 }));
    await round('burst, signal per task', { limit: 8 }, 1000, () => () => ({ signal: new AbortController().signal }));
    await round('burst of 1000, one shared signal', { limit: 8 }, 1000, () => ({ signal: new AbortController().signal }));
    await round('burst of 10000, one shared signal', { limit: 8 }, 10000, () => ({ signal: new AbortController().signal }));
    await round('burst of 10000, priority', {
        limit: 8,
        schedule: { compare: (meta: number) => meta, context: 0, kind: 'priority' }
    }, 10000, () => () => ({ meta: Math.random() }));
}


// ─── Bulk cancellation of queued tasks ─────────────────────────────

async function cancel(build: string, results: Results): Promise<void> {
    let create = await fakePool(build),
        noop = () => {};

    async function run(label: string, size: number, shared: boolean, priority: boolean, samples: number) {
        let aborts: number[] = [],
            drains: number[] = [],
            enqueues: number[] = [];

        for (let s = 0; s <= samples; s++) {
            let controllers = Array.from({ length: shared ? 1 : size }, () => new AbortController()),
                options: Any = { limit: 1 };

            if (priority) {
                options.schedule = { compare: (meta: number) => meta, context: 0, kind: 'priority' };
            }

            let workers = create('fake.js', options),
                promises: Promise<unknown>[] = [],
                running = workers({ meta: 0 }).work();

            let start = performance.now();

            for (let i = 0; i < size; i++) {
                promises.push(workers({ meta: (i * 7919) % size, signal: controllers[shared ? 0 : i].signal }).work(i));
            }

            enqueues.push(((performance.now() - start) * 1e6) / size);

            for (let i = 0; i < size; i++) {
                promises[i].catch(noop);
            }

            start = performance.now();

            for (let i = 0, n = controllers.length; i < n; i++) {
                controllers[i].abort();
            }

            aborts.push(((performance.now() - start) * 1e6) / size);
            start = performance.now();
            answer();
            drains.push(((performance.now() - start) * 1e6) / size);
            await running;
            await workers.shutdown();
        }

        results[`cancel: ${label}, enqueue (${size})`] = median(enqueues.slice(1));
        results[`cancel: ${label}, abort (${size})`] = median(aborts.slice(1));
        results[`cancel: ${label}, drain (${size})`] = median(drains.slice(1));
    }

    for (let size of [100, 10000]) {
        let samples = size === 100 ? 200 : 4;

        await run('signal per task', size, false, false, samples);
        await run('shared signal', size, true, false, samples);
        await run('signal per task, priority', size, false, true, samples);
    }

    // Quadratic in the original code, so this size only runs on request.
    if (process.env.BENCH_HUGE) {
        await run('shared signal', 100000, true, false, 1);
    }
}


// ─── Worker side with a fake port ──────────────────────────────────

async function worker(build: string, results: Results): Promise<void> {
    let port: Any = { onmessage: null, postMessage: () => {} };

    (globalThis as Any).self = port;

    let { default: onmessage } = await import(`${build}onmessage.js`) as Any;

    onmessage({
        async: async (a: number) => a,
        events: function (this: Any) {
            for (let i = 0; i < 100; i++) {
                this.dispatch('progress', { percent: i });
            }
        },
        math: { add: (a: number, b: number) => a + b },
        object: (value: unknown) => value
    });

    async function run(name: string, path: string, args: unknown[], ops = 1) {
        await timed(results, `worker: ${name}`, 10000 * ops, async () => {
            let start = performance.now();

            for (let i = 1; i <= 10000; i++) {
                await port.onmessage({ data: { args, path, uuid: i } });
            }

            return performance.now() - start;
        });
    }

    await run('sync action, primitive result', 'math.add', [1, 2]);
    await run('async action', 'async', [1]);
    await run('sync action, object result', 'object', [{ data: { x: 1, y: 2 }, id: 1 }]);
    await run('event dispatch', 'events', [], 100);
}


// ─── Real worker threads ───────────────────────────────────────────

async function real(build: string, results: Results): Promise<void> {
    let create = (await import(`${build}pool.js`) as Any).default,
        payloads: Record<string, unknown> = {
            '1000 objects': Array.from({ length: 1000 }, (_, i) => ({ id: i, name: `n${i}`, value: i / 2 })),
            number: 42
        },
        script = new URL('./lib-worker.mjs', import.meta.url).href;

    // Workers inherit a copy of the environment.
    process.env.BENCH_BUILD = build;

    async function floor(label: string, payload: unknown, limit: number, count: number) {
        let workers = Array.from({ length: limit }, () => new Worker(fileURLToPath(new URL('./echo-worker.cjs', import.meta.url)))),
            done = 0,
            finish = () => {},
            sent = 0;

        for (let w of workers) {
            w.on('message', () => {
                if (++done === count) {
                    finish();
                }
                else if (sent < count) {
                    w.postMessage({ args: [payload], path: 'echo', uuid: ++sent });
                }
            });
        }

        await timed(results, label, count, () => new Promise((resolve) => {
            let start = performance.now();

            done = 0;
            sent = 0;
            finish = () => resolve(performance.now() - start);

            for (let w of workers) {
                if (sent < count) {
                    w.postMessage({ args: [payload], path: 'echo', uuid: ++sent });
                }
            }
        }));

        await Promise.all(workers.map((w) => w.terminate()));
    }

    for (let [name, payload] of Object.entries(payloads)) {
        let count = name === 'number' ? 10000 : 100;

        for (let limit of name === 'number' ? [1, 4, 8] : [1, 4]) {
            let workers = create(script, { limit });

            await Promise.all(Array.from({ length: limit * 4 }, () => workers().echo(1)));

            if (limit === 1) {
                await timed(results, `real: latency, ${name}`, count / 5, async () => {
                    let start = performance.now();

                    for (let i = 0; i < count / 5; i++) {
                        await workers().echo(payload);
                    }

                    return performance.now() - start;
                });
            }

            await timed(results, `real: throughput, ${name}, ${limit} workers`, count, async () => {
                let promises = new Array(count),
                    start = performance.now();

                for (let i = 0; i < count; i++) {
                    promises[i] = workers().echo(payload);
                }

                await Promise.all(promises);

                return performance.now() - start;
            });

            await workers.shutdown();
            await floor(`real: bare postMessage echo, ${name}, ${limit} workers`, payload, limit, count);
        }
    }
}


// ─── Runner ────────────────────────────────────────────────────────

let child = arg('child');

if (child) {
    let results: Results = {};

    await ({ cancel, pool, queue, real, transfer, worker } as Record<string, (build: string, results: Results) => Promise<void>>)[child](
        arg('build')!,
        results
    );
    process.stdout.write(JSON.stringify(results));
    process.exit(0);
}

let builds: Record<string, string> = { new: directory(arg('new') ?? fileURLToPath(new URL('../../build/', import.meta.url))) },
    groups = arg('only')?.split(',') ?? GROUPS,
    old = arg('old'),
    rounds = Number(arg('rounds') ?? 3);

if (old) {
    builds = { old: directory(old), ...builds };
}

console.log(`${'operation'.padEnd(58)}${old ? 'old ns/op'.padStart(14) : ''}${'new ns/op'.padStart(14)}${old ? 'ratio'.padStart(9) : ''}`);

for (let group of groups) {
    let samples: Record<string, Record<string, number[]>> = {};

    for (let i = 0; i < rounds; i++) {
        // Alternate which build goes first, so machine load drifts affect both equally.
        for (let key of i % 2 ? Object.keys(builds).reverse() : Object.keys(builds)) {
            let output = execFileSync(
                    process.execPath,
                    [fileURLToPath(import.meta.url), '--child', group, '--build', builds[key]],
                    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
                ),
                results = JSON.parse(output) as Results;

            for (let name in results) {
                ((samples[name] ??= {})[key] ??= []).push(results[name]);
            }
        }
    }

    for (let name in samples) {
        let after = median(samples[name].new),
            before = old ? median(samples[name].old) : 0;

        console.log(
            name.padEnd(58) +
            (old ? before.toFixed(1).padStart(14) : '') +
            after.toFixed(1).padStart(14) +
            (old ? `${(before / after).toFixed(2)}x`.padStart(9) : '')
        );
    }
}
