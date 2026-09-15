import { goods as goodsCatalog } from 'engine-rules'
import { effect } from 'mutts'
import type { LooseGood } from 'ssh/board/looseGoods'
import type { Tile } from 'ssh/board/tile'
import { Commitment, type SerializedCommitment } from 'ssh/commitment'
import type { Game } from 'ssh/game/game'
import type { GameObject } from 'ssh/game/object'
import type { Character } from 'ssh/population/character'
import type { Storage } from 'ssh/storage'
import type { GoodType } from 'ssh/types'
import { casing } from 'ssh/utils'
import type { Clocked } from 'ssh/utils/clock'
import { axialDistance, type Position, type Positioned } from 'ssh/utils/position'
import { activityDurations, needUpdate } from '../../../assets/constants'
import { assert, traces } from '../dev/debug.ts'

import type { ScriptedObject } from './object'
import { lerp } from './utils'

export interface SerializedStep extends SerializedCommitment {
	type: string
	[key: string]: any
}

export type TextKeyParams = Readonly<Record<string, string | number | boolean | undefined>>

export interface TextKey {
	readonly key: string
	readonly params?: TextKeyParams
}

/** Role of a game object linked to a step's current activity (character info widget). */
export type StepActionObjectRole =
	| 'target'
	| 'blocker'
	| 'goal'
	| 'provider'
	| 'demander'
	| 'source'
	| 'destination'

/** A game object participating in a step, with its semantic role. Engine stays UI-agnostic. */
export interface StepActionObject {
	readonly role: StepActionObjectRole
	readonly object: GameObject
}

//#region Abstracts

export abstract class ASingleStep extends Commitment implements Clocked {
	/**
	 * When true, fulfilling successfully makes `tick(dt)` return the full `dt` (no partial consumption).
	 * Another instance of the same kind may legitimately follow in the same frame (e.g. a new queue wait).
	 */
	static readonly fullRemainingOnComplete: boolean = false

	/** Called after complete() + fulfill(). Wires step → character.nextStep(). */
	onComplete?: () => void

	// ── Clocked implementation ──────────────────────────────────────────

	/** Set by beginStep() when scheduled. Provides access to game.clock. */
	game!: Game

	get remainingDs(): number {
		return this.game.clock.serializeTime(this as unknown as Clocked) ?? 0
	}

	abstract progress(ds: number): void

	complete(): undefined {
		if (this.ended === true || typeof this.ended === 'string') return undefined
		this.fulfill()
		this.onComplete?.()
		return undefined
	}

	// ── Existing API ────────────────────────────────────────────────────

	get description(): string | false {
		return casing(this.constructor.name).transform((terms) => {
			const lastTerm = terms.pop()
			assert(lastTerm === 'Step', `${this.constructor.name} does not end with "Step"`)
			return terms
		}).kebab
	}

	get descriptionKey(): TextKey | undefined {
		const description = this.description
		return description ? { key: description } : undefined
	}

	/**
	 * Game objects participating in this step, with their semantic role.
	 * UI layers (character info widget) render these as clickable links.
	 * Defaults to `[]` — subclasses override to expose their objects.
	 */
	get actionObjects(): readonly StepActionObject[] {
		return []
	}

	/**
	 * Called each frame to update the step.
	 * @deprecated Use progress(ds) + complete() via the Clock instead.
	 * @returns Time remaining after finishing the step, or undefined if the step is not yet finished
	 */
	tick(dt: number): number | undefined {
		if (dt === 0) return undefined
		this.progress(dt)
		// Off-clock steps (QueueStep, WaitForPredicateStep) may complete during progress.
		if (this.ended === true || typeof this.ended === 'string') {
			return stepPassesFullRemainingOnComplete(this.constructor) ? dt : 0
		}
		return undefined
	}
	abstract readonly type: Ssh.ActivityType

