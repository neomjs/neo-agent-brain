import {z} from 'zod';

/**
 * @summary Convert a Zod schema to the OpenAPI-compatible JSON Schema shape used by MCP tools.
 *
 * Zod v4 owns JSON Schema emission directly; using the former external bridge
 * against v4 schemas emits hollow `{}` payloads. Zod's passthrough objects
 * emit `additionalProperties: {}` which is JSON-Schema-equivalent to `true`; the
 * MCP contract historically exposes `true`, so normalize that property while
 * preserving empty schemas elsewhere (notably `items: {}` for unknown arrays).
 *
 * @param {z.ZodType} zodSchema Zod schema to expose through `tools/list`.
 * @returns {object} OpenAPI 3.0-compatible JSON Schema.
 */
function toOpenApiJsonSchema(zodSchema) {
    const jsonSchema = z.toJSONSchema(zodSchema, {target: 'openapi-3.0'});

    return normalizeOpenApiJsonSchema(JSON.parse(JSON.stringify(jsonSchema)));
}

/**
 * @summary Normalize Zod v4 JSON Schema output for Neo's MCP compatibility contract.
 *
 * Open map / open-bag objects (`type: 'object'` with `additionalProperties` set to `true` or a
 * subschema and no declared properties) omit the empty `properties: {}` Zod v4 emits, so strict
 * MCP clients do not treat it as a closed key allowlist and strip the map's dynamic keys.
 * Objects with declared properties, or closed with `additionalProperties: false`, keep `properties`.
 *
 * @param {any} node JSON Schema node.
 * @returns {any} The normalized node.
 */
function normalizeOpenApiJsonSchema(node) {
    if (!node || typeof node !== 'object') {
        return node;
    }

    if (node.nullable === true && Array.isArray(node.enum) && !node.enum.includes(null)) {
        node.enum.push(null);
    }

    if (Array.isArray(node)) {
        node.forEach(normalizeOpenApiJsonSchema);
        return node;
    }

    if (
        node.additionalProperties &&
        typeof node.additionalProperties === 'object' &&
        !Array.isArray(node.additionalProperties) &&
        Object.keys(node.additionalProperties).length === 0
    ) {
        node.additionalProperties = true;
    }

    // `.catchall()` / `.passthrough()` maps: drop the empty `properties: {}` (see JSDoc).
    if (
        node.type === 'object' &&
        node.additionalProperties !== undefined &&
        node.additionalProperties !== false &&
        node.properties &&
        typeof node.properties === 'object' &&
        !Array.isArray(node.properties) &&
        Object.keys(node.properties).length === 0
    ) {
        delete node.properties;
    }

    for (const value of Object.values(node)) {
        normalizeOpenApiJsonSchema(value);
    }

    return node;
}

/**
 * Dynamically constructs a Zod schema for a tool's input arguments based on its
 * OpenAPI operation definition. This schema is used for robust runtime validation
 * of incoming tool call arguments.
 *
 * Root tool-argument objects use `.strict()` when the OpenAPI document or operation
 * declares `x-neo-strict-input: true` or `requestBodySchema.additionalProperties === false`
 * (and `additionalProperties` does not explicitly permit open top-level properties),
 * so unknown or misspelled top-level parameter names fail fast with `unrecognized_keys`.
 *
 * @param {object} openApiDocument - The OpenAPI document object.
 * @param {object} operation       - The OpenAPI operation object.
 * @returns {z.ZodObject} A Zod object schema representing the tool's input.
 */
