import { defer, inert, reactive } from 'mutts'
import { isConstructionSiteShell } from 'ssh/build-site'
import { debugObjectId } from 'ssh/dev/debug-object-id'
import { traces } from 'ssh/dev/debug'
import type { Game } from 'ssh/game'
import { GameObject } from 'ssh/game/object'
import type { Hive } from 'ssh/hive/hive'
import { QueueStep } from 'ssh/npcs'
import type { Character } from 'ssh/population'
import {
	type AxialCoord,
	axial,
	Derived,
	findBest,
	findNearest,
	findPath,
	findReachable,
	findReachableTargets,
	fromCartesian,
	type NeighborInfo,
	type Positioned,
	type Scoring,
	tileSize,
	toAxialCoord,
} from 'ssh/utils'
import type { Clocked } from 'ssh/utils/clock'
import { AxialKeyMap } from 'ssh/utils/mem'
import { AlveolusGate } from './border/alveolus-gate'
import { TileBorder, type TileBorderContent } from './border/border'
import { Alveolus } from './content/alveolus'
import { BasicDwelling } from './content/basic-dwelling'
import type { TileContent } from './content/content'
import { UnBuiltLand } from './content/unbuilt-land'
import { LooseGoods } from './looseGoods'
import {
	canBuildRoadAcrossBorder,
	ROAD_WALK_TIME_MULTIPLIERS,
	type RoadSegment,
	type RoadType,
} from './roads'
import { Tile } from './tile'
import { isTileCoord } from './tile-coord'
import { ZoneManager } from './zone'

export { isTileCoord } from './tile-coord'

@reactive
export class HexBoard extends GameObject {
	private readonly contents = reactive(new Map<string, TileContent | TileBorderContent>())
	private readonly tileCache = new AxialKeyMap<Tile>()
	private readonly borderCache = new AxialKeyMap<TileBorder>()
	private readonly roadTypes = new AxialKeyMap<RoadType>()
	private readonly occupied = new AxialKeyMap<Character[]>([], () => [])
	private readonly pendingHiveRefresh = new Set<Hive>()
	/** Live hives on this board — the O(hives) index behind `listHives`, maintained at hive create/destroy. */
	private readonly hives = new Set<Hive>()
	/** Live dwellings on this board — O(dwellings) index for home search, maintained in `setTileContent`. */
	private readonly dwellings = new Set<BasicDwelling>()
	private topologyRefreshScheduled = false
	readonly looseGoods: LooseGoods
	readonly zoneManager: ZoneManager

	get tiles(): Tile[] {
		const tiles: Tile[] = []
		for (const item of this.contents.values()) {
			if ('tile' in item) {
				tiles.push((item as TileContent).tile)
			}
		}
		return tiles
	}

	/**
	 * Read-only snapshot of board occupancy for diagnosing "two characters queued
	 * facing each other, no exception" deadlocks. Exposes each occupied tile, the
	 * ordered occupants, and — for every queuer — who it is waiting on and what
	 * step each occupant is running. Pure and side-effect free.
	 */
	queueDiagnostics(): Array<{
		coord: { q: number; r: number }
		occupants: Array<{
			name: string
			uid: string
			step: string
			driving: boolean
		}>
	}> {
		const result: Array<{
			coord: { q: number; r: number }
			occupants: Array<{ name: string; uid: string; step: string; driving: boolean }>
		}> = []
		for (const coord of this.occupied.coords()) {
			const occupation = this.occupied.get(coord)
			if (!occupation?.length) continue
			result.push({
				coord: { q: coord.q, r: coord.r },
				occupants: occupation.map((character) => ({
					name: character.name,
					uid: debugObjectId(character) ?? '',
					step: character.stepExecutor?.constructor.name ?? 'none',
					driving: character.driving,
				})),
			})
		}
		return result
	}

	/**
	 * Self-rescheduling watchdog that periodically classifies every stalled queue
	 * waiter (a `QueueStep` that has not been `pass()`ed within one scan interval)
	 * so a waiting circle — or a "front occupant is free but the pass event never
	 * fired" regression — surfaces on `traces.queue` instead of only via a manual
	 * `queueDiagnostics()` dump.
	 *
	 * Three diagnoses are distinguished per waiter:
	 * - `waiting-on`      — the front occupant of the target tile is still active
	 *                       (a real, non-empty occupation the waiter is legitimately behind).
	 * - `free-front`      — the waiter is at the FRONT of its queue (`passed` should
	 *                       already be true) but its `QueueStep` has not completed:
	 *                       the pass/front event failed to fire. This is a bug, not a wait.
	 * - `orphaned`        — the waiter's target tile has no tracked occupation at all.
	 */
	private readonly queueWatchdog!: Clocked

