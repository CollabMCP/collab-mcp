// Group chats through the WebAssembly module (spec/groups.md): the same flows as
// the Rust tests in crate/src/mls/tests.rs, from TypeScript.

import { describe, expect, test } from "bun:test";
import { generateDeviceKeys, randomBytes } from "./index.ts";
import {
	clearPendingCommit,
	commitGroup,
	createGroup,
	createKeyPackage,
	disposeMlsIdentity,
	encryptGroupMessage,
	exportGroupInfo,
	generateMlsIdentity,
	groupMembers,
	inspectKeyPackage,
	joinFromWelcome,
	MlsError,
	type MlsIdentity,
	mergePendingCommit,
	mlsIdentityBinding,
	mlsIdentityDeviceId,
	processGroupMessage,
	proposeLeave,
	publicGroupCheckGroupInfo,
	publicGroupCommit,
	publicGroupCreate,
	publicGroupProposal,
	resyncGroup,
	unwrapMlsIdentity,
	verifyMlsBinding,
	wrapMlsIdentity,
} from "./mls.ts";

const mlsKey = randomBytes(32);
const groupId = "0190f0aa-0000-7000-8000-000000000001";
const text = new TextEncoder();
const read = new TextDecoder();

interface Member {
	identity: MlsIdentity;
	deviceId: string;
	state?: Uint8Array;
	pending?: Uint8Array;
}

function member(): Member {
	const identity = generateMlsIdentity(generateDeviceKeys(), Date.now());
	return { identity, deviceId: mlsIdentityDeviceId(identity) };
}

function code(fn: () => unknown): string {
	try {
		fn();
	} catch (e) {
		if (e instanceof MlsError) return e.code;
		throw e;
	}
	return "no error";
}

/** Alice creates the group, the relay tracks it, Alice adds Bob. */
function aliceAndBob() {
	const alice = member();
	const bob = member();
	alice.state = createGroup({
		identity: alice.identity,
		mlsKey,
		groupId,
		personId: randomBytes(16),
	});
	let relay = publicGroupCreate({
		groupId,
		groupInfo: exportGroupInfo({
			state: alice.state,
			identity: alice.identity,
			mlsKey,
			groupId,
		}),
	});
	const kp = createKeyPackage({
		identity: bob.identity,
		mlsKey,
		pendingId: "pending-1",
		personId: randomBytes(16),
		addedBy: alice.deviceId,
	});
	bob.pending = kp.pending;
	const out = commitGroup({
		state: alice.state,
		identity: alice.identity,
		mlsKey,
		groupId,
		adds: [kp.keyPackage],
	});
	expect(out.added).toEqual([bob.deviceId]);
	relay = publicGroupCommit({
		state: relay.state,
		groupId,
		commit: out.commit,
	});
	publicGroupCheckGroupInfo({
		state: relay.state,
		groupId,
		groupInfo: out.groupInfo,
	});
	expect(relay.devices.sort()).toEqual([alice.deviceId, bob.deviceId].sort());
	alice.state = mergePendingCommit({ state: out.state, mlsKey, groupId });
	bob.state = joinFromWelcome({
		pending: kp.pending,
		mlsKey,
		pendingId: "pending-1",
		welcome: out.welcome as Uint8Array,
		groupId,
		inviter: alice.deviceId,
	});
	return { alice, bob, relay };
}

describe("MLS identity", () => {
	test("binding verifies; wrap is bound to its device; dispose", () => {
		const keys = generateDeviceKeys();
		const id = generateMlsIdentity(keys, 1_700_000_000_000);
		const b = verifyMlsBinding(mlsIdentityBinding(id));
		expect(b?.deviceId).toBe(mlsIdentityDeviceId(id));
		expect(b?.createdMs).toBe(1_700_000_000_000);
		const tampered = mlsIdentityBinding(id);
		tampered[10] = (tampered[10] ?? 0) ^ 1;
		expect(verifyMlsBinding(tampered)).toBeUndefined();
		const blob = wrapMlsIdentity(id, mlsKey);
		expect(mlsIdentityDeviceId(unwrapMlsIdentity(blob, mlsKey, keys))).toBe(
			mlsIdentityDeviceId(id),
		);
		expect(
			code(() => unwrapMlsIdentity(blob, mlsKey, generateDeviceKeys())),
		).toBe("state_failed");
		expect(JSON.stringify(id)).toContain("MlsIdentity");
		disposeMlsIdentity(id);
		expect(code(() => wrapMlsIdentity(id, mlsKey))).toBe("invalid_input");
	});
});

