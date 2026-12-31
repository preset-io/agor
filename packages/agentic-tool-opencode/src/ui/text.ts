// Standalone consumers without the host UI's formatter keep the English source.
export type OpenCodeText = (source: string, ...values: string[]) => string;
export const englishText: OpenCodeText = (source, ...values) =>
  source.replace(/\{(\d+)\}/g, (token, index) => values[Number(index)] ?? token);