	*tilesAround(center: Positioned, radius: number): Generator<Tile> {
		const centerCoord = toAxialCoord(center)
		if (!centerCoord) return
		const roundedCenter = axial.round(centerCoord)
		const tileRadius = Math.max(0, Math.floor(radius))
		for (const coord of axial.allTiles(roundedCenter, tileRadius)) {
			const content = this.contents.get(axial.key(coord))
			const tile = content && 'tile' in content ? content.tile : this.tileCache.get(coord)
			if (tile) yield tile
		}
	}

	constructor(public game: Game) {
		super(game)
		this.looseGoods = new LooseGoods(game)
		this.zoneManager = new ZoneManager()
		const board = this
		this.queueWatchdog = {
			game: this.game,
			get remainingDs() {
				return 0
			},
			progress() {},
			complete() {
				if (board.destroyed) return undefined
				board.scanQueueWaiters()
				board.game.clock.begin(board.queueWatchdog, 0.5)
				return undefined
			},
		}
		this.game.clock.begin(this.queueWatchdog, 0.5)
	}

	/**
	 * Classifies every character currently blocked on a `QueueStep` and reports
	 * the abnormal cases on `traces.queue`. See {@link queueWatchdog} for the
	 * three diagnoses. A `waiting-on` case is normal and only reported at `log`
	 * level (disabled by default); `free-front` and `orphaned` are bugs and are
	 * emitted at `warn` so test diagnostics fail on them.
	 */
	private scanQueueWaiters(): void {
		if (this.destroyed) return
		for (const coord of this.occupied.coords()) {
			const occupation = this.occupied.get(coord)
			if (!occupation?.length) continue
			for (let i = 0; i < occupation.length; i++) {
				const character = occupation[i]!
				const step = character.stepExecutor
				if (!(step instanceof QueueStep)) continue
				const targetCoord = toAxialCoord(step.target)
				const targetOccupants = targetCoord
					? (this.occupied.get(targetCoord) ?? [])
					: []
				const front = targetOccupants[0]

				if (front === undefined) {
					traces.queue.warn?.('queue.waiter.orphaned', {
						waiter: character.name,
						waiterUid: debugObjectId(character) ?? '',
						waitingAt: { q: coord.q, r: coord.r },
						targetCoord,
					})
					continue
				}

				if (front === character) {
					// At the front of the target's queue but still queued. If `passed`
					// is already true, the pass/fulfill event fired and `progress()` is
					// about to fire `onComplete` — a transient (the watchdog scanned in
					// the window between fulfill and completion), not a bug. Only warn
					// when `passed` is still false: the front event genuinely never fired.
					if (!step.passed) {
						traces.queue.warn?.('queue.waiter.free-front', {
							waiter: character.name,
							waiterUid: debugObjectId(character) ?? '',
							targetCoord,
							passed: step.passed,
						})
					}
					continue
				}

				// The front occupant is itself queuing — the waiter is blocked behind
				// a waiting chain. If that chain eventually cycles back to this waiter,
				// this is a true head-on circular wait; even without a full cycle, a
				// queue-behind-a-queuer is suspicious enough to surface at warn.
				if (front.stepExecutor instanceof QueueStep) {
					traces.queue.warn?.('queue.waiter.blocked-by-queuer', {
						waiter: character.name,
						waiterUid: debugObjectId(character) ?? '',
						waitingOn: front.name,
						waitingOnUid: debugObjectId(front) ?? '',
						frontTarget: toAxialCoord(front.stepExecutor.target),
						targetCoord,
					})
					continue
				}

				traces.queue.log?.('queue.waiter.waiting-on', {
					waiter: character.name,
					waiterUid: debugObjectId(character) ?? '',
					waitingOn: front.name,
					waitingOnUid: debugObjectId(front) ?? '',
					frontStep: front.stepExecutor?.constructor.name ?? 'none',
					frontDriving: front.driving,
					targetCoord,
				})
			}
		}
	}

