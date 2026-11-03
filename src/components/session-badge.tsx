import { connection } from "next/server";
import { previewDemoEmail, productionDemoEmail, syntheticSessionEmail } from "@/server/synthetic-session";

/**
 * Fixed corner badge for the local test session (D-053) and the Vercel Preview demo session (D-058). Rendered per
 * request (not at build time), so it always reflects the deployment's runtime settings. Outside the layout, so the
 * Figma screens keep their geometry.
 */
export async function SessionBadge() {
  await connection();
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
