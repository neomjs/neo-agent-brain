/**
 * @module ai/services/fleet/setupOrchestration
 * @summary The first-run recipe's effect orchestration, one implementation for every renderer with host
 * authority: the CLI (`ai/scripts/setup/firstRun.mjs`) and the vessel's setup broker. `performEffects`
 * turns the consented preset and the operator's credential files into the host effects' inputs and
 * applies them in their execution order, then performs the `verify` witness through the served plane;
 * `settlePending` closes an interrupted host effect from a fresh matching observation. Both write only
 * through `hostEffects`, so an effect accepted for the same input never runs again, and an interrupted one
 * is settled by observation, never replayed.
 *
 * **One writer is the caller's precondition.** Every write goes through `applyEffect` or `settleReceipt` on
 * the `recordPath` the caller names, and neither re-reads nor locks that file: the caller holds the current
 * record exclusively and serializes its calls. Nothing here detects a crossed write.
 *
 * The module reads no Agent OS config and derives no path from its own location: the config source a
 * preset is checked against arrives as `configSourcePath`, from the entrypoint.
 */

import path                                                                                 from 'node:path';
import {composeCredentialEffects, credentialEnvEntries, presetEnvRefusals, secretFileNames} from './credentialStep.mjs';
import {
    EMPTY_FOUNDING_TEXT,
    UNFOUNDED_SNAPSHOT_CODES,
    classifyFoundingObservation,
    foundingCarrierText,
    inspectPreservedPublicationEnv,
    observePlaneLineage,
    provisionFamilyPublicationTrust
}                                                                                             from './familyPublicationProvisioning.mjs';
import {RECIPE_STEPS, STEP_KINDS, STEP_STATUSES}                                                                                                 from './firstRunRecipe.mjs';
import {
    EFFECT_IDS, applyEffect, effectInputKey, patchEnvFile, persistSetupRecord, readForgeStatus, renderEnvFile, runFleetPublicationJournal, runSubjectBindings, settleReceipt, writeOwnerOnly
} from './hostEffects.mjs';
import {presets}                                                                                                                        from './placementPresets.mjs';
import {createPlaneWitnessClient}                                                                                                       from './planeWitnessClient.mjs';
import {PRIMARY_VOLUME_STATE, observePrimaryStoreVolume}                                                                                from './primaryStoreVolume.mjs';
import {RECEIPT_OUTCOMES, compositionKey, contentDigest, describeBinding, findConsent, findReceipt, readSetupRecord, withClass9Failure} from './setupRunRecord.mjs';
import {performVerify, verifyExits}                                                                                                     from './verifyEffect.mjs';
import {
    resolveWakeSetupPaths,
    selectWakeRecordsStateDir
} from './wakeReceiverSetup.mjs';

export {compositionKey, inspectPreservedPublicationEnv};

/**
 * The order the effects run in, whichever renderer runs them: the recipe's effect steps as it lists them,
 * read from the recipe and stated nowhere else (bootstrap-record decision §2.10). `verify` is last: it runs
 * through the plane the others bring up, and only behind a fresh `served-plane` and `validation`
 * (`VERIFY_GATES`).
 * @type {String[]}
 */
export const EFFECT_ORDER = Object.freeze(RECIPE_STEPS.filter(step => step.kind === STEP_KINDS.effect).map(step => step.effectId));

/**
 * The recipe steps that must read `ok` in the evaluation a `verify` run reads — the witness is written only
 * through the plane the run targets, validated with the configuration it supplied. The recipe's `verify`
 * step declares them.
 * @type {String[]}
 */
export const VERIFY_GATES = RECIPE_STEPS.find(step => step.effectId === EFFECT_IDS.verify).gates;

/**
 * The effects whose result is a host file: they run before the plane exists, and bring it up.
 * @type {String[]}
 */
const HOST_FILE_EFFECTS = Object.freeze(EFFECT_ORDER.slice(0, EFFECT_ORDER.indexOf(EFFECT_IDS.composeUp)));

/**
 * @summary The compose context of the profile's plane, as `compose-up` brings it up and as every later command
 * addresses it: the project, the checkout holding its files, the env carrier, the files in order and the profiles.
 * @param {Object} layout `{composeProject, composeDir, envFile, composeFiles, composeProfiles}`.
 * @returns {{project: String, cwd: String, envFile: String, composeFiles: String[], profiles: String[]}}
 */
export function composeContextOf(layout) {
    return {project: layout.composeProject, cwd: layout.composeDir, envFile: layout.envFile, composeFiles: layout.composeFiles, profiles: layout.composeProfiles ?? []};
}

/**
 * @summary The host-effect inputs a run's current consents render, and their input keys — pure, reading no
 * credential file contents and running no command. Both {@link performEffects} and the host-file observers
 * derive their keys here so a receipt and its observation always compare the same identity.
 * @param {Object}  options
 * @param {Object|null} options.record
 * @param {Object}      options.layout `{envFile, secretsDir, composeDir, composeFiles, composeProject, wakeStateDir, receiverlessWakeStateDir}`.
 * @param {Object}      options.target `{planeId, dataRoot}`.
 * @param {Boolean}     [options.supported=true] Whether the host platform supports the desktop wake receiver.
 * @param {Object|null} [options.publicationEnv=null] Optional explicit class-9 publication env entries (public boot descriptor + signer mount paths, never private key material).
 * @returns {Object|null} `null` until a known preset is consented.
 */
export function consentedInputs({record, layout, target, supported = true, publicationEnv = null}) {
    const preset = presets.find(row => row.id === (record ? findConsent(record, 'preset')?.answer : null));

    if (!preset || !layout?.envFile || !layout?.secretsDir) {
        return null;
    }

    let recordsStateDir = null;

    try {
        recordsStateDir = selectWakeRecordsStateDir(layout, {
            consentAnswer: record ? findConsent(record, 'desktop-wake')?.answer ?? null : null,
            supported
        });
    } catch {
        recordsStateDir = null;
    }

    const
        needsProviderKey = Array.isArray(preset.requires) && preset.requires.includes('providerKey'),
        secretSources    = {
            planeCredential: record ? findConsent(record, 'plane-credential')?.answer ?? null : null,
            providerKey    : needsProviderKey ? (record ? findConsent(record, 'provider-key')?.answer ?? null : null) : null
        },
        preserved        = publicationEnv === null
            ? inspectPreservedPublicationEnv({envFile: layout.envFile, record, secretsDir: layout.secretsDir, target})
            : {code: null, env: publicationEnv, reason: null, state: 'bound'},
        pubCustodyRefusal = preserved.state === 'refused'
            ? {code: preserved.code, reason: preserved.reason}
            : null,
        activePubEnv     = preserved.env,
        carrier          = {
            path   : layout.envFile,
            entries: {
                ...preset.env,
                ...credentialEnvEntries({preset, secretsDir: layout.secretsDir}),
                NEO_PLANE_ID       : target?.planeId ?? null,
                NEO_PLANE_DATA_ROOT: target?.dataRoot ?? null,
                ...(recordsStateDir ? {NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: path.join(recordsStateDir, 'records')} : {}),
                ...(activePubEnv ?? {})
            },
            ...(recordsStateDir ? {recordsStateDir} : {})
        },
        secretsKey       = effectInputKey(EFFECT_IDS.writeSecrets, {
            files  : secretFileNames(preset).map(name => ({path: path.join(layout.secretsDir, name)})),
            sources: secretSources
        }),
        carrierKey       = effectInputKey(EFFECT_IDS.writeEnv, carrier);

    let envDigest      = null,
        carrierProblem = pubCustodyRefusal?.reason ?? null;

    try {
        envDigest = contentDigest(renderEnvFile(carrier.entries));
    } catch (error) {
        carrierProblem = carrierProblem ?? (error?.message ?? String(error));
    }

    const
        composition = {...composeContextOf(layout), ...(envDigest ? {envDigest} : {})},
        canCompose  = Boolean(envDigest && layout.composeProject && layout.composeDir && Array.isArray(layout.composeFiles) && layout.composeFiles.length > 0);

    return {
        carrier,
        carrierProblem,
        composition,
        publicationCustodyRefusal: pubCustodyRefusal,
        publicationState         : preserved.state,
        secretSources,
        keys                     : {
            [EFFECT_IDS.writeSecrets]: secretsKey,
            [EFFECT_IDS.writeEnv]    : carrierKey,
            [EFFECT_IDS.composeUp]   : canCompose ? effectInputKey(EFFECT_IDS.composeUp, composition) : null
        }
    };
}