	hitTest(worldX: number, worldY: number, selectedAction?: string): any {
		const coord = axial.round(fromCartesian({ x: worldX, y: worldY }, tileSize))
		const tile = this.getTile(coord)
		if (!tile) return false
		if (selectedAction && !tile.canInteract(selectedAction)) {
			return false
		}
		return tile
	}

	inBound(coord: Positioned): boolean {
		const ax = toAxialCoord(coord)
		if (!ax) return false
		return true
	}
	getTileContent(ref: Positioned): TileContent | undefined {
		const coord = toAxialCoord(ref)
		if (!coord || !isTileCoord(coord)) return undefined
		return this.contents.get(axial.key(coord)) as TileContent | undefined
	}

	setTileContent(ref: Positioned, content: TileContent | undefined) {
		const coord = toAxialCoord(ref)
		if (!coord || !isTileCoord(coord)) return
		const oldContent = this.contents.get(axial.key(coord)) as TileContent | undefined
		const changedGroundSemantics =
			!!oldContent &&
			!!content &&
			oldContent instanceof UnBuiltLand !== content instanceof UnBuiltLand
		if (!content) this.contents.delete(axial.key(coord))
		else this.contents.set(axial.key(coord), content)
		// Maintain the O(dwellings) home-search index alongside the content map.
		if (oldContent instanceof BasicDwelling) this.dwellings.delete(oldContent)
		if (content instanceof BasicDwelling) this.dwellings.add(content)
		// Any content swap can change `isBlockingSpace` / `effectiveWalkTime`, which are the flood's
		// first-order inputs. Bump the transit revision so cached reachability is not stale.
		if (oldContent !== content) this.game.invalidateTransit('content')
		if (oldContent && oldContent !== content) {
			if (oldContent instanceof Alveolus) {
				oldContent.hive.detachAlveolusForRefresh(oldContent)
				this.markHiveTopologyDirty(oldContent.hive)
			}
			oldContent.destroy()
		}
		// Construction shells (BuildAlveolus/BuildDwelling) are convey endpoints even
		// though they are not `Alveolus` (and therefore never run the hive attach path).
		// Wire gates to neighboring alveoli so hive convey can route to/from the shell.
		if (content && isConstructionSiteShell(content)) {
			this.wireConstructionSiteGates(content.tile)
		}
		// If a tile content is set programmatically post-generation, mark tile dirty
		const tile = content?.tile ?? (coord ? this.getTile(coord) : undefined)
		if (tile) tile.asGenerated = false
		if (tile) this.game.enqueueInteractiveChange(tile)
		if (changedGroundSemantics) {
			this.game.notifyGroundSemanticsChanged(coord)
		}
	}

	private wireConstructionSiteGates(tile: Tile) {
		for (const surrounding of tile.surroundings) {
			if (!(surrounding.tile instanceof Alveolus)) continue
			if (surrounding.border.content instanceof AlveolusGate) continue
			surrounding.border.content = new AlveolusGate(surrounding.border)
		}
	}

	markHiveTopologyDirty(hive: Hive | undefined) {
		if (!hive || hive.isDestroyed) return
		hive.markTopologyRefreshPending()
		this.pendingHiveRefresh.add(hive)
		if (this.topologyRefreshScheduled) return
		this.topologyRefreshScheduled = true
		defer(() => {
			this.topologyRefreshScheduled = false
			this.flushHiveTopologyRefresh()
		})
	}

	/** Register a live hive on this board (called from {@link Hive}'s constructor). */
	registerHive(hive: Hive): void {
		this.hives.add(hive)
	}

	/** Unregister a hive (called from {@link Hive.destroy}). */
	unregisterHive(hive: Hive): void {
		this.hives.delete(hive)
	}

	/** All live (non-destroyed) hives on this board — O(hives), never a tile walk. */
	listHives(): Hive[] {
		return [...this.hives].filter((hive) => !hive.isDestroyed)
	}

	/** All live dwellings on this board — O(dwellings), never a tile walk. */
	listDwellings(): BasicDwelling[] {
		return [...this.dwellings].filter((dwelling) => !dwelling.destroyed)
	}

	flushHiveTopologyRefresh() {
		if (this.pendingHiveRefresh.size === 0) return
		const pending = new Set(Array.from(this.pendingHiveRefresh).filter((hive) => !hive.isDestroyed))
		this.pendingHiveRefresh.clear()
		if (pending.size === 0) return
		const [anchor] = pending
		anchor.flushTopologyRefreshBatch(pending)
	}

