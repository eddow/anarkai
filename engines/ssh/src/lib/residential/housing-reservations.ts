import { BasicDwelling } from 'ssh/board/content/basic-dwelling'
import type { Game } from 'ssh/game/game'
import type { Character } from 'ssh/population/character'

/**
 * Reverse index: owner → dwelling holding its reservation. `reservedBy` lives
 * on the dwelling, so releasing/finding one owner's home would otherwise scan
 * every tile (O(board) per `findAction` / `find.homeTile`). Maintained in
 * `tryReserveHome` / `releaseHome` wrappers below — always call these instead
 * of touching `dwelling.reservedBy` directly.
 */
const dwellingByOwner = new Map<object, BasicDwelling>()

export function tryReserveDwellingHome(dwelling: BasicDwelling, owner: object): boolean {
	const ok = dwelling.tryReserveHome(owner)
	if (ok) dwellingByOwner.set(owner, dwelling)
	return ok
}

export function releaseDwellingHome(dwelling: BasicDwelling, owner: object): void {
	dwelling.releaseHome(owner)
	if (dwellingByOwner.get(owner) === dwelling) dwellingByOwner.delete(owner)
}

export function releaseAllHomeReservations(game: Game, character: Character): void {
	game.hex.zoneManager.releaseReservation(character)
	const dwelling = dwellingByOwner.get(character)
	if (dwelling) {
		releaseDwellingHome(dwelling, character)
		return
	}
	// Fallback for dwellings reserved before the index existed (e.g. deserialized
	// state): one board scan, then the index covers future calls.
	for (const tile of game.hex.tiles) {
		const content = tile.content
		if (content instanceof BasicDwelling && content.isReservedBy(character)) {
			releaseDwellingHome(content, character)
			return
		}
	}
}

export function findDwellingReservedBy(
	game: Game,
	character: Character
): BasicDwelling | undefined {
	const indexed = dwellingByOwner.get(character)
	if (indexed) return indexed.isReservedBy(character) ? indexed : undefined
	for (const tile of game.hex.tiles) {
		const content = tile.content
		if (content instanceof BasicDwelling && content.isReservedBy(character)) {
			dwellingByOwner.set(character, content)
			return content
		}
	}
	return undefined
}
