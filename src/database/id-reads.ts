// Combine concurrent reads of one collection's unique string IDs. Detach the
// batch before querying so later requests always read a fresh database state.
export class IdReads<T extends { id: string }> {
  private pending?: { ids: Set<string>; rows: Promise<Map<string, T>> };

  constructor(private readonly read: (ids: string[]) => Promise<T[]>) {}

  async get(id: string): Promise<T | null> {
    if (!this.pending) {
      const ids = new Set<string>();
      const rows = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
        if (this.pending?.ids === ids) this.pending = undefined;
        const records = await this.read([...ids]);
        return new Map(records.map(row => [row.id, row]));
      });
      this.pending = { ids, rows };
    }
    const { ids, rows } = this.pending;
    ids.add(id);
    if (ids.size >= 128) this.pending = undefined;
    const record = (await rows).get(id);
    return record ? structuredClone(record) : null;
  }
}