	getTile(ref: Positioned): Tile | undefined {
		const coord = toAxialCoord(ref)
		if (!coord || !isTileCoord(coord)) return undefined
		const content = this.contents.get(axial.key(axial.round(coord))) as TileContent | undefined
		if (content?.tile) {
			this.tileCache.set(coord, content.tile)
			return content.tile
		}
		const cached = this.tileCache.get(coord)
		if (cached) return cached
		if (!this.inBound(coord)) return undefined
		const tile = this.game.withObjectRegistrationBatch(() => new Tile(this, coord))
		this.tileCache.set(coord, tile)
		return tile
	}

	getBorderContent(ref: Positioned): TileBorderContent | undefined {
		const coord = toAxialCoord(ref)
		if (!coord || isTileCoord(coord)) return undefined
		return this.contents.get(axial.key(coord)) as TileBorderContent | undefined
	}
	setBorderContent(ref: Positioned, content?: TileBorderContent) {
		const coord = toAxialCoord(ref)
		if (!coord || isTileCoord(coord)) return
		if (!content) this.contents.delete(axial.key(coord))
		else this.contents.set(axial.key(coord), content)
	}

	getRoadType(ref: Positioned): RoadType | undefined {
		const coord = toAxialCoord(ref)
		if (!coord || isTileCoord(coord)) return undefined
		return this.roadTypes.get(coord)
	}

	/** Set or clear the road type on a border coordinate. Roads intentionally coexist with border content. */
	setRoadType(ref: Positioned, type?: RoadType) {
		const coord = toAxialCoord(ref)
		if (!coord || isTileCoord(coord)) return
		const oldType = this.roadTypes.get(coord)
		if (oldType === type) return
		const border = this.getBorder(coord)
		if (type && border && !canBuildRoadAcrossBorder(border)) return
		if (!type) this.roadTypes.delete(coord)
		else this.roadTypes.set(coord, type)
		// Road topology is a first-order flood input (it can open new reachable paths).
		this.game.invalidateTransit('road')
		this.game.notifyRoadsChanged(
			[border?.tile.a.position, border?.tile.b.position]
				.map((position) => (position ? toAxialCoord(position) : undefined))
				.filter((position): position is AxialCoord => !!position)
		)
	}

	roadSegments(): RoadSegment[] {
		return Array.from(this.roadTypes.entries()).map(([key, type]) => ({
			coord: axial.coord(key),
			type,
		}))
	}

	private roadEffectAvailable(fromTile: AxialCoord, toTile: AxialCoord): boolean {
		const from = this.getTile(fromTile)
		const to = this.getTile(toTile)
		if (from?.isBurdened || to?.isBurdened) return false
		return true
	}

	/** Apply border-road movement bonuses only when moving between adjacent tile centers.
	 *
	 * A road over impassable ground (water) acts as a bridge: the edge is crossable at
	 * normal speed (walkTime 1, no road bonus) — but only on the roaded border.
	 * Water without a road stays Infinity.
	 */
	walkTimeBetween(from: Positioned, to: Positioned, baseWalkTime: number): number {
		const fromCoord = toAxialCoord(from)
		const toCoord = toAxialCoord(to)
		if (!fromCoord || !toCoord) return baseWalkTime
		const fromTile = axial.round(fromCoord)
		const toTile = axial.round(toCoord)
		if (axial.distance(fromTile, toTile) !== 1) {
			return baseWalkTime
		}
		const borderCoord = axial.linear([0.5, fromTile], [0.5, toTile])
		const roadType = this.getRoadType(borderCoord)
		if (!Number.isFinite(baseWalkTime)) {
			// Bridge: road over water is crossable at normal walking speed.
			if (roadType) return 1
			return baseWalkTime
		}
		const multiplier =
			roadType && this.roadEffectAvailable(fromTile, toTile)
				? ROAD_WALK_TIME_MULTIPLIERS[roadType]
				: 1
		return baseWalkTime * multiplier
	}

	reset(): void {
		this.game.withObjectRegistrationBatch(() => {
			for (const content of this.contents.values()) content.destroy()
			this.contents.clear()
			for (const tile of this.tileCache.values()) tile.destroy()
			for (const border of this.borderCache.values()) border.destroy()
			this.tileCache.clear()
			this.borderCache.clear()
			this.roadTypes.clear()
			this.occupied.clear()
			this.hives.clear()
			this.dwellings.clear()
			this.looseGoods.goods.clear()
			this.zoneManager.clear()
		})
		// Contents/roads/terrain all cleared → geometry-derived caches are stale. Bump the transit
		// version (the mutation is the invalidation) rather than resetting a counter.
		this.game.invalidateTransit('reset')
	}

