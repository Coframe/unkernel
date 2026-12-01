// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// N, W and U for the benchmark guests (test/guest/kbench.c and
// test/guest/a64/bench.c), from one source with one compiler and the same
// flags as build.zig's guests:
//   N  the host's own code (zig cc, x86_64-linux-musl or what --native-target names)
//   W  wasm32-wasi (zig cc), run by this Node's WASI with TurboFan from the
//      start (--no-liftoff: main's loops run in one call, and V8 has no
//      on-stack replacement for wasm, so the default would time Liftoff code)
//   U  the aarch64 guest of zig-out on kwemu-harness-jit.wasm at the default
//      threshold (memory64; memory32 too when wasm-opt is found), in seconds
//      from the harness's instret and MIPS
// and the ratios W/N and U/W. Medians of --reps runs (default 5), rounds
// interleaved. Every run's checksum line must equal the others'.
// usage: node test/nwu-bench.mjs [zig-out prefix] [--reps N] [--only name,name] [--liftoff] [--tier] [--qemu]
//   --liftoff adds W under V8's default tiering, --tier adds U without the JIT,
//   --qemu the guest under qemu-aarch64 user mode (QEMU_AARCH64= names another binary)
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJitHost } from "./kwemu-jit-host.mjs";

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const prefix = resolve(argv.find((a, i) => !a.startsWith("--") && !(argv[i - 1] ?? "").match(/^--(reps|only|native-target)$/)) ?? "zig-out");
const reps = Number(opt("--reps", "5"));
const only = opt("--only", "")?.split(",").filter(Boolean);
const root = fileURLToPath(new URL("..", import.meta.url));
const zig = process.env.ZIG ?? "zig";
const flags = ["-O3", "-std=gnu11", "-Wall", "-fno-vectorize", "-fno-slp-vectorize"];
const dec = new TextDecoder();

// Long enough for V8 to tier the kernel-side loop and the modules up, and
// for N to be far above process start.
const cases = [
  { name: "sieve+fib", guest: "bench", src: "test/guest/a64/bench.c", args: ["2000000", "40", "36"] },
  { name: "mem", guest: "kbench", src: "test/guest/kbench.c", args: ["mem", "60"] },
  { name: "fib", guest: "kbench", src: "test/guest/kbench.c", args: ["fib", "38"] },
  { name: "fp", guest: "kbench", src: "test/guest/kbench.c", args: ["fp", "150"] },
  { name: "sha", guest: "kbench", src: "test/guest/kbench.c", args: ["sha", "40"] },
  { name: "interp", guest: "kbench", src: "test/guest/kbench.c", args: ["interp", "80"] },
].filter((c) => !only?.length || only.includes(c.name));

const dir = await mkdtemp(join(tmpdir(), "kw-nwu-"));
function build(src, target, out) {
  const p = spawnSync(zig, ["cc", "-target", target, ...flags, join(root, src), "-lm", "-o", out], { encoding: "utf8" });
  if (p.status !== 0) throw new Error(`zig cc -target ${target} ${src}: ${p.stderr || p.error}`);
}
const nativeTarget = opt("--native-target", `${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-musl`);
for (const g of new Set(cases.map((c) => c.guest))) {
  const src = cases.find((c) => c.guest === g).src;
  build(src, nativeTarget, join(dir, g));
  build(src, "wasm32-wasi", join(dir, `${g}.wasm`));
}

// W: a Node of its own per run, timing _start alone.
const wasiRunner = join(dir, "wasi-run.mjs");
await writeFile(wasiRunner, `
import { readFile } from "node:fs/promises";
import { WASI } from "node:wasi";
const [file, ...args] = process.argv.slice(2);
const wasi = new WASI({ version: "preview1", args: [file, ...args], returnOnExit: true });
const inst = await WebAssembly.instantiate(await WebAssembly.compile(await readFile(file)), wasi.getImportObject());
const t0 = process.hrtime.bigint();
const status = wasi.start(inst);
console.error("seconds=" + Number(process.hrtime.bigint() - t0) / 1e9);
process.exit(status);
`);
function runW(c, nodeFlags) {
  const p = spawnSync(process.execPath, ["--no-warnings", ...nodeFlags, wasiRunner, join(dir, `${c.guest}.wasm`), ...c.args], { encoding: "utf8" });
  return { status: p.status, out: p.stdout, seconds: Number(/seconds=([\d.e-]+)/.exec(p.stderr)?.[1] ?? NaN), err: p.stderr };
}
function runQemu(c) {
  const t0 = process.hrtime.bigint();
  const p = spawnSync(process.env.QEMU_AARCH64 ?? "qemu-aarch64", [join(prefix, "guest", "a64", `${c.guest}.elf`), ...c.args], { encoding: "utf8" });
  return { status: p.status, out: p.stdout ?? "", seconds: Number(process.hrtime.bigint() - t0) / 1e9, err: p.stderr ?? String(p.error) };
}
function runN(c) {
  const t0 = process.hrtime.bigint();
  const p = spawnSync(join(dir, c.guest), c.args, { encoding: "utf8" });
  return { status: p.status, out: p.stdout, seconds: Number(process.hrtime.bigint() - t0) / 1e9, err: p.stderr };
}

