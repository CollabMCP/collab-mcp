// Benchmark of the WebAssembly module as production uses it: the operations
// are called through the wasm-bindgen glue (which copies arguments into the
// module's memory and results out of it), from Bun or Node. The TypeScript
// wrapper on top adds argument checks (and, for `seal`, splitting the result
// into two arrays), the same for every build compared.
//
//   bun packages/crypto/scripts/bench.ts [options]
//
//   --module <label>=<file>  add a build of the production module to compare
//                            (the `_bg.wasm` output of wasm-bindgen; its
//                            `collab_crypto.js` glue is used if it is next to
//                            it, else the committed glue). Repeatable.
//                            The committed module is always included, as
//                            "committed", and is the reference column.
//   --filter <re>            run only the cases whose name matches.
//   --json                   print the results as JSON.
//
// Several modules are measured in the same process, interleaved: each case
// takes samples of every module in turn (in a fresh random order per round,
// after at least WARMUP_MS of warm-up per module), so drift of the
// machine (clock frequency, other load) affects all of them alike. A sample
// runs the operation n times (n chosen so a sample takes about SAMPLE_MS);
// the result per module is the time per operation of its fastest sample
// (`min`, the least disturbed) and of its median sample, and the change
// against the reference is the median over the rounds of the paired ratio.
// Setup (keys, the message to open, CPace sessions to consume) is outside the
// timed region. Pin the process to one core on machines with mixed core types
// (`taskset -c 2 bun ...`).
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SIZES = [0, 1024, 64 * 1024, 1024 * 1024];
const SAMPLE_MS = 10;
const MIN_ROUNDS = 30;
const BUDGET_MS = 3000;
const WARMUP_MS = 200;

const GLUE = fileURLToPath(
	new URL("../src/generated/prod/collab_crypto.js", import.meta.url),
);
const COMMITTED = new URL(
	"../src/generated/prod/wasm-base64.ts",
	import.meta.url,
);

function args(name: string): string[] {
	const out: string[] = [];
	process.argv.forEach((a, i) => {
		const next = process.argv[i + 1];
		if (a === name && next !== undefined) out.push(next);
	});
	return out;
}

// biome-ignore lint/suspicious/noExplicitAny: the generated glue, loaded per module
type Glue = any;

interface Module {
	label: string;
	glue: Glue;
}

const glueDir = mkdtempSync(join(tmpdir(), "collab-crypto-bench-"));
process.on("exit", () => rmSync(glueDir, { recursive: true, force: true }));

/**
 * A separate instance of the glue, and so of the module, per build: the glue
 * keeps its instance in a module-level variable, and runtimes load a module
 * file once (Bun also ignores a query string), so each build gets a copy.
 */
async function load(
	label: string,
	bytes: Uint8Array,
	gluePath: string,
): Promise<Module> {
	const copy = join(glueDir, `glue-${modulesLoaded++}.js`);
	copyFileSync(gluePath, copy);
	const glue = await import(pathToFileURL(copy).href);
	const memory = glue.initSync({ module: bytes }).memory;
	if (seenMemories.has(memory)) throw new Error(`${label}: instance reused`);
	seenMemories.add(memory);
	return { label, glue };
}
let modulesLoaded = 0;
const seenMemories = new Set<unknown>();

const { WASM_BASE64 } = await import(COMMITTED.href);
const modules: Module[] = [
	await load("committed", Buffer.from(WASM_BASE64, "base64"), GLUE),
];
for (const spec of args("--module")) {
	const at = spec.indexOf("=");
	if (at <= 0) throw new Error(`--module expects <label>=<file>: ${spec}`);
	const wasm = spec.slice(at + 1);
	const ownGlue = join(dirname(wasm), "collab_crypto.js");
	modules.push(
		await load(
			spec.slice(0, at),
			readFileSync(wasm),
			existsSync(ownGlue) ? ownGlue : GLUE,
		),
	);
}
const filter = new RegExp(args("--filter")[0] ?? "");
const json = process.argv.includes("--json");

