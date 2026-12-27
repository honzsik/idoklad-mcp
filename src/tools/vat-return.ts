import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { buildControlStatement, buildVatReturn, computeVatPeriod, readHeader, vatReturnRows } from "../vat-return.js";
import type { ToolContext } from "./context.js";
import { run, todayIso } from "./util.js";

export function registerVatReturnTools(ctx: ToolContext) {
  ctx.server.registerTool(
    "prepare_vat_return",
    {
      title: "Prepare VAT return",
      description:
        "Prepare the Czech monthly VAT return (přiznání k DPH) and control statement (kontrolní hlášení) from iDoklad documents, " +
        "and save both as XML files for the tax office portal (MOJE daně / EPO). It does not change anything in iDoklad and does not file anything. " +
        "Needs the return and control statement XML that iDoklad generated for an earlier month, to copy the taxpayer's details from. " +
        "Covers issued and received invoices, exports and reverse charge on foreign services. Stops on credit notes, tax documents for advances " +
        "and sales receipts. Does not look at cash vouchers and bank movements, and does not handle partial deductions. " +
        "Show the user the result, documents and warnings, and have them check the files before filing.",
      inputSchema: z.object({
        year: z.number().int().min(2024).max(2100),
        month: z.number().int().min(1).max(12),
        previousReturnPath: z.string().describe("Absolute path to an earlier DPHDP3 XML from iDoklad."),
        previousControlStatementPath: z.string().describe("Absolute path to an earlier DPHKH1 XML from iDoklad."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ year, month, previousReturnPath, previousControlStatementPath }) =>
      run(async () => {
        const returnHeader = readHeader(await readFile(previousReturnPath, "utf8"), "DPHDP3");
        const statementHeader = readHeader(await readFile(previousControlStatementPath, "utf8"), "DPHKH1");
        const period = await computeVatPeriod(ctx.client, year, month);
        const { outputVat, deduction, Veta6 } = vatReturnRows(period.totals);

        const suffix = `${year}-${String(month).padStart(2, "0")}.xml`;
        const files = {
          vatReturn: join(ctx.downloadDir, `vat-return-${suffix}`),
          controlStatement: join(ctx.downloadDir, `control-statement-${suffix}`),
        };
        const today = todayIso();
        await mkdir(ctx.downloadDir, { recursive: true });
        await writeFile(files.vatReturn, buildVatReturn(returnHeader, period, year, month, today));
        await writeFile(files.controlStatement, buildControlStatement(statementHeader, period, year, month, today));

        return {
          period: `${year}-${String(month).padStart(2, "0")}`,
          outputVat,
          deduction,
          toPay: Veta6.dano_da,
          toRefund: Veta6.dano_no,
          documents: period.documents,
          controlStatement: period.sections,
          warnings: period.warnings,
          files,
        };
      }),
  );
}
