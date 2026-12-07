import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
await build({
  entryPoints: [
    "src/server/main.ts",
    "src/server/setup.ts",
    "src/server/smoke.ts",
    "src/server/folder-helper.ts",
    "src/server/ssh-helper.ts",
    "src/runner/main.ts",
    "src/runner/package-broker.ts",
    "src/runner/package-install.ts",
    "src/runner/package-sudo.ts",
    "src/runner/package-presets.ts",
    "src/runner/project-image-install.ts",
    "src/runner/permissions.ts",
    "src/runner/package-tools.ts",
    "src/runner/github-sync-tool.ts",
  ],
  outdir: "dist/node",
  outbase: "src",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  sourcemap: true,
});
// The pinned seccomp baseline is bundled into server JavaScript. Retain its
// Apache license in both Docker targets and other distributions of dist/node.
await mkdir("dist/node/licenses", { recursive: true });
await copyFile(
  "src/server/seccomp/LICENSE",
  "dist/node/licenses/moby-profiles-LICENSE",
);
