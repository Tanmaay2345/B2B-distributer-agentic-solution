import { describe, expect, it } from "vitest";
import { UPLOAD_HREF, openingDocument } from "./opening";

/** What `/` opens on (D-059): the newest document waiting for review [Figma 442:2], otherwise the upload area. */
describe("openingDocument", () => {
  const doc = (id: string, status: string, createdAt: string) => ({ id, status, createdAt });

  it("picks the newest document in review", () => {
    expect(openingDocument([doc("old", "in_review", "2026-10-24T10:00:00Z"), doc("new", "in_review", "2026-10-26T10:00:00Z"), doc("approved", "populated", "2026-10-27T10:00:00Z")])).toBe("new");
  });

  it("stays on the upload area when nothing waits for review", () => {
    expect(openingDocument([])).toBeNull();
    expect(openingDocument([doc("a", "populated", "2026-10-26T10:00:00Z"), doc("b", "uploaded", "2026-10-26T11:00:00Z"), doc("c", "cancelled", "2026-10-26T12:00:00Z")])).toBeNull();
  });

  it("the Upload Doc item always leads to the upload area", () => {
    expect(UPLOAD_HREF).toBe("/?upload=1");
  });
});
