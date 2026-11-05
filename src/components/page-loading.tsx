/** Shown only while a screen is really on its way: Next.js removes it the moment the content is ready (D-087). */
export function PageLoading({ label = "Opening…" }: { label?: string }) {
  return (
    <p className="muted page-loading" role="status">
      <span className="spinner" aria-hidden="true" /> {label}
    </p>
  );
}
