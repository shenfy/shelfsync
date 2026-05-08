import { describe, it, expect, beforeEach } from 'vitest';
import { D1Database } from '@cloudflare/workers-types';

type D1Result = {
  results?: any[];
  meta?: { last_row_id?: number; changes?: number };
  success: boolean;
};

const mockD1 = (): D1Database => {
  const books: any[] = [];
  const bookIdentities: any[] = [];
  const progress: any[] = [];
  let bookIdCounter = 1;
  let identityIdCounter = 1;
  let progressIdCounter = 1;

  const findProgress = (book_id: number) => progress.find(p => p.book_id === book_id) ?? null;

  const makeStatement = (query: string) => {
    const boundArgs: any[] = [];
    const stmt = {
      bind: (...args: any[]) => { boundArgs.push(...args); return stmt; },
      first: async <T>(): Promise<T | null> => {
        // Specific queries FIRST, generic catches LAST
        if (query.includes('SELECT percentage FROM progress WHERE book_id')) {
          return findProgress(boundArgs[0]) as T ?? null;
        }
        if (query.includes('SELECT progress, percentage')) {
          return findProgress(boundArgs[0]) as T ?? null;
        }
        if (query.includes('SELECT id FROM book_identities WHERE book_id')) {
          return (bookIdentities.find(bi => bi.book_id === boundArgs[0]) as T) ?? null;
        }
        if (query.includes('SELECT book_id FROM book_identities WHERE hash')) {
          return (bookIdentities.find(bi => bi.hash === boundArgs[0]) as T) ?? null;
        }
        if (query.includes('SELECT id, book_id FROM book_identities WHERE hash')) {
          return (bookIdentities.find(bi => bi.hash === boundArgs[0]) as T) ?? null;
        }
        if (query.includes('FROM book_identities WHERE hash')) {
          return (bookIdentities.find(bi => bi.hash === boundArgs[0]) as T) ?? null;
        }
        if (query.includes('FROM books WHERE id')) {
          return (books.find(b => b.id === boundArgs[0]) as T) ?? null;
        }
        if (query.includes('SELECT id FROM books WHERE title')) {
          return (books.find(b => b.title === boundArgs[0] && b.authors === boundArgs[1]) as T) ?? null;
        }
        return null;
      },
      run: async (): Promise<D1Result> => {
        if (query.includes('INSERT INTO books')) {
          const id = bookIdCounter++;
          books.push({ id, title: boundArgs[0], authors: boundArgs[1], created_at: Date.now() });
          return { success: true, meta: { last_row_id: id } };
        }
        if (query.includes('INSERT INTO book_identities')) {
          const id = identityIdCounter++;
          bookIdentities.push({ id, book_id: boundArgs[0], hash: boundArgs[1], filename: boundArgs[2], updated_at: Math.floor(Date.now() / 1000) });
          return { success: true, meta: { last_row_id: id } };
        }
        if (query.includes('INTO progress')) {
          const id = progressIdCounter++;
          const existing = progress.findIndex(p => p.book_id === boundArgs[0]);
          const row = { id, book_id: boundArgs[0], progress: boundArgs[1], percentage: boundArgs[2], timestamp: Math.floor(Date.now() / 1000) };
          if (existing >= 0) {
            progress[existing] = { ...progress[existing], ...row };
          } else {
            progress.push(row);
          }
          return { success: true, meta: { last_row_id: id } };
        }
        if (query.includes('DELETE FROM progress WHERE book_id')) {
          const idx = progress.findIndex(p => p.book_id === boundArgs[0]);
          if (idx !== -1) progress.splice(idx, 1);
          return { success: true };
        }
        if (query.includes('DELETE FROM books WHERE id')) {
          const idx = books.findIndex(b => b.id === boundArgs[0]);
          if (idx !== -1) books.splice(idx, 1);
          return { success: true };
        }
        if (query.includes('UPDATE book_identities SET book_id')) {
          const ident = bookIdentities.find(bi => bi.id === boundArgs[1]);
          if (ident) ident.book_id = boundArgs[0];
          return { success: true };
        }
        return { success: true };
      },
      all: async <T>(): Promise<{ results: T[] }> => {
        if (query.includes('FROM books')) {
          if (query.includes('LEFT JOIN book_identities') && query.includes('GROUP BY b.id')) {
            const result = books.map(b => {
              const identities = bookIdentities.filter(bi => bi.book_id === b.id);
              const prog = findProgress(b.id);
              return {
                id: b.id, title: b.title, authors: b.authors,
                hash_count: identities.length,
                furthest_pct: prog?.percentage ?? null,
                last_ts: prog?.timestamp ?? null,
              } as T;
            });
            return { results: result };
          }
          return { results: books as T[] };
        }
        if (query.includes('FROM book_identities')) {
          if (query.includes('WHERE book_id')) {
            const book_id = boundArgs[0];
            return { results: bookIdentities.filter(bi => bi.book_id === book_id).map(bi => ({ hash: bi.hash, filename: bi.filename, updated_at: bi.updated_at ?? null })) as T[] };
          }
          const result = bookIdentities
            .map(bi => {
              const book = books.find(b => b.id === bi.book_id);
              if (!book) return null;
              if (book.title !== 'Untitled' && book.authors !== '' && book.authors !== null) return null;
              const prog = findProgress(bi.book_id);
              return {
                hash: bi.hash, filename: bi.filename,
                percentage: prog?.percentage ?? null,
                progress: prog?.progress ?? null,
                timestamp: prog?.timestamp ?? null,
                book_id: bi.book_id, title: book.title, authors: book.authors,
              } as T;
            })
            .filter(Boolean);
          return { results: result as T[] };
        }
        return { results: [] };
      },
    };
    return stmt;
  };

  return {
    prepare: (query: string) => makeStatement(query),
  } as unknown as D1Database;
};

