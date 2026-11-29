import { readFileSync } from "node:fs";
import { z } from "zod";

const PackageVersionSchema = z.object({
  version: z.string().min(1),
});

export const DEFAULT_VERSION = "0.1.0";

export function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = PackageVersionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.version : DEFAULT_VERSION;
  } catch {
    return DEFAULT_VERSION;
  }
}