function random(n: number): Uint8Array {
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i += 65536) {
		crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
	}
	return out;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2
		? (sorted[mid] as number)
		: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * One benchmark case for one module: `run(n)` performs n operations;
 * `prepare(n)`, if given, runs untimed before every sample (for operations
 * that consume their input).
 */
interface Case {
	run: (n: number) => void;
	prepare?: (n: number) => void;
}

interface Result {
	name: string;
	/** Microseconds per operation, per module label. */
	min: Record<string, number>;
	median: Record<string, number>;
	/** Median paired ratio (module / reference) minus 1, per module label. */
	change: Record<string, number>;
	rounds: number;
	opsPerSample: number;
}

const results: Result[] = [];

function timeSample(c: Case, n: number): number {
	c.prepare?.(n);
	const t0 = performance.now();
	c.run(n);
	return ((performance.now() - t0) * 1000) / n;
}

function bench(
	name: string,
	make: (glue: Glue) => Case,
	maxN = Number.POSITIVE_INFINITY,
): void {
	if (!filter.test(name)) return;
	const cases = modules.map((m) => make(m.glue));
	// Find how many operations fill one sample, then warm up every module for
	// at least WARMUP_MS (so the engine has optimised the code).
	let n = 1;
	for (;;) {
		let slowest = 0;
		for (const c of cases) slowest = Math.max(slowest, timeSample(c, n));
		if (slowest * n >= SAMPLE_MS * 1000 || n >= maxN) break;
		n = Math.min(
			maxN,
			n * 2,
			Math.max(n + 1, Math.ceil((SAMPLE_MS * 1000) / slowest)),
		);
	}
	for (const c of cases) {
		const warm = performance.now();
		while (performance.now() - warm < WARMUP_MS) timeSample(c, n);
	}
	const samples: number[][] = cases.map(() => []);
	const order = cases.map((_, i) => i);
	const start = performance.now();
	let round = 0;
	while (round < MIN_ROUNDS || performance.now() - start < BUDGET_MS) {
		// A fresh random order per round: no module always follows the same
		// one (and inherits its garbage or cache state).
		for (let k = order.length - 1; k > 0; k--) {
			const j = Math.floor(Math.random() * (k + 1));
			[order[k], order[j]] = [order[j] as number, order[k] as number];
		}
		for (const i of order) {
			(samples[i] as number[]).push(timeSample(cases[i] as Case, n));
		}
		round++;
	}
	const reference = samples[0] as number[];
	const result: Result = {
		name,
		min: {},
		median: {},
		change: {},
		rounds: round,
		opsPerSample: n,
	};
	modules.forEach((m, i) => {
		const s = samples[i] as number[];
		result.min[m.label] = Math.min(...s);
		result.median[m.label] = median(s);
		result.change[m.label] =
			median(s.map((v, r) => v / (reference[r] as number))) - 1;
	});
	results.push(result);
	if (!json) {
		const cells = modules.map((m) => {
			const min = (result.min[m.label] as number).toFixed(2).padStart(10);
			if (m.label === "committed") return min;
			const change = ((result.change[m.label] as number) * 100).toFixed(1);
			return `${min} ${`${change}%`.padStart(7)}`;
		});
		console.log(`${name.padEnd(24)} ${cells.join("  ")}  [${round} x ${n}]`);
	}
}

if (!json) {
	console.log(
		`${"us per op (min)".padEnd(24)} ${modules.map((m, i) => m.label.padStart(i === 0 ? 10 : 18)).join("  ")}`,
	);
}

const aad = random(32);

bench("generateDeviceKeys", (g) => ({
	run: (n) => {
		for (let i = 0; i < n; i++) g.generateDeviceKeys().free();
	},
}));

