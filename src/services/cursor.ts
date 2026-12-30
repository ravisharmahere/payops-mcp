import { DomainError } from './errors.js';

// Keyset pagination cursor: the (createdAt, id) of the last row on the page. Opaque to the
// agent, so we can change the format later. Unlike OFFSET, it stays correct while new
// payments keep arriving, and the query stays fast on page 50.
export type Cursor = { createdAt: string; id: string };

export const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');

export function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (
      typeof c.createdAt !== 'string' ||
      typeof c.id !== 'string' ||
      Number.isNaN(Date.parse(c.createdAt))
    ) {
      throw new Error('bad shape');
    }
    return { createdAt: c.createdAt, id: c.id };
  } catch {
    throw new DomainError(
      'INVALID_INPUT',
      'The cursor is not valid. Start again without a cursor.',
    );
  }
}
