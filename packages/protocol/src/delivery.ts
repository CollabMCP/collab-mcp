import { z } from "zod";
import { TaskId } from "./ids.ts";

/**
 * durable: the server stores the encrypted item until the recipient comes online (with TTL).
 * live_only: requires an online recipient instance; rejected immediately otherwise.
 */
export const DeliveryClass = z.enum(["durable", "live_only"]);
export type DeliveryClass = z.infer<typeof DeliveryClass>;

/**
 * Delivery state of a one-way message: sent -> delivered -> read. The
 * recipient reports `delivered` and `read` with a `receipt` item.
 */
export const MESSAGE_DELIVERY_STATES = ["sent", "delivered", "read"] as const;
export const MessageDeliveryState = z.enum(MESSAGE_DELIVERY_STATES);
export type MessageDeliveryState = z.infer<typeof MessageDeliveryState>;

/** True if moving from `from` to `to` is a forward step (states never go back). */
export function isMessageStateAdvance(
	from: MessageDeliveryState,
	to: MessageDeliveryState,
): boolean {
	return (
		MESSAGE_DELIVERY_STATES.indexOf(to) > MESSAGE_DELIVERY_STATES.indexOf(from)
	);
}

/** Sender acknowledges receipt of a task result; the server then deletes the stored result. */
export const ResultAck = z.strictObject({
	taskId: TaskId,
});
export type ResultAck = z.infer<typeof ResultAck>;
