# Upgrading

Notes for moving between versions of the `@lov3kaizen/agentsea-*` packages. Each
release that deprecates or removes a public export, or changes behaviour in a
way a caller must react to, gets a section here, written in the PR that ships
it (see the deprecation policy in [RELEASING.md](./RELEASING.md)).

## Unreleased

Nothing yet.

## Entry template

```
## <version>

### Removed
- `name` (`@lov3kaizen/agentsea-<package>`): removed. Use `replacement`.

### Deprecated
- `name`: deprecated in <version>, removal planned for <version>. Use `replacement`.

### Changed
- What changed, what to change in calling code.
```
