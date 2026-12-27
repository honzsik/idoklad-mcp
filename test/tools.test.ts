import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { IdokladClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { fakeFetch, ok, testConfig, type Call } from "./helpers.js";

const page = (items: unknown[]) => ok({ Items: items, TotalItems: items.length, TotalPages: 1 });
const currencies = page([
  { Id: 1, Code: "CZK" },
  { Id: 11, Code: "USD" },
]);

async function connect(handler: (c: Call) => ReturnType<typeof ok> | { status: number; json?: unknown }, readOnly = true) {
  // Answer the currency codebook for every test; route everything else to the test's handler.
  const f = fakeFetch((c) => (c.url.pathname.endsWith("/Currencies") ? currencies : handler(c)));
  const server = createServer(new IdokladClient(testConfig, f.impl, async () => {}), { readOnly, downloadDir: testConfig.downloadDir });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0].text;
    return { isError: res.isError, text, json: res.isError ? undefined : JSON.parse(text) };
  };
  const apiCalls = () => f.calls.filter((c) => !c.url.pathname.endsWith("/Currencies"));
  return { client, call, apiCalls };
}

const invoice = {
  Id: 7,
  DocumentNumber: "20260001",
  DateOfIssue: "2026-11-01T00:00:00",
  DateOfMaturity: "2026-11-15T00:00:00",
  PartnerId: 3,
  PartnerAddress: { NickName: "ACME s.r.o." },
  PaymentStatus: 0,
  Prices: { TotalWithVat: 1210, TotalWithoutVat: 1000, TotalPaid: 0 },
  CurrencyId: 1,
};

const defaultDraft = {
  DateOfIssue: "2026-11-08",
  DateOfMaturity: "2026-11-22",
  CurrencyId: 1,
  BankId: 5,
  NumericSequenceId: 9,
  DocumentSerialNumber: 21,
  VariableSymbol: "20260021",
  Items: [{ Name: "", DiscountPercentage: 0, IsTaxMovement: true, VatRate: 21, VatCodeId: 3, VatRateType: 1, PriceType: 0 }],
};

describe("tool list", () => {
  it("read-only mode exposes only read tools", async () => {
    const { client } = await connect(() => ok({}));
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "get_codebook",
        "get_contact",
        "get_credit_note",
        "get_document_pdf",
        "get_issued_invoice",
        "get_proforma_invoice",
        "get_received_invoice",
        "idoklad_api_request",
        "list_contacts",
        "list_credit_notes",
        "list_issued_invoices",
        "list_price_list_items",
        "list_proforma_invoices",
        "list_received_invoices",
        "search_api_docs",
        "get_business_stats",
        "get_top_partners",
        "get_contact_stats",
      ].sort(),
    );
  });

  it("write mode adds the write tools", async () => {
    const { client } = await connect(() => ok({}), false);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "create_issued_invoice",
        "create_proforma_invoice",
        "create_credit_note",
        "create_invoice_from_proforma",
        "create_received_invoice",
        "attach_file",
        "create_contact",
        "send_document_email",
        "mark_document_paid",
        "mark_document_unpaid",
        "send_payment_reminder",
        "send_payment_confirmation",
      ]),
    );
  });
});

