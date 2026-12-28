// The sandbox authorization server fetches Client ID Metadata Documents from
// URLs a client names. It must refuse anything that is not a public https host.
import { describe, expect, it, vi } from "vitest";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup }));

import { fetchClientDocument, isPublicAddress } from "../../sandbox/dev-authz.js";

describe("isPublicAddress", () => {
  it.each([
    ["127.0.0.1", 4],
    ["10.1.2.3", 4],
    ["172.16.0.1", 4],
    ["172.31.255.255", 4],
    ["192.168.1.1", 4],
    ["169.254.169.254", 4],
    ["100.64.0.1", 4],
    ["0.0.0.0", 4],
    ["224.0.0.1", 4],
    ["255.255.255.255", 4],
    ["::1", 6],
    ["::", 6],
    ["fd00::1", 6],
    ["fe80::1", 6],
    ["::ffff:127.0.0.1", 6],
    ["::ffff:10.0.0.1", 6],
  ])("refuses %s", (address, family) => {
    expect(isPublicAddress(address, family)).toBe(false);
  });

  it.each([
    ["8.8.8.8", 4],
    ["172.32.0.1", 4],
    ["104.18.0.1", 4],
    ["2606:4700::1111", 6],
  ])("allows %s", (address, family) => {
    expect(isPublicAddress(address, family)).toBe(true);
  });
});

describe("fetchClientDocument", () => {
  it("refuses http and URLs with credentials without resolving", async () => {
    lookup.mockClear();
    expect(await fetchClientDocument("http://example.com/client.json")).toBeNull();
    expect(await fetchClientDocument("https://user:pw@example.com/client.json")).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    ["a loopback address", [{ address: "127.0.0.1", family: 4 }]],
    ["the cloud metadata address", [{ address: "169.254.169.254", family: 4 }]],
    ["a private IPv6 address", [{ address: "fd00::1", family: 6 }]],
    [
      "a public and a private address",
      [
        { address: "8.8.8.8", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    ],
    ["nothing", []],
  ])("refuses a host that resolves to %s", async (_label, addresses) => {
    lookup.mockResolvedValueOnce(addresses);
    expect(await fetchClientDocument("https://client.example/client.json")).toBeNull();
  });

  it("refuses an IP-literal host on a private range", async () => {
    lookup.mockResolvedValueOnce([{ address: "192.168.0.10", family: 4 }]);
    expect(await fetchClientDocument("https://192.168.0.10/client.json")).toBeNull();
    lookup.mockResolvedValueOnce([{ address: "::1", family: 6 }]);
    expect(await fetchClientDocument("https://[::1]/client.json")).toBeNull();
    expect(lookup).toHaveBeenLastCalledWith("::1", { all: true });
  });
});
