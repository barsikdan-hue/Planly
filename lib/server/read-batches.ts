// Bound the number of selected parent IDs per batch, not their history length.
const READ_BATCH_SIZE = 64;

export function* readBatches<T>(rows: readonly T[]): Generator<T[]> {
  for (let offset = 0; offset < rows.length; offset += READ_BATCH_SIZE) {
    yield rows.slice(offset, offset + READ_BATCH_SIZE);
  }
}

// Preserve input order within every group (including database sort tie-breaks).
export function groupRows<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}
