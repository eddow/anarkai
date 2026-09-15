import { goods as goodsCatalog, sensingRadius, vehicles as vehicleRules } from 'engine-rules'
import { inert, reactive, unreactive, unwrap } from 'mutts'
import type { Alveolus } from 'ssh/board/content/alveolus'
import { BasicDwelling } from 'ssh/board/content/basic-dwelling'
import type { Tile } from 'ssh/board/tile'
import { assert, profile } from 'ssh/dev/debug'
import { debugObjectId, debugRawObjectId } from 'ssh/dev/debug-object-id'
import { isWatched, watch } from 'ssh/dev/watch'
import { assertVehicleOperationConsistency } from 'ssh/freight/vehicle-invariants'
import { releaseVehicleFreightWorkOnPlanInterrupt } from 'ssh/freight/vehicle-run'
import {
	allocateVehicleServiceForJob,
	collectVehicleWorkPicks,
	isVehicleFreightJob,
} from 'ssh/freight/vehicle-work'
import type { Game } from 'ssh/game'
import { GameObject, withInteractive } from 'ssh/game/object'
import {
	asAlveolusProposedJob,
	asVehicleProposedJob,
	executableJob,
	type ProposedJob,
	proposedJobScore,
	proposedVehicleJobIdentityKey,
	type TailoredJobCandidate,
	type VehiclePlannerJob,
	type VehicleProposedJob,
} from 'ssh/jobs/offers'
import { gameIsaTypes } from 'ssh/npcs'
import aCharacterContext from 'ssh/npcs/context'
import { withScripted } from 'ssh/npcs/object'
import type { ScriptExecution } from 'ssh/npcs/scripts'
import type { ASingleStep } from 'ssh/npcs/steps'
import {
	activityUtilityConfig,
	applyActivityHysteresis,
	computeActivityScores,
	excludeWanderAfterWanderWhenEmployable,
	type NextActivityKind,
	type PlannerFindActionSnapshot,
} from 'ssh/population/findNextActivity'
import { releaseAllHomeReservations } from 'ssh/residential/housing-reservations'
import type { SaveIndexes, Serialized } from 'ssh/serialization'
import type { Storage } from 'ssh/storage'
import type { GoodType, Job, WorkPlan } from 'ssh/types/base'
import { type AxialCoord, axial, type Positioned } from 'ssh/utils'
import type { Clocked } from 'ssh/utils/clock'
import { publicRef, sameRef } from 'ssh/utils/identity'
import { type Position, toAxialCoord, xyDistance } from 'ssh/utils/position'
import {
	applyNeedRate,
	characterEvolutionRates,
	characterTriggerLevels,
	dwellingRecoveryRates,
	maxWalkTime,
	readCharacterEvolutionRate,
	residentialRecoveryRates,
} from '../../../assets/constants'
import { AssertionError, traceIdleDiagnosis, traces } from '../dev/debug.ts'

import { traceProjection } from '../dev/trace.ts'
import type { Vehicle } from './vehicle/entity'

function vehicleFreightApproachPathLength(job: Job): number {
	return isVehicleFreightJob(job) ? (job.approachPath?.length ?? 0) : 0
}

function withoutUndefinedProperties<T extends object>(value: T): T {
	for (const key of Object.keys(value) as Array<keyof T>) {
		if (value[key] === undefined) delete value[key]
	}
	return value
}

function vehicleFreightJobTracePayload(job: Job): Record<string, unknown> {
	switch (job.job) {
		case 'vehicleHop':
			return {
				job: job.job,
				lineId: debugObjectId(job.line),
				stopIndex: job.stopIndex,
				dockEnter: job.dockEnter,
				needsBeginService: job.needsBeginService,
				approachLen: job.approachPath?.length ?? 0,
				zoneBrowseAction: job.zoneBrowseAction,
				goodType: job.goodType,
				quantity: job.quantity,
				targetCoord: job.targetCoord,
				pathLen: job.path.length,
			}
		case 'zoneBrowse':
			return {
				job: job.job,
				lineId: debugObjectId(job.line),
				stopIndex: job.stopIndex,
				zoneBrowseAction: job.zoneBrowseAction,
				goodType: job.goodType,
				quantity: job.quantity,
				targetCoord: job.targetCoord,
				approachLen: job.approachPath?.length ?? 0,
				pathLen: job.path.length,
			}
		case 'vehicleOffload':
			return {
				job: job.job,
				maintenanceKind: job.maintenanceKind,
				goodType: job.maintenanceKind === 'loadFromBurden' ? job.looseGood.goodType : undefined,
				targetCoord: job.targetCoord,
				approachLen: job.approachPath?.length ?? 0,
				pathLen: job.path.length,
			}
		default:
			return { job: job.job }
	}
}

function roundDiagnosticValue(value: number): number {
	return Math.round(value * 1000) / 1000
}

function positionDebugCoord(position: Positioned | undefined) {
	if (!position) return undefined
	const coord = toAxialCoord(position)
	return coord ? { q: roundDiagnosticValue(coord.q), r: roundDiagnosticValue(coord.r) } : undefined
}

export interface RankedWorkCandidateSnapshot {
	jobKind: Job['job']
	targetLabel: string
	targetCoord: { q: number; r: number }
	urgency: number
	pathLength: number
	score: number
	selected: boolean
}

export interface RankedWorkPlannerSnapshot {
	ranked: ReadonlyArray<RankedWorkCandidateSnapshot>
}

interface RankedWorkCandidate {
	job: ProposedJob
	targetTile: Tile
	path: AxialCoord[]
	pathLength: number
	score: number
}

interface PlannedAction {
	rankedWorkCandidates: RankedWorkCandidate[]
	bestWorkMatch: { job: ProposedJob; targetTile: Tile; path: AxialCoord[] } | false
	ranked: Array<{ kind: NextActivityKind; utility: number }>
}

/**
 * Persisted data model of a character. Object reference {@link CharacterState.operates}
 * is a {@link SerializationRegistry} type, so {@link SerializedCharacter} derives its
 * serialization number automatically.
 *
 * Array order IS identity: `characters[i]` is the `i`-th character.
 */
export interface CharacterState {
	name: string
	position: Position
	stats: { hunger: number; fatigue: number; tiredness: number }
	personalInventory?: Partial<Record<GoodType, number>>
	assignedAlveolus?: { q: number; r: number }
	/** Operated vehicle — serializes to a vehicle index. */
	operates?: Vehicle
	driving: boolean
	scripts: unknown
	/** Dev flag: focus this character for entity-scoped tracing (see `ssh/dev/watch`). */
	watched?: boolean
}

/** Serialized character — derived from {@link CharacterState}; references become indexes. */
export type SerializedCharacter = Serialized<CharacterState>

@unreactive(
	'rankedWorkCandidatesCache',
	'committedWork',
	'workPlannerSnapshotCache',
	'lastWorkPlannerSnapshot',
	'lastPlannerSnapshot',
	'lastPickedActivityKind',
	'lastIdleReplanVirtualTime'
)
@reactive
export class Character extends withInteractive(withScripted(GameObject)) {
	readonly triggerLevels = characterTriggerLevels

	// Character needs levels (starting at 0, incrementing 1 per second)
	public hunger: number = 0
	public tiredness: number = 0
	public fatigue: number = 0
	public readonly personalInventory: Partial<Record<GoodType, number>> = reactive({})

	/** Stabilizes `findNextActivity` picks across replans. */
	lastPickedActivityKind: NextActivityKind | undefined

	/**
	 * Game-time (`clock.virtualTime`) of the last idle-worker re-plan requested by
	 * `wakeWanderingWorkersNear`. Transient — not serialized. Used with
	 * `idleReplanIntervalSeconds` to collapse the re-plan cascade in simulation-time, so game-speed
	 * does not change how often a worker reconsiders.
	 */
	lastIdleReplanVirtualTime = Number.NEGATIVE_INFINITY

