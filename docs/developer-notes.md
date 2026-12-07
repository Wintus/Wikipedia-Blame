# Developer Notes

Environment and toolchain details that are easy to forget.

## npm floor

`package.json` declares both versions: `devEngines.packageManager` requires npm `>=11.11.0` with `onFail: "error"`, and `engines.node` requires Node `>=22.12.0`. npm enforces the first itself and fails with `EBADDEVENGINES`, with no way to skip it, so the numbers are written once.

`engines.node` only warns. Without `engine-strict`, npm prints `EBADENGINE` and installs anyway.

The npm floor is there for the lockfile. `package-lock.json` stores a `libc` field for each optional native binding, and npm before 11.11.0 drops those fields on the next install; 11.11.0 and newer keep them. Only `npm install` rewrites the file, and the guard stops the versions that would drop the fields.

CI and the Pages deploy install npm themselves because `actions/setup-node` has no input for the version, and the Node version they select ships one below the floor. That install is global, so the project guard does not apply.
