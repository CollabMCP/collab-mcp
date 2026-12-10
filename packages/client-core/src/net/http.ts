// HTTP calls to the relay server's /v1 API (spec/transport.md section 6).

import type { DeviceKeys } from "@collabmcp/crypto";
import {
	base64UrlDecode,
	buildDeviceRegistration,
	ContactList,
	DeviceInfo,
	ErrorCode,
	GroupDevicesResponse,
	GroupInfoResponse,
	SUPPORTED_PROTOCOL_VERSIONS,
	signDeviceRequest,
} from "@collabmcp/protocol";
import {
	DEFAULT_HTTP_TIMEOUT_MS,
	errorText,
	type FetchOptions,
	readLimited,
} from "../auth/discovery.ts";
import { NetError } from "./errors.ts";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** The server identity covered by device signatures: its base URL. */
const serverIdOf = (options: ServerClientOptions) =>
	options.serverUrl.replace(/\/+$/, "");

export interface ServerClientOptions extends FetchOptions {
	serverUrl: string;
	deviceId: string;
	keys: DeviceKeys;
	now?: () => number;
}

export interface ServerClient {
	/** POST /v1/devices (account-authenticated). 200 or 201 with the DeviceInfo. */
	registerDevice(
		token: string,
		input: { accountId: string; displayName: string },
	): Promise<{ created: boolean; device: DeviceInfo }>;
	/** GET /v1/contacts (device-authenticated). */
	listContacts(token: string): Promise<ContactList>;
	/** GET /v1/devices/self (device-authenticated). */
	self(token: string): Promise<DeviceInfo>;
	/**
	 * DELETE /v1/contacts/:deviceId (device-authenticated): removes the contact
	 * on the server in both directions. True when removed, false when the server
	 * does not know it as a contact (404, also after an earlier removal).
	 */
	removeContact(token: string, deviceId: string): Promise<boolean>;
	/** GET /v1/groups/:id/info (members only): the latest GroupInfo. */
	groupInfo(
		token: string,
		groupId: string,
	): Promise<{ epoch: number; groupInfo: Uint8Array }>;
	/** GET /v1/groups/:id/devices (members only): handles and revocation states. */
	groupDevices(token: string, groupId: string): Promise<GroupDevicesResponse>;
}

async function call(
	options: ServerClientOptions,
	method: string,
	path: string,
	token: string,
	init: { body?: unknown; signed: boolean },
): Promise<{ status: number; body: unknown }> {
	const doFetch = options.fetch ?? fetch;
	const headers: Record<string, string> = {
		authorization: `Bearer ${token}`,
		accept: "application/json",
	};
	if (init.signed) {
		Object.assign(
			headers,
			signDeviceRequest(options.keys, {
				serverId: serverIdOf(options),
				deviceId: options.deviceId,
				method,
				path: new URL(`${options.serverUrl}${path}`).pathname,
				timestampMs: (options.now ?? Date.now)(),
			}),
		);
	}
	if (init.body !== undefined) headers["content-type"] = "application/json";
	let res: Response;
	let text: string;
	try {
		res = await doFetch(`${options.serverUrl}${path}`, {
			method,
			headers,
			...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
		});
		text = await readLimited(res, MAX_RESPONSE_BYTES);
	} catch (error) {
		throw new NetError("unavailable", errorText(error));
	}
	let body: unknown;
	try {
		body = text.length > 0 ? JSON.parse(text) : undefined;
	} catch {
		body = undefined;
	}
	if (!res.ok) {
		const code = ErrorCode.safeParse(
			(body as { code?: unknown } | undefined)?.code,
		);
		throw new NetError(
			res.status >= 500 ? "unavailable" : "http_error",
			`status ${res.status}`,
			{
				status: res.status,
				...(code.success ? { protocolCode: code.data } : {}),
			},
		);
	}
	return { status: res.status, body };
}

export function createServerClient(options: ServerClientOptions): ServerClient {
	return {
		async registerDevice(token, input) {
			const body = buildDeviceRegistration(options.keys, {
				serverId: serverIdOf(options),
				accountId: input.accountId,
				displayName: input.displayName,
				supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
				timestamp: (options.now ?? Date.now)(),
			});
			const res = await call(options, "POST", "/v1/devices", token, {
				body,
				signed: false,
			});
			const device = DeviceInfo.safeParse(res.body);
			if (!device.success || device.data.deviceId !== options.deviceId) {
				throw new NetError("bad_response", "invalid registration response");
			}
			return { created: res.status === 201, device: device.data };
		},
		async listContacts(token) {
			const res = await call(options, "GET", "/v1/contacts", token, {
				signed: true,
			});
			const list = ContactList.safeParse(res.body);
			if (!list.success) {
				throw new NetError("bad_response", "invalid contact list");
			}
			return list.data;
		},
		async removeContact(token, deviceId) {
			try {
				await call(
					options,
					"DELETE",
					`/v1/contacts/${encodeURIComponent(deviceId)}`,
					token,
					{ signed: true },
				);
				return true;
			} catch (error) {
				if (error instanceof NetError && error.status === 404) return false;
				throw error;
			}
		},
		async groupInfo(token, groupId) {
			const res = await call(
				options,
				"GET",
				`/v1/groups/${encodeURIComponent(groupId)}/info`,
				token,
				{ signed: true },
			);
			const info = GroupInfoResponse.safeParse(res.body);
			const bytes = info.success
				? base64UrlDecode(info.data.groupInfo)
				: undefined;
			if (!info.success || info.data.groupId !== groupId || !bytes) {
				throw new NetError("bad_response", "invalid group info");
			}
			return { epoch: info.data.epoch, groupInfo: bytes };
		},
		async groupDevices(token, groupId) {
			const res = await call(
				options,
				"GET",
				`/v1/groups/${encodeURIComponent(groupId)}/devices`,
				token,
				{ signed: true },
			);
			const list = GroupDevicesResponse.safeParse(res.body);
			if (!list.success || list.data.groupId !== groupId) {
				throw new NetError("bad_response", "invalid group devices");
			}
			return list.data;
		},
		async self(token) {
			const res = await call(options, "GET", "/v1/devices/self", token, {
				signed: true,
			});
			const info = DeviceInfo.safeParse(res.body);
			if (!info.success || info.data.deviceId !== options.deviceId) {
				throw new NetError("bad_response", "invalid device info");
			}
			return info.data;
		},
	};
}