describe("document tools", () => {
  it("list_issued_invoices builds filters and returns summaries", async () => {
    const { call, apiCalls } = await connect(() => page([invoice]));
    const res = await call("list_issued_invoices", { status: "unpaid", partnerId: 3, issuedFrom: "2026-01-01" });
    const q = apiCalls()[0].url.searchParams;
    expect(q.get("filter")).toBe("(IsPaid~eq~false~and~PartnerId~eq~3~and~DateOfIssue~gte~2026-01-01)");
    expect(q.get("sort")).toBe("DateOfIssue~desc");
    expect(res.json.documents[0]).toMatchObject({
      id: 7,
      number: "20260001",
      partner: "ACME s.r.o.",
      issued: "2026-11-01",
      due: "2026-11-15",
      paymentStatus: "unpaid",
      totalWithVat: 1210,
      currency: "CZK",
    });
  });

  it("list_received_invoices filters by supplier and payment status", async () => {
    const { call, apiCalls } = await connect(() => page([]));
    await call("list_received_invoices", { status: "unpaid", partnerId: 4 });
    const call0 = apiCalls()[0];
    expect(call0.url.pathname).toBe("/v3/ReceivedInvoices");
    expect(call0.url.searchParams.get("filter")).toBe("(PaymentStatus~!eq~Paid~and~SupplierId~eq~4)");
  });

  it("returns API errors as tool errors", async () => {
    const { call } = await connect(() => ({ status: 404, json: { IsSuccess: false, Message: "Invoice not found" } }));
    const res = await call("get_issued_invoice", { id: 99 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Invoice not found/);
  });

  it("get_document_pdf saves the PDF named after the document number", async () => {
    await rm(testConfig.downloadDir, { recursive: true, force: true });
    const { call } = await connect((c) =>
      c.url.pathname.includes("/Reports/") ? ok(Buffer.from("%PDF-test").toString("base64")) : ok(invoice),
    );
    const res = await call("get_document_pdf", { documentType: "issued_invoice", id: 7, language: "en" });
    expect(res.json.path).toBe(`${testConfig.downloadDir}/issued-invoice-20260001.pdf`);
    expect(await readFile(res.json.path, "utf8")).toBe("%PDF-test");
  });

  it("mark_document_paid calls FullyPay with the payment date", async () => {
    const { call, apiCalls } = await connect(() => ok(true), false);
    await call("mark_document_paid", { documentType: "received_invoice", id: 5, dateOfPayment: "2026-11-01" });
    const c = apiCalls()[0];
    expect(c.method).toBe("PUT");
    expect(c.url.pathname).toBe("/v3/ReceivedDocumentPayments/FullyPay/5");
    expect(c.url.searchParams.get("dateOfPayment")).toBe("2026-11-01");
  });

  it("send_document_email posts to the Mails endpoint", async () => {
    const { call, apiCalls } = await connect(() => ok({ Sent: ["a@b.cz"], NotSent: [] }), false);
    const res = await call("send_document_email", { documentType: "proforma_invoice", id: 8 });
    expect(apiCalls()[0].url.pathname).toBe("/v3/Mails/ProformaInvoice/Send");
    expect(apiCalls()[0].body).toMatchObject({ DocumentId: 8, SendToPartner: true, SendToSelf: false, SendToAccountant: false });
    expect(res.json.sent).toEqual(["a@b.cz"]);
  });
});

describe("create_issued_invoice", () => {
  const handler = (extra?: (c: Call) => ReturnType<typeof ok> | undefined) => (c: Call) => {
    const hit = extra?.(c);
    if (hit) return hit;
    const path = c.url.pathname;
    if (path.endsWith("/Contacts")) return page([{ Id: 3, CompanyName: "ACME s.r.o." }]);
    if (path.endsWith("/IssuedInvoices/Default")) return ok(defaultDraft);
    if (path.endsWith("/ExchangeRates")) return page([{ Amount: 1, ExchangeRateValue: 21.8, CurrencyId: 11, ExchangeListId: 1 }]);
    if (c.method === "POST") return ok({ ...invoice, Id: 8 });
    return { status: 500 } as never;
  };
  const posted = (calls: Call[]) => calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;

  it("starts from the default draft and resolves the partner by name", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    const res = await call("create_issued_invoice", {
      partnerName: "ACME s.r.o.",
      items: [{ name: "Consulting", unitPrice: 1000, amount: 2, unit: "hod" }],
      dateOfIssue: "2026-11-08",
      dueInDays: 14,
      description: "November work",
    });
    expect(res.isError).toBeFalsy();
    expect(res.json.id).toBe(8);
    expect(posted(apiCalls())).toMatchObject({
      BankId: 5,
      PartnerId: 3,
      DateOfIssue: "2026-11-08",
      DateOfMaturity: "2026-11-22",
      Description: "November work",
      Items: [
        { Name: "Consulting", UnitPrice: 1000, Amount: 2, Unit: "hod", PriceType: 1, VatRateType: 1, VatRate: 21, ItemType: 0, DiscountPercentage: 0, IsTaxMovement: true },
      ],
    });
    expect(apiCalls().some((c) => c.url.pathname.endsWith("/ExchangeRates"))).toBe(false);
  });

  it("sets currency and exchange rate", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    await call("create_issued_invoice", { partnerId: 3, currency: "usd", language: "en", items: [{ name: "Dev", unitPrice: 50, vatRateType: "zero" }] });
    const rate = apiCalls().find((c) => c.url.pathname.endsWith("/ExchangeRates"))!;
    expect(rate.url.searchParams.get("filter")).toMatch(/^\(CurrencyId~eq~11~and~ExchangeListId~eq~1~and~Date~lte~\d{4}-\d{2}-\d{2}\)$/);
    const body = posted(apiCalls());
    expect(body).toMatchObject({ CurrencyId: 11, ExchangeRate: 21.8, ExchangeRateAmount: 1, ReportLanguage: 3 });
    const item = (body.Items as Record<string, unknown>[])[0];
    expect(item.VatRateType).toBe(2);
    expect(item).not.toHaveProperty("VatRate");
    expect(item).not.toHaveProperty("VatCodeId");
  });

  it("copies settings from a previous invoice but takes fresh numbering", async () => {
    const copy = {
      ...defaultDraft,
      CurrencyId: 11,
      ReportLanguage: 3,
      DocumentSerialNumber: 19,
      VariableSymbol: "20260019",
      DateOfIssue: "2026-10-31",
      DateOfMaturity: "2026-11-14",
      Items: [{ Name: "Old", Id: 55, Prices: {}, VatRateType: 2, VatRate: 0, VatCodeId: 14, PriceType: 1, IsTaxMovement: true, DiscountPercentage: 0 }],
    };
    const { call, apiCalls } = await connect(handler((c) => (c.url.pathname.endsWith("/IssuedInvoices/67/Copy") ? ok(copy) : undefined)), false);
    await call("create_issued_invoice", { partnerId: 3, copyFromId: 67, dateOfIssue: "2026-11-30", items: [{ name: "Dev November", unitPrice: 42 }] });
    const body = posted(apiCalls());
    expect(body).toMatchObject({
      CurrencyId: 11,
      ExchangeRate: 21.8,
      ReportLanguage: 3,
      DocumentSerialNumber: 21,
      VariableSymbol: "20260021",
      DateOfMaturity: "2026-12-14",
      Items: [{ Name: "Dev November", UnitPrice: 42, VatRateType: 2, VatRate: 0, VatCodeId: 14, PriceType: 1 }],
    });
    const item = (body.Items as Record<string, unknown>[])[0];
    expect(item).not.toHaveProperty("Id");
    expect(item).not.toHaveProperty("Prices");
  });

  it("refuses ambiguous partner names", async () => {
    const { call, apiCalls } = await connect(() => page([{ Id: 1, CompanyName: "ACME a" }, { Id: 2, CompanyName: "ACME b" }]), false);
    const res = await call("create_issued_invoice", { partnerName: "ACME", items: [{ name: "x", unitPrice: 1 }] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Several contacts match/);
    expect(apiCalls().some((c) => c.method === "POST")).toBe(false);
  });
});

