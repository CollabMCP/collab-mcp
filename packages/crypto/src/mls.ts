// Group chats with MLS (RFC 9420), spec/groups.md. Implemented in Rust
// (crate/src/mls) on OpenMLS with this module's own primitives.
//
// Every group operation is stateless for the caller: it takes the encrypted
// state, returns the new one, and the caller stores it in one transaction with a
// version check (one writer per group per device). States, the identity and
// pending joins leave the module only encrypted under the caller's 32-byte MLS
// key (derived from the keychain root secret with its own label; never the
// device-key wrapping key).

import { callMls, MlsError } from "./errors.ts";
import type { MlsIdentityHandle } from "./generated/prod/collab_crypto.js";
import { type DeviceKeys, deviceKeysHandle } from "./keys.ts";
import { raw } from "./wasm.ts";

export { MlsError, type MlsErrorCode } from "./errors.ts";

/** Length of the caller's MLS key. */
export const MLS_KEY_LENGTH = 32;
/** Length of a person id. */
export const PERSON_ID_LENGTH = 16;

const CONSTRUCT = Symbol("MlsIdentity.construct");
let readHandle: (identity: MlsIdentity) => MlsIdentityHandle;
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * Opaque handle to a device's MLS signature key and its binding. The private
 * key lives only in WebAssembly memory; the only way out is `wrapMlsIdentity`
 * (encrypted).
 */
class MlsIdentity {
	#handle: MlsIdentityHandle | undefined;
	readonly #deviceId: string;
	readonly #binding: Uint8Array;

	static {
		readHandle = (identity) => {
			const handle = identity.#handle;
			if (handle === undefined) {
				throw new MlsError("invalid_input", "MlsIdentity was disposed");
			}
			return handle;
		};
	}

	constructor(token: symbol, handle: MlsIdentityHandle) {
		if (token !== CONSTRUCT) {
			throw new TypeError("MlsIdentity cannot be constructed directly");
		}
		this.#handle = handle;
		this.#deviceId = handle.deviceId();
		this.#binding = handle.binding();
		Object.freeze(this);
	}

	static deviceId(identity: MlsIdentity): string {
		return identity.#deviceId;
	}

	static binding(identity: MlsIdentity): Uint8Array {
		return identity.#binding.slice();
	}

	static dispose(identity: MlsIdentity): void {
		const handle = identity.#handle;
		if (handle === undefined) return;
		identity.#handle = undefined;
		handle.free();
	}

	static isMlsIdentity(value: unknown): value is MlsIdentity {
		return typeof value === "object" && value !== null && #handle in value;
	}

	toJSON(): { type: "MlsIdentity"; deviceId: string } {
		return { type: "MlsIdentity", deviceId: this.#deviceId };
	}

	toString(): string {
		return `[MlsIdentity ${this.#deviceId}]`;
	}

	[INSPECT](): string {
		return this.toString();
	}
}

export type { MlsIdentity };

/** Like assertBytes, with the group API's error type. */
function assertBytes(
	value: unknown,
	name: string,
	length?: number,
): asserts value is Uint8Array {
	if (!(value instanceof Uint8Array)) {
		throw new MlsError("invalid_input", `${name} must be a Uint8Array`);
	}
	if (length !== undefined && value.length !== length) {
		throw new MlsError("invalid_input", `${name} must be ${length} bytes`);
	}
}

function handleOf(identity: MlsIdentity): MlsIdentityHandle {
	if (!MlsIdentity.isMlsIdentity(identity)) {
		throw new MlsError("invalid_input", "expected an MlsIdentity");
	}
	return readHandle(identity);
}

function key(mlsKey: Uint8Array): Uint8Array {
	assertBytes(mlsKey, "mlsKey", MLS_KEY_LENGTH);
	return mlsKey;
}

function bytes(value: Uint8Array, name: string): Uint8Array {
	assertBytes(value, name);
	return value;
}

function personId(value: Uint8Array): Uint8Array {
	assertBytes(value, "personId", PERSON_ID_LENGTH);
	return value;
}

const encoder = new TextEncoder();

const UUID_V7 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A group id (a UUIDv7) as the MLS group id bytes (ASCII). */
function groupIdBytes(groupId: string): Uint8Array {
	if (typeof groupId !== "string" || !UUID_V7.test(groupId)) {
		throw new MlsError("invalid_input", "groupId must be a UUIDv7");
	}
	return encoder.encode(groupId);
}

/** A pending-join id chosen by the caller (ASCII letters, digits, `-`, `_`). */
function pendingIdBytes(pendingId: string): Uint8Array {
	if (
		typeof pendingId !== "string" ||
		!/^[A-Za-z0-9_-]{1,64}$/.test(pendingId)
	) {
		throw new MlsError(
			"invalid_input",
			"pendingId must be 1 to 64 id characters",
		);
	}
	return encoder.encode(pendingId);
}

function leafIndices(list: readonly number[]): Uint32Array {
	for (const i of list) {
		if (!Number.isInteger(i) || i < 0 || i > 0xffff_ffff) {
			throw new MlsError("invalid_input", "removes must be leaf indices");
		}
	}
	return Uint32Array.from(list);
}

/** `(len (4) || bytes)*` for lists of byte strings. */
function lengthPrefixed(list: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (const item of list) {
		assertBytes(item, "keyPackage");
		total += 4 + item.length;
	}
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);
	let at = 0;
	for (const item of list) {
		view.setUint32(at, item.length);
		out.set(item, at + 4);
		at += 4 + item.length;
	}
	return out;
}

