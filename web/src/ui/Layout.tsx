// Layout parts for design 8.3.6 (정렬·겹침 규칙). Styles live in src/styles.css (section 4, "Layout").
//   <FilterGrid actions={<Button variant="text">조건 지우기</Button>}>
//     <Field …/> <GridPair><Field 부터/><Field 까지/></GridPair> <Field …/>
//   </FilterGrid>
//   <FormGrid> <Field …/> <Field …/> </FormGrid>
//   <InlineField action={<button className="btn">추가</button>}><input className="ui-input" …/></InlineField>
//   <Stack> <div className="card">…</div> <ClaimList …/> </Stack>
// Grids: one column on phones (and whenever the grid itself is narrower than two 200px columns), otherwise
// repeat(auto-fill, minmax(200px, 1fr)). Every cell and inner wrapper has min-width: 0, controls are width 100%.
// GridPair (부터·까지, 금액·날짜) is two columns but stacks when ITS OWN width is too narrow (@container; without
// container-query support it stacks below 640px). InlineField wraps the buttons under the control when they do not
// fit, and always stacks when the InlineField itself is narrower than about 280px (a 360px phone's card).
import type { HTMLAttributes, ReactNode } from "react";

type DivProps = Omit<HTMLAttributes<HTMLDivElement>, "children">;

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

interface GridProps extends DivProps {
  children: ReactNode;
  /** Shown in a full-width last row, right-aligned (e.g. a [조건 지우기] text button). */
  actions?: ReactNode;
}

function Grid({ kind, children, actions, className, ...rest }: GridProps & { kind: "filter" | "form" }) {
  return (
    <div className={cx("ui-grid-wrap", className)} {...rest}>
      <div className={cx("ui-grid", `ui-${kind}-grid`)}>
        {children}
        {actions != null && <div className="ui-grid-actions">{actions}</div>}
      </div>
    </div>
  );
}

/** Search / filter conditions (design 8.3.6 rule 1). */
export function FilterGrid(props: GridProps) {
  return <Grid kind="filter" {...props} />;
}

/** Ordinary form fields laid out in a grid (design 8.3.6 rule 1). */
export function FormGrid(props: GridProps) {
  return <Grid kind="form" {...props} />;
}

/** A short pair of fields (부터·까지) that shares one row and stacks when its cell is too narrow. */
export function GridPair({ children, className, ...rest }: DivProps & { children: ReactNode }) {
  return (
    <div className={cx("ui-grid-pair", className)} {...rest}>
      <div className="ui-grid-pair-inner">{children}</div>
    </div>
  );
}

interface InlineFieldProps extends DivProps {
  /** The control (one input or select). */
  children: ReactNode;
  /** Button(s) placed after the control; they never shrink and move under the control when narrow. */
  action?: ReactNode;
  /** Short code inputs (6-digit codes): the control does not stretch beyond the code width. */
  narrow?: boolean;
}

/** An input and its button on one line (design 8.3.6 rule 3). */
export function InlineField({ children, action, narrow, className, ...rest }: InlineFieldProps) {
  return (
    <div className={cx("ui-inline-wrap", className)} {...rest}>
      <div className={cx("ui-inline", narrow && "narrow")}>
        <div className="ui-inline-control">{children}</div>
        {action != null && <div className="ui-inline-action">{action}</div>}
      </div>
    </div>
  );
}

export type StackGap = "card" | "field" | "small";

/** Vertical list of cards / groups with the token gap (16px between cards, design 8.3.6 rule 4). */
export function Stack({ children, gap = "card", className, ...rest }: DivProps & { children: ReactNode; gap?: StackGap }) {
  return (
    <div className={cx("ui-stack", gap !== "card" && `gap-${gap}`, className)} {...rest}>
      {children}
    </div>
  );
}
