import { describe, expect, it } from "vitest";
import {
  createD1ItemClient,
  createD1Repository,
  listD1HouseholdIds,
  markD1HouseholdsDone,
  nextD1HouseholdIds,
} from "../src/repository/d1";
import type { Item } from "../src/repository/items";
import { createSqliteD1 } from "./d1.sqlite";
import { runRepositorySuite } from "./repository.suite";

// The whole shared suite, on D1 over SQLite.
runRepositorySuite("D1 on node:sqlite (not Cloudflare D1)", () => createD1Repository(createSqliteD1()));

const item = (pk: string, sk: string, extra: Partial<Item> = {}): Item =>
  ({ PK: pk, SK: sk, entity: "DOC", data: { sk }, ...extra }) as Item;
const skOf = (items: Item[]) => items.map((i) => i.SK);

describe("the D1 item client's own behaviour", () => {
  it("get returns what put stored, and nothing for a missing key or another partition", async () => {
    const c = createD1ItemClient(createSqliteD1());
    await c.put(item("H#a", "DOC#1"));
    expect(await c.get("H#a", "DOC#1")).toEqual(item("H#a", "DOC#1"));
    expect(await c.get("H#a", "DOC#2")).toBeNull();
    expect(await c.get("H#b", "DOC#1")).toBeNull();
  });

  it("deleteIfExists says false for a missing row and true for a present one, once", async () => {
    const c = createD1ItemClient(createSqliteD1());
    expect(await c.deleteIfExists("H#a", "U#1")).toBe(false);
    await c.put(item("H#a", "U#1"));
    expect(await c.deleteIfExists("H#a", "U#1")).toBe(true);
    expect(await c.deleteIfExists("H#a", "U#1")).toBe(false);
  });

  it("racing deleteIfExists: exactly one wins, even when statements of different callers interleave", async () => {
    for (const interleave of [false, true]) {
      const db = createSqliteD1({ interleave });
      const c = createD1ItemClient(db);
      await c.put(item("H#a", "U#1"));
      const wins = await Promise.all(Array.from({ length: 12 }, () => c.deleteIfExists("H#a", "U#1")));
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect(db.count()).toBe(0);
    }
  });

  it("a conditional delete costs two round trips: claim and read in one, then the delete", async () => {
    const db = createSqliteD1();
    const c = createD1ItemClient(db);
    await c.put(item("H#a", "U#1"));
    const before = db.trips;
    await c.deleteIfExists("H#a", "U#1");
    expect(db.trips - before).toBe(2);
  });

  it("a row that was claimed and then written again is deletable again", async () => {
    const c = createD1ItemClient(createSqliteD1());
    await c.put(item("H#a", "U#1"));
    expect(await c.deleteIfExists("H#a", "U#1")).toBe(true);
    await c.put(item("H#a", "U#1"));
    expect(await c.deleteIfExists("H#a", "U#1")).toBe(true);
  });

  it("a write is all or nothing", async () => {
    const db = createSqliteD1();
    const c = createD1ItemClient(db);
    const bad = { PK: "H#a", SK: "X#2", entity: "DOC", data: 1n } as unknown as Item;
    await expect(
      c.write([{ PutRequest: { Item: item("H#a", "X#1") } }, { PutRequest: { Item: bad } }]),
    ).rejects.toThrow();
    expect(db.count()).toBe(0);
  });

  it("writes more than one chunk, puts and deletes together", async () => {
    const c = createD1ItemClient(createSqliteD1());
    const puts = Array.from({ length: 60 }, (_, i) => ({
      PutRequest: { Item: item("H#a", `X#${String(i).padStart(2, "0")}`) },
    }));
    await c.write(puts);
    expect(await c.query({ hash: "H#a" })).toHaveLength(60);
    await c.write([
      { DeleteRequest: { Key: { PK: "H#a", SK: "X#00" } } },
      { PutRequest: { Item: item("H#a", "Y#1") } },
    ]);
    expect((await c.query({ hash: "H#a" })).length).toBe(60);
  });

  it("orders keys as raw bytes (upper case before lower case), in both directions, and begins_with is exact", async () => {
    const c = createD1ItemClient(createSqliteD1());
    for (const sk of ["a#1", "B#1", "A#1", "%#1", "a_1", "ab1"]) await c.put(item("H#a", sk));
    expect(skOf(await c.query({ hash: "H#a" }))).toEqual(["%#1", "A#1", "B#1", "a#1", "a_1", "ab1"]);
    expect(skOf(await c.query({ hash: "H#a", descending: true }))).toEqual(["ab1", "a_1", "a#1", "B#1", "A#1", "%#1"]);
    expect(skOf(await c.query({ hash: "H#a", range: { beginsWith: "a_" } }))).toEqual(["a_1"]);
    expect(skOf(await c.query({ hash: "H#a", range: { beginsWith: "%" } }))).toEqual(["%#1"]);
    expect(skOf(await c.query({ hash: "H#a", range: { between: ["A#1", "B#1"] } }))).toEqual(["A#1", "B#1"]);
    expect(await c.query({ hash: "H#a", range: { between: ["z", "a"] } })).toEqual([]);
  });

  it("the index holds only rows that carry GSI1 attributes, and a rewrite without them drops the row out", async () => {
    const c = createD1ItemClient(createSqliteD1());
    const gsi = { GSI1PK: "OPEN#a", GSI1SK: "1#2026-01-01#1" };
    await c.put(item("H#a", "ALERT#1", gsi));
    await c.put(item("H#a", "ALERT#2"));
    expect(skOf(await c.query({ index: "GSI1", hash: "OPEN#a" }))).toEqual(["ALERT#1"]);
    await c.put(item("H#a", "ALERT#1"));
    expect(await c.query({ index: "GSI1", hash: "OPEN#a" })).toEqual([]);
  });

  it("never builds SQL from a value: a key full of quotes and SQL is stored and found as plain text", async () => {
    const db = createSqliteD1();
    const c = createD1ItemClient(db);
    const evil = "x'; DROP TABLE items; --";
    await c.put(item("H#a", evil));
    expect((await c.get("H#a", evil))?.SK).toBe(evil);
    expect(skOf(await c.query({ hash: "H#a", range: { beginsWith: "x'; DROP" } }))).toEqual([evil]);
    expect(db.ran.every((sql) => !sql.includes("DROP"))).toBe(true);
    expect(db.count()).toBe(1);
  });
});