/** A new MLS identity of the device, bound to it at `createdMs`. */
export function generateMlsIdentity(
	keys: DeviceKeys,
	createdMs: number,
): MlsIdentity {
	const handle = deviceKeysHandle(keys);
	return new MlsIdentity(
		CONSTRUCT,
		callMls(() => raw.mlsIdentityGenerate(handle, createdMs)),
	);
}

/** The device id of an identity. */
export function mlsIdentityDeviceId(identity: MlsIdentity): string {
	handleOf(identity);
	return MlsIdentity.deviceId(identity);
}

/** The signed binding of an identity (its MLS credential). */
export function mlsIdentityBinding(identity: MlsIdentity): Uint8Array {
	handleOf(identity);
	return MlsIdentity.binding(identity);
}

/**
 * The MLS key (crypto.md 5a): HKDF-SHA256 of the 32-byte keychain root secret with
 * the label `collab-mcp/v1/group-state`. The caller wipes it when done.
 */
export function deriveMlsKey(root: Uint8Array): Uint8Array {
	return callMls(() => raw.mlsKeyFromRoot(bytes(root, "root")));
}

/** What a key package says about its leaf (signature and binding checked). */
export interface KeyPackageInfo {
	deviceId: string;
	/** Person id, lowercase hex. */
	personId: string;
	addedBy: string;
}

/**
 * Checks a key package and returns its device, person and added-by device, so
 * the adding device can compare them with what it expects before committing.
 */
export function inspectKeyPackage(keyPackage: Uint8Array): KeyPackageInfo {
	const [deviceId, personId, addedBy] = callMls(() =>
		raw.mlsInspectKeyPackage(bytes(keyPackage, "keyPackage")),
	) as string[];
	if (!deviceId || !personId || !addedBy) {
		throw new MlsError("mls_failed", "unexpected key package info");
	}
	return { deviceId, personId, addedBy };
}

/** Encrypts the identity under the MLS key. */
export function wrapMlsIdentity(
	identity: MlsIdentity,
	mlsKey: Uint8Array,
): Uint8Array {
	return callMls(() => raw.mlsIdentityWrap(handleOf(identity), key(mlsKey)));
}

/** Decrypts an identity of `keys` (fails for another device's identity). */
export function unwrapMlsIdentity(
	blob: Uint8Array,
	mlsKey: Uint8Array,
	keys: DeviceKeys,
): MlsIdentity {
	const handle = deviceKeysHandle(keys);
	return new MlsIdentity(
		CONSTRUCT,
		callMls(() =>
			raw.mlsIdentityUnwrap(bytes(blob, "blob"), key(mlsKey), handle),
		),
	);
}

