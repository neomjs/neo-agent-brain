import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'path';
import {
    acquireFileLease,
    acquireGuardedFileLease,
    acquireGuardedFileLeaseSync,
    CURRENT_PROCESS_STARTED_AT,
    holdFileLease,
    inspectGuardedFileLease,
    inspectGuardedFileLeaseSync,
    isPidAlive,
    isSameNamespaceEpochFresh,
    LIFECYCLE_GUARD_SUFFIX,
    FileLeaseHeldError,
    FileLeaseLostError,
    releaseGuardedFileLease,
    releaseGuardedFileLeaseSync,
    renewGuardedFileLease,
    renewGuardedFileLeaseSync,
    toEpochMs
} from '../../../../../../ai/daemons/shared/fileLease.mjs';

/**
 * The shared file-lease core, falsifier-first.
 *
 * The probes below were authored BEFORE the implementation, against the amended Contract Ledger
 * on the authority-lease ticket. The load-bearing falsifier is the namespace case: the named
 * threat is a bare HOST process declaring `container-plane` beside the Docker container that
 * owns it, and
 * Docker Desktop runs containers in a VM — the container's pid has NO host-namespace existence
 * (verified: `docker inspect` State.Pid 335860 → `ps -p` finds nothing). A pid-liveness probe
 * (`process.kill(pid, 0)` → ESRCH) reads that LIVE holder as dead and reclaims, starting the
 * duplicate the lease exists to refuse. So the authority lease's liveness is TTL, not pid: a
 * lease younger than TTL reads HELD regardless of whether the holder's pid is visible.
 *
 * Every contender probe below runs with a pid probe that would say DEAD (`() => false`) — so a
 * pid-liveness implementation fails these tests in the open direction, which is exactly the
 * defect being pinned.
 */

const
    TTL = 60_000,
    T0  = Date.parse('2026-07-31T23:00:00.000Z');

/** Deterministic clock: a mutable now, advanced by the test. */
function clock(start = T0) {
    const ref = {t: start};
    return {now: () => ref.t, advance: ms => { ref.t += ms; }};
}

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'neo-file-lease-'));
}

const LEASE_OPTS = dir => ({
    dir,
    filename   : '.authority-lease-container-plane',
    owner      : '@neo-kimi-phoebe',
    fields     : {profile: 'container-plane'},
    lockLabel  : 'authority',
    remediation: 'host-edge and container-plane declare different roles by design; a same-role second claim is never legitimate.',
    // The authority lease's TTL strategy, injected the way `authorityLease.mjs` injects it into
    // the core. Note what it never reads: pid visibility. That is the namespace falsifier — a
    // pid probe would answer "dead" for a live container holder, and this strategy cannot.
    isHeldFresh: ({holder, now: at}) => (at - Date.parse(holder.lastPulse ?? holder.startedAt)) < TTL
});

test.describe('protected same-host lease guard', () => {
    let directory;
    const options = () => ({directory, filename: 'transaction.lock', owner: 'fixture-installer'});
    test.beforeEach(() => { directory = fs.realpathSync(tmpDir()) });
    test.afterEach(() => { fs.removeSync(directory) });

    test('the published entry excludes another holder and observes release before reacquisition', async () => {
        const published = await import('neo-agent-brain/file-lease');
        expect(published.holdFileLease).toBe(holdFileLease);
        const guard = holdFileLease(options());
        try {
            expect(() => holdFileLease(options())).toThrow(FileLeaseHeldError);
            guard.assertCurrent();
        } finally { expect(guard.release()).toBe(true) }
        expect(() => guard.assertCurrent()).toThrow(/guard-closed/);
        expect(guard.release()).toBe(true);
        const next = holdFileLease(options());
        expect(next.release()).toBe(true);
        expect(fs.readdirSync(directory)).toEqual([]);
    });

    test('best-effort release is not success while the original token remains', () => {
        const guard = holdFileLease({...options(), acquireLease: input => ({...acquireFileLease(input), release() {}})});
        expect(() => guard.release()).toThrow(/release-unproved/);
        expect(() => guard.release()).toThrow(/release-unproved/);
        expect(() => guard.assertCurrent()).toThrow(/guard-closed/);
        expect(fs.existsSync(path.join(directory, 'transaction.lock'))).toBe(true);
    });

    test('changed directory identity, links and permissive custody cannot retain mutation permission', () => {
        const original = directory;
        const guard    = holdFileLease(options());
        const moved    = `${directory}-moved`;
        fs.renameSync(directory, moved);
        fs.mkdirSync(directory, {mode: 0o700});
        try {
            expect(() => guard.assertCurrent()).toThrow(/ownership-unproved/);
            guard.release();
            fs.removeSync(directory);
            fs.symlinkSync(moved, directory);
            expect(() => holdFileLease(options())).toThrow(/directory-custody/);
            fs.unlinkSync(directory);
            fs.mkdirSync(directory, {mode: 0o777});
            fs.chmodSync(directory, 0o777);
            expect(() => holdFileLease(options())).toThrow(/directory-custody/);
        } finally { fs.removeSync(moved); directory = original }
    });
});

