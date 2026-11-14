import { afterEach, describe, expect, it } from "vitest";
import { parseHash } from "../hashRoute";
import { consumeDeviceLink } from "./link";

const code = "tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa";
const initialUrl = window.location.href;
afterEach(() => history.replaceState(null, "", initialUrl));

describe("device links", () => {
  it("removes a device code immediately and returns it for confirmation", () => {
    history.replaceState(null, "", `/#tc-vault=${code}`);
    expect(consumeDeviceLink()).toBe(code);
    expect(location.hash).toBe("");
  });

  it("preserves a hash route when the code accompanies it", () => {
    history.replaceState(null, "", `/#/receipts&tc-vault=${code}`);
    expect(consumeDeviceLink()).toBe(code);
    expect(location.hash).toBe("#/receipts");
    expect(parseHash(location.hash).tab).toBe("receipts");
  });

  it("removes invalid codes without returning one or changing the route", () => {
    history.replaceState(null, "", "/#/settings&tc-vault=invalid");
    expect(consumeDeviceLink()).toBeNull();
    expect(location.hash).toBe("#/settings");
  });
});
