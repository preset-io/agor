import {
  type AgenticToolPresetID,
  isAgenticToolName,
  normalizeAgenticToolDefaultConfigurationReference,
  type PersistedScheduleAgenticToolConfig,
  type ScheduleAgenticToolConfig,
  WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION,
} from '../types';

const LEGACY_WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION = '___workspace_default___';
const SOURCE_FIELDS = new Set([
  'agentic_tool',
  'preset_id',
  'configuration_reference',
  'context_files',
  'execution_policy',
]);

export class InvalidScheduleAgenticToolConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidScheduleAgenticToolConfigError';
  }
}

export function normalizeScheduleAgenticToolDefaultReference(reference: string) {
  return (
    normalizeAgenticToolDefaultConfigurationReference(reference) ??
    (reference === LEGACY_WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION
      ? WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION
      : undefined)
  );
}

function validateExecutionPolicy(config: PersistedScheduleAgenticToolConfig): void {
  if (
    config.execution_policy !== undefined &&
    config.execution_policy !== 'serial_deadline_v1' &&
    config.execution_policy !== 'legacy'
  ) {
    throw new InvalidScheduleAgenticToolConfigError(
      `Unsupported schedule execution_policy: ${String(config.execution_policy)}`
    );
  }
}

function hasDefinedInlineFields(config: PersistedScheduleAgenticToolConfig): boolean {
  return Object.entries(config).some(
    ([key, value]) => !SOURCE_FIELDS.has(key) && value !== undefined
  );
}

/** Normalize a stored materialized snapshot while preserving its selected source. */
export function normalizePersistedScheduleAgenticToolConfig(
  config: PersistedScheduleAgenticToolConfig
): PersistedScheduleAgenticToolConfig & {
  agentic_tool: ScheduleAgenticToolConfig['agentic_tool'];
} {
  validateExecutionPolicy(config);
  if (!isAgenticToolName(config.agentic_tool)) {
    throw new InvalidScheduleAgenticToolConfigError(
      `Removed or unsupported schedule agentic tool: ${String(config.agentic_tool)}`
    );
  }
  const normalizedReference = config.configuration_reference
    ? normalizeScheduleAgenticToolDefaultReference(config.configuration_reference)
    : undefined;
  if (config.configuration_reference && !normalizedReference) {
    throw new InvalidScheduleAgenticToolConfigError(
      `Invalid default configuration reference: ${String(config.configuration_reference)}`
    );
  }
  const normalizedPresetReference = config.preset_id
    ? normalizeScheduleAgenticToolDefaultReference(config.preset_id)
    : undefined;
  const configurationReference = normalizedReference ?? normalizedPresetReference;
  const { preset_id: _presetId, ...snapshot } = config;
  return {
    ...(configurationReference ? snapshot : config),
    agentic_tool: config.agentic_tool,
    ...(configurationReference ? { configuration_reference: configurationReference } : {}),
  };
}

/** Canonicalize and enforce the exactly-one-source schedule configuration contract. */
export function normalizeScheduleAgenticToolConfig(
  config: PersistedScheduleAgenticToolConfig
): ScheduleAgenticToolConfig {
  validateExecutionPolicy(config);
  if (!isAgenticToolName(config.agentic_tool)) {
    throw new InvalidScheduleAgenticToolConfigError(
      `Removed or unsupported schedule agentic tool: ${String(config.agentic_tool)}`
    );
  }
  const hasReference = config.configuration_reference !== undefined;
  const hasPreset = config.preset_id !== undefined;
  const hasInline = hasDefinedInlineFields(config);

  if (hasReference) {
    if (hasPreset || hasInline) {
      throw new InvalidScheduleAgenticToolConfigError(
        'Default-backed schedules cannot contain a preset or inline overrides'
      );
    }
    const reference = normalizeScheduleAgenticToolDefaultReference(
      config.configuration_reference as string
    );
    if (!reference) {
      throw new InvalidScheduleAgenticToolConfigError(
        `Invalid default configuration reference: ${String(config.configuration_reference)}`
      );
    }
    return {
      agentic_tool: config.agentic_tool,
      ...(config.execution_policy !== undefined
        ? { execution_policy: config.execution_policy }
        : {}),
      configuration_reference: reference,
      ...(config.context_files !== undefined ? { context_files: config.context_files } : {}),
    };
  }

  if (!hasPreset) {
    return {
      agentic_tool: config.agentic_tool,
      ...(config.execution_policy !== undefined
        ? { execution_policy: config.execution_policy }
        : {}),
      ...(config.context_files !== undefined ? { context_files: config.context_files } : {}),
      ...(config.permission_mode !== undefined ? { permission_mode: config.permission_mode } : {}),
      ...(config.model_config !== undefined ? { model_config: config.model_config } : {}),
      ...(config.codex_sandbox_mode !== undefined
        ? { codex_sandbox_mode: config.codex_sandbox_mode }
        : {}),
      ...(config.codex_approval_policy !== undefined
        ? { codex_approval_policy: config.codex_approval_policy }
        : {}),
      ...(config.codex_network_access !== undefined
        ? { codex_network_access: config.codex_network_access }
        : {}),
      ...(config.codex_include_plugins !== undefined
        ? { codex_include_plugins: config.codex_include_plugins }
        : {}),
    };
  }
  if (hasInline) {
    throw new InvalidScheduleAgenticToolConfigError(
      'Preset-backed schedules cannot contain inline overrides'
    );
  }
  const reference = normalizeScheduleAgenticToolDefaultReference(config.preset_id as string);
  if (!reference) {
    return {
      agentic_tool: config.agentic_tool,
      ...(config.execution_policy !== undefined
        ? { execution_policy: config.execution_policy }
        : {}),
      preset_id: config.preset_id as AgenticToolPresetID,
      ...(config.context_files !== undefined ? { context_files: config.context_files } : {}),
    };
  }
  return {
    agentic_tool: config.agentic_tool,
    ...(config.execution_policy !== undefined ? { execution_policy: config.execution_policy } : {}),
    configuration_reference: reference,
    ...(config.context_files !== undefined ? { context_files: config.context_files } : {}),
  };
}