for (const size of SIZES) {
	const message = random(size);
	bench(`sign ${size}`, (g) => {
		const keys = g.generateDeviceKeys();
		return {
			run: (n) => {
				for (let i = 0; i < n; i++) g.sign(keys, message);
			},
		};
	});
	bench(`verify ${size}`, (g) => {
		const keys = g.generateDeviceKeys();
		const signing = keys.signingPublicKey();
		const signature = g.sign(keys, message);
		return {
			run: (n) => {
				for (let i = 0; i < n; i++) {
					if (!g.verify(signing, message, signature)) throw new Error("verify");
				}
			},
		};
	});
	bench(`seal ${size}`, (g) => {
		const keys = g.generateDeviceKeys();
		const recipientKeys = g.generateDeviceKeys();
		const recipient = recipientKeys.encryptionPublicKey();
		recipientKeys.free();
		return {
			run: (n) => {
				for (let i = 0; i < n; i++) g.seal(keys, recipient, message, aad);
			},
		};
	});
	bench(`open ${size}`, (g) => {
		const sender = g.generateDeviceKeys();
		const recipient = g.generateDeviceKeys();
		const sealed = g.seal(
			sender,
			recipient.encryptionPublicKey(),
			message,
			aad,
		);
		const senderPublic = sender.encryptionPublicKey();
		const enc = sealed.subarray(0, 32);
		const ciphertext = sealed.subarray(32);
		return {
			run: (n) => {
				for (let i = 0; i < n; i++) {
					const opened = g.open(recipient, senderPublic, enc, ciphertext, aad);
					if (opened.length !== size) throw new Error("open");
				}
			},
		};
	});
}

bench("wrapDeviceKeys", (g) => {
	const keys = g.generateDeviceKeys();
	const wrappingKey = random(32);
	return {
		run: (n) => {
			for (let i = 0; i < n; i++) g.wrapDeviceKeys(keys, wrappingKey);
		},
	};
});
bench("unwrapDeviceKeys", (g) => {
	const wrappingKey = random(32);
	const keys = g.generateDeviceKeys();
	const wrapped = g.wrapDeviceKeys(keys, wrappingKey);
	keys.free();
	return {
		run: (n) => {
			for (let i = 0; i < n; i++) {
				g.unwrapDeviceKeys(wrapped, wrappingKey).free();
			}
		},
	};
});

const password = new TextEncoder().encode("1234");
const sid = random(16);
const ci = random(8);
const adA = random(48);
const adB = random(48);
bench("cpaceInitiator", (g) => ({
	run: (n) => {
		for (let i = 0; i < n; i++) g.cpaceInitiator(password, sid, ci, adA).free();
	},
}));
bench("cpaceResponder", (g) => {
	const initiator = g.cpaceInitiator(password, sid, ci, adA);
	const message = initiator.message();
	initiator.free();
	return {
		run: (n) => {
			for (let i = 0; i < n; i++) {
				g.cpaceResponder(password, sid, ci, adB, message).free();
			}
		},
	};
});
bench(
	"cpace initiator.receive",
	(g) => {
		let pairs: { a: Glue; message: Uint8Array; tag: Uint8Array }[] = [];
		return {
			prepare: (n) => {
				for (const p of pairs) p.a.free();
				pairs = [];
				for (let i = 0; i < n; i++) {
					const a = g.cpaceInitiator(password, sid, ci, adA);
					const b = g.cpaceResponder(password, sid, ci, adB, a.message());
					pairs.push({ a, message: b.message(), tag: b.confirmationTag() });
					b.free();
				}
			},
			run: (n) => {
				for (let i = 0; i < n; i++) {
					const p = pairs[i];
					p?.a.receive(p.message, p.tag);
				}
			},
		};
	},
	200,
);
bench(
	"cpace responder.verify",
	(g) => {
		let pairs: { b: Glue; tag: Uint8Array }[] = [];
		return {
			prepare: (n) => {
				for (const p of pairs) p.b.free();
				pairs = [];
				for (let i = 0; i < n; i++) {
					const a = g.cpaceInitiator(password, sid, ci, adA);
					const b = g.cpaceResponder(password, sid, ci, adB, a.message());
					const tag = a
						.receive(b.message(), b.confirmationTag())
						.subarray(0, 64);
					a.free();
					pairs.push({ b, tag });
				}
			},
			run: (n) => {
				for (let i = 0; i < n; i++) {
					const p = pairs[i];
					if (p?.b.verify(p.tag) === undefined) throw new Error("verify");
				}
			},
		};
	},
	200,
);

if (json) console.log(JSON.stringify(results));
