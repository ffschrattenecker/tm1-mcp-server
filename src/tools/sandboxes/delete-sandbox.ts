import { z } from "zod";
import { actionResponse } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";
import {
  requireManagedSandbox,
  sandboxingOff,
} from "../../lib/sandbox-policy.js";

export const registerDeleteSandbox = defineTool({
  name: "tm1_delete_sandbox",
  description: [
    "Delete a sandbox and every change in it. Base data is not touched. Irreversible.",
    "With TM1_MODE=sandbox only sandboxes named with TM1_SANDBOX_PREFIX. Related: tm1_discard_sandbox empties a sandbox but keeps it.",
  ],
  annotations: DESTRUCTIVE,
  unavailable: sandboxingOff,
  sandboxScoped: true,
  output: MutationResultSchema,
  input: {
    sandboxName: z.string().describe("Sandbox to delete"),
  },
  handler: async ({ sandboxName }, tm1Client) => {
    requireManagedSandbox(tm1Client, sandboxName);
    await tm1Client.sandboxes.delete(sandboxName);
    return actionResponse({ success: true, sandboxName });
  },
});