/** Zeroizes and frees the identity's private key now. Idempotent. */
export function disposeMlsIdentity(identity: MlsIdentity): void {
	if (!MlsIdentity.isMlsIdentity(identity)) {
		throw new MlsError("invalid_input", "expected an MlsIdentity");
	}
	MlsIdentity.dispose(identity);
}

/** The verified content of an MLS binding. */
export interface MlsBinding {
	deviceId: string;
	signingPublicKey: Uint8Array;
	encryptionPublicKey: Uint8Array;
	mlsSignaturePublicKey: Uint8Array;
	createdMs: number;
}

/** Verifies a signed binding; undefined when it is not valid. */
export function verifyMlsBinding(signed: Uint8Array): MlsBinding | undefined {
	assertBytes(signed, "binding");
	const b = raw.mlsVerifyBinding(signed);
	if (b === undefined) return undefined;
	const out: MlsBinding = {
		deviceId: b.deviceId,
		signingPublicKey: b.signingPublicKey,
		encryptionPublicKey: b.encryptionPublicKey,
		mlsSignaturePublicKey: b.mlsSignaturePublicKey,
		createdMs: b.createdMs,
	};
	b.free();
	return out;
}

/** Creates a group with the caller as its only member and admin; returns its state. */
export function createGroup(args: {
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	groupId: string;
	personId: Uint8Array;
}): Uint8Array {
	return callMls(() =>
		raw.mlsCreateGroup(
			handleOf(args.identity),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
			personId(args.personId),
		),
	);
}

/** A key package for one join and the state holding its private keys. */
export interface KeyPackageResult {
	keyPackage: Uint8Array;
	pending: Uint8Array;
}

/** A fresh key package for one join, as `personId`, added by `addedBy`. */
export function createKeyPackage(args: {
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	pendingId: string;
	personId: Uint8Array;
	addedBy: string;
}): KeyPackageResult {
	const r = callMls(() =>
		raw.mlsCreateKeyPackage(
			handleOf(args.identity),
			key(args.mlsKey),
			pendingIdBytes(args.pendingId),
			personId(args.personId),
			args.addedBy,
		),
	);
	try {
		return { keyPackage: r.keyPackage, pending: r.pending };
	} finally {
		r.free();
	}
}

/** The output of a commit or a resync. */
export interface CommitResult {
	state: Uint8Array;
	commit: Uint8Array;
	welcome: Uint8Array | undefined;
	groupInfo: Uint8Array;
	/** Device ids added by the commit. */
	added: string[];
}

function commitResult(r: {
	state: Uint8Array;
	commit: Uint8Array;
	welcome: Uint8Array | undefined;
	groupInfo: Uint8Array;
	added: string[];
	free(): void;
}): CommitResult {
	try {
		return {
			state: r.state,
			commit: r.commit,
			welcome: r.welcome,
			groupInfo: r.groupInfo,
			added: r.added,
		};
	} finally {
		r.free();
	}
}

/**
 * Builds a commit (adds, removes, admins; with pending self-removals) and
 * checks it against the membership rules. It stays pending: merge it with
 * `mergePendingCommit` after the relay accepted it, else `clearPendingCommit`.
 */
export function commitGroup(args: {
	state: Uint8Array;
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	groupId: string;
	adds?: readonly Uint8Array[];
	removes?: readonly number[];
	admins?: readonly string[];
	revoked?: readonly string[];
}): CommitResult {
	return commitResult(
		callMls(() =>
			raw.mlsCommit(
				bytes(args.state, "state"),
				handleOf(args.identity),
				key(args.mlsKey),
				groupIdBytes(args.groupId),
				lengthPrefixed(args.adds ?? []),
				leafIndices(args.removes ?? []),
				args.admins === undefined ? undefined : [...args.admins],
				[...(args.revoked ?? [])],
			),
		),
	);
}

/** Merges the pending commit (the relay accepted it). */
export function mergePendingCommit(args: {
	state: Uint8Array;
	mlsKey: Uint8Array;
	groupId: string;
}): Uint8Array {
	return callMls(() =>
		raw.mlsMergePending(
			bytes(args.state, "state"),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
		),
	);
}

