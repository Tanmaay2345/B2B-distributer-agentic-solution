import { headers } from "next/headers";

/** Where a distributor copies the MCP address Claude uses to add a confirmed invoice. */
export default async function ConnectPage() {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  const mcp = `${proto}://${host}/api/mcp`;
  const tokenSet = Boolean(process.env.MCP_TOKEN?.trim());

  return (
    <section aria-labelledby="connect-h">
      <h1 id="connect-h" className="page-title">Connect Claude</h1>
      <p>
        Claude reads the retailer invoice. After you confirm the values, Claude calls this workspace and the invoice
        appears under Documents and Retailers for review. Approving it there creates the draft order. This page does not
        use an AI key.
      </p>
      <p>
        MCP address: <code>{mcp}</code>
        {tokenSet ? " — add the token as ?token=… or as a Bearer token. The token itself is not shown here." : null}
      </p>
      <ol>
        <li>In Claude, open Settings, then Connectors, and add a custom connector.</li>
        <li>Paste the MCP address. No sign-in is required for the public demo workspace.</li>
        <li>Upload the invoice photo and ask Claude to check the values and add the invoice.</li>
        <li>Open Documents. The new bill is in review. Approve it to place the draft on Order.</li>
      </ol>
    </section>
  );
}
