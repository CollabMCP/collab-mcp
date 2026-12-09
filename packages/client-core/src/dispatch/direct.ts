import type { Db } from "../store/db.ts";
import {
	acknowledgeItem,
	applyPlacement,
	claimItem,
	createCore,
	finishItem,
	isItemRef,
	type Placement,
	pendingItems,
	pruneOld,
	reopenForOwner,
	requireItem,
	saveRegistration,
} from "./core.ts";
import type { DirectDispatcher, DispatcherOptions } from "./dispatcher.ts";
import { createFocusOps, inheritFocus } from "./focus.ts";
import { PAUSED_RULE, readDevicePause, writeDevicePause } from "./pause.ts";
import {
	allInstances,
	deleteInstance,
	getInstance,
	getItemRow,
	type ItemRow,
	instanceByHarnessPid,
	instanceByHarnessSession,
	itemsWhere,
	publicItem,
	rebindHarnessSessionRow,
	setInstancePausedAt,
	touchHeartbeat,
} from "./repo.ts";
import { canTake } from "./rules.ts";
import { effectiveSettings } from "./settings.ts";
import { DispatchError, type InstanceProfile } from "./types.ts";
import {
	validateHarnessSessionId,
	validateInstanceId,
	validateItem,
	validateRegistration,
} from "./validate.ts";

export const DIRECT_RULE = "direct";

/**
 * Direct mode: one consumer receives every item as it arrives. No scoring,
 * reassignment, pins or timeouts. A second consumer is rejected while the
 * first one has a fresh heartbeat; a stale one is replaced. The safety
 * filters still apply: a dialog item needs a consumer that can prompt, and a
 * task needs one that can prompt or accepts unattended tasks; otherwise the
 * item waits unassigned.
 */
