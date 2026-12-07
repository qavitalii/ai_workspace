export type Provider = "codex" | "claude";
export type ProjectPackages = {
  auto_packages: boolean;
  packages: {
    name: string;
    source: "agent" | "owner";
    source_chat_id: string | null;
    source_chat_title: string | null;
    request_id: string;
    added_at: string;
    failures: number;
    disabled: boolean;
  }[];
};
export type ProjectImageInfo = {
  state: "none" | "ready" | "building" | "outdated" | "failed";
  queued: boolean;
  log: string;
  error: string | null;
};
export type ProjectEnvironmentInfo = {
  usedBytes: number | null;
  limitBytes: number;
  limitGib: number;
  state: "ready" | "over-budget" | "unavailable";
  busy: boolean;
};
export type RunState =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_account"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled";
export type AgentEvent = { type: string; [key: string]: any };
export const MAX_WORKSPACE_FILE_BYTES = 100 * 1024 ** 2;
export type ProjectIntegration = {
  kind: "mcp" | "plugin";
  name: string;
  target: string;
  token?: string;
};
export type GithubSyncResult = {
  status: "current" | "updated";
  sourceBranch: string;
  commit: string;
};
export function githubSyncMessage(result: GithubSyncResult) {
  return result.status === "updated"
    ? `Synced from GitHub (${result.sourceBranch}) to ${result.commit.slice(0, 8)}.`
    : `This folder already includes GitHub’s ${result.sourceBranch} branch.`;
}
export type RunInput = {
  integrations?: ProjectIntegration[];
  githubSync?: boolean;
  provider: Provider;
  prompt: string;
  projectEnvWarning?: string;
  model?: string;
  effort?: string;
  autonomous: boolean;
  mode?: "default" | "plan";
  operation?: "compact" | "review" | "native";
  sessionId?: string;
  attachments: { path: string; mime: string }[];
};
export function codexSandboxMode(mode: RunInput["mode"], autonomous: boolean) {
  if (mode === "plan") return "read-only";
  return autonomous ? "danger-full-access" : "workspace-write";
}
export type RunnerCommand =
  | { type: "start"; input: RunInput }
  | { type: "github_sync_result"; id: string; message: string; ok: boolean }
  | { type: "approve"; id: string; allow: boolean }
  | {
      type: "answer";
      id: string;
      answers: Record<string, { answers: string[] }>;
    }
  | { type: "stop" }
  | { type: "terminal"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "auth"; provider: Provider }
  | { type: "logout"; provider: Provider }
  | { type: "auth_input"; data: string }
  | { type: "usage"; provider: Provider }
  | { type: "models"; provider: Provider };
export function quotaError(code: unknown): boolean {
  return [
    "usage_limit_reached",
    "rate_limit_exceeded",
    "rate_limit_error",
    "insufficient_quota",
  ].includes(String(code));
}
export function validRepo(value: string): boolean {
  return (
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) &&
    !value.split("/").some((x) => x === "." || x === "..")
  );
}

export function normalizeGithubRepo(input: string): string | null {
  let value = input.trim();
  if (/^https:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (
        url.hostname.toLowerCase() !== "github.com" ||
        url.port ||
        url.username ||
        url.password
      )
        return null;
      value = url.pathname;
    } catch {
      return null;
    }
    value = value.replace(/^\//, "");
  }
  value = value.replace(/\/$/, "").replace(/\.git$/i, "");
  return validRepo(value) ? value : null;
}

export function cleanTerminalText(value: string): string {
  return value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

export function claudeSignInUrl(value: string): string | undefined {
  return cleanTerminalText(value).match(
    /https:\/\/(?:claude\.com|claude\.ai|platform\.claude\.com|console\.anthropic\.com)\/[^\s\x00-\x1f]+/,
  )?.[0];
}

export function attachmentNotice(mime: string, name: string): string {
  if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime))
    return "";
  if (mime.startsWith("image/"))
    return "Image input requires PNG, JPEG, WebP or GIF. Convert this image before asking the agent to view it.";
  if (/\.(zip|tar|gz|7z|rar|bz2|xz)$/i.test(name))
    return "Stored as a file. Archives are not extracted automatically.";
  if (
    mime.startsWith("text/") ||
    /\.(txt|md|json|csv|ts|tsx|js|jsx|py|sh|yaml|yml|toml|xml|html|css|sql|rs|go|java|c|h|cpp)$/i.test(
      name,
    )
  )
    return "";
  return "Available as a file path. Reading this format may require additional tools in the workspace.";
}