	static deserialize(
		game: Game,
		character: Character,
		data: SerializedStep
	): ASingleStep | undefined {
		switch (data.type) {
			case 'QueueStep': {
				// Re-attempt the move to join the queue
				const step = game.hex.moveCharacter(character, data.target)
				if (step && data.passed) step.pass()
				return step
			}
			case 'MoveToStep': {
				const step = new MoveToStep(
					data.duration,
					character,
					data.to,
					data.activityType,
					data.givenDescription,
					data.givenDescriptionKey
				)
				step.evolution = data.evolution
				// Bypass readonly check for restoration
				;(step as any).from = data.from
				step.lerp(step.from) // Restore initial position state if needed
				return step
			}
			case 'MultiMoveStep': {
				// Assumption: movements are relative to the character or solvable
				// For now, we only support character-centric MultiMoveStep for serialization correctness
				// If `who` is not the character, this might break.
				// However, standard usage usually implies character self-movement.
				const movements = (data.movements as any[]).map((m) => ({
					...m,
					who: character, // Force bind to character for now as we don't serialize 'who' reference
				}))
				const step = new MultiMoveStep(
					data.duration,
					movements,
					data.activityType,
					data.givenDescription,
					undefined,
					false,
					false,
					data.givenDescriptionKey
				)
				step.evolution = data.evolution
				return step
			}
			case 'DurationStep': {
				const step = new DurationStep(
					data.duration,
					data.activityType,
					data.givenDescription,
					data.givenDescriptionKey
				)
				step.evolution = data.evolution
				return step
			}
			case 'WaitForPredicateStep':
				// Predicates are closures and hard to serialize.
				// Fallback: Return undefined to skip this step, character becomes idle/decides again.
				return undefined
			case 'EatStep': {
				// World-sourced eating cannot be faithfully restored without the consumed good reference.
				traces.script(character).warn?.('[EatStep] deserialize skipped (world eat sources not serialized)')
				return undefined
			}
			case 'PonderingStep': {
				const step = new PonderingStep(character, data.duration)
				step.evolution = data.evolution
				return step
			}
			default:
				traces.script(character).warn?.(`Unknown step type for deserialization: ${data.type}`)
				return undefined
		}
	}
}

/** Used by scripted object update: skip "useless same-kind step" when completion always passes full dt through. */
export function stepPassesFullRemainingOnComplete(ctor: Function): boolean {
	return (ctor as { fullRemainingOnComplete?: boolean }).fullRemainingOnComplete === true
}

function stepEnded(step: ASingleStep): boolean {
	return step.ended === true || typeof step.ended === 'string'
}

export class QueueStep<Entity extends ScriptedObject> extends ASingleStep {
	static override readonly fullRemainingOnComplete = true

	get type() {
		return 'idle' as const
	}
	// TODO: marche à droite: Make sure characters passing each another - when a character waits to enter a tile not to overcrowd it, and another comes in the opposite way so they can exchange tiles, that they don't step on each another and walk on the right side of the border.
	// Note: this is to be done really later, and left/right could be configurable
	/** Set when this waiter reaches the front of its queue (or is explicitly passed). */
	passed = false
	constructor(
		readonly waiter: Entity,
		private readonly queue: Entity[],
		public target: Positioned
	) {
		super('queue')
		queue.push(waiter)
		const waiting = effect`queue.wait`(() => {
			if (queue[0] === waiter) {
				this.passed = true
				// Only fulfill — don't chain nextStep() here.
				// Chaining happens when complete() is called externally
				// (e.g., from clock.pause or by the caller).
				this.fulfill()
				waiting()
			}
		})
	}
	pass() {
		this.passed = true
		this.fulfill()
	}
	/**
	 * Current front occupant blocking this waiter, or `undefined` when at the
	 * front (or the queue drained). Reads the live occupancy array so the UI
	 * always sees the current blocker as the queue evolves.
	 */
	get blocker(): Entity | undefined {
		const front = this.queue[0]
		return front === undefined || front === this.waiter ? undefined : front
	}
	/** Zero-based position in the queue (`0` = front). `-1` when no longer queued. */
	get queuePosition(): number {
		return this.queue.indexOf(this.waiter)
	}
	override get actionObjects(): readonly StepActionObject[] {
		const blocker = this.blocker
		// Occupancy tracks `Character[]` only today, so the blocker is always
		// a character; `Entity extends ScriptedObject extends GameObject`.
		if (blocker) return [{ role: 'blocker', object: blocker }]
		return []
	}
	progress(_ds: number): void {
		// Externally resolved: if already fulfilled, trigger chain exactly once.
		// The clock calls progress() on off-clock entries every advance(); without
		// this guard, onComplete would re-fire on every tick, resuming the script
		// while a later step is still evolving.
		if ((this.ended === true || typeof this.ended === 'string') && this.onComplete) {
			const cb = this.onComplete
			this.onComplete = undefined
			cb()
		}
	}
	complete(): undefined {
		if (!this.passed) this.passed = true
		if (this.ended !== true) this.fulfill()
		this.onComplete?.()
		return undefined
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'QueueStep',
			target: this.target,
			passed: this.passed,
		}
	}
}

