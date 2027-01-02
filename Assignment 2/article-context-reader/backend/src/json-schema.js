// A small JSON Schema validator (no dependencies) for the keywords our schemas use:
//   type (incl. lists, "integer", "null"), enum, required, properties, additionalProperties:false,
//   items, minItems/maxItems, minLength/maxLength, pattern, minimum/maximum.
//
// Error messages describe the RULE and never echo the value, because values come from article text
// and these messages are logged and sent back to the model as feedback.

const SOFT_KEYWORDS = new Set(['maxLength', 'maxItems']); // "too long": warn and clamp, don't retry

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const matchesType = (v, t) => {
  if (t === 'integer') return Number.isInteger(v);
  if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
  return typeOf(v) === t;
};

function walk(value, schema, path, out) {
  if (!schema || typeof schema !== 'object') return;
  const add = (keyword, message) => out.push({ path, keyword, message, soft: SOFT_KEYWORDS.has(keyword) });

  if (schema.type !== undefined) {
    const types = [].concat(schema.type);
    if (!types.some((t) => matchesType(value, t))) return add('type', `must be ${types.join(' or ')} (got ${typeOf(value)})`);
  }
  if (schema.enum && !schema.enum.includes(value)) add('enum', `must be one of: ${schema.enum.join(', ')}`);

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) add('minLength', `must have at least ${schema.minLength} character(s)`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) add('maxLength', `must have at most ${schema.maxLength} characters (got ${value.length})`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) add('pattern', schema['x-pattern-message'] ?? 'has an invalid format');
  } else if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) add('minimum', `must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) add('maximum', `must be at most ${schema.maximum}`);
  } else if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) add('minItems', `must have at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) add('maxItems', `must have at most ${schema.maxItems} items (got ${value.length})`);
    if (schema.items) value.forEach((item, i) => walk(item, schema.items, `${path}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    for (const key of schema.required || []) {
      if (value[key] === undefined) out.push({ path: `${path}.${key}`, keyword: 'required', message: 'required property is missing', soft: false });
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (value[key] !== undefined) walk(value[key], sub, `${path}.${key}`, out);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in (schema.properties || {}))) out.push({ path: `${path}.${key}`, keyword: 'additionalProperties', message: 'unexpected property', soft: false });
      }
    }
  }
}

/** → { errors (hard: retry), warnings (soft: log + clamp) } */
export function validateSchema(value, schema) {
  const all = [];
  walk(value, schema, '$', all);
  return { errors: all.filter((e) => !e.soft), warnings: all.filter((e) => e.soft) };
}

export const describeIssues = (issues, max = 8) => {
  const lines = issues.slice(0, max).map((e) => `${e.path}: ${e.message}`);
  if (issues.length > max) lines.push(`…and ${issues.length - max} more`);
  return lines;
};

/** Feedback appended to the prompt when an answer is rejected, so the retry knows exactly what to fix. */
export function buildValidationFeedback(errors) {
  return `Your previous answer was rejected by automatic validation:\n${describeIssues(errors).map((l) => `- ${l}`).join('\n')}\nAnswer again with a corrected JSON object that satisfies every rule. Do not change the facts: only fix these format problems.`;
}
