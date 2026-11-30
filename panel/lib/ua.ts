// Lightweight, zero-dependency User-Agent parser for website analytics.
// Classifies device type, browser family, and OS family from standard UA strings.

export type DeviceType = "Desktop" | "Mobile" | "Tablet" | "Unknown";

export interface ParsedUA {
  device: DeviceType;
  browser: string;
  os: string;
}

export function parseUserAgent(ua: string): ParsedUA {
  if (!ua || !ua.trim()) {
    return { device: "Unknown", browser: "Unknown", os: "Unknown" };
  }

  // Device
  let device: DeviceType = "Desktop";
  if (/ipad|tablet|(android(?!.*mobile))|kindle|silk/i.test(ua)) {
    device = "Tablet";
  } else if (/mobi|iphone|ipod|android.*mobile|blackberry|iemobile|opera mini/i.test(ua)) {
    device = "Mobile";
  }

  // OS (check iOS before macOS since iOS UAs include "like Mac OS X"; Android before Linux)
  let os = "Other";
  if (/iphone|ipad|ipod/i.test(ua)) os = "iOS";
  else if (/android/i.test(ua)) os = "Android";
  else if (/windows/i.test(ua)) os = "Windows";
  else if (/mac os x|macintosh/i.test(ua)) os = "macOS";
  else if (/cros/i.test(ua)) os = "ChromeOS";
  else if (/linux/i.test(ua)) os = "Linux";

  // Browser (order matters: Edge/Opera/Samsung/DuckDuckGo/Vivaldi/Yandex contain "Chrome" and "Safari")
  let browser = "Other";
  if (/edg(?:e|a|ios)?\//i.test(ua)) browser = "Edge";
  else if (/opr\/|opera/i.test(ua)) browser = "Opera";
  else if (/yabrowser\//i.test(ua)) browser = "Yandex";
  else if (/samsungbrowser\//i.test(ua)) browser = "Samsung Internet";
  else if (/duckduckgo\//i.test(ua)) browser = "DuckDuckGo";
  else if (/vivaldi\//i.test(ua)) browser = "Vivaldi";
  else if (/ucbrowser\//i.test(ua)) browser = "UC Browser";
  else if (/firefox\/|fxios\//i.test(ua)) browser = "Firefox";
  else if (/chrome\/|crios\//i.test(ua)) browser = "Chrome";
  else if (/safari\//i.test(ua)) browser = "Safari";

  if (device === "Desktop" && browser === "Other" && os === "Other") {
    device = "Unknown";
  }

  return { device, browser, os };
}