// U: the harness in this process (as test/kwemu-bench.mjs runs it).
const jitPath = join(prefix, "bin", "kwemu-harness-jit.wasm");
const jitModule = await WebAssembly.compile(await readFile(jitPath));
let jit32Module = null;
{
  const wasmOpt = process.env.WASM_OPT ?? join(root, "vendor/toolchain/binaryen/bin/wasm-opt");
  if (existsSync(wasmOpt)) {
    const out = join(dir, "kwemu-harness-jit32.wasm");
    const p = spawnSync(wasmOpt, ["-g", "--enable-memory64", "--enable-bulk-memory", "--enable-sign-ext", "--enable-nontrapping-float-to-int", "--enable-mutable-globals", "--enable-threads", "--memory64-lowering", "--table64-lowering", jitPath, "-o", out], { encoding: "utf8" });
    if (p.status !== 0) throw new Error(`wasm-opt lowering: ${p.stderr}`);
    jit32Module = await WebAssembly.compile(await readFile(out));
  } else console.error(`no memory32 column: ${wasmOpt} not found (set WASM_OPT)`);
}
async function runU(c, module, hostOpts) {
  let out = "", err = "", mem;
  const jit = createJitHost(hostOpts);
  const inst = await WebAssembly.instantiate(module, {
    env: {
      host_write: (fd, ptr, len) => {
        const s = dec.decode(new Uint8Array(mem.buffer, Number(ptr), Number(len)));
        if (fd === 2) err += s; else out += s;
      },
      host_now_ns: () => Number(process.hrtime.bigint()),
    },
    unkernel: jit.imports,
  });
  const ex = inst.exports;
  mem = ex.memory;
  jit.attach(ex);
  const image = await readFile(join(prefix, "guest", "a64", `${c.guest}.elf`));
  const argBytes = new TextEncoder().encode([c.guest, ...c.args].join("\0") + "\0");
  const total = image.length + argBytes.length;
  const ptr = Number(ex.kwh_buf(BigInt(total)));
  new Uint8Array(mem.buffer, ptr, total).set(image);
  new Uint8Array(mem.buffer, ptr + image.length, argBytes.length).set(argBytes);
  const status = ex.kwh_run(BigInt(image.length), BigInt(argBytes.length), 1);
  const m = /instret=(\d+) .*MIPS=([\d.]+)/.exec(err);
  if (jit.stats.errors.length) err += jit.stats.errors.join("\n");
  return { status: jit.stats.errors.length ? -1 : status, out, err, seconds: m ? Number(m[1]) / 1e6 / Number(m[2]) : NaN, minsns: m ? Number(m[1]) / 1e6 : NaN };
}

const cols = [["N", (c) => runN(c)], ["W", (c) => runW(c, ["--no-liftoff"])]];
if (argv.includes("--liftoff")) cols.push(["W default tiers", (c) => runW(c, [])]);
if (argv.includes("--qemu")) cols.push(["qemu-aarch64", runQemu]);
if (argv.includes("--tier")) cols.push(["U no JIT", (c) => runU(c, jitModule, { available: false })]);
cols.push(["U", (c) => runU(c, jitModule, {})]);
if (jit32Module) cols.push(["U mem32", (c) => runU(c, jit32Module, { mem32: true })]);

const med = (a) => [...a].sort((x, y) => x - y)[(a.length - 1) >> 1];
const uCol = jit32Module ? "U mem32" : "U";
console.log(`| benchmark | guest Minsns | ${cols.map(([n]) => `${n} s`).join(" | ")} | W/N | ${uCol}/W | ${uCol}/N |`);
console.log(`| --- | ---: | ${cols.map(() => "---:").join(" | ")} | ---: | ---: | ---: |`);
let failed = 0;
const ratios = { wn: [], uw: [], un: [] };
for (const c of cases) {
  const times = cols.map(() => []);
  let sum = null, minsns = NaN;
  for (let r = 0; r < reps && !failed; r++) {
    for (let i = 0; i < cols.length; i++) {
      const res = await cols[i][1](c);
      const line = res.out.trim().split("\n").pop();
      if (res.status !== 0 || !Number.isFinite(res.seconds)) {
        failed++;
        console.error(`FAIL ${c.name} ${cols[i][0]}: status ${res.status}\n${res.out}\n${res.err}`);
        break;
      }
      if (sum !== null && sum !== line) {
        failed++;
        console.error(`checksum mismatch ${c.name} ${cols[i][0]}: ${line} vs ${sum}`);
        break;
      }
      sum = line;
      if (res.minsns) minsns = res.minsns;
      times[i].push(res.seconds);
    }
  }
  if (failed) break;
  const t = Object.fromEntries(cols.map(([n], i) => [n, med(times[i])]));
  const wn = t.W / t.N, uw = t[uCol] / t.W, un = t[uCol] / t.N;
  ratios.wn.push(wn); ratios.uw.push(uw); ratios.un.push(un);
  console.log(`| ${c.name} | ${minsns.toFixed(0)} | ${cols.map(([n]) => t[n].toFixed(3)).join(" | ")} | ${wn.toFixed(2)} | ${uw.toFixed(2)} | ${un.toFixed(2)} |`);
}
await rm(dir, { recursive: true, force: true });
if (failed) process.exit(1);
const geo = (a) => Math.exp(a.reduce((s, x) => s + Math.log(x), 0) / a.length);
if (ratios.wn.length > 1)
  console.log(`| geometric mean | | ${cols.map(() => "").join(" | ")} | ${geo(ratios.wn).toFixed(2)} | ${geo(ratios.uw).toFixed(2)} | ${geo(ratios.un).toFixed(2)} |`);
