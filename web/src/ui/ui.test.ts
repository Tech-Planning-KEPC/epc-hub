import { describe, expect, it } from "vitest";
import { CLAIM_STATUSES } from "@shared/constants";
import { keyboardRule } from "./hooks";
import { CLAIM_STATUS_LABEL, CLAIM_STATUS_TONE, stepIndexForStatus, stepsAriaText } from "./status";
import { buttonClass } from "./Button";
import { initialOf } from "../components/StaffLayout";
import { fitScale, menuFits } from "./layoutMath";
import { cx } from "./Layout";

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
    expect(stepIndexForStatus("dept_review")).toBe(1);
    expect(stepIndexForStatus("finance_review")).toBe(3);
    expect(stepIndexForStatus("check_pending")).toBe(4);
    expect(stepIndexForStatus("check_sent")).toBe(5);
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

describe("layout math (8.3.6)", () => {
  it("scales the Letter preview down to the box, never up", () => {
    expect(fitScale(408, 816)).toBe(0.5);
    expect(fitScale(1000, 816)).toBe(1);
    expect(fitScale(0, 816)).toBe(1);
  });
  it("collapses the top menu only when it does not fit next to the logo and name menu", () => {
    expect(menuFits({ bar: 1152, logo: 150, end: 160, menu: 700, gaps: 32 })).toBe(true);
    expect(menuFits({ bar: 772, logo: 150, end: 160, menu: 700, gaps: 32 })).toBe(false);
    expect(menuFits({ bar: 0, logo: 150, end: 160, menu: 700 })).toBe(true);
    expect(menuFits({ bar: 1000, logo: 150, end: 150, menu: 700.5 })).toBe(true); // sub-pixel slack
  });
  it("joins class names", () => {
    expect(cx("a", false, null, "b")).toBe("a b");
  });
});

import { revealDelta } from "./focusReveal";
describe("revealDelta (8.3.6 ⑤)", () => {
  it("scrolls only when the field ends under the bars", () => {
    expect(revealDelta(500, 800, 120)).toBe(0);
    expect(revealDelta(700, 800, 120)).toBe(700 - (800 - 120 - 16));
  });
});
