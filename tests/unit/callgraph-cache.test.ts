import { expect, it, vi } from "vitest";
import {
  buildIndexFromTM1,
  invalidateCallgraphCache,
} from "../../src/lib/callgraph/tm1-adapter.js";
import type { TM1Client } from "../../src/tm1-client.js";

function clientOn(connectionId: string) {
  const fetchForCallgraph = vi.fn().mockResolvedValue([]);
  const client = {
    connectionId,
    processes: { fetchForCallgraph },
    cubes: { getAllRules: vi.fn().mockResolvedValue([]) },
    chores: { list: vi.fn().mockResolvedValue([]) },
  } as unknown as TM1Client;
  return { client, fetchForCallgraph };
}

it("reads the index per login, and drops it for every login on a change", async () => {
  const admin = clientOn("server_8010");
  const reader = clientOn("server_8010");

  for (const { client } of [admin, admin, reader])
    await buildIndexFromTM1(client);
  expect(admin.fetchForCallgraph).toHaveBeenCalledTimes(1);
  expect(reader.fetchForCallgraph).toHaveBeenCalledTimes(1);

  expect(invalidateCallgraphCache("server_8010")).toEqual({ cleared: 2 });
  await buildIndexFromTM1(reader.client);
  expect(reader.fetchForCallgraph).toHaveBeenCalledTimes(2);
});
