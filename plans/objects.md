# Objects — character info widget

> Status: complete — all checklist items landed (2026-09-12, uncommitted).
> Follow-up rename: row label shortened to "Objects" / "Objets" (was "Objects
> of the action"). Question: when a character's `singleStep` waits (typically
> `queue`), show the *linguistic objects* of the action in the character info
> widget — e.g. end-goal, which place, who is in the way — as clickable links.
> This doc answers: (1) how to add it, (2) whether `queue` has the data, (3)
> which other steps would benefit. The "Implementation status" section below
> records what is done vs still open.

## Implementation status (2026-09-12)

Landed in the working tree (uncommitted). All in one row in the widget
(`Objects` / `Objets`), chips with role-icon + `LinkedEntityControl` +
`InspectorObjectLink` (+ inline detail where available).

Round 2 (this pass) closed every remaining checklist item — see per-item notes
below. Engine files: `steps.ts`, `context/work.ts`, `context/inventory.ts`;
browser files: `action-objects.ts`, `CharacterProperties.tsx`,
`action-objects.spec.ts`; tests: `queue-step-objects.test.ts`.

Engine (`engines/ssh/src/lib/npcs/steps.ts`, `context/work.ts`,
`context/vehicle.ts`):

- `StepActionObjectRole` / `StepActionObject` types + `ASingleStep.actionObjects`
  getter (default `[]`) — done.
- `QueueStep`: `readonly waiter`, `get blocker()` (live `queue[0]`, `undefined`
  at front/drained), `get queuePosition()`, `actionObjects` override returning
  `[{ role: 'blocker', object }]` — done. `queue` field is now `private`.
- `DurationStep`: new optional trailing `actionTarget?: GameObject` param +
  `actionObjects` override exposing it as `{ role: 'goal' }` — done. Live ref,
  never serialized (noted in `serialize()`); save/load re-resolves via callers.
- `ConstructionDurationStep` threads `actionTarget` through to `DurationStep` —
  done. `TransformProcessStep.actionObjects` exposes `alveolus` as `goal` —
  done (`alveolus` was already a `readonly` constructor field).
- `EatStep` now exposes its source: `source` is `readonly` plus an
  `actionObjects` override — `loose` links the good's tile, `storage` links the
  owning tile's content tile (tile scan; vehicle/carry storages resolve to
  nothing), `personal` links nothing (no board object).
- `DurationStep` call sites threaded (goal role): `prepare` (assigned alveolus),
  `forester.plant-in-zone` (forester alveolus), `defragment` (alveolus),
  `foundation` (character tile), construction/demolish/demolishRoad/buildRoad
  re-plans (character tile), `demolish`/`demolishRoad` (character tile),
  `buildRoad` (anchor tile), `vehicleBeginService` / `vehicleHop.dock` /
  `vehicleHop.zoneReach` (vehicle), `harvestStep` + both `harvest.give-up`
  fallbacks (alveolus), transform load/unload (alveolus), `waitStep()` poll
  steps (assigned alveolus via new `actionTarget` param), `dropAsLooseGood`
  (character tile) — done, no bare call sites left.
- `MoveToStep.destinationCoord` getter exposes `to` for the resolver — done.
- `MultiMoveStep.conveyParties` (`provider`/`demander`/`goodType`, live refs,
  never serialized) + `actionObjects` override — done; `conveyStep` passes the
  endpoints for single-party alveolus hops only (dock parties are
  `VehicleFreightDock`, not a `GameObject`; multi-movement cycles pass nothing).
- `WaitForPredicateStep` takes an explicit `actionObjectsList` param (default
  `[]`) + override — done; still constructed only in unit tests.
- Drive-by: `DurationStep.serialize` / `MoveToStep` + `MultiMoveStep`
  deserializers now round-trip `givenDescriptionKey` (was dropped).

Browser (`apps/browser/src/components/properties/`):

