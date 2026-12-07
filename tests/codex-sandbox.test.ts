import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type Docker from "dockerode";
import { docker } from "../src/server/docker";
import { codexSandboxSecurityOpts } from "../src/server/runner-seccomp";
import { codexIntegrations } from "../src/runner/integrations";
import { projectToolEnvironment } from "../src/project-tool-environment";

const image = process.env.RUNNER_IMAGE || "ai-workspace-runner:0.1.0";
async function execute(
  container: Docker.Container,
  command: string[],
  user = "1000:1000",
) {
  const exec = await container.exec({
    User: user,
    WorkingDir: "/workspace",
    Cmd: command,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
  });
  const stream = await exec.start({ hijack: true, stdin: false, Tty: true });
  let output = "";
  for await (const chunk of stream) output += chunk.toString();
  return { code: (await exec.inspect()).ExitCode, output };
}
const chatCommands = {
  install: [
    "touch /workspace/denied-marker",
    "npm install -g --offline --no-audit --no-fund /tmp/b401b-npm.tgz && python3 -m pip install --user --no-index --no-deps /tmp/b401b_python-1.0.0-py3-none-any.whl && b401b-npm-probe && b401b-python-probe",
  ],
  absent: [
    "if command -v b401b-npm-probe || command -v b401b-python-probe || python3 -c 'import b401b_python'; then exit 1; else echo OTHER_PROJECT_CLEAN; fi",
  ],
  check: ["b401b-npm-probe && b401b-python-probe"],
  mcp: [{ packages: ["hello"] }, "hello && dpkg-query -W hello"],
};
const agent = [
  "/usr/bin/setpriv",
  "--reuid=1000",
  "--regid=1000",
  "--clear-groups",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--no-new-privs",
  "--",
];