/**
 * @summary The credential step and the effects after it. The preset's env set is refused BEFORE any write
 * when the profile would not honour it (`presetEnvRefusals` over the config source and the Compose files);
 * the credentials are read from the operator's consented files and composed into secret files (the
 * admission token, a minted Fleet plane bearer, a hosted preset's provider key) and `_FILE` env values, so
 * the carrier and the record carry paths, never a value. The effects then run in
 * {@link EFFECT_ORDER}: one observed `ok` is skipped, and one `reconcile-required` or not accepted halts the
 * run — an unsettled effect is never replayed, nothing is performed on top of it, and the halt is reported
 * with the reason it is unsettled.
 *
 * `effectIds` lets a renderer run some effects only, without changing that order: an effect left out that is
 * not `ok` yet halts the run before anything after it, so a selected effect never runs past an unfinished
 * predecessor — and the halt says which step the selected effect waits for, the same step its evaluated row
 * names in `waitsFor`. An effect behind an unanswered question says so too. An empty selection does nothing;
 * an unknown id is refused through `report`. When `publication` is provided, class-9 trust provisioning runs
 * after `compose-up` (including when `compose-up` is already observed `ok`) either when `effectIds` is
 * omitted, when both `write-env` and `compose-up` are selected, or when `compose-up` is selected after an
 * `accepted` `write-env` receipt in the same bound run matches the current carrier input key (so single-row
 * renderers keep `effectIds: ['compose-up']` while observed-only foreign hosts, legacy receipts with
 * unrecorded input, mismatched carrier keys, unbound records, and `verify`-only calls stay read-only).
 *
 * `verify` (`verifyEffect.mjs`) is the one effect performed through the served plane rather than on the
 * host: it runs only when every {@link VERIFY_GATES} step reads `ok` in `evaluation` (else the run halts
 * there and says so through `report`), with the consented plane credential, under the run's own record; a
 * `pending` + `resumable` or `reconcile-required` receipt of it is RESUMED, not halted on — the effect
 * re-runs only its read-only sub-steps and never writes the witness again (the `newAttempt` consent is the
 * one exception, explicit by construction — and refused, with a report, once the witness is accepted).
 * @param {Object}   options
 * @param {Object}   options.record The current record, held exclusively by the caller.
 * @param {String}   options.recordPath
 * @param {Object}   options.host From `createHost`.
 * @param {Object}   options.layout `{envFile, secretsDir, composeDir, composeFiles, composeProject}`.
 * @param {Object}   options.target `{planeId, dataRoot, endpoint}`.
 * @param {Object}   options.evaluation The settled evaluation this run reads, from `evaluateRecipe`.
 * @param {Function} options.report `(message) → void`, once per refusal (a refused run writes nothing) and once for a halt: behind an unsettled effect, behind an effect the selection left out, or behind an unanswered question.
 * @param {String}   options.configSourcePath The Brain's `ai/configBase.mjs`, which a preset's env set is checked against.
 * @param {String[]} [options.effectIds] The effects to run now; every effect when absent.
 * @param {Boolean}  [options.newAttempt=false] The operator's explicit consent to write the witness again.
 * @param {Function} [options.evaluate=null] Optional `(record) → Promise<evaluation>` to refresh gated observations after preceding effects apply.
 * @param {Function} [options.createPlaneClient=createPlaneWitnessClient] `({endpoint, credential}) → {addMemory, recentTurns, recall, publicationSnapshot, close}`; a renderer without a plane (a fake host) passes `null` and `verify` is reported, not run.
 * @param {Object}   [options.publication] `{setupRoot, readLineage, readSnapshot?, founding?}` for {@link provisionPublicationInSetup}; without `readSnapshot` the snapshot is read through `createPlaneClient` with the consented plane credential.
 * @returns {Promise<Object>} The record after the run.
 */