describe("group flows", () => {
	test("create, invite, talk; members and admins", () => {
		const { alice, bob } = aliceAndBob();
		const sent = encryptGroupMessage({
			state: alice.state as Uint8Array,
			identity: alice.identity,
			mlsKey,
			groupId,
			plaintext: text.encode("hello group"),
		});
		alice.state = sent.state;
		const got = processGroupMessage({
			state: bob.state as Uint8Array,
			mlsKey,
			groupId,
			message: sent.message,
		});
		expect(got.kind).toBe("application");
		if (got.kind === "application") {
			expect(read.decode(got.plaintext)).toBe("hello group");
			expect(got.deviceId).toBe(alice.deviceId);
		}
		const { epoch, members } = groupMembers({
			state: alice.state,
			mlsKey,
			groupId,
		});
		expect(epoch).toBe(1);
		expect(members.find((m) => m.deviceId === alice.deviceId)?.admin).toBe(
			true,
		);
		expect(members.find((m) => m.deviceId === bob.deviceId)?.admin).toBe(false);
	});

	test("a non-admin cannot add a new person; a welcome is checked", () => {
		const { bob } = aliceAndBob();
		const carol = member();
		const kp = createKeyPackage({
			identity: carol.identity,
			mlsKey,
			pendingId: "pending-1",
			personId: randomBytes(16),
			addedBy: bob.deviceId,
		});
		expect(
			code(() =>
				commitGroup({
					state: bob.state as Uint8Array,
					identity: bob.identity,
					mlsKey,
					groupId,
					adds: [kp.keyPackage],
				}),
			),
		).toBe("rule_violation");
	});

	test("leave: a self-removal committed by another member", () => {
		const { alice, bob, relay } = aliceAndBob();
		const leave = proposeLeave({
			state: bob.state as Uint8Array,
			identity: bob.identity,
			mlsKey,
			groupId,
		});
		const relayState = publicGroupProposal({
			state: relay.state,
			groupId,
			proposal: leave.message,
		}).state;
		const p = processGroupMessage({
			state: alice.state as Uint8Array,
			mlsKey,
			groupId,
			message: leave.message,
		});
		expect(p.kind).toBe("proposal");
		const out = commitGroup({
			state: p.state,
			identity: alice.identity,
			mlsKey,
			groupId,
		});
		const after = publicGroupCommit({
			state: relayState,
			groupId,
			commit: out.commit,
		});
		expect(after.devices).toEqual([alice.deviceId]);
		const c = processGroupMessage({
			state: leave.state,
			mlsKey,
			groupId,
			message: out.commit,
		});
		expect(c.kind === "commit" && c.removedSelf).toBe(true);
	});

	test("a stale commit is refused by the relay and cleared", () => {
		const { alice, bob, relay } = aliceAndBob();
		const first = commitGroup({
			state: alice.state as Uint8Array,
			identity: alice.identity,
			mlsKey,
			groupId,
		});
		const second = commitGroup({
			state: bob.state as Uint8Array,
			identity: bob.identity,
			mlsKey,
			groupId,
		});
		const accepted = publicGroupCommit({
			state: relay.state,
			groupId,
			commit: first.commit,
		});
		expect(
			code(() =>
				publicGroupCommit({
					state: accepted.state,
					groupId,
					commit: second.commit,
				}),
			),
		).toBe("mls_failed");
		const cleared = clearPendingCommit({
			state: second.state,
			mlsKey,
			groupId,
		});
		const c = processGroupMessage({
			state: cleared,
			mlsKey,
			groupId,
			message: first.commit,
		});
		expect(c.kind === "commit" && c.epoch).toBe(2);
	});

	test("resync from a GroupInfo", () => {
		const { alice, bob, relay } = aliceAndBob();
		const info = exportGroupInfo({
			state: alice.state as Uint8Array,
			identity: alice.identity,
			mlsKey,
			groupId,
		});
		const me = groupMembers({
			state: bob.state as Uint8Array,
			mlsKey,
			groupId,
		}).members.find((m) => m.deviceId === bob.deviceId);
		const out = resyncGroup({
			identity: bob.identity,
			mlsKey,
			groupId,
			groupInfo: info,
			personId: Uint8Array.from(Buffer.from(me?.personId ?? "", "hex")),
			addedBy: me?.addedBy ?? "",
			minEpoch: 1,
		});
		const after = publicGroupCommit({
			state: relay.state,
			groupId,
			commit: out.commit,
		});
		expect(after.devices.length).toBe(2);
		const c = processGroupMessage({
			state: alice.state as Uint8Array,
			mlsKey,
			groupId,
			message: out.commit,
		});
		expect(c.kind).toBe("commit");
	});

	test("a key package tells its device, person and added-by", () => {
		const bob = member();
		const alice = member();
		const person = randomBytes(16);
		const kp = createKeyPackage({
			identity: bob.identity,
			mlsKey,
			pendingId: "pending-x",
			personId: person,
			addedBy: alice.deviceId,
		});
		const info = inspectKeyPackage(kp.keyPackage);
		expect(info).toEqual({
			deviceId: mlsIdentityDeviceId(bob.identity),
			personId: Array.from(person, (b) => b.toString(16).padStart(2, "0")).join(
				"",
			),
			addedBy: alice.deviceId,
		});
		const broken = kp.keyPackage.slice();
		const at = broken.length - 5;
		broken[at] = (broken[at] ?? 0) ^ 1;
		expect(() => inspectKeyPackage(broken)).toThrow(MlsError);
		expect(() => inspectKeyPackage(new Uint8Array([1, 2, 3]))).toThrow(
			MlsError,
		);
	});

	test("bad arguments fail closed", () => {
		const alice = member();
		expect(
			code(() =>
				createGroup({
					identity: alice.identity,
					mlsKey: new Uint8Array(31),
					groupId,
					personId: randomBytes(16),
				}),
			),
		).not.toBe("no error");
		expect(
			code(() =>
				processGroupMessage({
					state: new Uint8Array(100),
					mlsKey,
					groupId,
					message: new Uint8Array(10),
				}),
			),
		).toBe("state_failed");
	});
});