	/**
	 * Last `findAction` resolution: post-hysteresis ranked utilities and whether the script came
	 * from that list (`ranked`) or from the emergency `wander()` when every ranked kind failed
	 * `tryScript` (`fallback-wander`). See `traceIdleDiagnosis` / `blackBoxLog.idleDiagnosis`.
	 */
	lastPlannerSnapshot?: PlannerFindActionSnapshot
	lastWorkPlannerSnapshot?: RankedWorkPlannerSnapshot
	private workPlannerSnapshotCache:
		| { revision: number; snapshot: RankedWorkPlannerSnapshot | undefined }
		| undefined

	/**
	 * Per-character memo of the work ranking, keyed on `workPlanningRevision`. The ranking is
	 * deterministic for a given (character, revision) except for `position` drift, which is *not*
	 * revision-tracked. Freezing it across a revision is the Phase-4 commitment: an idle character
	 * re-planned mid-sweep (e.g. `wakeWanderingWorkersNear`) reuses the same ranking instead of
	 * re-scanning the board + vehicle picks. Any job-relevant change (goods, hive, construction,
	 * operator, assignment) bumps the revision and invalidates the memo.
	 */
	private rankedWorkCandidatesCache: { revision: number; ranked: RankedWorkCandidate[] } | undefined

	/**
	 * Sticky job-target commitment (Phase 4): the last work target this character committed to, held
	 * as **references** (`targetTile` + `source` entity) plus the scalar `job` kind — no string keys.
	 * Job objects are recreated every `workPlanningVersion` bump, so their identity is not stable;
	 * the entities they point at (alveolus / vehicle / tile / target tile) *are*. `sameWorkIdentity`
	 * compares these references, so the commitment survives re-plans. Transient — not serialized.
	 */
	private committedWork: Pick<RankedWorkCandidate, 'job' | 'targetTile'> | undefined

	get workPlannerSnapshot(): RankedWorkPlannerSnapshot | undefined {
		const revision = this.game.workPlanningVersion.versionOf()
		if (this.workPlannerSnapshotCache?.revision === revision) {
			return this.workPlannerSnapshotCache.snapshot ?? this.lastWorkPlannerSnapshot
		}
		const ranked = this.rankedWorkCandidatesCached()
		const match = this.resolveBestJobMatchFrom(ranked)
		const snapshot = this.buildRankedWorkSnapshotFrom(ranked, match)
		this.workPlannerSnapshotCache = { revision, snapshot }
		return snapshot ?? this.lastWorkPlannerSnapshot
	}
	// Alveolus assignment and vehicle operation are distinct runtime links: an operator may hold a
	// vehicle service without being assigned to a building, and normal work keeps using this slot.
	private _assignedAlveolus: Alveolus | undefined
	public get assignedAlveolus(): Alveolus | undefined {
		return this._assignedAlveolus
	}
	public set assignedAlveolus(value: Alveolus | undefined) {
		const normalize = (v: any) => (v === null ? undefined : unwrap(v))
		value = normalize(value)
		const current = normalize(this._assignedAlveolus)

		if (value === current) return

		assert(!value !== !current, 'assigned alveolus mismatch')
		this._assignedAlveolus = value
		this.game.invalidateWorkPlanningAllocation('character.assignment')
	}
	private _operatedVehicle?: Vehicle
	public get operates(): Vehicle | undefined {
		return this._operatedVehicle
	}
	public set operates(value: Vehicle | undefined) {
		const current = this._operatedVehicle
		if (value) {
			const vehicle = publicRef(value)
			assert(
				vehicle.service,
				`Vehicle ${debugObjectId(vehicle)} must have an active service before operates assignment`
			)
			if (sameRef(current, vehicle)) {
				vehicle.setServiceOperator(publicRef(this))
				assertVehicleOperationConsistency(vehicle, publicRef(this))
				return
			}
			vehicle.setServiceOperator(publicRef(this))
			return
		}
		if (!current) return
		current.releaseOperator(publicRef(this))
		// A stale operates link can outlive service in interrupted/error paths; clear the
		// character side even when the vehicle has no service left to release.
		if (sameRef(this._operatedVehicle, current)) this.setOperatedVehicleFromService(undefined)
	}

	setOperatedVehicleFromService(vehicle: Vehicle | undefined): void {
		const current = this._operatedVehicle
		const next = vehicle ? publicRef(vehicle) : undefined
		const self = publicRef(this)
		if (next) {
			assert(
				next.service,
				`Vehicle ${debugObjectId(next)} must have an active service before operated back-link assignment`
			)
			assert(
				!next.service.operator || sameRef(next.service.operator, self),
				`Vehicle ${debugObjectId(next)} already operated by ${debugObjectId(next.service.operator)}`
			)
			// Always store the public proxy identity on the service operator slot.
			next.service.operator = self
		}
		if (sameRef(current, next)) {
			// Prefer the public proxy even when a method body passed the raw target.
			if (next) this._operatedVehicle = next
			return
		}
		if (!next && current && !this._footPosition) {
			this.regainFootPosition(current.effectivePosition)
		}
		this._operatedVehicle = next
	}
	private _footPosition?: Position
	/**
	 * Reactive counter incremented every time the position setter writes a new
	 * value. Mutts effects track this so the visual position re-reads
	 * `_footPosition` even when the proxy is replaced (not mutated).
	 */
	private _positionVersion = reactive({ n: 0 })
	/**
	 * Snapshot of the character position *before* the current setter call.
	 * Used by {@link set position} to assert that no teleport occurs within
	 * a single clock advance — regardless of which step or method triggered
	 * the position write.
	 */
	private _lastPositionBeforeSet?: Position
	/** Virtual time of the last position write, from {@link Game.clock.virtualTime}. */
	private _lastPositionTime = 0
	private _scriptsContext?: any
	public get scriptsContext() {
		return (this._scriptsContext ??= aCharacterContext(this))
	}
	private _tile!: Tile

	get tile(): Tile {
		return this._tile
	}

	get driving(): boolean {
		return !!this.operates && !this._footPosition
	}

	get position(): Position {
		// Touch the version counter so Mutts effects that read this.position
		// re-run every time the setter writes a new value — even when the
		// _footPosition proxy is replaced (not mutated in-place).
		void this._positionVersion.n
		return this._footPosition ?? this.operates?.effectivePosition ?? this._tile.position
	}

	private positionTracePayload(event: string, nextPosition?: Position) {
		const position = this.position
		const vehiclePosition = this.operates?.position
		const vehicleEffectivePosition = this.operates?.effectivePosition
		const tilePosition = this._tile?.position
		return {
			event,
			uid: debugObjectId(this),
			name: this.name,
			driving: this.driving,
			operatesUid: debugObjectId(this.operates),
			stepType: this.stepExecutor?.constructor.name,
			position: positionDebugCoord(position),
			positionId: debugObjectId(position),
			rawPositionId: debugRawObjectId(position),
			footPosition: positionDebugCoord(this._footPosition),
			footPositionId: debugObjectId(this._footPosition),
			vehiclePosition: positionDebugCoord(vehiclePosition),
			vehiclePositionId: debugObjectId(vehiclePosition),
			vehicleEffectivePosition: positionDebugCoord(vehicleEffectivePosition),
			vehicleEffectivePositionId: debugObjectId(vehicleEffectivePosition),
			tileUid: debugObjectId(this._tile),
			tilePosition: positionDebugCoord(tilePosition),
			tilePositionId: debugObjectId(tilePosition),
			nextPosition: positionDebugCoord(nextPosition),
			nextPositionId: debugObjectId(nextPosition),
			nextRawPositionId: debugRawObjectId(nextPosition),
		}
	}

