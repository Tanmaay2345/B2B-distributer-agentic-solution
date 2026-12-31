# Distributor AI — B2B Agentic AI for FMCG distributors

Upload a retailer invoice or a salesperson's order slip, watch the agents read it and check the retailer and the
products side by side, then review and approve the result. Voice commands work in Hinglish and English.

## Run the application

**You need:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) (or any Docker with Compose v2), running.
The first build downloads the app's packages and takes a few minutes.

1. Clone the public GitHub repository:
   ```bash
   git clone https://github.com/Tanmaay2345/B2B-distributer-agentic-solution.git
   ```
2. Open the project directory:
   ```bash
   cd B2B-distributer-agentic-solution
   ```
3. Start it:
   ```bash
   docker compose up --build
   ```
4. Open **http://localhost:3000**.

**To stop it:** press `Ctrl+C` in that terminal, then run `docker compose down`.
Your uploads are kept in a Docker volume; `docker compose down -v` deletes them too.

### What runs, and what does not need an account

One container runs the whole app (the Next.js pages and its API on the same server). It starts with no accounts or
keys: a local demo user (no sign-in) and local storage.

**Reading invoices without any key:** a **digital PDF** invoice (one whose text can be selected) is read from its own
text by fixed rules — the retailer from "Bill to:", and each line's item, quantity, unit and rate from the invoice
table. No AI is used and nothing leaves your computer; every value still goes to review before anything is approved.
**Photos and scanned PDFs** have no text to read: the app says so and offers manual entry, or use an AI reader below.
Voice is off.

Optional, with your own keys (paid services; put them in your shell or in a `.env` file next to `docker-compose.yml`,
and never commit it):

| To use | Set |
|---|---|
| AI reading of photos, scans and handwriting (Google Gemini) | `EXTRACTION_PROVIDER=gemini` and `GEMINI_API_KEY=…` |
| Voice commands (Gnani speech) | `SPEECH_PROVIDER=gnani`, `GNANI_API_KEY=…` and `TTS_PROVIDER=gnani` |

This setup is a local demo for one person. It is not meant to be deployed on a public server.

## Add a confirmed invoice from Claude

Claude reads the retailer bill. Kairo does not call an AI service for this path.

1. Run the app and open **Connect Claude** (`/connect`).
2. In Claude, add a custom connector with the MCP address `http://localhost:3000/api/mcp` (on the deployed app, that host plus `/api/mcp`).
3. Confirm the extracted values in Claude. `add_invoice` stores the retailer, invoice number, date, lines, discount and total.
4. The document appears on **Documents** and **Retailers** in review. Approve it there to create the draft order on **Order**.

Optional: set `MCP_TOKEN` and pass it as `?token=` or a Bearer token. No Gemini, Anthropic or other AI key is required for this connector.
