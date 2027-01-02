import {test, expect} from '@playwright/test';
import Database       from 'better-sqlite3';
import {
    WRITER_STAMP_MAX_CHARS,
    readSunsetReceipt,
    sunsetProperties,
    writerStamp
} from '../../../../../../ai/daemons/wake/sunsetReceipt.mjs';
import {MAX_SLEEP_MS, decideRotation} from '../../../../../../ai/daemons/wake/sessionRotation.mjs';

// The rotation slice's design histories, run through the real reader: synthetic ids,
// an in-memory Nodes table, the stored shapes the lane reads. `ago` is minutes before NOW; a fractional one is
// seconds (19 - 8 / 60 is eight seconds after 19 minutes ago).
const SEAT  = '@seat', MIN = 60_000, WINDOW_MS = 180 * MIN, MIN_GAP_MS = 30 * MIN,
      NOW   = Date.parse('2026-11-16T05:00:00.000Z'),
      at    = ago => new Date(NOW - ago * MIN).toISOString(),
      SINCE = new Date(NOW - 2 * WINDOW_MS - MIN_GAP_MS).toISOString();

const graph = () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);');
    return db
};
const put      = (db, id, label, properties) => db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)').run(id, null, JSON.stringify({id, label, type: label, properties}));
const stamp    = (key, turn) => ({...(key ? {writerKey: key.includes(':') ? key : `v1:${key}`} : {}), ...(turn ? {writerTurn: turn} : {})});
const handover = (db, id, ago, {key, turn, origin, rotation} = {}) => put(db, `MESSAGE:${id}`, 'MESSAGE', {
    from             : SEAT, to: SEAT, subject: '[sunset]', sentAt: at(ago), taggedConcepts: ['sunset-protocol-handover'],
    focusItemsReceipt: {named: 1, placed: 1}, ...(origin ? {originSessionId: origin} : {}), ...stamp(key, turn),
    ...(rotation ? {sessionRotation: rotation} : {})
});
const marker = (db, id, ago, replyTo, key, turn) => put(db, `MESSAGE:${id}`, 'MESSAGE', {
    from          : SEAT, to: SEAT, subject: '[sunset successor]', sentAt: at(ago), inReplyTo: `MESSAGE:${replyTo}`,
    taggedConcepts: ['sunset-successor'], ...stamp(key, turn)
});
const save = (db, id, ago, session, key, turn) => put(db, `MEM:${id}`, 'AGENT_MEMORY', {
    agentIdentity: SEAT, userId: SEAT, timestamp: at(ago), sessionId: session, ...stamp(key, turn)
});
const interval = (db, turn, {started, progress = started, closed = false, closedBy, key} = {}) => put(db, `AGENT_TURN_PRESENCE:${SEAT}:${turn}`, 'AGENT_TURN_PRESENCE', {
    agentIdentity: SEAT, turnId: turn, startedAt: at(started), lastProgressAt: at(progress), ...(closedBy ? {closedBy: `MEM:${closedBy}`} : {}),
    status       : closed ? 'terminal' : 'active', terminalState: closed ? 'completed' : null,
    expiresAt    : new Date(Date.parse(at(progress)) + 60 * MIN).toISOString(),
    ...(key ? {writerKey: key.includes(':') ? key : `v1:${key}`} : {})
});
// predecessor A wrote rA at -150; the plane requested at -149; its successor (key `succKey`) sent the marker at -140
const chain = (db, {aKey = 'kA', succKey = 'kB', stamped = true} = {}) => {
    const k = key => stamped ? key : null, t = turn => stamped ? turn : null;
    save(db, 'a1', 200, 'mcA', k(aKey), t('tA1'));
    handover(db, 'rA', 150, {key: k(aKey), turn: t('tA2'), origin: 'mcA', rotation: {
        state: 'completed', requestedAt: at(149), deliveredAt: at(149), completedAt: at(139), oldSessionId: 'mcA'
    }});
    save(db, 'a2', 149.9, 'mcA', k(aKey), t('tA2'));
    marker(db, 'mB', 140, 'rA', k(succKey), t('tB1'));
    save(db, 'b1', 120, 'mcB1', k(succKey), t('tB1'));
    save(db, 'b2', 60, 'mcB1', k(succKey), t('tB2'));
};
// B's sunset: handover rX at -20 in turn tB3, its save at -19 (session mcB2 = a reconnect after b2)
const sunsetB = (db, {origin = 'mcB2'} = {}) => {
    handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin});
    save(db, 'bX', 19, origin, 'kB', 'tB3');
};