	/**
	 * Set the character position. **Must only be called from within an {@link ASingleStep}**
	 * (via {@link MoveToStep.lerp} or {@link MultiMoveStep.evolve}) — never abruptly or inline.
	 *
	 * Abrupt position sets break the contract that visual interpolation and tile occupancy are
	 * driven exclusively by step evolution. The setter handles three modes:
	 * - **Foot position** (on foot): writes `_footPosition`; tile occupancy changes only via `stepOn`.
	 * - **No operates, no foot**: recovers a foot position from a stale state.
	 * - **Driving** (`operates` set, no `_footPosition`): delegates to the vehicle's position;
	 *   hex changes update `_tile` from the vehicle's effective tile.
	 */
	set position(value: Position) {
		// ── Global teleport assertion ──────────────────────────────────────
		// Every position write — whether from MoveToStep.lerp, MultiMoveStep.evolve,
		// onboard(), regainFootPosition(), or an abrupt inline assignment — must
		// pass a per-frame velocity check.  This catches teleports that slip past
		// step-level guards.
		if (this._lastPositionBeforeSet) {
			const ds = this.game.clock.virtualTime - this._lastPositionTime
			if (ds > 0) {
				const moved = xyDistance(this._lastPositionBeforeSet, value)
				// 2000 px/s is ~38 hex/s at tileSize=30 — far beyond any
				// legitimate walk speed even with 2× clock jitter margin.
				const maxAllowed = Math.max(1, 2000 * ds * 2)
				if (!(moved <= maxAllowed + 1e-3)) {
					const message =
						`Character.position: teleport — moved ${moved.toFixed(1)} px ` +
						`in ${ds.toFixed(4)} s (max ${maxAllowed.toFixed(1)} px) ` +
						`from ${axial.key(axial.round(toAxialCoord(this._lastPositionBeforeSet)!))} ` +
						`to ${axial.key(axial.round(toAxialCoord(value)!))}`
					assert(false, message)
					throw new AssertionError(message)
				}
			}
		}
		this._lastPositionBeforeSet = { ...value }
		this._lastPositionTime = this.game.clock.virtualTime
		// ── End teleport assertion ────────────────────────────────────────

		traces.position(this).log?.(
			'character.position.set.before',
			this.positionTracePayload('before', value)
		)
		const previousCoord = axial.round(toAxialCoord(this.position)!)
		const nextCoord = axial.round(toAxialCoord(value)!)
		const changedTile = axial.key(previousCoord) !== axial.key(nextCoord)
		if (this._footPosition) {
			// Replace the reactive proxy — Mutts effects tracking the old proxy
			// would lose dirty notifications.  The `position` getter touches
			// `_positionVersion`, whose increment here forces the visual effect
			// to re-run and re-track the new proxy every frame.
			this._footPosition = reactive(value)
			this._positionVersion.n++
			traces.position(this).log?.('character.position.set.after', this.positionTracePayload('after'))
			return
		}
		if (!this.operates) {
			traces.position(this).warn?.(
				'character.position.set.recoverFootPositionWithoutVehicle',
				this.positionTracePayload('recover-foot-position', value)
			)
			this._footPosition = reactive(value)
			if (changedTile) {
				this._tile = this.game.hex.getTile(nextCoord)!
			}
			traces.position(this).log?.('character.position.set.after', this.positionTracePayload('after'))
			return
		}
		this.operates.position = value
		// Keep _tile in sync with the vehicle's current position during driving.
		// Without this, walk.enter() uses the stale boarding tile, moving the vehicle off the anchor.
		if (changedTile) {
			this._tile = this.operates.effectiveTile
		}
		traces.position(this).log?.('character.position.set.after', this.positionTracePayload('after'))
	}

	/** Clock-driven needs update interval in virtual seconds. */
	private static readonly NEEDS_TICK_INTERVAL = 0.25

	/** Self-rescheduling clock step that drives hunger/tiredness/fatigue decay. */
	private readonly _needsStep: Clocked

	constructor(
		game: Game,
		public name: string,
		position: Position
	) {
		super(game)
		this._footPosition = reactive(position)
		const ax = toAxialCoord(this.position)
		this._tile = game.hex.getTile({
			q: Math.round(ax.q),
			r: Math.round(ax.r),
		})!
		// Allocate initial occupancy on the board
		const queueStep = this.game.hex.moveCharacter(this, this._tile.position)
		assert(!queueStep, 'Character must not be queuing on creation')
		if (queueStep) this.stepExecutor = queueStep

		// Replace withTicked: drive needs via a self-rescheduling clock step
		const character = this
		const interval = Character.NEEDS_TICK_INTERVAL
		const needsStep: Clocked = {
			game: this.game,
			get remainingDs() {
				return 0
			},
			progress(_ds: number) {},
			complete() {
				if (character.destroyed) return undefined
				character.update(interval)
				character.game.clock.begin(needsStep, interval)
				return undefined
			},
		}
		this._needsStep = needsStep
		this.game.clock.begin(needsStep, interval)
	}

	override destroy(): void {
		this.game.clock.remove(this._needsStep)
		super.destroy()
	}

	/** Requires `operates` to already reference the vehicle being boarded (same tile). */
	onboard(): void {
		const vehicle = this.operates
		assert(vehicle, 'Character must have operates before boarding')
		// Check the visual position (foot position when on foot) — after
		// `walk.moveTo vehicle.vehicleEffectivePosition(jobPlan)` in vehicle.npcs,
		// _footPosition is at the vehicle's hex. _tile may still be at the path
		// endpoint (adjacent to the vehicle) because the position setter no longer
		// mutates _tile during interpolation; _tile only transitions via stepOn().
		const characterHex = axial.round(toAxialCoord(this.position)!)
		const vehicleHex = axial.round(toAxialCoord(vehicle.effectivePosition)!)
		assert(
			axial.key(characterHex) === axial.key(vehicleHex),
			`Character must be at vehicle position before boarding ` +
				`(${axial.key(characterHex)} vs ${axial.key(vehicleHex)})`
		)
		// While onboard, character position is fully delegated to the operated vehicle.
		this._footPosition = undefined
		this._tile = vehicle.effectiveTile
	}

	private regainFootPosition(position: Position): void {
		const coord = axial.round(toAxialCoord(position)!)
		const tile = this.game.hex.getTile(coord)!
		const previousTile = this._tile
		this._footPosition = reactive({ ...position })
		if (axial.key(toAxialCoord(previousTile.position)!) === axial.key(coord)) {
			traces.position(this).log?.('character.tile.set.regainFootPosition.same', {
				uid: debugObjectId(this),
				name: this.name,
				fromTilePos: positionDebugCoord(previousTile.position),
				toTilePos: positionDebugCoord(tile.position),
			})
			this._tile = tile
			return
		}
		const queueStep = this.game.hex.moveCharacter(this, tile.position, previousTile.position)
		if (queueStep) {
			if (!this.stepExecutor) {
				this.stepExecutor = queueStep.onFulfilled(() => {
					traces.position(this).log?.('character.tile.set.regainFootPosition.queueFulfilled', {
						uid: debugObjectId(this),
						name: this.name,
						fromTilePos: positionDebugCoord(previousTile.position),
						toTilePos: positionDebugCoord(tile.position),
					})
					this._tile = tile
				})
			}
			return
		}
		traces.position(this).log?.('character.tile.set.regainFootPosition', {
			uid: debugObjectId(this),
			name: this.name,
			fromTilePos: positionDebugCoord(previousTile.position),
			toTilePos: positionDebugCoord(tile.position),
		})
		this._tile = tile
	}

	offboard(): void {
		const v = this.operates
		assert(v, 'offboard requires an operated vehicle')
		if (v.service) {
			v.endService()
		}
		traces.vehicle(this.operates ?? this).log?.('vehicleJob.offboard', {
			character: this.name,
			characterUid: debugObjectId(this),
		})
		this.regainFootPosition(v.effectivePosition)
		this.operates = undefined
		assertVehicleOperationConsistency(v, this)
	}

	/**
	 * Step off the operated vehicle while still keeping the operator <-> vehicle link.
	 * Used by zone browse flows: the character regains a foot position for the local transfer but
	 * the vehicle remains the active transport seam until the script explicitly disengages.
	 */
	stepOffVehicleKeepingControl(): void {
		const v = this.operates
		assert(v, 'stepOffVehicleKeepingControl requires an operated vehicle')
		this.regainFootPosition(v.effectivePosition)
		traces.vehicle(this.operates ?? this).log?.('vehicleJob.offboard.keepControl', {
			characterUid: debugObjectId(this),
		})
		assertVehicleOperationConsistency(v, this)
	}

	/** Re-board the currently linked vehicle after {@link stepOffVehicleKeepingControl}. */
	boardLinkedVehicle(): void {
		assert(this.operates, 'boardLinkedVehicle requires an operated vehicle')
		this.onboard()
	}

