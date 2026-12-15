// Keeps the resource's "Download all" zip up to date while its page is open in the dashboard, and
// says how it stands (SPEC §6.3). The server decides when a zip is wanted (bundleInfo).
import { useCallback, useEffect, useState } from "react";
import { useRevalidator } from "react-router";

import { Button } from "~/components/ui/button";
import { formatBytes } from "~/lib/format-bytes";
import { buildBundle } from "./build-bundle";
import { messageOf } from "./file-uploader";
import type { BundleInfo, ResourceFile } from "./files-context";

// Files often come and go a few at a time.
const BUILD_DELAY_MS = 2000;

export function BundleNote({
  bundle,
  failure,
  onRetry,
}: {
  bundle: BundleInfo;
  failure: string | null;
  onRetry: () => void;
}) {
  if (bundle.status === "none") return null;
  if (bundle.status === "wanted" && failure !== null) {
    return (
      <p role="status" className="text-sm text-ink">
        “Download all” is off. {failure}{" "}
        <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </p>
    );
  }
  return (
    <p role="status" className="text-sm text-muted">
      {bundle.status === "ready"
        ? `Visitors can download all files as one zip (${formatBytes(bundle.size)}).`
        : "Preparing “Download all”. Keep this page open."}
    </p>
  );
}

export function BundleStatus({
  resourceId,
  files,
  bundle,
  uploading,
}: {
  resourceId: string;
  files: ResourceFile[];
  bundle: BundleInfo;
  uploading: boolean;
}) {
  const { revalidate } = useRevalidator();
  const [building, setBuilding] = useState(false);
  // Holds for the files it happened with: another set of files is tried again by itself.
  const [failure, setFailure] = useState<{ files: string; message: string } | null>(null);
  const key = files.map((file) => file.id).join(",");
  if (failure && failure.files !== key) setFailure(null);

  const build = useCallback(async () => {
    setBuilding(true);
    setFailure(null);
    try {
      await buildBundle(resourceId);
    } catch (error) {
      setFailure({ files: key, message: messageOf(error) });
    }
    await revalidate();
    setBuilding(false);
  }, [resourceId, key, revalidate]);

  const due = bundle.status === "wanted" && !uploading && !building && failure === null;
  useEffect(() => {
    if (!due) return undefined;
    const timer = setTimeout(() => void build(), BUILD_DELAY_MS);
    return () => clearTimeout(timer);
  }, [due, build]);

  return (
    <BundleNote bundle={bundle} failure={failure?.message ?? null} onRetry={() => void build()} />
  );
}
