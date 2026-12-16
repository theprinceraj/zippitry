// Keeps the resource's "Download all" zip up to date while its page is open in the dashboard, and
// says how it stands (SPEC §6.3). The server decides when a zip is wanted (bundleInfo).
import { useCallback, useEffect, useState } from "react";
import { useRevalidator } from "react-router";

import { Button } from "~/components/ui/button";
import { formatBytes } from "~/lib/format-bytes";
import { buildBundle } from "./build-bundle";
import { ConflictError, messageOf } from "./file-uploader";
import { BUNDLE_MAX_BYTES, type BundleInfo, type ResourceFile } from "./files-context";

// Files often come and go a few at a time.
const BUILD_DELAY_MS = 2000;
// How often to look again while another tab prepares the zip.
const POLL_MS = 30_000;

type Failure = { files: string; message: string; conflict: boolean };

// The failure to keep showing. One for other files is dropped. So is a refusal because another tab
// is preparing the zip (409) once the status says so: when that tab is closed the status returns
// to "wanted" and this one builds. Any other failure stays until a reload, a file change or Retry.
export function keptFailure(failure: Failure | null, files: string, status: BundleInfo["status"]) {
  if (failure && (failure.files !== files || (failure.conflict && status !== "wanted")))
    return null;
  return failure;
}

export function BundleNote({
  bundle,
  elsewhere = false,
  failure,
  onRetry,
}: {
  bundle: BundleInfo;
  // Being uploaded, but not by this tab.
  elsewhere?: boolean;
  failure: string | null;
  onRetry: () => void;
}) {
  if (bundle.status === "none") return null;
  if (bundle.status === "too_large") {
    return (
      <p role="status" className="text-sm text-muted">
        “Download all” is off: it works for files of up to {formatBytes(BUNDLE_MAX_BYTES)} together.
        Visitors can still download them one by one.
      </p>
    );
  }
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
        : elsewhere
          ? "“Download all” was started in another tab or before a reload. Checking until it is ready; if it was cut off, it starts again within 15 minutes, or an hour for a large zip."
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
  const [stored, setFailure] = useState<Failure | null>(null);
  const key = files.map((file) => file.id).join(",");
  const failure = keptFailure(stored, key, bundle.status);
  if (failure !== stored) setFailure(failure);

  const build = useCallback(async () => {
    setBuilding(true);
    setFailure(null);
    try {
      await buildBundle(resourceId);
    } catch (error) {
      setFailure({
        files: key,
        message: messageOf(error),
        conflict: error instanceof ConflictError,
      });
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

  const elsewhere = bundle.status === "building" && !building;
  useEffect(() => {
    if (!elsewhere) return undefined;
    const timer = setInterval(() => void revalidate(), POLL_MS);
    return () => clearInterval(timer);
  }, [elsewhere, revalidate]);

  return (
    <BundleNote
      elsewhere={elsewhere}
      bundle={bundle}
      failure={failure?.message ?? null}
      onRetry={() => void build()}
    />
  );
}