function buildZodSchema(openApiDocument, operation) {
    const shape      = {};
    let   strictRoot = Boolean(
        openApiDocument?.['x-neo-strict-input'] === true ||
        operation?.['x-neo-strict-input'] === true
    );

    // Process parameters defined in the OpenAPI operation (path, query, header, etc.).
    if (operation.parameters) {
        for (const param of operation.parameters) {
            let schema = buildZodSchemaFromNode(openApiDocument, param.schema);

            // Mark schema as optional if not explicitly required.
            if (!param.required) {
                schema = schema.optional();
            }
            // Add description for better Zod schema introspection.
            if (param.description) {
                schema = schema.describe(param.description);
            }
            shape[param.name] = schema;
        }
    }

    // Process request body properties, typically for POST/PUT operations.
    if (operation.requestBody?.content?.['application/json']?.schema) {
        let requestBodySchema = operation.requestBody.content['application/json'].schema;
        if (requestBodySchema.$ref) {
            requestBodySchema = resolveRef(openApiDocument, requestBodySchema.$ref);
        }

        if (requestBodySchema.additionalProperties === false) {
            strictRoot = true;
        } else if (requestBodySchema.additionalProperties) {
            strictRoot = false;
        }

        if (requestBodySchema.properties) {
            const { properties, required = [] } = requestBodySchema;
            for (const [propName, propSchema] of Object.entries(properties)) {
                let schema = buildZodSchemaFromNode(openApiDocument, propSchema);

                if (!required.includes(propName)) {
                    schema = schema.optional();
                }
                shape[propName] = schema;
            }
        }
    }
    const rootSchema = z.object(shape);

    return strictRoot ? rootSchema.strict() : rootSchema;
}

/**
 * Recursively resolves JSON references ($ref) within the OpenAPI document.
 * This is crucial for building complete Zod schemas from potentially fragmented
 * OpenAPI definitions (e.g., schemas defined in 'components').
 * @param {object} doc - The full OpenAPI document.
 * @param {string} ref - The JSON reference string (e.g., '#/components/schemas/MySchema').
 * @returns {object} The resolved schema object.
 */
function resolveRef(doc, ref) {
    // Remove '#/' prefix and split the path into components.
    const parts = ref.substring(2).split('/');
    // Traverse the document object to find the referenced schema.
    return parts.reduce((acc, part) => acc[part], doc);
}

/**
 * @summary Recursively builds a Zod schema from an OpenAPI schema object.
 *
 * The OpenAPI-to-Zod bridge is the Agent OS tool-shape compiler. It must preserve
 * machine-readable schema metadata such as defaults and numeric bounds so fresh
 * agents can learn valid MCP tool calls from `tools/list` before hitting runtime
 * validation errors.
 *
 * @param {object}  doc             - The full OpenAPI document for reference resolution.
 * @param {object}  schema          - The OpenAPI schema object (or a resolved reference).
 * @param {object}  [opts]          - Optional build context.
 * @param {boolean} [opts.lenient]  - When true, `z.object(...)` nodes without a declared
 *                                    `additionalProperties` are emitted via `.passthrough()`
 *                                    so the resulting JSON Schema tolerates extra fields.
 *                                    Used for *output* schemas where implementations may
 *                                    return more fields than the OpenAPI contract declares.
 *                                    Input schemas stay strict.
 * @returns {z.ZodType} A Zod schema representing the OpenAPI schema.
 */
