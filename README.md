# idoklad-mcp

[![CI](https://github.com/honzsik/idoklad-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/honzsik/idoklad-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An **unofficial** [MCP](https://modelcontextprotocol.io) server for [iDoklad](https://www.idoklad.cz), the Czech and Slovak online invoicing service.
It lets Claude, Codex, Cursor and other AI assistants read and create invoices in your iDoklad account.

> [!NOTE]
> This project is not affiliated with or endorsed by iDoklad or Seyfor, a. s.
> 🇨🇿 [Návod v češtině](#česky)

> [!WARNING]
> **Early development (v0.4).** Tools and their inputs may still change. See the [roadmap](#roadmap).

## What you can ask

- *"Which invoices are overdue?"*
- *"How much has ACME paid us this year?"*
- *"Download the PDF of the last invoice for Globex."*
- *"Which received invoices haven't we paid yet?"*
- *"Kdo mi dluží nejvíc?"* / *"Jak se mi letos daří oproti loňsku?"*
- *"Kolik mi zbývá do povinné registrace k DPH?"*
- *"Create an invoice for ACME s.r.o.: 10 hours of consulting at 1,500 CZK, due in 14 days."* (needs [write mode](#read-only-by-default))
- *"Invoice Globex like last month, but for 42 hours."* (copies currency, VAT and language from the previous invoice)
- *"Mark invoice 20260018 as paid today."*
- *"Send payment reminders for all overdue invoices."*
- *"Issue a credit note for invoice 20260015, the client returned 2 of the 10 licences."*

## Requirements

- An iDoklad plan **that includes API access**: Oblíbený (Popular) or Prémiový (Premium). The Free and Basic plans have no API.
- [Node.js](https://nodejs.org) 22 or newer.
- An MCP client: Claude Desktop, Claude Code, Codex, Cursor, VS Code or similar.

## Setup

### 1. Get your credentials

You need three values. They take about five minutes to get.

**Client ID and Client Secret**, from iDoklad:

1. Sign in to [app.idoklad.cz](https://app.idoklad.cz).
2. Go to **Nastavení (Settings) → API**.
3. Copy the **Client ID** and **Client Secret**.

These belong to one company (agenda) and one user.

**Application ID**, from the iDoklad developer portal:

1. Create an account at [developer.idoklad.cz](https://developer.idoklad.cz).
2. Under **Nová aplikace**, enter any name and set **Flow** to **ClientCredentials**. Then click Uložit.
3. Copy the new app's **Client Id** from the list. That value is your Application ID.

> [!IMPORTANT]
> The app **must use the ClientCredentials flow**. With an AuthorizationCode app, iDoklad rejects the login with `Invalid parameter application_id`.

### 2. Add the server to your AI client

Replace the `...` placeholders with your three values.

<details open>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add idoklad \
  -e IDOKLAD_CLIENT_ID=... \
  -e IDOKLAD_CLIENT_SECRET=... \
  -e IDOKLAD_APPLICATION_ID=... \
  -- npx -y idoklad-mcp
```

</details>

<details>
<summary><b>Claude Desktop (one-click install)</b></summary>

1. Download the latest `idoklad-mcp-<version>.mcpb` from [Releases](https://github.com/honzsik/idoklad-mcp/releases/latest).
2. Double-click the file, or drag it into **Claude Desktop → Settings → Extensions**.
3. Click **Install**, then fill in your Client ID, Client Secret and Application ID.

The extension is read-only by default. You can switch that off in its settings.

</details>

<details>
<summary><b>Claude Desktop (manual config)</b></summary>

Open **Settings → Developer → Edit Config** and add:

```json
{
  "mcpServers": {
    "idoklad": {
      "command": "npx",
      "args": ["-y", "idoklad-mcp"],
      "env": {
        "IDOKLAD_CLIENT_ID": "...",
        "IDOKLAD_CLIENT_SECRET": "...",
        "IDOKLAD_APPLICATION_ID": "..."
      }
    }
  }
}
```

Restart Claude Desktop afterwards.

</details>

<details>
<summary><b>Codex</b></summary>

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.idoklad]
command = "npx"
args = ["-y", "idoklad-mcp"]

[mcp_servers.idoklad.env]
IDOKLAD_CLIENT_ID = "..."
IDOKLAD_CLIENT_SECRET = "..."
IDOKLAD_APPLICATION_ID = "..."
```

</details>

<details>
<summary><b>Cursor, VS Code and other clients</b></summary>

Use the same `command`, `args` and `env` values as in the Claude Desktop example, in your client's MCP settings.

</details>

### 3. Try it

Ask your assistant *"Which of my iDoklad invoices are unpaid?"*

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `IDOKLAD_CLIENT_ID` | yes | | From iDoklad → Settings → API |
| `IDOKLAD_CLIENT_SECRET` | yes | | From iDoklad → Settings → API |
| `IDOKLAD_APPLICATION_ID` | yes | | The Client Id of your ClientCredentials app on developer.idoklad.cz |
| `IDOKLAD_READ_ONLY` | no | `true` | Set to `false` to enable tools that create or change data |
| `IDOKLAD_DOWNLOAD_DIR` | no | `~/Downloads` | Folder where downloaded PDFs are saved |

To use **several companies**, add the server once per company under different names (for example `idoklad-firma-a` and `idoklad-firma-b`), each with that company's credentials.

## Read-only by default

Out of the box, the server can only **read** your data. To let the assistant create or change documents, set:

```
IDOKLAD_READ_ONLY=false
```

Write tools are marked as such, so clients can ask you to confirm before running them.

## Tools

**Documents**: issued invoices, proforma invoices, credit notes, received invoices.

| Tool | Mode | What it does |
| --- | --- | --- |
| `list_issued_invoices` | read | List issued invoices (vydané faktury), newest first. Filter by unpaid, paid, partly paid or overdue, customer, issue date or number. |
| `list_proforma_invoices` | read | Same for proforma invoices (zálohové faktury). |
| `list_credit_notes` | read | Same for credit notes (dobropisy). |
| `list_received_invoices` | read | Same for received invoices (přijaté faktury), filtered by supplier. |
| `get_issued_invoice`, `get_proforma_invoice`, `get_credit_note`, `get_received_invoice` | read | Full detail of one document: items, partner and totals. |
| `get_document_pdf` | read | Save a document's PDF to your Downloads folder, optionally in another language or with payments. |
| `create_issued_invoice` | write | Create an invoice from your default settings, or copy a previous invoice's settings. Supports currency (exchange rate filled in automatically), language, VAT rate and due date. |
| `create_proforma_invoice` | write | Same for proforma invoices (zálohové faktury). |
| `create_invoice_from_proforma` | write | Create the final invoice from a paid proforma (vyúčtování zálohy). |
| `create_credit_note` | write | Credit a whole invoice or selected items, with a reason. It can also settle the credit note against the invoice. |
| `create_received_invoice` | write | Record a supplier's invoice (přijatá faktura), optionally with its PDF, JPG or PNG attached. Refuses a supplier number that is already recorded. |
| `attach_file` | write | Attach a local PDF, JPG or PNG to an existing document. |
| `mark_document_paid` | write | Record full payment of an invoice, proforma or received invoice. |
| `mark_document_unpaid` | write | Remove payments, so the document is unpaid again. |
| `send_document_email` | write | Email an invoice, proforma or credit note through iDoklad, using your iDoklad email template. |
| `send_payment_reminder` | write | Email an overdue payment reminder (upomínka) using your iDoklad reminder template. |
| `send_payment_confirmation` | write | Email a customer a confirmation that their payment arrived. |

**Business overview**

| Tool | Mode | What it does |
| --- | --- | --- |
| `get_business_stats` | read | Income and costs by month, quarter or year, this year against last year, overdue amounts by age, VAT for the period, progress toward the VAT registration limit, and document counts. |
| `get_top_partners` | read | Biggest customers, or biggest debtors. |
| `get_contact_stats` | read | How a customer pays: invoices, paid, unpaid and late. |

**Contacts and price list**

| Tool | Mode | What it does |
| --- | --- | --- |
| `list_contacts` | read | Search contacts by name, IČO, DIČ or email. |
| `get_contact` | read | Full detail of one contact. |
| `create_contact` | write | Create a customer or supplier. |
| `list_price_list_items` | read | Search the price list (ceník) by name or code. |

**Everything else**

| Tool | Mode | What it does |
| --- | --- | --- |
| `get_codebook` | read | Currencies, countries, VAT rates, payment options, your bank accounts, numeric sequences and other lists. |
| `search_api_docs` | read | Search the full iDoklad API reference, which is bundled with the server. |
| `idoklad_api_request` | read / write | Call any iDoklad endpoint directly, e.g. bank statements, recurring invoices or stock. In read-only mode it only allows GET. |

## Privacy and security

- The server runs **on your computer**. Your credentials stay in your local client configuration and are only sent to iDoklad.
- Data the assistant reads from iDoklad, such as invoices and contacts, is passed to the AI model you use, just like anything else you share in the chat.
- Treat your Client Secret like a password. Never commit it or paste it into a chat. To revoke it, delete it in iDoklad → Settings → API.

## Troubleshooting

| Message | Fix |
| --- | --- |
| `Missing environment variables: …` | One of the three credentials is not set in your client configuration. |
| `Invalid parameter application_id` | Your developer portal app doesn't use the **ClientCredentials** flow, or you copied the wrong value. Use the app's Client Id. |
| `iDoklad login failed (HTTP 400)` | Check the Client ID and Secret in iDoklad → Settings → API. They may have been regenerated. |
| `HTTP 402` | Your iDoklad plan doesn't include the API, or your subscription has expired. |
| `HTTP 429` | You've hit iDoklad's rate limit: 200 requests per minute, and a monthly quota that depends on your plan. The server retries on its own; wait and try again. |

## Roadmap

- [x] Issued invoices: list, detail, create
- [x] Currency for new invoices, and copying a previous invoice
- [x] Proforma invoices, credit notes, received invoices
- [x] Contacts and price list items
- [x] Payments (mark as paid or unpaid)
- [x] PDF download and sending documents by email
- [x] Generic tools: call any iDoklad endpoint, search the API docs
- [x] Create proforma invoices and credit notes, and invoices from paid proformas
- [x] Business overview: revenue, debtors, VAT, VAT registration limit
- [x] Payment reminders and payment confirmations
- [x] Create received invoices, and attach files to documents
- [ ] Partial payments
- [ ] Supplier invoices from a PDF (iDoklad inbox)
- [ ] Bank matching, editing and deleting documents, recurring invoices
- [x] One-click install for Claude Desktop, and a listing in the MCP Registry
- [ ] Hosted version with iDoklad login (OAuth) for claude.ai and ChatGPT

Ideas and requests are welcome in [issues](https://github.com/honzsik/idoklad-mcp/issues).

## Development

```bash
git clone https://github.com/honzsik/idoklad-mcp.git
cd idoklad-mcp
npm install
cp .env.example .env   # add your credentials
```

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests against a fake API, with no network calls |
| `npm run test:live` | Read-only checks against your real iDoklad account (uses `.env`) |
| `npm run smoke` | Calls the read tools through a real MCP connection |
| `npm run evals` | Checks that Claude picks the right tools for 30 Czech and English requests (see below) |
| `npm run inspect` | Opens the tools in [MCP Inspector](https://github.com/modelcontextprotocol/inspector) |
| `npm run build` | Compiles to `dist/` |
| `npm run build:api-index` | Refreshes the bundled API reference from iDoklad's docs |
| `npm run build:mcpb` | Builds the Claude Desktop extension (`idoklad-mcp-<version>.mcpb`) |

### Evals

[`evals/`](evals) checks whether Claude picks the right tool, with the right inputs, for real requests such as *"Které faktury jsou po splatnosti?"* or *"Invoice Globex like last time, but for 42 hours"*. Each case runs as a short conversation against a made-up iDoklad company, so no real data is touched. It also checks that Claude doesn't send emails or change documents unless asked.

```bash
npm run evals                                  # all cases
npm run evals -- --only overdue-cs,mark-paid-cs
npm run evals -- --repeat 3                    # models vary; run each case 3 times
```

It needs `ANTHROPIC_API_KEY` in `.env` from an account at [console.anthropic.com](https://console.anthropic.com) with prepaid API credit. A Claude subscription doesn't include API credit. Each full run costs roughly $1–2. Run it after changing tool names, descriptions or inputs.

If you open this folder in Claude Code, it picks up [`.mcp.json`](.mcp.json) and runs the server from source as `idoklad-dev`.

> [!TIP]
> For anything that writes data, use a separate test company in iDoklad, so test invoices don't use up your real invoice numbers.

The code is in `src/`:

- `client.ts`: the iDoklad API client. It handles login, token renewal and retries.
- `filter.ts`: the iDoklad filter syntax.
- `tools/`: the MCP tools.

Pull requests are welcome. Please run `npm run typecheck && npm test` before opening one.

### Releasing

Pushing a version tag runs [`release.yml`](.github/workflows/release.yml). It publishes to npm, creates a GitHub release with the Claude Desktop extension attached, and publishes to the [MCP Registry](https://registry.modelcontextprotocol.io):

```bash
npm version minor        # or patch / major: updates package.json and creates a tag
git push --follow-tags
```

Before tagging, move the changes in `CHANGELOG.md` under the new version.

## License

[MIT](LICENSE) © Jan Vítek

---

## Česky

**idoklad-mcp** je neoficiální MCP server pro [iDoklad](https://www.idoklad.cz). Umožní AI asistentům (Claude, Codex, Cursor a dalším) číst a vystavovat faktury ve vašem iDokladu. Projekt není spojen se společností Seyfor, a. s.

### Co budete potřebovat

- Tarif iDokladu **s přístupem k API**: Oblíbený nebo Prémiový. Tarify Zdarma a Základní API nemají.
- Node.js ve verzi 22 nebo novější.

### Postup

1. V iDokladu otevřete **Nastavení → API** a zkopírujte **Client ID** a **Client Secret**.
2. Na [developer.idoklad.cz](https://developer.idoklad.cz) si založte účet a vytvořte novou aplikaci s **Flow: ClientCredentials**. Její **Client Id** použijete jako `IDOKLAD_APPLICATION_ID`.
3. Server přidejte do svého AI klienta podle [návodu výše](#2-add-the-server-to-your-ai-client).
4. Zeptejte se asistenta: *„Které faktury v iDokladu jsou po splatnosti?"*

Ve výchozím stavu server data **jen čte**. Vystavování faktur zapnete proměnnou `IDOKLAD_READ_ONLY=false`.

Pokud iDoklad hlásí `Invalid parameter application_id`, vytvořili jste aplikaci s jiným flow než ClientCredentials.
