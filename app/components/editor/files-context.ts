// The resource's files, for the file-list block inside the editor. A plain module (no BlockNote),
// so the resource page provides it without pulling in the editor chunk.
import { createContext } from "react";

export type ResourceFile = { id: string; name: string; size: number };

export const ResourceFilesContext = createContext<{
  resourceId: string;
  files: ResourceFile[];
} | null>(null);

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