const verdictOf = db => {
    const verdict = decideRotation({read: readSunsetReceipt(db, SEAT, {sinceIso: SINCE, nowIso: at(0)}), now: NOW, windowMs: WINDOW_MS, minIntervalMs: MIN_GAP_MS});
    return verdict.reason ? `${verdict.action}: ${verdict.reason}` : verdict.action
};

const histories = [
    ['the marked successor sunsets after a Memory Core reconnect, beside an unexpired orphan', 'request', db => {
        chain(db); interval(db, 'orphan', {started: 30, progress: 26}); interval(db, 'tB3', {started: 25, progress: 19, closed: true}); sunsetB(db)
    }],
    ['the predecessor writes late; its save closes the successor\'s newer interval', 'wait: live-turn', db => {
        chain(db); interval(db, 'aLate', {started: 30, progress: 22}); interval(db, 'bWork', {started: 28, progress: 19, closed: true});
        handover(db, 'rX', 20, {key: 'kA', turn: 'tA3', origin: 'mcA2'}); save(db, 'aX', 19, 'mcA2', 'kA', 'tA3')
    }],
    ['no reconnect, the writer\'s interval closing 8 s after its save, beside an unexpired orphan', 'request', db => {
        chain(db); handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB1'}); save(db, 'bX', 19, 'mcB1', 'kB', 'tB3');
        interval(db, 'tB3', {started: 25, progress: 19 - 8 / 60, closed: true}); interval(db, 'orphan', {started: 30, progress: 26})
    }],
    ['a hand-started S2 sunsets after the plane\'s successor S1', 'wait: writer-close-pending', db => {
        chain(db, {succKey: 'kS1'}); save(db, 's2a', 80, 'mcS2', 'kS2', 'tS1');
        handover(db, 'rX', 20, {key: 'kS2', turn: 'tS2', origin: 'mcS2b'}); save(db, 's2X', 19, 'mcS2b', 'kS2', 'tS2')
    }],
    ['S1 writes late after S2 took the seat by hand', 'wait: writer-close-pending', db => {
        chain(db, {succKey: 'kS1'}); save(db, 's2a', 80, 'mcS2', 'kS2', 'tS1');
        handover(db, 'rX', 20, {key: 'kS1', turn: 'tS1x', origin: 'mcS1b'}); save(db, 's1X', 19, 'mcS1b', 'kS1', 'tS1x')
    }],
    ['B sunsets while a third chat of the seat has written', 'wait: writer-close-pending', db => {
        chain(db); save(db, 'c1', 50, 'mcC', 'kC', 'tC1'); sunsetB(db)
    }],
    ['the third chat sunsets', 'wait: writer-close-pending', db => {
        chain(db); save(db, 'c1', 50, 'mcC', 'kC', 'tC1'); handover(db, 'rX', 20, {key: 'kC', turn: 'tC2', origin: 'mcC2'}); save(db, 'cX', 19, 'mcC2', 'kC', 'tC2')
    }],
    ['the receipt carries no stamp', 'wait: writer-close-pending', db => {
        chain(db); handover(db, 'rX', 20, {origin: 'mcB2'}); save(db, 'bX', 19, 'mcB2')
    }],
    ['the predecessor chain predates the stamps', 'wait: writer-close-pending', db => {
        chain(db, {stamped: false}); sunsetB(db)
    }],
    ['a first rotation with a reconnect before its save', 'request', db => {
        save(db, 'f1', 60, 'mcF1', 'kF', 'tF1'); handover(db, 'rX', 20, {key: 'kF', turn: 'tF2', origin: 'mcF2'}); save(db, 'fX', 19, 'mcF2', 'kF', 'tF2')
    }],
    ['B retries its handover after a lost response, then saves', 'request', db => {
        chain(db); handover(db, 'rX1', 21, {key: 'kB', turn: 'tB3', origin: 'mcB1'}); sunsetB(db)
    }],
    ['the key derivation changed before the predecessor\'s late write', 'wait: writer-close-pending', db => {
        chain(db); handover(db, 'rX', 20, {key: 'v2:kA', turn: 'tA3', origin: 'mcA2'}); save(db, 'aX', 19, 'mcA2', 'v2:kA', 'tA3')
    }],
    ['another seat\'s chat is not this seat\'s writer', 'request', db => {
        chain(db); put(db, 'MEM:other', 'AGENT_MEMORY', {agentIdentity: '@other', timestamp: at(30), sessionId: 'mcO', ...stamp('kO', 'tO1')}); sunsetB(db)
    }],
    ['control 1: B writes its handover, no save follows', 'wait: writer-close-pending', db => {
        chain(db); handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB2'})
    }],
    ['B saves its turn, then sends the handover and ends (#2407)', 'request', db => {
        chain(db); interval(db, 'tB3', {started: 25, progress: 20 + 20 / 60, closed: true}); save(db, 'bX', 20 + 20 / 60, 'mcB2', 'kB', 'tB3');
        handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB2'})
    }],
    ['the same two minutes after the handover: B may still write (#2407)', 'wait: writer-close-pending', db => {
        chain(db); save(db, 'bX', 2 + 20 / 60, 'mcB2', 'kB', 'tB3'); handover(db, 'rX', 2, {key: 'kB', turn: 'tB3', origin: 'mcB2'})
    }],
    ['the same, then a person starts a turn in B\'s chat (#2407)', 'refuse: prompted-after-receipt', db => {
        chain(db); save(db, 'bX', 20 + 20 / 60, 'mcB2', 'kB', 'tB3'); handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB2'});
        interval(db, 'tB4', {started: 12, progress: 10, closed: true})
    }],
    ['an earlier turn of B saved, the handover\'s own turn never did (#2407)', 'wait: writer-close-pending', db => {
        chain(db); save(db, 'bX', 21, 'mcB2', 'kB', 'tB3'); handover(db, 'rX', 20, {key: 'kB', turn: 'tB4', origin: 'mcB2'})
    }],
    ['control 2: B is live; a parallel chat writes a handover and saves', 'wait: live-turn', db => {
        chain(db); interval(db, 'bLive', {started: 40, progress: 5}); handover(db, 'rX', 20, {key: 'kC', turn: 'tC1', origin: 'mcC'}); save(db, 'cX', 19, 'mcC', 'kC', 'tC1')
    }],
    ['control 3: a prompt in B\'s chat starts a turn that supplies the only save', 'wait: live-turn', db => {
        chain(db); interval(db, 'orphan', {started: 45, progress: 30}); handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB2'});
        interval(db, 'bNext', {started: 15, progress: 10}); save(db, 'bNextSave', 10, 'mcB2', 'kB', 'tB4')
    }],
    ['control 4: B closes its sunset turn, then a person starts a new turn in B\'s chat', 'refuse: prompted-after-receipt', db => {
        chain(db); sunsetB(db); interval(db, 'tB3', {started: 25, progress: 19, closed: true}); interval(db, 'tB4', {started: 18, progress: 5})
    }],
    ['control 5: an unstamped write of the seat since the marker, beside a live interval', 'wait: live-turn', db => {
        chain(db); save(db, 'unknown', 30, 'mcU'); interval(db, 'live', {started: 32, progress: 4}); sunsetB(db)
    }],
    ['control 6: a later turn saves while its presence was lost', 'refuse: prompted-after-receipt', db => {
        chain(db); interval(db, 'orphan', {started: 45, progress: 10, closed: true}); sunsetB(db); save(db, 'bNext', 10, 'mcB2', 'kB', 'tB4')
    }],
    ['control 7: an open pre-receipt interval progresses after the close', 'refuse: prompted-after-receipt', db => {
        chain(db); interval(db, 'tOther', {started: 32, progress: 4}); sunsetB(db); interval(db, 'tB3', {started: 25, progress: 19, closed: true})
    }],
    ['control 10: a pre-receipt interval progresses after the close, then ends', 'refuse: prompted-after-receipt', db => {
        chain(db); interval(db, 'tOther', {started: 32, progress: 4, closed: true}); sunsetB(db); interval(db, 'tB3', {started: 25, progress: 19, closed: true})
    }],
    ['Clio\'s shape: the sunset continues a turn an earlier save closed', 'request', db => {
        chain(db); interval(db, 'tB3', {started: 25, progress: 22.5, closed: true}); save(db, 'bEarlier', 22.5, 'mcB2', 'kB', 'tB3');
        handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB2'}); save(db, 'bX', 19.5, 'mcB2', 'kB', 'tB3')
    }],
    ['Clio\'s shape: a new prompt whose presence start was lost', 'request', db => {
        chain(db); interval(db, 'tB3', {started: 25, progress: 22.5, closed: true}); save(db, 'bEarlier', 22.5, 'mcB2', 'kB', 'tB3');
        handover(db, 'rX', 20, {key: 'kB', turn: 'tB4', origin: 'mcB2'}); save(db, 'bX', 19.5, 'mcB2', 'kB', 'tB4')
    }],
    // add_memory records a terminal interval for a turn with no start row, so tB4 reads as started at its save
    ['Clio\'s lost start after a reconnect: the sunset save mints the turn\'s only interval', 'request', db => {
        chain(db); interval(db, 'tB3', {started: 25, progress: 22.5, closed: true}); save(db, 'bEarlier', 22.5, 'mcB1', 'kB', 'tB3');
        handover(db, 'rX', 20, {key: 'kB', turn: 'tB4', origin: 'mcB2'}); save(db, 'bX', 19.5, 'mcB2', 'kB', 'tB4');
        interval(db, 'tB4', {started: 19.5, progress: 19.5, closed: true})
    }],
    ['the writer\'s own interval is still open after its same-turn save', 'request', db => {
        chain(db); interval(db, 'tB3', {started: 25, progress: 18.9}); sunsetB(db)
    }],
    ['a parallel chat ticked during the sunset turn, is still open, no tick since', 'wait: live-turn', db => {
        chain(db); interval(db, 'tB3', {started: 25, progress: 19, closed: true}); interval(db, 'tOther', {started: 22, progress: 20.5}); sunsetB(db)
    }],
    ['Grace\'s founding shape: an unexpired orphan from an earlier, saveless turn', 'request', db => {
        chain(db); interval(db, 'tShort', {started: 26.5, progress: 26.25}); interval(db, 'tB3', {started: 26, progress: 19, closed: true}); sunsetB(db)
    }],
    // a first rotation, so no marker rule intervenes: the later unstamped write must read as a prompt
    ['an unstamped write after the receipt is a prompt', 'refuse: prompted-after-receipt', db => {
        save(db, 'f1', 60, 'mcF', 'kF', 'tF1'); handover(db, 'rX', 20, {key: 'kF', turn: 'tF2', origin: 'mcF'}); save(db, 'fX', 19, 'mcF', 'kF', 'tF2');
        interval(db, 'tF2', {started: 25, progress: 19, closed: true});
        put(db, 'MEM:late', 'AGENT_MEMORY', {agentIdentity: SEAT, userId: SEAT, timestamp: at(10), sessionId: 'mcF'})
    }],
    ['same writerKey predecessor sub-turn whose async PostToolUse settled 2 ms after sunset turn start does not hold live-turn (#1841)', 'request', db => {
        chain(db); sunsetB(db);
        interval(db, 'b4622140', {started: 25, progress: 22 - 2 / 60000, key: 'kB'});
        interval(db, 'tB3',      {started: 22, progress: 19, closed: true, key: 'kB'})
    }],
    ['different writerKey active interval whose PostToolUse settled 2 ms after sunset turn start still holds live-turn (#1841)', 'wait: live-turn', db => {
        chain(db); sunsetB(db);
        interval(db, 'other', {started: 25, progress: 22 - 2 / 60000, key: 'kC'});
        interval(db, 'tB3',   {started: 22, progress: 19, closed: true, key: 'kB'})
    }],
    ['pre-requestedAt same-writerKey addendum folds into prior handover so marker on first still matches (#1841)', 'complete', db => {
        handover(db, 'rX1', 21, {key: 'kB', turn: 'tB2', origin: 'mcB1'});
        handover(db, 'rX2', 20, {key: 'kB', turn: 'tB3', origin: 'mcB1', rotation: {
            state: 'requested', requestedAt: at(18.5), deliveredAt: at(18.5), oldSessionId: 'mcB1'
        }});
        save(db, 'bX', 19, 'mcB1', 'kB', 'tB3');
        marker(db, 'm2', 18, 'rX1', 'kC', 'tC1')
    }],
    // Mnemosyne's night: one earlier save lost its stamp to the hook's time limit, and the store took 20 s for the last one
    ['the closing save lands 20 s before its interval closes, in a session that lost a stamp (#2592)', 'request', db => {
        chain(db); save(db, 'lost', 40, 'mcB1'); interval(db, 'orphan', {started: 45, progress: 30, key: 'kB'});
        handover(db, 'rX', 20, {key: 'kB', turn: 'tB3', origin: 'mcB1'}); save(db, 'bX', 19.6, 'mcB1', 'kB', 'tB3');
        interval(db, 'tB3', {started: 25, progress: 19.6 - 20 / 60, closed: true, closedBy: 'bX', key: 'kB'})
    }],
    ['another chat\'s close in the same second as the writer\'s save is not the writer\'s (#2592)', 'wait: writer-close-pending', db => {
        chain(db, {stamped: false}); handover(db, 'rX', 20, {origin: 'mcB1'}); save(db, 'bX', 19, 'mcB1'); save(db, 'cX', 19, 'mcC');
        interval(db, 'tC1', {started: 25, progress: 19, closed: true, closedBy: 'cX'})
    }],
    // Emmy's replay: a turn may start again under its own id, and then it is live, whatever closed it before
    ['the closed turn starts again after the save (#2592)', 'wait: live-turn', db => {
        chain(db, {stamped: false}); handover(db, 'rX', 20, {origin: 'mcB1'}); save(db, 'bX', 19, 'mcB1');
        interval(db, 'tB3', {started: 22, progress: 18, closedBy: 'bX'})
    }],
    ['the same, then that turn is aborted (#2592)', 'wait: writer-close-pending', db => {
        chain(db, {stamped: false}); handover(db, 'rX', 20, {origin: 'mcB1'}); save(db, 'bX', 19, 'mcB1');
        interval(db, 'tB3', {started: 22, progress: 17, closed: true})
    }],
    ['no close came for half an hour, and no turn is live (#2592)','incomplete: writer-close-missing', db => {
        chain(db); handover(db, 'rX', 31, {key: 'kB', turn: 'tB3', origin: 'mcB2'})
    }],
    ['the same beside a live turn (#2592)', 'wait: live-turn', db => {
        chain(db); handover(db, 'rX', 31, {key: 'kB', turn: 'tB3', origin: 'mcB2'}); interval(db, 'live', {started: 32, progress: 4})
    }],
    ['a refused receipt answered by writer C hands the predecessor to C so C\'s handover requests despite an unclosed earlier turn (#3076)', 'request', db => {
        chain(db);
        handover(db, 'rB', 55, {key: 'kB', turn: 'tB3', origin: 'mcB1', rotation: {state: 'refused', reason: 'minimum-interval', refusedAt: at(54), oldSessionId: 'mcB1'}});
        save(db, 'b3', 54.5, 'mcB1', 'kB', 'tB3');
        marker(db, 'mC', 45, 'rB', 'kC', 'tC1');
        save(db, 'c1', 44, 'mcC1', 'kC', 'tC1');
        interval(db, 'tC2', {started: 35, progress: 30, key: 'kC'});
        handover(db, 'rC', 20, {key: 'kC', turn: 'tC3', origin: 'mcC1'});
        save(db, 'c3', 19, 'mcC1', 'kC', 'tC3');
        interval(db, 'tC3', {started: 22, progress: 19, closed: true, key: 'kC'})
    }],
    ['a refused receipt that nobody answered leaves the predecessor as it was (#3076)', 'wait: writer-close-pending', db => {
        chain(db);
        handover(db, 'rB', 55, {key: 'kB', turn: 'tB3', origin: 'mcB1', rotation: {state: 'refused', reason: 'minimum-interval', refusedAt: at(54), oldSessionId: 'mcB1'}});
        save(db, 'b3', 54.5, 'mcB1', 'kB', 'tB3');
        handover(db, 'rC', 20, {key: 'kC', turn: 'tC1', origin: 'mcC1'});
        save(db, 'c1', 19, 'mcC1', 'kC', 'tC1')
    }]
];