export async function performEffects({record, recordPath, host, layout, target, evaluation, report, configSourcePath, effectIds, newAttempt = false, evaluate = null, createPlaneClient = createPlaneWitnessClient, publication = null}) {
    const selected = effectIds ? new Set(effectIds) : null;

    if (selected) {
        const unknown = [...selected].filter(effectId => !EFFECT_ORDER.includes(effectId));

        if (unknown.length > 0) {
            report(`unknown effect ${unknown.map(effectId => `'${effectId}'`).join(', ')}: the effects are ${EFFECT_ORDER.join(', ')}`);

            return record;
        }

        if (selected.size === 0) {
            return record;
        }
    }

    let current = record, activeEvaluation = evaluation, mutated = false;

    const
        consent = stepId => current.consents.find(row => row.stepId === stepId)?.answer ?? null,
        stepOf  = id => activeEvaluation.steps.find(step => step.id === id),
        // due: an effect this call would run — its row is not ok, or it is `verify` under the consent to write it again
        due     = effectId => (!selected || selected.has(effectId)) && (stepOf(effectId)?.status !== STEP_STATUSES.ok || (effectId === EFFECT_IDS.verify && newAttempt)),
        chosen  = consent('preset'),
        preset  = presets.find(row => row.id === chosen),
        patPath = consent('plane-credential'),
        keyPath = consent('provider-key');

    if (!preset || !patPath) {
        const waiting = EFFECT_ORDER.find(due), missing = chosen ? 'plane-credential' : 'preset';

        if (waiting) {
            report(chosen && !preset
                ? `the consented preset '${chosen}' is not in the preset table: no effect runs`
                : waitReport(waiting, {id: missing, status: stepOf(missing)?.status ?? STEP_STATUSES.pending, reason: stepOf(missing)?.reason ?? 'unanswered'}));
        }

        return record;
    }

    const desktopWakeStep = stepOf('desktop-wake');

    if (desktopWakeStep && desktopWakeStep.status !== STEP_STATUSES.ok) {
        const waiting = EFFECT_ORDER.find(due);

        if (waiting) {
            report(waitReport(waiting, {id: 'desktop-wake', status: desktopWakeStep.status, reason: desktopWakeStep.reason ?? 'unanswered'}));
        }

        return record;
    }

    let recordsStateDir = null;

    try {
        recordsStateDir = selectWakeRecordsStateDir(layout, {
            consentAnswer: consent('desktop-wake'),
            supported    : desktopWakeStep?.capability?.supported !== false
        });
    } catch (error) {
        report(`wake records directory refused before any write: ${error.message}`);

        return record;
    }

    const refusals = presetEnvRefusals({
        preset,
        configSource: await host.fsModule.readFile(configSourcePath, 'utf8'),
        composeTexts: await Promise.all(layout.composeFiles.map(file => host.fsModule.readFile(path.join(layout.composeDir, file), 'utf8')))
    });

    if (refusals.length > 0) {
        report(`preset '${preset.id}' refused before any write:\n  ${refusals.join('\n  ')}`);

        return record;
    }

    const credentials = composeCredentialEffects({
        preset,
        pat        : await host.fsModule.readFile(patPath, 'utf8'),
        providerKey: keyPath ? await host.fsModule.readFile(keyPath, 'utf8') : '',
        secretsDir : layout.secretsDir
    });

    if (credentials.refusals.length > 0) {
        report(`credentials refused before any write:\n  ${credentials.refusals.join('\n  ')}`);

        return record;
    }

    const
        consented = consentedInputs({
            record   : current,
            layout,
            target,
            supported: desktopWakeStep?.capability?.supported !== false
        }),
        inputs    = {
            [EFFECT_IDS.writeSecrets]: {
                files  : credentials.secretFiles.map(({path: filePath, content}) => ({path: filePath, content})),
                sources: consented.secretSources
            },
            [EFFECT_IDS.writeEnv] : consented.carrier,
            [EFFECT_IDS.composeUp]: consented.composition
        };

    if (consented?.publicationCustodyRefusal &&
        (!selected || selected.has(EFFECT_IDS.writeEnv) || selected.has(EFFECT_IDS.composeUp) || selected.has(EFFECT_IDS.verify))) {
        const reason = `existing publication custody refused before replacing carrier or composing (${consented.publicationCustodyRefusal.code}): ${consented.publicationCustodyRefusal.reason}`;
        report(reason);

        return persistClass9Failure({
            record: current,
            recordPath,
            host,
            state : 'refused',
            code  : consented.publicationCustodyRefusal.code,
            reason
        });
    }

    const
        writeEnvStep        = stepOf(EFFECT_IDS.writeEnv),
        writeEnvReceipt     = findReceipt(current, EFFECT_IDS.writeEnv),
        writeEnvRecordedKey = writeEnvReceipt?.inputKey ?? writeEnvReceipt?.inputDigest ?? null,
        currentCarrierKey   = consented?.keys?.[EFFECT_IDS.writeEnv] ?? null,
        recordBound         = activeEvaluation?.binding === 'bound' &&
            Number.isInteger(activeEvaluation?.recipeVersion) &&
            describeBinding(current, {recipeVersion: activeEvaluation.recipeVersion, target}) === 'bound',
        writeEnvAcceptedForCurrentCarrier = Boolean(
            recordBound &&
            writeEnvStep?.status === STEP_STATUSES.ok &&
            writeEnvReceipt?.outcome === RECEIPT_OUTCOMES.accepted &&
            typeof currentCarrierKey === 'string' &&
            currentCarrierKey.length > 0 &&
            writeEnvRecordedKey === currentCarrierKey
        ),
        publicationAdmitted               = Boolean(
            publication && (
                !selected ||
                (selected.has(EFFECT_IDS.composeUp) && (selected.has(EFFECT_IDS.writeEnv) || writeEnvAcceptedForCurrentCarrier))
            )
        );

    let envMutated = false, publicationProvisioned = false, absentCarrierLineageChecked = false;

    const planeIsUp = () => {
        const composeUpStep = stepOf(EFFECT_IDS.composeUp), servedPlaneStep = stepOf('served-plane');
        return composeUpStep?.status === STEP_STATUSES.ok || composeUpStep?.observed?.present === true || composeUpStep?.observed?.running === true ||
            servedPlaneStep?.status === STEP_STATUSES.ok || servedPlaneStep?.observed?.present === true || servedPlaneStep?.observed?.reachable === true;
    };
    // only a plane this setup creates may imply the empty founding seed: nothing running yet, no carrier but the one
    // this record wrote (a renderer may run write-env and compose-up as separate calls), and no primary store. A stopped
    // plane keeps its volume and answers no lineage, so only the volume's measured absence proves a first install. A
    // request that cannot provision measures nothing.
    const primaryStore = publicationAdmitted && consented?.publicationState === 'absent' && !planeIsUp()
        ? await observePrimaryStoreVolume({composeProject: layout.composeProject, execFileFn: host.run})
        : null;
    const freshPlane = primaryStore?.state === PRIMARY_VOLUME_STATE.ABSENT && (writeEnvAcceptedForCurrentCarrier ||
        await host.fsModule.readFile(layout.envFile, 'utf8').then(() => false, error => error?.code === 'ENOENT'));

    const verifyAbsentCarrierBeforeWrite = async () => {
        if (absentCarrierLineageChecked || !publication || consented?.publicationState !== 'absent') {
            return true;
        }
        absentCarrierLineageChecked = true;
        const
            planeAlreadyUp = planeIsUp(),
            expectedTarget = target?.planeId && target?.dataRoot
                ? {dataRoot: target.dataRoot, planeId: target.planeId}
                : null;

        const preWriteLineage = typeof publication.readLineage === 'function' && expectedTarget
            ? await observePlaneLineage(publication.readLineage, expectedTarget)
            : null;

        if (preWriteLineage && preWriteLineage.kind !== 'unprovisioned' && preWriteLineage.kind !== 'unavailable') {
            const reason = `existing plane publication state (${preWriteLineage.kind}: ${preWriteLineage.code ?? 'bound'}) refused before replacing absent carrier or recomposing`;
            report(reason);
            current = await persistClass9Failure({
                record: current,
                recordPath,
                host,
                state : preWriteLineage.kind,
                code  : preWriteLineage.code ?? 'bound',
                reason
            });
            return false;
        }

        if (planeAlreadyUp && preWriteLineage?.kind !== 'unprovisioned') {
            const reason = `existing running plane publication lineage could not be proved unprovisioned (${preWriteLineage?.code ?? 'plane-lineage-unavailable'}) with absent carrier; refusing before write-env or compose-up`;
            report(reason);
            current = await persistClass9Failure({
                record: current,
                recordPath,
                host,
                state : preWriteLineage?.kind ?? 'unavailable',
                code  : preWriteLineage?.code ?? 'plane-lineage-unavailable',
                reason
            });
            return false;
        }

        // when class 9 runs in this call, nothing answers for a stopped plane: without proof of a first install,
        // only the reviewed founding may write
        if (publicationAdmitted && !planeAlreadyUp && !freshPlane && (publication.founding ?? null) === null) {
            const reason = `no running plane answers for its lineage and this run cannot prove a first install (primary store ${primaryStore?.state ?? 'unobserved'}: ${primaryStore?.reason ?? 'not observed'}); refusing before write-env or compose-up until the reviewed founding input is given (founding-input-required)`;
            report(reason);
            current = await persistClass9Failure({record: current, recordPath, host, state: 'refused', code: 'founding-input-required', reason});
            return false;
        }

        return true;
    };

    // a renderer that brings no snapshot reader gets one through the run's consented plane credential, as `verify` does
    const readSnapshot = publication?.readSnapshot ?? (typeof createPlaneClient === 'function' && patPath ? async () => {
        const plane = createPlaneClient({endpoint: target.endpoint, credential: (await host.fsModule.readFile(patPath, 'utf8')).trim()});
        try {
            return await plane.publicationSnapshot();
        } finally {
            await plane.close?.();
        }
    } : null);

    const runPublicationProvisioning = async () => {
        if (!publicationAdmitted || publicationProvisioned) return {ok: true};
        publicationProvisioned = true;
        const pubResult = await provisionPublicationInSetup({
            ...publication,
            freshPlane,
            readSnapshot,
            host,
            layout,
            record   : current,
            recordPath,
            supported: desktopWakeStep?.capability?.supported !== false,
            target
        });
        if (pubResult.record) {
            current = pubResult.record;
        }
        if (pubResult.state !== 'bound') {
            const reason = `family publication trust provisioning stopped (${pubResult.state}: ${pubResult.code})`;
            report(reason);
            if (!pubResult.recordUnproved) {
                current = await persistClass9Failure({
                    record: current,
                    recordPath,
                    host,
                    target,
                    state : pubResult.state,
                    code  : pubResult.code,
                    reason
                });
            }
            return {ok: false};
        }
        current = await clearClass9Failure({record: current, recordPath, host});
        mutated = true;
        return {ok: true};
    };

    for (const effectId of EFFECT_ORDER) {
        const stepDef = RECIPE_STEPS.find(row => row.effectId === effectId);

        if (mutated && typeof evaluate === 'function' && stepDef?.gates?.length > 0) {
            activeEvaluation = await evaluate(current);
            mutated          = false;
        }

        const step = stepOf(effectId), stepStatus = step?.status;

        if (stepStatus === STEP_STATUSES.ok && !(effectId === EFFECT_IDS.verify && newAttempt) && !(effectId === EFFECT_IDS.composeUp && envMutated)) {
            if (effectId === EFFECT_IDS.composeUp && publicationAdmitted) {
                const pub = await runPublicationProvisioning();
                if (!pub.ok) break;
            }
            continue;
        }

        if (selected && !selected.has(effectId)) {
            // consent to one effect is never consent to run another: the first selected effect behind this one says what it waits for
            const waiting = EFFECT_ORDER.slice(EFFECT_ORDER.indexOf(effectId) + 1).find(due);

            if (waiting) {
                report(waitReport(waiting, {id: effectId, status: stepStatus ?? STEP_STATUSES.unknown, reason: step?.reason ?? 'not evaluated'}));
            }

            break;
        }

        if (effectId === EFFECT_IDS.verify) {
            current = await runVerify({record: current, recordPath, host, target, evaluation: activeEvaluation, report, patPath, newAttempt, createPlaneClient});
            break;
        }

        const canRecoverOwnedWake = effectId === EFFECT_IDS.startWakeReceiver &&
            stepStatus === STEP_STATUSES.reconcileRequired &&
            stepOf('served-plane')?.status === STEP_STATUSES.ok &&
            (step?.observed?.owned === true || step?.observed?.cleanAbsent === true) &&
            !step?.observed?.problem;

        if (stepStatus === STEP_STATUSES.reconcileRequired && !canRecoverOwnedWake) {
            const reason = unsettledReason({
                effectId,
                observed      : step.observed,
                expectedDigest: findReceipt(current, effectId)?.expectedDigest,
                planeMatches  : stepOf('served-plane')?.status === STEP_STATUSES.ok
            });

            report(`'${effectId}' was interrupted and is not settled, so nothing runs past it: ${reason ?? 'a re-check settles it'}`);
            break;
        }

        if (effectId === EFFECT_IDS.startWakeReceiver) {
            const staleGate = (stepDef?.gates ?? []).map(id => stepOf(id)).find(gate => gate?.status !== STEP_STATUSES.ok);

            if (staleGate) {
                report(waitReport(effectId, staleGate));
                break;
            }
        }

        // the forge declaration and wake LaunchAgent template are read lazily, only when their step runs
        const input = effectId === EFFECT_IDS.registerForge
            ? await registerForgeInput(layout, host, report)
            : effectId === EFFECT_IDS.startWakeReceiver
                ? await startWakeReceiverInput(layout, target, host, report)
                : inputs[effectId];

        if (!input) {
            break;
        }

        if ((effectId === EFFECT_IDS.writeEnv || effectId === EFFECT_IDS.composeUp) && !(await verifyAbsentCarrierBeforeWrite())) {
            break;
        }

        const reapplyAccepted = [
            EFFECT_IDS.writeSecrets,
            EFFECT_IDS.writeEnv,
            EFFECT_IDS.composeUp,
            EFFECT_IDS.startWakeReceiver
        ].includes(effectId);

        const result = await applyEffect({
            effectId,
            input,
            record                : current,
            recordPath,
            host,
            reapplyAccepted,
            allowReconcileRecovery: canRecoverOwnedWake
        });

        current = result.record;

        if (result.receipt.outcome !== RECEIPT_OUTCOMES.accepted) {
            break;
        }

        if (effectId === EFFECT_IDS.writeEnv && result.applied) {
            envMutated = true;
        }

        mutated = true;

        if (effectId === EFFECT_IDS.composeUp && publicationAdmitted) {
            const pub = await runPublicationProvisioning();
            if (!pub.ok) break;
        }
    }

    return current;
}

