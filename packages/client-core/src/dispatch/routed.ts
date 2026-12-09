import type { Db } from "../store/db.ts";
import {
	acknowledgeItem,
	applyPlacement,
	claimItem,
	createCore,
	type Emit,
	finishItem,
	isItemRef,
	pendingItems,
	pruneOld,
	reopenForOwner,
	requireItem,
	saveRegistration,
} from "./core.ts";
import type {
	DispatcherOptions,
	MoveOptions,
	MoveResult,
	RoutedDispatcher,
} from "./dispatcher.ts";
import { allFocusTexts, createFocusOps, markExposedRow } from "./focus.ts";
import { PAUSED_RULE, readDevicePause, writeDevicePause } from "./pause.ts";
import {
	addHistory,
	allInstances,
	allPins,
	deleteInstance,
	deletePin,
	getInstance,
	getItemRow,
	getPin,
	type ItemRow,
	instanceByHarnessPid,
	instanceByHarnessSession,
	itemsWhere,
	markGone,
	nameKey,
	nameTaken,
	pinsTo,
	publicItem,
	readHistory,
	rebindHarnessSessionRow,
	renameInstanceRow,
	reviveInstance,
	setInstancePausedAt,
	threadItems,
	touchActivity,
	touchHeartbeat,
	upsertPin,
} from "./repo.ts";
import { canTake, type Decision, decide, resolveRuleOrder } from "./rules.ts";
import {
	type EffectiveSettings,
	effectiveSettings,
	GONE_GRACE_MS,
	heartbeatIntervalMs,
} from "./settings.ts";
import {
	DispatchError,
	type DispatchEventReason,
	type InstanceProfile,
	type ItemRef,
	type MoveTarget,
	type ThreadPin,
} from "./types.ts";
import {
	validateHarnessSessionId,
	validateInstanceId,
	validateItem,
	validateName,
	validateNote,
	validateRegistration,
	validateThreadRef,
	validateThreadRefs,
} from "./validate.ts";
import {
	defaultHintedFileExists,
	hintPaths,
	MAX_FILE_CHECKS_PER_ITEM,
	normalizeFolder,
} from "./workspace.ts";

const MOVABLE = "('unassigned', 'assigned', 'acknowledged')";
/** Hinted-file results are reused this long (they only steer ranking). */
const FILE_CACHE_TTL_MS = 60 * 1000;
const MAX_CACHED_ITEMS = 1000;
/** Item ids are unique per sender only; device ids never contain '/'. */
const cacheKey = (ref: ItemRef) => `${ref.senderDeviceId}/${ref.itemId}`;
/** Cheap SQL prefilter for items that carry hinted file paths. */
const HAS_FILE_HINTS = "hints LIKE '%\"filePaths\"%'";

interface FileEntry {
	at: number;
	checks: number;
	/** Folder -> first hinted path found there (null: none). Absent: not checked. */
	byFolder: Map<string, string | null>;
}

