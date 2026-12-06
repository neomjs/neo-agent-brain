/**
 * @module src/fleet/contract/launchAdmission
 * @summary What a Claude Desktop seat card may say about native MCP launch admission: whether the seat's
 * Neo MCP servers can start new children, and why not.
 *
 * Desktop starts a profile row's MCP child itself, with a stripped environment, so each row runs Fleet's
 * fixed launcher. The launcher redeems a per-server grant from the Fleet's issuer before it starts the
 * server. The grants belong to one Desktop generation: one managed Start of one process. The Brain's
 * issuer produces every value below and the cockpit only renders them. Every vocabulary is closed, so a
 * consumer can switch on it.
 *
 * Admission concerns new children only. A child that already runs keeps the inputs it started with,
 * so a `stale` or `revoked` seat can still have working tools. Its card offers a managed restart; it
 * never says the tools are disconnected.
 */

/**
 * @summary The seat-level admission state.
 * - `none`: no generation. The seat is stopped, or it is not a Fleet-launched Claude Desktop seat.
 * - `reserved`: a managed Start is preparing or launching the seat. Its children wait for the outcome.
 * - `active`: new children of the running seat are admitted.
 * - `revoked`: the generation ended. `reason` says why, and no new child is admitted.
 * - `stale`: the seat runs, but this Fleet holds no generation for it, for example after a Fleet restart
 *   adopted it. New children refuse until a managed restart.
 * @type {Readonly<{NONE: String, RESERVED: String, ACTIVE: String, REVOKED: String, STALE: String}>}
 */
export const LAUNCH_ADMISSION_STATES = Object.freeze({
    NONE    : 'none',
    RESERVED: 'reserved',
    ACTIVE  : 'active',
    REVOKED : 'revoked',
    STALE   : 'stale'
});

/**
 * @summary Why a generation, or one server's grant, stopped admitting. Revocation is sticky: it lasts for
 * the rest of the generation, and only a new managed Start creates admission again.
 * @type {Readonly<Object<String, String>>}
 */
export const LAUNCH_ADMISSION_REASONS = Object.freeze({
    /** Stop was requested. Revocation precedes the signal and outlives a failed Stop. */
    STOP_REQUESTED    : 'stop-requested',
    /** The Start failed before its seat was launched and leased. */
    START_FAILED      : 'start-failed',
    /** The seat was launched but could not be leased, so Fleet stopped it. */
    LEASE_FAILED      : 'lease-failed',
    /** The seat's Desktop process exited or was found gone. */
    PROCESS_EXITED    : 'process-exited',
    /** The server was switched off. Switching it on again waits for a managed restart. */
    SERVER_DISABLED   : 'server-disabled',
    /** The seat's harness, MCP target or launch owner changed under the running generation. */
    PLAN_CHANGED      : 'plan-changed',
    /** The seat was removed from the registry. */
    AGENT_REMOVED     : 'agent-removed',
    /** A newer Start replaced this generation. */
    REPLACED          : 'replaced',
    /** This Fleet did not start the running seat, so it holds no generation for it. */
    ISSUER_REPLACED   : 'issuer-replaced',
    /** Original Start or clean issuer succession could not be proved; existing children may still work. */
    RECOVERY_UNVERIFIED: 'recovery-unverified',
    /** A required durable transition failed; this issuer can neither admit nor hand off authority. */
    DURABILITY_FAILED : 'durability-failed',
    /** The Start held no value for one of the server's required inputs. */
    CREDENTIAL_MISSING: 'credential-missing'
});

/**
 * @summary One redemption's outcome as the issuer's audit records it.
 * @type {Readonly<{ADMITTED: String, REFUSED: String}>}
 */
export const LAUNCH_ADMISSION_OUTCOMES = Object.freeze({
    ADMITTED: 'admitted',
    REFUSED : 'refused'
});

/**
 * @summary Which seat credential a `credential-missing` or `credential-unproven` refusal names as its reason.
 * Each is resolved from its own owner at every redemption and proved there, never replaced by the other.
 * - `seat-pat`: the seat's forge PAT, held by the registry. It must answer for the seat's own login.
 * - `plane-bearer`: the seat's plane credential, held by its explicit tenant or its plane binding.
 * - `bridge-token`: a fresh token under the original signer, checked against the running Bridge verifier.
 * @type {Readonly<{SEAT_PAT: String, PLANE_BEARER: String, BRIDGE_TOKEN: String}>}
 */
