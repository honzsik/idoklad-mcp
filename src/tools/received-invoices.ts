import { z } from "zod";
import type { IdokladClient, Page } from "../client.js";
import { summarizeDocument, type Document } from "../documents.js";
import { buildFilter } from "../filter.js";
import { readAttachment, uploadAttachment } from "./attachments.js";
import { WRITE, type ToolContext } from "./context.js";
import { date, exchangeFields, findPartnerId, itemSchema, PRICE_TYPE, setOptional, VAT_RATE_TYPE, type Draft } from "./invoices.js";
import { run } from "./util.js";

const receivedItemSchema = itemSchema.extend({
  priceType: z
    .enum(["without_vat", "with_vat", "only_base"])
    .default("without_vat")
    .describe("Whether unitPrice excludes or includes VAT. only_base = reverse charge: the supplier charged no VAT and you declare it yourself."),
  vatRateType: z
    .enum(["basic", "reduced1", "reduced2", "zero"])
    .describe("VAT rate on the supplier's invoice (basic = 21 % in CZ). For reverse charge, the rate you declare, not zero."),
});

export function registerReceivedInvoiceTools(ctx: ToolContext) {
  const { server, client, codebooks } = ctx;
  if (ctx.readOnly) return;

  server.registerTool(
    "create_received_invoice",
    {
      title: "Create received invoice",
      description:
        "Record a received invoice (přijatá faktura) from a supplier, optionally with the supplier's file attached. " +
        "Copy the values from the supplier's document; ask the user for anything that is missing. " +
        "Identify the supplier by partnerId, or by partnerName which must match exactly one contact. " +
        "VAT code and payment method are taken from the supplier's latest invoice when the VAT treatment matches. " +
        "For a foreign service without VAT (reverse charge) use priceType only_base with the domestic vatRateType, and vatCode 05-06 " +
        "for a supplier with an EU VAT ID or 12-13 for others. " +
        "Refuses an invoice number already recorded for this supplier. The invoice is created as unpaid; use mark_document_paid " +
        "to record the payment. Confirm the details with the user before creating.",
      inputSchema: z.object({
        partnerId: z.number().int().optional().describe("Contact ID of the supplier."),
        partnerName: z.string().optional().describe("Supplier company name (searched in contacts) if partnerId is unknown."),
        supplierNumber: z.string().min(1).max(30).describe("Invoice number given by the supplier."),
        items: z.array(receivedItemSchema).min(1),
        dateOfIssue: date,
        dateOfTaxing: date.optional().describe("Date of taxable supply (DUZP). Default: dateOfIssue."),
        dateOfReceiving: date
          .optional()
          .describe("Date the invoice was received; iDoklad puts it in the VAT return of this month. Default: dateOfIssue."),
        dateOfMaturity: date.describe("Due date."),
        currency: z.string().length(3).optional().describe("Currency code. Default: the company's currency. The exchange rate of dateOfTaxing is filled in."),
        vatCode: z.string().optional().describe("VAT code (členění DPH) for all items, e.g. '40-41' or '05-06'; see get_codebook vat_codes."),
        variableSymbol: z.string().max(10).optional(),
        orderNumber: z.string().max(25).optional(),
        description: z.string().optional().describe("Default: name of the first item."),
        note: z.string().optional(),
        filePath: z.string().optional().describe("Absolute path to the supplier's PDF, JPG or PNG to attach."),
        allowDuplicate: z.boolean().default(false).describe("Create it even if this supplier number is already recorded. Only when the user asks."),
      }),
      annotations: WRITE,
    },
    (args) =>
      run(async () => {
        // Read the file first, so a wrong path does not leave an invoice without its attachment.
        const file = args.filePath ? await readAttachment(args.filePath) : undefined;
        const partnerId = args.partnerId ?? (await findPartnerId(client, args.partnerName));

        const earlier = await supplierInvoices(client, partnerId);
        const duplicate = earlier.find((d) => d.ReceivedDocumentNumber?.trim() === args.supplierNumber.trim());
        if (duplicate && !args.allowDuplicate) {
          throw new Error(`Invoice ${args.supplierNumber} from this supplier is already recorded as ${duplicate.DocumentNumber} (ID ${duplicate.Id}).`);
        }

        const defaults = await client.get<Draft>("ReceivedInvoices/Default");
        const latest = earlier.length ? await client.get<Draft>(`ReceivedInvoices/${earlier[0].Id}`) : undefined;
        const dateOfTaxing = args.dateOfTaxing ?? args.dateOfIssue;
        const givenVatCodeId = args.vatCode ? await codebooks.vatCodeId(args.vatCode) : undefined;

        const body: Draft = {
          ...defaults,
          PartnerId: partnerId,
          ReceivedDocumentNumber: args.supplierNumber,
          Description: args.description ?? args.items[0].name,
          DateOfIssue: args.dateOfIssue,
          DateOfTaxing: dateOfTaxing,
          DateOfVatApplication: dateOfTaxing,
          DateOfReceiving: args.dateOfReceiving ?? args.dateOfIssue,
          DateOfMaturity: args.dateOfMaturity,
          DateOfPayment: null,
          Items: args.items.map((item) => {
            const vatRateType = VAT_RATE_TYPE[item.vatRateType];
            const line: Draft = {
              Name: item.name,
              Amount: item.amount,
              Unit: item.unit ?? "",
              UnitPrice: item.unitPrice,
              PriceType: PRICE_TYPE[item.priceType],
              VatRateType: vatRateType,
            };
            const vatCodeId =
              givenVatCodeId ??
              (latest && latest.VatRegime === defaults.VatRegime ? vatCode(latest, vatRateType, PRICE_TYPE[item.priceType]) : undefined);
            if (vatCodeId) line.VatCodeId = vatCodeId;
            return line;
          }),
        };
        if (latest?.PaymentOptionId) body.PaymentOptionId = latest.PaymentOptionId;
        if (args.currency) {
          const currencyId = await codebooks.currencyId(args.currency);
          Object.assign(body, await exchangeFields(codebooks, currencyId, defaults.CurrencyId as number, dateOfTaxing));
        }
        setOptional(body, { VariableSymbol: args.variableSymbol, OrderNumber: args.orderNumber, Note: args.note });

        const created = await client.post<Document>("ReceivedInvoices", body);
        const summary = summarizeDocument(created, await codebooks.currencyCode(created.CurrencyId));
        if (!file) return summary;
        try {
          await uploadAttachment(client, "received_invoice", created.Id, file);
          return { ...summary, attached: file.name };
        } catch (err) {
          // The invoice exists by now: report it, so nobody creates it a second time.
          const reason = err instanceof Error ? err.message : String(err);
          return { ...summary, attachmentError: `The invoice was created, but the file was not attached. Retry with attach_file. ${reason}` };
        }
      }),
  );
}

/** All received invoices of a supplier, newest first. */
async function supplierInvoices(client: IdokladClient, partnerId: number): Promise<Document[]> {
  const all: Document[] = [];
  for (let page = 1; ; page++) {
    const res = await client.get<Page<Document>>("ReceivedInvoices", {
      filter: buildFilter([{ field: "SupplierId", op: "eq", value: partnerId }]),
      sort: "DateOfIssue~desc",
      page,
      pagesize: 200,
    });
    all.push(...res.Items);
    if (page >= res.TotalPages) return all;
  }
}

/** VAT code of an earlier item with the same rate. Reverse charge has its own codes, so it only matches reverse charge. */
function vatCode(invoice: Draft, vatRateType: number, priceType: number): unknown {
  const reverseCharge = (type: unknown) => type === PRICE_TYPE.only_base;
  return (invoice.Items as Draft[] | undefined)?.find(
    (i) => i.VatRateType === vatRateType && reverseCharge(i.PriceType) === reverseCharge(priceType) && i.VatCodeId,
  )?.VatCodeId;
}