test.describe('ai/daemons/wake/sunsetReceipt — the writer stamp', () => {
    test('keeps a short non-empty string stamp and drops anything else', () => {
        expect(writerStamp({writerKey: 'v1:k', writerTurn: 't'})).toEqual({writerKey: 'v1:k', writerTurn: 't'});
        expect(writerStamp({writerKey: '', writerTurn: 7})).toEqual({});
        expect(writerStamp({writerKey: 'x'.repeat(WRITER_STAMP_MAX_CHARS + 1), writerTurn: 't'})).toEqual({writerTurn: 't'});
        expect(writerStamp()).toEqual({});
    });

    for (const [name, want, build] of histories) {
        test(name, () => {
            const db = graph();
            build(db);
            expect(verdictOf(db)).toBe(want);
            db.close();
        });
    }

    test('AC-4 (#3076): an unanswered refused receipt preserves the earlier predecessor timestamp verbatim', () => {
        const db = graph();
        chain(db);
        handover(db, 'rB', 55, {key: 'kB', turn: 'tB3', origin: 'mcB1', rotation: {state: 'refused', reason: 'minimum-interval', refusedAt: at(54), oldSessionId: 'mcB1'}});
        save(db, 'b3', 54.5, 'mcB1', 'kB', 'tB3');
        handover(db, 'rC', 20, {key: 'kC', turn: 'tC1', origin: 'mcC1'});
        save(db, 'c1', 19, 'mcC1', 'kC', 'tC1');

        expect(readSunsetReceipt(db, SEAT, {sinceIso: SINCE, nowIso: at(0)}).predecessor).toEqual({successorAt: at(140)});
        db.close();
    });
});