describe("proforma and credit note tools", () => {
  it("create_proforma_invoice uses the proforma endpoints", async () => {
    const { call, apiCalls } = await connect((c) => {
      if (c.url.pathname.endsWith("/ProformaInvoices/Default")) return ok({ ...defaultDraft, NumericSequenceId: 77 });
      if (c.method === "POST") return ok({ ...invoice, Id: 30 });
      return { status: 500 } as never;
    }, false);
    const res = await call("create_proforma_invoice", { partnerId: 3, items: [{ name: "Deposit", unitPrice: 5000 }] });
    expect(res.json.id).toBe(30);
    const post = apiCalls().find((c) => c.method === "POST")!;
    expect(post.url.pathname).toBe("/v3/ProformaInvoices");
    expect(post.body).toMatchObject({ PartnerId: 3, NumericSequenceId: 77, Items: [{ Name: "Deposit", UnitPrice: 5000, PriceType: 1 }] });
  });

  const creditDraft = {
    CreditedInvoiceId: 7,
    CreditNoteReason: "",
    DateOfIssue: "2026-11-08",
    DateOfMaturity: "2026-11-22",
    CurrencyId: 1,
    Items: [{ Name: "Consulting", Amount: 2, UnitPrice: -1000, PriceType: 1, VatRateType: 1, VatCodeId: 3, IsTaxMovement: true, DiscountPercentage: 0 }],
  };

  it("create_credit_note credits the whole invoice by default", async () => {
    const { call, apiCalls } = await connect((c) =>
      c.url.pathname.endsWith("/CreditNotes/Default/7") ? ok(creditDraft) : ok({ ...invoice, Id: 40, DocumentNumber: "D20260001" }),
    false);
    const res = await call("create_credit_note", { invoiceId: 7, reason: "Wrong quantity", dateOfIssue: "2026-11-10" });
    expect(res.json.number).toBe("D20260001");
    const post = apiCalls().find((c) => c.method === "POST")!;
    expect(post.url.pathname).toBe("/v3/CreditNotes");
    expect(post.body).toMatchObject({ CreditNoteReason: "Wrong quantity", DateOfIssue: "2026-11-10", DateOfMaturity: "2026-11-24", Items: creditDraft.Items });
  });

  it("create_credit_note with items enters negative prices and can offset", async () => {
    const { call, apiCalls } = await connect((c) => (c.url.pathname.endsWith("/CreditNotes/Default/7") ? ok(creditDraft) : ok({ ...invoice, Id: 41 })), false);
    await call("create_credit_note", { invoiceId: 7, reason: "Discount", offset: true, items: [{ name: "Discount", unitPrice: 200 }] });
    const post = apiCalls().find((c) => c.method === "POST")!;
    expect(post.url.pathname).toBe("/v3/CreditNotes/Offset");
    expect(post.body).toMatchObject({ Items: [{ Name: "Discount", UnitPrice: -200, Amount: 1, VatCodeId: 3, PriceType: 1 }] });
  });

  it("create_invoice_from_proforma accounts the proforma", async () => {
    const { call, apiCalls } = await connect(() => ok({ ...invoice, Id: 50 }), false);
    const res = await call("create_invoice_from_proforma", { proformaId: 30 });
    expect(apiCalls()[0]).toMatchObject({ method: "PUT" });
    expect(apiCalls()[0].url.pathname).toBe("/v3/ProformaInvoices/30/Account");
    expect(res.json.id).toBe(50);
  });
});

