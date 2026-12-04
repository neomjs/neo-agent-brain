import fs                       from 'node:fs';
import path                     from 'node:path';
import {stringifyCanonicalJson} from '../../../../../../../ai/services/shared/canonicalJson.mjs';
import {familyLineageHead}      from '../../../../../../../ai/services/shared/identityPublicationKeys.mjs';

export const target = Object.freeze({planeId: 'fleet-plane', dataRoot: '/served/fleet-plane'});
export const issuer = 'fleet-issuer';
export const reservation = Object.freeze({attemptId: 'first-attempt', kid: 'key-a', originRunId: '11111111-1111-4111-8111-111111111111'});

/** @summary Builds a detached synthetic witness for specs that do not boot a physical Memory Core. */
export function lineage(attemptId = reservation.attemptId) {
    const value = {issuer, reservation: {...reservation, attemptId}, fingerprint: 'sha256:' + 'a'.repeat(64)};
    return {...value, head: familyLineageHead({planeId: target.planeId, ...value})};
}

/** @summary Supplies a baseline or selected-receipt observation from the bound fixture plane. */
export function observation(revision = 0, receipt = {state: 'not-requested'}, plane = target) {
    return {state: 'available', publicationObservation: {version: 1, target: {...plane}, revision,
        baseline: revision === 0 ? 'absent' : 'present', lineage: lineage(),
        founding: {revision: 1, digest: 'sha256:' + 'b'.repeat(64)}, receipt}};
}

/** @summary Writes private journal custody in a disposable root and returns its file path. */
export function writePublicationJournal(directory, value = {version: 1, target, issuer, entries: []}) {
    const file = path.join(directory, 'publication-intents.json');
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    fs.writeFileSync(file, stringifyCanonicalJson(value) + '\n', {mode: 0o600});
    return file;
}
