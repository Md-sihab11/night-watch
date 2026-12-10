import type { Collection } from 'mongodb';
import { describe, expect, it } from 'vitest';
import type { EventDocument } from '../../src/db/documents.js';
import { HistoryRepository } from '../../src/history/history.repository.js';
import { createFakeSession, FakeCollection } from '../helpers/fake-mongo.js';

describe('HistoryRepository', () => {
  it('loads completed earlier events for one session in sequence order', async () => {
    const collection = new FakeCollection();
    collection.scriptFind([]);
    const repository = new HistoryRepository(collection as unknown as Collection<EventDocument>);

    const session = createFakeSession();
    await repository.findProcessedBefore('S-1', 9, { session: session as never });

    expect(collection.lastCallTo('find')?.args[0]).toEqual({
      session_id: 'S-1',
      seq: { $lt: 9 },
      response: { $exists: true, $ne: null },
    });
    expect(collection.lastCallTo('find')?.args[1]).toEqual({ session });
    expect(collection.lastCallTo('cursor.sort')?.args[0]).toEqual({ seq: 1 });
  });
});
