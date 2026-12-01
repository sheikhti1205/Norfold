import { describe, expect, it } from "vitest";
import {
  PICKER_GEOMETRY_BUCKET_PX,
  PICKER_GEOMETRY_KEY_PREFIX,
  PICKER_GEOMETRY_LOCAL_ACCOUNT,
  PICKER_GEOMETRY_MAX_BUCKETS,
  PICKER_MIN_HEIGHT_PX,
  clampPickerHeight,
  pickerBucket,
  pickerGeometryStorageKey,
  pickerHeightBounds,
  readPickerGeometry,
  writePickerGeometry,
  type PickerGeometryStorage,
} from "./pickerGeometry";

/** A `localStorage` stand-in backed by a Map. */
function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string): string | null => data.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      data.set(key, value);
    },
    raw: (key: string): string | null => data.get(key) ?? null,
  };
}

describe("pickerBucket", () => {
  it("gives portrait and landscape different memories", () => {
    expect(pickerBucket(375, 812)).not.toBe(pickerBucket(812, 375));
    expect(pickerBucket(375, 812)).toBe("360x800");
    expect(pickerBucket(812, 375)).toBe("800x360");
  });

  it("keeps one memory for a resize inside the same bucket", () => {
    expect(pickerBucket(375, 812)).toBe(pickerBucket(378, 810));
    expect(pickerBucket(376, 818)).toBe("360x800");
  });

  it("quantises each axis to the 40px grid", () => {
    expect(pickerBucket(399, 400)).toBe("400x400");
    expect(pickerBucket(401, 399)).toBe("400x400");
    expect(PICKER_GEOMETRY_BUCKET_PX).toBe(40);
  });

  it("falls back to a zero bucket instead of NaN for a nonsense viewport", () => {
    expect(pickerBucket(0, 0)).toBe("0x0");
    expect(pickerBucket(Number.NaN, -5)).toBe("0x0");
  });
});