export function createRoutedDispatcher(
	options: DispatcherOptions,
): RoutedDispatcher {
	const db = options.store.db;
	const now = options.now ?? Date.now;
	const hintedFileExists = options.hintedFileExists ?? defaultHintedFileExists;
	const core = createCore({
		db,
		now,
		mode: "routed",
		defaultMode: options.defaultMode,
		onUnassigned: options.onUnassigned,
		onListenerError: options.onListenerError,
	});
	const settings = (tx: Db) => effectiveSettings(tx, options.settingsDefaults);

	// ---- liveness that survives a suspended machine
	//
	// Wall-clock staleness alone would end every session after a laptop
	// sleep. Each process therefore tracks when it was last seen awake. A gap
	// of more than two heartbeat intervals between two of its own calls is a
	// clock jump: the process refreshes its own instances and expires nobody
	// in that call. An instance only counts as silent for the time this
	// process has been continuously awake (`awakeSince`).

	/** Instances registered by this process (always refreshed first). */
	const own = new Set<string>();
	let lastSeen: number | null = null;
	let awakeSince = 0;

	/** Records that this process is awake at `t`; true after a clock jump. */
	function observe(t: number, cfg: EffectiveSettings): boolean {
		const jumped =
			lastSeen === null ||
			t < lastSeen ||
			t - lastSeen > 2 * heartbeatIntervalMs(cfg.staleAfterMs);
		if (jumped) awakeSince = t;
		lastSeen = t;
		return jumped;
	}

	/** How long something has been silent while this process was awake. */
	const silentFor = (since: number, t: number) =>
		t - Math.max(since, awakeSince);

	const isLive = (i: InstanceProfile, t: number, cfg: EffectiveSettings) =>
		i.goneAt === null &&
		(own.has(i.instanceId) ||
			silentFor(i.lastHeartbeatAt, t) <= cfg.staleAfterMs);

	const pinMatches = (pin: ThreadPin, inst: InstanceProfile) =>
		pin.targetKind === "instance"
			? pin.target === inst.instanceId
			: inst.workspace.folders.includes(pin.target);

	// ---- hinted files: checked before the write lock is taken

	const fileCache = new Map<string, FileEntry>();

	function knownFolders(extra: readonly string[] = []): string[] {
		const out = new Set(extra);
		for (const inst of allInstances(db)) {
			if (inst.goneAt !== null) continue;
			for (const f of inst.workspace.folders) out.add(f);
		}
		return [...out];
	}

	/**
	 * Checks the hinted files of `items` in `folders` outside any
	 * transaction, at most `MAX_FILE_CHECKS_PER_ITEM` checks per item. The
	 * rules then only look the results up; a folder that was not checked
	 * counts as no match.
	 */
	function prefetchFiles(
		items: readonly Pick<ItemRow, "senderDeviceId" | "itemId" | "hints">[],
		folders: readonly string[],
	): void {
		const t = now();
		for (const item of items) {
			const paths = hintPaths(item.hints.filePaths);
			if (paths.length === 0) continue;
			const key = cacheKey(item);
			let entry = fileCache.get(key);
			if (!entry || t < entry.at || t - entry.at > FILE_CACHE_TTL_MS) {
				entry = { at: t, checks: 0, byFolder: new Map() };
			}
			fileCache.delete(key);
			fileCache.set(key, entry);
			for (const folder of folders) {
				if (entry.checks >= MAX_FILE_CHECKS_PER_ITEM) break;
				if (entry.byFolder.has(folder)) continue;
				let found: string | null = null;
				let complete = true;
				for (const p of paths) {
					if (entry.checks >= MAX_FILE_CHECKS_PER_ITEM) {
						complete = false;
						break;
					}
					entry.checks++;
					let exists = false;
					try {
						exists = hintedFileExists(folder, p);
					} catch {
						exists = false;
					}
					if (exists) {
						found = p;
						break;
					}
				}
				if (found !== null || complete) entry.byFolder.set(folder, found);
			}
		}
		while (fileCache.size > MAX_CACHED_ITEMS) {
			const oldest = fileCache.keys().next().value;
			if (oldest === undefined) break;
			fileCache.delete(oldest);
		}
	}

	const hintedFileFor = (ref: ItemRef) => (folder: string) =>
		fileCache.get(cacheKey(ref))?.byFolder.get(folder) ?? null;

	// ---- decisions

	function decideFor(
		tx: Db,
		item: ItemRow,
		t: number,
		cfg: EffectiveSettings,
		exclude: ReadonlySet<string> = new Set(),
	): Decision {
		if (readDevicePause(tx) !== null) {
			return {
				instanceId: null,
				rule: PAUSED_RULE,
				explanation: "collab is paused on this device; it waits until resumed",
				trace: [],
			};
		}
		const all = allInstances(tx);
		// A paused instance is running but takes nothing: for the rules it is
		// like one that is not responding (a thread pinned to it waits).
		const running = all.filter((i) => isLive(i, t, cfg) && i.pausedAt === null);
		const paused = all.filter((i) => !running.includes(i));
		const candidates = running.filter((i) => !exclude.has(i.instanceId));
		const focusTexts = allFocusTexts(tx);
		return decide(
			candidates,
			{
				item,
				pin: getPin(tx, item),
				history: readHistory(tx, item),
				running,
				paused,
				hintedFile: hintedFileFor(item),
				focus: (id) => focusTexts.get(id) ?? null,
				now: t,
			},
			resolveRuleOrder(cfg.ruleOrder),
		);
	}

	function place(
		tx: Db,
		emit: Emit,
		item: ItemRow,
		reason: DispatchEventReason,
		t: number,
		cfg: EffectiveSettings,
		exclude?: ReadonlySet<string>,
	): boolean {
		const d = decideFor(tx, item, t, cfg, exclude);
		return applyPlacement(tx, emit, item, d, reason, t);
	}

	/** Moves an item away from an instance that ended or stopped responding. */
	function moveAway(
		tx: Db,
		emit: Emit,
		item: ItemRow,
		from: InstanceProfile,
		why: string,
		t: number,
		cfg: EffectiveSettings,
	): void {
		const d = decideFor(tx, item, t, cfg, new Set([from.instanceId]));
		applyPlacement(
			tx,
			emit,
			item,
			{ ...d, explanation: `${from.displayName} ${why}; ${d.explanation}` },
			"instance_gone",
			t,
		);
	}

	/**
	 * Removes an instance for good: expires its instance pins, then moves its
	 * unclaimed items.
	 */
	function removeInstance(
		tx: Db,
		emit: Emit,
		inst: InstanceProfile,
		t: number,
		cfg: EffectiveSettings,
	): void {
		deleteInstance(tx, inst.instanceId);
		for (const pin of pinsTo(tx, "instance", inst.instanceId)) {
			deletePin(tx, pin);
			emitPinExpired(emit, pin, t);
		}
		const items = itemsWhere(
			tx,
			"assigned_instance = ? AND state IN ('assigned', 'acknowledged')",
			inst.instanceId,
		);
		for (const item of items) moveAway(tx, emit, item, inst, "ended", t, cfg);
	}

	/**
	 * An instance stopped responding: it is not a candidate any more, and its
	 * items nobody engaged with move on. Its name, instance pins and
	 * acknowledged items stay until `GONE_GRACE_MS` passes; registering again
	 * restores it.
	 */
	function pauseInstance(
		tx: Db,
		emit: Emit,
		inst: InstanceProfile,
		t: number,
		cfg: EffectiveSettings,
	): void {
		markGone(tx, inst.instanceId, t);
		const items = itemsWhere(
			tx,
			"assigned_instance = ? AND state = 'assigned'",
			inst.instanceId,
		);
		for (const item of items) {
			const pin = getPin(tx, item);
			// Threads the user pinned to this instance wait for it.
			if (
				pin &&
				pin.targetKind === "instance" &&
				pin.target === inst.instanceId
			)
				continue;
			moveAway(tx, emit, item, inst, "stopped responding", t, cfg);
		}
	}

	function emitPinExpired(emit: Emit, pin: ThreadPin, t: number): void {
		emit({
			at: t,
			type: "pin_expired",
			itemId: null,
			senderDeviceId: pin.senderDeviceId,
			threadId: pin.threadId,
			instanceId: pin.target,
			previousInstanceId: null,
			rule: "manual_pin",
			explanation: `thread was pinned to ${pin.targetLabel}, which ended; it follows the normal rules again`,
			reason: "instance_gone",
			note: pin.note,
		});
	}

	function expire(tx: Db, emit: Emit, t: number, cfg: EffectiveSettings): void {
		for (const inst of allInstances(tx)) {
			if (own.has(inst.instanceId)) continue;
			if (inst.goneAt === null) {
				if (silentFor(inst.lastHeartbeatAt, t) > cfg.staleAfterMs) {
					pauseInstance(tx, emit, inst, t, cfg);
				}
			} else if (silentFor(inst.goneAt, t) > GONE_GRACE_MS) {
				removeInstance(tx, emit, inst, t, cfg);
			}
		}
	}

	/**
	 * Start of every write: settings and clock; this process's own instances
	 * (and `selfId`) are refreshed first; others expire unless the clock just
	 * jumped.
	 */
	function begin(tx: Db, emit: Emit, selfId?: string) {
		const cfg = settings(tx);
		const t = now();
		const jumped = observe(t, cfg);
		for (const id of own) reviveInstance(tx, id, t);
		if (selfId !== undefined) reviveInstance(tx, selfId, t);
		if (!jumped) expire(tx, emit, t, cfg);
		return { cfg, t };
	}

	/**
	 * True when a decision follows the pin: it picked an instance the pin
	 * points at, or holds the item for a pinned folder with no session. A
	 * decision that ignored the pin (target cannot take this item) leaves the
	 * item where it is.
	 */
	function honorsPin(tx: Db, d: Decision, pin: ThreadPin): boolean {
		if (d.instanceId === null) return d.rule === "manual_pin";
		const inst = getInstance(tx, d.instanceId);
		return inst !== undefined && pinMatches(pin, inst);
	}

	function requireInstance(tx: Db, instanceId: string): InstanceProfile {
		const inst =
			typeof instanceId === "string" ? getInstance(tx, instanceId) : undefined;
		if (!inst) throw new DispatchError("unknown_instance");
		return inst;
	}

	function retryUnassigned(
		tx: Db,
		emit: Emit,
		t: number,
		cfg: EffectiveSettings,
		reason: DispatchEventReason,
	): void {
		for (const item of itemsWhere(tx, "state = 'unassigned'")) {
			place(tx, emit, item, reason, t, cfg);
		}
	}

	function resolveTarget(
		tx: Db,
		target: MoveTarget,
	): Pick<ThreadPin, "targetKind" | "target" | "targetLabel"> {
		if (!target || typeof target !== "object") {
			throw new DispatchError("invalid_target");
		}
		if ("folder" in target) {
			const folder =
				typeof target.folder === "string"
					? normalizeFolder(target.folder)
					: null;
			if (!folder) {
				throw new DispatchError("invalid_target", "folder must be absolute");
			}
			return { targetKind: "folder", target: folder, targetLabel: folder };
		}
		if ("instanceId" in target) {
			const inst =
				typeof target.instanceId === "string"
					? getInstance(tx, target.instanceId)
					: undefined;
			if (!inst) throw new DispatchError("unknown_target");
			return {
				targetKind: "instance",
				target: inst.instanceId,
				targetLabel: inst.displayName,
			};
		}
		if ("friendlyName" in target && typeof target.friendlyName === "string") {
			const key = nameKey(target.friendlyName.trim());
			const inst = allInstances(tx).find((i) => nameKey(i.displayName) === key);
			if (!inst) throw new DispatchError("unknown_target");
			return {
				targetKind: "instance",
				target: inst.instanceId,
				targetLabel: inst.displayName,
			};
		}
		throw new DispatchError("invalid_target");
	}

	const withFileHints = (where: string, ...params: (string | number)[]) =>
		itemsWhere(db, `(${where}) AND ${HAS_FILE_HINTS}`, ...params);

	const dispatcher: RoutedDispatcher = {
		mode: "routed",

		register(registration) {
			const reg = validateRegistration(registration);
			prefetchFiles(
				withFileHints("state = 'unassigned'"),
				knownFolders(reg.workspace.folders),
			);
			const inst = core.write((tx, emit) => {
				const { cfg, t } = begin(tx, emit, reg.instanceId);
				const inst = saveRegistration(tx, reg, t);
				retryUnassigned(tx, emit, t, cfg, "registered");
				// Threads pinned to one of this instance's folders come here now,
				// unless a running instance already satisfies the pin.
				for (const folder of inst.workspace.folders) {
					for (const pin of pinsTo(tx, "folder", folder)) {
						const items = threadItems(tx, pin, "('assigned', 'acknowledged')");
						for (const item of items) {
							if (item.assignedInstanceId === inst.instanceId) continue;
							const current = item.assignedInstanceId
								? getInstance(tx, item.assignedInstanceId)
								: undefined;
							if (
								current &&
								isLive(current, t, cfg) &&
								pinMatches(pin, current)
							)
								continue;
							const d = decideFor(tx, item, t, cfg);
							if (d.instanceId === null || !honorsPin(tx, d, pin)) continue;
							applyPlacement(tx, emit, item, d, "pinned", t, {
								note: pin.note,
							});
						}
					}
				}
				return inst;
			});
			own.add(inst.instanceId);
			return inst;
		},

		unregister(instanceId) {
			own.delete(instanceId);
			if (typeof instanceId === "string") {
				prefetchFiles(
					withFileHints(
						"assigned_instance = ? AND state IN ('assigned', 'acknowledged')",
						instanceId,
					),
					knownFolders(),
				);
			}
			core.write((tx, emit) => {
				const { cfg, t } = begin(tx, emit);
				const inst =
					typeof instanceId === "string"
						? getInstance(tx, instanceId)
						: undefined;
				if (inst) removeInstance(tx, emit, inst, t, cfg);
			});
		},

		heartbeat(instanceId) {
			const t = now();
			observe(t, settings(db));
			core.checkMode(db);
			return touchHeartbeat(db, instanceId, t);
		},

		reportActivity(instanceId) {
			const t = now();
			observe(t, settings(db));
			core.checkMode(db);
			return touchActivity(db, instanceId, t);
		},

		receive(incoming, policy) {
			const valid = validateItem(incoming, policy);
			if (!getItemRow(db, valid)) {
				prefetchFiles([valid], knownFolders());
			}
			return core.write((tx, emit) => {
				const existing = getItemRow(tx, valid);
				if (existing) return { item: publicItem(existing), duplicate: true };
				const { cfg, t } = begin(tx, emit);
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
				const d = decideFor(tx, item, t, cfg);
				applyPlacement(tx, emit, item, d, "arrival", t, { isNew: true });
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
				const { t } = begin(tx, emit);
				const inst = requireInstance(tx, instanceId);
				return claimItem(tx, emit, ref, inst, t);
			});
		},

		releaseClaim(ref) {
			const row = isItemRef(ref) ? getItemRow(db, ref) : undefined;
			if (row) prefetchFiles([row], knownFolders());
			return core.write((tx, emit) => {
				const { cfg, t } = begin(tx, emit);
				const item = requireItem(tx, ref);
				if (item.state !== "claimed") return publicItem(item);
				const owner = item.assignedInstanceId
					? getInstance(tx, item.assignedInstanceId)
					: undefined;
				if (owner && isLive(owner, t, cfg)) {
					reopenForOwner(tx, emit, item, owner, t);
				} else {
					item.state = "assigned";
					item.assignedInstanceId = null;
					place(tx, emit, item, "claim_released", t, cfg);
				}
				return publicItem(item);
			});
		},

		markDone(ref) {
			return core.write((tx) => finishItem(tx, ref, now()));
		},

		listInstances() {
			const t = now();
			const cfg = settings(db);
			observe(t, cfg);
			return allInstances(db).filter((i) => isLive(i, t, cfg));
		},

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
			if (paused) {
				prefetchFiles(
					withFileHints(
						"assigned_instance = ? AND state = 'assigned'",
						instanceId,
					),
					knownFolders(),
				);
			} else {
				prefetchFiles(withFileHints("state = 'unassigned'"), knownFolders());
			}
			return core.write((tx, emit) => {
				const { cfg, t } = begin(tx, emit);
				const inst = requireInstance(tx, instanceId);
				if (paused === (inst.pausedAt !== null)) return inst;
				setInstancePausedAt(tx, instanceId, paused ? t : null);
				if (paused) {
					// Items nobody engaged with yet go elsewhere (or wait); what
					// the session already took stays with it.
					const items = itemsWhere(
						tx,
						"assigned_instance = ? AND state = 'assigned'",
						instanceId,
					);
					for (const item of items) {
						const d = decideFor(tx, item, t, cfg, new Set([instanceId]));
						applyPlacement(
							tx,
							emit,
							item,
							{
								...d,
								explanation: `${inst.displayName} is paused; ${d.explanation}`,
							},
							"paused",
							t,
						);
					}
				} else {
					retryUnassigned(tx, emit, t, cfg, "resumed");
				}
				return requireInstance(tx, instanceId);
			});
		},

		setDevicePaused(paused) {
			if (typeof paused !== "boolean") {
				throw new DispatchError("invalid_settings", "paused");
			}
			if (!paused) {
				prefetchFiles(withFileHints("state = 'unassigned'"), knownFolders());
			}
			return core.write((tx, emit) => {
				const { cfg, t } = begin(tx, emit);
				const current = readDevicePause(tx);
				if (paused) {
					if (current !== null) return current;
					writeDevicePause(tx, t);
					return t;
				}
				if (current === null) return null;
				writeDevicePause(tx, null);
				retryUnassigned(tx, emit, t, cfg, "resumed");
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

		takeItem(instanceId, ref) {
			return core.write((tx, emit) => {
				const { t } = begin(tx, emit);
				const inst = requireInstance(tx, instanceId);
				const item = requireItem(tx, ref);
				if (item.state === "claimed") throw new DispatchError("item_claimed");
				if (item.state === "done") throw new DispatchError("item_done");
				if (!canTake(item, inst)) {
					throw new DispatchError("instance_cannot_prompt");
				}
				applyPlacement(
					tx,
					emit,
					item,
					{
						instanceId: inst.instanceId,
						rule: "take_it_here",
						explanation: `taken by ${inst.displayName} on request`,
					},
					"taken",
					t,
					{ state: "acknowledged", history: "taken" },
				);
				if (item.state !== "acknowledged") {
					// Already assigned here: taking it counts as engaging with it.
					acknowledgeItem(tx, item, inst.instanceId, t);
				}
				// Its content goes to this session (spec/topics.md).
				markExposedRow(tx, inst.instanceId, t);
				return publicItem(requireItem(tx, item));
			});
		},

		moveThreads(threads, target, moveOptions: MoveOptions = {}): MoveResult {
			const refs = validateThreadRefs(threads);
			const note = validateNote(moveOptions.note);
			if (moveOptions.byInstanceId !== undefined) {
				validateInstanceId(moveOptions.byInstanceId);
			}
			return core.write((tx, emit) => {
				const { cfg, t } = begin(tx, emit);
				const resolved = resolveTarget(tx, target);
				const pins: ThreadPin[] = [];
				const movedItemIds: string[] = [];
				for (const ref of refs) {
					const pin: ThreadPin = {
						...ref,
						...resolved,
						note,
						createdAt: t,
						createdBy: moveOptions.byInstanceId ?? null,
					};
					upsertPin(tx, pin);
					pins.push(pin);
					for (const item of threadItems(tx, ref, MOVABLE)) {
						const d = decideFor(tx, item, t, cfg);
						if (!honorsPin(tx, d, pin)) continue;
						if (applyPlacement(tx, emit, item, d, "moved", t, { note })) {
							movedItemIds.push(item.itemId);
						}
					}
				}
				return { pins, movedItemIds };
			});
		},

		unpinThreads(threads) {
			const refs = validateThreadRefs(threads);
			return core.write((tx) => {
				let n = 0;
				for (const ref of refs) if (deletePin(tx, ref)) n++;
				return n;
			});
		},

		listPins: () => allPins(db),
		getPin: (thread) => getPin(db, validateThreadRef(thread)),

		renameInstance(instanceId, name) {
			const valid = validateName(name);
			return core.write((tx) => {
				requireInstance(tx, instanceId);
				if (nameTaken(tx, valid, instanceId)) {
					throw new DispatchError("name_taken");
				}
				renameInstanceRow(tx, instanceId, valid);
				return requireInstance(tx, instanceId);
			});
		},

		threadHistory: (thread) => readHistory(db, validateThreadRef(thread)),

		recordThreadActivity(thread, instanceId, itemId) {
			const ref = validateThreadRef(thread);
			validateInstanceId(instanceId);
			if (itemId !== undefined && typeof itemId !== "string") {
				throw new DispatchError("unknown_item");
			}
			core.write((tx) => {
				addHistory(tx, ref, itemId ?? null, instanceId, "handled", now());
			});
		},

		explain(ref) {
			const item = requireItem(db, ref);
			if (item.state === "claimed" || item.state === "done") {
				return {
					instanceId: item.assignedInstanceId,
					rule: item.assignedByRule ?? item.state,
					explanation: item.explanation ?? item.state,
					trace: [],
				};
			}
			prefetchFiles([item], knownFolders());
			const t = now();
			const cfg = settings(db);
			observe(t, cfg);
			return decideFor(db, item, t, cfg, new Set(item.ignoredBy));
		},

		subscribe: (listener) => core.subscribe(listener),
		poll: () => core.poll(),

		tick() {
			{
				const t = now();
				const cfg = settings(db);
				const quiet = allInstances(db)
					.filter(
						(i) =>
							i.goneAt !== null ||
							t - i.lastHeartbeatAt > heartbeatIntervalMs(cfg.staleAfterMs),
					)
					.map((i) => i.instanceId);
				const items = withFileHints(
					`state = 'unassigned' OR (state = 'assigned' AND assigned_at <= ?) OR (state IN ('assigned', 'acknowledged') AND assigned_instance IN (SELECT value FROM json_each(?)))`,
					t - cfg.ignoreTimeoutMs,
					JSON.stringify(quiet),
				);
				prefetchFiles(items, knownFolders());
			}
			return core.writeEvents((tx, emit) => {
				const { cfg, t } = begin(tx, emit);
				// Instance pins whose instance vanished without a clean removal.
				for (const pin of allPins(tx)) {
					if (pin.targetKind === "instance" && !getInstance(tx, pin.target)) {
						deletePin(tx, pin);
						emitPinExpired(emit, pin, t);
					}
				}
				// Items left untouched past the ignore timeout (counted while this
				// process was awake) move to the next best.
				const ignored = itemsWhere(
					tx,
					"state = 'assigned' AND assigned_at <= ?",
					t - cfg.ignoreTimeoutMs,
				);
				for (const item of ignored) {
					if (silentFor(item.assignedAt ?? t, t) < cfg.ignoreTimeoutMs)
						continue;
					const current = item.assignedInstanceId
						? getInstance(tx, item.assignedInstanceId)
						: undefined;
					if (!current || !isLive(current, t, cfg)) continue;
					const pin = getPin(tx, item);
					if (pin && pinMatches(pin, current)) continue;
					const exclude = new Set([current.instanceId, ...item.ignoredBy]);
					const d = decideFor(tx, item, t, cfg, exclude);
					if (d.instanceId === null) continue;
					item.ignoredBy = [...item.ignoredBy, current.instanceId];
					applyPlacement(
						tx,
						emit,
						item,
						{
							...d,
							explanation: `${current.displayName} did not pick it up in time; ${d.explanation}`,
						},
						"ignored",
						t,
					);
				}
				retryUnassigned(tx, emit, t, cfg, "retry");
				pruneOld(tx, t);
			});
		},
	};
	return dispatcher;
}
