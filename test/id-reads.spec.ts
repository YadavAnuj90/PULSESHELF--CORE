import { IdReads } from "../src/database/id-reads";

describe("MongoDB unique ID reads", () => {
  it("matches only exact IDs, isolates copies, and re-reads after a change", async () => {
    const row = { id: "org-a", members: ["a"] };
    const read = jest.fn(async (_ids: string[]) => [
      { id: "org-b", members: ["b"] },
      row,
    ]);
    const reader = new IdReads(read);
    const [a, missing, b, second] = await Promise.all(
      ["org-a", "unknown", "org-b", "org-a"].map(id => reader.get(id)),
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(["org-a", "unknown", "org-b"]);
    expect(missing).toBeNull();
    expect(b?.members).toEqual(["b"]);
    a!.members.push("local");
    expect(second?.members).toEqual(["a"]);
    row.members = [];
    expect((await reader.get("org-a"))?.members).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("never joins a read already sent to MongoDB", async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const reader = new IdReads(async () => {
      if (firstRead) {
        firstRead = false;
        await blocked;
        return [{ id: "a", revision: 1 }];
      }
      return [{ id: "a", revision: 2 }];
    });
    let firstRead = true;
    const first = reader.get("a");
    await new Promise<void>(resolve => setImmediate(resolve));
    const second = reader.get("a");
    release();
    expect((await first)?.revision).toBe(1);
    expect((await second)?.revision).toBe(2);
  });

  it("bounds query sizes, propagates failures and recovers on the next read", async () => {
    const calls: number[] = [];
    const reader = new IdReads(async ids => {
      calls.push(ids.length);
      if (calls.length === 1) throw Error("offline");
      return ids.map(id => ({ id }));
    });
    const results = await Promise.allSettled(
      Array.from({ length: 130 }, (_, i) => reader.get(String(i))),
    );
    expect(results.filter(x => x.status === "rejected")).toHaveLength(128);
    expect(await reader.get("0")).toEqual({ id: "0" });
    expect(calls).toEqual([128, 2, 1]);
  });
});