	/**
	 * Release the operator <-> vehicle link while the vehicle keeps {@link Vehicle.service}.
	 * Used by both docked bay and zone browse flows.
	 */
	disengageVehicleKeepingService(): void {
		const v = this.operates
		assert(v, 'disengageVehicleKeepingService requires an operated vehicle')
		v.releaseOperator(this)
		traces.vehicle(this.operates ?? this).log?.('vehicleJob.offboard.keepService', {
			characterUid: debugObjectId(this),
		})
		this.regainFootPosition(this._footPosition ?? v.effectivePosition)
		this.operates = undefined
		assertVehicleOperationConsistency(v, this)
	}

	/** @deprecated Prefer {@link disengageVehicleKeepingService}. */
	disembarkVehicleKeepingService(): void {
		this.disengageVehicleKeepingService()
	}

	/**
	 * Step onto a tile while the character's position is on the border between hexes.
	 * No position changes — only `_tile` transitions via `game.hex.moveCharacter`.
	 *
	 * Callers (`.npcs` via `walk.stepOn`) must place the character at the lerp midpoint
	 * between adjacent tile centers before invoking. The canonical pattern in walk.npcs:
	 *
	 * ```
	 * midPoint = lerp(tile.position, step, 1/2)
	 * walk.moveTo midPoint
	 * walk.stepOn targetTile
	 * ```
	 *
	 * @returns `undefined` if the step succeeded immediately, or a `QueueStep` if the
	 *          target tile is occupied and the character must wait in queue.
	 */
	stepOn(tile: Tile) {
		const curAx = toAxialCoord(this.position)
		const destAx = toAxialCoord(tile.position)
		if (!curAx || !destAx) return false
		const here = axial.round(curAx)
		const there = axial.round(destAx)
		if (axial.distance(here, there) > 1) return false
		const fromPos = this.driving && this.operates ? this.position : this._tile.position
		const queue = this.game.hex.moveCharacter(this, tile.position, fromPos)
		const commit = () => {
			traces.position(this).log?.('character.tile.set.stepOn', {
				uid: debugObjectId(this),
				name: this.name,
				fromTilePos: positionDebugCoord(this._tile.position),
				toTilePos: positionDebugCoord(tile.position),
				footPosition: positionDebugCoord(this._footPosition),
			})
			// Only swap tile occupancy — do NOT snap _footPosition to the tile
			// center.  The caller (walk.until) left the character at the lerp
			// midpoint between adjacent tiles, and the next walk.moveTo will
			// continue smoothly from there to the following midpoint.
			this._tile = tile
		}
		if (queue) return queue.onFulfilled(commit)
		commit()
	}

	get title(): string {
		return this.name
	}

	get [traceProjection]() {
		const role = (this as { role?: unknown }).role
		return {
			$type: 'Character',
			uid: debugObjectId(this),
			name: this.name,
			role: typeof role === 'string' ? role : undefined,
			position: this.position,
			driving: this.driving,
		}
	}

	private workExecution(job: Job, targetTile: Tile, path: AxialCoord[]): ScriptExecution {
		const source =
			'source' in job && job.source && typeof job.source === 'object' ? job.source : undefined
		let currentJobPath =
			'path' in job && Array.isArray(job.path)
				? job.path.map((step) => toAxialCoord(step)).filter((step): step is AxialCoord => !!step)
				: undefined
		job = executableJob(job)
		const safePath = path.filter((step): step is AxialCoord => !!step)
		if (isVehicleFreightJob(job)) {
			const vehicle = job.vehicle
			if (!vehicle) return this.scriptsContext.selfCare.wander()
			if (this._operatedVehicle && !sameRef(this._operatedVehicle, vehicle)) {
				return this.scriptsContext.selfCare.wander()
			}
			// Claim service/operator synchronously at selection time. Plan.begin runs later when the
			// script evolves, so without this two characters can both select a free vehicle in the
			// same planner pass and then assert in setServiceOperator.
			try {
				allocateVehicleServiceForJob(this.game, this, vehicle, job)
				if (vehicle.operator && !sameRef(vehicle.operator, this)) {
					return this.scriptsContext.selfCare.wander()
				}
				this.operates = vehicle
			} catch {
				return this.scriptsContext.selfCare.wander()
			}
			const vehicleJobPath =
				'path' in job && Array.isArray(job.path)
					? job.path.map((step) => toAxialCoord(step)).filter((step): step is AxialCoord => !!step)
					: safePath
			const workPlan: WorkPlan = withoutUndefinedProperties({
				...job,
				type: 'work',
				target: vehicle,
				path: vehicleJobPath,
			})
			return this.scriptsContext.work.goWork(workPlan)
		}
		const sourceAlveolus =
			source && 'kind' in source && source.kind === 'alveolus' && 'alveolus' in source
				? (source.alveolus as Alveolus)
				: undefined
		const jobProvider = sourceAlveolus ? sourceAlveolus : targetTile.content!
		const target = jobProvider
		// Phase 3 (claim-at-selection): bind the alveolus single-slot synchronously, mirroring the
		// vehicle path's operator claim above, so two idle workers cannot both select the same job in
		// one sweep (previously the claim happened later, last-writer-wins, in `Plan.begin`).
		// Claim-first-wins: if another worker already holds the slot, this worker bails to wander.
		let preserveAssignment = false
		if (sourceAlveolus) {
			const preExisting =
				sourceAlveolus.assignedWorker === this && this.assignedAlveolus === sourceAlveolus
			if (!preExisting) {
				if (sourceAlveolus.assignedWorker && sourceAlveolus.assignedWorker !== this) {
					return this.scriptsContext.selfCare.wander()
				}
				if (this.assignedAlveolus && this.assignedAlveolus !== sourceAlveolus) {
					if (this.assignedAlveolus.assignedWorker === this)
						this.assignedAlveolus.assignedWorker = undefined
					this.assignedAlveolus = undefined
				}
				sourceAlveolus.assignedWorker = this
				this.assignedAlveolus = sourceAlveolus
			} else {
				preserveAssignment = true
			}
		}
		if (
			!currentJobPath &&
			sourceAlveolus &&
			(job.job === 'foundation' || job.job === 'construct') &&
			targetTile !== sourceAlveolus.tile
		) {
			const targetCoord = toAxialCoord(targetTile.position)
			if (targetCoord) currentJobPath = [targetCoord]
		}
		const workPlan: WorkPlan = withoutUndefinedProperties({
			...job,
			type: 'work',
			target,
			path: safePath,
			currentJobPath,
		})
		if (sourceAlveolus) {
			;(workPlan as WorkPlan & { preserveAssignment?: boolean }).preserveAssignment =
				preserveAssignment
		}
		return this.scriptsContext.work.goWork(workPlan)
	}

	private sameTilePath(targetTile: Tile): AxialCoord[] | false {
		const isSameTile =
			axial.key(toAxialCoord(targetTile.position)!) === axial.key(toAxialCoord(this.position)!)
		if (isSameTile) return []
		return (
			this.game.hex.findPathForCharacter(
				this.position,
				targetTile.position,
				this,
				maxWalkTime,
				false
			) ?? false
		)
	}

	private describeWorkTarget(job: Job, targetTile: Tile): string {
		const coord = toAxialCoord(targetTile.position)!
		const tileLabel = `Tile ${coord.q}, ${coord.r}`
		const targetName = targetTile.content?.name
			? `${targetTile.content.name} @ ${coord.q}, ${coord.r}`
			: tileLabel

		switch (job.job) {
			case 'vehicleOffload': {
				const t = job.targetCoord
				const detail =
					job.maintenanceKind === 'loadFromBurden' ? job.looseGood.goodType : job.maintenanceKind
				return `vehicleOffload ${detail} @ ${t.q},${t.r}`
			}
			case 'defragment':
				return `${job.goodType} @ ${targetName}`
			case 'vehicleHop':
				return `vehicleHop ${debugObjectId(job.line)}/${job.stopIndex} @ ${coord.q}, ${coord.r}`
			case 'zoneBrowse':
				return `zoneBrowse ${job.zoneBrowseAction}:${job.goodType} @ ${job.targetCoord.q}, ${job.targetCoord.r}`
			default:
				return targetName
		}
	}