export abstract class AEvolutionStep extends ASingleStep {
	constructor(
		public readonly duration: number,
		label: string
	) {
		if (duration <= 0) debugger
		super(label)
	}
	evolution = 0
	evolve(_evolution: number, _dt: number): void {}

	/** Advance visual state without completing. Clamps evolution to avoid overshoot. */
	progress(ds: number): void {
		if (ds <= 0) return
		const newEvolution = Math.min(1, this.evolution + ds / this.duration)
		this.evolve(newEvolution, (newEvolution - this.evolution) / this.duration)
		this.evolution = newEvolution
	}

	/** Write definitive state and fulfill. */
	complete(): undefined {
		this.evolve(1, (1 - this.evolution) / this.duration)
		this.evolution = 1
		return super.complete()
	}

	/** @deprecated Use progress(ds) + complete() via the Clock instead. */
	tick(dt: number): number | undefined {
		if (dt === 0) return undefined
		this.evolution += dt / this.duration
		if (this.evolution >= 1) {
			this.evolve(1, this.evolution - 1)
			this.fulfill()
			return (this.evolution - 1) * this.duration
		} else this.evolve(this.evolution, dt / this.duration)
	}
}

export abstract class ALerpStep<T extends number | Positioned> extends AEvolutionStep {
	constructor(
		duration: number,
		label: string,
		public readonly from: T,
		public readonly to: T
	) {
		super(duration, label)
	}
	abstract lerp(value: T): void
	evolve(evolution: number): void {
		this.lerp(lerp(this.from, this.to, evolution))
	}
}

function axialDistanceBetween(a: Positioned, b: Positioned): number {
	return axialDistance(a, b)
}

function assertStepVelocityWithinBudget(
	label: string,
	from: Positioned,
	to: Positioned,
	before: Positioned,
	after: Positioned,
	duration: number,
	consumedDt: number
) {
	const totalDistance = axialDistanceBetween(from, to)
	if (totalDistance <= 0 || duration <= 0 || consumedDt <= 0) return
	const browsedDistance = axialDistanceBetween(before, after)
	const maxDistance = (totalDistance / duration) * consumedDt * 2
	assert(
		browsedDistance <= maxDistance + 1e-6,
		`${label}: moved ${browsedDistance.toFixed(3)} in ${consumedDt.toFixed(3)}s, exceeding twice max velocity (${maxDistance.toFixed(3)})`
	)
}

