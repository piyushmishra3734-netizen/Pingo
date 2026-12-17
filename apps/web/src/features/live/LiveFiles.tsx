/**
 * Everything shared in a live, in one list: the chat scrolls past a file, this
 * keeps it. Opened from the "Files" pill above the comments.
 */

import { Sheet, SheetCancel } from '../../components/Sheet.js';
import { LiveFileCard } from './LiveWidgets.js';
import type { LiveComment } from './types.js';

export function LiveFilesSheet({ comments, onClose }: { comments: LiveComment[]; onClose: () => void }) {
  const files = comments.filter((comment) => comment.file);
  return (
    <Sheet title="Files" onClose={onClose} elevated>
      <ul className="mt-2 max-h-80 space-y-1 overflow-y-auto">
        {files.length === 0 && <li className="px-1 py-4 text-center text-caption text-text-secondary">Nothing shared yet.</li>}
        {[...files].reverse().map((comment) => (
          <li key={comment.id}>
            <LiveFileCard file={comment.file!} tone="light" />
          </li>
        ))}
      </ul>
      <SheetCancel onClick={onClose} label="Done" />
    </Sheet>
  );
}
