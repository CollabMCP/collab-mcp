/** Writes spec/test-vectors/envelopes.json (fully deterministic). */
import { writeFileSync } from "node:fs";
import { buildEnvelopeVectors } from "../src/envelope-vectors.ts";

const path = new URL(
	"../../../spec/test-vectors/envelopes.json",
	import.meta.url,
);
const vectors = await buildEnvelopeVectors();
writeFileSync(path, `${JSON.stringify(vectors, null, "\t")}\n`);
console.log(`wrote ${path.pathname}`);