test.describe('ai/daemons/wake/sunsetReceipt — the wake time a handover stores (#1880)', () => {
    const WAKE = '2026-11-16T13:00:00.000Z';

    const store = ({route = true, ...message} = {}) => {
        const db = graph();

        route && put(db, 'WAKE_SUB:rotate', 'WAKE_SUBSCRIPTION', {agentIdentity: SEAT, trigger: 'SESSION_ROTATE', status: 'active'});

        return sunsetProperties(db, {from: SEAT, to: SEAT, taggedConcepts: ['sunset-protocol-handover'], now: NOW, ...message})
    };

    for (const [label, wakeAt, stored = WAKE] of [
        ['a UTC time',              '2026-11-16T13:00:00Z'],
        ['a UTC time in minutes',   '2026-11-16T13:00Z'],
        ['a time in another zone',  '2026-11-16T14:00:00+01:00'],
        ['epoch milliseconds',      String(Date.parse(WAKE))],
        ['the longest sleep',       String(NOW + MAX_SLEEP_MS), new Date(NOW + MAX_SLEEP_MS).toISOString()],
        ['the operator',            'operator', 'operator']
    ]) {
        test(`stores ${label} as ${stored}`, () => expect(store({wakeAt})).toEqual({wakeAt: stored}))
    }

    test('keeps wakeEarly only when it says no, and a handover without a wake time exactly as before', () => {
        expect(store({wakeAt: WAKE, wakeEarly: false})).toEqual({wakeAt: WAKE, wakeEarly: false});
        expect(store({wakeAt: WAKE, wakeEarly: true})).toEqual({wakeAt: WAKE});
        expect(store({serverSessionId: 'mc-1'})).toEqual({originSessionId: 'mc-1'});
        expect(store({route: false})).toEqual({});
        expect(store({to: '@peer', serverSessionId: 'mc-1'})).toEqual({})
    });

    test('omits a foreign originSessionId under Option C instead of rejecting the handover (#1885)', () => {
        const db = graph();
        db.exec(`
            CREATE TABLE SessionBindings (
                owner_scope TEXT NOT NULL,
                harness_namespace TEXT NOT NULL,
                key_digest TEXT NOT NULL,
                session_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (owner_scope, harness_namespace, key_digest)
            );
        `);
        db.prepare(`
            INSERT INTO SessionBindings (owner_scope, harness_namespace, key_digest, session_id, created_at, updated_at)
            VALUES ('other-seat', 'writer-key', 'deadbeef', 'foreign-session-1', 1, 1)
        `).run();
        put(db, 'WAKE_SUB:rotate', 'WAKE_SUBSCRIPTION', {agentIdentity: SEAT, trigger: 'SESSION_ROTATE', status: 'active'});

        expect(sunsetProperties(db, {
            from           : SEAT,
            to             : SEAT,
            taggedConcepts : ['sunset-protocol-handover'],
            serverSessionId: null,
            originSessionId: 'foreign-session-1',
            wakeAt         : WAKE,
            now            : NOW
        })).toEqual({wakeAt: WAKE});
        db.close();
    });

    for (const [label, message, reason] of [
        ['a time without its zone',               {wakeAt: '2026-11-16T13:00:00'},                             /Invalid wakeAt .*The plane's clock reads 2026-11-16T05:00:00\.000Z/],
        ['a date without a time',                 {wakeAt: '2026-11-17'},                                      /Invalid wakeAt/],
        ['a time that has passed',                {wakeAt: at(0)},                                             /Invalid wakeAt/],
        ['epoch seconds',                         {wakeAt: String(Date.parse(WAKE) / 1000)},                   /Invalid wakeAt/],
        ['a wrong year',                          {wakeAt: '2027-11-16T13:00:00Z'},                            /Invalid wakeAt .*in the next 31 days/],
        ['a word',                                {wakeAt: 'tomorrow'},                                        /Invalid wakeAt/],
        ['a note to oneself',                     {wakeAt: WAKE, taggedConcepts: []},                          /belong to your own sunset handover/],
        ['a handover to a peer',                  {wakeAt: WAKE, to: '@peer'},                                 /belong to your own sunset handover/],
        ['wakeEarly without a time',              {wakeEarly: false},                                          /wakeEarly needs a wakeAt time/],
        ['wakeEarly when only the operator wakes', {wakeAt: 'operator', wakeEarly: true},                      /wakeEarly needs a wakeAt time/],
        ['a seat the plane cannot rotate',        {wakeAt: WAKE, route: false},                                /no rotation route, so nothing would wake it/]
    ]) {
        test(`refuses ${label}`, () => expect(() => store(message)).toThrow(reason))
    }
});