/** Drops the pending commit (the relay refused it). */
export function clearPendingCommit(args: {
	state: Uint8Array;
	mlsKey: Uint8Array;
	groupId: string;
}): Uint8Array {
	return callMls(() =>
		raw.mlsClearPending(
			bytes(args.state, "state"),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
		),
	);
}

/**
 * Joins from a Welcome, only for the group the user consented to and only when
 * it was sent by the inviting device. Returns the group's state.
 */
export function joinFromWelcome(args: {
	pending: Uint8Array;
	mlsKey: Uint8Array;
	pendingId: string;
	welcome: Uint8Array;
	groupId: string;
	inviter: string;
}): Uint8Array {
	return callMls(() =>
		raw.mlsJoinFromWelcome(
			bytes(args.pending, "pending"),
			key(args.mlsKey),
			pendingIdBytes(args.pendingId),
			bytes(args.welcome, "welcome"),
			groupIdBytes(args.groupId),
			args.inviter,
		),
	);
}

/** A new state with a message to send. */
export interface StateMessage {
	state: Uint8Array;
	message: Uint8Array;
}

/** Encrypts an application message for the group. */
export function encryptGroupMessage(args: {
	state: Uint8Array;
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	groupId: string;
	plaintext: Uint8Array;
}): StateMessage {
	const r = callMls(() =>
		raw.mlsEncrypt(
			bytes(args.state, "state"),
			handleOf(args.identity),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
			bytes(args.plaintext, "plaintext"),
		),
	);
	try {
		return { state: r.state, message: r.message };
	} finally {
		r.free();
	}
}

/** Proposes to leave (another member commits it). */
export function proposeLeave(args: {
	state: Uint8Array;
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	groupId: string;
}): StateMessage {
	const r = callMls(() =>
		raw.mlsSelfRemove(
			bytes(args.state, "state"),
			handleOf(args.identity),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
		),
	);
	try {
		return { state: r.state, message: r.message };
	} finally {
		r.free();
	}
}

/** What an incoming group message was. */
export type IncomingGroupMessage =
	| {
			kind: "application";
			state: Uint8Array;
			senderLeaf: number;
			deviceId: string;
			/** Undefined for a late message of a device no longer in the group. */
			personId: Uint8Array | undefined;
			plaintext: Uint8Array;
	  }
	| {
			kind: "commit";
			state: Uint8Array;
			epoch: number;
			removedSelf: boolean;
			/** The committing device (the resyncing device for a resync). */
			committer: string | undefined;
			added: string[];
			removed: string[];
			/** The admin devices after the commit, when it changed them. */
			admins: string[] | undefined;
	  }
	| { kind: "proposal"; state: Uint8Array };

/** Processes an incoming group message; commits are checked before merging. */
export function processGroupMessage(args: {
	state: Uint8Array;
	mlsKey: Uint8Array;
	groupId: string;
	message: Uint8Array;
	revoked?: readonly string[];
}): IncomingGroupMessage {
	const r = callMls(() =>
		raw.mlsProcess(
			bytes(args.state, "state"),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
			bytes(args.message, "message"),
			[...(args.revoked ?? [])],
		),
	);
	try {
		switch (r.kind) {
			case "application":
				return {
					kind: "application",
					state: r.state,
					senderLeaf: r.sender,
					deviceId: r.deviceId,
					personId: r.personId,
					plaintext: r.plaintext,
				};
			case "commit":
				return {
					kind: "commit",
					state: r.state,
					epoch: r.epoch,
					removedSelf: r.removedSelf,
					committer: r.committer,
					added: r.added,
					removed: r.removed,
					admins: r.admins,
				};
			case "proposal":
				return { kind: "proposal", state: r.state };
			default:
				throw new MlsError("mls_failed", "unknown message kind");
		}
	} finally {
		r.free();
	}
}

/** The GroupInfo of the current epoch (for the relay and for resyncs). */
export function exportGroupInfo(args: {
	state: Uint8Array;
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	groupId: string;
}): Uint8Array {
	return callMls(() =>
		raw.mlsGroupInfo(
			bytes(args.state, "state"),
			handleOf(args.identity),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
		),
	);
}

