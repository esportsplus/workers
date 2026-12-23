import { WorkerLike, WorkerPort } from '../types';


const cores = (): number => navigator.hardwareConcurrency;

// Browsers cannot list a signal's listeners, so whether ours is the last one is unknown.
const isLastAbortListener = (_signal: AbortSignal, _listener: () => void): boolean => false;

const spawn = (url: string): WorkerLike => new Worker(url, { type: 'module' }) as unknown as WorkerLike;

const workerPort = (): WorkerPort | null => null;


export { cores, isLastAbortListener, spawn, workerPort };