//#endregion
//#region Commons
export class MoveToStep extends ALerpStep<Positioned> {
	get description(): string | false {
		return this.givenDescription ?? super.description
	}
	override get descriptionKey(): TextKey | undefined {
		return this.givenDescriptionKey ?? super.descriptionKey
	}
	constructor(
		duration: number,
		readonly who: { position: Position },
		to: Positioned,
		readonly type: Ssh.ActivityType = 'walk',
		readonly givenDescription?: string,
		readonly givenDescriptionKey?: TextKey
	) {
		super(duration, givenDescription ?? 'move-to', who.position, to)
	}
	/**
	 * Destination as a linkable object when it resolves to a board tile.
	 * `to` is a bare coord (same pattern as `QueueStep.target`); the browser
	 * resolver turns it into a `Tile` link. Exposed here as a coord so the
	 * engine stays UI-agnostic and serialization-safe.
	 */
	get destinationCoord(): Positioned {
		return this.to
	}
	override tick(dt: number): number | undefined {
		// @deprecated — use progress(ds) + complete() via Clock instead
		const before = { ...this.who.position }
		const previousEvolution = this.evolution
		const consumedDt = Math.max(0, Math.min(dt, (1 - previousEvolution) * this.duration))
		const remaining = super.tick(dt)
		assertStepVelocityWithinBudget(
			this.givenDescription ?? 'move-to',
			this.from,
			this.to,
			before,
			this.who.position,
			this.duration,
			consumedDt
		)
		return remaining
	}
	override progress(ds: number): void {
		// Velocity assertion removed — the clock controls ds granularity,
		// and hex rounding makes fractional axial distances unreliable for
		// per-pixel boundary-crossing checks.
		super.progress(ds)
	}
	lerp(position: Positioned): void {
		this.who.position = 'position' in position ? position.position : position
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'MoveToStep',
			duration: this.duration,
			evolution: this.evolution,
			to: this.to,
			from: this.from,
			activityType: this.type,
			givenDescription: this.givenDescription,
			givenDescriptionKey: this.givenDescriptionKey,
		}
	}
}

export class MultiMoveStep extends AEvolutionStep {
	private firstTickDeferred = false
	get description(): string | false {
		return this.givenDescription ?? super.description
	}
	override get descriptionKey(): TextKey | undefined {
		return this.givenDescriptionKey ?? super.descriptionKey
	}
	constructor(
		duration: number,
		readonly movements: Array<{
			who: { position: Position }
			from?: Position
			to: Positioned
		}>,
		readonly type: Ssh.ActivityType = 'work',
		readonly givenDescription?: string,
		private readonly beforeEvolve?: () => void,
		private readonly deferFirstTick = false,
		private readonly fulfillBeforeFinalEvolve = false,
		readonly givenDescriptionKey?: TextKey,
		/**
		 * Convey endpoints for the widget: provider/demander alveoli (or docked
		 * vehicle docks) plus the carried good. Live refs, never serialized —
		 * same pattern as `DurationStep.actionTarget`.
		 */
		readonly conveyParties?: {
			readonly provider?: GameObject
			readonly demander?: GameObject
			readonly goodType?: GoodType
		}
	) {
		super(duration, givenDescription ?? 'multi-move')
		// Capture the starting positions at construction time
		for (const movement of this.movements) {
			movement.from ??= { ...movement.who.position }
		}
	}
	override get actionObjects(): readonly StepActionObject[] {
		const parties = this.conveyParties
		if (!parties) return []
		const out: StepActionObject[] = []
		if (parties.provider) out.push({ role: 'provider', object: parties.provider })
		if (parties.demander) out.push({ role: 'demander', object: parties.demander })
		return out
	}
	override tick(dt: number): number | undefined {
		if (stepEnded(this)) return 0
		if (this.deferFirstTick && !this.firstTickDeferred && this.evolution === 0) {
			this.firstTickDeferred = true
			return undefined
		}
		const before = this.movements.map((movement) => ({ ...movement.who.position }))
		const previousEvolution = this.evolution
		const consumedDt = Math.max(0, Math.min(dt, (1 - previousEvolution) * this.duration))
		if (this.fulfillBeforeFinalEvolve && dt !== 0) {
			this.evolution += dt / this.duration
			if (this.evolution >= 1) {
				this.beforeEvolve?.()
				if (stepEnded(this)) {
					return (this.evolution - 1) * this.duration
				}
				this.fulfill()
				this.assertVelocityBudgets(before, consumedDt)
				return (this.evolution - 1) * this.duration
			}
			this.evolve(this.evolution)
			this.assertVelocityBudgets(before, consumedDt)
			if (stepEnded(this)) return 0
			return undefined
		}
		const remaining = super.tick(dt)
		this.assertVelocityBudgets(before, consumedDt)
		if (remaining === undefined && stepEnded(this)) return 0
		return remaining
	}
	private assertVelocityBudgets(before: Positioned[], consumedDt: number): void {
		for (const [index, movement] of this.movements.entries()) {
			const startPoint = this.evolution === 0 ? movement.from! : before[index]!
			const endPoint = movement.who.position
			if (consumedDt <= 0 || !startPoint || !endPoint) continue
			const totalDistance = axialDistanceBetween(movement.from!, movement.to)
			if (totalDistance <= 0) continue
			const expectedMaxDistance = (totalDistance / this.duration) * consumedDt * 2
			const movedDistance = axialDistanceBetween(startPoint, endPoint)
			if (movedDistance > expectedMaxDistance + 1e-6) {
				traces.position(this.movements[0]?.who ?? this).warn?.(
					`[steps] ${this.givenDescription ?? 'multi-move'} moved ${movedDistance.toFixed(3)} in ${consumedDt.toFixed(3)}s, expected <= ${expectedMaxDistance.toFixed(3)}`
				)
			}
		}
	}
	evolve(evolution: number): void {
		this.beforeEvolve?.()
		if (this.ended === true || typeof this.ended === 'string') return
		// Lerp each movement independently
		for (const movement of this.movements) {
			movement.who.position = lerp(movement.from!, movement.to, evolution) as Position
		}
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'MultiMoveStep',
			duration: this.duration,
			evolution: this.evolution,
			movements: this.movements.map((m) => ({
				from: m.from,
				to: m.to,
				// omit 'who' as it's runtime ref
			})),
			activityType: this.type,
			givenDescription: this.givenDescription,
			givenDescriptionKey: this.givenDescriptionKey,
		}
	}
}

