// The resource's files and whether it has saved gates, for the file-list block inside the editor. A plain module (no BlockNote),
// so the resource page provides it without pulling in the editor chunk.
import { createContext } from "react";

export type ResourceFile = { id: string; name: string; size: number };
// The "Download all" zip: not wanted, still to be built, being uploaded, or ready (with its size).
export type BundleInfo = { status: "none" | "wanted" | "building" | "ready"; size: number };

export const ResourceFilesContext = createContext<{
  resourceId: string;
  files: ResourceFile[];
  hasGates: boolean;
  // Told when an upload starts (1) and when it ends, however it ends (-1).
  onUpload: (change: 1 | -1) => void;
} | null>(null);
