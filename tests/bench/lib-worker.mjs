// Worker entry for the real-thread benchmarks: serves actions through the library's own `onmessage`, loaded
// from the build directory named by BENCH_BUILD.
let { default: onmessage } = await import(process.env.BENCH_BUILD + 'onmessage.js');

onmessage({
    echo: (value) => value
});
