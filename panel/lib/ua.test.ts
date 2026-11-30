import { describe, expect, it } from "vitest";
import { parseUserAgent } from "./ua";

describe("parseUserAgent", () => {
  it("classifies desktop, mobile, tablet, browsers, and OS families", () => {
    expect(
      parseUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
    ).toEqual({ device: "Desktop", browser: "Chrome", os: "macOS" });

    expect(
      parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"),
    ).toEqual({ device: "Mobile", browser: "Safari", os: "iOS" });

    expect(
      parseUserAgent("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"),
    ).toEqual({ device: "Tablet", browser: "Safari", os: "iOS" });

    expect(
      parseUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"),
    ).toEqual({ device: "Desktop", browser: "Edge", os: "Windows" });

    expect(
      parseUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36"),
    ).toEqual({ device: "Mobile", browser: "Chrome", os: "Android" });

    expect(
      parseUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0"),
    ).toEqual({ device: "Desktop", browser: "Firefox", os: "Linux" });

    expect(parseUserAgent("")).toEqual({ device: "Unknown", browser: "Unknown", os: "Unknown" });
    expect(parseUserAgent("CustomClient/1.0")).toEqual({ device: "Unknown", browser: "Other", os: "Other" });
  });
});
