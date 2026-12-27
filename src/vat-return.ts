import type { IdokladClient, Page } from "./client.js";
import type { Document } from "./documents.js";
import { buildFilter } from "./filter.js";

// Czech VAT return (přiznání k DPH, DPHDP3) and control statement (kontrolní hlášení, DPHKH1), computed from
// iDoklad documents. iDoklad's API has no endpoint for them. Amounts are kept in hundredths of CZK (haléře).
// Structure: https://adisspr.mfcr.cz/dpr/adis/idpr_pub/epo2_info/popis_struktury_detail.faces?zkratka=DPHKH1

interface Item {
  Name?: string;
  ItemType?: number;
  PriceType?: number;
  VatRateType?: number;
  VatCodeId?: number | null;
  Prices: { TotalWithoutVatHc: number; TotalVatHc: number };
}
interface VatDocument {
  DocumentNumber: string;
  ReceivedDocumentNumber?: string;
  DocumentType?: number;
  DateOfTaxing: string;
  PartnerAddress?: { NickName?: string; VatIdentificationNumber?: string };
  Prices: { TotalWithVatHc: number };
  Items: Item[];
}
type Attributes = Record<string, string | number>;
type Section = "A2" | "A4" | "A5" | "B2" | "B3";

const BASIC = 1;
const REDUCED = 0;
const ONLY_BASE = 2;
const ROUNDING_ITEM = 1;
/** Documents above this total (CZK incl. VAT) are listed one by one in the control statement. */
const DETAIL_LIMIT = 10_000;
/** Reverse charge codes: services from an EU supplier (row 5) and other suppliers (row 12). */
const REVERSE_CHARGE = { "05-06": ["p_sl23_e", "dan_psl23_e"], "12-13": ["p_sl23_z", "dan_psl23_z"] } as const;
const ISSUED_WITHOUT_VAT = { "21": "pln_sluzby", "22": "pln_vyvoz", "26": "pln_ost" } as const;

const roundHalfUp = (n: number) => Math.sign(n) * Math.floor(Math.abs(n) + 0.5 + 1e-7);
const toHellers = (czk: number) => roundHalfUp(czk * 100);
const toCrowns = (hellers: number) => roundHalfUp(hellers / 100);
const decimal = (hellers: number) => (hellers / 100).toFixed(2);
const czDate = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const compact = (s?: string) => (s ?? "").replace(/\s/g, "").toUpperCase();

export interface VatPeriod {
  /** VAT return values in hellers, keyed by the attribute name in the XML. */
  totals: Record<string, number>;
  sections: { section: Section; values: Attributes }[];
  documents: { number: string; partner?: string; vatCode: string; base: number; vat: number }[];
  warnings: string[];
}