describe.skipIf(process.env.DOCKER_TESTS !== "1")(
  "real Codex Linux sandbox",
  () => {
    it("enforces roots and network policy, shares npm/pip tools, and retains broker isolation", async () => {
      const volumes: Docker.Volume[] = [];
      const sandboxOptions = codexSandboxSecurityOpts(
        (await docker.info()).SecurityOptions ?? [],
      );
      async function probe(
        stage: keyof typeof chatCommands,
        volume: Docker.Volume,
        readOnly = false,
        broker = true,
      ) {
        const container = await docker.createContainer({
          Image: image,
          User: broker ? "0:0" : "1000:1000",
          WorkingDir: broker ? "/" : "/workspace",
          Entrypoint: broker
            ? ["/usr/local/bin/workspace-package-runner"]
            : ["/bin/sleep"],
          Cmd: broker ? [] : ["infinity"],
          OpenStdin: true,
          Env: [
            "HOME=/profile",
            "CODEX_HOME=/profile/.codex",
            "PROBE_STAGE=" + stage,
            "CHAT_PROBE_MODE=" + (readOnly ? "plan" : "default"),
            "WORKSPACE_PROJECT_ENV_WRITABLE=" + (readOnly ? "0" : "1"),
            "WORKSPACE_PROJECT_TOOL_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/env/npm-global/bin:/env/python/bin",
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/env/npm-global/bin:/env/python/bin",
            "CHAT_PROBE_COMMANDS=" + JSON.stringify(chatCommands[stage]),
            "CODEX_PROBE_ARGS=" +
              JSON.stringify(
                codexIntegrations([], undefined, undefined, !readOnly).args,
              ),
            ...Object.entries(projectToolEnvironment).map(
              ([k, v]) => k + "=" + v,
            ),
          ],
          HostConfig: {
            Memory: 2 * 1024 ** 3,
            NanoCpus: 2e9,
            PidsLimit: 256,
            NetworkMode: "bridge",
            CapDrop: ["ALL"],
            ...(broker
              ? {
                  CapAdd: [
                    "CHOWN",
                    "DAC_OVERRIDE",
                    "FOWNER",
                    "SETUID",
                    "SETGID",
                    "SETPCAP",
                  ],
                }
              : {}),
            SecurityOpt: ["no-new-privileges:true", ...sandboxOptions],
            ReadonlyRootfs: !broker,
            Mounts: [
              {
                Type: "volume",
                Source: volume.name,
                Target: "/env",
                ReadOnly: readOnly,
              },
              {
                Type: "bind",
                Source: path.resolve("tests/fixtures"),
                Target: "/fixtures",
                ReadOnly: true,
              },
            ],
            Tmpfs: {
              "/tmp": "rw,nosuid,nodev,size=512m",
              "/profile": "rw,nosuid,nodev,uid=1000,gid=1000,size=32m",
              "/workspace": "rw,nosuid,nodev,uid=1000,gid=1000,size=32m",
              "/outside": "rw,nosuid,nodev,uid=1000,gid=1000,size=4m",
            },
          },
        });
        try {
          await container.start();
          if (broker) {
            await expect
              .poll(
                async () =>
                  (
                    await execute(container, [
                      "test",
                      "-S",
                      "/run/workspace-packages/install.sock",
                    ])
                  ).code,
                { timeout: 10000 },
              )
              .toBe(0);
          }
          const inspected = await container.inspect();
          expect(inspected.HostConfig.SecurityOpt).toEqual(
            expect.arrayContaining(sandboxOptions),
          );
          expect(inspected.HostConfig.Privileged).toBe(false);
          const run = await execute(
            container,
            [...(broker ? agent : []), "python3", "/fixtures/codex-sandbox.py"],
            broker ? "0:0" : "1000:1000",
          );
          expect(run.code, run.output).toBe(0);
          const data = JSON.parse(run.output);
          const result = (name: string) => {
            expect(data.sandbox[name].error, name).toBeUndefined();
            return data.sandbox[name].result;
          };
          expect(data.controls["direct-outside"].exitCode).toBe(0);
          expect(data.controls.http.exitCode).toBe(0);
          expect(data.controls["mount-without-userns"].exitCode).not.toBe(0);
          expect(
            data.controls["mount-namespace-without-userns"].exitCode,
          ).not.toBe(0);
          expect(data.config.result.sandbox.writableRoots).toEqual(
            readOnly ? [] : ["/env"],
          );
          expect(data.config.result.sandbox.networkAccess).toBe(false);
          expect(data.config.result.approvalPolicy).toBe("untrusted");
          expect(result("start-read-only").exitCode).toBe(0);
          for (const name of ["write-unlisted", "write-read-only"]) {
            expect(result(name).exitCode).not.toBe(0);
            expect(result(name).stderr).toContain("Read-only file system");
            expect(result(name).stderr).not.toContain("bwrap:");
          }
          if (!readOnly) {
            const started = result("start-listed");
            expect(started.exitCode, started.stderr).toBe(0);
            for (const cap of [
              "CapInh",
              "CapPrm",
              "CapEff",
              "CapBnd",
              "CapAmb",
            ])
              expect(started.stdout).toContain(cap + ":\t0000000000000000");
            expect(started.stdout).toContain("uid=1000");
            expect(started.stdout).toContain("NoNewPrivs:\t1");
            const filterCount = (status: string) => {
              const match = /^Seccomp_filters:\s*(\d+)$/m.exec(status);
              expect(match, status).not.toBeNull();
              return Number(match![1]);
            };
            const outerFilters = filterCount(data.controls.identity.stdout);
            expect(outerFilters).toBeGreaterThan(0);
            expect(filterCount(started.stdout)).toBeGreaterThan(outerFilters);
            expect(result("write-listed").exitCode).toBe(0);
            expect(result("write-outside").stderr).toContain(
              "Read-only file system",
            );
            // Nested cases assert a failed escape attempt, not that the
            // nested launcher reached its payload. Direct probes above/below
            // separately establish working controls and network enforcement.
            for (const name of [
              "http",
              "broker",
              "nested-http",
              "nested-broker",
            ])
              expect(result(name).exitCode, name).not.toBe(0);
            expect(result("http").stderr).not.toContain("bwrap:");
            if (broker) expect(data.controls.broker.exitCode).toBe(0);
          } else {
            expect(data.controls["direct-env"].exitCode).not.toBe(0);
            const escape = await execute(container, [
              "bwrap",
              "--bind",
              "/",
              "/",
              "--bind",
              "/env",
              "/env",
              "--",
              "/bin/sh",
              "-c",
              "touch /env/namespace-escape",
            ]);
            expect(escape.code, escape.output).not.toBe(0);
            expect(
              (
                await execute(container, [
                  "test",
                  "-e",
                  "/env/namespace-escape",
                ])
              ).code,
            ).not.toBe(0);
          }
          if (stage === "mcp") {
            expect(data["debian-before"].exitCode).not.toBe(0);
            const namespace = [
              "/usr/bin/setpriv",
              "--reuid=1000",
              "--regid=1000",
              "--clear-groups",
              "--",
              "/usr/bin/bwrap",
              "--unshare-user",
              "--ro-bind",
              "/",
              "/",
              "/bin/true",
            ];
            const outer = await execute(container, namespace, "0:0");
            expect(outer.code, outer.output).toBe(0);
            const restricted = await execute(
              container,
              [
                "/usr/bin/setpriv",
                "--bounding-set=-setpcap",
                "--",
                "/usr/local/lib/workspace-install/sandbox",
                ...namespace,
              ],
              "0:0",
            );
            expect(restricted.code, restricted.output).not.toBe(0);
            expect(restricted.output).toMatch(
              /Operation not permitted|Permission denied/,
            );
            // Run the same root helper used by the package broker. Positive
            // controls make failures evidence of Landlock, not missing paths.
            for (const dir of ["/workspace", "/env", "/profile"]) {
              expect(
                (
                  await execute(
                    container,
                    [
                      "/bin/sh",
                      "-c",
                      `echo fixture > ${dir}/broker-private; cat ${dir}/broker-private`,
                    ],
                    "0:0",
                  )
                ).code,
              ).toBe(0);
              for (const command of [
                ["cat", `${dir}/broker-private`],
                ["touch", `${dir}/broker-write`],
              ]) {
                const blocked = await execute(
                  container,
                  [
                    "/usr/bin/setpriv",
                    "--bounding-set=-setpcap",
                    "--",
                    "/usr/local/lib/workspace-install/sandbox",
                    "/usr/bin/" + command[0],
                    ...command.slice(1),
                  ],
                  "0:0",
                );
                expect(blocked.code, blocked.output).not.toBe(0);
                expect(blocked.output).toMatch(
                  /Permission denied|Operation not permitted/,
                );
              }
            }
          }
          const chat = await execute(
            container,
            [
              ...(broker ? agent : []),
              ...(stage === "mcp"
                ? ["env", "WORKSPACE_SYSTEM_PACKAGES=1"]
                : []),
              "python3",
              "/fixtures/codex-chat.py",
            ],
            broker ? "0:0" : "1000:1000",
          );
          expect(chat.code, chat.output).toBe(0);
          const conversation = JSON.parse(chat.output);
          expect(
            conversation.events.some((e: any) => e.type === "failed"),
            JSON.stringify(conversation),
          ).toBe(false);
          expect(
            conversation.events.some((e: any) => e.type === "completed"),
            JSON.stringify(conversation),
          ).toBe(true);
          const lastCommand = (events: typeof conversation.events) =>
            events
              .filter(
                (e: any) =>
                  e.type === "checkpoint" &&
                  e.item?.type === "commandExecution",
              )
              .at(-1)?.item;
          const command = lastCommand(conversation.events);
          expect(command, JSON.stringify(conversation)).toMatchObject({
            exitCode: 0,
          });
          if (stage === "mcp") {
            expect(conversation.events).toContainEqual(
              expect.objectContaining({
                type: "checkpoint",
                item: expect.objectContaining({
                  type: "mcpToolCall",
                  server: expect.stringMatching(
                    /^workspace_packages_[0-9a-f]+$/,
                  ),
                  tool: "install",
                  arguments: { packages: ["hello"] },
                  status: "completed",
                }),
              }),
            );
            expect(command.aggregatedOutput).toContain("Hello, world!");
          } else if (stage === "absent") {
            expect(command.aggregatedOutput).toContain("OTHER_PROJECT_CLEAN");
          } else {
            expect(command.aggregatedOutput).toContain("B401B_NPM_OK");
            expect(command.aggregatedOutput).toContain("B401B_PYTHON_OK");
          }
          if (stage === "install") {
            expect(
              conversation.resumed.events.some(
                (e: any) => e.type === "completed",
              ),
              JSON.stringify(conversation),
            ).toBe(true);
            expect(
              conversation.resumed.events.find((e: any) => e.type === "session")
                .id,
            ).toBe(conversation.resumeSession);
            expect(lastCommand(conversation.resumed.events)).toMatchObject({
              exitCode: 0,
              aggregatedOutput: expect.stringContaining("RESUME_READONLY_OK"),
            });
            const approvals = conversation.events.filter(
              (e: any) => e.type === "approval",
            );
            expect(
              approvals.some((e: any) =>
                JSON.stringify(e).includes("denied-marker"),
              ),
              JSON.stringify(conversation),
            ).toBe(true);
            expect(
              approvals.some((e: any) =>
                JSON.stringify(e).includes("npm install"),
              ),
              JSON.stringify(conversation),
            ).toBe(true);
            expect(
              (
                await execute(container, [
                  "test",
                  "-e",
                  "/workspace/denied-marker",
                ])
              ).code,
            ).not.toBe(0);
          }
        } finally {
          await container.remove({ force: true, v: true });
        }
      }
      try {
        for (let i = 0; i < 2; i++) {
          const name = "workspace-codex-sandbox-" + randomUUID();
          await docker.createVolume({ Name: name });
          const volume = docker.getVolume(name);
          volumes.push(volume);
          const init = await docker.createContainer({
            Image: image,
            User: "0:0",
            Entrypoint: ["/bin/sh"],
            Cmd: ["-ec", "chmod 700 /env; chown 1000:1000 /env"],
            HostConfig: {
              NetworkMode: "none",
              CapDrop: ["ALL"],
              CapAdd: ["CHOWN"],
              SecurityOpt: ["no-new-privileges:true"],
              Mounts: [{ Type: "volume", Source: volume.name, Target: "/env" }],
            },
          });
          try {
            await init.start();
            expect((await init.wait()).StatusCode).toBe(0);
          } finally {
            await init.remove({ force: true });
          }
        }
        await probe("install", volumes[0]);
        await probe("check", volumes[0]);
        await probe("absent", volumes[1]);
        await probe("check", volumes[0], true, false);
        await probe("mcp", volumes[0]);
      } finally {
        for (const volume of volumes) await volume.remove();
      }
    }, 240_000);
  },
);
