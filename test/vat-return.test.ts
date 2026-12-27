import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { IdokladClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { fakeFetch, ok, testConfig } from "./helpers.js";

const page = (items: unknown[]) => ok({ Items: items, TotalItems: items.length, TotalPages: 1 });
const VAT_CODES = [
  { Id: 1, Code: "0U" },
  { Id: 3, Code: "01-02" },
  { Id: 7, Code: "05-06" },
  { Id: 11, Code: "12-13" },
  { Id: 14, Code: "22" },
  { Id: 23, Code: "40-41" },
];

const item = (base: number, vat: number, VatCodeId: number | null, extra: object = {}) => ({
  Name: "Item",
  ItemType: 0,
  PriceType: 1,
  VatRateType: 1,
  VatCodeId,
  Prices: { TotalWithoutVatHc: base, TotalVatHc: vat },
  ...extra,
});
const issued = (Id: number, total: number, items: object[], extra: object = {}) => ({
  Id,
  DocumentNumber: `2026000${Id}`,
  DateOfIssue: "2026-12-31",
  DateOfTaxing: "2026-12-31",
  PartnerAddress: { NickName: "ACME s.r.o.", VatIdentificationNumber: "CZ12345678" },
  Prices: { TotalWithVatHc: total },
  Items: items,
  ...extra,
});
const received = (Id: number, total: number, items: object[], extra: object = {}) => ({
  Id,
  DocumentNumber: `DF${Id}`,
  ReceivedDocumentNumber: `S-${Id}`,
  DocumentType: 5,
  DateOfIssue: "2026-12-10",
  DateOfTaxing: "2026-12-10",
  DateOfReceiving: "2026-12-11",
  PartnerAddress: { NickName: "Supplier", VatIdentificationNumber: "CZ87654321" },
  Prices: { TotalWithVatHc: total },
  Items: items,
  ...extra,
});
const reverseCharge = { PriceType: 2 };

const HEADER = 'k_uladis="DPH" d_poddp="25.12.2026" rok="2026" mesic="11"';
const PAYER = '<VetaP c_ufo="452" dic="1234567890" prijmeni="Nov&amp;k" />';
let paths: { previousReturnPath: string; previousControlStatementPath: string };
let downloadDir: string;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "idoklad-mcp-vat-"));
  downloadDir = join(dir, "out");
  paths = { previousReturnPath: join(dir, "return.xml"), previousControlStatementPath: join(dir, "statement.xml") };
  await writeFile(
    paths.previousReturnPath,
    `<Pisemnost><DPHDP3 verzePis="01.02.01"><VetaD ${HEADER} dokument="DP3" dapdph_forma="D" d_zjist="1.12.2026" c_okec="639000" />${PAYER}</DPHDP3></Pisemnost>`,
  );
  await writeFile(
    paths.previousControlStatementPath,
    `<Pisemnost><DPHKH1 verzePis="01.02.01"><VetaD ${HEADER} dokument="KH1" khdph_forma="B" />${PAYER}</DPHKH1></Pisemnost>`,
  );
});

async function prepare(docs: { issued?: any[]; received?: any[]; creditNotes?: any[] }, args: object = {}) {
  const f = fakeFetch((c) => {
    const path = c.url.pathname.replace("/v3/", "");
    if (path === "VatCodes") return page(VAT_CODES);
    if (path === "CreditNotes") return page(docs.creditNotes ?? []);
    if (path === "IssuedTaxDocuments" || path === "SalesReceipts") return page([]);
    const [kind, id] = path.split("/");
    const list = (kind === "IssuedInvoices" ? docs.issued : kind === "ReceivedInvoices" ? docs.received : undefined) ?? [];
    return id ? ok(list.find((d) => String(d.Id) === id)) : page(list);
  });
  const server = createServer(new IdokladClient(testConfig, f.impl, async () => {}), { readOnly: true, downloadDir });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const res = await client.callTool({ name: "prepare_vat_return", arguments: { year: 2026, month: 12, ...paths, ...args } });
  const text = (res.content as { text: string }[])[0].text;
  if (res.isError) return { error: text, calls: f.calls };
  const json = JSON.parse(text);
  return {
    json,
    calls: f.calls,
    vatReturn: await readFile(json.files.vatReturn, "utf8"),
    statement: await readFile(json.files.controlStatement, "utf8"),
  };
}

