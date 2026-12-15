# Research fixtures

Rig blueprints captured from Roblox Studio (via the avatar inspector), used as
ground truth for the auto-rig and exporter work.

## roblox_generated/

One folder per body variant, each with `content.json` and `metadata.json`.
`content.json` holds: `bones`, `motors` (joint name, part0/part1, C0/C1),
`constraints`, `parts` (name, size, localCFrame), `attachments` (name, parent,
cframe) and `humanoid` (rigType, scales, hipHeight).

- Variants: `block`, `mesh_2012`, `mesh_2016`, `rthro`, `skinned`, for both
  `r6_*` and `r15_*`.
- They contain **no geometry** (no OBJ/MTL/textures) and **no asset ids**.
- The R6 variants are structurally identical (geometry-only differences).
- The **R15 fixtures captured no motors** (0 joints); their body-type
  differences live in part sizes and `humanoid.scales` (BodyTypeScale etc.).

Useful for: rig comparison, attachment names and their parent parts, and
body-type part sizes / scales.

## v4 capture format (inspector update)

The committed fixtures above are **v3** (`metadata.inspectorVersion` is
`"3.0"`). v3 gaps that block exact joint-pivot verification: generated R15
fixtures captured **0 motors**, constraints are name-only (no transforms),
and there is no `HumanoidDescription` snapshot. The Studio inspector script
must be updated to capture **v4** (`inspectorVersion: "4.0"`) with:

- `motors[]`: **complete Motor6D list for R6 and R15** — `name`, `part0`,
  `part1`, `c0 {position, rotation}`, `c1 {position, rotation}` (the
  rotations matter: they define Roblox rest orientations, not just pivots).
- `constraints[]`: `name`, `className` (`AnimationConstraint` /
  `BallSocketConstraint` / …), `attachment0`/`attachment1` (names), plus
  each attachment's **resolved world CFrame** (`worldPosition`,
  `worldRotation`) so constraint pivots can be compared numerically
  without re-running Studio.
- `attachments[]`: `name`, `parent`, `cframe {position, rotation}` as in
  v3 (the paired `*RigAttachment` positions already encode joint pivots).
- `parts[]`: `name`, `size`, `localCFrame {position, rotation}` as in v3.
- `humanoidDescription`: from `HumanoidDescription:GetAccessories(true)` —
  per accessory `{ assetId, accessoryType, isLayered, order }` — plus the
  equipped body-part asset ids. This is the ground truth for the
  layered-clothing gate (`deriveHasLayeredClothing`) and for
  accessory→attachment expectations; v3 has no equivalent.
- `metadata.json`: keep `rigType`, `sampleId`, `avatarType`, `counts`;
  bump `inspectorVersion` to `"4.0"` and add `fixtureVersion: 4`.

Until v4 captures exist, treat v3 R15 pivots as attachment-derived
(approximate) and do not overwrite the v3 fixtures in place.

## user_avatar/

Intentionally **not** committed: those fixtures are named after real players.