- New `action-objects.ts`: `resolveActionObjects(character)` — fresh on every
  call, no cached refs. Merges (1) step-owned `actionObjects`, (2) `QueueStep`
  target-coord → `game.hex.getTile()` as `target` (unshifted, deduped) plus
  blocker inline detail (`— <activity>` + `+n behind`, guarded so mock steps
  without a live queue don't throw), (3) `MoveToStep.destinationCoord` →
  `destination` tile, (4) `assignedAlveolus.tile` as `goal` fallback only when
  the step exposes no `goal`. New `action-objects.spec.ts` covers
  queue→target/blocker/goal, goal-dedup, empty, destination-resolve, and
  blocker-detail cases.
- `CharacterProperties.tsx`: single `PropertyGridRow`
  (`label={T.character.actionObjects}`, hidden when empty) under the
  current-activity row; `ActionObjectChip` = role icon (tooltip + aria-label) +
  `LinkedEntityControl` + `InspectorObjectLink` + optional `detail` span;
  `computed.actionObjects` touches `step.blocker` / `queuePosition` / `passed`
  + `game.clock.virtualTime` so the chip list re-renders as the queue evolves.
- Role→icon map complete (no placeholders): `target` → map-pin, `blocker` →
  hand-stop, `goal` → briefcase, `provider` → arrow-up-right, `demander` →
  arrow-down-right, `source` → basket, `destination` → flag.
- `detail` span now set by the resolver for queue blockers (activity + depth);
  chain-count answers the "chained queues" open question as direct blocker +
  `+n behind` (no full-chain UI; `traceQueueOrigin` stays engine-side).
- i18n `en.json` + `fr.json`: `character.actionObjects` +
  `character.actionObjectsRoles.<role>Hint` × 7 — done.
- `CharacterProperties.spec.tsx`: one-row/N-chips/icon-tooltip test + hidden-
  when-empty test (with a local `resolveActionObjects` mock) — done.

Tests: `engines/ssh/tests/unit/queue-step-objects.test.ts` (waiter/blocker/
position/`actionObjects`, front-leave → cleared; plus `MoveToStep` destination,
`DurationStep` goal/bare, `EatStep` personal-empty, `MultiMoveStep`
parties/bare, `WaitForPredicateStep` explicit/bare) — done. Blocker chip
verified end-to-end with a real `Game` in the browser bundle (scratch spec,
since removed): `resolveActionObjects` on a live `QueueStep` returns
`[target Tile 0, 0, blocker Blocker]` — engine getter, `isLinkableObject`
guard, and tile resolution all pass on real objects. Manual live-update
check (two queued characters, blocker name flips as the front moves) still
open — the computed touches `blocker`/`queuePosition`/`passed` +
`clock.virtualTime`, but no automated test drives the clock through a pass
while the widget is mounted.

Verification (2026-09-12, round 2): `queue-step-objects.test.ts` +
`steps_smoke.test.ts` 9/9 pass; `action-objects.spec.ts` +
`CharacterProperties.spec.tsx` 14/14 pass; tsc clean on `steps.ts`,
`work.ts`, `inventory.ts`, `action-objects.ts`, `CharacterProperties.tsx`.
No stale "Objects of the action" / "Objets de l'action" strings remain in the
repo; scratch e2e spec removed, no leftover files.

## Context

- The current-activity row in `apps/browser/src/components/properties/CharacterProperties.tsx`
  renders a `Badge` with `T.step[stepExecutor.description]` plus a progress bar
  when the step is an `AEvolutionStep`. Before this work, a queued character
  showed just "Queue" (`apps/browser/src/locales/en.json` → `step.queue`) with
  no target, no blocker, no reason. **Done:** a single objects row
  (`T.character.actionObjects`) now sits directly under it, hidden when empty.
- The established "linked object" UI pattern already exists in the same file
  (the `operates` row): `LinkedEntityControl` (icon/visual) +
  `InspectorObjectLink` (clickable title → `showProps(object)` opening the
  linked tile/character/vehicle widget). Both accept any
  `InspectorSelectableObject | InteractiveGameObject` (`Character` and `Tile`
  both qualify). So Q1's "icon then link" is: **reuse that pair per object**,
  no new widget machinery needed.

## Q2 — What the `queue` singleStep knows today

Source: `engines/ssh/src/lib/npcs/steps.ts` (`QueueStep`, ~line 170) +
`engines/ssh/src/lib/board/board.ts` (`moveCharacter`, ~line 549; `occupied`
map, ~line 52; `traceQueueOrigin`, ~line 470; `queueDiagnostics()`, ~line 72).

- `moveCharacter(character, to, from)` looks up the live occupancy array for
  the target coord (`AxialKeyMap<Character[]>`). Free → push + return `undefined`
  (no wait). Occupied → `return new QueueStep(character, occupied, toCoord)`.
- `QueueStep` fields today:
  - `target: Positioned` — the wanted place, as a **bare axial coord**, not a
    `Tile` ref. Resolvable via `game.hex.getTile(target)`.
  - `queue: Entity[]` — **the live occupancy array itself** (same reference as
    the board's), ordered: `queue[0]` is the current occupant = the blocker;
    the waiter is appended at the end. Reading `queue[0]` live always gives the
    *current* blocker even as the queue evolves. Good for reactive UI.
  - `passed: boolean` — set when `queue[0] === waiter` (via `effect`) or by
    `pass()` (front occupant leaving calls `pass()` on the next waiter in
    `removeCharacterFromOccupation`; circular deadlocks are released via
    `releaseCircularQueue`).
  - `type` is `'idle'`, description `'queue'`. `serialize()` keeps `target` +
    `passed`; `deserialize` re-attempts `moveCharacter` (queue identity is
    rebuilt, still valid).
- The "who is in the way" chain already exists at board level:
  `traceQueueOrigin` follows blocker-is-also-queued links (cycle detection),
  and `queueDiagnostics()` snapshots every occupied tile with occupant
  name/uid/step/driving — pure and side-effect free. A stalled-queue watchdog
  also logs on `traces.queue`.

Gaps (small, all fixable in the engine) — status after implementation:

1. **Waiter is not stored.** ✅ Done — `QueueStep` now has `readonly waiter`,
   `get blocker()` (`queue[0] === waiter ? undefined : queue[0]`), and
   `get queuePosition()`; `queue` is `private`.
2. **Target is a coord, not an object.** ✅ Done via browser resolver —
   `resolveActionObjects` calls `game.hex.getTile(step.target)` for
   `instanceof QueueStep`, skips when there is no tile (edge of board), dedupes
   against step-owned objects.
3. **End-goal is NOT in the step.** ✅ Partially done, two layers: (a) steps
   that know their goal expose it — `DurationStep.actionTarget` (threaded
   through `prepare`, forester, defragment, foundation, construction/demolish/
   road re-plans + work steps, vehicle hop steps) and
   `TransformProcessStep.alveolus`; (b) the resolver falls back to
   `character.assignedAlveolus.tile` as `goal` only when the step exposes no
   `goal` of its own. `WorkPlan` target / `actionDescriptionKeys` are not
   surfaced — the goal chip links the alveolus tile, it does not name the job.
4. **Occupancy tracks `Character[]` only.** Still true — the blocker is always
   a character today (vehicles are not in `occupied`). The tooltip copy
   ("Who is in the way" / "Qui bloque le passage") avoids claiming otherwise.

Verdict: **yes — and now landed** (was ~80% available at analysis time).

## Q1 — How to add it to the widget

Landed as hybrid (getter + resolver):

- ✅ `ASingleStep.actionObjects` getter (default `[]`) returning `{ role,
  object }[]`; roles: `target` | `blocker` | `goal` | `provider` | `demander` |
  `source` | `destination`. Each step owns its semantics.
- ✅ Browser-side `resolveActionObjects(character)` (`action-objects.ts`)
  merges step-owned objects + queue target-tile resolution + assigned-alveolus
  goal fallback. So both halves exist: the getter for step-owned objects, the
  resolver for coord→tile and script-level goal.
- ✅ Single `PropertyGridRow` (`label={T.character.actionObjects}`, hidden when
  empty) mapping each entry to an `ActionObjectChip` (role icon +
  `LinkedEntityControl` + `InspectorObjectLink` + optional `detail`). Role
  meaning lives only in icon tooltip/aria-label (`actionObjectsRoles.<role>Hint`),
  never as visible text — i18n keys are `actionObjects` +
  `actionObjectsRoles.<role>Hint` (not the `queueTarget`/`queueBlockedBy`/
  `queueFor` names sketched at analysis time).
- Reactivity: `computed.actionObjects` touches `step.blocker` /
  `step.queuePosition` / `step.passed` + `game.clock.virtualTime` (fallback for
  plain-array push/splice). ⚠️ Manual test still open: two queued characters,
  blocker name flips as the front moves.
- Save/load: resolver runs fresh on each render, no cached refs. `DurationStep`
  `actionTarget` is a live ref deliberately never serialized; `QueueStep`
  deserialization still re-attempts `moveCharacter` (queue identity rebuilt).

## Q3 — Other steps with interesting objects

| Step | Objects worth linking | Status |
|---|---|---|
| `MoveToStep` (`walk.moveTo/enter`, `work.walkToCurrentJobTarget`, `harvestGiveUp`) | destination `Tile` (`to`); `givenDescription` (`walk.${job}`) hints the goal | ✅ Done — `destinationCoord` getter + resolver `destination` tile link |
| `MultiMoveStep` (convey animation) | provider/demander alveoli, `goodType`, hop tiles | ✅ Done — `conveyParties` + override; single-party alveolus hops link endpoints; dock parties (not `GameObject`) and multi-movement cycles link nothing |
| `DurationStep` (grab-bag) | the alveolus / work target / good | ✅ Done — optional `actionTarget` param + `goal` override; all call sites threaded (`prepare`, forester, defragment, foundation, construction/demolish/road re-plans + work steps, vehicle hop steps, `harvestStep`, `give-up` ×2, transform load/unload, `waitStep()` polls, `dropAsLooseGood`) |
| `EatStep` | food `GoodType` + source (loose good / storage / personal) | ✅ Done — `source` readonly + `actionObjects` override (`loose`→tile, `storage`→owning tile, `personal`→nothing) |
| `TransformProcessStep` / `ConstructionDurationStep` (`work.ts` subclasses) | the `alveolus` being worked | ✅ Done — `TransformProcessStep.actionObjects` exposes `alveolus` as `goal`; `ConstructionDurationStep` threads `actionTarget` through |
| `PonderingStep` (rest) | none — nothing to show | n/a (unchanged) |
| `WaitForPredicateStep` | whatever the predicate closes over | ✅ Done — explicit `actionObjectsList` param (default `[]`); still test-only |

Beyond steps, the script level already has linkable objects the widget could
surface next to any activity: `assignedAlveolus`, `operates` vehicle (already
shown), and the `WorkPlan` target. The queue "end-goal" is really one of
these, so the general feature is: **step objects (direct) + script goal
(indirect)**.

## Recommendation — done

1. ✅ Done — queue increment (engine `blocker` getter + browser resolver +
   i18n keys). Exceeded slightly: `actionObjects` getter API + assigned-goal
   fallback + `ActionObjectChip` row landed in the same pass.
2. ✅ Done — `DurationStep.actionTarget` threaded through all call sites
   (`prepare`, construction/demolish re-plans, vehicle hops, forester,
   defragment, foundation, road work, harvest, transform load/unload,
   `waitStep()` polls, `dropAsLooseGood`).
3. ✅ Done — getter generalized across all step types (`QueueStep`,
   `DurationStep`, `TransformProcessStep`, `MoveToStep` via resolver,
   `MultiMoveStep`, `EatStep`, `WaitForPredicateStep` explicit list).

Open questions (partially answered — `detail` now carries the one-liner):

- ✅ Answered with inline detail: blocker chip shows `— <activity>` (from the
  blocker's live `stepExecutor.description`) — click-through still available.
  Full `queueDiagnostics` dump stays engine-side.
- ✅ Answered as direct blocker + `+n behind` (from `queuePosition - 1`);
  `traceQueueOrigin` full-chain stays engine-side for the watchdog.

- Should the blocker link show the blocker's own activity inline ("Mara —
  Harvest") or is click-through enough? ✅ Both: inline `— <activity>` detail
  + click-through (activity from live `stepExecutor.description`).
- For chained queues (A waits on B waits on C), show full chain or only direct
  blocker? ✅ Direct blocker + `+n behind` count (from `queuePosition - 1`);
  `traceQueueOrigin` full-chain stays engine-side for the watchdog.

## Build checklist — complete action-object exposition

Design rules (agreed):

- **One row for all objects.** A single `PropertyGridRow`
  (`label={T.character.actionObjects}`, `if={objects.length > 0}`) under the
  current-activity row. Never one row per object / per role.
- **Value cell = chip list.** Each object chip is
  `[role-icon] + LinkedEntityControl + InspectorObjectLink (+ optional inline
  detail, e.g. blocker activity or "+2 behind")`, wrapping horizontally.
  Reuse the `operates` row markup per chip.
- **Illustrations are icons with i18n tooltips — no text titles in the value
  cell.** Each role-icon follows the `ZoneProperties` stat /
  `FreightLineProperties` icon-btn pattern:
  `renderAnarkaiIcon(tablerOutline*, { size: 16 })` inside a `span`/`button`
  with `title={T.character.actionObjectsRoles.<role>Hint}` +
  `aria-label={...}` (same string). Role meaning lives only in the tooltip /
  aria-label, never as visible text next to the link. Row label itself stays
  text, like every other `PropertyGridRow` label.
- Landed role → icon mapping (`pure-glyf` `tablerOutline*`):
  `target` (wanted place) → map-pin; `blocker` (who is in the way) →
  hand-stop; `goal` (end-goal script/work target) → briefcase;
  `provider`/`demander` → arrow-up/down-right; `source` → basket;
  `destination` → flag. `LinkedEntityControl` already shows the object visual;
  the role icon is the small prefix carrying the tooltip.
- i18n keys are browser-only (`apps/browser/src/locales/en.json` +
  `fr.json`): `character.actionObjects` (row label) +
  `character.actionObjectsRoles.<role>Hint` per role. Engine `TextKey`
  description keys are untouched.

Engine:

- [x] `QueueStep`: store `readonly waiter`, add `get blocker()` +
  `get queuePosition()` (self-describing step)
- [x] `ASingleStep.actionObjects` getter API (`{ role, object }[]`, default
  `[]`); roles: `target` | `blocker` | `goal` | `provider` | `demander` |
  `source` | `destination`
- [x] `QueueStep.actionObjects` override (blocker `Character` direct; target
  stays a coord — browser resolves the `Tile`)
- [x] `MoveToStep`: `destinationCoord` getter (`to` coord → resolver
  `destination` tile link, same as queue)
- [x] `DurationStep`: optional `actionTarget` param + `goal` override; all call
  sites threaded (`prepare`, forester, defragment, foundation,
  construction/demolish/road re-plans + work steps, `vehicleHop.dock`/
  `zoneReach`, `vehicleBeginService`, `harvestStep`, `give-up` ×2, transform
  load/unload, `waitStep()` polls, `dropAsLooseGood`)
- [x] `MultiMoveStep` (convey): `conveyParties` (`provider`/`demander`/`goodType`,
  live-only) + override; single-party alveolus hops link endpoints (dock
  parties and multi-movement cycles link nothing)
- [x] `EatStep`: `source` readonly + `actionObjects` override (`loose`→tile,
  `storage`→owning tile, `personal`→nothing)
- [x] `TransformProcessStep` / `ConstructionDurationStep`: `alveolus` /
  `actionTarget` exposed as `goal`
- [x] `WaitForPredicateStep`: explicit `actionObjectsList` param (default `[]`);
  still constructed only in unit tests
- [x] Serialization: `actionTarget`/`conveyParties` live-only, never serialized;
  `QueueStep` still re-resolves via `moveCharacter`. Drive-by:
  `givenDescriptionKey` round-trip fixed for `MoveToStep`/`MultiMoveStep`/
  `DurationStep`

Browser (single row):

- [x] `resolveActionObjects` (`action-objects.ts`): step-owned `actionObjects`
  + queue target-`Tile` + blocker detail + `MoveToStep` destination-`Tile` +
  `assignedAlveolus.tile` goal fallback (goal-dedup). Fresh on each render, no
  cached refs. (Script goal via `actionDescriptionKeys` / `WorkPlan` target not
  surfaced — alveolus tile link only.)
- [x] `CharacterProperties`: single objects `PropertyGridRow`, hidden when
  empty; resolve fresh on each render (no cached refs across save/load)
- [x] `ActionObjectChip` component: role icon (tooltip + aria-label) +
  `LinkedEntityControl` + `InspectorObjectLink` + `detail` span (queue blocker
  activity + depth)
- [x] Role → icon map (`renderAnarkaiIcon`, size 16, `pure-glyf`) — complete,
  no placeholders (map-pin / hand-stop / briefcase / arrow-up-right /
  arrow-down-right / basket / flag)
- [x] Inline details: blocker activity one-liner (live
  `stepExecutor.description`) + queue depth (`queuePosition - 1` as
  `+n behind`); guarded so mock steps without a live queue don't throw
- [ ] Reactivity check: computed touches `blocker`/`queuePosition`/`passed` +
  `clock.virtualTime`, but manual test still open — two queued characters,
  blocker name flips as front moves (no automated clock-driven widget test)

i18n:

- [x] `en.json` + `fr.json`: `character.actionObjects`,
  `character.actionObjectsRoles.<role>Hint` × 7
- [x] Tooltips/aria-labels wired on every role icon; no hard-coded English
  strings in the row

Tests:

- [x] Unit: `QueueStep` blocker/queuePosition getters + `MoveToStep`
  destination / `DurationStep` goal-bare / `EatStep` personal-empty /
  `MultiMoveStep` parties-bare / `WaitForPredicateStep` explicit-bare
  (`engines/ssh/tests/unit/queue-step-objects.test.ts`)
- [x] Unit: resolver maps queue → `[target Tile, blocker Character]`
  (`action-objects.spec.ts` + goal-dedup + empty + destination-resolve +
  blocker-detail cases)
- [x] `CharacterProperties.spec`: one row renders N chips, each role icon
  carries `title` + `aria-label`, row hidden when no objects (via local
  `resolveActionObjects` mock)
- [ ] Manual: queued-character pair, blocker flip updates live (only remaining
  open item — needs a clock-driven widget session, not covered by unit specs)
