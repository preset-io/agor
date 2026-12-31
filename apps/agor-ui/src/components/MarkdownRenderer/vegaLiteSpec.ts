import { uiLocale, uiText } from '../../i18n';

const MAX_SPEC_BYTES = 100_000;
const MAX_DEPTH = 32;
const MAX_NODES = 10_000;
const MAX_ARRAY_ITEMS = 2_000;
const MAX_DIMENSION = 2_000;
const MAX_FIELD_NAME_LENGTH = 256;
const MAX_LABEL_LENGTH = 500;
const MAX_DATA_STRING_LENGTH = 10_000;

const TOP_LEVEL_KEYS = new Set([
  '$schema',
  'data',
  'description',
  'encoding',
  'height',
  'mark',
  'title',
  'width',
]);
const MARK_TYPES = new Set([
  'arc',
  'area',
  'bar',
  'circle',
  'line',
  'point',
  'rect',
  'rule',
  'square',
  'tick',
]);
const ENCODING_CHANNELS = new Set([
  'color',
  'detail',
  'fill',
  'opacity',
  'order',
  'radius',
  'radius2',
  'shape',
  'size',
  'stroke',
  'theta',
  'theta2',
  'x',
  'x2',
  'y',
  'y2',
]);
const CHANNEL_KEYS = new Set([
  'aggregate',
  'axis',
  'bin',
  'field',
  'legend',
  'sort',
  'stack',
  'title',
  'type',
]);
const FIELD_TYPES = new Set(['nominal', 'ordinal', 'quantitative', 'temporal']);
const DATA_KEYS = new Set(['values']);
const SORT_VALUES = new Set<unknown>(['ascending', 'descending', null]);
const STACK_VALUES = new Set<unknown>(['zero', 'normalize', 'center', null]);
const AGGREGATES = new Set([
  'average',
  'count',
  'distinct',
  'max',
  'mean',
  'median',
  'min',
  'missing',
  'q1',
  'q3',
  'stdev',
  'stdevp',
  'sum',
  'valid',
  'variance',
  'variancep',
]);

export interface ParsedVegaLiteSpec {
  description: string;
  spec: Record<string, unknown>;
}

export class VegaLiteSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VegaLiteSpecError';
  }
}

/**
 * Parse the deliberately constrained Vega-Lite subset used in conversations.
 *
 * This is an explicit allowlist, not a partial Vega-Lite denylist. The POC
 * accepts one bounded unit chart over inline primitive rows and deliberately
 * excludes authored transforms, composition, configuration, expressions, and
 * mark geometry. Unreviewed Vega-Lite features remain ordinary source code.
 */
export function parseVegaLiteSpec(source: string): ParsedVegaLiteSpec {
  const byteLength = new TextEncoder().encode(source).byteLength;
  if (byteLength > MAX_SPEC_BYTES) {
    throw new VegaLiteSpecError(
      uiText(
        'Spec is too large ({0} bytes; maximum is {1}).',
        byteLength.toLocaleString(uiLocale),
        MAX_SPEC_BYTES.toLocaleString(uiLocale)
      )
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    const detail = error instanceof Error ? error.message : uiText('invalid JSON');
    throw new VegaLiteSpecError(uiText('Could not parse the Vega-Lite JSON: {0}', detail));
  }

  if (!isRecord(parsed)) {
    throw new VegaLiteSpecError(uiText('A Vega-Lite spec must be a JSON object.'));
  }

  const state = { nodes: 0 };
  inspectValue(parsed, '$', 0, state);
  validateSupportedUnitSpec(parsed);

  const description =
    typeof parsed.description === 'string' && parsed.description.trim()
      ? parsed.description.trim()
      : uiText('Vega-Lite data visualization');

  return {
    description,
    spec: parsed.description ? parsed : { ...parsed, description },
  };
}

function inspectValue(value: unknown, path: string, depth: number, state: { nodes: number }): void {
  state.nodes += 1;
  if (state.nodes > MAX_NODES) {
    throw new VegaLiteSpecError(
      uiText('Spec is too complex (more than {0} values).', MAX_NODES.toLocaleString(uiLocale))
    );
  }
  if (depth > MAX_DEPTH) {
    throw new VegaLiteSpecError(uiText('Spec is nested too deeply near {0}.', path));
  }

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) {
      throw new VegaLiteSpecError(
        uiText(
          '{0} has {1} items; the maximum is {2}.',
          path,
          value.length.toLocaleString(uiLocale),
          MAX_ARRAY_ITEMS.toLocaleString(uiLocale)
        )
      );
    }
    value.forEach((item, index) => {
      inspectValue(item, `${path}[${index}]`, depth + 1, state);
    });
    return;
  }

  if (!isRecord(value)) return;

  for (const [key, child] of Object.entries(value)) {
    inspectValue(child, `${path}.${key}`, depth + 1, state);
  }
}

function validateSupportedUnitSpec(spec: Record<string, unknown>): void {
  rejectUnknownKeys(spec, TOP_LEVEL_KEYS, '$');

  if (
    spec.$schema !== undefined &&
    spec.$schema !== 'https://vega.github.io/schema/vega-lite/v6.json'
  ) {
    throw new VegaLiteSpecError(
      uiText('$.$schema must identify the supported Vega-Lite v6 schema.')
    );
  }
  validateOptionalText(spec.description, '$.description');
  validateOptionalText(spec.title, '$.title');

  if (!Object.hasOwn(spec, 'width') || !Object.hasOwn(spec, 'height')) {
    throw new VegaLiteSpecError(
      uiText('$.width and $.height are required for a bounded unit chart.')
    );
  }
  validateDimension(spec.width, '$.width', true);
  validateDimension(spec.height, '$.height', false);
  validateInlineData(spec.data);
  validateMark(spec.mark);
  validateEncoding(spec.encoding);
}

