# Test failures — inert search work (2026-09-13)

Baseline: all 6 integration failures reproduce on the clean tree (stashed WIP),
so they are **pre-existing**, not caused by the inert/index changes.
Light suite with changes: 132 passed files / 873 passed tests; 1 flaky
`rust_wasm_prep` GC-leak failure (passes in isolation, fixed by resolving test
commitments). `storage_reactivity` passes both with and without changes (7/7).

Raw output: `sandbox/integration-inert.out.txt`
Run: `pnpm --filter ssh exec vitest run tests/integration/`
Result (before fix): **6 failed | 23 passed | 2 skipped (31 files) / 6 failed | 92 passed | 2 skipped (100 tests)**
Result (after project-lifecycle fix): **5 failed | 24 passed | 2 skipped (31 files) / 5 failed | 93 passed | 2 skipped (100 tests)**

## 1. `freight-simulation` — dwelling never materializes
- File: `engines/ssh/tests/integration/freight-simulation.test.ts:476`
- Test: `builds a dwelling from preloaded hive storage using a wheelbarrow and engineer`
- Error: `expected UnBuiltLand{...} to be an instance of BasicDwelling`
- Context: repeated `No room for concrete in target` (availables 1, targetRoom `no-storage`); POST-SIM shows `UnBuiltLand` phase `planned`, required wood/planks, stock concrete 1.
- Pre-existing: yes (fails on clean tree).
- Suspect: construction-site materialization / foundation routing, not planner inertness.

## 2. `hive_offload_scenario` — park target not clear wild land
- File: `engines/ssh/tests/integration/hive_offload_scenario.test.ts:318`
- Test: `Scenario: Idle empty burdening wheelbarrow chooses park maintenance and moves away`
- Error: `expected false to be true` — `parkedTile?.content instanceof UnBuiltLand`
- Pre-existing: yes.
- Suspect: `pickParkingTargetForVehicle` / `isVehicleOffloadDestinationEligible` selection, possibly affected by reachability cache but fails without it too.

## 3. `project-lifecycle-simulation` — FIXED (2026-09-13)
- File: `engines/ssh/tests/integration/project-lifecycle-simulation.test.ts`
- Test: `builds an alveolus, builds a road, bulldozes a pile, and replaces a pile`
- Was: stale shell expectation (`isConstructionSiteShell`) after d586e75 changed
  `commitProject` to materialize UnBuiltLand sites; then `work.goWork` contract
  failure `value at [0].urgency must be a number (was missing)` on a `demolish` job.
- Root causes found while fixing:
  1. Test mock `tests/test-engine/mocks.ts` `jobBalance` was missing `harvest.project`,
     `engineer.demolish`, `engineer.demolishRoad`, `engineer.buildRoad` (real rules have
     them) → `urgency: undefined` on demolish jobs → contract rejection. Fixed mock.
  2. Preload `injectGoods(entryAShell, {wood: 4})` silently stored 0: UnBuiltLand
     `storage` is foundationStorage (`{concrete: 1}`), so wood had no room. Fixed to
     inject concrete into foundationStorage + top up shell storage live after the
     foundation promotes (shells are born empty).
  3. SIDE_2 replacement stalled at `planned` while burdened by demolition loose
     goods — the test bypasses freight, so it clears the tile's loose goods before
     injecting the foundation.
- Status: **passes** (1/1).

## 4. `repro_deadlock` — wood never arrives at pile
- File: `engines/ssh/tests/integration/repro_deadlock.test.ts:189`
- Test: `should not deadlock in waitForIncomingGoods during heavy conveyance`
- Error: `expected 0 to be greater than 0` — `getWoodpileStock()`; final state shows workers wandering, 1 goods in flight, source stock 10, target 0.
- Pre-existing: yes.
- Suspect: convey progression / worker assignment, not the inert split (same on clean tree).

## 5. `sample_game` — saw scenario never makes planks
- File: `engines/ssh/tests/integration/sample_game.test.ts:86`
- Test: `saw scenario produces planks from stored wood by the end of the day`
- Error: `expected 0 to be greater than 0` — `plankCount()`; timeline stuck at `sawmillWood=1`, action `selfCare.wander` from tick 100 on.
- Pre-existing: yes.
- Suspect: sawmill work loop stalls after first wood delivery; worker wanders instead of continuing convey.

## 6. `terminal_border_convey_fixed` — only half the wood delivered
- File: `engines/ssh/tests/integration/terminal_border_convey_fixed.test.ts:151`
- Test: `handles multiple terminal movements at border without invariant failures`
- Error: `expected 1 to be 2` — `storage?.storage.stock.wood` (got 1, want 2); both vehicles empty.
- Pre-existing: yes.
- Suspect: second convey hop never completes at the border; 1 wood lost or still in flight.

## Unit note
- `tests/unit/storage_reactivity.test.ts` (`notifies on successful direct storage mutations only`): **passes** 7/7 both with and without changes — no action needed. If it failed in the reporter's environment, it was not reproducible here; re-run in isolation before treating as real.
- `tests/unit/rust_wasm_prep.test.ts` (`keeps name as an engine id...`): flaky GC-leak failure under full-suite load (`test.alloc`/`test.reserve` commitments GC'd before `afterEach` flush); passes 9/9 in isolation. Fixed by resolving the test commitments (`cancel()` after assertions).