/**
 * @summary Runs resumable two-phase class-9 publication trust provisioning through the existing trusted
 * `write-env` and `compose-up` host-effect owners, preserving `record.class9` generation evidence across
 * same-effect receipt replacements and never clearing an already-bound trust set. FOUNDING travels with
 * BOOT from the first write, so a resumed run keeps the input it started with; the run completes only when
 * Memory Core's snapshot shows that input installed.
 *
 * The founding input is, in order: the operator's reviewed `founding`, the one the carrier already holds,
 * and the empty seed for a `freshPlane`. A plane with none of them refuses `founding-input-required` before
 * any write, since the empty seed on a plane with history would be a one-way mistake; an input whose seed
 * differs from the one Memory Core installed refuses `founding-source-conflict`, as that install is immutable.
 * @param {Object} options
 * @param {String} options.setupRoot Canonical host setup records directory.
 * @param {Object} options.record Current run setup record.
 * @param {String} options.recordPath Absolute path of `record`.
 * @param {Object} options.host Host effect adapter (`{fsModule, now, run}`).
 * @param {Object} options.layout Host layout (`{envFile, secretsDir, composeDir, composeFiles, composeProject, ...}`).
 * @param {Object} options.target `{planeId, dataRoot, endpoint?}`.
 * @param {Function} options.readLineage Async observer returning live MC `get_identity_publication_lineage`.
 * @param {Function} options.readSnapshot Async observer returning live MC `get_identity_publication_snapshot`.
 * @param {Object|String|null} [options.founding=null] The operator's reviewed `{seed, sourceRevision}`.
 * @param {Boolean} [options.freshPlane=false] Whether this run proved a first install: no carrier but its own, no
 * running plane, and no primary store volume ({@link observePrimaryStoreVolume}).
 * @param {Boolean} [options.handManaged=false] The operator composes this plane by hand: only the publication
 * keys of its carrier change, and the plane recomposes through its own compose context (`layout`).
 * @param {Boolean} [options.supported=true] Whether the host supports the desktop wake receiver.
 * @param {String} [options.issuer] Optional stable issuer override.
 * @param {Function} [options.generateKeyPair] Optional Ed25519 key generator seam.
 * @param {Function} [options.mintAttemptId] Optional attempt-ID generator seam.
 * @param {Function} [options.mintKid] Optional kid generator seam.
 * @param {Number} [options.uid] Optional numeric owner UID override.
 * @returns {Promise<Readonly<Object>>} Result from {@link provisionFamilyPublicationTrust}, with the founding
 * observation; a bound lineage whose founding is not installed carries the founding refusal instead.
 */
