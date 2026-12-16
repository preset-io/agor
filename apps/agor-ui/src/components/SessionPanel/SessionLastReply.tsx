import type { AgorClient, Message, SessionID } from '@agor-live/client';
import { Button, Flex, Typography, theme } from 'antd';
import type React from 'react';
import { useEffect, useState } from 'react';
import { MarkdownRenderer } from '../MarkdownRenderer';

/** The text an assistant message shows, from a string or its text blocks. */
export function assistantText(message: Pick<Message, 'content'>): string {
  const { content } = message;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The conversation as a strip beside expanded work: the last reply and a way
 * back to the whole conversation. The composer below it stays.
 */
export const SessionLastReply: React.FC<{
  client: AgorClient | null;
  sessionId: SessionID;
  /** Who replied, shown over the reply. */
  author?: string;
  /** Shown while there is no reply yet (a new teammate's last written message). */
  fallback?: string;
  onShowAll: () => void;
}> = ({ client, sessionId, author, fallback, onShowAll }) => {
  const { token } = theme.useToken();
  const [last, setLast] = useState<Message | null>(null);

  useEffect(() => {
    if (!client) return;
    let current = true;
    const service = client.service('messages');
    service
      .find({
        query: { session_id: sessionId, type: 'assistant', $sort: { index: -1 }, $limit: 1 },
      })
      .then((result: Message[] | { data: Message[] }) => {
        const rows = Array.isArray(result) ? result : result.data;
        if (current) setLast(rows[0] ?? null);
      })
      .catch(() => {
        if (current) setLast(null);
      });
    const onMessage = (message: Message) => {
      if (message.session_id !== sessionId || message.type !== 'assistant') return;
      setLast((prev) => (!prev || message.index >= prev.index ? message : prev));
    };
    service.on('created', onMessage);
    service.on('patched', onMessage);
    return () => {
      current = false;
      service.removeListener('created', onMessage);
      service.removeListener('patched', onMessage);
    };
  }, [client, sessionId]);

  const text = (last ? assistantText(last) : '') || fallback || '';
  return (
    <Flex
      vertical
      gap={token.marginSM}
      style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: token.padding }}
    >
      {text ? (
        <div>
          {author && (
            <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {author}
            </Typography.Text>
          )}
          <MarkdownRenderer content={text} compact showControls={false} />
        </div>
      ) : (
        <Typography.Text type="secondary">No replies yet</Typography.Text>
      )}
      <Button type="link" onClick={onShowAll} style={{ padding: 0, alignSelf: 'flex-start' }}>
        Show the whole conversation
      </Button>
    </Flex>
  );
};
