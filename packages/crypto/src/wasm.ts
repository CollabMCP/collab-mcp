// Loads the production WebAssembly module. Internal: not exported from index.ts.
//
// The module is embedded as base64 and instantiated synchronously at import,
// because most of the public API is synchronous. Nothing here touches the file
// system or the network, so the package works unchanged under Node, Bun and
// bundlers.
//
// Only the functions the wrapper needs are passed on: not the initialisation
// functions of the generated glue, which return the instance with its memory.
import { decodeBase64 } from "./base64.ts";
import {
	connectSecretToPassword,
	constantTimeEqual,
	cpaceInitiator,
	cpaceResponder,
	deviceIdFromSigningKey,
	generateDeviceKeys,
	initSync,
	mlsClearPending,
	mlsCommit,
	mlsCreateGroup,
	mlsCreateKeyPackage,
	mlsEncrypt,
	mlsGroupInfo,
	mlsIdentityGenerate,
	mlsIdentityUnwrap,
	mlsIdentityWrap,
	mlsInspectKeyPackage,
	mlsJoinFromWelcome,
	mlsKeyFromRoot,
	mlsMembers,
	mlsMergePending,
	mlsProcess,
	mlsPublicCheckGroupInfo,
	mlsPublicCommit,
	mlsPublicCreate,
	mlsPublicProposal,
	mlsResync,
	mlsSelfRemove,
	mlsVerifyBinding,
	open,
	randomBytes,
	seal,
	sign,
	unwrapDeviceKeys,
	verify,
	wrapDeviceKeys,
} from "./generated/prod/collab_crypto.js";
import { WASM_BASE64 } from "./generated/prod/wasm-base64.ts";

initSync({ module: decodeBase64(WASM_BASE64) });

export const raw = Object.freeze({
	connectSecretToPassword,
	constantTimeEqual,
	cpaceInitiator,
	cpaceResponder,
	deviceIdFromSigningKey,
	generateDeviceKeys,
	mlsClearPending,
	mlsCommit,
	mlsCreateGroup,
	mlsCreateKeyPackage,
	mlsEncrypt,
	mlsGroupInfo,
	mlsIdentityGenerate,
	mlsIdentityUnwrap,
	mlsIdentityWrap,
	mlsInspectKeyPackage,
	mlsJoinFromWelcome,
	mlsKeyFromRoot,
	mlsMembers,
	mlsMergePending,
	mlsProcess,
	mlsPublicCheckGroupInfo,
	mlsPublicCommit,
	mlsPublicCreate,
	mlsPublicProposal,
	mlsResync,
	mlsSelfRemove,
	mlsVerifyBinding,
	open,
	randomBytes,
	seal,
	sign,
	unwrapDeviceKeys,
	verify,
	wrapDeviceKeys,
});