test.describe('#16230 — file lease: claim, refuse, reclaim, release (TTL-liveness)', () => {
    test('a fresh claim writes the full diagnostic descriptor and returns a handle', () => {
        const dir   = tmpDir();
        const {now} = clock();

        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});

        const written = fs.readJsonSync(path.join(dir, '.authority-lease-container-plane'));
        expect(written.pid).toBe(4242);
        expect(written.owner).toBe('@neo-kimi-phoebe');
        expect(typeof written.ownerToken).toBe('string');
        expect(written.profile).toBe('container-plane');
        expect(written.startedAt).toBe('2026-07-31T23:00:00.000Z');
        expect(written.lastPulse).toBe('2026-07-31T23:00:00.000Z');

        handle.release();
    });

    test('NAMESPACE FALSIFIER (host contender vs container holder): a fresh lease reads HELD even when the holder pid is invisible', () => {
        const dir   = tmpDir();
        const {now} = clock();

        // The "container": holds the lease. Its pid (7) would read DEAD to any host-namespace
        // pid probe — simulate by never claiming the dir exists in any process table.
        acquireFileLease({...LEASE_OPTS(dir), pid: 7, now});

        // The "host bare process": its pid probe cannot see the container (always false).
        // A pid-liveness lease would reclaim here and start the duplicate — the defect.
        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now}))
            .toThrow(FileLeaseHeldError);
    });

    test('the refusal names holder pid, role, and remediation (positive control on the error)', () => {
        const dir   = tmpDir();
        const {now} = clock();

        acquireFileLease({...LEASE_OPTS(dir), pid: 7, now});

        let caught;
        try {
            acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now});
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(FileLeaseHeldError);
        expect(caught.code).toBe('FILE_LEASE_HELD');
        expect(caught.holder.pid).toBe(7);
        expect(caught.holder.profile).toBe('container-plane');
        expect(caught.message).toContain('container-plane');
        expect(caught.message).toContain('pid 7');
        expect(caught.message).toContain('same-role second claim is never legitimate');
    });

    test('NAMESPACE FALSIFIER (container contender vs dead host holder): a lease older than TTL is reclaimed', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});

        advance(TTL + 1); // the holder went silent past TTL — dead, wedged, or in another namespace

        const handle  = acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now});
        const written = fs.readJsonSync(path.join(dir, '.authority-lease-container-plane'));

        expect(written.pid).toBe(9999);
        handle.release();
    });

    test('a lease younger than TTL by any margin is HELD; older than TTL is stale (boundary)', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});

        advance(TTL - 1);
        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now}))
            .toThrow(FileLeaseHeldError);

        advance(2); // now TTL + 1 past the last pulse
        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now});
        handle.release();
    });

    test('different roles coexist: a fresh other-role lease does not block a different-role claim', () => {
        const dir   = tmpDir();
        const {now} = clock();

        acquireFileLease({...LEASE_OPTS(dir), pid: 7, now}); // container-plane held

        const hostEdge = acquireFileLease({
            ...LEASE_OPTS(dir),
            filename: '.authority-lease-host-edge',
            fields  : {profile: 'host-edge'},
            pid     : 8888,
            now,
            isAlive : () => false
        });

        expect(fs.existsSync(path.join(dir, '.authority-lease-host-edge'))).toBe(true);
        hostEdge.release();
    });

    for (const onCorrupt of ['refuse', 'reclaim']) {
        test(`retries a lease released after the exclusive attempt under ${onCorrupt}`, () => {
            const
                dir       = tmpDir(),
                incumbent = acquireFileLease({...LEASE_OPTS(dir), owner: 'incumbent'});

            let   released = false;
            const fsImpl   = {
                ...fs,
                linkSync(source, target) {
                    try {
                        return fs.linkSync(source, target)
                    } catch (error) {
                        if (target === incumbent.lockPath && error.code === 'EEXIST' && !released) {
                            incumbent.release();
                            released = true
                        }

                        throw error
                    }
                },
                writeFileSync(target, ...args) {
                    try {
                        return fs.writeFileSync(target, ...args)
                    } catch (error) {
                        if (target === incumbent.lockPath && error.code === 'EEXIST' && !released) {
                            incumbent.release();
                            released = true
                        }

                        throw error
                    }
                }
            };

            try {
                const contender = acquireFileLease({...LEASE_OPTS(dir), owner: 'contender', fs: fsImpl, onCorrupt});

                try {
                    expect(released).toBe(true);
                    expect(contender.owner).toBe('contender')
                } finally {
                    contender.release()
                }
            } finally {
                fs.rmSync(dir, {recursive: true, force: true})
            }
        })
    }

    test('a corrupt lease file is reclaimed, never a wedge', () => {
        const dir   = tmpDir();
        const {now} = clock();

        fs.writeFileSync(path.join(dir, '.authority-lease-container-plane'), '{not json', 'utf8');

        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});
        handle.release();
    });

    test('pulse refreshes lastPulse and keeps the lease HELD past the original TTL', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});

        // Heartbeat every 3s for 90s — well past one TTL, never silent.
        for (let i = 0; i < 30; i++) {
            advance(3_000);
            expect(handle.pulse().held).toBe(true);
        }

        // A contender still refuses: the holder is fresh.
        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now}))
            .toThrow(FileLeaseHeldError);

        handle.release();
    });

    test('REVALIDATION: a holder paused past TTL whose lease was reclaimed detects the loss on its next pulse — never silent continuation', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        const paused = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});

        advance(TTL + 1); // paused holder missed 20 beats

        // A contender legitimately reclaims the stale lease.
        acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now});

        // The paused holder wakes: its next mutating moment must surface the loss.
        expect(() => paused.pulse()).toThrow(FileLeaseLostError);
    });

    test('a pulse after a gap with the lease intact still holds (gap alone is not loss)', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});

        advance(TTL + 1); // nobody reclaimed — the file is still ours, just old

        // The holder re-verifies before its next mutating action: file intact → still ours.
        expect(handle.pulse().held).toBe(true);
        handle.release();
    });

    test('release removes only our own lease; a late release never deletes a successor', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        const first = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, now});
        advance(TTL + 1);
        const second = acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now}); // reclaims stale

        first.release(); // late — must NOT delete the successor's lock
        expect(fs.existsSync(path.join(dir, '.authority-lease-container-plane'))).toBe(true);

        second.release();
        expect(fs.existsSync(path.join(dir, '.authority-lease-container-plane'))).toBe(false);
    });

    test('TOKEN IDENTITY: an equal numeric pid with a different token is NOT ours — fresh refuses, stale reclaims', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        // The "container": pid 7, token A. A "host" boot reusing numeric pid 7 collides across
        // namespaces — token identity must not mistake it for our own leftover.
        acquireFileLease({...LEASE_OPTS(dir), pid: 7, token: 'token-a', now});

        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 7, token: 'token-b', now}))
            .toThrow(FileLeaseHeldError);

        advance(TTL + 1); // stale is stale, regardless of pid equality

        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 7, token: 'token-b', now});
        handle.release();
    });

    test('a same-token re-claim reclaims (restart continuity for the injected-token path)', () => {
        const dir   = tmpDir();
        const {now} = clock();

        acquireFileLease({...LEASE_OPTS(dir), pid: 4242, token: 'token-a', now});
        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, token: 'token-a', now});
        handle.release();
    });

    test('GUARDED RENEWAL: a holder that pulses in time is never reclaimed — the successor re-inspects inside the guard', () => {
        const dir            = tmpDir();
        const {now, advance} = clock();

        const holder = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, token: 'token-a', now});

        advance(TTL + 1); // externally stale…
        expect(holder.pulse().held).toBe(true); // …but the holder renews first…

        // …and the successor's guarded reclaim re-inspects INSIDE the critical section: fresh now.
        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 9999, token: 'token-b', now}))
            .toThrow(FileLeaseHeldError);

        expect(fs.readJsonSync(path.join(dir, '.authority-lease-container-plane')).ownerToken).toBe('token-a');
        holder.release();
    });

    test('corrupt + refuse-policy fails CLOSED — unjudgeable authority state is a refusal, never a guess', () => {
        const dir   = tmpDir();
        const {now} = clock();

        fs.writeFileSync(path.join(dir, '.authority-lease-container-plane'), '{not json', 'utf8');

        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now, onCorrupt: 'refuse'}))
            .toThrow(FileLeaseHeldError);
    });

    test('corrupt DATES are unjudgeable, not stale: a descriptor with garbage startedAt/lastPulse fails closed under refuse-policy', () => {
        const dir   = tmpDir();
        const {now} = clock();

        // Parseable JSON, valid pid + token, garbage TTL fields: an unguarded reader would compute
        // NaN < TTL as false and call it STALE — reclaiming a holder it cannot actually judge.
        fs.writeJsonSync(path.join(dir, '.authority-lease-container-plane'), {
            pid      : 7, owner: 'plane-daemon', ownerToken: 'token-a', profile: 'container-plane',
            startedAt: 'not-a-date', lastPulse: 'not-a-date'
        });

        // Refuse-policy (the authority lease): unjudgeable must fail closed.
        expect(() => acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now, onCorrupt: 'refuse'}))
            .toThrow(FileLeaseHeldError);

        // Reclaim-policy (the drain's non-wedging contract): corrupt state reclaims.
        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 9999, now});
        handle.release();
    });

    test('a contended pulse reports UNVERIFIED, never held — someone else mid-transition is not proof of authority', () => {
        const dir   = tmpDir();
        const {now} = clock();

        const handle = acquireFileLease({...LEASE_OPTS(dir), pid: 4242, token: 'token-a', now});

        // Stage a LIVE lifecycle guard held by someone else (fresh owner-token mtime): every entry
        // attempt observes a live guard and exhausts.
        const guardDir = `${path.join(dir, '.authority-lease-container-plane')}.lifecycle-guard`;
        fs.mkdirSync(guardDir);
        fs.writeFileSync(path.join(guardDir, 'owner-someone-else'), '');

        const result = handle.pulse();

        expect(result.held).toBe(false);
        expect(result.contended).toBe(true);

        fs.removeSync(guardDir);
        handle.release();
    });

    /**
     * A refusal whose holder identity is byte-identical to the requester's is EVIDENCE of
     * self-succession, not proof of it — the field is named `holderIdentityMatchesRequester` for
     * that reason, and the guidance says "may be" rather than "is".
     *
     * The distinction is load-bearing, because the same byte-identical identity is exactly what a
     * genuine duplicate produces. Containers make both cases collide: hostname is the container id
     * and the entrypoint is always pid 1, so a restart of the same slot AND a second container
     * started from the same image reproduce the previous identity equally well. Nothing in the
     * refusal can separate them, so the message must not pick one.
     *
     * What it replaces is worse than imprecise: "stop the duplicate" sent an operator hunting for a
     * second process that did not exist while the real cause — a crash loop — scrolled past above
     * it. Asserting self-succession instead would fail the same way in the other direction.
     */
    test('#16459 — an identical holder identity reports the identity match instead of telling you to stop a duplicate', () => {
        const holder = {owner: 'orchestrator@21ccb536bbb9', pid: 1, startedAt: '2026-08-03T18:09:24.177Z'},
              error  = new FileLeaseHeldError({
                  holder,
                  lockLabel  : 'authority',
                  lockPath   : '/x/.authority-lease-container-plane',
                  remediation: 'stop the duplicate.',
                  requester  : {owner: 'orchestrator@21ccb536bbb9', pid: 1}
              });

        expect(error.holderIdentityMatchesRequester).toBe(true);
        expect(error.message).toMatch(/may be your own previous instance/);
        expect(error.message).not.toMatch(/stop the duplicate/);
    });

    test('#16459 — a genuinely different holder keeps the caller remediation intact', () => {
        const error = new FileLeaseHeldError({
            holder     : {owner: 'orchestrator@21ccb536bbb9', pid: 1, startedAt: '2026-08-03T18:09:24.177Z'},
            lockLabel  : 'authority',
            lockPath   : '/x/.authority-lease-container-plane',
            remediation: 'stop the duplicate.',
            requester  : {owner: 'orchestrator@other-host', pid: 4711}
        });

        expect(error.holderIdentityMatchesRequester).toBe(false);
        expect(error.message).toMatch(/stop the duplicate/);
        expect(error.message).not.toMatch(/may be your own previous instance/);
    });

    test('#16459 — an unverifiable holder never reports an identity match', () => {
        const error = new FileLeaseHeldError({
            holder     : null,
            lockLabel  : 'authority',
            lockPath   : '/x/.authority-lease-container-plane',
            remediation: 'stop the duplicate.',
            requester  : {owner: 'orchestrator@21ccb536bbb9', pid: 1}
        });

        expect(error.holderIdentityMatchesRequester).toBe(false);
        expect(error.message).toMatch(/unverifiable holder/);
    });
});