function validateDimension(value: unknown, path: string, allowContainer: boolean): void {
  const isBoundedNumber =
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DIMENSION;
  if (isBoundedNumber || (allowContainer && value === 'container')) return;

  throw new VegaLiteSpecError(
    uiText(
      '{0} must be {1}a finite nonnegative number no greater than {2} pixels; numeric strings, step sizing, and other objects are not allowed.',
      path,
      allowContainer ? uiText('"container" or ') : '',
      MAX_DIMENSION.toLocaleString(uiLocale)
    )
  );
}

function validateInlineData(value: unknown): void {
  if (!isRecord(value)) {
    throw new VegaLiteSpecError(uiText('$.data must be an object containing inline values.'));
  }
  rejectUnknownKeys(value, DATA_KEYS, '$.data');
  if (!Array.isArray(value.values)) {
    throw new VegaLiteSpecError(uiText('$.data.values must be an array of inline rows.'));
  }

  value.values.forEach((row, rowIndex) => {
    validateInlineRow(row, `$.data.values[${rowIndex}]`);
  });
}

function validateInlineRow(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw new VegaLiteSpecError(uiText('{0} must be an object with primitive field values.', path));
  }

  for (const [field, fieldValue] of Object.entries(value)) {
    if (!field || field.length > MAX_FIELD_NAME_LENGTH) {
      throw new VegaLiteSpecError(
        uiText('{0} contains an invalid or overly long field name.', path)
      );
    }
    const isPrimitive =
      fieldValue === null || ['boolean', 'number', 'string'].includes(typeof fieldValue);
    if (!isPrimitive || (typeof fieldValue === 'number' && !Number.isFinite(fieldValue))) {
      throw new VegaLiteSpecError(uiText('{0}.{1} must be a finite JSON primitive.', path, field));
    }
    if (typeof fieldValue === 'string' && fieldValue.length > MAX_DATA_STRING_LENGTH) {
      throw new VegaLiteSpecError(uiText('{0}.{1} is too long.', path, field));
    }
  }
}

function validateMark(value: unknown): void {
  if (typeof value !== 'string' || !MARK_TYPES.has(value)) {
    throw new VegaLiteSpecError(
      uiText(
        '$.mark must be one of the supported static mark names; authored mark geometry is not allowed.'
      )
    );
  }
}

function validateEncoding(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new VegaLiteSpecError(
      uiText('$.encoding must contain at least one supported field channel.')
    );
  }

  rejectUnknownKeys(value, ENCODING_CHANNELS, '$.encoding');
  for (const [channel, definition] of Object.entries(value)) {
    validateChannelDefinition(definition, `$.encoding.${channel}`);
  }
}

function validateChannelDefinition(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw new VegaLiteSpecError(uiText('{0} must be a field definition object.', path));
  }
  rejectUnknownKeys(value, CHANNEL_KEYS, path);

  const field = value.field;
  const hasAuthoredField = Object.hasOwn(value, 'field');
  const hasField = typeof field === 'string' && field.length > 0;
  const isCount = value.aggregate === 'count';
  if ((hasAuthoredField && !hasField) || (!hasAuthoredField && !isCount)) {
    throw new VegaLiteSpecError(uiText('{0}.field must name an inline-data field.', path));
  }
  if (hasField && field.length > MAX_FIELD_NAME_LENGTH) {
    throw new VegaLiteSpecError(uiText('{0}.field is too long.', path));
  }
  if (typeof value.type !== 'string' || !FIELD_TYPES.has(value.type)) {
    throw new VegaLiteSpecError(
      uiText('{0}.type must be nominal, ordinal, quantitative, or temporal.', path)
    );
  }
  if (value.aggregate !== undefined) {
    if (typeof value.aggregate !== 'string' || !AGGREGATES.has(value.aggregate)) {
      throw new VegaLiteSpecError(uiText('{0}.aggregate is not supported.', path));
    }
  }
  if (value.bin !== undefined && typeof value.bin !== 'boolean') {
    throw new VegaLiteSpecError(uiText('{0}.bin must be a boolean.', path));
  }
  if (value.sort !== undefined && !SORT_VALUES.has(value.sort)) {
    throw new VegaLiteSpecError(uiText('{0}.sort must be ascending, descending, or null.', path));
  }
  if (value.stack !== undefined && !STACK_VALUES.has(value.stack)) {
    throw new VegaLiteSpecError(uiText('{0}.stack is not supported.', path));
  }
  for (const key of ['axis', 'legend']) {
    if (value[key] !== undefined && value[key] !== null) {
      throw new VegaLiteSpecError(
        uiText('{0}.{1} may only be null; authored guide configuration is not allowed.', path, key)
      );
    }
  }
  validateOptionalText(value.title, `${path}.title`, true);
}

function validateOptionalText(value: unknown, path: string, allowNull = false): void {
  if (value === undefined || (allowNull && value === null)) return;
  if (typeof value !== 'string' || value.length > MAX_LABEL_LENGTH) {
    throw new VegaLiteSpecError(
      uiText('{0} must be a string no longer than {1} characters.', path, MAX_LABEL_LENGTH)
    );
  }
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  path: string
): void {
  const unknownKey = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unknownKey) {
    throw new VegaLiteSpecError(
      uiText(
        '{0}.{1} is outside the supported static unit-chart subset and will remain ordinary source code.',
        path,
        unknownKey
      )
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
