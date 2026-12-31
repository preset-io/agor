import {
  buildUploadAttachmentPrompt,
  formatUploadBytes,
  normalizeUploadMimeType,
  UPLOAD_PREVIEW_IMAGE_MIME_TYPES,
  type UploadIngressPolicy,
} from '@agor/core/types';
import { uiCount, uiLanguage, uiText } from '../../i18n';
import { formatActionError, unconfirmedMessage, withRawDetail } from '../../utils/connectionErrors';
import type { UploadedFile } from '../FileUpload';
import { UploadConnectionError } from '../FileUpload/upload';

const COMPOSER_UPLOAD_EXTENSION_MIME_TYPES = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
  ['.csv', 'text/csv'],
  ['.json', 'application/json'],
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.zip', 'application/zip'],
  ['.gz', 'application/gzip'],
  ['.tgz', 'application/gzip'],
  ['.tar', 'application/x-tar'],
]);

export const MAX_COMPOSER_UPLOAD_FILES = 10;
export const MAX_COMPOSER_UPLOAD_FILE_SIZE = 50 * 1024 * 1024;
export const MAX_COMPOSER_UPLOAD_TOTAL_SIZE = 100 * 1024 * 1024;

function pendingFilesMessage(limit: number) {
  if (uiLanguage === 'en' && limit === 1) return 'Composer supports up to 1 pending file';
  return uiText(
    'Composer supports up to {0} pending files',
    uiLanguage === 'pl' ? uiCount('file', limit) : limit
  );
}

export const MAX_COMPOSER_UPLOAD_FILES_MESSAGE = pendingFilesMessage(MAX_COMPOSER_UPLOAD_FILES);

export type ComposerAttachmentStatus = 'pending' | 'uploading' | 'uploaded' | 'failed';

export interface ComposerAttachment {
  id: string;
  file: File;
  previewUrl?: string;
  status: ComposerAttachmentStatus;
  uploadedFile?: UploadedFile;
  error?: string;
}

export interface ComposerFileRejection {
  file: File;
  code: 'file-size' | 'file-count' | 'total-size';
  reason: string;
}

function inferComposerUploadMimeType(file: File): string {
  const normalizedMime = normalizeUploadMimeType(file.type);
  if (normalizedMime) return normalizedMime;

  const normalizedName = file.name.toLowerCase();
  const matchingExtension = Array.from(COMPOSER_UPLOAD_EXTENSION_MIME_TYPES.keys())
    .sort((a, b) => b.length - a.length)
    .find((extension) => normalizedName.endsWith(extension));

  return matchingExtension
    ? (COMPOSER_UPLOAD_EXTENSION_MIME_TYPES.get(matchingExtension) ?? '')
    : '';
}

function normalizeComposerUploadFile(file: File): File {
  const inferredMime = inferComposerUploadMimeType(file);
  const normalizedMime = normalizeUploadMimeType(file.type);

  if (!inferredMime || normalizedMime) return file;

  // Browser drag/drop and clipboard APIs can leave File.type empty even for
  // common extensions. Give FormData the inferred MIME so image previews and
  // the agent-facing attachment description match what the composer showed.
  return new File([file], file.name, { type: inferredMime, lastModified: file.lastModified });
}

export function isPreviewableComposerImage(file: File): boolean {
  return UPLOAD_PREVIEW_IMAGE_MIME_TYPES.has(inferComposerUploadMimeType(file));
}

// Localize only the display value, never the attachment prompt sent to the agent.
function displayUploadBytes(bytes: number) {
  const size = formatUploadBytes(bytes);
  return uiLanguage === 'pl' ? size.replace('.', ',') : size;
}