	private isVehicleProposedJob(proposedJob: ProposedJob): proposedJob is VehicleProposedJob {
		return proposedJob.source.kind === 'vehicle'
	}

	tailorProposedJob(proposedJob: ProposedJob): TailoredJobCandidate {
		if (proposedJob.source.kind === 'alveolus') {
			const assignedWorker = proposedJob.source.alveolus.assignedWorker
				? unwrap(proposedJob.source.alveolus.assignedWorker)
				: undefined
			if (proposedJob.job !== 'convey' && assignedWorker && !sameRef(assignedWorker, this)) {
				return {
					available: false,
					proposedJob,
					character: this,
					blockedReason: 'assigned-worker',
				}
			}
		}

		if (this.isVehicleProposedJob(proposedJob)) {
			return this.tailorVehicleProposedJob(proposedJob)
		}

		const executionTile = proposedJob.targetTile
		// Phase 0: score by hex distance, not a per-candidate pathfind. The real path is computed
		// once, for the chosen job only, in `startBestJobFrom`. Reachability is therefore checked at
		// execution time (the winner wanders if unreachable) instead of pre-filtering every candidate.
		const from = axial.round(toAxialCoord(this.position)!)
		const to = axial.round(toAxialCoord(executionTile.position)!)
		const pathLength = axial.distance(from, to)
		return {
			available: true,
			proposedJob,
			character: this,
			path: [],
			pathLength,
			score: proposedJobScore(proposedJob, pathLength),
		}
	}

	private tailorVehicleProposedJob(proposedJob: VehicleProposedJob): TailoredJobCandidate {
		const proposedKey = proposedVehicleJobIdentityKey(proposedJob)
		for (const pick of collectVehicleWorkPicks(this.game, this)) {
			if (pick.job.vehicle !== proposedJob.source.vehicle) continue
			if (proposedVehicleJobIdentityKey(pick.job) !== proposedKey) continue
			const pathLength = vehicleFreightApproachPathLength(pick.job)
			return {
				available: true,
				proposedJob: {
					...pick.job,
					source: proposedJob.source,
					targetTile: pick.targetTile,
				} as VehicleProposedJob,
				character: this,
				path: pick.job.approachPath ?? pick.job.path,
				pathLength,
				score: proposedJobScore(pick.job, pathLength),
			}
		}
		return {
			available: false,
			proposedJob,
			character: this,
			blockedReason: 'vehicle-unavailable',
		}
	}

	private proposedWorkJobs(): ProposedJob[] {
		const end = profile.proposedJobs.begin?.('character-planner.work', () => ({
			characterUid: debugObjectId(this),
			driving: this.driving,
			operatesUid: debugObjectId(this.operates),
		}))
		try {
			const out: ProposedJob[] = []
			if (this.assignedAlveolus) {
				const assignedJob = this.assignedAlveolus.getJob(this)
				if (assignedJob) out.push(asAlveolusProposedJob(assignedJob, this.assignedAlveolus))
				else out.push(...this.assignedAlveolus.proposedJobs)
			}
			// Locality (Phase 2): enumerate tiles within `sensingRadius` (bounded O(R²)) instead of the
			// full `maxWalkTime` disc (24 → 1657 tiles). Tile-browsing is bounded by the *radius*; the
			// alternative — browsing the list of job sources — is bounded by the *job count*, which is
			// unbounded as a settlement grows. Keep it a tile scan.
			// Phase 3 note: `tile.proposedJobs` is a memoized `Derived` (revision-less planner), so this
			// push materializes each tile's jobs once per version and shares them across characters —
			// no per-candidate pathfinding (removed in Phase 0). Ad-driven *matching* (retire the global
			// sort) is the remaining Phase 3 behavioral work.
			// Dedupe: the assigned alveolus already contributed its character-tailored job above
			// (`getJob(this)`); the tile scan would re-contribute the same source's generic ad
			// (e.g. one forester → two `forester` rows). Skip it — the tailored copy scores better.
			const assigned = this.assignedAlveolus ? unwrap(this.assignedAlveolus) : undefined
			for (const tile of this.game.hex.tilesAround(this.position, sensingRadius)) {
				for (const job of tile.proposedJobs) {
					if (
						assigned &&
						job.source.kind === 'alveolus' &&
						unwrap(job.source.alveolus) === assigned
					) {
						continue
					}
					out.push(job)
				}
			}
			for (const pick of collectVehicleWorkPicks(this.game, this)) {
				const vehicle = pick.job.vehicle
				if (vehicle) out.push(asVehicleProposedJob(pick.job, vehicle, pick.targetTile))
			}
			return out
		} finally {
			end?.()
		}
	}

