import { useEffect, useState } from "react";
import type { ProjectImageInfo } from "../shared";
import { api } from "./api";

const labels = {
  none: "Using base runner",
  ready: "Ready",
  building: "Building",
  outdated: "Outdated",
  failed: "Failed",
};

export function ProjectImage({
  projectId,
  revision,
}: {
  projectId: string;
  revision: number;
}) {
  const url = "/projects/" + projectId + "/image";
  const [image, setImage] = useState<ProjectImageInfo>();
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (submitting) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let delay = 15000;
      try {
        const value = await api<ProjectImageInfo>(url);
        if (!live) return;
        setImage(value);
        setReadError("");
        if (value.queued || value.state === "building") delay = 2000;
      } catch (error) {
        if (live) setReadError((error as Error).message);
      } finally {
        if (live) timer = setTimeout(refresh, delay);
      }
    }
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, revision, submitting]);

  async function rebuild() {
    if (submitting || !image || image.queued || image.state === "none") return;
    setSubmitting(true);
    setActionError("");
    try {
      await api(url + "/rebuild", undefined, "POST");
      setImage({ ...image, queued: true });
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="settings-section-body integration-settings">
      <section className="project-image" aria-label="Runner image">
        <div className="project-image-heading">
          <h3>Runner image</h3>
          {image && image.state !== "none" && (
            <button
              type="button"
              className="secondary"
              aria-disabled={submitting || image.queued}
              onClick={() => void rebuild()}
            >
              Rebuild
            </button>
          )}
        </div>
        <p className="project-image-status" role="status">
          {image
            ? labels[image.state]
            : readError
              ? "Status unavailable"
              : "Loading status…"}
          {image && readError ? " (last known)" : ""}
          {submitting
            ? " · Requesting rebuild…"
            : image?.queued && image.state !== "building"
              ? " · Queued"
              : ""}
        </p>
        {image?.state === "none" && (
          <p className="settings-section-note">
            The project image uses enabled packages from System packages.
          </p>
        )}
        {image?.error && <p className="inline-error">{image.error}</p>}
        {(readError || actionError) && (
          <p className="inline-error" role="alert">
            {actionError || readError}
          </p>
        )}
        {image?.log && (
          <details className="project-image-log">
            <summary>Build log</summary>
            <pre tabIndex={0} aria-label="Build log output">
              {image.log}
            </pre>
          </details>
        )}
      </section>
    </div>
  );
}