describe("listing households for the daily job", () => {
  const hh = (id: string) => ({ id, digestOn: true, createdAt: "2026-01-01T00:00:00.000Z" });

  it("returns every household that has a record, in order, and ignores other items", async () => {
    const db = createSqliteD1();
    const repo = createD1Repository(db);
    await repo.putHousehold("hh_b", hh("hh_b"));
    await repo.putHousehold("hh_a", hh("hh_a"));
    // A household with documents but no record is not listed: the job has nothing to read for it.
    await repo.putDoc("hh_c", {
      id: "d",
      s3Key: "k",
      filename: "f.txt",
      docType: "other",
      status: "uploaded",
      uploadedAt: "2026-01-01T00:00:00.000Z",
      assetIds: [],
    });
    expect(await listD1HouseholdIds(db)).toEqual(["hh_a", "hh_b"]);
  });

  it("gives back ids that contain the key separator exactly as they were saved", async () => {
    const db = createSqliteD1();
    const repo = createD1Repository(db);
    await repo.putHousehold("a#b%c", hh("a#b%c"));
    expect(await listD1HouseholdIds(db)).toEqual(["a#b%c"]);
  });

  it("looks households up through the index made for it, not by reading every row", async () => {
    const db = createSqliteD1();
    await nextD1HouseholdIds(db, "2026-10-21", 5);
    const sql = db.ran[db.ran.length - 1]!;
    const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("2026-10-21", 5).all()).results as {
      detail: string;
    }[];
    expect(plan.map((p) => p.detail).join(" | ")).toContain("items_households");
  });

  it("does not starve late households when there are more than a day's capacity: the one waiting longest goes first", async () => {
    const db = createSqliteD1();
    const repo = createD1Repository(db);
    const ids = Array.from({ length: 5 }, (_, i) => `hh_${i}`);
    for (const id of ids) await repo.putHousehold(id, hh(id));
    // Capacity is 2 a day for 5 households. Each day the job takes what the query offers and marks it done.
    const served = new Set<string>();
    for (const day of ["2026-10-21", "2026-10-22", "2026-10-23"]) {
      const batch = await nextD1HouseholdIds(db, day, 2);
      expect(batch).toHaveLength(2);
      batch.forEach((b) => served.add(b));
      await markD1HouseholdsDone(db, batch, day);
      // Done for today means not offered again today.
      expect(await nextD1HouseholdIds(db, day, 5)).not.toEqual(expect.arrayContaining(batch));
    }
    expect([...served].sort()).toEqual(ids);
  });

  it("is empty before anyone signs in", async () => {
    expect(await listD1HouseholdIds(createSqliteD1())).toEqual([]);
  });
});
