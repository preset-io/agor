import { UploadOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type React from 'react';
import { uiText } from '../../i18n';
import { LOST_CONNECTION_TOOLTIP } from '../../utils/connectionErrors';
import { FileUploadButton } from '../FileUpload';

interface SessionUploadControlsProps {
  connectionDisabled: boolean;
  composerAttachmentUploading: boolean;
  onAttachFiles: () => void;
  onOpenAdvancedUpload: () => void;
}

export const SessionUploadControls: React.FC<SessionUploadControlsProps> = ({
  connectionDisabled,
  composerAttachmentUploading,
  onAttachFiles,
  onOpenAdvancedUpload,
}) => {
  const uploadDisabled = connectionDisabled || composerAttachmentUploading;

  return (
    <>
      <Tooltip
        title={
          connectionDisabled
            ? LOST_CONNECTION_TOOLTIP
            : composerAttachmentUploading
              ? uiText('Uploading files…')
              : uiText('Attach files')
        }
      >
        <FileUploadButton
          onClick={onAttachFiles}
          disabled={uploadDisabled}
          title={uiText('Attach files')}
        />
      </Tooltip>
      <Tooltip
        title={
          connectionDisabled
            ? LOST_CONNECTION_TOOLTIP
            : composerAttachmentUploading
              ? uiText('Uploading files…')
              : uiText('Advanced upload')
        }
      >
        <Button
          aria-label={uiText('Advanced upload')}
          icon={<UploadOutlined />}
          onClick={onOpenAdvancedUpload}
          disabled={uploadDisabled}
          title={uiText('Advanced upload')}
        />
      </Tooltip>
    </>
  );
};