	@inert
	private rankedWorkCandidates(): RankedWorkCandidate[] {
		const candidates: RankedWorkCandidate[] = []
		for (const proposedJob of this.proposedWorkJobs()) {
			const tailored = this.tailorProposedJob(proposedJob)
			if (!tailored.available) continue
			candidates.push({
				job: tailored.proposedJob,
				targetTile: tailored.proposedJob.targetTile,
				path: [...tailored.path],
				pathLength: tailored.pathLength,
				score: tailored.score,
			})
		}

		return candidates.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score
			if (b.job.urgency !== a.job.urgency) return b.job.urgency - a.job.urgency
			if (a.pathLength !== b.pathLength) return a.pathLength - b.pathLength
			return axial
				.key(toAxialCoord(a.targetTile.position)!)
				.localeCompare(axial.key(toAxialCoord(b.targetTile.position)!))
		})
	}

	private sameWorkMatch(
		candidate: Pick<RankedWorkCandidate, 'job' | 'targetTile'>,
		match: Pick<RankedWorkCandidate, 'job' | 'targetTile'> | false
	): boolean {
		if (!match) return false
		return this.sameWorkIdentity(candidate, match)
	}

	/**
	 * Reference-based identity of a work candidate — no string keys. The `Job` object is ephemeral
	 * (recreated each revision), but `targetTile` and `source` are stable references, and `job` is a
	 * scalar discriminator. For a single entity that offers multiple distinct jobs (a vehicle on a
	 * line, a defragmenting storage), the residual disambiguation is the *stable scalar/reference*
	 * fields, compared by `===`.
	 */
	private sameWorkIdentity(
		a: Pick<RankedWorkCandidate, 'job' | 'targetTile'>,
		b: Pick<RankedWorkCandidate, 'job' | 'targetTile'>
	): boolean {
		if (a.targetTile !== b.targetTile) return false
		if (a.job.job !== b.job.job) return false
		const sa = a.job.source
		const sb = b.job.source
		if (sa.kind !== sb.kind) return false
		if (sa.kind === 'alveolus' && sb.kind === 'alveolus' && sa.alveolus !== sb.alveolus)
			return false
		if (sa.kind === 'vehicle' && sb.kind === 'vehicle' && sa.vehicle !== sb.vehicle) return false
		if (sa.kind === 'tile' && sb.kind === 'tile' && sa.tile !== sb.tile) return false
		if (isVehicleFreightJob(a.job) && isVehicleFreightJob(b.job)) {
			return this.sameVehicleWorkIdentity(a.job as VehiclePlannerJob, b.job as VehiclePlannerJob)
		}
		if (a.job.job === 'defragment' && b.job.job === 'defragment') {
			return a.job.goodType === b.job.goodType
		}
		return true
	}

	private sameVehicleWorkIdentity(a: VehiclePlannerJob, b: VehiclePlannerJob): boolean {
		if (a.job === 'vehicleOffload' && b.job === 'vehicleOffload') {
			const goodOf = (j: Extract<VehiclePlannerJob, { job: 'vehicleOffload' }>): string =>
				j.maintenanceKind === 'loadFromBurden' ? j.looseGood.goodType : ''
			return a.maintenanceKind === b.maintenanceKind && goodOf(a) === goodOf(b)
		}
		if (a.job === 'zoneBrowse' && b.job === 'zoneBrowse') {
			return (
				a.line === b.line &&
				a.stopIndex === b.stopIndex &&
				a.zoneBrowseAction === b.zoneBrowseAction &&
				a.goodType === b.goodType
			)
		}
		if (a.job === 'vehicleHop' && b.job === 'vehicleHop') {
			return (
				a.line === b.line &&
				a.stopIndex === b.stopIndex &&
				a.dockEnter === b.dockEnter &&
				a.needsBeginService === b.needsBeginService &&
				a.zoneBrowseAction === b.zoneBrowseAction &&
				a.goodType === b.goodType &&
				(a.approachPath?.length ?? 0) === (b.approachPath?.length ?? 0)
			)
		}
		return true // convey
	}

	private buildRankedWorkSnapshotFrom(
		ranked: readonly RankedWorkCandidate[],
		match: Pick<RankedWorkCandidate, 'job' | 'targetTile'> | false
	): RankedWorkPlannerSnapshot | undefined {
		if (ranked.length === 0) return undefined
		return {
			ranked: ranked.map((candidate) => {
				const coord = toAxialCoord(candidate.targetTile.position)!
				return {
					jobKind: candidate.job.job,
					targetLabel: this.describeWorkTarget(candidate.job, candidate.targetTile),
					targetCoord: { q: coord.q, r: coord.r },
					urgency: roundDiagnosticValue(candidate.job.urgency),
					pathLength: candidate.pathLength,
					score: roundDiagnosticValue(candidate.score),
					selected: this.sameWorkMatch(candidate, match),
				}
			}),
		}
	}

	/**
	 * Resolve best job without starting a script (for planning / utility).
	 */
	@inert
	resolveBestJobMatch(): { job: ProposedJob; targetTile: Tile; path: AxialCoord[] } | false {
		return this.resolveCommittedJobMatchFrom(this.rankedWorkCandidatesCached())
	}

	/** Memoized {@link rankedWorkCandidates} keyed on `workPlanningRevision` (Phase-4 commitment). */
	@inert
	private rankedWorkCandidatesCached(): RankedWorkCandidate[] {
		const revision = this.game.workPlanningVersion.versionOf()
		if (this.rankedWorkCandidatesCache?.revision === revision) {
			return this.rankedWorkCandidatesCache.ranked
		}
		const ranked = this.rankedWorkCandidates()
		this.rankedWorkCandidatesCache = { revision, ranked }
		return ranked
	}

	/** Pure: the top-ranked candidate (no commitment). Used by the snapshot getter (read-only). */
	private resolveBestJobMatchFrom(
		ranked: readonly RankedWorkCandidate[]
	): { job: ProposedJob; targetTile: Tile; path: AxialCoord[] } | false {
		const best = ranked[0]
		if (!best) return false
		// Copy the path: `ranked` may be a memoized array reused across `findAction` calls, so the
		// returned path must not alias the cached `best.path` reference.
		return { job: best.job, targetTile: best.targetTile, path: [...best.path] }
	}

	/**
	 * Sticky job-target commitment (Phase 4): the decision-path match. Keeps the previously-committed
	 * target when it is still ranked and the new top does not beat it by more than
	 * `jobCommitmentHysteresis` — an idle worker re-planned mid-sweep keeps its heading instead of
	 * flipping to a marginally-better job. Falls back to the top candidate when the committed target
	 * disappeared or a materially-better job appeared, and records the new commitment.
	 */
	private resolveCommittedJobMatchFrom(
		ranked: readonly RankedWorkCandidate[]
	): { job: ProposedJob; targetTile: Tile; path: AxialCoord[] } | false {
		const best = ranked[0]
		if (!best) {
			this.committedWork = undefined
			return false
		}
		const committed = this.committedWork
			? ranked.find((candidate) => this.sameWorkIdentity(candidate, this.committedWork!))
			: undefined
		if (
			committed &&
			committed !== best &&
			best.score - committed.score <= activityUtilityConfig.jobCommitmentHysteresis
		) {
			return { job: committed.job, targetTile: committed.targetTile, path: [...committed.path] }
		}
		this.committedWork = { job: best.job, targetTile: best.targetTile }
		return { job: best.job, targetTile: best.targetTile, path: [...best.path] }
	}

	/**
	 * Find the best available job using pathfinding
	 * @returns Object with job, tile, and path, or false if no job found
	 */
	findBestJob(): ScriptExecution | false {
		const match = this.resolveBestJobMatch()
		return this.startBestJobFrom(match)
	}

	private startBestJobFrom(match: { job: Job; targetTile: Tile; path: AxialCoord[] } | false) {
		if (!match) return false
		if (isVehicleFreightJob(match.job)) {
			const pos = toAxialCoord(this.position)
			traces.vehicle(this).log?.('vehicleJob.selected', {
				character: this.name,
				characterUid: debugObjectId(this),
				...vehicleFreightJobTracePayload(match.job),
				selectedPathLen: match.path.length,
				characterAxial: pos ? axial.key(pos) : undefined,
			})
		} else {
			const pos = toAxialCoord(this.position)
			const target = toAxialCoord(match.targetTile.position)
			traces.work({ character: this }).log?.('work.selected', {
				character: this.name,
				characterUid: debugObjectId(this),
				job: match.job.job,
				targetAlveolus: match.targetTile.content?.name,
				targetQ: target?.q,
				targetR: target?.r,
				pathLen: match.path.length,
				characterQ: pos?.q,
				characterR: pos?.r,
				workPlanningRevision: this.game.workPlanningVersion.versionOf(),
			})
		}
		this.log('character.beginJob', match.job.job)
		// Phase 0: non-vehicle jobs were scored by hex distance with a deferred (empty) path. Compute
		// the real path now, for the winner only. Vehicle jobs already carry their approachPath.
		let path = match.path
		if (!isVehicleFreightJob(match.job) && path.length === 0) {
			const realPath = this.sameTilePath(match.targetTile)
			if (realPath === false) return this.scriptsContext.selfCare.wander()
			path = realPath
		}
		return this.workExecution(match.job, match.targetTile, path)
	}

	get keepWorking(): boolean {
		return (
			this.hunger < this.triggerLevels.hunger.high &&
			this.fatigue < this.triggerLevels.fatigue.high &&
			this.tiredness < this.triggerLevels.tiredness.high
		)
	}

	canInteract(action: string): boolean {
		// Characters can't be built on
		if (action.startsWith('build:')) {
			return false
		}
		// For other actions, characters might be able to act
		// This could be expanded based on character state, assigned alveolus, etc.
		return false
	}

	get debugInfo(): Record<string, any> {
		return {
			name: this.name,
			coord: this.position,
			needs: {
				hunger: this.hunger,
				fatigue: this.fatigue,
				tiredness: this.tiredness,
			},
			keepWorking: this.keepWorking,
			lastPickedActivity: this.lastPickedActivityKind,
			lastPlannerSnapshot: this.lastPlannerSnapshot,
			lastWorkPlannerSnapshot: this.lastWorkPlannerSnapshot,
			vehicle: {
				operatedVehicleUid: debugObjectId(this.operates),
				driving: this.driving,
				activeTransportStorage: this.carry,
			},
		}
	}

	hitTest(coord: AxialCoord, selectedAction?: string): boolean {
		// Simple circular hit test for character
		// If we have a selected action, check if this character can act with it
		if (selectedAction && !this.canInteract(selectedAction)) {
			return false
		}
		return axial.distance(coord, toAxialCoord(this.position)) <= 0.3
	}

	/** Whether this character is currently standing on their reserved home (dwelling or residential tile). */
	get isAtHome(): boolean {
		const pos = toAxialCoord(this.position)
		if (!pos) return false
		const tile = this.game.hex.getTile(pos)
		const content = tile?.content
		if (content instanceof BasicDwelling && content.isReservedBy(this)) {
			return true
		}
		const reservation = this.game.hex.zoneManager.getReservation(this)
		if (!reservation) return false
		return Math.round(pos.q) === reservation.q && Math.round(pos.r) === reservation.r
	}

	update(deltaSeconds: number) {
		const activity: Ssh.ActivityType = (this.stepExecutor?.type ?? 'idle') as Ssh.ActivityType
		const hungerRate = readCharacterEvolutionRate(characterEvolutionRates.hunger, activity)
		const tirednessRate = readCharacterEvolutionRate(characterEvolutionRates.tiredness, activity)
		const fatigueRate = readCharacterEvolutionRate(characterEvolutionRates.fatigue, activity)
		this.hunger = applyNeedRate(this.hunger, hungerRate, deltaSeconds)
		this.tiredness = applyNeedRate(this.tiredness, tirednessRate, deltaSeconds)
		this.fatigue = applyNeedRate(this.fatigue, fatigueRate, deltaSeconds)

		if (this.isAtHome) {
			const pos = toAxialCoord(this.position)
			const tile = pos ? this.game.hex.getTile(pos) : undefined
			const dwelling =
				tile?.content instanceof BasicDwelling && tile.content.isReservedBy(this)
					? tile.content
					: undefined
			const rates = dwelling ? dwellingRecoveryRates : residentialRecoveryRates
			this.hunger = applyNeedRate(this.hunger, -rates.hunger, deltaSeconds)
			this.fatigue = applyNeedRate(this.fatigue, -rates.fatigue, deltaSeconds)
			this.tiredness = applyNeedRate(this.tiredness, -rates.tiredness, deltaSeconds)
		}
	}

	@inert
	findAction() {
		const plan = this.planNextAction()
		return this.commitPlannedAction(plan)
	}

	/**
	 * Pure ranking phase of `findAction`: no claims, no script construction, no
	 * diagnostic writes — only reads plus local computation. Runs fully inert
	 * (no dependency tracking, no proxy overhead on reads).
	 */
	@inert
	private planNextAction(): PlannedAction {
		const rankedWorkCandidates = this.rankedWorkCandidatesCached()
		const bestWorkMatch = this.resolveCommittedJobMatchFrom(rankedWorkCandidates)
		const ranked = excludeWanderAfterWanderWhenEmployable(
			applyActivityHysteresis(
				computeActivityScores(this, bestWorkMatch),
				this.lastPickedActivityKind,
				activityUtilityConfig.hysteresis
			),
			this.lastPickedActivityKind,
			this,
			bestWorkMatch
		)
		return { rankedWorkCandidates, bestWorkMatch, ranked }
	}

	/**
	 * Commit phase of `findAction`: claims, script construction, and diagnostic
	 * writes. Runs once, outside the inert ranking scope, so reactive writes
	 * stay fully tracked.
	 */
	private commitPlannedAction(plan: PlannedAction): ScriptExecution | ASingleStep | undefined {
		releaseAllHomeReservations(this.game, this)

		const { rankedWorkCandidates, bestWorkMatch, ranked } = plan
		const workSnapshot = this.buildRankedWorkSnapshotFrom(rankedWorkCandidates, bestWorkMatch)
		this.workPlannerSnapshotCache = {
			revision: this.game.workPlanningVersion.versionOf(),
			snapshot: workSnapshot,
		}
		if (workSnapshot) this.lastWorkPlannerSnapshot = workSnapshot
		const rankedSnapshot = ranked.map((s) => ({
			kind: s.kind,
			utility: Math.round(s.utility * 1000) / 1000,
		}))

		if (this.keepWorking) {
			const assignedExec = this.tryScriptForActivityKind('assignedWork')
			if (assignedExec) {
				this.lastPickedActivityKind = 'assignedWork'
				this.lastPlannerSnapshot = {
					ranked: rankedSnapshot,
					outcome: { kind: 'assignedWork', source: 'ranked' },
				}
				traceIdleDiagnosis({
					name: this.name,
					...this.lastPlannerSnapshot,
				})
				return assignedExec
			}
			if (bestWorkMatch) {
				const bestWorkExec = this.startBestJobFrom(bestWorkMatch)
				if (bestWorkExec) {
					this.lastPickedActivityKind = 'bestWork'
					this.lastPlannerSnapshot = {
						ranked: rankedSnapshot,
						outcome: { kind: 'bestWork', source: 'ranked' },
					}
					traceIdleDiagnosis({
						name: this.name,
						...this.lastPlannerSnapshot,
					})
					return bestWorkExec
				}
			}
		}

		const offloadDrain = this.tryTransportOffloadDrain()
		if (offloadDrain) return offloadDrain

		// A character driving a moving vehicle (not queuing for a dock) must
		// not abandon it for personal needs. Queuing vehicles (short-range
		// advances within the queue graph) still allow the operator to leave.
		const blockNonVehicle = this.driving && !this.isVehicleQueuing

		for (const pick of ranked) {
			// Block eat / home / wander when the vehicle is moving.
			// assignedWork and bestWork are still allowed; they may be
			// vehicle-type jobs that don't require releasing the vehicle.
			if (blockNonVehicle && pick.kind !== 'assignedWork' && pick.kind !== 'bestWork') continue
			const exec = this.tryScriptForActivityKind(pick.kind)
			if (exec) {
				this.lastPickedActivityKind = pick.kind
				this.lastPlannerSnapshot = {
					ranked: rankedSnapshot,
					outcome: { kind: pick.kind, source: 'ranked' },
				}
				traceIdleDiagnosis({
					name: this.name,
					...this.lastPlannerSnapshot,
				})
				return exec
			}
		}

		// When the vehicle is moving and no work was available, stay idle this
		// tick rather than forcibly abandoning the vehicle for wander.
		if (blockNonVehicle) return undefined

		this.lastPlannerSnapshot = {
			ranked: rankedSnapshot,
			outcome: { kind: 'wander', source: 'fallback-wander' },
		}
		traceIdleDiagnosis({
			name: this.name,
			...this.lastPlannerSnapshot,
			note: 'all ranked kinds failed tryScript (stale job, no path, guards, …)',
		})
		return this.scriptsContext.selfCare.wander()
	}

	/**
	 * If we're operating a vehicle but still have offloadable loose-good buffer in active transport,
	 * finish draining it before picking wander/eat/etc. Otherwise work scripts can end while stock
	 * remains trapped on the wheelbarrow (vehicleOffload returns after `inventory.offloadDropBuffer`
	 * yields walking steps; the planner may pick wander before drops complete).
	 */
	/** @internal Used by scripted object update to preempt long rests while stock can be offloaded. */
	maybeTransportOffloadDrain(): ScriptExecution | ASingleStep | false {
		return this.tryTransportOffloadDrain()
	}

	private tryTransportOffloadDrain(): ScriptExecution | ASingleStep | false {
		if (!this.driving || !this.operates) return false
		const carry = this.carry
		if (!carry) return false
		// Use stock (not only `dropCandidateGoodTypes`) — reactive `Object.keys(stock)` can be flaky in some
		// edge cases, and we still gate actual dropping on `available()` inside `dropAsLooseGood`.
		const hasStock = Object.values(carry.stock).some((q) => typeof q === 'number' && q > 0)
		if (!hasStock) return false
		const inv = this.scriptsContext.inventory
		// Only drain once we're already on a legal wild offload tile. Otherwise `inventory.offloadDropBuffer`
		// may return `false` without yielding (walk attempts exhausted / no path), which would spin `findAction`
		// forever if we always re-select this script. Walking to a valid offload tile is handled by work scripts
		// like `vehicleOffload` / scripted `walk.into` inside `offloadDropBuffer`.
		if (!inv.canDropLooseHere()) return false
		return inv.offloadDropBuffer()
	}

	/**
	 * Whether the operated vehicle is currently in a bay queue (has an active
	 * {@link DockRequest} in any registered bay group controller).
	 *
	 * When queuing the vehicle is waiting or doing a short-range advance
	 * within the queue graph, not driving between stops. Operators may
	 * leave during queuing (with a log-level trace instead of a warn).
	 */
	private get isVehicleQueuing(): boolean {
		if (!this.operates) return false
		return this.operates.isInBayQueue
	}

	private releaseVehicleBeforeNonVehicleActivity(kind: NextActivityKind): void {
		if (!this.operates) return
		if (this.isVehicleQueuing) {
			traces.vehicle(this.operates ?? this).log?.('vehicle operator released before non-vehicle activity (queuing)', {
				characterUid: debugObjectId(this),
				activityKind: kind,
			})
		} else {
			traces.vehicle(this.operates ?? this).warn?.('vehicle operator released before non-vehicle activity (moving)', {
				characterUid: debugObjectId(this),
				activityKind: kind,
			})
		}
		releaseVehicleFreightWorkOnPlanInterrupt(this)
	}

	private tryScriptForActivityKind(kind: NextActivityKind): ScriptExecution | false | undefined {
		switch (kind) {
			case 'eat':
				if (!(this.hunger > this.triggerLevels.hunger.satisfied)) return false
				this.releaseVehicleBeforeNonVehicleActivity(kind)
				return this.scriptsContext.selfCare.goEat()
			case 'home':
				if (this.keepWorking) return false
				this.releaseVehicleBeforeNonVehicleActivity(kind)
				return this.scriptsContext.selfCare.goHome()
			case 'assignedWork': {
				const assignedTile = this.assignedAlveolus?.tile
				const assignedJob = assignedTile?.content?.getJob?.(this)
				if (!assignedTile || !assignedJob) return false
				const isSameTile =
					axial.key(toAxialCoord(assignedTile.position)!) ===
					axial.key(toAxialCoord(this.position)!)
				const path = isSameTile
					? []
					: this.game.hex.findPathForCharacter(
							this.position,
							assignedTile.position,
							this,
							maxWalkTime,
							false
						)
				if (!path) return false
				if (!('vehicle' in assignedJob)) this.releaseVehicleBeforeNonVehicleActivity(kind)
				this.log('character.beginJob', assignedJob.job)
				return this.workExecution(assignedJob, assignedTile, path)
			}
			case 'bestWork':
				if (this.assignedAlveolus) {
					const assigned = this.assignedAlveolus
					const assignedJob = assigned.tile?.content?.getJob?.(this)
					// Stay pinned while the assigned alveolus still has actionable work.
					if (assignedJob) return false
					// If assignment is idle, release it so the worker can pick pending hive work
					// (e.g. another convey source in the same hive).
					if (assigned.assignedWorker === this) assigned.assignedWorker = undefined
					this.assignedAlveolus = undefined
				}
				return this.findBestJob()
			case 'wander':
				this.releaseVehicleBeforeNonVehicleActivity(kind)
				return this.scriptsContext.selfCare.wander()
			default:
				return undefined
		}
	}
	/**
	 * **Active transport storage** while {@link driving}: the operated {@link Vehicle}'s
	 * `storage`. `undefined` when walking — there is no walking goods buffer. Prefer
	 * {@link requireActiveTransportStorage} at freight/transfer call sites that must have stock.
	 */
	get carry(): Storage | undefined {
		return this.driving ? this.operates?.storage : undefined
	}

	/**
	 * Transport storage linked to the operated vehicle, even while temporarily offboard but still in
	 * control of that vehicle (zone browse).
	 */
	get transportStorage(): Storage | undefined {
		return this.operates?.storage
	}

	personalGoodAvailable(goodType: GoodType): number {
		return Math.max(0, this.personalInventory[goodType] ?? 0)
	}

	addPersonalGood(goodType: GoodType, quantity: number = 1): number {
		if (quantity <= 0) return 0
		this.personalInventory[goodType] = this.personalGoodAvailable(goodType) + quantity
		return quantity
	}

	removePersonalGood(goodType: GoodType, quantity: number = 1): number {
		if (quantity <= 0) return 0
		const current = this.personalGoodAvailable(goodType)
		const removed = Math.min(current, quantity)
		if (removed <= 0) return 0
		const next = current - removed
		if (next > 0) this.personalInventory[goodType] = next
		else delete this.personalInventory[goodType]
		return removed
	}

	bestPersonalFood(): GoodType | undefined {
		let best: { good: GoodType; strength: number } | undefined
		for (const [goodType, quantity] of Object.entries(this.personalInventory) as [
			GoodType,
			number,
		][]) {
			if (!quantity || quantity <= 0) continue
			const definition = goodsCatalog[goodType]
			const strength =
				definition && 'satiationStrength' in definition ? definition.satiationStrength : 0
			if (strength > 0 && (!best || strength > best.strength)) {
				best = { good: goodType, strength }
			}
		}
		return best?.good
	}

	/**
	 * Resolves {@link carry} and asserts it is present. Use in code paths that only make sense on
	 * an operated vehicle (line freight load/unload/provide, gate drops, etc.).
	 */
	requireActiveTransportStorage(): Storage {
		const s = this.carry
		assert(s, `${this.name}: active transport storage requires driving with an operated vehicle`)
		return s
	}

	/**
	 * Resolves {@link transportStorage}. Unlike {@link requireActiveTransportStorage}, this also
	 * works while stepped off but still controlling the same vehicle during a zone browse transfer.
	 */
	requireTransportStorage(): Storage {
		const s = this.transportStorage
		assert(s, `${this.name}: transport storage requires an operated vehicle`)
		return s
	}

	/** Engine-rules `transferTime` for grab/drop durations (operated world vehicle when driving). */
	get freightTransferTime(): number {
		if (this.operates) {
			return vehicleRules[this.operates.vehicleType as keyof typeof vehicleRules].transferTime
		}
		/** Walking grab/drop step duration when not operating a line vehicle. */
		return 1.5
	}

	/** Applied to tile walk duration in `WalkFunctions.moveTo` when driving (wheelbarrow > 1 => slower). */
	get mobilityMultiplier(): number {
		if (!this.driving || !this.operates) return 1
		return vehicleRules[this.operates.vehicleType as keyof typeof vehicleRules].walkTime
	}
}

