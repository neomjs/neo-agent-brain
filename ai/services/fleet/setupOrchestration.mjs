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

import fs                                                                                   from 'node:fs';
import path                                                                                 from 'node:path';
import {composeCredentialEffects, credentialEnvEntries, presetEnvRefusals, secretFileNames} from './credentialStep.mjs';
import {compileIdentityPublicationBoot}                                                     from '../memory-core/helpers/identityPublicationBoot.mjs';
import {
    PUBLICATION_SIGNER_CONTAINER_PATH,
    PUBLICATION_SIGNER_SECRET_NAME,
    buildBoundTrustBootDescriptor,
    classifyPlaneLineage,
    inspectPrivateCustodyFile,
    provisionFamilyPublicationTrust
}                                                                                             from './familyPublicationProvisioning.mjs';
import {RECIPE_STEPS, STEP_KINDS, STEP_STATUSES}                                                from './firstRunRecipe.mjs';
import {EFFECT_IDS, applyEffect, effectInputKey, readForgeStatus, renderEnvFile, settleReceipt} from './hostEffects.mjs';
import {presets}                                                                                from './placementPresets.mjs';
import {createPlaneWitnessClient}                                                               from './planeWitnessClient.mjs';
import {RECEIPT_OUTCOMES, compositionKey, contentDigest, findConsent, findReceipt}              from './setupRunRecord.mjs';
import {performVerify, verifyExits}                                                             from './verifyEffect.mjs';
import {
    resolveWakeSetupPaths,
    selectWakeRecordsStateDir
} from './wakeReceiverSetup.mjs';

export {compositionKey};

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
 * @summary Distinguishes positively proved first provisioning (`absent`) from pair-checked existing trust
 * (`bound`/`reserved`) and unproved existing custody or malformed carrier configuration (`refused`).
 * Shared by {@link consentedInputs}, {@link performEffects}, and host-file observers so ordinary updates
 * preserve bound trust, settle to the exact same input keys, and refuse before overwriting an unproved carrier.
 * @param {Object} options
 * @param {String|null} options.envFile
 * @param {Object|null} options.target `{planeId, dataRoot}`
 * @param {String|null} options.secretsDir
 * @param {Object|null} options.record
 * @returns {{state: 'absent'|'reserved'|'bound'|'refused', env: Object|null, code: String|null, reason: String|null}}
 */
