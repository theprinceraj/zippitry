// The resource's files and whether it has saved gates, for the file-list block inside the editor. A plain module (no BlockNote),
// so the resource page provides it without pulling in the editor chunk.
import { createContext } from "react";

export type ResourceFile = { id: string; name: string; size: number };
// The "Download all" zip: not wanted, not possible because the files are too large together, still
// to be built, being uploaded, or ready (with its size).
export type BundleInfo = {
  status: "none" | "too_large" | "wanted" | "building" | "ready";
  size: number;
};
// The most the files of a zip may be together. The browser holds them and the zip in memory.
export const BUNDLE_MAX_BYTES = 250 * 1024 * 1024;

export const ResourceFilesContext = createContext<{
  resourceId: string;
  files: ResourceFile[];
  hasGates: boolean;
  // New uploads go to the creator's own bucket, not to trial storage.
  ownStorage: boolean;
  // Told when an upload starts (1) and when it ends, however it ends (-1).
  onUpload: (change: 1 | -1) => void;
} | null>(null);
