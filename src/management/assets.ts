import { readFile } from "node:fs/promises";
import { getAsset, isSea } from "node:sea";

export async function dashboardAsset(name: string): Promise<Buffer> {
  return isSea()
    ? Buffer.from(getAsset(name))
    : readFile(new URL(`../../public/management/${name}`, import.meta.url));
}