	getBorder(ref: Positioned): TileBorder | undefined {
		const coord = toAxialCoord(ref)
		if (!coord || isTileCoord(coord)) return undefined
		if (!this.inBound(coord)) return undefined
		const content = this.contents.get(axial.key(coord)) as TileBorderContent | undefined
		if (content?.border) {
			this.borderCache.set(coord, content.border)
			return content.border
		}
		const cached = this.borderCache.get(coord)
		if (cached) return cached
		const border = this.game.withObjectRegistrationBatch(() => new TileBorder(this, coord))
		this.borderCache.set(coord, border)
		return border
	}

	/**
	 * Recursively traces the origin of a queue to detect circular dependencies
	 * @param character The character to trace
	 * @param visited Array of characters already visited in this trace
	 * @returns Array of characters forming a circular queue, or null if no circle found
	 */
	private traceQueueOrigin(character: Character, visited: Character[] = []): Character[] | null {
		// If we've already seen this character, we found a circle
		if (visited.includes(character)) {
			// Find the start of the circle by finding where this character appears
			const circleStart = visited.indexOf(character)
			return visited.slice(circleStart)
		}

		// Add current character to visited set
		visited.push(character)

		// Check if this character is queuing
		if (character.stepExecutor instanceof QueueStep) {
			const queueStep = character.stepExecutor
			const target = queueStep.target

			// Find who is currently occupying the target position
			const targetCoord = toAxialCoord(target)
			if (!targetCoord) return null
			const occupied = this.occupied.get(targetCoord!)
			if (occupied && occupied.length > 0) {
				const occupant = occupied[0]
				// If the occupant is also queuing and trying to move somewhere, trace them
				if (occupant.stepExecutor instanceof QueueStep) {
					return this.traceQueueOrigin(occupant, visited)
				}
			}
		}

		// No circle found
		return null
	}

	/**
	 * Releases all characters in a circular queue by clearing their stepExecutors
	 * @param circularQueue Array of characters forming a circular queue
	 */
	private releaseCircularQueue(circularQueue: Character[]): void {
		for (const character of circularQueue) {
			if (character.stepExecutor instanceof QueueStep) {
				character.stepExecutor.pass()
				character.stepExecutor = undefined
			}
		}
	}

	private removeCharacterFromOccupation(
		character: Character,
		preferredCoord?: AxialCoord
	): AxialCoord | undefined {
		const candidates = preferredCoord
			? [
					preferredCoord,
					...Array.from(this.occupied.coords()).filter(
						(coord) => axial.key(coord) !== axial.key(preferredCoord)
					),
				]
			: Array.from(this.occupied.coords())

		for (const coord of candidates) {
			const occupation = this.occupied.get(coord)
			if (!occupation?.length) continue
			const index = occupation.indexOf(character)
			if (index < 0) continue
			occupation.splice(index, 1)
			if (index === 0 && occupation[0]?.stepExecutor instanceof QueueStep) {
				occupation[0].stepExecutor.pass()
			}
			if (!occupation.length) this.occupied.delete(coord)
			return coord
		}

		if (preferredCoord) {
			throw new Error('Character has no tracked board occupation at the expected from coordinate')
		}
		return undefined
	}

	/** Attempts to move a character onto a coordinate. Returns true if successful. */
	moveCharacter(
		character: Character,
		to: Positioned,
		from?: Positioned
	): QueueStep<Character> | undefined {
		const fromCoord = from ? toAxialCoord(from) : undefined
		const toCoord = toAxialCoord(to)
		if (!toCoord) return undefined
		const occupied = this.occupied.get(toCoord!)! /*
		console.trace(character, toCoord.q, toCoord.r)
		if (occupied[0] === character) debugger*/
		if (occupied.includes(character)) return undefined
		if (fromCoord) this.removeCharacterFromOccupation(character, fromCoord)
		if (!occupied.length) {
			occupied.push(character)
			return undefined
		} else {
			// If the character is already the current occupant, we're good (e.g. restoration or idempotent move)
			if (occupied[0] === character) return undefined
			// Before creating a new queue, check for circular dependencies
			const circularQueue = this.traceQueueOrigin(character)
			if (circularQueue) {
				// Release the circular queue instead of adding to it
				this.releaseCircularQueue(circularQueue)
				occupied.push(character)
				return undefined
			}

			return new QueueStep(character, occupied, toCoord!)
		}
	}

