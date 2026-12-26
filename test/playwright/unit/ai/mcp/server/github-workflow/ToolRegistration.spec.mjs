import {setup}         from '../../../../../setup.mjs';
import {test, expect}  from '@playwright/test';
import fs              from 'fs';
import path            from 'path';
import {fileURLToPath} from 'url';
import * as yaml       from 'js-yaml';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';

setup({
    appConfig: {
        name: 'GitHubWorkflowToolRegistrationTest'
    }
});

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

test.describe('GitHub Workflow MCP Server Tool Registration', () => {
    test('list_issues is registered in toolService.mjs', () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');

        expect(fs.existsSync(filePath), `toolService.mjs not found at ${filePath}`).toBe(true);

        const fileContent = fs.readFileSync(filePath, 'utf8');

        const match = fileContent.match(/serviceMapping\s*=\s*\{([\s\S]*?)\};?/m);
        expect(match, 'serviceMapping block not found in toolService.mjs').toBeDefined();

        const body = match[1];
        const keys = [...body.matchAll(/(?:['\\"])?([a-zA-Z0-9_]+)(?:['\\"])?\s*:/g)].map(x=>x[1]);

        expect(keys.includes('list_issues'), `FAIL: list_issues not found in toolService mapping. Keys found: ${keys.join(', ')}`).toBe(true);
    });

    test('manage_issue_projects is registered in toolService.mjs (#11233 Phase 1)', () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');

        expect(fs.existsSync(filePath), `toolService.mjs not found at ${filePath}`).toBe(true);

        const fileContent = fs.readFileSync(filePath, 'utf8');

        const match = fileContent.match(/serviceMapping\s*=\s*\{([\s\S]*?)\};?/m);
        expect(match, 'serviceMapping block not found in toolService.mjs').toBeDefined();

        const body = match[1];
        const keys = [...body.matchAll(/(?:['\\"])?([a-zA-Z0-9_]+)(?:['\\"])?\s*:/g)].map(x=>x[1]);

        expect(keys.includes('manage_issue_projects'),
            `FAIL: manage_issue_projects not found in toolService mapping — #11233 substrate-correct ProjectV2 membership primitive (replaces release:v* label-as-proxy). Keys found: ${keys.join(', ')}`
        ).toBe(true);
    });

    test('manage_pr_review is registered in toolService.mjs (#11273)', () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');

        expect(fs.existsSync(filePath), `toolService.mjs not found at ${filePath}`).toBe(true);

        const fileContent = fs.readFileSync(filePath, 'utf8');

        const match = fileContent.match(/serviceMapping\s*=\s*\{([\s\S]*?)\};?/m);
        expect(match, 'serviceMapping block not found in toolService.mjs').toBeDefined();

        const body = match[1];
        const keys = [...body.matchAll(/(?:['\\"])?([a-zA-Z0-9_]+)(?:['\\"])?\s*:/g)].map(x=>x[1]);

        expect(keys.includes('manage_pr_review'),
            `FAIL: manage_pr_review not found in toolService mapping — #11273 substrate-correct atomic-PR-review primitive (closes formal-state gap pattern from PR #11234 + PR #11271 empirical anchors). Keys found: ${keys.join(', ')}`
        ).toBe(true);
    });

    test('validate_pr_review_body is registered in toolService.mjs (#14688)', () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');

        expect(fs.existsSync(filePath), `toolService.mjs not found at ${filePath}`).toBe(true);

        const fileContent = fs.readFileSync(filePath, 'utf8');

        const match = fileContent.match(/serviceMapping\s*=\s*\{([\s\S]*?)\};?/m);
        expect(match, 'serviceMapping block not found in toolService.mjs').toBeDefined();

        const body = match[1];
        const keys = [...body.matchAll(/(?:['\\"])?([a-zA-Z0-9_]+)(?:['\\"])?\s*:/g)].map(x=>x[1]);

        expect(keys.includes('validate_pr_review_body'),
            `FAIL: validate_pr_review_body not found in toolService mapping — #14688 pre-post review-body lint primitive. Keys found: ${keys.join(', ')}`
        ).toBe(true);
    });

    test('create_issue documents @me for assignee self-assignment (#12038)', () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/openapi.yaml');

        expect(fs.existsSync(filePath), `openapi.yaml not found at ${filePath}`).toBe(true);

        const fileContent = fs.readFileSync(filePath, 'utf8'),
              doc         = yaml.load(fileContent),
              operation   = doc.paths['/issues'].post,
              assignees   = operation.requestBody.content['application/json'].schema.properties.assignees;

        expect(operation.operationId).toBe('create_issue');
        expect(assignees.description).toContain('@me');
        expect(assignees.example).toContain('@me');
    });

    test('create_issue declares structured admissionException and IssueStockAdmission within description budget', async () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/openapi.yaml');
        const doc      = yaml.load(fs.readFileSync(filePath, 'utf8'));
        const op       = doc.paths['/issues'].post;
        const props    = op.requestBody.content['application/json'].schema.properties;
        const exSchema = props.admissionException;
        const allowed  = ['urgent-release-blocker', 'capacity-repair', 'outside-defect-report', 'existing-correction'];

        expect(op.operationId).toBe('create_issue');
        expect(op.summary.length).toBeLessThanOrEqual(120);
        expect(op.description.length).toBeLessThanOrEqual(1024);

        expect(exSchema.type).toBe('object');
        expect(exSchema.additionalProperties).toBe(false);
        expect(exSchema.required).toEqual(['category', 'reason', 'owner']);
        expect(exSchema.description).not.toContain('\n');
        expect(exSchema.properties.category.enum).toEqual(allowed);
        expect(exSchema.properties.category.description).not.toContain('\n');
        expect(exSchema.properties.reason.description).not.toContain('\n');
        expect(exSchema.properties.owner.description).not.toContain('\n');

        expect(doc.components.schemas.CreateIssueResponse.properties.admission.$ref)
            .toBe('#/components/schemas/IssueStockAdmission');
        expect(op.description).toContain('neomjs/neo');
        expect(exSchema.description).toContain('neomjs/neo');

        const admissionProps = doc.components.schemas.IssueStockAdmission.properties;
        expect(Object.keys(admissionProps).sort()).toEqual([
            'blockedBy',
            'exception',
            'observedAt',
            'reasonCode',
            'repo',
            'status',
            'stock'
        ]);
        expect(admissionProps.schemaVersion).toBeUndefined();
        expect(admissionProps.thresholds).toBeUndefined();
        expect(admissionProps.enforcementBoundary).toBeUndefined();

        const {listTools, callTool} = await import('../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const listedTool            = listTools().tools.find(tool => tool.name === 'create_issue');
        const handbook              = await callTool('get_mcp_tool_handbook', {toolId: 'create_issue'});

        expect(listedTool.inputSchema.properties.admissionException).toMatchObject({
            type                : 'object',
            additionalProperties: false,
            required            : ['category', 'reason', 'owner'],
            properties          : {
                category: {type: 'string', enum: allowed},
                reason  : {type: 'string'},
                owner   : {type: 'string'}
            }
        });
        expect(handbook.found).toBe(true);
        expect(handbook.handbook).toContain('QUEUE_PRESSURE_DEFERRED');
        expect(handbook.handbook).toContain('QUEUE_STOCK_UNKNOWN');
        expect(handbook.handbook).toContain('admissionException');
    });

    test('list_issues declares the cursor input its endCursor tells callers to use', () => {
        const filePath = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/openapi.yaml');

        const fileContent = fs.readFileSync(filePath, 'utf8'),
              doc         = yaml.load(fileContent),
              operation   = doc.paths['/issues'].get,
              paramNames  = operation.parameters.map(parameter => parameter.name),
              response    = doc.components.schemas.IssueListResponse.properties;

        expect(operation.operationId).toBe('list_issues');

        // The response advertised `endCursor` as the way to continue while the tool surface declared no
        // cursor input. `x-pass-as-object` hands the handler a zod-VALIDATED object built from these
        // parameters, and zod strips unknown keys — so a caller passing the advertised cursor was not
        // told it was undeclared, it silently re-read page one. An undeclared continuation is worse than
        // an absent one: the response documents a capability the surface removes without saying so.
        expect(response.endCursor).toBeDefined();
        expect(paramNames).toContain('cursor');
        expect(operation.parameters.find(parameter => parameter.name === 'cursor').schema.type).toBe('string');
    });

    test('#16029 extends get_conversation without growing the MCP operation catalog', () => {
        const filePath   = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/openapi.yaml');
        const doc        = yaml.load(fs.readFileSync(filePath, 'utf8'));
        const operations = Object.values(doc.paths).flatMap(pathItem =>
            Object.values(pathItem).filter(value => value?.operationId)
        );
        const operation    = operations.find(value => value.operationId === 'get_conversation');
        const projection   = operation.requestBody.content['application/json'].schema.properties.projection;
        const operationIds = operations.map(value => value.operationId);

        expect(projection.enum).toEqual(['conversation', 'merge-readiness']);
        expect(operationIds.filter(id => id === 'get_conversation')).toHaveLength(1);
        expect(operationIds).not.toContain('certify_merge_readiness');
    });

    test('#16191/#16194 publish the bounded believed-open falsifier through tools/list', async () => {
        const filePath   = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/openapi.yaml');
        const doc        = yaml.load(fs.readFileSync(filePath, 'utf8'));
        const operations = Object.values(doc.paths).flatMap(pathItem =>
            Object.values(pathItem).filter(value => value?.operationId)
        );
        const operation    = operations.find(value => value.operationId === 'list_pull_requests');
        const believedOpen = operation.parameters.find(parameter => parameter.name === 'believedOpen');
        const response     = doc.components.schemas.PullRequestListResponse.properties;
        const belief       = doc.components.schemas.PullRequestBelief;
        const reasons      = belief.properties.unverifiable.items.properties.reason.enum;

        expect(operation.summary).toContain('believedOpen');
        expect(operation.summary.length).toBeLessThanOrEqual(120);
        expect(operation.description.length).toBeLessThanOrEqual(1024);
        expect(believedOpen.schema).toMatchObject({
            type       : 'array',
            maxItems   : 100,
            uniqueItems: true,
            items      : {
                type   : 'integer',
                minimum: 1
            }
        });

        const {listTools}   = await import('../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const listedTool    = listTools().tools.find(tool => tool.name === 'list_pull_requests');
        const toolSchema    = listedTool.inputSchema.properties.believedOpen;
        const listedReasons = listedTool.outputSchema.properties.belief.properties
            .unverifiable.items.properties.reason.enum;

        expect(toolSchema).toMatchObject({
            type       : 'array',
            maxItems   : 100,
            uniqueItems: true,
            items      : {
                type   : 'integer',
                minimum: 1
            }
        });
        expect(response.checkedAt.format).toBe('date-time');
        expect(response.belief.$ref).toBe('#/components/schemas/PullRequestBelief');
        expect(belief.required).toEqual(['stillOpen', 'falsified', 'unverifiable']);
        expect(reasons).toEqual(['not-found', 'unrecognized-state', 'lookup-error', 'unresolved']);
        expect(listedReasons).toEqual(reasons);
        expect(operations.filter(value => value.operationId === 'list_pull_requests')).toHaveLength(1);
        expect(operations.some(value => value.operationId === 'falsify_pull_request_belief')).toBe(false);
    });

    test('#1616 registers manage_issue_state and publishes its close contract in the handbook', async () => {
        const {listTools, callTool} = await import('../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const listedTool            = listTools().tools.find(tool => tool.name === 'manage_issue_state');
        const handbook              = await callTool('get_mcp_tool_handbook', {toolId: 'manage_issue_state'});

        expect(listedTool).toBeTruthy();
        expect(listedTool.annotations.readOnlyHint).toBe(false);
        expect(listedTool.description.length).toBeLessThanOrEqual(120);
        expect(listedTool.inputSchema.required).toEqual(['action', 'issue_number', 'reason']);
        expect(listedTool.inputSchema.properties).toMatchObject({
            repo                    : {type: 'string'},
            action                  : {type: 'string', enum: ['close']},
            issue_number            : {type: 'integer', minimum: 1},
            reason                  : {type: 'string', enum: ['COMPLETED', 'NOT_PLANNED', 'DUPLICATE']},
            duplicate_of            : {type: 'integer', minimum: 1},
            acknowledgedForeignClose: {type: 'string'}
        });

        expect(handbook.found).toBe(true);
        expect(handbook.handbook).toContain('COMPLETED, NOT_PLANNED or DUPLICATE');
        expect(handbook.handbook).toContain('FOREIGN_CLOSE_FORBIDDEN');
        expect(handbook.handbook).toContain('acknowledgedForeignClose');
        expect(handbook.handbook).toContain('duplicate_of');
        expect(handbook.handbook).toContain('once its verdict has been posted as a comment');
    });

    test('#1425 registers update_issue_body and publishes its authorship/assignee guard in the handbook', async () => {
        const {listTools, callTool} = await import('../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const listedTool            = listTools().tools.find(tool => tool.name === 'update_issue_body');
        const handbook              = await callTool('get_mcp_tool_handbook', {toolId: 'update_issue_body'});

        expect(listedTool).toBeTruthy();
        expect(listedTool.annotations.readOnlyHint).toBe(false);
        expect(listedTool.description.length).toBeLessThanOrEqual(120);
        expect(listedTool.inputSchema.required).toEqual(['body']);
        expect(listedTool.inputSchema.properties).toMatchObject({
            repo                   : {type: 'string'},
            issue_number           : {type: 'integer'},
            pr_number              : {type: 'integer'},
            body                   : {type: 'string'},
            acknowledgedForeignBody: {type: 'string'}
        });
         expect(listedTool.outputSchema.required).toBeUndefined();
        expect(listedTool.outputSchema.anyOf).toEqual([
            {required: [
                'message',
                'id',
                'number',
                'kind',
                'url',
                'updatedAt',
                'previousBytes',
                'updatedBytes',
                'byteDelta'
            ]},
            {required: ['error']}
        ]);

        expect(handbook.found).toBe(true);
        expect(handbook.handbook).toContain('FOREIGN_BODY_FORBIDDEN');
        expect(handbook.handbook).toContain('acknowledgedForeignBody');
        expect(handbook.handbook).toContain('EMPTY_BODY');
        expect(handbook.handbook).toContain('byteDelta');
    });

    test('#2784 registers merge_approved_pull_request and documents manage_pr_review autoMerge within budgets', async () => {
        const filePath   = path.resolve(__dirname, '../../../../../../../ai/mcp/server/github-workflow/openapi.yaml');
        const doc        = yaml.load(fs.readFileSync(filePath, 'utf8'));
        const operations = Object.values(doc.paths).flatMap(pathItem =>
            Object.values(pathItem).filter(value => value?.operationId)
        );
        const mergeOp  = operations.find(value => value.operationId === 'merge_approved_pull_request');
        const reviewOp = operations.find(value => value.operationId === 'manage_pr_review');

        expect(mergeOp).toBeTruthy();
        expect(mergeOp.summary.length).toBeLessThanOrEqual(120);
        expect(mergeOp.description.length).toBeLessThanOrEqual(1024);
        expect(reviewOp.summary.length).toBeLessThanOrEqual(120);
        expect(reviewOp.description.length).toBeLessThanOrEqual(1024);
        expect(reviewOp.requestBody.content['application/json'].schema.properties.merge).toBeUndefined();
        expect(reviewOp.responses['200'].content['application/json'].schema.properties.autoMerge.$ref)
            .toBe('#/components/schemas/ApproverMergeReceipt');

        const {listTools, callTool} = await import('../../../../../../../ai/mcp/server/github-workflow/toolService.mjs');
        const listedTool            = listTools().tools.find(tool => tool.name === 'merge_approved_pull_request');
        const handbook              = await callTool('get_mcp_tool_handbook', {toolId: 'merge_approved_pull_request'});

        expect(listedTool).toBeTruthy();
        expect(listedTool.annotations.readOnlyHint).toBe(false);
        expect(listedTool.description.length).toBeLessThanOrEqual(120);
        expect(listedTool.inputSchema.required).toEqual(expect.arrayContaining(['pr_number', 'head_sha']));
        expect(listedTool.inputSchema.properties).toMatchObject({
            pr_number: {type: 'integer'},
            head_sha : {type: 'string'},
            repo     : {type: 'string'}
        });
        expect(handbook.found).toBe(true);
        expect(handbook.handbook).toContain('NEO_APPROVER_MERGE_ENABLED');
        expect(handbook.handbook).toContain('APPROVER_MERGE_SWITCH_OFF');
    });
});