/** Reads the month's documents and sorts them into rows of the VAT return and sections of the control statement. */
export async function computeVatPeriod(client: IdokladClient, year: number, month: number): Promise<VatPeriod> {
  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);

  const codePage = await client.get<Page<{ Id: number; Code: string }>>("VatCodes", { pagesize: 200 });
  const codes = new Map(codePage.Items.map((c) => [c.Id, c.Code]));
  await refuseUnsupported(client, from, to);

  const totals: Record<string, number> = {};
  const lists: Record<"A2" | "A4" | "B2", Attributes[]> = { A2: [], A4: [], B2: [] };
  const sums: Record<"A5" | "B3", Record<string, number>> = { A5: {}, B3: {} };
  const documents: VatPeriod["documents"] = [];
  const warnings: string[] = [];
  const add = (target: Record<string, number>, key: string, hellers: number) => (target[key] = (target[key] ?? 0) + hellers);

  for (const doc of await documentsInPeriod(client, "IssuedInvoices", "DateOfTaxing", from, to)) {
    for (const line of sumByCode(doc, codes)) {
      documents.push({ number: doc.DocumentNumber, partner: doc.PartnerAddress?.NickName, vatCode: line.code, base: line.base / 100, vat: line.vat / 100 });
      if (line.code === "01-02" && isTaxed(line.rate)) {
        const slot = line.rate === BASIC ? 1 : 2;
        add(totals, slot === 1 ? "obrat23" : "obrat5", line.base);
        add(totals, slot === 1 ? "dan23" : "dan5", line.vat);
        const vatId = compact(doc.PartnerAddress?.VatIdentificationNumber);
        if (vatId && Math.abs(doc.Prices.TotalWithVatHc) > DETAIL_LIMIT) {
          lists.A4.push({
            c_evid_dd: doc.DocumentNumber,
            dppd: czDate(doc.DateOfTaxing),
            dic_odb: czechVatNumber(vatId, doc),
            ...amounts(slot, line),
            kod_rezim_pl: "0",
            zdph_44: "N",
          });
        } else {
          add(sums.A5, `zakl_dane${slot}`, line.base);
          add(sums.A5, `dan${slot}`, line.vat);
        }
      } else if (line.code in ISSUED_WITHOUT_VAT) {
        add(totals, ISSUED_WITHOUT_VAT[line.code as keyof typeof ISSUED_WITHOUT_VAT], line.base);
        if (line.code === "21") warnings.push(`Invoice ${doc.DocumentNumber} also belongs in the EC sales list (souhrnné hlášení), which is not generated.`);
      } else if (line.code !== "0U") {
        throw new Error(`Issued invoice ${doc.DocumentNumber} has VAT code ${line.code}, which is not supported.`);
      }
    }
  }

  for (const doc of await documentsInPeriod(client, "ReceivedInvoices", "DateOfReceiving", from, to)) {
    if (doc.DocumentType !== undefined && doc.DocumentType !== 5) {
      throw new Error(`${doc.DocumentNumber} is a received credit or debit note, which is not supported.`);
    }
    const supplierNumber = doc.ReceivedDocumentNumber?.trim() ?? "";
    for (const line of sumByCode(doc, codes)) {
      if (line.code === "40-41" && isTaxed(line.rate) && !line.onlyBase) {
        const slot = line.rate === BASIC ? 1 : 2;
        add(totals, slot === 1 ? "pln23" : "pln5", line.base);
        add(totals, slot === 1 ? "odp_tuz23_nar" : "odp_tuz5_nar", line.vat);
        if (Math.abs(doc.Prices.TotalWithVatHc) > DETAIL_LIMIT) {
          if (!supplierNumber) warnings.push(`${doc.DocumentNumber} has no supplier number, so the control statement lacks it too.`);
          lists.B2.push({
            c_evid_dd: supplierNumber,
            dppd: czDate(doc.DateOfTaxing),
            dic_dod: czechVatNumber(compact(doc.PartnerAddress?.VatIdentificationNumber), doc),
            ...amounts(slot, line),
            zdph_44: "N",
            pomer: "N",
          });
        } else {
          add(sums.B3, `zakl_dane${slot}`, line.base);
          add(sums.B3, `dan${slot}`, line.vat);
        }
      } else if (line.code in REVERSE_CHARGE && line.rate === BASIC && line.onlyBase) {
        // The supplier charged no VAT; the customer declares 21 % and deducts it on row 43.
        line.vat = roundHalfUp((line.base * 21) / 100);
        const [baseRow, vatRow] = REVERSE_CHARGE[line.code as keyof typeof REVERSE_CHARGE];
        add(totals, baseRow, line.base);
        add(totals, vatRow, line.vat);
        const entry: Attributes = { c_evid_dd: supplierNumber, dppd: czDate(doc.DateOfTaxing), ...amounts(1, line) };
        if (line.code === "05-06") {
          const vatId = compact(doc.PartnerAddress?.VatIdentificationNumber);
          if (!/^(?!CZ)[A-Z]{2}[A-Z0-9]{2,12}$/.test(vatId)) throw new Error(`${doc.DocumentNumber}: the supplier has no VAT ID from another EU country.`);
          entry.k_stat = vatId.slice(0, 2);
          entry.vatid_dod = vatId.slice(2);
        }
        lists.A2.push(entry);
        if (doc.DateOfTaxing.slice(0, 10) < from) {
          warnings.push(`${doc.DocumentNumber} belongs to an earlier period; the control statement shows its original tax date.`);
        }
      } else if (line.code !== "0P") {
        throw new Error(`Received invoice ${doc.DocumentNumber} has VAT code ${line.code} or a VAT rate that is not supported.`);
      }
      documents.push({ number: doc.DocumentNumber, partner: doc.PartnerAddress?.NickName, vatCode: line.code, base: line.base / 100, vat: line.vat / 100 });
    }
  }

  const sumSection = (section: "A5" | "B3") =>
    Object.keys(sums[section]).length
      ? [{ section, values: Object.fromEntries(Object.entries(sums[section]).map(([k, v]) => [k, decimal(v)])) as Attributes }]
      : [];
  const listSection = (section: "A2" | "A4" | "B2") => lists[section].map((values) => ({ section, values }));
  const sections = [...listSection("A2"), ...listSection("A4"), ...sumSection("A5"), ...listSection("B2"), ...sumSection("B3")];
  return { totals, sections, documents, warnings };
}

