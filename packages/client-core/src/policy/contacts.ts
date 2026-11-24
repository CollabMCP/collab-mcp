// How the policy engine learns who a device is. The engine never takes the
// own-device flag or a display name from its caller: it looks both up by
// device id in a ContactDirectory backed by local, user-confirmed data.
//
// @security The own-device label decides whether the own_devices group rule
// (possibly looser than the default) applies. It must come only from the
// user's local confirmation, never from the server's same-account hint or from
// anything a message carries. The real directory arrives with the contacts
// work package (WP3.3); until then `emptyContactDirectory` fails closed.

import { DEVICE_ID_PATTERN, type DeviceId } from "@collab-mcp/protocol";
import { PolicyError } from "./errors.ts";

/** What this device knows locally about a contact device. */
export interface ContactRecord {
	/** Name the user gave this contact locally (or the confirmed own-device label). */
	readonly localName: string;
	/**
	 * True only if the user confirmed locally that this is one of their own
	 * devices. A server hint alone must never set this.
	 */
	readonly ownDevice: boolean;
}

export interface ContactDirectory {
	/**
	 * The local record for a device id, or undefined for an unknown device.
	 * Must return a plain object with own properties (inherited values are
	 * ignored). May throw; the policy call then throws too.
	 */
	lookup(deviceId: DeviceId): ContactRecord | undefined;
}

/**
 * Directory with no contacts: every device is a stranger (ownDevice false)
 * and dialogs show the device id instead of a name. Fails closed.
 */
export const emptyContactDirectory: ContactDirectory = Object.freeze({
	lookup: () => undefined,
});

/** A contact as resolved from the directory (internal). */
export interface ResolvedContact {
	deviceId: DeviceId;
	/** Raw local name, unsanitized; "" when unknown. */
	localName: string;
	ownDevice: boolean;
}

export function isDeviceId(value: unknown): value is DeviceId {
	return typeof value === "string" && DEVICE_ID_PATTERN.test(value);
}

export function assertDeviceId(value: unknown): DeviceId {
	if (!isDeviceId(value)) {
		throw new PolicyError("invalid_input", "invalid device id");
	}
	return value;
}

/** Looks a device up and normalizes the record (fails closed on odd values). */
export function resolveContact(
	contacts: ContactDirectory,
	deviceId: unknown,
): ResolvedContact {
	const id = assertDeviceId(deviceId);
	if (
		contacts === null ||
		typeof contacts !== "object" ||
		typeof contacts.lookup !== "function"
	) {
		throw new PolicyError("invalid_input", "invalid contact directory");
	}
	const record: unknown = contacts.lookup(id);
	if (record === null || typeof record !== "object") {
		return { deviceId: id, localName: "", ownDevice: false };
	}
	const r = record as Record<string, unknown>;
	return {
		deviceId: id,
		localName:
			Object.hasOwn(r, "localName") && typeof r.localName === "string"
				? r.localName
				: "",
		ownDevice: Object.hasOwn(r, "ownDevice") && r.ownDevice === true,
	};
}
