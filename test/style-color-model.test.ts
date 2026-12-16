import { expect, test } from "bun:test";
import { hsvToRgb, parseChannels, parseHex, planePoint, rgbToHsv, toHex } from "../src/style-color-model";

test("RGB round-trips exactly across hues and color boundaries", () => {
  for (const r of [0, 1, 25, 127, 254, 255]) for (const g of [0, 1, 25, 127, 254, 255]) for (const b of [0, 1, 25, 127, 254, 255]) {
    expect(hsvToRgb(rgbToHsv([r, g, b]))).toEqual([r, g, b]);
  }
  expect(toHex(hsvToRgb({ h: 120, s: 1, v: 1 }))).toBe("#00FF00");
  expect(toHex(hsvToRgb({ h: 360, s: 1, v: 1 }))).toBe("#FF0000");
});

test("gray retains hue; black retains hue and saturation", () => {
  let hsv = rgbToHsv([127, 127, 127], { h: 210, s: .7, v: .9 });
  expect(hsv).toEqual({ h: 210, s: 0, v: 127 / 255 });
  expect(hsvToRgb(hsv)).toEqual([127, 127, 127]);
  hsv = rgbToHsv([0, 0, 0], { h: 210, s: .7, v: .9 });
  expect(hsv).toEqual({ h: 210, s: .7, v: 0 });
  expect(hsvToRgb(hsv)).toEqual([0, 0, 0]);
});

test("partial and non-byte inputs are not writeable, pointer coordinates clamp", () => {
  expect(parseHex("#12EE")).toBeUndefined();
  expect(parseHex("#5Ee7AC")).toEqual([94, 231, 172]);
  expect(parseChannels(["0", "", "255"])).toBeUndefined();
  expect(parseChannels(["0", "256", "255"])).toBeUndefined();
  expect(parseChannels(["0", "16", "255"])).toEqual([0, 16, 255]);
  expect(planePoint(-.5, 1.1, { h: 56, s: .4, v: .7 })).toEqual({ h: 56, s: 0, v: 0 });
});
