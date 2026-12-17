import { chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

// Published directories are intentionally read-only. Only relax directories
// in the unique fixture owned by this test, never the files or symlinks.
export async function removeAssetFixture(root: string): Promise<void> {
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) await removeAssetFixture(join(root, entry.name));
  }
  await rm(root, { recursive: true, force: true });
}