describe("received invoices and attachments", () => {
  const tempPdf = async () => {
    const path = join(await mkdtemp(join(tmpdir(), "idoklad-mcp-")), "supplier.pdf");
    await writeFile(path, "%PDF-test");
    return path;
  };
  const earlier = {
    ...invoice,
    Id: 60,
    DocumentNumber: "DF20260001",
    ReceivedDocumentNumber: "A-1",
    VatRegime: 1,
    PaymentOptionId: 2,
    Items: [{ Name: "Old", VatRateType: 1, VatCodeId: 23 }],
  };
  const receivedDraft = { CurrencyId: 1, VatRegime: 1, PaymentOptionId: 1, DocumentSerialNumber: 2, IsIncomeTax: true, Items: [] };
  const handler = (upload: () => ReturnType<typeof ok> | { status: number; json?: unknown } = () => ok(true)) => (c: Call) => {
    const path = c.url.pathname;
    if (path.includes("/Attachments/")) return upload();
    if (c.method === "POST") return ok({ ...invoice, Id: 61, DocumentNumber: "DF20260002", ReceivedDocumentNumber: "A-2" });
    if (path.endsWith("/ReceivedInvoices/Default")) return ok(receivedDraft);
    if (path.endsWith("/ReceivedInvoices/60")) return ok(earlier);
    if (path.endsWith("/ReceivedInvoices")) return page([earlier]);
    return { status: 404 };
  };
  const args = {
    partnerId: 3,
    supplierNumber: "A-2",
    dateOfIssue: "2026-11-10",
    dateOfReceiving: "2026-11-12",
    dateOfMaturity: "2026-11-24",
    items: [{ name: "Printer", unitPrice: 1000, vatRateType: "basic" }],
  };

  it("create_received_invoice reuses the supplier's VAT code and attaches the file", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    const res = await call("create_received_invoice", { ...args, filePath: await tempPdf() });
    expect(res.json).toMatchObject({ id: 61, supplierNumber: "A-2", attached: "supplier.pdf" });
    const post = apiCalls().find((c) => c.method === "POST")!;
    expect(post.url.pathname).toBe("/v3/ReceivedInvoices");
    expect(post.body).toMatchObject({
      PartnerId: 3,
      ReceivedDocumentNumber: "A-2",
      Description: "Printer",
      DateOfIssue: "2026-11-10",
      DateOfTaxing: "2026-11-10",
      DateOfVatApplication: "2026-11-10",
      DateOfReceiving: "2026-11-12",
      DateOfMaturity: "2026-11-24",
      PaymentOptionId: 2,
      Items: [{ Name: "Printer", UnitPrice: 1000, Amount: 1, PriceType: 1, VatRateType: 1, VatCodeId: 23 }],
    });
    const put = apiCalls().find((c) => c.method === "PUT")!;
    expect(put.url.pathname).toBe("/v3/Attachments/61/ReceivedInvoice");
    expect(put.headers).not.toHaveProperty("Content-Type");
    const file = put.form!.get("file") as File;
    expect([file.name, file.type, await file.text()]).toEqual(["supplier.pdf", "application/pdf", "%PDF-test"]);
  });

  it("create_received_invoice does not reuse a VAT code of another rate", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    await call("create_received_invoice", { ...args, items: [{ name: "Book", unitPrice: 100, vatRateType: "zero" }] });
    const body = apiCalls().find((c) => c.method === "POST")!.body as { Items: object[] };
    expect(body.Items[0]).not.toHaveProperty("VatCodeId");
  });

  const foreign = (c: Call) => {
    if (c.url.pathname.endsWith("/VatCodes")) return page([{ Id: 7, Code: "05-06" }, { Id: 23, Code: "40-41" }]);
    if (c.url.pathname.endsWith("/ExchangeRates")) return page([{ Amount: 1, ExchangeRateValue: 21.8, CurrencyId: 11, ExchangeListId: 1 }]);
    return handler()(c);
  };
  const subscription = { name: "Subscription", unitPrice: 90, priceType: "only_base", vatRateType: "basic" };

  it("create_received_invoice records a foreign service under reverse charge", async () => {
    const { call, apiCalls } = await connect(foreign, false);
    const res = await call("create_received_invoice", { ...args, currency: "USD", vatCode: "05-06", items: [subscription] });
    expect(res.isError).toBeFalsy();
    expect(apiCalls().find((c) => c.url.pathname.endsWith("/ExchangeRates"))!.url.searchParams.get("filter")).toMatch(/Date~lte~2026-11-10/);
    expect(apiCalls().find((c) => c.method === "POST")!.body).toMatchObject({
      CurrencyId: 11,
      ExchangeRate: 21.8,
      ExchangeRateAmount: 1,
      DateOfReceiving: "2026-11-12",
      Items: [{ UnitPrice: 90, PriceType: 2, VatRateType: 1, VatCodeId: 7 }],
    });
  });

  it("create_received_invoice does not reuse a domestic VAT code for reverse charge", async () => {
    const { call, apiCalls } = await connect(foreign, false);
    await call("create_received_invoice", { ...args, items: [subscription] });
    const body = apiCalls().find((c) => c.method === "POST")!.body as { Items: object[] };
    expect(body.Items[0]).not.toHaveProperty("VatCodeId");
  });

  it("create_received_invoice refuses an unknown VAT code", async () => {
    const { call, apiCalls } = await connect(foreign, false);
    const res = await call("create_received_invoice", { ...args, vatCode: "99" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Unknown VAT code "99". Known: 05-06, 40-41/);
    expect(apiCalls().some((c) => c.method === "POST")).toBe(false);
  });

  it("create_received_invoice refuses a supplier number that is already recorded", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    const res = await call("create_received_invoice", { ...args, supplierNumber: "A-1" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/already recorded as DF20260001/);
    expect(apiCalls().some((c) => c.method === "POST")).toBe(false);
  });

  it("create_received_invoice checks the file before creating anything", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    const res = await call("create_received_invoice", { ...args, filePath: "/nonexistent/supplier.pdf" });
    expect(res.isError).toBe(true);
    expect(apiCalls()).toEqual([]);
  });

  it("create_received_invoice still reports the new invoice when the upload fails", async () => {
    const { call } = await connect(handler(() => ({ status: 400, json: { IsSuccess: false, Message: "Too large" } })), false);
    const res = await call("create_received_invoice", { ...args, filePath: await tempPdf() });
    expect(res.isError).toBeFalsy();
    expect(res.json.id).toBe(61);
    expect(res.json.attachmentError).toMatch(/invoice was created.*Too large/);
  });

  it("attach_file uploads to the given document and refuses other file types", async () => {
    const { call, apiCalls } = await connect(handler(), false);
    const res = await call("attach_file", { documentType: "issued_invoice", id: 7, filePath: await tempPdf() });
    expect(res.json).toEqual({ documentType: "issued_invoice", id: 7, attached: "supplier.pdf" });
    expect(apiCalls()[0].url.pathname).toBe("/v3/Attachments/7/IssuedInvoice");
    expect((await call("attach_file", { documentType: "issued_invoice", id: 7, filePath: "/etc/passwd" })).text).toMatch(/Only PDF/);
    expect(apiCalls()).toHaveLength(1);
  });
});