describe("prepare_vat_return", () => {
  it("puts domestic sales, exports and purchases on the right rows", async () => {
    const { json, vatReturn, statement } = await prepare({
      issued: [
        issued(1, 12100, [item(10000, 2100, 3), item(0.4, 0, null, { ItemType: 1 })]),
        issued(2, 58676.076, [item(58676.076, 0, 14, { VatRateType: 2 })]),
        issued(3, 121, [item(100, 21, 3)]),
      ],
      received: [
        received(4, 3493.57, [item(2887.25, 606.32, 23)]),
        received(5, 25878.27, [item(21387, 4491.27, 23)]),
        received(6, 1120, [item(1000, 120, 23, { VatRateType: 0 })]),
      ],
    });
    expect(json).toMatchObject({ outputVat: 2121, deduction: 5218, toPay: 0, toRefund: 3097, warnings: [] });
    expect(vatReturn).toContain('<Veta1 obrat23="10100" dan23="2121"');
    expect(vatReturn).toContain('pln_vyvoz="58676"');
    expect(vatReturn).toContain('<Veta4 pln23="24274" odp_tuz23_nar="5098" pln5="1000" odp_tuz5_nar="120"');
    expect(vatReturn).toContain('<Veta6 dan_zocelk="2121" odp_zocelk="5218" dano_da="0" dano_no="3097" />');
    expect(json.controlStatement).toEqual([
      { section: "A4", values: expect.objectContaining({ c_evid_dd: "20260001", dic_odb: "12345678", zakl_dane1: "10000.00", dan1: "2100.00" }) },
      { section: "A5", values: { zakl_dane1: "100.00", dan1: "21.00" } },
      { section: "B2", values: expect.objectContaining({ c_evid_dd: "S-5", dic_dod: "87654321", dppd: "10.12.2026", dan1: "4491.27" }) },
      { section: "B3", values: { zakl_dane1: "2887.25", dan1: "606.32", zakl_dane2: "1000.00", dan2: "120.00" } },
    ]);
    expect(statement).toContain('obrat23="10100.00"');
    expect(statement).toContain('pln23="24274.25" pln5="1000.00"');
  });

  it("declares and deducts VAT on foreign services, keeping the original tax date", async () => {
    const { json, vatReturn, statement } = await prepare({
      received: [
        received(7, 2025.71, [item(2025.71, 0, 7, reverseCharge)], {
          DateOfTaxing: "2026-09-12",
          PartnerAddress: { NickName: "Ireland Ltd", VatIdentificationNumber: "IE 1234567AB" },
        }),
        received(8, 435.51, [item(435.51, 0, 11, reverseCharge)], { PartnerAddress: { NickName: "US Inc.", VatIdentificationNumber: "" } }),
      ],
    });
    expect(json).toMatchObject({ outputVat: 516, deduction: 516, toPay: 0, toRefund: 0 });
    expect(json.warnings).toEqual([expect.stringMatching(/DF7 belongs to an earlier period/)]);
    expect(vatReturn).toContain('p_sl23_e="2026" dan_psl23_e="425" p_sl23_z="436" dan_psl23_z="91"');
    expect(vatReturn).toContain('nar_zdp23="2462" od_zdp23="516" odp_sum_nar="516"');
    expect(json.controlStatement[0].values).toEqual({
      c_evid_dd: "S-7",
      dppd: "12.09.2026",
      zakl_dane1: "2025.71",
      dan1: "425.40",
      k_stat: "IE",
      vatid_dod: "1234567AB",
    });
    expect(json.controlStatement[1].values).not.toHaveProperty("vatid_dod");
    expect(statement).toContain('celk_zd_a2="2461.22"');
  });

  it("copies the taxpayer from the earlier files but not what belongs to that filing", async () => {
    const { vatReturn, statement } = await prepare({});
    expect(vatReturn).toContain('prijmeni="Nov&amp;k"');
    expect(vatReturn).toContain('mesic="12"');
    expect(vatReturn).toContain('dapdph_forma="B"');
    expect(vatReturn).toContain('c_okec="639000"');
    expect(vatReturn).not.toContain("d_zjist");
    expect(statement).toContain('dokument="KH1"');
  });

  it("uses the tax date for issued and the date of receipt for received invoices", async () => {
    const { json } = await prepare({
      issued: [issued(1, 121, [item(100, 21, 3)], { DateOfTaxing: "2026-11-30" })],
      received: [
        received(2, 121, [item(100, 21, 23)], { DateOfTaxing: "2026-03-23" }),
        received(3, 121, [item(100, 21, 23)], { DateOfReceiving: "2027-01-02" }),
      ],
    });
    expect(json.documents.map((d: { number: string }) => d.number)).toEqual(["DF2"]);
  });

  it("stops on documents it cannot handle", async () => {
    expect((await prepare({ creditNotes: [{ Id: 1 }] })).error).toMatch(/CreditNotes in this period/);
    expect((await prepare({ received: [received(1, 121, [item(100, 21, null)])] })).error).toMatch(/has no VAT code/);
    expect((await prepare({ received: [received(1, 121, [item(100, 21, 23)], { DocumentType: 13 })] })).error).toMatch(/credit or debit note/);
    expect((await prepare({ issued: [issued(1, 121, [item(100, 21, 23)])] })).error).toMatch(/VAT code 40-41, which is not supported/);
  });

  it("only reads from iDoklad and refuses a wrong previous file", async () => {
    const { calls } = await prepare({});
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    const res = await prepare({}, { previousReturnPath: paths.previousControlStatementPath });
    expect(res.error).toMatch(/not a DPHDP3 XML file/);
    expect(res.calls).toEqual([]);
  });
});
