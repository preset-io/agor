/**
 * Auto-title heuristic — derives a short session title from a user's first
 * prompt, with no LLM call.
 *
 * Used by the daemon when a task is created, with a completion-time fallback
 * when the session still has no explicit title: cheap, synchronous, and
 * tool-agnostic (works the same for every agentic tool, since it only reads
 * the prompt text already stored on the task — see `Task.full_prompt`).
 */

import { stripPromptProvenanceBlock } from '../templates/prompt-provenance';
import { UPLOAD_ATTACHMENT_PROMPT_HEADER } from '../types/upload';

const MAX_TITLE_LENGTH = 60;

const ATTACHMENT_HEADERS = ['Attached files:', UPLOAD_ATTACHMENT_PROMPT_HEADER].map((header) =>
  header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
);

const ATTACHMENT_BLOCK_PATTERN = new RegExp(
  `(?:^|\\r?\\n\\r?\\n)(?:${ATTACHMENT_HEADERS.join('|')})\\r?\\n(?:- [^\\r\\n]*(?:\\r?\\n|$))+`
);

export function deriveTitleFromPrompt(prompt: string): string {
  // The canonical attachment block leads ordinary prompts and follows slash
  // commands; title only the user's text, or skip attachment-only prompts.
  // The server-stamped provenance block sits in the same position for the same
  // reason, and titling a session after Agor's own attestation would tell a
  // reader nothing about the work.
  const promptText = stripPromptProvenanceBlock(prompt).replace(ATTACHMENT_BLOCK_PATTERN, '');
  const collapsed = promptText.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= MAX_TITLE_LENGTH) return collapsed;

  const truncated = collapsed.slice(0, MAX_TITLE_LENGTH);
  const lastSpace = truncated.lastIndexOf(' ');
  // Only break on a word boundary if it doesn't throw away most of the
  // budget (e.g. one very long leading word) — otherwise just hard-cut.
  const cut = lastSpace > MAX_TITLE_LENGTH * 0.4 ? truncated.slice(0, lastSpace) : truncated;
  return `${cut}…`;
}