describe("statistics tools", () => {
  it("revenue_by_period merges income and costs per period and labels months with the year", async () => {
    const row = (n: number, period: string, total: number) => ({ NumericPeriod: n, Period: period, TotalWithVat: total, TotalWithoutVat: total, TotalPaid: total, TotalUnpaid: 0 });
    const { call, apiCalls } = await connect(() =>
      ok({ IssuedInvoices: [row(202512, "Dec", 100), row(202601, "Jan", 200)], ReceivedInvoices: [row(202601, "Jan", 50)] }),
    );
    const res = await call("get_business_stats", { report: "revenue_by_period", periods: 2 });
    const q = apiCalls()[0].url.searchParams;
    expect(apiCalls()[0].url.pathname).toBe("/v3/Statistics/InvoicingForPeriod");
    expect(q.get("periodType")).toBe("1");
    expect(q.get("PeriodsCount")).toBe("2");
    expect(res.json.rows).toEqual([
      { period: "2025-12", income: { withVat: 100, withoutVat: 100, paid: 100, unpaid: 0 } },
      { period: "2026-01", income: { withVat: 200, withoutVat: 200, paid: 200, unpaid: 0 }, costs: { withVat: 50, withoutVat: 50, paid: 50, unpaid: 0 } },
    ]);
  });

  it("year_comparison asks for this and last year", async () => {
    const totals = (n: number) => ({ IssuedInvoices: { Paid: n, TotalWithVat: n, WithoutVat: n }, ReceivedInvoices: { Paid: 1, TotalWithVat: 1, WithoutVat: 1 } });
    const { call, apiCalls } = await connect((c) => ok(totals(c.url.searchParams.get("yearType") === "0" ? 2000 : 1500)));
    const res = await call("get_business_stats", { report: "year_comparison" });
    expect(apiCalls().map((c) => c.url.searchParams.get("yearType")).sort()).toEqual(["0", "1"]);
    expect(res.json.thisYear.income.withVat).toBe(2000);
    expect(res.json.lastYear.income.withVat).toBe(1500);
  });

  it("overdue_aging totals receivables and payables", async () => {
    const { call } = await connect(() =>
      ok({ Issue: [{ Interval: 30, IntervalDescription: "1 - 30", TotalDebt: 100 }, { Interval: 60, IntervalDescription: "31 - 60", TotalDebt: 50.5 }], Entry: [] }),
    );
    const res = await call("get_business_stats", { report: "overdue_aging" });
    expect(res.json.receivables).toEqual({ total: 150.5, byAge: [{ daysOverdue: "1 - 30", amount: 100 }, { daysOverdue: "31 - 60", amount: 50.5 }] });
    expect(res.json.payables.total).toBe(0);
  });

  it("vat_registration_limit reports percent and remaining amount", async () => {
    const { call } = await connect(() =>
      ok({ DateFrom: "2026-01-01", DateTo: "2026-11-09", TotalSaleHc: 1500000, VatPayerLimit: 2000000, VatPayerLimitImmediately: 2536500 }),
    );
    const res = await call("get_business_stats", { report: "vat_registration_limit" });
    expect(res.json).toMatchObject({ sales: 1500000, limit: 2000000, percentOfLimit: 75, remainingToLimit: 500000 });
  });

  it("vat rejects a yearly period", async () => {
    const { call } = await connect(() => ok({}));
    expect((await call("get_business_stats", { report: "vat", period: "year" })).isError).toBe(true);
  });

  it("get_top_partners picks the right endpoint", async () => {
    const { call, apiCalls } = await connect(() => ok([{ Name: "ACME s.r.o.", PartnerContactId: 3, TotalWithVatHc: 1234.567 }]));
    const res = await call("get_top_partners", { kind: "debtors", count: 5 });
    expect(apiCalls()[0].url.pathname).toBe("/v3/Statistics/TopDebtors");
    expect(apiCalls()[0].url.searchParams.get("count")).toBe("5");
    expect(res.json).toEqual([{ contactId: 3, name: "ACME s.r.o.", amount: 1234.57 }]);
  });
});

