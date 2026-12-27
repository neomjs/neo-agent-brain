/**
 * @summary GitLab GraphQL mutation constants and shared builders for issue and note write operations.
 */

/**
 * @summary Builds a GitLab note mutation (`createNote` / `updateNote`).
 * @param {String} operationName GraphQL mutation operation name.
 * @param {String} mutationField Root mutation field (`'createNote'` | `'updateNote'`).
 * @param {String} idField       Target id variable name (`'noteableId'` | `'id'`).
 * @param {String} idType        GraphQL scalar id type (`'NoteableID'` | `'NoteID'`).
 * @returns {String}
 */
const buildNoteMutation = (operationName, mutationField, idField, idType) => `
    mutation ${operationName}($${idField}: ${idType}!, $body: String!) {
        ${mutationField}(input: {${idField}: $${idField}, body: $body}) {
            note { id body }
            errors
        }
    }
`;

/**
 * @summary Builds a GitLab `MutationOperationMode` (`APPEND` | `REMOVE` | `REPLACE`) set-collection
 * mutation shared by issue assignees and merge-request labels/assignees/reviewers.
 * @param {String} mutationField Root mutation field (`'issueSetAssignees'` | `'mergeRequestSet*'`).
 * @param {String} inputField    Collection input variable name.
 * @param {String} inputType     GraphQL list type (e.g. `'[String!]!'` | `'[LabelID!]!'`).
 * @param {String} selection     Returned connection selection.
 * @returns {String}
 */
export const buildSetOperationMutation = (mutationField, inputField, inputType, selection) => {
    const operationName = mutationField[0].toUpperCase() + mutationField.slice(1),
          resourceField = mutationField.slice(0, mutationField.indexOf('Set'));

    return `
        mutation ${operationName}($projectPath: ID!, $iid: String!, $${inputField}: ${inputType}, $operationMode: MutationOperationMode) {
            ${mutationField}(input: {projectPath: $projectPath, iid: $iid, ${inputField}: $${inputField}, operationMode: $operationMode}) {
                ${resourceField} { iid ${selection} }
                errors
            }
        }
    `;
};

/**
 * Creates an issue in a project. Labels are assigned by name on creation; assignees are applied
 * in a follow-up `issueSetAssignees` call.
 * @type {String}
 */
export const CREATE_ISSUE = `
    mutation CreateIssue($projectPath: ID!, $title: String!, $description: String, $labels: [String!]) {
        createIssue(input: {projectPath: $projectPath, title: $title, description: $description, labels: $labels}) {
            issue { iid title webUrl }
            errors
        }
    }
`;

/**
 * Creates a note (comment) on an issue or merge request (`noteableId` resolved via GID lookup).
 * @type {String}
 */
export const CREATE_NOTE = buildNoteMutation('CreateNote', 'createNote', 'noteableId', 'NoteableID');

/**
 * Updates an existing note (comment) by its global id (`gid://gitlab/Note/<id>`).
 * @type {String}
 */
export const UPDATE_NOTE = buildNoteMutation('UpdateNote', 'updateNote', 'id', 'NoteID');

/**
 * Adds and/or removes labels on an issue by global id via split `addLabelIds` / `removeLabelIds`.
 * @type {String}
 */
export const UPDATE_ISSUE_LABELS = `
    mutation UpdateIssueLabels($projectPath: ID!, $iid: String!, $addLabelIds: [LabelID!], $removeLabelIds: [LabelID!]) {
        updateIssue(input: {projectPath: $projectPath, iid: $iid, addLabelIds: $addLabelIds, removeLabelIds: $removeLabelIds}) {
            issue { iid labels { nodes { title } } }
            errors
        }
    }
`;

/**
 * Sets an issue's assignees by username with `MutationOperationMode` (`APPEND` | `REMOVE` | `REPLACE`).
 * @type {String}
 */
export const ISSUE_SET_ASSIGNEES = buildSetOperationMutation(
    'issueSetAssignees',
    'assigneeUsernames',
    '[String!]!',
    'assignees { nodes { username } }'
);
