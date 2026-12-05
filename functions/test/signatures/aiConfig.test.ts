import { afterEach, expect, it, vi } from "vitest";
import { signatureInferUrl } from "../../src/signatures/aiConfig";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["https://signatureinfer-example-uw.a.run.app", "https://signatureinfer-example-uw.a.run.app"],
  ["https://signatureinfer-example.run.app/", "https://signatureinfer-example.run.app"],
  ["https://signatureinfer-example.a.run.app.invalid", null],
  ["https://signatureinfer-example.a.run.app/status", null],
  ["https://signatureinfer-example.a.run.app/?other=1", null],
  ["http://signatureinfer-example.a.run.app", null],
])("validates the private inference URL %s", (url, expected) => {
  vi.stubEnv("SIGNATURE_INFER_URL", url);
  expect(signatureInferUrl()).toBe(expected);
});
