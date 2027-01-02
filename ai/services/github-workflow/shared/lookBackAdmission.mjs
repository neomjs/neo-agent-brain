import {LOOK_BACK_DAYS, findOverdueLookBack, parseDatedItems} from '../../graph/datedItemsSection.mjs';
import {validateAdmissionException}                           from './issueStockAdmission.mjs';

/**
 * A repository gets no new ticket while it owes a look back: was the work of the last days worth it, and what stops
 * because of it. The dated register says who owes it and since when. A reminder moved nobody, so this refuses at the place
 * where new work starts.
 *
 * @module ai/services/github-workflow/shared/lookBackAdmission
 * @summary Refuses `IssueService#createIssue` in a repository whose look back is overdue in its owner's dated register.
 */

/**
 * Where an owner keeps the register, and the tool that lays out the facts for a look back.
 * @type {Object}
 */
export const LOOK_BACK_REGISTERS = Object.freeze({
    neomjs: Object.freeze({repo: 'business', path: 'strategy/dated-items.json', facts: 'tools/look-back/facts.mjs'})
});

/**
 * @summary The moment at which a round is cut on its day. Every round has its own window, however late it is written, so
 * that none of them leaves a gap to the next.
 * @param {String} due `YYYY-MM-DD`
 * @param {Number} [days=0] How many days later.
 * @returns {String}
 */
const cut = (due, days = 0) => `${new Date(Date.parse(due) + days * 86_400_000).toISOString().slice(0, 10)}T20:00:00Z`;

/**
 * @summary Returns the register of an owner, or `null` for one without look backs.
 * @param {String} owner
 * @param {Object} [registers=LOOK_BACK_REGISTERS]
 * @returns {{repo: String, path: String, facts: String}|null}
 */
export function resolveLookBackRegister(owner, registers = LOOK_BACK_REGISTERS) {
    const key = String(owner).toLowerCase();
    return Object.hasOwn(registers, key) ? registers[key] : null;
}

/**
 * @summary Decides whether a repository may get a new ticket.
 *
 * A register that can't be read stops nobody: it is a private file, and somebody from outside can't know of it. The answer
 * says that it wasn't read and never why, since the reason would quote that file or the forge.
 * @param {Object} options
 * @param {*} [options.admissionException] The structured exception of `createIssue`.
 * @param {Date|String|Number} [options.now=new Date()]
 * @param {String} options.owner The repository's owner.
 * @param {Function} options.readText Reads the register's text, `(register) => Promise<String>`.
 * @param {Object} options.register See {@link resolveLookBackRegister}.
 * @param {String} options.repo The repository's name without the owner.
 * @returns {Promise<Object>} `{admitted: true, lookBack?}`, or `{admitted: false, error, code, message, lookBack}`.
 */
export async function checkLookBackAdmission({admissionException, now = new Date(), owner, readText, register, repo}) {
    let overdue;

    try {
        overdue = findOverdueLookBack({now, repository: repo, rows: parseDatedItems(await readText(register)).rows})
    } catch {
        return {admitted: true, lookBack: {status: 'unread'}}
    }

    if (!overdue) return {admitted: true};

    const {due, opened, row}                          = overdue,
          {code, message, normalized, present, valid} = validateAdmissionException(admissionException),
          lookBack                                    = {status: 'overdue', row: row.id, owner: row.owner, due};

    if (!valid) return {admitted: false, error: 'Invalid Admission Exception', code, message, lookBack};
    if (present) return {admitted: true, lookBack: {...lookBack, status: 'admitted-exception', exception: normalized}};

    const debt = opened
        ? `${due === row.due ? '' : `two days after it was opened, whatever its row says now, `}and @${row.owner} owes it (row ${row.id}).`
        : `and nobody has opened it since the last one (row ${row.id}). Open its row along with the page.`;

    return {
        admitted: false,
        error   : 'Look Back Overdue',
        code    : 'LOOK_BACK_OVERDUE',
        lookBack,
        message : [
            `No new ticket in ${owner}/${repo}: its look back was due on ${due}, ${debt}`,
            'Any seat that built nothing there can write it.',
            'An urgent ticket passes with an admissionException ({category, reason, owner}).',
            `The first step, in ${owner}/${register.repo}: node ${register.facts} ${cut(due, -LOOK_BACK_DAYS)} ${cut(due)} ${row.repositories.join(' ')} --loose`
        ].join(' ')
    }
}
