// Thumbnail URLs in the Storage emulator must carry a download token (a bare ?alt=media URL gets 403 from rules).
import { describe, expect, it } from "vitest";
import { bucket } from "../../src/lib/firebase";
import { storageEmulatorHost, thumbUrl } from "../../src/duplicates/thumbs";

describe("thumbUrl (emulator)", () => {
  it("returns null for missing path or missing object", async () => {
    expect(await thumbUrl(null)).toBeNull();
    expect(await thumbUrl(`thumbnails/none/${Date.now()}/1.jpg`)).toBeNull();
  });

  it("returns a download-token URL that the emulator serves", async () => {
    expect(storageEmulatorHost()).toBeTruthy();
    const path = `thumbnails/claim-t/${Date.now()}/1.jpg`;
    await bucket().file(path).save(Buffer.from("jpeg-bytes"), { contentType: "image/jpeg" });
    const url = await thumbUrl(path);
    expect(url).toMatch(/\?alt=media&token=[0-9a-f-]{36}$/);
    const res = await fetch(url!);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("jpeg-bytes");
    // Token is reused, not rotated per call.
    expect(await thumbUrl(path)).toBe(url);
  });
});
