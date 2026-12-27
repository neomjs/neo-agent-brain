import {buildSetOperationMutation} from './mutations.mjs';

/**
 * @summary GitLab GraphQL mutation constants for merge-request write operations.
 *
 * Merge-request label/assignee/reviewer mutations all take a single collection plus
 * `MutationOperationMode` (`APPEND` | `REMOVE` | `REPLACE`). Comment writes reuse
 * `CREATE_NOTE` / `UPDATE_NOTE` from `mutations.mjs`.
 */

/**
 * Sets a merge request's labels by global id with `MutationOperationMode`.
 * @type {String}
 */
export const MR_SET_LABELS = buildSetOperationMutation(
    'mergeRequestSetLabels',
    'labelIds',
    '[LabelID!]!',
    'labels { nodes { title } }'
);

/**
 * Sets a merge request's assignees by username with `MutationOperationMode`.
 * @type {String}
 */
export const MR_SET_ASSIGNEES = buildSetOperationMutation(
    'mergeRequestSetAssignees',
    'assigneeUsernames',
    '[String!]!',
    'assignees { nodes { username } }'
);

/**
 * Sets a merge request's reviewers by username with `MutationOperationMode`.
 * @type {String}
 */
export const MR_SET_REVIEWERS = buildSetOperationMutation(
    'mergeRequestSetReviewers',
    'reviewerUsernames',
    '[String!]!',
    'reviewers { nodes { username } }'
);
