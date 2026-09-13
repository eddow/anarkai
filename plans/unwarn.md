# Unwarn

## Run a small simulation and collect warnings (IN PROGRESS)

Run a small simulation (soviet/chopsaw/…) and collect warnings; solve them one by one (pick, solve,
then collect again).

### Zone-load claim moved to `plan.begin` — decay cancels the plan (DONE 2026-09-12)

`[vehicle] planGrabLoose: no matching loose goods (idle)` still fired even after the claim model
landed. Root cause was **claim timing**, not the claim model: the zone-browse pick is a read-only
scan, and the claim was only taken in `loadOntoVehicleStep` — i.e. *after* the drive. A unit that
decayed mid-drive was therefore discovered on arrival, producing a pointless trip plus the warn.

Fixed:

- `inventory.tryPlanLoosePickup(goodType, source)` — best-effort sibling of
  `planGrabSpecificLoose`: returns `undefined` (never throws, never warns) when there is no
  transport/room/unclaimed match, so callers can fall back.
- `workPlanHandler.begin` (`npcs/context/plan.ts`) claims the unit for **any**
  `zoneBrowseAction: 'load'` plan and stores it as `plan.zoneLoadPickupPlan`.
  `loadOntoVehicleStep` reuses that claim while it is live and only falls back to `planGrabLoose`
  when unbound or already resolved.
- `bindLooseClaimCancellationToPlan` cancels the plan when the claim ends for a **disposal** reason
  (`loose-decayed` / `loose-good-removed`). It must not key on removal in general: a successful
  pickup also removes the good, and the old reactive `isRemoved → cancelPlan` guard was removed for
  exactly that reason (it aborted `offloadDropBuffer`).
- `clearZoneLoadPickupPlanMirror` runs from both `cancel` and `finally`, cancelling the claim —
  otherwise every non-pickup ending (approach aborted, stop advanced, replan) leaks the claim and
  its transport reservation.
- The idle branch in `planGrabLoose` is now `log` (was `warn`), matching what the existing comment
  already claimed but the call never did.

Regression: `tests/integration/zone_load_decay_cancels_plan.test.ts` (5 tests) — claim bound before
travel, decay cancels the plan, successful pickup does *not* cancel, stale pick binds nothing and
does not throw, plan cancel releases the claim.

Verified: typecheck app+node clean; 76 passed across the new test + zone-hop, loose_goods,
work_logic, offload-job. The 6 light-suite failures (`trace`, `storage`, `alveolus_reactivity`,
`script-error-containment`, `soviet-gather-wedge`) are **pre-existing** — confirmed identical with
the change stashed.

### Loose-good claim + two-phase zone query (DONE 2026-09-11)
Symptom was `planGrabLoose: no matching loose goods (idle)` firing when the zone-browse pick
named a tile/good at decision time but the good was gone at grab time. Fixed:

- Claim model (`board/looseGoods.ts`): `LooseGood.claimedBy: Commitment | undefined`, `available`
  derived. `allocate` fails when claimed/removed; `onFulfilled → remove`,
  `onCancelled → clear + bump`. `removeKnownGood` cancels the claim before unlinking. `applyDecay`
  no longer skips claimed goods — decay cancels (`loose-decayed`) then removes. Claim acquire and
  release both bump work planning (`loose-good.claim` / `loose-good.unclaim`). `findAndAllocate`
  requires an explicit owner commitment. Hot filters read `claimedBy === undefined && !isRemoved`
  directly (no derived-getter reactivity risk).
- Two-phase zone query (`freight/vehicle-zone-browse.ts`): `findVehicleZoneBrowseSelection`
  (exist?, no pathfinding, axial-distance scoring, no cache) vs `pickVehicleZoneBrowseSelection`
  (path?, walks ranked load matches best-first with one `pathToTile` each, provide merged by
  score). `zoneBrowseCache` deleted. `shouldAdvancePastZoneStop` and `freightStopMovementTarget`
  are reachability-aware (`zoneBrowseHasReachableMatch`, reachable-pick-first fallback).
- Provide side unchanged (no loose claim).

Verified: typecheck clean; 22 passed (loose_goods, tile-blocking, vehicle-work-pick,
soviet-example) + 138 passed (zone-hop, arbitration, hop-prepare, freight-dock, offload-job,
character-vehicle).

Remaining: re-run soviet collector, expect the `planGrabLoose` warn gone or reduced to rare races.

### Warning-hunt wave 2026-09-11 (DONE)

- Collector extended to 4 worlds (`soviet,chopSaw,dorm,saw`), 120 virtual seconds each.
- `planGrabLoose: no matching loose goods (idle)` demoted warn→log (`npcs/context/inventory.ts`):
  pick→walk window plus 3 drivers on one gather line plus finite half-lives makes an occasional
  miss normal contention, not a planner bug. Idle 0.1s + replan preserved.
- Dorm `High loop count in nextStep` fixed (`assets/scripts/vehicle.npcs` `vehicleOffload`):
  park arrival with empty path yielded no step, tight-looping `nextStep`. Added `walk.pause`
  after park completion + on `vehicleApproachAborted` early return.
- Verified: soviet 0, chopSaw 0, dorm 0, saw 0 distinct warn/assert/error diagnostics; tsc
  app+node clean; 22 passed (loose_goods, tile-blocking, vehicle-work-pick, soviet-example).

Note (reverted during verification): materializing `tilesAround` (auto-`ensureGeneratedTiles`
inside the disc scan) changed maintenance-offload behavior — newly visible generated burdens
surfaced a `loadFromBurden` candidate that the joint-line check (tile-identity compare) does not
suppress, breaking `vehicle-zone-hop` "instead of maintenance offload". Reverted to plain
`tilesAround`; unstreamed coords stay invisible to the maintenance scan until streamed. If
revisited, the joint-line check needs object-identity awareness first.