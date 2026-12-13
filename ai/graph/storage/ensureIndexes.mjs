/**
 * @summary Gives each index the definition stated here, and builds only what is missing or was created differently.
 *
 * `CREATE INDEX IF NOT EXISTS` keeps whatever an older revision created under the same name. This compares
 * `sqlite_master.sql` first, so a store that is up to date takes no write lock. Every build runs in its own
 * `BEGIN IMMEDIATE` transaction and checks again inside it: on a large store one build takes a second or more, and
 * another opener then waits for one build, not for all of them.
 * @param {Object} sqlite Physical graph connection.
 * @param {Object[]} indexes `{name, sql}`, with `sql` as SQLite stores it: `CREATE INDEX <name> ON …`.
 * @returns {{rebuilt: String[]}} Names of the indexes that were created or rebuilt.
 */
export function ensureIndexes(sqlite, indexes) {
    const
        stored  = sqlite.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`).pluck(),
        isStale = ({name, sql}) => stored.get(name) !== sql,
        build   = index => {
            const stale = isStale(index);

            stale && sqlite.exec(`DROP INDEX IF EXISTS ${index.name}; ${index.sql}`);

            return stale
        };

    return {
        rebuilt: indexes
            .filter(isStale)
            .filter(index => sqlite.inTransaction ? build(index) : sqlite.transaction(build).immediate(index))
            .map(({name}) => name)
    }
}
