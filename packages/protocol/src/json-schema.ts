// JSON Schema (draft 2020-12) export of the public protocol schemas. The files
// in spec/schemas are generated from this by scripts/export-json-schema.ts, and
// json-schema.test.ts fails when they are stale.
import { z } from "zod";
import { DeliveryClass, MessageDeliveryState, ResultAck } from "./delivery.ts";
import { EnvelopeHeader } from "./envelope.ts";
import { ErrorCode, ProtocolError } from "./errors.ts";
import {
	GroupDevicesResponse,
	GroupInfoResponse,
	GroupPayload,
} from "./group-frames.ts";
import { TaskHints } from "./hints.ts";
import {
	AccountId,
	DeviceId,
	InstanceId,
	ItemId,
	TaskId,
	ThreadId,
} from "./ids.ts";
import {
	ItemData,
	ItemPayload,
	PersonId,
	TaskDeadlines,
	TaskRequestHeaderFields,
} from "./payloads.ts";
import { TaskEvent, TaskState, TaskStatus } from "./tasks.ts";
import {
	ContactList,
	DeviceInfo,
	DeviceRegistrationRequest,
} from "./transport.ts";
import { SupportedProtocolVersions, VersionHello } from "./version.ts";

/** `$id` of an exported schema is this prefix followed by the file base name. */
export const JSON_SCHEMA_ID_PREFIX = "urn:collab-mcp:schema:v1:";

export const PUBLIC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
	"account-id": AccountId,
	"contact-list": ContactList,
	"delivery-class": DeliveryClass,
	"device-id": DeviceId,
	"device-info": DeviceInfo,
	"device-registration-request": DeviceRegistrationRequest,
	"envelope-header": EnvelopeHeader,
	"error-code": ErrorCode,
	"group-devices-response": GroupDevicesResponse,
	"group-info-response": GroupInfoResponse,
	"group-payload": GroupPayload,
	"instance-id": InstanceId,
	"item-data": ItemData,
	"item-id": ItemId,
	"item-payload": ItemPayload,
	"message-delivery-state": MessageDeliveryState,
	"person-id": PersonId,
	"protocol-error": ProtocolError,
	"result-ack": ResultAck,
	"supported-protocol-versions": SupportedProtocolVersions,
	"task-deadlines": TaskDeadlines,
	"task-event": TaskEvent,
	"task-hints": TaskHints,
	"task-id": TaskId,
	"task-request-header-fields": TaskRequestHeaderFields,
	"task-state": TaskState,
	"task-status": TaskStatus,
	"thread-id": ThreadId,
	"version-hello": VersionHello,
};

/** File name (`<name>.json`) to file content, for every public schema. */
export function buildJsonSchemaFiles(): Record<string, string> {
	const files: Record<string, string> = {};
	for (const [name, schema] of Object.entries(PUBLIC_SCHEMAS)) {
		const { $schema, ...rest } = z.toJSONSchema(schema, {
			target: "draft-2020-12",
			io: "input",
		});
		const json = {
			$schema,
			$id: `${JSON_SCHEMA_ID_PREFIX}${name}`,
			title: name,
			...rest,
		};
		files[`${name}.json`] = `${JSON.stringify(json, null, "\t")}\n`;
	}
	return files;
}
