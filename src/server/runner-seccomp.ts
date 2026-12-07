import defaultProfile from "./seccomp/moby-default.json";

const newUserNamespace = 0x10000000;
// Keep Moby's allowlist and clone3 ENOSYS fallback. bubblewrap must create its
// own user/mount namespace before mounting the restricted filesystem. These
// rules do not grant capabilities in the container's original user namespace.
export const codexSandboxSecurityOpt =
  "seccomp=" +
  JSON.stringify({
    ...defaultProfile,
    syscalls: [
      ...defaultProfile.syscalls,
      {
        names: ["clone"],
        action: "SCMP_ACT_ALLOW",
        args: [
          {
            index: 0,
            value: newUserNamespace,
            valueTwo: newUserNamespace,
            op: "SCMP_CMP_MASKED_EQ",
          },
        ],
        excludes: { arches: ["s390", "s390x"] },
      },
      {
        names: ["clone"],
        action: "SCMP_ACT_ALLOW",
        args: [
          {
            index: 1,
            value: newUserNamespace,
            valueTwo: newUserNamespace,
            op: "SCMP_CMP_MASKED_EQ",
          },
        ],
        includes: { arches: ["s390", "s390x"] },
      },
      {
        names: ["unshare"],
        action: "SCMP_ACT_ALLOW",
        args: [{ index: 0, value: newUserNamespace, op: "SCMP_CMP_EQ" }],
      },
      { names: ["mount", "umount2", "pivot_root"], action: "SCMP_ACT_ALLOW" },
    ],
  });

export function codexSandboxSecurityOpts(daemonSecurityOptions: string[]) {
  const options = [codexSandboxSecurityOpt];
  if (daemonSecurityOptions.includes("name=apparmor"))
    options.push("apparmor=ai-workspace-codex-v1");
  return options;
}
