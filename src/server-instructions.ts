import type { ConnectionRegistry } from "./connections.js";

// Tool descriptions name write tools in every mode. Without this a model on a
// restricted server concludes that those tools do not exist.
function hiddenToolsNote(
  registry: ConnectionRegistry,
  mode: "readwrite" | "sandbox" | "readonly" | undefined,
): string | undefined {
  if (mode === "sandbox") {
    return "Sandbox mode: writes are confined to sandboxes, other write tools are hidden. Tools that descriptions name but the list lacks need the user to set TM1_MODE=readwrite in the connection's .env and restart.";
  }
  if (mode !== "readonly") return undefined;
  const usable = registry.status().filter((c) => c.configError === undefined);
  const reasons = new Set(usable.map((c) => c.modeReason));
  const [reason] = reasons;
  // One shared reason (prod lock): TM1_MODE=readwrite alone would not help.
  const remedy =
    reasons.size === 1 && reason !== undefined
      ? reason
      : "They need the user to set TM1_MODE=readwrite in the connection's .env and restart.";
  return `Read-only mode: write tools exist but are hidden, even where descriptions name them. ${remedy}`;
}

// Sent once per session (MCP `instructions`), so every sentence here is paid
// for by every conversation — keep it to what a model cannot infer from the
// tool list itself.
export function serverInstructions(
  registry: ConnectionRegistry,
  opts?: {
    toolDiscovery?: "full" | "search";
    hasWriteTools?: boolean;
    mode?: "readwrite" | "sandbox" | "readonly";
  },
): string {
  const lines = ["TM1 / IBM Planning Analytics server."];
  if (!registry.isSingle) {
    lines.push(
      "Every tool except tm1_list_connections takes a `connection`; if the target is unclear, call tm1_list_connections and ask. Never write to a connection the user did not name.",
    );
    const names = registry.usableNames;
    if (names.length > 0) {
      lines.push(
        `Connections: ${names.join(", ")} (tm1_list_connections lists ones added since).`,
      );
    }
  }
  lines.push(
    "Keep tm1_rest_read results small with $select, $filter, $top and $count. Collections include '}' control objects (filter not startswith(Name,'}')); name matches are case-sensitive, use tolower().",
  );
  const hidden = hiddenToolsNote(registry, opts?.mode);
  if (hidden !== undefined) lines.push(hidden);
  if (opts?.toolDiscovery === "search") {
    lines.push(
      opts.hasWriteTools
        ? "Use tm1_search_tools, tm1_describe_tool, tm1_call_read_tool / tm1_call_write_tool."
        : "Use tm1_search_tools, tm1_describe_tool, tm1_call_read_tool.",
    );
  }
  return lines.join(" ");
}
