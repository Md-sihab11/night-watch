import type { Collection, WithId } from 'mongodb';
import type { EventDocument } from '../db/documents.js';
import { driverOptions, type RepositoryOptions } from '../repositories/common.js';

/**
 * Reads only completed events before the event being evaluated. The ordering
 * engine must call this after the current event is ready to process.
 */
export class HistoryRepository {
  constructor(private readonly events: Collection<EventDocument>) {}

  async findProcessedBefore(
    sessionId: string,
    seq: number,
    options?: RepositoryOptions,
  ): Promise<WithId<EventDocument>[]> {
    return this.events
      .find({
        session_id: sessionId,
        seq: { $lt: seq },
        response: { $exists: true, $ne: null },
      }, driverOptions(options))
      .sort({ seq: 1 })
      .toArray();
  }
}
