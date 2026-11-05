import { previewDemoEmail, productionDemoEmail, syntheticSessionEmail } from "@/server/synthetic-session";

/**
 * Fixed corner badge for the local test session (D-053), the Vercel Preview demo session (D-058) and the demo workspace.
 * Rendered at build time, from the deployment's own settings: forcing it per request made EVERY page dynamic, so each
 * click went to the server's region instead of the CDN next to the user (D-087). Changing those settings needs a new
 * deployment, which it did anyway for the server code that reads them. Outside the layout, so the Figma screens keep
 * their geometry.
 */
export function SessionBadge() {
  const local = syntheticSessionEmail();
  const preview = local ? null : previewDemoEmail();
  const production = local || preview ? null : productionDemoEmail();
  if (!local && !preview && !production) return null;
  return (
    <div className="test-session-badge" role="status">
      {local
        ? `Local test session: synthetic account ${local} (no sign-in; development server only)`
        : preview
          ? `Demo preview — synthetic data: signed in as ${preview} without the sign-in screen (Vercel Preview only)`
          : "Demo workspace — test data shared by every visitor; automatic reading and voice have a small daily limit. Sign in for your own documents."}
    </div>
  );
}