function buildZodSchemaFromNode(doc, schema, opts = {}) {
    const {lenient = false} = opts;

    if (schema.$ref) {
        return buildZodSchemaFromNode(doc, resolveRef(doc, schema.$ref), opts);
    }

    let zodSchema;
    if (schema.oneOf) {
        const options = schema.oneOf.map(s => buildZodSchemaFromNode(doc, s, opts));

        // Append z.null() rather than .nullable() so OpenAPI 3.0 never emits nullable without type.
        if (schema.nullable) {
            options.push(z.null());
        }

        zodSchema = z.union(options);
    } else if (schema.type === 'object') {
        const shape            = {};
        const hasProperties    = !!schema.properties;
        const hasAdditionalDef = schema.additionalProperties !== undefined;

        if (hasProperties) {
            const required = schema.required || [];
            for (const [propName, propSchema] of Object.entries(schema.properties)) {
                let propertySchema = buildZodSchemaFromNode(doc, propSchema, opts);
                if (!required.includes(propName)) {
                    propertySchema = propertySchema.optional();
                }
                shape[propName] = propertySchema;
            }
        }
        zodSchema = z.object(shape);

        // `additionalProperties: false` is part of the runtime input contract, not only
        // emitted JSON-Schema metadata. Without `.strict()`, Zod silently strips unknown
        // keys. That turns an exclusive `oneOf` object into the first matching branch and
        // can make an ambiguous request look valid after parsing.
        if (schema.additionalProperties === false && !lenient) {
            zodSchema = zodSchema.strict()
        }

        if (schema.additionalProperties) {
            let additionalSchema;
            if (schema.additionalProperties === true) {
                additionalSchema = z.any();
            } else if (typeof schema.additionalProperties === 'object') {
                additionalSchema = buildZodSchemaFromNode(doc, schema.additionalProperties, opts);
            }

            if (additionalSchema) {
                zodSchema = zodSchema.catchall(additionalSchema);
            }
        } else if (lenient) {
            // Output schemas tolerate server-side drift: emit `additionalProperties: true`
            // so strict MCP clients (e.g. GitHub Copilot) accept responses that carry
            // fields the OpenAPI contract forgot to declare.
            zodSchema = zodSchema.passthrough();
        } else if (!hasProperties && !hasAdditionalDef) {
            // Open-bag INPUT: OpenAPI declared `type: object` with no `properties` and no
            // `additionalProperties`. The absence of a declared shape is the author's
            // design signal — "caller decides the keys" (e.g. `set_instance_properties`'s
            // `properties` field, `find_instances`'s `selector`, `modify_state_provider`'s
            // `data`). Without passthrough, Zod's strict parse silently strips the entire
            // payload to `{}`, producing hollow `{success: true}` responses while the
            // worker executes `instance.set({})` — a no-op.
            zodSchema = zodSchema.passthrough();
        }
    } else if (schema.type === 'array') {
        if (schema.items) {
            zodSchema = z.array(buildZodSchemaFromNode(doc, schema.items, opts));
        } else {
            // Fallback for OpenAPI arrays declared without `items`. We use
            // z.unknown() because Zod v4's JSON Schema emitter preserves it as
            // {"type":"array","items":{}}, which strict MCP clients accept.
            zodSchema = z.array(z.unknown());
        }

        if (typeof schema.minItems === 'number') {
            zodSchema = zodSchema.min(schema.minItems)
        }

        if (typeof schema.maxItems === 'number') {
            zodSchema = zodSchema.max(schema.maxItems)
        }

        if (schema.uniqueItems === true) {
            zodSchema = zodSchema
                .refine(items => new Set(items).size === items.length, {
                    message: 'Array items must be unique.'
                })
                .meta({uniqueItems: true})
        }
    } else if (schema.type === 'string') {
        if (Array.isArray(schema.enum) && schema.enum.length > 0) {
            zodSchema = z.enum(schema.enum);
        } else {
            zodSchema = z.string();
        }
    } else if (schema.type === 'integer' || schema.type === 'number') {
        zodSchema = z.number();

        if (schema.type === 'integer') {
            zodSchema = zodSchema.int()
        }

        if (typeof schema.minimum === 'number') {
            zodSchema = zodSchema.min(schema.minimum)
        }

        if (typeof schema.maximum === 'number') {
            zodSchema = zodSchema.max(schema.maximum)
        }
    } else if (schema.type === 'boolean') {
        zodSchema = z.boolean();
    } else {
        // Catch-all for schemas without a declared type (e.g. `{}`, or an array
        // `items: {}` sentinel). Runtime validation accepts any value; z.unknown()
        // keeps the JSON Schema emission explicit enough for strict MCP clients.
        zodSchema = z.unknown();
    }

    // `z.enum()` covers string enums above. Compile boolean enums to literals so
    // runtime validation and the machine-readable `tools/list` schema preserve
    // the same constraint (notably exact-profile `lean: true` contracts).
    if (schema.type === 'boolean' && Array.isArray(schema.enum) && schema.enum.length > 0) {
        const literals = schema.enum.map(value => z.literal(value));

        zodSchema = literals.length === 1 ? literals[0] : z.union(literals);
    }

    if (schema.nullable && !schema.oneOf) {
        zodSchema = zodSchema.nullable();
    }

    if (schema.description) {
        zodSchema = zodSchema.describe(schema.description);
    }

    if (Object.hasOwn(schema, 'default')) {
        zodSchema = zodSchema.default(schema.default);
    }

    return zodSchema;
}

