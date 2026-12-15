// The resource's files and whether it has saved gates, for the file-list block inside the editor. A plain module (no BlockNote),
// so the resource page provides it without pulling in the editor chunk.
import { createContext } from "react";

export type ResourceFile = { id: string; name: string; size: number };

export const ResourceFilesContext = createContext<{
  resourceId: string;
  files: ResourceFile[];
  hasGates: boolean;
} | null>(null);
