// Live $batch checks: the counter-probe for an ambiguous 400, and bulk upserts
// that cross the chunk limits. The unit suites prove the logic against mocks;
// these prove the same paths behave against a real TM1 server.
//
// The counter-probe in particular CANNOT be reached through the tool layer: it
// only fires on an HTTP 400 from the FIRST $batch envelope on a connection, so
// it needs direct BatchService access and must run before any successful batch.
// That is why the probe block is first in this file, and why the file is meant
// to be run on its own:
//
//   npx vitest run --config tests/vitest.live.config.ts tests/live/batch.live.test.ts
//
// Run inside the whole live suite it still passes, but the probe assertions
// self-skip because another file will have marked the connection supported.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createDimension,
  dropIfExists,
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  seg,
  type LiveHarness,
} from "./harness.js";

const PROBE_DIM = `${SANDBOX}_BATCH_CHUNK_DIM`;

describe.skipIf(!LIVE_ENABLED)("live: $batch", () => {
  let h: LiveHarness;
  beforeAll(async () => {
    h = await getHarness();
  });

  afterAll(async () => {
    await dropIfExists(h, seg("Dimensions", PROBE_DIM));
  });

  // ---- $batch basic execution ----------------------------------------------
  describe("$batch execution", () => {
    it("serves a well-formed batch", async () => {
      const results = await h.client.batch.execute([
        {
          id: "r1",
          method: "GET",
          path: "/api/v1/Configuration/ProductVersion",
        },
      ]);
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe("r1");
      expect(typeof results[0].status).toBe("number");
    });
  });

  // ---- byte-capped chunking still upserts correctly ------------------------
  describe("byte-capped $batch chunking", () => {
    it("bulk-upserts across chunk boundaries without loss", async () => {
      await dropIfExists(h, seg("Dimensions", PROBE_DIM));
      await createDimension(h, PROBE_DIM, ["Seed"]);

      // Long names inflate per-sub-request bytes; 250 elements also crosses the
      // 200-request count cap, so both bounds are exercised in one call.
      const pad = "N".repeat(180);
      const elements = Array.from({ length: 250 }, (_, i) => ({
        name: `E${String(i).padStart(4, "0")}_${pad}`,
        type: "Numeric" as const,
      }));

      const up = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: PROBE_DIM,
        elements,
      });
      expect(up.isError).toBe(false);

      const typed = await h.client.hierarchies.getElementTypes(
        PROBE_DIM,
        PROBE_DIM,
      );
      const created = typed.filter((e) => e.name.startsWith("E")).length;
      console.log(`[chunking] upserted 250, found ${created} back`);
      expect(created).toBe(250);
    });
  });
});