/** Rounds the totals to whole crowns and derives the summary rows of the VAT return. */
export function vatReturnRows(totals: Record<string, number>) {
  const row = (key: string) => toCrowns(totals[key] ?? 0);
  const reverseBase = row("p_sl23_e") + row("p_sl23_z");
  const reverseVat = row("dan_psl23_e") + row("dan_psl23_z");
  const deduction = row("odp_tuz23_nar") + row("odp_tuz5_nar") + reverseVat;
  const outputVat = row("dan23") + row("dan5") + reverseVat;
  return {
    outputVat,
    deduction,
    Veta1: pick(row, ["obrat23", "dan23", "obrat5", "dan5", "p_sl23_e", "dan_psl23_e", "p_sl23_z", "dan_psl23_z"]),
    Veta2: pick(row, ["pln_sluzby", "pln_vyvoz", "pln_ost"]),
    Veta4: {
      ...pick(row, ["pln23", "odp_tuz23_nar", "pln5", "odp_tuz5_nar"]),
      nar_zdp23: reverseBase,
      od_zdp23: reverseVat,
      odp_sum_nar: deduction,
    },
    Veta6: {
      dan_zocelk: outputVat,
      odp_zocelk: deduction,
      dano_da: Math.max(outputVat - deduction, 0),
      dano_no: Math.max(deduction - outputVat, 0),
    },
  };
}

export interface Header {
  version: string;
  period: Record<string, string>;
  payer: Record<string, string>;
}