/** @summary Collects exact singleton `(identityId, subject)` pairs from a validated founding seed. */
function singletonFoundingPairs(entries) {
    const bySubject = new Map();
    for (const entry of entries) {
        const key = JSON.stringify([entry.subject.authProvider, entry.subject.providerBaseUrl, entry.subject.providerUserId]);
        if (!bySubject.has(key)) bySubject.set(key, []);
        bySubject.get(key).push(entry);
    }
    return [...bySubject.values()]
        .filter(group => group.length === 1)
        .map(([entry]) => ({identityId: entry.identityKey, subject: entry.subject}));
}

/** @summary Whether two exact subject tuples match verbatim without normalization. */
function sameExactSubject(a, b) {
    return Boolean(a && b) &&
        a.authProvider === b.authProvider &&
        a.providerBaseUrl === b.providerBaseUrl &&
        a.providerUserId === b.providerUserId;
}

/** @summary Lists expected singleton founding pairs missing from a binding map (`identityId -> subject`). */
function missingExpectedBindings(expectedPairs, bindingByIdentity) {
    return expectedPairs
        .filter(({identityId, subject}) => !sameExactSubject(bindingByIdentity.get(identityId), subject))
        .map(({identityId}) => identityId);
}

/** @summary Builds a bounded secret-free summary of a Class-9 subject-binding inventory/seed outcome. */
function summarizeSubjectBindingOutcome({mode, applied, foundingRevision = null, bound = [], matching = [], held = [], refused = [], unresolved = [], verifiedBindings = 0, missingBindings = []}) {
    return Object.freeze({
        mode,
        applied,
        foundingRevision,
        counts: Object.freeze({
            bound     : bound.length,
            matching  : matching.length,
            held      : held.length,
            refused   : refused.length,
            unresolved: unresolved.length,
            verifiedBindings
        }),
        ...(held.length ? {held: held.map(item => item.identityId ?? item.row ?? item)} : {}),
        ...(refused.length ? {refused: refused.map(item => ({identityId: item.identityId ?? item.row ?? null, code: item.code ?? null}))} : {}),
        ...(unresolved.length ? {unresolved: unresolved.map(item => ({identityIds: item.identityIds ?? (item.row ? [item.row] : []), reason: item.reason ?? item.state ?? null}))} : {}),
        ...(missingBindings.length ? {missingBindings} : {})
    });
}

/**
 * @summary Extracts the writer's authoritative dry-run founding dispositions (`foundingPlan`) from a
 * read-only `subjectBindings.mjs inventory` answer so existing-binding conflicts (`refused`) and endpoint
 * moves (`held`) are never masked behind cutover `identities[].state === 'bound'`.
 */
function partitionFoundingInventory(inventory, expectedPairs) {
    const plan = inventory?.foundingPlan;
    if (plan && typeof plan === 'object' && !Array.isArray(plan)) {
        return {
            bound     : Array.isArray(plan.matching) ? plan.matching : [],
            seedable  : Array.isArray(plan.bound) ? plan.bound : [],
            held      : Array.isArray(plan.held) ? plan.held : [],
            refused   : Array.isArray(plan.refused) ? plan.refused : [],
            unresolved: Array.isArray(plan.unresolved) ? plan.unresolved : []
        };
    }

    return {
        bound     : [],
        seedable  : [],
        held      : [],
        refused   : [],
        unresolved: expectedPairs.map(({identityId}) => ({identityIds: [identityId], reason: 'founding-plan-missing'}))
    };
}

/**
 * @summary Proves expected exact singleton founding binding coverage against fresh post-step reads:
 * - On an already-baselined plane (`freshSnapshot.state === 'available'`), verifies every expected pair
 *   is present verbatim in `freshSnapshot.subjectBindings`.
 * - Only on an explicit, qualified pre-baseline response (`freshSnapshot.state === 'unavailable'` and
 *   `freshSnapshot.code === 'membership-unknown'`), verifies via a fresh read-only `inventory` inside
 *   `mc-server` that every expected pair is `bound` with exact subject match.
 * - Any missing, rejected, or non-`membership-unknown` snapshot read fails closed as `unavailable`.
 */
async function verifyExpectedSubjectBindings({expectedPairs, readSnapshot, readInventory}) {
    if (typeof readSnapshot !== 'function') {
        return {ok: false, state: 'unavailable', code: 'publication-snapshot-unavailable', missingBindings: []};
    }

    let freshSnapshot;
    try {
        freshSnapshot = await readSnapshot();
    } catch (error) {
        return {
            ok             : false,
            state          : 'unavailable',
            code           : typeof error?.code === 'string' && error.code ? error.code : 'publication-snapshot-unavailable',
            missingBindings: []
        };
    }

    if (freshSnapshot?.state === 'available') {
        if (!Array.isArray(freshSnapshot.subjectBindings)) {
            return {ok: false, state: 'refused', code: 'subject-binding-verification-incomplete', missingBindings: expectedPairs.map(({identityId}) => identityId)};
        }
        const byId    = new Map(freshSnapshot.subjectBindings.map(row => [row.identityId, row.subject]));
        const missing = missingExpectedBindings(expectedPairs, byId);
        return missing.length === 0
            ? {ok: true, verifiedBindings: expectedPairs.length}
            : {ok: false, state: 'refused', code: 'subject-binding-verification-incomplete', missingBindings: missing};
    }

    if (freshSnapshot?.state !== 'unavailable' || freshSnapshot?.code !== 'membership-unknown') {
        return {
            ok             : false,
            state          : 'unavailable',
            code           : typeof freshSnapshot?.code === 'string' && freshSnapshot.code ? freshSnapshot.code : 'publication-snapshot-unavailable',
            missingBindings: []
        };
    }

    let freshInventory;
    try {
        freshInventory = await readInventory();
    } catch (error) {
        return {ok: false, state: 'unavailable', code: typeof error?.code === 'string' && error.code ? error.code : 'subject-binding-inventory-unavailable', missingBindings: []};
    }
    if (freshInventory?.ok !== true || freshInventory.founding?.state !== 'qualified') {
        return {ok: false, state: 'refused', code: 'subject-binding-verification-incomplete', missingBindings: expectedPairs.map(({identityId}) => identityId)};
    }
    const byId = new Map(
        (Array.isArray(freshInventory.identities) ? freshInventory.identities : [])
            .filter(item => item.state === 'bound' && item.binding)
            .map(item => [item.id, item.binding])
    );
    const missing = missingExpectedBindings(expectedPairs, byId);
    return missing.length === 0
        ? {ok: true, verifiedBindings: expectedPairs.length}
        : {ok: false, state: 'refused', code: 'subject-binding-verification-incomplete', missingBindings: missing};
}

/**
 * @summary Reconciles protected `SubjectBinding` rows for a non-empty installed founding seed:
 * 1. Runs the read-only `inventory` prerequisite via Memory Core's in-container provider (`--configured-graph`).
 * 2. Performs zero writes on an already-bound resume (`matching` only) or when blocked/refused ahead of seed.
 * 3. Runs `seed --configured-graph --apply` only when free singleton founding pairs are seedable, carrying distinct
 *    `refused` / `partial` / `blocked` / `unavailable` outcomes rather than treating `ok: true` with `held`/`unresolved`
 *    as complete.
 * 4. Proves expected exact singleton binding coverage on a fresh qualified read before reporting `bound`.
 */
