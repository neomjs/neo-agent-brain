/**
 * @module ai/daemons/orchestrator/services/containerCommandInspection
 * @summary Pure container-command inspection helpers for declared V8 heap ceiling observation.
 *
 * Kept separate from `containerMemoryScaling.mjs` so Docker `Config.Cmd` parsing and
 * undeclared-heap-ceiling auditing remain cleanly scoped to command inspection.
 */

/**
 * @summary Flattens `Config.Cmd` to searchable text, tolerating Docker's array and string forms.
 * @param {String[]|String} cmd
 * @returns {String}
 */
function commandText(cmd) {
    return Array.isArray(cmd) ? cmd.join(' ') : typeof cmd === 'string' ? cmd : ''
}

/**
 * @summary Reads the V8 old-space ceiling a container was STARTED with, from its command.
 *
 * Three states, and the third is the point. `Config.Cmd` records the argument the container was
 * launched with; when a command has several `node` invocations (the overlay/no-overlay branches the
 * MCP servers carry) it does NOT say which branch is executing. So a divergent pair is not a
 * value to choose between — reporting either one would be a guess with a number attached. It
 * reports `'unknown'` instead, and the caller treats that as "not observable", never as a reading.
 *
 * This is what the container was TOLD, never what V8 enforces. No V8-scoped metric exists for a
 * sibling container anywhere in `ai/`, so the field name says `declared` and means it.
 *
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {Number|String|null} The agreed ceiling in MB · `'unknown'` when declarations diverge ·
 * `null` when none is declared.
 */
export function parseDeclaredHeapCeilingMb(cmd) {
    const
        text     = commandText(cmd),
        declared = [...text.matchAll(/--max-old-space-size=(\d+)/g)].map(match => Number(match[1]));

    if (declared.length === 0)      return null;
    if (new Set(declared).size > 1) return 'unknown';

    return declared[0]
}

/**
 * @summary Whether a container's command launches Node at all.
 *
 * Derived from the command rather than inferred from the image name so a Node service on a
 * different base image or a non-Node entrypoint on the shared image stays accurately classified.
 *
 * @param {String[]|String} cmd `Config.Cmd`, as Docker returns it.
 * @returns {Boolean}
 */
export function isNodeCommand(cmd) {
    return /(^|[\s;&|"'`(])node(\s|$)/.test(commandText(cmd))
}

/**
 * @summary Names the Node services that were started with no declared heap ceiling.
 *
 * Non-Node services, divergent (`'unknown'`) declarations, and unreadable `inspect` payloads are
 * excluded rather than reported as missing ceilings.
 *
 * @param {Object[]} services Per-service snapshots carrying `summarizeInspect()` output.
 * @returns {String[]} Service keys, in input order.
 */
export function selectUndeclaredHeapCeilingServices(services) {
    return (Array.isArray(services) ? services : [])
        .filter(service => service?.inspect?.nodeCommand === true &&
                           service?.inspect?.declaredHeapCeilingMb === null)
        .map(service => service.serviceKey)
}
