import { z } from "zod";
import { actionResponse } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";
import {
  requireManagedSandbox,
  sandboxingOff,
} from "../../lib/sandbox-policy.js";

export const registerDiscardSandbox = defineTool({
  name: "tm1_discard_sandbox",
  description: [
    "Throw away every change in a sandbox but keep the sandbox itself. Base data is not touched. Irreversible for the sandbox's changes.",
    "With TM1_MODE=sandbox only sandboxes named with TM1_SANDBOX_PREFIX. Related: tm1_delete_sandbox removes the sandbox too.",
  ],
  annotations: DESTRUCTIVE,
  unavailable: sandboxingOff,
  sandboxScoped: true,
  output: MutationResultSchema,
  input: {
    sandboxName: z.string().describe("Sandbox to empty"),
  },
  handler: async ({ sandboxName }, tm1Client) => {
    requireManagedSandbox(tm1Client, sandboxName);
    await tm1Client.sandboxes.discardChanges(sandboxName);
    return actionResponse({ success: true, sandboxName });
  },
});
