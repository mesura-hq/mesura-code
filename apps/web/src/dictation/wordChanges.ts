/** Words `[oldFrom, oldTo)` of one text became `[newFrom, newTo)` of the other. */
export interface WordChange {
  readonly oldFrom: number;
  readonly oldTo: number;
  readonly newFrom: number;
  readonly newTo: number;
}

/** Past this many comparisons the two texts share too little to be worth aligning. */
const MAX_CELLS = 4_000_000;

export const splitWords = (text: string): string[] => text.split(/\s+/).filter(Boolean);

/** The changes that turn `before` into `after`, in order, on their longest common subsequence. */
export function wordChanges(
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): WordChange[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const rows = oldEnd - start;
  const columns = newEnd - start;
  if (rows === 0 && columns === 0) return [];
  if (rows === 0 || columns === 0 || rows * columns > MAX_CELLS) {
    return [{ oldFrom: start, oldTo: oldEnd, newFrom: start, newTo: newEnd }];
  }
  // lengths[row * width + column]: the common subsequence of what follows both positions.
  const width = columns + 1;
  const lengths = new Uint16Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      lengths[row * width + column] =
        before[start + row] === after[start + column]
          ? lengths[(row + 1) * width + column + 1]! + 1
          : Math.max(lengths[(row + 1) * width + column]!, lengths[row * width + column + 1]!);
    }
  }
  const changes: WordChange[] = [];
  let row = 0;
  let column = 0;
  let from = { row, column };
  const close = () => {
    if (row > from.row || column > from.column) {
      changes.push({
        oldFrom: start + from.row,
        oldTo: start + row,
        newFrom: start + from.column,
        newTo: start + column,
      });
    }
  };
  while (row < rows && column < columns) {
    if (before[start + row] === after[start + column]) {
      close();
      row += 1;
      column += 1;
      from = { row, column };
    } else if (lengths[(row + 1) * width + column]! >= lengths[row * width + column + 1]!) {
      row += 1;
    } else {
      column += 1;
    }
  }
  row = rows;
  column = columns;
  close();
  return changes;
}