test.describe('shared PID and same-namespace epoch liveness', () => {
    test('CURRENT_PROCESS_STARTED_AT is a finite timestamp no later than now', () => {
        expect(Number.isFinite(CURRENT_PROCESS_STARTED_AT)).toBe(true);
        expect(CURRENT_PROCESS_STARTED_AT).toBeLessThanOrEqual(Date.now());
    });

    test('isPidAlive validates PID shapes and probes live vs dead processes', () => {
        expect(isPidAlive(process.pid)).toBe(true);
        expect(isPidAlive(99999999)).toBe(false);
        expect(isPidAlive(0)).toBe(false);
        expect(isPidAlive(-1)).toBe(false);
        expect(isPidAlive(NaN)).toBe(false);
        expect(isPidAlive(1.5)).toBe(false);
        expect(isPidAlive('abc')).toBe(false);
        expect(isPidAlive(true)).toBe(false);
        expect(isPidAlive(null)).toBe(false);
    });

    test('isSameNamespaceEpochFresh discriminates bootId, process epoch, and PID liveness', () => {
        expect(isSameNamespaceEpochFresh({
            holderBootId           : 'boot-a',
            holderPid              : 1,
            holderStartedAt        : 2000,
            currentBootId          : 'boot-b',
            currentPid             : 1,
            currentProcessStartedAt: 1000,
            isAlive                : () => true
        })).toBe(false);

        expect(isSameNamespaceEpochFresh({
            holderBootId           : 'boot-b',
            holderPid              : 4242,
            holderStartedAt        : 2000,
            currentBootId          : 'boot-b',
            currentPid             : 4242,
            currentProcessStartedAt: 1000,
            isAlive                : () => true
        })).toBe(true);

        expect(isSameNamespaceEpochFresh({
            holderPid              : 1,
            holderStartedAt        : 1000,
            currentBootId          : 'boot-b',
            currentPid             : 1,
            currentProcessStartedAt: 2000,
            now                    : 3000,
            isAlive                : () => true
        })).toBe(false);

        expect(isSameNamespaceEpochFresh({
            holderPid              : 1,
            holderStartedAt        : '1970-01-01T00:00:02.000Z',
            currentBootId          : 'boot-b',
            currentPid             : 1,
            currentProcessStartedAt: 2000,
            now                    : 3000,
            isAlive                : () => true
        })).toBe(true);

        expect(isSameNamespaceEpochFresh({
            holderBootId           : 'boot-b',
            holderPid              : 4242,
            holderStartedAt        : 2000,
            currentBootId          : 'boot-b',
            currentPid             : 1,
            currentProcessStartedAt: 1000,
            isAlive                : () => false
        })).toBe(false);
    });
});

