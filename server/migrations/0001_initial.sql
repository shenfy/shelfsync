CREATE TABLE books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    authors TEXT,
    created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE book_identities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    hash TEXT NOT NULL UNIQUE,
    filename TEXT,
    updated_at INTEGER
);

CREATE TABLE progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL UNIQUE REFERENCES books(id) ON DELETE CASCADE,
    progress TEXT,
    percentage REAL,
    timestamp INTEGER DEFAULT (unixepoch())
);

CREATE INDEX idx_identities_hash ON book_identities(hash);
CREATE INDEX idx_identities_book ON book_identities(book_id);
CREATE INDEX idx_progress_book ON progress(book_id);