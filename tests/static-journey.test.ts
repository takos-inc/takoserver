import { test } from "bun:test";
import { staticJourney } from "./static-journey.ts";
import { memoryStore } from "./memory.ts";

test("static publication, receipt recovery, single bill and independent serving after management termination", async () => {
  const db = memoryStore();
  await staticJourney(db, async () => db);
});
