import { describe, expect, it } from "vitest";
import { csvFields } from "../lib/csv";

describe("csvFields", () => {
  it("splits plain, quoted and escaped fields", () => {
    expect(csvFields("a, b ,c")).toEqual(["a", "b", "c"]);
    expect(csvFields('"acme, inc",2026-11,"1,000.00"')).toEqual(["acme, inc", "2026-11", "1,000.00"]);
    expect(csvFields('"say ""hi""",x')).toEqual(['say "hi"', "x"]);
    expect(csvFields("a,,")).toEqual(["a", "", ""]);
  });
});
