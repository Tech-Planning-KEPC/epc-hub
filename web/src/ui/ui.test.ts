import { describe, expect, it } from "vitest";
import { CLAIM_STATUSES } from "@shared/constants";
import { keyboardRule } from "./hooks";
import { CLAIM_STATUS_LABEL, CLAIM_STATUS_TONE, stepIndexForStatus, stepsAriaText } from "./status";
import { buttonClass } from "./Button";
import { initialOf } from "../components/StaffLayout";

describe("keyboardRule (8.3.3 BottomBar)", () => {
  it("is open only when a typing field has focus and the visual viewport shrank below 75%", () => {
    expect(keyboardRule(true, 400, 844)).toBe(true);
    expect(keyboardRule(true, 700, 844)).toBe(false);
    expect(keyboardRule(false, 400, 844)).toBe(false);
    expect(keyboardRule(true, null, 844)).toBe(false);
  });
});

describe("claim status display", () => {
  it("has a label and tone for every status", () => {
    for (const s of CLAIM_STATUSES) {
      expect(CLAIM_STATUS_LABEL[s]).toBeTruthy();
      expect(CLAIM_STATUS_TONE[s]).toBeTruthy();
    }
    expect(CLAIM_STATUS_LABEL.deposited).toBe("완료");
    expect(CLAIM_STATUS_TONE.deposited).toBe("done");
    expect(CLAIM_STATUS_LABEL.rejected).toBe("반려됨");
  });
  it("maps statuses to the six steps", () => {
    expect(stepIndexForStatus("dept_review")).toBe(0);
    expect(stepIndexForStatus("finance_review")).toBe(2);
    expect(stepIndexForStatus("deposited")).toBe(5);
    expect(stepIndexForStatus("rejected")).toBeNull();
    expect(stepsAriaText(2, "재정부 승인 대기")).toBe("6단계 중 3단계: 재정부 승인 대기");
  });
});

describe("buttonClass", () => {
  it("keeps the legacy class names", () => {
    expect(buttonClass({ variant: "primary" })).toBe("btn primary big block-phone");
    expect(buttonClass({ variant: "text" })).toBe("btn text");
    expect(buttonClass({ variant: "danger-solid", block: true })).toBe("btn danger big block");
  });
});

describe("initialOf", () => {
  it("takes the first character", () => {
    expect(initialOf("홍길동")).toBe("홍");
    expect(initialOf(" Kim")).toBe("K");
  });
});
