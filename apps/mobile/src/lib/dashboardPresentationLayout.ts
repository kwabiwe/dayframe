export function dashboardPresentationLayout(width: number, fontScale: number) {
  const textScale = Math.max(1, fontScale);
  // A time gutter and seven readable block columns, or three days and the same gutter.
  const calendarColumns = width >= 56 + 7 * 128 * textScale ? 7
    : width >= 56 + 3 * 170 * textScale ? 3
    : 1;
  // At least 320 points for the controls/timeline and 300 for the detail column, with room
  // for both page margins and their gutter. Let accessibility text keep the full line.
  const split = width >= 52 + 620 * textScale;
  return { calendarColumns, split } as const;
}