export const LAUNCH_ADMISSION_CREDENTIALS = Object.freeze({
    SEAT_PAT    : 'seat-pat',
    PLANE_BEARER: 'plane-bearer',
    BRIDGE_TOKEN: 'bridge-token'
});

/**
 * @summary Why a redemption was refused. The issuer records the codes up to `proof-unavailable`. The
 * launcher reports the last four itself, because they arise where no issuer answered or none can be
 * trusted. `revoked` carries the grant's revocation reason. Proof failures carry a bounded producer reason
 * or credential-type label. Unanswered proofs are retryable; definite refusals require the credential owner.
 * Neither ends the generation: a later redemption proves the owner's current value again.
 * @type {Readonly<Object<String, String>>}
 */
export const LAUNCH_ADMISSION_REFUSALS = Object.freeze({
    /** The request did not match the protocol. */
    MALFORMED              : 'malformed',
    /** No grant of this issuer carries the request's id. */
    UNKNOWN_GRANT          : 'unknown-grant',
    /** The request's proof does not match the grant's secret. */
    PROOF_MISMATCH         : 'proof-mismatch',
    /** The grant belongs to another server than the row names. */
    SERVER_MISMATCH        : 'server-mismatch',
    /** The row names another identity than the grant was issued to. */
    IDENTITY_MISMATCH      : 'identity-mismatch',
    /** The grant or its generation was revoked. */
    REVOKED                : 'revoked',
    /** The Start that reserved the grant settled neither way within the issuer's bound. */
    PENDING_TIMEOUT        : 'pending-timeout',
    /** The seat's Desktop process answers but cannot be identified, so no new child starts. */
    PROCESS_UNKNOWN        : 'process-unknown',
    /** The credential's owner holds no value for the seat. */
    CREDENTIAL_MISSING     : 'credential-missing',
    /** The credential's owner refused the value, for example because it belongs to another account. */
    CREDENTIAL_UNPROVEN    : 'credential-unproven',
    /** Fleet publication could not confirm the original binding of this seat's generation. */
    BINDING_UNPROVEN       : 'admitted-binding-unproven',
    /** The owner could not finish a proof; the launcher may retry within its startup deadline. */
    PROOF_UNAVAILABLE      : 'proof-unavailable',
    /** The launcher could not reach an issuer, for example after a Fleet restart. */
    ISSUER_UNAVAILABLE     : 'issuer-unavailable',
    /** An answer carried no valid proof of the issuer that holds the grant. */
    UNAUTHENTICATED        : 'unauthenticated-response',
    /** The admitted target is not one this launcher's installation carries. */
    TARGET_INVALID         : 'target-invalid',
    /** The admitted target could not be started. */
    SPAWN_FAILED           : 'spawn-failed'
});

/**
 * @summary The wordings a `proof-unavailable` audit entry may carry as its `reason`: the issuer's bounded
 * diagnostics for a proof the plane did not answer. Any other `proof-unavailable` reason is the
 * credential's kind (`LAUNCH_ADMISSION_CREDENTIALS`). A consumer prints a diagnostic only when
 * `isLaunchAdmissionProofReason` admits it, so an unlisted string never reaches a card.
 * @type {ReadonlyArray<String>}
 */
export const LAUNCH_ADMISSION_PROOF_REASONS = Object.freeze([
    'proof-timeout', 'proof-unavailable', 'mismatch', 'unknown', 'admitted-binding-unavailable', 'admitted-binding-pending',
    'plane endpoint unreachable', 'plane rejected the credential', 'plane authentication failed',
    'the seat holds no proven plane credential', 'the credential resolves to another identity',
    'the plane at this endpoint is not the one the credential was stored for',
    'the plane did not identify itself',
    'the Memory Core and Knowledge Base at this endpoint belong to different planes'
]);

const PROOF_REASONS = new Set(LAUNCH_ADMISSION_PROOF_REASONS);

/**
 * @summary Whether a value is one of the issuer's public proof diagnostics: a listed wording, or the
 * plane's readiness status as `plane MCP readiness failed (<status>)`. This admits display text, never
 * a verdict.
 * @param {*} reason
 * @returns {Boolean}
 */
export function isLaunchAdmissionProofReason(reason) {
    return typeof reason === 'string' && (PROOF_REASONS.has(reason) || /^plane MCP readiness failed \([1-5]\d{2}\)$/.test(reason))
}