/** Takes the taxpayer's details (tax office, address, activity) from a file generated earlier by iDoklad. */
export function readHeader(xml: string, form: "DPHDP3" | "DPHKH1"): Header {
  const attributes = (tag: string) => {
    const match = new RegExp(`<${tag}\\b([^>]*)>`).exec(xml);
    if (!match) throw new Error(`The previous file is not a ${form} XML file: ${tag} is missing.`);
    // Values stay XML-escaped, because they are written back unchanged.
    return Object.fromEntries([...match[1].matchAll(/([\w]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  };
  const { verzePis = "01.02.01" } = attributes(form);
  return { version: verzePis, period: attributes("VetaD"), payer: attributes("VetaP") };
}

export function buildVatReturn(header: Header, period: VatPeriod, year: number, month: number, today: string): string {
  const { Veta1, Veta2, Veta4, Veta6 } = vatReturnRows(period.totals);
  return document("DPHDP3", header, { dapdph_forma: "B", mesic: month, rok: year, d_poddp: czDate(today) }, [
    element("Veta1", Veta1),
    element("Veta2", Veta2),
    element("Veta4", Veta4),
    element("Veta6", Veta6),
  ]);
}

export function buildControlStatement(header: Header, period: VatPeriod, year: number, month: number, today: string): string {
  const total = (...keys: string[]) => decimal(keys.reduce((sum, key) => sum + (period.totals[key] ?? 0), 0));
  return document("DPHKH1", header, { khdph_forma: "B", mesic: month, rok: year, d_poddp: czDate(today) }, [
    ...period.sections.map(({ section, values }) =>
      element(`Veta${section}`, { zakl_dane1: 0, dan1: 0, zakl_dane2: 0, dan2: 0, zakl_dane3: 0, dan3: 0, ...values }),
    ),
    element("VetaC", {
      celk_zd_a2: total("p_sl23_e", "p_sl23_z"),
      obrat23: total("obrat23"),
      obrat5: total("obrat5"),
      pln23: total("pln23"),
      pln5: total("pln5"),
      pln_rez_pren: 0,
      rez_pren23: 0,
      rez_pren5: 0,
    }),
  ]);
}

function document(form: "DPHDP3" | "DPHKH1", header: Header, period: Attributes, rows: string[]): string {
  // Left out: details that only belong to the earlier filing.
  const { d_zjist, kod_zo, c_jed_vyzvy, vyzva_odp, zdobd_od, zdobd_do, ctvrt, ...base } = header.period;
  const raw = (attrs: Record<string, string>) => Object.entries(attrs).map(([k, v]) => ` ${k}="${v}"`).join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<Pisemnost nazevSW="idoklad-mcp"><${form} verzePis="${header.version}">` +
    `<VetaD${raw({ ...base, ...Object.fromEntries(Object.entries(period).map(([k, v]) => [k, String(v)])) })} />` +
    `<VetaP${raw(header.payer)} />${rows.join("")}</${form}></Pisemnost>\n`
  );
}

function element(name: string, attrs: Attributes): string {
  return `<${name}${Object.entries(attrs).map(([k, v]) => ` ${k}="${escapeXml(String(v))}"`).join("")} />`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function pick(row: (key: string) => number, keys: string[]): Attributes {
  return Object.fromEntries(keys.map((key) => [key, row(key)]));
}

const isTaxed = (rate?: number) => rate === BASIC || rate === REDUCED;
const amounts = (slot: number, line: { base: number; vat: number }) => ({ [`zakl_dane${slot}`]: decimal(line.base), [`dan${slot}`]: decimal(line.vat) });

function czechVatNumber(vatId: string, doc: VatDocument): string {
  if (!/^CZ\d{8,10}$/.test(vatId)) throw new Error(`${doc.DocumentNumber}: the partner has no valid Czech VAT ID (DIČ).`);
  return vatId.slice(2);
}

/** Adds up a document's items by VAT code, rate and price type, in hellers. */
function sumByCode(doc: VatDocument, codes: Map<number, string>) {
  const groups = new Map<string, { code: string; rate?: number; onlyBase: boolean; base: number; vat: number }>();
  for (const item of doc.Items) {
    if (item.ItemType === ROUNDING_ITEM && !item.VatCodeId) continue;
    const code = codes.get(item.VatCodeId ?? -1);
    if (!code) throw new Error(`${doc.DocumentNumber}: item "${item.Name ?? ""}" has no VAT code (členění DPH). Fill it in iDoklad first.`);
    const onlyBase = item.PriceType === ONLY_BASE;
    const key = `${code}|${item.VatRateType}|${onlyBase}`;
    const group = groups.get(key) ?? { code, rate: item.VatRateType, onlyBase, base: 0, vat: 0 };
    group.base += item.Prices.TotalWithoutVatHc;
    group.vat += item.Prices.TotalVatHc;
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => ({ ...g, base: toHellers(g.base), vat: toHellers(g.vat) }));
}

/** Full details of the documents whose tax date (issued) or date of receipt (received) falls in the period. */
async function documentsInPeriod(client: IdokladClient, path: string, field: string, from: string, to: string): Promise<VatDocument[]> {
  // A deduction can be claimed until the end of the second year after the purchase, so look that far back.
  const issuedFrom = `${Number(from.slice(0, 4)) - 3}-01-01`;
  const ids: number[] = [];
  for (let page = 1; ; page++) {
    const res = await client.get<Page<Document>>(path, {
      filter: buildFilter([{ field: "DateOfIssue", op: "gte", value: issuedFrom }]),
      sort: "Id~asc",
      page,
      pagesize: 200,
    });
    for (const doc of res.Items) {
      const value = doc[field];
      if (typeof value !== "string") throw new Error(`${path}: document ${doc.DocumentNumber} has no ${field}.`);
      if (value.slice(0, 10) >= from && value.slice(0, 10) <= to) ids.push(doc.Id);
    }
    if (page >= res.TotalPages) break;
  }
  const details: VatDocument[] = [];
  for (const id of ids) details.push(await client.get<VatDocument>(`${path}/${id}`));
  return details;
}

/** Stops rather than leaving out documents that this computation does not handle. */
async function refuseUnsupported(client: IdokladClient, from: string, to: string) {
  for (const path of ["CreditNotes", "IssuedTaxDocuments", "SalesReceipts"]) {
    const res = await client.get<Page<unknown>>(path, {
      filter: buildFilter([
        { field: "DateOfIssue", op: "gte", value: from },
        { field: "DateOfIssue", op: "lte", value: to },
      ]),
      pagesize: 1,
    });
    if (res.TotalItems > 0) throw new Error(`There are ${path} in this period, which are not supported. Generate the files in iDoklad instead.`);
  }
}
