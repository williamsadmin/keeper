# Notes for Claude

How changes go out (internal vs external): see RELEASING.md in
williamsadmin/app. In short: website changes go on the `next` branch, not
`main`. "Internal build" = iOS internal TestFlight build only (from `next`).
"External" = fast-forward `main` to `next` in each website repo (websites
update), then an iOS build with external testers ticked, then an Android
build (Google Play testers).

Bump the CACHE name in sw.js with every website change.
