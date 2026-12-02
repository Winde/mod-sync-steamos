# Requirements and version checks

Pack installation is gated by the same structured `preconditions` list that the
dashboard displays. The core implements a small, game-agnostic requirement
engine. Games and packs supply the data: which file to inspect, which version is
required, and whether a failure blocks the install.

The version being checked is the **game or runtime** version, never the ModSync
version. The check answers questions such as "is this the right Outward Unity and
Mono runtime for these plugins?" or "is the required script extender installed?"

## The two layers

| Layer | Location | Owns |
|---|---|---|
| Generic requirement engine | `src/preconditions.ts` | Check types, scopes, required/confirmable policy, pass/fail/unknown, blocking |
| Generic version reader | `src/versions.ts` | Version parsing, comparison, PE file versions, text versions |
| Per-game heuristics | `src/drivers/<game>.ts` | Which runtime files matter for this game, and the minimum/exact version |
| Per-pack requirements | `recipes/<pack>.json` or `pack.json.preconditions` | Pack-specific additions or overrides |

The engine does not know any game, executable, or runtime name. A driver is the
only place that says "Outward needs this Unity and Mono profile"; a recipe can
then add or replace a check by `id`.

## The version check

A `path-exists` check with `expect` is the generic "do you have the correct
version?" check. This is the compatible form: an older ModSync checks that the
file exists and ignores the version fields, while a current build also checks the
version. A dedicated `component-version` type is available for packs that do not
need that fallback; it behaves identically.

```json
{
  "id": "outward-mono",
  "type": "path-exists",
  "required": true,
  "component": "Outward Mono profile",
  "scope": "game",
  "path": "Outward_Defed/Outward Definitive Edition_Data/Managed/mscorlib.dll",
  "expect": "=4.6.57",
  "hint": "The pack's plugins are compiled against this Mono profile."
}
```

| Field | Meaning |
|---|---|
| `component` | Human name shown in the check title and detail |
| `path` / `paths` | Candidate files, relative to the chosen scope; the first existing file is read |
| `scope` | `game` (default), `target`, `tv`, or `home` |
| `source` | `auto` (default), `file`, or `text` |
| `pattern` | Regular expression for `text`; capture group 1 is the version |
| `expect` | Version requirement, for example `>=5.4.19`, `=4.6.57`, `^1.2.3`, `1.2.x`, or a range |
| `required` | A required failure blocks installation; otherwise the check is advisory |
| `platforms` | Optional variants where the check applies |
| `allowUnknown` | Let a required check continue when the version cannot be read |

Readers are byte-level and cross-platform:

- `file` reads the Windows PE `VS_VERSIONINFO` resource. It works on Windows and
  on Linux/SteamOS without running Wine.
- `text` searches ASCII and UTF-16LE content. Use it for a runtime that has no
  version resource but embeds a version string.
- `auto` tries the PE version first, then the text pattern when one is present.

## ModSync version compatibility

- The requirement never compares the ModSync app version. A pack built by 0.15.1
  does not require the TV to run 0.15.1.
- Generators use `path-exists` plus `expect`, which older ModSync builds already
  understand. They check presence and skip the version fields; newer builds check
  both.
- `component-version` is the dedicated type for packs that can assume a current
  build.
- A check type this build does not know is kept, shown as unenforced, and does
  **not** block installation. A newer pack stays usable after a downgrade or on
  an older TV.

## Version syntax

A requirement is one or more constraints separated by commas or whitespace.
`||` separates alternatives. A bare version means an exact match.

| Example | Meaning |
|---|---|
| `5.4.19` / `=5.4.19` | Exactly `5.4.19` (trailing zero parts are equal) |
| `>=5.4.19` | At least `5.4.19` |
| `>5.4`, `<=6.0.0`, `<2021.0.0` | Normal numeric comparison |
| `>=2020.3.26 <2021.0.0` | Both constraints must hold |
| `^1.2.3` | `>=1.2.3` and `<2.0.0` |
| `~1.2.3` | `>=1.2.3` and `<1.3.0` |
| `5.4.x` | `>=5.4.0` and `<5.5.0` |
| `1.2.3 || 2.0.0` | Either version is accepted |

## Outward: the current concrete use

The Outward driver emits these `path-exists` + `expect` checks from the working
install it packs:

- **Unity runtime** — `Outward_Defed/UnityPlayer.dll`, PE file version. The pack
  requires at least the Unity build it was built with.
- **Mono profile** — `Outward_Defed/Outward Definitive Edition_Data/Managed/mscorlib.dll`,
  PE file version. The pack requires the same Mono profile, because plugin
  assemblies are compiled against it.
- **Mono runtime** — `Outward_Defed/MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll`.
  The runtime has no Windows version resource, so the driver reads the embedded
  `Visual Studio built mono` banner with the generic `text` source. If a build
  does not expose that banner, the check falls back to `path-exists`.
- **Game build** — the Steam `buildid`, when the game was found in a library.

Installer behaviour: required checks are evaluated again inside the installer,
so a stale dashboard or a direct API call cannot bypass them. If the target has
a different Mono profile, the install stops before the overlay writes any files.

The pack includes BepInEx itself. On a clean target there is therefore no
pre-install BepInEx requirement; the runtime version is declared in the pack
metadata and note instead. A pack built without the runtime can add a
version check for `BepInEx/core/BepInEx.dll`.

## Other games

The same check is available to every driver and pack. For example, a pack that
depends on a game-provided script extender can require it before installation:

```json
{
  "id": "script-extender",
  "type": "path-exists",
  "required": true,
  "component": "BG3 Script Extender",
  "scope": "game",
  "path": "bin/DWrite.dll",
  "expect": ">=1.0.0"
}
```

A pack that needs a specific game-provided pak/runtime version can use the same
block. The generic engine only needs the path, reader, and requirement; the
game or pack decides the rest.
