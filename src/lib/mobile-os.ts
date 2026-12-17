import { z } from "zod";

// startSession takes "Android" / "iOS" while the catalog tools used to accept
// only lowercase, so an agent that copied the casing from one tool into another
// got a validation error. Accept the common spellings and compare lowercased.
// (An enum rather than z.preprocess, so the JSON schema still lists the values.)
export const MOBILE_OS_VALUES = ["android", "ios", "Android", "iOS", "ANDROID", "IOS"] as const;

export const mobileOs = () => z.enum(MOBILE_OS_VALUES);

export const normalizeMobileOs = (value: string): "android" | "ios" =>
  value.toLowerCase() === "ios" ? "ios" : "android";