describe("picker geometry memory", () => {
  it("round-trips one height per account and screen", () => {
    const storage = memoryStorage();
    writePickerGeometry("account-a", "360x800", { heightPx: 300, widthPx: 375 }, storage);
    writePickerGeometry("account-a", "800x360", { heightPx: 216, widthPx: 812 }, storage);
    writePickerGeometry("account-b", "360x800", { heightPx: 260, widthPx: 375 }, storage);

    expect(readPickerGeometry("account-a", "360x800", storage)).toEqual({ heightPx: 300, widthPx: 375 });
    expect(readPickerGeometry("account-a", "800x360", storage)).toEqual({ heightPx: 216, widthPx: 812 });
    // Switching accounts on the same device keeps each one's own choice.
    expect(readPickerGeometry("account-b", "360x800", storage)).toEqual({ heightPx: 260, widthPx: 375 });
    expect(readPickerGeometry("account-b", "800x360", storage)).toBeNull();
  });

  it("uses one key per account under the versioned prefix", () => {
    expect(pickerGeometryStorageKey("account-a")).toBe(`${PICKER_GEOMETRY_KEY_PREFIX}account-a`);
    expect(pickerGeometryStorageKey("")).toBe(`${PICKER_GEOMETRY_KEY_PREFIX}${PICKER_GEOMETRY_LOCAL_ACCOUNT}`);
    expect(pickerGeometryStorageKey(null)).toBe(`${PICKER_GEOMETRY_KEY_PREFIX}${PICKER_GEOMETRY_LOCAL_ACCOUNT}`);
  });

  it("degrades a corrupt or absent value to no memory, without throwing", () => {
    const storage = memoryStorage();
    storage.setItem(pickerGeometryStorageKey("account-a"), "{not json");
    expect(readPickerGeometry("account-a", "360x800", storage)).toBeNull();
    expect(readPickerGeometry("nobody", "360x800", storage)).toBeNull();

    storage.setItem(pickerGeometryStorageKey("account-a"), JSON.stringify({ "360x800": { heightPx: "tall" } }));
    expect(readPickerGeometry("account-a", "360x800", storage)).toBeNull();

    storage.setItem(pickerGeometryStorageKey("account-a"), JSON.stringify([1, 2, 3]));
    expect(readPickerGeometry("account-a", "360x800", storage)).toBeNull();
  });

  it("drops the oldest bucket when the map is full", () => {
    const storage = memoryStorage();
    for (let index = 0; index < PICKER_GEOMETRY_MAX_BUCKETS; index += 1) {
      writePickerGeometry("account-a", `bucket-${index}`, { heightPx: 200 + index, widthPx: 400 }, storage);
    }
    writePickerGeometry("account-a", `bucket-${PICKER_GEOMETRY_MAX_BUCKETS}`, { heightPx: 999, widthPx: 400 }, storage);

    expect(readPickerGeometry("account-a", "bucket-0", storage)).toBeNull();
    expect(readPickerGeometry("account-a", `bucket-${PICKER_GEOMETRY_MAX_BUCKETS}`, storage)?.heightPx).toBe(999);
    const stored = JSON.parse(storage.raw(pickerGeometryStorageKey("account-a")) ?? "{}") as Record<string, unknown>;
    expect(Object.keys(stored)).toHaveLength(PICKER_GEOMETRY_MAX_BUCKETS);
  });

  it("keeps a bucket that is written again, and moves it to the fresh end", () => {
    const storage = memoryStorage();
    writePickerGeometry("account-a", "old", { heightPx: 200, widthPx: 400 }, storage);
    writePickerGeometry("account-a", "old", { heightPx: 240, widthPx: 400 }, storage);
    const stored = JSON.parse(storage.raw(pickerGeometryStorageKey("account-a")) ?? "{}") as Record<string, unknown>;
    expect(Object.keys(stored)).toEqual(["old"]);
    expect(readPickerGeometry("account-a", "old", storage)?.heightPx).toBe(240);
  });

  it("never throws when storage refuses to read or write", () => {
    const refusing: PickerGeometryStorage = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("full"); },
    };
    expect(() => writePickerGeometry("account-a", "360x800", { heightPx: 300, widthPx: 375 }, refusing)).not.toThrow();
    expect(readPickerGeometry("account-a", "360x800", refusing)).toBeNull();
    expect(() => writePickerGeometry("account-a", "360x800", { heightPx: 300, widthPx: 375 }, null)).not.toThrow();
  });
});

describe("picker height bounds", () => {
  it("keeps the three-row floor and the viewport ceiling, in that order", () => {
    const bounds = pickerHeightBounds(216);
    expect(bounds).toEqual({ min: PICKER_MIN_HEIGHT_PX, max: 216 });
    expect(pickerHeightBounds(216).min).toBe(190);
    expect(pickerHeightBounds(216).min).toBeLessThan(pickerHeightBounds(216).max);
  });

  it("clamps a restored height into the floor..ceiling band", () => {
    expect(clampPickerHeight(120, 216)).toBe(190);
    expect(clampPickerHeight(400, 216)).toBe(216);
    // A 260px height fits the 447px ceiling of an 812px portrait window, so a
    // rotation back to portrait keeps it; the 216px landscape ceiling is the
    // hard rule, so a rotation to landscape brings it into the band.
    expect(clampPickerHeight(260, 447)).toBe(260);
    expect(clampPickerHeight(260, 216)).toBe(216);
    expect(clampPickerHeight(Number.NaN, 216)).toBe(190);
  });

  it("yields the floor to the ceiling on a viewport shorter than the floor", () => {
    // 55% of a 300px-tall window is 165px: the safety ceiling is the hard rule,
    // and the pair stays ordered for the separator's aria values.
    const bounds = pickerHeightBounds(165);
    expect(bounds).toEqual({ min: 165, max: 165 });
    expect(clampPickerHeight(190, 165)).toBe(165);
  });

  it("falls back to the floor when nothing has measured a viewport", () => {
    expect(pickerHeightBounds(0)).toEqual({ min: PICKER_MIN_HEIGHT_PX, max: PICKER_MIN_HEIGHT_PX });
  });
});
