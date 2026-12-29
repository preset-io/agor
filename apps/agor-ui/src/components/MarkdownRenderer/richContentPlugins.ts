import { cjk } from '@streamdown/cjk';
import { code } from '@streamdown/code';
import { math } from '@streamdown/math';
import { mermaid } from '@streamdown/mermaid';
import remarkAlert from 'remark-github-blockquote-alert';
import {
  type AllowedTags,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type PluginConfig,
  type StreamdownProps,
} from 'streamdown';
import { remarkLiteralTags } from './remarkLiteralTags';
import { VegaLiteRendererGate } from './VegaLiteRendererGate';

export const streamdownRichContentPlugins: PluginConfig = {
  cjk,
  code,
  math,
  mermaid,
};

/** Demo-only POC plugin set. Vega-Lite is intentionally default-off. */
export const streamdownRichContentPluginsWithVegaLite: PluginConfig = {
  ...streamdownRichContentPlugins,
  renderers: [{ language: 'vega-lite', component: VegaLiteRendererGate }],
};

/** Custom elements the renderer adds to Streamdown's sanitizer allowlist. */
export const streamdownAllowedTags: AllowedTags = { 'agor-upload': ['upload_ref', 'filename'] };

const [, sanitizeSchema] = defaultRehypePlugins.sanitize as [unknown, { tagNames: string[] }];

export const streamdownRemarkPlugins: NonNullable<StreamdownProps['remarkPlugins']> = [
  ...Object.values(defaultRemarkPlugins),
  [remarkAlert, { tagName: 'blockquote' }],
  [
    remarkLiteralTags,
    { allowedTags: [...sanitizeSchema.tagNames, ...Object.keys(streamdownAllowedTags)] },
  ],
];
