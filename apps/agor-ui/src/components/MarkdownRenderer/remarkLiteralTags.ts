interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

const TAG_START = /<(?=\/?([a-z][^\s/>]*))/gi;

/**
 * Remark plugin that shows tags outside `allowedTags` as typed. The sanitizer deletes them
 * without a trace, so `<YOUR-TOKEN>` or the `<void>` in `Promise<void>` would go missing.
 * It runs on the Markdown tree because code is already separate there, and because the
 * original spelling is lost once the HTML is parsed. Sanitizing still happens afterwards.
 */
export function remarkLiteralTags({ allowedTags }: { allowedTags: string[] }) {
  const allowed = new Set(allowedTags);
  const visit = (node: MdastNode) => {
    if (node.type === 'html' && node.value) {
      node.value = node.value.replace(TAG_START, (bracket, name: string) =>
        allowed.has(name.toLowerCase()) ? bracket : '&lt;'
      );
    }
    for (const child of node.children ?? []) visit(child);
  };
  return visit;
}
