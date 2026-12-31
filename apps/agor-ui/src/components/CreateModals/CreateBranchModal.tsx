import { useEffect, useRef, useState } from 'react';
import type { BranchStorageConfig } from '@/utils/branchStorage';
import { uiText } from '../../i18n';
import { useAgorStore } from '../../store/agorStore';
import { selectBoardById, selectRepoById } from '../../store/selectors';
import type { BranchTabConfig } from '../CreateDialog/tabs/BranchTab';
import { BranchTab } from '../CreateDialog/tabs/BranchTab';
import { CreateModalShell } from './CreateModalShell';

const PURPOSE = (
  <>
    {uiText('A branch (built on')}{' '}
    <a href="https://git-scm.com/docs/git-branch" target="_blank" rel="noopener noreferrer">
      {uiText('git branches')}
    </a>
    {uiText(
      ") is an isolated place in the filesystem where one or more coding sessions take place. In Agor they're generally ephemeral and follow the lifecycle of a given feature."
    )}
  </>
);

export interface CreateBranchModalProps {
  open: boolean;
  onClose: () => void;
  /** Render edge-to-edge (mobile). */
  fullScreen?: boolean;
  /** The board currently open; viewport-centre placement only applies to it. */
  currentBoardId?: string;
  /** Board pre-selected in the form (current board, else accessible main board). */
  defaultBoardId?: string;
  defaultPosition?: { x: number; y: number };
  onCreateBranch: (config: BranchTabConfig) => void | Promise<void>;
  branchStorageConfig?: BranchStorageConfig;
}

/** Standalone "New branch" modal. Board placement is a field within the form. */
export const CreateBranchModal: React.FC<CreateBranchModalProps> = ({
  open,
  onClose,
  fullScreen,
  currentBoardId,
  defaultBoardId,
  defaultPosition,
  onCreateBranch,
  branchStorageConfig,
}) => {
  const repoById = useAgorStore(selectRepoById);
  const boardById = useAgorStore(selectBoardById);
  const [isValid, setIsValid] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const formRef = useRef<(() => Promise<BranchTabConfig | null>) | null>(null);

  useEffect(() => {
    if (!open) {
      setIsValid(false);
      setIsSubmitting(false);
      setSubmitError(null);
    }
  }, [open]);

  const handleSubmit = async () => {
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const config = await formRef.current?.();
      if (config) {
        await onCreateBranch(config);
        onClose();
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <CreateModalShell
      open={open}
      title={uiText('New branch')}
      description={PURPOSE}
      submitLabel={uiText('Create branch')}
      onCancel={onClose}
      onSubmit={handleSubmit}
      submitDisabled={!isValid}
      isSubmitting={isSubmitting}
      submitError={submitError}
      fullScreen={fullScreen}
    >
      <BranchTab
        repoById={repoById}
        boardById={boardById}
        currentBoardId={currentBoardId}
        defaultBoardId={defaultBoardId}
        defaultPosition={defaultPosition}
        onValidityChange={setIsValid}
        formRef={formRef}
        branchStorageConfig={branchStorageConfig}
      />
    </CreateModalShell>
  );
};