	getNeighbors(coord: Positioned): NeighborInfo[] {
		const tile = this.getTile(coord)
		if (!tile) return []
		return this.getWalkNeighborsFromTile(tile)
	}

	getNeighborsForCharacter(coord: Positioned, _character: Character): NeighborInfo[] {
		const tile = this.getTile(coord)
		if (!tile) return []
		return this.getPedestrianTransitNeighborsFromTile(tile)
	}

	getNeighborsForVehicle(coord: Positioned): NeighborInfo[] {
		const tile = this.getTile(coord)
		if (!tile) return []
		return this.memoizedVehicleTransitNeighbors(tile)
	}

	// Per-tile vehicle transit neighbours — a `Derived` over `transitVersion` that yields a fresh Map
	// per geometry. The flood / vehicle A* call this once per node; without a memo each call allocates a
	// fresh 6-element array + 6 objects via `Tile.walkNeighbors`, and re-runs `isBurdened` (O(V)) on
	// every road-adjacent edge. The only non-transit input is `isBurdened` road-nullification (a
	// second-order 0.7× cost nuance, not reachability) — freezing it until the next geometry change is
	// accepted and self-corrects. Lazily constructed so the field initializer doesn't read `this.game`.
	private vehicleNeighborsMemo: Derived<Map<string, NeighborInfo[]>> | undefined

	private memoizedVehicleTransitNeighbors(fromTile: Tile): NeighborInfo[] {
		const fromCoord = toAxialCoord(fromTile.position)
		if (!fromCoord) return []
		if (!this.vehicleNeighborsMemo) {
			this.vehicleNeighborsMemo = new Derived(() => new Map(), [this.game.transitVersion])
		}
		const memo = this.vehicleNeighborsMemo.get()
		const key = axial.key(fromCoord)
		const cached = memo.get(key)
		if (cached) return cached
		const computed = this.getVehicleTransitNeighborsFromTile(fromTile)
		memo.set(key, computed)
		return computed
	}

	private getWalkNeighborsFromTile(fromTile: Tile): NeighborInfo[] {
		const fromCoord = toAxialCoord(fromTile.position)
		if (!fromCoord) return []
		// No roads on the board: `Tile.walkNeighbors` already carries `effectiveWalkTime` (terrain ×
		// river), which is exactly what `walkTimeBetween` returns without a road bonus. Skip the
		// per-edge road lookup + axial math on the common roadless path — this is the hot neighbour
		// getter for every flood / A* search.
		if (this.roadTypes.size === 0) return fromTile.walkNeighbors
		return fromTile.walkNeighbors.map((neighbor) => ({
			coord: neighbor.coord,
			walkTime: this.walkTimeBetween(fromCoord, neighbor.coord, neighbor.walkTime),
		}))
	}

	private getPedestrianTransitNeighborsFromTile(
		fromTile: Tile,
		goalCoord?: AxialCoord
	): NeighborInfo[] {
		return this.getWalkNeighborsFromTile(fromTile).map((neighbor) => {
			if (goalCoord && axial.key(neighbor.coord) === axial.key(goalCoord)) {
				return neighbor
			}
			const neighborTile = this.getTile(neighbor.coord)
			if (neighborTile?.isBlockingSpace) {
				return { ...neighbor, walkTime: Number.POSITIVE_INFINITY }
			}
			return neighbor
		})
	}

	private getVehicleTransitNeighborsFromTile(fromTile: Tile): NeighborInfo[] {
		return this.getWalkNeighborsFromTile(fromTile).map((neighbor) => {
			const neighborTile = this.getTile(neighbor.coord)
			if (neighborTile?.isBlockingSpace) {
				return { ...neighbor, walkTime: Number.POSITIVE_INFINITY }
			}
			return neighbor
		})
	}