async function reconcileFoundingSubjectBindings({context, foundingInput, host, observed, readSnapshot, result, seedSubjectBindings, target}) {
    const entries = foundingInput?.seed?.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
        return Object.freeze({...result, founding: observed});
    }

    const
        expectedPairs = singletonFoundingPairs(entries),
        invoke        = (command, extra = []) => {
            const args = [command, '--configured-graph', '--plane-id', target.planeId, '--data-root', target.dataRoot, ...extra];
            return typeof seedSubjectBindings === 'function'
                ? seedSubjectBindings({args, command, context, host, target})
                : runSubjectBindings(context, args, host);
        };

    let inventory;
    try {
        inventory = await invoke('inventory');
    } catch (error) {
        return Object.freeze({
            ...result,
            code    : typeof error?.code === 'string' && error.code ? error.code : 'subject-binding-inventory-unavailable',
            founding: observed,
            state   : 'unavailable'
        });
    }

    if (inventory?.ok !== true || inventory.founding?.state !== 'qualified') {
        return Object.freeze({
            ...result,
            code           : 'subject-binding-founding-unqualified',
            founding       : observed,
            state          : 'refused',
            subjectBindings: summarizeSubjectBindingOutcome({mode: 'inventory', applied: false, unresolved: [{identityIds: [], reason: inventory?.founding?.code ?? 'founding-unavailable'}]})
        });
    }

    const
        foundingRevision = inventory.founding.foundingRevision ?? null,
        pre              = partitionFoundingInventory(inventory, expectedPairs);

    if (pre.refused.length > 0) {
        return Object.freeze({
            ...result,
            code           : 'subject-binding-seed-refused',
            founding       : observed,
            state          : 'refused',
            subjectBindings: summarizeSubjectBindingOutcome({mode: 'inventory', applied: false, foundingRevision, matching: pre.bound, held: pre.held, refused: pre.refused, unresolved: pre.unresolved})
        });
    }

    if (pre.seedable.length === 0) {
        if (pre.held.length > 0 || pre.unresolved.length > 0) {
            return Object.freeze({
                ...result,
                code           : 'subject-binding-seed-blocked',
                founding       : observed,
                state          : 'blocked',
                subjectBindings: summarizeSubjectBindingOutcome({mode: 'inventory', applied: false, foundingRevision, matching: pre.bound, held: pre.held, unresolved: pre.unresolved})
            });
        }

        const verified = await verifyExpectedSubjectBindings({
            expectedPairs,
            readSnapshot,
            readInventory: () => invoke('inventory')
        });
        if (!verified.ok) {
            return Object.freeze({
                ...result,
                code           : verified.code,
                founding       : observed,
                state          : verified.state,
                subjectBindings: summarizeSubjectBindingOutcome({mode: 'verified-no-write', applied: false, foundingRevision, matching: pre.bound, missingBindings: verified.missingBindings})
            });
        }

        return Object.freeze({
            ...result,
            founding       : observed,
            subjectBindings: summarizeSubjectBindingOutcome({mode: 'verified-no-write', applied: false, foundingRevision, matching: pre.bound, verifiedBindings: verified.verifiedBindings})
        });
    }

    let seedOutcome;
    try {
        seedOutcome = await invoke('seed', ['--apply']);
    } catch (error) {
        return Object.freeze({
            ...result,
            code    : typeof error?.code === 'string' && error.code ? error.code : 'subject-binding-seed-unavailable',
            founding: observed,
            state   : 'unavailable'
        });
    }

    const
        bound      = Array.isArray(seedOutcome?.bound) ? seedOutcome.bound : [],
        matching   = Array.isArray(seedOutcome?.matching) ? seedOutcome.matching : [],
        held       = Array.isArray(seedOutcome?.held) ? seedOutcome.held : [],
        refused    = Array.isArray(seedOutcome?.refused) ? seedOutcome.refused : [],
        unresolved = Array.isArray(seedOutcome?.unresolved) ? seedOutcome.unresolved : [],
        rev        = seedOutcome?.foundingRevision ?? foundingRevision;

    if (seedOutcome?.ok !== true || refused.length > 0) {
        return Object.freeze({
            ...result,
            code           : 'subject-binding-seed-refused',
            founding       : observed,
            state          : 'refused',
            subjectBindings: summarizeSubjectBindingOutcome({mode: 'seed', applied: Boolean(seedOutcome?.applied), foundingRevision: rev, bound, matching, held, refused, unresolved})
        });
    }

    if (held.length > 0 || unresolved.length > 0) {
        return Object.freeze({
            ...result,
            code           : 'subject-binding-seed-incomplete',
            founding       : observed,
            state          : 'partial',
            subjectBindings: summarizeSubjectBindingOutcome({mode: 'seed', applied: Boolean(seedOutcome?.applied), foundingRevision: rev, bound, matching, held, refused, unresolved})
        });
    }

    const verified = await verifyExpectedSubjectBindings({
        expectedPairs,
        readSnapshot,
        readInventory: () => invoke('inventory')
    });
    if (!verified.ok) {
        return Object.freeze({
            ...result,
            code           : verified.code,
            founding       : observed,
            state          : verified.state,
            subjectBindings: summarizeSubjectBindingOutcome({mode: 'seed', applied: Boolean(seedOutcome?.applied), foundingRevision: rev, bound, matching, missingBindings: verified.missingBindings})
        });
    }

    return Object.freeze({
        ...result,
        founding       : observed,
        subjectBindings: summarizeSubjectBindingOutcome({mode: 'seed', applied: Boolean(seedOutcome?.applied), foundingRevision: rev, bound, matching, verifiedBindings: verified.verifiedBindings})
    });
}