/**
 * Serialize characters to the index-based format, resolving object references
 * through the central {@link SaveIndexes}.
 *
 * @param characters Ordered array of all characters (array position = identity).
 * @param indexes    Central object ↔ index stores for this save pass.
 */
export function serializeCharacters(
	characters: readonly Character[],
	indexes: SaveIndexes
): SerializedCharacter[] {
	return characters.map((character) => ({
		name: character.name,
		position: character.position,
		stats: {
			hunger: character.hunger,
			fatigue: character.fatigue,
			tiredness: character.tiredness,
		},
		personalInventory: { ...character.personalInventory },
		assignedAlveolus: character.assignedAlveolus
			? {
					q: (character.assignedAlveolus.tile.position as any).q,
					r: (character.assignedAlveolus.tile.position as any).r,
				}
			: undefined,
		operates: character.operates ? indexes.vehicles.toIndex(character.operates) : undefined,
		driving: character.driving,
		scripts: (character as any).getScriptState(indexes),
		...(isWatched(character) ? { watched: true } : {}),
	}))
}

/**
 * Deserialize characters from the index-based format. Only materializes the
 * character itself; the `operates` vehicle back-link is wired by the caller after
 * vehicles are registered (see {@link Game.loadGameData}).
 *
 * @param indexes Optional save indexes for resolving game-object references inside
 *   a character's script state (`scripts`). Passed through to script-state revival.
 */
