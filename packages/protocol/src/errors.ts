import { z } from "zod";
import { longText } from "./text.ts";

export const MAX_ERROR_MESSAGE_BYTES = 1024;

/** Protocol-level error codes shared by server and clients. */
export const ERROR_CODES = [
	"unsupported_version",
	"unauthorized",
	"forbidden",
	"not_found",
	"invalid",
	"invalid_transition",
	"conflict",
	"recipient_offline",
	"rate_limited",
	"quota_exceeded",
	"payload_too_large",
	"lease_lost",
	"expired",
	"internal",
] as const;
export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ProtocolError = z.strictObject({
	code: ErrorCode,
	message: longText(0, MAX_ERROR_MESSAGE_BYTES).optional(),
});
export type ProtocolError = z.infer<typeof ProtocolError>;