/**
 * Rejoins from a GroupInfo with an external commit replacing this device's own
 * leaf. `personId` and `addedBy` are the device's own person in the group (the
 * caller keeps them; the rules require them unchanged); a GroupInfo older than
 * `minEpoch` (the last epoch the device knew) is refused. The returned state
 * has the commit merged; if the relay refuses it, the device resyncs again.
 */
export function resyncGroup(args: {
	identity: MlsIdentity;
	mlsKey: Uint8Array;
	groupId: string;
	groupInfo: Uint8Array;
	personId: Uint8Array;
	addedBy: string;
	minEpoch: number;
}): CommitResult {
	return commitResult(
		callMls(() =>
			raw.mlsResync(
				handleOf(args.identity),
				key(args.mlsKey),
				groupIdBytes(args.groupId),
				bytes(args.groupInfo, "groupInfo"),
				personId(args.personId),
				args.addedBy,
				args.minEpoch,
			),
		),
	);
}

/** A member device of a group. */
export interface GroupMember {
	index: number;
	deviceId: string;
	/** Person id, lowercase hex. */
	personId: string;
	addedBy: string;
	admin: boolean;
}

/** The epoch and member devices of a group. */
export function groupMembers(args: {
	state: Uint8Array;
	mlsKey: Uint8Array;
	groupId: string;
}): { epoch: number; members: GroupMember[] } {
	const json = callMls(() =>
		raw.mlsMembers(
			bytes(args.state, "state"),
			key(args.mlsKey),
			groupIdBytes(args.groupId),
		),
	);
	return JSON.parse(json) as { epoch: number; members: GroupMember[] };
}

// ---- relay: the public group (no secrets) ----

/** The relay's state of a group and its roster. */
export interface PublicGroupResult {
	state: Uint8Array;
	epoch: number;
	devices: string[];
	/** The committing device (a commit). */
	sender: string | undefined;
	/** Devices added as own devices of their person (a commit). */
	ownAdds: string[];
}

function publicResult(r: {
	state: Uint8Array;
	epoch: number;
	devices: string[];
	sender: string | undefined;
	ownAdds: string[];
	free(): void;
}): PublicGroupResult {
	try {
		return {
			state: r.state,
			epoch: r.epoch,
			devices: r.devices,
			sender: r.sender,
			ownAdds: r.ownAdds,
		};
	} finally {
		r.free();
	}
}

/** Relay: starts tracking a group from its creator's GroupInfo. */
export function publicGroupCreate(args: {
	groupId: string;
	groupInfo: Uint8Array;
}): PublicGroupResult {
	return publicResult(
		callMls(() =>
			raw.mlsPublicCreate(
				groupIdBytes(args.groupId),
				bytes(args.groupInfo, "groupInfo"),
			),
		),
	);
}

/** Relay: checks a commit against the rules and applies it. */
export function publicGroupCommit(args: {
	state: Uint8Array;
	groupId: string;
	commit: Uint8Array;
	revoked?: readonly string[];
}): PublicGroupResult {
	return publicResult(
		callMls(() =>
			raw.mlsPublicCommit(
				bytes(args.state, "state"),
				groupIdBytes(args.groupId),
				bytes(args.commit, "commit"),
				[...(args.revoked ?? [])],
			),
		),
	);
}

/** Relay: stores a self-removal proposal; returns the new state and the proposing device. */
export function publicGroupProposal(args: {
	state: Uint8Array;
	groupId: string;
	proposal: Uint8Array;
}): { state: Uint8Array; sender: string } {
	const r = callMls(() =>
		raw.mlsPublicProposal(
			bytes(args.state, "state"),
			groupIdBytes(args.groupId),
			bytes(args.proposal, "proposal"),
		),
	);
	try {
		return { state: r.state, sender: r.sender };
	} finally {
		r.free();
	}
}

/** Relay: checks that a GroupInfo matches the group's current public state. */
export function publicGroupCheckGroupInfo(args: {
	state: Uint8Array;
	groupId: string;
	groupInfo: Uint8Array;
}): void {
	callMls(() =>
		raw.mlsPublicCheckGroupInfo(
			bytes(args.state, "state"),
			groupIdBytes(args.groupId),
			bytes(args.groupInfo, "groupInfo"),
		),
	);
}