export function inspectPreservedPublicationEnv({envFile, target, secretsDir, record} = {}) {
    let text = null;
    if (typeof envFile === 'string' && envFile.length > 0) {
        try {
            text = fs.readFileSync(envFile, 'utf8');
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                return {
                    code  : 'carrier-unreadable',
                    env   : null,
                    reason: `cannot read existing env carrier to verify publication custody: ${error?.message ?? String(error)}`,
                    state : 'refused'
                };
            }
        }
    }

    if (typeof text === 'string' && text.length > 0) {
        const
            bootMatch      = text.match(/^NEO_IDENTITY_PUBLICATION_BOOT=(.*)$/m),
            hostMatch      = text.match(/^NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=(.*)$/m),
            signerMatch    = text.match(/^NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE=(.*)$/m),
            bootJson       = bootMatch ? bootMatch[1].trim() : '',
            signerHostFile = hostMatch ? hostMatch[1].trim() : '',
            signerFile     = signerMatch ? signerMatch[1].trim() : '',
            hasBoot        = Boolean(bootJson && bootJson !== 'null'),
            hasSignerHost  = Boolean(signerHostFile && signerHostFile !== '/dev/null'),
            hasSignerFile  = Boolean(signerFile);

        if (hasBoot || hasSignerHost || hasSignerFile) {
            if (!target?.planeId || !target?.dataRoot) {
                return {
                    code  : 'target-invalid',
                    env   : null,
                    reason: 'existing publication trust in env carrier cannot be verified without bound target coordinates',
                    state : 'refused'
                };
            }
            if (!hasBoot) {
                return {
                    code  : 'carrier-publication-malformed',
                    env   : null,
                    reason: 'env carrier binds a publication signer path without a valid NEO_IDENTITY_PUBLICATION_BOOT descriptor',
                    state : 'refused'
                };
            }

            let compiled;
            try {
                compiled = compileIdentityPublicationBoot(bootJson, {dataRoot: target.dataRoot, planeId: target.planeId});
            } catch (error) {
                return {
                    code  : 'carrier-publication-malformed',
                    env   : null,
                    reason: `env carrier holds malformed NEO_IDENTITY_PUBLICATION_BOOT: ${error?.message ?? String(error)}`,
                    state : 'refused'
                };
            }

            if (!compiled?.descriptor) {
                return {
                    code  : 'carrier-publication-malformed',
                    env   : null,
                    reason: 'env carrier NEO_IDENTITY_PUBLICATION_BOOT did not compile to a valid descriptor',
                    state : 'refused'
                };
            }

            if (!compiled.descriptor.trust?.length) {
                if (hasSignerHost || hasSignerFile) {
                    return {
                        code  : 'carrier-publication-malformed',
                        env   : null,
                        reason: 'reservation boot carrier unexpectedly binds private signer mount entries',
                        state : 'refused'
                    };
                }
                if (!record?.class9?.current?.generate) {
                    return {
                        code  : null,
                        env   : {NEO_IDENTITY_PUBLICATION_BOOT: bootJson},
                        reason: null,
                        state : 'reserved'
                    };
                }
            } else {
                if (!hasSignerHost || !hasSignerFile) {
                    return {
                        code  : 'custody-binding-missing',
                        env   : null,
                        reason: 'env carrier carries bound publication trust without signer mount paths',
                        state : 'refused'
                    };
                }

                const firstTrust = compiled.descriptor.trust[0];
                const custody    = inspectPrivateCustodyFile({
                    expectedFingerprint: firstTrust.fingerprint,
                    expectedIssuer     : compiled.descriptor.issuer,
                    expectedKid        : firstTrust.kid,
                    expectedTarget     : {dataRoot: target.dataRoot, planeId: target.planeId},
                    filePath           : signerHostFile
                });
                if (custody.state !== 'valid') {
                    return {
                        code  : custody.code,
                        env   : null,
                        reason: `existing bound publication trust in env carrier cannot be proved against private custody (${custody.code})`,
                        state : 'refused'
                    };
                }

                return {
                    code: null,
                    env : {
                        NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE     : signerFile,
                        NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE: custody.filePath,
                        NEO_IDENTITY_PUBLICATION_BOOT                  : bootJson
                    },
                    reason: null,
                    state : 'bound'
                };
            }
        }
    }

    const attempt = record?.class9?.current;
    if (attempt?.generate) {
        if (!target?.planeId || !target?.dataRoot || !secretsDir ||
            attempt.target?.planeId !== target.planeId || attempt.target?.dataRoot !== target.dataRoot) {
            return {
                code  : 'target-mismatch',
                env   : null,
                reason: 'recorded class-9 generation does not match target coordinates',
                state : 'refused'
            };
        }
        const custodyPath = attempt.generate.custodyPath ?? path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
        const custody     = inspectPrivateCustodyFile({
            expectedFingerprint: attempt.generate.fingerprint,
            expectedIssuer     : attempt.issuer,
            expectedKid        : attempt.kid,
            expectedPublicKey  : attempt.generate.publicKey,
            expectedTarget     : {dataRoot: target.dataRoot, planeId: target.planeId},
            filePath           : custodyPath
        });
        if (custody.state !== 'valid') {
            return {
                code  : custody.code,
                env   : null,
                reason: `recorded class-9 generation custody cannot be proved (${custody.code})`,
                state : 'refused'
            };
        }

        return {
            code: null,
            env : {
                NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE     : PUBLICATION_SIGNER_CONTAINER_PATH,
                NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE: custody.filePath,
                NEO_IDENTITY_PUBLICATION_BOOT                  : buildBoundTrustBootDescriptor({
                    attemptId  : attempt.attemptId,
                    issuer     : attempt.issuer,
                    kid        : attempt.kid,
                    originRunId: attempt.originRunId,
                    publicKey  : custody.publicKey,
                    target     : {dataRoot: target.dataRoot, planeId: target.planeId}
                })
            },
            reason: null,
            state : 'bound'
        };
    }

    if (typeof secretsDir === 'string' && secretsDir.length > 0) {
        const existingCustodyPath = path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
        let existingStat = null;
        try {
            existingStat = fs.lstatSync(existingCustodyPath);
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                return {
                    code  : 'custody-unreadable',
                    env   : null,
                    reason: `cannot inspect existing private publication custody file: ${error?.message ?? String(error)}`,
                    state : 'refused'
                };
            }
        }
        if (existingStat) {
            return {
                code  : 'carrier-missing-with-existing-custody',
                env   : null,
                reason: 'private publication custody exists on disk while env carrier and run record carry no bound publication trust',
                state : 'refused'
            };
        }
    }

    return {code: null, env: null, reason: null, state: 'absent'};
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
 * an unknown id is refused through `report`.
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
 * @param {Function} [options.createPlaneClient=createPlaneWitnessClient] `({endpoint, credential}) → {addMemory, recentTurns, recall, close}`; a renderer without a plane (a fake host) passes `null` and `verify` is reported, not run.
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
        report(`existing publication custody refused before replacing carrier or composing (${consented.publicationCustodyRefusal.code}): ${consented.publicationCustodyRefusal.reason}`);

        return current;
    }

    const publicationAdmitted = Boolean(
        publication && (!selected || (selected.has(EFFECT_IDS.writeEnv) && selected.has(EFFECT_IDS.composeUp)))
    );

    let envMutated = false, publicationProvisioned = false, absentCarrierLineageChecked = false;

    const verifyAbsentCarrierBeforeWrite = async () => {
        if (absentCarrierLineageChecked || !publication || consented?.publicationState !== 'absent') {
            return true;
        }
        absentCarrierLineageChecked = true;
        const
            composeUpStep   = stepOf(EFFECT_IDS.composeUp),
            servedPlaneStep = stepOf('served-plane'),
            planeAlreadyUp  = composeUpStep?.status === STEP_STATUSES.ok ||
                composeUpStep?.observed?.present === true ||
                composeUpStep?.observed?.running === true ||
                servedPlaneStep?.status === STEP_STATUSES.ok ||
                servedPlaneStep?.observed?.present === true ||
                servedPlaneStep?.observed?.reachable === true,
            expectedTarget  = target?.planeId && target?.dataRoot
                ? {dataRoot: target.dataRoot, planeId: target.planeId}
                : null;

        let preWriteLineage = null;
        if (typeof publication.readLineage === 'function' && expectedTarget) {
            try {
                preWriteLineage = classifyPlaneLineage(await publication.readLineage(), expectedTarget);
            } catch {
                preWriteLineage = {code: 'plane-lineage-unavailable', kind: 'unavailable', lineage: null};
            }
        }

        if (preWriteLineage && preWriteLineage.kind !== 'unprovisioned' && preWriteLineage.kind !== 'unavailable') {
            report(`existing plane publication state (${preWriteLineage.kind}: ${preWriteLineage.code ?? 'bound'}) refused before replacing absent carrier or recomposing`);
            return false;
        }

        if (planeAlreadyUp && preWriteLineage?.kind !== 'unprovisioned') {
            report(`existing running plane publication lineage could not be proved unprovisioned (${preWriteLineage?.code ?? 'plane-lineage-unavailable'}) with absent carrier; refusing before write-env or compose-up`);
            return false;
        }

        return true;
    };

    const runPublicationProvisioning = async () => {
        if (!publicationAdmitted || publicationProvisioned) return {ok: true};
        publicationProvisioned = true;
        const pubResult = await provisionPublicationInSetup({
            ...publication,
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
            report(`family publication trust provisioning stopped (${pubResult.state}: ${pubResult.code})`);
            return {ok: false};
        }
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
 * same-effect receipt replacements and never clearing an already-bound trust set.
 * @param {Object} options
 * @param {String} options.setupRoot Canonical host setup records directory.
 * @param {Object} options.record Current run setup record.
 * @param {String} options.recordPath Absolute path of `record`.
 * @param {Object} options.host Host effect adapter (`{fsModule, now, runCommand}`).
 * @param {Object} options.layout Host layout (`{envFile, secretsDir, composeDir, composeFiles, composeProject, ...}`).
 * @param {Object} options.target `{planeId, dataRoot, endpoint?}`.
 * @param {Function} options.readLineage Async observer returning live MC `get_identity_publication_lineage`.
 * @param {Boolean} [options.supported=true] Whether the host supports the desktop wake receiver.
 * @param {String} [options.issuer] Optional stable issuer override.
 * @param {Function} [options.generateKeyPair] Optional Ed25519 key generator seam.
 * @param {Function} [options.mintAttemptId] Optional attempt-ID generator seam.
 * @param {Function} [options.mintKid] Optional kid generator seam.
 * @param {Number} [options.uid] Optional numeric owner UID override.
 * @returns {Promise<Readonly<Object>>} Result from {@link provisionFamilyPublicationTrust}.
 */
export async function provisionPublicationInSetup({
    setupRoot,
    record,
    recordPath,
    host,
    layout,
    target,
    readLineage,
    supported = true,
    issuer,
    generateKeyPair,
    mintAttemptId,
    mintKid,
    uid
} = {}) {
    const applyPhaseBoot = async ({bootJson, phase, record: phaseRecord, signerContainerFile, signerHostFile}) => {
        const publicationEnv = phase === 'bind'
            ? {
                NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE     : signerContainerFile,
                NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE: signerHostFile,
                NEO_IDENTITY_PUBLICATION_BOOT                  : bootJson
            }
            : {
                NEO_IDENTITY_PUBLICATION_BOOT: bootJson
            };

        const rendered = consentedInputs({
            layout,
            publicationEnv,
            record: phaseRecord,
            supported,
            target
        });
        if (!rendered || rendered.carrierProblem) {
            throw Object.assign(new Error(rendered?.carrierProblem ?? 'consented inputs unavailable'), {
                code: 'publication-env-invalid'
            });
        }

        const envRes = await applyEffect({
            effectId       : EFFECT_IDS.writeEnv,
            host,
            input          : rendered.carrier,
            reapplyAccepted: true,
            record         : phaseRecord,
            recordPath
        });
        if (envRes.receipt.outcome !== RECEIPT_OUTCOMES.accepted) {
            throw Object.assign(new Error(`write-env failed (${envRes.receipt.outcome})`), {
                code: 'publication-env-write-failed'
            });
        }

        const composeRes = await applyEffect({
            effectId       : EFFECT_IDS.composeUp,
            host,
            input          : rendered.composition,
            reapplyAccepted: true,
            record         : envRes.record,
            recordPath
        });
        if (composeRes.receipt.outcome !== RECEIPT_OUTCOMES.accepted) {
            throw Object.assign(new Error(`compose-up failed (${composeRes.receipt.outcome})`), {
                code: 'publication-compose-failed'
            });
        }

        return {record: composeRes.record};
    };

    const result = await provisionFamilyPublicationTrust({
        applyVerifierBoot: applyPhaseBoot,
        ...(generateKeyPair ? {generateKeyPair} : {}),
        host,
        ...(issuer ? {issuer} : {}),
        ...(mintAttemptId ? {mintAttemptId} : {}),
        ...(mintKid ? {mintKid} : {}),
        readLineage,
        record,
        recordPath,
        secretsDir       : layout.secretsDir,
        setupRoot,
        target,
        ...(uid !== undefined ? {uid} : {})
    });

    if (result.state === 'bound' && result.bootJson && result.custodyPath) {
        const currentEnvText   = await host.fsModule.readFile(layout.envFile, 'utf8').catch(() => '');
        const expectedBootLine = `NEO_IDENTITY_PUBLICATION_BOOT=${result.bootJson}`;
        if (!currentEnvText.includes(expectedBootLine)) {
            try {
                const synced = await applyPhaseBoot({
                    bootJson           : result.bootJson,
                    phase              : 'bind',
                    record             : result.record,
                    signerContainerFile: PUBLICATION_SIGNER_CONTAINER_PATH,
                    signerHostFile     : result.custodyPath
                });
                let fresh;
                try {
                    fresh = classifyPlaneLineage(await readLineage(), {dataRoot: target.dataRoot, planeId: target.planeId});
                } catch {
                    fresh = {code: 'lineage-observation-unavailable', kind: 'unavailable'};
                }
                if (fresh.kind === 'fenced') {
                    return Object.freeze({
                        attemptId  : result.attemptId,
                        code       : fresh.code,
                        originRunId: result.originRunId,
                        record     : synced.record,
                        state      : 'fenced'
                    });
                }
                if (fresh.kind !== 'bound' ||
                    fresh.lineage.head !== result.head ||
                    fresh.lineage.fingerprint !== result.fingerprint ||
                    fresh.lineage.issuer !== result.issuer ||
                    fresh.lineage.reservation?.kid !== result.kid) {
                    return Object.freeze({
                        attemptId  : result.attemptId,
                        code       : fresh.kind === 'unavailable' ? fresh.code : 'bound-sync-witness-mismatch',
                        originRunId: result.originRunId,
                        record     : synced.record,
                        state      : fresh.kind === 'unavailable' ? 'unavailable' : 'refused'
                    });
                }
                return Object.freeze({...result, record: synced.record});
            } catch (error) {
                return Object.freeze({
                    attemptId  : result.attemptId,
                    code       : error?.code ?? 'publication-sync-failed',
                    originRunId: result.originRunId,
                    record     : result.record,
                    state      : 'refused'
                });
            }
        }
    }

    return result;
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