export function validateComposerFileIntake(
  files: File[],
  currentAttachments: ComposerAttachment[] = [],
  policy: UploadIngressPolicy = {
    maxFileBytes: MAX_COMPOSER_UPLOAD_FILE_SIZE,
    maxTotalBytes: MAX_COMPOSER_UPLOAD_TOTAL_SIZE,
    maxFiles: MAX_COMPOSER_UPLOAD_FILES,
  }
): { acceptedFiles: File[]; rejections: ComposerFileRejection[] } {
  const rejections: ComposerFileRejection[] = [];
  const currentUploadBatch = currentAttachments.filter(
    (attachment) => attachment.status !== 'uploaded'
  );
  let totalSize = currentUploadBatch.reduce((sum, attachment) => sum + attachment.file.size, 0);
  const candidates: File[] = [];

  for (const file of files) {
    // Any file type is accepted; the daemon enforces the same size and count
    // limits and serves non-image content back only as an attachment.
    if (file.size > policy.maxFileBytes) {
      rejections.push({
        file,
        code: 'file-size',
        reason: uiText(
          'File is {0}; the per-file limit is {1}',
          displayUploadBytes(file.size),
          displayUploadBytes(policy.maxFileBytes)
        ),
      });
      continue;
    }

    candidates.push(normalizeComposerUploadFile(file));
  }

  if (currentUploadBatch.length + candidates.length > policy.maxFiles) {
    const filesMessage = pendingFilesMessage(policy.maxFiles);
    rejections.push(
      ...candidates.map(
        (file): ComposerFileRejection => ({
          file,
          code: 'file-count',
          reason: filesMessage,
        })
      )
    );
    return { acceptedFiles: [], rejections };
  }

  const acceptedFiles: File[] = [];
  for (const file of candidates) {
    if (totalSize + file.size > policy.maxTotalBytes) {
      rejections.push({
        file,
        code: 'total-size',
        reason: uiText(
          'Selected files exceed the {0} combined upload limit',
          displayUploadBytes(policy.maxTotalBytes)
        ),
      });
      continue;
    }

    acceptedFiles.push(file);
    totalSize += file.size;
  }

  return { acceptedFiles, rejections };
}

export function summarizeComposerFileRejections(rejections: ComposerFileRejection[]): string {
  if (rejections.length === 0) return '';

  const first = rejections.find((rejection) => rejection.code === 'file-count') ?? rejections[0];
  const suffix = rejections.length > 1 ? ` (+${uiText('{0} more', rejections.length - 1)})` : '';
  return `${first.file.name}: ${first.reason}${suffix}`;
}

export function isBlockingComposerAttachment(attachment: ComposerAttachment): boolean {
  return attachment.status === 'failed';
}

/** Thrown when a send is refused because an attachment didn't upload; its message is already user copy. */
export class BlockingAttachmentError extends Error {
  constructor(attachment: ComposerAttachment) {
    const reason = attachment.error?.trim();
    super(
      uiText(
        "Couldn't send, because {0} didn't upload{1}. Remove it, then send again.",
        attachment.file.name,
        reason ? ` (${reason})` : ''
      )
    );
    this.name = 'BlockingAttachmentError';
  }
}

/** Composer uploads don't notify the agent, so repeating one only stages another copy. */
export function formatComposerUploadError(files: File[], error: unknown): string {
  const action =
    files.length === 1 ? uiText('upload {0}', files[0].name) : uiText('upload the files');
  return error instanceof UploadConnectionError
    ? withRawDetail(unconfirmedMessage(action, { idempotent: true }), error)
    : formatActionError(action, error, { idempotent: true });
}

export function getComposerAttachmentFailureMessage(attachment: ComposerAttachment): string {
  return `${attachment.file.name}: ${attachment.error?.trim() || uiText('Upload failed')}`;
}

export interface ComposerPromptValueSource {
  promptHandle?: { getValue: () => string } | null;
  inputValueRefValue?: string;
  sendStartValue: string;
}

export function getLatestComposerPromptText({
  promptHandle,
  inputValueRefValue,
  sendStartValue,
}: ComposerPromptValueSource): string {
  return promptHandle?.getValue() ?? inputValueRefValue ?? sendStartValue;
}

export interface PromptAttachment {
  ref: string;
  filename: string;
  mimeType: string;
  size: number;
}

export function buildPromptWithAttachments(text: string, attachments: PromptAttachment[]): string {
  return buildUploadAttachmentPrompt(text, attachments);
}