export async function provisionPublicationInSetup({
    setupRoot, record, recordPath, host, layout, target, readLineage, readSnapshot, founding = null, freshPlane = false, handManaged = false,
    journalDirectory = null, seedSubjectBindings = null, supported = true, issuer, generateKeyPair, mintAttemptId, mintKid, uid
} = {}) {
    const
        refused      = code => Object.freeze({code, record, state: 'refused'}),
        preserved    = inspectPreservedPublicationEnv({envFile: layout.envFile, record, secretsDir: layout.secretsDir, target}),
        carried      = preserved.env?.NEO_IDENTITY_PUBLICATION_FOUNDING ?? null,
        foundingText = founding === null ? carried ?? (freshPlane ? EMPTY_FOUNDING_TEXT : null) : foundingCarrierText(founding);

    // a carrier the protocol refuses keeps its own refusal: the protocol stops on it before any write
    if (founding !== null && !foundingText) return refused('founding-input-invalid');
    if (preserved.state !== 'refused' && !foundingText) return refused('founding-input-required');

    // the installed founding is immutable: an input other than it (seed, or source once a baseline shows it) or
    // than a bound carrier's line refuses here, before a write could restart the plane on it
    if (foundingText) {
        const
            input    = JSON.parse(foundingText),
            snapshot = typeof readSnapshot === 'function' ? await readSnapshot().catch(() => null) : null,
            digest   = snapshot?.publicationObservation?.founding?.digest,
            revision = snapshot?.snapshot?.foundingProvenance?.sourceRevision;

        if ((digest && digest !== input.seed.digest) || (revision && revision !== input.sourceRevision) ||
            (preserved.state === 'bound' && carried && carried !== foundingText)) {
            return refused('founding-source-conflict');
        }
        // a bound carrier without its line retains no proof: the plane must show its founding, or that it holds none
        if (preserved.state === 'bound' && !carried && !digest && !UNFOUNDED_SNAPSHOT_CODES.includes(snapshot?.code)) {
            return Object.freeze({code: snapshot?.code ?? 'publication-snapshot-unavailable', record, state: snapshot ? 'refused' : 'unavailable'});
        }
    }

    const context           = composeContextOf(layout);
    const runJournalCommand = async (command, {issuer: resolvedIssuer, target: resolvedTarget}) => {
        const answer = await runFleetPublicationJournal(context, [
            command,
            '--plane-id', resolvedTarget.planeId,
            '--data-root', resolvedTarget.dataRoot,
            '--issuer', resolvedIssuer
        ], host);
        if (answer?.ok !== true) {
            const fallback = command === 'init' ? 'journal-initialization-failed' : 'journal-custody-unproved';
            throw Object.assign(new Error(`Fleet publication journal ${command} refused`), {
                code: typeof answer?.code === 'string' && answer.code ? answer.code : fallback
            });
        }
        return answer;
    };
    const journalCustody = journalDirectory
        ? {journalDirectory}
        : {
            initializeJournalCustody: args => runJournalCommand('init', args),
            verifyJournalCustody    : args => runJournalCommand('verify', args)
        };
    const fail           = (msg, code, updatedRecord = null) => Object.assign(new Error(msg), {code, ...(updatedRecord ? {record: updatedRecord} : {})});
    const applyPhaseBoot = async ({bootJson, phase, record: phaseRecord, signerContainerFile, signerHostFile}) => {
        if (!foundingText) throw fail('a bind needs the founding input', 'founding-input-required');
        const publicationEnv = {
            ...(phase === 'bind' ? {NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: signerContainerFile, NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE: signerHostFile} : {}),
            NEO_IDENTITY_PUBLICATION_BOOT    : bootJson,
            NEO_IDENTITY_PUBLICATION_FOUNDING: foundingText
        };
        let composition, envRecord = phaseRecord;
        if (handManaged) {
            // the operator's own carrier keeps every line but the publication keys
            try {
                const text = patchEnvFile(await host.fsModule.readFile(layout.envFile, 'utf8'), publicationEnv);
                composition = {...composeContextOf(layout), envDigest: await writeOwnerOnly(layout.envFile, text, host)};
            } catch (error) {
                throw fail(`hand-managed carrier not written: ${error?.message ?? error}`, 'publication-env-write-failed');
            }
        } else {
            const rendered = consentedInputs({layout, publicationEnv, record: phaseRecord, supported, target});
            if (!rendered || rendered.carrierProblem) throw fail(rendered?.carrierProblem ?? 'consented inputs unavailable', 'publication-env-invalid');

            const envRes = await applyEffect({effectId: EFFECT_IDS.writeEnv, host, input: rendered.carrier, reapplyAccepted: true, record: phaseRecord, recordPath});
            if (envRes.receipt.outcome !== RECEIPT_OUTCOMES.accepted) throw fail(`write-env failed (${envRes.receipt.outcome})`, 'publication-env-write-failed', envRes.record);
            composition = rendered.composition;
            envRecord   = envRes.record;
        }

        const composeRes = await applyEffect({effectId: EFFECT_IDS.composeUp, host, input: composition, reapplyAccepted: true, record: envRecord, recordPath});
        if (composeRes.receipt.outcome !== RECEIPT_OUTCOMES.accepted) throw fail(`compose-up failed (${composeRes.receipt.outcome})`, 'publication-compose-failed', composeRes.record);
        return {record: composeRes.record};
    };

    const result = await provisionFamilyPublicationTrust({
        applyVerifierBoot: applyPhaseBoot,
        host,
        ...journalCustody,
        needsBootSync: async bootJson => {
            const lines = new Set((await host.fsModule.readFile(layout.envFile, 'utf8').catch(() => '')).split('\n'));
            return !lines.has(`NEO_IDENTITY_PUBLICATION_BOOT=${bootJson}`) || !lines.has(`NEO_IDENTITY_PUBLICATION_FOUNDING=${foundingText}`);
        },
        readLineage,
        record,
        recordPath,
        secretsDir   : layout.secretsDir,
        setupRoot,
        target,
        ...(generateKeyPair ? {generateKeyPair} : {}), ...(issuer ? {issuer} : {}),
        ...(mintAttemptId ? {mintAttemptId} : {}), ...(mintKid ? {mintKid} : {}), ...(uid !== undefined ? {uid} : {})
    });
    if (result.state !== 'bound') return result;

    const observed = classifyFoundingObservation(typeof readSnapshot === 'function' ? await readSnapshot().catch(() => null) : null, foundingText);
    if (observed.kind !== 'installed') {
        return Object.freeze({...result, code: observed.code, founding: observed, state: observed.kind});
    }

    return reconcileFoundingSubjectBindings({
        context,
        foundingInput: foundingText ? JSON.parse(foundingText) : null,
        host,
        observed,
        readSnapshot,
        result,
        seedSubjectBindings,
        target
    });
}

/**
 * @summary The `register-forge` input: the plane's compose context and the forge it declares, read through the
 * plane's own `status` so the endpoint is the one its admissions present. The declaration is part of the input,
 * so a plane that comes to declare another forge is a new application, never a replay. A plane that cannot answer
 * is reported, and nothing is applied.
 * @param {Object}   layout
 * @param {Object}   host
 * @param {Function} report
 * @returns {Promise<Object|null>}
 */
async function registerForgeInput(layout, host, report) {
    const context = composeContextOf(layout);

    try {
        const {declared, declaredReason} = await readForgeStatus(context, host);

        return {...context, declared, declaredReason};
    } catch (error) {
        report(`'register-forge' could not read which connection the plane declares: ${error.message}`);

        return null;
    }
}

/**
 * @summary Builds the `start-wake-receiver` input lazily from the host layout and bound target, reading the
 * LaunchAgent template only when the service effect actually executes.
 * @param {Object}   layout
 * @param {Object}   target
 * @param {Object}   host
 * @param {Function} report
 * @returns {Promise<Object|null>}
 */
async function startWakeReceiverInput(layout, target, host, report) {
    const paths = resolveWakeSetupPaths(layout);

    if (!paths.templatePath || !paths.plistPath || !paths.manifestPath || !paths.wakeStateDir || !paths.runtimeRoot || !paths.executable) {
        report("'start-wake-receiver' is missing required LaunchAgent layout or runtime coordinates");

        return null;
    }

    try {
        const templateXml = await host.fsModule.readFile(paths.templatePath, 'utf8');

        return {
            stateRoot        : paths.stateRoot,
            homeDir          : paths.homeDir,
            envFile          : paths.envFile,
            plistPath        : paths.plistPath,
            manifestPath     : paths.manifestPath,
            custodyPath      : paths.custodyPath,
            stateDir         : paths.wakeStateDir,
            host             : paths.host,
            port             : paths.port,
            executable       : paths.executable,
            runtimeRoot      : paths.runtimeRoot,
            runtimeGeneration: paths.runtimeGeneration,
            extraEnv         : paths.extraEnv,
            templateXml,
            target
        };
    } catch (error) {
        report(`'start-wake-receiver' could not read LaunchAgent template '${paths.templatePath}': ${error.message}`);

        return null;
    }
}

