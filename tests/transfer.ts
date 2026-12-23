import { afterEach, describe, expect, it } from 'vitest';
import { MessageChannel } from 'node:worker_threads';

import { collectTransferables } from '../src/transfer';


describe('collectTransferables', () => {

    describe('primitives', () => {
        it('returns empty array for null', () => {
            expect(collectTransferables(null)).toEqual([]);
        });

        it('returns empty array for undefined', () => {
            expect(collectTransferables(undefined)).toEqual([]);
        });

        it('returns empty array for number', () => {
            expect(collectTransferables(42)).toEqual([]);
        });

        it('returns empty array for string', () => {
            expect(collectTransferables('hello')).toEqual([]);
        });

        it('returns empty array for boolean', () => {
            expect(collectTransferables(true)).toEqual([]);
        });
    });


    describe('ArrayBuffer detection', () => {
        it('detects single ArrayBuffer', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables(buffer);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('detects ArrayBuffer nested in object', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables({ data: buffer });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('detects ArrayBuffer nested in array', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables([buffer]);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('detects multiple ArrayBuffers at different nesting levels', () => {
            let a = new ArrayBuffer(4),
                b = new ArrayBuffer(8),
                c = new ArrayBuffer(16);

            let result = collectTransferables({
                buffer: a,
                nested: {
                    buffer: b,
                    deeper: [c]
                }
            });

            expect(result).toHaveLength(3);
            expect(result).toContain(a);
            expect(result).toContain(b);
            expect(result).toContain(c);
        });
    });


    describe('MessagePort detection', () => {
        it('detects MessagePort', () => {
            let channel = new MessageChannel(),
                port = channel.port1;

            let result = collectTransferables({ port });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(port);

            channel.port1.close();
            channel.port2.close();
        });
    });


    describe('nested structures', () => {
        it('traverses deeply nested objects', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables({
                a: { b: { c: { d: { e: buffer } } } }
            });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('traverses arrays of objects containing transferables', () => {
            let a = new ArrayBuffer(4),
                b = new ArrayBuffer(8);

            let result = collectTransferables([
                { buffer: a },
                { buffer: b }
            ]);

            expect(result).toHaveLength(2);
            expect(result).toContain(a);
            expect(result).toContain(b);
        });

        it('handles mixed arrays and objects', () => {
            let a = new ArrayBuffer(4),
                b = new ArrayBuffer(8);

            let result = collectTransferables({
                items: [a, { nested: b }]
            });

            expect(result).toHaveLength(2);
            expect(result).toContain(a);
            expect(result).toContain(b);
        });

        it('returns empty array for empty object', () => {
            expect(collectTransferables({})).toEqual([]);
        });

        it('returns empty array for empty array', () => {
            expect(collectTransferables([])).toEqual([]);
        });
    });


    describe('stream detection', () => {
        it('detects ReadableStream', () => {
            let stream = new ReadableStream();
            let result = collectTransferables(stream);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(stream);
        });

        it('detects WritableStream', () => {
            let stream = new WritableStream();
            let result = collectTransferables(stream);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(stream);
        });

        it('detects TransformStream', () => {
            let stream = new TransformStream();
            let result = collectTransferables(stream);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(stream);
        });

        it('detects streams nested in objects', () => {
            let readable = new ReadableStream(),
                writable = new WritableStream();

            let result = collectTransferables({
                input: readable,
                output: writable
            });

            expect(result).toHaveLength(2);
            expect(result).toContain(readable);
            expect(result).toContain(writable);
        });

        it('detects streams mixed with ArrayBuffer', () => {
            let buffer = new ArrayBuffer(8),
                stream = new ReadableStream();

            let result = collectTransferables({
                data: buffer,
                stream
            });

            expect(result).toHaveLength(2);
            expect(result).toContain(buffer);
            expect(result).toContain(stream);
        });
    });


    describe('guarded type detection (mock globals)', () => {
        let originalAudioData = (globalThis as Record<string, unknown>).AudioData,
            originalImageBitmap = (globalThis as Record<string, unknown>).ImageBitmap,
            originalMediaSourceHandle = (globalThis as Record<string, unknown>).MediaSourceHandle,
            originalOffscreenCanvas = (globalThis as Record<string, unknown>).OffscreenCanvas,
            originalRTCDataChannel = (globalThis as Record<string, unknown>).RTCDataChannel,
            originalVideoFrame = (globalThis as Record<string, unknown>).VideoFrame;

        afterEach(() => {
            if (originalAudioData === undefined) {
                delete (globalThis as Record<string, unknown>).AudioData;
            }
            else {
                (globalThis as Record<string, unknown>).AudioData = originalAudioData;
            }

            if (originalImageBitmap === undefined) {
                delete (globalThis as Record<string, unknown>).ImageBitmap;
            }
            else {
                (globalThis as Record<string, unknown>).ImageBitmap = originalImageBitmap;
            }

            if (originalMediaSourceHandle === undefined) {
                delete (globalThis as Record<string, unknown>).MediaSourceHandle;
            }
            else {
                (globalThis as Record<string, unknown>).MediaSourceHandle = originalMediaSourceHandle;
            }

            if (originalOffscreenCanvas === undefined) {
                delete (globalThis as Record<string, unknown>).OffscreenCanvas;
            }
            else {
                (globalThis as Record<string, unknown>).OffscreenCanvas = originalOffscreenCanvas;
            }

            if (originalRTCDataChannel === undefined) {
                delete (globalThis as Record<string, unknown>).RTCDataChannel;
            }
            else {
                (globalThis as Record<string, unknown>).RTCDataChannel = originalRTCDataChannel;
            }

            if (originalVideoFrame === undefined) {
                delete (globalThis as Record<string, unknown>).VideoFrame;
            }
            else {
                (globalThis as Record<string, unknown>).VideoFrame = originalVideoFrame;
            }
        });

        it('detects VideoFrame when available', () => {
            class MockVideoFrame {}

            (globalThis as Record<string, unknown>).VideoFrame = MockVideoFrame;

            let frame = new MockVideoFrame();
            let result = collectTransferables(frame);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(frame);
        });

        it('detects AudioData when available', () => {
            class MockAudioData {}

            (globalThis as Record<string, unknown>).AudioData = MockAudioData;

            let audio = new MockAudioData();
            let result = collectTransferables(audio);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(audio);
        });

        it('detects MediaSourceHandle when available', () => {
            class MockMediaSourceHandle {}

            (globalThis as Record<string, unknown>).MediaSourceHandle = MockMediaSourceHandle;

            let handle = new MockMediaSourceHandle();
            let result = collectTransferables(handle);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(handle);
        });

        it('detects RTCDataChannel when available', () => {
            class MockRTCDataChannel {}

            (globalThis as Record<string, unknown>).RTCDataChannel = MockRTCDataChannel;

            let channel = new MockRTCDataChannel();
            let result = collectTransferables(channel);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(channel);
        });

        it('detects ImageBitmap when available', () => {
            class MockImageBitmap {}

            (globalThis as Record<string, unknown>).ImageBitmap = MockImageBitmap;

            let bitmap = new MockImageBitmap();
            let result = collectTransferables(bitmap);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(bitmap);
        });

        it('detects OffscreenCanvas when available', () => {
            class MockOffscreenCanvas {}

            (globalThis as Record<string, unknown>).OffscreenCanvas = MockOffscreenCanvas;

            let canvas = new MockOffscreenCanvas();
            let result = collectTransferables(canvas);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(canvas);
        });

        it('ignores unavailable types gracefully', () => {
            delete (globalThis as Record<string, unknown>).AudioData;
            delete (globalThis as Record<string, unknown>).ImageBitmap;
            delete (globalThis as Record<string, unknown>).MediaSourceHandle;
            delete (globalThis as Record<string, unknown>).OffscreenCanvas;
            delete (globalThis as Record<string, unknown>).RTCDataChannel;
            delete (globalThis as Record<string, unknown>).VideoFrame;

            let buffer = new ArrayBuffer(8);
            let result = collectTransferables({ data: buffer });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('detects multiple guarded types together', () => {
            class MockAudioData {}
            class MockVideoFrame {}

            (globalThis as Record<string, unknown>).AudioData = MockAudioData;
            (globalThis as Record<string, unknown>).VideoFrame = MockVideoFrame;

            let audio = new MockAudioData(),
                buffer = new ArrayBuffer(8),
                stream = new ReadableStream(),
                video = new MockVideoFrame();

            let result = collectTransferables({
                audio,
                buffer,
                nested: { stream, video }
            });

            expect(result).toHaveLength(4);
            expect(result).toContain(audio);
            expect(result).toContain(buffer);
            expect(result).toContain(stream);
            expect(result).toContain(video);
        });

        it('detects WebTransport streams via ReadableStream/WritableStream inheritance', () => {
            class WebTransportReceiveStream extends ReadableStream {}
            class WebTransportSendStream extends WritableStream {}

            let receive = new WebTransportReceiveStream(),
                send = new WebTransportSendStream();

            let result = collectTransferables({ receive, send });

            expect(result).toHaveLength(2);
            expect(result).toContain(receive);
            expect(result).toContain(send);
        });
    });


    describe('typed-array / view leaves (P1)', () => {
        it('returns empty for a top-level Uint8Array', () => {
            expect(collectTransferables(new Uint8Array(16))).toEqual([]);
        });

        it('returns empty for a top-level Float32Array', () => {
            expect(collectTransferables(new Float32Array(16))).toEqual([]);
        });

        it('returns empty for a top-level DataView', () => {
            expect(collectTransferables(new DataView(new ArrayBuffer(16)))).toEqual([]);
        });

        it('returns empty for a Node Buffer', () => {
            expect(collectTransferables(Buffer.alloc(16))).toEqual([]);
        });

        it('returns empty for a view nested in an object', () => {
            expect(collectTransferables({ img: new Float32Array(16) })).toEqual([]);
        });

        it('returns empty for a view nested in an array', () => {
            expect(collectTransferables([new Uint8Array(16)])).toEqual([]);
        });

        it('does not transfer a view backing buffer but still yields a sibling ArrayBuffer', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables([new Uint8Array(16), buffer]);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('yields a real ArrayBuffer nested beside a view in an object', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables({ raw: buffer, view: new Uint8Array(16) });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('completes a 1 MB view in well under a millisecond', () => {
            let view = new Uint8Array(1024 * 1024);
            let start = performance.now();

            expect(collectTransferables(view)).toEqual([]);

            expect(performance.now() - start).toBeLessThan(1);
        });
    });


    describe('edge cases', () => {
        it('handles objects with no transferables', () => {
            let result = collectTransferables({
                name: 'test',
                count: 42,
                active: true,
                nested: { value: 'hello' }
            });

            expect(result).toEqual([]);
        });

        it('handles array with primitives only', () => {
            let result = collectTransferables([1, 'two', true, null, undefined]);

            expect(result).toEqual([]);
        });
    });


    describe('fast-path optimization', () => {
        it('returns empty for bigint primitive', () => {
            expect(collectTransferables(BigInt(42))).toEqual([]);
        });

        it('returns empty for symbol primitive', () => {
            expect(collectTransferables(Symbol('test'))).toEqual([]);
        });

        it('returns empty for shallow primitive-only object', () => {
            let result = collectTransferables({
                a: 1,
                b: 'two',
                c: true,
                d: null,
                e: undefined
            });

            expect(result).toEqual([]);
        });

        it('returns empty for shallow primitive-only array', () => {
            let result = collectTransferables([1, 'hello', false, null, undefined, 0]);

            expect(result).toEqual([]);
        });

        it('falls through to full traversal when object has nested object', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables({
                a: 1,
                b: 'two',
                nested: { deep: buffer }
            });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('falls through to full traversal when array has non-primitive', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables([1, 'two', { data: buffer }]);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('still finds transferables inside deeply nested structures', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables({
                level1: {
                    level2: {
                        level3: [buffer]
                    }
                }
            });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('falls through for ArrayBuffer (not a plain object)', () => {
            let buffer = new ArrayBuffer(8);
            let result = collectTransferables(buffer);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buffer);
        });

        it('falls through for ReadableStream (not a plain object)', () => {
            let stream = new ReadableStream();
            let result = collectTransferables(stream);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(stream);
        });
    });


    describe('cyclic and shared references', () => {
        it('terminates on a self-referencing cycle and returns the transferable once', () => {
            let buf = new ArrayBuffer(8);
            let o: Record<string, unknown> = { buf };

            o.self = o;

            let result = collectTransferables(o);

            expect(result).toHaveLength(1);
            expect(result).toContain(buf);
        });

        it('terminates on a mutual parent-back-reference cycle and returns the transferable once', () => {
            let buf = new ArrayBuffer(8);
            let a: Record<string, unknown> = { buf },
                b: Record<string, unknown> = {};

            a.b = b;
            b.a = a;

            let result = collectTransferables(a);

            expect(result).toHaveLength(1);
            expect(result).toContain(buf);
        });

        it('dedups a diamond where one transferable is reachable via two paths', () => {
            let buf = new ArrayBuffer(8);
            let result = collectTransferables({ a: buf, c: { buf } });

            expect(result).toHaveLength(1);
            expect(result).toContain(buf);
        });

        it('dedups a shared non-transferable container and finds its inner transferable once', () => {
            let buf = new ArrayBuffer(8);
            let shared = { buf };

            let result = collectTransferables({ x: shared, y: shared });

            expect(result).toHaveLength(1);
            expect(result).toContain(buf);
        });

        it('dedups the same buffer twice at array level 1', () => {
            let buf = new ArrayBuffer(8);
            let result = collectTransferables([buf, buf]);

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buf);
        });

        it('dedups the same buffer twice at object level 1', () => {
            let buf = new ArrayBuffer(8);
            let result = collectTransferables({ a: buf, b: buf });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buf);
        });

        it('dedups a shared container reached via two object keys', () => {
            let buf = new ArrayBuffer(8);
            let shared = { buf };

            let result = collectTransferables({ a: shared, b: shared });

            expect(result).toHaveLength(1);
            expect(result).toContain(buf);
        });

        it('terminates on a self-cycle with no transferables', () => {
            let o: Record<string, unknown> = {};

            o.self = o;

            let result = collectTransferables(o);

            expect(result).toEqual([]);
        });

        it('collects a buffer once through a deeply nested chain', () => {
            let buf = new ArrayBuffer(8);
            let result = collectTransferables({ a: { b: { c: buf } } });

            expect(result).toHaveLength(1);
            expect(result[0]).toBe(buf);
        });

        it('finds every distinct transferable once inside a cycle', () => {
            let a = new ArrayBuffer(4),
                b = new ArrayBuffer(8),
                c = new ArrayBuffer(16);

            let root: Record<string, unknown> = { a, nested: { b, deeper: { c } } };

            root.loop = root;

            let result = collectTransferables(root);

            expect(result).toHaveLength(3);
            expect(result).toContain(a);
            expect(result).toContain(b);
            expect(result).toContain(c);
        });
    });


    describe('large and repeated structures', () => {
        it('keeps deduplicating containers once there are many of them', () => {
            let shared = { data: new ArrayBuffer(8) },
                rows: unknown[] = [];

            for (let i = 0; i < 50; i++) {
                rows.push({ own: { id: i }, shared });
            }

            rows.push(rows);

            expect(collectTransferables(rows)).toEqual([shared.data]);
        });

        it('collects many distinct buffers once each, in walk order', () => {
            let buffers = Array.from({ length: 40 }, () => new ArrayBuffer(1)),
                result = collectTransferables([...buffers, ...buffers]);

            expect(result).toHaveLength(40);
            expect(result.every((buffer, i) => buffer === buffers[i])).toBe(true);
        });

        it('finds transferables among and inside class instances of one type', () => {
            class Row {
                data: ArrayBuffer | null;

                constructor(data: ArrayBuffer | null) {
                    this.data = data;
                }
            }

            let inner = new ArrayBuffer(8),
                sibling = new ArrayBuffer(8);

            expect(new Set(collectTransferables([new Row(null), sibling, new Row(inner), new Row(null)]))).toEqual(new Set([inner, sibling]));
        });

        it('detects a transferable subclass after a plain instance of its parent class chain', () => {
            class Sub extends ArrayBuffer {}

            let sub = new Sub(4);

            expect(collectTransferables([new Date(), sub, new Date()])).toEqual([sub]);
        });

        it('reads each getter once, including on an object reachable twice', () => {
            let reads = 0,
                shared = {
                    get value() {
                        reads++;
                        return 1;
                    }
                };

            collectTransferables([{ a: shared, b: shared }, shared]);

            expect(reads).toBe(1);
        });
    });
});
