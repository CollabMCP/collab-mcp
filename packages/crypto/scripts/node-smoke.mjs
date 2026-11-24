// Node smoke test for @collab-mcp/crypto: loads the package through its
// exports map under plain Node (type stripping, no Bun APIs), which instantiates
// the embedded WebAssembly module, and runs seal/open, wrap/unwrap, sign/verify
// and a CPace run, then rebuilds spec/test-vectors/crypto.json with the
// test-only module and compares it with the committed file.
// Run from the repository root: node packages/crypto/scripts/node-smoke.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
	CryptoError,
	connectSecretToPassword,
	cpaceInitiator,
	cpaceResponder,
	devicePublicKeys,
	generateDeviceKeys,
	open,
	seal,
	sign,
	unwrapDeviceKeys,
	verify,
	wrapDeviceKeys,
} from "@collab-mcp/crypto";
import { buildCryptoVectors } from "../src/test-vectors.ts";

const enc = new TextEncoder();

const alice = generateDeviceKeys();
const bob = generateDeviceKeys();
const aPub = devicePublicKeys(alice);
const bPub = devicePublicKeys(bob);

// seal/open
const plaintext = enc.encode("node smoke");
const aad = enc.encode("aad");
const sealed = await seal(alice, bPub.encryption, plaintext, aad);
const opened = await open(
	bob,
	aPub.encryption,
	sealed.enc,
	sealed.ciphertext,
	aad,
);
assert.deepEqual(opened, plaintext);
await assert.rejects(
	open(bob, aPub.encryption, sealed.enc, sealed.ciphertext, enc.encode("x")),
	(e) => e instanceof CryptoError && e.code === "open_failed",
);

// wrap/unwrap
const wrappingKey = crypto.getRandomValues(new Uint8Array(32));
const unwrapped = unwrapDeviceKeys(
	wrapDeviceKeys(alice, wrappingKey),
	wrappingKey,
);
assert.deepEqual(devicePublicKeys(unwrapped), aPub);

// sign/verify
const message = enc.encode("signed");
const signature = sign(unwrapped, message);
assert.equal(verify(aPub.signing, message, signature), true);
assert.equal(verify(bPub.signing, message, signature), false);

// CPace
const params = {
	password: connectSecretToPassword("8741"),
	sid: crypto.getRandomValues(new Uint8Array(32)),
	ci: enc.encode("bob#25"),
	ad: enc.encode("alice"),
};
const initiator = cpaceInitiator(params);
const responder = cpaceResponder(
	{ ...params, ad: enc.encode("bob") },
	initiator.message,
);
const received = initiator.receive(
	responder.message,
	responder.confirmationTag,
);
assert.equal(received.ok, true);
assert.deepEqual(received.peerAd, enc.encode("bob"));
assert.deepEqual(responder.verify(received.confirmationTag), {
	ok: true,
	peerAd: enc.encode("alice"),
});

// deterministic vectors
const expected = JSON.parse(
	await readFile(
		new URL("../../../spec/test-vectors/crypto.json", import.meta.url),
		"utf8",
	),
);
assert.deepEqual(await buildCryptoVectors(), expected);

console.log(`node ${process.version}: crypto smoke OK`);
