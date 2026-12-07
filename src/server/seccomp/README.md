# Runner seccomp baseline

`moby-default.json` is the unmodified Moby profile from commit
`a0fa70805f742f7da15b367770d802ea2a86c68b`:
https://github.com/moby/profiles/blob/a0fa70805f742f7da15b367770d802ea2a86c68b/seccomp/default.json

Copyright Moby contributors, Apache-2.0; see LICENSE. This is a pinned upstream
baseline, not a copy of the running Docker daemon's built-in default. Review
upstream security changes when upgrading Docker or Codex.

`../runner-seccomp.ts` adds the namespace and mount calls needed by the pinned
Codex/bubblewrap sandbox. The supervisor sends the resulting JSON inline in the
Docker API; no profile path needs to exist on the Docker host. It is bundled in
the server build and used for Codex tasks in `read-only` or `workspace-write` mode. There is no fallback
to unconfined seccomp or privileged containers when a sandbox cannot start.