	private getPedestrianSearchNeighborsFromTile(
		fromTile: Tile,
		startCoord: AxialCoord,
		isEndpointAllowed: (coord: AxialCoord) => boolean
	): NeighborInfo[] {
		const fromCoord = toAxialCoord(fromTile.position)
		if (fromCoord && axial.key(fromCoord) !== axial.key(startCoord) && fromTile.isBlockingSpace) {
			return []
		}
		return this.getWalkNeighborsFromTile(fromTile).map((neighbor) => {
			const neighborTile = this.getTile(neighbor.coord)
			if (neighborTile?.isBlockingSpace && !isEndpointAllowed(neighbor.coord)) {
				return { ...neighbor, walkTime: Number.POSITIVE_INFINITY }
			}
			return neighbor
		})
	}

	@inert
	findPathForCharacter(
		start: Positioned,
		goal: Positioned,
		_character: Character,
		maxTime: number,
		punctual: boolean = true
	) {
		const goalCoord = toAxialCoord(goal)
		return findPath(
			(c) => {
				const tile = this.getTile(c)
				if (!tile) return []
				return this.getPedestrianTransitNeighborsFromTile(tile, goalCoord)
			},
			start,
			goal,
			maxTime,
			punctual
		)
	}

	@inert
	findPath(start: Positioned, goal: Positioned, maxTime: number, punctual: boolean = true) {
		const goalCoord = toAxialCoord(goal)
		return findPath(
			(c) => {
				const tile = this.getTile(c)
				if (!tile) return []
				return this.getPedestrianTransitNeighborsFromTile(tile, goalCoord)
			},
			start,
			goal,
			maxTime,
			punctual
		)
	}

	@inert
	findPathForVehicle(
		start: Positioned,
		goal: Positioned,
		maxTime: number,
		punctual: boolean = true
	) {
		const goalTile = this.getTile(goal)
		if (goalTile?.isBlockingSpace) return undefined
		const startCoord = toAxialCoord(start)
		const startTileCoord =
			startCoord && !isTileCoord(startCoord)
				? this.vehicleServiceSideTileCoord(startCoord)
				: startCoord
		if (!startTileCoord) return undefined
		const path = findPath(
			(c) => this.getNeighborsForVehicle(c),
			startTileCoord,
			goal,
			maxTime,
			punctual
		)
		if (!path || !startCoord || isTileCoord(startCoord)) return path
		return [startCoord, ...path.filter((coord) => axial.key(coord) !== axial.key(startCoord))]
	}

	@inert
	findPathForVehicleServiceBorder(start: Positioned, target: Positioned, maxTime: number) {
		const targetTile = this.getTile(target)
		if (!targetTile) return undefined
		if (!targetTile.isBlockingSpace) {
			return this.findPathForVehicle(start, targetTile.position, maxTime, true)
		}
		const rawStartCoord = toAxialCoord(start)
		if (!rawStartCoord) return undefined
		let best: { path: AxialCoord[]; cost: number } | undefined
		for (const neighbor of targetTile.neighborTiles) {
			if (neighbor.isBlockingSpace) continue
			const border = targetTile.borderWith(neighbor)
			if (!border) continue
			const borderCoord = toAxialCoord(border.position)!
			if (axial.key(rawStartCoord) === axial.key(borderCoord)) return [borderCoord]
			const neighborCoord = axial.round(toAxialCoord(neighbor.position))
			const startCoord = isTileCoord(rawStartCoord)
				? axial.round(rawStartCoord)
				: (this.vehicleServiceSideTileCoord(rawStartCoord, targetTile.position) ?? rawStartCoord)
			const pathToNeighbor =
				axial.key(startCoord) === axial.key(neighborCoord)
					? [neighborCoord]
					: this.findPathForVehicle(startCoord, neighborCoord, maxTime, true)
			if (!pathToNeighbor) continue
			const servicePath =
				axial.key(pathToNeighbor.at(-1)!) === axial.key(borderCoord)
					? pathToNeighbor
					: [...pathToNeighbor, borderCoord]
			const path = isTileCoord(rawStartCoord) ? servicePath : [rawStartCoord, ...servicePath]
			const cost = path.length
			if (!best || cost < best.cost) best = { path, cost }
		}
		return best?.path
	}

	// Unbounded service-border paths are deterministic per geometry (blocking / walk-time / roads), yet
	// the planner evaluates the same (vehicle → stop) pair once per character per sweep. Cache the
	// unbounded result as a `Derived` over `transitVersion` (fresh Map per geometry) instead of
	// recomputing C×V×stops times. The first-time miss on a genuinely-unreachable target still explores
	// the connected component — but once per geometry, not per character. Lazily constructed so the
	// field initializer doesn't read `this.game`.
	private unboundedServicePathCache: Derived<Map<string, AxialCoord[] | null>> | undefined

