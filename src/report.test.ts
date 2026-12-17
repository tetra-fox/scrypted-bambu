import assert from "node:assert/strict";
import { test } from "node:test";

import { chamberLightModes, parseReport } from "./report.ts";

test("a report without a light list leaves the modes unknown", () => {
  assert.equal(chamberLightModes({}), undefined);
  assert.equal(chamberLightModes({ print: {} }), undefined);
});

test("both chamber lights are picked up and other lights are not", () => {
  const modes = chamberLightModes({
    print: {
      lights_report: [
        { node: "chamber_light", mode: "off" },
        { node: "chamber_light2", mode: "on" },
        { node: "work_light", mode: "flashing" }
      ]
    }
  });
  assert.deepEqual(modes, { chamber_light: "off", chamber_light2: "on" });
});

test("a light list of the wrong shape leaves the modes unknown", () => {
  assert.equal(chamberLightModes({ print: null }), undefined);
  assert.equal(chamberLightModes({ print: { lights_report: 5 } }), undefined);
});

test("light entries of the wrong shape are skipped", () => {
  const modes = chamberLightModes({
    print: {
      lights_report: [
        null,
        { node: 5, mode: "on" },
        { node: "chamber_light2", mode: 1 },
        { node: "chamber_light", mode: "on" }
      ]
    }
  });
  assert.deepEqual(modes, { chamber_light: "on" });
});

test("a payload is a report only when it is a json object", () => {
  assert.equal(parseReport(Buffer.from("not-json")), undefined);
  assert.equal(parseReport(Buffer.from("null")), undefined);
  assert.equal(parseReport(Buffer.from("[null]")), undefined);
  assert.deepEqual(parseReport(Buffer.from('{"print":{}}')), { print: {} });
});