const API_KEY = 'test-api-key';

const makeEnv = (d1?: D1Database) => ({
  DB: d1 ?? mockD1(),
  API_KEY,
});

describe('ShelfSync API', () => {

  describe('PUT /sync/progress', () => {
    it('creates book and identity on first push', async () => {
      const { handlePushProgress } = await import('../src/index.ts');
      const env = makeEnv();

      const req = new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
          metadata: { title: 'Test Book', authors: 'Test Author', filename: 'test.epub' },
          progress: 'urn:10',
          percentage: 0.5,

        }),
      });

      const res = await handlePushProgress(req, env);
      expect(res.status).toBe(200);
    });

    it('rejects push behind server max without force', async () => {
      const { handlePushProgress } = await import('../src/index.ts');
      const env = makeEnv();

      const req1 = new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
          metadata: { title: 'Test Book', authors: 'Test Author' },
          progress: 'urn:80',
          percentage: 0.8,

        }),
      });
      await handlePushProgress(req1, env);

      const req2 = new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
          metadata: { title: 'Test Book', authors: 'Test Author' },
          progress: 'urn:20',
          percentage: 0.2,

        }),
      });

      const res = await handlePushProgress(req2, env);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.server_percentage).toBe(0.8);
    });

    it('accepts push behind with force=true', async () => {
      const { handlePushProgress } = await import('../src/index.ts');
      const env = makeEnv();

      const req1 = new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
          metadata: { title: 'Test Book', authors: 'Test Author' },
          progress: 'urn:80',
          percentage: 0.8,

        }),
      });
      await handlePushProgress(req1, env);

      const req2 = new Request('http://localhost/sync/progress?force=true', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
          metadata: { title: 'Test Book', authors: 'Test Author' },
          progress: 'urn:20',
          percentage: 0.2,

          force: true,
        }),
      });

      const res = await handlePushProgress(req2, env);
      expect(res.status).toBe(200);
    });

    it('rejects push without auth', async () => {
      const { handlePushProgress } = await import('../src/index.ts');
      const env = makeEnv();

      const req = new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
          progress: 'urn:10',
          percentage: 0.5,

        }),
      });

      const res = await handlePushProgress(req, env);
      expect(res.status).toBe(401);
    });

    it('rejects push with missing fields', async () => {
      const { handlePushProgress } = await import('../src/index.ts');
      const env = makeEnv();

      const req = new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'abc123',
        }),
      });

      const res = await handlePushProgress(req, env);
      expect(res.status).toBe(400);
    });
  });

  describe('GET /sync/progress/:hash', () => {
    it('returns null progress for unknown hash', async () => {
      const { handlePullProgress } = await import('../src/index.ts');
      const env = makeEnv();

      const url = new URL('http://localhost/sync/progress/unknownhash');
      const res = await handlePullProgress(url, env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.percentage).toBeNull();
    });

    it('returns furthest progress for known hash', async () => {
      const { handlePushProgress, handlePullProgress } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'pull-test',
          metadata: { title: 'Pull Test', authors: 'Tester' },
          progress: 'urn:50',
          percentage: 0.5,

        }),
      }), env);

      const url = new URL('http://localhost/sync/progress/pull-test');
      const res = await handlePullProgress(url, env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.percentage).toBe(0.5);
    });
  });

  describe('GET /books', () => {
    it('returns empty list initially', async () => {
      const { handleListBooks } = await import('../src/index.ts');
      const env = makeEnv();

      const res = await handleListBooks(env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.books).toEqual([]);
    });
  });

  describe('GET /books/:id/hashes', () => {
    it('returns hashes for a book', async () => {
      const { handlePushProgress, handleListBookHashes } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'hash1',
          metadata: { title: 'Test Book', authors: 'Author' },
          progress: 'urn:10',
          percentage: 0.1,
        }),
      }), env);

      const res = await handleListBookHashes(env, '1');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.hashes.length).toBe(1);
      expect(body.hashes[0].hash).toBe('hash1');
    });

    it('returns 404 for non-existent book', async () => {
      const { handleListBookHashes } = await import('../src/index.ts');
      const env = makeEnv();

      const res = await handleListBookHashes(env, '999');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /books/:id/link', () => {
    it('rejects link for non-existent book', async () => {
      const { handleLinkBook } = await import('../src/index.ts');
      const env = makeEnv();

      const req = new Request('http://localhost/books/999/link', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'somehash' }),
      });

      const res = await handleLinkBook(req, env, '999');
      expect(res.status).toBe(404);
    });

    it('rejects link for non-existent hash', async () => {
      const { handlePushProgress, handleLinkBook } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'abc', metadata: { title: 'Book1', authors: 'A' }, progress: 'urn:10', percentage: 0.1 }),
      }), env);

      const req = new Request('http://localhost/books/1/link', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'nonexistent' }),
      });

      const res = await handleLinkBook(req, env, '1');
      expect(res.status).toBe(404);
    });

    it('moves hash and keeps target progress when overwrite_progress is false', async () => {
      const { handlePushProgress, handleLinkBook, handleListBooks } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h1', metadata: { title: 'Source', authors: 'A' }, progress: 'urn:50', percentage: 0.5 }),
      }), env);
      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h2', metadata: { title: 'Target', authors: 'B' }, progress: 'urn:80', percentage: 0.8 }),
      }), env);

      const req = new Request('http://localhost/books/2/link', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h1', overwrite_progress: false }),
      });

      const res = await handleLinkBook(req, env, '2');
      expect(res.status).toBe(200);

      const listRes = await handleListBooks(env);
      const list = await listRes.json();
      expect(list.books.length).toBe(1);
      expect(list.books[0].title).toBe('Target');
      expect(list.books[0].furthest_pct).toBe(0.8);
    });

    it('moves hash and overwrites target progress when overwrite_progress is true', async () => {
      const { handlePushProgress, handleLinkBook, handleListBooks } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h1', metadata: { title: 'Source', authors: 'A' }, progress: 'urn:50', percentage: 0.5 }),
      }), env);
      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h2', metadata: { title: 'Target', authors: 'B' }, progress: 'urn:10', percentage: 0.1 }),
      }), env);

      const req = new Request('http://localhost/books/2/link', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h1', overwrite_progress: true }),
      });

      const res = await handleLinkBook(req, env, '2');
      expect(res.status).toBe(200);

      const listRes = await handleListBooks(env);
      const list = await listRes.json();
      expect(list.books.length).toBe(1);
      expect(list.books[0].title).toBe('Target');
      expect(list.books[0].furthest_pct).toBe(0.5);
    });

    it('returns already linked when hash is already on target book', async () => {
      const { handlePushProgress, handleLinkBook } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h1', metadata: { title: 'Book1', authors: 'A' }, progress: 'urn:10', percentage: 0.1 }),
      }), env);

      const req = new Request('http://localhost/books/1/link', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'h1' }),
      });

      const res = await handleLinkBook(req, env, '1');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.message).toBe('Already linked');
    });
  });

  describe('DELETE /books/:id', () => {
    it('deletes book', async () => {
      const { handlePushProgress, handleDeleteBook, handleListBooks } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hash: 'del-hash',
          metadata: { title: 'To Delete', authors: 'Tester' },
          progress: 'urn:10',
          percentage: 0.1,
        }),
      }), env);

      const listRes1 = await handleListBooks(env);
      const list1 = await listRes1.json();
      const bookId = list1.books[0].id;

      const delRes = await handleDeleteBook(env, String(bookId));
      expect(delRes.status).toBe(200);

      const listRes2 = await handleListBooks(env);
      const list2 = await listRes2.json();
      expect(list2.books).toEqual([]);
    });
  });

  describe('POST /sync/progress/pull', () => {
    it('returns progress when hash exists', async () => {
      const { handlePushProgress, handlePullByMetadata } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'known-hash', metadata: { title: 'My Book', authors: 'Author' }, progress: 'urn:50', percentage: 0.5 }),
      }), env);

      const req = new Request('http://localhost/sync/progress/pull', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'known-hash', metadata: { title: 'My Book', authors: 'Author' } }),
      });

      const res = await handlePullByMetadata(req, env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.percentage).toBe(0.5);
      expect(body.linked).toBe(false);
    });

    it('auto-links and returns progress when hash not found but title+authors match', async () => {
      const { handlePushProgress, handlePullByMetadata } = await import('../src/index.ts');
      const env = makeEnv();

      await handlePushProgress(new Request('http://localhost/sync/progress', {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'original-hash', metadata: { title: 'My Book', authors: 'Author' }, progress: 'urn:80', percentage: 0.8 }),
      }), env);

      const req = new Request('http://localhost/sync/progress/pull', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'new-hash', metadata: { title: 'My Book', authors: 'Author' } }),
      });

      const res = await handlePullByMetadata(req, env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.percentage).toBe(0.8);
      expect(body.linked).toBe(true);
    });

    it('returns null when no match found', async () => {
      const { handlePullByMetadata } = await import('../src/index.ts');
      const env = makeEnv();

      const req = new Request('http://localhost/sync/progress/pull', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'unknown-hash', metadata: { title: 'No Such Book', authors: 'Nobody' } }),
      });

      const res = await handlePullByMetadata(req, env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.percentage).toBeNull();
      expect(body.linked).toBe(false);
    });

    it('returns 401 without auth', async () => {
      const { handlePullByMetadata } = await import('../src/index.ts');
      const env = makeEnv();

      const req = new Request('http://localhost/sync/progress/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: 'x', metadata: { title: 'x' } }),
      });

      const res = await handlePullByMetadata(req, env);
      expect(res.status).toBe(401);
    });
  });
});