	@inert
	findPathForVehicleServiceBorderUnbounded(
		start: Positioned,
		target: Positioned
	): AxialCoord[] | undefined {
		const startCoord = toAxialCoord(start)
		const targetCoord = toAxialCoord(target)
		if (!startCoord || !targetCoord) return undefined
		if (!this.unboundedServicePathCache) {
			this.unboundedServicePathCache = new Derived(() => new Map(), [this.game.transitVersion])
		}
		const entries = this.unboundedServicePathCache.get()
		const key = `${axial.key(startCoord)}|${axial.key(targetCoord)}`
		if (entries.has(key)) return entries.get(key) ?? undefined
		const result = this.findPathForVehicleServiceBorder(start, target, Number.POSITIVE_INFINITY)
		entries.set(key, result ?? null)
		return result
	}

	private vehicleServiceSideTileCoord(
		borderCoord: AxialCoord,
		target?: Positioned
	): AxialCoord | undefined {
		const border = this.getBorder(borderCoord)
		if (!border) return undefined
		const targetCoord = target ? axial.round(toAxialCoord(target)!) : undefined
		const candidates = [border.tile.a, border.tile.b].filter((tile) => {
			if (tile.isBlockingSpace) return false
			if (!targetCoord) return true
			return axial.key(toAxialCoord(tile.position)!) !== axial.key(targetCoord)
		})
		return toAxialCoord((candidates[0] ?? border.tile.a).position)
	}

	@inert
	reachableForCharacter(start: Positioned, character: Character, maxTime: number) {
		return findReachable(
			(c) => this.getNeighborsForCharacter(c, character),
			axial.round(toAxialCoord(start)),
			maxTime
		)
	}

	@inert
	reachableForVehicle(start: Positioned, maxTime: number) {
		return findReachable(
			(c) => this.getNeighborsForVehicle(c),
			axial.round(toAxialCoord(start)),
			maxTime
		)
	}

	/**
	 * Like {@link reachableForVehicle}, but stops once every target has been settled. Cheaper when the
	 * caller only needs reachability for a small, known set of nearby tiles (e.g. a maintenance
	 * candidate ring) rather than the full `maxTime` radius.
	 */
	@inert
	reachableForVehicleTargets(start: Positioned, maxTime: number, targets: Iterable<AxialCoord>) {
		return findReachableTargets(
			(c) => this.getNeighborsForVehicle(c),
			axial.round(toAxialCoord(start)),
			maxTime,
			targets
		)
	}

	@inert
	findNearest(
		start: Positioned,
		isGoal: Scoring<true>,
		stop: number | ((coord: Positioned, walkTime: number) => boolean),
		punctual: boolean = true
	) {
		const startCoord = axial.round(toAxialCoord(start))
		return findNearest(
			(c) => {
				const tile = this.getTile(c)
				if (!tile) return []
				return this.getPedestrianSearchNeighborsFromTile(tile, startCoord, (coord) =>
					Boolean(isGoal(coord))
				)
			},
			start,
			isGoal,
			stop,
			punctual
		)
	}

	@inert
	findNearestForCharacter(
		start: Positioned,
		_character: Character,
		isGoal: Scoring<true>,
		stop: number | ((coord: Positioned, walkTime: number) => boolean),
		punctual: boolean = true
	) {
		const startCoord = axial.round(toAxialCoord(start))
		return findNearest(
			(c) => {
				const tile = this.getTile(c)
				if (!tile) return []
				return this.getPedestrianSearchNeighborsFromTile(tile, startCoord, (coord) =>
					Boolean(isGoal(coord))
				)
			},
			start,
			isGoal,
			stop,
			punctual
		)
	}

	@inert
	findBestForCharacter(
		start: Positioned,
		_character: Character,
		scoring: Scoring<number>,
		stop: number | ((coord: Positioned, walkTime: number) => boolean),
		bestPossibleScore: number,
		punctual: boolean = true
	) {
		const startCoord = axial.round(toAxialCoord(start))
		return findBest(
			(c) => {
				const tile = this.getTile(c)
				if (!tile) return []
				return this.getPedestrianSearchNeighborsFromTile(
					tile,
					startCoord,
					(coord) => scoring(coord) !== false
				)
			},
			start,
			scoring,
			stop,
			bestPossibleScore,
			punctual
		)
	}
}