export class DurationStep extends AEvolutionStep {
	get description(): string | false {
		return this.givenDescription
	}
	override get descriptionKey(): TextKey | undefined {
		return this.givenDescriptionKey ?? super.descriptionKey
	}
	constructor(
		duration: number,
		readonly type: Ssh.ActivityType,
		readonly givenDescription: string,
		readonly givenDescriptionKey?: TextKey,
		/**
		 * Optional game object this step acts on (alveolus / work target / …).
		 * Stored as a live ref at runtime; serialized as coords/ids by callers
		 * that need save/load fidelity (see `QueueStep` pattern).
		 */
		readonly actionTarget?: GameObject
	) {
		super(duration, givenDescription)
	}
	override get actionObjects(): readonly StepActionObject[] {
		return this.actionTarget ? [{ role: 'goal', object: this.actionTarget }] : []
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'DurationStep',
			duration: this.duration,
			evolution: this.evolution,
			activityType: this.type,
			givenDescription: this.givenDescription,
			givenDescriptionKey: this.givenDescriptionKey,
			// `actionTarget` is a live ref — never serialized (re-resolved by callers).
		}
	}
}

export class WaitForPredicateStep extends ASingleStep {
	static override readonly fullRemainingOnComplete = true

	get type() {
		return 'idle' as const
	}
	private passed = false
	constructor(
		readonly descriptionText: string,
		private readonly predicate: () => boolean,
		readonly descriptionTextKey?: TextKey,
		/**
		 * Explicit linkable objects for the widget. Predicates close over
		 * arbitrary state the step cannot introspect, so callers that revive
		 * this step must pass the objects to display.
		 */
		readonly actionObjectsList: readonly StepActionObject[] = []
	) {
		super(descriptionText)
	}
	get description(): string | false {
		return this.descriptionText
	}
	override get descriptionKey(): TextKey | undefined {
		return this.descriptionTextKey ?? super.descriptionKey
	}
	override get actionObjects(): readonly StepActionObject[] {
		return this.actionObjectsList
	}
	progress(_ds: number): void {
		if (!this.passed && this.predicate()) {
			this.passed = true
			this.complete()
		}
	}
	complete(): undefined {
		if (this.ended !== true) {
			this.fulfill()
		}
		this.onComplete?.()
		return undefined
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'WaitForPredicateStep',
			descriptionText: this.descriptionText,
		}
	}
}