describe("reminder tools", () => {
  it("send_payment_reminder posts to the reminders endpoint", async () => {
    const { call, apiCalls } = await connect(() => ok({ Sent: ["ap@globex.com"], NotSent: [] }), false);
    const res = await call("send_payment_reminder", { id: 101, language: "en" });
    expect(apiCalls()[0].url.pathname).toBe("/v3/Mails/Reminders/Send");
    expect(apiCalls()[0].body).toMatchObject({ DocumentId: 101, DocumentType: 0, SendToPartner: true, SendToSelf: false, ReportLanguage: 3 });
    expect(res.json.sent).toEqual(["ap@globex.com"]);
  });

  it("send_payment_confirmation finds the latest payment of the document", async () => {
    const { call, apiCalls } = await connect((c) => (c.method === "GET" ? page([{ Id: 900 }]) : ok(true)), false);
    const res = await call("send_payment_confirmation", { documentId: 103 });
    expect(apiCalls()[0].url.searchParams.get("filter")).toBe("(InvoiceId~eq~103)");
    expect(apiCalls()[1].url.pathname).toBe("/v3/Mails/IssuedDocumentPayments/SendConfirmation/900");
    expect(res.json).toEqual({ documentId: 103, paymentId: 900, sent: true });
  });

  it("send_payment_confirmation explains when there is no payment", async () => {
    const { call, apiCalls } = await connect(() => page([]), false);
    const res = await call("send_payment_confirmation", { documentId: 101 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/no recorded payment/);
    expect(apiCalls().some((c) => c.method === "POST")).toBe(false);
  });
});

describe("contact tools", () => {
  it("create_contact starts from the default contact and resolves the country", async () => {
    const { call, apiCalls } = await connect((c) => {
      if (c.url.pathname.endsWith("/Contacts/Default")) return ok({ CountryId: 2, CompanyName: "" });
      if (c.url.pathname.endsWith("/Countries")) return page([{ Id: 2, Code: "CZ" }, { Id: 1, Code: "SK" }]);
      return ok({ Id: 10, CompanyName: "Nová s.r.o.", IdentificationNumber: "123" });
    }, false);
    const res = await call("create_contact", { companyName: "Nová s.r.o.", ico: "123", country: "sk" });
    expect(apiCalls().find((c) => c.method === "POST")!.body).toMatchObject({ CompanyName: "Nová s.r.o.", IdentificationNumber: "123", CountryId: 1 });
    expect(res.json).toMatchObject({ id: 10, name: "Nová s.r.o.", ico: "123" });
  });

  it("create_contact finds a country beyond the first page of the codebook", async () => {
    const { call, apiCalls } = await connect((c) => {
      if (c.url.pathname.endsWith("/Contacts/Default")) return ok({ CountryId: 2 });
      if (c.url.pathname.endsWith("/Countries")) {
        const second = c.url.searchParams.get("page") === "2";
        return ok({ Items: [second ? { Id: 238, Code: "US" } : { Id: 2, Code: "CZ" }], TotalItems: 2, TotalPages: 2 });
      }
      return ok({ Id: 11, CompanyName: "Globex Inc." });
    }, false);
    await call("create_contact", { companyName: "Globex Inc.", country: "US" });
    expect(apiCalls().find((c) => c.method === "POST")!.body).toMatchObject({ CountryId: 238 });
  });

  it("list_contacts searches by name with base64 encoding", async () => {
    const { call, apiCalls } = await connect(() => page([{ Id: 1, CompanyName: "Alfa a.s.", Email: "x@alfa.cz" }]));
    const res = await call("list_contacts", { name: "Alfa a.s." });
    expect(apiCalls()[0].url.searchParams.get("filter")).toBe(`(CompanyName~ct:base64~${Buffer.from("Alfa a.s.").toString("base64")})`);
    expect(res.json.contacts[0]).toEqual({ id: 1, name: "Alfa a.s.", email: "x@alfa.cz" });
  });
});

describe("generic API tools", () => {
  it("search_api_docs finds endpoints by keyword", async () => {
    const { call } = await connect(() => ok({}));
    const res = await call("search_api_docs", { query: "bank statements list" });
    expect(res.json.map((e: { path: string }) => e.path)).toContain("BankStatements");
  });

  it("idoklad_api_request only allows GET in read-only mode", async () => {
    const { call } = await connect(() => ok({ done: true }));
    expect((await call("idoklad_api_request", { method: "GET", path: "BankAccounts" })).json).toEqual({ done: true });
    expect((await call("idoklad_api_request", { method: "DELETE", path: "Contacts/1" })).isError).toBe(true);
  });

  it("idoklad_api_request rejects absolute URLs", async () => {
    const { call } = await connect(() => ok({}));
    const res = await call("idoklad_api_request", { method: "GET", path: "https://evil.example/x" });
    expect(res.isError).toBe(true);
  });
});
