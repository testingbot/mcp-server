// Driving one TestingBot browser or device, step by step, without a test
// framework: start, look (screenshot, elements), act (tap, type, swipe, press,
// openUrl), stop.
//
//   const hub = new HubClient({ auth: { basic: `${key}:${secret}` } });
//   const target = buildCapabilities({ platform: "Android", deviceName: "Pixel 9", app: "tb://..." }, labels);
//   const device = await Device.start(hub, target);
//   await device.screenshot();
//   await device.tap({ x: 180, y: 640 });
//   await device.stop();
//
// This directory knows nothing about MCP, accounts or stored sessions, and
// imports nothing from the rest of the server (tests/device/boundary.test.ts),
// so it can become a package of its own when something outside this repository
// needs it.
export * from "./capabilities.js";
export * from "./device.js";
export * from "./elements.js";
export * from "./errors.js";
export * from "./hub-client.js";
export * from "./screenshot.js";
