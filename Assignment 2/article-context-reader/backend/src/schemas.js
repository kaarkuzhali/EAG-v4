// The contracts. One place defines what the model must produce, what the API returns, and the limits.
//
//   FINAL_OUTPUT_SCHEMA  what the model must return for the summary (validated, then sent to providers
//                        with validation-only keywords stripped, see toProviderSchema)
//   NOTES_OUTPUT_SCHEMA  what the model must return for each section of a long article
//   RESULT_SCHEMA        what this backend returns to the extension (and what GET /api/schema serves)
//
// Hard violations (wrong type, missing field, bad enum, empty summary) cause a retry with feedback.
// "Soft" violations (maxLength / maxItems: too long) only produce a warning: the sanitiser clamps them.

export const CONTEXT_KINDS = ['person', 'organization', 'term', 'event', 'place', 'background'];
export const CONFIDENCE_LEVELS = ['high', 'medium', 'low'];

export const LIMITS = {
  overview: 1500, keyPoint: 400, keyPoints: 10,
  contextItems: 8, term: 120, explanation: 700, note: 300, wikiTitle: 200,
  caveat: 300, caveats: 6,
  sectionNote: 500, sectionNotes: 15, entities: 15, entityName: 120, entityDescription: 250,
};

const kindProp = { type: 'string', enum: CONTEXT_KINDS };

export const FINAL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    overview: {
      type: 'string', minLength: 1, maxLength: LIMITS.overview, pattern: '\\S', 'x-pattern-message': 'must contain visible text, not only whitespace',
      description: '2–4 sentences on what the article says. Article content only.',
    },
    key_points: {
      type: 'array', minItems: 1, maxItems: LIMITS.keyPoints,
      items: { type: 'string', minLength: 1, maxLength: LIMITS.keyPoint },
      description: '3–8 distinct points from the article, most important first. Do not repeat the overview.',
    },
    context: {
      type: 'array', maxItems: LIMITS.contextItems,
      description: 'Up to 8 background items that help a reader. Not from the article itself.',
      items: {
        type: 'object',
        properties: {
          term: { type: 'string', minLength: 1, maxLength: LIMITS.term, description: 'Name of the person, term, event, etc.' },
          kind: kindProp,
          explanation: { type: 'string', minLength: 1, maxLength: LIMITS.explanation, description: '1–3 sentences of background. Must not restate claims made in the article.' },
          confidence: { type: 'string', enum: CONFIDENCE_LEVELS },
          uncertainty_note: { type: 'string', maxLength: LIMITS.note, description: 'Required when confidence is not "high": what you are unsure about.' },
          wikipedia_title: { type: 'string', maxLength: LIMITS.wikiTitle, description: 'Exact English Wikipedia article title, only if you are confident it exists.' },
        },
        required: ['term', 'kind', 'explanation', 'confidence'],
      },
    },
    caveats: {
      type: 'array', maxItems: LIMITS.caveats,
      items: { type: 'string', maxLength: LIMITS.caveat },
      description: 'Short notes on limits of the article or of this summary. May be empty.',
    },
  },
  required: ['overview', 'key_points', 'context', 'caveats'],
};

export const NOTES_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    notes: {
      type: 'array', maxItems: LIMITS.sectionNotes,
      items: { type: 'string', minLength: 1, maxLength: LIMITS.sectionNote },
      description: 'Up to 12 self-contained factual statements of what this section says, in order.',
    },
    entities: {
      type: 'array', maxItems: LIMITS.entities,
      description: 'Up to 12 people, organisations, terms, events or places in this section worth explaining.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: LIMITS.entityName },
          kind: kindProp,
          how_article_describes_it: { type: 'string', maxLength: LIMITS.entityDescription },
        },
        required: ['name', 'kind'],
      },
    },
  },
  required: ['notes', 'entities'],
};

const referenceSchema = {
  type: ['object', 'null'],
  description: 'A verified reference, or null when none could be verified.',
  properties: {
    source: { type: 'string' },
    title: { type: 'string' },
    url: { type: 'string', pattern: '^https://', 'x-pattern-message': 'must be an https:// URL' },
    excerpt: { type: 'string' },
  },
  required: ['source', 'title', 'url', 'excerpt'],
  additionalProperties: false,
};

export const RESULT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'ArticleContextResult',
  description: 'The result returned by POST /api/summarize and, with "type":"result", by the final event of POST /api/summarize/stream.',
  type: 'object',
  properties: {
    summary: {
      type: 'object',
      description: 'ONLY what the article itself says.',
      properties: {
        overview: { type: 'string', minLength: 1, maxLength: LIMITS.overview },
        keyPoints: { type: 'array', maxItems: LIMITS.keyPoints, items: { type: 'string', minLength: 1, maxLength: LIMITS.keyPoint } },
      },
      required: ['overview', 'keyPoints'],
      additionalProperties: false,
    },
    context: {
      type: 'array', maxItems: LIMITS.contextItems,
      description: 'Background added by the model, NOT from the article. Each item carries its own confidence and reference status.',
      items: {
        type: 'object',
        properties: {
          term: { type: 'string', minLength: 1, maxLength: LIMITS.term },
          kind: kindProp,
          explanation: { type: 'string', minLength: 1, maxLength: LIMITS.explanation },
          confidence: { type: 'string', enum: CONFIDENCE_LEVELS },
          uncertaintyNote: { type: 'string', maxLength: LIMITS.note },
          reference: referenceSchema,
        },
        required: ['term', 'kind', 'explanation', 'confidence', 'uncertaintyNote', 'reference'],
        additionalProperties: false,
      },
    },
    caveats: { type: 'array', items: { type: 'string', minLength: 1 } },
    meta: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        chunks: { type: 'integer', minimum: 1 },
        truncated: { type: 'boolean' },
        charsReceived: { type: 'integer', minimum: 0 },
        charsAnalysed: { type: 'integer', minimum: 0 },
        referencesChecked: { type: 'boolean' },
        validationRetries: { type: 'integer', minimum: 0, description: 'Extra model calls made because an answer failed validation.' },
      },
      required: ['model', 'chunks', 'truncated', 'charsReceived', 'charsAnalysed', 'referencesChecked', 'validationRetries'],
      additionalProperties: false,
    },
  },
  required: ['summary', 'context', 'caveats', 'meta'],
  additionalProperties: false,
};

/**
 * Providers only understand a subset of JSON Schema (OpenAI strict mode and Gemini reject some keywords),
 * so the schema sent to the model keeps structure, enums and descriptions, and drops validation-only keywords.
 * We enforce those ourselves after the answer arrives.
 */
const VALIDATION_ONLY = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'pattern', '$schema', '$id', 'title']);
export function toProviderSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toProviderSchema);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !VALIDATION_ONLY.has(key) && !key.startsWith('x-'))
      .map(([key, value]) => [key, key === 'properties' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toProviderSchema(v)])) : toProviderSchema(value)]),
  );
}