/**
 * @summary Lets a declared output shape also admit the structured error receipt.
 *
 * `BaseServer#formatToolResult` routes any object result carrying an `error` key to an
 * `isError: true` envelope and keeps the complete object as `structuredContent`. The declared
 * shape keeps its properties at the root, so every typed field is still checked; only its
 * `required` list moves into an `anyOf`: a result must carry either every required success
 * field, or the `error` key. A malformed success without an `error` key still fails.
 * @param {z.ZodType} successSchema The declared success shape.
 * @returns {z.ZodType}
 */
function withErrorReceipt(successSchema) {
    // Only plain object shapes can be relaxed this way (nullable or defaulted wrappers cannot)
    if (typeof successSchema.partial !== 'function') {
        return successSchema;
    }

    const required = toOpenApiJsonSchema(successSchema).required || [];

    // Nothing is required: the open object already admits an error receipt
    if (required.length === 0) {
        return successSchema;
    }

    return successSchema.partial()
        .describe(successSchema.description || '')
        .meta({anyOf: [{required}, {required: ['error']}]});
}

/**
 * Constructs a Zod schema for a tool's output based on its OpenAPI operation's
 * successful response (200, 201, or 202). This schema is used to describe the expected
 * output structure to clients.
 * @param {object} doc - The full OpenAPI document for reference resolution.
 * @param {object} operation - The OpenAPI operation object.
 * @returns {z.ZodType|null} A Zod schema for the output, or null if no schema is defined.
 */
function buildOutputZodSchema(doc, operation) {
    const response = operation.responses?.['200'] || operation.responses?.['201'] || operation.responses?.['202'];
    const schema   = response?.content?.['application/json']?.schema;
    // Every `z.object(...)` produced here is emitted with `.passthrough()` so the resulting
    // JSON Schema sets `additionalProperties: true`. This is the output-side counterpart to
    // the input-side strictness: server implementations drift faster than OpenAPI contracts,
    // and strict MCP clients (GitHub Copilot) reject any response with undeclared fields.
    const outputOpts = {lenient: true};

    if (schema) {
        let resolvedSchema = schema;
        if (schema.$ref) {
            resolvedSchema = resolveRef(doc, schema.$ref);
        }

        // The listing and `BaseServer#formatToolResult` decide the `result` wrapper independently
        // and must decide it the same way: the envelope emits an object result unwrapped and wraps
        // only a non-object. So only a DECLARED non-object type lists the wrapper.
        //
        // A schema with no top-level type is one of two things. A composition (`oneOf` / `anyOf` /
        // `allOf`) still declares its branches, so the listing keeps them: the root is an object —
        // the MCP `outputSchema` contract requires `type: 'object'` at the root — and the compiled
        // branches ride beneath it as JSON Schema (`.meta()` passes them through `toJSONSchema`
        // untouched). `oneOf` is emitted as `anyOf`: the Zod union the input side compiles it to
        // validates first-match, and branches without `required` lists would make an exclusive
        // `oneOf` reject every value that satisfies both. A bare schema promises nothing about
        // the shape and therefore cannot promise the wrapper: it lists as an open object, which
        // fits both envelopes the formatter can produce.
        if (resolvedSchema.type === undefined) {
            const composition = ['oneOf', 'anyOf', 'allOf'].find(key => Array.isArray(resolvedSchema[key]));

            let listed = z.object({}).passthrough().describe(schema.description || '');

            if (composition) {
                const branches = resolvedSchema[composition].map(branch =>
                    toOpenApiJsonSchema(buildZodSchemaFromNode(doc, branch, outputOpts))
                );

                listed = listed.meta({[composition === 'allOf' ? 'allOf' : 'anyOf']: branches});
            }

            return listed;
        }

        if (resolvedSchema.type !== 'object') {
            return z.object({ result: buildZodSchemaFromNode(doc, schema, outputOpts) })
                .passthrough()
                .describe(schema.description || '');
        }

        // An object result can also be a structured error receipt (`isError: true`): admit both.
        return withErrorReceipt(buildZodSchemaFromNode(doc, schema, outputOpts));
    }

    if (response?.content?.['text/plain']) {
        // For text/plain, we need to wrap it in an object for client compatibility
        return z.object({ result: z.string().describe(response.description || '') })
            .passthrough()
            .required();
    }

    // If no schema is found, return null to indicate its absence.
    return null;
}

export {
    buildZodSchema,
    buildOutputZodSchema,
    toOpenApiJsonSchema,
    resolveRef
};
