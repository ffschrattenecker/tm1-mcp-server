import { z } from "zod";
import { actionResponse } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import {
  cleanSandboxName,
  isManagedSandbox,
  requireManagedSandbox,
  sandboxingOff,
} from "../../lib/sandbox-policy.js";
import { tm1NameEquals } from "../../lib/tm1-name.js";

export const registerManageSandbox = defineTool({
  name: "tm1_manage_sandbox",
  description: [
    "Create, discard (reset changes), or delete a TM1 sandbox.",
    "With TM1_MODE=sandbox only sandboxes prefixed with TM1_SANDBOX_PREFIX (default 'mcp-') are allowed; base data is never touched.",
    "After create: tm1_write_cells with sandbox=<name>, then tm1_compare_sandbox to review.",
  ],
  annotations: DESTRUCTIVE,
  unavailable: sandboxingOff,
  sandboxScoped: true,
  input: {
    op: z
      .enum(["create", "discard", "delete"])
      .describe(
        "Operation: 'create' (new layer), 'discard' (clear changes, keep sandbox), or 'delete' (remove sandbox).",
      ),
    sandboxName: z.string().min(1).describe("Name of the sandbox"),
  },
  handler: async ({ op, sandboxName }, tm1Client) => {
    const name = cleanSandboxName(sandboxName);
    if (name === undefined) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "A sandbox needs a name.",
      });
    }
    requireManagedSandbox(tm1Client, name);

    if (op === "create") {
      await tm1Client.sandboxes.create(name);
      return actionResponse({ success: true, op, sandboxName: name });
    }

    // TM1 resolves sandbox names space-insensitively: verify the actual
    // server-stored sandbox name also carries the managed prefix.
    if (tm1Client.mode === "sandbox") {
      const existing = await tm1Client.sandboxes.list();
      const match = existing.find((s) => tm1NameEquals(s.name, name));
      if (match && !isManagedSandbox(tm1Client, match.name)) {
        throw new TM1Error({
          code: TM1ErrorCode.PERMISSION_DENIED,
          message: `TM1_MODE=sandbox: "${name}" resolves to unmanaged sandbox "${match.name}", which does not start with "${tm1Client.sandboxPrefix}". Nothing was sent.`,
        });
      }
    }

    if (op === "discard") {
      await tm1Client.sandboxes.discardChanges(name);
    } else {
      await tm1Client.sandboxes.delete(name);
    }
    return actionResponse({ success: true, op, sandboxName: name });
  },
});