/**
 * @summary The one sentence for an effect that cannot run yet: the step it waits for, with that step's own
 * status and reason. The report twin of the evaluated row's `waitsFor` (bootstrap-record decision §2.10).
 * @param {String} effectId
 * @param {{id: String, status: String, reason: String}} blocker The step in its way, as evaluated.
 * @returns {String}
 */
function waitReport(effectId, blocker) {
    return `'${effectId}' waits for '${blocker.id}': it is ${blocker.status} (${blocker.reason})`;
}

/**
 * @summary Why an interrupted effect's fresh observation does not match the target, or `null` when it does.
 * A host-file effect is matched by the file itself — present, no problem, and the content its pending
 * receipt expected where it recorded one: it exists to bring the plane up, so no plane can vouch for it.
 * The plane's own effect is matched by the served plane.
 * @param {Object}      options
 * @param {String}      options.effectId
 * @param {Object|null} options.observed The step's observation (`{present, digest, problem}`).
 * @param {String}      [options.expectedDigest] From the effect's receipt.
 * @param {Boolean}     options.planeMatches Whether the served plane is the target's.
 * @returns {String|null}
 */
function unsettledReason({effectId, observed, expectedDigest, planeMatches}) {
    const shown = observed?.present === true && !observed.problem;

    if (effectId === EFFECT_IDS.startWakeReceiver) {
        if (!planeMatches) {
            return 'the served plane does not match the target yet, or the result is not observable';
        }

        if (!shown || observed?.running !== true) {
            return observed?.problem ?? observed?.reason ?? 'the wake receiver service is not running';
        }

        return expectedDigest && observed.digest && observed.digest !== expectedDigest
            ? 'the wake receiver plist on the host does not match the expected declaration'
            : null;
    }

    if (observed?.inputMismatch === true || observed?.upgradePending === true) {
        return observed.reason ?? 'the host state still reflects an earlier input; the effect has not been applied';
    }

    if (!HOST_FILE_EFFECTS.includes(effectId)) {
        if (!planeMatches || !shown) {
            return 'the served plane does not match the target yet, or the result is not observable';
        }

        return expectedDigest && observed.digest !== expectedDigest
            ? 'the observed state does not match the expected digest of the interrupted effect'
            : null;
    }

    if (!shown) {
        // the observation's own words: which file is missing, or what is wrong with the one that is there
        return observed?.problem ?? observed?.reason ?? 'the result is not observable on the host';
    }

    return expectedDigest && observed.digest !== expectedDigest ? 'the file on the host is not the content this run was writing' : null;
}

/**
 * @summary The `verify` leg of {@link performEffects}: the gates, the plane client over the consented
 * credential, the effect, the client's teardown — and a `report` for every reason it did not run to `ok`.
 * @param {Object} options See {@link performEffects}; `patPath` is the consented plane credential file.
 * @returns {Promise<Object>} The record after the leg.
 * @private
 */
async function runVerify({record, recordPath, host, target, evaluation, report, patPath, newAttempt, createPlaneClient}) {
    const composition = compositionKey(record);

    if (newAttempt && verifyExits({receipt: findReceipt(record, EFFECT_IDS.verify), section: record.verification, composition}).exits.length === 0) {
        report('\'verify\' is accepted: no new attempt is made, the witness is complete; a new run witnesses a plane again');

        return record;
    }

    const stale = VERIFY_GATES.map(id => evaluation.steps.find(step => step.id === id)).find(step => step?.status !== STEP_STATUSES.ok);

    if (stale) {
        report(`${waitReport(EFFECT_IDS.verify, stale)}; the witness is written only through the validated target plane`);

        return record;
    }

    if (typeof createPlaneClient !== 'function') {
        report('\'verify\' was not run: this renderer supplies no plane client');

        return record;
    }

    const plane = createPlaneClient({endpoint: target.endpoint, credential: (await host.fsModule.readFile(patPath, 'utf8')).trim()});

    try {
        const result = await performVerify({record, recordPath, host, target, plane, newAttempt, composition});

        if (result.receipt && result.receipt.outcome !== RECEIPT_OUTCOMES.accepted) {
            report(`'verify' is ${result.receipt.outcome}: ${result.receipt.reason}`);
        }

        return result.record;
    } finally {
        await plane.close?.();
    }
}

/**
 * @summary Settles every interrupted effect — `pending` on disk, or already `reconcile-required` — from
 * the fresh matching observation the bootstrap-record decision asks for (§2.6): a host-file effect by the
 * file itself, the plane's own effect while the served plane is the target's ({@link unsettledReason}).
 * One that does not settle is left `reconcile-required` by the writer, never replayed.
 * @param {Object} options
 * @param {Object} options.record The current record, held exclusively by the caller.
 * @param {String} options.recordPath
 * @param {Object} options.host From `createHost`.
 * @param {Object} options.evaluation From `evaluateRecipe`.
 * @returns {Promise<Object>} The record after the settle pass.
 */
export async function settlePending({record, recordPath, host, evaluation}) {
    const planeMatches = evaluation.steps.find(row => row.id === 'served-plane')?.status === STEP_STATUSES.ok;

    let current = record;

    for (const step of evaluation.steps.filter(row => row.kind === STEP_KINDS.effect && row.status === STEP_STATUSES.reconcileRequired)) {
        const
            observed = step.observed,
            reason   = unsettledReason({effectId: step.effectId, observed, expectedDigest: findReceipt(current, step.effectId)?.expectedDigest, planeMatches});

        current = (await settleReceipt({
            effectId   : step.effectId,
            observation: {status: reason ? 'failed' : 'ok', matchesTarget: !reason, observedAt: step.observedAt, digest: observed?.digest ?? null, reason},
            record     : current,
            recordPath,
            host
        })).record;
    }

    return current;
}

/**
 * @summary Persists a bounded `class9.failure` disposition onto the setup record so terminal evaluation fails closed.
 * @param {Object} options
 * @returns {Promise<Object>}
 * @private
 */
async function persistClass9Failure({record, recordPath, host, target = null, state, code, reason}) {
    const disk = await readSetupRecord(recordPath, {fsModule: host.fsModule}).catch(() => ({record: null, problem: 'unreadable'}));

    if (disk.problem) {
        return record;
    }

    if (disk.record && (disk.record.runId !== record.runId ||
        (target && describeBinding(disk.record, {recipeVersion: record.recipeVersion, target}) !== 'bound'))) {
        return record;
    }

    const base    = disk.record ?? record;
    const updated = withClass9Failure(base, {
        state,
        code    : code ?? null,
        reason,
        failedAt: new Date(host.now()).toISOString()
    });

    try {
        await persistSetupRecord(recordPath, updated, host);
        return updated;
    } catch {
        return base;
    }
}

/**
 * @summary Clears any previously persisted `class9.failure` disposition once publication trust is bound.
 * @param {Object} options
 * @returns {Promise<Object>}
 * @private
 */
async function clearClass9Failure({record, recordPath, host}) {
    if (!record?.class9?.failure) {
        return record;
    }

    const updated = withClass9Failure(record, null);

    await persistSetupRecord(recordPath, updated, host);

    return updated;
}
