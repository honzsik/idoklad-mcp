import { readFile } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { z } from "zod";
import type { IdokladClient } from "../client.js";
import { DOC_TYPE_KEYS, DOC_TYPES, type DocTypeKey } from "../documents.js";
import { WRITE, type ToolContext } from "./context.js";
import { run } from "./util.js";

const MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

export interface LocalFile {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
  type: string;
}

/** Reads a local file and checks that it can be attached to a document. */
export async function readAttachment(path: string): Promise<LocalFile> {
  if (!isAbsolute(path)) throw new Error("Use an absolute file path.");
  const name = basename(path);
  const type = MIME_TYPES[extname(name).toLowerCase()];
  if (!type) throw new Error("Only PDF, JPG and PNG files can be attached.");
  // The same characters are refused by the official iDoklad SDK.
  if (/[\\/":?*<>|“]/.test(name)) throw new Error(`The file name "${name}" contains characters iDoklad does not accept.`);
  return { name, type, bytes: new Uint8Array(await readFile(path)) };
}

export function uploadAttachment(client: IdokladClient, documentType: DocTypeKey, id: number, file: LocalFile) {
  return client.putFile<unknown>(`Attachments/${id}/${DOC_TYPES[documentType].report}`, file);
}

export function registerAttachmentTools(ctx: ToolContext) {
  const { server, client } = ctx;
  if (ctx.readOnly) return;

  server.registerTool(
    "attach_file",
    {
      title: "Attach file to document",
      description:
        "Attach a local PDF, JPG or PNG file to an existing document in iDoklad, e.g. the supplier's PDF to a received invoice. " +
        "A document can have up to five attachments.",
      inputSchema: z.object({
        documentType: z.enum(DOC_TYPE_KEYS),
        id: z.number().int().describe("Document ID (not the document number)."),
        filePath: z.string().describe("Absolute path to the file on this computer."),
      }),
      annotations: WRITE,
    },
    ({ documentType, id, filePath }) =>
      run(async () => {
        const file = await readAttachment(filePath);
        await uploadAttachment(client, documentType, id, file);
        return { documentType, id, attached: file.name };
      }),
  );
}
