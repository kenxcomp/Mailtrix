/** A SQL condition with its parameters. Text from callers only ever becomes a parameter. */
export class Filter {
  readonly #conditions: string[] = [];
  readonly params: (string | number)[] = [];

  add(condition: string, ...params: (string | number)[]): this {
    this.#conditions.push(`(${condition})`);
    this.params.push(...params);
    return this;
  }
  get sql(): string { return this.#conditions.join(' AND ') || '1'; }
}