test.describe('guarded file lease core (sync + async)', () => {
    const isExpired = nowMs => lease => !lease || toEpochMs(lease.expiresAt) <= nowMs;

    const contentionFs = {
        ...fs,
        rename: async (...args) => {
            try {
                return await fs.rename(...args);
            } catch (error) {
                if (error.code === 'EPERM' && fs.pathExistsSync(args[1])) error.code = 'EEXIST';
                throw error;
            }
        },
        renameSync: (...args) => {
            try {
                return fs.renameSync(...args);
            } catch (error) {
                if (error.code === 'EPERM' && fs.pathExistsSync(args[1])) error.code = 'EEXIST';
                throw error;
            }
        }
    };

    test('sync acquire reports acquired/held and missing lease status on inspect and renew (sync + async)', async () => {
        const dir = tmpDir();

        try {
            const leasePath = path.join(dir, 'sync-and-missing.json');
            const expiresAt = new Date(T0 + TTL).toISOString();
            const isStale   = isExpired(T0);

            expect(inspectGuardedFileLeaseSync({leasePath, isStale})).toMatchObject({
                status: 'missing',
                active: false,
                stale : false,
                lease : null
            });

            await expect(renewGuardedFileLease({
                leasePath,
                token            : 'owner-1',
                isStale,
                buildRenewedLease: cur => cur
            })).resolves.toMatchObject({status: 'missing', renewed: false});

            expect(renewGuardedFileLeaseSync({
                leasePath,
                token            : 'owner-1',
                isStale,
                buildRenewedLease: cur => cur
            })).toMatchObject({status: 'missing', renewed: false});

            expect(acquireGuardedFileLeaseSync({
                leasePath,
                lease: {token: 'owner-1', expiresAt},
                isStale
            })).toMatchObject({status: 'acquired', acquired: true, lease: {token: 'owner-1'}});

            expect(acquireGuardedFileLeaseSync({
                leasePath,
                lease: {token: 'contender', expiresAt},
                isStale
            })).toMatchObject({status: 'held', acquired: false, lease: {token: 'owner-1'}});
        } finally {
            await fs.remove(dir);
        }
    });

    test('stale takeover and malformed-record reclaim work identically across async and sync paths', async () => {
        const dir = tmpDir();

        try {
            const asyncLeasePath = path.join(dir, 'async.json');
            const syncLeasePath  = path.join(dir, 'sync.json');
            const t0             = T0;
            const staleRecord    = {token: 'old', expiresAt: new Date(t0 - 1000).toISOString()};

            await fs.writeJson(asyncLeasePath, staleRecord);
            const asyncStale = await acquireGuardedFileLease({
                leasePath: asyncLeasePath,
                lease    : {token: 'new-async', expiresAt: new Date(t0 + TTL).toISOString()},
                isStale  : isExpired(t0)
            });
            expect(asyncStale).toMatchObject({status: 'acquired-after-stale', acquired: true, previousStatus: 'stale'});

            fs.writeJsonSync(syncLeasePath, staleRecord);
            const syncStale = acquireGuardedFileLeaseSync({
                leasePath: syncLeasePath,
                lease    : {token: 'new-sync', expiresAt: new Date(t0 + TTL).toISOString()},
                isStale  : isExpired(t0)
            });
            expect(syncStale).toMatchObject({status: 'acquired-after-stale', acquired: true, previousStatus: 'stale'});

            await fs.writeFile(asyncLeasePath, '{corrupt', 'utf8');
            const asyncMalformed = await acquireGuardedFileLease({
                leasePath: asyncLeasePath,
                lease    : {token: 'reclaimed-async', expiresAt: new Date(t0 + TTL).toISOString()},
                isStale  : isExpired(t0)
            });
            expect(asyncMalformed).toMatchObject({status: 'acquired-after-malformed', acquired: true, previousStatus: 'malformed'});

            fs.writeFileSync(syncLeasePath, '{corrupt', 'utf8');
            const syncMalformed = acquireGuardedFileLeaseSync({
                leasePath: syncLeasePath,
                lease    : {token: 'reclaimed-sync', expiresAt: new Date(t0 + TTL).toISOString()},
                isStale  : isExpired(t0)
            });
            expect(syncMalformed).toMatchObject({status: 'acquired-after-malformed', acquired: true, previousStatus: 'malformed'});
        } finally {
            await fs.remove(dir);
        }
    });

    test('atomic renewal invokes fsync and updates renewedAt and expiresAt in both async and sync paths', async () => {
        const dir = tmpDir();

        try {
            const leasePath   = path.join(dir, 'renew.json');
            const t0          = T0;
            const t1          = t0 + 15_000;
            const t2          = t1 + 15_000;
            let   asyncFsyncs = 0;
            let   syncFsyncs  = 0;

            await acquireGuardedFileLease({
                leasePath,
                lease  : {token: 'owner-1', expiresAt: new Date(t0 + TTL).toISOString()},
                isStale: isExpired(t0)
            });

            const fdAsyncFs = {
                ...fs,
                async open(target, flags) {
                    return fs.open(target, flags);
                },
                async fsync(fd) {
                    asyncFsyncs += 1;
                    return fs.fsync(fd);
                },
                async close(fd) {
                    return fs.close(fd);
                }
            };

            const asyncRenew = await renewGuardedFileLease({
                leasePath,
                token            : 'owner-1',
                fsModule         : fdAsyncFs,
                fsync            : true,
                isStale          : isExpired(t1),
                buildRenewedLease: cur => ({
                    ...cur,
                    renewedAt: new Date(t1).toISOString(),
                    expiresAt: new Date(t1 + TTL).toISOString()
                })
            });
            expect(asyncRenew).toMatchObject({
                status : 'renewed',
                renewed: true,
                lease  : {
                    renewedAt: new Date(t1).toISOString(),
                    expiresAt: new Date(t1 + TTL).toISOString()
                }
            });
            expect(asyncFsyncs).toBeGreaterThanOrEqual(2);

            const fdSyncFs = {
                ...fs,
                fsyncSync(fd) {
                    syncFsyncs += 1;
                    return fs.fsyncSync(fd);
                }
            };

            const syncRenew = renewGuardedFileLeaseSync({
                leasePath,
                token            : 'owner-1',
                fsModule         : fdSyncFs,
                fsync            : true,
                isStale          : isExpired(t2),
                buildRenewedLease: cur => ({
                    ...cur,
                    renewedAt: new Date(t2).toISOString(),
                    expiresAt: new Date(t2 + TTL).toISOString()
                })
            });
            expect(syncRenew).toMatchObject({
                status : 'renewed',
                renewed: true,
                lease  : {
                    renewedAt: new Date(t2).toISOString(),
                    expiresAt: new Date(t2 + TTL).toISOString()
                }
            });
            expect(syncFsyncs).toBeGreaterThanOrEqual(2);
        } finally {
            await fs.remove(dir);
        }
    });

    test('inspection uses read-only fsModule methods only (crossNamespace :ro mount compatible)', async () => {
        const dir = tmpDir();

        try {
            const leasePath = path.join(dir, 'readonly.json');
            await fs.writeJson(leasePath, {
                token    : 'ro-token',
                expiresAt: new Date(T0 + TTL).toISOString()
            });

            const readOnlyAsyncFs = new Proxy({}, {
                get(_, prop) {
                    if (prop === 'readFile') return (...args) => fs.readFile(...args);
                    throw new Error(`Unexpected fs access during async inspection: ${String(prop)}`);
                }
            });
            const readOnlySyncFs = new Proxy({}, {
                get(_, prop) {
                    if (prop === 'readFileSync') return (...args) => fs.readFileSync(...args);
                    throw new Error(`Unexpected fs access during sync inspection: ${String(prop)}`);
                }
            });

            await expect(inspectGuardedFileLease({
                leasePath,
                fsModule: readOnlyAsyncFs,
                isStale : isExpired(T0)
            })).resolves.toMatchObject({status: 'active', active: true, stale: false});

            expect(inspectGuardedFileLeaseSync({
                leasePath,
                fsModule: readOnlySyncFs,
                isStale : isExpired(T0 + TTL + 1)
            })).toMatchObject({status: 'stale', active: false, stale: true});
        } finally {
            await fs.remove(dir);
        }
    });

    test('release enforces token ownership, handles guard eviction, and cleans up on match (sync + async)', async () => {
        const dir = tmpDir();

        try {
            const leasePath = path.join(dir, 'release.json');
            const guardPath = `${leasePath}${LIFECYCLE_GUARD_SUFFIX}`;

            await acquireGuardedFileLease({
                leasePath,
                lease  : {token: 'real-token', expiresAt: new Date(T0 + TTL).toISOString()},
                isStale: isExpired(T0)
            });

            await expect(releaseGuardedFileLease({
                leasePath,
                token  : 'wrong-token',
                isStale: isExpired(T0)
            })).resolves.toMatchObject({status: 'not-owner', released: false});
            expect(releaseGuardedFileLeaseSync({
                leasePath,
                token  : 'wrong-token',
                isStale: isExpired(T0)
            })).toMatchObject({status: 'not-owner', released: false});

            const evictedAsyncFs = {
                ...fs,
                async stat(target, ...rest) {
                    if (typeof target === 'string' && target.startsWith(guardPath) && path.basename(target).startsWith('owner-')) {
                        const err = new Error('ENOENT');
                        err.code = 'ENOENT';
                        throw err;
                    }
                    return fs.stat(target, ...rest);
                }
            };
            await expect(releaseGuardedFileLease({
                leasePath,
                token   : 'real-token',
                fsModule: evictedAsyncFs,
                isStale : isExpired(T0)
            })).resolves.toMatchObject({status: 'not-owner', released: false, guardEvicted: true});
            expect(await fs.pathExists(leasePath)).toBe(true);

            const evictedSyncFs = {
                ...fs,
                statSync(target, ...rest) {
                    if (typeof target === 'string' && target.startsWith(guardPath) && path.basename(target).startsWith('owner-')) {
                        const err = new Error('ENOENT');
                        err.code = 'ENOENT';
                        throw err;
                    }
                    return fs.statSync(target, ...rest);
                }
            };
            expect(releaseGuardedFileLeaseSync({
                leasePath,
                token   : 'real-token',
                fsModule: evictedSyncFs,
                isStale : isExpired(T0)
            })).toMatchObject({status: 'not-owner', released: false, guardEvicted: true});
            expect(fs.pathExistsSync(leasePath)).toBe(true);

            await expect(releaseGuardedFileLease({
                leasePath,
                token  : 'real-token',
                isStale: isExpired(T0)
            })).resolves.toMatchObject({status: 'released', released: true});
            expect(await fs.pathExists(leasePath)).toBe(false);

            expect(releaseGuardedFileLeaseSync({
                leasePath,
                token  : 'real-token',
                isStale: isExpired(T0)
            })).toMatchObject({status: 'missing', released: false});
        } finally {
            await fs.remove(dir);
        }
    });

    test('heavyMaintenanceLeasePrimitives delegates exclusively through fileLease without direct lifecycleGuard or atomicFileWrite imports', async () => {
        const source = await fs.readFile(
            path.resolve(process.cwd(), 'ai/daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs'),
            'utf8'
        );

        expect(source).toContain("from '../../shared/fileLease.mjs'");
        expect(source).not.toMatch(/lifecycleGuard\.mjs/);
        expect(source).not.toMatch(/atomicFileWrite\.mjs/);
    });

    test('toEpochMs handles Date instances created before globalThis.Date is subclassed', () => {
        const RealDate = Date,
              sample   = new RealDate('2026-10-01T00:00:00.000Z');
        try {
            globalThis.Date = class extends RealDate {};
            expect(sample instanceof Date).toBe(false);
            expect(toEpochMs(sample)).toBe(sample.getTime());
        } finally {
            globalThis.Date = RealDate;
        }
    });

    test('guarded mutators fail closed when caller token, stored token, or isStale predicate is missing (sync + async)', async () => {
        const dir       = await fs.mkdtemp(path.join(os.tmpdir(), 'guarded-lease-preconditions-'));
        const leasePath = path.join(dir, 'lease.json');
        const original  = JSON.stringify({owner: 'holder-without-token', pid: 42}, null, 2);

        try {
            await fs.writeFile(leasePath, original, 'utf8');

            // Omitted or blank caller token fails before mutating even when stored lease also lacks token
            await expect(releaseGuardedFileLease({leasePath})).rejects.toThrow(TypeError);
            expect(() => releaseGuardedFileLeaseSync({leasePath})).toThrow(TypeError);
            await expect(releaseGuardedFileLease({leasePath, token: '   '})).rejects.toThrow(TypeError);
            expect(() => releaseGuardedFileLeaseSync({leasePath, token: ''})).toThrow(TypeError);

            await expect(renewGuardedFileLease({
                leasePath,
                buildRenewedLease: current => ({...current, renewed: true})
            })).rejects.toThrow(TypeError);
            expect(() => renewGuardedFileLeaseSync({
                leasePath,
                buildRenewedLease: current => ({...current, renewed: true})
            })).toThrow(TypeError);

            // Valid caller token against a stored lease lacking a token field returns not-owner without mutating
            await expect(releaseGuardedFileLease({leasePath, token: 'caller-token'}))
                .resolves.toMatchObject({status: 'not-owner', released: false});
            expect(releaseGuardedFileLeaseSync({leasePath, token: 'caller-token'}))
                .toMatchObject({status: 'not-owner', released: false});
            await expect(renewGuardedFileLease({
                leasePath,
                token            : 'caller-token',
                buildRenewedLease: current => ({...current, renewed: true})
            })).resolves.toMatchObject({status: 'not-owner', renewed: false});
            expect(renewGuardedFileLeaseSync({
                leasePath,
                token            : 'caller-token',
                buildRenewedLease: current => ({...current, renewed: true})
            })).toMatchObject({status: 'not-owner', renewed: false});

            // Omitted isStale fails closed at acquire/inspect and never treats a valid file as malformed
            await expect(acquireGuardedFileLease({leasePath, lease: {owner: 'attacker', token: 't2'}}))
                .rejects.toThrow(TypeError);
            expect(() => acquireGuardedFileLeaseSync({leasePath, lease: {owner: 'attacker', token: 't2'}}))
                .toThrow(TypeError);
            await expect(inspectGuardedFileLease({leasePath})).rejects.toThrow(TypeError);
            expect(() => inspectGuardedFileLeaseSync({leasePath})).toThrow(TypeError);

            // Throwing isStale predicate propagates instead of misclassifying a valid JSON file as malformed
            const boom = () => {
                throw new Error('predicate-boom');
            };
            await expect(inspectGuardedFileLease({leasePath, isStale: boom})).rejects.toThrow('predicate-boom');
            expect(() => inspectGuardedFileLeaseSync({leasePath, isStale: boom})).toThrow('predicate-boom');
            await expect(acquireGuardedFileLease({leasePath, lease: {owner: 'attacker'}, isStale: boom}))
                .rejects.toThrow('predicate-boom');
            expect(() => acquireGuardedFileLeaseSync({leasePath, lease: {owner: 'attacker'}, isStale: boom}))
                .toThrow('predicate-boom');

            // Lease file remains completely intact after every refused operation
            expect(await fs.readFile(leasePath, 'utf8')).toBe(original);
        } finally {
            await fs.remove(dir);
        }
    });

    test('stale takeover is identity-preserving across concurrent reclaimers', async () => {
        const dir       = tmpDir();
        const leasePath = path.join(dir, 'two-reclaimers.json');
        const staleAt   = new Date(T0 - 1000).toISOString();
        const freshAt   = new Date(T0 + TTL).toISOString();
        const isStale   = isExpired(T0);

        try {
            await fs.writeJson(leasePath, {token: 'stale-token', expiresAt: staleAt});

            let bAtTakeover,
                releaseB;
            const bArrived = new Promise(resolve => { bAtTakeover = resolve; });
            const bGate    = new Promise(resolve => { releaseB = resolve; });
            const gatedFs  = {
                ...fs,
                async mkdir(...args) {
                    bAtTakeover();
                    await bGate;
                    return fs.mkdir(...args);
                }
            };

            const contenderB = acquireGuardedFileLease({
                leasePath,
                lease   : {token: 'token-b', expiresAt: freshAt},
                fsModule: gatedFs,
                isStale
            });
            await bArrived;

            const resultA = await acquireGuardedFileLease({
                leasePath,
                lease: {token: 'token-a', expiresAt: freshAt},
                isStale
            });
            expect(resultA).toMatchObject({acquired: true, status: 'acquired-after-stale'});

            releaseB();
            const resultB = await contenderB;
            expect(resultB).toMatchObject({acquired: false, status: 'held'});
            expect((await fs.readJson(leasePath)).token).toBe('token-a');
        } finally {
            await fs.remove(dir);
        }
    });

    test('async and sync stale recovery defer when the lease is replaced after stale observation', async () => {
        const dir     = tmpDir();
        const staleAt = new Date(T0 - 1000).toISOString();
        const freshAt = new Date(T0 + TTL).toISOString();
        const isStale = isExpired(T0);

        try {
            const asyncPath = path.join(dir, 'async-swap.json');
            await fs.writeJson(asyncPath, {token: 'stale-token', expiresAt: staleAt});
            let   asyncSwapped = false;
            const asyncRes     = await acquireGuardedFileLease({
                leasePath: asyncPath,
                lease    : {token: 'reclaimer', expiresAt: freshAt},
                isStale,
                fsModule : {
                    ...fs,
                    async mkdir(...args) {
                        if (!asyncSwapped) {
                            asyncSwapped = true;
                            await fs.writeJson(asyncPath, {token: 'fresh-async', expiresAt: freshAt});
                        }
                        return fs.mkdir(...args);
                    }
                }
            });
            expect(asyncRes).toMatchObject({acquired: false, status: 'held'});
            expect((await fs.readJson(asyncPath)).token).toBe('fresh-async');

            const syncPath = path.join(dir, 'sync-swap.json');
            fs.writeJsonSync(syncPath, {token: 'stale-token', expiresAt: staleAt});
            let   syncSwapped = false;
            const syncRes     = acquireGuardedFileLeaseSync({
                leasePath: syncPath,
                lease    : {token: 'reclaimer', expiresAt: freshAt},
                isStale,
                fsModule : {
                    ...fs,
                    mkdirSync(...args) {
                        if (!syncSwapped) {
                            syncSwapped = true;
                            fs.writeJsonSync(syncPath, {token: 'fresh-sync', expiresAt: freshAt});
                        }
                        return fs.mkdirSync(...args);
                    }
                }
            });
            expect(syncRes).toMatchObject({acquired: false, status: 'held'});
            expect(fs.readJsonSync(syncPath).token).toBe('fresh-sync');
        } finally {
            await fs.remove(dir);
        }
    });

    test('async and sync release cannot remove a replacement owner installed after release began', async () => {
        const dir     = tmpDir();
        const freshAt = new Date(T0 + TTL).toISOString();
        const isStale = isExpired(T0);

        try {
            const asyncPath = path.join(dir, 'async-release-swap.json');
            await fs.writeJson(asyncPath, {token: 'old-token', expiresAt: freshAt});
            let   asyncSwapped = false;
            const asyncRes     = await releaseGuardedFileLease({
                leasePath: asyncPath,
                token    : 'old-token',
                isStale,
                fsModule : {
                    ...fs,
                    async mkdir(...args) {
                        if (!asyncSwapped) {
                            asyncSwapped = true;
                            await fs.writeJson(asyncPath, {token: 'replacement-async', expiresAt: freshAt});
                        }
                        return fs.mkdir(...args);
                    }
                }
            });
            expect(asyncRes).toMatchObject({status: 'not-owner', released: false});
            expect((await fs.readJson(asyncPath)).token).toBe('replacement-async');

            const syncPath = path.join(dir, 'sync-release-swap.json');
            fs.writeJsonSync(syncPath, {token: 'old-token', expiresAt: freshAt});
            let   syncSwapped = false;
            const syncRes     = releaseGuardedFileLeaseSync({
                leasePath: syncPath,
                token    : 'old-token',
                isStale,
                fsModule : {
                    ...fs,
                    mkdirSync(...args) {
                        if (!syncSwapped) {
                            syncSwapped = true;
                            fs.writeJsonSync(syncPath, {token: 'replacement-sync', expiresAt: freshAt});
                        }
                        return fs.mkdirSync(...args);
                    }
                }
            });
            expect(syncRes).toMatchObject({status: 'not-owner', released: false});
            expect(fs.readJsonSync(syncPath).token).toBe('replacement-sync');
        } finally {
            await fs.remove(dir);
        }
    });

    test('lifecycle guard serializes stale recovery against release', async () => {
        const dir       = tmpDir();
        const leasePath = path.join(dir, 'guard-serialization.json');
        const staleAt   = new Date(T0 - 1000).toISOString();
        const freshAt   = new Date(T0 + TTL).toISOString();
        const isStale   = isExpired(T0);

        try {
            await fs.writeJson(leasePath, {token: 'stale-token', expiresAt: staleAt});

            let rAtUnlink,
                releaseR;
            const rArrived = new Promise(resolve => { rAtUnlink = resolve; });
            const rGate    = new Promise(resolve => { releaseR = resolve; });
            const gatedFs  = {
                ...fs,
                async unlink(...args) {
                    rAtUnlink();
                    await rGate;
                    return fs.unlink(...args);
                }
            };

            const reclaimer = acquireGuardedFileLease({
                leasePath,
                lease   : {token: 'token-r', expiresAt: freshAt},
                fsModule: gatedFs,
                isStale
            });
            await rArrived;

            const releaseAttempt = releaseGuardedFileLease({leasePath, token: 'stale-token', isStale});
            await new Promise(resolve => setTimeout(resolve, 50));
            releaseR();

            const [reclaimResult, releaseResult] = await Promise.all([reclaimer, releaseAttempt]);
            expect(reclaimResult).toMatchObject({acquired: true, status: 'acquired-after-stale'});
            expect(releaseResult).toMatchObject({status: 'not-owner', released: false});
            expect((await fs.readJson(leasePath)).token).toBe('token-r');
        } finally {
            await fs.remove(dir);
        }
    });

    test('live contended lifecycle guard defers acquire and rejects release/renew with guard path (sync + async)', async () => {
        const dir       = tmpDir();
        const leasePath = path.join(dir, 'contended-guard.json');
        const guardPath = `${leasePath}${LIFECYCLE_GUARD_SUFFIX}`;
        const staleAt   = new Date(T0 - 1000).toISOString();
        const freshAt   = new Date(T0 + TTL).toISOString();
        const isStale   = isExpired(T0);

        try {
            await fs.writeJson(leasePath, {token: 'stale-token', expiresAt: staleAt});
            await fs.ensureDir(guardPath);
            const liveOwnerFile = path.join(guardPath, 'owner-live-peer');
            await fs.writeFile(liveOwnerFile, '', 'utf8');

            const acquireResult = await acquireGuardedFileLease({
                leasePath,
                lease            : {token: 'token-c', expiresAt: freshAt},
                guardStaleAfterMs: 60_000,
                fsModule         : contentionFs,
                isStale
            });
            expect(acquireResult).toMatchObject({acquired: false, status: 'held', guardContended: true});
            expect((await fs.readJson(leasePath)).token).toBe('stale-token');
            expect(await fs.pathExists(liveOwnerFile)).toBe(true);

            await Promise.all([
                expect(releaseGuardedFileLease({
                    leasePath,
                    token            : 'stale-token',
                    guardStaleAfterMs: 60_000,
                    fsModule         : contentionFs,
                    isStale
                })).rejects.toThrow(guardPath),
                expect(renewGuardedFileLease({
                    leasePath,
                    token            : 'stale-token',
                    buildRenewedLease: cur => cur,
                    guardStaleAfterMs: 60_000,
                    fsModule         : contentionFs,
                    isStale
                })).rejects.toThrow(guardPath)
            ]);

            expect(() => releaseGuardedFileLeaseSync({
                leasePath,
                token            : 'stale-token',
                guardStaleAfterMs: 60_000,
                fsModule         : contentionFs,
                isStale
            })).toThrow(guardPath);

            expect(() => renewGuardedFileLeaseSync({
                leasePath,
                token            : 'stale-token',
                buildRenewedLease: cur => cur,
                guardStaleAfterMs: 60_000,
                fsModule         : contentionFs,
                isStale
            })).toThrow(guardPath);
        } finally {
            await fs.remove(dir);
        }
    });

    test('evicted stalled holder during acquireGuardedFileLease defers instead of mutating the successor', async () => {
        const dir       = tmpDir();
        const leasePath = path.join(dir, 'evicted-acquire.json');
        const guardPath = `${leasePath}${LIFECYCLE_GUARD_SUFFIX}`;
        const staleAt   = new Date(T0 - 1000).toISOString();
        const freshAt   = new Date(T0 + TTL).toISOString();
        const isStale   = isExpired(T0);

        try {
            await fs.writeJson(leasePath, {token: 'stale-token', expiresAt: staleAt});

            let hAtProbe,
                releaseH,
                hPaused = false;
            const hArrived = new Promise(resolve => { hAtProbe = resolve; });
            const hGate    = new Promise(resolve => { releaseH = resolve; });
            const fsForH   = {
                ...fs,
                async stat(target, ...rest) {
                    if (!hPaused && typeof target === 'string'
                        && target.startsWith(guardPath) && path.basename(target).startsWith('owner-')) {
                        hPaused = true;
                        hAtProbe();
                        await hGate;
                    }
                    return fs.stat(target, ...rest);
                }
            };

            const holder = acquireGuardedFileLease({
                leasePath,
                lease            : {token: 'token-h', expiresAt: freshAt},
                fsModule         : fsForH,
                guardStaleAfterMs: 200,
                isStale
            });
            await hArrived;

            const [hOwnerName] = (await fs.readdir(guardPath)).filter(name => name.startsWith('owner-'));
            const past         = new Date(Date.now() - 60_000);
            await fs.utimes(path.join(guardPath, hOwnerName), past, past);

            const successor = await acquireGuardedFileLease({
                leasePath,
                lease            : {token: 'token-s', expiresAt: freshAt},
                guardStaleAfterMs: 200,
                isStale
            });
            expect(successor).toMatchObject({acquired: true});

            releaseH();
            const resultH = await holder;
            expect(resultH).toMatchObject({acquired: false, status: 'held', guardEvicted: true});
            expect((await fs.readJson(leasePath)).token).toBe('token-s');
        } finally {
            await fs.remove(dir);
        }
    });

    test('paused in-flight exclusive write never exposes a 0-byte malformed lease or split-brain dual owner (#2256)', async () => {
        const dir       = tmpDir();
        const leasePath = path.join(dir, 'atomic-publish.json');
        const freshAt   = new Date(T0 + TTL).toISOString();
        const isStale   = isExpired(T0);

        try {
            let releaseWriteA,
                pausedOnce = false;
            const writeStarted = new Promise(resolve => {
                // Resolved as soon as contender A has opened its file and paused mid-write.
                releaseWriteA = {markStarted: resolve, release: null};
            });
            const writeGate = new Promise(resolve => { releaseWriteA.release = resolve; });

            const slowFsA = {
                ...fs,
                async writeFile(target, payload, opts) {
                    if (!pausedOnce && typeof target === 'string' && target.startsWith(leasePath)) {
                        pausedOnce = true;
                        const fh = await fs.promises.open(target, 'wx');
                        releaseWriteA.markStarted();
                        await writeGate;
                        await fh.writeFile(payload, 'utf8');
                        await fh.close();
                        return;
                    }
                    return fs.writeFile(target, payload, opts);
                }
            };

            const contenderA = acquireGuardedFileLease({
                leasePath,
                lease   : {owner: 'summary', token: 'token-a', expiresAt: freshAt},
                fsModule: slowFsA,
                isStale
            });
            await writeStarted;

            // While contender A is still writing its scratch file, leasePath has never appeared as a
            // 0-byte file; contender B claims cleanly via atomic link and contender A sees EEXIST → held.
            const resultB = await acquireGuardedFileLease({
                leasePath,
                lease: {owner: 'kbSync', token: 'token-b', expiresAt: freshAt},
                isStale
            });
            releaseWriteA.release();
            const resultA = await contenderA;

            const winners = [resultA, resultB].filter(result => result.acquired);
            expect(winners).toHaveLength(1);
            expect(resultB).toMatchObject({acquired: true, status: 'acquired'});
            expect(resultA).toMatchObject({acquired: false, status: 'held', lease: {owner: 'kbSync', token: 'token-b'}});
            expect((await fs.readJson(leasePath)).token).toBe('token-b');
            expect(await fs.readdir(dir), 'no leaked .tmp scratch files remain after contention').toEqual(['atomic-publish.json']);
        } finally {
            await fs.remove(dir);
        }
    });

    test('sync exclusive publish uses linkSync with ENOTSUP fallback and pulse rewrites atomically via renameSync (#2256)', () => {
        const dir       = tmpDir();
        const leasePath = path.join(dir, 'sync-atomic.json');
        const freshAt   = new Date(T0 + TTL).toISOString();
        const isStale   = isExpired(T0);

        try {
            let   linkCalls = 0;
            const trackedFs = {
                ...fs,
                linkSync(source, target) {
                    linkCalls += 1;
                    return fs.linkSync(source, target);
                }
            };

            const acquired = acquireGuardedFileLeaseSync({
                leasePath,
                lease   : {owner: 'summary', token: 'token-1', expiresAt: freshAt},
                fsModule: trackedFs,
                isStale
            });
            expect(acquired).toMatchObject({acquired: true, status: 'acquired'});
            expect(linkCalls).toBe(1);

            const contended = acquireGuardedFileLeaseSync({
                leasePath,
                lease   : {owner: 'kbSync', token: 'token-2', expiresAt: freshAt},
                fsModule: trackedFs,
                isStale
            });
            expect(contended).toMatchObject({acquired: false, status: 'held'});
            expect(linkCalls).toBe(2);
            expect(fs.readdirSync(dir), 'no leaked .tmp scratch files remain after sync acquire/contention').toEqual(['sync-atomic.json']);

            // ENOTSUP fallback still creates exclusively without leaking scratch files.
            const fallbackPath = path.join(dir, 'enotsup.json');
            const enotsupFs    = {
                ...fs,
                linkSync() {
                    const err = new Error('Operation not supported');
                    err.code = 'ENOTSUP';
                    throw err;
                }
            };
            expect(acquireGuardedFileLeaseSync({
                leasePath: fallbackPath,
                lease    : {owner: 'fallback', token: 'token-f', expiresAt: freshAt},
                fsModule : enotsupFs,
                isStale
            })).toMatchObject({acquired: true, status: 'acquired'});
            expect(fs.readdirSync(dir).sort()).toEqual(['enotsup.json', 'sync-atomic.json']);

            // pulse() publishes refreshed heartbeats via atomic renameSync, never truncating lockPath in place.
            const {now, advance} = clock();
            const lockName       = '.authority-lease-pulse-atomic';
            const lockPath       = path.join(dir, lockName);
            let   inPlaceWrites  = 0;
            let   atomicRenames  = 0;
            const pulseFs        = {
                ...fs,
                writeFileSync(target, ...args) {
                    if (target === lockPath) inPlaceWrites += 1;
                    return fs.writeFileSync(target, ...args);
                },
                renameSync(source, target) {
                    if (target === lockPath) atomicRenames += 1;
                    return fs.renameSync(source, target);
                }
            };

            const handle = acquireFileLease({...LEASE_OPTS(dir), filename: lockName, pid: 4242, now, fs: pulseFs});
            fs.chmodSync(lockPath, 0o640);
            advance(5_000);
            expect(handle.pulse()).toEqual({contended: false, held: true});
            expect(inPlaceWrites).toBe(0);
            expect(atomicRenames).toBe(1);
            expect(fs.statSync(lockPath).mode & 0o777, 'pulse preserves the live lease permission bits').toBe(0o640);
            expect(fs.readJsonSync(lockPath).lastPulse).toBe('2026-07-31T23:00:05.000Z');
            handle.release();
        } finally {
            fs.removeSync(dir);
        }
    });

    test('unlink-only filesystem adapters clean up hard-link scratch entries across async and sync paths (#2256)', async () => {
        const dir     = tmpDir();
        const freshAt = new Date(T0 + TTL).toISOString();
        const isStale = isExpired(T0);

        try {
            let asyncUnlinks = 0,
                syncUnlinks  = 0;

            const unlinkOnlyAsyncFs = {
                ensureDir: (...args) => fs.ensureDir(...args),
                writeFile: (...args) => fs.writeFile(...args),
                readFile : (...args) => fs.readFile(...args),
                link     : (...args) => fs.link(...args),
                unlink   : (...args) => {
                    asyncUnlinks += 1;
                    return fs.unlink(...args);
                }
            };
            const unlinkOnlySyncFs = {
                ensureDirSync: (...args) => fs.ensureDirSync(...args),
                writeFileSync: (...args) => fs.writeFileSync(...args),
                readFileSync : (...args) => fs.readFileSync(...args),
                linkSync     : (...args) => fs.linkSync(...args),
                unlinkSync   : (...args) => {
                    syncUnlinks += 1;
                    return fs.unlinkSync(...args);
                }
            };

            const asyncPath = path.join(dir, 'unlink-only-async.json');
            const syncPath  = path.join(dir, 'unlink-only-sync.json');

            await expect(acquireGuardedFileLease({
                leasePath: asyncPath,
                lease    : {owner: 'async-owner', token: 't-async', expiresAt: freshAt},
                fsModule : unlinkOnlyAsyncFs,
                isStale
            })).resolves.toMatchObject({acquired: true, status: 'acquired'});

            expect(acquireGuardedFileLeaseSync({
                leasePath: syncPath,
                lease    : {owner: 'sync-owner', token: 't-sync', expiresAt: freshAt},
                fsModule : unlinkOnlySyncFs,
                isStale
            })).toMatchObject({acquired: true, status: 'acquired'});

            expect(asyncUnlinks).toBe(1);
            expect(syncUnlinks).toBe(1);
            expect(fs.readdirSync(dir).sort()).toEqual(['unlink-only-async.json', 'unlink-only-sync.json']);
        } finally {
            await fs.remove(dir);
        }
    });
});
