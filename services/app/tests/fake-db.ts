// A fake pg pool that records every statement, for the query helper's tests.
import type { Client, Connector } from "../lib/db";

export interface Recorded {
  text: string;
  values?: unknown[];
}

export class FakePool implements Connector {
  log: Recorded[] = [];
  released: (Error | boolean | undefined)[] = [];
  connects = 0;
  constructor(private readonly answer: (text: string, values?: unknown[]) => unknown[] = () => []) {}

  async connect(): Promise<Client> {
    this.connects++;
    return {
      query: async (text: string, values?: unknown[]) => {
        this.log.push({ text, values });
        return { rows: this.answer(text, values) as never };
      },
      release: (err?: Error | boolean) => {
        this.released.push(err);
      },
    };
  }

  texts(): string[] {
    return this.log.map((r) => r.text.replace(/\s+/g, " ").trim());
  }
}