//#endregion
//#region self-care

/** Eat from loose goods or tile storage (not character carry). Food is committed at step start. */
export type EatWorldSource =
	| { kind: 'loose'; looseGood: LooseGood }
	| { kind: 'storage'; storage: Storage }
	| { kind: 'personal' }

/**
 * Tile owning a storage, when the storage belongs to a tile content.
 * Storages are owned by `TileContent` (alveoli, shells, …) which always know
 * their tile — resolve via the `ownerTile` backlink (O(1)), falling back to a
 * board scan for storages created before the backlink existed.
 * Returns `undefined` for vehicle/character-carry storages (no board tile).
 */
function storageTile(storage: Storage, character: Character): Tile | undefined {
	if (storage.ownerTile && !storage.ownerTile.destroyed) return storage.ownerTile
	for (const tile of character.game.hex.tiles) {
		if (tile.content?.storage === storage) {
			storage.ownerTile ??= tile
			return tile
		}
	}
	return undefined
}

export class EatStep extends AEvolutionStep {
	get type() {
		return 'eat' as const
	}
	private readonly satiationStrength: number
	private lastEvolution = 0
	constructor(
		readonly character: Character,
		readonly food: GoodType,
		readonly source: EatWorldSource
	) {
		super(activityDurations.eating, 'eat')
		assert('satiationStrength' in goodsCatalog[food], `Food ${food} has no satiation strength`)
		this.satiationStrength = goodsCatalog[food].satiationStrength as number
		if (source.kind === 'loose') {
			const commitment = new Commitment(`eat.loose.${food}`)
			const result = source.looseGood.allocate(commitment)
			if (result !== undefined) {
				traces.script(this.character).error?.(`[EatStep] Failed to allocate loose good: ${result}`)
				return
			}
			commitment.fulfill()
		} else if (source.kind === 'storage') {
			const commitment = new Commitment(`eat.storage.${food}`)
			const result = source.storage.reserve({ [food]: 1 }, commitment)
			if (result !== undefined) {
				traces.script(this.character).error?.(`[EatStep] Failed to reserve storage: ${result}`)
				return
			}
			commitment.fulfill()
		} else {
			const removed = character.removePersonalGood(food, 1)
			if (removed < 1) {
				traces.script(this.character).error?.(`[EatStep] Failed to consume personal food: ${food}`)
				return
			}
		}
	}
	evolve(evolution: number): void {
		const delta = Math.max(0, evolution - this.lastEvolution)
		this.lastEvolution = evolution
		this.character.hunger = needUpdate(this.character.hunger, -1, this.satiationStrength * delta)
	}
	/**
	 * Food source as a linkable object. `personal` carry has no board object,
	 * so only world sources resolve: loose goods link their tile, storages link
	 * the storage's tile when the storage belongs to a tile content.
	 */
	override get actionObjects(): readonly StepActionObject[] {
		const source = this.source
		if (source.kind === 'loose') {
			const tile = this.character.game.hex.getTile(source.looseGood.position)
			if (tile) return [{ role: 'source', object: tile }]
			return []
		}
		if (source.kind === 'storage') {
			const tile = storageTile(source.storage, this.character)
			if (tile) return [{ role: 'source', object: tile }]
			return []
		}
		return []
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'EatStep',
			food: this.food,
			evolution: this.evolution,
			duration: this.duration,
		}
	}
}

export class PonderingStep extends AEvolutionStep {
	get type() {
		return 'rest' as const
	}
	constructor(
		readonly character: Character,
		duration?: number
	) {
		super(
			duration ??
				lerp(activityDurations.restMin, activityDurations.restMax, character.game.random()),
			'pondering'
		)
	}
	serialize(): SerializedStep {
		return {
			...super.serialize(),
			type: 'PonderingStep',
			duration: this.duration,
			evolution: this.evolution,
		}
	}
}

//#endregion