export function createDirectDispatcher(
	options: DispatcherOptions,
): DirectDispatcher {
	const db = options.store.db;
	const now = options.now ?? Date.now;
	const core = createCore({
		db,
		now,
		mode: "direct",
		defaultMode: options.defaultMode,
		onUnassigned: options.onUnassigned,
		onListenerError: options.onListenerError,
	});

	const consumer = (tx: Db): InstanceProfile | undefined => allInstances(tx)[0];

	const placementFor = (
		tx: Db,
		item: ItemRow,
		inst: InstanceProfile | undefined,
	): Placement => {
		if (readDevicePause(tx) !== null) {
			return {
				instanceId: null,
				rule: PAUSED_RULE,
				explanation: "collab is paused on this device; it waits until resumed",
			};
		}
		if (inst && inst.pausedAt !== null) {
			return {
				instanceId: null,
				rule: PAUSED_RULE,
				explanation: `direct mode: the consumer (${inst.displayName}) is paused`,
			};
		}
		if (!inst) {
			return {
				instanceId: null,
				rule: DIRECT_RULE,
				explanation: "direct mode: no consumer is registered",
			};
		}
		if (!canTake(item, inst)) {
			return {
				instanceId: null,
				rule: DIRECT_RULE,
				explanation: item.needsDialog
					? "direct mode: needs a dialog with the user and the consumer cannot prompt"
					: "direct mode: a task needs an attended consumer and this one does not accept unattended tasks",
			};
		}
		return {
			instanceId: inst.instanceId,
			rule: DIRECT_RULE,
			explanation: `direct mode: delivered to the single consumer (${inst.displayName})`,
		};
	};

	return {
		mode: "direct",

		register(registration) {
			const reg = validateRegistration(registration);
			return core.write((tx, emit) => {
				const t = now();
				const { staleAfterMs } = effectiveSettings(
					tx,
					options.settingsDefaults,
				);
				// A newer process of a paused harness session stays paused (as in
				// routed mode, where saveRegistration carries it over).
				let inherited: number | null = null;
				for (const other of allInstances(tx)) {
					if (other.instanceId === reg.instanceId) continue;
					if (other.lastHeartbeatAt >= t - staleAfterMs) {
						throw new DispatchError(
							"consumer_already_registered",
							other.displayName,
						);
					}
					if (
						reg.harnessSessionId !== null &&
						other.harnessSessionId === reg.harnessSessionId
					) {
						inherited = other.pausedAt;
						inheritFocus(tx, other.instanceId, reg.instanceId);
					}
					deleteInstance(tx, other.instanceId);
				}
				let inst = saveRegistration(tx, reg, t);
				if (inherited !== null && inst.pausedAt === null) {
					setInstancePausedAt(tx, inst.instanceId, inherited);
					inst = getInstance(tx, inst.instanceId) ?? inst;
				}
				// Everything not finished or claimed belongs to the new consumer.
				const waiting = itemsWhere(
					tx,
					"state IN ('unassigned', 'assigned', 'acknowledged') AND (assigned_instance IS NULL OR assigned_instance != ?)",
					inst.instanceId,
				);
				for (const item of waiting) {
					applyPlacement(
						tx,
						emit,
						item,
						placementFor(tx, item, inst),
						"registered",
						t,
					);
				}
				return inst;
			});
		},

		unregister(instanceId) {
			core.write((tx) => deleteInstance(tx, instanceId));
		},

		heartbeat(instanceId) {
			core.checkMode(db);
			return touchHeartbeat(db, instanceId, now());
		},

		receive(incoming, policy) {
			const valid = validateItem(incoming, policy);
			return core.write((tx, emit) => {
				const existing = getItemRow(tx, valid);
				if (existing) return { item: publicItem(existing), duplicate: true };
				const t = now();
				const item: ItemRow = {
					...valid,
					createdAt: t,
					state: "unassigned",
					assignedInstanceId: null,
					assignedAt: null,
					assignedByRule: null,
					explanation: null,
					ignoredBy: [],
				};
				applyPlacement(
					tx,
					emit,
					item,
					placementFor(tx, item, consumer(tx)),
					"arrival",
					t,
					{ isNew: true },
				);
				return { item: publicItem(item), duplicate: false };
			});
		},

		getItem(ref) {
			const row = isItemRef(ref) ? getItemRow(db, ref) : undefined;
			return row ? publicItem(row) : undefined;
		},

		pendingFor: (instanceId, opts) => pendingItems(db, instanceId, opts),

		unassignedItems: () =>
			itemsWhere(db, "state = 'unassigned'").map(publicItem),

		acknowledge(ref, instanceId) {
			return core.write((tx) => acknowledgeItem(tx, ref, instanceId, now()));
		},

		markClaimed(ref, instanceId) {
			return core.write((tx, emit) => {
				const inst = getInstance(tx, instanceId);
				if (!inst) throw new DispatchError("unknown_instance");
				return claimItem(tx, emit, ref, inst, now());
			});
		},

		releaseClaim(ref) {
			return core.write((tx, emit) => {
				const item = requireItem(tx, ref);
				if (item.state !== "claimed") return publicItem(item);
				const t = now();
				const inst = consumer(tx);
				if (inst && inst.instanceId === item.assignedInstanceId) {
					reopenForOwner(tx, emit, item, inst, t);
				} else {
					item.state = "assigned";
					item.assignedInstanceId = null;
					applyPlacement(
						tx,
						emit,
						item,
						placementFor(tx, item, inst),
						"claim_released",
						t,
					);
				}
				return publicItem(item);
			});
		},

		markDone(ref) {
			return core.write((tx) => finishItem(tx, ref, now()));
		},

		listInstances: () => allInstances(db),

		findInstanceByHarnessSession: (id) =>
			typeof id === "string" ? instanceByHarnessSession(db, id) : undefined,
		findInstanceByHarnessPid: (pid) =>
			Number.isInteger(pid) && pid > 0
				? instanceByHarnessPid(db, pid)
				: undefined,

		rebindHarnessSession(instanceId, harnessSessionId) {
			validateInstanceId(instanceId);
			const sid = validateHarnessSessionId(harnessSessionId);
			return core.write((tx) =>
				rebindHarnessSessionRow(tx, instanceId, sid)
					? getInstance(tx, instanceId)
					: undefined,
			);
		},

		setInstancePaused(instanceId, paused) {
			validateInstanceId(instanceId);
			if (typeof paused !== "boolean") {
				throw new DispatchError("invalid_profile", "paused");
			}
			return core.write((tx, emit) => {
				const t = now();
				const inst = getInstance(tx, instanceId);
				if (!inst) throw new DispatchError("unknown_instance");
				if (paused === (inst.pausedAt !== null)) return inst;
				setInstancePausedAt(tx, instanceId, paused ? t : null);
				const updated = getInstance(tx, instanceId) ?? inst;
				// Paused: what it did not engage with yet waits; resumed: the
				// waiting items come back to it.
				const items = paused
					? itemsWhere(
							tx,
							"assigned_instance = ? AND state = 'assigned'",
							instanceId,
						)
					: itemsWhere(tx, "state = 'unassigned'");
				for (const item of items) {
					applyPlacement(
						tx,
						emit,
						item,
						placementFor(tx, item, updated),
						paused ? "paused" : "resumed",
						t,
					);
				}
				return updated;
			});
		},

		setDevicePaused(paused) {
			if (typeof paused !== "boolean") {
				throw new DispatchError("invalid_settings", "paused");
			}
			return core.write((tx, emit) => {
				const t = now();
				const current = readDevicePause(tx);
				if (paused) {
					if (current !== null) return current;
					writeDevicePause(tx, t);
					return t;
				}
				if (current === null) return null;
				writeDevicePause(tx, null);
				const inst = consumer(tx);
				for (const item of itemsWhere(tx, "state = 'unassigned'")) {
					applyPlacement(
						tx,
						emit,
						item,
						placementFor(tx, item, inst),
						"resumed",
						t,
					);
				}
				return null;
			});
		},

		devicePausedAt: () => readDevicePause(db),

		pauseOf(instanceId) {
			const inst =
				typeof instanceId === "string"
					? getInstance(db, instanceId)
					: undefined;
			return { device: readDevicePause(db), session: inst?.pausedAt ?? null };
		},

		...createFocusOps(core),

		subscribe: (listener) => core.subscribe(listener),
		poll: () => core.poll(),
		tick: () => core.writeEvents((tx) => pruneOld(tx, now())),
	};
}