export function deserializeCharacters(
	game: Game,
	rows: readonly SerializedCharacter[],
	indexes?: SaveIndexes
): Character[] {
	return game.withObjectRegistrationBatch(() =>
		rows.map((row) => {
			const coord = toAxialCoord(row.position)
			const char = new Character(game, row.name, coord ?? { q: 0, r: 0 })
			char.hunger = row.stats.hunger
			char.fatigue = row.stats.fatigue
			char.tiredness = row.stats.tiredness
			const personalInventory = row.personalInventory
			if (personalInventory && typeof personalInventory === 'object') {
				for (const [goodType, quantity] of Object.entries(personalInventory) as [
					GoodType,
					number,
				][]) {
					if (!(goodType in goodsCatalog) || typeof quantity !== 'number' || quantity <= 0) continue
					char.personalInventory[goodType] = quantity
				}
			}
			if (row.assignedAlveolus) {
				const tile = game.hex.getTile(row.assignedAlveolus)
				if (tile?.content && 'hive' in tile.content) {
					char.assignedAlveolus = tile.content as Alveolus
					// The save stores only the one-way `assignedAlveolus` reference; recreate the
					// reciprocal `alveolus.assignedWorker` single-slot link from it (no reciprocal
					// field in the save format — it is derivable).
					;(tile.content as Alveolus).assignedWorker = char
				}
			}
			if (row.scripts) {
				;(char as any).restoreScriptState(row.scripts, indexes)
			}
			if (row.watched) watch(char)
			return char
		})
	)
}

gameIsaTypes.character = (value: any) => {
	return value instanceof Character
}
